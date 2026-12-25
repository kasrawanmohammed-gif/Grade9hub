import * as webPushNs from 'web-push';
import type webPushTypes from 'web-push';
import { db } from './db.ts';

const webpush = ((webPushNs as unknown as { default?: typeof webPushTypes }).default ||
  webPushNs) as typeof webPushTypes;

export type PushLang = 'en' | 'ku' | 'ar';

interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

function cleanEnvValue(raw?: string): string {
  const trimmed = String(raw || '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function cleanVapidKey(raw?: string): string {
  return cleanEnvValue(raw)
    .replace(/\s+/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function pickFirstCleanedVapidKey(...candidates: Array<string | undefined>): string {
  for (const candidate of candidates) {
    const cleaned = cleanVapidKey(candidate);
    if (cleaned) return cleaned;
  }
  return '';
}

function normalizeVapidSubject(raw?: string): { subject: string; fromEnv: boolean } {
  const cleaned = cleanEnvValue(raw);
  if (!cleaned) return { subject: 'mailto:mohamdm791@gmail.com', fromEnv: false };
  if (/^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(cleaned)) {
    return { subject: `mailto:${cleaned.slice(7).trim()}`, fromEnv: true };
  }
  if (/^https:\/\/[^\s]+$/i.test(cleaned)) {
    return { subject: cleaned, fromEnv: true };
  }
  if (/^http:\/\/[^\s]+$/i.test(cleaned) && !/^http:\/\/localhost(?::|\/|$)/i.test(cleaned)) {
    return { subject: `https://${cleaned.slice(7)}`, fromEnv: true };
  }
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) {
    return { subject: `mailto:${cleaned}`, fromEnv: true };
  }
  if (/^[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s]*)?$/i.test(cleaned)) {
    return { subject: `https://${cleaned}`, fromEnv: true };
  }
  return { subject: 'mailto:mohamdm791@gmail.com', fromEnv: false };
}

function getOrCreateSqliteVapidKeys(): VapidKeys {
  const pubRow = db
    .prepare("SELECT value FROM app_settings WHERE key = 'vapid_public_key'")
    .get() as { value: string } | undefined;
  const privRow = db
    .prepare("SELECT value FROM app_settings WHERE key = 'vapid_private_key'")
    .get() as { value: string } | undefined;

  if (pubRow?.value && privRow?.value) {
    return { publicKey: pubRow.value, privateKey: privRow.value };
  }

  const generated = webpush.generateVAPIDKeys();
  const upsert = db.prepare(
    'INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)'
  );
  upsert.run('vapid_public_key', generated.publicKey);
  upsert.run('vapid_private_key', generated.privateKey);
  return generated;
}

let vapidSource: 'env' | 'sqlite' = 'sqlite';
let vapidChecks = { hasPublicKey: false, hasPrivateKey: false, hasSubject: false };

function initVapidDetails(): VapidKeys {
  const envPublic = pickFirstCleanedVapidKey(
    process.env.VAPID_PUBLIC_KEY,
    process.env.VITE_VAPID_PUBLIC_KEY,
    process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY,
    process.env.WEB_PUSH_PUBLIC_KEY
  );
  const envPrivate = pickFirstCleanedVapidKey(
    process.env.VAPID_PRIVATE_KEY,
    process.env.WEB_PUSH_PRIVATE_KEY
  );
  const { subject, fromEnv: subjectFromEnv } = normalizeVapidSubject(process.env.VAPID_SUBJECT);
  vapidChecks = {
    hasPublicKey: Boolean(envPublic),
    hasPrivateKey: Boolean(envPrivate),
    hasSubject: subjectFromEnv,
  };

  if (envPublic && envPrivate) {
    try {
      webpush.setVapidDetails(subject, envPublic, envPrivate);
      vapidSource = 'env';
      return { publicKey: envPublic, privateKey: envPrivate };
    } catch (err) {
      console.warn('[push] Invalid VAPID_* environment variables; falling back to local keys:', err);
    }
  }

  const localKeys = getOrCreateSqliteVapidKeys();
  webpush.setVapidDetails(subject, localKeys.publicKey, localKeys.privateKey);
  vapidSource = 'sqlite';
  return localKeys;
}

const vapidKeys = initVapidDetails();

export function getPublicVapidKey(): string {
  return vapidKeys.publicKey;
}

export function getVapidKeyMeta(): {
  source: 'env' | 'sqlite';
  checks: { hasPublicKey: boolean; hasPrivateKey: boolean; hasSubject: boolean };
} {
  return { source: vapidSource, checks: vapidChecks };
}

export function normalizePushLang(raw: unknown): PushLang {
  if (raw === 'ku' || raw === 'ar') return raw;
  return 'en';
}

export function sanitizePushIconUrl(raw?: string | null): string {
  const val = String(raw || '').trim();
  if (!val || val.length > 512) return '/pwa-192x192.png';
  if (val.startsWith('/') && !val.startsWith('//')) return val;
  if (/^https:\/\//i.test(val)) return val;
  return '/pwa-192x192.png';
}

export function parseTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as { seconds?: unknown; _seconds?: unknown; toMillis?: () => number };
    if (typeof obj.toMillis === 'function') {
      try {
        const ms = obj.toMillis();
        if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
      } catch {
        // ignore invalid Timestamp object
      }
    }
    const sec = Number(obj.seconds ?? obj._seconds);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.round(sec * 1000);
    }
  }
  return 0;
}

export interface PushPayload {
  title: string;
  body: string;
  fullBody?: string;
  url?: string;
  tab?: string;
  tag?: string;
  icon?: string;
  badge?: string;
  lang?: PushLang;
  dir?: 'ltr' | 'rtl';
  timestamp?: number;
  createdAtMs?: number;
  dispatchedAtMs?: number;
  renotify?: boolean;
  data?: Record<string, unknown>;
}

interface StoredPushSubRow {
  id: number;
  user_id: number;
  endpoint: string;
  keys_p256dh: string;
  keys_auth: string;
  role: string;
  lang: string;
}

export type LocalizedPushFactory = (lang: PushLang) => PushPayload;

function buildWirePayload(
  payload: PushPayload,
  subLang: PushLang,
  fallbackCreatedAtMs: number,
  dispatchedAtMs: number
): string {
  const lang = payload.lang || subLang || 'en';
  const dir: 'ltr' | 'rtl' = payload.dir || (lang === 'en' ? 'ltr' : 'rtl');
  const safeTab = payload.tab || 'notifications';
  const safeUrl =
    payload.url && payload.url.startsWith('/')
      ? payload.url
      : `/?tab=${encodeURIComponent(safeTab)}`;
  const createdAtMs = parseTimestampMs(payload.createdAtMs) || fallbackCreatedAtMs;
  const safeBody = String(payload.body || '').trim().slice(0, 280);
  const safeFullBody = String(payload.fullBody || payload.body || '').trim().slice(0, 1200);

  const normalized: PushPayload = {
    title: String(payload.title || 'Grade 9 Hub').trim().slice(0, 120) || 'Grade 9 Hub',
    body: safeBody,
    fullBody: safeFullBody || safeBody,
    url: safeUrl,
    tab: safeTab,
    tag: String(payload.tag || 'grade9hub-notification').slice(0, 120),
    icon: sanitizePushIconUrl(payload.icon),
    badge: '/pwa-192x192.png',
    lang,
    dir,
    timestamp: payload.timestamp || dispatchedAtMs,
    createdAtMs,
    dispatchedAtMs,
    renotify: payload.renotify !== false,
    data: {
      ...(payload.data || {}),
      url: safeUrl,
      tab: safeTab,
      fullBody: safeFullBody || safeBody,
      createdAtMs,
      dispatchedAtMs,
    },
  };

  return JSON.stringify(normalized);
}

function isUnregisteredPushError(err: unknown): boolean {
  const pushErr = err as { statusCode?: number; body?: unknown; message?: string };
  if (pushErr?.statusCode === 404 || pushErr?.statusCode === 410) {
    return true;
  }
  const errText = `${String(pushErr?.body || '')} ${String(pushErr?.message || '')}`.toLowerCase();
  if (
    pushErr?.statusCode === 400 ||
    pushErr?.statusCode === 401 ||
    pushErr?.statusCode === 403
  ) {
    if (
      errText.includes('vapid') ||
      errText.includes('sender-id') ||
      errText.includes('mismatched') ||
      errText.includes('invalidendpoint') ||
      errText.includes('invalid subscription') ||
      errText.includes('badjwt') ||
      errText.includes('baddevicetoken')
    ) {
      return true;
    }
  }
  return (
    errText.includes('notregistered') ||
    errText.includes('unregistered') ||
    errText.includes('invalidregistration') ||
    errText.includes('registration-token-not-registered') ||
    errText.includes('invalid-registration-token') ||
    errText.includes('unsubscribed or expired') ||
    errText.includes('push subscription has unsubscribed') ||
    errText.includes('subscription no longer valid')
  );
}

export interface PushDeliveryErrorDetail {
  host: string;
  statusCode?: number;
  message: string;
  unregistered: boolean;
}

export interface PushDeliveryResult {
  targetCount: number;
  sent: number;
  failed: number;
  removed: number;
  createdAtMs: number;
  dispatchedAtMs: number;
  dispatchLatencyMs: number;
  errors: PushDeliveryErrorDetail[];
}

function emptyDeliveryResult(payloadOrFactory?: PushPayload | LocalizedPushFactory): PushDeliveryResult {
  const now = Date.now();
  const createdAtMs =
    payloadOrFactory && typeof payloadOrFactory !== 'function'
      ? parseTimestampMs(payloadOrFactory.createdAtMs) || now
      : now;
  return {
    targetCount: 0,
    sent: 0,
    failed: 0,
    removed: 0,
    createdAtMs,
    dispatchedAtMs: now,
    dispatchLatencyMs: Math.max(0, now - createdAtMs),
    errors: [],
  };
}

async function deliverToRows(
  subs: StoredPushSubRow[],
  payloadOrFactory: PushPayload | LocalizedPushFactory
): Promise<PushDeliveryResult> {
  const startedAtMs = Date.now();
  const baseCreatedAtMs =
    typeof payloadOrFactory !== 'function'
      ? parseTimestampMs(payloadOrFactory.createdAtMs) || startedAtMs
      : startedAtMs;

  let sent = 0;
  let failed = 0;
  const staleIds: number[] = [];
  const errors: PushDeliveryErrorDetail[] = [];

  // Pre-serialize once per language for sub-millisecond O(L) payload construction
  const wireByLang = new Map<PushLang, string>();
  const dispatchedAtMs = Date.now();

  const results = await Promise.allSettled(
    subs.map(async (sub) => {
      const subLang = normalizePushLang(sub.lang);
      let wireBody = wireByLang.get(subLang);
      if (!wireBody) {
        const resolvedPayload =
          typeof payloadOrFactory === 'function' ? payloadOrFactory(subLang) : payloadOrFactory;
        wireBody = buildWirePayload(resolvedPayload, subLang, baseCreatedAtMs, dispatchedAtMs);
        wireByLang.set(subLang, wireBody);
      }

      try {
        await webpush.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: {
              p256dh: sub.keys_p256dh,
              auth: sub.keys_auth,
            },
          },
          wireBody,
          {
            TTL: 86400,
            urgency: 'high',
            timeout: 9000,
          }
        );
        return { ok: true as const, id: sub.id };
      } catch (err: unknown) {
        const pushErr = err as { statusCode?: number; message?: string };
        let endpointHost = 'unknown';
        try {
          endpointHost = new URL(sub.endpoint).host;
        } catch {
          // ignore invalid URL
        }
        const shortMsg = String(pushErr?.message || 'Push delivery failed').slice(0, 140);
        const unregistered = isUnregisteredPushError(err);
        console.warn(
          `[server/push] delivery failed host=${endpointHost} status=${pushErr?.statusCode ?? 'err'} msg=${shortMsg}`
        );
        return {
          ok: false as const,
          id: sub.id,
          unregistered,
          detail: {
            host: endpointHost,
            ...(typeof pushErr?.statusCode === 'number' ? { statusCode: pushErr.statusCode } : {}),
            message: shortMsg,
            unregistered,
          } as PushDeliveryErrorDetail,
        };
      }
    })
  );

  for (const r of results) {
    if (r.status === 'fulfilled') {
      if (r.value.ok) {
        sent += 1;
      } else {
        failed += 1;
        errors.push(r.value.detail);
        if (r.value.unregistered) {
          staleIds.push(r.value.id);
        }
      }
    } else {
      failed += 1;
      errors.push({
        host: 'unknown',
        message: r.reason instanceof Error ? r.reason.message.slice(0, 140) : 'Unhandled delivery error',
        unregistered: false,
      });
    }
  }

  let removed = 0;
  if (staleIds.length > 0) {
    const deleteStmt = db.prepare('DELETE FROM push_subscriptions WHERE id = ?');
    const tx = db.transaction((ids: number[]) => {
      for (const id of ids) {
        deleteStmt.run(id);
      }
    });
    tx(Array.from(new Set(staleIds)));
    removed = staleIds.length;
  }

  const finishedAtMs = Date.now();
  const dispatchLatencyMs = Math.max(0, finishedAtMs - baseCreatedAtMs);
  console.log(
    `[server/push] fanout targets=${subs.length} sent=${sent} failed=${failed} removed=${removed} execMs=${
      finishedAtMs - startedAtMs
    } e2eLatencyMs=${dispatchLatencyMs}`
  );

  return {
    targetCount: subs.length,
    sent,
    failed,
    removed,
    createdAtMs: baseCreatedAtMs,
    dispatchedAtMs: finishedAtMs,
    dispatchLatencyMs,
    errors: errors.slice(0, 10),
  };
}

export async function sendPushToUser(
  userId: number,
  payloadOrFactory: PushPayload | LocalizedPushFactory
): Promise<PushDeliveryResult> {
  const subs = db
    .prepare(
      `SELECT ps.id, ps.user_id, ps.endpoint, ps.keys_p256dh, ps.keys_auth, ps.role, ps.lang
       FROM push_subscriptions ps
       JOIN users u ON u.id = ps.user_id
       WHERE ps.user_id = ? AND u.notifications_enabled = 1`
    )
    .all(userId) as StoredPushSubRow[];

  if (subs.length === 0) return emptyDeliveryResult(payloadOrFactory);
  return deliverToRows(subs, payloadOrFactory);
}

export async function sendPushToUsers(
  userIds: number[],
  payloadOrFactory: PushPayload | LocalizedPushFactory
): Promise<PushDeliveryResult> {
  const uniqueIds = Array.from(new Set(userIds.filter((id) => Number.isInteger(id) && id > 0)));
  if (uniqueIds.length === 0) return emptyDeliveryResult(payloadOrFactory);

  const placeholders = uniqueIds.map(() => '?').join(',');
  const subs = db
    .prepare(
      `SELECT ps.id, ps.user_id, ps.endpoint, ps.keys_p256dh, ps.keys_auth, ps.role, ps.lang
       FROM push_subscriptions ps
       JOIN users u ON u.id = ps.user_id
       WHERE ps.user_id IN (${placeholders}) AND u.notifications_enabled = 1`
    )
    .all(...uniqueIds) as StoredPushSubRow[];

  if (subs.length === 0) return emptyDeliveryResult(payloadOrFactory);
  return deliverToRows(subs, payloadOrFactory);
}

export async function sendPushToAllStudents(
  payloadOrFactory: PushPayload | LocalizedPushFactory,
  options: { excludeUserId?: number; includeTeachers?: boolean } = {}
): Promise<PushDeliveryResult> {
  const excludeId = options.excludeUserId ?? -1;
  const subs = (
    options.includeTeachers
      ? db
          .prepare(
            `SELECT ps.id, ps.user_id, ps.endpoint, ps.keys_p256dh, ps.keys_auth, ps.role, ps.lang
             FROM push_subscriptions ps
             JOIN users u ON u.id = ps.user_id
             WHERE u.id != ? AND u.notifications_enabled = 1`
          )
          .all(excludeId)
      : db
          .prepare(
            `SELECT ps.id, ps.user_id, ps.endpoint, ps.keys_p256dh, ps.keys_auth, ps.role, ps.lang
             FROM push_subscriptions ps
             JOIN users u ON u.id = ps.user_id
             WHERE u.role = 'student' AND u.id != ? AND u.notifications_enabled = 1`
          )
          .all(excludeId)
  ) as StoredPushSubRow[];

  if (subs.length === 0) return emptyDeliveryResult(payloadOrFactory);
  return deliverToRows(subs, payloadOrFactory);
}

export function countUserPushSubscriptions(userId: number): number {
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM push_subscriptions WHERE user_id = ?')
    .get(userId) as { count: number } | undefined;
  return row?.count || 0;
}
