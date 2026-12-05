import {
  db,
  push,
  ref,
  update
} from './firebase.js';
import {
  hasPermission,
  logAccountActivity
} from './permissions.js';
import {
  renderDraftRundownRows
} from './room-detail.js';
import { state } from './state.js';
import {
  addMinutesToHHMM,
  closeModal,
  ensureSheetJsLoaded,
  escapeHtml,
  fetchWithTimeout,
  formatHHMM,
  getSortedItems,
  handleWriteError,
  openModal,
  pad2,
  parseDelimitedMatrix,
  requirePermission,
  showToast
} from './utils.js';
import {
  bindDropzone,
  icon
} from './ui-kit.js';

// ==================== SMART RUNDOWN IMPORTER (AI PROXY + EXCEL/CSV + PASTE) ====================
try { localStorage.removeItem('rundown_admin_gemini_key_fallback'); } catch (_) {}

const AI_PROVIDER_KEY = 'rundown_ai_provider';
const AI_PROXY_URL_KEY = 'rundown_ai_proxy_url';
const DEFAULT_VERCEL_AI_PROXY_URL = 'https://camvis-apps.vercel.app/api/ai-parse';

let importListenersBound = false;

function getAiProxyUrl() {
  try {
    const custom = (localStorage.getItem(AI_PROXY_URL_KEY) || '').trim();
    if (custom && (/^https?:\/\//i.test(custom) || custom.startsWith('/'))) {
      return custom;
    }
  } catch (_) {}
  if (typeof window !== 'undefined' && /\.vercel\.app$/i.test(window.location.hostname)) {
    return '/api/ai-parse';
  }
  return DEFAULT_VERCEL_AI_PROXY_URL;
}

function getSelectedAiProvider() {
  try {
    const stored = localStorage.getItem(AI_PROVIDER_KEY) || 'auto';
    return ['auto', 'google', 'helipod'].includes(stored) ? stored : 'auto';
  } catch (_) {
    return 'auto';
  }
}

function updateAiProxyStatusUI() {
  const pill = document.getElementById('import-ai-status-pill');
  const hint = document.getElementById('import-apikey-hint');
  const urlInput = document.getElementById('import-proxy-url-input');
  const toggleBtn = document.getElementById('btn-toggle-apikey');
  const panel = document.getElementById('import-apikey-panel');
  const canManageProxy = hasPermission('adminSecretsWrite');

  if (toggleBtn) toggleBtn.classList.toggle('d-none', !canManageProxy);
  if (panel && !canManageProxy) panel.classList.add('d-none');

  if (urlInput && !urlInput.value) {
    let custom = '';
    try { custom = localStorage.getItem(AI_PROXY_URL_KEY) || ''; } catch (_) {}
    urlInput.value = custom;
    urlInput.placeholder = getAiProxyUrl();
  }

  if (!pill) return;

  if (!state.aiProxyChecked) {
    pill.textContent = 'CEK AI PROXY...';
    pill.className = 'px-2 py-0.5 rounded font-mono text-[10px] font-bold uppercase tracking-wide bg-slate-500/20 text-slate-300 border border-slate-500/40';
    if (hint) hint.textContent = 'Memeriksa ketersediaan layanan AI Proxy aman di server Vercel...';
    return;
  }

  if (state.aiProxyConfigured) {
    const activeProviders = [];
    if (state.aiProxyProviders?.google) activeProviders.push('Google Gemini');
    if (state.aiProxyProviders?.helipod) activeProviders.push('Helipod');
    const provLabel = activeProviders.length > 0 ? activeProviders.join(' + ') : 'AI Proxy';
    pill.textContent = 'AI PROXY READY';
    pill.className = 'px-2 py-0.5 rounded font-mono text-[10px] font-bold uppercase tracking-wide bg-emerald-500/20 text-emerald-300 border border-emerald-500/40';
    if (hint) {
      hint.textContent = `Status: AI Proxy aktif (${provLabel}). API Key tersimpan aman di server Vercel — tidak pernah dikirim ke browser.`;
    }
  } else {
    pill.textContent = state.aiProxyError ? 'PROXY BELUM SIAP' : 'AI KEY BELUM DISET';
    pill.className = 'px-2 py-0.5 rounded font-mono text-[10px] font-bold uppercase tracking-wide bg-orange-500/15 text-orange-300 border border-orange-500/40';
    if (hint) {
      hint.textContent = state.aiProxyError
        ? `Status: ${state.aiProxyError} Import Excel/CSV & Copy-Paste tetap berjalan normal tanpa AI Proxy.`
        : 'Status: AI Proxy aktif, tetapi Environment Variable GEMINI_API_KEY di Vercel belum diisi.';
    }
  }
}

async function checkAiProxyStatus() {
  state.aiProxyChecked = false;
  state.aiProxyConfigured = false;
  state.aiProxyProviders = { google: false, helipod: false };
  state.aiProxyError = '';
  updateAiProxyStatusUI();

  if (!state.user || !hasPermission('roomsWrite')) {
    state.aiProxyChecked = true;
    state.aiProxyError = 'Akun tidak memiliki izin menggunakan AI Importer.';
    updateAiProxyStatusUI();
    return;
  }

  try {
    const idToken = await state.user.getIdToken();
    const resp = await fetchWithTimeout(
      getAiProxyUrl(),
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${idToken}` }
      },
      9000
    );
    const data = await resp.json().catch(() => ({}));
    if (resp.ok) {
      state.aiProxyConfigured = Boolean(data?.configured);
      state.aiProxyProviders = {
        google: Boolean(data?.providers?.google),
        helipod: Boolean(data?.providers?.helipod)
      };
    } else {
      state.aiProxyError = data?.error || `Server Proxy mengembalikan HTTP ${resp.status}.`;
    }
  } catch (err) {
    state.aiProxyError = err?.name === 'AbortError'
      ? 'Koneksi ke server AI Proxy timeout.'
      : 'Tidak dapat terhubung ke server AI Proxy (pastikan Vercel deployment aktif).';
  } finally {
    state.aiProxyChecked = true;
    updateAiProxyStatusUI();
  }
}

async function saveAiProxySettings() {
  if (!requirePermission('adminSecretsWrite', 'Akun Anda tidak memiliki izin untuk mengubah pengaturan AI Proxy.')) return;
  const input = document.getElementById('import-proxy-url-input');
  const url = (input?.value || '').trim();
  if (!url) {
    await resetAiProxySettings();
    return;
  }
  if (!/^https:\/\/.+/i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(url) && !url.startsWith('/')) {
    showToast('URL AI Proxy harus diawali https:// (atau /api/... jika satu domain Vercel).', 'warning');
    return;
  }
  try { localStorage.setItem(AI_PROXY_URL_KEY, url); } catch (_) {}
  logAccountActivity({
    action: 'proxy_url_update',
    category: 'secret',
    detail: 'Memperbarui endpoint AI Proxy kustom pada browser admin',
    target: url.slice(0, 100)
  });
  showToast('Endpoint AI Proxy disimpan. Memeriksa koneksi...', 'info');
  await checkAiProxyStatus();
}

async function resetAiProxySettings() {
  if (!requirePermission('adminSecretsWrite', 'Akun Anda tidak memiliki izin untuk mengubah pengaturan AI Proxy.')) return;
  try { localStorage.removeItem(AI_PROXY_URL_KEY); } catch (_) {}
  const input = document.getElementById('import-proxy-url-input');
  if (input) input.value = '';
  showToast('Endpoint AI Proxy dikembalikan ke default.', 'info');
  await checkAiProxyStatus();
}

// ---- Time & Table Normalization Helpers ----
function normalizeTimeHHMM(raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  if (typeof raw === 'number' && !Number.isNaN(raw)) {
    const frac = raw >= 1 ? raw % 1 : raw;
    const totalMin = Math.round(frac * 24 * 60) % 1440;
    if (totalMin >= 0) {
      return `${pad2(Math.floor(totalMin / 60))}:${pad2(totalMin % 60)}`;
    }
  }
  const str = String(raw).trim();
  const match = str.match(/\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/);
  if (match) {
    return `${pad2(Number(match[1]))}:${pad2(Number(match[2]))}`;
  }
  return '';
}

function extractTimeRange(raw) {
  if (raw === null || raw === undefined) return { start: '', end: '' };
  if (typeof raw === 'number') return { start: normalizeTimeHHMM(raw), end: '' };
  const str = String(raw).trim();
  const matches = [...str.matchAll(/\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/g)];
  if (matches.length >= 2) {
    return {
      start: `${pad2(Number(matches[0][1]))}:${pad2(Number(matches[0][2]))}`,
      end: `${pad2(Number(matches[1][1]))}:${pad2(Number(matches[1][2]))}`
    };
  }
  if (matches.length === 1) {
    return { start: `${pad2(Number(matches[0][1]))}:${pad2(Number(matches[0][2]))}`, end: '' };
  }
  return { start: '', end: '' };
}

function diffMinutesHHMM(startHHMM, endHHMM) {
  if (!startHHMM || !endHHMM) return 0;
  const [sh, sm] = startHHMM.split(':').map(Number);
  const [eh, em] = endHHMM.split(':').map(Number);
  let diff = (eh * 60 + em) - (sh * 60 + sm);
  if (diff <= 0) diff += 1440;
  return diff > 0 && diff <= 1440 ? diff : 0;
}

function parseDurationMinutes(raw) {
  if (raw === null || raw === undefined || raw === '') return 0;
  if (typeof raw === 'number' && !Number.isNaN(raw)) {
    return Math.round(raw);
  }
  const str = String(raw).trim().toLowerCase();
  const jamMatch = str.match(/(\d+(?:[.,]\d+)?)\s*(?:jam|hr|hour)/);
  const minMatch = str.match(/(\d+)\s*(?:menit|mnt|min|')/);
  if (jamMatch) {
    const hrs = parseFloat(jamMatch[1].replace(',', '.'));
    const extraMin = minMatch ? parseInt(minMatch[1], 10) : 0;
    return Math.round(hrs * 60) + extraMin;
  }
  const numMatch = str.match(/\d+/);
  return numMatch ? parseInt(numMatch[0], 10) : 0;
}

// ---- Smart Matrix Parser for Excel (.xlsx/.xls), CSV, and Copy-Pasted Google Sheets ----
function parseTableMatrixToItems(matrix) {
  if (!Array.isArray(matrix) || matrix.length === 0) return [];

  let headerIdx = -1;
  const colMap = { start: -1, end: -1, duration: -1, title: -1, pic: -1, location: -1, notes: -1 };

  for (let r = 0; r < Math.min(matrix.length, 10); r++) {
    const row = matrix[r] || [];
    const lowerCells = row.map((c) => String(c ?? '').trim().toLowerCase());
    const score = lowerCells.filter((c) =>
      /^(jam|waktu|time|mulai|start|durasi|duration|acara|sesi|agenda|kegiatan|program|pic|pj|penanggung|narasumber|lokasi|tempat|venue|catatan|keterangan|notes)/.test(c)
    ).length;

    if (score >= 2) {
      headerIdx = r;
      lowerCells.forEach((cell, cIdx) => {
        if (!cell) return;
        if (/^(jam|waktu|time|mulai|start)/.test(cell) && colMap.start === -1) {
          colMap.start = cIdx;
        } else if (/^(selesai|end|akhir)/.test(cell) && colMap.end === -1) {
          colMap.end = cIdx;
        } else if (/^(durasi|duration|menit|mnt)/.test(cell) && colMap.duration === -1) {
          colMap.duration = cIdx;
        } else if (/^(acara|sesi|agenda|kegiatan|program|nama sesi|rundown|aktivitas)/.test(cell) && colMap.title === -1) {
          colMap.title = cIdx;
        } else if (/^(pic|pj|penanggung|narasumber|speaker|mc|pengisi)/.test(cell) && colMap.pic === -1) {
          colMap.pic = cIdx;
        } else if (/^(lokasi|tempat|venue|ruang)/.test(cell) && colMap.location === -1) {
          colMap.location = cIdx;
        } else if (/^(catatan|keterangan|notes|note|cue|teknis)/.test(cell) && colMap.notes === -1) {
          colMap.notes = cIdx;
        }
      });

      if (colMap.start >= 0 && colMap.end === -1) {
        const nextHeader = lowerCells[colMap.start + 1] || '';
        const nextIsSameMergedOrBlank = nextHeader === '' || nextHeader === lowerCells[colMap.start];
        if (nextIsSameMergedOrBlank) {
          for (let probe = r + 1; probe < Math.min(matrix.length, r + 5); probe++) {
            const probeVal = (matrix[probe] || [])[colMap.start + 1];
            if (normalizeTimeHHMM(probeVal)) {
              colMap.end = colMap.start + 1;
              break;
            }
          }
        }
      }
      break;
    }
  }

  const startRow = headerIdx >= 0 ? headerIdx + 1 : 0;
  const parsed = [];

  for (let r = startRow; r < matrix.length; r++) {
    const row = matrix[r] || [];
    const nonEmpty = row.filter((c) => String(c ?? '').trim() !== '');
    if (nonEmpty.length === 0) continue;

    let startTime = '';
    let endTime = '';
    let duration = 0;
    let title = '';
    let pic = '';
    const notesParts = [];

    if (headerIdx >= 0) {
      if (colMap.start >= 0) {
        const rng = extractTimeRange(row[colMap.start]);
        startTime = rng.start;
        if (rng.end) endTime = rng.end;
      }
      if (!endTime && colMap.end >= 0) {
        endTime = normalizeTimeHHMM(row[colMap.end]);
      }
      if (colMap.duration >= 0) {
        duration = parseDurationMinutes(row[colMap.duration]);
      }
      if (colMap.title >= 0) {
        title = String(row[colMap.title] ?? '').trim().replace(/\r?\n+/g, ' / ');
      }
      if (colMap.pic >= 0) {
        pic = String(row[colMap.pic] ?? '').trim().replace(/\r?\n+/g, ', ');
      }
      if (colMap.location >= 0) {
        const loc = String(row[colMap.location] ?? '').trim();
        if (loc) notesParts.push(`Lokasi: ${loc}`);
      }
      if (colMap.notes >= 0) {
        const nt = String(row[colMap.notes] ?? '').trim();
        if (nt) notesParts.push(nt);
      }
    } else {
      const times = [];
      const texts = [];
      row.forEach((cell) => {
        const rng = extractTimeRange(cell);
        if (rng.start) {
          times.push(rng.start);
          if (rng.end) times.push(rng.end);
        } else if (!duration && /^\s*\d{1,3}\s*(?:mnt|menit|min|')?\s*$/i.test(String(cell ?? ''))) {
          duration = parseDurationMinutes(cell);
        } else {
          const t = String(cell ?? '').trim();
          if (t) texts.push(t);
        }
      });
      startTime = times[0] || '';
      endTime = times[1] || '';
      title = texts[0] || '';
      pic = texts[1] || '';
      if (texts.length > 2) notesParts.push(texts.slice(2).join(' • '));
    }

    if (!title) continue;

    if (!duration && startTime && endTime) {
      duration = diffMinutesHHMM(startTime, endTime);
    }
    if (!duration || duration < 1) duration = 15;

    if (!startTime && parsed.length > 0) {
      const prev = parsed[parsed.length - 1];
      startTime = addMinutesToHHMM(prev.startTime, prev.duration) || '09:00';
    } else if (!startTime) {
      startTime = '09:00';
    }

    parsed.push({
      startTime,
      duration,
      title,
      pic: pic || '-',
      notes: notesParts.join(' • '),
      hardTime: false
    });
  }

  return parsed;
}

async function parseSpreadsheetFile(file) {
  if (typeof window.XLSX === 'undefined') {
    setImportLoading(true, 'Memuat library Excel...');
  }
  const xlsxLib = await ensureSheetJsLoaded();
  const buffer = await file.arrayBuffer();
  const workbook = xlsxLib.read(buffer, { type: 'array' });
  const firstSheetName = workbook.SheetNames[0];
  const ws = workbook.Sheets[firstSheetName];
  const matrix = xlsxLib.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });

  if (Array.isArray(ws['!merges'])) {
    ws['!merges'].forEach((merge) => {
      const topVal = matrix[merge.s.r]?.[merge.s.c];
      if (topVal === undefined || topVal === '') return;
      for (let r = merge.s.r; r <= merge.e.r; r++) {
        if (!matrix[r]) matrix[r] = [];
        for (let c = merge.s.c; c <= merge.e.c; c++) {
          if (r === merge.s.r && c === merge.s.c) continue;
          if (matrix[r][c] === '' || matrix[r][c] === undefined) {
            matrix[r][c] = topVal;
          }
        }
      }
    });
  }

  return parseTableMatrixToItems(matrix);
}

// ---- Image Compression & Secure Vercel AI Proxy Client ----
function prepareFileForGemini(file) {
  return new Promise((resolve, reject) => {
    if (file.type === 'application/pdf') {
      const reader = new FileReader();
      reader.onload = () => {
        const base64 = String(reader.result).split(',')[1];
        resolve({ mimeType: 'application/pdf', data: base64 });
      };
      reader.onerror = () => reject(new Error('Gagal membaca file PDF.'));
      reader.readAsDataURL(file);
      return;
    }

    const img = new Image();
    const objUrl = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(objUrl);
      const maxDim = 1800;
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        if (width >= height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.88);
      resolve({ mimeType: 'image/jpeg', data: dataUrl.split(',')[1] });
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      reject(new Error('Gagal memuat gambar. Pastikan file berupa JPG, PNG, atau WEBP yang valid.'));
    };
    img.src = objUrl;
  });
}

async function parseWithGeminiAI(file) {
  if (!state.user) {
    throw new Error('Silakan login terlebih dahulu untuk menggunakan fitur scan AI.');
  }
  const inlinePart = await prepareFileForGemini(file);
  const idToken = await state.user.getIdToken();
  const provider = getSelectedAiProvider();
  const proxyUrl = getAiProxyUrl();

  let resp;
  try {
    resp = await fetchWithTimeout(
      proxyUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`
        },
        body: JSON.stringify({
          mimeType: inlinePart.mimeType,
          data: inlinePart.data,
          provider
        })
      },
      65000
    );
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error('Permintaan ke AI Proxy melebihi batas waktu (timeout). Coba foto yang lebih ringkas.');
    }
    throw new Error(`Tidak dapat terhubung ke server AI Proxy (${proxyUrl}). Pastikan Vercel sudah dideploy atau upload Excel/CSV.`);
  }

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    if (resp.status === 503 && hasPermission('adminSecretsWrite')) {
      document.getElementById('import-apikey-panel')?.classList.remove('d-none');
    }
    throw new Error(data?.error || `AI Proxy mengembalikan error HTTP ${resp.status}.`);
  }

  return Array.isArray(data?.items) ? data.items : [];
}

// ---- Modal Import UI & State Control ----
function setImportError(msg) {
  const el = document.getElementById('import-error');
  if (!el) return;
  if (msg) {
    el.textContent = msg;
    el.classList.remove('d-none');
  } else {
    el.textContent = '';
    el.classList.add('d-none');
  }
}

function setImportLoading(isLoading, text = 'AI sedang membaca tabel rundown...') {
  const el = document.getElementById('import-loading');
  const txtEl = document.getElementById('import-loading-text');
  if (txtEl) txtEl.textContent = text;
  if (el) el.classList.toggle('d-none', !isLoading);
  const runBtn = document.getElementById('btn-run-ai-parse');
  if (runBtn) runBtn.disabled = isLoading;
}

function resetImportModalState() {
  if (state.importPendingFile?.previewUrl) {
    URL.revokeObjectURL(state.importPendingFile.previewUrl);
  }
  state.importPendingFile = null;
  state.importItems = [];
  const fileIn = document.getElementById('import-file-input');
  if (fileIn) fileIn.value = '';
  document.getElementById('import-dropzone-empty')?.classList.remove('d-none');
  document.getElementById('import-selected-preview')?.classList.add('d-none');
  document.getElementById('import-image-thumb')?.classList.add('d-none');
  document.getElementById('import-preview-section')?.classList.add('d-none');
  const applyBtn = document.getElementById('btn-apply-import');
  if (applyBtn) applyBtn.disabled = true;
  setImportError('');
  setImportLoading(false);
}

function openImportModal(target = 'room') {
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengimpor rundown.')) return;
  initImportModalListeners();
  state.importTarget = target;
  resetImportModalState();
  checkAiProxyStatus().catch(() => {});
  const applyBtn = document.getElementById('btn-apply-import');
  if (applyBtn) {
    applyBtn.textContent =
      target === 'draft' ? 'Masukkan ke Tabel Rundown Awal' : 'Simpan ke Rundown Ruangan';
  }
  openModal('modal-import');
  ensureSheetJsLoaded().catch(() => {});
  setTimeout(() => document.getElementById('import-dropzone')?.focus(), 40);
}

function renderImportPreviewRows() {
  const section = document.getElementById('import-preview-section');
  const tbody = document.getElementById('import-preview-tbody');
  const countBadge = document.getElementById('import-preview-count');
  const applyBtn = document.getElementById('btn-apply-import');
  if (!section || !tbody || !countBadge || !applyBtn) return;

  countBadge.textContent = `${state.importItems.length} sesi`;
  applyBtn.disabled = state.importItems.length === 0;

  if (state.importItems.length === 0) {
    section.classList.add('d-none');
    tbody.innerHTML = '';
    return;
  }

  section.classList.remove('d-none');
  tbody.innerHTML = state.importItems.map((row, idx) => {
    const endTime = addMinutesToHHMM(row.startTime, row.duration);
    return `
      <tr class="align-top">
        <td class="py-2.5 px-2.5 text-center font-mono text-slate-400 font-bold pt-3.5">${idx + 1}</td>
        <td class="py-2 px-2">
          <input type="time" data-import-idx="${idx}" data-import-field="startTime" value="${escapeHtml(row.startTime)}" class="w-full px-2 py-1.5 rounded bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs text-white font-mono" />
          <div class="text-[10px] font-mono text-slate-500 mt-0.5">&ndash; ${escapeHtml(endTime || '--:--')}</div>
        </td>
        <td class="py-2 px-2">
          <input type="number" min="1" max="1440" data-import-idx="${idx}" data-import-field="duration" value="${escapeHtml(row.duration)}" class="w-full px-2 py-1.5 rounded bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs text-white font-mono" />
        </td>
        <td class="py-2 px-2">
          <input type="text" data-import-idx="${idx}" data-import-field="title" value="${escapeHtml(row.title)}" placeholder="Nama sesi..." class="w-full px-2.5 py-1.5 rounded bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs text-white" />
        </td>
        <td class="py-2 px-2">
          <input type="text" data-import-idx="${idx}" data-import-field="pic" value="${escapeHtml(row.pic)}" placeholder="PIC..." class="w-full px-2.5 py-1.5 rounded bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs text-white" />
        </td>
        <td class="py-2 px-2">
          <input type="text" data-import-idx="${idx}" data-import-field="notes" value="${escapeHtml(row.notes)}" placeholder="Opsional..." class="w-full px-2.5 py-1.5 rounded bg-surface border border-line-strong focus:border-brand focus:outline-none text-xs text-white" />
        </td>
        <td class="py-2.5 px-2 text-center">
          <label class="inline-flex flex-col items-center gap-1 cursor-pointer select-none">
            <input type="checkbox" data-import-idx="${idx}" data-import-field="hardTime" ${row.hardTime ? 'checked' : ''} class="w-4 h-4 rounded accent-orange-500 cursor-pointer" />
            ${row.hardTime ? `<span class="px-1 py-0.5 rounded bg-orange-500/20 text-orange-300 border border-orange-500/40 font-mono text-[9px] font-bold">FIXED</span>` : `<span class="text-[10px] text-slate-500">Auto</span>`}
          </label>
        </td>
        <td class="py-2.5 px-2 text-center">
          <button type="button" data-action="remove-import-row" data-import-idx="${idx}" class="p-1.5 rounded bg-elevated hover:bg-red-900 hover:text-red-200 text-slate-400 border border-line transition-colors" title="Hapus Baris">
            ${icon('close', 'w-3.5 h-3.5')}
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

async function handleSelectedImportFile(file, autoRun = false) {
  if (!file) return;
  initImportModalListeners();
  setImportError('');

  const ext = (file.name || '').split('.').pop().toLowerCase();
  const isExcelOrCsv = ['xlsx', 'xls', 'csv'].includes(ext) ||
    ['text/csv', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'].includes(file.type);
  const isImage = file.type.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp'].includes(ext);
  const isPdf = file.type === 'application/pdf' || ext === 'pdf';

  if (!isExcelOrCsv && !isImage && !isPdf) {
    setImportError('Format file tidak didukung. Gunakan foto (JPG, PNG, WEBP), PDF, atau Excel/CSV (.xlsx, .xls, .csv).');
    return;
  }

  if (state.importPendingFile?.previewUrl) {
    URL.revokeObjectURL(state.importPendingFile.previewUrl);
  }

  const previewUrl = isImage ? URL.createObjectURL(file) : null;
  state.importPendingFile = {
    file,
    kind: isExcelOrCsv ? 'spreadsheet' : (isPdf ? 'pdf' : 'image'),
    previewUrl
  };

  document.getElementById('import-dropzone-empty').classList.add('d-none');
  document.getElementById('import-selected-preview').classList.remove('d-none');

  const thumb = document.getElementById('import-image-thumb');
  if (isImage && previewUrl) {
    thumb.src = previewUrl;
    thumb.classList.remove('d-none');
  } else {
    thumb.classList.add('d-none');
  }

  const sizeKB = Math.max(1, Math.round(file.size / 1024));
  document.getElementById('import-file-badge').textContent = `${file.name || 'Screenshot Pasted'} (${sizeKB} KB)`;

  const runBtn = document.getElementById('btn-run-ai-parse');
  if (isExcelOrCsv) {
    runBtn.classList.add('d-none');
    setImportLoading(true, 'Membaca file Excel / CSV...');
    try {
      const items = await parseSpreadsheetFile(file);
      if (items.length === 0) {
        setImportError('Tidak ada baris rundown yang terbaca di file ini. Pastikan ada kolom Jam dan Nama Acara/Sesi.');
      } else {
        state.importItems = items;
        renderImportPreviewRows();
        showToast(`${items.length} sesi berhasil dibaca dari file spreadsheet!`, 'success');
      }
    } catch (err) {
      setImportError(err.message || 'Gagal membaca file Excel/CSV.');
    } finally {
      setImportLoading(false);
    }
    return;
  }

  runBtn.classList.remove('d-none');
  if (autoRun && state.aiProxyConfigured) {
    await runAiImportParse();
  }
}

async function runAiImportParse() {
  if (!state.importPendingFile) return;
  setImportError('');
  setImportLoading(true, 'AI sedang membaca tabel rundown melalui proxy aman...');
  try {
    const items = await parseWithGeminiAI(state.importPendingFile.file);
    if (items.length === 0) {
      setImportError('AI tidak menemukan data rundown di gambar ini. Pastikan foto jelas, tidak terpotong, dan berisi kolom Jam & Nama Sesi.');
    } else {
      state.importItems = items;
      renderImportPreviewRows();
      showToast(`AI berhasil membaca ${items.length} sesi rundown! Silakan periksa sebelum disimpan.`, 'success');
    }
  } catch (err) {
    setImportError(err.message || 'Gagal membaca rundown dengan AI.');
  } finally {
    setImportLoading(false);
  }
}

async function applyImportedItems() {
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengimpor rundown.') || state.importItems.length === 0) return;

  const cleaned = [];
  for (let i = 0; i < state.importItems.length; i++) {
    const r = state.importItems[i];
    const title = (r.title || '').trim();
    if (!r.startTime || !title) {
      showToast(`Lengkapi Jam Mulai dan Nama Sesi pada baris #${i + 1}.`, 'warning');
      return;
    }
    cleaned.push({
      startTime: r.startTime,
      duration: Math.max(1, parseInt(r.duration, 10) || 15),
      title,
      pic: (r.pic || '-').trim() || '-',
      notes: (r.notes || '').trim(),
      hardTime: Boolean(r.hardTime)
    });
  }

  if (state.importTarget === 'draft') {
    const onlyBlankStarter =
      state.draftItems.length === 1 &&
      !(state.draftItems[0].title || '').trim() &&
      !(state.draftItems[0].pic || '').trim();
    if (onlyBlankStarter) {
      state.draftItems = cleaned;
    } else {
      state.draftItems = state.draftItems.concat(cleaned);
    }
    renderDraftRundownRows();
    closeModal('modal-import');
    showToast(`${cleaned.length} sesi dimasukkan ke Daftar Rundown Awal.`, 'success');
    return;
  }

  const roomId = state.selectedRoomId;
  const room = state.rooms[roomId];
  if (!room) return;

  const existingItems = getSortedItems(room);
  const startOrder = existingItems.length;
  const updates = {};

  cleaned.forEach((r, idx) => {
    const newItemRef = push(ref(db, `rooms/${roomId}/items`));
    updates[`rooms/${roomId}/items/${newItemRef.key}`] = {
      id: newItemRef.key,
      order: startOrder + idx,
      startTime: r.startTime,
      duration: r.duration,
      title: r.title,
      pic: r.pic,
      notes: r.notes,
      hardTime: r.hardTime,
      cueState: 'pending'
    };
  });

  try {
    await update(ref(db), updates);
    closeModal('modal-import');
    showToast(`${cleaned.length} sesi berhasil ditambahkan ke rundown ruangan!`, 'success');
  } catch (err) {
    handleWriteError(err, 'Gagal menyimpan hasil import ke server.');
  }
}

function handleImportPaste(e, extractClipboardImageFn) {
  const modalEl = document.getElementById('modal-import');
  if (!modalEl || modalEl.classList.contains('d-none')) return false;
  const activeTag = document.activeElement?.tagName;
  if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return false;

  const pastedImportImg = typeof extractClipboardImageFn === 'function'
    ? extractClipboardImageFn(e.clipboardData, 'screenshot-rundown')
    : null;
  if (pastedImportImg) {
    e.preventDefault();
    handleSelectedImportFile(pastedImportImg, true);
    return true;
  }

  const text = e.clipboardData?.getData('text/plain') || '';
  if (text.includes('\t') && text.includes('\n')) {
    e.preventDefault();
    const matrix = parseDelimitedMatrix(text, '\t');
    const parsed = parseTableMatrixToItems(matrix);
    if (parsed.length > 0) {
      setImportError('');
      state.importItems = parsed;
      renderImportPreviewRows();
      showToast(`${parsed.length} sesi terbaca dari hasil copy-paste Sheets/Excel!`, 'success');
    } else {
      setImportError('Teks tabel yang di-paste belum terbaca sebagai rundown. Pastikan menyertakan kolom Jam dan Nama Sesi.');
    }
    return true;
  }
  return false;
}

function initImportModalListeners() {
  if (importListenersBound) return;
  importListenersBound = true;

  document.getElementById('btn-toggle-apikey')?.addEventListener('click', () => {
    if (!requirePermission('adminSecretsWrite', 'Akun Anda tidak memiliki izin untuk mengelola pengaturan AI Proxy.')) return;
    document.getElementById('import-apikey-panel')?.classList.toggle('d-none');
  });

  const providerSel = document.getElementById('import-ai-provider');
  if (providerSel) {
    providerSel.value = getSelectedAiProvider();
    providerSel.addEventListener('change', () => {
      try { localStorage.setItem(AI_PROVIDER_KEY, providerSel.value); } catch (_) {}
    });
  }

  document.getElementById('btn-save-apikey')?.addEventListener('click', saveAiProxySettings);
  document.getElementById('btn-clear-apikey')?.addEventListener('click', resetAiProxySettings);
  document.getElementById('btn-run-ai-parse')?.addEventListener('click', runAiImportParse);
  document.getElementById('btn-apply-import')?.addEventListener('click', applyImportedItems);

  document.getElementById('btn-import-add-row')?.addEventListener('click', () => {
    const last = state.importItems[state.importItems.length - 1];
    const nextStart = last ? (addMinutesToHHMM(last.startTime, last.duration) || '09:00') : formatHHMM(new Date());
    state.importItems.push({ startTime: nextStart, duration: 15, title: '', pic: '-', notes: '', hardTime: false });
    renderImportPreviewRows();
  });

  const importDropzone = document.getElementById('import-dropzone');
  const importFileInput = document.getElementById('import-file-input');
  bindDropzone(importDropzone, importFileInput, (f) => handleSelectedImportFile(f, false), {
    dragClasses: ['border-brand', 'bg-brand/10'],
    ignoreInnerInteractive: true
  });

  document.getElementById('btn-change-import-file')?.addEventListener('click', () => {
    importFileInput?.click();
  });

  const tbody = document.getElementById('import-preview-tbody');
  tbody?.addEventListener('input', (e) => {
    const target = e.target;
    const idx = Number(target.dataset.importIdx);
    const field = target.dataset.importField;
    if (Number.isNaN(idx) || !field || !state.importItems[idx]) return;
    if (field === 'duration') {
      state.importItems[idx].duration = Math.max(1, parseInt(target.value, 10) || 1);
    } else if (field !== 'hardTime') {
      state.importItems[idx][field] = target.value;
    }
  });

  tbody?.addEventListener('change', (e) => {
    const target = e.target;
    const idx = Number(target.dataset.importIdx);
    const field = target.dataset.importField;
    if (Number.isNaN(idx) || !field || !state.importItems[idx]) return;
    if (field === 'hardTime') {
      state.importItems[idx].hardTime = target.checked;
      renderImportPreviewRows();
    } else if (field === 'startTime' || field === 'duration') {
      if (field === 'duration') {
        state.importItems[idx].duration = Math.max(1, parseInt(target.value, 10) || 1);
      } else {
        state.importItems[idx].startTime = target.value;
      }
      for (let i = idx + 1; i < state.importItems.length; i++) {
        if (state.importItems[i].hardTime) break;
        const prev = state.importItems[i - 1];
        const nextStart = addMinutesToHHMM(prev.startTime, prev.duration);
        if (nextStart) state.importItems[i].startTime = nextStart;
      }
      renderImportPreviewRows();
    }
  });
}

export {
  checkAiProxyStatus,
  getAiProxyUrl,
  handleImportPaste,
  initImportModalListeners,
  openImportModal,
  parseTableMatrixToItems,
  renderImportPreviewRows
};
