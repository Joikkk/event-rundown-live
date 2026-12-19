// ==================== 2. APP STATE ====================
const _initNow = new Date();
const _initTodayISO = `${_initNow.getFullYear()}-${String(_initNow.getMonth() + 1).padStart(2, '0')}-${String(_initNow.getDate()).padStart(2, '0')}`;

const state = {
  user: null,
  isAdmin: false,
  isMaster: false,
  isMember: false,
  accountRole: 'guest', // 'guest' | 'master' | 'admin' | 'koor' | 'member'
  accountStatus: 'guest', // 'guest' | 'active' | 'deactive'
  accountLabel: '', // non-sensitive public display label (used in /rooms createdBy/updatedBy)
  linkedPicId: null, // linked /pics/{picId} for Member (PIC) or Koor accounts
  ownPhotoDataUrl: '', // cached photoDataUrl for signed-in user avatar
  permissions: {}, // dynamic permission booleans from /userPermissions/{uid}
  accountSelfUnsub: null,
  permissionsSelfUnsub: null,
  authResolved: false,
  justLoggedIn: false,
  loaded: false,
  connected: false,
  serverTimeOffsetMs: 0,
  serverTimeOffsetReady: false,
  view: 'monitor', // 'workspace' | 'monitor' | 'room' | 'history' | 'jadwal' | 'pic-data' | 'pic-detail' | 'absensi' | 'accounts' | 'account-detail' | 'account-logs' | 'my-profile' | 'my-attendance'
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
  pics: {}, // /pics/<picId> -> { name, major, active, linkedUid, accountRole, createdAt, updatedAt }
  picSchedules: {}, // /picSchedules/<picId> -> { senin: [...], selasa: [...], ... }
  picProfilesCache: {}, // /picProfiles/<picId> -> loaded on-demand ONLY on Daftar/Detail/Edit PIC (never on #jadwal)
  picProfilesAllLoaded: false,
  picProfilesLoading: false,
  picsUnsub: null,
  picSchedulesUnsub: null,
  picAccessError: false,
  // Event Groups & Attendance Module (Admin / Koor)
  eventGroups: {}, // /eventGroups/<eventGroupId>
  allPicAttendance: {}, // /picAttendance/<picId>/<eventGroupId>
  eventGroupsUnsub: null,
  allPicAttendanceUnsub: null,
  edufairsUnsub: null,
  edufairPicProfilesUnsub: null,
  attendanceLoaded: false,
  absensiTab: 'events', // 'events' | 'pic-fee'
  absensiExpandedDate: null,
  absensiFilter: 'all', // 'all' | 'pending' | 'paid'
  absensiSearch: '',
  picFeeSearch: '',
  picFeeFilter: 'all', // 'all' | 'waiting' | 'koor' | 'pic'
  picFeeSelectedPicId: null,
  picFeeSelectMode: false,
  picFeeSelectedKeys: [], // array of eventGroupIds selected in bulk mode
  pendingDeclineTarget: null, // { picId, eventGroupId, picName, eventName }
  editingEventGroupId: null, // for quick edit assign PIC modal
  // Member Portal Self-Only PIC Data (subscribed ONLY to own linkedPicId)
  memberPic: null,
  memberProfile: null,
  memberSchedule: null,
  memberAttendance: {},
  memberAttendanceFilter: 'all', // 'all' | 'waiting_approval' | 'pending' | 'waiting' | 'paid' | 'rejected'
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
  accountRoleFilter: 'all', // 'all' | 'Admin' | 'Koor' | 'Member'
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
  picSort: 'gen-desc', // 'gen-desc' | 'gen-asc' | 'az' | 'za' | 'newest'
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
  // Rundown Draft, Event Group & Assign PIC Draft
  draftItems: [], // optional inline rundown items when creating a new room
  roomEventGroupMode: 'new', // 'new' | 'existing'
  roomEventGroupId: '', // selected existing eventGroupId or editing room's eventGroupId
  roomAssignDraft: [], // [{ picId, name, assigneeRole: 'PIC'|'Koor', jobdesk: '', fee: 0 }]
  roomAssignSearch: '',
  roomAssignPickerOpen: false,
  geminiApiKey: '', // loaded from /adminSecrets/geminiApiKey for Admin only
  importTarget: 'room', // 'draft' | 'room'
  importPendingFile: null, // { file, kind: 'image'|'pdf'|'spreadsheet', previewUrl }
  importItems: [], // editable parsed rows inside modal-import
  // Recruitment & Applicant Mode State
  isApplicant: false,
  applicantPeriodId: null,
  applicantData: null,
  applicantConfig: null,
  applicantSections: null,
  applicantForms: {},
  applicantPhoto: '',
  applicantUnsubs: [],
  applicantActiveSectionId: null,
  applicantSaving: false,
  pendingRedirectHash: '',
  roomsUnsub: null,
  publicOprecStatus: {
    loaded: false,
    activePeriodId: null,
    name: '',
    gen: '',
    isOpen: false,
    closeAt: null
  },
  // BPH Recruitment Dashboard State
  recruitmentActivePeriodId: null,
  recruitmentPeriodList: {},
  recruitmentSelectedPeriodId: null,
  recruitmentConfig: null,
  recruitmentSections: {},
  recruitmentApplicants: {},
  recruitmentTab: 'applicants', // 'applicants' | 'settings' (Phase 2/3: 'selection' | 'schedule')
  recruitmentSearch: '',
  recruitmentFilterProgress: 'all', // 'all' | 'incomplete' | 'zero' | 'complete'
  recruitmentFilterFollowUp: 'all', // 'all' | 'none' | 'done'
  recruitmentFilterMajor: 'all',
  recruitmentFilterStatus: 'all',
  recruitmentPage: 1,
  recruitmentSelectedUids: [],
  recruitmentDetailUid: null,
  recruitmentUnsubs: [],
  recruitmentPeriodUnsubs: [],
  recruitmentLoaded: false,
  picCropOnApply: null,
  confirmCallback: null
};

export {
  state
};
