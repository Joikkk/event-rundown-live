import {
  db,
  ref,
  remove
} from './firebase.js';
import {
  navigateTo,
  renderAll
} from './main.js';
import {
  hasPermission,
  logAccountActivity
} from './permissions.js';
import {
  state
} from './state.js';
import {
  addMinutesToHHMM,
  checkItemGap,
  computeRoomStats,
  escapeHtml,
  evaluateSessionDualStatus,
  filterRoomsForCurrentUser,
  formatDateReadable,
  formatHHMM,
  getEffectiveRoomSnapshot,
  getLiveEffectiveDelay,
  getSortedItems,
  handleWriteError,
  openConfirm,
  openModal,
  renderDelayBadge,
  renderDualStatusBadges,
  renderFixedTimeBadge,
  requirePermission,
  serverNow,
  showToast,
  todayISO
} from './utils.js';

// ---------- 7B. ROOM DETAIL / LIVE CUE RENDER ----------
function renderRoomDetail(activeRooms) {
  const nowMs = serverNow();
  const rawRoom = state.rooms[state.selectedRoomId];
  if (!rawRoom) {
    navigateTo('monitor');
    return;
  }
  const room = getEffectiveRoomSnapshot(rawRoom, nowMs);
  const visibleRooms = filterRoomsForCurrentUser(activeRooms);

  // Quick Room Switcher (Group sibling rundowns of the same Event Group into a unified Folder container)
  const switcher = document.getElementById('quick-room-switcher');
  const groupBuckets = new Map();
  const switcherOrder = [];

  visibleRooms.forEach((rawR) => {
    const evgId = String(rawR?.eventGroupId || '').trim();
    if (evgId) {
      if (!groupBuckets.has(evgId)) {
        const bucket = { type: 'group', evgId, rooms: [] };
        groupBuckets.set(evgId, bucket);
        switcherOrder.push(bucket);
      }
      groupBuckets.get(evgId).rooms.push(rawR);
    } else {
      switcherOrder.push({ type: 'single', room: rawR });
    }
  });

  const renderRoomSwitcherPill = (rawR, insideFolder = false) => {
    const r = getEffectiveRoomSnapshot(rawR, nowMs);
    const isCurrent = r.id === state.selectedRoomId;
    const rStats = computeRoomStats(r);
    const isLive = r.showState === 'live';
    const isDelayed = isLive && rStats.activeItem
      ? getLiveEffectiveDelay(rStats.activeItem, nowMs).isDelayed
      : (isLive && (r.currentDelayMinutes || 0) > 0);
    const dot = isDelayed
      ? '<span class="w-2 h-2 rounded-full bg-red-500 animate-live-dot shrink-0"></span>'
      : isLive
        ? '<span class="w-2 h-2 rounded-full bg-emerald-400 animate-live-dot shrink-0"></span>'
        : '<span class="w-2 h-2 rounded-full bg-slate-500 shrink-0"></span>';

    const label = insideFolder
      ? (r.name || r.eventTitle || 'Rundown')
      : (r.eventTitle || r.name || 'Rundown');

    if (insideFolder) {
      return `<button type="button" data-action="open-room" data-room-id="${escapeHtml(r.id)}" title="${escapeHtml((r.eventTitle ? `${r.eventTitle} — ` : '') + (r.name || ''))}" class="shrink-0 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-colors flex items-center gap-1.5 border ${
        isCurrent
          ? 'bg-elevated text-white border-brand/70 shadow-sm'
          : 'bg-canvas/70 text-slate-300 hover:text-white hover:bg-elevated border-line'
      }">${dot}<span class="truncate" style="max-width:150px;">${escapeHtml(label)}</span></button>`;
    }

    return `<button type="button" data-action="open-room" data-room-id="${escapeHtml(r.id)}" class="shrink-0 px-3 py-2 rounded-lg text-xs font-semibold transition-colors flex items-center gap-2 border ${
      isCurrent
        ? 'bg-elevated text-white border-brand/70'
        : 'bg-surface text-slate-400 hover:text-white border-line'
    }">${dot}<span>${escapeHtml(label)}</span></button>`;
  };

  switcher.innerHTML = switcherOrder.map((entry) => {
    if (entry.type === 'single') {
      return renderRoomSwitcherPill(entry.room, false);
    }
    if (entry.rooms.length < 2) {
      return renderRoomSwitcherPill(entry.rooms[0], false);
    }
    const groupTitle = state.eventGroups?.[entry.evgId]?.eventTitle || entry.rooms[0].eventTitle || 'Event Group';
    const hasCurrentRoom = entry.rooms.some((r) => r.id === state.selectedRoomId);
    return `
      <div class="shrink-0 inline-flex items-center gap-1.5 p-1 rounded-xl border ${
        hasCurrentRoom
          ? 'bg-brand/10 border-brand/50'
          : 'bg-surface/80 border-line-strong'
      }" title="Event Group: ${escapeHtml(groupTitle)} (${entry.rooms.length} rundown segrup)">
        <div class="shrink-0 inline-flex items-center gap-1.5 pl-2 pr-2 py-1 border-r border-line-strong">
          <svg class="w-3.5 h-3.5 shrink-0 ${hasCurrentRoom ? 'text-brand-soft' : 'text-slate-400'}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
          </svg>
          <span class="text-[11px] font-bold tracking-tight truncate ${hasCurrentRoom ? 'text-brand-soft' : 'text-slate-300'}" style="max-width:140px;">${escapeHtml(groupTitle)}</span>
          <span class="px-1.5 py-0.5 rounded bg-canvas/80 border border-line font-mono text-[10px] font-bold ${hasCurrentRoom ? 'text-brand-soft' : 'text-slate-400'}">${entry.rooms.length}</span>
        </div>
        <div class="flex items-center gap-1">
          ${entry.rooms.map((r) => renderRoomSwitcherPill(r, true)).join('')}
        </div>
      </div>
    `;
  }).join('');

  const stats = computeRoomStats(room);
  const isRunning = room.showState === 'live';
  const isLive = isRunning && stats.activeItem;
  const liveDelay = isLive ? getLiveEffectiveDelay(stats.activeItem, nowMs) : null;
  const delayMin = isLive ? liveDelay.effectiveDelayMin : 0;
  const isDelayed = isLive && liveDelay.isDelayed;
  const isLastCue = isLive && stats.activeIdx === stats.totalItems - 1;

  // Disable Room Delete button while rundown is running/live
  const btnRoomDelete = document.getElementById('btn-room-delete');
  if (btnRoomDelete) {
    btnRoomDelete.disabled = isRunning;
    btnRoomDelete.className = isRunning
      ? 'px-3 py-2 rounded-lg bg-surface border border-line text-xs font-semibold text-slate-500 opacity-45 cursor-not-allowed'
      : 'px-3 py-2 rounded-lg bg-surface hover:bg-red-600 hover:border-red-500 hover:text-white border border-line text-xs font-semibold text-slate-200 transition-colors';
    btnRoomDelete.title = isRunning
      ? 'Event sedang berjalan (LIVE) dan tidak dapat dihapus. Reset atau selesaikan show terlebih dahulu.'
      : 'Hapus ruangan / event ini';
  }

  document.getElementById('room-item-progress-pill').textContent =
    `${stats.completedCount} / ${stats.totalItems} Selesai`;

  // Render Live Control Console
  const consoleEl = document.getElementById('room-live-console');
  consoleEl.className = `rounded-2xl border overflow-hidden transition-colors ${
    isDelayed
      ? 'border-red-600 bg-gradient-to-br from-red-950/60 via-surface to-surface shadow-xl shadow-red-950/30'
      : isLive
        ? 'border-emerald-600/60 bg-surface'
        : 'border-line bg-surface'
  }`;

  const topBarColor = isDelayed ? 'bg-red-600' : isLive ? 'bg-emerald-500' : 'bg-slate-600';

  // Big Admin Action Control
  let adminCueControlHtml = '';
  if (hasPermission('roomsWrite')) {
    if (stats.totalItems === 0) {
      adminCueControlHtml = `
        <div class="rounded-xl border border-dashed border-line-strong bg-canvas/60 p-4 text-center">
          <p class="text-xs text-slate-400 mb-3">Tambahkan minimal 1 item rundown untuk memulai Live Cue.</p>
          <button type="button" id="btn-console-add-item" class="w-full py-3 px-4 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 font-extrabold text-sm transition-colors">
            + Tambah Sesi Pertama
          </button>
        </div>
      `;
    } else if (!isLive) {
      const isAutoOn = Boolean(room.autoStart);
      const firstItem = stats.items[0];
      const scheduleLabel = room.date
        ? `${formatDateReadable(room.date)}, ${escapeHtml(firstItem.startTime)}`
        : `pukul ${escapeHtml(firstItem.startTime)}`;
      adminCueControlHtml = `
        <div class="space-y-2.5">
          <button type="button" data-action="next-cue" data-room-id="${escapeHtml(room.id)}"
            class="w-full py-5 px-6 rounded-xl bg-brand hover:bg-brand-hover active:scale-[0.99] text-slate-950 transition-all shadow-lg shadow-brand-deep/30 flex flex-col items-center justify-center gap-1">
            <span class="text-lg sm:text-xl font-black tracking-tight flex items-center gap-2">
              <svg class="w-6 h-6" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
              MULAI SHOW (CUE #1)
            </span>
            <span class="text-xs font-bold text-slate-900/80 truncate max-w-full">
              ${escapeHtml(firstItem.startTime)} &bull; ${escapeHtml(firstItem.title)}
            </span>
          </button>

          <!-- Auto Start Toggle Switch (ONLY shown before show starts; disappears once LIVE) -->
          <div class="rounded-xl px-3.5 py-2.5 border ${isAutoOn ? 'bg-emerald-950/35 border-emerald-600/60' : 'bg-canvas/75 border-line'} flex items-center justify-between gap-3 transition-colors">
            <div class="min-w-0">
              <div class="flex items-center gap-2">
                <span class="text-xs font-bold ${isAutoOn ? 'text-emerald-300' : 'text-slate-200'}">Auto Start</span>
                <span class="px-1.5 py-0.5 rounded font-mono text-[10px] font-bold ${isAutoOn ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40' : 'bg-elevated text-slate-400 border border-line'}">${isAutoOn ? 'ON' : 'OFF'}</span>
              </div>
              <p class="text-[11px] text-slate-400 mt-0.5 truncate">
                ${isAutoOn ? `Otomatis mulai pada ${scheduleLabel}` : `Mulai otomatis saat ${scheduleLabel} tiba`}
              </p>
            </div>
            <button type="button" role="switch" aria-checked="${isAutoOn ? 'true' : 'false'}"
              data-action="toggle-auto-start" data-room-id="${escapeHtml(room.id)}"
              class="relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border transition-colors focus:outline-none ${isAutoOn ? 'bg-emerald-500 border-emerald-400' : 'bg-elevated border-line-strong'}"
              title="${isAutoOn ? 'Matikan Auto Start' : 'Aktifkan Auto Start'}">
              <span class="inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${isAutoOn ? 'translate-x-5' : 'translate-x-1'}"></span>
            </button>
          </div>
        </div>
      `;
    } else if (isLastCue) {
      adminCueControlHtml = `
        <div class="space-y-2.5">
          <button type="button" data-action="finish-room" data-room-id="${escapeHtml(room.id)}"
            class="w-full py-5 px-6 rounded-xl bg-emerald-400 hover:bg-emerald-300 active:scale-[0.99] text-slate-950 transition-all shadow-lg flex flex-col items-center justify-center gap-1">
            <span class="text-lg sm:text-xl font-black tracking-tight flex items-center gap-2">
              <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8"><polyline points="20 6 9 17 4 12"></polyline></svg>
              SELESAIKAN & PINDAH KE HISTORY
            </span>
            <span class="text-xs font-bold text-slate-900/80">Ini adalah sesi terakhir di ruangan ini</span>
          </button>
          ${stats.activeIdx > 0 ? `
            <button type="button" data-action="prev-cue" data-room-id="${escapeHtml(room.id)}"
              class="w-full py-2 px-3 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-semibold text-slate-200 transition-colors">
              &larr; Kembali ke Cue Sebelumnya (#${stats.activeIdx})
            </button>` : ''}
        </div>
      `;
    } else {
      const nextProjectedEst = (isLive && isDelayed && stats.nextItem)
        ? addMinutesToHHMM(stats.nextItem.startTime, delayMin)
        : '';
      adminCueControlHtml = `
        <div class="space-y-2.5">
          <button type="button" data-action="next-cue" data-room-id="${escapeHtml(room.id)}"
            class="w-full py-5 px-6 rounded-xl bg-brand hover:bg-brand-hover active:scale-[0.99] text-slate-950 transition-all shadow-lg shadow-brand-deep/30 flex flex-col items-center justify-center gap-1">
            <span class="text-xl sm:text-2xl font-black tracking-tight flex items-center gap-2">
              NEXT CUE
              <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 4 15 12 5 20 5 4"></polygon><line x1="19" y1="5" x2="19" y2="19"></line></svg>
            </span>
            <span class="text-xs font-bold text-slate-900/85 truncate max-w-full">
              Cue #${stats.activeIdx + 2}: ${escapeHtml(stats.nextItem.title)} (${nextProjectedEst ? `Est. ${escapeHtml(nextProjectedEst)}` : escapeHtml(stats.nextItem.startTime)})
            </span>
          </button>
          <div class="flex items-center justify-between gap-2">
            ${stats.activeIdx > 0 ? `
              <button type="button" data-action="prev-cue" data-room-id="${escapeHtml(room.id)}"
                class="flex-1 py-2 px-3 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-semibold text-slate-200 transition-colors">
                &larr; Prev Cue
              </button>` : `<div class="flex-1"></div>`}
            <span class="text-[11px] font-mono text-slate-500 hidden sm:inline">Shortcut: Shift + &larr; / &rarr;</span>
          </div>
        </div>
      `;
    }
  } else {
    // Viewer Next-Up Panel
    const nextProjectedEst = (isLive && isDelayed && stats.nextItem)
      ? addMinutesToHHMM(stats.nextItem.startTime, delayMin)
      : '';
    adminCueControlHtml = stats.nextItem
      ? `
        <div class="rounded-xl bg-canvas/80 border border-line p-4 h-full flex flex-col justify-center">
          <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400">SESI BERIKUTNYA (NEXT UP)</div>
          <div class="text-base font-bold text-white mt-1.5 leading-snug">${escapeHtml(stats.nextItem.title)}</div>
          <div class="mt-2 flex flex-wrap items-center gap-3 text-xs text-slate-300 font-mono">
            <span>Jam: ${nextProjectedEst
              ? `<span class="text-slate-500 line-through mr-1">${escapeHtml(stats.nextItem.startTime)}</span><strong class="text-red-300">Est. ${escapeHtml(nextProjectedEst)}</strong>`
              : `<strong class="text-brand-soft">${escapeHtml(stats.nextItem.startTime)}</strong>`
            }</span>
            <span>Durasi: <strong>${stats.nextItem.duration} mnt</strong></span>
          </div>
          <div class="mt-1 text-xs text-slate-400">PIC: <strong class="text-slate-200">${escapeHtml(stats.nextItem.pic || '-')}</strong></div>
        </div>
      `
      : `
        <div class="rounded-xl bg-canvas/70 border border-line p-4 h-full flex flex-col justify-center items-center text-center">
          <div class="text-xs font-bold uppercase tracking-wider text-slate-400">Status Rundown</div>
          <div class="text-sm font-semibold text-slate-200 mt-1">${isLive ? 'Sesi terakhir sedang berlangsung' : 'Menunggu admin memulai show'}</div>
        </div>
      `;
  }

  consoleEl.innerHTML = `
    <div class="h-1.5 w-full ${topBarColor}"></div>
    <div class="p-5 sm:p-6 space-y-5">
      <!-- Room Meta Header -->
      <div class="flex flex-col md:flex-row md:items-center justify-between gap-3 pb-4 border-b border-line/80">
        <div>
          <div class="flex items-center gap-2.5 flex-wrap">
            <h1 class="font-display text-2xl sm:text-3xl font-extrabold text-white tracking-tight">${escapeHtml(room.eventTitle || room.name)}</h1>
            ${isLive
              ? `<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-extrabold uppercase tracking-wider ${isDelayed ? 'bg-red-600 text-white' : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'}"><span class="w-2 h-2 rounded-full ${isDelayed ? 'bg-white' : 'bg-emerald-400'} animate-live-dot"></span>ON AIR</span>`
              : `<span class="inline-flex items-center px-2.5 py-1 rounded-md text-xs font-bold uppercase tracking-wider bg-elevated text-slate-400 border border-line">STANDBY</span>`
            }
          </div>
          <p class="text-sm text-slate-400 mt-1">
            ${escapeHtml(room.name || '')}${room.location ? ` &bull; ${escapeHtml(room.location)}` : ''}${room.date ? ` &bull; ${formatDateReadable(room.date)}` : ''}
          </p>
        </div>

        <div class="flex items-center gap-2.5 flex-wrap">
          ${isLive ? renderDelayBadge(delayMin, 'lg') : ''}
        </div>
      </div>

      <!-- 3-Column Live Stage Deck -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">

        <!-- Active Cue Info -->
        <div class="lg:col-span-5 flex flex-col justify-between rounded-xl p-4 sm:p-5 border ${isDelayed ? 'bg-red-950/50 border-red-700/80' : 'bg-canvas/85 border-line'}">
          ${isLive ? `
            <div>
              <div class="text-[11px] font-bold uppercase tracking-wider ${isDelayed ? 'text-red-300' : 'text-emerald-400'}">
                CUE AKTIF #${stats.activeIdx + 1} DARI ${stats.totalItems}
              </div>
              <div class="flex items-center gap-2 flex-wrap mt-1.5">
                <div class="text-xl sm:text-2xl font-extrabold text-white leading-snug">
                  ${escapeHtml(stats.activeItem.title)}
                </div>
                ${stats.activeItem.hardTime ? renderFixedTimeBadge() : ''}
              </div>
              ${stats.activeItem.notes ? `<p class="text-xs text-slate-300 mt-2 leading-relaxed bg-elevated/60 px-3 py-2 rounded-lg border border-line/70">${escapeHtml(stats.activeItem.notes)}</p>` : ''}
            </div>
            <div class="mt-4 pt-3 border-t border-line/70 grid grid-cols-3 gap-2 text-xs">
              <div>
                <span class="text-slate-400 block text-[11px]">PIC</span>
                <span class="font-bold text-white truncate block mt-0.5">${escapeHtml(stats.activeItem.pic || '-')}</span>
              </div>
              <div>
                <span class="text-slate-400 block text-[11px]">Jam Rencana</span>
                <span class="font-mono font-bold text-slate-100 block mt-0.5">${escapeHtml(stats.activeItem.startTime)}</span>
              </div>
              <div>
                <span class="text-slate-400 block text-[11px]">Mulai Aktual</span>
                <span class="font-mono font-bold ${isDelayed ? 'text-red-300' : 'text-emerald-300'} block mt-0.5">${escapeHtml(stats.activeItem.actualStartTime || '--:--:--')}</span>
              </div>
            </div>
          ` : `
            <div class="my-auto py-4 text-center">
              <div class="text-xs font-bold uppercase tracking-wider text-slate-400">Standby Mode</div>
              <div class="text-lg font-bold text-slate-200 mt-1">Show Belum Dimulai</div>
              <p class="text-xs text-slate-400 mt-1">Tekan tombol Mulai Show (Admin) untuk memulai Cue #1 dan mengaktifkan kalkulasi waktu real-time.</p>
            </div>
          `}
        </div>

        <!-- Live Countdown & Progress -->
        <div class="lg:col-span-3 rounded-xl p-4 sm:p-5 border border-line bg-canvas/85 flex flex-col justify-between">
          ${isLive ? `
            <div>
              <div class="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-slate-400">
                <span>SISA DURASI</span>
                <span class="font-mono text-slate-300">${stats.activeItem.duration} MNT</span>
              </div>
              <div class="live-remaining-timer font-mono text-4xl sm:text-5xl font-extrabold tracking-tight tabular-nums text-white mt-2"
                   data-start-ts="${stats.activeItem.actualStartTs || ''}"
                   data-duration-min="${stats.activeItem.duration || 0}">--:--</div>
              <div class="live-overtime-label d-none mt-1.5 inline-flex items-center gap-1 px-2 py-0.5 rounded bg-red-600 text-white font-mono text-[11px] font-extrabold uppercase">
                OVERTIME
              </div>
            </div>
            <div class="mt-4 space-y-2">
              <div class="w-full h-2.5 rounded-full bg-elevated overflow-hidden">
                <div class="live-progress-bar h-full rounded-full bg-emerald-400 transition-all duration-500"
                     data-start-ts="${stats.activeItem.actualStartTs || ''}"
                     data-duration-min="${stats.activeItem.duration || 0}"
                     style="width: 0%"></div>
              </div>
              <div class="flex items-center justify-between text-[11px] font-mono text-slate-400">
                <span>BERJALAN</span>
                <span class="live-elapsed-timer font-semibold text-slate-200 tabular-nums"
                      data-start-ts="${stats.activeItem.actualStartTs || ''}">00:00</span>
              </div>
            </div>
          ` : `
            <div class="my-auto text-center py-4">
              <div class="text-[11px] font-bold uppercase tracking-wider text-slate-500">TIMER DURASI</div>
              <div class="font-mono text-4xl font-extrabold text-slate-600 mt-1 tabular-nums">00:00</div>
            </div>
          `}
        </div>

        <!-- Big NEXT CUE (Admin) or Next Up (Viewer) -->
        <div class="lg:col-span-4 flex flex-col justify-center">
          ${adminCueControlHtml}
        </div>
      </div>
    </div>
  `;

  // Bind console quick add button if present
  const consoleAddBtn = document.getElementById('btn-console-add-item');
  if (consoleAddBtn) {
    consoleAddBtn.addEventListener('click', () => openItemModal(null));
  }

  // Render Rundown Table Rows (Desktop) & Cue Cards (Mobile)
  const tbody = document.getElementById('room-rundown-tbody');
  const mobileCardsEl = document.getElementById('room-rundown-cards-mobile');
  const emptyEl = document.getElementById('room-items-empty');

  if (stats.totalItems === 0) {
    if (tbody) tbody.innerHTML = '';
    if (mobileCardsEl) mobileCardsEl.innerHTML = '';
    emptyEl.classList.remove('d-none');
    return;
  }

  emptyEl.classList.add('d-none');
  const currentRoomDelay = isLive ? delayMin : 0;
  const canWriteRooms = hasPermission('roomsWrite');
  const mobileCardsHtml = [];

  tbody.innerHTML = stats.items.map((item, idx) => {
    const isActive = item.id === room.activeItemId && room.showState === 'live';
    const isCompleted = item.cueState === 'completed';
    const evalInfo = evaluateSessionDualStatus(item, { isActive, isCompleted, nowMs });
    const hasAnyAlert = evalInfo.rowTone === 'red';
    const plannedEnd = addMinutesToHHMM(item.startTime, item.duration);

    // Projected start time if show is running delayed (including live overtime) and item is upcoming
    const showProjected = !isActive && !isCompleted && isLive && currentRoomDelay > 0;
    const projectedStart = showProjected ? addMinutesToHHMM(item.startTime, currentRoomDelay) : '';

    let rowClass = 'hover:bg-elevated/40 transition-colors';
    let mobileCardTone = 'border-line bg-canvas/70';
    if (isActive) {
      rowClass = evalInfo.rowTone === 'green'
        ? 'cue-row-active-ok'
        : evalInfo.rowTone === 'red'
          ? 'cue-row-active-delay'
          : 'cue-row-active-mixed';
      mobileCardTone = evalInfo.rowTone === 'green'
        ? 'border-emerald-500/60 bg-emerald-500/10'
        : evalInfo.rowTone === 'red'
          ? 'border-red-500/60 bg-red-950/40'
          : 'border-brand/60 bg-amber-500/10';
    } else if (isCompleted) {
      rowClass = evalInfo.rowTone === 'green'
        ? 'cue-row-eval-green hover:bg-emerald-950/40 transition-colors'
        : evalInfo.rowTone === 'red'
          ? 'cue-row-eval-red hover:bg-red-950/45 transition-colors'
          : 'hover:bg-elevated/40 transition-colors';
      mobileCardTone = evalInfo.rowTone === 'green'
        ? 'border-emerald-500/40 bg-emerald-950/20'
        : evalInfo.rowTone === 'red'
          ? 'border-red-500/40 bg-red-950/25'
          : 'border-line bg-canvas/60';
    }

    const numCell = isActive
      ? `<div class="inline-flex flex-col items-center">
           <span class="px-1.5 py-0.5 rounded text-[10px] font-extrabold font-mono ${hasAnyAlert ? 'bg-red-600 text-white' : 'bg-emerald-500 text-slate-950'}">LIVE</span>
           <span class="font-mono text-xs font-bold text-white mt-0.5">${idx + 1}</span>
         </div>`
      : isCompleted
        ? `<div class="inline-flex flex-col items-center">
             <span class="font-mono text-xs font-semibold text-slate-400">${idx + 1}</span>
             <svg class="w-3.5 h-3.5 ${evalInfo.rowTone === 'red' ? 'text-red-400' : evalInfo.rowTone === 'green' ? 'text-emerald-400' : 'text-slate-400'} mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6"><polyline points="20 6 9 17 4 12"></polyline></svg>
           </div>`
        : `<span class="font-mono text-xs font-bold text-slate-400">${idx + 1}</span>`;

    const canEditActual = canWriteRooms && (isActive || isCompleted);
    const actualEndDisplay = item.actualEndTime ? escapeHtml(item.actualEndTime.slice(0, 5)) : '';
    const actualCell = (isActive || isCompleted) && item.actualStartTime
      ? `<div class="space-y-1.5">
           <div class="font-mono text-xs flex items-center flex-wrap gap-1 ${evalInfo.rowTone === 'red' ? 'text-red-300 font-bold' : 'text-slate-200'}">
             <span>Aktual: <strong>${escapeHtml(item.actualStartTime.slice(0, 5))}</strong>${actualEndDisplay ? ` &ndash; ${actualEndDisplay}` : ''}</span>
             ${canEditActual ? `
               <button type="button" data-action="edit-actual-end" data-item-id="${escapeHtml(item.id)}" class="px-1.5 py-0.5 rounded bg-elevated hover:bg-brand hover:text-slate-950 text-brand-soft border border-line text-[10px] font-sans font-bold transition-colors" title="Koreksi Waktu Aktual">
                 Edit Aktual
               </button>` : ''}
           </div>
           ${renderDualStatusBadges(evalInfo, 'left')}
         </div>`
      : `<span class="font-mono text-xs text-slate-500">&mdash;</span>`;

    const adminActionsCell = canWriteRooms
      ? `<td class="py-3.5 pl-2 pr-4 text-right whitespace-nowrap">
           <div class="inline-flex items-center gap-1">
             ${!isActive ? `
               <button type="button" data-action="jump-cue" data-item-id="${escapeHtml(item.id)}" class="p-1.5 rounded-md bg-elevated hover:bg-brand hover:text-slate-950 text-brand border border-line transition-colors" title="Aktifkan Cue Ini Sekarang">
                 <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>
               </button>` : ''}
             <button type="button" data-action="move-item-up" data-item-id="${escapeHtml(item.id)}" ${idx === 0 ? 'disabled' : ''} class="p-1.5 rounded-md bg-elevated hover:bg-slate-700 disabled:opacity-30 text-slate-300 border border-line transition-colors" title="Geser Naik">
               <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><polyline points="18 15 12 9 6 15"></polyline></svg>
             </button>
             <button type="button" data-action="move-item-down" data-item-id="${escapeHtml(item.id)}" ${idx === stats.totalItems - 1 ? 'disabled' : ''} class="p-1.5 rounded-md bg-elevated hover:bg-slate-700 disabled:opacity-30 text-slate-300 border border-line transition-colors" title="Geser Turun">
               <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><polyline points="6 9 12 15 18 9"></polyline></svg>
             </button>
             <button type="button" data-action="edit-item" data-item-id="${escapeHtml(item.id)}" class="p-1.5 rounded-md bg-elevated hover:bg-slate-700 text-slate-200 border border-line transition-colors" title="Edit Sesi">
               <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>
             </button>
             <button type="button" data-action="delete-item" data-item-id="${escapeHtml(item.id)}" class="p-1.5 rounded-md bg-elevated hover:bg-red-900 hover:border-red-700 hover:text-red-200 text-slate-400 border border-line transition-colors" title="Hapus Sesi">
               <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6M14 11v6"></path></svg>
             </button>
           </div>
         </td>`
      : '';

    const mobileStatusPill = isActive
      ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-extrabold font-mono ${hasAnyAlert ? 'bg-red-600 text-white' : 'bg-emerald-500 text-slate-950'}">LIVE #${idx + 1}</span>`
      : isCompleted
        ? `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold font-mono bg-elevated text-slate-300 border border-line">#${idx + 1} Selesai</span>`
        : `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold font-mono bg-elevated text-slate-400 border border-line">#${idx + 1}</span>`;

    mobileCardsHtml.push(`
      <article ${isActive ? 'data-active-cue="1"' : ''} class="rounded-xl border p-3.5 space-y-2.5 ${mobileCardTone}">
        <div class="flex items-center justify-between gap-2 flex-wrap">
          <div class="flex items-center gap-2 flex-wrap">
            ${mobileStatusPill}
            <span class="font-mono text-xs font-bold text-white">${escapeHtml(item.startTime)} &ndash; ${escapeHtml(plannedEnd)}</span>
            <span class="px-2 py-0.5 rounded bg-elevated border border-line font-mono text-xs font-bold text-slate-200">${item.duration} mnt</span>
          </div>
          ${showProjected ? `<span class="px-2 py-0.5 rounded bg-red-950/90 border border-red-700/70 font-mono text-[11px] font-bold text-red-300">Est. ${escapeHtml(projectedStart)}</span>` : ''}
        </div>

        <div class="space-y-1">
          <div class="flex items-center gap-2 flex-wrap">
            <h3 class="text-sm font-extrabold text-white leading-snug">${escapeHtml(item.title)}</h3>
            ${item.hardTime ? renderFixedTimeBadge() : ''}
          </div>
          ${item.notes ? `<p class="text-xs text-slate-400 leading-relaxed">${escapeHtml(item.notes)}</p>` : ''}
        </div>

        <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-line/70 text-xs">
          <div class="text-slate-400">PIC: <strong class="text-slate-100">${escapeHtml(item.pic || '-')}</strong></div>
          ${(isActive || isCompleted) && item.actualStartTime ? `
            <div class="font-mono ${evalInfo.rowTone === 'red' ? 'text-red-300 font-bold' : 'text-slate-200'}">
              Aktual ${escapeHtml(item.actualStartTime.slice(0, 5))}${actualEndDisplay ? ` &ndash; ${actualEndDisplay}` : ''}
            </div>
          ` : ''}
        </div>

        ${(isActive || isCompleted) && item.actualStartTime ? `
          <div class="flex items-center justify-between gap-2 flex-wrap">
            ${renderDualStatusBadges(evalInfo, 'left')}
            ${canEditActual ? `
              <button type="button" data-action="edit-actual-end" data-item-id="${escapeHtml(item.id)}" class="cv-btn cv-btn-secondary cv-btn-xs">
                Edit Aktual
              </button>` : ''}
          </div>
        ` : ''}

        ${canWriteRooms ? `
          <div class="flex flex-wrap items-center gap-1.5 pt-2 border-t border-line/70">
            ${!isActive ? `
              <button type="button" data-action="jump-cue" data-item-id="${escapeHtml(item.id)}" class="cv-btn cv-btn-gold cv-btn-xs">
                Mulai Cue
              </button>` : ''}
            <button type="button" data-action="move-item-up" data-item-id="${escapeHtml(item.id)}" ${idx === 0 ? 'disabled' : ''} class="cv-btn cv-btn-secondary cv-btn-xs" aria-label="Geser Naik">Naik</button>
            <button type="button" data-action="move-item-down" data-item-id="${escapeHtml(item.id)}" ${idx === stats.totalItems - 1 ? 'disabled' : ''} class="cv-btn cv-btn-secondary cv-btn-xs" aria-label="Geser Turun">Turun</button>
            <button type="button" data-action="edit-item" data-item-id="${escapeHtml(item.id)}" class="cv-btn cv-btn-secondary cv-btn-xs">Edit</button>
            <button type="button" data-action="delete-item" data-item-id="${escapeHtml(item.id)}" class="cv-btn cv-btn-danger-outline cv-btn-xs">Hapus</button>
          </div>
        ` : ''}
      </article>
    `);

    return `
      <tr ${isActive ? 'id="active-cue-row"' : ''} class="${rowClass}">
        <td class="py-3.5 pl-4 pr-2 text-center align-top">${numCell}</td>
        <td class="py-3.5 px-3 align-top font-mono">
          <div class="font-bold text-sm ${isActive ? 'text-white' : 'text-slate-100'}">${escapeHtml(item.startTime)}</div>
          <div class="text-[11px] text-slate-500">&ndash; ${escapeHtml(plannedEnd)}</div>
          ${showProjected ? `<div class="mt-1 inline-block px-1.5 py-0.5 rounded bg-red-950/90 border border-red-700/70 text-[10px] font-bold text-red-300">Est. ${escapeHtml(projectedStart)}</div>` : ''}
        </td>
        <td class="py-3.5 px-3 align-top font-mono">
          <span class="inline-block px-2 py-0.5 rounded bg-elevated border border-line text-xs font-bold text-slate-200">${item.duration} mnt</span>
        </td>
        <td class="py-3.5 px-3 align-top">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="font-bold ${isActive ? 'text-base text-white' : 'text-slate-100'} ${hasAnyAlert && isActive ? 'text-red-100' : ''}">
              ${escapeHtml(item.title)}
            </span>
            ${item.hardTime ? renderFixedTimeBadge() : ''}
          </div>
          ${item.notes ? `<div class="text-xs text-slate-400 mt-1 leading-relaxed">${escapeHtml(item.notes)}</div>` : ''}
        </td>
        <td class="py-3.5 px-3 align-top">
          <span class="text-xs font-semibold text-slate-200">${escapeHtml(item.pic || '-')}</span>
        </td>
        <td class="py-3.5 px-3 align-top">
          ${actualCell}
        </td>
        ${adminActionsCell}
      </tr>
    `;
  }).join('');

  if (mobileCardsEl) {
    mobileCardsEl.innerHTML = mobileCardsHtml.join('');
  }
}


// ==================== 10. MODAL FORM OPENERS & DRAFT RUNDOWN BUILDER ====================
function renderDraftRundownRows() {
  const tbody = document.getElementById('room-draft-tbody');
  if (!tbody) return;
  if (state.draftItems.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="py-6 text-center text-xs text-slate-400">Belum ada baris sesi. Klik "+ Tambah Baris Sesi" di atas.</td></tr>`;
    return;
  }

  tbody.innerHTML = state.draftItems.map((row, idx) => {
    const endTime = addMinutesToHHMM(row.startTime, row.duration);
    let hasGap = false;
    let prevEnd = '';
    if (idx > 0 && !row.hardTime) {
      const prev = state.draftItems[idx - 1];
      prevEnd = addMinutesToHHMM(prev.startTime, prev.duration);
      hasGap = Boolean(prevEnd && row.startTime && row.startTime !== prevEnd);
    }

    return `
      <tr class="align-top" data-draft-row="${idx}">
        <td class="py-2.5 px-2.5 text-center font-mono text-slate-400 font-bold pt-3.5">${idx + 1}</td>
        <td class="py-2 px-2">
          <input type="time" data-draft-idx="${idx}" data-draft-field="startTime" value="${escapeHtml(row.startTime)}" class="w-full px-2 py-1.5 rounded bg-surface border ${hasGap ? 'border-orange-500' : 'border-line-strong'} focus:border-brand focus:outline-none text-xs text-white font-mono" />
          <div data-draft-end="${idx}" class="text-[10px] font-mono text-slate-500 mt-0.5">&ndash; ${escapeHtml(endTime || '--:--')}</div>
          <div data-draft-gap="${idx}" class="${hasGap ? '' : 'd-none '}text-[10px] text-orange-400 font-semibold mt-0.5">${hasGap ? `Gap (prev: ${escapeHtml(prevEnd)})` : ''}</div>
        </td>
        <td class="py-2 px-2">
          <input type="number" min="1" max="1440" data-draft-idx="${idx}" data-draft-field="duration" value="${escapeHtml(row.duration)}" class="w-full px-2 py-1.5 rounded bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs text-white font-mono" />
        </td>
        <td class="py-2 px-2">
          <input type="text" data-draft-idx="${idx}" data-draft-field="title" value="${escapeHtml(row.title)}" placeholder="Nama sesi..." class="w-full px-2.5 py-1.5 rounded bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs text-white placeholder-slate-500" />
        </td>
        <td class="py-2 px-2">
          <input type="text" data-draft-idx="${idx}" data-draft-field="pic" value="${escapeHtml(row.pic)}" placeholder="PIC..." class="w-full px-2.5 py-1.5 rounded bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs text-white placeholder-slate-500" />
        </td>
        <td class="py-2 px-2">
          <input type="text" data-draft-idx="${idx}" data-draft-field="notes" value="${escapeHtml(row.notes)}" placeholder="Opsional..." class="w-full px-2.5 py-1.5 rounded bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs text-white placeholder-slate-500" />
        </td>
        <td class="py-2.5 px-2 text-center">
          <label class="inline-flex flex-col items-center gap-1 cursor-pointer select-none">
            <input type="checkbox" data-draft-idx="${idx}" data-draft-field="hardTime" ${row.hardTime ? 'checked' : ''} class="w-4 h-4 rounded accent-orange-500 cursor-pointer" />
            ${row.hardTime ? `<span class="px-1 py-0.5 rounded bg-orange-500/20 text-orange-300 border border-orange-500/40 font-mono text-[9px] font-bold">FIXED</span>` : `<span class="text-[10px] text-slate-500">Auto</span>`}
          </label>
        </td>
        <td class="py-2.5 px-2 text-center">
          <button type="button" data-action="remove-draft-row" data-draft-idx="${idx}" class="p-1.5 rounded bg-elevated hover:bg-red-900 hover:text-red-200 text-slate-400 border border-line transition-colors" title="Hapus Baris">
            <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

function cascadeDraftFrom(startIdx) {
  for (let i = startIdx + 1; i < state.draftItems.length; i++) {
    if (state.draftItems[i].hardTime) break;
    const prev = state.draftItems[i - 1];
    const nextStart = addMinutesToHHMM(prev.startTime, prev.duration);
    if (nextStart) state.draftItems[i].startTime = nextStart;
  }
}

// In-place DOM sync for cascaded draft rows so active <input type="time"> is NEVER destroyed mid-typing
function syncDraftCascadeDom(changedIdx) {
  const tbody = document.getElementById('room-draft-tbody');
  if (!tbody) return;
  cascadeDraftFrom(changedIdx);

  for (let i = 0; i < state.draftItems.length; i++) {
    const row = state.draftItems[i];
    const endTime = addMinutesToHHMM(row.startTime, row.duration);
    const endEl = tbody.querySelector(`[data-draft-end="${i}"]`);
    if (endEl) {
      endEl.textContent = `– ${endTime || '--:--'}`;
    }

    // Only update startTime input value for downstream rows (never overwrite the row currently being edited!)
    const startInput = tbody.querySelector(`input[data-draft-idx="${i}"][data-draft-field="startTime"]`);
    if (startInput && i > changedIdx && document.activeElement !== startInput) {
      startInput.value = row.startTime || '';
    }

    let hasGap = false;
    let prevEnd = '';
    if (i > 0 && !row.hardTime) {
      const prev = state.draftItems[i - 1];
      prevEnd = addMinutesToHHMM(prev.startTime, prev.duration);
      hasGap = Boolean(prevEnd && row.startTime && row.startTime !== prevEnd);
    }
    if (startInput) {
      startInput.classList.toggle('border-orange-500', hasGap);
      startInput.classList.toggle('border-line-strong', !hasGap);
    }
    const gapEl = tbody.querySelector(`[data-draft-gap="${i}"]`);
    if (gapEl) {
      gapEl.classList.toggle('d-none', !hasGap);
      gapEl.textContent = hasGap ? `Gap (prev: ${prevEnd})` : '';
    }
  }
}

function addDraftRundownRow() {
  let defaultStart = formatHHMM(new Date());
  if (state.draftItems.length > 0) {
    const last = state.draftItems[state.draftItems.length - 1];
    defaultStart = addMinutesToHHMM(last.startTime, last.duration) || defaultStart;
  }
  state.draftItems.push({
    startTime: defaultStart,
    duration: 15,
    title: '',
    pic: '',
    notes: '',
    hardTime: false
  });
  renderDraftRundownRows();
}

function updateDraftRundownVisibility() {
  const checked = document.getElementById('room-input-with-rundown').checked;
  const section = document.getElementById('room-draft-rundown-section');

  if (checked) {
    section.classList.remove('d-none');
    if (state.draftItems.length === 0) {
      addDraftRundownRow();
    } else {
      renderDraftRundownRows();
    }
  } else {
    section.classList.add('d-none');
  }
}

function closeRoomForm() {
  const targetView = state.roomFormReturnView && state.roomFormReturnView !== 'room-form'
    ? state.roomFormReturnView
    : 'monitor';
  state.roomFormReturnView = '';
  state.view = targetView;
  renderAll();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

async function openRoomModal(roomId = null, presetEventGroupId = '') {
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengelola Rooms.')) return;
  const { ensureAttendanceSubscribed, initRoomEventGroupAndAssign } = await import('./attendance.js');
  ensureAttendanceSubscribed();
  const isEdit = Boolean(roomId && state.rooms[roomId]);
  document.getElementById('modal-room-title').textContent = isEdit
    ? 'Edit Informasi Ruangan & Assign PIC'
    : (presetEventGroupId ? 'Tambah Rundown ke Event Group' : 'Tambah Ruangan Baru');
  document.getElementById('room-form-id').value = isEdit ? roomId : '';

  const toggleWrap = document.getElementById('room-draft-rundown-toggle-wrap');
  const withRundownCheck = document.getElementById('room-input-with-rundown');
  withRundownCheck.checked = false;
  state.draftItems = [];

  if (isEdit) {
    const r = state.rooms[roomId];
    document.getElementById('room-input-name').value = r.name || '';
    document.getElementById('room-input-event').value = r.eventTitle || '';
    document.getElementById('room-input-location').value = r.location || '';
    document.getElementById('room-input-date').value = r.date || todayISO();
    toggleWrap.classList.add('d-none');
  } else {
    document.getElementById('room-input-name').value = '';
    document.getElementById('room-input-event').value = '';
    document.getElementById('room-input-location').value = '';
    document.getElementById('room-input-date').value = todayISO();
    toggleWrap.classList.remove('d-none');
  }
  initRoomEventGroupAndAssign({ roomId: isEdit ? roomId : null, presetEventGroupId });
  updateDraftRundownVisibility();
  if (state.view !== 'room-form') {
    state.roomFormReturnView = state.view || 'monitor';
  }
  state.view = 'room-form';
  renderAll();
  window.scrollTo({ top: 0, behavior: 'instant' });
  setTimeout(() => document.getElementById(presetEventGroupId ? 'room-input-name' : 'room-input-event')?.focus(), 40);
}

function updateItemGapWarningUI() {
  const room = state.rooms[state.selectedRoomId];
  const warnBox = document.getElementById('item-gap-warning');
  const warnText = document.getElementById('item-gap-warning-text');
  if (!room) {
    warnBox.classList.add('d-none');
    return;
  }
  const existingId = document.getElementById('item-form-id').value || null;
  const startTime = document.getElementById('item-input-start').value;
  const isHardTime = document.getElementById('item-input-hardtime').checked;
  const gap = checkItemGap(room, existingId, startTime, isHardTime);

  if (gap.hasGap) {
    warnText.textContent = `Perhatian: Jam mulai (${startTime}) berbeda dengan jam selesai sesi sebelumnya (${gap.prevEnd}), sehingga akan ada gap waktu. Centang "Hard Time" jika sesi ini memang memiliki jam tetap.`;
    warnBox.classList.remove('d-none');
  } else {
    warnBox.classList.add('d-none');
  }
}

function openItemModal(itemId = null, focusActualTime = false) {
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengelola Rooms.')) return;
  const room = state.rooms[state.selectedRoomId];
  if (!room) return;

  const items = getSortedItems(room);
  const isEdit = Boolean(itemId && room.items && room.items[itemId]);
  document.getElementById('modal-item-title').textContent = isEdit ? 'Edit Item Rundown' : 'Tambah Item Rundown';
  document.getElementById('item-form-id').value = isEdit ? itemId : '';

  const cascadeWrap = document.getElementById('item-cascade-wrap');
  const cascadeCheck = document.getElementById('item-input-cascade');
  const hardTimeCheck = document.getElementById('item-input-hardtime');
  const actualTimeWrap = document.getElementById('item-actual-time-wrap');
  const actualStartInput = document.getElementById('item-input-actual-start');
  const actualEndCol = document.getElementById('item-actual-end-col');
  const actualEndInput = document.getElementById('item-input-actual-end');
  const actualTimeHint = document.getElementById('item-actual-time-hint');

  if (isEdit) {
    const item = room.items[itemId];
    const idx = items.findIndex(i => i.id === itemId);
    document.getElementById('item-input-start').value = item.startTime || '09:00';
    document.getElementById('item-input-duration').value = item.duration || 15;
    document.getElementById('item-input-title').value = item.title || '';
    document.getElementById('item-input-pic').value = item.pic || '';
    document.getElementById('item-input-notes').value = item.notes || '';
    hardTimeCheck.checked = Boolean(item.hardTime);

    // Show cascade option if there are items below this item
    if (idx >= 0 && idx < items.length - 1) {
      cascadeWrap.classList.remove('d-none');
      cascadeCheck.checked = true;
    } else {
      cascadeWrap.classList.add('d-none');
      cascadeCheck.checked = false;
    }

    // Actual Start editable for active OR completed; Actual End ONLY for completed
    if (item.cueState === 'completed') {
      actualTimeWrap.classList.remove('d-none');
      actualStartInput.value = item.actualStartTime ? item.actualStartTime.slice(0, 5) : '';
      actualEndCol.classList.remove('d-none');
      actualEndInput.value = item.actualEndTime ? item.actualEndTime.slice(0, 5) : '';
      actualTimeHint.textContent = 'Sesi sudah selesai — Anda bisa mengoreksi Jam Mulai Aktual maupun Jam Selesai Aktual (status Delay dihitung ulang otomatis).';
    } else if (item.cueState === 'active') {
      actualTimeWrap.classList.remove('d-none');
      actualStartInput.value = item.actualStartTime ? item.actualStartTime.slice(0, 5) : '';
      actualEndCol.classList.add('d-none');
      actualEndInput.value = '';
      actualTimeHint.textContent = 'Sesi sedang berjalan — Anda bisa mengoreksi Jam Mulai Aktual (status On Time / Delay & timer otomatis menyesuaikan).';
    } else {
      actualTimeWrap.classList.add('d-none');
      actualStartInput.value = '';
      actualEndCol.classList.add('d-none');
      actualEndInput.value = '';
    }
  } else {
    // Smart default: auto-calculate start time from last item's end time
    let defaultStart = formatHHMM(new Date());
    if (items.length > 0) {
      const last = items[items.length - 1];
      defaultStart = addMinutesToHHMM(last.startTime, last.duration) || defaultStart;
    }
    document.getElementById('item-input-start').value = defaultStart;
    document.getElementById('item-input-duration').value = 15;
    document.getElementById('item-input-title').value = '';
    document.getElementById('item-input-pic').value = '';
    document.getElementById('item-input-notes').value = '';
    hardTimeCheck.checked = false;
    cascadeWrap.classList.add('d-none');
    cascadeCheck.checked = false;
    actualTimeWrap.classList.add('d-none');
    actualStartInput.value = '';
    actualEndCol.classList.add('d-none');
    actualEndInput.value = '';
  }

  updateItemGapWarningUI();
  openModal('modal-item');
  setTimeout(() => {
    if (focusActualTime && !actualTimeWrap.classList.contains('d-none')) {
      actualStartInput.focus();
    } else {
      document.getElementById('item-input-title').focus();
    }
  }, 40);
}

// Delete active room / event with confirmation + automatic Event Group & picAttendance cleanup
function confirmDeleteRoom(roomId) {
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengelola Rooms.')) return;
  const room = state.rooms[roomId];
  if (!room) return;
  if (room.showState === 'live') {
    showToast('Event sedang berjalan (LIVE) dan tidak dapat dihapus. Reset atau selesaikan show terlebih dahulu.', 'error');
    return;
  }
  const evgId = String(room.eventGroupId || '').trim();
  const siblingActiveCount = evgId
    ? Object.entries(state.rooms || {}).filter(([rid, r]) => rid !== roomId && r && r.eventGroupId === evgId).length
    : 0;
  const cleanupHint = siblingActiveCount > 0
    ? ' Ruangan lain dalam Event Group ini beserta data absensi grup akan tetap dipertahankan.'
    : ' Jika tidak ada rundown lain di Event Group ini, data Event Group, absensi, dan fee terkait akan ikut dihapus otomatis.';

  openConfirm({
    title: 'Hapus Event / Ruangan?',
    message: `Apakah kamu yakin akan menghapus event "${room.name}" ini? Seluruh daftar sesi rundown di dalam ruangan ini akan ikut terhapus permanen.${cleanupHint}`,
    okText: 'Ya, Hapus',
    cancelText: 'Tidak',
    danger: true,
    onConfirm: async () => {
      const latestRoom = state.rooms[roomId];
      if (latestRoom && latestRoom.showState === 'live') {
        showToast('Event sedang berjalan (LIVE) dan tidak dapat dihapus.', 'error');
        return;
      }
      const roomSnapshot = latestRoom ? { ...latestRoom, id: roomId } : { ...room, id: roomId };
      try {
        await remove(ref(db, `rooms/${roomId}`));
        const { cleanupEventGroupAndAttendanceAfterRoomDelete } = await import('./attendance.js');
        const cleanup = await cleanupEventGroupAndAttendanceAfterRoomDelete(roomId, roomSnapshot, 'rooms');
        logAccountActivity({
          action: 'room_delete',
          category: 'rundown',
          detail: cleanup?.cleanedGroup
            ? `Menghapus ruangan "${room.name}" beserta Event Group & ${cleanup.removedAttendanceCount} data absensi terkait`
            : `Menghapus ruangan "${room.name}"`,
          target: roomId
        });
        if (state.selectedRoomId === roomId) {
          navigateTo('monitor');
        }
        showToast(
          cleanup?.cleanedGroup
            ? `Event "${room.name}" beserta data absensi & fee terkait berhasil dihapus.`
            : `Event "${room.name}" berhasil dihapus.`,
          'info'
        );
      } catch (err) {
        handleWriteError(err, 'Gagal menghapus event.');
      }
    }
  });
}

export {
  addDraftRundownRow,
  cascadeDraftFrom,
  closeRoomForm,
  confirmDeleteRoom,
  openItemModal,
  openRoomModal,
  renderDraftRundownRows,
  renderRoomDetail,
  syncDraftCascadeDom,
  updateDraftRundownVisibility,
  updateItemGapWarningUI
};
