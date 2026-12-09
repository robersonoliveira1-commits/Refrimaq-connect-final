const CACHE_NAME = 'refrimaq-connect-v2.6.4';
const STATIC_ASSETS = [
  '/manifest.json',
  '/app_icon.png',
];

self.addEventListener('install', (e) => {
  // Activate updated service worker immediately on all devices
  self.skipWaiting();
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).catch(() => {})
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.map((key) => {
            if (key !== CACHE_NAME) {
              return caches.delete(key);
            }
          })
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;

  const url = req.url;

  // Never cache Supabase, API calls, or signed Storage URLs
  if (url.includes('/api/') || url.includes('supabase.co')) {
    return;
  }

  // Network-first for HTML / navigations so mobile devices NEVER get stuck on an old app version
  if (req.mode === 'navigate' || url.endsWith('/') || url.endsWith('/index.html')) {
    e.respondWith(
      fetch(req)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          return response;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  // Network-first with cache fallback for JS/CSS assets as well
  e.respondWith(
    fetch(req)
      .then((response) => {
        if (response.ok && url.startsWith(self.location.origin)) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(req))
  );
});
