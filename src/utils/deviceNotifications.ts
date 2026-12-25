import { ensureServiceWorkerActive } from './serviceWorker';

export interface DeviceScreenNotificationOptions {
  tag?: string;
  notificationId?: number | string | null;
  announcementId?: number | string | null;
  dmPeerId?: number | string | null;
  tab?: string;
  url?: string;
  icon?: string;
  lang?: string;
  dir?: 'ltr' | 'rtl' | 'auto';
  data?: Record<string, unknown>;
  requireInteraction?: boolean;
  createdAtMs?: number;
  dispatchedAtMs?: number;
}

const TAG_DEDUPE_WINDOW_MS = 90_000;
const SEEN_TAGS_SESSION_KEY = 'grade9hub_seen_notif_tags_v1';
const MAX_PERSISTED_SEEN_TAGS = 80;
const recentAlertTags = new Map<string, number>();
let sessionTagsHydrated = false;

function pruneExpiredTags(now: number): void {
  for (const [k, ts] of recentAlertTags.entries()) {
    if (now - ts > TAG_DEDUPE_WINDOW_MS) {
      recentAlertTags.delete(k);
    }
  }
}

function hydrateSessionTagsOnce(): void {
  if (sessionTagsHydrated) return;
  sessionTagsHydrated = true;
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    const raw = window.sessionStorage.getItem(SEEN_TAGS_SESSION_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, number>;
    const now = Date.now();
    if (parsed && typeof parsed === 'object') {
      for (const [k, ts] of Object.entries(parsed)) {
        if (typeof ts === 'number' && now - ts <= TAG_DEDUPE_WINDOW_MS) {
          recentAlertTags.set(k, ts);
        }
      }
    }
  } catch {
    // ignore sessionStorage read restrictions
  }
}

function persistSessionTags(): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    const entries = Array.from(recentAlertTags.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_PERSISTED_SEEN_TAGS);
    const obj: Record<string, number> = {};
    for (const [k, ts] of entries) {
      obj[k] = ts;
    }
    window.sessionStorage.setItem(SEEN_TAGS_SESSION_KEY, JSON.stringify(obj));
  } catch {
    // ignore sessionStorage quota errors
  }
}

function isGenericTag(tag: string): boolean {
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

export function normalizeCanonicalNotificationTag(opts: {
  tag?: string | null;
  announcementId?: number | string | null;
  notificationId?: number | string | null;
  dmPeerId?: number | string | null;
  fallback?: string;
}): string {
  const rawTag = (opts.tag || '').trim();
  if (rawTag) {
    // Normalize legacy `grade9hub-ann-<id>` to `grade9hub-announcement-<id>`
    if (rawTag.startsWith('grade9hub-ann-')) {
      return `grade9hub-announcement-${rawTag.slice('grade9hub-ann-'.length)}`;
    }
    return rawTag;
  }
  if (
    opts.announcementId !== undefined &&
    opts.announcementId !== null &&
    String(opts.announcementId).trim()
  ) {
    return `grade9hub-announcement-${String(opts.announcementId).trim()}`;
  }
  if (
    opts.notificationId !== undefined &&
    opts.notificationId !== null &&
    String(opts.notificationId).trim()
  ) {
    return `grade9hub-notif-${String(opts.notificationId).trim()}`;
  }
  if (opts.dmPeerId !== undefined && opts.dmPeerId !== null && String(opts.dmPeerId).trim()) {
    return `grade9hub-dm-${String(opts.dmPeerId).trim()}`;
  }
  return opts.fallback || `grade9hub-notif-${Date.now()}`;
}

export function buildNotificationTagAliases(opts: {
  tag?: string | null;
  announcementId?: number | string | null;
  notificationId?: number | string | null;
  dmPeerId?: number | string | null;
}): string[] {
  const aliases = new Set<string>();
  const rawTag = (opts.tag || '').trim();
  if (rawTag) {
    const normalized = rawTag.startsWith('grade9hub-ann-')
      ? `grade9hub-announcement-${rawTag.slice('grade9hub-ann-'.length)}`
      : rawTag;
    if (!isGenericTag(normalized)) {
      aliases.add(normalized);
    }
  }
  if (
    opts.announcementId !== undefined &&
    opts.announcementId !== null &&
    String(opts.announcementId).trim() &&
    Number(opts.announcementId) !== 0
  ) {
    aliases.add(`grade9hub-announcement-${String(opts.announcementId).trim()}`);
  }
  if (
    opts.notificationId !== undefined &&
    opts.notificationId !== null &&
    String(opts.notificationId).trim() &&
    Number(opts.notificationId) !== 0
  ) {
    aliases.add(`grade9hub-notif-${String(opts.notificationId).trim()}`);
  }
  if (
    opts.dmPeerId !== undefined &&
    opts.dmPeerId !== null &&
    String(opts.dmPeerId).trim() &&
    Number(opts.dmPeerId) !== 0
  ) {
    aliases.add(`grade9hub-dm-${String(opts.dmPeerId).trim()}`);
  }
  return Array.from(aliases);
}

function postMarkTagSeenToSw(aliases: string[]): void {
  if (!aliases.length || typeof navigator === 'undefined') return;
  try {
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({
        type: 'MARK_TAG_SEEN',
        aliases: aliases.slice(0, 12),
      });
    }
  } catch {
    // ignore SW postMessage error
  }
}

export function markNotificationTagSeen(tag: string): void {
  if (isGenericTag(tag)) return;
  hydrateSessionTagsOnce();
  const now = Date.now();
  pruneExpiredTags(now);
  recentAlertTags.set(tag, now);
  persistSessionTags();
  postMarkTagSeenToSw([tag]);
}

export function markNotificationAliasesSeen(opts: {
  tag?: string | null;
  announcementId?: number | string | null;
  notificationId?: number | string | null;
  dmPeerId?: number | string | null;
}): void {
  const aliases = buildNotificationTagAliases(opts);
  if (aliases.length === 0) return;
  hydrateSessionTagsOnce();
  const now = Date.now();
  pruneExpiredTags(now);
  for (const alias of aliases) {
    recentAlertTags.set(alias, now);
  }
  persistSessionTags();
  postMarkTagSeenToSw(aliases);
}

export function shouldSuppressDuplicateTag(tag: string): boolean {
  if (isGenericTag(tag)) return false;
  hydrateSessionTagsOnce();
  const now = Date.now();
  pruneExpiredTags(now);
  const prev = recentAlertTags.get(tag);
  return Boolean(prev && now - prev <= TAG_DEDUPE_WINDOW_MS);
}

export function shouldSuppressDuplicateAliases(opts: {
  tag?: string | null;
  announcementId?: number | string | null;
  notificationId?: number | string | null;
  dmPeerId?: number | string | null;
}): boolean {
  const aliases = buildNotificationTagAliases(opts);
  if (aliases.length === 0) return false;
  hydrateSessionTagsOnce();
  const now = Date.now();
  pruneExpiredTags(now);
  return aliases.some((alias) => {
    const prev = recentAlertTags.get(alias);
    return Boolean(prev && now - prev <= TAG_DEDUPE_WINDOW_MS);
  });
}

function sanitizeLocalNotificationIcon(raw?: string): string {
  if (!raw || raw.length > 512) return '/pwa-192x192.png';
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
  if (/^https:\/\//i.test(raw)) return raw;
  return '/pwa-192x192.png';
}

export function syncAppUnreadBadge(count: number): void {
  if (typeof navigator === 'undefined') return;
  const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  const nav = navigator as Navigator & {
    setAppBadge?: (contents?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };
  try {
    if (safeCount > 0 && typeof nav.setAppBadge === 'function') {
      void nav.setAppBadge(safeCount).catch(() => {});
    } else if (safeCount === 0 && typeof nav.clearAppBadge === 'function') {
      void nav.clearAppBadge().catch(() => {});
    }
  } catch {
    // ignore unsupported Badging API errors
  }

  try {
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({
        type: 'SET_APP_BADGE',
        count: safeCount,
      });
    }
  } catch {
    // ignore SW controller postMessage error
  }
}

/**
 * Triggers a device/screen notification reliably across Desktop Chrome/Safari,
 * Android Chrome, and installed iOS/Android PWAs with 90s cross-channel alias
 * deduplication so Firestore onSnapshot, WebSocket /ws, FCM, and SW push never duplicate.
 */
export async function showDeviceScreenNotification(
  title: string,
  body: string,
  options: DeviceScreenNotificationOptions = {}
): Promise<boolean> {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return false;
  }
  try {
    if (window.Notification.permission !== 'granted') {
      return false;
    }
  } catch {
    return false;
  }

  const safeTitle = String(title || 'Grade 9 Hub').trim().slice(0, 120) || 'Grade 9 Hub';
  const safeBody = String(body || '').trim().slice(0, 300);

  const aliasInput = {
    tag: options.tag,
    notificationId:
      options.notificationId ?? (options.data?.notificationId as string | number | undefined),
    announcementId:
      options.announcementId ?? (options.data?.announcementId as string | number | undefined),
    dmPeerId: options.dmPeerId ?? (options.data?.peerId as string | number | undefined),
  };
  const tag = normalizeCanonicalNotificationTag({
    ...aliasInput,
    fallback: `grade9hub-notif-${Date.now()}`,
  });

  if (shouldSuppressDuplicateAliases(aliasInput) || shouldSuppressDuplicateTag(tag)) {
    return false;
  }
  markNotificationAliasesSeen({ ...aliasInput, tag });

  const tab = options.tab || 'notifications';
  const url = options.url || `/?tab=${encodeURIComponent(tab)}`;
  const icon = sanitizeLocalNotificationIcon(options.icon);
  const nowMs = Date.now();

  if (options.createdAtMs && options.createdAtMs > 0) {
    const totalLatencyMs = Math.max(0, nowMs - options.createdAtMs);
    console.debug(`[Grade9Hub Push] delivered tag=${tag} latency=${totalLatencyMs}ms`);
  }

  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      const registration = await ensureServiceWorkerActive({ timeoutMs: 2500 });

      if (registration && typeof registration.showNotification === 'function') {
        const swOptions: NotificationOptions & {
          renotify?: boolean;
          vibrate?: number[];
          timestamp?: number;
        } = {
          body: safeBody,
          icon,
          badge: '/pwa-192x192.png',
          tag,
          renotify: false,
          vibrate: [180, 90, 180],
          dir: options.dir || (options.lang === 'ku' || options.lang === 'ar' ? 'rtl' : 'ltr'),
          lang: options.lang || 'en',
          timestamp: options.createdAtMs && options.createdAtMs > 0 ? options.createdAtMs : nowMs,
          requireInteraction: Boolean(options.requireInteraction),
          data: {
            ...(options.data || {}),
            title: safeTitle,
            body: safeBody,
            fullBody: String((options.data?.fullBody as string | undefined) || body || safeBody),
            url,
            tab,
            tag,
            ...(aliasInput.notificationId !== undefined
              ? { notificationId: aliasInput.notificationId }
              : {}),
            ...(aliasInput.announcementId !== undefined
              ? { announcementId: aliasInput.announcementId }
              : {}),
            ...(aliasInput.dmPeerId !== undefined ? { peerId: aliasInput.dmPeerId } : {}),
            createdAtIso: new Date(
              options.createdAtMs && options.createdAtMs > 0 ? options.createdAtMs : nowMs
            ).toISOString(),
          },
        };
        await registration.showNotification(safeTitle, swOptions);
        return true;
      }
    } catch {
      // Fall through to standard Notification constructor
    }
  }

  try {
    const notification = new window.Notification(safeTitle, {
      body: safeBody,
      icon,
      tag,
      dir: options.dir || (options.lang === 'ku' || options.lang === 'ar' ? 'rtl' : 'ltr'),
      lang: options.lang || 'en',
    });
    notification.onclick = () => {
      try {
        window.focus();
      } catch {
        // ignore focus restriction
      }
      notification.close();
    };
    return true;
  } catch {
    return false;
  }
}
