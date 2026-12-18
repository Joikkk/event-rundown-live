import {
  db,
  push,
  ref,
  remove,
  runTransaction,
  update
} from './firebase.js';
import {
  isMobileOrStandalone,
  navigateTo
} from './main.js';
import {
  canAccessEdufair,
  canAccessRecruitment,
  canAccessSelfPortal,
  canSubmitOwnUangKasPayment,
  canViewRegulerRecap,
  canViewUangKasLedger,
  getActorLabel,
  hasPermission,
  isMasterUser,
  isMemberUser,
  logAccountActivity
} from './permissions.js';
import {
  renderRoomDetail
} from './room-detail.js';
import {
  state
} from './state.js';
import {
  addMinutesToHHMM,
  calculateDelayMinutes,
  computeRoomStats,
  cvIcon,
  escapeHtml,
  filterRoomsForCurrentUser,
  formatCountdown,
  formatDateLongId,
  formatDateReadable,
  formatDelayDuration,
  formatHHMMSS,
  getActiveRoomList,
  getEffectiveRoomSnapshot,
  getHistoryRoomList,
  getInitials,
  getLiveEffectiveDelay,
  getSortedItems,
  handleWriteError,
  openConfirm,
  parsePlannedTimestamp,
  renderDelayBadge,
  requirePermission,
  serverNow,
  showToast
} from './utils.js';

// ---------- 7.0. DESKTOP WORKSPACE VIEW (ADMIN + DESKTOP ONLY, DYNAMIC DOM) ----------
function getGreetingPrefix(nowMs = serverNow()) {
  const hr = new Date(nowMs).getHours();
  if (hr < 11) return 'Selamat pagi';
  if (hr < 15) return 'Selamat siang';
  if (hr < 19) return 'Selamat sore';
  return 'Selamat malam';
}

function renderWorkspaceView(shouldRender) {
  const wsEl = document.getElementById('view-workspace');
  if (!wsEl) return;

  if (!shouldRender || !state.isAdmin || isMobileOrStandalone()) {
    wsEl.innerHTML = '';
    wsEl.classList.add('d-none');
    delete wsEl.dataset.mounted;
    return;
  }

  wsEl.classList.remove('d-none');
  const nowMs = serverNow();
  const canJadwal = hasPermission('picSchedulesRead');
  const canAbsensi = hasPermission('picAttendanceRead');
  const canPics = hasPermission('picsRead');
  const canEdufair = canAccessEdufair();
  const canRecruitment = canAccessRecruitment();
  const hasSelfPortal = canAccessSelfPortal();

  const activeRooms = filterRoomsForCurrentUser(getActiveRoomList()).map((r) => getEffectiveRoomSnapshot(r, nowMs));
  const liveRooms = activeRooms.filter((r) => r.showState === 'live');
  const delayedRooms = liveRooms.filter((r) => {
    const st = computeRoomStats(r);
    if (!st.activeItem) return (r.currentDelayMinutes || 0) > 0;
    return getLiveEffectiveDelay(st.activeItem, nowMs).isDelayed;
  });

  const totalPics = Object.keys(state.pics || {}).length;
  const actorName = isMasterUser() ? 'Master' : getActorLabel();
  const firstName = String(actorName || 'Tim Camvis').trim().split(/\s+/)[0] || 'Tim Camvis';
  const greeting = getGreetingPrefix(nowMs);
  const todayLabel = formatDateLongId(nowMs, true);
  const isOffline = !state.connected;

  const recLoadedCount = state.recruitmentLoaded
    ? Object.values(state.recruitmentApplicants || {}).filter((a) => a && a.status !== 'deleted').length
    : null;
  const oprecMeta = state.publicOprecStatus || {};
  const recSubText = recLoadedCount !== null
    ? `${recLoadedCount} pendaftar tercatat`
    : (oprecMeta.loaded
        ? `${oprecMeta.name || 'Oprec'} • ${oprecMeta.isOpen ? 'Pendaftaran dibuka' : 'Pendaftaran ditutup'}`
        : 'Kelola periode Oprec, form registrasi, seleksi, & jadwal.');

  const recapTitle = hasSelfPortal ? 'Recap Absen' : 'Absensi PIC';
  const recapDesc = hasSelfPortal
    ? 'Verifikasi kehadiran PIC/BPH, approval, pantau budget event, & status Paid.'
    : 'Verifikasi kehadiran PIC/BPH, pantau budget event, & kelola PIC Fee.';

  wsEl.innerHTML = `
    <div class="max-w-6xl mx-auto py-4 sm:py-6 space-y-6">
      <!-- Greeting & Date Hero Header -->
      <div class="cv-card p-6 sm:p-7 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div class="space-y-1.5">
          <div class="text-xs font-bold uppercase tracking-wider text-slate-400">${escapeHtml(todayLabel)}</div>
          <h1 class="font-display text-2xl sm:text-3xl font-bold text-white leading-tight">
            ${escapeHtml(greeting)}, ${escapeHtml(firstName)}
          </h1>
          <p class="text-sm text-slate-400">Pilih modul operasional Campus Visit UMN yang ingin kamu kelola.</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <span class="cv-badge cv-badge-navy">${escapeHtml(actorName)}</span>
        </div>
      </div>

      ${isOffline ? `
        <div class="rounded-xl bg-[#FEF3F2] border border-[#F04438]/40 px-4 py-3 flex items-center gap-2.5 text-xs sm:text-sm font-semibold text-[#B42318]">
          ${cvIcon('wifiOff', 16)}
          <span>Offline. Perubahan akan disinkronkan saat koneksi kembali.</span>
        </div>
      ` : ''}

      <!-- Primary Operational Grid -->
      <section class="space-y-3">
        <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-400 px-0.5">Operasional Utama</h2>
        <div class="cv-ws-grid">
          <!-- Wide Featured Card: Rundown Monitor -->
          <button type="button" data-action="workspace-open-monitor" class="cv-ws-card is-wide">
            <div class="flex items-start justify-between gap-4">
              <div class="flex items-start gap-3.5 min-w-0">
                <span class="cv-ws-icon">${cvIcon('monitorPulse', 20)}</span>
                <div class="min-w-0 space-y-1">
                  <div class="text-base font-extrabold text-white">Rundown Monitor</div>
                  <p class="text-xs sm:text-sm text-slate-400 leading-relaxed">
                    Pantau jalannya rundown kegiatan di tiap ruangan secara real-time.
                  </p>
                </div>
              </div>
              <span class="text-slate-400 shrink-0">${cvIcon('chevronRight', 18)}</span>
            </div>
            <div class="flex flex-wrap items-center gap-2 pt-3 border-t border-line/70 text-xs font-bold tnum">
              <span class="cv-badge cv-badge-navy">${activeRooms.length} ruangan aktif</span>
              <span class="cv-badge ${liveRooms.length > 0 ? 'cv-badge-success' : 'cv-badge-neutral'}">${liveRooms.length} live</span>
              <span class="cv-badge ${delayedRooms.length > 0 ? 'cv-badge-danger' : 'cv-badge-neutral'}">${delayedRooms.length} delay</span>
            </div>
          </button>

          ${canJadwal ? `
            <button type="button" data-action="workspace-open-jadwal" class="cv-ws-card">
              <div class="flex items-start justify-between gap-3">
                <div class="flex items-start gap-3 min-w-0">
                  <span class="cv-ws-icon">${cvIcon('calendarDots', 20)}</span>
                  <div class="min-w-0 space-y-1">
                    <div class="text-base font-bold text-white">Jadwal PIC</div>
                    <p class="text-xs text-slate-400 leading-relaxed">Cek ketersediaan jadwal PIC berdasarkan tanggal &amp; jam acara.</p>
                  </div>
                </div>
                <span class="text-slate-400 shrink-0">${cvIcon('chevronRight', 18)}</span>
              </div>
            </button>
          ` : ''}

          ${canAbsensi ? `
            <button type="button" data-action="workspace-open-absensi" class="cv-ws-card">
              <div class="flex items-start justify-between gap-3">
                <div class="flex items-start gap-3 min-w-0">
                  <span class="cv-ws-icon">${cvIcon('clipboardCheck', 20)}</span>
                  <div class="min-w-0 space-y-1">
                    <div class="text-base font-bold text-white">${escapeHtml(recapTitle)}</div>
                    <p class="text-xs text-slate-400 leading-relaxed">${escapeHtml(recapDesc)}</p>
                  </div>
                </div>
                <span class="text-slate-400 shrink-0">${cvIcon('chevronRight', 18)}</span>
              </div>
            </button>
          ` : ''}

          ${canEdufair ? `
            <button type="button" data-action="workspace-open-edufair" class="cv-ws-card">
              <div class="flex items-start justify-between gap-3">
                <div class="flex items-start gap-3 min-w-0">
                  <span class="cv-ws-icon">${cvIcon('schoolBuilding', 20)}</span>
                  <div class="min-w-0 space-y-1">
                    <div class="text-base font-bold text-white">Edufair</div>
                    <p class="text-xs text-slate-400 leading-relaxed">List Edufair, BS Transport &amp; rekap absensi sekolah.</p>
                  </div>
                </div>
                <span class="text-slate-400 shrink-0">${cvIcon('chevronRight', 18)}</span>
              </div>
            </button>
          ` : ''}

          ${canRecruitment ? `
            <button type="button" data-action="workspace-open-recruitment" class="cv-ws-card">
              <div class="flex items-start justify-between gap-3">
                <div class="flex items-start gap-3 min-w-0">
                  <span class="cv-ws-icon">${cvIcon('userPlus', 20)}</span>
                  <div class="min-w-0 space-y-1">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="text-base font-bold text-white">Recruitment (Oprec)</span>
                      ${oprecMeta.loaded ? `<span class="cv-badge ${oprecMeta.isOpen ? 'cv-badge-success' : 'cv-badge-neutral'}">${oprecMeta.isOpen ? 'Dibuka' : 'Ditutup'}</span>` : ''}
                    </div>
                    <p class="text-xs text-slate-400 leading-relaxed">${escapeHtml(recSubText)}</p>
                  </div>
                </div>
                <span class="text-slate-400 shrink-0">${cvIcon('chevronRight', 18)}</span>
              </div>
            </button>
          ` : ''}

          ${canPics ? `
            <button type="button" data-action="workspace-open-pic-data" class="cv-ws-card">
              <div class="flex items-start justify-between gap-3">
                <div class="flex items-start gap-3 min-w-0">
                  <span class="cv-ws-icon">${cvIcon('users', 20)}</span>
                  <div class="min-w-0 space-y-1">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="text-base font-bold text-white">Data PIC</span>
                      <span id="ws-pic-count-pill" class="cv-badge cv-badge-neutral tnum">${totalPics} PIC</span>
                    </div>
                    <p class="text-xs text-slate-400 leading-relaxed">Master data, kontak, rekening &amp; jadwal mingguan seluruh PIC.</p>
                  </div>
                </div>
                <span class="text-slate-400 shrink-0">${cvIcon('chevronRight', 18)}</span>
              </div>
            </button>
          ` : ''}
        </div>
      </section>

      ${hasSelfPortal ? `
        <!-- Personal Portal Quick Access (BPH / Ca-BPH) -->
        <section class="space-y-3">
          <h2 class="text-xs font-extrabold uppercase tracking-wider text-slate-400 px-0.5">Personal</h2>
          <div class="cv-ws-grid">
            <button type="button" data-action="member-open-attendance" class="cv-ws-card">
              <div class="flex items-start justify-between gap-3">
                <div class="flex items-start gap-3 min-w-0">
                  <span class="cv-ws-icon">${cvIcon('userCheck', 20)}</span>
                  <div class="min-w-0 space-y-1">
                    <div class="text-base font-bold text-white">Absensi</div>
                    <p class="text-xs text-slate-400 leading-relaxed">Catat kehadiran &amp; pantau fee pribadi kamu.</p>
                  </div>
                </div>
                <span class="text-slate-400 shrink-0">${cvIcon('chevronRight', 18)}</span>
              </div>
            </button>
            <button type="button" data-action="member-open-profile" class="cv-ws-card">
              <div class="flex items-start justify-between gap-3">
                <div class="flex items-start gap-3 min-w-0">
                  <span class="cv-ws-icon">${cvIcon('user', 20)}</span>
                  <div class="min-w-0 space-y-1">
                    <div class="text-base font-bold text-white">Profil Saya</div>
                    <p class="text-xs text-slate-400 leading-relaxed">Profil, jadwal kuliah &amp; pengaturan password akun.</p>
                  </div>
                </div>
                <span class="text-slate-400 shrink-0">${cvIcon('chevronRight', 18)}</span>
              </div>
            </button>
          </div>
        </section>
      ` : ''}
    </div>
  `;
  wsEl.dataset.mounted = 'true';
}

// ---------- 7.0B. MOBILE BOTTOM NAVIGATION BAR (ADMIN / BPH / CA-BPH + MOBILE/APK ONLY, DYNAMIC DOM) ----------
let mobileMenuSheetCloseTimer = null;

function closeMobileMenuSheet() {
  const sheetRoot = document.getElementById('mobile-menu-sheet-root');
  if (!sheetRoot || !sheetRoot.firstElementChild) return;
  const rootEl = sheetRoot.querySelector('.camvis-sheet-root');
  const panelEl = sheetRoot.querySelector('.camvis-sheet-panel');
  if (panelEl) {
    panelEl.classList.remove('is-dragging');
    panelEl.style.transform = '';
  }
  if (rootEl) rootEl.classList.remove('is-open');
  clearTimeout(mobileMenuSheetCloseTimer);
  mobileMenuSheetCloseTimer = setTimeout(() => {
    const latest = document.getElementById('mobile-menu-sheet-root');
    if (latest) latest.innerHTML = '';
  }, 240);
}

function buildSheetRowHtml(item) {
  return `
    <button type="button" data-action="mobile-menu-sheet-nav" data-route="${item.route}"${item.active ? ' aria-current="page"' : ''}
      class="camvis-sheet-row${item.active ? ' is-active' : ''}">
      <div class="camvis-sheet-row-left">
        <span class="camvis-sheet-icon-box">
          ${item.icon}
        </span>
        <span class="camvis-sheet-row-label">${escapeHtml(item.label)}</span>
      </div>
      <span class="camvis-sheet-chevron">${cvIcon('chevronRight', 18)}</span>
    </button>
  `;
}

function openMobileMenuSheet() {
  if (!(state.isAdmin && isMobileOrStandalone())) return;
  const sheetRoot = document.getElementById('mobile-menu-sheet-root');
  if (!sheetRoot) return;
  clearTimeout(mobileMenuSheetCloseTimer);

  const canViewKas = canViewUangKasLedger();
  const hasSelfPortal = canAccessSelfPortal();
  const operationalItems = [];
  const personalItems = [];

  if (canViewKas) {
    operationalItems.push({ route: 'uang-kas', label: 'Uang Kas', active: state.view === 'uang-kas', icon: cvIcon('banknote', 18) });
  }
  if (canAccessEdufair()) {
    operationalItems.push({ route: 'bs-edufair', label: 'Edufair', active: state.view === 'bs-edufair', icon: cvIcon('schoolBuilding', 18) });
  }
  if (canAccessRecruitment()) {
    operationalItems.push({ route: 'recruitment', label: 'Recruitment', active: state.view === 'recruitment', icon: cvIcon('userPlus', 18) });
  }
  if (canViewRegulerRecap()) {
    operationalItems.push({ route: 'reguler', label: 'Reguler', active: state.view === 'reguler', icon: cvIcon('calendarCheck', 18) });
  }
  if (hasPermission('picsRead')) {
    operationalItems.push({ route: 'pic-data', label: 'Data PIC', active: state.view === 'pic-data' || state.view === 'pic-detail', icon: cvIcon('users', 18) });
  }
  if (isMasterUser()) {
    operationalItems.push({
      route: 'accounts',
      label: 'Kelola Akun',
      active: state.view === 'accounts' || state.view === 'account-detail' || state.view === 'account-logs',
      icon: cvIcon('shield', 18)
    });
  }

  if (hasSelfPortal) {
    personalItems.push({ route: 'my-attendance', label: 'Absensi Saya', active: state.view === 'my-attendance', icon: cvIcon('userCheck', 18) });
    if (canSubmitOwnUangKasPayment()) {
      personalItems.push({ route: 'my-uang-kas', label: 'Uang Kas Saya', active: state.view === 'my-uang-kas', icon: cvIcon('banknote', 18) });
    }
    personalItems.push({ route: 'my-profile', label: 'Profil Saya', active: state.view === 'my-profile', icon: cvIcon('user', 18) });
  }

  const actorName = isMasterUser() ? 'Master Camvis' : getActorLabel();
  const roleLabel = isMasterUser() ? 'Mode Master' : (state.accountRole === 'bph' ? 'BPH' : (state.accountRole === 'ca-bph' ? 'Ca-BPH' : 'Admin'));

  sheetRoot.innerHTML = `
    <div class="camvis-sheet-root">
      <div data-action="mobile-menu-sheet-close" class="camvis-sheet-backdrop"></div>
      <div data-sheet-panel role="dialog" aria-modal="true" aria-label="Menu Navigasi" class="camvis-sheet-panel">
        <div class="camvis-sheet-header">
          <div class="camvis-sheet-handle"></div>
          <div class="camvis-sheet-header-row">
            <h2 class="camvis-sheet-title">Menu</h2>
            <button type="button" data-action="mobile-menu-sheet-close" aria-label="Tutup Menu" class="camvis-sheet-close">
              ${cvIcon('x', 18)}
            </button>
          </div>
        </div>
        <div class="camvis-sheet-list space-y-1">
          ${operationalItems.length > 0 ? `
            <div class="cv-sheet-group-label">Operasional</div>
            ${operationalItems.map(buildSheetRowHtml).join('')}
          ` : ''}
          ${personalItems.length > 0 ? `
            <div class="cv-sheet-group-label">Personal</div>
            ${personalItems.map(buildSheetRowHtml).join('')}
          ` : ''}
          <div class="cv-sheet-identity">
            <div class="flex items-center gap-2.5 min-w-0">
              <span class="w-9 h-9 rounded-full bg-[#012750] text-[#F2C94C] text-xs font-extrabold inline-flex items-center justify-center shrink-0">
                ${escapeHtml(getInitials(actorName))}
              </span>
              <div class="min-w-0">
                <div class="text-sm font-bold text-white truncate">${escapeHtml(actorName)}</div>
                <div class="text-xs text-slate-400 truncate">${escapeHtml(state.user?.email || roleLabel)}</div>
              </div>
            </div>
            <span class="cv-badge cv-badge-navy shrink-0">${escapeHtml(roleLabel)}</span>
          </div>
        </div>
      </div>
    </div>
  `;

  const rootEl = sheetRoot.querySelector('.camvis-sheet-root');
  const panelEl = sheetRoot.querySelector('.camvis-sheet-panel');
  if (panelEl) {
    let startY = 0;
    let currentDeltaY = 0;
    let dragging = false;
    let startTs = 0;

    const listEl = panelEl.querySelector('.camvis-sheet-list');
    panelEl.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      const inHeader = Boolean(e.target && e.target.closest && e.target.closest('.camvis-sheet-header'));
      if (!inHeader && listEl && listEl.scrollTop > 0) return;
      startY = e.touches[0].clientY;
      currentDeltaY = 0;
      startTs = Date.now();
      dragging = true;
      panelEl.classList.add('is-dragging');
    }, { passive: true });

    panelEl.addEventListener('touchmove', (e) => {
      if (!dragging || e.touches.length !== 1) return;
      const dy = e.touches[0].clientY - startY;
      if (dy > 0) {
        currentDeltaY = dy;
        panelEl.style.transform = `translateY(${dy}px)`;
      } else {
        currentDeltaY = 0;
        panelEl.style.transform = 'translateY(0)';
      }
    }, { passive: true });

    const finishSwipe = () => {
      if (!dragging) return;
      dragging = false;
      panelEl.classList.remove('is-dragging');
      const elapsed = Math.max(1, Date.now() - startTs);
      const velocity = currentDeltaY / elapsed;
      if (currentDeltaY > 72 || (currentDeltaY > 28 && velocity > 0.45)) {
        closeMobileMenuSheet();
      } else {
        panelEl.style.transform = '';
      }
      currentDeltaY = 0;
    };

    panelEl.addEventListener('touchend', finishSwipe, { passive: true });
    panelEl.addEventListener('touchcancel', finishSwipe, { passive: true });
  }

  requestAnimationFrame(() => {
    if (rootEl) rootEl.classList.add('is-open');
  });
}

function renderMobileBottomNav() {
  const root = document.getElementById('mobile-bottom-nav-root');
  const toastContainer = document.getElementById('toast-container');
  if (!root) return;

  const shouldMount = state.isAdmin && isMobileOrStandalone();
  if (!shouldMount) {
    root.innerHTML = '';
    closeMobileMenuSheet();
    document.body.classList.remove('pb-24', 'has-mobile-bnav');
    if (toastContainer) {
      toastContainer.classList.remove('bottom-24');
      toastContainer.classList.add('bottom-5');
    }
    return;
  }

  document.body.classList.add('pb-24', 'has-mobile-bnav');
  if (toastContainer) {
    toastContainer.classList.remove('bottom-5');
    toastContainer.classList.add('bottom-24');
  }

  const isMonitorActive = state.view === 'monitor' || state.view === 'room' || state.view === 'history';
  const isJadwalActive = state.view === 'jadwal';
  const isAbsensiActive = state.view === 'absensi';
  const isMenuActive = [
    'uang-kas', 'bs-edufair', 'reguler', 'recruitment', 'pic-data', 'pic-detail',
    'accounts', 'account-detail', 'account-logs',
    'my-profile', 'my-attendance', 'my-uang-kas'
  ].includes(state.view);

  const activeRoomCount = filterRoomsForCurrentUser(getActiveRoomList()).length;

  const compactTabs = [
    {
      action: 'bottom-nav-monitor',
      label: 'Monitor',
      active: isMonitorActive,
      badge: activeRoomCount,
      icon: cvIcon('monitorLive', 20)
    }
  ];

  if (hasPermission('picSchedulesRead')) {
    compactTabs.push({
      action: 'bottom-nav-jadwal',
      label: 'Jadwal',
      active: isJadwalActive,
      icon: cvIcon('calendarDots', 20)
    });
  }

  if (hasPermission('picAttendanceRead')) {
    compactTabs.push({
      action: 'bottom-nav-absensi',
      label: canAccessSelfPortal() ? 'Rekap' : 'Absensi',
      active: isAbsensiActive,
      icon: cvIcon('clipboardList', 20)
    });
  }

  compactTabs.push({
    action: 'mobile-menu-sheet-open',
    label: 'Menu',
    active: isMenuActive,
    icon: cvIcon('layoutGrid', 20)
  });

  const compactHtml = compactTabs.map((t) => `
    <button type="button" data-action="${t.action}"${t.active ? ' aria-current="page"' : ''} class="cv-bnav-btn${t.active ? ' is-active' : ''}">
      <span class="relative inline-flex items-center justify-center">
        ${t.icon}
        ${typeof t.badge === 'number' && t.badge > 0 ? `<span class="absolute -top-1.5 -right-2.5 min-w-[16px] h-4 px-1 rounded-full bg-[#F2C94C] text-[#012750] text-[10px] font-extrabold leading-4 text-center tnum">${t.badge}</span>` : ''}
      </span>
      <span class="cv-bnav-label">${escapeHtml(t.label)}</span>
    </button>
  `).join('');

  root.innerHTML = `
    <nav aria-label="Navigasi Bawah" class="cv-bottom-nav">
      <div class="cv-bnav-inner" style="grid-template-columns:repeat(${compactTabs.length},minmax(0,1fr));">
        ${compactHtml}
      </div>
    </nav>
  `;
}

function renderMemberMobileBottomNav() {
  const root = document.getElementById('mobile-bottom-nav-root');
  const toastContainer = document.getElementById('toast-container');
  if (!root || !isMemberUser() || !isMobileOrStandalone()) return;

  document.body.classList.add('pb-24', 'has-mobile-bnav');
  if (toastContainer) {
    toastContainer.classList.remove('bottom-5');
    toastContainer.classList.add('bottom-24');
  }

  const tabs = [
    { action: 'bottom-nav-monitor', label: 'Monitor', active: state.view === 'monitor' || state.view === 'room', icon: cvIcon('monitor', 20) },
    { action: 'member-open-edufair', label: 'Edufair', active: state.view === 'my-edufair', icon: cvIcon('schoolBuilding', 20) },
    { action: 'member-open-attendance', label: 'Absensi', active: state.view === 'my-attendance', icon: cvIcon('clipboardCheck', 20) },
    { action: 'member-open-uang-kas', label: 'Uang Kas', active: state.view === 'my-uang-kas', icon: cvIcon('banknote', 20) },
    { action: 'member-open-profile', label: 'Profil', active: state.view === 'my-profile', icon: cvIcon('user', 20) }
  ];

  root.innerHTML = `
    <nav aria-label="Navigasi Bawah Member" class="cv-bottom-nav">
      <div class="cv-bnav-inner" data-cols="5" style="grid-template-columns:repeat(5,minmax(0,1fr));">
        ${tabs.map((t) => `
          <button type="button" data-action="${t.action}"${t.active ? ' aria-current="page"' : ''} class="cv-bnav-btn${t.active ? ' is-active' : ''}">
            ${t.icon}
            <span class="cv-bnav-label">${escapeHtml(t.label)}</span>
          </button>
        `).join('')}
      </div>
    </nav>
  `;
}

// ---------- 7A. MASTER MONITOR RENDER ----------
function renderMasterMonitor(activeRooms, historyRooms) {
  const nowMs = serverNow();
  const visibleRooms = filterRoomsForCurrentUser(activeRooms);
  const effectiveRooms = visibleRooms.map(r => getEffectiveRoomSnapshot(r, nowMs));
  const liveRooms = effectiveRooms.filter(r => r.showState === 'live');
  const delayedRooms = liveRooms.filter(r => {
    const st = computeRoomStats(r);
    if (!st.activeItem) return (r.currentDelayMinutes || 0) > 0;
    return getLiveEffectiveDelay(st.activeItem, nowMs).isDelayed;
  });

  // Count active rooms per eventGroupId so multi-rundown Event Groups show a clear badge
  const evgCounts = new Map();
  effectiveRooms.forEach((r) => {
    if (r.eventGroupId) {
      evgCounts.set(r.eventGroupId, (evgCounts.get(r.eventGroupId) || 0) + 1);
    }
  });

  const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
  setTxt('stat-total-rooms', effectiveRooms.length);
  setTxt('stat-live-rooms', liveRooms.length);
  setTxt('stat-total-rooms-m', effectiveRooms.length);
  setTxt('stat-live-rooms-m', liveRooms.length);

  const delayValEl = document.getElementById('stat-delayed-rooms');
  const delayCardEl = document.getElementById('stat-delay-card');
  const delayValMobEl = document.getElementById('stat-delayed-rooms-m');
  const delayCardMobEl = document.getElementById('stat-delay-card-m');
  if (delayValEl) delayValEl.textContent = delayedRooms.length;
  if (delayValMobEl) delayValMobEl.textContent = delayedRooms.length;
  if (delayedRooms.length > 0) {
    if (delayValEl) delayValEl.className = 'font-mono text-2xl sm:text-3xl font-extrabold text-red-400 mt-1 tabular-nums';
    if (delayCardEl) delayCardEl.className = 'bg-red-950/40 border border-red-700/80 rounded-xl p-4 transition-colors';
    if (delayValMobEl) delayValMobEl.className = 'font-mono text-lg font-extrabold text-red-400 mt-0.5 tabular-nums';
    if (delayCardMobEl) delayCardMobEl.className = 'bg-red-950/40 border border-red-700/80 rounded-xl px-3 py-2 text-center transition-colors';
  } else {
    if (delayValEl) delayValEl.className = 'font-mono text-2xl sm:text-3xl font-extrabold text-slate-300 mt-1 tabular-nums';
    if (delayCardEl) delayCardEl.className = 'bg-surface border border-line rounded-xl p-4 transition-colors';
    if (delayValMobEl) delayValMobEl.className = 'font-mono text-lg font-extrabold text-slate-300 mt-0.5 tabular-nums';
    if (delayCardMobEl) delayCardMobEl.className = 'bg-surface border border-line rounded-xl px-3 py-2 text-center transition-colors';
  }

  const grid = document.getElementById('monitor-rooms-grid');
  const emptyEl = document.getElementById('monitor-empty');

  if (effectiveRooms.length === 0) {
    grid.innerHTML = '';
    emptyEl.classList.remove('d-none');
    return;
  }

  emptyEl.classList.add('d-none');
  grid.innerHTML = effectiveRooms.map(room => {
    const stats = computeRoomStats(room);
    const isLive = room.showState === 'live' && stats.activeItem;
    const liveDelay = isLive ? getLiveEffectiveDelay(stats.activeItem, nowMs) : null;
    const delayMin = isLive ? liveDelay.effectiveDelayMin : 0;
    const isDelayed = isLive && liveDelay.isDelayed;
    const isLastCue = isLive && stats.activeIdx === stats.totalItems - 1;

    const cardBorder = isDelayed
      ? 'border-red-600/90 shadow-lg shadow-red-950/30'
      : isLive
        ? 'border-emerald-600/60'
        : 'border-line';

    const topStrip = isDelayed
      ? 'bg-red-600'
      : isLive
        ? 'bg-emerald-500'
        : 'bg-slate-600';

    const evgRoomCount = room.eventGroupId ? (evgCounts.get(room.eventGroupId) || 1) : 1;
    const assignedCount = room.assignedPicIds ? Object.keys(room.assignedPicIds).length : 0;
    const evgBadge = evgRoomCount > 1
      ? ` <span class="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider bg-brand/15 text-brand-soft border border-brand/40">Event Group &bull; ${evgRoomCount} Rundown</span>`
      : '';

    const statusBadge = isLive
      ? `<span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-[11px] font-extrabold uppercase tracking-wider ${isDelayed ? 'bg-red-600 text-white' : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'}">
           <span class="w-1.5 h-1.5 rounded-full ${isDelayed ? 'bg-white' : 'bg-emerald-400'} animate-live-dot"></span>
           LIVE
         </span>${evgBadge}`
      : `<span class="inline-flex items-center px-2.5 py-0.5 rounded-md text-[11px] font-bold uppercase tracking-wider bg-elevated text-slate-400 border border-line">
           STANDBY
         </span>${room.autoStart ? ` <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider bg-emerald-500/15 text-emerald-300 border border-emerald-500/40"><span class="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-live-dot"></span>AUTO START</span>` : ''}${evgBadge}`;

    const activeBlock = isLive
      ? `
        <div class="rounded-xl p-4 border ${isDelayed ? 'bg-red-950/45 border-red-700/80' : 'bg-canvas/90 border-line'} space-y-3">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] font-bold uppercase tracking-wider ${isDelayed ? 'text-red-300' : 'text-emerald-400'}">
              CUE #${stats.activeIdx + 1} / ${stats.totalItems} &bull; SEDANG BERJALAN
            </span>
            ${renderDelayBadge(delayMin, 'sm')}
          </div>

          <div>
            <div class="text-lg font-extrabold text-white leading-snug line-clamp-2">${escapeHtml(stats.activeItem.title)}</div>
            <div class="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-300">
              <span class="flex items-center gap-1">
                <span class="text-slate-500 font-semibold">PIC:</span>
                <span class="font-semibold text-slate-100">${escapeHtml(stats.activeItem.pic || '-')}</span>
              </span>
              <span class="font-mono text-slate-400">
                Rencana <strong class="text-slate-200">${escapeHtml(stats.activeItem.startTime)}</strong>
                &rarr; Aktual <strong class="${isDelayed ? 'text-red-300' : 'text-emerald-300'}">${escapeHtml((stats.activeItem.actualStartTime || '').slice(0, 5) || '--:--')}</strong>
              </span>
            </div>
          </div>

          <!-- Live Timer & Progress -->
          <div class="pt-1 space-y-1.5">
            <div class="flex items-baseline justify-between font-mono text-xs">
              <span class="text-slate-400">SISA WAKTU (${stats.activeItem.duration} mnt)</span>
              <span class="live-remaining-timer font-extrabold text-base tabular-nums text-white"
                    data-start-ts="${stats.activeItem.actualStartTs || ''}"
                    data-duration-min="${stats.activeItem.duration || 0}">--:--</span>
            </div>
            <div class="w-full h-2 rounded-full bg-elevated overflow-hidden">
              <div class="live-progress-bar h-full rounded-full bg-emerald-400 transition-all duration-500"
                   data-start-ts="${stats.activeItem.actualStartTs || ''}"
                   data-duration-min="${stats.activeItem.duration || 0}"
                   style="width: 0%"></div>
            </div>
          </div>
        </div>
      `
      : `
        <div class="rounded-xl p-4 border border-line bg-canvas/60 text-center space-y-1.5">
          <div class="text-xs font-bold uppercase tracking-wider text-slate-400">Menunggu Mulai</div>
          <div class="text-sm font-semibold text-slate-200">
            ${stats.totalItems > 0
              ? `Sesi #1: ${escapeHtml(stats.items[0].title)} (${escapeHtml(stats.items[0].startTime)})`
              : 'Belum ada item rundown'}
          </div>
          <div class="text-xs text-slate-500">${stats.totalItems} item terdaftar</div>
        </div>
      `;

    const nextProjectedStart = (isLive && isDelayed && stats.nextItem)
      ? addMinutesToHHMM(stats.nextItem.startTime, delayMin)
      : '';
    const nextTimeHtml = nextProjectedStart
      ? `<span class="text-slate-500 line-through mr-1.5 text-[11px]">${escapeHtml(stats.nextItem.startTime)}</span><span class="text-red-300">Est. ${escapeHtml(nextProjectedStart)}</span>`
      : `<span class="text-slate-200">${escapeHtml(stats.nextItem ? stats.nextItem.startTime : '')}</span>`;

    const nextBlock = stats.nextItem
      ? `
        <div class="px-3.5 py-2.5 rounded-lg bg-elevated/60 border border-line/80 text-xs space-y-1">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[10px] font-bold uppercase tracking-wider text-slate-400">NEXT UP</span>
            <span class="font-mono font-bold shrink-0">${nextTimeHtml}</span>
          </div>
          <div class="flex items-center justify-between gap-2.5 min-w-0">
            <span class="w-[70%] font-bold text-white truncate">${escapeHtml(stats.nextItem.title)}</span>
            <span class="w-[30%] text-[11px] text-slate-400 text-right truncate">${escapeHtml(stats.nextItem.pic || '')}</span>
          </div>
        </div>
      `
      : isLive
        ? `<div class="px-3.5 py-2.5 rounded-lg bg-elevated/40 border border-line/60 text-xs text-slate-400 flex items-center justify-between">
             <span>Sesi terakhir sedang berlangsung</span>
             <span class="font-mono text-emerald-400 font-semibold">FINAL CUE</span>
           </div>`
        : '';

    // Quick Admin Cue Button on Master Monitor card
    const canWriteRooms = hasPermission('roomsWrite');
    const quickCueBtn = canWriteRooms && stats.totalItems > 0
      ? isLastCue
        ? `<button type="button" data-action="finish-room" data-room-id="${escapeHtml(room.id)}" class="px-3.5 py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-extrabold uppercase tracking-wide transition-colors shrink-0">
             Selesai &rarr; Riwayat
           </button>`
        : `<button type="button" data-action="next-cue" data-room-id="${escapeHtml(room.id)}" class="px-3.5 py-2.5 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold uppercase tracking-wide transition-colors shrink-0">
             ${isLive ? 'NEXT CUE &rarr;' : 'MULAI SHOW'}
           </button>`
      : '';

    return `
      <article class="bg-surface border ${cardBorder} rounded-2xl overflow-hidden flex flex-col transition-all">
        <div class="h-1.5 w-full ${topStrip}"></div>
        <div class="p-5 flex-1 flex flex-col gap-4">
          <!-- Card Header -->
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <h2 class="text-lg font-extrabold text-white tracking-tight truncate">${escapeHtml(room.eventTitle || room.name)}</h2>
                ${statusBadge}
              </div>
              <p class="text-xs text-slate-400 mt-1 truncate">
                ${escapeHtml(room.name || '')}${room.location ? ` &bull; ${escapeHtml(room.location)}` : ''}${assignedCount > 0 && state.isAdmin ? ` &bull; ${assignedCount} PIC` : ''}
              </p>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <span class="font-mono text-xs font-semibold text-slate-400">${stats.completedCount}/${stats.totalItems}</span>
              ${canWriteRooms && room.eventGroupId ? `
                <button type="button" data-action="add-room-in-group" data-evg-id="${escapeHtml(room.eventGroupId)}" class="px-2 py-1 rounded-lg bg-elevated hover:bg-brand/15 hover:border-brand/50 hover:text-brand-soft text-slate-300 border border-line text-[10px] font-bold transition-colors" title="Tambah rundown ke-2+ dalam Event Group ini (tetap 1 hitungan fee)">
                  + Rundown
                </button>` : ''}
              ${canWriteRooms && room.showState !== 'live' ? `
                <button type="button" data-action="delete-room" data-room-id="${escapeHtml(room.id)}" class="p-1.5 rounded-lg bg-elevated hover:bg-red-950 hover:border-red-700 hover:text-red-300 text-slate-400 border border-line transition-colors" title="Hapus Event / Ruangan">
                  <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="3 6 5 6 21 6"></polyline>
                    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
                    <path d="M10 11v6M14 11v6"></path>
                    <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>
                  </svg>
                </button>` : ''}
            </div>
          </div>

          <!-- Active Session Spotlight -->
          ${activeBlock}

          <!-- Next Up -->
          ${nextBlock}

          <!-- Footer Actions -->
          <div class="mt-auto pt-2 border-t border-line/80 flex flex-wrap items-center justify-between gap-2">
            <button type="button" data-action="open-room" data-room-id="${escapeHtml(room.id)}" class="flex-1 px-3.5 py-2.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs sm:text-sm font-semibold text-white transition-colors text-center">
              Buka Detail Ruangan
            </button>
            ${quickCueBtn}
          </div>
        </div>
      </article>
    `;
  }).join('');
}


// ==================== 8. LIVE 1-SECOND CLOCK & TIMER ENGINE ====================
function tickLiveTimers() {
  const nowMs = serverNow();
  const now = new Date(nowMs);
  document.getElementById('header-clock').textContent = formatHHMMSS(now);

  // Update Remaining Countdown Timers
  document.querySelectorAll('.live-remaining-timer').forEach((el) => {
    const startTs = Number(el.dataset.startTs);
    const durMin = Number(el.dataset.durationMin);
    if (!startTs || !durMin) return;

    const elapsedSec = Math.max(0, Math.floor((nowMs - startTs) / 1000));
    const totalSec = durMin * 60;
    const remainingSec = totalSec - elapsedSec;

    el.textContent = formatCountdown(remainingSec);

    const parent = el.parentElement;
    const overtimeBadge = parent ? parent.querySelector('.live-overtime-label') : null;

    if (remainingSec < 0) {
      el.classList.remove('text-white', 'text-orange-300');
      el.classList.add('text-red-400');
      if (overtimeBadge) overtimeBadge.classList.remove('d-none');
    } else if (remainingSec <= 120) {
      el.classList.remove('text-white', 'text-red-400');
      el.classList.add('text-orange-300');
      if (overtimeBadge) overtimeBadge.classList.add('d-none');
    } else {
      el.classList.remove('text-red-400', 'text-orange-300');
      el.classList.add('text-white');
      if (overtimeBadge) overtimeBadge.classList.add('d-none');
    }
  });

  // Update Elapsed Timers
  document.querySelectorAll('.live-elapsed-timer').forEach((el) => {
    const startTs = Number(el.dataset.startTs);
    if (!startTs) return;
    const elapsedSec = Math.max(0, Math.floor((nowMs - startTs) / 1000));
    el.textContent = formatCountdown(elapsedSec);
  });

  // Update Progress Bars
  document.querySelectorAll('.live-progress-bar').forEach((el) => {
    const startTs = Number(el.dataset.startTs);
    const durMin = Number(el.dataset.durationMin);
    if (!startTs || !durMin) return;

    const elapsedSec = Math.max(0, (nowMs - startTs) / 1000);
    const pct = Math.min(100, (elapsedSec / (durMin * 60)) * 100);
    el.style.width = `${pct.toFixed(1)}%`;

    if (elapsedSec > durMin * 60) {
      el.className = 'live-progress-bar h-full rounded-full bg-red-500 transition-all duration-500';
    } else if (pct >= 85) {
      el.className = 'live-progress-bar h-full rounded-full bg-orange-400 transition-all duration-500';
    } else {
      el.className = 'live-progress-bar h-full rounded-full bg-emerald-400 transition-all duration-500';
    }
  });

  // Sync real-time live overtime badges/borders/estimates & retroactive Auto-Start transitions
  syncLiveOvertimeAndRetroactiveUI(nowMs);

  // Check Auto Start for all armed standby rooms (Admin writes retroactive start to Firebase)
  checkAutoStartRooms(nowMs);
}

let lastLiveUiSignature = '';
function syncLiveOvertimeAndRetroactiveUI(nowMs = serverNow()) {
  if (!state.loaded || !state.authResolved) return;
  if (state.view !== 'monitor' && state.view !== 'room') {
    lastLiveUiSignature = '';
    return;
  }
  const activeRooms = getActiveRoomList();
  const sigParts = activeRooms.map((rawRoom) => {
    const effRoom = getEffectiveRoomSnapshot(rawRoom, nowMs);
    const st = computeRoomStats(effRoom);
    const isLive = effRoom.showState === 'live' && st.activeItem;
    const liveDelay = isLive ? getLiveEffectiveDelay(st.activeItem, nowMs) : null;
    return `${effRoom.id}:${effRoom.showState}:${effRoom.activeItemId || ''}:${liveDelay ? liveDelay.effectiveDelayMin : 0}`;
  });
  const nextSig = `${state.view}|${state.selectedRoomId || ''}|${sigParts.join(';')}`;

  if (lastLiveUiSignature && nextSig !== lastLiveUiSignature) {
    lastLiveUiSignature = nextSig;
    if (state.view === 'monitor') {
      renderMasterMonitor(activeRooms, getHistoryRoomList());
    } else if (state.view === 'room') {
      renderRoomDetail(activeRooms);
    }
    // Refresh countdown text immediately after re-render so timers never flash "--:--"
    document.querySelectorAll('.live-remaining-timer').forEach((el) => {
      const startTs = Number(el.dataset.startTs);
      const durMin = Number(el.dataset.durationMin);
      if (!startTs || !durMin) return;
      const remainingSec = durMin * 60 - Math.max(0, Math.floor((nowMs - startTs) / 1000));
      el.textContent = formatCountdown(remainingSec);
    });
  } else {
    lastLiveUiSignature = nextSig;
  }
}

const autoStartInFlight = new Set();
let autoStartTimeoutId = null;

function scheduleAutoStartCheck() {
  if (autoStartTimeoutId !== null) {
    clearTimeout(autoStartTimeoutId);
    autoStartTimeoutId = null;
  }
  if (!hasPermission('roomsWrite') || !state.loaded) return;

  const nowMs = serverNow();
  const activeRooms = getActiveRoomList();
  let nearestDelayMs = null;

  for (const room of activeRooms) {
    if (!room.autoStart || room.showState === 'live') continue;
    const items = getSortedItems(room);
    if (items.length === 0 || !items[0].startTime) continue;

    const targetTs = parsePlannedTimestamp(items[0].startTime, room.date);
    if (targetTs === null) continue;

    const remainingMs = targetTs - nowMs;
    if (remainingMs <= 0) {
      if (!autoStartInFlight.has(room.id)) {
        autoStartInFlight.add(room.id);
        triggerNextCue(room.id, { isAutoStart: true, scheduledStartTs: targetTs }).finally(() => {
          setTimeout(() => {
            autoStartInFlight.delete(room.id);
            scheduleAutoStartCheck();
          }, 3000);
        });
      }
      continue;
    }

    if (nearestDelayMs === null || remainingMs < nearestDelayMs) {
      nearestDelayMs = remainingMs;
    }
  }

  if (nearestDelayMs !== null) {
    // Re-check at exact scheduled start (capped at 60s to survive OS sleep/clock drift)
    const waitMs = Math.min(Math.max(250, nearestDelayMs + 50), 60000);
    autoStartTimeoutId = setTimeout(() => {
      autoStartTimeoutId = null;
      checkAutoStartRooms(serverNow());
    }, waitMs);
  }
}

function checkAutoStartRooms(nowMs = serverNow()) {
  if (!hasPermission('roomsWrite') || !state.loaded) return;
  const activeRooms = getActiveRoomList();
  for (const room of activeRooms) {
    if (!room.autoStart || room.showState === 'live') continue;
    if (autoStartInFlight.has(room.id)) continue;
    const items = getSortedItems(room);
    if (items.length === 0 || !items[0].startTime) continue;

    const targetTs = parsePlannedTimestamp(items[0].startTime, room.date);
    if (targetTs !== null && nowMs >= targetTs) {
      autoStartInFlight.add(room.id);
      triggerNextCue(room.id, { isAutoStart: true, scheduledStartTs: targetTs }).finally(() => {
        setTimeout(() => {
          autoStartInFlight.delete(room.id);
          scheduleAutoStartCheck();
        }, 3000);
      });
    }
  }
  scheduleAutoStartCheck();
}


let liveTimerIntervalId = null;

function startLiveTimerEngine() {
  const startInterval = () => {
    if (liveTimerIntervalId !== null) return;
    liveTimerIntervalId = setInterval(tickLiveTimers, 1000);
  };
  const stopInterval = () => {
    if (liveTimerIntervalId !== null) {
      clearInterval(liveTimerIntervalId);
      liveTimerIntervalId = null;
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      stopInterval();
      scheduleAutoStartCheck();
    } else {
      tickLiveTimers();
      startInterval();
    }
  });

  if (document.visibilityState !== 'hidden') {
    startInterval();
  } else {
    scheduleAutoStartCheck();
  }
  tickLiveTimers();
}

async function toggleAutoStart(roomId) {
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengelola Rooms.')) return;
  const room = state.rooms[roomId];
  if (!room || room.showState === 'live') return;
  const items = getSortedItems(room);
  if (items.length === 0) {
    showToast('Tambahkan minimal 1 sesi untuk menggunakan Auto Start.', 'warning');
    return;
  }
  const nextVal = !Boolean(room.autoStart);
  try {
    await update(ref(db, `rooms/${roomId}`), {
      autoStart: nextVal,
      updatedBy: getActorLabel(),
      updatedAt: serverNow()
    });
    if (nextVal) {
      const targetTs = parsePlannedTimestamp(items[0].startTime, room.date);
      if (targetTs !== null && serverNow() >= targetTs) {
        // Scheduled day & time has already arrived -> trigger retroactively from planned start!
        showToast(`Auto Start ON — jadwal mulai sudah tiba, menjalankan Cue #1 dari jam rencana...`, 'success');
        if (!autoStartInFlight.has(roomId)) {
          autoStartInFlight.add(roomId);
          triggerNextCue(roomId, { isAutoStart: true, scheduledStartTs: targetTs }).finally(() => {
            setTimeout(() => autoStartInFlight.delete(roomId), 3000);
          });
        }
      } else {
        const sched = room.date
          ? `${formatDateReadable(room.date)} pukul ${items[0].startTime}`
          : `pukul ${items[0].startTime}`;
        showToast(`Auto Start diaktifkan. Show akan mulai otomatis pada ${sched}.`, 'success');
      }
    } else {
      showToast('Auto Start dimatikan.', 'info');
    }
  } catch (err) {
    handleWriteError(err, 'Gagal mengubah pengaturan Auto Start.');
  }
}

// Trigger NEXT CUE (or START SHOW if standby) — transactional to prevent multi-admin / multi-device race
async function triggerNextCue(roomId, options = {}) {
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengelola Rooms.')) return;
  const room = state.rooms[roomId];
  if (!room) return;

  const items = getSortedItems(room);
  if (items.length === 0) {
    showToast('Belum ada sesi di ruangan ini.', 'warning');
    return;
  }

  const currentIdx = items.findIndex(i => i.id === room.activeItemId);
  if (!options.isAutoStart && room.showState === 'live' && currentIdx >= items.length - 1) {
    confirmFinishRoom(roomId);
    return;
  }

  const expectedCueSeq = Number(room.cueSeq || 0);
  const expectedActiveId = room.activeItemId || null;
  const expectedShowState = room.showState || 'standby';
  const actorEmail = getActorLabel();
  const logKey = push(ref(db, `rooms/${roomId}/delayLog`)).key;

  let abortReason = null;
  let txResultMeta = null;

  try {
    const tx = await runTransaction(ref(db, `rooms/${roomId}`), (currentRoom) => {
      if (!currentRoom || currentRoom.status === 'history' || currentRoom.showState === 'completed') {
        abortReason = 'stale';
        return;
      }
      const txItems = getSortedItems({ ...currentRoom, id: roomId });
      if (txItems.length === 0) {
        abortReason = 'empty';
        return;
      }

      const serverSeq = Number(currentRoom.cueSeq || 0);
      const serverActiveId = currentRoom.activeItemId || null;
      const serverShowState = currentRoom.showState || 'standby';
      const nowTs = serverNow();
      const nowDate = new Date(nowTs);
      const nowStr = formatHHMMSS(nowDate);

      if (!currentRoom.items) currentRoom.items = {};
      if (!currentRoom.delayLog) currentRoom.delayLog = {};

      if (options.isAutoStart) {
        // Only the first device wins: server must still be armed & not live
        if (serverShowState === 'live' || currentRoom.autoStart !== true) {
          abortReason = 'autostart-claimed';
          return;
        }
        const targetItem = txItems[0];
        const useRetroactiveStart = typeof options.scheduledStartTs === 'number';
        const effectiveStartTs = useRetroactiveStart ? options.scheduledStartTs : nowTs;
        const effectiveStartDate = new Date(effectiveStartTs);
        const effectiveStartStr = formatHHMMSS(effectiveStartDate);
        const delayMin = useRetroactiveStart ? 0 : calculateDelayMinutes(targetItem.startTime, effectiveStartDate, currentRoom.date);

        currentRoom.showState = 'live';
        currentRoom.autoStart = false;
        currentRoom.startedAt = currentRoom.startedAt || effectiveStartTs;
        currentRoom.activeItemId = targetItem.id;
        currentRoom.currentDelayMinutes = delayMin;
        currentRoom.cueSeq = serverSeq + 1;
        currentRoom.updatedBy = actorEmail;
        currentRoom.updatedAt = nowTs;

        const itemObj = currentRoom.items[targetItem.id] || {};
        itemObj.cueState = 'active';
        itemObj.actualStartTs = effectiveStartTs;
        itemObj.actualStartTime = effectiveStartStr;
        itemObj.actualEndTs = null;
        itemObj.actualEndTime = null;
        itemObj.delayMinutes = delayMin;
        currentRoom.items[targetItem.id] = itemObj;

        currentRoom.delayLog[logKey] = {
          itemId: targetItem.id,
          title: targetItem.title,
          pic: targetItem.pic || '',
          plannedStart: targetItem.startTime,
          actualStart: effectiveStartStr,
          delayMinutes: delayMin,
          timestamp: effectiveStartTs
        };

        txResultMeta = { mode: 'autostart', title: targetItem.title, delayMin };
        return currentRoom;
      }

      // Optimistic concurrency check: abort if another admin already mutated cue state
      if (serverSeq !== expectedCueSeq || serverActiveId !== expectedActiveId || serverShowState !== expectedShowState) {
        abortReason = 'stale';
        return;
      }

      const txCurIdx = txItems.findIndex(i => i.id === serverActiveId);
      if (serverShowState !== 'live' || txCurIdx === -1) {
        const targetItem = txItems[0];
        const delayMin = calculateDelayMinutes(targetItem.startTime, nowDate, currentRoom.date);

        currentRoom.showState = 'live';
        currentRoom.autoStart = false;
        currentRoom.startedAt = currentRoom.startedAt || nowTs;
        currentRoom.activeItemId = targetItem.id;
        currentRoom.currentDelayMinutes = delayMin;
        currentRoom.cueSeq = serverSeq + 1;
        currentRoom.updatedBy = actorEmail;
        currentRoom.updatedAt = nowTs;

        const itemObj = currentRoom.items[targetItem.id] || {};
        itemObj.cueState = 'active';
        itemObj.actualStartTs = nowTs;
        itemObj.actualStartTime = nowStr;
        itemObj.actualEndTs = null;
        itemObj.actualEndTime = null;
        itemObj.delayMinutes = delayMin;
        currentRoom.items[targetItem.id] = itemObj;

        currentRoom.delayLog[logKey] = {
          itemId: targetItem.id,
          title: targetItem.title,
          pic: targetItem.pic || '',
          plannedStart: targetItem.startTime,
          actualStart: nowStr,
          delayMinutes: delayMin,
          timestamp: nowTs
        };

        txResultMeta = { mode: 'start', title: targetItem.title, delayMin };
        return currentRoom;
      }

      if (txCurIdx >= txItems.length - 1) {
        abortReason = 'last-item';
        return;
      }

      const prevItem = txItems[txCurIdx];
      const targetItem = txItems[txCurIdx + 1];
      const delayMin = calculateDelayMinutes(targetItem.startTime, nowDate, currentRoom.date);

      const prevObj = currentRoom.items[prevItem.id] || {};
      prevObj.cueState = 'completed';
      prevObj.actualEndTs = nowTs;
      prevObj.actualEndTime = nowStr;
      currentRoom.items[prevItem.id] = prevObj;

      const nextObj = currentRoom.items[targetItem.id] || {};
      nextObj.cueState = 'active';
      nextObj.actualStartTs = nowTs;
      nextObj.actualStartTime = nowStr;
      nextObj.actualEndTs = null;
      nextObj.actualEndTime = null;
      nextObj.delayMinutes = delayMin;
      currentRoom.items[targetItem.id] = nextObj;

      currentRoom.activeItemId = targetItem.id;
      currentRoom.currentDelayMinutes = delayMin;
      currentRoom.cueSeq = serverSeq + 1;
      currentRoom.updatedBy = actorEmail;
      currentRoom.updatedAt = nowTs;

      currentRoom.delayLog[logKey] = {
        itemId: targetItem.id,
        title: targetItem.title,
        pic: targetItem.pic || '',
        plannedStart: targetItem.startTime,
        actualStart: nowStr,
        delayMinutes: delayMin,
        timestamp: nowTs
      };

      txResultMeta = { mode: 'next', title: targetItem.title, delayMin };
      return currentRoom;
    });

    if (!tx.committed) {
      if (abortReason === 'autostart-claimed') return;
      if (abortReason === 'last-item') {
        confirmFinishRoom(roomId);
        return;
      }
      if (abortReason === 'stale') {
        showToast('Sudah diproses admin lain.', 'warning');
      }
      return;
    }

    if (txResultMeta) {
      const { mode, title, delayMin } = txResultMeta;
      const statusTxt = delayMin > 0
        ? `DELAY +${formatDelayDuration(delayMin, false)}`
        : delayMin < 0
          ? `LEBIH CEPAT ${formatDelayDuration(delayMin, true)}`
          : 'ON TIME';
      if (mode === 'next') {
        showToast(`NEXT CUE: ${title} — ${statusTxt}`, delayMin > 0 ? 'error' : 'success');
      } else {
        const prefix = mode === 'autostart' ? 'Auto Start' : 'Show dimulai';
        showToast(`${prefix}: ${title} (${statusTxt})`, delayMin > 0 ? 'error' : 'success');
      }
      logAccountActivity({
        action: mode === 'next' ? 'cue_next' : 'show_start',
        category: 'rundown',
        detail: `${mode === 'next' ? 'Next Cue' : (mode === 'autostart' ? 'Auto Start' : 'Mulai Show')} di "${room.name}" → ${title} (${statusTxt})`,
        target: roomId
      });
    }
  } catch (err) {
    handleWriteError(err, options.isAutoStart ? 'Gagal Auto Start.' : 'Gagal memindahkan ke cue berikutnya.');
  }
}

// Trigger PREV CUE (Undo accidental next cue) — transactional concurrency guard
async function triggerPrevCue(roomId) {
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengelola Rooms.')) return;
  const room = state.rooms[roomId];
  if (!room) return;
  const items = getSortedItems(room);
  const currentIdx = items.findIndex(i => i.id === room.activeItemId);
  if (currentIdx <= 0) return;

  const expectedCueSeq = Number(room.cueSeq || 0);
  const expectedActiveId = room.activeItemId || null;
  const actorEmail = getActorLabel();
  let abortReason = null;
  let prevMeta = null;

  try {
    const tx = await runTransaction(ref(db, `rooms/${roomId}`), (currentRoom) => {
      if (!currentRoom || currentRoom.showState !== 'live') {
        abortReason = 'stale';
        return;
      }
      const serverSeq = Number(currentRoom.cueSeq || 0);
      if (serverSeq !== expectedCueSeq || (currentRoom.activeItemId || null) !== expectedActiveId) {
        abortReason = 'stale';
        return;
      }
      const txItems = getSortedItems({ ...currentRoom, id: roomId });
      const txCurIdx = txItems.findIndex(i => i.id === currentRoom.activeItemId);
      if (txCurIdx <= 0) {
        abortReason = 'stale';
        return;
      }

      const currentItem = txItems[txCurIdx];
      const prevItem = txItems[txCurIdx - 1];
      if (!currentRoom.items) currentRoom.items = {};

      const curObj = currentRoom.items[currentItem.id] || {};
      curObj.cueState = 'pending';
      curObj.actualStartTs = null;
      curObj.actualStartTime = null;
      curObj.actualEndTs = null;
      curObj.actualEndTime = null;
      curObj.delayMinutes = null;
      currentRoom.items[currentItem.id] = curObj;

      const prevObj = currentRoom.items[prevItem.id] || {};
      prevObj.cueState = 'active';
      prevObj.actualEndTs = null;
      prevObj.actualEndTime = null;
      currentRoom.items[prevItem.id] = prevObj;

      currentRoom.activeItemId = prevItem.id;
      currentRoom.currentDelayMinutes = prevItem.delayMinutes || 0;
      currentRoom.cueSeq = serverSeq + 1;
      currentRoom.updatedBy = actorEmail;
      currentRoom.updatedAt = serverNow();

      prevMeta = { cueNumber: txCurIdx, title: prevItem.title };
      return currentRoom;
    });

    if (!tx.committed) {
      if (abortReason === 'stale') showToast('Sudah diproses admin lain.', 'warning');
      return;
    }
    if (prevMeta) {
      showToast(`Kembali ke Cue #${prevMeta.cueNumber}: ${prevMeta.title}`, 'info');
    }
  } catch (err) {
    handleWriteError(err, 'Gagal kembali ke cue sebelumnya.');
  }
}

// Jump directly to any specific Cue — transactional concurrency guard
async function jumpToCue(roomId, itemId) {
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengelola Rooms.')) return;
  const room = state.rooms[roomId];
  if (!room) return;
  const items = getSortedItems(room);
  const targetIdx = items.findIndex(i => i.id === itemId);
  if (targetIdx === -1) return;

  const expectedCueSeq = Number(room.cueSeq || 0);
  const expectedActiveId = room.activeItemId || null;
  const expectedShowState = room.showState || 'standby';
  const actorEmail = getActorLabel();
  const logKey = push(ref(db, `rooms/${roomId}/delayLog`)).key;
  let abortReason = null;
  let jumpMeta = null;

  try {
    const tx = await runTransaction(ref(db, `rooms/${roomId}`), (currentRoom) => {
      if (!currentRoom || currentRoom.status === 'history' || currentRoom.showState === 'completed') {
        abortReason = 'stale';
        return;
      }
      const serverSeq = Number(currentRoom.cueSeq || 0);
      if (
        serverSeq !== expectedCueSeq ||
        (currentRoom.activeItemId || null) !== expectedActiveId ||
        (currentRoom.showState || 'standby') !== expectedShowState
      ) {
        abortReason = 'stale';
        return;
      }
      const txItems = getSortedItems({ ...currentRoom, id: roomId });
      const txTargetIdx = txItems.findIndex(i => i.id === itemId);
      if (txTargetIdx === -1) {
        abortReason = 'stale';
        return;
      }

      const nowTs = serverNow();
      const nowDate = new Date(nowTs);
      const nowStr = formatHHMMSS(nowDate);
      const targetItem = txItems[txTargetIdx];
      const delayMin = calculateDelayMinutes(targetItem.startTime, nowDate, currentRoom.date);

      if (!currentRoom.items) currentRoom.items = {};
      if (!currentRoom.delayLog) currentRoom.delayLog = {};

      const prevActiveId = currentRoom.activeItemId;
      currentRoom.showState = 'live';
      currentRoom.autoStart = false;
      currentRoom.startedAt = currentRoom.startedAt || nowTs;
      currentRoom.activeItemId = targetItem.id;
      currentRoom.currentDelayMinutes = delayMin;
      currentRoom.cueSeq = serverSeq + 1;
      currentRoom.updatedBy = actorEmail;
      currentRoom.updatedAt = nowTs;

      txItems.forEach((it, idx) => {
        const obj = currentRoom.items[it.id] || {};
        if (idx < txTargetIdx) {
          obj.cueState = 'completed';
          if (it.id === prevActiveId && !obj.actualEndTs) {
            obj.actualEndTs = nowTs;
            obj.actualEndTime = nowStr;
          }
        } else if (idx === txTargetIdx) {
          obj.cueState = 'active';
          obj.actualStartTs = nowTs;
          obj.actualStartTime = nowStr;
          obj.actualEndTs = null;
          obj.actualEndTime = null;
          obj.delayMinutes = delayMin;
        } else {
          obj.cueState = 'pending';
          obj.actualStartTs = null;
          obj.actualStartTime = null;
          obj.actualEndTs = null;
          obj.actualEndTime = null;
          obj.delayMinutes = null;
        }
        currentRoom.items[it.id] = obj;
      });

      currentRoom.delayLog[logKey] = {
        itemId: targetItem.id,
        title: targetItem.title,
        pic: targetItem.pic || '',
        plannedStart: targetItem.startTime,
        actualStart: nowStr,
        delayMinutes: delayMin,
        timestamp: nowTs
      };

      jumpMeta = { cueNumber: txTargetIdx + 1, title: targetItem.title, delayMin };
      return currentRoom;
    });

    if (!tx.committed) {
      if (abortReason === 'stale') showToast('Sudah diproses admin lain.', 'warning');
      return;
    }
    if (jumpMeta) {
      showToast(
        `Aktif: Cue #${jumpMeta.cueNumber} (${jumpMeta.title})${jumpMeta.delayMin > 0 ? ` — DELAY +${jumpMeta.delayMin} mnt` : ''}`,
        jumpMeta.delayMin > 0 ? 'error' : 'success'
      );
    }
  } catch (err) {
    handleWriteError(err, 'Gagal mengaktifkan cue.');
  }
}

// Finish Room -> Transactional completion guard + atomic move to Protected /history
function confirmFinishRoom(roomId) {
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengelola Rooms.')) return;
  const room = state.rooms[roomId];
  if (!room) return;
  const stats = computeRoomStats(room);
  const actorEmail = getActorLabel();

  openConfirm({
    title: 'Selesaikan Ruangan & Pindahkan ke History?',
    message: `Event "${room.name}" tidak akan dihapus, melainkan dipindahkan ke tab History khusus Admin lengkap dengan catatan keterlambatan (${stats.delayedCount} sesi delay, maks +${stats.maxDelay} mnt).`,
    okText: 'Selesaikan & Arsipkan',
    danger: false,
    onConfirm: async () => {
      let abortReason = null;
      try {
        // Step 1: Transactionally claim completion on rooms/{roomId} so only ONE admin can finish it
        const tx = await runTransaction(ref(db, `rooms/${roomId}`), (currentRoom) => {
          if (!currentRoom || currentRoom.status === 'history' || currentRoom.showState === 'completed') {
            abortReason = 'stale';
            return;
          }
          const nowTs = serverNow();
          const nowStr = formatHHMMSS(new Date(nowTs));
          if (currentRoom.activeItemId && currentRoom.items && currentRoom.items[currentRoom.activeItemId]) {
            currentRoom.items[currentRoom.activeItemId].cueState = 'completed';
            currentRoom.items[currentRoom.activeItemId].actualEndTs = nowTs;
            currentRoom.items[currentRoom.activeItemId].actualEndTime = nowStr;
          }
          const liveStats = computeRoomStats({ ...currentRoom, id: roomId });
          currentRoom.status = 'history';
          currentRoom.showState = 'completed';
          currentRoom.activeItemId = null;
          currentRoom.autoStart = false;
          currentRoom.completedAt = nowTs;
          currentRoom.cueSeq = Number(currentRoom.cueSeq || 0) + 1;
          currentRoom.updatedBy = actorEmail;
          currentRoom.updatedAt = nowTs;
          currentRoom.historySummary = {
            totalItems: liveStats.totalItems,
            delayedCount: liveStats.delayedCount,
            onTimeCount: liveStats.onTimeCount,
            maxDelayMinutes: liveStats.maxDelay
          };
          return currentRoom;
        });

        if (!tx.committed) {
          if (abortReason === 'stale') showToast('Sudah diproses admin lain.', 'warning');
          return;
        }

        // Step 2: Atomic multi-path move to protected /history node (legacy /rooms record already finalized on PERMISSION_DENIED)
        const archivedRoom = tx.snapshot.val();
        if (archivedRoom) {
          try {
            await update(ref(db), {
              [`history/${roomId}`]: archivedRoom,
              [`rooms/${roomId}`]: null
            });
            state.hasSeparateHistoryAccess = true;
          } catch (moveErr) {
            if (!moveErr || moveErr.code !== 'PERMISSION_DENIED') {
              throw moveErr;
            }
          }
          const { syncEventGroupCompletionOnRoomArchive } = await import('./attendance.js');
          await syncEventGroupCompletionOnRoomArchive({ ...archivedRoom, id: roomId });
        }

        logAccountActivity({
          action: 'room_finish',
          category: 'rundown',
          detail: `Menyelesaikan & mengarsipkan ruangan "${room.name}" ke History`,
          target: roomId
        });
        showToast(`"${room.name}" selesai & dipindahkan ke History.`, 'success');
        if (state.view !== 'monitor') {
          navigateTo('monitor');
        }
      } catch (err) {
        handleWriteError(err, 'Gagal memindahkan ruangan ke History.');
      }
    }
  });
}

// Reset Show back to Standby
function confirmResetRoom(roomId) {
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengelola Rooms.')) return;
  const room = state.rooms[roomId];
  if (!room) return;
  const actorEmail = getActorLabel();
  openConfirm({
    title: 'Reset Status Show ke Standby?',
    message: `Semua waktu aktual dan status keterlambatan di "${room.name}" akan direset ke posisi awal (Standby). Daftar item rundown tetap tersimpan.`,
    okText: 'Reset Show',
    danger: true,
    onConfirm: async () => {
      try {
        const tx = await runTransaction(ref(db, `rooms/${roomId}`), (currentRoom) => {
          if (!currentRoom || currentRoom.status === 'history') return;
          currentRoom.showState = 'standby';
          currentRoom.autoStart = false;
          currentRoom.activeItemId = null;
          currentRoom.currentDelayMinutes = 0;
          currentRoom.startedAt = null;
          currentRoom.delayLog = null;
          currentRoom.cueSeq = Number(currentRoom.cueSeq || 0) + 1;
          currentRoom.updatedBy = actorEmail;
          currentRoom.updatedAt = serverNow();
          if (currentRoom.items) {
            Object.keys(currentRoom.items).forEach((itemId) => {
              const it = currentRoom.items[itemId];
              if (!it) return;
              it.cueState = 'pending';
              it.actualStartTs = null;
              it.actualStartTime = null;
              it.actualEndTs = null;
              it.actualEndTime = null;
              it.delayMinutes = null;
            });
          }
          return currentRoom;
        });
        if (tx.committed) {
          logAccountActivity({
            action: 'room_reset',
            category: 'rundown',
            detail: `Mereset status show "${room.name}" kembali ke Standby`,
            target: roomId
          });
          showToast('Show berhasil direset ke Standby.', 'info');
        }
      } catch (err) {
        handleWriteError(err, 'Gagal mereset show.');
      }
    }
  });
}


async function executeMoveItem(roomId, items, idx, swapIdx) {
  const room = state.rooms[roomId];
  if (!room) return;

  const originalStart0 = items[0]?.startTime || '09:00';
  const newItems = items.map(it => ({ ...it }));
  const temp = newItems[idx];
  newItems[idx] = newItems[swapIdx];
  newItems[swapIdx] = temp;

  const minIdx = Math.min(idx, swapIdx);
  const maxIdx = Math.max(idx, swapIdx);

  // Anchor position 0 if involved in swap
  if (minIdx === 0 && !newItems[0].hardTime) {
    newItems[0].startTime = originalStart0;
  }

  // Recalculate startTime from minIdx downward; keep Fixed Time (hardTime) untouched
  for (let i = Math.max(1, minIdx); i < newItems.length; i++) {
    if (newItems[i].hardTime) {
      // Fixed time keeps its own start time; if past swap region, stop cascading further
      if (i > maxIdx) break;
      continue;
    }
    const prev = newItems[i - 1];
    const nextStart = addMinutesToHHMM(prev.startTime, prev.duration);
    if (nextStart) {
      newItems[i].startTime = nextStart;
    }
  }

  const updates = {};
  newItems.forEach((item, i) => {
    updates[`rooms/${roomId}/items/${item.id}/order`] = i;
    updates[`rooms/${roomId}/items/${item.id}/startTime`] = item.startTime;
    if (item.actualStartTs) {
      const recalcDelay = calculateDelayMinutes(item.startTime, new Date(item.actualStartTs), room.date);
      updates[`rooms/${roomId}/items/${item.id}/delayMinutes`] = recalcDelay;
      if (room.activeItemId === item.id) {
        updates[`rooms/${roomId}/currentDelayMinutes`] = recalcDelay;
      }
    }
  });

  try {
    await update(ref(db), updates);
    showToast('Urutan & jam mulai rundown diperbarui.', 'success');
  } catch (err) {
    handleWriteError(err, 'Gagal mengubah urutan sesi.');
  }
}

function moveItem(roomId, itemId, direction) {
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengelola Rooms.')) return;
  const room = state.rooms[roomId];
  if (!room) return;
  const items = getSortedItems(room);
  const idx = items.findIndex(i => i.id === itemId);
  const swapIdx = idx + direction;
  if (idx === -1 || swapIdx < 0 || swapIdx >= items.length) return;

  const movedItem = items[idx];
  const swappedItem = items[swapIdx];
  const fixedInvolved = movedItem.hardTime ? movedItem : (swappedItem.hardTime ? swappedItem : null);
  if (fixedInvolved) {
    openConfirm({
      title: 'Pindahkan Sesi Fixed Time?',
      message: `Perubahan urutan ini akan memindahkan posisi sesi Fixed Time "${fixedInvolved.title}" (${fixedInvolved.startTime}). Apakah kamu yakin ingin melanjutkan? Jam mulai sesi Fixed Time akan tetap dipertahankan.`,
      okText: 'Ya, Pindahkan',
      cancelText: 'Batal',
      danger: false,
      onConfirm: () => executeMoveItem(roomId, items, idx, swapIdx)
    });
    return;
  }

  executeMoveItem(roomId, items, idx, swapIdx);
}

// Delete Rundown Item
function confirmDeleteItem(roomId, itemId) {
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengelola Rooms.')) return;
  const room = state.rooms[roomId];
  const item = room?.items?.[itemId];
  if (!item) return;

  openConfirm({
    title: 'Hapus Item Rundown?',
    message: `Hapus sesi "${item.title}" (${item.startTime}) dari ruangan "${room.name}"?`,
    okText: 'Hapus Sesi',
    danger: true,
    onConfirm: async () => {
      const updates = {
        [`rooms/${roomId}/items/${itemId}`]: null
      };
      if (room.activeItemId === itemId) {
        updates[`rooms/${roomId}/activeItemId`] = null;
        updates[`rooms/${roomId}/showState`] = 'standby';
        updates[`rooms/${roomId}/currentDelayMinutes`] = 0;
      }
      try {
        await update(ref(db), updates);
        showToast('Item rundown dihapus.', 'info');
      } catch (err) {
        handleWriteError(err, 'Gagal menghapus item.');
      }
    }
  });
}

export {
  closeMobileMenuSheet,
  confirmDeleteItem,
  confirmFinishRoom,
  confirmResetRoom,
  jumpToCue,
  moveItem,
  openMobileMenuSheet,
  renderMasterMonitor,
  renderMemberMobileBottomNav,
  renderMobileBottomNav,
  renderWorkspaceView,
  scheduleAutoStartCheck,
  startLiveTimerEngine,
  tickLiveTimers,
  toggleAutoStart,
  triggerNextCue,
  triggerPrevCue
};
