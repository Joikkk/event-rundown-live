import {
  applyAddAccountPreset,
  closeAddAccountModal,
  confirmToggleAccountStatus,
  openAddAccountModal,
  renderAccountDetailView,
  renderAccountLogsView,
  renderAccountsView,
  syncLegacyAccountsToDb,
  toggleAccountPermissionSwitch,
  unmountAccountsView,
  unsubscribeMasterAccountLogs,
  unsubscribeMasterAccounts
} from './accounts.js';
import {
  initImportModalListeners,
  loadAdminGeminiApiKey,
  renderImportPreviewRows
} from './ai.js';
import {
  applyPicCrop,
  closePicCropModal,
  openPicPhotoPickerModal,
  pastePicPhotoFromClipboard,
  resetPicCropTransform,
  rotatePicCrop90,
  setPicCropZoom
} from './cropper.js';
import {
  LEGACY_ADMIN_UIDS,
  MASTER_UID,
  auth,
  db,
  get,
  onAuthStateChanged,
  onValue,
  push,
  ref,
  set,
  signInWithEmailAndPassword,
  signOut,
  update
} from './firebase.js';
import {
  confirmPurgeHistoryRoom,
  ensureHistorySubscribed,
  exportHistoryCSV,
  loadMoreHistory,
  renderHistoryDetailModal,
  renderHistoryView,
  restoreHistoryRoom,
  unmountHistoryView,
  unsubscribeAdminHistory
} from './history.js';
import {
  confirmDeleteItem,
  confirmDeleteRoom,
  confirmFinishRoom,
  confirmResetRoom,
  jumpToCue,
  moveItem,
  renderMasterMonitor,
  renderMobileBottomNav,
  renderWorkspaceView,
  scheduleAutoStartCheck,
  startLiveTimerEngine,
  tickLiveTimers,
  toggleAutoStart,
  triggerNextCue,
  triggerPrevCue
} from './monitor.js';
import {
  getActorLabel,
  getDefaultLegacyLabel,
  getFullPermissions,
  getLegacyFallbackPermissions,
  hasAnyPermission,
  hasPermission,
  isMasterUser,
  logAccountActivity,
  normalizePermissions,
  sanitizePublicLabel
} from './permissions.js';
import {
  closePicBulkModal,
  openPicBulkModal,
  renderPicBulkModal,
  savePicBulkImport
} from './pic-import.js';
import {
  confirmDeletePic,
  getDayMetaFromISO,
  loadPicPhotoOnDemand,
  loadPicProfileOnDemand,
  minutesToHHMM,
  openPicFormModal,
  renderJadwalPicView,
  renderPicDataView,
  renderPicDetailView,
  renderPicFormModal,
  renderPicMajorFilterUI,
  savePicForm,
  subscribeAdminPics,
  syncPicDraftFromDom,
  timeToMinutes,
  unsubscribeAdminPics
} from './pic.js';
import {
  addDraftRundownRow,
  cascadeDraftFrom,
  openItemModal,
  openRoomModal,
  renderDraftRundownRows,
  renderRoomDetail,
  updateDraftRundownVisibility,
  updateItemGapWarningUI
} from './room-detail.js';
import {
  state
} from './state.js';
import {
  addMinutesToHHMM,
  buildActualEndTimestamp,
  buildActualStartTimestamp,
  calculateDelayMinutes,
  checkItemGap,
  clampText,
  closeModal,
  escapeHtml,
  getActiveRoomList,
  getHistoryRoomList,
  getSortedItems,
  handleWriteError,
  hideGlobalAlert,
  isValidHHMM,
  openConfirm,
  openModal,
  requireAdmin,
  requirePermission,
  sanitizeDurationMinutes,
  serverNow,
  showGlobalAlert,
  showToast,
  todayISO
} from './utils.js';

// ==================== 5. FIREBASE REALTIME LISTENERS ====================
// Connection Status
onValue(ref(db, '.info/connected'), (snap) => {
  state.connected = snap.val() === true;
  const dot = document.getElementById('sync-dot');
  const txt = document.getElementById('sync-text');
  if (state.connected) {
    dot.className = 'w-2 h-2 rounded-full bg-emerald-400 animate-live-dot';
    txt.textContent = 'LIVE SYNC';
    txt.className = 'tracking-wide uppercase text-[11px] text-emerald-300 font-bold';
  } else {
    dot.className = 'w-2 h-2 rounded-full bg-orange-400';
    txt.textContent = 'OFFLINE';
    txt.className = 'tracking-wide uppercase text-[11px] text-orange-300 font-bold';
  }
});

// Firebase Server Time Offset Sync (retains last known offset if offline so timers never jump)
onValue(ref(db, '.info/serverTimeOffset'), (snap) => {
  const val = snap.val();
  if (typeof val === 'number' && !Number.isNaN(val)) {
    state.serverTimeOffsetMs = val;
    state.serverTimeOffsetReady = true;
  }
});

// Rooms Live Subscription (Public Read)
onValue(
  ref(db, 'rooms'),
  (snapshot) => {
    state.rooms = snapshot.val() || {};
    state.loaded = true;
    hideGlobalAlert();
    scheduleAutoStartCheck();
    scheduleRender();
  },
  (error) => {
    state.loaded = true;
    console.error('Firebase RTDB read error:', error);
    if (error.code === 'PERMISSION_DENIED') {
      showGlobalAlert(
        `<strong>Akses Database Ditolak (PERMISSION_DENIED).</strong> Silakan periksa pengaturan izin akses server.`
      );
    } else {
      showGlobalAlert(`Gagal memuat data dari server: ${escapeHtml(error.message)}`);
    }
    scheduleRender();
  }
);


function resetLoginFormFields() {
  const form = document.getElementById('form-login');
  const emailEl = document.getElementById('login-email');
  const passEl = document.getElementById('login-password');
  const errBox = document.getElementById('login-error');
  if (errBox) {
    errBox.textContent = '';
    errBox.classList.add('d-none');
  }
  if (form) form.reset();
  if (emailEl) {
    emailEl.setAttribute('readonly', 'readonly');
    emailEl.defaultValue = '';
    emailEl.value = '';
  }
  if (passEl) {
    passEl.setAttribute('readonly', 'readonly');
    passEl.defaultValue = '';
    passEl.value = '';
  }
}

function openLoginModal() {
  resetLoginFormFields();
  openModal('modal-login');
  // Secondary micro-clear to defeat delayed browser autofill injections
  setTimeout(() => {
    const emailEl = document.getElementById('login-email');
    const passEl = document.getElementById('login-password');
    if (emailEl && emailEl.hasAttribute('readonly')) emailEl.value = '';
    if (passEl && passEl.hasAttribute('readonly')) passEl.value = '';
  }, 120);
}

// Physically wipe all protected DOM containers when unauthorized or logged out
function purgeProtectedDOM() {
  ['view-workspace', 'view-history', 'view-jadwal', 'view-pic-data', 'view-pic-detail', 'view-accounts'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.innerHTML = '';
      el.classList.add('d-none');
      delete el.dataset.mounted;
    }
  });

  const bottomNavRoot = document.getElementById('mobile-bottom-nav-root');
  if (bottomNavRoot) {
    bottomNavRoot.innerHTML = '';
  }
  const addAccountRoot = document.getElementById('modal-add-account-root');
  if (addAccountRoot) addAccountRoot.innerHTML = '';
  const picFormMount = document.getElementById('pic-form-mount');
  if (picFormMount) picFormMount.innerHTML = '';
  const picCropMount = document.getElementById('pic-crop-mount');
  if (picCropMount) picCropMount.innerHTML = '';
  const picBulkMount = document.getElementById('pic-bulk-mount');
  if (picBulkMount) picBulkMount.innerHTML = '';

  const histModalBody = document.getElementById('history-modal-body');
  if (histModalBody) histModalBody.innerHTML = '';
  const histModalActions = document.getElementById('history-modal-admin-actions');
  if (histModalActions) histModalActions.innerHTML = '';
  state.historyDetailRoomId = null;
  state.selectedPicId = null;
  state.selectedAccountUid = null;
  state.picEditDraft = null;
  state.picCropSession = null;
  state.picCropMode = null;
  state.picMajorFilter = [];
  state.picMajorDropdownOpen = false;
  state.picBulkRows = [];
  state.picBulkSourceName = '';
  state.jadwalCalendarOpen = false;

  unsubscribeMasterAccountLogs();
  ['modal-room', 'modal-item', 'modal-history-detail', 'modal-import', 'modal-coming-soon', 'modal-pic-form', 'modal-pic-crop', 'modal-pic-bulk', 'modal-confirm'].forEach(closeModal);
  document.body.classList.remove('pb-24');
  const toastContainer = document.getElementById('toast-container');
  if (toastContainer) {
    toastContainer.classList.remove('bottom-24');
    toastContainer.classList.add('bottom-5');
  }
}

// ==================== 5B. ADMIN INACTIVITY AUTO-LOGOUT (6 JAM) ====================
const ADMIN_IDLE_TIMEOUT_MS = 6 * 60 * 60 * 1000; // 6 jam tidak aktif -> auto logout
const ADMIN_IDLE_WARN_BEFORE_MS = 5 * 60 * 1000;  // Peringatan 5 menit sebelum logout
const ADMIN_ACTIVITY_KEY = 'rundown_admin_last_activity_ts';
const ADMIN_ACTIVITY_THROTTLE_MS = 15 * 1000;

let lastAdminActivityMem = 0;
let lastActivityWriteTs = 0;
let adminIdleIntervalId = null;
let adminIdleWarningShown = false;

function getStoredAdminActivity() {
  try {
    const raw = localStorage.getItem(ADMIN_ACTIVITY_KEY);
    const parsed = raw ? Number(raw) : 0;
    if (parsed > 0 && !Number.isNaN(parsed)) return parsed;
  } catch (_) {}
  return lastAdminActivityMem;
}

function recordAdminActivity(force = false) {
  if (!force && !state.isAdmin) return;
  const now = Date.now();
  if (!force && now - lastActivityWriteTs < ADMIN_ACTIVITY_THROTTLE_MS) return;
  lastActivityWriteTs = now;
  lastAdminActivityMem = now;
  adminIdleWarningShown = false;
  try {
    localStorage.setItem(ADMIN_ACTIVITY_KEY, String(now));
  } catch (_) {}
}

function clearAdminActivity() {
  lastAdminActivityMem = 0;
  lastActivityWriteTs = 0;
  adminIdleWarningShown = false;
  try {
    localStorage.removeItem(ADMIN_ACTIVITY_KEY);
  } catch (_) {}
}

function stopAdminIdleMonitor() {
  if (adminIdleIntervalId !== null) {
    clearInterval(adminIdleIntervalId);
    adminIdleIntervalId = null;
  }
  adminIdleWarningShown = false;
}

function unsubscribeSelfAccountWatchers() {
  if (typeof state.accountSelfUnsub === 'function') {
    try { state.accountSelfUnsub(); } catch (_) {}
    state.accountSelfUnsub = null;
  }
  if (typeof state.permissionsSelfUnsub === 'function') {
    try { state.permissionsSelfUnsub(); } catch (_) {}
    state.permissionsSelfUnsub = null;
  }
}

let forceDeactiveInProgress = false;
async function forceLogoutDeactivatedAccount(userObj) {
  if (forceDeactiveInProgress) return;
  forceDeactiveInProgress = true;
  try {
    await logAccountActivity({
      action: 'forced_logout',
      category: 'auth',
      detail: 'Sesi dihentikan paksa secara real-time karena akun diubah menjadi Deactive oleh Master',
      userOverride: userObj,
      labelOverride: state.accountLabel || getDefaultLegacyLabel(userObj?.uid)
    });
  } catch (_) {}

  stopAdminIdleMonitor();
  clearAdminActivity();
  unsubscribeSelfAccountWatchers();
  unsubscribeMasterAccounts();
  unsubscribeAdminHistory();
  unsubscribeAdminPics();
  state.user = null;
  state.isAdmin = false;
  state.isMaster = false;
  state.accountStatus = 'deactive';
  state.accountLabel = '';
  state.permissions = {};
  state.geminiApiKey = '';
  scheduleAutoStartCheck();
  purgeProtectedDOM();
  resetLoginFormFields();
  guardAndResolveRoute({ silentRedirect: true });
  updateAuthUI();
  renderAll();
  try {
    await signOut(auth);
  } catch (err) {
    console.error('Forced deactive signOut error:', err);
  } finally {
    forceDeactiveInProgress = false;
  }
  showToast('Akun Anda dinonaktifkan oleh Master. Anda telah logout otomatis.', 'error');
  showGlobalAlert('<strong>Akun Dinonaktifkan (Deactive).</strong> Sesi Anda dihentikan otomatis oleh Master Admin. Hubungi Master untuk mengaktifkan kembali.');
}

async function checkAdminInactivity() {
  if (!state.isAdmin) return false;
  const lastTs = getStoredAdminActivity();
  if (!lastTs) {
    recordAdminActivity(true);
    return false;
  }
  const idleMs = Date.now() - lastTs;
  if (idleMs >= ADMIN_IDLE_TIMEOUT_MS) {
    await logAccountActivity({
      action: 'logout',
      category: 'auth',
      detail: 'Auto-logout karena tidak ada aktivitas selama 6 jam'
    });
    stopAdminIdleMonitor();
    clearAdminActivity();
    unsubscribeSelfAccountWatchers();
    unsubscribeMasterAccounts();
    unsubscribeAdminHistory();
    unsubscribeAdminPics();
    purgeProtectedDOM();
    resetLoginFormFields();
    try {
      await signOut(auth);
    } catch (err) {
      console.error('Auto-logout error:', err);
    }
    showToast('Sesi Admin otomatis logout karena tidak aktif selama 6 jam.', 'warning');
    return true;
  }
  if (!adminIdleWarningShown && ADMIN_IDLE_TIMEOUT_MS - idleMs <= ADMIN_IDLE_WARN_BEFORE_MS) {
    adminIdleWarningShown = true;
    showToast('Sesi Admin akan otomatis logout dalam 5 menit jika tidak ada aktivitas.', 'warning');
  }
  return false;
}

function startAdminIdleMonitor() {
  stopAdminIdleMonitor();
  adminIdleIntervalId = setInterval(() => {
    checkAdminInactivity();
  }, 30 * 1000);
}

// Track real user interactions to reset 6-hour idle timer
['pointerdown', 'keydown', 'mousemove', 'touchstart', 'scroll'].forEach((evtName) => {
  window.addEventListener(evtName, () => recordAdminActivity(false), { passive: true });
});

// Immediately verify idle expiry when tab/laptop wakes up from sleep or background
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    checkAdminInactivity();
  }
});
window.addEventListener('focus', () => {
  checkAdminInactivity();
});

let authEventSeq = 0;

function syncPermissionScopedSubscriptions() {
  if (!state.isAdmin) {
    unsubscribeAdminHistory();
    unsubscribeAdminPics();
    state.geminiApiKey = '';
    return;
  }
  if (hasPermission('adminSecretsRead')) {
    if (!state.geminiApiKey) loadAdminGeminiApiKey();
  } else {
    state.geminiApiKey = '';
  }
  if (hasAnyPermission(['picsRead', 'picSchedulesRead'])) {
    subscribeAdminPics();
  } else {
    unsubscribeAdminPics();
  }
  if (state.view === 'history' && hasPermission('historyRead')) {
    ensureHistorySubscribed();
  } else if (!hasPermission('historyRead')) {
    unsubscribeAdminHistory();
  }
}

// Auth State Listener (Gatekeeper before protected rendering)
onAuthStateChanged(auth, async (user) => {
  const seq = ++authEventSeq;
  const wasAdmin = state.isAdmin;
  const wasJustLoggedIn = state.justLoggedIn;
  state.justLoggedIn = false;

  unsubscribeSelfAccountWatchers();
  unsubscribeMasterAccounts();

  if (user) {
    const storedTs = getStoredAdminActivity();
    if (storedTs && Date.now() - storedTs >= ADMIN_IDLE_TIMEOUT_MS) {
      stopAdminIdleMonitor();
      clearAdminActivity();
      unsubscribeAdminHistory();
      unsubscribeAdminPics();
      state.user = null;
      state.isAdmin = false;
      state.isMaster = false;
      state.accountStatus = 'guest';
      state.accountLabel = '';
      state.permissions = {};
      state.authResolved = true;
      purgeProtectedDOM();
      resetLoginFormFields();
      guardAndResolveRoute({ silentRedirect: true });
      updateAuthUI();
      renderAll();
      try {
        await signOut(auth);
      } catch (err) {
        console.error('Expired session signOut error:', err);
      }
      showToast('Sesi Admin telah berakhir (tidak aktif > 6 jam). Silakan login kembali.', 'warning');
      return;
    }

    // ---- MODE MASTER (Full Unrestricted Control) ----
    if (user.uid === MASTER_UID) {
      state.user = user;
      state.isMaster = true;
      state.isAdmin = true;
      state.accountStatus = 'active';
      state.accountLabel = 'Master';
      state.permissions = getFullPermissions();
      state.authResolved = true;
      if (!storedTs) {
        recordAdminActivity(true);
      }
      startAdminIdleMonitor();
      syncPermissionScopedSubscriptions();
      guardAndResolveRoute({ isPostLogin: wasJustLoggedIn });
      if (state.view === 'history') {
        ensureHistorySubscribed();
      }
      scheduleAutoStartCheck();
      if (wasJustLoggedIn) {
        closeModal('modal-login');
        resetLoginFormFields();
        logAccountActivity({
          action: 'login',
          category: 'auth',
          detail: 'Login Mode Master berhasil'
        });
        showToast('Login Mode Master berhasil. Kontrol penuh & Account Management aktif.', 'success');
      }
      updateAuthUI();
      renderAll();
      return;
    }

    // ---- REGULAR ADMIN / DYNAMIC RBAC ACCOUNT ----
    const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('RTDB_TIMEOUT')), ms);
      promise.then(
        (val) => { clearTimeout(timer); resolve(val); },
        (err) => { clearTimeout(timer); reject(err); }
      );
    });

    const [accRes, permRes] = await Promise.allSettled([
      withTimeout(get(ref(db, `userAccounts/${user.uid}`)), 6000),
      withTimeout(get(ref(db, `userPermissions/${user.uid}`)), 6000)
    ]);
    if (seq !== authEventSeq) return;

    const accTimedOut = accRes.status === 'rejected' && accRes.reason?.message === 'RTDB_TIMEOUT';
    const accVal = accRes.status === 'fulfilled' ? accRes.value.val() : null;
    const permVal = permRes.status === 'fulfilled' ? permRes.value.val() : null;
    const isLegacy = LEGACY_ADMIN_UIDS.includes(user.uid);
    const isKnownAccount = Boolean(accVal && typeof accVal === 'object') || isLegacy;

    if (!isKnownAccount) {
      stopAdminIdleMonitor();
      unsubscribeAdminHistory();
      unsubscribeAdminPics();
      state.user = null;
      state.isAdmin = false;
      state.isMaster = false;
      state.accountStatus = 'guest';
      state.accountLabel = '';
      state.permissions = {};
      state.authResolved = true;
      state.geminiApiKey = '';
      purgeProtectedDOM();
      guardAndResolveRoute({ silentRedirect: true });
      updateAuthUI();
      renderAll();

      if (accTimedOut) {
        showGlobalAlert('<strong>Koneksi ke server lambat saat memverifikasi akun.</strong> Periksa jaringan Anda lalu muat ulang halaman.');
        showToast('Koneksi lambat saat memverifikasi akun. Silakan muat ulang halaman.', 'warning');
        return;
      }

      clearAdminActivity();
      try {
        await signOut(auth);
      } catch (err) {
        console.error('Unauthorized UID signOut error:', err);
      }
      if (wasJustLoggedIn) {
        const errBox = document.getElementById('login-error');
        if (errBox) {
          errBox.textContent = 'Akun ini tidak terdaftar atau tidak memiliki akses admin.';
          errBox.classList.remove('d-none');
        }
      }
      showToast('Akun ini tidak memiliki akses admin.', 'error');
      return;
    }

    // Block login immediately if account is Deactive
    if (accVal && accVal.status === 'deactive') {
      const blockedLabel = sanitizePublicLabel(accVal.label, getDefaultLegacyLabel(user.uid));
      try {
        await logAccountActivity({
          action: 'login_blocked',
          category: 'auth',
          detail: 'Upaya login ditolak karena akun berstatus Deactive',
          userOverride: user,
          labelOverride: blockedLabel
        });
      } catch (_) {}

      stopAdminIdleMonitor();
      clearAdminActivity();
      unsubscribeAdminHistory();
      unsubscribeAdminPics();
      state.user = null;
      state.isAdmin = false;
      state.isMaster = false;
      state.accountStatus = 'deactive';
      state.accountLabel = '';
      state.permissions = {};
      state.authResolved = true;
      state.geminiApiKey = '';
      purgeProtectedDOM();
      guardAndResolveRoute({ silentRedirect: true });
      updateAuthUI();
      renderAll();
      try {
        await signOut(auth);
      } catch (err) {
        console.error('Deactive account signOut error:', err);
      }
      const deactiveMsg = 'Akun Anda sedang dinonaktifkan (Deactive). Hubungi Master Admin untuk mengaktifkan kembali.';
      if (wasJustLoggedIn) {
        const errBox = document.getElementById('login-error');
        if (errBox) {
          errBox.textContent = deactiveMsg;
          errBox.classList.remove('d-none');
        }
      }
      showToast(deactiveMsg, 'error');
      return;
    }

    // Account is active -> activate session & subscribe to real-time status/permissions
    state.user = user;
    state.isMaster = false;
    state.isAdmin = true;
    state.accountStatus = 'active';
    state.accountLabel = sanitizePublicLabel(accVal?.label, getDefaultLegacyLabel(user.uid));
    state.permissions = permVal
      ? normalizePermissions(permVal, user.uid)
      : getLegacyFallbackPermissions(user.uid);
    state.authResolved = true;

    if (!storedTs) {
      recordAdminActivity(true);
    }

    // Real-time listener on userAccounts/{uid}: instantly force-logout if switched to Deactive while online
    state.accountSelfUnsub = onValue(
      ref(db, `userAccounts/${user.uid}`),
      (snap) => {
        if (!state.user || state.user.uid !== user.uid) return;
        const liveAcc = snap.val();
        if (liveAcc && liveAcc.status === 'deactive') {
          forceLogoutDeactivatedAccount(user);
          return;
        }
        if (liveAcc && typeof liveAcc.label === 'string') {
          const nextLabel = sanitizePublicLabel(liveAcc.label, getDefaultLegacyLabel(user.uid));
          if (nextLabel !== state.accountLabel) {
            state.accountLabel = nextLabel;
            updateAuthUI();
          }
        }
      },
      () => {}
    );

    // Real-time listener on userPermissions/{uid}: dynamically applies Master's switch changes live
    state.permissionsSelfUnsub = onValue(
      ref(db, `userPermissions/${user.uid}`),
      (snap) => {
        if (!state.user || state.user.uid !== user.uid) return;
        const livePerms = snap.val();
        state.permissions = livePerms
          ? normalizePermissions(livePerms, user.uid)
          : getLegacyFallbackPermissions(user.uid);
        syncPermissionScopedSubscriptions();
        scheduleAutoStartCheck();
        scheduleRender();
      },
      () => {}
    );

    startAdminIdleMonitor();
    syncPermissionScopedSubscriptions();
    guardAndResolveRoute({ isPostLogin: wasJustLoggedIn });
    if (state.view === 'history' && hasPermission('historyRead')) {
      ensureHistorySubscribed();
    }
    scheduleAutoStartCheck();

    if (wasJustLoggedIn) {
      closeModal('modal-login');
      resetLoginFormFields();
      logAccountActivity({
        action: 'login',
        category: 'auth',
        detail: 'Login Admin berhasil'
      });
      showToast('Login Admin berhasil. Auto-logout aktif jika tidak ada aktivitas selama 6 jam.', 'success');
    }
  } else {
    stopAdminIdleMonitor();
    clearAdminActivity();
    unsubscribeAdminHistory();
    unsubscribeAdminPics();
    state.user = null;
    state.isAdmin = false;
    state.isMaster = false;
    state.accountStatus = 'guest';
    state.accountLabel = '';
    state.permissions = {};
    scheduleAutoStartCheck();
    state.authResolved = true;
    state.geminiApiKey = '';
    purgeProtectedDOM();
    resetLoginFormFields();
    // If user just logged out from an internal route, silently reset to #monitor without triggering unauthorized modal
    guardAndResolveRoute({ silentRedirect: wasAdmin });
  }
  updateAuthUI();
  renderAll();
});

function updateAuthUI() {
  const btnLogin = document.getElementById('btn-open-login');
  const adminBar = document.getElementById('admin-user-bar');
  const emailLabel = document.getElementById('admin-email-label');
  const modePill = document.getElementById('header-mode-pill');
  const brandBtn = document.getElementById('btn-brand-home');
  const btnMasterAccounts = document.getElementById('btn-master-accounts');
  const masterActive = isMasterUser();

  if (state.isAdmin) {
    btnLogin.classList.add('d-none');
    adminBar.classList.remove('d-none');
    emailLabel.textContent = masterActive ? 'Master' : getActorLabel();
    emailLabel.title = state.user?.email || '';

    if (masterActive) {
      modePill.innerHTML = `<span class="w-2 h-2 rounded-full bg-amber-400"></span><span class="text-amber-300">Mode Master</span>`;
      modePill.className = 'hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-amber-500/15 border border-amber-400/50 text-[11px] font-bold tracking-wide uppercase shadow-[0_0_16px_rgba(245,158,11,0.16)]';
      modePill.title = 'Mode Master Aktif (Full Control)';
    } else {
      modePill.innerHTML = `<span class="w-2 h-2 rounded-full bg-brand"></span><span class="text-brand-soft">Mode Admin</span>`;
      modePill.className = 'hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-brand/15 border border-brand/40 text-[11px] font-bold tracking-wide uppercase';
      modePill.title = `Mode Admin Aktif (${getActorLabel()})`;
    }
    if (brandBtn) {
      brandBtn.title = isMobileOrStandalone() ? 'Rundown Monitor' : 'Kembali ke Camvis Workspace';
    }
  } else {
    btnLogin.classList.remove('d-none');
    adminBar.classList.add('d-none');
    modePill.innerHTML = `<span class="w-2 h-2 rounded-full bg-emerald-400"></span><span>Mode Viewer</span>`;
    modePill.className = 'hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-elevated border border-line text-[11px] font-bold tracking-wide uppercase text-slate-300';
    modePill.title = 'Mode Viewer (Publik)';
    if (brandBtn) {
      brandBtn.title = 'Beranda Camvis';
    }
  }

  document.querySelectorAll('.admin-only').forEach((el) => {
    el.classList.toggle('d-none', !state.isAdmin);
  });
  document.querySelectorAll('.public-only').forEach((el) => {
    el.classList.toggle('d-none', state.isAdmin);
  });
  document.querySelectorAll('.master-only').forEach((el) => {
    el.classList.toggle('d-none', !masterActive);
  });

  if (btnMasterAccounts) {
    const isAccountsView = state.view === 'accounts' || state.view === 'account-detail' || state.view === 'account-logs';
    btnMasterAccounts.classList.toggle('bg-amber-400', masterActive && isAccountsView);
    btnMasterAccounts.classList.toggle('text-slate-950', masterActive && isAccountsView);
    btnMasterAccounts.classList.toggle('border-amber-300', masterActive && isAccountsView);
    btnMasterAccounts.classList.toggle('bg-amber-500/15', !(masterActive && isAccountsView));
    btnMasterAccounts.classList.toggle('text-amber-300', !(masterActive && isAccountsView));
    btnMasterAccounts.classList.toggle('border-amber-400/50', !(masterActive && isAccountsView));
  }

  // Fine-grained RBAC visibility overrides for logged-in accounts
  if (state.isAdmin) {
    const toggleByPerm = (id, allowed) => {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('d-none', !allowed);
    };
    const canRoomsWrite = hasPermission('roomsWrite');
    const canHistoryRead = hasPermission('historyRead');
    const canJadwalRead = hasPermission('picSchedulesRead');
    const canPicsRead = hasPermission('picsRead');
    const canSecretsWrite = hasPermission('adminSecretsWrite');

    toggleByPerm('btn-add-room', canRoomsWrite);
    toggleByPerm('btn-empty-add-room', canRoomsWrite);
    toggleByPerm('btn-room-edit', canRoomsWrite);
    toggleByPerm('btn-room-reset', canRoomsWrite);
    toggleByPerm('btn-room-delete', canRoomsWrite);
    toggleByPerm('btn-import-room', canRoomsWrite);
    toggleByPerm('btn-add-item', canRoomsWrite);
    toggleByPerm('th-admin-actions', canRoomsWrite);
    toggleByPerm('btn-monitor-history', canHistoryRead);
    toggleByPerm('nav-history-mobile', canHistoryRead);
    toggleByPerm('nav-jadwal', canJadwalRead);
    toggleByPerm('nav-jadwal-mobile', canJadwalRead);
    toggleByPerm('nav-pic-data', canPicsRead);
    toggleByPerm('nav-pic-data-mobile', canPicsRead);
    toggleByPerm('btn-toggle-apikey', canSecretsWrite);
    if (!canSecretsWrite) {
      const apiKeyPanel = document.getElementById('import-apikey-panel');
      if (apiKeyPanel) apiKeyPanel.classList.add('d-none');
    }
  } else {
    const toggleKeyBtn = document.getElementById('btn-toggle-apikey');
    if (toggleKeyBtn) toggleKeyBtn.classList.add('d-none');
    const apiKeyPanel = document.getElementById('import-apikey-panel');
    if (apiKeyPanel) apiKeyPanel.classList.add('d-none');
  }
}

// ==================== 6. DEVICE DETECTION, ROUTE GUARD & NAVIGATION ====================
function isMobileOrStandalone() {
  const isNarrow = window.innerWidth < 768;
  const isStandalone =
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
    window.navigator.standalone === true;
  return isNarrow || isStandalone;
}

function replaceUrlToHash(hash) {
  const target = `${window.location.pathname}${hash}`;
  if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== target) {
    try {
      window.history.replaceState(null, '', target);
    } catch (_) {
      window.location.hash = hash;
    }
  }
}

function parseRequestedLocation() {
  const rawHash = (window.location.hash || '').trim();
  const params = new URLSearchParams(window.location.search || '');
  const queryRoute = (
    params.get('page') ||
    params.get('view') ||
    params.get('tab') ||
    params.get('route') ||
    ''
  ).trim().toLowerCase();

  if (queryRoute) {
    return { kind: 'query', route: queryRoute, rawHash };
  }

  if (!rawHash || rawHash === '#') {
    return { kind: 'empty', route: '', rawHash };
  }

  if (rawHash === '#monitor') {
    return { kind: 'public', route: 'monitor', rawHash };
  }

  if (rawHash.startsWith('#room/')) {
    const roomId = decodeURIComponent(rawHash.slice(6));
    return { kind: 'room', route: 'room', roomId, rawHash };
  }

  if (rawHash.startsWith('#pic-detail/')) {
    const picId = decodeURIComponent(rawHash.slice(12));
    return { kind: 'internal', route: 'pic-detail', picId, rawHash };
  }

  if (rawHash.startsWith('#account-detail/')) {
    const accountUid = decodeURIComponent(rawHash.slice(16));
    return { kind: 'internal', route: 'account-detail', accountUid, rawHash };
  }

  const normalized = rawHash.replace(/^#\/?/, '').split('/')[0].toLowerCase();
  return { kind: 'internal', route: normalized, rawHash };
}

function promptUnauthorizedRedirect(message = 'Akses halaman internal dibatasi khusus Admin. Silakan login terlebih dahulu.') {
  purgeProtectedDOM();
  state.view = 'monitor';
  state.selectedRoomId = null;
  state.selectedPicId = null;
  state.selectedAccountUid = null;
  replaceUrlToHash('#monitor');
  showToast(message, 'warning');
  openLoginModal();
}

function redirectAdminToSafeLanding(mobileMode, { silentRedirect = false, toastMsg = '' } = {}) {
  const fallbackView = mobileMode ? 'monitor' : 'workspace';
  state.view = fallbackView;
  state.selectedRoomId = null;
  state.selectedPicId = null;
  state.selectedAccountUid = null;
  replaceUrlToHash(`#${fallbackView}`);
  if (!silentRedirect && toastMsg) {
    showToast(toastMsg, 'error');
  }
}

function guardAndResolveRoute({ isPostLogin = false, silentRedirect = false } = {}) {
  const mobileMode = isMobileOrStandalone();

  // 1. Fresh Admin Login Landing Split (Desktop -> Workspace, Mobile/APK -> Monitor)
  if (isPostLogin && state.isAdmin) {
    if (mobileMode) {
      state.view = 'monitor';
      state.selectedRoomId = null;
      state.selectedPicId = null;
      state.selectedAccountUid = null;
      replaceUrlToHash('#monitor');
    } else {
      state.view = 'workspace';
      state.selectedRoomId = null;
      state.selectedPicId = null;
      state.selectedAccountUid = null;
      replaceUrlToHash('#workspace');
    }
    return;
  }

  const req = parseRequestedLocation();

  // 2. UNAUTHENTICATED / GUEST GUARD (Anti-Bypass & Anti Copy-Paste URL)
  if (!state.isAdmin) {
    if (req.kind === 'empty' || (req.kind === 'public' && req.route === 'monitor')) {
      state.view = 'monitor';
      state.selectedRoomId = null;
      state.selectedPicId = null;
      state.selectedAccountUid = null;
      if (window.location.search) {
        replaceUrlToHash('#monitor');
      }
      return;
    }

    if (req.kind === 'room') {
      const targetRoom = state.rooms[req.roomId];
      if (targetRoom && targetRoom.status !== 'history') {
        state.view = 'room';
        state.selectedRoomId = req.roomId;
        return;
      }
      if (state.loaded) {
        state.view = 'monitor';
        state.selectedRoomId = null;
        replaceUrlToHash('#monitor');
        if (!silentRedirect && targetRoom && targetRoom.status === 'history') {
          promptUnauthorizedRedirect('Arsip History hanya dapat diakses oleh Admin. Silakan login terlebih dahulu.');
        }
      }
      return;
    }

    // Any internal/protected route (#workspace, #history, #jadwal, #pic-data, #pic-detail/..., #accounts, #account-detail/..., #account-logs, #absensi, ?page=...)
    if (silentRedirect) {
      state.view = 'monitor';
      state.selectedRoomId = null;
      state.selectedPicId = null;
      state.selectedAccountUid = null;
      replaceUrlToHash('#monitor');
    } else {
      promptUnauthorizedRedirect();
    }
    return;
  }

  // 3. AUTHENTICATED ADMIN / MASTER ROUTING
  const route = req.route;

  // Strict Master-Only Route Guard for Account Management & Sub-pages
  if (route === 'accounts' || route === 'account-detail' || route === 'account-logs') {
    if (!isMasterUser()) {
      unmountAccountsView();
      redirectAdminToSafeLanding(mobileMode, {
        silentRedirect,
        toastMsg: 'Akses ditolak. Halaman Account Management hanya untuk Mode Master.'
      });
      return;
    }
    if (route === 'account-detail') {
      if (!req.accountUid || req.accountUid === MASTER_UID) {
        state.view = 'accounts';
        state.selectedAccountUid = null;
        replaceUrlToHash('#accounts');
        return;
      }
      state.view = 'account-detail';
      state.selectedRoomId = null;
      state.selectedPicId = null;
      state.selectedAccountUid = req.accountUid;
      if (window.location.search) replaceUrlToHash(`#account-detail/${encodeURIComponent(req.accountUid)}`);
      return;
    }
    if (route === 'account-logs') {
      state.view = 'account-logs';
      state.selectedRoomId = null;
      state.selectedPicId = null;
      state.selectedAccountUid = null;
      if (window.location.search) replaceUrlToHash('#account-logs');
      return;
    }
    state.view = 'accounts';
    state.selectedRoomId = null;
    state.selectedPicId = null;
    state.selectedAccountUid = null;
    if (window.location.search) replaceUrlToHash('#accounts');
    return;
  }

  // Empty root URL for logged-in Admin: Desktop -> Workspace, Mobile/APK -> Monitor
  if (req.kind === 'empty') {
    redirectAdminToSafeLanding(mobileMode, { silentRedirect: true });
    return;
  }

  if (route === 'workspace') {
    if (mobileMode) {
      state.view = 'monitor';
      state.selectedRoomId = null;
      state.selectedPicId = null;
      state.selectedAccountUid = null;
      replaceUrlToHash('#monitor');
    } else {
      state.view = 'workspace';
      state.selectedRoomId = null;
      state.selectedPicId = null;
      state.selectedAccountUid = null;
      if (window.location.search) replaceUrlToHash('#workspace');
    }
    return;
  }

  if (route === 'monitor') {
    state.view = 'monitor';
    state.selectedRoomId = null;
    state.selectedAccountUid = null;
    if (window.location.search) replaceUrlToHash('#monitor');
    return;
  }

  if (route === 'history') {
    if (!hasPermission('historyRead')) {
      redirectAdminToSafeLanding(mobileMode, {
        silentRedirect,
        toastMsg: 'Akun Anda tidak memiliki izin untuk melihat halaman History.'
      });
      return;
    }
    state.view = 'history';
    state.selectedRoomId = null;
    state.selectedAccountUid = null;
    if (window.location.search) replaceUrlToHash('#history');
    return;
  }

  if (route === 'jadwal') {
    if (!hasPermission('picSchedulesRead')) {
      redirectAdminToSafeLanding(mobileMode, {
        silentRedirect,
        toastMsg: 'Akun Anda tidak memiliki izin untuk melihat halaman Jadwal PIC.'
      });
      return;
    }
    state.view = 'jadwal';
    state.selectedRoomId = null;
    state.selectedAccountUid = null;
    if (window.location.search) replaceUrlToHash('#jadwal');
    return;
  }

  if (route === 'pic-data') {
    if (!hasPermission('picsRead')) {
      redirectAdminToSafeLanding(mobileMode, {
        silentRedirect,
        toastMsg: 'Akun Anda tidak memiliki izin untuk melihat halaman Data PIC.'
      });
      return;
    }
    state.view = 'pic-data';
    state.selectedRoomId = null;
    state.selectedPicId = null;
    state.selectedAccountUid = null;
    if (window.location.search) replaceUrlToHash('#pic-data');
    return;
  }

  if (route === 'pic-detail' && req.picId) {
    if (!hasAnyPermission(['picsRead', 'picProfilesRead'])) {
      redirectAdminToSafeLanding(mobileMode, {
        silentRedirect,
        toastMsg: 'Akun Anda tidak memiliki izin untuk melihat Detail PIC.'
      });
      return;
    }
    state.view = 'pic-detail';
    state.selectedRoomId = null;
    state.selectedPicId = req.picId;
    state.selectedAccountUid = null;
    if (window.location.search) replaceUrlToHash(`#pic-detail/${encodeURIComponent(req.picId)}`);
    if (hasPermission('picProfilesRead')) {
      loadPicProfileOnDemand(req.picId).then(() => {
        if (state.isAdmin && state.view === 'pic-detail' && state.selectedPicId === req.picId) {
          renderPicDetailView();
        }
      });
    } else if (hasPermission('picsRead')) {
      loadPicPhotoOnDemand(req.picId).then(() => {
        if (state.isAdmin && state.view === 'pic-detail' && state.selectedPicId === req.picId) {
          renderPicDetailView();
        }
      });
    }
    return;
  }

  if (route === 'room' && req.roomId) {
    const targetRoom = state.rooms[req.roomId];
    if (targetRoom && targetRoom.status !== 'history') {
      state.view = 'room';
      state.selectedRoomId = req.roomId;
      state.selectedAccountUid = null;
      return;
    }
    if (state.loaded) {
      state.view = 'monitor';
      state.selectedRoomId = null;
      replaceUrlToHash('#monitor');
    }
    return;
  }

  // Future internal module accessed directly via URL while Admin is logged in
  if (route === 'absensi') {
    redirectAdminToSafeLanding(mobileMode, { silentRedirect: true });
    if (hasPermission('picAttendanceRead')) {
      openComingSoonModal('absensi');
    } else if (!silentRedirect) {
      showToast('Akun Anda tidak memiliki izin untuk mengakses modul Absensi PIC.', 'error');
    }
    return;
  }

  // Any unknown route for Admin -> safe landing
  redirectAdminToSafeLanding(mobileMode, { silentRedirect: true });
}

function navigateTo(view, idParam = null) {
  const mobileMode = isMobileOrStandalone();
  const protectedViews = ['workspace', 'history', 'jadwal', 'pic-data', 'pic-detail', 'accounts', 'account-detail', 'account-logs'];
  const masterOnlyViews = ['accounts', 'account-detail', 'account-logs'];

  // Strict State Protection before setting route
  if (protectedViews.includes(view) && !state.isAdmin) {
    promptUnauthorizedRedirect();
    return;
  }

  if (masterOnlyViews.includes(view) && !isMasterUser()) {
    unmountAccountsView();
    showToast('Akses ditolak. Halaman Account Management khusus Mode Master.', 'error');
    return;
  }

  if (view === 'account-detail' && (!idParam || idParam === MASTER_UID)) {
    showToast('Akun Master tidak dapat diubah melalui UI.', 'warning');
    view = 'accounts';
    idParam = null;
  }

  if (view === 'history' && !hasPermission('historyRead')) {
    showToast('Akun Anda tidak memiliki izin untuk melihat History.', 'error');
    return;
  }
  if (view === 'jadwal' && !hasPermission('picSchedulesRead')) {
    showToast('Akun Anda tidak memiliki izin untuk melihat Jadwal PIC.', 'error');
    return;
  }
  if (view === 'pic-data' && !hasPermission('picsRead')) {
    showToast('Akun Anda tidak memiliki izin untuk melihat Data PIC.', 'error');
    return;
  }
  if (view === 'pic-detail' && !hasAnyPermission(['picsRead', 'picProfilesRead'])) {
    showToast('Akun Anda tidak memiliki izin untuk melihat Detail PIC.', 'error');
    return;
  }

  if (view === 'workspace' && mobileMode) {
    view = 'monitor';
    idParam = null;
  }

  state.jadwalCalendarOpen = false;
  state.view = view;
  state.selectedRoomId = view === 'room' ? idParam : null;
  state.selectedPicId = view === 'pic-detail' ? idParam : null;
  state.selectedAccountUid = view === 'account-detail' ? idParam : null;

  if (view === 'room' && idParam) {
    window.location.hash = `#room/${encodeURIComponent(idParam)}`;
  } else if (view === 'pic-detail' && idParam) {
    window.location.hash = `#pic-detail/${encodeURIComponent(idParam)}`;
    if (hasPermission('picProfilesRead')) {
      loadPicProfileOnDemand(idParam).then(() => {
        if (state.isAdmin && state.view === 'pic-detail' && state.selectedPicId === idParam) {
          renderPicDetailView();
        }
      });
    } else if (hasPermission('picsRead')) {
      loadPicPhotoOnDemand(idParam).then(() => {
        if (state.isAdmin && state.view === 'pic-detail' && state.selectedPicId === idParam) {
          renderPicDetailView();
        }
      });
    }
  } else if (view === 'account-detail' && idParam) {
    window.location.hash = `#account-detail/${encodeURIComponent(idParam)}`;
  } else if (view === 'accounts') {
    window.location.hash = '#accounts';
  } else if (view === 'account-logs') {
    window.location.hash = '#account-logs';
  } else if (view === 'workspace') {
    window.location.hash = '#workspace';
  } else if (view === 'history') {
    window.location.hash = '#history';
  } else if (view === 'jadwal') {
    window.location.hash = '#jadwal';
  } else if (view === 'pic-data') {
    window.location.hash = '#pic-data';
  } else {
    window.location.hash = '#monitor';
  }
  renderAll();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

window.addEventListener('hashchange', () => {
  if (!state.authResolved) return;
  guardAndResolveRoute();
  renderAll();
});

// Re-evaluate Desktop Workspace vs Mobile Bottom Nav when viewport crosses 768px
let resizeGuardTimer = null;
window.addEventListener('resize', () => {
  if (resizeGuardTimer) clearTimeout(resizeGuardTimer);
  resizeGuardTimer = setTimeout(() => {
    if (!state.authResolved || !state.loaded) return;
    if (state.isAdmin && state.view === 'workspace' && isMobileOrStandalone()) {
      state.view = 'monitor';
      replaceUrlToHash('#monitor');
    }
    renderAll();
  }, 120);
});

// ==================== 6B. COMING SOON MODAL ====================
const COMING_SOON_FEATURES = {
  absensi: {
    title: 'Absensi PIC',
    desc: 'Fitur Absensi PIC untuk mencatat, memantau, dan merekap kehadiran PIC Campus Visit secara otomatis sedang dalam tahap pengembangan untuk proyek selanjutnya.',
    iconClass: 'w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 flex items-center justify-center shrink-0',
    iconSvg: `<svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"></path><rect x="9" y="3" width="6" height="4" rx="1"></rect><polyline points="9 14 11 16 15 12"></polyline></svg>`
  }
};

function openComingSoonModal(featureKey) {
  if (!state.isAdmin) {
    promptUnauthorizedRedirect();
    return;
  }
  if (featureKey === 'absensi' && !hasPermission('picAttendanceRead')) {
    showToast('Akun Anda tidak memiliki izin untuk mengakses modul Absensi PIC.', 'error');
    return;
  }
  const cfg = COMING_SOON_FEATURES[featureKey] || COMING_SOON_FEATURES.absensi;
  const iconEl = document.getElementById('coming-soon-icon');
  const titleEl = document.getElementById('coming-soon-title');
  const descEl = document.getElementById('coming-soon-desc');
  if (iconEl) {
    iconEl.className = cfg.iconClass;
    iconEl.innerHTML = cfg.iconSvg;
  }
  if (titleEl) titleEl.textContent = cfg.title;
  if (descEl) descEl.textContent = cfg.desc;
  openModal('modal-coming-soon');
}

// ==================== 7. RENDERING ENGINE ====================
let renderRafId = null;

function scheduleRender() {
  if (renderRafId !== null) return;
  if (typeof requestAnimationFrame === 'function') {
    renderRafId = requestAnimationFrame(() => {
      renderRafId = null;
      renderAll();
    });
  } else {
    renderAll();
  }
}

let loadingWatchdogTimer = setTimeout(() => {
  const loadingEl = document.getElementById('view-loading');
  const slowHint = document.getElementById('loading-slow-hint');
  if (loadingEl && !loadingEl.classList.contains('d-none') && slowHint) {
    slowHint.classList.remove('d-none');
  }
}, 8000);

function renderAll() {
  if (renderRafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(renderRafId);
    renderRafId = null;
  }
  // Gate rendering until BOTH Firebase Auth status and initial room data are resolved
  if (!state.loaded || !state.authResolved) return;

  if (loadingWatchdogTimer !== null) {
    clearTimeout(loadingWatchdogTimer);
    loadingWatchdogTimer = null;
  }
  document.getElementById('view-loading').classList.add('d-none');

  // Re-verify active route against live auth & data state before touching DOM
  guardAndResolveRoute({ silentRedirect: true });

  const mobileMode = isMobileOrStandalone();
  const isWorkspaceActive = state.isAdmin && !mobileMode && state.view === 'workspace';
  const isHistoryActive = state.isAdmin && hasPermission('historyRead') && state.view === 'history';
  const isJadwalActive = state.isAdmin && hasPermission('picSchedulesRead') && state.view === 'jadwal';
  const isPicDataActive = state.isAdmin && hasPermission('picsRead') && state.view === 'pic-data';
  const isPicDetailActive = state.isAdmin && hasAnyPermission(['picsRead', 'picProfilesRead']) && state.view === 'pic-detail';
  const isAccountsListActive = isMasterUser() && state.view === 'accounts';
  const isAccountDetailActive = isMasterUser() && state.view === 'account-detail';
  const isAccountLogsActive = isMasterUser() && state.view === 'account-logs';
  const isAccountsModule = isAccountsListActive || isAccountDetailActive || isAccountLogsActive;
  const isPicModule = isJadwalActive || isPicDataActive || isPicDetailActive;
  const isRundownModule = state.view === 'monitor' || state.view === 'room' || isHistoryActive;

  const activeRooms = getActiveRoomList();
  const historyRooms = (isHistoryActive || state.view === 'monitor' || state.historySubscribed)
    ? getHistoryRoomList()
    : [];

  // Desktop Main Nav Visibility (hidden on Workspace)
  const desktopNav = document.getElementById('desktop-main-nav');
  if (desktopNav) {
    desktopNav.classList.toggle('d-none', isWorkspaceActive);
  }

  // Mobile Contextual Sub-Navs (Admin Only)
  const mobileSubNav = document.getElementById('mobile-sub-nav');
  if (mobileSubNav) {
    mobileSubNav.classList.toggle('d-none', !(state.isAdmin && isRundownModule && hasPermission('historyRead')));
  }
  const mobilePicSubNav = document.getElementById('mobile-pic-sub-nav');
  if (mobilePicSubNav) {
    mobilePicSubNav.classList.toggle('d-none', !(state.isAdmin && isPicModule));
  }

  // Update Nav Badges
  const activeBadge = document.getElementById('badge-active-count');
  if (activeBadge) activeBadge.textContent = activeRooms.length;
  document.getElementById('badge-active-count-mobile').textContent = activeRooms.length;

  // Update Nav Active Styling
  const isMonitorTab = state.view === 'monitor' || state.view === 'room';
  setNavBtnStyle('nav-monitor', isMonitorTab);
  setNavBtnStyle('nav-monitor-mobile', isMonitorTab);
  setNavBtnStyle('nav-history-mobile', isHistoryActive);
  setNavBtnStyle('nav-jadwal', isJadwalActive);
  setNavBtnStyle('nav-pic-data', isPicDataActive || isPicDetailActive);
  setNavBtnStyle('nav-jadwal-mobile', isJadwalActive);
  setNavBtnStyle('nav-pic-data-mobile', isPicDataActive || isPicDetailActive);

  // Master Monitor Stats Strip & Footer: HIDDEN completely on Mobile / APK
  const appFooter = document.getElementById('app-footer');
  if (appFooter) {
    appFooter.classList.toggle('d-none', mobileMode);
  }
  const statsGrid = document.getElementById('monitor-stats');
  if (statsGrid) {
    statsGrid.className = mobileMode
      ? 'd-none'
      : 'hidden md:grid grid-cols-3 gap-3 sm:gap-4';
  }

  // Toggle Public Views
  document.getElementById('view-monitor').classList.toggle('d-none', state.view !== 'monitor');
  document.getElementById('view-room').classList.toggle('d-none', state.view !== 'room');

  // Protected Views: True DOM Mount/Unmount (NEVER left hidden in DOM for unauthorized users)
  renderWorkspaceView(isWorkspaceActive);

  if (isHistoryActive) {
    renderHistoryView(historyRooms);
  } else {
    unmountHistoryView();
  }

  if (isJadwalActive) {
    renderJadwalPicView();
  } else {
    unmountProtectedView('view-jadwal');
  }

  if (isPicDataActive) {
    renderPicDataView();
  } else {
    unmountProtectedView('view-pic-data');
  }

  if (isPicDetailActive) {
    renderPicDetailView();
  } else {
    unmountProtectedView('view-pic-detail');
  }

  if (isAccountsModule) {
    if (isAccountsListActive) {
      renderAccountsView();
    } else if (isAccountDetailActive) {
      renderAccountDetailView();
    } else if (isAccountLogsActive) {
      renderAccountLogsView();
    }
  } else {
    unmountAccountsView();
  }

  if (state.view === 'monitor') {
    renderMasterMonitor(activeRooms, historyRooms);
  } else if (state.view === 'room') {
    renderRoomDetail(activeRooms);
  }

  // Protected Mobile Bottom Navigation Bar (Admin + Mobile/APK ONLY)
  renderMobileBottomNav();

  // Refresh History Modal if open (Admin only)
  if (state.isAdmin && state.historyDetailRoomId && !document.getElementById('modal-history-detail').classList.contains('d-none')) {
    renderHistoryDetailModal(state.historyDetailRoomId);
  } else if (!state.isAdmin) {
    closeModal('modal-history-detail');
  }

  // Apply admin/public visibility classes for dynamically rendered nodes
  updateAuthUI();
  // Immediately tick live timers so there is zero 1-second blank flash
  tickLiveTimers();
}

function unmountProtectedView(id) {
  const el = document.getElementById(id);
  if (!el) return;
  if (el.innerHTML !== '') el.innerHTML = '';
  el.classList.add('d-none');
  delete el.dataset.mounted;
}

function setNavBtnStyle(id, active) {
  const el = document.getElementById(id);
  if (!el) return;
  if (active) {
    el.classList.add('bg-elevated', 'text-white', 'border', 'border-line-strong');
    el.classList.remove('text-slate-400', 'hover:text-white', 'hover:bg-elevated/50', 'border-transparent');
  } else {
    el.classList.remove('bg-elevated', 'text-white', 'border-line-strong');
    el.classList.add('text-slate-400', 'hover:text-white', 'hover:bg-elevated/50', 'border-transparent');
  }
}


// ==================== 11. EVENT LISTENERS ====================

// Navigation buttons
document.getElementById('btn-brand-home').addEventListener('click', () => {
  if (state.isAdmin && !isMobileOrStandalone()) {
    navigateTo('workspace');
  } else {
    navigateTo('monitor');
  }
});
document.getElementById('nav-monitor').addEventListener('click', () => navigateTo('monitor'));
document.getElementById('btn-monitor-history').addEventListener('click', () => navigateTo('history'));
document.getElementById('nav-jadwal').addEventListener('click', () => navigateTo('jadwal'));
document.getElementById('nav-pic-data').addEventListener('click', () => navigateTo('pic-data'));
document.getElementById('nav-monitor-mobile').addEventListener('click', () => navigateTo('monitor'));
document.getElementById('nav-history-mobile').addEventListener('click', () => navigateTo('history'));
document.getElementById('nav-jadwal-mobile').addEventListener('click', () => navigateTo('jadwal'));
document.getElementById('nav-pic-data-mobile').addEventListener('click', () => navigateTo('pic-data'));
document.getElementById('btn-back-monitor').addEventListener('click', () => navigateTo('monitor'));
document.getElementById('btn-close-alert').addEventListener('click', hideGlobalAlert);
const retryLoadBtn = document.getElementById('btn-loading-retry');
if (retryLoadBtn) {
  retryLoadBtn.addEventListener('click', () => window.location.reload());
}
document.getElementById('btn-master-accounts').addEventListener('click', () => {
  if (isMasterUser()) navigateTo('accounts');
});

// Live gap check in Item Modal
document.getElementById('item-input-start').addEventListener('input', updateItemGapWarningUI);
document.getElementById('item-input-hardtime').addEventListener('change', updateItemGapWarningUI);

// Inline Draft Rundown controls in Add Room Modal
document.getElementById('room-input-with-rundown').addEventListener('change', updateDraftRundownVisibility);
document.getElementById('btn-add-draft-row').addEventListener('click', addDraftRundownRow);

document.getElementById('room-draft-tbody').addEventListener('input', (e) => {
  const target = e.target;
  const idx = Number(target.dataset.draftIdx);
  const field = target.dataset.draftField;
  if (Number.isNaN(idx) || !field || !state.draftItems[idx]) return;

  if (field === 'duration') {
    state.draftItems[idx].duration = Math.max(1, parseInt(target.value, 10) || 1);
  } else if (field !== 'hardTime') {
    state.draftItems[idx][field] = target.value;
  }
});

document.getElementById('room-draft-tbody').addEventListener('change', (e) => {
  const target = e.target;
  const idx = Number(target.dataset.draftIdx);
  const field = target.dataset.draftField;
  if (Number.isNaN(idx) || !field || !state.draftItems[idx]) return;

  if (field === 'hardTime') {
    state.draftItems[idx].hardTime = target.checked;
    renderDraftRundownRows();
  } else if (field === 'startTime' || field === 'duration') {
    if (field === 'duration') {
      state.draftItems[idx].duration = Math.max(1, parseInt(target.value, 10) || 1);
    } else {
      state.draftItems[idx].startTime = target.value;
    }
    cascadeDraftFrom(idx);
    renderDraftRundownRows();
  }
});

// Unlock login fields only on real user interaction (blocks silent browser autofill after logout)
['login-email', 'login-password'].forEach((id) => {
  const el = document.getElementById(id);
  if (!el) return;
  const unlockField = () => {
    if (el.hasAttribute('readonly')) {
      el.removeAttribute('readonly');
    }
  };
  el.addEventListener('pointerdown', unlockField);
  el.addEventListener('touchstart', unlockField, { passive: true });
  el.addEventListener('focus', unlockField);
  el.addEventListener('keydown', unlockField);
});

// Auth buttons
document.getElementById('btn-open-login').addEventListener('click', () => {
  openLoginModal();
});
document.getElementById('btn-empty-login').addEventListener('click', () => {
  openLoginModal();
});

document.getElementById('btn-logout').addEventListener('click', () => {
  openConfirm({
    title: 'Konfirmasi Logout',
    message: 'Apakah kamu yakin ingin logout?',
    okText: 'Ya, Logout',
    cancelText: 'Batal',
    danger: true,
    onConfirm: async () => {
      try {
        await logAccountActivity({
          action: 'logout',
          category: 'auth',
          detail: 'Logout manual oleh pengguna'
        });
        stopAdminIdleMonitor();
        clearAdminActivity();
        unsubscribeSelfAccountWatchers();
        unsubscribeMasterAccounts();
        unsubscribeAdminHistory();
        unsubscribeAdminPics();
        purgeProtectedDOM();
        resetLoginFormFields();
        await signOut(auth);
        showToast('Berhasil logout. Kembali ke Mode Viewer Publik.', 'info');
      } catch (err) {
        showToast('Gagal logout: ' + err.message, 'error');
      }
    }
  });
});

// Login Form Submit
document.getElementById('form-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = document.getElementById('login-email').value.trim();
  const password = document.getElementById('login-password').value;
  const errBox = document.getElementById('login-error');
  const submitBtn = document.getElementById('btn-submit-login');

  errBox.classList.add('d-none');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Memproses...';

  try {
    // Stamp fresh activity timestamp & mark post-login redirect before sign-in
    // Modal close + welcome toast happen inside onAuthStateChanged AFTER status/deactive check passes
    recordAdminActivity(true);
    state.justLoggedIn = true;
    await signInWithEmailAndPassword(auth, email, password);
  } catch (err) {
    state.justLoggedIn = false;
    clearAdminActivity();
    let msg = 'Login gagal. Periksa kembali email dan password Anda.';
    if (err.code === 'auth/invalid-credential' || err.code === 'auth/wrong-password' || err.code === 'auth/user-not-found') {
      msg = 'Email atau password tidak sesuai.';
    } else if (err.code === 'auth/too-many-requests') {
      msg = 'Terlalu banyak percobaan login. Silakan coba beberapa saat lagi.';
    } else if (err.code === 'auth/network-request-failed') {
      msg = 'Koneksi internet bermasalah. Coba lagi.';
    }
    errBox.textContent = msg;
    errBox.classList.remove('d-none');
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Masuk Admin';
  }
});

// Room Form Submit (Add / Edit + Optional Initial Rundown)
document.getElementById('form-room').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengelola ruangan.')) return;

  const existingId = document.getElementById('room-form-id').value;
  const name = clampText(document.getElementById('room-input-name').value, 120);
  const eventTitle = clampText(document.getElementById('room-input-event').value, 160);
  const location = clampText(document.getElementById('room-input-location').value, 120);
  const rawDate = document.getElementById('room-input-date').value || todayISO();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : todayISO();

  if (!name || !eventTitle) return;

  if (existingId) {
    try {
      const existingRoom = state.rooms[existingId];
      const updates = {
        [`rooms/${existingId}/name`]: name,
        [`rooms/${existingId}/eventTitle`]: eventTitle,
        [`rooms/${existingId}/location`]: location,
        [`rooms/${existingId}/date`]: date,
        [`rooms/${existingId}/updatedBy`]: getActorLabel(),
        [`rooms/${existingId}/updatedAt`]: serverNow()
      };
      // If event date changed, recalculate delayMinutes for all already-started items
      if (existingRoom && existingRoom.date !== date && existingRoom.items) {
        getSortedItems(existingRoom).forEach((it) => {
          if (it.actualStartTs) {
            const recalc = calculateDelayMinutes(it.startTime, new Date(it.actualStartTs), date);
            updates[`rooms/${existingId}/items/${it.id}/delayMinutes`] = recalc;
            if (existingRoom.activeItemId === it.id) {
              updates[`rooms/${existingId}/currentDelayMinutes`] = recalc;
            }
          }
        });
      }
      await update(ref(db), updates);
      logAccountActivity({
        action: 'room_edit',
        category: 'rundown',
        detail: `Mengubah informasi ruangan "${name}"`,
        target: existingId
      });
      closeModal('modal-room');
      showToast('Informasi ruangan diperbarui.', 'success');
    } catch (err) {
      handleWriteError(err, 'Gagal menyimpan ruangan.');
    }
    return;
  }

  // Create new room (with optional inline rundown rows)
  const withRundown = document.getElementById('room-input-with-rundown').checked;
  let validRows = [];
  let draftGapRow = null;

  if (withRundown) {
    const nonEmptyRows = state.draftItems.filter(r =>
      (r.title || '').trim() || (r.pic || '').trim() || (r.notes || '').trim()
    );
    for (let i = 0; i < nonEmptyRows.length; i++) {
      const r = nonEmptyRows[i];
      if (!isValidHHMM(r.startTime) || !(r.title || '').trim() || !(r.pic || '').trim()) {
        showToast(`Lengkapi Jam Mulai (HH:MM), Nama Sesi, dan PIC pada baris rundown #${i + 1}.`, 'warning');
        return;
      }
      if (i > 0 && !r.hardTime) {
        const prev = nonEmptyRows[i - 1];
        const prevEnd = addMinutesToHHMM(prev.startTime, prev.duration);
        if (prevEnd && r.startTime !== prevEnd && !draftGapRow) {
          draftGapRow = { idx: i + 1, title: r.title.trim(), startTime: r.startTime, prevEnd };
        }
      }
    }
    validRows = nonEmptyRows;
  }

  const executeCreateRoom = async () => {
    try {
      const newRef = push(ref(db, 'rooms'));
      const itemsObj = {};
      validRows.forEach((r, idx) => {
        const itemRef = push(ref(db, `rooms/${newRef.key}/items`));
        itemsObj[itemRef.key] = {
          id: itemRef.key,
          order: idx,
          startTime: r.startTime,
          duration: sanitizeDurationMinutes(r.duration, 15),
          title: clampText(r.title, 200),
          pic: clampText(r.pic, 120),
          notes: clampText(r.notes, 500),
          hardTime: Boolean(r.hardTime),
          cueState: 'pending'
        };
      });

      const roomPayload = {
        id: newRef.key,
        name,
        eventTitle,
        location,
        date,
        status: 'active',
        showState: 'standby',
        autoStart: false,
        activeItemId: null,
        currentDelayMinutes: 0,
        cueSeq: 0,
        createdAt: serverNow(),
        createdBy: getActorLabel()
      };
      if (validRows.length > 0) {
        roomPayload.items = itemsObj;
      }

      await set(newRef, roomPayload);
      logAccountActivity({
        action: 'room_create',
        category: 'rundown',
        detail: `Membuat ruangan baru "${name}" (${validRows.length} sesi awal)`,
        target: newRef.key
      });
      state.draftItems = [];
      closeModal('modal-room');
      showToast(
        validRows.length > 0
          ? `Ruangan "${name}" dibuat dengan ${validRows.length} sesi rundown.`
          : `Ruangan "${name}" berhasil dibuat.`,
        'success'
      );
      navigateTo('room', newRef.key);
    } catch (err) {
      handleWriteError(err, 'Gagal menyimpan ruangan.');
    }
  };

  if (draftGapRow) {
    openConfirm({
      title: 'Terdapat Gap Waktu di Rundown Awal',
      message: `Baris #${draftGapRow.idx} ("${draftGapRow.title}") dimulai pukul ${draftGapRow.startTime}, berbeda dengan jam selesai sesi sebelumnya (${draftGapRow.prevEnd}). Tetap simpan ruangan dan rundown ini?`,
      okText: 'Ya, Simpan',
      cancelText: 'Batal',
      danger: false,
      onConfirm: executeCreateRoom
    });
    return;
  }

  await executeCreateRoom();
});

// Item Form Submit (Add / Edit + Gap Warning + Auto-Cascade + Actual Start/End Time Edit)
document.getElementById('form-item').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengubah item rundown.')) return;
  const roomId = state.selectedRoomId;
  const room = state.rooms[roomId];
  if (!room) return;

  const existingId = document.getElementById('item-form-id').value;
  const startTime = document.getElementById('item-input-start').value;
  const duration = sanitizeDurationMinutes(document.getElementById('item-input-duration').value, 15);
  const title = clampText(document.getElementById('item-input-title').value, 200);
  const pic = clampText(document.getElementById('item-input-pic').value, 120);
  const notes = clampText(document.getElementById('item-input-notes').value, 500);
  const hardTime = document.getElementById('item-input-hardtime').checked;
  const shouldCascade = document.getElementById('item-input-cascade').checked;
  const actualStartHHMM = document.getElementById('item-input-actual-start').value;
  const actualEndHHMM = document.getElementById('item-input-actual-end').value;

  if (!isValidHHMM(startTime) || !title || !pic) {
    showToast('Pastikan Jam Mulai (HH:MM), Nama Sesi, dan PIC terisi valid.', 'warning');
    return;
  }

  const saveItemChanges = async () => {
    try {
      if (existingId) {
        const items = getSortedItems(room);
        const idx = items.findIndex(i => i.id === existingId);
        const existingItem = room.items?.[existingId] || {};
        const updates = {
          [`rooms/${roomId}/items/${existingId}/startTime`]: startTime,
          [`rooms/${roomId}/items/${existingId}/duration`]: duration,
          [`rooms/${roomId}/items/${existingId}/title`]: title,
          [`rooms/${roomId}/items/${existingId}/pic`]: pic,
          [`rooms/${roomId}/items/${existingId}/notes`]: notes,
          [`rooms/${roomId}/items/${existingId}/hardTime`]: hardTime
        };

        let effectiveActualStartTs = existingItem.actualStartTs || null;

        // Allow editing Actual Start Time for ACTIVE or COMPLETED items
        if ((existingItem.cueState === 'active' || existingItem.cueState === 'completed') && actualStartHHMM) {
          const prevStartHHMM = existingItem.actualStartTime ? existingItem.actualStartTime.slice(0, 5) : '';
          if (actualStartHHMM !== prevStartHHMM || !effectiveActualStartTs) {
            const newStartTs = buildActualStartTimestamp(actualStartHHMM, existingItem.actualStartTs);
            if (newStartTs) {
              effectiveActualStartTs = newStartTs;
              updates[`rooms/${roomId}/items/${existingId}/actualStartTime`] = `${actualStartHHMM}:00`;
              updates[`rooms/${roomId}/items/${existingId}/actualStartTs`] = newStartTs;
            }
          }
        }

        // Recalculate delay using event date + effective actualStartTs
        if (effectiveActualStartTs) {
          const recalcDelay = calculateDelayMinutes(startTime, new Date(effectiveActualStartTs), room.date);
          updates[`rooms/${roomId}/items/${existingId}/delayMinutes`] = recalcDelay;
          if (room.activeItemId === existingId) {
            updates[`rooms/${roomId}/currentDelayMinutes`] = recalcDelay;
          }
        }

        // Allow editing Actual End Time STRICTLY for completed items
        if (existingItem.cueState === 'completed' && actualEndHHMM) {
          const newEndTs = buildActualEndTimestamp(actualEndHHMM, effectiveActualStartTs);
          updates[`rooms/${roomId}/items/${existingId}/actualEndTime`] = `${actualEndHHMM}:00`;
          if (newEndTs) {
            updates[`rooms/${roomId}/items/${existingId}/actualEndTs`] = newEndTs;
          }
        }

        // Auto-cascade subsequent items' startTime (stops at Fixed Time / hardTime)
        let cascadedCount = 0;
        if (shouldCascade && idx >= 0 && idx < items.length - 1) {
          let cursor = addMinutesToHHMM(startTime, duration);
          for (let i = idx + 1; i < items.length; i++) {
            const nextIt = items[i];
            if (nextIt.hardTime) break;
            if (!cursor) break;
            updates[`rooms/${roomId}/items/${nextIt.id}/startTime`] = cursor;
            if (nextIt.actualStartTs) {
              const nextDelay = calculateDelayMinutes(cursor, new Date(nextIt.actualStartTs), room.date);
              updates[`rooms/${roomId}/items/${nextIt.id}/delayMinutes`] = nextDelay;
              if (room.activeItemId === nextIt.id) {
                updates[`rooms/${roomId}/currentDelayMinutes`] = nextDelay;
              }
            }
            cursor = addMinutesToHHMM(cursor, nextIt.duration);
            cascadedCount++;
          }
        }

        await update(ref(db), updates);
        closeModal('modal-item');
        showToast(
          cascadedCount > 0
            ? `Item rundown diperbarui (${cascadedCount} sesi di bawahnya ikut disesuaikan).`
            : 'Item rundown diperbarui.',
          'success'
        );
      } else {
        const items = getSortedItems(room);
        const nextOrder = items.length;
        const newRef = push(ref(db, `rooms/${roomId}/items`));
        await set(newRef, {
          id: newRef.key,
          order: nextOrder,
          startTime,
          duration,
          title,
          pic,
          notes,
          hardTime,
          cueState: 'pending'
        });
        closeModal('modal-item');
        showToast(`Sesi "${title}" ditambahkan.`, 'success');
      }
    } catch (err) {
      handleWriteError(err, 'Gagal menyimpan item rundown.');
    }
  };

  // Check gap for non-Hard-Time sessions before saving
  const gap = checkItemGap(room, existingId || null, startTime, hardTime);
  if (gap.hasGap) {
    openConfirm({
      title: 'Terdapat Gap / Selisih Waktu',
      message: `Jam mulai sesi ini (${startTime}) berbeda dengan jam selesai sesi sebelumnya "${gap.prevTitle}" (${gap.prevEnd}), sehingga akan ada gap waktu. Tetap simpan perubahan?`,
      okText: 'Ya, Simpan',
      cancelText: 'Batal',
      danger: false,
      onConfirm: saveItemChanges
    });
    return;
  }

  await saveItemChanges();
});

// Top-level Admin Buttons
document.getElementById('btn-add-room').addEventListener('click', () => openRoomModal(null));
document.getElementById('btn-empty-add-room').addEventListener('click', () => openRoomModal(null));
document.getElementById('btn-room-edit').addEventListener('click', () => openRoomModal(state.selectedRoomId));
document.getElementById('btn-room-reset').addEventListener('click', () => confirmResetRoom(state.selectedRoomId));
document.getElementById('btn-room-delete').addEventListener('click', () => confirmDeleteRoom(state.selectedRoomId));
document.getElementById('btn-add-item').addEventListener('click', () => openItemModal(null));
document.getElementById('btn-export-history-csv').addEventListener('click', () => {
  if (state.historyDetailRoomId) exportHistoryCSV(state.historyDetailRoomId);
});

document.getElementById('btn-scroll-active').addEventListener('click', () => {
  const activeRow = document.getElementById('active-cue-row');
  if (activeRow) {
    activeRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } else {
    showToast('Belum ada sesi aktif di ruangan ini.', 'info');
  }
});

// Confirm Modal Buttons
document.getElementById('btn-confirm-cancel').addEventListener('click', () => {
  state.confirmCallback = null;
  closeModal('modal-confirm');
});
document.getElementById('btn-confirm-ok').addEventListener('click', async () => {
  const cb = state.confirmCallback;
  state.confirmCallback = null;
  closeModal('modal-confirm');
  if (typeof cb === 'function') await cb();
});

// Generic Modal Close buttons, Mini Calendar & Major Filter outside click & delegated dynamic actions
document.addEventListener('click', (e) => {
  // Close mini calendar popup directly without rebuilding focused inputs
  if (state.jadwalCalendarOpen && !e.target.closest('#jadwal-mini-calendar') && !e.target.closest('#btn-jadwal-calendar')) {
    state.jadwalCalendarOpen = false;
    const calEl = document.getElementById('jadwal-mini-calendar');
    if (calEl) calEl.remove();
  }

  // Close multi-select Jurusan filter dropdown when clicking outside
  if (state.picMajorDropdownOpen && !e.target.closest('#pic-major-filter-wrap')) {
    state.picMajorDropdownOpen = false;
    renderPicMajorFilterUI();
  }

  const closeBtn = e.target.closest('[data-close-modal]');
  if (closeBtn) {
    const modalId = closeBtn.dataset.closeModal;
    closeModal(modalId);
    if (modalId === 'modal-login') resetLoginFormFields();
    if (modalId === 'modal-pic-form') state.picEditDraft = null;
    if (modalId === 'modal-pic-bulk') closePicBulkModal();
    return;
  }

  if (e.target.classList.contains('modal-backdrop')) {
    if (e.target.id === 'modal-add-account') {
      closeAddAccountModal();
      return;
    }
    if (e.target.id === 'modal-pic-crop') {
      closePicCropModal();
      return;
    }
    if (e.target.id === 'modal-pic-bulk') {
      closePicBulkModal();
      return;
    }
    e.target.classList.add('d-none');
    if (e.target.id === 'modal-login') resetLoginFormFields();
    if (e.target.id === 'modal-pic-form') state.picEditDraft = null;
    return;
  }

  // Delegated dynamic actions
  const actionEl = e.target.closest('[data-action]');
  if (!actionEl) return;

  const action = actionEl.dataset.action;
  const roomId = actionEl.dataset.roomId || state.selectedRoomId;
  const itemId = actionEl.dataset.itemId;
  const picId = actionEl.dataset.picId || state.selectedPicId;

  switch (action) {
    // ---- Mode Master: Account Management ----
    case 'open-account-detail':
      if (isMasterUser() && actionEl.dataset.uid) navigateTo('account-detail', actionEl.dataset.uid);
      break;
    case 'open-account-logs':
      if (isMasterUser()) navigateTo('account-logs');
      break;
    case 'back-to-accounts':
      if (isMasterUser()) navigateTo('accounts');
      break;
    case 'open-add-account':
      if (isMasterUser()) openAddAccountModal();
      break;
    case 'close-add-account':
      closeAddAccountModal();
      break;
    case 'add-account-preset':
      if (isMasterUser()) applyAddAccountPreset(actionEl.dataset.preset);
      break;
    case 'toggle-account-perm':
      if (isMasterUser()) toggleAccountPermissionSwitch(actionEl.dataset.uid, actionEl.dataset.permKey);
      break;
    case 'toggle-account-status':
      if (isMasterUser()) confirmToggleAccountStatus(actionEl.dataset.uid, actionEl.dataset.nextStatus);
      break;
    case 'sync-legacy-accounts':
      if (isMasterUser()) syncLegacyAccountsToDb();
      break;
    case 'account-logs-filter':
      if (isMasterUser()) {
        state.accountLogsFilter = actionEl.dataset.filter || 'all';
        renderAccountLogsView();
      }
      break;
    case 'workspace-open-monitor':
      navigateTo('monitor');
      break;
    case 'workspace-open-jadwal':
      navigateTo('jadwal');
      break;
    case 'workspace-open-pic-data':
    case 'nav-pic-data':
      navigateTo('pic-data');
      break;
    case 'bottom-nav-monitor':
      navigateTo('monitor');
      break;
    case 'bottom-nav-jadwal':
      navigateTo('jadwal');
      break;
    case 'open-coming-soon':
      openComingSoonModal(actionEl.dataset.feature || 'absensi');
      break;
    // ---- Modul PIC & Jadwal PIC ----
    case 'cal-toggle': {
      state.jadwalCalendarOpen = !state.jadwalCalendarOpen;
      if (state.jadwalCalendarOpen) {
        const meta = getDayMetaFromISO(state.jadwalDate);
        state.jadwalCalYear = meta.year;
        state.jadwalCalMonth = meta.month;
      }
      renderJadwalPicView(true);
      break;
    }
    case 'cal-prev-month': {
      state.jadwalCalMonth -= 1;
      if (state.jadwalCalMonth < 0) {
        state.jadwalCalMonth = 11;
        state.jadwalCalYear -= 1;
      }
      renderJadwalPicView(true);
      break;
    }
    case 'cal-next-month': {
      state.jadwalCalMonth += 1;
      if (state.jadwalCalMonth > 11) {
        state.jadwalCalMonth = 0;
        state.jadwalCalYear += 1;
      }
      renderJadwalPicView(true);
      break;
    }
    case 'cal-today': {
      const todayStr = todayISO();
      const meta = getDayMetaFromISO(todayStr);
      state.jadwalDate = todayStr;
      state.jadwalCalYear = meta.year;
      state.jadwalCalMonth = meta.month;
      state.jadwalCalendarOpen = false;
      renderJadwalPicView(true);
      break;
    }
    case 'cal-close': {
      state.jadwalCalendarOpen = false;
      renderJadwalPicView(true);
      break;
    }
    case 'cal-pick-date': {
      const picked = actionEl.dataset.date;
      if (picked) {
        state.jadwalDate = picked;
        state.jadwalCalendarOpen = false;
        renderJadwalPicView(true);
      }
      break;
    }
    case 'jadwal-search': {
      const startInput = document.getElementById('jadwal-input-start');
      const endInput = document.getElementById('jadwal-input-end');
      if (startInput && startInput.value) state.jadwalStartTime = startInput.value;
      if (endInput && endInput.value) state.jadwalEndTime = endInput.value;
      state.jadwalCalendarOpen = false;
      state.jadwalSearched = true;
      state.jadwalStatusFilter = 'all';
      renderJadwalPicView(true);
      break;
    }
    case 'jadwal-filter': {
      state.jadwalStatusFilter = actionEl.dataset.status || 'all';
      renderJadwalPicView(true);
      break;
    }
    case 'pic-major-toggle': {
      state.picMajorDropdownOpen = !state.picMajorDropdownOpen;
      renderPicMajorFilterUI();
      break;
    }
    case 'pic-major-item': {
      const code = actionEl.dataset.major;
      if (!code) break;
      const idx = state.picMajorFilter.indexOf(code);
      if (idx >= 0) {
        state.picMajorFilter.splice(idx, 1);
      } else {
        state.picMajorFilter.push(code);
      }
      renderPicDataView();
      break;
    }
    case 'pic-major-clear': {
      state.picMajorFilter = [];
      renderPicDataView();
      break;
    }
    case 'open-pic-bulk-import':
      openPicBulkModal();
      break;
    case 'pic-bulk-close':
      closePicBulkModal();
      break;
    case 'pic-bulk-remove-row': {
      const bIdx = Number(actionEl.dataset.bulkIdx);
      if (!Number.isNaN(bIdx) && Array.isArray(state.picBulkRows)) {
        state.picBulkRows.splice(bIdx, 1);
        renderPicBulkModal();
      }
      break;
    }
    case 'pic-bulk-save':
      savePicBulkImport();
      break;
    case 'open-add-pic':
      openPicFormModal(null);
      break;
    case 'open-edit-pic':
      openPicFormModal(picId);
      break;
    case 'open-pic-detail':
      if (picId) navigateTo('pic-detail', picId);
      break;
    case 'delete-pic':
      if (picId) confirmDeletePic(picId);
      break;
    case 'pic-trigger-photo': {
      if (!state.picEditDraft) break;
      syncPicDraftFromDom();
      openPicPhotoPickerModal();
      break;
    }
    case 'pic-photo-browse': {
      const photoInput = document.getElementById('pic-form-photo-input');
      if (photoInput) photoInput.click();
      break;
    }
    case 'pic-photo-paste-clipboard':
      pastePicPhotoFromClipboard();
      break;
    case 'pic-remove-photo': {
      if (!state.picEditDraft) break;
      syncPicDraftFromDom();
      state.picEditDraft.photoDataUrl = '';
      renderPicFormModal();
      break;
    }
    case 'pic-crop-rotate':
      rotatePicCrop90();
      break;
    case 'pic-crop-reset':
      resetPicCropTransform();
      break;
    case 'pic-crop-zoom-in':
      if (state.picCropSession) setPicCropZoom(state.picCropSession.zoom + 0.25, 0, 0);
      break;
    case 'pic-crop-zoom-out':
      if (state.picCropSession) setPicCropZoom(state.picCropSession.zoom - 0.25, 0, 0);
      break;
    case 'pic-crop-apply':
      applyPicCrop();
      break;
    case 'pic-crop-cancel':
      closePicCropModal();
      break;
    case 'pic-add-slot': {
      if (!state.picEditDraft) break;
      syncPicDraftFromDom();
      const dayKey = actionEl.dataset.day;
      if (dayKey && state.picEditDraft.schedule[dayKey]) {
        const existing = state.picEditDraft.schedule[dayKey];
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
        renderPicFormModal();
      }
      break;
    }
    case 'pic-remove-slot': {
      if (!state.picEditDraft) break;
      syncPicDraftFromDom();
      const dayKey = actionEl.dataset.day;
      const idx = Number(actionEl.dataset.idx);
      if (dayKey && state.picEditDraft.schedule[dayKey] && !Number.isNaN(idx)) {
        state.picEditDraft.schedule[dayKey].splice(idx, 1);
        renderPicFormModal();
      }
      break;
    }
    case 'pic-save-form':
      savePicForm();
      break;
    // ---- Modul Rundown Monitor ----
    case 'open-room':
      navigateTo('room', roomId);
      break;
    case 'next-cue':
      triggerNextCue(roomId);
      break;
    case 'toggle-auto-start':
      toggleAutoStart(roomId);
      break;
    case 'prev-cue':
      triggerPrevCue(roomId);
      break;
    case 'jump-cue':
      jumpToCue(roomId, itemId);
      break;
    case 'finish-room':
      confirmFinishRoom(roomId);
      break;
    case 'delete-room':
      confirmDeleteRoom(roomId);
      break;
    case 'edit-item':
      openItemModal(itemId, false);
      break;
    case 'edit-actual-end':
      openItemModal(itemId, true);
      break;
    case 'delete-item':
      confirmDeleteItem(roomId, itemId);
      break;
    case 'move-item-up':
      moveItem(roomId, itemId, -1);
      break;
    case 'move-item-down':
      moveItem(roomId, itemId, 1);
      break;
    case 'remove-draft-row': {
      const dIdx = Number(actionEl.dataset.draftIdx);
      if (!Number.isNaN(dIdx)) {
        state.draftItems.splice(dIdx, 1);
        if (dIdx > 0 && dIdx < state.draftItems.length) {
          cascadeDraftFrom(dIdx - 1);
        }
        renderDraftRundownRows();
      }
      break;
    }
    case 'remove-import-row': {
      const iIdx = Number(actionEl.dataset.importIdx);
      if (!Number.isNaN(iIdx)) {
        state.importItems.splice(iIdx, 1);
        renderImportPreviewRows();
      }
      break;
    }
    case 'history-load-more':
      loadMoreHistory();
      break;
    case 'open-history-detail':
      if (!state.isAdmin) {
        promptUnauthorizedRedirect();
        break;
      }
      if (!hasPermission('historyRead')) {
        showToast('Akun Anda tidak memiliki izin untuk melihat detail History.', 'error');
        break;
      }
      renderHistoryDetailModal(roomId);
      openModal('modal-history-detail');
      break;
    case 'restore-room':
      restoreHistoryRoom(roomId);
      break;
    case 'purge-history-room':
      confirmPurgeHistoryRoom(roomId);
      break;
  }
});

// Keyboard Shortcuts: ESC closes top-most modal, Shift + ArrowRight triggers NEXT CUE for Admin in Room View
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (state.jadwalCalendarOpen) {
      state.jadwalCalendarOpen = false;
      renderJadwalPicView();
      return;
    }
    if (state.picMajorDropdownOpen) {
      state.picMajorDropdownOpen = false;
      renderPicMajorFilterUI();
      return;
    }
    if (!document.getElementById('modal-confirm').classList.contains('d-none')) {
      state.confirmCallback = null;
      closeModal('modal-confirm');
      return;
    }
    if (document.getElementById('modal-add-account')) {
      closeAddAccountModal();
      return;
    }
    if (!document.getElementById('modal-pic-crop').classList.contains('d-none')) {
      closePicCropModal();
      return;
    }
    if (!document.getElementById('modal-pic-bulk').classList.contains('d-none')) {
      closePicBulkModal();
      return;
    }
    if (!document.getElementById('modal-import').classList.contains('d-none')) {
      closeModal('modal-import');
      return;
    }
    if (!document.getElementById('modal-pic-form').classList.contains('d-none')) {
      state.picEditDraft = null;
      closeModal('modal-pic-form');
      return;
    }
    if (!document.getElementById('modal-login').classList.contains('d-none')) {
      closeModal('modal-login');
      resetLoginFormFields();
      return;
    }
    ['modal-room', 'modal-item', 'modal-history-detail', 'modal-coming-soon'].forEach(closeModal);
    return;
  }
  const isInputFocused = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
  const anyModalOpen = Boolean(document.getElementById('modal-add-account')) ||
    ['modal-login', 'modal-room', 'modal-item', 'modal-history-detail', 'modal-import', 'modal-coming-soon', 'modal-pic-form', 'modal-pic-crop', 'modal-pic-bulk', 'modal-confirm']
      .some(id => !document.getElementById(id).classList.contains('d-none'));

  if (e.shiftKey && e.key === 'ArrowRight' && !isInputFocused && !anyModalOpen && hasPermission('roomsWrite') && state.view === 'room' && state.selectedRoomId) {
    e.preventDefault();
    triggerNextCue(state.selectedRoomId);
  }
});


// Start live 1-second timer engine & Smart Rundown Importer listeners
initImportModalListeners();
startLiveTimerEngine();

// ==================== 13. PWA SERVICE WORKER REGISTRATION ====================
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch((err) => {
      console.warn('Service Worker registration skipped:', err);
    });
  });
}

export {
  isMobileOrStandalone,
  navigateTo,
  renderAll,
  scheduleRender,
  unmountProtectedView
};
