import { db, get, onValue, push, ref, update } from './firebase.js';
import {
  DEFAULT_MAJOR_OPTIONS,
  computeApplicantProgress,
  getDefaultEmailTemplates,
  getDefaultRubrics,
  getDefaultSections,
  getDefaultSelectionStages,
  getDefaultWaTemplates,
  getScheduleStages,
  getSelectionStages,
  getSortedFields,
  getSortedSections,
  renderFormBuilderTab
} from './form-builder.js';
import { formatDeadlineReadable, normalizePhone62 } from './login-page.js';
import {
  canAccessRecruitment,
  canManageRecruitment,
  encodeEmailIndexKey,
  getActorLabel,
  getMemberDefaultPermissions,
  isMasterUser,
  logAccountActivity,
  normalizeGenTag
} from './permissions.js';
import { computeStageAverages } from './recruitment-export.js';
import { state } from './state.js';
import {
  escapeHtml,
  formatScheduleDateId,
  formatScheduleTimeRange,
  handleWriteError,
  openConfirm,
  serverNow,
  showToast
} from './utils.js';

const PAGE_SIZE = 50;

function getActiveSelectionStages() {
  return getSelectionStages(state.recruitmentConfig);
}

function getActiveScheduleStages() {
  return getScheduleStages(state.recruitmentConfig);
}

let detailCache = null; // { uid, forms, photo, logs, loading }
let recalcRunning = false;
let exportRunning = false;
let exportProgressText = '';
let selectionStage = 'cv';
let scheduleStage = 'interview';
let recruitmentSelection = {};
let recruitmentResults = {};
let recruitmentSchedules = {};
let lastContactChannelByUid = {};
let activeScoreTarget = null; // { uid, stage, returnTab }
let scoreAutosaveTimer = null;
let recMobileFilterOpen = false;

function hasScoreContribution(ev) {
  if (!ev || typeof ev !== 'object') return false;
  const aspects = ev.aspects && typeof ev.aspects === 'object' ? ev.aspects : {};
  const hasAspectScore = Object.values(aspects).some((v) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 1 && n <= 5;
  });
  return hasAspectScore || Boolean(String(ev.notes || '').trim());
}

function getStageScoreEntries(stData) {
  const scores = stData?.scores;
  if (!scores || typeof scores !== 'object') return [];
  return Object.entries(scores)
    .filter(([, ev]) => hasScoreContribution(ev))
    .map(([uid, entry]) => ({ uid, entry }))
    .sort((a, b) => (Number(a.entry.at) || 0) - (Number(b.entry.at) || 0));
}

function formatScoreEvaluatorsLabel(entries, myUid) {
  if (!entries || entries.length === 0) return 'Belum ada penilai';
  return `Dinilai oleh: ${entries.map((e) => `${e.entry.evaluatorLabel || 'BPH'}${e.uid === myUid ? ' (Anda)' : ''}`).join(', ')}`;
}

function openWhatsAppTab(rawPhone, message) {
  const phone = normalizePhone62(rawPhone);
  if (!phone) {
    showToast('Nomor WhatsApp pendaftar tidak valid.', 'warning');
    return false;
  }
  const url = `https://wa.me/${encodeURIComponent(phone)}?text=${encodeURIComponent(message || '')}`;
  const win = window.open(url, '_blank', 'noopener,noreferrer');
  if (!win) {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  return true;
}

function openEmailComposer(mailtoUrl) {
  const a = document.createElement('a');
  a.href = mailtoUrl;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function isTypingInRecruitment() {
  const active = document.activeElement;
  const root = document.getElementById('view-recruitment');
  if (!active || !root?.contains(active)) return false;
  if (active.tagName === 'TEXTAREA') return true;
  if (active.tagName === 'INPUT') {
    const type = String(active.type || 'text').toLowerCase();
    return !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(type);
  }
  return false;
}

function unsubscribePeriodData() {
  if (Array.isArray(state.recruitmentPeriodUnsubs)) {
    state.recruitmentPeriodUnsubs.forEach((u) => {
      try { if (typeof u === 'function') u(); } catch (_) {}
    });
  }
  state.recruitmentPeriodUnsubs = [];
  state.recruitmentConfig = null;
  state.recruitmentSections = {};
  state.recruitmentApplicants = {};
  recruitmentSelection = {};
  recruitmentResults = {};
  recruitmentSchedules = {};
  lastContactChannelByUid = {};
  activeScoreTarget = null;
  clearTimeout(scoreAutosaveTimer);
  scoreAutosaveTimer = null;
}

function unsubscribeRecruitmentData() {
  unsubscribePeriodData();
  if (Array.isArray(state.recruitmentUnsubs)) {
    state.recruitmentUnsubs.forEach((u) => {
      try { if (typeof u === 'function') u(); } catch (_) {}
    });
  }
  state.recruitmentUnsubs = [];
  state.recruitmentLoaded = false;
  detailCache = null;
}

function subscribeSelectedPeriod(periodId) {
  unsubscribePeriodData();
  if (!periodId) {
    renderRecruitmentView();
    return;
  }
  const rerender = () => {
    if (canAccessRecruitment() && state.view === 'recruitment' && !isTypingInRecruitment()) {
      renderRecruitmentView();
    }
  };

  state.recruitmentPeriodUnsubs = [
    onValue(ref(db, `recruitment/periods/${periodId}/config`), (snap) => {
      state.recruitmentConfig = snap.val() || {};
      rerender();
    }),
    onValue(ref(db, `recruitment/periods/${periodId}/sections`), (snap) => {
      state.recruitmentSections = snap.val() || {};
      rerender();
    }),
    onValue(ref(db, `recruitment/periods/${periodId}/applicants`), (snap) => {
      state.recruitmentApplicants = snap.val() || {};
      rerender();
    }),
    onValue(ref(db, `recruitment/periods/${periodId}/selection`), (snap) => {
      recruitmentSelection = snap.val() || {};
      rerender();
    }),
    onValue(ref(db, `recruitment/periods/${periodId}/results`), (snap) => {
      recruitmentResults = snap.val() || {};
      rerender();
    }),
    onValue(ref(db, `recruitment/periods/${periodId}/schedules/slots`), (snap) => {
      recruitmentSchedules = { ...recruitmentSchedules, slots: snap.val() || {} };
      rerender();
    }),
    onValue(ref(db, `recruitment/periods/${periodId}/schedules/assignments`), (snap) => {
      recruitmentSchedules = { ...recruitmentSchedules, assignments: snap.val() || {} };
      rerender();
    })
  ];
}

function ensureRecruitmentSubscribed() {
  if (!canAccessRecruitment()) return;
  if (state.recruitmentUnsubs.length > 0) return;

  const pickInitialPeriod = () => {
    const list = state.recruitmentPeriodList || {};
    const ids = Object.keys(list);
    if (state.recruitmentSelectedPeriodId && list[state.recruitmentSelectedPeriodId]) return;
    const nextId = (state.recruitmentActivePeriodId && list[state.recruitmentActivePeriodId])
      ? state.recruitmentActivePeriodId
      : (ids.sort((a, b) => (Number(list[b]?.genNumber) || 0) - (Number(list[a]?.genNumber) || 0))[0] || null);
    if (nextId !== state.recruitmentSelectedPeriodId) {
      state.recruitmentSelectedPeriodId = nextId;
      subscribeSelectedPeriod(nextId);
    } else if (state.view === 'recruitment' && !isTypingInRecruitment()) {
      renderRecruitmentView();
    }
  };

  state.recruitmentUnsubs = [
    onValue(ref(db, 'recruitment/activePeriodId'), (snap) => {
      state.recruitmentActivePeriodId = snap.val() || null;
      pickInitialPeriod();
      if (state.view === 'recruitment' && !isTypingInRecruitment()) renderRecruitmentView();
    }),
    onValue(ref(db, 'recruitment/periodList'), (snap) => {
      state.recruitmentPeriodList = snap.val() || {};
      state.recruitmentLoaded = true;
      pickInitialPeriod();
      if (state.view === 'recruitment' && !isTypingInRecruitment()) renderRecruitmentView();
    })
  ];
}

function getSortedPeriods() {
  return Object.entries(state.recruitmentPeriodList || {})
    .filter(([, p]) => p && typeof p === 'object')
    .map(([id, p]) => ({ id, ...p }))
    .sort((a, b) => (Number(b.genNumber) || 0) - (Number(a.genNumber) || 0));
}

function suggestNextGenNumber() {
  const periods = getSortedPeriods();
  if (periods.length === 0) return 15;
  const maxGen = Math.max(...periods.map((p) => Number(p.genNumber) || 0));
  return maxGen >= 1 ? maxGen + 1 : 15;
}

function formatShortDate(ms) {
  if (!ms) return '-';
  try {
    return new Date(Number(ms)).toLocaleString('id-ID', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch (_) {
    return '-';
  }
}

function getApplicantProgressStats(app, activeSections) {
  const completedMap = app?.progress?.completed || {};
  let done = 0;
  const missingTitles = [];
  activeSections.forEach((sec) => {
    if (completedMap[sec.id] === true) done += 1;
    else missingTitles.push(sec.title);
  });
  return {
    done,
    total: activeSections.length,
    missingTitles,
    isComplete: activeSections.length > 0 && done >= activeSections.length,
    isZero: done === 0
  };
}

function fillMessageTemplate(template, app, activeSections) {
  const periodMeta = state.recruitmentPeriodList?.[state.recruitmentSelectedPeriodId] || {};
  const cfg = state.recruitmentConfig || {};
  const prog = getApplicantProgressStats(app, activeSections);
  const name = app.fullName || app.email?.split('@')[0] || 'Calon PIC';
  const gen = periodMeta.gen || '';
  const deadline = cfg.closeAt ? formatDeadlineReadable(cfg.closeAt) : 'secepatnya';
  const link = cfg.registrationLink || `${window.location.origin}${window.location.pathname}#daftar`;
  const missingStr = prog.missingTitles.length > 0 ? prog.missingTitles.join(', ') : '-';

  return String(template || '')
    .replace(/\{nama\}/gi, name)
    .replace(/\{gen\}/gi, gen)
    .replace(/\{progres\}/gi, `${prog.done}/${prog.total}`)
    .replace(/\{daftar_belum\}/gi, missingStr)
    .replace(/\{deadline\}/gi, deadline)
    .replace(/\{link\}/gi, link)
    .replace(/\{tahap\}/gi, '-')
    .replace(/\{jadwal\}/gi, '-');
}

function getFilteredApplicants(activeSections) {
  const raw = Object.entries(state.recruitmentApplicants || {})
    .filter(([, a]) => a && typeof a === 'object' && a.status !== 'deleted')
    .map(([uid, a]) => ({ uid, ...a }));

  const q = (state.recruitmentSearch || '').trim().toLowerCase();
  const fp = state.recruitmentFilterProgress || 'all';
  const ff = state.recruitmentFilterFollowUp || 'all';
  const fm = state.recruitmentFilterMajor || 'all';
  const fs = state.recruitmentFilterStatus || 'all';

  return raw
    .filter((a) => {
      if (q) {
        const hay = `${a.fullName || ''} ${a.nim || ''} ${a.email || ''} ${a.phone || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      const prog = getApplicantProgressStats(a, activeSections);
      if (fp === 'incomplete' && prog.isComplete) return false;
      if (fp === 'zero' && !prog.isZero) return false;
      if (fp === 'complete' && !prog.isComplete) return false;
      const fuStatus = a.followUp?.status || 'none';
      if (ff === 'done' && fuStatus !== 'done') return false;
      if (ff === 'none' && fuStatus === 'done') return false;
      if (fm !== 'all' && (a.major || '') !== fm) return false;
      if (fs !== 'all' && (a.status || 'draft') !== fs) return false;
      return true;
    })
    .sort((a, b) => (Number(b.lastActiveAt || b.createdAt) || 0) - (Number(a.lastActiveAt || a.createdAt) || 0));
}

function findDuplicateNims(allNonDeleted) {
  const counts = {};
  allNonDeleted.forEach((a) => {
    const nim = String(a.nim || '').trim();
    if (!nim) return;
    counts[nim] = (counts[nim] || 0) + 1;
  });
  return Object.entries(counts).filter(([, c]) => c > 1).map(([nim]) => nim);
}

function renderRecruitmentView() {
  const el = document.getElementById('view-recruitment');
  if (!el || !canAccessRecruitment()) return;
  el.classList.remove('d-none');

  const periods = getSortedPeriods();
  const selectedId = state.recruitmentSelectedPeriodId;
  const activeId = state.recruitmentActivePeriodId;
  const selectedMeta = selectedId ? state.recruitmentPeriodList?.[selectedId] : null;
  const isArchived = Boolean(selectedId && selectedId !== activeId);
  const canWrite = canManageRecruitment();
  const master = isMasterUser();

  el.innerHTML = `
    <div class="space-y-5 pb-10">
      <!-- Header + Folder Selector -->
      <div class="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <div class="flex items-center gap-2.5 mb-1">
            <span class="px-2.5 py-0.5 rounded-full text-[11px] font-extrabold uppercase tracking-wider bg-brand/15 text-brand-soft border border-brand/30">Open Recruitment</span>
            ${isArchived ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-slate-700/70 text-slate-300 border border-line">Arsip</span>` : ''}
          </div>
          <div class="flex items-center gap-2.5 flex-wrap">
            <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">Recruitment (Oprec)</h1>
            <span class="camvis-dev-badge inline-flex items-center px-2.5 py-0.5 rounded-full bg-orange-500/15 border border-orange-500/35 text-[10px] font-bold uppercase tracking-wider text-orange-300">Dalam Pengembangan</span>
          </div>
          <p class="text-sm text-slate-400 mt-1">Kelola folder Open Recruitment per Gen, pantau progres pendaftar, follow-up WA/Email, dan atur form pendaftaran.</p>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          ${periods.length > 0 ? `
            <select id="rec-period-select" class="px-3.5 py-2 rounded-lg bg-surface border border-line-strong text-xs sm:text-sm font-bold text-white focus:border-brand focus:outline-none">
              ${periods.map((p) => `
                <option value="${escapeHtml(p.id)}" ${p.id === selectedId ? 'selected' : ''}>
                  ${escapeHtml(p.name)}${p.id === activeId ? ' (Aktif)' : ' (Arsip)'}
                </option>
              `).join('')}
            </select>
          ` : ''}

          ${selectedId ? `
            <button type="button" data-action="rec-export-excel" ${exportRunning ? 'disabled' : ''}
              class="px-3.5 py-2 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/45 text-emerald-200 text-xs sm:text-sm font-bold transition-colors disabled:opacity-50">
              ${exportRunning ? escapeHtml(exportProgressText || 'Menyiapkan Excel...') : 'Download Rekap'}
            </button>
          ` : ''}

          ${canWrite ? `
            <button type="button" data-action="rec-open-new-period"
              class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs sm:text-sm font-extrabold transition-colors">
              + Buat Oprec Baru
            </button>
          ` : ''}

          ${master && selectedId ? `
            <button type="button" data-action="rec-open-delete-period"
              class="px-3.5 py-2 rounded-lg bg-red-950/70 hover:bg-red-900 border border-red-700 text-red-200 text-xs font-bold transition-colors" title="Hapus Folder Oprec (Khusus Master)">
              Hapus Folder
            </button>
          ` : ''}
        </div>
      </div>

      ${!selectedId || !selectedMeta ? `
        <div class="bg-surface border border-line rounded-2xl p-10 text-center space-y-3">
          <div class="text-lg font-extrabold text-white">Belum ada folder Open Recruitment</div>
          <p class="text-sm text-slate-400 max-w-md mx-auto">Buat folder Oprec pertama (mis. Oprec Gen 15) untuk mulai menyiapkan formulir pendaftaran dan membuka pendaftaran mahasiswa.</p>
          ${canWrite ? `
            <button type="button" data-action="rec-open-new-period"
              class="px-5 py-2.5 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-sm font-extrabold transition-colors">
              + Buat Folder Oprec Pertama
            </button>
          ` : ''}
        </div>
      ` : `
        <!-- Pill Tabs (selaras Edufair & Absensi) -->
        <div class="flex flex-wrap items-center gap-2 overflow-x-auto pb-1">
          <button type="button" data-action="rec-tab" data-tab="applicants"
            class="px-3.5 py-1.5 rounded-xl border text-xs font-extrabold whitespace-nowrap transition-colors ${state.recruitmentTab === 'applicants' ? 'bg-brand text-slate-950 border-brand' : 'bg-surface text-slate-300 hover:text-white border-line'}">
            Pendaftar &amp; Progres
          </button>
          <button type="button" data-action="rec-tab" data-tab="selection"
            class="px-3.5 py-1.5 rounded-xl border text-xs font-extrabold whitespace-nowrap transition-colors ${state.recruitmentTab === 'selection' ? 'bg-brand text-slate-950 border-brand' : 'bg-surface text-slate-300 hover:text-white border-line'}">
            Seleksi
          </button>
          <button type="button" data-action="rec-tab" data-tab="schedule"
            class="px-3.5 py-1.5 rounded-xl border text-xs font-extrabold whitespace-nowrap transition-colors ${state.recruitmentTab === 'schedule' ? 'bg-brand text-slate-950 border-brand' : 'bg-surface text-slate-300 hover:text-white border-line'}">
            Jadwal
          </button>
          <button type="button" data-action="rec-tab" data-tab="settings"
            class="px-3.5 py-1.5 rounded-xl border text-xs font-extrabold whitespace-nowrap transition-colors ${state.recruitmentTab === 'settings' ? 'bg-brand text-slate-950 border-brand' : 'bg-surface text-slate-300 hover:text-white border-line'}">
            Form &amp; Pengaturan
          </button>
        </div>

        ${activeScoreTarget
          ? renderScoringPage(selectedId, isArchived, canWrite)
          : (state.recruitmentTab === 'settings'
              ? renderFormBuilderTab({
                  periodId: selectedId,
                  config: state.recruitmentConfig,
                  sections: state.recruitmentSections,
                  isArchived,
                  hasApplicants: Object.values(state.recruitmentApplicants || {}).some((a) => a && a.status !== 'deleted'),
                  canWrite
                })
              : (state.recruitmentTab === 'selection'
                  ? renderSelectionTab(selectedId, isArchived, canWrite)
                  : (state.recruitmentTab === 'schedule'
                      ? renderScheduleTab(selectedId, isArchived, canWrite)
                      : renderApplicantsTab(selectedId, isArchived, canWrite))))
        }
      `}
    </div>
  `;

  bindRecruitmentControls();
  if (activeScoreTarget) bindScoringPageEvents();
  if (detailCache) renderApplicantDetailModal();
}

function renderApplicantsTab(periodId, isArchived, canWrite) {
  const activeSections = getSortedSections(state.recruitmentSections, false);
  const allNonDeleted = Object.entries(state.recruitmentApplicants || {})
    .filter(([, a]) => a && typeof a === 'object' && a.status !== 'deleted')
    .map(([uid, a]) => ({ uid, ...a }));

  const cfgVersion = Number(state.recruitmentConfig?.formVersion) || 1;
  let countZero = 0;
  let countPartial = 0;
  let countComplete = 0;
  let countFollowed = 0;
  let countOutdated = 0;

  allNonDeleted.forEach((a) => {
    const p = getApplicantProgressStats(a, activeSections);
    if (p.isComplete) countComplete += 1;
    else if (p.isZero) countZero += 1;
    else countPartial += 1;
    if (a.followUp?.status === 'done') countFollowed += 1;
    if ((Number(a.progress?.formVersion) || 0) !== cfgVersion) countOutdated += 1;
  });

  const duplicateNims = findDuplicateNims(allNonDeleted);
  const filtered = getFilteredApplicants(activeSections);
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  if (state.recruitmentPage > totalPages) state.recruitmentPage = totalPages;
  if (state.recruitmentPage < 1) state.recruitmentPage = 1;
  const startIdx = (state.recruitmentPage - 1) * PAGE_SIZE;
  const pageItems = filtered.slice(startIdx, startIdx + PAGE_SIZE);
  const selectedSet = new Set(state.recruitmentSelectedUids || []);

  const majorCodes = Array.from(new Set([
    ...DEFAULT_MAJOR_OPTIONS.map((o) => o.split(' - ')[0]),
    ...allNonDeleted.map((a) => a.major).filter(Boolean)
  ]));

  const statusLabels = {
    draft: { label: 'Draft', cls: 'bg-slate-700/70 text-slate-200 border-line' },
    in_selection: { label: 'Seleksi', cls: 'bg-sky-500/15 text-sky-300 border-sky-500/40' },
    eliminated: { label: 'Gugur', cls: 'bg-red-500/15 text-red-300 border-red-500/40' },
    passed: { label: 'Lolos', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' },
    activated: { label: 'Member', cls: 'bg-brand/20 text-brand-soft border-brand/45' }
  };

  return `
    <div class="space-y-4">
      <!-- KPI Summary -->
      <div class="grid gap-3" style="grid-template-columns: repeat(auto-fit, minmax(145px, 1fr));">
        ${renderKpiCard('Total Pendaftar', allNonDeleted.length, 'text-white')}
        ${renderKpiCard(`Belum Isi (0/${activeSections.length})`, countZero, 'text-red-300')}
        ${renderKpiCard('Sebagian Terisi', countPartial, 'text-amber-300')}
        ${renderKpiCard('Lengkap', countComplete, 'text-emerald-300')}
        ${renderKpiCard('Sudah Follow-up', countFollowed, 'text-sky-300')}
        ${renderKpiCard('Belum Follow-up', allNonDeleted.length - countFollowed, 'text-slate-300')}
      </div>

      ${duplicateNims.length > 0 ? `
        <div class="p-3.5 rounded-xl bg-amber-500/12 border border-amber-400/40 text-xs text-amber-200 flex items-center justify-between gap-3 flex-wrap">
          <span><strong>Peringatan NIM Ganda:</strong> Terdeteksi NIM yang sama pada lebih dari 1 pendaftar (${duplicateNims.map(escapeHtml).join(', ')}).</span>
        </div>
      ` : ''}

      ${countOutdated > 0 && canWrite && !isArchived ? `
        <div class="p-3.5 rounded-xl bg-sky-500/12 border border-sky-400/40 text-xs text-sky-200 flex items-center justify-between gap-3 flex-wrap">
          <span>Struktur form berubah (v${cfgVersion}). <strong>${countOutdated}</strong> pendaftar perlu dihitung ulang progresnya.</span>
          <button type="button" data-action="rec-recalc-progress" ${recalcRunning ? 'disabled' : ''}
            class="px-3 py-1.5 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
            ${recalcRunning ? 'Menghitung...' : 'Hitung Ulang Progres'}
          </button>
        </div>
      ` : ''}

      <!-- Search & Filter Bar -->
      ${(() => {
        const activeFilterCount = [
          state.recruitmentFilterProgress !== 'all',
          state.recruitmentFilterFollowUp !== 'all',
          state.recruitmentFilterMajor !== 'all',
          state.recruitmentFilterStatus !== 'all'
        ].filter(Boolean).length;
        return `
      <div class="bg-surface border border-line rounded-2xl p-4 space-y-3">
        <div class="flex items-center gap-2 md:hidden">
          <input id="rec-search-mobile" type="search" value="${escapeHtml(state.recruitmentSearch || '')}"
            placeholder="Cari nama, NIM, email..."
            class="flex-1 min-w-0 px-3.5 py-2 rounded-lg bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none" />
          <button type="button" data-action="rec-toggle-mobile-filter"
            class="shrink-0 px-3 py-2 rounded-lg border text-xs font-bold transition-colors ${recMobileFilterOpen || activeFilterCount > 0 ? 'bg-brand/15 border-brand/45 text-brand-soft' : 'bg-canvas border-line text-slate-300'}">
            Filter${activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
          </button>
        </div>
        <div class="${recMobileFilterOpen ? 'grid' : 'hidden'} md:grid grid-cols-1 md:grid-cols-5 gap-2.5">
          <input id="rec-search" type="search" value="${escapeHtml(state.recruitmentSearch || '')}"
            placeholder="Cari nama, NIM, email..."
            class="hidden md:block md:col-span-2 px-3.5 py-2 rounded-lg bg-canvas border border-line text-xs sm:text-sm text-white focus:border-brand focus:outline-none" />

          <select id="rec-filter-progress" class="px-3 py-2 rounded-lg bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none">
            <option value="all" ${state.recruitmentFilterProgress === 'all' ? 'selected' : ''}>Progres: Semua</option>
            <option value="incomplete" ${state.recruitmentFilterProgress === 'incomplete' ? 'selected' : ''}>Belum lengkap</option>
            <option value="zero" ${state.recruitmentFilterProgress === 'zero' ? 'selected' : ''}>0/${activeSections.length} (Kosong)</option>
            <option value="complete" ${state.recruitmentFilterProgress === 'complete' ? 'selected' : ''}>Lengkap (${activeSections.length}/${activeSections.length})</option>
          </select>

          <select id="rec-filter-followup" class="px-3 py-2 rounded-lg bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none">
            <option value="all" ${state.recruitmentFilterFollowUp === 'all' ? 'selected' : ''}>Follow-up: Semua</option>
            <option value="none" ${state.recruitmentFilterFollowUp === 'none' ? 'selected' : ''}>Belum di-follow-up</option>
            <option value="done" ${state.recruitmentFilterFollowUp === 'done' ? 'selected' : ''}>Sudah di-follow-up</option>
          </select>

          <div class="grid grid-cols-2 gap-2">
            <select id="rec-filter-major" class="px-2.5 py-2 rounded-lg bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none">
              <option value="all">Prodi: Semua</option>
              ${majorCodes.map((m) => `<option value="${escapeHtml(m)}" ${state.recruitmentFilterMajor === m ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}
            </select>
            <select id="rec-filter-status" class="px-2.5 py-2 rounded-lg bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none">
              <option value="all">Status: Semua</option>
              <option value="draft" ${state.recruitmentFilterStatus === 'draft' ? 'selected' : ''}>Draft</option>
              <option value="in_selection" ${state.recruitmentFilterStatus === 'in_selection' ? 'selected' : ''}>Seleksi</option>
              <option value="eliminated" ${state.recruitmentFilterStatus === 'eliminated' ? 'selected' : ''}>Gugur</option>
              <option value="passed" ${state.recruitmentFilterStatus === 'passed' ? 'selected' : ''}>Lolos</option>
              <option value="activated" ${state.recruitmentFilterStatus === 'activated' ? 'selected' : ''}>Member</option>
            </select>
          </div>
        </div>

        <!-- Bulk Action Strip -->
        <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-line/60 text-xs">
          <div class="text-slate-400">
            Menampilkan <strong class="text-white">${filtered.length}</strong> pendaftar
            ${selectedSet.size > 0 ? ` &bull; <strong class="text-brand">${selectedSet.size} dipilih</strong>` : ''}
          </div>
          <div class="flex flex-wrap items-center gap-2">
            ${filtered.length > 0 && canWrite ? `
              <button type="button" data-action="rec-bulk-email"
                class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-xs font-bold text-slate-200">
                Email BCC (${selectedSet.size > 0 ? `${selectedSet.size} dipilih` : `hasil filter`})
              </button>
            ` : ''}
            ${selectedSet.size > 0 && canWrite && !isArchived ? `
              <button type="button" data-action="rec-start-selection-selected"
                class="px-3 py-1.5 rounded-lg bg-brand/20 hover:bg-brand/30 border border-brand/50 text-xs font-bold text-brand-soft">
                Mulai Seleksi (${selectedSet.size})
              </button>
              <button type="button" data-action="rec-bulk-delete"
                class="px-3 py-1.5 rounded-lg bg-red-950/70 hover:bg-red-900 border border-red-700 text-xs font-bold text-red-200">
                Hapus Draft Terpilih (${selectedSet.size})
              </button>
            ` : ''}
          </div>
        </div>
      </div>
        `;
      })()}

      <!-- Table -->
      <div class="bg-surface border border-line rounded-2xl overflow-hidden">
        <div class="camvis-table-scroll">
          <table class="w-full text-left border-collapse text-xs min-w-[760px]">
            <thead>
              <tr class="border-b border-line bg-canvas/70 text-[11px] uppercase tracking-wider text-slate-400">
                <th class="p-3 w-8"><input id="rec-check-all" type="checkbox" class="w-4 h-4 accent-brand" /></th>
                <th class="p-3">Pendaftar</th>
                <th class="p-3">NIM / Prodi</th>
                <th class="p-3">Progres</th>
                <th class="p-3">Terakhir Aktif</th>
                <th class="p-3">Status</th>
                <th class="p-3">Follow-up</th>
                <th class="p-3 text-right">Aksi</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line/60">
              ${pageItems.length === 0 ? `
                <tr>
                  <td colspan="8" class="p-8 text-center space-y-3">
                    <div class="text-slate-400">${allNonDeleted.length === 0 ? 'Belum ada pendaftar di periode ini.' : 'Tidak ada pendaftar yang sesuai filter.'}</div>
                    ${allNonDeleted.length === 0
                      ? `<button type="button" data-action="rec-copy-link" class="px-3.5 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">Salin Link Pendaftaran</button>`
                      : `<button type="button" data-action="rec-reset-filters" class="px-3.5 py-2 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-xs font-bold text-slate-200 transition-colors">Reset Filter</button>`
                    }
                  </td>
                </tr>
              ` : pageItems.map((a) => {
                const prog = getApplicantProgressStats(a, activeSections);
                const st = statusLabels[a.status || 'draft'] || statusLabels.draft;
                const fu = a.followUp || {};
                const fuDone = fu.status === 'done';
                const hasNewProg = fuDone && typeof fu.progressAtFollowUp === 'number' && prog.done > fu.progressAtFollowUp;
                const isDupNim = Boolean(a.nim && duplicateNims.includes(String(a.nim).trim()));
                const hasSecondary = (canWrite && a.phone) || (canWrite && a.email) || (canWrite && !isArchived && (a.status || 'draft') === 'draft');
                return `
                  <tr class="hover:bg-elevated/40 transition-colors">
                    <td class="p-3">
                      <input type="checkbox" data-rec-check-uid="${escapeHtml(a.uid)}" ${selectedSet.has(a.uid) ? 'checked' : ''} class="w-4 h-4 accent-brand" />
                    </td>
                    <td class="p-3">
                      <div class="font-bold text-white">${escapeHtml(a.fullName || '(Belum isi nama)')}</div>
                      <div class="text-[11px] text-slate-400">${escapeHtml(a.email || '')}</div>
                    </td>
                    <td class="p-3">
                      <div class="font-mono text-slate-200 flex items-center gap-1.5">
                        <span>${escapeHtml(a.nim || '-')}</span>
                        ${isDupNim ? `<span class="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px] font-bold">Ganda</span>` : ''}
                      </div>
                      <div class="text-[11px] text-slate-400">${escapeHtml(a.major || '-')}</div>
                    </td>
                    <td class="p-3">
                      <div class="font-mono font-bold ${prog.isComplete ? 'text-emerald-400' : (prog.isZero ? 'text-red-300' : 'text-amber-300')}">${prog.done}/${prog.total}</div>
                      <div class="flex items-center gap-1 mt-1">
                        ${activeSections.map((sec) => {
                          const ok = a.progress?.completed?.[sec.id] === true;
                          return `<span title="${escapeHtml(sec.title)}: ${ok ? 'Lengkap' : 'Belum'}" class="w-4 h-4 rounded-full inline-flex items-center justify-center text-[9px] font-bold ${ok ? 'bg-emerald-500/25 text-emerald-300 border border-emerald-500/50' : 'bg-canvas text-slate-500 border border-line'}">${ok ? '&#10003;' : '&bull;'}</span>`;
                        }).join('')}
                      </div>
                    </td>
                    <td class="p-3 text-slate-300 whitespace-nowrap">${escapeHtml(formatShortDate(a.lastActiveAt || a.createdAt))}</td>
                    <td class="p-3">
                      <span class="inline-flex px-2 py-0.5 rounded-full border text-[10px] font-bold ${st.cls}">${st.label}</span>
                    </td>
                    <td class="p-3">
                      ${fuDone ? `
                        <div class="space-y-1">
                          <div class="flex items-center gap-2 flex-wrap">
                            <span class="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold">Sudah (${Number(fu.count) || 1}x)</span>
                            ${canWrite && !isArchived ? `
                              <button type="button" data-action="rec-mark-followup" data-uid="${escapeHtml(a.uid)}" class="inline-flex items-center justify-center min-h-[28px] px-2 py-1 rounded-md bg-brand/15 hover:bg-brand/25 border border-brand/35 text-[11px] font-bold text-brand-soft hover:text-white transition-colors" title="Catat follow-up lagi">+1</button>
                              <button type="button" data-action="rec-undo-followup" data-uid="${escapeHtml(a.uid)}" class="inline-flex items-center justify-center min-h-[28px] px-2 py-1 rounded-md bg-elevated hover:bg-red-500/15 border border-line text-[11px] font-semibold text-slate-300 hover:text-red-300 transition-colors">Batalkan</button>
                            ` : ''}
                          </div>
                          <div class="text-[10px] text-slate-400">${escapeHtml(fu.lastBy || '')} &bull; ${escapeHtml(formatShortDate(fu.lastAt))}</div>
                          ${hasNewProg ? `<span class="inline-flex px-1.5 py-0.5 rounded bg-brand/15 border border-brand/40 text-brand-soft text-[10px] font-bold">Ada progres sejak follow-up</span>` : ''}
                        </div>
                      ` : `
                        <div class="flex items-center gap-2 flex-wrap">
                          <span class="text-slate-500">Belum</span>
                          ${canWrite && !isArchived ? `
                            <button type="button" data-action="rec-mark-followup" data-uid="${escapeHtml(a.uid)}"
                              class="px-2 py-0.5 rounded-md bg-elevated hover:bg-slate-700 border border-line text-[10px] font-bold text-slate-200 transition-colors">
                              Tandai Sudah
                            </button>
                          ` : ''}
                        </div>
                      `}
                    </td>
                    <td class="p-3 text-right whitespace-nowrap">
                      <div class="inline-flex items-center gap-1">
                        <button type="button" data-action="rec-open-detail" data-uid="${escapeHtml(a.uid)}"
                          class="px-2.5 py-1.5 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/45 text-[11px] font-extrabold text-brand-soft transition-colors">Detail</button>
                        <div class="hidden sm:inline-flex items-center gap-1">
                          ${canWrite && a.phone ? `
                            <button type="button" data-action="rec-followup-wa" data-uid="${escapeHtml(a.uid)}"
                              class="px-2 py-1.5 rounded-lg bg-transparent hover:bg-emerald-500/15 border border-emerald-500/35 text-[11px] font-semibold text-emerald-300 transition-colors">WA</button>
                          ` : ''}
                          ${canWrite && a.email ? `
                            <button type="button" data-action="rec-followup-email" data-uid="${escapeHtml(a.uid)}"
                              class="px-2 py-1.5 rounded-lg bg-transparent hover:bg-sky-500/15 border border-sky-500/35 text-[11px] font-semibold text-sky-300 transition-colors">Email</button>
                          ` : ''}
                          ${canWrite && !isArchived && (a.status || 'draft') === 'draft' ? `
                            <button type="button" data-action="rec-delete-applicant" data-uid="${escapeHtml(a.uid)}"
                              class="px-2 py-1.5 rounded-lg bg-transparent hover:bg-red-500/15 border border-red-500/35 text-[11px] font-semibold text-red-300 transition-colors" title="Hapus pendaftar draft">Hapus</button>
                          ` : ''}
                        </div>
                        ${hasSecondary ? `
                          <details class="camvis-row-menu relative sm:hidden inline-block text-left">
                            <summary class="px-2 py-1.5 rounded-lg bg-elevated border border-line text-[11px] font-bold text-slate-300" aria-label="Aksi lainnya">&#8943;</summary>
                            <div class="camvis-row-menu-pop flex flex-col gap-1">
                              ${canWrite && a.phone ? `<button type="button" data-action="rec-followup-wa" data-uid="${escapeHtml(a.uid)}" class="w-full text-left px-2.5 py-2 rounded-lg text-xs font-semibold text-emerald-300">WhatsApp</button>` : ''}
                              ${canWrite && a.email ? `<button type="button" data-action="rec-followup-email" data-uid="${escapeHtml(a.uid)}" class="w-full text-left px-2.5 py-2 rounded-lg text-xs font-semibold text-sky-300">Email</button>` : ''}
                              ${canWrite && !isArchived && (a.status || 'draft') === 'draft' ? `<button type="button" data-action="rec-delete-applicant" data-uid="${escapeHtml(a.uid)}" class="w-full text-left px-2.5 py-2 rounded-lg hover:bg-red-500/15 text-xs font-semibold text-red-300">Hapus Draft</button>` : ''}
                            </div>
                          </details>
                        ` : ''}
                      </div>
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>

        ${totalPages > 1 ? `
          <div class="px-4 py-3 border-t border-line flex items-center justify-between text-xs text-slate-400">
            <span>Halaman <strong class="text-white">${state.recruitmentPage}</strong> dari ${totalPages}</span>
            <div class="flex items-center gap-2">
              <button type="button" data-action="rec-page" data-page="${state.recruitmentPage - 1}" ${state.recruitmentPage <= 1 ? 'disabled' : ''}
                class="px-3 py-1.5 rounded-lg bg-elevated border border-line text-slate-200 disabled:opacity-40">&larr; Prev</button>
              <button type="button" data-action="rec-page" data-page="${state.recruitmentPage + 1}" ${state.recruitmentPage >= totalPages ? 'disabled' : ''}
                class="px-3 py-1.5 rounded-lg bg-elevated border border-line text-slate-200 disabled:opacity-40">Next &rarr;</button>
            </div>
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

function renderKpiCard(label, val, colorCls) {
  return `
    <div class="bg-surface border border-line rounded-2xl p-4">
      <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400">${escapeHtml(label)}</div>
      <div class="text-2xl font-extrabold font-mono mt-1 ${colorCls}">${val}</div>
    </div>
  `;
}

function bindRecruitmentControls() {
  document.getElementById('rec-period-select')?.addEventListener('change', (e) => {
    state.recruitmentSelectedPeriodId = e.target.value || null;
    state.recruitmentPage = 1;
    state.recruitmentSelectedUids = [];
    subscribeSelectedPeriod(state.recruitmentSelectedPeriodId);
  });

  ['rec-search', 'rec-search-mobile'].forEach((sid) => {
    document.getElementById(sid)?.addEventListener('input', (e) => {
      state.recruitmentSearch = e.target.value;
      state.recruitmentPage = 1;
      renderRecruitmentView();
      const inp = document.getElementById(sid);
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    });
  });

  ['rec-filter-progress', 'rec-filter-followup', 'rec-filter-major', 'rec-filter-status'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', (e) => {
      if (id === 'rec-filter-progress') state.recruitmentFilterProgress = e.target.value;
      if (id === 'rec-filter-followup') state.recruitmentFilterFollowUp = e.target.value;
      if (id === 'rec-filter-major') state.recruitmentFilterMajor = e.target.value;
      if (id === 'rec-filter-status') state.recruitmentFilterStatus = e.target.value;
      state.recruitmentPage = 1;
      renderRecruitmentView();
    });
  });

  document.getElementById('rec-check-all')?.addEventListener('change', (e) => {
    const checked = e.target.checked;
    const boxes = document.querySelectorAll('[data-rec-check-uid]');
    const next = new Set(state.recruitmentSelectedUids || []);
    boxes.forEach((b) => {
      if (checked) next.add(b.dataset.recCheckUid);
      else next.delete(b.dataset.recCheckUid);
    });
    state.recruitmentSelectedUids = Array.from(next);
    renderRecruitmentView();
  });

  document.querySelectorAll('[data-rec-check-uid]').forEach((box) => {
    box.addEventListener('change', (e) => {
      const uid = e.target.dataset.recCheckUid;
      const next = new Set(state.recruitmentSelectedUids || []);
      if (e.target.checked) next.add(uid);
      else next.delete(uid);
      state.recruitmentSelectedUids = Array.from(next);
      renderRecruitmentView();
    });
  });

  // Phase 2: Tutor Attendance select
  document.querySelectorAll('[data-rec-attendance-uid]').forEach((sel) => {
    sel.addEventListener('change', async (e) => {
      if (!canManageRecruitment()) return;
      const periodId = state.recruitmentSelectedPeriodId;
      const uid = e.target.dataset.recAttendanceUid;
      const stage = e.target.dataset.stage;
      const val = e.target.value || null;
      if (!periodId || !uid || !stage) return;
      try {
        await update(ref(db), {
          [`recruitment/periods/${periodId}/selection/${uid}/${stage}/attendance`]: val
        });
        if (!recruitmentSelection[uid]) recruitmentSelection[uid] = {};
        if (!recruitmentSelection[uid][stage]) recruitmentSelection[uid][stage] = {};
        recruitmentSelection[uid][stage].attendance = val;
        renderRecruitmentView();
      } catch (err) {
        handleWriteError(err, 'Gagal menyimpan kehadiran');
      }
    });
  });

  // Phase 2: Stage / Final Decision select (kept private until BPH clicks Umumkan Hasil)
  document.querySelectorAll('[data-rec-decision-uid]').forEach((sel) => {
    sel.addEventListener('change', async (e) => {
      if (!canManageRecruitment()) return;
      const periodId = state.recruitmentSelectedPeriodId;
      const uid = e.target.dataset.recDecisionUid;
      const stage = e.target.dataset.stage;
      const decision = e.target.value || 'pending';
      if (!periodId || !uid || !stage) return;
      const now = serverNow();
      const actor = getActorLabel();
      const patch = {
        [`recruitment/periods/${periodId}/selection/${uid}/${stage}/decision`]: decision,
        [`recruitment/periods/${periodId}/selection/${uid}/${stage}/decidedBy`]: actor,
        [`recruitment/periods/${periodId}/selection/${uid}/${stage}/decidedAt`]: now
      };
      try {
        await update(ref(db), patch);
        if (!recruitmentSelection[uid]) recruitmentSelection[uid] = {};
        if (!recruitmentSelection[uid][stage]) recruitmentSelection[uid][stage] = {};
        recruitmentSelection[uid][stage].decision = decision;
        recruitmentSelection[uid][stage].decidedBy = actor;
        recruitmentSelection[uid][stage].decidedAt = now;
        renderRecruitmentView();
      } catch (err) {
        handleWriteError(err, 'Gagal menyimpan keputusan seleksi');
      }
    });
  });

  // Phase 3: Manual Schedule Slot assignment
  document.querySelectorAll('[data-rec-assign-uid]').forEach((sel) => {
    sel.addEventListener('change', async (e) => {
      if (!canManageRecruitment()) return;
      const periodId = state.recruitmentSelectedPeriodId;
      const uid = e.target.dataset.recAssignUid;
      const stage = e.target.dataset.stage;
      const slotId = e.target.value || null;
      if (!periodId || !uid || !stage || !slotId) return;
      const slot = recruitmentSchedules?.slots?.[slotId];
      if (slot) {
        const assigns = recruitmentSchedules?.assignments || {};
        const eligible = getScheduleEligibleApplicants(stage);
        const filled = eligible.filter((a) => assigns?.[a.uid]?.[stage] === slotId).length;
        const cap = Number(slot.capacity) || 1;
        if (filled >= cap) {
          showToast(`Slot sudah penuh (${filled}/${cap}). Naikkan kapasitas atau pilih slot lain.`, 'warning');
          e.target.value = '';
          return;
        }
      }
      try {
        await update(ref(db), {
          [`recruitment/periods/${periodId}/schedules/assignments/${uid}/${stage}`]: slotId
        });
        if (!recruitmentSchedules.assignments) recruitmentSchedules.assignments = {};
        if (!recruitmentSchedules.assignments[uid]) recruitmentSchedules.assignments[uid] = {};
        recruitmentSchedules.assignments[uid][stage] = slotId;
        renderRecruitmentView();
        showToast('Jadwal pendaftar berhasil di-assign.', 'success');
      } catch (err) {
        handleWriteError(err, 'Gagal assign jadwal');
      }
    });
  });
}

// ==================== MODALS: CREATE PERIOD, DELETE PERIOD, APPLICANT DETAIL ====================
function openCreatePeriodModal() {
  const root = document.getElementById('rec-modal-root');
  if (!root) return;
  const suggestedNum = suggestNextGenNumber();
  const prevId = state.recruitmentActivePeriodId || getSortedPeriods()[0]?.id || '';
  const prevName = prevId ? (state.recruitmentPeriodList?.[prevId]?.name || prevId) : '';

  root.innerHTML = `
    <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-3 sm:p-4" data-rec-backdrop="1">
      <div class="bg-surface border border-line-strong rounded-2xl max-w-md w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        <div class="px-6 py-4 border-b border-line flex items-center justify-between gap-3 shrink-0">
          <div class="flex items-center gap-2.5 min-w-0">
            <div class="w-8 h-8 rounded-lg bg-brand/15 border border-brand/40 text-brand flex items-center justify-center shrink-0 font-extrabold text-sm">+</div>
            <div class="min-w-0">
              <h3 class="text-base font-bold text-white truncate">Buat Folder Oprec Baru</h3>
              <p class="text-[11px] text-slate-400 truncate">Buat periode Open Recruitment per Gen</p>
            </div>
          </div>
          <button type="button" data-action="rec-close-modal" aria-label="Tutup" class="camvis-modal-close text-slate-400 hover:text-white text-xl leading-none">&times;</button>
        </div>
        <div class="p-6 space-y-4 overflow-y-auto">
          <div>
            <label for="rec-new-gen" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Generasi (Gen)</label>
            <input id="rec-new-gen" type="text" value="Gen ${suggestedNum}" maxlength="24"
              class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-sm text-white focus:border-brand focus:outline-none" />
            <p class="text-[11px] text-slate-400 mt-1.5">Nama folder otomatis: <strong class="text-white">Oprec {Gen}</strong>. Folder baru dibuat dalam status <strong>Ditutup</strong>.</p>
          </div>
          ${prevName ? `
            <div class="p-3.5 rounded-xl bg-sky-500/10 border border-sky-400/35 text-xs text-sky-200 leading-relaxed">
              Struktur form, aspek rubrik, dan template WA/Email akan disalin dari <strong>${escapeHtml(prevName)}</strong>. Folder aktif sebelumnya otomatis menjadi arsip read-only.
            </div>
          ` : `
            <div class="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-400/35 text-xs text-emerald-200 leading-relaxed">
              Folder pertama akan menggunakan template form standar Camvis (Data Diri, CV &amp; Foto, Motivasi &amp; Esai, Product Knowledge).
            </div>
          `}
        </div>
        <div class="px-6 py-4 border-t border-line bg-canvas/40 flex items-center justify-end gap-2.5 shrink-0">
          <button type="button" data-action="rec-close-modal" class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-slate-200 transition-colors">Batal</button>
          <button type="button" data-action="rec-submit-new-period" class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">Buat Folder</button>
        </div>
      </div>
    </div>
  `;
}

function openDeletePeriodModal() {
  if (!isMasterUser()) return;
  const periodId = state.recruitmentSelectedPeriodId;
  const meta = state.recruitmentPeriodList?.[periodId];
  if (!periodId || !meta) return;

  const isActive = periodId === state.recruitmentActivePeriodId;
  const hasInSelection = Object.values(state.recruitmentApplicants || {}).some(
    (a) => a && ['in_selection', 'passed', 'eliminated'].includes(a.status)
  );
  if (isActive && hasInSelection) {
    showToast('Folder aktif yang masih memiliki pendaftar dalam tahap seleksi tidak dapat dihapus.', 'error');
    return;
  }

  const root = document.getElementById('rec-modal-root');
  if (!root) return;
  root.innerHTML = `
    <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-3 sm:p-4" data-rec-backdrop="1">
      <div class="bg-surface border border-red-700/80 rounded-2xl max-w-md w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        <div class="px-6 py-4 border-b border-line flex items-center justify-between gap-3 shrink-0">
          <div class="flex items-center gap-2.5 min-w-0">
            <div class="w-8 h-8 rounded-lg bg-red-500/15 border border-red-500/40 text-red-400 flex items-center justify-center shrink-0 font-extrabold text-sm">!</div>
            <div class="min-w-0">
              <h3 class="text-base font-bold text-red-300 truncate">Hapus Folder Oprec</h3>
              <p class="text-[11px] text-slate-400 truncate">Penghapusan permanen data periode</p>
            </div>
          </div>
          <button type="button" data-action="rec-close-modal" aria-label="Tutup" class="camvis-modal-close text-slate-400 hover:text-white text-xl leading-none">&times;</button>
        </div>
        <div class="p-6 space-y-4 overflow-y-auto text-xs text-slate-300 leading-relaxed">
          <p>Aksi ini menghapus permanen seluruh data pendaftar, jawaban form, dan foto di folder <strong class="text-white">${escapeHtml(meta.name)}</strong>. Pastikan kamu sudah melakukan backup / export Excel terlebih dahulu.</p>
          <div>
            <label for="rec-del-confirm-input" class="block text-xs font-bold uppercase tracking-wider text-slate-200 mb-1.5">Ketik <span class="text-red-300 font-mono normal-case">${escapeHtml(meta.name)}</span> untuk konfirmasi</label>
            <input id="rec-del-confirm-input" type="text" placeholder="${escapeHtml(meta.name)}"
              class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-red-800 text-sm text-white focus:border-red-500 focus:outline-none" />
          </div>
        </div>
        <div class="px-6 py-4 border-t border-line bg-canvas/40 flex items-center justify-end gap-2.5 shrink-0">
          <button type="button" data-action="rec-close-modal" class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-slate-200 transition-colors">Batal</button>
          <button type="button" data-action="rec-submit-delete-period" class="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-extrabold transition-colors">Hapus Permanen</button>
        </div>
      </div>
    </div>
  `;
}

async function openApplicantDetailModal(uid) {
  const periodId = state.recruitmentSelectedPeriodId;
  if (!periodId || !uid) return;
  detailCache = { uid, loading: true, forms: {}, photo: '', logs: {} };
  renderApplicantDetailModal();

  try {
    const [formsSnap, photoSnap, logsSnap] = await Promise.all([
      get(ref(db, `recruitment/periods/${periodId}/forms/${uid}`)),
      get(ref(db, `recruitment/periods/${periodId}/photos/${uid}`)),
      get(ref(db, `recruitment/periods/${periodId}/followUpLogs/${uid}`))
    ]);
    if (detailCache && detailCache.uid === uid) {
      detailCache = {
        uid,
        loading: false,
        forms: formsSnap.val() || {},
        photo: photoSnap.val() || '',
        logs: logsSnap.val() || {}
      };
      renderApplicantDetailModal();
    }
  } catch (err) {
    handleWriteError(err, 'Gagal memuat detail pendaftar');
    detailCache = null;
    renderApplicantDetailModal();
  }
}

function renderApplicantDetailModal() {
  const root = document.getElementById('rec-modal-root');
  if (!root) return;
  if (!detailCache) {
    root.innerHTML = '';
    return;
  }
  const app = state.recruitmentApplicants?.[detailCache.uid] || {};
  const allSections = getSortedSections(state.recruitmentSections, true);
  const logs = Object.values(detailCache.logs || {}).sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));

  root.innerHTML = `
    <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-3 sm:p-4" data-rec-backdrop="1">
      <div class="bg-surface border border-line-strong rounded-2xl w-full max-w-3xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        <div class="px-6 py-4 border-b border-line flex items-center justify-between gap-3 shrink-0">
          <div class="flex items-center gap-3 min-w-0">
            <div class="w-11 h-11 rounded-xl bg-canvas border border-line overflow-hidden shrink-0 flex items-center justify-center">
              ${detailCache.photo ? `<img src="${escapeHtml(detailCache.photo)}" alt="Foto" class="w-full h-full object-cover" />` : `<span class="text-xs text-slate-500">Foto</span>`}
            </div>
            <div class="min-w-0">
              <h3 class="text-base sm:text-lg font-bold text-white truncate">${escapeHtml(app.fullName || app.email || 'Detail Pendaftar')}</h3>
              <p class="text-xs text-slate-400 truncate">${escapeHtml(app.email || '')} &bull; NIM: ${escapeHtml(app.nim || '-')} &bull; Prodi: ${escapeHtml(app.major || '-')}</p>
            </div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            ${!detailCache.loading ? `
              <button type="button" data-action="rec-preview-cv"
                class="px-3.5 py-1.5 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/45 text-xs font-bold text-brand-soft transition-colors">
                Preview / Cetak CV
              </button>
            ` : ''}
            <button type="button" data-action="rec-close-modal" aria-label="Tutup" class="camvis-modal-close text-slate-400 hover:text-white text-xl leading-none">&times;</button>
          </div>
        </div>

        <div class="p-6 overflow-y-auto space-y-5 flex-1 text-xs">
          ${detailCache.loading ? `
            <div class="py-12 text-center text-slate-400">Memuat jawaban form...</div>
          ` : `
            ${allSections.map((sec) => {
              const fields = getSortedFields(sec, true);
              const secAns = detailCache.forms?.[sec.id]?.answers || {};
              return `
                <div class="rounded-xl bg-canvas/70 border border-line p-4 space-y-3">
                  <div class="flex items-center gap-2">
                    <h4 class="text-sm font-extrabold text-white">${escapeHtml(sec.title)}</h4>
                    ${sec.active === false ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-700 text-slate-300">Arsip</span>` : ''}
                  </div>
                  <div class="space-y-2.5">
                    ${fields.map((f) => {
                      if (f.type === 'photo') return '';
                      const v = secAns[f.id];
                      let renderedVal = '<span class="text-slate-500 italic">Belum diisi</span>';
                      if (f.type === 'list' && Array.isArray(v) && v.length > 0) {
                        renderedVal = `<ul class="list-disc pl-4 space-y-1 text-slate-200">${v.map((it) => `<li><strong>${escapeHtml(it.title || '')}</strong>${it.org ? ` — ${escapeHtml(it.org)}` : ''}${it.year ? ` (${escapeHtml(it.year)})` : ''}</li>`).join('')}</ul>`;
                      } else if (Array.isArray(v) && v.length > 0) {
                        renderedVal = `<span class="text-slate-200">${escapeHtml(v.join(', '))}</span>`;
                      } else if (v !== undefined && v !== null && String(v).trim() !== '') {
                        renderedVal = `<div class="text-slate-200 whitespace-pre-wrap leading-relaxed">${escapeHtml(String(v))}</div>`;
                      }
                      return `
                        <div class="border-t border-line/50 pt-2">
                          <div class="text-[11px] font-bold text-slate-400">${escapeHtml(f.label)}${f.active === false ? ' (Arsip)' : ''}</div>
                          <div class="mt-0.5">${renderedVal}</div>
                        </div>
                      `;
                    }).join('')}
                  </div>
                </div>
              `;
            }).join('')}

            <!-- Selection Scores & Decisions -->
            ${renderDetailSelectionCard(detailCache.uid)}

            <!-- Follow-up Logs -->
            <div class="rounded-xl bg-canvas/70 border border-line p-4 space-y-2">
              <h4 class="text-sm font-extrabold text-white">Riwayat Follow-up (${logs.length})</h4>
              ${logs.length === 0 ? `<p class="text-slate-500">Belum ada riwayat follow-up.</p>` : `
                <div class="space-y-1.5">
                  ${logs.map((l) => `
                    <div class="flex items-center justify-between gap-2 text-[11px] border-t border-line/50 pt-1.5">
                      <span class="text-slate-200"><strong class="uppercase text-brand-soft">${escapeHtml(l.channel || 'wa')}</strong> oleh ${escapeHtml(l.by || '-')} (progres ${escapeHtml(l.progress || '-')})</span>
                      <span class="text-slate-400">${escapeHtml(formatShortDate(l.at))}</span>
                    </div>
                  `).join('')}
                </div>
              `}
            </div>
          `}
        </div>

        <div class="px-6 py-4 border-t border-line bg-canvas/40 flex items-center justify-end gap-2.5 shrink-0">
          <button type="button" data-action="rec-close-modal" class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-slate-200 transition-colors">Tutup</button>
        </div>
      </div>
    </div>
  `;
}

// ==================== ACTIONS ====================
async function recordFollowUp(uid, channel) {
  const periodId = state.recruitmentSelectedPeriodId;
  const app = state.recruitmentApplicants?.[uid];
  if (!periodId || !app) return;
  const activeSections = getSortedSections(state.recruitmentSections, false);
  const prog = getApplicantProgressStats(app, activeSections);
  const now = serverNow();
  const actor = getActorLabel();
  const nextCount = (Number(app.followUp?.count) || 0) + 1;
  const logKey = push(ref(db, `recruitment/periods/${periodId}/followUpLogs/${uid}`)).key;

  await update(ref(db), {
    [`recruitment/periods/${periodId}/applicants/${uid}/followUp`]: {
      status: 'done',
      lastAt: now,
      lastBy: actor,
      lastChannel: channel,
      count: nextCount,
      progressAtFollowUp: prog.done
    },
    [`recruitment/periods/${periodId}/followUpLogs/${uid}/${logKey}`]: {
      channel,
      by: actor,
      at: now,
      templateKey: 'reminder',
      progress: `${prog.done}/${prog.total}`
    }
  });
}

async function deleteDraftApplicants(uids) {
  const periodId = state.recruitmentSelectedPeriodId;
  if (!periodId || periodId !== state.recruitmentActivePeriodId) {
    showToast('Hanya bisa menghapus pendaftar draft di folder aktif.', 'warning');
    return;
  }
  const validUids = uids.filter((uid) => {
    const a = state.recruitmentApplicants?.[uid];
    return a && (a.status || 'draft') === 'draft';
  });
  if (validUids.length === 0) {
    showToast('Tidak ada pendaftar berstatus draft yang dipilih.', 'warning');
    return;
  }
  openConfirm({
    title: `Hapus ${validUids.length} Pendaftar Draft?`,
    message: 'Jawaban form, pas foto, dan log follow-up akan dihapus permanen. Akun tersebut tetap tercatat di registry agar tidak bisa mendaftar ulang.',
    okText: 'Ya, Hapus',
    danger: true,
    onConfirm: async () => {
      try {
        const patch = {};
        validUids.forEach((uid) => {
          patch[`recruitment/periods/${periodId}/forms/${uid}`] = null;
          patch[`recruitment/periods/${periodId}/photos/${uid}`] = null;
          patch[`recruitment/periods/${periodId}/followUpLogs/${uid}`] = null;
          patch[`recruitment/periods/${periodId}/schedules/assignments/${uid}`] = null;
          patch[`recruitment/periods/${periodId}/applicants/${uid}/status`] = 'deleted';
        });
        await update(ref(db), patch);
        state.recruitmentSelectedUids = (state.recruitmentSelectedUids || []).filter((id) => !validUids.includes(id));
        logAccountActivity({
          action: 'recruitment_delete_applicant',
          category: 'recruitment',
          target: periodId,
          detail: `Menghapus ${validUids.length} pendaftar draft`
        });
        showToast(`${validUids.length} pendaftar draft berhasil dihapus.`, 'success');
      } catch (err) {
        handleWriteError(err, 'Gagal menghapus pendaftar');
      }
    }
  });
}

function closeRecruitmentModal() {
  detailCache = null;
  const root = document.getElementById('rec-modal-root');
  if (root) root.innerHTML = '';
}

async function handleRecruitmentAction(action, actionEl) {
  if (!canAccessRecruitment()) return;

  try {
    if (action === 'rec-tab') {
      if (activeScoreTarget && scoreAutosaveTimer) {
        clearTimeout(scoreAutosaveTimer);
        scoreAutosaveTimer = null;
        await saveActiveScoreNow({ uid: activeScoreTarget.uid, stage: activeScoreTarget.stage, silent: true });
      }
      activeScoreTarget = null;
      state.recruitmentTab = actionEl.dataset.tab || 'applicants';
      renderRecruitmentView();
      return;
    }

    if (action === 'rec-toggle-mobile-filter') {
      recMobileFilterOpen = !recMobileFilterOpen;
      renderRecruitmentView();
      return;
    }

    if (action === 'rec-reset-filters') {
      state.recruitmentSearch = '';
      state.recruitmentFilterProgress = 'all';
      state.recruitmentFilterFollowUp = 'all';
      state.recruitmentFilterMajor = 'all';
      state.recruitmentFilterStatus = 'all';
      state.recruitmentPage = 1;
      renderRecruitmentView();
      return;
    }

    if (action === 'rec-page') {
      state.recruitmentPage = Number(actionEl.dataset.page) || 1;
      renderRecruitmentView();
      return;
    }

    if (action === 'rec-close-modal') {
      closeRecruitmentModal();
      return;
    }

    if (action === 'rec-open-detail') {
      await openApplicantDetailModal(actionEl.dataset.uid);
      return;
    }

    if (action === 'rec-open-new-period') {
      if (!canManageRecruitment()) return;
      openCreatePeriodModal();
      return;
    }

    if (action === 'rec-submit-new-period') {
      if (!canManageRecruitment()) return;
      const rawGen = (document.getElementById('rec-new-gen')?.value || '').trim();
      const gen = normalizeGenTag(rawGen) || rawGen;
      if (!gen) {
        showToast('Nama Gen wajib diisi.', 'warning');
        return;
      }
      const existingPeriods = getSortedPeriods();
      if (existingPeriods.some((p) => String(p.gen || '').toLowerCase() === gen.toLowerCase())) {
        showToast(`Gen "${gen}" sudah pernah digunakan pada folder lain.`, 'error');
        return;
      }
      const genMatch = gen.match(/(\d+)/);
      const genNumber = genMatch ? Number(genMatch[1]) : (suggestNextGenNumber());
      const periodId = `oprec-${gen.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
      const name = `Oprec ${gen}`;
      const prevId = state.recruitmentActivePeriodId || existingPeriods[0]?.id || null;

      let copiedSections = getDefaultSections();
      let copiedRubrics = getDefaultRubrics();
      let copiedSelectionStages = getDefaultSelectionStages();
      let copiedWa = getDefaultWaTemplates();
      let copiedEmail = getDefaultEmailTemplates();
      let copiedLink = `${window.location.origin}${window.location.pathname}#daftar`;

      if (prevId) {
        const [secSnap, cfgSnap] = await Promise.all([
          get(ref(db, `recruitment/periods/${prevId}/sections`)),
          get(ref(db, `recruitment/periods/${prevId}/config`))
        ]);
        if (secSnap.val()) copiedSections = secSnap.val();
        const prevCfg = cfgSnap.val();
        if (prevCfg?.rubrics) copiedRubrics = prevCfg.rubrics;
        if (prevCfg?.selectionStages) copiedSelectionStages = prevCfg.selectionStages;
        if (prevCfg?.waTemplates) copiedWa = prevCfg.waTemplates;
        if (prevCfg?.emailTemplates) copiedEmail = prevCfg.emailTemplates;
        if (prevCfg?.registrationLink) copiedLink = prevCfg.registrationLink;
      }

      const now = serverNow();
      const actor = getActorLabel();
      const patch = {
        'recruitment/activePeriodId': periodId,
        [`recruitment/periodList/${periodId}`]: {
          name,
          gen,
          genNumber,
          createdAt: now,
          createdBy: actor,
          ...(prevId ? { copiedFrom: prevId } : {})
        },
        [`recruitment/periods/${periodId}/config`]: {
          isOpen: false,
          closeAt: null,
          formVersion: 1,
          registrationLink: copiedLink,
          waTemplates: copiedWa,
          emailTemplates: copiedEmail,
          rubrics: copiedRubrics,
          selectionStages: copiedSelectionStages,
          updatedAt: now,
          updatedBy: actor
        },
        [`recruitment/periods/${periodId}/sections`]: copiedSections
      };
      if (state.recruitmentActivePeriodId && state.recruitmentActivePeriodId !== periodId) {
        patch[`recruitment/periodList/${state.recruitmentActivePeriodId}/archivedAt`] = now;
        patch[`recruitment/periods/${state.recruitmentActivePeriodId}/config/isOpen`] = false;
      }

      await update(ref(db), patch);
      logAccountActivity({
        action: 'recruitment_create_period',
        category: 'recruitment',
        target: periodId,
        detail: `Membuat folder ${name}`
      });
      document.getElementById('rec-modal-root').innerHTML = '';
      state.recruitmentSelectedPeriodId = periodId;
      subscribeSelectedPeriod(periodId);
      showToast(`Folder ${name} berhasil dibuat (status: Ditutup).`, 'success');
      return;
    }

    if (action === 'rec-open-delete-period') {
      openDeletePeriodModal();
      return;
    }

    if (action === 'rec-submit-delete-period') {
      if (!isMasterUser()) return;
      const periodId = state.recruitmentSelectedPeriodId;
      const meta = state.recruitmentPeriodList?.[periodId];
      if (!periodId || !meta) return;
      const typed = (document.getElementById('rec-del-confirm-input')?.value || '').trim();
      if (typed !== meta.name) {
        showToast(`Ketik persis "${meta.name}" untuk menghapus folder.`, 'warning');
        return;
      }
      const patch = {
        [`recruitment/periods/${periodId}`]: null,
        [`recruitment/periodList/${periodId}`]: null
      };
      // Clean up orphaned registry entries pointing to this deleted period
      Object.keys(state.recruitmentApplicants || {}).forEach((uid) => {
        if (uid) patch[`recruitment/registry/${uid}`] = null;
      });
      if (state.recruitmentActivePeriodId === periodId) {
        patch['recruitment/activePeriodId'] = null;
      }
      await update(ref(db), patch);
      logAccountActivity({
        action: 'recruitment_delete_period',
        category: 'recruitment',
        target: periodId,
        detail: `Menghapus permanen folder ${meta.name}`
      });
      closeRecruitmentModal();
      state.recruitmentSelectedPeriodId = null;
      unsubscribePeriodData();
      showToast(`Folder ${meta.name} berhasil dihapus.`, 'success');
      return;
    }

    if (action === 'rec-followup-wa') {
      if (!canManageRecruitment()) return;
      const uid = actionEl.dataset.uid;
      const app = state.recruitmentApplicants?.[uid];
      if (!app || !app.phone) return;
      const activeSections = getSortedSections(state.recruitmentSections, false);
      const tpl = state.recruitmentConfig?.waTemplates?.reminder || getDefaultWaTemplates().reminder;
      const msg = fillMessageTemplate(tpl, app, activeSections);
      if (openWhatsAppTab(app.phone, msg)) {
        lastContactChannelByUid[uid] = 'wa';
        showToast('WhatsApp dibuka di tab baru. Klik "Tandai Sudah" setelah pesan terkirim.', 'info');
      }
      return;
    }

    if (action === 'rec-followup-email') {
      if (!canManageRecruitment()) return;
      const uid = actionEl.dataset.uid;
      const app = state.recruitmentApplicants?.[uid];
      if (!app || !app.email) return;
      const activeSections = getSortedSections(state.recruitmentSections, false);
      const tpl = state.recruitmentConfig?.emailTemplates?.reminder || getDefaultEmailTemplates().reminder;
      const subj = fillMessageTemplate(tpl.subject, app, activeSections);
      const body = fillMessageTemplate(tpl.body, app, activeSections);
      openEmailComposer(`mailto:${encodeURIComponent(app.email)}?subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(body)}`);
      lastContactChannelByUid[uid] = 'email';
      showToast('Composer email dibuka. Klik "Tandai Sudah" setelah email terkirim.', 'info');
      return;
    }

    if (action === 'rec-mark-followup') {
      if (!canManageRecruitment()) return;
      const uid = actionEl.dataset.uid;
      const periodId = state.recruitmentSelectedPeriodId;
      if (!periodId || periodId !== state.recruitmentActivePeriodId || !uid) return;
      const channel = lastContactChannelByUid[uid] || 'manual';
      await recordFollowUp(uid, channel);
      showToast(`Ditandai Sudah di-Follow Up (${channel.toUpperCase()}).`, 'success');
      return;
    }

    if (action === 'rec-bulk-email') {
      if (!canManageRecruitment()) return;
      const periodId = state.recruitmentSelectedPeriodId;
      const activeSections = getSortedSections(state.recruitmentSections, false);
      const filtered = getFilteredApplicants(activeSections);
      const selectedSet = new Set(state.recruitmentSelectedUids || []);
      const targets = selectedSet.size > 0 ? filtered.filter((a) => selectedSet.has(a.uid)) : filtered;
      const emails = targets.map((a) => a.email).filter(Boolean);
      if (emails.length === 0) return;
      const tpl = state.recruitmentConfig?.emailTemplates?.reminder || getDefaultEmailTemplates().reminder;
      const sample = { fullName: 'Calon PIC Camvis', progress: { completed: {} } };
      const subj = fillMessageTemplate(tpl.subject, sample, activeSections);
      const body = fillMessageTemplate(tpl.body, sample, activeSections);
      openEmailComposer(`mailto:?bcc=${encodeURIComponent(emails.join(','))}&subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(body)}`);
      if (periodId && periodId === state.recruitmentActivePeriodId) {
        const now = serverNow();
        const actor = getActorLabel();
        const patch = {};
        targets.forEach((a) => {
          const prog = getApplicantProgressStats(a, activeSections);
          const nextCount = (Number(a.followUp?.count) || 0) + 1;
          const logKey = push(ref(db, `recruitment/periods/${periodId}/followUpLogs/${a.uid}`)).key;
          patch[`recruitment/periods/${periodId}/applicants/${a.uid}/followUp`] = {
            status: 'done',
            lastAt: now,
            lastBy: actor,
            lastChannel: 'email',
            count: nextCount,
            progressAtFollowUp: prog.done
          };
          patch[`recruitment/periods/${periodId}/followUpLogs/${a.uid}/${logKey}`] = {
            channel: 'email',
            by: actor,
            at: now,
            templateKey: 'reminder',
            progress: `${prog.done}/${prog.total}`
          };
        });
        await update(ref(db), patch);
      }
      showToast(`Email BCC dibuka & dicatat untuk ${emails.length} pendaftar.`, 'success');
      return;
    }

    if (action === 'rec-undo-followup') {
      if (!canManageRecruitment()) return;
      const uid = actionEl.dataset.uid;
      const periodId = state.recruitmentSelectedPeriodId;
      if (!periodId || !uid) return;
      await update(ref(db, `recruitment/periods/${periodId}/applicants/${uid}/followUp`), { status: 'none' });
      showToast('Status follow-up dibatalkan.', 'info');
      return;
    }

    if (action === 'rec-delete-applicant') {
      if (!canManageRecruitment()) return;
      await deleteDraftApplicants([actionEl.dataset.uid]);
      return;
    }

    if (action === 'rec-bulk-delete') {
      if (!canManageRecruitment()) return;
      await deleteDraftApplicants(state.recruitmentSelectedUids || []);
      return;
    }

    if (action === 'rec-recalc-progress') {
      if (!canManageRecruitment() || recalcRunning) return;
      const periodId = state.recruitmentSelectedPeriodId;
      if (!periodId) return;
      recalcRunning = true;
      renderRecruitmentView();
      try {
        const cfgVer = Number(state.recruitmentConfig?.formVersion) || 1;
        const uids = Object.entries(state.recruitmentApplicants || {})
          .filter(([, a]) => a && a.status !== 'deleted')
          .map(([uid]) => uid);
        const batchSize = 25;
        for (let i = 0; i < uids.length; i += batchSize) {
          const chunk = uids.slice(i, i + batchSize);
          const patch = {};
          await Promise.all(chunk.map(async (uid) => {
            const [fSnap, pSnap] = await Promise.all([
              get(ref(db, `recruitment/periods/${periodId}/forms/${uid}`)),
              get(ref(db, `recruitment/periods/${periodId}/photos/${uid}`))
            ]);
            const prog = computeApplicantProgress(
              state.recruitmentSections,
              fSnap.val() || {},
              pSnap.val() || '',
              cfgVer
            );
            patch[`recruitment/periods/${periodId}/applicants/${uid}/progress`] = prog;
          }));
          if (Object.keys(patch).length > 0) {
            await update(ref(db), patch);
          }
        }
        showToast(`Progres ${uids.length} pendaftar berhasil dihitung ulang.`, 'success');
      } finally {
        recalcRunning = false;
        renderRecruitmentView();
      }
      return;
    }

    // ==================== PHASE 2 & 3 ACTIONS ====================
    if (action === 'rec-preview-cv') {
      if (!detailCache) return;
      const periodId = state.recruitmentSelectedPeriodId;
      const app = state.recruitmentApplicants?.[detailCache.uid] || {};
      const mod = await import('./cv-template.js');
      mod.openCvPreviewModal({
        periodName: state.recruitmentPeriodList?.[periodId]?.name || periodId,
        applicant: app,
        sections: state.recruitmentSections || {},
        forms: detailCache.forms || {},
        photoDataUrl: detailCache.photo || ''
      });
      return;
    }

    if (action === 'rec-export-excel') {
      if (exportRunning) return;
      const periodId = state.recruitmentSelectedPeriodId;
      if (!periodId) return;
      exportRunning = true;
      exportProgressText = 'Memuat data...';
      renderRecruitmentView();
      try {
        const mod = await import('./recruitment-export.js');
        await mod.exportRecruitmentExcel({
          periodId,
          periodMeta: state.recruitmentPeriodList?.[periodId] || {},
          config: state.recruitmentConfig || {},
          sections: state.recruitmentSections || {},
          applicants: state.recruitmentApplicants || {},
          selection: recruitmentSelection,
          schedules: recruitmentSchedules,
          onProgress: (done, total) => {
            exportProgressText = `Export ${done}/${total}...`;
            const btn = document.querySelector('[data-action="rec-export-excel"]');
            if (btn) btn.textContent = exportProgressText;
          }
        });
      } finally {
        exportRunning = false;
        exportProgressText = '';
        renderRecruitmentView();
      }
      return;
    }

    if (action === 'rec-sel-stage') {
      selectionStage = actionEl.dataset.stage || 'cv';
      renderRecruitmentView();
      return;
    }

    if (action === 'rec-sched-stage') {
      scheduleStage = actionEl.dataset.stage || 'interview';
      renderRecruitmentView();
      return;
    }

    if (action === 'rec-start-selection-selected' || action === 'rec-start-selection-complete') {
      if (!canManageRecruitment()) return;
      const periodId = state.recruitmentSelectedPeriodId;
      if (!periodId || periodId !== state.recruitmentActivePeriodId) {
        showToast('Folder arsip bersifat read-only.', 'warning');
        return;
      }
      const activeSections = getSortedSections(state.recruitmentSections, false);
      const targetUids = action === 'rec-start-selection-selected'
        ? (state.recruitmentSelectedUids || []).filter((uid) => (state.recruitmentApplicants?.[uid]?.status || 'draft') === 'draft')
        : Object.entries(state.recruitmentApplicants || {})
            .filter(([, a]) => a && (a.status || 'draft') === 'draft' && getApplicantProgressStats(a, activeSections).isComplete)
            .map(([uid]) => uid);

      if (targetUids.length === 0) {
        showToast('Tidak ada pendaftar draft yang memenuhi syarat untuk dimulai seleksinya.', 'warning');
        return;
      }
      openConfirm({
        title: `Mulai Seleksi (${targetUids.length} Pendaftar)?`,
        message: 'Status pendaftar akan berubah menjadi Dalam Seleksi dan formulir mereka akan terkunci (read-only).',
        okText: 'Mulai Seleksi',
        onConfirm: async () => {
          const patch = {};
          targetUids.forEach((uid) => {
            patch[`recruitment/periods/${periodId}/applicants/${uid}/status`] = 'in_selection';
          });
          await update(ref(db), patch);
          state.recruitmentSelectedUids = [];
          logAccountActivity({
            action: 'recruitment_start_selection',
            category: 'recruitment',
            target: periodId,
            detail: `Memulai seleksi untuk ${targetUids.length} pendaftar`
          });
          showToast(`${targetUids.length} pendaftar masuk tahap seleksi.`, 'success');
        }
      });
      return;
    }

    if (action === 'rec-open-score') {
      if (!canAccessRecruitment()) return;
      const uid = actionEl.dataset.uid;
      const stage = actionEl.dataset.stage;
      if (!uid || !stage) return;
      activeScoreTarget = {
        uid,
        stage,
        returnTab: state.recruitmentTab === 'schedule' ? 'schedule' : 'selection'
      };
      renderRecruitmentView();
      window.scrollTo({ top: 0, behavior: 'instant' });
      return;
    }

    if (action === 'rec-close-score-page') {
      if (activeScoreTarget && scoreAutosaveTimer) {
        clearTimeout(scoreAutosaveTimer);
        scoreAutosaveTimer = null;
        await saveActiveScoreNow({ uid: activeScoreTarget.uid, stage: activeScoreTarget.stage, silent: true });
      }
      const backTab = activeScoreTarget?.returnTab || state.recruitmentTab || 'selection';
      activeScoreTarget = null;
      state.recruitmentTab = backTab;
      renderRecruitmentView();
      window.scrollTo({ top: 0, behavior: 'instant' });
      return;
    }

    if (action === 'rec-submit-score') {
      if (!canManageRecruitment()) return;
      const uid = actionEl.dataset.uid || activeScoreTarget?.uid;
      const stage = actionEl.dataset.stage || activeScoreTarget?.stage;
      if (!uid || !stage) return;
      clearTimeout(scoreAutosaveTimer);
      scoreAutosaveTimer = null;
      const ok = await saveActiveScoreNow({ uid, stage, silent: false });
      if (ok && activeScoreTarget) {
        const backTab = activeScoreTarget.returnTab || 'selection';
        activeScoreTarget = null;
        state.recruitmentTab = backTab;
        renderRecruitmentView();
        window.scrollTo({ top: 0, behavior: 'instant' });
      }
      return;
    }

    if (action === 'rec-announce-stage') {
      if (!canManageRecruitment()) return;
      const periodId = state.recruitmentSelectedPeriodId;
      const stage = actionEl.dataset.stage || selectionStage;
      if (!periodId || periodId !== state.recruitmentActivePeriodId) return;
      const eligible = getStageApplicants(stage);
      const decided = eligible.filter((a) => {
        const dec = stage === 'final'
          ? recruitmentSelection?.[a.uid]?.final?.decision
          : recruitmentSelection?.[a.uid]?.[stage]?.decision;
        return dec === 'pass' || dec === 'fail';
      });
      if (decided.length === 0) {
        showToast('Belum ada keputusan Lolos/Tidak Lolos pada tahap ini untuk diumumkan.', 'warning');
        return;
      }
      const stLabel = getActiveSelectionStages().find((s) => s.key === stage)?.label || stage;
      openConfirm({
        title: `Umumkan Hasil ${stLabel}?`,
        message: `Keputusan Lolos & Tidak Lolos untuk ${decided.length} pendaftar akan diumumkan serentak ke panel pendaftar (nilai & catatan penilai tetap rahasia).`,
        okText: 'Umumkan Sekarang',
        onConfirm: async () => {
          const now = serverNow();
          const patch = {};
          decided.forEach((a) => {
            const dec = stage === 'final'
              ? recruitmentSelection[a.uid].final.decision
              : recruitmentSelection[a.uid][stage].decision;
            patch[`recruitment/periods/${periodId}/results/${a.uid}/${stage}`] = dec;
            patch[`recruitment/periods/${periodId}/results/${a.uid}/stageLabels/${stage}`] = stLabel;
            patch[`recruitment/periods/${periodId}/results/${a.uid}/latestStage`] = stage;
            patch[`recruitment/periods/${periodId}/results/${a.uid}/latestDecision`] = dec;
            patch[`recruitment/periods/${periodId}/results/${a.uid}/latestLabel`] = stLabel;
            patch[`recruitment/periods/${periodId}/results/${a.uid}/updatedAt`] = now;
            if (dec === 'fail') {
              patch[`recruitment/periods/${periodId}/applicants/${a.uid}/status`] = 'eliminated';
              patch[`recruitment/periods/${periodId}/applicants/${a.uid}/eliminatedAt`] = stage;
            } else if (stage === 'final' && dec === 'pass') {
              if (a.status !== 'activated') {
                patch[`recruitment/periods/${periodId}/applicants/${a.uid}/status`] = 'passed';
              }
              patch[`recruitment/periods/${periodId}/applicants/${a.uid}/eliminatedAt`] = null;
            } else if (dec === 'pass' && (a.status === 'eliminated' || (a.status || 'draft') === 'draft')) {
              patch[`recruitment/periods/${periodId}/applicants/${a.uid}/status`] = 'in_selection';
              patch[`recruitment/periods/${periodId}/applicants/${a.uid}/eliminatedAt`] = null;
            }
          });
          await update(ref(db), patch);
          decided.forEach((a) => {
            const dec = stage === 'final'
              ? recruitmentSelection[a.uid].final.decision
              : recruitmentSelection[a.uid][stage].decision;
            if (!recruitmentResults[a.uid]) recruitmentResults[a.uid] = {};
            if (!recruitmentResults[a.uid].stageLabels) recruitmentResults[a.uid].stageLabels = {};
            recruitmentResults[a.uid][stage] = dec;
            recruitmentResults[a.uid].stageLabels[stage] = stLabel;
            recruitmentResults[a.uid].latestStage = stage;
            recruitmentResults[a.uid].latestDecision = dec;
            recruitmentResults[a.uid].latestLabel = stLabel;
            recruitmentResults[a.uid].updatedAt = now;
            if (state.recruitmentApplicants?.[a.uid]) {
              if (dec === 'fail') {
                state.recruitmentApplicants[a.uid].status = 'eliminated';
                state.recruitmentApplicants[a.uid].eliminatedAt = stage;
              } else if (stage === 'final' && dec === 'pass' && state.recruitmentApplicants[a.uid].status !== 'activated') {
                state.recruitmentApplicants[a.uid].status = 'passed';
                state.recruitmentApplicants[a.uid].eliminatedAt = null;
              } else if (dec === 'pass' && (state.recruitmentApplicants[a.uid].status === 'eliminated' || (state.recruitmentApplicants[a.uid].status || 'draft') === 'draft')) {
                state.recruitmentApplicants[a.uid].status = 'in_selection';
                state.recruitmentApplicants[a.uid].eliminatedAt = null;
              }
            }
          });
          renderRecruitmentView();
          logAccountActivity({
            action: 'recruitment_announce',
            category: 'recruitment',
            target: periodId,
            detail: `Mengumumkan hasil ${stLabel} (${decided.length} pendaftar)`
          });
          showToast(`Hasil ${stLabel} diumumkan serentak ke ${decided.length} pendaftar.`, 'success');
        }
      });
      return;
    }

    if (action === 'rec-wa-announce') {
      const uid = actionEl.dataset.uid;
      const stage = actionEl.dataset.stage || selectionStage;
      const app = state.recruitmentApplicants?.[uid];
      if (!app || !app.phone) return;
      const stLabel = getActiveSelectionStages().find((s) => s.key === stage)?.label || stage;
      const res = recruitmentResults?.[uid]?.[stage];
      const periodMeta = state.recruitmentPeriodList?.[state.recruitmentSelectedPeriodId] || {};
      const link = state.recruitmentConfig?.registrationLink || `${window.location.origin}${window.location.pathname}`;
      const msg = res === 'pass'
        ? `Halo ${app.fullName || 'Calon PIC'}! Selamat, kamu dinyatakan LOLOS tahap ${stLabel} Open Recruitment Camvis ${periodMeta.gen || ''}. Cek detail & jadwal selanjutnya di ${link}.`
        : `Halo ${app.fullName || 'Calon PIC'}. Terima kasih sudah mengikuti ${stLabel} Open Recruitment Camvis ${periodMeta.gen || ''}. Cek hasil lengkapnya di ${link}.`;
      openWhatsAppTab(app.phone, msg);
      return;
    }

    if (action === 'rec-activate-member' || action === 'rec-activate-all') {
      if (!canManageRecruitment()) return;
      const periodId = state.recruitmentSelectedPeriodId;
      if (!periodId || periodId !== state.recruitmentActivePeriodId) {
        showToast('Aktivasi hanya dapat dilakukan di folder aktif.', 'warning');
        return;
      }
      const targetUids = action === 'rec-activate-member'
        ? [actionEl.dataset.uid].filter(Boolean)
        : Object.entries(state.recruitmentApplicants || {})
            .filter(([uid, a]) => a && a.status === 'passed' && recruitmentSelection?.[uid]?.final?.decision === 'pass')
            .map(([uid]) => uid);
      if (targetUids.length === 0) {
        showToast('Tidak ada pendaftar Lolos Final yang siap diaktifkan.', 'warning');
        return;
      }
      const periodGen = state.recruitmentPeriodList?.[periodId]?.gen || 'Gen Baru';
      openConfirm({
        title: `Aktifkan ${targetUids.length} Peserta sebagai Member?`,
        message: `Akun akan otomatis dibuat sebagai Member (PIC) dengan tag "${periodGen}" dan langsung masuk Portal Member pada login berikutnya.`,
        okText: 'Aktifkan Sekarang',
        onConfirm: () => activateMembersAtomic(periodId, periodGen, targetUids)
      });
      return;
    }

    if (action === 'rec-open-slot-modal') {
      if (!canManageRecruitment()) return;
      openSlotModal(actionEl.dataset.slotId || null);
      return;
    }

    if (action === 'rec-submit-slot') {
      if (!canManageRecruitment()) return;
      const periodId = state.recruitmentSelectedPeriodId;
      if (!periodId || periodId !== state.recruitmentActivePeriodId) return;
      const slotId = actionEl.dataset.slotId || push(ref(db, `recruitment/periods/${periodId}/schedules/slots`)).key;
      const stage = document.getElementById('rec-slot-stage')?.value || scheduleStage;
      const date = (document.getElementById('rec-slot-date')?.value || '').trim();
      const start = (document.getElementById('rec-slot-start')?.value || '').trim();
      const end = (document.getElementById('rec-slot-end')?.value || '').trim();
      const location = (document.getElementById('rec-slot-loc')?.value || '').trim();
      const capacity = Math.max(1, Number(document.getElementById('rec-slot-cap')?.value) || 5);
      const evaluatorNames = (document.getElementById('rec-slot-evals')?.value || '').trim();
      if (!date || !start || !end || !location) {
        showToast('Tanggal, jam mulai/selesai, dan lokasi wajib diisi.', 'warning');
        return;
      }
      if (start >= end) {
        showToast('Jam selesai harus lebih besar dari jam mulai.', 'warning');
        return;
      }
      const slotPayload = {
        stage,
        date,
        start,
        end,
        location,
        capacity,
        evaluatorNames
      };
      await update(ref(db), {
        [`recruitment/periods/${periodId}/schedules/slots/${slotId}`]: slotPayload
      });
      if (!recruitmentSchedules.slots) recruitmentSchedules.slots = {};
      recruitmentSchedules.slots[slotId] = slotPayload;
      scheduleStage = stage;
      closeRecruitmentModal();
      renderRecruitmentView();
      showToast('Slot jadwal disimpan.', 'success');
      return;
    }

    if (action === 'rec-delete-slot') {
      if (!canManageRecruitment()) return;
      const periodId = state.recruitmentSelectedPeriodId;
      const slotId = actionEl.dataset.slotId;
      if (!periodId || !slotId) return;
      const slot = recruitmentSchedules?.slots?.[slotId];
      if (!slot) return;
      openConfirm({
        title: 'Hapus Slot Jadwal?',
        message: 'Pendaftar yang di-assign ke slot ini akan dikembalikan ke daftar belum terjadwal.',
        okText: 'Hapus Slot',
        danger: true,
        onConfirm: async () => {
          const patch = { [`recruitment/periods/${periodId}/schedules/slots/${slotId}`]: null };
          const assigns = recruitmentSchedules?.assignments || {};
          const affectedUids = [];
          Object.entries(assigns).forEach(([uid, map]) => {
            if (map?.[slot.stage] === slotId) {
              patch[`recruitment/periods/${periodId}/schedules/assignments/${uid}/${slot.stage}`] = null;
              if (recruitmentResults?.[uid]?.publishedSchedules?.[slot.stage]) {
                patch[`recruitment/periods/${periodId}/results/${uid}/publishedSchedules/${slot.stage}`] = null;
              }
              affectedUids.push(uid);
            }
          });
          await update(ref(db), patch);
          if (recruitmentSchedules.slots) delete recruitmentSchedules.slots[slotId];
          affectedUids.forEach((uid) => {
            if (recruitmentSchedules.assignments?.[uid]) delete recruitmentSchedules.assignments[uid][slot.stage];
            if (recruitmentResults?.[uid]?.publishedSchedules) delete recruitmentResults[uid].publishedSchedules[slot.stage];
          });
          renderRecruitmentView();
          showToast('Slot jadwal dihapus.', 'info');
        }
      });
      return;
    }

    if (action === 'rec-unassign-slot') {
      if (!canManageRecruitment()) return;
      const periodId = state.recruitmentSelectedPeriodId;
      const uid = actionEl.dataset.uid;
      const stage = actionEl.dataset.stage || scheduleStage;
      if (!periodId || !uid) return;
      const patch = {
        [`recruitment/periods/${periodId}/schedules/assignments/${uid}/${stage}`]: null
      };
      if (recruitmentResults?.[uid]?.publishedSchedules?.[stage]) {
        patch[`recruitment/periods/${periodId}/results/${uid}/publishedSchedules/${stage}`] = null;
      }
      await update(ref(db), patch);
      if (recruitmentSchedules.assignments?.[uid]) delete recruitmentSchedules.assignments[uid][stage];
      if (recruitmentResults?.[uid]?.publishedSchedules) delete recruitmentResults[uid].publishedSchedules[stage];
      renderRecruitmentView();
      return;
    }

    if (action === 'rec-auto-assign') {
      if (!canManageRecruitment()) return;
      const periodId = state.recruitmentSelectedPeriodId;
      if (!periodId || periodId !== state.recruitmentActivePeriodId) return;
      const stage = scheduleStage;
      const slots = Object.entries(recruitmentSchedules?.slots || {})
        .filter(([, s]) => s && s.stage === stage)
        .map(([id, s]) => ({ id, ...s }))
        .sort((a, b) => `${a.date} ${a.start}`.localeCompare(`${b.date} ${b.start}`));
      if (slots.length === 0) {
        showToast('Buat minimal 1 slot jadwal terlebih dahulu.', 'warning');
        return;
      }
      const assigns = recruitmentSchedules?.assignments || {};
      const eligible = getScheduleEligibleApplicants(stage);
      const unassigned = eligible.filter((a) => !assigns?.[a.uid]?.[stage]);
      if (unassigned.length === 0) {
        showToast('Semua pendaftar yang memenuhi syarat sudah terjadwal.', 'info');
        return;
      }
      const counts = {};
      slots.forEach((s) => {
        counts[s.id] = eligible.filter((a) => assigns?.[a.uid]?.[stage] === s.id).length;
      });
      // Fisher-Yates shuffle so allocation order is randomized
      const shuffled = [...unassigned];
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      const patch = {};
      const assignedPairs = [];
      let rrCursor = 0;
      shuffled.forEach((a) => {
        // Pick least-filled slot under capacity, breaking ties round-robin across slots
        let chosen = null;
        let minCount = Infinity;
        for (let step = 0; step < slots.length; step += 1) {
          const idx = (rrCursor + step) % slots.length;
          const s = slots[idx];
          const c = counts[s.id] || 0;
          const cap = Number(s.capacity) || 1;
          if (c < cap && c < minCount) {
            minCount = c;
            chosen = { slot: s, idx };
          }
        }
        if (chosen) {
          const avail = chosen.slot;
          patch[`recruitment/periods/${periodId}/schedules/assignments/${a.uid}/${stage}`] = avail.id;
          counts[avail.id] = (counts[avail.id] || 0) + 1;
          assignedPairs.push({ uid: a.uid, slotId: avail.id });
          rrCursor = (chosen.idx + 1) % slots.length;
        }
      });
      if (assignedPairs.length === 0) {
        showToast('Semua slot sudah penuh. Tambah slot atau naikkan kapasitas.', 'warning');
        return;
      }
      await update(ref(db), patch);
      if (!recruitmentSchedules.assignments) recruitmentSchedules.assignments = {};
      assignedPairs.forEach(({ uid, slotId }) => {
        if (!recruitmentSchedules.assignments[uid]) recruitmentSchedules.assignments[uid] = {};
        recruitmentSchedules.assignments[uid][stage] = slotId;
      });
      renderRecruitmentView();
      showToast(`${assignedPairs.length} pendaftar berhasil dibagi otomatis ke slot jadwal.`, 'success');
      return;
    }

    if (action === 'rec-announce-schedule') {
      if (!canManageRecruitment()) return;
      const periodId = state.recruitmentSelectedPeriodId;
      if (!periodId || periodId !== state.recruitmentActivePeriodId) return;
      const stage = actionEl.dataset.stage || scheduleStage;
      const stageMeta = getActiveScheduleStages().find((s) => s.key === stage);
      const stLabel = stageMeta?.label || stage;
      const assigns = recruitmentSchedules?.assignments || {};
      const slotsMap = recruitmentSchedules?.slots || {};
      const eligible = getScheduleEligibleApplicants(stage);
      const assignedPairs = eligible
        .map((a) => {
          const slotId = assigns?.[a.uid]?.[stage];
          const slot = slotId ? slotsMap[slotId] : null;
          return slot && slot.stage === stage ? { app: a, slotId, slot } : null;
        })
        .filter(Boolean);
      if (assignedPairs.length === 0) {
        showToast('Belum ada peserta yang di-assign ke slot pada tahap ini untuk diumumkan.', 'warning');
        return;
      }
      openConfirm({
        title: `Umumkan Jadwal ${stLabel}?`,
        message: `Jadwal untuk ${assignedPairs.length} peserta yang sudah di-assign akan tampil di panel pendaftar. Peserta yang belum di-assign tetap tidak melihat jadwal.`,
        okText: 'Umumkan Jadwal',
        onConfirm: async () => {
          const now = serverNow();
          const actor = getActorLabel();
          const patch = {};
          const assignedMap = new Map(assignedPairs.map((p) => [p.app.uid, p]));
          eligible.forEach((a) => {
            const pair = assignedMap.get(a.uid);
            if (pair) {
              patch[`recruitment/periods/${periodId}/results/${a.uid}/publishedSchedules/${stage}`] = {
                stage,
                stageLabel: stLabel,
                slotId: pair.slotId,
                date: pair.slot.date || '',
                start: pair.slot.start || '',
                end: pair.slot.end || '',
                location: pair.slot.location || '',
                publishedAt: now
              };
            } else if (recruitmentResults?.[a.uid]?.publishedSchedules?.[stage]) {
              patch[`recruitment/periods/${periodId}/results/${a.uid}/publishedSchedules/${stage}`] = null;
            }
          });
          const pubMeta = {
            published: true,
            publishedAt: now,
            by: actor,
            count: assignedPairs.length
          };
          patch[`recruitment/periods/${periodId}/config/publishedSchedules/${stage}`] = pubMeta;
          await update(ref(db), patch);

          if (!state.recruitmentConfig) state.recruitmentConfig = {};
          if (!state.recruitmentConfig.publishedSchedules) state.recruitmentConfig.publishedSchedules = {};
          state.recruitmentConfig.publishedSchedules[stage] = pubMeta;
          eligible.forEach((a) => {
            const pair = assignedMap.get(a.uid);
            if (pair) {
              if (!recruitmentResults[a.uid]) recruitmentResults[a.uid] = {};
              if (!recruitmentResults[a.uid].publishedSchedules) recruitmentResults[a.uid].publishedSchedules = {};
              recruitmentResults[a.uid].publishedSchedules[stage] = {
                stage,
                stageLabel: stLabel,
                slotId: pair.slotId,
                date: pair.slot.date || '',
                start: pair.slot.start || '',
                end: pair.slot.end || '',
                location: pair.slot.location || '',
                publishedAt: now
              };
            } else if (recruitmentResults?.[a.uid]?.publishedSchedules) {
              delete recruitmentResults[a.uid].publishedSchedules[stage];
            }
          });
          renderRecruitmentView();
          logAccountActivity({
            action: 'recruitment_announce_schedule',
            category: 'recruitment',
            target: periodId,
            detail: `Mengumumkan jadwal ${stLabel} (${assignedPairs.length} peserta)`
          });
          showToast(`Jadwal ${stLabel} resmi diumumkan ke ${assignedPairs.length} peserta.`, 'success');
        }
      });
      return;
    }

    if (action === 'rec-wa-schedule') {
      const uid = actionEl.dataset.uid;
      const stage = actionEl.dataset.stage || scheduleStage;
      const app = state.recruitmentApplicants?.[uid];
      const slotId = recruitmentSchedules?.assignments?.[uid]?.[stage];
      const slot = slotId ? recruitmentSchedules?.slots?.[slotId] : null;
      if (!app || !app.phone || !slot) return;
      const stLabel = getActiveScheduleStages().find((s) => s.key === stage)?.label || stage;
      const periodMeta = state.recruitmentPeriodList?.[state.recruitmentSelectedPeriodId] || {};
      const msg = `Halo ${app.fullName || 'Calon PIC'}! Berikut jadwal ${stLabel} Camvis ${periodMeta.gen || ''} kamu:\nTanggal: ${slot.date}\nJam: ${slot.start} - ${slot.end} WIB\nLokasi: ${slot.location}\nHarap hadir tepat waktu ya. Semangat!`;
      openWhatsAppTab(app.phone, msg);
      return;
    }

    if (action === 'rec-email-announce') {
      const uid = actionEl.dataset.uid;
      const stage = actionEl.dataset.stage || selectionStage;
      const app = state.recruitmentApplicants?.[uid];
      if (!app || !app.email) return;
      const stLabel = getActiveSelectionStages().find((s) => s.key === stage)?.label || stage;
      const res = recruitmentResults?.[uid]?.[stage];
      const periodMeta = state.recruitmentPeriodList?.[state.recruitmentSelectedPeriodId] || {};
      const link = state.recruitmentConfig?.registrationLink || `${window.location.origin}${window.location.pathname}`;
      const subj = `Pengumuman ${stLabel} — Open Recruitment Camvis ${periodMeta.gen || ''}`;
      const body = res === 'pass'
        ? `Halo ${app.fullName || 'Calon PIC'},\n\nSelamat! Kamu dinyatakan LOLOS tahap ${stLabel} Open Recruitment Camvis ${periodMeta.gen || ''}.\nSilakan cek detail & jadwal selanjutnya di: ${link}\n\nSemangat!\nTim Campus Visit UMN`
        : `Halo ${app.fullName || 'Calon PIC'},\n\nTerima kasih telah mengikuti tahap ${stLabel} Open Recruitment Camvis ${periodMeta.gen || ''}.\nSilakan cek hasil lengkapnya di: ${link}\n\nSalam hangat,\nTim Campus Visit UMN`;
      openEmailComposer(`mailto:${encodeURIComponent(app.email)}?subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(body)}`);
      return;
    }

    if (action === 'rec-email-schedule') {
      const uid = actionEl.dataset.uid;
      const stage = actionEl.dataset.stage || scheduleStage;
      const app = state.recruitmentApplicants?.[uid];
      const slotId = recruitmentSchedules?.assignments?.[uid]?.[stage];
      const slot = slotId ? recruitmentSchedules?.slots?.[slotId] : null;
      if (!app || !app.email || !slot) return;
      const stLabel = getActiveScheduleStages().find((s) => s.key === stage)?.label || stage;
      const periodMeta = state.recruitmentPeriodList?.[state.recruitmentSelectedPeriodId] || {};
      const subj = `Jadwal ${stLabel} — Open Recruitment Camvis ${periodMeta.gen || ''}`;
      const body = `Halo ${app.fullName || 'Calon PIC'},\n\nBerikut jadwal ${stLabel} kamu:\nTanggal: ${slot.date}\nJam: ${slot.start} - ${slot.end} WIB\nLokasi: ${slot.location}\n\nHarap hadir tepat waktu. Semangat!\nTim Campus Visit UMN`;
      openEmailComposer(`mailto:${encodeURIComponent(app.email)}?subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(body)}`);
    }
  } catch (err) {
    handleWriteError(err, 'Gagal memproses aksi Recruitment');
  }
}

// ==================== PHASE 2: SELECTION TAB ====================
function getStageAspects(stage) {
  const raw = state.recruitmentConfig?.rubrics?.[stage] || getDefaultRubrics()[stage] || {};
  return Object.entries(raw)
    .filter(([, a]) => a && typeof a === 'object' && a.active !== false)
    .map(([id, a]) => ({ id, ...a }))
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
}

function getStageApplicants(stage) {
  const activeSections = getSortedSections(state.recruitmentSections, false);
  const stageMeta = getActiveSelectionStages().find((s) => s.key === stage);
  const isFirstStage = !stageMeta || !stageMeta.prev;
  const nonDeleted = Object.entries(state.recruitmentApplicants || {})
    .filter(([, a]) => a && typeof a === 'object' && a.status !== 'deleted')
    .map(([uid, a]) => ({ uid, ...a }));
  if (isFirstStage) {
    return nonDeleted.filter(
      (a) => (a.status || 'draft') !== 'draft' || getApplicantProgressStats(a, activeSections).isComplete
    );
  }
  return nonDeleted.filter((a) => {
    const prevDec = recruitmentSelection?.[a.uid]?.[stageMeta.prev]?.decision;
    const hasOwn = stage === 'final'
      ? Boolean(recruitmentSelection?.[a.uid]?.final)
      : Boolean(recruitmentSelection?.[a.uid]?.[stage]);
    return prevDec === 'pass' || hasOwn || (stage === 'final' && (a.status === 'passed' || a.status === 'activated'));
  });
}

function renderSelectionTab(periodId, isArchived, canWrite) {
  const editable = Boolean(canWrite && !isArchived);
  const stages = getActiveSelectionStages();
  if (!stages.some((s) => s.key === selectionStage)) {
    selectionStage = stages[0]?.key || 'cv';
  }
  const stageMeta = stages.find((s) => s.key === selectionStage) || stages[0];
  const list = getStageApplicants(selectionStage);
  const aspects = selectionStage === 'final' ? [] : getStageAspects(selectionStage);
  const activeSections = getSortedSections(state.recruitmentSections, false);
  const completeDraftCount = Object.values(state.recruitmentApplicants || {}).filter(
    (a) => a && (a.status || 'draft') === 'draft' && getApplicantProgressStats(a, activeSections).isComplete
  ).length;
  const readyActivateCount = selectionStage === 'final'
    ? list.filter((a) => a.status === 'passed' && recruitmentSelection?.[a.uid]?.final?.decision === 'pass').length
    : 0;
  const evalTarget = Number(stageMeta.evaluatorCount) || 1;

  return `
    <div class="space-y-4">
      <!-- Stage Pills + Top Actions -->
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-1.5 flex-wrap">
          ${stages.map((st) => `
            <button type="button" data-action="rec-sel-stage" data-stage="${escapeHtml(st.key)}"
              class="px-3.5 py-1.5 rounded-full border text-xs font-extrabold transition-colors ${selectionStage === st.key ? 'bg-brand text-slate-950 border-brand' : 'bg-surface border-line text-slate-300 hover:text-white'}">
              ${escapeHtml(st.label)}
            </button>
          `).join('')}
          ${editable ? `
            <button type="button" data-action="fb-add-stage"
              class="px-3 py-1.5 rounded-full border border-dashed border-brand/50 bg-brand/10 hover:bg-brand/20 text-brand-soft text-xs font-bold transition-colors"
              title="Tambah tahap seleksi baru atau atur di Form & Pengaturan">
              + Tahap
            </button>
          ` : ''}
        </div>

        <div class="flex flex-wrap items-center gap-2">
          ${editable && selectionStage === 'cv' && completeDraftCount > 0 ? `
            <button type="button" data-action="rec-start-selection-complete"
              class="px-3.5 py-2 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/50 text-sky-200 text-xs font-bold transition-colors">
              Mulai Seleksi (${completeDraftCount} Draft Lengkap)
            </button>
          ` : ''}
          ${editable ? `
            <button type="button" data-action="rec-announce-stage" data-stage="${escapeHtml(selectionStage)}"
              class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
              Umumkan Hasil ${escapeHtml(stageMeta.label)}
            </button>
          ` : ''}
          ${editable && selectionStage === 'final' && readyActivateCount > 0 ? `
            <button type="button" data-action="rec-activate-all"
              class="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-extrabold transition-colors">
              Aktifkan Semua Lolos (${readyActivateCount})
            </button>
          ` : ''}
        </div>
      </div>

      <!-- Selection Table -->
      <div class="bg-surface border border-line rounded-2xl overflow-hidden">
        <div class="camvis-table-scroll">
          <table class="w-full text-left border-collapse text-xs min-w-[680px]">
            <thead>
              <tr class="border-b border-line bg-canvas/70 text-[11px] uppercase tracking-wider text-slate-400">
                <th class="p-3">Pendaftar</th>
                ${stageMeta.hasAttendance ? '<th class="p-3">Kehadiran</th>' : ''}
                <th class="p-3">${selectionStage === 'final' ? 'Ringkasan Nilai' : 'Penilaian Rubrik'}</th>
                <th class="p-3">Keputusan</th>
                <th class="p-3 text-right">Aksi</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line/60">
              ${list.length === 0 ? `
                <tr>
                  <td colspan="${stageMeta.hasAttendance ? 5 : 4}" class="p-8 text-center space-y-3">
                    <div class="text-slate-400">Belum ada pendaftar pada tahap ${escapeHtml(stageMeta.label)}.</div>
                    <button type="button" data-action="rec-tab" data-tab="applicants"
                      class="px-3.5 py-2 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/45 text-xs font-extrabold text-brand-soft transition-colors">
                      Lihat Pendaftar &amp; Progres
                    </button>
                  </td>
                </tr>
              ` : list.map((a) => {
                const stData = selectionStage === 'final'
                  ? recruitmentSelection?.[a.uid]?.final
                  : recruitmentSelection?.[a.uid]?.[selectionStage];
                const decision = stData?.decision || 'pending';
                const announced = recruitmentResults?.[a.uid]?.[selectionStage];
                const isSyncAnnounced = Boolean(announced && announced === decision);
                const avg = selectionStage === 'final' ? null : computeStageAverages(stData, aspects);
                const scoreEntries = selectionStage === 'final' ? [] : getStageScoreEntries(stData);
                const myScoreEntry = scoreEntries.find((e) => e.uid === state.user?.uid) || null;
                const isActivated = a.status === 'activated';

                return `
                  <tr class="hover:bg-elevated/40">
                    <td class="p-3">
                      <div class="font-bold text-white">${escapeHtml(a.fullName || a.email || '')}</div>
                      <div class="text-[11px] text-slate-400">${escapeHtml(a.nim || '-')} &bull; ${escapeHtml(a.major || '-')}</div>
                    </td>
                    ${stageMeta.hasAttendance ? `
                      <td class="p-3">
                        <select data-rec-attendance-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}" ${editable ? '' : 'disabled'}
                          class="px-2.5 py-1.5 rounded-lg bg-canvas border border-line text-xs text-white">
                          <option value="" ${!stData?.attendance ? 'selected' : ''}>- Pilih -</option>
                          <option value="hadir" ${stData?.attendance === 'hadir' ? 'selected' : ''}>Hadir</option>
                          <option value="izin" ${stData?.attendance === 'izin' ? 'selected' : ''}>Izin</option>
                          <option value="alpa" ${stData?.attendance === 'alpa' ? 'selected' : ''}>Alpa</option>
                        </select>
                      </td>
                    ` : ''}
                    <td class="p-3">
                      ${selectionStage === 'final' ? renderFinalScoreSummary(a.uid) : `
                        <div class="space-y-1">
                          <div class="flex items-center gap-1 flex-wrap">
                            <span class="font-mono font-extrabold tabular-nums ${avg.totalAvg ? 'text-brand' : 'text-slate-500'}">${avg.totalAvg ? `Skor ${avg.totalAvg}` : 'Belum dinilai'}</span>
                            ${scoreEntries.length > 0 ? scoreEntries.map((ev) => {
                              const aspText = aspects
                                .filter((asp) => ev.entry.aspects?.[asp.id] !== undefined)
                                .map((asp) => `${asp.label}: ${ev.entry.aspects[asp.id]}`)
                                .join(', ');
                              const tip = [aspText, ev.entry.notes].filter(Boolean).join(' • ');
                              const isMe = ev.uid === state.user?.uid;
                              const labelPrefix = scoreEntries.length > 1 ? '' : 'Dinilai: ';
                              return `
                                <span class="inline-flex items-center px-1.5 py-0.5 rounded-full ${isMe ? 'bg-brand/15 border-brand/40 text-brand-soft' : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'} border text-[11px] font-bold" title="${escapeHtml(tip)}">
                                  ${labelPrefix}${escapeHtml(ev.entry.evaluatorLabel || 'BPH')}${isMe ? ' (Anda)' : ''}
                                </span>
                              `;
                            }).join('') : ''}
                          </div>
                          ${scoreEntries.length > 0 ? `
                            <div class="flex flex-wrap gap-1">
                              ${aspects.filter((asp) => avg.aspectAvgs?.[asp.id] !== undefined).slice(0, 4).map((asp) =>
                                `<span class="px-1.5 py-0.5 rounded bg-brand/10 border border-brand/30 text-[11px] text-brand-soft tabular-nums">${escapeHtml(asp.label)}: <strong>${escapeHtml(String(avg.aspectAvgs[asp.id]))}</strong></span>`
                              ).join('')}
                            </div>
                          ` : ''}
                        </div>
                      `}
                    </td>
                    <td class="p-3">
                      <div class="flex items-center gap-2 flex-wrap">
                        <select data-rec-decision-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}" ${editable && !isActivated ? '' : 'disabled'}
                          class="px-2.5 py-1.5 rounded-lg bg-canvas border ${decision === 'pass' ? 'border-emerald-500/60 text-emerald-300' : (decision === 'fail' ? 'border-red-500/60 text-red-300' : 'border-line text-slate-200')} text-xs font-bold">
                          <option value="pending" ${decision === 'pending' ? 'selected' : ''}>Pending</option>
                          <option value="pass" ${decision === 'pass' ? 'selected' : ''}>Lolos</option>
                          <option value="fail" ${decision === 'fail' ? 'selected' : ''}>Tidak Lolos</option>
                        </select>
                        ${isSyncAnnounced
                          ? `<span class="px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-400/40 text-sky-300 text-[10px] font-bold">Diumumkan</span>`
                          : (decision !== 'pending'
                              ? `<span class="px-1.5 py-0.5 rounded bg-amber-500/12 border border-amber-400/35 text-amber-300 text-[10px] font-bold">Belum diumumkan</span>`
                              : '')
                        }
                      </div>
                    </td>
                    <td class="p-3 text-right whitespace-nowrap">
                      <div class="inline-flex items-center gap-1">
                        ${selectionStage !== 'final' && (editable || scoreEntries.length > 0) ? `
                          <button type="button" data-action="rec-open-score" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}"
                            class="px-2.5 py-1.5 rounded-lg ${!editable ? 'bg-elevated border-line text-slate-300 hover:text-white' : 'bg-brand/20 hover:bg-brand/30 border-brand/55 text-brand-soft'} border text-[11px] font-extrabold transition-colors"
                            title="${!editable ? 'Mode baca nilai rubrik' : 'Buka halaman penilaian rubrik'}">${!editable ? 'Lihat Nilai' : (myScoreEntry ? 'Edit Nilai' : 'Nilai')}</button>
                        ` : ''}
                        <div class="hidden sm:inline-flex items-center gap-1">
                          <button type="button" data-action="rec-open-detail" data-uid="${escapeHtml(a.uid)}"
                            class="px-2 py-1.5 rounded-lg bg-transparent hover:bg-elevated border border-line/70 text-[11px] font-semibold text-slate-300 transition-colors">Detail</button>
                          ${announced && a.phone ? `
                            <button type="button" data-action="rec-wa-announce" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}"
                              class="px-2 py-1.5 rounded-lg bg-transparent hover:bg-emerald-500/15 border border-emerald-500/35 text-[11px] font-semibold text-emerald-300 transition-colors">WA</button>
                          ` : ''}
                          ${announced && a.email ? `
                            <button type="button" data-action="rec-email-announce" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}"
                              class="px-2 py-1.5 rounded-lg bg-transparent hover:bg-sky-500/15 border border-sky-500/35 text-[11px] font-semibold text-sky-300 transition-colors">Email</button>
                          ` : ''}
                        </div>
                        <details class="camvis-row-menu relative sm:hidden inline-block text-left">
                          <summary class="px-2 py-1.5 rounded-lg bg-elevated border border-line text-[11px] font-bold text-slate-300" aria-label="Aksi lainnya">&#8943;</summary>
                          <div class="camvis-row-menu-pop flex flex-col gap-1">
                            <button type="button" data-action="rec-open-detail" data-uid="${escapeHtml(a.uid)}" class="w-full text-left px-2.5 py-2 rounded-lg text-xs font-semibold text-slate-200">Detail / CV</button>
                            ${announced && a.phone ? `<button type="button" data-action="rec-wa-announce" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}" class="w-full text-left px-2.5 py-2 rounded-lg text-xs font-semibold text-emerald-300">WhatsApp</button>` : ''}
                            ${announced && a.email ? `<button type="button" data-action="rec-email-announce" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}" class="w-full text-left px-2.5 py-2 rounded-lg text-xs font-semibold text-sky-300">Email</button>` : ''}
                          </div>
                        </details>
                        ${editable && selectionStage === 'final' && decision === 'pass' && !isActivated ? (
                          a.status === 'passed'
                            ? `<button type="button" data-action="rec-activate-member" data-uid="${escapeHtml(a.uid)}"
                                class="px-2.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-[11px] font-extrabold">Aktifkan Member</button>`
                            : `<span class="px-2 py-1 rounded-lg bg-amber-500/12 border border-amber-400/35 text-amber-200 text-[10px] font-bold">Umumkan dulu</span>`
                        ) : ''}
                        ${isActivated ? `<span class="px-2 py-1 rounded-lg bg-brand/15 border border-brand/40 text-brand-soft text-[10px] font-bold">Aktif (Member)</span>` : ''}
                      </div>
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function renderDetailSelectionCard(uid) {
  const sel = recruitmentSelection?.[uid] || {};
  const stages = getActiveSelectionStages();
  const hasAny = stages.some((st) => sel[st.key]);
  if (!hasAny) return '';
  return `
    <div class="rounded-xl bg-canvas/70 border border-line p-4 space-y-2.5">
      <h4 class="text-sm font-extrabold text-white">Penilaian &amp; Keputusan per Tahap</h4>
      <div class="space-y-2">
        ${stages.map((st) => {
          const d = sel[st.key];
          if (!d) return '';
          const aspects = st.key === 'final' ? [] : getStageAspects(st.key);
          const avg = st.key === 'final' ? null : computeStageAverages(d, aspects);
          const entries = st.key === 'final' ? [] : getStageScoreEntries(d);
          const dec = d.decision || 'pending';
          const decCls = dec === 'pass' ? 'text-emerald-300' : (dec === 'fail' ? 'text-red-300' : 'text-slate-400');
          return `
            <div class="border-t border-line/50 pt-2 space-y-1">
              <div class="flex items-center justify-between gap-2">
                <span class="font-bold text-white">${escapeHtml(st.label)}${d.attendance ? ` (${escapeHtml(d.attendance)})` : ''}</span>
                <span class="font-bold uppercase text-[10px] ${decCls}">${dec === 'pass' ? 'Lolos' : (dec === 'fail' ? 'Tidak Lolos' : 'Pending')}${avg?.totalAvg ? ` &bull; Skor ${avg.totalAvg}` : ''}</span>
              </div>
              ${entries.length > 0 ? `
                <div class="space-y-1 pl-2 border-l border-line">
                  ${entries.map((ev) => `
                    <div class="text-[11px] text-slate-300"><strong class="${ev.uid === state.user?.uid ? 'text-brand-soft' : 'text-emerald-300'}">Dinilai oleh: ${escapeHtml(ev.entry.evaluatorLabel || 'BPH')}${ev.uid === state.user?.uid ? ' (Anda)' : ''}</strong> — ${escapeHtml(aspects.filter((a) => ev.entry.aspects?.[a.id] !== undefined).map((a) => `${a.label}: ${ev.entry.aspects[a.id]}`).join(', ') || 'Hanya catatan')}${ev.entry.notes ? ` <span class="text-slate-400 italic">("${escapeHtml(ev.entry.notes)}")</span>` : ''}</div>
                  `).join('')}
                </div>
              ` : ''}
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

function renderFinalScoreSummary(uid) {
  const sel = recruitmentSelection?.[uid] || {};
  const nonFinalStages = getActiveSelectionStages().filter((s) => !s.isFinal);
  const parts = nonFinalStages.map((st) => {
    const avg = computeStageAverages(sel[st.key], getStageAspects(st.key)).totalAvg;
    return avg ? { k: st.key, label: st.label, avg } : null;
  }).filter(Boolean);
  if (parts.length === 0) return '<span class="text-slate-500">-</span>';
  const total = (parts.reduce((s, p) => s + p.avg, 0) / parts.length).toFixed(2);
  return `
    <div class="space-y-1">
      <div class="font-mono font-extrabold text-brand">Rata-rata: ${total}</div>
      <div class="flex flex-wrap gap-1">${parts.map((p) => `<span class="px-1.5 py-0.5 rounded bg-canvas border border-line text-[10px] text-slate-300">${escapeHtml(p.label)}: ${p.avg}</span>`).join('')}</div>
    </div>
  `;
}

function refreshScoringOwnerBadgeDom(uid, stage, myUid) {
  const ownerBadge = document.getElementById('rec-score-owner-label');
  if (!ownerBadge) return;
  const entries = getStageScoreEntries(recruitmentSelection?.[uid]?.[stage]);
  ownerBadge.textContent = formatScoreEvaluatorsLabel(entries, myUid);
  ownerBadge.className = `inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold ${
    entries.length > 0
      ? 'bg-emerald-500/15 border border-emerald-500/40 text-emerald-300'
      : 'bg-sky-500/12 border border-sky-400/40 text-sky-300'
  }`;
}

async function saveActiveScoreNow({ uid, stage, silent = true } = {}) {
  if (!canManageRecruitment()) return false;
  const periodId = state.recruitmentSelectedPeriodId;
  const evalUid = state.user?.uid;
  if (!periodId || periodId !== state.recruitmentActivePeriodId || !uid || !stage || !evalUid) return false;

  const existingMyEntry = recruitmentSelection?.[uid]?.[stage]?.scores?.[evalUid];
  const hadExistingMyScore = hasScoreContribution(existingMyEntry);

  const aspects = {};
  document.querySelectorAll('#rec-score-page [data-score-aspect]').forEach((inp) => {
    const val = Number(inp.value);
    if (val >= 1 && val <= 5) aspects[inp.dataset.scoreAspect] = val;
  });
  const notes = (document.getElementById('rec-score-notes')?.value || '').trim().slice(0, 600);
  if (Object.keys(aspects).length === 0 && !notes) {
    if (hadExistingMyScore || existingMyEntry) {
      try {
        await update(ref(db), {
          [`recruitment/periods/${periodId}/selection/${uid}/${stage}/scores/${evalUid}`]: null
        });
        if (recruitmentSelection?.[uid]?.[stage]?.scores) {
          delete recruitmentSelection[uid][stage].scores[evalUid];
        }
        refreshScoringOwnerBadgeDom(uid, stage, evalUid);
        if (!silent) showToast('Kontribusi penilaian dikosongkan sehingga pencatatan penilai dihapus.', 'info');
        return true;
      } catch (err) {
        handleWriteError(err, 'Gagal menghapus nilai rubrik');
        return false;
      }
    }
    if (!silent) showToast('Pilih minimal 1 nilai rubrik atau isi catatan terlebih dahulu.', 'warning');
    return false;
  }

  const scoreEntry = {
    evaluatorLabel: getActorLabel(),
    aspects,
    notes,
    at: existingMyEntry?.at || serverNow(),
    updatedAt: serverNow()
  };

  try {
    await update(ref(db), {
      [`recruitment/periods/${periodId}/selection/${uid}/${stage}/scores/${evalUid}`]: scoreEntry
    });
    if (!recruitmentSelection[uid]) recruitmentSelection[uid] = {};
    if (!recruitmentSelection[uid][stage]) recruitmentSelection[uid][stage] = {};
    if (!recruitmentSelection[uid][stage].scores) recruitmentSelection[uid][stage].scores = {};
    recruitmentSelection[uid][stage].scores[evalUid] = scoreEntry;
    refreshScoringOwnerBadgeDom(uid, stage, evalUid);
    if (!silent) showToast('Nilai rubrik berhasil disimpan.', 'success');
    return true;
  } catch (err) {
    handleWriteError(err, 'Gagal menyimpan nilai rubrik');
    return false;
  }
}

function renderScoringPage(periodId, isArchived, canWrite) {
  const target = activeScoreTarget;
  if (!target?.uid || !target?.stage) return '';
  const { uid, stage, returnTab } = target;
  const app = state.recruitmentApplicants?.[uid] || {};
  const aspects = getStageAspects(stage);
  const stData = recruitmentSelection?.[uid]?.[stage] || {};
  const entries = getStageScoreEntries(stData);
  const myUid = state.user?.uid;
  const rawMyEntry = stData?.scores?.[myUid] && typeof stData.scores[myUid] === 'object' ? stData.scores[myUid] : null;
  const myHasScore = hasScoreContribution(rawMyEntry);
  const myEntry = myHasScore ? rawMyEntry : {};
  const otherEntries = entries.filter((e) => e.uid !== myUid);
  const editable = Boolean(canWrite && !isArchived);
  const stLabel = getActiveSelectionStages().find((s) => s.key === stage)?.label || stage;
  const backLabel = returnTab === 'schedule' ? 'Kembali ke Jadwal' : 'Kembali ke Seleksi';

  return `
    <div id="rec-score-page" data-uid="${escapeHtml(uid)}" data-stage="${escapeHtml(stage)}" class="max-w-3xl mx-auto space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <button type="button" data-action="rec-close-score-page"
          class="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-surface hover:bg-elevated border border-line text-xs font-bold text-slate-200 transition-colors">
          &larr; ${escapeHtml(backLabel)}
        </button>
        <div class="flex items-center gap-2">
          <button type="button" data-action="rec-open-detail" data-uid="${escapeHtml(uid)}"
            class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-xs font-bold text-slate-200">
            Lihat Detail / CV
          </button>
          ${!editable ? `<span class="text-xs font-semibold text-slate-400">Mode Baca</span>` : ''}
        </div>
      </div>

      <div class="bg-surface border border-line rounded-2xl p-5 sm:p-6 space-y-5">
        <div class="flex flex-wrap items-start justify-between gap-3 border-b border-line/70 pb-4">
          <div class="min-w-0">
            <div class="text-[11px] font-bold uppercase tracking-wider text-brand">Penilaian Rubrik &bull; ${escapeHtml(stLabel)}</div>
            <h2 class="text-xl sm:text-2xl font-extrabold text-white mt-0.5 truncate">${escapeHtml(app.fullName || app.email || '')}</h2>
            <div class="text-xs text-slate-400 mt-0.5">${escapeHtml(app.nim || '-')} &bull; ${escapeHtml(app.major || '-')}</div>
          </div>
          <span id="rec-score-owner-label" class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold ${entries.length > 0 ? 'bg-emerald-500/15 border border-emerald-500/40 text-emerald-300' : 'bg-sky-500/12 border border-sky-400/40 text-sky-300'}">
            ${escapeHtml(formatScoreEvaluatorsLabel(entries, myUid))}
          </span>
        </div>

        ${editable && !myHasScore ? `
          <div class="p-3 rounded-xl bg-sky-500/12 border border-sky-400/35 text-xs text-sky-200 leading-relaxed">
            Pilih skor rubrik (1–5) dan/atau isi catatan — namamu (<strong>${escapeHtml(getActorLabel())}</strong>) akan tercatat sebagai penilai pendaftar ini${otherEntries.length > 0 ? ` bersama ${otherEntries.length} penilai lain` : ''}.
          </div>
        ` : ''}

        ${(editable || myHasScore) ? `
          <div class="space-y-2.5">
            ${aspects.length === 0 ? `
              <div class="p-4 rounded-xl bg-canvas border border-line text-xs text-slate-400">Belum ada aspek rubrik aktif untuk tahap ini.</div>
            ` : aspects.map((asp) => {
              const cur = Number(myEntry.aspects?.[asp.id]) || 0;
              return `
                <div class="flex items-center justify-between gap-3 p-3.5 rounded-xl bg-canvas border border-line">
                  <label for="score-asp-${escapeHtml(asp.id)}" class="text-xs sm:text-sm font-bold text-slate-200">${escapeHtml(asp.label)}</label>
                  <select id="score-asp-${escapeHtml(asp.id)}" data-score-aspect="${escapeHtml(asp.id)}" ${editable ? '' : 'disabled'}
                    class="px-3 py-2 rounded-lg bg-surface border border-line text-xs font-mono font-bold text-brand focus:border-brand focus:outline-none">
                    <option value="" ${cur === 0 ? 'selected' : ''}>- Pilih -</option>
                    ${[1, 2, 3, 4, 5].map((n) => `<option value="${n}" ${cur === n ? 'selected' : ''}>${n}</option>`).join('')}
                  </select>
                </div>
              `;
            }).join('')}
          </div>

          <div>
            <label for="rec-score-notes" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Catatan Penilai (hanya terlihat BPH)</label>
            <textarea id="rec-score-notes" rows="4" maxlength="600" ${editable ? '' : 'disabled'}
              placeholder="Kesan, catatan wawancara, kelebihan/kekurangan..."
              class="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-line text-xs sm:text-sm text-white focus:border-brand focus:outline-none leading-relaxed">${escapeHtml(myEntry.notes || '')}</textarea>
          </div>
        ` : (entries.length === 0 ? '<div class="p-4 rounded-xl bg-canvas border border-line text-xs text-slate-400">Belum ada penilaian rubrik untuk pendaftar ini.</div>' : '')}

        ${otherEntries.length > 0 ? `
          <div class="space-y-2 pt-2 border-t border-line/70">
            <div class="text-xs font-bold uppercase tracking-wider text-slate-300">Penilaian BPH Lainnya</div>
            <div class="space-y-2">
              ${otherEntries.map((ev) => `
                <div class="p-3 rounded-xl bg-canvas/80 border border-line space-y-1.5 text-xs">
                  <div class="flex items-center justify-between gap-2 flex-wrap">
                    <span class="font-bold text-emerald-300">${escapeHtml(ev.entry.evaluatorLabel || 'BPH')}</span>
                    <div class="flex flex-wrap gap-1">
                      ${aspects.filter((asp) => ev.entry.aspects?.[asp.id] !== undefined).map((asp) =>
                        `<span class="px-1.5 py-0.5 rounded bg-brand/10 border border-brand/30 text-[10px] text-brand-soft">${escapeHtml(asp.label)}: <strong>${escapeHtml(String(ev.entry.aspects[asp.id]))}</strong></span>`
                      ).join('')}
                    </div>
                  </div>
                  ${ev.entry.notes ? `<div class="text-[11px] text-slate-300 italic">"${escapeHtml(ev.entry.notes)}"</div>` : ''}
                </div>
              `).join('')}
            </div>
          </div>
        ` : ''}

        <div class="pt-3 border-t border-line/70 flex flex-wrap items-center justify-between gap-2.5">
          <div class="text-[11px] text-slate-400">
            ${editable ? 'Pastikan skor dan catatan sudah sesuai sebelum kembali.' : 'Tampilan hanya baca (read-only).'}
          </div>
          <div class="flex items-center gap-2">
            ${editable ? `
              <button type="button" data-action="rec-submit-score" data-uid="${escapeHtml(uid)}" data-stage="${escapeHtml(stage)}"
                class="px-4 py-2 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
                Simpan &amp; Kembali
              </button>
            ` : `
              <button type="button" data-action="rec-close-score-page"
                class="px-4 py-2 rounded-xl bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-slate-200 transition-colors">
                Kembali
              </button>
            `}
          </div>
        </div>
      </div>
    </div>
  `;
}

function bindScoringPageEvents() {
  const page = document.getElementById('rec-score-page');
  if (!page || !activeScoreTarget) return;
  const { uid, stage } = activeScoreTarget;

  page.querySelectorAll('[data-score-aspect]').forEach((sel) => {
    sel.addEventListener('change', () => {
      clearTimeout(scoreAutosaveTimer);
      scoreAutosaveTimer = null;
      saveActiveScoreNow({ uid, stage, silent: true });
    });
  });

  const notesEl = document.getElementById('rec-score-notes');
  if (notesEl) {
    notesEl.addEventListener('input', () => {
      clearTimeout(scoreAutosaveTimer);
      scoreAutosaveTimer = setTimeout(() => {
        scoreAutosaveTimer = null;
        saveActiveScoreNow({ uid, stage, silent: true });
      }, 500);
    });
    notesEl.addEventListener('blur', () => {
      if (scoreAutosaveTimer) {
        clearTimeout(scoreAutosaveTimer);
        scoreAutosaveTimer = null;
        saveActiveScoreNow({ uid, stage, silent: true });
      }
    });
  }
}

// ==================== PHASE 3: SCHEDULE TAB ====================
function getScheduleEligibleApplicants(stage) {
  const meta = getActiveSelectionStages().find((s) => s.key === stage);
  if (!meta) return [];
  return Object.entries(state.recruitmentApplicants || {})
    .filter(([uid, a]) => {
      if (!a || a.status === 'deleted' || a.status === 'draft') return false;
      if (!meta.prev) return true;
      return recruitmentSelection?.[uid]?.[meta.prev]?.decision === 'pass';
    })
    .map(([uid, a]) => ({ uid, ...a }));
}

function renderScheduleTab(periodId, isArchived, canWrite) {
  const editable = Boolean(canWrite && !isArchived);
  const scheduleStages = getActiveScheduleStages();
  if (scheduleStages.length === 0) {
    return `
      <div class="bg-surface border border-line rounded-2xl p-8 text-center space-y-3">
        <p class="text-sm font-bold text-white">Belum ada tahap seleksi yang mengaktifkan jadwal/ruangan.</p>
        <p class="text-xs text-slate-400">Aktifkan opsi jadwal pada tahap seleksi di tab Form &amp; Pengaturan atau tambah tahap baru.</p>
        ${editable ? `
          <button type="button" data-action="fb-add-stage"
            class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
            + Tambah Tahap Berjadwal
          </button>
        ` : ''}
      </div>
    `;
  }

  if (!scheduleStages.some((s) => s.key === scheduleStage)) {
    scheduleStage = scheduleStages[0].key;
  }
  const activeStageMeta = scheduleStages.find((s) => s.key === scheduleStage) || scheduleStages[0];
  const slots = Object.entries(recruitmentSchedules?.slots || {})
    .filter(([, s]) => s && s.stage === scheduleStage)
    .map(([id, s]) => ({ id, ...s }))
    .sort((a, b) => `${a.date} ${a.start}`.localeCompare(`${b.date} ${b.start}`));
  const assigns = recruitmentSchedules?.assignments || {};
  const eligible = getScheduleEligibleApplicants(scheduleStage);
  const unassigned = eligible.filter((a) => !assigns?.[a.uid]?.[scheduleStage]);
  const assignedCount = eligible.length - unassigned.length;
  const pubMeta = state.recruitmentConfig?.publishedSchedules?.[scheduleStage] || null;

  return `
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-1.5 flex-wrap">
          ${scheduleStages.map((st) => `
            <button type="button" data-action="rec-sched-stage" data-stage="${escapeHtml(st.key)}"
              class="px-3.5 py-1.5 rounded-full border text-xs font-extrabold transition-colors ${scheduleStage === st.key ? 'bg-brand text-slate-950 border-brand' : 'bg-surface border-line text-slate-300 hover:text-white'}">
              ${escapeHtml(st.label)}
            </button>
          `).join('')}
        </div>
        ${editable ? `
          <div class="flex flex-wrap items-center gap-2">
            <button type="button" data-action="rec-auto-assign"
              class="px-3.5 py-2 rounded-lg bg-elevated hover:bg-slate-700 border border-brand/45 text-brand-soft text-xs font-bold transition-colors">
              Bagi Otomatis (${unassigned.length} belum terjadwal)
            </button>
            <button type="button" data-action="rec-announce-schedule" data-stage="${escapeHtml(scheduleStage)}"
              class="px-3.5 py-2 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/50 text-sky-200 text-xs font-extrabold transition-colors">
              ${pubMeta?.published ? `Perbarui Pengumuman Jadwal (${assignedCount})` : `Umumkan Jadwal ${escapeHtml(activeStageMeta.label)} (${assignedCount})`}
            </button>
            <button type="button" data-action="rec-open-slot-modal"
              class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
              + Buat Slot
            </button>
          </div>
        ` : ''}
      </div>

      <!-- Schedule Visibility Status Bar -->
      <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 rounded-xl bg-surface border ${pubMeta?.published ? 'border-emerald-500/40' : 'border-amber-500/35'} text-xs">
        <div class="flex items-center gap-2 flex-wrap">
          ${pubMeta?.published
            ? `<span class="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-bold text-[11px]">Jadwal Diumumkan</span>
               <span class="text-slate-300">Terakhir diumumkan ${escapeHtml(formatShortDate(pubMeta.publishedAt))} (${Number(pubMeta.count) || 0} peserta). Klik <strong>Perbarui Pengumuman Jadwal</strong> bila ada perubahan slot/ruangan.</span>`
            : `<span class="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/40 text-amber-300 font-bold text-[11px]">Belum Diumumkan</span>
               <span class="text-slate-400">Penempatan ruangan masih tersembunyi dari peserta sampai BPH klik <strong>Umumkan Jadwal</strong>.</span>`
          }
        </div>
      </div>

      <!-- Slots Grid -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        ${slots.length === 0 ? `
          <div class="lg:col-span-2 bg-surface border border-line rounded-2xl p-8 text-center space-y-3">
            <div class="text-xs sm:text-sm text-slate-400">Belum ada slot jadwal untuk tahap ini.</div>
            ${editable ? `
              <button type="button" data-action="rec-open-slot-modal"
                class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
                + Buat Slot Pertama
              </button>
            ` : ''}
          </div>
        ` : slots.map((slot) => {
          const assignedList = eligible.filter((a) => assigns?.[a.uid]?.[scheduleStage] === slot.id);
          const stageAspects = getStageAspects(scheduleStage);
          return `
            <div class="bg-surface border border-line rounded-2xl p-4 space-y-3">
              <div class="flex items-start justify-between gap-2">
                <div>
                  <div class="text-sm font-extrabold text-white">${escapeHtml(formatScheduleDateId(slot.date))} &bull; ${escapeHtml(formatScheduleTimeRange(slot.start, slot.end))}</div>
                  <div class="text-xs text-slate-400 mt-0.5">Lokasi: <strong class="text-slate-200">${escapeHtml(slot.location)}</strong>${slot.evaluatorNames ? ` &bull; Penilai: ${escapeHtml(slot.evaluatorNames)}` : ''}</div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <span class="px-2 py-0.5 rounded-full bg-canvas border border-line font-mono text-[11px] font-bold ${assignedList.length >= Number(slot.capacity) ? 'text-amber-300' : 'text-emerald-300'}">${assignedList.length}/${slot.capacity}</span>
                  ${editable ? `
                    <button type="button" data-action="rec-open-slot-modal" data-slot-id="${escapeHtml(slot.id)}" class="px-2 py-1 rounded-lg bg-transparent hover:bg-elevated border border-line/70 text-[10px] font-semibold text-slate-300">Edit</button>
                    <button type="button" data-action="rec-delete-slot" data-slot-id="${escapeHtml(slot.id)}" class="px-2 py-1 rounded-lg bg-transparent hover:bg-red-500/15 border border-red-500/35 text-[10px] font-semibold text-red-300">Hapus</button>
                  ` : ''}
                </div>
              </div>
              <div class="divide-y divide-line/50 border-t border-line/60 text-xs">
                ${assignedList.length === 0 ? `<div class="py-2 text-slate-500">Belum ada pendaftar di-assign.</div>` : assignedList.map((a) => {
                  const stData = recruitmentSelection?.[a.uid]?.[scheduleStage];
                  const scoreEntries = getStageScoreEntries(stData);
                  const myScoreEntry = scoreEntries.find((e) => e.uid === state.user?.uid) || null;
                  const avg = scoreEntries.length > 0 ? computeStageAverages(stData, stageAspects) : null;
                  return `
                    <div class="py-2 flex items-center justify-between gap-2">
                      <div class="min-w-0 space-y-0.5">
                        <div class="truncate">
                          <span class="font-bold text-white">${escapeHtml(a.fullName || a.email || '')}</span>
                          <span class="text-slate-400 text-[11px]"> (${escapeHtml(a.major || '-')})</span>
                        </div>
                        ${scoreEntries.length > 0 ? `
                          <div class="flex items-center gap-1.5 flex-wrap">
                            ${avg?.totalAvg ? `<span class="font-mono text-[10px] font-extrabold text-brand">Skor ${avg.totalAvg}</span>` : ''}
                            ${scoreEntries.map((ev) => {
                              const isMe = ev.uid === state.user?.uid;
                              return `<span class="px-1.5 py-0.5 rounded-full ${isMe ? 'bg-brand/15 border-brand/40 text-brand-soft' : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'} border text-[10px] font-bold">Dinilai: ${escapeHtml(ev.entry.evaluatorLabel || 'BPH')}${isMe ? ' (Anda)' : ''}</span>`;
                            }).join('')}
                          </div>
                        ` : ''}
                      </div>
                      <div class="flex items-center gap-1 shrink-0">
                        ${editable || scoreEntries.length > 0 ? `
                          <button type="button" data-action="rec-open-score" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(scheduleStage)}"
                            class="px-2.5 py-1 rounded-lg ${!editable ? 'bg-elevated border-line text-slate-300 hover:text-white' : 'bg-brand/20 hover:bg-brand/30 border-brand/55 text-brand-soft'} border text-[11px] font-extrabold"
                            title="${!editable ? 'Mode baca nilai rubrik' : 'Buka halaman penilaian rubrik'}">${!editable ? 'Lihat Nilai' : (myScoreEntry ? 'Edit Nilai' : 'Nilai')}</button>
                        ` : ''}
                        ${editable ? `<button type="button" data-action="rec-unassign-slot" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(scheduleStage)}" class="px-2 py-1 rounded bg-transparent hover:bg-elevated border border-line/60 text-[10px] font-semibold text-slate-400">Lepas</button>` : ''}
                      </div>
                    </div>
                  `;
                }).join('')}
              </div>
            </div>
          `;
        }).join('')}
      </div>

      <!-- Unassigned Eligible Applicants -->
      ${unassigned.length > 0 ? `
        <div class="bg-surface border border-line rounded-2xl p-4 space-y-3">
          <h3 class="text-sm font-extrabold text-white">Belum Terjadwal (${unassigned.length})</h3>
          <div class="divide-y divide-line/60 text-xs">
            ${unassigned.map((a) => `
              <div class="py-2 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span class="font-bold text-white">${escapeHtml(a.fullName || a.email || '')}</span>
                  <span class="text-slate-400"> &bull; ${escapeHtml(a.nim || '-')} &bull; ${escapeHtml(a.major || '-')}</span>
                </div>
                ${editable && slots.length > 0 ? `
                  <select data-rec-assign-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(scheduleStage)}"
                    class="px-2.5 py-1.5 rounded-lg bg-canvas border border-line text-xs text-white">
                    <option value="">-- Assign ke Slot --</option>
                    ${slots.map((s) => {
                      const filled = eligible.filter((elA) => assigns?.[elA.uid]?.[scheduleStage] === s.id).length;
                      const cap = Number(s.capacity) || 1;
                      const isFull = filled >= cap;
                      return `<option value="${escapeHtml(s.id)}" ${isFull ? 'disabled' : ''}>${escapeHtml(formatScheduleDateId(s.date))} &bull; ${escapeHtml(formatScheduleTimeRange(s.start, s.end))} (${escapeHtml(s.location)}) [${filled}/${cap}${isFull ? ' Penuh' : ''}]</option>`;
                    }).join('')}
                  </select>
                ` : ''}
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}
    </div>
  `;
}

function openSlotModal(slotId = null) {
  const root = document.getElementById('rec-modal-root');
  if (!root) return;
  const existing = slotId ? recruitmentSchedules?.slots?.[slotId] : null;
  const scheduleStages = getActiveScheduleStages();
  const targetStageKey = existing?.stage || scheduleStage;
  const targetStageMeta = scheduleStages.find((st) => st.key === targetStageKey) || scheduleStages[0];
  const targetEvalCount = Number(targetStageMeta?.evaluatorCount) || 1;

  root.innerHTML = `
    <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-3 sm:p-4" data-rec-backdrop="1">
      <div class="bg-surface border border-line-strong rounded-2xl max-w-md w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        <div class="px-6 py-4 border-b border-line flex items-center justify-between gap-3 shrink-0">
          <div class="flex items-center gap-2.5 min-w-0">
            <div class="w-8 h-8 rounded-lg bg-brand/15 border border-brand/40 text-brand flex items-center justify-center shrink-0">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"/>
              </svg>
            </div>
            <div class="min-w-0">
              <h3 class="text-base font-bold text-white truncate">${existing ? 'Edit Slot Jadwal' : 'Buat Slot Jadwal Baru'}</h3>
              <p class="text-[11px] text-slate-400 truncate">Atur jadwal sesi wawancara, tutor, atau tahap seleksi lainnya</p>
            </div>
          </div>
          <button type="button" data-action="rec-close-modal" aria-label="Tutup" class="camvis-modal-close text-slate-400 hover:text-white text-xl leading-none">&times;</button>
        </div>
        <div class="p-6 space-y-4 overflow-y-auto text-xs">
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label for="rec-slot-stage" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Tahap</label>
              <select id="rec-slot-stage" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-white focus:border-brand focus:outline-none">
                ${scheduleStages.map((st) => `<option value="${escapeHtml(st.key)}" ${targetStageKey === st.key ? 'selected' : ''}>${escapeHtml(st.label)}</option>`).join('')}
              </select>
            </div>
            <div>
              <label for="rec-slot-date" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Tanggal</label>
              <input id="rec-slot-date" type="date" value="${escapeHtml(existing?.date || '')}" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-white focus:border-brand focus:outline-none" />
            </div>
          </div>
          <div class="grid grid-cols-2 gap-3.5">
            <div>
              <label for="rec-slot-start" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Mulai</label>
              <input id="rec-slot-start" type="time" value="${escapeHtml(existing?.start || '09:00')}" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-white focus:border-brand focus:outline-none" />
            </div>
            <div>
              <label for="rec-slot-end" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Selesai</label>
              <input id="rec-slot-end" type="time" value="${escapeHtml(existing?.end || '10:00')}" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-white focus:border-brand focus:outline-none" />
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
            <div class="sm:col-span-2">
              <label for="rec-slot-loc" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Lokasi / Ruangan</label>
              <input id="rec-slot-loc" type="text" value="${escapeHtml(existing?.location || '')}" placeholder="Contoh: Ruang B201 / Zoom" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-white focus:border-brand focus:outline-none" />
            </div>
            <div>
              <label for="rec-slot-cap" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Kapasitas</label>
              <input id="rec-slot-cap" type="number" min="1" max="100" value="${Number(existing?.capacity) || 5}" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-white focus:border-brand focus:outline-none" />
            </div>
          </div>
          <div>
            <label for="rec-slot-evals" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Penilai / Pewawancara (target ${targetEvalCount} orang)</label>
            <input id="rec-slot-evals" type="text" value="${escapeHtml(existing?.evaluatorNames || '')}" placeholder="Contoh: Andi, Budi" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-white focus:border-brand focus:outline-none" />
          </div>
        </div>
        <div class="px-6 py-4 border-t border-line bg-canvas/40 flex items-center justify-end gap-2.5 shrink-0">
          <button type="button" data-action="rec-close-modal" class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-slate-200 transition-colors">Batal</button>
          <button type="button" data-action="rec-submit-slot" data-slot-id="${escapeHtml(slotId || '')}" class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">Simpan Slot</button>
        </div>
      </div>
    </div>
  `;
}

// ==================== PHASE 3: ATOMIC MEMBER ACTIVATION ====================
async function activateMembersAtomic(periodId, periodGen, uids) {
  const { resolvePicMajorCode } = await import('./pic.js');
  const genTag = normalizeGenTag(periodGen) || periodGen;
  let successCount = 0;

  for (const uid of uids) {
    const app = state.recruitmentApplicants?.[uid];
    if (!app || app.status !== 'passed') continue;
    try {
      const photoSnap = await get(ref(db, `recruitment/periods/${periodId}/photos/${uid}`));
      const photoDataUrl = photoSnap.val() || '';
      const newPicId = push(ref(db, 'pics')).key;
      const now = serverNow();
      const majorCode = resolvePicMajorCode(app.major || '') || '';
      const cleanName = String(app.fullName || app.email?.split('@')[0] || 'Member').trim().slice(0, 100);
      const cleanEmail = String(app.email || '').trim().toLowerCase();
      const cleanPhone = String(app.phone || '').replace(/\D+/g, '').slice(0, 20);
      const emailKey = encodeEmailIndexKey(cleanEmail);

      const patch = {
        [`pics/${newPicId}`]: {
          name: cleanName,
          major: majorCode,
          active: true,
          linkedUid: uid,
          accountRole: 'Member',
          gens: [genTag],
          createdAt: now,
          updatedAt: now
        },
        [`picProfiles/${newPicId}`]: {
          major: majorCode,
          phone: cleanPhone,
          studentEmail: cleanEmail,
          ...(photoDataUrl ? { photoDataUrl } : {}),
          updatedAt: now
        },
        [`userAccounts/${uid}`]: {
          email: cleanEmail,
          label: cleanName.slice(0, 60),
          role: 'Member',
          gens: [genTag],
          linkedPicId: newPicId,
          status: 'active',
          createdAt: now,
          updatedAt: now
        },
        [`userPermissions/${uid}`]: getMemberDefaultPermissions(),
        [`recruitment/periods/${periodId}/applicants/${uid}/status`]: 'activated'
      };
      if (emailKey) {
        patch[`accountEmailIndex/${emailKey}`] = uid;
      }

      await update(ref(db), patch);
      if (state.recruitmentApplicants?.[uid]) {
        state.recruitmentApplicants[uid].status = 'activated';
      }
      logAccountActivity({
        action: 'recruitment_activate_member',
        category: 'recruitment',
        target: uid,
        detail: `Aktivasi ${cleanName} sebagai Member (${genTag})`
      });
      successCount += 1;
    } catch (err) {
      handleWriteError(err, `Gagal aktivasi ${app.fullName || uid}`);
    }
  }
  if (successCount > 0) {
    renderRecruitmentView();
    showToast(`${successCount} peserta berhasil diaktifkan sebagai Member (${genTag})!`, 'success');
  }
}

export {
  closeRecruitmentModal,
  ensureRecruitmentSubscribed,
  handleRecruitmentAction,
  renderRecruitmentView,
  unsubscribeRecruitmentData
};
