// Guardian Companion — PWA Service Worker
const CACHE_NAME = 'guardian-v1';
const ASSETS = ['/', '/index.html'];

// ── Install: cache app shell ──────────────────────────────────────────────
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

// ── Activate: clean old caches ────────────────────────────────────────────
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// ── Push: display check-in notification ──────────────────────────────────
self.addEventListener('push', (event) => {
  let data = { question: 'How are you feeling?', trigger_type: 'push' };
  try { data = event.data?.json() ?? data; } catch { /* use default */ }

  event.waitUntil(
    self.registration.showNotification('Guardian Check-in', {
      body: data.question,
      icon: '/favicon.ico',
      badge: '/favicon.ico',
      tag: 'checkin',
      requireInteraction: true,
      actions: [
        { action: 'ok', title: "I'm okay" },
        { action: 'help', title: 'Need help' },
      ],
      data,
    })
  );
});

// ── Notification click: open app to check-in overlay ─────────────────────
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const action = event.action;
  const notifData = event.notification.data;

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      const url = `/?checkin=1&action=${action}&trigger=${notifData?.trigger_type ?? ''}`;
      if (clientList.length > 0) {
        clientList[0].focus();
        clientList[0].postMessage({ type: 'checkin_action', action, data: notifData });
      } else {
        clients.openWindow(url);
      }
    })
  );
});

// ── Background Sync: retry failed health data sync ───────────────────────
self.addEventListener('sync', (event) => {
  if (event.tag === 'health-sync') {
    event.waitUntil(retrySyncFromCache());
  }
});

async function retrySyncFromCache() {
  try {
    const cache = await caches.open('guardian-sync-queue');
    const requests = await cache.keys();
    for (const req of requests) {
      const cachedRes = await cache.match(req);
      if (!cachedRes) continue;
      const body = await cachedRes.text();
      try {
        const res = await fetch(req.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        });
        if (res.ok) await cache.delete(req);
      } catch { /* will retry next sync */ }
    }
  } catch { /* ignore */ }
}

// ── Fetch: network-first for API, cache-first for assets ─────────────────
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Don't intercept API calls
  if (url.pathname.startsWith('/api/') || url.port === '5050' || url.port === '5051' || url.port === '3001') {
    return;
  }
  event.respondWith(
    caches.match(event.request).then((cached) => cached ?? fetch(event.request))
  );
});
