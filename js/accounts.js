import {
  LEGACY_KNOWN_ACCOUNTS,
  MASTER_UID,
  createUserWithEmailAndPassword,
  db,
  deleteApp,
  firebaseConfig,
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
  PERMISSION_GROUPS,
  getDefaultLegacyLabel,
  getDefaultPermissionsForNewAccount,
  getLegacyFallbackPermissions,
  getPermissionLabel,
  isMasterUser,
  logAccountActivity,
  normalizePermissions,
  sanitizePublicLabel
} from './permissions.js';
import {
  escapeHtml,
  formatDateTimeReadable,
  handleWriteError,
  openConfirm,
  serverNow,
  showToast
} from './utils.js';
import {
  navigateTo,
  scheduleRender
} from './main.js';

// ==================== MASTER-ONLY SUBSCRIPTIONS ====================
function unsubscribeMasterAccounts() {
  if (typeof state.managedAccountsUnsub === 'function') {
    try { state.managedAccountsUnsub(); } catch (_) {}
    state.managedAccountsUnsub = null;
  }
  if (typeof state.managedPermissionsUnsub === 'function') {
    try { state.managedPermissionsUnsub(); } catch (_) {}
    state.managedPermissionsUnsub = null;
  }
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
  if (typeof state.accountLogsUnsub === 'function') {
    try { state.accountLogsUnsub(); } catch (_) {}
    state.accountLogsUnsub = null;
  }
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
  unsubscribeMasterAccountLogs();
}

function getManagedAccountList() {
  const raw = state.managedAccounts || {};
  return Object.entries(raw)
    .filter(([uid, acc]) => uid && uid !== MASTER_UID && acc && typeof acc === 'object')
    .map(([uid, acc]) => ({
      uid,
      email: String(acc.email || '').trim(),
      label: sanitizePublicLabel(acc.label, getDefaultLegacyLabel(uid)),
      status: acc.status === 'deactive' ? 'deactive' : 'active',
      createdAt: Number(acc.createdAt || 0),
      updatedAt: Number(acc.updatedAt || 0)
    }))
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
      return (a.email || a.uid).localeCompare(b.email || b.uid);
    });
}

function getUnsyncedLegacyAccounts() {
  const existing = state.managedAccounts || {};
  return LEGACY_KNOWN_ACCOUNTS.filter((item) => item.uid !== MASTER_UID && !existing[item.uid]);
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

  const allAccounts = getManagedAccountList();
  const q = (state.accountSearch || '').trim().toLowerCase();
  const filtered = q
    ? allAccounts.filter((acc) =>
        acc.email.toLowerCase().includes(q) ||
        acc.label.toLowerCase().includes(q) ||
        acc.uid.toLowerCase().includes(q)
      )
    : allAccounts;

  const activeCount = allAccounts.filter((a) => a.status === 'active').length;
  const deactiveCount = allAccounts.filter((a) => a.status === 'deactive').length;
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

  const listHtml = !state.managedAccountsLoaded
    ? `
      <div class="bg-surface border border-line rounded-2xl p-10 text-center text-slate-400 text-sm">
        Memuat daftar akun...
      </div>
    `
    : filtered.length === 0
      ? `
        <div class="bg-surface border border-line rounded-2xl p-10 text-center">
          <p class="text-sm font-bold text-white">${allAccounts.length === 0 ? 'Belum Ada Akun Terdaftar' : 'Tidak Ada Akun yang Cocok'}</p>
          <p class="text-xs text-slate-400 mt-1.5">
            ${allAccounts.length === 0
              ? 'Tambahkan akun baru menggunakan tombol "+ Tambah Akun Baru" atau sinkronkan akun eksisting.'
              : 'Coba ubah kata kunci pencarian Anda.'}
          </p>
        </div>
      `
      : `
        <div class="bg-surface border border-line rounded-2xl overflow-hidden">
          <div class="hidden sm:grid grid-cols-12 gap-3 px-5 py-3 bg-canvas/70 border-b border-line text-[11px] font-bold uppercase tracking-wider text-slate-400">
            <div class="col-span-5">Email Akun Terdaftar</div>
            <div class="col-span-3">Label Publik</div>
            <div class="col-span-2">Status</div>
            <div class="col-span-2 text-right">Aksi</div>
          </div>
          <div class="divide-y divide-line/80">
            ${filtered.map((acc) => {
              const isActive = acc.status === 'active';
              const statusBadge = isActive
                ? `<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold uppercase tracking-wider bg-emerald-500/15 text-emerald-300 border border-emerald-500/40"><span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>Active</span>`
                : `<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-bold uppercase tracking-wider bg-red-500/15 text-red-300 border border-red-500/40"><span class="w-1.5 h-1.5 rounded-full bg-red-400"></span>Deactive</span>`;
              return `
                <div class="px-4 sm:px-5 py-4 grid grid-cols-1 sm:grid-cols-12 gap-3 items-center hover:bg-elevated/40 transition-colors">
                  <div class="sm:col-span-5 min-w-0">
                    <div class="text-sm font-bold text-white truncate">${escapeHtml(acc.email || '(Email tidak tersedia)')}</div>
                    <div class="font-mono text-[11px] text-slate-500 truncate mt-0.5">UID: ${escapeHtml(acc.uid)}</div>
                  </div>
                  <div class="sm:col-span-3 min-w-0 flex items-center gap-2">
                    <span class="sm:hidden text-[11px] text-slate-400">Label:</span>
                    <span class="inline-flex items-center px-2.5 py-1 rounded-lg bg-elevated border border-line text-xs font-semibold text-slate-200 truncate max-w-full">
                      ${escapeHtml(acc.label)}
                    </span>
                  </div>
                  <div class="sm:col-span-2 flex items-center gap-2">
                    <span class="sm:hidden text-[11px] text-slate-400">Status:</span>
                    ${statusBadge}
                  </div>
                  <div class="sm:col-span-2 flex sm:justify-end">
                    <button type="button" data-action="open-account-detail" data-uid="${escapeHtml(acc.uid)}"
                      class="w-full sm:w-auto px-3.5 py-2 rounded-lg bg-elevated hover:bg-amber-500/15 hover:border-amber-400/50 hover:text-amber-200 border border-line-strong text-xs font-bold text-slate-100 transition-colors flex items-center justify-center gap-1.5">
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
      `;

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
            Daftar seluruh akun terdaftar beserta status keaktifannya. Klik <strong class="text-slate-200">Detail Akun</strong> untuk mengatur label publik, hak akses, atau status Active/Deactive.
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2.5">
          <button type="button" data-action="open-add-account"
            class="px-4 py-2.5 rounded-lg bg-amber-400 hover:bg-amber-300 text-slate-950 text-sm font-extrabold transition-colors flex items-center gap-2 shadow-sm">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
              <line x1="12" y1="5" x2="12" y2="19"></line>
              <line x1="5" y1="12" x2="19" y2="12"></line>
            </svg>
            <span>+ Tambah Akun Baru</span>
          </button>

          <button type="button" data-action="open-account-logs"
            class="px-4 py-2.5 rounded-lg bg-surface hover:bg-elevated border border-line-strong text-sm font-semibold text-slate-200 hover:text-white transition-colors flex items-center gap-2">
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
      <div class="grid grid-cols-3 gap-3 sm:gap-4">
        <div class="bg-surface border border-line rounded-xl p-4">
          <div class="text-[11px] sm:text-xs font-semibold uppercase tracking-wider text-slate-400">Total Akun</div>
          <div class="font-mono text-2xl sm:text-3xl font-extrabold text-white mt-1 tabular-nums">${allAccounts.length}</div>
        </div>
        <div class="bg-surface border border-line rounded-xl p-4">
          <div class="text-[11px] sm:text-xs font-semibold uppercase tracking-wider text-slate-400">Active</div>
          <div class="font-mono text-2xl sm:text-3xl font-extrabold text-emerald-400 mt-1 tabular-nums">${activeCount}</div>
        </div>
        <div class="bg-surface border border-line rounded-xl p-4">
          <div class="text-[11px] sm:text-xs font-semibold uppercase tracking-wider text-slate-400">Deactive</div>
          <div class="font-mono text-2xl sm:text-3xl font-extrabold text-red-400 mt-1 tabular-nums">${deactiveCount}</div>
        </div>
      </div>

      ${legacyBannerHtml}

      <!-- Read-only Search Filter -->
      <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div class="relative w-full sm:max-w-sm">
          <input id="accounts-search-input" type="text" value="${escapeHtml(state.accountSearch || '')}"
            placeholder="Cari email atau label akun..."
            class="w-full px-3.5 py-2.5 rounded-xl bg-surface border border-line focus:border-amber-400 focus:outline-none text-sm text-white placeholder-slate-500" />
        </div>
        <p class="text-xs text-slate-500">
          Akun Master terlindungi secara permanen dan tidak ditampilkan dalam daftar yang dapat diubah.
        </p>
      </div>

      ${listHtml}
    </div>
  `;

  const searchInput = document.getElementById('accounts-search-input');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      state.accountSearch = e.target.value;
      const pos = e.target.selectionStart;
      renderAccountsView();
      const restored = document.getElementById('accounts-search-input');
      if (restored) {
        restored.focus();
        if (typeof pos === 'number') restored.setSelectionRange(pos, pos);
      }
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
  const currentLabel = sanitizePublicLabel(acc.label, getDefaultLegacyLabel(uid));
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
            ${statusBadge}
          </div>
          <div class="text-xs text-slate-400 font-mono break-all">UID: ${escapeHtml(uid)}</div>
          <div class="text-xs text-slate-400 flex flex-wrap items-center gap-x-4 gap-y-1 pt-1">
            <span>Label Publik: <strong class="text-amber-300">${escapeHtml(currentLabel)}</strong></span>
            <span>Izin Aktif: <strong class="text-white">${enabledCount} / ${ALL_PERMISSION_KEYS.length}</strong></span>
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

      <!-- Public Identifier Label Editor (Non-sensitive replacement for email in public /rooms) -->
      <div class="bg-surface border border-line rounded-2xl p-5 space-y-3">
        <div>
          <h2 class="text-base font-extrabold text-white">Label Publik (Pengganti Email di Data Publik)</h2>
          <p class="text-xs text-slate-400 mt-0.5">
            Label ini dicatat pada field <span class="font-mono text-slate-300">createdBy</span> / <span class="font-mono text-slate-300">updatedBy</span> di Rundown Monitor publik agar alamat email login tidak terekspos.
          </p>
        </div>
        <form id="form-account-label" data-uid="${escapeHtml(uid)}" class="flex flex-col sm:flex-row gap-2.5">
          <input id="input-account-label" type="text" maxlength="40" required value="${escapeHtml(currentLabel)}"
            placeholder="Contoh: Admin Utama, Ketua, Staff Lapangan"
            class="flex-1 px-3.5 py-2.5 rounded-xl bg-canvas border border-line focus:border-amber-400 focus:outline-none text-sm text-white placeholder-slate-500" />
          <button type="submit" class="px-5 py-2.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 text-sm font-extrabold transition-colors shrink-0">
            Simpan Label
          </button>
        </form>
      </div>

      <!-- Structured Permission Switches -->
      <div class="space-y-4">
        <div>
          <h2 class="text-lg font-extrabold text-white">Kontrol Hak Akses per Modul</h2>
          <p class="text-xs text-slate-400 mt-0.5">Setiap perubahan switch langsung tersimpan real-time ke Firebase Realtime Database.</p>
        </div>
        <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
          ${permissionGroupsHtml}
        </div>
      </div>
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
              <p class="text-[11px] text-slate-400">Akun dibuat via secondary auth instance — sesi Master tetap aman.</p>
            </div>
          </div>
          <button type="button" data-action="close-add-account" class="text-slate-400 hover:text-white text-xl leading-none px-1">&times;</button>
        </div>

        <form id="form-add-account" autocomplete="off" class="p-6 space-y-5 overflow-y-auto">
          <div id="add-account-error" class="d-none px-3.5 py-2.5 rounded-xl bg-red-950/60 border border-red-700/80 text-xs text-red-200"></div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5" for="add-account-email">Email Akun Baru *</label>
              <input id="add-account-email" type="email" required autocomplete="off" placeholder="nama@camvis.com"
                class="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-line focus:border-amber-400 focus:outline-none text-sm text-white placeholder-slate-500" />
            </div>
            <div>
              <label class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5" for="add-account-password">Password Awal *</label>
              <input id="add-account-password" type="password" required minlength="6" autocomplete="new-password" placeholder="Minimal 6 karakter"
                class="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-line focus:border-amber-400 focus:outline-none text-sm text-white placeholder-slate-500" />
            </div>
          </div>

          <div>
            <label class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5" for="add-account-label">Label Publik (Non-Sensitif) *</label>
            <input id="add-account-label" type="text" required maxlength="40" placeholder="Contoh: Staff Rundown 1, Koordinator PIC"
              class="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-line focus:border-amber-400 focus:outline-none text-sm text-white placeholder-slate-500" />
            <p class="text-[11px] text-slate-400 mt-1">Ditampilkan pada data rundown publik sebagai pengganti email login (tidak boleh berupa email).</p>
          </div>

          <div class="space-y-2.5">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <div class="text-xs font-bold uppercase tracking-wider text-slate-300">Hak Akses Awal</div>
              <div class="flex items-center gap-1.5">
                <button type="button" data-action="add-account-preset" data-preset="standard"
                  class="px-2.5 py-1 rounded-md bg-elevated hover:bg-slate-700 border border-line text-[11px] font-semibold text-slate-200">
                  Admin Standar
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

  const form = document.getElementById('form-add-account');
  if (form) {
    form.addEventListener('submit', submitAddAccountForm);
  }
}

function applyAddAccountPreset(preset) {
  const checkboxes = document.querySelectorAll('[data-add-perm-key]');
  checkboxes.forEach((cb) => {
    const key = cb.dataset.addPermKey;
    if (preset === 'readonly') {
      cb.checked = key.endsWith('Read') && key !== 'adminSecretsRead';
    } else {
      cb.checked = key !== 'adminSecretsRead' && key !== 'adminSecretsWrite';
    }
  });
}

async function submitAddAccountForm(e) {
  e.preventDefault();
  if (!isMasterUser()) return;

  const emailEl = document.getElementById('add-account-email');
  const passEl = document.getElementById('add-account-password');
  const labelEl = document.getElementById('add-account-label');
  const errBox = document.getElementById('add-account-error');
  const submitBtn = document.getElementById('btn-submit-add-account');

  const email = (emailEl?.value || '').trim().toLowerCase();
  const password = passEl?.value || '';
  const rawLabel = (labelEl?.value || '').trim();

  const showErr = (msg) => {
    if (errBox) {
      errBox.textContent = msg;
      errBox.classList.remove('d-none');
    }
  };
  if (errBox) errBox.classList.add('d-none');

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    showErr('Masukkan alamat email yang valid.');
    return;
  }
  if (password.length < 6) {
    showErr('Password minimal harus 6 karakter.');
    return;
  }
  if (!rawLabel || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawLabel)) {
    showErr('Masukkan Label Publik yang valid dan bukan alamat email.');
    return;
  }

  const label = sanitizePublicLabel(rawLabel, 'Admin');
  const initialPerms = {};
  ALL_PERMISSION_KEYS.forEach((k) => {
    const cb = document.querySelector(`[data-add-perm-key="${k}"]`);
    initialPerms[k] = Boolean(cb && cb.checked);
  });

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Membuat Akun...';
  }

  let secondaryApp = null;
  let secondaryAuth = null;
  try {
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

    const nowTs = serverNow();
    const atomicUpdates = {
      [`userAccounts/${newUid}`]: {
        email,
        label,
        status: 'active',
        createdAt: nowTs,
        updatedAt: nowTs,
        createdBy: MASTER_UID,
        updatedBy: MASTER_UID
      },
      [`userPermissions/${newUid}`]: initialPerms
    };

    await update(ref(db), atomicUpdates);

    logAccountActivity({
      action: 'account_create',
      category: 'account',
      detail: `Master membuat akun baru ${email} (Label: ${label})`,
      target: newUid
    });

    closeAddAccountModal();
    showToast(`Akun "${email}" berhasil dibuat dan langsung aktif.`, 'success');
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
      [`userAccounts/${uid}/updatedBy`]: MASTER_UID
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
  const raw = (input?.value || '').trim();
  if (!raw || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
    showToast('Label publik wajib diisi dan tidak boleh berupa alamat email.', 'warning');
    return;
  }

  const cleanLabel = sanitizePublicLabel(raw, 'Admin');
  try {
    await update(ref(db), {
      [`userAccounts/${uid}/label`]: cleanLabel,
      [`userAccounts/${uid}/updatedAt`]: serverNow(),
      [`userAccounts/${uid}/updatedBy`]: MASTER_UID
    });

    logAccountActivity({
      action: 'account_label',
      category: 'account',
      detail: `Master mengubah label publik ${acc.email || uid} menjadi "${cleanLabel}"`,
      target: uid
    });

    showToast(`Label publik diperbarui menjadi "${cleanLabel}".`, 'success');
  } catch (err) {
    handleWriteError(err, 'Gagal menyimpan label publik.');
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
          [`userAccounts/${uid}/updatedBy`]: MASTER_UID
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
      status: 'active',
      createdAt: nowTs,
      updatedAt: nowTs,
      createdBy: MASTER_UID,
      updatedBy: MASTER_UID
    };
    if (!state.managedPermissions?.[item.uid]) {
      updates[`userPermissions/${item.uid}`] = getLegacyFallbackPermissions(item.uid);
    }
  });

  try {
    await update(ref(db), updates);
    logAccountActivity({
      action: 'account_sync',
      category: 'account',
      detail: `Master menyinkronkan ${missing.length} akun eksisting ke database Account Management`,
      target: 'legacy_sync'
    });
    showToast(`${missing.length} akun eksisting berhasil disinkronkan.`, 'success');
  } catch (err) {
    handleWriteError(err, 'Gagal menyinkronkan akun lama ke database.');
  }
}

export {
  applyAddAccountPreset,
  closeAddAccountModal,
  confirmToggleAccountStatus,
  ensureMasterAccountLogsSubscribed,
  ensureMasterAccountsSubscribed,
  openAddAccountModal,
  renderAccountDetailView,
  renderAccountLogsView,
  renderAccountsView,
  saveAccountLabel,
  syncLegacyAccountsToDb,
  toggleAccountPermissionSwitch,
  unmountAccountsView,
  unsubscribeMasterAccountLogs,
  unsubscribeMasterAccounts
};
