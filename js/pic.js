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
  canAccessMemberReguler,
  canAccessSelfPortal,
  canManageReguler,
  canViewRegulerRecap,
  detectLatestGenTag,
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
  normalizeGenTag,
  normalizeGensList,
  renderGenBadgesHtml,
  renderRoleBadgeHtml,
  resolveDefaultBankAccountName,
  resolveRegulerActiveGen
} from './permissions.js';
import {
  state
} from './state.js';
import {
  icon,
  renderDaySummaryPills,
  renderGenCheckboxGroup,
  renderProfileInfoColumns,
  renderWeeklyScheduleEditorDays,
  validateAndCleanWeeklySchedule
} from './ui-kit.js';
import {
  clampText,
  closeModal,
  escapeHtml,
  formatDateReadable,
  formatDateTimeReadable,
  formatDurationId,
  getSafePhotoDataUrl,
  handleWriteError,
  minutesToHHMM,
  openConfirm,
  openModal,
  pad2,
  requirePermission,
  sanitizePhotoDataUrlForWrite,
  showToast,
  timeToMinutes,
  todayISO,
  unsubscribeKey
} from './utils.js';

// Admin-Only PIC Subscriptions (/pics + /picSchedules ONLY — /picProfiles loaded lazily on Daftar/Detail PIC, never on #jadwal)
function unsubscribeAdminPics() {
  unsubscribeKey('picsUnsub');
  unsubscribeKey('picSchedulesUnsub');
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
            import('./member-portal.js')
              .then((m) => m.subscribeMemberPicData(matchedEntry[0]))
              .catch(() => {});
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
  const limit = maxDays == null ? Infinity : maxDays;
  const dates = [];
  for (let ms = startMs, count = 0; ms <= endMs && count < limit; ms += 86400000, count += 1) {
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
    <div id="jadwal-mini-calendar" class="fixed z-[65] w-72 bg-surface border border-line-strong rounded-2xl shadow-2xl p-3.5 space-y-3">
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

let jadwalCalRepositionCleanup = null;

function syncJadwalMiniCalendarPortal() {
  if (jadwalCalRepositionCleanup) {
    jadwalCalRepositionCleanup();
    jadwalCalRepositionCleanup = null;
  }
  const existing = document.getElementById('jadwal-mini-calendar');
  if (existing) existing.remove();

  if (!state.jadwalCalendarOpen || !state.isAdmin || state.view !== 'jadwal') return;
  const triggerBtn = document.getElementById('btn-jadwal-calendar');
  if (!triggerBtn) return;

  document.body.insertAdjacentHTML('beforeend', renderMiniCalendarHtml());
  const calEl = document.getElementById('jadwal-mini-calendar');
  if (!calEl) return;

  const positionCalendar = () => {
    if (!calEl.isConnected || !triggerBtn.isConnected) {
      if (jadwalCalRepositionCleanup) {
        jadwalCalRepositionCleanup();
        jadwalCalRepositionCleanup = null;
      }
      return;
    }
    const rect = triggerBtn.getBoundingClientRect();
    const calWidth = calEl.offsetWidth || 288;
    const calHeight = calEl.offsetHeight || 320;
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - calWidth - 12));
    let top = rect.bottom + 8;
    if (top + calHeight > window.innerHeight - 12 && rect.top - calHeight - 8 > 64) {
      top = rect.top - calHeight - 8;
    }
    calEl.style.left = `${Math.round(left)}px`;
    calEl.style.top = `${Math.round(top)}px`;
  };

  positionCalendar();
  window.addEventListener('scroll', positionCalendar, { passive: true, capture: true });
  window.addEventListener('resize', positionCalendar, { passive: true });
  jadwalCalRepositionCleanup = () => {
    window.removeEventListener('scroll', positionCalendar, { capture: true });
    window.removeEventListener('resize', positionCalendar);
  };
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
    syncJadwalMiniCalendarPortal();
    unmountProtectedView('view-jadwal');
    return;
  }

  const activeId = document.activeElement?.id;
  if (!forceRender && (activeId === 'jadwal-input-start' || activeId === 'jadwal-input-end' || activeId === 'reguler-matrix-search')) {
    return;
  }

  container.classList.remove('d-none');
  ensureRegulerSubscribed();
  const regCfg = regulerState.config || {};
  const hasRegulerRange = Boolean(regCfg.startDate && regCfg.endDate && regCfg.endDate >= regCfg.startDate);
  const activeJadwalMode = hasRegulerRange && regulerState.jadwalSubMode !== 'kuliah' ? 'reguler' : 'kuliah';

  const modeSwitchHtml = hasRegulerRange ? `
    <div class="flex flex-wrap items-center gap-2 mb-4">
      <button type="button" data-action="reguler-jadwal-mode" data-mode="reguler"
        class="px-4 py-2 rounded-xl border text-xs sm:text-sm font-bold transition-colors ${
          activeJadwalMode === 'reguler'
            ? 'bg-emerald-500/15 border-emerald-500/45 text-emerald-300'
            : 'bg-surface border-line text-slate-300 hover:text-white hover:bg-elevated'
        }">
        Reguler
      </button>
      <button type="button" data-action="reguler-jadwal-mode" data-mode="kuliah"
        class="px-4 py-2 rounded-xl border text-xs sm:text-sm font-bold transition-colors ${
          activeJadwalMode === 'kuliah'
            ? 'bg-brand/15 border-brand/45 text-brand-soft'
            : 'bg-surface border-line text-slate-300 hover:text-white hover:bg-elevated'
        }">
        Jadwal Kuliah
      </button>
    </div>
  ` : '';

  if (activeJadwalMode === 'reguler') {
    container.innerHTML = `
      <div class="jtb-header">
        <h1 class="jtb-title">Cek Jadwal PIC</h1>
        <p class="jtb-subtitle">Pantau ketersediaan PIC pada periode Reguler aktif atau beralih ke Jadwal Kuliah.</p>
      </div>
      ${modeSwitchHtml}
      ${renderJadwalRegulerSubViewHtml()}
    `;
    bindJadwalRegulerMatrixControls(container);
    return;
  }

  const dayMeta = getDayMetaFromISO(state.jadwalDate);
  const allPics = getPicListSorted('', 'az');
  const availableGens = getAvailableGenOptions({ pics: state.pics, accounts: state.managedAccounts });
  const activeGenFilter = state.jadwalGenFilter || 'Gen 14';
  if (!state.jadwalGenFilter) {
    state.jadwalGenFilter = activeGenFilter;
  }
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

    ${modeSwitchHtml}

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
      state.jadwalGenFilter = jadwalGenSelect.value || 'Gen 14';
      renderJadwalPicView(true);
    });
  }
  syncJadwalMiniCalendarPortal();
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
        <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div class="relative w-full lg:max-w-md">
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

              <div id="pic-major-filter-menu" class="d-none absolute left-0 lg:left-auto lg:right-0 mt-2 w-60 max-w-[calc(100vw-2rem)] rounded-2xl bg-surface border border-line-strong shadow-2xl z-30 overflow-hidden"></div>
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
                <option value="gen-desc" ${state.picSort === 'gen-desc' ? 'selected' : ''}>Urutkan: Gen Terbaru</option>
                <option value="gen-asc" ${state.picSort === 'gen-asc' ? 'selected' : ''}>Urutkan: Gen Terlama</option>
                <option value="az" ${state.picSort === 'az' ? 'selected' : ''}>Urutkan: A – Z</option>
                <option value="za" ${state.picSort === 'za' ? 'selected' : ''}>Urutkan: Z – A</option>
                <option value="newest" ${state.picSort === 'newest' ? 'selected' : ''}>Urutkan: Terbaru</option>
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

      <div id="pic-data-footer" class="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400"></div>
    `;

    const footerEl = document.getElementById('pic-data-footer');
    if (footerEl) {
      footerEl.addEventListener('click', (e) => {
        const btn = e.target?.closest?.('[data-action="pic-data-load-more"]');
        if (!btn) return;
        const loadAll = btn.dataset.all === '1';
        state.picVisibleLimit = loadAll
          ? Math.max(40, Object.keys(state.pics || {}).length)
          : (Number(state.picVisibleLimit) || 40) + 40;
        renderPicDataView();
      });
    }

    const searchEl = document.getElementById('pic-data-search');
    if (searchEl) {
      searchEl.addEventListener('input', (e) => {
        state.picSearch = e.target.value;
        state.picVisibleLimit = 40;
        renderPicDataView();
      });
    }
    const genFilterEl = document.getElementById('pic-data-gen-filter');
    if (genFilterEl) {
      genFilterEl.addEventListener('change', (e) => {
        state.picGenFilter = e.target.value || 'all';
        state.picVisibleLimit = 40;
        renderPicDataView();
      });
    }
    const sortEl = document.getElementById('pic-data-sort');
    if (sortEl) {
      sortEl.addEventListener('change', (e) => {
        state.picSort = e.target.value;
        state.picVisibleLimit = 40;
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
  const visibleLimit = Math.max(40, Number(state.picVisibleLimit) || 40);
  const visibleItems = filtered.slice(0, visibleLimit);
  rowsEl.innerHTML = visibleItems.map((pic) => {
    const cachedProf = state.picProfilesCache[pic.id];
    const photoUrl = getSafePhotoDataUrl(cachedProf?.photoDataUrl);
    const pendingAttr = !cachedProf ? ` data-pic-avatar-pending="1"` : '';
    const avatarHtml = `<div data-pic-avatar-id="${escapeHtml(pic.id)}" data-pic-avatar-name="${escapeHtml(pic.name)}"${pendingAttr} class="shrink-0">${renderPicAvatarInnerHtml(photoUrl, pic.name)}</div>`;
    const majorSubtitle = pic.majorName
      ? `<div class="text-xs text-slate-400 truncate">${escapeHtml(pic.majorName)}</div>`
      : `<div class="text-xs text-slate-500 italic">Jurusan belum diatur</div>`;
    return `
    <button type="button" data-action="open-pic-detail" data-pic-id="${escapeHtml(pic.id)}" class="w-full text-left group px-5 py-3.5 hover:bg-elevated/55 flex items-center justify-between gap-4 cursor-pointer transition-colors">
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

      <span aria-hidden="true" class="w-9 h-9 rounded-lg bg-brand/10 group-hover:bg-brand/20 border border-brand/25 text-brand flex items-center justify-center shrink-0 transition-colors" title="Lihat Detail &amp; Edit PIC">
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="9 18 15 12 9 6"></polyline>
        </svg>
      </span>
    </button>
  `;
  }).join('');

  observeVisiblePicAvatars(rowsEl);

  if (footerEl) {
    const remaining = filtered.length - visibleItems.length;
    if (remaining > 0) {
      footerEl.innerHTML = `
        <span>Menampilkan 1–${visibleItems.length} dari ${filtered.length} PIC${filtered.length !== totalAll ? ` (total ${totalAll})` : ''}</span>
        <div class="flex items-center gap-2">
          <button type="button" data-action="pic-data-load-more"
            class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-xs font-bold text-slate-200 transition-colors">
            Tampilkan +${Math.min(40, remaining)} (${remaining} tersisa)
          </button>
          <button type="button" data-action="pic-data-load-more" data-all="1"
            class="px-3 py-1.5 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/40 text-xs font-bold text-brand-soft transition-colors">
            Lihat Semua (${filtered.length})
          </button>
        </div>
      `;
    } else {
      footerEl.textContent = `Menampilkan 1–${visibleItems.length} dari ${filtered.length} PIC${filtered.length !== totalAll ? ` (total ${totalAll})` : ''}`;
    }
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
  const bankHolder = resolveDefaultBankAccountName(pic, profile);
  const bankAccDisplay = profile.bankAccount
    ? `${profile.bankAccount}${bankHolder ? ` A/N ${bankHolder}` : ''}`
    : (bankHolder ? `A/N ${bankHolder}` : '-');
  const normalizedPhone = normalizePicPhoneForStorage(profile.phone || '');
  const phoneDisplay = normalizedPhone || '-';
  const personalEmailDisplay = profile.personalEmail ? profile.personalEmail : '-';
  const studentEmailDisplay = profile.studentEmail ? profile.studentEmail : '-';

  const daySummaryPills = renderDaySummaryPills(PIC_DAYS, schedule, normalizeDaySlots, 'admin');
  const safePhoto = getSafePhotoDataUrl(profile.photoDataUrl);
  const profileColsHtml = renderProfileInfoColumns({
    pic,
    profile,
    majorMeta,
    majorDisplay,
    phoneDisplay,
    personalEmailDisplay,
    studentEmailDisplay,
    bankLabel,
    bankAccDisplay,
    canViewSensitive: canViewSensitiveProfile,
    theme: 'brand'
  });

  container.innerHTML = `
    <!-- Back Bar -->
    <div>
      <button type="button" data-action="nav-pic-data" class="inline-flex items-center gap-2 text-xs sm:text-sm font-semibold text-slate-400 hover:text-white transition-colors">
        ${icon('back', 'w-4 h-4', { strokeWidth: '2.2' })}
        <span>Kembali ke Daftar PIC</span>
      </button>
    </div>

    <!-- Dashboard Title -->
    <div class="flex items-center gap-3.5">
      <div class="w-12 h-12 rounded-2xl bg-brand/12 border border-brand/30 text-brand flex items-center justify-center shrink-0">
        ${icon('users', 'w-6 h-6', { strokeWidth: '1.9' })}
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
          ${safePhoto
            ? `<img src="${escapeHtml(safePhoto)}" alt="Foto ${escapeHtml(pic.name)}" class="w-full h-full object-cover" loading="lazy" decoding="async" />`
            : icon('avatar', 'w-11 h-11')
          }
        </div>
        ${profileColsHtml}
      </div>

      ${canWritePic ? `
        <!-- Actions -->
        <div class="flex flex-wrap items-center gap-2.5 shrink-0">
          <button type="button" data-action="open-edit-pic" data-pic-id="${escapeHtml(picId)}" class="px-5 py-2.5 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-sm font-extrabold transition-colors flex items-center gap-2 shadow-sm">
            ${icon('edit', 'w-4 h-4', { strokeWidth: '2.2' })}
            <span>Edit Data</span>
          </button>
          <button type="button" data-action="delete-pic" data-pic-id="${escapeHtml(picId)}" class="px-4 py-2.5 rounded-xl bg-elevated hover:bg-red-950/80 hover:border-red-700 hover:text-red-200 border border-line-strong text-sm font-semibold text-slate-300 transition-colors flex items-center gap-1.5">
            ${icon('trash', 'w-4 h-4')}
            <span>Hapus</span>
          </button>
        </div>
      ` : (isSelfPic && canAccessSelfPortal() ? `
        <div class="flex flex-wrap items-center gap-2.5 shrink-0">
          <button type="button" data-action="member-open-profile" class="px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-extrabold transition-colors flex items-center gap-2 shadow-sm">
            ${icon('edit', 'w-4 h-4', { strokeWidth: '2.2' })}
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
            ${icon('calendar', 'w-5 h-5')}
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
    bankAccountName: isEdit ? resolveDefaultBankAccountName(state.pics[picId], profile) : '',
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
  const accNameEl = document.getElementById('pic-form-account-name');
  const notesEl = document.getElementById('pic-form-notes');
  if (nameEl) draft.name = nameEl.value;
  if (majorEl) draft.major = resolvePicMajorCode(majorEl.value);
  if (phoneEl) draft.phone = sanitizePicPhoneDigits(phoneEl.value);
  if (personalEmailEl) draft.personalEmail = personalEmailEl.value;
  if (studentEmailEl) draft.studentEmail = studentEmailEl.value;
  if (bankEl) draft.bankName = bankEl.value;
  if (accEl) draft.bankAccount = accEl.value;
  if (accNameEl) draft.bankAccountName = accNameEl.value;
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

  const daysEditorHtml = renderWeeklyScheduleEditorDays(PIC_DAYS, draft.schedule);

  mount.innerHTML = `
    <div class="px-6 py-4 border-b border-line flex items-center justify-between shrink-0">
      <div>
        <h3 class="text-base font-bold text-white">${isEdit ? 'Edit Data &amp; Jadwal PIC' : 'Tambah PIC Baru'}</h3>
        <p class="text-xs text-slate-400 mt-0.5">Data profil, jadwal mingguan, dan data pelengkap disimpan terpisah namun terhubung otomatis.</p>
      </div>
      <button type="button" data-close-modal="modal-pic-form" aria-label="Tutup" class="camvis-modal-close text-slate-400 hover:text-white text-2xl leading-none">&times;</button>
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
            <input id="pic-form-photo-input" type="file" accept="image/*,.heic,.heif" class="hidden" />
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
          <div class="sm:col-span-2 grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label for="pic-form-account" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Nomor Rekening</label>
              <input id="pic-form-account" type="text" value="${escapeHtml(draft.bankAccount)}" placeholder="Contoh: 1234 5678 9012" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm font-mono text-white placeholder-slate-500" />
            </div>
            <div>
              <label for="pic-form-account-name" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">A/N Pemilik Bank</label>
              <input id="pic-form-account-name" type="text" maxlength="120" value="${escapeHtml(draft.bankAccountName || '')}" placeholder="Nama pemilik rekening" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm text-white placeholder-slate-500" />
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
              ${renderGenCheckboxGroup(normalizeGensList([...getAvailableGenOptions({ pics: state.pics, accounts: state.managedAccounts }), ...(draft.gens || [])]), draft.gens || [], 'data-pic-form-gen-cb')}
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

  // Bind photo file upload listener cleanly -> lazy-loads 1:1 circular crop editor
  const photoInput = document.getElementById('pic-form-photo-input');
  if (photoInput) {
    photoInput.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file || !state.picEditDraft) return;
      syncPicDraftFromDom();
      const { openPicCropModal } = await import('./cropper.js');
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

  const validatedSched = validateAndCleanWeeklySchedule(PIC_DAYS, draft.schedule);
  if (!validatedSched.ok) {
    if (errBox) {
      errBox.textContent = validatedSched.error;
      errBox.classList.remove('d-none');
    }
    return;
  }
  const cleanSchedule = validatedSched.schedule;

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
    bankAccountName: clampText(draft.bankAccountName, 120) || (finalGens.includes('Gen 14') ? name : ''),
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
                const daySlots = ov.dailySlots[dIso] || [];
                const slotText = daySlots.map((s) => `${s.start}–${s.end}${s.label ? ` (${s.label})` : ''}`).join(', ');
                return `
                  <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-orange-500/15 border border-orange-500/40 text-orange-300 text-xs">
                    <strong class="text-white font-semibold">${escapeHtml(formatDateReadable(dIso))}:</strong>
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

// ==================== 7E. JADWAL REGULER (RANGE CONFIG, EDIT SWITCH, YES/NO MAX 5, BPH RECAP) ====================
const REGULER_MAX_NO_DAYS = 5;
const REGULER_ASSIGN_OPTIONS = [
  { key: 'camvis', label: 'Camvis' },
  { key: 'edufair', label: 'Edufair' },
  { key: 'regis_berkas', label: 'Regis Berkas' }
];
const regulerState = {
  config: { startDate: '', endDate: '', editOpen: false, targetGen: '', effectiveGen: '', updatedAt: 0, updatedBy: '' },
  responses: {},
  assignments: {},
  edufairs: {},
  eventGroups: {},
  selfResponse: null,
  editingPicId: '',
  jadwalSubMode: '',
  jadwalMatrixView: 'week',
  jadwalPeriodKey: '',
  jadwalSearch: '',
  _matrixCtx: null,
  renderDebounceTimer: null,
  unsubs: [],
  subscribedKey: ''
};

function scheduleRegulerRender() {
  if (regulerState.renderDebounceTimer !== null) return;
  regulerState.renderDebounceTimer = setTimeout(() => {
    regulerState.renderDebounceTimer = null;
    scheduleRender();
  }, 80);
}

function isIsoSunday(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(iso || ''))) return false;
  const [y, m, d] = String(iso).split('-').map(Number);
  return new Date(y, m - 1, d).getDay() === 0;
}

function unsubscribeRegulerData() {
  if (regulerState.renderDebounceTimer !== null) {
    clearTimeout(regulerState.renderDebounceTimer);
    regulerState.renderDebounceTimer = null;
  }
  regulerState.unsubs.forEach((fn) => {
    if (typeof fn === 'function') {
      try { fn(); } catch (_) {}
    }
  });
  regulerState.unsubs = [];
  regulerState.subscribedKey = '';
  regulerState.config = { startDate: '', endDate: '', editOpen: false, targetGen: '', effectiveGen: '', updatedAt: 0, updatedBy: '' };
  regulerState.responses = {};
  regulerState.assignments = {};
  regulerState.edufairs = {};
  regulerState.eventGroups = {};
  regulerState.selfResponse = null;
  regulerState.editingPicId = '';
  regulerState.jadwalSubMode = '';
  regulerState.jadwalMatrixView = 'week';
  regulerState.jadwalPeriodKey = '';
  regulerState.jadwalSearch = '';
  regulerState._matrixCtx = null;
}

function ensureRegulerSubscribed() {
  if (!state.user || state.accountStatus === 'deactive') return;
  const isAdminRecap = canViewRegulerRecap();
  const selfPicId = state.linkedPicId || '';
  const subKey = `${state.user.uid}|${isAdminRecap ? 'admin' : 'self'}|${selfPicId}`;
  if (regulerState.subscribedKey === subKey) return;

  unsubscribeRegulerData();
  regulerState.subscribedKey = subKey;

  const track = (u) => {
    if (typeof u === 'function') regulerState.unsubs.push(u);
  };

  track(onValue(ref(db, 'regulerSchedule/config'), (snap) => {
    const val = snap.val() || {};
    regulerState.config = {
      startDate: /^\d{4}-\d{2}-\d{2}$/.test(String(val.startDate || '')) ? String(val.startDate) : '',
      endDate: /^\d{4}-\d{2}-\d{2}$/.test(String(val.endDate || '')) ? String(val.endDate) : '',
      editOpen: val.editOpen === true,
      targetGen: normalizeGenTag(val.targetGen),
      effectiveGen: normalizeGenTag(val.effectiveGen),
      updatedAt: Number(val.updatedAt || 0),
      updatedBy: String(val.updatedBy || '')
    };
    scheduleRegulerRender();
  }, () => {}));

  if (isAdminRecap) {
    track(onValue(ref(db, 'regulerSchedule/responses'), (snap) => {
      regulerState.responses = snap.val() || {};
      scheduleRegulerRender();
    }, () => {}));
    track(onValue(ref(db, 'regulerSchedule/assignments'), (snap) => {
      regulerState.assignments = snap.val() || {};
      scheduleRegulerRender();
    }, () => {}));
    track(onValue(ref(db, 'edufairs'), (snap) => {
      regulerState.edufairs = snap.val() || {};
      scheduleRegulerRender();
    }, () => {}));
    track(onValue(ref(db, 'eventGroups'), (snap) => {
      regulerState.eventGroups = snap.val() || {};
      scheduleRegulerRender();
    }, () => {}));
  } else if (selfPicId) {
    track(onValue(ref(db, `regulerSchedule/responses/${selfPicId}`), (snap) => {
      regulerState.selfResponse = snap.val() || null;
      scheduleRegulerRender();
    }, () => {}));
  }
}

function getPicRegulerSummary(noDatesObj = {}, startDate = '', endDate = '', precomputed = null) {
  let dates;
  let workDates;
  let validSet;
  if (precomputed && Array.isArray(precomputed.workDates)) {
    dates = precomputed.dates || precomputed.workDates;
    workDates = precomputed.workDates;
    validSet = precomputed.validSet || new Set(workDates);
  } else {
    dates = (startDate && endDate && endDate >= startDate)
      ? enumerateIsoDatesInRange(startDate, endDate, Infinity)
      : [];
    workDates = dates.filter((d) => !isIsoSunday(d));
    validSet = new Set(workDates);
  }
  const noSet = new Set();
  if (noDatesObj && typeof noDatesObj === 'object') {
    Object.entries(noDatesObj).forEach(([d, flag]) => {
      if (flag === true && validSet.has(d)) noSet.add(d);
    });
  }
  const noDates = workDates.filter((d) => noSet.has(d));
  const yesDates = workDates.filter((d) => !noSet.has(d));
  return {
    dates,
    workDates,
    noSet,
    noDates,
    yesDates,
    noCount: noDates.length,
    maxNo: REGULER_MAX_NO_DAYS,
    isLimitReached: noDates.length >= REGULER_MAX_NO_DAYS
  };
}

function renderRegulerCalendarMonthsHtml({ dates, noSet, canEdit, isLimitReached, targetPicId = '' }) {
  if (!dates || dates.length === 0) return '';
  const monthNames = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
  const byMonth = new Map();
  dates.forEach((iso) => {
    const ym = iso.slice(0, 7);
    if (!byMonth.has(ym)) byMonth.set(ym, []);
    byMonth.get(ym).push(iso);
  });

  return Array.from(byMonth.entries()).map(([ym, monthDates]) => {
    const [y, m] = ym.split('-').map(Number);
    const firstDate = new Date(y, m - 1, Number(monthDates[0].slice(8, 10)));
    const leadingBlanks = (firstDate.getDay() + 6) % 7; // Monday = 0
    const cells = [];
    for (let i = 0; i < leadingBlanks; i += 1) {
      cells.push('<div class="h-10"></div>');
    }
    monthDates.forEach((iso) => {
      const dayNum = Number(iso.slice(8, 10));
      if (isIsoSunday(iso)) {
        cells.push(`
          <button type="button" disabled aria-disabled="true"
            class="h-11 rounded-xl border flex flex-col items-center justify-center leading-tight cursor-not-allowed select-none"
            style="background:rgba(127,29,29,0.78);border-color:rgba(153,27,27,0.95);color:#fecaca;"
            title="${escapeHtml(formatDateReadable(iso))} — Minggu (Libur / Tidak ada incharge)">
            <span class="font-mono text-xs font-extrabold">${dayNum}</span>
            <span class="text-[9px] font-bold uppercase opacity-90">Libur</span>
          </button>
        `);
        return;
      }
      const isNo = noSet.has(iso);
      const blockedByLimit = !isNo && isLimitReached;
      const clickable = canEdit && !blockedByLimit;
      const picAttr = targetPicId ? ` data-pic-id="${escapeHtml(targetPicId)}"` : '';
      const cls = isNo
        ? 'bg-red-500/20 border-red-500/60 text-red-200 hover:bg-red-500/30'
        : (blockedByLimit
          ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300/60 cursor-not-allowed'
          : 'bg-emerald-500/15 border-emerald-500/45 text-emerald-200 hover:bg-emerald-500/25');
      cells.push(`
        <button type="button" ${clickable ? `data-action="reguler-toggle-date" data-date="${escapeHtml(iso)}"${picAttr}` : 'disabled'}
          class="h-11 rounded-xl border flex flex-col items-center justify-center leading-tight transition-colors ${cls} ${!canEdit ? 'cursor-default' : ''}"
          title="${escapeHtml(formatDateReadable(iso))} — ${isNo ? 'No (Tidak Bisa)' : 'Yes (Bisa)'}">
          <span class="font-mono text-xs font-extrabold">${dayNum}</span>
          <span class="text-[9px] font-bold uppercase">${isNo ? 'No' : 'Yes'}</span>
        </button>
      `);
    });

    return `
      <div class="rounded-xl bg-canvas border border-line p-3.5 space-y-2.5">
        <div class="text-xs font-extrabold text-white">${monthNames[m - 1]} ${y}</div>
        <div class="gap-1.5 text-center text-[10px] font-bold uppercase text-slate-500" style="display:grid;grid-template-columns:repeat(7,minmax(0,1fr));">
          <span>Sen</span><span>Sel</span><span>Rab</span><span>Kam</span><span>Jum</span><span>Sab</span><span class="text-rose-400">Min</span>
        </div>
        <div class="gap-1.5" style="display:grid;grid-template-columns:repeat(7,minmax(0,1fr));">
          ${cells.join('')}
        </div>
      </div>
    `;
  }).join('');
}

function buildRegulerEventEdufairSyncMap(workDates) {
  const validDates = new Set(workDates);
  const map = new Map();
  const ensure = (dateStr, picId) => {
    const key = `${dateStr}__${picId}`;
    if (!map.has(key)) map.set(key, { events: [], edufairs: [] });
    return map.get(key);
  };
  const pushUnique = (arr, label) => {
    const clean = String(label || '').trim();
    if (clean && !arr.includes(clean)) arr.push(clean);
  };

  // 1. Sync Event assignments from /rooms
  Object.values(state.rooms || {}).forEach((r) => {
    if (!r || typeof r !== 'object') return;
    const d = String(r.date || '').trim();
    if (!validDates.has(d) || !r.assignedPicIds || typeof r.assignedPicIds !== 'object') return;
    const title = r.eventTitle || r.name || 'Event';
    Object.entries(r.assignedPicIds).forEach(([pid, flag]) => {
      if (flag) pushUnique(ensure(d, pid).events, title);
    });
  });

  // 2. Sync Event assignments from /eventGroups (live & cached)
  const mergedEventGroups = { ...(regulerState.eventGroups || {}), ...(state.eventGroups || {}) };
  Object.values(mergedEventGroups).forEach((eg) => {
    if (!eg || typeof eg !== 'object') return;
    const d = String(eg.date || '').trim();
    if (!validDates.has(d) || !eg.assignedPicIds || typeof eg.assignedPicIds !== 'object') return;
    const title = eg.eventTitle || 'Event';
    Object.entries(eg.assignedPicIds).forEach(([pid, flag]) => {
      if (flag) pushUnique(ensure(d, pid).events, title);
    });
  });

  // 3. Sync Event assignments from /picAttendance if already hydrated
  Object.entries(state.allPicAttendance || {}).forEach(([pid, byEvg]) => {
    if (!byEvg || typeof byEvg !== 'object') return;
    Object.values(byEvg).forEach((rec) => {
      if (!rec || typeof rec !== 'object' || rec.approvalStatus === 'declined') return;
      const d = String(rec.date || '').trim();
      if (!validDates.has(d)) return;
      pushUnique(ensure(d, pid).events, rec.eventTitle || 'Event');
    });
  });

  // 4. Sync Edufair assignments & requests from /edufairs (non-cancelled, non-declined)
  Object.values(regulerState.edufairs || {}).forEach((ef) => {
    if (!ef || typeof ef !== 'object') return;
    if (ef.status === 'cancelled' || ef.approvalStatus === 'declined') return;
    const d = String(ef.date || '').trim();
    if (!validDates.has(d)) return;
    const school = String(ef.schoolName || 'Edufair').trim();
    const label = /^edufair\b/i.test(school) ? school : `Edufair ${school}`;
    const picIds = new Set();
    if (ef.assignedPicIds && typeof ef.assignedPicIds === 'object') {
      Object.entries(ef.assignedPicIds).forEach(([pid, flag]) => {
        if (flag) picIds.add(pid);
      });
    }
    if (ef.requestedByPicId) picIds.add(String(ef.requestedByPicId));
    picIds.forEach((pid) => {
      pushUnique(ensure(d, pid).edufairs, label);
    });
  });

  return map;
}

const MATRIX_MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const MATRIX_MONTH_FULL = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const MATRIX_DAY_SHORT = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];

function getIsoMondayKey(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  const diffToMon = (dt.getDay() + 6) % 7;
  dt.setDate(dt.getDate() - diffToMon);
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function formatMatrixDateLabel(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dow = new Date(y, m - 1, d).getDay();
  return `${MATRIX_DAY_SHORT[dow]}, ${d} ${MATRIX_MONTH_SHORT[m - 1]} ${y}`;
}

function buildRegulerPeriods(workDates, viewMode) {
  const groups = [];
  const byKey = new Map();
  workDates.forEach((iso) => {
    const key = viewMode === 'month' ? iso.slice(0, 7) : getIsoMondayKey(iso);
    let grp = byKey.get(key);
    if (!grp) {
      grp = { key, dates: [], label: '' };
      byKey.set(key, grp);
      groups.push(grp);
    }
    grp.dates.push(iso);
  });

  groups.forEach((grp) => {
    if (viewMode === 'month') {
      const [y, m] = grp.key.split('-').map(Number);
      grp.label = `${MATRIX_MONTH_FULL[m - 1]} ${y}`;
    } else {
      const first = grp.dates[0];
      const last = grp.dates[grp.dates.length - 1];
      const [y1, m1, d1] = first.split('-').map(Number);
      const [y2, m2, d2] = last.split('-').map(Number);
      if (y1 === y2 && m1 === m2) {
        grp.label = `${d1} – ${d2} ${MATRIX_MONTH_SHORT[m1 - 1]} ${y1}`;
      } else if (y1 === y2) {
        grp.label = `${d1} ${MATRIX_MONTH_SHORT[m1 - 1]} – ${d2} ${MATRIX_MONTH_SHORT[m2 - 1]} ${y1}`;
      } else {
        grp.label = `${d1} ${MATRIX_MONTH_SHORT[m1 - 1]} ${y1} – ${d2} ${MATRIX_MONTH_SHORT[m2 - 1]} ${y2}`;
      }
    }
  });
  return groups;
}

function getMatrixCellState(ctx, picRow, iso) {
  const sync = ctx.syncMap.get(`${iso}__${picRow.id}`);
  const manualAssign = regulerState.assignments?.[iso]?.[picRow.id] || '';
  const hasEvent = Boolean((sync && sync.events.length > 0) || manualAssign === 'event');
  const hasEdufair = Boolean((sync && sync.edufairs.length > 0) || manualAssign === 'edufair');
  const isNo = Boolean(picRow.noDatesMap && picRow.noDatesMap[iso] === true);

  if (hasEvent && hasEdufair) {
    const ev = sync?.events?.length ? sync.events.join(', ') : 'Event';
    const ef = sync?.edufairs?.length ? sync.edufairs.join(', ') : 'Edufair';
    return { cls: 'rmx-ef', badge: 'Event + Edufair', color: '#38BDF8', glyph: 'E+', statusText: `${ev} & ${ef}` };
  }
  if (hasEdufair) {
    return { cls: 'rmx-f', badge: 'Edufair', color: '#A78BFA', glyph: 'F', statusText: sync?.edufairs?.length ? sync.edufairs.join(', ') : 'Edufair' };
  }
  if (hasEvent) {
    return { cls: 'rmx-e', badge: 'Event', color: '#60A5FA', glyph: 'E', statusText: sync?.events?.length ? `Event: ${sync.events.join(', ')}` : 'Event' };
  }
  if (isNo) {
    return { cls: 'rmx-n', badge: 'Tidak Bisa', color: '#F87171', glyph: '✕', statusText: 'Tidak Bisa' };
  }
  return { cls: 'rmx-y', badge: 'Bisa', color: '#4ADE80', glyph: '✓', statusText: 'Bisa' };
}

function renderRegulerMatrixTableHtml(ctx, query = '') {
  const q = String(query || '').trim().toLowerCase();
  const filteredRows = q
    ? ctx.rows.filter((r) => r.nameLower.includes(q))
    : ctx.rows;

  if (filteredRows.length === 0) {
    return '<div class="p-8 text-center text-xs text-slate-400">Tidak ada PIC yang cocok dengan pencarian ini.</div>';
  }

  const today = todayISO();
  const tableCls = ctx.viewMode === 'week' ? 'rmx-table is-week' : 'rmx-table';

  return `
    <table class="${tableCls}" style="--rmx-cols:${ctx.visibleDates.length};">
      <colgroup>
        <col class="rmx-col-name" />
        ${ctx.visibleDates.map(() => '<col class="rmx-col-date" />').join('')}
      </colgroup>
      <thead>
        <tr>
          <th class="rmx-sticky-name" style="text-align:left;">Nama Lengkap</th>
          ${ctx.visibleDates.map((iso) => {
            const [, , dStr] = iso.split('-');
            const [y, m, d] = iso.split('-').map(Number);
            const dow = new Date(y, m - 1, d).getDay();
            const isToday = iso === today;
            return `
              <th class="rmx-date-th" data-d="${iso}">
                <div style="font-family:ui-monospace,monospace;font-variant-numeric:tabular-nums;font-size:12px;font-weight:800;line-height:1.1;${isToday ? 'text-decoration:underline;text-underline-offset:2px;' : ''}">${Number(dStr)}</div>
                <div style="font-size:11px;font-weight:600;opacity:0.82;margin-top:2px;">${MATRIX_DAY_SHORT[dow]}</div>
              </th>
            `;
          }).join('')}
        </tr>
      </thead>
      <tbody>
        ${filteredRows.map((r) => `
          <tr>
            <td class="rmx-sticky-name">${escapeHtml(r.name)}</td>
            ${ctx.visibleDates.map((iso) => {
              const cell = getMatrixCellState(ctx, r, iso);
              const cellLabel = `${r.name} • ${iso}: ${cell.statusText}`;
              return `<td class="rmx-c ${cell.cls}" data-p="${escapeHtml(r.id)}" data-d="${iso}" title="${escapeHtml(cellLabel)}" aria-label="${escapeHtml(cellLabel)}">${cell.glyph}</td>`;
            }).join('')}
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
}

function renderJadwalRegulerSubViewHtml() {
  const cfg = regulerState.config || {};
  const allDates = enumerateIsoDatesInRange(cfg.startDate, cfg.endDate, Infinity);
  const workDates = allDates.filter((d) => !isIsoSunday(d));
  if (workDates.length === 0) return '';

  const viewMode = regulerState.jadwalMatrixView === 'month' ? 'month' : 'week';
  const periods = buildRegulerPeriods(workDates, viewMode);
  const today = todayISO();
  const todayPeriod = periods.find((p) => p.dates.includes(today)) || null;
  let activePeriod = periods.find((p) => p.key === regulerState.jadwalPeriodKey)
    || todayPeriod
    || periods[0];
  regulerState.jadwalPeriodKey = activePeriod.key;
  const periodIndex = periods.indexOf(activePeriod);
  const visibleDates = activePeriod.dates;

  const effectiveGen = resolveRegulerActiveGen(cfg, { pics: state.pics, accounts: state.managedAccounts });
  const pics = getPicListSorted('', 'az').filter((p) => !effectiveGen || (Array.isArray(p.gens) && p.gens.includes(effectiveGen)));
  const syncMap = buildRegulerEventEdufairSyncMap(visibleDates);

  const dateLabels = {};
  visibleDates.forEach((iso) => { dateLabels[iso] = formatMatrixDateLabel(iso); });

  const picsById = new Map();
  const rows = pics.map((p) => {
    const resp = regulerState.responses?.[p.id];
    const row = {
      id: p.id,
      name: p.name,
      nameLower: String(p.name || '').toLowerCase(),
      noDatesMap: (resp && resp.noDates && typeof resp.noDates === 'object') ? resp.noDates : null
    };
    picsById.set(p.id, row);
    return row;
  });

  const ctx = {
    viewMode,
    periods,
    periodKey: activePeriod.key,
    periodIndex,
    visibleDates,
    dateLabels,
    syncMap,
    picsById,
    rows,
    todayPeriodKey: todayPeriod ? todayPeriod.key : ''
  };
  regulerState._matrixCtx = ctx;

  const q = regulerState.jadwalSearch || '';
  const visibleCount = q ? rows.filter((r) => r.nameLower.includes(q.trim().toLowerCase())).length : rows.length;
  const canPrev = periodIndex > 0;
  const canNext = periodIndex < periods.length - 1;

  return `
    <div class="space-y-3.5">
      <div class="bg-surface border border-line rounded-2xl p-4 sm:p-5 space-y-3">
        <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div class="space-y-0.5">
            <div class="text-xs sm:text-sm text-slate-300">
              Periode Reguler${effectiveGen ? ` <strong class="text-sky-300">${escapeHtml(effectiveGen)}</strong>` : ''}:
              <strong class="text-white">${escapeHtml(formatOverrideRangeLabel(cfg.startDate, cfg.endDate))}</strong>
              <span class="text-slate-400">(${workDates.length} hari aktif, tanpa Minggu)</span>
            </div>
            <p class="text-[11px] text-slate-400">Otomatis sinkron dengan Event (Biru) &amp; Edufair (Ungu). Tap kotak warna atau tanggal untuk melihat detail.</p>
          </div>
          <div class="flex flex-wrap items-center gap-1.5 text-[11px] font-bold">
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-canvas border border-line text-slate-200">
              <span class="w-4 h-4 rounded-sm inline-flex items-center justify-center text-[10px] font-extrabold text-white leading-none" style="background:#15803D;">&#10003;</span>Bisa
            </span>
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-canvas border border-line text-slate-200">
              <span class="w-4 h-4 rounded-sm inline-flex items-center justify-center text-[10px] font-extrabold text-white leading-none" style="background:#DC2626;">&#10005;</span>Tidak Bisa
            </span>
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-canvas border border-line text-slate-200">
              <span class="w-4 h-4 rounded-sm inline-flex items-center justify-center text-[10px] font-extrabold text-white leading-none" style="background:#2563EB;">E</span>Event
            </span>
            <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-canvas border border-line text-slate-200">
              <span class="w-4 h-4 rounded-sm inline-flex items-center justify-center text-[10px] font-extrabold text-white leading-none" style="background:#7C3AED;">F</span>Edufair
            </span>
          </div>
        </div>

        <div class="flex flex-col md:flex-row md:items-center justify-between gap-2.5 pt-3 border-t border-line/70">
          <div class="flex flex-wrap items-center gap-1.5">
            <button type="button" data-action="reguler-matrix-view" data-view="week"
              class="px-3 py-1.5 rounded-xl border text-xs font-bold transition-colors ${
                viewMode === 'week'
                  ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                  : 'bg-canvas border-line text-slate-300 hover:text-white'
              }">
              Mingguan
            </button>
            <button type="button" data-action="reguler-matrix-view" data-view="month"
              class="px-3 py-1.5 rounded-xl border text-xs font-bold transition-colors ${
                viewMode === 'month'
                  ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                  : 'bg-canvas border-line text-slate-300 hover:text-white'
              }">
              Bulanan
            </button>

            <div class="flex items-center gap-1 ml-0 sm:ml-1">
              <button type="button" data-action="reguler-matrix-step" data-dir="-1" ${canPrev ? '' : 'disabled'}
                class="h-8 px-2.5 rounded-lg bg-canvas border border-line-strong text-xs font-bold text-slate-200 hover:bg-elevated disabled:opacity-40 disabled:cursor-not-allowed"
                title="Periode sebelumnya">&#9664;</button>
              <select id="reguler-period-select" aria-label="Pilih periode minggu atau bulan"
                class="h-8 px-2.5 rounded-lg bg-canvas border border-line-strong text-xs font-bold text-white focus:border-brand focus:outline-none">
                ${periods.map((p) => `<option value="${escapeHtml(p.key)}"${p.key === activePeriod.key ? ' selected' : ''}>${escapeHtml(p.label)}</option>`).join('')}
              </select>
              <button type="button" data-action="reguler-matrix-step" data-dir="1" ${canNext ? '' : 'disabled'}
                class="h-8 px-2.5 rounded-lg bg-canvas border border-line-strong text-xs font-bold text-slate-200 hover:bg-elevated disabled:opacity-40 disabled:cursor-not-allowed"
                title="Periode berikutnya">&#9654;</button>
              ${todayPeriod && activePeriod.key !== todayPeriod.key ? `
                <button type="button" data-action="reguler-matrix-today"
                  class="h-8 px-2.5 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/45 text-brand-soft text-xs font-bold transition-colors">
                  Hari Ini
                </button>
              ` : ''}
            </div>
          </div>

          <input id="reguler-matrix-search" type="search" value="${escapeHtml(q)}" placeholder="Cari nama PIC..."
            class="w-full md:w-60 h-8 px-3 rounded-lg bg-canvas border border-line-strong text-xs text-white placeholder-slate-500 focus:border-brand focus:outline-none" />
        </div>
      </div>

      <div class="rmx-card">
        <div class="px-4 py-3 border-b border-line flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-center gap-2 flex-wrap">
            <h2 class="text-sm sm:text-base font-extrabold text-white">Matriks Jadwal Reguler PIC</h2>
            <span class="px-2 py-0.5 rounded-md bg-brand/15 border border-brand/35 text-brand-soft text-[11px] font-bold">${escapeHtml(activePeriod.label)}</span>
          </div>
          <span id="reguler-matrix-count" class="font-mono text-xs text-slate-400">${visibleCount} PIC &bull; ${visibleDates.length} Tanggal</span>
        </div>

        <div id="reguler-matrix-detail" class="rmx-detail-bar">
          <span>Klik kotak warna untuk detail atau klik tanggal untuk ringkasan harian.</span>
        </div>

        <div id="reguler-matrix-body-wrap" class="rmx-scroll p-2">
          ${rows.length === 0
            ? '<div class="p-8 text-center text-xs text-slate-400">Belum ada PIC untuk generasi Reguler ini.</div>'
            : renderRegulerMatrixTableHtml(ctx, q)}
        </div>
      </div>
    </div>
  `;
}

function bindJadwalRegulerMatrixControls(container) {
  if (!container) return;
  const searchEl = container.querySelector('#reguler-matrix-search');
  const periodEl = container.querySelector('#reguler-period-select');
  const wrapEl = container.querySelector('#reguler-matrix-body-wrap');
  const detailEl = container.querySelector('#reguler-matrix-detail');
  const countEl = container.querySelector('#reguler-matrix-count');

  if (periodEl) {
    periodEl.addEventListener('change', () => {
      regulerState.jadwalPeriodKey = periodEl.value || '';
      renderJadwalPicView(true);
    });
  }

  if (searchEl && wrapEl) {
    searchEl.addEventListener('input', () => {
      const ctx = regulerState._matrixCtx;
      regulerState.jadwalSearch = searchEl.value || '';
      if (!ctx) return;
      const qLower = regulerState.jadwalSearch.trim().toLowerCase();
      const filteredCount = qLower ? ctx.rows.filter((r) => r.nameLower.includes(qLower)).length : ctx.rows.length;
      wrapEl.innerHTML = ctx.rows.length === 0
        ? '<div class="p-8 text-center text-xs text-slate-400">Belum ada PIC untuk generasi Reguler ini.</div>'
        : renderRegulerMatrixTableHtml(ctx, regulerState.jadwalSearch);
      if (countEl) {
        countEl.textContent = `${filteredCount} PIC • ${ctx.visibleDates.length} Tanggal`;
      }
      if (detailEl) {
        detailEl.innerHTML = '<span>Klik kotak warna untuk detail atau klik tanggal untuk ringkasan harian.</span>';
      }
    });
  }

  if (wrapEl && detailEl) {
    wrapEl.addEventListener('click', (e) => {
      const ctx = regulerState._matrixCtx;
      if (!ctx) return;
      const cellEl = e.target.closest('td.rmx-c');
      if (cellEl) {
        const pid = cellEl.dataset.p || '';
        const iso = cellEl.dataset.d || '';
        const row = ctx.picsById.get(pid);
        if (!row || !iso) return;
        wrapEl.querySelectorAll('.rmx-c.is-sel, .rmx-date-th.is-sel').forEach((el) => el.classList.remove('is-sel'));
        cellEl.classList.add('is-sel');
        const info = getMatrixCellState(ctx, row, iso);
        const dateLabel = ctx.dateLabels[iso] || iso;
        detailEl.innerHTML = `
          <div class="flex flex-wrap items-center gap-2">
            <strong>${escapeHtml(row.name)}</strong>
            <span>&bull;</span>
            <span class="font-mono">${escapeHtml(dateLabel)}</span>
            <span>&bull;</span>
            <span class="inline-flex items-center gap-1.5 font-bold">
              <span class="w-2.5 h-2.5 rounded-sm inline-block" style="background:${info.color};"></span>
              ${escapeHtml(info.statusText)}
            </span>
          </div>
        `;
        return;
      }

      const thEl = e.target.closest('th.rmx-date-th');
      if (thEl) {
        const iso = thEl.dataset.d || '';
        if (!iso) return;
        wrapEl.querySelectorAll('.rmx-c.is-sel, .rmx-date-th.is-sel').forEach((el) => el.classList.remove('is-sel'));
        thEl.classList.add('is-sel');
        let cYes = 0;
        let cNo = 0;
        let cEvent = 0;
        let cEdu = 0;
        ctx.rows.forEach((r) => {
          const st = getMatrixCellState(ctx, r, iso);
          if (st.cls === 'rmx-ef') { cEvent += 1; cEdu += 1; }
          else if (st.cls === 'rmx-f') cEdu += 1;
          else if (st.cls === 'rmx-e') cEvent += 1;
          else if (st.cls === 'rmx-n') cNo += 1;
          else cYes += 1;
        });
        const dateLabel = ctx.dateLabels[iso] || iso;
        detailEl.innerHTML = `
          <div class="flex flex-wrap items-center gap-2">
            <strong class="font-mono">${escapeHtml(dateLabel)}</strong>
            <span>&mdash;</span>
            <span class="font-bold" style="color:#22C55E;">${cYes} Bisa</span>
            <span>&bull;</span>
            <span class="font-bold" style="color:#3B82F6;">${cEvent} Event</span>
            <span>&bull;</span>
            <span class="font-bold" style="color:#A855F7;">${cEdu} Edufair</span>
            <span>&bull;</span>
            <span class="font-bold" style="color:#EF4444;">${cNo} Tidak Bisa</span>
          </div>
        `;
      }
    });
  }
}

function renderMemberRegulerSectionHtml(pic) {
  const cfg = regulerState.config || {};
  if (!cfg.startDate || !cfg.endDate || cfg.endDate < cfg.startDate) return '';

  const effectiveGen = resolveRegulerActiveGen(cfg, { pics: state.pics, accounts: state.managedAccounts });
  if (!effectiveGen || !canAccessMemberReguler(effectiveGen)) return '';

  const picId = state.linkedPicId || '';
  const resp = regulerState.responses?.[picId] || regulerState.selfResponse || {};
  const summary = getPicRegulerSummary(resp.noDates, cfg.startDate, cfg.endDate);
  if (summary.dates.length === 0) return '';

  const canEdit = cfg.editOpen === true && Boolean(picId);
  const rangeLabel = formatOverrideRangeLabel(cfg.startDate, cfg.endDate);

  return `
    <div class="bg-surface border border-line rounded-2xl p-5 sm:p-6 space-y-4">
      <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <h2 class="text-lg font-extrabold text-white">Jadwal Reguler Saya</h2>
            <span class="px-2 py-0.5 rounded bg-sky-500/15 border border-sky-500/40 text-sky-300 text-[10px] font-bold">${escapeHtml(effectiveGen)}</span>
            <span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase ${canEdit ? 'bg-emerald-500/15 border border-emerald-500/40 text-emerald-300' : 'bg-slate-700/60 border border-slate-600 text-slate-300'}">
              ${canEdit ? 'Akses Edit Dibuka' : 'Read-Only (Edit Ditutup BPH)'}
            </span>
          </div>
          <p class="text-xs sm:text-sm text-slate-400 mt-0.5">
            Periode: <strong class="text-slate-200">${escapeHtml(rangeLabel)}</strong> (${summary.workDates.length} hari aktif). Default <span class="text-emerald-300 font-bold">Hijau (Yes)</span>, klik untuk <span class="text-red-300 font-bold">Merah (No)</span>; <span class="text-rose-400 font-bold">Maroon (Minggu)</span> otomatis libur &amp; terkunci.
          </p>
        </div>
        <div class="flex items-center gap-2 shrink-0 text-xs">
          <span class="px-3 py-1.5 rounded-xl bg-canvas border border-line font-mono font-bold ${summary.isLimitReached ? 'text-red-300 border-red-500/50' : 'text-slate-200'}">
            Tidak Bisa (No): ${summary.noCount} / ${summary.maxNo}
          </span>
        </div>
      </div>

      ${summary.isLimitReached ? `
        <div class="rounded-xl bg-amber-500/15 border border-amber-400/40 px-4 py-3 text-xs text-amber-200 font-semibold">
          Batas maksimal pilihan <strong>No (5 hari)</strong> sudah tercapai. Jika berhalangan lebih dari 5 hari, silakan hubungi BPH.
        </div>
      ` : ''}

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
        ${renderRegulerCalendarMonthsHtml({
          dates: summary.dates,
          noSet: summary.noSet,
          canEdit,
          isLimitReached: summary.isLimitReached
        })}
      </div>
    </div>
  `;
}

function renderRegulerAdminView() {
  const container = document.getElementById('view-reguler');
  if (!container) return;
  if (!state.isAdmin || !canViewRegulerRecap()) {
    unmountProtectedView('view-reguler');
    return;
  }

  ensureRegulerSubscribed();
  container.classList.remove('d-none');
  container.dataset.mounted = '1';

  const canManage = canManageReguler();
  const cfg = regulerState.config || {};
  const hasRange = Boolean(cfg.startDate && cfg.endDate && cfg.endDate >= cfg.startDate);
  const autoLatestGen = detectLatestGenTag({ pics: state.pics, accounts: state.managedAccounts });
  const effectiveGen = resolveRegulerActiveGen(cfg, { pics: state.pics, accounts: state.managedAccounts });
  const genOptions = getAvailableGenOptions({ pics: state.pics, accounts: state.managedAccounts });
  const allPics = getPicListSorted('', 'gen-desc').filter((p) => !effectiveGen || (Array.isArray(p.gens) && p.gens.includes(effectiveGen)));
  const rangeDates = hasRange ? enumerateIsoDatesInRange(cfg.startDate, cfg.endDate, Infinity) : [];
  const workDates = rangeDates.filter((d) => !isIsoSunday(d));
  const precomputedRange = { dates: rangeDates, workDates, validSet: new Set(workDates) };
  const rangeLabel = hasRange ? formatOverrideRangeLabel(cfg.startDate, cfg.endDate) : 'Belum diatur';

  const recapRows = allPics.map((p) => {
    const resp = regulerState.responses?.[p.id] || {};
    const summary = getPicRegulerSummary(resp.noDates, cfg.startDate, cfg.endDate, precomputedRange);
    return { ...p, summary, updatedAt: Number(resp.updatedAt || 0) };
  });

  container.innerHTML = `
    <div class="space-y-6">
      <div class="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-brand/15 border border-brand/40 text-brand-soft text-[11px] font-bold uppercase tracking-wider mb-1.5">
            <span class="w-1.5 h-1.5 rounded-full bg-brand"></span>
            Jadwal Reguler PIC
          </div>
          <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">Reguler</h1>
          <p class="text-sm text-slate-400 mt-1">Atur rentang tanggal, Gen target Reguler (otomatis Gen terbaru atau manual), akses edit PIC, dan rekap Yes/No.</p>
        </div>
      </div>

      <!-- Range Config, Target Gen & Access Switch Card -->
      <div class="bg-surface border border-line rounded-2xl p-5 space-y-4">
        <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div class="grid grid-cols-2 sm:flex sm:flex-wrap items-end gap-2.5 sm:gap-3 w-full lg:w-auto">
            <div class="min-w-0">
              <label for="reguler-start-date" class="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">Tanggal Mulai</label>
              <input id="reguler-start-date" type="date" value="${escapeHtml(cfg.startDate || todayISO())}" ${!canManage ? 'disabled' : ''}
                class="w-full sm:w-auto h-9 px-3 rounded-xl bg-canvas border border-line-strong text-xs font-mono text-white focus:border-brand focus:outline-none disabled:opacity-50" />
            </div>
            <div class="min-w-0">
              <label for="reguler-end-date" class="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">Tanggal Selesai</label>
              <input id="reguler-end-date" type="date" value="${escapeHtml(cfg.endDate || cfg.startDate || todayISO())}" ${!canManage ? 'disabled' : ''}
                class="w-full sm:w-auto h-9 px-3 rounded-xl bg-canvas border border-line-strong text-xs font-mono text-white focus:border-brand focus:outline-none disabled:opacity-50" />
            </div>
            ${canManage ? `
              <button type="button" data-action="reguler-save-range"
                class="${hasRange ? '' : 'col-span-2 sm:col-span-1 '}h-9 px-3.5 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold inline-flex items-center justify-center transition-colors">
                Simpan Range
              </button>
              ${hasRange ? `
                <button type="button" data-action="reguler-clear-range"
                  class="h-9 px-3 rounded-xl bg-elevated hover:bg-red-950/70 border border-line-strong hover:border-red-500/40 text-xs font-bold text-slate-300 hover:text-red-200 inline-flex items-center justify-center transition-colors">
                  Hapus Range
                </button>
              ` : ''}
            ` : ''}
          </div>

          <div class="flex items-center gap-3 p-3 rounded-xl bg-canvas border border-line">
            <div class="text-xs">
              <div class="font-bold text-white">Akses Edit PIC</div>
              <div class="text-[11px] ${cfg.editOpen ? 'text-emerald-300' : 'text-slate-400'}">
                ${cfg.editOpen ? 'ON — PIC bisa mengisi & mengubah' : 'OFF — Read-only (PIC hanya melihat)'}
              </div>
            </div>
            ${canManage ? `
              <button type="button" data-action="reguler-toggle-edit"
                class="px-3.5 py-2 rounded-xl border text-xs font-extrabold transition-colors ${
                  cfg.editOpen
                    ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300 hover:bg-emerald-500/30'
                    : 'bg-elevated border-line-strong text-slate-300 hover:text-white'
                }">
                ${cfg.editOpen ? 'ON (Tutup Akses)' : 'OFF (Buka Akses)'}
              </button>
            ` : ''}
          </div>
        </div>

        <!-- Target Gen (Auto Latest vs Manual Override) -->
        <div class="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-line/70">
          <div class="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span>Range Aktif: <strong class="text-slate-200">${escapeHtml(rangeLabel)}</strong></span>
            ${hasRange ? `<span>• <strong class="text-slate-200">${rangeDates.length} hari</strong></span>` : '<span>• Belum muncul di POV PIC sampai range disimpan.</span>'}
            <span>• Target Gen: <strong class="text-sky-300">${escapeHtml(effectiveGen || 'Belum ada data Gen')}</strong> ${cfg.targetGen ? '(Manual)' : '(Otomatis Terbaru)'}</span>
          </div>
          ${canManage ? `
            <div class="flex flex-wrap items-center gap-2 text-xs">
              <label for="reguler-target-gen" class="text-slate-400 font-semibold">Gen Reguler:</label>
              <select id="reguler-target-gen" class="px-2.5 py-1.5 rounded-lg bg-canvas border border-line-strong text-xs font-bold text-white focus:border-brand focus:outline-none">
                <option value=""${!cfg.targetGen ? ' selected' : ''}>Otomatis Terbaru (${escapeHtml(autoLatestGen || '-')})</option>
                ${genOptions.map((g) => `<option value="${escapeHtml(g)}"${cfg.targetGen === g ? ' selected' : ''}>Manual: ${escapeHtml(g)}</option>`).join('')}
              </select>
              <button type="button" data-action="reguler-save-gen"
                class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-brand-soft transition-colors">
                Simpan Gen
              </button>
            </div>
          ` : ''}
        </div>
      </div>

      <!-- Rekap Hasil Pengisian PIC -->
      <div class="bg-surface border border-line rounded-2xl overflow-hidden">
        <div class="px-5 py-4 border-b border-line flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 class="text-base font-extrabold text-white">Rekap Pengisian Jadwal Reguler PIC${effectiveGen ? ` (${escapeHtml(effectiveGen)})` : ''}</h2>
            <p class="text-xs text-slate-400 mt-0.5">Hanya PIC dengan tag ${escapeHtml(effectiveGen || 'Gen terbaru')} yang dapat mengakses &amp; tampil di rekap ini. Default hijau (Yes), merah (No, maks. 5 hari).</p>
          </div>
          <span class="font-mono text-xs px-2.5 py-1 rounded-lg bg-elevated border border-line text-slate-300">${recapRows.length} PIC</span>
        </div>

        ${!hasRange ? `
          <div class="p-8 text-center text-sm text-slate-400">Tetapkan Tanggal Mulai &amp; Tanggal Selesai terlebih dahulu untuk membuka pengisian dan melihat rekap PIC.</div>
        ` : (recapRows.length === 0 ? `
          <div class="p-8 text-center text-sm text-slate-400">Belum ada data PIC aktif untuk ${escapeHtml(effectiveGen || 'generasi ini')}.</div>
        ` : `
          <div class="divide-y divide-line/70">
            ${recapRows.map((row) => {
              const isEditingThis = canManage && regulerState.editingPicId === row.id;
              return `
              <div class="px-5 py-3.5 space-y-3">
                <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                  <div class="min-w-0 space-y-1">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="text-sm font-bold text-white">${escapeHtml(row.name)}</span>
                      ${row.gens?.length > 0 ? renderGenBadgesHtml(row.gens, { compact: true, max: 2 }) : ''}
                      <span class="px-2 py-0.5 rounded font-mono text-[11px] font-bold ${row.summary.noCount > 0 ? 'bg-red-500/15 border border-red-500/40 text-red-300' : 'bg-emerald-500/15 border border-emerald-500/40 text-emerald-300'}">
                        No: ${row.summary.noCount}${row.summary.noCount > REGULER_MAX_NO_DAYS ? ' (>5 BPH)' : ` / ${REGULER_MAX_NO_DAYS}`}
                      </span>
                      <span class="px-2 py-0.5 rounded font-mono text-[11px] font-bold bg-emerald-500/15 border border-emerald-500/35 text-emerald-300">
                        Yes: ${row.summary.yesDates.length} hari
                      </span>
                    </div>
                    <div class="flex flex-wrap items-center gap-1.5 text-[11px]">
                      ${row.summary.noDates.length === 0
                        ? '<span class="text-emerald-300/90 font-semibold">Bisa semua tanggal (Full Yes)</span>'
                        : row.summary.noDates.map((d) => `<span class="px-2 py-0.5 rounded bg-red-500/15 border border-red-500/40 text-red-200 font-mono font-bold">${escapeHtml(formatDateReadable(d))}</span>`).join('')
                      }
                    </div>
                  </div>
                  ${canManage ? `
                    <button type="button" data-action="reguler-admin-toggle-edit-pic" data-pic-id="${escapeHtml(row.id)}"
                      class="self-start lg:self-auto px-3 py-1.5 rounded-lg border text-xs font-bold shrink-0 transition-colors ${
                        isEditingThis
                          ? 'bg-brand/15 border-brand/50 text-brand-soft'
                          : 'bg-elevated hover:bg-slate-700 border-line-strong text-slate-200'
                      }">
                      ${isEditingThis ? 'Tutup Edit' : 'Edit Jadwal'}
                    </button>
                  ` : ''}
                </div>
                ${isEditingThis ? `
                  <div class="pt-2 border-t border-line/60 space-y-2">
                    <div class="text-[11px] text-slate-400">Mode Edit BPH/Admin/Master: klik tanggal untuk mengubah <span class="text-emerald-300 font-bold">Yes</span> / <span class="text-red-300 font-bold">No</span> (bebas melewati batas 5 hari).</div>
                    <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
                      ${renderRegulerCalendarMonthsHtml({
                        dates: row.summary.dates,
                        noSet: row.summary.noSet,
                        canEdit: true,
                        isLimitReached: false,
                        targetPicId: row.id
                      })}
                    </div>
                  </div>
                ` : ''}
              </div>
            `;
            }).join('')}
          </div>
        `)}
      </div>
    </div>
  `;
}

async function handleRegulerAction(action, actionEl) {
  const nowTs = Date.now();
  const actor = getActorLabel();
  const computeEffectiveGen = (manualTargetGen) =>
    resolveRegulerActiveGen(
      { targetGen: manualTargetGen, effectiveGen: regulerState.config.effectiveGen },
      { pics: state.pics, accounts: state.managedAccounts }
    );

  try {
    if (action === 'reguler-jadwal-mode') {
      regulerState.jadwalSubMode = actionEl?.dataset?.mode === 'kuliah' ? 'kuliah' : 'reguler';
      renderJadwalPicView(true);
      return;
    }

    if (action === 'reguler-matrix-view') {
      const nextView = actionEl?.dataset?.view === 'month' ? 'month' : 'week';
      if (regulerState.jadwalMatrixView !== nextView) {
        regulerState.jadwalMatrixView = nextView;
        regulerState.jadwalPeriodKey = '';
        renderJadwalPicView(true);
      }
      return;
    }

    if (action === 'reguler-matrix-step') {
      const dir = Number(actionEl?.dataset?.dir || 0);
      const ctx = regulerState._matrixCtx;
      if (!ctx || !Array.isArray(ctx.periods) || !dir) return;
      const nextIdx = ctx.periodIndex + (dir > 0 ? 1 : -1);
      if (nextIdx >= 0 && nextIdx < ctx.periods.length) {
        regulerState.jadwalPeriodKey = ctx.periods[nextIdx].key;
        renderJadwalPicView(true);
      }
      return;
    }

    if (action === 'reguler-matrix-today') {
      const ctx = regulerState._matrixCtx;
      if (ctx?.todayPeriodKey) {
        regulerState.jadwalPeriodKey = ctx.todayPeriodKey;
        renderJadwalPicView(true);
      }
      return;
    }

    if (action === 'reguler-toggle-assign') {
      if (!canManageReguler()) return;
      const dateStr = String(actionEl?.dataset?.date || '').trim();
      const picId = String(actionEl?.dataset?.picId || '').trim();
      const assignKey = String(actionEl?.dataset?.assign || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !picId) return;
      if (!REGULER_ASSIGN_OPTIONS.some((o) => o.key === assignKey)) return;

      const currentVal = regulerState.assignments?.[dateStr]?.[picId] || '';
      const nextVal = currentVal === assignKey ? null : assignKey;
      await update(ref(db, `regulerSchedule/assignments/${dateStr}`), {
        [picId]: nextVal
      });
      return;
    }

    if (action === 'reguler-admin-toggle-edit-pic') {
      if (!canManageReguler()) return;
      const pid = String(actionEl?.dataset?.picId || '').trim();
      regulerState.editingPicId = regulerState.editingPicId === pid ? '' : pid;
      scheduleRender();
      return;
    }

    if (action === 'reguler-save-range') {
      if (!canManageReguler()) {
        showToast('Hanya BPH, Admin, atau Master yang dapat mengatur range Reguler.', 'error');
        return;
      }
      const startDate = String(document.getElementById('reguler-start-date')?.value || '').trim();
      const endDate = String(document.getElementById('reguler-end-date')?.value || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate < startDate) {
        showToast('Rentang tanggal tidak valid. Pastikan Tanggal Selesai >= Tanggal Mulai.', 'error');
        return;
      }
      const targetGen = regulerState.config.targetGen || '';
      const effectiveGen = computeEffectiveGen(targetGen);
      await update(ref(db, 'regulerSchedule/config'), {
        startDate,
        endDate,
        editOpen: regulerState.config.editOpen === true,
        targetGen,
        effectiveGen,
        updatedAt: nowTs,
        updatedBy: actor
      });
      showToast(`Range Reguler disimpan (${effectiveGen || 'Auto'}): ${formatOverrideRangeLabel(startDate, endDate)}.`, 'success');
      return;
    }

    if (action === 'reguler-save-gen') {
      if (!canManageReguler()) {
        showToast('Hanya BPH, Admin, atau Master yang dapat mengatur Gen Reguler.', 'error');
        return;
      }
      const rawSel = String(document.getElementById('reguler-target-gen')?.value || '').trim();
      const targetGen = rawSel ? normalizeGenTag(rawSel) : '';
      const effectiveGen = computeEffectiveGen(targetGen);
      await update(ref(db, 'regulerSchedule/config'), {
        startDate: regulerState.config.startDate || '',
        endDate: regulerState.config.endDate || '',
        editOpen: regulerState.config.editOpen === true,
        targetGen,
        effectiveGen,
        updatedAt: nowTs,
        updatedBy: actor
      });
      showToast(targetGen ? `Gen Reguler diatur manual ke ${targetGen}.` : `Gen Reguler diatur otomatis (${effectiveGen || '-'}).`, 'success');
      return;
    }

    if (action === 'reguler-clear-range') {
      if (!canManageReguler()) return;
      await update(ref(db, 'regulerSchedule/config'), {
        startDate: '',
        endDate: '',
        editOpen: false,
        targetGen: regulerState.config.targetGen || '',
        effectiveGen: computeEffectiveGen(regulerState.config.targetGen || ''),
        updatedAt: nowTs,
        updatedBy: actor
      });
      showToast('Range Reguler dihapus. Tampilan Reguler disembunyikan dari POV PIC.', 'info');
      return;
    }

    if (action === 'reguler-toggle-edit') {
      if (!canManageReguler()) {
        showToast('Hanya BPH, Admin, atau Master yang dapat mengubah akses edit Reguler.', 'error');
        return;
      }
      const nextOpen = !(regulerState.config.editOpen === true);
      const targetGen = regulerState.config.targetGen || '';
      await update(ref(db, 'regulerSchedule/config'), {
        startDate: regulerState.config.startDate || '',
        endDate: regulerState.config.endDate || '',
        editOpen: nextOpen,
        targetGen,
        effectiveGen: computeEffectiveGen(targetGen),
        updatedAt: nowTs,
        updatedBy: actor
      });
      showToast(nextOpen ? 'Akses edit Jadwal Reguler PIC DIBUKA.' : 'Akses edit Jadwal Reguler PIC DITUTUP (Read-Only).', 'success');
      return;
    }

    if (action === 'reguler-toggle-date') {
      const dateStr = String(actionEl?.dataset?.date || '').trim();
      const explicitPicId = String(actionEl?.dataset?.picId || '').trim();
      const isManagerOverride = Boolean(explicitPicId) && canManageReguler();
      const cfg = regulerState.config || {};
      const picId = isManagerOverride ? explicitPicId : (state.linkedPicId || '');
      if (!picId || !cfg.startDate || !cfg.endDate || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return;
      if (isIsoSunday(dateStr)) return;

      if (!isManagerOverride) {
        const effectiveGen = resolveRegulerActiveGen(cfg, { pics: state.pics, accounts: state.managedAccounts });
        if (!effectiveGen || !canAccessMemberReguler(effectiveGen)) {
          showToast(`Fitur Reguler saat ini khusus untuk ${effectiveGen || 'Gen terbaru'}.`, 'warning');
          return;
        }
        if (cfg.editOpen !== true) {
          showToast('Akses edit Jadwal Reguler sedang ditutup oleh BPH.', 'warning');
          return;
        }
      }

      const resp = regulerState.responses?.[picId] || (!isManagerOverride ? regulerState.selfResponse : null) || {};
      const summary = getPicRegulerSummary(resp.noDates, cfg.startDate, cfg.endDate);
      if (!summary.dates.includes(dateStr)) return;

      const nextNoDates = {};
      summary.noDates.forEach((d) => { nextNoDates[d] = true; });
      if (nextNoDates[dateStr]) {
        delete nextNoDates[dateStr];
      } else {
        if (!isManagerOverride && summary.noCount >= REGULER_MAX_NO_DAYS) {
          showToast('Maksimal 5 hari No. Jika berhalangan lebih dari 5 hari, silakan hubungi BPH.', 'warning');
          return;
        }
        nextNoDates[dateStr] = true;
      }

      const picName = String(state.pics?.[picId]?.name || state.memberPic?.name || actor);
      await update(ref(db, `regulerSchedule/responses/${picId}`), {
        picName: clampText(picName, 120),
        noDates: nextNoDates,
        updatedAt: nowTs,
        updatedBy: actor
      });
    }
  } catch (err) {
    handleWriteError(err, 'Gagal menyimpan perubahan Jadwal Reguler.');
  }
}

export {
  PIC_DAYS,
  PIC_MAJORS,
  canEditPicScheduleById,
  confirmDeletePic,
  countIsoDateSpanDays,
  ensurePicListProfilesLoaded,
  ensureRegulerSubscribed,
  enumerateIsoDatesInRange,
  fetchAllAccountEmailToUidMap,
  formatOverrideRangeLabel,
  getDayMetaFromISO,
  getPicMajorFullName,
  getPicMajorMeta,
  getPicRegulerSummary,
  handleRegulerAction,
  loadPicPhotoOnDemand,
  loadPicProfileOnDemand,
  minutesToHHMM,
  normalizeDateOverrides,
  normalizeDaySlots,
  normalizePicPhoneForStorage,
  openPicFormModal,
  renderJadwalPicView,
  renderMemberRegulerSectionHtml,
  renderPicDataView,
  renderPicDetailView,
  renderPicFormModal,
  renderPicMajorFilterUI,
  renderPicScheduleOverridesSection,
  renderRegulerAdminView,
  renderWeeklyTimetableGrid,
  resolvePicMajorCode,
  resolveUidByStudentEmail,
  sanitizePicPhoneDigits,
  savePicForm,
  serializeDateOverridesMap,
  subscribeAdminPics,
  syncPicDraftFromDom,
  timeToMinutes,
  unsubscribeAdminPics,
  unsubscribeRegulerData
};
