import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  Auth,
  browserLocalPersistence,
  browserPopupRedirectResolver,
  browserSessionPersistence,
  getAuth,
  GoogleAuthProvider,
  indexedDBLocalPersistence,
  initializeAuth,
  inMemoryPersistence,
  setPersistence,
} from 'firebase/auth';
import {
  doc,
  Firestore,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  memoryLocalCache,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const REMEMBER_ME_KEY = 'grade9hub_remember_me';

function readRememberMeDefault(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true;
    return window.localStorage.getItem(REMEMBER_ME_KEY) !== 'false';
  } catch {
    return true;
  }
}

const requiredConfigKeys = [
  'apiKey',
  'authDomain',
  'projectId',
  'appId',
  'firestoreDatabaseId',
] as const;

for (const key of requiredConfigKeys) {
  if (!firebaseConfig[key]) {
    console.error(`Missing required Firebase config parameter: ${key}`);
  }
}

export const firebaseApp = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);

let firestoreInstance: Firestore;
try {
  firestoreInstance = initializeFirestore(
    firebaseApp,
    {
      experimentalAutoDetectLongPolling: true,
      localCache: memoryLocalCache(),
    },
    firebaseConfig.firestoreDatabaseId
  );
} catch {
  try {
    firestoreInstance = getFirestore(firebaseApp, firebaseConfig.firestoreDatabaseId);
  } catch {
    firestoreInstance = getFirestore(firebaseApp);
  }
}
export const db = firestoreInstance;

export function isSessionStorageAvailable(): boolean {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return false;
    const probeKey = '__g9_ss_probe__';
    window.sessionStorage.setItem(probeKey, '1');
    const ok = window.sessionStorage.getItem(probeKey) === '1';
    window.sessionStorage.removeItem(probeKey);
    return ok;
  } catch {
    return false;
  }
}

export function safeSessionGet(key: string): string | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return null;
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeSessionSet(key: string, value: string): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    window.sessionStorage.setItem(key, value);
  } catch {
    // ignore partitioned or disabled sessionStorage
  }
}

export function safeSessionRemove(key: string): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    window.sessionStorage.removeItem(key);
  } catch {
    // ignore partitioned or disabled sessionStorage
  }
}

let authInstance: Auth;
if (typeof window !== 'undefined') {
  const sessionOk = isSessionStorageAvailable();
  const initialPersistence = sessionOk
    ? [
        indexedDBLocalPersistence,
        browserLocalPersistence,
        browserSessionPersistence,
        inMemoryPersistence,
      ]
    : [indexedDBLocalPersistence, browserLocalPersistence, inMemoryPersistence];
  try {
    authInstance = initializeAuth(firebaseApp, {
      persistence: initialPersistence,
      popupRedirectResolver: browserPopupRedirectResolver,
    });
  } catch {
    try {
      authInstance = getAuth(firebaseApp);
    } catch {
      authInstance = initializeAuth(firebaseApp, {
        persistence: [inMemoryPersistence],
      });
    }
  }
} else {
  authInstance = getAuth(firebaseApp);
}

export const auth = authInstance;

export async function applyFirebaseAuthPersistence(rememberMe: boolean): Promise<void> {
  if (typeof window === 'undefined') return;
  const sessionOk = isSessionStorageAvailable();
  const order = rememberMe
    ? sessionOk
      ? [browserLocalPersistence, browserSessionPersistence, inMemoryPersistence]
      : [browserLocalPersistence, inMemoryPersistence]
    : sessionOk
    ? [browserSessionPersistence, browserLocalPersistence, inMemoryPersistence]
    : [browserLocalPersistence, inMemoryPersistence];

  for (const persistenceMode of order) {
    try {
      await setPersistence(auth, persistenceMode);
      return;
    } catch {
      // Try next persistence tier (iOS Safari Private Mode / partitioned Chrome / WebView fallback)
    }
  }
}

export const authPersistenceReady: Promise<void> =
  typeof window !== 'undefined'
    ? applyFirebaseAuthPersistence(readRememberMeDefault())
    : Promise.resolve();

export const googleProvider = new GoogleAuthProvider();
try {
  googleProvider.setCustomParameters({ prompt: 'select_account' });
} catch {
  // ignore provider parameter restriction
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid ?? null,
      email: auth?.currentUser?.email ?? null,
      emailVerified: auth?.currentUser?.emailVerified ?? null,
      isAnonymous: auth?.currentUser?.isAnonymous ?? null,
      tenantId: auth?.currentUser?.tenantId ?? null,
      providerInfo:
        auth?.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection(): Promise<void> {
  if (typeof window === 'undefined') return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const retryOnceOnline = () => {
      window.removeEventListener('online', retryOnceOnline);
      void testConnection();
    };
    window.addEventListener('online', retryOnceOnline, { once: true });
    return;
  }
  try {
    await getDocFromServer(doc(db, 'app_settings', 'global'));
  } catch (error) {
    const code =
      typeof (error as { code?: unknown })?.code === 'string'
        ? (error as { code: string }).code
        : '';
    const msg = error instanceof Error ? error.message.toLowerCase() : '';
    if (
      code === 'unavailable' ||
      msg.includes('the client is offline') ||
      msg.includes('could not reach cloud firestore')
    ) {
      console.warn('Firestore client temporarily unreachable; serving local cache until reconnected.');
    }
  }
}

void testConnection();
