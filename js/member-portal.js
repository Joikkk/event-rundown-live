import {
  checkAndPerformAutoCheckIn,
  renderMemberAttendanceSection,
  renderMemberUangKasSection
} from './attendance.js';
import {
  renderMemberEdufairSection
} from './edufair.js';
import {
  EmailAuthProvider,
  db,
  onValue,
  reauthenticateWithCredential,
  ref,
  update,
  updatePassword
} from './firebase.js';
import {
  scheduleRender,
  unmountProtectedView
} from './main.js';
import {
  canAccessSelfPortal,
  getActorLabel,
  hasPermission,
  isBphUser,
  isCaBphUser,
  logAccountActivity,
  resolveDefaultBankAccountName
} from './permissions.js';
import {
  PIC_DAYS,
  PIC_MAJORS,
  ensureRegulerSubscribed,
  getPicMajorMeta,
  normalizeDaySlots,
  normalizePicPhoneForStorage,
  renderMemberRegulerSectionHtml,
  renderPicScheduleOverridesSection,
  renderWeeklyTimetableGrid,
  resolvePicMajorCode,
  sanitizePicPhoneDigits,
  serializeDateOverridesMap
} from './pic.js';
import { state } from './state.js';
import {
  computeNextSuggestedSlot,
  icon,
  renderDaySummaryPills,
  renderProfileInfoColumns,
  renderWeeklyScheduleEditorDays,
  validateAndCleanWeeklySchedule
} from './ui-kit.js';
import {
  clampText,
  closeModal,
  escapeHtml,
  getSafePhotoDataUrl,
  handleWriteError,
  isHeicImageFile,
  normalizeImageFileForBrowser,
  openModal,
  sanitizePhotoDataUrlForWrite,
  showToast
} from './utils.js';

// ==================== MEMBER PORTAL & SELF-SERVICE PASSWORD ====================
function unsubscribeMemberPicData() {
  if (Array.isArray(state.memberPicUnsubs)) {
    state.memberPicUnsubs.forEach((fn) => {
      if (typeof fn === 'function') {
        try { fn(); } catch (_) {}
      }
    });
  }
  state.memberPicUnsubs = [];
  state.memberPic = null;
  state.memberProfile = null;
  state.memberSchedule = null;
  state.memberAttendance = {};
  state.memberPicLoading = false;
  state.memberProfileEditMode = false;
  state.memberProfileDraft = null;
}

function subscribeMemberPicData(picId) {
  unsubscribeMemberPicData();
  if (!canAccessSelfPortal() || !picId) return;

  state.memberPicLoading = true;
  const unsubs = [];

  unsubs.push(onValue(
    ref(db, `pics/${picId}`),
    (snap) => {
      state.memberPic = snap.val() || null;
      state.memberPicLoading = false;
      scheduleRender();
    },
    () => {
      state.memberPic = null;
      state.memberPicLoading = false;
      scheduleRender();
    }
  ));

  unsubs.push(onValue(
    ref(db, `picProfiles/${picId}`),
    (snap) => {
      state.memberProfile = snap.val() || {};
      try { window.dispatchEvent(new CustomEvent('camvis:avatar-updated')); } catch (_) {}
      scheduleRender();
    },
    () => {
      state.memberProfile = {};
      try { window.dispatchEvent(new CustomEvent('camvis:avatar-updated')); } catch (_) {}
      scheduleRender();
    }
  ));

  unsubs.push(onValue(
    ref(db, `picSchedules/${picId}`),
    (snap) => {
      state.memberSchedule = snap.val() || {};
      scheduleRender();
    },
    () => {
      state.memberSchedule = {};
      scheduleRender();
    }
  ));

  unsubs.push(onValue(
    ref(db, `picAttendance/${picId}`),
    (snap) => {
      state.memberAttendance = snap.val() || {};
      checkAndPerformAutoCheckIn();
      scheduleRender();
    },
    () => {
      state.memberAttendance = {};
      scheduleRender();
    }
  ));

  state.memberPicUnsubs = unsubs;
}

async function compressMemberPhotoSquare(file) {
  const readyFile = await normalizeImageFileForBrowser(file);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Gagal membaca file gambar.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Format gambar tidak didukung.'));
      img.onload = () => {
        const size = 280;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const minSide = Math.min(img.width, img.height);
        const sx = Math.floor((img.width - minSide) / 2);
        const sy = Math.floor((img.height - minSide) / 2);
        ctx.fillStyle = '#0F141B';
        ctx.fillRect(0, 0, size, size);
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);

        let quality = 0.82;
        let dataUrl = canvas.toDataURL('image/jpeg', quality);
        while (dataUrl.length > 56000 && quality > 0.35) {
          quality -= 0.1;
          dataUrl = canvas.toDataURL('image/jpeg', quality);
        }
        if (dataUrl.length > 59000) {
          reject(new Error('Ukuran foto terlalu besar. Coba gambar dengan resolusi lebih kecil.'));
          return;
        }
        resolve(dataUrl);
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(readyFile);
  });
}

function startMemberProfileEdit() {
  const pic = state.memberPic || (state.linkedPicId ? state.pics?.[state.linkedPicId] : null);
  if (!canAccessSelfPortal() || !state.linkedPicId || !pic) return;
  const prof = state.memberProfile || {};
  const rawSched = state.memberSchedule || {};
  const schedDraft = {};
  PIC_DAYS.forEach((d) => {
    schedDraft[d.key] = normalizeDaySlots(rawSched[d.key]).map((s) => ({ ...s }));
  });

  state.memberProfileDraft = {
    major: resolvePicMajorCode(prof.major || pic.major || ''),
    phone: normalizePicPhoneForStorage(prof.phone || ''),
    personalEmail: String(prof.personalEmail || ''),
    studentEmail: String(prof.studentEmail || state.user?.email || ''),
    bankName: String(prof.bankName || 'BCA'),
    bankAccount: String(prof.bankAccount || ''),
    bankAccountName: resolveDefaultBankAccountName(pic, prof),
    notes: String(prof.notes || ''),
    photoDataUrl: String(prof.photoDataUrl || ''),
    schedule: schedDraft
  };
  state.memberProfileEditMode = true;
  renderMemberPortalView();
}

function cancelMemberProfileEdit() {
  state.memberProfileEditMode = false;
  state.memberProfileDraft = null;
  renderMemberPortalView();
}

function syncMemberDraftFromDom() {
  const draft = state.memberProfileDraft;
  if (!draft) return;
  const majorEl = document.getElementById('member-form-major');
  const phoneEl = document.getElementById('member-form-phone');
  const personalEmailEl = document.getElementById('member-form-email-personal');
  const bankEl = document.getElementById('member-form-bank');
  const accEl = document.getElementById('member-form-account');
  const accNameEl = document.getElementById('member-form-account-name');
  const notesEl = document.getElementById('member-form-notes');

  if (majorEl) draft.major = resolvePicMajorCode(majorEl.value);
  if (phoneEl) draft.phone = sanitizePicPhoneDigits(phoneEl.value);
  if (personalEmailEl) draft.personalEmail = personalEmailEl.value;
  if (bankEl) draft.bankName = bankEl.value;
  if (accEl) draft.bankAccount = accEl.value;
  if (accNameEl) draft.bankAccountName = accNameEl.value;
  if (notesEl) draft.notes = notesEl.value;

  document.querySelectorAll('[data-member-slot-day]').forEach((input) => {
    const dayKey = input.dataset.memberSlotDay;
    const idx = Number(input.dataset.memberSlotIdx);
    const field = input.dataset.memberSlotField;
    if (draft.schedule[dayKey] && draft.schedule[dayKey][idx] && field) {
      draft.schedule[dayKey][idx][field] = input.value;
    }
  });
}

function addMemberScheduleSlot(dayKey) {
  if (!state.memberProfileDraft || !state.memberProfileDraft.schedule[dayKey]) return;
  syncMemberDraftFromDom();
  const existing = state.memberProfileDraft.schedule[dayKey];
  existing.push(computeNextSuggestedSlot(existing));
  renderMemberPortalView();
}

function removeMemberScheduleSlot(dayKey, idx) {
  if (!state.memberProfileDraft || !state.memberProfileDraft.schedule[dayKey]) return;
  syncMemberDraftFromDom();
  if (!Number.isNaN(idx)) {
    state.memberProfileDraft.schedule[dayKey].splice(idx, 1);
    renderMemberPortalView();
  }
}

function removeMemberProfilePhoto() {
  if (!state.memberProfileDraft) return;
  syncMemberDraftFromDom();
  state.memberProfileDraft.photoDataUrl = '';
  renderMemberPortalView();
}

async function saveMemberSelfProfile() {
  if (!canAccessSelfPortal() || !state.linkedPicId || !state.memberProfileDraft) return;
  syncMemberDraftFromDom();

  const picId = state.linkedPicId;
  const draft = state.memberProfileDraft;
  const errBox = document.getElementById('member-form-error');
  const saveBtn = document.getElementById('btn-save-member-profile');
  if (errBox) errBox.classList.add('d-none');

  const showErr = (msg) => {
    if (errBox) {
      errBox.textContent = msg;
      errBox.classList.remove('d-none');
    }
  };

  const personalEmail = clampText(draft.personalEmail, 120);
  const basicEmailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (personalEmail && !basicEmailRe.test(personalEmail)) {
    showErr('Format Email Pribadi tidak valid. Kosongkan jika tidak ingin diisi.');
    return;
  }

  const normalizedPhone = normalizePicPhoneForStorage(draft.phone).replace(/\D+/g, '').slice(0, 20);
  const majorCode = resolvePicMajorCode(draft.major);
  const safePhotoForWrite = sanitizePhotoDataUrlForWrite(draft.photoDataUrl);
  if (safePhotoForWrite === null) {
    showErr('Format atau ukuran foto profil tidak valid (maks. 60 KB JPEG).');
    return;
  }

  const validatedSched = validateAndCleanWeeklySchedule(PIC_DAYS, draft.schedule);
  if (!validatedSched.ok) {
    showErr(validatedSched.error);
    return;
  }
  const cleanSchedule = validatedSched.schedule;

  const lockedStudentEmail = clampText(state.memberProfile?.studentEmail || state.user?.email || '', 120);
  const nowTs = Date.now();
  const profilePayload = {
    major: majorCode,
    phone: normalizedPhone,
    personalEmail,
    studentEmail: lockedStudentEmail,
    bankName: clampText(draft.bankName, 60) || 'BCA',
    bankAccount: clampText(draft.bankAccount, 60),
    bankAccountName: clampText(draft.bankAccountName, 120),
    notes: clampText(draft.notes, 500),
    photoDataUrl: safePhotoForWrite,
    updatedAt: nowTs
  };

  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Menyimpan...';
  }

  const existingOverrides = serializeDateOverridesMap(
    state.memberSchedule?.dateOverrides || state.picSchedules?.[picId]?.dateOverrides
  );
  if (Object.keys(existingOverrides).length > 0) {
    cleanSchedule.dateOverrides = existingOverrides;
  }

  try {
    await update(ref(db), {
      [`picProfiles/${picId}`]: profilePayload,
      [`picSchedules/${picId}`]: cleanSchedule
    });
    state.picProfilesCache[picId] = { ...profilePayload };
    state.memberSchedule = { ...cleanSchedule };
    if (state.picSchedules && typeof state.picSchedules === 'object') {
      state.picSchedules[picId] = { ...cleanSchedule };
    }
    logAccountActivity({
      action: 'member_profile_edit',
      category: 'pic',
      detail: `${getActorLabel()} memperbarui profil & jadwal pribadinya (${state.memberPic?.name || state.pics?.[picId]?.name || picId})`,
      target: picId
    });
    state.memberProfileEditMode = false;
    state.memberProfileDraft = null;
    showToast('Profil & jadwal Anda berhasil diperbarui.', 'success');
    renderMemberPortalView();
  } catch (err) {
    handleWriteError(err, 'Gagal menyimpan profil Anda. Pastikan akun tertaut dan Rules database sudah diperbarui.');
  } finally {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Simpan Perubahan';
    }
  }
}

function renderMemberPortalView() {
  const container = document.getElementById('view-member-portal');
  if (!container) return;

  if (!canAccessSelfPortal() || (state.view !== 'my-profile' && state.view !== 'my-attendance' && state.view !== 'my-uang-kas' && state.view !== 'my-edufair')) {
    unmountProtectedView('view-member-portal');
    return;
  }

  container.classList.remove('d-none');
  container.dataset.mounted = '1';

  const isAttendanceTab = state.view === 'my-attendance';
  const isUangKasTab = state.view === 'my-uang-kas';
  const isEdufairTab = state.view === 'my-edufair';
  const picId = state.linkedPicId;
  const isBph = isBphUser();
  const isCaBph = isCaBphUser();
  const isExBph = typeof isExBphUser === 'function' ? isExBphUser() : state.accountRole === 'ex-bph';
  const canOpenRecap = hasPermission('picAttendanceRead');

  const roleBadgeCls = isBph ? 'role-badge-bph' : (isCaBph ? 'role-badge-cabph' : (isExBph ? 'role-badge-exbph' : 'role-badge-member'));
  const roleDotCls = isBph ? 'role-dot-bph' : (isCaBph ? 'role-dot-cabph' : (isExBph ? 'role-dot-exbph' : 'role-dot-member'));
  const roleBadgeText = isBph ? 'BPH' : (isCaBph ? 'Ca-BPH' : (isExBph ? 'Ex-BPH' : 'Member'));

  const showDevBadge = isAttendanceTab || isUangKasTab || isEdufairTab;
  const pageTitle = isEdufairTab
    ? 'Edufair'
    : (isUangKasTab
      ? 'Uang Kas Saya'
      : (isAttendanceTab ? (isBph ? 'Absensi &amp; Fee Saya' : 'Absensi Saya') : 'Profil &amp; Jadwal Saya'));

  const subTabsHtml = `
    <div class="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
      <div>
        <div class="inline-flex items-center gap-2 px-2.5 py-1 rounded-full ${roleBadgeCls} text-[11px] font-bold uppercase tracking-wider mb-1.5">
          <span class="w-1.5 h-1.5 rounded-full ${roleDotCls}"></span>
          ${roleBadgeText}
        </div>
        <div class="flex items-center gap-2.5 flex-wrap">
          <h1 class="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">
            ${pageTitle}
          </h1>
          ${showDevBadge ? '<span class="camvis-dev-badge inline-flex items-center px-2.5 py-0.5 rounded-full bg-orange-500/15 border border-orange-500/35 text-[10px] font-bold uppercase tracking-wider text-orange-300">Dalam Pengembangan</span>' : ''}
        </div>
      </div>
      ${isAttendanceTab && canOpenRecap ? `
        <button type="button" data-action="workspace-open-absensi"
          class="self-start sm:self-auto px-4 py-2.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 text-xs sm:text-sm font-bold transition-colors flex items-center gap-2">
          <span>Buka Recap Absen (Approval &amp; Paid)</span>
        </button>
      ` : ''}
    </div>
  `;

  if (!picId) {
    container.innerHTML = `
      ${subTabsHtml}
      <div class="bg-surface border border-amber-500/40 rounded-2xl p-8 sm:p-10 text-center space-y-3">
        <div class="w-12 h-12 mx-auto rounded-2xl bg-amber-500/15 border border-amber-400/40 text-amber-300 flex items-center justify-center">
          <svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="10"></circle>
            <line x1="12" y1="8" x2="12" y2="12"></line>
            <line x1="12" y1="16" x2="12.01" y2="16"></line>
          </svg>
        </div>
        <h2 class="text-lg font-bold text-white">Akun Belum Tertaut ke Data PIC</h2>
        <p class="text-sm text-slate-400 max-w-lg mx-auto leading-relaxed">
          Email akun Anda (<span class="font-mono text-slate-200">${escapeHtml(state.user?.email || '-')}</span>) belum terhubung dengan profil PIC di database. Hubungi Admin / Master untuk memastikan Email Student Anda sudah diisi di Data PIC lalu klik <strong>Sync / Migrasi Data PIC</strong>.
        </p>
        ${!isAttendanceTab && !isUangKasTab && !isEdufairTab ? `
          <div class="pt-2">
            <button type="button" data-action="member-open-change-password" class="px-4 py-2.5 rounded-xl bg-elevated hover:bg-slate-700 border border-line-strong text-xs sm:text-sm font-bold text-slate-100 transition-colors inline-flex items-center gap-2">
              ${icon('lock', 'w-4 h-4 text-brand-soft')}
              <span>Ubah Password</span>
            </button>
          </div>
        ` : ''}
      </div>
    `;
    return;
  }

  const pic = state.memberPic || (picId ? state.pics?.[picId] : null);

  if (state.memberPicLoading && !pic) {
    container.innerHTML = `
      ${subTabsHtml}
      <div class="bg-surface border border-line rounded-2xl p-10 text-center text-sm text-slate-400">
        Memuat data pribadi Anda...
      </div>
    `;
    return;
  }

  if (!pic) {
    container.innerHTML = `
      ${subTabsHtml}
      <div class="bg-surface border border-red-700/60 rounded-2xl p-8 text-center space-y-2">
        <h2 class="text-base font-bold text-white">Data PIC Tidak Dapat Diakses</h2>
        <p class="text-xs sm:text-sm text-slate-400 max-w-md mx-auto">
          Data PIC tertaut (<span class="font-mono">${escapeHtml(picId)}</span>) tidak ditemukan atau tautan perlu disinkronkan ulang oleh Master Admin.
        </p>
      </div>
    `;
    return;
  }

  if (isEdufairTab) {
    renderMemberEdufairSection(container, pic, subTabsHtml);
    return;
  }

  if (isUangKasTab) {
    renderMemberUangKasSection(container, pic, subTabsHtml);
    return;
  }

  if (isAttendanceTab) {
    renderMemberAttendanceSection(container, pic, subTabsHtml);
    return;
  }

  const profile = state.memberProfile || {};
  const schedule = state.memberSchedule || {};

  if (state.memberProfileEditMode && state.memberProfileDraft) {
    const draft = state.memberProfileDraft;
    const majorOptionsHtml = PIC_MAJORS.map((m) =>
      `<option value="${escapeHtml(m.code)}" ${draft.major === m.code ? 'selected' : ''}>${escapeHtml(m.name)} (${escapeHtml(m.code)})</option>`
    ).join('');

    const daysEditorHtml = renderWeeklyScheduleEditorDays(PIC_DAYS, draft.schedule, {
      addAction: 'member-add-slot',
      removeAction: 'member-remove-slot',
      inputAttrPrefix: 'member-slot',
      theme: 'emerald'
    });

    container.innerHTML = `
      ${subTabsHtml}

      <div class="bg-surface border border-emerald-500/40 rounded-2xl overflow-hidden">
        <div class="px-5 sm:px-6 py-4 border-b border-line flex items-center justify-between gap-3">
          <div>
            <h2 class="text-base font-extrabold text-white">Edit Profil &amp; Jadwal Saya</h2>
            <p class="text-xs text-slate-400 mt-0.5">Perubahan hanya berlaku pada data pribadi Anda sendiri dan tersinkronisasi real-time.</p>
          </div>
          <button type="button" data-action="member-cancel-edit" class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-xs font-semibold text-slate-300">
            Batal
          </button>
        </div>

        <div class="p-5 sm:p-6 space-y-6">
          <div id="member-form-error" class="d-none p-3 rounded-lg bg-red-950/80 border border-red-700 text-xs font-medium text-red-200"></div>

          <!-- Profile Photo -->
          <div class="flex items-center gap-4 p-3.5 rounded-xl bg-canvas border border-line">
            <div class="w-16 h-16 sm:w-20 sm:h-20 rounded-full bg-emerald-500/15 border-2 border-emerald-500/60 flex items-center justify-center text-emerald-300 overflow-hidden shrink-0">
              ${getSafePhotoDataUrl(draft.photoDataUrl)
                ? `<img src="${escapeHtml(getSafePhotoDataUrl(draft.photoDataUrl))}" alt="Preview Foto" class="w-full h-full object-cover" />`
                : icon('avatar', 'w-9 h-9')
              }
            </div>
            <div class="space-y-1.5">
              <div class="text-sm font-bold text-white">Foto Profil</div>
              <div class="flex flex-wrap items-center gap-2">
                <label class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-semibold text-emerald-300 cursor-pointer transition-colors">
                  <span>${draft.photoDataUrl ? 'Ganti Foto' : 'Upload Foto'}</span>
                  <input id="member-photo-input" type="file" accept="image/*,.heic,.heif" class="hidden" />
                </label>
                ${draft.photoDataUrl ? `
                  <button type="button" data-action="member-remove-photo" class="px-3 py-1.5 rounded-lg bg-elevated hover:bg-red-950/80 hover:border-red-700 hover:text-red-200 border border-line text-xs font-semibold text-slate-400 transition-colors">
                    Hapus Foto
                  </button>
                ` : ''}
              </div>
              <p class="text-[11px] text-slate-500">Foto otomatis dipotong 1:1 dan dikompresi aman (&lt; 60 KB).</p>
            </div>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label class="block text-xs font-semibold uppercase tracking-wider text-slate-400 mb-1.5">Nama Lengkap (Dikelola Admin)</label>
              <input type="text" readonly value="${escapeHtml(pic.name)}" class="w-full px-3.5 py-2.5 rounded-lg bg-elevated/60 border border-line text-sm text-slate-400 cursor-not-allowed" />
            </div>
            <div>
              <label for="member-form-major" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Jurusan</label>
              <select id="member-form-major" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-emerald-400 focus:outline-none text-sm text-white">
                <option value="">— Pilih Jurusan —</option>
                ${majorOptionsHtml}
              </select>
            </div>
            <div>
              <label for="member-form-phone" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Nomor HP / WhatsApp</label>
              <input id="member-form-phone" type="tel" inputmode="numeric" value="${escapeHtml(sanitizePicPhoneDigits(draft.phone))}" placeholder="081234567890" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-emerald-400 focus:outline-none text-sm font-mono text-white" />
            </div>
            <div>
              <label for="member-form-email-personal" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Email Pribadi</label>
              <input id="member-form-email-personal" type="email" value="${escapeHtml(draft.personalEmail)}" placeholder="nama@gmail.com" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-emerald-400 focus:outline-none text-sm text-white" />
            </div>
            <div>
              <label class="block text-xs font-semibold uppercase tracking-wider text-slate-400 mb-1.5">Email Student (Tautan Akun)</label>
              <input type="email" readonly value="${escapeHtml(draft.studentEmail)}" class="w-full px-3.5 py-2.5 rounded-lg bg-elevated/60 border border-line text-sm text-slate-400 cursor-not-allowed" />
            </div>
            <div>
              <label for="member-form-bank" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Nama Bank</label>
              <input id="member-form-bank" type="text" value="${escapeHtml(draft.bankName)}" placeholder="BCA" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-emerald-400 focus:outline-none text-sm text-white" />
            </div>
            <div>
              <label for="member-form-account" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Nomor Rekening</label>
              <input id="member-form-account" type="text" value="${escapeHtml(draft.bankAccount)}" placeholder="1234567890" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-emerald-400 focus:outline-none text-sm font-mono text-white" />
            </div>
            <div>
              <label for="member-form-account-name" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">A/N Pemilik Bank</label>
              <input id="member-form-account-name" type="text" maxlength="120" value="${escapeHtml(draft.bankAccountName || '')}" placeholder="Nama pemilik rekening" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-emerald-400 focus:outline-none text-sm text-white" />
            </div>
            <div>
              <label for="member-form-notes" class="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">Catatan</label>
              <input id="member-form-notes" type="text" value="${escapeHtml(draft.notes)}" placeholder="Catatan tambahan (opsional)" class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line-strong focus:border-emerald-400 focus:outline-none text-sm text-white" />
            </div>
          </div>

          <div class="space-y-3 pt-2 border-t border-line">
            <div>
              <h3 class="text-xs font-bold uppercase tracking-wider text-emerald-300">Jadwal Sibuk / Kuliah Mingguan (Senin – Sabtu)</h3>
              <p class="text-xs text-slate-400 mt-0.5">Isi jam sibuk / jadwal kuliah Anda agar tim dapat menjadwalkan tugas dengan tepat.</p>
            </div>
            <div class="space-y-2.5">${daysEditorHtml}</div>
          </div>

          <div class="pt-3 border-t border-line flex items-center justify-end gap-2.5">
            <button type="button" data-action="member-cancel-edit" class="px-4 py-2.5 rounded-xl bg-elevated hover:bg-slate-700 border border-line text-sm font-semibold text-slate-200">
              Batal
            </button>
            <button id="btn-save-member-profile" type="button" data-action="member-save-profile" class="px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-extrabold transition-colors">
              Simpan Perubahan
            </button>
          </div>
        </div>
      </div>
    `;

    const photoInput = document.getElementById('member-photo-input');
    if (photoInput) {
      photoInput.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file || !state.memberProfileDraft) return;
        syncMemberDraftFromDom();
        try {
          if (isHeicImageFile(file)) {
            showToast('Mengonversi foto HEIC/HEIF...', 'info');
          }
          const dataUrl = await compressMemberPhotoSquare(file);
          state.memberProfileDraft.photoDataUrl = dataUrl;
          renderMemberPortalView();
          showToast('Foto profil siap disimpan.', 'success');
        } catch (err) {
          showToast(err?.message || 'Gagal memproses foto profil.', 'error');
        }
      });
    }
    return;
  }

  // ---- READ VIEW FOR MEMBER PROFILE & SCHEDULE ----
  const safePhoto = getSafePhotoDataUrl(profile.photoDataUrl);
  const majorMeta = getPicMajorMeta(profile.major || pic.major || '');
  const majorDisplay = majorMeta ? `${majorMeta.name} (${majorMeta.code})` : 'Belum diisi';
  const phoneDisplay = profile.phone ? normalizePicPhoneForStorage(profile.phone) : 'Belum diisi';
  const personalEmailDisplay = profile.personalEmail || 'Belum diisi';
  const studentEmailDisplay = profile.studentEmail || state.user?.email || 'Belum diisi';
  const bankLabel = profile.bankName ? `Rekening ${profile.bankName}` : 'Rekening Bank';
  const bankHolder = resolveDefaultBankAccountName(pic, profile);
  const bankAccDisplay = profile.bankAccount
    ? `${profile.bankAccount}${bankHolder ? ` A/N ${bankHolder}` : ''}`
    : (bankHolder ? `A/N ${bankHolder}` : 'Belum diisi');

  const daySummaryPills = renderDaySummaryPills(PIC_DAYS, schedule, normalizeDaySlots, 'member');
  const profileColsHtml = renderProfileInfoColumns({
    pic,
    profile,
    majorMeta,
    majorDisplay,
    phoneDisplay,
    personalEmailDisplay,
    studentEmailDisplay,
    bankLabel,
    bankAccDisplay,
    canViewSensitive: true,
    theme: 'emerald'
  });

  ensureRegulerSubscribed();
  container.innerHTML = `
    ${subTabsHtml}

    <!-- Member Profile Card -->
    <div class="bg-surface border border-line rounded-2xl p-5 sm:p-6 flex flex-col xl:flex-row xl:items-center justify-between gap-6">
      <div class="flex flex-col sm:flex-row sm:items-center gap-5 min-w-0 flex-1">
        <div class="w-20 h-20 sm:w-24 sm:h-24 rounded-full bg-emerald-500/15 border-2 border-emerald-500/70 flex items-center justify-center text-emerald-300 overflow-hidden shrink-0">
          ${safePhoto
            ? `<img src="${escapeHtml(safePhoto)}" alt="Foto ${escapeHtml(pic.name)}" class="w-full h-full object-cover" />`
            : icon('avatar', 'w-11 h-11')
          }
        </div>
        ${profileColsHtml}
      </div>

      <div class="shrink-0 flex flex-col sm:flex-row xl:flex-col gap-2">
        <button type="button" data-action="member-start-edit" class="w-full xl:w-auto px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-extrabold transition-colors flex items-center justify-center gap-2 shadow-sm">
          ${icon('edit', 'w-4 h-4', { strokeWidth: '2.2' })}
          <span>Edit Profil &amp; Jadwal</span>
        </button>
        <button type="button" data-action="member-open-change-password" class="w-full xl:w-auto px-5 py-2.5 rounded-xl bg-elevated hover:bg-slate-700 border border-line-strong text-slate-100 text-sm font-bold transition-colors flex items-center justify-center gap-2">
          ${icon('lock', 'w-4 h-4 text-brand-soft')}
          <span>Ubah Password</span>
        </button>
      </div>
    </div>

    ${renderMemberRegulerSectionHtml(pic)}

    <!-- Default Weekly Schedule Card -->
    <div class="bg-surface border border-line rounded-2xl p-5 sm:p-6 space-y-5">
      <div class="flex items-center justify-between gap-3 flex-wrap">
        <div class="flex items-center gap-3">
          <div class="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 flex items-center justify-center shrink-0">
            ${icon('calendar', 'w-5 h-5')}
          </div>
          <div>
            <h2 class="text-lg font-extrabold text-white">Jadwal Default Mingguan Saya</h2>
            <p class="text-xs sm:text-sm text-slate-400">Acuan minggu normal (Senin–Sabtu) saat tidak ada jadwal override tanggal khusus.</p>
          </div>
        </div>
      </div>

      ${renderWeeklyTimetableGrid(schedule)}

      <div class="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2.5 pt-1">
        ${daySummaryPills}
      </div>
    </div>

    ${renderPicScheduleOverridesSection(picId, schedule, true, true)}
  `;
}

// ==================== UBAH PASSWORD (MEMBER / PIC / CA-BPH) ====================
function openChangePasswordModal() {
  if (!state.user || !canAccessSelfPortal()) return;
  const oldEl = document.getElementById('chgpass-old');
  const newEl = document.getElementById('chgpass-new');
  const confEl = document.getElementById('chgpass-confirm');
  const errEl = document.getElementById('chgpass-error');
  if (oldEl) oldEl.value = '';
  if (newEl) newEl.value = '';
  if (confEl) confEl.value = '';
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('d-none');
  }
  openModal('modal-change-password');
  setTimeout(() => {
    oldEl?.focus();
  }, 40);
}

async function submitChangePasswordForm(e) {
  if (e) e.preventDefault();
  const user = state.user;
  if (!user || !user.email || !canAccessSelfPortal()) return;

  const oldEl = document.getElementById('chgpass-old');
  const newEl = document.getElementById('chgpass-new');
  const confEl = document.getElementById('chgpass-confirm');
  const errEl = document.getElementById('chgpass-error');
  const submitBtn = document.getElementById('btn-submit-chgpass');

  const showErr = (msg) => {
    if (errEl) {
      errEl.textContent = msg;
      errEl.classList.remove('d-none');
    }
  };
  if (errEl) errEl.classList.add('d-none');

  const oldPassword = oldEl?.value || '';
  const newPassword = newEl?.value || '';
  const confirmPassword = confEl?.value || '';

  if (!oldPassword) {
    showErr('Masukkan password lama Anda.');
    oldEl?.focus();
    return;
  }
  if (newPassword.length < 6) {
    showErr('Password baru minimal harus 6 karakter.');
    newEl?.focus();
    return;
  }
  if (newPassword !== confirmPassword) {
    showErr('Konfirmasi password baru tidak sama.');
    confEl?.focus();
    return;
  }
  if (newPassword === oldPassword) {
    showErr('Password baru harus berbeda dari password lama.');
    newEl?.focus();
    return;
  }

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Menyimpan...';
  }

  try {
    const credential = EmailAuthProvider.credential(user.email, oldPassword);
    await reauthenticateWithCredential(user, credential);
    await updatePassword(user, newPassword);

    logAccountActivity({
      action: 'password_change',
      category: 'auth',
      detail: 'Pengguna berhasil mengubah password akunnya melalui halaman Profil Saya'
    });

    if (oldEl) oldEl.value = '';
    if (newEl) newEl.value = '';
    if (confEl) confEl.value = '';
    closeModal('modal-change-password');
    showToast('Password berhasil diperbarui.', 'success');
  } catch (err) {
    let msg = 'Gagal mengubah password. Silakan coba lagi.';
    if (err?.code === 'auth/wrong-password' || err?.code === 'auth/invalid-credential') {
      msg = 'Password lama tidak sesuai. Periksa kembali password Anda saat ini.';
    } else if (err?.code === 'auth/weak-password') {
      msg = 'Password baru terlalu lemah (minimal 6 karakter).';
    } else if (err?.code === 'auth/too-many-requests') {
      msg = 'Terlalu banyak percobaan. Silakan tunggu beberapa saat lalu coba lagi.';
    } else if (err?.code === 'auth/requires-recent-login') {
      msg = 'Sesi login terlalu lama. Silakan logout dan login kembali sebelum mengubah password.';
    } else if (err?.code === 'auth/network-request-failed') {
      msg = 'Koneksi internet bermasalah. Coba lagi.';
    }
    showErr(msg);
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Simpan Password';
    }
  }
}

export {
  addMemberScheduleSlot,
  cancelMemberProfileEdit,
  openChangePasswordModal,
  removeMemberProfilePhoto,
  removeMemberScheduleSlot,
  renderMemberPortalView,
  saveMemberSelfProfile,
  startMemberProfileEdit,
  submitChangePasswordForm,
  subscribeMemberPicData,
  unsubscribeMemberPicData
};
