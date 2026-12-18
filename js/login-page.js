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
import { cvIcon, escapeHtml, serverNow, showToast } from './utils.js';

const STUDENT_EMAIL_RE = /^[^@\s]+@student\.umn\.ac\.id$/i;

let currentPane = 'login'; // 'login' | 'forgot' | 'signup'
let oprecFetchPromise = null;
let onSignupCompleteCb = null;
let pendingLoginError = '';
let authCountdownTimer = null;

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

function stopAuthCountdownTimer() {
  if (authCountdownTimer) {
    clearInterval(authCountdownTimer);
    authCountdownTimer = null;
  }
}

function updateAuthCountdownDom() {
  const viewEl = document.getElementById('view-login');
  if (!viewEl || viewEl.classList.contains('d-none')) {
    stopAuthCountdownTimer();
    return;
  }
  const s = state.publicOprecStatus || {};
  const box = document.getElementById('lp-oprec-countdown');
  if (!box || !s.isOpen || !s.closeAt) return;
  const diff = Math.max(0, Number(s.closeAt) - serverNow());
  if (diff <= 0) {
    // Oprec closed live; update [data-oprec] visibility in place without destroying typed inputs
    syncOprecVisibilityInPlace(false);
    stopAuthCountdownTimer();
    return;
  }
  const d = Math.floor(diff / 86400000);
  const h = Math.floor((diff % 86400000) / 3600000);
  const m = Math.floor((diff % 3600000) / 60000);
  const sec = Math.floor((diff % 60000) / 1000);
  const setTxt = (attr, val) => {
    const el = box.querySelector(`[data-cd="${attr}"]`);
    if (el) el.textContent = String(val).padStart(2, '0');
  };
  setTxt('d', d);
  setTxt('h', h);
  setTxt('m', m);
  setTxt('s', sec);
}

function startAuthCountdownTimer() {
  stopAuthCountdownTimer();
  const s = state.publicOprecStatus || {};
  if (!isPublicOprecOpen() || !s.closeAt) return;
  updateAuthCountdownDom();
  authCountdownTimer = setInterval(updateAuthCountdownDom, 1000);
}

function syncOprecVisibilityInPlace(oprecOpen) {
  const container = document.getElementById('view-login');
  if (!container) return;
  container.querySelectorAll('[data-oprec="open"]').forEach((el) => {
    el.classList.toggle('d-none', !oprecOpen);
  });
  container.querySelectorAll('[data-oprec="closed"]').forEach((el) => {
    el.classList.toggle('d-none', oprecOpen);
  });
}

function brandArtworkSvg() {
  return `
    <svg class="pointer-events-none select-none absolute inset-0 w-full h-full opacity-[0.14]" viewBox="0 0 600 720" fill="none" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <g fill="#F2C94C">
        <rect x="36" y="48" width="6" height="6" rx="1.5" opacity="0.5"/>
        <rect x="54" y="48" width="6" height="6" rx="1.5" opacity="0.25"/>
        <rect x="72" y="48" width="6" height="6" rx="1.5" opacity="0.45"/>
        <rect x="54" y="66" width="6" height="6" rx="1.5" opacity="0.4"/>
        <rect x="492" y="94" width="7" height="7" rx="1.5" opacity="0.45"/>
        <rect x="512" y="94" width="7" height="7" rx="1.5" opacity="0.25"/>
        <rect x="512" y="114" width="7" height="7" rx="1.5" opacity="0.55"/>
        <rect x="532" y="114" width="7" height="7" rx="1.5" opacity="0.3"/>
      </g>
      <g stroke="#FFFFFF" stroke-width="2" opacity="0.35">
        <path d="M410 380 L470 540 L530 380" stroke-linecap="round" stroke-linejoin="round"/>
        <path d="M360 440 A90 90 0 1 0 360 590" stroke-linecap="round"/>
      </g>
      <circle cx="480" cy="560" r="160" stroke="#F2C94C" stroke-width="1.5" stroke-dasharray="6 8" opacity="0.35"/>
    </svg>
  `;
}

function renderLoginPageView({ isDaftarRoute = false, keepPane = false, force = false } = {}) {
  const container = document.getElementById('view-login');
  if (!container) return;

  const oprecOpen = isPublicOprecOpen();
  const s = state.publicOprecStatus || {};
  const rawGen = String(s.gen || '').trim();
  const genLabel = rawGen ? (/^gen\s+/i.test(rawGen) ? rawGen : `Gen ${rawGen}`) : 'Baru';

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

  if (!force && container.dataset.renderedKey === renderKey && container.children.length > 0) {
    syncOprecVisibilityInPlace(oprecOpen);
    startAuthCountdownTimer();
    if (pendingLoginError && currentPane === 'login') {
      showLoginPageError(pendingLoginError, { scroll: false });
    }
    return;
  }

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

  const isCompactMobile = currentPane !== 'login';
  const heroHeadline = currentPane === 'signup'
    ? `Daftar PIC Camvis ${escapeHtml(genLabel)}`
    : 'Campus Visit UMN dalam satu portal.';
  const heroSub = currentPane === 'signup'
    ? 'Siapkan akun pendaftar dengan email @student.umn.ac.id dan lengkapi formulir seleksi kapan saja selama periode dibuka.'
    : 'Kelola rundown acara, jadwal tugas PIC, absensi operasional, serta seleksi Open Recruitment PIC baru.';

  container.dataset.renderedKey = renderKey;
  container.innerHTML = `
    <div class="cv-auth-shell ${isCompactMobile ? 'is-compact-mobile' : ''}">
      <!-- Left / Top Navy Brand Column -->
      <aside class="cv-auth-brand cv-auth-vcut">
        ${brandArtworkSvg()}

        <div class="relative z-10 flex items-center justify-between gap-3">
          <div class="flex items-center gap-3">
            <img src="./icon-512.png" alt="Logo Camvis" class="w-10 h-10 object-contain rounded-xl bg-white/10 p-1 shrink-0" />
            <div>
              <div class="font-display text-lg font-bold tracking-tight text-white">Camvis</div>
              <div class="text-xs font-medium text-white/75">Campus Visit UMN</div>
            </div>
          </div>

          <span data-oprec="open" class="${oprecOpen ? '' : 'd-none'} inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/15 border border-white/20 text-xs font-bold text-[#F2C94C]">
            <span class="w-2 h-2 rounded-full bg-emerald-400 animate-live-dot"></span>
            Oprec Dibuka
          </span>
          <span data-oprec="closed" class="${oprecOpen ? 'd-none' : ''} inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/10 border border-white/15 text-xs font-semibold text-white/80">
            Portal Internal &amp; Pendaftar
          </span>
        </div>

        <div class="cv-auth-hero-copy relative z-10 mt-8 lg:mt-12 space-y-4">
          <h1 class="font-display text-2xl sm:text-3xl font-bold text-white leading-snug">
            ${heroHeadline}
          </h1>
          <p class="text-sm sm:text-base text-white/80 leading-relaxed max-w-md">
            ${heroSub}
          </p>
        </div>

        <div class="cv-auth-countdown relative z-10 mt-8">
          <div data-oprec="open" class="${oprecOpen ? '' : 'd-none'} rounded-2xl bg-white/10 border border-white/15 p-4 space-y-3 max-w-md">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-xs font-bold uppercase tracking-wider text-[#F2C94C]">Open Recruitment ${escapeHtml(genLabel)}</span>
              ${deadlineText ? `<span class="text-xs text-white/80">Tutup ${escapeHtml(deadlineText)}</span>` : ''}
            </div>
            ${s.closeAt ? `
              <div id="lp-oprec-countdown" class="cv-countdown-box">
                <div class="cv-countdown-cell"><div class="cv-countdown-num" data-cd="d">--</div><div class="cv-countdown-unit">Hari</div></div>
                <div class="cv-countdown-cell"><div class="cv-countdown-num" data-cd="h">--</div><div class="cv-countdown-unit">Jam</div></div>
                <div class="cv-countdown-cell"><div class="cv-countdown-num" data-cd="m">--</div><div class="cv-countdown-unit">Menit</div></div>
                <div class="cv-countdown-cell"><div class="cv-countdown-num" data-cd="s">--</div><div class="cv-countdown-unit">Detik</div></div>
              </div>
            ` : '<p class="text-xs text-white/80">Pendaftaran sedang berlangsung. Silakan masuk atau daftar pada formulir berikut.</p>'}
          </div>

          <div data-oprec="closed" class="${oprecOpen ? 'd-none' : ''} rounded-2xl bg-white/10 border border-white/15 p-4 max-w-md">
            <p class="text-xs font-bold uppercase tracking-wider text-[#F2C94C]">Akses Terpadu</p>
            <p class="text-xs text-white/80 mt-1 leading-relaxed">
              Anggota, BPH, admin, dan pendaftar terdaftar dapat masuk langsung ke portal masing-masing.
            </p>
          </div>
        </div>
      </aside>

      <!-- Right White Form Pane (Light-Only) -->
      <div class="cv-auth-form-pane">
        <div class="cv-auth-form-inner space-y-6">
          ${showClosedNotice ? `
            <div data-oprec="closed" class="rounded-xl bg-[#FEF9E7] border border-[#D4AF37]/50 p-4 flex items-start gap-3">
              <span class="text-[#8A6100] mt-0.5">${cvIcon('alertTriangle', 18)}</span>
              <div class="text-xs sm:text-sm text-[#0F172A] leading-relaxed">
                <p class="font-bold text-[#8A6100]">Pendaftaran Open Recruitment sedang ditutup</p>
                <p class="mt-0.5 text-slate-600">Jika kamu sudah memiliki akun pendaftar atau akun internal, silakan masuk di bawah untuk memantau status.</p>
              </div>
            </div>
          ` : ''}

          ${currentPane !== 'forgot' ? `
            <div data-oprec="open" class="${oprecOpen ? '' : 'd-none'} cv-auth-segmented" role="tablist" aria-label="Pilih mode autentikasi">
              <button id="lp-tab-login" type="button" role="tab" aria-selected="${currentPane === 'login' ? 'true' : 'false'}"
                class="cv-auth-seg-btn ${currentPane === 'login' ? 'is-active' : ''}">Masuk</button>
              <button id="lp-tab-signup" type="button" role="tab" aria-selected="${currentPane === 'signup' ? 'true' : 'false'}"
                class="cv-auth-seg-btn ${currentPane === 'signup' ? 'is-active' : ''}">Daftar PIC</button>
            </div>
          ` : ''}

          ${currentPane === 'login' ? renderLoginPaneHtml(oprecOpen, genLabel) : ''}
          ${currentPane === 'forgot' ? renderForgotPaneHtml() : ''}
          ${currentPane === 'signup' ? renderSignupPaneHtml(oprecOpen, genLabel, deadlineText) : ''}

          <p class="text-center text-xs text-slate-500 pt-2">
            &copy; ${new Date().getFullYear()} Campus Visit UMN &middot; Camvis
          </p>
        </div>
      </div>
    </div>
  `;

  bindLoginPageEvents();
  startAuthCountdownTimer();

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

  if (currentPane === 'signup') {
    const phoneInput = document.getElementById('lp-signup-phone');
    if (phoneInput?.value) updatePhoneHint(phoneInput.value);
  }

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
    <span id="${prefix}-eye-off">${cvIcon('eyeOff', 18)}</span>
    <span id="${prefix}-eye-on" class="d-none">${cvIcon('eye', 18)}</span>
  `;
}

function renderLoginPaneHtml(oprecOpen, genLabel) {
  return `
    <div id="lp-login-pane" class="space-y-5">
      <div class="space-y-1">
        <h2 class="font-display text-xl sm:text-2xl font-bold text-[#0F172A]">Masuk ke Akun</h2>
        <p class="text-sm text-slate-600">Gunakan email terdaftar untuk mengakses Camvis.</p>
      </div>

      <form id="lp-form-login" autocomplete="on" novalidate class="space-y-4">
        <div id="lp-login-error" role="alert" aria-live="assertive" class="d-none p-3.5 rounded-xl bg-[#FEF3F2] border border-[#B42318]/30 text-xs sm:text-sm font-semibold text-[#B42318]"></div>

        <div>
          <label for="lp-login-email" class="cv-label">Email</label>
          <input id="lp-login-email" type="email" required autocomplete="email" autocapitalize="off" autocorrect="off" spellcheck="false"
            placeholder="nama@umn.ac.id atau @student.umn.ac.id"
            class="cv-input cv-input-lg" aria-describedby="lp-login-email-err" />
          <p id="lp-login-email-err" class="d-none cv-field-err"></p>
        </div>

        <div>
          <div class="flex items-center justify-between gap-2 mb-1.5">
            <label for="lp-login-password" class="cv-label !mb-0">Password</label>
            <button id="lp-btn-forgot" type="button" class="inline-flex items-center min-h-[44px] sm:min-h-[32px] px-2 -mr-2 text-xs font-bold text-[#013266] hover:underline">
              Lupa Password?
            </button>
          </div>
          <div class="relative flex items-center">
            <input id="lp-login-password" type="password" required autocomplete="current-password"
              placeholder="Masukkan password"
              class="cv-input cv-input-lg pr-12" aria-describedby="lp-login-pass-err" />
            <button id="lp-toggle-pass" type="button" class="cv-btn-icon absolute right-1" aria-label="Tampilkan atau sembunyikan password">
              ${eyeToggleIconsHtml('lp')}
            </button>
          </div>
          <p id="lp-login-pass-err" class="d-none cv-field-err"></p>
        </div>

        <button id="lp-btn-submit-login" type="submit" class="cv-btn cv-btn-primary w-full !min-h-[48px]">
          <span id="lp-btn-submit-login-text">Masuk</span>
          ${cvIcon('chevronRight', 18)}
        </button>
      </form>

      <div data-oprec="open" class="${oprecOpen ? '' : 'd-none'} pt-4 border-t border-slate-200 space-y-2.5 text-center">
        <p class="text-xs text-slate-600">Calon anggota baru belum punya akun?</p>
        <button id="lp-btn-open-signup" type="button" class="cv-btn cv-btn-gold w-full">
          ${cvIcon('userPlus', 18)}
          <span>Daftar sebagai PIC Camvis ${escapeHtml(genLabel)}</span>
        </button>
      </div>
    </div>
  `;
}

function renderForgotPaneHtml() {
  return `
    <div id="lp-forgot-pane" class="space-y-5">
      <div>
        <button id="lp-btn-back-login" type="button" class="cv-btn cv-btn-ghost cv-btn-sm !px-0 text-[#013266]">
          ${cvIcon('arrowLeft', 16)}
          <span>Kembali ke Masuk</span>
        </button>
        <h2 class="font-display text-xl sm:text-2xl font-bold text-[#0F172A] mt-2">Reset Password</h2>
        <p class="text-sm text-slate-600 mt-1">Masukkan email akun terdaftar (termasuk email student pendaftar) untuk menerima tautan reset password.</p>
      </div>

      <form id="lp-form-forgot" autocomplete="off" novalidate class="space-y-4">
        <div id="lp-forgot-error" role="alert" class="d-none p-3.5 rounded-xl bg-[#FEF3F2] border border-[#B42318]/30 text-xs sm:text-sm font-semibold text-[#B42318]"></div>
        <div id="lp-forgot-success" role="status" class="d-none p-3.5 rounded-xl bg-[#ECFDF3] border border-[#0B6B40]/30 text-xs sm:text-sm font-semibold text-[#0B6B40]"></div>

        <div>
          <label for="lp-forgot-email" class="cv-label">Email Akun Terdaftar</label>
          <input id="lp-forgot-email" type="email" required autocomplete="email" autocapitalize="off" autocorrect="off" spellcheck="false"
            placeholder="nama@student.umn.ac.id"
            class="cv-input cv-input-lg" aria-describedby="lp-forgot-email-err" />
          <p id="lp-forgot-email-err" class="d-none cv-field-err"></p>
        </div>

        <button id="lp-btn-submit-forgot" type="submit" class="cv-btn cv-btn-primary w-full !min-h-[48px]">
          <span>Kirim Link Reset</span>
        </button>
      </form>
    </div>
  `;
}

function renderSignupPaneHtml(oprecOpen, genLabel, deadlineText) {
  return `
    <div id="lp-signup-pane" class="space-y-5">
      <div class="space-y-1">
        <h2 class="font-display text-xl sm:text-2xl font-bold text-[#0F172A]">Daftar PIC Camvis ${escapeHtml(genLabel)}</h2>
        <p class="text-sm text-slate-600">
          Gunakan email <strong class="text-[#012750]">@student.umn.ac.id</strong> untuk membuat akun pendaftar.
        </p>
        ${deadlineText ? `<p class="text-xs font-bold text-[#8A6100]">Batas akhir: ${escapeHtml(deadlineText)}</p>` : ''}
      </div>

      <div data-oprec="closed" class="${oprecOpen ? 'd-none' : ''} rounded-xl bg-[#FEF9E7] border border-[#D4AF37]/50 p-4 space-y-2">
        <p class="text-sm font-bold text-[#8A6100]">Pendaftaran Open Recruitment telah ditutup</p>
        <p class="text-xs text-slate-600">Sudah punya akun? Masuk untuk memantau status seleksi kamu.</p>
        <button id="lp-btn-back-login" type="button" class="cv-btn cv-btn-primary cv-btn-sm">Masuk ke Akun</button>
      </div>

      <form id="lp-form-signup" data-oprec="open" autocomplete="off" novalidate class="${oprecOpen ? '' : 'd-none'} space-y-4">
        <div id="lp-signup-error" role="alert" class="d-none p-3.5 rounded-xl bg-[#FEF3F2] border border-[#B42318]/30 text-xs sm:text-sm font-semibold text-[#B42318]"></div>

        <div>
          <label for="lp-signup-email" class="cv-label">Email Student UMN</label>
          <input id="lp-signup-email" type="email" required autocomplete="email" autocapitalize="off" autocorrect="off" spellcheck="false"
            placeholder="nama@student.umn.ac.id"
            class="cv-input cv-input-lg" aria-describedby="lp-signup-email-err" />
          <p id="lp-signup-email-err" class="d-none cv-field-err">Gunakan akun student anda (@student.umn.ac.id)</p>
        </div>

        <div>
          <label for="lp-signup-phone" class="cv-label">No. HP / WhatsApp Aktif</label>
          <input id="lp-signup-phone" type="tel" required inputmode="tel"
            placeholder="08xxxxxxxxxx atau 628xxxxxxxxxx"
            class="cv-input cv-input-lg tnum" aria-describedby="lp-signup-phone-hint lp-signup-phone-err" />
          <p id="lp-signup-phone-hint" class="cv-field-hint">Otomatis diformat menjadi awalan 62 untuk WhatsApp.</p>
          <p id="lp-signup-phone-err" class="d-none cv-field-err"></p>
        </div>

        <div>
          <label for="lp-signup-pass" class="cv-label">Password Baru</label>
          <div class="relative flex items-center">
            <input id="lp-signup-pass" type="password" required minlength="6" autocomplete="new-password"
              placeholder="Minimal 6 karakter"
              class="cv-input cv-input-lg pr-12" aria-describedby="lp-signup-pass-err" />
            <button id="lp-toggle-signup-pass" type="button" class="cv-btn-icon absolute right-1" aria-label="Tampilkan atau sembunyikan password">
              ${eyeToggleIconsHtml('lps')}
            </button>
          </div>
          <p id="lp-signup-pass-err" class="d-none cv-field-err"></p>
        </div>

        <div>
          <label for="lp-signup-pass2" class="cv-label">Konfirmasi Password</label>
          <div class="relative flex items-center">
            <input id="lp-signup-pass2" type="password" required minlength="6" autocomplete="new-password"
              placeholder="Ulangi password"
              class="cv-input cv-input-lg pr-12" aria-describedby="lp-signup-pass2-err" />
            <button id="lp-toggle-signup-pass2" type="button" class="cv-btn-icon absolute right-1" aria-label="Tampilkan atau sembunyikan konfirmasi password">
              ${eyeToggleIconsHtml('lps2')}
            </button>
          </div>
          <p id="lp-signup-pass2-err" class="d-none cv-field-err"></p>
        </div>

        <button id="lp-btn-submit-signup" type="submit" class="cv-btn cv-btn-primary w-full !min-h-[48px]">
          <span>Buat Akun &amp; Mulai Mengisi Form</span>
        </button>
      </form>
    </div>
  `;
}

function setInlineFieldError(inputEl, errEl, msg) {
  if (!inputEl || !errEl) return;
  const hasErr = Boolean(msg);
  errEl.textContent = msg || '';
  errEl.classList.toggle('d-none', !hasErr);
  inputEl.classList.toggle('cv-input-err', hasErr);
  inputEl.setAttribute('aria-invalid', hasErr ? 'true' : 'false');
}

function updatePhoneHint(rawVal) {
  const hintEl = document.getElementById('lp-signup-phone-hint');
  if (!hintEl) return;
  const normalized = normalizePhone62(rawVal);
  hintEl.textContent = normalized
    ? `Format WhatsApp tersimpan: ${normalized}`
    : 'Otomatis diformat menjadi awalan 62 untuk WhatsApp.';
}

function bindPasswordToggle(btnId, inputId, eyePrefix) {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  btn.addEventListener('mousedown', (e) => { e.preventDefault(); });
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

  const goLogin = () => {
    if (window.location.hash === '#daftar') {
      try { window.history.replaceState(null, '', `${window.location.pathname}#login`); } catch (_) {}
    }
    setLoginPagePane('login');
  };
  const goSignup = () => {
    if (!isPublicOprecOpen()) {
      showToast('Pendaftaran sedang ditutup.', 'warning');
      renderLoginPageView({ isDaftarRoute: true });
      return;
    }
    if (window.location.hash !== '#daftar') {
      try { window.history.replaceState(null, '', `${window.location.pathname}#daftar`); } catch (_) {}
    }
    setLoginPagePane('signup');
  };

  document.getElementById('lp-tab-login')?.addEventListener('click', goLogin);
  document.getElementById('lp-tab-signup')?.addEventListener('click', goSignup);
  document.getElementById('lp-btn-open-signup')?.addEventListener('click', goSignup);
  document.getElementById('lp-btn-back-login')?.addEventListener('click', goLogin);

  document.getElementById('lp-btn-forgot')?.addEventListener('click', () => {
    const prefill = document.getElementById('lp-login-email')?.value?.trim() || '';
    setLoginPagePane('forgot');
    const fe = document.getElementById('lp-forgot-email');
    if (fe && prefill) fe.value = prefill;
    fe?.focus();
  });

  // Inline Login Validation
  const loginEmailEl = document.getElementById('lp-login-email');
  const loginEmailErr = document.getElementById('lp-login-email-err');
  const loginPassEl = document.getElementById('lp-login-password');
  const loginPassErr = document.getElementById('lp-login-pass-err');

  loginEmailEl?.addEventListener('blur', () => {
    const val = loginEmailEl.value.trim();
    if (val && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) {
      setInlineFieldError(loginEmailEl, loginEmailErr, 'Format email belum valid.');
    } else {
      setInlineFieldError(loginEmailEl, loginEmailErr, '');
    }
  });
  loginEmailEl?.addEventListener('input', () => setInlineFieldError(loginEmailEl, loginEmailErr, ''));
  loginPassEl?.addEventListener('input', () => setInlineFieldError(loginPassEl, loginPassErr, ''));

  document.getElementById('lp-form-login')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = (loginEmailEl?.value || '').trim();
    const password = loginPassEl?.value || '';
    const errBox = document.getElementById('lp-login-error');
    const btn = document.getElementById('lp-btn-submit-login');
    const btnLabel = document.getElementById('lp-btn-submit-login-text');
    pendingLoginError = '';
    errBox?.classList.add('d-none');

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setInlineFieldError(loginEmailEl, loginEmailErr, 'Masukkan alamat email yang valid.');
      loginEmailEl?.focus();
      return;
    }
    if (!password) {
      setInlineFieldError(loginPassEl, loginPassErr, 'Password wajib diisi.');
      loginPassEl?.focus();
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
      if (btnLabel) btnLabel.textContent = 'Masuk';
    }
  });

  // Forgot Password
  const forgotEmailEl = document.getElementById('lp-forgot-email');
  const forgotEmailErr = document.getElementById('lp-forgot-email-err');
  forgotEmailEl?.addEventListener('blur', () => {
    const val = forgotEmailEl.value.trim();
    setInlineFieldError(
      forgotEmailEl,
      forgotEmailErr,
      val && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val) ? 'Format email belum valid.' : ''
    );
  });

  document.getElementById('lp-form-forgot')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = document.getElementById('lp-forgot-error');
    const okBox = document.getElementById('lp-forgot-success');
    const btn = document.getElementById('lp-btn-submit-forgot');
    const email = (forgotEmailEl?.value || '').trim();
    errBox?.classList.add('d-none');
    okBox?.classList.add('d-none');

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setInlineFieldError(forgotEmailEl, forgotEmailErr, 'Masukkan alamat email yang valid terlebih dahulu.');
      forgotEmailEl?.focus();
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

  // Inline Signup Validation
  const signupEmailEl = document.getElementById('lp-signup-email');
  const signupEmailErr = document.getElementById('lp-signup-email-err');
  const signupPhoneEl = document.getElementById('lp-signup-phone');
  const signupPhoneErr = document.getElementById('lp-signup-phone-err');
  const signupPassEl = document.getElementById('lp-signup-pass');
  const signupPassErr = document.getElementById('lp-signup-pass-err');
  const signupPass2El = document.getElementById('lp-signup-pass2');
  const signupPass2Err = document.getElementById('lp-signup-pass2-err');

  const validateSignupStudentEmail = (showEmpty = false) => {
    const val = (signupEmailEl?.value || '').trim().toLowerCase();
    const invalid = val ? !STUDENT_EMAIL_RE.test(val) : showEmpty;
    setInlineFieldError(
      signupEmailEl,
      signupEmailErr,
      invalid ? 'Gunakan akun student anda (@student.umn.ac.id)' : ''
    );
    return !invalid;
  };
  const validatePhone = (showEmpty = false) => {
    const raw = (signupPhoneEl?.value || '').trim();
    const norm = normalizePhone62(raw);
    const invalid = raw ? norm.length < 10 : showEmpty;
    setInlineFieldError(
      signupPhoneEl,
      signupPhoneErr,
      invalid ? 'Masukkan nomor HP / WhatsApp aktif minimal 10 digit.' : ''
    );
    return !invalid;
  };
  const validatePass = (showEmpty = false) => {
    const p1 = signupPassEl?.value || '';
    const invalid = p1 ? p1.length < 6 : showEmpty;
    setInlineFieldError(signupPassEl, signupPassErr, invalid ? 'Password minimal 6 karakter.' : '');
    return !invalid;
  };
  const validatePass2 = (showEmpty = false) => {
    const p1 = signupPassEl?.value || '';
    const p2 = signupPass2El?.value || '';
    const invalid = (p2 || showEmpty) && p1 !== p2;
    setInlineFieldError(signupPass2El, signupPass2Err, invalid ? 'Konfirmasi password belum cocok.' : '');
    return !invalid;
  };

  signupEmailEl?.addEventListener('input', () => validateSignupStudentEmail(false));
  signupEmailEl?.addEventListener('blur', () => validateSignupStudentEmail(false));
  signupPhoneEl?.addEventListener('input', (e) => {
    updatePhoneHint(e.target.value);
    if (signupPhoneErr && !signupPhoneErr.classList.contains('d-none')) validatePhone(false);
  });
  signupPhoneEl?.addEventListener('blur', () => validatePhone(false));
  signupPassEl?.addEventListener('input', () => {
    validatePass(false);
    if (signupPass2El?.value) validatePass2(false);
  });
  signupPassEl?.addEventListener('blur', () => validatePass(false));
  signupPass2El?.addEventListener('input', () => validatePass2(false));
  signupPass2El?.addEventListener('blur', () => validatePass2(false));

  document.getElementById('lp-form-signup')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = (signupEmailEl?.value || '').trim().toLowerCase();
    const rawPhone = (signupPhoneEl?.value || '').trim();
    const pass = signupPassEl?.value || '';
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

    if (!validateSignupStudentEmail(true)) { signupEmailEl?.focus(); return; }
    if (!validatePhone(true)) { signupPhoneEl?.focus(); return; }
    if (!validatePass(true)) { signupPassEl?.focus(); return; }
    if (!validatePass2(true)) { signupPass2El?.focus(); return; }
    const phone = normalizePhone62(rawPhone);

    if (btn) { btn.disabled = true; btn.textContent = 'Membuat akun...'; }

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
      if (createdUser && !registryWritten) {
        try { await createdUser.delete(); } catch (_) {}
      }
      if (auth.currentUser) {
        try { await signOut(auth); } catch (_) {}
      }
      if (err?.code === 'auth/email-already-in-use') {
        setLoginPagePane('login');
        const nextEmailEl = document.getElementById('lp-login-email');
        if (nextEmailEl) nextEmailEl.value = email;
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
  if (btnLabel) btnLabel.textContent = 'Masuk';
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
