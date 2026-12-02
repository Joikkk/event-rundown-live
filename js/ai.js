import {
  openPicCropModal
} from './cropper.js';
import {
  db,
  get,
  push,
  ref,
  remove,
  set,
  update
} from './firebase.js';
import {
  hasPermission,
  logAccountActivity
} from './permissions.js';
import {
  parsePicBulkMatrix,
  parsePicBulkTsvText,
  renderPicBulkModal
} from './pic-import.js';
import {
  syncPicDraftFromDom
} from './pic.js';
import {
  renderDraftRundownRows
} from './room-detail.js';
import {
  state
} from './state.js';
import {
  addMinutesToHHMM,
  closeModal,
  ensureSheetJsLoaded,
  escapeHtml,
  formatHHMM,
  getSortedItems,
  handleWriteError,
  openModal,
  pad2,
  requirePermission,
  showToast
} from './utils.js';

// ==================== 12. SMART RUNDOWN IMPORTER (AI VISION + EXCEL/CSV + PASTE) ====================
// One-time cleanup of legacy localStorage Gemini key fallback (key is now memory + /adminSecrets only)
try { localStorage.removeItem('rundown_admin_gemini_key_fallback'); } catch (_) {}

function updateApiKeyStatusUI() {
  const pill = document.getElementById('import-ai-status-pill');
  const hint = document.getElementById('import-apikey-hint');
  const input = document.getElementById('import-apikey-input');
  const toggleBtn = document.getElementById('btn-toggle-apikey');
  const panel = document.getElementById('import-apikey-panel');
  const canManageKey = hasPermission('adminSecretsWrite');
  if (toggleBtn) toggleBtn.classList.toggle('d-none', !canManageKey);
  if (panel && !canManageKey) panel.classList.add('d-none');
  if (!pill) return;
  if (state.geminiApiKey) {
    pill.textContent = 'AI READY';
    pill.className = 'px-2 py-0.5 rounded font-mono text-[10px] font-bold uppercase tracking-wide bg-emerald-500/20 text-emerald-300 border border-emerald-500/40';
    if (input && !input.value) input.placeholder = 'API Key tersimpan (masukkan key baru untuk mengganti)';
    if (hint) hint.textContent = 'Status: API Key aktif dan siap digunakan untuk scan foto / PDF.';
  } else {
    pill.textContent = 'API KEY BELUM DIISI';
    pill.className = 'px-2 py-0.5 rounded font-mono text-[10px] font-bold uppercase tracking-wide bg-orange-500/15 text-orange-300 border border-orange-500/40';
    if (input) input.placeholder = 'Tempel API Key Anda (AIzaSy..., hel_ai_..., sk-or-..., sk-...)';
    if (hint) hint.textContent = 'Status: Belum ada API Key. Diperlukan hanya untuk scan Foto/PDF (Excel/CSV tetap jalan tanpa API Key).';
  }
}

async function loadAdminGeminiApiKey() {
  state.geminiApiKey = '';
  if (!hasPermission('adminSecretsRead')) {
    updateApiKeyStatusUI();
    return;
  }
  try {
    const snap = await get(ref(db, 'adminSecrets/geminiApiKey'));
    const val = snap.val();
    if (val && typeof val === 'string') {
      state.geminiApiKey = val.trim();
    }
  } catch (err) {
    console.warn('Could not read /adminSecrets/geminiApiKey from Firebase:', err.code || err.message);
  }
  updateApiKeyStatusUI();
}

async function saveAdminGeminiApiKey() {
  if (!requirePermission('adminSecretsWrite', 'Akun Anda tidak memiliki izin untuk mengubah API Key.')) return;
  const input = document.getElementById('import-apikey-input');
  const key = (input.value || '').trim();
  if (!key) {
    showToast('Masukkan API Key terlebih dahulu.', 'warning');
    return;
  }
  try {
    await set(ref(db, 'adminSecrets/geminiApiKey'), key);
    state.geminiApiKey = key;
    input.value = '';
    updateApiKeyStatusUI();
    document.getElementById('import-apikey-panel').classList.add('d-none');
    logAccountActivity({
      action: 'secret_update',
      category: 'secret',
      detail: 'Memperbarui API Key AI di /adminSecrets',
      target: 'adminSecrets/geminiApiKey'
    });
    showToast('API Key berhasil disimpan aman di server.', 'success');
  } catch (err) {
    if (err && err.code === 'PERMISSION_DENIED') {
      showToast('Gagal menyimpan API Key: akun Anda tidak memiliki izin mengubah API Key.', 'error');
    } else {
      handleWriteError(err, 'Gagal menyimpan API Key ke server.');
    }
  }
}

async function clearAdminGeminiApiKey() {
  if (!requirePermission('adminSecretsWrite', 'Akun Anda tidak memiliki izin untuk menghapus API Key.')) return;
  try {
    await remove(ref(db, 'adminSecrets/geminiApiKey'));
    state.geminiApiKey = '';
    document.getElementById('import-apikey-input').value = '';
    updateApiKeyStatusUI();
    logAccountActivity({
      action: 'secret_delete',
      category: 'secret',
      detail: 'Menghapus API Key AI dari /adminSecrets',
      target: 'adminSecrets/geminiApiKey'
    });
    showToast('API Key dihapus dari server.', 'info');
  } catch (err) {
    if (err && err.code === 'PERMISSION_DENIED') {
      showToast('Gagal menghapus API Key: akun Anda tidak memiliki izin mengubah /adminSecrets.', 'error');
    } else {
      handleWriteError(err, 'Gagal menghapus API Key.');
    }
  }
}

// ---- Time & Table Normalization Helpers ----
function normalizeTimeHHMM(raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  // Excel numeric time fraction (0.0 to 1.0, or datetime > 1)
  if (typeof raw === 'number' && !Number.isNaN(raw)) {
    const frac = raw >= 1 ? raw % 1 : raw;
    const totalMin = Math.round(frac * 24 * 60) % 1440;
    if (totalMin >= 0) {
      return `${pad2(Math.floor(totalMin / 60))}:${pad2(totalMin % 60)}`;
    }
  }
  const str = String(raw).trim();
  // Match first HH:mm or HH.mm (e.g. "08.00", "8:30", "08.00 WIB", "08.00 - 09.00")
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
  // Handle "1 jam 30 menit" or "1.5 jam"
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

  // 1. Find header row (if present)
  let headerIdx = -1;
  const colMap = { start: -1, end: -1, duration: -1, title: -1, pic: -1, location: -1, notes: -1 };

  for (let r = 0; r < Math.min(matrix.length, 10); r++) {
    const row = matrix[r] || [];
    const lowerCells = row.map(c => String(c ?? '').trim().toLowerCase());
    const score = lowerCells.filter(c =>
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

      // Handle merged "JAM" spanning 2 columns (start in colMap.start, end in colMap.start + 1)
      if (colMap.start >= 0 && colMap.end === -1) {
        const nextHeader = lowerCells[colMap.start + 1] || '';
        const nextIsSameMergedOrBlank = nextHeader === '' || nextHeader === lowerCells[colMap.start];
        if (nextIsSameMergedOrBlank) {
          // Verify data rows have a time in colMap.start + 1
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
    const nonEmpty = row.filter(c => String(c ?? '').trim() !== '');
    if (nonEmpty.length === 0) continue; // skip blank separator rows

    let startTime = '';
    let endTime = '';
    let duration = 0;
    let title = '';
    let pic = '';
    let notesParts = [];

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
      // Heuristic fallback when headerless rows are pasted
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

    // Skip rows that have neither a valid time nor a session title
    if (!title && !startTime) continue;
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

  // Expand merged cells so values like merged LOKASI ("LH") propagate to every spanned row
  if (Array.isArray(ws['!merges'])) {
    ws['!merges'].forEach((merge) => {
      const topVal = matrix[merge.s.r]?.[merge.s.c];
      if (topVal === undefined || topVal === '') return;
      for (let r = merge.s.r; r <= merge.e.r; r++) {
        if (!matrix[r]) matrix[r] = [];
        for (let c = merge.s.c; c <= merge.e.c; c++) {
          if (r === merge.s.r && c === merge.s.c) continue;
          // Do not copy horizontal JAM header over col+1? Copying is handled cleanly in header detector!
          if (matrix[r][c] === '' || matrix[r][c] === undefined) {
            matrix[r][c] = topVal;
          }
        }
      }
    });
  }

  return parseTableMatrixToItems(matrix);
}

// ---- Image Compression & Gemini AI Vision Parser ----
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

    // Compress large images to max 1800px crisp JPEG for fast & reliable AI reading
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

let cachedGeminiModels = null;
let cachedGeminiModelsKey = '';

async function discoverGeminiModels(apiKey) {
  if (cachedGeminiModels && cachedGeminiModelsKey === apiKey) {
    return cachedGeminiModels;
  }
  const fallback = [
    'gemini-flash-latest',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash-lite',
    'gemini-2.0-flash',
    'gemini-1.5-flash-latest',
    'gemini-1.5-flash'
  ];
  try {
    const resp = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
      headers: { 'x-goog-api-key': apiKey }
    });
    if (!resp.ok) {
      const errData = await resp.json().catch(() => ({}));
      const errMsg = errData?.error?.message || `HTTP ${resp.status}`;
      if (resp.status === 400 || resp.status === 403) {
        throw new Error(`API Key ditolak oleh Google AI (${errMsg}). Pastikan Anda menggunakan Gemini API Key dari aistudio.google.com/apikey.`);
      }
      return fallback;
    }
    const data = await resp.json().catch(() => ({}));
    const list = Array.isArray(data.models) ? data.models : [];
    const usable = list
      .filter(m => {
        const name = (m.name || '').toLowerCase();
        const methods = m.supportedGenerationMethods || [];
        return (
          methods.includes('generateContent') &&
          name.includes('gemini') &&
          !name.includes('embedding') &&
          !name.includes('tts') &&
          !name.includes('audio') &&
          !name.includes('image-generation') &&
          !name.includes('imagen') &&
          !name.includes('veo') &&
          !name.includes('aqa') &&
          !name.includes('robotics') &&
          !name.includes('computer-use') &&
          !name.includes('deep-research')
        );
      })
      .map(m => m.name.replace(/^models\//, ''));

    if (usable.length === 0) return fallback;

    const scoreModel = (name) => {
      const n = name.toLowerCase();
      let s = 0;
      if (n.includes('flash')) s += 100;
      if (n.includes('lite')) s -= 5;
      if (n.includes('preview') || n.includes('exp')) s -= 12;
      if (n.includes('thinking')) s -= 20;
      if (n.includes('pro')) s += 40;
      const verMatch = n.match(/gemini-(\d+(?:\.\d+)?)/);
      if (verMatch) s += parseFloat(verMatch[1]) * 10;
      if (n === 'gemini-flash-latest') s += 110;
      return s;
    };

    usable.sort((a, b) => scoreModel(b) - scoreModel(a));
    const ranked = [...new Set(usable)].slice(0, 8);
    cachedGeminiModels = ranked;
    cachedGeminiModelsKey = apiKey;
    return ranked;
  } catch (err) {
    if (err.message && err.message.includes('API Key ditolak')) throw err;
    return fallback;
  }
}

const AI_PROVIDER_KEY = 'rundown_ai_provider';
const AI_MODEL_KEY = 'rundown_ai_model';

function getCustomAiModel() {
  try {
    return (localStorage.getItem(AI_MODEL_KEY) || '').trim();
  } catch (_) {
    return '';
  }
}

function getSelectedAiProvider(apiKey) {
  let stored = 'auto';
  try {
    stored = localStorage.getItem(AI_PROVIDER_KEY) || 'auto';
  } catch (_) {}
  if (stored === 'google' || stored === 'helipod') return stored;
  if (apiKey.startsWith('hel_ai_')) return 'helipod';
  return 'google';
}

function populateAiModelDatalist(models) {
  const listEl = document.getElementById('import-ai-model-list');
  if (!listEl || !Array.isArray(models)) return;
  listEl.innerHTML = '';
  models.forEach((id) => {
    const opt = document.createElement('option');
    opt.value = id;
    listEl.appendChild(opt);
  });
}

let cachedOpenAiModels = null;
let cachedOpenAiModelsCacheKey = null;

function getOpenAICompatibleConfig() {
  return {
    url: 'https://ai.helipod.io/v1/chat/completions',
    modelsUrl: 'https://ai.helipod.io/v1/models',
    models: ['gemini-2.5-flash', 'gemini-2.0-flash', 'gpt-4o-mini', 'gpt-4.1-mini'],
    label: 'Helipod'
  };
}

async function discoverOpenAICompatibleModels(apiKey, provider, cfg, forceRefresh = false) {
  if (!cfg.modelsUrl) return cfg.models;
  const cacheKey = `${provider}:${cfg.modelsUrl}:${apiKey}`;
  if (!forceRefresh && cachedOpenAiModels && cachedOpenAiModelsCacheKey === cacheKey) {
    populateAiModelDatalist(cachedOpenAiModels);
    return cachedOpenAiModels;
  }

  try {
    const resp = await fetch(cfg.modelsUrl, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${apiKey}`
      }
    });
    if (resp.status === 401 || resp.status === 403) {
      const errData = await resp.json().catch(() => ({}));
      throw new Error(`API Key ditolak oleh ${cfg.label} (${errData?.error?.message || resp.status}). Periksa kembali API Key Anda.`);
    }
    if (!resp.ok) return cfg.models;

    const data = await resp.json().catch(() => ({}));
    const list = Array.isArray(data?.data) ? data.data : [];
    const usable = list
      .map(m => (m?.id || '').trim())
      .filter(id => {
        if (!id) return false;
        const n = id.toLowerCase();
        return (
          !n.includes('embedding') &&
          !n.includes('whisper') &&
          !n.includes('tts') &&
          !n.includes('dall-e') &&
          !n.includes('imagen') &&
          !n.includes('veo') &&
          !n.includes('moderation') &&
          !n.includes('rerank') &&
          !n.includes('transcribe')
        );
      });

    if (usable.length === 0) return cfg.models;

    const scoreModel = (id) => {
      const n = id.toLowerCase();
      let s = 0;
      if (n.includes('gemini') && n.includes('flash')) s += 150;
      else if (n.includes('gpt-4o-mini') || n.includes('gpt-4.1-mini') || n.includes('gpt-5-mini')) s += 135;
      else if (n.includes('gpt-4o') || n.includes('gpt-4.1') || n.includes('gpt-5') || n.includes('gpt-6')) s += 115;
      else if (n.includes('gemini') && n.includes('pro')) s += 105;
      else if (n.includes('claude') && n.includes('haiku')) s += 95;
      else if (n.includes('claude') && n.includes('sonnet')) s += 85;
      else if ((n.includes('qwen') && n.includes('vl')) || (n.includes('glm') && n.includes('flash'))) s += 80;
      else if (n.includes('vision') || n.includes('-vl')) s += 70;
      if (n.includes('flash') || n.includes('mini')) s += 15;
      if (n.includes('lite')) s -= 5;
      if (n.includes('thinking') || n.includes('reasoner') || n.includes('preview') || n.includes('exp')) s -= 15;
      return s;
    };

    usable.sort((a, b) => scoreModel(b) - scoreModel(a));
    const ranked = [...new Set(usable)];
    cachedOpenAiModels = ranked;
    cachedOpenAiModelsCacheKey = cacheKey;
    populateAiModelDatalist(ranked);
    return ranked;
  } catch (err) {
    if (err.message && err.message.includes('API Key ditolak')) throw err;
    return cfg.models;
  }
}

async function refreshAvailableAiModels(silent = false) {
  const hintEl = document.getElementById('import-apikey-hint');
  const inputKey = (document.getElementById('import-apikey-input')?.value || '').trim();
  const apiKey = inputKey || (state.geminiApiKey || '').trim();
  if (!apiKey) {
    if (!silent && hintEl) {
      hintEl.textContent = 'Masukkan atau simpan API Key terlebih dahulu untuk mengecek daftar model yang tersedia.';
    }
    return;
  }

  const provider = getSelectedAiProvider(apiKey);
  if (!silent && hintEl) {
    hintEl.textContent = `Mengambil daftar model dari ${provider === 'helipod' ? 'Helipod' : 'Google AI Studio'}...`;
  }
  try {
    let models = [];
    if (provider === 'helipod') {
      models = await discoverOpenAICompatibleModels(apiKey, provider, getOpenAICompatibleConfig(), !silent);
    } else {
      models = await discoverGeminiModels(apiKey);
      populateAiModelDatalist(models);
    }
    if (hintEl && models.length > 0) {
      const preview = models.slice(0, 6).join(', ');
      hintEl.textContent = `Tersedia ${models.length} model (${provider === 'helipod' ? 'Helipod' : 'Google AI Studio'}): ${preview}${models.length > 6 ? `, +${models.length - 6} lainnya (klik kotak Model AI untuk melihat semua)` : ''}`;
    }
  } catch (err) {
    if (!silent && hintEl) {
      hintEl.textContent = `Gagal memuat daftar model: ${err?.message || err}`;
    }
  }
}

async function parseWithOpenAICompatibleAI(apiKey, provider, prompt, inlinePart) {
  if (inlinePart.mimeType === 'application/pdf') {
    throw new Error('Format PDF saat ini hanya didukung langsung oleh Google AI Studio. Untuk Helipod, silakan upload/paste screenshot gambar (PNG/JPG/WEBP).');
  }
  const cfg = getOpenAICompatibleConfig();

  const customModel = getCustomAiModel();
  const candidateModels = customModel
    ? [customModel]
    : await discoverOpenAICompatibleModels(apiKey, provider, cfg);
  const dataUri = `data:${inlinePart.mimeType};base64,${inlinePart.data}`;
  let lastError = null;
  const triedModels = [];

  for (const model of candidateModels) {
    triedModels.push(model);
    let resp;
    try {
      resp = await fetch(cfg.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: dataUri } }
              ]
            }
          ]
        })
      });
    } catch (_) {
      throw new Error(`Tidak dapat terhubung ke server ${cfg.label} (${cfg.url}). Periksa koneksi internet atau URL endpoint.`);
    }

    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401 || resp.status === 403) {
      throw new Error(`API Key ditolak oleh ${cfg.label} (${data?.error?.message || resp.status}). Periksa kembali API Key atau saldo Anda.`);
    }
    if (resp.status === 402) {
      throw new Error(`Saldo / kredit ${cfg.label} tidak mencukupi (${data?.error?.message || '402'}). Silakan top-up saldo terlebih dahulu.`);
    }
    if (resp.status === 404 || resp.status === 400 || resp.status === 422) {
      lastError = new Error(data?.error?.message || `Model ${model} tidak tersedia atau tidak mendukung gambar di ${cfg.label}.`);
      continue;
    }
    if (!resp.ok) {
      lastError = new Error(data?.error?.message || `${cfg.label} API error (${resp.status}).`);
      continue;
    }

    const rawContent = data?.choices?.[0]?.message?.content;
    const rawText = Array.isArray(rawContent)
      ? rawContent.map(part => (typeof part === 'string' ? part : (part?.text || ''))).join('\n')
      : (rawContent || '');
    if (!rawText) {
      lastError = new Error(`${cfg.label} tidak mengembalikan teks.`);
      continue;
    }

    try {
      const parsed = parseAiJsonText(rawText);
      const items = Array.isArray(parsed?.items) ? parsed.items : (Array.isArray(parsed) ? parsed : []);
      return normalizeImportedItems(items);
    } catch (parseErr) {
      lastError = parseErr;
      continue;
    }
  }

  if (lastError && !customModel && triedModels.length > 1) {
    throw new Error(`${lastError.message} (Model dicoba: ${triedModels.slice(0, 4).join(', ')}${triedModels.length > 4 ? ', ...' : ''}. Anda bisa mengetik nama model spesifik di kotak "Model AI" pada Pengaturan API Key.)`);
  }
  throw lastError || new Error(`Gagal membaca gambar menggunakan ${cfg.label}.`);
}

async function parseWithGeminiAI(file) {
  const apiKey = (state.geminiApiKey || '').trim();
  if (!apiKey) {
    if (hasPermission('adminSecretsWrite')) {
      document.getElementById('import-apikey-panel').classList.remove('d-none');
      throw new Error('API Key belum diisi. Silakan masukkan API Key Anda di kotak "Pengaturan API Key" di atas lalu klik Simpan Key.');
    }
    throw new Error('API Key belum tersedia di server atau akun Anda tidak memiliki izin menggunakan AI. Hubungi Master Admin.');
  }

  const inlinePart = await prepareFileForGemini(file);
  const prompt = `Kamu adalah asisten ekstraksi data rundown event profesional.
Baca seluruh tabel/daftar rundown dari gambar atau dokumen ini dan ubah menjadi JSON murni dengan format tepat seperti berikut:
{
  "items": [
{
  "startTime": "08:00",
  "duration": 60,
  "title": "Nama sesi atau acara",
  "pic": "Nama PIC / PJ / Pengisi Acara",
  "notes": "Lokasi atau keterangan tambahan jika ada"
}
  ]
}

Aturan wajib:
1. "startTime": WAJIB format 24 jam "HH:mm" menggunakan titik dua (contoh: "08.00" -> "08:00", "9.05" -> "09:05").
2. "duration": angka bulat menit (integer). Ambil dari kolom DURASI jika ada; jika tidak ada kolom durasi, hitung selisih jam selesai dikurangi jam mulai. Jika keduanya tidak jelas, isi 15.
3. "title": gabungkan beberapa baris/poin di dalam satu sel ACARA menjadi satu string rapi dipisahkan " / " atau "; ".
4. "pic": ambil dari kolom PIC / PJ / Pengisi Acara / Narasumber. Jika kosong pada baris tersebut, isi "-".
5. "notes": jika ada kolom LOKASI / TEMPAT / CATATAN / KETERANGAN, masukkan ke sini (misal "Lokasi: LH"). Jika sel lokasi di-merge untuk beberapa baris, salin nilai lokasi tersebut ke semua baris yang dicakupnya! Jika tidak ada, isi "".
6. Abaikan baris judul banner atas, baris header kolom, dan baris kosong/pembatas warna.
7. Kembalikan HANYA JSON valid tanpa teks tambahan atau markdown.`;

  const provider = getSelectedAiProvider(apiKey);
  if (provider !== 'google') {
    return parseWithOpenAICompatibleAI(apiKey, provider, prompt, inlinePart);
  }

  const customModel = getCustomAiModel();
  const discoveredModels = await discoverGeminiModels(apiKey);
  const models = customModel ? [customModel, ...discoveredModels.filter(m => m !== customModel)] : discoveredModels;
  let lastError = null;
  let rateLimitedCount = 0;

  for (const model of models) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const callModel = async (useJsonMime) => {
      const genCfg = useJsonMime
        ? { temperature: 0.1, responseMimeType: 'application/json' }
        : { temperature: 0.1 };
      return fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify({
          contents: [{
            parts: [
              { text: prompt },
              { inlineData: inlinePart }
            ]
          }],
          generationConfig: genCfg
        })
      });
    };

    let resp = await callModel(true);
    let data = await resp.json().catch(() => ({}));

    // Retry without responseMimeType if a specific model does not support JSON mode
    if (resp.status === 400 && /response_mime_type|json/i.test(data?.error?.message || '')) {
      resp = await callModel(false);
      data = await resp.json().catch(() => ({}));
    }

    if (resp.status === 404) {
      lastError = new Error(`Model ${model} tidak tersedia (${data?.error?.message || '404'}).`);
      continue;
    }

    if (resp.status === 429) {
      rateLimitedCount++;
      lastError = new Error(`Kuota sementara penuh pada model ${model}.`);
      continue; // Try next available model automatically!
    }

    if (!resp.ok) {
      const msg = data?.error?.message || `HTTP ${resp.status}`;
      if (resp.status === 403 || (resp.status === 400 && /api[_ ]?key/i.test(msg))) {
        throw new Error(`API Key ditolak atau tidak valid (${msg}). Cek kembali Gemini API Key Anda.`);
      }
      lastError = new Error(`Gagal pada model ${model}: ${msg}`);
      continue;
    }

    const rawText = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
    const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    let json;
    try {
      json = JSON.parse(cleaned);
    } catch (_) {
      const objMatch = cleaned.match(/\{[\s\S]*\}/);
      if (!objMatch) {
        lastError = new Error('AI tidak mengembalikan format JSON yang valid. Coba foto yang lebih jelas/terang.');
        continue;
      }
      json = JSON.parse(objMatch[0]);
    }

    const rawItems = Array.isArray(json) ? json : (Array.isArray(json.items) ? json.items : []);
    return rawItems
      .filter(it => it && (it.title || it.acara || it.name))
      .map((it, idx, arr) => {
        let st = normalizeTimeHHMM(it.startTime || it.start || it.jamMulai);
        const dur = Math.max(1, parseDurationMinutes(it.duration || it.durasi) || 15);
        if (!st && idx > 0 && arr[idx - 1]._normStart) {
          st = addMinutesToHHMM(arr[idx - 1]._normStart, arr[idx - 1]._normDur) || '09:00';
        }
        if (!st) st = '09:00';
        it._normStart = st;
        it._normDur = dur;
        return {
          startTime: st,
          duration: dur,
          title: String(it.title || it.acara || it.name || '').trim(),
          pic: String(it.pic || it.pj || '-').trim() || '-',
          notes: String(it.notes || it.lokasi || it.catatan || '').trim(),
          hardTime: false
        };
      });
  }

  if (rateLimitedCount > 0 && rateLimitedCount === models.length) {
    throw new Error('Kuota gratis Gemini API sedang penuh sementara pada semua model. Tunggu 1 menit lalu coba lagi.');
  }
  throw lastError || new Error('Gagal menghubungi layanan Gemini AI.');
}

// ---- Modal Import UI & State Control ----
function setImportError(msg) {
  const el = document.getElementById('import-error');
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
  document.getElementById('import-loading-text').textContent = text;
  el.classList.toggle('d-none', !isLoading);
  const runBtn = document.getElementById('btn-run-ai-parse');
  if (runBtn) runBtn.disabled = isLoading;
}

function resetImportModalState() {
  if (state.importPendingFile?.previewUrl) {
    URL.revokeObjectURL(state.importPendingFile.previewUrl);
  }
  state.importPendingFile = null;
  state.importItems = [];
  document.getElementById('import-file-input').value = '';
  document.getElementById('import-dropzone-empty').classList.remove('d-none');
  document.getElementById('import-selected-preview').classList.add('d-none');
  document.getElementById('import-image-thumb').classList.add('d-none');
  document.getElementById('import-preview-section').classList.add('d-none');
  document.getElementById('btn-apply-import').disabled = true;
  setImportError('');
  setImportLoading(false);
}

function openImportModal(target = 'room') {
  if (!requirePermission('roomsWrite', 'Akun Anda tidak memiliki izin untuk mengimpor rundown.')) return;
  state.importTarget = target;
  resetImportModalState();
  updateApiKeyStatusUI();
  document.getElementById('btn-apply-import').textContent =
    target === 'draft' ? 'Masukkan ke Tabel Rundown Awal' : 'Simpan ke Rundown Ruangan';
  openModal('modal-import');
  ensureSheetJsLoaded().catch(() => {});
  setTimeout(() => document.getElementById('import-dropzone').focus(), 40);
}

function renderImportPreviewRows() {
  const section = document.getElementById('import-preview-section');
  const tbody = document.getElementById('import-preview-tbody');
  const countBadge = document.getElementById('import-preview-count');
  const applyBtn = document.getElementById('btn-apply-import');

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
            <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        </td>
      </tr>
    `;
  }).join('');
}

async function handleSelectedImportFile(file, autoRun = false) {
  if (!file) return;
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

  // Image or PDF -> AI Vision
  runBtn.classList.remove('d-none');
  if (autoRun && state.geminiApiKey) {
    await runAiImportParse();
  } else if (!state.geminiApiKey && hasPermission('adminSecretsWrite')) {
    document.getElementById('import-apikey-panel').classList.remove('d-none');
  }
}

async function runAiImportParse() {
  if (!state.importPendingFile) return;
  setImportError('');
  setImportLoading(true, 'AI sedang membaca tabel rundown dari gambar/dokumen...');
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
    // If draft only has 1 blank starter row, replace it cleanly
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

  // Target === 'room' -> append directly to Firebase Realtime Database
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


function initImportModalListeners() {
  // ---- Import Modal Event Listeners ----
  document.getElementById('btn-import-draft').addEventListener('click', () => openImportModal('draft'));
  document.getElementById('btn-import-room').addEventListener('click', () => openImportModal('room'));
  document.getElementById('btn-toggle-apikey').addEventListener('click', () => {
    if (!requirePermission('adminSecretsWrite', 'Akun Anda tidak memiliki izin untuk mengelola API Key AI.')) return;
    const panel = document.getElementById('import-apikey-panel');
    panel.classList.toggle('d-none');
    if (!panel.classList.contains('d-none')) {
      refreshAvailableAiModels(true);
    }
  });
  const providerSel = document.getElementById('import-ai-provider');
  const customModelEl = document.getElementById('import-ai-model');
  const refreshModelsBtn = document.getElementById('btn-refresh-ai-models');
  if (providerSel) {
    try {
      const savedProvider = localStorage.getItem(AI_PROVIDER_KEY) || 'auto';
      providerSel.value = ['auto', 'google', 'helipod'].includes(savedProvider) ? savedProvider : 'auto';
      if (customModelEl) customModelEl.value = localStorage.getItem(AI_MODEL_KEY) || '';
    } catch (_) {}
    providerSel.addEventListener('change', () => {
      try { localStorage.setItem(AI_PROVIDER_KEY, providerSel.value); } catch (_) {}
      refreshAvailableAiModels(true);
    });
    if (customModelEl) {
      customModelEl.addEventListener('input', () => {
        try { localStorage.setItem(AI_MODEL_KEY, customModelEl.value.trim()); } catch (_) {}
      });
    }
  }
  if (refreshModelsBtn) {
    refreshModelsBtn.addEventListener('click', () => refreshAvailableAiModels(false));
  }
  document.getElementById('btn-save-apikey').addEventListener('click', saveAdminGeminiApiKey);
  document.getElementById('btn-clear-apikey').addEventListener('click', clearAdminGeminiApiKey);
  document.getElementById('btn-run-ai-parse').addEventListener('click', runAiImportParse);
  document.getElementById('btn-apply-import').addEventListener('click', applyImportedItems);

  document.getElementById('btn-import-add-row').addEventListener('click', () => {
    const last = state.importItems[state.importItems.length - 1];
    const nextStart = last ? (addMinutesToHHMM(last.startTime, last.duration) || '09:00') : formatHHMM(new Date());
    state.importItems.push({ startTime: nextStart, duration: 15, title: '', pic: '-', notes: '', hardTime: false });
    renderImportPreviewRows();
  });

  const importDropzone = document.getElementById('import-dropzone');
  const importFileInput = document.getElementById('import-file-input');

  importDropzone.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    importFileInput.click();
  });
  document.getElementById('btn-change-import-file').addEventListener('click', () => {
    importFileInput.click();
  });
  importFileInput.addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (f) handleSelectedImportFile(f, false);
  });

  importDropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    importDropzone.classList.add('border-brand', 'bg-brand/10');
  });
  importDropzone.addEventListener('dragleave', () => {
    importDropzone.classList.remove('border-brand', 'bg-brand/10');
  });
  importDropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    importDropzone.classList.remove('border-brand', 'bg-brand/10');
    const f = e.dataTransfer?.files?.[0];
    if (f) handleSelectedImportFile(f, false);
  });

  // Global Ctrl+V / Cmd+V Paste Listener (PIC Profile Photo Picker, Bulk PIC Import & Modal Import)
  document.addEventListener('paste', (e) => {
    const picBulkModal = document.getElementById('modal-pic-bulk');
    const isPicBulkOpen = picBulkModal && !picBulkModal.classList.contains('d-none');

    // 0. Paste tabel dari Google Sheets / Excel ke Modal Import Bulk PIC
    if (state.isAdmin && isPicBulkOpen) {
      const activeTag = document.activeElement?.tagName;
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;
      const text = e.clipboardData?.getData('text/plain') || '';
      if (text.trim()) {
        e.preventDefault();
        const matrix = parsePicBulkTsvText(text);
        const rows = parsePicBulkMatrix(matrix);
        if (rows.length > 0) {
          state.picBulkRows = rows;
          state.picBulkSourceName = 'Copy-Paste Clipboard (Google Sheets / Excel)';
          renderPicBulkModal();
          showToast(`${rows.length} baris PIC terbaca dari hasil copy-paste!`, 'success');
        } else {
          showToast('Data yang di-paste belum terbaca sebagai baris PIC. Pastikan menyalin baris dari template Google Sheets.', 'error');
        }
        return;
      }
    }

    const picCropModal = document.getElementById('modal-pic-crop');
    const picFormModal = document.getElementById('modal-pic-form');
    const isPicPickerOpen = picCropModal && !picCropModal.classList.contains('d-none') && state.picCropMode === 'picker';
    const isPicFormOpen = picFormModal && !picFormModal.classList.contains('d-none') && picCropModal && picCropModal.classList.contains('d-none');

    // Helper to extract an image file from ClipboardEvent
    const extractClipboardImageFile = (clipData, prefix) => {
      const items = clipData?.items;
      if (items) {
        for (const item of items) {
          if (item.type && item.type.startsWith('image/')) {
            const blob = item.getAsFile();
            if (blob) {
              const ext = item.type.split('/')[1] || 'png';
              return new File([blob], `${prefix}.${ext}`, { type: item.type });
            }
          }
        }
      }
      const files = clipData?.files;
      if (files && files.length > 0 && files[0].type && files[0].type.startsWith('image/')) {
        return files[0];
      }
      return null;
    };

    // 1. Paste Foto Profil PIC -> langsung buka editor crop 1:1
    if (state.isAdmin && state.picEditDraft && (isPicPickerOpen || isPicFormOpen)) {
      const activeTag = document.activeElement?.tagName;
      if (isPicFormOpen && (activeTag === 'INPUT' || activeTag === 'TEXTAREA')) {
        return;
      }
      const pastedImg = extractClipboardImageFile(e.clipboardData, 'pic-photo-paste');
      if (pastedImg) {
        e.preventDefault();
        syncPicDraftFromDom();
        openPicCropModal(pastedImg);
        return;
      }
      if (isPicPickerOpen) {
        e.preventDefault();
        showToast('Clipboard tidak berisi gambar. Salin foto/screenshot terlebih dahulu.', 'error');
        return;
      }
    }

    // 2. Paste untuk Modal Import Rundown
    const modalEl = document.getElementById('modal-import');
    if (modalEl.classList.contains('d-none')) return;
    const activeTag = document.activeElement?.tagName;
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;

    const pastedImportImg = extractClipboardImageFile(e.clipboardData, 'screenshot-rundown');
    if (pastedImportImg) {
      e.preventDefault();
      handleSelectedImportFile(pastedImportImg, true);
      return;
    }

    // Also support direct copy-paste of cells from Google Sheets / Excel (TSV)
    const text = e.clipboardData?.getData('text/plain') || '';
    if (text.includes('\t') && text.includes('\n')) {
      e.preventDefault();
      const matrix = text
        .split(/\r?\n/)
        .map(line => line.split('\t'));
      const parsed = parseTableMatrixToItems(matrix);
      if (parsed.length > 0) {
        setImportError('');
        state.importItems = parsed;
        renderImportPreviewRows();
        showToast(`${parsed.length} sesi terbaca dari hasil copy-paste Sheets/Excel!`, 'success');
      } else {
        setImportError('Teks tabel yang di-paste belum terbaca sebagai rundown. Pastikan menyertakan kolom Jam dan Nama Sesi.');
      }
    }
  });

  // Editable Preview Table listeners inside Modal Import
  document.getElementById('import-preview-tbody').addEventListener('input', (e) => {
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

  document.getElementById('import-preview-tbody').addEventListener('change', (e) => {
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
  initImportModalListeners,
  loadAdminGeminiApiKey,
  renderImportPreviewRows
};
