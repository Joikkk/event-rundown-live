import {
  db,
  get,
  onValue,
  push,
  ref,
  update
} from './firebase.js';
import {
  renderAbsenEdufairSectionHtml,
  renderMemberEdufairAttendanceHtml
} from './edufair.js';
import {
  scheduleRender
} from './main.js';
import {
  canAccessSelfPortal,
  canEditFeeAndLateness,
  canManageUangKas,
  canSubmitOwnUangKasPayment,
  canViewUangKasLedger,
  getActorLabel,
  getAllowedUangKasGens,
  getAvailableGenOptions,
  getPrimaryGenSortValue,
  getSelfAccountGens,
  hasPermission,
  isBphUser,
  isCaBphUser,
  isExBphUser,
  isMasterUser,
  isMemberUser,
  logAccountActivity,
  normalizeAccountRole,
  normalizeGenTag,
  normalizeGensList,
  renderRoleBadgeHtml
} from './permissions.js';
import {
  state
} from './state.js';
import {
  icon
} from './ui-kit.js';
import {
  clampText,
  closeModal,
  escapeHtml,
  formatDateReadable,
  formatDateTimeReadable,
  formatHHMM,
  formatRupiah,
  getSortedItems,
  handleWriteError,
  openConfirm,
  openModal,
  requirePermission,
  serverNow,
  showToast,
  todayISO,
  unsubscribeKey
} from './utils.js';

// ==================== 1. FORMATTERS & HELPERS ====================

function sanitizeFeeAmount(raw) {
  const cleaned = String(raw ?? '').replace(/[^\d]/g, '');
  const n = parseInt(cleaned, 10);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, 100000000);
}

const LATE_PENALTY_PER_MINUTE = 1000;

function sanitizeLateMinutes(raw) {
  const cleaned = String(raw ?? '').replace(/[^\d]/g, '');
  if (!cleaned) return 0;
  const n = parseInt(cleaned, 10);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(n, 1440);
}

function computeRecordFeeBreakdown(rec) {
  const grossFee = sanitizeFeeAmount(rec?.fee ?? 0);
  const lateMinutes = sanitizeLateMinutes(rec?.lateMinutes ?? 0);
  const netFee = Math.max(0, grossFee - lateMinutes * LATE_PENALTY_PER_MINUTE);
  const lateDeduction = Math.max(0, grossFee - netFee);
  return { grossFee, lateMinutes, lateDeduction, netFee };
}

function isRecordFeeEditable(rec) {
  return Boolean(
    rec
    && canEditFeeAndLateness()
    && rec.approvalStatus !== 'approved'
    && rec.paymentStatus !== 'paid'
  );
}

function isRecordLateEditable(rec) {
  return Boolean(
    rec
    && canEditFeeAndLateness()
    && rec.paymentStatus !== 'paid'
    && rec.approvalStatus !== 'declined'
  );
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
const DEFAULT_FEE_BPH = 75000;

function isBphOrKoorRole(role) {
  const r = String(role || '').trim().toLowerCase();
  return r === 'bph' || r === 'koor' || r === 'koordinator';
}

function isExBphRole(role) {
  const r = String(role || '').trim().toLowerCase();
  return r === 'ex-bph' || r === 'exbph' || r === 'ex bph';
}

function getDefaultFeeForRole(role) {
  return (isBphOrKoorRole(role) || isExBphRole(role)) ? DEFAULT_FEE_BPH : DEFAULT_FEE_PIC;
}

function getLivePicEventRole(picId, picObj = null) {
  const p = picObj || (picId ? state.pics?.[picId] : null);
  let rawRole = '';
  if (p?.linkedUid && state.managedAccounts?.[p.linkedUid]?.role) {
    rawRole = state.managedAccounts[p.linkedUid].role;
  } else if (p?.accountRole) {
    rawRole = p.accountRole;
  }
  if (!rawRole) return 'Member';
  return normalizeAccountRole(rawRole, 'Member');
}

function getPicDefaultEventRole(picObj, picId = '') {
  const live = getLivePicEventRole(picId, picObj);
  if (live === 'BPH') return 'BPH';
  if (live === 'Ca-BPH') return 'Ca-BPH';
  if (live === 'Ex-BPH') return 'Ex-BPH';
  return 'PIC';
}

function normalizeStoredAssigneeRole(rawRole, picObj = null, picId = '') {
  if (rawRole === 'BPH' || rawRole === 'Koor') return 'BPH';
  if (rawRole === 'Ca-BPH') return 'Ca-BPH';
  if (rawRole === 'Ex-BPH') return 'Ex-BPH';
  if (rawRole === 'PIC' || rawRole === 'Member') return 'PIC';
  return getPicDefaultEventRole(picObj, picId);
}

function renderAssigneeRoleBadge(role) {
  if (isBphOrKoorRole(role)) {
    return renderRoleBadgeHtml('BPH');
  }
  if (role === 'Ca-BPH') {
    return renderRoleBadgeHtml('Ca-BPH');
  }
  if (isExBphRole(role)) {
    return renderRoleBadgeHtml('Ex-BPH');
  }
  return renderRoleBadgeHtml('Member');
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

// ==================== 2. SHARED BANNER & SUBSCRIPTIONS (ADMIN / KOOR) ====================
function renderLateDeductionBanner(totalDeduction, totalMinutes, description) {
  if (!totalDeduction || totalDeduction <= 0) return '';
  return `
    <div class="bg-amber-500/10 border border-amber-500/40 rounded-2xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div class="space-y-0.5">
        <div class="text-xs font-bold text-amber-200">
          Selisih Dana Potongan Keterlambatan: <span class="font-mono text-sm font-extrabold text-amber-300">${escapeHtml(formatRupiah(totalDeduction))}</span>
          <span class="text-amber-200 font-normal">(${totalMinutes} menit total)</span>
        </div>
        <p class="text-[11px] text-slate-300">${description}</p>
      </div>
      <button type="button" data-action="absensi-add-to-kas" data-amount="${totalDeduction}"
        class="px-3.5 py-2 rounded-xl bg-amber-500/15 hover:bg-elevated border border-amber-400/50 text-amber-200 text-xs font-extrabold whitespace-nowrap transition-colors shrink-0">
        Tambahkan ke Uang Kas
      </button>
    </div>
  `;
}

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
  unsubscribeKey('eventGroupsUnsub');
  unsubscribeKey('allPicAttendanceUnsub');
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

  const ownRecords = (state.allPicAttendance?.[picId] && Object.keys(state.allPicAttendance[picId]).length > 0)
    ? state.allPicAttendance[picId]
    : (state.memberAttendance || {});

  const nowMs = serverNow();
  const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

  Object.entries(ownRecords).forEach(([recordId, rec]) => {
    if (!rec || typeof rec !== 'object') return;
    if (rec.attendanceStatus === 'present') return;
    if (rec.eventCompleted === true) return;
    if (rec.approvalStatus === 'declined') return;

    const flightKey = `${picId}:${recordId}`;
    if (autoCheckInInFlight.has(flightKey)) return;

    // Derive earliest active room start time from live rundown items first, then stored fallback
    const evgId = rec.eventGroupId || recordId;
    const activeGroupRooms = Object.values(state.rooms || {}).filter(
      (r) => r && r.status !== 'history' && r.showState !== 'completed' && r.eventGroupId === evgId
    );
    // If all rooms already moved to history (or eventGroup completed), do not auto check-in
    if (state.eventGroups?.[evgId]?.status === 'completed') return;

    let effectiveStartTime = '';
    if (activeGroupRooms.length > 0) {
      const times = activeGroupRooms.map((r) => getEarliestItemStartTime(r)).filter(Boolean).sort();
      if (times.length > 0) effectiveStartTime = times[0];
    }
    if (!effectiveStartTime) {
      effectiveStartTime = rec.eventStartTime || state.eventGroups?.[evgId]?.startTime || '';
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
          showToast(`Kehadiran Anda pada "${rec.eventName || 'Event'}" tercatat Hadir (menunggu approval BPH/Admin).`, 'success');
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

function getAssigneeSortRank(role) {
  if (isBphOrKoorRole(role)) return 0;
  if (role === 'Ca-BPH') return 1;
  return 2;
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
    const storedRole = normalizeStoredAssigneeRole(rec.assigneeRole, picObj, picId);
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
    const ra = getAssigneeSortRank(a.assigneeRole);
    const rb = getAssigneeSortRank(b.assigneeRole);
    if (ra !== rb) return ra - rb;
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
    const groupName = eg?.eventTitle || sampleRoom?.eventTitle || '';
    state.roomEventGroupTitle = groupName;
    const eventInput = document.getElementById('room-input-event');
    const dateInput = document.getElementById('room-input-date');
    if (eventInput && groupName) {
      eventInput.value = groupName;
    }
    if (dateInput && (eg?.date || sampleRoom?.date)) {
      dateInput.value = eg?.date || sampleRoom?.date || todayISO();
    }
    state.roomAssignDraft = loadAssignmentsForEventGroup(cleanEvgId);
    hydrateAssignmentsForEventGroupIfNeeded(cleanEvgId, 'room');
  } else {
    state.roomEventGroupTitle = '';
    state.roomAssignDraft = [];
  }
  renderRoomEventGroupAndAssignSection();
}

let assignActiveFolder = '';

function initRoomEventGroupAndAssign({ roomId = null, presetEventGroupId = '' } = {}) {
  state.roomAssignSearch = '';
  state.roomAssignPickerOpen = false;
  assignActiveFolder = '';

  if (roomId && state.rooms[roomId]) {
    const r = state.rooms[roomId];
    const evgId = r.eventGroupId || '';
    state.roomEventGroupMode = evgId ? 'existing' : 'new';
    state.roomEventGroupId = evgId;
    state.roomEventGroupTitle = (evgId && state.eventGroups?.[evgId]?.eventTitle) || r.eventTitle || '';
    state.roomAssignDraft = evgId ? loadAssignmentsForEventGroup(evgId) : [];
    if (evgId) hydrateAssignmentsForEventGroupIfNeeded(evgId, 'room');
    renderRoomEventGroupAndAssignSection();
  } else if (presetEventGroupId) {
    state.roomEventGroupMode = 'existing';
    applyEventGroupSelectionToRoomModal(presetEventGroupId);
  } else {
    state.roomEventGroupMode = 'new';
    state.roomEventGroupId = '';
    state.roomEventGroupTitle = '';
    state.roomAssignDraft = [];
    renderRoomEventGroupAndAssignSection();
  }
}

function renderRoomEventGroupAndAssignSection() {
  const groupContainer = document.getElementById('room-event-group-section');
  const assignContainer = document.getElementById('room-assign-pic-section');
  const isEdit = Boolean(document.getElementById('room-form-id')?.value);

  if (groupContainer) {
    const activeGroups = getActiveEventGroupsList();
    const currentGroupTitle = String(state.roomEventGroupTitle || '');
    if (isEdit) {
      const evgId = state.roomEventGroupId;
      const roomCount = evgId
        ? Object.values(state.rooms || {}).filter((r) => r && r.status !== 'history' && r.eventGroupId === evgId).length
        : 1;
      groupContainer.innerHTML = evgId
        ? `<div class="rounded-xl bg-brand/10 border border-brand/30 p-3.5 space-y-2.5">
             <div class="text-xs text-brand-soft font-semibold">Bagian dari Event Group (<strong class="text-white">${roomCount} rundown</strong>) — perhitungan absensi &amp; fee tetap 1 event.</div>
             <div>
               <label for="room-input-evg-title" class="block text-[11px] font-semibold uppercase tracking-wider text-slate-300 mb-1">Nama Event Group (Tampil di Absensi &amp; PIC)</label>
               <input id="room-input-evg-title" type="text" maxlength="160" value="${escapeHtml(currentGroupTitle)}"
                 placeholder="Kosongkan untuk mengikuti Nama Event / Acara"
                 class="w-full px-3 py-2 rounded-lg bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs sm:text-sm text-white placeholder-slate-500" />
             </div>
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
          <div>
            <label for="room-input-evg-title" class="block text-[11px] font-semibold uppercase tracking-wider text-slate-300 mb-1">
              Nama Event Group <span class="text-slate-500 font-normal normal-case">(tampil di Absensi &amp; dashboard PIC)</span>
            </label>
            <input id="room-input-evg-title" type="text" maxlength="160" value="${escapeHtml(currentGroupTitle)}"
              placeholder="Opsional — otomatis mengikuti Nama Event / Acara jika dikosongkan"
              class="w-full px-3 py-2 rounded-lg bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs sm:text-sm text-white placeholder-slate-500" />
          </div>
        </div>
      `;
    }
  }

  if (assignContainer) {
    renderAssignPicWidget(assignContainer, 'room');
  }
}

function extractNumericGens(rawGens) {
  return normalizeGensList(rawGens)
    .map((tag) => {
      const m = tag.match(/^gen\s+(\d+)$/i);
      return m ? Number(m[1]) : null;
    })
    .filter((n) => n !== null);
}

function renderAssignRolePill(liveRole) {
  if (isBphOrKoorRole(liveRole)) {
    return '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide bg-emerald-500/15 text-green-400 border border-emerald-500/40 shrink-0">BPH</span>';
  }
  if (liveRole === 'Ca-BPH') {
    return '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide bg-blue-600/20 text-blue-400 border border-blue-500/40 shrink-0">CA-BPH</span>';
  }
  if (isExBphRole(liveRole)) {
    return '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide bg-purple-500/15 text-purple-300 border border-purple-500/40 shrink-0">EX-BPH</span>';
  }
  return '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide bg-sky-500/15 text-sky-300 border border-sky-500/40 shrink-0">MEMBER</span>';
}

function buildAssignFolders(picsEntries) {
  const genSet = new Set();
  picsEntries.forEach((p) => p.genNums.forEach((n) => genSet.add(n)));
  const allGensDesc = Array.from(genSet).sort((a, b) => b - a);

  const folders = [];
  allGensDesc.forEach((n) => {
    const items = picsEntries.filter((p) => p.genNums.includes(n));
    if (items.length > 0) {
      folders.push({
        id: `gen-${n}`,
        label: `Gen ${n}`,
        accent: 'neutral',
        items
      });
    }
  });

  const noGenItems = picsEntries.filter((p) => p.genNums.length === 0);
  if (noGenItems.length > 0) {
    folders.push({
      id: 'gen-other',
      label: 'Lainnya / Tanpa Gen',
      accent: 'neutral',
      items: noGenItems
    });
  }

  return folders;
}

function getFolderBadgeClasses(accent, hasSelected) {
  if (!hasSelected) return 'bg-canvas text-slate-400 border-line';
  if (accent === 'bph') return 'bg-emerald-500/20 text-green-400 border-emerald-500/50';
  if (accent === 'cabph') return 'bg-blue-600/25 text-blue-300 border-blue-500/50';
  if (accent === 'member') return 'bg-sky-500/20 text-sky-300 border-sky-500/50';
  return 'bg-brand/20 text-brand-soft border-brand/50';
}

function renderAssignPicWidget(container, scope = 'room') {
  const picsEntries = Object.entries(state.pics || {})
    .filter(([, p]) => p && typeof p === 'object' && p.active !== false)
    .map(([id, p]) => {
      const liveRole = getLivePicEventRole(id, p);
      const rawGens = p.gens || (p.linkedUid ? state.managedAccounts?.[p.linkedUid]?.gens : null);
      return {
        id,
        name: String(p.name || '').trim(),
        liveRole,
        gens: normalizeGensList(rawGens),
        genNums: extractNumericGens(rawGens)
      };
    })
    .filter((p) => p.liveRole !== 'Admin')
    .sort((a, b) => {
      const ra = getAssigneeSortRank(a.liveRole);
      const rb = getAssigneeSortRank(b.liveRole);
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    });

  const selectedIds = new Set((state.roomAssignDraft || []).map((x) => x.picId));
  const folders = buildAssignFolders(picsEntries);
  if (!assignActiveFolder || !folders.some((f) => f.id === assignActiveFolder)) {
    assignActiveFolder = folders[0]?.id || '';
  }
  const currentFolder = folders.find((f) => f.id === assignActiveFolder) || folders[0] || { id: '', label: '', accent: 'neutral', items: [] };

  const q = (state.roomAssignSearch || '').trim().toLowerCase();
  const isSearching = q.length > 0;
  const displayedPics = isSearching
    ? currentFolder.items.filter((p) =>
        p.name.toLowerCase().includes(q)
        || p.liveRole.toLowerCase().includes(q)
        || p.gens.some((g) => g.toLowerCase().includes(q))
      )
    : currentFolder.items;

  const allDisplayedSelected = displayedPics.length > 0 && displayedPics.every((p) => selectedIds.has(p.id));
  const displayedIdsCsv = displayedPics.map((p) => p.id).join(',');

  const bphDraft = state.roomAssignDraft.filter((x) => isBphOrKoorRole(x.assigneeRole));
  const caBphDraft = state.roomAssignDraft.filter((x) => x.assigneeRole === 'Ca-BPH');
  const exBphDraft = state.roomAssignDraft.filter((x) => isExBphRole(x.assigneeRole));
  const memberDraft = state.roomAssignDraft.filter((x) => !isBphOrKoorRole(x.assigneeRole) && x.assigneeRole !== 'Ca-BPH' && !isExBphRole(x.assigneeRole));

  const roleChipGroups = [
    {
      key: 'bph',
      title: `BPH (${bphDraft.length})`,
      items: bphDraft,
      titleCls: 'text-green-400',
      chipCls: 'bg-emerald-500/10 border-emerald-500/35 text-emerald-100 hover:border-emerald-400/60',
      removeCls: 'text-emerald-300/80 hover:text-red-300 hover:bg-red-950/70'
    },
    {
      key: 'cabph',
      title: `CA-BPH (${caBphDraft.length})`,
      items: caBphDraft,
      titleCls: 'text-blue-400',
      chipCls: 'bg-blue-600/15 border-blue-500/40 text-blue-100 hover:border-blue-400/70',
      removeCls: 'text-blue-300/80 hover:text-red-300 hover:bg-red-950/70'
    },
    {
      key: 'exbph',
      title: `EX-BPH (${exBphDraft.length})`,
      items: exBphDraft,
      titleCls: 'text-purple-300',
      chipCls: 'bg-purple-500/10 border-purple-500/35 text-purple-100 hover:border-purple-400/60',
      removeCls: 'text-purple-300/80 hover:text-red-300 hover:bg-red-950/70'
    },
    {
      key: 'member',
      title: `MEMBER (${memberDraft.length})`,
      items: memberDraft,
      titleCls: 'text-sky-300',
      chipCls: 'bg-sky-500/10 border-sky-500/35 text-sky-100 hover:border-sky-400/60',
      removeCls: 'text-sky-300/80 hover:text-red-300 hover:bg-red-950/70'
    }
  ].filter((g) => g.items.length > 0);

  const isEdit = Boolean(document.getElementById('room-form-id')?.value);
  const isJoiningExistingGroup = scope === 'room' && !isEdit && state.roomEventGroupMode === 'existing' && Boolean(state.roomEventGroupId);

  container.innerHTML = `
    <div class="rounded-xl bg-canvas/80 border border-line p-3.5 space-y-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div class="text-xs font-bold uppercase tracking-wider text-slate-300">Assign PIC &amp; BPH Incharge</div>
          <p class="text-[11px] text-slate-400">Role otomatis mengikuti label akun masing-masing. Hanya PIC/BPH terpilih yang melihat event ini di akun Member-nya.</p>
        </div>
        <button type="button" data-action="assign-toggle-picker" data-scope="${scope}"
          class="px-3 py-1.5 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/50 text-brand-soft text-xs font-bold transition-colors flex items-center gap-1.5">
          <span>${state.roomAssignPickerOpen ? 'Tutup Pilihan PIC' : `Pilih PIC (${selectedIds.size} terpilih)`}</span>
        </button>
      </div>

      ${isJoiningExistingGroup ? `
        <div class="rounded-lg bg-brand/10 border border-brand/30 px-3 py-2 text-[11px] text-brand-soft leading-relaxed">
          Daftar BPH &amp; PIC otomatis diwarisi dari Event Group tujuan (tetap terhitung 1 event tanpa duplikasi fee). Perubahan di sini berlaku untuk seluruh rundown dalam grup ini.
        </div>
      ` : ''}

      ${state.roomAssignPickerOpen ? `
        <div class="rounded-xl bg-surface border border-line-strong overflow-hidden">
          ${picsEntries.length === 0 ? `
            <div class="py-6 text-center text-xs text-slate-400">Data PIC belum termuat atau masih kosong.</div>
          ` : `
            <div class="flex flex-col md:flex-row min-h-[16rem]">
              <!-- Left Sidebar: Generation / Role Folders -->
              <div id="assign-folder-list-${scope}" class="w-full md:w-56 shrink-0 border-b md:border-b-0 md:border-r border-line bg-canvas/60 p-2 space-y-1 md:max-h-[19rem] overflow-y-auto">
                <div class="px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-slate-500">Folder Generasi</div>
                <div class="flex md:flex-col gap-1.5 md:gap-1 overflow-x-auto md:overflow-x-visible pb-1 md:pb-0">
                  ${folders.map((folder) => {
                    const isActive = folder.id === currentFolder.id;
                    const selCount = folder.items.filter((p) => selectedIds.has(p.id)).length;
                    const badgeCls = getFolderBadgeClasses(folder.accent, selCount > 0);
                    return `
                      <button type="button" data-action="assign-select-folder" data-folder-id="${escapeHtml(folder.id)}" data-scope="${scope}"
                        class="shrink-0 md:w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg border text-left text-xs transition-colors ${isActive
                          ? 'bg-brand/15 border-brand/50 text-white font-bold'
                          : 'bg-surface/60 border-transparent hover:border-line-strong hover:bg-elevated/60 text-slate-300 font-medium'}">
                        <span class="truncate">${escapeHtml(folder.label)}</span>
                        <span class="px-1.5 py-0.5 rounded border font-mono text-[10px] font-bold shrink-0 ${badgeCls}">${selCount} / ${folder.items.length}</span>
                      </button>
                    `;
                  }).join('')}
                </div>
              </div>

              <!-- Right Panel: Search, Select All, & Personnel List -->
              <div class="flex-1 min-w-0 flex flex-col">
                <div class="p-2.5 border-b border-line bg-surface/90 space-y-2">
                  <div class="flex flex-wrap items-center gap-2">
                    <div class="relative flex-1 min-w-[160px]">
                      <input id="assign-pic-search-${scope}" type="text" value="${escapeHtml(state.roomAssignSearch || '')}"
                        placeholder="Cari di ${escapeHtml(currentFolder.label || 'folder ini')}..."
                        data-assign-search="${scope}"
                        class="w-full px-3 py-1.5 rounded-lg bg-canvas border border-line focus:border-brand focus:outline-none text-xs text-white placeholder-slate-500" />
                    </div>
                    <button type="button" data-action="assign-select-all-folder" data-pic-ids="${escapeHtml(displayedIdsCsv)}" data-mode="${allDisplayedSelected ? 'clear' : 'select'}" data-scope="${scope}"
                      ${displayedPics.length === 0 ? 'disabled' : ''}
                      class="px-2.5 py-1.5 rounded-lg border text-[11px] font-bold transition-colors shrink-0 disabled:opacity-40 disabled:cursor-not-allowed ${allDisplayedSelected
                        ? 'bg-red-950/60 hover:bg-red-900/70 border-red-700/60 text-red-200'
                        : 'bg-elevated hover:bg-brand/20 border-line-strong hover:border-brand/50 text-brand-soft'}">
                      ${allDisplayedSelected ? 'Batal Pilih' : 'Pilih Semua'}
                    </button>
                  </div>
                  <div class="flex items-center justify-between gap-2 text-[11px] text-slate-400">
                    <span class="truncate font-semibold text-slate-300">
                      ${isSearching ? `${escapeHtml(currentFolder.label)} (${displayedPics.length} hasil)` : escapeHtml(currentFolder.label)}
                    </span>
                    <span class="font-mono shrink-0">${displayedPics.filter((p) => selectedIds.has(p.id)).length}/${displayedPics.length}</span>
                  </div>
                </div>

                <div id="assign-pic-list-${scope}" class="flex-1 overflow-y-auto p-2 space-y-1.5 max-h-[15rem]">
                  ${displayedPics.length === 0 ? `
                    <div class="py-6 text-center text-xs text-slate-400">
                      ${isSearching ? `Tidak ada personel dengan kata kunci "${escapeHtml(state.roomAssignSearch)}" di folder ${escapeHtml(currentFolder.label)}.` : 'Belum ada personel di folder ini.'}
                    </div>
                  ` : displayedPics.map((p) => {
                    const checked = selectedIds.has(p.id);
                    return `
                      <label class="flex items-center gap-2.5 px-2.5 py-2 rounded-lg border cursor-pointer transition-colors ${checked ? 'bg-brand/15 border-brand/50 text-white' : 'bg-canvas/70 border-line hover:border-line-strong text-slate-300'}">
                        <input type="checkbox" data-action="assign-toggle-pic" data-pic-id="${escapeHtml(p.id)}" data-scope="${scope}" ${checked ? 'checked' : ''}
                          class="w-4 h-4 rounded border-line-strong bg-canvas accent-brand cursor-pointer shrink-0" />
                        <div class="min-w-0 flex-1 flex items-center justify-between gap-2">
                          <span class="text-xs font-semibold truncate">${escapeHtml(p.name)}</span>
                          ${renderAssignRolePill(p.liveRole)}
                        </div>
                      </label>
                    `;
                  }).join('')}
                </div>
              </div>
            </div>
          `}
        </div>
      ` : ''}

      <!-- Bottom Selected Panel: Compact Chips Grouped by Role -->
      <div class="rounded-xl bg-surface/90 border border-line p-3 space-y-2.5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-xs font-bold text-slate-200">
            Personel Terpilih <span class="font-mono text-brand-soft">(${selectedIds.size}/${picsEntries.length})</span>
          </span>
          ${state.roomAssignDraft.length > 0 ? `
            <button type="button" data-action="assign-clear-all" data-scope="${scope}"
              class="px-2.5 py-1 rounded-lg bg-red-950/60 hover:bg-red-900/70 border border-red-700/50 text-[11px] font-bold text-red-200 transition-colors">
              Hapus Semua
            </button>
          ` : ''}
        </div>

        ${state.roomAssignDraft.length === 0 ? `
          <div class="text-xs text-slate-500 italic">Belum ada PIC/BPH di-assign. Klik "Pilih PIC" untuk memilih banyak personel sekaligus.</div>
        ` : `
          <div class="space-y-2.5">
            ${roleChipGroups.map((grp) => `
              <div class="space-y-1.5">
                <div class="text-[10px] font-extrabold uppercase tracking-wider ${grp.titleCls}">${grp.title}</div>
                <div class="flex flex-wrap gap-1.5">
                  ${grp.items.map((item) => `
                    <span class="inline-flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 rounded-full border text-xs font-semibold max-w-full ${grp.chipCls}">
                      <span class="truncate">${escapeHtml(item.name)}</span>
                      <button type="button" data-action="assign-remove-pic" data-pic-id="${escapeHtml(item.picId)}" data-scope="${scope}"
                        class="w-4 h-4 rounded-full flex items-center justify-center text-[11px] leading-none transition-colors shrink-0 ${grp.removeCls}" title="Hapus ${escapeHtml(item.name)}">
                        &#10005;
                      </button>
                    </span>
                  `).join('')}
                </div>
              </div>
            `).join('')}
          </div>
        `}
      </div>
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
  const listBefore = document.getElementById(`assign-pic-list-${scope}`);
  const folderBefore = document.getElementById(`assign-folder-list-${scope}`);
  const containerEl = scope === 'event-modal'
    ? document.getElementById('edit-event-assign-widget')
    : document.getElementById('room-assign-pic-section');
  const outerScrollEl = containerEl ? containerEl.closest('.overflow-y-auto') : null;

  const savedListScroll = listBefore ? listBefore.scrollTop : 0;
  const savedFolderScroll = folderBefore ? folderBefore.scrollTop : 0;
  const savedOuterScroll = outerScrollEl ? outerScrollEl.scrollTop : null;
  const savedWinX = window.scrollX;
  const savedWinY = window.scrollY;

  if (scope === 'event-modal') {
    if (containerEl) renderAssignPicWidget(containerEl, 'event-modal');
  } else {
    renderRoomEventGroupAndAssignSection();
  }

  const restoreScroll = () => {
    const listAfter = document.getElementById(`assign-pic-list-${scope}`);
    const folderAfter = document.getElementById(`assign-folder-list-${scope}`);
    if (listAfter) listAfter.scrollTop = savedListScroll;
    if (folderAfter) folderAfter.scrollTop = savedFolderScroll;
    if (outerScrollEl && savedOuterScroll !== null) {
      outerScrollEl.scrollTop = savedOuterScroll;
    }
    if (window.scrollY !== savedWinY) {
      window.scrollTo(savedWinX, savedWinY);
    }
  };
  restoreScroll();
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(restoreScroll);
  }
}

async function saveEventGroupAndAssignments({
  roomId,
  eventTitle,
  date,
  startTime = '',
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
  const cleanStart = /^([01]\d|2[0-3]):[0-5]\d$/.test(startTime) ? startTime : (existingEg?.startTime || '');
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
    const hasPrevRole = prev && (
      prev.assigneeRole === 'Koor'
      || prev.assigneeRole === 'BPH'
      || prev.assigneeRole === 'Ca-BPH'
      || prev.assigneeRole === 'PIC'
    );
    const lockedRole = hasPrevRole
      ? prev.assigneeRole
      : getPicDefaultEventRole(picObj, picId);
    const hasPrevFee = prev && typeof prev.fee === 'number' && Number.isFinite(prev.fee);
    const lockedFee = hasPrevFee
      ? sanitizeFeeAmount(prev.fee)
      : getDefaultFeeForRole(lockedRole);
    const lockedLateMinutes = sanitizeLateMinutes(prev?.lateMinutes ?? 0);
    const lockedLateDeduction = Math.max(0, lockedFee - Math.max(0, lockedFee - lockedLateMinutes * LATE_PENALTY_PER_MINUTE));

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
      lateMinutes: lockedLateMinutes,
      lateDeduction: lockedLateDeduction,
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

// Automatically sync eventGroups/{evgId}/startTime & picAttendance/*/{evgId}/eventStartTime
// from the earliest rundown session across all active rooms in the same Event Group
async function syncEventGroupStartTimeFromRoom(roomId, roomObj = null) {
  const room = roomObj || (roomId ? state.rooms?.[roomId] : null);
  const evgId = String(room?.eventGroupId || '').trim();
  if (!evgId) return;

  const groupRooms = Object.values(state.rooms || {}).filter(
    (r) => r && r.status !== 'history' && r.eventGroupId === evgId
  );
  if (room && !groupRooms.some((r) => r.id === room.id)) {
    groupRooms.push(room);
  }
  const times = groupRooms.map((r) => getEarliestItemStartTime(r)).filter(Boolean).sort();
  if (times.length === 0) return;

  const earliest = times[0];
  const currentEgStart = state.eventGroups?.[evgId]?.startTime || '';
  if (currentEgStart === earliest) return;

  const nowTs = serverNow();
  const actor = getActorLabel();
  const updates = {};

  if (state.eventGroups?.[evgId]) {
    updates[`eventGroups/${evgId}/startTime`] = earliest;
    updates[`eventGroups/${evgId}/updatedAt`] = nowTs;
    updates[`eventGroups/${evgId}/updatedBy`] = actor;
  }

  Object.entries(state.allPicAttendance || {}).forEach(([picId, records]) => {
    if (records?.[evgId] && records[evgId].eventStartTime !== earliest) {
      updates[`picAttendance/${picId}/${evgId}/eventStartTime`] = earliest;
      updates[`picAttendance/${picId}/${evgId}/updatedAt`] = nowTs;
    }
  });

  if (Object.keys(updates).length > 0) {
    try {
      await update(ref(db), updates);
    } catch (_) {}
  }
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

// ==================== 6. ATTENDANCE & FEE MUTATIONS (BPH / ADMIN) ====================
function isEventGroupFinished(evgId) {
  if (!evgId) return false;
  const hasActiveRoom = Object.values(state.rooms || {}).some(
    (r) => r && r.status !== 'history' && r.showState !== 'completed' && r.eventGroupId === evgId
  );
  if (hasActiveRoom) return false;

  const eg = state.eventGroups?.[evgId];
  if (eg && eg.status === 'completed') return true;

  // Fallback for records whose /eventGroups entry was archived/missing
  const anyRecordCompleted = Object.values(state.allPicAttendance || {}).some(
    (recMap) => recMap?.[evgId]?.eventCompleted === true
  );
  if (anyRecordCompleted) return true;

  // Also check if all rooms in state.rooms linked to this evgId are completed/history
  const linkedRooms = Object.values(state.rooms || {}).filter((r) => r && r.eventGroupId === evgId);
  if (linkedRooms.length > 0 && linkedRooms.every((r) => r.status === 'history' || r.showState === 'completed')) {
    return true;
  }
  return false;
}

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
    const finished = isEventGroupFinished(evgId);
    showToast(
      finished
        ? `${rec.picName || 'PIC'} ditandai Hadir. Silakan lakukan Approve / Decline.`
        : `${rec.picName || 'PIC'} ditandai Hadir. Tombol Approve / Decline aktif setelah event selesai.`,
      'success'
    );
  } catch (err) {
    handleWriteError(err, 'Gagal mengubah status kehadiran.');
  }
}

async function approvePicAttendance(picId, evgId) {
  if (!requirePermission('picAttendanceWrite', 'Akun Anda tidak memiliki izin untuk menyetujui Absensi PIC.')) return;
  const rec = state.allPicAttendance?.[picId]?.[evgId];
  if (!rec) return;
  if (rec.attendanceStatus !== 'present') {
    showToast('PIC masih berstatus Belum Hadir. Tandai Hadir terlebih dahulu sebelum Approve.', 'warning');
    return;
  }
  if (!isEventGroupFinished(evgId)) {
    showToast('Event / rundown belum selesai. Approve hanya dapat dilakukan setelah event selesai.', 'warning');
    return;
  }
  const nowTs = serverNow();
  const actor = getActorLabel();
  const hasPrevRole = rec.assigneeRole === 'Koor'
    || rec.assigneeRole === 'BPH'
    || rec.assigneeRole === 'Ca-BPH'
    || rec.assigneeRole === 'PIC';
  const lockedRole = hasPrevRole
    ? rec.assigneeRole
    : getPicDefaultEventRole(state.pics?.[picId], picId);
  const effectiveFee = (typeof rec.fee === 'number' && Number.isFinite(rec.fee))
    ? sanitizeFeeAmount(rec.fee)
    : getDefaultFeeForRole(lockedRole);
  const existingLateMinutes = sanitizeLateMinutes(rec.lateMinutes ?? 0);
  const existingLateDeduction = Math.max(0, effectiveFee - Math.max(0, effectiveFee - existingLateMinutes * LATE_PENALTY_PER_MINUTE));
  try {
    await update(ref(db, `picAttendance/${picId}/${evgId}`), {
      attendanceStatus: 'present',
      checkedInAt: Number(rec.checkedInAt || nowTs),
      checkedInMethod: rec.checkedInMethod || 'manual',
      approvalStatus: 'approved',
      assigneeRole: lockedRole,
      fee: effectiveFee,
      lateMinutes: existingLateMinutes,
      lateDeduction: existingLateDeduction,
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

function updateEditFeeLatePreview() {
  const previewEl = document.getElementById('edit-fee-late-preview');
  const feeInput = document.getElementById('edit-fee-late-fee');
  const lateInput = document.getElementById('edit-fee-late-minutes');
  if (!previewEl) return;

  const target = state.editingFeeLateTarget;
  const rec = target ? state.allPicAttendance?.[target.picId]?.[target.eventGroupId] : null;
  const grossFee = (feeInput && !feeInput.disabled)
    ? sanitizeFeeAmount(feeInput.value)
    : sanitizeFeeAmount(rec?.fee ?? feeInput?.value ?? 0);
  const lateMinutes = sanitizeLateMinutes(lateInput?.value ?? rec?.lateMinutes ?? 0);
  const netFee = Math.max(0, grossFee - lateMinutes * LATE_PENALTY_PER_MINUTE);
  const lateDeduction = Math.max(0, grossFee - netFee);

  previewEl.innerHTML = `
    <div class="flex items-center justify-between gap-2 text-slate-300">
      <span>Fee Event (Transfer ke BPH)</span>
      <span class="font-mono font-bold text-white">${escapeHtml(formatRupiah(grossFee))}</span>
    </div>
    <div class="flex items-center justify-between gap-2 ${lateMinutes > 0 ? 'text-orange-300' : 'text-slate-400'}">
      <span>Potongan Telat (${lateMinutes} menit &times; Rp 1.000)</span>
      <span class="font-mono font-bold">-${escapeHtml(formatRupiah(lateDeduction))}</span>
    </div>
    <div class="pt-1.5 border-t border-line flex items-center justify-between gap-2">
      <span class="font-bold text-emerald-300">Fee Bersih (Transfer ke PIC)</span>
      <span class="font-mono text-sm font-extrabold text-emerald-300">${escapeHtml(formatRupiah(netFee))}</span>
    </div>
  `;
}

function openEditFeeLateModal(picId, evgId) {
  if (!canEditFeeAndLateness()) {
    showToast('Hanya Master, Admin, dan BPH yang dapat mengubah nominal fee & keterlambatan.', 'warning');
    return;
  }
  const rec = state.allPicAttendance?.[picId]?.[evgId];
  if (!rec) return;
  if (rec.paymentStatus === 'paid') {
    showToast('Data fee & keterlambatan terkunci karena status pembayaran PIC sudah Paid.', 'warning');
    return;
  }

  state.editingFeeLateTarget = { picId, eventGroupId: evgId };
  const breakdown = computeRecordFeeBreakdown(rec);
  const feeEditable = isRecordFeeEditable(rec);
  const lateEditable = isRecordLateEditable(rec);

  const subEl = document.getElementById('edit-fee-late-subtitle');
  const errEl = document.getElementById('edit-fee-late-error');
  const feeInput = document.getElementById('edit-fee-late-fee');
  const lockEl = document.getElementById('edit-fee-late-fee-lock');
  const lateInput = document.getElementById('edit-fee-late-minutes');

  const picName = state.pics?.[picId]?.name || rec.picName || picId;
  if (subEl) subEl.textContent = `PIC: ${picName} • Event: ${rec.eventName || evgId}`;
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('d-none');
  }
  if (feeInput) {
    feeInput.value = String(breakdown.grossFee);
    feeInput.disabled = !feeEditable;
  }
  if (lockEl) {
    lockEl.classList.toggle('d-none', feeEditable);
  }
  if (lateInput) {
    lateInput.value = String(breakdown.lateMinutes);
    lateInput.disabled = !lateEditable;
  }

  updateEditFeeLatePreview();
  openModal('modal-edit-fee-late');
  setTimeout(() => {
    (feeEditable ? feeInput : lateInput)?.focus();
  }, 40);
}

async function submitEditFeeLateForm() {
  if (!canEditFeeAndLateness()) {
    showToast('Hanya Master, Admin, dan BPH yang dapat mengubah nominal fee & keterlambatan.', 'warning');
    return;
  }
  const target = state.editingFeeLateTarget;
  if (!target) return;
  const rec = state.allPicAttendance?.[target.picId]?.[target.eventGroupId];
  if (!rec) return;

  if (rec.paymentStatus === 'paid') {
    showToast('Data fee & keterlambatan terkunci karena status pembayaran PIC sudah Paid.', 'warning');
    closeModal('modal-edit-fee-late');
    return;
  }

  const feeInput = document.getElementById('edit-fee-late-fee');
  const lateInput = document.getElementById('edit-fee-late-minutes');
  const errEl = document.getElementById('edit-fee-late-error');
  const btn = document.getElementById('btn-submit-edit-fee-late');

  const feeEditable = isRecordFeeEditable(rec);
  const lateEditable = isRecordLateEditable(rec);
  const existingGross = sanitizeFeeAmount(rec.fee);

  if (feeInput && String(feeInput.value).trim() === '') {
    if (errEl) {
      errEl.textContent = 'Nominal fee tidak boleh kosong.';
      errEl.classList.remove('d-none');
    }
    return;
  }
  if (lateInput && (String(lateInput.value).trim() === '' || Number(lateInput.value) < 0)) {
    if (errEl) {
      errEl.textContent = 'Menit keterlambatan harus berupa angka minimal 0.';
      errEl.classList.remove('d-none');
    }
    return;
  }

  if (!feeEditable && feeInput && sanitizeFeeAmount(feeInput.value) !== existingGross) {
    showToast('Nominal fee sudah terkunci (Approved/Paid) dan tidak dapat diubah.', 'warning');
  }

  const finalGrossFee = feeEditable ? sanitizeFeeAmount(feeInput?.value) : existingGross;
  const finalLateMinutes = lateEditable
    ? sanitizeLateMinutes(lateInput?.value)
    : sanitizeLateMinutes(rec.lateMinutes);
  const finalNetFee = Math.max(0, finalGrossFee - finalLateMinutes * LATE_PENALTY_PER_MINUTE);
  const finalLateDeduction = Math.max(0, finalGrossFee - finalNetFee);

  const nowTs = serverNow();
  const actor = getActorLabel();
  const payload = {
    lateMinutes: finalLateMinutes,
    lateDeduction: finalLateDeduction,
    updatedAt: nowTs,
    updatedBy: actor
  };
  // Security lock: ONLY write `fee` when record is still unapproved & unpaid
  if (feeEditable) {
    payload.fee = finalGrossFee;
  }

  if (btn) btn.disabled = true;
  try {
    await update(ref(db, `picAttendance/${target.picId}/${target.eventGroupId}`), payload);
    const picName = state.pics?.[target.picId]?.name || rec.picName || target.picId;
    logAccountActivity({
      action: 'attendance_fee_late',
      category: 'pic',
      detail: `Atur Fee/Telat ${picName} (${rec.eventName || target.eventGroupId}): Fee ${formatRupiah(finalGrossFee)}, Telat ${finalLateMinutes} mnt (-${formatRupiah(finalLateDeduction)}), Net ${formatRupiah(finalNetFee)}`,
      target: `${target.picId}/${target.eventGroupId}`
    });
    state.editingFeeLateTarget = null;
    closeModal('modal-edit-fee-late');
    showToast(
      `Tersimpan: Fee Event ${formatRupiah(finalGrossFee)}${finalLateMinutes > 0 ? `, Telat ${finalLateMinutes} mnt (Net PIC: ${formatRupiah(finalNetFee)})` : ''}.`,
      'success'
    );
  } catch (err) {
    handleWriteError(err, 'Gagal menyimpan nominal fee / keterlambatan.');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openDeclineAttendanceModal(picId, evgId) {
  if (!requirePermission('picAttendanceWrite', 'Akun Anda tidak memiliki izin untuk menolak Absensi PIC.')) return;
  const rec = state.allPicAttendance?.[picId]?.[evgId];
  if (!rec) return;
  if (rec.attendanceStatus !== 'present') {
    showToast('PIC masih berstatus Belum Hadir. Tandai Hadir terlebih dahulu sebelum Decline.', 'warning');
    return;
  }
  if (!isEventGroupFinished(evgId)) {
    showToast('Event / rundown belum selesai. Decline hanya dapat dilakukan setelah event selesai.', 'warning');
    return;
  }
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
      detail: `Status transfer dana event "${eg.eventTitle}" ke BPH diubah menjadi ${nextStatus.toUpperCase()}`,
      target: evgId
    });
    showToast(
      nextStatus === 'paid'
        ? `Transfer dana event "${eg.eventTitle}" ke BPH ditandai PAID.`
        : `Transfer dana event "${eg.eventTitle}" ke BPH dikembalikan ke PENDING.`,
      'success'
    );
  } catch (err) {
    handleWriteError(err, 'Gagal mengubah status transfer event.');
  }
}

async function setPicFeePaymentStatusBulk(picId, evgIds = [], nextPaymentStatus = 'paid') {
  if (!requirePermission('picAttendanceWrite', 'Akun Anda tidak memiliki izin untuk mengubah status pembayaran PIC.')) return;
  let blockedByPendingBudget = 0;
  const validIds = evgIds.filter((evgId) => {
    const rec = state.allPicAttendance?.[picId]?.[evgId];
    if (!rec || rec.approvalStatus !== 'approved') return false;
    if (nextPaymentStatus === 'paid') {
      const liveTransfer = (state.eventGroups?.[evgId]?.transferStatus || rec.eventTransferStatus) === 'paid' ? 'paid' : 'pending';
      if (liveTransfer !== 'paid') {
        blockedByPendingBudget += 1;
        return false;
      }
    }
    return true;
  });
  if (validIds.length === 0) {
    showToast(
      blockedByPendingBudget > 0
        ? 'Status event di All Data Event Budget masih Pending. Tandai event Paid terlebih dahulu sebelum menandai PIC Fee Paid.'
        : 'Tidak ada event Approved yang dipilih untuk diubah status bayarnya.',
      'warning'
    );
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
  assignActiveFolder = '';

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
      startTime: eg.startTime || '',
      explicitEventGroupId: evgId
    });
    state.editingEventGroupId = null;
    closeModal('modal-edit-event-assign');
    showToast(`Assign PIC & BPH untuk "${eg.eventTitle}" berhasil diperbarui.`, 'success');
  } catch (err) {
    handleWriteError(err, 'Gagal memperbarui assign PIC event.');
  }
}

// Rename Event Group Modal (from Absensi View)
function openRenameEventGroupModal(evgId) {
  if (!requirePermission('picAttendanceWrite', 'Akun Anda tidak memiliki izin untuk mengganti nama Event Group.')) return;
  const eg = state.eventGroups?.[evgId];
  let currentTitle = eg?.eventTitle || '';
  let currentDate = eg?.date || '';
  if (!currentTitle) {
    for (const recMap of Object.values(state.allPicAttendance || {})) {
      if (recMap?.[evgId]) {
        currentTitle = recMap[evgId].eventName || '';
        currentDate = recMap[evgId].date || currentDate;
        break;
      }
    }
  }
  if (!evgId) return;

  state.renamingEventGroupId = evgId;
  const subEl = document.getElementById('rename-evg-subtitle');
  const inputEl = document.getElementById('rename-evg-input');
  const errEl = document.getElementById('rename-evg-error');
  if (subEl) {
    subEl.textContent = `Tanggal: ${currentDate ? formatDateReadable(currentDate) : '-'}`;
  }
  if (inputEl) inputEl.value = currentTitle || '';
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('d-none');
  }
  openModal('modal-rename-event-group');
  setTimeout(() => {
    inputEl?.focus();
    inputEl?.select?.();
  }, 40);
}

async function submitRenameEventGroup() {
  if (!requirePermission('picAttendanceWrite', 'Akun Anda tidak memiliki izin untuk mengganti nama Event Group.')) return;
  const evgId = state.renamingEventGroupId;
  if (!evgId) return;

  const inputEl = document.getElementById('rename-evg-input');
  const errEl = document.getElementById('rename-evg-error');
  const btn = document.getElementById('btn-submit-rename-evg');
  const nextTitle = clampText(inputEl?.value || '', 160);

  if (!nextTitle) {
    if (errEl) {
      errEl.textContent = 'Nama Event Group wajib diisi.';
      errEl.classList.remove('d-none');
    }
    inputEl?.focus();
    return;
  }

  const prevTitle = state.eventGroups?.[evgId]?.eventTitle || '';
  const nowTs = serverNow();
  const actor = getActorLabel();
  const updates = {};

  if (state.eventGroups?.[evgId]) {
    updates[`eventGroups/${evgId}/eventTitle`] = nextTitle;
    updates[`eventGroups/${evgId}/updatedAt`] = nowTs;
    updates[`eventGroups/${evgId}/updatedBy`] = actor;
  }

  Object.entries(state.allPicAttendance || {}).forEach(([picId, records]) => {
    if (records?.[evgId]) {
      updates[`picAttendance/${picId}/${evgId}/eventName`] = nextTitle;
      updates[`picAttendance/${picId}/${evgId}/updatedAt`] = nowTs;
      updates[`picAttendance/${picId}/${evgId}/updatedBy`] = actor;
    }
  });

  if (hasPermission('roomsWrite')) {
    Object.entries(state.rooms || {}).forEach(([rid, r]) => {
      if (r && r.eventGroupId === evgId) {
        updates[`rooms/${rid}/eventTitle`] = nextTitle;
        updates[`rooms/${rid}/updatedAt`] = nowTs;
      }
    });
  }

  if (btn) btn.disabled = true;
  try {
    await update(ref(db), updates);
    logAccountActivity({
      action: 'event_group_rename',
      category: 'pic',
      detail: `Mengganti nama Event Group "${prevTitle || evgId}" menjadi "${nextTitle}"`,
      target: evgId
    });
    state.renamingEventGroupId = null;
    closeModal('modal-rename-event-group');
    showToast(`Nama Event Group berhasil diubah menjadi "${nextTitle}".`, 'success');
  } catch (err) {
    handleWriteError(err, 'Gagal mengganti nama Event Group.');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ==================== 7. ADMIN / BPH VIEW: MODUL ABSENSI & EVENT BUDGET ====================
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
      const storedRole = normalizeStoredAssigneeRole(rec.assigneeRole, picObj, picId);
      const breakdown = computeRecordFeeBreakdown(rec);
      ev.records.push({
        ...rec,
        picId,
        eventGroupId: evgId,
        picName: picObj?.name || rec.picName || picId,
        picMajor: picObj?.major || '',
        assigneeRole: storedRole,
        fee: breakdown.grossFee,
        grossFee: breakdown.grossFee,
        lateMinutes: breakdown.lateMinutes,
        lateDeduction: breakdown.lateDeduction,
        netFee: breakdown.netFee
      });
    });
  });

  // Compute aggregates per event group
  return Array.from(eventsMap.values()).map((ev) => {
    ev.records.sort((a, b) => {
      const ra = getAssigneeSortRank(a.assigneeRole);
      const rb = getAssigneeSortRank(b.assigneeRole);
      if (ra !== rb) return ra - rb;
      return (a.picName || '').localeCompare(b.picName || '');
    });
    const bphRecords = ev.records.filter((r) => isBphOrKoorRole(r.assigneeRole));
    const picRecords = ev.records.filter((r) => !isBphOrKoorRole(r.assigneeRole));
    const nonDeclined = ev.records.filter((r) => r.approvalStatus !== 'declined');
    const activeBudget = nonDeclined
      .reduce((s, r) => s + Number(r.grossFee ?? r.fee ?? 0), 0);
    const approvedBudget = ev.records
      .filter((r) => r.approvalStatus === 'approved')
      .reduce((s, r) => s + Number(r.grossFee ?? r.fee ?? 0), 0);
    const totalLateMinutes = nonDeclined.reduce((s, r) => s + Number(r.lateMinutes || 0), 0);
    const totalLateDeduction = nonDeclined.reduce((s, r) => s + Number(r.lateDeduction || 0), 0);
    const roomCount = Math.max(1, Object.keys(ev.roomIds || {}).length);
    const isFinished = isEventGroupFinished(ev.id);
    const waitingApprovalCount = isFinished
      ? ev.records.filter((r) => r.attendanceStatus === 'present' && r.approvalStatus === 'pending').length
      : 0;
    return {
      ...ev,
      isFinished,
      bphCount: bphRecords.length,
      koorCount: bphRecords.length,
      picCount: picRecords.length,
      totalBudget: activeBudget,
      approvedBudget,
      totalLateMinutes,
      totalLateDeduction,
      roomCount,
      waitingApprovalCount
    };
  });
}

// ==================== 8B. ABSENSI LAINNYA (DILUAR INCHARGE) & PRIORITY SORTING ====================
const EDU_FORBIDDEN_RE = /\bedu/i;
const extraAttState = {
  subscribedAll: false,
  subscribedSelfPicId: '',
  allByPic: {},
  selfItems: {},
  memberSubTab: 'incharge', // 'incharge' | 'diluar'
  formOpen: false,
  date: '',
  startTime: '09:00',
  endTime: '12:00',
  jobDesc: '',
  jobError: ''
};

function getStatusPriorityRank(key) {
  // Pending / waiting approval / waiting payment on top; paid / done / clear / declined below
  if (key === 'waiting_approval' || key === 'pending') return 0;
  if (key === 'waiting') return 1;
  if (key === 'paid' || key === 'approved' || key === 'clear' || key === 'done') return 2;
  return 3; // rejected / declined
}

function ensureExtraAttendanceSubscribed({ all = false } = {}) {
  if (!state.user || state.accountStatus === 'deactive') return;
  if (all && state.isAdmin && hasPermission('picAttendanceRead')) {
    if (!extraAttState.subscribedAll) {
      extraAttState.subscribedAll = true;
      const unsub = onValue(
        ref(db, 'extraAttendance'),
        (snap) => {
          extraAttState.allByPic = snap.exists() ? (snap.val() || {}) : {};
          if (state.view === 'absensi') renderAbsensiView();
          else if (state.view === 'my-attendance') scheduleRender();
        },
        () => {}
      );
      state.extraAttendanceAllUnsub = () => {
        unsub();
        extraAttState.subscribedAll = false;
      };
    }
    return;
  }
  const picId = state.linkedPicId;
  if (picId && extraAttState.subscribedSelfPicId !== picId) {
    unsubscribeKey('extraAttendanceSelfUnsub');
    extraAttState.subscribedSelfPicId = picId;
    const unsub = onValue(
      ref(db, `extraAttendance/${picId}`),
      (snap) => {
        extraAttState.selfItems = snap.exists() ? (snap.val() || {}) : {};
        if (state.view === 'my-attendance') scheduleRender();
      },
      () => {}
    );
    state.extraAttendanceSelfUnsub = () => {
      unsub();
      extraAttState.subscribedSelfPicId = '';
    };
  }
}

function getNormalizedExtraAttendanceList({ picIdOnly = '' } = {}) {
  const rows = [];
  const pushPicMap = (pid, map) => {
    Object.entries(map || {}).forEach(([id, r]) => {
      if (!r || typeof r !== 'object') return;
      rows.push({
        id,
        picId: pid,
        picName: String(r.picName || state.pics?.[pid]?.name || pid).trim(),
        date: String(r.date || '').trim(),
        startTime: String(r.startTime || '').trim(),
        endTime: String(r.endTime || '').trim(),
        jobDesc: String(r.jobDesc || '').trim(),
        approvalStatus: r.approvalStatus === 'approved' ? 'approved' : (r.approvalStatus === 'declined' ? 'declined' : 'pending'),
        createdAt: Number(r.createdAt || 0),
        approvedBy: String(r.approvedBy || '').trim()
      });
    });
  };
  if (picIdOnly) {
    const src = (extraAttState.selfItems && Object.keys(extraAttState.selfItems).length > 0 && picIdOnly === state.linkedPicId)
      ? extraAttState.selfItems
      : (extraAttState.allByPic?.[picIdOnly] || {});
    pushPicMap(picIdOnly, src);
  } else {
    Object.entries(extraAttState.allByPic || {}).forEach(([pid, map]) => pushPicMap(pid, map));
  }
  return rows.sort((a, b) => {
    const ra = getStatusPriorityRank(a.approvalStatus);
    const rb = getStatusPriorityRank(b.approvalStatus);
    if (ra !== rb) return ra - rb;
    return (b.date || '').localeCompare(a.date || '') || (b.createdAt - a.createdAt);
  });
}

function renderExtraAttendanceFormHtml() {
  const todayStr = todayISO();
  return `
    <div class="bg-surface border border-brand/45 rounded-2xl p-4 sm:p-5 space-y-3">
      <div class="flex items-center justify-between gap-2">
        <div>
          <h3 class="text-sm sm:text-base font-extrabold text-white">Tambah Absensi Lainnya</h3>
          <p class="text-xs text-slate-400">Untuk pekerjaan di luar event Incharge &amp; di luar Edufair.</p>
        </div>
        <button type="button" data-action="extra-att-toggle-form" class="text-xs font-bold text-slate-400 hover:text-white px-2 py-1">Tutup</button>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
        <div>
          <label for="extra-att-date" class="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">Tanggal *</label>
          <input id="extra-att-date" type="date" value="${escapeHtml(extraAttState.date || todayStr)}"
            class="w-full px-3 py-2 rounded-lg bg-canvas border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
        </div>
        <div>
          <label for="extra-att-start" class="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">Jam Mulai *</label>
          <input id="extra-att-start" type="time" value="${escapeHtml(extraAttState.startTime || '09:00')}"
            class="w-full px-3 py-2 rounded-lg bg-canvas border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
        </div>
        <div>
          <label for="extra-att-end" class="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">Jam Selesai *</label>
          <input id="extra-att-end" type="time" value="${escapeHtml(extraAttState.endTime || '12:00')}"
            class="w-full px-3 py-2 rounded-lg bg-canvas border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
        </div>
      </div>
      <div class="text-xs">
        <label for="extra-att-job" class="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">Pekerjaan *</label>
        <input id="extra-att-job" type="text" maxlength="160" value="${escapeHtml(extraAttState.jobDesc || '')}"
          placeholder="Contoh: Persiapan booth Open House, dokumentasi, bantu administrasi..."
          class="w-full px-3 py-2 rounded-lg bg-canvas border ${extraAttState.jobError ? 'border-red-500' : 'border-line-strong'} text-white focus:border-brand focus:outline-none" />
        <p id="extra-att-job-err" class="${extraAttState.jobError ? '' : 'd-none '}mt-1.5 text-xs font-semibold text-red-400 camvis-field-error">${escapeHtml(extraAttState.jobError || 'Lakukan Request Edufair')}</p>
      </div>
      <div class="flex justify-end gap-2">
        <button type="button" data-action="extra-att-toggle-form"
          class="px-3.5 py-2 rounded-xl bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-slate-300">Batal</button>
        <button type="button" data-action="extra-att-save"
          class="px-4 py-2 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold">Simpan Absensi Lainnya</button>
      </div>
    </div>
  `;
}

function bindExtraAttendanceJobInput() {
  const jobEl = document.getElementById('extra-att-job');
  const errEl = document.getElementById('extra-att-job-err');
  if (!jobEl) return;
  jobEl.addEventListener('input', () => {
    const val = jobEl.value || '';
    const hasEdu = EDU_FORBIDDEN_RE.test(val);
    extraAttState.jobError = hasEdu ? 'Lakukan Request Edufair' : '';
    if (errEl) {
      errEl.textContent = 'Lakukan Request Edufair';
      errEl.classList.toggle('d-none', !hasEdu);
    }
    jobEl.classList.toggle('border-red-500', hasEdu);
  });
}

const absensiDateRange = {
  start: '',
  end: ''
};

function isDateInAbsensiRange(dateStr) {
  const s = absensiDateRange.start || '';
  const e = absensiDateRange.end || '';
  if (!s && !e) return true;
  const d = String(dateStr || '').trim();
  if (!d) return false;
  if (s && d < s) return false;
  if (e && d > e) return false;
  return true;
}

function renderAbsensiDateRangeBarHtml() {
  const s = absensiDateRange.start || '';
  const e = absensiDateRange.end || '';
  const hasRange = Boolean(s || e);
  return `
    <div class="bg-surface border border-line rounded-2xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-end justify-between gap-2.5 text-xs">
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 items-end flex-1 max-w-2xl">
        <div>
          <label for="absensi-date-start" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Dari Tanggal</label>
          <input id="absensi-date-start" type="date" value="${escapeHtml(s)}"
            class="w-full h-9 px-2.5 rounded-lg bg-canvas border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
        </div>
        <div>
          <label for="absensi-date-end" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Sampai Tanggal</label>
          <input id="absensi-date-end" type="date" value="${escapeHtml(e)}"
            class="w-full h-9 px-2.5 rounded-lg bg-canvas border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
        </div>
        <div class="col-span-2 sm:col-span-1 flex items-center gap-1.5">
          <button type="button" data-action="absensi-date-apply"
            class="flex-1 h-9 px-3 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 font-extrabold inline-flex items-center justify-center transition-colors">
            Terapkan
          </button>
          ${hasRange ? `
            <button type="button" data-action="absensi-date-reset"
              class="h-9 px-3 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong font-bold text-slate-300 inline-flex items-center justify-center transition-colors">
              Reset
            </button>
          ` : ''}
        </div>
      </div>
      ${hasRange ? `
        <div class="text-[11px] font-semibold text-sky-300">
          Filter aktif: <span class="font-mono">${escapeHtml(s || '...')}</span> s/d <span class="font-mono">${escapeHtml(e || '...')}</span>
        </div>
      ` : '<div class="text-[11px] text-slate-400">Filter range tanggal berlaku untuk seluruh sub-page Absensi.</div>'}
    </div>
  `;
}

function renderDiluarInchargeBphTabHtml(canWrite) {
  ensureExtraAttendanceSubscribed({ all: true });
  const list = getNormalizedExtraAttendanceList().filter((r) => isDateInAbsensiRange(r.date));
  const pendingExtraList = list.filter((r) => r.approvalStatus === 'pending');
  const pendingCount = pendingExtraList.length;
  const approvedExtraList = list.filter((r) => r.approvalStatus === 'approved');
  const selfPicId = state.linkedPicId;
  const edufairAbsenHtml = renderAbsenEdufairSectionHtml({
    startDate: absensiDateRange.start,
    endDate: absensiDateRange.end,
    extraApprovedEntries: approvedExtraList
  });

  return `
    <div class="space-y-4">
      <div class="bg-surface border border-line rounded-2xl p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-base font-extrabold text-white">Absensi Diluar Incharge (Edufair &amp; Absensi Lainnya)</h2>
          <p class="text-xs text-slate-400 mt-0.5">Approval Absensi Lainnya (${pendingCount} menunggu approval) &amp; rekap absensi per akun terpadu.</p>
        </div>
        ${selfPicId ? `
          <div class="flex flex-wrap items-center gap-2">
            <button type="button" data-action="extra-att-toggle-form"
              class="px-3.5 py-2 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
              ${extraAttState.formOpen ? 'Tutup Form' : '+ Absensi Lainnya'}
            </button>
          </div>
        ` : ''}
      </div>

      ${extraAttState.formOpen ? renderExtraAttendanceFormHtml() : ''}

      ${pendingExtraList.length > 0 ? `
        <div class="bg-surface border border-line rounded-2xl overflow-hidden">
          <div class="px-5 py-3.5 border-b border-line flex items-center justify-between gap-2">
            <h3 class="text-sm font-extrabold text-white">Daftar Absensi Lainnya (${pendingExtraList.length})</h3>
            <span class="text-[11px] text-slate-400">Menunggu Approval</span>
          </div>
          <div class="divide-y divide-line/70">
            ${pendingExtraList.map((r) => `
              <div class="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div class="min-w-0 space-y-1">
                  <div class="flex items-center gap-2 flex-wrap">
                    <span class="text-sm font-extrabold text-white">${escapeHtml(r.picName)}</span>
                    <span class="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/45 text-amber-300 text-[10px] font-bold">Waiting Approval</span>
                    <span class="text-xs font-mono text-slate-400">${escapeHtml(r.date ? formatDateReadable(r.date) : '-')} &bull; ${escapeHtml(r.startTime)}&ndash;${escapeHtml(r.endTime)}</span>
                  </div>
                  <div class="text-xs text-slate-300">Pekerjaan: <strong class="text-white">${escapeHtml(r.jobDesc)}</strong></div>
                </div>
                ${canWrite ? `
                  <div class="flex items-center gap-1.5 shrink-0">
                    <button type="button" data-action="extra-att-approve" data-pic-id="${escapeHtml(r.picId)}" data-entry-id="${escapeHtml(r.id)}"
                      class="px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-[11px] font-extrabold">Approve</button>
                    <button type="button" data-action="extra-att-decline" data-pic-id="${escapeHtml(r.picId)}" data-entry-id="${escapeHtml(r.id)}"
                      class="px-3 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 border border-red-500/40 text-red-300 text-[11px] font-bold">Decline</button>
                  </div>
                ` : ''}
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}

      ${edufairAbsenHtml}
    </div>
  `;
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
  const activeTab = state.absensiTab === 'pic-fee'
    ? 'pic-fee'
    : (state.absensiTab === 'extra' ? 'extra' : 'events');
  const isDiluarMode = activeTab === 'extra';
  const showRecapLabel = canAccessSelfPortal();

  const headerHtml = `
    <div class="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
      <div>
        <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[11px] font-bold uppercase tracking-wider mb-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
          ${showRecapLabel ? 'Recap Absen &amp; Event Budget' : 'Absensi &amp; Event Budget'}
        </div>
        <div class="flex items-center gap-2.5 flex-wrap">
          <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">${showRecapLabel ? 'Recap Absensi &amp; Budget' : 'Recap Absensi PIC &amp; Budget'}</h1>
          <span class="camvis-dev-badge inline-flex items-center px-2.5 py-0.5 rounded-full bg-orange-500/15 border border-orange-500/35 text-[10px] font-bold uppercase tracking-wider text-orange-300">Dalam Pengembangan</span>
        </div>
        <p class="text-sm text-slate-400 mt-1">
          Verifikasi kehadiran PIC/BPH (Incharge &amp; Diluar Incharge), approval, total budget per Event Group, dan pembayaran fee per PIC.
        </p>
      </div>

      <div class="flex flex-wrap items-center gap-2">
        ${showRecapLabel ? `
          <button type="button" data-action="member-open-attendance"
            class="px-3.5 py-2.5 rounded-xl bg-surface hover:bg-elevated border border-line-strong text-xs sm:text-sm font-bold text-slate-200 hover:text-white transition-colors">
            Absensi Saya
          </button>
        ` : ''}
        <button type="button" data-action="absensi-tab" data-tab="events"
          class="px-4 py-2.5 rounded-xl border text-xs sm:text-sm font-bold transition-colors ${
            activeTab === 'events'
              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
              : 'bg-surface border-line text-slate-300 hover:text-white hover:bg-elevated'
          }">
          Incharge &bull; Event &amp; Budget
        </button>
        <button type="button" data-action="absensi-tab" data-tab="pic-fee"
          class="px-4 py-2.5 rounded-xl border text-xs sm:text-sm font-bold transition-colors ${
            activeTab === 'pic-fee'
              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
              : 'bg-surface border-line text-slate-300 hover:text-white hover:bg-elevated'
          }">
          Incharge &bull; PIC Fee
        </button>
        <button type="button" data-action="absensi-tab" data-tab="extra"
          class="px-4 py-2.5 rounded-xl border text-xs sm:text-sm font-bold transition-colors ${
            isDiluarMode
              ? 'bg-sky-500/15 border-sky-500/40 text-sky-300'
              : 'bg-surface border-line text-slate-300 hover:text-white hover:bg-elevated'
          }">
          Diluar Incharge
        </button>
      </div>
    </div>
  `;

  const dateRangeBarHtml = renderAbsensiDateRangeBarHtml();

  if (isDiluarMode) {
    container.innerHTML = `<div class="space-y-6">${headerHtml}${dateRangeBarHtml}${renderDiluarInchargeBphTabHtml(canWrite)}</div>`;
    bindExtraAttendanceJobInput();
    return;
  }

  if (activeTab === 'pic-fee') {
    container.innerHTML = `<div class="space-y-6">${headerHtml}${dateRangeBarHtml}${renderPicFeeTabHtml(canWrite)}</div>`;
    bindAbsensiSearchInputs();
    return;
  }

  container.innerHTML = `<div class="space-y-6">${headerHtml}${dateRangeBarHtml}${renderAllEventsBudgetTabHtml(canWrite)}</div>`;
  bindAbsensiSearchInputs();
}

function renderAllEventsBudgetTabHtml(canWrite) {
  const allEvents = buildEventGroupsIndex().filter((ev) => isDateInAbsensiRange(ev.date));
  const q = (state.absensiSearch || '').trim().toLowerCase();
  const filter = state.absensiFilter || 'all';

  const filteredEvents = allEvents
    .filter((ev) => {
      if (filter === 'pending' && ev.transferStatus !== 'pending') return false;
      if (filter === 'paid' && ev.transferStatus !== 'paid') return false;
      if (!q) return true;
      if ((ev.eventTitle || '').toLowerCase().includes(q)) return true;
      if ((ev.date || '').includes(q)) return true;
      return ev.records.some((r) => (r.picName || '').toLowerCase().includes(q));
    })
    .sort((a, b) => {
      const rankOf = (ev) => (ev.waitingApprovalCount > 0 ? 0 : (ev.transferStatus === 'pending' ? 1 : 2));
      const ra = rankOf(a);
      const rb = rankOf(b);
      if (ra !== rb) return ra - rb;
      return (b.date || '').localeCompare(a.date || '') || (a.eventTitle || '').localeCompare(b.eventTitle || '');
    });

  // Grand Totals across all Event Groups
  const grandTotalBudget = allEvents.reduce((s, e) => s + e.totalBudget, 0);
  const grandPaidBudget = allEvents.filter((e) => e.transferStatus === 'paid').reduce((s, e) => s + e.totalBudget, 0);
  const grandPendingBudget = Math.max(0, grandTotalBudget - grandPaidBudget);
  const pendingApprovalTotal = allEvents.reduce((s, e) => s + e.waitingApprovalCount, 0);
  const grandLateMinutes = allEvents.reduce((s, e) => s + Number(e.totalLateMinutes || 0), 0);
  const grandLateDeduction = allEvents.reduce((s, e) => s + Number(e.totalLateDeduction || 0), 0);
  const canEditFeeLate = canEditFeeAndLateness();

  const eventCardsHtml = filteredEvents.length === 0
    ? `
      <div class="bg-surface border border-line rounded-2xl p-10 text-center space-y-2">
        <div class="text-sm font-bold text-white">Belum Ada Data Event &amp; Budget</div>
        <p class="text-xs text-slate-400 max-w-md mx-auto">
          Buat ruangan / rundown di <strong>Rundown Monitor</strong> dan assign PIC &amp; BPH untuk mulai mencatat absensi dan budget secara otomatis.
        </p>
      </div>
    `
    : filteredEvents.map((ev) => {
        const isExpanded = state.absensiExpandedDate === ev.id;
        const isTransferPaid = ev.transferStatus === 'paid';

        const detailHtml = isExpanded ? `
          <div class="border-t border-line bg-canvas/60">
            <div class="px-4 sm:px-5 py-3.5 border-b border-line bg-surface/60 space-y-2.5">
              <div class="text-[11px] text-slate-400 leading-relaxed">
                Status <strong class="text-slate-200">Transfer Event</strong> menandakan dana event (gross sebelum potongan telat) sudah ditransfer ke BPH. Untuk menandai pembayaran ke masing-masing PIC, gunakan tab <strong class="text-emerald-300">PIC Fee</strong>.
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-line/60">
                ${canWrite ? `
                  <div class="flex flex-wrap items-center gap-2">
                    <button type="button" data-action="absensi-rename-event-group" data-evg-id="${escapeHtml(ev.id)}"
                      class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-semibold text-slate-200 transition-colors">
                      Rename Grup
                    </button>
                    <button type="button" data-action="absensi-edit-event-assign" data-evg-id="${escapeHtml(ev.id)}"
                      class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-semibold text-slate-200 transition-colors">
                      Kelola Assign PIC
                    </button>
                  </div>
                  <button type="button" data-action="absensi-toggle-transfer" data-evg-id="${escapeHtml(ev.id)}"
                    title="Status transfer dana event ke BPH (terpisah dari status bayar ke masing-masing PIC)"
                    class="px-3 py-1.5 rounded-lg border text-xs font-extrabold uppercase tracking-wide transition-colors inline-flex items-center gap-1.5 shrink-0 ${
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

            ${ev.totalLateDeduction > 0 ? `
              <div class="px-4 sm:px-5 py-2.5 border-b border-line bg-amber-500/10 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div class="text-amber-200">
                  Selisih potongan telat event ini: <strong class="font-mono text-amber-300">${escapeHtml(formatRupiah(ev.totalLateDeduction))}</strong>
                  <span class="text-slate-300">(${ev.totalLateMinutes} menit • dana transfer ke BPH tetap gross ${escapeHtml(formatRupiah(ev.totalBudget))})</span>
                </div>
                <button type="button" data-action="absensi-add-to-kas" data-amount="${ev.totalLateDeduction}" data-evg-id="${escapeHtml(ev.id)}"
                  class="px-3 py-1 rounded-lg bg-amber-500/15 hover:bg-elevated border border-amber-400/50 text-amber-200 font-bold text-[11px] transition-colors">
                  Tambahkan ke Uang Kas
                </button>
              </div>
            ` : ''}

            ${ev.records.length === 0 ? `
              <div class="p-6 text-center text-xs text-slate-500">Belum ada PIC/BPH di-assign pada event ini.</div>
            ` : `
              <div class="divide-y divide-line/70">
                ${ev.records.map((rec) => {
                  const isPresent = rec.attendanceStatus === 'present';
                  const canApproveOrDecline = canWrite && isPresent && ev.isFinished;
                  const canEditFee = canEditFeeLate && isRecordFeeEditable(rec);
                  const canEditLate = canEditFeeLate && isRecordLateEditable(rec);
                  const st = resolveAttendanceDisplayStatus(rec, ev.transferStatus);
                  const checkinLabel = isPresent
                    ? `Hadir${rec.checkedInAt ? ` (${formatHHMM(new Date(rec.checkedInAt))}${rec.checkedInMethod === 'manual' ? ' • Manual' : ' • Auto'})` : ''}`
                    : 'Belum Hadir';
                  return `
                    <div class="cv-absensi-pic-row px-4 sm:px-5 py-3 hover:bg-elevated/50 transition-colors">
                      <div class="min-w-0 space-y-1">
                        <div class="flex items-center gap-2 flex-wrap">
                          <span class="text-sm font-bold text-white truncate">${escapeHtml(rec.picName)}</span>
                          ${renderAssigneeRoleBadge(rec.assigneeRole)}
                        </div>
                        ${isPresent && !ev.isFinished && rec.approvalStatus === 'pending' ? `
                          <div class="text-[11px] text-slate-500 italic">Approval aktif setelah event selesai</div>
                        ` : ''}
                        ${rec.approvalStatus === 'declined' && rec.declineReason ? `
                          <div class="text-xs text-red-300 bg-red-950/40 border border-red-700/60 rounded-lg px-2.5 py-1.5 mt-1">
                            <strong>Alasan Decline:</strong> ${escapeHtml(rec.declineReason)}
                          </div>
                        ` : ''}
                      </div>

                      <div class="flex flex-wrap items-center gap-1.5 text-xs">
                        <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold whitespace-nowrap ${isPresent ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/35' : 'bg-elevated text-slate-400 border border-slate-600'}">
                          ${escapeHtml(checkinLabel)}
                        </span>
                        ${rec.lateMinutes > 0 && rec.approvalStatus !== 'declined' ? `
                          <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold whitespace-nowrap bg-amber-500/15 text-amber-300 border border-amber-500/40">
                            Telat ${rec.lateMinutes} mnt (-${escapeHtml(formatRupiah(rec.lateDeduction))})
                          </span>
                        ` : ''}
                      </div>

                      <div class="flex items-center lg:justify-center">
                        ${renderStatusBadge(st)}
                      </div>

                      <div class="text-left lg:text-right whitespace-nowrap">
                        <div class="font-mono text-sm font-extrabold tabular-nums ${rec.approvalStatus === 'declined' ? 'text-slate-500 line-through' : 'text-white'}">
                          ${escapeHtml(formatRupiah(rec.grossFee))}
                        </div>
                        ${rec.lateMinutes > 0 && rec.approvalStatus !== 'declined' ? `
                          <div class="text-[10px] font-mono tabular-nums text-amber-300">Net PIC: ${escapeHtml(formatRupiah(rec.netFee))}</div>
                        ` : ''}
                      </div>

                      <div class="flex flex-wrap items-center lg:justify-end gap-1.5 shrink-0">
                        ${(canEditFee || canEditLate) ? `
                          <button type="button" data-action="absensi-edit-fee-late" data-pic-id="${escapeHtml(rec.picId)}" data-evg-id="${escapeHtml(ev.id)}"
                            title="${canEditFee ? 'Edit nominal fee (sebelum Approve) atau atur menit keterlambatan' : 'Fee sudah dikunci (Approved); hanya dapat mengatur menit keterlambatan'}"
                            class="px-2.5 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-slate-200 text-xs font-bold transition-colors">
                            ${canEditFee ? 'Edit Fee / Telat' : 'Atur Telat'}
                          </button>
                        ` : (canEditFeeLate && rec.paymentStatus === 'paid' ? `
                          <span class="px-2 py-1 rounded bg-elevated border border-line text-[10px] font-semibold text-slate-500">Fee Terkunci</span>
                        ` : '')}
                        ${canWrite && !isPresent ? `
                          <button type="button" data-action="absensi-mark-present" data-pic-id="${escapeHtml(rec.picId)}" data-evg-id="${escapeHtml(ev.id)}"
                            class="px-3 py-1.5 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/45 text-brand-soft text-xs font-bold transition-colors">
                            Hadir
                          </button>
                        ` : ''}
                        ${canApproveOrDecline && rec.approvalStatus !== 'approved' ? `
                          <button type="button" data-action="absensi-approve" data-pic-id="${escapeHtml(rec.picId)}" data-evg-id="${escapeHtml(ev.id)}"
                            class="px-2.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-extrabold transition-colors">
                            Approve
                          </button>
                        ` : ''}
                        ${canApproveOrDecline && rec.approvalStatus !== 'declined' ? `
                          <button type="button" data-action="absensi-decline" data-pic-id="${escapeHtml(rec.picId)}" data-evg-id="${escapeHtml(ev.id)}"
                            class="px-2.5 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-950/80 border border-red-500/45 text-red-300 text-xs font-bold transition-colors">
                            Decline
                          </button>
                        ` : ''}
                      </div>
                    </div>
                  `;
                }).join('')}
              </div>
            `}
          </div>
        ` : '';

        return `
          <div class="bg-surface border ${isExpanded ? 'border-emerald-500/40' : 'border-line'} rounded-2xl overflow-hidden transition-colors">
            <button type="button" data-action="absensi-toggle-event" data-evg-id="${escapeHtml(ev.id)}"
              class="w-full text-left px-5 py-4 hover:bg-elevated/50 transition-colors flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div class="min-w-0 space-y-1">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="text-base font-extrabold text-white">${escapeHtml(ev.eventTitle)}</span>
                  <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase ${ev.isFinished ? 'bg-elevated text-slate-400 border border-line' : 'bg-brand/15 text-brand-soft border border-brand/40'}">${ev.isFinished ? 'Selesai' : 'Aktif'}</span>
                  <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase inline-flex items-center gap-1 ${isTransferPaid ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/40' : 'bg-orange-500/15 text-orange-300 border border-orange-500/40'}">
                    <span class="w-1.5 h-1.5 rounded-full ${isTransferPaid ? 'bg-emerald-400' : 'bg-orange-400'}"></span>
                    <span>${isTransferPaid ? 'Paid' : 'Pending'}</span>
                  </span>
                  ${ev.waitingApprovalCount > 0 ? `<span class="px-2 py-0.5 rounded-full bg-orange-500/15 border border-orange-500/40 text-[10px] font-bold text-orange-300">${ev.waitingApprovalCount} Perlu Approval</span>` : ''}
                  ${ev.totalLateDeduction > 0 ? `<span class="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/40 text-[10px] font-bold text-amber-300">Potongan Telat ${escapeHtml(formatRupiah(ev.totalLateDeduction))}</span>` : ''}
                </div>
                <div class="text-xs text-slate-400 flex flex-wrap items-center gap-2">
                  <span>${escapeHtml(ev.date ? formatDateReadable(ev.date) : 'Tanpa Tanggal')}</span>
                  ${ev.startTime ? `<span class="text-slate-600">&bull;</span><span>Start: <strong class="font-mono text-slate-200">${escapeHtml(ev.startTime)}</strong></span>` : ''}
                  <span class="text-slate-600">&bull;</span>
                  <span>Incharge: <strong class="role-text-bph">${ev.bphCount} BPH</strong> &bull; <strong class="text-slate-200">${ev.picCount} PIC</strong></span>
                </div>
              </div>
              <div class="flex items-center justify-between md:justify-end gap-3 shrink-0">
                <div class="text-right">
                  <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Total Budget Event</div>
                  <div class="font-mono text-lg font-extrabold text-brand-soft tabular-nums">${escapeHtml(formatRupiah(ev.totalBudget))}</div>
                </div>
                <svg class="w-5 h-5 text-slate-400 transition-transform ${isExpanded ? 'rotate-180 text-emerald-300' : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2">
                  <polyline points="6 9 12 15 18 9"></polyline>
                </svg>
              </div>
            </button>
            ${detailHtml}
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
        <div class="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Transfer ke BPH (Pending)</div>
        <div class="font-mono text-2xl font-extrabold text-orange-300 mt-1 tabular-nums">${escapeHtml(formatRupiah(grandPendingBudget))}</div>
        <div class="text-[11px] text-slate-400 mt-1">${allEvents.filter((e) => e.transferStatus !== 'paid').length} event masih Pending</div>
      </div>
      <div class="bg-surface border border-line rounded-2xl p-4">
        <div class="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Transfer ke BPH (Paid)</div>
        <div class="font-mono text-2xl font-extrabold text-emerald-400 mt-1 tabular-nums">${escapeHtml(formatRupiah(grandPaidBudget))}</div>
        <div class="text-[11px] text-slate-400 mt-1">${allEvents.filter((e) => e.transferStatus === 'paid').length} event sudah Paid</div>
      </div>
      <div class="bg-surface border border-line rounded-2xl p-4">
        <div class="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Menunggu Approval</div>
        <div class="font-mono text-2xl font-extrabold ${pendingApprovalTotal > 0 ? 'text-orange-300' : 'text-slate-300'} mt-1 tabular-nums">${pendingApprovalTotal}</div>
        <div class="text-[11px] text-slate-400 mt-1">Event selesai &amp; siap verifikasi</div>
      </div>
    </div>

    ${renderLateDeductionBanner(
      grandLateDeduction,
      grandLateMinutes,
      'Nominal transfer event ke BPH tetap dihitung dari gross sebelum potongan keterlambatan; selisih ini merupakan sisa dari potongan fee PIC.'
    )}

    <!-- Search & Filter -->
    ${(() => {
      const eventFilters = [
        { key: 'all', label: `Semua (${allEvents.length})` },
        { key: 'pending', label: `Transfer Pending (${allEvents.filter((e) => e.transferStatus !== 'paid').length})` },
        { key: 'paid', label: `Transfer Paid (${allEvents.filter((e) => e.transferStatus === 'paid').length})` }
      ];
      const filterBtnsHtml = eventFilters.map((f) => `
        <button type="button" data-action="absensi-events-filter" data-filter="${f.key}"
          class="px-3 py-2 rounded-lg border text-xs font-bold transition-colors ${
            filter === f.key
              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
              : 'bg-surface border-line text-slate-400 hover:text-white'
          }">
          ${escapeHtml(f.label)}
        </button>
      `).join('');
      return `
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <input id="absensi-events-search" type="text" value="${escapeHtml(state.absensiSearch || '')}"
        placeholder="Cari nama Event Group, tanggal, atau nama PIC..."
        class="w-full sm:max-w-sm px-3.5 py-2.5 rounded-xl bg-surface border border-line focus:border-emerald-400 focus:outline-none text-sm text-white placeholder-slate-500" />
      <details class="sm:hidden bg-surface border border-line rounded-xl p-2.5">
        <summary class="list-none cursor-pointer flex items-center justify-between text-xs font-bold text-slate-200 px-1">
          <span>Filter${filter !== 'all' ? ' (1)' : ''}</span>
          <span class="text-slate-400 text-[11px]">&#9662;</span>
        </summary>
        <div class="flex items-center gap-1.5 flex-wrap pt-2.5 mt-2 border-t border-line/60">
          ${filterBtnsHtml}
        </div>
      </details>
      <div class="hidden sm:flex items-center gap-1.5 flex-wrap">
        ${filterBtnsHtml}
      </div>
    </div>
      `;
    })()}

    <!-- Event Group Accordion List -->
    <div class="space-y-3">
      ${eventCardsHtml}
    </div>
  `;
}

// ==================== 8. TAB 2: PIC FEE (BPH / ADMIN) ====================
function buildPicFeeList() {
  const list = [];
  const seenPicIds = new Set();

  // All PIC, Ca-BPH & BPH from /pics (exclude Admin accounts)
  Object.entries(state.pics || {}).forEach(([picId, p]) => {
    if (!p || typeof p !== 'object') return;
    if (getLivePicEventRole(picId, p) === 'Admin') return;
    seenPicIds.add(picId);
    list.push(computePicFeeSummary(picId, p));
  });

  // Also include any picId that has attendance records even if removed from /pics
  Object.keys(state.allPicAttendance || {}).forEach((picId) => {
    if (seenPicIds.has(picId)) return;
    const p = state.pics?.[picId];
    if (p && getLivePicEventRole(picId, p) === 'Admin') return;
    list.push(computePicFeeSummary(picId, p || { name: picId }));
  });

  const hasAnyWaiting = list.some((x) => x.waitingCount > 0 || x.waitingFee > 0);
  const genMode = hasAnyWaiting ? 'asc' : 'desc';
  const getPicGens = (picId) => {
    const p = state.pics?.[picId];
    return normalizeGensList(p?.gens || (p?.linkedUid ? state.managedAccounts?.[p.linkedUid]?.gens : null) || []);
  };
  const getPicFeePriority = (item) => {
    if (item.waitingCount > 0 || item.waitingFee > 0) return 0; // Waiting (takes priority even if Pending also exists)
    if (item.pendingCount > 0 || item.pendingFee > 0) return 1; // Pending
    return 2; // Kosong (no Waiting & no Pending)
  };

  return list.sort((a, b) => {
    const pa = getPicFeePriority(a);
    const pb = getPicFeePriority(b);
    if (pa !== pb) return pa - pb;
    const ga = getPrimaryGenSortValue(getPicGens(a.picId), genMode);
    const gb = getPrimaryGenSortValue(getPicGens(b.picId), genMode);
    if (ga !== gb) return genMode === 'asc' ? (ga - gb) : (gb - ga);
    return a.name.localeCompare(b.name, 'id', { sensitivity: 'base' });
  });
}

function computePicFeeSummary(picId, picObj) {
  const rawRecords = state.allPicAttendance?.[picId] || {};
  const records = Object.entries(rawRecords)
    .filter(([, rec]) => rec && typeof rec === 'object' && isDateInAbsensiRange(rec.date))
    .map(([evgId, rec]) => {
      const liveTransfer = state.eventGroups?.[evgId]?.transferStatus || rec.eventTransferStatus || 'pending';
      const st = resolveAttendanceDisplayStatus(rec, liveTransfer);
      const breakdown = computeRecordFeeBreakdown(rec);
      return {
        ...rec,
        eventGroupId: evgId,
        picId,
        grossFee: breakdown.grossFee,
        lateMinutes: breakdown.lateMinutes,
        lateDeduction: breakdown.lateDeduction,
        netFee: breakdown.netFee,
        fee: breakdown.netFee,
        liveTransfer,
        displayStatus: st
      };
    })
    .sort((a, b) => {
      const ra = getStatusPriorityRank(a.displayStatus.key);
      const rb = getStatusPriorityRank(b.displayStatus.key);
      if (ra !== rb) return ra - rb;
      return (b.date || '').localeCompare(a.date || '');
    });

  let pendingFee = 0;
  let waitingFee = 0;
  let paidFee = 0;
  let pendingCount = 0;
  let waitingCount = 0;
  let paidCount = 0;
  let totalLateMinutes = 0;
  let totalLateDeduction = 0;

  records.forEach((r) => {
    if (r.approvalStatus !== 'declined') {
      totalLateMinutes += Number(r.lateMinutes || 0);
      totalLateDeduction += Number(r.lateDeduction || 0);
    }
    if (r.displayStatus.key === 'pending') {
      pendingFee += r.netFee;
      pendingCount += 1;
    } else if (r.displayStatus.key === 'waiting') {
      waitingFee += r.netFee;
      waitingCount += 1;
    } else if (r.displayStatus.key === 'paid') {
      paidFee += r.netFee;
      paidCount += 1;
    }
  });

  const role = getPicDefaultEventRole(picObj, picId);
  return {
    picId,
    name: String(picObj?.name || records[0]?.picName || picId),
    major: String(picObj?.major || ''),
    role,
    records,
    pendingFee,
    waitingFee,
    paidFee,
    pendingCount,
    waitingCount,
    paidCount,
    totalLateMinutes,
    totalLateDeduction
  };
}

function renderPicFeeTabHtml(canWrite) {
  const canEditFeeLate = canEditFeeAndLateness();

  // Detail View for a single PIC/BPH
  if (state.picFeeSelectedPicId) {
    const picId = state.picFeeSelectedPicId;
    const picObj = state.pics?.[picId] || { name: picId };
    const summary = computePicFeeSummary(picId, picObj);
    const selectMode = Boolean(state.picFeeSelectMode);
    const selectedSet = new Set(state.picFeeSelectedKeys || []);
    const selectedRecords = summary.records.filter((r) => selectedSet.has(r.eventGroupId) && r.approvalStatus === 'approved');
    const selectedTotalFee = selectedRecords.reduce((s, r) => s + r.netFee, 0);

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

        <!-- PIC Fee Header Card (Order: 1. Pending, 2. Waiting, 3. Paid) -->
        <div class="bg-surface border border-line rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div class="space-y-1">
            <div class="flex items-center gap-2 flex-wrap">
              <h2 class="text-xl font-extrabold text-white">${escapeHtml(summary.name)}</h2>
              ${renderAssigneeRoleBadge(summary.role)}
              ${summary.major ? `<span class="font-mono text-xs px-2 py-0.5 rounded bg-elevated text-slate-300 border border-line">${escapeHtml(summary.major)}</span>` : ''}
            </div>
            <p class="text-xs text-slate-400">
              ${summary.records.length} riwayat event incharge &bull; Nominal berikut sudah merupakan net fee setelah potongan keterlambatan.
            </p>
            ${summary.totalLateDeduction > 0 ? `
              <div class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-500/15 border border-amber-500/40 text-amber-200 text-xs font-semibold">
                Total Potongan Keterlambatan: <span class="font-mono font-bold text-amber-300">-${escapeHtml(formatRupiah(summary.totalLateDeduction))}</span> (${summary.totalLateMinutes} menit)
              </div>
            ` : ''}
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5 sm:gap-3 w-full sm:w-auto shrink-0">
            <div class="px-3.5 py-2.5 rounded-xl bg-canvas border border-line">
              <div class="text-[10px] font-bold uppercase text-orange-300">Pending</div>
              <div class="font-mono text-sm sm:text-base font-extrabold text-orange-300 mt-0.5">${escapeHtml(formatRupiah(summary.pendingFee))}</div>
            </div>
            <div class="px-3.5 py-2.5 rounded-xl bg-canvas border border-line">
              <div class="text-[10px] font-bold uppercase text-yellow-300">Waiting</div>
              <div class="font-mono text-sm sm:text-base font-extrabold text-yellow-300 mt-0.5">${escapeHtml(formatRupiah(summary.waitingFee))}</div>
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
                const isEventBudgetPaid = rec.liveTransfer === 'paid';
                const canMarkPaid = isApproved && (isPaid || isEventBudgetPaid);
                const isSelected = selectedSet.has(rec.eventGroupId);
                const canEditFee = canEditFeeLate && isRecordFeeEditable(rec);
                const canEditLate = canEditFeeLate && isRecordLateEditable(rec);
                return `
                  <div class="px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-elevated/50 transition-colors">
                    <div class="flex items-start gap-3 min-w-0">
                      ${selectMode && canWrite ? `
                        <input type="checkbox" data-action="picfee-toggle-item" data-evg-id="${escapeHtml(rec.eventGroupId)}"
                          ${isSelected ? 'checked' : ''} ${!canMarkPaid ? 'disabled' : ''}
                          title="${!isEventBudgetPaid && !isPaid ? 'Event di All Data Event Budget masih Pending' : ''}"
                          class="mt-1 w-4 h-4 rounded border-line-strong bg-canvas accent-brand cursor-pointer disabled:opacity-30 shrink-0" />
                      ` : ''}
                      <div class="min-w-0 space-y-1">
                        <div class="flex items-center gap-2 flex-wrap">
                          <span class="text-sm font-bold text-white">${escapeHtml(rec.date ? formatDateReadable(rec.date) : '-')}</span>
                          ${renderStatusBadge(rec.displayStatus)}
                          ${rec.lateMinutes > 0 && rec.approvalStatus !== 'declined' ? `
                            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/40">
                              Telat ${rec.lateMinutes} mnt (-${escapeHtml(formatRupiah(rec.lateDeduction))})
                            </span>
                          ` : ''}
                        </div>
                        <div class="text-xs text-slate-400 flex flex-wrap items-center gap-x-3 gap-y-1">
                          <span>Event: <strong class="text-slate-200">${escapeHtml(rec.eventName || '-')}</strong></span>
                          <span>Transfer Event BPH: <strong class="${isEventBudgetPaid ? 'text-emerald-300' : 'text-orange-300'}">${isEventBudgetPaid ? 'Paid' : 'Pending'}</strong></span>
                          ${isPaid && rec.paidAt ? `<span>Dibayar: <span class="text-emerald-300">${escapeHtml(formatDateTimeReadable(rec.paidAt))}</span></span>` : ''}
                        </div>
                        ${rec.approvalStatus === 'declined' && rec.declineReason ? `
                          <div class="text-xs text-red-300 bg-red-950/40 border border-red-700/60 rounded-lg px-2.5 py-1.5 mt-1">
                            <strong>Catatan Decline:</strong> ${escapeHtml(rec.declineReason)}
                          </div>
                        ` : ''}
                      </div>
                    </div>

                    <div class="flex flex-wrap items-center justify-between sm:justify-end gap-2.5 shrink-0">
                      <div class="text-right">
                        <div class="font-mono text-sm font-extrabold ${rec.approvalStatus === 'declined' ? 'text-slate-500 line-through' : 'text-white'}">
                          ${escapeHtml(formatRupiah(rec.netFee))}
                        </div>
                        ${rec.lateMinutes > 0 && rec.approvalStatus !== 'declined' ? `
                          <div class="text-[10px] font-mono text-slate-400">
                            Gross <span class="line-through">${escapeHtml(formatRupiah(rec.grossFee))}</span> &minus; ${escapeHtml(formatRupiah(rec.lateDeduction))}
                          </div>
                        ` : ''}
                      </div>
                      ${(canEditFee || canEditLate) && !selectMode ? `
                        <button type="button" data-action="absensi-edit-fee-late" data-pic-id="${escapeHtml(picId)}" data-evg-id="${escapeHtml(rec.eventGroupId)}"
                          class="px-2.5 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-slate-200 text-xs font-bold transition-colors">
                          ${canEditFee ? 'Edit Fee / Telat' : 'Atur Telat'}
                        </button>
                      ` : ''}
                      ${canWrite && isApproved && !selectMode ? `
                        <button type="button" data-action="picfee-toggle-single-pay" data-pic-id="${escapeHtml(picId)}" data-evg-id="${escapeHtml(rec.eventGroupId)}" data-next="${isPaid ? 'unpaid' : 'paid'}"
                          ${!isPaid && !isEventBudgetPaid ? 'disabled title="Event di All Data Event Budget masih Pending"' : ''}
                          class="px-3 py-1.5 rounded-lg border text-xs font-extrabold transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
                            isPaid
                              ? 'bg-emerald-500/15 hover:bg-elevated border-emerald-500/40 text-emerald-300'
                              : (isEventBudgetPaid
                                  ? 'bg-emerald-500 hover:bg-emerald-400 border-emerald-400 text-slate-950'
                                  : 'bg-elevated border-line-strong text-slate-400')
                          }">
                          ${isPaid ? 'Paid ✓ (Batalkan)' : (isEventBudgetPaid ? 'Tandai Paid' : 'Terkunci (Event Pending)')}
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
    if ((filter === 'bph' || filter === 'koor') && !isBphOrKoorRole(item.role)) return false;
    if (filter === 'cabph' && item.role !== 'Ca-BPH') return false;
    if (filter === 'pic' && (isBphOrKoorRole(item.role) || item.role === 'Ca-BPH')) return false;
    if (!q) return true;
    return item.name.toLowerCase().includes(q) || item.major.toLowerCase().includes(q);
  });

  const totalPendingAll = allList.reduce((s, x) => s + x.pendingFee, 0);
  const totalWaitingAll = allList.reduce((s, x) => s + x.waitingFee, 0);
  const totalPaidAll = allList.reduce((s, x) => s + x.paidFee, 0);
  const totalLateMinutesAll = allList.reduce((s, x) => s + Number(x.totalLateMinutes || 0), 0);
  const totalLateDeductionAll = allList.reduce((s, x) => s + Number(x.totalLateDeduction || 0), 0);

  return `
    <!-- Summary Strip (Order: 1. Pending, 2. Waiting, 3. Paid) -->
    <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
      <div class="bg-surface border border-line rounded-2xl p-4">
        <div class="text-[11px] font-semibold uppercase tracking-wider text-orange-300">Menunggu Transfer Event (Pending)</div>
        <div class="font-mono text-2xl font-extrabold text-orange-300 mt-1 tabular-nums">${escapeHtml(formatRupiah(totalPendingAll))}</div>
        <div class="text-[11px] text-slate-400 mt-1">Menunggu transfer dari SPV (net PIC)</div>
      </div>
      <div class="bg-surface border border-line rounded-2xl p-4">
        <div class="text-[11px] font-semibold uppercase tracking-wider text-yellow-300">Total Belum Ditransfer (Waiting)</div>
        <div class="font-mono text-2xl font-extrabold text-yellow-300 mt-1 tabular-nums">${escapeHtml(formatRupiah(totalWaitingAll))}</div>
        <div class="text-[11px] text-slate-400 mt-1">Net fee yang sudah ditransfer SPV (${allList.filter((x) => x.waitingFee > 0).length} orang)</div>
      </div>
      <div class="bg-surface border border-line rounded-2xl p-4">
        <div class="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">Total Sudah Ditransfer (Paid)</div>
        <div class="font-mono text-2xl font-extrabold text-emerald-400 mt-1 tabular-nums">${escapeHtml(formatRupiah(totalPaidAll))}</div>
        <div class="text-[11px] text-slate-400 mt-1">Total net fee PIC &amp; BPH yang sudah lunas</div>
      </div>
    </div>

    ${renderLateDeductionBanner(
      totalLateDeductionAll,
      totalLateMinutesAll,
      'Seluruh fee di tab ini sudah dipotong keterlambatan (-Rp 1.000/menit); selisihnya dapat dialokasikan ke kas.'
    )}

    <!-- Search & Filter -->
    ${(() => {
      const feeFilters = [
        { key: 'all', label: `Semua (${allList.length})` },
        { key: 'waiting', label: `Waiting (${allList.filter((x) => x.waitingFee > 0).length})` },
        { key: 'bph', label: `BPH (${allList.filter((x) => isBphOrKoorRole(x.role)).length})` },
        { key: 'cabph', label: `Ca-BPH (${allList.filter((x) => x.role === 'Ca-BPH').length})` },
        { key: 'pic', label: `Member (${allList.filter((x) => !isBphOrKoorRole(x.role) && x.role !== 'Ca-BPH').length})` }
      ];
      const feeFilterBtnsHtml = feeFilters.map((f) => `
        <button type="button" data-action="picfee-filter" data-filter="${f.key}"
          class="px-3 py-2 rounded-lg border text-xs font-bold transition-colors ${
            filter === f.key || (filter === 'koor' && f.key === 'bph')
              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
              : 'bg-surface border-line text-slate-400 hover:text-white'
          }">
          ${escapeHtml(f.label)}
        </button>
      `).join('');
      return `
    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <input id="picfee-search-input" type="text" value="${escapeHtml(state.picFeeSearch || '')}"
        placeholder="Cari nama PIC / BPH atau jurusan..."
        class="w-full sm:max-w-sm px-3.5 py-2.5 rounded-xl bg-surface border border-line focus:border-emerald-400 focus:outline-none text-sm text-white placeholder-slate-500" />
      <details class="sm:hidden bg-surface border border-line rounded-xl p-2.5">
        <summary class="list-none cursor-pointer flex items-center justify-between text-xs font-bold text-slate-200 px-1">
          <span>Filter${filter !== 'all' ? ' (1)' : ''}</span>
          <span class="text-slate-400 text-[11px]">&#9662;</span>
        </summary>
        <div class="flex items-center gap-1.5 flex-wrap pt-2.5 mt-2 border-t border-line/60">
          ${feeFilterBtnsHtml}
        </div>
      </details>
      <div class="hidden sm:flex items-center gap-1.5 flex-wrap">
        ${feeFilterBtnsHtml}
      </div>
    </div>
      `;
    })()}

    <!-- PIC & BPH Fee List -->
    <div class="bg-surface border border-line rounded-2xl overflow-hidden">
      ${filtered.length === 0 ? `
        <div class="p-10 text-center space-y-3">
          <div class="text-sm text-slate-400">Tidak ada PIC/BPH yang sesuai filter.</div>
          <button type="button" data-action="picfee-filter" data-filter="all"
            class="px-3.5 py-2 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-xs font-bold text-slate-200 transition-colors">
            Tampilkan Semua
          </button>
        </div>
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
                  ${item.pendingCount > 0 ? `<span class="text-orange-300">${item.pendingCount} Pending</span>` : ''}
                  ${item.waitingCount > 0 ? `<span class="text-yellow-300 font-semibold">${item.waitingCount} Waiting</span>` : ''}
                  ${item.paidCount > 0 ? `<span class="text-emerald-300">${item.paidCount} Paid</span>` : ''}
                  ${item.totalLateDeduction > 0 ? `<span class="text-amber-300 font-semibold">Potongan Telat -${escapeHtml(formatRupiah(item.totalLateDeduction))}</span>` : ''}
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

// ==================== 9. SELF-PORTAL POV: ABSENSI & FEE SAYA (MEMBER / CA-BPH / BPH) ====================
function renderMemberAttendanceSection(container, pic, subTabsHtml) {
  const hasOwnMemberAtt = state.memberAttendance && Object.keys(state.memberAttendance).length > 0;
  const rawAtt = hasOwnMemberAtt
    ? state.memberAttendance
    : (state.linkedPicId ? (state.allPicAttendance?.[state.linkedPicId] || {}) : {});
  const records = Object.entries(rawAtt)
    .filter(([, rec]) => rec && typeof rec === 'object')
    .map(([id, rec]) => {
      const liveTransfer = state.eventGroups?.[id]?.transferStatus || null;
      const displayStatus = resolveAttendanceDisplayStatus(rec, liveTransfer);
      const breakdown = computeRecordFeeBreakdown(rec);
      return {
        id,
        eventName: String(rec.eventName || 'Event Camvis').trim(),
        date: String(rec.date || '').trim(),
        jobdesk: String(rec.jobdesk || '').trim(),
        fee: breakdown.netFee,
        grossFee: breakdown.grossFee,
        lateMinutes: breakdown.lateMinutes,
        lateDeduction: breakdown.lateDeduction,
        netFee: breakdown.netFee,
        declineReason: String(rec.declineReason || '').trim(),
        paidAt: rec.paidAt ? Number(rec.paidAt) : null,
        checkedInAt: rec.checkedInAt ? Number(rec.checkedInAt) : null,
        displayStatus
      };
    })
    .sort((a, b) => {
      const ra = getStatusPriorityRank(a.displayStatus.key);
      const rb = getStatusPriorityRank(b.displayStatus.key);
      if (ra !== rb) return ra - rb;
      return (b.date || '').localeCompare(a.date || '');
    });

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

  // Fee ONLY appears & counts once Approved (pending / waiting / paid), net after lateness
  const approvedRecords = records.filter((r) => r.displayStatus.showFee);
  const totalApprovedFee = approvedRecords.reduce((s, r) => s + r.netFee, 0);
  const approvedLateMinutes = approvedRecords.reduce((s, r) => s + Number(r.lateMinutes || 0), 0);
  const approvedLateDeduction = approvedRecords.reduce((s, r) => s + Number(r.lateDeduction || 0), 0);
  const paidFee = approvedRecords.filter((r) => r.displayStatus.key === 'paid').reduce((s, r) => s + r.netFee, 0);
  const waitingFee = approvedRecords.filter((r) => r.displayStatus.key === 'waiting').reduce((s, r) => s + r.netFee, 0);
  const pendingFee = approvedRecords.filter((r) => r.displayStatus.key === 'pending').reduce((s, r) => s + r.netFee, 0);
  const waitingCombinedFee = waitingFee + pendingFee;

  const paidCount = records.filter((r) => r.displayStatus.key === 'paid').length;
  const waitingCombinedCount = records.filter((r) => WAITING_BUCKET_KEYS.has(r.displayStatus.key)).length;
  const rejectedCount = records.filter((r) => r.displayStatus.key === 'rejected').length;

  const hideNominal = isMemberUser() || isCaBphUser();
  const filterChips = [
    { key: 'all', label: `Semua (${records.length})` },
    { key: 'paid', label: `${hideNominal ? 'Selesai' : 'Paid'} (${paidCount})` },
    { key: 'waiting', label: `Waiting (${waitingCombinedCount})` },
    { key: 'rejected', label: `Rejected (${rejectedCount})` }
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
          ${hideNominal
            ? 'Data incharge dan status persetujuan Anda akan tampil otomatis di sini saat Anda di-assign pada sebuah event.'
            : 'Data incharge dan rincian fee Anda akan tampil otomatis di sini saat Anda di-assign pada sebuah event.'}
        </p>
      </div>
    `
    : `
      <div class="divide-y divide-line/70">
        ${filtered.map((rec) => {
          const st = hideNominal && rec.displayStatus.key === 'paid'
            ? { ...rec.displayStatus, label: 'Approved' }
            : rec.displayStatus;
          const dateDisplay = rec.date ? formatDateReadable(rec.date) : 'Tanggal belum diisi';
          return `
            <div class="px-5 py-4 space-y-2 hover:bg-elevated/50 transition-colors">
              <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div class="min-w-0 space-y-1">
                  <div class="flex items-center gap-2 flex-wrap">
                    <span class="text-sm sm:text-base font-bold text-white">${escapeHtml(dateDisplay)}</span>
                    ${renderStatusBadge(st)}
                    ${st.showFee && rec.lateMinutes > 0 ? `
                      <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/40">
                        Telat ${rec.lateMinutes} mnt${hideNominal ? '' : ` (-${escapeHtml(formatRupiah(rec.lateDeduction))})`}
                      </span>
                    ` : ''}
                  </div>
                  <div class="text-xs text-slate-400 flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span>Event: <strong class="text-slate-300">${escapeHtml(rec.eventName)}</strong></span>
                    ${rec.checkedInAt ? `<span>Check-in: <span class="font-mono text-slate-300">${escapeHtml(formatHHMM(new Date(rec.checkedInAt)))}</span></span>` : ''}
                    ${!hideNominal && st.key === 'paid' && rec.paidAt ? `<span>Ditransfer: <span class="text-emerald-300">${escapeHtml(formatDateTimeReadable(rec.paidAt))}</span></span>` : ''}
                  </div>
                </div>
                ${hideNominal ? '' : `
                  <div class="shrink-0 text-left sm:text-right">
                    ${st.showFee
                      ? `<div class="font-mono text-base font-extrabold text-white tabular-nums">${escapeHtml(formatRupiah(rec.netFee))}</div>${
                          rec.lateMinutes > 0
                            ? `<div class="text-[11px] font-mono text-slate-400">Gross <span class="line-through">${escapeHtml(formatRupiah(rec.grossFee))}</span> &minus; ${escapeHtml(formatRupiah(rec.lateDeduction))}</div>`
                            : ''
                        }`
                      : `<div class="text-xs font-semibold text-slate-500 italic">${st.key === 'rejected' ? 'Fee tidak berlaku' : 'Fee menunggu approval'}</div>`}
                  </div>
                `}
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

  const summaryGridHtml = hideNominal
    ? `
      <div class="grid grid-cols-1 md:grid-cols-2 gap-3 sm:gap-4">
        <div class="bg-surface border border-line rounded-2xl p-5">
          <div class="text-xs font-semibold uppercase tracking-wider text-slate-400">Total Incharge Disetujui</div>
          <div class="font-mono text-2xl sm:text-3xl font-extrabold text-white mt-1.5 tabular-nums">${approvedRecords.length} <span class="text-sm font-semibold text-slate-400">event</span></div>
        </div>
        <div class="bg-surface border border-line rounded-2xl p-5">
          <div class="text-xs font-semibold uppercase tracking-wider text-slate-400">Ringkasan Status Incharge</div>
          <div class="mt-1.5 space-y-1 text-xs">
            <div class="flex items-center justify-between">
              <span class="text-emerald-300 font-semibold">Selesai</span>
              <span class="font-mono font-bold text-emerald-300">${paidCount} event</span>
            </div>
            <div class="flex items-center justify-between">
              <span class="text-yellow-300 font-semibold">Waiting</span>
              <span class="font-mono font-bold text-yellow-300">${waitingCombinedCount} event</span>
            </div>
            <div class="flex items-center justify-between">
              <span class="text-red-300 font-semibold">Rejected</span>
              <span class="font-mono font-bold text-red-300">${rejectedCount} event</span>
            </div>
          </div>
        </div>
      </div>
    `
    : `
      <div class="grid grid-cols-1 md:grid-cols-3 gap-3 sm:gap-4">
        <div class="bg-surface border border-line rounded-2xl p-5">
          <div class="text-xs font-semibold uppercase tracking-wider text-slate-400">Total Incharge Disetujui</div>
          <div class="font-mono text-2xl sm:text-3xl font-extrabold text-white mt-1.5 tabular-nums">${approvedRecords.length} <span class="text-sm font-semibold text-slate-400">event</span></div>
        </div>
        <div class="bg-surface border border-line rounded-2xl p-5">
          <div class="text-xs font-semibold uppercase tracking-wider text-slate-400">Rincian Status Fee</div>
          <div class="mt-1.5 space-y-1 text-xs">
            <div class="flex items-center justify-between">
              <span class="text-emerald-300 font-semibold">Paid (${paidCount})</span>
              <span class="font-mono font-bold text-emerald-300">${escapeHtml(formatRupiah(paidFee))}</span>
            </div>
            <div class="flex items-center justify-between">
              <span class="text-yellow-300 font-semibold">Waiting (${waitingCombinedCount})</span>
              <span class="font-mono font-bold text-yellow-300">${escapeHtml(formatRupiah(waitingCombinedFee))}</span>
            </div>
            <div class="flex items-center justify-between">
              <span class="text-red-300 font-semibold">Rejected (${rejectedCount})</span>
              <span class="font-mono font-bold text-red-300">${rejectedCount} event</span>
            </div>
          </div>
        </div>
        <div class="bg-surface border border-line rounded-2xl p-5">
          <div class="text-xs font-semibold uppercase tracking-wider text-slate-400">Total Fee Disetujui (Net)</div>
          <div class="font-mono text-2xl sm:text-3xl font-extrabold text-brand-soft mt-1.5 tabular-nums">${escapeHtml(formatRupiah(totalApprovedFee))}</div>
          ${approvedLateDeduction > 0 ? `
            <div class="text-[11px] text-amber-300 mt-1">
              Termasuk potongan telat -${escapeHtml(formatRupiah(approvedLateDeduction))} (${approvedLateMinutes} menit)
            </div>
          ` : ''}
        </div>
      </div>
    `;

  const activeSubTab = extraAttState.memberSubTab === 'diluar' ? 'diluar' : 'incharge';
  const subPageBarHtml = `
    <div class="flex items-center gap-2 flex-wrap">
      <button type="button" data-action="member-att-subpage" data-subtab="incharge"
        class="px-4 py-2 rounded-xl border text-xs sm:text-sm font-extrabold transition-colors ${
          activeSubTab === 'incharge'
            ? 'bg-emerald-500/15 border-emerald-500/45 text-emerald-300'
            : 'bg-surface border-line text-slate-300 hover:text-white'
        }">
        Incharge (Event)
      </button>
      <button type="button" data-action="member-att-subpage" data-subtab="diluar"
        class="px-4 py-2 rounded-xl border text-xs sm:text-sm font-extrabold transition-colors ${
          activeSubTab === 'diluar'
            ? 'bg-sky-500/15 border-sky-500/45 text-sky-300'
            : 'bg-surface border-line text-slate-300 hover:text-white'
        }">
        Diluar Incharge (Edufair &amp; Lainnya)
      </button>
    </div>
  `;

  if (activeSubTab === 'diluar') {
    const selfPicId = pic?.id || state.linkedPicId || '';
    ensureExtraAttendanceSubscribed({ all: false });
    const myExtraList = getNormalizedExtraAttendanceList({ picIdOnly: selfPicId });
    container.innerHTML = `
      ${subTabsHtml}
      ${subPageBarHtml}

      <!-- Tombol & Form Absensi Lainnya di bagian atas -->
      <div class="bg-surface border border-line rounded-2xl p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-sm sm:text-base font-extrabold text-white">Absensi Lainnya</h2>
          <p class="text-xs text-slate-400 mt-0.5">Catat pekerjaan di luar event Incharge &amp; di luar Edufair (tanpa wajib assignment Edufair).</p>
        </div>
        <button type="button" data-action="extra-att-toggle-form"
          class="px-3.5 py-2 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
          ${extraAttState.formOpen ? 'Tutup Form' : '+ Absensi Lainnya'}
        </button>
      </div>

      ${extraAttState.formOpen ? renderExtraAttendanceFormHtml() : ''}

      <!-- Absensi Edufair Saya (Belum Absen diprioritaskan di atas) -->
      ${renderMemberEdufairAttendanceHtml(pic)}

      <!-- Riwayat Absensi Lainnya -->
      <div class="bg-surface border border-line rounded-2xl overflow-hidden">
        <div class="px-5 py-3.5 border-b border-line flex items-center justify-between gap-2">
          <h3 class="text-sm font-extrabold text-white">Riwayat Absensi Lainnya (${myExtraList.length})</h3>
          <span class="text-[11px] text-slate-400">Menunggu Approval di atas</span>
        </div>
        ${myExtraList.length === 0
          ? '<div class="p-8 text-center text-sm text-slate-400">Belum ada catatan Absensi Lainnya.</div>'
          : `<div class="divide-y divide-line/70">
              ${myExtraList.map((r) => {
                const badge = r.approvalStatus === 'approved'
                  ? '<span class="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold">Approved</span>'
                  : (r.approvalStatus === 'declined'
                      ? '<span class="px-2 py-0.5 rounded-full bg-red-500/15 border border-red-500/40 text-red-300 text-[10px] font-bold">Declined</span>'
                      : '<span class="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/45 text-amber-300 text-[10px] font-bold">Waiting Approval</span>');
                return `
                  <div class="px-5 py-3.5 space-y-1">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="text-sm font-bold text-white">${escapeHtml(r.date ? formatDateReadable(r.date) : '-')}</span>
                      ${badge}
                      <span class="text-xs font-mono text-slate-400">${escapeHtml(r.startTime)}&ndash;${escapeHtml(r.endTime)}</span>
                    </div>
                    <div class="text-xs text-slate-300">Pekerjaan: <strong class="text-white">${escapeHtml(r.jobDesc)}</strong></div>
                  </div>
                `;
              }).join('')}
            </div>`}
      </div>
    `;
    bindExtraAttendanceJobInput();
    return;
  }

  container.innerHTML = `
    ${subTabsHtml}
    ${subPageBarHtml}

    <!-- Summary Counters -->
    ${summaryGridHtml}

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

    <!-- Attendance List -->
    <div class="bg-surface border border-line rounded-2xl overflow-hidden">
      <div class="px-5 py-4 border-b border-line flex items-center justify-between gap-2">
        <div>
          <h2 class="text-base font-extrabold text-white">${hideNominal ? 'Daftar Incharge Saya' : 'Daftar Incharge &amp; Rincian Fee Saya'}</h2>
          <p class="text-xs text-slate-400 mt-0.5">Menampilkan data incharge pribadi milik ${escapeHtml(pic.name)}.</p>
        </div>
        <span class="font-mono text-xs px-2.5 py-1 rounded-lg bg-elevated border border-line text-slate-300">${filtered.length} catatan</span>
      </div>
      ${rowsHtml}
    </div>
  `;
}

// ==================== 9B. UANG KAS PIC (PER-GEN LEDGER, APPROVAL, LATE FEE, BS EDUFAIR) ====================
const kasState = {
  activeGen: 'Gen 14',
  selectedGen: '',
  ledgers: {},
  selfTarget: 0,
  selfMember: null,
  selfRequests: {},
  selfGen: '',
  payFormOpen: false,
  payAmountInput: '',
  payDateInput: '',
  payNoteInput: '',
  selectedPicId: '',
  editingBsReturnId: '',
  editingTarget: false,
  bsOpen: false,
  manualLogOpen: false,
  unsubs: [],
  subscribedKey: ''
};

function unsubscribeUangKasData() {
  kasState.unsubs.forEach((fn) => {
    if (typeof fn === 'function') {
      try { fn(); } catch (_) {}
    }
  });
  kasState.unsubs = [];
  kasState.subscribedKey = '';
  kasState.ledgers = {};
  kasState.selfTarget = 0;
  kasState.selfMember = null;
  kasState.selfRequests = {};
  kasState.selfGen = '';
  kasState.selectedGen = '';
  kasState.selectedPicId = '';
  kasState.editingBsReturnId = '';
  kasState.payFormOpen = false;
  kasState.payAmountInput = '';
  kasState.payDateInput = '';
  kasState.payNoteInput = '';
  kasState.manualLogOpen = false;
  kasState.bsOpen = false;
}

function resolveSelfKasGen() {
  const allowed = getAllowedUangKasGens([], kasState.activeGen || 'Gen 14');
  return allowed[0] || kasState.activeGen || 'Gen 14';
}

function ensureUangKasSubscribed() {
  if (!state.user || state.accountStatus === 'deactive') return;
  const selfGens = getSelfAccountGens();
  const mode = (isMasterUser() || (state.isAdmin && !isCaBphUser() && hasPermission('uangKasRead')))
    ? 'admin'
    : (isExBphUser() ? 'exbph' : (canSubmitOwnUangKasPayment() ? 'member' : 'none'));
  if (mode === 'none') return;

  const targetSelfGen = mode === 'member' ? resolveSelfKasGen() : '';
  const subKey = `${state.user.uid}|${mode}|${state.linkedPicId || ''}|${selfGens.join(',')}|${targetSelfGen}`;
  if (kasState.subscribedKey === subKey) return;

  unsubscribeUangKasData();
  kasState.subscribedKey = subKey;

  const track = (unsub) => {
    if (typeof unsub === 'function') kasState.unsubs.push(unsub);
  };

  track(onValue(ref(db, 'uangKas/config'), (snap) => {
    const val = snap.val();
    const nextActive = normalizeGenTag(val?.activeGen) || 'Gen 14';
    if (nextActive !== kasState.activeGen) {
      kasState.activeGen = nextActive;
      if (mode === 'member') {
        kasState.subscribedKey = '';
        ensureUangKasSubscribed();
      }
    }
    scheduleRender();
  }, () => {}));

  if (mode === 'admin') {
    track(onValue(ref(db, 'uangKas/ledgers'), (snap) => {
      kasState.ledgers = snap.val() || {};
      scheduleRender();
    }, () => {}));
  } else if (mode === 'exbph') {
    selfGens.forEach((gen) => {
      track(onValue(ref(db, `uangKas/ledgers/${gen}`), (snap) => {
        kasState.ledgers[gen] = snap.val() || {};
        scheduleRender();
      }, () => {}));
    });
  } else if (mode === 'member' && state.linkedPicId) {
    const picId = state.linkedPicId;
    kasState.selfGen = targetSelfGen;
    track(onValue(ref(db, `uangKas/ledgers/${targetSelfGen}/targetAmount`), (snap) => {
      kasState.selfTarget = sanitizeFeeAmount(snap.val() ?? 0);
      scheduleRender();
    }, () => {}));
    track(onValue(ref(db, `uangKas/ledgers/${targetSelfGen}/members/${picId}`), (snap) => {
      kasState.selfMember = snap.val() || null;
      scheduleRender();
    }, () => {}));
    track(onValue(ref(db, `uangKas/ledgers/${targetSelfGen}/requests/${picId}`), (snap) => {
      kasState.selfRequests = snap.val() || {};
      scheduleRender();
    }, () => {}));
  }
}

function computeKasLedgerSummary(ledger = {}, gen = 'Gen 14', picsMap = state.pics) {
  const safeLedger = ledger && typeof ledger === 'object' ? ledger : {};
  const targetAmount = sanitizeFeeAmount(safeLedger.targetAmount ?? 0);
  const membersMap = safeLedger.members && typeof safeLedger.members === 'object' ? safeLedger.members : {};

  const auditLogs = Object.entries(safeLedger.auditLogs || {})
    .filter(([, l]) => l && typeof l === 'object')
    .map(([id, l]) => ({
      id,
      type: l.type === 'out' ? 'out' : 'in',
      source: String(l.source || 'manual_in'),
      amount: sanitizeFeeAmount(l.amount ?? 0),
      picId: String(l.picId || ''),
      picName: String(l.picName || ''),
      note: String(l.note || ''),
      refId: String(l.refId || ''),
      createdAt: Number(l.createdAt || 0),
      createdBy: String(l.createdBy || '')
    }))
    .sort((a, b) => b.createdAt - a.createdAt);

  const totalIn = auditLogs.filter((l) => l.type === 'in').reduce((s, l) => s + l.amount, 0);
  const totalOut = auditLogs.filter((l) => l.type === 'out').reduce((s, l) => s + l.amount, 0);
  const balance = totalIn - totalOut;

  const pendingRequests = [];
  Object.entries(safeLedger.requests || {}).forEach(([picId, reqMap]) => {
    if (!reqMap || typeof reqMap !== 'object') return;
    Object.entries(reqMap).forEach(([reqId, req]) => {
      if (!req || typeof req !== 'object' || req.status !== 'waiting_approval') return;
      pendingRequests.push({
        reqId,
        picId,
        picName: String(req.picName || picsMap?.[picId]?.name || picId),
        amount: sanitizeFeeAmount(req.amount ?? 0),
        paymentDate: /^\d{4}-\d{2}-\d{2}$/.test(String(req.paymentDate || '')) ? String(req.paymentDate) : '',
        note: String(req.note || ''),
        submittedAt: Number(req.submittedAt || 0)
      });
    });
  });
  pendingRequests.sort((a, b) => a.submittedAt - b.submittedAt);

  const genPics = Object.entries(picsMap || {})
    .filter(([, p]) => p && typeof p === 'object' && p.active !== false)
    .map(([picId, p]) => {
      const gens = normalizeGensList(p.gens || (p.linkedUid ? state.managedAccounts?.[p.linkedUid]?.gens : null));
      return { picId, name: String(p.name || picId).trim(), gens };
    })
    .filter((p) => p.gens.includes(gen))
    .map((p) => {
      const paidAmount = sanitizeFeeAmount(membersMap?.[p.picId]?.paidAmount ?? 0);
      const remaining = Math.max(0, targetAmount - paidAmount);
      return { ...p, paidAmount, remaining, isPaidOff: targetAmount > 0 && remaining === 0 };
    })
    .sort((a, b) => b.remaining - a.remaining || a.name.localeCompare(b.name, 'id'));

  const unpaidPics = genPics.filter((p) => p.remaining > 0);
  const paidPicsCount = genPics.filter((p) => p.isPaidOff).length;

  const bsEntries = Object.entries(safeLedger.bsEdufair || {})
    .filter(([, b]) => b && typeof b === 'object')
    .map(([id, b]) => ({
      id,
      title: String(b.title || 'BS Edufair'),
      tfAmount: sanitizeFeeAmount(b.tfAmount ?? 0),
      returnAmount: sanitizeFeeAmount(b.returnAmount ?? 0),
      status: b.status === 'clear' ? 'clear' : (b.status === 'in_use' ? 'in_use' : 'pending'),
      note: String(b.note || ''),
      updatedAt: Number(b.updatedAt || 0),
      updatedBy: String(b.updatedBy || '')
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt);

  return {
    targetAmount,
    balance,
    totalIn,
    totalOut,
    auditLogs,
    pendingRequests,
    genPics,
    unpaidPics,
    paidPicsCount,
    bsEntries
  };
}

function collectPendingLateFeeItems(auditLogs = []) {
  const existingRefIds = new Set(auditLogs.map((l) => l.refId).filter(Boolean));
  const items = [];
  Object.entries(state.allPicAttendance || {}).forEach(([picId, recMap]) => {
    if (!recMap || typeof recMap !== 'object') return;
    Object.entries(recMap).forEach(([evgId, rec]) => {
      if (!rec || typeof rec !== 'object' || rec.approvalStatus === 'declined') return;
      const { lateMinutes, lateDeduction } = computeRecordFeeBreakdown(rec);
      if (lateDeduction <= 0) return;
      const refId = `${picId}__${evgId}`;
      if (rec.lateAddedToKas === true || existingRefIds.has(refId)) return;
      items.push({
        picId,
        evgId,
        refId,
        picName: String(rec.picName || state.pics?.[picId]?.name || picId),
        eventName: String(rec.eventName || 'Event Camvis'),
        date: String(rec.date || ''),
        lateMinutes,
        lateDeduction
      });
    });
  });
  return items.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

function renderUangKasLedgerHtml({ readOnly = false } = {}) {
  const activeGen = kasState.activeGen || 'Gen 14';
  const allKnownGens = normalizeGensList([
    ...getAvailableGenOptions({ pics: state.pics, accounts: state.managedAccounts }),
    ...Object.keys(kasState.ledgers || {}),
    activeGen
  ]);
  const allowedGens = getAllowedUangKasGens(allKnownGens, activeGen);
  if (allowedGens.length === 0) {
    return `<div class="bg-surface border border-line rounded-2xl p-8 text-center text-sm text-slate-400">Belum ada tag Generasi pada akun Anda untuk membuka buku Uang Kas.</div>`;
  }

  let selectedGen = kasState.selectedGen;
  if (!selectedGen || !allowedGens.includes(selectedGen)) {
    selectedGen = allowedGens.includes(activeGen) ? activeGen : allowedGens[allowedGens.length - 1];
    kasState.selectedGen = selectedGen;
  }

  const isExBph = isExBphUser();
  const isHistoricalForBph = isBphUser() && selectedGen !== activeGen;
  const canEditThisGen = !readOnly && !isExBph && canManageUangKas() && !isHistoricalForBph;
  const canSwitchActiveGen = !readOnly && !isExBph && canManageUangKas();
  const ledger = kasState.ledgers?.[selectedGen] || {};
  const summary = computeKasLedgerSummary(ledger, selectedGen, state.pics);
  const pendingLateItems = canEditThisGen ? collectPendingLateFeeItems(summary.auditLogs) : [];

  const sourceLabel = (src) => {
    if (src === 'pic_payment') return 'Bayar PIC';
    if (src === 'payment_deleted') return 'Hapus Payment';
    if (src === 'late_fee') return 'Telat Hadir';
    if (src === 'manual_out') return 'Pengeluaran';
    return 'Pemasukan';
  };

  if (kasState.selectedPicId) {
    const pid = kasState.selectedPicId;
    const picEntry = summary.genPics.find((p) => p.picId === pid) || {
      picId: pid,
      name: String(ledger.members?.[pid]?.picName || state.pics?.[pid]?.name || pid),
      paidAmount: sanitizeFeeAmount(ledger.members?.[pid]?.paidAmount ?? 0),
      remaining: Math.max(0, summary.targetAmount - sanitizeFeeAmount(ledger.members?.[pid]?.paidAmount ?? 0))
    };
    const picRequests = Object.entries(ledger.requests?.[pid] || {})
      .filter(([, r]) => r && typeof r === 'object')
      .map(([reqId, r]) => ({
        reqId,
        amount: sanitizeFeeAmount(r.amount ?? 0),
        paymentDate: /^\d{4}-\d{2}-\d{2}$/.test(String(r.paymentDate || '')) ? String(r.paymentDate) : '',
        note: String(r.note || ''),
        status: String(r.status || 'waiting_approval'),
        submittedAt: Number(r.submittedAt || 0),
        reviewedAt: Number(r.reviewedAt || 0),
        reviewedBy: String(r.reviewedBy || '')
      }))
      .sort((a, b) => (b.reviewedAt || b.submittedAt) - (a.reviewedAt || a.submittedAt));

    const statusBadge = (st) => {
      if (st === 'approved') return '<span class="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold">Approved</span>';
      if (st === 'rejected') return '<span class="px-2 py-0.5 rounded bg-red-500/15 border border-red-500/40 text-red-300 text-[10px] font-bold">Ditolak</span>';
      return '<span class="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-400/40 text-amber-300 text-[10px] font-bold">Waiting Approval</span>';
    };

    return `
      <div class="space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <button type="button" data-action="kas-close-pic-detail"
            class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-surface hover:bg-elevated border border-line text-xs font-bold text-slate-200 transition-colors">
            ← Kembali ke Buku Kas (${escapeHtml(selectedGen)})
          </button>
        </div>

        <div class="bg-surface border border-line rounded-2xl p-4 sm:p-5 space-y-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 class="text-lg font-extrabold text-white">${escapeHtml(picEntry.name)}</h2>
              <p class="text-xs text-slate-400">Detail Uang Kas • ${escapeHtml(selectedGen)}</p>
            </div>
            ${picEntry.remaining === 0 && summary.targetAmount > 0
              ? '<span class="px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-xs font-bold">Lunas</span>'
              : `<span class="px-2.5 py-1 rounded-full bg-amber-500/15 border border-amber-400/40 text-amber-300 text-xs font-bold font-mono">Sisa ${escapeHtml(formatRupiah(picEntry.remaining))}</span>`}
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div class="rounded-xl bg-canvas border border-line p-3.5">
              <div class="text-[11px] font-semibold uppercase text-slate-400">Target Uang Kas</div>
              <div class="font-mono text-lg font-extrabold text-white mt-0.5">${escapeHtml(formatRupiah(summary.targetAmount))}</div>
            </div>
            <div class="rounded-xl bg-canvas border border-line p-3.5">
              <div class="text-[11px] font-semibold uppercase text-slate-400">Sudah Dibayar</div>
              <div class="font-mono text-lg font-extrabold text-emerald-300 mt-0.5">${escapeHtml(formatRupiah(picEntry.paidAmount))}</div>
            </div>
            <div class="rounded-xl bg-canvas border border-line p-3.5">
              <div class="text-[11px] font-semibold uppercase text-slate-400">Belum Dibayar</div>
              <div class="font-mono text-lg font-extrabold ${picEntry.remaining > 0 ? 'text-amber-300' : 'text-emerald-300'} mt-0.5">${escapeHtml(formatRupiah(picEntry.remaining))}</div>
            </div>
          </div>
        </div>

        <div class="bg-surface border border-line rounded-2xl overflow-hidden">
          <div class="px-4 py-3 border-b border-line flex items-center justify-between gap-2">
            <h3 class="text-sm font-extrabold text-white">History Pembayaran Uang Kas (${picRequests.length})</h3>
          </div>
          <div class="divide-y divide-line/70">
            ${picRequests.length === 0
              ? '<div class="p-6 text-center text-xs text-slate-400">Belum ada history pembayaran uang kas untuk PIC ini.</div>'
              : picRequests.map((r) => `
                <div class="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs">
                  <div class="min-w-0 space-y-0.5">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="font-mono text-sm font-extrabold text-white">${escapeHtml(formatRupiah(r.amount))}</span>
                      ${statusBadge(r.status)}
                    </div>
                    <div class="text-[11px] text-slate-300">
                      Tanggal Payment: <strong class="font-mono text-sky-300">${r.paymentDate ? escapeHtml(formatDateReadable(r.paymentDate)) : '-'}</strong>
                      ${r.note ? ` • ${escapeHtml(r.note)}` : ''}
                    </div>
                    <div class="text-[10px] text-slate-500">
                      Diajukan: ${r.submittedAt ? escapeHtml(formatDateTimeReadable(r.submittedAt)) : '-'}${r.reviewedAt ? ` • Diproses: ${escapeHtml(formatDateTimeReadable(r.reviewedAt))}${r.reviewedBy ? ` oleh ${escapeHtml(r.reviewedBy)}` : ''}` : ''}
                    </div>
                  </div>
                  ${canEditThisGen && r.status === 'approved' ? `
                    <button type="button" data-action="kas-delete-payment" data-gen="${escapeHtml(selectedGen)}" data-pic-id="${escapeHtml(pid)}" data-req-id="${escapeHtml(r.reqId)}"
                      class="self-start sm:self-auto px-3 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 border border-red-500/40 text-red-300 text-xs font-bold shrink-0">
                      Hapus Payment
                    </button>
                  ` : ''}
                </div>
              `).join('')}
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="space-y-5">
      <!-- Period Selector & Active Gen Control -->
      <div class="bg-surface border border-line rounded-2xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-xs font-bold uppercase tracking-wider text-slate-400">Buku Kas:</span>
          ${allowedGens.map((g) => `
            <button type="button" data-action="kas-select-gen" data-gen="${escapeHtml(g)}"
              class="px-3 py-1.5 rounded-lg border text-xs font-bold transition-colors ${
                g === selectedGen
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : 'bg-canvas border-line text-slate-300 hover:text-white'
              }">
              ${escapeHtml(g)}${g === activeGen ? ' (Aktif)' : ''}
            </button>
          `).join('')}
          ${isExBph ? '<span class="px-2 py-0.5 rounded bg-purple-500/15 border border-purple-500/40 text-purple-300 text-[11px] font-bold">Ex-BPH Read-Only</span>' : ''}
          ${isHistoricalForBph ? '<span class="px-2 py-0.5 rounded bg-sky-500/15 border border-sky-500/40 text-sky-300 text-[11px] font-bold">Arsip Gen Sebelumnya</span>' : ''}
        </div>

        ${canSwitchActiveGen ? `
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <span class="text-slate-400">Gen Aktif:</span>
            <input id="kas-active-gen-input" type="text" value="${escapeHtml(activeGen)}" placeholder="Gen 14"
              class="w-24 px-2.5 py-1.5 rounded-lg bg-canvas border border-line-strong text-xs font-bold text-white focus:border-brand focus:outline-none" />
            <button type="button" data-action="kas-set-active-gen"
              class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-brand-soft transition-colors">
              Set Gen Aktif
            </button>
          </div>
        ` : ''}
      </div>

      <!-- Summary Counters -->
      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="bg-surface border border-line rounded-2xl p-4">
          <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Saldo Kas (${escapeHtml(selectedGen)})</div>
          <div class="font-mono text-2xl font-extrabold text-emerald-300 mt-1 tabular-nums">${escapeHtml(formatRupiah(summary.balance))}</div>
          <div class="text-[11px] text-slate-400 mt-1">Masuk ${escapeHtml(formatRupiah(summary.totalIn))} • Keluar ${escapeHtml(formatRupiah(summary.totalOut))}</div>
        </div>
        <div class="bg-surface border border-line rounded-2xl p-4">
          <div class="flex items-center justify-between gap-2">
            <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Target Uang Kas / PIC</div>
            ${canEditThisGen && !kasState.editingTarget ? `
              <button type="button" data-action="kas-toggle-target-edit"
                class="px-2 py-0.5 rounded-md bg-elevated hover:bg-slate-700 border border-line text-[11px] font-bold text-slate-200 transition-colors">
                Ubah
              </button>
            ` : ''}
          </div>
          <div class="font-mono text-xl font-extrabold text-white mt-1 tabular-nums">${escapeHtml(formatRupiah(summary.targetAmount))}</div>
          ${canEditThisGen && kasState.editingTarget ? `
            <div class="flex items-center gap-1.5 mt-2">
              <input id="kas-target-input" type="number" min="0" step="1000" value="${summary.targetAmount}"
                class="flex-1 min-w-0 px-2 py-1 rounded-lg bg-canvas border border-line text-xs font-mono text-white focus:border-brand focus:outline-none" />
              <button type="button" data-action="kas-save-target" data-gen="${escapeHtml(selectedGen)}"
                class="shrink-0 px-2.5 py-1 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/40 text-brand-soft text-[11px] font-bold">
                Simpan
              </button>
              <button type="button" data-action="kas-toggle-target-edit"
                class="shrink-0 px-2 py-1 rounded-lg bg-elevated border border-line text-[11px] font-bold text-slate-300">
                Batal
              </button>
            </div>
          ` : ''}
        </div>
        <div class="bg-surface border border-line rounded-2xl p-4">
          <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Belum Lunas</div>
          <div class="font-mono text-2xl font-extrabold ${summary.unpaidPics.length > 0 ? 'text-amber-300' : 'text-emerald-300'} mt-1 tabular-nums">${summary.unpaidPics.length} <span class="text-xs font-semibold text-slate-400">/ ${summary.genPics.length} PIC</span></div>
          <div class="text-[11px] text-slate-400 mt-1">Lunas: ${summary.paidPicsCount} PIC</div>
        </div>
        <div class="bg-surface border border-line rounded-2xl p-4">
          <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Waiting Approval</div>
          <div class="font-mono text-2xl font-extrabold ${summary.pendingRequests.length > 0 ? 'text-brand-soft' : 'text-slate-300'} mt-1 tabular-nums">${summary.pendingRequests.length}</div>
          <div class="text-[11px] text-slate-400 mt-1">Pengajuan bayar dari PIC</div>
        </div>
      </div>

      ${canEditThisGen && summary.pendingRequests.length > 0 ? `
        <!-- Approval Queue -->
        <div class="bg-surface border border-amber-400/40 rounded-2xl overflow-hidden">
          <div class="px-4 py-3 border-b border-line bg-amber-500/10 flex items-center justify-between gap-2">
            <h2 class="text-sm font-extrabold text-amber-300">Menunggu Approval Pembayaran PIC (${summary.pendingRequests.length})</h2>
          </div>
          <div class="divide-y divide-line/70">
            ${summary.pendingRequests.map((req) => `
              <div class="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                <div class="min-w-0 flex-1">
                  <div class="text-sm font-bold text-white">${escapeHtml(req.picName)} <span class="font-mono text-emerald-300 ml-1">${escapeHtml(formatRupiah(req.amount))}</span></div>
                  <div class="text-[11px] text-slate-400">${req.submittedAt ? escapeHtml(formatDateTimeReadable(req.submittedAt)) : ''}${req.note ? ` • ${escapeHtml(req.note)}` : ''}</div>
                </div>
                <div class="sm:text-center shrink-0">
                  <div class="inline-flex sm:flex flex-col items-start sm:items-center px-2.5 py-1 rounded-lg bg-canvas border border-line text-[11px]">
                    <span class="text-[10px] uppercase tracking-wider text-slate-400 font-semibold">Tanggal Payment</span>
                    <span class="font-mono font-bold text-sky-300">${req.paymentDate ? escapeHtml(formatDateReadable(req.paymentDate)) : '-'}</span>
                  </div>
                </div>
                <div class="flex items-center gap-2 shrink-0">
                  <button type="button" data-action="kas-approve-request" data-gen="${escapeHtml(selectedGen)}" data-pic-id="${escapeHtml(req.picId)}" data-req-id="${escapeHtml(req.reqId)}"
                    class="px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-300 text-xs font-bold">
                    Approve
                  </button>
                  <button type="button" data-action="kas-reject-request" data-gen="${escapeHtml(selectedGen)}" data-pic-id="${escapeHtml(req.picId)}" data-req-id="${escapeHtml(req.reqId)}"
                    class="px-3 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 border border-red-500/40 text-red-300 text-xs font-bold">
                    Tolak
                  </button>
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}

      ${canEditThisGen && pendingLateItems.length > 0 ? `
        <!-- Late Attendance Deductions Ready to Add to Kas -->
        <div class="bg-surface border border-line rounded-2xl overflow-hidden">
          <div class="px-4 py-3 border-b border-line flex items-center justify-between gap-2">
            <div>
              <h2 class="text-sm font-extrabold text-white">Potongan Telat Hadir (Belum Masuk Kas)</h2>
              <p class="text-[11px] text-slate-400">Klik "Tambahkan ke Uang Kas" agar nominal potongan masuk ke saldo kas &amp; audit log.</p>
            </div>
            <span class="font-mono text-xs px-2 py-0.5 rounded bg-amber-500/15 border border-amber-400/40 text-amber-300 font-bold">${pendingLateItems.length}</span>
          </div>
          <div class="divide-y divide-line/70 max-h-64 overflow-y-auto">
            ${pendingLateItems.map((it) => `
              <div class="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div class="min-w-0">
                  <div class="text-xs font-bold text-white">${escapeHtml(it.picName)} <span class="font-mono text-amber-300 ml-1">${escapeHtml(formatRupiah(it.lateDeduction))}</span></div>
                  <div class="text-[11px] text-slate-400">${escapeHtml(it.eventName)}${it.date ? ` • ${escapeHtml(formatDateReadable(it.date))}` : ''} • Telat ${it.lateMinutes} menit</div>
                </div>
                <button type="button" data-action="kas-add-late-fee" data-gen="${escapeHtml(selectedGen)}" data-pic-id="${escapeHtml(it.picId)}" data-evg-id="${escapeHtml(it.evgId)}"
                  class="px-3 py-1.5 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/40 text-brand-soft text-xs font-bold shrink-0">
                  Tambahkan ke Uang Kas
                </button>
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}

      <!-- Daftar Uang Kas PIC & Audit Log Grid -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <!-- Daftar PIC (Clickable to Detail Uang Kas PIC) -->
        <div class="bg-surface border border-line rounded-2xl overflow-hidden">
          <div class="px-4 py-3 border-b border-line flex items-center justify-between gap-2">
            <div>
              <h2 class="text-sm font-extrabold text-white">Daftar Uang Kas PIC (${escapeHtml(selectedGen)})</h2>
              <p class="text-[11px] text-slate-400">Klik nama PIC untuk lihat &amp; kelola history pembayaran.</p>
            </div>
            <span class="font-mono text-xs text-slate-400">${summary.genPics.length} PIC</span>
          </div>
          <div class="divide-y divide-line/70 max-h-80 overflow-y-auto">
            ${summary.genPics.length === 0
              ? '<div class="p-6 text-center text-xs text-slate-400">Belum ada PIC terdaftar untuk generasi ini.</div>'
              : summary.genPics.map((p) => `
                <button type="button" data-action="kas-open-pic-detail" data-gen="${escapeHtml(selectedGen)}" data-pic-id="${escapeHtml(p.picId)}"
                  class="w-full text-left px-4 py-2.5 flex items-center justify-between gap-2 text-xs hover:bg-elevated/60 transition-colors">
                  <div class="min-w-0">
                    <div class="font-bold text-white truncate">${escapeHtml(p.name)}</div>
                    <div class="text-[11px] text-slate-400">Terbayar: ${escapeHtml(formatRupiah(p.paidAmount))}</div>
                  </div>
                  <div class="flex items-center gap-2 shrink-0">
                    ${p.isPaidOff
                      ? '<span class="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-bold text-[11px]">Lunas</span>'
                      : `<span class="font-mono font-bold text-amber-300">${summary.targetAmount > 0 ? `Sisa ${escapeHtml(formatRupiah(p.remaining))}` : 'Detail'}</span>`}
                    <span class="text-slate-500">›</span>
                  </div>
                </button>
              `).join('')}
          </div>
        </div>

        <!-- Audit Log -->
        <div class="bg-surface border border-line rounded-2xl overflow-hidden">
          <div class="px-4 py-3 border-b border-line flex items-center justify-between gap-2">
            <h2 class="text-sm font-extrabold text-white">Audit Log Keluar Masuk Kas</h2>
            ${canEditThisGen ? `
              <button type="button" data-action="kas-toggle-manual-log"
                class="px-2.5 py-1 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-[11px] font-bold text-brand-soft">
                ${kasState.manualLogOpen ? 'Tutup Form' : '+ Catat Transaksi'}
              </button>
            ` : `<span class="font-mono text-xs text-slate-400">${summary.auditLogs.length} log</span>`}
          </div>
          ${canEditThisGen && kasState.manualLogOpen ? `
            <div class="p-3.5 border-b border-line bg-canvas/80 space-y-2 text-xs">
              <div class="grid grid-cols-2 gap-2">
                <select id="kas-manual-type" class="px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong text-xs text-white">
                  <option value="in">Pemasukan (+)</option>
                  <option value="out">Pengeluaran (-)</option>
                </select>
                <input id="kas-manual-amount" type="number" min="1000" step="1000" placeholder="Nominal (Rp)"
                  class="px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong text-xs font-mono text-white" />
              </div>
              <input id="kas-manual-note" type="text" maxlength="200" placeholder="Keterangan transaksi..."
                class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong text-xs text-white" />
              <div class="flex justify-end">
                <button type="button" data-action="kas-save-manual-log" data-gen="${escapeHtml(selectedGen)}"
                  class="px-3 py-1.5 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold">
                  Simpan Log Kas
                </button>
              </div>
            </div>
          ` : ''}
          <div class="divide-y divide-line/70 max-h-80 overflow-y-auto">
            ${summary.auditLogs.length === 0
              ? '<div class="p-6 text-center text-xs text-slate-400">Belum ada transaksi tercatat.</div>'
              : summary.auditLogs.map((log) => `
                <div class="px-4 py-2.5 flex items-start justify-between gap-2 text-xs">
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="px-1.5 py-0.5 rounded text-[10px] font-bold ${log.type === 'in' ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/40' : 'bg-red-500/15 text-red-300 border border-red-500/40'}">${escapeHtml(sourceLabel(log.source))}</span>
                      ${log.picName ? `<span class="font-bold text-white">${escapeHtml(log.picName)}</span>` : ''}
                    </div>
                    ${log.note ? `<div class="text-[11px] text-slate-300 mt-0.5">${escapeHtml(log.note)}</div>` : ''}
                    <div class="text-[10px] text-slate-500 mt-0.5">${log.createdAt ? escapeHtml(formatDateTimeReadable(log.createdAt)) : ''}${log.createdBy ? ` • oleh ${escapeHtml(log.createdBy)}` : ''}</div>
                  </div>
                  <span class="font-mono font-bold shrink-0 ${log.type === 'in' ? 'text-emerald-300' : 'text-red-300'}">${log.type === 'in' ? '+' : '-'}${escapeHtml(formatRupiah(log.amount))}</span>
                </div>
              `).join('')}
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderBsEdufairContentHtml({ readOnly = false } = {}) {
  const activeGen = kasState.activeGen || 'Gen 14';
  const allKnownGens = normalizeGensList([
    ...getAvailableGenOptions({ pics: state.pics, accounts: state.managedAccounts }),
    ...Object.keys(kasState.ledgers || {}),
    activeGen
  ]);
  const allowedGens = getAllowedUangKasGens(allKnownGens, activeGen);
  if (allowedGens.length === 0) {
    return `<div class="bg-surface border border-line rounded-2xl p-8 text-center text-sm text-slate-400">Belum ada tag Generasi pada akun Anda untuk membuka catatan BS Edufair.</div>`;
  }

  let selectedGen = kasState.selectedGen;
  if (!selectedGen || !allowedGens.includes(selectedGen)) {
    selectedGen = allowedGens.includes(activeGen) ? activeGen : allowedGens[allowedGens.length - 1];
    kasState.selectedGen = selectedGen;
  }

  const isExBph = isExBphUser();
  const isHistoricalForBph = isBphUser() && selectedGen !== activeGen;
  const canEditThisGen = !readOnly && !isExBph && canManageUangKas() && !isHistoricalForBph;
  const ledger = kasState.ledgers?.[selectedGen] || {};
  const summary = computeKasLedgerSummary(ledger, selectedGen, state.pics);
  const inUseCount = summary.bsEntries.filter((b) => b.status === 'in_use').length;
  const pendingEntries = summary.bsEntries.filter((b) => b.status === 'pending');
  const pendingCount = pendingEntries.length;
  const totalPendingNominal = pendingEntries.reduce((sum, b) => sum + (b.returnAmount > 0 ? b.returnAmount : b.tfAmount), 0);

  const bsStatusBadge = (st) => {
    if (st === 'clear') {
      return '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 border border-emerald-500/40 text-emerald-300">Clear</span>';
    }
    if (st === 'in_use') {
      return '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-sky-500/15 border border-sky-500/40 text-sky-300">In Use</span>';
    }
    return '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 border border-amber-400/40 text-amber-300">Pending</span>';
  };

  return `
    <div class="space-y-5">
      <div class="bg-surface border border-line rounded-2xl p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-xs font-bold uppercase tracking-wider text-slate-400">Periode Gen:</span>
          ${allowedGens.map((g) => `
            <button type="button" data-action="kas-select-gen" data-gen="${escapeHtml(g)}"
              class="px-3 py-1.5 rounded-lg border text-xs font-bold transition-colors ${
                g === selectedGen
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : 'bg-canvas border-line text-slate-300 hover:text-white'
              }">
              ${escapeHtml(g)}${g === activeGen ? ' (Aktif)' : ''}
            </button>
          `).join('')}
          ${isExBph ? '<span class="px-2 py-0.5 rounded bg-purple-500/15 border border-purple-500/40 text-purple-300 text-[11px] font-bold">Ex-BPH Read-Only</span>' : ''}
          ${isHistoricalForBph ? '<span class="px-2 py-0.5 rounded bg-sky-500/15 border border-sky-500/40 text-sky-300 text-[11px] font-bold">Arsip Gen Sebelumnya</span>' : ''}
        </div>
        ${canEditThisGen ? `
          <button type="button" data-action="kas-toggle-bs"
            class="px-3.5 py-2 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
            ${kasState.bsOpen ? 'Tutup Form BS' : '+ Catat BS Edufair'}
          </button>
        ` : ''}
      </div>

      <div class="bg-surface border border-line rounded-2xl p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Total Nominal Pending (${escapeHtml(selectedGen)})</div>
          <div class="font-mono text-2xl sm:text-3xl font-extrabold ${totalPendingNominal > 0 ? 'text-amber-300' : 'text-emerald-300'} mt-0.5 tabular-nums">
            ${escapeHtml(formatRupiah(totalPendingNominal))}
          </div>
          <div class="text-[11px] text-slate-400 mt-1">Akumulasi nominal yang masih berstatus Pending (${pendingCount} catatan)</div>
        </div>
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <span class="px-2.5 py-1 rounded-lg bg-sky-500/15 border border-sky-500/40 text-sky-300 font-bold">In Use: ${inUseCount}</span>
          <span class="px-2.5 py-1 rounded-lg bg-amber-500/15 border border-amber-400/40 text-amber-300 font-bold">Pending: ${pendingCount}</span>
        </div>
      </div>

      <div class="bg-surface border border-line rounded-2xl overflow-hidden">
        <div class="px-4 py-3 border-b border-line flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 class="text-sm font-extrabold text-white">Daftar BS untuk Edufair (${escapeHtml(selectedGen)})</h2>
            <p class="text-[11px] text-slate-400">Catat Nominal TF &amp; Keperluan TF (status awal In Use), lalu input Nominal Balik saat pengembalian.</p>
          </div>
        </div>
        ${canEditThisGen && kasState.bsOpen ? `
          <div class="p-4 border-b border-line bg-canvas/80 grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs items-end">
            <div>
              <label for="kas-bs-tf" class="block text-[11px] font-bold text-slate-400 mb-1">Nominal TF (Rp)</label>
              <input id="kas-bs-tf" type="number" min="1000" step="1000" placeholder="Masukkan Nominal TF"
                class="w-full px-3 py-2 rounded-lg bg-surface border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
            </div>
            <div>
              <label for="kas-bs-title" class="block text-[11px] font-bold text-slate-400 mb-1">Keperluan TF</label>
              <input id="kas-bs-title" type="text" maxlength="120" placeholder="Misal: Bensin / Konsumsi Edufair"
                class="w-full px-3 py-2 rounded-lg bg-surface border border-line-strong text-white focus:border-brand focus:outline-none" />
            </div>
            <button type="button" data-action="kas-save-bs" data-gen="${escapeHtml(selectedGen)}"
              class="h-[38px] px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 font-extrabold">
              Simpan (In Use)
            </button>
          </div>
        ` : ''}
        <div class="divide-y divide-line/70">
          ${summary.bsEntries.length === 0
            ? '<div class="p-6 text-center text-xs text-slate-400">Belum ada catatan BS untuk Edufair pada generasi ini.</div>'
            : summary.bsEntries.map((b) => {
              const isClear = b.status === 'clear';
              const isEditingReturn = canEditThisGen && kasState.editingBsReturnId === b.id;
              const diffAmount = Math.max(0, b.tfAmount - b.returnAmount);
              const defaultNextStatus = b.status === 'in_use' ? 'pending' : b.status;
              return `
              <div class="px-4 py-3 space-y-2.5 text-xs">
                <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div class="min-w-0 space-y-0.5">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="font-bold text-white">${escapeHtml(b.title)}</span>
                      ${bsStatusBadge(b.status)}
                    </div>
                    <div class="text-[11px] text-slate-400 font-mono flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span>TF: <strong class="text-slate-200">${escapeHtml(formatRupiah(b.tfAmount))}</strong></span>
                      <span>• Balik: <strong class="${b.returnAmount > 0 ? 'text-emerald-300' : 'text-slate-300'}">${escapeHtml(formatRupiah(b.returnAmount))}</strong></span>
                      <span>• Selisih: <strong class="text-slate-200">${escapeHtml(formatRupiah(diffAmount))}</strong></span>
                    </div>
                  </div>
                  ${canEditThisGen ? `
                    <div class="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button type="button" data-action="kas-toggle-bs-return" data-bs-id="${escapeHtml(b.id)}"
                        class="px-2.5 py-1 rounded-lg border text-[11px] font-bold transition-colors ${
                          isEditingReturn
                            ? 'bg-brand/20 border-brand/50 text-brand-soft'
                            : 'bg-sky-500/15 hover:bg-sky-500/20 border-sky-500/40 text-sky-300'
                        }">
                        ${isEditingReturn ? 'Tutup' : 'Nominal Balik'}
                      </button>
                      <button type="button" data-action="kas-toggle-bs-status" data-gen="${escapeHtml(selectedGen)}" data-bs-id="${escapeHtml(b.id)}" data-next-status="${isClear ? 'pending' : 'clear'}"
                        class="px-2.5 py-1 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-[11px] font-bold text-slate-200">
                        ${isClear ? 'Set Pending' : 'Tandai Clear'}
                      </button>
                      <button type="button" data-action="kas-delete-bs" data-gen="${escapeHtml(selectedGen)}" data-bs-id="${escapeHtml(b.id)}"
                        class="px-2.5 py-1 rounded-lg bg-red-500/15 hover:bg-red-500/25 border border-red-500/40 text-[11px] font-bold text-red-300">
                        Hapus
                      </button>
                    </div>
                  ` : ''}
                </div>
                ${isEditingReturn ? `
                  <div class="p-3 rounded-xl bg-canvas border border-line grid grid-cols-1 sm:grid-cols-3 gap-2 items-end">
                    <div>
                      <label for="kas-bs-return-input-${escapeHtml(b.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Nominal Balik (Rp)</label>
                      <input id="kas-bs-return-input-${escapeHtml(b.id)}" type="number" min="0" step="1000" value="${b.returnAmount > 0 ? b.returnAmount : ''}" placeholder="Masukkan Nominal Balik"
                        class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
                    </div>
                    <div>
                      <label for="kas-bs-status-input-${escapeHtml(b.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Status BS</label>
                      <select id="kas-bs-status-input-${escapeHtml(b.id)}" class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong text-white focus:border-brand focus:outline-none">
                        <option value="in_use"${defaultNextStatus === 'in_use' ? ' selected' : ''}>In Use</option>
                        <option value="pending"${defaultNextStatus === 'pending' ? ' selected' : ''}>Pending</option>
                        <option value="clear"${defaultNextStatus === 'clear' ? ' selected' : ''}>Clear</option>
                      </select>
                    </div>
                    <div class="flex items-center gap-1.5">
                      <button type="button" data-action="kas-save-bs-return" data-gen="${escapeHtml(selectedGen)}" data-bs-id="${escapeHtml(b.id)}"
                        class="flex-1 px-3 py-1.5 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 font-extrabold">
                        Simpan
                      </button>
                      <button type="button" data-action="kas-toggle-bs-return" data-bs-id="${escapeHtml(b.id)}"
                        class="px-2.5 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong font-bold text-slate-300">
                        Batal
                      </button>
                    </div>
                  </div>
                ` : ''}
              </div>
            `;
            }).join('')}
        </div>
      </div>
    </div>
  `;
}

function renderUangKasView() {
  const container = document.getElementById('view-uang-kas');
  if (!container) return;
  if (!state.isAdmin || !canViewUangKasLedger()) {
    container.innerHTML = '';
    container.classList.add('d-none');
    return;
  }
  ensureAttendanceSubscribed();
  ensureUangKasSubscribed();
  container.classList.remove('d-none');
  container.dataset.mounted = '1';
  container.innerHTML = `
    <div class="space-y-6">
      <div>
        <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[11px] font-bold uppercase tracking-wider mb-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>
          Keuangan Kas PIC
        </div>
        <div class="flex items-center gap-2.5 flex-wrap">
          <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">Uang Kas PIC</h1>
          <span class="camvis-dev-badge inline-flex items-center px-2.5 py-0.5 rounded-full bg-orange-500/15 border border-orange-500/35 text-[10px] font-bold uppercase tracking-wider text-orange-300">Dalam Pengembangan</span>
        </div>
        <p class="text-sm text-slate-400 mt-1">Kelola saldo uang kas per Generasi, target nominal, approval pembayaran PIC, potongan telat hadir, dan audit log keluar-masuk.</p>
      </div>
      ${renderUangKasLedgerHtml({ readOnly: false })}
    </div>
  `;
}

function renderBsEdufairView() {
  const container = document.getElementById('view-bs-edufair');
  if (!container) return;
  if (!state.isAdmin || !canViewUangKasLedger()) {
    container.innerHTML = '';
    container.classList.add('d-none');
    return;
  }
  ensureUangKasSubscribed();
  container.classList.remove('d-none');
  container.dataset.mounted = '1';
  container.innerHTML = `
    <div class="space-y-6">
      <div>
        <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-sky-500/15 border border-sky-500/40 text-sky-300 text-[11px] font-bold uppercase tracking-wider mb-1.5">
          <span class="w-1.5 h-1.5 rounded-full bg-sky-400"></span>
          Operasional Edufair
        </div>
        <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">BS untuk Edufair</h1>
        <p class="text-sm text-slate-400 mt-1">Pencatatan khusus nominal TF, nominal balik, dan status penyelesaian (Pending / Clear) untuk keperluan Edufair.</p>
      </div>
      ${renderBsEdufairContentHtml({ readOnly: false })}
    </div>
  `;
}

function renderMemberUangKasSection(container, pic, subTabsHtml) {
  ensureUangKasSubscribed();
  const bodyHtml = isExBphUser()
    ? renderUangKasLedgerHtml({ readOnly: true })
    : (canSubmitOwnUangKasPayment()
      ? renderMemberSelfUangKasCardHtml(pic)
      : '<div class="bg-surface border border-line rounded-2xl p-8 text-center text-sm text-slate-400">Gunakan menu Uang Kas utama untuk mengelola buku kas PIC.</div>');
  container.innerHTML = `${subTabsHtml}${bodyHtml}`;
}

function renderMemberSelfUangKasCardHtml(pic) {
  const gen = kasState.selfGen || resolveSelfKasGen();
  const target = sanitizeFeeAmount(kasState.selfTarget ?? 0);
  const paid = sanitizeFeeAmount(kasState.selfMember?.paidAmount ?? 0);
  const unpaid = Math.max(0, target - paid);
  const isPaidOff = target > 0 && unpaid === 0;
  const requests = Object.entries(kasState.selfRequests || {})
    .filter(([, r]) => r && typeof r === 'object')
    .map(([id, r]) => ({
      id,
      amount: sanitizeFeeAmount(r.amount ?? 0),
      paymentDate: /^\d{4}-\d{2}-\d{2}$/.test(String(r.paymentDate || '')) ? String(r.paymentDate) : '',
      note: String(r.note || ''),
      status: String(r.status || 'waiting_approval'),
      submittedAt: Number(r.submittedAt || 0),
      rejectReason: String(r.rejectReason || '')
    }))
    .sort((a, b) => b.submittedAt - a.submittedAt);

  const presets = [50000, 100000, 150000, 200000];

  const reqStatusBadge = (st) => {
    if (st === 'approved') return '<span class="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold">Approved / Lunas</span>';
    if (st === 'rejected') return '<span class="px-2 py-0.5 rounded bg-red-500/15 border border-red-500/40 text-red-300 text-[10px] font-bold">Ditolak</span>';
    return '<span class="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-400/40 text-amber-300 text-[10px] font-bold">Waiting Approval</span>';
  };

  return `
    <div class="bg-surface border border-line rounded-2xl p-5 space-y-4">
      <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div class="flex items-center gap-2 flex-wrap">
            <h2 class="text-base font-extrabold text-white">Uang Kas Saya (${escapeHtml(gen)})</h2>
            ${isPaidOff ? '<span class="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold uppercase">Lunas</span>' : ''}
          </div>
          <p class="text-xs text-slate-400 mt-0.5">Status tagihan pribadi ${escapeHtml(pic?.name || getActorLabel())}. Pembayaran masuk saldo setelah di-Approve BPH.</p>
        </div>
        ${!isPaidOff ? `
          <button type="button" data-action="kas-member-toggle-pay"
            class="self-start sm:self-auto px-4 py-2 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-xs sm:text-sm font-extrabold transition-colors">
            ${kasState.payFormOpen ? 'Tutup Form' : 'Bayar Uang Kas'}
          </button>
        ` : ''}
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div class="rounded-xl bg-canvas border border-line p-3.5">
          <div class="text-[11px] font-semibold uppercase text-slate-400">Target Uang Kas</div>
          <div class="font-mono text-lg font-extrabold text-white mt-0.5">${escapeHtml(formatRupiah(target))}</div>
        </div>
        <div class="rounded-xl bg-canvas border border-line p-3.5">
          <div class="text-[11px] font-semibold uppercase text-slate-400">Sudah Dibayar</div>
          <div class="font-mono text-lg font-extrabold text-emerald-300 mt-0.5">${escapeHtml(formatRupiah(paid))}</div>
        </div>
        <div class="rounded-xl bg-canvas border border-line p-3.5">
          <div class="text-[11px] font-semibold uppercase text-slate-400">Belum Dibayar</div>
          <div class="font-mono text-lg font-extrabold ${unpaid > 0 ? 'text-amber-300' : 'text-emerald-300'} mt-0.5">${escapeHtml(formatRupiah(unpaid))}</div>
        </div>
      </div>

      ${kasState.payFormOpen && !isPaidOff ? `
        <div class="rounded-xl bg-canvas border border-brand/40 p-4 space-y-3">
          <div class="text-xs font-bold text-slate-200">Pilih Nominal Transfer</div>
          <div class="flex flex-wrap gap-1.5">
            ${presets.map((amt) => `
              <button type="button" data-action="kas-member-preset-amount" data-amount="${amt}"
                class="px-2.5 py-1.5 rounded-lg bg-elevated hover:bg-brand/20 border border-line-strong text-xs font-mono font-bold text-slate-200">
                ${escapeHtml(formatRupiah(amt))}
              </button>
            `).join('')}
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div>
              <label for="kas-member-pay-amount" class="block text-[11px] font-bold text-slate-400 mb-1">Nominal Transfer (Rp)</label>
              <input id="kas-member-pay-amount" type="number" min="1000" step="1000" value="${escapeHtml(kasState.payAmountInput || '')}" placeholder="Masukkan nominal (Rp)"
                class="w-full px-3 py-2 rounded-lg bg-surface border border-line-strong text-xs font-mono text-white focus:border-brand focus:outline-none" />
            </div>
            <div>
              <label for="kas-member-pay-date" class="block text-[11px] font-bold text-slate-400 mb-1">Tanggal Payment</label>
              <input id="kas-member-pay-date" type="date" value="${escapeHtml(kasState.payDateInput || '')}"
                class="w-full px-3 py-2 rounded-lg bg-surface border border-line-strong text-xs font-mono text-white focus:border-brand focus:outline-none" />
            </div>
            <div>
              <label for="kas-member-pay-note" class="block text-[11px] font-bold text-slate-400 mb-1">Catatan (Opsional)</label>
              <input id="kas-member-pay-note" type="text" maxlength="160" value="${escapeHtml(kasState.payNoteInput || '')}" placeholder="Misal: TF BCA"
                class="w-full px-3 py-2 rounded-lg bg-surface border border-line-strong text-xs text-white focus:border-brand focus:outline-none" />
            </div>
          </div>
          <div class="flex justify-end">
            <button type="button" data-action="kas-member-submit-pay" data-gen="${escapeHtml(gen)}"
              class="px-4 py-2 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-300 text-xs font-extrabold">
              Ajukan Pembayaran (Waiting Approval)
            </button>
          </div>
        </div>
      ` : ''}

      ${requests.length > 0 ? `
        <div class="rounded-xl bg-canvas border border-line overflow-hidden">
          <div class="px-3.5 py-2 border-b border-line text-[11px] font-bold uppercase tracking-wider text-slate-400">Riwayat Pengajuan Saya</div>
          <div class="divide-y divide-line/70">
            ${requests.map((r) => `
              <div class="px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
                <div class="min-w-0">
                  <div class="font-mono font-bold text-white">${escapeHtml(formatRupiah(r.amount))}</div>
                  <div class="text-[11px] text-slate-400">${r.paymentDate ? `Tgl Payment: <span class="font-mono text-sky-300 font-semibold">${escapeHtml(formatDateReadable(r.paymentDate))}</span> • ` : ''}${r.submittedAt ? escapeHtml(formatDateTimeReadable(r.submittedAt)) : ''}${r.note ? ` • ${escapeHtml(r.note)}` : ''}${r.rejectReason ? ` • Alasan: ${escapeHtml(r.rejectReason)}` : ''}</div>
                </div>
                ${reqStatusBadge(r.status)}
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}
    </div>
  `;
}

async function handleKasAction(action, actionEl) {
  const gen = normalizeGenTag(actionEl?.dataset?.gen) || kasState.selectedGen || kasState.activeGen || 'Gen 14';
  const nowTs = serverNow();
  const actor = getActorLabel();

  try {
    if (action === 'kas-select-gen') {
      kasState.selectedGen = gen;
      kasState.selectedPicId = '';
      kasState.editingTarget = false;
      scheduleRender();
      return;
    }

    if (action === 'kas-toggle-target-edit') {
      if (!canManageUangKas()) return;
      kasState.editingTarget = !kasState.editingTarget;
      scheduleRender();
      return;
    }

    if (action === 'kas-open-pic-detail') {
      const picId = String(actionEl?.dataset?.picId || '').trim();
      if (!picId) return;
      kasState.selectedGen = gen;
      kasState.selectedPicId = picId;
      scheduleRender();
      return;
    }

    if (action === 'kas-close-pic-detail') {
      kasState.selectedPicId = '';
      scheduleRender();
      return;
    }

    if (action === 'kas-delete-payment') {
      if (!canManageUangKas()) return;
      const picId = String(actionEl?.dataset?.picId || '').trim();
      const reqId = String(actionEl?.dataset?.reqId || '').trim();
      const req = kasState.ledgers?.[gen]?.requests?.[picId]?.[reqId];
      if (!picId || !reqId || !req || req.status !== 'approved') return;
      const amount = sanitizeFeeAmount(req.amount);
      if (amount <= 0) return;
      const picName = String(req.picName || state.pics?.[picId]?.name || picId);
      const payDateLabel = /^\d{4}-\d{2}-\d{2}$/.test(String(req.paymentDate || ''))
        ? ` (Tgl Payment: ${formatDateReadable(req.paymentDate)})`
        : '';

      openConfirm({
        title: 'Hapus History Payment?',
        message: `Hapus pembayaran Uang Kas ${picName} sebesar ${formatRupiah(amount)}${payDateLabel}? Nominal sudah dibayar PIC dan saldo kas ${gen} akan dikurangi kembali serta dicatat ke Audit Log.`,
        okText: 'Ya, Hapus Payment',
        danger: true,
        onConfirm: async () => {
          try {
            const latestReq = kasState.ledgers?.[gen]?.requests?.[picId]?.[reqId];
            if (!latestReq || latestReq.status !== 'approved') return;
            const latestAmount = sanitizeFeeAmount(latestReq.amount);
            if (latestAmount <= 0) return;
            const prevPaid = sanitizeFeeAmount(kasState.ledgers?.[gen]?.members?.[picId]?.paidAmount ?? 0);
            const nextPaid = Math.max(0, prevPaid - latestAmount);
            const ts = serverNow();
            const delActor = getActorLabel();
            const logId = push(ref(db, `uangKas/ledgers/${gen}/auditLogs`)).key;

            const updates = {};
            updates[`uangKas/ledgers/${gen}/requests/${picId}/${reqId}`] = null;
            updates[`uangKas/ledgers/${gen}/members/${picId}`] = {
              picName: clampText(picName, 120),
              paidAmount: nextPaid,
              updatedAt: ts,
              updatedBy: delActor
            };
            updates[`uangKas/ledgers/${gen}/auditLogs/${logId}`] = {
              type: 'out',
              source: 'payment_deleted',
              amount: latestAmount,
              picId,
              picName: clampText(picName, 120),
              note: clampText(`Hapus/Batalkan payment Uang Kas${payDateLabel}${latestReq.note ? ` — ${latestReq.note}` : ''}`, 240),
              refId: reqId,
              createdAt: ts,
              createdBy: delActor
            };
            await update(ref(db), updates);
            logAccountActivity({ action: 'kas_delete_payment', category: 'pic', detail: `Hapus payment Uang Kas ${gen}: ${picName} ${formatRupiah(latestAmount)}`, target: picId });
            showToast(`History payment ${picName} (${formatRupiah(latestAmount)}) dihapus & saldo kas dikoreksi.`, 'success');
          } catch (err) {
            handleWriteError(err, 'Gagal menghapus history payment Uang Kas.');
          }
        }
      });
      return;
    }

    if (action === 'kas-set-active-gen') {
      if (!canManageUangKas()) return;
      const raw = document.getElementById('kas-active-gen-input')?.value || '';
      const nextGen = normalizeGenTag(raw);
      if (!nextGen) {
        showToast('Format Gen tidak valid (contoh: Gen 14 atau Gen 15).', 'error');
        return;
      }
      await update(ref(db, 'uangKas/config'), { activeGen: nextGen, updatedAt: nowTs, updatedBy: actor });
      kasState.activeGen = nextGen;
      kasState.selectedGen = nextGen;
      kasState.selectedPicId = '';
      showToast(`Gen aktif Uang Kas diubah ke ${nextGen}.`, 'success');
      scheduleRender();
      return;
    }

    if (action === 'kas-save-target') {
      if (!canManageUangKas()) return;
      const amt = sanitizeFeeAmount(document.getElementById('kas-target-input')?.value ?? 0);
      const prevAmt = sanitizeFeeAmount(kasState.ledgers?.[gen]?.targetAmount ?? 0);
      const persistTarget = async () => {
        await update(ref(db, `uangKas/ledgers/${gen}`), { targetAmount: amt, updatedAt: serverNow(), updatedBy: actor });
        kasState.editingTarget = false;
        showToast(`Target Uang Kas ${gen} disimpan: ${formatRupiah(amt)}.`, 'success');
        scheduleRender();
      };
      if (prevAmt > 0 && amt !== prevAmt) {
        openConfirm({
          title: 'Konfirmasi Ubah Nominal Uang Kas Awal',
          message: `Nominal Uang Kas awal untuk ${gen} sudah pernah diatur sebesar ${formatRupiah(prevAmt)}. Yakin ingin mengubahnya menjadi ${formatRupiah(amt)}?`,
          okText: 'Ya, Ubah Nominal',
          danger: true,
          onConfirm: persistTarget
        });
        return;
      }
      await persistTarget();
      return;
    }

    if (action === 'kas-approve-request') {
      if (!canManageUangKas()) return;
      const picId = actionEl.dataset.picId || '';
      const reqId = actionEl.dataset.reqId || '';
      const req = kasState.ledgers?.[gen]?.requests?.[picId]?.[reqId];
      if (!picId || !reqId || !req || req.status !== 'waiting_approval') return;
      const amount = sanitizeFeeAmount(req.amount);
      if (amount <= 0) return;

      const prevPaid = sanitizeFeeAmount(kasState.ledgers?.[gen]?.members?.[picId]?.paidAmount ?? 0);
      const picName = String(req.picName || state.pics?.[picId]?.name || picId);
      const logId = push(ref(db, `uangKas/ledgers/${gen}/auditLogs`)).key;
      const payDateSuffix = /^\d{4}-\d{2}-\d{2}$/.test(String(req.paymentDate || ''))
        ? ` • Tgl Payment: ${formatDateReadable(req.paymentDate)}`
        : '';

      const updates = {};
      updates[`uangKas/ledgers/${gen}/requests/${picId}/${reqId}/status`] = 'approved';
      updates[`uangKas/ledgers/${gen}/requests/${picId}/${reqId}/reviewedAt`] = nowTs;
      updates[`uangKas/ledgers/${gen}/requests/${picId}/${reqId}/reviewedBy`] = actor;
      updates[`uangKas/ledgers/${gen}/members/${picId}`] = {
        picName: clampText(picName, 120),
        paidAmount: prevPaid + amount,
        updatedAt: nowTs,
        updatedBy: actor
      };
      updates[`uangKas/ledgers/${gen}/auditLogs/${logId}`] = {
        type: 'in',
        source: 'pic_payment',
        amount,
        picId,
        picName: clampText(picName, 120),
        note: clampText(`${req.note ? `Pembayaran Uang Kas (${req.note})` : 'Pembayaran Uang Kas (Approved)'}${payDateSuffix}`, 240),
        refId: reqId,
        createdAt: nowTs,
        createdBy: actor
      };
      await update(ref(db), updates);
      logAccountActivity({ action: 'kas_approve', category: 'pic', detail: `Approve Uang Kas ${gen}: ${picName} ${formatRupiah(amount)}`, target: picId });
      showToast(`Pembayaran ${picName} (${formatRupiah(amount)}) disetujui & masuk saldo kas.`, 'success');
      return;
    }

    if (action === 'kas-reject-request') {
      if (!canManageUangKas()) return;
      const picId = actionEl.dataset.picId || '';
      const reqId = actionEl.dataset.reqId || '';
      if (!picId || !reqId) return;
      await update(ref(db, `uangKas/ledgers/${gen}/requests/${picId}/${reqId}`), {
        status: 'rejected',
        reviewedAt: nowTs,
        reviewedBy: actor
      });
      showToast('Pengajuan pembayaran ditolak.', 'info');
      return;
    }

    if (action === 'kas-add-late-fee') {
      if (!canManageUangKas()) return;
      const picId = actionEl.dataset.picId || '';
      const evgId = actionEl.dataset.evgId || '';
      const rec = state.allPicAttendance?.[picId]?.[evgId];
      if (!picId || !evgId || !rec || rec.lateAddedToKas === true) return;
      const { lateMinutes, lateDeduction } = computeRecordFeeBreakdown(rec);
      if (lateDeduction <= 0) return;

      const picName = String(rec.picName || state.pics?.[picId]?.name || picId);
      const eventName = String(rec.eventName || 'Event Camvis');
      const logId = push(ref(db, `uangKas/ledgers/${gen}/auditLogs`)).key;
      const updates = {};
      updates[`uangKas/ledgers/${gen}/auditLogs/${logId}`] = {
        type: 'in',
        source: 'late_fee',
        amount: lateDeduction,
        picId,
        picName: clampText(picName, 120),
        note: clampText(`Potongan telat hadir (${lateMinutes} menit) - ${eventName}`, 240),
        refId: `${picId}__${evgId}`,
        createdAt: nowTs,
        createdBy: actor
      };
      updates[`picAttendance/${picId}/${evgId}/lateAddedToKas`] = true;
      await update(ref(db), updates);
      showToast(`Potongan telat ${picName} (${formatRupiah(lateDeduction)}) ditambahkan ke Uang Kas ${gen}.`, 'success');
      return;
    }

    if (action === 'kas-toggle-manual-log') {
      kasState.manualLogOpen = !kasState.manualLogOpen;
      scheduleRender();
      return;
    }

    if (action === 'kas-save-manual-log') {
      if (!canManageUangKas()) return;
      const type = document.getElementById('kas-manual-type')?.value === 'out' ? 'out' : 'in';
      const amount = sanitizeFeeAmount(document.getElementById('kas-manual-amount')?.value ?? 0);
      const note = clampText(document.getElementById('kas-manual-note')?.value || '', 240);
      if (amount <= 0) {
        showToast('Nominal transaksi harus lebih dari 0.', 'error');
        return;
      }
      const logId = push(ref(db, `uangKas/ledgers/${gen}/auditLogs`)).key;
      await update(ref(db, `uangKas/ledgers/${gen}/auditLogs/${logId}`), {
        type,
        source: type === 'out' ? 'manual_out' : 'manual_in',
        amount,
        picId: '',
        picName: '',
        note: note || (type === 'out' ? 'Pengeluaran Kas' : 'Pemasukan Kas'),
        refId: '',
        createdAt: nowTs,
        createdBy: actor
      });
      kasState.manualLogOpen = false;
      showToast('Transaksi kas tercatat di Audit Log.', 'success');
      scheduleRender();
      return;
    }

    if (action === 'kas-toggle-bs') {
      kasState.bsOpen = !kasState.bsOpen;
      scheduleRender();
      return;
    }

    if (action === 'kas-save-bs') {
      if (!canManageUangKas()) return;
      const tfAmount = sanitizeFeeAmount(document.getElementById('kas-bs-tf')?.value ?? 0);
      const title = clampText(document.getElementById('kas-bs-title')?.value || '', 160);
      if (tfAmount <= 0) {
        showToast('Masukkan Nominal TF yang valid.', 'error');
        return;
      }
      if (!title) {
        showToast('Masukkan Keperluan TF terlebih dahulu.', 'error');
        return;
      }
      const entryId = push(ref(db, `uangKas/ledgers/${gen}/bsEdufair`)).key;
      await update(ref(db, `uangKas/ledgers/${gen}/bsEdufair/${entryId}`), {
        title,
        tfAmount,
        returnAmount: 0,
        status: 'in_use',
        note: '',
        updatedAt: nowTs,
        updatedBy: actor
      });
      kasState.bsOpen = false;
      showToast(`BS Edufair disimpan (In Use): ${title} • ${formatRupiah(tfAmount)}.`, 'success');
      scheduleRender();
      return;
    }

    if (action === 'kas-toggle-bs-return') {
      if (!canManageUangKas()) return;
      const bsId = String(actionEl?.dataset?.bsId || '').trim();
      kasState.editingBsReturnId = kasState.editingBsReturnId === bsId ? '' : bsId;
      scheduleRender();
      return;
    }

    if (action === 'kas-save-bs-return') {
      if (!canManageUangKas()) return;
      const bsId = String(actionEl?.dataset?.bsId || '').trim();
      if (!bsId) return;
      const returnAmount = sanitizeFeeAmount(document.getElementById(`kas-bs-return-input-${bsId}`)?.value ?? 0);
      const rawStatus = String(document.getElementById(`kas-bs-status-input-${bsId}`)?.value || 'pending');
      const status = rawStatus === 'clear' ? 'clear' : (rawStatus === 'in_use' ? 'in_use' : 'pending');
      await update(ref(db, `uangKas/ledgers/${gen}/bsEdufair/${bsId}`), {
        returnAmount,
        status,
        updatedAt: nowTs,
        updatedBy: actor
      });
      kasState.editingBsReturnId = '';
      const label = status === 'clear' ? 'Clear' : (status === 'in_use' ? 'In Use' : 'Pending');
      showToast(`Nominal Balik disimpan (${formatRupiah(returnAmount)}) • Status: ${label}.`, 'success');
      scheduleRender();
      return;
    }

    if (action === 'kas-toggle-bs-status') {
      if (!canManageUangKas()) return;
      const bsId = actionEl.dataset.bsId || '';
      const rawNext = String(actionEl.dataset.nextStatus || 'clear');
      const nextStatus = rawNext === 'clear' ? 'clear' : (rawNext === 'in_use' ? 'in_use' : 'pending');
      if (!bsId) return;
      await update(ref(db, `uangKas/ledgers/${gen}/bsEdufair/${bsId}`), {
        status: nextStatus,
        updatedAt: nowTs,
        updatedBy: actor
      });
      const label = nextStatus === 'clear' ? 'Clear' : (nextStatus === 'in_use' ? 'In Use' : 'Pending');
      showToast(`Status BS Edufair diubah ke ${label}.`, 'success');
      return;
    }

    if (action === 'kas-delete-bs') {
      if (!canManageUangKas()) return;
      const bsId = actionEl.dataset.bsId || '';
      if (!bsId) return;
      const updates = {};
      updates[`uangKas/ledgers/${gen}/bsEdufair/${bsId}`] = null;
      await update(ref(db), updates);
      if (kasState.editingBsReturnId === bsId) kasState.editingBsReturnId = '';
      showToast('Catatan BS Edufair dihapus.', 'info');
      return;
    }

    if (action === 'kas-member-toggle-pay') {
      if (!canSubmitOwnUangKasPayment()) return;
      kasState.payFormOpen = !kasState.payFormOpen;
      if (kasState.payFormOpen) {
        kasState.payAmountInput = '';
        kasState.payDateInput = '';
        kasState.payNoteInput = '';
      }
      scheduleRender();
      return;
    }

    if (action === 'kas-member-preset-amount') {
      const amt = sanitizeFeeAmount(actionEl.dataset.amount ?? 0);
      kasState.payAmountInput = amt > 0 ? String(amt) : '';
      const inputEl = document.getElementById('kas-member-pay-amount');
      if (inputEl) inputEl.value = kasState.payAmountInput;
      return;
    }

    if (action === 'kas-member-submit-pay') {
      if (!canSubmitOwnUangKasPayment() || !state.linkedPicId) {
        showToast('Hanya akun PIC/Member yang dapat mengajukan pembayaran Uang Kas.', 'error');
        return;
      }
      const amount = sanitizeFeeAmount(document.getElementById('kas-member-pay-amount')?.value ?? 0);
      const paymentDate = String(document.getElementById('kas-member-pay-date')?.value || '').trim();
      const note = clampText(document.getElementById('kas-member-pay-note')?.value || '', 200);
      if (amount <= 0) {
        showToast('Pilih atau masukkan nominal transfer yang valid.', 'error');
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(paymentDate)) {
        showToast('Pilih Tanggal Payment terlebih dahulu.', 'error');
        return;
      }
      const picId = state.linkedPicId;
      const picName = String(state.memberPic?.name || state.pics?.[picId]?.name || actor);
      const targetGen = kasState.selfGen || gen;
      const reqId = push(ref(db, `uangKas/ledgers/${targetGen}/requests/${picId}`)).key;
      await update(ref(db, `uangKas/ledgers/${targetGen}/requests/${picId}/${reqId}`), {
        picId,
        picName: clampText(picName, 120),
        amount,
        paymentDate,
        note,
        status: 'waiting_approval',
        submittedAt: nowTs,
        submittedByUid: state.user.uid,
        reviewedAt: 0,
        reviewedBy: '',
        rejectReason: ''
      });
      kasState.payFormOpen = false;
      kasState.payAmountInput = '';
      kasState.payDateInput = '';
      kasState.payNoteInput = '';
      showToast(`Pengajuan bayar ${formatRupiah(amount)} dikirim (Waiting Approval BPH).`, 'success');
      scheduleRender();
    }
  } catch (err) {
    handleWriteError(err, 'Gagal memproses transaksi Uang Kas.');
  }
}

// ==================== 10. DELEGATED ACTION HANDLER FOR ATTENDANCE MODULE ====================
function handleAttendanceAction(action, actionEl) {
  if (action.startsWith('kas-')) {
    handleKasAction(action, actionEl);
    return true;
  }
  switch (action) {
    case 'absensi-tab':
      state.absensiTab = actionEl.dataset.tab === 'uang-kas'
        ? 'uang-kas'
        : (actionEl.dataset.tab === 'pic-fee'
            ? 'pic-fee'
            : (actionEl.dataset.tab === 'extra' ? 'extra' : 'events'));
      state.picFeeSelectedPicId = null;
      state.picFeeSelectMode = false;
      state.picFeeSelectedKeys = [];
      renderAbsensiView();
      return true;
    case 'member-att-subpage':
      extraAttState.memberSubTab = actionEl.dataset.subtab === 'diluar' ? 'diluar' : 'incharge';
      scheduleRender();
      return true;
    case 'extra-att-toggle-form':
      extraAttState.formOpen = !extraAttState.formOpen;
      if (extraAttState.formOpen && !extraAttState.date) extraAttState.date = todayISO();
      extraAttState.jobError = '';
      if (state.view === 'absensi') renderAbsensiView();
      else scheduleRender();
      return true;
    case 'extra-att-save': {
      const picId = state.linkedPicId;
      if (!picId) {
        showToast('Akun Anda belum tertaut ke Data PIC.', 'error');
        return true;
      }
      const date = String(document.getElementById('extra-att-date')?.value || '').trim();
      const startTime = String(document.getElementById('extra-att-start')?.value || '').trim();
      const endTime = String(document.getElementById('extra-att-end')?.value || '').trim();
      const jobDesc = clampText(document.getElementById('extra-att-job')?.value || '', 160);
      extraAttState.date = date;
      extraAttState.startTime = startTime;
      extraAttState.endTime = endTime;
      extraAttState.jobDesc = jobDesc;

      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        showToast('Tanggal wajib diisi dengan format yang benar.', 'error');
        return true;
      }
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(endTime) || endTime <= startTime) {
        showToast('Jam Mulai dan Jam Selesai wajib valid (Jam Selesai > Jam Mulai).', 'error');
        return true;
      }
      if (!jobDesc) {
        showToast('Kolom Pekerjaan wajib diisi.', 'error');
        return true;
      }
      if (EDU_FORBIDDEN_RE.test(jobDesc)) {
        extraAttState.jobError = 'Lakukan Request Edufair';
        const errEl = document.getElementById('extra-att-job-err');
        const jobEl = document.getElementById('extra-att-job');
        if (errEl) {
          errEl.textContent = 'Lakukan Request Edufair';
          errEl.classList.remove('d-none');
        }
        if (jobEl) {
          jobEl.classList.add('border-red-500');
          jobEl.focus();
        }
        showToast('Lakukan Request Edufair', 'error');
        return true;
      }

      const nowTs = serverNow();
      const actor = getActorLabel();
      const picName = String(state.memberPic?.name || state.pics?.[picId]?.name || actor).trim();
      const entryId = push(ref(db, `extraAttendance/${picId}`)).key;
      update(ref(db, `extraAttendance/${picId}/${entryId}`), {
        picId,
        picName,
        date,
        startTime,
        endTime,
        jobDesc,
        approvalStatus: 'pending',
        createdAt: nowTs,
        createdBy: actor,
        updatedAt: nowTs,
        updatedBy: actor
      }).then(() => {
        extraAttState.formOpen = false;
        extraAttState.jobDesc = '';
        extraAttState.jobError = '';
        showToast('Absensi Lainnya disimpan & menunggu approval.', 'success');
        if (state.view === 'absensi') renderAbsensiView();
        else scheduleRender();
      }).catch((err) => handleWriteError(err, 'Gagal menyimpan Absensi Lainnya.'));
      return true;
    }
    case 'extra-att-approve':
    case 'extra-att-decline': {
      if (!requirePermission('picAttendanceWrite', 'Akun Anda tidak memiliki izin untuk memverifikasi Absensi Lainnya.')) return true;
      const pid = actionEl.dataset.picId;
      const eid = actionEl.dataset.entryId;
      if (!pid || !eid) return true;
      const nextStatus = action === 'extra-att-approve' ? 'approved' : 'declined';
      const nowTs = serverNow();
      const actor = getActorLabel();
      update(ref(db, `extraAttendance/${pid}/${eid}`), {
        approvalStatus: nextStatus,
        approvedBy: actor,
        approvedAt: nowTs,
        updatedAt: nowTs,
        updatedBy: actor
      }).then(() => {
        showToast(nextStatus === 'approved' ? 'Absensi Lainnya disetujui.' : 'Absensi Lainnya ditolak.', 'success');
        renderAbsensiView();
      }).catch((err) => handleWriteError(err, 'Gagal memperbarui status Absensi Lainnya.'));
      return true;
    }
    case 'absensi-toggle-event': {
      const evgId = actionEl.dataset.evgId || '';
      state.absensiExpandedDate = state.absensiExpandedDate === evgId ? null : evgId;
      renderAbsensiView();
      return true;
    }
    case 'absensi-toggle-day': {
      const key = actionEl.dataset.dayKey || '';
      state.absensiExpandedDate = state.absensiExpandedDate === key ? null : key;
      renderAbsensiView();
      return true;
    }
    case 'absensi-rename-event-group':
      openRenameEventGroupModal(actionEl.dataset.evgId);
      return true;
    case 'absensi-events-filter':
      state.absensiFilter = actionEl.dataset.filter || 'all';
      renderAbsensiView();
      return true;
    case 'absensi-date-apply': {
      const s = String(document.getElementById('absensi-date-start')?.value || '').trim();
      const e = String(document.getElementById('absensi-date-end')?.value || '').trim();
      if (s && e && s > e) {
        showToast('Tanggal mulai tidak boleh lebih besar dari tanggal akhir.', 'error');
        return true;
      }
      absensiDateRange.start = s;
      absensiDateRange.end = e;
      renderAbsensiView();
      return true;
    }
    case 'absensi-date-reset':
      absensiDateRange.start = '';
      absensiDateRange.end = '';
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
    case 'absensi-edit-fee-late':
      openEditFeeLateModal(actionEl.dataset.picId, actionEl.dataset.evgId);
      return true;
    case 'absensi-add-to-kas': {
      const amount = Number(actionEl.dataset.amount || 0);
      showToast(
        amount > 0
          ? `Selisih potongan keterlambatan (${formatRupiah(amount)}) tercatat untuk kas. Fitur Uang Kas belum terhubung (placeholder).`
          : 'Tidak ada selisih potongan keterlambatan.',
        'info'
      );
      return true;
    }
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
        state.picFeeSelectedKeys = summary.records
          .filter((r) => r.approvalStatus === 'approved' && (r.liveTransfer === 'paid' || r.paymentStatus === 'paid'))
          .map((r) => r.eventGroupId);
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
        state.roomEventGroupTitle = '';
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
    case 'assign-select-folder':
      assignActiveFolder = actionEl.dataset.folderId || '';
      state.roomAssignSearch = '';
      rerenderAssignWidget(actionEl.dataset.scope || 'room');
      return true;
    case 'assign-select-all-folder': {
      const ids = String(actionEl.dataset.picIds || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const mode = actionEl.dataset.mode === 'clear' ? 'clear' : 'select';
      if (mode === 'clear') {
        const removeSet = new Set(ids);
        state.roomAssignDraft = (state.roomAssignDraft || []).filter((x) => !removeSet.has(x.picId));
      } else {
        const existingSet = new Set((state.roomAssignDraft || []).map((x) => x.picId));
        ids.forEach((pid) => {
          if (existingSet.has(pid)) return;
          const picObj = state.pics?.[pid];
          if (!picObj) return;
          const liveRole = getPicDefaultEventRole(picObj, pid);
          state.roomAssignDraft.push({
            picId: pid,
            name: String(picObj.name || pid),
            assigneeRole: liveRole,
            fee: getDefaultFeeForRole(liveRole),
            isExistingRecord: false
          });
          existingSet.add(pid);
        });
      }
      rerenderAssignWidget(actionEl.dataset.scope || 'room');
      return true;
    }
    case 'assign-clear-all':
      state.roomAssignDraft = [];
      rerenderAssignWidget(actionEl.dataset.scope || 'room');
      return true;
    default:
      return false;
  }
}

export {
  applyEventGroupSelectionToRoomModal,
  buildPicFeeList,
  checkAndPerformAutoCheckIn,
  cleanupEventGroupAndAttendanceAfterRoomDelete,
  computeKasLedgerSummary,
  ensureAttendanceSubscribed,
  getEarliestItemStartTime,
  handleAttendanceAction,
  initRoomEventGroupAndAssign,
  loadAssignmentsForEventGroup,
  reactivateEventGroupOnRoomRestore,
  renderAbsensiView,
  renderBsEdufairView,
  renderMemberAttendanceSection,
  renderMemberUangKasSection,
  renderRoomEventGroupAndAssignSection,
  renderUangKasView,
  rerenderAssignWidget,
  resolveAttendanceDisplayStatus,
  saveEventGroupAndAssignments,
  submitDeclineAttendance,
  submitEditEventAssignModal,
  submitEditFeeLateForm,
  submitRenameEventGroup,
  syncEventGroupCompletionOnRoomArchive,
  syncEventGroupStartTimeFromRoom,
  unmountAbsensiView,
  unsubscribeAttendanceData,
  unsubscribeUangKasData,
  updateEditFeeLatePreview
};
