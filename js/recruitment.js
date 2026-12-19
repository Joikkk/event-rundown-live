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
  hasUnsavedFormBuilderChanges,
  renderFormBuilderTab,
  resetFormBuilderDirty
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
  cvBadge,
  cvIcon,
  escapeHtml,
  formatDateLongId,
  formatDotTimeId,
  formatScheduleDateId,
  formatScheduleTimeRange,
  getInitials,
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
let kpiSpecialFilter = '';
let selectionSearch = '';
let selectionDecisionFilter = 'all';
let scoreDirty = false;
let userSelectedPeriodManually = false;
const scheduleDirtyStages = new Set();
const expandedScheduleSlots = new Set();

if (typeof window !== 'undefined') {
  window.addEventListener('camvis:recruitment-rerender', () => {
    if (canAccessRecruitment() && state.view === 'recruitment') {
      renderRecruitmentView();
    }
  });
}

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
  kpiSpecialFilter = '';
  selectionSearch = '';
  selectionDecisionFilter = 'all';
  scoreDirty = false;
  scheduleDirtyStages.clear();
  expandedScheduleSlots.clear();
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
  userSelectedPeriodManually = false;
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
    if (ids.length === 0) return;
    if (userSelectedPeriodManually && state.recruitmentSelectedPeriodId && list[state.recruitmentSelectedPeriodId]) return;
    const nextId = (state.recruitmentActivePeriodId && list[state.recruitmentActivePeriodId])
      ? state.recruitmentActivePeriodId
      : (state.recruitmentSelectedPeriodId && list[state.recruitmentSelectedPeriodId]
          ? state.recruitmentSelectedPeriodId
          : (ids.sort((a, b) => (Number(list[b]?.genNumber) || 0) - (Number(list[a]?.genNumber) || 0))[0] || null));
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
  const dupSet = kpiSpecialFilter === 'dup_nim' ? new Set(findDuplicateNims(raw)) : null;
  const activeVer = Number(state.recruitmentConfig?.formVersion) || 1;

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
      if (dupSet && !dupSet.has(String(a.nim || '').trim())) return false;
      if (kpiSpecialFilter === 'outdated') {
        const appVer = Number(a.progress?.formVersion) || 0;
        if (appVer === activeVer) return false;
      }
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
  const activePeriods = periods.filter((p) => p.id === state.recruitmentActivePeriodId);
  const archivedPeriods = periods.filter((p) => p.id !== state.recruitmentActivePeriodId);
  const selectedId = state.recruitmentSelectedPeriodId;
  const activeId = state.recruitmentActivePeriodId;
  const selectedMeta = selectedId ? state.recruitmentPeriodList?.[selectedId] : null;
  const isArchived = Boolean(selectedId && selectedId !== activeId);
  const canWrite = canManageRecruitment();
  const master = isMasterUser();
  const isOpen = Boolean(state.recruitmentConfig?.isOpen);
  const applicantCount = Object.values(state.recruitmentApplicants || {}).filter((a) => a && a.status !== 'deleted').length;

  el.innerHTML = `
    <div class="space-y-5 pb-12">
      <!-- Header + Folder Selector -->
      <div class="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div class="min-w-0">
          <div class="flex items-center gap-2 flex-wrap mb-1.5">
            ${cvBadge('Open Recruitment', 'info')}
            ${selectedId ? (isArchived
              ? cvBadge('Arsip', 'neutral', 'archive')
              : (isOpen ? cvBadge('Pendaftaran Dibuka', 'success') : cvBadge('Pendaftaran Ditutup', 'neutral'))) : ''}
          </div>
          <h1 class="font-display text-2xl sm:text-3xl font-extrabold tracking-tight" style="color:var(--cv-ink);">Open Recruitment</h1>
          <p class="text-sm mt-1" style="color:var(--cv-ink-2);">Kelola folder Open Recruitment per Gen, pantau progres pendaftar, seleksi multi-penilai, jadwal, dan form pendaftaran.</p>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          ${periods.length > 0 ? `
            <select id="rec-period-select" aria-label="Pilih Folder Open Recruitment" class="cv-select text-xs sm:text-sm font-bold min-w-[180px]" style="width:auto;">
              ${activePeriods.length > 0 ? `
                <optgroup label="Aktif">
                  ${activePeriods.map((p) => `<option value="${escapeHtml(p.id)}" ${p.id === selectedId ? 'selected' : ''}>${escapeHtml(p.name)} (Aktif)</option>`).join('')}
                </optgroup>
              ` : ''}
              ${archivedPeriods.length > 0 ? `
                <optgroup label="Arsip">
                  ${archivedPeriods.map((p) => `<option value="${escapeHtml(p.id)}" ${p.id === selectedId ? 'selected' : ''}>${escapeHtml(p.name)} (Arsip)</option>`).join('')}
                </optgroup>
              ` : ''}
            </select>
          ` : ''}

          ${selectedId ? `
            <button type="button" data-action="rec-export-excel" ${exportRunning ? 'disabled' : ''}
              class="cv-btn cv-btn-secondary cv-btn-sm">
              ${cvIcon('download', 14)}
              <span>${exportRunning ? escapeHtml(exportProgressText || 'Menyiapkan Excel...') : 'Download Rekap'}</span>
            </button>
          ` : ''}

          ${canWrite ? `
            <button type="button" data-action="rec-open-new-period"
              class="cv-btn cv-btn-gold cv-btn-sm">
              ${cvIcon('plus', 14)}
              <span>Buat Oprec Baru</span>
            </button>
          ` : ''}

          ${master && selectedId ? `
            <button type="button" data-action="rec-open-delete-period"
              class="cv-btn cv-btn-danger-outline cv-btn-sm" title="Hapus Folder Oprec (Khusus Master)">
              ${cvIcon('trash', 14)}
              <span>Hapus Folder</span>
            </button>
          ` : ''}
        </div>
      </div>

      ${!selectedId || !selectedMeta ? `
        <div class="cv-card p-10 text-center space-y-3">
          <div class="font-display text-lg font-extrabold" style="color:var(--cv-ink);">Belum ada folder Open Recruitment</div>
          <p class="text-sm max-w-md mx-auto" style="color:var(--cv-ink-2);">Buat folder Oprec pertama (mis. Oprec Gen 15) untuk mulai menyiapkan formulir pendaftaran dan membuka pendaftaran mahasiswa.</p>
          ${canWrite ? `
            <button type="button" data-action="rec-open-new-period" class="cv-btn cv-btn-gold cv-btn-sm">
              ${cvIcon('plus', 14)}
              <span>Buat Folder Oprec Pertama</span>
            </button>
          ` : ''}
        </div>
      ` : `
        ${isArchived ? `
          <div class="cv-card px-4 py-3 flex items-center gap-3" style="border-left:4px solid var(--cv-ink-2);background:var(--cv-subtle);">
            <span class="shrink-0" style="color:var(--cv-ink-2);">${cvIcon('lock', 16)}</span>
            <div class="text-xs sm:text-sm" style="color:var(--cv-ink-2);">
              <strong style="color:var(--cv-ink);">Folder Arsip (Read-only):</strong> Data pendaftar, nilai seleksi, jadwal, pengumuman, dan pengaturan form terkunci permanen. Anda masih dapat mengunduh rekap Excel atau melihat riwayat detail pendaftar.
            </div>
          </div>
        ` : ''}

        <!-- Tabs Underline Emas -->
        <div class="cv-rec-tabs" role="tablist" aria-label="Navigasi Open Recruitment">
          <button type="button" role="tab" aria-selected="${state.recruitmentTab === 'applicants'}" data-action="rec-tab" data-tab="applicants"
            class="cv-rec-tab ${state.recruitmentTab === 'applicants' ? 'is-active' : ''}">
            <span>Pendaftar</span>
            <span class="cv-badge cv-badge-neutral text-[10px]">${applicantCount}</span>
          </button>
          <button type="button" role="tab" aria-selected="${state.recruitmentTab === 'selection'}" data-action="rec-tab" data-tab="selection"
            class="cv-rec-tab ${state.recruitmentTab === 'selection' ? 'is-active' : ''}">
            <span>Seleksi</span>
          </button>
          <button type="button" role="tab" aria-selected="${state.recruitmentTab === 'schedule'}" data-action="rec-tab" data-tab="schedule"
            class="cv-rec-tab ${state.recruitmentTab === 'schedule' ? 'is-active' : ''}">
            <span>Jadwal</span>
          </button>
          <button type="button" role="tab" aria-selected="${state.recruitmentTab === 'settings'}" data-action="rec-tab" data-tab="settings"
            class="cv-rec-tab ${state.recruitmentTab === 'settings' ? 'is-active' : ''}">
            <span>Form &amp; Pengaturan</span>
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
                  hasApplicants: applicantCount > 0,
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

function renderApplicantsListBodyHtml({
  pageItems,
  allNonDeleted,
  filtered,
  activeSections,
  selectedSet,
  dupSet,
  statusToneMap,
  canWrite,
  isArchived,
  showingFrom,
  showingTo,
  totalPages
}) {
  const allPageChecked = pageItems.length > 0 && pageItems.every((a) => selectedSet.has(a.uid));
  return `
    ${pageItems.length === 0 ? `
      <div class="p-10 text-center space-y-3">
        <div class="text-sm font-semibold" style="color:var(--cv-ink-2);">${allNonDeleted.length === 0 ? 'Belum ada pendaftar di periode ini.' : 'Tidak ada pendaftar yang sesuai filter.'}</div>
        ${allNonDeleted.length === 0
          ? `<button type="button" data-action="rec-copy-link" class="cv-btn cv-btn-gold cv-btn-sm">${cvIcon('copy', 14)}<span>Salin Link Pendaftaran</span></button>`
          : `<button type="button" data-action="rec-reset-filters" class="cv-btn cv-btn-secondary cv-btn-sm">Reset Filter</button>`
        }
      </div>
    ` : `
      <div class="cv-table-desktop">
        <div class="camvis-table-scroll">
          <table class="w-full text-left border-collapse text-xs min-w-[780px]">
            <thead>
              <tr style="border-bottom:1px solid var(--cv-border);background:var(--cv-subtle);color:var(--cv-ink-2);" class="text-[11px] uppercase tracking-wider">
                <th class="p-3 w-10"><input id="rec-check-all" type="checkbox" ${allPageChecked ? 'checked' : ''} aria-label="Pilih semua di halaman ini" class="w-4 h-4 accent-[#F2C94C]" /></th>
                <th class="p-3 font-extrabold">Pendaftar</th>
                <th class="p-3 font-extrabold">NIM / Prodi</th>
                <th class="p-3 font-extrabold">Progres</th>
                <th class="p-3 font-extrabold">Terakhir Aktif</th>
                <th class="p-3 font-extrabold">Status</th>
                <th class="p-3 font-extrabold">Follow-up</th>
                <th class="p-3 font-extrabold text-right">Aksi</th>
              </tr>
            </thead>
            <tbody>
              ${pageItems.map((a) => {
                const prog = getApplicantProgressStats(a, activeSections);
                const st = statusToneMap[a.status || 'draft'] || statusToneMap.draft;
                const fu = a.followUp || {};
                const fuDone = fu.status === 'done';
                const hasNewProg = fuDone && typeof fu.progressAtFollowUp === 'number' && prog.done > fu.progressAtFollowUp;
                const isDupNim = Boolean(a.nim && dupSet.has(String(a.nim).trim()));
                return `
                  <tr style="border-bottom:1px solid var(--cv-border);" class="hover:bg-[var(--cv-subtle)] transition-colors">
                    <td class="p-3">
                      <input type="checkbox" data-rec-check-uid="${escapeHtml(a.uid)}" ${selectedSet.has(a.uid) ? 'checked' : ''} aria-label="Pilih ${escapeHtml(a.fullName || 'Pendaftar')}" class="w-4 h-4 accent-[#F2C94C]" />
                    </td>
                    <td class="p-3">
                      <div class="font-bold" style="color:var(--cv-ink);">${escapeHtml(a.fullName || '(Belum isi nama)')}</div>
                      <div class="text-[11px]" style="color:var(--cv-ink-2);">${escapeHtml(a.email || '')}</div>
                    </td>
                    <td class="p-3">
                      <div class="font-mono font-semibold flex items-center gap-1.5" style="color:var(--cv-ink);">
                        <span>${escapeHtml(a.nim || '-')}</span>
                        ${isDupNim ? cvBadge('Ganda', 'warning') : ''}
                      </div>
                      <div class="text-[11px]" style="color:var(--cv-ink-2);">${escapeHtml(a.major || '-')}</div>
                    </td>
                    <td class="p-3">
                      <div class="font-mono font-bold ${prog.isComplete ? 'text-emerald-500' : (prog.isZero ? 'text-red-500' : 'text-amber-500')}">${prog.done}/${prog.total}</div>
                      <div class="flex items-center gap-1 mt-1">
                        ${activeSections.map((sec) => {
                          const ok = a.progress?.completed?.[sec.id] === true;
                          return `<span title="${escapeHtml(sec.title)}: ${ok ? 'Lengkap' : 'Belum'}" class="w-4 h-4 rounded-full inline-flex items-center justify-center text-[9px] font-bold" style="${ok ? 'background:rgba(16,185,129,0.18);color:var(--cv-success-fg);border:1px solid rgba(16,185,129,0.45);' : 'background:var(--cv-subtle);color:var(--cv-ink-2);border:1px solid var(--cv-border);'}">${ok ? '&#10003;' : '&bull;'}</span>`;
                        }).join('')}
                      </div>
                    </td>
                    <td class="p-3 whitespace-nowrap" style="color:var(--cv-ink-2);">${escapeHtml(formatShortDate(a.lastActiveAt || a.createdAt))}</td>
                    <td class="p-3">${cvBadge(st.label, st.tone)}</td>
                    <td class="p-3">
                      ${fuDone ? `
                        <div class="space-y-1">
                          <div class="flex items-center gap-1.5 flex-wrap">
                            ${cvBadge(`Sudah (${Number(fu.count) || 1}x)`, 'success')}
                            ${canWrite && !isArchived ? `
                              <button type="button" data-action="rec-mark-followup" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-secondary cv-btn-xs" title="Catat follow-up lagi">+1</button>
                              <button type="button" data-action="rec-undo-followup" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-ghost cv-btn-xs">Batalkan</button>
                            ` : ''}
                          </div>
                          <div class="text-[10px]" style="color:var(--cv-ink-2);">${escapeHtml(fu.lastBy || '')} &bull; ${escapeHtml(formatShortDate(fu.lastAt))}</div>
                          ${hasNewProg ? cvBadge('Progres baru', 'gold') : ''}
                        </div>
                      ` : `
                        <div class="flex items-center gap-2 flex-wrap">
                          <span style="color:var(--cv-ink-2);">Belum</span>
                          ${canWrite && !isArchived ? `
                            <button type="button" data-action="rec-mark-followup" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-secondary cv-btn-xs">Tandai Sudah</button>
                          ` : ''}
                        </div>
                      `}
                    </td>
                    <td class="p-3 text-right whitespace-nowrap">
                      <div class="inline-flex items-center gap-1.5">
                        <button type="button" data-action="rec-open-detail" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-primary cv-btn-xs">Detail</button>
                        ${canWrite && a.phone ? `
                          <button type="button" data-action="rec-followup-wa" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-secondary cv-btn-xs">WA</button>
                        ` : ''}
                        ${canWrite && a.email ? `
                          <button type="button" data-action="rec-followup-email" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-secondary cv-btn-xs">Email</button>
                        ` : ''}
                        ${canWrite && !isArchived && (a.status || 'draft') === 'draft' ? `
                          <button type="button" data-action="rec-delete-applicant" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-danger-outline cv-btn-xs" title="Hapus pendaftar draft">Hapus</button>
                        ` : ''}
                      </div>
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="cv-cards-mobile p-3 space-y-2.5">
        ${pageItems.map((a) => {
          const prog = getApplicantProgressStats(a, activeSections);
          const st = statusToneMap[a.status || 'draft'] || statusToneMap.draft;
          const fu = a.followUp || {};
          const fuDone = fu.status === 'done';
          const hasNewProg = fuDone && typeof fu.progressAtFollowUp === 'number' && prog.done > fu.progressAtFollowUp;
          const isDupNim = Boolean(a.nim && dupSet.has(String(a.nim).trim()));
          return `
            <div class="cv-card p-3.5 space-y-2.5" style="background:var(--cv-subtle);">
              <div class="flex items-start justify-between gap-2">
                <label class="flex items-start gap-2.5 min-w-0 cursor-pointer">
                  <input type="checkbox" data-rec-check-uid="${escapeHtml(a.uid)}" ${selectedSet.has(a.uid) ? 'checked' : ''} class="mt-1 w-4 h-4 accent-[#F2C94C] shrink-0" />
                  <div class="min-w-0">
                    <div class="font-bold text-sm truncate" style="color:var(--cv-ink);">${escapeHtml(a.fullName || '(Belum isi nama)')}</div>
                    <div class="text-xs truncate" style="color:var(--cv-ink-2);">${escapeHtml(a.nim || '-')} &bull; ${escapeHtml(a.major || '-')}</div>
                    <div class="text-xs truncate" style="color:var(--cv-ink-2);">${escapeHtml(a.email || '')}</div>
                  </div>
                </label>
                <div class="flex flex-col items-end gap-1 shrink-0">
                  ${cvBadge(st.label, st.tone)}
                  ${isDupNim ? cvBadge('NIM Ganda', 'warning') : ''}
                </div>
              </div>

              <div class="flex items-center justify-between gap-2 text-xs pt-1" style="border-top:1px solid var(--cv-border);">
                <div class="flex items-center gap-2">
                  <span class="font-mono font-bold ${prog.isComplete ? 'text-emerald-500' : (prog.isZero ? 'text-red-500' : 'text-amber-500')}">${prog.done}/${prog.total}</span>
                  <div class="flex items-center gap-1">
                    ${activeSections.map((sec) => {
                      const ok = a.progress?.completed?.[sec.id] === true;
                      return `<span class="w-4 h-4 rounded-full inline-flex items-center justify-center text-[9px] font-bold" style="${ok ? 'background:rgba(16,185,129,0.18);color:var(--cv-success-fg);border:1px solid rgba(16,185,129,0.45);' : 'background:var(--cv-surface);color:var(--cv-ink-2);border:1px solid var(--cv-border);'}">${ok ? '&#10003;' : '&bull;'}</span>`;
                    }).join('')}
                  </div>
                </div>
                <span class="text-xs" style="color:var(--cv-ink-2);">${escapeHtml(formatShortDate(a.lastActiveAt || a.createdAt))}</span>
              </div>

              <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div class="flex items-center gap-1.5 flex-wrap">
                  ${fuDone ? cvBadge(`Follow-up ${Number(fu.count) || 1}x`, 'success') : `<span style="color:var(--cv-ink-2);">Belum follow-up</span>`}
                  ${hasNewProg ? cvBadge('Progres baru', 'gold') : ''}
                </div>
                ${canWrite && !isArchived ? `
                  <div class="flex items-center gap-1">
                    <button type="button" data-action="rec-mark-followup" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-secondary cv-btn-xs">${fuDone ? '+1' : 'Tandai Sudah'}</button>
                    ${fuDone ? `<button type="button" data-action="rec-undo-followup" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-ghost cv-btn-xs">Batalkan</button>` : ''}
                  </div>
                ` : ''}
              </div>

              <div class="grid grid-cols-2 sm:flex sm:flex-wrap gap-1.5 pt-1">
                <button type="button" data-action="rec-open-detail" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-primary cv-btn-xs">Detail</button>
                ${canWrite && a.phone ? `<button type="button" data-action="rec-followup-wa" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-secondary cv-btn-xs">WhatsApp</button>` : ''}
                ${canWrite && a.email ? `<button type="button" data-action="rec-followup-email" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-secondary cv-btn-xs">Email</button>` : ''}
                ${canWrite && !isArchived && (a.status || 'draft') === 'draft' ? `<button type="button" data-action="rec-delete-applicant" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-danger-outline cv-btn-xs">Hapus Draft</button>` : ''}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `}

    ${filtered.length > 0 ? `
      <div class="px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs" style="border-top:1px solid var(--cv-border);color:var(--cv-ink-2);">
        <span>Menampilkan <strong style="color:var(--cv-ink);">${showingFrom}–${showingTo}</strong> dari ${filtered.length} &bull; Hal <strong style="color:var(--cv-ink);">${state.recruitmentPage}</strong>/${totalPages}</span>
        ${totalPages > 1 ? `
          <div class="flex items-center gap-2">
            <button type="button" data-action="rec-page" data-page="${state.recruitmentPage - 1}" ${state.recruitmentPage <= 1 ? 'disabled' : ''}
              class="cv-btn cv-btn-secondary cv-btn-xs">&larr; Prev</button>
            <button type="button" data-action="rec-page" data-page="${state.recruitmentPage + 1}" ${state.recruitmentPage >= totalPages ? 'disabled' : ''}
              class="cv-btn cv-btn-secondary cv-btn-xs">Next &rarr;</button>
          </div>
        ` : ''}
      </div>
    ` : ''}
  `;
}

let recSearchTimer = null;
let recSelSearchTimer = null;

function bindApplicantRowCheckboxes() {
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
}

function refreshApplicantsListOnly() {
  const bodyEl = document.getElementById('rec-applicants-body');
  if (!bodyEl) return;
  const periodId = state.recruitmentSelectedPeriodId;
  const isArchived = Boolean(periodId && periodId !== state.recruitmentActivePeriodId);
  const canWrite = canManageRecruitment();
  const activeSections = getSortedSections(state.recruitmentSections, false);
  const allNonDeleted = Object.entries(state.recruitmentApplicants || {})
    .filter(([, a]) => a && typeof a === 'object' && a.status !== 'deleted')
    .map(([uid, a]) => ({ uid, ...a }));
  const dupSet = new Set(findDuplicateNims(allNonDeleted));
  const filtered = getFilteredApplicants(activeSections);
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  if (state.recruitmentPage > totalPages) state.recruitmentPage = totalPages;
  if (state.recruitmentPage < 1) state.recruitmentPage = 1;
  const startIdx = (state.recruitmentPage - 1) * PAGE_SIZE;
  const pageItems = filtered.slice(startIdx, startIdx + PAGE_SIZE);
  const showingFrom = filtered.length === 0 ? 0 : startIdx + 1;
  const showingTo = Math.min(startIdx + PAGE_SIZE, filtered.length);
  const selectedSet = new Set(state.recruitmentSelectedUids || []);
  const statusToneMap = {
    draft: { label: 'Draft', tone: 'neutral' },
    in_selection: { label: 'Seleksi', tone: 'info' },
    eliminated: { label: 'Gugur', tone: 'danger' },
    passed: { label: 'Lolos', tone: 'success' },
    activated: { label: 'Member', tone: 'gold' }
  };

  bodyEl.innerHTML = renderApplicantsListBodyHtml({
    pageItems,
    allNonDeleted,
    filtered,
    activeSections,
    selectedSet,
    dupSet,
    statusToneMap,
    canWrite,
    isArchived,
    showingFrom,
    showingTo,
    totalPages
  });

  const countEl = document.getElementById('rec-applicants-count');
  if (countEl) {
    countEl.innerHTML = `Menampilkan <strong style="color:var(--cv-ink);">${showingFrom}–${showingTo}</strong> dari <strong style="color:var(--cv-ink);">${filtered.length}</strong> pendaftar`;
  }
  bindApplicantRowCheckboxes();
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
  const dupSet = new Set(duplicateNims);
  const countDupApplicants = allNonDeleted.filter((a) => a.nim && dupSet.has(String(a.nim).trim())).length;

  const filtered = getFilteredApplicants(activeSections);
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  if (state.recruitmentPage > totalPages) state.recruitmentPage = totalPages;
  if (state.recruitmentPage < 1) state.recruitmentPage = 1;
  const startIdx = (state.recruitmentPage - 1) * PAGE_SIZE;
  const pageItems = filtered.slice(startIdx, startIdx + PAGE_SIZE);
  const showingFrom = filtered.length === 0 ? 0 : startIdx + 1;
  const showingTo = Math.min(startIdx + PAGE_SIZE, filtered.length);
  const selectedSet = new Set(state.recruitmentSelectedUids || []);

  const majorCodes = Array.from(new Set([
    ...DEFAULT_MAJOR_OPTIONS.map((o) => o.split(' - ')[0]),
    ...allNonDeleted.map((a) => a.major).filter(Boolean)
  ]));

  const statusToneMap = {
    draft: { label: 'Draft', tone: 'neutral' },
    in_selection: { label: 'Seleksi', tone: 'info' },
    eliminated: { label: 'Gugur', tone: 'danger' },
    passed: { label: 'Lolos', tone: 'success' },
    activated: { label: 'Member', tone: 'gold' }
  };

  const activeFilterCount = [
    state.recruitmentFilterProgress !== 'all',
    state.recruitmentFilterFollowUp !== 'all',
    state.recruitmentFilterMajor !== 'all',
    state.recruitmentFilterStatus !== 'all',
    Boolean(kpiSpecialFilter)
  ].filter(Boolean).length;

  const isQuickAll = state.recruitmentFilterProgress === 'all' && state.recruitmentFilterFollowUp === 'all' && !kpiSpecialFilter;
  const quickChips = [
    { key: 'all', label: 'Semua', count: allNonDeleted.length, active: isQuickAll },
    { key: 'zero', label: 'Belum Isi', count: countZero, active: state.recruitmentFilterProgress === 'zero' && !kpiSpecialFilter },
    { key: 'complete', label: 'Lengkap', count: countComplete, active: state.recruitmentFilterProgress === 'complete' && !kpiSpecialFilter },
    { key: 'fu-none', label: 'Belum Follow-up', count: allNonDeleted.length - countFollowed, active: state.recruitmentFilterFollowUp === 'none' && !kpiSpecialFilter },
    { key: 'dup_nim', label: 'NIM Ganda', count: countDupApplicants, active: kpiSpecialFilter === 'dup_nim' },
    { key: 'outdated', label: 'Versi Lama', count: countOutdated, active: kpiSpecialFilter === 'outdated' }
  ];

  return `
    <div class="space-y-4">
      <!-- 4 Static KPI Summary Cards -->
      <div class="cv-kpi-grid">
        ${renderKpiCard('Total Pendaftar', allNonDeleted.length, '', { subtext: `${countFollowed} sudah follow-up` })}
        ${renderKpiCard('Lengkap', countComplete, 'text-emerald-500', { subtext: 'Siap masuk seleksi' })}
        ${renderKpiCard('Sebagian Terisi', countPartial, 'text-amber-500', { subtext: 'Sedang dilengkapi' })}
        ${renderKpiCard(`Belum Isi (0/${activeSections.length})`, countZero, 'text-red-500', { subtext: 'Perlu pengingat' })}
      </div>

      <!-- Distinct Quick-Filter Chip Bar -->
      <div class="flex items-center gap-2 flex-wrap" role="group" aria-label="Filter cepat pendaftar">
        <span class="text-xs font-bold uppercase tracking-wider shrink-0" style="color:var(--cv-ink-3);">Filter Cepat:</span>
        ${quickChips.map((chip) => `
          <button type="button" data-action="rec-kpi-filter" data-kpi="${escapeHtml(chip.key)}" aria-pressed="${chip.active ? 'true' : 'false'}"
            class="cv-filter-chip ${chip.active ? 'is-active' : ''}">
            <span>${escapeHtml(chip.label)}</span>
            <span class="font-mono text-[11px] opacity-80">(${chip.count})</span>
          </button>
        `).join('')}
      </div>

      ${duplicateNims.length > 0 ? `
        <div class="cv-card px-4 py-3 flex items-center justify-between gap-3 flex-wrap text-xs" style="background:var(--cv-warning-bg);border-color:rgba(138,97,0,0.35);">
          <div><strong>Peringatan NIM Ganda:</strong> Terdeteksi NIM sama pada lebih dari 1 pendaftar (${duplicateNims.map(escapeHtml).join(', ')}).</div>
          <button type="button" data-action="rec-kpi-filter" data-kpi="dup_nim" class="cv-btn cv-btn-secondary cv-btn-xs">
            ${kpiSpecialFilter === 'dup_nim' ? 'Tampilkan Semua' : 'Lihat NIM Ganda'}
          </button>
        </div>
      ` : ''}

      ${countOutdated > 0 && canWrite && !isArchived ? `
        <div class="cv-card px-4 py-3 flex items-center justify-between gap-3 flex-wrap text-xs" style="background:var(--cv-info-bg);border-color:rgba(1,50,102,0.3);">
          <div>Struktur form berubah (<strong>v${cfgVersion}</strong>). <strong>${countOutdated}</strong> pendaftar perlu dihitung ulang progresnya.</div>
          <button type="button" data-action="rec-recalc-progress" ${recalcRunning ? 'disabled' : ''} class="cv-btn cv-btn-gold cv-btn-xs">
            ${cvIcon('rotateCw', 13)}
            <span>${recalcRunning ? 'Menghitung...' : 'Hitung Ulang Progres'}</span>
          </button>
        </div>
      ` : ''}

      <!-- Search & Filter Bar -->
      <div class="cv-card p-4 space-y-3">
        <div class="flex items-center gap-2 md:hidden">
          <input id="rec-search-mobile" type="search" value="${escapeHtml(state.recruitmentSearch || '')}"
            placeholder="Cari nama, NIM, email..." class="cv-input flex-1 min-w-0 text-xs" />
          <button type="button" data-action="rec-toggle-mobile-filter"
            class="cv-btn ${recMobileFilterOpen || activeFilterCount > 0 ? 'cv-btn-primary' : 'cv-btn-secondary'} cv-btn-sm shrink-0">
            ${cvIcon('sliders', 14)}
            <span>Filter${activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}</span>
          </button>
        </div>

        <div class="${recMobileFilterOpen ? 'grid' : 'hidden'} md:grid grid-cols-2 lg:grid-cols-6 gap-2.5">
          <input id="rec-search" type="search" value="${escapeHtml(state.recruitmentSearch || '')}"
            placeholder="Cari nama, NIM, email..."
            class="hidden md:block col-span-2 cv-input text-xs sm:text-sm" />

          <select id="rec-filter-progress" aria-label="Filter Progres" class="cv-select text-xs">
            <option value="all" ${state.recruitmentFilterProgress === 'all' ? 'selected' : ''}>Progres: Semua</option>
            <option value="incomplete" ${state.recruitmentFilterProgress === 'incomplete' ? 'selected' : ''}>Belum lengkap</option>
            <option value="zero" ${state.recruitmentFilterProgress === 'zero' ? 'selected' : ''}>0/${activeSections.length} (Kosong)</option>
            <option value="complete" ${state.recruitmentFilterProgress === 'complete' ? 'selected' : ''}>Lengkap (${activeSections.length}/${activeSections.length})</option>
          </select>

          <select id="rec-filter-followup" aria-label="Filter Follow-up" class="cv-select text-xs">
            <option value="all" ${state.recruitmentFilterFollowUp === 'all' ? 'selected' : ''}>Follow-up: Semua</option>
            <option value="none" ${state.recruitmentFilterFollowUp === 'none' ? 'selected' : ''}>Belum di-follow-up</option>
            <option value="done" ${state.recruitmentFilterFollowUp === 'done' ? 'selected' : ''}>Sudah di-follow-up</option>
          </select>

          <select id="rec-filter-major" aria-label="Filter Prodi" class="cv-select text-xs">
            <option value="all">Prodi: Semua</option>
            ${majorCodes.map((m) => `<option value="${escapeHtml(m)}" ${state.recruitmentFilterMajor === m ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}
          </select>

          <select id="rec-filter-status" aria-label="Filter Status" class="cv-select text-xs">
            <option value="all">Status: Semua</option>
            <option value="draft" ${state.recruitmentFilterStatus === 'draft' ? 'selected' : ''}>Draft</option>
            <option value="in_selection" ${state.recruitmentFilterStatus === 'in_selection' ? 'selected' : ''}>Seleksi</option>
            <option value="eliminated" ${state.recruitmentFilterStatus === 'eliminated' ? 'selected' : ''}>Gugur</option>
            <option value="passed" ${state.recruitmentFilterStatus === 'passed' ? 'selected' : ''}>Lolos</option>
            <option value="activated" ${state.recruitmentFilterStatus === 'activated' ? 'selected' : ''}>Member</option>
          </select>
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 pt-2 text-xs" style="border-top:1px solid var(--cv-border);">
          <div class="flex flex-wrap items-center gap-2" style="color:var(--cv-ink-2);">
            <span id="rec-applicants-count">Menampilkan <strong style="color:var(--cv-ink);">${showingFrom}–${showingTo}</strong> dari <strong style="color:var(--cv-ink);">${filtered.length}</strong> pendaftar</span>
            ${kpiSpecialFilter === 'dup_nim' ? cvBadge('Filter: NIM Ganda', 'warning') : ''}
            ${kpiSpecialFilter === 'outdated' ? cvBadge('Filter: Versi Lama', 'info') : ''}
            ${(activeFilterCount > 0 || state.recruitmentSearch) ? `
              <button type="button" data-action="rec-reset-filters" class="cv-btn cv-btn-ghost cv-btn-xs">Reset filter</button>
            ` : ''}
          </div>
          <div class="flex flex-wrap items-center gap-2">
            ${filtered.length > 0 && canWrite ? `
              <button type="button" data-action="rec-bulk-email" class="cv-btn cv-btn-secondary cv-btn-xs">
                ${cvIcon('mail', 13)}
                <span>Email BCC (${selectedSet.size > 0 ? `${selectedSet.size} dipilih` : 'hasil filter'})</span>
              </button>
            ` : ''}
          </div>
        </div>
      </div>

      ${selectedSet.size > 0 ? `
        <!-- Sticky Navy Bulk Bar -->
        <div class="cv-bulk-bar">
          <div class="flex flex-wrap items-center gap-2.5 text-xs sm:text-sm font-bold text-white">
            <span class="cv-badge cv-badge-gold">${selectedSet.size} dipilih</span>
            <button type="button" data-action="rec-clear-selection"
              class="text-xs font-semibold underline opacity-85 hover:opacity-100 text-white">Batalkan pilihan</button>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            ${canWrite ? `
              <button type="button" data-action="rec-bulk-email" class="cv-btn cv-btn-secondary cv-btn-xs">
                ${cvIcon('mail', 13)}
                <span>Email BCC (${selectedSet.size})</span>
              </button>
            ` : ''}
            ${canWrite && !isArchived ? `
              <button type="button" data-action="rec-start-selection-selected" class="cv-btn cv-btn-gold cv-btn-xs">
                ${cvIcon('arrowRight', 13)}
                <span>Mulai Seleksi (${selectedSet.size})</span>
              </button>
              <button type="button" data-action="rec-bulk-delete" class="cv-btn cv-btn-danger cv-btn-xs">
                ${cvIcon('trash', 13)}
                <span>Hapus Draft (${selectedSet.size})</span>
              </button>
            ` : ''}
          </div>
        </div>
      ` : ''}

      <!-- Desktop Table + Mobile Cards -->
      <div id="rec-applicants-body" class="cv-card overflow-hidden">
        ${renderApplicantsListBodyHtml({
          pageItems,
          allNonDeleted,
          filtered,
          activeSections,
          selectedSet,
          dupSet,
          statusToneMap,
          canWrite,
          isArchived,
          showingFrom,
          showingTo,
          totalPages
        })}
      </div>
    </div>
  `;
}

function renderKpiCard(label, val, colorCls = '', opts = {}) {
  const { actionKey = '', active = false, subtext = '' } = opts || {};
  const isClickable = Boolean(actionKey);
  const tag = isClickable ? 'button' : 'div';
  const attrs = isClickable
    ? `type="button" data-action="rec-kpi-filter" data-kpi="${escapeHtml(actionKey)}" aria-pressed="${Boolean(active)}" class="cv-kpi-card is-clickable ${active ? 'is-active' : ''} text-left w-full"`
    : 'class="cv-kpi-card"';
  return `
    <${tag} ${attrs}>
      <div class="text-xs font-bold uppercase tracking-wider" style="color:var(--cv-ink-2);">${escapeHtml(label)}</div>
      <div class="text-2xl font-extrabold font-mono mt-1 ${colorCls}" style="${colorCls ? '' : 'color:var(--cv-ink);'}">${val}</div>
      ${subtext ? `<div class="text-xs mt-1 font-semibold" style="color:var(--cv-ink-3);">${escapeHtml(subtext)}</div>` : ''}
    </${tag}>
  `;
}

function bindSelectionRowControls() {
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
}

function bindRecruitmentControls() {
  document.getElementById('rec-period-select')?.addEventListener('change', (e) => {
    const nextPeriod = e.target.value || null;
    const prevPeriod = state.recruitmentSelectedPeriodId || '';
    const applySwitch = () => {
      resetFormBuilderDirty();
      userSelectedPeriodManually = true;
      state.recruitmentSelectedPeriodId = nextPeriod;
      state.recruitmentPage = 1;
      state.recruitmentSelectedUids = [];
      kpiSpecialFilter = '';
      selectionSearch = '';
      selectionDecisionFilter = 'all';
      expandedScheduleSlots.clear();
      subscribeSelectedPeriod(state.recruitmentSelectedPeriodId);
    };
    if (state.recruitmentTab === 'settings' && hasUnsavedFormBuilderChanges()) {
      e.target.value = prevPeriod;
      openConfirm({
        title: 'Ganti Periode Tanpa Menyimpan?',
        message: 'Masih ada perubahan Pengaturan atau Template di tab Form & Pengaturan yang belum disimpan.',
        okText: 'Buang & Ganti Periode',
        danger: true,
        onConfirm: applySwitch
      });
      return;
    }
    applySwitch();
  });

  ['rec-search', 'rec-search-mobile'].forEach((sid) => {
    document.getElementById(sid)?.addEventListener('input', (e) => {
      state.recruitmentSearch = e.target.value;
      state.recruitmentPage = 1;
      const otherId = sid === 'rec-search' ? 'rec-search-mobile' : 'rec-search';
      const otherEl = document.getElementById(otherId);
      if (otherEl && otherEl.value !== e.target.value) otherEl.value = e.target.value;
      clearTimeout(recSearchTimer);
      recSearchTimer = setTimeout(refreshApplicantsListOnly, 120);
    });
  });

  document.getElementById('rec-sel-search')?.addEventListener('input', (e) => {
    selectionSearch = e.target.value;
    clearTimeout(recSelSearchTimer);
    recSelSearchTimer = setTimeout(refreshSelectionListOnly, 120);
  });

  document.getElementById('rec-sel-filter-dec')?.addEventListener('change', (e) => {
    selectionDecisionFilter = e.target.value || 'all';
    renderRecruitmentView();
  });

  ['rec-filter-progress', 'rec-filter-followup', 'rec-filter-major', 'rec-filter-status'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', (e) => {
      if (id === 'rec-filter-progress') state.recruitmentFilterProgress = e.target.value;
      if (id === 'rec-filter-followup') state.recruitmentFilterFollowUp = e.target.value;
      if (id === 'rec-filter-major') state.recruitmentFilterMajor = e.target.value;
      if (id === 'rec-filter-status') state.recruitmentFilterStatus = e.target.value;
      kpiSpecialFilter = '';
      state.recruitmentPage = 1;
      renderRecruitmentView();
    });
  });

  bindApplicantRowCheckboxes();
  bindSelectionRowControls();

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
        if (state.recruitmentConfig?.publishedSchedules?.[stage]?.published) scheduleDirtyStages.add(stage);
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
    <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-3 sm:p-4" data-rec-backdrop="1" role="dialog" aria-modal="true" aria-labelledby="rec-create-period-title">
      <div class="cv-modal-card cv-rise max-w-md w-full max-h-[90vh] flex flex-col overflow-hidden">
        <div class="cv-modal-head">
          <div class="flex items-center gap-2.5 min-w-0">
            <div class="w-8 h-8 rounded-lg flex items-center justify-center shrink-0" style="background:var(--cv-gold-soft);color:var(--cv-gold-text);">${cvIcon('plus', 16)}</div>
            <div class="min-w-0">
              <h3 id="rec-create-period-title" class="cv-modal-title truncate">Buat Folder Oprec Baru</h3>
              <p class="text-xs truncate" style="color:var(--cv-ink-2);">Buat periode Open Recruitment per Gen</p>
            </div>
          </div>
          <button type="button" data-action="rec-close-modal" aria-label="Tutup" class="cv-btn cv-btn-ghost cv-btn-icon">${cvIcon('x', 16)}</button>
        </div>
        <div class="cv-modal-body space-y-4 overflow-y-auto">
          <div>
            <label for="rec-new-gen" class="cv-label">Generasi (Gen)</label>
            <input id="rec-new-gen" type="text" value="Gen ${suggestedNum}" maxlength="24" class="cv-input" />
            <p class="cv-field-hint mt-1.5">Nama folder otomatis: <strong style="color:var(--cv-ink);">Oprec {Gen}</strong>. Folder baru dibuat dalam status <strong>Ditutup</strong>.</p>
          </div>
          ${prevName ? `
            <div class="cv-card p-3.5 text-xs leading-relaxed" style="background:var(--cv-info-bg);border-color:rgba(1,50,102,0.28);color:var(--cv-ink-2);">
              <strong style="color:var(--cv-ink);">Dampak pembuatan folder:</strong>
              <ul class="list-disc pl-4 mt-1 space-y-0.5">
                <li>Struktur form, aspek rubrik, dan template WA/Email disalin dari <strong>${escapeHtml(prevName)}</strong>.</li>
                <li>Folder aktif sebelumnya otomatis dipindahkan menjadi arsip read-only.</li>
              </ul>
            </div>
          ` : `
            <div class="cv-card p-3.5 text-xs leading-relaxed" style="background:var(--cv-success-bg);border-color:rgba(11,107,64,0.28);color:var(--cv-ink-2);">
              Folder pertama menggunakan template form standar Camvis (Data Diri, CV &amp; Foto, Motivasi &amp; Esai, Product Knowledge).
            </div>
          `}
        </div>
        <div class="cv-modal-foot">
          <button type="button" data-action="rec-close-modal" class="cv-btn cv-btn-secondary cv-btn-sm">Batal</button>
          <button type="button" data-action="rec-submit-new-period" class="cv-btn cv-btn-gold cv-btn-sm">Buat Folder</button>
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

  if (getSortedPeriods().length <= 1) {
    showToast('Minimal harus tersisa 1 folder Oprec. Buat folder baru sebelum menghapus folder terakhir.', 'warning');
    return;
  }

  const isActive = periodId === state.recruitmentActivePeriodId;
  const hasInSelection = Object.values(state.recruitmentApplicants || {}).some(
    (a) => a && ['in_selection', 'passed', 'eliminated'].includes(a.status)
  );
  if (isActive && hasInSelection) {
    showToast('Folder aktif yang masih memiliki pendaftar dalam tahap seleksi tidak dapat dihapus.', 'error');
    return;
  }

  const applicantCount = Object.values(state.recruitmentApplicants || {}).filter((a) => a && a.status !== 'deleted').length;
  const root = document.getElementById('rec-modal-root');
  if (!root) return;
  root.innerHTML = `
    <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-3 sm:p-4" data-rec-backdrop="1" role="dialog" aria-modal="true" aria-labelledby="rec-delete-period-title">
      <div class="cv-modal-card cv-rise max-w-md w-full max-h-[90vh] flex flex-col overflow-hidden" style="border-top:3px solid var(--cv-danger-fg);">
        <div class="cv-modal-head">
          <div class="flex items-center gap-2.5 min-w-0">
            <div class="w-8 h-8 rounded-lg flex items-center justify-center shrink-0" style="background:var(--cv-danger-bg);color:var(--cv-danger-fg);">${cvIcon('alert', 16)}</div>
            <div class="min-w-0">
              <h3 id="rec-delete-period-title" class="cv-modal-title truncate" style="color:var(--cv-danger-fg);">Hapus Folder Oprec</h3>
              <p class="text-xs truncate" style="color:var(--cv-ink-2);">Penghapusan permanen seluruh data periode</p>
            </div>
          </div>
          <button type="button" data-action="rec-close-modal" aria-label="Tutup" class="cv-btn cv-btn-ghost cv-btn-icon">${cvIcon('x', 16)}</button>
        </div>
        <div class="cv-modal-body space-y-4 overflow-y-auto text-xs leading-relaxed" style="color:var(--cv-ink-2);">
          <p>Aksi ini menghapus permanen seluruh data (<strong style="color:var(--cv-ink);">${applicantCount} pendaftar</strong>, jawaban form, foto, rubrik, dan jadwal) di folder <strong style="color:var(--cv-ink);">${escapeHtml(meta.name)}</strong>. Pastikan sudah mengunduh Rekap Excel sebelum melanjutkan.</p>
          <div>
            <label for="rec-del-confirm-input" class="cv-label">Ketik <span class="font-mono normal-case" style="color:var(--cv-danger-fg);">${escapeHtml(meta.name)}</span> untuk konfirmasi</label>
            <input id="rec-del-confirm-input" type="text" placeholder="${escapeHtml(meta.name)}" autocomplete="off" class="cv-input" />
          </div>
        </div>
        <div class="cv-modal-foot">
          <button type="button" data-action="rec-close-modal" class="cv-btn cv-btn-secondary cv-btn-sm">Batal</button>
          <button id="rec-del-submit-btn" type="button" data-action="rec-submit-delete-period" disabled class="cv-btn cv-btn-danger cv-btn-sm">Hapus Permanen</button>
        </div>
      </div>
    </div>
  `;

  const inp = document.getElementById('rec-del-confirm-input');
  const submitBtn = document.getElementById('rec-del-submit-btn');
  inp?.addEventListener('input', () => {
    if (submitBtn) submitBtn.disabled = inp.value.trim() !== String(meta.name || '').trim();
  });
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
  const activeSections = allSections.filter((s) => s.active !== false);
  const logs = Object.values(detailCache.logs || {}).sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
  const canWrite = canManageRecruitment();

  const allNonDeleted = Object.entries(state.recruitmentApplicants || {})
    .filter(([, a]) => a && typeof a === 'object' && a.status !== 'deleted')
    .map(([uid, a]) => ({ uid, ...a }));
  const isDupNim = Boolean(app.nim && findDuplicateNims(allNonDeleted).includes(String(app.nim).trim()));
  const cfgVersion = Number(state.recruitmentConfig?.formVersion) || 1;
  const appVersion = Number(app.progress?.formVersion) || 0;
  const isOutdated = appVersion !== cfgVersion;

  const statusToneMap = {
    draft: { label: 'Draft', tone: 'neutral' },
    in_selection: { label: 'Seleksi', tone: 'info' },
    eliminated: { label: 'Gugur', tone: 'danger' },
    passed: { label: 'Lolos', tone: 'success' },
    activated: { label: 'Member', tone: 'gold' }
  };
  const st = statusToneMap[app.status || 'draft'] || statusToneMap.draft;
  const prog = getApplicantProgressStats(app, activeSections);

  root.innerHTML = `
    <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-3 sm:p-4" data-rec-backdrop="1" role="dialog" aria-modal="true" aria-labelledby="rec-detail-modal-title">
      <div class="cv-modal-card cv-rise w-full max-w-3xl max-h-[92vh] flex flex-col overflow-hidden">
        <div class="cv-modal-head flex-wrap">
          <div class="flex items-center gap-3 min-w-0 flex-1">
            <div class="w-12 h-12 rounded-xl overflow-hidden shrink-0 flex items-center justify-center font-extrabold text-sm cv-navy-surface" style="background:var(--cv-navy);color:#FFFFFF;border:1px solid var(--cv-border);">
              ${detailCache.photo ? `<img src="${escapeHtml(detailCache.photo)}" alt="Foto" class="w-full h-full object-cover" />` : `<span>${escapeHtml(getInitials(app.fullName || app.email || 'P'))}</span>`}
            </div>
            <div class="min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <h3 id="rec-detail-modal-title" class="cv-modal-title truncate">${escapeHtml(app.fullName || app.email || 'Detail Pendaftar')}</h3>
                ${cvBadge(st.label, st.tone)}
                ${cvBadge(`Progres ${prog.done}/${prog.total}`, prog.isComplete ? 'success' : 'neutral')}
              </div>
              <p class="text-xs truncate mt-0.5" style="color:var(--cv-ink-2);">${escapeHtml(app.email || '')} &bull; NIM: ${escapeHtml(app.nim || '-')} &bull; Prodi: ${escapeHtml(app.major || '-')}</p>
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0 flex-wrap">
            ${canWrite && app.phone ? `
              <button type="button" data-action="rec-followup-wa" data-uid="${escapeHtml(detailCache.uid)}" class="cv-btn cv-btn-secondary cv-btn-xs">WA</button>
            ` : ''}
            ${canWrite && app.email ? `
              <button type="button" data-action="rec-followup-email" data-uid="${escapeHtml(detailCache.uid)}" class="cv-btn cv-btn-secondary cv-btn-xs">Email</button>
            ` : ''}
            ${!detailCache.loading ? `
              <button type="button" data-action="rec-preview-cv" class="cv-btn cv-btn-gold cv-btn-xs">
                ${cvIcon('fileText', 13)}
                <span>Lihat CV</span>
              </button>
            ` : ''}
            <button type="button" data-action="rec-close-modal" aria-label="Tutup" class="cv-btn cv-btn-ghost cv-btn-icon">${cvIcon('x', 16)}</button>
          </div>
        </div>

        <div class="cv-modal-body overflow-y-auto space-y-4 flex-1 text-xs">
          ${isDupNim ? `
            <div class="cv-card p-3 flex items-center gap-2.5 text-xs" style="border-color:rgba(138,97,0,0.35);background:var(--cv-warning-bg);">
              <span style="color:var(--cv-warning-fg);">${cvIcon('alert', 15)}</span>
              <div><strong>NIM Ganda Terdeteksi:</strong> NIM <span class="font-mono">${escapeHtml(app.nim)}</span> terdaftar pada lebih dari 1 akun pendaftar.</div>
            </div>
          ` : ''}

          ${isOutdated ? `
            <div class="cv-card p-3 flex items-center gap-2.5 text-xs" style="border-left:4px solid var(--cv-info-fg);background:var(--cv-info-bg);">
              <span style="color:var(--cv-info-fg);">${cvIcon('info', 15)}</span>
              <div><strong>Versi Form Berbeda:</strong> Pendaftar mencatat progres pada form v${appVersion} (form aktif v${cfgVersion}).</div>
            </div>
          ` : ''}

          ${detailCache.loading ? `
            <div class="py-12 text-center" style="color:var(--cv-ink-2);">Memuat jawaban form...</div>
          ` : `
            ${allSections.map((sec) => {
              const fields = getSortedFields(sec, true);
              const secAns = detailCache.forms?.[sec.id]?.answers || {};
              const secDone = app.progress?.completed?.[sec.id] === true;
              return `
                <details class="cv-card overflow-hidden" ${sec.active === false ? '' : 'open'}>
                  <summary class="px-4 py-3 cursor-pointer flex items-center justify-between gap-2 select-none" style="background:var(--cv-subtle);border-bottom:1px solid var(--cv-border);">
                    <div class="flex items-center gap-2 min-w-0">
                      <span class="text-sm font-extrabold truncate" style="color:var(--cv-ink);">${escapeHtml(sec.title)}</span>
                      ${sec.active === false ? cvBadge('Arsip', 'neutral') : ''}
                    </div>
                    ${cvBadge(secDone ? 'Lengkap' : 'Belum Lengkap', secDone ? 'success' : 'neutral')}
                  </summary>
                  <div class="p-4 space-y-2.5">
                    ${fields.map((f) => {
                      if (f.type === 'photo') return '';
                      const v = secAns[f.id];
                      let renderedVal = `<span class="italic" style="color:var(--cv-ink-2);">Belum diisi</span>`;
                      if (f.type === 'list' && Array.isArray(v) && v.length > 0) {
                        renderedVal = `<ul class="list-disc pl-4 space-y-1" style="color:var(--cv-ink);">${v.map((it) => `<li><strong>${escapeHtml(it.title || '')}</strong>${it.org ? ` — ${escapeHtml(it.org)}` : ''}${it.year ? ` (${escapeHtml(it.year)})` : ''}</li>`).join('')}</ul>`;
                      } else if (Array.isArray(v) && v.length > 0) {
                        renderedVal = `<span style="color:var(--cv-ink);">${escapeHtml(v.join(', '))}</span>`;
                      } else if (v !== undefined && v !== null && String(v).trim() !== '') {
                        renderedVal = `<div class="whitespace-pre-wrap leading-relaxed" style="color:var(--cv-ink);">${escapeHtml(String(v))}</div>`;
                      }
                      return `
                        <div class="pt-2 first:pt-0 first:border-t-0" style="border-top:1px solid var(--cv-border);">
                          <div class="text-[11px] font-bold" style="color:var(--cv-ink-2);">${escapeHtml(f.label)}${f.active === false ? ' (Arsip)' : ''}</div>
                          <div class="mt-0.5">${renderedVal}</div>
                        </div>
                      `;
                    }).join('')}
                  </div>
                </details>
              `;
            }).join('')}

            <!-- Selection Scores & Decisions -->
            ${renderDetailSelectionCard(detailCache.uid)}

            <!-- Follow-up Logs -->
            <div class="cv-card p-4 space-y-2">
              <h4 class="text-sm font-extrabold" style="color:var(--cv-ink);">Riwayat Follow-up (${logs.length})</h4>
              ${logs.length === 0 ? `<p style="color:var(--cv-ink-2);">Belum ada riwayat follow-up.</p>` : `
                <div class="space-y-1.5">
                  ${logs.map((l) => `
                    <div class="flex items-center justify-between gap-2 text-[11px] pt-1.5" style="border-top:1px solid var(--cv-border);">
                      <span style="color:var(--cv-ink);"><strong class="uppercase text-sky-500">${escapeHtml(l.channel || 'wa')}</strong> oleh ${escapeHtml(l.by || '-')} (progres ${escapeHtml(l.progress || '-')})</span>
                      <span style="color:var(--cv-ink-2);">${escapeHtml(formatShortDate(l.at))}</span>
                    </div>
                  `).join('')}
                </div>
              `}
            </div>
          `}
        </div>

        <div class="cv-modal-foot">
          <button type="button" data-action="rec-close-modal" class="cv-btn cv-btn-secondary cv-btn-sm">Tutup</button>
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
    impacts: [
      `${validUids.length} data formulir, pas foto, dan jadwal pendaftar draft dihapus permanen`,
      'Akun tetap tercatat di registry sehingga tidak bisa mendaftar ulang'
    ],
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
      const nextTab = actionEl.dataset.tab || 'applicants';
      if (state.recruitmentTab === 'settings' && nextTab !== 'settings' && hasUnsavedFormBuilderChanges()) {
        openConfirm({
          title: 'Keluar Tanpa Menyimpan Perubahan?',
          message: 'Masih ada perubahan Pengaturan atau Template pesan di Form & Pengaturan yang belum disimpan.',
          impacts: ['Perubahan yang belum disimpan akan hilang saat berpindah tab'],
          okText: 'Buang & Pindah Tab',
          danger: true,
          onConfirm: () => {
            resetFormBuilderDirty();
            state.recruitmentTab = nextTab;
            renderRecruitmentView();
          }
        });
        return;
      }
      if (activeScoreTarget && scoreDirty && canManageRecruitment() && state.recruitmentSelectedPeriodId === state.recruitmentActivePeriodId) {
        openConfirm({
          title: 'Keluar Tanpa Menyimpan Perubahan?',
          message: 'Masih ada perubahan skor atau catatan rubrik yang belum tersimpan penuh.',
          impacts: ['Perubahan skor/catatan terakhir yang belum tersimpan tidak akan tercatat'],
          okText: 'Keluar Tanpa Simpan',
          danger: true,
          onConfirm: () => {
            clearTimeout(scoreAutosaveTimer);
            scoreAutosaveTimer = null;
            scoreDirty = false;
            activeScoreTarget = null;
            state.recruitmentTab = nextTab;
            renderRecruitmentView();
          }
        });
        return;
      }
      if (activeScoreTarget && scoreAutosaveTimer) {
        clearTimeout(scoreAutosaveTimer);
        scoreAutosaveTimer = null;
        await saveActiveScoreNow({ uid: activeScoreTarget.uid, stage: activeScoreTarget.stage, silent: true });
      }
      scoreDirty = false;
      activeScoreTarget = null;
      state.recruitmentTab = nextTab;
      renderRecruitmentView();
      return;
    }

    if (action === 'rec-kpi-filter') {
      const key = actionEl.dataset.kpi || '';
      if (key === 'all') {
        state.recruitmentFilterProgress = 'all';
        state.recruitmentFilterFollowUp = 'all';
        kpiSpecialFilter = '';
      } else if (key === 'zero') {
        if (state.recruitmentFilterProgress === 'zero' && !kpiSpecialFilter) {
          state.recruitmentFilterProgress = 'all';
        } else {
          state.recruitmentFilterProgress = 'zero';
          kpiSpecialFilter = '';
        }
      } else if (key === 'complete') {
        if (state.recruitmentFilterProgress === 'complete' && !kpiSpecialFilter) {
          state.recruitmentFilterProgress = 'all';
        } else {
          state.recruitmentFilterProgress = 'complete';
          kpiSpecialFilter = '';
        }
      } else if (key === 'fu-none') {
        if (state.recruitmentFilterFollowUp === 'none' && !kpiSpecialFilter) {
          state.recruitmentFilterFollowUp = 'all';
        } else {
          state.recruitmentFilterFollowUp = 'none';
          kpiSpecialFilter = '';
        }
      } else if (key === 'dup_nim' || key === 'outdated') {
        kpiSpecialFilter = kpiSpecialFilter === key ? '' : key;
      }
      state.recruitmentPage = 1;
      renderRecruitmentView();
      return;
    }

    if (action === 'rec-clear-selection') {
      state.recruitmentSelectedUids = [];
      renderRecruitmentView();
      return;
    }

    if (action === 'rec-slot-expand') {
      const slotId = actionEl.dataset.slotId;
      if (slotId) {
        if (expandedScheduleSlots.has(slotId)) expandedScheduleSlots.delete(slotId);
        else expandedScheduleSlots.add(slotId);
        renderRecruitmentView();
      }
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
      kpiSpecialFilter = '';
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
      const isActivePeriod = Boolean(periodId && periodId === state.recruitmentActivePeriodId);
      const tpl = state.recruitmentConfig?.emailTemplates?.reminder || getDefaultEmailTemplates().reminder;
      const sample = { fullName: 'Calon PIC Camvis', progress: { completed: {} } };
      const subj = fillMessageTemplate(tpl.subject, sample, activeSections);
      const body = fillMessageTemplate(tpl.body, sample, activeSections);
      openConfirm({
        title: `Kirim Email BCC (${emails.length} Pendaftar)?`,
        message: 'Aplikasi email default akan dibuka dengan daftar alamat penerima di kolom BCC.',
        impacts: isActivePeriod
          ? [
              `${emails.length} alamat email akan dimuat ke BCC`,
              `Status follow-up ${targets.length} pendaftar pada folder aktif akan otomatis ditandai Sudah`
            ]
          : [
              `${emails.length} alamat email akan dimuat ke BCC`,
              'Folder arsip bersifat read-only: log follow-up tidak diubah'
            ],
        okText: 'Buka Email BCC',
        onConfirm: async () => {
          openEmailComposer(`mailto:?bcc=${encodeURIComponent(emails.join(','))}&subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(body)}`);
          if (isActivePeriod) {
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
        }
      });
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
        impacts: [
          `Status ${targetUids.length} pendaftar berubah dari Draft menjadi Dalam Seleksi`,
          'Formulir pendaftaran peserta terpilih otomatis terkunci (read-only)'
        ],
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
      scoreDirty = false;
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
      const backTab = activeScoreTarget?.returnTab || state.recruitmentTab || 'selection';
      if (activeScoreTarget && scoreDirty && canManageRecruitment() && state.recruitmentSelectedPeriodId === state.recruitmentActivePeriodId) {
        openConfirm({
          title: 'Keluar Tanpa Menyimpan Perubahan?',
          message: 'Masih ada perubahan skor atau catatan rubrik yang belum tersimpan penuh.',
          impacts: ['Perubahan skor/catatan terakhir yang belum tersimpan tidak akan tercatat'],
          okText: 'Keluar Tanpa Simpan',
          danger: true,
          onConfirm: () => {
            clearTimeout(scoreAutosaveTimer);
            scoreAutosaveTimer = null;
            scoreDirty = false;
            activeScoreTarget = null;
            state.recruitmentTab = backTab;
            renderRecruitmentView();
            window.scrollTo({ top: 0, behavior: 'instant' });
          }
        });
        return;
      }
      if (activeScoreTarget && scoreAutosaveTimer) {
        clearTimeout(scoreAutosaveTimer);
        scoreAutosaveTimer = null;
        await saveActiveScoreNow({ uid: activeScoreTarget.uid, stage: activeScoreTarget.stage, silent: true });
      }
      scoreDirty = false;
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
        scoreDirty = false;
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
      const passCount = decided.filter((a) => (
        stage === 'final' ? recruitmentSelection?.[a.uid]?.final?.decision : recruitmentSelection?.[a.uid]?.[stage]?.decision
      ) === 'pass').length;
      const failCount = decided.length - passCount;
      openConfirm({
        title: `Umumkan Hasil ${stLabel}?`,
        message: `Keputusan Lolos & Tidak Lolos untuk ${decided.length} pendaftar akan diumumkan serentak ke panel pendaftar.`,
        impacts: [
          `${passCount} pendaftar ditandai Lolos tahap ${stLabel}`,
          `${failCount} pendaftar ditandai Tidak Lolos (status menjadi Gugur)`,
          'Skor dan catatan rubrik penilai tetap dirahasiakan dari peserta'
        ],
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
        impacts: [
          `Membuat ${targetUids.length} data PIC baru dengan tag generasi "${periodGen}"`,
          `Mengaktifkan ${targetUids.length} akun Member dan index email login`,
          'Peserta otomatis masuk Portal Member saat login berikutnya'
        ],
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
      const existingId = actionEl.dataset.slotId || '';
      const slotId = existingId || push(ref(db, `recruitment/periods/${periodId}/schedules/slots`)).key;
      const stage = document.getElementById('rec-slot-stage')?.value || scheduleStage;
      const dateEl = document.getElementById('rec-slot-date');
      const startEl = document.getElementById('rec-slot-start');
      const endEl = document.getElementById('rec-slot-end');
      const locEl = document.getElementById('rec-slot-loc');
      const capEl = document.getElementById('rec-slot-cap');
      const errBox = document.getElementById('rec-slot-err');

      [dateEl, startEl, endEl, locEl, capEl].forEach((el) => el?.classList.remove('cv-input-err'));
      if (errBox) {
        errBox.textContent = '';
        errBox.classList.add('d-none');
      }
      const failSlot = (msg, els = []) => {
        els.forEach((el) => el?.classList.add('cv-input-err'));
        if (errBox) {
          errBox.textContent = msg;
          errBox.classList.remove('d-none');
        } else {
          showToast(msg, 'warning');
        }
      };

      const date = (dateEl?.value || '').trim();
      const start = (startEl?.value || '').trim();
      const end = (endEl?.value || '').trim();
      const location = (locEl?.value || '').trim();
      const capRaw = Number(capEl?.value);
      const evaluatorNames = (document.getElementById('rec-slot-evals')?.value || '').trim();

      const missingEls = [];
      if (!date) missingEls.push(dateEl);
      if (!start) missingEls.push(startEl);
      if (!end) missingEls.push(endEl);
      if (!location) missingEls.push(locEl);
      if (missingEls.length > 0) {
        failSlot('Tanggal, jam mulai/selesai, dan lokasi wajib diisi.', missingEls);
        return;
      }
      if (start >= end) {
        failSlot('Jam selesai harus lebih besar dari jam mulai.', [startEl, endEl]);
        return;
      }
      if (!Number.isInteger(capRaw) || capRaw < 1 || capRaw > 100) {
        failSlot('Kapasitas slot harus bilangan bulat antara 1 hingga 100.', [capEl]);
        return;
      }
      if (existingId) {
        const assigns = recruitmentSchedules?.assignments || {};
        const eligible = getScheduleEligibleApplicants(stage);
        const assignedCount = eligible.filter((a) => assigns?.[a.uid]?.[stage] === existingId).length;
        if (capRaw < assignedCount) {
          failSlot(`Kapasitas minimal ${assignedCount} sesuai peserta yang sudah ter-assign pada slot ini.`, [capEl]);
          return;
        }
      }

      const slotPayload = {
        stage,
        date,
        start,
        end,
        location,
        capacity: capRaw,
        evaluatorNames
      };
      await update(ref(db), {
        [`recruitment/periods/${periodId}/schedules/slots/${slotId}`]: slotPayload
      });
      if (!recruitmentSchedules.slots) recruitmentSchedules.slots = {};
      recruitmentSchedules.slots[slotId] = slotPayload;
      if (state.recruitmentConfig?.publishedSchedules?.[stage]?.published) scheduleDirtyStages.add(stage);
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
      const preAssigns = recruitmentSchedules?.assignments || {};
      const preAffected = Object.values(preAssigns).filter((m) => m?.[slot.stage] === slotId).length;
      openConfirm({
        title: 'Hapus Slot Jadwal?',
        message: 'Pendaftar yang di-assign ke slot ini akan dikembalikan ke daftar belum terjadwal.',
        impacts: [
          'Slot jadwal ini akan dihapus permanen',
          preAffected > 0
            ? `${preAffected} peserta akan dikembalikan ke daftar Belum Terjadwal`
            : 'Belum ada peserta yang ter-assign pada slot ini'
        ],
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
          if (state.recruitmentConfig?.publishedSchedules?.[slot.stage]?.published) scheduleDirtyStages.add(slot.stage);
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
      if (state.recruitmentConfig?.publishedSchedules?.[stage]?.published) scheduleDirtyStages.add(stage);
      renderRecruitmentView();
      return;
    }

    if (action === 'rec-auto-assign') {
      if (!canManageRecruitment()) return;
      const periodId = state.recruitmentSelectedPeriodId;
      if (!periodId || periodId !== state.recruitmentActivePeriodId) return;
      const stage = scheduleStage;
      const stLabel = getActiveScheduleStages().find((s) => s.key === stage)?.label || stage;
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
      const remainingCap = slots.reduce((sum, s) => {
        const used = eligible.filter((a) => assigns?.[a.uid]?.[stage] === s.id).length;
        return sum + Math.max(0, (Number(s.capacity) || 1) - used);
      }, 0);
      openConfirm({
        title: `Bagi Otomatis ${unassigned.length} Pendaftar?`,
        message: `Pendaftar belum terjadwal pada tahap ${stLabel} akan didistribusikan merata ke slot yang tersedia.`,
        impacts: [
          `${unassigned.length} pendaftar belum terjadwal akan diproses`,
          `Tersedia total ${remainingCap} kursi kosong di ${slots.length} slot ${stLabel}`
        ],
        okText: 'Bagi Otomatis',
        onConfirm: async () => {
          const curAssigns = recruitmentSchedules?.assignments || {};
          const curEligible = getScheduleEligibleApplicants(stage);
          const curUnassigned = curEligible.filter((a) => !curAssigns?.[a.uid]?.[stage]);
          const counts = {};
          slots.forEach((s) => {
            counts[s.id] = curEligible.filter((a) => curAssigns?.[a.uid]?.[stage] === s.id).length;
          });
          const shuffled = [...curUnassigned];
          for (let i = shuffled.length - 1; i > 0; i -= 1) {
            const j = Math.floor(Math.random() * (i + 1));
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
          }
          const patch = {};
          const assignedPairs = [];
          let rrCursor = 0;
          shuffled.forEach((a) => {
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
          if (state.recruitmentConfig?.publishedSchedules?.[stage]?.published) scheduleDirtyStages.add(stage);
          renderRecruitmentView();
          showToast(`${assignedPairs.length} pendaftar berhasil dibagi otomatis ke slot jadwal.`, 'success');
        }
      });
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
      const unassignedCount = eligible.length - assignedPairs.length;
      openConfirm({
        title: `Umumkan Jadwal ${stLabel}?`,
        message: `Jadwal untuk ${assignedPairs.length} peserta yang sudah di-assign akan tampil di panel pendaftar.`,
        impacts: [
          `${assignedPairs.length} peserta terjadwal akan melihat tanggal, jam, dan lokasi di Portal Pendaftar`,
          unassignedCount > 0
            ? `${unassignedCount} peserta yang belum di-assign tetap belum melihat jadwal`
            : 'Seluruh peserta pada tahap ini sudah memiliki jadwal'
        ],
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
          scheduleDirtyStages.delete(stage);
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
      const slot = (slotId ? recruitmentSchedules?.slots?.[slotId] : null)
        || recruitmentResults?.[uid]?.publishedSchedules?.[stage]
        || null;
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
      const slot = (slotId ? recruitmentSchedules?.slots?.[slotId] : null)
        || recruitmentResults?.[uid]?.publishedSchedules?.[stage]
        || null;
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

function hasPassedStageRecord(uid, stageKey) {
  if (!uid || !stageKey) return false;
  return recruitmentSelection?.[uid]?.[stageKey]?.decision === 'pass'
    || recruitmentResults?.[uid]?.[stageKey] === 'pass';
}

function hasStageRecord(uid, stageKey) {
  if (!uid || !stageKey) return false;
  if (stageKey === 'final') {
    return Boolean(recruitmentSelection?.[uid]?.final || recruitmentResults?.[uid]?.final);
  }
  return Boolean(
    recruitmentSelection?.[uid]?.[stageKey]
    || recruitmentResults?.[uid]?.[stageKey]
    || recruitmentResults?.[uid]?.publishedSchedules?.[stageKey]
    || recruitmentSchedules?.assignments?.[uid]?.[stageKey]
  );
}

function resolveStageDecision(uid, stageKey) {
  const stData = stageKey === 'final'
    ? recruitmentSelection?.[uid]?.final
    : recruitmentSelection?.[uid]?.[stageKey];
  if (stData?.decision) return stData.decision;
  const announced = recruitmentResults?.[uid]?.[stageKey];
  if (announced === 'pass' || announced === 'fail') return announced;
  return 'pending';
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
      (a) => (a.status || 'draft') !== 'draft'
        || getApplicantProgressStats(a, activeSections).isComplete
        || hasStageRecord(a.uid, stage)
    );
  }
  return nonDeleted.filter((a) => (
    hasPassedStageRecord(a.uid, stageMeta.prev)
    || hasStageRecord(a.uid, stage)
    || (stage === 'final' && (a.status === 'passed' || a.status === 'activated'))
  ));
}

function renderSelectionListBodyHtml({ filteredList, list, stageMeta, aspects, editable }) {
  return `
    ${filteredList.length === 0 ? `
      <div class="p-10 text-center space-y-3">
        <div class="text-sm font-semibold" style="color:var(--cv-ink-2);">${list.length === 0 ? `Belum ada pendaftar pada tahap ${escapeHtml(stageMeta.label)}.` : 'Tidak ada peserta yang cocok dengan filter.'}</div>
        ${list.length === 0
          ? `<button type="button" data-action="rec-tab" data-tab="applicants" class="cv-btn cv-btn-primary cv-btn-sm">Lihat Pendaftar &amp; Progres</button>`
          : ''}
      </div>
    ` : `
      <div class="cv-table-desktop">
        <div class="camvis-table-scroll">
          <table class="w-full text-left border-collapse text-xs min-w-[700px]">
            <thead>
              <tr style="border-bottom:1px solid var(--cv-border);background:var(--cv-subtle);color:var(--cv-ink-2);" class="text-[11px] uppercase tracking-wider">
                <th class="p-3 font-extrabold">Pendaftar</th>
                ${stageMeta.hasAttendance ? '<th class="p-3 font-extrabold">Kehadiran</th>' : ''}
                <th class="p-3 font-extrabold">${selectionStage === 'final' ? 'Ringkasan Nilai' : 'Penilaian Rubrik'}</th>
                <th class="p-3 font-extrabold">Keputusan</th>
                <th class="p-3 font-extrabold text-right">Aksi</th>
              </tr>
            </thead>
            <tbody>
              ${filteredList.map((a) => {
                const stData = selectionStage === 'final'
                  ? recruitmentSelection?.[a.uid]?.final
                  : recruitmentSelection?.[a.uid]?.[selectionStage];
                const decision = resolveStageDecision(a.uid, selectionStage);
                const announced = recruitmentResults?.[a.uid]?.[selectionStage];
                const isSyncAnnounced = Boolean(announced && announced === decision);
                const avg = selectionStage === 'final' ? null : computeStageAverages(stData, aspects);
                const scoreEntries = selectionStage === 'final' ? [] : getStageScoreEntries(stData);
                const myScoreEntry = scoreEntries.find((e) => e.uid === state.user?.uid) || null;
                const isActivated = a.status === 'activated';

                return `
                  <tr style="border-bottom:1px solid var(--cv-border);" class="hover:bg-[var(--cv-subtle)] transition-colors">
                    <td class="p-3">
                      <div class="font-bold" style="color:var(--cv-ink);">${escapeHtml(a.fullName || a.email || '')}</div>
                      <div class="text-[11px]" style="color:var(--cv-ink-2);">${escapeHtml(a.nim || '-')} &bull; ${escapeHtml(a.major || '-')}</div>
                    </td>
                    ${stageMeta.hasAttendance ? `
                      <td class="p-3">
                        <select data-rec-attendance-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}" ${editable ? '' : 'disabled'}
                          aria-label="Kehadiran ${escapeHtml(a.fullName || 'Peserta')}" class="cv-select text-xs" style="width:auto;min-width:105px;">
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
                          <div class="flex items-center gap-1.5 flex-wrap">
                            <span class="font-mono font-extrabold tabular-nums" style="color:${avg.totalAvg ? 'var(--cv-gold-text)' : 'var(--cv-ink-2)'};">${avg.totalAvg ? `Skor ${avg.totalAvg}` : 'Belum dinilai'}</span>
                            ${scoreEntries.length > 0 ? scoreEntries.map((ev) => {
                              const aspText = aspects
                                .filter((asp) => ev.entry.aspects?.[asp.id] !== undefined)
                                .map((asp) => `${asp.label}: ${ev.entry.aspects[asp.id]}`)
                                .join(', ');
                              const tip = [aspText, ev.entry.notes].filter(Boolean).join(' • ');
                              const isMe = ev.uid === state.user?.uid;
                              const label = `${ev.entry.evaluatorLabel || 'BPH'}${isMe ? ' (Anda)' : ''}`;
                              return `<span title="${escapeHtml(tip)}">${cvBadge(label, isMe ? 'gold' : 'success')}</span>`;
                            }).join('') : ''}
                          </div>
                          ${scoreEntries.length > 0 ? `
                            <div class="flex flex-wrap gap-1">
                              ${aspects.filter((asp) => avg.aspectAvgs?.[asp.id] !== undefined).slice(0, 4).map((asp) =>
                                cvBadge(`${asp.label}: ${avg.aspectAvgs[asp.id]}`, 'neutral')
                              ).join('')}
                            </div>
                          ` : ''}
                        </div>
                      `}
                    </td>
                    <td class="p-3">
                      <div class="flex items-center gap-2 flex-wrap">
                        <select data-rec-decision-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}" ${editable && !isActivated ? '' : 'disabled'}
                          aria-label="Keputusan ${escapeHtml(a.fullName || 'Peserta')}" class="cv-select text-xs font-bold" style="width:auto;min-width:130px;">
                          <option value="pending" ${decision === 'pending' ? 'selected' : ''}>Pending</option>
                          <option value="pass" ${decision === 'pass' ? 'selected' : ''}>Lolos</option>
                          <option value="fail" ${decision === 'fail' ? 'selected' : ''}>Tidak Lolos</option>
                        </select>
                        ${isSyncAnnounced
                          ? cvBadge('Diumumkan', 'info', 'check')
                          : (decision !== 'pending'
                              ? cvBadge('Privat — belum diumumkan', 'warning', 'lock')
                              : '')
                        }
                      </div>
                    </td>
                    <td class="p-3 text-right whitespace-nowrap">
                      <div class="inline-flex items-center gap-1.5 flex-wrap justify-end">
                        ${selectionStage !== 'final' && (editable || scoreEntries.length > 0) ? `
                          <button type="button" data-action="rec-open-score" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}"
                            class="cv-btn ${!editable ? 'cv-btn-secondary' : (myScoreEntry ? 'cv-btn-primary' : 'cv-btn-gold')} cv-btn-xs"
                            title="${!editable ? 'Mode baca nilai rubrik' : 'Buka halaman penilaian rubrik'}">${!editable ? 'Lihat Nilai' : (myScoreEntry ? 'Edit Nilai' : 'Nilai')}</button>
                        ` : ''}
                        <button type="button" data-action="rec-open-detail" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-secondary cv-btn-xs">Detail</button>
                        ${announced && a.phone ? `
                          <button type="button" data-action="rec-wa-announce" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}" class="cv-btn cv-btn-secondary cv-btn-xs">WA</button>
                        ` : ''}
                        ${announced && a.email ? `
                          <button type="button" data-action="rec-email-announce" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}" class="cv-btn cv-btn-secondary cv-btn-xs">Email</button>
                        ` : ''}
                        ${editable && selectionStage === 'final' && decision === 'pass' && !isActivated ? (
                          a.status === 'passed'
                            ? `<button type="button" data-action="rec-activate-member" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-gold cv-btn-xs">Aktifkan Member</button>`
                            : cvBadge('Umumkan dulu', 'warning', 'lock')
                        ) : ''}
                        ${isActivated ? cvBadge('Aktif (Member)', 'gold', 'check') : ''}
                      </div>
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="cv-cards-mobile p-3 space-y-2.5">
        ${filteredList.map((a) => {
          const stData = selectionStage === 'final'
            ? recruitmentSelection?.[a.uid]?.final
            : recruitmentSelection?.[a.uid]?.[selectionStage];
          const decision = resolveStageDecision(a.uid, selectionStage);
          const announced = recruitmentResults?.[a.uid]?.[selectionStage];
          const isSyncAnnounced = Boolean(announced && announced === decision);
          const avg = selectionStage === 'final' ? null : computeStageAverages(stData, aspects);
          const scoreEntries = selectionStage === 'final' ? [] : getStageScoreEntries(stData);
          const myScoreEntry = scoreEntries.find((e) => e.uid === state.user?.uid) || null;
          const isActivated = a.status === 'activated';

          return `
            <div class="cv-card p-3.5 space-y-2.5" style="background:var(--cv-subtle);">
              <div class="flex items-start justify-between gap-2">
                <div class="min-w-0">
                  <div class="font-bold text-sm truncate" style="color:var(--cv-ink);">${escapeHtml(a.fullName || a.email || '')}</div>
                  <div class="text-xs" style="color:var(--cv-ink-2);">${escapeHtml(a.nim || '-')} &bull; ${escapeHtml(a.major || '-')}</div>
                </div>
                <div class="shrink-0 flex flex-col items-end gap-1">
                  ${isSyncAnnounced
                    ? cvBadge('Diumumkan', 'info', 'check')
                    : (decision !== 'pending' ? cvBadge('Privat — belum diumumkan', 'warning', 'lock') : cvBadge('Pending', 'neutral'))}
                  ${isActivated ? cvBadge('Member', 'gold', 'check') : ''}
                </div>
              </div>

              <div class="text-xs">
                ${selectionStage === 'final' ? renderFinalScoreSummary(a.uid) : `
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <span class="font-mono font-extrabold tabular-nums" style="color:${avg.totalAvg ? 'var(--cv-gold-text)' : 'var(--cv-ink-2)'};">${avg.totalAvg ? `Skor ${avg.totalAvg}` : 'Belum dinilai'}</span>
                    ${scoreEntries.map((ev) => cvBadge(`${ev.entry.evaluatorLabel || 'BPH'}${ev.uid === state.user?.uid ? ' (Anda)' : ''}`, ev.uid === state.user?.uid ? 'gold' : 'success')).join('')}
                  </div>
                `}
              </div>

              <div class="grid ${stageMeta.hasAttendance ? 'grid-cols-2' : 'grid-cols-1'} gap-2">
                ${stageMeta.hasAttendance ? `
                  <div>
                    <label class="text-xs font-bold uppercase block mb-1" style="color:var(--cv-ink-2);">Kehadiran</label>
                    <select data-rec-attendance-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}" ${editable ? '' : 'disabled'} class="cv-select text-xs">
                      <option value="" ${!stData?.attendance ? 'selected' : ''}>- Pilih -</option>
                      <option value="hadir" ${stData?.attendance === 'hadir' ? 'selected' : ''}>Hadir</option>
                      <option value="izin" ${stData?.attendance === 'izin' ? 'selected' : ''}>Izin</option>
                      <option value="alpa" ${stData?.attendance === 'alpa' ? 'selected' : ''}>Alpa</option>
                    </select>
                  </div>
                ` : ''}
                <div>
                  <label class="text-xs font-bold uppercase block mb-1" style="color:var(--cv-ink-2);">Keputusan</label>
                  <select data-rec-decision-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}" ${editable && !isActivated ? '' : 'disabled'} class="cv-select text-xs font-bold">
                    <option value="pending" ${decision === 'pending' ? 'selected' : ''}>Pending</option>
                    <option value="pass" ${decision === 'pass' ? 'selected' : ''}>Lolos</option>
                    <option value="fail" ${decision === 'fail' ? 'selected' : ''}>Tidak Lolos</option>
                  </select>
                </div>
              </div>

              <div class="grid grid-cols-2 gap-1.5 pt-1">
                ${selectionStage !== 'final' && (editable || scoreEntries.length > 0) ? `
                  <button type="button" data-action="rec-open-score" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}"
                    class="cv-btn ${!editable ? 'cv-btn-secondary' : (myScoreEntry ? 'cv-btn-primary' : 'cv-btn-gold')} cv-btn-xs">${!editable ? 'Lihat Nilai' : (myScoreEntry ? 'Edit Nilai' : 'Nilai')}</button>
                ` : ''}
                <button type="button" data-action="rec-open-detail" data-uid="${escapeHtml(a.uid)}" class="cv-btn cv-btn-secondary cv-btn-xs">Detail / CV</button>
                ${announced && a.phone ? `<button type="button" data-action="rec-wa-announce" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}" class="cv-btn cv-btn-secondary cv-btn-xs">WhatsApp</button>` : ''}
                ${announced && a.email ? `<button type="button" data-action="rec-email-announce" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(selectionStage)}" class="cv-btn cv-btn-secondary cv-btn-xs">Email</button>` : ''}
                ${editable && selectionStage === 'final' && decision === 'pass' && !isActivated ? (
                  a.status === 'passed'
                    ? `<button type="button" data-action="rec-activate-member" data-uid="${escapeHtml(a.uid)}" class="col-span-2 cv-btn cv-btn-gold cv-btn-xs">Aktifkan Member</button>`
                    : `<div class="col-span-2 text-center">${cvBadge('Umumkan hasil Final dahulu', 'warning', 'lock')}</div>`
                ) : ''}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `}
  `;
}

function refreshSelectionListOnly() {
  const bodyEl = document.getElementById('rec-selection-body');
  if (!bodyEl) return;
  const periodId = state.recruitmentSelectedPeriodId;
  const isArchived = Boolean(periodId && periodId !== state.recruitmentActivePeriodId);
  const editable = Boolean(canManageRecruitment() && !isArchived);
  const stages = getActiveSelectionStages();
  const stageMeta = stages.find((s) => s.key === selectionStage) || stages[0];
  const list = getStageApplicants(selectionStage);
  const aspects = selectionStage === 'final' ? [] : getStageAspects(selectionStage);
  const qSel = (selectionSearch || '').trim().toLowerCase();
  const decFilter = selectionDecisionFilter || 'all';
  const filteredList = list.filter((a) => {
    if (qSel) {
      const hay = `${a.fullName || ''} ${a.nim || ''} ${a.major || ''} ${a.email || ''}`.toLowerCase();
      if (!hay.includes(qSel)) return false;
    }
    const dec = resolveStageDecision(a.uid, selectionStage);
    const announced = recruitmentResults?.[a.uid]?.[selectionStage];
    const isSyncAnnounced = Boolean(announced && announced === dec);
    if (decFilter === 'pending' && dec !== 'pending') return false;
    if (decFilter === 'pass' && dec !== 'pass') return false;
    if (decFilter === 'fail' && dec !== 'fail') return false;
    if (decFilter === 'unannounced' && !((dec === 'pass' || dec === 'fail') && !isSyncAnnounced)) return false;
    if (decFilter === 'announced' && !isSyncAnnounced) return false;
    return true;
  });

  bodyEl.innerHTML = renderSelectionListBodyHtml({ filteredList, list, stageMeta, aspects, editable });
  const countEl = document.getElementById('rec-selection-count');
  if (countEl) {
    countEl.innerHTML = `Menampilkan <strong style="color:var(--cv-ink);">${filteredList.length}</strong> dari ${list.length} peserta`;
  }
  bindSelectionRowControls();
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
    ? list.filter((a) => a.status === 'passed' && resolveStageDecision(a.uid, 'final') === 'pass').length
    : 0;
  const nonFinalStages = stages.filter((s) => !s.isFinal);

  let scoredCount = 0;
  let passCount = 0;
  let failCount = 0;
  let decidedCount = 0;
  let unannouncedCount = 0;

  list.forEach((a) => {
    const stData = selectionStage === 'final'
      ? recruitmentSelection?.[a.uid]?.final
      : recruitmentSelection?.[a.uid]?.[selectionStage];
    const dec = resolveStageDecision(a.uid, selectionStage);
    const res = recruitmentResults?.[a.uid]?.[selectionStage];
    const hasScore = selectionStage === 'final'
      ? nonFinalStages.some((s) => getStageScoreEntries(recruitmentSelection?.[a.uid]?.[s.key]).length > 0)
      : getStageScoreEntries(stData).length > 0;
    if (hasScore) scoredCount += 1;
    if (dec === 'pass') passCount += 1;
    else if (dec === 'fail') failCount += 1;
    if (dec === 'pass' || dec === 'fail') {
      decidedCount += 1;
      if (res !== dec) unannouncedCount += 1;
    }
  });

  const qSel = (selectionSearch || '').trim().toLowerCase();
  const decFilter = selectionDecisionFilter || 'all';
  const filteredList = list.filter((a) => {
    if (qSel) {
      const hay = `${a.fullName || ''} ${a.nim || ''} ${a.major || ''} ${a.email || ''}`.toLowerCase();
      if (!hay.includes(qSel)) return false;
    }
    const dec = resolveStageDecision(a.uid, selectionStage);
    const announced = recruitmentResults?.[a.uid]?.[selectionStage];
    const isSyncAnnounced = Boolean(announced && announced === dec);
    if (decFilter === 'pending' && dec !== 'pending') return false;
    if (decFilter === 'pass' && dec !== 'pass') return false;
    if (decFilter === 'fail' && dec !== 'fail') return false;
    if (decFilter === 'unannounced' && !((dec === 'pass' || dec === 'fail') && !isSyncAnnounced)) return false;
    if (decFilter === 'announced' && !isSyncAnnounced) return false;
    return true;
  });

  return `
    <div class="space-y-4">
      <!-- Stage Pills -->
      <div class="flex items-center gap-1.5 flex-wrap">
        ${stages.map((st) => {
          const stList = getStageApplicants(st.key);
          const hasUnannounced = stList.some((a) => {
            const dec = resolveStageDecision(a.uid, st.key);
            const res = recruitmentResults?.[a.uid]?.[st.key];
            return (dec === 'pass' || dec === 'fail') && res !== dec;
          });
          const active = selectionStage === st.key;
          return `
            <button type="button" data-action="rec-sel-stage" data-stage="${escapeHtml(st.key)}"
              class="cv-btn ${active ? 'cv-btn-primary' : 'cv-btn-secondary'} cv-btn-sm rounded-full">
              <span>${escapeHtml(st.label)}</span>
              <span class="cv-badge ${active ? 'cv-badge-gold' : 'cv-badge-neutral'} text-[10px]">${stList.length}</span>
              ${hasUnannounced ? `<span class="w-2 h-2 rounded-full inline-block shrink-0" style="background:#D4AF37;" title="Ada keputusan privat belum diumumkan"></span>` : ''}
            </button>
          `;
        }).join('')}
        ${editable ? `
          <button type="button" data-action="fb-add-stage"
            class="cv-btn cv-btn-secondary cv-btn-sm rounded-full border-dashed"
            title="Tambah tahap seleksi baru atau atur di Form & Pengaturan">
            ${cvIcon('plus', 13)}
            <span>Tahap</span>
          </button>
        ` : ''}
      </div>

      <!-- Stage Summary + Primary Actions -->
      <div class="cv-card p-4 space-y-3">
        <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div class="grid grid-cols-2 sm:grid-cols-5 gap-2.5 flex-1">
            <div class="px-3 py-2 rounded-lg" style="background:var(--cv-subtle);border:1px solid var(--cv-border-soft);">
              <div class="text-[10px] font-bold uppercase tracking-wider" style="color:var(--cv-ink-2);">Total</div>
              <div class="text-lg font-extrabold font-mono" style="color:var(--cv-ink);">${list.length}</div>
            </div>
            <div class="px-3 py-2 rounded-lg" style="background:var(--cv-subtle);border:1px solid var(--cv-border-soft);">
              <div class="text-[10px] font-bold uppercase tracking-wider" style="color:var(--cv-ink-2);">Sudah Dinilai</div>
              <div class="text-lg font-extrabold font-mono text-sky-500">${scoredCount}</div>
            </div>
            <div class="px-3 py-2 rounded-lg" style="background:var(--cv-subtle);border:1px solid var(--cv-border-soft);">
              <div class="text-[10px] font-bold uppercase tracking-wider" style="color:var(--cv-ink-2);">Lolos</div>
              <div class="text-lg font-extrabold font-mono text-emerald-500">${passCount}</div>
            </div>
            <div class="px-3 py-2 rounded-lg" style="background:var(--cv-subtle);border:1px solid var(--cv-border-soft);">
              <div class="text-[10px] font-bold uppercase tracking-wider" style="color:var(--cv-ink-2);">Tidak Lolos</div>
              <div class="text-lg font-extrabold font-mono text-red-500">${failCount}</div>
            </div>
            <div class="col-span-2 sm:col-span-1 px-3 py-2 rounded-lg" style="background:var(--cv-subtle);border:1px solid var(--cv-border-soft);">
              <div class="text-[10px] font-bold uppercase tracking-wider" style="color:var(--cv-ink-2);">Belum Diumumkan</div>
              <div class="text-lg font-extrabold font-mono text-amber-500">${unannouncedCount}</div>
            </div>
          </div>

          <div class="flex flex-col items-stretch sm:items-end gap-1.5 shrink-0">
            <div class="flex flex-wrap items-center gap-2">
              ${editable && !stageMeta.prev && completeDraftCount > 0 ? `
                <button type="button" data-action="rec-start-selection-complete" class="cv-btn cv-btn-secondary cv-btn-sm">
                  ${cvIcon('arrowRight', 14)}
                  <span>Mulai Seleksi (${completeDraftCount} Draft Lengkap)</span>
                </button>
              ` : ''}
              ${editable ? `
                <button type="button" data-action="rec-announce-stage" data-stage="${escapeHtml(selectionStage)}"
                  ${decidedCount === 0 ? 'disabled' : ''} class="cv-btn cv-btn-primary cv-btn-sm">
                  ${cvIcon('send', 14)}
                  <span>Umumkan Hasil ${escapeHtml(stageMeta.label)}</span>
                </button>
              ` : ''}
              ${editable && selectionStage === 'final' && readyActivateCount > 0 ? `
                <button type="button" data-action="rec-activate-all" class="cv-btn cv-btn-gold cv-btn-sm">
                  ${cvIcon('userPlus', 14)}
                  <span>Aktifkan Semua Lolos (${readyActivateCount})</span>
                </button>
              ` : ''}
            </div>
            ${editable && decidedCount === 0 ? `
              <div class="text-xs" style="color:var(--cv-ink-2);">Pilih keputusan Lolos / Tidak Lolos minimal 1 peserta untuk mengumumkan hasil.</div>
            ` : ''}
          </div>
        </div>
      </div>

      <!-- Filter Bar -->
      <div class="cv-card p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div class="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 flex-1">
          <input id="rec-sel-search" type="search" value="${escapeHtml(selectionSearch || '')}"
            placeholder="Cari nama, NIM, atau prodi..." class="cv-input flex-1 text-xs sm:text-sm" />
          <select id="rec-sel-filter-dec" aria-label="Filter Keputusan Seleksi" class="cv-select sm:w-52 text-xs">
            <option value="all" ${decFilter === 'all' ? 'selected' : ''}>Keputusan: Semua</option>
            <option value="pending" ${decFilter === 'pending' ? 'selected' : ''}>Pending</option>
            <option value="pass" ${decFilter === 'pass' ? 'selected' : ''}>Lolos</option>
            <option value="fail" ${decFilter === 'fail' ? 'selected' : ''}>Tidak Lolos</option>
            <option value="unannounced" ${decFilter === 'unannounced' ? 'selected' : ''}>Privat (Belum Diumumkan)</option>
            <option value="announced" ${decFilter === 'announced' ? 'selected' : ''}>Sudah Diumumkan</option>
          </select>
        </div>
        <div id="rec-selection-count" class="text-xs shrink-0" style="color:var(--cv-ink-2);">
          Menampilkan <strong style="color:var(--cv-ink);">${filteredList.length}</strong> dari ${list.length} peserta
        </div>
      </div>

      <!-- Selection List (Desktop Table + Mobile Cards) -->
      <div id="rec-selection-body" class="cv-card overflow-hidden">
        ${renderSelectionListBodyHtml({ filteredList, list, stageMeta, aspects, editable })}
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
    <div class="cv-card p-4 space-y-2.5">
      <h4 class="text-sm font-extrabold" style="color:var(--cv-ink);">Penilaian &amp; Keputusan per Tahap</h4>
      <div class="space-y-2">
        ${stages.map((st) => {
          const d = sel[st.key];
          if (!d) return '';
          const aspects = st.key === 'final' ? [] : getStageAspects(st.key);
          const avg = st.key === 'final' ? null : computeStageAverages(d, aspects);
          const entries = st.key === 'final' ? [] : getStageScoreEntries(d);
          const dec = d.decision || 'pending';
          const decTone = dec === 'pass' ? 'success' : (dec === 'fail' ? 'danger' : 'neutral');
          return `
            <div class="pt-2 space-y-1 first:pt-0 first:border-t-0" style="border-top:1px solid var(--cv-border);">
              <div class="flex items-center justify-between gap-2 flex-wrap">
                <span class="font-bold" style="color:var(--cv-ink);">${escapeHtml(st.label)}${d.attendance ? ` (${escapeHtml(d.attendance)})` : ''}</span>
                <div class="flex items-center gap-1.5">
                  ${avg?.totalAvg ? cvBadge(`Skor ${avg.totalAvg}`, 'gold') : ''}
                  ${cvBadge(dec === 'pass' ? 'Lolos' : (dec === 'fail' ? 'Tidak Lolos' : 'Pending'), decTone)}
                </div>
              </div>
              ${entries.length > 0 ? `
                <div class="space-y-1 pl-2.5" style="border-left:2px solid var(--cv-border);">
                  ${entries.map((ev) => `
                    <div class="text-[11px]" style="color:var(--cv-ink-2);"><strong style="color:${ev.uid === state.user?.uid ? 'var(--cv-gold-text)' : 'var(--cv-success-fg)'};">Dinilai oleh: ${escapeHtml(ev.entry.evaluatorLabel || 'BPH')}${ev.uid === state.user?.uid ? ' (Anda)' : ''}</strong> — ${escapeHtml(aspects.filter((a) => ev.entry.aspects?.[a.id] !== undefined).map((a) => `${a.label}: ${ev.entry.aspects[a.id]}`).join(', ') || 'Hanya catatan')}${ev.entry.notes ? ` <span class="italic" style="color:var(--cv-ink-3);">("${escapeHtml(ev.entry.notes)}")</span>` : ''}</div>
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
  if (parts.length === 0) return `<span style="color:var(--cv-ink-3);">-</span>`;
  const total = (parts.reduce((s, p) => s + p.avg, 0) / parts.length).toFixed(2);
  return `
    <div class="space-y-1">
      <div class="font-mono font-extrabold tabular-nums" style="color:var(--cv-gold-text);">Rata-rata: ${total}</div>
      <div class="flex flex-wrap gap-1">${parts.map((p) => cvBadge(`${p.label}: ${p.avg}`, 'neutral')).join('')}</div>
    </div>
  `;
}

function refreshScoringOwnerBadgeDom(uid, stage, myUid) {
  const ownerBadge = document.getElementById('rec-score-owner-label');
  if (!ownerBadge) return;
  const entries = getStageScoreEntries(recruitmentSelection?.[uid]?.[stage]);
  ownerBadge.textContent = formatScoreEvaluatorsLabel(entries, myUid);
  ownerBadge.className = `cv-badge ${entries.length > 0 ? 'cv-badge-success' : 'cv-badge-info'}`;
}

function renderRubricAspectBarsHtml(aspects, avg) {
  if (!aspects || aspects.length === 0) return '';
  return aspects.map((asp) => {
    const val = avg?.aspectAvgs?.[asp.id];
    const pct = val ? Math.max(0, Math.min(100, (Number(val) / 5) * 100)) : 0;
    return `
      <div class="space-y-1">
        <div class="flex items-center justify-between gap-2 text-xs">
          <span class="truncate font-semibold" style="color:var(--cv-ink);">${escapeHtml(asp.label)}</span>
          <span class="font-mono font-extrabold tabular-nums shrink-0" style="color:${val ? 'var(--cv-ink)' : 'var(--cv-ink-3)'};">${val ? `${val}/5` : '-'}</span>
        </div>
        <div class="w-full rounded-full overflow-hidden" style="height:6px;background:var(--cv-elevated);">
          <div style="height:100%;width:${pct.toFixed(1)}%;background:${val ? 'var(--cv-gold-border)' : 'transparent'};border-radius:999px;transition:width 160ms ease;"></div>
        </div>
      </div>
    `;
  }).join('');
}

function computeLiveScoringSummary(uid, stage, aspects) {
  const stData = recruitmentSelection?.[uid]?.[stage] || {};
  const myUid = state.user?.uid;
  const page = document.getElementById('rec-score-page');
  if (!page || !myUid) return computeStageAverages(stData, aspects);
  const clonedScores = { ...(stData.scores || {}) };
  const domAspects = {};
  page.querySelectorAll('[data-score-aspect]').forEach((inp) => {
    const v = Number(inp.value);
    if (v >= 1 && v <= 5) domAspects[inp.dataset.scoreAspect] = v;
  });
  const notesVal = (document.getElementById('rec-score-notes')?.value || '').trim();
  if (Object.keys(domAspects).length > 0 || notesVal) {
    clonedScores[myUid] = { ...(clonedScores[myUid] || {}), aspects: domAspects, notes: notesVal };
  } else {
    delete clonedScores[myUid];
  }
  return computeStageAverages({ scores: clonedScores }, aspects);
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
        scoreDirty = false;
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
    scoreDirty = false;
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
  const announcedRes = recruitmentResults?.[uid]?.[stage];
  const initialAvg = computeStageAverages(stData, aspects);
  const notesText = String(myEntry.notes || '');

  return `
    <div id="rec-score-page" data-uid="${escapeHtml(uid)}" data-stage="${escapeHtml(stage)}" class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <button type="button" data-action="rec-close-score-page" class="cv-btn cv-btn-secondary cv-btn-sm">
          ${cvIcon('arrowLeft', 14)}
          <span>${escapeHtml(backLabel)}</span>
        </button>
        <div class="flex items-center gap-2">
          <button type="button" data-action="rec-open-detail" data-uid="${escapeHtml(uid)}" class="cv-btn cv-btn-secondary cv-btn-sm">
            ${cvIcon('fileText', 14)}
            <span>Lihat Detail / CV</span>
          </button>
          ${!editable ? cvBadge('Mode Baca', 'neutral', 'lock') : ''}
        </div>
      </div>

      ${isArchived ? `
        <div class="cv-card px-4 py-3 flex items-center gap-2.5 text-xs" style="border-left:4px solid var(--cv-ink-2);background:var(--cv-subtle);">
          <span style="color:var(--cv-ink-2);">${cvIcon('lock', 15)}</span>
          <span>Folder ini berstatus arsip (read-only). Nilai rubrik tidak dapat diubah.</span>
        </div>
      ` : ''}

      ${announcedRes ? `
        <div class="cv-card px-4 py-3 flex items-center gap-2.5 text-xs" style="border-left:4px solid var(--cv-info-fg);background:var(--cv-info-bg);">
          <span style="color:var(--cv-info-fg);">${cvIcon('info', 15)}</span>
          <span>Hasil tahap ${escapeHtml(stLabel)} sudah diumumkan (<strong>${announcedRes === 'pass' ? 'Lolos' : 'Tidak Lolos'}</strong>). Perubahan nilai tidak otomatis mengubah status yang sudah diumumkan.</span>
        </div>
      ` : ''}

      <div class="cv-rubric-layout">
        <div class="cv-card p-5 sm:p-6 space-y-5">
          <div class="flex flex-wrap items-start justify-between gap-3 pb-4" style="border-bottom:1px solid var(--cv-border);">
            <div class="min-w-0">
              <div class="text-[11px] font-bold uppercase tracking-wider" style="color:var(--cv-gold-text);">Penilaian Rubrik &bull; ${escapeHtml(stLabel)}</div>
              <h2 class="font-display text-xl sm:text-2xl font-extrabold mt-0.5 truncate" style="color:var(--cv-ink);">${escapeHtml(app.fullName || app.email || '')}</h2>
              <div class="text-xs mt-0.5" style="color:var(--cv-ink-2);">${escapeHtml(app.nim || '-')} &bull; ${escapeHtml(app.major || '-')}</div>
            </div>
            <span id="rec-score-owner-label" class="cv-badge ${entries.length > 0 ? 'cv-badge-success' : 'cv-badge-info'}">
              ${escapeHtml(formatScoreEvaluatorsLabel(entries, myUid))}
            </span>
          </div>

          ${editable && !myHasScore ? `
            <div class="cv-card p-3.5 text-xs leading-relaxed" style="border-left:4px solid var(--cv-info-fg);background:var(--cv-info-bg);">
              Pilih skor rubrik (1–5) dan/atau isi catatan — namamu (<strong>${escapeHtml(getActorLabel())}</strong>) akan tercatat sebagai penilai pendaftar ini${otherEntries.length > 0 ? ` bersama ${otherEntries.length} penilai lain` : ''}.
            </div>
          ` : ''}

          ${(editable || myHasScore) ? `
            <div class="space-y-3">
              ${aspects.length === 0 ? `
                <div class="p-4 rounded-xl text-xs" style="background:var(--cv-subtle);border:1px solid var(--cv-border);color:var(--cv-ink-2);">Belum ada aspek rubrik aktif untuk tahap ini.</div>
              ` : aspects.map((asp) => {
                const cur = Number(myEntry.aspects?.[asp.id]) || 0;
                return `
                  <div class="p-4 rounded-xl space-y-2.5" style="background:var(--cv-subtle);border:1px solid var(--cv-border-soft);">
                    <div class="flex items-center justify-between gap-2">
                      <span id="score-lbl-${escapeHtml(asp.id)}" class="text-xs sm:text-sm font-bold" style="color:var(--cv-ink);">${escapeHtml(asp.label)}</span>
                      <span class="text-[11px] font-semibold" style="color:var(--cv-ink-2);">Skala 1–5</span>
                    </div>
                    <input type="hidden" id="score-asp-${escapeHtml(asp.id)}" data-score-aspect="${escapeHtml(asp.id)}" value="${cur || ''}" />
                    <div class="cv-score-group" role="radiogroup" aria-labelledby="score-lbl-${escapeHtml(asp.id)}">
                      ${[1, 2, 3, 4, 5].map((n) => `
                        <button type="button" role="radio" aria-checked="${cur === n}" data-score-btn="${escapeHtml(asp.id)}" data-score-val="${n}" ${editable ? '' : 'disabled'}
                          class="cv-score-btn tabular-nums ${cur === n ? 'is-selected' : ''}">${n}</button>
                      `).join('')}
                    </div>
                  </div>
                `;
              }).join('')}
            </div>

            <div>
              <div class="flex items-center justify-between gap-2 mb-1.5">
                <label for="rec-score-notes" class="cv-label !mb-0">Catatan Penilai (hanya terlihat BPH)</label>
                <span id="rec-score-notes-count" class="text-[11px] font-mono tabular-nums" style="color:var(--cv-ink-2);">${notesText.length}/600</span>
              </div>
              <textarea id="rec-score-notes" rows="4" maxlength="600" ${editable ? '' : 'disabled'}
                placeholder="Kesan, catatan wawancara, kelebihan/kekurangan..."
                class="cv-textarea leading-relaxed">${escapeHtml(notesText)}</textarea>
            </div>
          ` : (entries.length === 0 ? `<div class="p-4 rounded-xl text-xs" style="background:var(--cv-subtle);border:1px solid var(--cv-border);color:var(--cv-ink-2);">Belum ada penilaian rubrik untuk pendaftar ini.</div>` : '')}

          ${otherEntries.length > 0 ? `
            <div class="space-y-2.5 pt-3" style="border-top:1px solid var(--cv-border);">
              <div class="text-xs font-bold uppercase tracking-wider" style="color:var(--cv-ink-2);">Penilaian BPH Lainnya</div>
              <div class="space-y-2">
                ${otherEntries.map((ev) => `
                  <div class="p-3.5 rounded-xl space-y-1.5 text-xs" style="background:var(--cv-subtle);border:1px solid var(--cv-border-soft);">
                    <div class="flex items-center justify-between gap-2 flex-wrap">
                      <span class="font-bold" style="color:var(--cv-success-fg);">${escapeHtml(ev.entry.evaluatorLabel || 'BPH')}</span>
                      <div class="flex flex-wrap gap-1">
                        ${aspects.filter((asp) => ev.entry.aspects?.[asp.id] !== undefined).map((asp) =>
                          cvBadge(`${asp.label}: ${ev.entry.aspects[asp.id]}`, 'gold')
                        ).join('')}
                      </div>
                    </div>
                    ${ev.entry.notes ? `<div class="text-[11px] italic" style="color:var(--cv-ink-2);">"${escapeHtml(ev.entry.notes)}"</div>` : ''}
                  </div>
                `).join('')}
              </div>
            </div>
          ` : ''}

          <div class="pt-3 flex flex-wrap items-center justify-between gap-2.5" style="border-top:1px solid var(--cv-border);">
            <div class="text-[11px]" style="color:var(--cv-ink-2);">
              ${editable ? 'Nilai tersimpan otomatis per klik. Klik Simpan &amp; Kembali saat selesai.' : 'Tampilan hanya baca (read-only).'}
            </div>
            <div class="flex items-center gap-2">
              ${editable ? `
                <button type="button" data-action="rec-submit-score" data-uid="${escapeHtml(uid)}" data-stage="${escapeHtml(stage)}" class="cv-btn cv-btn-gold cv-btn-sm">
                  ${cvIcon('check', 14)}
                  <span>Simpan &amp; Kembali</span>
                </button>
              ` : `
                <button type="button" data-action="rec-close-score-page" class="cv-btn cv-btn-secondary cv-btn-sm">Kembali</button>
              `}
            </div>
          </div>
        </div>

        <aside class="cv-rubric-summary">
          <div class="cv-card p-5 space-y-4">
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-xs font-extrabold uppercase tracking-wider" style="color:var(--cv-ink-2);">Ringkasan Nilai</h3>
              <span id="rec-score-live-evals" class="cv-badge cv-badge-navy">${initialAvg.evalCount} penilai</span>
            </div>
            <div class="flex items-baseline gap-1.5">
              <span id="rec-score-live-avg" class="font-display text-[40px] leading-none font-extrabold tabular-nums" style="color:var(--cv-ink);">${initialAvg.totalAvg ? initialAvg.totalAvg.toFixed(2) : '-'}</span>
              <span class="text-sm font-bold" style="color:var(--cv-ink-2);">/ 5</span>
            </div>
            <div id="rec-score-live-bars" class="space-y-2.5 pt-2" style="border-top:1px solid var(--cv-border);">
              ${renderRubricAspectBarsHtml(aspects, initialAvg)}
            </div>
          </div>
        </aside>
      </div>
    </div>
  `;
}

function bindScoringPageEvents() {
  const page = document.getElementById('rec-score-page');
  if (!page || !activeScoreTarget) return;
  const { uid, stage } = activeScoreTarget;
  const aspects = getStageAspects(stage);

  const refreshLiveSummary = () => {
    const live = computeLiveScoringSummary(uid, stage, aspects);
    const avgEl = document.getElementById('rec-score-live-avg');
    const evalsEl = document.getElementById('rec-score-live-evals');
    const barsEl = document.getElementById('rec-score-live-bars');
    if (avgEl) avgEl.textContent = live.totalAvg ? live.totalAvg.toFixed(2) : '-';
    if (evalsEl) evalsEl.textContent = `${live.evalCount} penilai`;
    if (barsEl) barsEl.innerHTML = renderRubricAspectBarsHtml(aspects, live);
  };

  page.querySelectorAll('[data-score-btn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.disabled) return;
      const aspId = btn.dataset.scoreBtn;
      const val = btn.dataset.scoreVal;
      const hidden = document.getElementById(`score-asp-${aspId}`);
      if (!hidden) return;
      const nextVal = hidden.value === val ? '' : val;
      hidden.value = nextVal;
      page.querySelectorAll(`[data-score-btn="${CSS.escape(aspId)}"]`).forEach((b) => {
        const active = b.dataset.scoreVal === nextVal;
        b.classList.toggle('is-selected', active);
        b.setAttribute('aria-checked', String(active));
      });
      scoreDirty = true;
      refreshLiveSummary();
      clearTimeout(scoreAutosaveTimer);
      scoreAutosaveTimer = null;
      saveActiveScoreNow({ uid, stage, silent: true });
    });
  });

  const notesEl = document.getElementById('rec-score-notes');
  if (notesEl) {
    notesEl.addEventListener('input', () => {
      const cntEl = document.getElementById('rec-score-notes-count');
      if (cntEl) cntEl.textContent = `${notesEl.value.length}/600`;
      scoreDirty = true;
      refreshLiveSummary();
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
      if (!a || a.status === 'deleted') return false;
      const hasAssignedOrPublished = Boolean(
        recruitmentSchedules?.assignments?.[uid]?.[stage]
        || recruitmentResults?.[uid]?.publishedSchedules?.[stage]
      );
      if (!meta.prev) {
        return a.status !== 'draft' || hasAssignedOrPublished || hasStageRecord(uid, stage);
      }
      return hasPassedStageRecord(uid, meta.prev) || hasAssignedOrPublished || hasStageRecord(uid, stage);
    })
    .map(([uid, a]) => ({ uid, ...a }));
}

function resolveEffectiveStageSchedule(stage, eligible) {
  const assigns = recruitmentSchedules?.assignments || {};
  const rawSlots = Object.entries(recruitmentSchedules?.slots || {})
    .filter(([, s]) => s && s.stage === stage)
    .map(([id, s]) => ({ id, ...s }));
  const slotById = new Map(rawSlots.map((s) => [s.id, s]));
  const slotBySig = new Map(
    rawSlots.map((s) => [`${s.date || ''}|${s.start || ''}|${s.end || ''}|${String(s.location || '').trim().toLowerCase()}`, s.id])
  );
  const effectiveAssignByUid = {};
  const syncedFallbackMap = new Map();

  eligible.forEach((a) => {
    const directSlotId = assigns?.[a.uid]?.[stage];
    if (directSlotId && slotById.has(directSlotId)) {
      effectiveAssignByUid[a.uid] = directSlotId;
      return;
    }
    const pub = recruitmentResults?.[a.uid]?.publishedSchedules?.[stage];
    if (pub && typeof pub === 'object' && pub.date) {
      if (pub.slotId && slotById.has(pub.slotId)) {
        effectiveAssignByUid[a.uid] = pub.slotId;
        return;
      }
      const sig = `${pub.date || ''}|${pub.start || ''}|${pub.end || ''}|${String(pub.location || '').trim().toLowerCase()}`;
      if (slotBySig.has(sig)) {
        effectiveAssignByUid[a.uid] = slotBySig.get(sig);
        return;
      }
      const fallbackKey = pub.slotId ? `pub_${pub.slotId}` : `pub_${sig}`;
      if (!syncedFallbackMap.has(fallbackKey)) {
        syncedFallbackMap.set(fallbackKey, {
          id: fallbackKey,
          stage,
          date: pub.date || '',
          start: pub.start || '',
          end: pub.end || '',
          location: pub.location || 'Lokasi menyusul',
          capacity: 0,
          evaluatorNames: '',
          isSyncedFallback: true
        });
      }
      const fbSlot = syncedFallbackMap.get(fallbackKey);
      fbSlot.capacity += 1;
      effectiveAssignByUid[a.uid] = fallbackKey;
    }
  });

  const allSlots = [...rawSlots, ...syncedFallbackMap.values()]
    .sort((a, b) => `${a.date} ${a.start}`.localeCompare(`${b.date} ${b.start}`));
  return { slots: allSlots, realSlots: rawSlots, effectiveAssignByUid };
}

function parseScheduleDateChip(dateStr) {
  const m = String(dateStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return { month: 'TGL', day: '-' };
  const months = ['JAN', 'FEB', 'MAR', 'APR', 'MEI', 'JUN', 'JUL', 'AGU', 'SEP', 'OKT', 'NOV', 'DES'];
  const idx = Number(m[2]) - 1;
  return {
    month: months[idx] || m[2],
    day: m[3]
  };
}

function renderScheduleTab(periodId, isArchived, canWrite) {
  const editable = Boolean(canWrite && !isArchived);
  const scheduleStages = getActiveScheduleStages();
  if (scheduleStages.length === 0) {
    return `
      <div class="cv-card p-8 text-center space-y-3">
        <p class="font-display text-sm font-bold" style="color:var(--cv-ink);">Belum ada tahap seleksi yang mengaktifkan jadwal/ruangan.</p>
        <p class="text-xs" style="color:var(--cv-ink-2);">Aktifkan opsi jadwal pada tahap seleksi di tab Form &amp; Pengaturan atau tambah tahap baru.</p>
        ${editable ? `
          <button type="button" data-action="fb-add-stage" class="cv-btn cv-btn-gold cv-btn-sm">
            ${cvIcon('plus', 14)}
            <span>Tambah Tahap Berjadwal</span>
          </button>
        ` : ''}
      </div>
    `;
  }

  if (!scheduleStages.some((s) => s.key === scheduleStage)) {
    scheduleStage = scheduleStages[0].key;
  }
  const activeStageMeta = scheduleStages.find((s) => s.key === scheduleStage) || scheduleStages[0];
  const eligible = getScheduleEligibleApplicants(scheduleStage);
  const { slots, realSlots, effectiveAssignByUid } = resolveEffectiveStageSchedule(scheduleStage, eligible);
  const unassigned = eligible.filter((a) => !effectiveAssignByUid[a.uid]);
  const assignedCount = eligible.length - unassigned.length;
  const pubMeta = state.recruitmentConfig?.publishedSchedules?.[scheduleStage] || null;
  const anyPublishedSchedule = eligible.some((a) => Boolean(recruitmentResults?.[a.uid]?.publishedSchedules?.[scheduleStage]));
  const isPublishedEffective = Boolean(pubMeta?.published || anyPublishedSchedule);
  const isDirty = Boolean(pubMeta?.published && (scheduleDirtyStages.has(scheduleStage) || Number(pubMeta.count) !== assignedCount));
  const announceDisabled = assignedCount === 0 || (Boolean(pubMeta?.published) && !isDirty);

  return `
    <div class="space-y-4">
      <!-- Stage Pills + Action Bar -->
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-1.5 flex-wrap">
          ${scheduleStages.map((st) => {
            const stCount = getScheduleEligibleApplicants(st.key).length;
            const active = scheduleStage === st.key;
            return `
              <button type="button" data-action="rec-sched-stage" data-stage="${escapeHtml(st.key)}"
                class="cv-btn ${active ? 'cv-btn-primary' : 'cv-btn-secondary'} cv-btn-sm rounded-full">
                <span>${escapeHtml(st.label)}</span>
                <span class="cv-badge ${active ? 'cv-badge-gold' : 'cv-badge-neutral'} text-[10px]">${stCount}</span>
              </button>
            `;
          }).join('')}
        </div>
        ${editable ? `
          <div class="flex flex-wrap items-center gap-2">
            <button type="button" data-action="rec-auto-assign" ${unassigned.length === 0 || realSlots.length === 0 ? 'disabled' : ''}
              class="cv-btn cv-btn-secondary cv-btn-sm">
              ${cvIcon('sliders', 14)}
              <span>Bagi Otomatis (${unassigned.length} belum terjadwal)</span>
            </button>
            <button type="button" data-action="rec-announce-schedule" data-stage="${escapeHtml(scheduleStage)}"
              ${announceDisabled ? 'disabled' : ''} class="cv-btn cv-btn-primary cv-btn-sm">
              ${cvIcon('send', 14)}
              <span>${pubMeta?.published ? `Perbarui Pengumuman Jadwal (${assignedCount})` : `Umumkan Jadwal ${escapeHtml(activeStageMeta.label)} (${assignedCount})`}</span>
            </button>
            <button type="button" data-action="rec-open-slot-modal" class="cv-btn cv-btn-gold cv-btn-sm">
              ${cvIcon('plus', 14)}
              <span>Buat Slot</span>
            </button>
          </div>
        ` : ''}
      </div>

      <!-- Schedule Visibility Status Bar -->
      <div class="cv-card px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs"
        style="border-left:4px solid ${!isPublishedEffective ? 'var(--cv-warning-fg)' : (isDirty ? 'var(--cv-warning-fg)' : 'var(--cv-success-fg)')};">
        <div class="flex items-center gap-2.5 flex-wrap">
          ${!isPublishedEffective ? `
            ${cvBadge('Belum Diumumkan', 'warning', 'lock')}
            <span style="color:var(--cv-ink-2);">Penempatan ruangan masih tersembunyi dari peserta sampai BPH klik <strong>Umumkan Jadwal</strong>.</span>
          ` : (isDirty ? `
            ${cvBadge('Perubahan Belum Diumumkan', 'warning', 'alert')}
            <span style="color:var(--cv-ink-2);">Ada perubahan slot atau penempatan peserta sejak pengumuman terakhir (${escapeHtml(formatShortDate(pubMeta.publishedAt))}). Klik <strong>Perbarui Pengumuman Jadwal</strong> agar Portal Pendaftar tersinkron.</span>
          ` : `
            ${cvBadge('Jadwal Diumumkan', 'success', 'check')}
            <span style="color:var(--cv-ink-2);">${pubMeta?.publishedAt ? `Terakhir diumumkan ${escapeHtml(formatShortDate(pubMeta.publishedAt))} (${Number(pubMeta.count) || assignedCount} peserta terjadwal).` : `${assignedCount} peserta terjadwal tampil di Portal Pendaftar.`}</span>
          `)}
        </div>
      </div>

      <!-- Unassigned Eligible Applicants -->
      ${unassigned.length > 0 ? `
        <div class="cv-card p-4 space-y-3" style="border:1.5px solid var(--cv-gold-border);">
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-2">
              ${cvBadge(`${unassigned.length} Belum Terjadwal`, 'gold', 'alert')}
              <h3 class="text-sm font-extrabold" style="color:var(--cv-ink);">Peserta Menunggu Penempatan Slot</h3>
            </div>
            ${editable && realSlots.length === 0 ? `<span class="text-[11px]" style="color:var(--cv-ink-2);">Buat slot terlebih dahulu untuk meng-assign peserta.</span>` : ''}
          </div>
          <div class="divide-y text-xs" style="border-color:var(--cv-border-soft);">
            ${unassigned.map((a) => `
              <div class="py-2.5 flex flex-wrap items-center justify-between gap-2.5" style="border-color:var(--cv-border-soft);">
                <div class="min-w-0">
                  <span class="font-bold" style="color:var(--cv-ink);">${escapeHtml(a.fullName || a.email || '')}</span>
                  <span style="color:var(--cv-ink-2);"> &bull; ${escapeHtml(a.nim || '-')} &bull; ${escapeHtml(a.major || '-')}</span>
                </div>
                ${editable && realSlots.length > 0 ? `
                  <select data-rec-assign-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(scheduleStage)}"
                    aria-label="Assign slot untuk ${escapeHtml(a.fullName || 'Peserta')}" class="cv-select text-xs" style="width:auto;max-width:100%;">
                    <option value="">-- Assign ke Slot --</option>
                    ${realSlots.map((s) => {
                      const filled = eligible.filter((elA) => effectiveAssignByUid[elA.uid] === s.id).length;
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

      <!-- Slots Grid -->
      ${slots.length === 0 ? `
        <div class="cv-card p-8 text-center space-y-3">
          <div class="text-xs sm:text-sm" style="color:var(--cv-ink-2);">Belum ada slot jadwal untuk tahap ini.</div>
          ${editable ? `
            <button type="button" data-action="rec-open-slot-modal" class="cv-btn cv-btn-gold cv-btn-sm">
              ${cvIcon('plus', 14)}
              <span>Buat Slot Pertama</span>
            </button>
          ` : ''}
        </div>
      ` : `
        <div class="cv-slot-grid">
          ${slots.map((slot) => {
            const assignedList = eligible.filter((a) => effectiveAssignByUid[a.uid] === slot.id);
            const stageAspects = getStageAspects(scheduleStage);
            const chip = parseScheduleDateChip(slot.date);
            const cap = Number(slot.capacity) || 1;
            const pct = Math.max(0, Math.min(100, (assignedList.length / cap) * 100));
            const isFull = assignedList.length >= cap;
            const isExpanded = expandedScheduleSlots.has(slot.id);
            const visibleList = isExpanded ? assignedList : assignedList.slice(0, 6);

            return `
              <div class="cv-card p-4 flex flex-col gap-3">
                <div class="flex items-start justify-between gap-2.5">
                  <div class="flex items-start gap-3 min-w-0">
                    <div class="cv-date-chip">
                      <div class="cv-date-chip-top">${escapeHtml(chip.month)}</div>
                      <div class="cv-date-chip-num tabular-nums">${escapeHtml(chip.day)}</div>
                    </div>
                    <div class="min-w-0">
                      <div class="text-sm font-extrabold truncate" style="color:var(--cv-ink);">${escapeHtml(formatScheduleDateId(slot.date))}</div>
                      <div class="text-xs font-semibold flex items-center gap-1 mt-0.5 tabular-nums" style="color:var(--cv-ink-2);">
                        ${cvIcon('clock', 12)}
                        <span>${escapeHtml(formatScheduleTimeRange(slot.start, slot.end))}</span>
                      </div>
                      <div class="text-xs mt-1 truncate" style="color:var(--cv-ink-2);">Lokasi: <strong style="color:var(--cv-ink);">${escapeHtml(slot.location)}</strong></div>
                      ${slot.evaluatorNames ? `<div class="text-[11px] truncate mt-0.5" style="color:var(--cv-ink-2);">Penilai: ${escapeHtml(slot.evaluatorNames)}</div>` : ''}
                      ${slot.isSyncedFallback ? `<div class="mt-1">${cvBadge('Sinkron Portal Pendaftar', 'info')}</div>` : ''}
                    </div>
                  </div>
                  <div class="flex flex-col items-end gap-1.5 shrink-0">
                    ${cvBadge(`${assignedList.length}/${cap}`, isFull ? 'warning' : 'success')}
                    ${editable && !slot.isSyncedFallback ? `
                      <div class="flex items-center gap-1">
                        <button type="button" data-action="rec-open-slot-modal" data-slot-id="${escapeHtml(slot.id)}" class="cv-btn cv-btn-secondary cv-btn-xs">Edit</button>
                        <button type="button" data-action="rec-delete-slot" data-slot-id="${escapeHtml(slot.id)}" class="cv-btn cv-btn-danger-outline cv-btn-xs">Hapus</button>
                      </div>
                    ` : ''}
                  </div>
                </div>

                <div class="w-full rounded-full overflow-hidden" style="height:5px;background:var(--cv-elevated);">
                  <div style="height:100%;width:${pct.toFixed(1)}%;background:${isFull ? 'var(--cv-warning-fg)' : 'var(--cv-gold-border)'};border-radius:999px;transition:width 160ms ease;"></div>
                </div>

                <div class="divide-y text-xs" style="border-top:1px solid var(--cv-border);border-color:var(--cv-border-soft);">
                  ${assignedList.length === 0 ? `
                    <div class="py-2.5" style="color:var(--cv-ink-3);">Belum ada pendaftar di-assign ke slot ini.</div>
                  ` : visibleList.map((a) => {
                    const stData = recruitmentSelection?.[a.uid]?.[scheduleStage];
                    const scoreEntries = getStageScoreEntries(stData);
                    const myScoreEntry = scoreEntries.find((e) => e.uid === state.user?.uid) || null;
                    const avg = scoreEntries.length > 0 ? computeStageAverages(stData, stageAspects) : null;
                    const isPublishedForApp = Boolean(recruitmentResults?.[a.uid]?.publishedSchedules?.[scheduleStage]);
                    return `
                      <div class="py-2.5 flex items-center justify-between gap-2" style="border-color:var(--cv-border-soft);">
                        <div class="min-w-0 space-y-1">
                          <div class="truncate">
                            <span class="font-bold" style="color:var(--cv-ink);">${escapeHtml(a.fullName || a.email || '')}</span>
                            <span class="text-[11px]" style="color:var(--cv-ink-2);"> (${escapeHtml(a.major || '-')})</span>
                          </div>
                          ${scoreEntries.length > 0 ? `
                            <div class="flex items-center gap-1 flex-wrap">
                              ${avg?.totalAvg ? `<span class="font-mono text-[11px] font-extrabold tabular-nums" style="color:var(--cv-gold-text);">Skor ${avg.totalAvg}</span>` : ''}
                              ${scoreEntries.map((ev) => {
                                const isMe = ev.uid === state.user?.uid;
                                return cvBadge(`${ev.entry.evaluatorLabel || 'BPH'}${isMe ? ' (Anda)' : ''}`, isMe ? 'gold' : 'success');
                              }).join('')}
                            </div>
                          ` : ''}
                        </div>
                        <div class="flex items-center gap-1 shrink-0 flex-wrap justify-end">
                          ${editable || scoreEntries.length > 0 ? `
                            <button type="button" data-action="rec-open-score" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(scheduleStage)}"
                              class="cv-btn ${!editable ? 'cv-btn-secondary' : (myScoreEntry ? 'cv-btn-primary' : 'cv-btn-gold')} cv-btn-xs"
                              title="${!editable ? 'Mode baca nilai rubrik' : 'Buka halaman penilaian rubrik'}">${!editable ? 'Lihat Nilai' : (myScoreEntry ? 'Edit Nilai' : 'Nilai')}</button>
                          ` : ''}
                          ${isPublishedForApp && a.phone ? `
                            <button type="button" data-action="rec-wa-schedule" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(scheduleStage)}" class="cv-btn cv-btn-secondary cv-btn-xs">WA</button>
                          ` : ''}
                          ${isPublishedForApp && a.email ? `
                            <button type="button" data-action="rec-email-schedule" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(scheduleStage)}" class="cv-btn cv-btn-secondary cv-btn-xs">Email</button>
                          ` : ''}
                          ${editable ? `<button type="button" data-action="rec-unassign-slot" data-uid="${escapeHtml(a.uid)}" data-stage="${escapeHtml(scheduleStage)}" class="cv-btn cv-btn-ghost cv-btn-xs">Lepas</button>` : ''}
                        </div>
                      </div>
                    `;
                  }).join('')}
                </div>

                ${assignedList.length > 6 ? `
                  <button type="button" data-action="rec-slot-expand" data-slot-id="${escapeHtml(slot.id)}" class="cv-btn cv-btn-secondary cv-btn-xs w-full">
                    ${isExpanded ? 'Tampilkan ringkas' : `Lihat semua (${assignedList.length})`}
                  </button>
                ` : ''}
              </div>
            `;
          }).join('')}
        </div>
      `}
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
  const existingAssignedCount = slotId && existing
    ? getScheduleEligibleApplicants(targetStageKey).filter((a) => recruitmentSchedules?.assignments?.[a.uid]?.[targetStageKey] === slotId).length
    : 0;
  const minCap = Math.max(1, existingAssignedCount);

  root.innerHTML = `
    <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-3 sm:p-4" data-rec-backdrop="1" role="dialog" aria-modal="true" aria-labelledby="rec-slot-modal-title">
      <div class="cv-modal-card cv-rise max-w-md w-full max-h-[90vh] flex flex-col overflow-hidden">
        <div class="cv-modal-head">
          <div class="flex items-center gap-2.5 min-w-0">
            <div class="w-8 h-8 rounded-lg flex items-center justify-center shrink-0" style="background:var(--cv-gold-soft);color:var(--cv-gold-text);">
              ${cvIcon('calendar', 16)}
            </div>
            <div class="min-w-0">
              <h3 id="rec-slot-modal-title" class="cv-modal-title truncate">${existing ? 'Edit Slot Jadwal' : 'Buat Slot Jadwal Baru'}</h3>
              <p class="text-xs truncate" style="color:var(--cv-ink-2);">Atur jadwal sesi wawancara, tutor, atau tahap seleksi lainnya</p>
            </div>
          </div>
          <button type="button" data-action="rec-close-modal" aria-label="Tutup" class="cv-btn cv-btn-ghost cv-btn-icon">${cvIcon('x', 16)}</button>
        </div>
        <div class="cv-modal-body space-y-4 overflow-y-auto text-xs">
          <div id="rec-slot-err" role="alert" class="d-none cv-card p-3 text-xs font-semibold"
            style="border-color:rgba(180,35,24,0.35);background:var(--cv-danger-bg);color:var(--cv-danger-fg);"></div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label for="rec-slot-stage" class="cv-label">Tahap</label>
              <select id="rec-slot-stage" class="cv-select">
                ${scheduleStages.map((st) => `<option value="${escapeHtml(st.key)}" ${targetStageKey === st.key ? 'selected' : ''}>${escapeHtml(st.label)}</option>`).join('')}
              </select>
            </div>
            <div>
              <label for="rec-slot-date" class="cv-label">Tanggal</label>
              <input id="rec-slot-date" type="date" value="${escapeHtml(existing?.date || '')}" class="cv-input" />
            </div>
          </div>
          <div class="grid grid-cols-2 gap-3.5">
            <div>
              <label for="rec-slot-start" class="cv-label">Mulai</label>
              <input id="rec-slot-start" type="time" value="${escapeHtml(existing?.start || '09:00')}" class="cv-input" />
            </div>
            <div>
              <label for="rec-slot-end" class="cv-label">Selesai</label>
              <input id="rec-slot-end" type="time" value="${escapeHtml(existing?.end || '10:00')}" class="cv-input" />
            </div>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
            <div class="sm:col-span-2">
              <label for="rec-slot-loc" class="cv-label">Lokasi / Ruangan</label>
              <input id="rec-slot-loc" type="text" value="${escapeHtml(existing?.location || '')}" placeholder="Contoh: Ruang B201 / Zoom" class="cv-input" />
            </div>
            <div>
              <label for="rec-slot-cap" class="cv-label">Kapasitas</label>
              <input id="rec-slot-cap" type="number" min="${minCap}" max="100" value="${Math.max(minCap, Number(existing?.capacity) || 5)}" class="cv-input" />
            </div>
          </div>
          ${existingAssignedCount > 0 ? `<p class="cv-field-hint -mt-2">Sudah ada <strong>${existingAssignedCount}</strong> peserta ter-assign di slot ini (kapasitas minimal ${existingAssignedCount}).</p>` : ''}
          <div>
            <label for="rec-slot-evals" class="cv-label">Penilai / Pewawancara (target ${targetEvalCount} orang)</label>
            <input id="rec-slot-evals" type="text" value="${escapeHtml(existing?.evaluatorNames || '')}" placeholder="Contoh: Andi, Budi" class="cv-input" />
          </div>
        </div>
        <div class="cv-modal-foot">
          <button type="button" data-action="rec-close-modal" class="cv-btn cv-btn-secondary cv-btn-sm">Batal</button>
          <button type="button" data-action="rec-submit-slot" data-slot-id="${escapeHtml(slotId || '')}" class="cv-btn cv-btn-gold cv-btn-sm">Simpan Slot</button>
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
