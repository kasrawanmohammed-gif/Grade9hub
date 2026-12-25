import { useCallback, useEffect, useRef, useState } from 'react';
import { AppLanguage } from '../i18n/translations';
import { apiFetch } from '../lib/api';
import {
  type FcmRegistrationDiagnostic,
  type ForegroundFcmPayload,
  getFcmDiagnostics,
  registerFcmTokenForCurrentUser,
  subscribeForegroundFcmMessages,
  unregisterFcmToken,
} from '../lib/fcmClient';
import { ensureServiceWorkerActive } from '../utils/serviceWorker';

export interface PushTestDiagnosticError {
  host: string;
  statusCode?: number;
  message: string;
  unregistered?: boolean;
}

export interface PushTestDiagnosticResult {
  ok: boolean;
  message: string;
  sent: number;
  failed: number;
  removed: number;
  targetCount: number;
  storedSubscriptions?: number;
  notificationsEnabled?: boolean;
  vapidSource?: string;
  dispatchLatencyMs?: number;
  errors: PushTestDiagnosticError[];
  permission: NotificationPermission | 'unsupported';
  fcmState: FcmRegistrationDiagnostic['state'];
  checkedAtIso: string;
}

export type PushUnsupportedReason = 'ios_home_screen' | 'unsupported' | 'vapid_missing' | null;

export interface UsePushNotificationsParams {
  isAuthenticated: boolean;
  userNotificationsEnabled?: boolean;
  language?: AppLanguage;
  userId?: number | null;
  userRole?: 'student' | 'teacher';
  onForegroundPush?: (payload: ForegroundFcmPayload) => void;
}

const PUSH_SYNC_SIG_STORAGE_KEY = 'grade9hub_push_sync_sig_v1';
const PUSH_SYNC_TTL_MS = 12 * 60 * 60 * 1000;

interface ResolvedVapidResult {
  publicKey: string;
  serverExplicitlyMissing: boolean;
  missingVars?: string[];
  errorDetail?: string;
}

let cachedServerVapidResult: ResolvedVapidResult | null = null;
let backgroundVapidWarmPromise: Promise<ResolvedVapidResult> | null = null;

function cleanClientVapidKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed
    .replace(/\s+/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function getBuildTimeVapidPublicKey(): string {
  try {
    return cleanClientVapidKey(import.meta.env?.VITE_VAPID_PUBLIC_KEY);
  } catch {
    return '';
  }
}

function getBuildTimeFirebaseFcmVapidKey(): string {
  try {
    return cleanClientVapidKey(import.meta.env?.VITE_FIREBASE_VAPID_KEY);
  } catch {
    return '';
  }
}

function readPersistedSyncSig(): { sig: string; syncedAt: number } | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(PUSH_SYNC_SIG_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { sig?: string; syncedAt?: number };
    if (typeof parsed.sig === 'string' && typeof parsed.syncedAt === 'number') {
      return { sig: parsed.sig, syncedAt: parsed.syncedAt };
    }
    return null;
  } catch {
    return null;
  }
}

function writePersistedSyncSig(sig: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(
      PUSH_SYNC_SIG_STORAGE_KEY,
      JSON.stringify({ sig, syncedAt: Date.now() })
    );
  } catch {
    // ignore storage errors
  }
}

function clearPersistedSyncSig(): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.removeItem(PUSH_SYNC_SIG_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const cleaned = cleanClientVapidKey(base64String);
  const padding = '='.repeat((4 - (cleaned.length % 4)) % 4);
  const base64 = (cleaned + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function subscriptionMatchesPublicKey(sub: PushSubscription, expectedKey: string): boolean {
  try {
    const existingBuf = sub.options?.applicationServerKey;
    if (!existingBuf) return true;
    const expected = urlBase64ToUint8Array(expectedKey);
    const actual = new Uint8Array(existingBuf);
    if (actual.length !== expected.length) return false;
    for (let i = 0; i < actual.length; i += 1) {
      if (actual[i] !== expected[i]) return false;
    }
    return true;
  } catch {
    return true;
  }
}

function detectIosDevice(): boolean {
  try {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent.toLowerCase();
    const isTouchMac =
      ua.includes('macintosh') &&
      typeof navigator.maxTouchPoints === 'number' &&
      navigator.maxTouchPoints > 1;
    return /iphone|ipad|ipod/.test(ua) || isTouchMac;
  } catch {
    return false;
  }
}

function detectStandalonePwa(): boolean {
  try {
    if (typeof window === 'undefined') return false;
    const standaloneMedia =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(display-mode: standalone)').matches
        : false;
    const navStandalone = (navigator as { standalone?: boolean }).standalone === true;
    return standaloneMedia || navStandalone;
  } catch {
    return false;
  }
}

export function usePushNotifications({
  isAuthenticated,
  userNotificationsEnabled = true,
  language = 'en',
  userId = null,
  userRole = 'student',
  onForegroundPush,
}: UsePushNotificationsParams) {
  const [supported, setSupported] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission>('default');
  const [hasPushSubscription, setHasPushSubscription] = useState(false);
  const [isIosDevice, setIsIosDevice] = useState(false);
  const [isStandalonePwa, setIsStandalonePwa] = useState(false);
  const [isIosBrowserTab, setIsIosBrowserTab] = useState(false);
  const [vapidMissing, setVapidMissing] = useState(false);
  const [vapidMissingDetails, setVapidMissingDetails] = useState<string | null>(null);
  const [subscriptionCount, setSubscriptionCount] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [lastTestDiagnostic, setLastTestDiagnostic] = useState<PushTestDiagnosticResult | null>(
    null
  );
  const [fcmDiagnostic, setFcmDiagnostic] = useState<FcmRegistrationDiagnostic>(() =>
    getFcmDiagnostics()
  );
  const [swState, setSwState] = useState<'unknown' | 'active' | 'missing'>('unknown');
  const [serverVapidSource, setServerVapidSource] = useState<string | null>(null);
  const lastSyncSigRef = useRef('');
  const lastServerVerifyRef = useRef<{ sig: string; atMs: number } | null>(null);
  const autoResubscribeAttemptedRef = useRef(false);
  const onForegroundPushRef = useRef(onForegroundPush);

  useEffect(() => {
    onForegroundPushRef.current = onForegroundPush;
  }, [onForegroundPush]);

  const syncSubscriptionRecord = useCallback(
    async (subscription: PushSubscription) => {
      await apiFetch<{ ok: boolean; subscriptionCount?: number }>('/api/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({
          subscription: subscription.toJSON(),
          lang: language,
          role: userRole,
          userId,
        }),
      }).then((res) => {
        if (typeof res?.subscriptionCount === 'number') {
          setSubscriptionCount(res.subscriptionCount);
        }
      });
    },
    [language, userRole, userId]
  );

  const fetchServerVapidKey = useCallback(
    async (fallbackKey: string): Promise<ResolvedVapidResult> => {
      try {
        const res = await apiFetch<{
          publicKey?: string | null;
          configured?: boolean;
          missing?: string[];
          configError?: string;
        }>('/api/push/vapid-public-key', { cache: 'no-store' });
        const serverKey = cleanClientVapidKey(res?.publicKey);
        if (serverKey) {
          const result: ResolvedVapidResult = {
            publicKey: serverKey,
            serverExplicitlyMissing: false,
          };
          cachedServerVapidResult = result;
          return result;
        }
        if (res && res.configured === false) {
          const result: ResolvedVapidResult = {
            publicKey: '',
            serverExplicitlyMissing: true,
            missingVars: Array.isArray(res.missing) ? res.missing : undefined,
            errorDetail: typeof res.configError === 'string' ? res.configError : undefined,
          };
          cachedServerVapidResult = result;
          return result;
        }
        return {
          publicKey: fallbackKey,
          serverExplicitlyMissing: !fallbackKey,
        };
      } catch (err) {
        return {
          publicKey: fallbackKey,
          serverExplicitlyMissing: false,
          errorDetail: err instanceof Error ? err.message : undefined,
        };
      }
    },
    []
  );

  const resolveVapidKey = useCallback(async (): Promise<ResolvedVapidResult> => {
    if (cachedServerVapidResult?.publicKey) {
      return cachedServerVapidResult;
    }

    const buildTimeKey = getBuildTimeVapidPublicKey();
    if (buildTimeKey) {
      // Zero-waterfall fast path: use build-time VAPID key immediately and warm server verification once in background
      if (!backgroundVapidWarmPromise) {
        backgroundVapidWarmPromise = fetchServerVapidKey(buildTimeKey).finally(() => {
          backgroundVapidWarmPromise = null;
        });
      }
      return {
        publicKey: buildTimeKey,
        serverExplicitlyMissing: false,
      };
    }

    if (!backgroundVapidWarmPromise) {
      backgroundVapidWarmPromise = fetchServerVapidKey('').finally(() => {
        backgroundVapidWarmPromise = null;
      });
    }
    return backgroundVapidWarmPromise;
  }, [fetchServerVapidKey]);

  const refreshStatus = useCallback(() => {
    const iosDevice = detectIosDevice();
    const standalone = detectStandalonePwa();
    let hasNotificationApi = false;
    let hasPushApi = false;
    let currentPermission: NotificationPermission = 'default';
    try {
      hasNotificationApi = typeof window !== 'undefined' && 'Notification' in window && Boolean(window.Notification);
      hasPushApi =
        hasNotificationApi &&
        typeof navigator !== 'undefined' &&
        'serviceWorker' in navigator &&
        'PushManager' in window;
      if (hasNotificationApi) {
        currentPermission = window.Notification.permission || 'default';
      }
    } catch {
      hasNotificationApi = false;
      hasPushApi = false;
      currentPermission = 'default';
    }

    setIsIosDevice(iosDevice);
    setIsStandalonePwa(standalone);
    setIsIosBrowserTab(iosDevice && !standalone && !hasPushApi);
    setSupported(hasNotificationApi && hasPushApi);
    if (hasNotificationApi) {
      setPermission(currentPermission);
    }

    if (hasPushApi && isAuthenticated) {
      void (async () => {
        const [reg, vapidInfo] = await Promise.all([
          ensureServiceWorkerActive({ timeoutMs: 6000 }),
          resolveVapidKey(),
        ]);
        const keyPresent = Boolean(vapidInfo.publicKey);
        const isMissing = vapidInfo.serverExplicitlyMissing && !keyPresent;
        setVapidMissing(isMissing);
        if (isMissing) {
          const detailParts: string[] = [];
          if (vapidInfo.missingVars && vapidInfo.missingVars.length > 0) {
            detailParts.push(`Missing: ${vapidInfo.missingVars.join(', ')}`);
          }
          if (vapidInfo.errorDetail) {
            detailParts.push(vapidInfo.errorDetail);
          }
          setVapidMissingDetails(detailParts.length > 0 ? detailParts.join(' · ') : null);
        } else {
          setVapidMissingDetails(null);
        }

        if (!reg?.pushManager) {
          setSwState('missing');
          setFcmDiagnostic(getFcmDiagnostics());
          return;
        }
        setSwState(reg.active ? 'active' : 'missing');
        let sub = await reg.pushManager.getSubscription().catch(() => null);

        let grantedNow = false;
        try {
          grantedNow = typeof window !== 'undefined' && 'Notification' in window && window.Notification.permission === 'granted';
        } catch {
          grantedNow = false;
        }

        if (sub && keyPresent && !subscriptionMatchesPublicKey(sub, vapidInfo.publicKey)) {
          await sub.unsubscribe().catch(() => {});
          sub = null;
          lastSyncSigRef.current = '';
          lastServerVerifyRef.current = null;
          clearPersistedSyncSig();
        }

        // Self-heal if OS permission is already granted & user enabled alerts, yet OS PushSubscription was cleared
        if (!sub && grantedNow && userNotificationsEnabled && keyPresent && !autoResubscribeAttemptedRef.current) {
          autoResubscribeAttemptedRef.current = true;
          sub = await reg.pushManager
            .subscribe({
              userVisibleOnly: true,
              applicationServerKey: urlBase64ToUint8Array(
                vapidInfo.publicKey
              ) as unknown as BufferSource,
            })
            .catch(() => null);
        }

        const active = Boolean(sub) && keyPresent;
        setHasPushSubscription(active);

        if (sub && keyPresent && grantedNow && userNotificationsEnabled) {
          const sig = `${sub.endpoint}|${language}|${userId || ''}|${userRole}`;
          const persisted = readPersistedSyncSig();
          const persistedFresh = Boolean(
            persisted &&
              persisted.sig === sig &&
              Date.now() - persisted.syncedAt < PUSH_SYNC_TTL_MS
          );
          const verifiedRecently = Boolean(
            lastServerVerifyRef.current &&
              lastServerVerifyRef.current.sig === sig &&
              Date.now() - lastServerVerifyRef.current.atMs < 45_000
          );

          let needsServerSync = lastSyncSigRef.current !== sig || !persistedFresh;
          if (!verifiedRecently) {
            lastServerVerifyRef.current = { sig, atMs: Date.now() };
            try {
              const status = await apiFetch<{
                configured?: boolean;
                vapidSource?: string;
                subscriptionCount?: number;
                currentEndpointRegistered?: boolean;
                persistence?: string;
              }>(`/api/push/status?endpoint=${encodeURIComponent(sub.endpoint)}`, {
                cache: 'no-store',
              });
              if (typeof status?.subscriptionCount === 'number') {
                setSubscriptionCount(status.subscriptionCount);
              }
              if (typeof status?.vapidSource === 'string' && status.vapidSource) {
                setServerVapidSource(status.vapidSource);
              }
              if (status && status.persistence !== 'none' && !status.currentEndpointRegistered) {
                needsServerSync = true;
              }
            } catch {
              // If status endpoint check fails temporarily, fall back to signature comparison
            }
          }

          if (needsServerSync) {
            lastSyncSigRef.current = sig;
            await syncSubscriptionRecord(sub)
              .then(() => {
                writePersistedSyncSig(sig);
                lastServerVerifyRef.current = { sig, atMs: Date.now() };
              })
              .catch(() => {
                lastSyncSigRef.current = '';
              });
          } else {
            lastSyncSigRef.current = sig;
          }

          const firebaseVapidKey = getBuildTimeFirebaseFcmVapidKey();
          void registerFcmTokenForCurrentUser({
            vapidKey: firebaseVapidKey || vapidInfo.publicKey,
            vapidSource: firebaseVapidKey ? 'firebase-env' : 'server-vapid',
            serviceWorkerRegistration: reg,
            role: userRole,
            lang: language,
            notificationsEnabled: userNotificationsEnabled,
          }).finally(() => {
            setFcmDiagnostic(getFcmDiagnostics());
          });
        } else {
          setFcmDiagnostic(getFcmDiagnostics());
        }
      })();
    } else if (!isAuthenticated) {
      setHasPushSubscription(false);
      setVapidMissing(false);
      setVapidMissingDetails(null);
      setSubscriptionCount(0);
      setSwState('unknown');
      setServerVapidSource(null);
      setLastTestDiagnostic(null);
      setFcmDiagnostic(getFcmDiagnostics());
      lastSyncSigRef.current = '';
      lastServerVerifyRef.current = null;
      autoResubscribeAttemptedRef.current = false;
    }
  }, [
    isAuthenticated,
    userNotificationsEnabled,
    language,
    userId,
    userRole,
    syncSubscriptionRecord,
    resolveVapidKey,
  ]);

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    if (!isAuthenticated || !userNotificationsEnabled || permission !== 'granted') return;
    return subscribeForegroundFcmMessages((payload) => {
      onForegroundPushRef.current?.(payload);
    });
  }, [isAuthenticated, userNotificationsEnabled, permission]);

  useEffect(() => {
    const handleResume = () => {
      if (typeof document === 'undefined' || !document.hidden) {
        refreshStatus();
      }
    };
    const handleSwSubChange = (data: unknown) => {
      if (
        data &&
        typeof data === 'object' &&
        (data as { type?: string }).type === 'PUSH_SUBSCRIPTION_CHANGED'
      ) {
        lastSyncSigRef.current = '';
        lastServerVerifyRef.current = null;
        clearPersistedSyncSig();
        refreshStatus();
      }
    };
    const onSwMsg = (event: MessageEvent) => handleSwSubChange(event.data);

    window.addEventListener('focus', handleResume);
    document.addEventListener('visibilitychange', handleResume);
    try {
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', onSwMsg);
      }
    } catch {
      // ignore unsupported listener
    }
    let channel: BroadcastChannel | null = null;
    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        channel = new BroadcastChannel('grade9hub-push');
        channel.onmessage = (event) => handleSwSubChange(event.data);
      }
    } catch {
      // ignore BroadcastChannel failures
    }

    return () => {
      window.removeEventListener('focus', handleResume);
      document.removeEventListener('visibilitychange', handleResume);
      try {
        if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
          navigator.serviceWorker.removeEventListener('message', onSwMsg);
        }
      } catch {
        // ignore cleanup failure
      }
      try {
        channel?.close();
      } catch {
        // ignore close failure
      }
    };
  }, [refreshStatus]);

  const isSubscribed =
    isAuthenticated &&
    userNotificationsEnabled &&
    permission === 'granted' &&
    hasPushSubscription &&
    !vapidMissing;

  const unsupportedReason: PushUnsupportedReason = isIosBrowserTab
    ? 'ios_home_screen'
    : !supported
    ? 'unsupported'
    : vapidMissing
    ? 'vapid_missing'
    : null;

  const subscribe = useCallback(
    async (options?: { silentError?: boolean }) => {
      let hasNotificationApi = false;
      let hasPushApi = false;
      try {
        hasNotificationApi = typeof window !== 'undefined' && 'Notification' in window && Boolean(window.Notification);
        hasPushApi =
          hasNotificationApi &&
          typeof navigator !== 'undefined' &&
          'serviceWorker' in navigator &&
          'PushManager' in window;
      } catch {
        hasNotificationApi = false;
        hasPushApi = false;
      }

      if (!hasNotificationApi || !hasPushApi) {
        if (!options?.silentError) {
          setError(
            detectIosDevice() && !detectStandalonePwa()
              ? 'On iPhone/iPad, open Share → Add to Home Screen first to enable system notifications.'
              : 'Web Push notifications are not supported by this browser.'
          );
        }
        return false;
      }

      setBusy(true);
      setError(null);
      setTestResult(null);
      try {
        const perm =
          Notification.permission === 'granted'
            ? 'granted'
            : await Notification.requestPermission();
        setPermission(perm);

        if (perm !== 'granted') {
          if (!options?.silentError) {
            setError(
              perm === 'denied'
                ? 'Notifications are blocked in your browser or device settings.'
                : 'Notification permission was not granted.'
            );
          }
          return false;
        }

        const [registration, vapidInfo] = await Promise.all([
          ensureServiceWorkerActive({ timeoutMs: 12000 }),
          resolveVapidKey(),
        ]);

        if (!registration?.pushManager) {
          if (!options?.silentError) {
            setError('Service Worker is not active yet. Please reload the page and try again.');
          }
          return false;
        }

        const publicKey = vapidInfo.publicKey;

        if (!publicKey) {
          setVapidMissing(vapidInfo.serverExplicitlyMissing);
          setHasPushSubscription(false);
          const detailParts: string[] = [];
          if (vapidInfo.missingVars && vapidInfo.missingVars.length > 0) {
            detailParts.push(`Missing: ${vapidInfo.missingVars.join(', ')}`);
          }
          if (vapidInfo.errorDetail) {
            detailParts.push(vapidInfo.errorDetail);
          }
          setVapidMissingDetails(detailParts.length > 0 ? detailParts.join(' · ') : null);
          if (!options?.silentError) {
            if (!vapidInfo.serverExplicitlyMissing && vapidInfo.errorDetail) {
              setError(`Push key endpoint error: ${vapidInfo.errorDetail}`);
            } else if (vapidInfo.missingVars && vapidInfo.missingVars.length > 0) {
              setError(
                `VAPID push keys are not configured on the server yet (missing: ${vapidInfo.missingVars.join(', ')}).`
              );
            } else if (vapidInfo.errorDetail) {
              setError(`VAPID push configuration error: ${vapidInfo.errorDetail}`);
            } else {
              setError('VAPID push keys are not configured on the server yet.');
            }
          }
          return false;
        }

        setVapidMissing(false);
        setVapidMissingDetails(null);
        let existing = await registration.pushManager.getSubscription();
        if (existing && !subscriptionMatchesPublicKey(existing, publicKey)) {
          await existing.unsubscribe().catch(() => {});
          existing = null;
        }
        const subscription =
          existing ||
          (await registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(publicKey) as unknown as BufferSource,
          }));

        await syncSubscriptionRecord(subscription);
        const sig = `${subscription.endpoint}|${language}|${userId || ''}|${userRole}`;
        lastSyncSigRef.current = sig;
        writePersistedSyncSig(sig);
        setHasPushSubscription(true);

        const firebaseVapidKey = getBuildTimeFirebaseFcmVapidKey();
        void registerFcmTokenForCurrentUser({
          vapidKey: firebaseVapidKey || publicKey,
          vapidSource: firebaseVapidKey ? 'firebase-env' : 'server-vapid',
          serviceWorkerRegistration: registration,
          role: userRole,
          lang: language,
          notificationsEnabled: true,
          forceRefresh: true,
        }).finally(() => {
          setFcmDiagnostic(getFcmDiagnostics());
        });

        setSwState(registration.active ? 'active' : 'missing');
        return true;
      } catch (err) {
        if (!options?.silentError) {
          setError(err instanceof Error ? err.message : 'Failed to enable notifications.');
        }
        return false;
      } finally {
        setBusy(false);
      }
    },
    [language, userId, userRole, syncSubscriptionRecord, resolveVapidKey]
  );

  const unsubscribe = useCallback(async () => {
    setBusy(true);
    setError(null);
    setTestResult(null);
    try {
      const registration = await ensureServiceWorkerActive({
        timeoutMs: 4000,
        forceRegisterIfMissing: false,
      });
      const subscription = await registration?.pushManager?.getSubscription();
      if (subscription) {
        await apiFetch('/api/push/unsubscribe', {
          method: 'POST',
          body: JSON.stringify({ endpoint: subscription.endpoint }),
        }).catch(() => {});
        await subscription.unsubscribe().catch(() => {});
      } else {
        await apiFetch('/api/notifications/permission-choice', {
          method: 'POST',
          body: JSON.stringify({ choice: 'denied' }),
        }).catch(() => {});
      }
      await unregisterFcmToken().catch(() => {});
      lastSyncSigRef.current = '';
      clearPersistedSyncSig();
      setHasPushSubscription(false);
      setSubscriptionCount(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to disable push notifications.');
    } finally {
      setBusy(false);
    }
  }, []);

  const sendTestPush = useCallback(async () => {
    setTestBusy(true);
    setTestResult(null);
    const createdAtMs = Date.now();
    const currentPerm: NotificationPermission | 'unsupported' = supported
      ? (() => {
          try {
            return window.Notification.permission;
          } catch {
            return 'unsupported';
          }
        })()
      : 'unsupported';
    const currentFcm = getFcmDiagnostics();
    setFcmDiagnostic(currentFcm);

    try {
      const res = await apiFetch<{
        ok?: boolean;
        sent?: number;
        failed?: number;
        removed?: number;
        targetCount?: number;
        storedSubscriptions?: number;
        notificationsEnabled?: boolean;
        vapidSource?: string;
        errors?: PushTestDiagnosticError[];
        error?: string;
        dispatchLatencyMs?: number;
      }>('/api/push/test', {
        method: 'POST',
        body: JSON.stringify({ lang: language, createdAtMs }),
      });

      const ok = Boolean(res?.ok && (res.sent || 0) > 0);
      if (typeof res?.vapidSource === 'string' && res.vapidSource) {
        setServerVapidSource(res.vapidSource);
      }
      const diagnostic: PushTestDiagnosticResult = {
        ok,
        message: ok ? 'sent' : res?.error || 'failed',
        sent: res?.sent ?? 0,
        failed: res?.failed ?? 0,
        removed: res?.removed ?? 0,
        targetCount: res?.targetCount ?? 0,
        storedSubscriptions: res?.storedSubscriptions,
        notificationsEnabled: res?.notificationsEnabled,
        vapidSource: res?.vapidSource,
        dispatchLatencyMs: res?.dispatchLatencyMs,
        errors: Array.isArray(res?.errors) ? res.errors : [],
        permission: currentPerm,
        fcmState: currentFcm.state,
        checkedAtIso: new Date().toISOString(),
      };
      setLastTestDiagnostic(diagnostic);

      if (ok) {
        console.debug(
          `[Grade9Hub Push] test dispatched sent=${diagnostic.sent} failed=${diagnostic.failed} removed=${diagnostic.removed} latency=${diagnostic.dispatchLatencyMs ?? 'n/a'}ms fcm=${currentFcm.state}`
        );
        setTestResult({ ok: true, message: 'sent' });
        return true;
      }
      console.warn('[Grade9Hub Push] test push failed:', diagnostic);
      setTestResult({ ok: false, message: diagnostic.message });
      return false;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Failed to send test notification.';
      const diagnostic: PushTestDiagnosticResult = {
        ok: false,
        message: errMsg,
        sent: 0,
        failed: 0,
        removed: 0,
        targetCount: 0,
        errors: [],
        permission: currentPerm,
        fcmState: currentFcm.state,
        checkedAtIso: new Date().toISOString(),
      };
      setLastTestDiagnostic(diagnostic);
      console.warn('[Grade9Hub Push] test push error:', diagnostic);
      setTestResult({ ok: false, message: errMsg });
      return false;
    } finally {
      setTestBusy(false);
    }
  }, [language, supported]);

  const forceRefreshFcmToken = useCallback(async () => {
    const [reg, vapidInfo] = await Promise.all([
      ensureServiceWorkerActive({ timeoutMs: 8000 }),
      resolveVapidKey(),
    ]);
    if (!reg) {
      setSwState('missing');
      const snap = getFcmDiagnostics();
      setFcmDiagnostic(snap);
      return snap;
    }
    setSwState(reg.active ? 'active' : 'missing');
    const firebaseVapidKey = getBuildTimeFirebaseFcmVapidKey();
    await registerFcmTokenForCurrentUser({
      vapidKey: firebaseVapidKey || vapidInfo.publicKey,
      vapidSource: firebaseVapidKey ? 'firebase-env' : 'server-vapid',
      serviceWorkerRegistration: reg,
      role: userRole,
      lang: language,
      notificationsEnabled: userNotificationsEnabled,
      forceRefresh: true,
    });
    const nextDiag = getFcmDiagnostics();
    setFcmDiagnostic(nextDiag);
    return nextDiag;
  }, [resolveVapidKey, userRole, language, userNotificationsEnabled]);

  return {
    supported,
    permission,
    isSubscribed,
    hasPushSubscription,
    isIosDevice,
    isStandalonePwa,
    isIosBrowserTab,
    vapidMissing,
    vapidMissingDetails,
    subscriptionCount,
    unsupportedReason,
    busy,
    error,
    testBusy,
    testResult,
    lastTestDiagnostic,
    fcmDiagnostic,
    swState,
    serverVapidSource,
    subscribe,
    unsubscribe,
    sendTestPush,
    refreshStatus,
    forceRefreshFcmToken,
  };
}
