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

// ==================== 4. TOAST, CONFIRM & CAMVIS UI HELPERS ====================
const CV_SVG_PATHS = {
  home: '<path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/>',
  monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>',
  monitorLive: '<circle cx="12" cy="10" r="1"/><path d="M22 12v3a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9"/><path d="M12 17v4"/><path d="M8 21h8"/><circle cx="19" cy="5" r="2"/>',
  monitorPulse: '<rect x="2" y="3" width="20" height="14" rx="2"/><polyline points="6 10 9.5 10 11 7 13.5 13 15 10 18 10"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>',
  radio: '<circle cx="12" cy="12" r="2"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49m-8.48-.01a6 6 0 0 1 0-8.49m11.31-2.82a10 10 0 0 1 0 14.14m-14.14 0a10 10 0 0 1 0-14.14"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
  calendarDots: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/><path d="M8 14h.01"/><path d="M12 14h.01"/><path d="M16 14h.01"/><path d="M8 18h.01"/><path d="M12 18h.01"/><path d="M16 18h.01"/>',
  calendarCheck: '<rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><path d="m9 16 2 2 4-4"/>',
  clipboard: '<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1" ry="1"/>',
  clipboardCheck: '<path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/><polyline points="9 14 11 16 15 12"/>',
  clipboardList: '<rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/>',
  banknote: '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/>',
  dollar: '<line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>',
  schoolBuilding: '<path d="M14 22v-4a2 2 0 1 0-4 0v4"/><path d="m18 10 4 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8l4-2"/><path d="M18 5v17"/><path d="m4 6 8-4 8 4"/><path d="M6 5v17"/><circle cx="12" cy="9" r="2"/>',
  school: '<path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/>',
  layoutGrid: '<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>',
  layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  userPlus: '<path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="20" y1="8" x2="20" y2="14"/><line x1="23" y1="11" x2="17" y2="11"/>',
  userCheck: '<path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><polyline points="17 11 19 13 23 9"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  menu: '<line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="18" x2="21" y2="18"/>',
  logOut: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
  chevronRight: '<polyline points="9 18 15 12 9 6"/>',
  chevronDown: '<polyline points="6 9 12 15 18 9"/>',
  chevronLeft: '<polyline points="15 18 9 12 15 6"/>',
  arrowLeft: '<line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>',
  arrowRight: '<line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/>',
  arrowUp: '<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>',
  arrowDown: '<line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/>',
  x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  checkCircle: '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/>',
  alert: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>',
  alertTriangle: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  wifi: '<path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/>',
  wifiOff: '<line x1="1" y1="1" x2="23" y2="23"/><path d="M16.72 11.06A10.94 10.94 0 0 1 19 12.55"/><path d="M5 12.55a10.94 10.94 0 0 1 5.17-2.39"/><path d="M10.71 5.05A16 16 0 0 1 22.58 9"/><path d="M1.42 9a15.91 15.91 0 0 1 4.7-2.88"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>',
  trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  archive: '<polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/>',
  rotateCcw: '<polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/>',
  rotateCw: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  printer: '<polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  eye: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>',
  search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  lock: '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  unlock: '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
  folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
  fileText: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/>',
  award: '<circle cx="12" cy="8" r="7"/><polyline points="8.21 13.89 7 23 12 20 17 23 15.79 13.88"/>',
  send: '<line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>',
  mail: '<path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/>',
  message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  sliders: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
  zoomIn: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/>',
  zoomOut: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/>',
  camera: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
  user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>'
};

function cvIcon(name, size = 18, extraClass = '') {
  const path = CV_SVG_PATHS[name] || CV_SVG_PATHS.info;
  return `<svg class="shrink-0 ${extraClass}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

function cvSpinIcon(size = 16, extraClass = '') {
  return `<svg class="animate-spin shrink-0 ${extraClass}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><circle cx="12" cy="12" r="9" opacity="0.25"/><path d="M21 12a9 9 0 0 0-9-9" stroke-linecap="round"/></svg>`;
}

function cvBadge(label, tone = 'neutral', iconName = '') {
  const allowed = ['success', 'warning', 'danger', 'info', 'navy', 'gold', 'neutral'];
  const t = allowed.includes(tone) ? tone : 'neutral';
  const ic = iconName ? `${cvIcon(iconName, 12)}` : '';
  return `<span class="cv-badge cv-badge-${t}">${ic}<span>${escapeHtml(label)}</span></span>`;
}

function getInitials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return 'CV';
}

const ID_DAYS_SHORT = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
const ID_DAYS_LONG = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const ID_MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const ID_MONTHS_LONG = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

function parseDateSafe(input) {
  if (input instanceof Date) return Number.isNaN(input.getTime()) ? null : input;
  if (typeof input === 'number' && Number.isFinite(input)) {
    const d = new Date(input);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const str = String(input || '').trim();
  if (!str) return null;
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (isoMatch) {
    return new Date(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
  }
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatDateLongId(input, withWeekday = true) {
  const d = parseDateSafe(input);
  if (!d) return '-';
  const base = `${d.getDate()} ${ID_MONTHS_LONG[d.getMonth()]} ${d.getFullYear()}`;
  return withWeekday ? `${ID_DAYS_LONG[d.getDay()]}, ${base}` : base;
}

function formatDateShortId(input, withWeekday = false) {
  const d = parseDateSafe(input);
  if (!d) return '-';
  const base = `${d.getDate()} ${ID_MONTHS_SHORT[d.getMonth()]} ${d.getFullYear()}`;
  return withWeekday ? `${ID_DAYS_SHORT[d.getDay()]}, ${base}` : base;
}

function formatDotTimeId(ts) {
  const d = parseDateSafe(ts);
  if (!d) return '-';
  return `${pad2(d.getHours())}.${pad2(d.getMinutes())}`;
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const meta = {
    success: { cls: 'cv-toast-success', icon: 'checkCircle', ms: 3400 },
    error: { cls: 'cv-toast-error', icon: 'alert', ms: 6500 },
    warning: { cls: 'cv-toast-warning', icon: 'alertTriangle', ms: 5500 },
    info: { cls: 'cv-toast-info', icon: 'info', ms: 3400 }
  };
  const cfg = meta[type] || meta.info;
  const toast = document.createElement('div');
  toast.className = `cv-toast ${cfg.cls}`;
  if (type === 'error') {
    toast.setAttribute('role', 'alert');
    toast.setAttribute('aria-live', 'assertive');
  }
  toast.innerHTML = `${cvIcon(cfg.icon, 16)}<span class="min-w-0">${escapeHtml(message)}</span><button type="button" class="cv-toast-close" aria-label="Tutup notifikasi">${cvIcon('x', 14)}</button>`;
  const dismiss = () => {
    if (toast.dataset.leaving === '1') return;
    toast.dataset.leaving = '1';
    toast.classList.add('is-leaving');
    setTimeout(() => toast.remove(), 220);
  };
  toast.querySelector('.cv-toast-close')?.addEventListener('click', dismiss);
  container.appendChild(toast);
  const timer = setTimeout(dismiss, cfg.ms);
  toast.addEventListener('mouseenter', () => clearTimeout(timer), { once: true });
}

function showGlobalAlert(htmlMessage) {
  const el = document.getElementById('global-alert');
  document.getElementById('global-alert-text').innerHTML = htmlMessage;
  el.classList.remove('d-none');
}

function hideGlobalAlert() {
  document.getElementById('global-alert').classList.add('d-none');
}

const MODAL_FOCUS_RETURN = new Map();
const FOCUSABLE_SEL = 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

let modalTrapBound = false;
function ensureModalFocusTrap() {
  if (modalTrapBound || typeof document === 'undefined') return;
  modalTrapBound = true;
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const visibleDialogs = Array.from(document.querySelectorAll('[role="dialog"]')).filter((d) => {
      if (d.classList.contains('d-none')) return false;
      const st = window.getComputedStyle(d);
      return st.display !== 'none' && st.visibility !== 'hidden';
    });
    const topDialog = visibleDialogs[visibleDialogs.length - 1];
    if (!topDialog) return;
    const focusables = Array.from(topDialog.querySelectorAll(FOCUSABLE_SEL)).filter((node) => node.offsetParent !== null);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (!topDialog.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
      return;
    }
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });
}

function openModal(id) {
  const el = document.getElementById(id);
  if (!el) return;
  ensureModalFocusTrap();
  if (document.activeElement instanceof HTMLElement && !el.contains(document.activeElement)) {
    MODAL_FOCUS_RETURN.set(id, document.activeElement);
  }
  el.classList.remove('d-none');
  try {
    window.dispatchEvent(new CustomEvent('camvis:overlay-open', { detail: { id } }));
  } catch (_) {}
  if (id !== 'modal-confirm') {
    requestAnimationFrame(() => {
      const target = el.querySelector('input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])');
      if (target && typeof target.focus === 'function') {
        try { target.focus(); } catch (_) {}
      }
    });
  }
}

function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.classList.add('d-none');
  const prev = MODAL_FOCUS_RETURN.get(id);
  MODAL_FOCUS_RETURN.delete(id);
  if (prev && prev.isConnected && typeof prev.focus === 'function') {
    try { prev.focus(); } catch (_) {}
  }
}

function closeConfirmModal() {
  state.confirmCallback = null;
  state._confirmExpected = null;
  const typeInput = document.getElementById('confirm-type-input');
  if (typeInput) typeInput.value = '';
  const okBtn = document.getElementById('btn-confirm-ok');
  if (okBtn) okBtn.disabled = false;
  closeModal('modal-confirm');
  const prev = state._confirmLastFocus;
  state._confirmLastFocus = null;
  if (prev && typeof prev.focus === 'function' && prev.isConnected) {
    try { prev.focus(); } catch (_) {}
  }
}

function openConfirm({
  title,
  message,
  okText = 'Ya, Lanjutkan',
  cancelText = 'Batal',
  danger = false,
  impacts = [],
  typeToConfirm = null,
  onConfirm
}) {
  state._confirmLastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  document.getElementById('confirm-title').textContent = title || 'Konfirmasi';
  document.getElementById('confirm-message').textContent = message || '';

  const impactsEl = document.getElementById('confirm-impacts');
  if (impactsEl) {
    const items = Array.isArray(impacts) ? impacts.filter(Boolean) : [];
    if (items.length) {
      impactsEl.innerHTML = items.map((line) => (
        `<li class="cv-confirm-impact-item">${cvIcon('alert', 14)}<span>${escapeHtml(String(line))}</span></li>`
      )).join('');
      impactsEl.classList.remove('d-none');
    } else {
      impactsEl.innerHTML = '';
      impactsEl.classList.add('d-none');
    }
  }

  const typeWrap = document.getElementById('confirm-type-wrap');
  const typeLabel = document.getElementById('confirm-type-label');
  const typeInput = document.getElementById('confirm-type-input');
  let expectedText = '';
  if (typeToConfirm) {
    if (typeof typeToConfirm === 'string') {
      expectedText = typeToConfirm.trim();
    } else if (typeof typeToConfirm === 'object' && typeToConfirm.expected) {
      expectedText = String(typeToConfirm.expected).trim();
    }
  }
  state._confirmExpected = expectedText || null;

  if (typeWrap && typeInput) {
    if (expectedText) {
      const customLabel = (typeof typeToConfirm === 'object' && typeToConfirm.label)
        ? String(typeToConfirm.label)
        : `Ketik "${expectedText}" untuk mengonfirmasi`;
      if (typeLabel) typeLabel.textContent = customLabel;
      typeInput.value = '';
      typeInput.placeholder = expectedText;
      typeWrap.classList.remove('d-none');
    } else {
      typeInput.value = '';
      typeWrap.classList.add('d-none');
    }
  }

  document.getElementById('btn-confirm-cancel').textContent = cancelText;
  const okBtn = document.getElementById('btn-confirm-ok');
  okBtn.textContent = okText;
  okBtn.className = danger
    ? 'cv-btn cv-btn-danger cv-btn-sm'
    : 'cv-btn cv-btn-primary cv-btn-sm';
  okBtn.disabled = Boolean(expectedText);
  state.confirmCallback = onConfirm;
  openModal('modal-confirm');

  requestAnimationFrame(() => {
    try {
      if (expectedText && typeInput) {
        typeInput.focus();
      } else {
        const cancelBtn = document.getElementById('btn-confirm-cancel');
        if (danger && cancelBtn) cancelBtn.focus();
        else okBtn.focus();
      }
    } catch (_) {}
  });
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
  closeConfirmModal,
  closeModal,
  computeRoomStats,
  cvBadge,
  cvIcon,
  cvSpinIcon,
  ensureSheetJsLoaded,
  escapeHtml,
  evaluateSessionDualStatus,
  fetchWithTimeout,
  filterRoomsForCurrentUser,
  findHistoryRoomById,
  formatCountdown,
  formatDateLongId,
  formatDateReadable,
  formatDateShortId,
  formatDateTimeReadable,
  formatDelayDuration,
  formatDotTimeId,
  formatDurationId,
  formatHHMM,
  formatHHMMSS,
  formatRupiah,
  formatScheduleDateId,
  formatScheduleTimeRange,
  getActiveRoomList,
  getEffectiveRoomSnapshot,
  getHistoryRoomList,
  getInitials,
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
