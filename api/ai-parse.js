// Vercel Serverless Function: Secure AI Rundown Parser Proxy
// Holds GEMINI_API_KEY / HELIPOD_API_KEY server-side via Environment Variables
// and verifies Firebase ID Token + RTDB permissions before forwarding requests.

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '4.5mb'
    }
  }
};

const FIREBASE_API_KEY = (
  process.env.FIREBASE_WEB_API_KEY ||
  'AIzaSyA-p0t3-CQflp79SqIkZLN1re6Sj5cCvoQ'
).trim();

const FIREBASE_DB_URL = (
  process.env.FIREBASE_DB_URL ||
  'https://event-rundown-live-default-rtdb.asia-southeast1.firebasedatabase.app'
).trim().replace(/\/+$/, '');

const ALLOWED_STATIC_ORIGINS = new Set([
  'https://joikkk.github.io',
  'https://camvis-apps.vercel.app'
]);

const ALLOWED_ORIGIN_PATTERNS = [
  /^https:\/\/(camvis-apps|event-rundown-live)(-[a-z0-9-]+)?\.vercel\.app$/,
  /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/
];

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/pdf'
]);

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 20;
const rateLimitStore = new Map();

let cachedGeminiModels = null;
let cachedGeminiModelsKey = '';
let cachedOpenAiModels = null;
let cachedOpenAiModelsCacheKey = null;

function isOriginAllowed(origin) {
  if (!origin) return true;
  if (ALLOWED_STATIC_ORIGINS.has(origin)) return true;
  if (ALLOWED_ORIGIN_PATTERNS.some((re) => re.test(origin))) return true;
  const extra = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return extra.includes(origin);
}

function setCorsHeaders(req, res) {
  const origin = req.headers?.origin || '';
  if (origin && isOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function addMinutesToHHMM(hhmm, minutesToAdd) {
  if (!hhmm || !/^\d{2}:\d{2}$/.test(hhmm)) return '';
  const [h, m] = hhmm.split(':').map(Number);
  let total = (h * 60 + m + Number(minutesToAdd || 0)) % 1440;
  if (total < 0) total += 1440;
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}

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

function parseAiJsonText(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const objMatch = cleaned.match(/\{[\s\S]*\}/);
    if (objMatch) return JSON.parse(objMatch[0]);
    const arrMatch = cleaned.match(/\[[\s\S]*\]/);
    if (arrMatch) return JSON.parse(arrMatch[0]);
    throw new Error('AI tidak mengembalikan format JSON yang valid. Coba foto yang lebih jelas/terang.');
  }
}

function normalizeImportedItems(rawItems) {
  return (Array.isArray(rawItems) ? rawItems : [])
    .filter((it) => it && (it.title || it.acara || it.name))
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

function checkRateLimit(uid) {
  const now = Date.now();
  const entry = rateLimitStore.get(uid);
  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitStore.set(uid, { count: 1, windowStart: now });
    return { allowed: true };
  }
  if (entry.count >= RATE_LIMIT_MAX_REQUESTS) {
    const retryAfterSec = Math.max(1, Math.ceil((entry.windowStart + RATE_LIMIT_WINDOW_MS - now) / 1000));
    return { allowed: false, retryAfterSec };
  }
  entry.count += 1;
  return { allowed: true };
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req.body === 'string') {
    return JSON.parse(req.body || '{}');
  }
  if (Buffer.isBuffer(req.body)) {
    return JSON.parse(req.body.toString('utf8') || '{}');
  }
  if (typeof req.on === 'function') {
    const chunks = [];
    let totalBytes = 0;
    const maxBytes = 4.6 * 1024 * 1024;
    for await (const chunk of req) {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        const err = new Error('Ukuran payload melebihi batas maksimal 4.5 MB.');
        err.statusCode = 413;
        throw err;
      }
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    return raw ? JSON.parse(raw) : {};
  }
  return {};
}

async function fetchRtdbNode(path, idToken) {
  const url = `${FIREBASE_DB_URL}/${path}.json?auth=${encodeURIComponent(idToken)}`;
  const resp = await fetch(url, { method: 'GET' });
  if (!resp.ok) return { ok: false, status: resp.status, data: null };
  const data = await resp.json().catch(() => null);
  return { ok: true, status: resp.status, data };
}

async function verifyFirebaseUser(authHeader) {
  const match = String(authHeader || '').match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1]) {
    return { ok: false, status: 401, error: 'Autentikasi diperlukan (Bearer token tidak ditemukan).' };
  }
  const idToken = match[1].trim();
  if (!idToken || idToken.length > 4096) {
    return { ok: false, status: 401, error: 'Format token autentikasi tidak valid.' };
  }

  let lookupResp;
  try {
    lookupResp = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(FIREBASE_API_KEY)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken })
      }
    );
  } catch (_) {
    return { ok: false, status: 502, error: 'Gagal memverifikasi token dengan layanan Firebase Auth.' };
  }

  const lookupData = await lookupResp.json().catch(() => ({}));
  const fbUser = lookupResp.ok ? lookupData?.users?.[0] : null;
  if (!fbUser || !fbUser.localId) {
    return { ok: false, status: 401, error: 'Sesi login tidak valid atau kedaluwarsa. Silakan login ulang.' };
  }

  const uid = fbUser.localId;
  if (fbUser.disabled === true) {
    return { ok: false, status: 403, error: 'Akun Firebase Anda dalam kondisi nonaktif.' };
  }

  let customClaims = {};
  if (typeof fbUser.customAttributes === 'string' && fbUser.customAttributes.trim()) {
    try {
      customClaims = JSON.parse(fbUser.customAttributes);
    } catch (_) {}
  }

  const [accRes, permRes] = await Promise.all([
    fetchRtdbNode(`userAccounts/${uid}`, idToken),
    fetchRtdbNode(`userPermissions/${uid}`, idToken)
  ]);

  const account = accRes.ok ? accRes.data : null;
  const perms = permRes.ok ? permRes.data : null;

  if (account && String(account.status || '').toLowerCase() === 'deactive') {
    return { ok: false, status: 403, error: 'Akun Anda berstatus nonaktif.' };
  }

  let isMaster = Boolean(
    account?.role === 'Master' ||
    customClaims?.master === true ||
    customClaims?.role === 'Master'
  );

  // Fallback check via Master-only RTDB log node during/before role migration
  if (!isMaster && perms?.roomsWrite !== true && perms?.adminSecretsWrite !== true) {
    const probeUrl = `${FIREBASE_DB_URL}/accountLogs.json?orderBy=%22%24key%22&limitToFirst=1&auth=${encodeURIComponent(idToken)}`;
    const probeResp = await fetch(probeUrl, { method: 'GET' }).catch(() => null);
    if (probeResp && probeResp.ok) {
      isMaster = true;
    }
  }

  const canUseAi = Boolean(isMaster || perms?.roomsWrite === true || perms?.adminSecretsWrite === true);
  if (!canUseAi) {
    return {
      ok: false,
      status: 403,
      error: 'Akun Anda tidak memiliki izin menggunakan AI Rundown Importer (memerlukan roomsWrite atau adminSecretsWrite).'
    };
  }

  return { ok: true, uid, isMaster, perms };
}

function getProviderKeyConfig() {
  const rawGemini = (process.env.GEMINI_API_KEY || '').trim();
  const rawHelipod = (process.env.HELIPOD_API_KEY || '').trim();
  const geminiKey = rawGemini.startsWith('hel_ai_') ? '' : rawGemini;
  const helipodKey = rawHelipod || (rawGemini.startsWith('hel_ai_') ? rawGemini : '');
  const defaultProvider = (process.env.AI_PROVIDER || 'auto').trim().toLowerCase();
  return { geminiKey, helipodKey, defaultProvider };
}

function resolveProviderAndKey(requestedProvider) {
  const { geminiKey, helipodKey, defaultProvider } = getProviderKeyConfig();
  const choice = String(requestedProvider || defaultProvider || 'auto').toLowerCase();

  if (choice === 'helipod') {
    if (!helipodKey) {
      throw Object.assign(new Error('HELIPOD_API_KEY belum dikonfigurasi di server Vercel.'), { statusCode: 503 });
    }
    return { provider: 'helipod', apiKey: helipodKey };
  }
  if (choice === 'google') {
    if (!geminiKey) {
      throw Object.assign(new Error('GEMINI_API_KEY belum dikonfigurasi di server Vercel.'), { statusCode: 503 });
    }
    return { provider: 'google', apiKey: geminiKey };
  }

  if (geminiKey) return { provider: 'google', apiKey: geminiKey };
  if (helipodKey) return { provider: 'helipod', apiKey: helipodKey };
  throw Object.assign(
    new Error('API Key AI belum dikonfigurasi di Vercel Environment Variables (GEMINI_API_KEY / HELIPOD_API_KEY).'),
    { statusCode: 503 }
  );
}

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
        throw new Error(`API Key ditolak oleh Google AI (${errMsg}). Pastikan GEMINI_API_KEY di Vercel berasal dari aistudio.google.com/apikey.`);
      }
      return fallback;
    }
    const data = await resp.json().catch(() => ({}));
    const list = Array.isArray(data.models) ? data.models : [];
    const usable = list
      .filter((m) => {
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
      .map((m) => m.name.replace(/^models\//, ''));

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

function getOpenAICompatibleConfig() {
  return {
    url: 'https://ai.helipod.io/v1/chat/completions',
    modelsUrl: 'https://ai.helipod.io/v1/models',
    models: ['gemini-2.5-flash', 'gemini-2.0-flash', 'gpt-4o-mini', 'gpt-4.1-mini'],
    label: 'Helipod'
  };
}

async function discoverOpenAICompatibleModels(apiKey, provider, cfg) {
  if (!cfg.modelsUrl) return cfg.models;
  const cacheKey = `${provider}:${cfg.modelsUrl}:${apiKey}`;
  if (cachedOpenAiModels && cachedOpenAiModelsCacheKey === cacheKey) {
    return cachedOpenAiModels;
  }

  try {
    const resp = await fetch(cfg.modelsUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`
      }
    });
    if (resp.status === 401 || resp.status === 403) {
      const errData = await resp.json().catch(() => ({}));
      throw new Error(`API Key ditolak oleh ${cfg.label} (${errData?.error?.message || resp.status}). Periksa kembali HELIPOD_API_KEY di Vercel.`);
    }
    if (!resp.ok) return cfg.models;

    const data = await resp.json().catch(() => ({}));
    const list = Array.isArray(data?.data) ? data.data : [];
    const usable = list
      .map((m) => (m?.id || '').trim())
      .filter((id) => {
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
    return ranked;
  } catch (err) {
    if (err.message && err.message.includes('API Key ditolak')) throw err;
    return cfg.models;
  }
}

function buildRundownPrompt() {
  return `Kamu adalah asisten ekstraksi data rundown event profesional.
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
}

async function parseWithHelipod(apiKey, prompt, inlinePart) {
  if (inlinePart.mimeType === 'application/pdf') {
    const err = new Error('Format PDF saat ini hanya didukung langsung oleh Google AI Studio. Untuk Helipod, silakan upload/paste screenshot gambar (PNG/JPG/WEBP).');
    err.statusCode = 400;
    throw err;
  }
  const cfg = getOpenAICompatibleConfig();
  const candidateModels = await discoverOpenAICompatibleModels(apiKey, 'helipod', cfg);
  const dataUri = `data:${inlinePart.mimeType};base64,${inlinePart.data}`;
  let lastError = null;

  for (const model of candidateModels) {
    let resp;
    try {
      resp = await fetch(cfg.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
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
      throw new Error(`Tidak dapat terhubung ke server ${cfg.label} (${cfg.url}). Periksa koneksi internet atau endpoint.`);
    }

    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401 || resp.status === 403) {
      throw new Error(`API Key ditolak oleh ${cfg.label} (${data?.error?.message || resp.status}). Periksa kembali HELIPOD_API_KEY atau saldo Anda.`);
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
      ? rawContent.map((part) => (typeof part === 'string' ? part : (part?.text || ''))).join('\n')
      : (rawContent || '');
    if (!rawText) {
      lastError = new Error(`${cfg.label} tidak mengembalikan teks.`);
      continue;
    }

    try {
      const parsed = parseAiJsonText(rawText);
      const rawItems = Array.isArray(parsed?.items) ? parsed.items : (Array.isArray(parsed) ? parsed : []);
      return { items: normalizeImportedItems(rawItems), model };
    } catch (parseErr) {
      lastError = parseErr;
    }
  }

  throw lastError || new Error(`Gagal membaca gambar menggunakan ${cfg.label}.`);
}

async function parseWithGoogleGemini(apiKey, prompt, inlinePart) {
  const models = await discoverGeminiModels(apiKey);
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

    if (resp.status === 400 && /response_mime_type|json/i.test(data?.error?.message || '')) {
      resp = await callModel(false);
      data = await resp.json().catch(() => ({}));
    }

    if (resp.status === 404) {
      lastError = new Error(`Model ${model} tidak tersedia (${data?.error?.message || '404'}).`);
      continue;
    }

    if (resp.status === 429) {
      rateLimitedCount += 1;
      lastError = new Error(`Kuota sementara penuh pada model ${model}.`);
      continue;
    }

    if (!resp.ok) {
      const msg = data?.error?.message || `HTTP ${resp.status}`;
      if (resp.status === 403 || (resp.status === 400 && /api[_ ]?key/i.test(msg))) {
        throw new Error(`API Key ditolak atau tidak valid (${msg}). Cek GEMINI_API_KEY di Vercel Environment Variables.`);
      }
      lastError = new Error(`Gagal pada model ${model}: ${msg}`);
      continue;
    }

    const rawText = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
    try {
      const parsed = parseAiJsonText(rawText);
      const rawItems = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);
      return { items: normalizeImportedItems(rawItems), model };
    } catch (parseErr) {
      lastError = parseErr;
    }
  }

  if (rateLimitedCount > 0 && rateLimitedCount === models.length) {
    const err = new Error('Kuota gratis Gemini API sedang penuh sementara pada semua model. Tunggu 1 menit lalu coba lagi.');
    err.statusCode = 429;
    throw err;
  }
  throw lastError || new Error('Gagal menghubungi layanan Gemini AI.');
}

export default async function handler(req, res) {
  setCorsHeaders(req, res);

  const origin = req.headers?.origin || '';
  if (origin && !isOriginAllowed(origin)) {
    return sendJson(res, 403, { error: 'Origin tidak diizinkan mengakses proxy AI.' });
  }

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    return sendJson(res, 405, { error: 'Method tidak didukung. Gunakan GET atau POST.' });
  }

  const authResult = await verifyFirebaseUser(req.headers?.authorization || '');
  if (!authResult.ok) {
    return sendJson(res, authResult.status, { error: authResult.error });
  }

  if (req.method === 'GET') {
    const { geminiKey, helipodKey, defaultProvider } = getProviderKeyConfig();
    return sendJson(res, 200, {
      configured: Boolean(geminiKey || helipodKey),
      defaultProvider,
      providers: {
        google: Boolean(geminiKey),
        helipod: Boolean(helipodKey)
      },
      mode: 'vercel-proxy'
    });
  }

  const rl = checkRateLimit(authResult.uid);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    return sendJson(res, 429, {
      error: `Terlalu banyak permintaan AI. Coba lagi dalam ${rl.retryAfterSec} detik.`
    });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return sendJson(res, err.statusCode || 400, {
      error: err.message || 'Body JSON tidak valid.'
    });
  }

  const mimeType = String(body?.mimeType || '').trim().toLowerCase();
  const base64Data = String(body?.data || '').trim();
  const requestedProvider = String(body?.provider || 'auto').trim().toLowerCase();

  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    return sendJson(res, 400, {
      error: 'Format file tidak didukung. Gunakan JPG, PNG, WEBP, GIF, atau PDF.'
    });
  }
  if (!base64Data || !/^[A-Za-z0-9+/=\s]+$/.test(base64Data)) {
    return sendJson(res, 400, { error: 'Data base64 gambar/dokumen tidak valid.' });
  }

  const cleanBase64 = base64Data.replace(/\s+/g, '');
  if (cleanBase64.length > 6_000_000) {
    return sendJson(res, 413, {
      error: 'Ukuran dokumen melebihi batas proxy gratis (maks ~4.5 MB).'
    });
  }

  try {
    const { provider, apiKey } = resolveProviderAndKey(requestedProvider);
    const prompt = buildRundownPrompt();
    const inlinePart = { mimeType, data: cleanBase64 };
    const result = provider === 'helipod'
      ? await parseWithHelipod(apiKey, prompt, inlinePart)
      : await parseWithGoogleGemini(apiKey, prompt, inlinePart);

    return sendJson(res, 200, {
      items: result.items,
      provider,
      model: result.model
    });
  } catch (err) {
    return sendJson(res, err.statusCode || 502, {
      error: err.message || 'Gagal memproses file dengan AI.'
    });
  }
}
