import { db, onValue, ref, set, update } from './firebase.js';
import {
  computeApplicantProgress,
  getSortedFields,
  getSortedSections
} from './form-builder.js';
import { normalizePhone62 } from './login-page.js';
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

let periodMeta = null;
let liveActivePeriodId = null;
let applicantResults = {};
let autosaveTimer = null;
let countdownInterval = null;
let lastSavedAt = 0;
let autoSubmitInFlight = false;

function unsubscribeApplicantData() {
  if (Array.isArray(state.applicantUnsubs)) {
    state.applicantUnsubs.forEach((u) => {
      try { if (typeof u === 'function') u(); } catch (_) {}
    });
  }
  state.applicantUnsubs = [];
  clearTimeout(autosaveTimer);
  clearInterval(countdownInterval);
  countdownInterval = null;
  periodMeta = null;
  liveActivePeriodId = null;
  applicantResults = {};
  autoSubmitInFlight = false;
}

function subscribeApplicantData(periodId, uid) {
  unsubscribeApplicantData();
  if (!periodId || !uid) return;

  let lastKnownExpired = false;

  const rerender = ({ fromForm = false } = {}) => {
    if (!state.isApplicant || state.view !== 'apply') return;
    if (state.applicantActiveSectionId) {
      const container = document.getElementById('view-apply');
      const mountedSec = container?.dataset?.activeSection || '';
      const mountedEditable = container?.dataset?.editable === '1';
      const mountedVer = container?.dataset?.formVersion || '';
      const curEditable = isApplicantEditable();
      const curVer = String(Number(state.applicantConfig?.formVersion) || 1);
      if (mountedSec === state.applicantActiveSectionId && mountedEditable === curEditable && mountedVer === curVer) {
        updateSectionCompletionBadge();
        return;
      }
      if (fromForm) return;
    }
    renderApplicantPortalView({ force: true });
  };

  const unsubs = [
    onValue(ref(db, 'recruitment/activePeriodId'), (snap) => {
      liveActivePeriodId = snap.val() || null;
      rerender();
    }),
    onValue(ref(db, `recruitment/periodList/${periodId}`), (snap) => {
      periodMeta = snap.val() || null;
      rerender();
    }),
    onValue(ref(db, `recruitment/periods/${periodId}/config`), (snap) => {
      state.applicantConfig = snap.val() || {};
      rerender();
    }),
    onValue(ref(db, `recruitment/periods/${periodId}/sections`), (snap) => {
      state.applicantSections = snap.val() || {};
      rerender();
    }),
    onValue(ref(db, `recruitment/periods/${periodId}/applicants/${uid}`), (snap) => {
      const val = snap.val();
      state.applicantData = val || null;
      if (val && val.status === 'deleted') {
        showToast('Pendaftaran kamu telah dihapus. Hubungi tim Camvis.', 'error');
        window.location.reload();
        return;
      }
      rerender();
    }),
    onValue(ref(db, `recruitment/periods/${periodId}/forms/${uid}`), (snap) => {
      const active = document.activeElement;
      const isEditing = Boolean(active && document.getElementById('view-apply')?.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName));
      // Do not overwrite local unsaved draft while typing or waiting for debounced autosave
      if (!isEditing && !autosaveTimer) {
        state.applicantForms = snap.val() || {};
        rerender({ fromForm: true });
      }
    }),
    onValue(ref(db, `recruitment/periods/${periodId}/photos/${uid}`), (snap) => {
      state.applicantPhoto = snap.val() || '';
      rerender();
    }),
    onValue(ref(db, `recruitment/periods/${periodId}/results/${uid}`), (snap) => {
      applicantResults = snap.val() || {};
      rerender();
    })
  ];

  state.applicantUnsubs = unsubs;

  countdownInterval = setInterval(() => {
    const closeAt = Number(state.applicantConfig?.closeAt) || 0;
    const el = document.getElementById('apply-deadline-countdown');
    if (el && closeAt) {
      el.textContent = formatCountdownText(closeAt);
    }
    if (closeAt && serverNow() >= closeAt && !lastKnownExpired) {
      lastKnownExpired = true;
      renderApplicantPortalView({ force: true });
    }
    const schedCard = document.getElementById('apply-active-schedule-card');
    const schedEndMs = Number(schedCard?.dataset?.slotEndMs) || 0;
    if (schedEndMs && serverNow() >= schedEndMs) {
      renderApplicantPortalView({ force: true });
    }
  }, 1000);
}

function isApplicantSubmitted() {
  return Boolean(Number(state.applicantData?.submittedAt) > 0);
}

function isApplicantEditable() {
  const cfg = state.applicantConfig || {};
  const app = state.applicantData || {};
  if (!state.applicantPeriodId) return false;
  if (liveActivePeriodId && liveActivePeriodId !== state.applicantPeriodId) return false;
  if (cfg.isOpen !== true) return false;
  if (cfg.closeAt && serverNow() >= Number(cfg.closeAt)) return false;
  if ((app.status || 'draft') !== 'draft') return false;
  if (isApplicantSubmitted()) return false;
  return true;
}

function isApplicantProgress100(sections, liveProgress) {
  const activeSections = Array.isArray(sections) ? sections : getSortedSections(state.applicantSections, false);
  if (activeSections.length === 0) return false;
  const completedMap = liveProgress?.completed || {};
  return activeSections.every((s) => completedMap[s.id] === true);
}

function formatSubmittedTimestamp(ts) {
  const num = Number(ts) || 0;
  if (!num) return '';
  try {
    return new Date(num).toLocaleString('id-ID', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch (_) {
    return '';
  }
}

async function submitApplicantForm() {
  if (!isApplicantEditable() || isApplicantSubmitted()) {
    showToast('Formulir sudah terkunci atau tidak dapat di-submit.', 'warning');
    return;
  }
  const periodId = state.applicantPeriodId;
  const uid = state.user?.uid;
  if (!periodId || !uid) return;

  const sections = getSortedSections(state.applicantSections, false);
  const formVersion = Number(state.applicantConfig?.formVersion) || 1;
  const liveProgress = computeApplicantProgress(
    state.applicantSections,
    state.applicantForms,
    state.applicantPhoto,
    formVersion
  );

  if (!isApplicantProgress100(sections, liveProgress)) {
    showToast('Lengkapi seluruh sub-folder pendaftaran hingga 100% terlebih dahulu.', 'warning');
    renderApplicantPortalView({ force: true });
    return;
  }

  clearTimeout(autosaveTimer);
  autosaveTimer = null;

  try {
    const now = serverNow();
    const baseApp = `recruitment/periods/${periodId}/applicants/${uid}`;
    await update(ref(db), {
      [`${baseApp}/submittedAt`]: now,
      [`${baseApp}/lastActiveAt`]: now,
      [`${baseApp}/progress`]: liveProgress
    });
    state.applicantData = {
      ...(state.applicantData || {}),
      submittedAt: now,
      lastActiveAt: now,
      progress: liveProgress
    };
    state.applicantActiveSectionId = null;
    showToast('Formulir berhasil di-submit dan dikunci! Silakan tunggu pengumuman.', 'success');
    renderApplicantPortalView({ force: true });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (err) {
    handleWriteError(err, 'Gagal men-submit formulir pendaftaran');
  }
}

async function autoSubmitClosedCompleteApplicant() {
  if (autoSubmitInFlight || isApplicantSubmitted()) return;
  const periodId = state.applicantPeriodId;
  const uid = state.user?.uid;
  const app = state.applicantData;
  if (!periodId || !uid || !app || (app.status || 'draft') !== 'draft') return;

  const sections = getSortedSections(state.applicantSections, false);
  const formVersion = Number(state.applicantConfig?.formVersion) || 1;
  const liveProgress = computeApplicantProgress(
    state.applicantSections,
    state.applicantForms,
    state.applicantPhoto,
    formVersion
  );
  if (!isApplicantProgress100(sections, liveProgress)) return;

  autoSubmitInFlight = true;
  try {
    const now = serverNow();
    await update(ref(db), {
      [`recruitment/periods/${periodId}/applicants/${uid}/submittedAt`]: now
    });
    state.applicantData = {
      ...(state.applicantData || {}),
      submittedAt: now
    };
  } catch (err) {
    console.warn('Auto-submit saat form ditutup gagal menulis ke RTDB:', err?.code || err?.message || err);
  } finally {
    autoSubmitInFlight = false;
  }
}

function formatCountdownText(closeAt) {
  if (!closeAt) return 'Tidak ada batas waktu';
  const diff = Number(closeAt) - serverNow();
  if (diff <= 0) return 'Waktu pendaftaran telah berakhir';
  const totalSec = Math.floor(diff / 1000);
  const days = Math.floor(totalSec / 86400);
  const hrs = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return days > 0 ? `${days} hari ${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
}

function extractMajorCode(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  const m = s.match(/^([A-Z]{2,5})\s*-/);
  return m ? m[1] : s.slice(0, 40);
}

async function saveSectionAnswers(sectionId, answers, { silent = true } = {}) {
  if (!isApplicantEditable()) return;
  const periodId = state.applicantPeriodId;
  const uid = state.user?.uid;
  if (!periodId || !uid || !sectionId) return;

  state.applicantSaving = true;
  updateSaveIndicator('Menyimpan...');

  try {
    const now = serverNow();
    // Update local cache first
    state.applicantForms = {
      ...(state.applicantForms || {}),
      [sectionId]: { answers, updatedAt: now }
    };

    const formVersion = Number(state.applicantConfig?.formVersion) || 1;
    const progress = computeApplicantProgress(
      state.applicantSections,
      state.applicantForms,
      state.applicantPhoto,
      formVersion
    );

    // Build summary fields from systemKey fields across all active sections
    const summaryPatch = {};
    const allSecs = getSortedSections(state.applicantSections, false);
    allSecs.forEach((sec) => {
      const secAns = state.applicantForms?.[sec.id]?.answers || {};
      getSortedFields(sec, false).forEach((f) => {
        if (!f.systemKey) return;
        const raw = secAns[f.id];
        if (f.systemKey === 'fullName' && typeof raw === 'string') {
          summaryPatch.fullName = raw.trim().slice(0, 120);
        } else if (f.systemKey === 'nim' && typeof raw === 'string') {
          summaryPatch.nim = raw.trim().slice(0, 40);
        } else if (f.systemKey === 'major' && typeof raw === 'string') {
          summaryPatch.major = extractMajorCode(raw);
        } else if (f.systemKey === 'phone' && typeof raw === 'string') {
          const norm = normalizePhone62(raw);
          if (norm) summaryPatch.phone = norm;
        }
      });
    });

    // Write form answers + allowed applicant summary fields (never touching locked status/followUp/eliminatedAt)
    const baseApp = `recruitment/periods/${periodId}/applicants/${uid}`;
    const multiPatch = {
      [`recruitment/periods/${periodId}/forms/${uid}/${sectionId}`]: {
        answers,
        updatedAt: now
      },
      [`${baseApp}/lastActiveAt`]: now,
      [`${baseApp}/progress`]: progress
    };
    Object.entries(summaryPatch).forEach(([k, v]) => {
      multiPatch[`${baseApp}/${k}`] = v;
    });

    await update(ref(db), multiPatch);
    lastSavedAt = Date.now();
    updateSaveIndicator('Tersimpan otomatis');
    if (!silent) showToast('Jawaban berhasil disimpan.', 'success');
  } catch (err) {
    updateSaveIndicator('Gagal menyimpan');
    handleWriteError(err, 'Gagal menyimpan jawaban form');
  } finally {
    state.applicantSaving = false;
  }
}

function updateSaveIndicator(text) {
  const el = document.getElementById('apply-save-status');
  if (el) el.textContent = text;
}

function updateSectionCompletionBadge() {
  const badgeEl = document.getElementById('apply-sec-complete-badge');
  if (!badgeEl || !state.applicantActiveSectionId) return;
  const formVersion = Number(state.applicantConfig?.formVersion) || 1;
  const liveProgress = computeApplicantProgress(state.applicantSections, state.applicantForms, state.applicantPhoto, formVersion);
  const done = liveProgress.completed?.[state.applicantActiveSectionId] === true;
  badgeEl.classList.toggle('d-none', !done);
}

function renderApplicantPortalView({ force = false } = {}) {
  const el = document.getElementById('view-apply');
  if (!el || !state.isApplicant) return;
  el.classList.remove('d-none');

  const cfg = state.applicantConfig || {};
  const app = state.applicantData || {};
  const sections = getSortedSections(state.applicantSections, false);
  const isSubmitted = isApplicantSubmitted();
  const editable = isApplicantEditable();
  const isFormOpen = cfg.isOpen === true && (!cfg.closeAt || serverNow() < Number(cfg.closeAt));
  const formVersion = Number(cfg.formVersion) || 1;
  const liveProgress = computeApplicantProgress(state.applicantSections, state.applicantForms, state.applicantPhoto, formVersion);
  const completedMap = liveProgress.completed || {};
  const completedCount = sections.filter((s) => completedMap[s.id] === true).length;
  const totalCount = sections.length;
  const pct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;
  const isComplete100 = isApplicantProgress100(sections, liveProgress);
  const periodName = periodMeta?.name || `Open Recruitment ${periodMeta?.gen || ''}`.trim();
  const isClosed = !isFormOpen;
  const shouldAutoSubmit = !isSubmitted && isClosed && isComplete100 && Boolean(state.applicantData);
  if (shouldAutoSubmit) {
    autoSubmitClosedCompleteApplicant();
  }
  const showPostSubmitView = isSubmitted || shouldAutoSubmit;

  const statusBanner = renderApplicantStatusBanner(app.status, editable, isFormOpen, showPostSubmitView, isComplete100);

  if (showPostSubmitView) {
    state.applicantActiveSectionId = null;
    el.dataset.activeSection = '';
    el.dataset.editable = '0';
    el.dataset.formVersion = String(formVersion);

    const submittedAtLabel = formatSubmittedTimestamp(app.submittedAt);
    const photoSrc = state.applicantPhoto || '';
    const metaLine = [app.nim, app.major].filter(Boolean).join(' • ');

    el.innerHTML = `
      <div class="max-w-3xl mx-auto space-y-5 pb-10">
        <!-- Locked Post-Submit Header Card -->
        <div class="bg-surface border border-emerald-500/40 rounded-2xl p-5 sm:p-6 space-y-4">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div class="flex flex-wrap items-center gap-2 mb-1">
                <span class="px-2.5 py-0.5 rounded-full text-[11px] font-extrabold uppercase tracking-wider bg-brand/15 text-brand-soft border border-brand/30">Open Recruitment</span>
                <span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-extrabold bg-emerald-500/15 border border-emerald-500/40 text-emerald-300">
                  <span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
                  Form Terkunci &amp; Disubmit
                </span>
              </div>
              <h1 class="text-2xl sm:text-3xl font-extrabold text-white tracking-tight mt-0.5">${escapeHtml(periodName)}</h1>
              <p class="text-xs sm:text-sm text-slate-400 mt-1">
                Halo, <span class="text-white font-semibold">${escapeHtml(app.fullName || state.user?.email || 'Calon PIC')}</span>! Data pendaftaran kamu sudah dikunci dan tidak dapat diubah lagi.
              </p>
            </div>
            ${submittedAtLabel ? `
              <div class="text-right text-[11px] text-slate-400 font-mono">
                <div class="uppercase tracking-wider text-[10px] text-slate-500 font-bold">Waktu Submit</div>
                <div class="text-slate-200 font-semibold mt-0.5">${escapeHtml(submittedAtLabel)}</div>
              </div>
            ` : ''}
          </div>
        </div>

        ${statusBanner}
        ${renderApplicantScheduleCards()}

        <!-- CV Access Card (View / Download PDF) -->
        <div class="bg-surface border border-line rounded-2xl p-5 sm:p-6 space-y-4">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div class="flex items-center gap-4 min-w-0">
              <div class="w-16 h-16 rounded-2xl bg-canvas border border-line overflow-hidden flex items-center justify-center shrink-0">
                ${photoSrc
                  ? `<img src="${escapeHtml(photoSrc)}" alt="Pas Foto" class="w-full h-full object-cover" />`
                  : `<span class="text-[10px] text-slate-500 text-center px-1">Pas Foto</span>`
                }
              </div>
              <div class="min-w-0">
                <div class="text-[11px] font-bold uppercase tracking-wider text-brand">CV Pendaftar</div>
                <h2 class="text-base sm:text-lg font-extrabold text-white truncate">${escapeHtml(app.fullName || state.user?.email || 'Calon PIC')}</h2>
                ${metaLine ? `<div class="text-xs text-slate-400 truncate">${escapeHtml(metaLine)}</div>` : ''}
                ${app.email ? `<div class="text-[11px] text-slate-400 truncate">${escapeHtml(app.email)}</div>` : ''}
              </div>
            </div>
            <div class="flex flex-wrap items-center gap-2.5 shrink-0">
              <button type="button" data-action="apply-preview-cv"
                class="px-4 py-2.5 rounded-xl bg-elevated hover:bg-slate-700 border border-brand/45 text-xs font-bold text-brand-soft transition-colors">
                Lihat CV
              </button>
              <button type="button" data-action="apply-download-cv"
                class="px-4 py-2.5 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
                Unduh CV (PDF)
              </button>
            </div>
          </div>
          <p class="text-[11px] text-slate-400 pt-3 border-t border-line/60">
            Kamu dapat melihat atau mengunduh salinan CV kapan saja sambil menunggu hasil pengumuman seleksi di halaman ini.
          </p>
        </div>
      </div>
    `;
    return;
  }

  const isClosedIncomplete = isClosed && !isComplete100 && totalCount > 0;
  const progressTextCls = isClosedIncomplete ? 'text-red-400' : (isComplete100 ? 'text-emerald-400' : 'text-brand');
  const progressBarCls = isClosedIncomplete ? 'bg-red-500' : (isComplete100 ? 'bg-emerald-400' : 'bg-brand');

  if (state.applicantActiveSectionId) {
    const activeSec = sections.find((s) => s.id === state.applicantActiveSectionId);
    if (activeSec) {
      if (
        !force
        && el.dataset.activeSection === activeSec.id
        && el.dataset.editable === (editable ? '1' : '0')
        && el.dataset.formVersion === String(formVersion)
        && el.children.length > 0
      ) {
        updateSectionCompletionBadge();
        return;
      }
      el.dataset.activeSection = activeSec.id;
      el.dataset.editable = editable ? '1' : '0';
      el.dataset.formVersion = String(formVersion);
      el.innerHTML = renderSectionFormView({
        periodName,
        sec: activeSec,
        sections,
        editable,
        completedMap
      });
      bindSectionFormEvents(activeSec, editable);
      return;
    }
    state.applicantActiveSectionId = null;
  }

  el.dataset.activeSection = '';
  el.dataset.editable = editable ? '1' : '0';
  el.dataset.formVersion = String(formVersion);

  el.innerHTML = `
    <div class="max-w-4xl mx-auto space-y-6 pb-10">
      <!-- Header Card -->
      <div class="bg-surface border border-line rounded-2xl p-5 sm:p-6 space-y-4">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div class="flex items-center gap-2 mb-1">
              <span class="px-2.5 py-0.5 rounded-full text-[11px] font-extrabold uppercase tracking-wider bg-brand/15 text-brand-soft border border-brand/30">Open Recruitment</span>
              <span class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Panel Pendaftar</span>
            </div>
            <h1 class="text-2xl sm:text-3xl font-extrabold text-white tracking-tight mt-0.5">${escapeHtml(periodName)}</h1>
            <p class="text-xs sm:text-sm text-slate-400 mt-1">
              Halo, <span class="text-white font-semibold">${escapeHtml(app.fullName || state.user?.email || 'Calon PIC')}</span>! Lengkapi seluruh sub-folder di bawah ini sebelum batas waktu berakhir.
            </p>
          </div>
          <div class="flex flex-col items-end gap-1.5">
            <span class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold ${isFormOpen ? 'bg-emerald-500/15 border border-emerald-500/40 text-emerald-300' : 'bg-slate-700/70 border border-line text-slate-300'}">
              <span class="w-2 h-2 rounded-full ${isFormOpen ? 'bg-emerald-400' : 'bg-slate-400'}"></span>
              ${isFormOpen ? 'Form Dibuka' : 'Form Ditutup'}
            </span>
            ${cfg.closeAt ? `
              <div class="text-[11px] text-amber-300 font-mono font-semibold">
                Sisa waktu: <span id="apply-deadline-countdown">${escapeHtml(formatCountdownText(cfg.closeAt))}</span>
              </div>
            ` : ''}
            <button type="button" data-action="apply-preview-cv"
              class="mt-1 px-3.5 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-brand/45 text-xs font-bold text-brand-soft transition-colors">
              Preview CV
            </button>
          </div>
        </div>

        <!-- Progress Bar -->
        <div class="space-y-1.5 pt-1">
          <div class="flex items-center justify-between text-xs">
            <span class="font-bold text-slate-300">Progres Pengisian</span>
            <span class="font-mono font-extrabold ${progressTextCls}">${completedCount}/${totalCount} sub-folder (${pct}%)</span>
          </div>
          <div class="h-2.5 w-full rounded-full bg-canvas border border-line overflow-hidden">
            <div class="h-full rounded-full ${progressBarCls} transition-all duration-300" style="width: ${pct}%"></div>
          </div>
        </div>
      </div>

      ${statusBanner}
      ${renderApplicantScheduleCards()}

      <!-- Sub-Folder Cards -->
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
        ${sections.length === 0 ? `
          <div class="sm:col-span-2 bg-surface border border-line rounded-2xl p-8 text-center text-sm text-slate-400">
            Memuat struktur formulir pendaftaran...
          </div>
        ` : sections.map((sec, idx) => {
          const done = completedMap[sec.id] === true;
          const fieldCount = getSortedFields(sec, false).length;
          return `
            <button type="button" data-action="apply-open-section" data-sec-id="${escapeHtml(sec.id)}"
              class="text-left group bg-surface hover:bg-elevated/80 border ${done ? 'border-emerald-500/45' : 'border-line hover:border-brand/60'} rounded-2xl p-5 flex flex-col justify-between gap-4 transition-all">
              <div class="space-y-2">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-mono text-[11px] font-bold px-2 py-0.5 rounded-md bg-canvas border border-line text-slate-400">Bagian ${idx + 1}</span>
                  ${done
                    ? `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-[11px] font-bold text-emerald-300">&#10003; Lengkap</span>`
                    : `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-500/12 border border-amber-500/35 text-[11px] font-bold text-amber-300">Belum lengkap</span>`
                  }
                </div>
                <h2 class="text-base font-extrabold text-white group-hover:text-brand-soft transition-colors">${escapeHtml(sec.title)}</h2>
                ${sec.description ? `<p class="text-xs text-slate-400 leading-relaxed">${escapeHtml(sec.description)}</p>` : ''}
              </div>
              <div class="flex items-center justify-between pt-2 border-t border-line/60 text-xs">
                <span class="text-slate-400">${fieldCount} pertanyaan</span>
                <span class="font-bold text-brand group-hover:translate-x-0.5 transition-transform">${editable ? (done ? 'Lihat / Edit &rarr;' : 'Isi Sekarang &rarr;') : 'Lihat Jawaban &rarr;'}</span>
              </div>
            </button>
          `;
        }).join('')}
      </div>

      ${editable && isComplete100 ? `
        <!-- Submit Form CTA (shown only at 100% completion) -->
        <div id="apply-submit-card" class="bg-surface border border-emerald-500/45 rounded-2xl p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div class="space-y-1">
            <div class="inline-flex items-center gap-1.5 text-xs font-extrabold uppercase tracking-wider text-emerald-300">
              <span>&#10003;</span>
              <span>Seluruh Sub-Folder Lengkap (100%)</span>
            </div>
            <p class="text-xs sm:text-sm text-slate-300 leading-relaxed">
              Periksa kembali seluruh isian dan Preview CV kamu. Setelah menekan <strong>Submit Form</strong>, data akan dikunci dan tidak dapat diubah lagi.
            </p>
          </div>
          <button type="button" id="btn-apply-submit-form" data-action="apply-submit-form"
            class="shrink-0 px-5 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-extrabold tracking-wide transition-colors shadow-sm">
            Submit Form
          </button>
        </div>
      ` : ''}
    </div>
  `;
}

function parseSlotEndMs(dateStr, endTimeStr) {
  if (!dateStr || typeof dateStr !== 'string') return 0;
  const dParts = dateStr.trim().split('-').map(Number);
  if (dParts.length !== 3 || dParts.some((n) => !Number.isFinite(n))) return 0;
  let hh = 23;
  let mm = 59;
  if (endTimeStr && typeof endTimeStr === 'string' && endTimeStr.includes(':')) {
    const tParts = endTimeStr.trim().split(':').map(Number);
    if (tParts.length >= 2 && Number.isFinite(tParts[0]) && Number.isFinite(tParts[1])) {
      hh = tParts[0];
      mm = tParts[1];
    }
  }
  return new Date(dParts[0], dParts[1] - 1, dParts[2], hh, mm, 59, 999).getTime();
}

function getAnnouncedStageDecisions() {
  return Object.entries(applicantResults || {}).filter(([, val]) => val === 'pass' || val === 'fail');
}

function renderApplicantScheduleCards() {
  const published = applicantResults?.publishedSchedules;
  if (!published || typeof published !== 'object') return '';

  const decisions = getAnnouncedStageDecisions();
  if (applicantResults?.final === 'pass' || decisions.some(([, v]) => v === 'fail')) return '';

  const now = serverNow();
  const upcoming = Object.entries(published)
    .map(([stage, slot]) => ({
      stage,
      slot,
      endMs: parseSlotEndMs(slot?.date, slot?.end)
    }))
    .filter(({ stage, slot, endMs }) => {
      if (!slot || typeof slot !== 'object' || !slot.date) return false;
      if (applicantResults?.[stage] === 'pass' || applicantResults?.[stage] === 'fail') return false;
      return endMs > now;
    })
    .sort((a, b) => (Number(b.slot.publishedAt) || 0) - (Number(a.slot.publishedAt) || 0));

  if (upcoming.length === 0) return '';
  const active = upcoming[0];
  const slot = active.slot;
  const stageLabel = slot.stageLabel || applicantResults?.stageLabels?.[active.stage] || active.stage;

  return `
    <div id="apply-active-schedule-card" data-slot-end-ms="${active.endMs}" class="bg-surface border border-brand/40 rounded-2xl p-5 space-y-3">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-sm sm:text-base font-extrabold text-white">Jadwal Seleksi Kamu</h2>
        <span class="text-[11px] font-bold text-brand-soft">${escapeHtml(stageLabel)}</span>
      </div>
      <div class="p-3.5 rounded-xl bg-canvas border border-line space-y-1 text-xs">
        <div class="text-[11px] font-extrabold uppercase tracking-wider text-brand">${escapeHtml(stageLabel)}</div>
        <div class="font-bold text-white">${escapeHtml(formatScheduleDateId(slot.date))} &bull; ${escapeHtml(formatScheduleTimeRange(slot.start, slot.end))}</div>
        <div class="text-slate-300">Lokasi: <strong>${escapeHtml(slot.location || '-')}</strong></div>
      </div>
    </div>
  `;
}

function renderApplicantStatusBanner(status, editable, isFormOpen, isSubmitted = false, isComplete100 = false) {
  const decisions = getAnnouncedStageDecisions();
  const hasAnnouncedFail = decisions.some(([, v]) => v === 'fail');
  const hasAnnouncedFinalPass = applicantResults?.final === 'pass';

  if (hasAnnouncedFinalPass) {
    const rawGen = periodMeta?.genNumber || periodMeta?.gen || '';
    const genStr = String(rawGen).trim();
    const genLabel = genStr
      ? (/^gen\s+/i.test(genStr) ? genStr : `Gen ${genStr}`)
      : '';
    const welcomeTitle = genLabel
      ? `Selamat, Anda sudah menjadi anggota Camvis ${genLabel}!`
      : 'Selamat, Anda sudah menjadi anggota Camvis!';
    const customDesc = String(state.applicantConfig?.finalPassMessage || '').trim();
    const descText = customDesc || 'Tim Camvis akan segera mengaktifkan akun kamu menjadi akun Member. Pada login berikutnya setelah aktivasi, kamu akan otomatis masuk ke Portal Member.';
    return `
      <div class="p-4 rounded-2xl bg-emerald-500/12 border border-emerald-400/45 text-xs sm:text-sm text-emerald-200 leading-relaxed">
        <div class="font-bold text-emerald-100 mb-1">${escapeHtml(welcomeTitle)}</div>
        <div>${escapeHtml(descText).replace(/\n/g, '<br/>')}</div>
      </div>
    `;
  }
  if (hasAnnouncedFail) {
    return `
      <div class="p-4 rounded-2xl bg-surface border border-line-strong text-xs sm:text-sm text-slate-300 leading-relaxed">
        <div class="font-bold text-white mb-1">Terima kasih atas partisipasimu</div>
        Mohon maaf, kamu belum dapat melanjutkan ke tahap berikutnya pada periode ini.${isSubmitted ? ' Kamu tetap dapat melihat atau mengunduh salinan CV kamu di bawah ini.' : ' Kamu tetap dapat melihat kembali isian formulirmu dalam mode baca (read-only).'}
      </div>
    `;
  }
  const latestPass = applicantResults?.latestDecision === 'pass'
    ? (applicantResults.latestLabel || applicantResults?.stageLabels?.[applicantResults.latestStage] || '')
    : '';
  const anyStagePass = !latestPass ? decisions.find(([k, v]) => k !== 'final' && v === 'pass') : null;
  if (latestPass || anyStagePass) {
    const label = latestPass || applicantResults?.stageLabels?.[anyStagePass[0]] || anyStagePass[0];
    return `
      <div class="p-4 rounded-2xl bg-emerald-500/12 border border-emerald-400/40 text-xs sm:text-sm text-emerald-200 leading-relaxed">
        <div class="font-bold text-emerald-100 mb-1">Selamat! Kamu lolos tahap ${escapeHtml(label)}.</div>
        Pantau informasi dan jadwal tahap berikutnya dari tim Camvis di halaman ini.
      </div>
    `;
  }
  if (status === 'in_selection' || status === 'passed' || status === 'eliminated') {
    return `
      <div class="camvis-post-submit-banner p-4 rounded-2xl bg-sky-500/12 border border-sky-400/40 text-xs sm:text-sm text-sky-200 leading-relaxed">
        <div class="font-bold text-sky-100 mb-1">Menunggu Pengumuman Seleksi</div>
        Pendaftaran kamu sudah masuk <strong>tahap seleksi</strong>. Pantau pengumuman dan jadwal tahap selanjutnya dari tim Camvis di halaman ini.
      </div>
    `;
  }
  if (isSubmitted) {
    return `
      <div class="camvis-post-submit-banner p-4 sm:p-5 rounded-2xl bg-sky-500/12 border border-sky-400/40 text-xs sm:text-sm text-sky-200 leading-relaxed">
        <div class="font-bold text-sky-100 mb-1">Menunggu Pengumuman</div>
        Formulir pendaftaran kamu telah berhasil di-submit dan dikunci. Tim Camvis akan meninjau berkas kamu — pantau halaman ini secara berkala untuk informasi pengumuman dan jadwal seleksi berikutnya.
      </div>
    `;
  }
  if (!editable && !isFormOpen && !isComplete100) {
    return `
      <div id="apply-closed-incomplete-banner" class="p-4 sm:p-5 rounded-2xl bg-red-500/15 border border-red-500/45 text-xs sm:text-sm text-red-200 leading-relaxed">
        <div class="font-bold text-red-100 mb-1">Pendaftaran Belum Selesai &amp; Form Sudah Ditutup</div>
        Silahkan hubungi admin Campus Visit jika ingin melanjutkan pengisian. Max h+1 penutupan form.
      </div>
    `;
  }
  if (!editable && !isFormOpen) {
    return `
      <div class="p-4 rounded-2xl bg-amber-500/12 border border-amber-400/40 text-xs sm:text-sm text-amber-200 leading-relaxed">
        Periode pengisian form sudah <strong>ditutup</strong>. Jawaban kamu tetap tersimpan dan dapat dilihat kembali dalam mode baca (read-only).
      </div>
    `;
  }
  return '';
}

function renderSectionFormView({ periodName, sec, sections, editable, completedMap }) {
  const fields = getSortedFields(sec, false);
  const secAnswers = state.applicantForms?.[sec.id]?.answers || {};
  const idx = sections.findIndex((s) => s.id === sec.id);
  const prevSec = idx > 0 ? sections[idx - 1] : null;
  const nextSec = idx < sections.length - 1 ? sections[idx + 1] : null;
  const isDone = completedMap[sec.id] === true;

  return `
    <div class="max-w-3xl mx-auto space-y-5 pb-12">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <button type="button" data-action="apply-back-overview"
          class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-xs font-bold text-slate-200 transition-colors">
          &larr; Kembali ke Ringkasan
        </button>
        <div class="flex items-center gap-2 text-xs">
          ${editable ? `<span id="apply-save-status" class="text-slate-400">${lastSavedAt ? 'Tersimpan otomatis' : 'Autosave aktif'}</span>` : `<span class="px-2.5 py-0.5 rounded-full bg-slate-700 text-slate-300 font-bold">Mode Baca (Read-Only)</span>`}
          <span id="apply-sec-complete-badge" class="${isDone ? '' : 'd-none '}px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-bold">&#10003; Lengkap</span>
        </div>
      </div>

      <div class="bg-surface border border-line rounded-2xl p-5 sm:p-6 space-y-5">
        <div class="border-b border-line/70 pb-4">
          <div class="text-[11px] font-bold uppercase tracking-wider text-brand">${escapeHtml(periodName)} &bull; Bagian ${idx + 1}/${sections.length}</div>
          <h2 class="text-xl sm:text-2xl font-extrabold text-white mt-0.5">${escapeHtml(sec.title)}</h2>
          ${sec.description ? `<p class="text-xs sm:text-sm text-slate-400 mt-1">${escapeHtml(sec.description)}</p>` : ''}
        </div>

        <div id="apply-section-fields" class="space-y-5">
          ${fields.map((f) => renderDynamicFieldHtml(f, secAnswers[f.id], editable)).join('')}
        </div>

        <div class="pt-4 border-t border-line/70 flex flex-wrap items-center justify-between gap-2.5">
          <div>
            ${prevSec ? `
              <button type="button" data-action="apply-open-section" data-sec-id="${escapeHtml(prevSec.id)}"
                class="px-3.5 py-2 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-xs font-bold text-slate-200 transition-colors">
                &larr; ${escapeHtml(prevSec.title)}
              </button>
            ` : ''}
          </div>
          <div class="flex items-center gap-2">
            ${editable ? `
              <button type="button" data-action="apply-save-now" data-sec-id="${escapeHtml(sec.id)}"
                class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 border border-brand/50 text-xs font-bold text-brand-soft transition-colors">
                Simpan Sekarang
              </button>
            ` : ''}
            ${nextSec ? `
              <button type="button" data-action="apply-open-section" data-sec-id="${escapeHtml(nextSec.id)}"
                class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
                ${escapeHtml(nextSec.title)} &rarr;
              </button>
            ` : `
              <button type="button" data-action="apply-back-overview"
                class="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-extrabold transition-colors">
                Selesai &amp; Lihat Ringkasan
              </button>
            `}
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderDynamicFieldHtml(field, rawVal, editable) {
  const fid = field.id;
  const dis = editable ? '' : 'disabled';
  const reqMark = field.required ? '<span class="text-red-400 ml-0.5">*</span>' : '';
  const helpHtml = field.helpText ? `<p class="text-[11px] text-slate-400 mt-1">${escapeHtml(field.helpText)}</p>` : '';
  let val = rawVal;
  if ((val === undefined || val === '') && field.systemKey === 'phone' && state.applicantData?.phone) {
    val = state.applicantData.phone;
  }

  if (field.type === 'photo') {
    const src = state.applicantPhoto || '';
    return `
      <div class="space-y-2">
        <label class="block text-xs sm:text-sm font-bold text-white">${escapeHtml(field.label)}${reqMark}</label>
        <div class="flex flex-wrap items-center gap-4">
          <div class="w-24 h-24 rounded-2xl bg-canvas border border-line overflow-hidden flex items-center justify-center shrink-0">
            ${src
              ? `<img src="${escapeHtml(src)}" alt="Pas Foto" class="w-full h-full object-cover" />`
              : `<span class="text-[11px] text-slate-500 text-center px-2">Belum ada foto</span>`
            }
          </div>
          ${editable ? `
            <div class="space-y-2">
              <label class="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold cursor-pointer transition-colors">
                <span>${src ? 'Ganti Foto' : 'Pilih &amp; Crop Foto'}</span>
                <input type="file" accept="image/*" data-apply-photo-input="${escapeHtml(fid)}" class="hidden" />
              </label>
              <p class="text-[11px] text-slate-400">Format JPG/PNG, akan di-crop otomatis 1:1.</p>
            </div>
          ` : ''}
        </div>
        ${helpHtml}
      </div>
    `;
  }

  if (field.type === 'list') {
    const items = Array.isArray(val) ? val : [];
    return `
      <div class="space-y-2" data-apply-list-field="${escapeHtml(fid)}">
        <div class="flex items-center justify-between gap-2">
          <label class="block text-xs sm:text-sm font-bold text-white">${escapeHtml(field.label)}${reqMark}</label>
          ${editable ? `
            <button type="button" data-action="apply-list-add" data-field-id="${escapeHtml(fid)}"
              class="px-2.5 py-1 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/40 text-[11px] font-bold text-brand-soft">
              + Tambah Entri
            </button>
          ` : ''}
        </div>
        ${helpHtml}
        <div class="space-y-2.5">
          ${items.length === 0 ? `<div class="p-3 rounded-xl bg-canvas/60 border border-dashed border-line text-xs text-slate-500">Belum ada entri ditambahkan.</div>` : items.map((item, i) => `
            <div class="p-3 rounded-xl bg-canvas border border-line grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
              <input type="text" data-list-item="${escapeHtml(fid)}" data-idx="${i}" data-prop="title" value="${escapeHtml(item?.title || '')}" ${dis}
                placeholder="Jabatan / Peran / Nama Prestasi"
                class="sm:col-span-5 px-3 py-2 rounded-lg bg-surface border border-line text-xs text-white focus:border-brand focus:outline-none" />
              <input type="text" data-list-item="${escapeHtml(fid)}" data-idx="${i}" data-prop="org" value="${escapeHtml(item?.org || '')}" ${dis}
                placeholder="Organisasi / Acara / Penyelenggara"
                class="sm:col-span-4 px-3 py-2 rounded-lg bg-surface border border-line text-xs text-white focus:border-brand focus:outline-none" />
              <input type="text" data-list-item="${escapeHtml(fid)}" data-idx="${i}" data-prop="year" value="${escapeHtml(item?.year || '')}" ${dis}
                placeholder="Tahun"
                class="sm:col-span-2 px-3 py-2 rounded-lg bg-surface border border-line text-xs text-white focus:border-brand focus:outline-none" />
              ${editable ? `
                <button type="button" data-action="apply-list-remove" data-field-id="${escapeHtml(fid)}" data-idx="${i}"
                  class="sm:col-span-1 px-2 py-2 rounded-lg bg-red-950/70 hover:bg-red-900 border border-red-800 text-xs font-bold text-red-200">&times;</button>
              ` : ''}
            </div>
          `).join('')}
        </div>
      </div>
    `;
  }

  if (field.type === 'long_text') {
    const str = String(val ?? '');
    const min = Number(field.minChars) || 0;
    const max = Number(field.maxChars) || 0;
    const countColor = min && str.trim().length < min ? 'text-amber-300' : 'text-emerald-400';
    return `
      <div>
        <label for="apply-f-${escapeHtml(fid)}" class="block text-xs sm:text-sm font-bold text-white mb-1.5">${escapeHtml(field.label)}${reqMark}</label>
        <textarea id="apply-f-${escapeHtml(fid)}" data-apply-field="${escapeHtml(fid)}" rows="4" ${dis} ${max ? `maxlength="${max}"` : ''}
          class="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-line text-sm text-white focus:border-brand focus:outline-none leading-relaxed">${escapeHtml(str)}</textarea>
        <div class="flex items-center justify-between gap-2 mt-1">
          <div class="text-[11px] text-slate-400">${escapeHtml(field.helpText || '')}</div>
          ${(min || max) ? `<div id="apply-cnt-${escapeHtml(fid)}" class="text-[11px] font-mono ${countColor}">${str.trim().length}${min ? ` / min ${min}` : ''}${max ? ` (max ${max})` : ''} kar</div>` : ''}
        </div>
      </div>
    `;
  }

  if (field.type === 'select') {
    const str = String(val ?? '');
    const opts = Array.isArray(field.options) ? field.options : [];
    return `
      <div>
        <label for="apply-f-${escapeHtml(fid)}" class="block text-xs sm:text-sm font-bold text-white mb-1.5">${escapeHtml(field.label)}${reqMark}</label>
        <select id="apply-f-${escapeHtml(fid)}" data-apply-field="${escapeHtml(fid)}" ${dis}
          class="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-line text-sm text-white focus:border-brand focus:outline-none">
          <option value="">-- Pilih --</option>
          ${opts.map((o) => `<option value="${escapeHtml(o)}" ${str === o ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('')}
        </select>
        ${helpHtml}
      </div>
    `;
  }

  if (field.type === 'multi_select') {
    const selected = Array.isArray(val) ? val : [];
    const opts = Array.isArray(field.options) ? field.options : [];
    return `
      <div>
        <div class="block text-xs sm:text-sm font-bold text-white mb-1.5">${escapeHtml(field.label)}${reqMark}</div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
          ${opts.map((o) => `
            <label class="flex items-center gap-2.5 p-2.5 rounded-xl bg-canvas border border-line text-xs text-slate-200 cursor-pointer">
              <input type="checkbox" data-apply-multi="${escapeHtml(fid)}" value="${escapeHtml(o)}" ${selected.includes(o) ? 'checked' : ''} ${dis} class="w-4 h-4 accent-brand" />
              <span>${escapeHtml(o)}</span>
            </label>
          `).join('')}
        </div>
        ${helpHtml}
      </div>
    `;
  }

  const inputType = field.type === 'number' ? 'number' : (field.type === 'date' ? 'date' : (field.type === 'url' ? 'url' : (field.type === 'phone' ? 'tel' : 'text')));
  return `
    <div>
      <label for="apply-f-${escapeHtml(fid)}" class="block text-xs sm:text-sm font-bold text-white mb-1.5">${escapeHtml(field.label)}${reqMark}</label>
      <input id="apply-f-${escapeHtml(fid)}" data-apply-field="${escapeHtml(fid)}" type="${inputType}" value="${escapeHtml(String(val ?? ''))}" ${dis}
        class="w-full px-3.5 py-2.5 rounded-xl bg-canvas border border-line text-sm text-white focus:border-brand focus:outline-none" />
      ${helpHtml}
    </div>
  `;
}

function collectCurrentSectionAnswers(sec) {
  const existing = { ...(state.applicantForms?.[sec.id]?.answers || {}) };
  const fields = getSortedFields(sec, false);
  fields.forEach((f) => {
    if (f.type === 'photo') return;
    if (f.type === 'list') {
      const inputs = document.querySelectorAll(`[data-list-item="${CSS.escape(f.id)}"]`);
      const map = {};
      inputs.forEach((inp) => {
        const idx = Number(inp.dataset.idx);
        const prop = inp.dataset.prop;
        if (!map[idx]) map[idx] = { title: '', org: '', year: '' };
        map[idx][prop] = inp.value;
      });
      existing[f.id] = Object.keys(map).sort((a, b) => Number(a) - Number(b)).map((k) => map[k]);
      return;
    }
    if (f.type === 'multi_select') {
      const checked = Array.from(document.querySelectorAll(`[data-apply-multi="${CSS.escape(f.id)}"]:checked`)).map((c) => c.value);
      existing[f.id] = checked;
      return;
    }
    const el = document.querySelector(`[data-apply-field="${CSS.escape(f.id)}"]`);
    if (el) {
      let v = el.value;
      if (f.type === 'phone' && v.trim()) v = normalizePhone62(v);
      existing[f.id] = v;
    }
  });
  return existing;
}

function bindSectionFormEvents(sec, editable) {
  if (!editable) return;
  const wrap = document.getElementById('apply-section-fields');
  if (!wrap) return;

  const scheduleAutosave = (immediate = false) => {
    clearTimeout(autosaveTimer);
    autosaveTimer = null;
    const answers = collectCurrentSectionAnswers(sec);
    state.applicantForms = {
      ...(state.applicantForms || {}),
      [sec.id]: { answers, updatedAt: serverNow() }
    };
    updateSectionCompletionBadge();
    updateSaveIndicator('Menunggu simpan...');
    const run = () => {
      autosaveTimer = null;
      const latest = collectCurrentSectionAnswers(sec);
      saveSectionAnswers(sec.id, latest, { silent: true });
    };
    if (immediate) run();
    else autosaveTimer = setTimeout(run, 700);
  };

  wrap.addEventListener('input', (e) => {
    const target = e.target;
    if (target.dataset?.applyField) {
      const f = sec.fields?.[target.dataset.applyField];
      if (f && f.type === 'long_text') {
        const cntEl = document.getElementById(`apply-cnt-${target.dataset.applyField}`);
        if (cntEl) {
          const len = target.value.trim().length;
          const min = Number(f.minChars) || 0;
          const max = Number(f.maxChars) || 0;
          cntEl.textContent = `${len}${min ? ` / min ${min}` : ''}${max ? ` (max ${max})` : ''} kar`;
          cntEl.className = `text-[11px] font-mono ${min && len < min ? 'text-amber-300' : 'text-emerald-400'}`;
        }
      }
    }
    scheduleAutosave(false);
  });

  wrap.addEventListener('change', (e) => {
    const target = e.target;
    if (target.dataset?.applyPhotoInput) {
      const file = target.files?.[0];
      target.value = '';
      if (!file) return;
      import('./cropper.js').then((cropper) => {
        state.picCropOnApply = async (dataUrl) => {
          if (!isApplicantEditable()) {
            showToast('Form pendaftaran sudah terkunci.', 'warning');
            return;
          }
          try {
            const periodId = state.applicantPeriodId;
            const uid = state.user?.uid;
            if (!periodId || !uid) return;
            await set(ref(db, `recruitment/periods/${periodId}/photos/${uid}`), dataUrl);
            state.applicantPhoto = dataUrl;
            const answers = collectCurrentSectionAnswers(sec);
            await saveSectionAnswers(sec.id, answers, { silent: true });
            showToast('Pas foto berhasil disimpan!', 'success');
            renderApplicantPortalView({ force: true });
          } catch (err) {
            handleWriteError(err, 'Gagal menyimpan pas foto');
          }
        };
        cropper.openPicCropModal(file);
      });
      return;
    }
    scheduleAutosave(true);
  });
}

async function handleApplicantAction(action, actionEl) {
  if (!state.isApplicant) return;
  const sections = getSortedSections(state.applicantSections, false);

  if (action === 'apply-preview-cv' || action === 'apply-download-cv') {
    const mod = await import('./cv-template.js');
    mod.openCvPreviewModal(
      {
        periodName: periodMeta?.name || `Open Recruitment ${periodMeta?.gen || ''}`.trim(),
        applicant: state.applicantData || {},
        sections: state.applicantSections || {},
        forms: state.applicantForms || {},
        photoDataUrl: state.applicantPhoto || ''
      },
      { autoPrint: action === 'apply-download-cv' }
    );
    return;
  }

  if (action === 'apply-submit-form') {
    if (!isApplicantEditable() || isApplicantSubmitted()) {
      showToast('Formulir sudah terkunci atau tidak dapat di-submit.', 'warning');
      return;
    }
    const formVersion = Number(state.applicantConfig?.formVersion) || 1;
    const liveProgress = computeApplicantProgress(
      state.applicantSections,
      state.applicantForms,
      state.applicantPhoto,
      formVersion
    );
    if (!isApplicantProgress100(sections, liveProgress)) {
      showToast('Lengkapi seluruh sub-folder pendaftaran hingga 100% terlebih dahulu.', 'warning');
      renderApplicantPortalView({ force: true });
      return;
    }

    openConfirm({
      title: 'Konfirmasi Submit Form (1/2)',
      message: 'Apakah kamu yakin ingin men-submit formulir pendaftaran sekarang? Pastikan seluruh data dan CV sudah benar karena setelah di-submit, data tidak dapat diubah lagi.',
      okText: 'Lanjutkan',
      cancelText: 'Periksa Lagi',
      onConfirm: () => {
        setTimeout(() => {
          openConfirm({
            title: 'Verifikasi Akhir — Kunci Data (2/2)',
            message: 'PERINGATAN: Setelah kamu menekan "Ya, Submit & Kunci", seluruh formulir pendaftaran akan dikunci permanen dan TIDAK BISA diedit kembali. Lanjutkan submit?',
            okText: 'Ya, Submit & Kunci',
            cancelText: 'Batal',
            danger: true,
            onConfirm: async () => {
              await submitApplicantForm();
            }
          });
        }, 0);
      }
    });
    return;
  }

  if (action === 'apply-open-section') {
    if (isApplicantSubmitted()) {
      showToast('Formulir sudah di-submit dan terkunci.', 'info');
      return;
    }
    const nextSecId = actionEl.dataset.secId;
    if (state.applicantActiveSectionId && isApplicantEditable()) {
      const prevSec = sections.find((s) => s.id === state.applicantActiveSectionId);
      if (prevSec) {
        clearTimeout(autosaveTimer);
        autosaveTimer = null;
        await saveSectionAnswers(prevSec.id, collectCurrentSectionAnswers(prevSec), { silent: true });
      }
    }
    state.applicantActiveSectionId = nextSecId || null;
    renderApplicantPortalView({ force: true });
    window.scrollTo({ top: 0, behavior: 'instant' });
    return;
  }

  if (action === 'apply-back-overview') {
    if (state.applicantActiveSectionId && isApplicantEditable()) {
      const curSec = sections.find((s) => s.id === state.applicantActiveSectionId);
      if (curSec) {
        clearTimeout(autosaveTimer);
        autosaveTimer = null;
        await saveSectionAnswers(curSec.id, collectCurrentSectionAnswers(curSec), { silent: true });
      }
    }
    state.applicantActiveSectionId = null;
    renderApplicantPortalView({ force: true });
    window.scrollTo({ top: 0, behavior: 'instant' });
    return;
  }

  if (action === 'apply-save-now') {
    if (!isApplicantEditable()) return;
    const curSec = sections.find((s) => s.id === (actionEl.dataset.secId || state.applicantActiveSectionId));
    if (curSec) {
      clearTimeout(autosaveTimer);
      autosaveTimer = null;
      await saveSectionAnswers(curSec.id, collectCurrentSectionAnswers(curSec), { silent: false });
      updateSectionCompletionBadge();
    }
    return;
  }

  if (action === 'apply-list-add' || action === 'apply-list-remove') {
    if (!isApplicantEditable()) return;
    const curSec = sections.find((s) => s.id === state.applicantActiveSectionId);
    const fid = actionEl.dataset.fieldId;
    if (!curSec || !fid) return;
    const answers = collectCurrentSectionAnswers(curSec);
    const list = Array.isArray(answers[fid]) ? [...answers[fid]] : [];
    if (action === 'apply-list-add') {
      list.push({ title: '', org: '', year: '' });
    } else {
      const idx = Number(actionEl.dataset.idx);
      if (idx >= 0 && idx < list.length) list.splice(idx, 1);
    }
    answers[fid] = list;
    state.applicantForms = {
      ...(state.applicantForms || {}),
      [curSec.id]: { answers, updatedAt: serverNow() }
    };
    renderApplicantPortalView({ force: true });
    saveSectionAnswers(curSec.id, answers, { silent: true });
  }
}

export {
  handleApplicantAction,
  isApplicantEditable,
  renderApplicantPortalView,
  subscribeApplicantData,
  unsubscribeApplicantData
};
