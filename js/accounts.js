import {
  LEGACY_KNOWN_ACCOUNTS,
  MASTER_UID,
  createUserWithEmailAndPassword,
  db,
  deleteApp,
  firebaseConfig,
  get,
  getAuth,
  inMemoryPersistence,
  initializeApp,
  limitToLast,
  onValue,
  orderByChild,
  query,
  ref,
  setPersistence,
  signOut,
  update
} from './firebase.js';
import { state } from './state.js';
import {
  ALL_PERMISSION_KEYS,
  GEN_PRESET_OPTIONS,
  PERMISSION_GROUPS,
  encodeEmailIndexKey,
  getAvailableGenOptions,
  getCaBphDefaultPermissions,
  getDefaultPermissionsForNewAccount,
  getDefaultPermissionsForRole,
  getMemberDefaultPermissions,
  getPermissionLabel,
  getPrimaryGenSortValue,
  isMasterUser,
  logAccountActivity,
  normalizeAccountRole,
  normalizeEmail,
  normalizeGensList,
  normalizePermissions,
  renderGenBadgesHtml,
  renderRoleBadgeHtml,
  resolveAccountRole,
  sanitizePublicLabel
} from './permissions.js';
import {
  escapeHtml,
  formatDateTimeReadable,
  handleWriteError,
  openConfirm,
  parseDelimitedMatrix,
  serverNow,
  showToast,
  unsubscribeKey
} from './utils.js';
import {
  bindDropzone,
  icon,
  renderGenCheckboxGroup
} from './ui-kit.js';
import {
  navigateTo,
  scheduleRender
} from './main.js';

// ==================== MASTER-ONLY SUBSCRIPTIONS ====================
function unsubscribeMasterAccounts() {
  unsubscribeKey('managedAccountsUnsub');
  unsubscribeKey('managedPermissionsUnsub');
  state.managedAccounts = {};
  state.managedPermissions = {};
  state.managedAccountsLoaded = false;
  unsubscribeMasterAccountLogs();
}

function ensureMasterAccountsSubscribed() {
  if (!isMasterUser()) return;
  if (!state.managedAccountsUnsub) {
    state.managedAccountsUnsub = onValue(
      ref(db, 'userAccounts'),
      (snap) => {
        state.managedAccounts = snap.val() || {};
        state.managedAccountsLoaded = true;
        scheduleRender();
      },
      (err) => {
        state.managedAccountsLoaded = true;
        console.warn('userAccounts read error:', err?.code || err?.message);
        scheduleRender();
      }
    );
  }
  if (!state.managedPermissionsUnsub) {
    state.managedPermissionsUnsub = onValue(
      ref(db, 'userPermissions'),
      (snap) => {
        state.managedPermissions = snap.val() || {};
        scheduleRender();
      },
      (err) => {
        console.warn('userPermissions read error:', err?.code || err?.message);
        scheduleRender();
      }
    );
  }
}

function unsubscribeMasterAccountLogs() {
  unsubscribeKey('accountLogsUnsub');
  state.accountLogs = [];
  state.accountLogsLoading = false;
}

function ensureMasterAccountLogsSubscribed() {
  if (!isMasterUser()) return;
  if (state.accountLogsUnsub) return;
  state.accountLogsLoading = true;
  const logsQuery = query(
    ref(db, 'accountLogs'),
    orderByChild('ts'),
    limitToLast(100)
  );
  state.accountLogsUnsub = onValue(
    logsQuery,
    (snap) => {
      const raw = snap.val() || {};
      const list = Object.entries(raw).map(([id, item]) => ({
        id,
        ...(item || {})
      }));
      list.sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
      state.accountLogs = list.slice(0, 100);
      state.accountLogsLoading = false;
      scheduleRender();
    },
    (err) => {
      state.accountLogs = [];
      state.accountLogsLoading = false;
      console.warn('accountLogs read error:', err?.code || err?.message);
      scheduleRender();
    }
  );
}

function unmountAccountsView() {
  const el = document.getElementById('view-accounts');
  if (el) {
    if (el.innerHTML !== '') el.innerHTML = '';
    el.classList.add('d-none');
    delete el.dataset.mounted;
  }
  closeAddAccountModal();
  closeBulkAccountsModal();
  unsubscribeMasterAccountLogs();
}

function getManagedAccountList() {
  const raw = state.managedAccounts || {};
  return Object.entries(raw)
    .filter(([uid, acc]) => uid && uid !== MASTER_UID && acc && typeof acc === 'object')
    .map(([uid, acc]) => {
      const linkedPicId = String(acc.linkedPicId || '').trim();
      const picGens = linkedPicId && state.pics?.[linkedPicId]?.gens
        ? normalizeGensList(state.pics[linkedPicId].gens)
        : [];
      const gens = normalizeGensList([...normalizeGensList(acc.gens), ...picGens]);
      const role = resolveAccountRole(acc, uid);
      return {
        uid,
        email: String(acc.email || '').trim(),
        label: sanitizePublicLabel(acc.label, role === 'Master' ? 'Master' : role),
        role,
        linkedPicId,
        gens,
        status: acc.status === 'deactive' ? 'deactive' : 'active',
        createdAt: Number(acc.createdAt || 0),
        updatedAt: Number(acc.updatedAt || 0)
      };
    })
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
      const rank = { Admin: 0, BPH: 1, 'Ca-BPH': 2, 'Ex-BPH': 3, Member: 4 };
      const ra = rank[a.role] ?? 5;
      const rb = rank[b.role] ?? 5;
      if (ra !== rb) return ra - rb;
      return (a.label || a.email || a.uid).localeCompare(b.label || b.email || b.uid);
    });
}

function getUnsyncedLegacyAccounts() {
  const existing = state.managedAccounts || {};
  return LEGACY_KNOWN_ACCOUNTS.filter((item) => item.uid !== MASTER_UID && !existing[item.uid]);
}

function renderRoleBadge(role) {
  return renderRoleBadgeHtml(role);
}

// Fetch live /pics + /picProfiles map keyed by normalized studentEmail for Auto-Link
async function fetchStudentEmailToPicMap() {
  const [picsSnap, profilesSnap] = await Promise.all([
    get(ref(db, 'pics')),
    get(ref(db, 'picProfiles'))
  ]);
  const picsObj = picsSnap.val() || {};
  const profilesObj = profilesSnap.val() || {};
  const emailToPicId = new Map();
  Object.entries(profilesObj).forEach(([picId, prof]) => {
    if (!picsObj[picId] || !prof) return;
    const normEmail = normalizeEmail(prof.studentEmail);
    if (normEmail && !emailToPicId.has(normEmail)) {
      emailToPicId.set(normEmail, picId);
    }
  });
  return { emailToPicId, picsObj, profilesObj };
}

function getFilteredManagedAccounts() {
  const allAccounts = getManagedAccountList();
  const roleFilter = state.accountRoleFilter || 'all';
  const genFilter = state.accountGenFilter || 'all';
  const sortMode = state.accountSort || 'role';
  const q = (state.accountSearch || '').trim().toLowerCase();
  const filtered = allAccounts.filter((acc) => {
    if (roleFilter !== 'all' && acc.role !== roleFilter) return false;
    if (genFilter === '__none__') {
      if (acc.gens.length > 0) return false;
    } else if (genFilter !== 'all') {
      if (!acc.gens.includes(genFilter)) return false;
    }
    if (!q) return true;
    const picName = acc.linkedPicId && state.pics?.[acc.linkedPicId]?.name
      ? String(state.pics[acc.linkedPicId].name).toLowerCase()
      : '';
    return (
      acc.email.toLowerCase().includes(q) ||
      acc.label.toLowerCase().includes(q) ||
      acc.role.toLowerCase().includes(q) ||
      acc.uid.toLowerCase().includes(q) ||
      acc.gens.some((g) => g.toLowerCase().includes(q)) ||
      picName.includes(q)
    );
  });

  if (sortMode === 'gen-desc') {
    filtered.sort((a, b) => getPrimaryGenSortValue(b.gens, 'desc') - getPrimaryGenSortValue(a.gens, 'desc') || (a.label || a.email).localeCompare(b.label || b.email, 'id'));
  } else if (sortMode === 'gen-asc') {
    filtered.sort((a, b) => getPrimaryGenSortValue(a.gens, 'asc') - getPrimaryGenSortValue(b.gens, 'asc') || (a.label || a.email).localeCompare(b.label || b.email, 'id'));
  } else if (sortMode === 'az') {
    filtered.sort((a, b) => (a.label || a.email).localeCompare(b.label || b.email, 'id'));
  }

  return { allAccounts, filtered };
}

function renderAccountsListSectionHtml(allAccounts, filtered) {
  if (!state.managedAccountsLoaded) {
    return `
      <div class="bg-surface border border-line rounded-2xl p-10 text-center text-slate-400 text-sm">
        Memuat daftar akun...
      </div>
    `;
  }
  if (filtered.length === 0) {
    return `
      <div class="bg-surface border border-line rounded-2xl p-10 text-center">
        <p class="text-sm font-bold text-white">${allAccounts.length === 0 ? 'Belum Ada Akun Terdaftar' : 'Tidak Ada Akun yang Cocok'}</p>
        <p class="text-xs text-slate-400 mt-1.5">
          ${allAccounts.length === 0
            ? 'Tambahkan akun baru menggunakan tombol "Tambah Akun Baru" atau "Bulk Create Akun".'
            : 'Coba ubah filter role, filter Gen, atau kata kunci pencarian Anda.'}
        </p>
      </div>
    `;
  }

  const visibleLimit = Math.max(40, Number(state.accountsVisibleLimit) || 40);
  const visible = filtered.slice(0, visibleLimit);
  const remaining = filtered.length - visible.length;

  return `
    <div class="space-y-3">
      <div class="bg-surface border border-line rounded-2xl overflow-hidden">
        <div class="hidden sm:grid grid-cols-12 gap-3 px-4 sm:px-5 py-2.5 bg-canvas/70 border-b border-line text-[11px] font-bold uppercase tracking-wider text-slate-400">
          <div class="col-span-5">Nama, Email &amp; Tautan</div>
          <div class="col-span-3">Role &amp; Gen</div>
          <div class="col-span-2">Status</div>
          <div class="col-span-2 text-right">Aksi</div>
        </div>
        <div class="divide-y divide-line/80">
          ${visible.map((acc) => {
            const isActive = acc.status === 'active';
            const statusBadge = isActive
              ? `<span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-emerald-500/15 text-emerald-300 border border-emerald-500/40"><span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>Active</span>`
              : `<span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-red-500/15 text-red-300 border border-red-500/40"><span class="w-1.5 h-1.5 rounded-full bg-red-400"></span>Deactive</span>`;
            const linkedPicName = acc.linkedPicId ? (state.pics?.[acc.linkedPicId]?.name || '') : '';
            const linkStatusHtml = acc.linkedPicId
              ? `<span class="text-emerald-400 font-semibold shrink-0" title="${escapeHtml(linkedPicName ? `Terhubung PIC: ${linkedPicName}` : `PIC ID: ${acc.linkedPicId}`)}">&#10003; PIC Tertaut</span>`
              : `<span class="text-slate-500 shrink-0">Belum Tertaut</span>`;
            return `
              <div class="px-4 sm:px-5 py-2.5 grid grid-cols-1 sm:grid-cols-12 gap-2 sm:gap-3 items-center hover:bg-elevated/40 transition-colors" title="UID: ${escapeHtml(acc.uid)}">
                <div class="sm:col-span-5 min-w-0">
                  <div class="text-sm sm:text-[15px] font-bold text-white truncate leading-snug">${escapeHtml(acc.label || acc.email || '(Tanpa Nama)')}</div>
                  <div class="flex items-center gap-1.5 mt-0.5 text-[11px] text-slate-400 min-w-0">
                    <span class="truncate">${escapeHtml(acc.email || '(Email tidak tersedia)')}</span>
                    <span class="text-slate-600 shrink-0">&bull;</span>
                    ${linkStatusHtml}
                  </div>
                </div>
                <div class="sm:col-span-3 min-w-0 flex items-center gap-1.5 flex-nowrap overflow-hidden">
                  <span class="shrink-0">${renderRoleBadge(acc.role)}</span>
                  ${acc.gens.length > 0 ? `<span class="flex items-center gap-1 flex-nowrap shrink-0">${renderGenBadgesHtml(acc.gens.slice(0, 3), { compact: true })}</span>` : ''}
                </div>
                <div class="sm:col-span-2 flex items-center gap-2">
                  <span class="sm:hidden text-[11px] text-slate-400">Status:</span>
                  ${statusBadge}
                </div>
                <div class="sm:col-span-2 flex sm:justify-end">
                  <button type="button" data-action="open-account-detail" data-uid="${escapeHtml(acc.uid)}"
                    class="w-full sm:w-auto px-3 py-1.5 rounded-lg bg-elevated hover:bg-amber-500/15 hover:border-amber-400/50 hover:text-amber-200 border border-line-strong text-xs font-bold text-slate-100 transition-colors flex items-center justify-center gap-1">
                    <span>Detail Akun</span>
                    <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4">
                      <polyline points="9 18 15 12 9 6"></polyline>
                    </svg>
                  </button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
      ${remaining > 0 ? `
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400 pt-1">
          <span>Menampilkan 1–${visible.length} dari ${filtered.length} akun</span>
          <div class="flex items-center gap-2">
            <button type="button" data-action="accounts-load-more"
              class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-xs font-bold text-slate-200 transition-colors">
              Tampilkan +${Math.min(40, remaining)} (${remaining} tersisa)
            </button>
            <button type="button" data-action="accounts-load-more" data-all="1"
              class="px-3 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/40 text-xs font-bold text-amber-200 transition-colors">
              Lihat Semua (${filtered.length})
            </button>
          </div>
        </div>
      ` : ''}
    </div>
  `;
}

// ==================== 1. MAIN VIEW: ACCOUNT MANAGEMENT (READ-ONLY LIST) ====================
function renderAccountsView() {
  const viewEl = document.getElementById('view-accounts');
  if (!viewEl || !isMasterUser() || state.view !== 'accounts') {
    if (viewEl && state.view !== 'account-detail' && state.view !== 'account-logs') {
      unmountAccountsView();
    }
    return;
  }

  ensureMasterAccountsSubscribed();
  unsubscribeMasterAccountLogs();
  viewEl.classList.remove('d-none');

  const roleFilter = state.accountRoleFilter || 'all';
  const genFilter = state.accountGenFilter || 'all';
  const sortMode = state.accountSort || 'role';
  const availableGens = getAvailableGenOptions({ pics: state.pics, accounts: state.managedAccounts });
  const { allAccounts, filtered } = getFilteredManagedAccounts();

  const activeCount = allAccounts.filter((a) => a.status === 'active').length;
  const memberCount = allAccounts.filter((a) => a.role === 'Member').length;
  const exBphCount = allAccounts.filter((a) => a.role === 'Ex-BPH').length;
  const cabphCount = allAccounts.filter((a) => a.role === 'Ca-BPH').length;
  const bphCount = allAccounts.filter((a) => a.role === 'BPH').length;
  const adminCount = allAccounts.filter((a) => a.role === 'Admin').length;
  const unsyncedLegacy = state.managedAccountsLoaded ? getUnsyncedLegacyAccounts() : [];

  const legacyBannerHtml = unsyncedLegacy.length > 0
    ? `
      <div class="rounded-2xl bg-amber-500/10 border border-amber-400/40 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div class="min-w-0">
          <div class="text-xs font-extrabold uppercase tracking-wider text-amber-300">Deteksi Akun Eksisting Belum Terdaftar di Database</div>
          <p class="text-xs sm:text-sm text-slate-300 mt-1">
            Ditemukan <strong>${unsyncedLegacy.length} akun lama</strong> (${unsyncedLegacy.map((a) => escapeHtml(a.email)).join(', ')}) yang belum masuk daftar manajemen. Sinkronkan agar label &amp; izinnya bisa diatur dari sini.
          </p>
        </div>
        <button type="button" data-action="sync-legacy-accounts" class="shrink-0 px-4 py-2 rounded-lg bg-amber-400 hover:bg-amber-300 text-slate-950 text-xs sm:text-sm font-extrabold transition-colors">
          Sinkronkan Akun Lama
        </button>
      </div>
    `
    : '';

  const listHtml = renderAccountsListSectionHtml(allAccounts, filtered);

  viewEl.innerHTML = `
    <div class="space-y-6">
      <!-- Header -->
      <div class="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-amber-500/15 border border-amber-400/40 text-amber-300 text-[11px] font-bold uppercase tracking-wider mb-2">
            <span class="w-1.5 h-1.5 rounded-full bg-amber-400"></span>
            Mode Master &bull; Kontrol Penuh
          </div>
          <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">Account Management</h1>
          <p class="text-sm text-slate-400 mt-1">
            Kelola akun <strong class="role-text-member">Member (PIC)</strong>, <strong class="role-text-exbph">Ex-BPH</strong>, <strong class="role-text-cabph">Ca-BPH</strong>, <strong class="role-text-bph">BPH</strong> &amp; <strong class="role-text-admin">Admin</strong>
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <button type="button" data-action="open-add-account"
            class="px-4 py-2.5 rounded-lg bg-amber-400 hover:bg-amber-300 text-slate-950 text-xs sm:text-sm font-extrabold transition-colors flex items-center gap-2 shadow-sm">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
              <line x1="12" y1="5" x2="12" y2="19"></line>
              <line x1="5" y1="12" x2="19" y2="12"></line>
            </svg>
            <span>Tambah Akun Baru</span>
          </button>

          <button type="button" data-action="open-bulk-accounts"
            class="px-4 py-2.5 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/50 text-brand-soft hover:text-white text-xs sm:text-sm font-bold transition-colors flex items-center gap-2">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
              <circle cx="9" cy="7" r="4"></circle>
              <path d="M23 21v-2a4 4 0 0 0-3-3.87"></path>
              <path d="M16 3.13a4 4 0 0 1 0 7.75"></path>
            </svg>
            <span>Bulk Create Akun</span>
          </button>

          <button id="btn-sync-pic-accounts" type="button" data-action="sync-pic-accounts"
            class="px-3.5 py-2.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 hover:text-white text-xs sm:text-sm font-bold transition-colors flex items-center gap-2">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="23 4 23 10 17 10"></polyline>
              <polyline points="1 20 1 14 7 14"></polyline>
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
            </svg>
            <span>Sync / Migrasi Data PIC</span>
          </button>

          <button type="button" data-action="open-account-logs"
            class="px-3.5 py-2.5 rounded-lg bg-surface hover:bg-elevated border border-line-strong text-xs sm:text-sm font-semibold text-slate-200 hover:text-white transition-colors flex items-center gap-2">
            <svg class="w-4 h-4 text-amber-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
              <polyline points="14 2 14 8 20 8"></polyline>
              <line x1="16" y1="13" x2="8" y2="13"></line>
              <line x1="16" y1="17" x2="8" y2="17"></line>
            </svg>
            <span>Log Account</span>
          </button>
        </div>
      </div>

      <!-- Summary Counters -->
      <div class="grid gap-3 sm:gap-4" style="grid-template-columns: repeat(auto-fit, minmax(145px, 1fr));">
        <div class="bg-surface border border-line rounded-xl p-4">
          <div class="text-[11px] sm:text-xs font-semibold uppercase tracking-wider text-slate-400">Total Akun</div>
          <div class="font-mono text-2xl sm:text-3xl font-extrabold text-white mt-1 tabular-nums">${allAccounts.length}</div>
        </div>
        <div class="bg-surface border border-line rounded-xl p-4">
          <div class="text-[11px] sm:text-xs font-semibold uppercase tracking-wider text-slate-400">Active</div>
          <div class="font-mono text-2xl sm:text-3xl font-extrabold text-emerald-400 mt-1 tabular-nums">${activeCount}</div>
        </div>
      </div>

      <!-- Search, Role, Gen & Sort Filters -->
      <div class="space-y-2.5">
        <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div class="flex flex-col sm:flex-row sm:items-center gap-2.5 flex-1 min-w-0">
            <div class="relative w-full sm:max-w-sm shrink-0">
              <input id="accounts-search-input" type="text" value="${escapeHtml(state.accountSearch || '')}"
                placeholder="Cari email, nama/label, Gen, atau PIC..."
                class="w-full px-3.5 py-2.5 rounded-xl bg-surface border border-line focus:border-amber-400 focus:outline-none text-sm text-white placeholder-slate-500" />
            </div>
            <div class="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0 sm:flex-wrap">
              ${[
                { key: 'all', label: `Semua (${allAccounts.length})` },
                { key: 'Admin', label: `Admin (${adminCount})` },
                { key: 'BPH', label: `BPH (${bphCount})` },
                { key: 'Ca-BPH', label: `Ca-BPH (${cabphCount})` },
                { key: 'Ex-BPH', label: `Ex-BPH (${exBphCount})` },
                { key: 'Member', label: `Member (${memberCount})` }
              ].map((f) => `
                <button type="button" data-action="accounts-role-filter" data-role="${f.key}"
                  class="px-3 py-2 rounded-lg border text-xs font-bold whitespace-nowrap shrink-0 transition-colors ${
                    roleFilter === f.key
                      ? 'bg-amber-500/15 border-amber-400/60 text-amber-200'
                      : 'bg-surface border-line text-slate-400 hover:text-white hover:border-line-strong'
                  }">
                  ${escapeHtml(f.label)}
                </button>
              `).join('')}
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-2 shrink-0">
            <select id="accounts-gen-filter" aria-label="Filter Gen Akun"
              class="px-3 py-2 rounded-xl bg-surface border border-line hover:border-line-strong focus:border-amber-400 focus:outline-none text-xs font-semibold text-slate-200">
              <option value="all"${genFilter === 'all' ? ' selected' : ''}>Semua Gen</option>
              ${availableGens.map((g) => `<option value="${escapeHtml(g)}"${genFilter === g ? ' selected' : ''}>${escapeHtml(g)}</option>`).join('')}
              <option value="__none__"${genFilter === '__none__' ? ' selected' : ''}>Tanpa Tag Gen</option>
            </select>
            <select id="accounts-sort-select" aria-label="Urutkan Akun"
              class="px-3 py-2 rounded-xl bg-surface border border-line hover:border-line-strong focus:border-amber-400 focus:outline-none text-xs font-semibold text-slate-200">
              <option value="role"${sortMode === 'role' ? ' selected' : ''}>Urutkan: Role &amp; Status</option>
              <option value="gen-desc"${sortMode === 'gen-desc' ? ' selected' : ''}>Urutkan: Gen Terbaru</option>
              <option value="gen-asc"${sortMode === 'gen-asc' ? ' selected' : ''}>Urutkan: Gen Terlama</option>
              <option value="az"${sortMode === 'az' ? ' selected' : ''}>Urutkan: Nama A–Z</option>
            </select>
          </div>
        </div>
        <p id="accounts-count-label" class="text-xs text-slate-400">
          Menampilkan ${filtered.length} dari ${allAccounts.length} akun &bull; Akun Master terlindungi permanen.
        </p>
      </div>

      ${legacyBannerHtml}

      <div id="accounts-list-mount">
        ${listHtml}
      </div>
    </div>
  `;

  const updateAccountsListOnly = () => {
    const { allAccounts: curAll, filtered: curFiltered } = getFilteredManagedAccounts();
    const countEl = document.getElementById('accounts-count-label');
    if (countEl) {
      countEl.textContent = `Menampilkan ${curFiltered.length} dari ${curAll.length} akun • Akun Master terlindungi permanen.`;
    }
    const mountEl = document.getElementById('accounts-list-mount');
    if (mountEl) {
      mountEl.innerHTML = renderAccountsListSectionHtml(curAll, curFiltered);
    }
  };

  const listMountEl = document.getElementById('accounts-list-mount');
  if (listMountEl) {
    listMountEl.addEventListener('click', (e) => {
      const btn = e.target?.closest?.('[data-action="accounts-load-more"]');
      if (!btn) return;
      const loadAll = btn.dataset.all === '1';
      state.accountsVisibleLimit = loadAll
        ? Math.max(40, getManagedAccountList().length)
        : (Number(state.accountsVisibleLimit) || 40) + 40;
      updateAccountsListOnly();
    });
  }

  const searchInput = document.getElementById('accounts-search-input');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      state.accountSearch = e.target.value;
      state.accountsVisibleLimit = 40;
      updateAccountsListOnly();
    });
  }
  const genSelect = document.getElementById('accounts-gen-filter');
  if (genSelect) {
    genSelect.addEventListener('change', (e) => {
      state.accountGenFilter = e.target.value || 'all';
      state.accountsVisibleLimit = 40;
      renderAccountsView();
    });
  }
  const sortSelect = document.getElementById('accounts-sort-select');
  if (sortSelect) {
    sortSelect.addEventListener('change', (e) => {
      state.accountSort = e.target.value || 'role';
      state.accountsVisibleLimit = 40;
      renderAccountsView();
    });
  }
}

// ==================== 2. SUB-VIEW: DETAIL AKUN (LABEL, SWITCHES, ACTIVE/DEACTIVE) ====================
function renderAccountDetailView() {
  const viewEl = document.getElementById('view-accounts');
  const uid = state.selectedAccountUid;
  if (!viewEl || !isMasterUser() || state.view !== 'account-detail') return;

  if (!uid || uid === MASTER_UID) {
    showToast('Akun Master tidak dapat diubah melalui UI.', 'warning');
    navigateTo('accounts');
    return;
  }

  ensureMasterAccountsSubscribed();
  unsubscribeMasterAccountLogs();
  viewEl.classList.remove('d-none');

  if (!state.managedAccountsLoaded) {
    viewEl.innerHTML = `<div class="bg-surface border border-line rounded-2xl p-10 text-center text-slate-400 text-sm">Memuat detail akun...</div>`;
    return;
  }

  const acc = state.managedAccounts?.[uid];
  if (!acc) {
    viewEl.innerHTML = `
      <div class="space-y-4">
        <button type="button" data-action="back-to-accounts" class="px-3.5 py-2 rounded-lg bg-surface hover:bg-elevated border border-line text-xs font-semibold text-slate-200 transition-colors">
          &larr; Kembali ke Account Management
        </button>
        <div class="bg-surface border border-line rounded-2xl p-10 text-center">
          <p class="text-sm font-bold text-white">Akun Tidak Ditemukan</p>
          <p class="text-xs text-slate-400 mt-1">UID <span class="font-mono">${escapeHtml(uid)}</span> belum terdaftar di database.</p>
        </div>
      </div>
    `;
    return;
  }

  const isActive = acc.status !== 'deactive';
  const currentRole = resolveAccountRole(acc, uid);
  const currentLabel = sanitizePublicLabel(acc.label, currentRole === 'Master' ? 'Master' : currentRole);
  const linkedPicId = String(acc.linkedPicId || '').trim();
  const linkedPicObj = linkedPicId ? state.pics?.[linkedPicId] : null;
  const currentGens = normalizeGensList([
    ...normalizeGensList(acc.gens),
    ...normalizeGensList(linkedPicObj?.gens)
  ]);
  const genChoices = normalizeGensList([
    ...getAvailableGenOptions({ pics: state.pics, accounts: state.managedAccounts }),
    ...currentGens
  ]);
  const perms = normalizePermissions(state.managedPermissions?.[uid], uid);
  const enabledCount = ALL_PERMISSION_KEYS.filter((k) => perms[k]).length;

  const statusBadge = isActive
    ? `<span class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold uppercase tracking-wider bg-emerald-500/15 text-emerald-300 border border-emerald-500/40"><span class="w-2 h-2 rounded-full bg-emerald-400"></span>Active</span>`
    : `<span class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold uppercase tracking-wider bg-red-500/15 text-red-300 border border-red-500/40"><span class="w-2 h-2 rounded-full bg-red-400"></span>Deactive</span>`;

  const permissionGroupsHtml = PERMISSION_GROUPS.map((group) => `
    <div class="bg-surface border border-line rounded-2xl overflow-hidden">
      <div class="px-5 py-3.5 bg-canvas/70 border-b border-line flex items-center justify-between gap-3">
        <div>
          <h3 class="text-sm font-extrabold text-white">${escapeHtml(group.title)}</h3>
          <p class="text-xs text-slate-400 mt-0.5">${escapeHtml(group.description)}</p>
        </div>
        <span class="font-mono text-[10px] px-2 py-0.5 rounded bg-elevated border border-line text-slate-400 shrink-0">/${escapeHtml(group.node)}</span>
      </div>
      <div class="divide-y divide-line/70">
        ${group.items.map((item) => {
          const isOn = perms[item.key] === true;
          return `
            <div class="px-5 py-3.5 flex items-center justify-between gap-4">
              <div class="min-w-0">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="text-sm font-semibold ${isOn ? 'text-white' : 'text-slate-300'}">${escapeHtml(item.label)}</span>
                  <span class="px-1.5 py-0.5 rounded font-mono text-[10px] font-bold ${isOn ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/40' : 'bg-elevated text-slate-500 border border-line'}">${isOn ? 'ON' : 'OFF'}</span>
                </div>
                <p class="text-xs text-slate-400 mt-0.5 leading-relaxed">${escapeHtml(item.hint)}</p>
              </div>
              <button type="button" role="switch" aria-checked="${isOn ? 'true' : 'false'}"
                data-action="toggle-account-perm" data-uid="${escapeHtml(uid)}" data-perm-key="${escapeHtml(item.key)}"
                class="relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus:outline-none ${isOn ? 'bg-emerald-500 border-emerald-400' : 'bg-elevated border-line-strong'}"
                title="${isOn ? 'Matikan izin ini' : 'Aktifkan izin ini'}">
                <span class="inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${isOn ? 'translate-x-5' : 'translate-x-1'}"></span>
              </button>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `).join('');

  viewEl.innerHTML = `
    <div class="space-y-6">
      <!-- Top Back Bar -->
      <div class="flex flex-wrap items-center justify-between gap-3">
        <button type="button" data-action="back-to-accounts"
          class="px-3.5 py-2 rounded-lg bg-surface hover:bg-elevated border border-line text-xs sm:text-sm font-semibold text-slate-200 transition-colors flex items-center gap-1.5">
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
            <polyline points="15 18 9 12 15 6"></polyline>
          </svg>
          <span>Kembali ke Account Management</span>
        </button>

        <button type="button" data-action="open-account-logs"
          class="px-3.5 py-2 rounded-lg bg-surface hover:bg-elevated border border-line text-xs font-semibold text-slate-300 hover:text-white transition-colors">
          Lihat Log Account
        </button>
      </div>

      <!-- Account Identity Card -->
      <div class="bg-surface border ${isActive ? 'border-line' : 'border-red-700/70'} rounded-2xl p-5 sm:p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div class="space-y-1.5 min-w-0">
          <div class="flex items-center gap-2.5 flex-wrap">
            <h1 class="text-xl sm:text-2xl font-extrabold text-white break-all">${escapeHtml(acc.email || '(Email tidak tersedia)')}</h1>
            ${renderRoleBadge(currentRole)}
            ${statusBadge}
            ${currentGens.length > 0 ? renderGenBadgesHtml(currentGens) : ''}
          </div>
          <div class="text-xs text-slate-400 font-mono break-all">UID: ${escapeHtml(uid)}</div>
          <div class="text-xs text-slate-400 flex flex-wrap items-center gap-x-4 gap-y-1 pt-1">
            <span>Label Publik: <strong class="text-amber-300">${escapeHtml(currentLabel)}</strong></span>
            <span>Tautan PIC: ${linkedPicId
              ? `<strong class="text-emerald-300">${escapeHtml(linkedPicObj?.name || linkedPicId)}</strong> <span class="font-mono text-[10px] text-slate-500">(${escapeHtml(linkedPicId)})</span>`
              : `<span class="text-slate-500">Belum tertaut</span>`}
            </span>
            ${currentRole !== 'Member' ? `<span>Izin Aktif: <strong class="text-white">${enabledCount} / ${ALL_PERMISSION_KEYS.length}</strong></span>` : ''}
            ${acc.createdAt ? `<span>Terdaftar: ${escapeHtml(formatDateTimeReadable(acc.createdAt))}</span>` : ''}
          </div>
        </div>

        <!-- Active / Deactive Action Button -->
        <div class="shrink-0">
          ${isActive
            ? `<button type="button" data-action="toggle-account-status" data-uid="${escapeHtml(uid)}" data-next-status="deactive"
                class="w-full lg:w-auto px-4 py-2.5 rounded-xl bg-red-600/90 hover:bg-red-500 text-white text-sm font-extrabold transition-colors shadow-sm">
                Deactive Akun
              </button>`
            : `<button type="button" data-action="toggle-account-status" data-uid="${escapeHtml(uid)}" data-next-status="active"
                class="w-full lg:w-auto px-4 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-extrabold transition-colors shadow-sm">
                Active Akun
              </button>`}
        </div>
      </div>

      ${!isActive ? `
        <div class="rounded-xl bg-red-950/40 border border-red-700/60 px-4 py-3 text-xs sm:text-sm text-red-200">
          <strong>Akun sedang berstatus Deactive.</strong> Akun ini tidak dapat login maupun mengakses data server. Pengaturan switch hak akses di bawah tetap tersimpan aman dan otomatis berlaku kembali saat akun di-Active-kan.
        </div>
      ` : ''}

      <!-- Role, Public Identifier Label & Multi-Gen Editor -->
      <div class="bg-surface border border-line rounded-2xl p-5 space-y-3">
        <div>
          <h2 class="text-base font-extrabold text-white">Kategori Role, Label Publik &amp; Tag Gen</h2>
          <p class="text-xs text-slate-400 mt-0.5">
            Pilih <strong class="role-text-member">Member (PIC)</strong> (portal terbatas), <strong class="role-text-exbph">Ex-BPH</strong> (akses dasar Member, fee 75rb), <strong class="role-text-cabph">Ca-BPH</strong> (portal pribadi + kelola rundown &amp; Assign PIC + lihat Jadwal &amp; List PIC + API AI), <strong class="role-text-bph">BPH</strong> (akses operasional penuh + portal pribadi), atau <strong class="role-text-admin">Admin</strong> (akses penuh). Tag Gen mendukung multi-pilih agar riwayat Gen sebelumnya tetap tersimpan saat naik jabatan.
          </p>
        </div>
        <form id="form-account-label" data-uid="${escapeHtml(uid)}" class="space-y-3.5">
          <div class="flex flex-col sm:flex-row gap-2.5">
            <select id="input-account-role" class="sm:w-44 px-3.5 py-2.5 rounded-xl bg-canvas border border-line focus:border-amber-400 focus:outline-none text-sm font-semibold text-white">
              <option value="Member" ${currentRole === 'Member' ? 'selected' : ''}>Member (PIC)</option>
              <option value="Ex-BPH" ${currentRole === 'Ex-BPH' ? 'selected' : ''}>Ex-BPH</option>
              <option value="Ca-BPH" ${currentRole === 'Ca-BPH' ? 'selected' : ''}>Ca-BPH</option>
              <option value="BPH" ${currentRole === 'BPH' ? 'selected' : ''}>BPH</option>
              <option value="Admin" ${currentRole === 'Admin' ? 'selected' : ''}>Admin</option>
            </select>
            <input id="input-account-label" type="text" maxlength="60" required value="${escapeHtml(currentLabel)}"
              placeholder="Contoh: Nama PIC, Ca-BPH, BPH, Admin Utama"
              class="flex-1 px-3.5 py-2.5 rounded-xl bg-canvas border border-line focus:border-amber-400 focus:outline-none text-sm text-white placeholder-slate-500" />
            <button type="submit" class="px-5 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 text-sm font-extrabold transition-colors shrink-0">
              Simpan Perubahan
            </button>
          </div>

          <div class="pt-3 border-t border-line/70 space-y-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <label class="text-xs font-bold uppercase tracking-wider text-slate-300">Riwayat &amp; Tag Gen (Multi-Pilih)</label>
              <span class="text-[11px] text-slate-400">Otomatis tersinkron ke profil Data PIC yang tertaut.</span>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              ${renderGenCheckboxGroup(genChoices, currentGens, 'data-account-gen-cb')}
            </div>
            <div>
              <input id="input-account-gens-extra" type="text" maxlength="80"
                placeholder="Tambah Gen lain (opsional, pisah koma mis: Gen 11, Gen 16)"
                class="w-full sm:max-w-sm px-3 py-1.5 rounded-lg bg-canvas border border-line focus:border-amber-400 focus:outline-none text-xs text-white placeholder-slate-500" />
            </div>
          </div>
        </form>
      </div>

      ${currentRole === 'Member' ? `
        <div class="rounded-2xl bg-elevated/60 border border-slate-600 p-5 space-y-1.5">
          <div class="text-xs font-extrabold uppercase tracking-wider role-text-member">Portal Khusus Member (PIC)</div>
          <p class="text-xs sm:text-sm text-slate-300 leading-relaxed">
            Akun ber-role <strong>Member (PIC)</strong> secara otomatis hanya dapat mengakses <strong>Rundown Monitor (Read-Only, khusus event yang di-assign)</strong>, <strong>Profil &amp; Jadwal Saya</strong> (hanya milik <span class="font-mono text-white">${escapeHtml(linkedPicId || 'PIC tertaut')}</span>), dan <strong>Absensi &amp; Fee Saya</strong> (Read-Only). Jika ingin memberikan akses modul operasional, ubah Role menjadi <strong>Ca-BPH</strong>, <strong>BPH</strong>, atau <strong>Admin</strong>.
          </p>
        </div>
      ` : `
        <!-- Structured Permission Switches (Ca-BPH / BPH / Admin Role) -->
        <div class="space-y-4">
          <div>
            <h2 class="text-lg font-extrabold text-white">Kontrol Hak Akses per Modul</h2>
            <p class="text-xs text-slate-400 mt-0.5">Setiap perubahan switch langsung tersimpan real-time ke Firebase Realtime Database.</p>
          </div>
          <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
            ${permissionGroupsHtml}
          </div>
        </div>
      `}
    </div>
  `;

  const labelForm = document.getElementById('form-account-label');
  if (labelForm) {
    labelForm.addEventListener('submit', (e) => {
      e.preventDefault();
      saveAccountLabel(uid);
    });
  }
}

// ==================== 3. SUB-VIEW: LOG ACCOUNT (LAZY, LIMIT 100) ====================
function getLogCategoryBadge(category, action) {
  if (action === 'login_blocked' || action === 'forced_logout') {
    return `<span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider bg-red-500/15 text-red-300 border border-red-500/40">Blocked / Force Out</span>`;
  }
  if (category === 'auth') {
    return `<span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider bg-sky-500/15 text-sky-300 border border-sky-500/40">Auth</span>`;
  }
  if (category === 'account') {
    return `<span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider bg-amber-500/15 text-amber-300 border border-amber-500/40">Akun &amp; Akses</span>`;
  }
  if (category === 'rundown') {
    return `<span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider bg-brand/15 text-brand-soft border border-brand/40">Rundown</span>`;
  }
  if (category === 'pic') {
    return `<span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider bg-emerald-500/15 text-emerald-300 border border-emerald-500/40">PIC</span>`;
  }
  if (category === 'secret') {
    return `<span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider bg-orange-500/15 text-orange-300 border border-orange-500/40">Secret</span>`;
  }
  return `<span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider bg-elevated text-slate-300 border border-line">Sistem</span>`;
}

function renderAccountLogsView() {
  const viewEl = document.getElementById('view-accounts');
  if (!viewEl || !isMasterUser() || state.view !== 'account-logs') return;

  ensureMasterAccountsSubscribed();
  ensureMasterAccountLogsSubscribed();
  viewEl.classList.remove('d-none');

  const filter = state.accountLogsFilter || 'all';
  const logs = state.accountLogs || [];
  const filtered = filter === 'all'
    ? logs
    : logs.filter((item) => item.category === filter);

  const filterTabs = [
    { key: 'all', label: `Semua (${logs.length})` },
    { key: 'auth', label: 'Auth' },
    { key: 'account', label: 'Akun & Akses' },
    { key: 'rundown', label: 'Rundown' },
    { key: 'pic', label: 'PIC' },
    { key: 'secret', label: 'Secret' }
  ];

  const rowsHtml = state.accountLogsLoading
    ? `<div class="p-10 text-center text-sm text-slate-400">Memuat 100 aktivitas terbaru...</div>`
    : filtered.length === 0
      ? `<div class="p-10 text-center text-sm text-slate-400">Belum ada catatan aktivitas pada filter ini.</div>`
      : `
        <div class="divide-y divide-line/70">
          ${filtered.map((log) => `
            <div class="px-4 sm:px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 hover:bg-elevated/30 transition-colors">
              <div class="min-w-0 space-y-1">
                <div class="flex items-center gap-2 flex-wrap">
                  ${getLogCategoryBadge(log.category, log.action)}
                  <span class="text-xs font-bold text-white">${escapeHtml(log.label || 'Admin')}</span>
                  ${log.email ? `<span class="text-xs text-slate-400 truncate">(${escapeHtml(log.email)})</span>` : ''}
                </div>
                <div class="text-xs sm:text-sm text-slate-200 leading-relaxed">${escapeHtml(log.detail || log.action || '-')}</div>
              </div>
              <div class="font-mono text-[11px] text-slate-400 shrink-0 sm:text-right">
                ${log.ts ? escapeHtml(formatDateTimeReadable(log.ts)) : '-'}
              </div>
            </div>
          `).join('')}
        </div>
      `;

  viewEl.innerHTML = `
    <div class="space-y-5">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <button type="button" data-action="back-to-accounts"
          class="px-3.5 py-2 rounded-lg bg-surface hover:bg-elevated border border-line text-xs sm:text-sm font-semibold text-slate-200 transition-colors flex items-center gap-1.5">
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
            <polyline points="15 18 9 12 15 6"></polyline>
          </svg>
          <span>Kembali ke Account Management</span>
        </button>

        <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-surface border border-line text-[11px] text-slate-400">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-live-dot"></span>
          Maks. 100 aktivitas terbaru (hemat kuota)
        </span>
      </div>

      <div>
        <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">Log Account</h1>
        <p class="text-sm text-slate-400 mt-1">
          Riwayat aktivitas login, logout, upaya login akun nonaktif, perubahan izin oleh Master, serta aksi utama aplikasi.
        </p>
      </div>

      <!-- Filter Pills -->
      <div class="flex flex-wrap items-center gap-2">
        ${filterTabs.map((t) => `
          <button type="button" data-action="account-logs-filter" data-filter="${t.key}"
            class="px-3 py-1.5 rounded-lg border text-xs font-bold transition-colors ${
              filter === t.key
                ? 'bg-amber-500/15 border-amber-400/60 text-amber-200'
                : 'bg-surface border-line text-slate-400 hover:text-white hover:border-line-strong'
            }">
            ${escapeHtml(t.label)}
          </button>
        `).join('')}
      </div>

      <div class="bg-surface border border-line rounded-2xl overflow-hidden">
        ${rowsHtml}
      </div>
    </div>
  `;
}

// ==================== 4. MODAL: TAMBAH AKUN BARU (SECONDARY FIREBASE APP) ====================
function closeAddAccountModal() {
  const root = document.getElementById('modal-add-account-root');
  if (root) root.innerHTML = '';
}

function openAddAccountModal() {
  if (!isMasterUser()) return;
  const root = document.getElementById('modal-add-account-root');
  if (!root) return;

  const defaultPerms = getDefaultPermissionsForNewAccount();
  const permCheckboxesHtml = PERMISSION_GROUPS.map((group) => `
    <div class="rounded-xl bg-canvas/80 border border-line p-3 space-y-2">
      <div class="text-xs font-extrabold text-slate-200">${escapeHtml(group.title)}</div>
      <div class="space-y-1.5">
        ${group.items.map((item) => `
          <label class="flex items-start gap-2.5 cursor-pointer text-xs text-slate-300">
            <input type="checkbox" name="perm_${escapeHtml(item.key)}" data-add-perm-key="${escapeHtml(item.key)}"
              ${defaultPerms[item.key] ? 'checked' : ''}
              class="mt-0.5 w-4 h-4 rounded border-line-strong bg-surface accent-amber-400 shrink-0" />
            <span class="leading-snug">${escapeHtml(item.label)}</span>
          </label>
        `).join('')}
      </div>
    </div>
  `).join('');

  root.innerHTML = `
    <div id="modal-add-account" class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-4">
      <div class="bg-surface border border-line-strong rounded-2xl max-w-2xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        <div class="px-6 py-4 border-b border-line flex items-center justify-between shrink-0">
          <div class="flex items-center gap-2.5">
            <div class="w-8 h-8 rounded-lg bg-amber-500/15 border border-amber-400/40 text-amber-300 flex items-center justify-center">
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
                <circle cx="8.5" cy="7" r="4"></circle>
                <line x1="20" y1="8" x2="20" y2="14"></line>
                <line x1="23" y1="11" x2="17" y2="11"></line>
              </svg>
            </div>
            <div>
              <h3 class="text-base font-bold text-white">Tambah Akun Baru</h3>
              <p class="text-[11px] text-slate-400">Akun dibuat via secondary auth instance — sesi Master tetap aman &amp; auto-link Email Student ke Data PIC.</p>
            </div>
          </div>
          <button type="button" data-action="close-add-account" aria-label="Tutup" class="camvis-modal-close text-slate-400 hover:text-white text-xl leading-none">&times;</button>
        </div>

        <form id="form-add-account" autocomplete="off" class="p-6 space-y-5 overflow-y-auto">
          <div id="add-account-error" class="d-none px-3.5 py-2.5 rounded-xl bg-red-950/60 border border-red-700/80 text-xs text-red-200"></div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5" for="add-account-email">Email Akun Baru *</label>
              <input id="add-account-email" type="email" required autocomplete="off" placeholder="nama@student.umn.ac.id"
                class="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-line focus:border-amber-400 focus:outline-none text-sm text-white placeholder-slate-500" />
              <p id="add-account-email-err" class="d-none mt-1.5 text-xs font-semibold text-red-400 camvis-field-error">Gunakan akun student anda (@student.umn.ac.id)</p>
            </div>
            <div>
              <label class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5" for="add-account-password">Password Awal *</label>
              <input id="add-account-password" type="password" required minlength="6" autocomplete="new-password" placeholder="Minimal 6 karakter"
                class="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-line focus:border-amber-400 focus:outline-none text-sm text-white placeholder-slate-500" />
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5" for="add-account-role">Kategori / Role Akun *</label>
              <select id="add-account-role"
                class="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-line focus:border-amber-400 focus:outline-none text-sm font-semibold text-white">
                <option value="Member" selected>Member (PIC)</option>
                <option value="Ex-BPH">Ex-BPH</option>
                <option value="Ca-BPH">Ca-BPH</option>
                <option value="BPH">BPH</option>
                <option value="Admin">Admin</option>
              </select>
            </div>
            <div>
              <label class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5" for="add-account-label">Nama / Label Publik *</label>
              <input id="add-account-label" type="text" required maxlength="60" placeholder="Contoh: Nama Lengkap PIC / Ca-BPH / BPH / Admin"
                class="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-line focus:border-amber-400 focus:outline-none text-sm text-white placeholder-slate-500" />
            </div>
          </div>
          <p class="text-[11px] text-slate-400 -mt-3">Jika Email cocok dengan Email Student di Data PIC, akun akan otomatis tersambung ke profil &amp; jadwal PIC tersebut.</p>

          <!-- Multi-Gen Selector (Opsional) -->
          <div class="space-y-2 rounded-xl bg-canvas/70 border border-line p-3.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <label class="text-xs font-bold uppercase tracking-wider text-slate-300">Tag Gen (Opsional, Multi-Pilih)</label>
              <span class="text-[11px] text-slate-400">Otomatis digabungkan ke Data PIC jika Email Student cocok</span>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              ${renderGenCheckboxGroup(getAvailableGenOptions({ pics: state.pics, accounts: state.managedAccounts }), [], 'data-add-account-gen-cb', 'amber')}
            </div>
            <input id="add-account-gens-extra" type="text" maxlength="80"
              placeholder="Tambah Gen lain (opsional, pisah koma mis: Gen 11, Gen 16)"
              class="w-full sm:max-w-sm px-3 py-1.5 rounded-lg bg-surface border border-line focus:border-amber-400 focus:outline-none text-xs text-white placeholder-slate-500" />
          </div>

          <!-- Member Role Info Box -->
          <div id="add-account-member-note" class="rounded-xl bg-elevated/60 border border-slate-600 p-3.5 text-xs text-slate-300 leading-relaxed">
            <strong class="role-text-member">Hak Akses Member (PIC):</strong> Otomatis terbatas hanya ke <strong>Rundown Monitor (Read-Only, khusus event yang di-assign)</strong>, <strong>Profil &amp; Jadwal Saya</strong> (hanya data sendiri), dan <strong>Absensi &amp; Fee Saya</strong> (Read-Only).
          </div>

          <!-- Ca-BPH / BPH / Admin Role Custom Permissions -->
          <div id="add-account-perms-section" class="d-none space-y-2.5">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <div id="add-account-perms-title" class="text-xs font-bold uppercase tracking-wider text-slate-300">Hak Akses Awal (Ca-BPH / BPH / Admin)</div>
              <div class="flex items-center flex-wrap gap-1.5">
                <button type="button" data-action="add-account-preset" data-preset="cabph"
                  class="px-2.5 py-1 rounded-md bg-elevated hover:bg-slate-700 border border-line text-[11px] font-semibold text-slate-200">
                  Default Ca-BPH
                </button>
                <button type="button" data-action="add-account-preset" data-preset="standard"
                  class="px-2.5 py-1 rounded-md bg-elevated hover:bg-slate-700 border border-line text-[11px] font-semibold text-slate-200">
                  Penuh (BPH/Admin)
                </button>
                <button type="button" data-action="add-account-preset" data-preset="readonly"
                  class="px-2.5 py-1 rounded-md bg-elevated hover:bg-slate-700 border border-line text-[11px] font-semibold text-slate-200">
                  Read-Only
                </button>
              </div>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              ${permCheckboxesHtml}
            </div>
          </div>

          <div class="pt-2 border-t border-line flex items-center justify-end gap-2.5">
            <button type="button" data-action="close-add-account" class="px-4 py-2.5 rounded-xl bg-elevated hover:bg-slate-700 border border-line text-sm font-semibold text-slate-200">
              Batal
            </button>
            <button id="btn-submit-add-account" type="submit" class="px-5 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 text-sm font-extrabold transition-colors">
              Buat Akun
            </button>
          </div>
        </form>
      </div>
    </div>
  `;

  const roleSelect = document.getElementById('add-account-role');
  const memberNote = document.getElementById('add-account-member-note');
  const permsSection = document.getElementById('add-account-perms-section');
  const permsTitle = document.getElementById('add-account-perms-title');
  if (roleSelect && memberNote && permsSection) {
    const syncRoleUi = () => {
      const selectedRole = roleSelect.value;
      const isMember = selectedRole === 'Member';
      memberNote.classList.toggle('d-none', !isMember);
      permsSection.classList.toggle('d-none', isMember);
      if (!isMember) {
        const defaults = getDefaultPermissionsForRole(selectedRole);
        document.querySelectorAll('[data-add-perm-key]').forEach((cb) => {
          const key = cb.dataset.addPermKey;
          cb.checked = Boolean(defaults[key]);
        });
        if (permsTitle) {
          permsTitle.textContent = selectedRole === 'Ca-BPH'
            ? 'Hak Akses Awal — Ca-BPH (Portal Pribadi + Rundown + List/Jadwal PIC + Edufair Read + API AI)'
            : (selectedRole === 'Ex-BPH'
              ? 'Hak Akses Awal — Ex-BPH (Monitor + Uang Kas Gen sendiri; dapat dikustomisasi manual oleh Master)'
              : `Hak Akses Awal — ${selectedRole} (Akses Penuh 9 Modul, dapat dikustomisasi)`);
        }
      }
    };
    roleSelect.addEventListener('change', syncRoleUi);
    syncRoleUi();
  }

  const addEmailInput = document.getElementById('add-account-email');
  const validateAddAccountEmail = (showWhenEmpty = false) => {
    const val = normalizeEmail(addEmailInput?.value);
    const errEl = document.getElementById('add-account-email-err');
    const invalid = val ? !/^[^@\s]+@student\.umn\.ac\.id$/i.test(val) : showWhenEmpty;
    if (errEl) errEl.classList.toggle('d-none', !invalid);
    if (addEmailInput) addEmailInput.classList.toggle('border-red-500', invalid);
    return !invalid;
  };
  addEmailInput?.addEventListener('input', () => validateAddAccountEmail(false));
  addEmailInput?.addEventListener('blur', () => validateAddAccountEmail(false));

  const form = document.getElementById('form-add-account');
  if (form) {
    form.addEventListener('submit', submitAddAccountForm);
  }
}

function applyAddAccountPreset(preset) {
  const cabphDefaults = getCaBphDefaultPermissions();
  const checkboxes = document.querySelectorAll('[data-add-perm-key]');
  checkboxes.forEach((cb) => {
    const key = cb.dataset.addPermKey;
    if (preset === 'cabph') {
      cb.checked = Boolean(cabphDefaults[key]);
    } else if (preset === 'readonly') {
      cb.checked = key.endsWith('Read') && key !== 'adminSecretsRead';
    } else {
      cb.checked = true;
    }
  });
}

async function submitAddAccountForm(e) {
  e.preventDefault();
  if (!isMasterUser()) return;

  const emailEl = document.getElementById('add-account-email');
  const passEl = document.getElementById('add-account-password');
  const roleEl = document.getElementById('add-account-role');
  const labelEl = document.getElementById('add-account-label');
  const errBox = document.getElementById('add-account-error');
  const submitBtn = document.getElementById('btn-submit-add-account');

  const email = normalizeEmail(emailEl?.value);
  const password = passEl?.value || '';
  const role = normalizeAccountRole(roleEl?.value, 'Member');
  const rawLabel = (labelEl?.value || '').trim();

  const showErr = (msg) => {
    if (errBox) {
      errBox.textContent = msg;
      errBox.classList.remove('d-none');
    }
  };
  if (errBox) errBox.classList.add('d-none');

  if (!email || !/^[^@\s]+@student\.umn\.ac\.id$/i.test(email)) {
    const inlineErr = document.getElementById('add-account-email-err');
    if (inlineErr) inlineErr.classList.remove('d-none');
    if (emailEl) {
      emailEl.classList.add('border-red-500');
      emailEl.focus();
    }
    showErr('Gunakan akun student anda (@student.umn.ac.id)');
    return;
  }
  if (password.length < 6) {
    showErr('Password minimal harus 6 karakter.');
    return;
  }
  if (!rawLabel || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawLabel)) {
    showErr('Masukkan Nama / Label Publik yang valid dan bukan alamat email.');
    return;
  }

  const selectedGenCbs = Array.from(document.querySelectorAll('[data-add-account-gen-cb]:checked'))
    .map((el) => el.value);
  const extraGenText = document.getElementById('add-account-gens-extra')?.value || '';
  const inputGens = normalizeGensList([...selectedGenCbs, extraGenText]);

  const label = sanitizePublicLabel(rawLabel, role);
  let initialPerms;
  if (role === 'Member') {
    initialPerms = getMemberDefaultPermissions();
  } else {
    initialPerms = {};
    ALL_PERMISSION_KEYS.forEach((k) => {
      const cb = document.querySelector(`[data-add-perm-key="${k}"]`);
      initialPerms[k] = Boolean(cb && cb.checked);
    });
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Membuat Akun...';
  }

  let secondaryApp = null;
  let secondaryAuth = null;
  try {
    // Check Email Student match in /picProfiles before creating so we can auto-link atomically
    let matchedPicId = '';
    let matchedPicName = '';
    let matchedPicGens = [];
    try {
      const { emailToPicId, picsObj } = await fetchStudentEmailToPicMap();
      matchedPicId = emailToPicId.get(email) || '';
      matchedPicName = matchedPicId ? String(picsObj[matchedPicId]?.name || '') : '';
      if (matchedPicId) {
        matchedPicGens = normalizeGensList(picsObj[matchedPicId]?.gens);
      }
    } catch (_) {}

    // Dedicated secondary Firebase App instance so Master's primary login session is NEVER overwritten
    secondaryApp = initializeApp(firebaseConfig, `camvis-account-creator-${Date.now()}`);
    secondaryAuth = getAuth(secondaryApp);
    try {
      await setPersistence(secondaryAuth, inMemoryPersistence);
    } catch (_) {}

    const cred = await createUserWithEmailAndPassword(secondaryAuth, email, password);
    const newUid = cred.user.uid;

    // Immediately terminate secondary auth session before writing to primary DB
    try {
      await signOut(secondaryAuth);
    } catch (_) {}

    const mergedGens = normalizeGensList([...inputGens, ...matchedPicGens]);
    const nowTs = serverNow();
    const actorUid = state.user?.uid || 'master';
    const accountPayload = {
      email,
      label,
      role,
      status: 'active',
      createdAt: nowTs,
      updatedAt: nowTs,
      createdBy: actorUid,
      updatedBy: actorUid
    };
    if (mergedGens.length > 0) {
      accountPayload.gens = mergedGens;
    }
    if (matchedPicId) {
      accountPayload.linkedPicId = matchedPicId;
    }

    const atomicUpdates = {
      [`userAccounts/${newUid}`]: accountPayload,
      [`userPermissions/${newUid}`]: initialPerms
    };
    const emailIdxKey = encodeEmailIndexKey(email);
    if (emailIdxKey) {
      atomicUpdates[`accountEmailIndex/${emailIdxKey}`] = newUid;
    }
    if (matchedPicId) {
      atomicUpdates[`pics/${matchedPicId}/linkedUid`] = newUid;
      atomicUpdates[`pics/${matchedPicId}/accountRole`] = role;
      if (mergedGens.length > 0) {
        atomicUpdates[`pics/${matchedPicId}/gens`] = mergedGens;
      }
    }

    await update(ref(db), atomicUpdates);

    logAccountActivity({
      action: 'account_create',
      category: 'account',
      detail: `Master membuat akun ${role} baru ${email} (Label: ${label})${matchedPicId ? ` • Auto-Link PIC: ${matchedPicName || matchedPicId}` : ''}`,
      target: newUid
    });

    closeAddAccountModal();
    showToast(
      matchedPicId
        ? `Akun ${role} "${email}" dibuat & otomatis terhubung ke Data PIC "${matchedPicName || matchedPicId}".`
        : `Akun ${role} "${email}" berhasil dibuat dan langsung aktif.`,
      'success'
    );
  } catch (err) {
    let msg = 'Gagal membuat akun baru.';
    if (err?.code === 'auth/email-already-in-use') {
      msg = 'Email tersebut sudah terdaftar di Firebase Authentication.';
    } else if (err?.code === 'auth/weak-password') {
      msg = 'Password terlalu lemah (minimal 6 karakter).';
    } else if (err?.code === 'auth/invalid-email') {
      msg = 'Format email tidak valid.';
    } else if (err?.code === 'auth/operation-not-allowed') {
      msg = 'Metode login Email/Password belum diaktifkan di Firebase Authentication.';
    } else if (err?.code === 'PERMISSION_DENIED') {
      msg = 'Akun Auth berhasil dibuat, tetapi penyimpanan database ditolak Rules. Pastikan Firebase Rules terbaru sudah di-Publish.';
    } else if (err?.message) {
      msg = err.message;
    }
    showErr(msg);
  } finally {
    if (secondaryApp) {
      try { await deleteApp(secondaryApp); } catch (_) {}
    }
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Buat Akun';
    }
  }
}

// ==================== 4B. MODAL: BULK CREATE AKUN (SHEETS TSV / CSV, SECONDARY APP) ====================
let bulkPicEmailMapCache = new Map();
let bulkPicNamesCache = {};

function parseBulkAccountsText(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return [];

  const firstLine = trimmed.split(/\r?\n/)[0] || '';
  const tabCount = (firstLine.match(/\t/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  const semiCount = (firstLine.match(/;/g) || []).length;
  const delimiter = tabCount >= 2 ? '\t' : (semiCount > commaCount ? ';' : ',');

  const matrix = parseDelimitedMatrix(trimmed, delimiter)
    .filter((row) => row.some((c) => String(c ?? '').trim() !== ''));
  if (matrix.length === 0) return [];

  // Detect header row automatically
  const firstNorm = matrix[0].map((c) => String(c ?? '').trim().toLowerCase());
  const findCol = (preds) => firstNorm.findIndex((h) => preds.some((re) => re.test(h)));
  const hEmail = findCol([/email/]);
  const hPass = findCol([/pass/, /sandi/]);
  const hName = findCol([/nama/, /name/]);
  const hRole = findCol([/label/, /role/, /peran/, /kategori/]);
  const hStatus = findCol([/status/]);
  const hGen = findCol([/^gen\b/, /generasi/, /angkatan/]);

  const hasHeader = hEmail !== -1 || (hName !== -1 && (hPass !== -1 || hRole !== -1 || hStatus !== -1));
  const dataRows = hasHeader ? matrix.slice(1) : matrix;

  let colMap;
  if (hasHeader && hEmail !== -1) {
    colMap = {
      name: hName !== -1 ? hName : Math.max(0, hEmail - 1),
      email: hEmail,
      password: hPass !== -1 ? hPass : hEmail + 1,
      role: hRole !== -1 ? hRole : hEmail + 2,
      status: hStatus !== -1 ? hStatus : hEmail + 3,
      gen: hGen
    };
  } else {
    // Auto-detect optional leading "No" column (e.g. "1", "2", "3")
    const firstDataRow = dataRows[0] || [];
    const firstCell = String(firstDataRow[0] ?? '').trim();
    const secondCell = String(firstDataRow[1] ?? '').trim();
    const thirdCell = String(firstDataRow[2] ?? '').trim();
    const hasLeadingNo =
      (firstDataRow.length >= 6 && /^\d+$/.test(firstCell)) ||
      (/^\d+$/.test(firstCell) && !secondCell.includes('@') && thirdCell.includes('@'));
    const offset = hasLeadingNo ? 1 : 0;
    colMap = {
      name: offset,
      email: offset + 1,
      password: offset + 2,
      role: offset + 3,
      status: offset + 4,
      gen: offset + 5
    };
  }

  const existingEmails = new Set(
    Object.values(state.managedAccounts || {})
      .map((a) => normalizeEmail(a?.email))
      .filter(Boolean)
  );
  const seenInBatch = new Set();
  const basicEmailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  const getCell = (row, idx) => (idx >= 0 && idx < row.length ? String(row[idx] ?? '').trim() : '');

  const parsed = [];
  dataRows.forEach((row, idx) => {
    const rawName = getCell(row, colMap.name);
    const email = normalizeEmail(getCell(row, colMap.email));
    const password = getCell(row, colMap.password);
    const rawRole = getCell(row, colMap.role);
    let rawStatus = getCell(row, colMap.status).toLowerCase();
    let rawGen = colMap.gen >= 0 ? getCell(row, colMap.gen) : '';

    // Smart fallback when no header is used and Gen is put directly in column 6 (without Status column)
    if (!hasHeader && !rawGen && rawStatus && /^(?:gen\s*)?\d{1,2}(?:\s*[,;/|+&]\s*(?:gen\s*)?\d{1,2})*$/i.test(rawStatus.trim())) {
      rawGen = getCell(row, colMap.status);
      rawStatus = 'active';
    }

    if (!rawName && !email && !password) return;

    const role = normalizeAccountRole(rawRole, 'Member');
    const status = rawStatus === 'deactive' || rawStatus === 'nonaktif' || rawStatus === 'inactive'
      ? 'deactive'
      : 'active';
    const gens = normalizeGensList(rawGen);
    const label = sanitizePublicLabel(rawName, role);

    const errors = [];
    if (!rawName) errors.push('Nama kosong');
    if (!email || !basicEmailRe.test(email)) errors.push('Email tidak valid');
    if (!password || password.length < 6) errors.push('Password < 6 karakter');
    if (email && seenInBatch.has(email)) errors.push('Duplikat email di daftar ini');
    if (email) seenInBatch.add(email);

    const alreadyInDb = Boolean(email && existingEmails.has(email));
    const matchedPicId = email ? (bulkPicEmailMapCache.get(email) || '') : '';
    const matchedPicName = matchedPicId ? String(bulkPicNamesCache[matchedPicId]?.name || '') : '';

    parsed.push({
      rowNum: hasHeader ? idx + 2 : idx + 1,
      name: rawName,
      label,
      email,
      password,
      role,
      status,
      gens,
      errors,
      alreadyInDb,
      matchedPicId,
      matchedPicName,
      execStatus: alreadyInDb ? 'exists' : (errors.length > 0 ? 'invalid' : 'pending'),
      execMessage: alreadyInDb ? 'Email sudah ada di database' : (errors.length > 0 ? errors.join(' • ') : '')
    });
  });

  return parsed;
}

function closeBulkAccountsModal() {
  if (state.bulkAccountRunning) {
    showToast('Proses pembuatan akun sedang berjalan, tunggu hingga selesai.', 'warning');
    return;
  }
  state.bulkAccountRows = [];
  state.bulkAccountDefaultGens = [];
  state.bulkAccountSourceName = '';
  state.bulkAccountProgress = { done: 0, total: 0, success: 0, exists: 0, failed: 0, linked: 0 };
  const root = document.getElementById('modal-bulk-accounts-root');
  if (root) root.innerHTML = '';
}

async function openBulkAccountsModal() {
  if (!isMasterUser()) return;
  state.bulkAccountRows = [];
  state.bulkAccountDefaultGens = [];
  state.bulkAccountSourceName = '';
  state.bulkAccountRunning = false;
  state.bulkAccountProgress = { done: 0, total: 0, success: 0, exists: 0, failed: 0, linked: 0 };

  // Preload Email Student -> picId map so preview immediately shows Auto-Link matches
  try {
    const { emailToPicId, picsObj } = await fetchStudentEmailToPicMap();
    bulkPicEmailMapCache = emailToPicId;
    bulkPicNamesCache = picsObj;
  } catch (_) {
    bulkPicEmailMapCache = new Map();
    bulkPicNamesCache = {};
  }

  renderBulkAccountsModal();
}

function renderBulkAccountsModal() {
  const root = document.getElementById('modal-bulk-accounts-root');
  if (!root || !isMasterUser()) return;

  const rows = state.bulkAccountRows || [];
  const runnableRows = rows.filter((r) => r.execStatus === 'pending');
  const invalidCount = rows.filter((r) => r.execStatus === 'invalid').length;
  const existsCount = rows.filter((r) => r.execStatus === 'exists').length;
  const successCount = rows.filter((r) => r.execStatus === 'success').length;
  const failedCount = rows.filter((r) => r.execStatus === 'failed').length;
  const prog = state.bulkAccountProgress || { done: 0, total: 0, success: 0, exists: 0, failed: 0, linked: 0 };
  const pct = prog.total > 0 ? Math.min(100, Math.round((prog.done / prog.total) * 100)) : 0;

  const statusPill = (r) => {
    if (r.execStatus === 'success') {
      return `<span class="inline-flex px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-bold">Berhasil</span>`;
    }
    if (r.execStatus === 'processing') {
      return `<span class="inline-flex px-2 py-0.5 rounded bg-brand/20 border border-brand/40 text-brand-soft font-bold">Memproses...</span>`;
    }
    if (r.execStatus === 'exists') {
      return `<span class="inline-flex px-2 py-0.5 rounded bg-amber-500/20 border border-amber-400/40 text-amber-200 font-bold">Sudah Terdaftar</span>`;
    }
    if (r.execStatus === 'failed' || r.execStatus === 'invalid') {
      return `<span class="inline-flex px-2 py-0.5 rounded bg-red-500/20 border border-red-500/40 text-red-300 font-bold">${r.execStatus === 'invalid' ? 'Error' : 'Gagal'}</span>`;
    }
    return `<span class="inline-flex px-2 py-0.5 rounded bg-elevated border border-line text-slate-300 font-bold">Siap</span>`;
  };

  const defaultGens = normalizeGensList(state.bulkAccountDefaultGens || []);
  const genChoices = getAvailableGenOptions({ pics: state.pics, accounts: state.managedAccounts });

  root.innerHTML = `
    <div id="modal-bulk-accounts" class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-3 sm:p-4">
      <div class="bg-surface border border-line-strong rounded-2xl max-w-5xl w-full max-h-[92vh] flex flex-col shadow-2xl overflow-hidden">
        <div class="px-6 py-4 border-b border-line flex items-center justify-between gap-4 shrink-0">
          <div>
            <h3 class="text-base font-bold text-white">Bulk Create Akun (Google Sheets / CSV)</h3>
            <p class="text-[11px] text-slate-400 mt-0.5">
              Format kolom: <span class="font-mono text-slate-300">[No (opsional)] | Nama Lengkap PIC | Email Student | Password Awal | Label (Member/Ca-BPH/BPH/Admin) | Status (active/deactive) | [Gen (opsional)]</span>. Header otomatis diabaikan.
            </p>
          </div>
          <button type="button" data-action="close-bulk-accounts" ${state.bulkAccountRunning ? 'disabled' : ''} aria-label="Tutup" class="camvis-modal-close text-slate-400 hover:text-white disabled:opacity-40 text-2xl leading-none">&times;</button>
        </div>

        <div class="flex-1 overflow-y-auto p-5 sm:p-6 space-y-4">
          ${!state.bulkAccountRunning ? `
            <div class="grid grid-cols-1 lg:grid-cols-2 gap-3">
              <!-- Paste TSV from Google Sheets -->
              <div class="space-y-1.5">
                <label for="bulk-accounts-paste" class="block text-xs font-bold uppercase tracking-wider text-slate-300">
                  1. Paste Langsung dari Google Sheets (TSV / CSV)
                </label>
                <textarea id="bulk-accounts-paste" rows="4"
                  placeholder="Paste baris dari Google Sheets di sini (Ctrl+V)...&#10;Contoh:&#10;1	Budi Santoso	budi@student.umn.ac.id	Camvis2026	Member	active	Gen 14"
                  class="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-line-strong focus:border-brand focus:outline-none text-xs font-mono text-white placeholder-slate-500"></textarea>
                <div class="flex items-center justify-end">
                  <button id="btn-parse-bulk-paste" type="button" class="px-3.5 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-brand-soft transition-colors">
                    Baca Data Paste
                  </button>
                </div>
              </div>

              <!-- Upload CSV File -->
              <div class="space-y-1.5 flex flex-col">
                <span class="block text-xs font-bold uppercase tracking-wider text-slate-300">
                  2. Atau Upload File CSV / TSV
                </span>
                <div id="bulk-accounts-dropzone" tabindex="0" class="flex-1 rounded-xl border-2 border-dashed border-brand/60 hover:border-brand bg-canvas/80 p-4 flex flex-col items-center justify-center text-center cursor-pointer transition-colors">
                  <input id="bulk-accounts-file-input" type="file" accept=".csv,.tsv,.txt" class="d-none" />
                  <div class="text-xs font-bold text-white">Klik untuk pilih file .csv / .tsv atau tarik ke sini</div>
                  <p class="text-[11px] text-slate-400 mt-1">
                    ${state.bulkAccountSourceName
                      ? `Sumber aktif: <strong class="text-brand-soft">${escapeHtml(state.bulkAccountSourceName)}</strong>`
                      : 'Akun dibuat berurutan via secondary auth app (sesi Master tetap aman).'}
                  </p>
                </div>
              </div>
            </div>

            <div class="rounded-xl bg-canvas border border-line p-3.5 flex flex-wrap items-center justify-between gap-2.5">
              <div>
                <div class="text-xs font-bold text-slate-200">Gen Default Batch (Opsional)</div>
                <div class="text-[11px] text-slate-400">Dipakai hanya untuk baris yang tidak mengisi kolom Gen (bisa pilih &gt; 1 Gen).</div>
              </div>
              <div class="flex flex-wrap items-center gap-1.5">
                ${genChoices.map((g) => {
                  const active = defaultGens.includes(g);
                  return `
                    <button type="button" data-action="bulk-toggle-default-gen" data-gen="${escapeHtml(g)}"
                      class="px-2.5 py-1 rounded-lg border text-xs font-bold transition-colors ${
                        active
                          ? 'bg-sky-500/15 border-sky-500/40 text-sky-300'
                          : 'bg-elevated border-line text-slate-300 hover:text-white'
                      }">
                      ${active ? '&#10003; ' : ''}${escapeHtml(g)}
                    </button>
                  `;
                }).join('')}
              </div>
            </div>
          ` : ''}

          ${prog.total > 0 ? `
            <div class="rounded-xl bg-canvas border border-line p-4 space-y-2">
              <div class="flex items-center justify-between gap-2 text-xs">
                <span class="font-bold text-white">${state.bulkAccountRunning ? 'Sedang membuat akun secara berurutan...' : 'Eksekusi Selesai'}</span>
                <span class="font-mono font-bold text-brand-soft">${prog.done} / ${prog.total} (${pct}%)</span>
              </div>
              <div class="w-full h-2 rounded-full bg-elevated overflow-hidden">
                <div class="h-full bg-brand transition-all" style="width: ${pct}%;"></div>
              </div>
              <div class="flex flex-wrap items-center gap-2 text-[11px]">
                <span class="text-emerald-300 font-bold">Berhasil: ${prog.success}</span>
                <span class="text-emerald-200">Auto-Link PIC: ${prog.linked}</span>
                <span class="text-amber-300">Sudah Terdaftar: ${prog.exists}</span>
                <span class="text-red-300">Gagal: ${prog.failed}</span>
              </div>
            </div>
          ` : ''}

          ${rows.length > 0 ? `
            <div class="flex flex-wrap items-center gap-2 text-xs">
              <span class="px-2.5 py-1 rounded-lg bg-elevated border border-line text-slate-200 font-bold">Total: ${rows.length}</span>
              <span class="px-2.5 py-1 rounded-lg bg-brand/15 border border-brand/35 text-brand-soft font-bold">Siap Dibuat: ${runnableRows.length}</span>
              ${successCount > 0 ? `<span class="px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 font-bold">Berhasil: ${successCount}</span>` : ''}
              ${existsCount > 0 ? `<span class="px-2.5 py-1 rounded-lg bg-amber-500/15 border border-amber-400/35 text-amber-200 font-bold">Sudah Ada: ${existsCount}</span>` : ''}
              ${(invalidCount + failedCount) > 0 ? `<span class="px-2.5 py-1 rounded-lg bg-red-500/15 border border-red-500/35 text-red-300 font-bold">Error/Gagal: ${invalidCount + failedCount}</span>` : ''}
            </div>

            <div class="rounded-xl border border-line overflow-hidden bg-canvas">
              <div class="overflow-x-auto max-h-[38vh]">
                <table class="w-full text-left border-collapse text-xs">
                  <thead class="bg-elevated/80 sticky top-0 z-10 text-[11px] uppercase tracking-wider text-slate-400 border-b border-line">
                    <tr>
                      <th class="px-3 py-2.5">Status</th>
                      <th class="px-3 py-2.5">Nama Lengkap PIC</th>
                      <th class="px-3 py-2.5">Email Student</th>
                      <th class="px-3 py-2.5">Role</th>
                      <th class="px-3 py-2.5">Gen</th>
                      <th class="px-3 py-2.5">Akun</th>
                      <th class="px-3 py-2.5">Auto-Link PIC</th>
                      <th class="px-3 py-2.5">Keterangan</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-line/70">
                    ${rows.map((r) => {
                      const effectiveRowGens = r.gens?.length ? r.gens : defaultGens;
                      return `
                        <tr class="${r.execStatus === 'failed' || r.execStatus === 'invalid' ? 'bg-red-950/25' : r.execStatus === 'success' ? 'bg-emerald-950/20' : ''}">
                          <td class="px-3 py-2.5 whitespace-nowrap">${statusPill(r)}</td>
                          <td class="px-3 py-2.5 font-semibold text-white">${escapeHtml(r.name || '(Kosong)')}</td>
                          <td class="px-3 py-2.5 font-mono text-slate-200">${escapeHtml(r.email || '-')}</td>
                          <td class="px-3 py-2.5 whitespace-nowrap">${renderRoleBadge(r.role)}</td>
                          <td class="px-3 py-2.5 whitespace-nowrap">
                            ${effectiveRowGens.length > 0
                              ? renderGenBadgesHtml(effectiveRowGens, { compact: true, max: 3 })
                              : '<span class="text-slate-500">-</span>'}
                          </td>
                          <td class="px-3 py-2.5 whitespace-nowrap">
                            <span class="font-semibold ${r.status === 'active' ? 'text-emerald-300' : 'text-red-300'}">${escapeHtml(r.status)}</span>
                          </td>
                          <td class="px-3 py-2.5 whitespace-nowrap">
                            ${r.matchedPicId
                              ? `<span class="text-emerald-300 font-semibold">Cocok: ${escapeHtml(r.matchedPicName || r.matchedPicId)}</span>`
                              : `<span class="text-slate-500">Belum cocok</span>`}
                          </td>
                          <td class="px-3 py-2.5 text-[11px] text-slate-400">${escapeHtml(r.execMessage || '-')}</td>
                        </tr>
                      `;
                    }).join('')}
                  </tbody>
                </table>
              </div>
            </div>
          ` : `
            <div class="rounded-xl bg-canvas border border-line p-8 text-center text-xs text-slate-400">
              Paste baris dari Google Sheets atau upload file CSV untuk melihat preview sebelum akun dibuat.
            </div>
          `}
        </div>

        <div class="px-6 py-4 border-t border-line bg-elevated/40 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div class="text-xs text-slate-400">
            ${runnableRows.length > 0
              ? `${runnableRows.length} akun valid siap dibuat berurutan (jeda 350ms/akun agar aman dari rate-limit).`
              : (rows.length > 0 ? 'Tidak ada baris baru yang perlu dieksekusi.' : 'Belum ada data dimuat.')}
          </div>
          <div class="flex items-center gap-2.5">
            <button type="button" data-action="close-bulk-accounts" ${state.bulkAccountRunning ? 'disabled' : ''} class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 disabled:opacity-40 text-sm font-semibold text-slate-200 transition-colors">
              Tutup
            </button>
            <button id="btn-run-bulk-accounts" type="button" data-action="run-bulk-accounts" ${state.bulkAccountRunning || runnableRows.length === 0 ? 'disabled' : ''} class="px-5 py-2 rounded-lg bg-amber-400 hover:bg-amber-300 disabled:opacity-40 disabled:cursor-not-allowed text-slate-950 text-sm font-extrabold transition-colors">
              ${state.bulkAccountRunning ? 'Memproses...' : `Buat ${runnableRows.length} Akun`}
            </button>
          </div>
        </div>
      </div>
    </div>
  `;

  // Bind Paste & File Dropzone Listeners
  const pasteArea = document.getElementById('bulk-accounts-paste');
  const parseBtn = document.getElementById('btn-parse-bulk-paste');
  const parseFromTextarea = () => {
    const raw = pasteArea?.value || '';
    const parsed = parseBulkAccountsText(raw);
    if (parsed.length === 0) {
      showToast('Tidak ada baris data akun yang terbaca dari teks tersebut.', 'warning');
      return;
    }
    state.bulkAccountRows = parsed;
    state.bulkAccountSourceName = 'Paste Google Sheets';
    state.bulkAccountProgress = { done: 0, total: 0, success: 0, exists: 0, failed: 0, linked: 0 };
    renderBulkAccountsModal();
    showToast(`${parsed.length} baris berhasil dibaca ke preview.`, 'success');
  };
  if (parseBtn) {
    parseBtn.addEventListener('click', parseFromTextarea);
  }
  if (pasteArea) {
    pasteArea.addEventListener('paste', () => {
      setTimeout(parseFromTextarea, 30);
    });
  }

  const dz = document.getElementById('bulk-accounts-dropzone');
  const fileInput = document.getElementById('bulk-accounts-file-input');
  const handleFile = async (file) => {
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseBulkAccountsText(text);
      if (parsed.length === 0) {
        showToast('Tidak ada baris data akun valid ditemukan dalam file CSV/TSV.', 'error');
        return;
      }
      state.bulkAccountRows = parsed;
      state.bulkAccountSourceName = file.name;
      state.bulkAccountProgress = { done: 0, total: 0, success: 0, exists: 0, failed: 0, linked: 0 };
      renderBulkAccountsModal();
      showToast(`${parsed.length} baris berhasil dibaca dari "${file.name}".`, 'success');
    } catch (err) {
      showToast(`Gagal membaca file: ${err?.message || err}`, 'error');
    }
  };
  bindDropzone(dz, fileInput, handleFile);
}

async function runBulkCreateAccounts() {
  if (!isMasterUser() || state.bulkAccountRunning) return;
  const targets = (state.bulkAccountRows || []).filter((r) => r.execStatus === 'pending');
  if (targets.length === 0) {
    showToast('Tidak ada baris siap dibuat.', 'warning');
    return;
  }

  state.bulkAccountRunning = true;
  state.bulkAccountProgress = { done: 0, total: targets.length, success: 0, exists: 0, failed: 0, linked: 0 };
  renderBulkAccountsModal();

  // Refresh live studentEmail -> picId map right before executing
  let emailToPicId = bulkPicEmailMapCache;
  let picsObj = bulkPicNamesCache;
  try {
    const fresh = await fetchStudentEmailToPicMap();
    emailToPicId = fresh.emailToPicId;
    picsObj = fresh.picsObj;
    bulkPicEmailMapCache = emailToPicId;
    bulkPicNamesCache = picsObj;
  } catch (_) {}

  let secondaryApp = null;
  let secondaryAuth = null;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  try {
    secondaryApp = initializeApp(firebaseConfig, `camvis-bulk-creator-${Date.now()}`);
    secondaryAuth = getAuth(secondaryApp);
    try {
      await setPersistence(secondaryAuth, inMemoryPersistence);
    } catch (_) {}

    for (let i = 0; i < targets.length; i += 1) {
      const row = targets[i];
      row.execStatus = 'processing';
      row.execMessage = 'Membuat akun Firebase Auth...';
      renderBulkAccountsModal();

      try {
        const cred = await createUserWithEmailAndPassword(secondaryAuth, row.email, row.password);
        const newUid = cred.user.uid;
        try { await signOut(secondaryAuth); } catch (_) {}

        const matchedPicId = emailToPicId.get(row.email) || '';
        const matchedPicName = matchedPicId ? String(picsObj[matchedPicId]?.name || '') : '';
        const nowTs = serverNow();
        const actorUid = state.user?.uid || 'master';
        const rowGens = row.gens?.length ? row.gens : normalizeGensList(state.bulkAccountDefaultGens || []);
        const mergedGens = normalizeGensList([
          ...rowGens,
          ...(matchedPicId ? normalizeGensList(picsObj[matchedPicId]?.gens) : [])
        ]);

        const accountPayload = {
          email: row.email,
          label: row.label,
          role: row.role,
          status: row.status,
          createdAt: nowTs,
          updatedAt: nowTs,
          createdBy: actorUid,
          updatedBy: actorUid
        };
        if (mergedGens.length > 0) {
          accountPayload.gens = mergedGens;
        }
        if (matchedPicId) {
          accountPayload.linkedPicId = matchedPicId;
        }

        const initialPerms = getDefaultPermissionsForRole(row.role);

        const atomicUpdates = {
          [`userAccounts/${newUid}`]: accountPayload,
          [`userPermissions/${newUid}`]: initialPerms
        };
        const emailIdxKey = encodeEmailIndexKey(row.email);
        if (emailIdxKey) {
          atomicUpdates[`accountEmailIndex/${emailIdxKey}`] = newUid;
        }
        if (matchedPicId) {
          atomicUpdates[`pics/${matchedPicId}/linkedUid`] = newUid;
          atomicUpdates[`pics/${matchedPicId}/accountRole`] = row.role;
          if (mergedGens.length > 0) {
            atomicUpdates[`pics/${matchedPicId}/gens`] = mergedGens;
          }
        }

        await update(ref(db), atomicUpdates);

        row.matchedPicId = matchedPicId;
        row.matchedPicName = matchedPicName;
        row.execStatus = 'success';
        row.execMessage = matchedPicId
          ? `Aktif & auto-link ke PIC "${matchedPicName || matchedPicId}"`
          : 'Berhasil dibuat (belum ada kecocokan Email Student di Data PIC)';
        state.bulkAccountProgress.success += 1;
        if (matchedPicId) state.bulkAccountProgress.linked += 1;
      } catch (err) {
        if (err?.code === 'auth/email-already-in-use') {
          row.execStatus = 'exists';
          row.execMessage = 'Email sudah terdaftar di Firebase Auth';
          state.bulkAccountProgress.exists += 1;
        } else if (err?.code === 'auth/too-many-requests') {
          row.execStatus = 'failed';
          row.execMessage = 'Rate-limit Firebase tercapai — jeda lebih lama lalu ulangi sisa baris';
          state.bulkAccountProgress.failed += 1;
          await sleep(1500);
        } else {
          row.execStatus = 'failed';
          row.execMessage = err?.message || err?.code || 'Gagal membuat akun';
          state.bulkAccountProgress.failed += 1;
        }
      }

      state.bulkAccountProgress.done += 1;
      renderBulkAccountsModal();

      // Sequential delay between accounts to respect Firebase Auth rate limits
      if (i < targets.length - 1) {
        await sleep(350);
      }
    }

    const p = state.bulkAccountProgress;
    logAccountActivity({
      action: 'account_bulk_create',
      category: 'account',
      detail: `Master Bulk Create Akun: ${p.success} berhasil (${p.linked} auto-link PIC), ${p.exists} sudah terdaftar, ${p.failed} gagal`,
      target: state.bulkAccountSourceName || 'bulk_accounts'
    });
    showToast(`Bulk Create selesai: ${p.success} berhasil (${p.linked} terhubung PIC), ${p.exists} sudah ada, ${p.failed} gagal.`, p.failed > 0 ? 'warning' : 'success');
  } finally {
    if (secondaryApp) {
      try { await deleteApp(secondaryApp); } catch (_) {}
    }
    state.bulkAccountRunning = false;
    renderBulkAccountsModal();
  }
}

// ==================== 4C. 1-CLICK SYNC / MIGRASI DATA PIC (BY EMAIL STUDENT) ====================
async function syncPicAccountsByStudentEmail() {
  if (!isMasterUser()) return;
  const syncBtn = document.getElementById('btn-sync-pic-accounts');
  if (syncBtn) {
    syncBtn.disabled = true;
    syncBtn.textContent = 'Menyinkronkan...';
  }

  try {
    const [accSnap, picsSnap, profilesSnap] = await Promise.all([
      get(ref(db, 'userAccounts')),
      get(ref(db, 'pics')),
      get(ref(db, 'picProfiles'))
    ]);

    const accountsObj = accSnap.val() || {};
    const picsObj = picsSnap.val() || {};
    const profilesObj = profilesSnap.val() || {};

    // Build normalized studentEmail -> picId map
    const studentEmailToPicId = new Map();
    Object.entries(profilesObj).forEach(([picId, prof]) => {
      if (!picsObj[picId] || !prof) return;
      const norm = normalizeEmail(prof.studentEmail);
      if (norm && !studentEmailToPicId.has(norm)) {
        studentEmailToPicId.set(norm, picId);
      }
    });

    const updates = {};
    const nowTs = serverNow();
    let newlyLinked = 0;
    let alreadyLinked = 0;
    let unmatchedMembers = 0;
    const activeLinkedPicIds = new Set();

    const actorUid = state.user?.uid || 'master';
    Object.entries(accountsObj).forEach(([uid, acc]) => {
      if (!uid || uid === MASTER_UID || !acc || typeof acc !== 'object') return;
      const normEmail = normalizeEmail(acc.email);
      const emailIdxKey = encodeEmailIndexKey(normEmail);
      if (emailIdxKey) {
        updates[`accountEmailIndex/${emailIdxKey}`] = uid;
      }

      const matchedPicId = normEmail ? (studentEmailToPicId.get(normEmail) || '') : '';
      const currentLinkedPicId = String(acc.linkedPicId || '').trim();

      if (matchedPicId) {
        activeLinkedPicIds.add(matchedPicId);
        const currentPicLinkedUid = String(picsObj[matchedPicId]?.linkedUid || '').trim();
        if (currentLinkedPicId === matchedPicId && currentPicLinkedUid === uid) {
          alreadyLinked += 1;
        } else {
          newlyLinked += 1;
        }
        const accRole = resolveAccountRole(acc, uid);
        const mergedGens = normalizeGensList([
          ...(acc.gens ? normalizeGensList(acc.gens) : []),
          ...(picsObj[matchedPicId]?.gens ? normalizeGensList(picsObj[matchedPicId].gens) : [])
        ]);
        updates[`userAccounts/${uid}/linkedPicId`] = matchedPicId;
        updates[`userAccounts/${uid}/updatedAt`] = nowTs;
        updates[`userAccounts/${uid}/updatedBy`] = actorUid;
        updates[`pics/${matchedPicId}/linkedUid`] = uid;
        updates[`pics/${matchedPicId}/accountRole`] = accRole === 'Master' ? 'Admin' : accRole;
        if (mergedGens.length > 0) {
          updates[`userAccounts/${uid}/gens`] = mergedGens;
          updates[`pics/${matchedPicId}/gens`] = mergedGens;
        }
      } else {
        // Clear stale link only if the previously linked PIC no longer exists
        if (currentLinkedPicId && !picsObj[currentLinkedPicId]) {
          updates[`userAccounts/${uid}/linkedPicId`] = null;
        }
        if (resolveAccountRole(acc, uid) === 'Member') {
          unmatchedMembers += 1;
        }
      }
    });

    // Clear stale linkedUid on pics whose account no longer exists
    Object.entries(picsObj).forEach(([picId, pic]) => {
      if (!pic || !pic.linkedUid) return;
      if (!accountsObj[pic.linkedUid] && !activeLinkedPicIds.has(picId)) {
        updates[`pics/${picId}/linkedUid`] = null;
      }
    });

    if (Object.keys(updates).length > 0) {
      await update(ref(db), updates);
    }

    const totalLinked = newlyLinked + alreadyLinked;
    logAccountActivity({
      action: 'account_pic_sync',
      category: 'account',
      detail: `Master Sync/Migrasi Data PIC: ${totalLinked} tertaut (${newlyLinked} baru, ${alreadyLinked} sudah cocok), ${unmatchedMembers} Member belum cocok Email Student`,
      target: 'pic_account_sync'
    });

    showToast(
      `Sync selesai: ${totalLinked} akun terhubung ke Data PIC (${newlyLinked} baru ditautkan, ${alreadyLinked} sudah cocok${unmatchedMembers > 0 ? `, ${unmatchedMembers} Member belum cocok Email Student` : ''}).`,
      'success'
    );
  } catch (err) {
    handleWriteError(err, 'Gagal menjalankan Sync / Migrasi Data PIC.');
  } finally {
    if (syncBtn) {
      syncBtn.disabled = false;
      syncBtn.textContent = 'Sync / Migrasi Data PIC';
    }
  }
}

function toggleBulkAccountDefaultGen(genTag) {
  const norm = normalizeGensList([genTag])[0];
  if (!norm) return;
  const current = normalizeGensList(state.bulkAccountDefaultGens || []);
  const next = current.includes(norm)
    ? current.filter((g) => g !== norm)
    : normalizeGensList([...current, norm]);
  state.bulkAccountDefaultGens = next;
  renderBulkAccountsModal();
}

// ==================== 5. ACCOUNT DETAIL MUTATIONS (MASTER ONLY) ====================
async function toggleAccountPermissionSwitch(uid, permKey) {
  if (!isMasterUser()) return;
  if (!uid || uid === MASTER_UID) return;
  if (!ALL_PERMISSION_KEYS.includes(permKey)) return;

  const acc = state.managedAccounts?.[uid];
  if (!acc) return;

  const currentPerms = normalizePermissions(state.managedPermissions?.[uid], uid);
  const nextVal = !currentPerms[permKey];
  const updatedPerms = {
    ...currentPerms,
    [permKey]: nextVal
  };

  try {
    await update(ref(db), {
      [`userPermissions/${uid}`]: updatedPerms,
      [`userAccounts/${uid}/updatedAt`]: serverNow(),
      [`userAccounts/${uid}/updatedBy`]: state.user?.uid || 'master'
    });

    logAccountActivity({
      action: 'account_permission',
      category: 'account',
      detail: `Master mengubah akses "${getPermissionLabel(permKey)}" untuk ${acc.email || uid} menjadi ${nextVal ? 'ON' : 'OFF'}`,
      target: uid
    });

    showToast(`${getPermissionLabel(permKey)}: ${nextVal ? 'ON' : 'OFF'}`, 'success');
  } catch (err) {
    handleWriteError(err, 'Gagal memperbarui hak akses akun.');
  }
}

async function saveAccountLabel(uid) {
  if (!isMasterUser()) return;
  if (!uid || uid === MASTER_UID) return;
  const acc = state.managedAccounts?.[uid];
  if (!acc) return;

  const input = document.getElementById('input-account-label');
  const roleInput = document.getElementById('input-account-role');
  const raw = (input?.value || '').trim();
  if (!raw || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
    showToast('Label publik wajib diisi dan tidak boleh berupa alamat email.', 'warning');
    return;
  }

  const checkedGens = Array.from(document.querySelectorAll('[data-account-gen-cb]:checked'))
    .map((el) => el.value);
  const extraGenInput = document.getElementById('input-account-gens-extra');
  const nextGens = normalizeGensList([...checkedGens, ...(extraGenInput?.value ? [extraGenInput.value] : [])]);

  const prevRole = resolveAccountRole(acc, uid);
  const nextRole = normalizeAccountRole(roleInput?.value, prevRole);
  const cleanLabel = sanitizePublicLabel(raw, nextRole);
  const linkedPicId = String(acc.linkedPicId || '').trim();
  const updates = {
    [`userAccounts/${uid}/label`]: cleanLabel,
    [`userAccounts/${uid}/role`]: nextRole,
    [`userAccounts/${uid}/gens`]: nextGens.length > 0 ? nextGens : null,
    [`userAccounts/${uid}/updatedAt`]: serverNow(),
    [`userAccounts/${uid}/updatedBy`]: state.user?.uid || 'master'
  };
  if (linkedPicId && state.pics?.[linkedPicId]) {
    updates[`pics/${linkedPicId}/accountRole`] = nextRole;
    updates[`pics/${linkedPicId}/gens`] = nextGens.length > 0 ? nextGens : null;
  }
  if (nextRole !== prevRole || nextRole === 'Member') {
    updates[`userPermissions/${uid}`] = getDefaultPermissionsForRole(nextRole);
  }

  try {
    await update(ref(db), updates);

    logAccountActivity({
      action: 'account_label',
      category: 'account',
      detail: `Master memperbarui ${acc.email || uid} -> Role: ${nextRole}, Label: "${cleanLabel}"${nextGens.length ? `, Gen: ${nextGens.join(', ')}` : ''}`,
      target: uid
    });

    showToast(`Akun diperbarui: Role ${nextRole}, Label "${cleanLabel}"${nextGens.length ? ` (${nextGens.join(', ')})` : ''}.`, 'success');
  } catch (err) {
    handleWriteError(err, 'Gagal menyimpan perubahan akun.');
  }
}

function confirmToggleAccountStatus(uid, nextStatus) {
  if (!isMasterUser()) return;
  if (!uid || uid === MASTER_UID) return;
  const acc = state.managedAccounts?.[uid];
  if (!acc) return;

  const isDeactivating = nextStatus === 'deactive';
  openConfirm({
    title: isDeactivating ? 'Deactive Akun Ini?' : 'Aktifkan Kembali Akun Ini?',
    message: isDeactivating
      ? `Akun "${acc.email || uid}" akan langsung dinonaktifkan. Jika sedang online, user akan otomatis dikeluarkan (logout). Semua pengaturan switch hak akses tetap tersimpan.`
      : `Akun "${acc.email || uid}" akan diaktifkan kembali (Active) dengan seluruh pengaturan switch hak akses yang sudah tersimpan sebelumnya.`,
    okText: isDeactivating ? 'Ya, Deactive Akun' : 'Ya, Active Akun',
    cancelText: 'Batal',
    danger: isDeactivating,
    onConfirm: async () => {
      try {
        await update(ref(db), {
          [`userAccounts/${uid}/status`]: isDeactivating ? 'deactive' : 'active',
          [`userAccounts/${uid}/updatedAt`]: serverNow(),
          [`userAccounts/${uid}/updatedBy`]: state.user?.uid || 'master'
        });

        logAccountActivity({
          action: 'account_status',
          category: 'account',
          detail: `Master mengubah status ${acc.email || uid} menjadi ${isDeactivating ? 'Deactive' : 'Active'}`,
          target: uid
        });

        showToast(
          isDeactivating
            ? `Akun "${acc.email || uid}" telah di-Deactive.`
            : `Akun "${acc.email || uid}" telah di-Active-kan kembali.`,
          isDeactivating ? 'warning' : 'success'
        );
      } catch (err) {
        handleWriteError(err, 'Gagal mengubah status keaktifan akun.');
      }
    }
  });
}

async function syncLegacyAccountsToDb() {
  if (!isMasterUser()) return;
  const missing = getUnsyncedLegacyAccounts();
  if (missing.length === 0) {
    showToast('Semua akun lama sudah tersinkronisasi.', 'info');
    return;
  }

  const nowTs = serverNow();
  const updates = {};
  missing.forEach((item) => {
    updates[`userAccounts/${item.uid}`] = {
      email: item.email,
      label: item.defaultLabel,
      role: 'Admin',
      status: 'active',
      createdAt: nowTs,
      updatedAt: nowTs,
      createdBy: MASTER_UID,
      updatedBy: MASTER_UID
    };
    const emailIdxKey = encodeEmailIndexKey(item.email);
    if (emailIdxKey) {
      updates[`accountEmailIndex/${emailIdxKey}`] = item.uid;
    }
    const perms = {};
    ALL_PERMISSION_KEYS.forEach((k) => {
      if (k === 'adminSecretsRead' || k === 'adminSecretsWrite') {
        perms[k] = Boolean(item.hasSecrets);
      } else {
        perms[k] = true;
      }
    });
    updates[`userPermissions/${item.uid}`] = perms;
  });

  try {
    await update(ref(db), updates);
    logAccountActivity({
      action: 'account_sync_legacy',
      category: 'account',
      detail: `Sinkronisasi ${missing.length} akun eksisting ke database (${missing.map((m) => m.email).join(', ')})`
    });
    showToast(`${missing.length} akun lama berhasil disinkronkan ke database.`, 'success');
  } catch (err) {
    handleWriteError(err, 'Gagal menyinkronkan akun lama.');
  }
}

export {
  applyAddAccountPreset,
  closeAddAccountModal,
  closeBulkAccountsModal,
  confirmToggleAccountStatus,
  ensureMasterAccountLogsSubscribed,
  ensureMasterAccountsSubscribed,
  openAddAccountModal,
  openBulkAccountsModal,
  renderAccountDetailView,
  renderAccountLogsView,
  renderAccountsView,
  renderBulkAccountsModal,
  runBulkCreateAccounts,
  saveAccountLabel,
  syncLegacyAccountsToDb,
  syncPicAccountsByStudentEmail,
  toggleAccountPermissionSwitch,
  toggleBulkAccountDefaultGen,
  unmountAccountsView,
  unsubscribeMasterAccountLogs,
  unsubscribeMasterAccounts
};
