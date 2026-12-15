import {
  state
} from './state.js';
import {
  hasPermission,
  isMemberUser
} from './permissions.js';

// ==================== 3. UTILITY FUNCTIONS ====================
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const MAX_PHOTO_DATA_URL_LEN = 60000;
const SAFE_RENDER_PHOTO_RE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const SAFE_UPLOAD_PHOTO_RE = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;

function clampText(raw, maxLen) {
  return String(raw ?? '').trim().slice(0, maxLen);
}

function isValidHHMM(str) {
  if (typeof str !== 'string' || !/^\d{2}:\d{2}$/.test(str)) return false;
  const [h, m] = str.split(':').map(Number);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

function sanitizeDurationMinutes(raw, fallback = 15) {
  const n = parseInt(raw, 10);
  if (Number.isNaN(n) || n < 1) return fallback;
  return Math.min(1440, n);
}

function getSafePhotoDataUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 180000) return '';
  return SAFE_RENDER_PHOTO_RE.test(trimmed) ? trimmed : '';
}

function sanitizePhotoDataUrlForWrite(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!SAFE_UPLOAD_PHOTO_RE.test(trimmed) || trimmed.length > MAX_PHOTO_DATA_URL_LEN) return null;
  return trimmed;
}

function serverNow() {
  const offset = typeof state.serverTimeOffsetMs === 'number' && !Number.isNaN(state.serverTimeOffsetMs)
    ? state.serverTimeOffsetMs
    : 0;
  return Date.now() + offset;
}

function serverDate() {
  return new Date(serverNow());
}

function pad2(n) {
  return String(Math.floor(Math.abs(n))).padStart(2, '0');
}

function formatHHMMSS(date = serverDate()) {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function formatHHMM(date = serverDate()) {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function todayISO() {
  const d = serverDate();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatDateReadable(isoOrTs) {
  if (!isoOrTs) return '-';
  const d = typeof isoOrTs === 'number' ? new Date(isoOrTs) : new Date(isoOrTs + 'T00:00:00');
  if (Number.isNaN(d.getTime())) return String(isoOrTs);
  return d.toLocaleDateString('id-ID', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  });
}

function formatDateTimeReadable(ts) {
  if (!ts) return '-';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString('id-ID', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function addMinutesToHHMM(hhmm, minutesToAdd) {
  if (!hhmm || !/^\d{2}:\d{2}$/.test(hhmm)) return '';
  const [h, m] = hhmm.split(':').map(Number);
  let total = (h * 60 + m + Number(minutesToAdd || 0)) % 1440;
  if (total < 0) total += 1440;
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}

function parsePlannedTimestamp(plannedHHMM, eventDateISO = null, fallbackDate = serverDate()) {
  if (!plannedHHMM || !/^\d{2}:\d{2}$/.test(plannedHHMM)) return null;
  const [pH, pM] = plannedHHMM.split(':').map(Number);
  if (eventDateISO && /^\d{4}-\d{2}-\d{2}$/.test(eventDateISO)) {
    const [y, m, d] = eventDateISO.split('-').map(Number);
    return new Date(y, m - 1, d, pH, pM, 0, 0).getTime();
  }
  return new Date(fallbackDate.getFullYear(), fallbackDate.getMonth(), fallbackDate.getDate(), pH, pM, 0, 0).getTime();
}

/**
 * Automatic Delay Calculation (Date + Time Aware, ±2m 30s On-Time Tolerance):
 * Compares actual trigger date/time (down to the second) against event date + planned HH:mm:00.
 * Within ±150 seconds (±2 menit 30 detik) => 0 (ON TIME).
 * Positive = DELAY, 0 = ON TIME, Negative = EARLY.
 */
const ON_TIME_TOLERANCE_SEC = 150; // 2 menit 30 detik

function calculateDelayMinutes(plannedHHMM, actualDate = serverDate(), eventDateISO = null) {
  if (!plannedHHMM || !/^\d{2}:\d{2}$/.test(plannedHHMM)) return 0;

  let diffSec = 0;
  if (eventDateISO && /^\d{4}-\d{2}-\d{2}$/.test(eventDateISO)) {
    const plannedTs = parsePlannedTimestamp(plannedHHMM, eventDateISO, actualDate);
    diffSec = Math.round((actualDate.getTime() - plannedTs) / 1000);
  } else {
    const [pH, pM] = plannedHHMM.split(':').map(Number);
    const plannedSec = (pH * 60 + pM) * 60;
    const actualSec = (actualDate.getHours() * 60 + actualDate.getMinutes()) * 60 + actualDate.getSeconds();
    diffSec = actualSec - plannedSec;
    // Handle midnight crossover cleanly when no event date is set
    if (diffSec < -43200) diffSec += 86400;
    if (diffSec > 43200) diffSec -= 86400;
  }

  // Tolerance window: within ±2 minutes 30 seconds counts as ON TIME
  if (Math.abs(diffSec) <= ON_TIME_TOLERANCE_SEC) {
    return 0;
  }

  return Math.round(diffSec / 60);
}

function formatCountdown(seconds) {
  const sign = seconds < 0 ? '-' : '';
  const abs = Math.abs(Math.floor(seconds));
  const h = Math.floor(abs / 3600);
  const m = Math.floor((abs % 3600) / 60);
  const s = abs % 60;
  if (h > 0) return `${sign}${pad2(h)}:${pad2(m)}:${pad2(s)}`;
  return `${sign}${pad2(m)}:${pad2(s)}`;
}

function getSortedItems(room) {
  if (!room || !room.items) return [];
  return Object.entries(room.items)
    .map(([id, item]) => ({ ...item, id }))
    .sort((a, b) => {
      const oa = typeof a.order === 'number' ? a.order : 9999;
      const ob = typeof b.order === 'number' ? b.order : 9999;
      if (oa !== ob) return oa - ob;
      return (a.startTime || '').localeCompare(b.startTime || '');
    });
}

function getActiveRoomList() {
  return Object.entries(state.rooms)
    .map(([id, room]) => ({ ...room, id }))
    .filter(r => r.status !== 'history')
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

function getHistoryRoomList() {
  if (!state.isAdmin) return [];
  const q = state.historySearch.trim().toLowerCase();
  const mergedMap = new Map();

  // Legacy history rooms stored in /rooms with status === 'history'
  Object.entries(state.rooms || {}).forEach(([id, room]) => {
    if (room && room.status === 'history') {
      mergedMap.set(id, { ...room, id, _historySource: 'rooms' });
    }
  });

  // Protected admin-only history rooms stored in /history
  Object.entries(state.historyRooms || {}).forEach(([id, room]) => {
    if (room) {
      mergedMap.set(id, { ...room, id, status: 'history', _historySource: 'history' });
    }
  });

  return Array.from(mergedMap.values())
    .filter(r => {
      if (!q) return true;
      return (
        (r.name || '').toLowerCase().includes(q) ||
        (r.eventTitle || '').toLowerCase().includes(q) ||
        (r.location || '').toLowerCase().includes(q)
      );
    })
    .sort((a, b) => (b.completedAt || b.createdAt || 0) - (a.completedAt || a.createdAt || 0));
}

function findHistoryRoomById(roomId) {
  if (!state.isAdmin || !roomId) return null;
  if (state.historyRooms && state.historyRooms[roomId]) {
    return { ...state.historyRooms[roomId], id: roomId, status: 'history', _historySource: 'history' };
  }
  if (state.rooms && state.rooms[roomId] && state.rooms[roomId].status === 'history') {
    return { ...state.rooms[roomId], id: roomId, _historySource: 'rooms' };
  }
  return null;
}

function computeRoomStats(room) {
  const items = getSortedItems(room);
  const triggered = items.filter(i => i.actualStartTs || typeof i.delayMinutes === 'number');
  const delayedItems = triggered.filter(i => (i.delayMinutes || 0) > 0);
  const onTimeItems = triggered.filter(i => (i.delayMinutes || 0) <= 0);
  const maxDelay = delayedItems.reduce((acc, i) => Math.max(acc, i.delayMinutes || 0), 0);
  const lastTriggered = triggered.length ? triggered[triggered.length - 1] : null;
  const completedCount = items.filter(i => i.cueState === 'completed').length;
  const activeIdx = items.findIndex(i => i.id === room.activeItemId);
  return {
    items,
    totalItems: items.length,
    completedCount,
    triggeredCount: triggered.length,
    delayedCount: delayedItems.length,
    onTimeCount: onTimeItems.length,
    maxDelay,
    lastDelay: lastTriggered ? (lastTriggered.delayMinutes || 0) : 0,
    activeIdx,
    activeItem: activeIdx >= 0 ? items[activeIdx] : null,
    nextItem: activeIdx >= 0 && activeIdx + 1 < items.length ? items[activeIdx + 1] : (activeIdx === -1 && items.length > 0 ? items[0] : null)
  };
}

function formatDelayDuration(absMinutes, isEarly = false) {
  const m = Math.abs(Math.round(absMinutes));
  if (m >= 1440) {
    const days = Math.floor(m / 1440);
    const hrs = Math.floor((m % 1440) / 60);
    return hrs > 0 ? `${days} HARI ${hrs}J` : `${days} HARI`;
  }
  if (isEarly && m >= 60) {
    const hrs = Math.floor(m / 60);
    const rem = m % 60;
    return rem > 0 ? `${hrs}J ${rem}M` : `${hrs} JAM`;
  }
  return `${m} MNT`;
}

function renderDelayBadge(delayMinutes, size = 'sm') {
  if (delayMinutes === null || delayMinutes === undefined) {
    return `<span class="inline-flex items-center px-2 py-0.5 rounded font-mono text-[11px] font-semibold bg-elevated text-slate-400 border border-line">MENUNGGU</span>`;
  }
  const d = Number(delayMinutes);
  const sizeCls = size === 'lg'
    ? 'px-3.5 py-1.5 text-sm font-extrabold tracking-wide'
    : 'px-2.5 py-0.5 text-xs font-bold';

  if (d > 0) {
    return `<span class="inline-flex items-center gap-1.5 rounded-md font-mono ${sizeCls} bg-red-600 text-white shadow-sm shadow-red-950/60 animate-delay-badge">
      <svg class="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>
      DELAY +${formatDelayDuration(d, false)}
    </span>`;
  }
  if (d < 0) {
    return `<span class="inline-flex items-center gap-1 rounded-md font-mono ${sizeCls} bg-teal-500/20 text-teal-300 border border-teal-500/40">
      LEBIH CEPAT ${formatDelayDuration(d, true)}
    </span>`;
  }
  return `<span class="inline-flex items-center gap-1.5 rounded-md font-mono ${sizeCls} bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
    <span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
    ON TIME
  </span>`;
}

// Retroactive Auto-Start display fallback: if autoStart is ON and Cue #1 planned time has passed,
// immediately present the room as LIVE starting from Cue #1 planned start time (even before an Admin writes it).
function getEffectiveRoomSnapshot(room, nowMs = serverNow()) {
  if (!room || room.showState === 'live' || !room.autoStart || room.status === 'history') {
    return room;
  }
  const items = getSortedItems(room);
  if (items.length === 0 || !items[0].startTime) return room;
  const targetTs = parsePlannedTimestamp(items[0].startTime, room.date);
  if (targetTs === null || nowMs < targetTs) return room;

  const firstItem = items[0];
  const scheduledStr = formatHHMMSS(new Date(targetTs));
  const clonedItems = { ...(room.items || {}) };
  clonedItems[firstItem.id] = {
    ...firstItem,
    cueState: 'active',
    actualStartTs: targetTs,
    actualStartTime: scheduledStr,
    actualEndTs: null,
    actualEndTime: null,
    delayMinutes: 0
  };
  return {
    ...room,
    showState: 'live',
    startedAt: room.startedAt || targetTs,
    activeItemId: firstItem.id,
    currentDelayMinutes: 0,
    items: clonedItems,
    _retroactiveVirtual: true
  };
}

// Real-time effective delay for an active session:
// Combines start delay + mid-session overtime once remaining time goes minus past ON_TIME_TOLERANCE_SEC (150s).
function getLiveEffectiveDelay(item, nowMs = serverNow()) {
  if (!item) {
    return {
      startDelayMin: 0,
      overtimeSec: 0,
      overtimeMin: 0,
      isOvertimeDelayed: false,
      effectiveDelayMin: 0,
      isDelayed: false
    };
  }
  const startDelayMin = typeof item.delayMinutes === 'number' ? item.delayMinutes : 0;
  const startTs = Number(item.actualStartTs || 0);
  const durSec = Math.max(0, Number(item.duration || 0) * 60);
  const elapsedSec = startTs ? Math.max(0, Math.floor((nowMs - startTs) / 1000)) : 0;
  const overtimeSec = startTs && durSec > 0 ? (elapsedSec - durSec) : 0;
  const isOvertimeDelayed = overtimeSec > ON_TIME_TOLERANCE_SEC;
  const overtimeMin = isOvertimeDelayed ? Math.round(overtimeSec / 60) : 0;
  const effectiveDelayMin = isOvertimeDelayed
    ? (startDelayMin > 0 ? startDelayMin + overtimeMin : overtimeMin)
    : startDelayMin;
  return {
    startDelayMin,
    overtimeSec,
    overtimeMin,
    isOvertimeDelayed,
    effectiveDelayMin,
    isDelayed: effectiveDelayMin > 0
  };
}

function parseHHMMSSToSec(timeStr) {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const m = timeStr.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0);
}

// Evaluates BOTH Start punctuality and Duration punctuality (using ON_TIME_TOLERANCE_SEC = 150s)
// and computes the 3-tier row background tone: 'green' | 'neutral' | 'red' | 'pending'.
function evaluateSessionDualStatus(item, { isActive = false, isCompleted = false, nowMs = serverNow() } = {}) {
  const hasStarted = isActive || isCompleted || Boolean(item.actualStartTs) || typeof item.delayMinutes === 'number';
  if (!hasStarted) {
    return {
      hasStarted: false,
      startDelayMin: null,
      startStatus: 'pending', // 'ontime' | 'early' | 'delay' | 'pending'
      durStatus: 'pending',   // 'ontime' | 'fast' | 'over' | 'running' | 'unknown' | 'pending'
      durDiffMin: null,
      rowTone: 'pending'      // 'green' | 'neutral' | 'red' | 'pending'
    };
  }

  const startDelayMin = typeof item.delayMinutes === 'number' ? item.delayMinutes : 0;
  const startStatus = startDelayMin > 0 ? 'delay' : startDelayMin < 0 ? 'early' : 'ontime';
  const startDelayed = startStatus === 'delay';

  const plannedDurSec = Math.max(0, Number(item.duration || 0) * 60);
  let actualDurSec = null;

  if (isActive && item.actualStartTs) {
    actualDurSec = Math.max(0, Math.floor((nowMs - Number(item.actualStartTs)) / 1000));
  } else if (item.actualStartTs && item.actualEndTs) {
    actualDurSec = Math.max(0, Math.round((Number(item.actualEndTs) - Number(item.actualStartTs)) / 1000));
  } else if (item.actualStartTime && item.actualEndTime) {
    const sSec = parseHHMMSSToSec(item.actualStartTime);
    const eSec = parseHHMMSSToSec(item.actualEndTime);
    if (sSec !== null && eSec !== null) {
      let diff = eSec - sSec;
      if (diff < 0) diff += 86400;
      actualDurSec = diff;
    }
  }

  let durStatus = 'unknown';
  let durDiffMin = null;
  if (actualDurSec !== null && plannedDurSec > 0) {
    const durDiffSec = actualDurSec - plannedDurSec;
    if (isActive) {
      if (durDiffSec > ON_TIME_TOLERANCE_SEC) {
        durStatus = 'over';
        durDiffMin = Math.round(durDiffSec / 60);
      } else {
        durStatus = 'running';
        durDiffMin = 0;
      }
    } else {
      if (Math.abs(durDiffSec) <= ON_TIME_TOLERANCE_SEC) {
        durStatus = 'ontime';
        durDiffMin = 0;
      } else if (durDiffSec < -ON_TIME_TOLERANCE_SEC) {
        durStatus = 'fast';
        durDiffMin = Math.round(Math.abs(durDiffSec) / 60);
      } else {
        durStatus = 'over';
        durDiffMin = Math.round(durDiffSec / 60);
      }
    }
  }

  const durOver = durStatus === 'over';
  let rowTone = 'neutral';
  if (!startDelayed && !durOver) {
    rowTone = 'green';
  } else if (startDelayed && durOver) {
    rowTone = 'red';
  } else {
    rowTone = 'neutral';
  }

  return {
    hasStarted: true,
    startDelayMin,
    startStatus,
    durStatus,
    durDiffMin,
    rowTone
  };
}

function renderDualStatusBadges(evalInfo, align = 'left') {
  if (!evalInfo || !evalInfo.hasStarted) {
    return `<span class="inline-flex items-center px-2 py-0.5 rounded font-mono text-[11px] font-semibold bg-elevated text-slate-400 border border-line">MENUNGGU</span>`;
  }

  let startBadge = '';
  if (evalInfo.startStatus === 'delay') {
    startBadge = `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono text-[11px] font-bold bg-red-600/90 text-white whitespace-nowrap">Start: Delay +${Math.abs(evalInfo.startDelayMin)}m</span>`;
  } else if (evalInfo.startStatus === 'early') {
    startBadge = `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono text-[11px] font-bold bg-teal-500/20 text-teal-300 border border-teal-500/40 whitespace-nowrap">Start: Early -${Math.abs(evalInfo.startDelayMin)}m</span>`;
  } else {
    startBadge = `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono text-[11px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 whitespace-nowrap">Start: On Time</span>`;
  }

  let durBadge = '';
  if (evalInfo.durStatus === 'over') {
    durBadge = `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono text-[11px] font-bold bg-red-600/90 text-white whitespace-nowrap">Durasi: Over +${evalInfo.durDiffMin}m</span>`;
  } else if (evalInfo.durStatus === 'fast') {
    durBadge = `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono text-[11px] font-bold bg-teal-500/20 text-teal-300 border border-teal-500/40 whitespace-nowrap">Durasi: Cepat -${evalInfo.durDiffMin}m</span>`;
  } else if (evalInfo.durStatus === 'ontime') {
    durBadge = `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono text-[11px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 whitespace-nowrap">Durasi: On Time</span>`;
  } else if (evalInfo.durStatus === 'running') {
    durBadge = `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded font-mono text-[11px] font-semibold bg-brand/15 text-brand-soft border border-brand/35 whitespace-nowrap">Durasi: Berjalan</span>`;
  }

  const alignCls = align === 'right' ? 'justify-end' : 'justify-start';
  return `<div class="flex flex-wrap items-center ${alignCls} gap-1">${startBadge}${durBadge}</div>`;
}

function renderFixedTimeBadge() {
  return `<span class="inline-flex items-center px-1.5 py-0.5 rounded bg-orange-500/20 text-orange-300 border border-orange-500/40 font-mono text-[10px] font-bold uppercase tracking-wide shrink-0">FIXED TIME</span>`;
}

function checkItemGap(room, editingItemId, startTime, isHardTime) {
  if (isHardTime || !startTime || !/^\d{2}:\d{2}$/.test(startTime)) {
    return { hasGap: false };
  }
  const items = getSortedItems(room);
  const idx = editingItemId ? items.findIndex(i => i.id === editingItemId) : items.length;
  if (idx <= 0) return { hasGap: false };
  const prev = items[idx - 1];
  if (!prev || !prev.startTime) return { hasGap: false };
  const prevEnd = addMinutesToHHMM(prev.startTime, prev.duration);
  if (!prevEnd || startTime === prevEnd) return { hasGap: false, prevEnd, prevTitle: prev.title };
  return { hasGap: true, prevEnd, prevTitle: prev.title };
}

function buildActualStartTimestamp(hhmm, referenceStartTs) {
  if (!hhmm || !/^\d{2}:\d{2}$/.test(hhmm)) return null;
  const [h, m] = hhmm.split(':').map(Number);
  const base = referenceStartTs ? new Date(referenceStartTs) : serverDate();
  return new Date(base.getFullYear(), base.getMonth(), base.getDate(), h, m, 0, 0).getTime();
}

function buildActualEndTimestamp(hhmm, referenceStartTs) {
  if (!hhmm || !/^\d{2}:\d{2}$/.test(hhmm)) return null;
  const [h, m] = hhmm.split(':').map(Number);
  const base = referenceStartTs ? new Date(referenceStartTs) : serverDate();
  const endDate = new Date(base.getFullYear(), base.getMonth(), base.getDate(), h, m, 0, 0);
  // Handle midnight crossover if end time is earlier than start time by > 12h
  if (referenceStartTs && endDate.getTime() < referenceStartTs - 12 * 3600 * 1000) {
    endDate.setDate(endDate.getDate() + 1);
  }
  return endDate.getTime();
}

// ==================== 4. TOAST & ALERT HELPERS ====================
function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  const colors = {
    success: 'bg-emerald-950/95 border-emerald-600 text-emerald-100',
    error: 'bg-red-950/95 border-red-600 text-red-100',
    warning: 'bg-orange-950/95 border-orange-500 text-orange-100',
    info: 'bg-elevated/95 border-line-strong text-slate-100'
  };
  const toast = document.createElement('div');
  toast.className = `pointer-events-auto px-4 py-3 rounded-xl border shadow-xl text-sm font-medium flex items-center justify-between gap-3 transition-all duration-200 ${colors[type] || colors.info}`;
  toast.innerHTML = `<span>${escapeHtml(message)}</span>`;
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(8px)';
    setTimeout(() => toast.remove(), 220);
  }, 3400);
}

function showGlobalAlert(htmlMessage) {
  const el = document.getElementById('global-alert');
  document.getElementById('global-alert-text').innerHTML = htmlMessage;
  el.classList.remove('d-none');
}

function hideGlobalAlert() {
  document.getElementById('global-alert').classList.add('d-none');
}

function openModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('d-none');
  try {
    window.dispatchEvent(new CustomEvent('camvis:overlay-open', { detail: { id } }));
  } catch (_) {}
}

function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.classList.add('d-none');
}

function openConfirm({ title, message, okText = 'Ya, Lanjutkan', cancelText = 'Batal', danger = false, onConfirm }) {
  document.getElementById('confirm-title').textContent = title;
  document.getElementById('confirm-message').textContent = message;
  document.getElementById('btn-confirm-cancel').textContent = cancelText;
  const okBtn = document.getElementById('btn-confirm-ok');
  okBtn.textContent = okText;
  okBtn.className = danger
    ? 'px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-white text-sm font-bold transition-colors'
    : 'px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-sm font-bold transition-colors';
  state.confirmCallback = onConfirm;
  openModal('modal-confirm');
}


// ==================== 9. FIREBASE WRITE OPERATIONS (ADMIN ONLY) ====================
function requireAdmin() {
  if (!state.isAdmin) {
    showToast('Silakan login sebagai Admin terlebih dahulu.', 'warning');
    openModal('modal-login');
    return false;
  }
  return true;
}

function requirePermission(permKey, message = 'Akun Anda tidak memiliki izin untuk melakukan tindakan ini.') {
  if (!requireAdmin()) return false;
  if (!hasPermission(permKey)) {
    showToast(message, 'error');
    return false;
  }
  return true;
}

function handleWriteError(err, fallbackMsg) {
  console.error(err);
  if (err && err.code === 'PERMISSION_DENIED') {
    showToast('Izin ditolak oleh server. Pastikan akun Anda aktif dan memiliki hak akses yang sesuai.', 'error');
  } else {
    showToast(fallbackMsg || err.message || 'Terjadi kesalahan saat menyimpan.', 'error');
  }
}

const SHEETJS_URL = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';
const SHEETJS_SRI = 'sha384-EnyY0/GSHQGSxSgMwaIPzSESbqoOLSexfnSMN2AP+39Ckmn92stwABZynq1JyzdT';
let sheetJsLoadPromise = null;

function ensureSheetJsLoaded() {
  if (typeof window !== 'undefined' && typeof window.XLSX !== 'undefined') {
    return Promise.resolve(window.XLSX);
  }
  if (sheetJsLoadPromise) return sheetJsLoadPromise;
  sheetJsLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = SHEETJS_URL;
    script.integrity = SHEETJS_SRI;
    script.crossOrigin = 'anonymous';
    script.async = true;
    script.onload = () => {
      if (typeof window.XLSX !== 'undefined') {
        resolve(window.XLSX);
      } else {
        sheetJsLoadPromise = null;
        reject(new Error('Library Excel selesai dimuat tetapi tidak tersedia.'));
      }
    };
    script.onerror = () => {
      sheetJsLoadPromise = null;
      script.remove();
      reject(new Error('Gagal memuat library Excel. Periksa koneksi internet Anda lalu coba lagi.'));
    };
    document.head.appendChild(script);
  });
  return sheetJsLoadPromise;
}

const HEIC_LIB_URL = 'https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js';
const HEIC_LIB_SRI = 'sha384-OTofQ0MEeiSgh62havBcemCIK0gqj809wX6UA0uPISNMRnR6NZyCdGzX3SbLrgwL';
let heicLibLoadPromise = null;

function isHeicImageFile(file) {
  if (!file) return false;
  const type = String(file.type || '').toLowerCase();
  const name = String(file.name || '').toLowerCase();
  return /^image\/(heic|heif|heic-sequence|heif-sequence)$/.test(type) || /\.(heic|heif)$/.test(name);
}

function ensureHeic2AnyLoaded() {
  if (typeof window !== 'undefined' && typeof window.heic2any === 'function') {
    return Promise.resolve(window.heic2any);
  }
  if (heicLibLoadPromise) return heicLibLoadPromise;
  heicLibLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = HEIC_LIB_URL;
    script.integrity = HEIC_LIB_SRI;
    script.crossOrigin = 'anonymous';
    script.async = true;
    script.onload = () => {
      if (typeof window.heic2any === 'function') {
        resolve(window.heic2any);
      } else {
        heicLibLoadPromise = null;
        reject(new Error('Library konverter HEIC/HEIF selesai dimuat tetapi tidak tersedia.'));
      }
    };
    script.onerror = () => {
      heicLibLoadPromise = null;
      script.remove();
      reject(new Error('Gagal memuat konverter HEIC/HEIF. Periksa koneksi internet Anda lalu coba lagi.'));
    };
    document.head.appendChild(script);
  });
  return heicLibLoadPromise;
}

function canBrowserDecodeImageBlob(blob) {
  return new Promise((resolve) => {
    if (typeof URL === 'undefined' || typeof Image === 'undefined') {
      resolve(false);
      return;
    }
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      const ok = Boolean(img.naturalWidth && img.naturalHeight);
      URL.revokeObjectURL(url);
      resolve(ok);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(false);
    };
    img.src = url;
  });
}

async function normalizeImageFileForBrowser(file) {
  if (!file) throw new Error('File gambar tidak ditemukan.');
  if (!isHeicImageFile(file)) return file;

  // Safari (iOS/macOS) can decode HEIC/HEIF natively without downloading the converter
  if (await canBrowserDecodeImageBlob(file)) {
    return file;
  }

  const converter = await ensureHeic2AnyLoaded();
  const converted = await converter({
    blob: file,
    toType: 'image/jpeg',
    quality: 0.9
  });
  const outBlob = Array.isArray(converted) ? converted[0] : converted;
  if (!(outBlob instanceof Blob)) {
    throw new Error('Gagal mengonversi foto HEIC/HEIF ke JPEG.');
  }
  const baseName = String(file.name || 'photo').replace(/\.(heic|heif)$/i, '') || 'photo';
  return new File([outBlob], `${baseName}.jpg`, { type: 'image/jpeg' });
}

function formatRupiah(amount) {
  const num = Number(amount || 0);
  if (!Number.isFinite(num)) return 'Rp 0';
  return `Rp ${Math.max(0, Math.round(num)).toLocaleString('id-ID')}`;
}

function parseDelimitedMatrix(rawText, delimiter = '\t') {
  const rows = [];
  let curRow = [];
  let curCell = '';
  let inQuotes = false;
  const str = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inQuotes) {
      if (ch === '"' && str[i + 1] === '"') {
        curCell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        curCell += ch;
      }
    } else if (ch === '"' && curCell === '') {
      inQuotes = true;
    } else if (ch === delimiter) {
      curRow.push(curCell);
      curCell = '';
    } else if (ch === '\n') {
      curRow.push(curCell);
      rows.push(curRow);
      curRow = [];
      curCell = '';
    } else {
      curCell += ch;
    }
  }
  if (curCell !== '' || curRow.length > 0) {
    curRow.push(curCell);
    rows.push(curRow);
  }
  return rows;
}

function timeToMinutes(hhmm) {
  if (!hhmm || typeof hhmm !== 'string') return null;
  const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function minutesToHHMM(totalMin) {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(totalMin)));
  return `${pad2(Math.floor(clamped / 60))}:${pad2(clamped % 60)}`;
}

function formatDurationId(totalMin) {
  const m = Math.max(0, Math.round(totalMin));
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h > 0 && rem > 0) return `${h} jam ${rem} mnt`;
  if (h > 0) return `${h} jam`;
  return `${rem} mnt`;
}

function unsubscribeKey(key) {
  if (typeof state[key] === 'function') {
    try { state[key](); } catch (_) {}
  }
  state[key] = null;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetch(url, {
      ...options,
      signal: controller ? controller.signal : options.signal
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isPicAssignedToRoom(room, picId) {
  if (!room || !picId) return false;
  if (room.assignedPicIds && room.assignedPicIds[picId] === true) return true;
  if (room.eventGroupId && state.memberAttendance && state.memberAttendance[room.eventGroupId]) {
    return true;
  }
  return false;
}

function filterRoomsForCurrentUser(rooms = []) {
  if (!Array.isArray(rooms)) return [];
  if (isMemberUser()) {
    const picId = state.linkedPicId;
    if (!picId) return [];
    return rooms.filter((r) => isPicAssignedToRoom(r, picId));
  }
  return rooms;
}

const SHORT_MONTHS_ID = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

function formatScheduleDateId(rawDate) {
  const s = String(rawDate || '').trim();
  if (!s) return '-';
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const dt = new Date(y, mo - 1, d);
    if (dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d) {
      return `${d} ${SHORT_MONTHS_ID[mo - 1]} ${y}`;
    }
  }
  return s;
}

function formatScheduleTimePart(rawTime) {
  const s = String(rawTime || '').trim();
  if (!s) return '';
  const m = s.match(/^(\d{1,2})[:.](\d{2})/);
  if (!m) return s;
  return `${String(Number(m[1])).padStart(2, '0')}:${m[2]}`;
}

function formatScheduleTimeRange(start, end) {
  const st = formatScheduleTimePart(start);
  const en = formatScheduleTimePart(end);
  if (st && en) return `${st}–${en} WIB`;
  if (st) return `${st} WIB`;
  if (en) return `${en} WIB`;
  return '-';
}

export {
  addMinutesToHHMM,
  buildActualEndTimestamp,
  buildActualStartTimestamp,
  calculateDelayMinutes,
  checkItemGap,
  clampText,
  closeModal,
  computeRoomStats,
  ensureSheetJsLoaded,
  escapeHtml,
  evaluateSessionDualStatus,
  fetchWithTimeout,
  filterRoomsForCurrentUser,
  findHistoryRoomById,
  formatCountdown,
  formatDateReadable,
  formatDateTimeReadable,
  formatDelayDuration,
  formatDurationId,
  formatHHMM,
  formatHHMMSS,
  formatRupiah,
  formatScheduleDateId,
  formatScheduleTimeRange,
  getActiveRoomList,
  getEffectiveRoomSnapshot,
  getHistoryRoomList,
  getLiveEffectiveDelay,
  getSafePhotoDataUrl,
  getSortedItems,
  handleWriteError,
  hideGlobalAlert,
  isHeicImageFile,
  isPicAssignedToRoom,
  isValidHHMM,
  minutesToHHMM,
  normalizeImageFileForBrowser,
  openConfirm,
  openModal,
  pad2,
  parseDelimitedMatrix,
  parsePlannedTimestamp,
  renderDelayBadge,
  renderDualStatusBadges,
  renderFixedTimeBadge,
  requireAdmin,
  requirePermission,
  sanitizeDurationMinutes,
  sanitizePhotoDataUrlForWrite,
  serverNow,
  showGlobalAlert,
  showToast,
  timeToMinutes,
  todayISO,
  unsubscribeKey
};
