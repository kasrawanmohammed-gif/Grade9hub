/// <reference lib="webworker" />
import { clientsClaim } from 'workbox-core';
import { cleanupOutdatedCaches, matchPrecache, precacheAndRoute } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { NetworkFirst } from 'workbox-strategies';

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision: string | null }>;
};

const HTML_CACHE_NAME = 'grade9hub-html-v2';

interface PushNotificationPayload {
  title: string;
  body: string;
  fullBody?: string;
  url: string;
  tab?: string;
  tag: string;
  icon?: string;
  badge?: string;
  lang?: string;
  dir?: 'ltr' | 'rtl' | 'auto';
  timestamp?: number;
  renotify?: boolean;
  requireInteraction?: boolean;
  notificationId?: number;
  category?: string;
  authorName?: string;
  attachmentName?: string;
  createdAtIso?: string;
  createdAtMs?: number;
  dispatchedAtMs?: number;
  data?: Record<string, unknown>;
}

function parseSwTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 0 ? (raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)) : 0;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
    }
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

function normalizeIncomingPushData(raw: unknown): PushNotificationPayload {
  const defaults: PushNotificationPayload = {
    title: 'Grade 9 Hub',
    body: 'You have a new update from Mr. Kasrawan.',
    url: '/?tab=notifications',
    tab: 'notifications',
    tag: 'grade9hub-notification',
  };

  if (!raw || typeof raw !== 'object') {
    return defaults;
  }

  const obj = raw as Record<string, unknown>;
  const fcmNotif =
    obj.notification && typeof obj.notification === 'object'
      ? (obj.notification as Record<string, unknown>)
      : null;
  const fcmOptions =
    obj.fcmOptions && typeof obj.fcmOptions === 'object'
      ? (obj.fcmOptions as Record<string, unknown>)
      : null;
  const nestedData =
    obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : {};

  const title =
    (typeof obj.title === 'string' && obj.title.trim()) ||
    (fcmNotif && typeof fcmNotif.title === 'string' && fcmNotif.title.trim()) ||
    (typeof nestedData.title === 'string' && nestedData.title.trim()) ||
    defaults.title;

  const body =
    (typeof obj.body === 'string' && obj.body.trim()) ||
    (fcmNotif && typeof fcmNotif.body === 'string' && fcmNotif.body.trim()) ||
    (typeof nestedData.body === 'string' && nestedData.body.trim()) ||
    (typeof obj.fullBody === 'string' && obj.fullBody.trim()) ||
    (typeof nestedData.fullBody === 'string' && nestedData.fullBody.trim()) ||
    defaults.body;

  const tab =
    (typeof obj.tab === 'string' && obj.tab) ||
    (typeof nestedData.tab === 'string' && nestedData.tab) ||
    'notifications';

  const url =
    (typeof obj.url === 'string' && obj.url) ||
    (fcmOptions && typeof fcmOptions.link === 'string' && fcmOptions.link) ||
    (typeof nestedData.url === 'string' && nestedData.url) ||
    `/?tab=${encodeURIComponent(tab)}`;

  const rawAnnId = obj.announcementId ?? nestedData.announcementId;
  const rawNotifId = obj.notificationId ?? nestedData.notificationId;
  const rawPeerId = obj.peerId ?? nestedData.peerId;
  const parsedAnnId = rawAnnId !== undefined ? Number(rawAnnId) : NaN;
  const parsedNotifId = rawNotifId !== undefined ? Number(rawNotifId) : NaN;
  const parsedPeerId = rawPeerId !== undefined ? Number(rawPeerId) : NaN;

  const rawTag =
    (typeof obj.tag === 'string' && obj.tag) ||
    (fcmNotif && typeof fcmNotif.tag === 'string' && fcmNotif.tag) ||
    (typeof nestedData.tag === 'string' && nestedData.tag) ||
    '';
  const normalizedRawTag = rawTag.startsWith('grade9hub-ann-')
    ? `grade9hub-announcement-${rawTag.slice('grade9hub-ann-'.length)}`
    : rawTag;

  const tag =
    normalizedRawTag ||
    (Number.isFinite(parsedAnnId) && parsedAnnId > 0
      ? `grade9hub-announcement-${parsedAnnId}`
      : Number.isFinite(parsedNotifId) && parsedNotifId > 0
      ? `grade9hub-notif-${parsedNotifId}`
      : Number.isFinite(parsedPeerId) && parsedPeerId > 0
      ? `grade9hub-dm-${parsedPeerId}`
      : defaults.tag);

  const createdAtMs =
    parseSwTimestampMs(obj.createdAtMs ?? nestedData.createdAtMs) || undefined;
  const dispatchedAtMs =
    parseSwTimestampMs(obj.dispatchedAtMs ?? nestedData.dispatchedAtMs) || undefined;

  return {
    title: String(title).slice(0, 120),
    body: String(body).slice(0, 300),
    fullBody:
      (typeof obj.fullBody === 'string' && obj.fullBody) ||
      (typeof nestedData.fullBody === 'string' && nestedData.fullBody) ||
      String(body),
    url: String(url),
    tab: String(tab),
    tag: String(tag),
    icon:
      (typeof obj.icon === 'string' && obj.icon) ||
      (fcmNotif && typeof fcmNotif.icon === 'string' ? fcmNotif.icon : undefined),
    badge: typeof obj.badge === 'string' ? obj.badge : undefined,
    lang: typeof obj.lang === 'string' ? obj.lang : undefined,
    dir: obj.dir === 'rtl' || obj.dir === 'ltr' || obj.dir === 'auto' ? obj.dir : undefined,
    timestamp: parseSwTimestampMs(obj.timestamp) || createdAtMs || Date.now(),
    renotify: typeof obj.renotify === 'boolean' ? obj.renotify : undefined,
    requireInteraction:
      typeof obj.requireInteraction === 'boolean'
        ? obj.requireInteraction
        : typeof nestedData.requireInteraction === 'boolean'
        ? nestedData.requireInteraction
        : undefined,
    notificationId:
      Number.isFinite(parsedNotifId) && parsedNotifId > 0 ? parsedNotifId : undefined,
    category:
      (typeof obj.category === 'string' && obj.category) ||
      (typeof nestedData.category === 'string' ? nestedData.category : undefined),
    authorName:
      (typeof obj.authorName === 'string' && obj.authorName) ||
      (typeof nestedData.authorName === 'string' ? nestedData.authorName : undefined),
    attachmentName:
      (typeof obj.attachmentName === 'string' && obj.attachmentName) ||
      (typeof nestedData.attachmentName === 'string' ? nestedData.attachmentName : undefined),
    createdAtIso:
      (typeof obj.createdAtIso === 'string' && obj.createdAtIso) ||
      (typeof nestedData.createdAtIso === 'string' ? nestedData.createdAtIso : undefined),
    createdAtMs,
    dispatchedAtMs,
    data: {
      ...nestedData,
      ...(Number.isFinite(parsedAnnId) && parsedAnnId > 0 ? { announcementId: parsedAnnId } : {}),
      ...(Number.isFinite(parsedNotifId) && parsedNotifId > 0
        ? { notificationId: parsedNotifId }
        : {}),
    },
  };
}

self.addEventListener('install', (event: ExtendableEvent) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event: ExtendableEvent) => {
  event.waitUntil(
    (async () => {
      try {
        if (typeof caches !== 'undefined') {
          const keys = await caches.keys();
          await Promise.all(
            keys
              .filter((k) => k.startsWith('grade9hub-html-') && k !== HTML_CACHE_NAME)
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

const SW_TAG_DEDUPE_MS = 90_000;
const recentSwPushTags = new Map<string, number>();

function isGenericSwTag(tag: string): boolean {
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

function pruneSwTags(now: number): void {
  for (const [k, ts] of recentSwPushTags.entries()) {
    if (now - ts > SW_TAG_DEDUPE_MS) recentSwPushTags.delete(k);
  }
}

function buildSwTagAliases(tag: string, data?: Record<string, unknown>): string[] {
  const aliases = new Set<string>();
  const normalizedTag = tag.startsWith('grade9hub-ann-')
    ? `grade9hub-announcement-${tag.slice('grade9hub-ann-'.length)}`
    : tag;
  if (!isGenericSwTag(normalizedTag)) aliases.add(normalizedTag);
  const annId = Number(data?.announcementId);
  if (Number.isFinite(annId) && annId > 0) aliases.add(`grade9hub-announcement-${annId}`);
  const notifId = Number(data?.notificationId);
  if (Number.isFinite(notifId) && notifId > 0) aliases.add(`grade9hub-notif-${notifId}`);
  const peerId = Number(data?.peerId);
  if (Number.isFinite(peerId) && peerId > 0) aliases.add(`grade9hub-dm-${peerId}`);
  return Array.from(aliases);
}

function markSwAliasesSeen(aliases: string[]): void {
  const now = Date.now();
  pruneSwTags(now);
  for (const raw of aliases) {
    if (typeof raw !== 'string') continue;
    const normalized = raw.trim().startsWith('grade9hub-ann-')
      ? `grade9hub-announcement-${raw.trim().slice('grade9hub-ann-'.length)}`
      : raw.trim();
    if (!isGenericSwTag(normalized)) {
      recentSwPushTags.set(normalized, now);
    }
  }
}

function checkAndMarkSwTag(tag: string, data?: Record<string, unknown>): boolean {
  const aliases = buildSwTagAliases(tag, data);
  if (aliases.length === 0) return false;
  const now = Date.now();
  pruneSwTags(now);
  const alreadySeen = aliases.some((alias) => {
    const prev = recentSwPushTags.get(alias);
    return Boolean(prev && now - prev <= SW_TAG_DEDUPE_MS);
  });
  for (const alias of aliases) {
    recentSwPushTags.set(alias, now);
  }
  return alreadySeen;
}

function applySwAppBadge(count?: number): void {
  const nav = self.navigator as Navigator & {
    setAppBadge?: (contents?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };
  try {
    if (typeof count === 'number' && Number.isFinite(count)) {
      const safe = Math.max(0, Math.floor(count));
      if (safe > 0 && typeof nav.setAppBadge === 'function') {
        void nav.setAppBadge(safe).catch(() => {});
      } else if (safe === 0 && typeof nav.clearAppBadge === 'function') {
        void nav.clearAppBadge().catch(() => {});
      }
    } else if (typeof nav.setAppBadge === 'function') {
      void nav.setAppBadge().catch(() => {});
    }
  } catch {
    // ignore unsupported Badging API errors
  }
}

self.addEventListener('message', (event: ExtendableMessageEvent) => {
  const msg = event.data as { type?: string; count?: number; aliases?: string[] } | undefined;
  if (!msg) return;
  if (msg.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
  } else if (msg.type === 'SET_APP_BADGE') {
    applySwAppBadge(typeof msg.count === 'number' ? msg.count : 0);
  } else if (msg.type === 'MARK_TAG_SEEN' && Array.isArray(msg.aliases)) {
    markSwAliasesSeen(msg.aliases.slice(0, 12));
  }
});

self.skipWaiting();
clientsClaim();

// Register Network-First navigation routing BEFORE precacheAndRoute so HTML navigations
// always fetch the newest index.html & hashed chunk references after deployments.
try {
  const navStrategy = new NetworkFirst({
    cacheName: HTML_CACHE_NAME,
    networkTimeoutSeconds: 4,
    fetchOptions: {
      cache: 'no-store',
    },
    plugins: [
      {
        cacheWillUpdate: async ({ response }) => {
          if (!response || response.status !== 200) return null;
          const ct = (response.headers.get('content-type') || '').toLowerCase();
          if (ct && !ct.includes('text/html')) return null;
          return response;
        },
      },
    ],
  });

  const navigationRoute = new NavigationRoute(
    async (params) => {
      try {
        const res = await navStrategy.handle(params);
        if (res) return res;
      } catch {
        // Fall through to precached index.html offline fallback
      }
      const precached = await matchPrecache('/index.html');
      if (precached) return precached;
      const rootCached = await caches.match('/index.html');
      if (rootCached) return rootCached;
      return Response.error();
    },
    {
      denylist: [/^\/api\//, /^\/ws/, /^\/sw\.js$/, /^\/uploads\//, /^\/assets\//, /^\/chapter-qa\//],
    }
  );
  registerRoute(navigationRoute);
} catch {
  // Never fail SW initialization if NavigationRoute setup errors
}

try {
  cleanupOutdatedCaches();
  const rawManifest = self.__WB_MANIFEST || [];
  const dedupedByUrl = new Map<string, { url: string; revision: string | null }>();
  for (const entry of Array.isArray(rawManifest) ? rawManifest : []) {
    if (!entry || typeof entry.url !== 'string') continue;
    const existing = dedupedByUrl.get(entry.url);
    if (!existing || (!existing.revision && entry.revision)) {
      dedupedByUrl.set(entry.url, entry);
    }
  }
  precacheAndRoute(Array.from(dedupedByUrl.values()));
} catch {
  // Never let precache setup crash Service Worker evaluation or block PushManager
}

function broadcastToOpenClients(message: Record<string, unknown>): void {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel('grade9hub-push');
      channel.postMessage(message);
      channel.close();
    }
  } catch {
    // ignore BroadcastChannel failures on older Safari
  }
}

function sanitizeNotificationIcon(raw?: unknown): string {
  if (typeof raw !== 'string') return '/pwa-192x192.png';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return '/pwa-192x192.png';
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  if (/^https:\/\//i.test(trimmed)) return trimmed;
  return '/pwa-192x192.png';
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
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

self.addEventListener('push', (event: PushEvent) => {
  event.waitUntil(
    (async () => {
      const deliveredAtMs = Date.now();
      let payload: PushNotificationPayload = {
        title: 'Grade 9 Hub',
        body: 'You have a new update from Mr. Kasrawan.',
        fullBody: 'You have a new update from Mr. Kasrawan.',
        url: '/?tab=notifications',
        tab: 'notifications',
        tag: `grade9hub-notification-${deliveredAtMs}`,
      };

      if (event.data) {
        try {
          const parsed = event.data.json();
          payload = normalizeIncomingPushData(parsed);
        } catch {
          try {
            const rawText = event.data.text();
            if (rawText && rawText.trim()) {
              try {
                const parsedTextJson = JSON.parse(rawText);
                payload = normalizeIncomingPushData(parsedTextJson);
              } catch {
                payload.body = rawText.trim().slice(0, 300);
                payload.fullBody = rawText.trim();
              }
            }
          } catch {
            // keep safe defaults so showNotification ALWAYS executes
          }
        }
      }

      // Never return early without calling showNotification; iOS/Chrome revoke push permissions after silent pushes
      const safeTag = (payload.tag || `grade9hub-notification-${deliveredAtMs}`).slice(0, 120);
      const safeTab = typeof payload.tab === 'string' && payload.tab ? payload.tab : 'notifications';
      const safeUrl =
        typeof payload.url === 'string' && payload.url.startsWith('/')
          ? payload.url
          : `/?tab=${encodeURIComponent(safeTab)}`;

      const dispatchLatencyMs =
        payload.createdAtMs && payload.dispatchedAtMs
          ? Math.max(0, payload.dispatchedAtMs - payload.createdAtMs)
          : null;
      const totalLatencyMs = payload.createdAtMs
        ? Math.max(0, deliveredAtMs - payload.createdAtMs)
        : null;

      if (totalLatencyMs !== null || dispatchLatencyMs !== null) {
        console.debug(
          `[Grade9Hub SW] push delivered tag=${safeTag} dispatchLatency=${dispatchLatencyMs ?? 'n/a'}ms totalLatency=${totalLatencyMs ?? 'n/a'}ms`
        );
      }

      const isDuplicateSwTag = checkAndMarkSwTag(safeTag, payload.data);
      const rawUnreadBadge = payload.data?.unreadCount;
      const parsedUnreadBadge =
        rawUnreadBadge !== undefined ? Number(rawUnreadBadge) : undefined;
      if (parsedUnreadBadge !== undefined && Number.isFinite(parsedUnreadBadge)) {
        applySwAppBadge(parsedUnreadBadge);
      } else if (!isDuplicateSwTag) {
        applySwAppBadge();
      }

      const notificationOptions: NotificationOptions & {
        renotify?: boolean;
        vibrate?: number[];
        timestamp?: number;
        silent?: boolean;
      } = {
        body: payload.body || 'You have a new update.',
        icon: sanitizeNotificationIcon(payload.icon),
        badge: sanitizeNotificationIcon(payload.badge),
        tag: safeTag,
        renotify: isDuplicateSwTag ? false : Boolean(payload.renotify),
        silent: isDuplicateSwTag,
        vibrate: isDuplicateSwTag ? undefined : [180, 90, 180],
        dir: payload.dir || (payload.lang === 'ku' || payload.lang === 'ar' ? 'rtl' : 'ltr'),
        lang: payload.lang || 'en',
        timestamp: typeof payload.timestamp === 'number' ? payload.timestamp : deliveredAtMs,
        ...(typeof payload.requireInteraction === 'boolean'
          ? { requireInteraction: payload.requireInteraction }
          : {}),
        data: {
          ...(payload.data || {}),
          title: payload.title || 'Grade 9 Hub',
          body: payload.body || 'You have a new update.',
          fullBody: payload.fullBody || payload.body || 'You have a new update.',
          url: safeUrl,
          tab: safeTab,
          tag: safeTag,
          notificationId: payload.notificationId,
          category: payload.category,
          authorName: payload.authorName,
          attachmentName: payload.attachmentName,
          createdAtIso: payload.createdAtIso || new Date(deliveredAtMs).toISOString(),
          createdAtMs: payload.createdAtMs,
          dispatchedAtMs: payload.dispatchedAtMs,
          deliveredAtMs,
        },
      };

      const enrichedPayload = {
        ...payload,
        tag: safeTag,
        url: safeUrl,
        tab: safeTab,
        deliveredAtMs,
        dispatchLatencyMs,
        totalLatencyMs,
      };

      try {
        await self.registration.showNotification(
          payload.title || 'Grade 9 Hub',
          notificationOptions
        );
      } catch {
        // Fallback minimal NotificationOptions guaranteed compatible with older WebKit/Chromium
        await self.registration.showNotification(payload.title || 'Grade 9 Hub', {
          body: payload.body || 'You have a new update.',
          icon: '/pwa-192x192.png',
          badge: '/pwa-192x192.png',
          tag: safeTag,
          data: {
            url: safeUrl,
            tab: safeTab,
            title: payload.title || 'Grade 9 Hub',
            body: payload.body || 'You have a new update.',
            fullBody: payload.fullBody || payload.body || '',
          },
        });
      }

      broadcastToOpenClients({ type: 'PUSH_RECEIVED', payload: enrichedPayload });
      try {
        const clientList = await self.clients.matchAll({
          type: 'window',
          includeUncontrolled: true,
        });
        for (const client of clientList) {
          try {
            client.postMessage({ type: 'PUSH_RECEIVED', payload: enrichedPayload });
          } catch {
            // ignore postMessage failure
          }
        }
      } catch {
        // ignore clients lookup error
      }
    })()
  );
});

self.addEventListener('notificationclick', (event: NotificationEvent) => {
  event.notification.close();
  const notifData = (event.notification.data || {}) as Record<string, unknown>;
  const rawUrl = typeof notifData.url === 'string' && notifData.url ? notifData.url : '/';
  const tabFromData = typeof notifData.tab === 'string' && notifData.tab ? notifData.tab : '';
  let fullTargetUrl: URL;
  try {
    const candidate = new URL(rawUrl, self.location.origin);
    fullTargetUrl =
      candidate.origin === self.location.origin
        ? candidate
        : new URL(`/?tab=${encodeURIComponent(tabFromData || 'notifications')}`, self.location.origin);
  } catch {
    fullTargetUrl = new URL(
      `/?tab=${encodeURIComponent(tabFromData || 'notifications')}`,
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
  const resolvedCategory =
    typeof notifData.category === 'string' ? notifData.category : undefined;
  const resolvedCreatedAtIso =
    typeof notifData.createdAtIso === 'string' ? notifData.createdAtIso : undefined;

  // For cold starts (when clients.openWindow launches the app from killed state), include compact fallback
  // params when opening Notifications so the detail modal works immediately even before DB hydration.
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

  const resolvedRelativeUrl = `${fullTargetUrl.pathname}${fullTargetUrl.search}`;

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

      // Prefer an already-visible same-origin tab, falling back to any open origin tab.
      const sortedClients = [...clientList].sort((a, b) => {
        const aVis = (a as WindowClient).visibilityState === 'visible' ? 1 : 0;
        const bVis = (b as WindowClient).visibilityState === 'visible' ? 1 : 0;
        return bVis - aVis;
      });

      for (const client of sortedClients) {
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
              if (
                currentUrl.origin === self.location.origin &&
                currentUrl.search !== fullTargetUrl.search
              ) {
                await client.navigate(fullTargetUrl.href);
              }
            } catch {
              // ignore navigate restrictions on certain WebKit contexts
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
  const pushEvent = event as ExtendableEvent & {
    oldSubscription?: PushSubscription | null;
    newSubscription?: PushSubscription | null;
  };
  pushEvent.waitUntil(
    (async () => {
      let nextSub = pushEvent.newSubscription || null;
      if (!nextSub) {
        try {
          let applicationServerKey: BufferSource | undefined =
            pushEvent.oldSubscription?.options?.applicationServerKey || undefined;
          if (!applicationServerKey) {
            const keyRes = await fetch('/api/push/vapid-public-key', { cache: 'no-store' });
            const keyData = (await keyRes.json().catch(() => ({}))) as { publicKey?: string | null };
            if (typeof keyData.publicKey === 'string' && keyData.publicKey.trim()) {
              applicationServerKey = urlBase64ToUint8Array(
                keyData.publicKey.trim()
              ) as unknown as BufferSource;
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
        // ignore background sync failure when offline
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
