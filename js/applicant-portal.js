import { db, onValue, ref, set, update } from './firebase.js';
import {
  computeApplicantProgress,
  getSortedFields,
  getSortedSections,
  isFieldAnswerValid
} from './form-builder.js';
import { normalizePhone62 } from './login-page.js';
import { state } from './state.js';
import {
  cvBadge,
  cvIcon,
  cvSpinIcon,
  escapeHtml,
  formatDateLongId,
  formatDotTimeId,
  formatScheduleDateId,
  formatScheduleTimeRange,
  handleWriteError,
  normalizeImageFileForBrowser,
  serverNow,
  showToast
} from './utils.js';

let periodMeta = null;
let liveActivePeriodId = null;
let applicantResults = {};
let autosaveTimer = null;
let countdownInterval = null;
let lastSavedAt = 0;
let saveStatusState = 'idle'; // 'idle' | 'saving' | 'saved' | 'error'
let autoSubmitInFlight = false;
let sectionPasteListener = null;
let onlineRetryBound = false;

function detachSectionListeners() {
  if (sectionPasteListener) {
    document.removeEventListener('paste', sectionPasteListener);
    sectionPasteListener = null;
  }
}

function unsubscribeApplicantData() {
  if (Array.isArray(state.applicantUnsubs)) {
    state.applicantUnsubs.forEach((u) => {
      try { if (typeof u === 'function') u(); } catch (_) {}
    });
  }
  state.applicantUnsubs = [];
  clearTimeout(autosaveTimer);
  autosaveTimer = null;
  clearInterval(countdownInterval);
  countdownInterval = null;
  detachSectionListeners();
  periodMeta = null;
  liveActivePeriodId = null;
  applicantResults = {};
  lastSavedAt = 0;
  saveStatusState = 'idle';
  autoSubmitInFlight = false;
  const applyModalRoot = document.getElementById('apply-modal-root');
  if (applyModalRoot) applyModalRoot.innerHTML = '';
}

function handleApplicantOnlineRetry() {
  if (!state.isApplicant || state.view !== 'apply') return;
  if (saveStatusState === 'error' && state.applicantActiveSectionId && isApplicantEditable()) {
    const sections = getSortedSections(state.applicantSections, false);
    const curSec = sections.find((s) => s.id === state.applicantActiveSectionId);
    if (curSec) {
      saveSectionAnswers(curSec.id, collectCurrentSectionAnswers(curSec), { silent: true });
    }
  }
}

function ensureOnlineRetryListener() {
  if (onlineRetryBound || typeof window === 'undefined') return;
  onlineRetryBound = true;
  window.addEventListener('online', handleApplicantOnlineRetry);
}

function subscribeApplicantData(periodId, uid) {
  unsubscribeApplicantData();
  if (!periodId || !uid) return;
  ensureOnlineRetryListener();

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

function computeRequiredStats(sections, formsObj, photoDataUrl) {
  let reqTotal = 0;
  let reqFilled = 0;
  const perSection = {};

  sections.forEach((sec) => {
    const fields = getSortedFields(sec, false);
    const answers = formsObj?.[sec.id]?.answers || {};
    const requiredFields = fields.filter((f) => f.required);
    let secReqTotal = requiredFields.length;
    let secReqFilled = 0;

    requiredFields.forEach((f) => {
      let val = answers[f.id];
      if ((val === undefined || val === '') && f.systemKey === 'email') {
        val = state.applicantData?.email || state.user?.email || '';
      } else if ((val === undefined || val === '') && f.systemKey === 'phone') {
        val = state.applicantData?.phone || '';
      }
      if (isFieldAnswerValid(f, val, photoDataUrl)) secReqFilled += 1;
    });

    reqTotal += secReqTotal;
    reqFilled += secReqFilled;
    perSection[sec.id] = {
      totalFields: fields.length,
      reqTotal: secReqTotal,
      reqFilled: secReqFilled,
      missing: Math.max(0, secReqTotal - secReqFilled)
    };
  });

  return { reqTotal, reqFilled, perSection };
}

function formatSubmittedTimestamp(ts) {
  const num = Number(ts) || 0;
  if (!num) return '';
  return `${formatDateLongId(num, true)}, ${formatDotTimeId(num)} WIB`;
}

async function submitApplicantForm() {
  if (!isApplicantEditable() || isApplicantSubmitted()) {
    showToast('Formulir sudah terkunci atau tidak dapat di-submit.', 'warning');
    return false;
  }
  const periodId = state.applicantPeriodId;
  const uid = state.user?.uid;
  if (!periodId || !uid) return false;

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
    return false;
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
    closeApplyModal();
    showToast('Form terkirim. Semoga sukses di seleksi!', 'success');
    renderApplicantPortalView({ force: true });
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return true;
  } catch (err) {
    handleWriteError(err, 'Gagal mengirim formulir pendaftaran');
    return false;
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
  if (!closeAt) return 'Tanpa batas waktu';
  const diff = Number(closeAt) - serverNow();
  if (diff <= 0) return 'Waktu pendaftaran berakhir';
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

function updateSaveIndicatorDom(mode = saveStatusState) {
  saveStatusState = mode;
  const el = document.getElementById('apply-save-status');
  if (!el) return;
  if (mode === 'saving') {
    el.className = 'cv-autosave-pill is-saving';
    el.innerHTML = `${cvSpinIcon(14)}<span>Menyimpan…</span>`;
  } else if (mode === 'saved') {
    const timeStr = lastSavedAt ? formatDotTimeId(lastSavedAt) : '';
    el.className = 'cv-autosave-pill is-saved';
    el.innerHTML = `${cvIcon('checkCircle', 14)}<span>Tersimpan${timeStr ? ` ${escapeHtml(timeStr)}` : ''}</span>`;
  } else if (mode === 'error') {
    el.className = 'cv-autosave-pill is-error';
    el.innerHTML = `${cvIcon('alert', 14)}<span>Gagal menyimpan</span> <button type="button" data-action="apply-retry-save" class="underline font-extrabold ml-1">Coba lagi</button>`;
  } else {
    el.className = 'cv-autosave-pill is-idle';
    el.innerHTML = `<span>Tersimpan otomatis</span>`;
  }
}

async function saveSectionAnswers(sectionId, answers, { silent = true } = {}) {
  if (!isApplicantEditable()) return false;
  const periodId = state.applicantPeriodId;
  const uid = state.user?.uid;
  if (!periodId || !uid || !sectionId) return false;

  state.applicantSaving = true;
  updateSaveIndicatorDom('saving');

  try {
    const now = serverNow();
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
    updateSaveIndicatorDom('saved');
    if (!silent) showToast('Jawaban tersimpan.', 'success');
    return true;
  } catch (err) {
    updateSaveIndicatorDom('error');
    if (!silent) {
      showToast('Gagal menyimpan. Periksa koneksi lalu coba lagi.', 'error');
    } else {
      handleWriteError(err, 'Gagal menyimpan jawaban form');
    }
    return false;
  } finally {
    state.applicantSaving = false;
  }
}

function updateSectionCompletionBadge() {
  const secId = state.applicantActiveSectionId;
  if (!secId) return;
  const sections = getSortedSections(state.applicantSections, false);
  const sec = sections.find((s) => s.id === secId);
  if (!sec) return;

  const { perSection } = computeRequiredStats([sec], state.applicantForms, state.applicantPhoto);
  const st = perSection[sec.id] || { reqFilled: 0, reqTotal: 0 };

  const progressText = document.getElementById('apply-sec-progress-text');
  if (progressText) {
    progressText.textContent = `${st.reqFilled} dari ${st.reqTotal} field wajib terisi`;
  }
  const progressBar = document.getElementById('apply-sec-progress-bar');
  if (progressBar) {
    const secPct = st.reqTotal > 0 ? Math.round((st.reqFilled / st.reqTotal) * 100) : 100;
    progressBar.style.width = `${secPct}%`;
  }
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

function getPublishedUpcomingSchedules() {
  const published = applicantResults?.publishedSchedules;
  if (!published || typeof published !== 'object') return [];
  const decisions = getAnnouncedStageDecisions();
  if (applicantResults?.final === 'pass' || decisions.some(([, v]) => v === 'fail')) return [];
  const now = serverNow();
  return Object.entries(published)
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
}

function getDateChipParts(isoDate) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return { month: 'JAD', day: '--', weekday: '' };
  const months = ['JAN', 'FEB', 'MAR', 'APR', 'MEI', 'JUN', 'JUL', 'AGU', 'SEP', 'OKT', 'NOV', 'DES'];
  const days = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];
  const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return {
    month: months[Number(m[2]) - 1] || 'JAD',
    day: String(Number(m[3])),
    weekday: Number.isNaN(dt.getTime()) ? '' : days[dt.getDay()]
  };
}

function renderApplicantScheduleCards({ hasStagePass = false, isInSelection = false, isSubmitted = false, finalDone = false } = {}) {
  if (finalDone) return '';
  const upcoming = getPublishedUpcomingSchedules();
  if (upcoming.length > 0) {
    const active = upcoming[0];
    const slot = active.slot;
    const stageLabel = slot.stageLabel || applicantResults?.stageLabels?.[active.stage] || active.stage;
    const chip = getDateChipParts(slot.date);
    const fullDate = formatDateLongId(slot.date, true);
    const timeRange = formatScheduleTimeRange(slot.start, slot.end).replace(/:/g, '.');

    return `
      <div id="apply-active-schedule-card" data-slot-end-ms="${active.endMs}" class="cv-navy-surface rounded-2xl bg-[#012750] text-white p-4 sm:p-5 space-y-3 border border-[#0A3C70]">
        <div class="text-[11px] font-extrabold uppercase tracking-wider text-[#F2C94C]">Seleksi berikutnya</div>
        <div class="flex items-start gap-3.5">
          <div class="cv-date-chip bg-white border-0">
            <div class="cv-date-chip-top bg-[#F2C94C] text-[#012750]">${escapeHtml(chip.month)}</div>
            <div class="cv-date-chip-num text-[#012750]">${escapeHtml(chip.day)}</div>
            ${chip.weekday ? `<div class="text-[10px] font-bold text-[#475569] pb-1">${escapeHtml(chip.weekday)}</div>` : ''}
          </div>
          <div class="min-w-0 flex-1 space-y-1.5">
            <div class="font-display text-base font-bold text-white leading-snug">${escapeHtml(stageLabel)}</div>
            <div class="flex items-center gap-2 text-xs text-white/90">
              ${cvIcon('calendar', 14, 'text-[#F2C94C]')}
              <span>${escapeHtml(fullDate)}</span>
            </div>
            <div class="flex items-center gap-2 text-xs text-white/90 tnum">
              ${cvIcon('clock', 14, 'text-[#F2C94C]')}
              <span>${escapeHtml(timeRange)}</span>
            </div>
            <div class="flex items-center gap-2 text-xs text-white/90">
              ${cvIcon('home', 14, 'text-[#F2C94C]')}
              <span>${escapeHtml(slot.location || 'Lokasi menyusul')}</span>
            </div>
          </div>
        </div>
        <div class="pt-2.5 border-t border-white/15 text-xs text-[#FFF8E1]">
          Datang 15 menit lebih awal dan bawa KTM.
        </div>
      </div>
    `;
  }

  if (hasStagePass || isInSelection || isSubmitted) {
    return `
      <div class="rounded-xl bg-[#F1F5F9] border border-[#CBD5E1] px-4 py-3 flex items-start gap-2.5 text-xs text-[#334155]">
        ${cvIcon('calendar', 16, 'text-[#64748B] mt-0.5')}
        <span>Jadwal seleksi berikutnya belum diumumkan. Begitu diumumkan tim BPH, waktu dan tempatnya muncul di sini.</span>
      </div>
    `;
  }

  return '';
}

function getApplicantStatusMeta({ status, editable, isFormOpen, isSubmitted, isComplete100, pct, periodGenLabel }) {
  const decisions = getAnnouncedStageDecisions();
  const failEntry = decisions.find(([, v]) => v === 'fail');
  const hasFinalPass = applicantResults?.final === 'pass';

  // Priority 1: Lolos final
  if (hasFinalPass) {
    const customDesc = String(state.applicantConfig?.finalPassMessage || '').trim();
    return {
      priority: 1,
      badge: cvBadge('Lolos final', 'success', 'award'),
      heading: periodGenLabel
        ? `Selamat, kamu lolos jadi PIC Camvis ${periodGenLabel}!`
        : 'Selamat, kamu lolos jadi PIC Camvis!',
      desc: customDesc || 'Tim BPH sedang menyiapkan aktivasi akun Member-mu. Kabar selanjutnya dikirim lewat email dan WhatsApp.',
      showSchedule: false,
      finalDone: true
    };
  }

  // Priority 2: Tidak lolos
  if (failEntry) {
    const stageLabel = applicantResults?.stageLabels?.[failEntry[0]] || applicantResults?.latestLabel || failEntry[0] || 'Seleksi';
    return {
      priority: 2,
      badge: cvBadge(`Belum lolos: ${stageLabel}`, 'danger', 'alert'),
      heading: `Terima kasih sudah berjuang sampai tahap ${stageLabel}`,
      desc: 'Kali ini kamu belum lolos ke tahap berikutnya. Pengalaman dan keberanianmu ikut proses ini tetap berharga. Semoga kita bertemu lagi di Oprec berikutnya.',
      showSchedule: false,
      finalDone: true
    };
  }

  // Priority 3a / 3b: Lolos tahap X
  const latestPass = applicantResults?.latestDecision === 'pass'
    ? (applicantResults.latestLabel || applicantResults?.stageLabels?.[applicantResults.latestStage] || '')
    : '';
  const anyStagePass = !latestPass ? decisions.find(([k, v]) => k !== 'final' && v === 'pass') : null;
  if (latestPass || anyStagePass) {
    const stageLabel = latestPass || applicantResults?.stageLabels?.[anyStagePass[0]] || anyStagePass[0];
    const hasSched = getPublishedUpcomingSchedules().length > 0;
    return {
      priority: 3,
      badge: cvBadge(`Lolos ${stageLabel}`, 'success', 'check'),
      heading: `Selamat, kamu lolos ${stageLabel}!`,
      desc: hasSched
        ? 'Kamu lanjut ke seleksi berikutnya. Cek waktu dan tempatnya di bawah, lalu siapkan dirimu sebaik mungkin.'
        : 'Kamu lanjut ke seleksi berikutnya. Pantau halaman ini, kami juga akan mengabari lewat email dan WhatsApp.',
      showSchedule: true,
      hasStagePass: true,
      finalDone: false
    };
  }

  // Priority 4: Sedang seleksi X
  if (status === 'in_selection' || status === 'passed' || status === 'eliminated') {
    const stageLabel = applicantResults?.latestLabel
      || applicantResults?.stageLabels?.[applicantResults?.currentStage]
      || 'Seleksi';
    return {
      priority: 4,
      badge: cvBadge(`${stageLabel} berlangsung`, 'info', 'clock'),
      heading: `Form kamu sedang dinilai di tahap ${stageLabel}`,
      desc: 'Hasil belum diumumkan. Pantau halaman ini, kami juga akan mengabari lewat email dan WhatsApp.',
      showSchedule: false,
      isInSelection: true,
      finalDone: false
    };
  }

  // Priority 5 & 5b: Sudah submit / Terkirim otomatis
  if (isSubmitted) {
    const wasAuto = Boolean(state.applicantData?.submittedAuto || (!isFormOpen && isComplete100));
    if (wasAuto) {
      return {
        priority: 5,
        badge: cvBadge('Sudah submit', 'navy', 'send'),
        heading: 'Form kamu terkirim otomatis',
        desc: 'Pendaftaran sudah tutup dan progresmu 100%, jadi form langsung dikirim. Jawaban terkunci dan menunggu seleksi.',
        showSchedule: false,
        finalDone: false
      };
    }
    return {
      priority: 5,
      badge: cvBadge('Sudah submit', 'navy', 'send'),
      heading: 'Form kamu sudah terkirim',
      desc: 'Jawabanmu terkunci dan menunggu dimulainya seleksi. Terima kasih sudah melengkapi semuanya.',
      showSchedule: false,
      finalDone: false
    };
  }

  // Priority 6: Ditutup / lewat deadline
  if (!editable && !isFormOpen) {
    return {
      priority: 6,
      badge: cvBadge('Ditutup, mode baca', 'neutral', 'lock'),
      heading: 'Pendaftaran sudah ditutup',
      desc: 'Form tidak terkirim karena belum lengkap saat pendaftaran ditutup. Jawabanmu masih bisa dilihat, tetapi tidak bisa diubah.',
      showSchedule: false,
      finalDone: false
    };
  }

  // Priority 7: Draft
  let heading = 'Ayo mulai isi form Oprec-mu';
  if (pct >= 100) heading = 'Semua bagian lengkap. Siap dikirim!';
  else if (pct > 0) heading = `Sedikit lagi, kamu sudah di ${pct}%`;

  return {
    priority: 7,
    badge: cvBadge('Draft', 'warning', 'edit'),
    heading,
    desc: 'Lengkapi setiap bagian form di bawah ini. Jawaban tersimpan otomatis.',
    showSchedule: false,
    finalDone: false
  };
}

function buildCRingSvg(pct) {
  const safePct = Math.max(0, Math.min(100, Number(pct) || 0));
  const r = 84;
  const circ = 2 * Math.PI * r;
  const arcMax = circ * 0.82;
  const arcFill = (arcMax * safePct) / 100;
  const litPixels = Math.round((safePct / 100) * 20);

  const squares = [];
  const startX = 62.5;
  const startY = 70.5;
  const size = 11;
  const step = 16;
  for (let row = 0; row < 4; row += 1) {
    for (let col = 0; col < 5; col += 1) {
      const idx = row * 5 + col;
      const fill = idx < litPixels ? '#FFFFFF' : '#0A3C70';
      squares.push(`<rect x="${(startX + col * step).toFixed(1)}" y="${(startY + row * step).toFixed(1)}" width="${size}" height="${size}" rx="2" fill="${fill}"/>`);
    }
  }

  return `
    <svg width="150" height="150" viewBox="0 0 200 200" class="w-[150px] h-[150px] sm:w-[176px] sm:h-[176px] mx-auto shrink-0" role="img" aria-label="Progres pengisian ${safePct} persen">
      <circle cx="100" cy="100" r="${r}" fill="none" stroke="#EAF0F8" stroke-width="14" stroke-linecap="round"
        stroke-dasharray="${arcMax.toFixed(2)} ${circ.toFixed(2)}" transform="rotate(32 100 100)" />
      ${safePct > 0 ? `
        <circle cx="100" cy="100" r="${r}" fill="none" stroke="#F2C94C" stroke-width="14" stroke-linecap="round"
          stroke-dasharray="${arcFill.toFixed(2)} ${circ.toFixed(2)}" transform="rotate(32 100 100)" />
      ` : ''}
      <circle cx="100" cy="100" r="72" fill="#012750" />
      <g>${squares.join('')}</g>
    </svg>
  `;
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
  const { reqTotal, reqFilled, perSection } = computeRequiredStats(sections, state.applicantForms, state.applicantPhoto);
  const pct = reqTotal > 0 ? Math.round((reqFilled / reqTotal) * 100) : (totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0);
  const isComplete100 = isApplicantProgress100(sections, liveProgress);
  const periodName = periodMeta?.name || `Open Recruitment ${periodMeta?.gen || ''}`.trim();
  const rawGen = periodMeta?.genNumber || periodMeta?.gen || '';
  const genStr = String(rawGen).trim();
  const periodGenLabel = genStr ? (/^gen\s+/i.test(genStr) ? genStr : `Gen ${genStr}`) : '';
  const isClosed = !isFormOpen;
  const shouldAutoSubmit = !isSubmitted && isClosed && isComplete100 && Boolean(state.applicantData);
  if (shouldAutoSubmit) {
    autoSubmitClosedCompleteApplicant();
  }
  const effectiveSubmitted = isSubmitted || shouldAutoSubmit;

  if (state.applicantActiveSectionId) {
    const activeSec = sections.find((s) => s.id === state.applicantActiveSectionId);
    if (activeSec) {
      el.dataset.activeSection = activeSec.id;
      el.dataset.editable = editable ? '1' : '0';
      el.dataset.formVersion = String(formVersion);
      el.innerHTML = renderSectionFormView({
        periodName,
        sec: activeSec,
        sections,
        editable,
        isSubmitted: effectiveSubmitted,
        isFormOpen,
        cfg,
        perSection
      });
      bindSectionFormEvents(activeSec, editable);
      return;
    }
    state.applicantActiveSectionId = null;
  }

  detachSectionListeners();
  el.dataset.activeSection = '';
  el.dataset.editable = editable ? '1' : '0';
  el.dataset.formVersion = String(formVersion);

  const firstName = String(app.fullName || state.user?.email || 'Calon PIC').trim().split(/\s+/)[0] || 'Calon PIC';
  const statusMeta = getApplicantStatusMeta({
    status: app.status,
    editable,
    isFormOpen,
    isSubmitted: effectiveSubmitted,
    isComplete100,
    pct,
    periodGenLabel
  });

  const deadlineText = cfg.closeAt
    ? `${formatDateLongId(Number(cfg.closeAt), true)}, ${formatDotTimeId(Number(cfg.closeAt))} WIB`
    : 'Belum ditentukan';
  const submittedLabel = formatSubmittedTimestamp(app.submittedAt);

  const folderIcons = ['user', 'fileText', 'edit', 'award', 'folder'];
  const submitDisabled = !isComplete100;

  el.innerHTML = `
    <div class="cv-portal-wrap is-overview space-y-5">
      <!-- Greeting & Headline -->
      <div class="space-y-1.5 pt-1">
        <div class="text-sm font-semibold text-[#475569]">Halo, ${escapeHtml(firstName)}</div>
        <h1 class="font-display text-[22px] sm:text-[28px] font-bold text-[#012750] leading-tight">
          ${escapeHtml(statusMeta.heading)}
        </h1>
      </div>

      <!-- Responsive 2-Column Overview Grid -->
      <div class="grid grid-cols-1 md:grid-cols-[1.15fr_1fr] gap-5 items-start">
        <!-- Left Column: Status + Sub-Folder List -->
        <div class="space-y-5 min-w-0">
          <!-- Status Card -->
          <section class="cv-portal-card p-5 space-y-4">
            <div class="flex flex-wrap items-center justify-between gap-2">
              ${statusMeta.badge}
              <span class="text-xs font-bold text-[#475569]">${escapeHtml(periodName)}</span>
            </div>
            <p class="text-sm text-[#334155] leading-relaxed">${escapeHtml(statusMeta.desc)}</p>
            ${statusMeta.showSchedule || statusMeta.isInSelection || effectiveSubmitted
              ? renderApplicantScheduleCards({
                  hasStagePass: statusMeta.hasStagePass,
                  isInSelection: statusMeta.isInSelection,
                  isSubmitted: effectiveSubmitted,
                  finalDone: statusMeta.finalDone
                })
              : ''}
          </section>

          <!-- Sub-Folder Form List -->
          <section class="cv-portal-card p-5 space-y-4">
            <div class="flex items-center justify-between gap-2">
              <div>
                <h2 class="text-base font-extrabold text-[#012750]">Bagian Form</h2>
                <p class="text-xs text-[#64748B] mt-0.5">${totalCount} bagian untuk melengkapi pendaftaran</p>
              </div>
              ${editable
                ? `<span class="cv-badge cv-badge-info">${cvIcon('checkCircle', 12)}<span>Tersimpan otomatis</span></span>`
                : `<span class="cv-badge cv-badge-neutral">${cvIcon('lock', 12)}<span>Hanya lihat</span></span>`
              }
            </div>

            <div class="space-y-2.5">
              ${sections.length === 0 ? `
                <div class="p-6 rounded-xl border border-dashed border-[#CBD5E1] text-center text-sm text-[#64748B]">
                  Memuat struktur formulir pendaftaran...
                </div>
              ` : sections.map((sec, idx) => {
                const done = completedMap[sec.id] === true;
                const secStat = perSection[sec.id] || { reqTotal: 0, reqFilled: 0, missing: 0, totalFields: 0 };
                const secPct = secStat.reqTotal > 0 ? Math.round((secStat.reqFilled / secStat.reqTotal) * 100) : (done ? 100 : 0);
                const statusText = done
                  ? 'Lengkap'
                  : (secStat.reqFilled === 0 ? 'Belum diisi' : `${secStat.missing} field lagi`);
                const actionLabel = !editable
                  ? 'Lihat'
                  : (done ? 'Ubah' : (secStat.reqFilled > 0 ? 'Lanjutkan' : 'Mulai'));
                const iconKey = folderIcons[idx % folderIcons.length];
                return `
                  <button type="button" data-action="apply-open-section" data-sec-id="${escapeHtml(sec.id)}" class="cv-subfolder-row">
                    <div class="flex items-center gap-3 min-w-0 flex-1">
                      <span class="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${done ? 'bg-[#ECFDF3] text-[#0B6B40]' : 'bg-[#EAF0F8] text-[#012750]'}">
                        ${done ? cvIcon('check', 18) : cvIcon(iconKey, 18)}
                      </span>
                      <div class="min-w-0 flex-1">
                        <div class="flex items-center gap-2">
                          <span class="text-sm font-bold text-[#0F172A] truncate">${escapeHtml(sec.title)}</span>
                        </div>
                        <div class="flex items-center gap-2.5 mt-1.5">
                          <div class="w-24 sm:w-28 h-1.5 rounded-full bg-[#EAF0F8] overflow-hidden shrink-0">
                            <div class="h-full rounded-full ${done ? 'bg-[#12B76A]' : 'bg-[#D4AF37]'}" style="width: ${secPct}%"></div>
                          </div>
                          <span class="text-xs font-semibold ${done ? 'text-[#0B6B40]' : 'text-[#64748B]'} truncate">${escapeHtml(statusText)}</span>
                        </div>
                      </div>
                    </div>
                    <span class="inline-flex items-center gap-1 text-xs font-bold text-[#013266] shrink-0">
                      <span>${actionLabel}</span>
                      ${cvIcon('chevronRight', 15)}
                    </span>
                  </button>
                `;
              }).join('')}
            </div>
          </section>
        </div>

        <!-- Right Column: C-Ring Progress + Auto-submit Notice + CV & Submit Actions -->
        <div class="space-y-5 min-w-0">
          <!-- C-Ring Progress Card -->
          <section class="cv-portal-card p-5 space-y-4">
            <div class="cv-cring-card">
              ${buildCRingSvg(pct)}
              <div class="space-y-2 text-center sm:text-left">
                <div class="font-display text-[40px] font-bold text-[#012750] leading-none tnum">${pct}%</div>
                <div class="text-sm font-bold text-[#0F172A] tnum">${reqFilled} dari ${reqTotal} field wajib terisi</div>
                <div class="text-xs text-[#64748B] tnum">${completedCount} dari ${totalCount} bagian lengkap</div>
              </div>
            </div>

            ${editable ? `
              <div class="rounded-xl bg-[#F4F6F9] border border-[#E2E8F0] px-4 py-3 flex items-center justify-between gap-3 text-xs">
                <div class="min-w-0">
                  <div class="font-bold text-[#0F172A]">Sisa waktu pendaftaran</div>
                  <div class="text-[#64748B] mt-0.5">Tutup ${escapeHtml(deadlineText)}</div>
                </div>
                <span id="apply-deadline-countdown" class="font-bold text-[#012750] tnum shrink-0">${escapeHtml(formatCountdownText(cfg.closeAt))}</span>
              </div>
            ` : `
              <div class="rounded-xl bg-[#F1F5F9] border border-[#CBD5E1] px-4 py-3 flex items-start gap-2.5 text-xs text-[#334155]">
                ${cvIcon('lock', 16, 'text-[#475569] mt-0.5')}
                <div>
                  <div class="font-bold text-[#0F172A]">${effectiveSubmitted ? 'Form terkunci & terkirim' : 'Pendaftaran ditutup'}</div>
                  <div class="mt-0.5">${submittedLabel ? `Dikirim ${escapeHtml(submittedLabel)}` : `Tutup ${escapeHtml(deadlineText)}`}</div>
                </div>
              </div>
            `}
          </section>

          ${editable ? `
            <!-- Gold Info Notice (Draft only) -->
            <div class="rounded-xl bg-[#FFF8E1] border border-[#F2C94C]/60 px-4 py-3.5 flex items-start gap-2.5 text-xs text-[#8A6100] leading-relaxed">
              ${cvIcon('info', 16, 'text-[#8A6100] mt-0.5')}
              <span>Kalau progres sudah 100% saat pendaftaran tutup, form otomatis terkirim. Di bawah 100%, form tidak ikut seleksi.</span>
            </div>
          ` : ''}

          <!-- CV & Submit Card -->
          <section class="cv-portal-card p-5 space-y-4">
            <div class="flex items-start justify-between gap-3">
              <div>
                <h2 class="text-base font-extrabold text-[#012750]">CV &amp; Pengiriman</h2>
                <p class="text-xs text-[#64748B] mt-0.5">CV disusun otomatis dari jawaban form kamu.</p>
              </div>
            </div>

            <div class="hidden sm:flex flex-col gap-2.5">
              <button type="button" data-action="apply-preview-cv" class="cv-btn cv-btn-secondary w-full">
                ${cvIcon('eye', 16)}
                <span>Preview CV</span>
              </button>

              ${editable ? `
                <button type="button" id="btn-apply-submit-form" data-action="apply-submit-form"
                  ${submitDisabled ? 'disabled' : ''}
                  class="cv-btn cv-btn-primary w-full">
                  ${cvIcon('send', 16)}
                  <span>Submit Form</span>
                </button>
                ${submitDisabled ? `
                  <p class="text-xs text-[#64748B] text-center tnum">Submit aktif setelah 100% (sekarang ${pct}%).</p>
                ` : ''}
              ` : `
                <button type="button" data-action="apply-download-cv" class="cv-btn cv-btn-gold w-full">
                  ${cvIcon('download', 16)}
                  <span>Unduh CV (PDF)</span>
                </button>
                <div class="rounded-xl bg-[#F1F5F9] border border-[#E2E8F0] px-3.5 py-2.5 text-center text-xs font-semibold text-[#475569]">
                  ${effectiveSubmitted ? 'Form terkirim — jawaban dalam mode baca.' : 'Pendaftaran ditutup — jawaban dalam mode baca.'}
                </div>
              `}
            </div>
          </section>
        </div>
      </div>

      <!-- Mobile Sticky Bottom Action Bar -->
      <div class="cv-sticky-mobile-bar sm:hidden flex items-center gap-2.5 -mx-4 mt-4">
        <button type="button" data-action="apply-preview-cv" class="cv-btn cv-btn-secondary flex-1">
          ${cvIcon('eye', 16)}
          <span>Preview CV</span>
        </button>
        ${editable ? `
          <button type="button" data-action="apply-submit-form" ${submitDisabled ? 'disabled' : ''}
            class="cv-btn cv-btn-primary flex-1" title="${submitDisabled ? `Submit aktif setelah 100% (sekarang ${pct}%)` : 'Submit Form'}">
            ${cvIcon('send', 16)}
            <span>${submitDisabled ? `Submit (${pct}%)` : 'Submit Form'}</span>
          </button>
        ` : `
          <button type="button" data-action="apply-download-cv" class="cv-btn cv-btn-gold flex-1">
            ${cvIcon('download', 16)}
            <span>Unduh CV</span>
          </button>
        `}
      </div>
    </div>
  `;
}

function renderSectionFormView({ periodName, sec, sections, editable, isSubmitted, isFormOpen, cfg, perSection }) {
  const fields = getSortedFields(sec, false);
  const secAnswers = state.applicantForms?.[sec.id]?.answers || {};
  const idx = sections.findIndex((s) => s.id === sec.id);
  const prevSec = idx > 0 ? sections[idx - 1] : null;
  const nextSec = idx < sections.length - 1 ? sections[idx + 1] : null;
  const secStat = perSection[sec.id] || { reqFilled: 0, reqTotal: 0 };
  const secPct = secStat.reqTotal > 0 ? Math.round((secStat.reqFilled / secStat.reqTotal) * 100) : 100;

  let readOnlyReason = '';
  if (!editable) {
    if (isSubmitted) {
      readOnlyReason = `<strong>Mode baca.</strong> Form kamu sudah dikirim, jadi jawaban tidak bisa diubah lagi.`;
    } else if (!isFormOpen && cfg.closeAt) {
      const closeTxt = `${formatDateLongId(Number(cfg.closeAt), true)}, ${formatDotTimeId(Number(cfg.closeAt))} WIB`;
      readOnlyReason = `<strong>Mode baca.</strong> Pendaftaran ditutup ${escapeHtml(closeTxt)}, jadi jawaban tidak bisa diubah lagi.`;
    } else {
      readOnlyReason = `<strong>Mode baca.</strong> Pendaftaran sudah ditutup, jadi jawaban tidak bisa diubah lagi.`;
    }
  }

  return `
    <div class="cv-portal-wrap space-y-5">
      <!-- Sub-bar Navigation & Autosave Status -->
      <div class="cv-portal-card px-4 py-3 flex flex-wrap items-center justify-between gap-2.5">
        <button type="button" data-action="apply-back-overview" class="cv-btn cv-btn-ghost cv-btn-sm -ml-2">
          ${cvIcon('arrowLeft', 16)}
          <span class="hidden sm:inline">Kembali ke Ringkasan</span>
          <span class="sm:hidden">Ringkasan</span>
        </button>
        <div class="flex items-center gap-2">
          ${editable
            ? `<span id="apply-save-status" class="cv-autosave-pill ${saveStatusState === 'error' ? 'is-error' : (lastSavedAt ? 'is-saved' : 'is-idle')}">${
                saveStatusState === 'error'
                  ? `${cvIcon('alert', 14)}<span>Gagal menyimpan</span> <button type="button" data-action="apply-retry-save" class="underline font-extrabold ml-1">Coba lagi</button>`
                  : (lastSavedAt ? `${cvIcon('checkCircle', 14)}<span>Tersimpan ${escapeHtml(formatDotTimeId(lastSavedAt))}</span>` : `<span>Tersimpan otomatis</span>`)
              }</span>`
            : `<span class="cv-badge cv-badge-neutral">${cvIcon('lock', 12)}<span>Mode baca</span></span>`
          }
          ${editable ? `
            <button type="button" data-action="apply-save-now" data-sec-id="${escapeHtml(sec.id)}" class="hidden sm:inline-flex cv-btn cv-btn-secondary cv-btn-sm">
              Simpan Sekarang
            </button>
          ` : ''}
        </div>
      </div>

      <!-- Main Section Form Card -->
      <div class="cv-portal-card p-5 sm:p-6 space-y-6">
        <div class="space-y-3 border-b border-[#E2E8F0] pb-5">
          <div class="text-xs font-bold text-[#013266]">${escapeHtml(periodName)} &bull; Bagian ${idx + 1} dari ${sections.length}</div>
          <h1 class="font-display text-xl sm:text-2xl font-bold text-[#012750] leading-snug">${escapeHtml(sec.title)}</h1>
          ${sec.description ? `<p class="text-sm text-[#475569] leading-relaxed">${escapeHtml(sec.description)}</p>` : ''}
          <div class="space-y-1.5 pt-1">
            <div class="h-2 w-full rounded-full bg-[#EAF0F8] overflow-hidden">
              <div id="apply-sec-progress-bar" class="h-full rounded-full bg-[#D4AF37] transition-all duration-200" style="width: ${secPct}%"></div>
            </div>
            <div id="apply-sec-progress-text" class="text-xs font-semibold text-[#475569] tnum">${secStat.reqFilled} dari ${secStat.reqTotal} field wajib terisi</div>
          </div>
        </div>

        ${!editable ? `
          <div class="rounded-xl bg-[#F1F5F9] border border-[#CBD5E1] px-4 py-3 flex items-start gap-2.5 text-xs sm:text-sm text-[#334155]">
            ${cvIcon('lock', 16, 'text-[#475569] mt-0.5')}
            <div>${readOnlyReason}</div>
          </div>
        ` : `
          <div class="rounded-xl bg-[#EAF0F8] border border-[#CBD5E1] px-4 py-3 flex items-start gap-2.5 text-xs sm:text-sm text-[#012750]">
            ${cvIcon('info', 16, 'text-[#013266] mt-0.5')}
            <span>Jawaban tersimpan otomatis setiap kamu berhenti mengetik. Field bertanda opsional boleh dikosongkan.</span>
          </div>
        `}

        <div id="apply-section-fields" class="space-y-7">
          ${fields.map((f) => renderDynamicFieldHtml(f, secAnswers[f.id], editable)).join('')}
        </div>

        <!-- Desktop Footer Nav -->
        <div class="hidden sm:flex items-center justify-between gap-3 pt-5 border-t border-[#E2E8F0]">
          <div>
            ${prevSec ? `
              <button type="button" data-action="apply-open-section" data-sec-id="${escapeHtml(prevSec.id)}" class="cv-btn cv-btn-secondary">
                ${cvIcon('arrowLeft', 16)}
                <span>${escapeHtml(prevSec.title)}</span>
              </button>
            ` : ''}
          </div>
          <div class="flex items-center gap-2.5">
            ${nextSec ? `
              <button type="button" data-action="apply-open-section" data-sec-id="${escapeHtml(nextSec.id)}" class="cv-btn cv-btn-primary">
                <span>${escapeHtml(nextSec.title)}</span>
                ${cvIcon('arrowRight', 16)}
              </button>
            ` : `
              <button type="button" data-action="apply-back-overview" class="cv-btn cv-btn-gold">
                <span>Selesai &amp; Lihat Ringkasan</span>
              </button>
            `}
          </div>
        </div>
      </div>

      <!-- Mobile Sticky Action Bar -->
      <div class="cv-sticky-mobile-bar sm:hidden flex items-center gap-2.5 -mx-4 mt-4">
        <button type="button" data-action="apply-back-overview" class="cv-btn cv-btn-secondary flex-1">
          ${cvIcon('arrowLeft', 16)}
          <span>Ringkasan</span>
        </button>
        ${editable ? `
          <button type="button" data-action="apply-save-now" data-sec-id="${escapeHtml(sec.id)}" class="cv-btn cv-btn-primary flex-1">
            <span>Simpan Sekarang</span>
          </button>
        ` : (nextSec ? `
          <button type="button" data-action="apply-open-section" data-sec-id="${escapeHtml(nextSec.id)}" class="cv-btn cv-btn-primary flex-1">
            <span>Berikutnya</span>
            ${cvIcon('arrowRight', 16)}
          </button>
        ` : '')}
      </div>
    </div>
  `;
}

function renderDynamicFieldHtml(field, rawVal, editable) {
  const fid = field.id;
  const isLockedEmail = field.systemKey === 'email';
  const fieldEditable = editable && !isLockedEmail;
  const dis = fieldEditable ? '' : 'disabled';
  const roCls = fieldEditable ? '' : ' cv-input-readonly';
  const reqHtml = field.required
    ? '<span class="text-[#B42318] ml-0.5">*</span>'
    : '<span class="text-xs font-normal text-[#64748B] ml-1">(opsional)</span>';
  const helpHtml = field.helpText
    ? `<p class="cv-field-hint">${escapeHtml(field.helpText)}</p>`
    : '';

  let val = rawVal;
  if ((val === undefined || val === '') && isLockedEmail) {
    val = state.applicantData?.email || state.user?.email || '';
  } else if ((val === undefined || val === '') && field.systemKey === 'phone' && state.applicantData?.phone) {
    val = state.applicantData.phone;
  }

  if (field.type === 'photo') {
    const src = state.applicantPhoto || '';
    return `
      <div class="space-y-2.5">
        <label class="cv-label">${escapeHtml(field.label)}${reqHtml}</label>
        ${src ? `
          <div class="flex flex-wrap items-center gap-4">
            <div class="w-24 h-24 rounded-2xl border border-[#CBD5E1] overflow-hidden bg-[#F4F6F9] shrink-0">
              <img src="${escapeHtml(src)}" alt="Pas Foto" class="w-full h-full object-cover" />
            </div>
            ${fieldEditable ? `
              <div class="flex flex-wrap items-center gap-2">
                <label class="cv-btn cv-btn-primary cv-btn-sm cursor-pointer">
                  ${cvIcon('camera', 16)}
                  <span>Ganti Foto</span>
                  <input type="file" accept="image/*,.heic,.heif" data-apply-photo-input="${escapeHtml(fid)}" class="sr-only" />
                </label>
                <button type="button" data-action="apply-remove-photo" class="cv-btn cv-btn-danger-outline cv-btn-sm">
                  ${cvIcon('trash', 15)}
                  <span>Hapus Foto</span>
                </button>
              </div>
            ` : ''}
          </div>
        ` : (fieldEditable ? `
          <div id="apply-photo-dropzone" data-photo-dropzone="${escapeHtml(fid)}" tabindex="0" class="cv-dropzone space-y-2.5">
            <div class="w-11 h-11 mx-auto rounded-xl bg-[#EAF0F8] text-[#012750] flex items-center justify-center">
              ${cvIcon('upload', 20)}
            </div>
            <div class="text-sm font-bold text-[#012750]">Upload foto, lalu atur potongannya</div>
            <p class="text-xs text-[#64748B]">Seret foto ke sini, tempel dengan Ctrl+V, atau pilih file (JPG, PNG, WebP, HEIC).</p>
            <div class="pt-1">
              <label class="cv-btn cv-btn-primary cv-btn-sm inline-flex cursor-pointer">
                ${cvIcon('camera', 16)}
                <span>Upload Foto</span>
                <input type="file" accept="image/*,.heic,.heif" data-apply-photo-input="${escapeHtml(fid)}" class="sr-only" />
              </label>
            </div>
          </div>
        ` : `
          <div class="rounded-xl border border-dashed border-[#CBD5E1] bg-[#F8FAFC] px-4 py-6 text-center text-xs text-[#64748B]">
            Belum ada foto diunggah.
          </div>
        `)}
        ${helpHtml}
      </div>
    `;
  }

  if (field.type === 'list') {
    const items = Array.isArray(val) ? val : [];
    return `
      <div class="space-y-2.5" data-apply-list-field="${escapeHtml(fid)}">
        <div class="flex items-center justify-between gap-2">
          <label class="cv-label mb-0">${escapeHtml(field.label)}${reqHtml}</label>
          ${fieldEditable ? `
            <button type="button" data-action="apply-list-add" data-field-id="${escapeHtml(fid)}" class="cv-btn cv-btn-secondary cv-btn-xs">
              ${cvIcon('plus', 14)}
              <span>Tambah Entri</span>
            </button>
          ` : ''}
        </div>
        ${helpHtml}
        <div class="space-y-2.5">
          ${items.length === 0 ? `
            <div class="p-3.5 rounded-xl bg-[#F8FAFC] border border-dashed border-[#CBD5E1] text-xs text-[#64748B]">
              Belum ada entri ditambahkan.
            </div>
          ` : items.map((item, i) => `
            <div class="p-3 rounded-xl bg-[#F4F6F9] border border-[#E2E8F0] grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
              <input type="text" data-list-item="${escapeHtml(fid)}" data-idx="${i}" data-prop="title" value="${escapeHtml(item?.title || '')}" ${dis}
                placeholder="Jabatan / Peran / Nama Prestasi"
                class="cv-input${roCls} sm:col-span-5" />
              <input type="text" data-list-item="${escapeHtml(fid)}" data-idx="${i}" data-prop="org" value="${escapeHtml(item?.org || '')}" ${dis}
                placeholder="Organisasi / Acara / Penyelenggara"
                class="cv-input${roCls} sm:col-span-4" />
              <input type="text" data-list-item="${escapeHtml(fid)}" data-idx="${i}" data-prop="year" value="${escapeHtml(item?.year || '')}" ${dis}
                placeholder="Tahun"
                class="cv-input${roCls} sm:col-span-2" />
              ${fieldEditable ? `
                <button type="button" data-action="apply-list-remove" data-field-id="${escapeHtml(fid)}" data-idx="${i}"
                  aria-label="Hapus entri" title="Hapus entri" class="cv-btn cv-btn-danger-outline cv-btn-xs sm:col-span-1">
                  ${cvIcon('trash', 15)}
                </button>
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
    const countColor = min && str.trim().length < min ? 'text-[#8A6100]' : 'text-[#0B6B40]';
    return `
      <div>
        <label for="apply-f-${escapeHtml(fid)}" class="cv-label">${escapeHtml(field.label)}${reqHtml}</label>
        <textarea id="apply-f-${escapeHtml(fid)}" data-apply-field="${escapeHtml(fid)}" rows="4" ${dis} ${max ? `maxlength="${max}"` : ''}
          class="cv-textarea${roCls}">${escapeHtml(str)}</textarea>
        <div class="flex flex-wrap items-center justify-between gap-2 mt-1.5">
          <div class="cv-field-hint mt-0">${escapeHtml(field.helpText || '')}</div>
          ${(min || max) ? `<div id="apply-cnt-${escapeHtml(fid)}" class="text-xs font-semibold tnum ${countColor}">${str.trim().length}${min ? ` / min. ${min}` : ''}${max ? ` (maks. ${max})` : ''} karakter</div>` : ''}
        </div>
      </div>
    `;
  }

  if (field.type === 'select') {
    const str = String(val ?? '');
    const opts = Array.isArray(field.options) ? field.options : [];
    return `
      <div>
        <label for="apply-f-${escapeHtml(fid)}" class="cv-label">${escapeHtml(field.label)}${reqHtml}</label>
        <select id="apply-f-${escapeHtml(fid)}" data-apply-field="${escapeHtml(fid)}" ${dis} class="cv-select${roCls}">
          <option value="">-- Pilih --</option>
          ${opts.map((o) => `<option value="${escapeHtml(o)}" ${str === o ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('')}
        </select>
        ${helpHtml}
      </div>
    `;
  }

  if (field.type === 'single_select' || field.type === 'radio') {
    const str = String(val ?? '');
    const opts = Array.isArray(field.options) ? field.options : [];
    return `
      <div>
        <div class="cv-label">${escapeHtml(field.label)}${reqHtml}</div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          ${opts.map((o) => {
            const checked = str === o;
            return `
              <label class="cv-opt-row${checked ? ' is-checked' : ''}${fieldEditable ? '' : ' is-readonly'}">
                <input type="radio" name="apply-radio-${escapeHtml(fid)}" data-apply-field="${escapeHtml(fid)}" value="${escapeHtml(o)}" ${checked ? 'checked' : ''} ${dis} class="w-4 h-4 accent-[#012750]" />
                <span>${escapeHtml(o)}</span>
              </label>
            `;
          }).join('')}
        </div>
        ${helpHtml}
      </div>
    `;
  }

  if (field.type === 'multi_select') {
    const selected = Array.isArray(val) ? val : [];
    const opts = Array.isArray(field.options) ? field.options : [];
    return `
      <div>
        <div class="cv-label">${escapeHtml(field.label)}${reqHtml}</div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          ${opts.map((o) => {
            const checked = selected.includes(o);
            return `
              <label class="cv-opt-row${checked ? ' is-checked' : ''}${fieldEditable ? '' : ' is-readonly'}">
                <input type="checkbox" data-apply-multi="${escapeHtml(fid)}" value="${escapeHtml(o)}" ${checked ? 'checked' : ''} ${dis} class="w-4 h-4 accent-[#012750]" />
                <span>${escapeHtml(o)}</span>
              </label>
            `;
          }).join('')}
        </div>
        ${helpHtml}
      </div>
    `;
  }

  const inputType = field.type === 'number' ? 'number' : (field.type === 'date' ? 'date' : (field.type === 'url' ? 'url' : (field.type === 'phone' ? 'tel' : (field.type === 'email' ? 'email' : 'text'))));
  const phonePreview = field.type === 'phone' && String(val ?? '').trim()
    ? `Disimpan sebagai ${normalizePhone62(val) || String(val).trim()}`
    : '';

  return `
    <div>
      <label for="apply-f-${escapeHtml(fid)}" class="cv-label">${escapeHtml(field.label)}${reqHtml}</label>
      <div class="relative">
        <input id="apply-f-${escapeHtml(fid)}" data-apply-field="${escapeHtml(fid)}" type="${inputType}" value="${escapeHtml(String(val ?? ''))}" ${dis}
          class="cv-input${roCls}${isLockedEmail ? ' pr-10' : ''}" />
        ${isLockedEmail ? `
          <span class="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[#64748B]" aria-hidden="true">
            ${cvIcon('lock', 16)}
          </span>
        ` : ''}
      </div>
      ${isLockedEmail ? `<p class="cv-field-hint">Diambil dari akun pendaftarmu, tidak bisa diubah di sini.</p>` : helpHtml}
      ${phonePreview ? `<p class="cv-field-hint tnum" id="apply-phone-hint-${escapeHtml(fid)}">${escapeHtml(phonePreview)}</p>` : ''}
    </div>
  `;
}

function collectCurrentSectionAnswers(sec) {
  const existing = { ...(state.applicantForms?.[sec.id]?.answers || {}) };
  const fields = getSortedFields(sec, false);
  fields.forEach((f) => {
    if (f.type === 'photo') return;
    if (f.systemKey === 'email') {
      existing[f.id] = state.applicantData?.email || state.user?.email || existing[f.id] || '';
      return;
    }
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
    if (f.type === 'single_select' || f.type === 'radio') {
      const checked = document.querySelector(`[data-apply-field="${CSS.escape(f.id)}"]:checked`);
      existing[f.id] = checked ? checked.value : '';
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

async function openCropperForApplicantFile(file, sec) {
  if (!file || !isApplicantEditable()) return;
  try {
    const readyFile = await normalizeImageFileForBrowser(file);
    const cropper = await import('./cropper.js');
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
        showToast('Pas foto tersimpan!', 'success');
        renderApplicantPortalView({ force: true });
      } catch (err) {
        handleWriteError(err, 'Gagal menyimpan pas foto');
      }
    };
    cropper.openPicCropModal(readyFile);
  } catch (err) {
    showToast(err?.message || 'File gambar tidak bisa diproses.', 'error');
  }
}

function bindSectionFormEvents(sec, editable) {
  detachSectionListeners();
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
    updateSaveIndicatorDom('saving');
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
          cntEl.textContent = `${len}${min ? ` / min. ${min}` : ''}${max ? ` (maks. ${max})` : ''} karakter`;
          cntEl.className = `text-xs font-semibold tnum ${min && len < min ? 'text-[#8A6100]' : 'text-[#0B6B40]'}`;
        }
      }
      if (f && f.type === 'phone') {
        const hintEl = document.getElementById(`apply-phone-hint-${target.dataset.applyField}`);
        if (hintEl) {
          const norm = normalizePhone62(target.value);
          hintEl.textContent = norm ? `Disimpan sebagai ${norm}` : '';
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
      if (file) openCropperForApplicantFile(file, sec);
      return;
    }
    if (target.type === 'checkbox' || target.type === 'radio') {
      const groupName = target.dataset?.applyField || target.dataset?.applyMulti;
      if (target.type === 'radio' && groupName) {
        wrap.querySelectorAll(`input[type="radio"][data-apply-field="${CSS.escape(groupName)}"]`).forEach((inp) => {
          inp.closest('.cv-opt-row')?.classList.toggle('is-checked', inp.checked);
        });
      } else {
        target.closest('.cv-opt-row')?.classList.toggle('is-checked', target.checked);
      }
    }
    scheduleAutosave(true);
  });

  const dropzone = document.getElementById('apply-photo-dropzone');
  if (dropzone) {
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('is-dragover');
    });
    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('is-dragover');
    });
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('is-dragover');
      const file = e.dataTransfer?.files?.[0];
      if (file) openCropperForApplicantFile(file, sec);
    });
  }

  const hasPhotoField = getSortedFields(sec, false).some((f) => f.type === 'photo');
  if (hasPhotoField) {
    sectionPasteListener = (e) => {
      if (!state.isApplicant || state.view !== 'apply' || !state.applicantActiveSectionId) return;
      const items = e.clipboardData?.items;
      let pastedFile = null;
      if (items) {
        for (const item of items) {
          if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
            const blob = item.getAsFile();
            if (blob) {
              const ext = item.type.split('/')[1] || 'png';
              pastedFile = new File([blob], `apply-photo-paste.${ext}`, { type: item.type });
              break;
            }
          }
        }
      }
      if (!pastedFile && e.clipboardData?.files?.[0]?.type?.startsWith('image/')) {
        pastedFile = e.clipboardData.files[0];
      }
      if (pastedFile) {
        e.preventDefault();
        openCropperForApplicantFile(pastedFile, sec);
      }
    };
    document.addEventListener('paste', sectionPasteListener);
  }
}

function closeApplyModal() {
  const root = document.getElementById('apply-modal-root');
  if (root) root.innerHTML = '';
}

function renderApplySubmitModal(step = 1) {
  const root = document.getElementById('apply-modal-root');
  if (!root) return;
  const sections = getSortedSections(state.applicantSections, false);
  const formVersion = Number(state.applicantConfig?.formVersion) || 1;
  const progress = computeApplicantProgress(state.applicantSections, state.applicantForms, state.applicantPhoto, formVersion);
  const completedMap = progress.completed || {};
  const periodName = periodMeta?.name || `Oprec ${periodMeta?.gen || ''}`.trim();

  if (step === 1) {
    root.innerHTML = `
      <div data-apply-backdrop="1" class="fixed inset-0 z-[72] modal-backdrop flex items-end sm:items-center justify-center p-0 sm:p-4" role="dialog" aria-modal="true" aria-labelledby="apply-submit-title">
        <div class="cv-modal-card cv-rise w-full sm:max-w-lg overflow-hidden">
          <div class="cv-modal-head flex items-center justify-between gap-3">
            <div>
              <div class="text-xs font-bold text-[#013266]">Langkah 1 dari 2</div>
              <h3 id="apply-submit-title" class="cv-modal-title mt-0.5">Kirim form ${escapeHtml(periodName)}?</h3>
            </div>
            <button type="button" data-action="apply-close-modal" class="cv-btn-icon" aria-label="Tutup dialog" title="Tutup">
              ${cvIcon('x', 18)}
            </button>
          </div>
          <div class="cv-modal-body space-y-4">
            <p class="text-sm text-[#334155]">Pastikan seluruh bagian sudah terisi dengan benar sebelum mengirim form pendaftaran:</p>
            <ul class="space-y-2">
              ${sections.map((s) => {
                const ok = completedMap[s.id] === true;
                return `
                  <li class="flex items-center justify-between gap-2 rounded-xl bg-[#F4F6F9] border border-[#E2E8F0] px-3.5 py-2.5 text-sm font-semibold text-[#0F172A]">
                    <span class="flex items-center gap-2 min-w-0">
                      <span class="text-[#0B6B40]">${cvIcon(ok ? 'checkCircle' : 'alert', 16)}</span>
                      <span class="truncate">${escapeHtml(s.title)}</span>
                    </span>
                    <span class="text-xs font-bold text-[#0B6B40] shrink-0">${ok ? 'Lengkap' : 'Belum'}</span>
                  </li>
                `;
              }).join('')}
            </ul>
          </div>
          <div class="cv-modal-foot flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5">
            <button type="button" data-action="apply-close-modal" class="cv-btn cv-btn-secondary">Periksa lagi</button>
            <button type="button" data-action="apply-submit-step2" class="cv-btn cv-btn-primary">Lanjut</button>
          </div>
        </div>
      </div>
    `;
    try { window.dispatchEvent(new CustomEvent('camvis:overlay-open', { detail: { id: 'apply-modal-root' } })); } catch (_) {}
    root.querySelector('[data-action="apply-close-modal"]')?.focus();
    return;
  }

  root.innerHTML = `
    <div data-apply-backdrop="1" class="fixed inset-0 z-[72] modal-backdrop flex items-end sm:items-center justify-center p-0 sm:p-4" role="dialog" aria-modal="true" aria-labelledby="apply-submit-title">
      <div class="cv-modal-card cv-rise w-full sm:max-w-lg overflow-hidden">
        <div class="cv-modal-head flex items-center justify-between gap-3">
          <div>
            <div class="text-xs font-bold text-[#8A6100]">Langkah 2 dari 2</div>
            <h3 id="apply-submit-title" class="cv-modal-title mt-0.5">Jawaban akan terkunci permanen</h3>
          </div>
          <button type="button" data-action="apply-close-modal" class="cv-btn-icon" aria-label="Tutup dialog" title="Tutup">
            ${cvIcon('x', 18)}
          </button>
        </div>
        <div class="cv-modal-body space-y-4">
          <div class="rounded-xl bg-[#FFF8E1] border border-[#F2C94C] px-4 py-3.5 text-sm text-[#8A6100] leading-relaxed">
            Setelah dikirim, kamu tidak bisa mengubah isi form, foto, maupun CV. Kamu tetap bisa melihat jawaban dan memantau seleksi.
          </div>
          <label class="cv-opt-row">
            <input id="apply-confirm-check" type="checkbox" class="w-4 h-4 accent-[#012750]" />
            <span>Saya sudah memeriksa semua jawaban dan siap mengirim.</span>
          </label>
        </div>
        <div class="cv-modal-foot flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5">
          <button type="button" data-action="apply-submit-step1" class="cv-btn cv-btn-secondary">Kembali</button>
          <button id="apply-confirm-submit-btn" type="button" data-action="apply-confirm-submit" disabled class="cv-btn cv-btn-primary">
            ${cvIcon('send', 16)}
            <span>Kirim Form</span>
          </button>
        </div>
      </div>
    </div>
  `;
  const check = document.getElementById('apply-confirm-check');
  const btn = document.getElementById('apply-confirm-submit-btn');
  if (check && btn) {
    check.addEventListener('change', () => {
      btn.disabled = !check.checked;
      check.closest('.cv-opt-row')?.classList.toggle('is-checked', check.checked);
    });
  }
  root.querySelector('[data-action="apply-submit-step1"]')?.focus();
}

async function renderApplyCvPreviewModal() {
  const root = document.getElementById('apply-modal-root');
  if (!root) return;
  const mod = await import('./cv-template.js');
  const cvHtml = mod.buildApplicantCvHtml({
    periodName: periodMeta?.name || `Open Recruitment ${periodMeta?.gen || ''}`.trim(),
    applicant: state.applicantData || {},
    sections: state.applicantSections || {},
    forms: state.applicantForms || {},
    photoDataUrl: state.applicantPhoto || ''
  });

  root.innerHTML = `
    <div data-apply-backdrop="1" class="fixed inset-0 z-[72] modal-backdrop flex items-end sm:items-center justify-center p-0 sm:p-4" role="dialog" aria-modal="true" aria-labelledby="apply-cv-preview-title">
      <div class="cv-modal-card cv-rise w-full sm:max-w-3xl overflow-hidden">
        <div class="cv-modal-head flex items-center justify-between gap-3">
          <div>
            <h3 id="apply-cv-preview-title" class="cv-modal-title">Preview CV Otomatis</h3>
            <p class="text-xs text-[#64748B] mt-0.5">CV dibuat otomatis dari jawaban form. Bagian kosong tampil sebagai "Belum diisi".</p>
          </div>
          <button type="button" data-action="apply-close-modal" class="cv-btn-icon" aria-label="Tutup pratinjau CV" title="Tutup">
            ${cvIcon('x', 18)}
          </button>
        </div>
        <div class="cv-modal-body bg-[#F4F6F9]">
          ${cvHtml}
        </div>
        <div class="cv-modal-foot flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5">
          <button type="button" data-action="apply-close-modal" class="cv-btn cv-btn-ghost">Tutup</button>
          <button type="button" data-action="apply-fullscreen-cv" class="cv-btn cv-btn-secondary">
            ${cvIcon('eye', 16)}
            <span>Lihat CV</span>
          </button>
          <button type="button" data-action="apply-download-cv" class="cv-btn cv-btn-gold">
            ${cvIcon('download', 16)}
            <span>Unduh CV (PDF)</span>
          </button>
        </div>
      </div>
    </div>
  `;
  try { window.dispatchEvent(new CustomEvent('camvis:overlay-open', { detail: { id: 'apply-modal-root' } })); } catch (_) {}
  root.querySelector('[data-action="apply-close-modal"]')?.focus();
}

async function handleApplicantAction(action, actionEl) {
  if (!state.isApplicant) return;
  const sections = getSortedSections(state.applicantSections, false);

  if (action === 'apply-close-modal') {
    closeApplyModal();
    return;
  }

  if (action === 'apply-preview-cv') {
    await renderApplyCvPreviewModal();
    return;
  }

  if (action === 'apply-fullscreen-cv' || action === 'apply-download-cv') {
    closeApplyModal();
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

  if (action === 'apply-submit-form' || action === 'apply-submit-step1') {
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
      showToast('Lengkapi seluruh bagian form hingga 100% terlebih dahulu.', 'warning');
      renderApplicantPortalView({ force: true });
      return;
    }
    renderApplySubmitModal(1);
    return;
  }

  if (action === 'apply-submit-step2') {
    renderApplySubmitModal(2);
    return;
  }

  if (action === 'apply-confirm-submit') {
    const btn = document.getElementById('apply-confirm-submit-btn');
    if (btn) btn.disabled = true;
    await submitApplicantForm();
    return;
  }

  if (action === 'apply-open-section') {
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
    try { window.dispatchEvent(new CustomEvent('camvis:overlay-open', { detail: { id: 'apply-subfolder' } })); } catch (_) {}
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

  if (action === 'apply-save-now' || action === 'apply-retry-save') {
    if (!isApplicantEditable()) return;
    const curSec = sections.find((s) => s.id === (actionEl.dataset.secId || state.applicantActiveSectionId));
    if (curSec) {
      clearTimeout(autosaveTimer);
      autosaveTimer = null;
      await saveSectionAnswers(curSec.id, collectCurrentSectionAnswers(curSec), { silent: action === 'apply-retry-save' });
      updateSectionCompletionBadge();
    }
    return;
  }

  if (action === 'apply-remove-photo') {
    if (!isApplicantEditable()) return;
    const periodId = state.applicantPeriodId;
    const uid = state.user?.uid;
    const curSec = sections.find((s) => s.id === state.applicantActiveSectionId);
    if (!periodId || !uid) return;
    try {
      await set(ref(db, `recruitment/periods/${periodId}/photos/${uid}`), '');
      state.applicantPhoto = '';
      if (curSec) {
        await saveSectionAnswers(curSec.id, collectCurrentSectionAnswers(curSec), { silent: true });
      }
      showToast('Foto dihapus.', 'info');
      renderApplicantPortalView({ force: true });
    } catch (err) {
      handleWriteError(err, 'Gagal menghapus foto');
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
