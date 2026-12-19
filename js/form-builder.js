import { db, ref, update } from './firebase.js';
import { canManageRecruitment, getActorLabel, logAccountActivity } from './permissions.js';
import { state } from './state.js';
import {
  cvBadge,
  cvIcon,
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

const CORE_SYSTEM_KEYS = ['fullName', 'nim', 'major', 'phone', 'photo'];

function clonePlain(obj) {
  return JSON.parse(JSON.stringify(obj || {}));
}

function resolveEffectiveSections(sectionsObj) {
  const defaults = getDefaultSections();
  const raw = sectionsObj && typeof sectionsObj === 'object' ? sectionsObj : {};
  const rawKeys = Object.keys(raw).filter((k) => raw[k] && typeof raw[k] === 'object');
  if (rawKeys.length === 0) {
    return clonePlain(defaults);
  }

  const merged = clonePlain(raw);
  const existingSysKeys = new Set();
  Object.values(merged).forEach((sec) => {
    if (!sec || typeof sec !== 'object') return;
    Object.values(sec.fields || {}).forEach((f) => {
      if (f && typeof f === 'object' && f.systemKey) {
        existingSysKeys.add(f.systemKey);
      }
    });
  });

  ['data_diri', 'cv_foto'].forEach((defSecId) => {
    const defSec = defaults[defSecId];
    if (!defSec) return;
    const defSysEntries = Object.entries(defSec.fields || {}).filter(([, f]) => f && f.systemKey);
    const missingSys = defSysEntries.filter(([, f]) => !existingSysKeys.has(f.systemKey));
    if (missingSys.length === 0) return;
    if (!merged[defSecId] || typeof merged[defSecId] !== 'object') {
      merged[defSecId] = clonePlain(defSec);
    } else {
      if (!merged[defSecId].fields || typeof merged[defSecId].fields !== 'object') {
        merged[defSecId].fields = {};
      }
      missingSys.forEach(([fid, fObj]) => {
        if (!merged[defSecId].fields[fid]) {
          merged[defSecId].fields[fid] = clonePlain(fObj);
        }
      });
    }
  });

  return merged;
}

function notifyFormBuilderRerender() {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('camvis:recruitment-rerender'));
    }
  } catch (_) {}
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

function computeFormPreviewText(tpl, genText = 'Gen 15') {
  const sampleDate = 'Minggu, 20 Desember 2026';
  return String(tpl || '')
    .replace(/\{nama\}/gi, 'Nadia')
    .replace(/\{gen\}/gi, genText || 'Gen 15')
    .replace(/\{progres\}/gi, '3/4')
    .replace(/\{daftar_belum\}/gi, 'Product Knowledge')
    .replace(/\{deadline\}/gi, `${sampleDate}, 23.59 WIB`)
    .replace(/\{link\}/gi, `${window.location.origin}${window.location.pathname}#daftar`)
    .replace(/\{tahap\}/gi, 'Tutor 1')
    .replace(/\{jadwal\}/gi, `${sampleDate}, 09.00 WIB di Ruang C-0702`);
}

let lastTemplateFocusId = 'fb-tpl-wa';
let fbListenersAttached = false;
let fbConfigDirty = false;
let fbTplDirty = false;

function syncFbDirtyBadges() {
  document.getElementById('fb-cfg-dirty-badge')?.classList.toggle('d-none', !fbConfigDirty);
  document.getElementById('fb-tpl-dirty-badge')?.classList.toggle('d-none', !fbTplDirty);
}

function hasUnsavedFormBuilderChanges() {
  return Boolean(fbConfigDirty || fbTplDirty);
}

function resetFormBuilderDirty() {
  fbConfigDirty = false;
  fbTplDirty = false;
  syncFbDirtyBadges();
}

function refreshFormTemplatePreview() {
  const waPrevEl = document.getElementById('fb-tpl-preview');
  const waEl = document.getElementById('fb-tpl-wa');
  const subjPrevEl = document.getElementById('fb-tpl-email-subj-preview');
  const bodyPrevEl = document.getElementById('fb-tpl-email-body-preview');
  const subjEl = document.getElementById('fb-tpl-email-subj');
  const bodyEl = document.getElementById('fb-tpl-email-body');
  const periodMeta = state.recruitmentPeriodList?.[state.recruitmentSelectedPeriodId] || {};
  const genText = periodMeta.gen || 'Gen 15';
  if (waPrevEl && waEl) {
    waPrevEl.textContent = computeFormPreviewText(waEl.value, genText) || '(Template WhatsApp masih kosong)';
  }
  if (subjPrevEl && subjEl) {
    subjPrevEl.textContent = computeFormPreviewText(subjEl.value, genText) || '(Subjek email kosong)';
  }
  if (bodyPrevEl && bodyEl) {
    bodyPrevEl.textContent = computeFormPreviewText(bodyEl.value, genText) || '(Isi email masih kosong)';
  }
}

function bindFormBuilderLiveEvents() {
  if (fbListenersAttached || typeof document === 'undefined') return;
  fbListenersAttached = true;

  document.addEventListener('focusin', (e) => {
    const id = e.target?.id;
    if (id === 'fb-tpl-wa' || id === 'fb-tpl-email-subj' || id === 'fb-tpl-email-body') {
      lastTemplateFocusId = id;
    }
  });

  document.addEventListener('input', (e) => {
    const id = e.target?.id;
    if (id === 'fb-tpl-wa' || id === 'fb-tpl-email-subj' || id === 'fb-tpl-email-body') {
      fbTplDirty = true;
      syncFbDirtyBadges();
      refreshFormTemplatePreview();
    }
    if (id === 'fb-cfg-closeat' || id === 'fb-cfg-link' || id === 'fb-cfg-final-pass-msg') {
      fbConfigDirty = true;
      syncFbDirtyBadges();
    }
    if (id === 'fb-cfg-closeat') {
      document.getElementById('fb-cfg-closeat-err')?.classList.add('d-none');
      e.target.classList.remove('cv-input-err');
    }
  });

  document.addEventListener('change', (e) => {
    if (e.target?.id === 'fb-f-type') {
      const val = e.target.value;
      const isText = val === 'short_text' || val === 'long_text';
      const isChoice = val === 'select' || val === 'multi_select';
      document.getElementById('fb-f-len-wrap')?.classList.toggle('d-none', !isText);
      document.getElementById('fb-f-opts-wrap')?.classList.toggle('d-none', !isChoice);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target?.dataset?.fbQuickInput === '1') {
      e.preventDefault();
      const stage = e.target.dataset.stage;
      const btn = document.querySelector(`[data-action="fb-quick-add-rubric"][data-stage="${CSS.escape(stage || '')}"]`);
      if (btn) handleFormBuilderAction('fb-quick-add-rubric', btn);
    }
  });
}

function renderFormBuilderTab({ periodId, config, sections, isArchived, hasApplicants, canWrite }) {
  bindFormBuilderLiveEvents();
  const editable = Boolean(canWrite && !isArchived);
  const cfg = config || {};
  const isOpen = cfg.isOpen === true;
  const closeAtLocal = toDatetimeLocalValue(cfg.closeAt);
  const regLink = cfg.registrationLink || `${window.location.origin}${window.location.pathname}#daftar`;
  const waTpl = cfg.waTemplates?.reminder || getDefaultWaTemplates().reminder;
  const emailSubj = cfg.emailTemplates?.reminder?.subject || getDefaultEmailTemplates().reminder.subject;
  const emailBody = cfg.emailTemplates?.reminder?.body || getDefaultEmailTemplates().reminder.body;
  const effectiveSections = resolveEffectiveSections(sections);
  const allSections = getSortedSections(effectiveSections, true);
  const stages = getSelectionStages(cfg);
  const movableStages = stages.filter((s) => !s.system && !s.isFinal);
  const periodMeta = state.recruitmentPeriodList?.[periodId] || {};
  const genText = periodMeta.gen || 'Gen 15';
  const previewText = computeFormPreviewText(waTpl, genText);
  const previewEmailSubj = computeFormPreviewText(emailSubj, genText);
  const previewEmailBody = computeFormPreviewText(emailBody, genText);
  const varChips = ['{nama}', '{gen}', '{progres}', '{daftar_belum}', '{deadline}', '{link}', '{tahap}', '{jadwal}'];

  return `
    <div class="space-y-6">
      ${isArchived ? `
        <div class="rounded-xl bg-amber-500/10 border border-amber-500/35 px-4 py-3 flex items-start gap-2.5 text-xs sm:text-sm text-amber-200">
          ${cvIcon('lock', 16, 'mt-0.5 shrink-0')}
          <span><strong>Folder arsip, hanya baca.</strong> Periode ini sudah selesai, jadi pengaturan, tahapan, dan struktur form tidak dapat diubah.</span>
        </div>
      ` : ''}

      <!-- Top 2-Column Grid: Pendaftaran + Tahapan Seleksi & Rubrik -->
      <div class="grid grid-cols-1 xl:grid-cols-2 gap-5 items-start">
        <!-- 1. Pendaftaran -->
        <section class="cv-card p-5 space-y-5">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 class="text-base font-extrabold text-white">Pendaftaran</h2>
              <p class="text-xs text-slate-400 mt-0.5">Status, deadline, link daftar, dan pesan kelulusan akhir.</p>
            </div>
            <span id="fb-cfg-status-badge">${cvBadge(isOpen ? 'Pendaftaran dibuka' : 'Pendaftaran ditutup', isOpen ? 'success' : 'neutral')}</span>
          </div>

          <div class="p-3.5 rounded-xl bg-canvas border border-line flex items-center justify-between gap-3">
            <div class="min-w-0">
              <div id="fb-cfg-open-text" class="text-sm font-bold text-white">${isOpen ? 'Pendaftaran dibuka' : 'Pendaftaran ditutup'}</div>
              <div class="text-xs text-slate-400 mt-0.5">
                ${isOpen ? 'Tombol Daftar tampil di halaman Login pendaftar.' : 'Halaman daftar menampilkan info penutupan.'}
              </div>
            </div>
            <input id="fb-cfg-isopen" type="checkbox" ${isOpen ? 'checked' : ''} ${editable ? '' : 'disabled'} class="sr-only" />
            <button type="button" data-action="fb-toggle-open-switch" role="switch" aria-checked="${isOpen ? 'true' : 'false'}"
              aria-label="Aktifkan atau tutup pendaftaran Oprec" ${editable ? '' : 'disabled'} class="cv-switch shrink-0">
              <span class="cv-switch-thumb"></span>
            </button>
          </div>

          <div>
            <label for="fb-cfg-closeat" class="cv-label">Deadline pendaftaran</label>
            <input id="fb-cfg-closeat" type="datetime-local" value="${escapeHtml(closeAtLocal)}" ${editable ? '' : 'disabled'}
              class="cv-input${editable ? '' : ' cv-input-readonly'}" />
            <p class="cv-field-hint">Form 100% otomatis terkirim saat deadline lewat.</p>
            <p id="fb-cfg-closeat-err" class="d-none cv-field-err">Deadline tidak boleh di masa lalu ketika pendaftaran dibuka.</p>
          </div>

          <div>
            <label for="fb-cfg-link" class="cv-label">Link daftar</label>
            <div class="flex items-center gap-2">
              <input id="fb-cfg-link" type="url" value="${escapeHtml(regLink)}" ${editable ? '' : 'disabled'}
                placeholder="https://..." class="cv-input flex-1 min-w-0${editable ? '' : ' cv-input-readonly'}" />
              <button type="button" data-action="fb-copy-link" class="cv-btn cv-btn-secondary cv-btn-sm shrink-0">
                ${cvIcon('copy', 15)}
                <span>Salin</span>
              </button>
            </div>
            <p class="cv-field-hint">Dipakai pada placeholder <code class="font-bold">{link}</code> di WA dan Email.</p>
          </div>

          <div>
            <label for="fb-cfg-final-pass-msg" class="cv-label">Pesan kelulusan akhir</label>
            <textarea id="fb-cfg-final-pass-msg" rows="3" maxlength="500" ${editable ? '' : 'disabled'}
              placeholder="Tim BPH sedang menyiapkan aktivasi akun Member-mu. Kabar selanjutnya dikirim lewat email dan WhatsApp."
              class="cv-textarea${editable ? '' : ' cv-input-readonly'}">${escapeHtml(cfg.finalPassMessage || '')}</textarea>
            <p class="cv-field-hint">Tampil di portal pendaftar yang lolos final. Kosongkan untuk pesan bawaan.</p>
          </div>

          ${editable ? `
            <div class="flex flex-wrap items-center justify-end gap-3 pt-1">
              <span id="fb-cfg-dirty-badge" class="${fbConfigDirty ? '' : 'd-none'} cv-badge cv-badge-warning">Belum disimpan</span>
              <button type="button" data-action="fb-save-config" data-period-id="${escapeHtml(periodId)}" class="cv-btn cv-btn-primary">
                <span>Simpan Pengaturan</span>
              </button>
            </div>
          ` : ''}
        </section>

        <!-- 2. Tahapan Seleksi & Rubrik -->
        <section class="cv-card p-5 space-y-4">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div class="min-w-0 flex-1">
              <h2 class="text-base font-extrabold text-white">Tahapan seleksi</h2>
              <p class="text-xs text-slate-400 mt-0.5">Urutan tahap, jumlah penilai, dan aspek rubrik 1&ndash;5. Perubahan langsung tersimpan.</p>
            </div>
            ${editable ? `
              <button type="button" data-action="fb-add-stage" data-period-id="${escapeHtml(periodId)}" class="cv-btn cv-btn-secondary cv-btn-sm shrink-0">
                ${cvIcon('plus', 15)}
                <span>Tambah Tahap</span>
              </button>
            ` : ''}
          </div>

          <div class="space-y-3">
            ${stages.map((st, idx) => {
              const movIdx = movableStages.findIndex((m) => m.key === st.key);
              const showRubrics = !st.isFinal;
              const rawStage = showRubrics ? (cfg.rubrics?.[st.key] || getDefaultRubrics()[st.key] || {}) : {};
              const aspects = Object.entries(rawStage)
                .filter(([, a]) => a && typeof a === 'object')
                .map(([id, a]) => ({ id, ...a }))
                .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));

              return `
                <div class="rounded-xl bg-canvas border border-line p-4 space-y-3">
                  <div class="flex flex-wrap items-start justify-between gap-2">
                    <div class="flex items-start gap-2.5 min-w-0">
                      <span class="w-6 h-6 rounded-full bg-[#012750] text-[#F2C94C] text-xs font-extrabold inline-flex items-center justify-center shrink-0 tnum mt-0.5">${idx + 1}</span>
                      <div class="min-w-0 space-y-1">
                        <div class="text-sm font-extrabold text-white">${escapeHtml(st.label)}</div>
                        <div class="flex flex-wrap items-center gap-1.5">
                          ${st.isFinal
                            ? cvBadge('Keputusan akhir', 'gold')
                            : `
                              ${cvBadge(st.hasSchedule ? (st.hasAttendance ? 'Jadwal & kehadiran' : 'Pakai jadwal') : 'Tanpa jadwal', st.hasSchedule ? 'info' : 'neutral')}
                              ${cvBadge(`${st.evaluatorCount} penilai`, 'navy')}
                            `
                          }
                          ${st.system ? cvBadge('Inti', 'neutral') : ''}
                        </div>
                      </div>
                    </div>

                    ${editable && !st.isFinal ? `
                      <div class="flex items-center gap-1 shrink-0">
                        ${!st.system && movIdx > 0 ? `<button type="button" data-action="fb-move-stage" data-stage="${escapeHtml(st.key)}" data-dir="-1" class="cv-btn-icon" aria-label="Naikkan tahap" title="Naik">${cvIcon('arrowUp', 14)}</button>` : ''}
                        ${!st.system && movIdx >= 0 && movIdx < movableStages.length - 1 ? `<button type="button" data-action="fb-move-stage" data-stage="${escapeHtml(st.key)}" data-dir="1" class="cv-btn-icon" aria-label="Turunkan tahap" title="Turun">${cvIcon('arrowDown', 14)}</button>` : ''}
                        <button type="button" data-action="fb-edit-stage" data-stage="${escapeHtml(st.key)}" class="cv-btn-icon" aria-label="Edit tahap ${escapeHtml(st.label)}" title="Edit tahap">${cvIcon('edit', 14)}</button>
                        ${!st.system ? `<button type="button" data-action="fb-delete-stage" data-stage="${escapeHtml(st.key)}" class="cv-btn-icon text-red-400" aria-label="Hapus tahap ${escapeHtml(st.label)}" title="Hapus tahap">${cvIcon('trash', 14)}</button>` : ''}
                      </div>
                    ` : ''}
                  </div>

                  ${showRubrics ? `
                    <div class="pt-2 border-t border-line/60 space-y-2.5">
                      <div class="flex flex-wrap items-center gap-1.5">
                        ${aspects.length === 0 ? `<span class="text-xs text-slate-500">Belum ada aspek rubrik.</span>` : aspects.map((a) => `
                          <span class="inline-flex items-center gap-1 pl-3 pr-1 py-0.5 rounded-full border text-xs font-semibold ${a.active === false ? 'border-line bg-surface text-slate-400 line-through' : 'border-line-strong bg-surface text-slate-200'}">
                            <span>${escapeHtml(a.label)}</span>
                            ${editable ? `
                              <button type="button" data-action="fb-edit-rubric" data-stage="${escapeHtml(st.key)}" data-aspect-id="${escapeHtml(a.id)}"
                                class="w-8 h-8 sm:w-7 sm:h-7 inline-flex items-center justify-center rounded-full hover:bg-elevated text-slate-400 hover:text-white" aria-label="Edit aspek ${escapeHtml(a.label)}" title="Edit aspek">
                                ${cvIcon('edit', 12)}
                              </button>
                              <button type="button" data-action="fb-toggle-rubric" data-stage="${escapeHtml(st.key)}" data-aspect-id="${escapeHtml(a.id)}"
                                class="w-8 h-8 sm:w-7 sm:h-7 inline-flex items-center justify-center rounded-full hover:bg-elevated ${a.active === false ? 'text-emerald-400' : 'text-red-400'}" aria-label="${a.active === false ? 'Aktifkan' : 'Arsipkan'} aspek ${escapeHtml(a.label)}" title="${a.active === false ? 'Aktifkan' : 'Arsipkan'}">
                                ${a.active === false ? cvIcon('rotateCcw', 12) : cvIcon('x', 12)}
                              </button>
                            ` : ''}
                          </span>
                        `).join('')}
                      </div>
                      ${editable ? `
                        <div class="flex items-center gap-2">
                          <input id="fb-quick-rubric-${escapeHtml(st.key)}" type="text" maxlength="80" data-fb-quick-input="1" data-stage="${escapeHtml(st.key)}"
                            placeholder="Aspek baru untuk ${escapeHtml(st.label)}" class="cv-input flex-1 min-w-0" />
                          <button type="button" data-action="fb-quick-add-rubric" data-stage="${escapeHtml(st.key)}" class="cv-btn cv-btn-secondary cv-btn-sm shrink-0">
                            ${cvIcon('plus', 14)}
                            <span>Tambah</span>
                          </button>
                        </div>
                      ` : ''}
                    </div>
                  ` : ''}
                </div>
              `;
            }).join('')}
          </div>
        </section>
      </div>

      <!-- 3. Sub-folder & Field -->
      <section class="cv-card p-5 space-y-5">
        <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div class="min-w-0 flex-1 space-y-1">
            <h2 class="text-base font-extrabold" style="color:var(--cv-ink);">Sub-folder &amp; field</h2>
            <p class="text-xs" style="color:var(--cv-ink-2);">Setiap perubahan struktur menaikkan versi form. Pendaftar yang mengisi versi lama ditandai <strong style="color:var(--cv-ink);">Form lawas</strong>. 5 field sistem inti (Nama Lengkap, NIM, Program Studi, No. HP, Pas Foto) dilindungi &amp; tampil di Data Diri / CV &amp; Foto.</p>
          </div>
          <div class="flex items-center gap-2.5 shrink-0">
            <span class="cv-badge cv-badge-navy tnum">Form v${Number(cfg.formVersion) || 1}</span>
            ${editable ? `
              <button type="button" data-action="fb-add-section" data-period-id="${escapeHtml(periodId)}" class="cv-btn cv-btn-primary cv-btn-sm">
                ${cvIcon('plus', 15)}
                <span>Tambah Sub-Folder</span>
              </button>
            ` : ''}
          </div>
        </div>

        <div class="space-y-4">
          ${allSections.map((sec, sIdx) => {
            const fields = getSortedFields(sec, true);
            const isSecActive = sec.active !== false;
            const cvCount = fields.filter((f) => Boolean(f.showInCv || CORE_SYSTEM_KEYS.includes(f.systemKey))).length;
            const toggleableFields = fields.filter((f) => !CORE_SYSTEM_KEYS.includes(f.systemKey));
            const allToggleableInCv = toggleableFields.length > 0
              ? toggleableFields.every((f) => Boolean(f.showInCv))
              : Boolean(sec.defaultShowInCv);
            const secInCvOn = fields.length > 0 ? (toggleableFields.length > 0 ? allToggleableInCv : true) : Boolean(sec.defaultShowInCv);
            return `
              <div class="rounded-xl border ${isSecActive ? 'border-line bg-canvas/70' : 'border-line/50 bg-canvas/30 opacity-70'} p-4 space-y-3">
                <div class="flex flex-wrap items-start justify-between gap-2">
                  <div class="min-w-0">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="cv-badge cv-badge-neutral tnum">#${sIdx + 1}</span>
                      <h3 class="text-sm font-extrabold" style="color:var(--cv-ink);">${escapeHtml(sec.title)}</h3>
                      <span class="text-xs font-semibold tnum" style="color:var(--cv-ink-2);">${fields.length} field</span>
                      ${fields.length > 0 ? cvBadge(`CV: ${cvCount}/${fields.length}`, cvCount > 0 ? 'info' : 'neutral') : (sec.defaultShowInCv ? cvBadge('Default CV', 'info') : '')}
                      ${!isSecActive ? cvBadge('Arsip', 'neutral') : ''}
                    </div>
                    ${sec.description ? `<p class="text-xs mt-1" style="color:var(--cv-ink-2);">${escapeHtml(sec.description)}</p>` : ''}
                  </div>
                  ${editable ? `
                    <div class="flex items-center gap-1.5 shrink-0 flex-wrap">
                      <button type="button" data-action="fb-toggle-section-cv" data-sec-id="${escapeHtml(sec.id)}"
                        aria-pressed="${secInCvOn ? 'true' : 'false'}"
                        title="${secInCvOn ? 'Keluarkan field sub-folder ini dari CV' : 'Masukkan semua field sub-folder ini ke CV'}"
                        class="cv-btn ${secInCvOn ? 'cv-btn-primary' : 'cv-btn-secondary'} cv-btn-xs">
                        ${cvIcon(secInCvOn ? 'check' : 'fileText', 12)}
                        <span>${secInCvOn ? 'Masuk CV' : 'Masukkan CV'}</span>
                      </button>
                      ${sIdx > 0 ? `<button type="button" data-action="fb-move-section" data-sec-id="${escapeHtml(sec.id)}" data-dir="-1" class="cv-btn-icon" aria-label="Naikkan sub-folder" title="Naik">${cvIcon('arrowUp', 14)}</button>` : ''}
                      ${sIdx < allSections.length - 1 ? `<button type="button" data-action="fb-move-section" data-sec-id="${escapeHtml(sec.id)}" data-dir="1" class="cv-btn-icon" aria-label="Turunkan sub-folder" title="Turun">${cvIcon('arrowDown', 14)}</button>` : ''}
                      <button type="button" data-action="fb-edit-section" data-sec-id="${escapeHtml(sec.id)}" class="cv-btn cv-btn-secondary cv-btn-xs">Edit</button>
                      <button type="button" data-action="fb-toggle-section" data-sec-id="${escapeHtml(sec.id)}" class="cv-btn cv-btn-secondary cv-btn-xs">${isSecActive ? 'Arsipkan' : 'Aktifkan'}</button>
                      <button type="button" data-action="fb-add-field" data-sec-id="${escapeHtml(sec.id)}" class="cv-btn cv-btn-primary cv-btn-xs">+ Field</button>
                    </div>
                  ` : ''}
                </div>

                <div class="divide-y divide-line/60 border-t border-line/60">
                  ${fields.length === 0 ? `<div class="py-3 text-xs" style="color:var(--cv-ink-2);">Belum ada field di sub-folder ini.</div>` : fields.map((f, fIdx) => {
                    const isFActive = f.active !== false;
                    const isSys = Boolean(f.systemKey);
                    const isCoreCv = CORE_SYSTEM_KEYS.includes(f.systemKey);
                    const inCv = Boolean(f.showInCv || isCoreCv);
                    const typeMeta = FIELD_TYPES.find((t) => t.value === f.type);
                    return `
                      <div class="py-3 flex flex-wrap items-center justify-between gap-2 ${isFActive ? '' : 'opacity-60'}">
                        <div class="min-w-0">
                          <div class="flex items-center gap-1.5 flex-wrap">
                            <span class="text-xs sm:text-sm font-bold" style="color:var(--cv-ink);">${escapeHtml(f.label)}</span>
                            ${cvBadge(typeMeta ? typeMeta.label : f.type, 'neutral')}
                            ${f.required ? cvBadge('Wajib', 'danger') : cvBadge('Opsional', 'neutral')}
                            ${isSys ? cvBadge('Field sistem', 'gold', 'lock') : ''}
                            ${isCoreCv ? cvBadge('CV Inti', 'info', 'lock') : (inCv ? cvBadge('Masuk CV', 'info') : '')}
                            ${!isFActive ? cvBadge('Arsip', 'neutral') : ''}
                          </div>
                          ${f.helpText ? `<div class="text-xs mt-1" style="color:var(--cv-ink-2);">${escapeHtml(f.helpText)}</div>` : ''}
                        </div>
                        ${editable ? `
                          <div class="flex items-center gap-1 shrink-0 flex-wrap">
                            ${!isCoreCv ? `
                              <button type="button" data-action="fb-toggle-field-cv" data-sec-id="${escapeHtml(sec.id)}" data-field-id="${escapeHtml(f.id)}"
                                aria-pressed="${inCv ? 'true' : 'false'}"
                                title="${inCv ? 'Klik untuk menyembunyikan dari CV' : 'Klik untuk menampilkan di CV'}"
                                class="cv-btn ${inCv ? 'cv-btn-primary' : 'cv-btn-secondary'} cv-btn-xs">
                                <span>${inCv ? 'CV: Ya' : 'CV: Tidak'}</span>
                              </button>
                            ` : ''}
                            ${fIdx > 0 ? `<button type="button" data-action="fb-move-field" data-sec-id="${escapeHtml(sec.id)}" data-field-id="${escapeHtml(f.id)}" data-dir="-1" class="cv-btn-icon" aria-label="Naikkan field" title="Naik">${cvIcon('arrowUp', 14)}</button>` : ''}
                            ${fIdx < fields.length - 1 ? `<button type="button" data-action="fb-move-field" data-sec-id="${escapeHtml(sec.id)}" data-field-id="${escapeHtml(f.id)}" data-dir="1" class="cv-btn-icon" aria-label="Turunkan field" title="Turun">${cvIcon('arrowDown', 14)}</button>` : ''}
                            <button type="button" data-action="fb-edit-field" data-sec-id="${escapeHtml(sec.id)}" data-field-id="${escapeHtml(f.id)}" class="cv-btn cv-btn-secondary cv-btn-xs">Edit</button>
                            ${!isSys ? `<button type="button" data-action="fb-toggle-field" data-sec-id="${escapeHtml(sec.id)}" data-field-id="${escapeHtml(f.id)}" class="cv-btn cv-btn-danger-outline cv-btn-xs">${isFActive ? (hasApplicants ? 'Arsipkan' : 'Hapus') : 'Aktifkan'}</button>` : ''}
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
      </section>

      <!-- 4. Template Pesan WA & Email -->
      <section class="cv-card p-5 space-y-5">
        <div>
          <h2 class="text-base font-extrabold text-white">Template pesan WA &amp; Email</h2>
          <p class="text-xs text-slate-400 mt-0.5">Dipakai tombol WA dan Email di dashboard pendaftar.</p>
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <div class="lg:col-span-7 space-y-4">
            <div>
              <label for="fb-tpl-wa" class="cv-label">Isi pesan WhatsApp</label>
              <textarea id="fb-tpl-wa" rows="4" ${editable ? '' : 'disabled'}
                class="cv-textarea${editable ? '' : ' cv-input-readonly'}">${escapeHtml(waTpl)}</textarea>
            </div>

            <div class="space-y-1.5">
              <div class="text-xs font-bold text-slate-400">Sisipkan variabel ke kolom yang sedang aktif:</div>
              <div class="flex flex-wrap gap-1.5">
                ${varChips.map((chip) => `
                  <button type="button" data-action="fb-insert-var" data-var="${escapeHtml(chip)}" ${editable ? '' : 'disabled'} class="cv-var-chip">
                    ${escapeHtml(chip)}
                  </button>
                `).join('')}
              </div>
            </div>

            <div class="space-y-3.5 pt-3 border-t border-line/60">
              <div>
                <label for="fb-tpl-email-subj" class="cv-label">Subjek Email</label>
                <input id="fb-tpl-email-subj" type="text" value="${escapeHtml(emailSubj)}" ${editable ? '' : 'disabled'}
                  class="cv-input${editable ? '' : ' cv-input-readonly'}" />
              </div>
              <div>
                <label for="fb-tpl-email-body" class="cv-label">Isi Email</label>
                <textarea id="fb-tpl-email-body" rows="4" ${editable ? '' : 'disabled'}
                  class="cv-textarea${editable ? '' : ' cv-input-readonly'}">${escapeHtml(emailBody)}</textarea>
              </div>
            </div>

            ${editable ? `
              <div class="flex flex-wrap items-center justify-end gap-3">
                <span id="fb-tpl-dirty-badge" class="${fbTplDirty ? '' : 'd-none'} cv-badge cv-badge-warning">Belum disimpan</span>
                <button type="button" data-action="fb-save-templates" data-period-id="${escapeHtml(periodId)}" class="cv-btn cv-btn-primary">
                  <span>Simpan Template</span>
                </button>
              </div>
            ` : ''}
          </div>

          <div class="lg:col-span-5 space-y-3.5">
            <div class="space-y-1.5">
              <div class="text-xs font-bold uppercase tracking-wider text-slate-400">Pratinjau WhatsApp</div>
              <div id="fb-tpl-preview" class="rounded-xl bg-canvas border border-line p-4 text-xs sm:text-sm text-slate-200 leading-relaxed whitespace-pre-wrap">${escapeHtml(previewText)}</div>
            </div>
            <div class="space-y-1.5">
              <div class="text-xs font-bold uppercase tracking-wider text-slate-400">Pratinjau Email</div>
              <div class="rounded-xl bg-canvas border border-line p-4 space-y-2 text-xs sm:text-sm">
                <div class="pb-2 border-b border-line/70">
                  <span class="text-xs font-bold text-slate-400">Subjek: </span>
                  <span id="fb-tpl-email-subj-preview" class="font-bold text-white">${escapeHtml(previewEmailSubj)}</span>
                </div>
                <div id="fb-tpl-email-body-preview" class="text-slate-200 leading-relaxed whitespace-pre-wrap">${escapeHtml(previewEmailBody)}</div>
              </div>
            </div>
          </div>
        </div>
      </section>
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
    sections: resolveEffectiveSections(state.recruitmentSections)
  };
}

function buildMissingSystemSeedPatch(periodId) {
  const raw = state.recruitmentSections && typeof state.recruitmentSections === 'object' ? state.recruitmentSections : {};
  const effective = resolveEffectiveSections(raw);
  const seedPatch = {};
  if (Object.keys(raw).length === 0) {
    Object.entries(effective).forEach(([secId, secVal]) => {
      seedPatch[`recruitment/periods/${periodId}/sections/${secId}`] = secVal;
    });
    return { seedPatch, effective };
  }
  ['data_diri', 'cv_foto'].forEach((defSecId) => {
    if (!raw[defSecId] && effective[defSecId]) {
      seedPatch[`recruitment/periods/${periodId}/sections/${defSecId}`] = effective[defSecId];
    } else if (raw[defSecId] && effective[defSecId]) {
      Object.entries(effective[defSecId].fields || {}).forEach(([fid, fObj]) => {
        if (!raw[defSecId].fields?.[fid]) {
          seedPatch[`recruitment/periods/${periodId}/sections/${defSecId}/fields/${fid}`] = fObj;
        }
      });
    }
  });
  return { seedPatch, effective };
}

async function commitFormMutation(periodId, patch, logDetail, applyLocalFn = null) {
  const curVer = Number(state.recruitmentConfig?.formVersion) || 1;
  const now = serverNow();
  const { seedPatch, effective } = buildMissingSystemSeedPatch(periodId);
  const fullPatch = {
    ...seedPatch,
    ...patch,
    [`recruitment/periods/${periodId}/config/formVersion`]: curVer + 1,
    [`recruitment/periods/${periodId}/config/updatedAt`]: now,
    [`recruitment/periods/${periodId}/config/updatedBy`]: getActorLabel()
  };
  await update(ref(db), fullPatch);
  if (!state.recruitmentConfig) state.recruitmentConfig = {};
  state.recruitmentConfig.formVersion = curVer + 1;
  state.recruitmentConfig.updatedAt = now;
  const nextSections = clonePlain(effective);
  if (typeof applyLocalFn === 'function') {
    applyLocalFn(nextSections);
  }
  state.recruitmentSections = nextSections;
  logAccountActivity({
    action: 'recruitment_form_update',
    category: 'recruitment',
    target: periodId,
    detail: `${logDetail} (v${curVer + 1})`
  });
  notifyFormBuilderRerender();
}

function openSectionModal(secId = null) {
  const { periodId, sections } = getPeriodContext();
  const existing = secId ? sections[secId] : null;
  const existingFields = existing ? getSortedFields(existing, true) : [];
  const defaultCvChecked = existing
    ? (existing.defaultShowInCv !== undefined
        ? Boolean(existing.defaultShowInCv)
        : existingFields.some((f) => Boolean(f.showInCv)))
    : false;
  const root = document.getElementById('fb-editor-modal-root');
  if (!root) return;
  root.innerHTML = `
    <div class="fixed inset-0 z-50 modal-backdrop flex items-end sm:items-center justify-center p-0 sm:p-4" data-fb-backdrop="1" role="dialog" aria-modal="true" aria-labelledby="fb-sec-modal-title">
      <div class="cv-modal-card cv-rise max-w-md w-full overflow-hidden">
        <div class="cv-modal-head flex items-center justify-between gap-3">
          <div>
            <h3 id="fb-sec-modal-title" class="cv-modal-title">${existing ? 'Edit Sub-Folder' : 'Tambah Sub-Folder Baru'}</h3>
            <p class="text-xs mt-0.5" style="color:var(--cv-ink-2);">Kelompok pertanyaan untuk form pendaftar</p>
          </div>
          <button type="button" data-action="fb-close-modal" aria-label="Tutup dialog" class="cv-btn-icon">${cvIcon('x', 18)}</button>
        </div>
        <div class="cv-modal-body space-y-4">
          <div>
            <label for="fb-sec-title" class="cv-label">Judul Sub-Folder</label>
            <input id="fb-sec-title" type="text" maxlength="80" value="${escapeHtml(existing?.title || '')}" placeholder="Contoh: Portofolio" class="cv-input" />
          </div>
          <div>
            <label for="fb-sec-desc" class="cv-label">Deskripsi (opsional)</label>
            <textarea id="fb-sec-desc" rows="3" maxlength="240" placeholder="Penjelasan singkat untuk pendaftar" class="cv-textarea">${escapeHtml(existing?.description || '')}</textarea>
          </div>
          <label class="cv-opt-row justify-between cursor-pointer">
            <div>
              <div class="text-xs font-bold" style="color:var(--cv-ink);">Masukkan ke CV Otomatis</div>
              <div class="text-xs leading-relaxed" style="color:var(--cv-ink-2);">Field baru di sub-folder ini otomatis tampil di CV pendaftar</div>
            </div>
            <input id="fb-sec-cv" type="checkbox" ${defaultCvChecked ? 'checked' : ''} class="w-4 h-4 accent-[#012750]" />
          </label>
        </div>
        <div class="cv-modal-foot flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5">
          <button type="button" data-action="fb-close-modal" class="cv-btn cv-btn-secondary">Batal</button>
          <button type="button" data-action="fb-submit-section" data-period-id="${escapeHtml(periodId)}" data-sec-id="${escapeHtml(secId || '')}" class="cv-btn cv-btn-primary">Simpan</button>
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
  const isCoreCv = CORE_SYSTEM_KEYS.includes(existing?.systemKey);
  const curType = existing?.type || 'short_text';
  const showLenWrap = curType === 'short_text' || curType === 'long_text';
  const showOptsWrap = curType === 'select' || curType === 'multi_select';
  const checkedCv = existing ? Boolean(existing.showInCv || isCoreCv) : Boolean(sec.defaultShowInCv);
  const root = document.getElementById('fb-editor-modal-root');
  if (!root) return;

  root.innerHTML = `
    <div class="fixed inset-0 z-50 modal-backdrop flex items-end sm:items-center justify-center p-0 sm:p-4" data-fb-backdrop="1" role="dialog" aria-modal="true" aria-labelledby="fb-field-modal-title">
      <div class="cv-modal-card cv-rise max-w-lg w-full overflow-hidden">
        <div class="cv-modal-head flex items-center justify-between gap-3">
          <div>
            <h3 id="fb-field-modal-title" class="cv-modal-title">${existing ? 'Edit Field' : 'Tambah Field Baru'}</h3>
            <p class="text-xs mt-0.5" style="color:var(--cv-ink-2);">Sub-folder: ${escapeHtml(sec.title || '-')}</p>
          </div>
          <button type="button" data-action="fb-close-modal" aria-label="Tutup dialog" class="cv-btn-icon">${cvIcon('x', 18)}</button>
        </div>
        <div class="cv-modal-body space-y-4">
          <div>
            <label for="fb-f-label" class="cv-label">Label Pertanyaan</label>
            <input id="fb-f-label" type="text" maxlength="160" value="${escapeHtml(existing?.label || '')}" placeholder="Contoh: Link Portofolio" class="cv-input" />
          </div>
          <div>
            <label for="fb-f-help" class="cv-label">Teks Bantuan (opsional)</label>
            <input id="fb-f-help" type="text" maxlength="200" value="${escapeHtml(existing?.helpText || '')}" placeholder="Petunjuk pengisian untuk pendaftar" class="cv-input" />
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label for="fb-f-type" class="cv-label">Tipe Input</label>
              <select id="fb-f-type" ${isSys ? 'disabled' : ''} class="cv-select${isSys ? ' cv-input-readonly' : ''}">
                ${FIELD_TYPES.map((t) => `<option value="${t.value}" ${curType === t.value ? 'selected' : ''}>${t.label}</option>`).join('')}
              </select>
            </div>
            <div class="flex items-end gap-4 pb-2">
              <label class="flex items-center gap-2 text-xs font-semibold cursor-pointer min-h-[36px]" style="color:var(--cv-ink);">
                <input id="fb-f-req" type="checkbox" ${existing?.required ? 'checked' : ''} ${isSys ? 'disabled' : ''} class="w-4 h-4 accent-[#012750]" />
                <span>Wajib diisi</span>
              </label>
              <label class="flex items-center gap-2 text-xs font-semibold cursor-pointer min-h-[36px]" style="color:var(--cv-ink);">
                <input id="fb-f-cv" type="checkbox" ${checkedCv ? 'checked' : ''} ${isCoreCv ? 'disabled' : ''} class="w-4 h-4 accent-[#012750]" />
                <span>Tampil di CV</span>
              </label>
            </div>
          </div>
          <div id="fb-f-len-wrap" class="grid grid-cols-2 gap-3.5 ${showLenWrap ? '' : 'd-none'}">
            <div>
              <label for="fb-f-min" class="cv-label">Min Karakter</label>
              <input id="fb-f-min" type="number" min="0" value="${existing?.minChars || ''}" class="cv-input" />
            </div>
            <div>
              <label for="fb-f-max" class="cv-label">Max Karakter</label>
              <input id="fb-f-max" type="number" min="0" value="${existing?.maxChars || ''}" class="cv-input" />
            </div>
          </div>
          <div id="fb-f-opts-wrap" class="${showOptsWrap ? '' : 'd-none'}">
            <label for="fb-f-opts" class="cv-label">Pilihan (1 baris = 1 opsi)</label>
            <textarea id="fb-f-opts" rows="3" ${isSys && existing?.systemKey === 'major' ? 'disabled' : ''}
              placeholder="Opsi 1&#10;Opsi 2" class="cv-textarea${isSys && existing?.systemKey === 'major' ? ' cv-input-readonly' : ''}">${escapeHtml((existing?.options || []).join('\n'))}</textarea>
          </div>
        </div>
        <div class="cv-modal-foot flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5">
          <button type="button" data-action="fb-close-modal" class="cv-btn cv-btn-secondary">Batal</button>
          <button type="button" data-action="fb-submit-field" data-period-id="${escapeHtml(periodId)}" data-sec-id="${escapeHtml(secId)}" data-field-id="${escapeHtml(fieldId || '')}" class="cv-btn cv-btn-primary">Simpan</button>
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

    if (action === 'fb-toggle-open-switch') {
      const chk = document.getElementById('fb-cfg-isopen');
      if (!chk) return;
      const next = !chk.checked;
      chk.checked = next;
      actionEl.setAttribute('aria-checked', next ? 'true' : 'false');
      const txtEl = document.getElementById('fb-cfg-open-text');
      if (txtEl) txtEl.textContent = next ? 'Pendaftaran dibuka' : 'Pendaftaran ditutup';
      const badgeWrap = document.getElementById('fb-cfg-status-badge');
      if (badgeWrap) {
        badgeWrap.innerHTML = cvBadge(next ? 'Pendaftaran dibuka' : 'Pendaftaran ditutup', next ? 'success' : 'neutral');
      }
      if (!next) {
        document.getElementById('fb-cfg-closeat-err')?.classList.add('d-none');
        document.getElementById('fb-cfg-closeat')?.classList.remove('cv-input-err');
      }
      fbConfigDirty = true;
      syncFbDirtyBadges();
      return;
    }

    if (action === 'fb-copy-link') {
      const linkVal = (document.getElementById('fb-cfg-link')?.value || '').trim();
      if (!linkVal) return;
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(linkVal);
      }
      showToast('Link pendaftaran disalin.', 'success');
      return;
    }

    if (action === 'fb-insert-var') {
      const token = actionEl.dataset.var || '';
      if (!token) return;
      const targetEl = document.getElementById(lastTemplateFocusId) || document.getElementById('fb-tpl-wa');
      if (!targetEl) return;
      const start = Number.isFinite(targetEl.selectionStart) ? targetEl.selectionStart : targetEl.value.length;
      const end = Number.isFinite(targetEl.selectionEnd) ? targetEl.selectionEnd : targetEl.value.length;
      const val = targetEl.value || '';
      targetEl.value = `${val.slice(0, start)}${token}${val.slice(end)}`;
      targetEl.focus();
      if (typeof targetEl.setSelectionRange === 'function') {
        targetEl.setSelectionRange(start + token.length, start + token.length);
      }
      fbTplDirty = true;
      syncFbDirtyBadges();
      refreshFormTemplatePreview();
      return;
    }

    if (action === 'fb-save-config') {
      const isOpen = Boolean(document.getElementById('fb-cfg-isopen')?.checked);
      const closeInput = document.getElementById('fb-cfg-closeat');
      const closeErr = document.getElementById('fb-cfg-closeat-err');
      const rawClose = closeInput?.value || '';
      const closeAt = rawClose ? new Date(rawClose).getTime() : null;
      const registrationLink = (document.getElementById('fb-cfg-link')?.value || '').trim().slice(0, 300);
      const finalPassMessage = (document.getElementById('fb-cfg-final-pass-msg')?.value || '').trim().slice(0, 500);

      if (isOpen && closeAt && closeAt <= serverNow()) {
        closeInput?.classList.add('cv-input-err');
        closeErr?.classList.remove('d-none');
        showToast('Perbaiki tanggal deadline sebelum membuka pendaftaran.', 'warning');
        closeInput?.focus();
        return;
      }

      const executeSave = async () => {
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
        fbConfigDirty = false;
        syncFbDirtyBadges();
        showToast('Pengaturan pendaftaran disimpan.', 'success');
      };

      const wasOpen = ctx.config?.isOpen === true;
      if (wasOpen && !isOpen) {
        openConfirm({
          title: 'Tutup pendaftaran sekarang?',
          message: 'Menutup pendaftaran akan menyembunyikan tombol Daftar dan mengunci pengisian draft pendaftar.',
          impacts: [
            'Tombol Daftar hilang dari halaman Login.',
            'Form yang sudah 100% otomatis terkirim ke seleksi.',
            'Draft di bawah 100% tidak ikut seleksi dan masuk mode baca.'
          ],
          okText: 'Tutup Pendaftaran',
          danger: true,
          onConfirm: executeSave
        });
      } else {
        await executeSave();
      }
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
      fbTplDirty = false;
      syncFbDirtyBadges();
      refreshFormTemplatePreview();
      showToast('Template WA & Email disimpan.', 'success');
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
      const defaultShowInCv = Boolean(document.getElementById('fb-sec-cv')?.checked);
      if (!title) {
        showToast('Judul sub-folder wajib diisi.', 'warning');
        return;
      }
      const existingId = actionEl.dataset.secId || '';
      const secId = existingId || slugId('sec', title);
      const order = existingId
        ? (Number(ctx.sections[existingId]?.order) || 1)
        : (getSortedSections(ctx.sections, true).length + 1);
      const nextActive = existingId ? (ctx.sections[existingId]?.active !== false) : true;
      const patch = {
        [`recruitment/periods/${ctx.periodId}/sections/${secId}/title`]: title,
        [`recruitment/periods/${ctx.periodId}/sections/${secId}/description`]: description,
        [`recruitment/periods/${ctx.periodId}/sections/${secId}/order`]: order,
        [`recruitment/periods/${ctx.periodId}/sections/${secId}/active`]: nextActive,
        [`recruitment/periods/${ctx.periodId}/sections/${secId}/defaultShowInCv`]: defaultShowInCv
      };
      const modalRoot = document.getElementById('fb-editor-modal-root');
      if (modalRoot) modalRoot.innerHTML = '';
      await commitFormMutation(
        ctx.periodId,
        patch,
        `${existingId ? 'Ubah' : 'Tambah'} sub-folder "${title}"`,
        (nextSections) => {
          const prev = nextSections[secId] && typeof nextSections[secId] === 'object' ? nextSections[secId] : {};
          nextSections[secId] = {
            ...prev,
            title,
            description,
            order,
            active: nextActive,
            defaultShowInCv
          };
        }
      );
      showToast('Sub-folder disimpan.', 'success');
      return;
    }

    if (action === 'fb-toggle-section-cv') {
      const secId = actionEl.dataset.secId;
      const sec = ctx.sections[secId];
      if (!sec) return;
      const fields = getSortedFields(sec, true);
      const toggleable = fields.filter((f) => !CORE_SYSTEM_KEYS.includes(f.systemKey));
      const allOn = toggleable.length > 0
        ? toggleable.every((f) => Boolean(f.showInCv))
        : Boolean(sec.defaultShowInCv);
      const nextShowInCv = !allOn;
      const patch = {
        [`recruitment/periods/${ctx.periodId}/sections/${secId}/defaultShowInCv`]: nextShowInCv
      };
      toggleable.forEach((f) => {
        patch[`recruitment/periods/${ctx.periodId}/sections/${secId}/fields/${f.id}/showInCv`] = nextShowInCv;
      });
      await commitFormMutation(
        ctx.periodId,
        patch,
        `${nextShowInCv ? 'Masukkan' : 'Keluarkan'} sub-folder "${sec.title}" ke CV`,
        (nextSections) => {
          if (!nextSections[secId]) return;
          nextSections[secId].defaultShowInCv = nextShowInCv;
          toggleable.forEach((f) => {
            if (nextSections[secId].fields?.[f.id]) {
              nextSections[secId].fields[f.id].showInCv = nextShowInCv;
            }
          });
        }
      );
      showToast(`Sub-folder "${sec.title}" ${nextShowInCv ? 'dimasukkan ke CV' : 'dikeluarkan dari CV'}.`, 'success');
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
      await commitFormMutation(ctx.periodId, patch, 'Ubah urutan sub-folder', (nextSections) => {
        list.forEach((s, i) => {
          if (nextSections[s.id]) nextSections[s.id].order = i + 1;
        });
      });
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
          `${nextActive ? 'Aktifkan' : 'Arsipkan'} sub-folder "${sec.title}"`,
          (nextSections) => {
            if (nextSections[secId]) nextSections[secId].active = nextActive;
          }
        );
        showToast(`Sub-folder ${nextActive ? 'diaktifkan' : 'diarsipkan'}.`, 'success');
      };
      if (!nextActive && ctx.hasApplicants) {
        openConfirm({
          title: `Arsipkan "${sec.title}"?`,
          message: `Sudah ada pendaftar pada periode ini. Mengarsipkan sub-folder menyembunyikannya dari form tanpa menghapus jawaban yang sudah masuk.`,
          okText: 'Arsipkan',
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
    if (action === 'fb-toggle-field-cv') {
      const secId = actionEl.dataset.secId;
      const fieldId = actionEl.dataset.fieldId;
      const f = ctx.sections[secId]?.fields?.[fieldId];
      if (!f) return;
      if (CORE_SYSTEM_KEYS.includes(f.systemKey)) {
        showToast('Field inti ini selalu tampil di bagian header CV.', 'info');
        return;
      }
      const nextShowInCv = !Boolean(f.showInCv);
      await commitFormMutation(
        ctx.periodId,
        { [`recruitment/periods/${ctx.periodId}/sections/${secId}/fields/${fieldId}/showInCv`]: nextShowInCv },
        `${nextShowInCv ? 'Tampilkan' : 'Sembunyikan'} field "${f.label}" di CV`,
        (nextSections) => {
          if (nextSections[secId]?.fields?.[fieldId]) {
            nextSections[secId].fields[fieldId].showInCv = nextShowInCv;
          }
        }
      );
      showToast(`"${f.label}" ${nextShowInCv ? 'ditampilkan di CV' : 'disembunyikan dari CV'}.`, 'success');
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
      const isCoreCv = CORE_SYSTEM_KEYS.includes(existing?.systemKey);
      const type = isSys ? existing.type : (document.getElementById('fb-f-type')?.value || 'short_text');
      const required = isSys ? Boolean(existing.required) : Boolean(document.getElementById('fb-f-req')?.checked);
      const showInCv = isCoreCv ? true : Boolean(document.getElementById('fb-f-cv')?.checked);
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
        const modalRoot = document.getElementById('fb-editor-modal-root');
        if (modalRoot) modalRoot.innerHTML = '';
        await commitFormMutation(
          ctx.periodId,
          { [`recruitment/periods/${ctx.periodId}/sections/${secId}/fields/${fieldId}`]: payload },
          `${existingId ? 'Ubah' : 'Tambah'} field "${label}"`,
          (nextSections) => {
            if (!nextSections[secId]) return;
            if (!nextSections[secId].fields) nextSections[secId].fields = {};
            nextSections[secId].fields[fieldId] = payload;
          }
        );
        showToast('Field disimpan.', 'success');
      };

      if (existingId && ctx.hasApplicants) {
        openConfirm({
          title: 'Simpan Perubahan Field?',
          message: 'Sudah ada pendaftar yang mengisi form ini. Perubahan syarat field dapat memengaruhi status kelengkapan pendaftar.',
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
      await commitFormMutation(ctx.periodId, patch, `Ubah urutan field di "${sec.title}"`, (nextSections) => {
        list.forEach((f, i) => {
          if (nextSections[secId]?.fields?.[f.id]) {
            nextSections[secId].fields[f.id].order = i + 1;
          }
        });
      });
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
        title: shouldHardDelete ? `Hapus field "${f.label}"?` : (nextActive ? `Aktifkan field "${f.label}"?` : `Arsipkan field "${f.label}"?`),
        message: shouldHardDelete
          ? `Field "${f.label}" akan dihapus dari sub-folder ini.`
          : (nextActive
            ? `Field "${f.label}" akan ditampilkan kembali pada form pendaftar.`
            : `Sudah ada pendaftar. Field "${f.label}" diarsipkan tanpa menghapus jawaban lama.`),
        okText: shouldHardDelete ? 'Hapus' : (nextActive ? 'Aktifkan' : 'Arsipkan'),
        danger: !nextActive,
        onConfirm: async () => {
          const path = `recruitment/periods/${ctx.periodId}/sections/${secId}/fields/${fieldId}${shouldHardDelete ? '' : '/active'}`;
          await commitFormMutation(
            ctx.periodId,
            { [path]: shouldHardDelete ? null : nextActive },
            `${shouldHardDelete ? 'Hapus' : (nextActive ? 'Aktifkan' : 'Arsipkan')} field "${f.label}"`,
            (nextSections) => {
              if (!nextSections[secId]?.fields?.[fieldId]) return;
              if (shouldHardDelete) delete nextSections[secId].fields[fieldId];
              else nextSections[secId].fields[fieldId].active = nextActive;
            }
          );
          showToast('Perubahan field disimpan.', 'success');
        }
      });
      return;
    }

    if (action === 'fb-quick-add-rubric') {
      const stage = actionEl.dataset.stage;
      const inp = document.getElementById(`fb-quick-rubric-${stage}`);
      const label = (inp?.value || '').trim().slice(0, 80);
      if (!stage) return;
      if (!label) {
        showToast('Tulis nama aspek rubrik terlebih dahulu.', 'warning');
        inp?.focus();
        return;
      }
      const rawStage = ctx.config?.rubrics?.[stage] || getDefaultRubrics()[stage] || {};
      const aspectId = slugId('asp', label);
      const order = Object.keys(rawStage).length + 1;
      const baseRubrics = ctx.config?.rubrics?.[stage] ? {} : { [`recruitment/periods/${ctx.periodId}/config/rubrics/${stage}`]: rawStage };
      if (Object.keys(baseRubrics).length > 0) await update(ref(db), baseRubrics);
      await update(ref(db), {
        [`recruitment/periods/${ctx.periodId}/config/rubrics/${stage}/${aspectId}`]: {
          label,
          order,
          active: true
        },
        [`recruitment/periods/${ctx.periodId}/config/updatedAt`]: serverNow(),
        [`recruitment/periods/${ctx.periodId}/config/updatedBy`]: getActorLabel()
      });
      showToast(`Aspek "${label}" ditambahkan.`, 'success');
      return;
    }

    if (action === 'fb-add-rubric' || action === 'fb-edit-rubric') {
      const stage = actionEl.dataset.stage;
      const aspectId = actionEl.dataset.aspectId || '';
      const existing = aspectId ? (ctx.config?.rubrics?.[stage]?.[aspectId] || getDefaultRubrics()[stage]?.[aspectId]) : null;
      const root = document.getElementById('fb-editor-modal-root');
      if (!root) return;
      root.innerHTML = `
        <div class="fixed inset-0 z-50 modal-backdrop flex items-end sm:items-center justify-center p-0 sm:p-4" data-fb-backdrop="1" role="dialog" aria-modal="true" aria-labelledby="fb-rubric-modal-title">
          <div class="cv-modal-card cv-rise max-w-sm w-full overflow-hidden">
            <div class="cv-modal-head flex items-center justify-between gap-3">
              <div>
                <h3 id="fb-rubric-modal-title" class="cv-modal-title">${existing ? 'Edit Aspek Rubrik' : 'Tambah Aspek Rubrik'}</h3>
                <p class="text-xs text-slate-400 mt-0.5">Skala penilaian 1&ndash;5 per tahap</p>
              </div>
              <button type="button" data-action="fb-close-modal" aria-label="Tutup dialog" class="cv-btn-icon">${cvIcon('x', 18)}</button>
            </div>
            <div class="cv-modal-body space-y-4">
              <div>
                <label for="fb-rubric-label" class="cv-label">Nama Aspek Penilaian</label>
                <input id="fb-rubric-label" type="text" maxlength="80" value="${escapeHtml(existing?.label || '')}" placeholder="Contoh: Public Speaking" class="cv-input" />
              </div>
            </div>
            <div class="cv-modal-foot flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5">
              <button type="button" data-action="fb-close-modal" class="cv-btn cv-btn-secondary">Batal</button>
              <button type="button" data-action="fb-submit-rubric" data-stage="${escapeHtml(stage)}" data-aspect-id="${escapeHtml(aspectId)}" class="cv-btn cv-btn-primary">Simpan</button>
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
        message: `Tahap "${target.label}" akan dihapus dari alur seleksi & jadwal periode ini.`,
        impacts: ['Alur kelulusan otomatis menyambungkan tahap sebelum dan sesudahnya.'],
        okText: 'Hapus Tahap',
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
    <div class="fixed inset-0 z-50 modal-backdrop flex items-end sm:items-center justify-center p-0 sm:p-4" data-fb-backdrop="1" role="dialog" aria-modal="true" aria-labelledby="fb-stage-modal-title">
      <div class="cv-modal-card cv-rise max-w-md w-full overflow-hidden">
        <div class="cv-modal-head flex items-center justify-between gap-3">
          <div>
            <h3 id="fb-stage-modal-title" class="cv-modal-title">${existing ? 'Edit Tahap Seleksi' : 'Tambah Tahap Seleksi'}</h3>
            <p class="text-xs text-slate-400 mt-0.5">Atur nama tahap, jadwal, absensi, dan jumlah penilai</p>
          </div>
          <button type="button" data-action="fb-close-modal" aria-label="Tutup dialog" class="cv-btn-icon">${cvIcon('x', 18)}</button>
        </div>
        <div class="cv-modal-body space-y-4">
          <div>
            <label for="fb-st-label" class="cv-label">Nama Tahap</label>
            <input id="fb-st-label" type="text" maxlength="60" value="${escapeHtml(existing?.label || '')}" placeholder="Contoh: Tutor 4 / FGD / Wawancara" class="cv-input" />
          </div>
          <div>
            <label for="fb-st-evals" class="cv-label">Target Jumlah Penilai / Tutor / Pewawancara</label>
            <input id="fb-st-evals" type="number" min="1" max="20" value="${Number(existing?.evaluatorCount) || 2}" class="cv-input" />
          </div>
          ${!isCv ? `
            <div class="space-y-2.5 pt-1">
              <label class="cv-opt-row justify-between">
                <div>
                  <div class="text-xs font-bold text-white">Butuh Jadwal / Ruangan</div>
                  <div class="text-xs leading-relaxed text-slate-400">Muncul di tab Jadwal agar bisa atur slot &amp; ruangan</div>
                </div>
                <input id="fb-st-schedule" type="checkbox" ${existing ? (existing.hasSchedule ? 'checked' : '') : 'checked'} class="w-4 h-4 accent-[#012750]" />
              </label>
              <label class="cv-opt-row justify-between">
                <div>
                  <div class="text-xs font-bold text-white">Catat Kehadiran (Hadir/Izin/Alpa)</div>
                  <div class="text-xs leading-relaxed text-slate-400">Tampilkan kolom kehadiran pada tab Seleksi</div>
                </div>
                <input id="fb-st-attendance" type="checkbox" ${existing?.hasAttendance ? 'checked' : ''} class="w-4 h-4 accent-[#012750]" />
              </label>
            </div>
          ` : ''}
        </div>
        <div class="cv-modal-foot flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2.5">
          <button type="button" data-action="fb-close-modal" class="cv-btn cv-btn-secondary">Batal</button>
          <button type="button" data-action="fb-submit-stage" data-stage="${escapeHtml(stageKey || '')}" class="cv-btn cv-btn-primary">Simpan Tahap</button>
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
  hasUnsavedFormBuilderChanges,
  isFieldAnswerValid,
  openStageModal,
  renderFormBuilderTab,
  resetFormBuilderDirty,
  resolveEffectiveSections
};
