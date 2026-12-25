import {
  deleteDoc,
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import {
  deleteToken,
  getMessaging,
  getToken,
  isSupported as isFcmMessagingSupported,
  type MessagePayload,
  type Messaging,
  onMessage,
} from 'firebase/messaging';
import { isTrustedCloudAuthUser, parseTimestampMs, sha256AccountKey } from './cloudAccounts';
import { auth, db, firebaseApp, handleFirestoreError, OperationType } from './firebase';

const FCM_TOKEN_SIG_KEY = 'grade9hub_fcm_token_sig_v1';
const FCM_TOKEN_HASH_KEY = 'grade9hub_fcm_token_hash_v1';
const FCM_TOKEN_REFRESH_AT_KEY = 'grade9hub_fcm_token_refresh_at_v1';
const FCM_TOKEN_REFRESH_TTL_MS = 24 * 60 * 60 * 1000;

export type FcmRegistrationState =
  | 'idle'
  | 'registered'
  | 'unsupported'
  | 'permission_needed'
  | 'auth_needed'
  | 'missing_vapid'
  | 'error';

export interface FcmRegistrationDiagnostic {
  state: FcmRegistrationState;
  tokenPreview: string | null;
  docId: string | null;
  platform: string;
  vapidSource: 'firebase-env' | 'server-vapid' | 'missing';
  lastAttemptAtMs: number;
  lastError: string | null;
}

export interface ForegroundFcmPayload {
  title: string;
  body: string;
  tag: string;
  tab: string;
  url: string;
  notificationId?: number;
  announcementId?: number;
  peerId?: number;
  unreadCount?: number;
  lang?: 'en' | 'ku' | 'ar';
  dir?: 'ltr' | 'rtl';
  category?: string;
  createdAtMs?: number;
  dispatchedAtMs?: number;
  data: Record<string, string>;
}

let cachedMessaging: Messaging | null | undefined;
let lastFcmDiagnostic: FcmRegistrationDiagnostic = {
  state: 'idle',
  tokenPreview: null,
  docId: null,
  platform: 'web',
  vapidSource: 'missing',
  lastAttemptAtMs: 0,
  lastError: null,
};

function maskTokenPreview(token: string): string {
  const clean = token.trim();
  if (!clean) return '';
  if (clean.length <= 16) return `${clean.slice(0, 4)}…${clean.slice(-3)}`;
  return `${clean.slice(0, 8)}…${clean.slice(-6)}`;
}

function updateFcmDiagnostic(
  patch: Partial<FcmRegistrationDiagnostic>
): FcmRegistrationDiagnostic {
  lastFcmDiagnostic = {
    ...lastFcmDiagnostic,
    ...patch,
    lastAttemptAtMs: Date.now(),
  };
  return lastFcmDiagnostic;
}

export function getFcmDiagnostics(): FcmRegistrationDiagnostic {
  return { ...lastFcmDiagnostic };
}

function detectPlatformLabel(): string {
  try {
    if (typeof navigator === 'undefined') return 'web';
    const ua = navigator.userAgent.toLowerCase();
    const standalone =
      (typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(display-mode: standalone)').matches) ||
      (navigator as { standalone?: boolean }).standalone === true;
    if (/iphone|ipad|ipod/.test(ua)) {
      return standalone ? 'ios-pwa' : 'ios-safari';
    }
    if (/android/.test(ua)) {
      return standalone ? 'android-pwa' : 'android-web';
    }
    return standalone ? 'desktop-pwa' : 'desktop-web';
  } catch {
    return 'web';
  }
}

function safeReadLocal(key: string): string {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return '';
    return window.localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function safeWriteLocal(key: string, value: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(key, value);
  } catch {
    // ignore iOS Private Mode / WebView storage restrictions
  }
}

function safeRemoveLocal(key: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.removeItem(key);
  } catch {
    // ignore storage errors
  }
}

function hasSafePushBrowserApis(): boolean {
  try {
    return (
      typeof window !== 'undefined' &&
      typeof navigator !== 'undefined' &&
      'Notification' in window &&
      Boolean(window.Notification) &&
      'serviceWorker' in navigator &&
      'PushManager' in window
    );
  } catch {
    return false;
  }
}

async function getSafeMessagingInstance(): Promise<Messaging | null> {
  if (cachedMessaging !== undefined) return cachedMessaging;
  if (!hasSafePushBrowserApis()) {
    cachedMessaging = null;
    return null;
  }
  try {
    const supported = await isFcmMessagingSupported().catch(() => false);
    if (!supported) {
      cachedMessaging = null;
      return null;
    }
    cachedMessaging = getMessaging(firebaseApp);
    return cachedMessaging;
  } catch {
    cachedMessaging = null;
    return null;
  }
}

async function computeFcmTokenDocId(token: string): Promise<string> {
  const hash = await sha256AccountKey(token).catch(() => '');
  const cleaned = hash.replace(/[^a-zA-Z0-9_-]/g, '');
  if (cleaned) return `fcm_${cleaned.slice(0, 48)}`;
  let fallback = 2166136261;
  for (let i = 0; i < token.length; i += 1) {
    fallback ^= token.charCodeAt(i);
    fallback = Math.imul(fallback, 16777619);
  }
  return `fcm_${Math.abs(fallback).toString(36)}`;
}

const verifiedFcmTokensThisSession = new Set<string>();

function isInvalidFcmTokenError(err: unknown): boolean {
  const code =
    typeof (err as { code?: unknown })?.code === 'string'
      ? (err as { code: string }).code.toLowerCase()
      : '';
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err || '').toLowerCase();
  return (
    code.includes('registration-token-not-registered') ||
    code.includes('invalid-registration-token') ||
    code.includes('token-unsubscribe-failed') ||
    msg.includes('registration-token-not-registered') ||
    msg.includes('invalid-registration-token') ||
    msg.includes('unsubscribed')
  );
}

async function pruneSavedFcmTokenDoc(): Promise<void> {
  const savedHash = safeReadLocal(FCM_TOKEN_HASH_KEY);
  safeRemoveLocal(FCM_TOKEN_SIG_KEY);
  safeRemoveLocal(FCM_TOKEN_HASH_KEY);
  safeRemoveLocal(FCM_TOKEN_REFRESH_AT_KEY);
  verifiedFcmTokensThisSession.clear();
  if (savedHash && isTrustedCloudAuthUser(auth.currentUser)) {
    try {
      await deleteDoc(doc(db, 'fcm_tokens', savedHash));
    } catch {
      // ignore missing/permission cleanup errors
    }
  }
}

export async function registerFcmTokenForCurrentUser(params: {
  vapidKey: string;
  vapidSource?: 'firebase-env' | 'server-vapid';
  serviceWorkerRegistration: ServiceWorkerRegistration;
  role: 'student' | 'teacher';
  lang: 'en' | 'ku' | 'ar';
  notificationsEnabled: boolean;
  forceRefresh?: boolean;
}): Promise<string | null> {
  const platform = detectPlatformLabel().slice(0, 40);
  const resolvedVapidSource: 'firebase-env' | 'server-vapid' | 'missing' = params.vapidKey
    ? params.vapidSource || 'server-vapid'
    : 'missing';

  if (!params.vapidKey) {
    updateFcmDiagnostic({
      state: 'missing_vapid',
      platform,
      vapidSource: 'missing',
      lastError: 'Missing VAPID public key (configure VITE_FIREBASE_VAPID_KEY or server VAPID keys).',
    });
    return null;
  }
  if (!params.serviceWorkerRegistration || !hasSafePushBrowserApis()) {
    updateFcmDiagnostic({
      state: 'unsupported',
      platform,
      vapidSource: resolvedVapidSource,
      lastError: !params.serviceWorkerRegistration
        ? 'Service Worker registration is not active.'
        : 'Browser does not support Web Push / Notification / Service Worker APIs.',
    });
    return null;
  }
  try {
    if (window.Notification.permission !== 'granted') {
      updateFcmDiagnostic({
        state: 'permission_needed',
        platform,
        vapidSource: resolvedVapidSource,
        lastError: `Notification permission is "${window.Notification.permission}".`,
      });
      return null;
    }
  } catch {
    updateFcmDiagnostic({
      state: 'unsupported',
      platform,
      vapidSource: resolvedVapidSource,
      lastError: 'Notification permission API is unavailable.',
    });
    return null;
  }

  const fbUser = auth.currentUser;
  if (!isTrustedCloudAuthUser(fbUser)) {
    updateFcmDiagnostic({
      state: 'auth_needed',
      platform,
      vapidSource: resolvedVapidSource,
      lastError: 'Sign in with a verified Firebase account to sync FCM tokens.',
    });
    return null;
  }

  const messaging = await getSafeMessagingInstance();
  if (!messaging) {
    updateFcmDiagnostic({
      state: 'unsupported',
      platform,
      vapidSource: resolvedVapidSource,
      lastError: 'Firebase Cloud Messaging is not supported in this browser context.',
    });
    return null;
  }

  let token = '';
  try {
    token = await getToken(messaging, {
      vapidKey: params.vapidKey,
      serviceWorkerRegistration: params.serviceWorkerRegistration,
    });
  } catch (err) {
    const code =
      typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : '';
    const msg = err instanceof Error ? err.message : String(err || 'getToken failed');
    if (isInvalidFcmTokenError(err)) {
      await pruneSavedFcmTokenDoc();
    }
    updateFcmDiagnostic({
      state: 'error',
      tokenPreview: null,
      docId: null,
      platform,
      vapidSource: resolvedVapidSource,
      lastError: `${code ? `${code}: ` : ''}${msg.slice(0, 180)}`,
    });
    // Non-fatal: iOS WebKit / strict browsers may reject getToken when standard PushManager still works
    return null;
  }

  if (!token || token.length < 16 || token.length > 512) {
    updateFcmDiagnostic({
      state: 'error',
      tokenPreview: null,
      docId: null,
      platform,
      vapidSource: resolvedVapidSource,
      lastError: 'FCM returned an empty or invalid registration token.',
    });
    return null;
  }

  const sig = `${fbUser.uid}|${token}|${params.role}|${params.lang}|${params.notificationsEnabled ? '1' : '0'}`;
  const prevSig = safeReadLocal(FCM_TOKEN_SIG_KEY);
  const prevHash = safeReadLocal(FCM_TOKEN_HASH_KEY);
  const lastRefreshAt = Number(safeReadLocal(FCM_TOKEN_REFRESH_AT_KEY)) || 0;
  const isFresh = lastRefreshAt > 0 && Date.now() - lastRefreshAt < FCM_TOKEN_REFRESH_TTL_MS;

  if (
    !params.forceRefresh &&
    prevSig === sig &&
    prevHash &&
    isFresh &&
    verifiedFcmTokensThisSession.has(sig)
  ) {
    updateFcmDiagnostic({
      state: 'registered',
      tokenPreview: maskTokenPreview(token),
      docId: prevHash,
      platform,
      vapidSource: resolvedVapidSource,
      lastError: null,
    });
    return token;
  }

  const tokenHash = await computeFcmTokenDocId(token);
  const tokenRef = doc(db, 'fcm_tokens', tokenHash);
  const safeRole = params.role === 'teacher' ? 'teacher' : 'student';
  const safeLang = params.lang === 'ku' || params.lang === 'ar' ? params.lang : 'en';

  // If the token rotated on this device, prune the previous hash doc cleanly.
  if (prevHash && prevHash !== tokenHash) {
    try {
      await deleteDoc(doc(db, 'fcm_tokens', prevHash));
    } catch {
      // ignore stale doc delete error
    }
  }

  try {
    const existingSnap = await getDoc(tokenRef).catch(() => null);
    if (existingSnap && existingSnap.exists() && existingSnap.data()?.uid === fbUser.uid) {
      const existingData = existingSnap.data();
      const unchanged =
        !params.forceRefresh &&
        isFresh &&
        prevSig === sig &&
        existingData?.token === token &&
        existingData?.role === safeRole &&
        existingData?.lang === safeLang &&
        Boolean(existingData?.notificationsEnabled) === Boolean(params.notificationsEnabled);
      if (!unchanged) {
        await updateDoc(tokenRef, {
          token,
          role: safeRole,
          lang: safeLang,
          platform,
          notificationsEnabled: Boolean(params.notificationsEnabled),
          updatedAtMs: Date.now(),
          updatedAt: serverTimestamp(),
        });
      }
    } else {
      await setDoc(tokenRef, {
        tokenHash,
        uid: fbUser.uid,
        token,
        role: safeRole,
        lang: safeLang,
        platform,
        notificationsEnabled: Boolean(params.notificationsEnabled),
        updatedAtMs: Date.now(),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    verifiedFcmTokensThisSession.add(sig);
    safeWriteLocal(FCM_TOKEN_SIG_KEY, sig);
    safeWriteLocal(FCM_TOKEN_HASH_KEY, tokenHash);
    safeWriteLocal(FCM_TOKEN_REFRESH_AT_KEY, String(Date.now()));
    updateFcmDiagnostic({
      state: 'registered',
      tokenPreview: maskTokenPreview(token),
      docId: tokenHash,
      platform,
      vapidSource: resolvedVapidSource,
      lastError: null,
    });
    return token;
  } catch (err) {
    if (isInvalidFcmTokenError(err)) {
      await pruneSavedFcmTokenDoc();
      updateFcmDiagnostic({
        state: 'error',
        tokenPreview: null,
        docId: null,
        platform,
        vapidSource: resolvedVapidSource,
        lastError: 'FCM token expired or was unregistered; pruned stale Firestore record.',
      });
      return null;
    }
    const errMsg = err instanceof Error ? err.message : String(err || 'Firestore write failed');
    updateFcmDiagnostic({
      state: 'error',
      tokenPreview: maskTokenPreview(token),
      docId: tokenHash,
      platform,
      vapidSource: resolvedVapidSource,
      lastError: `Firestore fcm_tokens write failed: ${errMsg.slice(0, 160)}`,
    });
    try {
      handleFirestoreError(err, OperationType.WRITE, `fcm_tokens/${tokenHash}`);
    } catch {
      // swallow non-fatal FCM metadata persistence error so Web Push still succeeds
    }
    return token;
  }
}

export async function unregisterFcmToken(): Promise<void> {
  try {
    const messaging = await getSafeMessagingInstance();
    if (messaging) {
      await deleteToken(messaging).catch(() => {});
    }
  } catch {
    // ignore unsupported deleteToken errors
  }

  await pruneSavedFcmTokenDoc();
  updateFcmDiagnostic({
    state: 'idle',
    tokenPreview: null,
    docId: null,
    lastError: null,
  });
}

function normalizeFcmPayload(payload: MessagePayload): ForegroundFcmPayload | null {
  const data = (payload.data || {}) as Record<string, string>;
  const title = (payload.notification?.title || data.title || 'Grade 9 Hub').trim().slice(0, 120);
  const body = (payload.notification?.body || data.body || '').trim().slice(0, 300);
  if (!title && !body) return null;

  const rawTab = typeof data.tab === 'string' && data.tab ? data.tab : 'notifications';
  const rawUrl =
    payload.fcmOptions?.link ||
    (typeof data.url === 'string' && data.url ? data.url : `/?tab=${encodeURIComponent(rawTab)}`);
  const annNum = data.announcementId ? Number(data.announcementId) : undefined;
  const notifNum = data.notificationId ? Number(data.notificationId) : undefined;
  const peerNum = data.peerId ? Number(data.peerId) : undefined;
  const unreadNum = data.unreadCount !== undefined ? Number(data.unreadCount) : undefined;
  const lang = data.lang === 'ku' || data.lang === 'ar' || data.lang === 'en' ? data.lang : undefined;
  const dir = data.dir === 'rtl' || data.dir === 'ltr' ? data.dir : undefined;
  const tag =
    (typeof data.tag === 'string' && data.tag) ||
    (annNum && Number.isFinite(annNum)
      ? `grade9hub-announcement-${annNum}`
      : notifNum && Number.isFinite(notifNum)
      ? `grade9hub-notif-${notifNum}`
      : peerNum && Number.isFinite(peerNum)
      ? `grade9hub-dm-${peerNum}`
      : `grade9hub-fcm-${Date.now()}`);

  const createdAtMs = parseTimestampMs(data.createdAtMs);
  const dispatchedAtMs = parseTimestampMs(data.dispatchedAtMs);

  return {
    title: title || 'Grade 9 Hub',
    body,
    tag,
    tab: rawTab,
    url: rawUrl,
    notificationId: notifNum && Number.isFinite(notifNum) ? notifNum : undefined,
    announcementId: annNum && Number.isFinite(annNum) ? annNum : undefined,
    peerId: peerNum && Number.isFinite(peerNum) ? peerNum : undefined,
    unreadCount: unreadNum !== undefined && Number.isFinite(unreadNum) ? Math.max(0, Math.floor(unreadNum)) : undefined,
    lang,
    dir,
    category: typeof data.category === 'string' ? data.category : undefined,
    createdAtMs: createdAtMs > 0 ? createdAtMs : undefined,
    dispatchedAtMs: dispatchedAtMs > 0 ? dispatchedAtMs : undefined,
    data,
  };
}

export function subscribeForegroundFcmMessages(
  onPayload: (payload: ForegroundFcmPayload) => void
): () => void {
  if (!hasSafePushBrowserApis()) {
    return () => {};
  }
  let disposed = false;
  let unsubFcm: (() => void) | null = null;

  void getSafeMessagingInstance().then((messaging) => {
    if (disposed || !messaging) return;
    try {
      unsubFcm = onMessage(messaging, (rawPayload) => {
        if (disposed) return;
        const normalized = normalizeFcmPayload(rawPayload);
        if (normalized) {
          onPayload(normalized);
        }
      });
    } catch {
      // ignore onMessage setup restriction
    }
  });

  return () => {
    disposed = true;
    if (unsubFcm) {
      try {
        unsubFcm();
      } catch {
        // ignore unsubscribe error
      }
    }
  };
}
