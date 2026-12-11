import { db, get, onValue, push, ref, update } from './firebase.js';
import {
  DEFAULT_MAJOR_OPTIONS,
  computeApplicantProgress,
  getDefaultEmailTemplates,
  getDefaultRubrics,
  getDefaultSections,
  getDefaultWaTemplates,
  getSortedFields,
  getSortedSections,
  renderFormBuilderTab
} from './form-builder.js';
import { formatDeadlineReadable } from './login-page.js';
import {
  canAccessRecruitment,
  canManageRecruitment,
  getActorLabel,
  isMasterUser,
  logAccountActivity,
  normalizeGenTag
} from './permissions.js';
import { state } from './state.js';
import {
  escapeHtml,
  handleWriteError,
  openConfirm,
  serverNow,
  showToast
} from './utils.js';

const PAGE_SIZE = 50;
let detailCache = null; // { uid, forms, photo, logs, loading }
let recalcRunning = false;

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
    if (canAccessRecruitment() && state.view === 'recruitment') {
      // Avoid wiping focused form builder / search inputs during live updates
      const active = document.activeElement;
      const root = document.getElementById('view-recruitment');
      const isTyping = Boolean(active && root?.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName));
      if (!isTyping) renderRecruitmentView();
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
    } else if (state.view === 'recruitment') {
      renderRecruitmentView();
    }
  };

  state.recruitmentUnsubs = [
    onValue(ref(db, 'recruitment/activePeriodId'), (snap) => {
      state.recruitmentActivePeriodId = snap.val() || null;
      pickInitialPeriod();
      if (state.view === 'recruitment') renderRecruitmentView();
    }),
    onValue(ref(db, 'recruitment/periodList'), (snap) => {
      state.recruitmentPeriodList = snap.val() || {};
      state.recruitmentLoaded = true;
      pickInitialPeriod();
      if (state.view === 'recruitment') renderRecruitmentView();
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
          <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">Recruitment (Oprec)</h1>
          <p class="text-sm text-slate-400 mt-1">Kelola folder Open Recruitment per Gen, pantau progres pendaftar, follow-up WA/Email, dan atur form pendaftaran.</p>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          ${periods.length > 0 ? `
            <select id="rec-period-select" class="px-3.5 py-2.5 rounded-xl bg-surface border border-line-strong text-xs sm:text-sm font-bold text-white focus:border-brand focus:outline-none">
              ${periods.map((p) => `
                <option value="${escapeHtml(p.id)}" ${p.id === selectedId ? 'selected' : ''}>
                  ${escapeHtml(p.name)}${p.id === activeId ? ' (Aktif)' : ' (Arsip)'}
                </option>
              `).join('')}
            </select>
          ` : ''}

          ${canWrite ? `
            <button type="button" data-action="rec-open-new-period"
              class="px-3.5 py-2.5 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-xs sm:text-sm font-extrabold transition-colors">
              + Buat Oprec Baru
            </button>
          ` : ''}

          ${master && selectedId ? `
            <button type="button" data-action="rec-open-delete-period"
              class="px-3 py-2.5 rounded-xl bg-red-950/70 hover:bg-red-900 border border-red-700 text-red-200 text-xs font-bold transition-colors" title="Hapus Folder Oprec (Khusus Master)">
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
              class="px-5 py-2.5 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-sm font-extrabold transition-colors">
              + Buat Folder Oprec Pertama
            </button>
          ` : ''}
        </div>
      ` : `
        <!-- Tabs -->
        <div class="flex items-center gap-2 border-b border-line pb-2 overflow-x-auto">
          <button type="button" data-action="rec-tab" data-tab="applicants"
            class="px-4 py-2 rounded-xl text-xs sm:text-sm font-bold whitespace-nowrap transition-colors ${state.recruitmentTab === 'applicants' ? 'bg-brand text-slate-950' : 'bg-surface text-slate-300 hover:text-white border border-line'}">
            Pendaftar &amp; Progres
          </button>
          <button type="button" data-action="rec-tab" data-tab="settings"
            class="px-4 py-2 rounded-xl text-xs sm:text-sm font-bold whitespace-nowrap transition-colors ${state.recruitmentTab === 'settings' ? 'bg-brand text-slate-950' : 'bg-surface text-slate-300 hover:text-white border border-line'}">
            Form &amp; Pengaturan
          </button>
        </div>

        ${state.recruitmentTab === 'settings'
          ? renderFormBuilderTab({
              periodId: selectedId,
              config: state.recruitmentConfig,
              sections: state.recruitmentSections,
              isArchived,
              hasApplicants: Object.values(state.recruitmentApplicants || {}).some((a) => a && a.status !== 'deleted'),
              canWrite
            })
          : renderApplicantsTab(selectedId, isArchived, canWrite)
        }
      `}

      <!-- Modals Root -->
      <div id="rec-modal-root"></div>
    </div>
  `;

  bindRecruitmentControls();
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
      <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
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
      <div class="bg-surface border border-line rounded-2xl p-4 space-y-3">
        <div class="grid grid-cols-1 md:grid-cols-5 gap-2.5">
          <input id="rec-search" type="search" value="${escapeHtml(state.recruitmentSearch || '')}"
            placeholder="Cari nama, NIM, email..."
            class="md:col-span-2 px-3.5 py-2 rounded-xl bg-canvas border border-line text-xs sm:text-sm text-white focus:border-brand focus:outline-none" />

          <select id="rec-filter-progress" class="px-3 py-2 rounded-xl bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none">
            <option value="all" ${state.recruitmentFilterProgress === 'all' ? 'selected' : ''}>Progres: Semua</option>
            <option value="incomplete" ${state.recruitmentFilterProgress === 'incomplete' ? 'selected' : ''}>Belum lengkap</option>
            <option value="zero" ${state.recruitmentFilterProgress === 'zero' ? 'selected' : ''}>0/${activeSections.length} (Kosong)</option>
            <option value="complete" ${state.recruitmentFilterProgress === 'complete' ? 'selected' : ''}>Lengkap (${activeSections.length}/${activeSections.length})</option>
          </select>

          <select id="rec-filter-followup" class="px-3 py-2 rounded-xl bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none">
            <option value="all" ${state.recruitmentFilterFollowUp === 'all' ? 'selected' : ''}>Follow-up: Semua</option>
            <option value="none" ${state.recruitmentFilterFollowUp === 'none' ? 'selected' : ''}>Belum di-follow-up</option>
            <option value="done" ${state.recruitmentFilterFollowUp === 'done' ? 'selected' : ''}>Sudah di-follow-up</option>
          </select>

          <div class="grid grid-cols-2 gap-2">
            <select id="rec-filter-major" class="px-2.5 py-2 rounded-xl bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none">
              <option value="all">Prodi: Semua</option>
              ${majorCodes.map((m) => `<option value="${escapeHtml(m)}" ${state.recruitmentFilterMajor === m ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}
            </select>
            <select id="rec-filter-status" class="px-2.5 py-2 rounded-xl bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none">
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
              <button type="button" data-action="rec-bulk-delete"
                class="px-3 py-1.5 rounded-lg bg-red-950/70 hover:bg-red-900 border border-red-700 text-xs font-bold text-red-200">
                Hapus Draft Terpilih (${selectedSet.size})
              </button>
            ` : ''}
          </div>
        </div>
      </div>

      <!-- Table -->
      <div class="bg-surface border border-line rounded-2xl overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse text-xs">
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
                  <td colspan="8" class="p-8 text-center text-slate-400">Tidak ada pendaftar yang sesuai filter.</td>
                </tr>
              ` : pageItems.map((a) => {
                const prog = getApplicantProgressStats(a, activeSections);
                const st = statusLabels[a.status || 'draft'] || statusLabels.draft;
                const fu = a.followUp || {};
                const fuDone = fu.status === 'done';
                const hasNewProg = fuDone && typeof fu.progressAtFollowUp === 'number' && prog.done > fu.progressAtFollowUp;
                const isDupNim = Boolean(a.nim && duplicateNims.includes(String(a.nim).trim()));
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
                          <div class="flex items-center gap-1.5 flex-wrap">
                            <span class="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold">Sudah (${Number(fu.count) || 1}x)</span>
                            ${canWrite && !isArchived ? `<button type="button" data-action="rec-undo-followup" data-uid="${escapeHtml(a.uid)}" class="text-[10px] text-slate-400 hover:text-red-300 underline">Batalkan</button>` : ''}
                          </div>
                          <div class="text-[10px] text-slate-400">${escapeHtml(fu.lastBy || '')} &bull; ${escapeHtml(formatShortDate(fu.lastAt))}</div>
                          ${hasNewProg ? `<span class="inline-flex px-1.5 py-0.5 rounded bg-brand/15 border border-brand/40 text-brand-soft text-[10px] font-bold">Ada progres sejak follow-up</span>` : ''}
                        </div>
                      ` : `<span class="text-slate-500">Belum</span>`}
                    </td>
                    <td class="p-3 text-right whitespace-nowrap">
                      <div class="inline-flex items-center gap-1">
                        <button type="button" data-action="rec-open-detail" data-uid="${escapeHtml(a.uid)}"
                          class="px-2.5 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-[11px] font-bold text-white">Detail</button>
                        ${canWrite && a.phone ? `
                          <button type="button" data-action="rec-followup-wa" data-uid="${escapeHtml(a.uid)}"
                            class="px-2.5 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/45 text-[11px] font-bold text-emerald-300">WA</button>
                        ` : ''}
                        ${canWrite && a.email ? `
                          <button type="button" data-action="rec-followup-email" data-uid="${escapeHtml(a.uid)}"
                            class="px-2.5 py-1.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/45 text-[11px] font-bold text-sky-300">Email</button>
                        ` : ''}
                        ${canWrite && !isArchived && (a.status || 'draft') === 'draft' ? `
                          <button type="button" data-action="rec-delete-applicant" data-uid="${escapeHtml(a.uid)}"
                            class="px-2 py-1.5 rounded-lg bg-red-950/60 hover:bg-red-900 border border-red-800 text-[11px] font-bold text-red-300" title="Hapus pendaftar draft">Hapus</button>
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
    <div class="bg-surface border border-line rounded-xl p-3.5">
      <div class="text-[11px] text-slate-400 font-medium">${escapeHtml(label)}</div>
      <div class="text-xl font-extrabold font-mono mt-1 ${colorCls}">${val}</div>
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

  document.getElementById('rec-search')?.addEventListener('input', (e) => {
    state.recruitmentSearch = e.target.value;
    state.recruitmentPage = 1;
    renderRecruitmentView();
    const inp = document.getElementById('rec-search');
    if (inp) {
      inp.focus();
      inp.setSelectionRange(inp.value.length, inp.value.length);
    }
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
}

// ==================== MODALS: CREATE PERIOD, DELETE PERIOD, APPLICANT DETAIL ====================
function openCreatePeriodModal() {
  const root = document.getElementById('rec-modal-root');
  if (!root) return;
  const suggestedNum = suggestNextGenNumber();
  const prevId = state.recruitmentActivePeriodId || getSortedPeriods()[0]?.id || '';
  const prevName = prevId ? (state.recruitmentPeriodList?.[prevId]?.name || prevId) : '';

  root.innerHTML = `
    <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-4">
      <div class="bg-surface border border-line-strong rounded-2xl w-full max-w-md p-5 space-y-4 shadow-2xl">
        <div class="flex items-center justify-between">
          <h3 class="text-base font-extrabold text-white">Buat Folder Oprec Baru</h3>
          <button type="button" data-action="rec-close-modal" class="text-slate-400 hover:text-white text-lg font-bold px-1">&times;</button>
        </div>
        <div class="space-y-3">
          <div>
            <label for="rec-new-gen" class="block text-xs font-bold text-slate-300 mb-1">Generasi (Gen)</label>
            <input id="rec-new-gen" type="text" value="Gen ${suggestedNum}" maxlength="24"
              class="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-line text-sm text-white focus:border-brand focus:outline-none" />
            <p class="text-[11px] text-slate-400 mt-1">Nama folder otomatis: <strong class="text-white">Oprec {Gen}</strong>. Folder baru dibuat dalam status <strong>Ditutup</strong>.</p>
          </div>
          ${prevName ? `
            <div class="p-3 rounded-xl bg-sky-500/10 border border-sky-400/35 text-xs text-sky-200">
              Struktur form, aspek rubrik, dan template WA/Email akan disalin dari <strong>${escapeHtml(prevName)}</strong>. Folder aktif sebelumnya otomatis menjadi arsip read-only.
            </div>
          ` : `
            <div class="p-3 rounded-xl bg-emerald-500/10 border border-emerald-400/35 text-xs text-emerald-200">
              Folder pertama akan menggunakan template form standar Camvis (Data Diri, CV &amp; Foto, Motivasi &amp; Esai, Product Knowledge).
            </div>
          `}
        </div>
        <div class="flex justify-end gap-2 pt-2">
          <button type="button" data-action="rec-close-modal" class="px-3.5 py-2 rounded-xl bg-elevated border border-line text-xs font-bold text-slate-300">Batal</button>
          <button type="button" data-action="rec-submit-new-period" class="px-4 py-2 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold">Buat Folder</button>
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
    <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-4">
      <div class="bg-surface border border-red-700 rounded-2xl w-full max-w-md p-5 space-y-4 shadow-2xl">
        <div class="flex items-center justify-between">
          <h3 class="text-base font-extrabold text-red-300">Hapus Folder Oprec</h3>
          <button type="button" data-action="rec-close-modal" class="text-slate-400 hover:text-white text-lg font-bold px-1">&times;</button>
        </div>
        <div class="space-y-3 text-xs text-slate-300 leading-relaxed">
          <p>Aksi ini menghapus permanen seluruh data pendaftar, jawaban form, dan foto di folder <strong class="text-white">${escapeHtml(meta.name)}</strong>. Pastikan kamu sudah melakukan backup / export Excel terlebih dahulu.</p>
          <div>
            <label for="rec-del-confirm-input" class="block font-bold text-slate-200 mb-1">Ketik <span class="text-red-300 font-mono">${escapeHtml(meta.name)}</span> untuk konfirmasi:</label>
            <input id="rec-del-confirm-input" type="text" placeholder="${escapeHtml(meta.name)}"
              class="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-red-800 text-sm text-white focus:border-red-500 focus:outline-none" />
          </div>
        </div>
        <div class="flex justify-end gap-2 pt-2">
          <button type="button" data-action="rec-close-modal" class="px-3.5 py-2 rounded-xl bg-elevated border border-line text-xs font-bold text-slate-300">Batal</button>
          <button type="button" data-action="rec-submit-delete-period" class="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-extrabold">Hapus Permanen</button>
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
    <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-3 sm:p-5 overflow-y-auto">
      <div class="bg-surface border border-line-strong rounded-2xl w-full max-w-3xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        <div class="p-4 sm:p-5 border-b border-line flex items-center justify-between gap-3">
          <div class="flex items-center gap-3 min-w-0">
            <div class="w-12 h-12 rounded-xl bg-canvas border border-line overflow-hidden shrink-0 flex items-center justify-center">
              ${detailCache.photo ? `<img src="${escapeHtml(detailCache.photo)}" alt="Foto" class="w-full h-full object-cover" />` : `<span class="text-xs text-slate-500">Foto</span>`}
            </div>
            <div class="min-w-0">
              <h3 class="text-base sm:text-lg font-extrabold text-white truncate">${escapeHtml(app.fullName || app.email || 'Detail Pendaftar')}</h3>
              <p class="text-xs text-slate-400 truncate">${escapeHtml(app.email || '')} &bull; NIM: ${escapeHtml(app.nim || '-')} &bull; Prodi: ${escapeHtml(app.major || '-')}</p>
            </div>
          </div>
          <button type="button" data-action="rec-close-modal" class="text-slate-400 hover:text-white text-xl font-bold px-2">&times;</button>
        </div>

        <div class="p-4 sm:p-5 overflow-y-auto space-y-5 flex-1 text-xs">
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

async function handleRecruitmentAction(action, actionEl) {
  if (!canAccessRecruitment()) return;

  try {
    if (action === 'rec-tab') {
      state.recruitmentTab = actionEl.dataset.tab || 'applicants';
      renderRecruitmentView();
      return;
    }

    if (action === 'rec-page') {
      state.recruitmentPage = Number(actionEl.dataset.page) || 1;
      renderRecruitmentView();
      return;
    }

    if (action === 'rec-close-modal') {
      detailCache = null;
      const root = document.getElementById('rec-modal-root');
      if (root) root.innerHTML = '';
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
      document.getElementById('rec-modal-root').innerHTML = '';
      state.recruitmentSelectedPeriodId = null;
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
      window.open(`https://wa.me/${encodeURIComponent(app.phone)}?text=${encodeURIComponent(msg)}`, '_blank', 'noopener');
      await recordFollowUp(uid, 'wa');
      showToast('Ditandai Sudah di-Follow Up (WA).', 'success');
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
      window.open(`mailto:${encodeURIComponent(app.email)}?subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(body)}`, '_blank');
      await recordFollowUp(uid, 'email');
      showToast('Ditandai Sudah di-Follow Up (Email).', 'success');
      return;
    }

    if (action === 'rec-bulk-email') {
      if (!canManageRecruitment()) return;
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
      window.open(`mailto:?bcc=${encodeURIComponent(emails.join(','))}&subject=${encodeURIComponent(subj)}&body=${encodeURIComponent(body)}`, '_blank');
      showToast(`Membuka email BCC untuk ${emails.length} pendaftar.`, 'info');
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
    }
  } catch (err) {
    handleWriteError(err, 'Gagal memproses aksi Recruitment');
  }
}

export {
  ensureRecruitmentSubscribed,
  handleRecruitmentAction,
  renderRecruitmentView,
  unsubscribeRecruitmentData
};
