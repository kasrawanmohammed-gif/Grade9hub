import {
  browserPopupRedirectResolver,
  createUserWithEmailAndPassword,
  getMultiFactorResolver,
  multiFactor,
  MultiFactorError,
  MultiFactorInfo,
  MultiFactorResolver,
  onAuthStateChanged,
  PhoneAuthProvider,
  PhoneMultiFactorGenerator,
  RecaptchaVerifier,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
  updateProfile,
  User as FirebaseUser,
} from 'firebase/auth';
import {
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore';
import type { HeroSlide } from '../config/heroSlides';
import {
  AccountCleanupAuditItem,
  AccountCleanupAuditReport,
  AccountCleanupOrphanCollection,
  AccountCleanupOrphanRef,
  AppSettings,
  User,
  VideoCurationState,
} from '../types';
import { isExcludedTestAccount } from '../utils/dateFormat';
import { computeStudentFairMetrics } from '../utils/studentScoring';
import { sanitizeHeroSlidesList } from './heroSlidesStore';
import {
  applyFirebaseAuthPersistence,
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  OperationType,
} from './firebase';

export const MAIN_ADMIN_EMAIL = 'mohamdm791@gmail.com';
const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const PEER_ONLINE_TTL_MS = 90_000;

const cloudSyncErrors = new Map<string, string>();

function recordCloudError(scope: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err || 'Unknown cloud sync error');
  cloudSyncErrors.set(scope, isPermissionDeniedError(err) ? `PERMISSION_DENIED (${scope})` : msg);
  console.warn(`[Grade9Hub Cloud:${scope}]`, err);
}

function clearCloudError(scope: string): void {
  cloudSyncErrors.delete(scope);
}

function withCloudTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, ms);
    promise
      .then((val) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(val);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      });
  });
}

function withRejectingCloudTimeout<T>(promise: Promise<T>, ms: number, scope: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`${scope} timed out after ${ms}ms`));
      }
    }, ms);
    promise
      .then((val) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(val);
        }
      })
      .catch((err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
  });
}

export interface CloudDiscoveryCounts {
  usersDocs: number;
  schoolAccountsDocs: number;
  leaderboardDocs: number;
  peerPresenceDocs: number;
  fcmTokenUids: number;
  adminDocs: number;
  directMessageUids: number;
  announcementUids: number;
  quizAttemptUids: number;
  orphanedUidsResolved: number;
  directUserDocLookups: number;
  revokedKeysSkipped: number;
}

const emptyDiscoveryCounts = (): CloudDiscoveryCounts => ({
  usersDocs: 0,
  schoolAccountsDocs: 0,
  leaderboardDocs: 0,
  peerPresenceDocs: 0,
  fcmTokenUids: 0,
  adminDocs: 0,
  directMessageUids: 0,
  announcementUids: 0,
  quizAttemptUids: 0,
  orphanedUidsResolved: 0,
  directUserDocLookups: 0,
  revokedKeysSkipped: 0,
});

let lastAdminDiscoveryCounts: CloudDiscoveryCounts = emptyDiscoveryCounts();

export function getLastAdminDiscoveryCounts(): CloudDiscoveryCounts {
  return { ...lastAdminDiscoveryCounts };
}

export function getLastCloudSyncDiagnostics(): {
  hasError: boolean;
  source: string;
  errors: string[];
  discovery: CloudDiscoveryCounts;
} {
  const errors = Array.from(cloudSyncErrors.entries()).map(([k, v]) => `${k}: ${v}`);
  return {
    hasError: errors.length > 0,
    source: 'firestore',
    errors,
    discovery: getLastAdminDiscoveryCounts(),
  };
}

export function isPermissionDeniedError(err: unknown): boolean {
  if (!err) return false;
  const code = typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code || '') : '';
  const msg = err instanceof Error ? err.message : String(err || '');
  const lowerCode = code.toLowerCase();
  const lowerMsg = msg.toLowerCase();
  return (
    lowerCode.includes('permission-denied') ||
    lowerCode.includes('permission_denied') ||
    lowerMsg.includes('permission-denied') ||
    lowerMsg.includes('permission_denied') ||
    lowerMsg.includes('missing or insufficient permissions')
  );
}

function logStructuredFirestoreError(
  scope: string,
  err: unknown,
  operationType: OperationType,
  path: string
): void {
  const errMessage = err instanceof Error ? err.message : String(err || 'Unknown error');
  const errCode =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code || '') : '';
  const info = {
    scope,
    error: errMessage,
    code: errCode || (isPermissionDeniedError(err) ? 'permission-denied' : 'unknown'),
    operationType,
    path,
    userUid: auth.currentUser?.uid || null,
    emailVerified: Boolean(auth.currentUser?.emailVerified),
  };
  cloudSyncErrors.set(scope, isPermissionDeniedError(err) ? `PERMISSION_DENIED (${path})` : errMessage);
  if (isPermissionDeniedError(err)) {
    console.warn(`[Grade9Hub Cloud:${scope}] PERMISSION_DENIED — serving cached/local data safely`, info);
  } else {
    console.warn(`[Grade9Hub Cloud:${scope}] Transient sync error — will retry`, info);
  }
}

export interface CloudUserProfile {
  uid: string;
  name: string;
  email: string;
  role: 'student' | 'teacher';
  isAdmin: boolean;
  grade: string;
  bio: string;
  birthday: string;
  avatarUrl: string;
  notificationsEnabled: boolean;
  notifPromptStatus: '' | 'allowed' | 'denied';
  totalPoints: number;
  quizPoints: number;
  activityPoints: number;
  quizzesCompleted: number;
  correctAnswers: number;
  questionsAnswered: number;
  avgScorePercent: number;
  bestScorePercent: number;
  fairScore: number;
  activityScore: number;
  total_points_v2?: number;
  quiz_points_v2?: number;
  activity_points_v2?: number;
  quiz_attempt_count_v2?: number;
  questions_answered_v2?: number;
  correct_answers_v2?: number;
  avg_score_percent_v2?: number;
  best_score_percent_v2?: number;
  fair_score_v2?: number;
  activity_score_v2?: number;
  state_version_v2?: number;
  updated_at_ms?: number;
  isRestricted?: boolean;
  restrictionReason?: string;
  lastLoginAt?: string;
  lastActiveAt?: string;
}

export interface CloudQuizAttemptInput {
  mode: 'all_chapters' | 'chapter' | 'general';
  chapterNumber: number | null;
  totalQuestions: number;
  correctCount: number;
  scorePercent: number;
  pointsAwarded: number;
}

export interface SchoolAccountMirrorRow {
  accountKey?: string;
  email: string;
  name: string;
  role: 'student' | 'teacher';
  isAdmin: boolean;
  passwordHash: string;
  grade: string;
  bio: string;
  birthday: string;
  avatarUrl: string;
  notifPromptStatus: '' | 'allowed' | 'denied';
  notificationsEnabled: boolean;
  createdAtIso: string;
}

export interface CloudPeerPresence {
  uid: string;
  numericId: number;
  name: string;
  role: 'student' | 'teacher';
  isAdmin: boolean;
  grade: string;
  avatarUrl: string;
  bio: string;
  online: boolean;
  currentSection: string;
  isRestricted: boolean;
  lastActiveAtIso: string;
}

export interface CloudRegisteredAccount {
  uid?: string;
  accountKey?: string;
  numericId?: number;
  name: string;
  email: string;
  role: 'student' | 'teacher';
  isAdmin: boolean;
  grade: string;
  bio: string;
  birthday: string;
  avatarUrl: string;
  isRestricted: boolean;
  restrictionReason: string;
  totalPoints: number;
  quizPoints: number;
  activityPoints: number;
  quizzesCompleted: number;
  correctAnswers: number;
  questionsAnswered: number;
  avgScorePercent: number;
  bestScorePercent: number;
  fairScore: number;
  activityScore: number;
  total_points_v2?: number;
  quiz_points_v2?: number;
  activity_points_v2?: number;
  quiz_attempt_count_v2?: number;
  questions_answered_v2?: number;
  correct_answers_v2?: number;
  avg_score_percent_v2?: number;
  best_score_percent_v2?: number;
  fair_score_v2?: number;
  activity_score_v2?: number;
  state_version_v2?: number;
  updated_at_ms?: number;
  lastLoginAt: string;
  lastActiveAt: string;
  createdAtIso: string;
}

function clampStr(raw: unknown, maxLen: number): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function sanitizeAvatarForFirestore(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  if (/^blob:/i.test(s)) return '';
  if (s.length > 200000) return '';
  return s;
}

function sanitizeNotifStatus(raw: unknown): '' | 'allowed' | 'denied' {
  if (raw === 'allowed' || raw === 'denied') return raw;
  return '';
}

function clampNonNegInt(raw: unknown, maxVal: number): number {
  const n = Math.round(Number(raw) || 0);
  if (n < 0) return 0;
  return n > maxVal ? maxVal : n;
}

function clampPercent(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const clamped = n > 100 ? 100 : n;
  return Math.round(clamped * 10) / 10;
}

export function stableNumericId(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (Math.abs(hash) % 900000000) + 100000;
}

export function parseTimestampMs(raw: unknown): number {
  if (raw == null) return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw <= 0) return 0;
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof raw === 'object') {
    if ('toMillis' in raw && typeof (raw as { toMillis: () => number }).toMillis === 'function') {
      try {
        const ms = (raw as { toMillis: () => number }).toMillis();
        return Number.isFinite(ms) ? ms : 0;
      } catch {
        return 0;
      }
    }
    if ('toDate' in raw && typeof (raw as { toDate: () => Date }).toDate === 'function') {
      try {
        const ms = (raw as { toDate: () => Date }).toDate().getTime();
        return Number.isFinite(ms) ? ms : 0;
      } catch {
        return 0;
      }
    }
    if ('seconds' in raw && typeof (raw as { seconds: unknown }).seconds === 'number') {
      const sec = Number((raw as { seconds: number }).seconds);
      const ns = 'nanoseconds' in raw ? Number((raw as { nanoseconds?: unknown }).nanoseconds || 0) : 0;
      return Math.round(sec * 1000 + ns / 1e6);
    }
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return 0;
    // Normalize SQLite datetime ("YYYY-MM-DD HH:MM:SS") for older iOS Safari Date.parse compatibility
    const normalized =
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed) && !trimmed.includes('T')
        ? `${trimmed.replace(' ', 'T')}Z`
        : trimmed;
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

function toIsoFromTimestampOrString(raw: unknown): string {
  const ms = parseTimestampMs(raw);
  if (ms > 0) {
    try {
      return new Date(ms).toISOString();
    } catch {
      return '';
    }
  }
  return typeof raw === 'string' ? raw : '';
}

export async function sha256AccountKey(email: string): Promise<string> {
  const norm = email.trim().toLowerCase();
  try {
    if (
      typeof window !== 'undefined' &&
      window.crypto &&
      window.crypto.subtle &&
      typeof window.crypto.subtle.digest === 'function' &&
      typeof TextEncoder !== 'undefined'
    ) {
      const data = new TextEncoder().encode(norm);
      const hashBuf = await window.crypto.subtle.digest('SHA-256', data);
      const hex = Array.from(new Uint8Array(hashBuf))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return `acct_${hex.slice(0, 48)}`;
    }
  } catch {
    // Fallback below if WebCrypto subtle is unavailable in restricted WebViews
  }
  const h1 = (stableNumericId(norm) >>> 0).toString(16).padStart(8, '0');
  const h2 = (stableNumericId(`salt:${norm}`) >>> 0).toString(16).padStart(8, '0');
  const h3 = (stableNumericId(`${norm}:key`) >>> 0).toString(16).padStart(8, '0');
  return `acct_${h1}${h2}${h3}`;
}

export interface SocialAuthIdentity {
  idToken: string;
  uid: string;
  email: string;
  displayName: string;
  photoUrl: string;
}

export function isTrustedCloudAuthUser(fbUser: FirebaseUser | null): fbUser is FirebaseUser {
  if (!fbUser) return false;
  if (fbUser.emailVerified) return true;
  const email = (fbUser.email || '').trim().toLowerCase();
  const isPassword = fbUser.providerData?.some((p) => p.providerId === 'password');
  return Boolean(isPassword && email && email !== MAIN_ADMIN_EMAIL);
}

export function isVerifiedCloudIdentityUser(fbUser: FirebaseUser | null): fbUser is FirebaseUser {
  if (!fbUser) return false;
  return Boolean(fbUser.emailVerified);
}

const FB_LINKED_EMAILS_STORAGE_KEY = 'grade9hub_fb_email_linked_v1';
const unrecoverableStudentAuthCache = new Set<string>();

function readKnownFirebaseLinkedEmails(): Set<string> {
  try {
    const raw = window.localStorage.getItem(FB_LINKED_EMAILS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.map((item) => String(item || '').trim().toLowerCase()).filter(Boolean));
  } catch {
    return new Set();
  }
}

export function isEmailKnownLinkedToFirebase(email: string): boolean {
  const norm = clampStr(email, 180).toLowerCase();
  if (!norm) return false;
  return readKnownFirebaseLinkedEmails().has(norm);
}

function markEmailLinkedToFirebase(email: string): void {
  const norm = clampStr(email, 180).toLowerCase();
  if (!norm) return;
  try {
    const set = readKnownFirebaseLinkedEmails();
    set.add(norm);
    window.localStorage.setItem(FB_LINKED_EMAILS_STORAGE_KEY, JSON.stringify(Array.from(set).slice(-200)));
  } catch {
    // ignore storage restriction
  }
}

async function isCurrentUserCloudAdmin(): Promise<boolean> {
  try {
    await auth.authStateReady?.();
  } catch {
    // ignore authStateReady failure
  }
  const fbUser = auth.currentUser;
  if (!fbUser || !fbUser.emailVerified) return false;
  if ((fbUser.email || '').trim().toLowerCase() === MAIN_ADMIN_EMAIL) {
    await ensureMainAdminRegistryDoc().catch(() => {});
    return true;
  }
  if (!VALID_ID_REGEX.test(fbUser.uid)) return false;
  try {
    const adminDoc = await getDoc(doc(db, 'admins', fbUser.uid));
    return adminDoc.exists();
  } catch {
    return false;
  }
}

async function isCurrentUserCloudAdminOrTeacher(): Promise<boolean> {
  if (await isCurrentUserCloudAdmin()) return true;
  const fbUser = auth.currentUser;
  if (!fbUser || !fbUser.emailVerified || !VALID_ID_REGEX.test(fbUser.uid)) return false;
  try {
    const userDoc = await getDoc(doc(db, 'users', fbUser.uid));
    return userDoc.exists() && userDoc.data()?.role === 'teacher';
  } catch {
    return false;
  }
}

export async function ensureFirebaseStudentEmailAuth(
  email: string,
  password: string,
  displayName?: string,
  rememberMe = true,
  options?: {
    preferCreate?: boolean;
    firebaseLinked?: boolean;
    onAuthError?: (code: string, rawError?: unknown) => void;
  }
): Promise<FirebaseUser | null> {
  const normEmail = clampStr(email, 180).toLowerCase();
  if (!normEmail || normEmail === MAIN_ADMIN_EMAIL || !password) return null;
  const attemptKey = `${normEmail}::${password.length}`;
  try {
    await applyFirebaseAuthPersistence(rememberMe);
    const current = auth.currentUser;
    if (current && (current.email || '').trim().toLowerCase() === normEmail) {
      markEmailLinkedToFirebase(normEmail);
      unrecoverableStudentAuthCache.delete(attemptKey);
      if (displayName && !current.displayName && displayName.trim().length >= 2) {
        await updateProfile(current, { displayName: displayName.trim().slice(0, 120) }).catch(() => {});
      }
      return current;
    }
    if (unrecoverableStudentAuthCache.has(attemptKey)) {
      return null;
    }
    if (current && (current.email || '').trim().toLowerCase() !== normEmail) {
      await firebaseSignOut(auth).catch(() => {});
    }

    const extractAuthCode = (err: unknown): string =>
      typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : '';

    const isFatalProviderOrAccountError = (code: string): boolean =>
      code === 'auth/operation-not-allowed' ||
      code === 'auth/admin-restricted-operation' ||
      code === 'auth/configuration-not-found' ||
      code === 'auth/user-disabled';

    const shouldCreateFirst =
      options?.preferCreate === true ||
      (options?.firebaseLinked !== true && !isEmailKnownLinkedToFirebase(normEmail));

    let signedUser: FirebaseUser | null = null;
    if (shouldCreateFirst) {
      try {
        const created = await createUserWithEmailAndPassword(auth, normEmail, password);
        signedUser = created.user;
      } catch (createErr) {
        const code = extractAuthCode(createErr);
        if (isFatalProviderOrAccountError(code)) {
          options?.onAuthError?.(code);
          return null;
        }
        if (code === 'auth/email-already-in-use') {
          try {
            const cred = await signInWithEmailAndPassword(auth, normEmail, password);
            signedUser = cred.user;
          } catch (signInErr) {
            const signInCode = extractAuthCode(signInErr);
            if (isFatalProviderOrAccountError(signInCode)) {
              options?.onAuthError?.(signInCode, signInErr);
              return null;
            }
            if (signInCode === 'auth/multi-factor-auth-required') {
              options?.onAuthError?.(signInCode, signInErr);
              return null;
            }
            markEmailLinkedToFirebase(normEmail);
            unrecoverableStudentAuthCache.add(attemptKey);
            return null;
          }
        } else {
          return null;
        }
      }
    } else {
      try {
        const cred = await signInWithEmailAndPassword(auth, normEmail, password);
        signedUser = cred.user;
      } catch (signInErr) {
        const code = extractAuthCode(signInErr);
        if (isFatalProviderOrAccountError(code) || code === 'auth/multi-factor-auth-required') {
          options?.onAuthError?.(code, signInErr);
          return null;
        }
        // Do not silently recreate an account that was already known-linked to Firebase Auth
        if (code === 'auth/user-not-found' && options?.firebaseLinked === true) {
          options?.onAuthError?.(code, signInErr);
          return null;
        }
        if (
          code === 'auth/user-not-found' ||
          code === 'auth/invalid-credential' ||
          code === 'auth/invalid-login-credentials'
        ) {
          try {
            const created = await createUserWithEmailAndPassword(auth, normEmail, password);
            signedUser = created.user;
          } catch (createErr) {
            const createCode = extractAuthCode(createErr);
            if (isFatalProviderOrAccountError(createCode)) {
              options?.onAuthError?.(createCode);
              return null;
            }
            unrecoverableStudentAuthCache.add(attemptKey);
            return null;
          }
        } else {
          return null;
        }
      }
    }

    if (signedUser) {
      markEmailLinkedToFirebase(normEmail);
      unrecoverableStudentAuthCache.delete(attemptKey);
      if (displayName && !signedUser.displayName && displayName.trim().length >= 2) {
        await updateProfile(signedUser, { displayName: displayName.trim().slice(0, 120) }).catch(() => {});
      }
    }
    return signedUser;
  } catch {
    return null;
  }
}

async function formatFirebaseSocialIdentity(fbUser: FirebaseUser): Promise<SocialAuthIdentity> {
  const idToken = await fbUser.getIdToken();
  return {
    idToken,
    uid: fbUser.uid,
    email: (fbUser.email || '').trim().toLowerCase(),
    displayName: (fbUser.displayName || '').trim(),
    photoUrl: (fbUser.photoURL || '').trim(),
  };
}

export async function signInWithGoogleCloud(rememberMe = true): Promise<SocialAuthIdentity> {
  await applyFirebaseAuthPersistence(rememberMe);
  const cred = await signInWithPopup(auth, googleProvider, browserPopupRedirectResolver);
  return formatFirebaseSocialIdentity(cred.user);
}

export function isMfaRequiredError(err: unknown): err is MultiFactorError {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return code === 'auth/multi-factor-auth-required';
}

export function resolveMfaError(err: MultiFactorError): MultiFactorResolver {
  return getMultiFactorResolver(auth, err);
}

export function createMfaRecaptchaVerifier(
  container: HTMLElement | string,
  size: 'invisible' | 'normal' = 'invisible'
): RecaptchaVerifier {
  return new RecaptchaVerifier(auth, container, { size });
}

export async function sendMfaSignInSms(
  resolver: MultiFactorResolver,
  hintIndex: number,
  verifier: RecaptchaVerifier
): Promise<string> {
  const hint = resolver.hints[hintIndex] || resolver.hints[0];
  if (!hint) {
    throw new Error('No enrolled phone factor found for this account.');
  }
  const phoneProvider = new PhoneAuthProvider(auth);
  return phoneProvider.verifyPhoneNumber(
    {
      multiFactorHint: hint,
      session: resolver.session,
    },
    verifier
  );
}

export async function completeMfaSignInWithCode(
  resolver: MultiFactorResolver,
  verificationId: string,
  code: string
): Promise<SocialAuthIdentity> {
  const cred = PhoneAuthProvider.credential(verificationId, code.trim());
  const assertion = PhoneMultiFactorGenerator.assertion(cred);
  const userCred = await resolver.resolveSignIn(assertion);
  return formatFirebaseSocialIdentity(userCred.user);
}

export function getEnrolledMfaFactors(): MultiFactorInfo[] {
  const fbUser = auth.currentUser;
  if (!fbUser) return [];
  try {
    return multiFactor(fbUser).enrolledFactors || [];
  } catch {
    return [];
  }
}

export async function sendMfaEnrollmentSms(
  phoneNumber: string,
  verifier: RecaptchaVerifier
): Promise<string> {
  const fbUser = auth.currentUser;
  if (!fbUser) {
    throw new Error('You must be signed in with Firebase to enable 2FA.');
  }
  const session = await multiFactor(fbUser).getSession();
  const phoneProvider = new PhoneAuthProvider(auth);
  return phoneProvider.verifyPhoneNumber(
    {
      phoneNumber: phoneNumber.trim(),
      session,
    },
    verifier
  );
}

export async function enrollMfaPhoneFactor(
  verificationId: string,
  code: string,
  displayName = 'Phone SMS'
): Promise<void> {
  const fbUser = auth.currentUser;
  if (!fbUser) {
    throw new Error('You must be signed in with Firebase to enable 2FA.');
  }
  const cred = PhoneAuthProvider.credential(verificationId, code.trim());
  const assertion = PhoneMultiFactorGenerator.assertion(cred);
  await multiFactor(fbUser).enroll(assertion, displayName.trim().slice(0, 40) || 'Phone SMS');
}

export async function unenrollMfaFactor(factor: MultiFactorInfo): Promise<void> {
  const fbUser = auth.currentUser;
  if (!fbUser) {
    throw new Error('You must be signed in with Firebase to manage 2FA.');
  }
  await multiFactor(fbUser).unenroll(factor);
}

export async function signOutFirebaseCloud(): Promise<void> {
  try {
    if (auth.currentUser) {
      await firebaseSignOut(auth);
    }
  } catch {
    // ignore sign-out error
  }
}

export async function ensureMainAdminRegistryDoc(): Promise<void> {
  const fbUser = auth.currentUser;
  if (
    !fbUser ||
    !fbUser.emailVerified ||
    (fbUser.email || '').trim().toLowerCase() !== MAIN_ADMIN_EMAIL
  ) {
    return;
  }
  const path = `admins/${fbUser.uid}`;
  try {
    const ref = doc(db, 'admins', fbUser.uid);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid: fbUser.uid,
        email: MAIN_ADMIN_EMAIL,
        createdAt: serverTimestamp(),
      });
    }
  } catch (err) {
    logStructuredFirestoreError('admin_registry_bootstrap', err, OperationType.WRITE, path);
  }
}

export async function syncAdminRegistryEntry(
  targetUid: string,
  targetEmail: string,
  grantAdmin: boolean
): Promise<void> {
  const fbUser = auth.currentUser;
  if (
    !fbUser ||
    !fbUser.emailVerified ||
    (fbUser.email || '').trim().toLowerCase() !== MAIN_ADMIN_EMAIL
  ) {
    return;
  }
  const cleanUid = clampStr(targetUid, 128);
  const cleanEmail = clampStr(targetEmail, 180).toLowerCase();
  if (!VALID_ID_REGEX.test(cleanUid) || !cleanEmail || cleanEmail === MAIN_ADMIN_EMAIL) return;

  try {
    const ref = doc(db, 'admins', cleanUid);
    if (grantAdmin) {
      await setDoc(ref, {
        uid: cleanUid,
        email: cleanEmail,
        createdAt: serverTimestamp(),
      });
      clearCloudError('admin_registry_sync');
    } else {
      await deleteDoc(ref).catch(() => {});
      clearCloudError('admin_registry_sync');
    }
  } catch (err) {
    recordCloudError('admin_registry_sync', err);
  }
}

export interface CloudFetchResult<T> {
  ok: boolean;
  data: T;
  fromServer: boolean;
  permissionDenied: boolean;
  error?: string;
}

export async function fetchUserStatsFromServer(
  uid: string
): Promise<CloudFetchResult<{ profile: CloudUserProfile | null; attempts: CloudQuizAttemptInput[] }>> {
  if (!VALID_ID_REGEX.test(uid)) {
    return { ok: false, data: { profile: null, attempts: [] }, fromServer: false, permissionDenied: false };
  }
  if (auth.currentUser && auth.currentUser.uid === uid && !isTrustedCloudAuthUser(auth.currentUser)) {
    return { ok: false, data: { profile: null, attempts: [] }, fromServer: false, permissionDenied: false };
  }

  const userPath = `users/${uid}`;
  const userRef = doc(db, 'users', uid);
  let profile: CloudUserProfile | null = null;
  let rawUserDocData: Record<string, unknown> | null = null;
  let fromServer = true;
  let permissionDenied = false;
  let lastError: string | undefined;

  try {
    const snap = await getDocFromServer(userRef);
    if (snap.exists()) {
      rawUserDocData = snap.data() as Record<string, unknown>;
    }
    clearCloudError('users_profile');
  } catch (err) {
    fromServer = false;
    permissionDenied = isPermissionDeniedError(err);
    lastError = err instanceof Error ? err.message : String(err);
    logStructuredFirestoreError('users_profile', err, OperationType.GET, userPath);
    if (permissionDenied) {
      return {
        ok: false,
        data: { profile: null, attempts: [] },
        fromServer: false,
        permissionDenied: true,
        error: lastError,
      };
    }
    // Fallback to SDK local cache only when offline/transient network issue
    try {
      const cachedSnap = await getDoc(userRef);
      if (cachedSnap.exists()) {
        rawUserDocData = cachedSnap.data() as Record<string, unknown>;
      }
    } catch {
      // ignore cached fallback miss
    }
  }

  const attempts: CloudQuizAttemptInput[] = [];
  if (rawUserDocData) {
    const attemptsPath = `users/${uid}/quiz_attempts`;
    try {
      const q = query(
        collection(db, 'users', uid, 'quiz_attempts'),
        where('userId', '==', uid)
      );
      const snaps = fromServer ? await getDocsFromServer(q) : await getDocs(q);
      snaps.forEach((docSnap) => {
        const d = docSnap.data();
        const mode =
          d.mode === 'all_chapters' || d.mode === 'general' ? d.mode : 'chapter';
        const ch = Number(d.chapterNumber || 0);
        attempts.push({
          mode,
          chapterNumber: ch >= 1 && ch <= 11 ? ch : null,
          totalQuestions: clampNonNegInt(d.totalQuestions, 500),
          correctCount: clampNonNegInt(d.correctCount, 500),
          scorePercent: clampPercent(d.scorePercent),
          pointsAwarded: clampNonNegInt(d.pointsAwarded, 1000),
        });
      });
    } catch (err) {
      if (isPermissionDeniedError(err)) {
        permissionDenied = true;
      }
      logStructuredFirestoreError('quiz_attempts', err, OperationType.LIST, attemptsPath);
    }

    const d = rawUserDocData;
    const attemptQuestionsSum = attempts.reduce((sum, a) => sum + a.totalQuestions, 0);
    const attemptCorrectSum = attempts.reduce((sum, a) => sum + a.correctCount, 0);
    const attemptAvg =
      attempts.length > 0
        ? Math.round((attempts.reduce((sum, a) => sum + a.scorePercent, 0) / attempts.length) * 10) / 10
        : 0;
    const attemptBest =
      attempts.length > 0 ? Math.max(...attempts.map((a) => a.scorePercent)) : 0;

    const totalPoints = Math.max(
      clampNonNegInt(d.totalPoints, 1000000),
      clampNonNegInt(d.total_points_v2, 1000000)
    );
    const activityPoints = Math.max(
      clampNonNegInt(d.activityPoints, 1000000),
      clampNonNegInt(d.activity_points_v2, 1000000)
    );
    const quizPoints = Math.max(
      d.quizPoints !== undefined ? clampNonNegInt(d.quizPoints, 1000000) : totalPoints,
      clampNonNegInt(d.quiz_points_v2, 1000000)
    );
    const quizzesCompleted = Math.max(
      clampNonNegInt(d.quizzesCompleted, 100000),
      clampNonNegInt(d.quiz_attempt_count_v2, 100000),
      attempts.length
    );
    const correctAnswers = Math.max(
      clampNonNegInt(d.correctAnswers, 1000000),
      clampNonNegInt(d.correct_answers_v2, 1000000),
      attemptCorrectSum
    );
    const questionsAnswered = Math.max(
      clampNonNegInt(d.questionsAnswered, 1000000),
      clampNonNegInt(d.questions_answered_v2, 1000000),
      attemptQuestionsSum,
      correctAnswers
    );
    const computed = computeStudentFairMetrics({
      correctAnswers,
      questionsAnswered,
      quizzesCompleted,
      avgScorePercent:
        d.avg_score_percent_v2 !== undefined
          ? clampPercent(d.avg_score_percent_v2)
          : d.avgScorePercent !== undefined
          ? clampPercent(d.avgScorePercent)
          : attemptAvg,
      bestScorePercent:
        d.best_score_percent_v2 !== undefined
          ? Math.max(clampPercent(d.best_score_percent_v2), clampPercent(d.bestScorePercent))
          : d.bestScorePercent !== undefined
          ? clampPercent(d.bestScorePercent)
          : attemptBest,
      activityPoints,
    });

    const resolvedTotal = Math.max(totalPoints, quizPoints + activityPoints);
    const resolvedFair =
      d.fair_score_v2 !== undefined || d.fairScore !== undefined
        ? Math.max(clampPercent(d.fair_score_v2), clampPercent(d.fairScore), computed.fairScore)
        : computed.fairScore;
    const resolvedActScore =
      d.activity_score_v2 !== undefined || d.activityScore !== undefined
        ? Math.max(
            clampNonNegInt(d.activity_score_v2, 10000000),
            clampNonNegInt(d.activityScore, 10000000),
            computed.activityScore
          )
        : computed.activityScore;
    const updatedAtMs = Math.max(
      Number(d.updated_at_ms || 0),
      parseTimestampMs(d.updatedAt),
      parseTimestampMs(d.lastActiveAt),
      Date.now()
    );
    const stateVersionV2 = Math.max(
      clampNonNegInt(d.state_version_v2, 100000000),
      resolvedTotal + computed.quizzesCompleted + computed.questionsAnswered,
      1
    );

    profile = {
      uid: String(d.uid || uid),
      name: clampStr(d.name || 'Grade 9 User', 120),
      email: clampStr(d.email || '', 180).toLowerCase(),
      role: d.role === 'teacher' ? 'teacher' : 'student',
      isAdmin: Boolean(d.isAdmin),
      grade: clampStr(d.grade || '', 40),
      bio: clampStr(d.bio || '', 500),
      birthday: clampStr(d.birthday || '', 20),
      avatarUrl: sanitizeAvatarForFirestore(d.avatarUrl),
      notificationsEnabled: d.notificationsEnabled !== false,
      notifPromptStatus: sanitizeNotifStatus(d.notifPromptStatus),
      totalPoints: resolvedTotal,
      quizPoints,
      activityPoints,
      quizzesCompleted: computed.quizzesCompleted,
      correctAnswers: computed.correctAnswers,
      questionsAnswered: computed.questionsAnswered,
      avgScorePercent: computed.avgScorePercent,
      bestScorePercent: computed.bestScorePercent,
      fairScore: resolvedFair,
      activityScore: resolvedActScore,
      total_points_v2: resolvedTotal,
      quiz_points_v2: quizPoints,
      activity_points_v2: activityPoints,
      quiz_attempt_count_v2: computed.quizzesCompleted,
      questions_answered_v2: computed.questionsAnswered,
      correct_answers_v2: computed.correctAnswers,
      avg_score_percent_v2: computed.avgScorePercent,
      best_score_percent_v2: computed.bestScorePercent,
      fair_score_v2: resolvedFair,
      activity_score_v2: resolvedActScore,
      state_version_v2: stateVersionV2,
      updated_at_ms: updatedAtMs,
      isRestricted: Boolean(d.isRestricted),
      restrictionReason: clampStr(d.restrictionReason || '', 300),
      lastLoginAt: clampStr(d.lastLoginAt || '', 64),
      lastActiveAt: clampStr(d.lastActiveAt || '', 64) || toIsoFromTimestampOrString(d.updatedAt),
    };
  }

  return {
    ok: Boolean(profile) || fromServer,
    data: { profile, attempts },
    fromServer,
    permissionDenied,
    error: lastError,
  };
}

export async function pullCloudUserProfile(uid: string): Promise<{
  profile: CloudUserProfile | null;
  attempts: CloudQuizAttemptInput[];
}> {
  const res = await fetchUserStatsFromServer(uid);
  return res.data;
}

const lastPeerPresenceWriteByUid = new Map<
  string,
  { fingerprint: string; atMs: number }
>();
const PEER_PRESENCE_DEDUP_MS = 30_000;

export async function syncCloudPeerPresence(
  appUser: User | null | undefined,
  online: boolean,
  section = 'home'
): Promise<void> {
  const fbUser = auth.currentUser;
  if (!isTrustedCloudAuthUser(fbUser) || !VALID_ID_REGEX.test(fbUser.uid) || !appUser) return;

  const isMainAdmin =
    (fbUser.email || '').trim().toLowerCase() === MAIN_ADMIN_EMAIL;
  const safeName =
    clampStr(appUser.name || fbUser.displayName || 'Grade 9 Student', 120) ||
    'Grade 9 Student';
  const validName = safeName.length >= 2 ? safeName : 'Grade 9 Student';
  const safeRole: 'student' | 'teacher' =
    isMainAdmin || appUser.role === 'teacher' ? 'teacher' : 'student';
  const safeAdmin = isMainAdmin || Boolean(appUser.isAdmin);
  const safeGrade = clampStr(appUser.grade || '', 40);
  const safeAvatar = sanitizeAvatarForFirestore(appUser.avatar_url);
  const safeBio = clampStr(appUser.bio || '', 500);
  const safeSection = clampStr(online ? section : '', 40);
  const fingerprint = `${validName}|${safeGrade}|${safeAvatar}|${safeBio}|${safeRole}|${safeAdmin}|${Boolean(
    online
  )}|${safeSection}`;
  const prevWrite = lastPeerPresenceWriteByUid.get(fbUser.uid);
  const nowMs = Date.now();
  if (
    prevWrite &&
    prevWrite.fingerprint === fingerprint &&
    nowMs - prevWrite.atMs < PEER_PRESENCE_DEDUP_MS
  ) {
    return;
  }

  const nowIso = new Date(nowMs).toISOString();
  const ref = doc(db, 'peer_presence', fbUser.uid);

  try {
    const existing = await getDoc(ref).catch(() => null);
    const rawNumId = Number(appUser.id);
    const safeNumericId =
      Number.isFinite(rawNumId) && rawNumId > 0 ? Math.trunc(rawNumId) : stableNumericId(fbUser.uid);
    const basePayload = {
      numericId: safeNumericId,
      name: validName,
      grade: safeGrade,
      avatarUrl: safeAvatar,
      bio: safeBio,
      online: Boolean(online),
      currentSection: safeSection,
      lastActiveAtIso: nowIso,
      updatedAt: serverTimestamp(),
    };

    if (!existing || !existing.exists()) {
      await setDoc(ref, {
        uid: fbUser.uid,
        role: isMainAdmin ? 'teacher' : 'student',
        isAdmin: isMainAdmin,
        isRestricted: false,
        ...basePayload,
      });
    } else {
      const existingData = existing.data();
      const canUpdatePrivilege = await isCurrentUserCloudAdmin().catch(() => false);
      if (canUpdatePrivilege) {
        await setDoc(
          ref,
          {
            role: safeRole,
            isAdmin: safeAdmin,
            isRestricted: !isMainAdmin && Boolean(appUser.isRestricted),
            ...basePayload,
          },
          { merge: true }
        );
      } else {
        await setDoc(
          ref,
          {
            ...basePayload,
            role: existingData.role === 'teacher' ? 'teacher' : 'student',
            isAdmin: Boolean(existingData.isAdmin),
          },
          { merge: true }
        );
      }
      clearCloudError('peer_presence_write');
    }
    lastPeerPresenceWriteByUid.set(fbUser.uid, { fingerprint, atMs: Date.now() });
  } catch (err) {
    recordCloudError('peer_presence_write', err);
  }
}

export async function fetchAllPeerPresenceFromServer(): Promise<
  CloudFetchResult<CloudPeerPresence[]>
> {
  await auth.authStateReady().catch(() => {});
  const fbUser = auth.currentUser;
  if (!isTrustedCloudAuthUser(fbUser)) {
    return { ok: false, data: [], fromServer: false, permissionDenied: false };
  }
  const mapSnaps = (snaps: { forEach: (cb: (docSnap: { id: string; data: () => Record<string, unknown> }) => void) => void }) => {
    const now = Date.now();
    const list: CloudPeerPresence[] = [];
    snaps.forEach((docSnap) => {
      const d = docSnap.data();
      const updatedMs = Math.max(
        parseTimestampMs(d.updatedAt),
        parseTimestampMs(d.lastActiveAtIso)
      );
      const updatedIso = updatedMs > 0 ? new Date(updatedMs).toISOString() : clampStr(d.lastActiveAtIso || '', 64);
      const isFresh = updatedMs > 0 && now - updatedMs <= PEER_ONLINE_TTL_MS;
      const uid = clampStr(d.uid || docSnap.id, 128);
      if (!uid) return;
      if (isRevokedCloudIdentity(uid, docSnap.id)) return;
      list.push({
        uid,
        numericId: Number(d.numericId) || stableNumericId(uid),
        name: clampStr(d.name || 'Grade 9 Student', 120) || 'Grade 9 Student',
        role: d.role === 'teacher' ? 'teacher' : 'student',
        isAdmin: Boolean(d.isAdmin),
        grade: clampStr(d.grade || '', 40),
        avatarUrl: sanitizeAvatarForFirestore(d.avatarUrl),
        bio: clampStr(d.bio || '', 500),
        online: Boolean(d.online) && isFresh,
        currentSection: Boolean(d.online) && isFresh ? clampStr(d.currentSection || 'home', 40) : '',
        isRestricted: Boolean(d.isRestricted),
        lastActiveAtIso: clampStr(d.lastActiveAtIso || updatedIso, 64),
      });
    });
    return list;
  };

  try {
    const isAdminViewer = await isCurrentUserCloudAdmin().catch(() => false);
    if (isAdminViewer) {
      await refreshAdminRevocationCache().catch(() => {});
    }
    const q = isAdminViewer
      ? query(collection(db, 'peer_presence'), limit(300))
      : query(
          collection(db, 'peer_presence'),
          where('role', 'in', ['student', 'teacher']),
          limit(300)
        );
    const snaps = await getDocsFromServer(q);
    clearCloudError('peer_presence');
    return { ok: true, data: mapSnaps(snaps), fromServer: true, permissionDenied: false };
  } catch (err) {
    const denied = isPermissionDeniedError(err);
    logStructuredFirestoreError('peer_presence', err, OperationType.LIST, 'peer_presence');
    return {
      ok: false,
      data: [],
      fromServer: false,
      permissionDenied: denied,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function pullAllPeerPresence(): Promise<CloudPeerPresence[]> {
  const res = await fetchAllPeerPresenceFromServer();
  return res.data;
}

export function subscribeAllPeerPresence(
  onChange: (peers: CloudPeerPresence[]) => void,
  onError?: (err: unknown) => void
): () => void {
  let disposed = false;
  let unsubSnap: (() => void) | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;

  const stopSnap = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (unsubSnap) {
      try {
        unsubSnap();
      } catch {
        // ignore unsubscribe error
      }
      unsubSnap = null;
    }
  };

  const scheduleReconnect = () => {
    if (disposed || retryTimer) return;
    const delayMs = Math.min(30_000, 2_000 * Math.pow(2, retryAttempt));
    retryAttempt = Math.min(retryAttempt + 1, 4);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!disposed) void attach();
    }, delayMs);
  };

  const attach = async () => {
    stopSnap();
    await auth.authStateReady().catch(() => {});
    if (disposed) return;
    const fbUser = auth.currentUser;
    if (!isTrustedCloudAuthUser(fbUser)) return;
    try {
      const q = query(
        collection(db, 'peer_presence'),
        where('role', 'in', ['student', 'teacher']),
        limit(300)
      );
      unsubSnap = onSnapshot(
        q,
        (snaps) => {
          if (disposed) return;
          retryAttempt = 0;
          clearCloudError('peer_presence');
          const now = Date.now();
          const list: CloudPeerPresence[] = [];
          snaps.forEach((docSnap) => {
            const d = docSnap.data();
            const updatedMs = Math.max(
              parseTimestampMs(d.updatedAt),
              parseTimestampMs(d.lastActiveAtIso)
            );
            const updatedIso =
              updatedMs > 0 ? new Date(updatedMs).toISOString() : clampStr(d.lastActiveAtIso || '', 64);
            const isFresh = updatedMs > 0 && now - updatedMs <= PEER_ONLINE_TTL_MS;
            const uid = clampStr(d.uid || docSnap.id, 128);
            if (!uid) return;
            if (isRevokedCloudIdentity(uid, docSnap.id)) return;
            list.push({
              uid,
              numericId: Number(d.numericId) || stableNumericId(uid),
              name: clampStr(d.name || 'Grade 9 Student', 120) || 'Grade 9 Student',
              role: d.role === 'teacher' ? 'teacher' : 'student',
              isAdmin: Boolean(d.isAdmin),
              grade: clampStr(d.grade || '', 40),
              avatarUrl: sanitizeAvatarForFirestore(d.avatarUrl),
              bio: clampStr(d.bio || '', 500),
              online: Boolean(d.online) && isFresh,
              currentSection:
                Boolean(d.online) && isFresh ? clampStr(d.currentSection || 'home', 40) : '',
              isRestricted: Boolean(d.isRestricted),
              lastActiveAtIso: clampStr(d.lastActiveAtIso || updatedIso, 64),
            });
          });
          onChange(list);
        },
        (err) => {
          logStructuredFirestoreError('peer_presence_live', err, OperationType.LIST, 'peer_presence');
          onError?.(err);
          if (!isPermissionDeniedError(err)) {
            scheduleReconnect();
          }
        }
      );
    } catch (err) {
      logStructuredFirestoreError('peer_presence_live', err, OperationType.LIST, 'peer_presence');
      onError?.(err);
      if (!isPermissionDeniedError(err)) {
        scheduleReconnect();
      }
    }
  };

  void attach();
  const unsubAuth = onAuthStateChanged(auth, () => {
    retryAttempt = 0;
    void attach();
  });

  return () => {
    disposed = true;
    stopSnap();
    unsubAuth();
  };
}

export interface CloudSyncStatsInput {
  totalPoints?: number;
  quizPoints?: number;
  activityPoints?: number;
  quizzesCompleted?: number;
  correctAnswers?: number;
  questionsAnswered?: number;
  avgScorePercent?: number;
  bestScorePercent?: number;
  fairScore?: number;
  activityScore?: number;
  state_version_v2?: number;
  updated_at_ms?: number;
}

export async function syncCurrentUserToFirestore(
  appUser: User,
  stats?: CloudSyncStatsInput
): Promise<{ ok: boolean; permissionDenied: boolean; error?: string }> {
  await auth.authStateReady().catch(() => {});
  const fbUser = auth.currentUser;
  if (!isTrustedCloudAuthUser(fbUser) || !fbUser.email) {
    return { ok: false, permissionDenied: false, error: 'Not signed in to verified cloud auth' };
  }
  if (fbUser.email.trim().toLowerCase() !== appUser.email.trim().toLowerCase()) {
    return { ok: false, permissionDenied: false, error: 'Email mismatch' };
  }
  if (!VALID_ID_REGEX.test(fbUser.uid)) {
    return { ok: false, permissionDenied: false, error: 'Invalid UID' };
  }

  const isMainAdmin = fbUser.email.trim().toLowerCase() === MAIN_ADMIN_EMAIL;
  if (isMainAdmin) {
    await ensureMainAdminRegistryDoc().catch(() => {});
  }

  const safeName = clampStr(appUser.name || fbUser.displayName || 'Grade 9 User', 120);
  const safeValidName = safeName.length >= 2 ? safeName : 'Grade 9 User';
  if ((fbUser.displayName || '').trim() !== safeValidName) {
    void updateProfile(fbUser, { displayName: safeValidName }).catch(() => {});
  }
  const safeGrade = clampStr(appUser.grade || '', 40);
  const safeBio = clampStr(appUser.bio || '', 500);
  const safeBirthday = clampStr(appUser.birthday || '', 20);
  const safeAvatar = sanitizeAvatarForFirestore(appUser.avatar_url);
  const safeNotifEnabled = appUser.notifications_enabled !== false;
  const safeNotifPrompt = sanitizeNotifStatus(appUser.notif_prompt_status);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const userPath = `users/${fbUser.uid}`;
  const userRef = doc(db, 'users', fbUser.uid);

  let existingPoints = 0;
  let existingQuizPoints = 0;
  let existingActivityPoints = 0;
  let existingQuizzes = 0;
  let existingCorrect = 0;
  let existingAnswered = 0;
  let existingAvg = 0;
  let existingBest = 0;
  let existingStateVersion = 0;
  let existingUpdatedAtMs = 0;
  let docExists = false;

  try {
    let snap = await withCloudTimeout(getDocFromServer(userRef), 6000, null);
    if (!snap) {
      snap = await withCloudTimeout(getDoc(userRef), 3000, null);
    }
    if (snap && snap.exists()) {
      docExists = true;
      const d = snap.data();
      existingPoints = Math.max(
        clampNonNegInt(d.totalPoints, 1000000),
        clampNonNegInt(d.total_points_v2, 1000000)
      );
      existingQuizPoints = Math.max(
        clampNonNegInt(d.quizPoints, 1000000),
        clampNonNegInt(d.quiz_points_v2, 1000000)
      );
      existingActivityPoints = Math.max(
        clampNonNegInt(d.activityPoints, 1000000),
        clampNonNegInt(d.activity_points_v2, 1000000)
      );
      existingQuizzes = Math.max(
        clampNonNegInt(d.quizzesCompleted, 100000),
        clampNonNegInt(d.quiz_attempt_count_v2, 100000)
      );
      existingCorrect = Math.max(
        clampNonNegInt(d.correctAnswers, 1000000),
        clampNonNegInt(d.correct_answers_v2, 1000000)
      );
      existingAnswered = Math.max(
        clampNonNegInt(d.questionsAnswered, 1000000),
        clampNonNegInt(d.questions_answered_v2, 1000000),
        existingCorrect
      );
      existingAvg = clampPercent(d.avg_score_percent_v2 ?? d.avgScorePercent);
      existingBest = Math.max(clampPercent(d.best_score_percent_v2), clampPercent(d.bestScorePercent));
      existingStateVersion = clampNonNegInt(d.state_version_v2, 100000000);
      existingUpdatedAtMs = Math.max(Number(d.updated_at_ms || 0), parseTimestampMs(d.updatedAt));
    } else if (!isMainAdmin) {
      const revoked = await isCurrentUserCloudRevoked(fbUser.email, fbUser.uid).catch(() => false);
      if (revoked) {
        return { ok: false, permissionDenied: false, error: 'Account revoked' };
      }
    }
  } catch (err) {
    const denied = isPermissionDeniedError(err);
    logStructuredFirestoreError('sync_user_read', err, OperationType.GET, userPath);
    return {
      ok: false,
      permissionDenied: denied,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const incomingPoints = clampNonNegInt(stats?.totalPoints, 1000000);
  const incomingQuizPts = clampNonNegInt(stats?.quizPoints, 1000000);
  const incomingActPts = clampNonNegInt(stats?.activityPoints, 1000000);
  const incomingQuizzes = clampNonNegInt(stats?.quizzesCompleted, 100000);
  const incomingCorrect = clampNonNegInt(stats?.correctAnswers, 1000000);
  const incomingAnswered = Math.max(clampNonNegInt(stats?.questionsAnswered, 1000000), incomingCorrect);
  const incomingVersion = clampNonNegInt(stats?.state_version_v2, 100000000);
  const incomingUpdatedAtMs = Number(stats?.updated_at_ms || 0);

  const nextActPts = Math.max(existingActivityPoints, incomingActPts);
  let nextQuizPts = Math.max(existingQuizPoints, incomingQuizPts);
  const nextPoints = Math.max(existingPoints, incomingPoints, nextQuizPts + nextActPts);
  if (nextQuizPts === 0 && nextPoints > nextActPts) {
    nextQuizPts = Math.max(0, nextPoints - nextActPts);
  }
  const nextQuizzes = Math.max(existingQuizzes, incomingQuizzes);
  const nextCorrect = Math.max(existingCorrect, incomingCorrect);
  const nextAnswered = Math.max(existingAnswered, incomingAnswered, nextCorrect);

  const hasFresherLocalStats =
    incomingQuizzes > existingQuizzes ||
    incomingAnswered > existingAnswered ||
    incomingVersion > existingStateVersion ||
    (incomingQuizzes === existingQuizzes &&
      incomingAnswered === existingAnswered &&
      incomingUpdatedAtMs >= existingUpdatedAtMs &&
      stats?.avgScorePercent !== undefined);
  const resolvedAvg =
    hasFresherLocalStats && stats?.avgScorePercent !== undefined
      ? clampPercent(stats.avgScorePercent)
      : existingAvg || clampPercent(stats?.avgScorePercent);
  const resolvedBest = Math.max(existingBest, clampPercent(stats?.bestScorePercent), resolvedAvg);

  const fairMetrics = computeStudentFairMetrics({
    correctAnswers: nextCorrect,
    questionsAnswered: nextAnswered,
    quizzesCompleted: nextQuizzes,
    avgScorePercent: resolvedAvg,
    bestScorePercent: resolvedBest,
    activityPoints: nextActPts,
  });

  const nextStateVersion = Math.max(
    existingStateVersion,
    incomingVersion,
    nextPoints + fairMetrics.quizzesCompleted + fairMetrics.questionsAnswered,
    1
  );
  const nextUpdatedAtMs = Math.max(nowMs, existingUpdatedAtMs, incomingUpdatedAtMs);

  try {
    const sharedUserMetrics = {
      name: safeValidName,
      grade: safeGrade,
      bio: safeBio,
      birthday: safeBirthday,
      avatarUrl: safeAvatar,
      notificationsEnabled: safeNotifEnabled,
      notifPromptStatus: safeNotifPrompt,
      totalPoints: nextPoints,
      quizPoints: nextQuizPts,
      activityPoints: nextActPts,
      quizzesCompleted: fairMetrics.quizzesCompleted,
      correctAnswers: fairMetrics.correctAnswers,
      questionsAnswered: fairMetrics.questionsAnswered,
      avgScorePercent: fairMetrics.avgScorePercent,
      bestScorePercent: fairMetrics.bestScorePercent,
      fairScore: fairMetrics.fairScore,
      activityScore: fairMetrics.activityScore,
      total_points_v2: nextPoints,
      quiz_points_v2: nextQuizPts,
      activity_points_v2: nextActPts,
      quiz_attempt_count_v2: fairMetrics.quizzesCompleted,
      questions_answered_v2: fairMetrics.questionsAnswered,
      correct_answers_v2: fairMetrics.correctAnswers,
      avg_score_percent_v2: fairMetrics.avgScorePercent,
      best_score_percent_v2: fairMetrics.bestScorePercent,
      fair_score_v2: fairMetrics.fairScore,
      activity_score_v2: fairMetrics.activityScore,
      state_version_v2: nextStateVersion,
      updated_at_ms: nextUpdatedAtMs,
      lastLoginAt: clampStr(appUser.lastLoginAt || nowIso, 64),
      lastActiveAt: nowIso,
      updatedAt: serverTimestamp(),
    };

    if (!docExists) {
      await setDoc(userRef, {
        uid: fbUser.uid,
        email: fbUser.email.trim(),
        role: isMainAdmin ? 'teacher' : 'student',
        isAdmin: isMainAdmin,
        isRestricted: false,
        restrictionReason: '',
        createdAt: serverTimestamp(),
        ...sharedUserMetrics,
      });
    } else {
      await setDoc(userRef, sharedUserMetrics, { merge: true });
    }
    clearCloudError('sync_user_write');
  } catch (err) {
    const denied = isPermissionDeniedError(err);
    logStructuredFirestoreError(
      'sync_user_write',
      err,
      docExists ? OperationType.UPDATE : OperationType.CREATE,
      userPath
    );
    return {
      ok: false,
      permissionDenied: denied,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const isStudentAccount =
    !isMainAdmin &&
    (appUser.role || 'student').trim().toLowerCase() === 'student' &&
    !appUser.isAdmin;

  if (isStudentAccount) {
    const lbPath = `leaderboard_entries/${fbUser.uid}`;
    const lbRef = doc(db, 'leaderboard_entries', fbUser.uid);
    try {
      const lbSnap = await getDoc(lbRef);
      const lbMetrics = {
        name: safeValidName,
        grade: safeGrade,
        avatarUrl: safeAvatar,
        totalPoints: nextPoints,
        quizPoints: nextQuizPts,
        activityPoints: nextActPts,
        quizzesCompleted: fairMetrics.quizzesCompleted,
        correctAnswers: fairMetrics.correctAnswers,
        questionsAnswered: fairMetrics.questionsAnswered,
        avgScorePercent: fairMetrics.avgScorePercent,
        bestScorePercent: fairMetrics.bestScorePercent,
        fairScore: fairMetrics.fairScore,
        activityScore: fairMetrics.activityScore,
        total_points_v2: nextPoints,
        quiz_points_v2: nextQuizPts,
        activity_points_v2: nextActPts,
        quiz_attempt_count_v2: fairMetrics.quizzesCompleted,
        questions_answered_v2: fairMetrics.questionsAnswered,
        correct_answers_v2: fairMetrics.correctAnswers,
        avg_score_percent_v2: fairMetrics.avgScorePercent,
        best_score_percent_v2: fairMetrics.bestScorePercent,
        fair_score_v2: fairMetrics.fairScore,
        activity_score_v2: fairMetrics.activityScore,
        state_version_v2: nextStateVersion,
        updated_at_ms: nextUpdatedAtMs,
        lastActiveAt: nowIso,
        updatedAt: serverTimestamp(),
      };
      if (!lbSnap.exists()) {
        await setDoc(lbRef, {
          uid: fbUser.uid,
          role: 'student',
          ...lbMetrics,
        });
      } else {
        await setDoc(lbRef, lbMetrics, { merge: true });
      }
      clearCloudError('sync_leaderboard_write');
    } catch (err) {
      const denied = isPermissionDeniedError(err);
      logStructuredFirestoreError('sync_leaderboard_write', err, OperationType.WRITE, lbPath);
      return {
        ok: false,
        permissionDenied: denied,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  await syncCloudPeerPresence(appUser, true, 'home').catch((err) => {
    recordCloudError('peer_presence_write', err);
  });
  return { ok: true, permissionDenied: false };
}

export async function recordQuizAttemptToCloud(
  attempt: CloudQuizAttemptInput,
  updatedStats?: CloudSyncStatsInput,
  appUser?: User | null
): Promise<{ ok: boolean; permissionDenied: boolean }> {
  const fbUser = auth.currentUser;
  if (!isTrustedCloudAuthUser(fbUser) || !fbUser.email || !VALID_ID_REGEX.test(fbUser.uid)) {
    return { ok: false, permissionDenied: false };
  }

  const attemptId = `qa_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const path = `users/${fbUser.uid}/quiz_attempts/${attemptId}`;
  let denied = false;
  try {
    await setDoc(doc(db, 'users', fbUser.uid, 'quiz_attempts', attemptId), {
      userId: fbUser.uid,
      mode: attempt.mode,
      chapterNumber:
        attempt.chapterNumber && attempt.chapterNumber >= 1 && attempt.chapterNumber <= 11
          ? attempt.chapterNumber
          : 0,
      totalQuestions: clampNonNegInt(attempt.totalQuestions, 500),
      correctCount: clampNonNegInt(attempt.correctCount, 500),
      scorePercent: clampPercent(attempt.scorePercent),
      pointsAwarded: clampNonNegInt(attempt.pointsAwarded, 1000),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    denied = isPermissionDeniedError(err);
    logStructuredFirestoreError('quiz_attempt_write', err, OperationType.CREATE, path);
  }

  if (appUser) {
    const syncRes = await syncCurrentUserToFirestore(appUser, updatedStats);
    return { ok: syncRes.ok, permissionDenied: denied || syncRes.permissionDenied };
  }
  return { ok: !denied, permissionDenied: denied };
}

export async function pullAllSchoolAccountsAsAdmin(): Promise<SchoolAccountMirrorRow[]> {
  if (!(await isCurrentUserCloudAdmin())) {
    return [];
  }

  const results: SchoolAccountMirrorRow[] = [];
  const path = 'school_accounts';
  try {
    const snaps = await getDocs(query(collection(db, 'school_accounts'), limit(500)));
    snaps.forEach((docSnap) => {
      const d = docSnap.data();
      const email = clampStr(d.email, 180).toLowerCase();
      const passwordHash = clampStr(d.passwordHash, 200);
      if (!email || !passwordHash) return;
      results.push({
        accountKey: clampStr(d.accountKey, 128),
        email,
        name: clampStr(d.name || 'Grade 9 Student', 120),
        role: d.role === 'teacher' ? 'teacher' : 'student',
        isAdmin: Boolean(d.isAdmin),
        passwordHash,
        grade: clampStr(d.grade || '', 40),
        bio: clampStr(d.bio || '', 500),
        birthday: clampStr(d.birthday || '', 20),
        avatarUrl: sanitizeAvatarForFirestore(d.avatarUrl),
        notifPromptStatus: sanitizeNotifStatus(d.notifPromptStatus),
        notificationsEnabled: d.notificationsEnabled !== false,
        createdAtIso: clampStr(d.createdAtIso || '', 64),
      });
    });
  } catch (err) {
    logStructuredFirestoreError('pull_school_accounts', err, OperationType.LIST, path);
  }
  return results;
}

function mapUserDocToCloudRegisteredAccount(
  docId: string,
  d: Record<string, unknown>
): CloudRegisteredAccount | null {
  const email = clampStr(d.email, 180).toLowerCase();
  const uid = clampStr(d.uid || docId, 128);
  if (!email && !uid) return null;
  const isMain = email === MAIN_ADMIN_EMAIL;
  const rawName = clampStr(d.name, 120);
  const resolvedName =
    rawName ||
    (email ? email.split('@')[0] : '') ||
    (uid ? `Student ${uid.slice(0, 6)}` : 'Grade 9 Student');
  const totalPoints = Math.max(
    clampNonNegInt(d.totalPoints, 1000000),
    clampNonNegInt(d.total_points_v2, 1000000)
  );
  const activityPoints = Math.max(
    clampNonNegInt(d.activityPoints, 1000000),
    clampNonNegInt(d.activity_points_v2, 1000000)
  );
  const quizPoints = Math.max(
    d.quizPoints !== undefined ? clampNonNegInt(d.quizPoints, 1000000) : totalPoints,
    clampNonNegInt(d.quiz_points_v2, 1000000)
  );
  const quizzesCompleted = Math.max(
    clampNonNegInt(d.quizzesCompleted, 100000),
    clampNonNegInt(d.quiz_attempt_count_v2, 100000)
  );
  const correctAnswers = Math.max(
    clampNonNegInt(d.correctAnswers, 1000000),
    clampNonNegInt(d.correct_answers_v2, 1000000)
  );
  const questionsAnswered = Math.max(
    clampNonNegInt(d.questionsAnswered, 1000000),
    clampNonNegInt(d.questions_answered_v2, 1000000),
    correctAnswers
  );
  const computed = computeStudentFairMetrics({
    correctAnswers,
    questionsAnswered,
    quizzesCompleted,
    avgScorePercent: clampPercent(d.avg_score_percent_v2 ?? d.avgScorePercent),
    bestScorePercent: Math.max(
      clampPercent(d.best_score_percent_v2),
      clampPercent(d.bestScorePercent)
    ),
    activityPoints,
  });

  const resolvedTotal = Math.max(totalPoints, quizPoints + activityPoints);
  const resolvedFair =
    d.fair_score_v2 !== undefined || d.fairScore !== undefined
      ? Math.max(clampPercent(d.fair_score_v2), clampPercent(d.fairScore), computed.fairScore)
      : computed.fairScore;
  const resolvedActScore =
    d.activity_score_v2 !== undefined || d.activityScore !== undefined
      ? Math.max(
          clampNonNegInt(d.activity_score_v2, 10000000),
          clampNonNegInt(d.activityScore, 10000000),
          computed.activityScore
        )
      : computed.activityScore;
  const updatedAtMs = Math.max(
    Number(d.updated_at_ms || 0),
    parseTimestampMs(d.updatedAt),
    parseTimestampMs(d.lastActiveAt),
    Date.now()
  );
  const stateVersionV2 = Math.max(
    clampNonNegInt(d.state_version_v2, 100000000),
    resolvedTotal + computed.quizzesCompleted + computed.questionsAnswered,
    1
  );

  return {
    uid,
    numericId: uid ? stableNumericId(uid) : email ? stableNumericId(email) : undefined,
    name: resolvedName,
    email,
    role: isMain || d.role === 'teacher' || Boolean(d.isAdmin) ? 'teacher' : 'student',
    isAdmin: isMain || Boolean(d.isAdmin),
    grade: clampStr(d.grade || '', 40),
    bio: clampStr(d.bio || '', 500),
    birthday: clampStr(d.birthday || '', 20),
    avatarUrl: sanitizeAvatarForFirestore(d.avatarUrl),
    isRestricted: !isMain && Boolean(d.isRestricted),
    restrictionReason: clampStr(d.restrictionReason || '', 300),
    totalPoints: resolvedTotal,
    quizPoints,
    activityPoints,
    quizzesCompleted: computed.quizzesCompleted,
    correctAnswers: computed.correctAnswers,
    questionsAnswered: computed.questionsAnswered,
    avgScorePercent: computed.avgScorePercent,
    bestScorePercent: computed.bestScorePercent,
    fairScore: resolvedFair,
    activityScore: resolvedActScore,
    total_points_v2: resolvedTotal,
    quiz_points_v2: quizPoints,
    activity_points_v2: activityPoints,
    quiz_attempt_count_v2: computed.quizzesCompleted,
    questions_answered_v2: computed.questionsAnswered,
    correct_answers_v2: computed.correctAnswers,
    avg_score_percent_v2: computed.avgScorePercent,
    best_score_percent_v2: computed.bestScorePercent,
    fair_score_v2: resolvedFair,
    activity_score_v2: resolvedActScore,
    state_version_v2: stateVersionV2,
    updated_at_ms: updatedAtMs,
    lastLoginAt: clampStr(d.lastLoginAt || '', 64),
    lastActiveAt:
      clampStr(d.lastActiveAt || '', 64) || toIsoFromTimestampOrString(d.updatedAt),
    createdAtIso: toIsoFromTimestampOrString(d.createdAt) || new Date().toISOString(),
  };
}

export interface AdminBackfillSummary {
  totalMerged: number;
  usersCreated: number;
  usersUpdated: number;
  leaderboardSynced: number;
  peersSynced: number;
  discovery: CloudDiscoveryCounts;
  permissionDeniedScopes: string[];
  errors: string[];
}

interface CloudScanAccumulator {
  existingUsersByUid: Map<string, Record<string, unknown>>;
  emailToUserUid: Map<string, string>;
  existingSchoolByEmail: Map<string, Record<string, unknown>>;
  existingLbByUid: Map<string, Record<string, unknown>>;
  existingPeerByUid: Map<string, Record<string, unknown>>;
  adminDocsByUid: Map<string, Record<string, unknown>>;
  fcmTokenByUid: Map<string, { role: 'student' | 'teacher'; updatedAtMs: number }>;
  dmPeersByUid: Map<
    string,
    { name: string; role: 'student' | 'teacher'; numericId?: number; avatarUrl: string; lastActiveIso: string }
  >;
  announcementAuthorsByUid: Map<string, { name: string; createdAtIso: string }>;
  quizAttemptsByUid: Map<
    string,
    {
      quizzesCompleted: number;
      questionsAnswered: number;
      correctAnswers: number;
      quizPoints: number;
      scoreSum: number;
      bestScore: number;
      latestIso: string;
    }
  >;
  revokedTargetUids: Set<string>;
  revokedAccountKeys: Set<string>;
  discovery: CloudDiscoveryCounts;
  permissionDeniedScopes: string[];
  errors: string[];
}

async function scanAllCloudCollectionsForAdmin(forceServer: boolean): Promise<CloudScanAccumulator> {
  const acc: CloudScanAccumulator = {
    existingUsersByUid: new Map(),
    emailToUserUid: new Map(),
    existingSchoolByEmail: new Map(),
    existingLbByUid: new Map(),
    existingPeerByUid: new Map(),
    adminDocsByUid: new Map(),
    fcmTokenByUid: new Map(),
    dmPeersByUid: new Map(),
    announcementAuthorsByUid: new Map(),
    quizAttemptsByUid: new Map(),
    revokedTargetUids: new Set(),
    revokedAccountKeys: new Set(),
    discovery: emptyDiscoveryCounts(),
    permissionDeniedScopes: [],
    errors: [],
  };

  const readCollectionSafe = async (
    scope: string,
    loader: () => Promise<void>,
    timeoutMs = 8000
  ) => {
    try {
      await withRejectingCloudTimeout(loader(), timeoutMs, scope);
      clearCloudError(scope);
    } catch (err) {
      if (isPermissionDeniedError(err)) {
        acc.permissionDeniedScopes.push(scope);
      }
      const msg = err instanceof Error ? err.message : String(err);
      acc.errors.push(`${scope}: ${msg}`);
      logStructuredFirestoreError(scope, err, OperationType.LIST, scope);
    }
  };

  const fetchSnaps = async (qRef: ReturnType<typeof collection> | ReturnType<typeof query>) =>
    forceServer
      ? await getDocsFromServer(qRef).catch((err) =>
          isPermissionDeniedError(err) ? Promise.reject(err) : getDocs(qRef)
        )
      : await getDocs(qRef);

  await Promise.all([
    readCollectionSafe('users', async () => {
      const snaps = await fetchSnaps(collection(db, 'users'));
      snaps.forEach((s) => {
        const data = s.data() as Record<string, unknown>;
        acc.existingUsersByUid.set(s.id, data);
        const em = clampStr(data.email || '', 180).toLowerCase();
        if (em) acc.emailToUserUid.set(em, s.id);
      });
      acc.discovery.usersDocs = acc.existingUsersByUid.size;
    }),
    readCollectionSafe('school_accounts', async () => {
      const snaps = await fetchSnaps(collection(db, 'school_accounts'));
      let count = 0;
      snaps.forEach((s) => {
        const data = s.data() as Record<string, unknown>;
        const em = clampStr(data.email || '', 180).toLowerCase();
        if (em) {
          acc.existingSchoolByEmail.set(em, { ...data, accountKey: data.accountKey || s.id });
        }
        count += 1;
      });
      acc.discovery.schoolAccountsDocs = count;
    }),
    readCollectionSafe('leaderboard_entries', async () => {
      const snaps = await fetchSnaps(collection(db, 'leaderboard_entries'));
      snaps.forEach((s) => acc.existingLbByUid.set(s.id, s.data() as Record<string, unknown>));
      acc.discovery.leaderboardDocs = acc.existingLbByUid.size;
    }),
    readCollectionSafe('peer_presence', async () => {
      const snaps = await fetchSnaps(collection(db, 'peer_presence'));
      snaps.forEach((s) => acc.existingPeerByUid.set(s.id, s.data() as Record<string, unknown>));
      acc.discovery.peerPresenceDocs = acc.existingPeerByUid.size;
    }),
    readCollectionSafe('admins', async () => {
      const snaps = await fetchSnaps(collection(db, 'admins'));
      snaps.forEach((s) => acc.adminDocsByUid.set(s.id, s.data() as Record<string, unknown>));
      acc.discovery.adminDocs = acc.adminDocsByUid.size;
    }),
    readCollectionSafe('fcm_tokens', async () => {
      const snaps = await fetchSnaps(collection(db, 'fcm_tokens'));
      snaps.forEach((s) => {
        const d = s.data() as Record<string, unknown>;
        const uid = clampStr(d.uid, 128);
        if (!uid) return;
        const updatedAtMs = Number(d.updatedAtMs || 0) || parseTimestampMs(d.updatedAt);
        const prev = acc.fcmTokenByUid.get(uid);
        const role: 'student' | 'teacher' = d.role === 'teacher' ? 'teacher' : 'student';
        if (!prev || updatedAtMs >= prev.updatedAtMs) {
          acc.fcmTokenByUid.set(uid, {
            role: prev?.role === 'teacher' ? 'teacher' : role,
            updatedAtMs,
          });
        }
      });
      acc.discovery.fcmTokenUids = acc.fcmTokenByUid.size;
    }),
    readCollectionSafe('direct_messages', async () => {
      const snaps = await fetchSnaps(collection(db, 'direct_messages'));
      snaps.forEach((s) => {
        const d = s.data() as Record<string, unknown>;
        const createdAtIso =
          clampStr(d.createdAtIso || '', 64) || toIsoFromTimestampOrString(d.createdAt);
        const sUid = clampStr(d.senderUid, 128);
        if (sUid) {
          const prev = acc.dmPeersByUid.get(sUid);
          acc.dmPeersByUid.set(sUid, {
            name: clampStr(d.senderName, 120) || prev?.name || 'Grade 9 Student',
            role: d.senderRole === 'teacher' || prev?.role === 'teacher' ? 'teacher' : 'student',
            numericId: Number(d.senderNumericId) || prev?.numericId,
            avatarUrl: sanitizeAvatarForFirestore(d.senderAvatarUrl) || prev?.avatarUrl || '',
            lastActiveIso:
              [prev?.lastActiveIso, createdAtIso].filter(Boolean).sort().pop() || '',
          });
        }
        const rUid = clampStr(d.recipientUid, 128);
        if (rUid) {
          const prev = acc.dmPeersByUid.get(rUid);
          acc.dmPeersByUid.set(rUid, {
            name: clampStr(d.recipientName, 120) || prev?.name || 'Grade 9 Student',
            role: prev?.role || 'student',
            numericId: Number(d.recipientNumericId) || prev?.numericId,
            avatarUrl: prev?.avatarUrl || '',
            lastActiveIso:
              [prev?.lastActiveIso, createdAtIso].filter(Boolean).sort().pop() || '',
          });
        }
      });
      acc.discovery.directMessageUids = acc.dmPeersByUid.size;
    }),
    readCollectionSafe('announcements', async () => {
      const snaps = await fetchSnaps(collection(db, 'announcements'));
      snaps.forEach((s) => {
        const d = s.data() as Record<string, unknown>;
        const aUid = clampStr(d.authorUid, 128);
        if (!aUid) return;
        const createdAtIso =
          clampStr(d.createdAtIso || '', 64) || toIsoFromTimestampOrString(d.createdAt);
        const prev = acc.announcementAuthorsByUid.get(aUid);
        acc.announcementAuthorsByUid.set(aUid, {
          name: clampStr(d.authorName, 120) || prev?.name || 'Teacher',
          createdAtIso: [prev?.createdAtIso, createdAtIso].filter(Boolean).sort().pop() || '',
        });
      });
      acc.discovery.announcementUids = acc.announcementAuthorsByUid.size;
    }),
    readCollectionSafe('quiz_attempts_group', async () => {
      const snaps = await fetchSnaps(collectionGroup(db, 'quiz_attempts'));
      snaps.forEach((s) => {
        const d = s.data() as Record<string, unknown>;
        const parentUid = s.ref?.parent?.parent?.id || '';
        const uid = clampStr(d.userId || parentUid, 128);
        if (!uid) return;
        const prev = acc.quizAttemptsByUid.get(uid) || {
          quizzesCompleted: 0,
          questionsAnswered: 0,
          correctAnswers: 0,
          quizPoints: 0,
          scoreSum: 0,
          bestScore: 0,
          latestIso: '',
        };
        const score = clampPercent(d.scorePercent);
        const createdIso = toIsoFromTimestampOrString(d.createdAt);
        acc.quizAttemptsByUid.set(uid, {
          quizzesCompleted: prev.quizzesCompleted + 1,
          questionsAnswered: prev.questionsAnswered + clampNonNegInt(d.totalQuestions, 500),
          correctAnswers: prev.correctAnswers + clampNonNegInt(d.correctCount, 500),
          quizPoints: prev.quizPoints + clampNonNegInt(d.pointsAwarded, 1000),
          scoreSum: prev.scoreSum + score,
          bestScore: Math.max(prev.bestScore, score),
          latestIso: [prev.latestIso, createdIso].filter(Boolean).sort().pop() || '',
        });
      });
      acc.discovery.quizAttemptUids = acc.quizAttemptsByUid.size;
    }),
    readCollectionSafe('account_revocations', async () => {
      const snaps = await fetchSnaps(collection(db, 'account_revocations'));
      snaps.forEach((s) => {
        const d = s.data() as Record<string, unknown>;
        if (d.reason !== 'account_deleted') return;
        const targetUid = clampStr(d.targetUid, 128);
        const acctKey = clampStr(d.accountKey, 128);
        if (targetUid) acc.revokedTargetUids.add(targetUid);
        if (acctKey) acc.revokedAccountKeys.add(acctKey);
      });
    }),
  ]);

  // Discover all UIDs referenced anywhere outside /users and attempt individual getDoc('/users/{uid}') lookups
  const candidateUids = new Set<string>([
    ...acc.existingLbByUid.keys(),
    ...acc.existingPeerByUid.keys(),
    ...acc.adminDocsByUid.keys(),
    ...acc.fcmTokenByUid.keys(),
    ...acc.dmPeersByUid.keys(),
    ...acc.announcementAuthorsByUid.keys(),
    ...acc.quizAttemptsByUid.keys(),
  ]);

  const missingUserUids: string[] = [];
  for (const uid of candidateUids) {
    if (!uid || !VALID_ID_REGEX.test(uid)) continue;
    if (acc.existingUsersByUid.has(uid)) continue;
    if (acc.revokedTargetUids.has(uid)) {
      acc.discovery.revokedKeysSkipped += 1;
      continue;
    }
    missingUserUids.push(uid);
  }

  if (missingUserUids.length > 0) {
    const BATCH = 15;
    for (let i = 0; i < missingUserUids.length; i += BATCH) {
      const slice = missingUserUids.slice(i, i + BATCH);
      await Promise.all(
        slice.map(async (uid) => {
          try {
            const uRef = doc(db, 'users', uid);
            const snap = await withCloudTimeout(
              forceServer ? getDocFromServer(uRef).catch(() => getDoc(uRef)) : getDoc(uRef),
              5000,
              null
            );
            if (snap && snap.exists()) {
              const data = snap.data() as Record<string, unknown>;
              acc.existingUsersByUid.set(uid, data);
              const em = clampStr(data.email || '', 180).toLowerCase();
              if (em) acc.emailToUserUid.set(em, uid);
              acc.discovery.directUserDocLookups += 1;
              acc.discovery.usersDocs = acc.existingUsersByUid.size;
            } else {
              acc.discovery.orphanedUidsResolved += 1;
            }
          } catch {
            acc.discovery.orphanedUidsResolved += 1;
          }
        })
      );
    }
  }

  lastAdminDiscoveryCounts = { ...acc.discovery };
  return acc;
}

function buildMergedCloudAccountsPool(
  acc: CloudScanAccumulator,
  seedAccounts: CloudRegisteredAccount[] = []
): CloudRegisteredAccount[] {
  const mergedByKey = new Map<string, CloudRegisteredAccount>();
  const emailToMergeKey = new Map<string, string>();
  const uidToMergeKey = new Map<string, string>();

  const upsertIntoPool = (acct: CloudRegisteredAccount) => {
    const email = clampStr(acct.email || '', 180).toLowerCase();
    const uid = clampStr(acct.uid || '', 128);
    const accountKey = clampStr(acct.accountKey || '', 128);

    // Check revocation tombstones for synthetic/orphaned records when no /users doc exists
    if (uid && !acc.existingUsersByUid.has(uid) && acc.revokedTargetUids.has(uid)) {
      return;
    }

    let key =
      (email && emailToMergeKey.get(email)) ||
      (uid && uidToMergeKey.get(uid)) ||
      (accountKey && uidToMergeKey.get(accountKey));

    if (key) {
      const existingCandidate = mergedByKey.get(key);
      if (existingCandidate) {
        const emailConflict = Boolean(email && existingCandidate.email && existingCandidate.email !== email);
        const uidConflict = Boolean(uid && existingCandidate.uid && existingCandidate.uid !== uid);
        if (emailConflict || uidConflict) {
          key = undefined;
        }
      }
    }

    if (!key) {
      key = email ? `email:${email}` : uid ? `uid:${uid}` : accountKey ? `acct:${accountKey}` : '';
    }
    if (!key) return;

    const prev = mergedByKey.get(key);
    if (!prev) {
      mergedByKey.set(key, {
        ...acct,
        email,
        uid: uid || undefined,
        accountKey: accountKey || undefined,
      });
    } else {
      const mergedTotal = Math.max(
        clampNonNegInt(prev.totalPoints, 1000000),
        clampNonNegInt(prev.total_points_v2, 1000000),
        clampNonNegInt(acct.totalPoints, 1000000),
        clampNonNegInt(acct.total_points_v2, 1000000)
      );
      const mergedQuizPts = Math.max(
        clampNonNegInt(prev.quizPoints, 1000000),
        clampNonNegInt(prev.quiz_points_v2, 1000000),
        clampNonNegInt(acct.quizPoints, 1000000),
        clampNonNegInt(acct.quiz_points_v2, 1000000)
      );
      const mergedActPts = Math.max(
        clampNonNegInt(prev.activityPoints, 1000000),
        clampNonNegInt(prev.activity_points_v2, 1000000),
        clampNonNegInt(acct.activityPoints, 1000000),
        clampNonNegInt(acct.activity_points_v2, 1000000)
      );
      const mergedQuizzes = Math.max(prev.quizzesCompleted || 0, acct.quizzesCompleted || 0);
      const mergedCorrect = Math.max(prev.correctAnswers || 0, acct.correctAnswers || 0);
      const mergedAnswered = Math.max(
        prev.questionsAnswered || 0,
        acct.questionsAnswered || 0,
        mergedCorrect
      );
      const isMain = email === MAIN_ADMIN_EMAIL || prev.email === MAIN_ADMIN_EMAIL;
      const isGenericName = (n?: string) =>
        !n || n === 'Grade 9 Student' || n.startsWith('Student ');
      const prevTs = Math.max(Number(prev.updated_at_ms || 0), parseTimestampMs(prev.lastActiveAt));
      const acctTs = Math.max(Number(acct.updated_at_ms || 0), parseTimestampMs(acct.lastActiveAt));
      const acctIsFresher = acctTs >= prevTs;
      const safeName =
        !isGenericName(acct.name) && (isGenericName(prev.name) || acctIsFresher)
          ? acct.name
          : prev.name || acct.name || 'Grade 9 Student';
      const resolvedAvatar = acctIsFresher
        ? acct.avatarUrl !== undefined
          ? acct.avatarUrl
          : prev.avatarUrl || ''
        : prev.avatarUrl || acct.avatarUrl || '';

      mergedByKey.set(key, {
        ...prev,
        uid: prev.uid || uid || undefined,
        accountKey: prev.accountKey || accountKey || undefined,
        numericId: acct.numericId || prev.numericId,
        name: safeName,
        email: email || prev.email,
        role: isMain || prev.role === 'teacher' || acct.role === 'teacher' ? 'teacher' : 'student',
        isAdmin: isMain || Boolean(prev.isAdmin || acct.isAdmin),
        grade: acctIsFresher ? (acct.grade ?? prev.grade ?? 'Grade 9') : (prev.grade || acct.grade || 'Grade 9'),
        bio: acctIsFresher ? (acct.bio ?? prev.bio ?? '') : (prev.bio || acct.bio || ''),
        birthday: acctIsFresher ? (acct.birthday ?? prev.birthday ?? '') : (prev.birthday || acct.birthday || ''),
        avatarUrl: resolvedAvatar,
        isRestricted: !isMain && Boolean(prev.isRestricted || acct.isRestricted),
        restrictionReason: prev.restrictionReason || acct.restrictionReason || '',
        totalPoints: Math.max(mergedTotal, mergedQuizPts + mergedActPts),
        quizPoints: mergedQuizPts,
        activityPoints: mergedActPts,
        quizzesCompleted: mergedQuizzes,
        correctAnswers: mergedCorrect,
        questionsAnswered: mergedAnswered,
        avgScorePercent: Math.max(prev.avgScorePercent || 0, acct.avgScorePercent || 0),
        bestScorePercent: Math.max(prev.bestScorePercent || 0, acct.bestScorePercent || 0),
        fairScore: Math.max(prev.fairScore || 0, acct.fairScore || 0),
        activityScore: Math.max(prev.activityScore || 0, acct.activityScore || 0),
        state_version_v2: Math.max(prev.state_version_v2 || 1, acct.state_version_v2 || 1),
        updated_at_ms: Math.max(prev.updated_at_ms || 0, acct.updated_at_ms || 0),
        lastLoginAt: acct.lastLoginAt || prev.lastLoginAt || '',
        lastActiveAt: acct.lastActiveAt || prev.lastActiveAt || '',
        createdAtIso: prev.createdAtIso || acct.createdAtIso || new Date().toISOString(),
      });
    }

    if (email) emailToMergeKey.set(email, key);
    if (uid) uidToMergeKey.set(uid, key);
    if (accountKey) uidToMergeKey.set(accountKey, key);
  };

  for (const [docId, uData] of acc.existingUsersByUid.entries()) {
    const mapped = mapUserDocToCloudRegisteredAccount(docId, uData);
    if (mapped) upsertIntoPool(mapped);
  }
  for (const [, sData] of acc.existingSchoolByEmail.entries()) {
    const email = clampStr(sData.email, 180).toLowerCase();
    if (!email) continue;
    const isMain = email === MAIN_ADMIN_EMAIL;
    upsertIntoPool({
      accountKey: clampStr(sData.accountKey, 128),
      uid: acc.emailToUserUid.get(email),
      name: clampStr(sData.name || 'Grade 9 Student', 120) || 'Grade 9 Student',
      email,
      role: isMain || sData.role === 'teacher' || Boolean(sData.isAdmin) ? 'teacher' : 'student',
      isAdmin: isMain || Boolean(sData.isAdmin),
      grade: clampStr(sData.grade || 'Grade 9', 40),
      bio: clampStr(sData.bio || '', 500),
      birthday: clampStr(sData.birthday || '', 20),
      avatarUrl: sanitizeAvatarForFirestore(sData.avatarUrl),
      isRestricted: false,
      restrictionReason: '',
      totalPoints: 0,
      quizPoints: 0,
      activityPoints: 0,
      quizzesCompleted: 0,
      correctAnswers: 0,
      questionsAnswered: 0,
      avgScorePercent: 0,
      bestScorePercent: 0,
      fairScore: 0,
      activityScore: 0,
      state_version_v2: 1,
      updated_at_ms: parseTimestampMs(sData.updatedAt) || Date.now(),
      lastLoginAt: '',
      lastActiveAt: toIsoFromTimestampOrString(sData.updatedAt),
      createdAtIso: clampStr(sData.createdAtIso || '', 64) || new Date().toISOString(),
    });
  }
  for (const [adminUid, adminData] of acc.adminDocsByUid.entries()) {
    const email = clampStr(adminData.email, 180).toLowerCase();
    upsertIntoPool({
      uid: adminUid,
      name: email ? email.split('@')[0] : `Admin ${adminUid.slice(0, 6)}`,
      email,
      role: 'teacher',
      isAdmin: true,
      grade: '',
      bio: '',
      birthday: '',
      avatarUrl: '',
      isRestricted: false,
      restrictionReason: '',
      totalPoints: 0,
      quizPoints: 0,
      activityPoints: 0,
      quizzesCompleted: 0,
      correctAnswers: 0,
      questionsAnswered: 0,
      avgScorePercent: 0,
      bestScorePercent: 0,
      fairScore: 0,
      activityScore: 0,
      lastLoginAt: '',
      lastActiveAt: '',
      createdAtIso: toIsoFromTimestampOrString(adminData.createdAt) || new Date().toISOString(),
    });
  }
  for (const acct of seedAccounts) {
    upsertIntoPool(acct);
  }
  for (const [lbUid, lbData] of acc.existingLbByUid.entries()) {
    const row = mapDocToCloudLeaderboardRow(lbUid, lbData);
    upsertIntoPool({
      uid: row.uid,
      name: row.name,
      email: '',
      role: 'student',
      isAdmin: false,
      grade: row.grade,
      bio: '',
      birthday: '',
      avatarUrl: row.avatarUrl,
      isRestricted: false,
      restrictionReason: '',
      totalPoints: row.totalPoints,
      quizPoints: row.quizPoints,
      activityPoints: row.activityPoints,
      quizzesCompleted: row.quizzesCompleted,
      correctAnswers: row.correctAnswers,
      questionsAnswered: row.questionsAnswered,
      avgScorePercent: row.avgScorePercent,
      bestScorePercent: row.bestScorePercent,
      fairScore: row.fairScore,
      activityScore: row.activityScore,
      total_points_v2: row.total_points_v2,
      quiz_points_v2: row.quiz_points_v2,
      activity_points_v2: row.activity_points_v2,
      quiz_attempt_count_v2: row.quiz_attempt_count_v2,
      questions_answered_v2: row.questions_answered_v2,
      correct_answers_v2: row.correct_answers_v2,
      avg_score_percent_v2: row.avg_score_percent_v2,
      best_score_percent_v2: row.best_score_percent_v2,
      fair_score_v2: row.fair_score_v2,
      activity_score_v2: row.activity_score_v2,
      state_version_v2: row.state_version_v2,
      updated_at_ms: row.updated_at_ms,
      lastLoginAt: '',
      lastActiveAt: row.lastActiveAt,
      createdAtIso: row.lastActiveAt || new Date().toISOString(),
    });
  }
  for (const [peerUid, peerData] of acc.existingPeerByUid.entries()) {
    upsertIntoPool({
      uid: peerUid,
      numericId: Number(peerData.numericId) || undefined,
      name: clampStr(peerData.name || 'Grade 9 Student', 120) || 'Grade 9 Student',
      email: '',
      role: peerData.role === 'teacher' || Boolean(peerData.isAdmin) ? 'teacher' : 'student',
      isAdmin: Boolean(peerData.isAdmin),
      grade: clampStr(peerData.grade || 'Grade 9', 40),
      bio: clampStr(peerData.bio || '', 500),
      birthday: '',
      avatarUrl: sanitizeAvatarForFirestore(peerData.avatarUrl),
      isRestricted: Boolean(peerData.isRestricted),
      restrictionReason: '',
      totalPoints: 0,
      quizPoints: 0,
      activityPoints: 0,
      quizzesCompleted: 0,
      correctAnswers: 0,
      questionsAnswered: 0,
      avgScorePercent: 0,
      bestScorePercent: 0,
      fairScore: 0,
      activityScore: 0,
      lastLoginAt: '',
      lastActiveAt:
        clampStr(peerData.lastActiveAtIso || '', 64) || toIsoFromTimestampOrString(peerData.updatedAt),
      createdAtIso: toIsoFromTimestampOrString(peerData.updatedAt) || new Date().toISOString(),
    });
  }
  for (const [dmUid, dmInfo] of acc.dmPeersByUid.entries()) {
    upsertIntoPool({
      uid: dmUid,
      numericId: dmInfo.numericId,
      name: dmInfo.name || `Student ${dmUid.slice(0, 6)}`,
      email: '',
      role: dmInfo.role,
      isAdmin: false,
      grade: 'Grade 9',
      bio: '',
      birthday: '',
      avatarUrl: dmInfo.avatarUrl,
      isRestricted: false,
      restrictionReason: '',
      totalPoints: 0,
      quizPoints: 0,
      activityPoints: 0,
      quizzesCompleted: 0,
      correctAnswers: 0,
      questionsAnswered: 0,
      avgScorePercent: 0,
      bestScorePercent: 0,
      fairScore: 0,
      activityScore: 0,
      lastLoginAt: '',
      lastActiveAt: dmInfo.lastActiveIso,
      createdAtIso: dmInfo.lastActiveIso || new Date().toISOString(),
    });
  }
  for (const [qaUid, qaAgg] of acc.quizAttemptsByUid.entries()) {
    const avgScore =
      qaAgg.quizzesCompleted > 0 ? Math.round((qaAgg.scoreSum / qaAgg.quizzesCompleted) * 10) / 10 : 0;
    const computed = computeStudentFairMetrics({
      correctAnswers: qaAgg.correctAnswers,
      questionsAnswered: qaAgg.questionsAnswered,
      quizzesCompleted: qaAgg.quizzesCompleted,
      avgScorePercent: avgScore,
      bestScorePercent: qaAgg.bestScore,
      activityPoints: 0,
    });
    upsertIntoPool({
      uid: qaUid,
      name: `Student ${qaUid.slice(0, 6)}`,
      email: '',
      role: 'student',
      isAdmin: false,
      grade: 'Grade 9',
      bio: '',
      birthday: '',
      avatarUrl: '',
      isRestricted: false,
      restrictionReason: '',
      totalPoints: qaAgg.quizPoints,
      quizPoints: qaAgg.quizPoints,
      activityPoints: 0,
      quizzesCompleted: computed.quizzesCompleted,
      correctAnswers: computed.correctAnswers,
      questionsAnswered: computed.questionsAnswered,
      avgScorePercent: computed.avgScorePercent,
      bestScorePercent: computed.bestScorePercent,
      fairScore: computed.fairScore,
      activityScore: computed.activityScore,
      lastLoginAt: '',
      lastActiveAt: qaAgg.latestIso,
      createdAtIso: qaAgg.latestIso || new Date().toISOString(),
    });
  }
  for (const [fcmUid, fcmMeta] of acc.fcmTokenByUid.entries()) {
    upsertIntoPool({
      uid: fcmUid,
      name: `Student ${fcmUid.slice(0, 6)}`,
      email: '',
      role: fcmMeta.role,
      isAdmin: false,
      grade: 'Grade 9',
      bio: '',
      birthday: '',
      avatarUrl: '',
      isRestricted: false,
      restrictionReason: '',
      totalPoints: 0,
      quizPoints: 0,
      activityPoints: 0,
      quizzesCompleted: 0,
      correctAnswers: 0,
      questionsAnswered: 0,
      avgScorePercent: 0,
      bestScorePercent: 0,
      fairScore: 0,
      activityScore: 0,
      updated_at_ms: fcmMeta.updatedAtMs,
      lastLoginAt: '',
      lastActiveAt: fcmMeta.updatedAtMs > 0 ? new Date(fcmMeta.updatedAtMs).toISOString() : '',
      createdAtIso:
        fcmMeta.updatedAtMs > 0 ? new Date(fcmMeta.updatedAtMs).toISOString() : new Date().toISOString(),
    });
  }
  for (const [annUid, annMeta] of acc.announcementAuthorsByUid.entries()) {
    upsertIntoPool({
      uid: annUid,
      name: annMeta.name || `Teacher ${annUid.slice(0, 6)}`,
      email: '',
      role: 'teacher',
      isAdmin: false,
      grade: '',
      bio: '',
      birthday: '',
      avatarUrl: '',
      isRestricted: false,
      restrictionReason: '',
      totalPoints: 0,
      quizPoints: 0,
      activityPoints: 0,
      quizzesCompleted: 0,
      correctAnswers: 0,
      questionsAnswered: 0,
      avgScorePercent: 0,
      bestScorePercent: 0,
      fairScore: 0,
      activityScore: 0,
      lastLoginAt: '',
      lastActiveAt: annMeta.createdAtIso,
      createdAtIso: annMeta.createdAtIso || new Date().toISOString(),
    });
  }

  return Array.from(mergedByKey.values());
}

let lastLeaderboardBackfillAt = 0;

export async function reconcileAndBackfillAllAccountsAsAdmin(
  accounts: CloudRegisteredAccount[] = [],
  force = false
): Promise<AdminBackfillSummary> {
  const emptySummary: AdminBackfillSummary = {
    totalMerged: 0,
    usersCreated: 0,
    usersUpdated: 0,
    leaderboardSynced: 0,
    peersSynced: 0,
    discovery: emptyDiscoveryCounts(),
    permissionDeniedScopes: [],
    errors: [],
  };
  if (!(await isCurrentUserCloudAdmin())) return emptySummary;
  const now = Date.now();
  if (!force && now - lastLeaderboardBackfillAt < 20_000) {
    return emptySummary;
  }
  lastLeaderboardBackfillAt = now;

  const acc = await scanAllCloudCollectionsForAdmin(force);
  const pooledAccounts = buildMergedCloudAccountsPool(acc, accounts);
  const { existingUsersByUid, emailToUserUid, existingLbByUid, existingPeerByUid } = acc;

  let usersCreated = 0;
  let usersUpdated = 0;
  let leaderboardSynced = 0;
  let peersSynced = 0;

  for (const acct of pooledAccounts) {
    const email = clampStr(acct.email || '', 180).toLowerCase();
    const isMain = email === MAIN_ADMIN_EMAIL;
    let docId = clampStr(
      (email && emailToUserUid.get(email)) || acct.uid || acct.accountKey || '',
      128
    );
    if ((!docId || !VALID_ID_REGEX.test(docId)) && email) {
      docId = await sha256AccountKey(email);
    }
    if (!docId || !VALID_ID_REGEX.test(docId)) continue;

    const safeName = clampStr(acct.name || 'Grade 9 Student', 120) || 'Grade 9 Student';
    const validName = safeName.length >= 2 ? safeName : 'Grade 9 Student';
    const safeRole: 'student' | 'teacher' =
      isMain || acct.role === 'teacher' ? 'teacher' : 'student';
    const safeAdmin = isMain || Boolean(acct.isAdmin);
    const safeRestricted = !isMain && Boolean(acct.isRestricted);
    const safeGrade = clampStr(acct.grade || '', 40);
    const safeAvatar = sanitizeAvatarForFirestore(acct.avatarUrl);
    const safeBio = clampStr(acct.bio || '', 500);
    const safeBirthday = clampStr(acct.birthday || '', 20);
    const resolvedLastActive = clampStr(
      acct.lastActiveAt || acct.lastLoginAt || acct.createdAtIso || new Date().toISOString(),
      64
    );

    const existingUser = existingUsersByUid.get(docId);
    const existingLb = existingLbByUid.get(docId);

    const existingPoints = Math.max(
      clampNonNegInt(existingUser?.totalPoints, 1000000),
      clampNonNegInt(existingUser?.total_points_v2, 1000000),
      clampNonNegInt(existingLb?.totalPoints, 1000000),
      clampNonNegInt(existingLb?.total_points_v2, 1000000)
    );
    const nextPoints = Math.max(existingPoints, clampNonNegInt(acct.totalPoints, 1000000));
    const nextQuizPts = Math.max(
      clampNonNegInt(existingUser?.quizPoints, 1000000),
      clampNonNegInt(existingLb?.quizPoints, 1000000),
      clampNonNegInt(acct.quizPoints, 1000000)
    );
    const nextActPts = Math.max(
      clampNonNegInt(existingUser?.activityPoints, 1000000),
      clampNonNegInt(existingLb?.activityPoints, 1000000),
      clampNonNegInt(acct.activityPoints, 1000000)
    );
    const existingQuizzes = Math.max(
      clampNonNegInt(existingUser?.quizzesCompleted, 100000),
      clampNonNegInt(existingLb?.quizzesCompleted, 100000)
    );
    const nextQuizzes = Math.max(existingQuizzes, clampNonNegInt(acct.quizzesCompleted, 100000));
    const existingCorrect = Math.max(
      clampNonNegInt(existingUser?.correctAnswers, 1000000),
      clampNonNegInt(existingLb?.correctAnswers, 1000000)
    );
    const nextCorrect = Math.max(existingCorrect, clampNonNegInt(acct.correctAnswers, 1000000));
    const existingAnswered = Math.max(
      clampNonNegInt(existingUser?.questionsAnswered, 1000000),
      clampNonNegInt(existingLb?.questionsAnswered, 1000000)
    );
    const nextAnswered = Math.max(
      existingAnswered,
      clampNonNegInt(acct.questionsAnswered, 1000000),
      nextCorrect
    );
    const nextAvg =
      nextQuizzes > existingQuizzes || nextAnswered > existingAnswered
        ? clampPercent(acct.avgScorePercent)
        : Math.max(
            clampPercent(existingUser?.avgScorePercent),
            clampPercent(existingLb?.avgScorePercent),
            clampPercent(acct.avgScorePercent)
          );
    const nextBest = Math.max(
      clampPercent(existingUser?.bestScorePercent),
      clampPercent(existingLb?.bestScorePercent),
      clampPercent(acct.bestScorePercent),
      nextAvg
    );
    const computed = computeStudentFairMetrics({
      correctAnswers: nextCorrect,
      questionsAnswered: nextAnswered,
      quizzesCompleted: nextQuizzes,
      avgScorePercent: nextAvg,
      bestScorePercent: nextBest,
      activityPoints: nextActPts,
    });
    const nextFair = Math.max(
      clampPercent(existingUser?.fairScore),
      clampPercent(existingLb?.fairScore),
      clampPercent(acct.fairScore),
      computed.fairScore
    );
    const nextActScore = Math.max(
      clampNonNegInt(existingUser?.activityScore, 10000000),
      clampNonNegInt(existingLb?.activityScore, 10000000),
      clampNonNegInt(acct.activityScore, 10000000),
      computed.activityScore
    );
    const totalResolved = Math.max(nextPoints, nextQuizPts + nextActPts);
    const stateVersionV2 = Math.max(
      clampNonNegInt(existingUser?.state_version_v2, 100000000),
      clampNonNegInt(existingLb?.state_version_v2, 100000000),
      clampNonNegInt(acct.state_version_v2, 100000000),
      totalResolved + nextQuizzes + nextAnswered,
      1
    );
    const updatedAtMs = Math.max(
      Number(existingUser?.updated_at_ms || 0),
      Number(existingLb?.updated_at_ms || 0),
      Number(acct.updated_at_ms || 0),
      parseTimestampMs(resolvedLastActive),
      Date.now()
    );

    // 1. Backfill / reconcile /users/{docId} when email >= 3 chars is available
    if (email.length >= 3 && email.length <= 180) {
      const userMissing = !existingUser;
      const existingUserPts = Math.max(
        clampNonNegInt(existingUser?.totalPoints, 1000000),
        clampNonNegInt(existingUser?.total_points_v2, 1000000)
      );
      const userNeedsSync =
        userMissing ||
        totalResolved > existingUserPts ||
        nextQuizzes > clampNonNegInt(existingUser?.quizzesCompleted, 100000) ||
        nextAnswered > clampNonNegInt(existingUser?.questionsAnswered, 1000000) ||
        existingUser?.state_version_v2 === undefined;

      if (userNeedsSync) {
        try {
          const userRef = doc(db, 'users', docId);
          const sharedFields = {
            name: validName,
            grade: safeGrade || clampStr(existingUser?.grade || '', 40),
            bio: safeBio || clampStr(existingUser?.bio || '', 500),
            birthday: safeBirthday || clampStr(existingUser?.birthday || '', 20),
            avatarUrl: safeAvatar || sanitizeAvatarForFirestore(existingUser?.avatarUrl),
            notificationsEnabled: existingUser?.notificationsEnabled !== false,
            notifPromptStatus: sanitizeNotifStatus(existingUser?.notifPromptStatus),
            totalPoints: totalResolved,
            quizPoints: nextQuizPts,
            activityPoints: nextActPts,
            quizzesCompleted: nextQuizzes,
            correctAnswers: nextCorrect,
            questionsAnswered: nextAnswered,
            avgScorePercent: computed.avgScorePercent,
            bestScorePercent: computed.bestScorePercent,
            fairScore: nextFair,
            activityScore: nextActScore,
            total_points_v2: totalResolved,
            quiz_points_v2: nextQuizPts,
            activity_points_v2: nextActPts,
            quiz_attempt_count_v2: nextQuizzes,
            questions_answered_v2: nextAnswered,
            correct_answers_v2: nextCorrect,
            avg_score_percent_v2: computed.avgScorePercent,
            best_score_percent_v2: computed.bestScorePercent,
            fair_score_v2: nextFair,
            activity_score_v2: nextActScore,
            state_version_v2: stateVersionV2,
            updated_at_ms: updatedAtMs,
            lastLoginAt: clampStr(acct.lastLoginAt || existingUser?.lastLoginAt || '', 64),
            lastActiveAt: resolvedLastActive,
            updatedAt: serverTimestamp(),
          };
          if (userMissing) {
            await setDoc(userRef, {
              uid: docId,
              email,
              role: safeRole,
              isAdmin: safeAdmin,
              isRestricted: safeRestricted,
              restrictionReason: clampStr(acct.restrictionReason || '', 300),
              createdAt: serverTimestamp(),
              ...sharedFields,
            });
            usersCreated += 1;
          } else {
            await setDoc(
              userRef,
              {
                uid: existingUser.uid || docId,
                email: existingUser.email || email,
                role: existingUser.role === 'teacher' || existingUser.role === 'student' ? existingUser.role : safeRole,
                isAdmin: typeof existingUser.isAdmin === 'boolean' ? existingUser.isAdmin : safeAdmin,
                createdAt: existingUser.createdAt || serverTimestamp(),
                ...sharedFields,
              },
              { merge: true }
            );
            usersUpdated += 1;
          }
          clearCloudError('admin_users_backfill');
        } catch (err) {
          recordCloudError('admin_users_backfill', err);
          if (isPermissionDeniedError(err)) {
            acc.permissionDeniedScopes.push('admin_users_backfill');
          }
          acc.errors.push(`admin_users_backfill(${docId}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // 2. Backfill / reconcile /leaderboard_entries/{docId} for students
    if (safeRole === 'student' && !safeAdmin) {
      const lbPoints = clampNonNegInt(existingLb?.totalPoints, 1000000);
      const lbQuizzes = clampNonNegInt(existingLb?.quizzesCompleted, 100000);
      const lbAnswered = clampNonNegInt(existingLb?.questionsAnswered, 1000000);
      const lbCorrect = clampNonNegInt(existingLb?.correctAnswers, 1000000);
      const lbFair = clampPercent(existingLb?.fairScore);

      const needsCreate = !existingLb;
      const profileChanged =
        Boolean(existingLb) &&
        (String(existingLb?.name || '') !== validName ||
          String(existingLb?.grade || '') !== safeGrade ||
          (!existingLb?.avatarUrl && Boolean(safeAvatar)));
      const needsSync =
        needsCreate ||
        profileChanged ||
        totalResolved > lbPoints ||
        nextQuizzes > lbQuizzes ||
        nextAnswered > lbAnswered ||
        nextCorrect > lbCorrect ||
        nextFair > lbFair ||
        existingLb?.state_version_v2 === undefined ||
        (existingLb?.questionsAnswered === undefined && nextAnswered > 0);

      if (needsSync) {
        const metrics = {
          name: validName,
          grade: safeGrade || clampStr(existingLb?.grade || '', 40),
          avatarUrl: safeAvatar || sanitizeAvatarForFirestore(existingLb?.avatarUrl),
          totalPoints: totalResolved,
          quizPoints: nextQuizPts,
          activityPoints: nextActPts,
          quizzesCompleted: nextQuizzes,
          correctAnswers: nextCorrect,
          questionsAnswered: nextAnswered,
          avgScorePercent: computed.avgScorePercent,
          bestScorePercent: computed.bestScorePercent,
          fairScore: nextFair,
          activityScore: nextActScore,
          total_points_v2: totalResolved,
          quiz_points_v2: nextQuizPts,
          activity_points_v2: nextActPts,
          quiz_attempt_count_v2: nextQuizzes,
          questions_answered_v2: nextAnswered,
          correct_answers_v2: nextCorrect,
          avg_score_percent_v2: computed.avgScorePercent,
          best_score_percent_v2: computed.bestScorePercent,
          fair_score_v2: nextFair,
          activity_score_v2: nextActScore,
          state_version_v2: stateVersionV2,
          updated_at_ms: updatedAtMs,
          lastActiveAt: resolvedLastActive,
          updatedAt: serverTimestamp(),
        };

        try {
          const lbRef = doc(db, 'leaderboard_entries', docId);
          if (needsCreate) {
            await setDoc(lbRef, {
              uid: docId,
              role: 'student',
              ...metrics,
            });
          } else {
            await setDoc(
              lbRef,
              {
                uid: existingLb?.uid || docId,
                role: 'student',
                ...metrics,
              },
              { merge: true }
            );
          }
          clearCloudError('admin_leaderboard_backfill');
          leaderboardSynced += 1;
        } catch (err) {
          recordCloudError('admin_leaderboard_backfill', err);
          if (isPermissionDeniedError(err)) {
            acc.permissionDeniedScopes.push('admin_leaderboard_backfill');
          }
          acc.errors.push(`admin_leaderboard_backfill(${docId}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // 3. Ensure EVERY account has a /peer_presence/{docId} doc
    const existingPeer = existingPeerByUid.get(docId);
    const targetNumericId =
      acct.numericId && Number.isInteger(acct.numericId) && acct.numericId > 0
        ? acct.numericId
        : Number(existingPeer?.numericId) || stableNumericId(docId);
    const peerMissing = !existingPeer;
    const peerProfileDrifted =
      Boolean(existingPeer) &&
      (String(existingPeer?.name || '') !== validName ||
        String(existingPeer?.role || '') !== safeRole ||
        Boolean(existingPeer?.isAdmin) !== safeAdmin ||
        Boolean(existingPeer?.isRestricted) !== safeRestricted ||
        (acct.numericId && Number(existingPeer?.numericId) !== acct.numericId) ||
        (!existingPeer?.avatarUrl && Boolean(safeAvatar)));

    if (peerMissing || peerProfileDrifted) {
      try {
        const peerRef = doc(db, 'peer_presence', docId);
        if (peerMissing) {
          await setDoc(peerRef, {
            uid: docId,
            numericId: targetNumericId,
            name: validName,
            role: safeRole,
            isAdmin: safeAdmin,
            grade: safeGrade,
            avatarUrl: safeAvatar,
            bio: safeBio,
            online: false,
            currentSection: '',
            isRestricted: safeRestricted,
            lastActiveAtIso: resolvedLastActive,
            updatedAt: serverTimestamp(),
          });
        } else {
          await setDoc(
            peerRef,
            {
              numericId: targetNumericId,
              name: validName,
              role: safeRole,
              isAdmin: safeAdmin,
              grade: safeGrade || clampStr(existingPeer?.grade || '', 40),
              avatarUrl: safeAvatar || sanitizeAvatarForFirestore(existingPeer?.avatarUrl),
              bio: safeBio || clampStr(existingPeer?.bio || '', 500),
              isRestricted: safeRestricted,
              updatedAt: serverTimestamp(),
            },
            { merge: true }
          );
        }
        clearCloudError('admin_peer_backfill');
        peersSynced += 1;
      } catch (err) {
        recordCloudError('admin_peer_backfill', err);
        if (isPermissionDeniedError(err)) {
          acc.permissionDeniedScopes.push('admin_peer_backfill');
        }
        acc.errors.push(`admin_peer_backfill(${docId}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return {
    totalMerged: pooledAccounts.length,
    usersCreated,
    usersUpdated,
    leaderboardSynced,
    peersSynced,
    discovery: acc.discovery,
    permissionDeniedScopes: Array.from(new Set(acc.permissionDeniedScopes)),
    errors: acc.errors,
  };
}

export async function backfillMissingLeaderboardEntriesAsAdmin(
  accounts: CloudRegisteredAccount[],
  force = false
): Promise<number> {
  const summary = await reconcileAndBackfillAllAccountsAsAdmin(accounts, force);
  return summary.usersCreated + summary.usersUpdated + summary.leaderboardSynced;
}

export async function fetchCloudRegisteredUsersAsAdminFromServer(): Promise<
  CloudFetchResult<CloudRegisteredAccount[]> & {
    discovery?: CloudDiscoveryCounts;
  }
> {
  if (!(await isCurrentUserCloudAdmin())) {
    return { ok: false, data: [], fromServer: false, permissionDenied: false };
  }

  const acc = await scanAllCloudCollectionsForAdmin(true);
  const accountsList = buildMergedCloudAccountsPool(acc, []);
  const permissionDenied =
    acc.permissionDeniedScopes.includes('users') && accountsList.length === 0;
  const fromServer = !acc.errors.some((e) => e.startsWith('users:'));

  void backfillMissingLeaderboardEntriesAsAdmin(accountsList).catch((err) =>
    recordCloudError('admin_leaderboard_backfill', err)
  );
  return {
    ok: !permissionDenied && (fromServer || accountsList.length > 0),
    data: accountsList,
    fromServer,
    permissionDenied,
    error: acc.errors[0],
    discovery: acc.discovery,
  };
}

export async function fetchCloudRegisteredUsersAsAdmin(): Promise<CloudRegisteredAccount[]> {
  const res = await fetchCloudRegisteredUsersAsAdminFromServer();
  return res.data;
}

export function subscribeCloudRegisteredUsersAsAdmin(
  onChange: (accounts: CloudRegisteredAccount[]) => void,
  onError?: (err: unknown) => void
): () => void {
  let disposed = false;
  let unsubUsers: (() => void) | null = null;
  let unsubAccounts: (() => void) | null = null;
  let usersDocs: CloudRegisteredAccount[] = [];
  let accountDocs: CloudRegisteredAccount[] = [];

  const emitMerged = () => {
    if (disposed) return;
    const byKey = new Map<string, CloudRegisteredAccount>();
    const emailToKey = new Map<string, string>();
    const uidToKey = new Map<string, string>();

    const upsert = (acct: CloudRegisteredAccount, sourceRank = 0) => {
      const em = clampStr(acct.email || '', 180).toLowerCase();
      const uid = clampStr(acct.uid || '', 128);
      const key =
        (em && emailToKey.get(em)) ||
        (uid && uidToKey.get(uid)) ||
        (em ? `email:${em}` : uid ? `uid:${uid}` : acct.accountKey ? `acct:${acct.accountKey}` : '');
      if (!key) return;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { ...acct });
      } else {
        const existingTs = Math.max(
          Number(existing.updated_at_ms || 0),
          parseTimestampMs(existing.lastActiveAt)
        );
        const acctTs = Math.max(
          Number(acct.updated_at_ms || 0),
          parseTimestampMs(acct.lastActiveAt)
        );
        const acctFresher = sourceRank === 0 && acctTs > existingTs;
        byKey.set(key, {
          ...existing,
          uid: existing.uid || acct.uid,
          accountKey: acct.accountKey || existing.accountKey,
          email: existing.email || em,
          name: acctFresher && acct.name ? acct.name : existing.name || acct.name,
          grade: acctFresher ? acct.grade || existing.grade : existing.grade || acct.grade,
          bio: acctFresher ? acct.bio ?? existing.bio : existing.bio || acct.bio,
          birthday: acctFresher
            ? acct.birthday ?? existing.birthday
            : existing.birthday || acct.birthday,
          avatarUrl: acctFresher
            ? acct.avatarUrl !== undefined
              ? acct.avatarUrl
              : existing.avatarUrl
            : existing.avatarUrl !== undefined
            ? existing.avatarUrl
            : acct.avatarUrl,
        });
      }
      if (em) emailToKey.set(em, key);
      if (uid) uidToKey.set(uid, key);
    };

    for (const u of usersDocs) upsert(u, 1);
    for (const a of accountDocs) upsert(a, 0);

    const merged = Array.from(byKey.values());
    void backfillMissingLeaderboardEntriesAsAdmin(merged).catch((err) =>
      recordCloudError('admin_leaderboard_backfill', err)
    );
    onChange(merged);
  };

  const stopSnap = () => {
    if (unsubUsers) {
      try {
        unsubUsers();
      } catch {
        // ignore unsubscribe error
      }
      unsubUsers = null;
    }
    if (unsubAccounts) {
      try {
        unsubAccounts();
      } catch {
        // ignore unsubscribe error
      }
      unsubAccounts = null;
    }
  };

  const attachForCurrentAdmin = async () => {
    stopSnap();
    if (disposed) return;
    if (!(await isCurrentUserCloudAdmin()) || disposed) return;

    try {
      unsubUsers = onSnapshot(
        query(collection(db, 'users'), limit(500)),
        (snaps) => {
          clearCloudError('admin_users_live');
          const list: CloudRegisteredAccount[] = [];
          snaps.forEach((docSnap) => {
            const mapped = mapUserDocToCloudRegisteredAccount(
              docSnap.id,
              docSnap.data() as Record<string, unknown>
            );
            if (mapped) list.push(mapped);
          });
          usersDocs = list;
          emitMerged();
        },
        (err) => {
          recordCloudError('admin_users_live', err);
          onError?.(err);
        }
      );
    } catch (err) {
      recordCloudError('admin_users_live', err);
      onError?.(err);
    }

    try {
      unsubAccounts = onSnapshot(
        query(collection(db, 'school_accounts'), limit(500)),
        (snaps) => {
          clearCloudError('admin_school_accounts_live');
          const list: CloudRegisteredAccount[] = [];
          snaps.forEach((docSnap) => {
            const d = docSnap.data();
            const email = clampStr(d.email, 180).toLowerCase();
            if (!email) return;
            const isMain = email === MAIN_ADMIN_EMAIL;
            list.push({
              accountKey: clampStr(d.accountKey || docSnap.id, 128),
              name: clampStr(d.name || 'Grade 9 Student', 120) || 'Grade 9 Student',
              email,
              role: isMain || d.role === 'teacher' || Boolean(d.isAdmin) ? 'teacher' : 'student',
              isAdmin: isMain || Boolean(d.isAdmin),
              grade: clampStr(d.grade || '', 40),
              bio: clampStr(d.bio || '', 500),
              birthday: clampStr(d.birthday || '', 20),
              avatarUrl: sanitizeAvatarForFirestore(d.avatarUrl),
              isRestricted: false,
              restrictionReason: '',
              totalPoints: 0,
              quizPoints: 0,
              activityPoints: 0,
              quizzesCompleted: 0,
              correctAnswers: 0,
              questionsAnswered: 0,
              avgScorePercent: 0,
              bestScorePercent: 0,
              fairScore: 0,
              activityScore: 0,
              lastLoginAt: '',
              lastActiveAt: toIsoFromTimestampOrString(d.updatedAt),
              createdAtIso: clampStr(d.createdAtIso || '', 64) || new Date().toISOString(),
            });
          });
          accountDocs = list;
          emitMerged();
        },
        (err) => {
          recordCloudError('admin_school_accounts_live', err);
          onError?.(err);
        }
      );
    } catch (err) {
      recordCloudError('admin_school_accounts_live', err);
      onError?.(err);
    }
  };

  void attachForCurrentAdmin();
  const unsubAuth = onAuthStateChanged(auth, () => {
    void attachForCurrentAdmin();
  });

  return () => {
    disposed = true;
    stopSnap();
    unsubAuth();
  };
}

export async function updateCloudUserAsAdmin(params: {
  email: string;
  uid?: string;
  name?: string;
  grade?: string;
  bio?: string;
  birthday?: string;
  role?: 'student' | 'teacher';
  isAdmin?: boolean;
  isRestricted?: boolean;
  restrictionReason?: string;
}): Promise<void> {
  if (!(await isCurrentUserCloudAdmin())) return;
  const email = clampStr(params.email, 180).toLowerCase();
  const isMain = email === MAIN_ADMIN_EMAIL;

  let targetUid = clampStr(params.uid || '', 128);
  if (!targetUid && email) {
    try {
      const exactSnaps = await getDocs(
        query(collection(db, 'users'), where('email', '==', email), limit(5))
      );
      exactSnaps.forEach((docSnap) => {
        const d = docSnap.data();
        targetUid = String(d.uid || docSnap.id);
      });
      if (!targetUid) {
        const snaps = await getDocs(query(collection(db, 'users'), limit(500)));
        snaps.forEach((docSnap) => {
          const d = docSnap.data();
          if (String(d.email || '').trim().toLowerCase() === email) {
            targetUid = String(d.uid || docSnap.id);
          }
        });
      }
      clearCloudError('admin_user_lookup');
    } catch (err) {
      recordCloudError('admin_user_lookup', err);
    }
  }

  if (targetUid && VALID_ID_REGEX.test(targetUid)) {
    try {
      const userRef = doc(db, 'users', targetUid);
      const snap = await getDoc(userRef);
      if (snap.exists()) {
        const d = snap.data();
        const nextRole: 'student' | 'teacher' = isMain
          ? 'teacher'
          : params.role || (d.role === 'teacher' ? 'teacher' : 'student');
        const nextAdmin = isMain
          ? true
          : params.isAdmin !== undefined
          ? Boolean(params.isAdmin)
          : nextRole === 'teacher';
        const nextName =
          clampStr(params.name !== undefined ? params.name : d.name, 120) || 'Grade 9 Student';
        const validName = nextName.length >= 2 ? nextName : 'Grade 9 Student';
        await setDoc(
          userRef,
          {
            name: validName,
            grade: clampStr(params.grade !== undefined ? params.grade : d.grade, 40),
            bio: clampStr(params.bio !== undefined ? params.bio : d.bio, 500),
            birthday: clampStr(params.birthday !== undefined ? params.birthday : d.birthday, 20),
            role: nextRole,
            isAdmin: nextAdmin,
            isRestricted: isMain
              ? false
              : params.isRestricted !== undefined
              ? Boolean(params.isRestricted)
              : Boolean(d.isRestricted),
            restrictionReason: isMain
              ? ''
              : clampStr(
                  params.restrictionReason !== undefined
                    ? params.restrictionReason
                    : d.restrictionReason,
                  300
                ),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );

        await syncAdminRegistryEntry(targetUid, email, nextRole === 'teacher' && nextAdmin);

        const presenceRef = doc(db, 'peer_presence', targetUid);
        const presSnap = await getDoc(presenceRef).catch(() => null);
        if (presSnap && presSnap.exists()) {
          await setDoc(
            presenceRef,
            {
              name: validName,
              grade: clampStr(params.grade !== undefined ? params.grade : d.grade, 40),
              bio: clampStr(params.bio !== undefined ? params.bio : d.bio, 500),
              role: nextRole,
              isAdmin: nextAdmin,
              isRestricted: isMain
                ? false
                : params.isRestricted !== undefined
                ? Boolean(params.isRestricted)
                : Boolean(d.isRestricted),
              updatedAt: serverTimestamp(),
            },
            { merge: true }
          ).catch(() => {});
        }

        if (nextRole === 'student' && !nextAdmin) {
          const lbRef = doc(db, 'leaderboard_entries', targetUid);
          const lbSnap = await getDoc(lbRef).catch(() => null);
          if (lbSnap && lbSnap.exists()) {
            await setDoc(
              lbRef,
              {
                name: validName,
                grade: clampStr(params.grade !== undefined ? params.grade : d.grade, 40),
                updated_at_ms: Date.now(),
                updatedAt: serverTimestamp(),
              },
              { merge: true }
            ).catch(() => {});
          }
        }
      }
      clearCloudError('admin_user_update');
    } catch (err) {
      recordCloudError('admin_user_update', err);
    }
  }

  if (email) {
    try {
      const accountKey = await sha256AccountKey(email);
      const acctRef = doc(db, 'school_accounts', accountKey);
      const acctSnap = await getDoc(acctRef);
      if (acctSnap.exists()) {
        const d = acctSnap.data();
        const nextRole: 'student' | 'teacher' = isMain
          ? 'teacher'
          : params.role || (d.role === 'teacher' ? 'teacher' : 'student');
        const nextAdmin = isMain
          ? true
          : params.isAdmin !== undefined
          ? Boolean(params.isAdmin)
          : nextRole === 'teacher';
        await setDoc(
          acctRef,
          {
            name: clampStr(params.name !== undefined ? params.name : d.name, 120) || 'Grade 9 Student',
            grade: clampStr(params.grade !== undefined ? params.grade : d.grade, 40),
            bio: clampStr(params.bio !== undefined ? params.bio : d.bio, 500),
            birthday: clampStr(params.birthday !== undefined ? params.birthday : d.birthday, 20),
            role: nextRole,
            isAdmin: nextAdmin,
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      }

      // Sync changes to fallback accountKey leaderboard_entries / peer_presence docs if present
      const acctPeerRef = doc(db, 'peer_presence', accountKey);
      const acctPeerSnap = await getDoc(acctPeerRef).catch(() => null);
      if (acctPeerSnap && acctPeerSnap.exists()) {
        const d = acctPeerSnap.data();
        const nextRole: 'student' | 'teacher' = isMain
          ? 'teacher'
          : params.role || (d.role === 'teacher' ? 'teacher' : 'student');
        const nextAdmin = isMain
          ? true
          : params.isAdmin !== undefined
          ? Boolean(params.isAdmin)
          : nextRole === 'teacher';
        const nextName =
          clampStr(params.name !== undefined ? params.name : d.name, 120) || 'Grade 9 Student';
        await setDoc(
          acctPeerRef,
          {
            name: nextName.length >= 2 ? nextName : 'Grade 9 Student',
            grade: clampStr(params.grade !== undefined ? params.grade : d.grade, 40),
            bio: clampStr(params.bio !== undefined ? params.bio : d.bio, 500),
            role: nextRole,
            isAdmin: nextAdmin,
            isRestricted: isMain
              ? false
              : params.isRestricted !== undefined
              ? Boolean(params.isRestricted)
              : Boolean(d.isRestricted),
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        ).catch((err) => recordCloudError('admin_peer_update', err));
      }
      clearCloudError('admin_school_account_update');
    } catch (err) {
      recordCloudError('admin_school_account_update', err);
    }
  }
}

export async function deleteCloudUserAsAdmin(email: string, uid?: string): Promise<void> {
  if (!(await isCurrentUserCloudAdmin())) return;
  const normalized = clampStr(email, 180).toLowerCase();
  if (!normalized || normalized === MAIN_ADMIN_EMAIL) return;

  let targetUid = clampStr(uid || '', 128);
  if (!targetUid) {
    try {
      const exactSnaps = await getDocs(
        query(collection(db, 'users'), where('email', '==', normalized), limit(5))
      );
      exactSnaps.forEach((docSnap) => {
        const d = docSnap.data();
        targetUid = String(d.uid || docSnap.id);
      });
      if (!targetUid) {
        const snaps = await getDocs(query(collection(db, 'users'), limit(500)));
        snaps.forEach((docSnap) => {
          const d = docSnap.data();
          if (String(d.email || '').trim().toLowerCase() === normalized) {
            targetUid = String(d.uid || docSnap.id);
          }
        });
      }
    } catch (err) {
      recordCloudError('admin_delete_lookup', err);
    }
  }

  // Write revocation tombstones first so active sessions on other devices sign out immediately
  await writeCloudAccountRevocation(normalized, targetUid, 'account_deleted').catch((err) =>
    recordCloudError('admin_delete_revocation', err)
  );

  if (targetUid && VALID_ID_REGEX.test(targetUid)) {
    const q = query(
      collection(db, 'users', targetUid, 'quiz_attempts'),
      where('userId', '==', targetUid)
    );
    const attemptSnaps = await getDocs(q).catch(() => null);
    if (attemptSnaps) {
      for (const snap of attemptSnaps.docs) {
        await deleteDoc(snap.ref).catch(() => {});
      }
    }
    await deleteDoc(doc(db, 'leaderboard_entries', targetUid)).catch(() => {});
    await deleteDoc(doc(db, 'peer_presence', targetUid)).catch(() => {});
    await deleteCloudFcmTokensForUid(targetUid).catch(() => {});
    await syncAdminRegistryEntry(targetUid, normalized, false).catch(() => {});
    await deleteDoc(doc(db, 'users', targetUid)).catch((err) =>
      recordCloudError('admin_delete_user_doc', err)
    );
  }

  const accountKey = await sha256AccountKey(normalized);
  await deleteDoc(doc(db, 'leaderboard_entries', accountKey)).catch(() => {});
  await deleteDoc(doc(db, 'peer_presence', accountKey)).catch(() => {});
  await deleteSchoolAccountMirrorByEmail(normalized).catch((err) =>
    recordCloudError('admin_delete_school_mirror', err)
  );
}

export async function pushSchoolAccountsAsAdmin(
  accounts: SchoolAccountMirrorRow[]
): Promise<number> {
  if (!(await isCurrentUserCloudAdmin())) {
    return 0;
  }

  let synced = 0;
  for (const acct of accounts) {
    const email = clampStr(acct.email, 180).toLowerCase();
    const passwordHash = clampStr(acct.passwordHash, 200);
    if (!email || !passwordHash) continue;

    const accountKey = await sha256AccountKey(email);
    const path = `school_accounts/${accountKey}`;
    const ref = doc(db, 'school_accounts', accountKey);

    try {
      const existingSnap = await getDoc(ref);
      const safeName = clampStr(acct.name || 'Grade 9 Student', 120) || 'Grade 9 Student';
      const payload = {
        name: safeName,
        role: acct.role === 'teacher' ? 'teacher' : 'student',
        isAdmin: Boolean(acct.isAdmin),
        passwordHash,
        grade: clampStr(acct.grade || '', 40),
        bio: clampStr(acct.bio || '', 500),
        birthday: clampStr(acct.birthday || '', 20),
        avatarUrl: sanitizeAvatarForFirestore(acct.avatarUrl),
        notifPromptStatus: sanitizeNotifStatus(acct.notifPromptStatus),
        notificationsEnabled: acct.notificationsEnabled !== false,
        createdAtIso: clampStr(acct.createdAtIso || '', 64),
        updatedAt: serverTimestamp(),
      };

      if (!existingSnap.exists()) {
        await setDoc(ref, {
          accountKey,
          email,
          ...payload,
        });
      } else {
        await setDoc(ref, payload, { merge: true });
      }
      clearCloudError('push_school_accounts');
      synced += 1;
    } catch (err) {
      logStructuredFirestoreError('push_school_accounts', err, OperationType.WRITE, path);
    }
  }
  return synced;
}

export interface CloudLeaderboardRow {
  uid: string;
  name: string;
  grade: string;
  avatarUrl: string;
  totalPoints: number;
  quizPoints: number;
  activityPoints: number;
  quizzesCompleted: number;
  correctAnswers: number;
  questionsAnswered: number;
  avgScorePercent: number;
  bestScorePercent: number;
  fairScore: number;
  activityScore: number;
  total_points_v2?: number;
  quiz_points_v2?: number;
  activity_points_v2?: number;
  quiz_attempt_count_v2?: number;
  questions_answered_v2?: number;
  correct_answers_v2?: number;
  avg_score_percent_v2?: number;
  best_score_percent_v2?: number;
  fair_score_v2?: number;
  activity_score_v2?: number;
  state_version_v2?: number;
  updated_at_ms?: number;
  lastActiveAt: string;
}

function mapDocToCloudLeaderboardRow(
  docId: string,
  d: Record<string, unknown>
): CloudLeaderboardRow {
  const totalPoints = Math.max(
    clampNonNegInt(d.totalPoints, 1000000),
    clampNonNegInt(d.total_points_v2, 1000000)
  );
  const activityPoints = Math.max(
    clampNonNegInt(d.activityPoints, 1000000),
    clampNonNegInt(d.activity_points_v2, 1000000)
  );
  const quizPoints = Math.max(
    d.quizPoints !== undefined ? clampNonNegInt(d.quizPoints, 1000000) : totalPoints,
    clampNonNegInt(d.quiz_points_v2, 1000000)
  );
  const quizzesCompleted = Math.max(
    clampNonNegInt(d.quizzesCompleted, 100000),
    clampNonNegInt(d.quiz_attempt_count_v2, 100000)
  );
  const correctAnswers = Math.max(
    clampNonNegInt(d.correctAnswers, 1000000),
    clampNonNegInt(d.correct_answers_v2, 1000000)
  );
  const questionsAnswered = Math.max(
    clampNonNegInt(d.questionsAnswered, 1000000),
    clampNonNegInt(d.questions_answered_v2, 1000000),
    correctAnswers
  );
  const computed = computeStudentFairMetrics({
    correctAnswers,
    questionsAnswered,
    quizzesCompleted,
    avgScorePercent: clampPercent(d.avg_score_percent_v2 ?? d.avgScorePercent),
    bestScorePercent: Math.max(
      clampPercent(d.best_score_percent_v2),
      clampPercent(d.bestScorePercent)
    ),
    activityPoints,
  });

  const resolvedTotal = Math.max(totalPoints, quizPoints + activityPoints);
  const resolvedFair =
    d.fair_score_v2 !== undefined || d.fairScore !== undefined
      ? Math.max(clampPercent(d.fair_score_v2), clampPercent(d.fairScore), computed.fairScore)
      : computed.fairScore;
  const resolvedActScore =
    d.activity_score_v2 !== undefined || d.activityScore !== undefined
      ? Math.max(
          clampNonNegInt(d.activity_score_v2, 10000000),
          clampNonNegInt(d.activityScore, 10000000),
          computed.activityScore
        )
      : computed.activityScore;
  const updatedAtMs = Math.max(
    Number(d.updated_at_ms || 0),
    parseTimestampMs(d.updatedAt),
    parseTimestampMs(d.lastActiveAt),
    Date.now()
  );
  const stateVersionV2 = Math.max(
    clampNonNegInt(d.state_version_v2, 100000000),
    resolvedTotal + computed.quizzesCompleted + computed.questionsAnswered,
    1
  );

  return {
    uid: String(d.uid || docId),
    name: clampStr(d.name || 'Grade 9 Student', 120) || 'Grade 9 Student',
    grade: clampStr(d.grade || '', 40),
    avatarUrl: sanitizeAvatarForFirestore(d.avatarUrl),
    totalPoints: resolvedTotal,
    quizPoints,
    activityPoints,
    quizzesCompleted: computed.quizzesCompleted,
    correctAnswers: computed.correctAnswers,
    questionsAnswered: computed.questionsAnswered,
    avgScorePercent: computed.avgScorePercent,
    bestScorePercent: computed.bestScorePercent,
    fairScore: resolvedFair,
    activityScore: resolvedActScore,
    total_points_v2: resolvedTotal,
    quiz_points_v2: quizPoints,
    activity_points_v2: activityPoints,
    quiz_attempt_count_v2: computed.quizzesCompleted,
    questions_answered_v2: computed.questionsAnswered,
    correct_answers_v2: computed.correctAnswers,
    avg_score_percent_v2: computed.avgScorePercent,
    best_score_percent_v2: computed.bestScorePercent,
    fair_score_v2: resolvedFair,
    activity_score_v2: resolvedActScore,
    state_version_v2: stateVersionV2,
    updated_at_ms: updatedAtMs,
    lastActiveAt:
      clampStr(d.lastActiveAt || '', 64) || toIsoFromTimestampOrString(d.updatedAt),
  };
}

export async function fetchFirestoreLeaderboardFromServer(): Promise<
  CloudFetchResult<CloudLeaderboardRow[]>
> {
  await auth.authStateReady().catch(() => {});
  const fbUser = auth.currentUser;
  if (!isTrustedCloudAuthUser(fbUser)) {
    return { ok: false, data: [], fromServer: false, permissionDenied: false };
  }
  try {
    const isAdminViewer = await isCurrentUserCloudAdmin().catch(() => false);
    if (isAdminViewer) {
      await refreshAdminRevocationCache().catch(() => {});
    }
    const q = isAdminViewer
      ? query(collection(db, 'leaderboard_entries'), limit(300))
      : query(
          collection(db, 'leaderboard_entries'),
          where('role', '==', 'student'),
          limit(300)
        );
    const snaps = await getDocsFromServer(q);
    clearCloudError('leaderboard_entries');
    const rows: CloudLeaderboardRow[] = [];
    snaps.forEach((docSnap) => {
      const data = docSnap.data() as Record<string, unknown>;
      const uid = clampStr(data.uid || docSnap.id, 128);
      if (isRevokedCloudIdentity(uid, docSnap.id)) return;
      rows.push(mapDocToCloudLeaderboardRow(docSnap.id, data));
    });
    return { ok: true, data: rows, fromServer: true, permissionDenied: false };
  } catch (err) {
    const denied = isPermissionDeniedError(err);
    logStructuredFirestoreError(
      'leaderboard_entries',
      err,
      OperationType.LIST,
      'leaderboard_entries'
    );
    return {
      ok: false,
      data: [],
      fromServer: false,
      permissionDenied: denied,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function fetchFirestoreLeaderboard(): Promise<CloudLeaderboardRow[]> {
  const res = await fetchFirestoreLeaderboardFromServer();
  return res.data;
}

export function subscribeFirestoreLeaderboard(
  onChange: (rows: CloudLeaderboardRow[]) => void,
  onError?: (err: unknown) => void
): () => void {
  let disposed = false;
  let unsubSnap: (() => void) | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;

  const stopSnap = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (unsubSnap) {
      try {
        unsubSnap();
      } catch {
        // ignore unsubscribe error
      }
      unsubSnap = null;
    }
  };

  const scheduleReconnect = () => {
    if (disposed || retryTimer) return;
    const delayMs = Math.min(30_000, 2_000 * Math.pow(2, retryAttempt));
    retryAttempt = Math.min(retryAttempt + 1, 4);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!disposed) void attach();
    }, delayMs);
  };

  const attach = async () => {
    stopSnap();
    await auth.authStateReady().catch(() => {});
    if (disposed) return;
    const fbUser = auth.currentUser;
    if (!isTrustedCloudAuthUser(fbUser)) return;
    try {
      const q = query(
        collection(db, 'leaderboard_entries'),
        where('role', '==', 'student'),
        limit(300)
      );
      unsubSnap = onSnapshot(
        q,
        (snaps) => {
          if (disposed) return;
          retryAttempt = 0;
          clearCloudError('leaderboard_entries_live');
          const rows: CloudLeaderboardRow[] = [];
          snaps.forEach((docSnap) => {
            const data = docSnap.data() as Record<string, unknown>;
            const uid = clampStr(data.uid || docSnap.id, 128);
            if (isRevokedCloudIdentity(uid, docSnap.id)) return;
            rows.push(mapDocToCloudLeaderboardRow(docSnap.id, data));
          });
          onChange(rows);
        },
        (err) => {
          logStructuredFirestoreError(
            'leaderboard_entries_live',
            err,
            OperationType.LIST,
            'leaderboard_entries'
          );
          onError?.(err);
          if (!isPermissionDeniedError(err)) {
            scheduleReconnect();
          }
        }
      );
    } catch (err) {
      logStructuredFirestoreError(
        'leaderboard_entries_live',
        err,
        OperationType.LIST,
        'leaderboard_entries'
      );
      onError?.(err);
      if (!isPermissionDeniedError(err)) {
        scheduleReconnect();
      }
    }
  };

  void attach();
  const unsubAuth = onAuthStateChanged(auth, () => {
    retryAttempt = 0;
    void attach();
  });

  return () => {
    disposed = true;
    stopSnap();
    unsubAuth();
  };
}

export async function fetchCloudAppSettings(): Promise<AppSettings | null> {
  try {
    const snap = await getDoc(doc(db, 'app_settings', 'global'));
    if (!snap.exists()) return null;
    const d = snap.data();
    const lang = d.defaultLanguage === 'ku' || d.defaultLanguage === 'ar' ? d.defaultLanguage : 'en';
    return {
      allowStudentRegistration: d.allowStudentRegistration !== false,
      communityEnabled: d.communityEnabled !== false,
      communityPostingEnabled: d.communityPostingEnabled !== false,
      aiTutorEnabled: d.aiTutorEnabled !== false,
      defaultLanguage: lang,
      maintenanceMessage: clampStr(d.maintenanceMessage || '', 300),
      updatedAt: toIsoFromTimestampOrString(d.updatedAt),
    };
  } catch {
    return null;
  }
}

export async function saveCloudAppSettings(settings: AppSettings): Promise<boolean> {
  if (!(await isCurrentUserCloudAdmin())) return false;
  try {
    await setDoc(doc(db, 'app_settings', 'global'), {
      settingId: 'global',
      scope: 'public',
      allowStudentRegistration: Boolean(settings.allowStudentRegistration),
      communityEnabled: Boolean(settings.communityEnabled),
      communityPostingEnabled: Boolean(settings.communityPostingEnabled),
      aiTutorEnabled: Boolean(settings.aiTutorEnabled),
      defaultLanguage:
        settings.defaultLanguage === 'ku' || settings.defaultLanguage === 'ar'
          ? settings.defaultLanguage
          : 'en',
      maintenanceMessage: clampStr(settings.maintenanceMessage || '', 300),
      updatedAt: serverTimestamp(),
    });
    return true;
  } catch {
    return false;
  }
}

function mapBannerDocsToSlides(docs: Array<{ id: string; data: Record<string, unknown> }>): HeroSlide[] {
  const ordered = docs
    .map((entry, idx) => {
      const d = entry.data;
      return {
        sortOrder:
          typeof d.sortOrder === 'number' && Number.isFinite(d.sortOrder) ? d.sortOrder : idx,
        slide: {
          id: clampStr(d.bannerId || entry.id, 128),
          src: String(d.src || '').trim(),
          alt: clampStr(d.alt || 'Grade 9 Hub science showcase banner', 180),
          ...(d.altKu ? { altKu: clampStr(d.altKu, 180) } : {}),
          ...(d.altAr ? { altAr: clampStr(d.altAr, 180) } : {}),
          ...(d.caption ? { caption: clampStr(d.caption, 140) } : {}),
          ...(d.captionKu ? { captionKu: clampStr(d.captionKu, 140) } : {}),
          ...(d.captionAr ? { captionAr: clampStr(d.captionAr, 140) } : {}),
          ...(d.subtitle ? { subtitle: clampStr(d.subtitle, 160) } : {}),
          ...(d.subtitleKu ? { subtitleKu: clampStr(d.subtitleKu, 160) } : {}),
          ...(d.subtitleAr ? { subtitleAr: clampStr(d.subtitleAr, 160) } : {}),
          ...(d.link ? { link: clampStr(d.link, 500) } : {}),
          ...(d.objectPosition ? { objectPosition: clampStr(d.objectPosition, 40) } : {}),
        } as HeroSlide,
      };
    })
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((item) => item.slide);

  return sanitizeHeroSlidesList(ordered);
}

export async function fetchCloudHeroBanners(): Promise<HeroSlide[] | null> {
  try {
    const q = query(collection(db, 'hero_banners'), where('scope', '==', 'public'), limit(30));
    const snaps = await getDocs(q);
    if (snaps.empty) return null;
    const docsList: Array<{ id: string; data: Record<string, unknown> }> = [];
    snaps.forEach((docSnap) => {
      docsList.push({ id: docSnap.id, data: docSnap.data() });
    });
    const clean = mapBannerDocsToSlides(docsList);
    return clean.length > 0 ? clean : null;
  } catch {
    return null;
  }
}

export async function saveCloudHeroBanners(slides: HeroSlide[]): Promise<boolean> {
  if (!(await isCurrentUserCloudAdminOrTeacher())) return false;
  const clean = sanitizeHeroSlidesList(slides);
  if (clean.length === 0) return false;

  for (const slide of clean) {
    if (slide.src.trim().length > 278_000) {
      return false;
    }
  }

  try {
    const q = query(collection(db, 'hero_banners'), where('scope', '==', 'public'), limit(30));
    const existingSnaps = await getDocs(q).catch(() => null);
    const desiredIds = new Set<string>();

    for (let i = 0; i < clean.length; i += 1) {
      const slide = clean[i];
      const safeId =
        slide.id.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 128) || `slide-${i + 1}`;
      desiredIds.add(safeId);
      const srcStr = slide.src.trim();

      const payload: Record<string, unknown> = {
        bannerId: safeId,
        sortOrder: i,
        scope: 'public',
        src: srcStr,
        alt: clampStr(slide.alt || 'Grade 9 Hub science showcase banner', 180) || 'Grade 9 Hub banner',
        updatedAt: serverTimestamp(),
      };
      if (slide.altKu) payload.altKu = clampStr(slide.altKu, 180);
      if (slide.altAr) payload.altAr = clampStr(slide.altAr, 180);
      if (slide.caption) payload.caption = clampStr(slide.caption, 140);
      if (slide.captionKu) payload.captionKu = clampStr(slide.captionKu, 140);
      if (slide.captionAr) payload.captionAr = clampStr(slide.captionAr, 140);
      if (slide.subtitle) payload.subtitle = clampStr(slide.subtitle, 160);
      if (slide.subtitleKu) payload.subtitleKu = clampStr(slide.subtitleKu, 160);
      if (slide.subtitleAr) payload.subtitleAr = clampStr(slide.subtitleAr, 160);
      if (slide.link) payload.link = clampStr(slide.link, 500);
      if (slide.objectPosition) payload.objectPosition = clampStr(slide.objectPosition, 40);

      await setDoc(doc(db, 'hero_banners', safeId), payload);
    }

    if (existingSnaps) {
      for (const existingDoc of existingSnaps.docs) {
        if (!desiredIds.has(existingDoc.id)) {
          await deleteDoc(existingDoc.ref).catch(() => {});
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function subscribeCloudHeroBanners(
  onBannersChanged: (slides: HeroSlide[]) => void
): () => void {
  let disposed = false;
  let unsubSnap: (() => void) | null = null;
  try {
    const q = query(collection(db, 'hero_banners'), where('scope', '==', 'public'), limit(30));
    unsubSnap = onSnapshot(
      q,
      (snaps) => {
        if (disposed || snaps.empty) return;
        const docsList: Array<{ id: string; data: Record<string, unknown> }> = [];
        snaps.forEach((docSnap) => {
          docsList.push({ id: docSnap.id, data: docSnap.data() });
        });
        const clean = mapBannerDocsToSlides(docsList);
        if (clean.length > 0) {
          onBannersChanged(clean);
        }
      },
      () => {}
    );
  } catch {
    // ignore snapshot setup error
  }

  return () => {
    disposed = true;
    if (unsubSnap) {
      try {
        unsubSnap();
      } catch {
        // ignore unsubscribe error
      }
    }
  };
}

const VIDEO_ID_SAFE_REGEX = /^[A-Za-z0-9_-]{1,32}$/;

function sanitizeCloudVideoIdList(raw: unknown, maxLen: number = 500): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!VIDEO_ID_SAFE_REGEX.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    clean.push(trimmed);
    if (clean.length >= maxLen) break;
  }
  return clean;
}

function parseCloudVideoCurationDoc(
  data: Record<string, unknown> | undefined
): VideoCurationState | null {
  if (!data) return null;
  const orderedIds = sanitizeCloudVideoIdList(data.orderedIds, 500);
  const deletedIds = sanitizeCloudVideoIdList(data.deletedIds, 500);
  const parsedIsoMs = Date.parse(toIsoFromTimestampOrString(data.updatedAt));
  const updatedAtMs =
    typeof data.updatedAtMs === 'number' &&
    Number.isFinite(data.updatedAtMs) &&
    data.updatedAtMs >= 0
      ? Math.min(9_999_999_999_999, Math.round(data.updatedAtMs))
      : Number.isFinite(parsedIsoMs) && parsedIsoMs > 0
        ? parsedIsoMs
        : 0;
  return {
    orderedIds,
    deletedIds,
    updatedAtMs,
  };
}

export async function fetchCloudVideoCuration(): Promise<VideoCurationState | null> {
  try {
    const snap = await getDoc(doc(db, 'video_curation', 'global'));
    if (!snap.exists()) return null;
    clearCloudError('video_curation_read');
    return parseCloudVideoCurationDoc(snap.data() as Record<string, unknown>);
  } catch (err) {
    recordCloudError('video_curation_read', err);
    return null;
  }
}

export async function saveCloudVideoCuration(
  curation: VideoCurationState
): Promise<boolean> {
  if (!(await isCurrentUserCloudAdminOrTeacher())) {
    return false;
  }
  const deletedIds = sanitizeCloudVideoIdList(curation.deletedIds, 500);
  const deletedSet = new Set(deletedIds);
  const orderedIds = sanitizeCloudVideoIdList(curation.orderedIds, 500).filter(
    (id) => !deletedSet.has(id)
  );
  const updatedAtMs =
    typeof curation.updatedAtMs === 'number' &&
    Number.isFinite(curation.updatedAtMs) &&
    curation.updatedAtMs >= 0
      ? Math.min(9_999_999_999_999, Math.round(curation.updatedAtMs))
      : Date.now();

  try {
    await setDoc(doc(db, 'video_curation', 'global'), {
      curationId: 'global',
      scope: 'public',
      orderedIds,
      deletedIds,
      updatedAtMs,
      updatedAt: serverTimestamp(),
    });
    clearCloudError('video_curation_write');
    return true;
  } catch (err) {
    recordCloudError('video_curation_write', err);
    if (isPermissionDeniedError(err)) {
      try {
        handleFirestoreError(err, OperationType.WRITE, 'video_curation/global');
      } catch {
        // Logged structured FirestoreErrorInfo for diagnostics; return false cleanly
      }
    }
    return false;
  }
}

export function subscribeCloudVideoCuration(
  onChanged: (curation: VideoCurationState) => void
): () => void {
  let disposed = false;
  let unsubSnap: (() => void) | null = null;

  try {
    unsubSnap = onSnapshot(
      doc(db, 'video_curation', 'global'),
      (snap) => {
        if (disposed || !snap.exists()) return;
        const parsed = parseCloudVideoCurationDoc(snap.data() as Record<string, unknown>);
        if (parsed) {
          clearCloudError('video_curation_live');
          onChanged(parsed);
        }
      },
      (err) => {
        recordCloudError('video_curation_live', err);
      }
    );
  } catch (err) {
    recordCloudError('video_curation_live', err);
  }

  return () => {
    disposed = true;
    if (unsubSnap) {
      try {
        unsubSnap();
      } catch {
        // ignore unsubscribe error
      }
    }
  };
}

export async function deleteOwnCloudAccountData(expectedEmail?: string): Promise<void> {
  const fbUser = auth.currentUser;
  if (!fbUser || !VALID_ID_REGEX.test(fbUser.uid)) return;
  if (
    expectedEmail &&
    fbUser.email &&
    fbUser.email.trim().toLowerCase() !== expectedEmail.trim().toLowerCase()
  ) {
    return;
  }

  try {
    const q = query(
      collection(db, 'users', fbUser.uid, 'quiz_attempts'),
      where('userId', '==', fbUser.uid)
    );
    const attemptSnaps = await getDocs(q).catch(() => null);
    if (attemptSnaps) {
      for (const snap of attemptSnaps.docs) {
        await deleteDoc(snap.ref).catch(() => {});
      }
    }
    await deleteDoc(doc(db, 'leaderboard_entries', fbUser.uid)).catch(() => {});
    await deleteDoc(doc(db, 'peer_presence', fbUser.uid)).catch(() => {});
    await deleteDoc(doc(db, 'users', fbUser.uid)).catch(() => {});
    await fbUser.delete().catch(() => {});
  } catch {
    // Non-fatal cleanup when offline or requiring recent login
  }
}

export async function deleteSchoolAccountMirrorByEmail(email: string): Promise<void> {
  if (!(await isCurrentUserCloudAdmin())) {
    return;
  }
  const normalized = email.trim().toLowerCase();
  if (!normalized || normalized === MAIN_ADMIN_EMAIL) return;
  try {
    const accountKey = await sha256AccountKey(normalized);
    await deleteDoc(doc(db, 'school_accounts', accountKey));
  } catch {
    // Ignore non-fatal cloud mirror cleanup failure
  }
}

// ---------------- ACCOUNT REVOCATION (CROSS-DEVICE IMMEDIATE LOGOUT) ----------------
const LOGIN_TS_STORAGE_KEY = 'grade9hub_login_ts';

export function recordFreshLoginTimestamp(ts: number = Date.now()): void {
  try {
    if (typeof window !== 'undefined') {
      const val = String(ts);
      window.localStorage.setItem(LOGIN_TS_STORAGE_KEY, val);
      window.sessionStorage.setItem(LOGIN_TS_STORAGE_KEY, val);
    }
  } catch {
    // ignore storage errors
  }
}

export function getFreshLoginTimestamp(): number {
  try {
    if (typeof window === 'undefined') return 0;
    const raw =
      window.localStorage.getItem(LOGIN_TS_STORAGE_KEY) ||
      window.sessionStorage.getItem(LOGIN_TS_STORAGE_KEY);
    const num = Number(raw || 0);
    return Number.isFinite(num) ? num : 0;
  } catch {
    return 0;
  }
}

function toMsFromFirestoreTimestamp(raw: unknown): number {
  const iso = toIsoFromTimestampOrString(raw);
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

export async function writeCloudAccountRevocation(
  email: string,
  targetUid?: string,
  reason: 'account_deleted' | 'account_disabled' = 'account_deleted'
): Promise<void> {
  if (!(await isCurrentUserCloudAdmin())) return;
  const normalized = clampStr(email, 180).toLowerCase();
  const cleanUid = clampStr(targetUid || '', 128);
  const hasValidUid = Boolean(cleanUid && VALID_ID_REGEX.test(cleanUid));
  if (normalized === MAIN_ADMIN_EMAIL) return;
  if (!normalized && !hasValidUid) return;

  let accountKey = '';
  if (normalized) {
    accountKey = await sha256AccountKey(normalized);
    try {
      await setDoc(doc(db, 'account_revocations', accountKey), {
        revocationKey: accountKey,
        accountKey,
        ...(hasValidUid ? { targetUid: cleanUid } : {}),
        reason,
        revokedAt: serverTimestamp(),
      });
    } catch {
      // non-fatal revocation tombstone write
    }
  }

  if (hasValidUid) {
    const uidKey = `uid_${cleanUid}`;
    if (VALID_ID_REGEX.test(uidKey)) {
      try {
        await setDoc(doc(db, 'account_revocations', uidKey), {
          revocationKey: uidKey,
          targetUid: cleanUid,
          ...(accountKey ? { accountKey } : {}),
          reason,
          revokedAt: serverTimestamp(),
        });
      } catch {
        // non-fatal revocation tombstone write
      }
    }
  }
}

async function evaluateRevocationStatus(
  revokedAtMs: number,
  uid?: string
): Promise<boolean> {
  const loginTs = getFreshLoginTimestamp();
  if (uid && VALID_ID_REGEX.test(uid)) {
    const userSnap = await getDoc(doc(db, 'users', uid)).catch(() => null);
    if (userSnap && !userSnap.exists()) {
      return true;
    }
    if (userSnap && userSnap.exists()) {
      const createdMs = toMsFromFirestoreTimestamp(userSnap.data()?.createdAt);
      if (createdMs > 0 && revokedAtMs > createdMs + 2000) {
        return true;
      }
      if (createdMs > 0 && createdMs >= revokedAtMs) {
        return false;
      }
    }
  }
  if (!loginTs) return revokedAtMs > 0;
  return revokedAtMs >= loginTs - 10_000;
}

const revokedCloudUidsCache = new Set<string>();
const revokedCloudKeysCache = new Set<string>();
let revokedCloudCacheUpdatedAt = 0;

function isRevokedCloudIdentity(uid?: string, docId?: string): boolean {
  if (uid && revokedCloudUidsCache.has(uid)) return true;
  if (docId && (revokedCloudUidsCache.has(docId) || revokedCloudKeysCache.has(docId))) return true;
  return false;
}

export async function refreshAdminRevocationCache(force = false): Promise<void> {
  if (!force && Date.now() - revokedCloudCacheUpdatedAt < 60_000) return;
  if (!(await isCurrentUserCloudAdmin().catch(() => false))) return;
  try {
    const snaps = await getDocs(query(collection(db, 'account_revocations'), limit(500)));
    revokedCloudUidsCache.clear();
    revokedCloudKeysCache.clear();
    snaps.forEach((s) => {
      const d = s.data() as Record<string, unknown>;
      if (d.reason !== 'account_deleted' && d.reason !== 'account_disabled') return;
      const targetUid = clampStr(d.targetUid, 128);
      const acctKey = clampStr(d.accountKey, 128);
      if (targetUid) revokedCloudUidsCache.add(targetUid);
      if (acctKey) revokedCloudKeysCache.add(acctKey);
    });
    revokedCloudCacheUpdatedAt = Date.now();
  } catch {
    // non-fatal revocation cache refresh error
  }
}

export async function getCurrentUserCloudRevocationReason(
  email?: string,
  uid?: string
): Promise<'account_deleted' | 'account_disabled' | null> {
  const fbUser = auth.currentUser;
  const checkEmail = clampStr(email || fbUser?.email || '', 180).toLowerCase();
  const checkUid = clampStr(uid || fbUser?.uid || '', 128);
  if (!checkEmail && !checkUid) return null;
  if (checkEmail === MAIN_ADMIN_EMAIL) return null;
  if (!isTrustedCloudAuthUser(fbUser)) return null;

  try {
    if (checkUid && VALID_ID_REGEX.test(checkUid)) {
      const uidRevSnap = await getDoc(doc(db, 'account_revocations', `uid_${checkUid}`)).catch(() => null);
      if (uidRevSnap?.exists()) {
        const d = uidRevSnap.data();
        const revMs = toMsFromFirestoreTimestamp(d?.revokedAt);
        if (await evaluateRevocationStatus(revMs, checkUid)) {
          return d?.reason === 'account_disabled' ? 'account_disabled' : 'account_deleted';
        }
      }
    }

    if (checkEmail) {
      const accountKey = await sha256AccountKey(checkEmail);
      const acctRevSnap = await getDoc(doc(db, 'account_revocations', accountKey)).catch(() => null);
      if (acctRevSnap?.exists()) {
        const d = acctRevSnap.data();
        const revMs = toMsFromFirestoreTimestamp(d?.revokedAt);
        if (await evaluateRevocationStatus(revMs, checkUid || undefined)) {
          return d?.reason === 'account_disabled' ? 'account_disabled' : 'account_deleted';
        }
      }
    }
  } catch {
    // ignore transient lookup failures
  }

  return null;
}

export async function isCurrentUserCloudRevoked(
  email?: string,
  uid?: string
): Promise<boolean> {
  const reason = await getCurrentUserCloudRevocationReason(email, uid);
  return reason !== null;
}

export async function checkCurrentFirebaseAuthStatus(): Promise<
  'ok' | 'account_deleted' | 'account_disabled'
> {
  await auth.authStateReady().catch(() => {});
  const fbUser = auth.currentUser;
  if (!fbUser) return 'ok';
  const email = (fbUser.email || '').trim().toLowerCase();
  if (email === MAIN_ADMIN_EMAIL) return 'ok';
  try {
    await fbUser.getIdToken(true);
    return 'ok';
  } catch (err) {
    const code =
      typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : '';
    if (code === 'auth/user-disabled') return 'account_disabled';
    if (code === 'auth/user-not-found') return 'account_deleted';
    return 'ok';
  }
}

export async function reconcileAndPurgeRevokedCloudDocs(): Promise<{
  deletedCount: number;
  revokedUids: string[];
}> {
  if (!(await isCurrentUserCloudAdmin().catch(() => false))) {
    return { deletedCount: 0, revokedUids: [] };
  }
  await refreshAdminRevocationCache(true);
  const revokedUids = Array.from(revokedCloudUidsCache);
  const revokedKeys = Array.from(revokedCloudKeysCache);
  if (revokedUids.length === 0 && revokedKeys.length === 0) {
    return { deletedCount: 0, revokedUids: [] };
  }

  const selfUid = auth.currentUser?.uid || '';
  let deletedCount = 0;
  const targets = new Set<string>([...revokedUids, ...revokedKeys]);

  for (const id of targets) {
    if (!id || !VALID_ID_REGEX.test(id) || id === selfUid) continue;
    for (const colName of ['leaderboard_entries', 'peer_presence'] as const) {
      try {
        const ref = doc(db, colName, id);
        const snap = await getDoc(ref);
        if (snap.exists()) {
          await deleteDoc(ref);
          deletedCount += 1;
        }
      } catch {
        // non-fatal cleanup error
      }
    }
    if (revokedCloudUidsCache.has(id)) {
      deletedCount += await deleteCloudFcmTokensForUid(id).catch(() => 0);
      try {
        const uRef = doc(db, 'users', id);
        const uSnap = await getDoc(uRef);
        if (uSnap.exists()) {
          const email = clampStr(uSnap.data()?.email, 180).toLowerCase();
          if (email !== MAIN_ADMIN_EMAIL) {
            await deleteDoc(uRef);
            deletedCount += 1;
          }
        }
      } catch {
        // non-fatal cleanup error
      }
    }
  }

  return { deletedCount, revokedUids };
}

export function subscribeCurrentUserAccountValidity(
  email: string,
  onRevoked: (reason: 'account_deleted' | 'account_disabled') => void
): () => void {
  const normalized = clampStr(email, 180).toLowerCase();
  if (!normalized || normalized === MAIN_ADMIN_EMAIL) {
    return () => {};
  }

  let disposed = false;
  let triggered = false;
  const unsubs: Array<() => void> = [];

  const fireOnce = (reason: 'account_deleted' | 'account_disabled' = 'account_deleted') => {
    if (disposed || triggered) return;
    triggered = true;
    onRevoked(reason);
  };

  const attach = async () => {
    await auth.authStateReady().catch(() => {});
    if (disposed) return;
    const fbUser = auth.currentUser;
    if (!isTrustedCloudAuthUser(fbUser)) return;
    if ((fbUser.email || '').trim().toLowerCase() !== normalized) return;

    let sawUserDoc = false;
    let verifyingDeletion = false;
    unsubs.push(
      onSnapshot(
        doc(db, 'users', fbUser.uid),
        (snap) => {
          if (disposed) return;
          if (snap.metadata.hasPendingWrites || snap.metadata.fromCache) {
            return;
          }
          if (snap.exists()) {
            sawUserDoc = true;
          } else if (sawUserDoc && !verifyingDeletion) {
            verifyingDeletion = true;
            void getDocFromServer(doc(db, 'users', fbUser.uid))
              .then((serverSnap) => {
                if (!disposed && !serverSnap.exists()) {
                  fireOnce('account_deleted');
                }
              })
              .catch(() => {
                // Ignore transient server/permission check failures rather than forcing logout
              })
              .finally(() => {
                verifyingDeletion = false;
              });
          }
        },
        () => {}
      )
    );

    const uidKey = `uid_${fbUser.uid}`;
    if (VALID_ID_REGEX.test(uidKey)) {
      unsubs.push(
        onSnapshot(
          doc(db, 'account_revocations', uidKey),
          (snap) => {
            if (disposed || !snap.exists()) return;
            const d = snap.data();
            const revMs = toMsFromFirestoreTimestamp(d?.revokedAt);
            const reason = d?.reason === 'account_disabled' ? 'account_disabled' : 'account_deleted';
            void evaluateRevocationStatus(revMs, fbUser.uid).then((shouldKick) => {
              if (shouldKick) fireOnce(reason);
            });
          },
          () => {}
        )
      );
    }

    const accountKey = await sha256AccountKey(normalized);
    if (disposed) return;
    unsubs.push(
      onSnapshot(
        doc(db, 'account_revocations', accountKey),
        (snap) => {
          if (disposed || !snap.exists()) return;
          const d = snap.data();
          const revMs = toMsFromFirestoreTimestamp(d?.revokedAt);
          const reason = d?.reason === 'account_disabled' ? 'account_disabled' : 'account_deleted';
          void evaluateRevocationStatus(revMs, fbUser.uid).then((shouldKick) => {
            if (shouldKick) fireOnce(reason);
          });
        },
        () => {}
      )
    );
  };

  void attach();

  return () => {
    disposed = true;
    for (const unsub of unsubs) {
      try {
        unsub();
      } catch {
        // ignore unsubscribe error
      }
    }
  };
}

// ---------------- ATTACHMENT ENCODING FOR FIRESTORE (<= 260,000 CHARS) ----------------
const FIRESTORE_MAX_ATTACHMENT_CHARS = 250_000;

export async function encodeFileForFirestoreAttachment(file: File): Promise<{
  attachmentName: string;
  attachmentUrl: string;
  attachmentMime: string;
}> {
  const safeName = clampStr(file.name || 'attachment', 200) || 'attachment';
  const rawMime = clampStr(file.type || 'application/octet-stream', 120) || 'application/octet-stream';

  if (rawMime.startsWith('image/') && rawMime !== 'image/svg+xml') {
    try {
      const objectUrl = URL.createObjectURL(file);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error('Invalid image'));
          el.src = objectUrl;
        });
        const maxDim = 960;
        const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round((img.width || 1) * scale));
        canvas.height = Math.max(1, Math.round((img.height || 1) * scale));
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          for (const q of [0.8, 0.65, 0.5]) {
            const candidate = canvas.toDataURL('image/jpeg', q);
            if (candidate.length <= FIRESTORE_MAX_ATTACHMENT_CHARS) {
              return {
                attachmentName: safeName,
                attachmentUrl: candidate,
                attachmentMime: 'image/jpeg',
              };
            }
          }
        }
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    } catch {
      // fall through to FileReader
    }
  }

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error('Failed to read attachment file.'));
    reader.readAsDataURL(file);
  });

  if (!dataUrl || dataUrl.length > FIRESTORE_MAX_ATTACHMENT_CHARS) {
    throw new Error(
      'Attachment is too large for cloud sync (max ~180 KB for files or compressed images).'
    );
  }

  return {
    attachmentName: safeName,
    attachmentUrl: dataUrl,
    attachmentMime: rawMime,
  };
}

// ---------------- CLOUD ANNOUNCEMENTS & STUDY MATERIALS ----------------
export interface CloudAnnouncementRecord {
  announcementId: string;
  id: number;
  title: string;
  content: string;
  type: 'announcement' | 'material';
  authorUid: string;
  author_name: string;
  attachment_name: string | null;
  attachment_url: string | null;
  attachment_mime: string | null;
  created_at: string;
}

function mapDocToCloudAnnouncement(
  docId: string,
  d: Record<string, unknown>
): CloudAnnouncementRecord {
  const createdAt =
    clampStr(d.createdAtIso || '', 64) ||
    toIsoFromTimestampOrString(d.createdAt) ||
    new Date().toISOString();
  return {
    announcementId: clampStr(d.announcementId || docId, 128),
    id: Number(d.numericId) || stableNumericId(docId),
    title: clampStr(d.title || '', 200),
    content: clampStr(d.content || '', 8000),
    type: d.type === 'material' ? 'material' : 'announcement',
    authorUid: clampStr(d.authorUid || '', 128),
    author_name: clampStr(d.authorName || 'Mr. Kasrawan', 120) || 'Mr. Kasrawan',
    attachment_name: d.attachmentName ? clampStr(d.attachmentName, 200) : null,
    attachment_url: d.attachmentUrl ? clampStr(d.attachmentUrl, 260000) : null,
    attachment_mime: d.attachmentMime ? clampStr(d.attachmentMime, 120) : null,
    created_at: createdAt,
  };
}

export async function fetchCloudAnnouncements(): Promise<CloudAnnouncementRecord[]> {
  await auth.authStateReady().catch(() => {});
  const fbUser = auth.currentUser;
  if (!isTrustedCloudAuthUser(fbUser)) {
    return [];
  }
  try {
    const q = query(
      collection(db, 'announcements'),
      where('scope', '==', 'school'),
      limit(150)
    );
    const snaps = await getDocs(q);
    const list: CloudAnnouncementRecord[] = [];
    snaps.forEach((docSnap) => {
      list.push(mapDocToCloudAnnouncement(docSnap.id, docSnap.data()));
    });
    list.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id);
    return list;
  } catch {
    return [];
  }
}

export function subscribeCloudAnnouncements(
  onAnnouncementsChanged: (list: CloudAnnouncementRecord[]) => void
): () => void {
  let disposed = false;
  let unsubSnap: (() => void) | null = null;

  const attach = async () => {
    if (unsubSnap) {
      try {
        unsubSnap();
      } catch {
        // ignore unsubscribe error
      }
      unsubSnap = null;
    }
    await auth.authStateReady().catch(() => {});
    if (disposed) return;
    const fbUser = auth.currentUser;
    if (!isTrustedCloudAuthUser(fbUser)) return;

    try {
      const q = query(
        collection(db, 'announcements'),
        where('scope', '==', 'school'),
        limit(150)
      );
      unsubSnap = onSnapshot(
        q,
        (snaps) => {
          if (disposed) return;
          const list: CloudAnnouncementRecord[] = [];
          snaps.forEach((docSnap) => {
            list.push(mapDocToCloudAnnouncement(docSnap.id, docSnap.data()));
          });
          list.sort(
            (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id
          );
          onAnnouncementsChanged(list);
        },
        () => {}
      );
    } catch {
      // ignore non-fatal announcements snapshot setup error
    }
  };

  void attach();
  const unsubAuth = onAuthStateChanged(auth, () => {
    void attach();
  });

  return () => {
    disposed = true;
    unsubAuth();
    if (unsubSnap) {
      try {
        unsubSnap();
      } catch {
        // ignore unsubscribe error
      }
    }
  };
}

export async function createCloudAnnouncement(params: {
  title: string;
  content: string;
  type: 'announcement' | 'material';
  authorName: string;
  attachment?: {
    attachmentName: string;
    attachmentUrl: string;
    attachmentMime: string;
  } | null;
}): Promise<CloudAnnouncementRecord | null> {
  await auth.authStateReady().catch(() => {});
  const fbUser = auth.currentUser;
  if (!isTrustedCloudAuthUser(fbUser) || !VALID_ID_REGEX.test(fbUser.uid)) {
    return null;
  }
  const numericId = Date.now();
  const announcementId = `ann_${numericId}_${stableNumericId(fbUser.uid).toString(36)}`;
  const createdAtIso = new Date().toISOString();
  const safeTitle = clampStr(params.title, 200);
  const safeContent = clampStr(params.content, 8000);
  const safeAuthor = clampStr(params.authorName || 'Mr. Kasrawan', 120) || 'Mr. Kasrawan';

  if (!safeTitle || !safeContent) return null;

  const payload: Record<string, unknown> = {
    announcementId,
    numericId,
    scope: 'school',
    title: safeTitle,
    content: safeContent,
    type: params.type === 'material' ? 'material' : 'announcement',
    authorUid: fbUser.uid,
    authorName: safeAuthor,
    createdAtIso,
    createdAt: serverTimestamp(),
  };
  if (params.attachment?.attachmentUrl && params.attachment.attachmentUrl.length <= 260000) {
    payload.attachmentName = clampStr(params.attachment.attachmentName, 200);
    payload.attachmentUrl = params.attachment.attachmentUrl;
    payload.attachmentMime = clampStr(params.attachment.attachmentMime, 120);
  }

  try {
    await setDoc(doc(db, 'announcements', announcementId), payload);
    return {
      announcementId,
      id: numericId,
      title: safeTitle,
      content: safeContent,
      type: params.type === 'material' ? 'material' : 'announcement',
      authorUid: fbUser.uid,
      author_name: safeAuthor,
      attachment_name: (payload.attachmentName as string | undefined) || null,
      attachment_url: (payload.attachmentUrl as string | undefined) || null,
      attachment_mime: (payload.attachmentMime as string | undefined) || null,
      created_at: createdAtIso,
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `announcements/${announcementId}`);
    return null;
  }
}

export async function deleteCloudAnnouncement(numericOrDocId: number | string): Promise<void> {
  const fbUser = auth.currentUser;
  if (!isTrustedCloudAuthUser(fbUser)) return;

  try {
    const q = query(
      collection(db, 'announcements'),
      where('scope', '==', 'school'),
      limit(150)
    );
    const snaps = await getDocs(q);
    for (const snap of snaps.docs) {
      const d = snap.data();
      if (snap.id === String(numericOrDocId) || Number(d.numericId) === Number(numericOrDocId)) {
        await deleteDoc(snap.ref);
      }
    }
  } catch {
    // ignore cloud announcement delete errors
  }
}

// ---------------- CLOUD DIRECT MESSAGES ----------------
export interface CloudDirectMessageRecord {
  messageId: string;
  id: number;
  senderUid: string;
  recipientUid: string;
  senderNumericId: number;
  recipientNumericId: number;
  senderName: string;
  senderAvatarUrl: string;
  senderRole: 'student' | 'teacher';
  recipientName: string;
  messageText: string;
  attachmentName: string | null;
  attachmentUrl: string | null;
  attachmentMime: string | null;
  createdAtIso: string;
}

function mapDocToCloudDirectMessage(docId: string, d: Record<string, unknown>): CloudDirectMessageRecord {
  const createdAtIso =
    clampStr(d.createdAtIso || '', 64) ||
    toIsoFromTimestampOrString(d.createdAt) ||
    new Date().toISOString();
  return {
    messageId: clampStr(d.messageId || docId, 128),
    id: Number(d.numericId) || stableNumericId(docId),
    senderUid: clampStr(d.senderUid || '', 128),
    recipientUid: clampStr(d.recipientUid || '', 128),
    senderNumericId: Number(d.senderNumericId) || stableNumericId(String(d.senderUid || docId)),
    recipientNumericId:
      Number(d.recipientNumericId) || stableNumericId(String(d.recipientUid || docId)),
    senderName: clampStr(d.senderName || 'Classmate', 120) || 'Classmate',
    senderAvatarUrl: sanitizeAvatarForFirestore(d.senderAvatarUrl),
    senderRole: d.senderRole === 'teacher' ? 'teacher' : 'student',
    recipientName: clampStr(d.recipientName || 'Classmate', 120) || 'Classmate',
    messageText: clampStr(d.messageText || '', 4000),
    attachmentName: d.attachmentName ? clampStr(d.attachmentName, 200) : null,
    attachmentUrl: d.attachmentUrl ? clampStr(d.attachmentUrl, 260000) : null,
    attachmentMime: d.attachmentMime ? clampStr(d.attachmentMime, 120) : null,
    createdAtIso,
  };
}

export async function fetchCloudDirectMessages(): Promise<CloudDirectMessageRecord[]> {
  const fbUser = auth.currentUser;
  if (!isTrustedCloudAuthUser(fbUser) || !VALID_ID_REGEX.test(fbUser.uid)) {
    return [];
  }
  try {
    const q = query(
      collection(db, 'direct_messages'),
      where('participants', 'array-contains', fbUser.uid),
      limit(250)
    );
    const snaps = await getDocs(q);
    const list: CloudDirectMessageRecord[] = [];
    snaps.forEach((docSnap) => {
      list.push(mapDocToCloudDirectMessage(docSnap.id, docSnap.data()));
    });
    list.sort((a, b) => Date.parse(a.createdAtIso) - Date.parse(b.createdAtIso) || a.id - b.id);
    return list;
  } catch {
    return [];
  }
}

export function subscribeCloudDirectMessages(
  onMessagesChanged: (messages: CloudDirectMessageRecord[]) => void
): () => void {
  let disposed = false;
  let unsubSnap: (() => void) | null = null;

  const start = async () => {
    await auth.authStateReady().catch(() => {});
    if (disposed) return;
    const fbUser = auth.currentUser;
    if (!isTrustedCloudAuthUser(fbUser) || !VALID_ID_REGEX.test(fbUser.uid)) return;

    const q = query(
      collection(db, 'direct_messages'),
      where('participants', 'array-contains', fbUser.uid),
      limit(250)
    );
    unsubSnap = onSnapshot(
      q,
      (snaps) => {
        if (disposed) return;
        const list: CloudDirectMessageRecord[] = [];
        snaps.forEach((docSnap) => {
          list.push(mapDocToCloudDirectMessage(docSnap.id, docSnap.data()));
        });
        list.sort((a, b) => Date.parse(a.createdAtIso) - Date.parse(b.createdAtIso) || a.id - b.id);
        onMessagesChanged(list);
      },
      () => {}
    );
  };

  void start();
  return () => {
    disposed = true;
    if (unsubSnap) {
      try {
        unsubSnap();
      } catch {
        // ignore unsubscribe error
      }
    }
  };
}

export async function sendCloudDirectMessage(params: {
  recipientUid: string;
  senderNumericId: number;
  recipientNumericId: number;
  senderName: string;
  senderAvatarUrl: string;
  senderRole: 'student' | 'teacher';
  recipientName: string;
  messageText: string;
  attachment?: {
    attachmentName: string;
    attachmentUrl: string;
    attachmentMime: string;
  } | null;
}): Promise<CloudDirectMessageRecord | null> {
  const fbUser = auth.currentUser;
  if (!isTrustedCloudAuthUser(fbUser) || !VALID_ID_REGEX.test(fbUser.uid)) {
    return null;
  }
  const recipientUid = clampStr(params.recipientUid, 128);
  if (!VALID_ID_REGEX.test(recipientUid) || recipientUid === fbUser.uid) {
    return null;
  }

  const numericId = Date.now();
  const messageId = `dm_${numericId}_${stableNumericId(fbUser.uid).toString(36)}`;
  const createdAtIso = new Date().toISOString();
  const safeText = clampStr(params.messageText, 4000);
  const safeSenderName = clampStr(params.senderName || 'Grade 9 Student', 120) || 'Grade 9 Student';
  const safeRecipientName =
    clampStr(params.recipientName || 'Classmate', 120) || 'Classmate';
  const safeAvatar = sanitizeAvatarForFirestore(params.senderAvatarUrl);

  const payload: Record<string, unknown> = {
    messageId,
    numericId,
    senderUid: fbUser.uid,
    recipientUid,
    participants: [fbUser.uid, recipientUid],
    senderNumericId: Math.max(1, Math.round(params.senderNumericId || 1)),
    recipientNumericId: Math.max(1, Math.round(params.recipientNumericId || 1)),
    senderName: safeSenderName,
    senderRole: params.senderRole === 'teacher' ? 'teacher' : 'student',
    recipientName: safeRecipientName,
    messageText: safeText,
    createdAtIso,
    createdAt: serverTimestamp(),
  };
  if (safeAvatar) {
    payload.senderAvatarUrl = safeAvatar;
  }
  if (params.attachment?.attachmentUrl && params.attachment.attachmentUrl.length <= 260000) {
    payload.attachmentName = clampStr(params.attachment.attachmentName, 200);
    payload.attachmentUrl = params.attachment.attachmentUrl;
    payload.attachmentMime = clampStr(params.attachment.attachmentMime, 120);
  }

  try {
    await setDoc(doc(db, 'direct_messages', messageId), payload);
    return mapDocToCloudDirectMessage(messageId, payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `direct_messages/${messageId}`);
    return null;
  }
}

export const TEACHER_CLOUD_INBOX_UID = 'teacher_grade9hub_inbox';

async function loadCloudTeacherUids(): Promise<Set<string>> {
  const uids = new Set<string>([TEACHER_CLOUD_INBOX_UID]);
  try {
    const snaps = await getDocs(
      query(collection(db, 'peer_presence'), where('role', '==', 'teacher'), limit(20))
    );
    snaps.forEach((docSnap) => {
      const uid = clampStr((docSnap.data()?.uid as string) || docSnap.id, 128);
      if (VALID_ID_REGEX.test(uid)) {
        uids.add(uid);
      }
    });
  } catch {
    // fallback to TEACHER_CLOUD_INBOX_UID + senderRole check
  }
  return uids;
}

function isTeacherCloudMessage(
  msg: CloudDirectMessageRecord,
  teacherUids: Set<string>
): boolean {
  if (msg.senderRole === 'teacher') return true;
  if (msg.recipientUid === TEACHER_CLOUD_INBOX_UID) return true;
  if (teacherUids.has(msg.senderUid) || teacherUids.has(msg.recipientUid)) return true;
  return false;
}

export async function resolveCloudTeacherPeer(): Promise<{
  uid: string;
  numericId: number;
  name: string;
  avatarUrl: string;
} | null> {
  await auth.authStateReady().catch(() => {});
  const fbUser = auth.currentUser;
  if (!isTrustedCloudAuthUser(fbUser) || !VALID_ID_REGEX.test(fbUser.uid)) {
    return null;
  }
  try {
    const snaps = await getDocs(
      query(collection(db, 'peer_presence'), where('role', '==', 'teacher'), limit(20))
    );
    const candidates: Array<{
      uid: string;
      numericId: number;
      name: string;
      avatarUrl: string;
      isAdmin: boolean;
    }> = [];
    snaps.forEach((docSnap) => {
      const d = docSnap.data();
      const uid = clampStr(d.uid || docSnap.id, 128);
      if (!VALID_ID_REGEX.test(uid) || uid === fbUser.uid) return;
      candidates.push({
        uid,
        numericId: Number(d.numericId) || stableNumericId(uid),
        name: clampStr(d.name || 'Mr. Kasrawan', 120) || 'Mr. Kasrawan',
        avatarUrl: sanitizeAvatarForFirestore(d.avatarUrl),
        isAdmin: Boolean(d.isAdmin),
      });
    });
    candidates.sort((a, b) => Number(b.isAdmin) - Number(a.isAdmin));
    if (candidates.length > 0) {
      const top = candidates[0];
      return {
        uid: top.uid,
        numericId: top.numericId,
        name: top.name,
        avatarUrl: top.avatarUrl,
      };
    }
  } catch {
    // ignore peer_presence lookup fallback
  }
  return null;
}

export async function fetchCloudTeacherMessages(
  viewerRole: 'student' | 'teacher'
): Promise<CloudDirectMessageRecord[]> {
  await auth.authStateReady().catch(() => {});
  const fbUser = auth.currentUser;
  if (!isTrustedCloudAuthUser(fbUser) || !VALID_ID_REGEX.test(fbUser.uid)) {
    return [];
  }
  try {
    const teacherUids = await loadCloudTeacherUids();
    if (viewerRole === 'teacher') {
      teacherUids.add(fbUser.uid);
    }
    const isAdminViewer =
      viewerRole === 'teacher' &&
      ((fbUser.email || '').trim().toLowerCase() === MAIN_ADMIN_EMAIL ||
        (await isCurrentUserCloudAdmin().catch(() => false)));

    const q = isAdminViewer
      ? query(collection(db, 'direct_messages'), limit(250))
      : query(
          collection(db, 'direct_messages'),
          where('participants', 'array-contains', fbUser.uid),
          limit(250)
        );
    const snaps = await getDocs(q);
    const list: CloudDirectMessageRecord[] = [];
    snaps.forEach((docSnap) => {
      const mapped = mapDocToCloudDirectMessage(docSnap.id, docSnap.data());
      if (isTeacherCloudMessage(mapped, teacherUids)) {
        list.push(mapped);
      }
    });
    list.sort((a, b) => Date.parse(a.createdAtIso) - Date.parse(b.createdAtIso) || a.id - b.id);
    return list;
  } catch (err) {
    logStructuredFirestoreError('teacher_messages', err, OperationType.LIST, 'direct_messages');
    return [];
  }
}

export function subscribeCloudTeacherMessages(
  viewerRole: 'student' | 'teacher',
  onMessagesChanged: (messages: CloudDirectMessageRecord[]) => void
): () => void {
  let disposed = false;
  let unsubSnap: (() => void) | null = null;

  const start = async () => {
    await auth.authStateReady().catch(() => {});
    if (disposed) return;
    const fbUser = auth.currentUser;
    if (!isTrustedCloudAuthUser(fbUser) || !VALID_ID_REGEX.test(fbUser.uid)) return;

    const teacherUids = await loadCloudTeacherUids();
    if (disposed) return;
    if (viewerRole === 'teacher') {
      teacherUids.add(fbUser.uid);
    }
    const isAdminViewer =
      viewerRole === 'teacher' &&
      ((fbUser.email || '').trim().toLowerCase() === MAIN_ADMIN_EMAIL ||
        (await isCurrentUserCloudAdmin().catch(() => false)));
    if (disposed) return;

    const q = isAdminViewer
      ? query(collection(db, 'direct_messages'), limit(250))
      : query(
          collection(db, 'direct_messages'),
          where('participants', 'array-contains', fbUser.uid),
          limit(250)
        );

    unsubSnap = onSnapshot(
      q,
      (snaps) => {
        if (disposed) return;
        clearCloudError('teacher_messages_live');
        const list: CloudDirectMessageRecord[] = [];
        snaps.forEach((docSnap) => {
          const mapped = mapDocToCloudDirectMessage(docSnap.id, docSnap.data());
          if (isTeacherCloudMessage(mapped, teacherUids)) {
            list.push(mapped);
          }
        });
        list.sort((a, b) => Date.parse(a.createdAtIso) - Date.parse(b.createdAtIso) || a.id - b.id);
        onMessagesChanged(list);
      },
      (err) => {
        logStructuredFirestoreError(
          'teacher_messages_live',
          err,
          OperationType.LIST,
          'direct_messages'
        );
      }
    );
  };

  void start();
  return () => {
    disposed = true;
    if (unsubSnap) {
      try {
        unsubSnap();
      } catch {
        // ignore unsubscribe error
      }
    }
  };
}

export async function deleteCloudDirectMessage(messageIdOrNumeric: number | string): Promise<void> {
  await auth.authStateReady().catch(() => {});
  const fbUser = auth.currentUser;
  if (!isTrustedCloudAuthUser(fbUser) || !VALID_ID_REGEX.test(fbUser.uid)) return;
  try {
    const isAdminViewer =
      (fbUser.email || '').trim().toLowerCase() === MAIN_ADMIN_EMAIL ||
      (await isCurrentUserCloudAdmin().catch(() => false));
    const q = isAdminViewer
      ? query(collection(db, 'direct_messages'), limit(250))
      : query(
          collection(db, 'direct_messages'),
          where('participants', 'array-contains', fbUser.uid),
          limit(250)
        );
    const snaps = await getDocs(q);
    for (const snap of snaps.docs) {
      const d = snap.data();
      if (
        snap.id === String(messageIdOrNumeric) ||
        Number(d.numericId) === Number(messageIdOrNumeric)
      ) {
        await deleteDoc(snap.ref);
      }
    }
  } catch (err) {
    logStructuredFirestoreError('direct_message_delete', err, OperationType.DELETE, 'direct_messages');
  }
}

export const CLOUD_FIREBASE_AUTH_DELETION_NOTE =
  'Deleting Firestore documents and SQLite rows does not delete Firebase Authentication login records. Removing Firebase Auth users separately requires the Firebase Admin SDK / Cloud Functions (on a project you own) or the Firebase Console.';

export async function deleteCloudFcmTokensForUid(uid: string): Promise<number> {
  const cleanUid = clampStr(uid, 128);
  if (!cleanUid || !VALID_ID_REGEX.test(cleanUid)) return 0;
  if (!(await isCurrentUserCloudAdmin())) return 0;
  try {
    const snaps = await getDocs(
      query(collection(db, 'fcm_tokens'), where('uid', '==', cleanUid), limit(50))
    );
    let deleted = 0;
    for (const snap of snaps.docs) {
      try {
        await deleteDoc(snap.ref);
        deleted += 1;
      } catch (err) {
        recordCloudError('admin_delete_fcm_token', err);
      }
    }
    return deleted;
  } catch (err) {
    recordCloudError('admin_delete_fcm_lookup', err);
    return 0;
  }
}

export async function runCloudAccountCleanupAudit(options?: {
  inactiveDays?: number;
  allowedGoogleUids?: string[];
  allowedGoogleEmails?: string[];
}): Promise<AccountCleanupAuditReport | null> {
  if (!(await isCurrentUserCloudAdmin())) return null;
  const rawDays = Number(options?.inactiveDays);
  const inactiveDays = Number.isFinite(rawDays)
    ? Math.min(365, Math.max(7, Math.floor(rawDays)))
    : 60;
  const allowedUidSet = new Set(
    (options?.allowedGoogleUids || [])
      .map((u) => clampStr(u, 128))
      .filter((u) => Boolean(u))
      .slice(0, 2000)
  );
  const allowedEmailSet = new Set(
    (options?.allowedGoogleEmails || [])
      .map((e) => clampStr(e, 180).toLowerCase())
      .filter((e) => Boolean(e) && e.includes('@'))
      .slice(0, 2000)
  );
  const googleReconcileActive = allowedUidSet.size > 0 || allowedEmailSet.size > 0;
  const matchesGoogleAllowlist = (uid?: string, email?: string): boolean => {
    const cleanUid = clampStr(uid || '', 128);
    const cleanEmail = clampStr(email || '', 180).toLowerCase();
    if (cleanEmail === MAIN_ADMIN_EMAIL) return true;
    if (cleanUid && allowedUidSet.has(cleanUid)) return true;
    if (cleanEmail && allowedEmailSet.has(cleanEmail)) return true;
    return false;
  };
  const nowMs = Date.now();
  const thresholdMs = inactiveDays * 24 * 60 * 60 * 1000;
  const selfUid = auth.currentUser?.uid || '';

  const usersByUid = new Map<string, Record<string, unknown>>();
  const schoolByKey = new Map<string, Record<string, unknown>>();
  const lbById = new Map<string, Record<string, unknown>>();
  const peerById = new Map<string, Record<string, unknown>>();
  const fcmById = new Map<string, Record<string, unknown>>();
  const adminsByUid = new Map<string, Record<string, unknown>>();
  const revokedUids = new Set<string>();
  const revokedKeys = new Set<string>();
  const dmCountByUid = new Map<string, { count: number; latestIso: string }>();
  const quizByUid = new Map<string, { count: number; points: number; latestIso: string }>();

  const safeFetchDocs = async <T>(
    label: string,
    loader: () => Promise<T>,
    fallback: T
  ): Promise<T> => {
    try {
      return await withCloudTimeout(loader(), 10000, fallback);
    } catch (err) {
      recordCloudError(`cleanup_audit_${label}`, err);
      return fallback;
    }
  };

  await Promise.all([
    safeFetchDocs('users', async () => {
      const snaps = await getDocs(query(collection(db, 'users'), limit(500)));
      snaps.forEach((s) => usersByUid.set(s.id, s.data() as Record<string, unknown>));
    }, undefined),
    safeFetchDocs('school_accounts', async () => {
      const snaps = await getDocs(query(collection(db, 'school_accounts'), limit(500)));
      snaps.forEach((s) => schoolByKey.set(s.id, s.data() as Record<string, unknown>));
    }, undefined),
    safeFetchDocs('leaderboard_entries', async () => {
      const snaps = await getDocs(query(collection(db, 'leaderboard_entries'), limit(500)));
      snaps.forEach((s) => lbById.set(s.id, s.data() as Record<string, unknown>));
    }, undefined),
    safeFetchDocs('peer_presence', async () => {
      const snaps = await getDocs(query(collection(db, 'peer_presence'), limit(500)));
      snaps.forEach((s) => peerById.set(s.id, s.data() as Record<string, unknown>));
    }, undefined),
    safeFetchDocs('fcm_tokens', async () => {
      const snaps = await getDocs(query(collection(db, 'fcm_tokens'), limit(500)));
      snaps.forEach((s) => fcmById.set(s.id, s.data() as Record<string, unknown>));
    }, undefined),
    safeFetchDocs('admins', async () => {
      const snaps = await getDocs(query(collection(db, 'admins'), limit(100)));
      snaps.forEach((s) => adminsByUid.set(s.id, s.data() as Record<string, unknown>));
    }, undefined),
    safeFetchDocs('account_revocations', async () => {
      const snaps = await getDocs(query(collection(db, 'account_revocations'), limit(500)));
      snaps.forEach((s) => {
        const d = s.data() as Record<string, unknown>;
        if (d.reason !== 'account_deleted' && d.reason !== 'account_disabled') return;
        const targetUid = clampStr(d.targetUid, 128);
        const acctKey = clampStr(d.accountKey, 128);
        if (targetUid) revokedUids.add(targetUid);
        if (acctKey) revokedKeys.add(acctKey);
      });
    }, undefined),
    safeFetchDocs('direct_messages', async () => {
      const snaps = await getDocs(query(collection(db, 'direct_messages'), limit(500)));
      snaps.forEach((s) => {
        const d = s.data() as Record<string, unknown>;
        const sUid = clampStr(d.senderUid, 128);
        const iso = clampStr(d.createdAtIso, 64) || toIsoFromTimestampOrString(d.createdAt);
        if (!sUid) return;
        const prev = dmCountByUid.get(sUid) || { count: 0, latestIso: '' };
        dmCountByUid.set(sUid, {
          count: prev.count + 1,
          latestIso: [prev.latestIso, iso].filter(Boolean).sort().pop() || '',
        });
      });
    }, undefined),
    safeFetchDocs('quiz_attempts', async () => {
      const snaps = await getDocs(query(collectionGroup(db, 'quiz_attempts'), limit(500)));
      snaps.forEach((s) => {
        const d = s.data() as Record<string, unknown>;
        const parentUid = s.ref?.parent?.parent?.id || '';
        const uid = clampStr(d.userId || parentUid, 128);
        if (!uid) return;
        const iso = toIsoFromTimestampOrString(d.createdAt);
        const prev = quizByUid.get(uid) || { count: 0, points: 0, latestIso: '' };
        quizByUid.set(uid, {
          count: prev.count + 1,
          points: prev.points + clampNonNegInt(d.pointsAwarded, 1000),
          latestIso: [prev.latestIso, iso].filter(Boolean).sort().pop() || '',
        });
      });
    }, undefined),
  ]);

  const userAccountKeys = new Set<string>();
  const userEmails = new Map<string, string[]>();
  const allowedAccountKeys = new Set<string>();
  for (const em of allowedEmailSet) {
    allowedAccountKeys.add(await sha256AccountKey(em));
  }
  const protectedUids = new Set<string>();
  if (selfUid) protectedUids.add(selfUid);
  const protectedAccountKeys = new Set<string>([await sha256AccountKey(MAIN_ADMIN_EMAIL)]);
  const rawRecords: Array<{
    uid: string;
    email: string;
    name: string;
    role: 'student' | 'teacher';
    isAdmin: boolean;
    authProvider: string;
    createdAt: string;
    lastActiveIso: string;
    lastActiveMs: number;
    totalPoints: number;
    quizzesCompleted: number;
    messagesCount: number;
    collections: string[];
  }> = [];

  for (const [uid, d] of usersByUid.entries()) {
    const email = clampStr(d.email, 180).toLowerCase();
    if (email) {
      const key = await sha256AccountKey(email);
      userAccountKeys.add(key);
      const list = userEmails.get(email) || [];
      list.push(uid);
      userEmails.set(email, list);
    }

    const lb = lbById.get(uid);
    const peer = peerById.get(uid);
    const qInfo = quizByUid.get(uid);
    const dmInfo = dmCountByUid.get(uid);

    const role: 'student' | 'teacher' =
      d.role === 'teacher' || email === MAIN_ADMIN_EMAIL ? 'teacher' : 'student';
    const isAdmin =
      Boolean(d.isAdmin) || adminsByUid.has(uid) || email === MAIN_ADMIN_EMAIL;

    const totalPoints = Math.max(
      clampNonNegInt(d.totalPoints, 1_000_000),
      clampNonNegInt(lb?.totalPoints, 1_000_000),
      qInfo?.points || 0
    );
    const quizzesCompleted = Math.max(
      clampNonNegInt(d.quizzesCompleted, 100_000),
      clampNonNegInt(lb?.quizzesCompleted, 100_000),
      qInfo?.count || 0
    );
    const messagesCount = dmInfo?.count || 0;

    const tsCandidates = [
      toIsoFromTimestampOrString(d.lastActiveAt),
      clampStr(d.lastActiveAtIso, 64),
      toIsoFromTimestampOrString(d.lastLoginAt),
      toIsoFromTimestampOrString(d.updatedAt),
      toIsoFromTimestampOrString(peer?.lastSeen),
      toIsoFromTimestampOrString(lb?.updatedAt),
      qInfo?.latestIso || '',
      dmInfo?.latestIso || '',
      clampStr(d.createdAtIso, 64) || toIsoFromTimestampOrString(d.createdAt),
    ];
    let lastActiveMs = 0;
    let lastActiveIso = '';
    for (const c of tsCandidates) {
      const ms = parseTimestampMs(c);
      if (ms > lastActiveMs) {
        lastActiveMs = ms;
        lastActiveIso = c;
      }
    }

    const collections: string[] = ['users'];
    if (lb) collections.push('leaderboard_entries');
    if (peer) collections.push('peer_presence');
    if (qInfo && qInfo.count > 0) collections.push('quiz_attempts');
    if (dmInfo && dmInfo.count > 0) collections.push('direct_messages');
    if (adminsByUid.has(uid)) collections.push('admins');

    if (email === MAIN_ADMIN_EMAIL || isAdmin || role === 'teacher' || (selfUid && uid === selfUid)) {
      protectedUids.add(uid);
      if (email) {
        protectedAccountKeys.add(await sha256AccountKey(email));
      }
    }
    if (email && matchesGoogleAllowlist(uid, email)) {
      allowedAccountKeys.add(await sha256AccountKey(email));
    }

    rawRecords.push({
      uid,
      email,
      name: clampStr(d.name || d.displayName, 120) || 'Grade 9 Student',
      role,
      isAdmin,
      authProvider: clampStr(d.authProvider || d.provider || '', 64),
      createdAt: clampStr(d.createdAtIso, 64) || toIsoFromTimestampOrString(d.createdAt),
      lastActiveIso,
      lastActiveMs,
      totalPoints,
      quizzesCompleted,
      messagesCount,
      collections,
    });
  }

  // Pick keeper UID for duplicate emails in Firestore
  const keeperUidByEmail = new Map<string, string>();
  const recByUid = new Map(rawRecords.map((r) => [r.uid, r]));
  for (const [email, uids] of userEmails.entries()) {
    if (uids.length <= 1) continue;
    const sorted = [...uids].sort((a, b) => {
      const ra = recByUid.get(a)!;
      const rb = recByUid.get(b)!;
      if (ra.isAdmin !== rb.isAdmin) return ra.isAdmin ? -1 : 1;
      const sa = ra.totalPoints + ra.quizzesCompleted * 20 + ra.messagesCount * 5;
      const sb = rb.totalPoints + rb.quizzesCompleted * 20 + rb.messagesCount * 5;
      if (sa !== sb) return sb - sa;
      return rb.lastActiveMs - ra.lastActiveMs;
    });
    keeperUidByEmail.set(email, sorted[0]);
  }

  // Identify orphaned docs across leaderboard_entries, peer_presence, fcm_tokens, school_accounts
  const orphanRefs: AccountCleanupOrphanRef[] = [];
  const orphanCounts: Record<AccountCleanupOrphanCollection, number> = {
    leaderboard_entries: 0,
    peer_presence: 0,
    fcm_tokens: 0,
    school_accounts: 0,
  };

  for (const [docId, d] of lbById.entries()) {
    const uid = clampStr(d.uid || docId, 128);
    const email = clampStr(d.email, 180).toLowerCase();
    const isProtected =
      protectedUids.has(uid) ||
      protectedUids.has(docId) ||
      protectedAccountKeys.has(docId) ||
      email === MAIN_ADMIN_EMAIL;
    const isRevoked = revokedUids.has(uid) || revokedKeys.has(docId);
    const matchesUser = usersByUid.has(docId) || usersByUid.has(uid) || userAccountKeys.has(docId);
    const outsideGoogleAllowlist =
      googleReconcileActive &&
      !isProtected &&
      !matchesGoogleAllowlist(uid, email) &&
      !allowedUidSet.has(docId) &&
      !allowedAccountKeys.has(docId);
    if (!matchesUser || isRevoked || outsideGoogleAllowlist) {
      orphanCounts.leaderboard_entries += 1;
      orphanRefs.push({
        collection: 'leaderboard_entries',
        docId,
        uid: uid || undefined,
        email: email || undefined,
        reason: isRevoked
          ? 'Revoked deleted account remnant'
          : outsideGoogleAllowlist
          ? 'Not in remaining Google Auth allowlist'
          : 'No matching /users profile',
      });
    }
  }

  for (const [docId, d] of peerById.entries()) {
    const uid = clampStr(d.uid || docId, 128);
    const email = clampStr(d.email, 180).toLowerCase();
    const isProtected =
      protectedUids.has(uid) ||
      protectedUids.has(docId) ||
      protectedAccountKeys.has(docId) ||
      email === MAIN_ADMIN_EMAIL;
    const isRevoked = revokedUids.has(uid) || revokedKeys.has(docId);
    const matchesUser = usersByUid.has(docId) || usersByUid.has(uid) || userAccountKeys.has(docId);
    const outsideGoogleAllowlist =
      googleReconcileActive &&
      !isProtected &&
      !matchesGoogleAllowlist(uid, email) &&
      !allowedUidSet.has(docId) &&
      !allowedAccountKeys.has(docId);
    if (!matchesUser || isRevoked || outsideGoogleAllowlist) {
      orphanCounts.peer_presence += 1;
      orphanRefs.push({
        collection: 'peer_presence',
        docId,
        uid: uid || undefined,
        email: email || undefined,
        reason: isRevoked
          ? 'Revoked deleted account remnant'
          : outsideGoogleAllowlist
          ? 'Not in remaining Google Auth allowlist'
          : 'No matching /users profile',
      });
    }
  }

  for (const [docId, d] of fcmById.entries()) {
    const uid = clampStr(d.uid, 128);
    const isProtected = Boolean(uid && protectedUids.has(uid));
    const isRevoked = Boolean(uid && revokedUids.has(uid));
    const matchesUser = Boolean(uid && usersByUid.has(uid));
    const outsideGoogleAllowlist =
      googleReconcileActive && !isProtected && (!uid || !matchesGoogleAllowlist(uid, ''));
    if (!uid || !matchesUser || isRevoked || outsideGoogleAllowlist) {
      orphanCounts.fcm_tokens += 1;
      orphanRefs.push({
        collection: 'fcm_tokens',
        docId,
        uid: uid || undefined,
        reason: isRevoked
          ? 'FCM token belongs to revoked account'
          : !uid
          ? 'FCM token missing owner UID'
          : outsideGoogleAllowlist
          ? 'Not in remaining Google Auth allowlist'
          : 'No matching /users profile',
      });
    }
  }

  for (const [docId, d] of schoolByKey.entries()) {
    const email = clampStr(d.email, 180).toLowerCase();
    const uid = clampStr(d.uid || d.firebaseUid || '', 128);
    const isProtected =
      email === MAIN_ADMIN_EMAIL ||
      protectedAccountKeys.has(docId) ||
      Boolean(uid && protectedUids.has(uid));
    const isRevoked = revokedKeys.has(docId);
    const matchesUser = userAccountKeys.has(docId) || (Boolean(email) && userEmails.has(email));
    const outsideGoogleAllowlist =
      googleReconcileActive &&
      !isProtected &&
      !matchesGoogleAllowlist(uid, email) &&
      !allowedAccountKeys.has(docId);
    if (isRevoked && email !== MAIN_ADMIN_EMAIL) {
      orphanCounts.school_accounts += 1;
      orphanRefs.push({
        collection: 'school_accounts',
        docId,
        uid: uid || undefined,
        email: email || undefined,
        reason: 'Revoked deleted account mirror',
      });
    } else if (outsideGoogleAllowlist) {
      orphanCounts.school_accounts += 1;
      orphanRefs.push({
        collection: 'school_accounts',
        docId,
        uid: uid || undefined,
        email: email || undefined,
        reason: 'Not in remaining Google Auth allowlist',
      });
    } else if (!matchesUser && isExcludedTestAccount(String(d.name || ''), email)) {
      orphanCounts.school_accounts += 1;
      orphanRefs.push({
        collection: 'school_accounts',
        docId,
        uid: uid || undefined,
        email: email || undefined,
        reason: 'Unlinked test/probe mirror record',
      });
    }
  }

  const items: AccountCleanupAuditItem[] = rawRecords.map((r) => {
    const isMainAdmin = r.email === MAIN_ADMIN_EMAIL;
    const isSelf = Boolean(selfUid && r.uid === selfUid);
    const isTestAccount = isExcludedTestAccount(r.name, r.email);
    const keeperUid = r.email ? keeperUidByEmail.get(r.email) : undefined;
    const isDuplicate = Boolean(keeperUid && keeperUid !== r.uid);
    const isOrphaned = !r.email;
    const isRevoked = revokedUids.has(r.uid);
    const notInGoogleAllowlist =
      googleReconcileActive && !isMainAdmin && !isSelf && !matchesGoogleAllowlist(r.uid, r.email);

    const ageMs = r.lastActiveMs > 0 ? Math.max(0, nowMs - r.lastActiveMs) : Number.POSITIVE_INFINITY;
    const daysInactive =
      Number.isFinite(ageMs) && r.lastActiveMs > 0
        ? Math.floor(ageMs / (24 * 60 * 60 * 1000))
        : null;
    const isRecent = r.lastActiveMs > 0 && ageMs < thresholdMs;
    const hasEngagement = r.quizzesCompleted > 0 || r.messagesCount > 0 || r.totalPoints > 0;

    const reasons: string[] = [];
    let category: AccountCleanupAuditItem['category'] = 'protected';

    if (isMainAdmin) {
      reasons.push('Main administrator account');
    } else if (isSelf) {
      reasons.push('Your active administrator account');
    } else if (r.role === 'teacher' || r.isAdmin) {
      reasons.push('Teacher / administrator role');
      if (notInGoogleAllowlist) {
        reasons.push('Not in Google allowlist — review manually');
      }
    } else if (isRevoked) {
      category = 'duplicate_or_orphaned';
      reasons.push('Already revoked (leftover Firestore profile)');
    } else if (notInGoogleAllowlist) {
      category = 'duplicate_or_orphaned';
      reasons.push('Not in remaining Google Auth allowlist');
      if (r.authProvider && r.authProvider !== 'google.com') {
        reasons.push(`Auth provider: ${r.authProvider}`);
      }
    } else if (isTestAccount) {
      category = 'duplicate_or_orphaned';
      reasons.push('Test/probe account prefix');
      if (hasEngagement) reasons.push('Contains test activity (review before purge)');
    } else if (isOrphaned) {
      category = 'duplicate_or_orphaned';
      reasons.push('Missing email address');
    } else if (isDuplicate) {
      category = 'duplicate_or_orphaned';
      reasons.push('Duplicate email (newer/richer record kept)');
    } else if (!isRecent && !hasEngagement) {
      category = 'inactive';
      reasons.push(
        daysInactive !== null
          ? `No activity for ${daysInactive} days (threshold: ${inactiveDays}d)`
          : 'No recorded activity'
      );
    } else {
      if (googleReconcileActive) reasons.push('Matched remaining Google Auth allowlist');
      if (isRecent) reasons.push(`Active within last ${inactiveDays} days`);
      if (r.quizzesCompleted > 0) reasons.push(`${r.quizzesCompleted} quiz attempt(s)`);
      if (r.messagesCount > 0) reasons.push(`${r.messagesCount} message(s)`);
      if (r.totalPoints > 0) reasons.push(`${r.totalPoints} point(s)`);
    }

    return {
      key: `firestore:${r.uid}`,
      source: 'firestore',
      uid: r.uid,
      email: r.email,
      name: r.name,
      role: r.role,
      isAdmin: r.isAdmin,
      category,
      reasons,
      createdAt: r.createdAt,
      lastActiveAt: r.lastActiveIso,
      daysInactive,
      totalPoints: r.totalPoints,
      quizzesCompleted: r.quizzesCompleted,
      messagesCount: r.messagesCount,
      collections: r.collections,
      isDuplicate,
      isTestAccount,
      isOrphaned: isOrphaned || isRevoked,
      notInGoogleAllowlist,
      authProvider: r.authProvider || undefined,
    };
  });

  const totalOrphanDocs =
    orphanCounts.leaderboard_entries +
    orphanCounts.peer_presence +
    orphanCounts.fcm_tokens +
    orphanCounts.school_accounts;

  return {
    generatedAt: new Date().toISOString(),
    inactiveDaysThreshold: inactiveDays,
    summary: {
      totalScanned: items.length,
      protectedCount: items.filter((i) => i.category === 'protected').length,
      duplicateOrOrphanedCount: items.filter((i) => i.category === 'duplicate_or_orphaned').length,
      inactiveCount: items.filter((i) => i.category === 'inactive').length,
      sqliteTotal: 0,
      firestoreTotal: items.length,
      orphanDocsByCollection: orphanCounts,
      totalOrphanDocs,
    },
    items,
    orphanRefs,
    backupAvailable: false,
    firebaseAuthNote: CLOUD_FIREBASE_AUTH_DELETION_NOTE,
    googleReconcileActive,
    allowedGoogleUidsCount: allowedUidSet.size,
    allowedGoogleEmailsCount: allowedEmailSet.size,
  };
}

export async function purgeCloudAccountsAndOrphansAsAdmin(params: {
  accounts: Array<{ email?: string; uid?: string; role?: string; isAdmin?: boolean }>;
  orphanRefs: AccountCleanupOrphanRef[];
}): Promise<{
  deletedCloudUids: string[];
  deletedEmails: string[];
  deletedOrphanDocs: number;
  skipped: Array<{ label: string; reason: string }>;
  errors: string[];
}> {
  const deletedCloudUids: string[] = [];
  const deletedEmails: string[] = [];
  let deletedOrphanDocs = 0;
  const skipped: Array<{ label: string; reason: string }> = [];
  const errors: string[] = [];

  if (!(await isCurrentUserCloudAdmin())) {
    return {
      deletedCloudUids,
      deletedEmails,
      deletedOrphanDocs,
      skipped,
      errors: ['Cloud administrator verification required to purge Firestore records.'],
    };
  }

  const selfUid = auth.currentUser?.uid || '';

  for (const acct of params.accounts) {
    const email = clampStr(acct.email || '', 180).toLowerCase();
    const uid = clampStr(acct.uid || '', 128);
    if (email === MAIN_ADMIN_EMAIL) {
      skipped.push({ label: email, reason: 'Main admin is protected' });
      continue;
    }
    if (selfUid && uid === selfUid) {
      skipped.push({ label: email || uid, reason: 'Cannot delete your own active account' });
      continue;
    }
    if (acct.role === 'teacher' || acct.isAdmin) {
      skipped.push({ label: email || uid, reason: 'Teacher/admin accounts are protected' });
      continue;
    }
    try {
      if (email) {
        await deleteCloudUserAsAdmin(email, uid || undefined);
        deletedEmails.push(email);
        if (uid) deletedCloudUids.push(uid);
      } else if (uid && VALID_ID_REGEX.test(uid)) {
        await writeCloudAccountRevocation('', uid, 'account_deleted').catch(() => {});
        await deleteDoc(doc(db, 'leaderboard_entries', uid)).catch(() => {});
        await deleteDoc(doc(db, 'peer_presence', uid)).catch(() => {});
        await deleteCloudFcmTokensForUid(uid).catch(() => {});
        await deleteDoc(doc(db, 'users', uid));
        deletedCloudUids.push(uid);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${email || uid}: ${msg}`);
      recordCloudError('cleanup_purge_account', err);
    }
  }

  const revokedOrphanMarkers = new Set<string>();
  for (const ref of params.orphanRefs) {
    if (!ref.docId || !VALID_ID_REGEX.test(ref.docId)) continue;
    const refEmail = clampStr(ref.email || '', 180).toLowerCase();
    const refUid = clampStr(ref.uid || '', 128);
    if (refEmail === MAIN_ADMIN_EMAIL) {
      skipped.push({ label: `${ref.collection}/${ref.docId}`, reason: 'Main admin is protected' });
      continue;
    }
    if (selfUid && refUid === selfUid) {
      skipped.push({
        label: `${ref.collection}/${ref.docId}`,
        reason: 'Belongs to your active admin account',
      });
      continue;
    }
    try {
      const markerKey = `${refEmail}|${refUid}`;
      if ((refEmail || refUid) && !revokedOrphanMarkers.has(markerKey)) {
        revokedOrphanMarkers.add(markerKey);
        await writeCloudAccountRevocation(refEmail, refUid || undefined, 'account_deleted').catch(
          () => {}
        );
        if (refUid && !deletedCloudUids.includes(refUid)) {
          deletedCloudUids.push(refUid);
        }
        if (refEmail && !deletedEmails.includes(refEmail)) {
          deletedEmails.push(refEmail);
        }
      }
      await deleteDoc(doc(db, ref.collection, ref.docId));
      deletedOrphanDocs += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${ref.collection}/${ref.docId}: ${msg}`);
      recordCloudError('cleanup_purge_orphan', err);
    }
  }

  return { deletedCloudUids, deletedEmails, deletedOrphanDocs, skipped, errors };
}


