/* Grade 9 Hub Service Worker (Push Notifications + Immediate Activation) */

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

var SW_TAG_DEDUPE_MS = 90000;
var recentSwPushTags = new Map();

function isGenericSwTag(tag) {
  return (
    !tag ||
    tag === 'grade9hub-notification' ||
    tag === 'grade9hub-announcement' ||
    tag === 'grade9hub-reply' ||
    tag === 'grade9hub-material' ||
    tag === 'grade9hub-question' ||
    tag === 'grade9hub-chapter' ||
    tag === 'grade9hub-test'
  );
}

function pruneSwTags(now) {
  recentSwPushTags.forEach(function (ts, key) {
    if (now - ts > SW_TAG_DEDUPE_MS) recentSwPushTags.delete(key);
  });
}

function normalizeSwTag(raw) {
  var t = typeof raw === 'string' ? raw.trim() : '';
  return t.startsWith('grade9hub-ann-')
    ? 'grade9hub-announcement-' + t.slice('grade9hub-ann-'.length)
    : t;
}

function buildSwTagAliases(tag, data) {
  var aliases = new Set();
  var normalized = normalizeSwTag(tag);
  if (!isGenericSwTag(normalized)) aliases.add(normalized);
  var annId = Number(data && data.announcementId);
  if (Number.isFinite(annId) && annId > 0) aliases.add('grade9hub-announcement-' + annId);
  var notifId = Number(data && data.notificationId);
  if (Number.isFinite(notifId) && notifId > 0) aliases.add('grade9hub-notif-' + notifId);
  var peerId = Number(data && data.peerId);
  if (Number.isFinite(peerId) && peerId > 0) aliases.add('grade9hub-dm-' + peerId);
  return Array.from(aliases);
}

function markSwAliasesSeen(aliases) {
  var now = Date.now();
  pruneSwTags(now);
  for (var i = 0; i < aliases.length; i += 1) {
    var normalized = normalizeSwTag(aliases[i]);
    if (!isGenericSwTag(normalized)) {
      recentSwPushTags.set(normalized, now);
    }
  }
}

function checkAndMarkSwTag(tag, data) {
  var aliases = buildSwTagAliases(tag, data);
  if (aliases.length === 0) return false;
  var now = Date.now();
  pruneSwTags(now);
  var alreadySeen = aliases.some(function (alias) {
    var prev = recentSwPushTags.get(alias);
    return Boolean(prev && now - prev <= SW_TAG_DEDUPE_MS);
  });
  for (var i = 0; i < aliases.length; i += 1) {
    recentSwPushTags.set(aliases[i], now);
  }
  return alreadySeen;
}

function applySwAppBadge(count) {
  try {
    var nav = self.navigator;
    if (typeof count === 'number' && Number.isFinite(count)) {
      var safe = Math.max(0, Math.floor(count));
      if (safe > 0 && typeof nav.setAppBadge === 'function') {
        nav.setAppBadge(safe).catch(function () {});
      } else if (safe === 0 && typeof nav.clearAppBadge === 'function') {
        nav.clearAppBadge().catch(function () {});
      }
    } else if (typeof nav.setAppBadge === 'function') {
      nav.setAppBadge().catch(function () {});
    }
  } catch {
    // ignore unsupported Badging API errors
  }
}

self.addEventListener('message', (event) => {
  var msg = event.data;
  if (!msg) return;
  if (msg.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
  } else if (msg.type === 'SET_APP_BADGE') {
    applySwAppBadge(typeof msg.count === 'number' ? msg.count : 0);
  } else if (msg.type === 'MARK_TAG_SEEN' && Array.isArray(msg.aliases)) {
    markSwAliasesSeen(msg.aliases.slice(0, 12));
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

function parseSwTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 0 ? (raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)) : 0;
  }
  if (typeof raw === 'string' && raw.trim()) {
    var asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
    }
    var ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

function normalizeIncomingPushData(raw) {
  var defaults = {
    title: 'Grade 9 Hub',
    body: 'You have a new update from Mr. Kasrawan.',
    url: '/?tab=notifications',
    tab: 'notifications',
    tag: 'grade9hub-notification',
  };
  if (!raw || typeof raw !== 'object') return defaults;
  var fcmNotif = raw.notification && typeof raw.notification === 'object' ? raw.notification : null;
  var fcmOptions = raw.fcmOptions && typeof raw.fcmOptions === 'object' ? raw.fcmOptions : null;
  var nestedData = raw.data && typeof raw.data === 'object' ? raw.data : {};

  var title =
    (typeof raw.title === 'string' && raw.title.trim()) ||
    (fcmNotif && typeof fcmNotif.title === 'string' && fcmNotif.title.trim()) ||
    (typeof nestedData.title === 'string' && nestedData.title.trim()) ||
    defaults.title;
  var body =
    (typeof raw.body === 'string' && raw.body.trim()) ||
    (fcmNotif && typeof fcmNotif.body === 'string' && fcmNotif.body.trim()) ||
    (typeof nestedData.body === 'string' && nestedData.body.trim()) ||
    (typeof raw.fullBody === 'string' && raw.fullBody.trim()) ||
    (typeof nestedData.fullBody === 'string' && nestedData.fullBody.trim()) ||
    defaults.body;
  var tab =
    (typeof raw.tab === 'string' && raw.tab) ||
    (typeof nestedData.tab === 'string' && nestedData.tab) ||
    'notifications';
  var url =
    (typeof raw.url === 'string' && raw.url) ||
    (fcmOptions && typeof fcmOptions.link === 'string' && fcmOptions.link) ||
    (typeof nestedData.url === 'string' && nestedData.url) ||
    '/?tab=' + encodeURIComponent(tab);
  var rawAnnId = raw.announcementId !== undefined ? raw.announcementId : nestedData.announcementId;
  var rawNotifId = raw.notificationId !== undefined ? raw.notificationId : nestedData.notificationId;
  var parsedAnnId = rawAnnId !== undefined ? Number(rawAnnId) : NaN;
  var parsedNotifId = rawNotifId !== undefined ? Number(rawNotifId) : NaN;
  var tag =
    (typeof raw.tag === 'string' && raw.tag) ||
    (fcmNotif && typeof fcmNotif.tag === 'string' && fcmNotif.tag) ||
    (typeof nestedData.tag === 'string' && nestedData.tag) ||
    (Number.isFinite(parsedAnnId) && parsedAnnId > 0
      ? 'grade9hub-announcement-' + parsedAnnId
      : Number.isFinite(parsedNotifId) && parsedNotifId > 0
      ? 'grade9hub-notif-' + parsedNotifId
      : defaults.tag);

  var createdAtMs = parseSwTimestampMs(raw.createdAtMs !== undefined ? raw.createdAtMs : nestedData.createdAtMs) || undefined;
  return Object.assign({}, raw, {
    title: String(title).slice(0, 120),
    body: String(body).slice(0, 300),
    fullBody:
      (typeof raw.fullBody === 'string' && raw.fullBody) ||
      (typeof nestedData.fullBody === 'string' && nestedData.fullBody) ||
      String(body),
    url: String(url),
    tab: String(tab),
    tag: String(tag),
    notificationId: Number.isFinite(parsedNotifId) && parsedNotifId > 0 ? parsedNotifId : undefined,
    announcementId: Number.isFinite(parsedAnnId) && parsedAnnId > 0 ? parsedAnnId : undefined,
    category: raw.category || nestedData.category,
    authorName: raw.authorName || nestedData.authorName,
    attachmentName: raw.attachmentName || nestedData.attachmentName,
    createdAtIso: raw.createdAtIso || nestedData.createdAtIso,
    createdAtMs: createdAtMs,
    data: nestedData,
  });
}

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      const deliveredAtMs = Date.now();
      let payload = {
        title: 'Grade 9 Hub',
        body: 'You have a new update from Mr. Kasrawan.',
        fullBody: 'You have a new update from Mr. Kasrawan.',
        url: '/?tab=notifications',
        tab: 'notifications',
        tag: 'grade9hub-notification-' + deliveredAtMs,
      };

      if (event.data) {
        try {
          const data = event.data.json();
          payload = normalizeIncomingPushData(data);
        } catch {
          try {
            const rawText = event.data.text();
            if (rawText && rawText.trim()) {
              try {
                payload = normalizeIncomingPushData(JSON.parse(rawText));
              } catch {
                payload.body = rawText.trim().slice(0, 300);
                payload.fullBody = rawText.trim();
              }
            }
          } catch {
            // keep safe defaults
          }
        }
      }

      const safeTag = normalizeSwTag(payload.tag || 'grade9hub-notification-' + deliveredAtMs).slice(0, 120);
      const safeTab = typeof payload.tab === 'string' && payload.tab ? payload.tab : 'notifications';
      const safeUrl =
        typeof payload.url === 'string' && payload.url.startsWith('/')
          ? payload.url
          : '/?tab=' + encodeURIComponent(safeTab);
      const isDuplicateSwTag = checkAndMarkSwTag(safeTag, payload.data);
      const rawUnreadBadge = payload.data && payload.data.unreadCount;
      const parsedUnreadBadge =
        rawUnreadBadge !== undefined ? Number(rawUnreadBadge) : undefined;
      if (parsedUnreadBadge !== undefined && Number.isFinite(parsedUnreadBadge)) {
        applySwAppBadge(parsedUnreadBadge);
      } else if (!isDuplicateSwTag) {
        applySwAppBadge();
      }

      const notificationOptions = {
        body: payload.body || 'You have a new update.',
        icon: sanitizeNotificationIcon(payload.icon),
        badge: sanitizeNotificationIcon(payload.badge),
        tag: safeTag,
        renotify: isDuplicateSwTag ? false : payload.renotify !== false,
        silent: isDuplicateSwTag,
        vibrate: isDuplicateSwTag ? undefined : [180, 90, 180],
        dir: payload.dir || (payload.lang === 'ku' || payload.lang === 'ar' ? 'rtl' : 'ltr'),
        lang: payload.lang || 'en',
        timestamp: typeof payload.timestamp === 'number' ? payload.timestamp : deliveredAtMs,
        data: Object.assign({}, payload.data || {}, {
          title: payload.title || 'Grade 9 Hub',
          body: payload.body || 'You have a new update.',
          fullBody: payload.fullBody || payload.body || 'You have a new update.',
          url: safeUrl,
          tab: safeTab,
          tag: safeTag,
          notificationId: payload.notificationId,
          announcementId: payload.announcementId,
          category: payload.category,
          authorName: payload.authorName,
          attachmentName: payload.attachmentName,
          createdAtIso: payload.createdAtIso || new Date(deliveredAtMs).toISOString(),
          deliveredAtMs,
        }),
      };

      try {
        await self.registration.showNotification(
          payload.title || 'Grade 9 Hub',
          notificationOptions
        );
      } catch {
        await self.registration.showNotification(payload.title || 'Grade 9 Hub', {
          body: payload.body || 'You have a new update.',
          icon: '/pwa-192x192.png',
          badge: '/pwa-192x192.png',
          tag: safeTag,
          data: { url: safeUrl, tab: safeTab, title: payload.title || 'Grade 9 Hub', body: payload.body || '' },
        });
      }

      broadcastToOpenClients({ type: 'PUSH_RECEIVED', payload });
      try {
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
      } catch {
        // ignore clients error
      }
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const notifData = event.notification.data || {};
  const rawUrl = typeof notifData.url === 'string' && notifData.url ? notifData.url : '/';
  const tabFromData = typeof notifData.tab === 'string' && notifData.tab ? notifData.tab : '';
  let fullTargetUrl;
  try {
    const candidate = new URL(rawUrl, self.location.origin);
    fullTargetUrl =
      candidate.origin === self.location.origin
        ? candidate
        : new URL('/?tab=' + encodeURIComponent(tabFromData || 'notifications'), self.location.origin);
  } catch {
    fullTargetUrl = new URL(
      '/?tab=' + encodeURIComponent(tabFromData || 'notifications'),
      self.location.origin
    );
  }
  const tab = fullTargetUrl.searchParams.get('tab') || tabFromData || 'notifications';
  if (!fullTargetUrl.searchParams.get('tab')) {
    fullTargetUrl.searchParams.set('tab', tab);
  }
  const notificationId =
    fullTargetUrl.searchParams.get('notificationId') ||
    (notifData.notificationId !== undefined ? String(notifData.notificationId) : undefined);
  if (notificationId && !fullTargetUrl.searchParams.get('notificationId')) {
    fullTargetUrl.searchParams.set('notificationId', notificationId);
  }

  const resolvedTitle =
    typeof notifData.title === 'string' && notifData.title
      ? notifData.title
      : event.notification.title || 'Grade 9 Hub';
  const resolvedBody =
    typeof notifData.fullBody === 'string' && notifData.fullBody
      ? notifData.fullBody
      : typeof notifData.body === 'string' && notifData.body
      ? notifData.body
      : event.notification.body || '';
  const resolvedCategory = typeof notifData.category === 'string' ? notifData.category : undefined;
  const resolvedCreatedAtIso =
    typeof notifData.createdAtIso === 'string' ? notifData.createdAtIso : undefined;

  if (tab === 'notifications' && !notificationId) {
    if (resolvedTitle && !fullTargetUrl.searchParams.get('notifTitle')) {
      fullTargetUrl.searchParams.set('notifTitle', resolvedTitle.slice(0, 120));
    }
    if (resolvedBody && !fullTargetUrl.searchParams.get('notifBody')) {
      fullTargetUrl.searchParams.set('notifBody', resolvedBody.slice(0, 320));
    }
    if (resolvedCategory && !fullTargetUrl.searchParams.get('notifCategory')) {
      fullTargetUrl.searchParams.set('notifCategory', resolvedCategory.slice(0, 32));
    }
    if (resolvedCreatedAtIso && !fullTargetUrl.searchParams.get('notifCreatedAt')) {
      fullTargetUrl.searchParams.set('notifCreatedAt', resolvedCreatedAtIso.slice(0, 40));
    }
  }

  const resolvedRelativeUrl = fullTargetUrl.pathname + fullTargetUrl.search;

  const targetPayload = {
    type: 'OPEN_NOTIFICATION_TARGET',
    tab,
    url: resolvedRelativeUrl,
    notificationId,
    title: resolvedTitle,
    body: resolvedBody,
    category: resolvedCategory,
    createdAtIso: resolvedCreatedAtIso,
    attachmentName:
      typeof notifData.attachmentName === 'string' ? notifData.attachmentName : undefined,
    authorName: typeof notifData.authorName === 'string' ? notifData.authorName : undefined,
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
    chapter:
      fullTargetUrl.searchParams.get('chapter') ||
      (notifData.chapter !== undefined ? String(notifData.chapter) : undefined),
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
            const keyRes = await fetch('/api/push/vapid-public-key', { cache: 'no-store' });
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
      broadcastToOpenClients({ type: 'PUSH_SUBSCRIPTION_CHANGED' });
      try {
        const clientList = await self.clients.matchAll({
          type: 'window',
          includeUncontrolled: true,
        });
        for (const client of clientList) {
          try {
            client.postMessage({ type: 'PUSH_SUBSCRIPTION_CHANGED' });
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
    })()
  );
});
