import {
  LEGACY_ADMIN_UIDS,
  LEGACY_KNOWN_ACCOUNTS,
  MASTER_UID,
  PRIMARY_LEGACY_ADMIN_UID,
  db,
  push,
  ref,
  set
} from './firebase.js';
import { state } from './state.js';

// ==================== CENTRALIZED RBAC PERMISSION REGISTRY ====================
// Extensible schema: adding a new Firebase RTDB node/rule in the future only requires
// appending an entry here — Detail Akun & Tambah Akun switches render automatically.
const PERMISSION_GROUPS = [
  {
    node: 'rooms',
    title: 'Rooms (Rundown Monitor)',
    description: 'Kontrol akses halaman Monitor Rundown dan pengelolaan ruangan/live cue.',
    accent: 'brand',
    items: [
      {
        key: 'roomsRead',
        label: 'Lihat Rooms / Akses Monitor Rundown',
        hint: 'Menampilkan modul Rundown Monitor di Workspace & navigasi admin (tampilan publik tetap mengikuti rule .read).'
      },
      {
        key: 'roomsWrite',
        label: 'Kelola / Edit Rooms & Live Cue',
        hint: 'Tambah/edit/hapus ruangan & sesi, jalankan Next/Prev/Jump Cue, Auto-Start, Reset & Selesaikan Show, Import Rundown.'
      }
    ]
  },
  {
    node: 'history',
    title: 'History (Arsip Event)',
    description: 'Kontrol akses arsip event yang sudah selesai beserta log keterlambatan.',
    accent: 'sky',
    items: [
      {
        key: 'historyRead',
        label: 'Lihat History',
        hint: 'Membuka tab History, melihat detail evaluasi ruangan, dan export laporan CSV.'
      },
      {
        key: 'historyWrite',
        label: 'Kelola / Edit & Hapus History',
        hint: 'Memindahkan event selesai ke arsip /history, mengembalikan event ke Monitor, dan menghapus arsip permanen.'
      }
    ]
  },
  {
    node: 'adminSecrets',
    title: 'Admin Secrets (API Key AI)',
    description: 'Kontrol akses rahasia server seperti Gemini API Key untuk fitur scan AI.',
    accent: 'amber',
    items: [
      {
        key: 'adminSecretsRead',
        label: 'Akses / Gunakan Admin Secrets',
        hint: 'Membaca Gemini API Key dari server untuk menjalankan fitur scan foto/PDF AI.'
      },
      {
        key: 'adminSecretsWrite',
        label: 'Kelola / Ubah Admin Secrets',
        hint: 'Menyimpan, mengganti, atau menghapus Gemini API Key di server (/adminSecrets).'
      }
    ]
  },
  {
    node: 'pics',
    title: 'PIC Master (List PIC)',
    description: 'Kontrol akses daftar induk PIC Campus Visit beserta foto profilnya.',
    accent: 'emerald',
    items: [
      {
        key: 'picsRead',
        label: 'Lihat List PIC',
        hint: 'Membuka halaman List PIC serta melihat nama, jurusan, dan foto profil PIC (tanpa detail kontak/rekening).'
      },
      {
        key: 'picsWrite',
        label: 'Kelola / Tambah / Edit / Hapus List PIC',
        hint: 'Menambah, mengubah, menghapus PIC, dan melakukan Import Bulk List PIC.'
      }
    ]
  },
  {
    node: 'picSchedules',
    title: 'Jadwal PIC',
    description: 'Kontrol akses pencarian ketersediaan dan jadwal rutin mingguan PIC.',
    accent: 'orange',
    items: [
      {
        key: 'picSchedulesRead',
        label: 'Lihat Jadwal PIC',
        hint: 'Membuka halaman Cek Jadwal PIC dan melihat jadwal kuliah/kosong PIC.'
      },
      {
        key: 'picSchedulesWrite',
        label: 'Kelola / Edit Jadwal PIC',
        hint: 'Menambah atau mengubah slot jadwal mingguan PIC (termasuk lewat Import Bulk).'
      }
    ]
  },
  {
    node: 'picProfiles',
    title: 'Profil PIC',
    description: 'Kontrol akses data detail sensitif PIC (nomor HP, email, rekening bank, dan catatan).',
    accent: 'indigo',
    items: [
      {
        key: 'picProfilesRead',
        label: 'Lihat Profil PIC',
        hint: 'Melihat data detail sensitif di halaman Detail PIC seperti nomor HP, email pribadi/student, nomor rekening bank, dan catatan.'
      },
      {
        key: 'picProfilesWrite',
        label: 'Kelola / Edit Profil PIC',
        hint: 'Mengubah nomor HP, email, rekening bank, catatan, serta mengunggah/crop foto profil PIC.'
      }
    ]
  },
  {
    node: 'picAttendance',
    title: 'Absensi PIC',
    description: 'Kontrol akses modul kehadiran & rekap absensi PIC.',
    accent: 'teal',
    items: [
      {
        key: 'picAttendanceRead',
        label: 'Lihat Absensi PIC',
        hint: 'Melihat modul dan rekap kehadiran Absensi PIC.'
      },
      {
        key: 'picAttendanceWrite',
        label: 'Kelola / Edit Absensi PIC',
        hint: 'Mencatat, mengubah, dan mengelola data kehadiran Absensi PIC.'
      }
    ]
  }
];

const ALL_PERMISSION_KEYS = PERMISSION_GROUPS.flatMap((g) => g.items.map((it) => it.key));

function getFullPermissions() {
  const perms = {};
  ALL_PERMISSION_KEYS.forEach((k) => {
    perms[k] = true;
  });
  return perms;
}

function getDefaultPermissionsForNewAccount() {
  const perms = {};
  ALL_PERMISSION_KEYS.forEach((k) => {
    perms[k] = k === 'roomsRead';
  });
  return perms;
}

function getMemberDefaultPermissions() {
  const perms = {};
  ALL_PERMISSION_KEYS.forEach((k) => {
    perms[k] = k === 'roomsRead';
  });
  return perms;
}

function getCaBphDefaultPermissions() {
  const allowed = new Set([
    'roomsRead',
    'roomsWrite',
    'picsRead',
    'picSchedulesRead',
    'adminSecretsRead'
  ]);
  const perms = {};
  ALL_PERMISSION_KEYS.forEach((k) => {
    perms[k] = allowed.has(k);
  });
  return perms;
}

function getDefaultPermissionsForRole(role) {
  const normalized = normalizeAccountRole(role, 'Member');
  if (normalized === 'Member') return getMemberDefaultPermissions();
  if (normalized === 'Ca-BPH') return getCaBphDefaultPermissions();
  // BPH (ex-Koor) & Admin get full operational access by default (customizable via Master switches)
  return getFullPermissions();
}

function normalizeEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

// RTDB-safe deterministic key for /accountEmailIndex/{emailKey} (no ".", "$", "#", "[", "]", "/")
function encodeEmailIndexKey(rawEmail) {
  const normalized = normalizeEmail(rawEmail);
  if (!normalized || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) return '';
  try {
    const bytes = new TextEncoder().encode(normalized);
    let bin = '';
    bytes.forEach((b) => { bin += String.fromCharCode(b); });
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  } catch (_) {
    return normalized.replace(/[^a-z0-9_-]/g, '_');
  }
}

function normalizeAccountRole(rawRole, fallbackLabel = '') {
  const r = String(rawRole || '').trim().toLowerCase();
  if (r === 'member' || r === 'pic' || r === 'member (pic)' || r === 'pic / member') return 'Member';
  if (r === 'ca-bph' || r === 'cabph' || r === 'ca bph' || r === 'calon bph') return 'Ca-BPH';
  if (r === 'bph' || r === 'koor' || r === 'koordinator' || r === 'coordinator') return 'BPH';
  if (r === 'admin' || r === 'staff') return 'Admin';
  const lbl = String(fallbackLabel || '').trim().toLowerCase();
  if (lbl === 'member' || lbl === 'pic' || lbl === 'member (pic)') return 'Member';
  if (lbl === 'ca-bph' || lbl === 'cabph' || lbl === 'ca bph') return 'Ca-BPH';
  if (lbl === 'bph' || lbl === 'koor' || lbl === 'koordinator') return 'BPH';
  return 'Admin';
}

function resolveAccountRole(accObj, uid = '') {
  if (uid === MASTER_UID) return 'Master';
  if (accObj && typeof accObj === 'object') {
    if (accObj.role) return normalizeAccountRole(accObj.role, accObj.label);
    const lbl = String(accObj.label || '').trim().toLowerCase();
    if (lbl === 'member' || lbl === 'pic') return 'Member';
    if (lbl === 'ca-bph' || lbl === 'cabph' || lbl === 'ca bph') return 'Ca-BPH';
    if (lbl === 'bph' || lbl === 'koor' || lbl === 'koordinator') return 'BPH';
  }
  return 'Admin';
}

function renderRoleBadgeHtml(role, { compact = false } = {}) {
  const normalized = normalizeAccountRole(role, 'Member');
  const sizeCls = compact
    ? 'px-1.5 py-0.5 text-[9px] gap-1'
    : 'px-2 py-0.5 text-[10px] gap-1';
  if (normalized === 'Member') {
    return `<span class="inline-flex items-center ${sizeCls} rounded-full font-bold uppercase tracking-wider role-badge-member"><span class="w-1.5 h-1.5 rounded-full role-dot-member"></span>Member</span>`;
  }
  if (normalized === 'Ca-BPH') {
    return `<span class="inline-flex items-center ${sizeCls} rounded-full font-bold uppercase tracking-wider role-badge-cabph"><span class="w-1.5 h-1.5 rounded-full role-dot-cabph"></span>Ca-BPH</span>`;
  }
  if (normalized === 'BPH') {
    return `<span class="inline-flex items-center ${sizeCls} rounded-full font-bold uppercase tracking-wider role-badge-bph"><span class="w-1.5 h-1.5 rounded-full role-dot-bph"></span>BPH</span>`;
  }
  return `<span class="inline-flex items-center ${sizeCls} rounded-full font-bold uppercase tracking-wider role-badge-admin"><span class="w-1.5 h-1.5 rounded-full role-dot-admin"></span>Admin</span>`;
}

function getLegacyFallbackPermissions(uid) {
  if (uid === MASTER_UID) return getFullPermissions();
  const isPrimary = uid === PRIMARY_LEGACY_ADMIN_UID;
  const perms = {};
  ALL_PERMISSION_KEYS.forEach((k) => {
    if (k === 'adminSecretsRead' || k === 'adminSecretsWrite') {
      perms[k] = isPrimary;
    } else {
      perms[k] = LEGACY_ADMIN_UIDS.includes(uid);
    }
  });
  return perms;
}

function normalizePermissions(raw, fallbackUid = null) {
  if (!raw || typeof raw !== 'object') {
    return fallbackUid ? getLegacyFallbackPermissions(fallbackUid) : getDefaultPermissionsForNewAccount();
  }
  const normalized = {};
  ALL_PERMISSION_KEYS.forEach((k) => {
    normalized[k] = raw[k] === true;
  });
  return normalized;
}

function isMasterUser() {
  return Boolean(state.isMaster && state.user && state.user.uid === MASTER_UID);
}

function isBphUser() {
  return Boolean(state.isAdmin && !state.isMaster && (state.accountRole === 'bph' || state.accountRole === 'koor') && state.user && state.accountStatus === 'active');
}

function isKoorUser() {
  return isBphUser();
}

function isCaBphUser() {
  return Boolean(state.isAdmin && !state.isMaster && state.accountRole === 'ca-bph' && state.user && state.accountStatus === 'active');
}

function isMemberUser() {
  return Boolean(state.isMember && !state.isMaster && !state.isAdmin && state.user && state.accountStatus === 'active');
}

function canAccessSelfPortal() {
  return isMemberUser() || isCaBphUser() || isBphUser();
}

function hasPermission(permKey) {
  if (!state.isAdmin || !state.user) return false;
  if (isMasterUser()) return true;
  if (state.accountStatus === 'deactive') return false;
  return state.permissions?.[permKey] === true;
}

function hasAnyPermission(keys = []) {
  return keys.some((k) => hasPermission(k));
}

// Sanitize a public display label so an email address is NEVER leaked into public /rooms
function sanitizePublicLabel(raw, fallback = 'Admin') {
  const cleaned = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!cleaned) return fallback;
  // Block raw email format as a safety net so login identifier never leaks publicly
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

function getDefaultLegacyLabel(uid) {
  const known = LEGACY_KNOWN_ACCOUNTS.find((a) => a.uid === uid);
  return known ? known.defaultLabel : 'Admin';
}

// Non-sensitive actor label written to public /rooms (createdBy / updatedBy)
function getActorLabel() {
  if (!state.user) return 'Admin';
  if (state.user.uid === MASTER_UID) return 'Master';
  const fallback = state.isMember
    ? 'Member'
    : (state.accountRole === 'ca-bph'
      ? 'Ca-BPH'
      : ((state.accountRole === 'bph' || state.accountRole === 'koor')
        ? 'BPH'
        : getDefaultLegacyLabel(state.user.uid)));
  if (state.accountLabel) {
    return sanitizePublicLabel(state.accountLabel, fallback);
  }
  return fallback;
}

function getPermissionLabel(permKey) {
  for (const g of PERMISSION_GROUPS) {
    const found = g.items.find((it) => it.key === permKey);
    if (found) return found.label;
  }
  return permKey;
}

// Lightweight append-only Activity Log writer (/accountLogs) — fire-and-forget, never breaks UX
function logAccountActivity({ action, category = 'system', detail = '', target = '', userOverride = null, labelOverride = '' } = {}) {
  const activeUser = userOverride || state.user;
  if (!activeUser || !activeUser.uid || !action) return Promise.resolve();

  const offset = typeof state.serverTimeOffsetMs === 'number' && !Number.isNaN(state.serverTimeOffsetMs)
    ? state.serverTimeOffsetMs
    : 0;
  const nowTs = Date.now() + offset;

  const actorLabel = labelOverride
    ? sanitizePublicLabel(labelOverride, 'Admin')
    : (activeUser.uid === MASTER_UID ? 'Master' : getActorLabel());

  const payload = {
    ts: nowTs,
    uid: activeUser.uid,
    email: String(activeUser.email || '').slice(0, 160),
    label: String(actorLabel || 'Admin').slice(0, 50),
    action: String(action).slice(0, 40),
    category: String(category).slice(0, 24),
    detail: String(detail || '').slice(0, 240),
    target: String(target || '').slice(0, 120)
  };

  try {
    const newLogRef = push(ref(db, 'accountLogs'));
    return set(newLogRef, payload).catch(() => {});
  } catch (_) {
    return Promise.resolve();
  }
}

// Multi-Gen helpers (shared across Account Management, Data PIC, & Cek Jadwal PIC)
const GEN_PRESET_OPTIONS = ['Gen 12', 'Gen 13', 'Gen 14', 'Gen 15'];

function normalizeGenTag(raw) {
  const s = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!s) return '';
  if (/^\d{1,2}$/.test(s)) {
    return `Gen ${Number(s)}`;
  }
  const m = s.match(/^gen\s*[-_.]?\s*(\d{1,2})$/i);
  if (m) {
    return `Gen ${Number(m[1])}`;
  }
  return s.slice(0, 24);
}

function normalizeGensList(raw) {
  if (!raw) return [];
  let items = [];
  if (Array.isArray(raw)) {
    items = raw;
  } else if (typeof raw === 'string') {
    items = raw.split(/[,;|/+&]+/);
  } else if (typeof raw === 'object') {
    const entries = Object.entries(raw);
    items = entries.map(([k, v]) => (v === true ? k : (typeof v === 'string' ? v : '')));
  }

  const dedup = new Map();
  items.forEach((entry) => {
    const tag = normalizeGenTag(entry);
    if (!tag) return;
    const key = tag.toLowerCase();
    if (!dedup.has(key)) dedup.set(key, tag);
  });

  const parseGenNum = (tag) => {
    const m = tag.match(/^gen\s+(\d+)$/i);
    return m ? Number(m[1]) : null;
  };

  return Array.from(dedup.values())
    .slice(0, 12)
    .sort((a, b) => {
      const na = parseGenNum(a);
      const nb = parseGenNum(b);
      if (na !== null && nb !== null) return na - nb;
      if (na !== null) return -1;
      if (nb !== null) return 1;
      return a.localeCompare(b, 'id', { sensitivity: 'base' });
    });
}

function getAvailableGenOptions(input = []) {
  const merged = [...GEN_PRESET_OPTIONS];
  if (Array.isArray(input)) {
    input.forEach((item) => {
      normalizeGensList(item).forEach((tag) => merged.push(tag));
    });
  } else if (input && typeof input === 'object') {
    Object.values(input.pics || {}).forEach((p) => {
      normalizeGensList(p?.gens).forEach((tag) => merged.push(tag));
    });
    Object.values(input.accounts || {}).forEach((a) => {
      normalizeGensList(a?.gens).forEach((tag) => merged.push(tag));
    });
  }
  return normalizeGensList(merged);
}

function getPrimaryGenSortValue(gens, mode = 'desc') {
  const list = normalizeGensList(gens);
  const nums = list
    .map((tag) => {
      const m = tag.match(/^gen\s+(\d+)$/i);
      return m ? Number(m[1]) : null;
    })
    .filter((n) => n !== null);
  if (nums.length === 0) return mode === 'desc' ? -1 : 999999;
  return mode === 'desc' ? Math.max(...nums) : Math.min(...nums);
}

function renderGenBadgesHtml(gens, { compact = false, max = 0 } = {}) {
  const list = normalizeGensList(gens);
  if (list.length === 0) return '';
  const limit = Number(max) > 0 ? Number(max) : 0;
  const shown = limit > 0 ? list.slice(0, limit) : list;
  const extraCount = limit > 0 && list.length > limit ? list.length - limit : 0;
  const sizeCls = compact ? 'px-1.5 py-0.5 text-[10px]' : 'px-2 py-0.5 text-[11px]';
  const esc = (str) => String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const html = shown
    .map((tag) => `<span class="inline-flex items-center ${sizeCls} rounded bg-sky-500/15 border border-sky-500/40 font-bold text-sky-300 whitespace-nowrap">${esc(tag)}</span>`)
    .join('');
  return extraCount > 0
    ? `${html}<span class="inline-flex items-center ${sizeCls} rounded bg-elevated border border-line font-bold text-slate-300 whitespace-nowrap">+${extraCount}</span>`
    : html;
}

// Strict permission guard: ONLY Master, Admin, and BPH with picAttendanceWrite (NEVER Ca-BPH / Member) may edit Fee & Lateness
function canEditFeeAndLateness() {
  if (!state.isAdmin || !state.user || state.accountStatus === 'deactive') return false;
  if (isMasterUser()) return true;
  if (isCaBphUser() || isMemberUser()) return false;
  return hasPermission('picAttendanceWrite');
}

export {
  GEN_PRESET_OPTIONS,
  PERMISSION_GROUPS,
  ALL_PERMISSION_KEYS,
  getFullPermissions,
  getDefaultPermissionsForNewAccount,
  getDefaultPermissionsForRole,
  getMemberDefaultPermissions,
  getCaBphDefaultPermissions,
  normalizeEmail,
  encodeEmailIndexKey,
  normalizeAccountRole,
  resolveAccountRole,
  renderRoleBadgeHtml,
  normalizeGenTag,
  normalizeGensList,
  getAvailableGenOptions,
  getPrimaryGenSortValue,
  renderGenBadgesHtml,
  canEditFeeAndLateness,
  getLegacyFallbackPermissions,
  normalizePermissions,
  isMasterUser,
  isBphUser,
  isKoorUser,
  isCaBphUser,
  isMemberUser,
  canAccessSelfPortal,
  hasPermission,
  hasAnyPermission,
  sanitizePublicLabel,
  getDefaultLegacyLabel,
  getActorLabel,
  getPermissionLabel,
  logAccountActivity
};

