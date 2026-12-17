import {
  db,
  push,
  ref,
  update
} from './firebase.js';
import {
  renderAll
} from './main.js';
import {
  getActorLabel,
  logAccountActivity
} from './permissions.js';
import {
  canEditPicScheduleById,
  countIsoDateSpanDays,
  enumerateIsoDatesInRange,
  formatOverrideRangeLabel,
  getDayMetaFromISO,
  normalizeDateOverrides,
  normalizeDaySlots
} from './pic.js';
import {
  state
} from './state.js';
import {
  computeNextSuggestedSlot,
  icon
} from './ui-kit.js';
import {
  clampText,
  closeModal,
  escapeHtml,
  formatDateReadable,
  handleWriteError,
  minutesToHHMM,
  openConfirm,
  openModal,
  showToast,
  timeToMinutes,
  todayISO
} from './utils.js';

// ==================== SCHEDULE OVERRIDE PER TANGGAL / RENTANG TANGGAL ====================
function openPicOverrideModal(picId, overrideId = null) {
  if (!canEditPicScheduleById(picId)) {
    showToast('Anda tidak memiliki izin mengatur override jadwal PIC ini.', 'warning');
    return;
  }
  const sched = state.picSchedules?.[picId] || (state.linkedPicId === picId ? state.memberSchedule : {}) || {};
  const existing = overrideId
    ? normalizeDateOverrides(sched.dateOverrides).find((ov) => ov.id === overrideId) || null
    : null;
  const defDate = state.jadwalDate || todayISO();

  const clonedDaily = {};
  if (existing?.mode === 'per-day' && existing?.dailySlots) {
    Object.entries(existing.dailySlots).forEach(([dKey, list]) => {
      clonedDaily[dKey] = list.map((s) => ({ ...s }));
    });
  } else if (existing?.slots?.length > 0) {
    const legacyDates = enumerateIsoDatesInRange(existing.startDate, existing.endDate, 31);
    legacyDates.forEach((dKey) => {
      clonedDaily[dKey] = existing.slots.map((s) => ({ ...s }));
    });
  }

  state.picOverrideDraft = {
    picId,
    overrideId: existing?.id || null,
    mode: 'per-day',
    startDate: existing?.startDate || defDate,
    endDate: existing?.endDate || defDate,
    note: existing?.note || '',
    slots: existing ? existing.slots.map((s) => ({ ...s })) : [],
    dailySlots: clonedDaily
  };

  renderPicOverrideModal({ resetScroll: true });
  openModal('modal-pic-schedule-override');
  setTimeout(() => {
    document.getElementById('pic-override-start-date')?.focus();
  }, 40);
}

function syncPicOverrideDraftFromDom() {
  const draft = state.picOverrideDraft;
  if (!draft) return;
  const startEl = document.getElementById('pic-override-start-date');
  const endEl = document.getElementById('pic-override-end-date');
  const noteEl = document.getElementById('pic-override-note');
  if (startEl) draft.startDate = startEl.value;
  if (endEl) draft.endDate = endEl.value;
  if (noteEl) draft.note = noteEl.value;
  if (!draft.dailySlots || typeof draft.dailySlots !== 'object') draft.dailySlots = {};

  document.querySelectorAll('[data-ov-slot-idx]').forEach((input) => {
    const idx = Number(input.dataset.ovSlotIdx);
    const field = input.dataset.ovSlotField;
    const dateKey = input.dataset.ovSlotDate || '';
    if (dateKey) {
      if (draft.dailySlots[dateKey] && draft.dailySlots[dateKey][idx] && field) {
        draft.dailySlots[dateKey][idx][field] = input.value;
      }
    } else if (draft.slots[idx] && field) {
      draft.slots[idx][field] = input.value;
    }
  });
}

function copyDefaultToPicOverrideDaily() {
  const draft = state.picOverrideDraft;
  if (!draft) return;
  syncPicOverrideDraftFromDom();
  const sched = state.picSchedules?.[draft.picId] || (state.linkedPicId === draft.picId ? state.memberSchedule : {}) || {};
  const dates = enumerateIsoDatesInRange(draft.startDate, draft.endDate, 31);
  if (dates.length === 0) return;
  if (!draft.dailySlots || typeof draft.dailySlots !== 'object') draft.dailySlots = {};
  dates.forEach((dIso) => {
    const dm = getDayMetaFromISO(dIso);
    const defSlots = dm.dayKey ? normalizeDaySlots(sched[dm.dayKey]) : [];
    draft.dailySlots[dIso] = defSlots.map((s) => ({ ...s }));
  });
  renderPicOverrideModal();
  showToast('Jadwal Default mingguan disalin ke tiap tanggal. Silakan sesuaikan per hari.', 'info');
}

function addPicOverrideDraftSlot(dateKey = '') {
  const draft = state.picOverrideDraft;
  if (!draft) return;
  syncPicOverrideDraftFromDom();
  if (dateKey) {
    if (!draft.dailySlots || typeof draft.dailySlots !== 'object') draft.dailySlots = {};
    if (!Array.isArray(draft.dailySlots[dateKey])) draft.dailySlots[dateKey] = [];
    draft.dailySlots[dateKey].push(computeNextSuggestedSlot(draft.dailySlots[dateKey]));
  } else {
    draft.slots.push(computeNextSuggestedSlot(draft.slots));
  }
  renderPicOverrideModal({ focusDateKey: dateKey });
}

function removePicOverrideDraftSlot(idx, dateKey = '') {
  const draft = state.picOverrideDraft;
  if (!draft || Number.isNaN(idx)) return;
  syncPicOverrideDraftFromDom();
  if (dateKey) {
    if (Array.isArray(draft.dailySlots?.[dateKey])) {
      draft.dailySlots[dateKey].splice(idx, 1);
    }
  } else {
    draft.slots.splice(idx, 1);
  }
  renderPicOverrideModal();
}

function clearPicOverrideDraftSlots(dateKey = '') {
  const draft = state.picOverrideDraft;
  if (!draft) return;
  syncPicOverrideDraftFromDom();
  if (dateKey) {
    if (!draft.dailySlots || typeof draft.dailySlots !== 'object') draft.dailySlots = {};
    draft.dailySlots[dateKey] = [];
  } else {
    draft.slots = [];
  }
  renderPicOverrideModal();
}

function renderPicOverrideSlotRowsHtml(slots, dateKey = '') {
  const dateAttr = dateKey ? ` data-ov-slot-date="${escapeHtml(dateKey)}"` : '';
  const clearDateAttr = dateKey ? ` data-date-key="${escapeHtml(dateKey)}"` : '';
  return slots.map((slot, idx) => `
    <div class="grid grid-cols-12 gap-2 items-center">
      <div class="col-span-5 sm:col-span-3">
        <input type="time" value="${escapeHtml(slot.start)}"${dateAttr} data-ov-slot-idx="${idx}" data-ov-slot-field="start"
          class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs font-mono text-white" />
      </div>
      <div class="col-span-1 text-center text-xs text-slate-500 font-bold">&ndash;</div>
      <div class="col-span-5 sm:col-span-3">
        <input type="time" value="${escapeHtml(slot.end)}"${dateAttr} data-ov-slot-idx="${idx}" data-ov-slot-field="end"
          class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs font-mono text-white" />
      </div>
      <div class="col-span-10 sm:col-span-4">
        <input type="text" value="${escapeHtml(slot.label || '')}" placeholder="Keterangan (mis: UAS)"${dateAttr} data-ov-slot-idx="${idx}" data-ov-slot-field="label"
          class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line focus:border-brand focus:outline-none text-xs text-white placeholder-slate-500" />
      </div>
      <div class="col-span-2 sm:col-span-1 flex justify-end">
        <button type="button" data-action="pic-override-remove-slot" data-idx="${idx}"${clearDateAttr}
          class="p-1.5 rounded-lg bg-elevated hover:bg-red-950/80 hover:text-red-200 text-slate-400 border border-line transition-colors" title="Hapus Slot">
          ${icon('close', 'w-3.5 h-3.5', { strokeWidth: '2.2' })}
        </button>
      </div>
    </div>
  `).join('');
}

function renderPicOverrideModal({ resetScroll = false, focusDateKey = '' } = {}) {
  const mount = document.getElementById('pic-override-modal-mount');
  const draft = state.picOverrideDraft;
  if (!mount || !draft) return;

  const prevForm = document.getElementById('form-pic-schedule-override');
  const prevScrollTop = !resetScroll && prevForm ? prevForm.scrollTop : 0;

  draft.mode = 'per-day';
  const isEdit = Boolean(draft.overrideId);
  const picName = state.pics?.[draft.picId]?.name || (state.linkedPicId === draft.picId ? state.memberPic?.name : '') || draft.picId;
  const spanDays = countIsoDateSpanDays(draft.startDate, draft.endDate);
  const rangeDates = enumerateIsoDatesInRange(draft.startDate, draft.endDate, 31);

  const scheduleEditorHtml = `
    <div class="p-4 rounded-xl bg-canvas border border-line space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div class="text-xs font-bold uppercase tracking-wider text-slate-200">Jadwal Per Hari (${rangeDates.length} Hari)</div>
          <div class="text-[11px] text-slate-400">Atur slot sibuk masing-masing tanggal. Tanggal tanpa slot otomatis berstatus Bebas Seharian.</div>
        </div>
        <button type="button" data-action="pic-override-copy-default"
          class="px-2.5 py-1 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-brand-soft text-[11px] font-bold transition-colors">
          Salin dari Jadwal Default
        </button>
      </div>

      ${spanDays > 31 ? `
        <div class="p-3 rounded-lg bg-red-950/80 border border-red-700 text-xs text-red-200">
          Rentang tanggal saat ini ${spanDays} hari. Mode Per Hari maksimal 31 hari agar mudah dikelola.
        </div>
      ` : `
        <div class="space-y-2.5">
          ${rangeDates.map((dIso) => {
            const dSlots = draft.dailySlots?.[dIso] || [];
            return `
              <div class="p-3 rounded-xl bg-surface border border-line space-y-2">
                <div class="flex flex-wrap items-center justify-between gap-2">
                  <div class="flex items-center gap-2">
                    <span class="text-xs font-extrabold text-white">${escapeHtml(formatDateReadable(dIso))}</span>
                    <span class="font-mono text-[10px] px-1.5 py-0.5 rounded ${dSlots.length > 0 ? 'bg-orange-500/15 text-orange-300 border border-orange-500/40' : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/40'}">
                      ${dSlots.length > 0 ? `${dSlots.length} slot` : 'Bebas'}
                    </span>
                  </div>
                  <div class="flex items-center gap-1.5">
                    ${dSlots.length > 0 ? `
                      <button type="button" data-action="pic-override-clear-slots" data-date-key="${escapeHtml(dIso)}"
                        class="px-2 py-0.5 rounded-lg bg-emerald-500/15 hover:bg-elevated border border-emerald-500/40 text-emerald-300 text-[10px] font-bold transition-colors">
                        Set Bebas
                      </button>
                    ` : ''}
                    <button type="button" data-action="pic-override-add-slot" data-date-key="${escapeHtml(dIso)}"
                      class="px-2.5 py-1 rounded-lg bg-elevated hover:bg-brand hover:text-slate-950 border border-line-strong text-brand-soft text-[11px] font-bold transition-colors">
                      + Slot
                    </button>
                  </div>
                </div>
                ${dSlots.length === 0
                  ? `<div class="text-[11px] text-slate-500 italic">Bebas seharian (tidak ada kegiatan pada tanggal ini).</div>`
                  : `<div class="space-y-2">${renderPicOverrideSlotRowsHtml(dSlots, dIso)}</div>`
                }
              </div>
            `;
          }).join('')}
        </div>
      `}
    </div>
  `;

  mount.innerHTML = `
    <div class="px-6 py-4 border-b border-line flex items-center justify-between gap-3 shrink-0">
      <div>
        <h3 class="text-base font-bold text-white">${isEdit ? 'Edit Override Jadwal Tanggal' : 'Tambah Override Jadwal Tanggal'}</h3>
        <p class="text-xs text-slate-400 mt-0.5">PIC: <strong class="text-slate-200">${escapeHtml(picName)}</strong> &bull; Tidak mengubah Jadwal Default mingguan.</p>
      </div>
      <button type="button" data-close-modal="modal-pic-schedule-override" aria-label="Tutup" class="camvis-modal-close text-slate-400 hover:text-white text-2xl leading-none">&times;</button>
    </div>

    <form id="form-pic-schedule-override" class="flex-1 overflow-y-auto p-6 space-y-5">
      <div id="pic-override-error" class="d-none p-3 rounded-lg bg-red-950/80 border border-red-700 text-xs font-medium text-red-200"></div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label for="pic-override-start-date" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Tanggal Mulai *</label>
          <input id="pic-override-start-date" type="date" required value="${escapeHtml(draft.startDate)}"
            class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm font-mono text-white" />
        </div>
        <div>
          <label for="pic-override-end-date" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Tanggal Selesai *</label>
          <input id="pic-override-end-date" type="date" required value="${escapeHtml(draft.endDate)}"
            class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm font-mono text-white" />
        </div>
      </div>
      <p class="text-[11px] text-slate-400 -mt-3">Isi tanggal yang sama untuk 1 hari, atau rentang tanggal (mis: 7 Des – 13 Des).</p>

      <div>
        <label for="pic-override-note" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Keterangan Override <span class="text-[11px] font-normal normal-case text-slate-500">(Opsional)</span></label>
        <input id="pic-override-note" type="text" maxlength="160" value="${escapeHtml(draft.note || '')}"
          placeholder="Contoh: Minggu UAS, Jadwal Event Khusus, Libur Semester"
          class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-brand focus:outline-none text-sm text-white placeholder-slate-500" />
      </div>

      ${scheduleEditorHtml}
    </form>

    <div class="px-6 py-4 border-t border-line bg-elevated/40 flex items-center justify-end gap-2.5 shrink-0">
      <button type="button" data-close-modal="modal-pic-schedule-override" class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 text-sm font-semibold text-slate-200 transition-colors">
        Batal
      </button>
      <button id="btn-save-pic-override" type="button" data-action="pic-override-save" class="px-5 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-sm font-extrabold transition-colors">
        ${isEdit ? 'Simpan Perubahan' : 'Simpan Override'}
      </button>
    </div>
  `;

  document.getElementById('form-pic-schedule-override')?.addEventListener('submit', (e) => {
    e.preventDefault();
    savePicOverrideForm();
  });
  const startDateEl = document.getElementById('pic-override-start-date');
  const endDateEl = document.getElementById('pic-override-end-date');
  if (startDateEl && endDateEl) {
    startDateEl.addEventListener('change', () => {
      if (startDateEl.value && (!endDateEl.value || endDateEl.value < startDateEl.value)) {
        endDateEl.value = startDateEl.value;
      }
      syncPicOverrideDraftFromDom();
      renderPicOverrideModal();
    });
    endDateEl.addEventListener('change', () => {
      syncPicOverrideDraftFromDom();
      renderPicOverrideModal();
    });
  }

  const nextForm = document.getElementById('form-pic-schedule-override');
  if (nextForm && prevScrollTop > 0) {
    nextForm.scrollTop = prevScrollTop;
  }
  if (focusDateKey) {
    const safeKey = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(focusDateKey) : focusDateKey.replace(/"/g, '\\"');
    const slotInputs = mount.querySelectorAll(`[data-ov-slot-date="${safeKey}"][data-ov-slot-field="start"]`);
    const lastInput = slotInputs.length > 0 ? slotInputs[slotInputs.length - 1] : null;
    if (lastInput && typeof lastInput.scrollIntoView === 'function') {
      lastInput.scrollIntoView({ block: 'nearest' });
    }
  }
}

async function savePicOverrideForm() {
  const draft = state.picOverrideDraft;
  if (!draft || !canEditPicScheduleById(draft.picId)) {
    showToast('Anda tidak memiliki izin menyimpan override jadwal PIC ini.', 'warning');
    return;
  }
  syncPicOverrideDraftFromDom();

  const errEl = document.getElementById('pic-override-error');
  const saveBtn = document.getElementById('btn-save-pic-override');
  const showErr = (msg) => {
    if (errEl) {
      errEl.textContent = msg;
      errEl.classList.remove('d-none');
    }
  };
  if (errEl) errEl.classList.add('d-none');

  const isoRe = /^\d{4}-\d{2}-\d{2}$/;
  const startDate = String(draft.startDate || '').trim();
  const endDate = String(draft.endDate || startDate).trim();
  const mode = draft.mode === 'per-day' ? 'per-day' : 'uniform';
  if (!isoRe.test(startDate) || !isoRe.test(endDate)) {
    showErr('Format Tanggal Mulai dan Tanggal Selesai tidak valid.');
    return;
  }
  if (endDate < startDate) {
    showErr('Tanggal Selesai harus sama dengan atau setelah Tanggal Mulai.');
    return;
  }
  const spanDays = countIsoDateSpanDays(startDate, endDate);
  if (mode === 'per-day' && spanDays > 31) {
    showErr('Mode Per Hari maksimal untuk rentang 31 hari.');
    return;
  }
  if (spanDays > 366) {
    showErr('Rentang tanggal override maksimal 366 hari.');
    return;
  }

  const validateAndCleanList = (rawList, contextLabel) => {
    const out = [];
    for (const slot of (rawList || [])) {
      const sm = timeToMinutes(slot.start);
      const em = timeToMinutes(slot.end);
      if (sm === null || em === null || em <= sm) {
        showErr(`Slot waktu ${contextLabel} tidak valid (${slot.start || '--:--'} – ${slot.end || '--:--'}). Pastikan Jam Selesai lebih besar dari Jam Mulai.`);
        return null;
      }
      out.push({
        start: minutesToHHMM(sm),
        end: minutesToHHMM(em),
        label: clampText(slot.label, 120)
      });
    }
    out.sort((a, b) => timeToMinutes(a.start) - timeToMinutes(b.start));
    return out;
  };

  const picId = draft.picId;
  const overrideId = draft.overrideId || push(ref(db, `picSchedules/${picId}/dateOverrides`)).key;
  const payload = {
    id: overrideId,
    mode,
    startDate,
    endDate,
    note: clampText(draft.note, 160),
    updatedAt: Date.now(),
    updatedBy: getActorLabel()
  };

  if (mode === 'per-day') {
    const rangeDates = enumerateIsoDatesInRange(startDate, endDate, 31);
    const cleanDaily = {};
    for (const dIso of rangeDates) {
      const rawDaySlots = draft.dailySlots?.[dIso] || [];
      if (rawDaySlots.length === 0) continue;
      const cleaned = validateAndCleanList(rawDaySlots, formatDateReadable(dIso));
      if (cleaned === null) return;
      if (cleaned.length > 0) cleanDaily[dIso] = cleaned;
    }
    if (Object.keys(cleanDaily).length > 0) {
      payload.dailySlots = cleanDaily;
    }
  } else {
    const cleanSlots = validateAndCleanList(draft.slots || [], '');
    if (cleanSlots === null) return;
    if (cleanSlots.length > 0) {
      payload.slots = cleanSlots;
    }
  }

  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Menyimpan...';
  }
  try {
    await update(ref(db), {
      [`picSchedules/${picId}/dateOverrides/${overrideId}`]: payload
    });
    if (state.picSchedules && typeof state.picSchedules === 'object') {
      if (!state.picSchedules[picId] || typeof state.picSchedules[picId] !== 'object') {
        state.picSchedules[picId] = {};
      }
      if (!state.picSchedules[picId].dateOverrides || typeof state.picSchedules[picId].dateOverrides !== 'object') {
        state.picSchedules[picId].dateOverrides = {};
      }
      state.picSchedules[picId].dateOverrides[overrideId] = payload;
    }
    if (state.linkedPicId === picId) {
      if (!state.memberSchedule || typeof state.memberSchedule !== 'object') state.memberSchedule = {};
      if (!state.memberSchedule.dateOverrides || typeof state.memberSchedule.dateOverrides !== 'object') {
        state.memberSchedule.dateOverrides = {};
      }
      state.memberSchedule.dateOverrides[overrideId] = payload;
    }

    const picName = state.pics?.[picId]?.name || picId;
    logAccountActivity({
      action: draft.overrideId ? 'pic_override_edit' : 'pic_override_add',
      category: 'pic',
      detail: `${draft.overrideId ? 'Memperbarui' : 'Menambah'} override jadwal ${picName} (${formatOverrideRangeLabel(startDate, endDate)})`,
      target: picId
    });
    state.picOverrideDraft = null;
    closeModal('modal-pic-schedule-override');
    showToast(`Override jadwal (${formatOverrideRangeLabel(startDate, endDate)}) tersimpan & auto-sync ke Cek Jadwal PIC.`, 'success');
    renderAll();
  } catch (err) {
    handleWriteError(err, 'Gagal menyimpan override jadwal PIC.');
  } finally {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = draft.overrideId ? 'Simpan Perubahan' : 'Simpan Override';
    }
  }
}

function confirmDeletePicOverride(picId, overrideId) {
  if (!canEditPicScheduleById(picId)) {
    showToast('Anda tidak memiliki izin menghapus override jadwal PIC ini.', 'warning');
    return;
  }
  if (!picId || !overrideId) return;
  const sched = state.picSchedules?.[picId] || (state.linkedPicId === picId ? state.memberSchedule : {}) || {};
  const targetOv = normalizeDateOverrides(sched.dateOverrides).find((ov) => ov.id === overrideId);
  const label = targetOv ? formatOverrideRangeLabel(targetOv.startDate, targetOv.endDate) : overrideId;

  openConfirm({
    title: 'Hapus Override Jadwal?',
    message: `Override untuk tanggal "${label}" akan dihapus. Tanggal tersebut akan kembali mengikuti Jadwal Default Mingguan.`,
    okText: 'Ya, Hapus Override',
    cancelText: 'Batal',
    danger: true,
    onConfirm: async () => {
      try {
        await update(ref(db), {
          [`picSchedules/${picId}/dateOverrides/${overrideId}`]: null
        });
        if (state.picSchedules?.[picId]?.dateOverrides) {
          delete state.picSchedules[picId].dateOverrides[overrideId];
        }
        if (state.linkedPicId === picId && state.memberSchedule?.dateOverrides) {
          delete state.memberSchedule.dateOverrides[overrideId];
        }
        const picName = state.pics?.[picId]?.name || picId;
        logAccountActivity({
          action: 'pic_override_delete',
          category: 'pic',
          detail: `Menghapus override jadwal ${picName} (${label})`,
          target: picId
        });
        showToast('Override jadwal dihapus. Tanggal terkait kembali mengikuti Jadwal Default.', 'success');
        renderAll();
      } catch (err) {
        handleWriteError(err, 'Gagal menghapus override jadwal PIC.');
      }
    }
  });
}

export {
  addPicOverrideDraftSlot,
  clearPicOverrideDraftSlots,
  confirmDeletePicOverride,
  copyDefaultToPicOverrideDaily,
  openPicOverrideModal,
  removePicOverrideDraftSlot,
  savePicOverrideForm
};
