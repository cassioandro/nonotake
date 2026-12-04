// Nonotake service worker: lets the app open offline.
const V = 'nonotake-v31';
const RT = 'nonotake-fonts';
const COV = 'nonotake-covers';
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon-180.png', './icon-192.png', './icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(V).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== V && k !== RT && k !== COV).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

const COVER_HOST = /^(covers\.openlibrary\.org|books\.google\.com|books\.googleusercontent\.com|static\.tvmaze\.com|.*\.mzstatic\.com|upload\.wikimedia\.org|i\.ytimg\.com|i\.pinimg\.com|.*\.cdninstagram\.com|.*\.microlink\.io)$/;

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // App files: network first (skipping the browser's 10-minute cache) so updates arrive at once; cache when offline.
  if (url.origin === location.origin) {
    e.respondWith(
      fetch(req, { cache: 'no-cache' })
        .then(res => {
          if (res.ok) { const copy = res.clone(); caches.open(V).then(c => c.put(req, copy)); }
          return res;
        })
        .catch(() => caches.match(req, { ignoreSearch: true }).then(m => m || caches.match('./index.html')))
    );
    return;
  }

  // Fonts: cache first.
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    e.respondWith(
      caches.open(RT).then(c => c.match(req).then(m => m || fetch(req).then(res => {
        if (res.ok || res.type === 'opaque') c.put(req, res.clone());
        return res;
      })))
    );
    return;
  }

  // Covers and posters: once downloaded they stay on the phone.
  if (COVER_HOST.test(url.hostname) || /(^|\.)archive\.org$/.test(url.hostname)) {
    e.respondWith(caches.open(COV).then(async c => {
      const hit = await c.match(req.url);
      if (hit) return hit;
      let res = null;
      try { res = await fetch(req.url, { mode: 'cors', credentials: 'omit' }); } catch (_) {}
      if (!res || !res.ok) { try { res = await fetch(req.url, { mode: 'no-cors' }); } catch (_) { return Response.error(); } }
      if (res.ok || res.type === 'opaque') c.put(req.url, res.clone());
      return res;
    }));
  }
  // Everything else (searching) goes straight to the network.
});
