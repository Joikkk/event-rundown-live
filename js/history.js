import {
  cleanupEventGroupAndAttendanceAfterRoomDelete,
  reactivateEventGroupOnRoomRestore
} from './attendance.js';
import {
  db,
  limitToLast,
  onValue,
  orderByChild,
  query,
  ref,
  remove,
  update
} from './firebase.js';
import {
  navigateTo,
  renderAll,
  scheduleRender
} from './main.js';
import {
  hasPermission,
  logAccountActivity
} from './permissions.js';
import {
  state
} from './state.js';
import {
  closeModal,
  computeRoomStats,
  escapeHtml,
  evaluateSessionDualStatus,
  findHistoryRoomById,
  formatDateTimeReadable,
  getHistoryRoomList,
  getSortedItems,
  handleWriteError,
  openConfirm,
  renderDualStatusBadges,
  renderFixedTimeBadge,
  requirePermission,
  showToast
} from './utils.js';

// Admin-Only Lazy Paginated History Subscription (/history) — NEVER subscribed for Guests or until History is opened
function unsubscribeAdminHistory() {
  if (typeof state.historyUnsub === 'function') {
    try {
      state.historyUnsub();
    } catch (_) {}
    state.historyUnsub = null;
  }
  state.historyRooms = {};
  state.hasSeparateHistoryAccess = false;
  state.historySubscribed = false;
  state.historyLoading = false;
  state.historyHasMore = false;
  state.historyLimit = 50;
}

function subscribeAdminHistory(limitCount = state.historyLimit || 50) {
  if (typeof state.historyUnsub === 'function') {
    try {
      state.historyUnsub();
    } catch (_) {}
    state.historyUnsub = null;
  }
  if (!hasPermission('historyRead')) return;
  state.historyLimit = limitCount;
  state.historySubscribed = true;
  state.historyLoading = true;
  const histQuery = query(
    ref(db, 'history'),
    orderByChild('completedAt'),
    limitToLast(limitCount)
  );
  state.historyUnsub = onValue(
    histQuery,
    (snapshot) => {
      state.hasSeparateHistoryAccess = true;
      const val = snapshot.val() || {};
      state.historyRooms = val;
      state.historyLoading = false;
      state.historyHasMore = Object.keys(val).length >= state.historyLimit;
      scheduleRender();
    },
    (error) => {
      // Graceful fallback if /history node is not yet enabled in database rules
      state.hasSeparateHistoryAccess = false;
      state.historyRooms = {};
      state.historyLoading = false;
      state.historyHasMore = false;
      if (error && error.code !== 'PERMISSION_DENIED') {
        console.warn('History node read fallback:', error.message);
      }
      scheduleRender();
    }
  );
}

function ensureHistorySubscribed() {
  if (!hasPermission('historyRead')) return;
  if (!state.historySubscribed) {
    subscribeAdminHistory(state.historyLimit || 50);
  }
}

function loadMoreHistory() {
  if (!hasPermission('historyRead') || state.historyLoading) return;
  const nextLimit = (state.historyLimit || 50) + 50;
  subscribeAdminHistory(nextLimit);
  renderHistoryView(getHistoryRoomList());
}


// ---------- 7C. HISTORY VIEW RENDER (ADMIN ONLY, DYNAMIC DOM) ----------
function unmountHistoryView() {
  const viewEl = document.getElementById('view-history');
  if (!viewEl) return;
  viewEl.innerHTML = '';
  viewEl.classList.add('d-none');
}

function ensureHistoryViewMounted() {
  const viewEl = document.getElementById('view-history');
  if (!viewEl || !state.isAdmin) return false;
  viewEl.classList.remove('d-none');

  if (!document.getElementById('history-list')) {
    viewEl.innerHTML = `
      <div class="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">History Event &amp; Riwayat Keterlambatan</h1>
          <p class="text-sm text-slate-400 mt-1">Arsip ruangan dan rundown yang telah selesai lengkap dengan catatan waktu aktual dan delay per sesi.</p>
        </div>

        <div class="w-full sm:w-72">
          <div class="relative">
            <svg class="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="11" cy="11" r="8"></circle>
              <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
            </svg>
            <input id="history-search" type="search" value="${escapeHtml(state.historySearch)}" placeholder="Cari ruangan atau event..." class="w-full pl-9 pr-3 py-2 rounded-lg bg-surface border border-line focus:border-brand focus:outline-none text-sm text-white placeholder-slate-500" />
          </div>
        </div>
      </div>

      <div id="history-list" class="space-y-4"></div>

      <div id="history-pagination" class="d-none flex justify-center pt-2">
        <button type="button" data-action="history-load-more" class="px-5 py-2.5 rounded-xl bg-surface hover:bg-elevated border border-line-strong text-xs sm:text-sm font-bold text-slate-200 transition-colors">
          Muat lebih banyak
        </button>
      </div>

      <div id="history-empty" class="d-none bg-surface border border-line rounded-2xl p-12 text-center">
        <div class="w-14 h-14 mx-auto rounded-2xl bg-elevated border border-line flex items-center justify-center text-slate-400 mb-4">
          <svg class="w-7 h-7" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <circle cx="12" cy="12" r="10"></circle>
            <polyline points="12 6 12 12 16 14"></polyline>
          </svg>
        </div>
        <h2 class="text-lg font-bold text-white">Belum Ada Riwayat Event</h2>
        <p class="text-sm text-slate-400 max-w-md mx-auto mt-1.5">
          Ruangan yang telah selesai akan otomatis dipindahkan ke halaman ini beserta seluruh catatan keterlambatannya.
        </p>
      </div>
    `;

    const searchInput = document.getElementById('history-search');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        state.historySearch = e.target.value;
        renderHistoryView(getHistoryRoomList());
      });
    }
  }
  return true;
}

function renderHistoryView(historyRooms) {
  if (!state.isAdmin || state.view !== 'history') {
    unmountHistoryView();
    return;
  }

  ensureHistorySubscribed();
  if (!ensureHistoryViewMounted()) return;

  const listEl = document.getElementById('history-list');
  const emptyEl = document.getElementById('history-empty');
  const pagEl = document.getElementById('history-pagination');
  if (!listEl || !emptyEl) return;

  if (state.historyLoading && historyRooms.length === 0) {
    emptyEl.classList.add('d-none');
    if (pagEl) pagEl.classList.add('d-none');
    listEl.innerHTML = `<div class="bg-surface border border-line rounded-2xl p-8 text-center text-sm text-slate-400">Memuat riwayat event...</div>`;
    return;
  }

  if (historyRooms.length === 0) {
    listEl.innerHTML = '';
    emptyEl.classList.remove('d-none');
    if (pagEl) pagEl.classList.add('d-none');
    return;
  }

  emptyEl.classList.add('d-none');
  listEl.innerHTML = historyRooms.map(room => {
    const stats = computeRoomStats(room);
    const hasAnyDelay = stats.delayedCount > 0;
    const onTimeRate = stats.triggeredCount > 0
      ? Math.round((stats.onTimeCount / stats.triggeredCount) * 100)
      : 100;

    return `
      <article class="bg-surface border ${hasAnyDelay ? 'border-red-800/70' : 'border-line'} rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div class="space-y-1.5 min-w-0">
          <div class="flex items-center gap-2.5 flex-wrap">
            <h2 class="text-lg font-extrabold text-white truncate">${escapeHtml(room.eventTitle || room.name)}</h2>
            <span class="px-2 py-0.5 rounded bg-elevated border border-line text-[11px] font-bold uppercase tracking-wider text-slate-300">SELESAI</span>
            ${hasAnyDelay
              ? `<span class="px-2.5 py-0.5 rounded bg-red-600 text-white font-mono text-xs font-bold">MAX DELAY +${stats.maxDelay} MNT</span>`
              : `<span class="px-2.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-mono text-xs font-bold">ALL ON TIME</span>`
            }
          </div>
          <p class="text-sm text-slate-400">
            ${escapeHtml(room.name || 'Ruangan')}${room.location ? ` &bull; ${escapeHtml(room.location)}` : ''} &bull; Selesai: <span class="text-slate-300 font-medium">${formatDateTimeReadable(room.completedAt)}</span>
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-3 sm:gap-5 shrink-0">
          <div class="flex items-center gap-4 px-4 py-2.5 rounded-xl bg-canvas border border-line font-mono text-xs">
            <div>
              <span class="text-slate-500 block text-[10px]">SESI</span>
              <strong class="text-white text-sm">${stats.totalItems}</strong>
            </div>
            <div class="w-px h-7 bg-line"></div>
            <div>
              <span class="text-slate-500 block text-[10px]">ON TIME</span>
              <strong class="text-emerald-400 text-sm">${onTimeRate}%</strong>
            </div>
            <div class="w-px h-7 bg-line"></div>
            <div>
              <span class="text-slate-500 block text-[10px]">DELAYED</span>
              <strong class="${hasAnyDelay ? 'text-red-400' : 'text-slate-300'} text-sm">${stats.delayedCount} sesi</strong>
            </div>
          </div>

          <button type="button" data-action="open-history-detail" data-room-id="${escapeHtml(room.id)}" class="px-4 py-2.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs sm:text-sm font-semibold text-white transition-colors">
            Lihat Riwayat Delay
          </button>
        </div>
      </article>
    `;
  }).join('');

  if (pagEl) {
    pagEl.classList.toggle('d-none', !state.historyHasMore);
    const loadBtn = pagEl.querySelector('[data-action="history-load-more"]');
    if (loadBtn) {
      loadBtn.disabled = state.historyLoading;
      loadBtn.textContent = state.historyLoading ? 'Memuat...' : 'Muat lebih banyak';
    }
  }
}

function renderHistoryDetailModal(roomId) {
  if (!state.isAdmin) {
    closeModal('modal-history-detail');
    return;
  }
  const room = findHistoryRoomById(roomId);
  if (!room) {
    closeModal('modal-history-detail');
    return;
  }
  state.historyDetailRoomId = roomId;
  const stats = computeRoomStats(room);

  document.getElementById('history-modal-title').textContent = room.eventTitle || room.name;
  document.getElementById('history-modal-subtitle').textContent =
    `${room.name || 'Ruangan'}${room.location ? ` • ${room.location}` : ''} • Selesai ${formatDateTimeReadable(room.completedAt)}`;

  const body = document.getElementById('history-modal-body');
  body.innerHTML = `
    <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
      <div class="p-3.5 rounded-xl bg-canvas border border-line">
        <div class="text-[11px] font-semibold uppercase text-slate-400">Total Sesi</div>
        <div class="font-mono text-xl font-extrabold text-white mt-0.5">${stats.totalItems}</div>
      </div>
      <div class="p-3.5 rounded-xl bg-canvas border border-line">
        <div class="text-[11px] font-semibold uppercase text-slate-400">Sesi On Time</div>
        <div class="font-mono text-xl font-extrabold text-emerald-400 mt-0.5">${stats.onTimeCount}</div>
      </div>
      <div class="p-3.5 rounded-xl ${stats.delayedCount > 0 ? 'bg-red-950/50 border-red-700/80' : 'bg-canvas border-line'} border">
        <div class="text-[11px] font-semibold uppercase text-slate-400">Sesi Delay</div>
        <div class="font-mono text-xl font-extrabold ${stats.delayedCount > 0 ? 'text-red-400' : 'text-slate-300'} mt-0.5">${stats.delayedCount}</div>
      </div>
      <div class="p-3.5 rounded-xl ${stats.maxDelay > 0 ? 'bg-red-950/50 border-red-700/80' : 'bg-canvas border-line'} border">
        <div class="text-[11px] font-semibold uppercase text-slate-400">Delay Terlama</div>
        <div class="font-mono text-xl font-extrabold ${stats.maxDelay > 0 ? 'text-red-400' : 'text-emerald-400'} mt-0.5">${stats.maxDelay > 0 ? `+${stats.maxDelay} mnt` : '0 mnt'}</div>
      </div>
    </div>

    <div class="border border-line rounded-xl overflow-hidden">
      <div class="overflow-x-auto">
        <table class="w-full text-left border-collapse min-w-[640px] text-xs sm:text-sm">
          <thead>
            <tr class="bg-elevated/80 border-b border-line text-[11px] font-bold uppercase tracking-wider text-slate-400">
              <th class="py-3 pl-4 pr-2 w-10">#</th>
              <th class="py-3 px-3">Rencana</th>
              <th class="py-3 px-3">Aktual</th>
              <th class="py-3 px-3">Nama Sesi</th>
              <th class="py-3 px-3">PIC</th>
              <th class="py-3 pl-3 pr-4 text-right">Status Keterlambatan</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-line/70">
            ${stats.items.map((item, idx) => {
              const evalInfo = evaluateSessionDualStatus(item, { isActive: false, isCompleted: true });
              const rowBg = evalInfo.rowTone === 'green'
                ? 'cue-row-eval-green'
                : evalInfo.rowTone === 'red'
                  ? 'cue-row-eval-red'
                  : '';
              const actStart = item.actualStartTime ? item.actualStartTime.slice(0, 5) : '-';
              const actEnd = item.actualEndTime ? ` – ${item.actualEndTime.slice(0, 5)}` : '';
              return `
                <tr class="${rowBg}">
                  <td class="py-3 pl-4 pr-2 font-mono text-slate-400">${idx + 1}</td>
                  <td class="py-3 px-3 font-mono text-slate-200">${escapeHtml(item.startTime)} <span class="text-slate-500">(${item.duration}m)</span></td>
                  <td class="py-3 px-3 font-mono ${evalInfo.rowTone === 'red' ? 'text-red-300 font-bold' : 'text-slate-300'}">${escapeHtml(actStart + actEnd)}</td>
                  <td class="py-3 px-3 font-semibold text-white">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span>${escapeHtml(item.title)}</span>
                      ${item.hardTime ? renderFixedTimeBadge() : ''}
                    </div>
                  </td>
                  <td class="py-3 px-3 text-slate-300">${escapeHtml(item.pic || '-')}</td>
                  <td class="py-3 pl-3 pr-4 text-right">${renderDualStatusBadges(evalInfo, 'right')}</td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  const adminActions = document.getElementById('history-modal-admin-actions');
  if (hasPermission('historyWrite')) {
    adminActions.innerHTML = `
      <button type="button" data-action="restore-room" data-room-id="${escapeHtml(roomId)}" class="px-3.5 py-2 rounded-lg bg-surface hover:bg-elevated border border-line-strong text-xs font-semibold text-slate-200 transition-colors">
        Aktifkan Kembali
      </button>
      <button type="button" data-action="purge-history-room" data-room-id="${escapeHtml(roomId)}" class="px-3.5 py-2 rounded-lg bg-red-950/70 hover:bg-red-900 border border-red-800 text-xs font-semibold text-red-200 transition-colors">
        Hapus Permanen
      </button>
    `;
  } else {
    adminActions.innerHTML = '';
  }
}


// Restore room from History back to Active
async function restoreHistoryRoom(roomId) {
  if (!requirePermission('historyWrite', 'Akun Anda tidak memiliki izin untuk mengelola History.')) return;
  const histRoom = findHistoryRoomById(roomId);
  if (!histRoom) return;
  try {
    if (histRoom._historySource === 'history') {
      const restored = JSON.parse(JSON.stringify(histRoom));
      delete restored.id;
      delete restored._historySource;
      restored.status = 'active';
      restored.showState = 'standby';
      restored.completedAt = null;
      await update(ref(db), {
        [`rooms/${roomId}`]: restored,
        [`history/${roomId}`]: null
      });
    } else {
      await update(ref(db), {
        [`rooms/${roomId}/status`]: 'active',
        [`rooms/${roomId}/showState`]: 'standby',
        [`rooms/${roomId}/completedAt`]: null
      });
    }
    await reactivateEventGroupOnRoomRestore(roomId, histRoom);
    logAccountActivity({
      action: 'history_restore',
      category: 'rundown',
      detail: `Mengembalikan ruangan "${histRoom.name}" dari History ke Monitor`,
      target: roomId
    });
    closeModal('modal-history-detail');
    showToast('Ruangan dipulihkan ke Rundown Monitor.', 'success');
    navigateTo('room', roomId);
  } catch (err) {
    handleWriteError(err, 'Gagal memulihkan ruangan.');
  }
}


// Permanently delete room from History (with automatic Event Group & picAttendance cleanup)
function confirmPurgeHistoryRoom(roomId) {
  if (!requirePermission('historyWrite', 'Akun Anda tidak memiliki izin untuk menghapus History.')) return;
  const room = findHistoryRoomById(roomId);
  if (!room) return;
  openConfirm({
    title: 'Hapus Permanen dari History?',
    message: `Data arsip dan riwayat keterlambatan "${room.name}" akan dihapus permanen dari server. Jika tidak ada rundown lain di Event Group ini, data Event Group, absensi, dan fee terkait akan ikut dihapus otomatis. Tindakan ini tidak dapat dibatalkan.`,
    okText: 'Hapus Permanen',
    danger: true,
    onConfirm: async () => {
      try {
        const targetPath = room._historySource === 'history' ? `history/${roomId}` : `rooms/${roomId}`;
        const roomSnapshot = { ...room, id: roomId };
        await remove(ref(db, targetPath));
        const cleanup = await cleanupEventGroupAndAttendanceAfterRoomDelete(roomId, roomSnapshot, 'history');
        logAccountActivity({
          action: 'history_delete',
          category: 'rundown',
          detail: cleanup?.cleanedGroup
            ? `Menghapus permanen arsip History "${room.name}" beserta Event Group & ${cleanup.removedAttendanceCount} data absensi terkait`
            : `Menghapus permanen arsip History "${room.name}"`,
          target: roomId
        });
        closeModal('modal-history-detail');
        showToast(
          cleanup?.cleanedGroup
            ? 'Riwayat ruangan beserta data absensi & fee terkait dihapus permanen.'
            : 'Riwayat ruangan dihapus permanen.',
          'info'
        );
      } catch (err) {
        handleWriteError(err, 'Gagal menghapus riwayat.');
      }
    }
  });
}

// Reorder Item Up / Down with Automatic Time Recalculation & Hard Time Warning

// Export History Room to CSV (Admin Only)
function exportHistoryCSV(roomId) {
  if (!requirePermission('historyRead', 'Akun Anda tidak memiliki izin untuk export History.')) return;
  const room = findHistoryRoomById(roomId);
  if (!room) return;
  const items = getSortedItems(room);
  const header = ['No', 'Jam Rencana', 'Durasi (Mnt)', 'Fixed Time', 'Mulai Aktual', 'Selesai Aktual', 'Status/Delay (Mnt)', 'Nama Sesi', 'PIC', 'Catatan'];
  const rows = items.map((it, idx) => {
    const d = typeof it.delayMinutes === 'number'
      ? (it.delayMinutes > 0 ? `DELAY +${it.delayMinutes}` : it.delayMinutes < 0 ? `EARLY ${it.delayMinutes}` : 'ON TIME')
      : '-';
    return [
      idx + 1,
      it.startTime || '',
      it.duration || '',
      it.hardTime ? 'Ya' : 'Tidak',
      it.actualStartTime || '-',
      it.actualEndTime || '-',
      d,
      it.title || '',
      it.pic || '',
      it.notes || ''
    ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(',');
  });

  const csv = [header.join(','), ...rows].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `rundown-history-${(room.name || 'event').toLowerCase().replace(/[^a-z0-9]+/g, '-')}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export {
  confirmPurgeHistoryRoom,
  ensureHistorySubscribed,
  exportHistoryCSV,
  loadMoreHistory,
  renderHistoryDetailModal,
  renderHistoryView,
  restoreHistoryRoom,
  subscribeAdminHistory,
  unmountHistoryView,
  unsubscribeAdminHistory
};
