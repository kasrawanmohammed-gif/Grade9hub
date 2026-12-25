/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bell,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  HelpCircle,
  Home,
  Info,
  Library,
  LogOut,
  Menu,
  MessageSquare,
  PlayCircle,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  Trophy,
  User as UserIcon,
  Users,
  X,
} from 'lucide-react';
import {
  ApiError,
  apiFetch,
  clearStoredCachedUser,
  clearStoredSessionToken,
  getStoredCachedUser,
  getStoredSessionToken,
  setStoredCachedUser,
  setStoredSessionToken,
  tryRestoreActiveSessionPassport,
} from './lib/api';
import { isStaticHostMode } from './lib/staticFallback';
import {
  clearActiveVaultKey,
  decryptAdminVaultForAutoResume,
  getActivePassport,
  syncAdminVaultWithStoredKey,
  syncSessionBoundVault,
} from './lib/recoveryVault';
import {
  COMPETITION_UPDATED_EVENT,
} from './lib/competitionQueue';
import {
  applyPeerProfileDeltaToLocalCache,
  clearCachedNotifications,
  loadCachedNotifications,
  purgeDeletedAccountsFromLocalCache,
  applyUserProfileUpdateToLocalCache,
  flushPendingMutationsWithBackoff,
  runConsistencyCheckNow,
  saveCachedNotifications,
  startGlobalConsistencyChecker,
  subscribeAccountValidityLocal,
  subscribeLocalAnnouncements,
  subscribeLocalHeroBanners,
  syncUserStatsHybrid,
} from './lib/dataSync';
import {
  AdminDashboardSnapshot,
  Announcement,
  AppSettings,
  Chapter,
  NotificationItem,
  TabId,
  User,
} from './types';
import { LanguageSwitcher, useLanguage } from './contexts/LanguageContext';
import { ThemeToggleButton } from './contexts/SettingsContext';
import { usePushNotifications } from './hooks/usePushNotifications';
import { type ForegroundFcmPayload, unregisterFcmToken } from './lib/fcmClient';
import { SplashScreen } from './components/SplashScreen';
import { OfflineIndicator } from './components/OfflineIndicator';
import { PWAInstallButton } from './components/PWAInstallButton';
import { NotificationPermissionModal } from './components/NotificationPermissionModal';
import { AuthPage } from './components/AuthPage';
import { HomeView } from './components/HomeView';
import {
  CommunityNavTarget,
  CommunityView,
  LiveCommunityEvent,
} from './components/CommunityView';
import { CompetitionView } from './components/CompetitionView';
import { AdminDashboardView } from './components/AdminDashboardView';
import { MultipleChoiceView } from './components/MultipleChoiceView';
import { TextbooksQAView } from './components/TextbooksQAView';
import { ChapterSectionQAView } from './components/ChapterSectionQAView';
import { VideosView } from './components/VideosView';
import { AskTeacherView } from './components/AskTeacherView';
import {
  InitialNotificationTarget,
  NotificationsView,
} from './components/NotificationsView';
import { AIStudioView } from './components/AIStudioView';
import { ProfileView } from './components/ProfileView';
import { SettingsView } from './components/SettingsView';
import { AboutView } from './components/AboutView';
import { FirestoreErrorBoundary } from './components/FirestoreErrorBoundary';
import { UserAvatar } from './components/UserAvatar';
import { onAuthStateChanged, User as FirebaseUser } from 'firebase/auth';
import { auth } from './lib/firebase';
import { useStudentGreeting } from './utils/greeting';
import {
  markNotificationAliasesSeen,
  markNotificationTagSeen,
  normalizeCanonicalNotificationTag,
  showDeviceScreenNotification,
  syncAppUnreadBadge,
} from './utils/deviceNotifications';
import {
  broadcastHeroBannersUpdated,
  sanitizeHeroSlidesList,
  saveLocalHeroSlides,
} from './lib/heroSlidesStore';
import {
  checkCurrentFirebaseAuthStatus,
  CloudRegisteredAccount,
  fetchCloudHeroBanners,
  fetchCloudRegisteredUsersAsAdmin,
  isTrustedCloudAuthUser,
  isVerifiedCloudIdentityUser,
  MAIN_ADMIN_EMAIL,
  pullAllSchoolAccountsAsAdmin,
  pullCloudUserProfile,
  pushSchoolAccountsAsAdmin,
  reconcileAndBackfillAllAccountsAsAdmin,
  reconcileAndPurgeRevokedCloudDocs,
  SchoolAccountMirrorRow,
  signOutFirebaseCloud,
  syncCurrentUserToFirestore,
} from './lib/cloudAccounts';
import {
  broadcastVideoCurationUpdated,
  ensureGlobalVideoCurationSync,
  fetchEffectiveVideoCuration,
  pickNewerVideoCuration,
  readCachedVideoCuration,
  sanitizeVideoCuration,
} from './lib/videoCatalog';

const VALID_TABS: ReadonlySet<TabId> = new Set<TabId>([
  'home',
  'community',
  'competition',
  'admin-dashboard',
  'multiple-choice',
  'textbooks-qa',
  'general-questions',
  'videos',
  'ask-teacher',
  'notifications',
  'ai-studio',
  'profile',
  'settings',
  'about',
]);

const SESSION_NOTICE_KEY = 'grade9hub_session_notice';

function parsePositiveInt(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function getSafeNotificationState(): { supported: boolean; permission: NotificationPermission } {
  try {
    if (typeof window !== 'undefined' && 'Notification' in window && window.Notification) {
      return {
        supported: true,
        permission: window.Notification.permission || 'default',
      };
    }
  } catch {
    // ignore restricted WebView Notification access
  }
  return { supported: false, permission: 'default' };
}

interface ParsedNotificationTarget {
  tab: TabId;
  notificationId: number | null;
  notificationFallback?: Partial<NotificationItem>;
  announcementId: number | null;
  studentId: number | null;
  communityTarget: Omit<CommunityNavTarget, 'seq'> | null;
}

function getInitialTargetFromUrl(): ParsedNotificationTarget {
  try {
    if (typeof window === 'undefined') {
      return {
        tab: 'home',
        notificationId: null,
        announcementId: null,
        studentId: null,
        communityTarget: null,
      };
    }
    const params = new URLSearchParams(window.location.search);
    const rawTab = params.get('tab');
    const tab: TabId = rawTab && VALID_TABS.has(rawTab as TabId) ? (rawTab as TabId) : 'home';
    const notificationId = parsePositiveInt(params.get('notificationId'));
    const notifTitle = params.get('notifTitle')?.trim() || undefined;
    const notifBody = params.get('notifBody')?.trim() || undefined;
    const rawNotifCategory = params.get('notifCategory');
    const notifCategory: NotificationItem['category'] =
      rawNotifCategory === 'question' ||
      rawNotifCategory === 'material' ||
      rawNotifCategory === 'reply' ||
      rawNotifCategory === 'chapter'
        ? rawNotifCategory
        : 'announcement';
    const notifCreatedAt = params.get('notifCreatedAt')?.trim() || undefined;
    const notificationFallback =
      notifTitle || notifBody
        ? {
            title: notifTitle,
            body: notifBody,
            full_body: notifBody,
            message: notifBody,
            category: notifCategory,
            created_at: notifCreatedAt,
            link_tab: tab,
          }
        : undefined;

    const announcementId = parsePositiveInt(params.get('announcementId'));
    const studentId = parsePositiveInt(params.get('studentId'));
    const rawCommunityTab = params.get('communityTab');
    const communityTab =
      rawCommunityTab === 'feed' ||
      rawCommunityTab === 'active' ||
      rawCommunityTab === 'dm' ||
      rawCommunityTab === 'groups'
        ? rawCommunityTab
        : undefined;
    const peerId = parsePositiveInt(params.get('peerId'));
    const groupId = parsePositiveInt(params.get('groupId'));
    const postId = parsePositiveInt(params.get('postId'));
    const hasCommunityTarget = Boolean(communityTab || peerId || groupId || postId);

    return {
      tab: hasCommunityTarget && tab === 'home' && !rawTab ? 'community' : tab,
      notificationId,
      notificationFallback,
      announcementId,
      studentId,
      communityTarget: hasCommunityTarget
        ? {
            tab: communityTab,
            peerId,
            groupId,
            postId,
          }
        : null,
    };
  } catch {
    return {
      tab: 'home',
      notificationId: null,
      announcementId: null,
      studentId: null,
      communityTarget: null,
    };
  }
}

export default function App() {
  const { language, t, dir } = useLanguage();
  const studentGreeting = useStudentGreeting(t);
  const [showSplash, setShowSplash] = useState(true);
  const [authChecked, setAuthChecked] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [sessionNotice, setSessionNotice] = useState<string | null>(() => {
    try {
      return typeof window !== 'undefined'
        ? window.sessionStorage.getItem(SESSION_NOTICE_KEY)
        : null;
    } catch {
      return null;
    }
  });

  const [initialUrlTarget] = useState<ParsedNotificationTarget>(() => getInitialTargetFromUrl());
  const [activeTab, setActiveTab] = useState<TabId>(() => initialUrlTarget.tab);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [initialChapterSelection, setInitialChapterSelection] = useState<
    number | 'all' | null
  >(null);

  const [chapters, setChapters] = useState<Chapter[]>([]);
  const [generalCount, setGeneralCount] = useState(0);
  const [chapterSectionQaCount, setChapterSectionQaCount] = useState(0);
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [showNotifPrompt, setShowNotifPrompt] = useState(false);
  const [showNotifBanner, setShowNotifBanner] = useState(false);

  const [adminSnapshot, setAdminSnapshot] = useState<AdminDashboardSnapshot | null>(null);
  const [appSettings, setAppSettings] = useState<AppSettings | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [liveCommunityEvent, setLiveCommunityEvent] = useState<LiveCommunityEvent | null>(null);
  const [leaderboardVersion, setLeaderboardVersion] = useState(0);
  const [focusAdminSearchTrigger, setFocusAdminSearchTrigger] = useState(0);
  const [initialStudentChatId, setInitialStudentChatId] = useState<number | null>(
    () => initialUrlTarget.studentId
  );
  const [initialAnnouncementId, setInitialAnnouncementId] = useState<number | null>(
    () => initialUrlTarget.announcementId
  );
  const [initialCommunityTarget, setInitialCommunityTarget] = useState<CommunityNavTarget | null>(
    () =>
      initialUrlTarget.communityTarget
        ? { seq: 1, ...initialUrlTarget.communityTarget }
        : null
  );
  const [initialNotificationTarget, setInitialNotificationTarget] =
    useState<InitialNotificationTarget | null>(() =>
      initialUrlTarget.notificationId || initialUrlTarget.notificationFallback
        ? {
            seq: 1,
            id: initialUrlTarget.notificationId,
            fallback: initialUrlTarget.notificationFallback,
          }
        : null
    );
  const notifNavSeqRef = useRef(1);
  const communityNavSeqRef = useRef(1);
  const wsRef = useRef<WebSocket | null>(null);
  const wsEventSeqRef = useRef(0);
  const wsHasConnectedOnceRef = useRef(false);
  const promptedFirstLoginUserIdsRef = useRef<Set<number>>(new Set());
  const userRef = useRef<User | null>(null);
  const explicitSignOutRef = useRef(false);
  const firebaseResumeInFlightRef = useRef<Promise<User | null> | null>(null);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  const isPrivileged = Boolean(user && (user.role === 'teacher' || user.isAdmin));

  const fetchPublicSettings = useCallback(async () => {
    try {
      const data = await apiFetch<{ settings: AppSettings }>('/api/settings/public');
      if (data?.settings) {
        const sanitized = sanitizeHeroSlidesList(data.settings.heroSlides);
        if (sanitized.length === 0) {
          const cloudSlides = await fetchCloudHeroBanners().catch(() => null);
          if (cloudSlides && cloudSlides.length > 0) {
            saveLocalHeroSlides(cloudSlides);
            broadcastHeroBannersUpdated(cloudSlides);
            setAppSettings({ ...data.settings, heroSlides: cloudSlides });
            return;
          }
        }
        setAppSettings(data.settings);
      }
    } catch {
      // ignore transient settings fetch errors
    }
  }, []);

  useEffect(() => {
    void fetchPublicSettings();
  }, [fetchPublicSettings]);

  // Keep global video curation (deletions & custom order) synced app-wide across Firestore, IndexedDB, & tabs
  useEffect(() => {
    return ensureGlobalVideoCurationSync({ allowAdminReconcile: isPrivileged });
  }, [isPrivileged]);

  // Real-time local-first hero banner synchronization across devices & tabs
  useEffect(() => {
    const unsubBanners = subscribeLocalHeroBanners((slides) => {
      if (!Array.isArray(slides) || slides.length === 0) return;
      setAppSettings((prev) =>
        prev
          ? { ...prev, heroSlides: slides }
          : {
              allowStudentRegistration: true,
              communityEnabled: true,
              communityPostingEnabled: true,
              aiTutorEnabled: true,
              defaultLanguage: 'en',
              maintenanceMessage: '',
              heroSlides: slides,
            }
      );
    });
    return () => unsubBanners();
  }, []);

  const fetchAdminDashboard = useCallback(async () => {
    if (!isPrivileged) return;
    try {
      const data = await apiFetch<AdminDashboardSnapshot>('/api/admin/dashboard');
      setAdminSnapshot(data);
    } catch (err) {
      console.error('[App] fetchAdminDashboard error:', err);
    }
  }, [isPrivileged]);

  useEffect(() => {
    if (!isPrivileged || wsConnected) return;
    void fetchAdminDashboard();
    const timer = setInterval(() => {
      void fetchAdminDashboard();
    }, 20000);
    return () => clearInterval(timer);
  }, [isPrivileged, wsConnected, fetchAdminDashboard]);

  const fetchChapters = useCallback(async () => {
    try {
      const data = await apiFetch<{
        chapters?: Chapter[];
        generalCount?: number;
        chapterSectionQaCount?: number;
      }>(`/api/chapters?lang=${language}`);
      if (Array.isArray(data?.chapters)) {
        setChapters(data.chapters);
      }
      if (typeof data?.generalCount === 'number') {
        setGeneralCount(data.generalCount);
      }
      if (typeof data?.chapterSectionQaCount === 'number') {
        setChapterSectionQaCount(data.chapterSectionQaCount);
      }
    } catch {
      // ignore transient chapter fetch errors
    }
  }, [language]);

  const fetchAnnouncements = useCallback(async () => {
    try {
      const data = await apiFetch<{ announcements?: Announcement[] }>(
        '/api/announcements'
      );
      if (Array.isArray(data?.announcements)) {
        setAnnouncements(data.announcements);
      }
    } catch {
      // ignore transient announcement fetch errors
    }
  }, []);

  const notifsFetchInFlightRef = useRef<Promise<void> | null>(null);
  const notifsFetchQueuedRef = useRef(false);

  const reconcileNotifications = useCallback(
    (nextNotifications: NotificationItem[]) => {
      setNotifications((prev) => {
        if (prev.length === nextNotifications.length) {
          let allSame = true;
          for (let i = 0; i < prev.length; i += 1) {
            const a = prev[i];
            const b = nextNotifications[i];
            if (
              a.id !== b.id ||
              a.is_read !== b.is_read ||
              a.title !== b.title ||
              a.body !== b.body ||
              a.full_body !== b.full_body ||
              a.created_at !== b.created_at
            ) {
              allSame = false;
              break;
            }
          }
          if (allSame) return prev;
        }
        const prevById = new Map<number, NotificationItem>();
        for (const item of prev) {
          prevById.set(item.id, item);
        }
        return nextNotifications.map((next) => {
          const old = prevById.get(next.id);
          if (
            old &&
            old.is_read === next.is_read &&
            old.title === next.title &&
            old.body === next.body &&
            old.full_body === next.full_body &&
            old.created_at === next.created_at
          ) {
            return old;
          }
          return next;
        });
      });
    },
    []
  );

  // Instant IndexedDB hydration for notifications (`grade9hub_datasync_v2`) before network completes
  useEffect(() => {
    const uid = user?.id;
    if (!uid) return;
    let active = true;
    void loadCachedNotifications(uid).then((cached) => {
      if (!active || !cached) return;
      reconcileNotifications(cached.notifications);
      setUnreadCount(cached.unreadCount);
      syncAppUnreadBadge(cached.unreadCount);
    });
    return () => {
      active = false;
    };
  }, [user?.id, reconcileNotifications]);

  // Keep PWA app icon badge synchronized with unread notification count
  useEffect(() => {
    syncAppUnreadBadge(unreadCount);
  }, [unreadCount]);

  const fetchNotifications = useCallback(async () => {
    if (notifsFetchInFlightRef.current) {
      notifsFetchQueuedRef.current = true;
      return notifsFetchInFlightRef.current;
    }

    const runFetch = async () => {
      try {
        const data = await apiFetch<{
          notifications?: NotificationItem[];
          unreadCount?: number;
        }>('/api/notifications');
        if (!Array.isArray(data?.notifications)) {
          return;
        }
        const nextNotifications = data.notifications;
        const nextUnread =
          typeof data.unreadCount === 'number'
            ? data.unreadCount
            : nextNotifications.filter((n) => n.is_read === 0).length;
        reconcileNotifications(nextNotifications);
        setUnreadCount(nextUnread);

        const activeUser = userRef.current;
        if (activeUser) {
          void saveCachedNotifications(activeUser.id, nextNotifications, nextUnread);
        }

        if (activeUser && nextNotifications.length > 0) {
          const lastKey = `grade9hub_last_notif_${activeUser.id}`;
          try {
            const stored = window.localStorage.getItem(lastKey);
            let maxId = 0;
            for (const n of nextNotifications) {
              if (n.id > maxId) maxId = n.id;
            }
            if (stored === null) {
              window.localStorage.setItem(lastKey, String(maxId));
            } else {
              const prevId = Number(stored) || 0;
              if (maxId > prevId) {
                window.localStorage.setItem(lastKey, String(maxId));
                const newUnread = nextNotifications
                  .filter((n) => n.id > prevId && n.is_read === 0)
                  .sort((a, b) => b.id - a.id);
                if (newUnread.length > 0 && activeUser.notifications_enabled !== false) {
                  const latest = newUnread[0];
                  let annIdFromLink: number | null = null;
                  if (latest.link_url) {
                    try {
                      const parsedLink = new URL(latest.link_url, window.location.origin);
                      annIdFromLink = parsePositiveInt(parsedLink.searchParams.get('announcementId'));
                    } catch {
                      annIdFromLink = null;
                    }
                  }
                  const canonicalTag = normalizeCanonicalNotificationTag({
                    notificationId: latest.id,
                    announcementId: annIdFromLink,
                  });
                  void showDeviceScreenNotification(latest.title, latest.body, {
                    tag: canonicalTag,
                    notificationId: latest.id,
                    announcementId: annIdFromLink,
                    tab: latest.link_tab || 'notifications',
                    url:
                      latest.link_url ||
                      `/?tab=${encodeURIComponent(latest.link_tab || 'notifications')}&notificationId=${latest.id}`,
                    lang: language,
                    dir: language === 'en' ? 'ltr' : 'rtl',
                    createdAtMs: Date.parse(latest.created_at) || undefined,
                    data: {
                      notificationId: latest.id,
                      announcementId: annIdFromLink || undefined,
                      fullBody: latest.full_body || latest.message || latest.body,
                      category: latest.category,
                      attachmentName: latest.attachment_name || undefined,
                      authorName: latest.author_name || undefined,
                      createdAtIso: latest.created_at,
                    },
                  });
                }
              }
            }
          } catch {
            // ignore storage errors
          }
        }
      } catch {
        // ignore transient notification fetch errors
      }
    };

    const promise = runFetch().finally(() => {
      notifsFetchInFlightRef.current = null;
      if (notifsFetchQueuedRef.current) {
        notifsFetchQueuedRef.current = false;
        void fetchNotifications();
      }
    });
    notifsFetchInFlightRef.current = promise;
    return promise;
  }, [reconcileNotifications, language]);

  const handleForegroundPush = useCallback(
    (payload: ForegroundFcmPayload) => {
      const canonicalTag = normalizeCanonicalNotificationTag({
        tag: payload.tag,
        notificationId: payload.notificationId,
        announcementId: payload.announcementId,
        dmPeerId: payload.peerId,
      });
      if (typeof payload.unreadCount === 'number') {
        syncAppUnreadBadge(payload.unreadCount);
      }
      const activeUser = userRef.current;
      if (activeUser && activeUser.notifications_enabled !== false) {
        void showDeviceScreenNotification(payload.title, payload.body, {
          tag: canonicalTag,
          notificationId: payload.notificationId,
          announcementId: payload.announcementId,
          dmPeerId: payload.peerId,
          tab: payload.tab || 'notifications',
          url: payload.url || `/?tab=${encodeURIComponent(payload.tab || 'notifications')}`,
          lang: payload.lang || language,
          dir: payload.dir || ((payload.lang || language) === 'en' ? 'ltr' : 'rtl'),
          createdAtMs: payload.createdAtMs,
          dispatchedAtMs: payload.dispatchedAtMs,
          data: {
            ...payload.data,
            notificationId: payload.notificationId,
            announcementId: payload.announcementId,
            peerId: payload.peerId,
            category: payload.category,
            fullBody: payload.data?.fullBody || payload.body,
          },
        });
      }
      if (activeUser) {
        void fetchNotifications().catch(() => {});
        if (payload.announcementId || payload.category === 'announcement') {
          void fetchAnnouncements().catch(() => {});
        }
      }
    },
    [fetchNotifications, fetchAnnouncements, language]
  );

  const push = usePushNotifications({
    isAuthenticated: Boolean(user),
    userNotificationsEnabled: user ? user.notifications_enabled !== false : true,
    language,
    userId: user?.id ?? null,
    userRole: isPrivileged ? 'teacher' : 'student',
    onForegroundPush: handleForegroundPush,
  });

  const hydrateDashboard = useCallback(async () => {
    await Promise.all([
      fetchChapters(),
      fetchAnnouncements(),
      fetchNotifications(),
    ]);
  }, [fetchChapters, fetchAnnouncements, fetchNotifications]);

  const syncCloudSchoolMirrorNow = useCallback(async (targetEmail: string) => {
    try {
      const fbUser = auth.currentUser;
      if (!isVerifiedCloudIdentityUser(fbUser)) {
        return;
      }
      const fbEmail = (fbUser.email || '').trim().toLowerCase();
      const targetNorm = targetEmail.trim().toLowerCase();
      if (!fbEmail || (targetNorm && fbEmail !== targetNorm && fbEmail !== MAIN_ADMIN_EMAIL)) {
        return;
      }

      await reconcileAndPurgeRevokedCloudDocs().catch(() => {});
      const [cloudAccounts, cloudUsers] = await Promise.all([
        pullAllSchoolAccountsAsAdmin(),
        fetchCloudRegisteredUsersAsAdmin(),
      ]);

      const syncRes = await apiFetch<{
        restoredCount?: number;
        localAccounts: SchoolAccountMirrorRow[];
        allAccountsSnapshot?: CloudRegisteredAccount[];
      }>('/api/admin/cloud-sync', {
        method: 'POST',
        body: JSON.stringify({ cloudAccounts, cloudUsers }),
      });

      if (syncRes.localAccounts?.length) {
        await pushSchoolAccountsAsAdmin(syncRes.localAccounts);
      }

      const mergedByEmail = new Map<string, CloudRegisteredAccount>();
      for (const cu of cloudUsers) {
        const em = (cu.email || '').trim().toLowerCase();
        if (em) mergedByEmail.set(em, { ...cu, email: em });
      }
      for (const sa of syncRes.allAccountsSnapshot || []) {
        const em = (sa.email || '').trim().toLowerCase();
        if (!em) continue;
        const prev = mergedByEmail.get(em);
        if (prev) {
          mergedByEmail.set(em, {
            ...sa,
            uid: prev.uid || sa.uid,
            accountKey: prev.accountKey || sa.accountKey,
            numericId: sa.numericId || prev.numericId,
            avatarUrl: sa.avatarUrl || prev.avatarUrl,
            bio: sa.bio || prev.bio,
            grade: sa.grade || prev.grade,
            birthday: sa.birthday || prev.birthday,
            totalPoints: Math.max(prev.totalPoints || 0, sa.totalPoints || 0),
            quizPoints: Math.max(prev.quizPoints || 0, sa.quizPoints || 0),
            activityPoints: Math.max(prev.activityPoints || 0, sa.activityPoints || 0),
            quizzesCompleted: Math.max(prev.quizzesCompleted || 0, sa.quizzesCompleted || 0),
            correctAnswers: Math.max(prev.correctAnswers || 0, sa.correctAnswers || 0),
            questionsAnswered: Math.max(prev.questionsAnswered || 0, sa.questionsAnswered || 0),
            avgScorePercent: Math.max(prev.avgScorePercent || 0, sa.avgScorePercent || 0),
            bestScorePercent: Math.max(prev.bestScorePercent || 0, sa.bestScorePercent || 0),
            fairScore: Math.max(prev.fairScore || 0, sa.fairScore || 0),
            activityScore: Math.max(prev.activityScore || 0, sa.activityScore || 0),
          });
        } else {
          mergedByEmail.set(em, { ...sa, email: em });
        }
      }

      const summary = await reconcileAndBackfillAllAccountsAsAdmin(
        Array.from(mergedByEmail.values()),
        true
      );
      const backfilledCount =
        summary.usersCreated + summary.usersUpdated + summary.leaderboardSynced + summary.peersSynced;

      if ((syncRes.restoredCount || 0) > 0 || backfilledCount > 0) {
        void fetchAdminDashboard();
        setLeaderboardVersion((v) => v + 1);
      }
    } catch (err) {
      console.error('[App] syncCloudSchoolMirrorNow error:', err);
    }
  }, [fetchAdminDashboard]);

  const syncAdminVaultsNow = useCallback(async (targetEmail: string) => {
    try {
      const payload = await apiFetch<unknown>('/api/admin/backups/export');
      await syncAdminVaultWithStoredKey(targetEmail, payload);
      const token = getStoredSessionToken();
      if (token) {
        await syncSessionBoundVault(targetEmail, token, payload);
      }
    } catch {
      // ignore transient errors
    }
    void syncCloudSchoolMirrorNow(targetEmail);
  }, [syncCloudSchoolMirrorNow]);

  const vaultDirtyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resumeFirebaseSignedInUser = useCallback(async (fbUser: FirebaseUser): Promise<User | null> => {
    if (!isVerifiedCloudIdentityUser(fbUser) || explicitSignOutRef.current) {
      return null;
    }
    if ((fbUser.email || '').trim().toLowerCase() === MAIN_ADMIN_EMAIL && !fbUser.emailVerified) {
      return null;
    }
    if (firebaseResumeInFlightRef.current) {
      return firebaseResumeInFlightRef.current;
    }

    const promise = (async (): Promise<User | null> => {
      try {
        const idToken = await fbUser.getIdToken();
        const { profile, attempts } = await pullCloudUserProfile(fbUser.uid).catch(() => ({
          profile: null,
          attempts: [],
        }));
        const fbLogin = await apiFetch<{
          user: User;
          sessionToken?: string;
        }>('/api/auth/firebase-login', {
          method: 'POST',
          body: JSON.stringify({
            idToken,
            cloudProfile: profile,
            cloudAttempts: attempts,
          }),
        });
        if (fbLogin.user && !explicitSignOutRef.current) {
          if (fbLogin.sessionToken) setStoredSessionToken(fbLogin.sessionToken);
          setStoredCachedUser(fbLogin.user);
          return fbLogin.user;
        }
        return null;
      } catch {
        return null;
      } finally {
        firebaseResumeInFlightRef.current = null;
      }
    })();

    firebaseResumeInFlightRef.current = promise;
    return promise;
  }, []);

  // Initial auth check + silent restart retry + automatic session recovery + Firebase onAuthStateChanged persistence
  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const splashTimer = setTimeout(() => setShowSplash(false), 750);

    const unsubscribeAuth = onAuthStateChanged(auth, (fbUser) => {
      if (cancelled || explicitSignOutRef.current) return;
      if (isVerifiedCloudIdentityUser(fbUser) && !userRef.current) {
        void resumeFirebaseSignedInUser(fbUser).then((restoredUser) => {
          if (!cancelled && restoredUser && !explicitSignOutRef.current) {
            setUser(restoredUser);
            setAuthChecked(true);
          }
        });
      }
    });

    const checkAuth = async (attempt = 0) => {
      try {
        const res = await apiFetch<{
          user: User | null;
          dbEmpty?: boolean;
          needsPassportRestore?: boolean;
          sessionRevoked?: boolean;
          sessionToken?: string;
        }>('/api/auth/me');

        if (cancelled) return;

        if (res.user) {
          if (res.sessionToken) setStoredSessionToken(res.sessionToken);
          setStoredCachedUser(res.user);
          setUser(res.user);
          setAuthChecked(true);
          return;
        }

        if (res.sessionRevoked) {
          clearStoredSessionToken();
          clearStoredCachedUser();
          try {
            window.sessionStorage.setItem(SESSION_NOTICE_KEY, 'account_deleted');
          } catch {
            // ignore storage errors
          }
          if (!cancelled) {
            setSessionNotice('account_deleted');
            setUser(null);
            setAuthChecked(true);
          }
          return;
        }

        const storedToken = getStoredSessionToken();
        const cachedUser = getStoredCachedUser<User>();
        const activePassport = storedToken
          ? await getActivePassport(cachedUser?.email)
          : null;

        if (storedToken && (res.dbEmpty || res.needsPassportRestore || Boolean(activePassport))) {
          // 1. If browser holds full admin recovery vault, restore entire school database + session
          if (res.dbEmpty || res.needsPassportRestore) {
            const decryptedBackup = await decryptAdminVaultForAutoResume(storedToken);
            if (decryptedBackup && !cancelled) {
              try {
                const recovered = await apiFetch<{
                  user: User;
                  sessionToken?: string;
                }>('/api/auth/auto-restore-session', {
                  method: 'POST',
                  body: JSON.stringify({
                    sessionToken: storedToken,
                    backup: decryptedBackup,
                  }),
                });
                if (!cancelled && recovered.user) {
                  if (recovered.sessionToken) setStoredSessionToken(recovered.sessionToken);
                  setStoredCachedUser(recovered.user);
                  setUser(recovered.user);
                  setAuthChecked(true);
                  void syncAdminVaultsNow(recovered.user.email);
                  return;
                }
              } catch {
                // fall through to universal user passport restore
              }
            }
          }

          // 2. Universal per-user passport auto-recovery (works for students, teachers, and admin)
          const passportRestored = await tryRestoreActiveSessionPassport();
          if (!cancelled && passportRestored?.user) {
            const restoredUser = passportRestored.user as User;
            if (passportRestored.sessionToken) {
              setStoredSessionToken(passportRestored.sessionToken);
            }
            setStoredCachedUser(restoredUser);
            setUser(restoredUser);
            setAuthChecked(true);
            return;
          }

          // Preserve token on dbEmpty / needsPassportRestore so sessions can resume seamlessly
          if (!cancelled) {
            setUser(null);
            setAuthChecked(true);
          }
          return;
        }

        // 3. If Firebase Google session is active on this browser, silently resume/restore
        try {
          await auth.authStateReady?.();
        } catch {
          // ignore authStateReady error
        }
        const currentFbUser = auth.currentUser;
        if (isVerifiedCloudIdentityUser(currentFbUser) && !cancelled) {
          const restoredFbUser = await resumeFirebaseSignedInUser(currentFbUser);
          if (!cancelled && restoredFbUser) {
            setUser(restoredFbUser);
            setAuthChecked(true);
            return;
          }
        }

        if (!res.dbEmpty && !res.needsPassportRestore && !activePassport) {
          clearStoredSessionToken();
          clearStoredCachedUser();
        }
        if (!cancelled) {
          setUser(null);
          setAuthChecked(true);
        }
      } catch (err) {
        if (cancelled) return;
        const isNotFound = err instanceof ApiError && err.status === 404;
        const cachedUser = getStoredCachedUser<User>();
        const storedToken = getStoredSessionToken();
        if (cachedUser && storedToken) {
          setUser(cachedUser);
          setAuthChecked(true);
          if (!isNotFound && !isStaticHostMode() && attempt < 5) {
            const delayMs = Math.min(2500 * (attempt + 1), 12000);
            retryTimer = setTimeout(() => {
              void checkAuth(attempt + 1);
            }, delayMs);
          }
        } else {
          setUser(null);
          setAuthChecked(true);
        }
      }
    };

    void checkAuth(0);

    return () => {
      cancelled = true;
      unsubscribeAuth();
      if (retryTimer) clearTimeout(retryTimer);
      clearTimeout(splashTimer);
    };
  }, [syncAdminVaultsNow, resumeFirebaseSignedInUser]);

  useEffect(() => {
    if (!user) return;
    void hydrateDashboard();
    if (isPrivileged) {
      void fetchAdminDashboard();
    }
    const interval = setInterval(() => {
      void fetchNotifications();
    }, 20000);
    return () => clearInterval(interval);
  }, [user, isPrivileged, hydrateDashboard, fetchNotifications, fetchAdminDashboard]);

  // Local-first Global Consistency Checker (IndexedDB boot hydrate, delta producers, focus/visibility/online + 5-min sync)
  useEffect(() => {
    if (!user) return;
    const stopConsistencyChecker = startGlobalConsistencyChecker(user);

    const handleCompUpdated = () => {
      setLeaderboardVersion((v) => v + 1);
      if (isPrivileged) {
        void fetchAdminDashboard();
      }
    };

    window.addEventListener(COMPETITION_UPDATED_EVENT, handleCompUpdated);
    return () => {
      stopConsistencyChecker();
      window.removeEventListener(COMPETITION_UPDATED_EVENT, handleCompUpdated);
    };
  }, [user?.id, isPrivileged, fetchAdminDashboard]);

  // Silently keep encrypted Admin Recovery Vaults fresh in IndexedDB across Remember Me sessions
  useEffect(() => {
    if (!user || !isPrivileged) return;

    const initialTimer = setTimeout(() => {
      void syncAdminVaultsNow(user.email);
    }, 1500);
    const periodicTimer = setInterval(() => {
      void syncAdminVaultsNow(user.email);
    }, 120000);

    return () => {
      clearTimeout(initialTimer);
      clearInterval(periodicTimer);
      if (vaultDirtyTimerRef.current) {
        clearTimeout(vaultDirtyTimerRef.current);
        vaultDirtyTimerRef.current = null;
      }
    };
  }, [user?.id, user?.email, isPrivileged, syncAdminVaultsNow]);

  // Keep authenticated Firebase Cloud profile, student competition stats, & school accounts synchronized monotonically
  useEffect(() => {
    if (!user) return;
    const unsub = onAuthStateChanged(auth, (fbUser) => {
      if (
        !isTrustedCloudAuthUser(fbUser) ||
        (fbUser.email || '').trim().toLowerCase() !== user.email.trim().toLowerCase()
      ) {
        return;
      }
      if ((user.role === 'teacher' || user.isAdmin) && !fbUser.emailVerified) {
        return;
      }
      void (async () => {
        try {
          if (user.role === 'student' && !user.isAdmin) {
            const localSynced = await syncUserStatsHybrid(user, {
              flushPending: true,
              reason: 'firebase-auth-sync',
            });
            await syncCurrentUserToFirestore(user, localSynced?.snapshot?.myStats).catch(() => {});
          } else {
            await syncCurrentUserToFirestore(user).catch(() => {});
          }
          await flushPendingMutationsWithBackoff(user).catch(() => {});
        } catch {
          // non-fatal cloud profile sync
        }
        if (isPrivileged) {
          void syncCloudSchoolMirrorNow(user.email);
        }
      })();
    });
    return () => unsub();
  }, [user?.id, user?.email, user?.role, user?.isAdmin, isPrivileged, syncCloudSchoolMirrorNow]);

  // Real-time WebSocket for student presence & live Admin Dashboard rankings
  useEffect(() => {
    if (!user || isStaticHostMode()) {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      setWsConnected(false);
      return;
    }

    let cancelled = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (cancelled || isStaticHostMode()) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const token = getStoredSessionToken();
      const wsUrl = `${protocol}//${window.location.host}/ws${
        token ? `?token=${encodeURIComponent(token)}` : ''
      }`;

      let ws: WebSocket;
      try {
        if (typeof WebSocket === 'undefined') {
          setWsConnected(false);
          return;
        }
        ws = new WebSocket(wsUrl);
      } catch {
        setWsConnected(false);
        return;
      }
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled) {
          ws.close();
          return;
        }
        const isReconnect = wsHasConnectedOnceRef.current;
        wsHasConnectedOnceRef.current = true;
        setWsConnected(true);
        ws.send(JSON.stringify({ type: 'presence:section', section: activeTab }));
        if (isReconnect) {
          const currentUser = userRef.current;
          const privilegedNow = Boolean(
            currentUser && (currentUser.role === 'teacher' || currentUser.isAdmin)
          );
          void fetchEffectiveVideoCuration({ allowAdminReconcile: privilegedNow }).catch(() => {});
          void fetchAnnouncements();
          void fetchNotifications();
          if (currentUser) {
            void runConsistencyCheckNow(currentUser, 'online').catch(() => {});
          }
        }
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as {
            type?: string;
            payload?: unknown;
          };
          if (msg.type === 'auth:force_logout') {
            const reason =
              (msg.payload as { reason?: string } | undefined)?.reason || 'account_deleted';
            void resetClientAuthState(false, reason);
          } else if (msg.type === 'admin:dashboard' && msg.payload) {
            setAdminSnapshot(msg.payload as AdminDashboardSnapshot);
          } else if (msg.type === 'admin:users_updated') {
            wsEventSeqRef.current += 1;
            setLiveCommunityEvent({
              seq: wsEventSeqRef.current,
              type: 'admin:users_updated',
              payload: msg.payload,
            });
            if (isPrivileged) {
              void fetchAdminDashboard();
            }
          } else if (msg.type === 'announcement:created') {
            void fetchAnnouncements();
            void fetchNotifications();
            const p = (msg.payload || {}) as {
              id?: number;
              title?: string;
              content?: string;
              type?: 'announcement' | 'material';
              created_by?: number;
              tag?: string;
              createdAtMs?: number;
              created_at?: string;
            };
            const activeUser = userRef.current;
            if (
              activeUser &&
              activeUser.notifications_enabled !== false &&
              p.created_by !== activeUser.id &&
              p.title
            ) {
              const notifTitle =
                p.type === 'material'
                  ? `New Study Material: ${p.title}`
                  : `Announcement: ${p.title}`;
              const canonicalTag = normalizeCanonicalNotificationTag({
                tag: p.tag,
                announcementId: p.id,
              });
              void showDeviceScreenNotification(notifTitle, (p.content || '').slice(0, 140), {
                tag: canonicalTag,
                announcementId: p.id,
                tab: 'home',
                url: p.id ? `/?tab=home&announcementId=${p.id}` : '/?tab=home',
                createdAtMs: p.createdAtMs || (p.created_at ? Date.parse(p.created_at) : undefined),
                data: {
                  announcementId: p.id,
                  fullBody: p.content || '',
                  category: p.type || 'announcement',
                },
              });
            }
          } else if (msg.type === 'announcement:deleted') {
            void fetchAnnouncements();
            void fetchNotifications();
          } else if (msg.type === 'notification:new') {
            void fetchNotifications();
            const p = (msg.payload || {}) as {
              id?: number;
              notificationId?: number;
              announcementId?: number;
              peerId?: number;
              title?: string;
              body?: string;
              fullBody?: string;
              category?: string;
              linkTab?: string;
              linkUrl?: string;
              createdBy?: number;
              tag?: string;
              createdAtMs?: number;
            };
            const activeUser = userRef.current;
            if (
              activeUser &&
              activeUser.notifications_enabled !== false &&
              p.createdBy !== activeUser.id &&
              p.title
            ) {
              const resolvedNotifId = p.notificationId ?? p.id;
              const canonicalTag = normalizeCanonicalNotificationTag({
                tag: p.tag,
                notificationId: resolvedNotifId,
                announcementId: p.announcementId,
                dmPeerId: p.peerId,
              });
              void showDeviceScreenNotification(p.title, (p.body || '').slice(0, 140), {
                tag: canonicalTag,
                notificationId: resolvedNotifId,
                announcementId: p.announcementId,
                dmPeerId: p.peerId,
                tab: p.linkTab || 'notifications',
                url:
                  p.linkUrl ||
                  (resolvedNotifId
                    ? `/?tab=${encodeURIComponent(p.linkTab || 'notifications')}&notificationId=${resolvedNotifId}`
                    : `/?tab=${encodeURIComponent(p.linkTab || 'notifications')}`),
                lang: language,
                dir: language === 'en' ? 'ltr' : 'rtl',
                createdAtMs: p.createdAtMs,
                data: {
                  notificationId: resolvedNotifId,
                  announcementId: p.announcementId,
                  peerId: p.peerId,
                  fullBody: p.fullBody || p.body || '',
                  category: p.category,
                },
              });
            }
          } else if (msg.type === 'admin:vault_dirty' && isPrivileged && user?.email) {
            if (vaultDirtyTimerRef.current) {
              clearTimeout(vaultDirtyTimerRef.current);
            }
            const targetEmail = user.email;
            vaultDirtyTimerRef.current = setTimeout(() => {
              vaultDirtyTimerRef.current = null;
              void syncAdminVaultsNow(targetEmail);
            }, 1500);
          } else if (
            msg.type &&
            (msg.type.startsWith('community:') ||
              msg.type.startsWith('teacher:') ||
              msg.type === 'admin:community_event' ||
              msg.type === 'videos:curation')
          ) {
            if (msg.type === 'community:restriction' && msg.payload) {
              const p = msg.payload as { isRestricted?: boolean; restrictionReason?: string };
              setUser((prev) =>
                prev
                  ? {
                      ...prev,
                      isRestricted: Boolean(p.isRestricted),
                      restrictionReason: p.restrictionReason || '',
                    }
                  : prev
              );
            }
            if (msg.type === 'community:presence' && msg.payload) {
              const p = msg.payload as {
                userId?: number;
                online?: boolean;
                deleted?: boolean;
                name?: string;
                grade?: string;
                avatar_url?: string;
                bio?: string;
                lastActiveAt?: string;
              };
              if (p.userId) {
                if (p.deleted) {
                  void purgeDeletedAccountsFromLocalCache({
                    viewerUserId: user?.id || 0,
                    userIds: [p.userId],
                  });
                } else {
                  void applyPeerProfileDeltaToLocalCache(user?.id || 0, {
                    userId: p.userId,
                    online: p.online,
                    name: p.name,
                    grade: p.grade,
                    avatar_url: p.avatar_url,
                    bio: p.bio,
                    lastActiveAt: p.lastActiveAt,
                  });
                }
              }
            }
            if (msg.type === 'videos:curation' && msg.payload) {
              const incomingCuration = sanitizeVideoCuration(msg.payload);
              const mergedCuration = pickNewerVideoCuration(
                readCachedVideoCuration(),
                incomingCuration
              );
              broadcastVideoCurationUpdated(mergedCuration);
            }
            wsEventSeqRef.current += 1;
            setLiveCommunityEvent({
              seq: wsEventSeqRef.current,
              type: msg.type,
              payload: msg.payload,
            });
          } else if (msg.type === 'leaderboard:update') {
            const p = msg.payload as { userId?: number; deleted?: boolean } | undefined;
            if (p?.deleted && p.userId) {
              void purgeDeletedAccountsFromLocalCache({
                viewerUserId: user?.id || 0,
                userIds: [p.userId],
              });
            }
            setLeaderboardVersion((v) => v + 1);
            wsEventSeqRef.current += 1;
            setLiveCommunityEvent({
              seq: wsEventSeqRef.current,
              type: msg.type,
              payload: msg.payload,
            });
          } else if (msg.type === 'app:settings' && msg.payload) {
            const nextSettings = msg.payload as AppSettings;
            const nextSlides = sanitizeHeroSlidesList(nextSettings.heroSlides);
            if (nextSlides.length > 0) {
              saveLocalHeroSlides(nextSlides);
              broadcastHeroBannersUpdated(nextSlides);
            }
            setAppSettings(nextSettings);
          }
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        setWsConnected(false);
        if (!cancelled) {
          reconnectTimer = setTimeout(connect, 3500);
        }
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connect();

    return () => {
      cancelled = true;
      wsHasConnectedOnceRef.current = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      setWsConnected(false);
    };
  }, [user?.id]);

  // Notify server of active educational tab when navigating
  useEffect(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'presence:section', section: activeTab }));
    }
  }, [activeTab]);

  // Keep student live online presence active via WS heartbeat + HTTP heartbeat fallback & offline beacon
  useEffect(() => {
    if (!user) return;
    const currentSection = activeTab;

    const sendPresenceHeartbeat = () => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'presence:heartbeat', section: currentSection }));
        return;
      }
      void apiFetch('/api/presence/heartbeat', {
        method: 'POST',
        body: JSON.stringify({ section: currentSection }),
      }).catch(() => {});
    };

    const sendOfflineSignal = () => {
      try {
        const token = getStoredSessionToken();
        if (
          !isStaticHostMode() &&
          typeof navigator !== 'undefined' &&
          typeof navigator.sendBeacon === 'function'
        ) {
          const blob = new Blob([JSON.stringify({ token: token || undefined })], {
            type: 'application/json',
          });
          navigator.sendBeacon('/api/presence/offline', blob);
        } else {
          void apiFetch('/api/presence/offline', {
            method: 'POST',
            keepalive: true,
            body: JSON.stringify({ token: token || undefined }),
          }).catch(() => {});
        }
      } catch {
        // ignore unload errors
      }
    };

    const handleVisibility = () => {
      if (!document.hidden) {
        sendPresenceHeartbeat();
      }
    };

    sendPresenceHeartbeat();
    const timer = setInterval(sendPresenceHeartbeat, 20000);
    window.addEventListener('online', sendPresenceHeartbeat);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('beforeunload', sendOfflineSignal);
    window.addEventListener('pagehide', sendOfflineSignal);

    return () => {
      clearInterval(timer);
      window.removeEventListener('online', sendPresenceHeartbeat);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('beforeunload', sendOfflineSignal);
      window.removeEventListener('pagehide', sendOfflineSignal);
    };
  }, [user?.id, activeTab]);

  const saveNotificationChoice = useCallback(
    async (targetUserId: number, choice: 'allowed' | 'denied') => {
      const localPromptKey = `grade9hub_notif_prompt_${targetUserId}`;
      try {
        window.localStorage.setItem(localPromptKey, choice);
      } catch {
        // ignore storage errors
      }
      try {
        const res = await apiFetch<{ user: User }>('/api/notifications/permission-choice', {
          method: 'POST',
          body: JSON.stringify({ choice }),
        });
        setUser((prev) => (prev && prev.id === targetUserId ? res.user : prev));
      } catch {
        setUser((prev) =>
          prev && prev.id === targetUserId
            ? {
                ...prev,
                notif_prompt_status: choice,
                notifications_enabled: choice === 'allowed',
              }
            : prev
        );
      }
    },
    []
  );

  // Prompt once via user-gesture modal on first login, and silently sync already-granted push subscriptions
  useEffect(() => {
    if (!user) {
      setShowNotifPrompt(false);
      setShowNotifBanner(false);
      return;
    }

    const localPromptKey = `grade9hub_notif_prompt_${user.id}`;
    const localBannerClosedKey = `grade9hub_notif_banner_closed_${user.id}`;
    let localChoice: string | null = null;
    let bannerClosed = false;
    try {
      localChoice = window.localStorage.getItem(localPromptKey);
      bannerClosed = window.localStorage.getItem(localBannerClosedKey) === '1';
    } catch {
      localChoice = null;
      bannerClosed = false;
    }

    const { supported: hasNotificationApi, permission: browserPerm } = getSafeNotificationState();

    const alreadyAnswered = Boolean(user.notif_prompt_status) || Boolean(localChoice);
    if (alreadyAnswered) {
      setShowNotifPrompt(false);
      if (
        (user.notif_prompt_status === 'allowed' || localChoice === 'allowed') &&
        user.notifications_enabled !== false &&
        hasNotificationApi &&
        browserPerm === 'granted'
      ) {
        setShowNotifBanner(false);
        if (!push.isSubscribed) {
          void push.subscribe({ silentError: true });
        }
      } else if (
        (localChoice === 'dismissed' ||
          (user.notif_prompt_status === 'allowed' && browserPerm === 'default')) &&
        hasNotificationApi &&
        browserPerm === 'default' &&
        !bannerClosed
      ) {
        setShowNotifBanner(true);
      } else {
        setShowNotifBanner(false);
      }
      return;
    }

    if (promptedFirstLoginUserIdsRef.current.has(user.id)) {
      return;
    }
    promptedFirstLoginUserIdsRef.current.add(user.id);

    if (hasNotificationApi && browserPerm === 'granted') {
      setShowNotifBanner(false);
      void (async () => {
        await saveNotificationChoice(user.id, 'allowed');
        await push.subscribe({ silentError: true });
        push.refreshStatus();
      })();
      return;
    }

    if (hasNotificationApi && browserPerm === 'denied') {
      setShowNotifBanner(false);
      void saveNotificationChoice(user.id, 'denied');
      push.refreshStatus();
      return;
    }

    // Show Grade 9 Hub permission dialog so Notification.requestPermission() runs from explicit tap/click
    setShowNotifPrompt(true);
  }, [
    user?.id,
    user?.notif_prompt_status,
    user?.notifications_enabled,
    push.isSubscribed,
    push.subscribe,
    push.refreshStatus,
    saveNotificationChoice,
  ]);

  const handleAllowNotifications = async () => {
    if (!user) return;
    setShowNotifPrompt(false);
    const granted = await push.subscribe({ silentError: true });
    push.refreshStatus();

    if (granted) {
      setShowNotifBanner(false);
      await saveNotificationChoice(user.id, 'allowed');
      return;
    }

    const { permission: browserPerm } = getSafeNotificationState();

    if (browserPerm === 'denied') {
      setShowNotifBanner(false);
      await saveNotificationChoice(user.id, 'denied');
    } else {
      try {
        window.localStorage.setItem(`grade9hub_notif_prompt_${user.id}`, 'dismissed');
      } catch {
        // ignore storage errors
      }
      setShowNotifBanner(true);
    }
  };

  const handleDontAllowNotifications = async () => {
    if (!user) return;
    setShowNotifPrompt(false);
    setShowNotifBanner(false);
    await saveNotificationChoice(user.id, 'denied');
  };

  const handleEnableNotificationsFromBanner = async () => {
    if (!user) return;
    const ok = await push.subscribe();
    push.refreshStatus();
    if (ok) {
      setShowNotifBanner(false);
      await saveNotificationChoice(user.id, 'allowed');
    } else if (getSafeNotificationState().permission === 'denied') {
      setShowNotifBanner(false);
      await saveNotificationChoice(user.id, 'denied');
    }
  };

  const handleDismissNotifBanner = () => {
    setShowNotifBanner(false);
    if (!user) return;
    try {
      window.localStorage.setItem(`grade9hub_notif_banner_closed_${user.id}`, '1');
    } catch {
      // ignore storage errors
    }
  };

  const handleEnablePushFromApp = async () => {
    const ok = await push.subscribe();
    if (ok && user) {
      setShowNotifBanner(false);
      await saveNotificationChoice(user.id, 'allowed');
    }
    return ok;
  };

  const handleDisablePushFromApp = async () => {
    await push.unsubscribe();
    if (user) {
      await saveNotificationChoice(user.id, 'denied');
    }
  };

  const resetClientAuthState = useCallback(
    async (callServerLogout: boolean, revokedReason?: string) => {
      explicitSignOutRef.current = true;
      try {
        if (wsRef.current) {
          wsRef.current.close();
          wsRef.current = null;
        }
        if (callServerLogout) {
          await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
          try {
            window.sessionStorage.removeItem(SESSION_NOTICE_KEY);
          } catch {
            // ignore storage errors
          }
          setSessionNotice(null);
        } else if (revokedReason) {
          const prevUser = userRef.current;
          if (
            prevUser &&
            (revokedReason === 'account_deleted' || revokedReason === 'account_disabled')
          ) {
            void purgeDeletedAccountsFromLocalCache({
              viewerUserId: prevUser.id,
              userIds: [prevUser.id],
              emails: prevUser.email ? [prevUser.email] : [],
            });
          }
          try {
            window.sessionStorage.setItem(SESSION_NOTICE_KEY, revokedReason);
          } catch {
            // ignore storage errors
          }
          setSessionNotice(revokedReason);
        }
        if (callServerLogout) {
          await unregisterFcmToken().catch(() => {});
          await clearCachedNotifications(userRef.current?.id).catch(() => {});
        } else {
          await clearCachedNotifications(userRef.current?.id).catch(() => {});
        }
        await signOutFirebaseCloud();
        clearStoredSessionToken();
        clearStoredCachedUser();
        await clearActiveVaultKey();
        setShowNotifPrompt(false);
        setShowNotifBanner(false);
        setAdminSnapshot(null);
        setNotifications([]);
        setUnreadCount(0);
        syncAppUnreadBadge(0);
        setAnnouncements([]);
        setInitialChapterSelection(null);
        setInitialStudentChatId(null);
        setInitialAnnouncementId(null);
        setInitialCommunityTarget(null);
        setInitialNotificationTarget(null);
        setUser(null);
        setActiveTab('home');
      } finally {
        explicitSignOutRef.current = false;
      }
    },
    []
  );

  // Real-time & focus/visibility/periodic session validation (immediate logout when admin deletes account)
  useEffect(() => {
    if (!user) return;
    let lastCheckedAt = 0;

    const handleRevokedEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ reason?: string }>).detail;
      void resetClientAuthState(false, detail?.reason || 'account_deleted');
    };

    const revalidateSessionNow = async (force = false) => {
      const now = Date.now();
      if (!force && now - lastCheckedAt < 5000) return;
      lastCheckedAt = now;
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      try {
        const fbStatus = await checkCurrentFirebaseAuthStatus();
        if (fbStatus === 'account_disabled' || fbStatus === 'account_deleted') {
          void resetClientAuthState(false, fbStatus);
          return;
        }
        const res = await apiFetch<{
          user: User | null;
          sessionRevoked?: boolean;
          reason?: string;
        }>('/api/auth/me');
        if (!res.user && res.sessionRevoked) {
          void resetClientAuthState(false, res.reason || 'account_deleted');
        }
      } catch {
        // ignore transient network glitches
      }
    };

    const handleVisibility = () => {
      if (!document.hidden) {
        void revalidateSessionNow(false);
      }
    };
    const handleFocusOrOnline = () => {
      void revalidateSessionNow(false);
    };

    window.addEventListener('grade9hub:session-revoked', handleRevokedEvent);
    window.addEventListener('focus', handleFocusOrOnline);
    window.addEventListener('online', handleFocusOrOnline);
    document.addEventListener('visibilitychange', handleVisibility);

    const unsubscribeCloudValidity = subscribeAccountValidityLocal(user.email, (reason) => {
      void resetClientAuthState(false, reason);
    });

    const intervalId = setInterval(() => {
      void revalidateSessionNow(false);
    }, 30000);

    return () => {
      window.removeEventListener('grade9hub:session-revoked', handleRevokedEvent);
      window.removeEventListener('focus', handleFocusOrOnline);
      window.removeEventListener('online', handleFocusOrOnline);
      document.removeEventListener('visibilitychange', handleVisibility);
      unsubscribeCloudValidity();
      clearInterval(intervalId);
    };
  }, [user?.id, user?.email, resetClientAuthState]);

  // Local-first Announcements & cross-device Device Notification listener
  useEffect(() => {
    if (!user) return;
    const unsub = subscribeLocalAnnouncements(user, (localAnnouncements, newFromOthers) => {
      if (newFromOthers.length > 0 && user.notifications_enabled !== false) {
        const latest = newFromOthers[0];
        const notifTitle =
          latest.type === 'material'
            ? `New Study Material: ${latest.title}`
            : `Announcement: ${latest.title}`;
        const annId = latest.id || latest.announcementId;
        const canonicalTag = normalizeCanonicalNotificationTag({
          announcementId: annId,
        });
        void showDeviceScreenNotification(
          notifTitle,
          (latest.content || '').slice(0, 140),
          {
            tag: canonicalTag,
            announcementId: annId,
            tab: 'home',
            url: annId ? `/?tab=home&announcementId=${annId}` : '/?tab=home',
            lang: language,
            dir: language === 'en' ? 'ltr' : 'rtl',
            createdAtMs: latest.createdAtMs,
            data: {
              announcementId: annId,
              fullBody: latest.content || '',
              category: latest.type || 'announcement',
              createdAtIso: latest.created_at,
            },
          }
        );
      }

      if (isStaticHostMode()) {
        void fetchAnnouncements();
        void fetchNotifications();
      } else if (localAnnouncements.length > 0) {
        setAnnouncements((prev) => {
          const existingKeys = new Set(prev.map((a) => `${a.title.trim()}::${a.content.trim()}`));
          const additions: Announcement[] = [];
          for (const item of localAnnouncements) {
            const key = `${item.title.trim()}::${item.content.trim()}`;
            if (existingKeys.has(key) || prev.some((a) => a.id === item.id)) {
              continue;
            }
            existingKeys.add(key);
            additions.push(item);
          }
          if (additions.length === 0) return prev;
          return [...additions, ...prev].sort(
            (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id
          );
        });
        void fetchNotifications();
      }
    });

    return () => unsub();
  }, [user?.id, user?.notifications_enabled, fetchAnnouncements, fetchNotifications]);

  // Listen to Service Worker notification clicks & background push broadcasts
  useEffect(() => {
    const handleSwMessage = (data: unknown) => {
      if (!data || typeof data !== 'object') return;
      const msg = data as {
        type?: string;
        tab?: string;
        url?: string;
        notificationId?: string | number;
        title?: string;
        body?: string;
        fullBody?: string;
        category?: string;
        attachmentName?: string;
        authorName?: string;
        createdAtIso?: string;
        communityTab?: string;
        peerId?: string | number;
        groupId?: string | number;
        studentId?: string | number;
        announcementId?: string | number;
        chapter?: string | number;
        postId?: string | number;
        payload?: {
          tag?: string;
          notificationId?: number | string;
          announcementId?: number | string;
          peerId?: number | string;
          data?: Record<string, unknown>;
        };
      };

      if (msg.type === 'OPEN_NOTIFICATION_TARGET') {
        const targetTab =
          msg.tab && VALID_TABS.has(msg.tab as TabId) ? (msg.tab as TabId) : 'notifications';
        setActiveTab(targetTab);
        setMobileMenuOpen(false);

        const notifId = parsePositiveInt(
          msg.notificationId !== undefined ? String(msg.notificationId) : null
        );
        const annId = parsePositiveInt(
          msg.announcementId !== undefined ? String(msg.announcementId) : null
        );
        if (annId) {
          setInitialAnnouncementId(annId);
          if (userRef.current) {
            void fetchAnnouncements().catch(() => {});
          }
        }

        const studentId = parsePositiveInt(
          msg.studentId !== undefined ? String(msg.studentId) : null
        );
        if (studentId) {
          setInitialStudentChatId(studentId);
        }

        const chapterNum = parsePositiveInt(
          msg.chapter !== undefined ? String(msg.chapter) : null
        );
        if (chapterNum && (targetTab === 'multiple-choice' || targetTab === 'textbooks-qa')) {
          setInitialChapterSelection(chapterNum);
        }

        const peerId = parsePositiveInt(msg.peerId !== undefined ? String(msg.peerId) : null);
        const groupId = parsePositiveInt(msg.groupId !== undefined ? String(msg.groupId) : null);
        const postId = parsePositiveInt(msg.postId !== undefined ? String(msg.postId) : null);
        const communityTab =
          msg.communityTab === 'feed' ||
          msg.communityTab === 'active' ||
          msg.communityTab === 'dm' ||
          msg.communityTab === 'groups'
            ? msg.communityTab
            : undefined;

        if (communityTab || peerId || groupId || postId) {
          communityNavSeqRef.current += 1;
          setInitialCommunityTarget({
            seq: communityNavSeqRef.current,
            tab: communityTab,
            peerId,
            groupId,
            postId,
          });
        } else if (
          notifId ||
          (targetTab === 'notifications' && (msg.title || msg.body || msg.fullBody))
        ) {
          notifNavSeqRef.current += 1;
          const validCategory: NotificationItem['category'] =
            msg.category === 'question' ||
            msg.category === 'material' ||
            msg.category === 'reply' ||
            msg.category === 'chapter'
              ? msg.category
              : 'announcement';
          const resolvedBody = msg.fullBody || msg.body;
          setInitialNotificationTarget({
            seq: notifNavSeqRef.current,
            id: notifId,
            fallback: {
              title: msg.title,
              body: msg.body || resolvedBody,
              full_body: resolvedBody,
              message: resolvedBody,
              category: validCategory,
              attachment_name: msg.attachmentName || null,
              author_name: msg.authorName || null,
              created_at: msg.createdAtIso,
              link_tab: targetTab,
              link_url: msg.url || null,
            },
          });
        }

        if (userRef.current) {
          void fetchNotifications().catch(() => {});
        }
      } else if (msg.type === 'OPEN_TAB' && msg.tab && VALID_TABS.has(msg.tab as TabId)) {
        setActiveTab(msg.tab as TabId);
        setMobileMenuOpen(false);
      } else if (msg.type === 'PUSH_RECEIVED') {
        const notifIdVal =
          msg.payload?.notificationId ??
          (msg.payload?.data?.notificationId as string | number | undefined);
        const annIdVal =
          msg.payload?.announcementId ??
          (msg.payload?.data?.announcementId as string | number | undefined);
        const peerIdVal =
          msg.payload?.peerId ?? (msg.payload?.data?.peerId as string | number | undefined);
        const canonicalTag = normalizeCanonicalNotificationTag({
          tag: msg.payload?.tag,
          notificationId: notifIdVal,
          announcementId: annIdVal,
          dmPeerId: peerIdVal,
        });
        markNotificationTagSeen(canonicalTag);
        markNotificationAliasesSeen({
          tag: msg.payload?.tag,
          notificationId: notifIdVal,
          announcementId: annIdVal,
          dmPeerId: peerIdVal,
        });
        if (userRef.current) {
          void fetchNotifications().catch(() => {});
          if (annIdVal) {
            void fetchAnnouncements().catch(() => {});
          }
        }
      }
    };

    const onSwMessage = (event: MessageEvent) => {
      handleSwMessage(event.data);
    };

    try {
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        navigator.serviceWorker.addEventListener('message', onSwMessage);
      }
    } catch {
      // ignore unsupported SW message listener
    }

    let channel: BroadcastChannel | null = null;
    try {
      if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
        channel = new BroadcastChannel('grade9hub-push');
        channel.onmessage = (event) => handleSwMessage(event.data);
      }
    } catch {
      // ignore BroadcastChannel failures
    }

    return () => {
      try {
        if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
          navigator.serviceWorker.removeEventListener('message', onSwMessage);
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
  }, [fetchNotifications, fetchAnnouncements]);

  const handleLogout = () => resetClientAuthState(true);
  const handleAccountDeleted = () => resetClientAuthState(false);

  const navigateTo = (tab: TabId) => {
    setActiveTab(tab);
    setMobileMenuOpen(false);
    if (tab === 'competition') {
      setLeaderboardVersion((v) => v + 1);
    }
  };

  const openAdminSearch = () => {
    setActiveTab('admin-dashboard');
    setMobileMenuOpen(false);
    setFocusAdminSearchTrigger((n) => n + 1);
  };

  const navItems: Array<{
    id: TabId;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: number;
  }> = [
    { id: 'home', label: t.nav.home, icon: Home },
    { id: 'community', label: t.nav.community, icon: Users },
    { id: 'competition', label: t.nav.competition, icon: Trophy },
    ...(isPrivileged
      ? [
          {
            id: 'admin-dashboard' as TabId,
            label: t.nav.adminDashboard,
            icon: ShieldCheck,
            badge:
              adminSnapshot && adminSnapshot.activeCount > 0
                ? adminSnapshot.activeCount
                : undefined,
          },
        ]
      : []),
    { id: 'multiple-choice', label: t.nav.multipleChoice, icon: BookOpen },
    { id: 'textbooks-qa', label: t.nav.textbooksQa, icon: Library },
    { id: 'general-questions', label: t.nav.generalQuestions, icon: HelpCircle },
    { id: 'videos', label: t.nav.videos, icon: PlayCircle },
    { id: 'ask-teacher', label: t.nav.askTeacher, icon: MessageSquare },
    {
      id: 'notifications',
      label: t.nav.notifications,
      icon: Bell,
      badge: unreadCount > 0 ? unreadCount : undefined,
    },
    { id: 'ai-studio', label: t.nav.scienceStudio, icon: Sparkles },
    { id: 'profile', label: t.nav.profile, icon: UserIcon },
    { id: 'settings', label: t.nav.settings, icon: Settings },
    { id: 'about', label: t.nav.about, icon: Info },
  ];

  const mobileBottomItems = [
    navItems.find((i) => i.id === 'home')!,
    navItems.find((i) => i.id === 'multiple-choice')!,
    navItems.find((i) => i.id === 'ask-teacher')!,
    navItems.find((i) => i.id === 'notifications')!,
    navItems.find((i) => i.id === 'ai-studio')!,
  ];

  const drawerAnimClass =
    dir === 'rtl' ? 'g9-animate-drawer-rtl' : 'g9-animate-drawer-ltr';
  const CollapseIcon = sidebarCollapsed
    ? dir === 'rtl'
      ? ChevronLeft
      : ChevronRight
    : dir === 'rtl'
    ? ChevronRight
    : ChevronLeft;

  if (!authChecked) {
    return (
      <>
        <SplashScreen visible={true} />
        <OfflineIndicator />
      </>
    );
  }

  if (!user) {
    return (
      <>
        <SplashScreen visible={showSplash} />
        <AuthPage
          sessionNotice={sessionNotice}
          onDismissSessionNotice={() => {
            setSessionNotice(null);
            try {
              window.sessionStorage.removeItem(SESSION_NOTICE_KEY);
            } catch {
              // ignore storage errors
            }
          }}
          onAuthenticated={(loggedInUser) => {
            setSessionNotice(null);
            try {
              window.sessionStorage.removeItem(SESSION_NOTICE_KEY);
            } catch {
              // ignore storage errors
            }
            setStoredCachedUser(loggedInUser);
            setUser(loggedInUser);
          }}
        />
        <OfflineIndicator />
      </>
    );
  }

  return (
    <div className="min-h-screen flex bg-[#FAF8F5] text-[#1C1917]">
      <SplashScreen visible={showSplash} />
      <OfflineIndicator />
      <NotificationPermissionModal
        visible={showNotifPrompt}
        isIosBrowserTab={push.isIosBrowserTab}
        onAllow={handleAllowNotifications}
        onDontAllow={handleDontAllowNotifications}
      />

      {/* Desktop Collapsible Sidebar */}
      <aside
        className={`hidden lg:flex flex-col shrink-0 bg-white border-e border-[#E6DFD5] transition-[width] duration-200 ease-out sticky top-0 h-screen ${
          sidebarCollapsed ? 'w-20' : 'w-68'
        }`}
      >
        {/* Brand Header */}
        <div className="h-16 px-4 border-b border-[#E6DFD5] flex items-center justify-between gap-2">
          <div className="flex items-center gap-3 min-w-0">
            <img
              src="/assets/aistudio/letter-9-education-logo-book-concept-training-career-sign-university-academy-graduation-logo-template-design-vector_3d279672.jpg"
              alt="Grade 9 Hub Logo"
              referrerPolicy="no-referrer"
              className="w-9 h-9 rounded-lg object-contain border border-[#E6DFD5] bg-white p-0.5 shrink-0"
            />
            {!sidebarCollapsed && (
              <span className="font-bold text-base tracking-tight text-[#6B1118] truncate">
                {t.brand.appName}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => setSidebarCollapsed((c) => !c)}
            aria-label={sidebarCollapsed ? t.nav.expandSidebar : t.nav.collapseSidebar}
            className="p-1.5 rounded-lg text-[#57534E] hover:bg-[#FAF8F5] hover:text-[#1C1917] cursor-pointer shrink-0"
          >
            <CollapseIcon className="w-4 h-4" />
          </button>
        </div>

        {/* Navigation Links */}
        <nav className="flex-1 overflow-y-auto p-3 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            const targetTab = item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigateTo(targetTab)}
                title={sidebarCollapsed ? item.label : undefined}
                className={`w-full flex items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors cursor-pointer min-h-[44px] ${
                  active
                    ? 'bg-[#6B1118] text-white'
                    : 'text-[#57534E] hover:bg-[#FAF8F5] hover:text-[#1C1917]'
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <Icon
                    className={`w-5 h-5 shrink-0 ${
                      active ? 'text-[#E5B742]' : 'text-[#6B1118]'
                    }`}
                  />
                  {!sidebarCollapsed && (
                    <span className="truncate whitespace-nowrap">{item.label}</span>
                  )}
                </div>
                {item.badge !== undefined && (
                  <span
                    className={`text-xs font-bold tabular-nums shrink-0 ${
                      active ? 'text-[#E5B742]' : 'text-[#6B1118]'
                    }`}
                  >
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Bottom Actions & Branding */}
        <div className="p-3 border-t border-[#E6DFD5] space-y-2.5">
          {!sidebarCollapsed && <PWAInstallButton />}

          <div
            className={`flex items-center ${
              sidebarCollapsed ? 'justify-center flex-col gap-2' : 'justify-between gap-2'
            } px-2 py-1.5`}
          >
            <button
              type="button"
              onClick={() => navigateTo('profile')}
              title={user.name}
              className={`flex items-center gap-2.5 min-w-0 text-start cursor-pointer group ${
                sidebarCollapsed ? 'justify-center' : 'flex-1'
              }`}
            >
              <UserAvatar
                name={user.name}
                avatarUrl={user.avatar_url}
                sizeClass="w-8 h-8"
                textClass="text-xs"
              />
              {!sidebarCollapsed && (
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-[#1C1917] truncate group-hover:text-[#6B1118] transition-colors">
                    {user.name}
                  </p>
                  <p className="text-[11px] text-[#57534E] truncate">
                    {user.isAdmin
                      ? t.home.mainAdmin
                      : user.role === 'teacher'
                      ? t.profile.teacherAccount
                      : t.profile.studentAccount}
                  </p>
                </div>
              )}
            </button>
            <button
              type="button"
              onClick={handleLogout}
              title={t.nav.logOut}
              aria-label={t.nav.logOut}
              className="p-2 rounded-lg text-[#57534E] hover:text-[#DC2626] hover:bg-[#FEF2F2] cursor-pointer shrink-0"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>

          {!sidebarCollapsed && (
            <p className="text-[11px] font-medium text-[#57534E] px-2">
              <span dir="ltr" className="inline-block">
                {t.brand.poweredBy}
              </span>
            </p>
          )}
        </div>
      </aside>

      {/* Mobile Drawer Overlay */}
      {mobileMenuOpen && (
        <div
          onClick={() => setMobileMenuOpen(false)}
          className="fixed inset-0 z-50 bg-black/45 lg:hidden g9-animate-fade-in"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className={`w-72 h-full bg-white border-e border-[#E6DFD5] flex flex-col ${drawerAnimClass}`}
          >
              <div className="h-14 px-4 border-b border-[#E6DFD5] flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <img
                    src="/assets/aistudio/letter-9-education-logo-book-concept-training-career-sign-university-academy-graduation-logo-template-design-vector_3d279672.jpg"
                    alt="Grade 9 Hub Logo"
                    referrerPolicy="no-referrer"
                    className="w-8 h-8 rounded-lg object-contain border border-[#E6DFD5] bg-white p-0.5 shrink-0"
                  />
                  <span className="font-bold text-base text-[#6B1118]">
                    {t.brand.appName}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(false)}
                  aria-label={t.nav.collapseSidebar}
                  className="p-2 text-[#57534E] cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <nav className="flex-1 overflow-y-auto p-3 space-y-1">
                {navItems.map((item) => {
                  const Icon = item.icon;
                  const active = activeTab === item.id;
                  const targetTab = item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => navigateTo(targetTab)}
                      className={`w-full flex items-center justify-between gap-3 rounded-xl px-3.5 py-3 text-sm font-medium cursor-pointer min-h-[44px] ${
                        active
                          ? 'bg-[#6B1118] text-white'
                          : 'text-[#57534E] hover:bg-[#FAF8F5]'
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <Icon
                          className={`w-5 h-5 ${
                            active ? 'text-[#E5B742]' : 'text-[#6B1118]'
                          }`}
                        />
                        <span>{item.label}</span>
                      </div>
                      {item.badge !== undefined && (
                        <span className="text-xs font-bold tabular-nums">
                          {item.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </nav>

              <div className="p-4 border-t border-[#E6DFD5] space-y-3">
                <button
                  type="button"
                  onClick={() => navigateTo('profile')}
                  className="w-full flex items-center gap-3 rounded-xl bg-[#FAF8F5] border border-[#E6DFD5] p-2.5 text-start cursor-pointer"
                >
                  <UserAvatar
                    name={user.name}
                    avatarUrl={user.avatar_url}
                    sizeClass="w-9 h-9"
                    textClass="text-sm"
                  />
                  <div className="min-w-0">
                    <p className="text-xs font-bold text-[#1C1917] truncate">{user.name}</p>
                    <p className="text-[11px] text-[#57534E] truncate">
                      {user.isAdmin
                        ? t.home.mainAdmin
                        : user.role === 'teacher'
                        ? t.profile.teacherAccount
                        : t.profile.studentAccount}
                    </p>
                  </div>
                </button>
                <PWAInstallButton />
                <button
                  type="button"
                  onClick={handleLogout}
                  className="w-full flex items-center justify-center gap-2 rounded-xl border border-[#E6DFD5] py-2.5 text-sm font-semibold text-[#6B1118] cursor-pointer min-h-[44px]"
                >
                  <LogOut className="w-4 h-4" />
                  <span>{t.nav.logOut}</span>
                </button>
                <p dir="ltr" className="text-center text-xs text-[#57534E]">
                  {t.brand.poweredBy}
                </p>
              </div>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Compact Mobile / Tablet Top Header with Language Chooser */}
        <header className="lg:hidden sticky top-0 z-30 h-14 bg-white/95 backdrop-blur-sm border-b border-[#E6DFD5] px-3 sm:px-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label={t.nav.expandSidebar}
              className="p-2 -ms-1.5 text-[#1C1917] cursor-pointer min-w-[40px] min-h-[40px] flex items-center justify-center shrink-0"
            >
              <Menu className="w-5 h-5" />
            </button>
            <img
              src="/assets/aistudio/letter-9-education-logo-book-concept-training-career-sign-university-academy-graduation-logo-template-design-vector_3d279672.jpg"
              alt="Grade 9 Hub Logo"
              referrerPolicy="no-referrer"
              className="w-7 h-7 rounded-md object-contain border border-[#E6DFD5] bg-white p-0.5 shrink-0"
            />
            <span className="font-bold text-sm text-[#6B1118] truncate">
              {t.brand.appName}
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {isPrivileged && (
              <button
                type="button"
                onClick={openAdminSearch}
                aria-label={t.nav.adminDashboard}
                className="p-2 text-[#6B1118] cursor-pointer min-w-[38px] min-h-[38px] flex items-center justify-center"
              >
                <Search className="w-5 h-5" />
              </button>
            )}
            <ThemeToggleButton compact tone="light" />
            <LanguageSwitcher compact tone="light" />
            <button
              type="button"
              onClick={() => navigateTo('notifications')}
              aria-label={t.nav.notifications}
              className="relative p-2 text-[#1C1917] cursor-pointer min-w-[38px] min-h-[38px] flex items-center justify-center"
            >
              <Bell className="w-5 h-5 text-[#6B1118]" />
              {unreadCount > 0 && (
                <span className="absolute top-1 end-1 text-[10px] font-bold bg-[#6B1118] text-white rounded-full px-1.5 leading-4 tabular-nums">
                  {unreadCount}
                </span>
              )}
            </button>
          </div>
        </header>

        {/* Desktop / Laptop Top Bar featuring Science AI Studio & Language Switcher */}
        <header className="hidden lg:flex sticky top-0 z-30 h-16 bg-white/90 backdrop-blur-sm border-b border-[#E6DFD5] px-10 items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <span className="text-base font-bold tracking-tight text-[#6B1118] whitespace-nowrap">
              {t.brand.scienceStudio}
            </span>
            <span className="text-[#E6DFD5]" aria-hidden="true">|</span>
            <span className="text-xs font-medium text-[#57534E] truncate">
              {t.brand.schoolTag}
            </span>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {isPrivileged && (
              <button
                type="button"
                onClick={openAdminSearch}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3 py-2 text-xs font-semibold text-[#6B1118] hover:border-[#6B1118] transition-colors cursor-pointer whitespace-nowrap"
              >
                <Search className="w-3.5 h-3.5 text-[#6B1118]" />
                <span>{t.nav.adminDashboard}</span>
                {adminSnapshot && adminSnapshot.activeCount > 0 && (
                  <span className="ms-0.5 rounded bg-[#059669] px-1.5 py-0.5 text-[10px] font-bold text-white tabular-nums">
                    {adminSnapshot.activeCount}
                  </span>
                )}
              </button>
            )}
            <LanguageSwitcher tone="light" />
            <ThemeToggleButton tone="light" />
            {activeTab !== 'ai-studio' && (
              <button
                type="button"
                onClick={() => navigateTo('ai-studio')}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2 text-xs font-semibold text-[#6B1118] hover:border-[#6B1118] transition-colors cursor-pointer whitespace-nowrap"
              >
                <Sparkles className="w-3.5 h-3.5 text-[#D9A62E]" />
                <span>{t.nav.openStudioBtn}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => navigateTo('notifications')}
              aria-label={t.nav.notifications}
              className="relative p-2 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] text-[#1C1917] hover:border-[#6B1118] cursor-pointer"
            >
              <Bell className="w-4 h-4 text-[#6B1118]" />
              {unreadCount > 0 && (
                <span className="absolute -top-1 -end-1 text-[10px] font-bold bg-[#6B1118] text-white rounded-full px-1.5 leading-4 tabular-nums">
                  {unreadCount}
                </span>
              )}
            </button>
          </div>
        </header>

        {/* Scrollable Workspace Content */}
        <main className="flex-1 px-4 sm:px-6 lg:px-10 py-5 sm:py-7 pb-6 sm:pb-8 lg:pb-10 max-w-6xl w-full mx-auto">
          {activeTab !== 'home' && (
            <div
              role="status"
              className="mb-5 rounded-xl border border-[#E6DFD5] bg-[#FBF4DF]/65 px-4 py-2.5 flex items-center gap-2.5 text-xs sm:text-sm text-[#1C1917]"
            >
              <Sparkles className="w-4 h-4 text-[#6B1118] shrink-0" aria-hidden="true" />
              <span>
                <strong className="font-semibold text-[#6B1118]">{studentGreeting}</strong>
                <span className="text-[#57534E]"> — {t.brand.heroJourneySubtitle}</span>
              </span>
            </div>
          )}

          {appSettings?.maintenanceMessage?.trim() && (
            <div
              role="alert"
              className="mb-5 rounded-xl border border-[#F3D8A8] bg-[#FFFBEB] px-4 py-2.5 text-xs sm:text-sm text-[#92400E] flex items-center gap-2.5"
            >
              <ShieldCheck className="w-4 h-4 text-[#B45309] shrink-0" />
              <span className="font-medium">{appSettings.maintenanceMessage}</span>
            </div>
          )}

          {showNotifBanner && !showNotifPrompt && (
            <div
              role="region"
              aria-label={t.notifPrompt.bannerTitle}
              className="mb-6 rounded-2xl border border-[#E6DFD5] bg-white px-4 py-3.5 sm:px-5 flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex items-start sm:items-center gap-3 min-w-0 flex-1">
                <div className="w-9 h-9 rounded-xl bg-[#F9EFF0] border border-[#E6DFD5] flex items-center justify-center shrink-0">
                  <Bell className="w-4 h-4 text-[#6B1118]" />
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-bold text-[#1C1917]">{t.notifPrompt.bannerTitle}</p>
                  <p className="text-xs text-[#57534E] mt-0.5">{t.notifPrompt.bannerDesc}</p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={push.busy}
                  onClick={handleEnableNotificationsFromBanner}
                  className="rounded-xl bg-[#6B1118] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#530D12] disabled:opacity-60 transition-colors cursor-pointer min-h-[38px]"
                >
                  {push.busy ? t.notifications.enablingPush : t.notifPrompt.bannerEnableBtn}
                </button>
                <button
                  type="button"
                  onClick={handleDismissNotifBanner}
                  aria-label={t.notifPrompt.bannerDismissLabel}
                  className="p-2 rounded-lg text-[#57534E] hover:text-[#1C1917] hover:bg-[#FAF8F5] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}

          <FirestoreErrorBoundary resetKey={`${activeTab}-${user.id}`} compact>
            <div key={activeTab} className="g9-animate-fade-slide">
              {activeTab === 'home' && (
                <HomeView
                  user={user}
                  chapters={chapters}
                  generalCount={generalCount}
                  chapterSectionQaCount={chapterSectionQaCount}
                  announcements={announcements}
                  unreadNotifications={unreadCount}
                  leaderboardVersion={leaderboardVersion}
                  appSettings={appSettings}
                  onAppSettingsUpdated={(nextSettings) => setAppSettings(nextSettings)}
                  onNavigate={navigateTo}
                  onSelectChapter={(target) => setInitialChapterSelection(target)}
                  onRefreshAnnouncements={fetchAnnouncements}
                  initialAnnouncementId={initialAnnouncementId}
                  onClearInitialAnnouncementId={() => setInitialAnnouncementId(null)}
                />
              )}

              {activeTab === 'community' && (
                <CommunityView
                  user={user}
                  chapters={chapters}
                  liveEvent={liveCommunityEvent}
                  wsConnected={wsConnected}
                  appSettings={appSettings}
                  initialNavTarget={initialCommunityTarget}
                />
              )}

              {activeTab === 'competition' && (
                <CompetitionView
                  user={user}
                  leaderboardVersion={leaderboardVersion}
                  liveEvent={liveCommunityEvent}
                  onNavigate={navigateTo}
                />
              )}

              {activeTab === 'admin-dashboard' && isPrivileged && (
                <AdminDashboardView
                  currentUser={user}
                  snapshot={adminSnapshot}
                  wsConnected={wsConnected}
                  focusSearchTrigger={focusAdminSearchTrigger}
                  liveEvent={liveCommunityEvent}
                  appSettings={appSettings}
                  onSettingsUpdated={(nextSettings) => setAppSettings(nextSettings)}
                  onRefreshDashboard={fetchAdminDashboard}
                  onNavigate={navigateTo}
                  onSelectChapter={(target) => setInitialChapterSelection(target)}
                  onOpenStudentChat={(studentId) => {
                    setInitialStudentChatId(studentId);
                    navigateTo('ask-teacher');
                  }}
                  pushDiagnostics={{
                    supported: push.supported,
                    permission: push.permission,
                    isSubscribed: push.isSubscribed,
                    subscriptionCount: push.subscriptionCount,
                    swState: push.swState,
                    vapidMissing: push.vapidMissing,
                    serverVapidSource: push.serverVapidSource,
                    fcmDiagnostic: push.fcmDiagnostic,
                    busy: push.busy,
                    testBusy: push.testBusy,
                    error: push.error,
                    lastTestDiagnostic: push.lastTestDiagnostic,
                    onEnablePush: () => push.subscribe(),
                    onSendTestPush: () => push.sendTestPush(),
                    onRefresh: async () => {
                      push.refreshStatus();
                      await push.forceRefreshFcmToken();
                    },
                  }}
                />
              )}

              {activeTab === 'multiple-choice' && (
                <MultipleChoiceView
                  user={user}
                  chapters={chapters}
                  initialSelection={initialChapterSelection}
                  onClearInitialSelection={() => setInitialChapterSelection(null)}
                  onRefreshChapters={fetchChapters}
                />
              )}

              {activeTab === 'textbooks-qa' && (
                <TextbooksQAView
                  user={user}
                  onNavigate={navigateTo}
                  onSelectChapter={(target) => setInitialChapterSelection(target)}
                />
              )}

              {activeTab === 'general-questions' && (
                <ChapterSectionQAView
                  user={user}
                  chapters={chapters}
                  onRefreshChapters={fetchChapters}
                />
              )}

              {activeTab === 'videos' && (
                <VideosView user={user} liveEvent={liveCommunityEvent} />
              )}

              {activeTab === 'ask-teacher' && (
                <AskTeacherView
                  user={user}
                  initialStudentId={initialStudentChatId}
                  liveEvent={liveCommunityEvent}
                  onClearInitialStudentId={() => setInitialStudentChatId(null)}
                  onRefreshNotifications={fetchNotifications}
                />
              )}

              {activeTab === 'notifications' && (
                <NotificationsView
                  notifications={notifications}
                  unreadCount={unreadCount}
                  pushSupported={push.supported}
                  pushSubscribed={push.isSubscribed}
                  pushPermission={push.permission}
                  pushBusy={push.busy}
                  pushError={push.error}
                  pushUnsupportedReason={push.unsupportedReason}
                  pushTestBusy={push.testBusy}
                  pushTestResult={push.testResult}
                  onEnablePush={handleEnablePushFromApp}
                  onDisablePush={handleDisablePushFromApp}
                  onSendTestPush={push.sendTestPush}
                  onRefresh={fetchNotifications}
                  onNavigate={navigateTo}
                  initialNotificationTarget={initialNotificationTarget}
                  onClearInitialNotificationTarget={() => setInitialNotificationTarget(null)}
                />
              )}

              {activeTab === 'ai-studio' &&
                (!isPrivileged && appSettings && !appSettings.aiTutorEnabled ? (
                  <div className="rounded-2xl border border-[#E6DFD5] bg-white p-8 text-center">
                    <Sparkles className="w-8 h-8 text-[#6B1118] mx-auto mb-3" />
                    <p className="text-sm font-semibold text-[#1C1917]">
                      {t.admin.aiDisabledNotice}
                    </p>
                  </div>
                ) : (
                  <AIStudioView />
                ))}

              {activeTab === 'profile' && (
                <ProfileView
                  user={user}
                  onUserUpdated={(updated) => {
                    setStoredCachedUser(updated);
                    setUser(updated);
                    void applyUserProfileUpdateToLocalCache(updated);
                    wsEventSeqRef.current += 1;
                    setLiveCommunityEvent({
                      seq: wsEventSeqRef.current,
                      type: 'community:presence',
                      payload: {
                        userId: updated.id,
                        online: true,
                        name: updated.name,
                        grade: updated.grade,
                        avatar_url: updated.avatar_url,
                        bio: updated.bio,
                        lastActiveAt: updated.lastActiveAt || new Date().toISOString(),
                      },
                    });
                    void syncCurrentUserToFirestore(updated)
                      .catch(() => {})
                      .finally(() => {
                        void syncUserStatsHybrid(updated, {
                          flushPending: false,
                          reason: 'profile-updated',
                        });
                        setLeaderboardVersion((v) => v + 1);
                      });
                    if (updated.role === 'teacher' || updated.isAdmin) {
                      void syncAdminVaultsNow(updated.email);
                    }
                  }}
                  onAccountDeleted={handleAccountDeleted}
                  pushSupported={push.supported}
                  pushSubscribed={push.isSubscribed}
                  pushPermission={push.permission}
                  pushBusy={push.busy}
                  pushError={push.error}
                  pushUnsupportedReason={push.unsupportedReason}
                  pushTestBusy={push.testBusy}
                  pushTestResult={push.testResult}
                  onEnablePush={handleEnablePushFromApp}
                  onDisablePush={handleDisablePushFromApp}
                  onSendTestPush={push.sendTestPush}
                />
              )}

              {activeTab === 'settings' && (
                <SettingsView
                  onNavigate={navigateTo}
                  pushSupported={push.supported}
                  pushSubscribed={push.isSubscribed}
                  pushPermission={push.permission}
                  pushBusy={push.busy}
                  pushError={push.error}
                  pushUnsupportedReason={push.unsupportedReason}
                  pushTestBusy={push.testBusy}
                  pushTestResult={push.testResult}
                  onEnablePush={handleEnablePushFromApp}
                  onDisablePush={handleDisablePushFromApp}
                  onSendTestPush={push.sendTestPush}
                />
              )}

              {activeTab === 'about' && <AboutView />}
            </div>
          </FirestoreErrorBoundary>
        </main>

        <footer className="flex flex-col sm:flex-row items-center justify-between gap-1.5 sm:gap-4 px-4 sm:px-6 lg:px-10 pt-4 pb-[calc(5rem+env(safe-area-inset-bottom))] lg:py-4 border-t border-[#E6DFD5] text-xs text-[#57534E] max-w-6xl w-full mx-auto text-center sm:text-start">
          <span>{t.brand.schoolTag}</span>
          <span
            dir="ltr"
            className="font-semibold text-[#6B1118] tracking-wide whitespace-nowrap"
          >
            {t.brand.poweredBy}
          </span>
        </footer>
      </div>

      {/* Compact Mobile Bottom Thumb Navigation (56px) */}
      <nav
        aria-label="Quick navigation"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-30 h-14 pb-safe bg-white/95 backdrop-blur-md border-t border-[#E6DFD5] grid grid-cols-5 items-center"
      >
        {mobileBottomItems.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => navigateTo(item.id as TabId)}
              className="relative flex flex-col items-center justify-center h-full cursor-pointer"
            >
              <Icon
                className={`w-5 h-5 ${
                  active ? 'text-[#6B1118]' : 'text-[#57534E]'
                }`}
              />
              <span
                className={`text-[10px] mt-0.5 truncate max-w-[68px] ${
                  active ? 'font-bold text-[#6B1118]' : 'font-medium text-[#57534E]'
                }`}
              >
                {item.id === 'multiple-choice'
                  ? t.nav.quizzesShort
                  : item.id === 'ask-teacher'
                  ? t.nav.teacherShort
                  : item.id === 'ai-studio'
                  ? t.nav.studioShort
                  : item.label}
              </span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
