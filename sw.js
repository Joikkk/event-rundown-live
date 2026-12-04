const CACHE_NAME = 'rundown-live-shell-v61-campus-visit-stories';
const APP_SHELL = [
  './',
  './index.html',
  './workspace.html',
  './css/landing.css',
  './css/workspace-brand.css',
  './js/landing.js',
  './assets/campus-visit-logo.webp',
  './assets/campus-visit-gen14.webp',
  './css/tailwind.css',
  './css/app.css',
  './js/firebase.js',
  './js/state.js',
  './js/permissions.js',
  './js/utils.js',
  './js/accounts.js',
  './js/attendance.js',
  './js/history.js',
  './js/cropper.js',
  './js/pic-import.js',
  './js/pic.js',
  './js/monitor.js',
  './js/room-detail.js',
  './js/ai.js',
  './js/main.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './icon-192-maskable.png',
  './icon-512-maskable.png',
  './umn-twin-towers.webp?v=5'
];

const NETWORK_TIMEOUT_MS = 5000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

function fetchWithTimeout(req, timeoutMs) {
  if (typeof AbortController === 'undefined') {
    return fetch(req, { cache: 'no-cache' });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(req, { cache: 'no-cache', signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

self.addEventListener('fetch', (event) => {
  const req = event.request;

  // Never intercept non-GET requests (e.g. Gemini AI POST, Auth, etc.)
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never intercept external/cross-origin requests (Firebase RTDB, Auth, Gemini API, CDNs)
  // so real-time live rundown sync is 100% untouched.
  if (url.origin !== self.location.origin) return;

  const isNavigate = req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');

  // Network-first with revalidation (cache: 'no-cache') & 5s timeout so HTML + all 13 ES modules
  // stay in sync after deploys and stalled mobile networks fall back cleanly to cache.
  event.respondWith(
    fetchWithTimeout(req, NETWORK_TIMEOUT_MS)
      .then((networkResp) => {
        if (networkResp && networkResp.status === 200 && networkResp.type === 'basic') {
          const clone = networkResp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return networkResp;
      })
      .catch(async () => {
        const cached = await caches.match(req, { ignoreSearch: true });
        if (cached) return cached;
        // NEVER return index.html for .js/.css/image requests (avoids ES module MIME type errors)
        if (isNavigate) {
          const shell = url.pathname.endsWith('/workspace.html') ? './workspace.html' : './index.html';
          const fallbackHtml = await caches.match(shell);
          if (fallbackHtml) return fallbackHtml;
        }
        return new Response('Offline', { status: 503, statusText: 'Service Unavailable' });
      })
  );
});
