import {
  auth,
  createUserWithEmailAndPassword,
  db,
  get,
  ref,
  sendPasswordResetEmail,
  set,
  signInWithEmailAndPassword,
  signOut
} from './firebase.js';
import { state } from './state.js';
import { escapeHtml, serverNow, showToast } from './utils.js';

const STUDENT_EMAIL_RE = /^[^@\s]+@student\.umn\.ac\.id$/i;

let currentPane = 'login'; // 'login' | 'forgot' | 'signup'
let oprecFetchPromise = null;
let onSignupCompleteCb = null;
let pendingLoginError = '';

const PRESERVED_LOGIN_FIELDS = [
  'lp-login-email',
  'lp-login-password',
  'lp-forgot-email',
  'lp-signup-email',
  'lp-signup-phone',
  'lp-signup-pass',
  'lp-signup-pass2'
];

function formatAuthErrorMessage(err) {
  const code = err?.code || '';
  if (code === 'auth/user-not-found') return 'Email tidak terdaftar di sistem Camvis.';
  if (code === 'auth/wrong-password') return 'Password yang dimasukkan salah.';
  if (code === 'auth/invalid-credential') return 'Email tidak terdaftar atau password salah.';
  if (code === 'auth/invalid-email') return 'Format alamat email tidak valid.';
  if (code === 'auth/user-disabled') return 'Akun ini dinonaktifkan. Hubungi admin Camvis.';
  if (code === 'auth/missing-password') return 'Password wajib diisi.';
  if (code === 'auth/too-many-requests') return 'Terlalu banyak percobaan login. Silakan coba beberapa saat lagi.';
  if (code === 'auth/network-request-failed') return 'Koneksi internet bermasalah. Periksa jaringan lalu coba lagi.';
  return 'Login gagal. Periksa kembali email dan password Anda.';
}

function normalizePhone62(raw) {
  let digits = String(raw || '').replace(/\D+/g, '');
  if (!digits) return '';
  if (digits.startsWith('0')) digits = '62' + digits.slice(1);
  else if (digits.startsWith('8')) digits = '62' + digits;
  return digits.slice(0, 20);
}

function isPublicOprecOpen() {
  const s = state.publicOprecStatus;
  if (!s || !s.activePeriodId || !s.isOpen) return false;
  if (s.closeAt && serverNow() >= Number(s.closeAt)) return false;
  return true;
}

function formatDeadlineReadable(ts) {
  if (!ts) return '';
  try {
    return new Date(Number(ts)).toLocaleString('id-ID', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }) + ' WIB';
  } catch (_) {
    return '';
  }
}

async function fetchPublicOprecStatus(force = false) {
  if (oprecFetchPromise && !force) return oprecFetchPromise;
  oprecFetchPromise = (async () => {
    try {
      const activeSnap = await get(ref(db, 'recruitment/activePeriodId'));
      const activePeriodId = activeSnap.val() || null;
      if (!activePeriodId) {
        state.publicOprecStatus = {
          loaded: true,
          activePeriodId: null,
          name: '',
          gen: '',
          isOpen: false,
          closeAt: null
        };
        return state.publicOprecStatus;
      }
      const [genRes, nameRes, openRes, closeRes] = await Promise.allSettled([
        get(ref(db, `recruitment/periodList/${activePeriodId}/gen`)),
        get(ref(db, `recruitment/periodList/${activePeriodId}/name`)),
        get(ref(db, `recruitment/periods/${activePeriodId}/config/isOpen`)),
        get(ref(db, `recruitment/periods/${activePeriodId}/config/closeAt`))
      ]);
      state.publicOprecStatus = {
        loaded: true,
        activePeriodId,
        gen: genRes.status === 'fulfilled' ? (genRes.value.val() || '') : '',
        name: nameRes.status === 'fulfilled' ? (nameRes.value.val() || '') : '',
        isOpen: openRes.status === 'fulfilled' ? openRes.value.val() === true : false,
        closeAt: closeRes.status === 'fulfilled' ? (closeRes.value.val() || null) : null
      };
    } catch (_) {
      state.publicOprecStatus = {
        loaded: true,
        activePeriodId: null,
        name: '',
        gen: '',
        isOpen: false,
        closeAt: null
      };
    } finally {
      oprecFetchPromise = null;
    }
    return state.publicOprecStatus;
  })();
  return oprecFetchPromise;
}

function setLoginSignupCallback(cb) {
  onSignupCompleteCb = cb;
}

function setLoginPagePane(pane) {
  currentPane = pane;
  pendingLoginError = '';
  renderLoginPageView({ keepPane: true, force: true });
}

function renderLoginPageView({ isDaftarRoute = false, keepPane = false, force = false } = {}) {
  const container = document.getElementById('view-login');
  if (!container) return;

  const oprecOpen = isPublicOprecOpen();
  const s = state.publicOprecStatus || {};
  const genLabel = s.gen || 'Baru';

  if (!keepPane) {
    if (isDaftarRoute) {
      currentPane = oprecOpen ? 'signup' : 'login';
    } else if (currentPane === 'signup' && !oprecOpen) {
      currentPane = 'login';
    }
  }

  const showClosedNotice = isDaftarRoute && s.loaded && !oprecOpen;
  const deadlineText = s.closeAt ? formatDeadlineReadable(s.closeAt) : '';
  const renderKey = `${currentPane}|${oprecOpen ? 1 : 0}|${showClosedNotice ? 1 : 0}|${genLabel}|${deadlineText}`;

  // Skip rebuilding DOM when pane & Oprec state are unchanged so typed values & focus never disappear
  if (!force && container.dataset.renderedKey === renderKey && container.children.length > 0) {
    if (pendingLoginError && currentPane === 'login') {
      showLoginPageError(pendingLoginError, { scroll: false });
    }
    return;
  }

  // Snapshot typed values, visibility types, active error, and focus before any structural re-render
  const savedValues = {};
  const savedTypes = {};
  PRESERVED_LOGIN_FIELDS.forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      savedValues[id] = el.value;
      if (el.type === 'text' || el.type === 'password') savedTypes[id] = el.type;
    }
  });
  const activeErrEl = document.getElementById('lp-login-error');
  const existingErrMsg = (activeErrEl && !activeErrEl.classList.contains('d-none'))
    ? activeErrEl.textContent
    : '';
  const prevFocusId = document.activeElement?.id || '';
  const prevSelStart = typeof document.activeElement?.selectionStart === 'number' ? document.activeElement.selectionStart : null;
  const prevSelEnd = typeof document.activeElement?.selectionEnd === 'number' ? document.activeElement.selectionEnd : null;

  container.dataset.renderedKey = renderKey;
  container.innerHTML = `
    <div class="camvis-login-shell">
      <!-- Mobile Hero -->
      <div class="camvis-login-hero-mobile" aria-hidden="true">
        <img src="./umn-twin-towers.webp?v=5" alt="" class="camvis-login-hero-mobile-img" />
      </div>

      <!-- Desktop Left Hero -->
      <div class="camvis-login-hero-desktop" aria-hidden="true">
        <div class="camvis-login-tower-wrap">
          <div class="camvis-login-tower-aura"></div>
          <img src="./umn-twin-towers.webp?v=5" alt="UMN Twin Towers" class="relative z-10 w-full h-auto object-contain camvis-login-tower-glow" />
        </div>
      </div>

      <!-- Right Card -->
      <div class="camvis-login-card-wrap">
        <div class="camvis-login-card">
          <div class="flex items-center justify-center gap-3 mb-4">
            <img src="./icon-512.png" alt="Logo Camvis" class="camvis-login-logo" />
            <span class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">Camvis</span>
          </div>

          ${showClosedNotice ? `
            <div class="mb-4 p-3.5 rounded-xl bg-amber-500/15 border border-amber-400/45 text-amber-200 text-xs sm:text-sm text-center leading-relaxed">
              <div class="font-bold text-amber-100">Pendaftaran sedang ditutup</div>
              <p class="mt-0.5 text-amber-200/90 text-xs">Jika kamu sudah memiliki akun pendaftar, silakan login di bawah untuk melihat status seleksi &amp; isian form.</p>
            </div>
          ` : ''}

          ${currentPane === 'login' ? renderLoginPaneHtml(oprecOpen, genLabel) : ''}
          ${currentPane === 'forgot' ? renderForgotPaneHtml() : ''}
          ${currentPane === 'signup' ? renderSignupPaneHtml(genLabel, deadlineText) : ''}

          <div class="camvis-login-footer">
            Campus Visit UMN
          </div>
        </div>
      </div>
    </div>
  `;

  bindLoginPageEvents();

  PRESERVED_LOGIN_FIELDS.forEach((id) => {
    const el = document.getElementById(id);
    if (el && savedValues[id]) el.value = savedValues[id];
    if (el && savedTypes[id] === 'text' && el.type === 'password') {
      el.type = 'text';
      const prefix = id === 'lp-login-password' ? 'lp' : (id === 'lp-signup-pass' ? 'lps' : (id === 'lp-signup-pass2' ? 'lps2' : ''));
      if (prefix) {
        document.getElementById(`${prefix}-eye-off`)?.classList.add('d-none');
        document.getElementById(`${prefix}-eye-on`)?.classList.remove('d-none');
      }
    }
  });

  const restoredErr = pendingLoginError || existingErrMsg;
  if (restoredErr && currentPane === 'login') {
    showLoginPageError(restoredErr, { scroll: false });
  }

  if (prevFocusId && PRESERVED_LOGIN_FIELDS.includes(prevFocusId)) {
    const nextFocusEl = document.getElementById(prevFocusId);
    if (nextFocusEl) {
      nextFocusEl.focus();
      if (prevSelStart !== null && prevSelEnd !== null && typeof nextFocusEl.setSelectionRange === 'function') {
        try { nextFocusEl.setSelectionRange(prevSelStart, prevSelEnd); } catch (_) {}
      }
    }
  }
}

function eyeToggleIconsHtml(prefix) {
  return `
    <svg id="${prefix}-eye-off" class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"></path>
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"></path>
      <line x1="1" y1="1" x2="23" y2="23"></line>
    </svg>
    <svg id="${prefix}-eye-on" class="d-none w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
      <circle cx="12" cy="12" r="3"></circle>
    </svg>
  `;
}

function renderLoginPaneHtml(oprecOpen, genLabel) {
  return `
    <div id="lp-login-pane">
      <div class="text-center space-y-1.5 mb-6">
        <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">
          Welcome <span class="text-brand">Back!</span>
        </h1>
        <p class="text-xs sm:text-sm text-slate-300 leading-relaxed">
          Silakan masuk untuk melanjutkan ke Camvis
        </p>
      </div>

      <form id="lp-form-login" autocomplete="on" novalidate class="space-y-4">
        <div id="lp-login-error" role="alert" aria-live="assertive" class="d-none p-3.5 rounded-xl bg-red-950/90 border border-red-500/70 text-xs sm:text-sm font-semibold text-red-100 text-center shadow-lg"></div>

        <div>
          <label for="lp-login-email" class="camvis-sr-only">Email</label>
          <div class="camvis-login-field rounded-xl flex items-center gap-3 px-4 py-3">
            <svg class="w-4 h-4 text-slate-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
              <circle cx="12" cy="7" r="4"></circle>
            </svg>
            <input id="lp-login-email" type="email" required autocomplete="email" autocapitalize="off" autocorrect="off" spellcheck="false"
              placeholder="Email Address"
              class="camvis-login-input text-sm" />
          </div>
        </div>

        <div>
          <label for="lp-login-password" class="camvis-sr-only">Password</label>
          <div class="camvis-login-field rounded-xl flex items-center gap-3 px-4 py-3">
            <svg class="w-4 h-4 text-slate-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
              <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
            </svg>
            <input id="lp-login-password" type="password" required autocomplete="current-password"
              placeholder="Password"
              class="camvis-login-input text-sm" />
            <button id="lp-toggle-pass" type="button" class="camvis-login-eye-btn text-slate-400 hover:text-white transition-colors shrink-0" aria-label="Tampilkan atau sembunyikan password">
              ${eyeToggleIconsHtml('lp')}
            </button>
          </div>
          <div class="flex justify-end mt-1">
            <button id="lp-btn-forgot" type="button" class="camvis-login-forgot-btn inline-flex items-center py-1.5 px-2 rounded-lg text-xs font-semibold text-brand-soft hover:text-white transition-colors">
              Lupa Password?
            </button>
          </div>
        </div>

        <div class="pt-1">
          <button id="lp-btn-submit-login" type="submit"
            class="camvis-login-btn w-full py-3.5 px-5 rounded-xl text-sm font-extrabold tracking-wide flex items-center justify-center gap-1.5">
            <span id="lp-btn-submit-login-text">Login</span>
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="9 18 15 12 9 6"></polyline>
            </svg>
          </button>
        </div>
      </form>

      ${oprecOpen ? `
        <div class="mt-5 pt-4 border-t border-line/70 space-y-2.5 text-center">
          <p class="text-xs text-slate-400">Open Recruitment sedang dibuka!</p>
          <button id="lp-btn-open-signup" type="button"
            class="camvis-login-signup-btn w-full py-3 px-4 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/50 text-emerald-200 hover:text-white text-xs sm:text-sm font-bold transition-colors flex items-center justify-center gap-2">
            <svg class="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
              <circle cx="8.5" cy="7" r="4"></circle>
              <line x1="20" y1="8" x2="20" y2="14"></line>
              <line x1="23" y1="11" x2="17" y2="11"></line>
            </svg>
            <span>Daftar sebagai PIC Camvis ${escapeHtml(genLabel)}</span>
          </button>
        </div>
      ` : ''}
    </div>
  `;
}

function renderForgotPaneHtml() {
  return `
    <div id="lp-forgot-pane">
      <div class="text-center space-y-1.5 mb-5">
        <h2 class="text-xl sm:text-2xl font-extrabold tracking-tight text-white">
          Lupa <span class="text-brand">Password?</span>
        </h2>
        <p class="text-xs sm:text-sm text-slate-300 leading-relaxed">
          Masukkan email akun terdaftar (termasuk email student pendaftar) untuk menerima link reset password.
        </p>
      </div>

      <form id="lp-form-forgot" autocomplete="off" class="space-y-4">
        <div id="lp-forgot-error" class="d-none p-3 rounded-xl bg-red-950/80 border border-red-700 text-xs font-medium text-red-200 text-center"></div>
        <div id="lp-forgot-success" class="d-none p-3.5 rounded-xl bg-emerald-950/75 border border-emerald-500/60 text-xs font-medium text-emerald-200 leading-relaxed text-center"></div>

        <div>
          <label for="lp-forgot-email" class="camvis-sr-only">Email Akun Terdaftar</label>
          <div class="camvis-login-field rounded-xl flex items-center gap-3 px-4 py-3">
            <svg class="w-4 h-4 text-slate-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path>
              <polyline points="22,6 12,13 2,6"></polyline>
            </svg>
            <input id="lp-forgot-email" type="email" required autocomplete="email" autocapitalize="off" autocorrect="off" spellcheck="false"
              placeholder="Email Akun Terdaftar"
              class="camvis-login-input text-sm" />
          </div>
        </div>

        <div class="pt-1 space-y-2.5">
          <button id="lp-btn-submit-forgot" type="submit"
            class="camvis-login-btn w-full py-3.5 px-5 rounded-xl text-sm font-extrabold tracking-wide flex items-center justify-center gap-1.5">
            <span>Kirim Link Reset</span>
          </button>
          <button id="lp-btn-back-login" type="button"
            class="w-full py-2.5 px-4 rounded-xl bg-surface/80 hover:bg-elevated border border-line text-xs font-bold text-slate-300 hover:text-white transition-colors">
            &larr; Kembali ke Login
          </button>
        </div>
      </form>
    </div>
  `;
}

function renderSignupPaneHtml(genLabel, deadlineText) {
  return `
    <div id="lp-signup-pane">
      <div class="text-center space-y-1.5 mb-5">
        <h2 class="text-xl sm:text-2xl font-extrabold tracking-tight text-white">
          Daftar PIC Camvis <span class="text-brand">${escapeHtml(genLabel)}</span>
        </h2>
        <p class="text-xs sm:text-sm text-slate-300 leading-relaxed">
          Buat akun pendaftar dengan email <span class="font-semibold text-white">@student.umn.ac.id</span>.
          ${deadlineText ? `<br/><span class="text-amber-300 font-medium text-xs">Batas akhir: ${escapeHtml(deadlineText)}</span>` : ''}
        </p>
      </div>

      <form id="lp-form-signup" autocomplete="off" class="space-y-3.5">
        <div id="lp-signup-error" class="d-none p-3 rounded-xl bg-red-950/80 border border-red-700 text-xs font-medium text-red-200 text-center"></div>

        <div>
          <label for="lp-signup-email" class="block text-[11px] font-bold uppercase tracking-wider text-slate-300 mb-1.5">Email Student UMN</label>
          <div id="lp-signup-email-wrap" class="camvis-login-field rounded-xl flex items-center gap-3 px-4 py-3">
            <svg class="w-4 h-4 text-slate-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path>
              <polyline points="22,6 12,13 2,6"></polyline>
            </svg>
            <input id="lp-signup-email" type="email" required autocomplete="email" autocapitalize="off" autocorrect="off" spellcheck="false"
              placeholder="nama@student.umn.ac.id"
              class="camvis-login-input text-sm" />
          </div>
          <p id="lp-signup-email-err" class="d-none mt-1.5 text-xs font-semibold text-red-400 camvis-field-error">Gunakan akun student anda (@student.umn.ac.id)</p>
        </div>

        <div>
          <label for="lp-signup-phone" class="block text-[11px] font-bold uppercase tracking-wider text-slate-300 mb-1.5">No. HP / WhatsApp Aktif</label>
          <div class="camvis-login-field rounded-xl flex items-center gap-3 px-4 py-3">
            <svg class="w-4 h-4 text-slate-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"></path>
            </svg>
            <input id="lp-signup-phone" type="tel" required inputmode="tel"
              placeholder="08xxxxxxxxxx"
              class="camvis-login-input text-sm" />
          </div>
        </div>

        <div>
          <label for="lp-signup-pass" class="block text-[11px] font-bold uppercase tracking-wider text-slate-300 mb-1.5">Password Baru</label>
          <div class="camvis-login-field rounded-xl flex items-center gap-3 px-4 py-3">
            <svg class="w-4 h-4 text-slate-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
              <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
            </svg>
            <input id="lp-signup-pass" type="password" required minlength="6" autocomplete="new-password"
              placeholder="Minimal 6 karakter"
              class="camvis-login-input text-sm" />
            <button id="lp-toggle-signup-pass" type="button" class="camvis-login-eye-btn text-slate-400 hover:text-white transition-colors shrink-0" aria-label="Tampilkan atau sembunyikan password">
              ${eyeToggleIconsHtml('lps')}
            </button>
          </div>
        </div>

        <div>
          <label for="lp-signup-pass2" class="block text-[11px] font-bold uppercase tracking-wider text-slate-300 mb-1.5">Konfirmasi Password</label>
          <div class="camvis-login-field rounded-xl flex items-center gap-3 px-4 py-3">
            <svg class="w-4 h-4 text-slate-400 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
              <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
            </svg>
            <input id="lp-signup-pass2" type="password" required minlength="6" autocomplete="new-password"
              placeholder="Ulangi password"
              class="camvis-login-input text-sm" />
            <button id="lp-toggle-signup-pass2" type="button" class="camvis-login-eye-btn text-slate-400 hover:text-white transition-colors shrink-0" aria-label="Tampilkan atau sembunyikan konfirmasi password">
              ${eyeToggleIconsHtml('lps2')}
            </button>
          </div>
        </div>

        <div class="pt-1 space-y-2.5">
          <button id="lp-btn-submit-signup" type="submit"
            class="camvis-login-btn w-full py-3.5 px-5 rounded-xl text-sm font-extrabold tracking-wide flex items-center justify-center gap-1.5">
            <span>Buat Akun &amp; Mulai Mengisi Form</span>
          </button>
          <button id="lp-btn-back-login" type="button"
            class="w-full py-2.5 px-4 rounded-xl bg-surface/80 hover:bg-elevated border border-line text-xs font-bold text-slate-300 hover:text-white transition-colors">
            Sudah punya akun? Login di sini
          </button>
        </div>
      </form>
    </div>
  `;
}

function bindPasswordToggle(btnId, inputId, eyePrefix) {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  // Keep focus inside the password field so mobile keyboard does not dismiss and trigger layout jitter
  btn.addEventListener('mousedown', (e) => {
    e.preventDefault();
  });
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const passEl = document.getElementById(inputId);
    if (!passEl) return;
    const showing = passEl.type === 'text';
    passEl.type = showing ? 'password' : 'text';
    document.getElementById(`${eyePrefix}-eye-off`)?.classList.toggle('d-none', !showing);
    document.getElementById(`${eyePrefix}-eye-on`)?.classList.toggle('d-none', showing);
  });
}

function bindLoginPageEvents() {
  bindPasswordToggle('lp-toggle-pass', 'lp-login-password', 'lp');
  bindPasswordToggle('lp-toggle-signup-pass', 'lp-signup-pass', 'lps');
  bindPasswordToggle('lp-toggle-signup-pass2', 'lp-signup-pass2', 'lps2');

  document.getElementById('lp-btn-forgot')?.addEventListener('click', () => {
    const prefill = document.getElementById('lp-login-email')?.value?.trim() || '';
    setLoginPagePane('forgot');
    const fe = document.getElementById('lp-forgot-email');
    if (fe && prefill) fe.value = prefill;
    fe?.focus();
  });

  document.getElementById('lp-btn-open-signup')?.addEventListener('click', () => {
    if (!isPublicOprecOpen()) {
      showToast('Pendaftaran sedang ditutup.', 'warning');
      renderLoginPageView({ isDaftarRoute: true });
      return;
    }
    if (window.location.hash !== '#daftar') {
      try { window.history.replaceState(null, '', `${window.location.pathname}#daftar`); } catch (_) {}
    }
    setLoginPagePane('signup');
  });

  document.getElementById('lp-btn-back-login')?.addEventListener('click', () => {
    if (window.location.hash === '#daftar') {
      try { window.history.replaceState(null, '', `${window.location.pathname}#login`); } catch (_) {}
    }
    setLoginPagePane('login');
  });

  // Login submit
  document.getElementById('lp-form-login')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = (document.getElementById('lp-login-email')?.value || '').trim();
    const password = document.getElementById('lp-login-password')?.value || '';
    const errBox = document.getElementById('lp-login-error');
    const btn = document.getElementById('lp-btn-submit-login');
    const btnLabel = document.getElementById('lp-btn-submit-login-text');
    pendingLoginError = '';
    if (errBox) errBox.classList.add('d-none');

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      const msg = 'Masukkan alamat email yang valid terlebih dahulu.';
      showLoginPageError(msg);
      showToast(msg, 'error');
      return;
    }
    if (!password) {
      const msg = 'Password wajib diisi.';
      showLoginPageError(msg);
      showToast(msg, 'error');
      return;
    }

    if (btn) btn.disabled = true;
    if (btnLabel) btnLabel.textContent = 'Memproses...';
    try {
      state.justLoggedIn = true;
      await signInWithEmailAndPassword(auth, email, password);
    } catch (err) {
      state.justLoggedIn = false;
      const msg = formatAuthErrorMessage(err);
      showLoginPageError(msg);
      showToast(msg, 'error');
      if (btn) btn.disabled = false;
      if (btnLabel) btnLabel.textContent = 'Login';
    }
  });

  // Forgot password submit
  document.getElementById('lp-form-forgot')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const emailEl = document.getElementById('lp-forgot-email');
    const errBox = document.getElementById('lp-forgot-error');
    const okBox = document.getElementById('lp-forgot-success');
    const btn = document.getElementById('lp-btn-submit-forgot');
    const email = (emailEl?.value || '').trim();
    errBox?.classList.add('d-none');
    okBox?.classList.add('d-none');

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      const msg = 'Masukkan alamat email yang valid terlebih dahulu.';
      if (errBox) {
        errBox.textContent = msg;
        errBox.classList.remove('d-none');
      }
      showToast(msg, 'error');
      return;
    }

    if (btn) { btn.disabled = true; btn.textContent = 'Mengirim...'; }
    try {
      await sendPasswordResetEmail(auth, email);
      if (okBox) {
        okBox.textContent = `Link reset password telah dikirim ke ${email}. Cek Inbox atau folder Spam/Junk.`;
        okBox.classList.remove('d-none');
      }
      showToast('Link reset password dikirim!', 'success');
    } catch (err) {
      let msg = 'Gagal mengirim link reset password. Silakan coba lagi.';
      if (err?.code === 'auth/invalid-email') msg = 'Format alamat email tidak valid.';
      else if (err?.code === 'auth/user-not-found') msg = 'Email tidak terdaftar di sistem Camvis.';
      else if (err?.code === 'auth/too-many-requests') msg = 'Terlalu banyak permintaan reset. Coba beberapa menit lagi.';
      else if (err?.code === 'auth/network-request-failed') msg = 'Koneksi internet bermasalah. Coba lagi.';
      if (errBox) {
        errBox.textContent = msg;
        errBox.classList.remove('d-none');
      }
      showToast(msg, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Kirim Link Reset'; }
    }
  });

  const signupEmailInput = document.getElementById('lp-signup-email');
  const validateSignupStudentEmail = (showWhenEmpty = false) => {
    const val = (signupEmailInput?.value || '').trim().toLowerCase();
    const errEl = document.getElementById('lp-signup-email-err');
    const wrapEl = document.getElementById('lp-signup-email-wrap');
    const invalid = val ? !STUDENT_EMAIL_RE.test(val) : showWhenEmpty;
    if (errEl) errEl.classList.toggle('d-none', !invalid);
    if (wrapEl) wrapEl.classList.toggle('border-red-500', invalid);
    return !invalid;
  };
  signupEmailInput?.addEventListener('input', () => validateSignupStudentEmail(false));
  signupEmailInput?.addEventListener('blur', () => validateSignupStudentEmail(false));

  // Applicant signup submit
  document.getElementById('lp-form-signup')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = (document.getElementById('lp-signup-email')?.value || '').trim().toLowerCase();
    const rawPhone = (document.getElementById('lp-signup-phone')?.value || '').trim();
    const pass = document.getElementById('lp-signup-pass')?.value || '';
    const pass2 = document.getElementById('lp-signup-pass2')?.value || '';
    const errBox = document.getElementById('lp-signup-error');
    const btn = document.getElementById('lp-btn-submit-signup');

    const showErr = (msg) => {
      if (errBox) {
        errBox.textContent = msg;
        errBox.classList.remove('d-none');
        errBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      showToast(msg, 'error');
    };
    errBox?.classList.add('d-none');

    if (!validateSignupStudentEmail(true)) {
      showErr('Gunakan akun student anda (@student.umn.ac.id)');
      signupEmailInput?.focus();
      return;
    }
    const phone = normalizePhone62(rawPhone);
    if (!phone || phone.length < 10) {
      showErr('Masukkan nomor HP / WhatsApp aktif yang valid (min. 10 digit).');
      return;
    }
    if (pass.length < 6) {
      showErr('Password minimal 6 karakter.');
      return;
    }
    if (pass !== pass2) {
      showErr('Konfirmasi password tidak cocok.');
      return;
    }

    if (btn) { btn.disabled = true; btn.textContent = 'Membuat akun...'; }

    // Re-verify Oprec status before creating Auth user
    await fetchPublicOprecStatus(true);
    if (!isPublicOprecOpen()) {
      showErr('Pendaftaran sedang ditutup atau sudah melewati batas waktu.');
      if (btn) { btn.disabled = false; btn.textContent = 'Buat Akun & Mulai Mengisi Form'; }
      return;
    }

    const periodId = state.publicOprecStatus.activePeriodId;
    state.applicantSignupInProgress = true;
    let createdUser = null;
    let registryWritten = false;
    try {
      const cred = await createUserWithEmailAndPassword(auth, email, pass);
      const user = cred.user;
      createdUser = user;
      const now = serverNow();

      // Sequential writes so RTDB rules on applicants/$uid can verify registry/$uid/periodId
      await set(ref(db, `recruitment/registry/${user.uid}`), {
        periodId,
        email,
        createdAt: now
      });
      registryWritten = true;

      let formVersion = 1;
      try {
        const fvSnap = await get(ref(db, `recruitment/periods/${periodId}/config/formVersion`));
        if (typeof fvSnap.val() === 'number' && fvSnap.val() >= 1) formVersion = fvSnap.val();
      } catch (_) {}

      await set(ref(db, `recruitment/periods/${periodId}/applicants/${user.uid}`), {
        email,
        phone,
        fullName: '',
        nim: '',
        major: '',
        createdAt: now,
        lastActiveAt: now,
        status: 'draft',
        progress: {
          completed: {},
          formVersion,
          updatedAt: now
        },
        followUp: {
          status: 'none',
          count: 0
        }
      });

      state.applicantSignupInProgress = false;
      pendingLoginError = '';
      showToast('Akun pendaftar berhasil dibuat! Selamat mengisi form.', 'success');
      if (typeof onSignupCompleteCb === 'function') {
        await onSignupCompleteCb(user);
      }
    } catch (err) {
      state.applicantSignupInProgress = false;
      // Avoid leaving an orphan Auth account if RTDB rejected registry write (e.g. Oprec closed mid-submit)
      if (createdUser && !registryWritten) {
        try { await createdUser.delete(); } catch (_) {}
      }
      if (auth.currentUser) {
        try { await signOut(auth); } catch (_) {}
      }
      if (err?.code === 'auth/email-already-in-use') {
        setLoginPagePane('login');
        const loginEmailEl = document.getElementById('lp-login-email');
        if (loginEmailEl) loginEmailEl.value = email;
        showLoginPageError('Email ini sudah terdaftar. Silakan login menggunakan akun kamu.');
        showToast('Email sudah terdaftar. Silakan login.', 'info');
        return;
      } else if (err?.code === 'auth/weak-password') {
        showErr('Password terlalu lemah. Gunakan minimal 6 karakter.');
      } else if (err?.code === 'PERMISSION_DENIED' || String(err?.message || '').includes('PERMISSION_DENIED')) {
        showErr('Pendaftaran tidak dapat diproses (pendaftaran mungkin sudah ditutup atau akun sudah pernah mendaftar).');
      } else {
        showErr(err?.message || 'Gagal membuat akun pendaftar. Silakan coba lagi.');
      }
      if (btn) { btn.disabled = false; btn.textContent = 'Buat Akun & Mulai Mengisi Form'; }
    }
  });
}

function showLoginPageError(msg, { scroll = true } = {}) {
  pendingLoginError = msg || '';
  const errBox = document.getElementById('lp-login-error');
  if (errBox) {
    if (!msg) {
      errBox.textContent = '';
      errBox.classList.add('d-none');
      return;
    }
    errBox.textContent = msg;
    errBox.classList.remove('d-none');
    if (scroll) {
      try { errBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (_) {}
    }
  }
  const btn = document.getElementById('lp-btn-submit-login');
  const btnLabel = document.getElementById('lp-btn-submit-login-text');
  if (btn) btn.disabled = false;
  if (btnLabel) btnLabel.textContent = 'Login';
}

export {
  STUDENT_EMAIL_RE,
  fetchPublicOprecStatus,
  formatAuthErrorMessage,
  formatDeadlineReadable,
  isPublicOprecOpen,
  normalizePhone62,
  renderLoginPageView,
  setLoginPagePane,
  setLoginSignupCallback,
  showLoginPageError
};
