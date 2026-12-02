// ==================== 2. APP STATE ====================
const _initNow = new Date();
const _initTodayISO = `${_initNow.getFullYear()}-${String(_initNow.getMonth() + 1).padStart(2, '0')}-${String(_initNow.getDate()).padStart(2, '0')}`;

const state = {
  user: null,
  isAdmin: false,
  isMaster: false,
  isMember: false,
  accountRole: 'guest', // 'guest' | 'master' | 'admin' | 'member'
  accountStatus: 'guest', // 'guest' | 'active' | 'deactive'
  accountLabel: '', // non-sensitive public display label (used in /rooms createdBy/updatedBy)
  linkedPicId: null, // linked /pics/{picId} for Member (PIC) accounts
  permissions: {}, // dynamic permission booleans from /userPermissions/{uid}
  accountSelfUnsub: null,
  permissionsSelfUnsub: null,
  authResolved: false,
  justLoggedIn: false,
  loaded: false,
  connected: false,
  serverTimeOffsetMs: 0,
  serverTimeOffsetReady: false,
  view: 'monitor', // 'workspace' | 'monitor' | 'room' | 'history' | 'jadwal' | 'pic-data' | 'pic-detail' | 'accounts' | 'account-detail' | 'account-logs' | 'my-profile' | 'my-attendance'
  selectedRoomId: null,
  selectedPicId: null,
  selectedAccountUid: null,
  historyDetailRoomId: null,
  historySearch: '',
  rooms: {}, // active (and legacy history) rooms from /rooms
  historyRooms: {}, // protected admin-only history archive from /history (lazy paginated)
  historyUnsub: null,
  historyLimit: 50,
  historyHasMore: false,
  historyLoading: false,
  historySubscribed: false,
  hasSeparateHistoryAccess: false,
  // Modular PIC Nodes (Admin Only, separated to avoid cross-module bloat)
  pics: {}, // /pics/<picId> -> { name, major, active, linkedUid, createdAt, updatedAt }
  picSchedules: {}, // /picSchedules/<picId> -> { senin: [...], selasa: [...], ... }
  picProfilesCache: {}, // /picProfiles/<picId> -> loaded on-demand ONLY on Daftar/Detail/Edit PIC (never on #jadwal)
  picProfilesAllLoaded: false,
  picProfilesLoading: false,
  picsUnsub: null,
  picSchedulesUnsub: null,
  picAccessError: false,
  // Member Portal Self-Only PIC Data (subscribed ONLY to own linkedPicId)
  memberPic: null,
  memberProfile: null,
  memberSchedule: null,
  memberAttendance: {},
  memberPicLoading: false,
  memberPicUnsubs: [],
  memberProfileEditMode: false,
  memberProfileDraft: null,
  // Master-Only Account Management State (lazy subscribed ONLY when Master opens Account Management)
  managedAccounts: {}, // /userAccounts/<uid>
  managedPermissions: {}, // /userPermissions/<uid>
  managedAccountsUnsub: null,
  managedPermissionsUnsub: null,
  managedAccountsLoaded: false,
  accountSearch: '',
  accountRoleFilter: 'all', // 'all' | 'Member' | 'Admin'
  bulkAccountRows: [],
  bulkAccountSourceName: '',
  bulkAccountRunning: false,
  bulkAccountProgress: { done: 0, total: 0, success: 0, exists: 0, failed: 0, linked: 0 },
  accountLogs: [], // latest 100 entries from /accountLogs (lazy subscribed ONLY on #account-logs)
  accountLogsUnsub: null,
  accountLogsLoading: false,
  accountLogsFilter: 'all', // 'all' | 'auth' | 'account' | 'rundown' | 'pic' | 'secret'
  // PIC Module UI state
  picSearch: '',
  picSort: 'az', // 'az' | 'za' | 'newest'
  picMajorFilter: [], // array of selected major codes e.g. ['DKV', 'IF']
  picMajorDropdownOpen: false,
  jadwalDate: _initTodayISO,
  jadwalStartTime: '08:00',
  jadwalEndTime: '15:00',
  jadwalSearched: false,
  jadwalStatusFilter: 'all', // 'all' | 'green' | 'yellow' | 'orange' | 'red'
  jadwalCalendarOpen: false,
  jadwalCalYear: _initNow.getFullYear(),
  jadwalCalMonth: _initNow.getMonth(),
  picEditDraft: null,
  picCropSession: null,
  picCropMode: null, // 'picker' | 'crop' | null
  picBulkRows: [],
  picBulkDuplicateMode: 'update', // 'update' | 'skip'
  picBulkSourceName: '',
  // Rundown Draft & Importer
  draftItems: [], // optional inline rundown items when creating a new room
  geminiApiKey: '', // loaded securely from /adminSecrets/geminiApiKey for Admin only
  importTarget: 'room', // 'draft' | 'room'
  importPendingFile: null, // { file, kind: 'image'|'pdf'|'spreadsheet', previewUrl }
  importItems: [], // editable parsed rows inside modal-import
  confirmCallback: null
};

export {
  state
};
