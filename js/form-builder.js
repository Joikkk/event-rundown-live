import { db, ref, update } from './firebase.js';
import { canManageRecruitment, getActorLabel, logAccountActivity } from './permissions.js';
import { state } from './state.js';
import {
  escapeHtml,
  handleWriteError,
  openConfirm,
  serverNow,
  showToast
} from './utils.js';

const FIELD_TYPES = [
  { value: 'short_text', label: 'Teks Singkat' },
  { value: 'long_text', label: 'Esai / Paragraf' },
  { value: 'number', label: 'Angka' },
  { value: 'date', label: 'Tanggal' },
  { value: 'select', label: 'Pilihan Tunggal (Dropdown)' },
  { value: 'multi_select', label: 'Pilihan Ganda (Checkbox)' },
  { value: 'phone', label: 'No. HP / WhatsApp' },
  { value: 'url', label: 'Link / URL' },
  { value: 'photo', label: 'Pas Foto (Cropper)' },
  { value: 'list', label: 'Daftar Entri Berulang' }
];

const DEFAULT_MAJOR_OPTIONS = [
  'IF - Informatika',
  'SI - Sistem Informasi',
  'TF - Teknik Fisika',
  'TE - Teknik Elektro',
  'TK - Teknik Komputer',
  'AI - Artificial Intelligence',
  'SC - Strategic Communication',
  'JR - Journalism & Content Creation',
  'MAN - Manajemen',
  'AKUN - Akuntansi',
  'DKV - Design Komunikasi Visual',
  'FILM - Film',
  'ARSI - Arsitektur',
  'HTL - D3 Hotel Operations'
];

function getDefaultSections() {
  return {
    data_diri: {
      title: 'Data Diri',
      description: 'Informasi identitas dan kontak aktif mahasiswa UMN.',
      order: 1,
      active: true,
      fields: {
        fullName: {
          label: 'Nama Lengkap',
          helpText: 'Sesuai KTM / identitas resmi.',
          type: 'short_text',
          order: 1,
          required: true,
          active: true,
          systemKey: 'fullName',
          showInCv: true
        },
        nim: {
          label: 'NIM',
          helpText: 'Contoh: 00000012345',
          type: 'short_text',
          order: 2,
          required: true,
          active: true,
          systemKey: 'nim',
          showInCv: true
        },
        major: {
          label: 'Program Studi',
          helpText: 'Pilih program studi kamu di UMN.',
          type: 'select',
          options: [...DEFAULT_MAJOR_OPTIONS],
          order: 3,
          required: true,
          active: true,
          systemKey: 'major',
          showInCv: true
        },
        angkatan: {
          label: 'Angkatan',
          helpText: 'Tahun masuk kuliah (contoh: 2024).',
          type: 'number',
          order: 4,
          required: true,
          active: true,
          showInCv: true
        },
        birthDate: {
          label: 'Tanggal Lahir',
          helpText: '',
          type: 'date',
          order: 5,
          required: true,
          active: true,
          showInCv: true
        },
        domicile: {
          label: 'Alamat Tempat Tinggal Saat Ini',
          helpText: 'Contoh: Gading Serpong / Tangerang',
          type: 'short_text',
          order: 6,
          required: true,
          active: true,
          showInCv: true
        },
        instagram: {
          label: 'Username Instagram',
          helpText: 'Contoh: @username (opsional)',
          type: 'short_text',
          order: 7,
          required: false,
          active: true,
          showInCv: true
        },
        phone: {
          label: 'No. HP / WhatsApp Aktif',
          helpText: 'Nomor aktif yang bisa dihubungi panitia.',
          type: 'phone',
          order: 8,
          required: true,
          active: true,
          systemKey: 'phone',
          showInCv: true
        }
      }
    },
    cv_foto: {
      title: 'CV & Foto',
      description: 'Pas foto formal/semi-formal dan rekam jejak pengalaman untuk CV otomatis.',
      order: 2,
      active: true,
      fields: {
        photo: {
          label: 'Pas Foto',
          helpText: 'Unggah foto wajah yang jelas (otomatis di-crop 1:1).',
          type: 'photo',
          order: 1,
          required: true,
          active: true,
          systemKey: 'photo',
          showInCv: true
        },
        organizations: {
          label: 'Pengalaman Organisasi',
          helpText: 'Tambahkan organisasi yang pernah/sedang diikuti (opsional).',
          type: 'list',
          order: 2,
          required: false,
          active: true,
          showInCv: true
        },
        committees: {
          label: 'Pengalaman Kepanitiaan',
          helpText: 'Tambahkan kepanitiaan yang pernah diikuti (opsional).',
          type: 'list',
          order: 3,
          required: false,
          active: true,
          showInCv: true
        },
        achievements: {
          label: 'Prestasi / Penghargaan',
          helpText: 'Opsional, jika ada.',
          type: 'list',
          order: 4,
          required: false,
          active: true,
          showInCv: true
        },
        skills: {
          label: 'Keahlian / Skill',
          helpText: 'Contoh: Public speaking, desain grafis, komunikasi, dll.',
          type: 'long_text',
          order: 5,
          required: true,
          active: true,
          showInCv: true
        }
      }
    },
    motivasi: {
      title: 'Motivasi & Esai',
      description: 'Ceritakan alasan dan komitmen kamu ingin bergabung dengan Campus Visit UMN.',
      order: 3,
      active: true,
      fields: {
        motivation: {
          label: 'Mengapa kamu ingin menjadi PIC Campus Visit UMN?',
          helpText: 'Minimal 100 karakter.',
          type: 'long_text',
          minChars: 100,
          order: 1,
          required: true,
          active: true,
          showInCv: false
        },
        commitment: {
          label: 'Bagaimana cara kamu membagi waktu antara kuliah dan jadwal tugas Camvis?',
          helpText: 'Minimal 50 karakter.',
          type: 'long_text',
          minChars: 50,
          order: 2,
          required: true,
          active: true,
          showInCv: false
        }
      }
    },
    product_knowledge: {
      title: 'Product Knowledge',
      description: 'Pertanyaan singkat seputar Universitas Multimedia Nusantara (dinilai manual oleh BPH).',
      order: 4,
      active: true,
      fields: {
        pk_umn: {
          label: 'Apa saja keunggulan dan fasilitas utama yang kamu ketahui tentang UMN?',
          helpText: 'Minimal 50 karakter.',
          type: 'long_text',
          minChars: 50,
          order: 1,
          required: true,
          active: true,
          showInCv: false
        },
        pk_camvis: {
          label: 'Menurut kamu, apa peran utama seorang PIC Campus Visit saat menyambut tamu sekolah?',
          helpText: 'Minimal 50 karakter.',
          type: 'long_text',
          minChars: 50,
          order: 2,
          required: true,
          active: true,
          showInCv: false
        }
      }
    }
  };
}

function getDefaultRubrics() {
  return {
    cv: {
      org: { label: 'Pengalaman Organisasi', order: 1, active: true },
      essay: { label: 'Kualitas Esai Motivasi', order: 2, active: true },
      pk: { label: 'Product Knowledge', order: 3, active: true }
    },
    interview: {
      comm: { label: 'Komunikasi', order: 1, active: true },
      attitude: { label: 'Sikap & Attitude', order: 2, active: true },
      pk: { label: 'Product Knowledge', order: 3, active: true },
      commit: { label: 'Komitmen', order: 4, active: true }
    },
    tutor1: {
      materi: { label: 'Penguasaan Materi', order: 1, active: true },
      speaking: { label: 'Public Speaking', order: 2, active: true },
      teamwork: { label: 'Kerja Sama', order: 3, active: true },
      discipline: { label: 'Kedisiplinan', order: 4, active: true }
    },
    tutor2: {
      materi: { label: 'Penguasaan Materi', order: 1, active: true },
      speaking: { label: 'Public Speaking', order: 2, active: true },
      teamwork: { label: 'Kerja Sama', order: 3, active: true },
      discipline: { label: 'Kedisiplinan', order: 4, active: true }
    },
    tutor3: {
      materi: { label: 'Penguasaan Materi', order: 1, active: true },
      speaking: { label: 'Public Speaking', order: 2, active: true },
      teamwork: { label: 'Kerja Sama', order: 3, active: true },
      discipline: { label: 'Kedisiplinan', order: 4, active: true }
    }
  };
}

function getDefaultSelectionStages() {
  return [
    { key: 'cv', label: 'Seleksi CV', order: 1, hasSchedule: false, hasAttendance: false, evaluatorCount: 1, system: true },
    { key: 'interview', label: 'Wawancara', order: 2, hasSchedule: true, hasAttendance: false, evaluatorCount: 2, system: false },
    { key: 'tutor1', label: 'Tutor 1', order: 3, hasSchedule: true, hasAttendance: true, evaluatorCount: 2, system: false },
    { key: 'tutor2', label: 'Tutor 2', order: 4, hasSchedule: true, hasAttendance: true, evaluatorCount: 2, system: false },
    { key: 'tutor3', label: 'Tutor 3', order: 5, hasSchedule: true, hasAttendance: true, evaluatorCount: 2, system: false },
    { key: 'final', label: 'Keputusan Akhir', order: 999, hasSchedule: false, hasAttendance: false, evaluatorCount: 0, isFinal: true, system: true }
  ];
}

function getSelectionStages(config) {
  const raw = config?.selectionStages;
  let items = [];
  if (Array.isArray(raw)) {
    items = raw.filter((s) => s && typeof s === 'object' && s.key);
  } else if (raw && typeof raw === 'object') {
    items = Object.entries(raw)
      .filter(([, s]) => s && typeof s === 'object')
      .map(([k, s]) => ({ key: s.key || k, ...s }));
  }
  if (items.length === 0) {
    items = getDefaultSelectionStages();
  }

  const normalized = items.map((s, idx) => {
    const key = String(s.key || '').trim();
    const isFinal = s.isFinal === true || key === 'final';
    const isSystem = s.system === true || key === 'cv' || isFinal;
    return {
      key,
      label: String(s.label || key).trim() || key,
      order: isFinal ? 999 : (Number(s.order) || (idx + 1)),
      hasSchedule: isFinal ? false : Boolean(s.hasSchedule),
      hasAttendance: isFinal ? false : Boolean(s.hasAttendance),
      evaluatorCount: isFinal ? 0 : Math.max(1, Math.min(20, Number(s.evaluatorCount) || 1)),
      isFinal,
      system: isSystem
    };
  });

  if (!normalized.some((s) => s.key === 'cv')) {
    normalized.unshift(getDefaultSelectionStages()[0]);
  }
  if (!normalized.some((s) => s.isFinal)) {
    normalized.push(getDefaultSelectionStages()[5]);
  }

  const nonFinal = normalized
    .filter((s) => !s.isFinal)
    .sort((a, b) => {
      if (a.key === 'cv') return -1;
      if (b.key === 'cv') return 1;
      return (a.order || 0) - (b.order || 0);
    });
  const finalStage = normalized.find((s) => s.isFinal);
  const ordered = [...nonFinal, finalStage];

  return ordered.map((s, idx) => ({
    ...s,
    order: s.isFinal ? 999 : idx + 1,
    prev: idx === 0 ? null : ordered[idx - 1].key
  }));
}

function getScheduleStages(config) {
  return getSelectionStages(config).filter((s) => s.hasSchedule && !s.isFinal);
}

function getRubricStages(config) {
  return getSelectionStages(config).filter((s) => !s.isFinal);
}

function getDefaultWaTemplates() {
  return {
    reminder: 'Halo {nama}! Ini dari tim Camvis UMN. Pendaftaran Camvis {gen} kamu baru terisi {progres}. Bagian yang belum lengkap: {daftar_belum}. Form ditutup {deadline}, yuk dilengkapi di {link}. Semangat!'
  };
}

function getDefaultEmailTemplates() {
  return {
    reminder: {
      subject: 'Reminder Pendaftaran PIC Camvis {gen} — Lengkapi Form Kamu',
      body: 'Halo {nama},\n\nTerima kasih sudah mendaftar Open Recruitment PIC Camvis {gen}.\nProgres pendaftaran kamu saat ini: {progres}.\nBagian yang belum lengkap: {daftar_belum}.\n\nMohon lengkapi sebelum {deadline} melalui link berikut:\n{link}\n\nSemangat!\nTim Campus Visit UMN'
    }
  };
}

function getSortedSections(sectionsObj, includeArchived = false) {
  return Object.entries(sectionsObj || {})
    .filter(([, s]) => s && typeof s === 'object' && (includeArchived || s.active !== false))
    .map(([id, s]) => ({ id, ...s }))
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
}

function getSortedFields(sectionObj, includeArchived = false) {
  return Object.entries(sectionObj?.fields || {})
    .filter(([, f]) => f && typeof f === 'object' && (includeArchived || f.active !== false))
    .map(([id, f]) => {
      const normalized = { id, ...f };
      if (id === 'domicile' && /^domisili(\s+saat\s+ini)?$/i.test(String(normalized.label || '').trim())) {
        normalized.label = 'Alamat Tempat Tinggal Saat Ini';
      }
      return normalized;
    })
    .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
}

function isFieldAnswerValid(field, val, photoDataUrl = '') {
  if (!field) return true;
  if (field.type === 'photo') {
    const src = photoDataUrl || (typeof val === 'string' ? val : '');
    if (field.required) return Boolean(src && src.startsWith('data:image/'));
    return true;
  }
  if (field.type === 'list') {
    const arr = Array.isArray(val) ? val.filter((it) => it && String(it.title || it.name || '').trim()) : [];
    return field.required ? arr.length > 0 : true;
  }
  if (field.type === 'multi_select') {
    const arr = Array.isArray(val) ? val.filter(Boolean) : [];
    return field.required ? arr.length > 0 : true;
  }
  const str = String(val ?? '').trim();
  if (field.required && !str) return false;
  if (str && field.minChars && str.length < Number(field.minChars)) return false;
  if (str && field.maxChars && str.length > Number(field.maxChars)) return false;
  if (str && field.type === 'phone') {
    const digits = str.replace(/\D+/g, '');
    if (digits.length < 9) return false;
  }
  return true;
}

function computeApplicantProgress(sectionsObj, formsObj, photoDataUrl = '', formVersion = 1) {
  const activeSections = getSortedSections(sectionsObj, false);
  const completed = {};
  activeSections.forEach((sec) => {
    const activeFields = getSortedFields(sec, false);
    const answers = formsObj?.[sec.id]?.answers || {};
    const allValid = activeFields.every((f) => isFieldAnswerValid(f, answers[f.id], photoDataUrl));
    if (activeFields.length === 0 || allValid) {
      completed[sec.id] = true;
    }
  });
  return {
    completed,
    formVersion: Number(formVersion) || 1,
    updatedAt: serverNow()
  };
}

function toDatetimeLocalValue(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function slugId(prefix, text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 24);
  return `${prefix}_${clean || 'item'}_${Date.now().toString(36).slice(-4)}`;
}

// ==================== FORM BUILDER & SETTINGS UI ====================
function renderFormBuilderTab({ periodId, config, sections, isArchived, hasApplicants, canWrite }) {
  const editable = Boolean(canWrite && !isArchived);
  const cfg = config || {};
  const isOpen = cfg.isOpen === true;
  const closeAtLocal = toDatetimeLocalValue(cfg.closeAt);
  const regLink = cfg.registrationLink || `${window.location.origin}${window.location.pathname}#daftar`;
  const waTpl = cfg.waTemplates?.reminder || getDefaultWaTemplates().reminder;
  const emailSubj = cfg.emailTemplates?.reminder?.subject || getDefaultEmailTemplates().reminder.subject;
  const emailBody = cfg.emailTemplates?.reminder?.body || getDefaultEmailTemplates().reminder.body;
  const allSections = getSortedSections(sections, true);

  return `
    <div class="space-y-6">
      ${isArchived ? `
        <div class="p-3.5 rounded-xl bg-amber-500/12 border border-amber-400/40 text-xs text-amber-200">
          Folder ini berstatus <strong>Arsip (Read-Only)</strong>. Pengaturan dan struktur form tidak dapat diubah.
        </div>
      ` : ''}

      <!-- 1. Buka/Tutup & Deadline -->
      <div class="bg-surface border border-line rounded-2xl p-5 space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 class="text-base font-extrabold text-white">Status Pendaftaran &amp; Deadline</h3>
            <p class="text-xs text-slate-400 mt-0.5">Kontrol kapan tombol Daftar muncul di Login Page dan kapan form pendaftar terkunci otomatis.</p>
          </div>
          <span class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold ${isOpen ? 'bg-emerald-500/15 border border-emerald-500/40 text-emerald-300' : 'bg-slate-700/60 border border-line text-slate-300'}">
            <span class="w-2 h-2 rounded-full ${isOpen ? 'bg-emerald-400' : 'bg-slate-400'}"></span>
            ${isOpen ? 'Pendaftaran Dibuka' : 'Pendaftaran Ditutup'}
          </span>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
          <label class="flex items-center justify-between gap-3 p-3.5 rounded-xl bg-canvas border border-line cursor-pointer">
            <div>
              <div class="text-xs font-bold text-white">Buka Form Pendaftaran</div>
              <div class="text-[11px] text-slate-400">Aktifkan agar mahasiswa bisa mendaftar</div>
            </div>
            <input id="fb-cfg-isopen" type="checkbox" ${isOpen ? 'checked' : ''} ${editable ? '' : 'disabled'}
              class="w-5 h-5 accent-brand rounded cursor-pointer" />
          </label>

          <div>
            <label for="fb-cfg-closeat" class="block text-xs font-bold text-slate-300 mb-1.5">Deadline (opsional)</label>
            <input id="fb-cfg-closeat" type="datetime-local" value="${escapeHtml(closeAtLocal)}" ${editable ? '' : 'disabled'}
              class="w-full px-3 py-2.5 rounded-xl bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none" />
          </div>

          <div>
            <label for="fb-cfg-link" class="block text-xs font-bold text-slate-300 mb-1.5">Link Pendaftaran (untuk {link})</label>
            <input id="fb-cfg-link" type="url" value="${escapeHtml(regLink)}" ${editable ? '' : 'disabled'}
              placeholder="https://bit.ly/oprec-camvis"
              class="w-full px-3 py-2.5 rounded-xl bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none" />
          </div>
        </div>

        <div>
          <label for="fb-cfg-final-pass-msg" class="block text-xs font-bold text-slate-300 mb-1.5">Pesan Pengumuman Lolos Tahap Akhir (opsional)</label>
          <textarea id="fb-cfg-final-pass-msg" rows="2" maxlength="500" ${editable ? '' : 'disabled'}
            placeholder="Tim Camvis akan segera mengaktifkan akun kamu menjadi akun Member. Pada login berikutnya setelah aktivasi, kamu akan otomatis masuk ke Portal Member."
            class="w-full px-3 py-2.5 rounded-xl bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none leading-relaxed">${escapeHtml(cfg.finalPassMessage || '')}</textarea>
          <p class="text-[11px] text-slate-400 mt-1">Tampil di bawah ucapan selamat bergabung saat peserta dinyatakan Lolos Final. Kosongkan untuk memakai teks bawaan.</p>
        </div>

        ${editable ? `
          <div class="flex justify-end">
            <button type="button" data-action="fb-save-config" data-period-id="${escapeHtml(periodId)}"
              class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
              Simpan Pengaturan
            </button>
          </div>
        ` : ''}
      </div>

      <!-- 2. Form Builder (Sub-Folder & Field) -->
      <div class="bg-surface border border-line rounded-2xl p-5 space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 class="text-base font-extrabold text-white">Form Builder (Sub-Folder &amp; Field)</h3>
            <p class="text-xs text-slate-400 mt-0.5">
              Versi form saat ini: <span class="font-mono font-bold text-brand">v${Number(cfg.formVersion) || 1}</span>.
              Field bertanda <span class="text-amber-300 font-semibold">Inti Sistem</span> tidak dapat dihapus, hanya dapat diubah labelnya.
            </p>
          </div>
          ${editable ? `
            <button type="button" data-action="fb-add-section" data-period-id="${escapeHtml(periodId)}"
              class="px-3.5 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
              + Tambah Sub-Folder
            </button>
          ` : ''}
        </div>

        <div class="space-y-4">
          ${allSections.map((sec, sIdx) => {
            const fields = getSortedFields(sec, true);
            const isSecActive = sec.active !== false;
            return `
              <div class="rounded-xl border ${isSecActive ? 'border-line bg-canvas/70' : 'border-line/50 bg-canvas/30 opacity-70'} p-4 space-y-3">
                <div class="flex flex-wrap items-start justify-between gap-2">
                  <div class="min-w-0">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="font-mono text-[11px] font-bold px-1.5 py-0.5 rounded bg-elevated text-slate-300">#${sIdx + 1}</span>
                      <h4 class="text-sm font-extrabold text-white">${escapeHtml(sec.title)}</h4>
                      ${!isSecActive ? `<span class="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-slate-700 text-slate-300">Arsip</span>` : ''}
                    </div>
                    ${sec.description ? `<p class="text-xs text-slate-400 mt-0.5">${escapeHtml(sec.description)}</p>` : ''}
                  </div>
                  ${editable ? `
                    <div class="flex items-center gap-1.5 shrink-0 flex-wrap">
                      ${sIdx > 0 ? `<button type="button" data-action="fb-move-section" data-sec-id="${escapeHtml(sec.id)}" data-dir="-1" class="px-2 py-1 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-[11px] text-slate-200" title="Naik">&uarr;</button>` : ''}
                      ${sIdx < allSections.length - 1 ? `<button type="button" data-action="fb-move-section" data-sec-id="${escapeHtml(sec.id)}" data-dir="1" class="px-2 py-1 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-[11px] text-slate-200" title="Turun">&darr;</button>` : ''}
                      <button type="button" data-action="fb-edit-section" data-sec-id="${escapeHtml(sec.id)}" class="px-2.5 py-1 rounded-lg bg-elevated hover:bg-slate-700 border border-line text-[11px] font-semibold text-slate-200">Edit</button>
                      <button type="button" data-action="fb-toggle-section" data-sec-id="${escapeHtml(sec.id)}" class="px-2.5 py-1 rounded-lg bg-elevated hover:bg-amber-950/70 border border-line text-[11px] font-semibold ${isSecActive ? 'text-amber-300' : 'text-emerald-300'}">${isSecActive ? 'Arsipkan' : 'Aktifkan'}</button>
                      <button type="button" data-action="fb-add-field" data-sec-id="${escapeHtml(sec.id)}" class="px-2.5 py-1 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/40 text-[11px] font-bold text-brand-soft">+ Field</button>
                    </div>
                  ` : ''}
                </div>

                <div class="divide-y divide-line/60 border-t border-line/60">
                  ${fields.length === 0 ? `<div class="py-3 text-xs text-slate-500">Belum ada field di sub-folder ini.</div>` : fields.map((f, fIdx) => {
                    const isFActive = f.active !== false;
                    const isSys = Boolean(f.systemKey);
                    const typeMeta = FIELD_TYPES.find((t) => t.value === f.type);
                    return `
                      <div class="py-2.5 flex flex-wrap items-center justify-between gap-2 ${isFActive ? '' : 'opacity-60'}">
                        <div class="min-w-0">
                          <div class="flex items-center gap-1.5 flex-wrap">
                            <span class="text-xs font-bold text-white">${escapeHtml(f.label)}</span>
                            ${f.required ? `<span class="text-[10px] font-bold text-red-300">*Wajib</span>` : ''}
                            <span class="text-[10px] px-1.5 py-0.5 rounded bg-elevated border border-line text-slate-300">${escapeHtml(typeMeta ? typeMeta.label : f.type)}</span>
                            ${isSys ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-400/40 text-amber-300 font-semibold">Inti Sistem</span>` : ''}
                            ${f.showInCv ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-400/35 text-sky-300">CV</span>` : ''}
                            ${!isFActive ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-slate-700 text-slate-300">Arsip</span>` : ''}
                          </div>
                          ${f.helpText ? `<div class="text-[11px] text-slate-400 mt-0.5">${escapeHtml(f.helpText)}</div>` : ''}
                        </div>
                        ${editable ? `
                          <div class="flex items-center gap-1 shrink-0">
                            ${fIdx > 0 ? `<button type="button" data-action="fb-move-field" data-sec-id="${escapeHtml(sec.id)}" data-field-id="${escapeHtml(f.id)}" data-dir="-1" class="px-1.5 py-1 rounded bg-elevated hover:bg-slate-700 border border-line text-[10px] text-slate-200">&uarr;</button>` : ''}
                            ${fIdx < fields.length - 1 ? `<button type="button" data-action="fb-move-field" data-sec-id="${escapeHtml(sec.id)}" data-field-id="${escapeHtml(f.id)}" data-dir="1" class="px-1.5 py-1 rounded bg-elevated hover:bg-slate-700 border border-line text-[10px] text-slate-200">&darr;</button>` : ''}
                            <button type="button" data-action="fb-edit-field" data-sec-id="${escapeHtml(sec.id)}" data-field-id="${escapeHtml(f.id)}" class="px-2 py-1 rounded bg-elevated hover:bg-slate-700 border border-line text-[11px] text-slate-200">Edit</button>
                            ${!isSys ? `<button type="button" data-action="fb-toggle-field" data-sec-id="${escapeHtml(sec.id)}" data-field-id="${escapeHtml(f.id)}" class="px-2 py-1 rounded bg-elevated hover:bg-red-950/70 border border-line text-[11px] ${isFActive ? 'text-red-300' : 'text-emerald-300'}">${isFActive ? (hasApplicants ? 'Arsipkan' : 'Hapus') : 'Aktifkan'}</button>` : ''}
                          </div>
                        ` : ''}
                      </div>
                    `;
                  }).join('')}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>

      <!-- 2A. Tahapan Seleksi & Pengaturan Penilai -->
      <div class="bg-surface border border-line rounded-2xl p-5 space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 class="text-base font-extrabold text-white">Tahapan Seleksi &amp; Jumlah Penilai</h3>
            <p class="text-xs text-slate-400 mt-0.5">Tambah, ubah urutan, atau hapus tahapan seleksi sesuai kebutuhan (termasuk jumlah tutor/pewawancara per tahap). Tahap <strong>Seleksi CV</strong> &amp; <strong>Keputusan Akhir</strong> tetap inti sistem.</p>
          </div>
          ${editable ? `
            <button type="button" data-action="fb-add-stage" data-period-id="${escapeHtml(periodId)}"
              class="px-3.5 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
              + Tambah Tahap
            </button>
          ` : ''}
        </div>

        <div class="divide-y divide-line/60 border border-line rounded-xl bg-canvas/60">
          ${(() => {
            const stages = getSelectionStages(cfg);
            const movable = stages.filter((s) => !s.system && !s.isFinal);
            return stages.map((st, idx) => {
              const movIdx = movable.findIndex((m) => m.key === st.key);
              return `
                <div class="p-3.5 flex flex-wrap items-center justify-between gap-2.5 text-xs">
                  <div class="min-w-0 space-y-1">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="font-mono text-[11px] font-bold px-1.5 py-0.5 rounded bg-elevated text-slate-300">#${idx + 1}</span>
                      <span class="font-extrabold text-white">${escapeHtml(st.label)}</span>
                      ${st.system ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-400/40 text-amber-300 font-semibold">Inti</span>` : ''}
                      ${!st.isFinal ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-brand/15 border border-brand/35 text-brand-soft font-semibold">${st.evaluatorCount} penilai</span>` : ''}
                      ${st.hasSchedule ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-400/35 text-sky-300 font-semibold">Jadwal / Ruangan</span>` : ''}
                      ${st.hasAttendance ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-400/35 text-emerald-300 font-semibold">Absensi</span>` : ''}
                    </div>
                  </div>
                  ${editable && !st.isFinal ? `
                    <div class="flex items-center gap-1 shrink-0">
                      ${!st.system && movIdx > 0 ? `<button type="button" data-action="fb-move-stage" data-stage="${escapeHtml(st.key)}" data-dir="-1" class="px-1.5 py-1 rounded bg-elevated hover:bg-slate-700 border border-line text-[10px] text-slate-200" title="Naik">&uarr;</button>` : ''}
                      ${!st.system && movIdx >= 0 && movIdx < movable.length - 1 ? `<button type="button" data-action="fb-move-stage" data-stage="${escapeHtml(st.key)}" data-dir="1" class="px-1.5 py-1 rounded bg-elevated hover:bg-slate-700 border border-line text-[10px] text-slate-200" title="Turun">&darr;</button>` : ''}
                      <button type="button" data-action="fb-edit-stage" data-stage="${escapeHtml(st.key)}" class="px-2 py-1 rounded bg-elevated hover:bg-slate-700 border border-line text-[11px] font-semibold text-slate-200">Edit</button>
                      ${!st.system ? `<button type="button" data-action="fb-delete-stage" data-stage="${escapeHtml(st.key)}" class="px-2 py-1 rounded bg-red-950/70 hover:bg-red-900 border border-red-800 text-[11px] font-semibold text-red-300">Hapus</button>` : ''}
                    </div>
                  ` : ''}
                </div>
              `;
            }).join('');
          })()}
        </div>
      </div>

      <!-- 2B. Aspek Penilaian (Rubrik per Tahap) -->
      <div class="bg-surface border border-line rounded-2xl p-5 space-y-4">
        <div>
          <h3 class="text-base font-extrabold text-white">Aspek Penilaian (Rubrik 1&ndash;5)</h3>
          <p class="text-xs text-slate-400 mt-0.5">Atur aspek penilaian per tahap seleksi. Setiap penilai memberi skor 1&ndash;5 per aspek aktif.</p>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          ${getRubricStages(cfg).map((st) => {
            const rawStage = cfg.rubrics?.[st.key] || getDefaultRubrics()[st.key] || {};
            const aspects = Object.entries(rawStage)
              .filter(([, a]) => a && typeof a === 'object')
              .map(([id, a]) => ({ id, ...a }))
              .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
            return `
              <div class="rounded-xl bg-canvas/70 border border-line p-3.5 space-y-2.5">
                <div class="flex items-center justify-between gap-2">
                  <h4 class="text-xs font-extrabold uppercase tracking-wider text-brand-soft">${escapeHtml(st.label)}</h4>
                  ${editable ? `
                    <button type="button" data-action="fb-add-rubric" data-stage="${escapeHtml(st.key)}"
                      class="px-2 py-1 rounded-lg bg-brand/15 hover:bg-brand/25 border border-brand/40 text-[11px] font-bold text-brand-soft">+ Aspek</button>
                  ` : ''}
                </div>
                <div class="divide-y divide-line/50">
                  ${aspects.length === 0 ? `<div class="py-2 text-[11px] text-slate-500">Belum ada aspek penilaian.</div>` : aspects.map((a, idx) => `
                    <div class="py-1.5 flex items-center justify-between gap-2 text-xs ${a.active === false ? 'opacity-55' : ''}">
                      <span class="text-slate-200 truncate">${escapeHtml(a.label)}${a.active === false ? ' <span class="text-[10px] text-slate-400">(Arsip)</span>' : ''}</span>
                      ${editable ? `
                        <div class="flex items-center gap-1 shrink-0">
                          ${idx > 0 ? `<button type="button" data-action="fb-move-rubric" data-stage="${escapeHtml(st.key)}" data-aspect-id="${escapeHtml(a.id)}" data-dir="-1" class="px-1.5 py-0.5 rounded bg-elevated border border-line text-[10px] text-slate-300">&uarr;</button>` : ''}
                          ${idx < aspects.length - 1 ? `<button type="button" data-action="fb-move-rubric" data-stage="${escapeHtml(st.key)}" data-aspect-id="${escapeHtml(a.id)}" data-dir="1" class="px-1.5 py-0.5 rounded bg-elevated border border-line text-[10px] text-slate-300">&darr;</button>` : ''}
                          <button type="button" data-action="fb-edit-rubric" data-stage="${escapeHtml(st.key)}" data-aspect-id="${escapeHtml(a.id)}" class="px-1.5 py-0.5 rounded bg-elevated border border-line text-[10px] text-slate-200">Edit</button>
                          <button type="button" data-action="fb-toggle-rubric" data-stage="${escapeHtml(st.key)}" data-aspect-id="${escapeHtml(a.id)}" class="px-1.5 py-0.5 rounded bg-elevated border border-line text-[10px] ${a.active === false ? 'text-emerald-300' : 'text-red-300'}">${a.active === false ? 'Aktifkan' : 'Arsip'}</button>
                        </div>
                      ` : ''}
                    </div>
                  `).join('')}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>

      <!-- 3. Template WA & Email -->
      <div class="bg-surface border border-line rounded-2xl p-5 space-y-4">
        <div>
          <h3 class="text-base font-extrabold text-white">Template Follow-up WA &amp; Email</h3>
          <p class="text-xs text-slate-400 mt-0.5">
            Placeholder: <code class="text-brand-soft">{nama}</code>, <code class="text-brand-soft">{gen}</code>, <code class="text-brand-soft">{progres}</code>, <code class="text-brand-soft">{daftar_belum}</code>, <code class="text-brand-soft">{deadline}</code>, <code class="text-brand-soft">{link}</code>, <code class="text-brand-soft">{tahap}</code>, <code class="text-brand-soft">{jadwal}</code>.
          </p>
        </div>

        <div class="space-y-3">
          <div>
            <label for="fb-tpl-wa" class="block text-xs font-bold text-slate-300 mb-1">Template WhatsApp (Reminder)</label>
            <textarea id="fb-tpl-wa" rows="3" ${editable ? '' : 'disabled'}
              class="w-full px-3 py-2.5 rounded-xl bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none">${escapeHtml(waTpl)}</textarea>
          </div>
          <div>
            <label for="fb-tpl-email-subj" class="block text-xs font-bold text-slate-300 mb-1">Subjek Email (Reminder)</label>
            <input id="fb-tpl-email-subj" type="text" value="${escapeHtml(emailSubj)}" ${editable ? '' : 'disabled'}
              class="w-full px-3 py-2.5 rounded-xl bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none" />
          </div>
          <div>
            <label for="fb-tpl-email-body" class="block text-xs font-bold text-slate-300 mb-1">Isi Email (Reminder)</label>
            <textarea id="fb-tpl-email-body" rows="5" ${editable ? '' : 'disabled'}
              class="w-full px-3 py-2.5 rounded-xl bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none">${escapeHtml(emailBody)}</textarea>
          </div>
        </div>

        ${editable ? `
          <div class="flex justify-end">
            <button type="button" data-action="fb-save-templates" data-period-id="${escapeHtml(periodId)}"
              class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
              Simpan Template
            </button>
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

function getPeriodContext() {
  const periodId = state.recruitmentSelectedPeriodId;
  const isArchived = Boolean(periodId && periodId !== state.recruitmentActivePeriodId);
  const hasApplicants = Object.values(state.recruitmentApplicants || {}).some((a) => a && a.status !== 'deleted');
  return {
    periodId,
    isArchived,
    hasApplicants,
    config: state.recruitmentConfig || {},
    sections: state.recruitmentSections || {}
  };
}

async function commitFormMutation(periodId, patch, logDetail) {
  const curVer = Number(state.recruitmentConfig?.formVersion) || 1;
  const now = serverNow();
  const fullPatch = {
    ...patch,
    [`recruitment/periods/${periodId}/config/formVersion`]: curVer + 1,
    [`recruitment/periods/${periodId}/config/updatedAt`]: now,
    [`recruitment/periods/${periodId}/config/updatedBy`]: getActorLabel()
  };
  await update(ref(db), fullPatch);
  logAccountActivity({
    action: 'recruitment_form_update',
    category: 'recruitment',
    target: periodId,
    detail: `${logDetail} (v${curVer + 1})`
  });
}

function openSectionModal(secId = null) {
  const { periodId, sections } = getPeriodContext();
  const existing = secId ? sections[secId] : null;
  const root = document.getElementById('fb-editor-modal-root');
  if (!root) return;
  root.innerHTML = `
    <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-3 sm:p-4" data-fb-backdrop="1">
      <div class="bg-surface border border-line-strong rounded-2xl max-w-md w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        <div class="px-6 py-4 border-b border-line flex items-center justify-between gap-3 shrink-0">
          <div class="flex items-center gap-2.5 min-w-0">
            <div class="w-8 h-8 rounded-lg bg-brand/15 border border-brand/40 text-brand flex items-center justify-center shrink-0">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 7a2 2 0 012-2h5l2 2h7a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"/>
              </svg>
            </div>
            <div class="min-w-0">
              <h3 class="text-base font-bold text-white truncate">${existing ? 'Edit Sub-Folder' : 'Tambah Sub-Folder Baru'}</h3>
              <p class="text-[11px] text-slate-400 truncate">Kelompok pertanyaan untuk form pendaftar</p>
            </div>
          </div>
          <button type="button" data-action="fb-close-modal" aria-label="Tutup" class="camvis-modal-close text-slate-400 hover:text-white text-xl leading-none">&times;</button>
        </div>
        <div class="p-6 space-y-4 overflow-y-auto">
          <div>
            <label for="fb-sec-title" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Judul Sub-Folder</label>
            <input id="fb-sec-title" type="text" maxlength="80" value="${escapeHtml(existing?.title || '')}" placeholder="Contoh: Portofolio"
              class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-sm text-white focus:border-brand focus:outline-none" />
          </div>
          <div>
            <label for="fb-sec-desc" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Deskripsi (opsional)</label>
            <textarea id="fb-sec-desc" rows="3" maxlength="240" placeholder="Penjelasan singkat untuk pendaftar"
              class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none">${escapeHtml(existing?.description || '')}</textarea>
          </div>
        </div>
        <div class="px-6 py-4 border-t border-line bg-canvas/40 flex items-center justify-end gap-2.5 shrink-0">
          <button type="button" data-action="fb-close-modal" class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-slate-200 transition-colors">Batal</button>
          <button type="button" data-action="fb-submit-section" data-period-id="${escapeHtml(periodId)}" data-sec-id="${escapeHtml(secId || '')}"
            class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">Simpan</button>
        </div>
      </div>
    </div>
  `;
}

function openFieldModal(secId, fieldId = null) {
  const { periodId, sections } = getPeriodContext();
  const sec = sections[secId];
  if (!sec) return;
  const existing = fieldId ? sec.fields?.[fieldId] : null;
  const isSys = Boolean(existing?.systemKey);
  const curType = existing?.type || 'short_text';
  const root = document.getElementById('fb-editor-modal-root');
  if (!root) return;

  root.innerHTML = `
    <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-3 sm:p-4" data-fb-backdrop="1">
      <div class="bg-surface border border-line-strong rounded-2xl max-w-lg w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        <div class="px-6 py-4 border-b border-line flex items-center justify-between gap-3 shrink-0">
          <div class="flex items-center gap-2.5 min-w-0">
            <div class="w-8 h-8 rounded-lg bg-brand/15 border border-brand/40 text-brand flex items-center justify-center shrink-0">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"/>
              </svg>
            </div>
            <div class="min-w-0">
              <h3 class="text-base font-bold text-white truncate">${existing ? 'Edit Field' : 'Tambah Field Baru'}</h3>
              <p class="text-[11px] text-slate-400 truncate">Sub-folder: ${escapeHtml(sec.title || '-')}</p>
            </div>
          </div>
          <button type="button" data-action="fb-close-modal" aria-label="Tutup" class="camvis-modal-close text-slate-400 hover:text-white text-xl leading-none">&times;</button>
        </div>
        <div class="p-6 space-y-4 overflow-y-auto">
          <div>
            <label for="fb-f-label" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Label Pertanyaan</label>
            <input id="fb-f-label" type="text" maxlength="160" value="${escapeHtml(existing?.label || '')}" placeholder="Contoh: Link Portofolio"
              class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-sm text-white focus:border-brand focus:outline-none" />
          </div>
          <div>
            <label for="fb-f-help" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Teks Bantuan (opsional)</label>
            <input id="fb-f-help" type="text" maxlength="200" value="${escapeHtml(existing?.helpText || '')}" placeholder="Petunjuk pengisian untuk pendaftar"
              class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none" />
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label for="fb-f-type" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Tipe Input</label>
              <select id="fb-f-type" ${isSys ? 'disabled' : ''}
                class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none">
                ${FIELD_TYPES.map((t) => `<option value="${t.value}" ${curType === t.value ? 'selected' : ''}>${t.label}</option>`).join('')}
              </select>
            </div>
            <div class="flex items-end gap-4 pb-2">
              <label class="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                <input id="fb-f-req" type="checkbox" ${existing?.required ? 'checked' : ''} ${isSys ? 'disabled' : ''} class="w-4 h-4 accent-brand" />
                <span>Wajib diisi</span>
              </label>
              <label class="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
                <input id="fb-f-cv" type="checkbox" ${existing?.showInCv ? 'checked' : ''} class="w-4 h-4 accent-brand" />
                <span>Tampil di CV</span>
              </label>
            </div>
          </div>
          <div class="grid grid-cols-2 gap-3.5">
            <div>
              <label for="fb-f-min" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Min Karakter (opsional)</label>
              <input id="fb-f-min" type="number" min="0" value="${existing?.minChars || ''}"
                class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none" />
            </div>
            <div>
              <label for="fb-f-max" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Max Karakter (opsional)</label>
              <input id="fb-f-max" type="number" min="0" value="${existing?.maxChars || ''}"
                class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none" />
            </div>
          </div>
          <div>
            <label for="fb-f-opts" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Pilihan (Select / Multi-Select, 1 baris = 1 opsi)</label>
            <textarea id="fb-f-opts" rows="3" ${isSys && existing?.systemKey === 'major' ? 'disabled' : ''}
              placeholder="Opsi 1&#10;Opsi 2"
              class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-xs text-white focus:border-brand focus:outline-none">${escapeHtml((existing?.options || []).join('\n'))}</textarea>
          </div>
        </div>
        <div class="px-6 py-4 border-t border-line bg-canvas/40 flex items-center justify-end gap-2.5 shrink-0">
          <button type="button" data-action="fb-close-modal" class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-slate-200 transition-colors">Batal</button>
          <button type="button" data-action="fb-submit-field" data-period-id="${escapeHtml(periodId)}" data-sec-id="${escapeHtml(secId)}" data-field-id="${escapeHtml(fieldId || '')}"
            class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">Simpan</button>
        </div>
      </div>
    </div>
  `;
}

async function handleFormBuilderAction(action, actionEl) {
  if (!canManageRecruitment()) {
    showToast('Akun Anda tidak memiliki izin mengubah form & pengaturan Recruitment.', 'error');
    return;
  }
  const ctx = getPeriodContext();
  if (!ctx.periodId || ctx.isArchived) {
    showToast('Folder arsip bersifat read-only.', 'warning');
    return;
  }

  try {
    if (action === 'fb-close-modal') {
      const root = document.getElementById('fb-editor-modal-root');
      if (root) root.innerHTML = '';
      return;
    }

    if (action === 'fb-save-config') {
      const isOpen = Boolean(document.getElementById('fb-cfg-isopen')?.checked);
      const rawClose = document.getElementById('fb-cfg-closeat')?.value || '';
      const closeAt = rawClose ? new Date(rawClose).getTime() : null;
      const registrationLink = (document.getElementById('fb-cfg-link')?.value || '').trim().slice(0, 300);
      const finalPassMessage = (document.getElementById('fb-cfg-final-pass-msg')?.value || '').trim().slice(0, 500);
      const now = serverNow();
      await update(ref(db, `recruitment/periods/${ctx.periodId}/config`), {
        isOpen,
        closeAt: Number.isFinite(closeAt) ? closeAt : null,
        registrationLink,
        finalPassMessage,
        updatedAt: now,
        updatedBy: getActorLabel()
      });
      logAccountActivity({
        action: 'recruitment_config',
        category: 'recruitment',
        target: ctx.periodId,
        detail: `${isOpen ? 'Membuka' : 'Menutup'} form Oprec`
      });
      showToast('Pengaturan pendaftaran disimpan.', 'success');
      return;
    }

    if (action === 'fb-save-templates') {
      const wa = (document.getElementById('fb-tpl-wa')?.value || '').trim();
      const subj = (document.getElementById('fb-tpl-email-subj')?.value || '').trim();
      const body = (document.getElementById('fb-tpl-email-body')?.value || '').trim();
      const now = serverNow();
      await update(ref(db, `recruitment/periods/${ctx.periodId}/config`), {
        'waTemplates/reminder': wa || getDefaultWaTemplates().reminder,
        'emailTemplates/reminder/subject': subj || getDefaultEmailTemplates().reminder.subject,
        'emailTemplates/reminder/body': body || getDefaultEmailTemplates().reminder.body,
        updatedAt: now,
        updatedBy: getActorLabel()
      });
      showToast('Template WA & Email berhasil disimpan.', 'success');
      return;
    }

    if (action === 'fb-add-section') {
      openSectionModal(null);
      return;
    }
    if (action === 'fb-edit-section') {
      openSectionModal(actionEl.dataset.secId);
      return;
    }
    if (action === 'fb-submit-section') {
      const title = (document.getElementById('fb-sec-title')?.value || '').trim();
      const description = (document.getElementById('fb-sec-desc')?.value || '').trim();
      if (!title) {
        showToast('Judul sub-folder wajib diisi.', 'warning');
        return;
      }
      const existingId = actionEl.dataset.secId || '';
      const secId = existingId || slugId('sec', title);
      const order = existingId
        ? (Number(ctx.sections[existingId]?.order) || 1)
        : (getSortedSections(ctx.sections, true).length + 1);
      const patch = {
        [`recruitment/periods/${ctx.periodId}/sections/${secId}/title`]: title,
        [`recruitment/periods/${ctx.periodId}/sections/${secId}/description`]: description,
        [`recruitment/periods/${ctx.periodId}/sections/${secId}/order`]: order,
        [`recruitment/periods/${ctx.periodId}/sections/${secId}/active`]: existingId ? (ctx.sections[existingId]?.active !== false) : true
      };
      await commitFormMutation(ctx.periodId, patch, `${existingId ? 'Ubah' : 'Tambah'} sub-folder "${title}"`);
      document.getElementById('fb-editor-modal-root').innerHTML = '';
      showToast('Sub-folder berhasil disimpan.', 'success');
      return;
    }

    if (action === 'fb-move-section') {
      const secId = actionEl.dataset.secId;
      const dir = Number(actionEl.dataset.dir) || 0;
      const list = getSortedSections(ctx.sections, true);
      const idx = list.findIndex((s) => s.id === secId);
      const targetIdx = idx + dir;
      if (idx < 0 || targetIdx < 0 || targetIdx >= list.length) return;
      [list[idx], list[targetIdx]] = [list[targetIdx], list[idx]];
      const patch = {};
      list.forEach((s, i) => {
        patch[`recruitment/periods/${ctx.periodId}/sections/${s.id}/order`] = i + 1;
      });
      await commitFormMutation(ctx.periodId, patch, `Ubah urutan sub-folder`);
      return;
    }

    if (action === 'fb-toggle-section') {
      const secId = actionEl.dataset.secId;
      const sec = ctx.sections[secId];
      if (!sec) return;
      const hasSystemField = Object.values(sec.fields || {}).some((f) => f && f.systemKey);
      const nextActive = sec.active === false;
      if (!nextActive && hasSystemField) {
        showToast('Sub-folder yang berisi field Inti Sistem tidak dapat diarsipkan.', 'warning');
        return;
      }
      const runToggle = async () => {
        await commitFormMutation(
          ctx.periodId,
          { [`recruitment/periods/${ctx.periodId}/sections/${secId}/active`]: nextActive },
          `${nextActive ? 'Aktifkan' : 'Arsipkan'} sub-folder "${sec.title}"`
        );
        showToast(`Sub-folder ${nextActive ? 'diaktifkan' : 'diarsipkan'}.`, 'success');
      };
      if (!nextActive && ctx.hasApplicants) {
        openConfirm({
          title: 'Arsipkan Sub-Folder?',
          message: `Sudah ada pendaftar pada folder ini. Mengarsipkan "${sec.title}" akan menyembunyikannya dari form pendaftar tanpa menghapus jawaban yang sudah masuk.`,
          okText: 'Ya, Arsipkan',
          onConfirm: runToggle
        });
      } else {
        await runToggle();
      }
      return;
    }

    if (action === 'fb-add-field') {
      openFieldModal(actionEl.dataset.secId, null);
      return;
    }
    if (action === 'fb-edit-field') {
      openFieldModal(actionEl.dataset.secId, actionEl.dataset.fieldId);
      return;
    }
    if (action === 'fb-submit-field') {
      const secId = actionEl.dataset.secId;
      const existingId = actionEl.dataset.fieldId || '';
      const sec = ctx.sections[secId];
      if (!sec) return;
      const existing = existingId ? sec.fields?.[existingId] : null;
      const label = (document.getElementById('fb-f-label')?.value || '').trim();
      const helpText = (document.getElementById('fb-f-help')?.value || '').trim();
      if (!label) {
        showToast('Label field wajib diisi.', 'warning');
        return;
      }
      const isSys = Boolean(existing?.systemKey);
      const type = isSys ? existing.type : (document.getElementById('fb-f-type')?.value || 'short_text');
      const required = isSys ? Boolean(existing.required) : Boolean(document.getElementById('fb-f-req')?.checked);
      const showInCv = Boolean(document.getElementById('fb-f-cv')?.checked);
      const minChars = Number(document.getElementById('fb-f-min')?.value) || 0;
      const maxChars = Number(document.getElementById('fb-f-max')?.value) || 0;
      const rawOpts = (document.getElementById('fb-f-opts')?.value || '')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);

      const fieldId = existingId || slugId('f', label);
      const payload = {
        label,
        helpText,
        type,
        required,
        showInCv,
        order: existing ? (Number(existing.order) || 1) : (getSortedFields(sec, true).length + 1),
        active: existing ? (existing.active !== false) : true
      };
      if (isSys) payload.systemKey = existing.systemKey;
      if (minChars > 0) payload.minChars = minChars;
      if (maxChars > 0) payload.maxChars = maxChars;
      if (type === 'select' || type === 'multi_select') {
        payload.options = (isSys && existing?.systemKey === 'major')
          ? (existing.options || [...DEFAULT_MAJOR_OPTIONS])
          : rawOpts;
      }

      const saveFn = async () => {
        await commitFormMutation(
          ctx.periodId,
          { [`recruitment/periods/${ctx.periodId}/sections/${secId}/fields/${fieldId}`]: payload },
          `${existingId ? 'Ubah' : 'Tambah'} field "${label}"`
        );
        document.getElementById('fb-editor-modal-root').innerHTML = '';
        showToast('Field berhasil disimpan.', 'success');
      };

      if (existingId && ctx.hasApplicants) {
        openConfirm({
          title: 'Simpan Perubahan Field?',
          message: 'Sudah ada pendaftar yang mengisi form ini. Perubahan syarat field dapat memengaruhi progres pendaftar.',
          okText: 'Simpan',
          onConfirm: saveFn
        });
      } else {
        await saveFn();
      }
      return;
    }

    if (action === 'fb-move-field') {
      const secId = actionEl.dataset.secId;
      const fieldId = actionEl.dataset.fieldId;
      const dir = Number(actionEl.dataset.dir) || 0;
      const sec = ctx.sections[secId];
      if (!sec) return;
      const list = getSortedFields(sec, true);
      const idx = list.findIndex((f) => f.id === fieldId);
      const targetIdx = idx + dir;
      if (idx < 0 || targetIdx < 0 || targetIdx >= list.length) return;
      [list[idx], list[targetIdx]] = [list[targetIdx], list[idx]];
      const patch = {};
      list.forEach((f, i) => {
        patch[`recruitment/periods/${ctx.periodId}/sections/${secId}/fields/${f.id}/order`] = i + 1;
      });
      await commitFormMutation(ctx.periodId, patch, `Ubah urutan field di "${sec.title}"`);
      return;
    }

    if (action === 'fb-toggle-field') {
      const secId = actionEl.dataset.secId;
      const fieldId = actionEl.dataset.fieldId;
      const f = ctx.sections[secId]?.fields?.[fieldId];
      if (!f) return;
      if (f.systemKey) {
        showToast('Field inti sistem tidak dapat dihapus.', 'warning');
        return;
      }
      const nextActive = f.active === false;
      const shouldHardDelete = !nextActive && !ctx.hasApplicants;
      openConfirm({
        title: shouldHardDelete ? 'Hapus Field?' : (nextActive ? 'Aktifkan Field?' : 'Arsipkan Field?'),
        message: shouldHardDelete
          ? `Field "${f.label}" akan dihapus dari sub-folder ini.`
          : (nextActive
            ? `Field "${f.label}" akan ditampilkan kembali pada form pendaftar.`
            : `Sudah ada pendaftar. Field "${f.label}" akan diarsipkan (jawaban lama tidak hilang dan tetap terlihat BPH).`),
        okText: shouldHardDelete ? 'Hapus' : (nextActive ? 'Aktifkan' : 'Arsipkan'),
        danger: !nextActive,
        onConfirm: async () => {
          const path = `recruitment/periods/${ctx.periodId}/sections/${secId}/fields/${fieldId}${shouldHardDelete ? '' : '/active'}`;
          await commitFormMutation(
            ctx.periodId,
            { [path]: shouldHardDelete ? null : nextActive },
            `${shouldHardDelete ? 'Hapus' : (nextActive ? 'Aktifkan' : 'Arsipkan')} field "${f.label}"`
          );
          showToast('Perubahan field disimpan.', 'success');
        }
      });
      return;
    }

    if (action === 'fb-add-rubric' || action === 'fb-edit-rubric') {
      const stage = actionEl.dataset.stage;
      const aspectId = actionEl.dataset.aspectId || '';
      const existing = aspectId ? (ctx.config?.rubrics?.[stage]?.[aspectId] || getDefaultRubrics()[stage]?.[aspectId]) : null;
      const root = document.getElementById('fb-editor-modal-root');
      if (!root) return;
      root.innerHTML = `
        <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-3 sm:p-4" data-fb-backdrop="1">
          <div class="bg-surface border border-line-strong rounded-2xl max-w-sm w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
            <div class="px-6 py-4 border-b border-line flex items-center justify-between gap-3 shrink-0">
              <div class="flex items-center gap-2.5 min-w-0">
                <div class="w-8 h-8 rounded-lg bg-brand/15 border border-brand/40 text-brand flex items-center justify-center shrink-0">
                  <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11.049 2.927c.3-.921 1.603-.921 1.902 0l1.519 4.674a1 1 0 00.95.69h4.915c.969 0 1.371 1.24.588 1.81l-3.976 2.888a1 1 0 00-.363 1.118l1.518 4.674c.3.922-.755 1.688-1.538 1.118l-3.976-2.888a1 1 0 00-1.176 0l-3.976 2.888c-.783.57-1.838-.197-1.538-1.118l1.518-4.674a1 1 0 00-.363-1.118l-3.976-2.888c-.784-.57-.38-1.81.588-1.81h4.914a1 1 0 00.951-.69l1.519-4.674z"/>
                  </svg>
                </div>
                <div class="min-w-0">
                  <h3 class="text-base font-bold text-white truncate">${existing ? 'Edit Aspek Rubrik' : 'Tambah Aspek Rubrik'}</h3>
                  <p class="text-[11px] text-slate-400 truncate">Skala penilaian 1&ndash;5 per tahap</p>
                </div>
              </div>
              <button type="button" data-action="fb-close-modal" aria-label="Tutup" class="camvis-modal-close text-slate-400 hover:text-white text-xl leading-none">&times;</button>
            </div>
            <div class="p-6 space-y-4 overflow-y-auto">
              <div>
                <label for="fb-rubric-label" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Nama Aspek Penilaian</label>
                <input id="fb-rubric-label" type="text" maxlength="80" value="${escapeHtml(existing?.label || '')}" placeholder="Contoh: Public Speaking"
                  class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-sm text-white focus:border-brand focus:outline-none" />
              </div>
            </div>
            <div class="px-6 py-4 border-t border-line bg-canvas/40 flex items-center justify-end gap-2.5 shrink-0">
              <button type="button" data-action="fb-close-modal" class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-slate-200 transition-colors">Batal</button>
              <button type="button" data-action="fb-submit-rubric" data-stage="${escapeHtml(stage)}" data-aspect-id="${escapeHtml(aspectId)}"
                class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">Simpan</button>
            </div>
          </div>
        </div>
      `;
      return;
    }

    if (action === 'fb-submit-rubric') {
      const stage = actionEl.dataset.stage;
      const existingId = actionEl.dataset.aspectId || '';
      const label = (document.getElementById('fb-rubric-label')?.value || '').trim();
      if (!label) { showToast('Nama aspek wajib diisi.', 'warning'); return; }
      const rawStage = ctx.config?.rubrics?.[stage] || getDefaultRubrics()[stage] || {};
      const aspectId = existingId || slugId('asp', label);
      const order = existingId ? (Number(rawStage[existingId]?.order) || 1) : (Object.keys(rawStage).length + 1);
      const baseRubrics = ctx.config?.rubrics?.[stage] ? {} : { [`recruitment/periods/${ctx.periodId}/config/rubrics/${stage}`]: rawStage };
      if (Object.keys(baseRubrics).length > 0) await update(ref(db), baseRubrics);
      await update(ref(db), {
        [`recruitment/periods/${ctx.periodId}/config/rubrics/${stage}/${aspectId}`]: {
          label,
          order,
          active: existingId ? (rawStage[existingId]?.active !== false) : true
        },
        [`recruitment/periods/${ctx.periodId}/config/updatedAt`]: serverNow(),
        [`recruitment/periods/${ctx.periodId}/config/updatedBy`]: getActorLabel()
      });
      document.getElementById('fb-editor-modal-root').innerHTML = '';
      showToast('Aspek rubrik disimpan.', 'success');
      return;
    }

    if (action === 'fb-move-rubric') {
      const stage = actionEl.dataset.stage;
      const aspectId = actionEl.dataset.aspectId;
      const dir = Number(actionEl.dataset.dir) || 0;
      const rawStage = ctx.config?.rubrics?.[stage] || getDefaultRubrics()[stage] || {};
      const list = Object.entries(rawStage)
        .filter(([, a]) => a && typeof a === 'object')
        .map(([id, a]) => ({ id, ...a }))
        .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
      const idx = list.findIndex((a) => a.id === aspectId);
      const tIdx = idx + dir;
      if (idx < 0 || tIdx < 0 || tIdx >= list.length) return;
      [list[idx], list[tIdx]] = [list[tIdx], list[idx]];
      const nextStageObj = {};
      list.forEach((a, i) => {
        nextStageObj[a.id] = { label: a.label, order: i + 1, active: a.active !== false };
      });
      await update(ref(db), {
        [`recruitment/periods/${ctx.periodId}/config/rubrics/${stage}`]: nextStageObj,
        [`recruitment/periods/${ctx.periodId}/config/updatedAt`]: serverNow(),
        [`recruitment/periods/${ctx.periodId}/config/updatedBy`]: getActorLabel()
      });
      return;
    }

    if (action === 'fb-toggle-rubric') {
      const stage = actionEl.dataset.stage;
      const aspectId = actionEl.dataset.aspectId;
      const rawStage = ctx.config?.rubrics?.[stage] || getDefaultRubrics()[stage] || {};
      const target = rawStage[aspectId];
      if (!target) return;
      if (!ctx.config?.rubrics?.[stage]) {
        await update(ref(db), { [`recruitment/periods/${ctx.periodId}/config/rubrics/${stage}`]: rawStage });
      }
      await update(ref(db), {
        [`recruitment/periods/${ctx.periodId}/config/rubrics/${stage}/${aspectId}/active`]: target.active === false,
        [`recruitment/periods/${ctx.periodId}/config/updatedAt`]: serverNow(),
        [`recruitment/periods/${ctx.periodId}/config/updatedBy`]: getActorLabel()
      });
      showToast('Status aspek rubrik diperbarui.', 'success');
      return;
    }

    if (action === 'fb-add-stage' || action === 'fb-edit-stage') {
      openStageModal(action === 'fb-edit-stage' ? (actionEl.dataset.stage || null) : null);
      return;
    }

    if (action === 'fb-submit-stage') {
      const existingKey = actionEl.dataset.stage || '';
      const label = (document.getElementById('fb-st-label')?.value || '').trim().slice(0, 60);
      const evaluatorCount = Math.max(1, Math.min(20, Number(document.getElementById('fb-st-evals')?.value) || 1));
      const hasSchedule = Boolean(document.getElementById('fb-st-schedule')?.checked);
      const hasAttendance = Boolean(document.getElementById('fb-st-attendance')?.checked);
      if (!label) {
        showToast('Nama tahap seleksi wajib diisi.', 'warning');
        return;
      }

      const currentStages = getSelectionStages(ctx.config);
      let nextStages;
      let targetKey = existingKey;
      const patch = {};

      if (existingKey) {
        nextStages = currentStages.map((s) => {
          if (s.key !== existingKey) return s;
          return {
            ...s,
            label,
            evaluatorCount: s.isFinal ? 0 : evaluatorCount,
            hasSchedule: s.isFinal ? false : (s.key === 'cv' ? false : hasSchedule),
            hasAttendance: s.isFinal ? false : (s.key === 'cv' ? false : hasAttendance)
          };
        });
      } else {
        targetKey = slugId('stage', label);
        const nonFinal = currentStages.filter((s) => !s.isFinal);
        const finalSt = currentStages.find((s) => s.isFinal);
        const newStage = {
          key: targetKey,
          label,
          order: nonFinal.length + 1,
          hasSchedule,
          hasAttendance,
          evaluatorCount,
          isFinal: false,
          system: false
        };
        nextStages = [...nonFinal, newStage, finalSt];
        // Seed starter rubric aspects for newly created custom stage so BPH can score immediately
        if (!ctx.config?.rubrics?.[targetKey]) {
          patch[`recruitment/periods/${ctx.periodId}/config/rubrics/${targetKey}`] = {
            performa: { label: 'Kualitas Performa', order: 1, active: true },
            komunikasi: { label: 'Komunikasi & Sikap', order: 2, active: true }
          };
        }
      }

      const serialized = nextStages.map((s, idx) => ({
        key: s.key,
        label: s.label,
        order: s.isFinal ? 999 : idx + 1,
        hasSchedule: Boolean(s.hasSchedule),
        hasAttendance: Boolean(s.hasAttendance),
        evaluatorCount: s.isFinal ? 0 : (Number(s.evaluatorCount) || 1),
        isFinal: Boolean(s.isFinal),
        system: Boolean(s.system)
      }));

      patch[`recruitment/periods/${ctx.periodId}/config/selectionStages`] = serialized;
      patch[`recruitment/periods/${ctx.periodId}/config/updatedAt`] = serverNow();
      patch[`recruitment/periods/${ctx.periodId}/config/updatedBy`] = getActorLabel();
      await update(ref(db), patch);
      logAccountActivity({
        action: 'recruitment_stage',
        category: 'recruitment',
        target: ctx.periodId,
        detail: `${existingKey ? 'Ubah' : 'Tambah'} tahap seleksi "${label}"`
      });
      const root = document.getElementById('fb-editor-modal-root');
      if (root) root.innerHTML = '';
      showToast(`Tahap seleksi "${label}" disimpan.`, 'success');
      return;
    }

    if (action === 'fb-move-stage') {
      const stageKey = actionEl.dataset.stage;
      const dir = Number(actionEl.dataset.dir) || 0;
      const currentStages = getSelectionStages(ctx.config);
      const cvStage = currentStages.find((s) => s.key === 'cv');
      const finalStage = currentStages.find((s) => s.isFinal);
      const middle = currentStages.filter((s) => s.key !== 'cv' && !s.isFinal);
      const idx = middle.findIndex((s) => s.key === stageKey);
      const tIdx = idx + dir;
      if (idx < 0 || tIdx < 0 || tIdx >= middle.length) return;
      [middle[idx], middle[tIdx]] = [middle[tIdx], middle[idx]];
      const serialized = [cvStage, ...middle, finalStage].filter(Boolean).map((s, i) => ({
        key: s.key,
        label: s.label,
        order: s.isFinal ? 999 : i + 1,
        hasSchedule: Boolean(s.hasSchedule),
        hasAttendance: Boolean(s.hasAttendance),
        evaluatorCount: s.isFinal ? 0 : (Number(s.evaluatorCount) || 1),
        isFinal: Boolean(s.isFinal),
        system: Boolean(s.system)
      }));
      await update(ref(db), {
        [`recruitment/periods/${ctx.periodId}/config/selectionStages`]: serialized,
        [`recruitment/periods/${ctx.periodId}/config/updatedAt`]: serverNow(),
        [`recruitment/periods/${ctx.periodId}/config/updatedBy`]: getActorLabel()
      });
      showToast('Urutan tahap seleksi diperbarui.', 'success');
      return;
    }

    if (action === 'fb-delete-stage') {
      const stageKey = actionEl.dataset.stage;
      const currentStages = getSelectionStages(ctx.config);
      const target = currentStages.find((s) => s.key === stageKey);
      if (!target || target.system || target.isFinal) {
        showToast('Tahap inti sistem tidak dapat dihapus.', 'warning');
        return;
      }
      openConfirm({
        title: `Hapus Tahap "${target.label}"?`,
        message: `Tahap "${target.label}" akan dihapus dari alur seleksi & jadwal periode ini. Alur kelulusan otomatis menyambungkan tahap sebelum dan sesudahnya.`,
        okText: 'Ya, Hapus',
        danger: true,
        onConfirm: async () => {
          const remaining = currentStages
            .filter((s) => s.key !== stageKey)
            .map((s, i) => ({
              key: s.key,
              label: s.label,
              order: s.isFinal ? 999 : i + 1,
              hasSchedule: Boolean(s.hasSchedule),
              hasAttendance: Boolean(s.hasAttendance),
              evaluatorCount: s.isFinal ? 0 : (Number(s.evaluatorCount) || 1),
              isFinal: Boolean(s.isFinal),
              system: Boolean(s.system)
            }));
          await update(ref(db), {
            [`recruitment/periods/${ctx.periodId}/config/selectionStages`]: remaining,
            [`recruitment/periods/${ctx.periodId}/config/updatedAt`]: serverNow(),
            [`recruitment/periods/${ctx.periodId}/config/updatedBy`]: getActorLabel()
          });
          logAccountActivity({
            action: 'recruitment_stage',
            category: 'recruitment',
            target: ctx.periodId,
            detail: `Hapus tahap seleksi "${target.label}"`
          });
          showToast(`Tahap "${target.label}" dihapus.`, 'success');
        }
      });
      return;
    }
  } catch (err) {
    handleWriteError(err, 'Gagal menyimpan perubahan form builder');
  }
}

function openStageModal(stageKey = null) {
  const ctx = getPeriodContext();
  const stages = getSelectionStages(ctx.config);
  const existing = stageKey ? stages.find((s) => s.key === stageKey) : null;
  const isCv = existing?.key === 'cv';
  const root = document.getElementById('fb-editor-modal-root');
  if (!root) return;
  root.innerHTML = `
    <div class="fixed inset-0 z-50 modal-backdrop flex items-center justify-center p-3 sm:p-4" data-fb-backdrop="1">
      <div class="bg-surface border border-line-strong rounded-2xl max-w-md w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden">
        <div class="px-6 py-4 border-b border-line flex items-center justify-between gap-3 shrink-0">
          <div class="flex items-center gap-2.5 min-w-0">
            <div class="w-8 h-8 rounded-lg bg-brand/15 border border-brand/40 text-brand flex items-center justify-center shrink-0 font-extrabold text-sm">${existing ? '&#9998;' : '+'}</div>
            <div class="min-w-0">
              <h3 class="text-base font-bold text-white truncate">${existing ? 'Edit Tahap Seleksi' : 'Tambah Tahap Seleksi'}</h3>
              <p class="text-[11px] text-slate-400 truncate">Atur nama tahap, jadwal, absensi, dan jumlah penilai</p>
            </div>
          </div>
          <button type="button" data-action="fb-close-modal" aria-label="Tutup" class="camvis-modal-close text-slate-400 hover:text-white text-xl leading-none">&times;</button>
        </div>
        <div class="p-6 space-y-4 overflow-y-auto">
          <div>
            <label for="fb-st-label" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Nama Tahap</label>
            <input id="fb-st-label" type="text" maxlength="60" value="${escapeHtml(existing?.label || '')}" placeholder="Contoh: Tutor 4 / FGD / Wawancara"
              class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-sm text-white focus:border-brand focus:outline-none" />
          </div>
          <div>
            <label for="fb-st-evals" class="block text-xs font-bold uppercase tracking-wider text-slate-300 mb-1.5">Target Jumlah Penilai / Tutor / Pewawancara</label>
            <input id="fb-st-evals" type="number" min="1" max="20" value="${Number(existing?.evaluatorCount) || 2}"
              class="w-full px-3.5 py-2.5 rounded-lg bg-canvas border border-line text-sm text-white focus:border-brand focus:outline-none" />
          </div>
          ${!isCv ? `
            <div class="space-y-2.5 pt-1">
              <label class="flex items-center justify-between gap-3 p-3 rounded-xl bg-canvas border border-line cursor-pointer">
                <div>
                  <div class="text-xs font-bold text-white">Butuh Jadwal / Ruangan</div>
                  <div class="text-[11px] text-slate-400">Muncul di tab Jadwal agar bisa atur slot &amp; ruangan</div>
                </div>
                <input id="fb-st-schedule" type="checkbox" ${existing ? (existing.hasSchedule ? 'checked' : '') : 'checked'} class="w-4 h-4 accent-brand" />
              </label>
              <label class="flex items-center justify-between gap-3 p-3 rounded-xl bg-canvas border border-line cursor-pointer">
                <div>
                  <div class="text-xs font-bold text-white">Catat Kehadiran (Hadir/Izin/Alpa)</div>
                  <div class="text-[11px] text-slate-400">Tampilkan kolom kehadiran pada tab Seleksi (cocok untuk Tutor)</div>
                </div>
                <input id="fb-st-attendance" type="checkbox" ${existing?.hasAttendance ? 'checked' : ''} class="w-4 h-4 accent-brand" />
              </label>
            </div>
          ` : ''}
        </div>
        <div class="px-6 py-4 border-t border-line bg-canvas/40 flex items-center justify-end gap-2.5 shrink-0">
          <button type="button" data-action="fb-close-modal" class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 border border-line-strong text-xs font-bold text-slate-200 transition-colors">Batal</button>
          <button type="button" data-action="fb-submit-stage" data-stage="${escapeHtml(stageKey || '')}"
            class="px-4 py-2 rounded-lg bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">Simpan Tahap</button>
        </div>
      </div>
    </div>
  `;
}

export {
  DEFAULT_MAJOR_OPTIONS,
  FIELD_TYPES,
  computeApplicantProgress,
  getDefaultEmailTemplates,
  getDefaultRubrics,
  getDefaultSections,
  getDefaultSelectionStages,
  getDefaultWaTemplates,
  getRubricStages,
  getScheduleStages,
  getSelectionStages,
  getSortedFields,
  getSortedSections,
  handleFormBuilderAction,
  isFieldAnswerValid,
  openStageModal,
  renderFormBuilderTab
};
