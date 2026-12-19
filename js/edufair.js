// ==================== EDUFAIR MODULE (LIST, BS EDUFAIR, ABSEN EDUFAIR & MEMBER SELF-ATTENDANCE) ====================
import { db, ref, onValue, push, update } from './firebase.js';
import { state } from './state.js';
import {
  isAdminOrMaster,
  isExBphUser,
  canAccessEdufair,
  canManageEdufair,
  canDeleteEdufair,
  canViewAbsenEdufair,
  canSelfAssignEdufair,
  resolveDefaultBankAccountName,
  getActorLabel
} from './permissions.js';
import {
  clampText,
  escapeHtml,
  formatDateReadable,
  formatRupiah,
  openConfirm,
  serverNow,
  showToast,
  todayISO,
  unsubscribeKey
} from './utils.js';

const EDUFAIR_WAGE_PER_HOUR = 10000;
const BREAK_START_MIN = 12 * 60; // 12:00
const BREAK_END_MIN = 13 * 60;   // 13:00

const edufairInFlight = new Set();

const edufairState = {
  subscribed: false,
  loaded: false,
  error: '',
  items: {},
  tab: 'list', // 'list' | 'bs' | 'absen'
  addOpen: false,
  addSchool: '',
  addDate: '',
  addTime: '07:00',
  addTransport: false,
  addTfAmount: '',
  addPicIds: [],
  addPicSearch: '',
  addPicOpen: false,
  editingDetailId: '',
  editingPicsId: '',
  editPicIds: [],
  editPicSearch: '',
  editPicOpen: true,
  editingBsId: '',
  editingTransportId: '',
  editingRealisasiId: '',
  absenStartDate: '',
  absenEndDate: '',
  editingAbsenKey: '', // `${edufairId}__${picId}` (Admin/Master only)
  // Member Request Edufair & Transport Request UI state
  memberReqOpen: false,
  memberReqSchool: '',
  memberReqDate: '',
  memberReqTime: '07:00',
  memberReqTransport: false,
  memberReqTfAmount: '',
  memberReqPicIds: [],
  memberReqPicSearch: '',
  memberReqPicOpen: false,
  memberTransportReqId: ''
};

function sanitizeAmount(val) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(100000000, n);
}

function sanitizeSignedAmount(val) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return 0;
  return Math.max(-100000000, Math.min(100000000, n));
}

function formatSignedRupiah(amount) {
  const n = Math.round(Number(amount || 0));
  if (!Number.isFinite(n) || n === 0) return 'Rp 0';
  return n < 0 ? `-${formatRupiah(Math.abs(n))}` : formatRupiah(n);
}

function parseTimeToMinutes(hhmm) {
  const m = String(hhmm || '').trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function computeDefaultCheckoutTime(departureTime) {
  const startMin = parseTimeToMinutes(departureTime);
  if (startMin === null) return '15:00';
  const target = Math.max(15 * 60, Math.min(23 * 60 + 59, startMin + 120));
  const hh = String(Math.floor(target / 60)).padStart(2, '0');
  const mm = String(target % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function normalizeAssignedPicIds(raw) {
  if (!raw || typeof raw !== 'object') return [];
  if (Array.isArray(raw)) return Array.from(new Set(raw.map((x) => String(x || '').trim()).filter(Boolean)));
  return Object.keys(raw).filter((k) => raw[k] === true);
}

// Priority + Date sorting:
// 1) Pending approval / pending transport / pending realisasi / unpaid deficit first (sorted by date)
// 2) Active / non-clear items next (sorted by date)
// 3) Clear / completed / declined / cancelled items at bottom (sorted by date)
function getEdufairPriorityBucket(item) {
  if (item.status === 'cancelled' || item.approvalStatus === 'declined') return 3;
  if (
    item.approvalStatus === 'pending' ||
    (item.transportRequested && !item.uangTransport) ||
    item.realisasiStatus === 'pending' ||
    (item.bsReturnAmount < 0 && !item.bsDeficitPaid && item.bsStatus !== 'clear')
  ) {
    return 0;
  }
  if (item.bsStatus === 'clear') return 2;
  return 1;
}

function sortEdufairsByDate(list, todayStr = todayISO()) {
  const dateBucketOf = (d) => {
    if (!d) return 3;
    if (d === todayStr) return 0;
    return d > todayStr ? 1 : 2;
  };
  return [...list].sort((a, b) => {
    const pa = getEdufairPriorityBucket(a);
    const pb = getEdufairPriorityBucket(b);
    if (pa !== pb) return pa - pb;
    const da = String(a.date || '');
    const db = String(b.date || '');
    const ba = dateBucketOf(da);
    const bb = dateBucketOf(db);
    if (ba !== bb) return ba - bb;
    if (ba === 1 && da !== db) return da.localeCompare(db); // upcoming asc
    if (ba === 2 && da !== db) return db.localeCompare(da); // past desc (nearest first)
    const ta = String(a.departureTime || '');
    const tb = String(b.departureTime || '');
    if (ta !== tb) return ta.localeCompare(tb);
    return String(a.schoolName || '').localeCompare(String(b.schoolName || ''), 'id');
  });
}

// Wage calculation:
// - Rp 10.000 / hour
// - 12:00 - 13:00 excluded EXCEPT checkIn === 11:00 && checkOut === 14:00 (full 3 hours)
// - 06:00 - 12:00 has 0 overlap with 12:00-13:00, so full 6 hours without deduction
function computeEdufairWage(checkIn, checkOut) {
  const start = parseTimeToMinutes(checkIn);
  const end = parseTimeToMinutes(checkOut);
  if (start === null || end === null || end <= start) {
    return { totalMinutes: 0, breakDeductedMinutes: 0, billableMinutes: 0, nominal: 0 };
  }
  const totalMinutes = end - start;
  const isSpecial11To14 = start === 11 * 60 && end === 14 * 60;
  const overlap = isSpecial11To14
    ? 0
    : Math.max(0, Math.min(end, BREAK_END_MIN) - Math.max(start, BREAK_START_MIN));
  const billableMinutes = Math.max(0, totalMinutes - overlap);
  const nominal = Math.round((billableMinutes / 60) * EDUFAIR_WAGE_PER_HOUR);
  return { totalMinutes, breakDeductedMinutes: overlap, billableMinutes, nominal };
}

function formatDurationHours(minutes) {
  if (!minutes || minutes <= 0) return '0 jam';
  const hrs = minutes / 60;
  return Number.isInteger(hrs) ? `${hrs} jam` : `${hrs.toFixed(1).replace(/\.0$/, '')} jam`;
}

function getNormalizedEdufairs() {
  return Object.entries(edufairState.items || {})
    .filter(([, item]) => item && typeof item === 'object')
    .map(([id, item]) => ({
      id,
      schoolName: String(item.schoolName || 'Sekolah').trim(),
      date: /^\d{4}-\d{2}-\d{2}$/.test(String(item.date || '')) ? String(item.date) : '',
      departureTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(item.departureTime || '')) ? String(item.departureTime) : '',
      assignedPicIds: normalizeAssignedPicIds(item.assignedPicIds),
      status: item.status === 'cancelled' ? 'cancelled' : 'active',
      approvalStatus: item.approvalStatus === 'pending' ? 'pending' : (item.approvalStatus === 'declined' ? 'declined' : 'approved'),
      requestedBy: String(item.requestedBy || '').trim(),
      requestedByPicId: String(item.requestedByPicId || '').trim(),
      uangTransport: item.uangTransport === true,
      transportRequested: item.transportRequested === true,
      transportRequestedAmount: sanitizeAmount(item.transportRequestedAmount ?? 0),
      bsTfAmount: sanitizeAmount(item.bsTfAmount ?? 0),
      bsReturnAmount: sanitizeSignedAmount(item.bsReturnAmount ?? 0),
      bsDeficitPaid: item.bsDeficitPaid === true,
      bsDeficitPaidBy: String(item.bsDeficitPaidBy || '').trim(),
      bsDeficitPaidByUid: String(item.bsDeficitPaidByUid || '').trim(),
      bsDeficitPaidAt: Number(item.bsDeficitPaidAt || 0),
      bsStatus: item.bsStatus === 'clear' ? 'clear' : (item.bsStatus === 'pending' ? 'pending' : 'in_use'),
      bsClearedBy: String(item.bsClearedBy || '').trim(),
      bsClearedAt: Number(item.bsClearedAt || 0),
      bsLocked: item.bsLocked === true || item.bsStatus === 'clear',
      realisasiAmount: sanitizeAmount(item.realisasiAmount ?? 0),
      realisasiStatus: item.realisasiStatus === 'pending' ? 'pending' : (item.realisasiStatus === 'approved' ? 'approved' : 'none'),
      realisasiSubmittedBy: String(item.realisasiSubmittedBy || '').trim(),
      realisasiSubmittedAt: Number(item.realisasiSubmittedAt || 0),
      realisasiApprovedBy: String(item.realisasiApprovedBy || '').trim(),
      attendance: item.attendance && typeof item.attendance === 'object' ? item.attendance : {},
      createdAt: Number(item.createdAt || 0),
      updatedAt: Number(item.updatedAt || 0)
    }));
}

function isEditingInside(el) {
  const active = document.activeElement;
  return Boolean(active && el && el.contains(active) && /^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName));
}

function rerenderActiveEdufairSurfaces() {
  if (state.view === 'bs-edufair') {
    const viewEl = document.getElementById('view-bs-edufair');
    if (isEditingInside(viewEl)) return;
    renderEdufairView();
  } else if (state.view === 'my-edufair') {
    const el = document.getElementById('member-edufair-page-root');
    if (el && state.linkedPicId && !isEditingInside(el)) {
      const pic = state.memberPic || state.pics?.[state.linkedPicId] || { id: state.linkedPicId };
      el.innerHTML = renderMemberEdufairPageInnerHtml(pic);
      bindMemberEdufairPicSearch(el);
    }
  } else if (state.view === 'my-attendance') {
    const el = document.getElementById('member-edufair-att-root');
    if (el && state.linkedPicId && !isEditingInside(el)) {
      const pic = state.memberPic || state.pics?.[state.linkedPicId] || { id: state.linkedPicId };
      el.innerHTML = renderMemberEdufairAttendanceInnerHtml(pic);
    }
  } else if (state.view === 'absensi' && state.absensiTab === 'extra') {
    const el = document.getElementById('bph-edufair-att-root');
    if (el && !isEditingInside(el)) {
      el.innerHTML = renderAbsenEdufairSectionInnerHtml({
        startDate: el.dataset.startDate || '',
        endDate: el.dataset.endDate || ''
      });
    }
  }
}

function ensureEdufairSubscribed() {
  if (!state.user || state.accountStatus === 'deactive' || isExBphUser()) return;
  if (!edufairState.subscribed) {
    edufairState.subscribed = true;
    edufairState.error = '';
    const unsub = onValue(
      ref(db, 'edufairs'),
      (snap) => {
        edufairState.loaded = true;
        edufairState.error = '';
        edufairState.items = snap.exists() ? (snap.val() || {}) : {};
        rerenderActiveEdufairSurfaces();
      },
      (err) => {
        edufairState.loaded = true;
        edufairState.error = err?.message || 'Gagal memuat data Edufair.';
        console.warn('Edufair subscription error:', edufairState.error);
        rerenderActiveEdufairSurfaces();
      }
    );
    state.edufairsUnsub = () => {
      unsub();
      edufairState.subscribed = false;
    };
  }
  // Ensure Member can see active PIC list when picking companion PICs in Request Edufair
  if (!state.picsUnsub && (!state.pics || Object.keys(state.pics).length === 0)) {
    state.picsUnsub = onValue(
      ref(db, 'pics'),
      (snap) => {
        state.pics = snap.exists() ? (snap.val() || {}) : {};
        rerenderActiveEdufairSurfaces();
      },
      () => {}
    );
  }
  if (canViewAbsenEdufair() && !state.edufairPicProfilesUnsub) {
    state.edufairPicProfilesUnsub = onValue(
      ref(db, 'picProfiles'),
      (snap) => {
        const val = snap.exists() ? (snap.val() || {}) : {};
        state.picProfiles = val;
        if (state.picProfilesCache && typeof state.picProfilesCache === 'object') {
          Object.assign(state.picProfilesCache, val);
        }
        if (state.view === 'bs-edufair' && edufairState.tab === 'absen') {
          const viewEl = document.getElementById('view-bs-edufair');
          if (!isEditingInside(viewEl)) renderEdufairView();
        }
      },
      () => {}
    );
  }
}

function resetEdufairState() {
  unsubscribeKey('edufairsUnsub');
  unsubscribeKey('edufairPicProfilesUnsub');
  state.picProfiles = {};
  edufairInFlight.clear();
  edufairState.subscribed = false;
  edufairState.loaded = false;
  edufairState.error = '';
  edufairState.items = {};
  edufairState.tab = 'list';
  edufairState.addOpen = false;
  edufairState.editingDetailId = '';
  edufairState.editingPicsId = '';
  edufairState.editingBsId = '';
  edufairState.editingTransportId = '';
  edufairState.editingAbsenKey = '';
}

function getLatestGenRank(gens) {
  if (!Array.isArray(gens) || gens.length === 0) return -1;
  let maxNum = -1;
  gens.forEach((g) => {
    const m = String(g || '').match(/\d+/);
    if (m) {
      const n = Number(m[0]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  });
  return maxNum;
}

function getActivePicsSorted() {
  return Object.entries(state.pics || {})
    .filter(([, p]) => p && typeof p === 'object' && p.active !== false)
    .map(([id, p]) => {
      const gens = Array.isArray(p.gens) ? p.gens : [];
      return { id, name: String(p.name || id).trim(), gens, genRank: getLatestGenRank(gens) };
    })
    .sort((a, b) => {
      if (b.genRank !== a.genRank) return b.genRank - a.genRank;
      return a.name.localeCompare(b.name, 'id', { sensitivity: 'base' });
    });
}

function renderPicPickerHtml({ prefix, selectedIds, searchQuery }) {
  const pics = getActivePicsSorted();
  const q = String(searchQuery || '').trim().toLowerCase();
  const filtered = q ? pics.filter((p) => p.name.toLowerCase().includes(q)) : pics;
  const selSet = new Set(selectedIds || []);
  const isOpen = prefix === 'add'
    ? Boolean(edufairState.addPicOpen || q)
    : (prefix === 'member-req'
        ? Boolean(edufairState.memberReqPicOpen || q)
        : Boolean(edufairState.editPicOpen || q));
  const selectedPics = pics.filter((p) => selSet.has(p.id));

  return `
    <div class="space-y-2">
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <span class="text-[11px] font-bold uppercase tracking-wider text-slate-400">PIC Berangkat (${selSet.size} dipilih)</span>
        <button type="button" data-action="edufair-toggle-pic-drawer" data-prefix="${escapeHtml(prefix)}"
          class="px-2.5 py-1 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-[11px] font-bold text-slate-200 transition-colors">
          ${isOpen ? 'Tutup Daftar PIC' : '+ Pilih PIC'}
        </button>
      </div>

      ${selectedPics.length > 0 ? `
        <div class="flex flex-wrap gap-1.5">
          ${selectedPics.map((p) => {
            const isSelf = state.linkedPicId && p.id === state.linkedPicId;
            return `
              <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-brand/15 border border-brand/45 text-brand-soft text-[11px] font-bold">
                <span>${escapeHtml(p.name)}${isSelf ? ' (Saya)' : ''}</span>
                <button type="button" data-action="edufair-toggle-pic-pick" data-prefix="${escapeHtml(prefix)}" data-pic-id="${escapeHtml(p.id)}"
                  class="ml-0.5 text-brand-soft/80 hover:text-white leading-none" aria-label="Hapus ${escapeHtml(p.name)}">&times;</button>
              </span>
            `;
          }).join('')}
        </div>
      ` : '<p class="text-[11px] text-slate-500 italic">Belum ada PIC dipilih.</p>'}

      ${isOpen ? `
        <div class="rounded-xl bg-canvas border border-line overflow-hidden">
          <div class="p-2 border-b border-line flex items-center gap-2">
            <input type="text" data-edufair-pic-search="${escapeHtml(prefix)}" value="${escapeHtml(searchQuery || '')}"
              placeholder="Cari nama PIC..."
              class="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-elevated border border-line-strong text-xs text-white focus:border-brand focus:outline-none" />
            <span class="font-mono text-[10px] text-slate-400 shrink-0">${filtered.length} PIC</span>
          </div>
          <div class="max-h-44 overflow-y-auto p-1.5 space-y-1">
            ${filtered.length === 0
              ? '<div class="py-4 text-center text-[11px] text-slate-500">Tidak ada PIC ditemukan.</div>'
              : filtered.map((p) => {
                const active = selSet.has(p.id);
                const isSelf = state.linkedPicId && p.id === state.linkedPicId;
                const genLabel = Array.isArray(p.gens) && p.gens.length ? p.gens[p.gens.length - 1] : '';
                return `
                  <button type="button" data-action="edufair-toggle-pic-pick" data-prefix="${escapeHtml(prefix)}" data-pic-id="${escapeHtml(p.id)}"
                    class="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-left text-xs transition-colors ${
                      active
                        ? 'bg-brand/15 border-brand/50 text-white'
                        : 'bg-transparent border-transparent hover:bg-elevated/70 text-slate-300'
                    }">
                    <span class="flex items-center gap-2 min-w-0">
                      <span class="w-4 h-4 rounded border flex items-center justify-center text-[10px] font-extrabold shrink-0 ${
                        active ? 'bg-brand border-brand text-slate-950' : 'border-line-strong text-transparent'
                      }">✓</span>
                      <span class="truncate font-semibold">${escapeHtml(p.name)}${isSelf ? ' <span class="text-emerald-300">(Saya)</span>' : ''}</span>
                    </span>
                    ${genLabel ? `<span class="text-[10px] font-mono text-slate-400 shrink-0">${escapeHtml(genLabel)}</span>` : ''}
                  </button>
                `;
              }).join('')}
          </div>
        </div>
      ` : ''}
    </div>
  `;
}

function renderBsStatusBadge(st) {
  if (st === 'clear') {
    return '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 border border-emerald-500/40 text-emerald-300">Clear</span>';
  }
  if (st === 'pending') {
    return '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 border border-amber-400/40 text-amber-300">Pending</span>';
  }
  return '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-sky-500/15 border border-sky-500/40 text-sky-300">In Use</span>';
}

// ==================== SUB-PAGE 1: LIST EDUFAIR ====================
function renderListEdufairTabHtml(sortedItems, todayStr) {
  const canManage = canManageEdufair();
  const canDelete = canDeleteEdufair();
  const canSelfAssign = canSelfAssignEdufair();
  const selfPicId = state.linkedPicId || '';

  return `
    <div class="space-y-4">
      ${canManage ? `
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div class="cv-edu-sort-banner order-2 sm:order-1 flex-1 min-w-0">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" class="shrink-0" aria-hidden="true">
              <circle cx="12" cy="12" r="10"></circle>
              <line x1="12" y1="16" x2="12" y2="12"></line>
              <line x1="12" y1="8" x2="12.01" y2="8"></line>
            </svg>
            <span>Urutan otomatis: Hari ini di atas, lanjut tanggal mendatang (urut naik), lalu tanggal lewat (terdekat ke terjauh).</span>
          </div>
          <button type="button" data-action="edufair-toggle-add"
            class="order-1 sm:order-2 w-full sm:w-auto min-h-[40px] sm:min-h-[36px] px-4 py-2 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-xs sm:text-sm font-extrabold inline-flex items-center justify-center gap-1.5 shrink-0 transition-colors">
            ${edufairState.addOpen ? `
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
              <span>Tutup Form</span>
            ` : `
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
              <span class="sm:hidden">Tambah Edufair</span>
              <span class="hidden sm:inline">Add Edufair</span>
            `}
          </button>
        </div>
      ` : `
        <div class="cv-edu-sort-banner">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" class="shrink-0" aria-hidden="true">
            <circle cx="12" cy="12" r="10"></circle>
            <line x1="12" y1="16" x2="12" y2="12"></line>
            <line x1="12" y1="8" x2="12.01" y2="8"></line>
          </svg>
          <span>Klik <strong>Assign Saya</strong> pada jadwal Edufair yang Anda ikuti.</span>
        </div>
      `}

      ${canManage && edufairState.addOpen ? `
        <div class="bg-surface border border-brand/40 rounded-2xl p-4 sm:p-5 space-y-4">
          <div class="flex items-center justify-between gap-2">
            <h2 class="text-sm sm:text-base font-extrabold text-white">Tambah Jadwal Edufair</h2>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <div class="sm:col-span-1">
              <label for="edufair-add-school" class="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">Nama Sekolah</label>
              <input id="edufair-add-school" type="text" maxlength="160" value="${escapeHtml(edufairState.addSchool)}" placeholder="Misal: SMA Kolese Kanisius"
                class="w-full px-3 py-2 rounded-lg bg-canvas border border-line-strong text-white focus:border-brand focus:outline-none" />
            </div>
            <div>
              <label for="edufair-add-date" class="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">Tanggal</label>
              <input id="edufair-add-date" type="date" value="${escapeHtml(edufairState.addDate || todayStr)}"
                class="w-full px-3 py-2 rounded-lg bg-canvas border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
            </div>
            <div>
              <label for="edufair-add-time" class="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">Jam Berangkat</label>
              <input id="edufair-add-time" type="time" value="${escapeHtml(edufairState.addTime || '07:00')}"
                class="w-full px-3 py-2 rounded-lg bg-canvas border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
            </div>
          </div>

          ${renderPicPickerHtml({ prefix: 'add', selectedIds: edufairState.addPicIds, searchQuery: edufairState.addPicSearch })}

          <div class="p-3.5 rounded-xl bg-canvas border border-line flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div class="flex items-center gap-3">
              <button type="button" role="switch" aria-checked="${edufairState.addTransport ? 'true' : 'false'}"
                data-action="edufair-toggle-add-transport"
                class="relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors ${
                  edufairState.addTransport ? 'cv-edu-switch-on' : 'bg-elevated border-line-strong'
                }">
                <span class="inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                  edufairState.addTransport ? 'translate-x-5' : 'translate-x-1'
                }"></span>
              </button>
              <div>
                <div class="text-xs font-bold text-white">Uang Transport</div>
                <div class="text-[11px] text-slate-400">Aktifkan jika ada transfer BS transport untuk Edufair ini.</div>
              </div>
            </div>
            ${edufairState.addTransport ? `
              <div class="w-full sm:w-56">
                <label for="edufair-add-tf" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Nominal Transfer (Rp)</label>
                <input id="edufair-add-tf" type="number" min="0" step="1000" value="${escapeHtml(edufairState.addTfAmount)}" placeholder="Contoh: 200000"
                  class="w-full px-3 py-1.5 rounded-lg bg-surface border border-line-strong font-mono text-xs text-white focus:border-brand focus:outline-none" />
              </div>
            ` : ''}
          </div>

          <div class="flex items-center justify-end gap-2">
            <button type="button" data-action="edufair-toggle-add"
              class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-xs font-bold text-slate-200">
              Batal
            </button>
            <button type="button" data-action="edufair-save-new"
              class="px-5 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold">
              Simpan Edufair
            </button>
          </div>
        </div>
      ` : ''}

      <div class="space-y-3">
        ${edufairState.error
          ? `<div class="bg-surface border border-red-500/40 rounded-2xl p-6 text-center text-sm text-red-300">Gagal memuat jadwal Edufair: ${escapeHtml(edufairState.error)}</div>`
          : !edufairState.loaded
          ? '<div class="bg-surface border border-line rounded-2xl p-8 text-center text-sm text-slate-400">Memuat jadwal Edufair...</div>'
          : sortedItems.length === 0
          ? '<div class="bg-surface border border-line rounded-2xl p-8 text-center text-sm text-slate-400">Belum ada jadwal Edufair tercatat.</div>'
          : sortedItems.map((item) => {
            const isToday = item.date === todayStr;
            const isCancelled = item.status === 'cancelled';
            const isReqPending = item.approvalStatus === 'pending';
            const isReqDeclined = item.approvalStatus === 'declined';
            const isAdm = isAdminOrMaster();
            const isClearLocked = item.bsStatus === 'clear' && !isAdm;
            const isRealisasiApproved = item.realisasiStatus === 'approved';
            const canEditItem = canManage && !isCancelled && !isReqDeclined && !isClearLocked;
            const canEditRealisasiInList = canEditItem && (!isRealisasiApproved || isAdm);
            const isSelfAssigned = selfPicId && item.assignedPicIds.includes(selfPicId);
            const hasSelfSubmittedAbsen = Boolean(selfPicId && item.attendance?.[selfPicId]?.checkIn);
            const isEditingDetail = canEditItem && edufairState.editingDetailId === item.id;
            const isEditingPics = canEditItem && edufairState.editingPicsId === item.id;
            const isEditingReturn = canEditRealisasiInList && edufairState.editingBsId === item.id;
            const isEditingTransportTf = canEditItem && edufairState.editingTransportId === item.id;
            const isEditingRealisasi = canEditItem && edufairState.editingRealisasiId === item.id;
            const picChips = item.assignedPicIds.map((pid) => {
              const name = String(state.pics?.[pid]?.name || pid);
              const isMe = pid === selfPicId;
              return `<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
                isMe
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : 'bg-canvas border-line text-slate-200'
              }">${escapeHtml(name)}</span>`;
            }).join('');

            const hasDeficit = item.uangTransport && item.bsReturnAmount < 0;
            const deficitAmt = hasDeficit ? Math.abs(item.bsReturnAmount) : 0;
            const showFinStrip = Boolean(item.uangTransport || item.realisasiStatus === 'approved');
            const tfText = item.uangTransport ? formatRupiah(item.bsTfAmount) : '-';
            const realText = item.realisasiStatus === 'approved' ? formatRupiah(item.realisasiAmount) : '-';
            const sisaText = item.uangTransport ? formatSignedRupiah(item.bsReturnAmount) : '-';
            const sisaClass = hasDeficit ? (item.bsDeficitPaid ? 'is-realisasi' : 'is-deficit') : '';
            const hasMenu = Boolean(canEditItem || (canManage && !isClearLocked && !isReqPending && !isReqDeclined) || canDelete);

            const switchHtml = (canEditItem && !isReqPending) ? `
              <label class="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg bg-canvas border border-line text-[11px] font-bold text-slate-200 cursor-pointer shrink-0">
                <span class="whitespace-nowrap">Uang Transport</span>
                <button type="button" role="switch" aria-checked="${item.uangTransport ? 'true' : 'false'}"
                  data-action="edufair-toggle-transport" data-id="${escapeHtml(item.id)}"
                  class="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                    item.uangTransport ? 'cv-edu-switch-on' : 'bg-elevated border-line-strong'
                  }">
                  <span class="inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform ${
                    item.uangTransport ? 'translate-x-4' : 'translate-x-0.5'
                  }"></span>
                </button>
              </label>
            ` : '';

            return `
              <div class="bg-surface border ${isCancelled || isReqDeclined ? 'border-red-500/35 opacity-75' : (isReqPending ? 'border-amber-400/55' : (hasDeficit && !item.bsDeficitPaid ? 'border-red-500/50' : (isToday ? 'border-brand/50' : 'border-line')))} rounded-2xl p-4 sm:p-5 space-y-3">
                <div class="cv-edu-card-grid">
                  <!-- Left Column: School, Badges, Meta & PICs -->
                  <div class="min-w-0 space-y-2">
                    <div class="flex items-start justify-between gap-2">
                      <div class="min-w-0 space-y-1.5">
                        <div class="flex items-center gap-2 flex-wrap">
                          <h3 class="text-base sm:text-lg font-semibold leading-snug ${isCancelled || isReqDeclined ? 'line-through text-slate-400' : 'text-white'}">${escapeHtml(item.schoolName)}</h3>
                          ${isReqPending ? '<span class="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/45 text-amber-300 text-[10px] font-extrabold uppercase">Menunggu Approval</span>' : ''}
                          ${isReqDeclined ? '<span class="px-2 py-0.5 rounded-full bg-red-500/15 border border-red-500/40 text-red-300 text-[10px] font-extrabold uppercase">Declined</span>' : ''}
                          ${!isReqPending && !isReqDeclined && isToday && !isCancelled ? '<span class="px-2 py-0.5 rounded-full bg-brand/20 border border-brand/50 text-brand-soft text-[10px] font-extrabold uppercase">Hari Ini</span>' : ''}
                          ${isCancelled ? '<span class="px-2 py-0.5 rounded-full bg-red-500/15 border border-red-500/40 text-red-300 text-[10px] font-extrabold uppercase">Cancel</span>' : ''}
                          ${item.transportRequested && !item.uangTransport && !isCancelled && !isReqDeclined ? `<span class="px-2 py-0.5 rounded-full bg-sky-500/15 border border-sky-400/45 text-sky-300 text-[10px] font-extrabold uppercase">Request Transport${item.transportRequestedAmount > 0 ? `: ${escapeHtml(formatRupiah(item.transportRequestedAmount))}` : ''}</span>` : ''}
                          ${item.realisasiStatus === 'pending' && !isCancelled ? `<span class="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/45 text-amber-300 text-[10px] font-extrabold uppercase">Realisasi Menunggu Approval (${escapeHtml(formatRupiah(item.realisasiAmount))})</span>` : ''}
                          ${hasDeficit && !isCancelled ? (
                            item.bsDeficitPaid
                              ? `<span class="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-extrabold uppercase">Kekurangan Ditransfer (${escapeHtml(formatRupiah(deficitAmt))})${item.bsDeficitPaidBy ? ` • ${escapeHtml(item.bsDeficitPaidBy)}` : ''}</span>`
                              : `<span class="px-2 py-0.5 rounded-full bg-red-500/15 border border-red-500/45 text-red-300 text-[10px] font-extrabold uppercase">Kurang ke PIC: ${escapeHtml(formatRupiah(deficitAmt))} (Belum Ditransfer)</span>`
                          ) : ''}
                          ${item.bsStatus === 'clear' ? '<span class="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-extrabold uppercase">Clear • Terkunci</span>' : ''}
                        </div>
                      </div>
                      ${switchHtml ? `<div class="lg:hidden">${switchHtml}</div>` : ''}
                    </div>

                    <div class="text-xs text-slate-400 flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span class="inline-flex items-center gap-1 tabular-nums">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="shrink-0 opacity-80" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>
                        <strong class="text-slate-200">${escapeHtml(item.date ? formatDateReadable(item.date) : '-')}</strong>
                      </span>
                      <span class="inline-flex items-center gap-1 tabular-nums">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="shrink-0 opacity-80" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>
                        <strong class="text-slate-200">${escapeHtml(item.departureTime || '-')}</strong>
                      </span>
                      ${item.requestedBy ? `
                        <span class="inline-flex items-center gap-1">
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="shrink-0 opacity-80" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>
                          <span class="hidden sm:inline">Request oleh:</span><span class="sm:hidden">Request:</span> <strong class="text-slate-200">${escapeHtml(item.requestedBy)}</strong>
                        </span>
                      ` : ''}
                    </div>

                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="text-[11px] font-semibold text-slate-400">PIC:</span>
                      ${picChips || '<span class="text-[11px] text-slate-500 italic">Belum ada PIC</span>'}
                    </div>
                  </div>

                  <!-- Center Column: 3 Equal Financial Stat Boxes -->
                  <div class="min-w-0">
                    ${showFinStrip ? `
                      <div class="cv-edu-fin-strip">
                        <div class="cv-edu-stat-box">
                          <div class="cv-edu-stat-label">TF Transport</div>
                          <div class="cv-edu-stat-val">${escapeHtml(tfText)}</div>
                        </div>
                        <div class="cv-edu-stat-box">
                          <div class="cv-edu-stat-label">Realisasi</div>
                          <div class="cv-edu-stat-val ${item.realisasiStatus === 'approved' ? 'is-realisasi' : ''}">${escapeHtml(realText)}</div>
                        </div>
                        <div class="cv-edu-stat-box">
                          <div class="cv-edu-stat-label">Sisa / Balik</div>
                          <div class="cv-edu-stat-val ${sisaClass}">${escapeHtml(sisaText)}</div>
                        </div>
                      </div>
                    ` : `
                      <div class="hidden lg:block text-xs text-slate-500 italic text-center">Tanpa Uang Transport</div>
                    `}
                  </div>

                  <!-- Right Column: Toggle (desktop) + Action Row -->
                  <div class="flex flex-col lg:items-end gap-2 shrink-0">
                    ${switchHtml ? `<div class="hidden lg:flex justify-end">${switchHtml}</div>` : ''}

                    <div class="cv-edu-actions-footer lg:justify-end">
                      ${canManage && isReqPending && !isCancelled ? `
                        <button type="button" data-action="edufair-approve-request" data-id="${escapeHtml(item.id)}"
                          class="cv-edu-sec-btn px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-[11px] font-extrabold transition-colors inline-flex items-center">
                          Approve
                        </button>
                        <button type="button" data-action="edufair-decline-request" data-id="${escapeHtml(item.id)}"
                          class="cv-edu-sec-btn px-3 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 border border-red-500/40 text-red-300 text-[11px] font-bold transition-colors inline-flex items-center">
                          Decline
                        </button>
                      ` : ''}

                      ${canEditItem && !isReqPending && item.transportRequested && !item.uangTransport ? `
                        <button type="button" data-action="edufair-approve-transport" data-id="${escapeHtml(item.id)}"
                          class="cv-edu-sec-btn px-2.5 py-1.5 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-[11px] font-extrabold transition-colors inline-flex items-center">
                          Approve Transport
                        </button>
                      ` : ''}

                      ${canEditItem && item.realisasiStatus === 'pending' ? `
                        <button type="button" data-action="edufair-toggle-realisasi-edit" data-id="${escapeHtml(item.id)}"
                          class="cv-edu-sec-btn px-2.5 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/45 text-amber-300 text-[11px] font-bold transition-colors inline-flex items-center">
                          ${isEditingRealisasi ? 'Tutup Realisasi' : 'Review Realisasi'}
                        </button>
                      ` : ''}

                      ${canEditItem && hasDeficit && !item.bsDeficitPaid ? `
                        <button type="button" data-action="edufair-confirm-deficit-paid" data-id="${escapeHtml(item.id)}"
                          class="cv-edu-sec-btn px-2.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-[11px] font-extrabold transition-colors inline-flex items-center">
                          Konfirmasi Transfer Kurang
                        </button>
                      ` : ''}

                      ${canSelfAssign && !isCancelled && !isReqPending && !isReqDeclined ? (
                        hasSelfSubmittedAbsen
                          ? '<span class="px-2.5 py-1.5 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[11px] font-bold inline-flex items-center">✓ Sudah Absen</span>'
                          : `<button type="button" data-action="edufair-self-assign" data-id="${escapeHtml(item.id)}"
                              class="cv-edu-sec-btn px-2.5 py-1.5 rounded-lg border text-[11px] font-bold transition-colors inline-flex items-center ${
                                isSelfAssigned
                                  ? 'bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-500/40 text-emerald-300'
                                  : 'bg-brand/15 hover:bg-brand/25 border-brand/50 text-brand-soft'
                              }">
                              ${isSelfAssigned ? '✓ Ter-assign (Batal)' : '+ Assign Saya'}
                            </button>`
                      ) : ''}

                      ${canEditItem ? `
                        <button type="button" data-action="edufair-toggle-pic-edit" data-id="${escapeHtml(item.id)}"
                          class="cv-edu-sec-btn px-2.5 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-[11px] font-bold text-slate-200 inline-flex items-center whitespace-nowrap">
                          ${isEditingPics ? 'Tutup PIC' : 'Atur PIC'}
                        </button>
                      ` : ''}

                      ${canEditRealisasiInList && !isReqPending && item.uangTransport ? `
                        <button type="button" data-action="edufair-toggle-bs-edit" data-id="${escapeHtml(item.id)}"
                          class="cv-edu-sec-btn px-2.5 py-1.5 rounded-lg border text-[11px] font-bold transition-colors inline-flex items-center whitespace-nowrap ${
                            isEditingReturn
                              ? 'bg-brand/20 border-brand/50 text-brand-soft'
                              : 'bg-sky-500/15 hover:bg-sky-500/25 border-sky-500/40 text-sky-300'
                          }">
                          ${isEditingReturn ? 'Tutup' : (isRealisasiApproved ? 'Edit Realisasi (Admin)' : 'Realisasi')}
                        </button>
                      ` : ''}

                      ${hasMenu ? `
                        <details class="camvis-row-menu relative inline-block text-left shrink-0">
                          <summary aria-label="Menu Aksi Edufair" class="px-2.5 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-[11px] font-bold text-slate-200 select-none inline-flex items-center gap-1">
                            <span>&#8943;</span>
                          </summary>
                          <div class="camvis-row-menu-pop flex flex-col gap-1">
                            ${canEditItem ? `
                              <button type="button" data-action="edufair-toggle-detail-edit" data-id="${escapeHtml(item.id)}"
                                class="w-full text-left px-2.5 py-2 rounded-lg text-xs font-bold text-slate-200 transition-colors">
                                ${isEditingDetail ? 'Tutup Edit' : 'Edit Jadwal'}
                              </button>
                            ` : ''}
                            ${canManage && !isClearLocked && !isReqPending && !isReqDeclined ? `
                              <button type="button" data-action="edufair-toggle-cancel" data-id="${escapeHtml(item.id)}"
                                class="w-full text-left px-2.5 py-2 rounded-lg text-xs font-bold transition-colors ${
                                  isCancelled
                                    ? 'text-emerald-300 hover:bg-emerald-500/15'
                                    : 'text-amber-300 hover:bg-amber-500/15'
                                }">
                                ${isCancelled ? 'Aktifkan' : 'Cancel'}
                              </button>
                            ` : ''}
                            ${canDelete ? `
                              <button type="button" data-action="edufair-delete" data-id="${escapeHtml(item.id)}"
                                class="w-full text-left px-2.5 py-2 rounded-lg text-xs font-bold text-red-300 hover:bg-red-500/15 transition-colors">
                                Hapus
                              </button>
                            ` : ''}
                          </div>
                        </details>
                      ` : ''}
                    </div>
                  </div>
                </div>

                ${isEditingRealisasi ? `
                  <div class="p-3 rounded-xl bg-canvas border border-amber-400/50 flex flex-col sm:flex-row sm:items-end gap-2 text-xs">
                    <div class="flex-1">
                      <label for="edufair-realisasi-review-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-amber-300 mb-1">
                        Koreksi / Approve Nominal Realisasi PIC (Rp) — diajukan oleh ${escapeHtml(item.realisasiSubmittedBy || 'PIC')}
                      </label>
                      <input id="edufair-realisasi-review-${escapeHtml(item.id)}" type="number" min="0" step="1000" value="${item.realisasiAmount}"
                        class="w-full px-3 py-1.5 rounded-lg bg-elevated border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
                    </div>
                    <div class="flex items-center gap-1.5">
                      <button type="button" data-action="edufair-approve-realisasi" data-id="${escapeHtml(item.id)}"
                        class="px-3.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold">
                        Approve Realisasi
                      </button>
                      <button type="button" data-action="edufair-close-inline"
                        class="px-3 py-1.5 rounded-lg bg-elevated border border-line-strong font-bold text-slate-300">
                        Batal
                      </button>
                    </div>
                  </div>
                ` : ''}

                ${isEditingDetail ? `
                  <div class="p-3 rounded-xl bg-canvas border border-brand/40 grid grid-cols-1 sm:grid-cols-4 gap-2 items-end text-xs">
                    <div class="sm:col-span-2">
                      <label for="edufair-edit-school-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Nama Sekolah</label>
                      <input id="edufair-edit-school-${escapeHtml(item.id)}" type="text" value="${escapeHtml(item.schoolName)}" maxlength="160"
                        class="w-full px-2.5 py-1.5 rounded-lg bg-elevated border border-line-strong text-white focus:border-brand focus:outline-none" />
                    </div>
                    <div>
                      <label for="edufair-edit-date-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Tanggal</label>
                      <input id="edufair-edit-date-${escapeHtml(item.id)}" type="date" value="${escapeHtml(item.date)}"
                        class="w-full px-2.5 py-1.5 rounded-lg bg-elevated border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
                    </div>
                    <div class="flex items-end gap-1.5">
                      <div class="flex-1 min-w-0">
                        <label for="edufair-edit-time-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Berangkat</label>
                        <input id="edufair-edit-time-${escapeHtml(item.id)}" type="time" value="${escapeHtml(item.departureTime || '07:00')}"
                          class="w-full px-2 py-1.5 rounded-lg bg-elevated border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
                      </div>
                      <button type="button" data-action="edufair-save-detail" data-id="${escapeHtml(item.id)}"
                        class="px-3 py-1.5 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 font-extrabold shrink-0">
                        Simpan
                      </button>
                      <button type="button" data-action="edufair-close-inline"
                        class="px-2.5 py-1.5 rounded-lg bg-elevated border border-line-strong font-bold text-slate-300 shrink-0">
                        Batal
                      </button>
                    </div>
                  </div>
                ` : ''}

                ${isEditingTransportTf ? `
                  <div class="p-3 rounded-xl bg-canvas border border-brand/40 flex flex-col sm:flex-row sm:items-end gap-2 text-xs">
                    <div class="flex-1">
                      <label for="edufair-tf-input-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Nominal Transfer Transport (Rp)</label>
                      <input id="edufair-tf-input-${escapeHtml(item.id)}" type="number" min="0" step="1000" value="${item.bsTfAmount > 0 ? item.bsTfAmount : (item.transportRequestedAmount > 0 ? item.transportRequestedAmount : '')}" placeholder="Masukkan Nominal Transfer"
                        class="w-full px-3 py-1.5 rounded-lg bg-elevated border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
                    </div>
                    <div class="flex items-center gap-1.5">
                      <button type="button" data-action="edufair-save-transport-tf" data-id="${escapeHtml(item.id)}"
                        class="px-3.5 py-1.5 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 font-extrabold">
                        Simpan TF
                      </button>
                      <button type="button" data-action="edufair-close-inline"
                        class="px-3 py-1.5 rounded-lg bg-elevated border border-line-strong font-bold text-slate-300">
                        Batal
                      </button>
                    </div>
                  </div>
                ` : ''}

                ${isEditingReturn ? `
                  <div class="p-3 rounded-xl bg-canvas border border-line grid grid-cols-1 sm:grid-cols-3 gap-2 items-end text-xs">
                    <div>
                      <label for="edufair-bs-tf-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Nominal Transfer (Rp)</label>
                      <input id="edufair-bs-tf-${escapeHtml(item.id)}" type="number" min="0" step="1000" value="${item.bsTfAmount > 0 ? item.bsTfAmount : ''}"
                        class="w-full px-2.5 py-1.5 rounded-lg bg-elevated border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
                    </div>
                    <div>
                      <label for="edufair-bs-realisasi-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Realisasi (Rp) <span class="font-normal text-slate-500">• Balik otomatis</span></label>
                      <input id="edufair-bs-realisasi-${escapeHtml(item.id)}" type="number" min="0" step="1000" value="${item.realisasiAmount > 0 ? item.realisasiAmount : (item.bsReturnAmount !== 0 ? Math.max(0, item.bsTfAmount - item.bsReturnAmount) : '')}" placeholder="Masukkan Nominal Realisasi"
                        class="w-full px-2.5 py-1.5 rounded-lg bg-elevated border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
                    </div>
                    <div class="flex items-center gap-1.5">
                      <button type="button" data-action="edufair-save-bs" data-id="${escapeHtml(item.id)}" data-from="list"
                        class="flex-1 px-3 py-1.5 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 font-extrabold">
                        Simpan Realisasi
                      </button>
                      <button type="button" data-action="edufair-toggle-bs-edit" data-id="${escapeHtml(item.id)}"
                        class="px-2.5 py-1.5 rounded-lg bg-elevated border border-line-strong font-bold text-slate-300">
                        Batal
                      </button>
                    </div>
                  </div>
                ` : ''}

                ${isEditingPics ? `
                  <div class="p-3 rounded-xl bg-canvas border border-line space-y-2.5">
                    ${renderPicPickerHtml({ prefix: 'edit', selectedIds: edufairState.editPicIds, searchQuery: edufairState.editPicSearch })}
                    <div class="flex justify-end gap-1.5">
                      <button type="button" data-action="edufair-toggle-pic-edit" data-id="${escapeHtml(item.id)}"
                        class="px-3 py-1.5 rounded-lg bg-elevated border border-line-strong text-xs font-bold text-slate-300">
                        Batal
                      </button>
                      <button type="button" data-action="edufair-save-pics" data-id="${escapeHtml(item.id)}"
                        class="px-4 py-1.5 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold">
                        Simpan PIC
                      </button>
                    </div>
                  </div>
                ` : ''}
              </div>
            `;
          }).join('')}
      </div>
    </div>
  `;
}

// ==================== SUB-PAGE 2: BS EDUFAIR ====================
function computeBsApprovedTerpakai(item) {
  // Unapproved realisasi MUST NOT be summed into BS Edufair total
  if (item.realisasiStatus === 'pending') return 0;
  if (item.realisasiStatus === 'approved') return item.realisasiAmount;
  return Math.max(0, item.bsTfAmount - item.bsReturnAmount);
}

function renderBsEdufairTabHtml(sortedItems) {
  const canManage = canManageEdufair();
  const isAdm = isAdminOrMaster();
  const bsItems = sortedItems.filter((item) => item.uangTransport && item.status !== 'cancelled' && item.approvalStatus === 'approved');
  const pendingOrInUse = bsItems.filter((item) => item.bsStatus !== 'clear');
  const totalTerpakaiPending = pendingOrInUse.reduce((sum, item) => sum + computeBsApprovedTerpakai(item), 0);
  const inUseCount = bsItems.filter((i) => i.bsStatus === 'in_use').length;
  const pendingCount = bsItems.filter((i) => i.bsStatus === 'pending').length;
  const clearCount = bsItems.filter((i) => i.bsStatus === 'clear').length;
  const unapprovedRealisasiCount = pendingOrInUse.filter((i) => i.realisasiStatus === 'pending').length;
  const unpaidDeficitCount = pendingOrInUse.filter((i) => i.bsReturnAmount < 0 && !i.bsDeficitPaid).length;

  return `
    <div class="space-y-4">
      <div class="bg-surface border border-line rounded-2xl p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div class="text-[11px] font-bold uppercase tracking-wider text-slate-400">Total Nominal Terpakai Pending</div>
          <div class="font-mono text-2xl sm:text-3xl font-extrabold ${totalTerpakaiPending > 0 ? 'text-amber-300' : 'text-emerald-300'} mt-0.5 tabular-nums">
            ${escapeHtml(formatRupiah(totalTerpakaiPending))}
          </div>
          <div class="text-[11px] text-slate-400 mt-1">
            Akumulasi nominal terpakai yang belum di-Clear (${pendingOrInUse.length} item aktif)${unapprovedRealisasiCount > 0 ? ` • <span class="text-amber-300 font-semibold">${unapprovedRealisasiCount} realisasi menunggu approval (belum dijumlahkan)</span>` : ''}
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <span class="px-2.5 py-1 rounded-lg bg-sky-500/15 border border-sky-500/40 text-sky-300 font-bold">In Use: ${inUseCount}</span>
          <span class="px-2.5 py-1 rounded-lg bg-amber-500/15 border border-amber-400/40 text-amber-300 font-bold">Pending: ${pendingCount}</span>
          <span class="px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-bold">Clear: ${clearCount}</span>
          ${unpaidDeficitCount > 0 ? `<span class="px-2.5 py-1 rounded-lg bg-red-500/15 border border-red-500/45 text-red-300 font-bold">Kurang ke PIC: ${unpaidDeficitCount}</span>` : ''}
        </div>
      </div>

      <div class="space-y-3">
        ${bsItems.length === 0
          ? '<div class="bg-surface border border-line rounded-2xl p-8 text-center text-sm text-slate-400">Belum ada Edufair dengan Uang Transport aktif. Aktifkan switch Uang Transport di tab List Edufair.</div>'
          : bsItems.map((item) => {
            const isClear = item.bsStatus === 'clear';
            const isRealisasiPending = item.realisasiStatus === 'pending';
            const isRealisasiApproved = item.realisasiStatus === 'approved';
            const hasDeficit = item.bsReturnAmount < 0;
            const deficitAmt = hasDeficit ? Math.abs(item.bsReturnAmount) : 0;
            const isDeficitUnpaid = hasDeficit && !item.bsDeficitPaid;
            const canEditThisBs = canManage && (!isClear || isAdm);
            const canEditNominal = canEditThisBs && (!isRealisasiApproved || isAdm);
            const terpakai = computeBsApprovedTerpakai(item);
            const isEditing = canEditNominal && edufairState.editingBsId === item.id;
            const isEditingRealisasi = canEditThisBs && isRealisasiPending && edufairState.editingRealisasiId === item.id;
            const defaultStatus = item.bsStatus === 'in_use' ? 'pending' : item.bsStatus;

            return `
              <div class="bg-surface border ${isDeficitUnpaid ? 'border-red-500/50' : (isClear ? 'border-emerald-500/30' : (isRealisasiPending ? 'border-amber-400/50' : 'border-line'))} rounded-2xl p-4 sm:p-5 space-y-3">
                <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                  <div class="min-w-0">
                    <div class="flex items-center gap-2 flex-wrap">
                      <h3 class="text-sm sm:text-base font-extrabold text-white">${escapeHtml(item.schoolName)}</h3>
                      ${renderBsStatusBadge(item.bsStatus)}
                      ${isRealisasiPending ? `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 border border-amber-400/40 text-amber-300">Realisasi Pending Approval (${escapeHtml(formatRupiah(item.realisasiAmount))})</span>` : ''}
                      ${isRealisasiApproved && !isClear ? '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 border border-emerald-500/35 text-emerald-300">Realisasi Approved • Terkunci</span>' : ''}
                      ${hasDeficit
                        ? (item.bsDeficitPaid
                            ? `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 border border-emerald-500/35 text-emerald-300">Kekurangan Ditransfer (${escapeHtml(formatRupiah(deficitAmt))})</span>`
                            : `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-red-500/15 border border-red-500/45 text-red-300">Kurang ke PIC: ${escapeHtml(formatRupiah(deficitAmt))} (Belum Ditransfer)</span>`)
                        : ''
                      }
                    </div>
                    <div class="text-[11px] text-slate-400 font-mono mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5">
                      <span>${escapeHtml(item.date ? formatDateReadable(item.date) : '-')} • Berangkat ${escapeHtml(item.departureTime || '-')}</span>
                      ${hasDeficit && item.bsDeficitPaid && item.bsDeficitPaidBy ? `<span class="font-sans text-emerald-300 font-semibold">• Kekurangan ditransfer oleh ${escapeHtml(item.bsDeficitPaidBy)}</span>` : ''}
                      ${isClear && item.bsClearedBy ? `<span class="font-sans text-emerald-300 font-semibold">• Di-Clear oleh ${escapeHtml(item.bsClearedBy)}</span>` : ''}
                    </div>
                  </div>
                  ${canEditThisBs ? `
                    <div class="flex flex-wrap items-center gap-1.5 shrink-0">
                      ${isDeficitUnpaid ? `
                        <button type="button" data-action="edufair-confirm-deficit-paid" data-id="${escapeHtml(item.id)}"
                          class="px-2.5 py-1.5 rounded-lg bg-red-500/20 hover:bg-red-500/30 border border-red-500/45 text-red-300 text-[11px] font-extrabold transition-colors">
                          Konfirmasi Transfer Kurang
                        </button>
                      ` : ''}
                      ${isRealisasiPending ? `
                        <button type="button" data-action="edufair-toggle-realisasi-edit" data-id="${escapeHtml(item.id)}"
                          class="px-2.5 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/45 text-amber-300 text-[11px] font-bold transition-colors">
                          ${isEditingRealisasi ? 'Tutup' : 'Approve / Edit Realisasi'}
                        </button>
                      ` : ''}
                      ${canEditNominal ? `
                        <button type="button" data-action="edufair-toggle-bs-edit" data-id="${escapeHtml(item.id)}"
                          class="px-2.5 py-1.5 rounded-lg border text-[11px] font-bold transition-colors ${
                            isEditing
                              ? 'bg-brand/20 border-brand/50 text-brand-soft'
                              : 'bg-sky-500/15 hover:bg-sky-500/25 border-sky-500/40 text-sky-300'
                          }">
                          ${isEditing ? 'Tutup' : (isRealisasiApproved ? 'Edit Realisasi (Admin)' : 'Realisasi')}
                        </button>
                      ` : ''}
                      ${(!isClear || isAdm) ? `
                        <button type="button" data-action="edufair-bs-clear" data-id="${escapeHtml(item.id)}" data-next-status="${isClear ? 'pending' : 'clear'}"
                          class="px-3 py-1.5 rounded-lg border text-[11px] font-extrabold transition-colors ${
                            isClear
                              ? 'bg-elevated hover:bg-slate-700 border-line-strong text-slate-200'
                              : (isDeficitUnpaid
                                  ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300/60 cursor-not-allowed'
                                  : 'bg-emerald-500/20 hover:bg-emerald-500/30 border-emerald-500/40 text-emerald-300')
                          }">
                          ${isClear ? 'Set Pending (Admin)' : 'Clear'}
                        </button>
                      ` : ''}
                    </div>
                  ` : (isClear && canManage ? '<span class="px-2.5 py-1 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-[11px] font-bold">Terkunci (Hanya Admin/Master)</span>' : '')}
                </div>

                ${isEditingRealisasi ? `
                  <div class="p-3 rounded-xl bg-canvas border border-amber-400/50 flex flex-col sm:flex-row sm:items-end gap-2 text-xs">
                    <div class="flex-1">
                      <label for="edufair-realisasi-review-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-amber-300 mb-1">
                        Koreksi / Approve Nominal Realisasi PIC (Rp) — oleh ${escapeHtml(item.realisasiSubmittedBy || 'PIC')}
                      </label>
                      <input id="edufair-realisasi-review-${escapeHtml(item.id)}" type="number" min="0" step="1000" value="${item.realisasiAmount}"
                        class="w-full px-3 py-1.5 rounded-lg bg-surface border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
                    </div>
                    <div class="flex items-center gap-1.5">
                      <button type="button" data-action="edufair-approve-realisasi" data-id="${escapeHtml(item.id)}"
                        class="px-3.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold">
                        Approve Realisasi
                      </button>
                      <button type="button" data-action="edufair-close-inline"
                        class="px-3 py-1.5 rounded-lg bg-elevated border border-line-strong font-bold text-slate-300">
                        Batal
                      </button>
                    </div>
                  </div>
                ` : ''}

                <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div class="rounded-xl bg-canvas border border-line p-3">
                    <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Di-transfer</div>
                    <div class="font-mono text-sm sm:text-base font-bold text-slate-200 mt-0.5 tabular-nums">${escapeHtml(formatRupiah(item.bsTfAmount))}</div>
                  </div>
                  <div class="rounded-xl bg-canvas border ${isDeficitUnpaid ? 'border-red-500/45' : 'border-line'} p-3">
                    <div class="text-[10px] font-bold uppercase tracking-wider ${hasDeficit ? (item.bsDeficitPaid ? 'text-emerald-300' : 'text-red-300') : 'text-slate-400'}">
                      ${hasDeficit ? (item.bsDeficitPaid ? 'Nominal Balik (Kurang Lunas)' : 'Nominal Balik (Kurang ke PIC)') : 'Nominal Balik (Otomatis)'}
                    </div>
                    <div class="font-mono text-sm sm:text-base font-bold ${hasDeficit ? (item.bsDeficitPaid ? 'text-emerald-300' : 'text-red-300') : (item.bsReturnAmount > 0 ? 'text-emerald-300' : 'text-slate-300')} mt-0.5 tabular-nums">${escapeHtml(formatSignedRupiah(item.bsReturnAmount))}</div>
                    ${isDeficitUnpaid ? `<div class="text-[10px] text-red-300 mt-0.5">BPH perlu transfer kurang ${escapeHtml(formatRupiah(deficitAmt))} ke PIC</div>` : ''}
                  </div>
                  <div class="rounded-xl bg-canvas border ${isClear ? 'border-emerald-500/40' : (isRealisasiPending ? 'border-amber-400/50' : 'border-brand/50')} p-3">
                    <div class="text-[10px] font-extrabold uppercase tracking-wider ${isClear ? 'text-emerald-300' : (isRealisasiPending ? 'text-amber-300' : 'text-brand-soft')}">
                      ${isRealisasiPending ? 'Realisasi (Belum di-Approve)' : 'Jumlah Realisasi'}
                    </div>
                    <div class="font-mono text-lg sm:text-xl font-extrabold ${isClear ? 'text-emerald-300' : (isRealisasiPending ? 'text-amber-300' : 'text-white')} mt-0.5 tabular-nums">
                      ${isRealisasiPending ? escapeHtml(formatRupiah(item.realisasiAmount)) : escapeHtml(formatRupiah(terpakai))}
                    </div>
                    ${isRealisasiPending ? '<div class="text-[10px] text-amber-300/90 mt-0.5">Belum masuk total BS Edufair</div>' : ''}
                  </div>
                </div>

                ${isEditing ? `
                  <div class="p-3 rounded-xl bg-canvas border border-line grid grid-cols-1 sm:grid-cols-4 gap-2 items-end text-xs">
                    <div>
                      <label for="edufair-bs-tf-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Nominal Transfer (Rp)</label>
                      <input id="edufair-bs-tf-${escapeHtml(item.id)}" type="number" min="0" step="1000" value="${item.bsTfAmount > 0 ? item.bsTfAmount : ''}"
                        class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
                    </div>
                    <div>
                      <label for="edufair-bs-realisasi-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Jumlah Realisasi (Rp) <span class="font-normal text-slate-500">• Balik otomatis</span></label>
                      <input id="edufair-bs-realisasi-${escapeHtml(item.id)}" type="number" min="0" step="1000" value="${item.realisasiAmount > 0 ? item.realisasiAmount : (terpakai > 0 ? terpakai : '')}" placeholder="Masukkan Jumlah Realisasi"
                        class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
                    </div>
                    <div>
                      <label for="edufair-bs-status-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Status BS</label>
                      <select id="edufair-bs-status-${escapeHtml(item.id)}" class="w-full px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong text-white focus:border-brand focus:outline-none">
                        <option value="in_use"${defaultStatus === 'in_use' ? ' selected' : ''}>In Use</option>
                        <option value="pending"${defaultStatus === 'pending' ? ' selected' : ''}>Pending</option>
                        ${isAdm ? `<option value="clear"${defaultStatus === 'clear' ? ' selected' : ''}>Clear</option>` : ''}
                      </select>
                    </div>
                    <div class="flex items-center gap-1.5">
                      <button type="button" data-action="edufair-save-bs" data-id="${escapeHtml(item.id)}" data-from="bs"
                        class="flex-1 px-3 py-1.5 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 font-extrabold">
                        Simpan
                      </button>
                      <button type="button" data-action="edufair-toggle-bs-edit" data-id="${escapeHtml(item.id)}"
                        class="px-2.5 py-1.5 rounded-lg bg-elevated border border-line-strong font-bold text-slate-300">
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
  `;
}

// ==================== SUB-PAGE 3: REKAP ABSENSI DILUAR INCHARGE (EDUFAIR + ABSENSI LAINNYA APPROVED — ADMIN & MASTER) ====================
let cachedExtraApprovedEntries = [];

function formatEdufairJobDesc(schoolName) {
  const clean = String(schoolName || '').trim();
  if (!clean) return 'Edufair';
  return /^edufair\b/i.test(clean) ? clean : `Edufair ${clean}`;
}

function renderAbsenEdufairTabHtml(allItems, { startDate: extStart = '', endDate: extEnd = '', embedded = false, extraApprovedEntries = [] } = {}) {
  if (!canViewAbsenEdufair()) return '';
  const startDate = embedded ? (extStart || '') : (edufairState.absenStartDate || '');
  const endDate = embedded ? (extEnd || '') : (edufairState.absenEndDate || '');

  // Group submitted attendance records by PIC (hide PICs with zero attendance in range)
  const picMap = new Map();
  const ensurePicBlock = (picId, fallbackName = '') => {
    if (!picMap.has(picId)) {
      const picObj = state.pics?.[picId] || { id: picId, name: fallbackName || picId, gens: [] };
      const profile = state.picProfiles?.[picId] || state.picProfilesCache?.[picId] || {};
      const bankName = String(profile.bankName || 'BCA').trim();
      const bankAcc = String(profile.bankAccount || '').trim();
      const holder = resolveDefaultBankAccountName(picObj, profile);
      picMap.set(picId, {
        picId,
        name: String(picObj.name || fallbackName || picId).trim(),
        bankName,
        bankAcc,
        bankHolder: holder,
        rows: [],
        totalNominal: 0
      });
    }
    return picMap.get(picId);
  };

  allItems.forEach((item) => {
    if (item.status === 'cancelled') return;
    if ((startDate || endDate) && !item.date) return;
    if (startDate && item.date < startDate) return;
    if (endDate && item.date > endDate) return;
    Object.entries(item.attendance || {}).forEach(([picId, rec]) => {
      if (!rec || typeof rec !== 'object' || !rec.checkIn || !rec.checkOut) return;
      const calc = computeEdufairWage(rec.checkIn, rec.checkOut);
      const entry = ensurePicBlock(picId, rec.picName || '');
      entry.rows.push({
        source: 'edufair',
        edufairId: item.id,
        date: item.date,
        jobDesc: formatEdufairJobDesc(item.schoolName),
        checkIn: String(rec.checkIn),
        checkOut: String(rec.checkOut),
        billableMinutes: calc.billableMinutes,
        breakDeductedMinutes: calc.breakDeductedMinutes,
        nominal: calc.nominal
      });
      entry.totalNominal += calc.nominal;
    });
  });

  // Merge Approved Absensi Lainnya into each PIC's attendance block
  (Array.isArray(extraApprovedEntries) ? extraApprovedEntries : []).forEach((r) => {
    if (!r || r.approvalStatus !== 'approved' || !r.picId || !r.startTime || !r.endTime) return;
    if ((startDate || endDate) && !r.date) return;
    if (startDate && r.date < startDate) return;
    if (endDate && r.date > endDate) return;
    const calc = computeEdufairWage(r.startTime, r.endTime);
    const entry = ensurePicBlock(r.picId, r.picName || '');
    entry.rows.push({
      source: 'extra',
      entryId: r.id,
      date: r.date,
      jobDesc: String(r.jobDesc || 'Absensi Lainnya').trim(),
      checkIn: String(r.startTime),
      checkOut: String(r.endTime),
      billableMinutes: calc.billableMinutes,
      breakDeductedMinutes: calc.breakDeductedMinutes,
      nominal: calc.nominal
    });
    entry.totalNominal += calc.nominal;
  });

  const blocks = Array.from(picMap.values())
    .sort((a, b) => a.name.localeCompare(b.name, 'id'))
    .map((blk) => ({
      ...blk,
      rows: blk.rows.sort((a, b) => (a.date || '').localeCompare(b.date || '') || a.checkIn.localeCompare(b.checkIn))
    }));

  const grandTotal = blocks.reduce((sum, b) => sum + b.totalNominal, 0);

  return `
    <div class="space-y-4">
      <div class="bg-surface border border-line rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3 class="text-sm sm:text-base font-extrabold text-white">Rekap Absensi Diluar Incharge (Edufair &amp; Absensi Lainnya)</h3>
          <p class="text-xs text-slate-400 mt-0.5">Gabungan absen Edufair &amp; Absensi Lainnya (Approved) berdasarkan rentang tanggal aktif${(startDate || endDate) ? ` (${escapeHtml(startDate || '...')} s/d ${escapeHtml(endDate || '...')})` : ''}.</p>
        </div>
        <div class="text-left sm:text-right shrink-0">
          <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Grand Total Upah (${blocks.length} PIC)</div>
          <div class="font-mono text-xl sm:text-2xl font-extrabold text-brand-soft tabular-nums">${escapeHtml(formatRupiah(grandTotal))}</div>
        </div>
      </div>

      ${blocks.length === 0
        ? '<div class="bg-surface border border-line rounded-2xl p-8 text-center text-sm text-slate-400">Belum ada PIC yang memiliki absen Diluar Incharge pada rentang tanggal ini.</div>'
        : blocks.map((blk, idx) => {
          const rekLine = `${blk.bankAcc || '-'}${blk.bankHolder ? ` A/N ${blk.bankHolder}` : ''}`;
          const defaultOpen = blocks.length <= 12 || idx < 5;
          return `
            <details class="camvis-collapsible bg-surface border border-line rounded-2xl overflow-hidden" ${defaultOpen ? 'open' : ''}>
              <summary class="px-4 sm:px-5 py-3.5 border-b border-line flex flex-col sm:flex-row sm:items-center justify-between gap-2 bg-canvas/50 cursor-pointer list-none select-none">
                <div class="min-w-0">
                  <div class="flex items-center gap-2">
                    <h3 class="text-sm sm:text-base font-extrabold text-white truncate">${escapeHtml(blk.name)}</h3>
                    <span class="camvis-chevron inline-block text-[11px] font-bold text-slate-400 transition-transform">&#9662;</span>
                  </div>
                  <div class="text-xs text-slate-300 font-mono flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5">
                    <span class="px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-500/35 text-sky-300 font-bold text-[10px] uppercase">${escapeHtml(blk.bankName || 'BANK')}</span>
                    <span>${escapeHtml(rekLine)}</span>
                  </div>
                </div>
                <div class="text-left sm:text-right shrink-0">
                  <div class="text-[10px] font-bold uppercase tracking-wider text-slate-400">Subtotal (${blk.rows.length}x)</div>
                  <div class="font-mono text-base font-extrabold text-emerald-300 tabular-nums">${escapeHtml(formatRupiah(blk.totalNominal))}</div>
                </div>
              </summary>

              <div class="camvis-table-scroll">
                <table class="w-full text-left text-xs min-w-[640px]">
                  <thead class="text-[10px] font-bold uppercase tracking-wider text-slate-400 border-b border-line">
                    <tr>
                      <th class="px-4 py-2.5 whitespace-nowrap">Tanggal</th>
                      <th class="px-3 py-2.5 whitespace-nowrap">Jam Masuk</th>
                      <th class="px-3 py-2.5 whitespace-nowrap">Jam Pulang</th>
                      <th class="px-3 py-2.5">Deskripsi Pekerjaan</th>
                      <th class="px-4 py-2.5 text-right whitespace-nowrap">Nominal</th>
                      <th class="px-3 py-2.5 text-right whitespace-nowrap">Aksi</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-line/70">
                    ${blk.rows.map((r) => {
                      const isEdufair = r.source === 'edufair';
                      const editKey = isEdufair ? `${r.edufairId}__${blk.picId}` : '';
                      const isEditing = isEdufair && edufairState.editingAbsenKey === editKey;
                      return `
                        <tr class="hover:bg-elevated/40">
                          <td class="px-4 py-2.5 font-mono whitespace-nowrap text-slate-200">${escapeHtml(r.date ? formatDateReadable(r.date) : '-')}</td>
                          <td class="px-3 py-2.5 font-mono whitespace-nowrap text-white">
                            ${isEditing
                              ? `<input id="edufair-adm-in-${escapeHtml(editKey)}" type="time" value="${escapeHtml(r.checkIn)}" class="px-2 py-1 rounded bg-canvas border border-line-strong text-xs font-mono text-white" />`
                              : escapeHtml(r.checkIn)}
                          </td>
                          <td class="px-3 py-2.5 font-mono whitespace-nowrap text-white">
                            ${isEditing
                              ? `<input id="edufair-adm-out-${escapeHtml(editKey)}" type="time" value="${escapeHtml(r.checkOut)}" class="px-2 py-1 rounded bg-canvas border border-line-strong text-xs font-mono text-white" />`
                              : escapeHtml(r.checkOut)}
                          </td>
                          <td class="px-3 py-2.5 font-semibold text-slate-200">
                            <div>${escapeHtml(r.jobDesc)}</div>
                            <div class="text-[10px] text-slate-400 font-normal">${escapeHtml(formatDurationHours(r.billableMinutes))}${r.breakDeductedMinutes > 0 ? ` (istirahat -${r.breakDeductedMinutes} mnt)` : ''}</div>
                          </td>
                          <td class="px-4 py-2.5 text-right font-mono font-extrabold text-white whitespace-nowrap tabular-nums">${escapeHtml(formatRupiah(r.nominal))}</td>
                          <td class="px-3 py-2.5 text-right whitespace-nowrap">
                            ${!isEdufair ? `
                              <span class="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold">Approved</span>
                            ` : (isEditing ? `
                              <div class="inline-flex items-center gap-1">
                                <button type="button" data-action="edufair-adm-save-absen" data-edufair-id="${escapeHtml(r.edufairId)}" data-pic-id="${escapeHtml(blk.picId)}"
                                  class="px-2.5 py-1 rounded bg-brand text-slate-950 text-[11px] font-extrabold">Simpan</button>
                                <button type="button" data-action="edufair-adm-edit-absen" data-key=""
                                  class="px-2 py-1 rounded bg-elevated border border-line text-[11px] font-bold text-slate-300">Batal</button>
                              </div>
                            ` : `
                              <button type="button" data-action="edufair-adm-edit-absen" data-key="${escapeHtml(editKey)}"
                                class="px-2.5 py-1 rounded bg-elevated hover:bg-slate-700 border border-line text-[11px] font-bold text-slate-200">
                                Edit
                              </button>
                            `)}
                          </td>
                        </tr>
                      `;
                    }).join('')}
                  </tbody>
                </table>
              </div>
            </details>
          `;
        }).join('')}
    </div>
  `;
}

function renderAbsenEdufairSectionInnerHtml({ startDate = '', endDate = '', extraApprovedEntries = null } = {}) {
  if (!canViewAbsenEdufair()) return '';
  if (Array.isArray(extraApprovedEntries)) {
    cachedExtraApprovedEntries = extraApprovedEntries;
  }
  const allItems = sortEdufairsByDate(getNormalizedEdufairs(), todayISO());
  return renderAbsenEdufairTabHtml(allItems, {
    startDate,
    endDate,
    embedded: true,
    extraApprovedEntries: cachedExtraApprovedEntries
  });
}

function renderAbsenEdufairSectionHtml({ startDate = '', endDate = '', extraApprovedEntries = [] } = {}) {
  if (!canViewAbsenEdufair()) return '';
  ensureEdufairSubscribed();
  return `<div id="bph-edufair-att-root" data-start-date="${escapeHtml(startDate)}" data-end-date="${escapeHtml(endDate)}">${renderAbsenEdufairSectionInnerHtml({ startDate, endDate, extraApprovedEntries })}</div>`;
}

// ==================== MAIN EDUFAIR VIEW ====================
function renderEdufairView({ force = false } = {}) {
  const container = document.getElementById('view-bs-edufair');
  if (!container) return;
  if (!canAccessEdufair()) {
    container.innerHTML = '';
    container.classList.add('d-none');
    return;
  }
  if (!force && container.dataset.mounted === '1' && isEditingInside(container)) {
    return;
  }
  ensureEdufairSubscribed();

  const canBsTab = canManageEdufair();
  if (edufairState.tab === 'bs' && !canBsTab) edufairState.tab = 'list';
  if (edufairState.tab === 'absen') edufairState.tab = 'list';

  const todayStr = todayISO();
  const sortedItems = sortEdufairsByDate(getNormalizedEdufairs(), todayStr);

  const tabs = [{ key: 'list', label: 'List Edufair' }];
  if (canBsTab) tabs.push({ key: 'bs', label: 'BS Edufair' });

  const bodyHtml = edufairState.tab === 'bs'
    ? renderBsEdufairTabHtml(sortedItems)
    : renderListEdufairTabHtml(sortedItems, todayStr);

  container.classList.remove('d-none');
  container.dataset.mounted = '1';
  container.innerHTML = `
    <div class="space-y-5">
      <div class="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-sky-500/15 border border-sky-500/40 text-sky-300 text-[11px] font-bold uppercase tracking-wider mb-1.5">
            <span class="w-1.5 h-1.5 rounded-full bg-sky-400"></span>
            Operasional Sekolah
          </div>
          <div class="flex items-center gap-2.5 flex-wrap">
            <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">Edufair</h1>
            <span class="camvis-dev-badge inline-flex items-center px-2.5 py-0.5 rounded-full bg-orange-500/15 border border-orange-500/35 text-[10px] font-bold uppercase tracking-wider text-orange-300">Dalam Pengembangan</span>
          </div>
        </div>
        <div class="cv-edu-tabs" role="tablist" aria-label="Pilih tampilan Edufair">
          ${tabs.map((t) => `
            <button type="button" role="tab" aria-selected="${edufairState.tab === t.key ? 'true' : 'false'}"
              data-action="edufair-tab" data-tab="${t.key}"
              class="cv-edu-tab-btn ${edufairState.tab === t.key ? 'is-active' : ''}">
              ${escapeHtml(t.label)}
            </button>
          `).join('')}
        </div>
      </div>

      ${bodyHtml}
    </div>
  `;

  // Bind live PIC search input without stealing focus
  container.querySelectorAll('[data-edufair-pic-search]').forEach((inp) => {
    inp.addEventListener('input', (e) => {
      const prefix = inp.dataset.edufairPicSearch;
      if (prefix === 'add') {
        syncAddEdufairDraftFromDom();
        edufairState.addPicSearch = e.target.value;
      } else {
        edufairState.editPicSearch = e.target.value;
      }
      renderEdufairView({ force: true });
      const restored = container.querySelector(`[data-edufair-pic-search="${prefix}"]`);
      if (restored) {
        restored.focus();
        const len = restored.value.length;
        try { restored.setSelectionRange(len, len); } catch (_) {}
      }
    });
  });
}

// ==================== MEMBER PORTAL: EDUFAIR (REQUEST EDUFAIR, REQUEST UANG TRANSPORT & REALISASI) ====================
function syncMemberReqDraftFromDom() {
  const schoolEl = document.getElementById('member-edu-req-school');
  const dateEl = document.getElementById('member-edu-req-date');
  const timeEl = document.getElementById('member-edu-req-time');
  const tfEl = document.getElementById('member-edu-req-tf');
  if (schoolEl) edufairState.memberReqSchool = schoolEl.value;
  if (dateEl) edufairState.memberReqDate = dateEl.value;
  if (timeEl) edufairState.memberReqTime = timeEl.value;
  if (tfEl) edufairState.memberReqTfAmount = tfEl.value;
}

function bindMemberEdufairPicSearch(rootEl) {
  if (!rootEl) return;
  rootEl.querySelectorAll('[data-edufair-pic-search="member-req"]').forEach((inp) => {
    inp.addEventListener('input', (e) => {
      syncMemberReqDraftFromDom();
      edufairState.memberReqPicSearch = e.target.value;
      const pic = state.memberPic || state.pics?.[state.linkedPicId] || { id: state.linkedPicId };
      rootEl.innerHTML = renderMemberEdufairPageInnerHtml(pic);
      bindMemberEdufairPicSearch(rootEl);
      const restored = rootEl.querySelector('[data-edufair-pic-search="member-req"]');
      if (restored) {
        restored.focus();
        const len = restored.value.length;
        try { restored.setSelectionRange(len, len); } catch (_) {}
      }
    });
  });
}

function renderMemberEdufairPageInnerHtml(pic) {
  const picId = pic?.id || state.linkedPicId || '';
  if (!picId) return '';
  const todayStr = todayISO();
  const myItems = sortEdufairsByDate(
    getNormalizedEdufairs().filter((item) =>
      item.assignedPicIds.includes(picId) || item.requestedByPicId === picId
    ),
    todayStr
  );
  return `
    <div class="space-y-4">
      <!-- Action Bar -->
      <div class="flex flex-wrap items-center justify-between gap-2.5">
        <p class="text-xs sm:text-sm text-slate-400">Ajukan perjalanan Edufair dan laporkan nominal Realisasi.</p>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" data-action="edufair-member-toggle-req"
            class="px-3.5 py-2 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
            ${edufairState.memberReqOpen ? 'Tutup Form' : '+ Request Edufair'}
          </button>
        </div>
      </div>

      ${edufairState.memberReqOpen ? `
        <div class="bg-surface border border-brand/45 rounded-2xl p-4 sm:p-5 space-y-4">
          <div class="flex items-center justify-between gap-2">
            <h2 class="text-sm sm:text-base font-extrabold text-white">Form Request Edufair Baru</h2>
            <span class="text-[11px] text-amber-300 font-semibold">Menunggu Approval BPH/Admin</span>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
            <div class="sm:col-span-2">
              <label for="member-edu-req-school" class="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">Nama Sekolah *</label>
              <input id="member-edu-req-school" type="text" maxlength="160" value="${escapeHtml(edufairState.memberReqSchool)}" placeholder="Misal: SMA Kolese Kanisius"
                class="w-full px-3 py-2 rounded-lg bg-canvas border border-line-strong text-white focus:border-brand focus:outline-none" />
            </div>
            <div>
              <label for="member-edu-req-date" class="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">Tanggal *</label>
              <input id="member-edu-req-date" type="date" value="${escapeHtml(edufairState.memberReqDate || todayStr)}"
                class="w-full px-3 py-2 rounded-lg bg-canvas border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
            </div>
            <div>
              <label for="member-edu-req-time" class="block text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">Jam Berangkat *</label>
              <input id="member-edu-req-time" type="time" value="${escapeHtml(edufairState.memberReqTime || '07:00')}"
                class="w-full px-3 py-2 rounded-lg bg-canvas border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
            </div>
          </div>

          ${renderPicPickerHtml({
            prefix: 'member-req',
            selectedIds: edufairState.memberReqPicIds.includes(picId) ? edufairState.memberReqPicIds : [picId, ...edufairState.memberReqPicIds],
            searchQuery: edufairState.memberReqPicSearch
          })}

          <div class="flex flex-col sm:flex-row sm:items-center gap-3 p-3 rounded-xl bg-canvas border border-line">
            <label class="inline-flex items-center gap-2.5 text-xs font-bold text-slate-200 cursor-pointer">
              <button type="button" role="switch" aria-checked="${edufairState.memberReqTransport ? 'true' : 'false'}"
                data-action="edufair-member-toggle-req-transport"
                class="relative inline-flex h-6 w-11 items-center rounded-full border transition-colors ${
                  edufairState.memberReqTransport ? 'bg-brand border-brand' : 'bg-elevated border-line-strong'
                }">
                <span class="inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                  edufairState.memberReqTransport ? 'translate-x-5' : 'translate-x-1'
                }"></span>
              </button>
              <span>Sekaligus Request Uang Transport</span>
            </label>
            ${edufairState.memberReqTransport ? `
              <div class="flex-1 sm:max-w-xs">
                <label for="member-edu-req-tf" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Estimasi Nominal Transport (Rp)</label>
                <input id="member-edu-req-tf" type="number" min="0" step="1000" value="${escapeHtml(edufairState.memberReqTfAmount)}" placeholder="Contoh: 150000"
                  class="w-full px-3 py-1.5 rounded-lg bg-surface border border-line-strong font-mono text-xs text-white focus:border-brand focus:outline-none" />
              </div>
            ` : ''}
          </div>

          <div class="flex justify-end gap-2">
            <button type="button" data-action="edufair-member-toggle-req"
              class="px-4 py-2 rounded-xl bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-slate-300">
              Batal
            </button>
            <button type="button" data-action="edufair-member-save-req"
              class="px-4 py-2 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold">
              Kirim Request Edufair
            </button>
          </div>
        </div>
      ` : ''}

      <div class="space-y-3">
        ${!edufairState.loaded
          ? '<div class="bg-surface border border-line rounded-2xl p-8 text-center text-sm text-slate-400">Memuat data Edufair...</div>'
          : myItems.length === 0
          ? '<div class="bg-surface border border-line rounded-2xl p-8 text-center text-sm text-slate-400">Belum ada jadwal atau request Edufair Anda. Klik <strong>+ Request Edufair</strong> untuk mengajukan perjalanan baru.</div>'
          : myItems.map((item) => {
            const isCancelled = item.status === 'cancelled';
            const isPending = item.approvalStatus === 'pending';
            const isDeclined = item.approvalStatus === 'declined';
            const isApproved = item.approvalStatus === 'approved' && !isCancelled;
            const isClear = item.bsStatus === 'clear';
            const showTransportForm = edufairState.memberTransportReqId === item.id;
            const picChips = item.assignedPicIds.map((pid) => {
              const name = String(state.pics?.[pid]?.name || pid);
              return `<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
                pid === picId
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : 'bg-canvas border-line text-slate-200'
              }">${escapeHtml(name)}</span>`;
            }).join('');

            return `
              <div class="bg-surface border ${isPending ? 'border-amber-400/50' : (isDeclined || isCancelled ? 'border-red-500/35 opacity-80' : 'border-line')} rounded-2xl p-4 sm:p-5 space-y-3">
                <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
                  <div class="min-w-0 space-y-1">
                    <div class="flex items-center gap-2 flex-wrap">
                      <h3 class="text-sm sm:text-base font-extrabold text-white">${escapeHtml(item.schoolName)}</h3>
                      ${isPending ? '<span class="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/45 text-amber-300 text-[10px] font-extrabold uppercase">Menunggu Approval</span>' : ''}
                      ${isDeclined ? '<span class="px-2 py-0.5 rounded-full bg-red-500/15 border border-red-500/40 text-red-300 text-[10px] font-extrabold uppercase">Declined</span>' : ''}
                      ${isCancelled ? '<span class="px-2 py-0.5 rounded-full bg-red-500/15 border border-red-500/40 text-red-300 text-[10px] font-extrabold uppercase">Cancel</span>' : ''}
                      ${isApproved && !isClear ? '<span class="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-extrabold uppercase">Approved</span>' : ''}
                      ${isClear ? '<span class="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-extrabold uppercase">Clear</span>' : ''}
                      ${item.transportRequested && !item.uangTransport && isApproved ? '<span class="px-2 py-0.5 rounded-full bg-sky-500/15 border border-sky-400/45 text-sky-300 text-[10px] font-bold">Request Transport Menunggu Approval</span>' : ''}
                    </div>
                    <div class="text-xs text-slate-400 font-mono flex flex-wrap gap-x-3 gap-y-1">
                      <span>${escapeHtml(item.date ? formatDateReadable(item.date) : '-')}</span>
                      <span>Berangkat ${escapeHtml(item.departureTime || '-')}</span>
                      ${item.uangTransport ? `<span>Uang Transport: <strong class="text-sky-300">${escapeHtml(formatRupiah(item.bsTfAmount))}</strong></span>` : ''}
                    </div>
                    <div class="flex items-center gap-1.5 flex-wrap pt-0.5">
                      <span class="text-[11px] font-semibold text-slate-400">PIC:</span>
                      ${picChips}
                    </div>
                  </div>

                  ${isApproved && !item.uangTransport && !item.transportRequested ? `
                    <button type="button" data-action="edufair-member-open-transport-req" data-id="${escapeHtml(item.id)}"
                      class="self-start px-3 py-1.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/40 text-sky-300 text-[11px] font-bold shrink-0">
                      ${showTransportForm ? 'Tutup' : 'Request Uang Transport'}
                    </button>
                  ` : ''}
                </div>

                ${showTransportForm && isApproved && !item.uangTransport ? `
                  <div class="p-3 rounded-xl bg-canvas border border-sky-500/40 flex flex-col sm:flex-row sm:items-end gap-2 text-xs">
                    <div class="flex-1">
                      <label for="member-tr-amt-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Nominal Request Uang Transport (Rp)</label>
                      <input id="member-tr-amt-${escapeHtml(item.id)}" type="number" min="0" step="1000" placeholder="Contoh: 150000"
                        class="w-full px-3 py-1.5 rounded-lg bg-surface border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
                    </div>
                    <div class="flex items-center gap-1.5">
                      <button type="button" data-action="edufair-member-save-transport-req" data-id="${escapeHtml(item.id)}"
                        class="px-3.5 py-1.5 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 font-extrabold">
                        Kirim Request
                      </button>
                      <button type="button" data-action="edufair-member-open-transport-req" data-id=""
                        class="px-3 py-1.5 rounded-lg bg-elevated border border-line-strong font-bold text-slate-300">
                        Batal
                      </button>
                    </div>
                  </div>
                ` : ''}

                ${isApproved && item.uangTransport ? `
                  <div class="p-3 rounded-xl bg-canvas border ${item.bsReturnAmount < 0 && !item.bsDeficitPaid ? 'border-red-500/45' : 'border-line'} space-y-2 text-xs">
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <span class="font-bold text-slate-200">Realisasi Uang Transport</span>
                      ${item.realisasiStatus === 'pending'
                        ? `<span class="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/45 text-amber-300 text-[10px] font-bold">Terkunci • Menunggu Approval BPH (${escapeHtml(formatRupiah(item.realisasiAmount))})</span>`
                        : (item.realisasiStatus === 'approved'
                            ? `<span class="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold">Disetujui (${escapeHtml(formatRupiah(item.realisasiAmount))})</span>`
                            : (isClear ? '<span class="text-emerald-300 font-bold">BS Sudah Clear</span>' : '<span class="text-slate-400 text-[11px]">Belum diinput</span>'))
                      }
                    </div>
                    ${(item.bsTfAmount > 0 || item.bsReturnAmount !== 0) ? `
                      <div class="text-[11px] font-mono text-slate-400 flex flex-wrap gap-x-3 gap-y-0.5">
                        <span>Transfer: <strong class="text-slate-200">${escapeHtml(formatRupiah(item.bsTfAmount))}</strong></span>
                        <span>Balik: <strong class="${item.bsReturnAmount < 0 ? (item.bsDeficitPaid ? 'text-emerald-300' : 'text-red-300') : (item.bsReturnAmount > 0 ? 'text-emerald-300' : 'text-slate-200')}">${escapeHtml(formatSignedRupiah(item.bsReturnAmount))}</strong></span>
                      </div>
                    ` : ''}
                    ${item.bsReturnAmount < 0 ? `
                      <div class="px-2.5 py-1.5 rounded-lg border text-[11px] font-semibold ${
                        item.bsDeficitPaid
                          ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                          : 'bg-red-500/15 border-red-500/45 text-red-300'
                      }">
                        ${item.bsDeficitPaid
                          ? `Kekurangan ${escapeHtml(formatRupiah(Math.abs(item.bsReturnAmount)))} sudah ditransfer oleh BPH${item.bsDeficitPaidBy ? ` (${escapeHtml(item.bsDeficitPaidBy)})` : ''}.`
                          : `Kurang ${escapeHtml(formatRupiah(Math.abs(item.bsReturnAmount)))} — Menunggu BPH transfer kekurangan ke PIC.`
                        }
                      </div>
                    ` : (item.realisasiStatus === 'pending' && item.realisasiAmount > item.bsTfAmount ? `
                      <div class="text-[11px] text-amber-300">
                        Melebihi dana transfer sebesar ${escapeHtml(formatRupiah(item.realisasiAmount - item.bsTfAmount))} (akan berstatus kurang transfer setelah disetujui BPH).
                      </div>
                    ` : '')}
                    ${!isClear && item.realisasiStatus === 'none' ? `
                      <div class="flex flex-col sm:flex-row sm:items-end gap-2">
                        <div class="flex-1">
                          <label for="member-realisasi-input-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase tracking-wider text-slate-400 mb-1">Nominal Realisasi Terpakai (Rp)</label>
                          <input id="member-realisasi-input-${escapeHtml(item.id)}" type="number" min="0" step="1000" placeholder="Masukkan nominal yang terpakai"
                            class="w-full px-3 py-1.5 rounded-lg bg-surface border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
                        </div>
                        <button type="button" data-action="edufair-member-submit-realisasi" data-id="${escapeHtml(item.id)}"
                          class="px-3.5 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 font-extrabold shrink-0">
                          Submit Realisasi
                        </button>
                      </div>
                    ` : ''}
                  </div>
                ` : ''}
              </div>
            `;
          }).join('')}
      </div>
    </div>
  `;
}

function renderMemberEdufairSection(container, pic, subTabsHtml) {
  ensureEdufairSubscribed();
  container.innerHTML = `
    ${subTabsHtml}
    <div id="member-edufair-page-root">${renderMemberEdufairPageInnerHtml(pic)}</div>
  `;
  const rootEl = document.getElementById('member-edufair-page-root');
  bindMemberEdufairPicSearch(rootEl);
}

// ==================== MEMBER / CA-BPH / BPH SELF-PORTAL EDUFAIR ATTENDANCE ====================
function renderMemberEdufairAttendanceInnerHtml(pic) {
  const picId = pic?.id || state.linkedPicId || '';
  if (!picId) return '';
  const todayStr = todayISO();
  const assigned = sortEdufairsByDate(
    getNormalizedEdufairs().filter((item) =>
      item.status !== 'cancelled' && item.approvalStatus === 'approved' && item.assignedPicIds.includes(picId)
    ),
    todayStr
  ).sort((a, b) => {
    const aRec = a.attendance?.[picId];
    const bRec = b.attendance?.[picId];
    const aSub = Boolean(aRec && aRec.checkIn && aRec.checkOut);
    const bSub = Boolean(bRec && bRec.checkIn && bRec.checkOut);
    if (aSub !== bSub) return aSub ? 1 : -1;
    return 0;
  });
  if (assigned.length === 0) return '';

  return `
    <div class="bg-surface border border-line rounded-2xl overflow-hidden">
      <div class="px-5 py-3.5 border-b border-line flex items-center justify-between gap-2">
        <div>
          <h2 class="text-sm sm:text-base font-extrabold text-white">Absensi Edufair Saya</h2>
          <p class="text-xs text-slate-400 mt-0.5">Isi Jam Masuk &amp; Jam Pulang pada Edufair yang Anda ikuti. Setelah submit, data terkunci.</p>
        </div>
        <span class="px-2.5 py-0.5 rounded-full bg-sky-500/15 border border-sky-500/40 text-sky-300 text-[11px] font-bold">${assigned.length} Edufair</span>
      </div>
      <div class="divide-y divide-line/70">
        ${assigned.map((item) => {
          const rec = item.attendance?.[picId];
          const isSubmitted = Boolean(rec && rec.checkIn && rec.checkOut);
          return `
            <div class="px-5 py-4 space-y-3">
              <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <div class="flex items-center gap-2 flex-wrap">
                    <span class="text-sm sm:text-base font-extrabold text-white">${escapeHtml(item.schoolName)}</span>
                    ${isSubmitted
                      ? '<span class="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold">Sudah Submit • Terkunci</span>'
                      : '<span class="px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/40 text-amber-300 text-[10px] font-bold">Belum Absen</span>'}
                  </div>
                  <div class="text-xs text-slate-400 font-mono mt-0.5">
                    ${escapeHtml(item.date ? formatDateReadable(item.date) : '-')} • Berangkat ${escapeHtml(item.departureTime || '-')}
                  </div>
                </div>
                ${isSubmitted ? `
                  <div class="flex items-center gap-2 font-mono text-xs">
                    <span class="px-2.5 py-1 rounded-lg bg-canvas border border-line text-slate-200">Masuk: <strong class="text-white">${escapeHtml(rec.checkIn)}</strong></span>
                    <span class="px-2.5 py-1 rounded-lg bg-canvas border border-line text-slate-200">Pulang: <strong class="text-white">${escapeHtml(rec.checkOut)}</strong></span>
                  </div>
                ` : `
                  <div class="grid grid-cols-2 sm:flex sm:flex-wrap items-end gap-2 w-full sm:w-auto text-xs">
                    <div class="min-w-0">
                      <label for="member-edu-in-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase text-slate-400 mb-1">Jam Masuk</label>
                      <input id="member-edu-in-${escapeHtml(item.id)}" type="time" value="${escapeHtml(item.departureTime || '07:00')}"
                        class="w-full h-9 px-2.5 rounded-lg bg-canvas border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
                    </div>
                    <div class="min-w-0">
                      <label for="member-edu-out-${escapeHtml(item.id)}" class="block text-[10px] font-bold uppercase text-slate-400 mb-1">Jam Pulang</label>
                      <input id="member-edu-out-${escapeHtml(item.id)}" type="time" value="${escapeHtml(computeDefaultCheckoutTime(item.departureTime))}"
                        class="w-full h-9 px-2.5 rounded-lg bg-canvas border border-line-strong font-mono text-white focus:border-brand focus:outline-none" />
                    </div>
                    <button type="button" data-action="edufair-member-submit-absen" data-id="${escapeHtml(item.id)}"
                      class="col-span-2 sm:col-span-1 h-9 px-3.5 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 font-extrabold inline-flex items-center justify-center">
                      Submit Absen
                    </button>
                  </div>
                `}
              </div>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

function renderMemberEdufairAttendanceHtml(pic) {
  if (isExBphUser()) return '';
  ensureEdufairSubscribed();
  return `<div id="member-edufair-att-root">${renderMemberEdufairAttendanceInnerHtml(pic)}</div>`;
}

// ==================== ACTIONS ====================
function syncAddEdufairDraftFromDom() {
  const schoolEl = document.getElementById('edufair-add-school');
  const dateEl = document.getElementById('edufair-add-date');
  const timeEl = document.getElementById('edufair-add-time');
  const tfEl = document.getElementById('edufair-add-tf');
  if (schoolEl) edufairState.addSchool = schoolEl.value;
  if (dateEl) edufairState.addDate = dateEl.value;
  if (timeEl) edufairState.addTime = timeEl.value;
  if (tfEl) edufairState.addTfAmount = tfEl.value;
}

async function handleEdufairAction(action, actionEl) {
  const nowTs = serverNow();
  const actor = getActorLabel();

  try {
    if (action === 'edufair-tab') {
      const next = String(actionEl?.dataset?.tab || 'list');
      if (next === 'bs' && !canManageEdufair()) return;
      if (next === 'absen' && !canViewAbsenEdufair()) return;
      edufairState.tab = next;
      edufairState.editingBsId = '';
      edufairState.editingPicsId = '';
      edufairState.editingTransportId = '';
      edufairState.editingAbsenKey = '';
      renderEdufairView({ force: true });
      return;
    }

    if (action === 'edufair-toggle-add') {
      if (!canManageEdufair()) return;
      edufairState.addOpen = !edufairState.addOpen;
      if (edufairState.addOpen && !edufairState.addDate) {
        edufairState.addDate = todayISO();
      }
      renderEdufairView({ force: true });
      return;
    }

    if (action === 'edufair-toggle-add-transport') {
      if (!canManageEdufair()) return;
      syncAddEdufairDraftFromDom();
      edufairState.addTransport = !edufairState.addTransport;
      renderEdufairView({ force: true });
      return;
    }

    if (action === 'edufair-toggle-pic-drawer') {
      const prefix = actionEl?.dataset?.prefix || 'add';
      if (prefix === 'member-req') {
        syncMemberReqDraftFromDom();
        edufairState.memberReqPicOpen = !edufairState.memberReqPicOpen;
        rerenderActiveEdufairSurfaces();
        return;
      }
      if (prefix === 'add') {
        syncAddEdufairDraftFromDom();
        edufairState.addPicOpen = !edufairState.addPicOpen;
      } else {
        edufairState.editPicOpen = !edufairState.editPicOpen;
      }
      renderEdufairView({ force: true });
      return;
    }

    if (action === 'edufair-toggle-pic-pick') {
      const prefix = actionEl?.dataset?.prefix || 'add';
      const pid = String(actionEl?.dataset?.picId || '').trim();
      if (!pid) return;
      if (prefix === 'member-req') {
        syncMemberReqDraftFromDom();
        const selfId = state.linkedPicId;
        if (pid === selfId) {
          showToast('Anda tidak dapat menghapus diri sendiri dari request Edufair.', 'info');
          return;
        }
        const cur = edufairState.memberReqPicIds.includes(selfId)
          ? edufairState.memberReqPicIds
          : [selfId, ...edufairState.memberReqPicIds].filter(Boolean);
        edufairState.memberReqPicIds = cur.includes(pid)
          ? cur.filter((x) => x !== pid)
          : [...cur, pid];
        rerenderActiveEdufairSurfaces();
        return;
      }
      if (!canManageEdufair()) return;
      if (prefix === 'add') {
        syncAddEdufairDraftFromDom();
        edufairState.addPicIds = edufairState.addPicIds.includes(pid)
          ? edufairState.addPicIds.filter((x) => x !== pid)
          : [...edufairState.addPicIds, pid];
      } else {
        edufairState.editPicIds = edufairState.editPicIds.includes(pid)
          ? edufairState.editPicIds.filter((x) => x !== pid)
          : [...edufairState.editPicIds, pid];
      }
      renderEdufairView({ force: true });
      return;
    }

    if (action === 'edufair-save-new') {
      if (!canManageEdufair() || edufairInFlight.has('save-new')) return;
      syncAddEdufairDraftFromDom();
      const schoolName = clampText(edufairState.addSchool, 160);
      const date = String(edufairState.addDate || '').trim();
      const departureTime = String(edufairState.addTime || '').trim();
      const uangTransport = Boolean(edufairState.addTransport);
      const bsTfAmount = uangTransport ? sanitizeAmount(edufairState.addTfAmount) : 0;

      if (!schoolName) {
        showToast('Nama Sekolah wajib diisi.', 'error');
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        showToast('Tanggal keberangkatan tidak valid.', 'error');
        return;
      }
      if (parseTimeToMinutes(departureTime) === null) {
        showToast('Jam Berangkat tidak valid.', 'error');
        return;
      }
      if (uangTransport && bsTfAmount <= 0) {
        showToast('Masukkan Nominal Transfer untuk Uang Transport.', 'error');
        return;
      }

      edufairInFlight.add('save-new');
      if (actionEl) actionEl.disabled = true;
      try {
        const assignedMap = {};
        edufairState.addPicIds.forEach((pid) => { assignedMap[pid] = true; });
        const newId = push(ref(db, 'edufairs')).key;
        await update(ref(db, `edufairs/${newId}`), {
          schoolName,
          date,
          departureTime,
          assignedPicIds: assignedMap,
          status: 'active',
          uangTransport,
          bsTfAmount,
          bsReturnAmount: 0,
          bsStatus: 'in_use',
          createdAt: nowTs,
          createdBy: actor,
          updatedAt: nowTs,
          updatedBy: actor
        });

        edufairState.addOpen = false;
        edufairState.addSchool = '';
        edufairState.addDate = todayISO();
        edufairState.addTime = '07:00';
        edufairState.addTransport = false;
        edufairState.addTfAmount = '';
        edufairState.addPicIds = [];
        edufairState.addPicSearch = '';
        showToast(`Edufair "${schoolName}" berhasil ditambahkan.`, 'success');
      } finally {
        edufairInFlight.delete('save-new');
        if (actionEl) actionEl.disabled = false;
      }
      return;
    }

    if (action === 'edufair-toggle-detail-edit') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      edufairState.editingDetailId = edufairState.editingDetailId === id ? '' : id;
      edufairState.editingTransportId = '';
      edufairState.editingBsId = '';
      edufairState.editingPicsId = '';
      renderEdufairView({ force: true });
      return;
    }

    if (action === 'edufair-save-detail') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const lockKey = `save-detail:${id}`;
      if (!id || edufairInFlight.has(lockKey)) return;
      const schoolName = clampText(document.getElementById(`edufair-edit-school-${id}`)?.value || '', 160);
      const date = String(document.getElementById(`edufair-edit-date-${id}`)?.value || '').trim();
      const departureTime = String(document.getElementById(`edufair-edit-time-${id}`)?.value || '').trim();
      if (!schoolName) {
        showToast('Nama Sekolah wajib diisi.', 'error');
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        showToast('Tanggal keberangkatan tidak valid.', 'error');
        return;
      }
      if (parseTimeToMinutes(departureTime) === null) {
        showToast('Jam Berangkat tidak valid.', 'error');
        return;
      }
      edufairInFlight.add(lockKey);
      if (actionEl) actionEl.disabled = true;
      try {
        await update(ref(db, `edufairs/${id}`), {
          schoolName,
          date,
          departureTime,
          updatedAt: nowTs,
          updatedBy: actor
        });
        edufairState.editingDetailId = '';
        showToast(`Detail Edufair "${schoolName}" diperbarui.`, 'success');
        renderEdufairView({ force: true });
      } finally {
        edufairInFlight.delete(lockKey);
        if (actionEl) actionEl.disabled = false;
      }
      return;
    }

    if (action === 'edufair-toggle-transport') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (!item || item.status === 'cancelled') return;
      const nextVal = !item.uangTransport;
      if (nextVal && item.bsTfAmount <= 0) {
        // Open inline transfer input first; only persist uangTransport: true on Simpan TF (avoids Rp 0 ghost BS card)
        edufairState.editingTransportId = id;
        edufairState.editingDetailId = '';
        edufairState.editingBsId = '';
        renderEdufairView({ force: true });
        return;
      }
      await update(ref(db, `edufairs/${id}`), {
        uangTransport: nextVal,
        updatedAt: nowTs,
        updatedBy: actor
      });
      if (!nextVal && edufairState.editingTransportId === id) {
        edufairState.editingTransportId = '';
      }
      showToast(`Uang Transport ${nextVal ? 'ON' : 'OFF'}.`, 'info');
      renderEdufairView({ force: true });
      return;
    }

    if (action === 'edufair-save-transport-tf') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const lockKey = `save-tf:${id}`;
      if (!id || edufairInFlight.has(lockKey)) return;
      const tfVal = sanitizeAmount(document.getElementById(`edufair-tf-input-${id}`)?.value ?? 0);
      if (tfVal <= 0) {
        showToast('Masukkan Nominal Transfer yang valid.', 'error');
        return;
      }
      edufairInFlight.add(lockKey);
      if (actionEl) actionEl.disabled = true;
      try {
        await update(ref(db, `edufairs/${id}`), {
          uangTransport: true,
          bsTfAmount: tfVal,
          bsStatus: 'in_use',
          updatedAt: nowTs,
          updatedBy: actor
        });
        edufairState.editingTransportId = '';
        showToast(`Nominal Transfer disimpan (${formatRupiah(tfVal)}).`, 'success');
      } finally {
        edufairInFlight.delete(lockKey);
        if (actionEl) actionEl.disabled = false;
      }
      return;
    }

    if (action === 'edufair-close-inline') {
      edufairState.editingDetailId = '';
      edufairState.editingTransportId = '';
      edufairState.editingBsId = '';
      edufairState.editingPicsId = '';
      edufairState.editingRealisasiId = '';
      renderEdufairView({ force: true });
      return;
    }

    if (action === 'edufair-approve-request') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (!item) return;
      const patch = {
        approvalStatus: 'approved',
        approvedBy: actor,
        approvedAt: nowTs,
        updatedAt: nowTs,
        updatedBy: actor
      };
      if (item.transportRequested && item.transportRequestedAmount > 0 && !item.uangTransport) {
        patch.uangTransport = true;
        patch.bsTfAmount = item.transportRequestedAmount;
        patch.bsStatus = 'in_use';
      }
      await update(ref(db, `edufairs/${id}`), patch);
      showToast(`Request Edufair "${item.schoolName}" disetujui.`, 'success');
      return;
    }

    if (action === 'edufair-decline-request') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (!item) return;
      openConfirm({
        title: 'Tolak Request Edufair?',
        message: `Tolak permintaan Edufair "${item.schoolName}" (${item.date || '-'})?`,
        okText: 'Ya, Decline',
        danger: true,
        onConfirm: async () => {
          await update(ref(db, `edufairs/${id}`), {
            approvalStatus: 'declined',
            declinedBy: actor,
            declinedAt: serverNow(),
            updatedAt: serverNow(),
            updatedBy: actor
          });
          showToast(`Request Edufair "${item.schoolName}" ditolak.`, 'info');
        }
      });
      return;
    }

    if (action === 'edufair-approve-transport') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (!item) return;
      if (item.bsStatus === 'clear' && !isAdminOrMaster()) {
        showToast('Data BS sudah di-Clear & terkunci. Hanya Admin & Master yang dapat mengedit.', 'warning');
        return;
      }
      edufairState.editingTransportId = id;
      edufairState.editingDetailId = '';
      edufairState.editingBsId = '';
      edufairState.editingRealisasiId = '';
      renderEdufairView({ force: true });
      return;
    }

    if (action === 'edufair-toggle-realisasi-edit') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (item?.bsStatus === 'clear' && !isAdminOrMaster()) {
        showToast('Data BS sudah di-Clear & terkunci. Hanya Admin & Master yang dapat mengedit.', 'warning');
        return;
      }
      edufairState.editingRealisasiId = edufairState.editingRealisasiId === id ? '' : id;
      edufairState.editingBsId = '';
      edufairState.editingDetailId = '';
      edufairState.editingTransportId = '';
      renderEdufairView({ force: true });
      return;
    }

    if (action === 'edufair-approve-realisasi') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (!item) return;
      if (item.bsStatus === 'clear' && !isAdminOrMaster()) {
        showToast('Data BS sudah di-Clear & terkunci. Hanya Admin & Master yang dapat mengedit.', 'warning');
        return;
      }
      const correctedVal = sanitizeAmount(document.getElementById(`edufair-realisasi-review-${id}`)?.value ?? item.realisasiAmount);
      const computedReturn = item.bsTfAmount - correctedVal;
      const deficitChanged = computedReturn < 0 ? (computedReturn !== item.bsReturnAmount) : true;
      const nextDeficitPaid = computedReturn < 0 ? (deficitChanged ? false : Boolean(item.bsDeficitPaid)) : false;
      const nextBsStatus = item.bsStatus === 'clear' && !(computedReturn < 0 && !nextDeficitPaid) ? 'clear' : 'pending';
      await update(ref(db, `edufairs/${id}`), {
        realisasiAmount: correctedVal,
        realisasiStatus: 'approved',
        realisasiApprovedBy: actor,
        realisasiApprovedAt: nowTs,
        bsReturnAmount: computedReturn,
        bsDeficitPaid: nextDeficitPaid,
        bsDeficitPaidBy: nextDeficitPaid ? (item.bsDeficitPaidBy || null) : null,
        bsDeficitPaidByUid: nextDeficitPaid ? (item.bsDeficitPaidByUid || null) : null,
        bsDeficitPaidAt: nextDeficitPaid ? (item.bsDeficitPaidAt || null) : null,
        bsStatus: nextBsStatus,
        updatedAt: nowTs,
        updatedBy: actor
      });
      edufairState.editingRealisasiId = '';
      if (computedReturn < 0) {
        showToast(`Realisasi disetujui (${formatRupiah(correctedVal)}) • Kurang ke PIC ${formatRupiah(Math.abs(computedReturn))} (perlu ditransfer BPH).`, 'warning');
      } else {
        showToast(`Realisasi disetujui (${formatRupiah(correctedVal)}) & masuk perhitungan BS Edufair.`, 'success');
      }
      return;
    }

    if (action === 'edufair-member-toggle-req') {
      const picId = state.linkedPicId;
      if (!picId) return;
      edufairState.memberReqOpen = !edufairState.memberReqOpen;
      if (edufairState.memberReqOpen) {
        if (!edufairState.memberReqDate) edufairState.memberReqDate = todayISO();
        if (!edufairState.memberReqPicIds.includes(picId)) {
          edufairState.memberReqPicIds = [picId];
        }
      }
      rerenderActiveEdufairSurfaces();
      return;
    }

    if (action === 'edufair-member-toggle-req-transport') {
      syncMemberReqDraftFromDom();
      edufairState.memberReqTransport = !edufairState.memberReqTransport;
      rerenderActiveEdufairSurfaces();
      return;
    }

    if (action === 'edufair-member-save-req') {
      const picId = state.linkedPicId;
      if (!picId || edufairInFlight.has('member-save-req')) return;
      syncMemberReqDraftFromDom();
      const schoolName = clampText(edufairState.memberReqSchool, 160);
      const date = String(edufairState.memberReqDate || '').trim();
      const departureTime = String(edufairState.memberReqTime || '').trim();
      const wantTransport = Boolean(edufairState.memberReqTransport);
      const reqTfAmt = wantTransport ? sanitizeAmount(edufairState.memberReqTfAmount) : 0;
      if (!schoolName) {
        showToast('Nama Sekolah wajib diisi.', 'error');
        return;
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        showToast('Tanggal keberangkatan tidak valid.', 'error');
        return;
      }
      if (parseTimeToMinutes(departureTime) === null) {
        showToast('Jam Berangkat tidak valid.', 'error');
        return;
      }
      if (wantTransport && reqTfAmt <= 0) {
        showToast('Masukkan estimasi nominal Uang Transport.', 'error');
        return;
      }
      edufairInFlight.add('member-save-req');
      if (actionEl) actionEl.disabled = true;
      try {
        const assignedMap = { [picId]: true };
        edufairState.memberReqPicIds.forEach((pid) => { if (pid) assignedMap[pid] = true; });
        const newId = push(ref(db, 'edufairs')).key;
        await update(ref(db, `edufairs/${newId}`), {
          schoolName,
          date,
          departureTime,
          assignedPicIds: assignedMap,
          status: 'active',
          approvalStatus: 'pending',
          requestedBy: actor,
          requestedByPicId: picId,
          requestedAt: nowTs,
          uangTransport: false,
          transportRequested: wantTransport,
          transportRequestedAmount: reqTfAmt,
          bsTfAmount: 0,
          bsReturnAmount: 0,
          bsStatus: 'in_use',
          realisasiAmount: 0,
          realisasiStatus: 'none',
          createdAt: nowTs,
          createdBy: actor,
          updatedAt: nowTs,
          updatedBy: actor
        });
        edufairState.memberReqOpen = false;
        edufairState.memberReqSchool = '';
        edufairState.memberReqDate = todayISO();
        edufairState.memberReqTime = '07:00';
        edufairState.memberReqTransport = false;
        edufairState.memberReqTfAmount = '';
        edufairState.memberReqPicIds = [picId];
        edufairState.memberReqPicSearch = '';
        rerenderActiveEdufairSurfaces();
        showToast(`Request Edufair "${schoolName}" dikirim & menunggu approval BPH/Admin.`, 'success');
      } finally {
        edufairInFlight.delete('member-save-req');
        if (actionEl) actionEl.disabled = false;
      }
      return;
    }

    if (action === 'edufair-member-open-transport-req') {
      const id = String(actionEl?.dataset?.id || '').trim();
      if (!id) {
        if (!edufairState.memberReqOpen) {
          showToast('Pilih Edufair yang sudah Approved atau ajukan Request Edufair baru dengan Uang Transport.', 'info');
        }
        edufairState.memberTransportReqId = '';
        rerenderActiveEdufairSurfaces();
        return;
      }
      edufairState.memberTransportReqId = edufairState.memberTransportReqId === id ? '' : id;
      rerenderActiveEdufairSurfaces();
      return;
    }

    if (action === 'edufair-member-save-transport-req') {
      const picId = state.linkedPicId;
      const id = String(actionEl?.dataset?.id || '').trim();
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (!picId || !item || item.approvalStatus !== 'approved' || item.status === 'cancelled') return;
      const amt = sanitizeAmount(document.getElementById(`member-tr-amt-${id}`)?.value ?? 0);
      if (amt <= 0) {
        showToast('Masukkan nominal request Uang Transport yang valid.', 'error');
        return;
      }
      await update(ref(db, `edufairs/${id}`), {
        transportRequested: true,
        transportRequestedAmount: amt,
        updatedAt: nowTs,
        updatedBy: actor
      });
      edufairState.memberTransportReqId = '';
      rerenderActiveEdufairSurfaces();
      showToast(`Request Uang Transport (${formatRupiah(amt)}) dikirim ke BPH/Admin.`, 'success');
      return;
    }

    if (action === 'edufair-member-submit-realisasi') {
      const picId = state.linkedPicId;
      const id = String(actionEl?.dataset?.id || '').trim();
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (!picId || !item || item.approvalStatus !== 'approved' || !item.uangTransport || item.bsStatus === 'clear') return;
      if (item.realisasiStatus === 'pending' || item.realisasiStatus === 'approved') {
        showToast('Nominal Realisasi sudah disubmit dan terkunci.', 'info');
        return;
      }
      const amt = sanitizeAmount(document.getElementById(`member-realisasi-input-${id}`)?.value ?? 0);
      if (amt <= 0) {
        showToast('Masukkan nominal Realisasi terpakai yang valid.', 'error');
        return;
      }
      const deficitNotice = amt > item.bsTfAmount
        ? ` Nominal melebihi dana transfer sebesar ${formatRupiah(amt - item.bsTfAmount)} (kekurangan transfer BPH akan dicatat setelah disetujui).`
        : '';
      // Double verification before Member submits Realisasi
      openConfirm({
        title: 'Verifikasi Realisasi (1/2)',
        message: `Nominal Realisasi untuk "${item.schoolName}" sebesar ${formatRupiah(amt)}. Pastikan nominal sudah sesuai dengan bukti/pengeluaran.${deficitNotice}`,
        okText: 'Lanjut Verifikasi',
        onConfirm: () => {
          setTimeout(() => {
            openConfirm({
              title: 'Konfirmasi Akhir Submit Realisasi (2/2)',
              message: `Setelah Anda menyetujui, nominal Realisasi (${formatRupiah(amt)}) akan terkunci dan tidak dapat diedit lagi oleh PIC selama menunggu Approval BPH/Admin. Lanjutkan?`,
              okText: 'Ya, Kirim & Kunci',
              danger: true,
              onConfirm: async () => {
                const ts = serverNow();
                await update(ref(db, `edufairs/${id}`), {
                  realisasiAmount: amt,
                  realisasiStatus: 'pending',
                  realisasiSubmittedBy: actor,
                  realisasiSubmittedAt: ts,
                  updatedAt: ts,
                  updatedBy: actor
                });
                rerenderActiveEdufairSurfaces();
                showToast('Realisasi terkirim & terkunci menunggu approval BPH/Admin.', 'success');
              }
            });
          }, 80);
        }
      });
      return;
    }

    if (action === 'edufair-toggle-bs-edit') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (item?.bsStatus === 'clear' && !isAdminOrMaster()) {
        showToast('Data BS sudah di-Clear & terkunci. Hanya Admin & Master yang dapat mengedit.', 'warning');
        return;
      }
      if (item?.realisasiStatus === 'approved' && !isAdminOrMaster()) {
        showToast('Realisasi sudah di-Approve & terkunci. Hanya Admin & Master yang dapat mengubah Jumlah Realisasi.', 'warning');
        return;
      }
      edufairState.editingBsId = edufairState.editingBsId === id ? '' : id;
      edufairState.editingDetailId = '';
      edufairState.editingTransportId = '';
      edufairState.editingRealisasiId = '';
      renderEdufairView({ force: true });
      return;
    }

    if (action === 'edufair-save-bs') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const lockKey = `save-bs:${id}`;
      if (!id || edufairInFlight.has(lockKey)) return;
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (item?.bsStatus === 'clear' && !isAdminOrMaster()) {
        showToast('Data BS sudah di-Clear & terkunci. Hanya Admin & Master yang dapat mengedit.', 'warning');
        return;
      }
      if (item?.realisasiStatus === 'approved' && !isAdminOrMaster()) {
        showToast('Realisasi sudah di-Approve & terkunci. Hanya Admin & Master yang dapat mengubah Jumlah Realisasi.', 'warning');
        return;
      }
      const tfAmount = sanitizeAmount(document.getElementById(`edufair-bs-tf-${id}`)?.value ?? 0);
      const realisasiEl = document.getElementById(`edufair-bs-realisasi-${id}`);
      const realisasiAmount = sanitizeAmount(realisasiEl?.value ?? 0);
      const returnAmount = tfAmount - realisasiAmount;
      const deficitChanged = returnAmount < 0 ? (returnAmount !== (item?.bsReturnAmount ?? 0)) : true;
      const nextDeficitPaid = returnAmount < 0 ? (deficitChanged ? false : Boolean(item?.bsDeficitPaid)) : false;
      const statusEl = document.getElementById(`edufair-bs-status-${id}`);
      const rawStatus = statusEl
        ? statusEl.value
        : (item?.bsStatus === 'clear' ? 'clear' : 'pending');
      const bsStatus = (rawStatus === 'clear' && isAdminOrMaster() && !(returnAmount < 0 && !nextDeficitPaid))
        ? 'clear'
        : (rawStatus === 'in_use' ? 'in_use' : 'pending');
      edufairInFlight.add(lockKey);
      if (actionEl) actionEl.disabled = true;
      try {
        await update(ref(db, `edufairs/${id}`), {
          bsTfAmount: tfAmount,
          bsReturnAmount: returnAmount,
          bsDeficitPaid: nextDeficitPaid,
          bsDeficitPaidBy: nextDeficitPaid ? (item?.bsDeficitPaidBy || null) : null,
          bsDeficitPaidByUid: nextDeficitPaid ? (item?.bsDeficitPaidByUid || null) : null,
          bsDeficitPaidAt: nextDeficitPaid ? (item?.bsDeficitPaidAt || null) : null,
          realisasiAmount,
          realisasiStatus: 'approved',
          realisasiSubmittedBy: item?.realisasiSubmittedBy || actor,
          realisasiApprovedBy: actor,
          realisasiApprovedAt: nowTs,
          bsStatus,
          updatedAt: nowTs,
          updatedBy: actor
        });
        edufairState.editingBsId = '';
        if (returnAmount < 0) {
          showToast(`Realisasi disimpan (${formatRupiah(realisasiAmount)}) • Kurang ke PIC ${formatRupiah(Math.abs(returnAmount))} (perlu transfer BPH).`, 'warning');
        } else {
          showToast(`Realisasi disimpan (${formatRupiah(realisasiAmount)}) • Balik otomatis ${formatSignedRupiah(returnAmount)}.`, 'success');
        }
      } finally {
        edufairInFlight.delete(lockKey);
        if (actionEl) actionEl.disabled = false;
      }
      return;
    }

    if (action === 'edufair-bs-clear') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const nextStatus = actionEl?.dataset?.nextStatus === 'pending' ? 'pending' : 'clear';
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (!id || !item) return;

      if (nextStatus === 'pending') {
        if (!isAdminOrMaster()) {
          showToast('Data BS yang sudah di-Clear hanya dapat dibuka kembali oleh Admin & Master.', 'warning');
          return;
        }
        await update(ref(db, `edufairs/${id}`), {
          bsStatus: 'pending',
          bsLocked: false,
          updatedAt: nowTs,
          updatedBy: actor
        });
        showToast('Status BS dikembalikan ke Pending oleh Admin/Master.', 'info');
        return;
      }

      if (item.realisasiStatus === 'pending') {
        showToast('Approve nominal Realisasi PIC terlebih dahulu sebelum menandai Clear.', 'warning');
        return;
      }
      if (item.bsReturnAmount < 0 && !item.bsDeficitPaid) {
        showToast(`Konfirmasi transfer kekurangan (${formatRupiah(Math.abs(item.bsReturnAmount))}) ke PIC terlebih dahulu sebelum menandai Clear.`, 'warning');
        return;
      }

      // Double verification for Clear (permanent lock; only Admin/Master can edit after Clear)
      openConfirm({
        title: 'Konfirmasi Clear BS Edufair (1/2)',
        message: `Tandai BS Edufair "${item.schoolName}" (${item.date || '-'}) sebagai CLEAR? Pastikan seluruh nominal transfer dan balik sudah sesuai.`,
        okText: 'Lanjut Verifikasi',
        onConfirm: () => {
          setTimeout(() => {
            openConfirm({
              title: 'Konfirmasi Permanen — Kunci Status Clear (2/2)',
              message: `Setelah Anda menyetujui, status akan dikunci dan data tidak dapat diedit lagi (hanya Admin & Master yang memiliki akses koreksi). Identitas Anda (${actor}) akan dicatat. Lanjutkan?`,
              okText: 'Ya, Kunci & Clear',
              danger: true,
              onConfirm: async () => {
                const ts = serverNow();
                await update(ref(db, `edufairs/${id}`), {
                  bsStatus: 'clear',
                  bsLocked: true,
                  bsClearedBy: actor,
                  bsClearedByUid: state.user?.uid || '',
                  bsClearedAt: ts,
                  updatedAt: ts,
                  updatedBy: actor
                });
                edufairState.editingBsId = '';
                edufairState.editingDetailId = '';
                edufairState.editingPicsId = '';
                edufairState.editingTransportId = '';
                showToast(`BS Edufair dikunci & ditandai Clear oleh ${actor}.`, 'success');
              }
            });
          }, 80);
        }
      });
      return;
    }

    if (action === 'edufair-confirm-deficit-paid') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (!id || !item || item.bsReturnAmount >= 0 || item.bsDeficitPaid) return;
      const shortfall = Math.abs(item.bsReturnAmount);
      const picNames = item.assignedPicIds.map((pid) => state.pics?.[pid]?.name || pid).filter(Boolean).join(', ') || 'PIC Edufair';
      openConfirm({
        title: 'Konfirmasi Transfer Kekurangan ke PIC',
        message: `Konfirmasi bahwa BPH sudah mentransfer uang kekurangan sebesar ${formatRupiah(shortfall)} kepada PIC (${picNames}) untuk Edufair "${item.schoolName}"? Identitas Anda (${actor}) akan dicatat.`,
        okText: 'Ya, Sudah Ditransfer',
        onConfirm: async () => {
          const ts = serverNow();
          await update(ref(db, `edufairs/${id}`), {
            bsDeficitPaid: true,
            bsDeficitPaidBy: actor,
            bsDeficitPaidByUid: state.user?.uid || '',
            bsDeficitPaidAt: ts,
            updatedAt: ts,
            updatedBy: actor
          });
          rerenderActiveEdufairSurfaces();
          showToast(`Transfer kekurangan ${formatRupiah(shortfall)} ke PIC dikonfirmasi oleh ${actor}.`, 'success');
        }
      });
      return;
    }

    if (action === 'edufair-toggle-pic-edit') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (item?.bsStatus === 'clear' && !isAdminOrMaster()) {
        showToast('Data sudah di-Clear & terkunci. Hanya Admin & Master yang dapat mengedit.', 'warning');
        return;
      }
      if (edufairState.editingPicsId === id) {
        edufairState.editingPicsId = '';
      } else {
        edufairState.editingPicsId = id;
        edufairState.editingDetailId = '';
        edufairState.editPicIds = item ? [...item.assignedPicIds] : [];
        edufairState.editPicSearch = '';
      }
      renderEdufairView({ force: true });
      return;
    }

    if (action === 'edufair-save-pics') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      if (!id) return;
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (item?.bsStatus === 'clear' && !isAdminOrMaster()) {
        showToast('Data sudah di-Clear & terkunci. Hanya Admin & Master yang dapat mengedit.', 'warning');
        return;
      }
      const assignedMap = {};
      edufairState.editPicIds.forEach((pid) => { assignedMap[pid] = true; });
      await update(ref(db, `edufairs/${id}`), {
        assignedPicIds: assignedMap,
        updatedAt: nowTs,
        updatedBy: actor
      });
      edufairState.editingPicsId = '';
      showToast('Daftar PIC Edufair diperbarui.', 'success');
      return;
    }

    if (action === 'edufair-self-assign') {
      if (!canSelfAssignEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const selfPicId = state.linkedPicId;
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (!item || !selfPicId || item.status === 'cancelled') return;
      const currentlyIn = item.assignedPicIds.includes(selfPicId);
      if (currentlyIn && item.attendance?.[selfPicId]?.checkIn) {
        showToast('Tidak dapat batal assign karena absen Edufair sudah disubmit.', 'error');
        return;
      }
      await update(ref(db, `edufairs/${id}/assignedPicIds`), {
        [selfPicId]: currentlyIn ? null : true
      });
      showToast(currentlyIn ? 'Assign diri dibatalkan.' : 'Berhasil assign diri ke Edufair.', 'success');
      return;
    }

    if (action === 'edufair-toggle-cancel') {
      if (!canManageEdufair()) return;
      const id = String(actionEl?.dataset?.id || '').trim();
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (!item) return;
      if (item.bsStatus === 'clear' && !isAdminOrMaster()) {
        showToast('Data sudah di-Clear & terkunci. Hanya Admin & Master yang dapat mengubah.', 'warning');
        return;
      }
      const nextStatus = item.status === 'cancelled' ? 'active' : 'cancelled';
      const applyToggle = async () => {
        await update(ref(db, `edufairs/${id}`), {
          status: nextStatus,
          updatedAt: serverNow(),
          updatedBy: actor
        });
        if (nextStatus === 'cancelled') {
          if (edufairState.editingDetailId === id) edufairState.editingDetailId = '';
          if (edufairState.editingTransportId === id) edufairState.editingTransportId = '';
          if (edufairState.editingBsId === id) edufairState.editingBsId = '';
          if (edufairState.editingPicsId === id) edufairState.editingPicsId = '';
        }
        showToast(nextStatus === 'cancelled' ? 'Edufair ditandai Cancel.' : 'Edufair diaktifkan kembali.', 'info');
      };
      if (nextStatus === 'cancelled') {
        const hasOpenBs = item.uangTransport && item.bsTfAmount > 0 && item.bsStatus !== 'clear';
        const attCount = Object.values(item.attendance || {}).filter((r) => r && r.checkIn && r.checkOut).length;
        const notes = [];
        if (hasOpenBs) notes.push(`BS belum Clear (${formatRupiah(item.bsTfAmount)})`);
        if (attCount > 0) notes.push(`${attCount} data absen PIC`);
        const extra = notes.length ? ` Perhatian: ${notes.join(' & ')} akan disembunyikan dari rekap selama status Cancel.` : '';
        openConfirm({
          title: 'Tandai Edufair Cancel?',
          message: `Tandai "${item.schoolName}" (${item.date || '-'}) sebagai Cancel?${extra}`,
          okText: 'Ya, Cancel',
          danger: true,
          onConfirm: applyToggle
        });
        return;
      }
      await applyToggle();
      return;
    }

    if (action === 'edufair-delete') {
      if (!canDeleteEdufair()) {
        showToast('Hanya Admin & Master yang dapat menghapus list Edufair.', 'error');
        return;
      }
      const id = String(actionEl?.dataset?.id || '').trim();
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (!item) return;
      openConfirm({
        title: 'Hapus List Edufair?',
        message: `Hapus "${item.schoolName}" (${item.date || '-'}) beserta catatan BS & absennya secara permanen?`,
        okText: 'Ya, Hapus',
        danger: true,
        onConfirm: async () => {
          try {
            await update(ref(db), { [`edufairs/${id}`]: null });
            showToast('List Edufair dihapus.', 'info');
          } catch (err) {
            showToast(`Gagal menghapus Edufair: ${err?.message || err}`, 'error');
          }
        }
      });
      return;
    }

    if (action === 'edufair-member-submit-absen') {
      const picId = state.linkedPicId;
      const id = String(actionEl?.dataset?.id || '').trim();
      const lockKey = `submit-absen:${id}:${picId}`;
      if (edufairInFlight.has(lockKey)) return;
      const item = getNormalizedEdufairs().find((x) => x.id === id);
      if (!picId || !item || item.status === 'cancelled' || !item.assignedPicIds.includes(picId)) return;
      if (item.attendance?.[picId]?.checkIn && item.attendance?.[picId]?.checkOut) {
        showToast('Absen Edufair sudah disubmit dan terkunci.', 'info');
        return;
      }
      const checkIn = String(document.getElementById(`member-edu-in-${id}`)?.value || '').trim();
      const checkOut = String(document.getElementById(`member-edu-out-${id}`)?.value || '').trim();
      const startMin = parseTimeToMinutes(checkIn);
      const endMin = parseTimeToMinutes(checkOut);
      if (startMin === null || endMin === null || endMin <= startMin) {
        showToast('Jam Pulang harus lebih besar dari Jam Masuk.', 'error');
        return;
      }
      openConfirm({
        title: 'Konfirmasi Submit Absen Edufair',
        message: `Submit absen untuk ${item.schoolName} (Masuk ${checkIn} – Pulang ${checkOut})? Setelah disubmit, data terkunci dan hanya Admin/Master yang dapat mengedit.`,
        okText: 'Ya, Submit',
        onConfirm: async () => {
          if (edufairInFlight.has(lockKey)) return;
          edufairInFlight.add(lockKey);
          try {
            const picName = String(state.memberPic?.name || state.pics?.[picId]?.name || actor).trim();
            const ts = serverNow();
            await update(ref(db, `edufairs/${id}/attendance/${picId}`), {
              picName,
              checkIn,
              checkOut,
              locked: true,
              submittedAt: ts,
              submittedBy: actor,
              updatedAt: ts,
              updatedBy: actor
            });
            showToast('Absen Edufair berhasil disubmit & terkunci.', 'success');
          } catch (err) {
            showToast(`Gagal submit absen Edufair: ${err?.message || err}`, 'error');
          } finally {
            edufairInFlight.delete(lockKey);
          }
        }
      });
      return;
    }

    if (action === 'edufair-absen-apply-filter') {
      if (!canViewAbsenEdufair()) return;
      const s = String(document.getElementById('edufair-absen-start')?.value || '').trim();
      const e = String(document.getElementById('edufair-absen-end')?.value || '').trim();
      if (s && e && s > e) {
        showToast('Tanggal mulai tidak boleh lebih besar dari tanggal akhir.', 'error');
        return;
      }
      edufairState.absenStartDate = s;
      edufairState.absenEndDate = e;
      renderEdufairView({ force: true });
      return;
    }

    if (action === 'edufair-absen-reset-filter') {
      if (!canViewAbsenEdufair()) return;
      edufairState.absenStartDate = '';
      edufairState.absenEndDate = '';
      renderEdufairView({ force: true });
      return;
    }

    if (action === 'edufair-adm-edit-absen') {
      if (!isAdminOrMaster()) return;
      edufairState.editingAbsenKey = String(actionEl?.dataset?.key || '').trim();
      rerenderActiveEdufairSurfaces();
      return;
    }

    if (action === 'edufair-adm-save-absen') {
      if (!isAdminOrMaster()) return;
      const edufairId = String(actionEl?.dataset?.edufairId || '').trim();
      const picId = String(actionEl?.dataset?.picId || '').trim();
      const key = `${edufairId}__${picId}`;
      const checkIn = String(document.getElementById(`edufair-adm-in-${key}`)?.value || '').trim();
      const checkOut = String(document.getElementById(`edufair-adm-out-${key}`)?.value || '').trim();
      const startMin = parseTimeToMinutes(checkIn);
      const endMin = parseTimeToMinutes(checkOut);
      if (startMin === null || endMin === null || endMin <= startMin) {
        showToast('Jam Pulang harus lebih besar dari Jam Masuk.', 'error');
        return;
      }
      await update(ref(db, `edufairs/${edufairId}/attendance/${picId}`), {
        checkIn,
        checkOut,
        updatedAt: nowTs,
        updatedBy: actor
      });
      edufairState.editingAbsenKey = '';
      rerenderActiveEdufairSurfaces();
      showToast('Jam absen Edufair diperbarui.', 'success');
      return;
    }
  } catch (err) {
    showToast(`Gagal memproses aksi Edufair: ${err?.message || err}`, 'error');
  }
}

export {
  sortEdufairsByDate,
  computeEdufairWage,
  ensureEdufairSubscribed,
  resetEdufairState,
  renderEdufairView,
  renderMemberEdufairSection,
  renderMemberEdufairAttendanceHtml,
  renderAbsenEdufairSectionHtml,
  handleEdufairAction
};
