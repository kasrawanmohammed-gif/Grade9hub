import { ensureServiceWorkerActive } from './serviceWorker';

export interface DeviceScreenNotificationOptions {
  tag?: string;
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

const TAG_DEDUPE_WINDOW_MS = 60_000;
const recentAlertTags = new Map<string, number>();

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
  if (opts.announcementId !== undefined && opts.announcementId !== null && String(opts.announcementId).trim()) {
    return `grade9hub-announcement-${String(opts.announcementId).trim()}`;
  }
  if (opts.notificationId !== undefined && opts.notificationId !== null && String(opts.notificationId).trim()) {
    return `grade9hub-notif-${String(opts.notificationId).trim()}`;
  }
  if (opts.dmPeerId !== undefined && opts.dmPeerId !== null && String(opts.dmPeerId).trim()) {
    return `grade9hub-dm-${String(opts.dmPeerId).trim()}`;
  }
  return opts.fallback || `grade9hub-notif-${Date.now()}`;
}

export function markNotificationTagSeen(tag: string): void {
  if (!tag || tag === 'grade9hub-notification' || tag === 'grade9hub-test') return;
  const now = Date.now();
  for (const [k, ts] of recentAlertTags.entries()) {
    if (now - ts > TAG_DEDUPE_WINDOW_MS) {
      recentAlertTags.delete(k);
    }
  }
  recentAlertTags.set(tag, now);
}

export function shouldSuppressDuplicateTag(tag: string): boolean {
  if (!tag || tag === 'grade9hub-notification' || tag === 'grade9hub-test') return false;
  const now = Date.now();
  for (const [k, ts] of recentAlertTags.entries()) {
    if (now - ts > TAG_DEDUPE_WINDOW_MS) {
      recentAlertTags.delete(k);
    }
  }
  const prev = recentAlertTags.get(tag);
  return Boolean(prev && now - prev <= TAG_DEDUPE_WINDOW_MS);
}

function sanitizeLocalNotificationIcon(raw?: string): string {
  if (!raw || raw.length > 512) return '/pwa-192x192.png';
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
  if (/^https:\/\//i.test(raw)) return raw;
  return '/pwa-192x192.png';
}

/**
 * Triggers a device/screen notification reliably across Desktop Chrome/Safari,
 * Android Chrome, and installed iOS/Android PWAs with 60s cross-channel deduplication
 * by preferring `ServiceWorkerRegistration.showNotification` and falling back to `new Notification`.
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
  const tag = normalizeCanonicalNotificationTag({
    tag: options.tag,
    fallback: `grade9hub-notif-${Date.now()}`,
  });

  if (shouldSuppressDuplicateTag(tag)) {
    return false;
  }
  markNotificationTagSeen(tag);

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
          renotify: true,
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
