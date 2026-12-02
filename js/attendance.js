import {
  db,
  get,
  onValue,
  push,
  ref,
  update
} from './firebase.js';
import {
  scheduleRender
} from './main.js';
import {
  getActorLabel,
  hasPermission,
  isMasterUser,
  isMemberUser,
  logAccountActivity
} from './permissions.js';
import {
  state
} from './state.js';
import {
  clampText,
  closeModal,
  escapeHtml,
  formatDateReadable,
  formatDateTimeReadable,
  formatHHMM,
  getSortedItems,
  handleWriteError,
  openModal,
  requirePermission,
  serverNow,
  showToast,
  todayISO
} from './utils.js';

// ==================== 1. FORMATTERS & HELPERS ====================
function formatRupiah(amount) {
  const num = Number(amount || 0);
  if (!Number.isFinite(num)) return 'Rp 0';
  return `Rp ${Math.max(0, Math.round(num)).toLocaleString('id-ID')}`;
}

function sanitizeFeeAmount(raw) {
  const cleaned = String(raw ?? '').replace(/[^\d]/g, '');
  const n = parseInt(cleaned, 10);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, 100000000);
}

function parseEventStartMs(dateStr, startTimeStr) {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '')) ? dateStr : todayISO();
  const t = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(startTimeStr || '')) ? startTimeStr : '08:00';
  const [y, mo, da] = d.split('-').map(Number);
  const [hh, mm] = t.split(':').map(Number);
  return new Date(y, mo - 1, da, hh, mm, 0, 0).getTime();
}

function getEarliestItemStartTime(room) {
  if (!room || !room.items) return '';
  const items = getSortedItems(room);
  for (const it of items) {
    if (it.startTime && /^([01]\d|2[0-3]):[0-5]\d$/.test(it.startTime)) {
      return it.startTime;
    }
  }
  return '';
}

const DEFAULT_FEE_PIC = 50000;
const DEFAULT_FEE_KOOR = 75000;

function getDefaultFeeForRole(role) {
  return role === 'Koor' ? DEFAULT_FEE_KOOR : DEFAULT_FEE_PIC;
}

function getLivePicEventRole(picId, picObj = null) {
  const p = picObj || (picId ? state.pics?.[picId] : null);
  if (p?.linkedUid && state.userAccounts?.[p.linkedUid]) {
    const accRole = state.userAccounts[p.linkedUid].role;
    if (accRole === 'Koor') return 'Koor';
    if (accRole === 'Admin') return 'Admin';
    return 'PIC';
  }
  if (p?.accountRole === 'Koor') return 'Koor';
  if (p?.accountRole === 'Admin') return 'Admin';
  return 'PIC';
}

function getPicDefaultEventRole(picObj, picId = '') {
  return getLivePicEventRole(picId, picObj) === 'Koor' ? 'Koor' : 'PIC';
}

function renderAssigneeRoleBadge(role) {
  if (role === 'Koor') {
    return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-emerald-500/15 text-emerald-300 border border-emerald-500/40"><span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>Koor</span>`;
  }
  return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-elevated text-slate-300 border border-slate-600"><span class="w-1.5 h-1.5 rounded-full bg-slate-400"></span>PIC</span>`;
}

// 5-Status Resolver (Member POV & PIC Fee Detail)
// 1) Waiting Approval (oren): Hadir, belum di-approve Koor/Admin (fee disembunyikan)
// 2) Rejected (merah): Di-decline Koor/Admin + alasan di bawah (fee disembunyikan)
// 3) Pending (oren): Sudah di-approve, tapi transfer event ke Koor masih Pending
// 4) Waiting (kuning): Transfer event ke Koor sudah Paid, tapi belum ditransfer ke PIC
// 5) Paid (hijau): Sudah ditransfer ke PIC
// (+ Belum Hadir abu-abu bila belum check-in & belum di-approve/decline)
function resolveAttendanceDisplayStatus(rec, liveEventTransferStatus = null) {
  const attendanceStatus = rec?.attendanceStatus === 'present' ? 'present' : 'absent';
  const approvalStatus = rec?.approvalStatus === 'approved'
    ? 'approved'
    : (rec?.approvalStatus === 'declined' ? 'declined' : 'pending');
  const eventTransferStatus = (liveEventTransferStatus || rec?.eventTransferStatus) === 'paid' ? 'paid' : 'pending';
  const paymentStatus = rec?.paymentStatus === 'paid' ? 'paid' : 'unpaid';

  if (approvalStatus === 'declined') {
    return {
      key: 'rejected',
      label: 'Rejected',
      showFee: false,
      badgeClass: 'bg-red-500/15 text-red-300 border border-red-500/40',
      dotClass: 'bg-red-400',
      inlineStyle: ''
    };
  }
  if (approvalStatus === 'approved') {
    if (paymentStatus === 'paid') {
      return {
        key: 'paid',
        label: 'Paid',
        showFee: true,
        badgeClass: 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/40',
        dotClass: 'bg-emerald-400',
        inlineStyle: ''
      };
    }
    if (eventTransferStatus === 'paid') {
      return {
        key: 'waiting',
        label: 'Waiting',
        showFee: true,
        badgeClass: 'text-yellow-300 border',
        dotClass: 'bg-amber-400',
        inlineStyle: 'background:rgba(234,179,8,0.16);border-color:rgba(250,204,21,0.5);'
      };
    }
    return {
      key: 'pending',
      label: 'Pending',
      showFee: true,
      badgeClass: 'bg-orange-500/15 text-orange-300 border border-orange-500/40',
      dotClass: 'bg-orange-400',
      inlineStyle: ''
    };
  }
  if (attendanceStatus === 'present') {
    return {
      key: 'waiting_approval',
      label: 'Waiting Approval',
      showFee: false,
      badgeClass: 'bg-orange-500/15 text-orange-300 border border-orange-500/40',
      dotClass: 'bg-orange-400',
      inlineStyle: ''
    };
  }
  return {
    key: 'absent',
    label: 'Belum Hadir',
    showFee: false,
    badgeClass: 'bg-elevated text-slate-300 border border-slate-600',
    dotClass: 'bg-slate-400',
    inlineStyle: ''
  };
}

function renderStatusBadge(st) {
  return `<span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wider ${st.badgeClass}"${st.inlineStyle ? ` style="${st.inlineStyle}"` : ''}><span class="w-1.5 h-1.5 rounded-full ${st.dotClass}"></span>${escapeHtml(st.label)}</span>`;
}

// ==================== 2. MONITOR VISIBILITY FILTER FOR MEMBER ====================
function isPicAssignedToRoom(room, picId) {
  if (!room || !picId) return false;
  if (room.assignedPicIds && room.assignedPicIds[picId] === true) return true;
  if (room.eventGroupId && state.memberAttendance && state.memberAttendance[room.eventGroupId]) {
    return true;
  }
  return false;
}

function filterRoomsForCurrentUser(rooms = []) {
  if (!Array.isArray(rooms)) return [];
  if (isMemberUser()) {
    const picId = state.linkedPicId;
    if (!picId) return [];
    return rooms.filter((r) => isPicAssignedToRoom(r, picId));
  }
  return rooms;
}

// ==================== 3. SUBSCRIPTIONS (ADMIN / KOOR) ====================
function ensureAttendanceSubscribed() {
  if (!state.isAdmin) return;
  const canRead = hasPermission('picAttendanceRead') || hasPermission('roomsWrite');
  if (!canRead) return;

  if (!state.eventGroupsUnsub) {
    state.eventGroupsUnsub = onValue(
      ref(db, 'eventGroups'),
      (snap) => {
        state.eventGroups = snap.val() || {};
        state.attendanceLoaded = true;
        scheduleRender();
      },
      () => {
        state.eventGroups = {};
        state.attendanceLoaded = true;
      }
    );
  }

  if (!state.allPicAttendanceUnsub) {
    state.allPicAttendanceUnsub = onValue(
      ref(db, 'picAttendance'),
      (snap) => {
        state.allPicAttendance = snap.val() || {};
        state.attendanceLoaded = true;
        checkAndPerformAutoCheckIn();
        scheduleRender();
      },
      () => {
        state.allPicAttendance = {};
        state.attendanceLoaded = true;
      }
    );
  }
}

function unsubscribeAttendanceData() {
  if (typeof state.eventGroupsUnsub === 'function') {
    state.eventGroupsUnsub();
    state.eventGroupsUnsub = null;
  }
  if (typeof state.allPicAttendanceUnsub === 'function') {
    state.allPicAttendanceUnsub();
    state.allPicAttendanceUnsub = null;
  }
  state.eventGroups = {};
  state.allPicAttendance = {};
  state.attendanceLoaded = false;
}

// ==================== 4. AUTO CHECK-IN ENGINE (MIN 2 HOURS BEFORE START, BEFORE FINISH) ====================
const autoCheckInInFlight = new Set();

function checkAndPerformAutoCheckIn() {
  if (!state.user || state.accountStatus === 'deactive') return;
  const picId = state.linkedPicId;
  if (!picId) return;

  const ownRecords = isMemberUser()
    ? (state.memberAttendance || {})
    : (state.allPicAttendance?.[picId] || {});

  const nowMs = serverNow();
  const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

  Object.entries(ownRecords).forEach(([recordId, rec]) => {
    if (!rec || typeof rec !== 'object') return;
    if (rec.attendanceStatus === 'present') return;
    if (rec.eventCompleted === true) return;
    if (rec.approvalStatus === 'declined') return;

    const flightKey = `${picId}:${recordId}`;
    if (autoCheckInInFlight.has(flightKey)) return;

    // Derive earliest active room start time if available
    const evgId = rec.eventGroupId || recordId;
    const activeGroupRooms = Object.values(state.rooms || {}).filter(
      (r) => r && r.status !== 'history' && r.showState !== 'completed' && r.eventGroupId === evgId
    );
    // If all rooms already moved to history (or eventGroup completed), do not auto check-in
    if (state.eventGroups?.[evgId]?.status === 'completed') return;

    let effectiveStartTime = rec.eventStartTime || '';
    if (!effectiveStartTime && activeGroupRooms.length > 0) {
      const times = activeGroupRooms.map((r) => getEarliestItemStartTime(r)).filter(Boolean).sort();
      if (times.length > 0) effectiveStartTime = times[0];
    }

    const startMs = parseEventStartMs(rec.date, effectiveStartTime);
    const windowOpenMs = startMs - TWO_HOURS_MS;

    if (nowMs >= windowOpenMs) {
      autoCheckInInFlight.add(flightKey);
      update(ref(db, `picAttendance/${picId}/${recordId}`), {
        attendanceStatus: 'present',
        checkedInAt: nowMs,
        checkedInMethod: 'auto_login'
      })
        .then(() => {
          showToast(`Kehadiran Anda pada "${rec.eventName || 'Event'}" tercatat Hadir (menunggu approval Koor/Admin).`, 'success');
        })
        .catch(() => {
          // Silently release if rules reject (e.g. event just finished)
        })
        .finally(() => {
          setTimeout(() => autoCheckInInFlight.delete(flightKey), 15000);
        });
    }
  });
}

// ==================== 5. EVENT GROUP & ASSIGN PIC IN ROOM MODAL ====================
function getActiveEventGroupsList() {
  const map = new Map();

  // From /eventGroups node
  Object.entries(state.eventGroups || {}).forEach(([evgId, eg]) => {
    if (!eg || typeof eg !== 'object') return;
    if (eg.status === 'completed') return;
    map.set(evgId, {
      id: evgId,
      eventTitle: eg.eventTitle || 'Event',
      date: eg.date || todayISO(),
      startTime: eg.startTime || '',
      roomCount: 0
    });
  });

  // Count active rooms per eventGroupId
  Object.values(state.rooms || {}).forEach((r) => {
    if (!r || r.status === 'history') return;
    const evgId = r.eventGroupId || '';
    if (!evgId) return;
    if (!map.has(evgId)) {
      map.set(evgId, {
        id: evgId,
        eventTitle: r.eventTitle || r.name || 'Event',
        date: r.date || todayISO(),
        startTime: getEarliestItemStartTime(r),
        roomCount: 0
      });
    }
    map.get(evgId).roomCount += 1;
  });

  return Array.from(map.values())
    .filter((eg) => eg.roomCount > 0)
    .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (a.eventTitle || '').localeCompare(b.eventTitle || ''));
}

function loadAssignmentsForEventGroup(evgId, attendanceSource = null) {
  if (!evgId) return [];
  const source = attendanceSource || state.allPicAttendance || {};
  const list = [];
  const seen = new Set();

  Object.entries(source).forEach(([picId, records]) => {
    const rec = records?.[evgId];
    if (!rec || typeof rec !== 'object') return;
    seen.add(picId);
    const picObj = state.pics?.[picId];
    // Preserve historical snapshot role & fee so later role promotions never alter old records
    const storedRole = (rec.assigneeRole === 'Koor' || rec.assigneeRole === 'PIC')
      ? rec.assigneeRole
      : getPicDefaultEventRole(picObj, picId);
    const storedFee = (typeof rec.fee === 'number' && Number.isFinite(rec.fee))
      ? sanitizeFeeAmount(rec.fee)
      : getDefaultFeeForRole(storedRole);
    list.push({
      picId,
      name: picObj?.name || rec.picName || picId,
      assigneeRole: storedRole,
      fee: storedFee,
      isExistingRecord: true
    });
  });

  // Fallback: inherit assignedPicIds from active rooms in the same Event Group if picAttendance is still hydrating
  if (list.length === 0) {
    Object.values(state.rooms || {}).forEach((r) => {
      if (!r || r.eventGroupId !== evgId || !r.assignedPicIds) return;
      Object.entries(r.assignedPicIds).forEach(([picId, flag]) => {
        if (flag !== true || seen.has(picId)) return;
        seen.add(picId);
        const picObj = state.pics?.[picId];
        const role = getPicDefaultEventRole(picObj, picId);
        list.push({
          picId,
          name: picObj?.name || picId,
          assigneeRole: role,
          fee: getDefaultFeeForRole(role),
          isExistingRecord: false
        });
      });
    });
  }

  return list.sort((a, b) => {
    if (a.assigneeRole !== b.assigneeRole) return a.assigneeRole === 'Koor' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

async function hydrateAssignmentsForEventGroupIfNeeded(evgId, scope = 'room') {
  if (!evgId || state.attendanceLoaded) return;
  try {
    const snap = await get(ref(db, 'picAttendance'));
    const liveAtt = snap.val() || {};
    state.allPicAttendance = liveAtt;
    state.attendanceLoaded = true;
    const stillSameTarget = scope === 'event-modal'
      ? state.editingEventGroupId === evgId
      : state.roomEventGroupId === evgId;
    if (stillSameTarget) {
      state.roomAssignDraft = loadAssignmentsForEventGroup(evgId, liveAtt);
      rerenderAssignWidget(scope);
    }
  } catch (_) {}
}

function applyEventGroupSelectionToRoomModal(evgId) {
  const cleanEvgId = String(evgId || '').trim();
  state.roomEventGroupId = cleanEvgId;
  if (cleanEvgId) {
    const eg = state.eventGroups?.[cleanEvgId];
    const sampleRoom = Object.values(state.rooms || {}).find((r) => r && r.eventGroupId === cleanEvgId);
    const eventInput = document.getElementById('room-input-event');
    const dateInput = document.getElementById('room-input-date');
    const startInput = document.getElementById('room-input-start-time');
    if (eventInput && (eg?.eventTitle || sampleRoom?.eventTitle)) {
      eventInput.value = eg?.eventTitle || sampleRoom?.eventTitle || '';
    }
    if (dateInput && (eg?.date || sampleRoom?.date)) {
      dateInput.value = eg?.date || sampleRoom?.date || todayISO();
    }
    if (startInput) {
      startInput.value = eg?.startTime || getEarliestItemStartTime(sampleRoom) || '08:00';
    }
    state.roomAssignDraft = loadAssignmentsForEventGroup(cleanEvgId);
    hydrateAssignmentsForEventGroupIfNeeded(cleanEvgId, 'room');
  } else {
    state.roomAssignDraft = [];
  }
  renderRoomEventGroupAndAssignSection();
}

function initRoomEventGroupAndAssign({ roomId = null, presetEventGroupId = '' } = {}) {
  state.roomAssignSearch = '';
  state.roomAssignPickerOpen = false;

  if (roomId && state.rooms[roomId]) {
    const r = state.rooms[roomId];
    const evgId = r.eventGroupId || '';
    state.roomEventGroupMode = evgId ? 'existing' : 'new';
    state.roomEventGroupId = evgId;
    state.roomAssignDraft = evgId ? loadAssignmentsForEventGroup(evgId) : [];
    const startInput = document.getElementById('room-input-start-time');
    if (startInput) {
      startInput.value = state.eventGroups?.[evgId]?.startTime || getEarliestItemStartTime(r) || '08:00';
    }
    if (evgId) hydrateAssignmentsForEventGroupIfNeeded(evgId, 'room');
    renderRoomEventGroupAndAssignSection();
  } else if (presetEventGroupId) {
    state.roomEventGroupMode = 'existing';
    applyEventGroupSelectionToRoomModal(presetEventGroupId);
  } else {
    state.roomEventGroupMode = 'new';
    state.roomEventGroupId = '';
    state.roomAssignDraft = [];
    const startInput = document.getElementById('room-input-start-time');
    if (startInput) startInput.value = '08:00';
    renderRoomEventGroupAndAssignSection();
  }
}

function renderRoomEventGroupAndAssignSection() {
  const groupContainer = document.getElementById('room-event-group-section');
  const assignContainer = document.getElementById('room-assign-pic-section');
  const isEdit = Boolean(document.getElementById('room-form-id')?.value);

  if (groupContainer) {
    const activeGroups = getActiveEventGroupsList();
    if (isEdit) {
      const evgId = state.roomEventGroupId;
      const roomCount = evgId
        ? Object.values(state.rooms || {}).filter((r) => r && r.status !== 'history' && r.eventGroupId === evgId).length
        : 1;
      groupContainer.innerHTML = evgId
        ? `<div class="rounded-xl bg-brand/10 border border-brand/30 px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
             <span class="text-brand-soft font-semibold">Bagian dari Event Group (<strong class="text-white">${roomCount} rundown</strong>) — perhitungan absensi &amp; fee tetap 1 event.</span>
           </div>`
        : '';
    } else {
      const hasExisting = activeGroups.length > 0;
      const isExistingMode = state.roomEventGroupMode === 'existing' && hasExisting;
      groupContainer.innerHTML = `
        <div class="rounded-xl bg-canvas/80 border border-line p-3.5 space-y-3">
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <div class="text-xs font-bold uppercase tracking-wider text-slate-300">Mode Event Group</div>
              <p class="text-[11px] text-slate-400">Gabungkan beberapa rundown ke 1 Event Group agar tetap 1 hitungan absensi &amp; fee (anti double paid).</p>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button type="button" data-action="room-evg-mode" data-mode="new"
                class="px-3 py-1.5 rounded-lg border text-xs font-bold transition-colors ${!isExistingMode ? 'bg-brand/15 border-brand/50 text-brand-soft' : 'bg-surface border-line text-slate-400 hover:text-white'}">
                Event Baru
              </button>
              <button type="button" data-action="room-evg-mode" data-mode="existing" ${!hasExisting ? 'disabled' : ''}
                class="px-3 py-1.5 rounded-lg border text-xs font-bold transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${isExistingMode ? 'bg-brand/15 border-brand/50 text-brand-soft' : 'bg-surface border-line text-slate-400 hover:text-white'}">
                + Rundown di Event Group (${activeGroups.length})
              </button>
            </div>
          </div>
          ${isExistingMode ? `
            <div>
              <label for="room-input-evg-select" class="block text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-1">Pilih Event Group Tujuan *</label>
              <select id="room-input-evg-select" class="w-full px-3 py-2 rounded-lg bg-surface border border-brand/50 focus:border-brand focus:outline-none text-xs sm:text-sm text-white">
                <option value="">-- Pilih Event Group --</option>
                ${activeGroups.map((eg) => `
                  <option value="${escapeHtml(eg.id)}" ${state.roomEventGroupId === eg.id ? 'selected' : ''}>
                    ${escapeHtml(formatDateReadable(eg.date))} — ${escapeHtml(eg.eventTitle)} (${eg.roomCount} rundown)
                  </option>
                `).join('')}
              </select>
            </div>
          ` : ''}
        </div>
      `;
    }
  }

  if (assignContainer) {
    renderAssignPicWidget(assignContainer, 'room');
  }
}

function renderAssignPicWidget(container, scope = 'room') {
  const picsEntries = Object.entries(state.pics || {})
    .filter(([, p]) => p && typeof p === 'object' && p.active !== false)
    .map(([id, p]) => {
      const liveRole = getLivePicEventRole(id, p);
      return {
        id,
        name: String(p.name || '').trim(),
        liveRole
      };
    })
    .filter((p) => p.liveRole !== 'Admin')
    .sort((a, b) => {
      const ak = a.liveRole === 'Koor' ? 0 : 1;
      const bk = b.liveRole === 'Koor' ? 0 : 1;
      if (ak !== bk) return ak - bk;
      return a.name.localeCompare(b.name);
    });

  const selectedIds = new Set((state.roomAssignDraft || []).map((x) => x.picId));
  const q = (state.roomAssignSearch || '').trim().toLowerCase();
  const filteredPics = picsEntries.filter((p) => {
    if (!q) return true;
    return p.name.toLowerCase().includes(q) || p.liveRole.toLowerCase().includes(q);
  });

  const koorCount = state.roomAssignDraft.filter((x) => x.assigneeRole === 'Koor').length;
  const picCount = state.roomAssignDraft.filter((x) => x.assigneeRole !== 'Koor').length;
  const isEdit = Boolean(document.getElementById('room-form-id')?.value);
  const isJoiningExistingGroup = scope === 'room' && !isEdit && state.roomEventGroupMode === 'existing' && Boolean(state.roomEventGroupId);

  container.innerHTML = `
    <div class="rounded-xl bg-canvas/80 border border-line p-3.5 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div class="text-xs font-bold uppercase tracking-wider text-slate-300">Assign PIC &amp; Koor Incharge</div>
          <p class="text-[11px] text-slate-400">Role otomatis mengikuti label akun masing-masing. Hanya PIC/Koor terpilih yang melihat event ini di akun Member-nya.</p>
        </div>
        <button type="button" data-action="assign-toggle-picker" data-scope="${scope}"
          class="px-3 py-1.5 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/50 text-brand-soft text-xs font-bold transition-colors flex items-center gap-1.5">
          <span>${state.roomAssignPickerOpen ? 'Tutup Pilihan PIC' : `Pilih PIC (${selectedIds.size} terpilih)`}</span>
        </button>
      </div>

      ${isJoiningExistingGroup ? `
        <div class="rounded-lg bg-brand/10 border border-brand/30 px-3 py-2 text-[11px] text-brand-soft leading-relaxed">
          Daftar Koor &amp; PIC otomatis diwarisi dari Event Group tujuan (tetap terhitung 1 event tanpa duplikasi fee). Perubahan di sini berlaku untuk seluruh rundown dalam grup ini.
        </div>
      ` : ''}

      ${state.roomAssignPickerOpen ? `
        <div class="rounded-xl bg-surface border border-line-strong p-3 space-y-2.5">
          <div class="flex items-center gap-2">
            <input id="assign-pic-search-${scope}" type="text" value="${escapeHtml(state.roomAssignSearch || '')}"
              placeholder="Cari nama PIC / Koor..."
              data-assign-search="${scope}"
              class="flex-1 px-3 py-2 rounded-lg bg-canvas border border-line focus:border-brand focus:outline-none text-xs text-white placeholder-slate-500" />
            <span class="text-[11px] text-slate-400 font-mono shrink-0">${selectedIds.size}/${picsEntries.length}</span>
          </div>
          ${picsEntries.length === 0 ? `
            <div class="py-4 text-center text-xs text-slate-400">Data PIC belum termuat atau masih kosong.</div>
          ` : `
            <div class="overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1.5 pr-1" style="max-height:13rem;">
              ${filteredPics.map((p) => {
                const checked = selectedIds.has(p.id);
                return `
                  <label class="flex items-center gap-2.5 px-2.5 py-2 rounded-lg border cursor-pointer transition-colors ${checked ? 'bg-brand/15 border-brand/50 text-white' : 'bg-canvas/70 border-line hover:border-line-strong text-slate-300'}">
                    <input type="checkbox" data-action="assign-toggle-pic" data-pic-id="${escapeHtml(p.id)}" data-scope="${scope}" ${checked ? 'checked' : ''}
                      class="w-4 h-4 rounded border-line-strong bg-canvas accent-brand cursor-pointer shrink-0" />
                    <div class="min-w-0 flex-1 flex items-center justify-between gap-2">
                      <span class="text-xs font-semibold truncate">${escapeHtml(p.name)}</span>
                      ${p.liveRole === 'Koor'
                        ? `<span class="shrink-0 text-[9px] font-bold uppercase px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/40">Koor</span>`
                        : `<span class="shrink-0 text-[9px] font-bold uppercase px-1.5 py-0.5 rounded bg-elevated text-slate-400 border border-slate-600">PIC</span>`}
                    </div>
                  </label>
                `;
              }).join('')}
            </div>
          `}
        </div>
      ` : ''}

      ${state.roomAssignDraft.length === 0 ? `
        <div class="text-xs text-slate-500 italic py-1">Belum ada PIC/Koor di-assign. Klik "Pilih PIC" untuk memilih banyak PIC sekaligus.</div>
      ` : `
        <div class="space-y-1.5">
          ${state.roomAssignDraft.map((item, idx) => `
            <div class="px-3 py-2 rounded-xl bg-surface border border-line flex items-center justify-between gap-2.5">
              <div class="flex items-center gap-2.5 min-w-0 flex-1">
                <span class="font-mono text-[10px] text-slate-500 w-4 shrink-0">${idx + 1}.</span>
                <span class="text-xs font-bold text-white truncate">${escapeHtml(item.name)}</span>
                ${renderAssigneeRoleBadge(item.assigneeRole)}
              </div>
              <button type="button" data-action="assign-remove-pic" data-pic-id="${escapeHtml(item.picId)}" data-scope="${scope}"
                class="p-1.5 rounded-lg text-slate-400 hover:text-red-300 hover:bg-red-950/80 transition-colors shrink-0" title="Hapus PIC dari event">
                &times;
              </button>
            </div>
          `).join('')}

          <div class="pt-2 flex flex-wrap items-center justify-between gap-2 text-xs border-t border-line/70">
            <div class="flex items-center gap-2">
              <span class="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-bold">${koorCount} Koor</span>
              <span class="px-2 py-0.5 rounded bg-elevated border border-slate-600 text-slate-300 font-bold">${picCount} PIC</span>
            </div>
            <span class="text-[11px] text-slate-400">Total ${state.roomAssignDraft.length} personel incharge</span>
          </div>
        </div>
      `}
    </div>
  `;
}

function handleAssignPicToggle(picId, scope = 'room') {
  if (!picId) return;
  const existsIdx = state.roomAssignDraft.findIndex((x) => x.picId === picId);
  if (existsIdx >= 0) {
    state.roomAssignDraft.splice(existsIdx, 1);
  } else {
    const picObj = state.pics?.[picId];
    if (!picObj) return;
    const liveRole = getPicDefaultEventRole(picObj, picId);
    state.roomAssignDraft.push({
      picId,
      name: String(picObj.name || picId),
      assigneeRole: liveRole,
      fee: getDefaultFeeForRole(liveRole),
      isExistingRecord: false
    });
  }
  rerenderAssignWidget(scope);
}

function rerenderAssignWidget(scope = 'room') {
  if (scope === 'event-modal') {
    const el = document.getElementById('edit-event-assign-widget');
    if (el) renderAssignPicWidget(el, 'event-modal');
  } else {
    renderRoomEventGroupAndAssignSection();
  }
}

async function saveEventGroupAndAssignments({
  roomId,
  eventTitle,
  date,
  startTime = '08:00',
  existingRoom = null,
  explicitEventGroupId = ''
}) {
  const nowTs = serverNow();
  const actor = getActorLabel();
  let evgId = explicitEventGroupId || '';

  if (!evgId) {
    if (existingRoom && existingRoom.eventGroupId) {
      evgId = existingRoom.eventGroupId;
    } else if (!existingRoom && state.roomEventGroupMode === 'existing' && state.roomEventGroupId) {
      evgId = state.roomEventGroupId;
    } else {
      evgId = `evg_${push(ref(db, 'eventGroups')).key}`;
    }
  }

  // Ensure we read live eventGroup & picAttendance snapshots if not yet loaded, protecting historical fee/role locks
  let existingEg = state.eventGroups?.[evgId] || null;
  let liveAllAttendance = state.allPicAttendance || {};
  if (!state.attendanceLoaded) {
    try {
      const [egSnap, attSnap] = await Promise.all([
        get(ref(db, `eventGroups/${evgId}`)),
        get(ref(db, 'picAttendance'))
      ]);
      if (egSnap.exists()) existingEg = egSnap.val();
      liveAllAttendance = attSnap.val() || {};
      state.allPicAttendance = liveAllAttendance;
    } catch (_) {}
  }

  const cleanTitle = clampText(eventTitle, 160) || 'Event Camvis';
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : todayISO();
  const cleanStart = /^([01]\d|2[0-3]):[0-5]\d$/.test(startTime) ? startTime : (existingEg?.startTime || '08:00');
  const currentTransferStatus = existingEg?.transferStatus === 'paid' ? 'paid' : 'pending';
  const isEventCompleted = existingEg?.status === 'completed';

  const assignedPicIds = {};
  const draftByPicId = new Map();
  (state.roomAssignDraft || []).forEach((item) => {
    if (!item || !item.picId) return;
    assignedPicIds[item.picId] = true;
    draftByPicId.set(item.picId, item);
  });

  const updates = {};

  // 1. Upsert /eventGroups/{evgId}
  const mergedRoomIds = { ...(existingEg?.roomIds || {}) };
  if (roomId) mergedRoomIds[roomId] = true;

  updates[`eventGroups/${evgId}`] = {
    id: evgId,
    eventTitle: cleanTitle,
    date: cleanDate,
    startTime: cleanStart,
    roomIds: mergedRoomIds,
    status: isEventCompleted ? 'completed' : 'active',
    completedAt: Number(existingEg?.completedAt || 0),
    transferStatus: currentTransferStatus,
    transferPaidAt: Number(existingEg?.transferPaidAt || 0),
    transferUpdatedBy: String(existingEg?.transferUpdatedBy || ''),
    createdAt: Number(existingEg?.createdAt || nowTs),
    createdBy: String(existingEg?.createdBy || actor),
    updatedAt: nowTs,
    updatedBy: actor
  };

  // 2. Sync eventGroupId & assignedPicIds to ALL active rooms in this Event Group
  Object.entries(state.rooms || {}).forEach(([rid, r]) => {
    if (!r || r.status === 'history') return;
    if (rid === roomId || r.eventGroupId === evgId || mergedRoomIds[rid]) {
      updates[`rooms/${rid}/eventGroupId`] = evgId;
      updates[`rooms/${rid}/assignedPicIds`] = Object.keys(assignedPicIds).length > 0 ? assignedPicIds : null;
    }
  });
  if (roomId) {
    updates[`rooms/${roomId}/eventGroupId`] = evgId;
    updates[`rooms/${roomId}/assignedPicIds`] = Object.keys(assignedPicIds).length > 0 ? assignedPicIds : null;
  }

  // 3. Upsert /picAttendance/{picId}/{evgId} for each assigned PIC
  //    Historical Fee & Role Lock: never overwrite snapshot fee/role of an existing record when user role changes later
  draftByPicId.forEach((item, picId) => {
    const prev = liveAllAttendance?.[picId]?.[evgId] || null;
    const picObj = state.pics?.[picId];
    const hasPrevRole = prev && (prev.assigneeRole === 'Koor' || prev.assigneeRole === 'PIC');
    const lockedRole = hasPrevRole
      ? prev.assigneeRole
      : getPicDefaultEventRole(picObj, picId);
    const hasPrevFee = prev && typeof prev.fee === 'number' && Number.isFinite(prev.fee);
    const lockedFee = hasPrevFee
      ? sanitizeFeeAmount(prev.fee)
      : getDefaultFeeForRole(lockedRole);

    updates[`picAttendance/${picId}/${evgId}`] = {
      eventGroupId: evgId,
      eventName: cleanTitle,
      date: cleanDate,
      eventStartTime: cleanStart,
      picId,
      picName: clampText(picObj?.name || item.name || picId, 120),
      assigneeRole: lockedRole,
      jobdesk: clampText(prev?.jobdesk || '', 160),
      fee: lockedFee,
      attendanceStatus: prev?.attendanceStatus === 'present' ? 'present' : 'absent',
      checkedInAt: Number(prev?.checkedInAt || 0),
      checkedInMethod: String(prev?.checkedInMethod || ''),
      approvalStatus: prev?.approvalStatus === 'approved' ? 'approved' : (prev?.approvalStatus === 'declined' ? 'declined' : 'pending'),
      declineReason: String(prev?.declineReason || ''),
      approvedBy: String(prev?.approvedBy || ''),
      approvedAt: Number(prev?.approvedAt || 0),
      eventTransferStatus: currentTransferStatus,
      paymentStatus: prev?.paymentStatus === 'paid' ? 'paid' : 'unpaid',
      paidAt: Number(prev?.paidAt || 0),
      eventCompleted: isEventCompleted,
      status: 'incharge',
      updatedAt: nowTs,
      updatedBy: actor
    };
  });

  // 4. Remove unassigned PICs from this eventGroupId (if previously assigned)
  Object.entries(liveAllAttendance || {}).forEach(([picId, records]) => {
    if (records?.[evgId] && !draftByPicId.has(picId)) {
      updates[`picAttendance/${picId}/${evgId}`] = null;
    }
  });

  await update(ref(db), updates);
  return { evgId, assignedPicIds };
}

async function syncEventGroupCompletionOnRoomArchive(archivedRoom) {
  const evgId = archivedRoom?.eventGroupId;
  if (!evgId) return;
  const archivedId = archivedRoom.id;

  // Check if any OTHER active room remains in the same Event Group
  const remainingActive = Object.entries(state.rooms || {}).some(
    ([rid, r]) => rid !== archivedId && r && r.status !== 'history' && r.showState !== 'completed' && r.eventGroupId === evgId
  );
  if (remainingActive) return;

  const nowTs = serverNow();
  const actor = getActorLabel();
  const updates = {};

  if (state.eventGroups?.[evgId]) {
    updates[`eventGroups/${evgId}/status`] = 'completed';
    updates[`eventGroups/${evgId}/completedAt`] = nowTs;
    updates[`eventGroups/${evgId}/updatedAt`] = nowTs;
    updates[`eventGroups/${evgId}/updatedBy`] = actor;
  }

  Object.entries(state.allPicAttendance || {}).forEach(([picId, records]) => {
    if (records?.[evgId]) {
      updates[`picAttendance/${picId}/${evgId}/eventCompleted`] = true;
      updates[`picAttendance/${picId}/${evgId}/updatedAt`] = nowTs;
    }
  });

  if (Object.keys(updates).length > 0) {
    try {
      await update(ref(db), updates);
    } catch (err) {
      console.warn('syncEventGroupCompletionOnRoomArchive skipped:', err?.message || err);
    }
  }
}

// Auto-Cleanup Event Group & Attendance when a Room or History archive is deleted (Opsi A)
async function cleanupEventGroupAndAttendanceAfterRoomDelete(deletedRoomId, deletedRoom = null, deletedSource = 'rooms') {
  if (!deletedRoomId) return { cleanedGroup: false, removedAttendanceCount: 0, remainingRooms: 0 };

  let evgId = String(deletedRoom?.eventGroupId || '').trim();
  let egData = evgId ? (state.eventGroups?.[evgId] || null) : null;

  // If room didn't carry eventGroupId or eventGroups wasn't loaded, inspect live /eventGroups
  if (!evgId || !egData) {
    try {
      if (evgId) {
        const snap = await get(ref(db, `eventGroups/${evgId}`));
        if (snap.exists()) egData = snap.val();
      } else {
        const allEgSnap = await get(ref(db, 'eventGroups'));
        const allEg = allEgSnap.val() || {};
        for (const [id, eg] of Object.entries(allEg)) {
          if (eg && eg.roomIds && eg.roomIds[deletedRoomId] === true) {
            evgId = id;
            egData = eg;
            break;
          }
        }
      }
    } catch (err) {
      console.warn('Event group lookup during room delete skipped:', err?.message || err);
    }
  }

  if (!evgId) return { cleanedGroup: false, removedAttendanceCount: 0, remainingRooms: 0 };

  // Collect all OTHER rooms still existing in /rooms (active or legacy history) OR /history
  const remainingRoomIds = new Set();
  let hasRemainingActiveRoom = false;

  Object.entries(state.rooms || {}).forEach(([rid, r]) => {
    if (rid === deletedRoomId || !r) return;
    if (r.eventGroupId === evgId || egData?.roomIds?.[rid] === true) {
      remainingRoomIds.add(rid);
      if (r.status !== 'history' && r.showState !== 'completed') {
        hasRemainingActiveRoom = true;
      }
    }
  });

  Object.entries(state.historyRooms || {}).forEach(([rid, r]) => {
    if (rid === deletedRoomId || !r) return;
    if (r.eventGroupId === evgId || egData?.roomIds?.[rid] === true) {
      remainingRoomIds.add(rid);
    }
  });

  // Also verify any sibling roomIds recorded on eventGroups/{evgId}/roomIds against live /rooms & /history
  const candidateSiblingIds = Object.keys(egData?.roomIds || {}).filter(
    (rid) => rid !== deletedRoomId && !remainingRoomIds.has(rid)
  );
  if (candidateSiblingIds.length > 0) {
    const canReadHistory = hasPermission('historyRead');
    await Promise.all(candidateSiblingIds.map(async (rid) => {
      try {
        const activeSnap = await get(ref(db, `rooms/${rid}`));
        if (activeSnap.exists()) {
          const val = activeSnap.val();
          remainingRoomIds.add(rid);
          if (val && val.status !== 'history' && val.showState !== 'completed') {
            hasRemainingActiveRoom = true;
          }
          return;
        }
        if (canReadHistory) {
          const histSnap = await get(ref(db, `history/${rid}`));
          if (histSnap.exists()) {
            remainingRoomIds.add(rid);
          }
        }
      } catch (_) {}
    }));
  }

  // Load live picAttendance so no record is ever missed during cleanup
  let liveAllAttendance = state.allPicAttendance || {};
  try {
    const attSnap = await get(ref(db, 'picAttendance'));
    liveAllAttendance = attSnap.val() || {};
  } catch (_) {}

  const nowTs = serverNow();
  const actor = getActorLabel();
  const updates = {};

  if (remainingRoomIds.size === 0) {
    // Opsi A: No rooms remain in this Event Group -> remove Event Group AND all linked picAttendance records
    updates[`eventGroups/${evgId}`] = null;
    let removedAttendanceCount = 0;
    Object.entries(liveAllAttendance).forEach(([picId, records]) => {
      if (records && Object.prototype.hasOwnProperty.call(records, evgId)) {
        updates[`picAttendance/${picId}/${evgId}`] = null;
        removedAttendanceCount += 1;
      }
    });
    try {
      await update(ref(db), updates);
    } catch (err) {
      console.warn('Auto-cleanup eventGroup/picAttendance failed:', err?.message || err);
    }
    return { cleanedGroup: true, removedAttendanceCount, remainingRooms: 0, evgId };
  }

  // Sibling rooms still exist -> only detach deletedRoomId from eventGroup.roomIds
  if (egData) {
    updates[`eventGroups/${evgId}/roomIds/${deletedRoomId}`] = null;
    updates[`eventGroups/${evgId}/updatedAt`] = nowTs;
    updates[`eventGroups/${evgId}/updatedBy`] = actor;
    if (!hasRemainingActiveRoom && egData.status !== 'completed') {
      updates[`eventGroups/${evgId}/status`] = 'completed';
      updates[`eventGroups/${evgId}/completedAt`] = Number(egData.completedAt || nowTs);
      Object.entries(liveAllAttendance).forEach(([picId, records]) => {
        if (records?.[evgId]) {
          updates[`picAttendance/${picId}/${evgId}/eventCompleted`] = true;
          updates[`picAttendance/${picId}/${evgId}/updatedAt`] = nowTs;
        }
      });
    }
    try {
      await update(ref(db), updates);
    } catch (err) {
      console.warn('Partial eventGroup room detach failed:', err?.message || err);
    }
  }
  return { cleanedGroup: false, removedAttendanceCount: 0, remainingRooms: remainingRoomIds.size, evgId, deletedSource };
}

async function reactivateEventGroupOnRoomRestore(restoredRoomId, restoredRoom) {
  const evgId = String(restoredRoom?.eventGroupId || '').trim();
  if (!evgId || !restoredRoomId) return;
  try {
    const egSnap = await get(ref(db, `eventGroups/${evgId}`));
    if (!egSnap.exists()) return;
    const nowTs = serverNow();
    const actor = getActorLabel();
    const updates = {
      [`eventGroups/${evgId}/status`]: 'active',
      [`eventGroups/${evgId}/completedAt`]: 0,
      [`eventGroups/${evgId}/roomIds/${restoredRoomId}`]: true,
      [`eventGroups/${evgId}/updatedAt`]: nowTs,
      [`eventGroups/${evgId}/updatedBy`]: actor
    };
    const attSnap = await get(ref(db, 'picAttendance'));
    const allAtt = attSnap.val() || {};
    Object.entries(allAtt).forEach(([picId, records]) => {
      if (records?.[evgId]) {
        updates[`picAttendance/${picId}/${evgId}/eventCompleted`] = false;
        updates[`picAttendance/${picId}/${evgId}/updatedAt`] = nowTs;
      }
    });
    await update(ref(db), updates);
  } catch (err) {
    console.warn('reactivateEventGroupOnRoomRestore skipped:', err?.message || err);
  }
}

// ==================== 6. ATTENDANCE & FEE MUTATIONS (KOOR / ADMIN) ====================
async function markPicManualPresent(picId, evgId) {
  if (!requirePermission('picAttendanceWrite', 'Akun Anda tidak memiliki izin untuk mengelola Absensi PIC.')) return;
  const rec = state.allPicAttendance?.[picId]?.[evgId];
  if (!rec) return;
  const nowTs = serverNow();
  const actor = getActorLabel();
  try {
    await update(ref(db, `picAttendance/${picId}/${evgId}`), {
      attendanceStatus: 'present',
      checkedInAt: nowTs,
      checkedInMethod: 'manual',
      updatedAt: nowTs,
      updatedBy: actor
    });
    logAccountActivity({
      action: 'attendance_present',
      category: 'pic',
      detail: `Menandai Hadir manual: ${rec.picName || picId} pada "${rec.eventName || evgId}"`,
      target: `${picId}/${evgId}`
    });
    showToast(`${rec.picName || 'PIC'} ditandai Hadir. Silakan lakukan Approve / Decline.`, 'success');
  } catch (err) {
    handleWriteError(err, 'Gagal mengubah status kehadiran.');
  }
}

async function approvePicAttendance(picId, evgId) {
  if (!requirePermission('picAttendanceWrite', 'Akun Anda tidak memiliki izin untuk menyetujui Absensi PIC.')) return;
  const rec = state.allPicAttendance?.[picId]?.[evgId];
  if (!rec) return;
  const nowTs = serverNow();
  const actor = getActorLabel();
  const lockedRole = (rec.assigneeRole === 'Koor' || rec.assigneeRole === 'PIC')
    ? rec.assigneeRole
    : getPicDefaultEventRole(state.pics?.[picId], picId);
  const effectiveFee = (typeof rec.fee === 'number' && Number.isFinite(rec.fee))
    ? sanitizeFeeAmount(rec.fee)
    : getDefaultFeeForRole(lockedRole);
  try {
    await update(ref(db, `picAttendance/${picId}/${evgId}`), {
      attendanceStatus: 'present',
      checkedInAt: Number(rec.checkedInAt || nowTs),
      checkedInMethod: rec.checkedInMethod || 'manual',
      approvalStatus: 'approved',
      assigneeRole: lockedRole,
      fee: effectiveFee,
      declineReason: '',
      approvedBy: actor,
      approvedAt: nowTs,
      updatedAt: nowTs,
      updatedBy: actor
    });
    logAccountActivity({
      action: 'attendance_approve',
      category: 'pic',
      detail: `Approve kehadiran ${rec.picName || picId} (${formatRupiah(effectiveFee)}) pada "${rec.eventName || evgId}"`,
      target: `${picId}/${evgId}`
    });
    showToast(`Kehadiran ${rec.picName || 'PIC'} di-Approve. Fee aktif di dashboard PIC.`, 'success');
  } catch (err) {
    handleWriteError(err, 'Gagal menyetujui kehadiran PIC.');
  }
}

function openDeclineAttendanceModal(picId, evgId) {
  if (!requirePermission('picAttendanceWrite', 'Akun Anda tidak memiliki izin untuk menolak Absensi PIC.')) return;
  const rec = state.allPicAttendance?.[picId]?.[evgId];
  if (!rec) return;
  state.pendingDeclineTarget = {
    picId,
    eventGroupId: evgId,
    picName: rec.picName || state.pics?.[picId]?.name || picId,
    eventName: rec.eventName || evgId
  };
  const subtitle = document.getElementById('decline-attendance-subtitle');
  const reasonInput = document.getElementById('decline-attendance-reason');
  const errEl = document.getElementById('decline-attendance-error');
  if (subtitle) {
    subtitle.textContent = `PIC: ${state.pendingDeclineTarget.picName} • Event: ${state.pendingDeclineTarget.eventName}`;
  }
  if (reasonInput) reasonInput.value = rec.declineReason || '';
  if (errEl) errEl.classList.add('d-none');
  openModal('modal-decline-attendance');
  setTimeout(() => reasonInput?.focus(), 40);
}

async function submitDeclineAttendance() {
  if (!requirePermission('picAttendanceWrite', 'Akun Anda tidak memiliki izin untuk menolak Absensi PIC.')) return;
  const target = state.pendingDeclineTarget;
  if (!target) return;
  const reasonInput = document.getElementById('decline-attendance-reason');
  const errEl = document.getElementById('decline-attendance-error');
  const reason = clampText(reasonInput?.value || '', 400);
  if (!reason) {
    if (errEl) {
      errEl.textContent = 'Catatan / alasan penolakan wajib diisi.';
      errEl.classList.remove('d-none');
    }
    reasonInput?.focus();
    return;
  }

  const nowTs = serverNow();
  const actor = getActorLabel();
  try {
    await update(ref(db, `picAttendance/${target.picId}/${target.eventGroupId}`), {
      approvalStatus: 'declined',
      declineReason: reason,
      approvedBy: actor,
      approvedAt: nowTs,
      paymentStatus: 'unpaid',
      paidAt: 0,
      updatedAt: nowTs,
      updatedBy: actor
    });
    logAccountActivity({
      action: 'attendance_decline',
      category: 'pic',
      detail: `Decline kehadiran ${target.picName} pada "${target.eventName}" — Alasan: ${reason}`,
      target: `${target.picId}/${target.eventGroupId}`
    });
    state.pendingDeclineTarget = null;
    closeModal('modal-decline-attendance');
    showToast(`Kehadiran ${target.picName} di-Decline beserta catatan penolakan.`, 'warning');
  } catch (err) {
    handleWriteError(err, 'Gagal menyimpan penolakan kehadiran.');
  }
}

async function toggleEventTransferStatus(evgId) {
  if (!requirePermission('picAttendanceWrite', 'Akun Anda tidak memiliki izin untuk mengubah status transfer event.')) return;
  const eg = state.eventGroups?.[evgId];
  if (!eg) return;
  const nextStatus = eg.transferStatus === 'paid' ? 'pending' : 'paid';
  const nowTs = serverNow();
  const actor = getActorLabel();

  const updates = {
    [`eventGroups/${evgId}/transferStatus`]: nextStatus,
    [`eventGroups/${evgId}/transferPaidAt`]: nextStatus === 'paid' ? nowTs : 0,
    [`eventGroups/${evgId}/transferUpdatedBy`]: actor,
    [`eventGroups/${evgId}/updatedAt`]: nowTs,
    [`eventGroups/${evgId}/updatedBy`]: actor
  };

  // Mirror eventTransferStatus to every assigned PIC record for this Event Group
  Object.entries(state.allPicAttendance || {}).forEach(([picId, records]) => {
    if (records?.[evgId]) {
      updates[`picAttendance/${picId}/${evgId}/eventTransferStatus`] = nextStatus;
      updates[`picAttendance/${picId}/${evgId}/updatedAt`] = nowTs;
    }
  });

  try {
    await update(ref(db), updates);
    logAccountActivity({
      action: 'event_transfer_status',
      category: 'pic',
      detail: `Status transfer dana event "${eg.eventTitle}" ke Koor diubah menjadi ${nextStatus.toUpperCase()}`,
      target: evgId
    });
    showToast(
      nextStatus === 'paid'
        ? `Transfer dana event "${eg.eventTitle}" ke Koor ditandai PAID.`
        : `Transfer dana event "${eg.eventTitle}" ke Koor dikembalikan ke PENDING.`,
      'success'
    );
  } catch (err) {
    handleWriteError(err, 'Gagal mengubah status transfer event.');
  }
}

async function setPicFeePaymentStatusBulk(picId, evgIds = [], nextPaymentStatus = 'paid') {
  if (!requirePermission('picAttendanceWrite', 'Akun Anda tidak memiliki izin untuk mengubah status pembayaran PIC.')) return;
  const validIds = evgIds.filter((evgId) => {
    const rec = state.allPicAttendance?.[picId]?.[evgId];
    return rec && rec.approvalStatus === 'approved';
  });
  if (validIds.length === 0) {
    showToast('Tidak ada event Approved yang dipilih untuk diubah status bayarnya.', 'warning');
    return;
  }

  const nowTs = serverNow();
  const actor = getActorLabel();
  const updates = {};
  validIds.forEach((evgId) => {
    updates[`picAttendance/${picId}/${evgId}/paymentStatus`] = nextPaymentStatus;
    updates[`picAttendance/${picId}/${evgId}/paidAt`] = nextPaymentStatus === 'paid' ? nowTs : 0;
    updates[`picAttendance/${picId}/${evgId}/updatedAt`] = nowTs;
    updates[`picAttendance/${picId}/${evgId}/updatedBy`] = actor;
  });

  try {
    await update(ref(db), updates);
    const picName = state.pics?.[picId]?.name || picId;
    logAccountActivity({
      action: 'pic_fee_payment',
      category: 'pic',
      detail: `Status bayar ${validIds.length} event milik ${picName} diubah menjadi ${nextPaymentStatus.toUpperCase()}`,
      target: picId
    });
    state.picFeeSelectedKeys = [];
    showToast(
      `${validIds.length} event milik ${picName} ditandai ${nextPaymentStatus === 'paid' ? 'PAID (Sudah Ditransfer)' : 'Belum Paid'}.`,
      'success'
    );
  } catch (err) {
    handleWriteError(err, 'Gagal memperbarui status pembayaran PIC.');
  }
}

// Quick Edit Event Group Assignments Modal (from Absensi View)
function openEditEventAssignModal(evgId) {
  if (!requirePermission('picAttendanceWrite', 'Akun Anda tidak memiliki izin untuk mengubah assign PIC.')) return;
  const eg = state.eventGroups?.[evgId];
  if (!eg) return;
  state.editingEventGroupId = evgId;
  state.roomAssignDraft = loadAssignmentsForEventGroup(evgId);
  state.roomAssignSearch = '';
  state.roomAssignPickerOpen = false;

  const titleEl = document.getElementById('edit-event-assign-subtitle');
  if (titleEl) {
    titleEl.textContent = `${eg.eventTitle || 'Event'} • ${eg.date ? formatDateReadable(eg.date) : '-'}`;
  }
  const widget = document.getElementById('edit-event-assign-widget');
  if (widget) renderAssignPicWidget(widget, 'event-modal');
  openModal('modal-edit-event-assign');
}

async function submitEditEventAssignModal() {
  if (!requirePermission('picAttendanceWrite', 'Akun Anda tidak memiliki izin untuk mengubah assign PIC.')) return;
  const evgId = state.editingEventGroupId;
  const eg = state.eventGroups?.[evgId];
  if (!evgId || !eg) return;
  try {
    await saveEventGroupAndAssignments({
      roomId: null,
      eventTitle: eg.eventTitle,
      date: eg.date,
      startTime: eg.startTime || '08:00',
      explicitEventGroupId: evgId
    });
    state.editingEventGroupId = null;
    closeModal('modal-edit-event-assign');
    showToast(`Assign PIC & Koor untuk "${eg.eventTitle}" berhasil diperbarui.`, 'success');
  } catch (err) {
    handleWriteError(err, 'Gagal memperbarui assign PIC event.');
  }
}

// ==================== 7. ADMIN / KOOR VIEW: MODUL ABSENSI & EVENT BUDGET ====================
function buildEventGroupsIndex() {
  const eventsMap = new Map();

  // Seed from /eventGroups
  Object.entries(state.eventGroups || {}).forEach(([evgId, eg]) => {
    if (!eg || typeof eg !== 'object') return;
    eventsMap.set(evgId, {
      id: evgId,
      eventTitle: eg.eventTitle || 'Event',
      date: eg.date || '',
      startTime: eg.startTime || '',
      status: eg.status === 'completed' ? 'completed' : 'active',
      transferStatus: eg.transferStatus === 'paid' ? 'paid' : 'pending',
      transferPaidAt: Number(eg.transferPaidAt || 0),
      roomIds: eg.roomIds || {},
      records: []
    });
  });

  // Attach attendance records from /picAttendance
  Object.entries(state.allPicAttendance || {}).forEach(([picId, recMap]) => {
    if (!recMap || typeof recMap !== 'object') return;
    Object.entries(recMap).forEach(([evgId, rec]) => {
      if (!rec || typeof rec !== 'object') return;
      if (!eventsMap.has(evgId)) {
        eventsMap.set(evgId, {
          id: evgId,
          eventTitle: rec.eventName || 'Event',
          date: rec.date || '',
          startTime: rec.eventStartTime || '',
          status: rec.eventCompleted ? 'completed' : 'active',
          transferStatus: rec.eventTransferStatus === 'paid' ? 'paid' : 'pending',
          transferPaidAt: 0,
          roomIds: {},
          records: []
        });
      }
      const ev = eventsMap.get(evgId);
      const picObj = state.pics?.[picId];
      const storedRole = (rec.assigneeRole === 'Koor' || rec.assigneeRole === 'PIC')
        ? rec.assigneeRole
        : getPicDefaultEventRole(picObj, picId);
      ev.records.push({
        ...rec,
        picId,
        eventGroupId: evgId,
        picName: picObj?.name || rec.picName || picId,
        picMajor: picObj?.major || '',
        assigneeRole: storedRole,
        fee: Number(rec.fee || 0)
      });
    });
  });

  // Compute aggregates per event
  return Array.from(eventsMap.values()).map((ev) => {
    ev.records.sort((a, b) => {
      if (a.assigneeRole !== b.assigneeRole) return a.assigneeRole === 'Koor' ? -1 : 1;
      return (a.picName || '').localeCompare(b.picName || '');
    });
    const koorRecords = ev.records.filter((r) => r.assigneeRole === 'Koor');
    const picRecords = ev.records.filter((r) => r.assigneeRole !== 'Koor');
    const activeBudget = ev.records
      .filter((r) => r.approvalStatus !== 'declined')
      .reduce((s, r) => s + Number(r.fee || 0), 0);
    const approvedBudget = ev.records
      .filter((r) => r.approvalStatus === 'approved')
      .reduce((s, r) => s + Number(r.fee || 0), 0);
    const roomCount = Math.max(1, Object.keys(ev.roomIds || {}).length);
    return {
      ...ev,
      koorCount: koorRecords.length,
      picCount: picRecords.length,
      totalBudget: activeBudget,
      approvedBudget,
      roomCount
    };
  });
}

function renderAbsensiView() {
  const container = document.getElementById('view-absensi');
  if (!container) return;

  if (!state.isAdmin || !hasPermission('picAttendanceRead')) {
    unmountAbsensiView();
    return;
  }

  ensureAttendanceSubscribed();
  container.classList.remove('d-none');
  container.dataset.mounted = '1';

  const canWrite = hasPermission('picAttendanceWrite');
  const activeTab = state.absensiTab === 'pic-fee' ? 'pic-fee' : 'events';

  const headerHtml = `
    <div class="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
      <div>
        <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[11px] font-bold uppercase tracking-wider mb-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
          Absensi &amp; Event Budget
        </div>
        <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">Absensi PIC &amp; Budget</h1>
        <p class="text-sm text-slate-400 mt-1">
          Verifikasi kehadiran PIC/Koor, pantau total budget event per hari, status transfer dana ke Koor, dan pembayaran fee per PIC.
        </p>
      </div>

      <div class="flex items-center gap-2">
        <button type="button" data-action="absensi-tab" data-tab="events"
          class="px-4 py-2.5 rounded-xl border text-xs sm:text-sm font-bold transition-colors ${
            activeTab === 'events'
              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
              : 'bg-surface border-line text-slate-300 hover:text-white hover:bg-elevated'
          }">
          All Data Event &amp; Budget
        </button>
        <button type="button" data-action="absensi-tab" data-tab="pic-fee"
          class="px-4 py-2.5 rounded-xl border text-xs sm:text-sm font-bold transition-colors ${
            activeTab === 'pic-fee'
              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
              : 'bg-surface border-line text-slate-300 hover:text-white hover:bg-elevated'
          }">
          PIC Fee
        </button>
      </div>
    </div>
  `;

  if (activeTab === 'pic-fee') {
    container.innerHTML = `<div class="space-y-6">${headerHtml}${renderPicFeeTabHtml(canWrite)}</div>`;
    bindAbsensiSearchInputs();
    return;
  }

  container.innerHTML = `<div class="space-y-6">${headerHtml}${renderAllEventsBudgetTabHtml(canWrite)}</div>`;
  bindAbsensiSearchInputs();
}

function renderAllEventsBudgetTabHtml(canWrite) {
  const allEvents = buildEventGroupsIndex();
  const q = (state.absensiSearch || '').trim().toLowerCase();
  const filter = state.absensiFilter || 'all';

  const filteredEvents = allEvents.filter((ev) => {
    if (filter === 'pending' && ev.transferStatus !== 'pending') return false;
    if (filter === 'paid' && ev.transferStatus !== 'paid') return false;
    if (!q) return true;
    if ((ev.eventTitle || '').toLowerCase().includes(q)) return true;
    if ((ev.date || '').includes(q)) return true;
    return ev.records.some((r) => (r.picName || '').toLowerCase().includes(q) || (r.jobdesk || '').toLowerCase().includes(q));
  });

  // Group by date
  const dayMap = new Map();
  filteredEvents.forEach((ev) => {
    const key = ev.date || 'tanpa-tanggal';
    if (!dayMap.has(key)) {
      dayMap.set(key, {
        date: ev.date || '',
        key,
        events: [],
        totalBudget: 0,
        koorSet: new Set(),
        picSet: new Set(),
        paidEvents: 0,
        pendingEvents: 0,
        waitingApprovalCount: 0
      });
    }
    const day = dayMap.get(key);
    day.events.push(ev);
    day.totalBudget += ev.totalBudget;
    if (ev.transferStatus === 'paid') day.paidEvents += 1;
    else day.pendingEvents += 1;
    ev.records.forEach((r) => {
      if (r.assigneeRole === 'Koor') day.koorSet.add(r.picId);
      else day.picSet.add(r.picId);
      if (r.attendanceStatus === 'present' && r.approvalStatus === 'pending') {
        day.waitingApprovalCount += 1;
      }
    });
  });

  const days = Array.from(dayMap.values()).sort((a, b) => (b.date || '').localeCompare(a.date || ''));

  // Grand Totals across all events
  const grandTotalBudget = allEvents.reduce((s, e) => s + e.totalBudget, 0);
  const grandPaidBudget = allEvents.filter((e) => e.transferStatus === 'paid').reduce((s, e) => s + e.totalBudget, 0);
  const grandPendingBudget = Math.max(0, grandTotalBudget - grandPaidBudget);
  const pendingApprovalTotal = allEvents.reduce(
    (s, e) => s + e.records.filter((r) => r.attendanceStatus === 'present' && r.approvalStatus === 'pending').length,
    0
  );

  const daysHtml = days.length === 0
    ? `
      <div class="bg-surface border border-line rounded-2xl p-10 text-center space-y-2">
        <div class="text-sm font-bold text-white">Belum Ada Data Event &amp; Budget</div>
        <p class="text-xs text-slate-400 max-w-md mx-auto">
          Buat ruangan / rundown di <strong>Rundown Monitor</strong> dan assign PIC &amp; Koor untuk mulai mencatat absensi dan budget secara otomatis.
        </p>
      </div>
    `
    : days.map((day) => {
        const isExpanded = state.absensiExpandedDate === day.key;
        const transferDayBadge = day.pendingEvents === 0
          ? `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wider bg-emerald-500/15 text-emerald-300 border border-emerald-500/40"><span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>Paid (${day.paidEvents})</span>`
          : day.paidEvents === 0
            ? `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wider bg-orange-500/15 text-orange-300 border border-orange-500/40"><span class="w-1.5 h-1.5 rounded-full bg-orange-400"></span>Pending (${day.pendingEvents})</span>`
            : `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wider bg-amber-500/15 text-amber-300 border border-amber-400/40">${day.paidEvents} Paid / ${day.pendingEvents} Pending</span>`;

        const eventsDetailHtml = isExpanded ? `
          <div class="border-t border-line bg-canvas/60 p-4 sm:p-5 space-y-4">
            ${day.events.map((ev) => {
              const isTransferPaid = ev.transferStatus === 'paid';
              return `
                <div class="rounded-2xl bg-surface border border-line-strong overflow-hidden">
                  <div class="px-4 py-3.5 border-b border-line flex flex-col md:flex-row md:items-center justify-between gap-3">
                    <div class="min-w-0 space-y-1">
                      <div class="flex items-center gap-2 flex-wrap">
                        <h3 class="text-base font-extrabold text-white">${escapeHtml(ev.eventTitle)}</h3>
                        <span class="px-2 py-0.5 rounded bg-elevated border border-line text-[10px] font-mono font-bold text-slate-300">${ev.roomCount} Rundown</span>
                        <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase ${ev.status === 'completed' ? 'bg-elevated text-slate-400 border border-line' : 'bg-brand/15 text-brand-soft border border-brand/40'}">${ev.status === 'completed' ? 'Selesai' : 'Aktif'}</span>
                      </div>
                      <div class="text-xs text-slate-400 flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span>Start: <strong class="font-mono text-slate-200">${escapeHtml(ev.startTime || '08:00')}</strong></span>
                        <span>Incharge: <strong class="text-emerald-300">${ev.koorCount} Koor</strong> &bull; <strong class="text-slate-200">${ev.picCount} PIC</strong></span>
                        <span>Budget Event: <strong class="font-mono text-brand-soft">${escapeHtml(formatRupiah(ev.totalBudget))}</strong></span>
                      </div>
                    </div>

                    <div class="flex flex-wrap items-center gap-2 shrink-0">
                      ${canWrite ? `
                        <button type="button" data-action="absensi-edit-event-assign" data-evg-id="${escapeHtml(ev.id)}"
                          class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-semibold text-slate-200 transition-colors">
                          Kelola Assign PIC
                        </button>
                        <button type="button" data-action="absensi-toggle-transfer" data-evg-id="${escapeHtml(ev.id)}"
                          title="Status transfer dana event ke Koor (terpisah dari status bayar ke masing-masing PIC)"
                          class="px-3 py-1.5 rounded-lg border text-xs font-extrabold uppercase tracking-wide transition-colors flex items-center gap-1.5 ${
                            isTransferPaid
                              ? 'bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-500/40 text-emerald-300'
                              : 'bg-orange-500/15 hover:bg-elevated border-orange-500/40 text-orange-300'
                          }">
                          <span class="w-1.5 h-1.5 rounded-full ${isTransferPaid ? 'bg-emerald-400' : 'bg-orange-400'}"></span>
                          <span>Transfer Event: ${isTransferPaid ? 'Paid' : 'Pending'}</span>
                        </button>
                      ` : `
                        <span class="px-3 py-1.5 rounded-lg border text-xs font-bold uppercase ${isTransferPaid ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300' : 'bg-orange-500/15 border-orange-500/40 text-orange-300'}">
                          Transfer Event: ${isTransferPaid ? 'Paid' : 'Pending'}
                        </span>
                      `}
                    </div>
                  </div>

                  <div class="px-4 py-2 bg-canvas/60 border-b border-line/70 text-[11px] text-slate-400">
                    Status <strong class="text-slate-200">Transfer Event</strong> menandakan dana event sudah ditransfer ke Koor. Untuk menandai pembayaran ke masing-masing PIC, gunakan tab <strong class="text-emerald-300">PIC Fee</strong>.
                  </div>

                  ${ev.records.length === 0 ? `
                    <div class="p-6 text-center text-xs text-slate-500">Belum ada PIC/Koor di-assign pada event ini.</div>
                  ` : `
                    <div class="divide-y divide-line/70">
                      ${ev.records.map((rec) => {
                        const isPresent = rec.attendanceStatus === 'present';
                        const st = resolveAttendanceDisplayStatus(rec, ev.transferStatus);
                        const checkinLabel = isPresent
                          ? `Hadir${rec.checkedInAt ? ` (${formatHHMM(new Date(rec.checkedInAt))}${rec.checkedInMethod === 'manual' ? ' • Manual' : ' • Auto'})` : ''}`
                          : 'Belum Hadir';
                        return `
                          <div class="px-4 py-3 flex flex-col lg:flex-row lg:items-center justify-between gap-3 hover:bg-elevated/50 transition-colors">
                            <div class="min-w-0 space-y-1">
                              <div class="flex items-center gap-2 flex-wrap">
                                <span class="text-sm font-bold text-white">${escapeHtml(rec.picName)}</span>
                                ${renderAssigneeRoleBadge(rec.assigneeRole)}
                              </div>
                              <div class="flex flex-wrap items-center gap-2 text-xs">
                                <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold ${isPresent ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/35' : 'bg-elevated text-slate-400 border border-slate-600'}">
                                  ${escapeHtml(checkinLabel)}
                                </span>
                                ${renderStatusBadge(st)}
                              </div>
                              ${rec.approvalStatus === 'declined' && rec.declineReason ? `
                                <div class="text-xs text-red-300 bg-red-950/40 border border-red-700/60 rounded-lg px-2.5 py-1.5 mt-1">
                                  <strong>Alasan Decline:</strong> ${escapeHtml(rec.declineReason)}
                                </div>
                              ` : ''}
                            </div>

                            <div class="flex flex-wrap items-center justify-between lg:justify-end gap-2 shrink-0">
                              <div class="font-mono text-sm font-extrabold ${rec.approvalStatus === 'declined' ? 'text-slate-500 line-through' : 'text-white'} mr-1">
                                ${escapeHtml(formatRupiah(rec.fee))}
                              </div>
                              ${canWrite ? `
                                ${!isPresent ? `
                                  <button type="button" data-action="absensi-mark-present" data-pic-id="${escapeHtml(rec.picId)}" data-evg-id="${escapeHtml(ev.id)}"
                                    class="px-2.5 py-1.5 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/45 text-brand-soft text-xs font-bold transition-colors">
                                    Tandai Hadir
                                  </button>
                                ` : ''}
                                ${rec.approvalStatus !== 'approved' ? `
                                  <button type="button" data-action="absensi-approve" data-pic-id="${escapeHtml(rec.picId)}" data-evg-id="${escapeHtml(ev.id)}"
                                    class="px-2.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-extrabold transition-colors">
                                    Approve
                                  </button>
                                ` : ''}
                                ${rec.approvalStatus !== 'declined' ? `
                                  <button type="button" data-action="absensi-decline" data-pic-id="${escapeHtml(rec.picId)}" data-evg-id="${escapeHtml(ev.id)}"
                                    class="px-2.5 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-950/80 border border-red-500/45 text-red-300 text-xs font-bold transition-colors">
                                    Decline
                                  </button>
                                ` : ''}
                              ` : ''}
                            </div>
                          </div>
                        `;
                      }).join('')}
                    </div>
                  `}
                </div>
              `;
            }).join('')}
          </div>
        ` : '';

        return `
          <div class="bg-surface border ${isExpanded ? 'border-emerald-500/40' : 'border-line'} rounded-2xl overflow-hidden transition-colors">
            <button type="button" data-action="absensi-toggle-day" data-day-key="${escapeHtml(day.key)}"
              class="w-full text-left px-5 py-4 hover:bg-elevated/50 transition-colors flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div class="min-w-0 space-y-1">
                <div class="flex items-center gap-2.5 flex-wrap">
                  <span class="text-base font-extrabold text-white">${escapeHtml(day.date ? formatDateReadable(day.date) : 'Tanpa Tanggal')}</span>
                  <span class="px-2 py-0.5 rounded bg-elevated border border-line text-[11px] font-bold text-slate-300">${day.events.length} Event</span>
                  ${transferDayBadge}
                  ${day.waitingApprovalCount > 0 ? `<span class="px-2 py-0.5 rounded-full bg-orange-500/15 border border-orange-500/40 text-[10px] font-bold text-orange-300">${day.waitingApprovalCount} Perlu Approval</span>` : ''}
                </div>
                <div class="text-xs text-slate-400 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span>Incharge Hari Ini: <strong class="text-emerald-300">${day.koorSet.size} Koor</strong> &bull; <strong class="text-slate-200">${day.picSet.size} PIC</strong></span>
                  <span class="truncate max-w-md">${escapeHtml(day.events.map((e) => e.eventTitle).join(', '))}</span>
                </div>
              </div>
              <div class="flex items-center justify-between md:justify-end gap-3 shrink-0">
                <div class="text-right">
                  <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Total Budget Hari Ini</div>
                  <div class="font-mono text-lg font-extrabold text-brand-soft tabular-nums">${escapeHtml(formatRupiah(day.totalBudget))}</div>
                </div>
                <svg class="w-5 h-5 text-slate-400 transition-transform ${isExpanded ? 'rotate-180 text-emerald-300' : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                  <polyline points="6 9 12 15 18 9"></polyline>
                </svg>
              </div>
            </button>
            ${eventsDetailHtml}
          </div>
        `;
      }).join('');

  return `
    <!-- Summary Counters -->
    <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
      <div class="bg-surface border border-line rounded-2xl p-4">
        <div class="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Akumulasi Total Budget</div>
        <div class="font-mono text-2xl font-extrabold text-white mt-1 tabular-nums">${escapeHtml(formatRupiah(grandTotalBudget))}</div>
        <div class="text-[11px] text-slate-400 mt-1">${allEvents.length} Event Group gabungan</div>
      </div>
      <div class="bg-surface border border-line rounded-2xl p-4">
        <div class="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Transfer ke Koor (Paid)</div>
        <div class="font-mono text-2xl font-extrabold text-emerald-400 mt-1 tabular-nums">${escapeHtml(formatRupiah(grandPaidBudget))}</div>
        <div class="text-[11px] text-slate-400 mt-1">${allEvents.filter((e) => e.transferStatus === 'paid').length} event sudah Paid</div>
      </div>
      <div class="bg-surface border border-line rounded-2xl p-4">
        <div class="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Transfer ke Koor (Pending)</div>
        <div class="font-mono text-2xl font-extrabold text-orange-300 mt-1 tabular-nums">${escapeHtml(formatRupiah(grandPendingBudget))}</div>
        <div class="text-[11px] text-slate-400 mt-1">${allEvents.filter((e) => e.transferStatus !== 'paid').length} event masih Pending</div>
      </div>
      <div class="bg-surface border border-line rounded-2xl p-4">
        <div class="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Menunggu Approval</div>
        <div class="font-mono text-2xl font-extrabold ${pendingApprovalTotal > 0 ? 'text-orange-300' : 'text-slate-300'} mt-1 tabular-nums">${pendingApprovalTotal}</div>
        <div class="text-[11px] text-slate-400 mt-1">PIC/Koor sudah Hadir &amp; perlu verifikasi</div>
      </div>
    </div>

    <!-- Search & Filter -->
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <input id="absensi-events-search" type="text" value="${escapeHtml(state.absensiSearch || '')}"
        placeholder="Cari nama event, tanggal, atau nama PIC..."
        class="w-full sm:max-w-sm px-3.5 py-2.5 rounded-xl bg-surface border border-line focus:border-emerald-400 focus:outline-none text-sm text-white placeholder-slate-500" />
      <div class="flex items-center gap-1.5 flex-wrap">
        ${[
          { key: 'all', label: `Semua (${allEvents.length})` },
          { key: 'pending', label: `Transfer Pending (${allEvents.filter((e) => e.transferStatus !== 'paid').length})` },
          { key: 'paid', label: `Transfer Paid (${allEvents.filter((e) => e.transferStatus === 'paid').length})` }
        ].map((f) => `
          <button type="button" data-action="absensi-events-filter" data-filter="${f.key}"
            class="px-3 py-2 rounded-lg border text-xs font-bold transition-colors ${
              filter === f.key
                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                : 'bg-surface border-line text-slate-400 hover:text-white'
            }">
            ${escapeHtml(f.label)}
          </button>
        `).join('')}
      </div>
    </div>

    <!-- Per-Day Budget Accordion List -->
    <div class="space-y-3">
      ${daysHtml}
    </div>
  `;
}

// ==================== 8. TAB 2: PIC FEE (KOOR / ADMIN) ====================
function buildPicFeeList() {
  const list = [];
  const seenPicIds = new Set();

  // All PIC & Koor from /pics (exclude Admin accounts)
  Object.entries(state.pics || {}).forEach(([picId, p]) => {
    if (!p || typeof p !== 'object') return;
    if (p.accountRole === 'Admin') return;
    seenPicIds.add(picId);
    list.push(computePicFeeSummary(picId, p));
  });

  // Also include any picId that has attendance records even if removed from /pics
  Object.keys(state.allPicAttendance || {}).forEach((picId) => {
    if (seenPicIds.has(picId)) return;
    const p = state.pics?.[picId];
    if (p && p.accountRole === 'Admin') return;
    list.push(computePicFeeSummary(picId, p || { name: picId }));
  });

  return list.sort((a, b) => {
    if (b.waitingFee !== a.waitingFee) return b.waitingFee - a.waitingFee;
    if (a.role !== b.role) return a.role === 'Koor' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function computePicFeeSummary(picId, picObj) {
  const rawRecords = state.allPicAttendance?.[picId] || {};
  const records = Object.entries(rawRecords)
    .filter(([, rec]) => rec && typeof rec === 'object')
    .map(([evgId, rec]) => {
      const liveTransfer = state.eventGroups?.[evgId]?.transferStatus || rec.eventTransferStatus || 'pending';
      const st = resolveAttendanceDisplayStatus(rec, liveTransfer);
      return {
        ...rec,
        eventGroupId: evgId,
        picId,
        fee: Number(rec.fee || 0),
        liveTransfer,
        displayStatus: st
      };
    })
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''));

  let waitingFee = 0;
  let pendingFee = 0;
  let paidFee = 0;
  let waitingCount = 0;
  let pendingCount = 0;
  let paidCount = 0;

  records.forEach((r) => {
    if (r.displayStatus.key === 'waiting') {
      waitingFee += r.fee;
      waitingCount += 1;
    } else if (r.displayStatus.key === 'pending') {
      pendingFee += r.fee;
      pendingCount += 1;
    } else if (r.displayStatus.key === 'paid') {
      paidFee += r.fee;
      paidCount += 1;
    }
  });

  const role = picObj?.accountRole === 'Koor' ? 'Koor' : 'PIC';
  return {
    picId,
    name: String(picObj?.name || records[0]?.picName || picId),
    major: String(picObj?.major || ''),
    role,
    records,
    waitingFee,
    pendingFee,
    paidFee,
    waitingCount,
    pendingCount,
    paidCount
  };
}

function renderPicFeeTabHtml(canWrite) {
  // Detail View for a single PIC/Koor
  if (state.picFeeSelectedPicId) {
    const picId = state.picFeeSelectedPicId;
    const picObj = state.pics?.[picId] || { name: picId };
    const summary = computePicFeeSummary(picId, picObj);
    const selectMode = Boolean(state.picFeeSelectMode);
    const selectedSet = new Set(state.picFeeSelectedKeys || []);
    const selectedRecords = summary.records.filter((r) => selectedSet.has(r.eventGroupId) && r.approvalStatus === 'approved');
    const selectedTotalFee = selectedRecords.reduce((s, r) => s + r.fee, 0);

    return `
      <div class="space-y-5">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <button type="button" data-action="picfee-back-list"
            class="px-3.5 py-2 rounded-xl bg-surface hover:bg-elevated border border-line text-xs sm:text-sm font-bold text-slate-200 flex items-center gap-1.5 transition-colors">
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
              <polyline points="15 18 9 12 15 6"></polyline>
            </svg>
            <span>Kembali ke Daftar PIC Fee</span>
          </button>

          ${canWrite ? `
            <button type="button" data-action="picfee-toggle-select-mode"
              class="px-3.5 py-2 rounded-xl border text-xs sm:text-sm font-bold transition-colors ${
                selectMode
                  ? 'bg-amber-500/15 border-amber-400/60 text-amber-200'
                  : 'bg-surface hover:bg-elevated border-line-strong text-slate-200'
              }">
              ${selectMode ? 'Selesai Select' : 'Select (Multi-Pilih)'}
            </button>
          ` : ''}
        </div>

        <!-- PIC Fee Header Card -->
        <div class="bg-surface border border-line rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div class="space-y-1">
            <div class="flex items-center gap-2 flex-wrap">
              <h2 class="text-xl font-extrabold text-white">${escapeHtml(summary.name)}</h2>
              ${renderAssigneeRoleBadge(summary.role)}
              ${summary.major ? `<span class="font-mono text-xs px-2 py-0.5 rounded bg-elevated text-slate-300 border border-line">${escapeHtml(summary.major)}</span>` : ''}
            </div>
            <p class="text-xs text-slate-400">
              ${summary.records.length} riwayat event incharge &bull; Toggle Paid per event atau gunakan mode Select untuk ubah beberapa event sekaligus.
            </p>
          </div>
          <div class="grid grid-cols-3 gap-3 shrink-0">
            <div class="px-3.5 py-2.5 rounded-xl bg-canvas border border-line">
              <div class="text-[10px] font-bold uppercase text-yellow-300">Waiting</div>
              <div class="font-mono text-sm sm:text-base font-extrabold text-yellow-300 mt-0.5">${escapeHtml(formatRupiah(summary.waitingFee))}</div>
            </div>
            <div class="px-3.5 py-2.5 rounded-xl bg-canvas border border-line">
              <div class="text-[10px] font-bold uppercase text-orange-300">Pending</div>
              <div class="font-mono text-sm sm:text-base font-extrabold text-orange-300 mt-0.5">${escapeHtml(formatRupiah(summary.pendingFee))}</div>
            </div>
            <div class="px-3.5 py-2.5 rounded-xl bg-canvas border border-line">
              <div class="text-[10px] font-bold uppercase text-emerald-300">Paid</div>
              <div class="font-mono text-sm sm:text-base font-extrabold text-emerald-300 mt-0.5">${escapeHtml(formatRupiah(summary.paidFee))}</div>
            </div>
          </div>
        </div>

        ${selectMode && canWrite ? `
          <div class="rounded-2xl bg-amber-500/10 border border-amber-400/40 p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
            <div class="flex flex-wrap items-center gap-2 text-xs">
              <span class="font-bold text-amber-200">${selectedRecords.length} event dipilih (${escapeHtml(formatRupiah(selectedTotalFee))})</span>
              <button type="button" data-action="picfee-select-preset" data-preset="waiting"
                class="px-2.5 py-1 rounded-lg bg-surface hover:bg-elevated border border-line text-yellow-300 font-bold">
                Pilih Semua Waiting
              </button>
              <button type="button" data-action="picfee-select-preset" data-preset="approved"
                class="px-2.5 py-1 rounded-lg bg-surface hover:bg-elevated border border-line text-slate-200 font-bold">
                Pilih Semua Approved
              </button>
              <button type="button" data-action="picfee-select-preset" data-preset="clear"
                class="px-2.5 py-1 rounded-lg bg-surface hover:bg-elevated border border-line text-slate-400 font-semibold">
                Bersihkan
              </button>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <button type="button" data-action="picfee-bulk-pay" data-next="paid" ${selectedRecords.length === 0 ? 'disabled' : ''}
                class="px-3.5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-40 text-slate-950 text-xs font-extrabold transition-colors">
                Tandai Paid (${selectedRecords.length})
              </button>
              <button type="button" data-action="picfee-bulk-pay" data-next="unpaid" ${selectedRecords.length === 0 ? 'disabled' : ''}
                class="px-3.5 py-2 rounded-xl bg-surface hover:bg-elevated disabled:opacity-40 border border-line-strong text-slate-200 text-xs font-bold transition-colors">
                Tandai Belum Paid
              </button>
            </div>
          </div>
        ` : ''}

        <!-- Event Incharge List -->
        <div class="bg-surface border border-line rounded-2xl overflow-hidden">
          ${summary.records.length === 0 ? `
            <div class="p-10 text-center text-sm text-slate-400">Belum ada riwayat event incharge untuk ${escapeHtml(summary.name)}.</div>
          ` : `
            <div class="divide-y divide-line/70">
              ${summary.records.map((rec) => {
                const isApproved = rec.approvalStatus === 'approved';
                const isPaid = rec.paymentStatus === 'paid';
                const isSelected = selectedSet.has(rec.eventGroupId);
                return `
                  <div class="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-elevated/50 transition-colors">
                    <div class="flex items-start gap-3 min-w-0">
                      ${selectMode && canWrite ? `
                        <input type="checkbox" data-action="picfee-toggle-item" data-evg-id="${escapeHtml(rec.eventGroupId)}"
                          ${isSelected ? 'checked' : ''} ${!isApproved ? 'disabled' : ''}
                          class="mt-1 w-4 h-4 rounded border-line-strong bg-canvas accent-brand cursor-pointer disabled:opacity-30 shrink-0" />
                      ` : ''}
                      <div class="min-w-0 space-y-1">
                        <div class="flex items-center gap-2 flex-wrap">
                          <span class="text-sm font-bold text-white">${escapeHtml(rec.date ? formatDateReadable(rec.date) : '-')}</span>
                          ${renderStatusBadge(rec.displayStatus)}
                        </div>
                        <div class="text-xs text-slate-400 flex flex-wrap items-center gap-x-3 gap-y-1">
                          <span>Event: <strong class="text-slate-200">${escapeHtml(rec.eventName || '-')}</strong></span>
                          <span>Transfer Event Koor: <strong class="${rec.liveTransfer === 'paid' ? 'text-emerald-300' : 'text-orange-300'}">${rec.liveTransfer === 'paid' ? 'Paid' : 'Pending'}</strong></span>
                          ${isPaid && rec.paidAt ? `<span>Dibayar: <span class="text-emerald-300">${escapeHtml(formatDateTimeReadable(rec.paidAt))}</span></span>` : ''}
                        </div>
                        ${rec.approvalStatus === 'declined' && rec.declineReason ? `
                          <div class="text-xs text-red-300 bg-red-950/40 border border-red-700/60 rounded-lg px-2.5 py-1.5 mt-1">
                            <strong>Catatan Decline:</strong> ${escapeHtml(rec.declineReason)}
                          </div>
                        ` : ''}
                      </div>
                    </div>

                    <div class="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                      <div class="font-mono text-sm font-extrabold ${rec.approvalStatus === 'declined' ? 'text-slate-500 line-through' : 'text-white'}">
                        ${escapeHtml(formatRupiah(rec.fee))}
                      </div>
                      ${canWrite && isApproved && !selectMode ? `
                        <button type="button" data-action="picfee-toggle-single-pay" data-pic-id="${escapeHtml(picId)}" data-evg-id="${escapeHtml(rec.eventGroupId)}" data-next="${isPaid ? 'unpaid' : 'paid'}"
                          class="px-3 py-1.5 rounded-lg border text-xs font-extrabold transition-colors ${
                            isPaid
                              ? 'bg-emerald-500/15 hover:bg-elevated border-emerald-500/40 text-emerald-300'
                              : 'bg-emerald-500 hover:bg-emerald-400 border-emerald-400 text-slate-950'
                          }">
                          ${isPaid ? 'Paid ✓ (Batalkan)' : 'Tandai Paid'}
                        </button>
                      ` : ''}
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          `}
        </div>
      </div>
    `;
  }

  // Main PIC Fee List View
  const allList = buildPicFeeList();
  const q = (state.picFeeSearch || '').trim().toLowerCase();
  const filter = state.picFeeFilter || 'all';

  const filtered = allList.filter((item) => {
    if (filter === 'waiting' && item.waitingFee <= 0) return false;
    if (filter === 'koor' && item.role !== 'Koor') return false;
    if (filter === 'pic' && item.role !== 'PIC') return false;
    if (!q) return true;
    return item.name.toLowerCase().includes(q) || item.major.toLowerCase().includes(q);
  });

  const totalWaitingAll = allList.reduce((s, x) => s + x.waitingFee, 0);
  const totalPendingAll = allList.reduce((s, x) => s + x.pendingFee, 0);
  const totalPaidAll = allList.reduce((s, x) => s + x.paidFee, 0);

  return `
    <!-- Summary Strip -->
    <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
      <div class="bg-surface border border-line rounded-2xl p-4">
        <div class="text-[11px] font-semibold uppercase tracking-wider text-yellow-300">Total Belum Ditransfer (Waiting)</div>
        <div class="font-mono text-2xl font-extrabold text-yellow-300 mt-1 tabular-nums">${escapeHtml(formatRupiah(totalWaitingAll))}</div>
        <div class="text-[11px] text-slate-400 mt-1">Siap dibayarkan ke PIC/Koor (${allList.filter((x) => x.waitingFee > 0).length} orang)</div>
      </div>
      <div class="bg-surface border border-line rounded-2xl p-4">
        <div class="text-[11px] font-semibold uppercase tracking-wider text-orange-300">Menunggu Transfer Event (Pending)</div>
        <div class="font-mono text-2xl font-extrabold text-orange-300 mt-1 tabular-nums">${escapeHtml(formatRupiah(totalPendingAll))}</div>
        <div class="text-[11px] text-slate-400 mt-1">Sudah Approved, event ke Koor masih Pending</div>
      </div>
      <div class="bg-surface border border-line rounded-2xl p-4">
        <div class="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">Total Sudah Ditransfer (Paid)</div>
        <div class="font-mono text-2xl font-extrabold text-emerald-400 mt-1 tabular-nums">${escapeHtml(formatRupiah(totalPaidAll))}</div>
        <div class="text-[11px] text-slate-400 mt-1">Total fee PIC &amp; Koor yang sudah lunas</div>
      </div>
    </div>

    <!-- Search & Filter -->
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <input id="picfee-search-input" type="text" value="${escapeHtml(state.picFeeSearch || '')}"
        placeholder="Cari nama PIC / Koor atau jurusan..."
        class="w-full sm:max-w-sm px-3.5 py-2.5 rounded-xl bg-surface border border-line focus:border-emerald-400 focus:outline-none text-sm text-white placeholder-slate-500" />
      <div class="flex items-center gap-1.5 flex-wrap">
        ${[
          { key: 'all', label: `Semua (${allList.length})` },
          { key: 'waiting', label: `Ada Waiting (${allList.filter((x) => x.waitingFee > 0).length})` },
          { key: 'koor', label: `Koor (${allList.filter((x) => x.role === 'Koor').length})` },
          { key: 'pic', label: `PIC (${allList.filter((x) => x.role === 'PIC').length})` }
        ].map((f) => `
          <button type="button" data-action="picfee-filter" data-filter="${f.key}"
            class="px-3 py-2 rounded-lg border text-xs font-bold transition-colors ${
              filter === f.key
                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                : 'bg-surface border-line text-slate-400 hover:text-white'
            }">
            ${escapeHtml(f.label)}
          </button>
        `).join('')}
      </div>
    </div>

    <!-- PIC & Koor Fee List -->
    <div class="bg-surface border border-line rounded-2xl overflow-hidden">
      ${filtered.length === 0 ? `
        <div class="p-10 text-center text-sm text-slate-400">Tidak ada PIC/Koor yang sesuai filter.</div>
      ` : `
        <div class="divide-y divide-line/70">
          ${filtered.map((item) => `
            <button type="button" data-action="picfee-open-detail" data-pic-id="${escapeHtml(item.picId)}"
              class="w-full text-left px-5 py-4 hover:bg-elevated/50 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div class="min-w-0 space-y-1">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="text-sm sm:text-base font-bold text-white">${escapeHtml(item.name)}</span>
                  ${renderAssigneeRoleBadge(item.role)}
                  ${item.major ? `<span class="font-mono text-[11px] px-1.5 py-0.5 rounded bg-elevated text-slate-400">${escapeHtml(item.major)}</span>` : ''}
                </div>
                <div class="text-xs text-slate-400 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span>${item.records.length} event incharge</span>
                  ${item.waitingCount > 0 ? `<span class="text-yellow-300 font-semibold">${item.waitingCount} Waiting</span>` : ''}
                  ${item.pendingCount > 0 ? `<span class="text-orange-300">${item.pendingCount} Pending</span>` : ''}
                  ${item.paidCount > 0 ? `<span class="text-emerald-300">${item.paidCount} Paid</span>` : ''}
                </div>
              </div>
              <div class="flex items-center justify-between sm:justify-end gap-3 shrink-0">
                <div class="text-right">
                  <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Belum Ditransfer (Waiting)</div>
                  <div class="font-mono text-base font-extrabold ${item.waitingFee > 0 ? 'text-yellow-300' : 'text-slate-400'} tabular-nums">
                    ${escapeHtml(formatRupiah(item.waitingFee))}
                  </div>
                </div>
                <svg class="w-4 h-4 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                  <polyline points="9 18 15 12 9 6"></polyline>
                </svg>
              </div>
            </button>
          `).join('')}
        </div>
      `}
    </div>
  `;
}

function bindAbsensiSearchInputs() {
  const evSearch = document.getElementById('absensi-events-search');
  if (evSearch) {
    evSearch.addEventListener('input', (e) => {
      state.absensiSearch = e.target.value;
      const pos = e.target.selectionStart;
      renderAbsensiView();
      const restored = document.getElementById('absensi-events-search');
      if (restored) {
        restored.focus();
        if (typeof pos === 'number') restored.setSelectionRange(pos, pos);
      }
    });
  }
  const pfSearch = document.getElementById('picfee-search-input');
  if (pfSearch) {
    pfSearch.addEventListener('input', (e) => {
      state.picFeeSearch = e.target.value;
      const pos = e.target.selectionStart;
      renderAbsensiView();
      const restored = document.getElementById('picfee-search-input');
      if (restored) {
        restored.focus();
        if (typeof pos === 'number') restored.setSelectionRange(pos, pos);
      }
    });
  }
}

function unmountAbsensiView() {
  const el = document.getElementById('view-absensi');
  if (!el) return;
  el.innerHTML = '';
  el.classList.add('d-none');
  delete el.dataset.mounted;
}

// ==================== 9. MEMBER POV: ABSENSI & FEE SAYA (5 STATUSES) ====================
function renderMemberAttendanceSection(container, pic, subTabsHtml) {
  const rawAtt = state.memberAttendance || {};
  const records = Object.entries(rawAtt)
    .filter(([, rec]) => rec && typeof rec === 'object')
    .map(([id, rec]) => {
      const displayStatus = resolveAttendanceDisplayStatus(rec);
      return {
        id,
        eventName: String(rec.eventName || 'Event Camvis').trim(),
        date: String(rec.date || '').trim(),
        jobdesk: String(rec.jobdesk || '').trim(),
        fee: Number(rec.fee || 0),
        declineReason: String(rec.declineReason || '').trim(),
        paidAt: rec.paidAt ? Number(rec.paidAt) : null,
        checkedInAt: rec.checkedInAt ? Number(rec.checkedInAt) : null,
        displayStatus
      };
    })
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''));

  const WAITING_BUCKET_KEYS = new Set(['waiting', 'pending', 'waiting_approval']);
  const rawFilter = state.memberAttendanceFilter || 'all';
  const filter = ['all', 'paid', 'waiting', 'rejected'].includes(rawFilter)
    ? rawFilter
    : (WAITING_BUCKET_KEYS.has(rawFilter) ? 'waiting' : 'all');

  const matchesMemberFilter = (r, filterKey) => {
    const k = r.displayStatus.key;
    if (filterKey === 'all') return true;
    if (filterKey === 'waiting') return WAITING_BUCKET_KEYS.has(k);
    return k === filterKey;
  };
  const filtered = records.filter((r) => matchesMemberFilter(r, filter));

  // Fee ONLY appears & counts once Approved (pending / waiting / paid)
  const approvedRecords = records.filter((r) => r.displayStatus.showFee);
  const totalApprovedFee = approvedRecords.reduce((s, r) => s + r.fee, 0);
  const paidFee = approvedRecords.filter((r) => r.displayStatus.key === 'paid').reduce((s, r) => s + r.fee, 0);
  const waitingFee = approvedRecords.filter((r) => r.displayStatus.key === 'waiting').reduce((s, r) => s + r.fee, 0);
  const pendingFee = approvedRecords.filter((r) => r.displayStatus.key === 'pending').reduce((s, r) => s + r.fee, 0);

  const filterChips = [
    { key: 'all', label: `Semua (${records.length})` },
    { key: 'paid', label: `Paid (${records.filter((r) => r.displayStatus.key === 'paid').length})` },
    { key: 'waiting', label: `Waiting (${records.filter((r) => WAITING_BUCKET_KEYS.has(r.displayStatus.key)).length})` },
    { key: 'rejected', label: `Rejected (${records.filter((r) => r.displayStatus.key === 'rejected').length})` }
  ];

  const rowsHtml = filtered.length === 0
    ? `
      <div class="p-10 text-center space-y-2.5">
        <div class="w-12 h-12 mx-auto rounded-2xl bg-elevated border border-line text-slate-400 flex items-center justify-center">
          <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"></path>
            <rect x="9" y="3" width="6" height="4" rx="1"></rect>
            <polyline points="9 14 11 16 15 12"></polyline>
          </svg>
        </div>
        <div class="text-sm font-bold text-white">Belum Ada Data Incharge${filter !== 'all' ? ' untuk Status Ini' : ''}</div>
        <p class="text-xs text-slate-400 max-w-md mx-auto leading-relaxed">
          Data incharge dan rincian fee Anda akan tampil otomatis di sini saat Anda di-assign pada sebuah event.
        </p>
      </div>
    `
    : `
      <div class="divide-y divide-line/70">
        ${filtered.map((rec) => {
          const st = rec.displayStatus;
          const dateDisplay = rec.date ? formatDateReadable(rec.date) : 'Tanggal belum diisi';
          return `
            <div class="px-5 py-4 space-y-2 hover:bg-elevated/50 transition-colors">
              <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div class="min-w-0 space-y-1">
                  <div class="flex items-center gap-2 flex-wrap">
                    <span class="text-sm sm:text-base font-bold text-white">${escapeHtml(dateDisplay)}</span>
                    ${renderStatusBadge(st)}
                  </div>
                  <div class="text-xs text-slate-400 flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span>Event: <strong class="text-slate-300">${escapeHtml(rec.eventName)}</strong></span>
                    ${rec.checkedInAt ? `<span>Check-in: <span class="font-mono text-slate-300">${escapeHtml(formatHHMM(new Date(rec.checkedInAt)))}</span></span>` : ''}
                    ${st.key === 'paid' && rec.paidAt ? `<span>Ditransfer: <span class="text-emerald-300">${escapeHtml(formatDateTimeReadable(rec.paidAt))}</span></span>` : ''}
                  </div>
                </div>
                <div class="shrink-0 text-left sm:text-right">
                  ${st.showFee
                    ? `<div class="font-mono text-base font-extrabold text-white tabular-nums">${escapeHtml(formatRupiah(rec.fee))}</div>`
                    : `<div class="text-xs font-semibold text-slate-500 italic">${st.key === 'rejected' ? 'Fee tidak berlaku' : 'Fee menunggu approval'}</div>`}
                </div>
              </div>
              ${st.key === 'rejected' && rec.declineReason ? `
                <div class="rounded-xl bg-red-950/45 border border-red-700/60 px-3.5 py-2.5 text-xs text-red-200 leading-relaxed">
                  <strong class="text-red-300">Catatan Penolakan:</strong> ${escapeHtml(rec.declineReason)}
                </div>
              ` : ''}
            </div>
          `;
        }).join('')}
      </div>
    `;

  container.innerHTML = `
    ${subTabsHtml}

    <!-- Summary Counters -->
    <div class="grid grid-cols-1 md:grid-cols-3 gap-3 sm:gap-4">
      <div class="bg-surface border border-line rounded-2xl p-5">
        <div class="text-xs font-semibold uppercase tracking-wider text-slate-400">Total Incharge Disetujui</div>
        <div class="font-mono text-2xl sm:text-3xl font-extrabold text-white mt-1.5 tabular-nums">${approvedRecords.length} <span class="text-sm font-semibold text-slate-400">event</span></div>
      </div>
      <div class="bg-surface border border-line rounded-2xl p-5">
        <div class="text-xs font-semibold uppercase tracking-wider text-slate-400">Total Fee Disetujui</div>
        <div class="font-mono text-2xl sm:text-3xl font-extrabold text-brand-soft mt-1.5 tabular-nums">${escapeHtml(formatRupiah(totalApprovedFee))}</div>
      </div>
      <div class="bg-surface border border-line rounded-2xl p-5">
        <div class="text-xs font-semibold uppercase tracking-wider text-slate-400">Rincian Status Fee</div>
        <div class="mt-1.5 space-y-1 text-xs">
          <div class="flex items-center justify-between">
            <span class="text-emerald-300 font-semibold">Paid</span>
            <span class="font-mono font-bold text-emerald-300">${escapeHtml(formatRupiah(paidFee))}</span>
          </div>
          <div class="flex items-center justify-between">
            <span class="text-yellow-300 font-semibold">Waiting</span>
            <span class="font-mono font-bold text-yellow-300">${escapeHtml(formatRupiah(waitingFee))}</span>
          </div>
          <div class="flex items-center justify-between">
            <span class="text-orange-300 font-semibold">Pending</span>
            <span class="font-mono font-bold text-orange-300">${escapeHtml(formatRupiah(pendingFee))}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- Status Filter Chips -->
    <div class="flex items-center gap-1.5 flex-wrap">
      ${filterChips.map((f) => `
        <button type="button" data-action="member-att-filter" data-filter="${f.key}"
          class="px-3 py-1.5 rounded-lg border text-xs font-bold transition-colors ${
            filter === f.key
              ? 'bg-elevated border-slate-600 text-white'
              : 'bg-surface border-line text-slate-400 hover:text-white'
          }">
          ${escapeHtml(f.label)}
        </button>
      `).join('')}
    </div>

    <!-- Attendance & Fee List -->
    <div class="bg-surface border border-line rounded-2xl overflow-hidden">
      <div class="px-5 py-4 border-b border-line flex items-center justify-between gap-2">
        <div>
          <h2 class="text-base font-extrabold text-white">Daftar Incharge &amp; Rincian Fee Saya</h2>
          <p class="text-xs text-slate-400 mt-0.5">Menampilkan data incharge pribadi milik ${escapeHtml(pic.name)}.</p>
        </div>
        <span class="font-mono text-xs px-2.5 py-1 rounded-lg bg-elevated border border-line text-slate-300">${filtered.length} catatan</span>
      </div>
      ${rowsHtml}
    </div>
  `;
}

// ==================== 10. DELEGATED ACTION HANDLER FOR ATTENDANCE MODULE ====================
function handleAttendanceAction(action, actionEl) {
  switch (action) {
    case 'absensi-tab':
      state.absensiTab = actionEl.dataset.tab === 'pic-fee' ? 'pic-fee' : 'events';
      state.picFeeSelectedPicId = null;
      state.picFeeSelectMode = false;
      state.picFeeSelectedKeys = [];
      renderAbsensiView();
      return true;
    case 'absensi-toggle-day': {
      const key = actionEl.dataset.dayKey || '';
      state.absensiExpandedDate = state.absensiExpandedDate === key ? null : key;
      renderAbsensiView();
      return true;
    }
    case 'absensi-events-filter':
      state.absensiFilter = actionEl.dataset.filter || 'all';
      renderAbsensiView();
      return true;
    case 'absensi-mark-present':
      markPicManualPresent(actionEl.dataset.picId, actionEl.dataset.evgId);
      return true;
    case 'absensi-approve':
      approvePicAttendance(actionEl.dataset.picId, actionEl.dataset.evgId);
      return true;
    case 'absensi-decline':
      openDeclineAttendanceModal(actionEl.dataset.picId, actionEl.dataset.evgId);
      return true;
    case 'absensi-toggle-transfer':
      toggleEventTransferStatus(actionEl.dataset.evgId);
      return true;
    case 'absensi-edit-event-assign':
      openEditEventAssignModal(actionEl.dataset.evgId);
      return true;
    case 'picfee-filter':
      state.picFeeFilter = actionEl.dataset.filter || 'all';
      renderAbsensiView();
      return true;
    case 'picfee-open-detail':
      state.picFeeSelectedPicId = actionEl.dataset.picId || null;
      state.picFeeSelectMode = false;
      state.picFeeSelectedKeys = [];
      renderAbsensiView();
      return true;
    case 'picfee-back-list':
      state.picFeeSelectedPicId = null;
      state.picFeeSelectMode = false;
      state.picFeeSelectedKeys = [];
      renderAbsensiView();
      return true;
    case 'picfee-toggle-select-mode':
      state.picFeeSelectMode = !state.picFeeSelectMode;
      state.picFeeSelectedKeys = [];
      renderAbsensiView();
      return true;
    case 'picfee-toggle-item': {
      const evgId = actionEl.dataset.evgId || '';
      if (!evgId) return true;
      const set = new Set(state.picFeeSelectedKeys || []);
      if (set.has(evgId)) set.delete(evgId);
      else set.add(evgId);
      state.picFeeSelectedKeys = Array.from(set);
      renderAbsensiView();
      return true;
    }
    case 'picfee-select-preset': {
      const preset = actionEl.dataset.preset;
      const picId = state.picFeeSelectedPicId;
      if (!picId) return true;
      const summary = computePicFeeSummary(picId, state.pics?.[picId] || {});
      if (preset === 'waiting') {
        state.picFeeSelectedKeys = summary.records.filter((r) => r.displayStatus.key === 'waiting').map((r) => r.eventGroupId);
      } else if (preset === 'approved') {
        state.picFeeSelectedKeys = summary.records.filter((r) => r.approvalStatus === 'approved').map((r) => r.eventGroupId);
      } else {
        state.picFeeSelectedKeys = [];
      }
      renderAbsensiView();
      return true;
    }
    case 'picfee-bulk-pay':
      if (state.picFeeSelectedPicId) {
        setPicFeePaymentStatusBulk(state.picFeeSelectedPicId, state.picFeeSelectedKeys, actionEl.dataset.next === 'unpaid' ? 'unpaid' : 'paid');
      }
      return true;
    case 'picfee-toggle-single-pay':
      setPicFeePaymentStatusBulk(actionEl.dataset.picId, [actionEl.dataset.evgId], actionEl.dataset.next === 'unpaid' ? 'unpaid' : 'paid');
      return true;
    case 'member-att-filter':
      state.memberAttendanceFilter = actionEl.dataset.filter || 'all';
      scheduleRender();
      return true;
    case 'room-evg-mode': {
      state.roomEventGroupMode = actionEl.dataset.mode === 'existing' ? 'existing' : 'new';
      if (state.roomEventGroupMode === 'new') {
        state.roomEventGroupId = '';
        state.roomAssignDraft = [];
        renderRoomEventGroupAndAssignSection();
      } else {
        const activeGroups = getActiveEventGroupsList();
        const targetId = state.roomEventGroupId && activeGroups.some((g) => g.id === state.roomEventGroupId)
          ? state.roomEventGroupId
          : (activeGroups[0]?.id || '');
        applyEventGroupSelectionToRoomModal(targetId);
      }
      return true;
    }
    case 'assign-toggle-picker':
      state.roomAssignPickerOpen = !state.roomAssignPickerOpen;
      rerenderAssignWidget(actionEl.dataset.scope || 'room');
      return true;
    case 'assign-toggle-pic':
      handleAssignPicToggle(actionEl.dataset.picId, actionEl.dataset.scope || 'room');
      return true;
    case 'assign-remove-pic':
      handleAssignPicToggle(actionEl.dataset.picId, actionEl.dataset.scope || 'room');
      return true;
    default:
      return false;
  }
}

export {
  applyEventGroupSelectionToRoomModal,
  checkAndPerformAutoCheckIn,
  cleanupEventGroupAndAttendanceAfterRoomDelete,
  ensureAttendanceSubscribed,
  filterRoomsForCurrentUser,
  formatRupiah,
  getEarliestItemStartTime,
  handleAttendanceAction,
  initRoomEventGroupAndAssign,
  isPicAssignedToRoom,
  loadAssignmentsForEventGroup,
  reactivateEventGroupOnRoomRestore,
  renderAbsensiView,
  renderMemberAttendanceSection,
  renderRoomEventGroupAndAssignSection,
  rerenderAssignWidget,
  resolveAttendanceDisplayStatus,
  saveEventGroupAndAssignments,
  submitDeclineAttendance,
  submitEditEventAssignModal,
  syncEventGroupCompletionOnRoomArchive,
  unmountAbsensiView,
  unsubscribeAttendanceData
};
