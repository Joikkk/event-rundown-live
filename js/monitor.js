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
  escapeHtml,
  filterRoomsForCurrentUser,
  formatCountdown,
  formatDateReadable,
  formatDelayDuration,
  formatHHMMSS,
  getActiveRoomList,
  getEffectiveRoomSnapshot,
  getHistoryRoomList,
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
  const canJadwal = hasPermission('picSchedulesRead');
  const canAbsensi = hasPermission('picAttendanceRead');
  const canPics = hasPermission('picsRead');
  const canRecruitment = canAccessRecruitment();
  const hasSelfPortal = canAccessSelfPortal();
  const permSig = `${canJadwal ? 1 : 0}${canAbsensi ? 1 : 0}${canPics ? 1 : 0}${canRecruitment ? 1 : 0}${hasSelfPortal ? 1 : 0}`;
  const totalPics = Object.keys(state.pics || {}).length;
  const picCountEl = document.getElementById('ws-pic-count-pill');
  if (wsEl.dataset.mounted === 'true' && wsEl.dataset.permSig === permSig && wsEl.children.length > 0) {
    if (picCountEl) picCountEl.textContent = `${totalPics} PIC`;
    return;
  }

  const recapTitle = hasSelfPortal ? 'Recap Absen' : 'Absensi PIC';
  const recapDesc = hasSelfPortal
    ? 'Verifikasi kehadiran PIC/BPH, approval, pantau budget event, & kelola status Paid.'
    : 'Verifikasi kehadiran PIC/BPH, pantau budget event, & kelola PIC Fee.';

  wsEl.innerHTML = `
    <div class="min-h-[calc(100vh-11.5rem)] flex items-center py-6 lg:py-8">
      <div class="w-full grid grid-cols-1 lg:grid-cols-12 gap-8 xl:gap-10 items-center">
        <!-- Left Column: Hero, 3 Application Cards & Data PIC Access -->
        <div class="lg:col-span-6 xl:col-span-5 space-y-6">
          <div class="space-y-2.5">
            <div class="space-y-1">
              <div class="text-lg sm:text-xl font-medium text-slate-400">Welcome to</div>
              <h1 class="text-4xl sm:text-5xl font-extrabold tracking-tight text-white leading-[1.1]">
                Camvis <span class="text-brand">Workspace.</span>
              </h1>
            </div>
            <p class="text-sm sm:text-base text-slate-400 pt-1">
              Satu platform untuk seluruh kebutuhan operasional Campus Visit.
            </p>
            <div class="pt-3">
              <div class="w-11 h-[3px] rounded-full bg-brand"></div>
            </div>
          </div>

          <div class="space-y-3.5 max-w-xl">
            <p class="text-sm text-slate-400">Pilih aplikasi yang ingin Anda gunakan.</p>

            <!-- Card 1: Rundown Monitor (Clean, no status badge) -->
            <button type="button" data-action="workspace-open-monitor" class="w-full text-left group bg-surface hover:bg-elevated/80 border border-line hover:border-brand/60 rounded-2xl p-5 flex items-center justify-between gap-4 transition-all duration-200 shadow-sm hover:shadow-[0_10px_30px_rgba(2,195,249,0.10)]">
              <div class="flex items-center gap-4 min-w-0">
                <div class="w-14 h-14 rounded-xl bg-brand/12 border border-brand/25 text-brand flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                  <svg class="w-7 h-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="2" y="3" width="20" height="14" rx="2"></rect>
                    <polyline points="6 10 9.5 10 11 7 13.5 13 15 10 18 10"></polyline>
                    <line x1="8" y1="21" x2="16" y2="21"></line>
                    <line x1="12" y1="17" x2="12" y2="21"></line>
                  </svg>
                </div>
                <div class="min-w-0">
                  <div class="text-base font-bold text-white group-hover:text-brand-soft transition-colors">Rundown Monitor</div>
                  <p class="text-sm text-slate-400 mt-1 leading-relaxed">Pantau dan kelola jalannya rundown kegiatan secara real-time.</p>
                </div>
              </div>
              <svg class="w-5 h-5 text-brand shrink-0 group-hover:translate-x-1 transition-transform" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="9 18 15 12 9 6"></polyline>
              </svg>
            </button>

            ${canJadwal ? `
            <!-- Card 2: Jadwal PIC -->
            <button type="button" data-action="workspace-open-jadwal" class="w-full text-left group bg-surface hover:bg-elevated/80 border border-line hover:border-orange-500/55 rounded-2xl p-5 flex items-center justify-between gap-4 transition-all duration-200 shadow-sm hover:shadow-[0_10px_30px_rgba(251,146,60,0.08)]">
              <div class="flex items-center gap-4 min-w-0">
                <div class="w-14 h-14 rounded-xl bg-orange-500/12 border border-orange-500/25 text-orange-400 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                  <svg class="w-7 h-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
                    <line x1="16" y1="2" x2="16" y2="6"></line>
                    <line x1="8" y1="2" x2="8" y2="6"></line>
                    <line x1="3" y1="10" x2="21" y2="10"></line>
                    <path d="M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01"></path>
                  </svg>
                </div>
                <div class="min-w-0">
                  <div class="flex items-center gap-2 flex-wrap">
                    <span class="text-base font-bold text-white group-hover:text-orange-300 transition-colors">Jadwal PIC</span>
                  </div>
                  <p class="text-sm text-slate-400 mt-1 leading-relaxed">Cek ketersediaan jadwal PIC berdasarkan tanggal &amp; jam acara.</p>
                </div>
              </div>
              <svg class="w-5 h-5 text-brand shrink-0 group-hover:translate-x-1 transition-transform" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="9 18 15 12 9 6"></polyline>
              </svg>
            </button>` : ''}

            ${canAbsensi ? `
            <!-- Card 3: Recap Absen / Absensi PIC & Event Budget (Dalam Pengembangan) -->
            <button type="button" data-action="workspace-open-absensi" class="w-full text-left group bg-surface hover:bg-elevated/80 border border-line hover:border-emerald-500/55 rounded-2xl p-5 flex items-center justify-between gap-4 transition-all duration-200 shadow-sm hover:shadow-[0_10px_30px_rgba(16,185,129,0.08)]">
              <div class="flex items-center gap-4 min-w-0">
                <div class="w-14 h-14 rounded-xl bg-emerald-500/12 border border-emerald-500/25 text-emerald-400 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                  <svg class="w-7 h-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"></path>
                    <rect x="9" y="3" width="6" height="4" rx="1"></rect>
                    <polyline points="9 14 11 16 15 12"></polyline>
                  </svg>
                </div>
                <div class="min-w-0">
                  <div class="flex items-center gap-2 flex-wrap">
                    <span class="text-base font-bold text-white group-hover:text-emerald-300 transition-colors">${recapTitle}</span>
                    <span class="inline-flex items-center px-2 py-0.5 rounded-full bg-orange-500/15 border border-orange-500/35 text-[10px] font-bold uppercase tracking-wider text-orange-300">Dalam Pengembangan</span>
                  </div>
                  <p class="text-sm text-slate-400 mt-1 leading-relaxed">${recapDesc}</p>
                </div>
              </div>
              <svg class="w-5 h-5 text-brand/75 group-hover:text-brand shrink-0 group-hover:translate-x-1 transition-transform" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="9 18 15 12 9 6"></polyline>
              </svg>
            </button>` : ''}

            ${hasSelfPortal ? `
            <!-- Personal Portal Quick Access (BPH & Ca-BPH: Absensi Pribadi + Profil Saya) -->
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
              <button type="button" data-action="member-open-attendance" class="text-left group bg-canvas/90 hover:bg-surface border border-line hover:border-emerald-500/50 rounded-xl px-4 py-3 flex items-center justify-between gap-2.5 transition-all">
                <div class="flex items-center gap-2.5 min-w-0">
                  <div class="w-8 h-8 rounded-lg bg-elevated border border-line-strong text-emerald-400 flex items-center justify-center shrink-0">
                    <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"></path>
                      <rect x="9" y="3" width="6" height="4" rx="1"></rect>
                      <polyline points="9 14 11 16 15 12"></polyline>
                    </svg>
                  </div>
                  <div class="min-w-0">
                    <div class="text-xs sm:text-sm font-bold text-slate-100 group-hover:text-emerald-300 transition-colors">Absensi</div>
                    <div class="text-[11px] text-slate-400 truncate">Kehadiran &amp; fee pribadi</div>
                  </div>
                </div>
                <svg class="w-3.5 h-3.5 text-slate-400 group-hover:text-emerald-300 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><polyline points="9 18 15 12 9 6"></polyline></svg>
              </button>
              <button type="button" data-action="member-open-profile" class="text-left group bg-canvas/90 hover:bg-surface border border-line hover:border-brand/50 rounded-xl px-4 py-3 flex items-center justify-between gap-2.5 transition-all">
                <div class="flex items-center gap-2.5 min-w-0">
                  <div class="w-8 h-8 rounded-lg bg-elevated border border-line-strong text-brand flex items-center justify-center shrink-0">
                    <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
                      <circle cx="12" cy="7" r="4"></circle>
                    </svg>
                  </div>
                  <div class="min-w-0">
                    <div class="text-xs sm:text-sm font-bold text-slate-100 group-hover:text-brand-soft transition-colors">Profil Saya</div>
                    <div class="text-[11px] text-slate-400 truncate">Profil, jadwal &amp; password</div>
                  </div>
                </div>
                <svg class="w-3.5 h-3.5 text-slate-400 group-hover:text-brand shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><polyline points="9 18 15 12 9 6"></polyline></svg>
              </button>
            </div>` : ''}

            ${canAccessEdufair() ? `
            <div class="pt-1">
              <button type="button" data-action="workspace-open-edufair" class="w-full text-left group bg-canvas/90 hover:bg-surface border border-line hover:border-brand/50 rounded-xl px-4 py-3.5 flex items-center justify-between gap-3 transition-all">
                <div class="flex items-center gap-3 min-w-0">
                  <div class="w-9 h-9 rounded-lg bg-elevated border border-line-strong text-brand flex items-center justify-center shrink-0">
                    <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M22 10v6M2 10l10-5 10 5-10 5z"></path>
                      <path d="M6 12v5c3 3 9 3 12 0v-5"></path>
                    </svg>
                  </div>
                  <div class="min-w-0">
                    <div class="text-sm font-bold text-slate-100 group-hover:text-brand-soft transition-colors">Edufair</div>
                    <div class="text-xs text-slate-400 truncate">List Edufair, BS Transport &amp; rekap absensi sekolah</div>
                  </div>
                </div>
                <svg class="w-4 h-4 text-brand group-hover:translate-x-0.5 transition-transform shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="9 18 15 12 9 6"></polyline>
                </svg>
              </button>
            </div>` : ''}

            ${canRecruitment ? `
            <div class="pt-1">
              <button type="button" data-action="workspace-open-recruitment" class="w-full text-left group bg-canvas/90 hover:bg-surface border border-line hover:border-emerald-500/50 rounded-xl px-4 py-3.5 flex items-center justify-between gap-3 transition-all">
                <div class="flex items-center gap-3 min-w-0">
                  <div class="w-9 h-9 rounded-lg bg-elevated border border-line-strong text-emerald-400 flex items-center justify-center shrink-0">
                    <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
                      <circle cx="8.5" cy="7" r="4"></circle>
                      <line x1="20" y1="8" x2="20" y2="14"></line>
                      <line x1="23" y1="11" x2="17" y2="11"></line>
                    </svg>
                  </div>
                  <div class="min-w-0">
                    <div class="text-sm font-bold text-slate-100 group-hover:text-emerald-300 transition-colors">Recruitment (Oprec)</div>
                    <div class="text-xs text-slate-400 truncate">Kelola folder Oprec, form registrasi, progres pendaftar, &amp; follow-up</div>
                  </div>
                </div>
                <svg class="w-4 h-4 text-emerald-400 group-hover:translate-x-0.5 transition-transform shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="9 18 15 12 9 6"></polyline>
                </svg>
              </button>
            </div>` : ''}

            ${canPics ? `
            <!-- Bottom Centralized Master Data Access: Data PIC -->
            <div class="pt-1">
              <button type="button" data-action="workspace-open-pic-data" class="w-full text-left group bg-canvas/90 hover:bg-surface border border-line hover:border-brand/50 rounded-xl px-4 py-3.5 flex items-center justify-between gap-3 transition-all">
                <div class="flex items-center gap-3 min-w-0">
                  <div class="w-9 h-9 rounded-lg bg-elevated border border-line-strong text-brand flex items-center justify-center shrink-0">
                    <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
                      <circle cx="9" cy="7" r="4"></circle>
                      <path d="M23 21v-2a4 4 0 0 0-3-3.87"></path>
                      <path d="M16 3.13a4 4 0 0 1 0 7.75"></path>
                    </svg>
                  </div>
                  <div class="min-w-0">
                    <div class="text-sm font-bold text-slate-100 group-hover:text-brand-soft transition-colors">Data PIC</div>
                    <div class="text-xs text-slate-400 truncate">Kelola master data, kontak, rekening, &amp; jadwal mingguan seluruh PIC</div>
                  </div>
                </div>
                <div class="flex items-center gap-2 shrink-0">
                  <span id="ws-pic-count-pill" class="font-mono text-[11px] font-bold px-2 py-0.5 rounded-md bg-elevated border border-line text-slate-300">${totalPics} PIC</span>
                  <svg class="w-4 h-4 text-brand group-hover:translate-x-0.5 transition-transform" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="9 18 15 12 9 6"></polyline>
                  </svg>
                </div>
              </button>
            </div>` : ''}
          </div>
        </div>

        <!-- Right Column: Enlarged Glowing Cyan UMN Building Blueprint -->
        <div class="lg:col-span-6 xl:col-span-7 flex flex-col items-center justify-center">
          <div class="w-full max-w-[660px] relative select-none" aria-hidden="true">
            <svg viewBox="0 0 600 520" class="w-full h-auto drop-shadow-[0_24px_60px_rgba(2,195,249,0.14)]" fill="none" xmlns="http://www.w3.org/2000/svg">
              <defs>
                <radialGradient id="ws-glow" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stop-color="#02c3f9" stop-opacity="0.16"/>
                  <stop offset="65%" stop-color="#02c3f9" stop-opacity="0.03"/>
                  <stop offset="100%" stop-color="#090B0E" stop-opacity="0"/>
                </radialGradient>
                <radialGradient id="ws-ground" cx="50%" cy="50%" r="50%">
                  <stop offset="0%" stop-color="#02c3f9" stop-opacity="0.22"/>
                  <stop offset="100%" stop-color="#02c3f9" stop-opacity="0"/>
                </radialGradient>
              </defs>

              <!-- Soft Ambient Glow & Orbit Rings -->
              <circle cx="300" cy="260" r="248" fill="url(#ws-glow)"/>
              <circle cx="300" cy="260" r="236" stroke="#1E293B" stroke-width="1" opacity="0.6"/>
              <circle cx="300" cy="260" r="204" stroke="#263345" stroke-width="1.2" stroke-dasharray="4 7" opacity="0.8"/>

              <!-- Subtle Base Reflection Under Towers -->
              <ellipse cx="300" cy="454" rx="205" ry="28" fill="url(#ws-ground)"/>

              <!-- Floating Accent Orbit Dots -->
              <circle cx="164" cy="54" r="3.8" fill="#02c3f9"/>
              <circle cx="434" cy="60" r="3.8" fill="#02c3f9"/>
              <circle cx="64" cy="264" r="3.8" fill="#02c3f9"/>
              <circle cx="536" cy="252" r="3.4" fill="#38BDF8"/>

              <!-- Glowing Cyan UMN Building Blueprint (Enlarged Hero Scale) -->
              <image href="./umn-twin-towers.webp?v=5" x="78" y="28" width="444" height="460" preserveAspectRatio="xMidYMid meet" />

              <!-- Floating Tile 1: Top-Left Cyan Rundown Monitor -->
              <g>
                <rect x="20" y="92" width="78" height="78" rx="18" fill="#0F2635" fill-opacity="0.92" stroke="#02c3f9" stroke-opacity="0.55" stroke-width="1.6"/>
                <rect x="40" y="113" width="38" height="27" rx="5" stroke="#02c3f9" stroke-width="2.3"/>
                <polyline points="46,126.5 52.5,126.5 56,120 60.5,133 64,126.5 71.5,126.5" stroke="#02c3f9" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/>
                <line x1="51" y1="148" x2="67" y2="148" stroke="#02c3f9" stroke-width="2.3" stroke-linecap="round"/>
              </g>

              <!-- Floating Tile 2: Top-Right Orange Jadwal PIC -->
              <g>
                <rect x="476" y="76" width="78" height="78" rx="18" fill="#2A1D13" fill-opacity="0.92" stroke="#FB923C" stroke-opacity="0.55" stroke-width="1.6"/>
                <rect x="498" y="100" width="34" height="32" rx="5" stroke="#FB923C" stroke-width="2.3"/>
                <line x1="507" y1="94" x2="507" y2="104" stroke="#FB923C" stroke-width="2.3" stroke-linecap="round"/>
                <line x1="523" y1="94" x2="523" y2="104" stroke="#FB923C" stroke-width="2.3" stroke-linecap="round"/>
                <line x1="498" y1="110" x2="532" y2="110" stroke="#FB923C" stroke-width="2.1"/>
                <circle cx="507" cy="119" r="1.7" fill="#FB923C"/>
                <circle cx="515" cy="119" r="1.7" fill="#FB923C"/>
                <circle cx="523" cy="119" r="1.7" fill="#FB923C"/>
                <circle cx="507" cy="126" r="1.7" fill="#FB923C"/>
                <circle cx="515" cy="126" r="1.7" fill="#FB923C"/>
              </g>

              <!-- Floating Tile 3: Bottom-Right Emerald Absensi PIC -->
              <g>
                <rect x="502" y="334" width="78" height="78" rx="18" fill="#0F2A21" fill-opacity="0.92" stroke="#34D399" stroke-opacity="0.55" stroke-width="1.6"/>
                <rect x="525" y="355" width="32" height="38" rx="5" stroke="#34D399" stroke-width="2.3"/>
                <rect x="533" y="349" width="16" height="9" rx="3" fill="#0F2A21" stroke="#34D399" stroke-width="2.1"/>
                <polyline points="534,375 539,380.5 549,369.5" stroke="#34D399" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
              </g>
            </svg>
          </div>
        </div>
      </div>
    </div>
  `;
  wsEl.dataset.mounted = 'true';
  wsEl.dataset.permSig = permSig;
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

function openMobileMenuSheet() {
  if (!(state.isAdmin && isMobileOrStandalone())) return;
  const sheetRoot = document.getElementById('mobile-menu-sheet-root');
  if (!sheetRoot) return;
  clearTimeout(mobileMenuSheetCloseTimer);

  const canViewKas = canViewUangKasLedger();
  const hasSelfPortal = canAccessSelfPortal();
  const menuItems = [];

  if (canViewKas) {
    menuItems.push({
      route: 'uang-kas',
      label: 'Uang Kas',
      active: state.view === 'uang-kas',
      icon: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <rect x="2" y="6" width="20" height="12" rx="2"></rect>
        <circle cx="12" cy="12" r="2.5"></circle>
        <path d="M6 12h.01M18 12h.01"></path>
      </svg>`
    });
  }

  if (canAccessEdufair()) {
    menuItems.push({
      route: 'bs-edufair',
      label: 'Edufair',
      active: state.view === 'bs-edufair',
      icon: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M14 22v-4a2 2 0 1 0-4 0v4"></path>
        <path d="m18 10 4 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8l4-2"></path>
        <path d="M18 5v17"></path>
        <path d="m4 6 8-4 8 4"></path>
        <path d="M6 5v17"></path>
        <circle cx="12" cy="9" r="2"></circle>
      </svg>`
    });
  }

  if (canAccessRecruitment()) {
    menuItems.push({
      route: 'recruitment',
      label: 'Recruitment',
      active: state.view === 'recruitment',
      icon: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
        <circle cx="8.5" cy="7" r="4"></circle>
        <line x1="20" y1="8" x2="20" y2="14"></line>
        <line x1="23" y1="11" x2="17" y2="11"></line>
      </svg>`
    });
  }

  if (canViewRegulerRecap()) {
    menuItems.push({
      route: 'reguler',
      label: 'Reguler',
      active: state.view === 'reguler',
      icon: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>
        <line x1="16" y1="2" x2="16" y2="6"></line>
        <line x1="8" y1="2" x2="8" y2="6"></line>
        <line x1="3" y1="10" x2="21" y2="10"></line>
        <path d="m9 16 2 2 4-4"></path>
      </svg>`
    });
  }

  if (hasPermission('picsRead')) {
    menuItems.push({
      route: 'pic-data',
      label: 'Data PIC',
      active: state.view === 'pic-data' || state.view === 'pic-detail',
      icon: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M18 21a8 8 0 0 0-16 0"></path>
        <circle cx="10" cy="8" r="5"></circle>
        <path d="M22 20c0-3.37-2-6.5-4-8a5 5 0 0 0-.45-8.3"></path>
      </svg>`
    });
  }

  if (isMasterUser()) {
    menuItems.push({
      route: 'accounts',
      label: 'Kelola Akun',
      active: state.view === 'accounts' || state.view === 'account-detail' || state.view === 'account-logs',
      icon: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
      </svg>`
    });
  }

  if (hasSelfPortal) {
    menuItems.push({
      route: 'my-attendance',
      label: 'Absensi Saya',
      active: state.view === 'my-attendance',
      icon: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M8 2v4"></path>
        <path d="M16 2v4"></path>
        <rect width="18" height="18" x="3" y="4" rx="2"></rect>
        <path d="M3 10h18"></path>
        <path d="m9 16 2 2 4-4"></path>
      </svg>`
    });
    if (canSubmitOwnUangKasPayment()) {
      menuItems.push({
        route: 'my-uang-kas',
        label: 'Uang Kas Saya',
        active: state.view === 'my-uang-kas',
        icon: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <rect x="2" y="6" width="20" height="12" rx="2"></rect>
          <circle cx="12" cy="12" r="2.5"></circle>
          <path d="M6 12h.01M18 12h.01"></path>
        </svg>`
      });
    }
    menuItems.push({
      route: 'my-profile',
      label: 'Profil Saya',
      active: state.view === 'my-profile',
      icon: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="8" r="5"></circle>
        <path d="M20 21a8 8 0 0 0-16 0"></path>
      </svg>`
    });
  }

  const rowsHtml = menuItems.map((item) => `
    <button type="button" data-action="mobile-menu-sheet-nav" data-route="${item.route}"
      class="camvis-sheet-row${item.active ? ' is-active' : ''}">
      <div class="camvis-sheet-row-left">
        <span class="camvis-sheet-icon-box">
          ${item.icon}
        </span>
        <span class="camvis-sheet-row-label">${item.label}</span>
      </div>
      <svg class="camvis-sheet-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
        <path d="m9 18 6-6-6-6"></path>
      </svg>
    </button>
  `).join('');

  const UI_STYLE_LABELS = {
    glassmorphism: 'Glassmorphism',
    neomorphism: 'Neomorphism',
    claymorphism: 'Claymorphism',
    v1: 'V1 (Klasik)'
  };
  const currentUiStyle = document.documentElement.dataset.uiStyle || 'glassmorphism';
  const currentUiStyleLabel = UI_STYLE_LABELS[currentUiStyle] || 'Glassmorphism';

  const uiStyleRowHtml = `
    <div class="camvis-sheet-divider" aria-hidden="true"></div>
    <button type="button" data-action="open-ui-style-modal"
      class="camvis-sheet-row camvis-sheet-row-uistyle">
      <div class="camvis-sheet-row-left">
        <span class="camvis-sheet-icon-box">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="4" width="18" height="12" rx="2"></rect>
            <path d="M8 20h8"></path>
            <path d="M12 16v4"></path>
          </svg>
        </span>
        <span class="camvis-sheet-row-text">
          <span class="camvis-sheet-row-label">Tampilan UI</span>
          <span class="camvis-sheet-row-sub">${currentUiStyleLabel}</span>
        </span>
      </div>
      <svg class="camvis-sheet-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
        <path d="m9 18 6-6-6-6"></path>
      </svg>
    </button>
  `;

  sheetRoot.innerHTML = `
    <div class="camvis-sheet-root">
      <div data-action="mobile-menu-sheet-close" class="camvis-sheet-backdrop"></div>
      <div data-sheet-panel role="dialog" aria-modal="true" aria-label="Menu Navigasi" class="camvis-sheet-panel">
        <div class="camvis-sheet-header">
          <div class="camvis-sheet-handle"></div>
          <div class="camvis-sheet-header-row">
            <h2 class="camvis-sheet-title">Menu</h2>
            <button type="button" data-action="mobile-menu-sheet-close" aria-label="Tutup Menu" class="camvis-sheet-close">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                <path d="M18 6 6 18"></path>
                <path d="m6 6 12 12"></path>
              </svg>
            </button>
          </div>
        </div>
        <div class="camvis-sheet-list">
          ${rowsHtml}
          ${uiStyleRowHtml}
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
    document.body.classList.remove('pb-24');
    if (toastContainer) {
      toastContainer.classList.remove('bottom-24');
      toastContainer.classList.add('bottom-5');
    }
    return;
  }

  document.body.classList.add('pb-24');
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

  // Unified 4-tab mobile layout for BPH, Ca-BPH, Admin, Master: Monitor | Jadwal | Rekap | Menu (+ Bottom Sheet)
  const compactTabs = [
    {
      action: 'bottom-nav-monitor',
      label: 'Monitor',
      active: isMonitorActive,
      icon: `<svg class="camvis-compact-bnav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="10" r="1"></circle>
        <path d="M22 12v3a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9"></path>
        <path d="M12 17v4"></path>
        <path d="M8 21h8"></path>
        <circle cx="19" cy="5" r="2"></circle>
      </svg>`
    }
  ];

  if (hasPermission('picSchedulesRead')) {
    compactTabs.push({
      action: 'bottom-nav-jadwal',
      label: 'Jadwal',
      active: isJadwalActive,
      icon: `<svg class="camvis-compact-bnav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M8 2v4"></path>
        <path d="M16 2v4"></path>
        <rect width="18" height="18" x="3" y="4" rx="2"></rect>
        <path d="M3 10h18"></path>
        <path d="M8 14h.01"></path>
        <path d="M12 14h.01"></path>
        <path d="M16 14h.01"></path>
        <path d="M8 18h.01"></path>
        <path d="M12 18h.01"></path>
        <path d="M16 18h.01"></path>
      </svg>`
    });
  }

  if (hasPermission('picAttendanceRead')) {
    compactTabs.push({
      action: 'bottom-nav-absensi',
      label: 'Rekap',
      active: isAbsensiActive,
      icon: `<svg class="camvis-compact-bnav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <rect width="8" height="4" x="8" y="2" rx="1" ry="1"></rect>
        <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path>
        <path d="M12 11h4"></path>
        <path d="M12 16h4"></path>
        <path d="M8 11h.01"></path>
        <path d="M8 16h.01"></path>
      </svg>`
    });
  }

  compactTabs.push({
    action: 'mobile-menu-sheet-open',
    label: 'Menu',
    active: isMenuActive,
    icon: `<svg class="camvis-compact-bnav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <rect width="7" height="7" x="3" y="3" rx="1"></rect>
      <rect width="7" height="7" x="14" y="3" rx="1"></rect>
      <rect width="7" height="7" x="14" y="14" rx="1"></rect>
      <rect width="7" height="7" x="3" y="14" rx="1"></rect>
    </svg>`
  });

  const compactHtml = compactTabs.map((t) => `
    <button type="button" data-action="${t.action}" class="camvis-compact-bnav-btn${t.active ? ' is-active' : ''}">
      ${t.icon}
      <span class="camvis-compact-bnav-label">${t.label}</span>
      ${t.active ? '<span class="camvis-compact-bnav-bar"></span>' : ''}
    </button>
  `).join('');

  root.innerHTML = `
    <nav aria-label="Navigasi Bawah" class="camvis-compact-bnav">
      <div class="camvis-compact-bnav-inner" style="grid-template-columns:repeat(${compactTabs.length},minmax(0,1fr));">
        ${compactHtml}
      </div>
    </nav>
  `;
}

function renderMemberMobileBottomNav() {
  const root = document.getElementById('mobile-bottom-nav-root');
  const toastContainer = document.getElementById('toast-container');
  if (!root || !isMemberUser() || !isMobileOrStandalone()) return;

  document.body.classList.add('pb-24');
  if (toastContainer) {
    toastContainer.classList.remove('bottom-5');
    toastContainer.classList.add('bottom-24');
  }

  const isMonitorActive = state.view === 'monitor' || state.view === 'room';
  const isAttendanceActive = state.view === 'my-attendance';
  const isUangKasActive = state.view === 'my-uang-kas';
  const isProfileActive = state.view === 'my-profile';

  root.innerHTML = `
    <nav aria-label="Navigasi Bawah Member" class="fixed bottom-0 inset-x-0 z-40 bg-[#0B0F15]/95 backdrop-blur-lg border-t border-line shadow-[0_-8px_24px_rgba(0,0,0,0.45)]" style="padding-bottom: env(safe-area-inset-bottom, 0px);">
      <div class="max-w-lg mx-auto h-16 px-2" style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));">
        <button type="button" data-action="bottom-nav-monitor" class="relative flex flex-col items-center justify-center gap-1 transition-colors ${isMonitorActive ? 'text-white' : 'text-slate-400 hover:text-slate-200'}">
          ${isMonitorActive ? '<span class="absolute top-0 left-1/2 -translate-x-1/2 w-10 h-[2.5px] rounded-b-full bg-slate-300"></span>' : ''}
          <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2" y="3" width="20" height="14" rx="2"></rect>
            <line x1="8" y1="21" x2="16" y2="21"></line>
            <line x1="12" y1="17" x2="12" y2="21"></line>
          </svg>
          <span class="text-[11px] font-bold tracking-tight">Monitor</span>
        </button>

        <button type="button" data-action="member-open-attendance" class="relative flex flex-col items-center justify-center gap-1 transition-colors ${isAttendanceActive ? 'text-white' : 'text-slate-400 hover:text-slate-200'}">
          ${isAttendanceActive ? '<span class="absolute top-0 left-1/2 -translate-x-1/2 w-10 h-[2.5px] rounded-b-full bg-slate-300"></span>' : ''}
          <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"></path>
            <rect x="9" y="3" width="6" height="4" rx="1"></rect>
            <polyline points="9 14 11 16 15 12"></polyline>
          </svg>
          <span class="text-[11px] font-bold tracking-tight">Absensi</span>
        </button>

        <button type="button" data-action="member-open-uang-kas" class="relative flex flex-col items-center justify-center gap-1 transition-colors ${isUangKasActive ? 'text-white' : 'text-slate-400 hover:text-slate-200'}">
          ${isUangKasActive ? '<span class="absolute top-0 left-1/2 -translate-x-1/2 w-10 h-[2.5px] rounded-b-full bg-slate-300"></span>' : ''}
          <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2" y="6" width="20" height="12" rx="2"></rect>
            <circle cx="12" cy="12" r="2.5"></circle>
            <path d="M6 12h.01M18 12h.01"></path>
          </svg>
          <span class="text-[11px] font-bold tracking-tight">Uang Kas</span>
        </button>

        <button type="button" data-action="member-open-profile" class="relative flex flex-col items-center justify-center gap-1 transition-colors ${isProfileActive ? 'text-white' : 'text-slate-400 hover:text-slate-200'}">
          ${isProfileActive ? '<span class="absolute top-0 left-1/2 -translate-x-1/2 w-10 h-[2.5px] rounded-b-full bg-slate-300"></span>' : ''}
          <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
            <circle cx="12" cy="7" r="4"></circle>
          </svg>
          <span class="text-[11px] font-bold tracking-tight">Profile</span>
        </button>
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

  document.getElementById('stat-total-rooms').textContent = effectiveRooms.length;
  document.getElementById('stat-live-rooms').textContent = liveRooms.length;

  const delayValEl = document.getElementById('stat-delayed-rooms');
  const delayCardEl = document.getElementById('stat-delay-card');
  delayValEl.textContent = delayedRooms.length;
  if (delayedRooms.length > 0) {
    delayValEl.className = 'font-mono text-2xl sm:text-3xl font-extrabold text-red-400 mt-1 tabular-nums';
    delayCardEl.className = 'bg-red-950/40 border border-red-700/80 rounded-xl p-4 transition-colors';
  } else {
    delayValEl.className = 'font-mono text-2xl sm:text-3xl font-extrabold text-slate-300 mt-1 tabular-nums';
    delayCardEl.className = 'bg-surface border border-line rounded-xl p-4 transition-colors';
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
             Selesai &rarr; History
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
