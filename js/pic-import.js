import {
  db,
  get,
  push,
  ref,
  update
} from './firebase.js';
import {
  renderAll
} from './main.js';
import {
  hasPermission,
  isMasterUser,
  logAccountActivity,
  normalizeGenTag,
  normalizeGensList,
  renderGenBadgesHtml
} from './permissions.js';
import {
  PIC_DAYS,
  ensurePicListProfilesLoaded,
  fetchAllAccountEmailToUidMap,
  getPicMajorFullName,
  minutesToHHMM,
  normalizePicPhoneForStorage,
  resolvePicMajorCode,
  serializeDateOverridesMap,
  timeToMinutes
} from './pic.js';
import {
  state
} from './state.js';
import {
  clampText,
  closeModal,
  ensureSheetJsLoaded,
  escapeHtml,
  getSafePhotoDataUrl,
  handleWriteError,
  openModal,
  requirePermission,
  showToast
} from './utils.js';

// ---------- 7D-5. IMPORT BULK PIC (.xlsx / .csv / Copy-Paste Google Sheets) ----------
function parsePicBulkSlotsCell(rawCell, dayLabel) {
  const text = String(rawCell ?? '').trim();
  if (!text || text === '-' || text === '–' || /^kosong|available|free|libur|none$/i.test(text)) {
    return { slots: [], errors: [] };
  }

  // Split multiple slots separated by ";", newlines, or "," before a time token
  const chunks = text
    .split(/[;\r\n]+|,\s*(?=\d{1,2}[:.]\d{2})/)
    .map((s) => s.trim())
    .filter(Boolean);

  const slots = [];
  const errors = [];

  for (const chunk of chunks) {
    // Match e.g. "08:00-11:00", "8.00 - 11.30 (Kuliah)", "08:00–11:00 Kuliah"
    const m = chunk.match(/^(\d{1,2})[:.](\d{2})\s*[-–—]\s*(\d{1,2})[:.](\d{2})(?:\s*(?:\(([^)]*)\)|(.+)))?$/);
    if (!m) {
      errors.push(`${dayLabel}: format "${chunk}" tidak valid (gunakan HH:MM-HH:MM)`);
      continue;
    }
    const sh = Number(m[1]);
    const sm = Number(m[2]);
    const eh = Number(m[3]);
    const em = Number(m[4]);
    if (sh < 0 || sh > 23 || sm < 0 || sm > 59 || eh < 0 || eh > 23 || em < 0 || em > 59) {
      errors.push(`${dayLabel}: jam tidak valid pada "${chunk}"`);
      continue;
    }
    const startMin = sh * 60 + sm;
    const endMin = eh * 60 + em;
    if (endMin <= startMin) {
      errors.push(`${dayLabel}: jam selesai harus > jam mulai pada "${chunk}"`);
      continue;
    }
    const label = String(m[5] ?? m[6] ?? '').trim();
    slots.push({
      start: minutesToHHMM(startMin),
      end: minutesToHHMM(endMin),
      label
    });
  }

  slots.sort((a, b) => timeToMinutes(a.start) - timeToMinutes(b.start));
  return { slots, errors };
}

function parsePicBulkSingleGenCell(rawCell) {
  const text = String(rawCell ?? '').trim();
  if (!text || /^(?:-|–|—|none|null|n\/a|kosong|tidak\s+ada)$/i.test(text)) {
    return { gen: null, error: null };
  }

  const genMentions = text.match(/gen(?=\s*[-:]?\s*\d+|\b)/gi) || [];
  const hasExplicitMultiSep = /[,;|/+&\r\n]/.test(text);
  const hasMultiWords = /\b(?:dan|and)\b/i.test(text) || genMentions.length > 1;
  const hasMultipleNumbers = /\d+\s+\d+/.test(text) || /\d+\s*[-–—]\s*\d+/.test(text);

  if (hasExplicitMultiSep || hasMultiWords || hasMultipleNumbers) {
    return {
      gen: null,
      error: 'Kolom Gen hanya boleh berisi 1 Gen per baris (misal: "Gen 15"). Penambahan Gen ke-2 dst dilakukan manual di Detail PIC/Akun.'
    };
  }

  const normalized = normalizeGenTag(text);
  return { gen: normalized || null, error: null };
}

function detectPicBulkColumns(headerRow) {
  const normalized = (headerRow || []).map((c) => String(c ?? '').trim().toLowerCase());
  const findCol = (preds) => normalized.findIndex((h) => preds.some((re) => re.test(h)));

  const nameCol = findCol([/^nama/, /name/]);
  const majorCol = findCol([/jurusan/, /prodi/, /major/]);
  const phoneCol = findCol([/wa/, /whatsapp/, /hp/, /telepon/, /telp/, /phone/]);
  const personalEmailCol = findCol([/email\s*pribadi/, /personal\s*email/]);
  const studentEmailCol = findCol([/email\s*student/, /student\s*email/, /email\s*umn/, /email\s*kampus/]);
  const bankCol = findCol([/^bank$/, /nama\s*bank/]);
  const accountCol = findCol([/rekening/, /rek/, /account/]);
  const notesCol = findCol([/catatan/, /note/, /ket/]);
  const genCol = findCol([/^gen\b/, /\bgen$/, /generasi/, /angkatan/]);
  const dayCols = {};
  PIC_DAYS.forEach((d) => {
    dayCols[d.key] = findCol([new RegExp(`^${d.key}$`), new RegExp(d.key)]);
  });

  const hasHeader = nameCol !== -1 && (majorCol !== -1 || phoneCol !== -1 || genCol !== -1 || dayCols.senin !== -1);
  if (hasHeader) {
    return {
      hasHeader: true,
      map: { name: nameCol, major: majorCol, phone: phoneCol, personalEmail: personalEmailCol, studentEmail: studentEmailCol, bank: bankCol, account: accountCol, notes: notesCol, gen: genCol, ...dayCols }
    };
  }

  // Fallback: exact Google Sheets Template order (14 base columns + optional 15th Gen column)
  return {
    hasHeader: false,
    map: {
      name: 0, major: 1, phone: 2, personalEmail: 3, studentEmail: 4, bank: 5, account: 6, notes: 7,
      senin: 8, selasa: 9, rabu: 10, kamis: 11, jumat: 12, sabtu: 13, gen: 14
    }
  };
}

function parsePicBulkMatrix(matrix) {
  const nonEmptyRows = (matrix || [])
    .map((row) => (Array.isArray(row) ? row : [row]))
    .filter((row) => row.some((cell) => String(cell ?? '').trim() !== ''));

  if (nonEmptyRows.length === 0) return [];

  const { hasHeader, map } = detectPicBulkColumns(nonEmptyRows[0]);
  const dataRows = hasHeader ? nonEmptyRows.slice(1) : nonEmptyRows;

  // Build case-insensitive existing PIC name map for duplicate detection
  const existingByName = new Map();
  Object.entries(state.pics || {}).forEach(([pid, p]) => {
    if (!p || !p.name) return;
    existingByName.set(String(p.name).trim().toLowerCase(), pid);
  });

  const getVal = (row, idx) => {
    if (idx === undefined || idx < 0 || idx >= row.length) return '';
    return String(row[idx] ?? '').replace(/^'/, '').trim();
  };

  const basicEmailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const parsed = [];

  dataRows.forEach((row, rIdx) => {
    const name = getVal(row, map.name);
    const rawMajor = getVal(row, map.major);
    const rawPhone = getVal(row, map.phone);
    const personalEmail = getVal(row, map.personalEmail);
    const studentEmail = getVal(row, map.studentEmail);
    const bankName = getVal(row, map.bank) || 'BCA';
    const bankAccount = getVal(row, map.account);
    const notes = getVal(row, map.notes);
    const rawGen = getVal(row, map.gen);

    // Skip completely empty rows
    const hasAnyDay = PIC_DAYS.some((d) => getVal(row, map[d.key]) !== '');
    if (!name && !rawMajor && !rawPhone && !rawGen && !hasAnyDay) return;

    const errors = [];
    const warnings = [];

    if (!name) errors.push('Nama Lengkap kosong');

    const majorCode = resolvePicMajorCode(rawMajor);
    if (rawMajor && !majorCode) {
      warnings.push(`Jurusan "${rawMajor}" tidak dikenali (akan dikosongkan)`);
    }

    const genRes = parsePicBulkSingleGenCell(rawGen);
    if (genRes.error) {
      errors.push(genRes.error);
    }
    const gen = genRes.gen;

    const phone = normalizePicPhoneForStorage(rawPhone);
    if (personalEmail && !basicEmailRe.test(personalEmail)) {
      errors.push('Format Email Pribadi tidak valid');
    }
    if (studentEmail && !basicEmailRe.test(studentEmail)) {
      errors.push('Format Email Student tidak valid');
    }

    const schedule = {};
    let totalSlots = 0;
    PIC_DAYS.forEach((d) => {
      const cellVal = getVal(row, map[d.key]);
      const res = parsePicBulkSlotsCell(cellVal, d.label);
      schedule[d.key] = res.slots;
      totalSlots += res.slots.length;
      if (res.errors.length > 0) errors.push(...res.errors);
    });

    const existingPicId = name ? (existingByName.get(name.toLowerCase()) || null) : null;
    const existingPic = existingPicId ? (state.pics?.[existingPicId] || null) : null;
    const existingGens = existingPic ? normalizeGensList(existingPic.gens) : [];
    const mergedGens = gen ? normalizeGensList([...existingGens, gen]) : existingGens;

    parsed.push({
      rowNum: (hasHeader ? rIdx + 2 : rIdx + 1),
      name,
      major: majorCode,
      majorName: getPicMajorFullName(majorCode),
      gen,
      existingGens,
      mergedGens,
      phone,
      personalEmail,
      studentEmail,
      bankName,
      bankAccount,
      notes,
      schedule,
      totalSlots,
      existingPicId,
      errors,
      warnings
    });
  });

  return parsed;
}

function parsePicBulkTsvText(rawText) {
  // Parse Google Sheets / Excel TSV clipboard text cleanly, preserving quoted multiline cells
  const rows = [];
  let curRow = [];
  let curCell = '';
  let inQuotes = false;
  const str = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inQuotes) {
      if (ch === '"' && str[i + 1] === '"') {
        curCell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        curCell += ch;
      }
    } else if (ch === '"' && curCell === '') {
      inQuotes = true;
    } else if (ch === '\t') {
      curRow.push(curCell);
      curCell = '';
    } else if (ch === '\n') {
      curRow.push(curCell);
      rows.push(curRow);
      curRow = [];
      curCell = '';
    } else {
      curCell += ch;
    }
  }
  if (curCell !== '' || curRow.length > 0) {
    curRow.push(curCell);
    rows.push(curRow);
  }
  return rows;
}

async function handlePicBulkFile(file) {
  if (!file) return;
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (!['xlsx', 'xls', 'csv', 'tsv'].includes(ext)) {
    showToast('Format file harus Excel (.xlsx / .xls) atau CSV (.csv).', 'error');
    return;
  }

  try {
    let matrix = [];
    if (ext === 'tsv') {
      const text = await file.text();
      matrix = parsePicBulkTsvText(text);
    } else {
      if (typeof window.XLSX === 'undefined') {
        showToast('Memuat library Excel...', 'info');
      }
      const xlsxLib = await ensureSheetJsLoaded();
      const buf = await file.arrayBuffer();
      const wb = xlsxLib.read(buf, { type: 'array', raw: false });
      // Prefer "Data PIC" sheet from official template; fallback to first sheet
      const sheetName = wb.SheetNames.find((n) => n.trim().toLowerCase() === 'data pic') || wb.SheetNames[0];
      const sheet = wb.Sheets[sheetName];
      matrix = xlsxLib.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
    }

    const rows = parsePicBulkMatrix(matrix);
    if (rows.length === 0) {
      showToast('Tidak ada baris data PIC yang ditemukan dalam file tersebut.', 'error');
      return;
    }

    state.picBulkRows = rows;
    state.picBulkSourceName = file.name;
    renderPicBulkModal();
    showToast(`${rows.length} baris PIC berhasil dibaca dari "${file.name}".`, 'success');
  } catch (err) {
    showToast(`Gagal membaca file: ${err.message || err}`, 'error');
  }
}

function openPicBulkModal() {
  if (!requirePermission('picsWrite', 'Akun Anda tidak memiliki izin untuk Import Bulk PIC.')) return;
  state.picBulkRows = [];
  state.picBulkSourceName = '';
  state.picBulkDuplicateMode = 'update';
  renderPicBulkModal();
  openModal('modal-pic-bulk');
  ensureSheetJsLoaded().catch(() => {});
  setTimeout(() => {
    const dz = document.getElementById('pic-bulk-dropzone');
    if (dz) dz.focus();
  }, 40);
}

function closePicBulkModal() {
  state.picBulkRows = [];
  state.picBulkSourceName = '';
  const mount = document.getElementById('pic-bulk-mount');
  if (mount) mount.innerHTML = '';
  closeModal('modal-pic-bulk');
}

function renderPicBulkModal() {
  const mount = document.getElementById('pic-bulk-mount');
  if (!mount || !state.isAdmin) return;

  const rows = state.picBulkRows || [];
  const validRows = rows.filter((r) => r.errors.length === 0);
  const errorRows = rows.filter((r) => r.errors.length > 0);
  const duplicateRows = validRows.filter((r) => Boolean(r.existingPicId));
  const actionableRows = state.picBulkDuplicateMode === 'skip'
    ? validRows.filter((r) => !r.existingPicId)
    : validRows;

  mount.innerHTML = `
    <div class="px-6 py-4 border-b border-line flex items-center justify-between gap-4 shrink-0">
      <div>
        <h3 class="text-base font-bold text-white flex items-center gap-2">
          <svg class="w-4 h-4 text-brand" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
            <polyline points="17 8 12 3 7 8"></polyline>
            <line x1="12" y1="3" x2="12" y2="15"></line>
          </svg>
          <span>Import Bulk Data PIC</span>
        </h3>
        <p class="text-xs text-slate-400 mt-0.5">Upload file Excel (.xlsx/.csv) dari template Google Sheets atau copy-paste langsung baris tabel dengan Ctrl + V.</p>
      </div>
      <button type="button" data-action="pic-bulk-close" class="text-slate-400 hover:text-white text-2xl leading-none px-1">&times;</button>
    </div>

    <div class="flex-1 overflow-y-auto p-5 sm:p-6 space-y-5">
      <!-- Upload / Drag-Drop / Paste Zone -->
      <div id="pic-bulk-dropzone" tabindex="0" class="rounded-2xl border-2 border-dashed border-brand/75 hover:border-brand bg-canvas/80 p-6 text-center transition-colors cursor-pointer focus:outline-none focus:border-brand">
        <input id="pic-bulk-file-input" type="file" accept=".xlsx,.xls,.csv,.tsv" class="d-none" />
        <div class="space-y-2.5">
          <div class="w-11 h-11 mx-auto rounded-xl bg-elevated border border-line-strong flex items-center justify-center text-brand">
            <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
              <polyline points="17 8 12 3 7 8"></polyline>
              <line x1="12" y1="3" x2="12" y2="15"></line>
            </svg>
          </div>
          <div class="text-sm font-bold text-white">
            Klik untuk pilih file Excel/CSV, tarik ke sini, atau tekan
            <span class="inline-block px-2 py-0.5 mx-0.5 rounded-md bg-elevated border border-line-strong font-mono text-brand-soft text-xs align-middle">Ctrl + V</span>
            dari Google Sheets
          </div>
          <p class="text-xs text-slate-400">
            ${state.picBulkSourceName
              ? `Sumber aktif: <strong class="text-brand-soft">${escapeHtml(state.picBulkSourceName)}</strong> (klik lagi untuk mengganti file)`
              : 'Mendukung file <strong>.xlsx, .xls, .csv</strong> (tab "Data PIC") maupun copy-paste langsung.'
            }
          </p>
        </div>
      </div>

      <!-- Template / Column Order Guidance -->
      <div class="rounded-xl bg-canvas border border-line p-3.5 space-y-2 text-xs">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="font-bold text-slate-200">Panduan Urutan Kolom Template (File / Copy-Paste Sheet)</span>
          <span class="px-2 py-0.5 rounded bg-sky-500/15 border border-sky-500/40 text-sky-300 text-[11px] font-semibold">Opsional: Kolom Gen (contoh: Gen 15)</span>
        </div>
        <p class="text-[11px] text-slate-400 leading-relaxed font-mono">
          Nama Lengkap | Jurusan | Nomor WA | Email Pribadi | Email Student | Bank | No. Rekening | Catatan | Senin | Selasa | Rabu | Kamis | Jumat | Sabtu | <span class="text-brand-soft font-bold">Gen</span>
        </p>
        <p class="text-[11px] text-slate-400 leading-relaxed">
          Aturan kolom <strong class="text-slate-200">Gen</strong>: isi maksimal <strong class="text-slate-200">1 Gen per baris</strong> (misal: <span class="font-mono text-sky-300">Gen 15</span>) atau biarkan kosong. Penambahan Gen ke-2 dst dilakukan manual di Detail PIC / Akun. Pada mode <strong class="text-slate-200">Update</strong>, Gen baru digabung ke daftar Gen PIC tanpa menghapus Gen lama (dan jika kosong, Gen lama dipertahankan).
        </p>
      </div>

      ${rows.length > 0 ? `
        <!-- Summary & Duplicate Handling Bar -->
        <div class="flex flex-col md:flex-row md:items-center justify-between gap-3 p-3.5 rounded-xl bg-canvas border border-line">
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <span class="px-2.5 py-1 rounded-lg bg-elevated border border-line text-slate-200 font-bold">Total: ${rows.length} baris</span>
            <span class="px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 font-bold">Valid: ${validRows.length}</span>
            ${duplicateRows.length > 0 ? `<span class="px-2.5 py-1 rounded-lg bg-brand/15 border border-brand/35 text-brand-soft font-bold">Sudah Terdaftar: ${duplicateRows.length}</span>` : ''}
            ${errorRows.length > 0 ? `<span class="px-2.5 py-1 rounded-lg bg-red-500/15 border border-red-500/40 text-red-300 font-bold">Error: ${errorRows.length}</span>` : ''}
          </div>

          ${duplicateRows.length > 0 ? `
            <div class="flex items-center gap-2 text-xs">
              <span class="text-slate-400">Jika nama sudah ada:</span>
              <select id="pic-bulk-dup-mode" class="px-2.5 py-1.5 rounded-lg bg-surface border border-line-strong text-xs font-semibold text-white focus:border-brand focus:outline-none">
                <option value="update" ${state.picBulkDuplicateMode === 'update' ? 'selected' : ''}>Update data, jadwal &amp; gabung Gen (foto &amp; Gen lama tetap aman)</option>
                <option value="skip" ${state.picBulkDuplicateMode === 'skip' ? 'selected' : ''}>Lewati (Skip)</option>
              </select>
            </div>
          ` : ''}
        </div>

        <!-- Preview Table -->
        <div class="rounded-xl border border-line overflow-hidden bg-canvas">
          <div class="overflow-x-auto max-h-[42vh]">
            <table class="w-full text-left border-collapse text-xs">
              <thead class="bg-elevated/80 sticky top-0 z-10 text-[11px] uppercase tracking-wider text-slate-400 border-b border-line">
                <tr>
                  <th class="px-3 py-2.5">Status</th>
                  <th class="px-3 py-2.5">Nama PIC</th>
                  <th class="px-3 py-2.5">Jurusan</th>
                  <th class="px-3 py-2.5">Gen</th>
                  <th class="px-3 py-2.5">Nomor WA (62)</th>
                  <th class="px-3 py-2.5">Email</th>
                  <th class="px-3 py-2.5">Rekening</th>
                  <th class="px-3 py-2.5 text-center">Jadwal</th>
                  <th class="px-2 py-2.5 text-right">Hapus</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-line/70">
                ${rows.map((r, idx) => {
                  const hasErr = r.errors.length > 0;
                  const isDup = Boolean(r.existingPicId);
                  const isSkipped = !hasErr && isDup && state.picBulkDuplicateMode === 'skip';
                  const statusBadge = hasErr
                    ? `<span class="inline-flex px-2 py-0.5 rounded bg-red-500/20 border border-red-500/40 text-red-300 font-bold">Error</span>`
                    : isSkipped
                      ? `<span class="inline-flex px-2 py-0.5 rounded bg-slate-700/60 border border-slate-600 text-slate-300 font-bold">Skip</span>`
                      : isDup
                        ? `<span class="inline-flex px-2 py-0.5 rounded bg-brand/20 border border-brand/40 text-brand-soft font-bold">Update</span>`
                        : `<span class="inline-flex px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-bold">Baru</span>`;
                  return `
                    <tr class="${hasErr ? 'bg-red-950/25' : isSkipped ? 'opacity-55' : 'hover:bg-elevated/35'}">
                      <td class="px-3 py-2.5 align-top whitespace-nowrap">${statusBadge}</td>
                      <td class="px-3 py-2.5 align-top min-w-[160px]">
                        <div class="font-bold text-white">${escapeHtml(r.name || '(Kosong)')}</div>
                        ${r.notes ? `<div class="text-[11px] text-slate-400 truncate max-w-[200px]">${escapeHtml(r.notes)}</div>` : ''}
                        ${hasErr ? `<div class="mt-1 text-[11px] text-red-300 leading-snug">${escapeHtml(r.errors.join(' • '))}</div>` : ''}
                        ${!hasErr && r.warnings.length > 0 ? `<div class="mt-1 text-[11px] text-amber-300 leading-snug">${escapeHtml(r.warnings.join(' • '))}</div>` : ''}
                      </td>
                      <td class="px-3 py-2.5 align-top whitespace-nowrap">
                        ${r.major
                          ? `<span class="font-bold text-brand-soft">${escapeHtml(r.major)}</span><div class="text-[10px] text-slate-400">${escapeHtml(r.majorName)}</div>`
                          : `<span class="text-slate-500">-</span>`
                        }
                      </td>
                      <td class="px-3 py-2.5 align-top whitespace-nowrap">
                        ${r.gen
                          ? `${renderGenBadgesHtml([r.gen], 'compact')}${isDup && state.picBulkDuplicateMode !== 'skip'
                              ? (r.existingGens.includes(r.gen)
                                  ? '<div class="text-[10px] text-slate-400 mt-0.5">Sudah ada</div>'
                                  : r.existingGens.length > 0
                                    ? `<div class="text-[10px] text-sky-300 mt-0.5">Gabung: ${escapeHtml(r.mergedGens.join(', '))}</div>`
                                    : '<div class="text-[10px] text-emerald-300 mt-0.5">Ditambahkan</div>')
                              : ''}`
                          : (isDup && r.existingGens.length > 0
                              ? `${renderGenBadgesHtml(r.existingGens, 'compact')}<div class="text-[10px] text-slate-400 mt-0.5">Dipertahankan</div>`
                              : '<span class="text-slate-500">-</span>')
                        }
                      </td>
                      <td class="px-3 py-2.5 align-top font-mono text-slate-200 whitespace-nowrap">${escapeHtml(r.phone || '-')}</td>
                      <td class="px-3 py-2.5 align-top max-w-[200px]">
                        ${r.personalEmail ? `<div class="truncate text-slate-200" title="${escapeHtml(r.personalEmail)}">${escapeHtml(r.personalEmail)}</div>` : ''}
                        ${r.studentEmail ? `<div class="truncate text-slate-400" title="${escapeHtml(r.studentEmail)}">${escapeHtml(r.studentEmail)}</div>` : ''}
                        ${!r.personalEmail && !r.studentEmail ? '<span class="text-slate-500">-</span>' : ''}
                      </td>
                      <td class="px-3 py-2.5 align-top whitespace-nowrap">
                        ${r.bankAccount
                          ? `<span class="text-slate-400">${escapeHtml(r.bankName)}</span> <span class="font-mono text-slate-200">${escapeHtml(r.bankAccount)}</span>`
                          : `<span class="text-slate-500">-</span>`
                        }
                      </td>
                      <td class="px-3 py-2.5 align-top text-center whitespace-nowrap">
                        <span class="font-mono font-bold ${r.totalSlots > 0 ? 'text-orange-300' : 'text-emerald-400'}">${r.totalSlots} slot</span>
                      </td>
                      <td class="px-2 py-2.5 align-top text-right">
                        <button type="button" data-action="pic-bulk-remove-row" data-bulk-idx="${idx}" class="p-1 rounded-lg bg-elevated hover:bg-red-900 hover:text-red-200 text-slate-400 border border-line transition-colors" title="Hapus baris ini dari import">
                          <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                        </button>
                      </td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        </div>
      ` : ''}
    </div>

    <div class="px-6 py-4 border-t border-line bg-elevated/40 flex flex-wrap items-center justify-between gap-3 shrink-0">
      <div class="text-xs text-slate-400">
        ${errorRows.length > 0
          ? `<span class="text-amber-300">${errorRows.length} baris error akan dilewati otomatis atau hapus baris error terlebih dahulu.</span>`
          : rows.length > 0
            ? `${actionableRows.length} PIC siap disimpan ke database.`
            : 'Belum ada data dimuat.'
        }
      </div>
      <div class="flex items-center gap-2.5">
        <button type="button" data-action="pic-bulk-close" class="px-4 py-2 rounded-lg bg-elevated hover:bg-slate-700 text-sm font-semibold text-slate-200 transition-colors">
          Batal
        </button>
        <button id="btn-save-pic-bulk" type="button" data-action="pic-bulk-save" ${actionableRows.length === 0 ? 'disabled' : ''} class="px-5 py-2 rounded-lg bg-brand hover:bg-brand-hover disabled:opacity-40 disabled:cursor-not-allowed text-slate-950 text-sm font-extrabold transition-colors">
          Import ${actionableRows.length} PIC
        </button>
      </div>
    </div>
  `;

  // Bind dropzone & file picker listeners
  const dz = document.getElementById('pic-bulk-dropzone');
  const fileInput = document.getElementById('pic-bulk-file-input');
  if (dz && fileInput) {
    dz.addEventListener('click', () => fileInput.click());
    dz.addEventListener('dragover', (e) => {
      e.preventDefault();
      dz.classList.add('bg-brand/10', 'border-brand');
    });
    dz.addEventListener('dragleave', () => {
      dz.classList.remove('bg-brand/10');
    });
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.classList.remove('bg-brand/10');
      const f = e.dataTransfer?.files?.[0];
      if (f) handlePicBulkFile(f);
    });
    fileInput.addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) handlePicBulkFile(f);
    });
  }

  const dupSelect = document.getElementById('pic-bulk-dup-mode');
  if (dupSelect) {
    dupSelect.addEventListener('change', (e) => {
      state.picBulkDuplicateMode = e.target.value === 'skip' ? 'skip' : 'update';
      renderPicBulkModal();
    });
  }
}

async function savePicBulkImport() {
  if (!requirePermission('picsWrite', 'Akun Anda tidak memiliki izin untuk menyimpan Import Bulk PIC.')) return;
  const validRows = (state.picBulkRows || []).filter((r) => r.errors.length === 0);
  const rowsToImport = state.picBulkDuplicateMode === 'skip'
    ? validRows.filter((r) => !r.existingPicId)
    : validRows;

  if (rowsToImport.length === 0) {
    showToast('Tidak ada baris PIC valid untuk di-import.', 'error');
    return;
  }

  const saveBtn = document.getElementById('btn-save-pic-bulk');
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Menyimpan...';
  }

  try {
    // Ensure existing profiles are loaded so updating existing PICs NEVER wipes their uploaded profile photo
    if (rowsToImport.some((r) => r.existingPicId) && hasPermission('picProfilesRead')) {
      await ensurePicListProfilesLoaded();
    }

    // Load email -> uid map once for batch Auto-Link (works for both Master and Admin with picsWrite)
    const resolveUidForEmail = await fetchAllAccountEmailToUidMap();

    const nowTs = Date.now();
    const atomicUpdates = {};
    const accountLinkUpdates = {};
    const cacheUpdates = {};
    let newCount = 0;
    let updatedCount = 0;
    let linkedCount = 0;
    const canWriteSchedules = hasPermission('picSchedulesWrite');
    const canWriteProfiles = hasPermission('picProfilesWrite');

    // Deduplicate within the same import batch by lowercase name (later row wins)
    const batchNameToId = new Map();
    const batchMergedGens = new Map();
    const linkedUidsSet = new Set();
    const pendingAccountGenSyncs = new Map();

    rowsToImport.forEach((row, i) => {
      const lowerName = row.name.toLowerCase();
      let picId = row.existingPicId || batchNameToId.get(lowerName);
      const isUpdate = Boolean(row.existingPicId);
      if (!picId) {
        picId = push(ref(db, 'pics')).key;
        newCount += 1;
      } else if (isUpdate && !batchNameToId.has(lowerName)) {
        updatedCount += 1;
      }
      batchNameToId.set(lowerName, picId);

      const existingPic = state.pics[picId] || {};
      const existingProfile = state.picProfilesCache[picId] || {};
      const createdAt = existingPic.createdAt ? Number(existingPic.createdAt) : (nowTs + i);
      const prevLinkedUid = String(existingPic.linkedUid || '').trim();
      const matchedUid = row.studentEmail ? resolveUidForEmail(row.studentEmail) : '';
      const effectiveLinkedUid = matchedUid || prevLinkedUid;

      const priorBatchGens = batchMergedGens.get(picId);
      const baseGens = priorBatchGens !== undefined
        ? priorBatchGens
        : normalizeGensList(existingPic.gens);
      const finalGens = row.gen
        ? normalizeGensList([...baseGens, row.gen])
        : baseGens;
      batchMergedGens.set(picId, finalGens);

      const profileFields = {
        major: resolvePicMajorCode(row.major),
        phone: String(row.phone || '').replace(/\D+/g, '').slice(0, 20),
        personalEmail: clampText(row.personalEmail, 120),
        studentEmail: clampText(row.studentEmail, 120),
        bankName: clampText(row.bankName, 60) || 'BCA',
        bankAccount: clampText(row.bankAccount, 60),
        notes: clampText(row.notes, 500),
        updatedAt: nowTs
      };

      const picPayload = {
        name: clampText(row.name, 100),
        major: profileFields.major,
        active: true,
        createdAt,
        updatedAt: nowTs
      };
      if (effectiveLinkedUid) {
        picPayload.linkedUid = effectiveLinkedUid;
      }
      if (existingPic.accountRole) {
        picPayload.accountRole = existingPic.accountRole;
      }
      if (finalGens.length > 0) {
        picPayload.gens = finalGens;
      }

      atomicUpdates[`pics/${picId}`] = picPayload;
      if (matchedUid) {
        accountLinkUpdates[`userAccounts/${matchedUid}/linkedPicId`] = picId;
        linkedUidsSet.add(matchedUid);
      }
      if (effectiveLinkedUid && isMasterUser() && finalGens.length > 0) {
        const prevAccQueued = pendingAccountGenSyncs.get(effectiveLinkedUid) || [];
        pendingAccountGenSyncs.set(effectiveLinkedUid, normalizeGensList([...prevAccQueued, ...finalGens]));
      }
      if (canWriteSchedules) {
        const schedulePayload = { ...row.schedule };
        const rawOverrides = state.picSchedules?.[picId]?.dateOverrides;
        const existingOverrides = rawOverrides ? serializeDateOverridesMap(rawOverrides) : null;
        if (existingOverrides && Object.keys(existingOverrides).length > 0) {
          schedulePayload.dateOverrides = existingOverrides;
        }
        atomicUpdates[`picSchedules/${picId}`] = schedulePayload;
      }
      if (canWriteProfiles) {
        if (isUpdate) {
          // Update individual fields so existing photoDataUrl is NEVER overwritten, wiped, or re-validated
          Object.entries(profileFields).forEach(([fieldKey, fieldVal]) => {
            atomicUpdates[`picProfiles/${picId}/${fieldKey}`] = fieldVal;
          });
          cacheUpdates[picId] = {
            ...existingProfile,
            ...profileFields,
            photoDataUrl: getSafePhotoDataUrl(existingProfile.photoDataUrl)
          };
        } else {
          const newProfilePayload = {
            ...profileFields,
            photoDataUrl: ''
          };
          atomicUpdates[`picProfiles/${picId}`] = newProfilePayload;
          cacheUpdates[picId] = newProfilePayload;
        }
      }
    });

    // 1. Primary write: pics, picSchedules, picProfiles
    await update(ref(db), atomicUpdates);
    Object.entries(cacheUpdates).forEach(([pid, prof]) => {
      state.picProfilesCache[pid] = prof;
    });

    // 2. Non-blocking secondary write: sync userAccounts/{uid}/linkedPicId (and Master-only gens)
    if (isMasterUser() && pendingAccountGenSyncs.size > 0) {
      await Promise.all(Array.from(pendingAccountGenSyncs.entries()).map(async ([uid, importedGens]) => {
        let baseAccGens = normalizeGensList(state.managedAccounts?.[uid]?.gens);
        if (!state.managedAccountsLoaded && !state.managedAccounts?.[uid]) {
          try {
            const snap = await get(ref(db, `userAccounts/${uid}/gens`));
            if (snap && snap.exists()) {
              baseAccGens = normalizeGensList(snap.val());
            }
          } catch (readErr) {
            console.warn('Skipped reading existing userAccounts/gens before merge:', readErr?.code || readErr?.message);
          }
        }
        const mergedAccGens = normalizeGensList([...baseAccGens, ...importedGens]);
        if (mergedAccGens.length > 0) {
          accountLinkUpdates[`userAccounts/${uid}/gens`] = mergedAccGens;
        }
      }));
    }

    const linkKeys = Object.keys(accountLinkUpdates);
    if (linkKeys.length > 0) {
      try {
        await update(ref(db), accountLinkUpdates);
        linkedCount = linkedUidsSet.size;
      } catch (linkErr) {
        console.warn('Secondary auto-link userAccounts skipped:', linkErr?.code || linkErr?.message);
      }
    }

    logAccountActivity({
      action: 'pic_bulk_import',
      category: 'pic',
      detail: `Import Bulk PIC: ${newCount} baru, ${updatedCount} diperbarui${linkedCount > 0 ? `, ${linkedCount} auto-link akun Member` : ''}`,
      target: state.picBulkSourceName || 'bulk'
    });

    closePicBulkModal();
    const summaryParts = [];
    if (newCount > 0) summaryParts.push(`${newCount} PIC baru ditambahkan`);
    if (updatedCount > 0) summaryParts.push(`${updatedCount} PIC diperbarui`);
    if (linkedCount > 0) summaryParts.push(`${linkedCount} tersinkron ke akun Member`);
    showToast(`Import Bulk berhasil: ${summaryParts.join(', ')}.`, 'success');
    renderAll();
  } catch (err) {
    handleWriteError(err, 'Gagal menyimpan hasil Import Bulk PIC ke database.');
  } finally {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = `Import ${rowsToImport.length} PIC`;
    }
  }
}

export {
  closePicBulkModal,
  openPicBulkModal,
  parsePicBulkMatrix,
  parsePicBulkTsvText,
  renderPicBulkModal,
  savePicBulkImport
};
