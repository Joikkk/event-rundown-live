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
  sendPasswordResetEmail,
  set,
  signInWithEmailAndPassword,
  signOut,
  update
} from './firebase.js';
import {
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
} from './monitor.js';
import {
  canAccessEdufair,
  canAccessRecruitment,
  canAccessSelfPortal,
  canManageRecruitment,
  canViewRegulerRecap,
  canViewUangKasLedger,
  getActorLabel,
  getDefaultLegacyLabel,
  getDefaultPermissionsForRole,
  getFullPermissions,
  getLegacyFallbackPermissions,
  hasAnyPermission,
  hasPermission,
  isApplicantUser,
  isBphUser,
  isCaBphUser,
  isMasterUser,
  isMemberUser,
  logAccountActivity,
  normalizeGensList,
  normalizePermissions,
  resolveAccountRole,
  sanitizePublicLabel
} from './permissions.js';
import {
  addDraftRundownRow,
  cascadeDraftFrom,
  closeRoomForm,
  confirmDeleteRoom,
  openItemModal,
  openRoomModal,
  renderDraftRundownRows,
  renderRoomDetail,
  syncDraftCascadeDom,
  updateDraftRundownVisibility,
  updateItemGapWarningUI
} from './room-detail.js';
import {
  state
} from './state.js';
import {
  computeNextSuggestedSlot
} from './ui-kit.js';
import {
  addMinutesToHHMM,
  buildActualEndTimestamp,
  buildActualStartTimestamp,
  calculateDelayMinutes,
  checkItemGap,
  clampText,
  closeConfirmModal,
  closeModal,
  cvIcon,
  escapeHtml,
  filterRoomsForCurrentUser,
  getActiveRoomList,
  getHistoryRoomList,
  getInitials,
  getSafePhotoDataUrl,
  getSortedItems,
  handleWriteError,
  hideGlobalAlert,
  isPicAssignedToRoom,
  isValidHHMM,
  openConfirm,
  openModal,
  requirePermission,
  sanitizeDurationMinutes,
  serverNow,
  showGlobalAlert,
  showToast,
  todayISO,
  unsubscribeKey
} from './utils.js';

const STATIC_MODAL_IDS = [
  'modal-login',
  'modal-item',
  'modal-history-detail',
  'modal-import',
  'modal-pic-form',
  'modal-pic-crop',
  'modal-pic-bulk',
  'modal-decline-attendance',
  'modal-edit-event-assign',
  'modal-rename-event-group',
  'modal-change-password',
  'modal-pic-schedule-override',
  'modal-edit-fee-late',
  'modal-confirm'
];

const MOD_LOADERS = {
  accounts: () => import('./accounts.js'),
  ai: () => import('./ai.js'),
  applicantPortal: () => import('./applicant-portal.js'),
  attendance: () => import('./attendance.js'),
  cropper: () => import('./cropper.js'),
  edufair: () => import('./edufair.js'),
  formBuilder: () => import('./form-builder.js'),
  history: () => import('./history.js'),
  loginPage: () => import('./login-page.js'),
  memberPortal: () => import('./member-portal.js'),
  pic: () => import('./pic.js'),
  picImport: () => import('./pic-import.js'),
  picOverride: () => import('./pic-override.js'),
  recruitment: () => import('./recruitment.js')
};
const modCache = Object.create(null);
const modPromises = Object.create(null);

function loadMod(key) {
  if (modCache[key]) return Promise.resolve(modCache[key]);
  if (!modPromises[key]) {
    modPromises[key] = MOD_LOADERS[key]()
      .then((mod) => {
        modCache[key] = mod;
        return mod;
      })
      .catch((err) => {
        delete modPromises[key];
        throw err;
      });
  }
  return modPromises[key];
}

function callIfLoaded(key, fnName, ...args) {
  const mod = modCache[key];
  if (mod && typeof mod[fnName] === 'function') {
    return mod[fnName](...args);
  }
  return undefined;
}

function extractClipboardImageFile(clipData, prefix) {
  const items = clipData?.items;
  if (items) {
    for (const item of items) {
      if (item.type && item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (blob) {
          const ext = item.type.split('/')[1] || 'png';
          return new File([blob], `${prefix}.${ext}`, { type: item.type });
        }
      }
    }
  }
  const files = clipData?.files;
  if (files && files.length > 0 && files[0].type && files[0].type.startsWith('image/')) {
    return files[0];
  }
  return null;
}

// ==================== 5. FIREBASE REALTIME LISTENERS ====================
// Connection Status
onValue(ref(db, '.info/connected'), (snap) => {
  state.connected = snap.val() === true;
  const iconWrap = document.getElementById('sync-icon-wrap');
  const dot = document.getElementById('sync-dot');
  const txt = document.getElementById('sync-text');
  if (state.connected) {
    if (iconWrap) {
      iconWrap.className = 'inline-flex items-center';
      iconWrap.style.color = 'var(--cv-success-fg)';
      iconWrap.innerHTML = cvIcon('wifi', 14);
    }
    if (dot) dot.className = 'hidden w-2 h-2 rounded-full bg-emerald-400 animate-live-dot';
    if (txt) {
      txt.textContent = 'LIVE SYNC';
      txt.className = 'sr-only sm:not-sr-only tracking-wide uppercase text-[11px] font-bold';
      txt.style.color = 'var(--cv-success-fg)';
    }
  } else {
    if (iconWrap) {
      iconWrap.className = 'inline-flex items-center';
      iconWrap.style.color = 'var(--cv-danger-fg)';
      iconWrap.innerHTML = cvIcon('wifiOff', 14);
    }
    if (dot) dot.className = 'hidden w-2 h-2 rounded-full bg-orange-400';
    if (txt) {
      txt.textContent = 'OFFLINE';
      txt.className = 'sr-only sm:not-sr-only tracking-wide uppercase text-[11px] font-bold';
      txt.style.color = 'var(--cv-danger-fg)';
    }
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

// Rooms Live Subscription (Authenticated Registered Accounts Only)
function ensureRoomsSubscribed() {
  if (state.roomsUnsub) return;
  state.roomsUnsub = onValue(
    ref(db, 'rooms'),
    (snapshot) => {
      state.rooms = snapshot.val() || {};
      state.loaded = true;
      hideGlobalAlert();
      scheduleAutoStartCheck();
      callIfLoaded('attendance', 'checkAndPerformAutoCheckIn');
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
}

function unsubscribeRooms() {
  unsubscribeKey('roomsUnsub');
  state.rooms = {};
}


function showLoginPane() {
  const loginPane = document.getElementById('login-form-pane');
  const forgotPane = document.getElementById('forgot-password-pane');
  const forgotErr = document.getElementById('forgot-error');
  const forgotOk = document.getElementById('forgot-success');
  if (forgotPane) forgotPane.classList.add('d-none');
  if (loginPane) loginPane.classList.remove('d-none');
  if (forgotErr) {
    forgotErr.textContent = '';
    forgotErr.classList.add('d-none');
  }
  if (forgotOk) {
    forgotOk.textContent = '';
    forgotOk.classList.add('d-none');
  }
}

function showForgotPasswordPane() {
  const loginPane = document.getElementById('login-form-pane');
  const forgotPane = document.getElementById('forgot-password-pane');
  const loginEmail = document.getElementById('login-email')?.value?.trim() || '';
  const forgotEmail = document.getElementById('forgot-email');
  const forgotErr = document.getElementById('forgot-error');
  const forgotOk = document.getElementById('forgot-success');
  if (loginPane) loginPane.classList.add('d-none');
  if (forgotPane) forgotPane.classList.remove('d-none');
  if (forgotErr) {
    forgotErr.textContent = '';
    forgotErr.classList.add('d-none');
  }
  if (forgotOk) {
    forgotOk.textContent = '';
    forgotOk.classList.add('d-none');
  }
  if (forgotEmail) {
    forgotEmail.value = loginEmail;
    setTimeout(() => forgotEmail.focus(), 40);
  }
}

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
    emailEl.removeAttribute('readonly');
    emailEl.defaultValue = '';
    emailEl.value = '';
  }
  if (passEl) {
    passEl.type = 'password';
    passEl.removeAttribute('readonly');
    passEl.defaultValue = '';
    passEl.value = '';
  }
  const forgotForm = document.getElementById('form-forgot-password');
  if (forgotForm) forgotForm.reset();
  showLoginPane();
  const eyeOff = document.getElementById('icon-login-eye-off');
  const eyeOn = document.getElementById('icon-login-eye-on');
  if (eyeOff) eyeOff.classList.remove('d-none');
  if (eyeOn) eyeOn.classList.add('d-none');
}

function openLoginModal() {
  resetLoginFormFields();
  openModal('modal-login');
}

// Physically wipe all protected DOM containers when unauthorized or logged out
function purgeProtectedDOM() {
  ['view-workspace', 'view-history', 'view-jadwal', 'view-pic-data', 'view-pic-detail', 'view-absensi', 'view-uang-kas', 'view-bs-edufair', 'view-reguler', 'view-accounts', 'view-member-portal', 'view-apply', 'view-recruitment'].forEach((id) => {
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
  const menuSheetRoot = document.getElementById('mobile-menu-sheet-root');
  if (menuSheetRoot) {
    menuSheetRoot.innerHTML = '';
  }
  const addAccountRoot = document.getElementById('modal-add-account-root');
  if (addAccountRoot) addAccountRoot.innerHTML = '';
  const bulkAccountRoot = document.getElementById('modal-bulk-accounts-root');
  if (bulkAccountRoot) bulkAccountRoot.innerHTML = '';
  callIfLoaded('recruitment', 'closeRecruitmentModal');
  const recModalRoot = document.getElementById('rec-modal-root');
  if (recModalRoot) recModalRoot.innerHTML = '';
  const fbModalRoot = document.getElementById('fb-editor-modal-root');
  if (fbModalRoot) fbModalRoot.innerHTML = '';
  const applyModalRoot = document.getElementById('apply-modal-root');
  if (applyModalRoot) applyModalRoot.innerHTML = '';
  document.getElementById('cv-preview-modal-root')?.remove();
  document.body.classList.remove('cv-print-active');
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
  document.getElementById('jadwal-mini-calendar')?.remove();
  state.jadwalGenFilter = 'Gen 14';
  state.picOverrideDraft = null;
  state.editingFeeLateTarget = null;
  state.memberProfileEditMode = false;
  state.memberProfileDraft = null;

  callIfLoaded('accounts', 'unsubscribeMasterAccountLogs');
  unsubscribeKey('accountLogsUnsub');
  STATIC_MODAL_IDS.filter((id) => id !== 'modal-login').forEach(closeModal);
  document.body.classList.remove('pb-24');
  const toastContainer = document.getElementById('toast-container');
  if (toastContainer) {
    toastContainer.classList.remove('bottom-24');
    toastContainer.classList.add('bottom-5');
  }
}

// ==================== 5B. ROLE-AWARE INACTIVITY AUTO-LOGOUT (6 JAM ADMIN/BPH/CA-BPH, 3 HARI MEMBER) ====================
const ADMIN_IDLE_TIMEOUT_MS = 6 * 60 * 60 * 1000;   // 6 jam untuk Master / Admin / BPH / Ca-BPH
const MEMBER_IDLE_TIMEOUT_MS = 72 * 60 * 60 * 1000; // 3 hari (72 jam) khusus Member (PIC)
const ADMIN_IDLE_WARN_BEFORE_MS = 5 * 60 * 1000;    // Peringatan 5 menit sebelum logout
const ADMIN_ACTIVITY_KEY = 'rundown_admin_last_activity_ts';
const ADMIN_ACTIVITY_THROTTLE_MS = 15 * 1000;

function getIdleTimeoutForRole(role) {
  return String(role || '').trim().toLowerCase() === 'member'
    ? MEMBER_IDLE_TIMEOUT_MS
    : ADMIN_IDLE_TIMEOUT_MS;
}

function getIdleTimeoutLabelForRole(role) {
  return String(role || '').trim().toLowerCase() === 'member'
    ? '3 hari'
    : '6 jam';
}

function getCurrentIdleTimeoutMs() {
  return getIdleTimeoutForRole(state.accountRole);
}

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
  if (!force && !state.isAdmin && !state.isMember) return;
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
  unsubscribeKey('accountSelfUnsub');
  unsubscribeKey('permissionsSelfUnsub');
}

function unsubscribeMemberPortalFallback() {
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

function resetSessionState({
  accountStatus = 'guest',
  authResolved = null,
  clearActivity = true,
  stopIdle = true
} = {}) {
  if (stopIdle) stopAdminIdleMonitor();
  if (clearActivity) clearAdminActivity();
  unsubscribeSelfAccountWatchers();
  callIfLoaded('accounts', 'unsubscribeMasterAccounts');
  callIfLoaded('accounts', 'unsubscribeMasterAccountLogs');
  callIfLoaded('history', 'unsubscribeAdminHistory');
  callIfLoaded('pic', 'unsubscribeAdminPics');
  callIfLoaded('attendance', 'unsubscribeAttendanceData');
  callIfLoaded('edufair', 'resetEdufairState');
  callIfLoaded('memberPortal', 'unsubscribeMemberPicData');
  callIfLoaded('applicantPortal', 'unsubscribeApplicantData');
  callIfLoaded('recruitment', 'unsubscribeRecruitmentData');
  unsubscribeRooms();
  [
    'historyUnsub',
    'picsUnsub',
    'picSchedulesUnsub',
    'eventGroupsUnsub',
    'allPicAttendanceUnsub',
    'edufairsUnsub',
    'edufairPicProfilesUnsub',
    'managedAccountsUnsub',
    'managedPermissionsUnsub',
    'accountLogsUnsub'
  ].forEach(unsubscribeKey);
  unsubscribeMemberPortalFallback();

  state.user = null;
  state.isAdmin = false;
  state.isMaster = false;
  state.isMember = false;
  state.isApplicant = false;
  state.applicantPeriodId = null;
  state.applicantData = null;
  state.applicantConfig = null;
  state.applicantSections = null;
  state.applicantForms = {};
  state.applicantPhoto = '';
  state.applicantActiveSectionId = null;
  state.accountRole = 'guest';
  state.accountStatus = accountStatus;
  state.accountLabel = '';
  state.accountGens = [];
  callIfLoaded('attendance', 'unsubscribeUangKasData');
  callIfLoaded('pic', 'unsubscribeRegulerData');
  state.linkedPicId = null;
  state.ownPhotoDataUrl = '';
  state.permissions = {};
  state.geminiApiKey = '';
  if (authResolved !== null) {
    state.authResolved = authResolved;
  }
  scheduleAutoStartCheck();
  purgeProtectedDOM();
  resetLoginFormFields();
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

  resetSessionState({ accountStatus: 'deactive', clearActivity: true, stopIdle: true });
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
  if (!state.isAdmin && !state.isMember) return false;
  const lastTs = getStoredAdminActivity();
  if (!lastTs) {
    recordAdminActivity(true);
    return false;
  }
  const timeoutMs = getCurrentIdleTimeoutMs();
  const timeoutLabel = getIdleTimeoutLabelForRole(state.accountRole);
  const idleMs = Date.now() - lastTs;
  if (idleMs >= timeoutMs) {
    await logAccountActivity({
      action: 'logout',
      category: 'auth',
      detail: `Auto-logout karena tidak ada aktivitas selama ${timeoutLabel}`
    });
    resetSessionState({ accountStatus: 'guest', clearActivity: true, stopIdle: true });
    try {
      await signOut(auth);
    } catch (err) {
      console.error('Auto-logout error:', err);
    }
    showToast(`Sesi akun otomatis logout karena tidak aktif selama ${timeoutLabel}.`, 'warning');
    return true;
  }
  if (!adminIdleWarningShown && timeoutMs - idleMs <= ADMIN_IDLE_WARN_BEFORE_MS) {
    adminIdleWarningShown = true;
    showToast('Sesi akun akan otomatis logout dalam 5 menit jika tidak ada aktivitas.', 'warning');
  }
  return false;
}

function startAdminIdleMonitor() {
  stopAdminIdleMonitor();
  adminIdleIntervalId = setInterval(() => {
    checkAdminInactivity();
    callIfLoaded('attendance', 'checkAndPerformAutoCheckIn');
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
    callIfLoaded('attendance', 'checkAndPerformAutoCheckIn');
  }
});
window.addEventListener('focus', () => {
  checkAdminInactivity();
  callIfLoaded('attendance', 'checkAndPerformAutoCheckIn');
});

let authEventSeq = 0;

function syncPermissionScopedSubscriptions() {
  if (!state.isAdmin) {
    callIfLoaded('history', 'unsubscribeAdminHistory');
    callIfLoaded('pic', 'unsubscribeAdminPics');
    callIfLoaded('attendance', 'unsubscribeAttendanceData');
    unsubscribeKey('historyUnsub');
    unsubscribeKey('picsUnsub');
    unsubscribeKey('picSchedulesUnsub');
    unsubscribeKey('eventGroupsUnsub');
    unsubscribeKey('allPicAttendanceUnsub');
    state.geminiApiKey = '';
    return;
  }
  const uid = state.user?.uid;
  if (hasPermission('adminSecretsRead')) {
    if (!state.geminiApiKey) {
      loadMod('ai').then((m) => {
        if (state.isAdmin && state.user?.uid === uid && hasPermission('adminSecretsRead')) {
          m.loadAdminGeminiApiKey();
        }
      });
    }
  } else {
    state.geminiApiKey = '';
  }
  if (hasAnyPermission(['picsRead', 'picSchedulesRead', 'picAttendanceRead', 'roomsWrite'])) {
    loadMod('pic').then((m) => {
      if (state.isAdmin && state.user?.uid === uid && hasAnyPermission(['picsRead', 'picSchedulesRead', 'picAttendanceRead', 'roomsWrite'])) {
        m.subscribeAdminPics();
      }
    });
  } else {
    callIfLoaded('pic', 'unsubscribeAdminPics');
  }
  if (hasAnyPermission(['picAttendanceRead', 'roomsWrite'])) {
    loadMod('attendance').then((m) => {
      if (state.isAdmin && state.user?.uid === uid && hasAnyPermission(['picAttendanceRead', 'roomsWrite'])) {
        m.ensureAttendanceSubscribed();
      }
    });
  } else {
    callIfLoaded('attendance', 'unsubscribeAttendanceData');
  }
  if (state.view === 'history' && hasPermission('historyRead')) {
    loadMod('history').then((m) => {
      if (state.isAdmin && state.user?.uid === uid && hasPermission('historyRead')) {
        m.ensureHistorySubscribed();
      }
    });
  } else if (!hasPermission('historyRead')) {
    callIfLoaded('history', 'unsubscribeAdminHistory');
  }
}

async function expireStartupSession(timeoutLabel) {
  resetSessionState({ accountStatus: 'guest', authResolved: true, clearActivity: true, stopIdle: true });
  guardAndResolveRoute({ silentRedirect: true });
  updateAuthUI();
  renderAll();
  try {
    await signOut(auth);
  } catch (err) {
    console.error('Expired session signOut error:', err);
  }
  showToast(`Sesi akun telah berakhir (tidak aktif > ${timeoutLabel}). Silakan login kembali.`, 'warning');
}

async function activateApplicantSession(user, registryVal, wasJustLoggedIn = false) {
  const periodId = String(registryVal?.periodId || '').trim();
  if (!periodId) return false;
  let appSnap = null;
  try {
    appSnap = await get(ref(db, `recruitment/periods/${periodId}/applicants/${user.uid}`));
  } catch (_) {}
  const appVal = appSnap ? appSnap.val() : null;

  if (!appVal || appVal.status === 'deleted') {
    resetSessionState({ accountStatus: 'guest', authResolved: true, clearActivity: true, stopIdle: true });
    state.loaded = true;
    guardAndResolveRoute({ silentRedirect: true });
    updateAuthUI();
    renderAll();
    try { await signOut(auth); } catch (_) {}
    const delMsg = appVal?.status === 'deleted'
      ? 'Pendaftaran kamu telah dihapus. Hubungi tim Camvis.'
      : 'Data pendaftaran tidak ditemukan atau periode telah dihapus. Hubungi tim Camvis.';
    loadMod('loginPage').then((m) => m.showLoginPageError(delMsg));
    showToast(delMsg, 'error');
    return true;
  }

  unsubscribeRooms();
  callIfLoaded('history', 'unsubscribeAdminHistory');
  callIfLoaded('pic', 'unsubscribeAdminPics');
  callIfLoaded('attendance', 'unsubscribeAttendanceData');
  callIfLoaded('recruitment', 'unsubscribeRecruitmentData');

  state.user = user;
  state.isMaster = false;
  state.isAdmin = false;
  state.isMember = false;
  state.isApplicant = true;
  state.applicantPeriodId = periodId;
  state.applicantData = appVal || null;
  state.accountRole = 'applicant';
  state.accountStatus = 'active';
  state.accountLabel = appVal?.fullName || user.email || 'Pendaftar';
  state.permissions = {};
  state.authResolved = true;
  state.loaded = true;

  loadMod('applicantPortal').then((m) => {
    if (state.isApplicant && state.user?.uid === user.uid) {
      m.subscribeApplicantData(periodId, user.uid);
    }
  });

  guardAndResolveRoute({ isPostLogin: wasJustLoggedIn, silentRedirect: true });
  if (wasJustLoggedIn) {
    closeModal('modal-login');
    resetLoginFormFields();
    showToast('Selamat datang di Panel Pendaftaran Camvis!', 'success');
  }
  updateAuthUI();
  renderAll();
  return true;
}

// Auth State Listener (Gatekeeper before protected rendering)
onAuthStateChanged(auth, async (user) => {
  if (state.applicantSignupInProgress) return;
  const seq = ++authEventSeq;
  const wasSignedIn = state.isAdmin || state.isMember || state.isApplicant;
  const wasJustLoggedIn = state.justLoggedIn;
  state.justLoggedIn = false;

  unsubscribeSelfAccountWatchers();
  callIfLoaded('accounts', 'unsubscribeMasterAccounts');
  callIfLoaded('memberPortal', 'unsubscribeMemberPicData');
  callIfLoaded('applicantPortal', 'unsubscribeApplicantData');
  callIfLoaded('recruitment', 'unsubscribeRecruitmentData');

  if (user) {
    const storedTs = getStoredAdminActivity();

    // ---- MODE MASTER (Full Unrestricted Control, 6-hour idle timeout) ----
    if (user.uid === MASTER_UID) {
      if (storedTs && Date.now() - storedTs >= ADMIN_IDLE_TIMEOUT_MS) {
        await expireStartupSession('6 jam');
        return;
      }
      state.user = user;
      state.isMaster = true;
      state.isAdmin = true;
      state.isMember = false;
      state.isApplicant = false;
      state.accountRole = 'master';
      state.accountStatus = 'active';
      state.accountLabel = 'Master';
      state.linkedPicId = null;
      state.permissions = getFullPermissions();
      state.authResolved = true;
      if (!storedTs) {
        recordAdminActivity(true);
      }
      ensureRoomsSubscribed();
      startAdminIdleMonitor();
      syncPermissionScopedSubscriptions();
      guardAndResolveRoute({ isPostLogin: wasJustLoggedIn });
      if (state.view === 'history') {
        loadMod('history').then((m) => {
          if (state.isAdmin && state.view === 'history' && state.user?.uid === user.uid) {
            m.ensureHistorySubscribed();
          }
        });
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

    // ---- REGULAR ADMIN / BPH / CA-BPH / MEMBER (PIC) ACCOUNT ----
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
      // Check Applicant Mode (recruitment/registry/{uid}) before signing out
      if (!accTimedOut) {
        try {
          const regSnap = await withTimeout(get(ref(db, `recruitment/registry/${user.uid}`)), 6000);
          if (seq !== authEventSeq) return;
          const regVal = regSnap.val();
          if (regVal && typeof regVal === 'object' && regVal.periodId) {
            await activateApplicantSession(user, regVal, wasJustLoggedIn);
            return;
          }
        } catch (_) {}
      }

      resetSessionState({ accountStatus: 'guest', authResolved: true, clearActivity: false, stopIdle: true });
      state.loaded = true;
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
      const unregMsg = 'Akun ini tidak terdaftar atau belum diaktifkan oleh Master.';
      if (wasJustLoggedIn) {
        loadMod('loginPage').then((m) => m.showLoginPageError(unregMsg));
      }
      showToast('Akun ini tidak terdaftar di sistem.', 'error');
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

      resetSessionState({ accountStatus: 'deactive', authResolved: true, clearActivity: true, stopIdle: true });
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
        loadMod('loginPage').then((m) => m.showLoginPageError(deactiveMsg));
        const errBox = document.getElementById('login-error');
        if (errBox) {
          errBox.textContent = deactiveMsg;
          errBox.classList.remove('d-none');
        }
      }
      showToast(deactiveMsg, 'error');
      return;
    }

    const resolvedRole = resolveAccountRole(accVal, user.uid);
    const roleTimeoutMs = getIdleTimeoutForRole(resolvedRole);
    if (storedTs && Date.now() - storedTs >= roleTimeoutMs) {
      await expireStartupSession(getIdleTimeoutLabelForRole(resolvedRole));
      return;
    }

    // ---- PORTAL KHUSUS MEMBER (PIC) & EX-BPH DEFAULT — 3 HARI IDLE TIMEOUT ----
    const hasCustomAdminPerms = Boolean(
      permVal && typeof permVal === 'object'
      && Object.entries(permVal).some(([k, v]) => k !== 'roomsRead' && v === true)
    );
    if (resolvedRole === 'Member' || (resolvedRole === 'Ex-BPH' && !hasCustomAdminPerms)) {
      callIfLoaded('history', 'unsubscribeAdminHistory');
      callIfLoaded('pic', 'unsubscribeAdminPics');
      callIfLoaded('attendance', 'unsubscribeAttendanceData');
      state.geminiApiKey = '';
      state.user = user;
      state.isMaster = false;
      state.isAdmin = false;
      state.isMember = true;
      state.accountRole = resolvedRole === 'Ex-BPH' ? 'ex-bph' : 'member';
      state.accountStatus = 'active';
      state.accountLabel = sanitizePublicLabel(accVal?.label, resolvedRole === 'Ex-BPH' ? 'Ex-BPH' : 'Member');
      state.accountGens = normalizeGensList(accVal?.gens);
      state.linkedPicId = String(accVal?.linkedPicId || '').trim() || null;
      state.permissions = {
        roomsRead: true,
        recruitmentRead: permVal?.recruitmentRead === true,
        recruitmentWrite: permVal?.recruitmentWrite === true
      };
      state.authResolved = true;

      if (!storedTs) {
        recordAdminActivity(true);
      }

      if (state.linkedPicId) {
        const linkedId = state.linkedPicId;
        loadMod('memberPortal').then((m) => {
          if (state.user?.uid === user.uid && state.linkedPicId === linkedId) {
            m.subscribeMemberPicData(linkedId);
          }
        });
      }

      // Real-time listener on userAccounts/{uid}: force-logout if Deactive, or auto-attach linkedPicId live
      state.accountSelfUnsub = onValue(
        ref(db, `userAccounts/${user.uid}`),
        (snap) => {
          if (!state.user || state.user.uid !== user.uid) return;
          const liveAcc = snap.val();
          if (liveAcc && liveAcc.status === 'deactive') {
            forceLogoutDeactivatedAccount(user);
            return;
          }
          const liveRole = liveAcc ? resolveAccountRole(liveAcc, user.uid) : resolvedRole;
          if (liveAcc && liveRole !== 'Member' && liveRole !== 'Ex-BPH') {
            showToast('Role akun Anda diperbarui oleh Master. Memuat ulang sesi...', 'info');
            setTimeout(() => window.location.reload(), 600);
            return;
          }
          const nextGens = normalizeGensList(liveAcc?.gens);
          if (JSON.stringify(nextGens) !== JSON.stringify(state.accountGens || [])) {
            state.accountGens = nextGens;
            scheduleRender();
          }
          if (liveAcc && typeof liveAcc.label === 'string') {
            const nextLabel = sanitizePublicLabel(liveAcc.label, liveRole === 'Ex-BPH' ? 'Ex-BPH' : 'Member');
            if (nextLabel !== state.accountLabel) {
              state.accountLabel = nextLabel;
              updateAuthUI();
            }
          }
          const nextPicId = String(liveAcc?.linkedPicId || '').trim() || null;
          if (nextPicId !== state.linkedPicId) {
            state.linkedPicId = nextPicId;
            if (nextPicId) {
              loadMod('memberPortal').then((m) => {
                if (state.user?.uid === user.uid && state.linkedPicId === nextPicId) {
                  m.subscribeMemberPicData(nextPicId);
                }
              });
            } else {
              callIfLoaded('memberPortal', 'unsubscribeMemberPicData');
            }
            scheduleRender();
          }
        },
        () => {}
      );

      startAdminIdleMonitor();
      ensureRoomsSubscribed();
      guardAndResolveRoute({ isPostLogin: wasJustLoggedIn });
      scheduleAutoStartCheck();

      if (wasJustLoggedIn) {
        closeModal('modal-login');
        resetLoginFormFields();
        logAccountActivity({
          action: 'login',
          category: 'auth',
          detail: 'Login akun Member (PIC) berhasil'
        });
        showToast(`Selamat datang, ${state.accountLabel}! Portal Member aktif.`, 'success');
      }
      updateAuthUI();
      renderAll();
      return;
    }

    // ---- ADMIN / BPH / CA-BPH ACCOUNT (DYNAMIC RBAC, 6 JAM IDLE TIMEOUT) ----
    const isCaBphAccount = resolvedRole === 'Ca-BPH';
    const isBphAccount = resolvedRole === 'BPH';
    const isExBphAccount = resolvedRole === 'Ex-BPH';
    state.user = user;
    state.isMaster = false;
    state.isAdmin = true;
    state.isMember = false;
    state.accountRole = isExBphAccount ? 'ex-bph' : (isCaBphAccount ? 'ca-bph' : (isBphAccount ? 'bph' : 'admin'));
    state.accountStatus = 'active';
    state.accountLabel = sanitizePublicLabel(
      accVal?.label,
      isExBphAccount ? 'Ex-BPH' : (isCaBphAccount ? 'Ca-BPH' : (isBphAccount ? 'BPH' : getDefaultLegacyLabel(user.uid)))
    );
    state.accountGens = normalizeGensList(accVal?.gens);
    state.linkedPicId = String(accVal?.linkedPicId || '').trim() || null;
    state.permissions = permVal
      ? normalizePermissions(permVal, user.uid)
      : (isCaBphAccount ? getDefaultPermissionsForRole('Ca-BPH') : getLegacyFallbackPermissions(user.uid));
    state.authResolved = true;

    if (!storedTs) {
      recordAdminActivity(true);
    }

    // Both Ca-BPH and BPH also get access to personal self-portal (Profil Saya & Absensi Saya)
    if ((isCaBphAccount || isBphAccount) && state.linkedPicId) {
      const linkedId = state.linkedPicId;
      loadMod('memberPortal').then((m) => {
        if (state.user?.uid === user.uid && state.linkedPicId === linkedId) {
          m.subscribeMemberPicData(linkedId);
        }
      });
    } else if (state.linkedPicId) {
      syncOwnProfilePhoto(state.linkedPicId);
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
        const liveRole = liveAcc ? resolveAccountRole(liveAcc, user.uid) : resolvedRole;
        if (liveRole === 'Member') {
          showToast('Role akun Anda diubah menjadi Member oleh Master. Memuat ulang sesi...', 'info');
          setTimeout(() => window.location.reload(), 600);
          return;
        }
        const nextRoleKey = liveRole === 'Ca-BPH' ? 'ca-bph' : (liveRole === 'BPH' ? 'bph' : 'admin');
        const nextHasSelf = nextRoleKey === 'ca-bph' || nextRoleKey === 'bph';
        if (nextRoleKey !== state.accountRole) {
          state.accountRole = nextRoleKey;
          if (nextHasSelf && state.linkedPicId) {
            const linkedId = state.linkedPicId;
            loadMod('memberPortal').then((m) => {
              if (state.user?.uid === user.uid && state.linkedPicId === linkedId) {
                m.subscribeMemberPicData(linkedId);
              }
            });
          } else if (!nextHasSelf) {
            callIfLoaded('memberPortal', 'unsubscribeMemberPicData');
            if (state.linkedPicId) syncOwnProfilePhoto(state.linkedPicId);
          }
          updateAuthUI();
          scheduleRender();
        }
        const nextPicId = String(liveAcc?.linkedPicId || '').trim() || null;
        if (nextPicId !== state.linkedPicId) {
          state.linkedPicId = nextPicId;
          state.ownPhotoDataUrl = '';
          if (state.accountRole === 'ca-bph' || state.accountRole === 'bph') {
            if (nextPicId) {
              loadMod('memberPortal').then((m) => {
                if (state.user?.uid === user.uid && state.linkedPicId === nextPicId) {
                  m.subscribeMemberPicData(nextPicId);
                }
              });
            } else {
              callIfLoaded('memberPortal', 'unsubscribeMemberPicData');
            }
          } else if (nextPicId) {
            syncOwnProfilePhoto(nextPicId);
          }
          updateAuthUI();
          callIfLoaded('attendance', 'checkAndPerformAutoCheckIn');
          scheduleRender();
        }
        if (liveAcc && typeof liveAcc.label === 'string') {
          const fallbackLbl = nextRoleKey === 'ca-bph' ? 'Ca-BPH' : (nextRoleKey === 'bph' ? 'BPH' : getDefaultLegacyLabel(user.uid));
          const nextLabel = sanitizePublicLabel(liveAcc.label, fallbackLbl);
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
          : (state.accountRole === 'ca-bph' ? getDefaultPermissionsForRole('Ca-BPH') : getLegacyFallbackPermissions(user.uid));
        syncPermissionScopedSubscriptions();
        scheduleAutoStartCheck();
        scheduleRender();
      },
      () => {}
    );

    startAdminIdleMonitor();
    ensureRoomsSubscribed();
    syncPermissionScopedSubscriptions();
    guardAndResolveRoute({ isPostLogin: wasJustLoggedIn });
    if (state.view === 'history' && hasPermission('historyRead')) {
      loadMod('history').then((m) => {
        if (state.isAdmin && state.view === 'history' && state.user?.uid === user.uid && hasPermission('historyRead')) {
          m.ensureHistorySubscribed();
        }
      });
    }
    scheduleAutoStartCheck();

    if (wasJustLoggedIn) {
      closeModal('modal-login');
      resetLoginFormFields();
      const loginRoleTitle = isCaBphAccount ? 'Ca-BPH' : (isBphAccount ? 'BPH' : 'Admin');
      logAccountActivity({
        action: 'login',
        category: 'auth',
        detail: `Login ${loginRoleTitle} berhasil`
      });
      showToast(`Login ${loginRoleTitle} berhasil. Auto-logout aktif jika tidak ada aktivitas selama 6 jam.`, 'success');
    }
  } else {
    resetSessionState({ accountStatus: 'guest', authResolved: true, clearActivity: true, stopIdle: true });
    state.loaded = true;
    guardAndResolveRoute({ silentRedirect: wasSignedIn });
    loadMod('loginPage').then((m) => {
      m.setLoginSignupCallback(async (newUser) => {
        const regSnap = await get(ref(db, `recruitment/registry/${newUser.uid}`));
        if (regSnap.val()) {
          await activateApplicantSession(newUser, regSnap.val(), true);
        }
      });
      m.fetchPublicOprecStatus().then(() => {
        if (!state.user && (state.view === 'login' || state.view === 'daftar')) {
          m.renderLoginPageView({ isDaftarRoute: state.view === 'daftar' });
        }
      });
    });
  }
  updateAuthUI();
  renderAll();
});

function resolveCurrentUserPhotoUrl() {
  if (state.isApplicant) {
    return getSafePhotoDataUrl(state.applicantPhoto || '');
  }
  const picId = state.linkedPicId;
  if (!picId) return '';
  const raw = state.memberProfile?.photoDataUrl
    || state.picProfilesCache?.[picId]?.photoDataUrl
    || state.ownPhotoDataUrl
    || '';
  return getSafePhotoDataUrl(raw);
}

function syncOwnProfilePhoto(picId) {
  if (!picId) {
    state.ownPhotoDataUrl = '';
    return;
  }
  if (getSafePhotoDataUrl(state.memberProfile?.photoDataUrl || state.picProfilesCache?.[picId]?.photoDataUrl || '')) {
    return;
  }
  const targetUid = state.user?.uid;
  get(ref(db, `picProfiles/${picId}/photoDataUrl`))
    .then((snap) => {
      if (state.user?.uid !== targetUid || state.linkedPicId !== picId) return;
      const safe = getSafePhotoDataUrl(snap.val() || '');
      if (safe !== state.ownPhotoDataUrl) {
        state.ownPhotoDataUrl = safe;
        updateAuthUI();
      }
    })
    .catch(() => {});
}

if (typeof window !== 'undefined') {
  window.addEventListener('camvis:avatar-updated', () => updateAuthUI());
}

function renderTopbarAvatar(avatarEl, displayName) {
  if (!avatarEl) return;
  const initials = getInitials(displayName);
  const photoUrl = resolveCurrentUserPhotoUrl();
  if (photoUrl) {
    if (avatarEl.dataset.photoSrc === photoUrl && avatarEl.querySelector('img')) return;
    avatarEl.dataset.photoSrc = photoUrl;
    avatarEl.textContent = '';
    const img = document.createElement('img');
    img.src = photoUrl;
    img.alt = displayName || 'Foto Profil';
    img.addEventListener('error', () => {
      avatarEl.dataset.photoSrc = '';
      avatarEl.textContent = initials;
    }, { once: true });
    avatarEl.appendChild(img);
    return;
  }
  avatarEl.dataset.photoSrc = '';
  avatarEl.textContent = initials;
}

function updateAuthUI() {
  const btnLogin = document.getElementById('btn-open-login');
  const adminBar = document.getElementById('admin-user-bar');
  const emailLabel = document.getElementById('admin-email-label');
  const avatarEl = document.getElementById('admin-avatar-initials');
  const modePill = document.getElementById('header-mode-pill');
  const brandBtn = document.getElementById('btn-brand-home');
  const btnMasterAccounts = document.getElementById('btn-master-accounts');
  const masterActive = isMasterUser();
  const bphActive = isBphUser();
  const caBphActive = isCaBphUser();
  const memberActive = isMemberUser();
  const applicantActive = isApplicantUser();
  const selfPortalActive = canAccessSelfPortal();
  const isSignedIn = state.isAdmin || memberActive || applicantActive;

  if (isSignedIn) {
    btnLogin.classList.add('d-none');
    adminBar.classList.remove('d-none');
    const actorDisplayName = masterActive
      ? 'Master Camvis'
      : (applicantActive ? (state.applicantData?.fullName || state.user?.email || 'Pendaftar') : getActorLabel());
    emailLabel.textContent = actorDisplayName;
    emailLabel.title = state.user?.email || actorDisplayName;
    renderTopbarAvatar(avatarEl, actorDisplayName);

    if (masterActive) {
      modePill.innerHTML = `<span class="cv-mode-pill-dot bg-[#D4AF37]"></span><span>Mode Master</span>`;
      modePill.className = 'cv-mode-pill cv-mode-pill--master';
      modePill.title = 'Mode Master Aktif (Full Control)';
    } else if (applicantActive) {
      modePill.innerHTML = `<span class="cv-mode-pill-dot bg-[#012750]"></span><span>Pendaftar</span>`;
      modePill.className = 'cv-mode-pill cv-mode-pill--applicant';
      modePill.title = 'Akun Pendaftar Open Recruitment';
    } else if (memberActive) {
      const mLabel = state.accountRole === 'ex-bph' ? 'Ex-BPH' : 'Member';
      modePill.innerHTML = `<span class="cv-mode-pill-dot bg-[#0B6B40] dark:bg-[#5FD3A0]"></span><span>${mLabel}</span>`;
      modePill.className = 'cv-mode-pill';
      modePill.title = `Akun ${mLabel} — ${getActorLabel()}`;
    } else if (caBphActive) {
      modePill.innerHTML = `<span class="cv-mode-pill-dot bg-[#0B6B40] dark:bg-[#5FD3A0]"></span><span>Ca-BPH</span>`;
      modePill.className = 'cv-mode-pill';
      modePill.title = `Ca-BPH — ${getActorLabel()}`;
    } else if (bphActive) {
      modePill.innerHTML = `<span class="cv-mode-pill-dot bg-[#0B6B40] dark:bg-[#5FD3A0]"></span><span>BPH</span>`;
      modePill.className = 'cv-mode-pill';
      modePill.title = `BPH — ${getActorLabel()}`;
    } else {
      modePill.innerHTML = `<span class="cv-mode-pill-dot bg-[#0B6B40] dark:bg-[#5FD3A0]"></span><span>Mode Admin</span>`;
      modePill.className = 'cv-mode-pill';
      modePill.title = `Mode Admin Aktif (${getActorLabel()})`;
    }
    if (brandBtn) {
      brandBtn.title = applicantActive
        ? 'Ringkasan Pendaftaran'
        : ((memberActive || caBphActive || isMobileOrStandalone()) ? 'Rundown Monitor' : 'Kembali ke Camvis Workspace');
    }
  } else {
    btnLogin.classList.remove('d-none');
    adminBar.classList.add('d-none');
    modePill.innerHTML = `<span class="cv-mode-pill-dot bg-[#64748B] dark:bg-white/60"></span><span>Mode Viewer</span>`;
    modePill.className = 'cv-mode-pill';
    modePill.title = 'Mode Viewer (Publik)';
    if (brandBtn) {
      brandBtn.title = 'Beranda Camvis';
    }
  }

  document.querySelectorAll('.admin-only').forEach((el) => {
    el.classList.toggle('d-none', !state.isAdmin);
  });
  document.querySelectorAll('.member-only').forEach((el) => {
    el.classList.toggle('d-none', !selfPortalActive);
  });
  document.querySelectorAll('.public-only').forEach((el) => {
    el.classList.toggle('d-none', isSignedIn);
  });
  document.querySelectorAll('.master-only').forEach((el) => {
    el.classList.toggle('d-none', !masterActive);
  });

  // Simplify topbar exclusively for Pendaftar (hide theme toggles, Live Sync, clock)
  ['theme-seg-desktop', 'btn-theme-toggle', 'sync-indicator', 'header-clock-box'].forEach((id) => {
    const node = document.getElementById(id);
    if (!node) return;
    node.classList.toggle('d-none', applicantActive);
  });

  // Show Personal sidebar group & Workspace top group cleanly per role
  const personalGroup = document.getElementById('rail-group-personal');
  if (personalGroup) personalGroup.classList.toggle('d-none', !selfPortalActive);

  const wsGroup = document.getElementById('rail-group-workspace');
  if (wsGroup) {
    wsGroup.classList.toggle('d-none', !(state.isAdmin && !isCaBphUser()));
  }
  // Distinguish management "Recap Absensi" from personal "Absensi" for BPH / Ca-BPH
  const navAbsensiBtn = document.getElementById('nav-absensi');
  const navAbsensiLabel = document.getElementById('nav-absensi-label');
  if (navAbsensiLabel) {
    navAbsensiLabel.textContent = selfPortalActive ? 'Recap Absensi' : 'Absensi';
  }
  if (navAbsensiBtn) {
    navAbsensiBtn.title = selfPortalActive
      ? 'Recap Absensi — Approval, Event Budget & Status Paid'
      : 'Absensi PIC & Budget';
  }
  const navMemberEdufair = document.getElementById('nav-member-edufair');
  if (navMemberEdufair) {
    navMemberEdufair.classList.toggle('d-none', !memberActive);
  }
  const navMemberAttLabel = document.getElementById('nav-member-attendance-label');
  if (navMemberAttLabel) {
    navMemberAttLabel.textContent = state.isAdmin ? 'Absen Saya' : 'Absensi';
  }
  const navMemberUangKas = document.getElementById('nav-member-uang-kas');
  if (navMemberUangKas) {
    navMemberUangKas.classList.toggle('d-none', !selfPortalActive || bphActive);
  }

  if (btnMasterAccounts) {
    const isAccountsView = state.view === 'accounts' || state.view === 'account-detail' || state.view === 'account-logs';
    btnMasterAccounts.classList.toggle('ring-2', masterActive && isAccountsView);
    btnMasterAccounts.classList.toggle('ring-white', masterActive && isAccountsView);
  }

  // Fine-grained RBAC visibility overrides for logged-in Admin / BPH / Ca-BPH accounts
  if (state.isAdmin) {
    const toggleByPerm = (id, allowed) => {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('d-none', !allowed);
    };
    const canRoomsWrite = hasPermission('roomsWrite');
    const canHistoryRead = hasPermission('historyRead');
    const canJadwalRead = hasPermission('picSchedulesRead');
    const canPicsRead = hasPermission('picsRead');
    const canAbsensiRead = hasPermission('picAttendanceRead');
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
    toggleByPerm('nav-pic-data', canPicsRead);
    toggleByPerm('rail-group-pic-data', canPicsRead);
    toggleByPerm('nav-absensi', canAbsensiRead);
    const canViewKas = canViewUangKasLedger();
    toggleByPerm('nav-uang-kas', canViewKas);
    toggleByPerm('nav-bs-edufair', canAccessEdufair());
    toggleByPerm('nav-reguler', canViewRegulerRecap());
    toggleByPerm('nav-recruitment', canAccessRecruitment());
    toggleByPerm('btn-toggle-apikey', canSecretsWrite);
    if (!canSecretsWrite) {
      const apiKeyPanel = document.getElementById('import-apikey-panel');
      if (apiKeyPanel) apiKeyPanel.classList.add('d-none');
    }
  } else {
    const navRec = document.getElementById('nav-recruitment');
    if (navRec) navRec.classList.toggle('d-none', !canAccessRecruitment());
    const toggleKeyBtn = document.getElementById('btn-toggle-apikey');
    if (toggleKeyBtn) toggleKeyBtn.classList.add('d-none');
    const apiKeyPanel = document.getElementById('import-apikey-panel');
    if (apiKeyPanel) apiKeyPanel.classList.add('d-none');
  }
}

// ==================== 6. DEVICE DETECTION, ROUTE GUARD & NAVIGATION ====================
const ADMIN_ROUTE_PERMS = {
  history: {
    perm: 'historyRead',
    deniedMsg: 'Akun Anda tidak memiliki izin untuk melihat halaman History.',
    navDeniedMsg: 'Akun Anda tidak memiliki izin untuk melihat History.'
  },
  jadwal: {
    perm: 'picSchedulesRead',
    deniedMsg: 'Akun Anda tidak memiliki izin untuk melihat halaman Jadwal PIC.',
    navDeniedMsg: 'Akun Anda tidak memiliki izin untuk melihat Jadwal PIC.'
  },
  'pic-data': {
    perm: 'picsRead',
    deniedMsg: 'Akun Anda tidak memiliki izin untuk melihat halaman Data PIC.',
    navDeniedMsg: 'Akun Anda tidak memiliki izin untuk melihat Data PIC.'
  },
  absensi: {
    perm: 'picAttendanceRead',
    deniedMsg: 'Akun Anda tidak memiliki izin untuk mengakses modul Absensi PIC.',
    navDeniedMsg: 'Akun Anda tidak memiliki izin untuk melihat Absensi PIC.'
  },
  'uang-kas': {
    perm: 'uangKasRead',
    requireKasLedger: true,
    deniedMsg: 'Akun Anda tidak memiliki izin untuk mengakses halaman Uang Kas.',
    navDeniedMsg: 'Akun Anda tidak memiliki izin untuk melihat Uang Kas.'
  },
  'bs-edufair': {
    perm: null,
    requireEdufairAccess: true,
    deniedMsg: 'Akun Anda tidak memiliki izin untuk mengakses halaman Edufair.',
    navDeniedMsg: 'Akun Anda tidak memiliki izin untuk melihat Edufair.'
  },
  reguler: {
    perm: 'picSchedulesRead',
    requireRegulerRecap: true,
    deniedMsg: 'Akun Anda tidak memiliki izin untuk mengakses halaman Reguler.',
    navDeniedMsg: 'Akun Anda tidak memiliki izin untuk melihat Reguler.'
  },
  recruitment: {
    perm: null,
    requireRecruitmentAccess: true,
    deniedMsg: 'Akun Anda tidak memiliki izin untuk mengakses modul Recruitment.',
    navDeniedMsg: 'Akun Anda tidak memiliki izin untuk melihat Recruitment.'
  }
};
function isMobileOrStandalone() {
  const isNarrow = window.innerWidth < 768;
  const isStandalone =
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
    window.navigator.standalone === true;
  const isCoarsePointer = Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  return isNarrow || (isStandalone && isCoarsePointer);
}

function replaceUrlToHash(hash) {
  const target = `${window.location.pathname}${hash}`;
  if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== target) {
    try {
      window.history.replaceState(history.state, '', target);
    } catch (_) {
      window.location.hash = hash;
    }
  }
}

function pushUrlHash(hash) {
  const target = `${window.location.pathname}${hash}`;
  if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== target) {
    try {
      window.history.pushState(
        isMobileOrStandalone() ? { camvisBackGuard: true, kind: 'nav', ts: Date.now() } : null,
        '',
        target
      );
      if (isMobileOrStandalone()) mobileBackGuardArmed = true;
    } catch (_) {
      suppressNextPopstate = true;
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

function promptUnauthorizedRedirect(message = 'Silakan login terlebih dahulu untuk mengakses halaman ini.') {
  purgeProtectedDOM();
  state.view = 'login';
  state.selectedRoomId = null;
  state.selectedPicId = null;
  state.selectedAccountUid = null;
  replaceUrlToHash('#login');
  if (message) showToast(message, 'warning');
}

function redirectAdminToSafeLanding(mobileMode, { silentRedirect = false, toastMsg = '' } = {}) {
  const fallbackView = (mobileMode || isCaBphUser()) ? 'monitor' : 'workspace';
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
  const memberActive = isMemberUser();
  const applicantActive = isApplicantUser();

  // 0. APPLICANT STRICT ROUTE GUARD — locked exclusively to #apply
  if (applicantActive) {
    state.pendingRedirectHash = '';
    state.view = 'apply';
    state.selectedRoomId = null;
    state.selectedPicId = null;
    state.selectedAccountUid = null;
    replaceUrlToHash('#apply');
    return;
  }

  // 1. Fresh Post-Login Landing Split (restore pending redirect if any)
  if (isPostLogin && (memberActive || state.isAdmin)) {
    const savedHash = state.pendingRedirectHash;
    state.pendingRedirectHash = '';
    if (savedHash && savedHash !== '#login' && savedHash !== '#daftar' && savedHash !== '#apply') {
      replaceUrlToHash(savedHash);
      // Fall through to validate savedHash against role permissions
    } else if (memberActive) {
      state.view = 'monitor';
      state.selectedRoomId = null;
      state.selectedPicId = null;
      state.selectedAccountUid = null;
      replaceUrlToHash('#monitor');
      return;
    } else if (state.isAdmin) {
      if (mobileMode || isCaBphUser()) {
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
  }

  const req = parseRequestedLocation();

  // 1B. MEMBER (PIC) STRICT ROUTE GUARD
  if (memberActive) {
    if (req.kind === 'empty' || req.route === 'login' || req.route === 'daftar' || (req.kind === 'public' && req.route === 'monitor') || req.route === 'monitor') {
      state.view = 'monitor';
      state.selectedRoomId = null;
      state.selectedPicId = null;
      state.selectedAccountUid = null;
      if (window.location.search || req.route === 'login' || req.route === 'daftar') replaceUrlToHash('#monitor');
      return;
    }

    if (req.kind === 'room' && req.roomId) {
      const targetRoom = state.rooms[req.roomId];
      if (targetRoom && targetRoom.status !== 'history') {
        if (isPicAssignedToRoom(targetRoom, state.linkedPicId)) {
          state.view = 'room';
          state.selectedRoomId = req.roomId;
          state.selectedPicId = null;
          state.selectedAccountUid = null;
          return;
        }
        if (state.loaded) {
          state.view = 'monitor';
          state.selectedRoomId = null;
          replaceUrlToHash('#monitor');
          if (!silentRedirect) {
            showToast('Anda tidak di-assign pada event/rundown ini.', 'warning');
          }
        }
        return;
      }
      if (state.loaded) {
        state.view = 'monitor';
        state.selectedRoomId = null;
        replaceUrlToHash('#monitor');
        if (!silentRedirect && targetRoom && targetRoom.status === 'history') {
          showToast('Arsip History hanya dapat diakses oleh Admin.', 'warning');
        }
      }
      return;
    }

    if (req.route === 'my-profile' || req.route === 'my-attendance' || req.route === 'my-uang-kas' || req.route === 'my-edufair') {
      state.view = req.route;
      state.selectedRoomId = null;
      state.selectedPicId = null;
      state.selectedAccountUid = null;
      if (window.location.search) replaceUrlToHash(`#${req.route}`);
      return;
    }

    if (req.route === 'recruitment' && canAccessRecruitment()) {
      state.view = 'recruitment';
      state.selectedRoomId = null;
      state.selectedPicId = null;
      state.selectedAccountUid = null;
      loadMod('recruitment').then((m) => {
        if (canAccessRecruitment() && state.view === 'recruitment') m.ensureRecruitmentSubscribed();
      });
      return;
    }

    // Block all Admin/Master routes (#workspace, #history, #jadwal, #pic-data, #pic-detail, #accounts, #absensi, etc.)
    state.view = 'monitor';
    state.selectedRoomId = null;
    state.selectedPicId = null;
    state.selectedAccountUid = null;
    replaceUrlToHash('#monitor');
    if (!silentRedirect) {
      showToast('Akses halaman tersebut dibatasi khusus Admin.', 'warning');
    }
    return;
  }

  // 2. UNAUTHENTICATED / GUEST GUARD — Full-Screen Login Page & #daftar ONLY
  if (!state.isAdmin) {
    if (req.route === 'daftar') {
      state.view = 'daftar';
      state.selectedRoomId = null;
      state.selectedPicId = null;
      state.selectedAccountUid = null;
      return;
    }

    // Preserve intended destination (#monitor, #room/..., internal routes) so user returns after login
    if (req.rawHash && req.route !== 'login' && req.route !== 'daftar' && req.route !== 'apply') {
      state.pendingRedirectHash = req.rawHash;
    }

    state.view = 'login';
    state.selectedRoomId = null;
    state.selectedPicId = null;
    state.selectedAccountUid = null;
    if (req.kind !== 'empty' && req.route !== 'login') {
      replaceUrlToHash('#login');
    }
    return;
  }

  // 3. AUTHENTICATED ADMIN / MASTER ROUTING
  const route = req.route;

  // Strict Master-Only Route Guard for Account Management & Sub-pages
  if (route === 'accounts' || route === 'account-detail' || route === 'account-logs') {
    if (!isMasterUser()) {
      callIfLoaded('accounts', 'unmountAccountsView');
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

  const routePermCfg = ADMIN_ROUTE_PERMS[route];
  if (routePermCfg) {
    if (
      (routePermCfg.perm && !hasPermission(routePermCfg.perm)) ||
      (routePermCfg.requireKasLedger && !canViewUangKasLedger()) ||
      (routePermCfg.requireEdufairAccess && !canAccessEdufair()) ||
      (routePermCfg.requireRegulerRecap && !canViewRegulerRecap()) ||
      (routePermCfg.requireRecruitmentAccess && !canAccessRecruitment())
    ) {
      redirectAdminToSafeLanding(mobileMode, {
        silentRedirect,
        toastMsg: routePermCfg.deniedMsg
      });
      return;
    }
    state.view = route;
    state.selectedRoomId = null;
    state.selectedAccountUid = null;
    if (route === 'pic-data' || route === 'absensi' || route === 'uang-kas' || route === 'bs-edufair' || route === 'recruitment') {
      state.selectedPicId = null;
    }
    if (route === 'absensi' || route === 'uang-kas') {
      loadMod('attendance').then((m) => {
        if (state.isAdmin && (state.view === 'absensi' || state.view === 'uang-kas')) {
          m.ensureAttendanceSubscribed();
        }
      });
    } else if (route === 'bs-edufair') {
      loadMod('edufair').then((m) => {
        if (canAccessEdufair() && state.view === 'bs-edufair') {
          m.ensureEdufairSubscribed();
          m.renderEdufairView();
        }
      });
    } else if (route === 'recruitment') {
      loadMod('recruitment').then((m) => {
        if (canAccessRecruitment() && state.view === 'recruitment') {
          m.ensureRecruitmentSubscribed();
        }
      });
    }
    if (window.location.search) replaceUrlToHash(`#${route}`);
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
    const isSelfPicRoute = Boolean(state.linkedPicId && req.picId === state.linkedPicId);
    if (hasPermission('picProfilesRead') || isSelfPicRoute) {
      loadMod('pic').then((m) => m.loadPicProfileOnDemand(req.picId).then(() => {
        if (state.isAdmin && state.view === 'pic-detail' && state.selectedPicId === req.picId) {
          m.renderPicDetailView();
        }
      }));
    } else if (hasPermission('picsRead')) {
      loadMod('pic').then((m) => m.loadPicPhotoOnDemand(req.picId).then(() => {
        if (state.isAdmin && state.view === 'pic-detail' && state.selectedPicId === req.picId) {
          m.renderPicDetailView();
        }
      }));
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

  // Self-Portal routes (Profil Saya, Absensi Saya, Edufair Saya & Uang Kas Saya) for Member, Ca-BPH & BPH
  if (route === 'my-profile' || route === 'my-attendance' || route === 'my-uang-kas' || route === 'my-edufair') {
    if (canAccessSelfPortal()) {
      state.view = route;
      state.selectedRoomId = null;
      state.selectedPicId = null;
      state.selectedAccountUid = null;
      if (window.location.search) replaceUrlToHash(`#${route}`);
    } else {
      redirectAdminToSafeLanding(mobileMode, {
        silentRedirect,
        toastMsg: 'Halaman Profil, Absensi, Edufair & Uang Kas Saya khusus untuk akun Member / Ca-BPH / BPH.'
      });
    }
    return;
  }

  // Any unknown route for Admin -> safe landing
  redirectAdminToSafeLanding(mobileMode, { silentRedirect: true });
}

function navigateTo(view, idParam = null) {
  if (isApplicantUser()) {
    state.view = 'apply';
    pushUrlHash('#apply');
    renderAll();
    return;
  }
  const mobileMode = isMobileOrStandalone();
  const memberActive = isMemberUser();
  const selfPortalActive = canAccessSelfPortal();
  const adminOnlyViews = ['workspace', 'history', 'jadwal', 'pic-data', 'pic-detail', 'absensi', 'uang-kas', 'bs-edufair', 'reguler', 'accounts', 'account-detail', 'account-logs'];
  const memberOnlyViews = ['my-profile', 'my-attendance', 'my-uang-kas', 'my-edufair'];
  const masterOnlyViews = ['accounts', 'account-detail', 'account-logs'];

  if (view === 'recruitment') {
    if (!canAccessRecruitment()) {
      showToast('Akun Anda tidak memiliki izin untuk mengakses modul Recruitment.', 'error');
      return;
    }
    state.view = 'recruitment';
    state.selectedRoomId = null;
    state.selectedPicId = null;
    state.selectedAccountUid = null;
    loadMod('recruitment').then((m) => {
      if (canAccessRecruitment() && state.view === 'recruitment') m.ensureRecruitmentSubscribed();
    });
    pushUrlHash('#recruitment');
    renderAll();
    window.scrollTo({ top: 0, behavior: 'instant' });
    return;
  }

  // Self-portal views (Member, Ca-BPH & BPH)
  if (memberOnlyViews.includes(view)) {
    if (!selfPortalActive) {
      if (state.isAdmin) {
        showToast('Portal Profil & Absensi Saya khusus untuk akun Member / Ca-BPH / BPH.', 'info');
      } else {
        promptUnauthorizedRedirect('Silakan login menggunakan akun Member / Ca-BPH / BPH untuk membuka halaman ini.');
      }
      return;
    }
    state.memberProfileEditMode = false;
    state.memberProfileDraft = null;
    state.view = view;
    state.selectedRoomId = null;
    state.selectedPicId = null;
    state.selectedAccountUid = null;
    pushUrlHash(`#${view}`);
    renderAll();
    window.scrollTo({ top: 0, behavior: 'instant' });
    return;
  }

  // Strict State Protection before setting Admin route
  if (adminOnlyViews.includes(view) && !state.isAdmin) {
    if (memberActive) {
      showToast('Akses halaman tersebut dibatasi khusus Admin / BPH.', 'warning');
    } else {
      promptUnauthorizedRedirect();
    }
    return;
  }

  if (masterOnlyViews.includes(view) && !isMasterUser()) {
    callIfLoaded('accounts', 'unmountAccountsView');
    showToast('Akses ditolak. Halaman Account Management khusus Mode Master.', 'error');
    return;
  }

  if (view === 'account-detail' && (!idParam || idParam === MASTER_UID)) {
    showToast('Akun Master tidak dapat diubah melalui UI.', 'warning');
    view = 'accounts';
    idParam = null;
  }

  const navPermCfg = ADMIN_ROUTE_PERMS[view];
  if (
    navPermCfg && (
      (navPermCfg.perm && !hasPermission(navPermCfg.perm)) ||
      (navPermCfg.requireKasLedger && !canViewUangKasLedger()) ||
      (navPermCfg.requireEdufairAccess && !canAccessEdufair()) ||
      (navPermCfg.requireRegulerRecap && !canViewRegulerRecap())
    )
  ) {
    showToast(navPermCfg.navDeniedMsg, 'error');
    return;
  }
  if (view === 'pic-detail' && !hasAnyPermission(['picsRead', 'picProfilesRead'])) {
    showToast('Akun Anda tidak memiliki izin untuk melihat Detail PIC.', 'error');
    return;
  }

  if (view === 'room' && memberActive && idParam) {
    const targetRoom = state.rooms[idParam];
    if (targetRoom && !isPicAssignedToRoom(targetRoom, state.linkedPicId)) {
      showToast('Anda tidak di-assign pada event/rundown ini.', 'warning');
      return;
    }
  }

  if (view === 'workspace' && mobileMode) {
    view = 'monitor';
    idParam = null;
  }

  state.jadwalCalendarOpen = false;
  document.getElementById('jadwal-mini-calendar')?.remove();
  state.view = view;
  state.selectedRoomId = view === 'room' ? idParam : null;
  state.selectedPicId = view === 'pic-detail' ? idParam : null;
  state.selectedAccountUid = view === 'account-detail' ? idParam : null;

  if (view === 'room' && idParam) {
    pushUrlHash(`#room/${encodeURIComponent(idParam)}`);
  } else if (view === 'pic-detail' && idParam) {
    pushUrlHash(`#pic-detail/${encodeURIComponent(idParam)}`);
    const isSelfPicTarget = Boolean(state.linkedPicId && idParam === state.linkedPicId);
    if (hasPermission('picProfilesRead') || isSelfPicTarget) {
      loadMod('pic').then((m) => m.loadPicProfileOnDemand(idParam).then(() => {
        if (state.isAdmin && state.view === 'pic-detail' && state.selectedPicId === idParam) {
          m.renderPicDetailView();
        }
      }));
    } else if (hasPermission('picsRead')) {
      loadMod('pic').then((m) => m.loadPicPhotoOnDemand(idParam).then(() => {
        if (state.isAdmin && state.view === 'pic-detail' && state.selectedPicId === idParam) {
          m.renderPicDetailView();
        }
      }));
    }
  } else if (view === 'account-detail' && idParam) {
    pushUrlHash(`#account-detail/${encodeURIComponent(idParam)}`);
  } else if (view === 'accounts') {
    pushUrlHash('#accounts');
  } else if (view === 'account-logs') {
    pushUrlHash('#account-logs');
  } else if (view === 'workspace') {
    pushUrlHash('#workspace');
  } else if (view === 'history') {
    pushUrlHash('#history');
  } else if (view === 'jadwal') {
    pushUrlHash('#jadwal');
  } else if (view === 'pic-data') {
    pushUrlHash('#pic-data');
  } else if (view === 'absensi') {
    loadMod('attendance').then((m) => {
      if (state.isAdmin && state.view === 'absensi') m.ensureAttendanceSubscribed();
    });
    pushUrlHash('#absensi');
  } else if (view === 'uang-kas') {
    loadMod('attendance').then((m) => {
      if (state.isAdmin && state.view === 'uang-kas') m.ensureAttendanceSubscribed();
    });
    pushUrlHash('#uang-kas');
  } else if (view === 'bs-edufair') {
    loadMod('edufair').then((m) => {
      if (canAccessEdufair() && state.view === 'bs-edufair') {
        m.ensureEdufairSubscribed();
        m.renderEdufairView();
      }
    });
    pushUrlHash('#bs-edufair');
  } else if (view === 'reguler') {
    pushUrlHash('#reguler');
  } else {
    pushUrlHash('#monitor');
  }
  renderAll();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

// ==================== MOBILE BACK NAVIGATION (pushState / popstate + DOUBLE-BACK EXIT) ====================
let mobileBackGuardArmed = false;
let lastRootBackPressAt = 0;
let suppressNextPopstate = false;

function armMobileBackGuard() {
  if (!isMobileOrStandalone()) return;
  try {
    if (!history.state || !history.state.camvisBackGuard) {
      history.pushState({ camvisBackGuard: true, ts: Date.now() }, '', window.location.href);
    }
    mobileBackGuardArmed = true;
  } catch (_) {}
}

function pushMobileBackEntry(kind = 'overlay') {
  if (!isMobileOrStandalone()) return;
  try {
    history.pushState({ camvisBackGuard: true, kind, ts: Date.now() }, '', window.location.href);
    mobileBackGuardArmed = true;
  } catch (_) {}
}

function closeTopActiveOverlay() {
  // 1. Mobile bottom menu sheet
  const sheetRoot = document.getElementById('mobile-menu-sheet-root');
  if (sheetRoot && sheetRoot.children.length > 0) {
    closeMobileMenuSheet();
    return true;
  }
  // 2. Confirm modal (highest priority)
  const confirmModal = document.getElementById('modal-confirm');
  if (confirmModal && !confirmModal.classList.contains('d-none')) {
    closeConfirmModal();
    return true;
  }
  // 3. Dynamic modal containers (Recruitment, Form Builder, Accounts, Applicant Portal, Calendar popups)
  const dynamicRoots = ['apply-modal-root', 'fb-editor-modal-root', 'rec-modal-root', 'account-modal-root'];
  for (const rid of dynamicRoots) {
    const r = document.getElementById(rid);
    if (r && r.children.length > 0) {
      r.innerHTML = '';
      if (rid === 'rec-modal-root') callIfLoaded('recruitment', 'closeRecruitmentModal');
      return true;
    }
  }
  const customCal = document.getElementById('camvis-custom-calendar') || document.getElementById('jadwal-mini-calendar');
  if (customCal) {
    customCal.remove();
    state.jadwalCalendarOpen = false;
    return true;
  }
  // 4. Static modals
  for (let i = STATIC_MODAL_IDS.length - 1; i >= 0; i -= 1) {
    const mid = STATIC_MODAL_IDS[i];
    if (mid === 'modal-confirm') continue;
    const el = document.getElementById(mid);
    if (el && !el.classList.contains('d-none')) {
      closeModal(mid);
      return true;
    }
  }
  return false;
}

function handleMobileSubViewBack() {
  // Applicant sub-folder back to overview
  if (state.view === 'apply' && state.applicantActiveSectionId) {
    state.applicantActiveSectionId = null;
    callIfLoaded('applicantPortal', 'renderApplicantPortalView', { force: true });
    return true;
  }
  // Absensi PIC Fee detail back to list
  if (state.view === 'absensi' && state.absensiTab === 'pic-fee' && state.picFeeSelectedPicId) {
    state.picFeeSelectedPicId = null;
    state.picFeeSelectMode = false;
    state.picFeeSelectedKeys = [];
    callIfLoaded('attendance', 'renderAbsensiView');
    return true;
  }
  // Room detail -> Monitor
  if (state.view === 'room') {
    state.view = 'monitor';
    state.selectedRoomId = null;
    replaceUrlToHash('#monitor');
    renderAll();
    return true;
  }
  // PIC Detail -> Data PIC
  if (state.view === 'pic-detail') {
    state.view = 'pic-data';
    state.selectedPicId = null;
    replaceUrlToHash('#pic-data');
    renderAll();
    return true;
  }
  // Account Detail / Logs -> Accounts
  if (state.view === 'account-detail' || state.view === 'account-logs') {
    state.view = 'accounts';
    state.selectedAccountUid = null;
    replaceUrlToHash('#accounts');
    renderAll();
    return true;
  }
  // Non-root views -> return to root ('monitor')
  const rootViews = new Set(['monitor', 'workspace', 'apply', 'login', 'daftar']);
  if (!rootViews.has(state.view)) {
    state.view = 'monitor';
    state.selectedRoomId = null;
    state.selectedPicId = null;
    state.selectedAccountUid = null;
    replaceUrlToHash('#monitor');
    renderAll();
    return true;
  }
  return false;
}

window.addEventListener('camvis:overlay-open', () => {
  pushMobileBackEntry('modal');
});

// Observe dynamic modal roots & bottom sheet so opening them pushes a mobile back entry
['mobile-menu-sheet-root', 'apply-modal-root', 'rec-modal-root', 'fb-editor-modal-root', 'account-modal-root'].forEach((rid) => {
  const el = document.getElementById(rid);
  if (!el || typeof MutationObserver === 'undefined') return;
  let hadChildren = el.children.length > 0;
  new MutationObserver(() => {
    const hasChildren = el.children.length > 0;
    if (hasChildren && !hadChildren) {
      pushMobileBackEntry(rid);
    }
    hadChildren = hasChildren;
  }).observe(el, { childList: true });
});

window.addEventListener('popstate', () => {
  if (suppressNextPopstate) {
    suppressNextPopstate = false;
    return;
  }
  if (!isMobileOrStandalone()) return;

  // 1) Close open overlay / modal / bottom sheet first
  if (closeTopActiveOverlay()) {
    armMobileBackGuard();
    return;
  }

  // 2) Navigate back from sub-view / secondary tab to parent view
  if (handleMobileSubViewBack()) {
    armMobileBackGuard();
    return;
  }

  // 3) At root view with no overlay: double-back within 2s to exit
  const now = Date.now();
  if (now - lastRootBackPressAt < 2000) {
    lastRootBackPressAt = 0;
    mobileBackGuardArmed = false;
    suppressNextPopstate = true;
    try { history.back(); } catch (_) {}
    return;
  }
  lastRootBackPressAt = now;
  showToast('Tekan sekali lagi untuk keluar dari aplikasi', 'info');
  armMobileBackGuard();
});

// Arm guard on first user interaction in mobile/standalone mode
document.addEventListener('pointerdown', () => {
  if (!mobileBackGuardArmed && isMobileOrStandalone()) {
    armMobileBackGuard();
  }
}, { passive: true });

window.addEventListener('hashchange', () => {
  if (!state.authResolved) return;
  guardAndResolveRoute();
  renderAll();
});

// Re-evaluate Desktop Workspace vs Mobile Bottom Nav when viewport crosses 768px
let resizeGuardTimer = null;
let lastResizeWidth = window.innerWidth;
window.addEventListener('resize', () => {
  const nextWidth = window.innerWidth;
  const widthChanged = nextWidth !== lastResizeWidth;
  lastResizeWidth = nextWidth;
  // Mobile virtual keyboard / URL bar only changes innerHeight; never rebuild views on height-only resize
  if (!widthChanged) return;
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
  // Gate rendering until Auth is resolved (and rooms loaded for registered internal/member users)
  if (!state.authResolved) return;
  if ((state.isAdmin || state.isMember) && !state.loaded) return;

  if (loadingWatchdogTimer !== null) {
    clearTimeout(loadingWatchdogTimer);
    loadingWatchdogTimer = null;
  }
  document.getElementById('view-loading').classList.add('d-none');

  // Re-verify active route against live auth & data state before touching DOM
  if (!(state.view === 'room-form' && state.isAdmin && hasPermission('roomsWrite'))) {
    guardAndResolveRoute({ silentRedirect: true });
  }

  const mobileMode = isMobileOrStandalone();
  const memberActive = isMemberUser();
  const applicantActive = isApplicantUser();
  const selfPortalActive = canAccessSelfPortal();
  const isLoginView = !state.user && (state.view === 'login' || state.view === 'daftar');
  const isApplyActive = applicantActive && state.view === 'apply';
  const isRecruitmentActive = canAccessRecruitment() && state.view === 'recruitment';
  const isWorkspaceActive = state.isAdmin && !mobileMode && state.view === 'workspace';
  const isHistoryActive = state.isAdmin && hasPermission('historyRead') && state.view === 'history';
  const isJadwalActive = state.isAdmin && hasPermission('picSchedulesRead') && state.view === 'jadwal';
  const isPicDataActive = state.isAdmin && hasPermission('picsRead') && state.view === 'pic-data';
  const isPicDetailActive = state.isAdmin && hasAnyPermission(['picsRead', 'picProfilesRead']) && state.view === 'pic-detail';
  const isAbsensiActive = state.isAdmin && hasPermission('picAttendanceRead') && state.view === 'absensi';
  const isUangKasActive = state.isAdmin && canViewUangKasLedger() && state.view === 'uang-kas';
  const isBsEdufairActive = state.isAdmin && canAccessEdufair() && state.view === 'bs-edufair';
  const isRegulerActive = state.isAdmin && canViewRegulerRecap() && state.view === 'reguler';
  const isAccountsListActive = isMasterUser() && state.view === 'accounts';
  const isAccountDetailActive = isMasterUser() && state.view === 'account-detail';
  const isAccountLogsActive = isMasterUser() && state.view === 'account-logs';
  const isAccountsModule = isAccountsListActive || isAccountDetailActive || isAccountLogsActive;
  const isMemberProfileActive = selfPortalActive && state.view === 'my-profile';
  const isMemberAttendanceActive = selfPortalActive && state.view === 'my-attendance';
  const isMemberUangKasActive = selfPortalActive && state.view === 'my-uang-kas';
  const isMemberEdufairActive = selfPortalActive && state.view === 'my-edufair';
  const isMemberPortalActive = isMemberProfileActive || isMemberAttendanceActive || isMemberUangKasActive || isMemberEdufairActive;
  const isRundownModule = state.view === 'monitor' || state.view === 'room' || isHistoryActive;

  // Hide app chrome (top bar & footer) on Full-Screen Login Page & enforce strict Light Mode on Auth & Applicant Portal
  const topHeader = document.querySelector('header.camvis-top-bar');
  if (topHeader) topHeader.classList.toggle('d-none', isLoginView);
  document.body.classList.toggle('is-login-page', isLoginView);
  document.body.classList.toggle('is-apply-page', isApplyActive);
  const targetTheme = (isLoginView || isApplyActive) ? 'light' : (userPreferredTheme || 'light');
  if (document.documentElement.dataset.theme !== targetTheme) {
    applyTheme(targetTheme, { persist: false, animate: false });
  }

  const activeRooms = getActiveRoomList();
  const visibleActiveRooms = filterRoomsForCurrentUser(activeRooms);
  const historyRooms = (isHistoryActive || state.view === 'monitor' || state.historySubscribed)
    ? getHistoryRoomList()
    : [];

  // Desktop Left Sidebar Visibility (kept on Workspace; hidden on Mobile, Login Page, and Applicant Mode)
  const desktopNav = document.getElementById('desktop-main-nav');
  const showDesktopRail = !mobileMode && !isLoginView && !applicantActive && (state.isAdmin || memberActive);
  if (desktopNav) {
    desktopNav.classList.toggle('d-none', !showDesktopRail);
  }
  document.body.classList.toggle('has-desktop-rail', showDesktopRail);

  // Mobile Contextual Sub-Navs (Admin Only — Rundown Monitor / Riwayat)
  const showMobileSubNav = Boolean(mobileMode && state.isAdmin && isRundownModule && hasPermission('historyRead'));
  const mobileSubNav = document.getElementById('mobile-sub-nav');
  if (mobileSubNav) {
    mobileSubNav.classList.toggle('d-none', !showMobileSubNav);
  }
  document.body.classList.toggle('has-mobile-subnav', showMobileSubNav);

  // Update Nav Badges
  const activeCount = visibleActiveRooms.length;
  const activeBadge = document.getElementById('badge-active-count');
  if (activeBadge) {
    activeBadge.textContent = activeCount;
    activeBadge.classList.toggle('d-none', activeCount === 0);
  }
  const mobileActiveBadge = document.getElementById('badge-active-count-mobile');
  if (mobileActiveBadge) {
    mobileActiveBadge.textContent = activeCount;
    mobileActiveBadge.classList.toggle('d-none', activeCount === 0);
  }

  // Update Nav Active Styling
  const isMonitorTab = state.view === 'monitor' || state.view === 'room';
  setNavBtnStyle('nav-workspace', isWorkspaceActive);
  setNavBtnStyle('nav-monitor', isMonitorTab);
  setNavBtnStyle('nav-monitor-mobile', isMonitorTab);
  setNavBtnStyle('nav-history-mobile', isHistoryActive);
  setNavBtnStyle('nav-jadwal', isJadwalActive);
  setNavBtnStyle('nav-pic-data', isPicDataActive || isPicDetailActive);
  setNavBtnStyle('nav-absensi', isAbsensiActive);
  setNavBtnStyle('nav-uang-kas', isUangKasActive);
  setNavBtnStyle('nav-bs-edufair', isBsEdufairActive);
  setNavBtnStyle('nav-reguler', isRegulerActive);
  setNavBtnStyle('nav-recruitment', isRecruitmentActive);
  setNavBtnStyle('nav-accounts', isAccountsModule);
  setNavBtnStyle('nav-member-edufair', isMemberEdufairActive);
  setNavBtnStyle('nav-member-profile', isMemberProfileActive);
  setNavBtnStyle('nav-member-attendance', isMemberAttendanceActive);
  setNavBtnStyle('nav-member-uang-kas', isMemberUangKasActive);

  // Master Monitor Stats Strip & Footer: HIDDEN completely on Mobile / APK and Login Page
  const appFooter = document.getElementById('app-footer');
  if (appFooter) {
    appFooter.classList.toggle('d-none', mobileMode || isLoginView);
  }
  const statsGrid = document.getElementById('monitor-stats');
  if (statsGrid) {
    statsGrid.className = mobileMode
      ? 'd-none'
      : 'hidden md:grid grid-cols-3 gap-3 sm:gap-4';
  }

  // Toggle Public Views & Full-Page Room Form
  document.getElementById('view-login')?.classList.toggle('d-none', !isLoginView);
  document.getElementById('view-monitor').classList.toggle('d-none', state.view !== 'monitor');
  document.getElementById('view-room').classList.toggle('d-none', state.view !== 'room');
  document.getElementById('view-room-form')?.classList.toggle('d-none', !(state.isAdmin && hasPermission('roomsWrite') && state.view === 'room-form'));

  if (isLoginView) {
    loadMod('loginPage').then((m) => {
      if (!state.user && (state.view === 'login' || state.view === 'daftar')) {
        m.renderLoginPageView({ isDaftarRoute: state.view === 'daftar' });
      }
    });
  } else {
    unmountProtectedView('view-login');
  }

  if (isApplyActive) {
    if (modCache.applicantPortal) modCache.applicantPortal.renderApplicantPortalView();
    else loadMod('applicantPortal').then(() => scheduleRender());
  } else {
    unmountProtectedView('view-apply');
  }

  if (isRecruitmentActive) {
    if (modCache.recruitment) modCache.recruitment.renderRecruitmentView();
    else loadMod('recruitment').then(() => scheduleRender());
  } else {
    unmountProtectedView('view-recruitment');
    callIfLoaded('recruitment', 'closeRecruitmentModal');
    const recRoot = document.getElementById('rec-modal-root');
    if (recRoot && recRoot.innerHTML !== '') recRoot.innerHTML = '';
    const fbRoot = document.getElementById('fb-editor-modal-root');
    if (fbRoot && fbRoot.innerHTML !== '') fbRoot.innerHTML = '';
  }

  // Protected Views: True DOM Mount/Unmount + Lazy Module Loading
  renderWorkspaceView(isWorkspaceActive);

  if (isHistoryActive) {
    if (modCache.history) modCache.history.renderHistoryView(historyRooms);
    else loadMod('history').then(() => scheduleRender());
  } else {
    callIfLoaded('history', 'unmountHistoryView');
  }

  if (isJadwalActive) {
    if (modCache.pic) modCache.pic.renderJadwalPicView();
    else loadMod('pic').then(() => scheduleRender());
  } else {
    unmountProtectedView('view-jadwal');
  }

  if (isPicDataActive) {
    if (modCache.pic) modCache.pic.renderPicDataView();
    else loadMod('pic').then(() => scheduleRender());
  } else {
    unmountProtectedView('view-pic-data');
  }

  if (isPicDetailActive) {
    if (modCache.pic) modCache.pic.renderPicDetailView();
    else loadMod('pic').then(() => scheduleRender());
  } else {
    unmountProtectedView('view-pic-detail');
  }

  if (isAbsensiActive) {
    if (modCache.attendance) modCache.attendance.renderAbsensiView();
    else loadMod('attendance').then(() => scheduleRender());
  } else {
    callIfLoaded('attendance', 'unmountAbsensiView');
  }

  if (isUangKasActive) {
    if (modCache.attendance) modCache.attendance.renderUangKasView();
    else loadMod('attendance').then(() => scheduleRender());
  } else {
    unmountProtectedView('view-uang-kas');
  }

  if (isBsEdufairActive) {
    if (modCache.edufair) modCache.edufair.renderEdufairView();
    else loadMod('edufair').then(() => scheduleRender());
  } else {
    unmountProtectedView('view-bs-edufair');
  }

  if (isRegulerActive) {
    if (modCache.pic) modCache.pic.renderRegulerAdminView();
    else loadMod('pic').then(() => scheduleRender());
  } else {
    unmountProtectedView('view-reguler');
  }

  if (isAccountsModule) {
    if (!modCache.accounts) {
      loadMod('accounts').then(() => scheduleRender());
    } else if (isAccountsListActive) {
      modCache.accounts.renderAccountsView();
    } else if (isAccountDetailActive) {
      modCache.accounts.renderAccountDetailView();
    } else if (isAccountLogsActive) {
      modCache.accounts.renderAccountLogsView();
    }
  } else {
    callIfLoaded('accounts', 'unmountAccountsView');
  }

  if (isMemberPortalActive) {
    if (modCache.memberPortal) modCache.memberPortal.renderMemberPortalView();
    else loadMod('memberPortal').then(() => scheduleRender());
  } else {
    unmountProtectedView('view-member-portal');
  }

  if (state.view === 'monitor') {
    renderMasterMonitor(activeRooms, historyRooms);
  } else if (state.view === 'room') {
    renderRoomDetail(activeRooms);
  }

  // Protected Mobile Bottom Navigation Bar (Admin via monitor.js, Member via monitor.js)
  renderMobileBottomNav();
  if (memberActive && mobileMode) {
    renderMemberMobileBottomNav();
  }

  // Refresh History Modal if open (Admin only)
  if (state.isAdmin && state.historyDetailRoomId && !document.getElementById('modal-history-detail').classList.contains('d-none')) {
    callIfLoaded('history', 'renderHistoryDetailModal', state.historyDetailRoomId);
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
  const isActive = Boolean(active);
  if (isActive) {
    el.setAttribute('aria-current', 'page');
  } else {
    el.removeAttribute('aria-current');
  }
  if (el.classList.contains('cv-nav-item') || el.classList.contains('camvis-rail-item') || el.classList.contains('nav-tab-mobile') || el.classList.contains('cv-subnav-btn')) {
    el.classList.toggle('is-active', isActive);
    return;
  }
  if (isActive) {
    el.classList.add('bg-white/20', 'text-white', 'border', 'border-white/30');
    el.classList.remove('text-white/70', 'hover:text-white', 'hover:bg-white/10', 'border-transparent');
  } else {
    el.classList.remove('bg-white/20', 'text-white', 'border-white/30');
    el.classList.add('text-white/70', 'hover:text-white', 'hover:bg-white/10', 'border-transparent');
  }
}


// ==================== 11. EVENT LISTENERS ====================

// Theme manager (Dark Mode / White Mode, persisted in localStorage; UI style locked to Glassmorphism)
const THEME_STORAGE_KEY = 'camvis_theme';
const UI_STYLE_STORAGE_KEY = 'camvis_ui_style';
let themeTransitionTimer = null;

function syncMetaThemeColor() {
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (!metaTheme) return;
  const isLight = document.documentElement.dataset.theme === 'light';
  metaTheme.setAttribute('content', isLight ? '#FFFFFF' : '#1E293B');
}

function triggerThemeTransition() {
  const root = document.documentElement;
  root.classList.add('camvis-theme-transition');
  void root.offsetWidth;
  clearTimeout(themeTransitionTimer);
  themeTransitionTimer = setTimeout(() => {
    root.classList.remove('camvis-theme-transition');
  }, 260);
}

function applyTheme(mode, { persist = true, animate = false } = {}) {
  const isLight = mode === 'light';
  const target = isLight ? 'light' : 'dark';
  const root = document.documentElement;
  if (animate) triggerThemeTransition();
  root.dataset.theme = target;
  root.dataset.uiStyle = 'camvis';
  root.classList.toggle('dark', !isLight);
  root.classList.toggle('theme-dark', !isLight);

  syncMetaThemeColor();

  const btn = document.getElementById('btn-theme-toggle');
  const sunIcon = document.getElementById('theme-icon-sun');
  const moonIcon = document.getElementById('theme-icon-moon');
  const label = document.getElementById('theme-toggle-label');
  if (sunIcon) sunIcon.classList.toggle('d-none', isLight);
  if (moonIcon) moonIcon.classList.toggle('d-none', !isLight);
  if (label) label.textContent = isLight ? 'Gelap' : 'Terang';
  if (btn) {
    btn.setAttribute('aria-pressed', isLight ? 'true' : 'false');
    btn.setAttribute('title', isLight ? 'Beralih ke Mode Gelap' : 'Beralih ke Mode Terang');
    btn.setAttribute('aria-label', isLight ? 'Beralih ke Mode Gelap' : 'Beralih ke Mode Terang');
  }

  document.querySelectorAll('[data-set-theme]').forEach((segBtn) => {
    const active = segBtn.dataset.setTheme === target;
    segBtn.classList.toggle('is-active', active);
    segBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });

  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, target);
    } catch (_) {}
  }
}

let userPreferredTheme = 'light';

(function initTheme() {
  let saved = 'light';
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark') saved = raw;
    localStorage.setItem(UI_STYLE_STORAGE_KEY, 'camvis');
  } catch (_) {}
  userPreferredTheme = saved;
  document.documentElement.dataset.uiStyle = 'camvis';
  const h = (window.location.hash || '').toLowerCase();
  const isInitialPublicOrPortalHash = !h || h === '#' || h === '#login' || h === '#daftar' || h === '#apply';
  applyTheme(isInitialPublicOrPortalHash ? 'light' : saved, { persist: false, animate: false });
})();

document.getElementById('btn-theme-toggle')?.addEventListener('click', () => {
  if (document.body.classList.contains('is-login-page') || document.body.classList.contains('is-apply-page')) return;
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  userPreferredTheme = next;
  applyTheme(next, { persist: true, animate: true });
});

document.addEventListener('click', (e) => {
  const segBtn = e.target.closest('[data-set-theme]');
  if (!segBtn) return;
  if (document.body.classList.contains('is-login-page') || document.body.classList.contains('is-apply-page')) return;
  const next = segBtn.dataset.setTheme === 'dark' ? 'dark' : 'light';
  if (document.documentElement.dataset.theme === next) return;
  userPreferredTheme = next;
  applyTheme(next, { persist: true, animate: true });
});

// Navigation buttons
document.getElementById('btn-brand-home').addEventListener('click', () => {
  if (isApplicantUser()) {
    navigateTo('apply');
  } else if (state.isAdmin && !isCaBphUser() && !isMobileOrStandalone()) {
    navigateTo('workspace');
  } else {
    navigateTo('monitor');
  }
});
document.getElementById('nav-workspace')?.addEventListener('click', () => navigateTo('workspace'));
document.getElementById('nav-monitor').addEventListener('click', () => navigateTo('monitor'));
document.getElementById('btn-monitor-history').addEventListener('click', () => navigateTo('history'));
document.getElementById('nav-jadwal').addEventListener('click', () => navigateTo('jadwal'));
document.getElementById('nav-pic-data').addEventListener('click', () => navigateTo('pic-data'));
document.getElementById('nav-absensi')?.addEventListener('click', () => navigateTo('absensi'));
document.getElementById('nav-uang-kas')?.addEventListener('click', () => navigateTo('uang-kas'));
document.getElementById('nav-bs-edufair')?.addEventListener('click', () => navigateTo('bs-edufair'));
document.getElementById('nav-reguler')?.addEventListener('click', () => navigateTo('reguler'));
document.getElementById('nav-recruitment')?.addEventListener('click', () => navigateTo('recruitment'));
document.getElementById('nav-accounts')?.addEventListener('click', () => {
  if (isMasterUser()) navigateTo('accounts');
});
document.getElementById('nav-member-edufair')?.addEventListener('click', () => navigateTo('my-edufair'));
document.getElementById('nav-member-profile')?.addEventListener('click', () => navigateTo('my-profile'));
document.getElementById('nav-member-attendance')?.addEventListener('click', () => navigateTo('my-attendance'));
document.getElementById('nav-member-uang-kas')?.addEventListener('click', () => navigateTo('my-uang-kas'));
document.getElementById('nav-monitor-mobile')?.addEventListener('click', () => navigateTo('monitor'));
document.getElementById('nav-history-mobile')?.addEventListener('click', () => navigateTo('history'));
document.getElementById('btn-back-monitor').addEventListener('click', () => navigateTo('monitor'));
document.getElementById('btn-close-alert').addEventListener('click', hideGlobalAlert);
const retryLoadBtn = document.getElementById('btn-loading-retry');
if (retryLoadBtn) {
  retryLoadBtn.addEventListener('click', () => window.location.reload());
}
document.getElementById('btn-master-accounts')?.addEventListener('click', () => {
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
    cascadeDraftFrom(idx);
    syncDraftCascadeDom(idx);
  } else if (field === 'startTime') {
    state.draftItems[idx].startTime = target.value;
    if (isValidHHMM(target.value)) {
      cascadeDraftFrom(idx);
      syncDraftCascadeDom(idx);
    }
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
    // Sync downstream rows in-place without rebuilding tbody so <input type="time"> keeps focus for 2-digit minute input
    syncDraftCascadeDom(idx);
  }
});

// Auth buttons
document.getElementById('btn-open-login').addEventListener('click', () => {
  openLoginModal();
});
document.getElementById('btn-empty-login').addEventListener('click', () => {
  openLoginModal();
});

document.getElementById('btn-logout').addEventListener('click', () => {
  const isApplicant = isApplicantUser();
  openConfirm({
    title: isApplicant ? 'Keluar dari akun pendaftar?' : 'Keluar dari Camvis?',
    message: isApplicant
      ? 'Jawaban yang sudah tersimpan tidak hilang. Kamu bisa login lagi kapan saja.'
      : 'Kamu perlu login lagi untuk mengakses modul internal.',
    impacts: isApplicant ? [] : ['Aktivitas logout dicatat di log akun.'],
    okText: 'Keluar',
    cancelText: 'Batal',
    danger: !isApplicant,
    onConfirm: async () => {
      try {
        if (!isApplicantUser()) {
          await logAccountActivity({
            action: 'logout',
            category: 'auth',
            detail: 'Logout manual oleh pengguna'
          });
        }
        await resetSessionState({ accountStatus: 'guest', clearActivity: true, stopIdle: true });
        await signOut(auth);
        showToast('Berhasil keluar.', 'info');
      } catch (err) {
        showToast('Gagal logout: ' + err.message, 'error');
      }
    }
  });
});

// Password visibility toggle on Login Page
const modalLoginToggleBtn = document.getElementById('btn-toggle-login-password');
modalLoginToggleBtn?.addEventListener('mousedown', (e) => {
  e.preventDefault();
});
modalLoginToggleBtn?.addEventListener('click', (e) => {
  e.preventDefault();
  e.stopPropagation();
  const passEl = document.getElementById('login-password');
  const eyeOff = document.getElementById('icon-login-eye-off');
  const eyeOn = document.getElementById('icon-login-eye-on');
  if (!passEl) return;
  const showing = passEl.type === 'text';
  passEl.type = showing ? 'password' : 'text';
  if (eyeOff) eyeOff.classList.toggle('d-none', !showing);
  if (eyeOn) eyeOn.classList.toggle('d-none', showing);
});

// Forgot Password Toggle & Submit (Firebase Auth sendPasswordResetEmail)
document.getElementById('btn-open-forgot-password')?.addEventListener('click', () => {
  showForgotPasswordPane();
});
document.getElementById('btn-back-to-login')?.addEventListener('click', () => {
  showLoginPane();
});
document.getElementById('form-forgot-password')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const emailEl = document.getElementById('forgot-email');
  const errBox = document.getElementById('forgot-error');
  const okBox = document.getElementById('forgot-success');
  const submitBtn = document.getElementById('btn-submit-forgot');
  const email = (emailEl?.value || '').trim();

  if (errBox) {
    errBox.textContent = '';
    errBox.classList.add('d-none');
  }
  if (okBox) {
    okBox.textContent = '';
    okBox.classList.add('d-none');
  }

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    if (errBox) {
      errBox.textContent = 'Masukkan alamat email yang valid terlebih dahulu.';
      errBox.classList.remove('d-none');
    }
    emailEl?.focus();
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Mengirim...';
  }

  try {
    await sendPasswordResetEmail(auth, email);
    const okMsg = `Link reset password telah dikirim ke ${email}. Cek kotak masuk (Inbox) serta folder Spam / Junk jika email belum terlihat.`;
    if (okBox) {
      okBox.textContent = okMsg;
      okBox.classList.remove('d-none');
    }
    showToast('Link reset password dikirim! Cek Inbox & folder Spam/Junk Anda.', 'success');
  } catch (err) {
    let msg = 'Gagal mengirim link reset password. Silakan coba lagi.';
    if (err?.code === 'auth/invalid-email') {
      msg = 'Format alamat email tidak valid.';
    } else if (err?.code === 'auth/user-not-found') {
      msg = 'Email tidak terdaftar di sistem Camvis.';
    } else if (err?.code === 'auth/too-many-requests') {
      msg = 'Terlalu banyak permintaan reset. Coba lagi beberapa menit lagi.';
    } else if (err?.code === 'auth/network-request-failed') {
      msg = 'Koneksi internet bermasalah. Periksa jaringan Anda lalu coba lagi.';
    }
    if (errBox) {
      errBox.textContent = msg;
      errBox.classList.remove('d-none');
    }
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Kirim Link Reset';
    }
  }
});

// Login Form Submit
document.getElementById('form-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = document.getElementById('login-email').value.trim();
  const password = document.getElementById('login-password').value;
  const errBox = document.getElementById('login-error');
  const submitBtn = document.getElementById('btn-submit-login');
  const submitLabel = document.getElementById('btn-submit-login-text');

  errBox.classList.add('d-none');
  submitBtn.disabled = true;
  if (submitLabel) submitLabel.textContent = 'Memproses...';
  else submitBtn.textContent = 'Memproses...';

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
    if (err.code === 'auth/user-not-found') {
      msg = 'Email tidak terdaftar di sistem Camvis.';
    } else if (err.code === 'auth/wrong-password') {
      msg = 'Password yang dimasukkan salah.';
    } else if (err.code === 'auth/invalid-credential') {
      msg = 'Email tidak terdaftar atau password salah.';
    } else if (err.code === 'auth/invalid-email') {
      msg = 'Format alamat email tidak valid.';
    } else if (err.code === 'auth/user-disabled') {
      msg = 'Akun ini dinonaktifkan. Hubungi admin Camvis.';
    } else if (err.code === 'auth/too-many-requests') {
      msg = 'Terlalu banyak percobaan login. Silakan coba beberapa saat lagi.';
    } else if (err.code === 'auth/network-request-failed') {
      msg = 'Koneksi internet bermasalah. Coba lagi.';
    }
    errBox.textContent = msg;
    errBox.classList.remove('d-none');
    try { errBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (_) {}
    showToast(msg, 'error');
  } finally {
    submitBtn.disabled = false;
    if (submitLabel) submitLabel.textContent = 'Masuk';
    else submitBtn.textContent = 'Masuk';
  }
});

// Room Form Submit (Add / Edit + Event Group + Assign PIC + Optional Initial Rundown)
document.getElementById('form-room').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengelola ruangan.')) return;

  const existingId = document.getElementById('room-form-id').value;
  const name = clampText(document.getElementById('room-input-name').value, 120);
  const eventTitle = clampText(document.getElementById('room-input-event').value, 160);
  const rawGroupTitle = document.getElementById('room-input-evg-title')?.value ?? state.roomEventGroupTitle ?? '';
  const groupTitle = clampText(rawGroupTitle, 160) || eventTitle;
  const location = clampText(document.getElementById('room-input-location').value, 120);
  const rawDate = document.getElementById('room-input-date').value || todayISO();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : todayISO();

  if (!name || !eventTitle) return;

  if (!existingId && state.roomEventGroupMode === 'existing' && !state.roomEventGroupId) {
    showToast('Pilih Event Group tujuan terlebih dahulu, atau ubah ke mode Event Baru.', 'warning');
    return;
  }

  if (existingId) {
    try {
      const existingRoom = state.rooms[existingId];
      const { getEarliestItemStartTime, saveEventGroupAndAssignments } = await loadMod('attendance');
      const derivedStartTime = getEarliestItemStartTime(existingRoom) || '';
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
      await saveEventGroupAndAssignments({
        roomId: existingId,
        eventTitle: groupTitle,
        date,
        startTime: derivedStartTime,
        existingRoom
      });
      logAccountActivity({
        action: 'room_edit',
        category: 'rundown',
        detail: `Mengubah informasi ruangan "${name}" (${state.roomAssignDraft.length} PIC di-assign)`,
        target: existingId
      });
      closeRoomForm();
      showToast('Informasi ruangan & assign PIC diperbarui.', 'success');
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

      // Automatically derive start time from earliest rundown session (if any)
      const earliestFromDraft = validRows.length > 0 && isValidHHMM(validRows[0].startTime)
        ? validRows[0].startTime
        : '';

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

      const { saveEventGroupAndAssignments } = await loadMod('attendance');
      await set(newRef, roomPayload);
      await saveEventGroupAndAssignments({
        roomId: newRef.key,
        eventTitle: groupTitle,
        date,
        startTime: earliestFromDraft,
        existingRoom: null
      });
      logAccountActivity({
        action: 'room_create',
        category: 'rundown',
        detail: `Membuat ruangan baru "${name}" (${validRows.length} sesi awal, ${state.roomAssignDraft.length} PIC di-assign)`,
        target: newRef.key
      });
      state.draftItems = [];
      closeRoomForm();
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

// Decline Attendance, Rename Event Group, Change Password & Edit Event Assign Modal Handlers
document.getElementById('form-decline-attendance')?.addEventListener('submit', (e) => {
  e.preventDefault();
  loadMod('attendance').then((m) => m.submitDeclineAttendance());
});
document.getElementById('form-rename-event-group')?.addEventListener('submit', (e) => {
  e.preventDefault();
  loadMod('attendance').then((m) => m.submitRenameEventGroup());
});
document.getElementById('form-change-password')?.addEventListener('submit', (e) => {
  e.preventDefault();
  loadMod('memberPortal').then((m) => m.submitChangePasswordForm(e));
});
document.getElementById('btn-save-edit-event-assign')?.addEventListener('click', () => {
  loadMod('attendance').then((m) => m.submitEditEventAssignModal());
});
document.getElementById('form-edit-fee-late')?.addEventListener('submit', (e) => {
  e.preventDefault();
  loadMod('attendance').then((m) => m.submitEditFeeLateForm());
});
document.getElementById('edit-fee-late-fee')?.addEventListener('input', () => {
  loadMod('attendance').then((m) => m.updateEditFeeLatePreview());
});
document.getElementById('edit-fee-late-minutes')?.addEventListener('input', () => {
  loadMod('attendance').then((m) => m.updateEditFeeLatePreview());
});

// Event Group selector & Assign PIC search delegation (inside modal-room & modal-edit-event-assign)
document.addEventListener('change', (e) => {
  const target = e.target;
  if (!target) return;
  if (target.id === 'room-input-evg-select') {
    const val = target.value || '';
    loadMod('attendance').then((m) => m.applyEventGroupSelectionToRoomModal(val));
  }
});

document.addEventListener('input', (e) => {
  const target = e.target;
  if (!target) return;
  if (target.id === 'room-input-evg-title') {
    state.roomEventGroupTitle = target.value;
    return;
  }
  if (target.dataset?.assignSearch) {
    const scope = target.dataset.assignSearch;
    state.roomAssignSearch = target.value;
    const pos = target.selectionStart;
    loadMod('attendance').then((m) => {
      m.rerenderAssignWidget(scope);
      const restored = document.getElementById(`assign-pic-search-${scope}`);
      if (restored) {
        restored.focus();
        if (typeof pos === 'number') restored.setSelectionRange(pos, pos);
      }
    });
  }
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
        loadMod('attendance').then((m) => m.syncEventGroupStartTimeFromRoom(roomId));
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
        loadMod('attendance').then((m) => m.syncEventGroupStartTimeFromRoom(roomId));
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
document.getElementById('btn-import-draft')?.addEventListener('click', () => {
  loadMod('ai').then((m) => m.openImportModal('draft'));
});
document.getElementById('btn-import-room')?.addEventListener('click', () => {
  loadMod('ai').then((m) => m.openImportModal('room'));
});
document.getElementById('btn-export-history-csv').addEventListener('click', () => {
  if (state.historyDetailRoomId) {
    loadMod('history').then((m) => m.exportHistoryCSV(state.historyDetailRoomId));
  }
});

document.getElementById('btn-scroll-active').addEventListener('click', () => {
  const desktopRow = document.getElementById('active-cue-row');
  const mobileCard = document.querySelector('#room-rundown-cards-mobile [data-active-cue="1"]');
  const target = (desktopRow && desktopRow.offsetParent !== null) ? desktopRow : (mobileCard || desktopRow);
  if (target) {
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } else {
    showToast('Belum ada sesi aktif di ruangan ini.', 'info');
  }
});

// Confirm Modal Buttons
document.getElementById('btn-confirm-cancel')?.addEventListener('click', closeConfirmModal);
document.getElementById('btn-confirm-close')?.addEventListener('click', closeConfirmModal);
document.getElementById('confirm-type-input')?.addEventListener('input', (e) => {
  const okBtn = document.getElementById('btn-confirm-ok');
  if (!okBtn || !state._confirmExpected) return;
  okBtn.disabled = e.target.value.trim() !== state._confirmExpected;
});
document.getElementById('btn-confirm-ok')?.addEventListener('click', async () => {
  const okBtn = document.getElementById('btn-confirm-ok');
  const cancelBtn = document.getElementById('btn-confirm-cancel');
  if (okBtn?.disabled) return;
  if (state._confirmExpected) {
    const typed = (document.getElementById('confirm-type-input')?.value || '').trim();
    if (typed !== state._confirmExpected) return;
  }
  const cb = state.confirmCallback;
  state.confirmCallback = null;
  const prevLabel = okBtn ? okBtn.textContent : '';
  if (okBtn) {
    okBtn.disabled = true;
    okBtn.textContent = 'Memproses...';
  }
  if (cancelBtn) cancelBtn.disabled = true;
  try {
    if (typeof cb === 'function') await cb();
  } finally {
    if (okBtn) {
      okBtn.disabled = false;
      okBtn.textContent = prevLabel || 'Ya, Lanjutkan';
    }
    if (cancelBtn) cancelBtn.disabled = false;
    closeConfirmModal();
  }
});

// Global Ctrl+V / Cmd+V Paste Listener (Bulk PIC Import, PIC Profile Photo, Import Rundown)
document.addEventListener('paste', (e) => {
  const picBulkModal = document.getElementById('modal-pic-bulk');
  const isPicBulkOpen = picBulkModal && !picBulkModal.classList.contains('d-none');

  if (state.isAdmin && isPicBulkOpen) {
    if (modCache.picImport?.handlePicBulkPaste(e)) return;
  }

  const picCropModal = document.getElementById('modal-pic-crop');
  const picFormModal = document.getElementById('modal-pic-form');
  const isPicPickerOpen = picCropModal && !picCropModal.classList.contains('d-none') && state.picCropMode === 'picker';
  const isPicFormOpen = picFormModal && !picFormModal.classList.contains('d-none') && picCropModal && picCropModal.classList.contains('d-none');

  if (state.isAdmin && state.picEditDraft && (isPicPickerOpen || isPicFormOpen)) {
    const activeTag = document.activeElement?.tagName;
    if (!(isPicFormOpen && (activeTag === 'INPUT' || activeTag === 'TEXTAREA'))) {
      const pastedImg = extractClipboardImageFile(e.clipboardData, 'pic-photo-paste');
      if (pastedImg) {
        e.preventDefault();
        callIfLoaded('pic', 'syncPicDraftFromDom');
        loadMod('cropper').then((m) => m.openPicCropModal(pastedImg));
        return;
      }
      if (isPicPickerOpen) {
        e.preventDefault();
        showToast('Clipboard tidak berisi gambar. Salin foto/screenshot terlebih dahulu.', 'error');
        return;
      }
    }
  }

  const modalEl = document.getElementById('modal-import');
  if (modalEl && !modalEl.classList.contains('d-none')) {
    modCache.ai?.handleImportPaste(e, extractClipboardImageFile);
  }
});

// Generic Modal Close buttons, Mini Calendar & Major Filter outside click & delegated dynamic actions
document.addEventListener('click', (e) => {
  // Close mini calendar popup directly without rebuilding focused inputs
  if (state.jadwalCalendarOpen && !e.target.closest('#jadwal-mini-calendar') && !e.target.closest('#btn-jadwal-calendar')) {
    state.jadwalCalendarOpen = false;
    const calEl = document.getElementById('jadwal-mini-calendar');
    if (calEl) calEl.remove();
    const calBtn = document.getElementById('btn-jadwal-calendar');
    if (calBtn) calBtn.classList.remove('is-open');
  }

  // Close multi-select Jurusan filter dropdown when clicking outside
  if (state.picMajorDropdownOpen && !e.target.closest('#pic-major-filter-wrap')) {
    state.picMajorDropdownOpen = false;
    callIfLoaded('pic', 'renderPicMajorFilterUI');
  }

  const closeBtn = e.target.closest('[data-close-modal]');
  if (closeBtn) {
    const modalId = closeBtn.dataset.closeModal;
    closeModal(modalId);
    if (modalId === 'modal-login') resetLoginFormFields();
    if (modalId === 'modal-pic-form') state.picEditDraft = null;
    if (modalId === 'modal-pic-schedule-override') state.picOverrideDraft = null;
    if (modalId === 'modal-edit-fee-late') state.editingFeeLateTarget = null;
    if (modalId === 'modal-pic-bulk') callIfLoaded('picImport', 'closePicBulkModal');
    return;
  }

  if (e.target.classList.contains('modal-backdrop')) {
    if (e.target.id === 'modal-add-account') {
      callIfLoaded('accounts', 'closeAddAccountModal');
      return;
    }
    if (e.target.id === 'modal-bulk-accounts') {
      callIfLoaded('accounts', 'closeBulkAccountsModal');
      return;
    }
    if (e.target.id === 'modal-pic-crop') {
      callIfLoaded('cropper', 'closePicCropModal');
      return;
    }
    if (e.target.id === 'modal-pic-bulk') {
      callIfLoaded('picImport', 'closePicBulkModal');
      return;
    }
    if (e.target.dataset.recBackdrop === '1') {
      callIfLoaded('recruitment', 'closeRecruitmentModal');
      const recRoot = document.getElementById('rec-modal-root');
      if (recRoot) recRoot.innerHTML = '';
      return;
    }
    if (e.target.dataset.fbBackdrop === '1') {
      const fbRoot = document.getElementById('fb-editor-modal-root');
      if (fbRoot) fbRoot.innerHTML = '';
      return;
    }
    if (e.target.dataset.applyBackdrop === '1') {
      const applyRoot = document.getElementById('apply-modal-root');
      if (applyRoot) applyRoot.innerHTML = '';
      return;
    }
    if (e.target.id === 'modal-confirm') {
      closeConfirmModal();
      return;
    }
    e.target.classList.add('d-none');
    if (e.target.id === 'modal-login') resetLoginFormFields();
    if (e.target.id === 'modal-pic-form') state.picEditDraft = null;
    if (e.target.id === 'modal-pic-schedule-override') state.picOverrideDraft = null;
    if (e.target.id === 'modal-edit-fee-late') state.editingFeeLateTarget = null;
    return;
  }

  // Delegated dynamic actions
  const actionEl = e.target.closest('[data-action]');
  if (!actionEl) return;

  const action = actionEl.dataset.action;
  const roomId = actionEl.dataset.roomId || state.selectedRoomId;
  const itemId = actionEl.dataset.itemId;
  const picId = actionEl.dataset.picId || state.selectedPicId;

  if (
    action.startsWith('absensi-') ||
    action.startsWith('picfee-') ||
    action.startsWith('member-att-') ||
    action.startsWith('extra-att-') ||
    action.startsWith('room-evg-') ||
    action.startsWith('assign-') ||
    action.startsWith('kas-')
  ) {
    loadMod('attendance').then((m) => m.handleAttendanceAction(action, actionEl));
    return;
  }

  if (action.startsWith('reguler-')) {
    loadMod('pic').then((m) => m.handleRegulerAction(action, actionEl));
    return;
  }

  if (action.startsWith('edufair-')) {
    loadMod('edufair').then((m) => m.handleEdufairAction(action, actionEl));
    return;
  }

  if (action.startsWith('rec-')) {
    if (modCache.recruitment) {
      modCache.recruitment.handleRecruitmentAction(action, actionEl);
    } else {
      loadMod('recruitment').then((m) => m.handleRecruitmentAction(action, actionEl));
    }
    return;
  }

  if (action.startsWith('fb-')) {
    loadMod('formBuilder').then((m) => m.handleFormBuilderAction(action, actionEl));
    return;
  }

  if (action.startsWith('apply-')) {
    loadMod('applicantPortal').then((m) => m.handleApplicantAction(action, actionEl));
    return;
  }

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
      if (isMasterUser()) loadMod('accounts').then((m) => m.openAddAccountModal());
      break;
    case 'close-add-account':
      callIfLoaded('accounts', 'closeAddAccountModal');
      break;
    case 'open-bulk-accounts':
      if (isMasterUser()) loadMod('accounts').then((m) => m.openBulkAccountsModal());
      break;
    case 'close-bulk-accounts':
      callIfLoaded('accounts', 'closeBulkAccountsModal');
      break;
    case 'run-bulk-accounts':
      if (isMasterUser()) loadMod('accounts').then((m) => m.runBulkCreateAccounts());
      break;
    case 'sync-pic-accounts':
      if (isMasterUser()) loadMod('accounts').then((m) => m.syncPicAccountsByStudentEmail());
      break;
    case 'accounts-role-filter':
      if (isMasterUser()) {
        state.accountRoleFilter = actionEl.dataset.role || 'all';
        state.accountsVisibleLimit = 40;
        loadMod('accounts').then((m) => m.renderAccountsView());
      }
      break;
    case 'bulk-toggle-default-gen':
      if (isMasterUser() && actionEl.dataset.gen) {
        loadMod('accounts').then((m) => m.toggleBulkAccountDefaultGen(actionEl.dataset.gen));
      }
      break;
    case 'add-account-preset':
      if (isMasterUser()) loadMod('accounts').then((m) => m.applyAddAccountPreset(actionEl.dataset.preset));
      break;
    case 'toggle-account-perm':
      if (isMasterUser()) {
        loadMod('accounts').then((m) => m.toggleAccountPermissionSwitch(actionEl.dataset.uid, actionEl.dataset.permKey));
      }
      break;
    case 'toggle-account-status':
      if (isMasterUser()) {
        loadMod('accounts').then((m) => m.confirmToggleAccountStatus(actionEl.dataset.uid, actionEl.dataset.nextStatus));
      }
      break;
    case 'sync-legacy-accounts':
      if (isMasterUser()) loadMod('accounts').then((m) => m.syncLegacyAccountsToDb());
      break;
    case 'account-logs-filter':
      if (isMasterUser()) {
        state.accountLogsFilter = actionEl.dataset.filter || 'all';
        loadMod('accounts').then((m) => m.renderAccountLogsView());
      }
      break;
    // ---- Portal Member (PIC) ----
    case 'member-open-edufair':
      navigateTo('my-edufair');
      break;
    case 'member-open-profile':
      navigateTo('my-profile');
      break;
    case 'member-open-attendance':
      navigateTo('my-attendance');
      break;
    case 'member-open-uang-kas':
      navigateTo('my-uang-kas');
      break;
    case 'member-start-edit':
      loadMod('memberPortal').then((m) => m.startMemberProfileEdit());
      break;
    case 'member-cancel-edit':
      loadMod('memberPortal').then((m) => m.cancelMemberProfileEdit());
      break;
    case 'member-save-profile':
      loadMod('memberPortal').then((m) => m.saveMemberSelfProfile());
      break;
    case 'member-add-slot':
      if (actionEl.dataset.day) loadMod('memberPortal').then((m) => m.addMemberScheduleSlot(actionEl.dataset.day));
      break;
    case 'member-remove-slot':
      if (actionEl.dataset.day) {
        loadMod('memberPortal').then((m) => m.removeMemberScheduleSlot(actionEl.dataset.day, Number(actionEl.dataset.idx)));
      }
      break;
    case 'member-remove-photo':
      loadMod('memberPortal').then((m) => m.removeMemberProfilePhoto());
      break;
    case 'member-open-change-password':
      loadMod('memberPortal').then((m) => m.openChangePasswordModal());
      break;
    case 'workspace-open-monitor':
      navigateTo('monitor');
      break;
    case 'workspace-open-jadwal':
      navigateTo('jadwal');
      break;
    case 'workspace-open-absensi':
    case 'bottom-nav-absensi':
      navigateTo('absensi');
      break;
    case 'add-room-in-group':
      openRoomModal(null, actionEl.dataset.evgId || '');
      break;
    case 'workspace-open-pic-data':
    case 'nav-pic-data':
    case 'bottom-nav-pic-data':
      navigateTo('pic-data');
      break;
    case 'workspace-open-edufair':
      navigateTo('bs-edufair');
      break;
    case 'workspace-open-recruitment':
      navigateTo('recruitment');
      break;
    case 'bottom-nav-monitor':
      navigateTo('monitor');
      break;
    case 'bottom-nav-jadwal':
      navigateTo('jadwal');
      break;
    case 'mobile-menu-sheet-open':
      openMobileMenuSheet();
      break;
    case 'mobile-menu-sheet-close':
      closeMobileMenuSheet();
      break;
    case 'mobile-menu-sheet-nav':
      closeMobileMenuSheet();
      if (actionEl.dataset.route) navigateTo(actionEl.dataset.route);
      break;
    // ---- Modul PIC & Jadwal PIC ----
    case 'cal-toggle': {
      state.jadwalCalendarOpen = !state.jadwalCalendarOpen;
      loadMod('pic').then((m) => {
        if (state.jadwalCalendarOpen) {
          const meta = m.getDayMetaFromISO(state.jadwalDate);
          state.jadwalCalYear = meta.year;
          state.jadwalCalMonth = meta.month;
        }
        m.renderJadwalPicView(true);
      });
      break;
    }
    case 'cal-prev-month': {
      state.jadwalCalMonth -= 1;
      if (state.jadwalCalMonth < 0) {
        state.jadwalCalMonth = 11;
        state.jadwalCalYear -= 1;
      }
      loadMod('pic').then((m) => m.renderJadwalPicView(true));
      break;
    }
    case 'cal-next-month': {
      state.jadwalCalMonth += 1;
      if (state.jadwalCalMonth > 11) {
        state.jadwalCalMonth = 0;
        state.jadwalCalYear += 1;
      }
      loadMod('pic').then((m) => m.renderJadwalPicView(true));
      break;
    }
    case 'cal-today': {
      const todayStr = todayISO();
      loadMod('pic').then((m) => {
        const meta = m.getDayMetaFromISO(todayStr);
        state.jadwalDate = todayStr;
        state.jadwalCalYear = meta.year;
        state.jadwalCalMonth = meta.month;
        state.jadwalCalendarOpen = false;
        m.renderJadwalPicView(true);
      });
      break;
    }
    case 'cal-close': {
      state.jadwalCalendarOpen = false;
      loadMod('pic').then((m) => m.renderJadwalPicView(true));
      break;
    }
    case 'cal-pick-date': {
      const picked = actionEl.dataset.date;
      if (picked) {
        state.jadwalDate = picked;
        state.jadwalCalendarOpen = false;
        loadMod('pic').then((m) => m.renderJadwalPicView(true));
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
      loadMod('pic').then((m) => m.renderJadwalPicView(true));
      break;
    }
    case 'jadwal-filter': {
      state.jadwalStatusFilter = actionEl.dataset.status || 'all';
      loadMod('pic').then((m) => m.renderJadwalPicView(true));
      break;
    }
    case 'pic-major-toggle': {
      state.picMajorDropdownOpen = !state.picMajorDropdownOpen;
      loadMod('pic').then((m) => m.renderPicMajorFilterUI());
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
      loadMod('pic').then((m) => m.renderPicDataView());
      break;
    }
    case 'pic-major-clear': {
      state.picMajorFilter = [];
      loadMod('pic').then((m) => m.renderPicDataView());
      break;
    }
    case 'open-pic-bulk-import':
      loadMod('picImport').then((m) => m.openPicBulkModal());
      break;
    case 'pic-bulk-close':
      callIfLoaded('picImport', 'closePicBulkModal');
      break;
    case 'pic-bulk-remove-row': {
      const bIdx = Number(actionEl.dataset.bulkIdx);
      if (!Number.isNaN(bIdx) && Array.isArray(state.picBulkRows)) {
        state.picBulkRows.splice(bIdx, 1);
        loadMod('picImport').then((m) => m.renderPicBulkModal());
      }
      break;
    }
    case 'pic-bulk-save':
      loadMod('picImport').then((m) => m.savePicBulkImport());
      break;
    case 'open-add-pic':
      loadMod('pic').then((m) => m.openPicFormModal(null));
      break;
    case 'open-edit-pic':
      loadMod('pic').then((m) => m.openPicFormModal(picId));
      break;
    case 'open-pic-detail':
      if (picId) navigateTo('pic-detail', picId);
      break;
    case 'delete-pic':
      if (picId) loadMod('pic').then((m) => m.confirmDeletePic(picId));
      break;
    case 'pic-trigger-photo': {
      if (!state.picEditDraft) break;
      callIfLoaded('pic', 'syncPicDraftFromDom');
      loadMod('cropper').then((m) => m.openPicPhotoPickerModal());
      break;
    }
    case 'pic-photo-browse': {
      const photoInput = document.getElementById('pic-form-photo-input');
      if (photoInput) photoInput.click();
      break;
    }
    case 'pic-photo-paste-clipboard':
      loadMod('cropper').then((m) => m.pastePicPhotoFromClipboard());
      break;
    case 'pic-remove-photo': {
      if (!state.picEditDraft) break;
      loadMod('pic').then((m) => {
        m.syncPicDraftFromDom();
        state.picEditDraft.photoDataUrl = '';
        m.renderPicFormModal();
      });
      break;
    }
    case 'pic-crop-rotate':
      loadMod('cropper').then((m) => m.rotatePicCrop90());
      break;
    case 'pic-crop-reset':
      loadMod('cropper').then((m) => m.resetPicCropTransform());
      break;
    case 'pic-crop-zoom-in':
      if (state.picCropSession) {
        loadMod('cropper').then((m) => m.setPicCropZoom(state.picCropSession.zoom + 0.25, 0, 0));
      }
      break;
    case 'pic-crop-zoom-out':
      if (state.picCropSession) {
        loadMod('cropper').then((m) => m.setPicCropZoom(state.picCropSession.zoom - 0.25, 0, 0));
      }
      break;
    case 'pic-crop-apply':
      loadMod('cropper').then((m) => m.applyPicCrop());
      break;
    case 'pic-crop-cancel':
      callIfLoaded('cropper', 'closePicCropModal');
      break;
    case 'pic-add-slot': {
      if (!state.picEditDraft) break;
      const dayKey = actionEl.dataset.day;
      loadMod('pic').then((m) => {
        m.syncPicDraftFromDom();
        if (dayKey && state.picEditDraft.schedule[dayKey]) {
          const existing = state.picEditDraft.schedule[dayKey];
          existing.push(computeNextSuggestedSlot(existing));
          m.renderPicFormModal();
        }
      });
      break;
    }
    case 'pic-remove-slot': {
      if (!state.picEditDraft) break;
      const dayKey = actionEl.dataset.day;
      const idx = Number(actionEl.dataset.idx);
      loadMod('pic').then((m) => {
        m.syncPicDraftFromDom();
        if (dayKey && state.picEditDraft.schedule[dayKey] && !Number.isNaN(idx)) {
          state.picEditDraft.schedule[dayKey].splice(idx, 1);
          m.renderPicFormModal();
        }
      });
      break;
    }
    case 'pic-save-form':
      loadMod('pic').then((m) => m.savePicForm());
      break;
    case 'pic-override-open':
      loadMod('picOverride').then((m) => m.openPicOverrideModal(actionEl.dataset.picId || picId, actionEl.dataset.overrideId || null));
      break;
    case 'pic-override-delete':
      loadMod('picOverride').then((m) => m.confirmDeletePicOverride(actionEl.dataset.picId || picId, actionEl.dataset.overrideId));
      break;
    case 'pic-override-copy-default':
      loadMod('picOverride').then((m) => m.copyDefaultToPicOverrideDaily());
      break;
    case 'pic-override-add-slot':
      loadMod('picOverride').then((m) => m.addPicOverrideDraftSlot(actionEl.dataset.dateKey || ''));
      break;
    case 'pic-override-remove-slot':
      loadMod('picOverride').then((m) => m.removePicOverrideDraftSlot(Number(actionEl.dataset.idx), actionEl.dataset.dateKey || ''));
      break;
    case 'pic-override-clear-slots':
      loadMod('picOverride').then((m) => m.clearPicOverrideDraftSlots(actionEl.dataset.dateKey || ''));
      break;
    case 'pic-override-save':
      loadMod('picOverride').then((m) => m.savePicOverrideForm());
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
    case 'close-room-form':
      closeRoomForm();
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
        loadMod('ai').then((m) => m.renderImportPreviewRows());
      }
      break;
    }
    case 'history-load-more':
      loadMod('history').then((m) => m.loadMoreHistory());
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
      loadMod('history').then((m) => {
        m.renderHistoryDetailModal(roomId);
        openModal('modal-history-detail');
      });
      break;
    case 'restore-room':
      loadMod('history').then((m) => m.restoreHistoryRoom(roomId));
      break;
    case 'purge-history-room':
      loadMod('history').then((m) => m.confirmPurgeHistoryRoom(roomId));
      break;
  }
});

// Keyboard Shortcuts: ESC closes top-most modal/sheet, Shift + ArrowLeft/ArrowRight triggers Prev/Next Cue, / focuses search, ? shows help
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const mobileSheetRoot = document.getElementById('mobile-menu-sheet-root');
    if (mobileSheetRoot && mobileSheetRoot.firstElementChild) {
      closeMobileMenuSheet();
      return;
    }
    if (state.jadwalCalendarOpen) {
      state.jadwalCalendarOpen = false;
      loadMod('pic').then((m) => m.renderJadwalPicView());
      return;
    }
    if (state.picMajorDropdownOpen) {
      state.picMajorDropdownOpen = false;
      callIfLoaded('pic', 'renderPicMajorFilterUI');
      return;
    }
    if (!document.getElementById('modal-confirm').classList.contains('d-none')) {
      closeConfirmModal();
      return;
    }
    if (document.getElementById('modal-bulk-accounts')) {
      callIfLoaded('accounts', 'closeBulkAccountsModal');
      return;
    }
    if (document.getElementById('modal-add-account')) {
      callIfLoaded('accounts', 'closeAddAccountModal');
      return;
    }
    if (document.getElementById('cv-preview-modal-root')) {
      document.getElementById('cv-preview-modal-root').remove();
      document.body.classList.remove('cv-print-active');
      return;
    }
    const applyRoot = document.getElementById('apply-modal-root');
    if (applyRoot && applyRoot.innerHTML !== '') {
      applyRoot.innerHTML = '';
      return;
    }
    const fbRoot = document.getElementById('fb-editor-modal-root');
    if (fbRoot && fbRoot.innerHTML !== '') {
      fbRoot.innerHTML = '';
      return;
    }
    const recRoot = document.getElementById('rec-modal-root');
    if (recRoot && recRoot.innerHTML !== '') {
      callIfLoaded('recruitment', 'closeRecruitmentModal');
      recRoot.innerHTML = '';
      return;
    }
    if (!document.getElementById('modal-pic-crop').classList.contains('d-none')) {
      callIfLoaded('cropper', 'closePicCropModal');
      return;
    }
    if (!document.getElementById('modal-pic-bulk').classList.contains('d-none')) {
      callIfLoaded('picImport', 'closePicBulkModal');
      return;
    }
    if (!document.getElementById('modal-import').classList.contains('d-none')) {
      closeModal('modal-import');
      return;
    }
    if (!document.getElementById('modal-pic-schedule-override')?.classList.contains('d-none')) {
      state.picOverrideDraft = null;
      closeModal('modal-pic-schedule-override');
      return;
    }
    if (!document.getElementById('modal-edit-fee-late')?.classList.contains('d-none')) {
      state.editingFeeLateTarget = null;
      closeModal('modal-edit-fee-late');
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
    STATIC_MODAL_IDS.filter((id) => id !== 'modal-login' && id !== 'modal-confirm').forEach(closeModal);
    return;
  }
  const isInputFocused = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
  const anyDynamicModalOpen = ['mobile-menu-sheet-root', 'rec-modal-root', 'fb-editor-modal-root', 'apply-modal-root'].some((rid) => {
    const r = document.getElementById(rid);
    return Boolean(r && r.firstElementChild);
  });
  const anyModalOpen = anyDynamicModalOpen ||
    Boolean(document.getElementById('modal-add-account') || document.getElementById('modal-bulk-accounts') || document.getElementById('cv-preview-modal-root')) ||
    STATIC_MODAL_IDS.some((id) => {
      const el = document.getElementById(id);
      return el && !el.classList.contains('d-none');
    });

  if (isInputFocused || anyModalOpen) return;

  if (e.shiftKey && e.key === 'ArrowRight' && hasPermission('roomsWrite') && state.view === 'room' && state.selectedRoomId) {
    e.preventDefault();
    triggerNextCue(state.selectedRoomId);
    return;
  }
  if (e.shiftKey && e.key === 'ArrowLeft' && hasPermission('roomsWrite') && state.view === 'room' && state.selectedRoomId) {
    e.preventDefault();
    triggerPrevCue(state.selectedRoomId);
    return;
  }
  if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const candidates = ['rec-search', 'rec-search-mobile', 'rec-sel-search', 'history-search', 'pic-search', 'accounts-search'];
    const targetInput = candidates
      .map((id) => document.getElementById(id))
      .find((el) => el && el.offsetParent !== null);
    if (targetInput) {
      e.preventDefault();
      targetInput.focus();
      targetInput.select?.();
    }
    return;
  }
  if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey && state.view !== 'login' && state.view !== 'daftar') {
    e.preventDefault();
    showToast('Shortcut: Shift + ← / → (Prev/Next Cue), / (Cari), Esc (Tutup modal)', 'info', 5000);
  }
});

// ==================== 12B. UNIVERSAL CUSTOM CALENDAR FOR ALL <input type="date"> ====================
(() => {
  const MONTHS_ID = [
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'
  ];
  let activeInput = null;
  let viewYear = new Date().getFullYear();
  let viewMonth = new Date().getMonth();
  let cleanupPos = null;

  const parseIso = (val) => {
    const m = String(val || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]) - 1;
    const d = Number(m[3]);
    if (!Number.isFinite(y) || mo < 0 || mo > 11 || d < 1 || d > 31) return null;
    return { year: y, month: mo, day: d };
  };

  const closeCustomCal = () => {
    if (cleanupPos) {
      cleanupPos();
      cleanupPos = null;
    }
    const el = document.getElementById('camvis-custom-calendar');
    if (el) el.remove();
    if (activeInput) activeInput.classList.remove('camvis-date-open');
    activeInput = null;
  };

  const positionCustomCal = (calEl, inputEl) => {
    if (!calEl || !calEl.isConnected || !inputEl || !inputEl.isConnected) {
      closeCustomCal();
      return;
    }
    const rect = inputEl.getBoundingClientRect();
    const calW = calEl.offsetWidth || 288;
    const calH = calEl.offsetHeight || 320;
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - calW - 12));
    let top = rect.bottom + 8;
    if (top + calH > window.innerHeight - 12 && rect.top - calH - 8 > 64) {
      top = rect.top - calH - 8;
    } else if (top + calH > window.innerHeight - 12) {
      top = Math.max(64, window.innerHeight - calH - 12);
    }
    calEl.style.left = `${Math.round(left)}px`;
    calEl.style.top = `${Math.round(top)}px`;
  };

  const applyDateToInput = (iso) => {
    const target = activeInput;
    closeCustomCal();
    if (!target || !target.isConnected || target.disabled || target.readOnly) return;
    target.value = iso;
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const renderCustomCal = () => {
    if (!activeInput || !activeInput.isConnected) {
      closeCustomCal();
      return;
    }
    const prev = document.getElementById('camvis-custom-calendar');
    if (prev) prev.remove();

    const todayStr = todayISO();
    const selectedIso = String(activeInput.value || '').trim();
    const firstDow = new Date(viewYear, viewMonth, 1).getDay();
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const cells = [];

    for (let i = 0; i < firstDow; i += 1) {
      cells.push('<span class="h-8"></span>');
    }
    for (let day = 1; day <= daysInMonth; day += 1) {
      const iso = `${viewYear}-${String(viewMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const isSelected = iso === selectedIso;
      const isToday = iso === todayStr;
      const dow = new Date(viewYear, viewMonth, day).getDay();
      let cls = 'h-8 w-8 mx-auto rounded-full text-xs font-bold transition-colors flex items-center justify-center ';
      if (isSelected) {
        cls += 'bg-brand text-slate-950 font-extrabold shadow-md shadow-brand/30';
      } else if (isToday) {
        cls += 'bg-brand/15 text-brand-soft border border-brand/50 hover:bg-brand/25';
      } else if (dow === 0) {
        cls += 'text-slate-500 hover:bg-elevated hover:text-slate-300';
      } else {
        cls += 'text-slate-200 hover:bg-elevated hover:text-white';
      }
      cells.push(`<button type="button" data-ccal="pick" data-date="${iso}" class="${cls}">${day}</button>`);
    }

    const canClear = !activeInput.required && Boolean(selectedIso);
    const curYear = new Date().getFullYear();
    const minYear = Math.min(1950, viewYear);
    const maxYear = Math.max(curYear + 10, viewYear);
    const yearOpts = [];
    for (let y = maxYear; y >= minYear; y -= 1) {
      yearOpts.push(`<option value="${y}" ${y === viewYear ? 'selected' : ''}>${y}</option>`);
    }
    const monthOpts = MONTHS_ID.map(
      (label, idx) => `<option value="${idx}" ${idx === viewMonth ? 'selected' : ''}>${label}</option>`
    ).join('');

    const html = `
      <div id="camvis-custom-calendar" class="fixed z-[85] w-80 max-w-[calc(100vw-24px)] bg-surface border border-line-strong rounded-2xl shadow-2xl p-3.5 space-y-3" role="dialog" aria-label="Pilih Tanggal">
        <div class="flex items-center justify-between gap-1.5">
          <button type="button" data-ccal="prev" class="p-1.5 rounded-lg bg-elevated hover:bg-slate-700 text-slate-200 border border-line transition-colors shrink-0" title="Bulan Sebelumnya" aria-label="Bulan Sebelumnya">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="15 18 9 12 15 6"></polyline></svg>
          </button>
          <div class="flex items-center gap-1.5 flex-1 min-w-0">
            <select data-ccal-month aria-label="Pilih Bulan" class="flex-1 min-w-0 px-2 py-1 rounded-lg bg-canvas border border-line text-xs font-extrabold text-white focus:border-brand focus:outline-none cursor-pointer">
              ${monthOpts}
            </select>
            <select data-ccal-year aria-label="Pilih Tahun" class="w-[74px] shrink-0 px-2 py-1 rounded-lg bg-canvas border border-line text-xs font-extrabold font-mono text-white focus:border-brand focus:outline-none cursor-pointer">
              ${yearOpts.join('')}
            </select>
          </div>
          <button type="button" data-ccal="next" class="p-1.5 rounded-lg bg-elevated hover:bg-slate-700 text-slate-200 border border-line transition-colors shrink-0" title="Bulan Berikutnya" aria-label="Bulan Berikutnya">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="9 18 15 12 9 6"></polyline></svg>
          </button>
        </div>
        <div class="grid grid-cols-7 gap-1 text-center text-[10px] font-bold uppercase text-slate-500">
          <span>Min</span><span>Sen</span><span>Sel</span><span>Rab</span><span>Kam</span><span>Jum</span><span>Sab</span>
        </div>
        <div class="grid grid-cols-7 gap-1 text-center">${cells.join('')}</div>
        <div class="pt-2 border-t border-line flex items-center justify-between gap-2 text-[11px]">
          <div class="flex items-center gap-3">
            <button type="button" data-ccal="today" class="text-brand hover:text-brand-soft font-bold">Hari Ini</button>
            ${canClear ? '<button type="button" data-ccal="clear" class="text-slate-400 hover:text-red-300 font-semibold">Kosongkan</button>' : ''}
          </div>
          <button type="button" data-ccal="close" class="text-slate-400 hover:text-white font-semibold">Tutup</button>
        </div>
      </div>
    `;
    document.body.insertAdjacentHTML('beforeend', html);
    const calEl = document.getElementById('camvis-custom-calendar');
    if (!calEl) return;

    calEl.querySelector('[data-ccal-month]')?.addEventListener('change', (ev) => {
      const nextMo = Number(ev.target.value);
      if (Number.isInteger(nextMo) && nextMo >= 0 && nextMo <= 11) {
        viewMonth = nextMo;
        renderCustomCal();
      }
    });
    calEl.querySelector('[data-ccal-year]')?.addEventListener('change', (ev) => {
      const nextYr = Number(ev.target.value);
      if (Number.isInteger(nextYr) && nextYr >= 1900 && nextYr <= 2200) {
        viewYear = nextYr;
        renderCustomCal();
      }
    });

    const reposition = () => positionCustomCal(calEl, activeInput);
    reposition();
    if (cleanupPos) cleanupPos();
    window.addEventListener('scroll', reposition, { passive: true, capture: true });
    window.addEventListener('resize', reposition, { passive: true });
    cleanupPos = () => {
      window.removeEventListener('scroll', reposition, { capture: true });
      window.removeEventListener('resize', reposition);
    };
  };

  let closedOnMouseDownInput = null;

  const openForInput = (inputEl) => {
    if (!inputEl || inputEl.disabled || inputEl.readOnly) return;
    if (activeInput === inputEl && document.getElementById('camvis-custom-calendar')) {
      closeCustomCal();
      return;
    }
    closeCustomCal();
    activeInput = inputEl;
    activeInput.classList.add('camvis-date-open');
    const parsed = parseIso(inputEl.value) || parseIso(todayISO());
    viewYear = parsed.year;
    viewMonth = parsed.month;
    renderCustomCal();
  };

  document.addEventListener('mousedown', (e) => {
    const inp = e.target?.closest?.('input[type="date"]');
    if (inp && !inp.disabled && !inp.readOnly) {
      e.preventDefault();
      if (activeInput === inp && document.getElementById('camvis-custom-calendar')) {
        closedOnMouseDownInput = inp;
        closeCustomCal();
      } else {
        closedOnMouseDownInput = null;
        openForInput(inp);
      }
    }
  });

  document.addEventListener('click', (e) => {
    const calBtn = e.target?.closest?.('#camvis-custom-calendar [data-ccal]');
    if (calBtn) {
      e.preventDefault();
      e.stopPropagation();
      const act = calBtn.dataset.ccal;
      if (act === 'prev') {
        viewMonth -= 1;
        if (viewMonth < 0) { viewMonth = 11; viewYear -= 1; }
        renderCustomCal();
      } else if (act === 'next') {
        viewMonth += 1;
        if (viewMonth > 11) { viewMonth = 0; viewYear += 1; }
        renderCustomCal();
      } else if (act === 'pick') {
        applyDateToInput(calBtn.dataset.date || '');
      } else if (act === 'today') {
        applyDateToInput(todayISO());
      } else if (act === 'clear') {
        applyDateToInput('');
      } else if (act === 'close') {
        closeCustomCal();
      }
      return;
    }

    const inp = e.target?.closest?.('input[type="date"]');
    if (inp && !inp.disabled && !inp.readOnly) {
      e.preventDefault();
      if (closedOnMouseDownInput === inp) {
        closedOnMouseDownInput = null;
        return;
      }
      if (!document.getElementById('camvis-custom-calendar') || activeInput !== inp) {
        openForInput(inp);
      }
      return;
    }

    if (activeInput && !e.target?.closest?.('#camvis-custom-calendar')) {
      const lbl = e.target?.closest?.('label[for]');
      if (lbl && activeInput.id && lbl.htmlFor === activeInput.id) return;
      closeCustomCal();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activeInput) {
      closeCustomCal();
      return;
    }
    const inp = e.target?.closest?.('input[type="date"]');
    if (inp && !inp.disabled && !inp.readOnly && (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown')) {
      e.preventDefault();
      openForInput(inp);
    }
  });

  window.addEventListener('hashchange', closeCustomCal);
})();

// Lightweight fixed-popover manager for row/card overflow menus (.camvis-row-menu)
(() => {
  const closeOtherMenus = (except = null) => {
    document.querySelectorAll('details.camvis-row-menu[open]').forEach((el) => {
      if (el !== except) el.open = false;
    });
  };

  const positionMenu = (detailsEl) => {
    const summary = detailsEl.querySelector('summary');
    const pop = detailsEl.querySelector('.camvis-row-menu-pop');
    if (!summary || !pop) return;
    const rect = summary.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    pop.style.visibility = 'hidden';
    pop.style.left = '0px';
    pop.style.top = '0px';
    const pw = Math.min(pop.offsetWidth || 180, vw - 24);
    const ph = pop.offsetHeight || 120;
    let left = rect.right - pw;
    if (left < 12) left = 12;
    if (left + pw > vw - 12) left = Math.max(12, vw - pw - 12);
    let top = rect.bottom + 6;
    if (top + ph > vh - 12 && rect.top - ph - 6 >= 12) {
      top = rect.top - ph - 6;
    }
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
    pop.style.visibility = 'visible';
  };

  document.addEventListener('toggle', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLDetailsElement) || !target.classList.contains('camvis-row-menu')) return;
    if (target.open) {
      closeOtherMenus(target);
      requestAnimationFrame(() => positionMenu(target));
    }
  }, true);

  document.addEventListener('click', (e) => {
    const inside = e.target?.closest?.('details.camvis-row-menu');
    if (!inside) {
      closeOtherMenus();
      return;
    }
    if (e.target?.closest?.('.camvis-row-menu-pop button, .camvis-row-menu-pop a')) {
      inside.open = false;
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeOtherMenus();
  });

  window.addEventListener('scroll', () => closeOtherMenus(), { capture: true, passive: true });
  window.addEventListener('resize', () => closeOtherMenus(), { passive: true });
})();

// Start live 1-second timer engine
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
