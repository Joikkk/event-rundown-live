import { getSortedFields, getSortedSections } from './form-builder.js';
import { escapeHtml } from './utils.js';

function formatFieldValForCv(field, val) {
  if (val === undefined || val === null) return '';
  if (field.type === 'list') {
    const items = Array.isArray(val) ? val.filter((it) => it && String(it.title || it.org || '').trim()) : [];
    if (items.length === 0) return '';
    return `<ul class="cv-list">${items.map((it) => `
      <li>
        <div class="cv-list-title">${escapeHtml(it.title || '-')}</div>
        <div class="cv-list-sub">${escapeHtml(it.org || '')}${it.year ? ` &bull; ${escapeHtml(it.year)}` : ''}</div>
      </li>
    `).join('')}</ul>`;
  }
  if (Array.isArray(val)) {
    const joined = val.filter(Boolean).join(', ');
    return joined ? `<div class="cv-text">${escapeHtml(joined)}</div>` : '';
  }
  const str = String(val).trim();
  if (!str) return '';
  return `<div class="cv-text">${escapeHtml(str).replace(/\n/g, '<br/>')}</div>`;
}

function buildApplicantCvHtml({ periodName, applicant, sections, forms, photoDataUrl }) {
  const app = applicant || {};
  const activeSections = getSortedSections(sections, false);

  const infoItems = [];
  const bodyBlocks = [];

  activeSections.forEach((sec) => {
    const answers = forms?.[sec.id]?.answers || {};
    const fields = getSortedFields(sec, false).filter((f) => f.showInCv === true && f.type !== 'photo');
    fields.forEach((f) => {
      const val = answers[f.id];
      if (['fullName', 'nim', 'major', 'phone'].includes(f.systemKey)) return;
      if (f.type === 'short_text' || f.type === 'number' || f.type === 'date' || f.type === 'select' || f.type === 'url') {
        const str = String(val ?? '').trim();
        if (str) infoItems.push({ label: f.label, value: str });
      } else {
        const rendered = formatFieldValForCv(f, val);
        if (rendered) bodyBlocks.push({ label: f.label, html: rendered });
      }
    });
  });

  return `
    <div id="cv-print-sheet" class="cv-sheet bg-white text-slate-900 rounded-2xl shadow-xl p-6 sm:p-8 max-w-[820px] mx-auto">
      <div class="cv-header flex flex-col sm:flex-row items-start sm:items-center gap-5 pb-5 border-b-2 border-slate-900">
        <div class="w-24 h-24 rounded-xl overflow-hidden bg-slate-100 border border-slate-300 shrink-0 flex items-center justify-center">
          ${photoDataUrl
            ? `<img src="${escapeHtml(photoDataUrl)}" alt="Pas Foto" class="w-full h-full object-cover" />`
            : `<span class="text-[11px] text-slate-400">Pas Foto</span>`
          }
        </div>
        <div class="min-w-0 flex-1">
          <div class="text-[11px] font-bold uppercase tracking-widest text-sky-700">${escapeHtml(periodName || 'Open Recruitment Camvis UMN')}</div>
          <h1 class="text-2xl sm:text-3xl font-extrabold text-slate-900 tracking-tight mt-0.5">${escapeHtml(app.fullName || app.email || 'Calon PIC Camvis')}</h1>
          <div class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
            ${app.nim ? `<span><strong>NIM:</strong> ${escapeHtml(app.nim)}</span>` : ''}
            ${app.major ? `<span><strong>Prodi:</strong> ${escapeHtml(app.major)}</span>` : ''}
            ${app.email ? `<span><strong>Email:</strong> ${escapeHtml(app.email)}</span>` : ''}
            ${app.phone ? `<span><strong>HP:</strong> ${escapeHtml(app.phone)}</span>` : ''}
          </div>
        </div>
      </div>

      ${infoItems.length > 0 ? `
        <div class="grid grid-cols-2 sm:grid-cols-3 gap-3 py-4 border-b border-slate-200 text-xs">
          ${infoItems.map((it) => `
            <div>
              <div class="text-[10px] font-bold uppercase tracking-wider text-slate-500">${escapeHtml(it.label)}</div>
              <div class="font-semibold text-slate-800 mt-0.5">${escapeHtml(it.value)}</div>
            </div>
          `).join('')}
        </div>
      ` : ''}

      <div class="space-y-5 pt-5">
        ${bodyBlocks.length === 0
          ? `<p class="text-xs text-slate-500 italic">Belum ada data CV (pengalaman / keahlian) yang diisi.</p>`
          : bodyBlocks.map((b) => `
            <section class="cv-block">
              <h2 class="text-xs font-extrabold uppercase tracking-wider text-sky-800 border-b border-slate-200 pb-1 mb-2">${escapeHtml(b.label)}</h2>
              ${b.html}
            </section>
          `).join('')
        }
      </div>

      <div class="mt-8 pt-3 border-t border-slate-200 flex items-center justify-between text-[10px] text-slate-400">
        <span>CV Otomatis — Campus Visit UMN</span>
        <span>${escapeHtml(periodName || '')}</span>
      </div>
    </div>
  `;
}

function closeCvPreviewModal() {
  document.getElementById('cv-preview-modal-root')?.remove();
  document.body.classList.remove('cv-print-active');
}

function openCvPreviewModal(payload, { autoPrint = false } = {}) {
  closeCvPreviewModal();
  const overlay = document.createElement('div');
  overlay.id = 'cv-preview-modal-root';
  overlay.className = 'fixed inset-0 z-[70] bg-slate-950/85 backdrop-blur-sm overflow-y-auto p-3 sm:p-6';
  overlay.innerHTML = `
    <div class="max-w-[860px] mx-auto space-y-4">
      <div class="cv-no-print flex flex-wrap items-center justify-between gap-2 bg-surface border border-line-strong rounded-2xl p-3.5">
        <div class="text-sm font-extrabold text-white">Preview CV Otomatis</div>
        <div class="flex items-center gap-2">
          <button type="button" id="btn-cv-print"
            class="px-4 py-2 rounded-xl bg-brand hover:bg-brand-hover text-slate-950 text-xs font-extrabold transition-colors">
            Cetak / Simpan PDF
          </button>
          <button type="button" id="btn-cv-close"
            class="px-3.5 py-2 rounded-xl bg-elevated hover:bg-slate-700 border border-line text-xs font-bold text-slate-200">
            Tutup
          </button>
        </div>
      </div>
      ${buildApplicantCvHtml(payload)}
    </div>
  `;
  document.body.appendChild(overlay);
  document.body.classList.add('cv-print-active');

  document.getElementById('btn-cv-print')?.addEventListener('click', () => window.print());
  document.getElementById('btn-cv-close')?.addEventListener('click', closeCvPreviewModal);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeCvPreviewModal();
  });

  if (autoPrint) {
    setTimeout(() => {
      if (document.getElementById('cv-preview-modal-root')) {
        window.print();
      }
    }, 180);
  }
}

export {
  buildApplicantCvHtml,
  closeCvPreviewModal,
  openCvPreviewModal
};
