/* Grade 9 Hub Service Worker (Push Notifications + Immediate Activation) */
/* eslint-disable no-restricted-globals */

var HTML_CACHE_NAME = 'grade9hub-html-v2';

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      try {
        if (typeof caches !== 'undefined') {
          const keys = await caches.keys();
          await Promise.all(
            keys
              .filter((k) => k !== HTML_CACHE_NAME)
              .map((k) => caches.delete(k).catch(() => false))
          );
        }
      } catch {
        // ignore cache cleanup error
      }
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  try {
    const req = event.request;
    if (!req || req.method !== 'GET' || req.mode !== 'navigate') return;
    const url = new URL(req.url);
    if (
      url.origin !== self.location.origin ||
      url.pathname.startsWith('/api/') ||
      url.pathname.startsWith('/ws') ||
      url.pathname.startsWith('/uploads/') ||
      url.pathname.startsWith('/assets/') ||
      url.pathname === '/sw.js'
    ) {
      return;
    }

    event.respondWith(
      (async () => {
        try {
          const networkRes = await fetch(req, { cache: 'no-store' });
          if (networkRes && networkRes.status === 200 && typeof caches !== 'undefined') {
            const ct = (networkRes.headers.get('content-type') || '').toLowerCase();
            if (!ct || ct.includes('text/html')) {
              const cache = await caches.open(HTML_CACHE_NAME);
              cache.put('/index.html', networkRes.clone()).catch(() => {});
            }
          }
          return networkRes;
        } catch {
          if (typeof caches !== 'undefined') {
            const cached = (await caches.match(req)) || (await caches.match('/index.html'));
            if (cached) return cached;
          }
          return Response.error();
        }
      })()
    );
  } catch {
    // ignore fetch interception error
  }
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
  }
});

function broadcastToOpenClients(message) {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel('grade9hub-push');
      channel.postMessage(message);
      channel.close();
    }
  } catch {
    // ignore BroadcastChannel failures on older browsers
  }
}

function sanitizeNotificationIcon(raw) {
  if (typeof raw !== 'string') return '/pwa-192x192.png';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return '/pwa-192x192.png';
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  if (/^https:\/\//i.test(trimmed)) return trimmed;
  return '/pwa-192x192.png';
}

function urlBase64ToUint8Array(base64String) {
  let trimmed = String(base64String || '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  const cleaned = trimmed.replace(/\s+/g, '').replace(/=+$/, '');
  const padding = '='.repeat((4 - (cleaned.length % 4)) % 4);
  const base64 = (cleaned + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = self.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Grade 9 Hub',
    body: 'You have a new update from Mr. Kasrawan.',
    url: '/?tab=notifications',
    tab: 'notifications',
    tag: 'grade9hub-notification',
  };

  if (event.data) {
    try {
      const data = event.data.json();
      payload = Object.assign({}, payload, data);
    } catch {
      payload.body = event.data.text();
    }
  }

  const safeTab = typeof payload.tab === 'string' && payload.tab ? payload.tab : 'notifications';
  const safeUrl =
    typeof payload.url === 'string' && payload.url.startsWith('/')
      ? payload.url
      : '/?tab=' + encodeURIComponent(safeTab);

  const notificationOptions = {
    body: payload.body,
    icon: sanitizeNotificationIcon(payload.icon),
    badge: sanitizeNotificationIcon(payload.badge),
    tag: payload.tag || 'grade9hub-notification',
    renotify: payload.renotify !== false,
    vibrate: [180, 90, 180],
    dir: payload.dir || (payload.lang === 'ku' || payload.lang === 'ar' ? 'rtl' : 'ltr'),
    lang: payload.lang || 'en',
    timestamp: typeof payload.timestamp === 'number' ? payload.timestamp : Date.now(),
    data: Object.assign({}, payload.data || {}, {
      url: safeUrl,
      tab: safeTab,
    }),
  };

  event.waitUntil(
    (async () => {
      await self.registration.showNotification(
        payload.title || 'Grade 9 Hub',
        notificationOptions
      );
      broadcastToOpenClients({ type: 'PUSH_RECEIVED', payload });
      const clientList = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      for (const client of clientList) {
        try {
          client.postMessage({ type: 'PUSH_RECEIVED', payload });
        } catch {
          // ignore postMessage failure
        }
      }
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const notifData = event.notification.data || {};
  const rawUrl = typeof notifData.url === 'string' && notifData.url ? notifData.url : '/';
  const fullTargetUrl = new URL(rawUrl, self.location.origin);
  const tabFromData = typeof notifData.tab === 'string' && notifData.tab ? notifData.tab : '';
  const tab = fullTargetUrl.searchParams.get('tab') || tabFromData || 'notifications';
  if (!fullTargetUrl.searchParams.get('tab')) {
    fullTargetUrl.searchParams.set('tab', tab);
  }
  const resolvedRelativeUrl = fullTargetUrl.pathname + fullTargetUrl.search;

  const targetPayload = {
    type: 'OPEN_NOTIFICATION_TARGET',
    tab,
    url: resolvedRelativeUrl,
    communityTab:
      fullTargetUrl.searchParams.get('communityTab') ||
      (typeof notifData.communityTab === 'string' ? notifData.communityTab : undefined),
    peerId:
      fullTargetUrl.searchParams.get('peerId') ||
      (notifData.peerId !== undefined ? String(notifData.peerId) : undefined),
    groupId:
      fullTargetUrl.searchParams.get('groupId') ||
      (notifData.groupId !== undefined ? String(notifData.groupId) : undefined),
    studentId:
      fullTargetUrl.searchParams.get('studentId') ||
      (notifData.studentId !== undefined ? String(notifData.studentId) : undefined),
    announcementId:
      fullTargetUrl.searchParams.get('announcementId') ||
      (notifData.announcementId !== undefined ? String(notifData.announcementId) : undefined),
    postId:
      fullTargetUrl.searchParams.get('postId') ||
      (notifData.postId !== undefined ? String(notifData.postId) : undefined),
  };

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      broadcastToOpenClients(targetPayload);

      for (const client of clientList) {
        if ('focus' in client) {
          try {
            client.postMessage(targetPayload);
            client.postMessage({ type: 'OPEN_TAB', tab, url: resolvedRelativeUrl });
          } catch {
            // ignore postMessage failure
          }
          if ('navigate' in client && typeof client.navigate === 'function') {
            try {
              const currentUrl = new URL(client.url);
              if (currentUrl.origin === self.location.origin) {
                await client.navigate(fullTargetUrl.href);
              }
            } catch {
              // ignore navigate restrictions
            }
          }
          return client.focus();
        }
      }
      return self.clients.openWindow(fullTargetUrl.href);
    })
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      let nextSub = event.newSubscription || null;
      if (!nextSub) {
        try {
          let applicationServerKey =
            event.oldSubscription &&
            event.oldSubscription.options &&
            event.oldSubscription.options.applicationServerKey
              ? event.oldSubscription.options.applicationServerKey
              : undefined;
          if (!applicationServerKey) {
            const keyRes = await fetch('/api/push/vapid-public-key');
            const keyData = await keyRes.json().catch(() => ({}));
            if (typeof keyData.publicKey === 'string' && keyData.publicKey.trim()) {
              applicationServerKey = urlBase64ToUint8Array(keyData.publicKey.trim());
            }
          }
          if (applicationServerKey) {
            nextSub = await self.registration.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey,
            });
          }
        } catch {
          nextSub = null;
        }
      }
      if (!nextSub) return;
      try {
        await fetch('/api/push/subscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ subscription: nextSub.toJSON() }),
        });
      } catch {
        // ignore offline sync error
      }
    })()
  );
});
