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
    title: 'Jadwal PIC (+ Reguler)',
    description: 'Kontrol akses pencarian ketersediaan, jadwal rutin mingguan PIC, dan jadwal Reguler.',
    accent: 'orange',
    items: [
      {
        key: 'picSchedulesRead',
        label: 'Lihat Jadwal PIC & Reguler',
        hint: 'Membuka halaman Cek Jadwal PIC, melihat jadwal kuliah/kosong PIC, dan rekap jadwal Reguler.'
      },
      {
        key: 'picSchedulesWrite',
        label: 'Kelola / Edit Jadwal PIC & Reguler',
        hint: 'Menambah/mengubah slot jadwal mingguan PIC (termasuk Import Bulk) serta mengelola range & plotting Reguler.'
      }
    ]
  },
  {
    node: 'picProfiles',
    title: 'Profil PIC (Data Sensitif)',
    description: 'Kontrol akses data detail sensitif PIC (nomor HP, email, rekening bank, dan catatan). Terbatas untuk Master & Bendahara.',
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
    title: 'Absensi PIC (+ Fee & Keterlambatan)',
    description: 'Kontrol akses modul kehadiran, rekap absensi, serta edit fee & keterlambatan PIC.',
    accent: 'teal',
    items: [
      {
        key: 'picAttendanceRead',
        label: 'Lihat Absensi PIC',
        hint: 'Melihat modul dan rekap kehadiran, fee, serta status pembayaran Absensi PIC.'
      },
      {
        key: 'picAttendanceWrite',
        label: 'Kelola / Edit Absensi, Fee & Keterlambatan',
        hint: 'Mencatat/mengubah kehadiran, approval, status bayar, serta edit Fee & Keterlambatan PIC.'
      }
    ]
  },
  {
    node: 'edufairs',
    title: 'Edufair',
    description: 'Kontrol akses modul Edufair (List Edufair, BS Edufair, dan Absen Edufair khusus Admin/Master).',
    accent: 'sky',
    items: [
      {
        key: 'edufairRead',
        label: 'Lihat Edufair',
        hint: 'Membuka modul Edufair (List Edufair & self-assign bagi Ca-BPH/BPH; tab Absen Edufair tetap khusus Admin & Master).'
      },
      {
        key: 'edufairWrite',
        label: 'Kelola / Edit Edufair & BS Edufair',
        hint: 'Membuat/edit jadwal Edufair, atur PIC, toggle Uang Transport, kelola BS Edufair, dan Cancel (hapus list & edit absen tetap khusus Admin & Master).'
      }
    ]
  },
  {
    node: 'uangKas',
    title: 'Uang Kas',
    description: 'Kontrol akses buku kas PIC per Gen, approval pembayaran kas, dan catatan pemasukan/pengeluaran.',
    accent: 'emerald',
    items: [
      {
        key: 'uangKasRead',
        label: 'Lihat Uang Kas',
        hint: 'Membuka halaman Uang Kas dan melihat buku kas per Gen (Ex-BPH tetap terbatas pada Gen sendiri).'
      },
      {
        key: 'uangKasWrite',
        label: 'Kelola / Edit Uang Kas',
        hint: 'Mengubah target kas, menyetujui/menolak pembayaran PIC, mencatat kas masuk/keluar, dan mengganti Active Gen.'
      }
    ]
  },
  {
    node: 'recruitment',
    title: 'Recruitment (Oprec)',
    description: 'Kontrol akses modul Open Recruitment (folder Oprec, pendaftar, form builder, follow-up, seleksi, dan aktivasi).',
    accent: 'brand',
    items: [
      {
        key: 'recruitmentRead',
        label: 'Lihat Recruitment',
        hint: 'Membuka dashboard Recruitment, melihat daftar pendaftar, progres pengisian, dan riwayat follow-up.'
      },
      {
        key: 'recruitmentWrite',
        label: 'Kelola Recruitment & Form',
        hint: 'Membuat folder Oprec baru, mengatur form builder & jadwal buka/tutup, follow-up, seleksi, serta menghapus pendaftar draft.'
      }
    ]
  }
];

const ALL_PERMISSION_KEYS = PERMISSION_GROUPS.flatMap((g) => g.items.map((it) => it.key));

function buildPerms(allowedKeys = []) {
  const allowed = allowedKeys instanceof Set ? allowedKeys : new Set(allowedKeys);
  const perms = {};
  ALL_PERMISSION_KEYS.forEach((k) => {
    perms[k] = allowed.has(k);
  });
  return perms;
}

function getFullPermissions() {
  return buildPerms(ALL_PERMISSION_KEYS);
}

function getMemberDefaultPermissions() {
  return buildPerms(['roomsRead']);
}

function getExBphDefaultPermissions() {
  return buildPerms(['roomsRead', 'uangKasRead']);
}

function getDefaultPermissionsForNewAccount() {
  return getMemberDefaultPermissions();
}

function getCaBphDefaultPermissions() {
  return buildPerms(['roomsRead', 'roomsWrite', 'picsRead', 'picSchedulesRead', 'adminSecretsRead', 'edufairRead']);
}

function getDefaultPermissionsForRole(role) {
  const normalized = normalizeAccountRole(role, 'Member');
  if (normalized === 'Member') return getMemberDefaultPermissions();
  if (normalized === 'Ex-BPH') return getExBphDefaultPermissions();
  if (normalized === 'Ca-BPH') return getCaBphDefaultPermissions();
  // BPH & Admin get full operational access by default (customizable via Master switches)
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

const ROLE_ALIAS_MAP = {
  member: 'Member',
  pic: 'Member',
  'member (pic)': 'Member',
  'pic / member': 'Member',
  'ex-bph': 'Ex-BPH',
  exbph: 'Ex-BPH',
  'ex bph': 'Ex-BPH',
  'ca-bph': 'Ca-BPH',
  cabph: 'Ca-BPH',
  'ca bph': 'Ca-BPH',
  'calon bph': 'Ca-BPH',
  bph: 'BPH',
  koor: 'BPH',
  koordinator: 'BPH',
  coordinator: 'BPH',
  admin: 'Admin',
  staff: 'Admin'
};

function normalizeAccountRole(rawRole, fallbackLabel = '') {
  const r = String(rawRole || '').trim().toLowerCase();
  if (ROLE_ALIAS_MAP[r]) return ROLE_ALIAS_MAP[r];
  const lbl = String(fallbackLabel || '').trim().toLowerCase();
  if (ROLE_ALIAS_MAP[lbl]) return ROLE_ALIAS_MAP[lbl];
  return 'Admin';
}

function resolveAccountRole(accObj, uid = '') {
  if (uid === MASTER_UID) return 'Master';
  if (accObj && typeof accObj === 'object') {
    if (accObj.role) return normalizeAccountRole(accObj.role, accObj.label);
    const lbl = String(accObj.label || '').trim().toLowerCase();
    if (ROLE_ALIAS_MAP[lbl]) return ROLE_ALIAS_MAP[lbl];
  }
  return 'Admin';
}

const ROLE_BADGE_MAP = {
  Member: { badge: 'role-badge-member', dot: 'role-dot-member', text: 'Member' },
  'Ex-BPH': { badge: 'role-badge-exbph', dot: 'role-dot-exbph', text: 'Ex-BPH' },
  'Ca-BPH': { badge: 'role-badge-cabph', dot: 'role-dot-cabph', text: 'Ca-BPH' },
  BPH: { badge: 'role-badge-bph', dot: 'role-dot-bph', text: 'BPH' },
  Admin: { badge: 'role-badge-admin', dot: 'role-dot-admin', text: 'Admin' }
};

function renderRoleBadgeHtml(role, { compact = false } = {}) {
  const normalized = normalizeAccountRole(role, 'Member');
  const style = ROLE_BADGE_MAP[normalized] || ROLE_BADGE_MAP.Admin;
  const sizeCls = compact ? 'px-1.5 py-0.5 text-[9px] gap-1' : 'px-2 py-0.5 text-[10px] gap-1';
  return `<span class="inline-flex items-center ${sizeCls} rounded-full font-bold uppercase tracking-wider ${style.badge}"><span class="w-1.5 h-1.5 rounded-full ${style.dot}"></span>${style.text}</span>`;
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
  // Backward compatibility for legacy accounts saved before edufair* & uangKas* keys existed
  if (raw.uangKasRead === undefined) {
    normalized.uangKasRead = raw.picAttendanceRead === true;
  }
  if (raw.uangKasWrite === undefined) {
    normalized.uangKasWrite = raw.picAttendanceWrite === true;
  }
  if (raw.edufairRead === undefined) {
    normalized.edufairRead = raw.roomsWrite === true || raw.picAttendanceRead === true;
  }
  if (raw.edufairWrite === undefined) {
    normalized.edufairWrite = raw.picAttendanceWrite === true;
  }
  if (raw.recruitmentRead === undefined) {
    const isBphOrAdminRole = state.accountRole === 'bph' || state.accountRole === 'admin';
    normalized.recruitmentRead = isBphOrAdminRole;
  }
  if (raw.recruitmentWrite === undefined) {
    const isBphOrAdminRole = state.accountRole === 'bph' || state.accountRole === 'admin';
    normalized.recruitmentWrite = isBphOrAdminRole;
  }
  return normalized;
}

function isMasterUser() {
  return Boolean(state.isMaster && state.user && state.user.uid === MASTER_UID);
}

function isBphUser() {
  return Boolean(
    state.isAdmin &&
    !state.isMaster &&
    (state.accountRole === 'bph' || state.accountRole === 'koor') &&
    state.user &&
    state.accountStatus === 'active'
  );
}

function isKoorUser() {
  return isBphUser();
}

function isCaBphUser() {
  return Boolean(
    state.isAdmin &&
    !state.isMaster &&
    state.accountRole === 'ca-bph' &&
    state.user &&
    state.accountStatus === 'active'
  );
}

function isMemberUser() {
  return Boolean(
    state.isMember &&
    !state.isMaster &&
    !state.isAdmin &&
    state.user &&
    state.accountStatus === 'active'
  );
}

function isExBphUser() {
  return Boolean(
    !state.isMaster &&
    state.accountRole === 'ex-bph' &&
    state.user &&
    state.accountStatus === 'active'
  );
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
    ? (state.accountRole === 'ex-bph' ? 'Ex-BPH' : 'Member')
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
  if (/^\d{1,2}$/.test(s)) return `Gen ${Number(s)}`;
  const m = s.match(/^gen\s*[-_.]?\s*(\d{1,2})$/i);
  if (m) return `Gen ${Number(m[1])}`;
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
    items = Object.entries(raw).map(([k, v]) => (v === true ? k : (typeof v === 'string' ? v : '')));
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
    input.forEach((item) => normalizeGensList(item).forEach((tag) => merged.push(tag)));
  } else if (input && typeof input === 'object') {
    Object.values(input.pics || {}).forEach((p) => normalizeGensList(p?.gens).forEach((tag) => merged.push(tag)));
    Object.values(input.accounts || {}).forEach((a) => normalizeGensList(a?.gens).forEach((tag) => merged.push(tag)));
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
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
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

function getSelfAccountGens() {
  const accGens = normalizeGensList(state.accountGens || []);
  const picGens = normalizeGensList(
    state.memberPic?.gens || (state.linkedPicId ? state.pics?.[state.linkedPicId]?.gens : null) || []
  );
  return normalizeGensList([...accGens, ...picGens]);
}

function canManageUangKas() {
  if (!state.isAdmin || !state.user || state.accountStatus === 'deactive') return false;
  if (isMasterUser()) return true;
  if (isCaBphUser() || isMemberUser() || isExBphUser()) return false;
  return hasPermission('uangKasWrite');
}

function canViewUangKasLedger() {
  if (!state.user || state.accountStatus === 'deactive') return false;
  if (isMasterUser()) return true;
  if (isExBphUser()) return getSelfAccountGens().length > 0;
  if (state.isAdmin && !isCaBphUser()) return hasPermission('uangKasRead') || hasPermission('uangKasWrite');
  return false;
}

// Strict guard: BPH/Master/Admin/Ex-BPH NEVER submit PIC payment requests; ONLY Member or Ca-BPH linked to a PIC
function canSubmitOwnUangKasPayment() {
  if (!state.user || state.accountStatus === 'deactive' || !state.linkedPicId) return false;
  if (isMasterUser() || isBphUser() || isExBphUser()) return false;
  if (state.isAdmin && !isCaBphUser()) return false;
  return isMemberUser() || isCaBphUser();
}

function parseGenNumber(genTag) {
  const m = String(genTag || '').match(/^gen\s+(\d+)$/i);
  return m ? Number(m[1]) : null;
}

function getAllowedUangKasGens(allGens = [], activeGen = 'Gen 14') {
  const normActive = normalizeGenTag(activeGen) || 'Gen 14';
  const merged = normalizeGensList([...(Array.isArray(allGens) ? allGens : []), normActive]);
  if (isMasterUser() || (state.isAdmin && !isBphUser() && !isCaBphUser())) {
    return merged;
  }
  if (isBphUser()) {
    const activeNum = parseGenNumber(normActive);
    return merged.filter((g) => {
      const n = parseGenNumber(g);
      return activeNum === null || n === null || n <= activeNum;
    });
  }
  if (isExBphUser()) {
    return getSelfAccountGens();
  }
  const own = getSelfAccountGens();
  if (own.includes(normActive)) return [normActive];
  return own.length > 0 ? [own[own.length - 1]] : [normActive];
}

function canManageReguler() {
  if (!state.isAdmin || !state.user || state.accountStatus === 'deactive') return false;
  if (isMasterUser()) return true;
  if (isCaBphUser() || isMemberUser() || isExBphUser()) return false;
  return hasPermission('picSchedulesWrite');
}

function canViewRegulerRecap() {
  if (!state.isAdmin || !state.user || state.accountStatus === 'deactive') return false;
  if (isMasterUser()) return true;
  if (isCaBphUser() || isMemberUser() || isExBphUser()) return false;
  return hasPermission('picSchedulesRead');
}

function detectLatestGenTag(input = {}) {
  const collected = [];
  if (Array.isArray(input)) {
    input.forEach((item) => normalizeGensList(item).forEach((tag) => collected.push(tag)));
  } else if (input && typeof input === 'object') {
    Object.values(input.pics || {}).forEach((p) => {
      if (p && p.active !== false) normalizeGensList(p.gens).forEach((tag) => collected.push(tag));
    });
    Object.values(input.accounts || {}).forEach((a) => {
      if (a && a.status !== 'deactive') normalizeGensList(a.gens).forEach((tag) => collected.push(tag));
    });
  }
  const unique = normalizeGensList(collected);
  let bestTag = '';
  let bestNum = -1;
  unique.forEach((tag) => {
    const n = parseGenNumber(tag);
    if (n !== null && n > bestNum) {
      bestNum = n;
      bestTag = tag;
    }
  });
  return bestTag || unique[unique.length - 1] || '';
}

function resolveRegulerActiveGen(config = {}, dataSources = {}) {
  const manual = normalizeGenTag(config?.targetGen);
  if (manual) return manual;
  const autoDetected = detectLatestGenTag(dataSources);
  if (autoDetected) return autoDetected;
  return normalizeGenTag(config?.effectiveGen) || '';
}

function canAccessMemberReguler(activeGen) {
  const target = normalizeGenTag(activeGen);
  if (!target || !state.user || state.accountStatus === 'deactive') return false;
  return getSelfAccountGens().includes(target);
}

// Edufair access helpers:
// - Ex-BPH: NO access
// - Ca-BPH: view List Edufair + self-assign only (requires edufairRead)
// - BPH: List Edufair + BS Edufair (requires edufairWrite to manage; NO delete, NO Absen Edufair)
// - Admin & Master: full access including delete & Absen Edufair + edit attendance (Admin respects edufairRead/Write)
function isAdminOrMaster() {
  if (!state.user || state.accountStatus === 'deactive') return false;
  if (isMasterUser()) return true;
  return Boolean(state.isAdmin && !isBphUser() && !isCaBphUser() && !isExBphUser() && !isMemberUser());
}

function canAccessEdufair() {
  if (!state.user || state.accountStatus === 'deactive') return false;
  if (isMasterUser()) return true;
  if (isExBphUser() || isMemberUser()) return false;
  if (isAdminOrMaster() || isBphUser() || isCaBphUser()) {
    return hasPermission('edufairRead') || hasPermission('edufairWrite');
  }
  return false;
}

function canManageEdufair() {
  if (!state.user || state.accountStatus === 'deactive') return false;
  if (isMasterUser()) return true;
  if (isAdminOrMaster() || isBphUser()) {
    return hasPermission('edufairWrite');
  }
  return false;
}

function canDeleteEdufair() {
  if (isMasterUser()) return true;
  return isAdminOrMaster() && hasPermission('edufairWrite');
}

function canViewAbsenEdufair() {
  if (isMasterUser()) return true;
  return isAdminOrMaster() && (hasPermission('edufairRead') || hasPermission('edufairWrite'));
}

function canSelfAssignEdufair() {
  if (!state.user || state.accountStatus === 'deactive' || !state.linkedPicId) return false;
  return (isBphUser() || isCaBphUser()) && (hasPermission('edufairRead') || hasPermission('edufairWrite'));
}

function resolveDefaultBankAccountName(pic, profile) {
  const explicit = String(profile?.bankAccountName || '').trim();
  if (explicit) return explicit;
  const gens = normalizeGensList(pic?.gens || []);
  if (gens.includes('Gen 14')) return String(pic?.name || '').trim();
  return '';
}

function isApplicantUser() {
  return Boolean(
    state.isApplicant &&
    state.user &&
    !state.isMaster &&
    !state.isAdmin &&
    !state.isMember &&
    state.accountRole === 'applicant'
  );
}

function canAccessRecruitment() {
  if (!state.user || state.accountStatus === 'deactive' || isApplicantUser()) return false;
  if (isMasterUser()) return true;
  return state.permissions?.recruitmentRead === true || state.permissions?.recruitmentWrite === true;
}

function canManageRecruitment() {
  if (!state.user || state.accountStatus === 'deactive' || isApplicantUser()) return false;
  if (isMasterUser()) return true;
  return state.permissions?.recruitmentWrite === true;
}

export {
  GEN_PRESET_OPTIONS,
  PERMISSION_GROUPS,
  ALL_PERMISSION_KEYS,
  getFullPermissions,
  getDefaultPermissionsForNewAccount,
  getDefaultPermissionsForRole,
  getMemberDefaultPermissions,
  getExBphDefaultPermissions,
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
  getSelfAccountGens,
  canManageUangKas,
  canViewUangKasLedger,
  canSubmitOwnUangKasPayment,
  getAllowedUangKasGens,
  canManageReguler,
  canViewRegulerRecap,
  detectLatestGenTag,
  resolveRegulerActiveGen,
  canAccessMemberReguler,
  isAdminOrMaster,
  canAccessEdufair,
  canManageEdufair,
  canDeleteEdufair,
  canViewAbsenEdufair,
  canSelfAssignEdufair,
  isApplicantUser,
  canAccessRecruitment,
  canManageRecruitment,
  resolveDefaultBankAccountName,
  getLegacyFallbackPermissions,
  normalizePermissions,
  isMasterUser,
  isBphUser,
  isKoorUser,
  isCaBphUser,
  isMemberUser,
  isExBphUser,
  canAccessSelfPortal,
  hasPermission,
  hasAnyPermission,
  sanitizePublicLabel,
  getDefaultLegacyLabel,
  getActorLabel,
  getPermissionLabel,
  logAccountActivity
};
