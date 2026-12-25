import React, { useEffect, useState } from 'react';
import type { MultiFactorResolver } from 'firebase/auth';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Database,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Mail,
  ShieldAlert,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import {
  ApiError,
  apiFetch,
  getRememberMePreference,
  setRememberMePreference,
  setStoredCachedUser,
  setStoredSessionToken,
} from '../lib/api';
import { applyFirebaseAuthPersistence } from '../lib/firebase';
import {
  decryptAdminVaultWithPassword,
  getAnyAdminVaultSummary,
  getUserPassport,
  initializeAdminVaultWithPassword,
  saveUserPassport,
  syncSessionBoundVault,
} from '../lib/recoveryVault';
import {
  backfillMissingLeaderboardEntriesAsAdmin,
  CloudRegisteredAccount,
  CloudSyncStatsInput,
  consumePendingRedirectSignIn,
  ensureFirebaseStudentEmailAuth,
  fetchCloudRegisteredUsersAsAdmin,
  isMfaRequiredError,
  MAIN_ADMIN_EMAIL,
  pullAllSchoolAccountsAsAdmin,
  pullCloudUserProfile,
  pushSchoolAccountsAsAdmin,
  resolveMfaError,
  SchoolAccountMirrorRow,
  signInWithFacebookCloud,
  signInWithGoogleCloud,
  signOutFirebaseCloud,
  SocialAuthIdentity,
  syncCurrentUserToFirestore,
} from '../lib/cloudAccounts';
import { formatMsg } from '../i18n/translations';
import { useStudentGreeting } from '../utils/greeting';
import { AuthProvidersConfig, User } from '../types';
import { LanguageSwitcher, useLanguage } from '../contexts/LanguageContext';
import { ThemeToggleButton } from '../contexts/SettingsContext';
import { PWAInstallButton } from './PWAInstallButton';
import { LoginInstallAppButton } from './LoginInstallAppButton';
import { RotatingQuote } from './RotatingQuote';
import { SuccessHeroBackdrop } from './SuccessHeroBackdrop';
import { MfaVerificationModal } from './MfaVerificationModal';

interface AuthPageProps {
  onAuthenticated: (user: User) => void;
  sessionNotice?: string | null;
  onDismissSessionNotice?: () => void;
}

type AuthMode = 'login' | 'forgot';
type ForgotStep = 'email' | 'verify' | 'reset' | 'done';

const SESSION_NOTICE_KEY = 'grade9hub_session_notice';
const AUTH_PROVIDERS_CACHE_KEY = 'grade9hub_auth_providers_v1';

function readCachedAuthProviders(): AuthProvidersConfig {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { google: true, facebook: true, emailPassword: true };
    }
    const raw = window.localStorage.getItem(AUTH_PROVIDERS_CACHE_KEY);
    if (!raw) return { google: true, facebook: true, emailPassword: true };
    const parsed = JSON.parse(raw) as Partial<AuthProvidersConfig>;
    return {
      google: typeof parsed.google === 'boolean' ? parsed.google : true,
      facebook: typeof parsed.facebook === 'boolean' ? parsed.facebook : true,
      emailPassword: typeof parsed.emailPassword === 'boolean' ? parsed.emailPassword : true,
    };
  } catch {
    return { google: true, facebook: true, emailPassword: true };
  }
}

function writeCachedAuthProviders(next: AuthProvidersConfig): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(AUTH_PROVIDERS_CACHE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore storage quota errors
  }
}

export const AuthPage: React.FC<AuthPageProps> = ({
  onAuthenticated,
  sessionNotice,
  onDismissSessionNotice,
}) => {
  const { t, dir } = useLanguage();
  const studentGreeting = useStudentGreeting(t);
  const [mode, setMode] = useState<AuthMode>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState<boolean>(() => getRememberMePreference());

  // Forgot password state
  const [forgotStep, setForgotStep] = useState<ForgotStep>('email');
  const [resetEmail, setResetEmail] = useState('');
  const [resetCode, setResetCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [facebookLoading, setFacebookLoading] = useState(false);
  const [mfaResolver, setMfaResolver] = useState<MultiFactorResolver | null>(null);
  const [restoringVault, setRestoringVault] = useState(false);
  const [serverDbEmpty, setServerDbEmpty] = useState(false);
  const [vaultSummary, setVaultSummary] = useState<{
    email: string;
    updatedAt: string;
    usersCount: number;
    questionsCount: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [authProviders, setAuthProviders] = useState<AuthProvidersConfig>(() =>
    readCachedAuthProviders()
  );
  const [localSessionNotice, setLocalSessionNotice] = useState<string | null>(() => {
    try {
      return typeof window !== 'undefined'
        ? window.sessionStorage.getItem(SESSION_NOTICE_KEY)
        : null;
    } catch {
      return null;
    }
  });

  useEffect(() => {
    if (sessionNotice !== undefined) {
      setLocalSessionNotice(sessionNotice);
    }
  }, [sessionNotice]);

  const effectiveSessionNotice = sessionNotice !== undefined ? sessionNotice : localSessionNotice;

  const dismissSessionNotice = () => {
    setLocalSessionNotice(null);
    try {
      window.sessionStorage.removeItem(SESSION_NOTICE_KEY);
    } catch {
      // ignore storage errors
    }
    onDismissSessionNotice?.();
  };

  useEffect(() => {
    let active = true;
    apiFetch<{ dbEmpty: boolean; authProviders?: AuthProvidersConfig }>('/api/auth/recovery-status')
      .then((res) => {
        if (!active) return;
        setServerDbEmpty(Boolean(res.dbEmpty));
        if (res.authProviders) {
          const synced: AuthProvidersConfig = {
            google: res.authProviders.google !== false,
            facebook: res.authProviders.facebook !== false,
            emailPassword: res.authProviders.emailPassword !== false,
          };
          setAuthProviders(synced);
          writeCachedAuthProviders(synced);
        }
      })
      .catch(() => {});
    getAnyAdminVaultSummary()
      .then((summary) => {
        if (active) setVaultSummary(summary);
      })
      .catch(() => {});
    consumePendingRedirectSignIn()
      .then(async (redirectIdentity) => {
        if (active && redirectIdentity) {
          setGoogleLoading(true);
          try {
            await completeFirebaseSocialSignIn(redirectIdentity);
          } catch (err) {
            if (active) {
              setError(err instanceof Error ? err.message : t.auth.googleSignInFailed);
            }
          } finally {
            if (active) setGoogleLoading(false);
          }
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const persistAdminVault = async (
    adminEmail: string,
    adminPassword: string,
    sessionToken?: string
  ) => {
    try {
      const payload = await apiFetch<unknown>('/api/admin/backups/export');
      await initializeAdminVaultWithPassword(adminEmail, adminPassword, payload);
      if (sessionToken) {
        await syncSessionBoundVault(adminEmail, sessionToken, payload);
      }
    } catch {
      // ignore non-fatal browser storage failures
    }
  };

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setError(null);
    setInfo(null);
    if (next === 'forgot') {
      setForgotStep('email');
      setResetCode('');
      setNewPassword('');
      setConfirmPassword('');
    }
  };

  const handleRememberMeToggle = (checked: boolean) => {
    setRememberMe(checked);
    setRememberMePreference(checked);
  };

  const completeFirebaseSocialSignIn = async (
    fbIdentity: SocialAuthIdentity,
    rememberSession: boolean = rememberMe
  ) => {
    const { profile, attempts } = await pullCloudUserProfile(fbIdentity.uid).catch(() => ({
      profile: null,
      attempts: [],
    }));

    const data = await apiFetch<{
      user: User;
      sessionToken?: string;
      accountPassport?: string;
      stats?: { totalPoints?: number; quizzesCompleted?: number; correctAnswers?: number };
    }>('/api/auth/firebase-login', {
      method: 'POST',
      body: JSON.stringify({
        idToken: fbIdentity.idToken,
        cloudProfile: profile,
        cloudAttempts: attempts,
        rememberMe: rememberSession,
      }),
    });

    setStoredSessionToken(data.sessionToken, rememberSession);
    setStoredCachedUser(data.user, rememberSession);
    if (data.accountPassport && data.user?.email) {
      await saveUserPassport(data.user.email, data.accountPassport, true);
    }

    await syncCurrentUserToFirestore(data.user, data.stats).catch(() => {});

    if (data.user.email.trim().toLowerCase() === MAIN_ADMIN_EMAIL) {
      try {
        const [cloudAccounts, cloudRegisteredUsers] = await Promise.all([
          pullAllSchoolAccountsAsAdmin(),
          fetchCloudRegisteredUsersAsAdmin(),
        ]);
        const syncRes = await apiFetch<{
          localAccounts: SchoolAccountMirrorRow[];
          allAccountsSnapshot?: CloudRegisteredAccount[];
        }>('/api/admin/cloud-sync', {
          method: 'POST',
          body: JSON.stringify({ cloudAccounts, cloudUsers: cloudRegisteredUsers }),
        });
        const passwordAccounts = (syncRes.localAccounts || []).filter(
          (a) => !a.passwordHash.startsWith('!FIREBASE_GOOGLE_LINKED!')
        );
        if (passwordAccounts.length) {
          await pushSchoolAccountsAsAdmin(passwordAccounts);
        }
        const mergedByEmail = new Map<string, CloudRegisteredAccount>();
        for (const cu of cloudRegisteredUsers) {
          const em = (cu.email || '').trim().toLowerCase();
          if (em) mergedByEmail.set(em, { ...cu, email: em });
        }
        for (const sa of syncRes.allAccountsSnapshot || []) {
          const em = (sa.email || '').trim().toLowerCase();
          if (!em) continue;
          const prev = mergedByEmail.get(em);
          mergedByEmail.set(
            em,
            prev
              ? {
                  ...sa,
                  uid: prev.uid || sa.uid,
                  accountKey: prev.accountKey || sa.accountKey,
                  numericId: sa.numericId || prev.numericId,
                  totalPoints: Math.max(prev.totalPoints || 0, sa.totalPoints || 0),
                  quizzesCompleted: Math.max(prev.quizzesCompleted || 0, sa.quizzesCompleted || 0),
                  correctAnswers: Math.max(prev.correctAnswers || 0, sa.correctAnswers || 0),
                  questionsAnswered: Math.max(prev.questionsAnswered || 0, sa.questionsAnswered || 0),
                }
              : { ...sa, email: em }
          );
        }
        await backfillMissingLeaderboardEntriesAsAdmin(
          Array.from(mergedByEmail.values()),
          true
        ).catch((err) => {
          console.error('[AuthPage] cloud backfill error:', err);
          return 0;
        });
      } catch (err) {
        console.error('[AuthPage] cloud mirror sync error:', err);
      }
    }

    dismissSessionNotice();
    onAuthenticated(data.user);
  };

  const extractFirebaseAuthCode = (err: unknown): string => {
    const code =
      typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : '';
    if (code) return code;
    const msg = err instanceof Error ? err.message : '';
    const match = msg.match(/\((auth\/[^)]+)\)/);
    return match ? match[1] : '';
  };

  const handleSocialSignInError = async (
    provider: 'google' | 'facebook',
    err: unknown
  ) => {
    if (isMfaRequiredError(err)) {
      try {
        setMfaResolver(resolveMfaError(err));
        setError(null);
        return;
      } catch {
        setError(provider === 'facebook' ? t.auth.facebookSignInFailed : t.auth.googleSignInFailed);
        return;
      }
    }

    const code = extractFirebaseAuthCode(err);
    const msg = err instanceof Error ? err.message : '';
    const msgLower = msg.toLowerCase();
    const fallbackMsg =
      provider === 'facebook' ? t.auth.facebookSignInFailed : t.auth.googleSignInFailed;

    if (
      code === 'auth/popup-closed-by-user' ||
      code === 'auth/cancelled-popup-request' ||
      msgLower.includes('popup-closed-by-user') ||
      msgLower.includes('cancelled-popup-request')
    ) {
      setError(null);
    } else if (
      code === 'auth/popup-blocked' ||
      code === 'auth/web-storage-unsupported' ||
      code === 'auth/missing-initial-state' ||
      code === 'auth/operation-not-supported-in-this-environment' ||
      msgLower.includes('popup-blocked') ||
      msgLower.includes('web-storage') ||
      msgLower.includes('missing initial state') ||
      msgLower.includes('storage-partitioned') ||
      msgLower.includes('unable to process request')
    ) {
      setError(t.auth.popupStorageHelpError);
    } else if (code === 'auth/account-exists-with-different-credential') {
      setError(t.auth.facebookAccountExistsOtherMethod);
    } else if (code === 'auth/unauthorized-domain' || msg.includes('unauthorized-domain')) {
      const host = typeof window !== 'undefined' ? window.location.hostname : '';
      setError(
        host
          ? `Domain "${host}" is not authorized in Firebase Authentication yet. Add it under Authentication → Settings → Authorized domains.`
          : fallbackMsg
      );
    } else if (
      code === 'auth/operation-not-allowed' ||
      code === 'auth/admin-restricted-operation' ||
      code === 'auth/configuration-not-found'
    ) {
      setAuthProviders((prev) => {
        const next = { ...prev, [provider]: false };
        writeCachedAuthProviders(next);
        return next;
      });
      setError(
        provider === 'facebook'
          ? t.auth.facebookDisabledError
          : 'Google sign-in is currently disabled in Firebase Authentication.'
      );
    } else if (code === 'auth/user-disabled') {
      await signOutFirebaseCloud();
      setError('This account has been disabled in Firebase Authentication.');
    } else if (code === 'auth/user-not-found') {
      await signOutFirebaseCloud();
      setError(t.auth.sessionRevokedDeletedDesc);
    } else if (err instanceof ApiError && err.data?.providerDisabled) {
      setAuthProviders((prev) => {
        const next = { ...prev, [provider]: false };
        writeCachedAuthProviders(next);
        return next;
      });
      setError(
        msg ||
          (provider === 'facebook'
            ? t.auth.facebookDisabledError
            : 'Google sign-in is currently disabled.')
      );
    } else if (err instanceof ApiError && err.data?.accountRevoked) {
      await signOutFirebaseCloud();
      setError(msg || t.auth.sessionRevokedDeletedDesc);
    } else if (provider === 'facebook' && msg.includes('Verified email identity is required')) {
      await signOutFirebaseCloud();
      setError(t.auth.facebookEmailUnverifiedError);
    } else {
      setError(msg || fallbackMsg);
    }
  };

  const handleGoogleSignIn = async () => {
    setError(null);
    setInfo(null);
    setGoogleLoading(true);
    setRememberMePreference(rememberMe);
    try {
      const fbIdentity = await signInWithGoogleCloud(rememberMe);
      await completeFirebaseSocialSignIn(fbIdentity, rememberMe);
    } catch (err) {
      await handleSocialSignInError('google', err);
    } finally {
      setGoogleLoading(false);
    }
  };

  const handleFacebookSignIn = async () => {
    setError(null);
    setInfo(null);
    setFacebookLoading(true);
    setRememberMePreference(rememberMe);
    try {
      const fbIdentity = await signInWithFacebookCloud(rememberMe);
      await completeFirebaseSocialSignIn(fbIdentity, rememberMe);
    } catch (err) {
      await handleSocialSignInError('facebook', err);
    } finally {
      setFacebookLoading(false);
    }
  };

  const handleMfaVerified = async (identity: SocialAuthIdentity) => {
    setMfaResolver(null);
    setLoading(true);
    setError(null);
    try {
      await completeFirebaseSocialSignIn(identity, rememberMe);
    } catch (err) {
      await handleSocialSignInError('google', err);
    } finally {
      setLoading(false);
    }
  };


  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);
    setLoading(true);
    setRememberMePreference(rememberMe);
    try {
      await applyFirebaseAuthPersistence(rememberMe);
      const savedPassport = await getUserPassport(email);
      const data = await apiFetch<{
        user: User;
        sessionToken?: string;
        accountPassport?: string;
        stats?: CloudSyncStatsInput;
        isNewAccount?: boolean;
        firebaseLinked?: boolean;
      }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email,
          password,
          rememberMe,
          ...(savedPassport ? { passport: savedPassport } : {}),
        }),
      });
      setStoredSessionToken(data.sessionToken, rememberMe);
      setStoredCachedUser(data.user, rememberMe);
      if (data.accountPassport && data.user?.email) {
        await saveUserPassport(data.user.email, data.accountPassport, true);
      }
      if (data.user.role === 'teacher' || data.user.isAdmin) {
        await persistAdminVault(email, password, data.sessionToken);
      }
      if ((data.user.email || '').trim().toLowerCase() !== MAIN_ADMIN_EMAIL && data.user.role === 'student') {
        let mfaTriggered = false;
        await Promise.race([
          (async () => {
            const fbUser = await ensureFirebaseStudentEmailAuth(
              email,
              password,
              data.user.name,
              rememberMe,
              {
                preferCreate: Boolean(data.isNewAccount),
                firebaseLinked: Boolean(data.firebaseLinked),
                onAuthError: (code, rawError) => {
                  if (code === 'auth/multi-factor-auth-required' && isMfaRequiredError(rawError)) {
                    mfaTriggered = true;
                    setMfaResolver(resolveMfaError(rawError));
                    return;
                  }
                  if (
                    code === 'auth/operation-not-allowed' ||
                    code === 'auth/admin-restricted-operation' ||
                    code === 'auth/configuration-not-found'
                  ) {
                    setAuthProviders((prev) => {
                      const next = { ...prev, emailPassword: false };
                      writeCachedAuthProviders(next);
                      return next;
                    });
                  } else if (code === 'auth/user-disabled') {
                    void signOutFirebaseCloud();
                    setLocalSessionNotice('account_disabled');
                  }
                },
              }
            );
            if (fbUser) {
              void apiFetch('/api/auth/link-firebase', {
                method: 'POST',
                body: JSON.stringify({ uid: fbUser.uid }),
              }).catch(() => {});
              await syncCurrentUserToFirestore(data.user, data.stats).catch(() => {});
            }
          })(),
          new Promise<void>((resolve) => setTimeout(resolve, 3500)),
        ]);
        if (mfaTriggered) {
          return;
        }
      }
      dismissSessionNotice();
      onAuthenticated(data.user);
    } catch (err) {
      const isBootstrapPending =
        err instanceof ApiError && Boolean(err.data?.bootstrapPending);
      const isRecoverableMissing =
        err instanceof ApiError &&
        (Boolean(err.data?.dbEmpty) || isBootstrapPending);
      if (isRecoverableMissing) {
        if (err instanceof ApiError && Boolean(err.data?.dbEmpty)) {
          setServerDbEmpty(true);
        }
        const decryptedBackup = await decryptAdminVaultWithPassword(email, password);
        if (decryptedBackup) {
          setRestoringVault(true);
          try {
            const recovered = await apiFetch<{
              user: User;
              sessionToken?: string;
              accountPassport?: string;
            }>('/api/auth/recover-from-vault', {
              method: 'POST',
              body: JSON.stringify({
                email,
                password,
                backup: decryptedBackup,
                rememberMe,
              }),
            });
            setStoredSessionToken(recovered.sessionToken, rememberMe);
            setStoredCachedUser(recovered.user, rememberMe);
            if (recovered.accountPassport && recovered.user?.email) {
              await saveUserPassport(recovered.user.email, recovered.accountPassport, true);
            }
            await persistAdminVault(email, password, recovered.sessionToken);
            dismissSessionNotice();
            onAuthenticated(recovered.user);
            return;
          } catch (recoveryErr) {
            setError(
              recoveryErr instanceof Error
                ? recoveryErr.message
                : 'Unable to recover accounts from encrypted vault.'
            );
            return;
          } finally {
            setRestoringVault(false);
          }
        }
        if (isBootstrapPending && email.trim().toLowerCase() === MAIN_ADMIN_EMAIL) {
          setError(t.auth.adminClaimPrompt);
          return;
        }
      }
      if (err instanceof ApiError && err.data?.providerDisabled) {
        setAuthProviders((prev) => {
          const next = { ...prev, emailPassword: false };
          writeCachedAuthProviders(next);
          return next;
        });
      }
      if (err instanceof ApiError && err.data?.accountRevoked) {
        await signOutFirebaseCloud();
      }
      setError(err instanceof Error ? err.message : 'Unable to sign in.');
    } finally {
      setLoading(false);
    }
  };

  const handleRestoreBackupFileOnLogin = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setError(null);
    setInfo(null);

    if (!email.trim() || !password) {
      setError(t.auth.enterAdminCredentialsForRestore);
      return;
    }

    setRestoringVault(true);
    setLoading(true);
    try {
      const text = await file.text();
      const backup = JSON.parse(text) as unknown;
      const recovered = await apiFetch<{
        user: User;
        sessionToken?: string;
        accountPassport?: string;
      }>('/api/auth/recover-from-vault', {
        method: 'POST',
        body: JSON.stringify({ email, password, backup, rememberMe }),
      });
      setStoredSessionToken(recovered.sessionToken, rememberMe);
      setStoredCachedUser(recovered.user, rememberMe);
      if (recovered.accountPassport && recovered.user?.email) {
        await saveUserPassport(recovered.user.email, recovered.accountPassport, true);
      }
      await persistAdminVault(email, password, recovered.sessionToken);
      dismissSessionNotice();
      onAuthenticated(recovered.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to restore from backup file.');
    } finally {
      setRestoringVault(false);
      setLoading(false);
    }
  };

  const handleRequestResetCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);
    setLoading(true);
    try {
      const data = await apiFetch<{ message: string }>('/api/auth/forgot-password/request', {
        method: 'POST',
        body: JSON.stringify({ email: resetEmail }),
      });
      setInfo(data.message);
      setForgotStep('verify');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send verification code.');
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyResetCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);
    setLoading(true);
    try {
      await apiFetch('/api/auth/forgot-password/verify', {
        method: 'POST',
        body: JSON.stringify({ email: resetEmail, code: resetCode }),
      });
      setInfo(t.auth.verifiedMsg);
      setForgotStep('reset');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid verification code.');
    } finally {
      setLoading(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);
    if (newPassword !== confirmPassword) {
      setError(t.auth.passwordsMismatch);
      return;
    }
    setLoading(true);
    try {
      const data = await apiFetch<{ message: string }>('/api/auth/forgot-password/reset', {
        method: 'POST',
        body: JSON.stringify({ email: resetEmail, code: resetCode, newPassword }),
      });
      setInfo(data.message);
      setForgotStep('done');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reset password.');
    } finally {
      setLoading(false);
    }
  };

  const BackIcon = dir === 'rtl' ? ArrowRight : ArrowLeft;

  const socialBusy = googleLoading || facebookLoading;

  return (
    <div className="min-h-dvh flex flex-col bg-[#FAF8F5] text-[#1C1917]">
      <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 items-stretch">
        {/* Left Editorial Brand Showcase */}
        <div className="lg:col-span-6 relative flex flex-col justify-between gap-4 sm:gap-5 lg:gap-6 g9-hero-surface text-white px-5 py-3.5 sm:px-8 sm:py-5 lg:p-10 overflow-hidden">
          <SuccessHeroBackdrop
            heightClassName="h-[290px] sm:h-[360px] lg:h-[420px]"
            stageOffsetClassName="mt-[-10%] lg:mt-[-11%]"
          />

          {/* Top Bar on Left Showcase */}
          <div className="relative z-30 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
              <div className="w-8 h-8 sm:w-9 sm:h-9 lg:w-11 lg:h-11 rounded-lg sm:rounded-xl bg-[#FFFFFF] p-0.5 sm:p-1 shadow-sm shrink-0">
                <img
                  src="/assets/aistudio/letter-9-education-logo-book-concept-training-career-sign-university-academy-graduation-logo-template-design-vector_3d279672.jpg"
                  alt="Grade 9 Hub Logo"
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-contain rounded-md sm:rounded-lg"
                />
              </div>
              <p className="text-sm sm:text-base lg:text-lg font-bold tracking-tight text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.55)] truncate">
                {t.brand.appName}
              </p>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <div className="lg:hidden flex items-center gap-1.5">
                <ThemeToggleButton compact tone="dark" />
                <LanguageSwitcher compact tone="dark" />
              </div>
              <PWAInstallButton compact />
            </div>
          </div>

          {/* Dominant Centered Hero Content (Mobile / Tablet) */}
          <div className="lg:hidden relative z-20 mt-20 sm:mt-32 flex flex-col items-center text-center gap-2.5 px-1 pb-1">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-[#240608]/55 border border-white/20 backdrop-blur-md px-3.5 py-1 text-[11px] sm:text-xs font-medium text-white/95 shadow-xs">
              {studentGreeting}
            </span>
            <div className="space-y-1.5 max-w-md mx-auto">
              <h1 className="text-[20px] sm:text-2xl font-extrabold tracking-tight text-white leading-[1.16] [text-wrap:balance] drop-shadow-[0_2px_8px_rgba(0,0,0,0.35)]">
                {t.auth.heroTitle}
              </h1>
              <p className="text-[11px] sm:text-xs text-white/85 leading-relaxed max-w-sm mx-auto">
                {t.brand.heroJourneySubtitle}
              </p>
            </div>
            <RotatingQuote
              quotes={t.brand.motivationalQuotes}
              dir={dir}
              intervalMs={3500}
              className="mt-1 text-[11px] sm:text-xs font-medium text-[#FBF4DF]/95 leading-snug tracking-wide max-w-md"
              iconClassName="w-3.5 h-3.5 text-[#E5B742] shrink-0"
            />
          </div>

          {/* Dominant Centered Hero Content (Desktop / Laptop Showcase) */}
          <div className="hidden lg:flex flex-col items-center justify-center relative z-20 mt-44 xl:mt-48 mb-auto max-w-xl mx-auto text-center px-2 gap-5">
            <span className="inline-flex items-center gap-2 rounded-full bg-[#240608]/55 border border-white/20 backdrop-blur-md px-4 py-1.5 text-xs font-medium text-white/95 shadow-xs">
              {studentGreeting}
            </span>
            <div className="space-y-3">
              <h1 className="text-3xl xl:text-[40px] font-extrabold leading-[1.14] tracking-tight text-white [text-wrap:balance] drop-shadow-[0_2px_8px_rgba(0,0,0,0.35)]">
                {t.auth.heroTitle}
              </h1>
              <p className="text-sm xl:text-base text-white/85 leading-relaxed max-w-md mx-auto">
                {t.brand.heroJourneySubtitle}
              </p>
            </div>
            <div className="w-full grid grid-cols-3 gap-4 border-t border-white/15 pt-5 text-sm">
              <div>
                <p className="text-xl font-bold text-[#E5B742] tabular-nums">11</p>
                <p className="text-xs text-white/75 mt-0.5">{t.auth.statChaptersLabel}</p>
              </div>
              <div>
                <p className="text-xl font-bold text-[#E5B742]">{t.auth.statDirectTitle}</p>
                <p className="text-xs text-white/75 mt-0.5">{t.auth.statDirectLabel}</p>
              </div>
              <div>
                <p className="text-xl font-bold text-[#E5B742]">PWA</p>
                <p className="text-xs text-white/75 mt-0.5">{t.auth.statPwaLabel}</p>
              </div>
            </div>
          </div>

          {/* Bottom Separated Glass Rotating Quote Card (Desktop) & Footer Tag */}
          <div className="hidden lg:flex flex-col items-center gap-3.5 relative z-20 max-w-xl w-full mx-auto">
            <RotatingQuote
              quotes={t.brand.motivationalQuotes}
              dir={dir}
              intervalMs={3500}
              className="text-sm font-medium text-[#FBF4DF]/95 leading-snug tracking-wide"
              iconClassName="w-4 h-4 text-[#E5B742] shrink-0"
            />
            <span className="text-xs text-white/70">{t.brand.schoolTag}</span>
          </div>
        </div>

        {/* Right Authentication Form Panel */}
        <div className="lg:col-span-6 flex flex-col justify-between px-4 py-2 sm:px-8 sm:py-4 lg:px-10 lg:py-5 bg-[#FAF8F5]">
          {/* Top Theme & Language Controls on Desktop/Laptop */}
          <div className="hidden lg:flex relative z-30 items-center justify-end gap-2 mb-1">
            <ThemeToggleButton tone="light" />
            <LanguageSwitcher tone="light" />
          </div>

          <div className="my-auto w-full max-w-md mx-auto">
            {effectiveSessionNotice && (
              <div
                role="alert"
                className="mb-3 rounded-xl border border-[#DC2626]/35 bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#991B1B]"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2 min-w-0">
                    <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5 text-[#DC2626]" />
                    <div className="min-w-0">
                      <p className="font-bold">{t.auth.sessionRevokedDeletedTitle}</p>
                      <p className="mt-0.5 leading-relaxed">
                        {effectiveSessionNotice === 'account_deleted'
                          ? t.auth.sessionRevokedDeletedDesc
                          : effectiveSessionNotice === 'account_disabled'
                          ? 'This account has been disabled in Firebase Authentication or by an administrator.'
                          : t.auth.sessionEndedGenericDesc}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={dismissSessionNotice}
                    aria-label="Dismiss notice"
                    className="p-1 rounded-lg text-[#991B1B]/70 hover:text-[#991B1B] cursor-pointer shrink-0"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="mb-2 rounded-xl border border-[#DC2626]/30 bg-[#FEF2F2] px-3 py-1.5 text-xs text-[#991B1B]"
              >
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              </div>
            )}

            {info && (
              <div
                role="status"
                className="mb-2 flex items-start gap-2 rounded-xl border border-[#059669]/30 bg-[#ECFDF5] px-3 py-1.5 text-xs text-[#065F46]"
              >
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{info}</span>
              </div>
            )}

            {mode === 'login' && (
              <div className="space-y-2 sm:space-y-2.5">
                {!authProviders.emailPassword &&
                  !authProviders.google &&
                  authProviders.facebook === false && (
                    <div
                      role="alert"
                      className="rounded-xl border border-[#D97706]/40 bg-[#FFFBEB] px-3.5 py-3 text-xs text-[#92400E]"
                    >
                      All sign-in providers are currently disabled. Enable Google, Facebook, or
                      Email/Password in Firebase Authentication and Admin Settings.
                    </div>
                  )}

                {authProviders.emailPassword && (
                  <form onSubmit={handleLogin} className="space-y-2 sm:space-y-2.5">
                    <div>
                      <h2 className="text-base sm:text-xl font-bold text-[#1C1917] leading-tight">
                        {t.auth.welcomeBack}
                      </h2>
                      <p className="text-[11px] sm:text-xs text-[#57534E] mt-0.5">
                        {t.auth.loginSubtitle}
                      </p>
                    </div>

                    <div>
                      <label className="block text-[11px] sm:text-xs font-semibold text-[#1C1917] mb-0.5">
                        {t.auth.emailLabel}
                      </label>
                      <div className="relative">
                        <Mail className="w-4 h-4 text-[#57534E] absolute start-3 top-1/2 -translate-y-1/2" />
                        <input
                          type="email"
                          required
                          autoComplete="email"
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          placeholder="student@gmail.com"
                          dir="ltr"
                          className="w-full rounded-xl border border-[#E6DFD5] bg-white ps-9 pe-3.5 py-1.5 sm:py-2 text-sm text-[#1C1917] focus:outline-none focus:border-[#6B1118] focus:ring-2 focus:ring-[#6B1118]/15"
                        />
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-0.5">
                        <label className="block text-[11px] sm:text-xs font-semibold text-[#1C1917]">
                          {t.auth.passwordLabel}
                        </label>
                        <button
                          type="button"
                          onClick={() => switchMode('forgot')}
                          className="text-[11px] sm:text-xs font-semibold text-[#6B1118] hover:underline cursor-pointer"
                        >
                          {t.auth.forgotPassword}
                        </button>
                      </div>
                      <div className="relative">
                        <Lock className="w-4 h-4 text-[#57534E] absolute start-3 top-1/2 -translate-y-1/2" />
                        <input
                          type={showPassword ? 'text' : 'password'}
                          required
                          autoComplete="current-password"
                          value={password}
                          onChange={(e) => setPassword(e.target.value)}
                          placeholder="••••••••"
                          className="w-full rounded-xl border border-[#E6DFD5] bg-white ps-9 pe-10 py-1.5 sm:py-2 text-sm text-[#1C1917] focus:outline-none focus:border-[#6B1118] focus:ring-2 focus:ring-[#6B1118]/15"
                        />
                        <button
                          type="button"
                          onClick={() => setShowPassword((v) => !v)}
                          aria-label={showPassword ? 'Hide password' : 'Show password'}
                          className="absolute end-2.5 top-1/2 -translate-y-1/2 p-1 text-[#57534E] hover:text-[#1C1917] cursor-pointer"
                        >
                          {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center justify-between pt-0.5">
                      <label className="inline-flex items-center gap-2 text-[11px] sm:text-xs font-medium text-[#57534E] cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={rememberMe}
                          onChange={(e) => handleRememberMeToggle(e.target.checked)}
                          className="w-3.5 h-3.5 rounded border-[#D6CEC2] text-[#6B1118] accent-[#6B1118] focus:ring-2 focus:ring-[#6B1118]/20 cursor-pointer"
                        />
                        <span>{t.auth.rememberMe}</span>
                      </label>
                    </div>

                    <button
                      type="submit"
                      disabled={loading || socialBusy}
                      className="w-full rounded-xl bg-[#6B1118] py-2 sm:py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] transition-colors disabled:opacity-60 cursor-pointer min-h-[40px] sm:min-h-[42px]"
                    >
                      {restoringVault
                        ? t.auth.restoringFromVault
                        : loading
                        ? t.auth.signingIn
                        : t.auth.loginBtn}
                    </button>
                  </form>
                )}

                {!authProviders.emailPassword &&
                  (authProviders.google || authProviders.facebook !== false) && (
                    <div className="pb-1">
                      <h2 className="text-base sm:text-xl font-bold text-[#1C1917] leading-tight">
                        {t.auth.welcomeBack}
                      </h2>
                      <p className="text-[11px] sm:text-xs text-[#57534E] mt-0.5">
                        {t.auth.loginSubtitle}
                      </p>
                    </div>
                  )}

                {authProviders.emailPassword &&
                  (authProviders.google || authProviders.facebook !== false) && (
                    <div className="relative flex items-center py-0.5">
                      <div className="flex-grow border-t border-[#E6DFD5]" />
                      <span className="shrink mx-3 text-[10px] sm:text-[11px] font-semibold uppercase tracking-wider text-[#57534E]">
                        {t.auth.orEmailSeparator}
                      </span>
                      <div className="flex-grow border-t border-[#E6DFD5]" />
                    </div>
                  )}

                {(authProviders.google || authProviders.facebook !== false) && (
                  <div className="space-y-2">
                    {authProviders.google && (
                      <button
                        type="button"
                        onClick={handleGoogleSignIn}
                        disabled={socialBusy || loading}
                        className="w-full flex items-center justify-center gap-2.5 rounded-xl border border-[#E6DFD5] bg-white px-4 py-2 text-sm font-semibold text-[#1C1917] hover:border-[#6B1118]/45 hover:bg-[#FAF8F5] shadow-xs transition-colors disabled:opacity-60 cursor-pointer min-h-[40px] sm:min-h-[42px]"
                      >
                        <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                          <path
                            fill="#4285F4"
                            d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
                          />
                          <path
                            fill="#34A853"
                            d="M12 24c3.3 0 6.08-1.09 8.1-2.96l-3.88-3.05c-1.1.74-2.51 1.18-4.22 1.18-3.25 0-6-2.19-6.98-5.15H1.01v3.14C3.05 21.22 7.25 24 12 24Z"
                          />
                          <path
                            fill="#FBBC05"
                            d="M5.02 14.02c-.25-.74-.39-1.54-.39-2.36 0-.82.14-1.62.39-2.36V6.16H1.01C.37 7.45 0 8.88 0 10.36c0 1.48.37 2.91 1.01 4.2l4.01-3.14Z"
                          />
                          <path
                            fill="#EA4335"
                            d="M12 4.75c1.8 0 3.41.62 4.68 1.83l3.51-3.51C18.07 1.19 15.3 0 12 0 7.25 0 3.05 2.78 1.01 6.84l4.01 3.14C6 6.94 8.75 4.75 12 4.75Z"
                          />
                        </svg>
                        <span>
                          {googleLoading ? t.auth.googleSignInLoading : t.auth.continueWithGoogle}
                        </span>
                      </button>
                    )}

                    {authProviders.facebook !== false && (
                      <button
                        type="button"
                        onClick={handleFacebookSignIn}
                        disabled={socialBusy || loading}
                        className="w-full flex items-center justify-center gap-2.5 rounded-xl border border-[#E6DFD5] bg-white px-4 py-2 text-sm font-semibold text-[#1C1917] hover:border-[#1877F2]/50 hover:bg-[#F0F6FF] shadow-xs transition-colors disabled:opacity-60 cursor-pointer min-h-[40px] sm:min-h-[42px]"
                      >
                        <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                          <path
                            fill="#1877F2"
                            d="M24 12.073C24 5.405 18.627 0 12 0S0 5.405 0 12.073c0 6.026 4.388 11.02 10.125 11.927v-8.437H7.078v-3.49h3.047V9.413c0-3.025 1.792-4.697 4.533-4.697 1.312 0 2.686.236 2.686.236v2.971h-1.514c-1.491 0-1.956.931-1.956 1.886v2.264h3.328l-.532 3.49h-2.796V24C19.612 23.093 24 18.099 24 12.073Z"
                          />
                        </svg>
                        <span>
                          {facebookLoading
                            ? t.auth.facebookSignInLoading
                            : t.auth.continueWithFacebook}
                        </span>
                      </button>
                    )}
                  </div>
                )}

                <LoginInstallAppButton />

                <p className="flex items-center justify-center gap-1.5 text-[11px] text-[#57534E] text-center pt-0.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-[#059669] shrink-0" />
                  <span>{t.auth.savedSessionNote}</span>
                </p>

                {serverDbEmpty && (
                  <div className="mt-2 rounded-xl border border-[#D9A62E]/45 bg-[#FBF4DF]/70 p-3 space-y-2 text-xs">
                    <div className="flex items-center gap-2 font-bold text-[#6B1118]">
                      <Database className="w-4 h-4 text-[#D9A62E] shrink-0" />
                      <span>{t.auth.dbEmptyTitle}</span>
                    </div>
                    <p className="text-[#57534E] leading-relaxed">
                      {vaultSummary
                        ? formatMsg(t.auth.vaultDetectedDesc, { count: vaultSummary.usersCount })
                        : t.auth.dbEmptyDesc}
                    </p>
                    <label className="inline-flex items-center justify-center gap-2 w-full rounded-xl border border-[#6B1118]/30 bg-white px-3 py-2 text-xs font-semibold text-[#6B1118] hover:border-[#6B1118] cursor-pointer min-h-[38px]">
                      <Upload className="w-4 h-4 shrink-0" />
                      <span>{t.auth.restoreFromFileBtn}</span>
                      <input
                        type="file"
                        accept="application/json,.json"
                        disabled={loading}
                        onChange={handleRestoreBackupFileOnLogin}
                        className="hidden"
                      />
                    </label>
                  </div>
                )}
              </div>
            )}

            {mode === 'forgot' && (
              <div className="space-y-3">
                <button
                  type="button"
                  onClick={() => switchMode('login')}
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#6B1118] hover:underline cursor-pointer"
                >
                  <BackIcon className="w-3.5 h-3.5" />
                  <span>{t.auth.backToLogin}</span>
                </button>

                <div>
                  <h2 className="text-lg sm:text-xl font-bold text-[#1C1917]">{t.auth.resetTitle}</h2>
                  <p className="text-xs sm:text-sm text-[#57534E] mt-0.5">{t.auth.resetSubtitle}</p>
                </div>

                {forgotStep === 'email' && (
                  <form onSubmit={handleRequestResetCode} className="space-y-3">
                    <div>
                      <label className="block text-xs font-semibold text-[#1C1917] mb-1">
                        {t.auth.registeredGmailLabel}
                      </label>
                      <div className="relative">
                        <Mail className="w-4 h-4 text-[#57534E] absolute start-3 top-1/2 -translate-y-1/2" />
                        <input
                          type="email"
                          required
                          value={resetEmail}
                          onChange={(e) => setResetEmail(e.target.value)}
                          placeholder="your.name@gmail.com"
                          dir="ltr"
                          className="w-full rounded-xl border border-[#E6DFD5] bg-white ps-9 pe-3.5 py-2.5 text-sm text-[#1C1917] focus:outline-none focus:border-[#6B1118]"
                        />
                      </div>
                    </div>
                    <button
                      type="submit"
                      disabled={loading}
                      className="w-full rounded-xl bg-[#6B1118] py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] transition-colors disabled:opacity-60 cursor-pointer min-h-[42px]"
                    >
                      {loading ? t.auth.sendingCode : t.auth.sendCodeBtn}
                    </button>
                  </form>
                )}

                {forgotStep === 'verify' && (
                  <form onSubmit={handleVerifyResetCode} className="space-y-3">
                    <div>
                      <label className="block text-xs font-semibold text-[#1C1917] mb-1">
                        {t.auth.codeLabel}
                      </label>
                      <div className="relative">
                        <KeyRound className="w-4 h-4 text-[#57534E] absolute start-3 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          required
                          maxLength={6}
                          pattern="\d{6}"
                          value={resetCode}
                          onChange={(e) => setResetCode(e.target.value.replace(/\D/g, ''))}
                          placeholder="123456"
                          dir="ltr"
                          className="w-full rounded-xl border border-[#E6DFD5] bg-white ps-9 pe-3.5 py-2.5 text-sm font-mono tracking-widest text-[#1C1917] focus:outline-none focus:border-[#6B1118]"
                        />
                      </div>
                    </div>
                    <button
                      type="submit"
                      disabled={loading}
                      className="w-full rounded-xl bg-[#6B1118] py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] transition-colors disabled:opacity-60 cursor-pointer min-h-[42px]"
                    >
                      {loading ? t.auth.verifyingCode : t.auth.verifyCodeBtn}
                    </button>
                  </form>
                )}

                {forgotStep === 'reset' && (
                  <form onSubmit={handleResetPassword} className="space-y-3">
                    <div>
                      <label className="block text-xs font-semibold text-[#1C1917] mb-1">
                        {t.auth.newPasswordLabel}
                      </label>
                      <input
                        type="password"
                        required
                        minLength={6}
                        value={newPassword}
                        onChange={(e) => setNewPassword(e.target.value)}
                        placeholder="••••••••"
                        className="w-full rounded-xl border border-[#E6DFD5] bg-white px-3.5 py-2.5 text-sm text-[#1C1917] focus:outline-none focus:border-[#6B1118]"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-[#1C1917] mb-1">
                        {t.auth.confirmPasswordLabel}
                      </label>
                      <input
                        type="password"
                        required
                        minLength={6}
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        placeholder="••••••••"
                        className="w-full rounded-xl border border-[#E6DFD5] bg-white px-3.5 py-2.5 text-sm text-[#1C1917] focus:outline-none focus:border-[#6B1118]"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={loading}
                      className="w-full rounded-xl bg-[#6B1118] py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] transition-colors disabled:opacity-60 cursor-pointer min-h-[42px]"
                    >
                      {loading ? t.auth.savingPassword : t.auth.savePasswordBtn}
                    </button>
                  </form>
                )}

                {forgotStep === 'done' && (
                  <button
                    type="button"
                    onClick={() => switchMode('login')}
                    className="w-full rounded-xl bg-[#6B1118] py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] cursor-pointer min-h-[42px]"
                  >
                    {t.auth.returnLoginBtn}
                  </button>
                )}
              </div>
            )}
          </div>

          <footer className="pt-1.5 mt-1.5 sm:pt-2.5 sm:mt-3 text-center border-t border-[#E6DFD5]">
            <p dir="ltr" className="text-[11px] sm:text-xs font-semibold tracking-wide text-[#6B1118]">
              {t.brand.poweredBy}
            </p>
          </footer>
        </div>
      </div>

      {mfaResolver && (
        <MfaVerificationModal
          resolver={mfaResolver}
          onVerified={handleMfaVerified}
          onCancel={() => {
            setMfaResolver(null);
            setLoading(false);
            setGoogleLoading(false);
            setFacebookLoading(false);
          }}
        />
      )}
    </div>
  );
};
