import { getSortedFields, getSortedSections } from './form-builder.js';
import { cvIcon, escapeHtml, getInitials } from './utils.js';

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
  const listBlocks = [];
  const longBlocks = [];

  activeSections.forEach((sec) => {
    const answers = forms?.[sec.id]?.answers || {};
    const fields = getSortedFields(sec, false).filter((f) => f.showInCv === true && f.type !== 'photo');
    fields.forEach((f) => {
      const val = answers[f.id];
      if (['fullName', 'nim', 'major', 'phone'].includes(f.systemKey)) return;
      if (f.type === 'short_text' || f.type === 'number' || f.type === 'date' || f.type === 'select' || f.type === 'url') {
        const str = String(val ?? '').trim();
        infoItems.push({ label: f.label, value: str || '' });
      } else if (f.type === 'list') {
        listBlocks.push({ label: f.label, html: formatFieldValForCv(f, val) });
      } else {
        longBlocks.push({ label: f.label, html: formatFieldValForCv(f, val) });
      }
    });
  });

  const displayName = app.fullName || app.email || 'Calon PIC Camvis';
  const initials = getInitials(displayName);
  const subMeta = [app.major, app.nim ? `NIM ${app.nim}` : ''].filter(Boolean).join(' • ');

  return `
    <div id="cv-print-sheet" class="cv-a4-sheet">
      <div class="cv-a4-header">
        <svg class="pointer-events-none select-none absolute right-0 top-0 h-full w-48 opacity-[0.14]" viewBox="0 0 200 180" fill="none" aria-hidden="true">
          <g fill="#F2C94C">
            <rect x="132" y="18" width="6" height="6" rx="1"/>
            <rect x="148" y="18" width="6" height="6" rx="1" opacity="0.5"/>
            <rect x="164" y="18" width="6" height="6" rx="1"/>
            <rect x="148" y="34" width="6" height="6" rx="1"/>
            <rect x="164" y="50" width="6" height="6" rx="1" opacity="0.7"/>
          </g>
          <path d="M120 155 L152 65 L184 155" stroke="#FFFFFF" stroke-width="2" opacity="0.35" stroke-linecap="round"/>
        </svg>

        <div class="relative z-10 flex flex-col sm:flex-row items-start sm:items-center gap-5">
          <div class="w-24 h-24 rounded-2xl overflow-hidden bg-[#0A1729] border-2 border-[#F2C94C]/60 shrink-0 flex items-center justify-center">
            ${photoDataUrl
              ? `<img src="${escapeHtml(photoDataUrl)}" alt="Pas Foto ${escapeHtml(displayName)}" class="w-full h-full object-cover" />`
              : `<span class="font-display text-2xl font-bold text-[#F2C94C]">${escapeHtml(initials)}</span>`
            }
          </div>
          <div class="min-w-0 flex-1 space-y-1.5">
            <div class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-white/10 text-[11px] font-bold uppercase tracking-wider text-[#F2C94C]">
              ${escapeHtml(periodName || 'Open Recruitment Camvis UMN')}
            </div>
            <h1 class="font-display text-xl sm:text-2xl font-bold text-white leading-snug">${escapeHtml(displayName)}</h1>
            ${subMeta ? `<p class="text-xs sm:text-sm font-semibold text-white/85">${escapeHtml(subMeta)}</p>` : ''}
            <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-white/80 pt-1">
              <span><strong>Email:</strong> ${app.email ? escapeHtml(app.email) : '<em>Belum diisi</em>'}</span>
              <span><strong>WA/HP:</strong> ${app.phone ? escapeHtml(app.phone) : '<em>Belum diisi</em>'}</span>
            </div>
          </div>
        </div>
      </div>

      <div class="cv-a4-body">
        <div class="cv-a4-cols">
          <div class="space-y-5">
            ${infoItems.length > 0 ? `
              <section>
                <h2 class="cv-a4-sec-title">Informasi Pribadi</h2>
                <dl class="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  ${infoItems.map((it) => `
                    <div>
                      <dt class="text-[10.5px] font-bold uppercase tracking-wider text-slate-500">${escapeHtml(it.label)}</dt>
                      <dd class="font-semibold text-slate-900 mt-0.5">${it.value ? escapeHtml(it.value) : '<span class="cv-a4-empty">Belum diisi</span>'}</dd>
                    </div>
                  `).join('')}
                </dl>
              </section>
            ` : ''}

            ${longBlocks.map((b) => `
              <section>
                <h2 class="cv-a4-sec-title">${escapeHtml(b.label)}</h2>
                ${b.html || '<p class="cv-a4-empty">Belum diisi</p>'}
              </section>
            `).join('')}
          </div>

          <div class="space-y-5">
            ${listBlocks.length > 0 ? listBlocks.map((b) => `
              <section>
                <h2 class="cv-a4-sec-title">${escapeHtml(b.label)}</h2>
                ${b.html || '<p class="cv-a4-empty">Belum diisi</p>'}
              </section>
            `).join('') : `
              <section>
                <h2 class="cv-a4-sec-title">Pengalaman &amp; Organisasi</h2>
                <p class="cv-a4-empty">Belum diisi</p>
              </section>
            `}
          </div>
        </div>

        <div class="mt-8 pt-3 border-t border-slate-200 flex items-center justify-between text-[11px] text-slate-500">
          <span>CV Otomatis &mdash; Campus Visit UMN</span>
          <span>${escapeHtml(periodName || '')}</span>
        </div>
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
  overlay.className = 'cv-cv-overlay';
  overlay.innerHTML = `
    <div class="cv-cv-bar cv-no-print">
      <div class="cv-cv-bar-inner">
        <button type="button" id="btn-cv-close" class="cv-btn cv-btn-navy-ghost cv-btn-sm">
          ${cvIcon('arrowLeft', 16)}
          <span>Tutup</span>
        </button>
        <div class="text-sm font-bold text-white truncate">Preview CV Pendaftar</div>
        <button type="button" id="btn-cv-print" class="cv-btn cv-btn-gold cv-btn-sm">
          ${cvIcon('download', 16)}
          <span>Unduh CV (PDF)</span>
        </button>
      </div>
    </div>
    <div class="px-3 sm:px-6">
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
