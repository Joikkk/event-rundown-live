import {
  EmailAuthProvider,
  reauthenticateWithCredential,
  updatePassword
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  checkAndPerformAutoCheckIn,
  renderMemberAttendanceSection
} from './attendance.js';
import {
  openPicCropModal
} from './cropper.js';
import {
  MASTER_UID,
  auth,
  db,
  get,
  onValue,
  push,
  ref,
  update
} from './firebase.js';
import {
  navigateTo,
  renderAll,
  scheduleRender,
  unmountProtectedView
} from './main.js';
import {
  GEN_PRESET_OPTIONS,
  canAccessSelfPortal,
  encodeEmailIndexKey,
  getActorLabel,
  getAvailableGenOptions,
  getPrimaryGenSortValue,
  hasPermission,
  isBphUser,
  isCaBphUser,
  isMasterUser,
  isMemberUser,
  logAccountActivity,
  normalizeEmail,
  normalizeGensList,
  renderGenBadgesHtml,
  renderRoleBadgeHtml
} from './permissions.js';
import {
  state
} from './state.js';
import {
  clampText,
  closeModal,
  escapeHtml,
  formatDateReadable,
  formatDateTimeReadable,
  getSafePhotoDataUrl,
  handleWriteError,
  openConfirm,
  openModal,
  pad2,
  requirePermission,
  sanitizePhotoDataUrlForWrite,
  showToast,
  todayISO
} from './utils.js';

// Admin-Only PIC Subscriptions (/pics + /picSchedules ONLY — /picProfiles loaded lazily on Daftar/Detail PIC, never on #jadwal)
function unsubscribeAdminPics() {
  if (typeof state.picsUnsub === 'function') {
    try { state.picsUnsub(); } catch (_) {}
    state.picsUnsub = null;
  }
  if (typeof state.picSchedulesUnsub === 'function') {
    try { state.picSchedulesUnsub(); } catch (_) {}
    state.picSchedulesUnsub = null;
  }
  state.pics = {};
  state.picSchedules = {};
  state.picProfilesCache = {};
  state.picProfilesAllLoaded = false;
  state.picProfilesLoading = false;
  state.picAccessError = false;
  state.selectedPicId = null;
  state.picEditDraft = null;
  state.picCropSession = null;
  state.picCropMode = null;
  state.picMajorFilter = [];
  state.picMajorDropdownOpen = false;
  state.picBulkRows = [];
  state.picBulkSourceName = '';
}

function subscribeAdminPics() {
  unsubscribeAdminPics();
  if (!state.isAdmin) return;

  if (hasPermission('picsRead') || hasPermission('roomsWrite')) {
    state.picsUnsub = onValue(
      ref(db, 'pics'),
      (snapshot) => {
        state.picAccessError = false;
        state.pics = snapshot.val() || {};
        // Auto-resolve linkedPicId from /pics if account node missed it (safeguard for Ca-BPH & BPH self-portal)
        if (!state.linkedPicId && canAccessSelfPortal() && state.user?.uid) {
          const matchedEntry = Object.entries(state.pics).find(
            ([, p]) => p && typeof p === 'object' && p.linkedUid === state.user.uid
          );
          if (matchedEntry) {
            state.linkedPicId = matchedEntry[0];
            subscribeMemberPicData(matchedEntry[0]);
          }
        }
        scheduleRender();
      },
      (error) => {
        if (error && error.code === 'PERMISSION_DENIED') {
          state.picAccessError = true;
        }
        state.pics = {};
        scheduleRender();
      }
    );
  }

  if (hasPermission('picSchedulesRead')) {
    state.picSchedulesUnsub = onValue(
      ref(db, 'picSchedules'),
      (snapshot) => {
        state.picSchedules = snapshot.val() || {};
        scheduleRender();
      },
      (error) => {
        if (error && error.code === 'PERMISSION_DENIED') {
          state.picAccessError = true;
        }
        state.picSchedules = {};
        scheduleRender();
      }
    );
  }
}

const picProfileInFlight = new Map();
const picPhotoInFlight = new Map();

async function loadPicProfileOnDemand(picId, forceRefresh = false) {
  const isSelfPic = Boolean(state.linkedPicId && picId === state.linkedPicId);
  if ((!hasPermission('picProfilesRead') && !isSelfPic) || !picId) return null;
  if (!forceRefresh && state.picProfilesCache[picId] && !state.picProfilesCache[picId]._photoOnly) {
    return state.picProfilesCache[picId];
  }
  if (!forceRefresh && picProfileInFlight.has(picId)) {
    return picProfileInFlight.get(picId);
  }
  const req = (async () => {
    try {
      const snap = await get(ref(db, `picProfiles/${picId}`));
      const val = snap.val() || {};
      state.picProfilesCache[picId] = val;
      return val;
    } catch (err) {
      if (err && err.code === 'PERMISSION_DENIED') {
        state.picAccessError = true;
      }
      return state.picProfilesCache[picId] || {};
    } finally {
      picProfileInFlight.delete(picId);
    }
  })();
  picProfileInFlight.set(picId, req);
  return req;
}

// Photo-only lazy loader: allows accounts with picsRead ("Lihat List PIC") to view PIC avatars
// without needing picProfilesRead (sensitive phone/email/bank fields remain protected).
async function loadPicPhotoOnDemand(picId, forceRefresh = false) {
  if (!picId) return null;
  if (hasPermission('picProfilesRead')) {
    return loadPicProfileOnDemand(picId, forceRefresh);
  }
  if (!hasPermission('picsRead')) return null;
  if (!forceRefresh && state.picProfilesCache[picId]) {
    return state.picProfilesCache[picId];
  }
  if (!forceRefresh && picPhotoInFlight.has(picId)) {
    return picPhotoInFlight.get(picId);
  }
  const req = (async () => {
    try {
      const snap = await get(ref(db, `picProfiles/${picId}/photoDataUrl`));
      const photoUrl = typeof snap.val() === 'string' ? snap.val() : '';
      const entry = { ...(state.picProfilesCache[picId] || {}), photoDataUrl: photoUrl, _photoOnly: true };
      state.picProfilesCache[picId] = entry;
      return entry;
    } catch (_) {
      return state.picProfilesCache[picId] || { photoDataUrl: '', _photoOnly: true };
    } finally {
      picPhotoInFlight.delete(picId);
    }
  })();
  picPhotoInFlight.set(picId, req);
  return req;
}

// Lazily fetch /picProfiles once when Admin opens Daftar PIC (#pic-data),
// keeping Cek Jadwal PIC (#jadwal) lightweight without profile images.
async function ensurePicListProfilesLoaded(forceRefresh = false) {
  if (!hasPermission('picProfilesRead')) return;
  if (!forceRefresh && (state.picProfilesAllLoaded || state.picProfilesLoading)) return;
  state.picProfilesLoading = true;
  try {
    const snap = await get(ref(db, 'picProfiles'));
    const allProfiles = snap.val() || {};
    Object.entries(allProfiles).forEach(([pid, prof]) => {
      state.picProfilesCache[pid] = prof || {};
    });
    state.picProfilesAllLoaded = true;
    if (state.isAdmin && state.view === 'pic-data') {
      renderPicDataView();
    }
  } catch (err) {
    if (err && err.code === 'PERMISSION_DENIED') {
      state.picAccessError = true;
    }
  } finally {
    state.picProfilesLoading = false;
  }
}

// Login Form Hard Reset (prevents browser autofill restoring previous session credentials after logout)

// ==================== 7D. MODUL JADWAL PIC & DATA PIC (ADMIN ONLY, DYNAMIC DOM) ====================
const PIC_DAYS = [
  { key: 'senin', label: 'Senin', short: 'Sen', jsDay: 1 },
  { key: 'selasa', label: 'Selasa', short: 'Sel', jsDay: 2 },
  { key: 'rabu', label: 'Rabu', short: 'Rab', jsDay: 3 },
  { key: 'kamis', label: 'Kamis', short: 'Kam', jsDay: 4 },
  { key: 'jumat', label: 'Jumat', short: 'Jum', jsDay: 5 },
  { key: 'sabtu', label: 'Sabtu', short: 'Sab', jsDay: 6 }
];

const PIC_MAJORS = [
  { code: 'IF', name: 'Informatika', aliases: ['if', 'informatika', 'teknik informatika'] },
  { code: 'SI', name: 'Sistem Informasi', aliases: ['si', 'sistem informasi'] },
  { code: 'TF', name: 'Teknik Fisika', aliases: ['tf', 'teknik fisika'] },
  { code: 'TE', name: 'Teknik Elektro', aliases: ['te', 'teknik elektro'] },
  { code: 'TK', name: 'Teknik Komputer', aliases: ['tk', 'teknik komputer'] },
  { code: 'AI', name: 'Artificial Intelligence', aliases: ['ai', 'artificial intelligence', 'kecerdasan buatan'] },
  { code: 'SC', name: 'Strategic Communication', aliases: ['sc', 'strategic communication', 'ilmu komunikasi', 'komunikasi'] },
  { code: 'JR', name: 'Journalism & Content Creation', aliases: ['jr', 'journalism', 'jurnalistik', 'journalism & content creation', 'journalism and content creation'] },
  { code: 'MAN', name: 'Manajemen', aliases: ['man', 'manajemen', 'management'] },
  { code: 'AKUN', name: 'Akuntansi', aliases: ['akun', 'akuntansi', 'accounting'] },
  { code: 'DKV', name: 'Design Komunikasi Visual', aliases: ['dkv', 'design komunikasi visual', 'desain komunikasi visual'] },
  { code: 'FILM', name: 'Film', aliases: ['film', 'film & animasi', 'film dan animasi'] },
  { code: 'ARSI', name: 'Arsitektur', aliases: ['arsi', 'arsitektur', 'arisitektur'] },
  { code: 'HTL', name: 'D3 Hotel Operations', aliases: ['htl', 'd3 hotel operations', 'hotel operations', 'perhotelan', 'hotel'] }
];

function resolvePicMajorCode(raw) {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return '';
  const lower = cleaned.toLowerCase();
  // 1. Exact code match or parenthesized code e.g. "Informatika (IF)" or "IF - Informatika"
  const parenMatch = cleaned.match(/\(([A-Za-z0-9]{2,6})\)/);
  if (parenMatch) {
    const parenCode = parenMatch[1].toUpperCase();
    const foundByParen = PIC_MAJORS.find((m) => m.code === parenCode);
    if (foundByParen) return foundByParen.code;
  }
  const dashPrefix = cleaned.match(/^([A-Za-z0-9]{2,6})\s*[-–—:]/);
  if (dashPrefix) {
    const prefCode = dashPrefix[1].toUpperCase();
    const foundByPref = PIC_MAJORS.find((m) => m.code === prefCode);
    if (foundByPref) return foundByPref.code;
  }
  // 2. Direct code / full name / alias match
  const stripped = lower.replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
  for (const m of PIC_MAJORS) {
    if (m.code.toLowerCase() === lower || m.name.toLowerCase() === lower || m.name.toLowerCase() === stripped) {
      return m.code;
    }
    if (m.aliases.includes(lower) || m.aliases.includes(stripped)) {
      return m.code;
    }
  }
  return '';
}

function getPicMajorMeta(codeOrRaw) {
  const code = resolvePicMajorCode(codeOrRaw);
  if (!code) return null;
  return PIC_MAJORS.find((m) => m.code === code) || null;
}

function getPicMajorFullName(codeOrRaw) {
  const meta = getPicMajorMeta(codeOrRaw);
  return meta ? meta.name : '';
}

// Returns all 14 majors sorted by PIC count descending (highest at top -> smallest at bottom)
function getPicMajorStatsSorted() {
  const counts = {};
  PIC_MAJORS.forEach((m) => { counts[m.code] = 0; });
  Object.entries(state.pics || {}).forEach(([id, p]) => {
    if (!p || typeof p !== 'object') return;
    const code = resolvePicMajorCode(p.major || state.picProfilesCache[id]?.major || '');
    if (code && Object.prototype.hasOwnProperty.call(counts, code)) {
      counts[code] += 1;
    }
  });
  return PIC_MAJORS
    .map((m, idx) => ({ code: m.code, name: m.name, count: counts[m.code] || 0, order: idx }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.order - b.order;
    });
}

const ID_MONTHS = [
  'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
  'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
];

const ID_WEEKDAYS = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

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

function getDayMetaFromISO(isoStr) {
  const safeIso = /^\d{4}-\d{2}-\d{2}$/.test(isoStr || '') ? isoStr : todayISO();
  const [y, mo, d] = safeIso.split('-').map(Number);
  const dateObj = new Date(y, mo - 1, d);
  const jsDay = dateObj.getDay(); // 0=Minggu, 1=Senin ... 6=Sabtu
  const foundDay = PIC_DAYS.find((x) => x.jsDay === jsDay) || null;
  return {
    iso: safeIso,
    year: y,
    month: mo - 1,
    day: d,
    jsDay,
    dayKey: foundDay ? foundDay.key : null,
    dayLabel: ID_WEEKDAYS[jsDay] || '-',
    isSunday: jsDay === 0,
    formattedDate: `${d} ${ID_MONTHS[mo - 1]} ${y}`,
    fullLabel: `${ID_WEEKDAYS[jsDay]}, ${d} ${ID_MONTHS[mo - 1]} ${y}`
  };
}

function normalizeDaySlots(rawSlots) {
  if (!rawSlots) return [];
  const arr = Array.isArray(rawSlots) ? rawSlots : Object.values(rawSlots);
  return arr
    .filter((s) => s && typeof s === 'object')
    .map((s) => ({
      start: String(s.start || '').trim(),
      end: String(s.end || '').trim(),
      label: String(s.label || '').trim()
    }))
    .filter((s) => {
      const sm = timeToMinutes(s.start);
      const em = timeToMinutes(s.end);
      return sm !== null && em !== null && em > sm;
    })
    .sort((a, b) => timeToMinutes(a.start) - timeToMinutes(b.start));
}

function normalizeDateOverrides(rawOverrides) {
  if (!rawOverrides || typeof rawOverrides !== 'object') return [];
  const entries = Array.isArray(rawOverrides)
    ? rawOverrides.map((v, i) => [v?.id || String(i), v])
    : Object.entries(rawOverrides);
  const isoRe = /^\d{4}-\d{2}-\d{2}$/;

  return entries
    .filter(([, ov]) => ov && typeof ov === 'object')
    .map(([key, ov]) => {
      const startDate = String(ov.startDate || ov.date || '').trim();
      const rawEnd = String(ov.endDate || startDate).trim();
      if (!isoRe.test(startDate)) return null;
      const endDate = isoRe.test(rawEnd) && rawEnd >= startDate ? rawEnd : startDate;
      const mode = ov.mode === 'per-day' ? 'per-day' : 'uniform';
      const dailySlots = {};
      if (ov.dailySlots && typeof ov.dailySlots === 'object') {
        Object.entries(ov.dailySlots).forEach(([dKey, dSlots]) => {
          if (!isoRe.test(dKey)) return;
          const clean = normalizeDaySlots(dSlots);
          if (clean.length > 0) dailySlots[dKey] = clean;
        });
      }
      return {
        id: String(ov.id || key).trim(),
        mode,
        startDate,
        endDate,
        note: String(ov.note || '').trim(),
        slots: normalizeDaySlots(ov.slots),
        dailySlots,
        updatedAt: Number(ov.updatedAt || 0),
        updatedBy: String(ov.updatedBy || '').trim()
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.endDate.localeCompare(b.endDate));
}

function serializeDateOverridesMap(rawOverrides) {
  const list = normalizeDateOverrides(rawOverrides);
  const out = {};
  list.forEach((ov) => {
    if (!ov || !ov.id) return;
    const entry = {
      id: ov.id,
      mode: ov.mode === 'per-day' ? 'per-day' : 'uniform',
      startDate: ov.startDate,
      endDate: ov.endDate,
      note: ov.note || '',
      updatedAt: Number(ov.updatedAt || Date.now()),
      updatedBy: ov.updatedBy || ''
    };
    if (entry.mode === 'per-day') {
      if (ov.dailySlots && Object.keys(ov.dailySlots).length > 0) {
        entry.dailySlots = ov.dailySlots;
      }
    } else if (Array.isArray(ov.slots) && ov.slots.length > 0) {
      entry.slots = ov.slots;
    }
    out[ov.id] = entry;
  });
  return out;
}

function countIsoDateSpanDays(startDate, endDate) {
  const [sy, sm, sd] = String(startDate || '').split('-').map(Number);
  const [ey, em, ed] = String(endDate || startDate || '').split('-').map(Number);
  if (!sy || !sm || !sd || !ey || !em || !ed) return 1;
  const sMs = Date.UTC(sy, sm - 1, sd);
  const eMs = Date.UTC(ey, em - 1, ed);
  return Math.max(1, Math.round((eMs - sMs) / 86400000) + 1);
}

function enumerateIsoDatesInRange(startDate, endDate, maxDays = 31) {
  const isoRe = /^\d{4}-\d{2}-\d{2}$/;
  if (!isoRe.test(startDate || '')) return [];
  const safeEnd = isoRe.test(endDate || '') && endDate >= startDate ? endDate : startDate;
  const [sy, sm, sd] = startDate.split('-').map(Number);
  const [ey, em, ed] = safeEnd.split('-').map(Number);
  const startMs = Date.UTC(sy, sm - 1, sd);
  const endMs = Date.UTC(ey, em - 1, ed);
  const dates = [];
  for (let ms = startMs, count = 0; ms <= endMs && count < maxDays; ms += 86400000, count += 1) {
    const dt = new Date(ms);
    dates.push(`${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`);
  }
  return dates;
}

function formatOverrideRangeLabel(startDate, endDate) {
  if (!startDate) return '-';
  if (!endDate || startDate === endDate) {
    return formatDateReadable(startDate);
  }
  return `${formatDateReadable(startDate)} – ${formatDateReadable(endDate)} (${countIsoDateSpanDays(startDate, endDate)} hari)`;
}

function getEffectivePicDaySlots(picId, isoDate, dayKey, scheduleObjOverride = null) {
  const sched = scheduleObjOverride || state.picSchedules[picId] || {};
  if (isoDate && /^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
    const overrides = normalizeDateOverrides(sched.dateOverrides);
    const matches = overrides.filter((ov) => ov.startDate <= isoDate && isoDate <= ov.endDate);
    if (matches.length > 0) {
      matches.sort((a, b) => {
        const spanDiff = countIsoDateSpanDays(a.startDate, a.endDate) - countIsoDateSpanDays(b.startDate, b.endDate);
        if (spanDiff !== 0) return spanDiff;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });
      const winner = matches[0];
      const effectiveSlots = winner.mode === 'per-day'
        ? (winner.dailySlots?.[isoDate] || [])
        : winner.slots;
      return { slots: effectiveSlots, isOverride: true, override: winner };
    }
  }
  return {
    slots: dayKey ? normalizeDaySlots(sched[dayKey]) : [],
    isOverride: false,
    override: null
  };
}

function getPicListSorted(filterQuery = '', sortMode = 'az', majorFilterCodes = [], genFilter = 'all') {
  if (!state.isAdmin) return [];
  const q = (filterQuery || '').trim().toLowerCase();
  const activeMajors = Array.isArray(majorFilterCodes) ? majorFilterCodes.filter(Boolean) : [];
  const activeGen = String(genFilter || 'all').trim();

  const list = Object.entries(state.pics || {})
    .filter(([, p]) => p && typeof p === 'object')
    .map(([id, p]) => {
      const sched = state.picSchedules[id] || {};
      let totalSlots = 0;
      PIC_DAYS.forEach((d) => {
        totalSlots += normalizeDaySlots(sched[d.key]).length;
      });
      const majorCode = resolvePicMajorCode(p.major || state.picProfilesCache[id]?.major || '');
      const majorName = getPicMajorFullName(majorCode);
      const linkedRole = String(p.accountRole || (p.linkedUid && state.managedAccounts?.[p.linkedUid]?.role) || '').trim();
      const gens = normalizeGensList(p.gens || (p.linkedUid && state.managedAccounts?.[p.linkedUid]?.gens) || []);
      return {
        id,
        name: String(p.name || 'Tanpa Nama').trim(),
        major: majorCode,
        majorName,
        accountRole: linkedRole,
        gens,
        active: p.active !== false,
        createdAt: Number(p.createdAt || 0),
        updatedAt: Number(p.updatedAt || 0),
        totalSlots
      };
    })
    .filter((p) => {
      if (q && !p.name.toLowerCase().includes(q) && !p.majorName.toLowerCase().includes(q) && !p.major.toLowerCase().includes(q) && !p.gens.join(' ').toLowerCase().includes(q)) {
        return false;
      }
      if (activeMajors.length > 0 && !activeMajors.includes(p.major)) {
        return false;
      }
      if (activeGen === '__none__' && p.gens.length > 0) {
        return false;
      }
      if (activeGen && activeGen !== 'all' && activeGen !== '__none__' && !p.gens.includes(activeGen)) {
        return false;
      }
      return true;
    });

  if (sortMode === 'za') {
    list.sort((a, b) => b.name.localeCompare(a.name, 'id', { sensitivity: 'base' }));
  } else if (sortMode === 'newest') {
    list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  } else if (sortMode === 'gen-desc') {
    list.sort((a, b) => (getPrimaryGenSortValue(b.gens, 'desc') - getPrimaryGenSortValue(a.gens, 'desc')) || a.name.localeCompare(b.name, 'id', { sensitivity: 'base' }));
  } else if (sortMode === 'gen-asc') {
    list.sort((a, b) => (getPrimaryGenSortValue(a.gens, 'asc') - getPrimaryGenSortValue(b.gens, 'asc')) || a.name.localeCompare(b.name, 'id', { sensitivity: 'base' }));
  } else {
    list.sort((a, b) => a.name.localeCompare(b.name, 'id', { sensitivity: 'base' }));
  }
  return list;
}

// Pure Availability & Conflict Evaluator (reads PIC Weekly Default + Date/Range Overrides)
function evaluatePicAvailability(picId, picName, dayKey, eventStartMin, eventEndMin, isoDate = '') {
  const eventDuration = Math.max(0, eventEndMin - eventStartMin);
  const resolved = getEffectivePicDaySlots(picId, isoDate, dayKey);
  const daySlots = resolved.slots;

  // Clip busy slots to event window
  const rawConflicts = [];
  daySlots.forEach((slot) => {
    const s = timeToMinutes(slot.start);
    const e = timeToMinutes(slot.end);
    const ovStart = Math.max(s, eventStartMin);
    const ovEnd = Math.min(e, eventEndMin);
    if (ovEnd > ovStart) {
      rawConflicts.push({ start: ovStart, end: ovEnd });
    }
  });

  // Merge overlapping / touching conflict intervals
  rawConflicts.sort((a, b) => a.start - b.start);
  const mergedConflicts = [];
  rawConflicts.forEach((interval) => {
    const last = mergedConflicts[mergedConflicts.length - 1];
    if (last && interval.start <= last.end) {
      last.end = Math.max(last.end, interval.end);
    } else {
      mergedConflicts.push({ start: interval.start, end: interval.end });
    }
  });

  const conflictMinutes = mergedConflicts.reduce((sum, c) => sum + (c.end - c.start), 0);
  const availableMinutes = Math.max(0, eventDuration - conflictMinutes);

  // Compute available intervals strictly inside [eventStartMin, eventEndMin]
  const availableSlots = [];
  let cursor = eventStartMin;
  mergedConflicts.forEach((c) => {
    if (c.start > cursor) {
      availableSlots.push({ start: cursor, end: c.start });
    }
    cursor = Math.max(cursor, c.end);
  });
  if (cursor < eventEndMin) {
    availableSlots.push({ start: cursor, end: eventEndMin });
  }

  // 4-Color Status Rules:
  // Hijau : Tidak bentrok sama sekali (conflictMinutes === 0)
  // Merah : Bentrok penuh ATAU hanya bisa berpartisipasi <= 1 jam (availableMinutes <= 60)
  // Kuning: Bentrok <= 2 jam (conflictMinutes <= 120) & available > 1 jam
  // Oren  : Bentrok > 2 jam (conflictMinutes > 120) & masih bisa ikut sebagian (> 1 jam)
  let status = 'green';
  let rank = 1;
  if (conflictMinutes === 0) {
    status = 'green';
    rank = 1;
  } else if (availableMinutes <= 60) {
    status = 'red';
    rank = 4;
  } else if (conflictMinutes <= 120) {
    status = 'yellow';
    rank = 2;
  } else {
    status = 'orange';
    rank = 3;
  }

  return {
    id: picId,
    name: picName,
    status,
    rank,
    eventDuration,
    conflictMinutes,
    availableMinutes,
    availableSlots,
    mergedConflicts,
    daySlots,
    isDateOverride: resolved.isOverride,
    overrideNote: resolved.override?.note || '',
    overrideRange: resolved.override ? formatOverrideRangeLabel(resolved.override.startDate, resolved.override.endDate) : ''
  };
}

function renderPicRulesAlertBanner() {
  if (!state.picAccessError) return '';
  return `
    <div class="p-4 rounded-xl bg-red-950/70 border border-red-700/80 text-sm text-red-100 flex items-start gap-3">
      <svg class="w-5 h-5 text-red-400 shrink-0 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <circle cx="12" cy="12" r="10"></circle>
        <line x1="12" y1="8" x2="12" y2="12"></line>
        <line x1="12" y1="16" x2="12.01" y2="16"></line>
      </svg>
      <div class="space-y-1">
        <div class="font-bold">Izin Akses Database Modul PIC Belum Aktif</div>
        <p class="text-xs text-red-200/90 leading-relaxed">
          Node <code class="font-mono bg-red-900/60 px-1.5 py-0.5 rounded">/pics</code>, <code class="font-mono bg-red-900/60 px-1.5 py-0.5 rounded">/picSchedules</code>, dan <code class="font-mono bg-red-900/60 px-1.5 py-0.5 rounded">/picProfiles</code> perlu ditambahkan pada pengaturan Rules database di Console agar data PIC dapat dibaca &amp; disimpan.
        </p>
      </div>
    </div>
  `;
}

// ---------- 7D-1. HALAMAN 1: CEK JADWAL PIC (#jadwal) ----------
function renderMiniCalendarHtml() {
  const year = state.jadwalCalYear;
  const month = state.jadwalCalMonth;
  const firstDay = new Date(year, month, 1).getDay(); // 0=Sun..6=Sat
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const todayStr = todayISO();
  const selectedStr = state.jadwalDate;

  const cells = [];
  for (let i = 0; i < firstDay; i++) {
    cells.push('<div class="h-8"></div>');
  }
  for (let day = 1; day <= daysInMonth; day++) {
    const iso = `${year}-${pad2(month + 1)}-${pad2(day)}`;
    const isSelected = iso === selectedStr;
    const isToday = iso === todayStr;
    const isSun = new Date(year, month, day).getDay() === 0;
    let cls = 'h-8 w-8 mx-auto rounded-lg text-xs font-semibold flex items-center justify-center transition-colors ';
    if (isSelected) {
      cls += 'bg-brand text-slate-950 font-extrabold shadow-sm';
    } else if (isToday) {
      cls += 'bg-brand/15 text-brand-soft border border-brand/50 hover:bg-brand/25';
    } else if (isSun) {
      cls += 'text-slate-500 hover:bg-elevated hover:text-slate-300';
    } else {
      cls += 'text-slate-200 hover:bg-elevated hover:text-white';
    }
    cells.push(`<button type="button" data-action="cal-pick-date" data-date="${iso}" class="${cls}">${day}</button>`);
  }

  return `
    <div id="jadwal-mini-calendar" class="absolute left-0 top-full mt-2 z-40 w-72 bg-surface border border-line-strong rounded-2xl shadow-2xl p-3.5 space-y-3">
      <div class="flex items-center justify-between gap-2">
        <button type="button" data-action="cal-prev-month" class="p-1.5 rounded-lg bg-elevated hover:bg-slate-700 text-slate-200 border border-line transition-colors" title="Bulan Sebelumnya">
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="15 18 9 12 15 6"></polyline></svg>
        </button>
        <div class="text-xs font-extrabold text-white tracking-wide">${ID_MONTHS[month]} ${year}</div>
        <button type="button" data-action="cal-next-month" class="p-1.5 rounded-lg bg-elevated hover:bg-slate-700 text-slate-200 border border-line transition-colors" title="Bulan Berikutnya">
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="9 18 15 12 9 6"></polyline></svg>
        </button>
      </div>

      <div class="grid grid-cols-7 gap-1 text-center text-[10px] font-bold uppercase text-slate-500">
        <span>Min</span><span>Sen</span><span>Sel</span><span>Rab</span><span>Kam</span><span>Jum</span><span>Sab</span>
      </div>

      <div class="grid grid-cols-7 gap-1 text-center">
        ${cells.join('')}
      </div>

      <div class="pt-2 border-t border-line flex items-center justify-between text-[11px]">
        <button type="button" data-action="cal-today" class="text-brand hover:text-brand-soft font-bold">Hari Ini</button>
        <button type="button" data-action="cal-close" class="text-slate-400 hover:text-white font-semibold">Tutup</button>
      </div>
    </div>
  `;
}

function buildJadwalHourTicks(startMin, endMin) {
  const total = Math.max(1, endMin - startMin);
  const stepMin = total > 600 ? 120 : 60;
  const ticks = [
    { min: startMin, pct: 0, label: minutesToHHMM(startMin), isFirst: true, isLast: false }
  ];

  const firstWhole = Math.ceil((startMin + 1) / stepMin) * stepMin;
  for (let t = firstWhole; t < endMin; t += stepMin) {
    const pct = ((t - startMin) / total) * 100;
    if (pct >= 6 && pct <= 94) {
      ticks.push({
        min: t,
        pct,
        label: minutesToHHMM(t),
        isFirst: false,
        isLast: false
      });
    }
  }

  ticks.push({ min: endMin, pct: 100, label: minutesToHHMM(endMin), isFirst: false, isLast: true });
  return ticks;
}

function buildPicTimelineSegments(item, startMin, endMin) {
  const combined = [
    ...(item.availableSlots || []).map((s) => ({ type: 'free', start: s.start, end: s.end })),
    ...(item.mergedConflicts || []).map((c) => ({ type: 'busy', start: c.start, end: c.end }))
  ].sort((a, b) => a.start - b.start);

  const totalSpan = Math.max(1, endMin - startMin);
  const isSingle = combined.length === 1;

  return combined.map((seg) => {
    const duration = Math.max(1, seg.end - seg.start);
    const share = duration / totalSpan;
    const rangeText = `${minutesToHHMM(seg.start)}–${minutesToHHMM(seg.end)}`;
    const durText = formatDurationId(duration);

    let label = rangeText;
    if (isSingle && seg.type === 'free') {
      label = `${rangeText} (Full ${durText})`;
    } else if (isSingle && seg.type === 'busy') {
      label = `${rangeText} (Penuh ${durText})`;
    } else if (seg.type === 'free' && share >= 0.55) {
      label = `${rangeText} (${durText})`;
    }

    return {
      duration,
      label,
      tooltip: `${seg.type === 'free' ? 'Tersedia' : 'Bentrok'}: ${rangeText} (${durText})`,
      cls: seg.type === 'free' ? 'is-free' : `is-busy is-busy-${item.status}`
    };
  });
}

function renderJadwalPicView(forceRender = false) {
  const container = document.getElementById('view-jadwal');
  if (!container) return;
  if (!state.isAdmin || state.view !== 'jadwal') {
    unmountProtectedView('view-jadwal');
    return;
  }

  const activeId = document.activeElement?.id;
  if (!forceRender && (activeId === 'jadwal-input-start' || activeId === 'jadwal-input-end')) {
    return;
  }

  container.classList.remove('d-none');
  const dayMeta = getDayMetaFromISO(state.jadwalDate);
  const allPics = getPicListSorted('', 'az');
  const availableGens = getAvailableGenOptions({ pics: state.pics, accounts: state.managedAccounts });
  const activeGenFilter = state.jadwalGenFilter || 'all';
  const genFilteredPics = activeGenFilter === 'all'
    ? allPics
    : allPics.filter((p) => {
        if (activeGenFilter === '__none__') return !p.gens || p.gens.length === 0;
        return Array.isArray(p.gens) && p.gens.includes(activeGenFilter);
      });
  const startMin = timeToMinutes(state.jadwalStartTime);
  const endMin = timeToMinutes(state.jadwalEndTime);
  const isValidRange = startMin !== null && endMin !== null && endMin > startMin;

  // Compute search results if searched
  let resultsHtml = '';
  if (allPics.length === 0) {
    resultsHtml = `
      <div class="bg-surface border border-line rounded-2xl p-10 sm:p-12 text-center space-y-4">
        <div class="w-14 h-14 mx-auto rounded-2xl bg-elevated border border-line flex items-center justify-center text-brand">
          <svg class="w-7 h-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
            <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
            <circle cx="9" cy="7" r="4"></circle>
            <line x1="19" y1="8" x2="19" y2="14"></line>
            <line x1="22" y1="11" x2="16" y2="11"></line>
          </svg>
        </div>
        <div>
          <h2 class="text-lg font-bold text-white">Belum Ada Data PIC Tersimpan</h2>
          <p class="text-sm text-slate-400 max-w-md mx-auto mt-1">
            Tambahkan data PIC beserta jadwal kuliah/kegiatan mingguannya terlebih dahulu agar sistem dapat mengecek ketersediaan secara otomatis.
          </p>
        </div>
        <div class="flex flex-wrap items-center justify-center gap-2.5">
          <button type="button" data-action="open-add-pic" class="px-5 py-2.5 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-sm font-bold transition-colors">
            + Add PIC Pertama
          </button>
          <button type="button" data-action="nav-pic-data" class="px-4 py-2.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-sm font-semibold text-slate-200 transition-colors">
            Buka Halaman Data PIC
          </button>
        </div>
      </div>
    `;
  } else if (!state.jadwalSearched) {
    resultsHtml = `
      <div class="bg-surface/70 border border-line border-dashed rounded-2xl p-8 sm:p-10 text-center space-y-2">
        <div class="text-sm font-bold text-slate-200">Pilih Tanggal &amp; Jam Acara lalu klik "Cari PIC"</div>
        <p class="text-xs text-slate-400 max-w-lg mx-auto leading-relaxed">
          Sistem akan otomatis mencocokkan Jadwal Default dan Override tanggal PIC ke dalam tampilan time-block.
        </p>
      </div>
    `;
  } else if (!isValidRange) {
    resultsHtml = `
      <div class="p-4 rounded-xl bg-red-950/60 border border-red-700/80 text-sm text-red-200">
        Jam Selesai event harus lebih besar daripada Jam Mulai event. Silakan perbaiki rentang waktu lalu klik <strong>Cari PIC</strong>.
      </div>
    `;
  } else {
    const evaluated = genFilteredPics
      .map((p) => evaluatePicAvailability(p.id, p.name, dayMeta.dayKey, startMin, endMin, state.jadwalDate))
      .sort((a, b) => a.rank - b.rank || a.conflictMinutes - b.conflictMinutes || a.name.localeCompare(b.name, 'id'));

    const counts = {
      all: evaluated.length,
      green: evaluated.filter((r) => r.status === 'green').length,
      yellow: evaluated.filter((r) => r.status === 'yellow').length,
      orange: evaluated.filter((r) => r.status === 'orange').length,
      red: evaluated.filter((r) => r.status === 'red').length
    };

    const filtered = state.jadwalStatusFilter === 'all'
      ? evaluated
      : evaluated.filter((r) => r.status === state.jadwalStatusFilter);

    const eventDurationLabel = formatDurationId(endMin - startMin);
    const hourTicks = buildJadwalHourTicks(startMin, endMin);

    const getStatusBadgeText = (item) => {
      if (item.status === 'green') {
        return `Available Penuh (${eventDurationLabel})`;
      }
      if (item.status === 'yellow') {
        return `Bentrok ≤ 2 Jam (${formatDurationId(item.availableMinutes)} bebas)`;
      }
      if (item.status === 'orange') {
        return `Bentrok > 2 Jam (${formatDurationId(item.availableMinutes)} bebas)`;
      }
      return item.availableMinutes === 0
        ? 'Bentrok Penuh'
        : `Penuh / ≤ 1 Jam (${formatDurationId(item.availableMinutes)} bebas)`;
    };

    const filterPills = [
      { key: 'all', label: `Semua PIC (${counts.all})` },
      { key: 'green', label: `Hijau (${counts.green})` },
      { key: 'yellow', label: `Kuning (${counts.yellow})` },
      { key: 'orange', label: `Oren (${counts.orange})` },
      { key: 'red', label: `Merah (${counts.red})` }
    ];

    const renderTimeBlockRow = (item) => {
      const segments = buildPicTimelineSegments(item, startMin, endMin);
      const badgeText = getStatusBadgeText(item);
      const picGens = normalizeGensList(state.pics?.[item.id]?.gens);
      const overrideTitle = [item.overrideRange, item.overrideNote].filter(Boolean).join(' • ') || 'Memakai jadwal override khusus tanggal ini';
      const timelineHtml = segments.map((seg) => `
        <div class="jtb-seg ${seg.cls}" style="flex:${seg.duration} 1 0%;" title="${escapeHtml(seg.tooltip)}">
          <span class="jtb-seg-label">${escapeHtml(seg.label)}</span>
        </div>
      `).join('');

      return `
        <div class="jtb-row">
          <div class="jtb-pic-info">
            <div class="flex items-center gap-1.5 flex-wrap">
              <div class="jtb-pic-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
              ${picGens.length > 0 ? renderGenBadgesHtml(picGens, { compact: true, max: 2 }) : ''}
            </div>
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="jtb-status-pill is-${item.status}">${escapeHtml(badgeText)}</span>
              ${item.isDateOverride ? `
                <span class="inline-flex items-center px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-500/40 text-sky-300 text-[10px] font-bold"
                  title="${escapeHtml(overrideTitle)}">Override</span>
              ` : ''}
            </div>
          </div>
          <div class="jtb-timeline" aria-label="Time-block ketersediaan ${escapeHtml(item.name)}">
            ${timelineHtml}
          </div>
          <div class="jtb-action">
            <button type="button" data-action="open-pic-detail" data-pic-id="${escapeHtml(item.id)}" class="jtb-detail-btn">
              Detail
            </button>
          </div>
        </div>
      `;
    };

    const axisTicksHtml = hourTicks.map((t) => {
      const edgeCls = t.isFirst ? ' is-first' : (t.isLast ? ' is-last' : '');
      return `<span class="jtb-axis-tick${edgeCls}" style="left:${t.pct.toFixed(4)}%;">${escapeHtml(t.label)}</span>`;
    }).join('');

    resultsHtml = `
      <div class="space-y-4">
        <!-- Filter Pills & Legend Bar -->
        <div class="jtb-filter-bar">
          <div class="flex flex-wrap items-center gap-2 flex-1 min-w-0">
            <div class="jtb-filter-pills" role="group" aria-label="Filter status ketersediaan PIC">
              ${filterPills.map((fp) => `
                <button type="button" data-action="jadwal-filter" data-status="${fp.key}"
                  class="jtb-pill jtb-pill-${fp.key}${state.jadwalStatusFilter === fp.key ? ' is-active' : ''}">
                  ${escapeHtml(fp.label)}
                </button>
              `).join('')}
            </div>
            <select id="jadwal-gen-filter" aria-label="Filter Gen PIC"
              class="px-3 py-1.5 rounded-lg bg-elevated border border-line-strong text-xs font-semibold text-slate-200 focus:border-brand focus:outline-none">
              <option value="all"${activeGenFilter === 'all' ? ' selected' : ''}>Semua Gen (${allPics.length})</option>
              ${availableGens.map((g) => `<option value="${escapeHtml(g)}"${activeGenFilter === g ? ' selected' : ''}>${escapeHtml(g)}</option>`).join('')}
              <option value="__none__"${activeGenFilter === '__none__' ? ' selected' : ''}>Tanpa Tag Gen</option>
            </select>
          </div>

          <div class="jtb-legend" aria-label="Legenda status warna">
            <span class="jtb-legend-item"><span class="jtb-legend-dot is-green"></span>Tidak bentrok</span>
            <span class="jtb-legend-item"><span class="jtb-legend-dot is-yellow"></span>Bentrok ≤ 2 jam</span>
            <span class="jtb-legend-item"><span class="jtb-legend-dot is-orange"></span>Bentrok &gt; 2 jam</span>
            <span class="jtb-legend-item"><span class="jtb-legend-dot is-red"></span>Penuh / ≤ 1 jam</span>
          </div>
        </div>

        ${dayMeta.isSunday ? `<div class="jtb-sunday-banner">Hari Minggu berada di luar jadwal rutin Senin–Sabtu, sehingga PIC tampil bebas bentrok kecuali memiliki Override khusus pada tanggal ini.</div>` : ''}

        <!-- Time-Block Table (Desktop) / Cards (Mobile) -->
        <div class="jtb-table-card">
          <div class="jtb-table-head">
            <div class="jtb-col-label">NAMA PIC &amp; STATUS</div>
            <div class="jtb-axis" aria-hidden="true">${axisTicksHtml}</div>
            <div class="jtb-col-label jtb-col-action">AKSI</div>
          </div>
          <div class="jtb-rows">
            ${filtered.length > 0
              ? filtered.map(renderTimeBlockRow).join('')
              : `<div class="p-8 text-center text-sm text-slate-400">Tidak ada PIC pada kategori status${activeGenFilter !== 'all' ? ` / ${escapeHtml(activeGenFilter === '__none__' ? 'Tanpa Tag Gen' : activeGenFilter)}` : ''} ini.</div>`
            }
          </div>
        </div>
      </div>
    `;
  }

  container.innerHTML = `
    <div class="jtb-header">
      <h1 class="jtb-title">Cek Jadwal PIC</h1>
      <p class="jtb-subtitle">Pilih tanggal dan jam acara untuk memantau ketersediaan PIC dalam tampilan time-block.</p>
    </div>

    ${renderPicRulesAlertBanner()}

    <!-- Horizontal Filter Toolbar (Desktop) / Stacked Toolbar (Mobile) -->
    <div class="jtb-toolbar-card">
      <div class="jtb-toolbar">
        <!-- Date Picker -->
        <div class="jtb-date-wrap">
          <button id="btn-jadwal-calendar" type="button" data-action="cal-toggle"
            class="jtb-date-btn${state.jadwalCalendarOpen ? ' is-open' : ''}" aria-label="Pilih tanggal acara">
            <span class="jtb-date-left">
              <svg class="w-4 h-4 text-brand shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
                <line x1="16" y1="2" x2="16" y2="6"></line>
                <line x1="8" y1="2" x2="8" y2="6"></line>
                <line x1="3" y1="10" x2="21" y2="10"></line>
              </svg>
              <span class="jtb-date-text">${escapeHtml(dayMeta.fullLabel)}</span>
            </span>
            <svg class="w-4 h-4 text-slate-400 shrink-0 transition-transform ${state.jadwalCalendarOpen ? 'rotate-180 text-brand' : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
              <polyline points="6 9 12 15 18 9"></polyline>
            </svg>
          </button>
          ${state.jadwalCalendarOpen ? renderMiniCalendarHtml() : ''}
        </div>

        <!-- Start & End Time Range -->
        <div class="jtb-time-group">
          <span class="jtb-time-prefix">Jam</span>
          <div class="jtb-time-field">
            <label for="jadwal-input-start" class="jtb-time-mobile-label">Mulai</label>
            <input id="jadwal-input-start" type="time" value="${escapeHtml(state.jadwalStartTime)}" class="jtb-time-input" aria-label="Jam Mulai" />
          </div>
          <span class="jtb-time-sep" aria-hidden="true">-</span>
          <div class="jtb-time-field">
            <label for="jadwal-input-end" class="jtb-time-mobile-label">Selesai</label>
            <input id="jadwal-input-end" type="time" value="${escapeHtml(state.jadwalEndTime)}" class="jtb-time-input" aria-label="Jam Selesai" />
          </div>
        </div>

        <!-- Search CTA -->
        <button type="button" data-action="jadwal-search" class="jtb-search-btn">
          <svg class="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
            <circle cx="11" cy="11" r="8"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
          <span>Cari PIC</span>
        </button>
      </div>
    </div>

    <!-- Search Results -->
    ${resultsHtml}
  `;

  // Sync time inputs WITHOUT rebuilding DOM mid-keystroke (prevents Chrome time input 2-digit focus bug)
  const startInput = document.getElementById('jadwal-input-start');
  const endInput = document.getElementById('jadwal-input-end');
  const syncTimeInputs = () => {
    if (startInput && startInput.value) state.jadwalStartTime = startInput.value;
    if (endInput && endInput.value) state.jadwalEndTime = endInput.value;
  };
  const triggerTimeSearchOnEnter = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      syncTimeInputs();
      state.jadwalCalendarOpen = false;
      state.jadwalSearched = true;
      state.jadwalStatusFilter = 'all';
      renderJadwalPicView(true);
    }
  };
  if (startInput) {
    startInput.addEventListener('input', syncTimeInputs);
    startInput.addEventListener('change', syncTimeInputs);
    startInput.addEventListener('keydown', triggerTimeSearchOnEnter);
  }
  if (endInput) {
    endInput.addEventListener('input', syncTimeInputs);
    endInput.addEventListener('change', syncTimeInputs);
    endInput.addEventListener('keydown', triggerTimeSearchOnEnter);
  }
  const jadwalGenSelect = document.getElementById('jadwal-gen-filter');
  if (jadwalGenSelect) {
    jadwalGenSelect.addEventListener('change', () => {
      state.jadwalGenFilter = jadwalGenSelect.value || 'all';
      renderJadwalPicView(true);
    });
  }
}

// ---------- 7D-2. HALAMAN 2: DATA PIC (#pic-data) — Matches Reference Daftar PIC ----------
function ensurePicDataViewMounted() {
  const viewEl = document.getElementById('view-pic-data');
  if (!viewEl || !state.isAdmin) return false;
  viewEl.classList.remove('d-none');

  if (!document.getElementById('pic-data-rows')) {
    viewEl.innerHTML = `
      <div class="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">Daftar PIC</h1>
          <p class="text-sm text-slate-400 mt-1">Kelola dan lihat detail jadwal setiap PIC Campus Visit.</p>
        </div>

        <div id="pic-data-write-actions" class="flex flex-wrap items-center gap-2.5 self-start sm:self-auto shrink-0">
          <button type="button" data-action="open-add-pic" class="h-[42px] px-4 rounded-xl bg-brand hover:bg-brand-hover border border-brand hover:border-brand-hover text-slate-950 text-sm font-extrabold transition-colors inline-flex items-center justify-center gap-2 shadow-sm shrink-0">
            <svg class="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round">
              <line x1="12" y1="5" x2="12" y2="19"></line>
              <line x1="5" y1="12" x2="19" y2="12"></line>
            </svg>
            <span>Add PIC</span>
          </button>

          <button type="button" data-action="open-pic-bulk-import" class="h-[42px] px-4 rounded-xl bg-surface hover:bg-elevated border border-brand/45 hover:border-brand text-brand-soft hover:text-white text-sm font-bold transition-colors inline-flex items-center justify-center gap-2 shrink-0">
            <svg class="w-4 h-4 text-brand shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
              <polyline points="17 8 12 3 7 8"></polyline>
              <line x1="12" y1="3" x2="12" y2="15"></line>
            </svg>
            <span>Import Bulk PIC</span>
          </button>
        </div>
      </div>

      <div id="pic-data-rules-banner"></div>

      <!-- Search, Multi-Select Major Filter & Sort Toolbar -->
      <div class="space-y-2.5">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div class="relative w-full sm:max-w-md">
            <svg class="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
            <input id="pic-data-search" type="search" value="${escapeHtml(state.picSearch)}" placeholder="Cari nama PIC atau jurusan..." class="w-full pl-10 pr-4 py-2.5 rounded-xl bg-surface border border-line focus:border-brand focus:outline-none text-sm text-white placeholder-slate-500" />
          </div>

          <div class="flex flex-wrap items-center gap-2 shrink-0">
            <!-- Multi-Select Filter Jurusan Dropdown -->
            <div id="pic-major-filter-wrap" class="relative">
              <button id="btn-pic-major-filter" type="button" data-action="pic-major-toggle" class="px-3.5 py-2.5 rounded-xl bg-surface border border-line hover:border-line-strong text-xs sm:text-sm font-semibold text-slate-200 flex items-center gap-2 transition-colors">
                <svg class="w-4 h-4 text-brand shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon>
                </svg>
                <span id="pic-major-filter-label">Filter Jurusan</span>
                <svg class="w-4 h-4 text-slate-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"></polyline></svg>
              </button>

              <div id="pic-major-filter-menu" class="d-none absolute right-0 sm:right-0 left-0 sm:left-auto mt-2 w-60 rounded-2xl bg-[#0F141D] border border-line-strong shadow-2xl z-30 overflow-hidden"></div>
            </div>

            <!-- Gen Filter Dropdown -->
            <div class="relative">
              <select id="pic-data-gen-filter" class="appearance-none pl-4 pr-9 py-2.5 rounded-xl bg-surface border border-line hover:border-line-strong focus:border-brand focus:outline-none text-xs sm:text-sm font-semibold text-slate-200 cursor-pointer">
                <option value="all">Semua Gen</option>
              </select>
              <svg class="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"></polyline></svg>
            </div>

            <!-- Sort Dropdown -->
            <div class="relative">
              <select id="pic-data-sort" class="appearance-none pl-4 pr-9 py-2.5 rounded-xl bg-surface border border-line hover:border-line-strong focus:border-brand focus:outline-none text-xs sm:text-sm font-semibold text-slate-200 cursor-pointer">
                <option value="az" ${state.picSort === 'az' ? 'selected' : ''}>Urutkan: A – Z</option>
                <option value="za" ${state.picSort === 'za' ? 'selected' : ''}>Urutkan: Z – A</option>
                <option value="newest" ${state.picSort === 'newest' ? 'selected' : ''}>Urutkan: Terbaru</option>
                <option value="gen-desc" ${state.picSort === 'gen-desc' ? 'selected' : ''}>Urutkan: Gen Terbaru</option>
                <option value="gen-asc" ${state.picSort === 'gen-asc' ? 'selected' : ''}>Urutkan: Gen Terlama</option>
              </select>
              <svg class="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"></polyline></svg>
            </div>
          </div>
        </div>

        <!-- Active Selected Major Chips -->
        <div id="pic-major-active-chips" class="d-none flex flex-wrap items-center gap-1.5"></div>
      </div>

      <!-- PIC List Table Card -->
      <div class="bg-surface border border-line rounded-2xl overflow-hidden shadow-sm">
        <div class="px-5 py-3 bg-elevated/50 border-b border-line text-xs font-bold uppercase tracking-wider text-slate-400">
          Nama PIC
        </div>
        <div id="pic-data-rows" class="divide-y divide-line/80"></div>
        <div id="pic-data-empty" class="d-none py-14 px-6 text-center space-y-3">
          <div class="w-12 h-12 mx-auto rounded-2xl bg-elevated border border-line flex items-center justify-center text-slate-400">
            <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
              <circle cx="9" cy="7" r="4"></circle>
            </svg>
          </div>
          <div class="text-sm font-bold text-white" id="pic-data-empty-title">Belum Ada Data PIC</div>
          <p class="text-xs text-slate-400 max-w-sm mx-auto" id="pic-data-empty-desc">
            Klik tombol <strong>+ Add PIC</strong> atau <strong>Import Bulk PIC</strong> di pojok kanan atas untuk menambahkan data PIC baru beserta jadwal kuliah/kegiatannya.
          </p>
        </div>
      </div>

      <div id="pic-data-footer" class="text-xs text-slate-500"></div>
    `;

    const searchEl = document.getElementById('pic-data-search');
    if (searchEl) {
      searchEl.addEventListener('input', (e) => {
        state.picSearch = e.target.value;
        renderPicDataView();
      });
    }
    const genFilterEl = document.getElementById('pic-data-gen-filter');
    if (genFilterEl) {
      genFilterEl.addEventListener('change', (e) => {
        state.picGenFilter = e.target.value || 'all';
        renderPicDataView();
      });
    }
    const sortEl = document.getElementById('pic-data-sort');
    if (sortEl) {
      sortEl.addEventListener('change', (e) => {
        state.picSort = e.target.value;
        renderPicDataView();
      });
    }
  }
  return true;
}

function renderPicMajorFilterUI() {
  const btn = document.getElementById('btn-pic-major-filter');
  const labelEl = document.getElementById('pic-major-filter-label');
  const menuEl = document.getElementById('pic-major-filter-menu');
  const chipsEl = document.getElementById('pic-major-active-chips');
  if (!btn || !labelEl || !menuEl || !chipsEl) return;

  const selected = Array.isArray(state.picMajorFilter) ? state.picMajorFilter : [];
  const stats = getPicMajorStatsSorted(); // Sorted by PIC count descending

  // Button label & active highlight
  if (selected.length === 0) {
    labelEl.textContent = 'Filter Jurusan';
    btn.classList.remove('border-brand', 'bg-brand/10', 'text-white');
    btn.classList.add('border-line', 'bg-surface', 'text-slate-200');
  } else {
    labelEl.textContent = selected.length <= 2
      ? `Jurusan: ${selected.join(', ')}`
      : `Jurusan (${selected.length})`;
    btn.classList.add('border-brand', 'bg-brand/10', 'text-white');
    btn.classList.remove('border-line', 'bg-surface', 'text-slate-200');
  }

  // Popover checklist (ONLY major code + grey PIC count, ordered highest count -> lowest)
  menuEl.classList.toggle('d-none', !state.picMajorDropdownOpen);
  if (state.picMajorDropdownOpen) {
    menuEl.innerHTML = `
      <div class="px-3.5 py-2.5 border-b border-line flex items-center justify-between bg-elevated/60">
        <span class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Pilih Jurusan</span>
        ${selected.length > 0
          ? `<button type="button" data-action="pic-major-clear" class="text-[11px] font-bold text-brand hover:text-brand-soft transition-colors">Reset</button>`
          : `<span class="text-[10px] text-slate-500">Multi-pilih</span>`
        }
      </div>
      <div class="max-h-72 overflow-y-auto py-1.5 divide-y divide-line/30">
        ${stats.map((item) => {
          const checked = selected.includes(item.code);
          return `
            <button type="button" data-action="pic-major-item" data-major="${escapeHtml(item.code)}" class="w-full px-3.5 py-2 flex items-center justify-between gap-2 text-left hover:bg-elevated/80 transition-colors ${checked ? 'bg-brand/10' : ''}" title="${escapeHtml(item.name)}">
              <span class="flex items-center gap-2.5 min-w-0">
                <span class="w-4 h-4 rounded border flex items-center justify-center shrink-0 transition-colors ${checked ? 'bg-brand border-brand text-slate-950' : 'border-line-strong bg-canvas'}">
                  ${checked ? '<svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>' : ''}
                </span>
                <span class="text-xs sm:text-sm font-bold tracking-wide ${checked ? 'text-brand-soft' : 'text-white'}">${escapeHtml(item.code)}</span>
                <span class="text-xs font-mono text-slate-400">(${item.count})</span>
              </span>
            </button>
          `;
        }).join('')}
      </div>
    `;
  }

  // Active filter chips bar
  if (selected.length === 0) {
    chipsEl.innerHTML = '';
    chipsEl.classList.add('d-none');
  } else {
    const countMap = {};
    stats.forEach((s) => { countMap[s.code] = s.count; });
    chipsEl.classList.remove('d-none');
    chipsEl.innerHTML = `
      ${selected.map((code) => `
        <button type="button" data-action="pic-major-item" data-major="${escapeHtml(code)}" class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/45 text-xs font-bold text-white transition-colors" title="Klik untuk hapus filter ${escapeHtml(code)}">
          <span>${escapeHtml(code)}</span>
          <span class="font-mono text-[11px] text-slate-400">(${countMap[code] ?? 0})</span>
          <span class="text-slate-400 hover:text-white ml-0.5">&times;</span>
        </button>
      `).join('')}
      <button type="button" data-action="pic-major-clear" class="text-xs font-semibold text-slate-400 hover:text-brand px-2 py-1 transition-colors">
        Reset filter
      </button>
    `;
  }
}

let picAvatarObserver = null;

function disconnectPicAvatarObserver() {
  if (picAvatarObserver) {
    picAvatarObserver.disconnect();
    picAvatarObserver = null;
  }
}

function renderPicAvatarInnerHtml(photoUrl, picName) {
  if (photoUrl) {
    return `<div class="w-11 h-11 rounded-full overflow-hidden border border-brand/60 group-hover:border-brand bg-brand/10 shrink-0 transition-colors">
      <img src="${escapeHtml(photoUrl)}" alt="Foto ${escapeHtml(picName)}" class="w-full h-full object-cover" loading="lazy" decoding="async" />
    </div>`;
  }
  return `<div class="w-11 h-11 rounded-full bg-elevated border border-line-strong text-slate-300 group-hover:border-brand/50 group-hover:text-brand flex items-center justify-center shrink-0 transition-colors">
    <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
      <circle cx="12" cy="7" r="4"></circle>
    </svg>
  </div>`;
}

function observeVisiblePicAvatars(rowsEl) {
  disconnectPicAvatarObserver();
  const slots = rowsEl.querySelectorAll('[data-pic-avatar-pending="1"]');
  if (slots.length === 0) return;

  const hydrateSlot = async (slotEl) => {
    const picId = slotEl.dataset.picAvatarId;
    const picName = slotEl.dataset.picAvatarName || '';
    if (!picId || !slotEl.isConnected) return;
    delete slotEl.dataset.picAvatarPending;
    const prof = await loadPicPhotoOnDemand(picId);
    if (!slotEl.isConnected) return;
    const safeUrl = getSafePhotoDataUrl(prof?.photoDataUrl);
    if (safeUrl) {
      slotEl.innerHTML = renderPicAvatarInnerHtml(safeUrl, picName);
    }
  };

  if (typeof IntersectionObserver !== 'undefined') {
    picAvatarObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const target = entry.target;
        if (picAvatarObserver) picAvatarObserver.unobserve(target);
        hydrateSlot(target);
      });
    }, { rootMargin: '120px 0px' });
    slots.forEach((el) => picAvatarObserver.observe(el));
  } else {
    Array.from(slots).slice(0, 20).forEach((el) => hydrateSlot(el));
  }
}

function renderPicDataView() {
  if (!state.isAdmin || state.view !== 'pic-data') {
    disconnectPicAvatarObserver();
    unmountProtectedView('view-pic-data');
    return;
  }
  if (!ensurePicDataViewMounted()) return;

  const writeActionsEl = document.getElementById('pic-data-write-actions');
  if (writeActionsEl) writeActionsEl.classList.toggle('d-none', !hasPermission('picsWrite'));

  const banner = document.getElementById('pic-data-rules-banner');
  if (banner) banner.innerHTML = renderPicRulesAlertBanner();

  // Render multi-select Major filter dropdown & active chips
  renderPicMajorFilterUI();

  const activeGen = state.picGenFilter || 'all';
  const genFilterEl = document.getElementById('pic-data-gen-filter');
  if (genFilterEl) {
    const genOpts = getAvailableGenOptions({ pics: state.pics, accounts: state.managedAccounts });
    genFilterEl.innerHTML = [
      `<option value="all">Semua Gen</option>`,
      ...genOpts.map((g) => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`),
      `<option value="__none__">Tanpa Tag Gen</option>`
    ].join('');
    genFilterEl.value = activeGen;
  }

  const totalAll = Object.keys(state.pics || {}).length;
  const filtered = getPicListSorted(state.picSearch, state.picSort, state.picMajorFilter, activeGen);
  const rowsEl = document.getElementById('pic-data-rows');
  const emptyEl = document.getElementById('pic-data-empty');
  const footerEl = document.getElementById('pic-data-footer');

  if (!rowsEl || !emptyEl) return;

  if (filtered.length === 0) {
    disconnectPicAvatarObserver();
    rowsEl.innerHTML = '';
    emptyEl.classList.remove('d-none');
    const emptyTitle = document.getElementById('pic-data-empty-title');
    const emptyDesc = document.getElementById('pic-data-empty-desc');
    if (totalAll > 0 && (state.picSearch.trim() || state.picMajorFilter.length > 0 || activeGen !== 'all')) {
      if (emptyTitle) emptyTitle.textContent = 'PIC Tidak Ditemukan';
      const parts = [];
      if (state.picSearch.trim()) parts.push(`kata kunci "${state.picSearch.trim()}"`);
      if (state.picMajorFilter.length > 0) parts.push(`jurusan ${state.picMajorFilter.join(', ')}`);
      if (activeGen !== 'all') parts.push(activeGen === '__none__' ? 'tanpa tag Gen' : activeGen);
      if (emptyDesc) emptyDesc.textContent = `Tidak ada data PIC yang cocok dengan ${parts.join(' dan ')}.`;
    } else {
      if (emptyTitle) emptyTitle.textContent = 'Belum Ada Data PIC';
      if (emptyDesc) emptyDesc.innerHTML = 'Klik tombol <strong>+ Add PIC</strong> atau <strong>Import Bulk PIC</strong> di pojok kanan atas untuk menambahkan data PIC baru beserta jadwal mingguannya.';
    }
    if (footerEl) footerEl.textContent = `Menampilkan 0 dari ${totalAll} PIC`;
    return;
  }

  emptyEl.classList.add('d-none');
  rowsEl.innerHTML = filtered.map((pic) => {
    const cachedProf = state.picProfilesCache[pic.id];
    const photoUrl = getSafePhotoDataUrl(cachedProf?.photoDataUrl);
    const pendingAttr = !cachedProf ? ` data-pic-avatar-pending="1"` : '';
    const avatarHtml = `<div data-pic-avatar-id="${escapeHtml(pic.id)}" data-pic-avatar-name="${escapeHtml(pic.name)}"${pendingAttr} class="shrink-0">${renderPicAvatarInnerHtml(photoUrl, pic.name)}</div>`;
    const majorSubtitle = pic.majorName
      ? `<div class="text-xs text-slate-400 truncate">${escapeHtml(pic.majorName)}</div>`
      : `<div class="text-xs text-slate-500 italic">Jurusan belum diatur</div>`;
    return `
    <div data-action="open-pic-detail" data-pic-id="${escapeHtml(pic.id)}" class="group px-5 py-3.5 hover:bg-elevated/55 flex items-center justify-between gap-4 cursor-pointer transition-colors">
      <div class="flex items-center gap-3.5 min-w-0">
        ${avatarHtml}
        <div class="min-w-0">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="text-sm sm:text-base font-bold text-white group-hover:text-brand-soft truncate transition-colors">${escapeHtml(pic.name)}</span>
            ${pic.accountRole ? renderRoleBadgeHtml(pic.accountRole, { compact: true }) : ''}
            ${pic.gens?.length ? renderGenBadgesHtml(pic.gens, { compact: true, max: 3 }) : ''}
          </div>
          ${majorSubtitle}
        </div>
      </div>

      <button type="button" data-action="open-pic-detail" data-pic-id="${escapeHtml(pic.id)}" class="w-9 h-9 rounded-lg bg-brand/10 group-hover:bg-brand/20 border border-brand/25 text-brand flex items-center justify-center shrink-0 transition-colors" title="Lihat Detail &amp; Edit PIC">
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="9 18 15 12 9 6"></polyline>
        </svg>
      </button>
    </div>
  `;
  }).join('');

  observeVisiblePicAvatars(rowsEl);

  if (footerEl) {
    footerEl.textContent = `Menampilkan 1–${filtered.length} dari ${totalAll} PIC`;
  }
}

// ---------- 7D-3. HALAMAN 3: DETAIL / EDIT PIC (#pic-detail/<id>) — Matches Reference PIC Dashboard ----------
function renderWeeklyTimetableGrid(scheduleObj) {
  // Determine visible hour range (default 08:00 - 18:00, auto-expands if slots fall outside)
  let minHour = 8;
  let maxHour = 18;
  const daySlotsMap = {};

  PIC_DAYS.forEach((d) => {
    const slots = normalizeDaySlots(scheduleObj?.[d.key]);
    daySlotsMap[d.key] = slots;
    slots.forEach((s) => {
      const sm = timeToMinutes(s.start);
      const em = timeToMinutes(s.end);
      if (sm !== null) minHour = Math.min(minHour, Math.floor(sm / 60));
      if (em !== null) maxHour = Math.max(maxHour, Math.ceil(em / 60));
    });
  });

  minHour = Math.max(0, minHour);
  maxHour = Math.min(24, Math.max(minHour + 1, maxHour));
  const totalHours = maxHour - minHour;
  const rowHeightPx = 44;
  const totalHeightPx = totalHours * rowHeightPx;

  const hourLabels = [];
  for (let h = minHour; h < maxHour; h++) {
    hourLabels.push(`
      <div class="border-b border-line/60 flex items-start justify-center pt-1.5 text-xs font-mono text-slate-400" style="height: ${rowHeightPx}px;">
        ${pad2(h)}:00
      </div>
    `);
  }

  const dayColumns = PIC_DAYS.map((d) => {
    const slots = daySlotsMap[d.key];
    const bgLines = Array.from({ length: totalHours }, () =>
      `<div class="border-b border-line/50" style="height: ${rowHeightPx}px;"></div>`
    ).join('');

    const blocks = slots.map((slot) => {
      const sm = timeToMinutes(slot.start);
      const em = timeToMinutes(slot.end);
      const topPx = ((sm - minHour * 60) / 60) * rowHeightPx + 2;
      const heightPx = Math.max(24, ((em - sm) / 60) * rowHeightPx - 4);
      return `
        <div class="absolute left-1.5 right-1.5 rounded-xl bg-gradient-to-b from-orange-500 to-orange-600 border border-orange-400/50 shadow-md px-2 py-1 flex flex-col items-center justify-center text-center overflow-hidden" style="top: ${topPx.toFixed(1)}px; height: ${heightPx.toFixed(1)}px;" title="${escapeHtml(d.label)}: ${escapeHtml(slot.start)} – ${escapeHtml(slot.end)}${slot.label ? ' (' + escapeHtml(slot.label) + ')' : ''}">
          <span class="text-xs font-extrabold text-white leading-tight truncate max-w-full">${escapeHtml(slot.label || 'Booked')}</span>
          ${heightPx >= 38 ? `<span class="text-[10px] font-mono font-semibold text-orange-100/95 leading-tight mt-0.5">${escapeHtml(slot.start)}–${escapeHtml(slot.end)}</span>` : ''}
        </div>
      `;
    }).join('');

    return `
      <div class="relative border-l border-line/70" style="height: ${totalHeightPx}px;">
        ${bgLines}
        ${blocks}
      </div>
    `;
  }).join('');

  return `
    <div class="border border-line rounded-2xl overflow-hidden bg-canvas/70">
      <div class="overflow-x-auto">
        <div class="min-w-[680px]">
          <!-- Header Row -->
          <div class="grid grid-cols-[84px_repeat(6,minmax(0,1fr))] bg-elevated/60 border-b border-line">
            <div class="py-3 text-center text-xs font-bold text-slate-300">Waktu</div>
            ${PIC_DAYS.map((d) => `<div class="py-3 text-center text-xs font-bold text-slate-200 border-l border-line/70">${d.label}</div>`).join('')}
          </div>
          <!-- Body Grid -->
          <div class="grid grid-cols-[84px_repeat(6,minmax(0,1fr))]">
            <div>${hourLabels.join('')}</div>
            ${dayColumns}
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderPicDetailView() {
  const container = document.getElementById('view-pic-detail');
  if (!container) return;
  if (!state.isAdmin || state.view !== 'pic-detail') {
    unmountProtectedView('view-pic-detail');
    return;
  }

  container.classList.remove('d-none');
  const picId = state.selectedPicId;
  const pic = picId ? state.pics[picId] : null;

  if (!pic) {
    container.innerHTML = `
      <div class="bg-surface border border-line rounded-2xl p-10 text-center space-y-4">
        <h2 class="text-lg font-bold text-white">Data PIC Tidak Ditemukan</h2>
        <p class="text-sm text-slate-400">PIC mungkin telah dihapus atau link sudah tidak valid.</p>
        <button type="button" data-action="nav-pic-data" class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-sm font-bold">
          Kembali ke Daftar PIC
        </button>
      </div>
    `;
    return;
  }

  const isSelfPic = Boolean(state.linkedPicId && picId === state.linkedPicId);
  const canViewSensitiveProfile = hasPermission('picProfilesRead') || isSelfPic;
  const canWritePic = hasPermission('picsWrite');
  const canViewSchedule = hasPermission('picSchedulesRead') || isSelfPic;

  const schedule = canViewSchedule
    ? (state.picSchedules[picId] || (isSelfPic ? state.memberSchedule : null) || {})
    : {};
  const profile = (isSelfPic && state.memberProfile && Object.keys(state.memberProfile).length > 0)
    ? state.memberProfile
    : (state.picProfilesCache[picId] || {});
  const majorMeta = getPicMajorMeta(pic.major || profile.major || '');
  const majorDisplay = majorMeta ? `${majorMeta.name} (${majorMeta.code})` : '-';
  const bankLabel = profile.bankName ? `Rek ${profile.bankName}` : 'Rek BCA';
  const bankAccDisplay = profile.bankAccount ? profile.bankAccount : '-';
  const normalizedPhone = normalizePicPhoneForStorage(profile.phone || '');
  const phoneDisplay = normalizedPhone || '-';
  const personalEmailDisplay = profile.personalEmail ? profile.personalEmail : '-';
  const studentEmailDisplay = profile.studentEmail ? profile.studentEmail : '-';

  const daySummaryPills = PIC_DAYS.map((d) => {
    const slots = normalizeDaySlots(schedule[d.key]);
    return `
      <div class="p-3 rounded-xl bg-canvas border border-line">
        <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400">${d.label}</div>
        <div class="mt-1.5 space-y-1">
          ${slots.length > 0
            ? slots.map((s) => `<div class="text-xs font-mono text-orange-300 font-semibold">${escapeHtml(s.start)} – ${escapeHtml(s.end)}${s.label ? ` <span class="font-sans text-slate-400">(${escapeHtml(s.label)})</span>` : ''}</div>`).join('')
            : `<div class="text-xs text-emerald-400/90 font-medium">Kosong / Available</div>`
          }
        </div>
      </div>
    `;
  }).join('');

  container.innerHTML = `
    <!-- Back Bar -->
    <div>
      <button type="button" data-action="nav-pic-data" class="inline-flex items-center gap-2 text-xs sm:text-sm font-semibold text-slate-400 hover:text-white transition-colors">
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="19" y1="12" x2="5" y2="12"></line><polyline points="12 19 5 12 12 5"></polyline></svg>
        <span>Kembali ke Daftar PIC</span>
      </button>
    </div>

    <!-- Dashboard Title -->
    <div class="flex items-center gap-3.5">
      <div class="w-12 h-12 rounded-2xl bg-brand/12 border border-brand/30 text-brand flex items-center justify-center shrink-0">
        <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
          <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
          <circle cx="9" cy="7" r="4"></circle>
          <path d="M23 21v-2a4 4 0 0 0-3-3.87"></path>
          <path d="M16 3.13a4 4 0 0 1 0 7.75"></path>
        </svg>
      </div>
      <div>
        <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">PIC Dashboard</h1>
        <p class="text-sm text-slate-400 mt-0.5">Halaman ini berisi informasi PIC dan overview jadwal kegiatannya.</p>
      </div>
    </div>

    ${renderPicRulesAlertBanner()}

    <!-- Profile Card -->
    <div class="bg-surface border border-line rounded-2xl p-5 sm:p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-6">
      <div class="flex flex-col sm:flex-row sm:items-center gap-5 sm:gap-7 min-w-0 flex-1">
        <!-- Avatar Circle -->
        <div class="w-20 h-20 rounded-full bg-brand/10 border-2 border-brand flex items-center justify-center text-brand-soft shrink-0 overflow-hidden shadow-[0_0_24px_rgba(2,195,249,0.16)]">
          ${getSafePhotoDataUrl(profile.photoDataUrl)
            ? `<img src="${escapeHtml(getSafePhotoDataUrl(profile.photoDataUrl))}" alt="Foto ${escapeHtml(pic.name)}" class="w-full h-full object-cover" loading="lazy" decoding="async" />`
            : `<svg class="w-11 h-11" viewBox="0 0 24 24" fill="currentColor">
                 <circle cx="12" cy="8" r="4.2"></circle>
                 <path d="M4.5 20.5c0-3.9 3.4-6.5 7.5-6.5s7.5 2.6 7.5 6.5" opacity="0.9"></path>
               </svg>`
          }
        </div>

        <!-- Info Columns -->
        <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-5 sm:gap-6 sm:border-l sm:border-line sm:pl-7 flex-1 min-w-0">
          <div class="space-y-3 min-w-0">
            <div>
              <div class="text-xs font-medium text-slate-400">Nama</div>
              <div class="flex items-center gap-2 flex-wrap mt-0.5">
                <div class="text-base sm:text-lg font-extrabold text-white break-words">${escapeHtml(pic.name)}</div>
                ${pic.accountRole ? renderRoleBadgeHtml(pic.accountRole, { compact: true }) : ''}
              </div>
              ${normalizeGensList(pic.gens).length > 0 ? `<div class="mt-1.5 flex flex-wrap gap-1">${renderGenBadgesHtml(normalizeGensList(pic.gens))}</div>` : ''}
            </div>
            <div>
              <div class="text-xs font-medium text-slate-400">Jurusan</div>
              <div class="text-xs sm:text-sm font-semibold ${majorMeta ? 'text-brand-soft' : 'text-slate-500'} mt-0.5 break-words">${escapeHtml(majorDisplay)}</div>
            </div>
            ${canViewSensitiveProfile ? `
              <div>
                <div class="text-xs font-medium text-slate-400">Nomor HP / WhatsApp</div>
                <div class="text-sm font-bold text-slate-100 font-mono mt-0.5">${escapeHtml(phoneDisplay)}</div>
              </div>
            ` : ''}
          </div>

          ${canViewSensitiveProfile ? `
            <div class="space-y-3 sm:border-l sm:border-line sm:pl-6 min-w-0">
              <div>
                <div class="text-xs font-medium text-slate-400">Email Pribadi</div>
                <div class="text-xs sm:text-sm font-semibold ${profile.personalEmail ? 'text-slate-100' : 'text-slate-500'} mt-0.5 break-all">${escapeHtml(personalEmailDisplay)}</div>
              </div>
              <div>
                <div class="text-xs font-medium text-slate-400">Email Student</div>
                <div class="text-xs sm:text-sm font-semibold ${profile.studentEmail ? 'text-slate-100' : 'text-slate-500'} mt-0.5 break-all">${escapeHtml(studentEmailDisplay)}</div>
              </div>
            </div>

            <div class="space-y-3 xl:border-l xl:border-line xl:pl-6 min-w-0">
              <div>
                <div class="text-xs font-medium text-slate-400">${escapeHtml(bankLabel)}</div>
                <div class="text-sm sm:text-base font-bold text-white font-mono mt-0.5">${escapeHtml(bankAccDisplay)}</div>
              </div>
              ${profile.notes ? `
                <div>
                  <div class="text-xs font-medium text-slate-400">Catatan</div>
                  <div class="text-xs text-slate-300 mt-0.5 leading-relaxed">${escapeHtml(profile.notes)}</div>
                </div>
              ` : ''}
            </div>
          ` : ''}
        </div>
      </div>

      ${canWritePic ? `
        <!-- Actions -->
        <div class="flex flex-wrap items-center gap-2.5 shrink-0">
          <button type="button" data-action="open-edit-pic" data-pic-id="${escapeHtml(picId)}" class="px-5 py-2.5 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-sm font-extrabold transition-colors flex items-center gap-2 shadow-sm">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
            </svg>
            <span>Edit Data</span>
          </button>
          <button type="button" data-action="delete-pic" data-pic-id="${escapeHtml(picId)}" class="px-4 py-2.5 rounded-xl bg-elevated hover:bg-red-950/80 hover:border-red-700 hover:text-red-200 border border-line-strong text-sm font-semibold text-slate-300 transition-colors flex items-center gap-1.5">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="3 6 5 6 21 6"></polyline>
              <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
              <path d="M10 11v6M14 11v6"></path>
            </svg>
            <span>Hapus</span>
          </button>
        </div>
      ` : (isSelfPic && canAccessSelfPortal() ? `
        <div class="flex flex-wrap items-center gap-2.5 shrink-0">
          <button type="button" data-action="member-open-profile" class="px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-extrabold transition-colors flex items-center gap-2 shadow-sm">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
            </svg>
            <span>Edit Profil Saya</span>
          </button>
        </div>
      ` : '')}
    </div>

    ${canViewSchedule ? `
      <!-- Weekly Schedule Timetable Card -->
      <div class="bg-surface border border-line rounded-2xl p-5 sm:p-6 space-y-5">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-brand/12 border border-brand/30 text-brand flex items-center justify-center shrink-0">
            <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
              <line x1="16" y1="2" x2="16" y2="6"></line>
              <line x1="8" y1="2" x2="8" y2="6"></line>
              <line x1="3" y1="10" x2="21" y2="10"></line>
            </svg>
          </div>
          <div>
            <h2 class="text-lg font-extrabold text-white">Jadwal Default Mingguan PIC</h2>
            <p class="text-xs sm:text-sm text-slate-400">Berlaku sebagai acuan mingguan (Senin–Sabtu) saat tidak ada jadwal override pada tanggal tertentu.</p>
          </div>
        </div>

        ${renderWeeklyTimetableGrid(schedule)}

        <!-- Compact Daily Slot Summary (Especially helpful on Mobile) -->
        <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2.5 pt-1">
          ${daySummaryPills}
        </div>
      </div>

      ${renderPicScheduleOverridesSection(picId, schedule, Boolean(hasPermission('picSchedulesWrite') || isSelfPic), false)}
    ` : ''}
  `;
}



function sanitizePicPhoneDigits(raw) {
  return String(raw || '').replace(/\D+/g, '');
}

function normalizePicPhoneForStorage(raw) {
  const digits = sanitizePicPhoneDigits(raw);
  if (!digits) return '';
  // Replace ONLY the leading "0" with "62"; keep middle/trailing zeros and existing "62..." intact
  if (digits.startsWith('0')) {
    return `62${digits.slice(1)}`;
  }
  return digits;
}

async function openPicFormModal(picId = null) {
  if (!requirePermission('picsWrite', 'Akun Anda tidak memiliki izin untuk mengelola Data PIC.')) return;

  const isEdit = Boolean(picId && state.pics[picId]);
  let profile = {};
  if (isEdit) {
    profile = (await loadPicProfileOnDemand(picId)) || {};
  }

  const rawSched = isEdit ? (state.picSchedules[picId] || {}) : {};
  const scheduleDraft = {};
  PIC_DAYS.forEach((d) => {
    scheduleDraft[d.key] = normalizeDaySlots(rawSched[d.key]).map((s) => ({ ...s }));
  });

  const initialGens = isEdit ? normalizeGensList(state.pics[picId].gens) : [];
  state.picEditDraft = {
    id: isEdit ? picId : null,
    name: isEdit ? String(state.pics[picId].name || '') : '',
    major: isEdit ? resolvePicMajorCode(state.pics[picId].major || profile.major || '') : '',
    gens: initialGens,
    gensExtra: '',
    phone: normalizePicPhoneForStorage(profile.phone || ''),
    personalEmail: String(profile.personalEmail || ''),
    studentEmail: String(profile.studentEmail || ''),
    bankName: String(profile.bankName || 'BCA'),
    bankAccount: String(profile.bankAccount || ''),
    notes: String(profile.notes || ''),
    photoDataUrl: String(profile.photoDataUrl || ''),
    schedule: scheduleDraft
  };

  renderPicFormModal();
  openModal('modal-pic-form');
  setTimeout(() => {
    const nameEl = document.getElementById('pic-form-name');
    if (nameEl) nameEl.focus();
  }, 50);
}

function syncPicDraftFromDom() {
  const draft = state.picEditDraft;
  if (!draft) return;
  const nameEl = document.getElementById('pic-form-name');
  const majorEl = document.getElementById('pic-form-major');
  const phoneEl = document.getElementById('pic-form-phone');
  const personalEmailEl = document.getElementById('pic-form-email-personal');
  const studentEmailEl = document.getElementById('pic-form-email-student');
  const bankEl = document.getElementById('pic-form-bank');
  const accEl = document.getElementById('pic-form-account');
  const notesEl = document.getElementById('pic-form-notes');
  if (nameEl) draft.name = nameEl.value;
  if (majorEl) draft.major = resolvePicMajorCode(majorEl.value);
  if (phoneEl) draft.phone = sanitizePicPhoneDigits(phoneEl.value);
  if (personalEmailEl) draft.personalEmail = personalEmailEl.value;
  if (studentEmailEl) draft.studentEmail = studentEmailEl.value;
  if (bankEl) draft.bankName = bankEl.value;
  if (accEl) draft.bankAccount = accEl.value;
  if (notesEl) draft.notes = notesEl.value;

  const genCbs = document.querySelectorAll('[data-pic-form-gen-cb]');
  if (genCbs.length > 0) {
    draft.gens = Array.from(genCbs).filter((cb) => cb.checked).map((cb) => cb.value);
  }
  const extraGenEl = document.getElementById('pic-form-gens-extra');
  if (extraGenEl) {
    draft.gensExtra = extraGenEl.value;
  }

  document.querySelectorAll('[data-pic-slot-day]').forEach((input) => {
    const dayKey = input.dataset.picSlotDay;
    const idx = Number(input.dataset.picSlotIdx);
    const field = input.dataset.picSlotField;
    if (draft.schedule[dayKey] && draft.schedule[dayKey][idx] && field) {
      draft.schedule[dayKey][idx][field] = input.value;
    }
  });
}

function renderPicFormModal() {
  const mount = document.getElementById('pic-form-mount');
  const draft = state.picEditDraft;
  if (!mount || !draft || !state.isAdmin) return;

  const isEdit = Boolean(draft.id);
  const majorOptionsHtml = PIC_MAJORS.map((m) =>
    `<option value="${escapeHtml(m.code)}" ${draft.major === m.code ? 'selected' : ''}>${escapeHtml(m.name)} (${escapeHtml(m.code)})</option>`
  ).join('');

  const daysEditorHtml = PIC_DAYS.map((d) => {
    const slots = draft.schedule[d.key] || [];
    return `
      <div class="p-3.5 rounded-xl bg-canvas border border-line space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span class="text-xs font-extrabold uppercase tracking-wider text-white">${d.label}</span>
            <span class="font-mono text-[10px] px-1.5 py-0.5 rounded bg-elevated text-slate-400">${slots.length} slot</span>
          </div>
          <button type="button" data-action="pic-add-slot" data-day="${d.key}" class="px-2.5 py-1 rounded-lg bg-elevated hover:bg-brand hover:text-slate-950 border border-line-strong text-[11px] font-bold text-brand-soft transition-colors">
            + Tambah Slot
          </button>
        </div>

        ${slots.length === 0
          ? `<div class="text-[11px] text-slate-500 italic">Kosong (tidak ada jadwal sibuk di hari ${d.label}).</div>`
          : `<div class="space-y-2">
              ${slots.map((slot, idx) => `
                <div class="grid grid-cols-12 gap-2 items-center">
                  <div class="col-span-5 sm:col-span-3">
                    <input type="time" value="${escapeHtml(slot.start)}" data-pic-slot-day="${d.key}" data-pic-slot-idx="${idx}" data-pic-slot-field="start" class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs font-mono text-white" />
                  </div>
                  <div class="col-span-1 text-center text-xs text-slate-500 font-bold">&ndash;</div>
                  <div class="col-span-5 sm:col-span-3">
                    <input type="time" value="${escapeHtml(slot.end)}" data-pic-slot-day="${d.key}" data-pic-slot-idx="${idx}" data-pic-slot-field="end" class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs font-mono text-white" />
                  </div>
                  <div class="col-span-10 sm:col-span-4">
                    <input type="text" value="${escapeHtml(slot.label || '')}" placeholder="Keterangan (opsional, misal: Kuliah)" data-pic-slot-day="${d.key}" data-pic-slot-idx="${idx}" data-pic-slot-field="label" class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line focus:border-brand focus:outline-none text-xs text-white placeholder-slate-500" />
                  </div>
                  <div class="col-span-2 sm:col-span-1 flex justify-end">
                    <button type="button" data-action="pic-remove-slot" data-day="${d.key}" data-idx="${idx}" class="p-1.5 rounded-lg bg-elevated hover:bg-red-900 hover:text-red-200 text-slate-400 border border-line transition-colors" title="Hapus Slot">
                      <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                    </button>
                  </div>
                </div>
              `).join('')}
            </div>`
        }
      </div>
    `;
  }).join('');

  mount.innerHTML = `
    <div class="px-6 py-4 border-b border-line flex items-center justify-between shrink-0">
      <div>
        <h3 class="text-base font-bold text-white">${isEdit ? 'Edit Data &amp; Jadwal PIC' : 'Tambah PIC Baru'}</h3>
        <p class="text-xs text-slate-400 mt-0.5">Data profil, jadwal mingguan, dan data pelengkap disimpan terpisah namun terhubung otomatis.</p>
      </div>
      <button type="button" data-close-modal="modal-pic-form" class="text-slate-400 hover:text-white text-2xl leading-none px-1">&times;</button>
    </div>

    <form id="form-pic-editor" class="flex-1 overflow-y-auto p-6 space-y-6">
      <!-- Section 1: Profile Info & Optional Photo Upload -->
      <div class="space-y-4">
        <h4 class="text-xs font-bold uppercase tracking-wider text-brand">Informasi PIC</h4>

        <!-- Optional Profile Photo Picker -->
        <div class="flex items-center gap-4 p-3.5 rounded-xl bg-canvas border border-line">
          <div class="relative shrink-0">
            <button type="button" data-action="pic-trigger-photo" class="w-16 h-16 sm:w-20 sm:h-20 rounded-full bg-brand/10 border-2 border-brand/70 hover:border-brand flex items-center justify-center text-brand-soft overflow-hidden group transition-colors" title="Upload Foto Profil PIC">
              ${getSafePhotoDataUrl(draft.photoDataUrl)
                ? `<img src="${escapeHtml(getSafePhotoDataUrl(draft.photoDataUrl))}" alt="Preview Foto PIC" class="w-full h-full object-cover" loading="lazy" decoding="async" />`
                : `<svg class="w-9 h-9 sm:w-10 sm:h-10" viewBox="0 0 24 24" fill="currentColor">
                     <circle cx="12" cy="8" r="4.2"></circle>
                     <path d="M4.5 20.5c0-3.9 3.4-6.5 7.5-6.5s7.5 2.6 7.5 6.5" opacity="0.9"></path>
                   </svg>`
              }
            </button>
            <button type="button" data-action="pic-trigger-photo" class="absolute -bottom-0.5 -right-0.5 w-7 h-7 rounded-full bg-brand hover:bg-brand-hover text-slate-950 border-2 border-canvas flex items-center justify-center shadow-md transition-colors" title="Pilih / Ganti Foto Profil">
              <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"></path>
                <circle cx="12" cy="13" r="4"></circle>
              </svg>
            </button>
            <input id="pic-form-photo-input" type="file" accept="image/*" class="hidden" />
          </div>

          <div class="min-w-0 flex-1 space-y-1.5">
            <div class="text-sm font-bold text-white">Foto Profil PIC <span class="text-xs font-normal text-slate-400">(Opsional)</span></div>
            <div class="flex flex-wrap items-center gap-2 pt-0.5">
              <button type="button" data-action="pic-trigger-photo" class="px-3 py-1 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-semibold text-brand-soft transition-colors">
                ${draft.photoDataUrl ? 'Ganti Foto' : 'Upload Foto'}
              </button>
              ${draft.photoDataUrl ? `
                <button type="button" data-action="pic-remove-photo" class="px-3 py-1 rounded-lg bg-elevated hover:bg-red-950/80 hover:border-red-700 hover:text-red-200 border border-line text-xs font-semibold text-slate-400 transition-colors">
                  Hapus Foto
                </button>
              ` : ''}
            </div>
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label for="pic-form-name" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Nama Lengkap PIC *</label>
            <input id="pic-form-name" type="text" required value="${escapeHtml(draft.name)}" placeholder="Contoh: Ariel Barlian Obadiyah" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm text-white placeholder-slate-500" />
          </div>
          <div>
            <label for="pic-form-major" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Jurusan <span class="text-[11px] font-normal normal-case text-slate-500">(Opsional)</span></label>
            <div class="relative">
              <select id="pic-form-major" class="appearance-none w-full pl-3.5 pr-9 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm text-white cursor-pointer">
                <option value="">— Pilih Jurusan —</option>
                ${majorOptionsHtml}
              </select>
              <svg class="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"></polyline></svg>
            </div>
          </div>
          <div>
            <label for="pic-form-phone" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Nomor HP / WhatsApp</label>
            <input id="pic-form-phone" type="tel" inputmode="numeric" pattern="[0-9]*" autocomplete="off" value="${escapeHtml(sanitizePicPhoneDigits(draft.phone))}" placeholder="Contoh: 081234567890 atau 6281234567890" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm font-mono text-white placeholder-slate-500" />
          </div>
          <div>
            <label for="pic-form-email-personal" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Email Pribadi <span class="text-[11px] font-normal normal-case text-slate-500">(Opsional)</span></label>
            <input id="pic-form-email-personal" type="email" autocomplete="off" value="${escapeHtml(draft.personalEmail || '')}" placeholder="Contoh: nama@gmail.com" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm text-white placeholder-slate-500" />
          </div>
          <div>
            <label for="pic-form-email-student" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Email Student <span class="text-[11px] font-normal normal-case text-slate-500">(Opsional)</span></label>
            <input id="pic-form-email-student" type="email" autocomplete="off" value="${escapeHtml(draft.studentEmail || '')}" placeholder="Contoh: nama@student.umn.ac.id" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm text-white placeholder-slate-500" />
          </div>
          <div>
            <label for="pic-form-bank" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Bank</label>
            <input id="pic-form-bank" type="text" value="${escapeHtml(draft.bankName)}" placeholder="BCA" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm text-white placeholder-slate-500" />
          </div>
          <div class="sm:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label for="pic-form-account" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Nomor Rekening</label>
              <input id="pic-form-account" type="text" value="${escapeHtml(draft.bankAccount)}" placeholder="Contoh: 1234 5678 9012" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm font-mono text-white placeholder-slate-500" />
            </div>
            <div>
              <label for="pic-form-notes" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Catatan (Opsional)</label>
              <input id="pic-form-notes" type="text" value="${escapeHtml(draft.notes)}" placeholder="Catatan tambahan PIC (angkatan/peran)" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line focus:border-brand focus:outline-none text-sm text-white placeholder-slate-500" />
            </div>
          </div>
          <div class="sm:col-span-2 p-3.5 rounded-xl bg-canvas border border-line space-y-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <label class="text-xs font-semibold uppercase tracking-wider text-slate-300">Riwayat &amp; Tag Gen (Bisa Pilih Lebih dari Satu)</label>
              <span class="text-[11px] text-slate-400">Otomatis tersinkron ke akun tertaut</span>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              ${normalizeGensList([...getAvailableGenOptions({ pics: state.pics, accounts: state.managedAccounts }), ...(draft.gens || [])]).map((g) => {
                const checked = (draft.gens || []).includes(g);
                return `
                  <label class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer transition-colors ${
                    checked
                      ? 'bg-sky-500/15 border-sky-500/40 text-sky-300'
                      : 'bg-surface border-line text-slate-300 hover:border-line-strong'
                  }">
                    <input type="checkbox" data-pic-form-gen-cb value="${escapeHtml(g)}" ${checked ? 'checked' : ''}
                      class="w-3.5 h-3.5 rounded border-line-strong bg-surface accent-brand" />
                    <span>${escapeHtml(g)}</span>
                  </label>
                `;
              }).join('')}
            </div>
            <input id="pic-form-gens-extra" type="text" maxlength="80" value="${escapeHtml(draft.gensExtra || '')}"
              placeholder="Tambah Gen lain (opsional, pisah koma mis: Gen 11, Gen 16)"
              class="w-full sm:max-w-sm px-3 py-1.5 rounded-lg bg-surface border border-line focus:border-brand focus:outline-none text-xs text-white placeholder-slate-500" />
          </div>
        </div>
      </div>

      <!-- Section 2: Default Weekly Schedule Slots -->
      <div class="space-y-3 pt-2 border-t border-line">
        <div>
          <h4 class="text-xs font-bold uppercase tracking-wider text-brand">Jadwal Default Mingguan (Senin – Sabtu)</h4>
          <p class="text-xs text-slate-400 mt-0.5">Jadwal default dipakai untuk minggu normal. Pengaturan tanggal spesifik / rentang tanggal khusus dilakukan melalui menu <strong>Jadwal Override</strong> pada halaman PIC Dashboard.</p>
        </div>
        <div class="space-y-2.5">
          ${daysEditorHtml}
        </div>
      </div>

      <div id="pic-form-error" class="d-none p-3 rounded-lg bg-red-950/80 border border-red-700 text-xs font-medium text-red-200"></div>
    </form>

    <div class="px-6 py-4 border-t border-line bg-elevated/40 flex items-center justify-end gap-2.5 shrink-0">
      <button type="button" data-close-modal="modal-pic-form" class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 text-sm font-semibold text-slate-200 transition-colors">
        Batal
      </button>
      <button id="btn-save-pic-form" type="button" data-action="pic-save-form" class="px-5 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-sm font-extrabold transition-colors">
        ${isEdit ? 'Simpan Perubahan' : 'Simpan PIC'}
      </button>
    </div>
  `;

  // Strict numeric-only Phone / WhatsApp input & auto-clean copy-paste handler
  const phoneInput = document.getElementById('pic-form-phone');
  if (phoneInput) {
    const allowedNavKeys = new Set([
      'Backspace', 'Delete', 'Tab', 'Escape', 'Enter',
      'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'
    ]);

    phoneInput.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || allowedNavKeys.has(e.key)) return;
      if (e.key.length === 1 && !/^\d$/.test(e.key)) {
        e.preventDefault();
      }
    });

    phoneInput.addEventListener('paste', (e) => {
      e.preventDefault();
      const rawText = e.clipboardData?.getData('text/plain') || '';
      const cleanedPaste = sanitizePicPhoneDigits(rawText);
      const start = phoneInput.selectionStart ?? phoneInput.value.length;
      const end = phoneInput.selectionEnd ?? phoneInput.value.length;
      const nextValue = sanitizePicPhoneDigits(
        phoneInput.value.slice(0, start) + cleanedPaste + phoneInput.value.slice(end)
      );
      const nextCursor = sanitizePicPhoneDigits(phoneInput.value.slice(0, start)).length + cleanedPaste.length;
      phoneInput.value = nextValue;
      try { phoneInput.setSelectionRange(nextCursor, nextCursor); } catch (_) {}
      if (state.picEditDraft) state.picEditDraft.phone = nextValue;
    });

    phoneInput.addEventListener('input', () => {
      const prevVal = phoneInput.value;
      const cleaned = sanitizePicPhoneDigits(prevVal);
      if (cleaned !== prevVal) {
        const rawCursor = phoneInput.selectionStart ?? prevVal.length;
        const digitsBeforeCursor = sanitizePicPhoneDigits(prevVal.slice(0, rawCursor)).length;
        phoneInput.value = cleaned;
        try { phoneInput.setSelectionRange(digitsBeforeCursor, digitsBeforeCursor); } catch (_) {}
      }
      if (state.picEditDraft) state.picEditDraft.phone = cleaned;
    });
  }

  // Bind photo file upload listener cleanly -> opens interactive 1:1 circular crop editor
  const photoInput = document.getElementById('pic-form-photo-input');
  if (photoInput) {
    photoInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file || !state.picEditDraft) return;
      syncPicDraftFromDom();
      await openPicCropModal(file);
    });
  }
}

// ==================== ACCOUNT LINKING HELPERS (EMAIL STUDENT <-> USER ACCOUNT) ====================
async function resolveUidByStudentEmail(rawStudentEmail) {
  const norm = normalizeEmail(rawStudentEmail);
  if (!norm || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(norm)) return '';

  // 1. Primary O(1) lookup via /accountEmailIndex (readable by Master & Admin with picsWrite)
  const idxKey = encodeEmailIndexKey(norm);
  if (idxKey) {
    try {
      const idxSnap = await get(ref(db, `accountEmailIndex/${idxKey}`));
      const indexedUid = String(idxSnap.val() || '').trim();
      if (indexedUid && indexedUid !== MASTER_UID) return indexedUid;
    } catch (_) {}
  }

  // 2. Master fallback: scan /userAccounts in case accountEmailIndex hasn't been synced yet
  if (isMasterUser()) {
    try {
      const accountsObj = state.managedAccountsLoaded
        ? (state.managedAccounts || {})
        : ((await get(ref(db, 'userAccounts'))).val() || {});
      for (const [uid, acc] of Object.entries(accountsObj)) {
        if (uid && uid !== MASTER_UID && acc && normalizeEmail(acc.email) === norm) {
          return uid;
        }
      }
    } catch (_) {}
  }
  return '';
}

async function fetchAllAccountEmailToUidMap() {
  const emailToUid = new Map();
  // Read /accountEmailIndex (encodedKey -> uid)
  try {
    const idxSnap = await get(ref(db, 'accountEmailIndex'));
    const rawIdx = idxSnap.val() || {};
    Object.entries(rawIdx).forEach(([encodedKey, uid]) => {
      const cleanUid = typeof uid === 'string' ? uid.trim() : '';
      if (encodedKey && cleanUid && cleanUid !== MASTER_UID) {
        emailToUid.set(`key:${encodedKey}`, cleanUid);
      }
    });
  } catch (_) {}

  // Master can also read /userAccounts directly as fallback
  if (isMasterUser()) {
    try {
      const accSnap = await get(ref(db, 'userAccounts'));
      const rawAcc = accSnap.val() || {};
      Object.entries(rawAcc).forEach(([uid, acc]) => {
        if (!uid || uid === MASTER_UID || !acc || typeof acc !== 'object') return;
        const norm = normalizeEmail(acc.email);
        if (norm) {
          emailToUid.set(`email:${norm}`, uid);
          const k = encodeEmailIndexKey(norm);
          if (k) emailToUid.set(`key:${k}`, uid);
        }
      });
    } catch (_) {}
  }

  return (rawStudentEmail) => {
    const norm = normalizeEmail(rawStudentEmail);
    if (!norm) return '';
    const direct = emailToUid.get(`email:${norm}`);
    if (direct && direct !== MASTER_UID) return direct;
    const k = encodeEmailIndexKey(norm);
    const viaKey = k ? (emailToUid.get(`key:${k}`) || '') : '';
    return viaKey !== MASTER_UID ? viaKey : '';
  };
}

async function savePicForm() {
  if (!requirePermission('picsWrite', 'Akun Anda tidak memiliki izin untuk menyimpan Data PIC.') || !state.picEditDraft) return;
  syncPicDraftFromDom();

  const draft = state.picEditDraft;
  const errBox = document.getElementById('pic-form-error');
  const saveBtn = document.getElementById('btn-save-pic-form');
  if (errBox) errBox.classList.add('d-none');

  const name = clampText(draft.name, 100);
  if (!name) {
    if (errBox) {
      errBox.textContent = 'Nama Lengkap PIC wajib diisi.';
      errBox.classList.remove('d-none');
    }
    return;
  }

  const personalEmail = clampText(draft.personalEmail, 120);
  const studentEmail = clampText(draft.studentEmail, 120);
  const basicEmailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (personalEmail && !basicEmailRe.test(personalEmail)) {
    if (errBox) {
      errBox.textContent = 'Format Email Pribadi tidak valid. Kosongkan jika tidak ingin diisi.';
      errBox.classList.remove('d-none');
    }
    return;
  }
  if (studentEmail && !basicEmailRe.test(studentEmail)) {
    if (errBox) {
      errBox.textContent = 'Format Email Student tidak valid. Kosongkan jika tidak ingin diisi.';
      errBox.classList.remove('d-none');
    }
    return;
  }

  const normalizedPhone = normalizePicPhoneForStorage(draft.phone).replace(/\D+/g, '').slice(0, 20);
  const majorCode = resolvePicMajorCode(draft.major);

  const safePhotoForWrite = sanitizePhotoDataUrlForWrite(draft.photoDataUrl);
  if (safePhotoForWrite === null) {
    if (errBox) {
      errBox.textContent = 'Format atau ukuran foto profil tidak valid (maks. 60 KB JPEG). Silakan crop ulang foto.';
      errBox.classList.remove('d-none');
    }
    return;
  }

  // Validate & clean weekly slots
  const cleanSchedule = {};
  for (const d of PIC_DAYS) {
    const rawList = draft.schedule[d.key] || [];
    const dayClean = [];
    for (const slot of rawList) {
      const sm = timeToMinutes(slot.start);
      const em = timeToMinutes(slot.end);
      if (sm === null || em === null || em <= sm) {
        if (errBox) {
          errBox.textContent = `Slot jadwal hari ${d.label} tidak valid (${slot.start || '--:--'} – ${slot.end || '--:--'}). Pastikan Jam Selesai lebih besar dari Jam Mulai.`;
          errBox.classList.remove('d-none');
        }
        return;
      }
      dayClean.push({
        start: minutesToHHMM(sm),
        end: minutesToHHMM(em),
        label: clampText(slot.label, 120)
      });
    }
    dayClean.sort((a, b) => timeToMinutes(a.start) - timeToMinutes(b.start));
    cleanSchedule[d.key] = dayClean;
  }

  const finalGens = normalizeGensList([...(draft.gens || []), draft.gensExtra || '']);
  const isEdit = Boolean(draft.id);
  const picId = isEdit ? draft.id : push(ref(db, 'pics')).key;
  const nowTs = Date.now();
  const existingPicObj = isEdit ? (state.pics[picId] || {}) : {};
  const existingCreatedAt = existingPicObj.createdAt ? existingPicObj.createdAt : nowTs;
  const prevLinkedUid = String(existingPicObj.linkedUid || '').trim();
  const existingOverrides = serializeDateOverridesMap(state.picSchedules?.[picId]?.dateOverrides);
  if (Object.keys(existingOverrides).length > 0) {
    cleanSchedule.dateOverrides = existingOverrides;
  }

  const profilePayload = {
    major: majorCode,
    phone: normalizedPhone,
    personalEmail,
    studentEmail,
    bankName: clampText(draft.bankName, 60) || 'BCA',
    bankAccount: clampText(draft.bankAccount, 60),
    notes: clampText(draft.notes, 500),
    photoDataUrl: safePhotoForWrite,
    updatedAt: nowTs
  };

  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Menyimpan...';
  }

  try {
    // Auto-Link check: if Email Student matches an existing non-Master account, sync linkedUid <-> linkedPicId
    let resolvedUid = '';
    if (studentEmail) {
      resolvedUid = await resolveUidByStudentEmail(studentEmail);
    }
    const effectiveLinkedUid = (resolvedUid || prevLinkedUid);

    const picPayload = {
      name,
      major: majorCode,
      active: true,
      createdAt: existingCreatedAt,
      updatedAt: nowTs
    };
    if (existingPicObj.accountRole) {
      picPayload.accountRole = existingPicObj.accountRole;
    }
    if (finalGens.length > 0) {
      picPayload.gens = finalGens;
    }
    if (effectiveLinkedUid && effectiveLinkedUid !== MASTER_UID) {
      picPayload.linkedUid = effectiveLinkedUid;
    }

    const atomicUpdates = {
      [`pics/${picId}`]: picPayload
    };
    if (hasPermission('picSchedulesWrite')) {
      atomicUpdates[`picSchedules/${picId}`] = cleanSchedule;
    }
    if (hasPermission('picProfilesWrite')) {
      atomicUpdates[`picProfiles/${picId}`] = profilePayload;
    }

    // 1. Primary write: PIC data, schedule, and profile
    await update(ref(db), atomicUpdates);
    if (hasPermission('picProfilesWrite')) {
      state.picProfilesCache[picId] = profilePayload;
    }

    // 2. Non-blocking secondary write: sync userAccounts/{uid}/linkedPicId & gens
    let accountLinked = false;
    const targetSyncUid = (resolvedUid || effectiveLinkedUid || '').trim();
    if (targetSyncUid && targetSyncUid !== MASTER_UID) {
      try {
        const linkUpdates = {};
        if (resolvedUid && resolvedUid !== MASTER_UID) {
          linkUpdates[`userAccounts/${resolvedUid}/linkedPicId`] = picId;
        }
        if (isMasterUser()) {
          linkUpdates[`userAccounts/${targetSyncUid}/gens`] = finalGens.length > 0 ? finalGens : null;
        }
        if (prevLinkedUid && resolvedUid && prevLinkedUid !== resolvedUid && prevLinkedUid !== MASTER_UID) {
          linkUpdates[`userAccounts/${prevLinkedUid}/linkedPicId`] = null;
        }
        if (Object.keys(linkUpdates).length > 0) {
          await update(ref(db), linkUpdates);
        }
        accountLinked = Boolean(resolvedUid);
      } catch (linkErr) {
        console.warn('Auto-link userAccounts/linkedPicId skipped:', linkErr?.code || linkErr?.message);
      }
    }

    logAccountActivity({
      action: isEdit ? 'pic_edit' : 'pic_create',
      category: 'pic',
      detail: `${isEdit ? 'Memperbarui' : 'Menambahkan'} data PIC "${name}"${accountLinked ? ' (Auto-Link akun Member)' : ''}`,
      target: picId
    });
    state.picEditDraft = null;
    closeModal('modal-pic-form');
    showToast(
      accountLinked
        ? `Data PIC "${name}" tersimpan & otomatis tersinkronisasi ke akun Member.`
        : (isEdit ? `Data PIC "${name}" berhasil diperbarui.` : `PIC "${name}" berhasil ditambahkan.`),
      'success'
    );
    if (!isEdit && state.view !== 'pic-detail') {
      navigateTo('pic-detail', picId);
    } else {
      renderAll();
    }
  } catch (err) {
    handleWriteError(err, 'Gagal menyimpan data PIC. Pastikan Rules database untuk /pics, /picSchedules, dan /picProfiles sudah aktif.');
  } finally {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = isEdit ? 'Simpan Perubahan' : 'Simpan PIC';
    }
  }
}

function confirmDeletePic(picId) {
  if (!requirePermission('picsWrite', 'Akun Anda tidak memiliki izin untuk menghapus Data PIC.')) return;
  const pic = state.pics[picId];
  if (!pic) return;

  openConfirm({
    title: 'Hapus Data PIC?',
    message: `Seluruh data "${pic.name}" termasuk profil kontak, rekening, dan jadwal mingguannya akan dihapus permanen dari database.`,
    okText: 'Ya, Hapus PIC',
    cancelText: 'Batal',
    danger: true,
    onConfirm: async () => {
      try {
        const delUpdates = { [`pics/${picId}`]: null };
        if (hasPermission('picSchedulesWrite')) delUpdates[`picSchedules/${picId}`] = null;
        if (hasPermission('picProfilesWrite')) delUpdates[`picProfiles/${picId}`] = null;
        await update(ref(db), delUpdates);
        if (pic.linkedUid && pic.linkedUid !== MASTER_UID) {
          try {
            await update(ref(db), { [`userAccounts/${pic.linkedUid}/linkedPicId`]: null });
          } catch (_) {}
        }
        delete state.picProfilesCache[picId];
        logAccountActivity({
          action: 'pic_delete',
          category: 'pic',
          detail: `Menghapus data PIC "${pic.name}"`,
          target: picId
        });
        showToast(`Data PIC "${pic.name}" berhasil dihapus.`, 'info');
        navigateTo('pic-data');
      } catch (err) {
        handleWriteError(err, 'Gagal menghapus data PIC.');
      }
    }
  });
}

// ==================== 7E. PORTAL KHUSUS MEMBER (PIC): PROFIL, JADWAL & ABSENSI SAYA ====================
function unsubscribeMemberPicData() {
  if (Array.isArray(state.memberPicUnsubs)) {
    state.memberPicUnsubs.forEach((fn) => {
      if (typeof fn === 'function') {
        try { fn(); } catch (_) {}
      }
    });
  }
  state.memberPicUnsubs = [];
  state.memberPic = null;
  state.memberProfile = null;
  state.memberSchedule = null;
  state.memberAttendance = {};
  state.memberPicLoading = false;
  state.memberProfileEditMode = false;
  state.memberProfileDraft = null;
}

function subscribeMemberPicData(picId) {
  unsubscribeMemberPicData();
  if (!canAccessSelfPortal() || !picId) return;

  state.memberPicLoading = true;
  const unsubs = [];

  unsubs.push(onValue(
    ref(db, `pics/${picId}`),
    (snap) => {
      state.memberPic = snap.val() || null;
      state.memberPicLoading = false;
      scheduleRender();
    },
    () => {
      state.memberPic = null;
      state.memberPicLoading = false;
      scheduleRender();
    }
  ));

  unsubs.push(onValue(
    ref(db, `picProfiles/${picId}`),
    (snap) => {
      state.memberProfile = snap.val() || {};
      scheduleRender();
    },
    () => {
      state.memberProfile = {};
      scheduleRender();
    }
  ));

  unsubs.push(onValue(
    ref(db, `picSchedules/${picId}`),
    (snap) => {
      state.memberSchedule = snap.val() || {};
      scheduleRender();
    },
    () => {
      state.memberSchedule = {};
      scheduleRender();
    }
  ));

  unsubs.push(onValue(
    ref(db, `picAttendance/${picId}`),
    (snap) => {
      state.memberAttendance = snap.val() || {};
      checkAndPerformAutoCheckIn();
      scheduleRender();
    },
    () => {
      state.memberAttendance = {};
      scheduleRender();
    }
  ));

  state.memberPicUnsubs = unsubs;
}

function formatRupiah(amount) {
  const num = Number(amount || 0);
  if (Number.isNaN(num)) return 'Rp 0';
  return `Rp ${new Intl.NumberFormat('id-ID').format(Math.round(num))}`;
}

function compressMemberPhotoSquare(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Gagal membaca file gambar.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Format gambar tidak didukung.'));
      img.onload = () => {
        const size = 280;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const minSide = Math.min(img.width, img.height);
        const sx = Math.floor((img.width - minSide) / 2);
        const sy = Math.floor((img.height - minSide) / 2);
        ctx.fillStyle = '#0F141B';
        ctx.fillRect(0, 0, size, size);
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);

        let quality = 0.82;
        let dataUrl = canvas.toDataURL('image/jpeg', quality);
        while (dataUrl.length > 56000 && quality > 0.35) {
          quality -= 0.1;
          dataUrl = canvas.toDataURL('image/jpeg', quality);
        }
        if (dataUrl.length > 59000) {
          reject(new Error('Ukuran foto terlalu besar. Coba gambar dengan resolusi lebih kecil.'));
          return;
        }
        resolve(dataUrl);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function startMemberProfileEdit() {
  const pic = state.memberPic || (state.linkedPicId ? state.pics?.[state.linkedPicId] : null);
  if (!canAccessSelfPortal() || !state.linkedPicId || !pic) return;
  const prof = state.memberProfile || {};
  const rawSched = state.memberSchedule || {};
  const schedDraft = {};
  PIC_DAYS.forEach((d) => {
    schedDraft[d.key] = normalizeDaySlots(rawSched[d.key]).map((s) => ({ ...s }));
  });

  state.memberProfileDraft = {
    major: resolvePicMajorCode(prof.major || pic.major || ''),
    phone: normalizePicPhoneForStorage(prof.phone || ''),
    personalEmail: String(prof.personalEmail || ''),
    studentEmail: String(prof.studentEmail || state.user?.email || ''),
    bankName: String(prof.bankName || 'BCA'),
    bankAccount: String(prof.bankAccount || ''),
    notes: String(prof.notes || ''),
    photoDataUrl: String(prof.photoDataUrl || ''),
    schedule: schedDraft
  };
  state.memberProfileEditMode = true;
  renderMemberPortalView();
}

function cancelMemberProfileEdit() {
  state.memberProfileEditMode = false;
  state.memberProfileDraft = null;
  renderMemberPortalView();
}

function syncMemberDraftFromDom() {
  const draft = state.memberProfileDraft;
  if (!draft) return;
  const majorEl = document.getElementById('member-form-major');
  const phoneEl = document.getElementById('member-form-phone');
  const personalEmailEl = document.getElementById('member-form-email-personal');
  const bankEl = document.getElementById('member-form-bank');
  const accEl = document.getElementById('member-form-account');
  const notesEl = document.getElementById('member-form-notes');

  if (majorEl) draft.major = resolvePicMajorCode(majorEl.value);
  if (phoneEl) draft.phone = sanitizePicPhoneDigits(phoneEl.value);
  if (personalEmailEl) draft.personalEmail = personalEmailEl.value;
  if (bankEl) draft.bankName = bankEl.value;
  if (accEl) draft.bankAccount = accEl.value;
  if (notesEl) draft.notes = notesEl.value;

  document.querySelectorAll('[data-member-slot-day]').forEach((input) => {
    const dayKey = input.dataset.memberSlotDay;
    const idx = Number(input.dataset.memberSlotIdx);
    const field = input.dataset.memberSlotField;
    if (draft.schedule[dayKey] && draft.schedule[dayKey][idx] && field) {
      draft.schedule[dayKey][idx][field] = input.value;
    }
  });
}

function addMemberScheduleSlot(dayKey) {
  if (!state.memberProfileDraft || !state.memberProfileDraft.schedule[dayKey]) return;
  syncMemberDraftFromDom();
  const existing = state.memberProfileDraft.schedule[dayKey];
  let nextStart = '08:00';
  let nextEnd = '11:00';
  if (existing.length > 0) {
    const lastEndMin = timeToMinutes(existing[existing.length - 1].end);
    if (lastEndMin !== null && lastEndMin <= 20 * 60) {
      nextStart = minutesToHHMM(Math.min(21 * 60, lastEndMin + 60));
      nextEnd = minutesToHHMM(Math.min(23 * 60, lastEndMin + 180));
    } else {
      nextStart = '14:00';
      nextEnd = '16:00';
    }
  }
  existing.push({ start: nextStart, end: nextEnd, label: '' });
  renderMemberPortalView();
}

function removeMemberScheduleSlot(dayKey, idx) {
  if (!state.memberProfileDraft || !state.memberProfileDraft.schedule[dayKey]) return;
  syncMemberDraftFromDom();
  if (!Number.isNaN(idx)) {
    state.memberProfileDraft.schedule[dayKey].splice(idx, 1);
    renderMemberPortalView();
  }
}

function removeMemberProfilePhoto() {
  if (!state.memberProfileDraft) return;
  syncMemberDraftFromDom();
  state.memberProfileDraft.photoDataUrl = '';
  renderMemberPortalView();
}

async function saveMemberSelfProfile() {
  if (!canAccessSelfPortal() || !state.linkedPicId || !state.memberProfileDraft) return;
  syncMemberDraftFromDom();

  const picId = state.linkedPicId;
  const draft = state.memberProfileDraft;
  const errBox = document.getElementById('member-form-error');
  const saveBtn = document.getElementById('btn-save-member-profile');
  if (errBox) errBox.classList.add('d-none');

  const showErr = (msg) => {
    if (errBox) {
      errBox.textContent = msg;
      errBox.classList.remove('d-none');
    }
  };

  const personalEmail = clampText(draft.personalEmail, 120);
  const basicEmailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (personalEmail && !basicEmailRe.test(personalEmail)) {
    showErr('Format Email Pribadi tidak valid. Kosongkan jika tidak ingin diisi.');
    return;
  }

  const normalizedPhone = normalizePicPhoneForStorage(draft.phone).replace(/\D+/g, '').slice(0, 20);
  const majorCode = resolvePicMajorCode(draft.major);
  const safePhotoForWrite = sanitizePhotoDataUrlForWrite(draft.photoDataUrl);
  if (safePhotoForWrite === null) {
    showErr('Format atau ukuran foto profil tidak valid (maks. 60 KB JPEG).');
    return;
  }

  const cleanSchedule = {};
  for (const d of PIC_DAYS) {
    const rawList = draft.schedule[d.key] || [];
    const dayClean = [];
    for (const slot of rawList) {
      const sm = timeToMinutes(slot.start);
      const em = timeToMinutes(slot.end);
      if (sm === null || em === null || em <= sm) {
        showErr(`Slot jadwal hari ${d.label} tidak valid (${slot.start || '--:--'} – ${slot.end || '--:--'}). Pastikan Jam Selesai lebih besar dari Jam Mulai.`);
        return;
      }
      dayClean.push({
        start: minutesToHHMM(sm),
        end: minutesToHHMM(em),
        label: clampText(slot.label, 120)
      });
    }
    dayClean.sort((a, b) => timeToMinutes(a.start) - timeToMinutes(b.start));
    cleanSchedule[d.key] = dayClean;
  }

  // Keep studentEmail locked to existing linked value so Member never breaks their own account link
  const lockedStudentEmail = clampText(state.memberProfile?.studentEmail || state.user?.email || '', 120);
  const nowTs = Date.now();
  const profilePayload = {
    major: majorCode,
    phone: normalizedPhone,
    personalEmail,
    studentEmail: lockedStudentEmail,
    bankName: clampText(draft.bankName, 60) || 'BCA',
    bankAccount: clampText(draft.bankAccount, 60),
    notes: clampText(draft.notes, 500),
    photoDataUrl: safePhotoForWrite,
    updatedAt: nowTs
  };

  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Menyimpan...';
  }

  const existingOverrides = serializeDateOverridesMap(
    state.memberSchedule?.dateOverrides || state.picSchedules?.[picId]?.dateOverrides
  );
  if (Object.keys(existingOverrides).length > 0) {
    cleanSchedule.dateOverrides = existingOverrides;
  }

  try {
    // Self-portal writes ONLY to own /picProfiles/{linkedPicId} and /picSchedules/{linkedPicId}
    await update(ref(db), {
      [`picProfiles/${picId}`]: profilePayload,
      [`picSchedules/${picId}`]: cleanSchedule
    });
    state.picProfilesCache[picId] = { ...profilePayload };
    state.memberSchedule = { ...cleanSchedule };
    if (state.picSchedules && typeof state.picSchedules === 'object') {
      state.picSchedules[picId] = { ...cleanSchedule };
    }
    logAccountActivity({
      action: 'member_profile_edit',
      category: 'pic',
      detail: `${getActorLabel()} memperbarui profil & jadwal pribadinya (${state.memberPic?.name || state.pics?.[picId]?.name || picId})`,
      target: picId
    });
    state.memberProfileEditMode = false;
    state.memberProfileDraft = null;
    showToast('Profil & jadwal Anda berhasil diperbarui.', 'success');
    renderMemberPortalView();
  } catch (err) {
    handleWriteError(err, 'Gagal menyimpan profil Anda. Pastikan akun tertaut dan Rules database sudah diperbarui.');
  } finally {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Simpan Perubahan';
    }
  }
}

function renderMemberPortalView() {
  const container = document.getElementById('view-member-portal');
  if (!container) return;

  if (!canAccessSelfPortal() || (state.view !== 'my-profile' && state.view !== 'my-attendance')) {
    unmountProtectedView('view-member-portal');
    return;
  }

  container.classList.remove('d-none');
  container.dataset.mounted = '1';

  const isAttendanceTab = state.view === 'my-attendance';
  const picId = state.linkedPicId;
  const isBph = isBphUser();
  const isCaBph = isCaBphUser();
  const canOpenRecap = hasPermission('picAttendanceRead');

  const roleBadgeCls = isBph ? 'role-badge-bph' : (isCaBph ? 'role-badge-cabph' : 'role-badge-member');
  const roleDotCls = isBph ? 'role-dot-bph' : (isCaBph ? 'role-dot-cabph' : 'role-dot-member');
  const roleBadgeText = isBph ? 'BPH' : (isCaBph ? 'Ca-BPH' : 'Member');

  const subTabsHtml = `
    <div class="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
      <div>
        <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-full ${roleBadgeCls} text-[11px] font-bold uppercase tracking-wider mb-1.5">
          <span class="w-1.5 h-1.5 rounded-full ${roleDotCls}"></span>
          ${roleBadgeText}
        </div>
        <div class="flex items-center gap-2.5 flex-wrap">
          <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">
            ${isAttendanceTab ? 'Absensi &amp; Fee Saya' : 'Profil &amp; Jadwal Saya'}
          </h1>
          ${isAttendanceTab ? '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full bg-orange-500/15 border border-orange-500/35 text-[10px] font-bold uppercase tracking-wider text-orange-300">Dalam Pengembangan</span>' : ''}
        </div>
      </div>
      ${isAttendanceTab && canOpenRecap ? `
        <button type="button" data-action="workspace-open-absensi"
          class="self-start sm:self-auto px-4 py-2.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 text-xs sm:text-sm font-bold transition-colors flex items-center gap-2">
          <span>Buka Recap Absen (Approval &amp; Paid)</span>
        </button>
      ` : ''}
    </div>
  `;

  if (!picId) {
    container.innerHTML = `
      ${subTabsHtml}
      <div class="bg-surface border border-amber-500/40 rounded-2xl p-8 sm:p-10 text-center space-y-3">
        <div class="w-12 h-12 mx-auto rounded-2xl bg-amber-500/15 border border-amber-400/40 text-amber-300 flex items-center justify-center">
          <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="10"></circle>
            <line x1="12" y1="8" x2="12" y2="12"></line>
            <line x1="12" y1="16" x2="12.01" y2="16"></line>
          </svg>
        </div>
        <h2 class="text-lg font-bold text-white">Akun Belum Tertaut ke Data PIC</h2>
        <p class="text-sm text-slate-400 max-w-lg mx-auto leading-relaxed">
          Email akun Anda (<span class="font-mono text-slate-200">${escapeHtml(state.user?.email || '-')}</span>) belum terhubung dengan profil PIC di database. Hubungi Admin / Master untuk memastikan Email Student Anda sudah diisi di Data PIC lalu klik <strong>Sync / Migrasi Data PIC</strong>.
        </p>
        ${!isAttendanceTab ? `
          <div class="pt-2">
            <button type="button" data-action="member-open-change-password" class="px-4 py-2.5 rounded-xl bg-elevated hover:bg-slate-700 border border-line-strong text-xs sm:text-sm font-bold text-slate-100 transition-colors inline-flex items-center gap-2">
              <svg class="w-4 h-4 text-brand-soft" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
              </svg>
              <span>Ubah Password</span>
            </button>
          </div>
        ` : ''}
      </div>
    `;
    return;
  }

  const pic = state.memberPic || (picId ? state.pics?.[picId] : null);

  if (state.memberPicLoading && !pic) {
    container.innerHTML = `
      ${subTabsHtml}
      <div class="bg-surface border border-line rounded-2xl p-10 text-center text-sm text-slate-400">
        Memuat data pribadi Anda...
      </div>
    `;
    return;
  }

  if (!pic) {
    container.innerHTML = `
      ${subTabsHtml}
      <div class="bg-surface border border-red-700/60 rounded-2xl p-8 text-center space-y-2">
        <h2 class="text-base font-bold text-white">Data PIC Tidak Dapat Diakses</h2>
        <p class="text-xs sm:text-sm text-slate-400 max-w-md mx-auto">
          Data PIC tertaut (<span class="font-mono">${escapeHtml(picId)}</span>) tidak ditemukan atau tautan perlu disinkronkan ulang oleh Master Admin.
        </p>
      </div>
    `;
    return;
  }

  // ---- TAB 2: ABSENSI & FEE SAYA (5-STATUS READ-ONLY VIEW) ----
  if (isAttendanceTab) {
    renderMemberAttendanceSection(container, pic, subTabsHtml);
    return;
  }

  // ---- TAB 1: PROFIL & JADWAL SAYA (VIEW OR INLINE EDIT) ----
  const profile = state.memberProfile || {};
  const schedule = state.memberSchedule || {};

  if (state.memberProfileEditMode && state.memberProfileDraft) {
    const draft = state.memberProfileDraft;
    const majorOptionsHtml = PIC_MAJORS.map((m) =>
      `<option value="${escapeHtml(m.code)}" ${draft.major === m.code ? 'selected' : ''}>${escapeHtml(m.name)} (${escapeHtml(m.code)})</option>`
    ).join('');

    const daysEditorHtml = PIC_DAYS.map((d) => {
      const slots = draft.schedule[d.key] || [];
      return `
        <div class="p-3.5 rounded-xl bg-canvas border border-line space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="text-xs font-extrabold uppercase tracking-wider text-white">${d.label}</span>
              <span class="font-mono text-[10px] px-1.5 py-0.5 rounded bg-elevated text-slate-400">${slots.length} slot</span>
            </div>
            <button type="button" data-action="member-add-slot" data-day="${d.key}" class="px-2.5 py-1 rounded-lg bg-elevated hover:bg-emerald-500 hover:text-slate-950 border border-line-strong text-[11px] font-bold text-emerald-300 transition-colors">
              + Tambah Slot
            </button>
          </div>
          ${slots.length === 0
            ? `<div class="text-[11px] text-slate-500 italic">Kosong (tidak ada jadwal sibuk di hari ${d.label}).</div>`
            : `<div class="space-y-2">
                ${slots.map((slot, idx) => `
                  <div class="grid grid-cols-12 gap-2 items-center">
                    <div class="col-span-5 sm:col-span-3">
                      <input type="time" value="${escapeHtml(slot.start)}" data-member-slot-day="${d.key}" data-member-slot-idx="${idx}" data-member-slot-field="start" class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong focus:border-emerald-400 focus:outline-none text-xs font-mono text-white" />
                    </div>
                    <div class="col-span-1 text-center text-xs text-slate-500 font-bold">&ndash;</div>
                    <div class="col-span-5 sm:col-span-3">
                      <input type="time" value="${escapeHtml(slot.end)}" data-member-slot-day="${d.key}" data-member-slot-idx="${idx}" data-member-slot-field="end" class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong focus:border-emerald-400 focus:outline-none text-xs font-mono text-white" />
                    </div>
                    <div class="col-span-10 sm:col-span-4">
                      <input type="text" value="${escapeHtml(slot.label || '')}" placeholder="Keterangan (misal: Kuliah)" data-member-slot-day="${d.key}" data-member-slot-idx="${idx}" data-member-slot-field="label" class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line focus:border-emerald-400 focus:outline-none text-xs text-white placeholder-slate-500" />
                    </div>
                    <div class="col-span-2 sm:col-span-1 flex justify-end">
                      <button type="button" data-action="member-remove-slot" data-day="${d.key}" data-idx="${idx}" class="p-1.5 rounded-lg bg-elevated hover:bg-red-900 hover:text-red-200 text-slate-400 border border-line transition-colors" title="Hapus Slot">
                        <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                      </button>
                    </div>
                  </div>
                `).join('')}
              </div>`
          }
        </div>
      `;
    }).join('');

    container.innerHTML = `
      ${subTabsHtml}

      <div class="bg-surface border border-emerald-500/40 rounded-2xl overflow-hidden">
        <div class="px-5 sm:px-6 py-4 border-b border-line flex items-center justify-between gap-3">
          <div>
            <h2 class="text-base font-extrabold text-white">Edit Profil &amp; Jadwal Saya</h2>
            <p class="text-xs text-slate-400 mt-0.5">Perubahan hanya berlaku pada data pribadi Anda sendiri dan tersinkronisasi real-time.</p>
          </div>
          <button type="button" data-action="member-cancel-edit" class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-xs font-semibold text-slate-300">
            Batal
          </button>
        </div>

        <div class="p-5 sm:p-6 space-y-6">
          <div id="member-form-error" class="d-none p-3 rounded-lg bg-red-950/80 border border-red-700 text-xs font-medium text-red-200"></div>

          <!-- Profile Photo -->
          <div class="flex items-center gap-4 p-3.5 rounded-xl bg-canvas border border-line">
            <div class="w-16 h-16 sm:w-20 sm:h-20 rounded-full bg-emerald-500/15 border-2 border-emerald-500/60 flex items-center justify-center text-emerald-300 overflow-hidden shrink-0">
              ${getSafePhotoDataUrl(draft.photoDataUrl)
                ? `<img src="${escapeHtml(getSafePhotoDataUrl(draft.photoDataUrl))}" alt="Preview Foto" class="w-full h-full object-cover" />`
                : `<svg class="w-9 h-9" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="8" r="4.2"></circle><path d="M4.5 20.5c0-3.9 3.4-6.5 7.5-6.5s7.5 2.6 7.5 6.5" opacity="0.9"></path></svg>`
              }
            </div>
            <div class="space-y-1.5">
              <div class="text-sm font-bold text-white">Foto Profil</div>
              <div class="flex flex-wrap items-center gap-2">
                <label class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-semibold text-emerald-300 cursor-pointer transition-colors">
                  <span>${draft.photoDataUrl ? 'Ganti Foto' : 'Upload Foto'}</span>
                  <input id="member-photo-input" type="file" accept="image/*" class="hidden" />
                </label>
                ${draft.photoDataUrl ? `
                  <button type="button" data-action="member-remove-photo" class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-red-950/80 hover:border-red-700 hover:text-red-200 border border-line text-xs font-semibold text-slate-400 transition-colors">
                    Hapus Foto
                  </button>
                ` : ''}
              </div>
              <p class="text-[11px] text-slate-500">Foto otomatis dipotong 1:1 dan dikompresi aman (&lt; 60 KB).</p>
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label class="block text-xs font-semibold uppercase tracking-wider text-slate-400 mb-1.5">Nama Lengkap (Dikelola Admin)</label>
              <input type="text" readonly value="${escapeHtml(pic.name)}" class="w-full px-3.5 py-2.5 rounded-lg bg-elevated/60 border border-line text-sm text-slate-400 cursor-not-allowed" />
            </div>
            <div>
              <label for="member-form-major" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Jurusan</label>
              <select id="member-form-major" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-emerald-400 focus:outline-none text-sm text-white">
                <option value="">— Pilih Jurusan —</option>
                ${majorOptionsHtml}
              </select>
            </div>
            <div>
              <label for="member-form-phone" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Nomor HP / WhatsApp</label>
              <input id="member-form-phone" type="tel" inputmode="numeric" value="${escapeHtml(sanitizePicPhoneDigits(draft.phone))}" placeholder="081234567890" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-emerald-400 focus:outline-none text-sm font-mono text-white" />
            </div>
            <div>
              <label for="member-form-email-personal" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Email Pribadi</label>
              <input id="member-form-email-personal" type="email" value="${escapeHtml(draft.personalEmail)}" placeholder="nama@gmail.com" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-emerald-400 focus:outline-none text-sm text-white" />
            </div>
            <div>
              <label class="block text-xs font-semibold uppercase tracking-wider text-slate-400 mb-1.5">Email Student (Tautan Akun)</label>
              <input type="email" readonly value="${escapeHtml(draft.studentEmail)}" class="w-full px-3.5 py-2.5 rounded-lg bg-elevated/60 border border-line text-sm text-slate-400 cursor-not-allowed" />
            </div>
            <div>
              <label for="member-form-bank" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Nama Bank</label>
              <input id="member-form-bank" type="text" value="${escapeHtml(draft.bankName)}" placeholder="BCA" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-emerald-400 focus:outline-none text-sm text-white" />
            </div>
            <div>
              <label for="member-form-account" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Nomor Rekening</label>
              <input id="member-form-account" type="text" value="${escapeHtml(draft.bankAccount)}" placeholder="1234567890" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-emerald-400 focus:outline-none text-sm font-mono text-white" />
            </div>
            <div>
              <label for="member-form-notes" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Catatan</label>
              <input id="member-form-notes" type="text" value="${escapeHtml(draft.notes)}" placeholder="Catatan tambahan (opsional)" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-emerald-400 focus:outline-none text-sm text-white" />
            </div>
          </div>

          <div class="space-y-3 pt-2 border-t border-line">
            <div>
              <h3 class="text-xs font-bold uppercase tracking-wider text-emerald-300">Jadwal Sibuk / Kuliah Mingguan (Senin – Sabtu)</h3>
              <p class="text-xs text-slate-400 mt-0.5">Isi jam sibuk / jadwal kuliah Anda agar tim dapat menjadwalkan tugas dengan tepat.</p>
            </div>
            <div class="space-y-2.5">${daysEditorHtml}</div>
          </div>

          <div class="pt-3 border-t border-line flex items-center justify-end gap-2.5">
            <button type="button" data-action="member-cancel-edit" class="px-4 py-2.5 rounded-xl bg-elevated hover:bg-slate-700 border border-line text-sm font-semibold text-slate-200">
              Batal
            </button>
            <button id="btn-save-member-profile" type="button" data-action="member-save-profile" class="px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-extrabold transition-colors">
              Simpan Perubahan
            </button>
          </div>
        </div>
      </div>
    `;

    const photoInput = document.getElementById('member-photo-input');
    if (photoInput) {
      photoInput.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file || !state.memberProfileDraft) return;
        syncMemberDraftFromDom();
        try {
          const dataUrl = await compressMemberPhotoSquare(file);
          state.memberProfileDraft.photoDataUrl = dataUrl;
          renderMemberPortalView();
          showToast('Foto profil siap disimpan.', 'success');
        } catch (err) {
          showToast(err?.message || 'Gagal memproses foto profil.', 'error');
        }
      });
    }
    return;
  }

  // ---- READ VIEW FOR MEMBER PROFILE & SCHEDULE ----
  const safePhoto = getSafePhotoDataUrl(profile.photoDataUrl);
  const majorMeta = getPicMajorMeta(profile.major || pic.major || '');
  const majorDisplay = majorMeta ? `${majorMeta.name} (${majorMeta.code})` : 'Belum diisi';
  const phoneDisplay = profile.phone ? normalizePicPhoneForStorage(profile.phone) : 'Belum diisi';
  const personalEmailDisplay = profile.personalEmail || 'Belum diisi';
  const studentEmailDisplay = profile.studentEmail || state.user?.email || 'Belum diisi';
  const bankLabel = profile.bankName ? `Rekening ${profile.bankName}` : 'Rekening Bank';
  const bankAccDisplay = profile.bankAccount || 'Belum diisi';

  const daySummaryPills = PIC_DAYS.map((d) => {
    const slots = normalizeDaySlots(schedule[d.key]);
    return `
      <div class="rounded-xl bg-canvas border border-line p-3 space-y-1.5">
        <div class="flex items-center justify-between gap-1">
          <span class="text-xs font-extrabold uppercase tracking-wider text-slate-200">${d.label}</span>
          <span class="font-mono text-[10px] px-1.5 py-0.5 rounded ${slots.length > 0 ? 'bg-orange-500/15 text-orange-300' : 'bg-emerald-500/15 text-emerald-300'}">${slots.length} slot</span>
        </div>
        ${slots.length === 0
          ? `<div class="text-[11px] text-emerald-400/90 font-medium">Kosong (Tersedia)</div>`
          : `<div class="space-y-1">
              ${slots.map((s) => `
                <div class="text-[11px] font-mono text-slate-300 leading-tight">
                  ${escapeHtml(s.start)}–${escapeHtml(s.end)}${s.label ? ` <span class="font-sans text-slate-400">(${escapeHtml(s.label)})</span>` : ''}
                </div>
              `).join('')}
            </div>`
        }
      </div>
    `;
  }).join('');

  container.innerHTML = `
    ${subTabsHtml}

    <!-- Member Profile Card -->
    <div class="bg-surface border border-line rounded-2xl p-5 sm:p-6 flex flex-col xl:flex-row xl:items-center justify-between gap-6">
      <div class="flex flex-col sm:flex-row sm:items-center gap-5 min-w-0 flex-1">
        <div class="w-20 h-20 sm:w-24 sm:h-24 rounded-full bg-emerald-500/15 border-2 border-emerald-500/70 flex items-center justify-center text-emerald-300 overflow-hidden shrink-0">
          ${safePhoto
            ? `<img src="${escapeHtml(safePhoto)}" alt="Foto ${escapeHtml(pic.name)}" class="w-full h-full object-cover" />`
            : `<svg class="w-11 h-11" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="8" r="4.2"></circle><path d="M4.5 20.5c0-3.9 3.4-6.5 7.5-6.5s7.5 2.6 7.5 6.5" opacity="0.9"></path></svg>`
          }
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-x-8 gap-y-4 min-w-0 flex-1">
          <div class="space-y-3 min-w-0">
            <div>
              <div class="text-xs font-medium text-slate-400">Nama Lengkap</div>
              <div class="text-base sm:text-lg font-extrabold text-white mt-0.5 break-words">${escapeHtml(pic.name)}</div>
              ${normalizeGensList(pic.gens).length > 0 ? `<div class="mt-1.5 flex flex-wrap gap-1">${renderGenBadgesHtml(normalizeGensList(pic.gens))}</div>` : ''}
            </div>
            <div>
              <div class="text-xs font-medium text-slate-400">Jurusan</div>
              <div class="text-xs sm:text-sm font-semibold ${majorMeta ? 'text-emerald-300' : 'text-slate-500'} mt-0.5 break-words">${escapeHtml(majorDisplay)}</div>
            </div>
            <div>
              <div class="text-xs font-medium text-slate-400">Nomor HP / WhatsApp</div>
              <div class="text-sm font-bold text-slate-100 font-mono mt-0.5">${escapeHtml(phoneDisplay)}</div>
            </div>
          </div>

          <div class="space-y-3 sm:border-l sm:border-line sm:pl-6 min-w-0">
            <div>
              <div class="text-xs font-medium text-slate-400">Email Pribadi</div>
              <div class="text-xs sm:text-sm font-semibold ${profile.personalEmail ? 'text-slate-100' : 'text-slate-500'} mt-0.5 break-all">${escapeHtml(personalEmailDisplay)}</div>
            </div>
            <div>
              <div class="text-xs font-medium text-slate-400">Email Student</div>
              <div class="text-xs sm:text-sm font-semibold text-emerald-300 mt-0.5 break-all">${escapeHtml(studentEmailDisplay)}</div>
            </div>
          </div>

          <div class="space-y-3 xl:border-l xl:border-line xl:pl-6 min-w-0">
            <div>
              <div class="text-xs font-medium text-slate-400">${escapeHtml(bankLabel)}</div>
              <div class="text-sm sm:text-base font-bold text-white font-mono mt-0.5">${escapeHtml(bankAccDisplay)}</div>
            </div>
            ${profile.notes ? `
              <div>
                <div class="text-xs font-medium text-slate-400">Catatan</div>
                <div class="text-xs text-slate-300 mt-0.5 leading-relaxed">${escapeHtml(profile.notes)}</div>
              </div>
            ` : ''}
          </div>
        </div>
      </div>

      <div class="shrink-0 flex flex-col sm:flex-row xl:flex-col gap-2">
        <button type="button" data-action="member-start-edit" class="w-full xl:w-auto px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-extrabold transition-colors flex items-center justify-center gap-2 shadow-sm">
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
          </svg>
          <span>Edit Profil &amp; Jadwal</span>
        </button>
        <button type="button" data-action="member-open-change-password" class="w-full xl:w-auto px-5 py-2.5 rounded-xl bg-elevated hover:bg-slate-700 border border-line-strong text-slate-100 text-sm font-bold transition-colors flex items-center justify-center gap-2">
          <svg class="w-4 h-4 text-brand-soft" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
            <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
          </svg>
          <span>Ubah Password</span>
        </button>
      </div>
    </div>

    <!-- Default Weekly Schedule Card -->
    <div class="bg-surface border border-line rounded-2xl p-5 sm:p-6 space-y-5">
      <div class="flex items-center justify-between gap-3 flex-wrap">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 flex items-center justify-center shrink-0">
            <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
              <line x1="16" y1="2" x2="16" y2="6"></line>
              <line x1="8" y1="2" x2="8" y2="6"></line>
              <line x1="3" y1="10" x2="21" y2="10"></line>
            </svg>
          </div>
          <div>
            <h2 class="text-lg font-extrabold text-white">Jadwal Default Mingguan Saya</h2>
            <p class="text-xs sm:text-sm text-slate-400">Acuan minggu normal (Senin–Sabtu) saat tidak ada jadwal override tanggal khusus.</p>
          </div>
        </div>
      </div>

      ${renderWeeklyTimetableGrid(schedule)}

      <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2.5 pt-1">
        ${daySummaryPills}
      </div>
    </div>

    ${renderPicScheduleOverridesSection(picId, schedule, true, true)}
  `;
}

// ==================== SCHEDULE OVERRIDE PER TANGGAL / RENTANG TANGGAL ====================
function canEditPicScheduleById(picId) {
  if (!picId) return false;
  return hasPermission('picSchedulesWrite') || (canAccessSelfPortal() && Boolean(state.linkedPicId && state.linkedPicId === picId));
}

function renderPicScheduleOverridesSection(picId, scheduleObj, canEdit = false, isMemberTheme = false) {
  const overrides = normalizeDateOverrides(scheduleObj?.dateOverrides);
  const accentBorder = isMemberTheme ? 'border-emerald-500/35' : 'border-brand/30';
  const accentBg = isMemberTheme ? 'bg-emerald-500/15 text-emerald-300' : 'bg-brand/12 text-brand';
  const btnCls = isMemberTheme
    ? 'bg-emerald-500 hover:bg-emerald-400 text-slate-950'
    : 'bg-brand hover:bg-brand-hover text-slate-950';

  const itemsHtml = overrides.length === 0
    ? `
      <div class="rounded-xl bg-canvas/80 border border-dashed border-line p-5 text-center space-y-1">
        <div class="text-xs font-bold text-slate-200">Belum Ada Jadwal Override Tanggal Khusus</div>
        <p class="text-[11px] text-slate-400 max-w-lg mx-auto">
          Saat ini seluruh tanggal memakai Jadwal Default Mingguan. Tambahkan override untuk minggu UAS, libur semester, atau tanggal tertentu tanpa mengubah Jadwal Default.
        </p>
      </div>
    `
    : `
      <div class="space-y-2.5">
        ${overrides.map((ov) => {
          const rangeLabel = formatOverrideRangeLabel(ov.startDate, ov.endDate);
          let slotsHtml = '';
          if (ov.mode === 'per-day') {
            const dates = enumerateIsoDatesInRange(ov.startDate, ov.endDate, 31);
            const busyDates = dates.filter((dIso) => (ov.dailySlots?.[dIso] || []).length > 0);
            const freeCount = Math.max(0, dates.length - busyDates.length);
            if (busyDates.length === 0) {
              slotsHtml = `<span class="inline-flex items-center px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-xs font-bold">Semua ${dates.length} hari Bebas / Available Seharian</span>`;
            } else {
              slotsHtml = busyDates.map((dIso) => {
                const dm = getDayMetaFromISO(dIso);
                const daySlots = ov.dailySlots[dIso] || [];
                const slotText = daySlots.map((s) => `${s.start}–${s.end}${s.label ? ` (${s.label})` : ''}`).join(', ');
                return `
                  <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-orange-500/15 border border-orange-500/40 text-orange-300 text-xs">
                    <strong class="text-white font-semibold">${escapeHtml(dm.weekday)}, ${escapeHtml(formatDateReadable(dIso))}:</strong>
                    <span class="font-mono">${escapeHtml(slotText)}</span>
                  </span>
                `;
              }).join('') + (freeCount > 0
                ? `<span class="inline-flex items-center px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-xs font-semibold">${freeCount} hari lainnya Bebas</span>`
                : '');
            }
          } else {
            slotsHtml = ov.slots.length === 0
              ? `<span class="inline-flex items-center px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-xs font-bold">Bebas / Available Seharian (0 slot sibuk)</span>`
              : ov.slots.map((s) => `
                  <span class="inline-flex items-center px-2.5 py-1 rounded-lg bg-orange-500/15 border border-orange-500/40 text-orange-300 text-xs font-mono font-semibold">
                    ${escapeHtml(s.start)}–${escapeHtml(s.end)}${s.label ? ` <span class="font-sans text-slate-300 ml-1">(${escapeHtml(s.label)})</span>` : ''}
                  </span>
                `).join('');
          }
          return `
            <div class="rounded-xl bg-canvas border border-line p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div class="min-w-0 space-y-2">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="inline-flex items-center px-2.5 py-0.5 rounded-lg bg-sky-500/15 border border-sky-500/40 text-sky-300 text-xs font-bold">
                    ${escapeHtml(rangeLabel)}
                  </span>
                  ${ov.mode === 'per-day' ? `<span class="inline-flex items-center px-2 py-0.5 rounded bg-brand/15 border border-brand/40 text-[11px] font-bold text-brand-soft">Per Hari</span>` : ''}
                  ${ov.note ? `<span class="inline-flex items-center px-2 py-0.5 rounded bg-elevated border border-line text-[11px] font-semibold text-slate-200">${escapeHtml(ov.note)}</span>` : ''}
                </div>
                <div class="flex flex-wrap items-center gap-1.5">
                  ${slotsHtml}
                </div>
              </div>
              ${canEdit ? `
                <div class="flex items-center gap-2 shrink-0">
                  <button type="button" data-action="pic-override-open" data-pic-id="${escapeHtml(picId)}" data-override-id="${escapeHtml(ov.id)}"
                    class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-slate-200 transition-colors">
                    Edit
                  </button>
                  <button type="button" data-action="pic-override-delete" data-pic-id="${escapeHtml(picId)}" data-override-id="${escapeHtml(ov.id)}"
                    class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-red-950/80 hover:border-red-700 hover:text-red-200 border border-line text-xs font-semibold text-slate-300 transition-colors">
                    Hapus
                  </button>
                </div>
              ` : ''}
            </div>
          `;
        }).join('')}
      </div>
    `;

  return `
    <div class="bg-surface border border-line rounded-2xl p-5 sm:p-6 space-y-4">
      <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl ${accentBg} border ${accentBorder} flex items-center justify-center shrink-0">
            <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
              <line x1="16" y1="2" x2="16" y2="6"></line>
              <line x1="8" y1="2" x2="8" y2="6"></line>
              <line x1="3" y1="10" x2="21" y2="10"></line>
              <path d="M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01"></path>
            </svg>
          </div>
          <div>
            <h2 class="text-lg font-extrabold text-white">Jadwal Khusus (Override Tanggal / Rentang Tanggal)</h2>
            <p class="text-xs sm:text-sm text-slate-400">Otomatis menggantikan Jadwal Default di <strong>Cek Jadwal PIC</strong> khusus pada tanggal yang ditentukan.</p>
          </div>
        </div>
        ${canEdit ? `
          <button type="button" data-action="pic-override-open" data-pic-id="${escapeHtml(picId)}"
            class="px-4 py-2 rounded-xl ${btnCls} text-xs sm:text-sm font-extrabold transition-colors shrink-0 shadow-sm">
            + Tambah Override
          </button>
        ` : ''}
      </div>
      ${itemsHtml}
    </div>
  `;
}

function openPicOverrideModal(picId, overrideId = null) {
  if (!canEditPicScheduleById(picId)) {
    showToast('Anda tidak memiliki izin mengatur override jadwal PIC ini.', 'warning');
    return;
  }
  const sched = state.picSchedules?.[picId] || (state.linkedPicId === picId ? state.memberSchedule : {}) || {};
  const existing = overrideId
    ? normalizeDateOverrides(sched.dateOverrides).find((ov) => ov.id === overrideId) || null
    : null;
  const defDate = state.jadwalDate || todayISO();

  const clonedDaily = {};
  if (existing?.dailySlots) {
    Object.entries(existing.dailySlots).forEach(([dKey, list]) => {
      clonedDaily[dKey] = list.map((s) => ({ ...s }));
    });
  }

  state.picOverrideDraft = {
    picId,
    overrideId: existing?.id || null,
    mode: existing?.mode || 'uniform',
    startDate: existing?.startDate || defDate,
    endDate: existing?.endDate || defDate,
    note: existing?.note || '',
    slots: existing ? existing.slots.map((s) => ({ ...s })) : [],
    dailySlots: clonedDaily
  };

  renderPicOverrideModal();
  openModal('modal-pic-schedule-override');
  setTimeout(() => {
    document.getElementById('pic-override-start-date')?.focus();
  }, 40);
}

function syncPicOverrideDraftFromDom() {
  const draft = state.picOverrideDraft;
  if (!draft) return;
  const startEl = document.getElementById('pic-override-start-date');
  const endEl = document.getElementById('pic-override-end-date');
  const noteEl = document.getElementById('pic-override-note');
  if (startEl) draft.startDate = startEl.value;
  if (endEl) draft.endDate = endEl.value;
  if (noteEl) draft.note = noteEl.value;
  if (!draft.dailySlots || typeof draft.dailySlots !== 'object') draft.dailySlots = {};

  document.querySelectorAll('[data-ov-slot-idx]').forEach((input) => {
    const idx = Number(input.dataset.ovSlotIdx);
    const field = input.dataset.ovSlotField;
    const dateKey = input.dataset.ovSlotDate || '';
    if (dateKey) {
      if (draft.dailySlots[dateKey] && draft.dailySlots[dateKey][idx] && field) {
        draft.dailySlots[dateKey][idx][field] = input.value;
      }
    } else if (draft.slots[idx] && field) {
      draft.slots[idx][field] = input.value;
    }
  });
}

function setPicOverrideMode(nextMode) {
  const draft = state.picOverrideDraft;
  if (!draft) return;
  syncPicOverrideDraftFromDom();
  const mode = nextMode === 'per-day' ? 'per-day' : 'uniform';
  if (mode === 'per-day' && countIsoDateSpanDays(draft.startDate, draft.endDate) > 31) {
    showToast('Mode Per Hari maksimal untuk rentang 31 hari. Perkecil rentang tanggal terlebih dahulu.', 'warning');
    return;
  }
  draft.mode = mode;
  renderPicOverrideModal();
}

function copyDefaultToPicOverrideDaily() {
  const draft = state.picOverrideDraft;
  if (!draft) return;
  syncPicOverrideDraftFromDom();
  const sched = state.picSchedules?.[draft.picId] || (state.linkedPicId === draft.picId ? state.memberSchedule : {}) || {};
  const dates = enumerateIsoDatesInRange(draft.startDate, draft.endDate, 31);
  if (dates.length === 0) return;
  if (!draft.dailySlots || typeof draft.dailySlots !== 'object') draft.dailySlots = {};
  dates.forEach((dIso) => {
    const dm = getDayMetaFromISO(dIso);
    const defSlots = dm.dayKey ? normalizeDaySlots(sched[dm.dayKey]) : [];
    draft.dailySlots[dIso] = defSlots.map((s) => ({ ...s }));
  });
  renderPicOverrideModal();
  showToast('Jadwal Default mingguan disalin ke tiap tanggal. Silakan sesuaikan per hari.', 'info');
}

function computeNextSuggestedSlot(list) {
  let nextStart = '08:00';
  let nextEnd = '11:00';
  if (Array.isArray(list) && list.length > 0) {
    const lastEndMin = timeToMinutes(list[list.length - 1].end);
    if (lastEndMin !== null && lastEndMin <= 20 * 60) {
      nextStart = minutesToHHMM(Math.min(21 * 60, lastEndMin + 60));
      nextEnd = minutesToHHMM(Math.min(23 * 60, lastEndMin + 180));
    } else {
      nextStart = '14:00';
      nextEnd = '16:00';
    }
  }
  return { start: nextStart, end: nextEnd, label: '' };
}

function addPicOverrideDraftSlot(dateKey = '') {
  const draft = state.picOverrideDraft;
  if (!draft) return;
  syncPicOverrideDraftFromDom();
  if (dateKey) {
    if (!draft.dailySlots || typeof draft.dailySlots !== 'object') draft.dailySlots = {};
    if (!Array.isArray(draft.dailySlots[dateKey])) draft.dailySlots[dateKey] = [];
    draft.dailySlots[dateKey].push(computeNextSuggestedSlot(draft.dailySlots[dateKey]));
  } else {
    draft.slots.push(computeNextSuggestedSlot(draft.slots));
  }
  renderPicOverrideModal();
}

function removePicOverrideDraftSlot(idx, dateKey = '') {
  const draft = state.picOverrideDraft;
  if (!draft || Number.isNaN(idx)) return;
  syncPicOverrideDraftFromDom();
  if (dateKey) {
    if (Array.isArray(draft.dailySlots?.[dateKey])) {
      draft.dailySlots[dateKey].splice(idx, 1);
    }
  } else {
    draft.slots.splice(idx, 1);
  }
  renderPicOverrideModal();
}

function clearPicOverrideDraftSlots(dateKey = '') {
  const draft = state.picOverrideDraft;
  if (!draft) return;
  syncPicOverrideDraftFromDom();
  if (dateKey) {
    if (!draft.dailySlots || typeof draft.dailySlots !== 'object') draft.dailySlots = {};
    draft.dailySlots[dateKey] = [];
  } else {
    draft.slots = [];
  }
  renderPicOverrideModal();
}

function renderPicOverrideSlotRowsHtml(slots, dateKey = '') {
  const dateAttr = dateKey ? ` data-ov-slot-date="${escapeHtml(dateKey)}"` : '';
  const clearDateAttr = dateKey ? ` data-date-key="${escapeHtml(dateKey)}"` : '';
  return slots.map((slot, idx) => `
    <div class="grid grid-cols-12 gap-2 items-center">
      <div class="col-span-5 sm:col-span-3">
        <input type="time" value="${escapeHtml(slot.start)}"${dateAttr} data-ov-slot-idx="${idx}" data-ov-slot-field="start"
          class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs font-mono text-white" />
      </div>
      <div class="col-span-1 text-center text-xs text-slate-500 font-bold">&ndash;</div>
      <div class="col-span-5 sm:col-span-3">
        <input type="time" value="${escapeHtml(slot.end)}"${dateAttr} data-ov-slot-idx="${idx}" data-ov-slot-field="end"
          class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs font-mono text-white" />
      </div>
      <div class="col-span-10 sm:col-span-4">
        <input type="text" value="${escapeHtml(slot.label || '')}" placeholder="Keterangan (mis: UAS)"${dateAttr} data-ov-slot-idx="${idx}" data-ov-slot-field="label"
          class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line focus:border-brand focus:outline-none text-xs text-white placeholder-slate-500" />
      </div>
      <div class="col-span-2 sm:col-span-1 flex justify-end">
        <button type="button" data-action="pic-override-remove-slot" data-idx="${idx}"${clearDateAttr}
          class="p-1.5 rounded-lg bg-elevated hover:bg-red-950/80 hover:text-red-200 text-slate-400 border border-line transition-colors" title="Hapus Slot">
          <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>
      </div>
    </div>
  `).join('');
}

function renderPicOverrideModal() {
  const mount = document.getElementById('pic-override-modal-mount');
  const draft = state.picOverrideDraft;
  if (!mount || !draft) return;

  const isEdit = Boolean(draft.overrideId);
  const picName = state.pics?.[draft.picId]?.name || (state.linkedPicId === draft.picId ? state.memberPic?.name : '') || draft.picId;
  const isPerDay = draft.mode === 'per-day';
  const spanDays = countIsoDateSpanDays(draft.startDate, draft.endDate);
  const slots = draft.slots || [];
  const rangeDates = isPerDay ? enumerateIsoDatesInRange(draft.startDate, draft.endDate, 31) : [];

  const scheduleEditorHtml = isPerDay
    ? `
      <div class="p-4 rounded-xl bg-canvas border border-line space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div class="text-xs font-bold uppercase tracking-wider text-slate-200">Jadwal Per Hari (${rangeDates.length} Hari)</div>
            <div class="text-[11px] text-slate-400">Atur slot sibuk masing-masing tanggal. Tanggal tanpa slot otomatis berstatus Bebas Seharian.</div>
          </div>
          <button type="button" data-action="pic-override-copy-default"
            class="px-2.5 py-1 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-brand-soft text-[11px] font-bold transition-colors">
            Salin dari Jadwal Default
          </button>
        </div>

        ${spanDays > 31 ? `
          <div class="p-3 rounded-lg bg-red-950/80 border border-red-700 text-xs text-red-200">
            Rentang tanggal saat ini ${spanDays} hari. Mode Per Hari maksimal 31 hari agar mudah dikelola.
          </div>
        ` : `
          <div class="space-y-2.5">
            ${rangeDates.map((dIso) => {
              const dm = getDayMetaFromISO(dIso);
              const dSlots = draft.dailySlots?.[dIso] || [];
              return `
                <div class="p-3 rounded-xl bg-surface border border-line space-y-2">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex items-center gap-2">
                      <span class="text-xs font-extrabold text-white">${escapeHtml(dm.weekday)}, ${escapeHtml(formatDateReadable(dIso))}</span>
                      <span class="font-mono text-[10px] px-1.5 py-0.5 rounded ${dSlots.length > 0 ? 'bg-orange-500/15 text-orange-300 border border-orange-500/40' : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/40'}">
                        ${dSlots.length > 0 ? `${dSlots.length} slot` : 'Bebas'}
                      </span>
                    </div>
                    <div class="flex items-center gap-1.5">
                      ${dSlots.length > 0 ? `
                        <button type="button" data-action="pic-override-clear-slots" data-date-key="${escapeHtml(dIso)}"
                          class="px-2 py-0.5 rounded-lg bg-emerald-500/15 hover:bg-elevated border border-emerald-500/40 text-emerald-300 text-[10px] font-bold transition-colors">
                          Set Bebas
                        </button>
                      ` : ''}
                      <button type="button" data-action="pic-override-add-slot" data-date-key="${escapeHtml(dIso)}"
                        class="px-2.5 py-1 rounded-lg bg-elevated hover:bg-brand hover:text-slate-950 border border-line-strong text-brand-soft text-[11px] font-bold transition-colors">
                        + Slot
                      </button>
                    </div>
                  </div>
                  ${dSlots.length === 0
                    ? `<div class="text-[11px] text-slate-500 italic">Bebas seharian (tidak ada kegiatan pada tanggal ini).</div>`
                    : `<div class="space-y-2">${renderPicOverrideSlotRowsHtml(dSlots, dIso)}</div>`
                  }
                </div>
              `;
            }).join('')}
          </div>
        `}
      </div>
    `
    : `
      <div class="p-4 rounded-xl bg-canvas border border-line space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div class="text-xs font-bold uppercase tracking-wider text-slate-200">Slot Jam Sibuk (Berlaku Setiap Hari di Rentang Ini)</div>
            <div class="text-[11px] text-slate-400">Kosongkan slot (0 slot) bila PIC tersedia penuh seharian pada rentang tanggal ini.</div>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            ${slots.length > 0 ? `
              <button type="button" data-action="pic-override-clear-slots"
                class="px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-elevated border border-emerald-500/40 text-emerald-300 text-[11px] font-bold transition-colors">
                Set Bebas Seharian
              </button>
            ` : ''}
            <button type="button" data-action="pic-override-add-slot"
              class="px-2.5 py-1 rounded-lg bg-elevated hover:bg-brand hover:text-slate-950 border border-line-strong text-brand-soft text-[11px] font-bold transition-colors">
              + Tambah Slot Sibuk
            </button>
          </div>
        </div>

        ${slots.length === 0 ? `
          <div class="p-3 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-xs text-emerald-300 font-semibold text-center">
            Bebas Seharian (0 slot sibuk) — PIC akan berstatus Available Penuh di Cek Jadwal PIC pada rentang tanggal ini.
          </div>
        ` : `
          <div class="space-y-2">
            ${renderPicOverrideSlotRowsHtml(slots, '')}
          </div>
        `}
      </div>
    `;

  mount.innerHTML = `
    <div class="px-6 py-4 border-b border-line flex items-center justify-between gap-3 shrink-0">
      <div>
        <h3 class="text-base font-bold text-white">${isEdit ? 'Edit Override Jadwal Tanggal' : 'Tambah Override Jadwal Tanggal'}</h3>
        <p class="text-xs text-slate-400 mt-0.5">PIC: <strong class="text-slate-200">${escapeHtml(picName)}</strong> &bull; Tidak mengubah Jadwal Default mingguan.</p>
      </div>
      <button type="button" data-close-modal="modal-pic-schedule-override" class="text-slate-400 hover:text-white text-2xl leading-none px-1">&times;</button>
    </div>

    <form id="form-pic-schedule-override" class="flex-1 overflow-y-auto p-6 space-y-5">
      <div id="pic-override-error" class="d-none p-3 rounded-lg bg-red-950/80 border border-red-700 text-xs font-medium text-red-200"></div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label for="pic-override-start-date" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Tanggal Mulai *</label>
          <input id="pic-override-start-date" type="date" required value="${escapeHtml(draft.startDate)}"
            class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm font-mono text-white" />
        </div>
        <div>
          <label for="pic-override-end-date" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Tanggal Selesai *</label>
          <input id="pic-override-end-date" type="date" required value="${escapeHtml(draft.endDate)}"
            class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm font-mono text-white" />
        </div>
      </div>
      <p class="text-[11px] text-slate-400 -mt-3">Isi tanggal yang sama untuk 1 hari, atau rentang tanggal (mis: 7 Des – 13 Des).</p>

      <!-- Mode Toggle -->
      <div class="space-y-1.5">
        <div class="text-xs font-semibold uppercase tracking-wider text-slate-300">Pola Jadwal pada Rentang Tanggal</div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <button type="button" data-action="pic-override-set-mode" data-mode="uniform"
            class="px-3.5 py-2.5 rounded-xl border text-left transition-colors ${
              !isPerDay
                ? 'bg-brand/15 border-brand/40 text-white'
                : 'bg-canvas border-line text-slate-300 hover:border-line-strong'
            }">
            <div class="text-xs font-extrabold ${!isPerDay ? 'text-brand-soft' : 'text-white'}">Sama untuk Semua Hari</div>
            <div class="text-[11px] text-slate-400 mt-0.5">Cocok untuk libur penuh atau jam kegiatan yang sama tiap hari.</div>
          </button>
          <button type="button" data-action="pic-override-set-mode" data-mode="per-day"
            class="px-3.5 py-2.5 rounded-xl border text-left transition-colors ${
              isPerDay
                ? 'bg-brand/15 border-brand/40 text-white'
                : 'bg-canvas border-line text-slate-300 hover:border-line-strong'
            }">
            <div class="text-xs font-extrabold ${isPerDay ? 'text-brand-soft' : 'text-white'}">Berbeda Tiap Hari (Per Tanggal)</div>
            <div class="text-[11px] text-slate-400 mt-0.5">Cocok untuk jadwal seminggu yang kegiatannya beda tiap hari.</div>
          </button>
        </div>
      </div>

      <div>
        <label for="pic-override-note" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Keterangan Override <span class="text-[11px] font-normal normal-case text-slate-500">(Opsional)</span></label>
        <input id="pic-override-note" type="text" maxlength="160" value="${escapeHtml(draft.note || '')}"
          placeholder="Contoh: Minggu UAS, Jadwal Event Khusus, Libur Semester"
          class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm text-white placeholder-slate-500" />
      </div>

      ${scheduleEditorHtml}
    </form>

    <div class="px-6 py-4 border-t border-line bg-elevated/40 flex items-center justify-end gap-2.5 shrink-0">
      <button type="button" data-close-modal="modal-pic-schedule-override" class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 text-sm font-semibold text-slate-200 transition-colors">
        Batal
      </button>
      <button id="btn-save-pic-override" type="button" data-action="pic-override-save" class="px-5 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-sm font-extrabold transition-colors">
        ${isEdit ? 'Simpan Perubahan' : 'Simpan Override'}
      </button>
    </div>
  `;

  document.getElementById('form-pic-schedule-override')?.addEventListener('submit', (e) => {
    e.preventDefault();
    savePicOverrideForm();
  });
  const startDateEl = document.getElementById('pic-override-start-date');
  const endDateEl = document.getElementById('pic-override-end-date');
  if (startDateEl && endDateEl) {
    startDateEl.addEventListener('change', () => {
      if (startDateEl.value && (!endDateEl.value || endDateEl.value < startDateEl.value)) {
        endDateEl.value = startDateEl.value;
      }
      syncPicOverrideDraftFromDom();
      if (state.picOverrideDraft?.mode === 'per-day') renderPicOverrideModal();
    });
    endDateEl.addEventListener('change', () => {
      syncPicOverrideDraftFromDom();
      if (state.picOverrideDraft?.mode === 'per-day') renderPicOverrideModal();
    });
  }
}

async function savePicOverrideForm() {
  const draft = state.picOverrideDraft;
  if (!draft || !canEditPicScheduleById(draft.picId)) {
    showToast('Anda tidak memiliki izin menyimpan override jadwal PIC ini.', 'warning');
    return;
  }
  syncPicOverrideDraftFromDom();

  const errEl = document.getElementById('pic-override-error');
  const saveBtn = document.getElementById('btn-save-pic-override');
  const showErr = (msg) => {
    if (errEl) {
      errEl.textContent = msg;
      errEl.classList.remove('d-none');
    }
  };
  if (errEl) errEl.classList.add('d-none');

  const isoRe = /^\d{4}-\d{2}-\d{2}$/;
  const startDate = String(draft.startDate || '').trim();
  const endDate = String(draft.endDate || startDate).trim();
  const mode = draft.mode === 'per-day' ? 'per-day' : 'uniform';
  if (!isoRe.test(startDate) || !isoRe.test(endDate)) {
    showErr('Format Tanggal Mulai dan Tanggal Selesai tidak valid.');
    return;
  }
  if (endDate < startDate) {
    showErr('Tanggal Selesai harus sama dengan atau setelah Tanggal Mulai.');
    return;
  }
  const spanDays = countIsoDateSpanDays(startDate, endDate);
  if (mode === 'per-day' && spanDays > 31) {
    showErr('Mode Per Hari maksimal untuk rentang 31 hari.');
    return;
  }
  if (spanDays > 366) {
    showErr('Rentang tanggal override maksimal 366 hari.');
    return;
  }

  const validateAndCleanList = (rawList, contextLabel) => {
    const out = [];
    for (const slot of (rawList || [])) {
      const sm = timeToMinutes(slot.start);
      const em = timeToMinutes(slot.end);
      if (sm === null || em === null || em <= sm) {
        showErr(`Slot waktu ${contextLabel} tidak valid (${slot.start || '--:--'} – ${slot.end || '--:--'}). Pastikan Jam Selesai lebih besar dari Jam Mulai.`);
        return null;
      }
      out.push({
        start: minutesToHHMM(sm),
        end: minutesToHHMM(em),
        label: clampText(slot.label, 120)
      });
    }
    out.sort((a, b) => timeToMinutes(a.start) - timeToMinutes(b.start));
    return out;
  };

  const picId = draft.picId;
  const overrideId = draft.overrideId || push(ref(db, `picSchedules/${picId}/dateOverrides`)).key;
  const payload = {
    id: overrideId,
    mode,
    startDate,
    endDate,
    note: clampText(draft.note, 160),
    updatedAt: Date.now(),
    updatedBy: getActorLabel()
  };

  if (mode === 'per-day') {
    const rangeDates = enumerateIsoDatesInRange(startDate, endDate, 31);
    const cleanDaily = {};
    for (const dIso of rangeDates) {
      const rawDaySlots = draft.dailySlots?.[dIso] || [];
      if (rawDaySlots.length === 0) continue;
      const cleaned = validateAndCleanList(rawDaySlots, formatDateReadable(dIso));
      if (cleaned === null) return;
      if (cleaned.length > 0) cleanDaily[dIso] = cleaned;
    }
    if (Object.keys(cleanDaily).length > 0) {
      payload.dailySlots = cleanDaily;
    }
  } else {
    const cleanSlots = validateAndCleanList(draft.slots || [], '');
    if (cleanSlots === null) return;
    if (cleanSlots.length > 0) {
      payload.slots = cleanSlots;
    }
  }

  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Menyimpan...';
  }
  try {
    await update(ref(db), {
      [`picSchedules/${picId}/dateOverrides/${overrideId}`]: payload
    });
    if (state.picSchedules && typeof state.picSchedules === 'object') {
      if (!state.picSchedules[picId] || typeof state.picSchedules[picId] !== 'object') {
        state.picSchedules[picId] = {};
      }
      if (!state.picSchedules[picId].dateOverrides || typeof state.picSchedules[picId].dateOverrides !== 'object') {
        state.picSchedules[picId].dateOverrides = {};
      }
      state.picSchedules[picId].dateOverrides[overrideId] = payload;
    }
    if (state.linkedPicId === picId) {
      if (!state.memberSchedule || typeof state.memberSchedule !== 'object') state.memberSchedule = {};
      if (!state.memberSchedule.dateOverrides || typeof state.memberSchedule.dateOverrides !== 'object') {
        state.memberSchedule.dateOverrides = {};
      }
      state.memberSchedule.dateOverrides[overrideId] = payload;
    }

    const picName = state.pics?.[picId]?.name || picId;
    logAccountActivity({
      action: draft.overrideId ? 'pic_override_edit' : 'pic_override_add',
      category: 'pic',
      detail: `${draft.overrideId ? 'Memperbarui' : 'Menambah'} override jadwal ${picName} (${formatOverrideRangeLabel(startDate, endDate)})`,
      target: picId
    });
    state.picOverrideDraft = null;
    closeModal('modal-pic-schedule-override');
    showToast(`Override jadwal (${formatOverrideRangeLabel(startDate, endDate)}) tersimpan & auto-sync ke Cek Jadwal PIC.`, 'success');
    renderAll();
  } catch (err) {
    handleWriteError(err, 'Gagal menyimpan override jadwal PIC.');
  } finally {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = draft.overrideId ? 'Simpan Perubahan' : 'Simpan Override';
    }
  }
}

function confirmDeletePicOverride(picId, overrideId) {
  if (!canEditPicScheduleById(picId)) {
    showToast('Anda tidak memiliki izin menghapus override jadwal PIC ini.', 'warning');
    return;
  }
  if (!picId || !overrideId) return;
  const sched = state.picSchedules?.[picId] || (state.linkedPicId === picId ? state.memberSchedule : {}) || {};
  const targetOv = normalizeDateOverrides(sched.dateOverrides).find((ov) => ov.id === overrideId);
  const label = targetOv ? formatOverrideRangeLabel(targetOv.startDate, targetOv.endDate) : overrideId;

  openConfirm({
    title: 'Hapus Override Jadwal?',
    message: `Override untuk tanggal "${label}" akan dihapus. Tanggal tersebut akan kembali mengikuti Jadwal Default Mingguan.`,
    okText: 'Ya, Hapus Override',
    cancelText: 'Batal',
    danger: true,
    onConfirm: async () => {
      try {
        await update(ref(db), {
          [`picSchedules/${picId}/dateOverrides/${overrideId}`]: null
        });
        if (state.picSchedules?.[picId]?.dateOverrides) {
          delete state.picSchedules[picId].dateOverrides[overrideId];
        }
        if (state.linkedPicId === picId && state.memberSchedule?.dateOverrides) {
          delete state.memberSchedule.dateOverrides[overrideId];
        }
        const picName = state.pics?.[picId]?.name || picId;
        logAccountActivity({
          action: 'pic_override_delete',
          category: 'pic',
          detail: `Menghapus override jadwal ${picName} (${label})`,
          target: picId
        });
        showToast('Override jadwal dihapus. Tanggal terkait kembali mengikuti Jadwal Default.', 'success');
        renderAll();
      } catch (err) {
        handleWriteError(err, 'Gagal menghapus override jadwal PIC.');
      }
    }
  });
}

// ==================== UBAH PASSWORD (MEMBER / PIC / CA-BPH) ====================
function openChangePasswordModal() {
  if (!state.user || !canAccessSelfPortal()) return;
  const oldEl = document.getElementById('chgpass-old');
  const newEl = document.getElementById('chgpass-new');
  const confEl = document.getElementById('chgpass-confirm');
  const errEl = document.getElementById('chgpass-error');
  if (oldEl) oldEl.value = '';
  if (newEl) newEl.value = '';
  if (confEl) confEl.value = '';
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('d-none');
  }
  openModal('modal-change-password');
  setTimeout(() => oldEl?.focus(), 40);
}

async function submitChangePasswordForm(e) {
  if (e && typeof e.preventDefault === 'function') e.preventDefault();
  const user = auth.currentUser || state.user;
  if (!user || !user.email) {
    showToast('Sesi login tidak ditemukan. Silakan login kembali.', 'error');
    return;
  }

  const oldEl = document.getElementById('chgpass-old');
  const newEl = document.getElementById('chgpass-new');
  const confEl = document.getElementById('chgpass-confirm');
  const errEl = document.getElementById('chgpass-error');
  const submitBtn = document.getElementById('btn-submit-change-password');

  const oldPassword = oldEl?.value || '';
  const newPassword = newEl?.value || '';
  const confirmPassword = confEl?.value || '';

  const showErr = (msg) => {
    if (errEl) {
      errEl.textContent = msg;
      errEl.classList.remove('d-none');
    }
  };
  if (errEl) errEl.classList.add('d-none');

  if (!oldPassword) {
    showErr('Password lama wajib diisi.');
    oldEl?.focus();
    return;
  }
  if (newPassword.length < 6) {
    showErr('Password baru minimal harus 6 karakter.');
    newEl?.focus();
    return;
  }
  if (newPassword !== confirmPassword) {
    showErr('Konfirmasi password baru tidak sama dengan password baru.');
    confEl?.focus();
    return;
  }
  if (newPassword === oldPassword) {
    showErr('Password baru harus berbeda dari password lama.');
    newEl?.focus();
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Menyimpan...';
  }

  try {
    const credential = EmailAuthProvider.credential(user.email, oldPassword);
    await reauthenticateWithCredential(user, credential);
    await updatePassword(user, newPassword);

    logAccountActivity({
      action: 'password_change',
      category: 'auth',
      detail: 'Pengguna berhasil mengubah password akunnya melalui halaman Profil Saya'
    });

    if (oldEl) oldEl.value = '';
    if (newEl) newEl.value = '';
    if (confEl) confEl.value = '';
    closeModal('modal-change-password');
    showToast('Password berhasil diperbarui.', 'success');
  } catch (err) {
    let msg = 'Gagal mengubah password. Silakan coba lagi.';
    if (err?.code === 'auth/wrong-password' || err?.code === 'auth/invalid-credential') {
      msg = 'Password lama tidak sesuai. Periksa kembali password Anda saat ini.';
    } else if (err?.code === 'auth/weak-password') {
      msg = 'Password baru terlalu lemah (minimal 6 karakter).';
    } else if (err?.code === 'auth/too-many-requests') {
      msg = 'Terlalu banyak percobaan. Silakan tunggu beberapa saat lalu coba lagi.';
    } else if (err?.code === 'auth/requires-recent-login') {
      msg = 'Sesi login terlalu lama. Silakan logout dan login kembali sebelum mengubah password.';
    } else if (err?.code === 'auth/network-request-failed') {
      msg = 'Koneksi internet bermasalah. Coba lagi.';
    }
    showErr(msg);
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Simpan Password';
    }
  }
}

export {
  PIC_DAYS,
  addMemberScheduleSlot,
  addPicOverrideDraftSlot,
  cancelMemberProfileEdit,
  clearPicOverrideDraftSlots,
  confirmDeletePic,
  confirmDeletePicOverride,
  copyDefaultToPicOverrideDaily,
  ensurePicListProfilesLoaded,
  fetchAllAccountEmailToUidMap,
  getDayMetaFromISO,
  getPicMajorFullName,
  loadPicPhotoOnDemand,
  loadPicProfileOnDemand,
  minutesToHHMM,
  normalizePicPhoneForStorage,
  openChangePasswordModal,
  openPicFormModal,
  openPicOverrideModal,
  removeMemberProfilePhoto,
  removeMemberScheduleSlot,
  removePicOverrideDraftSlot,
  renderJadwalPicView,
  renderMemberPortalView,
  renderPicDataView,
  renderPicDetailView,
  renderPicFormModal,
  renderPicMajorFilterUI,
  resolvePicMajorCode,
  resolveUidByStudentEmail,
  saveMemberSelfProfile,
  savePicForm,
  savePicOverrideForm,
  setPicOverrideMode,
  startMemberProfileEdit,
  submitChangePasswordForm,
  subscribeAdminPics,
  subscribeMemberPicData,
  syncPicDraftFromDom,
  timeToMinutes,
  unsubscribeAdminPics,
  unsubscribeMemberPicData
};
