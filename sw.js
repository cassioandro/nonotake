// Nonotake service worker: lets the app open offline.
const V = 'nonotake-v77';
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

let trimming = false;
async function trim(c) {
  if (trimming) return; trimming = true;
  try { const keys = await c.keys(); for (let i = 0; i < keys.length - 900; i++) await c.delete(keys[i]); } finally { trimming = false; }
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Reminder → Calendar: the page asks for reminder.ics?d=<event>; answer it here as a calendar file so Safari offers "Add to Calendar".
  if (url.origin === location.origin && url.pathname.endsWith('/reminder.ics')) {
    e.respondWith(new Response(url.searchParams.get('d') || '', { headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Disposition': 'inline; filename="nonotake.ics"' } }));
    return;
  }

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

  // Covers, posters and link previews (any picture from another site): once downloaded they stay on the phone.
  const isPic = req.destination === 'image' || COVER_HOST.test(url.hostname) || /(^|\.)archive\.org$/.test(url.hostname);
  // map tiles seen while picking a place (?pk) are not kept, so browsing the map never pushes covers out
  if (isPic && url.hostname !== 's.wordpress.com' && !(url.hostname === 'tile.openstreetmap.org' && url.search === '?pk')) {
    e.respondWith(caches.open(COV).then(async c => {
      const hit = await c.match(req.url);
      if (hit) return hit;
      let res = null;
      try { res = await fetch(req.url, { mode: 'cors', credentials: 'omit' }); }
      catch (_) { try { res = await fetch(req.url, { mode: 'no-cors' }); } catch (__) { return Response.error(); } }
      // a missing picture (404) is passed on, never kept, so the page can fall back
      if (res.ok || res.type === 'opaque') { c.put(req.url, res.clone()); trim(c); }
      return res;
    }));
    return;
  }
  // Everything else (searching) goes straight to the network.
});

// Reminder notifications from the push worker (push/worker.js).
self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'nonotake', { body: d.body || '', tag: d.id || 'nn', data: { id: d.id || '' }, icon: 'icon-192.png', badge: 'icon-192.png' }));
});
// Tapping it opens the app on that note.
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const id = (e.notification.data || {}).id || '';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    for (const c of cs) { if (id && id !== 'test') c.postMessage({ open: id }); return c.focus(); }
    return self.clients.openWindow(new URL(id && id !== 'test' ? './?n=' + encodeURIComponent(id) : './', self.registration.scope).href);
  }));
});
