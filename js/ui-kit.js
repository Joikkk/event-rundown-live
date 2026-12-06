import {
  normalizeGensList,
  renderGenBadgesHtml,
  renderRoleBadgeHtml
} from './permissions.js';
import {
  clampText,
  escapeHtml,
  minutesToHHMM,
  timeToMinutes
} from './utils.js';

// ==================== SHARED UI KIT & ICON PRIMITIVES ====================
const ICONS = {
  edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>',
  trash: '<polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6M14 11v6"></path>',
  back: '<line x1="19" y1="12" x2="5" y2="12"></line><polyline points="12 19 5 12 12 5"></polyline>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line>',
  lock: '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path>',
  close: '<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>',
  users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path>',
  camera: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"></path><circle cx="12" cy="13" r="4"></circle>',
  check: '<polyline points="20 6 9 17 4 12"></polyline>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line>',
  search: '<circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line>',
  clock: '<circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>',
  settings: '<circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>',
  avatar: '<circle cx="12" cy="8" r="4.2"></circle><path d="M4.5 20.5c0-3.9 3.4-6.5 7.5-6.5s7.5 2.6 7.5 6.5" opacity="0.9"></path>'
};

function icon(name, cls = 'w-4 h-4', { filled = false, strokeWidth = '2' } = {}) {
  const body = ICONS[name] || '';
  if (filled || name === 'avatar') {
    return `<svg class="${escapeHtml(cls)}" viewBox="0 0 24 24" fill="currentColor">${body}</svg>`;
  }
  return `<svg class="${escapeHtml(cls)}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
}

function bindDropzone(zoneEl, inputEl, onFile, options = {}) {
  const dragClasses = Array.isArray(options.dragClasses) && options.dragClasses.length > 0
    ? options.dragClasses
    : ['bg-brand/10'];
  const ignoreInnerInteractive = Boolean(options.ignoreInnerInteractive);

  if (zoneEl && zoneEl.dataset.dropzoneBound !== '1') {
    zoneEl.dataset.dropzoneBound = '1';
    if (options.clickToOpen !== false && inputEl) {
      zoneEl.addEventListener('click', (e) => {
        if (ignoreInnerInteractive && e.target.closest('button, input, a, label')) return;
        if (!ignoreInnerInteractive && e.target.tagName === 'BUTTON') return;
        inputEl.click();
      });
    }
    zoneEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      zoneEl.classList.add(...dragClasses);
    });
    zoneEl.addEventListener('dragleave', () => {
      zoneEl.classList.remove(...dragClasses);
    });
    zoneEl.addEventListener('drop', (e) => {
      e.preventDefault();
      zoneEl.classList.remove(...dragClasses);
      const file = e.dataTransfer?.files?.[0];
      if (file && typeof onFile === 'function') onFile(file);
    });
  }

  if (options.bindInputChange !== false && inputEl && inputEl.dataset.dropzoneBound !== '1') {
    inputEl.dataset.dropzoneBound = '1';
    inputEl.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file && typeof onFile === 'function') onFile(file);
    });
  }
}

function computeNextSuggestedSlot(list) {
  let nextStart = '08:00';
  let nextEnd = '11:00';
  if (Array.isArray(list) && list.length > 0) {
    const lastEndMin = timeToMinutes(list[list.length - 1].end);
    if (lastEndMin !== null && lastEndMin <= 20 * 60) {
      nextStart = minutesToHHMM(Math.min(21 * 60, lastEndMin + 60));
      nextEnd = minutesToHHMM(Math.min(23 * 60, lastEndMin + 180));
    } else {
      nextStart = '14:00';
      nextEnd = '16:00';
    }
  }
  return { start: nextStart, end: nextEnd, label: '' };
}

function renderWeeklyScheduleEditorDays(days, schedule, opts = {}) {
  const addAction = opts.addAction || 'pic-add-slot';
  const removeAction = opts.removeAction || 'pic-remove-slot';
  const inputAttrPrefix = opts.inputAttrPrefix || 'pic-slot';
  const isMemberTheme = opts.theme === 'emerald';
  const focusCls = isMemberTheme ? 'focus:border-emerald-400' : 'focus:border-brand';
  const addBtnCls = isMemberTheme
    ? 'px-2.5 py-1 rounded-lg bg-elevated hover:bg-emerald-500 hover:text-slate-950 border border-line-strong text-[11px] font-bold text-emerald-300 transition-colors'
    : 'px-2.5 py-1 rounded-lg bg-elevated hover:bg-brand hover:text-slate-950 border border-line-strong text-[11px] font-bold text-brand-soft transition-colors';

  return (days || []).map((d) => {
    const slots = schedule?.[d.key] || [];
    return `
      <div class="p-3.5 rounded-xl bg-canvas border border-line space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2">
            <span class="text-xs font-extrabold uppercase tracking-wider text-white">${d.label}</span>
            <span class="font-mono text-[10px] px-1.5 py-0.5 rounded bg-elevated text-slate-400">${slots.length} slot</span>
          </div>
          <button type="button" data-action="${addAction}" data-day="${d.key}" class="${addBtnCls}">
            + Tambah Slot
          </button>
        </div>

        ${slots.length === 0
          ? `<div class="text-[11px] text-slate-500 italic">Kosong (tidak ada jadwal sibuk di hari ${d.label}).</div>`
          : `<div class="space-y-2">
              ${slots.map((slot, idx) => `
                <div class="grid grid-cols-12 gap-2 items-center">
                  <div class="col-span-5 sm:col-span-3">
                    <input type="time" value="${escapeHtml(slot.start)}" data-${inputAttrPrefix}-day="${d.key}" data-${inputAttrPrefix}-idx="${idx}" data-${inputAttrPrefix}-field="start" class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong ${focusCls} focus:outline-none text-xs font-mono text-white" />
                  </div>
                  <div class="col-span-1 text-center text-xs text-slate-500 font-bold">&ndash;</div>
                  <div class="col-span-5 sm:col-span-3">
                    <input type="time" value="${escapeHtml(slot.end)}" data-${inputAttrPrefix}-day="${d.key}" data-${inputAttrPrefix}-idx="${idx}" data-${inputAttrPrefix}-field="end" class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong ${focusCls} focus:outline-none text-xs font-mono text-white" />
                  </div>
                  <div class="col-span-10 sm:col-span-4">
                    <input type="text" value="${escapeHtml(slot.label || '')}" placeholder="Keterangan (opsional, misal: Kuliah)" data-${inputAttrPrefix}-day="${d.key}" data-${inputAttrPrefix}-idx="${idx}" data-${inputAttrPrefix}-field="label" class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line ${focusCls} focus:outline-none text-xs text-white placeholder-slate-500" />
                  </div>
                  <div class="col-span-2 sm:col-span-1 flex justify-end">
                    <button type="button" data-action="${removeAction}" data-day="${d.key}" data-idx="${idx}" class="p-1.5 rounded-lg bg-elevated hover:bg-red-900 hover:text-red-200 text-slate-400 border border-line transition-colors" title="Hapus Slot">
                      ${icon('close', 'w-3.5 h-3.5', { strokeWidth: '2.2' })}
                    </button>
                  </div>
                </div>
              `).join('')}
            </div>`
        }
      </div>
    `;
  }).join('');
}

function validateAndCleanWeeklySchedule(days, scheduleObj) {
  const cleanSchedule = {};
  for (const d of (days || [])) {
    const rawList = scheduleObj?.[d.key] || [];
    const dayClean = [];
    for (const slot of rawList) {
      const sm = timeToMinutes(slot.start);
      const em = timeToMinutes(slot.end);
      if (sm === null || em === null || em <= sm) {
        return {
          ok: false,
          error: `Slot jadwal hari ${d.label} tidak valid (${slot.start || '--:--'} – ${slot.end || '--:--'}). Pastikan Jam Selesai lebih besar dari Jam Mulai.`
        };
      }
      dayClean.push({
        start: minutesToHHMM(sm),
        end: minutesToHHMM(em),
        label: clampText(slot.label, 120)
      });
    }
    dayClean.sort((a, b) => timeToMinutes(a.start) - timeToMinutes(b.start));
    cleanSchedule[d.key] = dayClean;
  }
  return { ok: true, schedule: cleanSchedule };
}

function renderProfileInfoColumns({
  pic,
  profile,
  majorMeta,
  majorDisplay,
  phoneDisplay,
  personalEmailDisplay,
  studentEmailDisplay,
  bankLabel,
  bankAccDisplay,
  canViewSensitive = true,
  theme = 'brand'
}) {
  const isMember = theme === 'emerald';
  const gensList = normalizeGensList(pic?.gens);
  const nameLabel = isMember ? 'Nama Lengkap' : 'Nama';
  const majorColor = majorMeta ? (isMember ? 'text-emerald-300' : 'text-brand-soft') : 'text-slate-500';
  const studentEmailColor = isMember
    ? 'text-emerald-300'
    : (profile?.studentEmail ? 'text-slate-100' : 'text-slate-500');
  const outerColsClass = isMember
    ? 'grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-x-8 gap-y-4 min-w-0 flex-1'
    : 'grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-5 sm:gap-6 sm:border-l sm:border-line sm:pl-7 flex-1 min-w-0';

  return `
    <div class="${outerColsClass}">
      <div class="space-y-3 min-w-0">
        <div>
          <div class="text-xs font-medium text-slate-400">${nameLabel}</div>
          <div class="flex items-center gap-2 flex-wrap mt-0.5">
            <div class="text-base sm:text-lg font-extrabold text-white break-words">${escapeHtml(pic.name)}</div>
            ${!isMember && pic.accountRole ? renderRoleBadgeHtml(pic.accountRole, { compact: true }) : ''}
          </div>
          ${gensList.length > 0 ? `<div class="mt-1.5 flex flex-wrap gap-1">${renderGenBadgesHtml(gensList)}</div>` : ''}
        </div>
        <div>
          <div class="text-xs font-medium text-slate-400">Jurusan</div>
          <div class="text-xs sm:text-sm font-semibold ${majorColor} mt-0.5 break-words">${escapeHtml(majorDisplay)}</div>
        </div>
        ${canViewSensitive ? `
          <div>
            <div class="text-xs font-medium text-slate-400">Nomor HP / WhatsApp</div>
            <div class="text-sm font-bold text-slate-100 font-mono mt-0.5">${escapeHtml(phoneDisplay)}</div>
          </div>
        ` : ''}
      </div>

      ${canViewSensitive ? `
        <div class="space-y-3 sm:border-l sm:border-line sm:pl-6 min-w-0">
          <div>
            <div class="text-xs font-medium text-slate-400">Email Pribadi</div>
            <div class="text-xs sm:text-sm font-semibold ${profile.personalEmail ? 'text-slate-100' : 'text-slate-500'} mt-0.5 break-all">${escapeHtml(personalEmailDisplay)}</div>
          </div>
          <div>
            <div class="text-xs font-medium text-slate-400">Email Student</div>
            <div class="text-xs sm:text-sm font-semibold ${studentEmailColor} mt-0.5 break-all">${escapeHtml(studentEmailDisplay)}</div>
          </div>
        </div>

        <div class="space-y-3 xl:border-l xl:border-line xl:pl-6 min-w-0">
          <div>
            <div class="text-xs font-medium text-slate-400">${escapeHtml(bankLabel)}</div>
            <div class="text-sm sm:text-base font-bold text-white font-mono mt-0.5">${escapeHtml(bankAccDisplay)}</div>
          </div>
          ${profile.notes ? `
            <div>
              <div class="text-xs font-medium text-slate-400">Catatan</div>
              <div class="text-xs text-slate-300 mt-0.5 leading-relaxed">${escapeHtml(profile.notes)}</div>
            </div>
          ` : ''}
        </div>
      ` : ''}
    </div>
  `;
}

function renderDaySummaryPills(days, schedule, normalizeDaySlotsFn, variant = 'admin') {
  return (days || []).map((d) => {
    const slots = normalizeDaySlotsFn(schedule?.[d.key]);
    if (variant === 'member') {
      return `
        <div class="rounded-xl bg-canvas border border-line p-3 space-y-1.5">
          <div class="flex items-center justify-between gap-1">
            <span class="text-xs font-extrabold uppercase tracking-wider text-slate-200">${d.label}</span>
            <span class="font-mono text-[10px] px-1.5 py-0.5 rounded ${slots.length > 0 ? 'bg-orange-500/15 text-orange-300' : 'bg-emerald-500/15 text-emerald-300'}">${slots.length} slot</span>
          </div>
          ${slots.length === 0
            ? `<div class="text-[11px] text-emerald-400/90 font-medium">Kosong (Tersedia)</div>`
            : `<div class="space-y-1">
                ${slots.map((s) => `
                  <div class="text-[11px] font-mono text-slate-300 leading-tight">
                    ${escapeHtml(s.start)}–${escapeHtml(s.end)}${s.label ? ` <span class="font-sans text-slate-400">(${escapeHtml(s.label)})</span>` : ''}
                  </div>
                `).join('')}
              </div>`
          }
        </div>
      `;
    }
    return `
      <div class="p-3 rounded-xl bg-canvas border border-line">
        <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400">${d.label}</div>
        <div class="mt-1.5 space-y-1">
          ${slots.length > 0
            ? slots.map((s) => `<div class="text-xs font-mono text-orange-300 font-semibold">${escapeHtml(s.start)} – ${escapeHtml(s.end)}${s.label ? ` <span class="font-sans text-slate-400">(${escapeHtml(s.label)})</span>` : ''}</div>`).join('')
            : `<div class="text-xs text-emerald-400/90 font-medium">Kosong / Available</div>`
          }
        </div>
      </div>
    `;
  }).join('');
}

function renderGenCheckboxGroup(genOptions, selectedGens, attrName, theme = 'sky') {
  const checkedSet = new Set(Array.isArray(selectedGens) ? selectedGens : []);
  const activeCls = theme === 'amber'
    ? 'bg-amber-500/15 border-amber-400/40 text-amber-200'
    : 'bg-sky-500/15 border-sky-500/40 text-sky-300';
  return (genOptions || []).map((g) => {
    const checked = checkedSet.has(g);
    return `
      <label class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-semibold cursor-pointer transition-colors ${
        checked ? activeCls : 'bg-surface border-line text-slate-300 hover:border-line-strong'
      }">
        <input type="checkbox" ${attrName} value="${escapeHtml(g)}" ${checked ? 'checked' : ''}
          class="w-3.5 h-3.5 rounded border-line-strong bg-surface accent-brand" />
        <span>${escapeHtml(g)}</span>
      </label>
    `;
  }).join('');
}

function renderFilterPills(options, activeValue, actionName, {
  dataAttr = 'data-filter',
  activeClass = 'bg-brand text-slate-950 font-bold',
  inactiveClass = 'bg-elevated border border-line text-slate-300 hover:text-white font-semibold'
} = {}) {
  return (options || []).map((opt) => {
    const isActive = opt.value === activeValue;
    const countBadge = typeof opt.count === 'number'
      ? ` <span class="font-mono text-[10px] opacity-80">(${opt.count})</span>`
      : '';
    return `
      <button type="button" data-action="${actionName}" ${dataAttr}="${escapeHtml(opt.value)}"
        class="px-3 py-1.5 rounded-lg text-xs transition-colors ${isActive ? activeClass : inactiveClass}">
        ${escapeHtml(opt.label)}${countBadge}
      </button>
    `;
  }).join('');
}

export {
  ICONS,
  bindDropzone,
  computeNextSuggestedSlot,
  icon,
  renderDaySummaryPills,
  renderFilterPills,
  renderGenCheckboxGroup,
  renderProfileInfoColumns,
  renderWeeklyScheduleEditorDays,
  validateAndCleanWeeklySchedule
};
