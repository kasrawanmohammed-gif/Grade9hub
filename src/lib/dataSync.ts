import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  AdminDashboardSnapshot,
  AdminStudentPerformance,
  AdminUserRecord,
  Announcement,
  CanonicalStatsV2,
  CompetitionLeaderboardResponse,
  CompetitionMedal,
  DataSyncStatePhase,
  DataSyncStatus,
  LeaderboardEntry,
  NotificationItem,
  QueuedPointEvent,
  User,
  VideoCurationState,
} from '../types';
import type { HeroSlide } from '../config/heroSlides';
import { computeStudentFairMetrics, compareStudentsByActivity, compareStudentsByFairRank } from '../utils/studentScoring';
import { apiFetch } from './api';
import {
  type CloudAnnouncementRecord,
  type CloudSyncStatsInput,
  fetchAllPeerPresenceFromServer,
  fetchCloudRegisteredUsersAsAdminFromServer,
  fetchFirestoreLeaderboardFromServer,
  fetchUserStatsFromServer,
  isPermissionDeniedError,
  isTrustedCloudAuthUser,
  MAIN_ADMIN_EMAIL,
  parseTimestampMs,
  recordQuizAttemptToCloud,
  sha256AccountKey,
  stableNumericId,
  subscribeAllPeerPresence,
  subscribeCloudAnnouncements,
  subscribeCloudDirectMessages,
  subscribeCloudHeroBanners,
  subscribeCloudRegisteredUsersAsAdmin,
  subscribeCurrentUserAccountValidity,
  subscribeFirestoreLeaderboard,
  syncCurrentUserToFirestore,
} from './cloudAccounts';
import {
  broadcastHeroBannersUpdated,
  HERO_BANNERS_UPDATED_EVENT,
  loadLocalHeroSlides,
  sanitizeHeroSlidesList,
  saveLocalHeroSlides,
} from './heroSlidesStore';
import {
  COMPETITION_UPDATED_EVENT,
  enqueuePointEvent,
  flushCompetitionQueue,
  getCachedLeaderboard,
  getQueuedPointEvents,
  getQueuedPointsSummary,
  removeSyncedPointEvents,
  saveCachedLeaderboard,
} from './competitionQueue';
import {
  compareLeaderboardEntries,
  computeCompetitionMedal,
  computeFairScoreMetrics,
} from './competitionScoring';
import { auth } from './firebase';
import { sanitizePortableAvatarUrl } from '../utils/avatarCompact';

const DATASYNC_DB_NAME = 'grade9hub_datasync_v2';
const DATASYNC_DB_VERSION = 1;
const CONSISTENCY_CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

const LS_USER_STATS_KEY = 'grade9hub_ds_user_stats_v2';
const LS_ADMIN_SNAPSHOT_KEY = 'grade9hub_ds_admin_snapshot_v2';
const LS_PENDING_MUTATIONS_KEY = 'grade9hub_ds_pending_mutations_v2';
const LS_SYNC_META_KEY = 'grade9hub_ds_sync_meta_v2';

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, ms);
    promise
      .then((value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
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

export interface StoredUserStatsRecord {
  userId: number;
  snapshot: CompetitionLeaderboardResponse;
  canonical: CanonicalStatsV2;
  updatedAtMs: number;
}

export interface StoredAdminSnapshotRecord {
  key: 'global';
  snapshot: AdminDashboardSnapshot | null;
  allUsers: AdminUserRecord[];
  updatedAtMs: number;
}

export interface PendingSyncMutation {
  mutationId: string;
  userId: number;
  kind: 'answer_outcome' | 'quiz_outcome' | 'activity_points' | 'profile_stats_sync';
  payload: {
    event?: Omit<QueuedPointEvent, 'userId'> & { userId?: number };
    quizAttempt?: {
      mode: 'all_chapters' | 'chapter' | 'general';
      chapterNumber: number | null;
      totalQuestions: number;
      correctCount: number;
      scorePercent: number;
      pointsAwarded: number;
    };
    canonical: CanonicalStatsV2;
  };
  attemptCount: number;
  nextRetryAtMs: number;
  lastError?: string;
  createdAtMs: number;
}

export interface SyncMetaRecord {
  key: string;
  lastServerSyncMs: number;
  lastConsistencyCheckMs: number;
  lastMismatchRepairedAtMs: number;
  permissionDeniedScopes: string[];
  lastError: string | null;
  videoCuration?: VideoCurationState;
  cachedNotifications?: NotificationItem[];
  cachedUnreadCount?: number;
}

interface Grade9HubDataSyncDB extends DBSchema {
  userStats: {
    key: number;
    value: StoredUserStatsRecord;
  };
  adminSnapshots: {
    key: string;
    value: StoredAdminSnapshotRecord;
  };
  pendingMutations: {
    key: string;
    value: PendingSyncMutation;
    indexes: { 'by-userId': number };
  };
  syncMeta: {
    key: string;
    value: SyncMetaRecord;
  };
}

// Memory fallback for iOS Private Mode or restricted WebViews where IndexedDB & localStorage throw
const memUserStats = new Map<number, StoredUserStatsRecord>();
let memAdminRecord: StoredAdminSnapshotRecord | null = null;
const memMutations = new Map<string, PendingSyncMutation>();
const memSyncMeta = new Map<string, SyncMetaRecord>();

let activeStorageEngine: 'indexeddb' | 'localstorage' | 'memory' = 'indexeddb';
let dbPromise: Promise<IDBPDatabase<Grade9HubDataSyncDB> | null> | null = null;

function readLsJson<T>(key: string, fallback: T): T {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback;
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeLsJson(key: string, value: unknown): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

async function getDb(): Promise<IDBPDatabase<Grade9HubDataSyncDB> | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window) || !window.indexedDB) {
    activeStorageEngine = typeof window !== 'undefined' && 'localStorage' in window ? 'localstorage' : 'memory';
    return null;
  }
  if (!dbPromise) {
    dbPromise = (async () => {
      try {
        const db = await openDB<Grade9HubDataSyncDB>(DATASYNC_DB_NAME, DATASYNC_DB_VERSION, {
          upgrade(upgradeDb) {
            if (!upgradeDb.objectStoreNames.contains('userStats')) {
              upgradeDb.createObjectStore('userStats', { keyPath: 'userId' });
            }
            if (!upgradeDb.objectStoreNames.contains('adminSnapshots')) {
              upgradeDb.createObjectStore('adminSnapshots', { keyPath: 'key' });
            }
            if (!upgradeDb.objectStoreNames.contains('pendingMutations')) {
              const store = upgradeDb.createObjectStore('pendingMutations', {
                keyPath: 'mutationId',
              });
              store.createIndex('by-userId', 'userId');
            }
            if (!upgradeDb.objectStoreNames.contains('syncMeta')) {
              upgradeDb.createObjectStore('syncMeta', { keyPath: 'key' });
            }
          },
          blocked() {
            // Allow graceful degradation to localStorage/memory if another tab blocks upgrade
          },
          blocking() {
            // Safe close if another context upgrades
          },
        });
        activeStorageEngine = 'indexeddb';
        return db;
      } catch {
        activeStorageEngine = writeLsJson('__ds_probe__', '1') ? 'localstorage' : 'memory';
        try {
          window.localStorage.removeItem('__ds_probe__');
        } catch {
          // ignore probe cleanup error
        }
        return null;
      }
    })();
  }
  return dbPromise;
}

// Local subscriber buses — UI components subscribe ONLY to these local-first streams
type LocalStatsListener = (record: StoredUserStatsRecord) => void;
type LocalAdminListener = (record: StoredAdminSnapshotRecord) => void;
type SyncStatusListener = (status: DataSyncStatus) => void;

const userStatsSubscribers = new Map<number, Set<LocalStatsListener>>();
const adminSubscribers = new Set<LocalAdminListener>();
const statusSubscribers = new Map<number, Set<SyncStatusListener>>();
const runtimeStatusByUser = new Map<number, DataSyncStatus>();

function defaultStatus(userId: number): DataSyncStatus {
  const existing = runtimeStatusByUser.get(userId);
  if (existing) return existing;
  const created: DataSyncStatus = {
    phase: typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'idle',
    isOnline: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
    hasLocalData: memUserStats.has(userId),
    lastLocalCommitMs: 0,
    lastServerSyncMs: 0,
    lastConsistencyCheckMs: 0,
    lastMismatchRepairedAtMs: 0,
    pendingCount: 0,
    pendingPoints: 0,
    backoffAttempt: 0,
    nextRetryAtMs: 0,
    permissionDeniedScopes: [],
    lastError: null,
    storageEngine: activeStorageEngine,
  };
  runtimeStatusByUser.set(userId, created);
  return created;
}

function updateAndEmitStatus(userId: number, patch: Partial<DataSyncStatus>): DataSyncStatus {
  const prev = defaultStatus(userId);
  const next: DataSyncStatus = {
    ...prev,
    ...patch,
    storageEngine: activeStorageEngine,
    isOnline: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
  };
  runtimeStatusByUser.set(userId, next);
  const listeners = statusSubscribers.get(userId);
  if (listeners) {
    listeners.forEach((cb) => {
      try {
        cb(next);
      } catch {
        // isolate subscriber errors
      }
    });
  }
  return next;
}

function emitUserStatsLocal(record: StoredUserStatsRecord): void {
  const listeners = userStatsSubscribers.get(record.userId);
  if (listeners) {
    listeners.forEach((cb) => {
      try {
        cb(record);
      } catch {
        // isolate subscriber errors
      }
    });
  }
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent(COMPETITION_UPDATED_EVENT));
    } catch {
      // ignore on restricted older WebViews
    }
  }
}

function emitAdminLocal(record: StoredAdminSnapshotRecord): void {
  adminSubscribers.forEach((cb) => {
    try {
      cb(record);
    } catch {
      // isolate subscriber errors
    }
  });
}

export function subscribeLocalStats(userId: number, cb: LocalStatsListener): () => void {
  let set = userStatsSubscribers.get(userId);
  if (!set) {
    set = new Set();
    userStatsSubscribers.set(userId, set);
  }
  set.add(cb);
  return () => {
    set?.delete(cb);
  };
}

export function subscribeLocalAdminStats(cb: LocalAdminListener): () => void {
  adminSubscribers.add(cb);
  return () => {
    adminSubscribers.delete(cb);
  };
}

export function subscribeDataSyncStatus(userId: number, cb: SyncStatusListener): () => void {
  let set = statusSubscribers.get(userId);
  if (!set) {
    set = new Set();
    statusSubscribers.set(userId, set);
  }
  set.add(cb);
  return () => {
    set?.delete(cb);
  };
}

export function getDataSyncStatusSnapshot(userId: number): DataSyncStatus {
  return defaultStatus(userId);
}

// ---------------- CANONICAL STATS & MONOTONIC MERGE HELPERS ----------------
export function extractCanonicalStats(
  input?: Partial<CanonicalStatsV2> & {
    totalPoints?: number;
    quizPoints?: number;
    activityPoints?: number;
    quizzesCompleted?: number;
    questionsAnswered?: number;
    correctAnswers?: number;
    avgScorePercent?: number;
    bestScorePercent?: number;
    fairScore?: number;
    activityScore?: number;
    lastActiveAt?: string;
    updatedAt?: unknown;
  } | null
): CanonicalStatsV2 {
  const quizPoints = Math.max(
    0,
    Math.round(Number(input?.quiz_points_v2 ?? input?.quizPoints ?? 0) || 0)
  );
  const activityPoints = Math.max(
    0,
    Math.round(Number(input?.activity_points_v2 ?? input?.activityPoints ?? 0) || 0)
  );
  const totalPoints = Math.max(
    0,
    Math.round(Number(input?.total_points_v2 ?? input?.totalPoints ?? 0) || 0),
    quizPoints + activityPoints
  );
  const quizzes = Math.max(
    0,
    Math.round(Number(input?.quiz_attempt_count_v2 ?? input?.quizzesCompleted ?? 0) || 0)
  );
  const correct = Math.max(
    0,
    Math.round(Number(input?.correct_answers_v2 ?? input?.correctAnswers ?? 0) || 0)
  );
  const answered = Math.max(
    0,
    Math.round(Number(input?.questions_answered_v2 ?? input?.questionsAnswered ?? 0) || 0),
    correct
  );
  const computed = computeStudentFairMetrics({
    correctAnswers: correct,
    questionsAnswered: answered,
    quizzesCompleted: quizzes,
    avgScorePercent: Number(input?.avg_score_percent_v2 ?? input?.avgScorePercent ?? 0) || 0,
    bestScorePercent: Number(input?.best_score_percent_v2 ?? input?.bestScorePercent ?? 0) || 0,
    activityPoints,
  });

  const resolvedAvg = Math.max(
    0,
    Math.min(
      100,
      Number(input?.avg_score_percent_v2 ?? input?.avgScorePercent ?? computed.avgScorePercent) || 0
    )
  );
  const resolvedBest = Math.max(
    resolvedAvg,
    Number(input?.best_score_percent_v2 ?? input?.bestScorePercent ?? computed.bestScorePercent) || 0
  );
  const resolvedFair = Math.max(
    0,
    Math.min(100, Number(input?.fair_score_v2 ?? input?.fairScore ?? computed.fairScore) || 0)
  );
  const resolvedActivityScore = Math.max(
    0,
    Math.round(
      Number(input?.activity_score_v2 ?? input?.activityScore ?? computed.activityScore) || 0
    ),
    computed.activityScore
  );
  const updatedAtMs = Math.max(
    Number(input?.updated_at_ms || 0),
    parseTimestampMs(input?.updatedAt),
    parseTimestampMs(input?.lastActiveAt),
    0
  );
  const stateVersionV2 = Math.max(
    1,
    Math.round(Number(input?.state_version_v2 || 0) || 0),
    totalPoints + quizzes + answered
  );

  return {
    total_points_v2: totalPoints,
    quiz_points_v2: quizPoints || Math.max(0, totalPoints - activityPoints),
    activity_points_v2: activityPoints,
    quiz_attempt_count_v2: quizzes,
    questions_answered_v2: answered,
    correct_answers_v2: Math.min(correct, answered),
    avg_score_percent_v2: Math.round(resolvedAvg * 10) / 10,
    best_score_percent_v2: Math.round(Math.min(100, resolvedBest) * 10) / 10,
    fair_score_v2: Math.round(resolvedFair * 10) / 10,
    activity_score_v2: resolvedActivityScore,
    state_version_v2: stateVersionV2,
    updated_at_ms: updatedAtMs,
  };
}

export function resolveMonotonicStats(
  aInput: CanonicalStatsV2,
  bInput: CanonicalStatsV2
): CanonicalStatsV2 {
  const aNewer =
    aInput.state_version_v2 !== bInput.state_version_v2
      ? aInput.state_version_v2 >= bInput.state_version_v2
      : aInput.updated_at_ms >= bInput.updated_at_ms;
  const newer = aNewer ? aInput : bInput;

  const activityPoints = Math.max(aInput.activity_points_v2, bInput.activity_points_v2);
  const quizPoints = Math.max(aInput.quiz_points_v2, bInput.quiz_points_v2);
  const totalPoints = Math.max(
    aInput.total_points_v2,
    bInput.total_points_v2,
    quizPoints + activityPoints
  );
  const quizzes = Math.max(aInput.quiz_attempt_count_v2, bInput.quiz_attempt_count_v2);
  const correct = Math.max(aInput.correct_answers_v2, bInput.correct_answers_v2);
  const answered = Math.max(aInput.questions_answered_v2, bInput.questions_answered_v2, correct);

  const avgScore =
    newer.avg_score_percent_v2 > 0
      ? newer.avg_score_percent_v2
      : Math.max(aInput.avg_score_percent_v2, bInput.avg_score_percent_v2);
  const bestScore = Math.max(aInput.best_score_percent_v2, bInput.best_score_percent_v2, avgScore);

  const computed = computeStudentFairMetrics({
    correctAnswers: correct,
    questionsAnswered: answered,
    quizzesCompleted: quizzes,
    avgScorePercent: avgScore,
    bestScorePercent: bestScore,
    activityPoints,
  });

  return {
    total_points_v2: totalPoints,
    quiz_points_v2: quizPoints || Math.max(0, totalPoints - activityPoints),
    activity_points_v2: activityPoints,
    quiz_attempt_count_v2: quizzes,
    questions_answered_v2: answered,
    correct_answers_v2: Math.min(correct, answered),
    avg_score_percent_v2: computed.avgScorePercent,
    best_score_percent_v2: computed.bestScorePercent,
    fair_score_v2: computed.fairScore,
    activity_score_v2: Math.max(
      aInput.activity_score_v2,
      bInput.activity_score_v2,
      computed.activityScore
    ),
    state_version_v2: Math.max(
      aInput.state_version_v2,
      bInput.state_version_v2,
      totalPoints + quizzes + answered,
      1
    ),
    updated_at_ms: Math.max(aInput.updated_at_ms, bInput.updated_at_ms, Date.now()),
  };
}

function emptyLeaderboardSnapshot(): CompetitionLeaderboardResponse {
  return {
    leaderboard: [],
    topThree: [],
    topStudent: null,
    mostActiveStudent: null,
    myStats: {
      rank: null,
      totalPoints: 0,
      quizPoints: 0,
      activityPoints: 0,
      quizzesCompleted: 0,
      correctAnswers: 0,
      questionsAnswered: 0,
      accuracyPercent: 0,
      avgScorePercent: 0,
      bestScorePercent: 0,
      fairScore: 0,
      activityScore: 0,
      total_points_v2: 0,
      quiz_points_v2: 0,
      activity_points_v2: 0,
      quiz_attempt_count_v2: 0,
      questions_answered_v2: 0,
      correct_answers_v2: 0,
      avg_score_percent_v2: 0,
      best_score_percent_v2: 0,
      fair_score_v2: 0,
      activity_score_v2: 0,
      state_version_v2: 1,
      updated_at_ms: 0,
      badge: null,
      totalStudents: 0,
    },
    recentEvents: [],
    rules: {
      correctAnswer: 10,
      quizCompleted: 25,
      highScore80Bonus: 15,
      perfectScoreBonus: 30,
      curriculumActivity: 5,
    },
    generatedAt: new Date().toISOString(),
    updated_at_ms: 0,
    state_version_v2: 1,
    diagnostics: { hasError: false, source: 'indexeddb-local', errors: [] },
  };
}

function isRealFirebaseUid(uid?: string): boolean {
  return Boolean(uid && !uid.startsWith('acct_') && !uid.includes('@'));
}

export function mergeCompetitionSnapshots(
  localSnap: CompetitionLeaderboardResponse | null,
  remoteSnap: CompetitionLeaderboardResponse | null,
  viewer?: User | null,
  extraCloud?: {
    cloudRows?: Array<{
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
      state_version_v2?: number;
      updated_at_ms?: number;
      lastActiveAt?: string;
    }>;
    cloudPeers?: Array<{
      uid: string;
      numericId: number;
      name: string;
      role: 'student' | 'teacher';
      isAdmin: boolean;
      grade: string;
      avatarUrl: string;
      online: boolean;
      lastActiveAtIso?: string;
    }>;
    cloudAdminUsers?: Array<{
      uid?: string;
      accountKey?: string;
      email: string;
      name: string;
      role: 'student' | 'teacher';
      isAdmin: boolean;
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
      state_version_v2?: number;
      updated_at_ms?: number;
      lastActiveAt?: string;
    }>;
    viewerAcctKey?: string;
    viewerFbUid?: string;
  }
): CompetitionLeaderboardResponse {
  const base = remoteSnap || localSnap || emptyLeaderboardSnapshot();
  const byKey = new Map<
    string,
    LeaderboardEntry & {
      uid?: string;
      hasQuestionsAnswered?: boolean;
      canonical: CanonicalStatsV2;
      _profileRank: number;
      _profileFreshMs: number;
    }
  >();
  const uidToKey = new Map<string, string>();
  const idToKey = new Map<number, string>();
  const nameToKey = new Map<string, string>();

  const isGenericDisplayName = (name?: string): boolean => {
    const n = (name || '').trim().toLowerCase();
    return !n || n === 'grade 9 student' || n === 'student' || /^student\s+[a-z0-9_-]{4,8}$/.test(n);
  };

  const hasDistinctRealUid = (candidateKey: string, incomingUid?: string): boolean => {
    if (!isRealFirebaseUid(incomingUid)) return false;
    const candidate = byKey.get(candidateKey);
    return Boolean(candidate && isRealFirebaseUid(candidate.uid) && candidate.uid !== incomingUid);
  };

  const upsert = (
    item: Partial<LeaderboardEntry> & {
      name: string;
      uid?: string;
      hasQuestionsAnswered?: boolean;
    },
    opts: { preferIncomingOnline?: boolean; sourceRank?: number } = {}
  ) => {
    const preferIncomingOnline = Boolean(opts.preferIncomingOnline);
    const sourceRank = opts.sourceRank ?? 0;
    const cleanName = (item.name || 'Grade 9 Student').trim() || 'Grade 9 Student';
    const normName = cleanName.toLowerCase();
    const numericId =
      item.userId || (item.uid ? stableNumericId(item.uid) : stableNumericId(normName));

    let key = item.uid ? uidToKey.get(item.uid) : undefined;
    if (!key && item.userId) {
      const idCandidate = idToKey.get(item.userId);
      if (idCandidate && !hasDistinctRealUid(idCandidate, item.uid)) {
        key = idCandidate;
      }
    }
    if (!key && normName !== 'grade 9 student' && !normName.startsWith('student ')) {
      const nameCandidate = nameToKey.get(normName);
      if (nameCandidate) {
        const candidateEntry = byKey.get(nameCandidate);
        const uidConflict = hasDistinctRealUid(nameCandidate, item.uid);
        const bothSmallLocalIds =
          !isRealFirebaseUid(item.uid) &&
          !isRealFirebaseUid(candidateEntry?.uid) &&
          Boolean(item.userId && candidateEntry?.userId && item.userId !== candidateEntry.userId);
        if (!uidConflict && !bothSmallLocalIds) {
          key = nameCandidate;
        }
      }
    }
    if (!key) {
      key = item.uid ? `cloud:${item.uid}` : `local:${numericId}`;
    }

    const prev = byKey.get(key);
    const incomingCanon = extractCanonicalStats(item);
    const mergedCanon = prev ? resolveMonotonicStats(prev.canonical, incomingCanon) : incomingCanon;
    const resolvedUid = isRealFirebaseUid(item.uid) ? item.uid : prev?.uid || item.uid;
    const hasQuestionsAnswered = Boolean(
      prev?.hasQuestionsAnswered ||
        item.hasQuestionsAnswered ||
        mergedCanon.questions_answered_v2 > 0
    );

    const lastActiveAt =
      [item.lastActiveAt, prev?.lastActiveAt]
        .filter((v): v is string => Boolean(v && v.trim()))
        .sort()
        .pop() || '';

    const isMe = Boolean(
      prev?.isCurrentUser ||
        item.isCurrentUser ||
        (viewer && numericId === viewer.id)
    );

    const online = preferIncomingOnline
      ? Boolean(item.online || isMe)
      : Boolean(prev?.online || item.online || isMe);

    const preMetrics = computeFairScoreMetrics({
      totalPoints: mergedCanon.total_points_v2,
      quizPoints: mergedCanon.quiz_points_v2,
      activityPoints: mergedCanon.activity_points_v2,
      quizzesCompleted: mergedCanon.quiz_attempt_count_v2,
      correctAnswers: mergedCanon.correct_answers_v2,
      questionsAnswered: mergedCanon.questions_answered_v2,
      legacyMissingQuestionsAnswered: !hasQuestionsAnswered,
    });
    const finalTotal = Math.max(
      mergedCanon.total_points_v2,
      mergedCanon.quiz_points_v2 + mergedCanon.activity_points_v2
    );
    const finalCanonical: CanonicalStatsV2 = {
      ...mergedCanon,
      total_points_v2: finalTotal,
      fair_score_v2: Math.max(mergedCanon.fair_score_v2, preMetrics.fairScore),
      correct_answers_v2: Math.max(mergedCanon.correct_answers_v2, preMetrics.correctAnswers),
      questions_answered_v2: Math.max(
        mergedCanon.questions_answered_v2,
        preMetrics.questionsAnswered
      ),
    };

    const incomingFreshMs = Math.max(
      Number(item.updated_at_ms || 0),
      parseTimestampMs(item.lastActiveAt)
    );
    const incomingAvatar =
      item.avatar_url !== undefined ? sanitizePortableAvatarUrl(item.avatar_url) : undefined;
    const prevAvatar = prev?.avatar_url ? sanitizePortableAvatarUrl(prev.avatar_url) : '';

    // Higher-authority remote/cloud sources beat stale local IndexedDB cache; among remote sources, prefer fresher timestamp or higher authority.
    const incomingWinsProfile =
      !prev ||
      sourceRank > prev._profileRank ||
      (sourceRank === prev._profileRank && incomingFreshMs >= prev._profileFreshMs);

    const resolvedName =
      isMe && viewer?.name?.trim()
        ? viewer.name.trim()
        : !isGenericDisplayName(cleanName) && (incomingWinsProfile || isGenericDisplayName(prev?.name))
        ? cleanName
        : prev?.name || cleanName;

    const resolvedGrade =
      isMe && viewer?.grade !== undefined
        ? viewer.grade || prev?.grade || ''
        : incomingWinsProfile
        ? item.grade !== undefined
          ? item.grade
          : prev?.grade || ''
        : prev?.grade || item.grade || '';

    const resolvedAvatar =
      isMe && viewer
        ? sanitizePortableAvatarUrl(viewer.avatar_url)
        : incomingWinsProfile
        ? incomingAvatar !== undefined
          ? incomingAvatar
          : prevAvatar
        : prevAvatar || incomingAvatar || '';

    const next: LeaderboardEntry & {
      uid?: string;
      hasQuestionsAnswered?: boolean;
      canonical: CanonicalStatsV2;
      _profileRank: number;
      _profileFreshMs: number;
    } = {
      uid: resolvedUid,
      rank: 0,
      userId: prev?.userId || numericId,
      name: resolvedName,
      grade: resolvedGrade,
      avatar_url: resolvedAvatar,
      online,
      totalPoints: finalCanonical.total_points_v2,
      quizPoints: finalCanonical.quiz_points_v2,
      activityPoints: finalCanonical.activity_points_v2,
      quizzesCompleted: finalCanonical.quiz_attempt_count_v2,
      correctAnswers: finalCanonical.correct_answers_v2,
      questionsAnswered: finalCanonical.questions_answered_v2,
      accuracyPercent: preMetrics.accuracyPercent,
      avgScorePercent: finalCanonical.avg_score_percent_v2,
      bestScorePercent: finalCanonical.best_score_percent_v2,
      fairScore: finalCanonical.fair_score_v2,
      activityScore: finalCanonical.activity_score_v2,
      total_points_v2: finalCanonical.total_points_v2,
      quiz_points_v2: finalCanonical.quiz_points_v2,
      activity_points_v2: finalCanonical.activity_points_v2,
      quiz_attempt_count_v2: finalCanonical.quiz_attempt_count_v2,
      questions_answered_v2: finalCanonical.questions_answered_v2,
      correct_answers_v2: finalCanonical.correct_answers_v2,
      avg_score_percent_v2: finalCanonical.avg_score_percent_v2,
      best_score_percent_v2: finalCanonical.best_score_percent_v2,
      fair_score_v2: finalCanonical.fair_score_v2,
      activity_score_v2: finalCanonical.activity_score_v2,
      state_version_v2: finalCanonical.state_version_v2,
      updated_at_ms: finalCanonical.updated_at_ms,
      lastActiveAt,
      badge: null,
      isCurrentUser: isMe,
      hasQuestionsAnswered,
      canonical: finalCanonical,
      _profileRank: prev ? Math.max(prev._profileRank, sourceRank) : sourceRank,
      _profileFreshMs: incomingWinsProfile
        ? Math.max(prev?._profileFreshMs || 0, incomingFreshMs)
        : prev?._profileFreshMs || incomingFreshMs,
    };

    byKey.set(key, next);
    if (next.uid) uidToKey.set(next.uid, key);
    if (item.uid) uidToKey.set(item.uid, key);
    idToKey.set(next.userId, key);
    if (normName !== 'grade 9 student' && !nameToKey.has(normName)) {
      nameToKey.set(normName, key);
    }
  };

  for (const row of localSnap?.leaderboard || []) {
    upsert({ ...row, hasQuestionsAnswered: (row.questionsAnswered ?? 0) > 0 }, { sourceRank: 0 });
  }
  for (const row of remoteSnap?.leaderboard || []) {
    upsert(
      { ...row, hasQuestionsAnswered: (row.questionsAnswered ?? 0) > 0 },
      { preferIncomingOnline: true, sourceRank: 1 }
    );
  }

  const viewerFbUid = extraCloud?.viewerFbUid || '';
  const viewerAcctKey = extraCloud?.viewerAcctKey || '';

  for (const cr of extraCloud?.cloudRows || []) {
    const isMe = Boolean(
      (viewerFbUid && cr.uid === viewerFbUid) ||
        (viewerAcctKey && cr.uid === viewerAcctKey) ||
        (viewer &&
          viewer.role === 'student' &&
          !viewer.isAdmin &&
          !isRealFirebaseUid(cr.uid) &&
          cr.name.trim().toLowerCase() === viewer.name.trim().toLowerCase())
    );
    upsert(
      {
        uid: cr.uid,
        name: cr.name,
        grade: cr.grade,
        avatar_url: cr.avatarUrl,
        online: isMe,
        totalPoints: cr.totalPoints,
        quizPoints: cr.quizPoints,
        activityPoints: cr.activityPoints,
        quizzesCompleted: cr.quizzesCompleted,
        correctAnswers: cr.correctAnswers,
        questionsAnswered: cr.questionsAnswered,
        avgScorePercent: cr.avgScorePercent,
        bestScorePercent: cr.bestScorePercent,
        fairScore: cr.fairScore,
        activityScore: cr.activityScore,
        state_version_v2: cr.state_version_v2,
        updated_at_ms: cr.updated_at_ms,
        lastActiveAt: cr.lastActiveAt,
        hasQuestionsAnswered: cr.questionsAnswered > 0,
        isCurrentUser: isMe,
      },
      { sourceRank: 3 }
    );
  }

  for (const cu of extraCloud?.cloudAdminUsers || []) {
    if (cu.role !== 'student' || cu.isAdmin) continue;
    if (cu.email.trim().toLowerCase() === MAIN_ADMIN_EMAIL) continue;
    upsert(
      {
        uid: cu.uid || cu.accountKey || cu.email,
        name: cu.name,
        grade: cu.grade,
        avatar_url: cu.avatarUrl,
        totalPoints: cu.totalPoints,
        quizPoints: cu.quizPoints,
        activityPoints: cu.activityPoints,
        quizzesCompleted: cu.quizzesCompleted,
        correctAnswers: cu.correctAnswers,
        questionsAnswered: cu.questionsAnswered ?? cu.correctAnswers,
        avgScorePercent: cu.avgScorePercent,
        bestScorePercent: cu.bestScorePercent,
        fairScore: cu.fairScore,
        activityScore: cu.activityScore,
        state_version_v2: cu.state_version_v2,
        updated_at_ms: cu.updated_at_ms,
        lastActiveAt: cu.lastActiveAt,
        hasQuestionsAnswered: cu.questionsAnswered > 0,
        isCurrentUser: Boolean(viewerFbUid && cu.uid && cu.uid === viewerFbUid),
      },
      { sourceRank: 4 }
    );
  }

  for (const cp of extraCloud?.cloudPeers || []) {
    if (cp.role !== 'student' || cp.isAdmin) continue;
    const isMe = Boolean(viewerFbUid && cp.uid === viewerFbUid);
    upsert(
      {
        uid: cp.uid,
        userId: cp.numericId,
        name: cp.name,
        grade: cp.grade,
        avatar_url: cp.avatarUrl,
        online: cp.online || isMe,
        lastActiveAt: cp.lastActiveAtIso,
        isCurrentUser: isMe,
      },
      { preferIncomingOnline: true, sourceRank: 2 }
    );
  }

  const merged: LeaderboardEntry[] = Array.from(byKey.values()).map((entry) => {
    const {
      canonical: _c,
      hasQuestionsAnswered: _h,
      uid: _u,
      _profileRank: _pr,
      _profileFreshMs: _pf,
      ...clean
    } = entry;
    return clean;
  });

  merged.sort(compareLeaderboardEntries);
  merged.forEach((entry, idx) => {
    entry.rank = idx + 1;
    entry.badge = computeCompetitionMedal(entry.rank);
  });

  const topStudent =
    merged.find(
      (e) =>
        (e.questionsAnswered ?? 0) > 0 || e.quizzesCompleted > 0 || e.totalPoints > 0
    ) || null;
  const mostActiveStudent =
    [...merged]
      .filter((e) => (e.activityScore ?? 0) > 0 || e.online)
      .sort((a, b) =>
        compareStudentsByActivity(
          {
            name: a.name,
            online: a.online,
            fairScore: a.fairScore ?? a.accuracyPercent,
            accuracyPercent: a.accuracyPercent,
            quizzesCompleted: a.quizzesCompleted,
            correctAnswers: a.correctAnswers,
            questionsAnswered: a.questionsAnswered ?? a.correctAnswers,
            activityScore: a.activityScore ?? 0,
          },
          {
            name: b.name,
            online: b.online,
            fairScore: b.fairScore ?? b.accuracyPercent,
            accuracyPercent: b.accuracyPercent,
            quizzesCompleted: b.quizzesCompleted,
            correctAnswers: b.correctAnswers,
            questionsAnswered: b.questionsAnswered ?? b.correctAnswers,
            activityScore: b.activityScore ?? 0,
          }
        )
      )[0] || null;

  const meEntry =
    merged.find((e) => (viewer && e.userId === viewer.id) || e.isCurrentUser) || null;
  const localMyCanon = extractCanonicalStats(localSnap?.myStats);
  const remoteMyCanon = extractCanonicalStats(remoteSnap?.myStats);
  const meEntryCanon = meEntry ? extractCanonicalStats(meEntry) : localMyCanon;
  const resolvedMyCanon = resolveMonotonicStats(
    resolveMonotonicStats(localMyCanon, remoteMyCanon),
    meEntryCanon
  );

  // Merge recent events cleanly without duplicates
  const seenEvents = new Set<string>();
  const combinedEvents = [
    ...(remoteSnap?.recentEvents || []),
    ...(localSnap?.recentEvents || []),
  ].filter((ev) => {
    const key = ev.event_key || String(ev.id);
    if (seenEvents.has(key)) return false;
    seenEvents.add(key);
    return true;
  });

  const meMetrics = computeFairScoreMetrics({
    totalPoints: resolvedMyCanon.total_points_v2,
    quizPoints: resolvedMyCanon.quiz_points_v2,
    activityPoints: resolvedMyCanon.activity_points_v2,
    quizzesCompleted: resolvedMyCanon.quiz_attempt_count_v2,
    correctAnswers: resolvedMyCanon.correct_answers_v2,
    questionsAnswered: resolvedMyCanon.questions_answered_v2,
    legacyMissingQuestionsAnswered: resolvedMyCanon.questions_answered_v2 === 0,
  });

  const maxVersion = Math.max(
    Number(localSnap?.state_version_v2 || 0),
    Number(remoteSnap?.state_version_v2 || 0),
    resolvedMyCanon.state_version_v2,
    1
  );

  return {
    ...base,
    leaderboard: merged,
    topThree: merged.slice(0, 3),
    topStudent,
    mostActiveStudent,
    myStats: {
      rank: meEntry?.rank ?? remoteSnap?.myStats?.rank ?? localSnap?.myStats?.rank ?? null,
      totalPoints: resolvedMyCanon.total_points_v2,
      quizPoints: resolvedMyCanon.quiz_points_v2,
      activityPoints: resolvedMyCanon.activity_points_v2,
      quizzesCompleted: resolvedMyCanon.quiz_attempt_count_v2,
      correctAnswers: resolvedMyCanon.correct_answers_v2,
      questionsAnswered: resolvedMyCanon.questions_answered_v2,
      accuracyPercent: meMetrics.accuracyPercent,
      avgScorePercent: resolvedMyCanon.avg_score_percent_v2,
      bestScorePercent: resolvedMyCanon.best_score_percent_v2,
      fairScore: Math.max(resolvedMyCanon.fair_score_v2, meMetrics.fairScore),
      activityScore: resolvedMyCanon.activity_score_v2,
      total_points_v2: resolvedMyCanon.total_points_v2,
      quiz_points_v2: resolvedMyCanon.quiz_points_v2,
      activity_points_v2: resolvedMyCanon.activity_points_v2,
      quiz_attempt_count_v2: resolvedMyCanon.quiz_attempt_count_v2,
      questions_answered_v2: resolvedMyCanon.questions_answered_v2,
      correct_answers_v2: resolvedMyCanon.correct_answers_v2,
      avg_score_percent_v2: resolvedMyCanon.avg_score_percent_v2,
      best_score_percent_v2: resolvedMyCanon.best_score_percent_v2,
      fair_score_v2: Math.max(resolvedMyCanon.fair_score_v2, meMetrics.fairScore),
      activity_score_v2: resolvedMyCanon.activity_score_v2,
      state_version_v2: maxVersion,
      updated_at_ms: Math.max(resolvedMyCanon.updated_at_ms, Date.now()),
      badge: meEntry?.badge ?? remoteSnap?.myStats?.badge ?? localSnap?.myStats?.badge ?? null,
      totalStudents: Math.max(merged.length, remoteSnap?.myStats?.totalStudents ?? 0),
    },
    recentEvents: combinedEvents.slice(0, 25),
    rules: remoteSnap?.rules || localSnap?.rules || emptyLeaderboardSnapshot().rules,
    generatedAt: new Date().toISOString(),
    updated_at_ms: Date.now(),
    state_version_v2: maxVersion,
  };
}

// ---------------- INDEXEDDB + FALLBACK STORAGE OPS ----------------
export async function getLocalCompetitionSnapshot(
  userId: number
): Promise<StoredUserStatsRecord | null> {
  if (!userId) return null;

  const db = await getDb();
  let rec: StoredUserStatsRecord | null = null;
  if (db) {
    try {
      rec = (await db.get('userStats', userId)) || null;
    } catch {
      rec = null;
    }
  }
  if (!rec) {
    const lsMap = readLsJson<Record<string, StoredUserStatsRecord>>(LS_USER_STATS_KEY, {});
    rec = lsMap[String(userId)] || null;
  }
  if (!rec) {
    rec = memUserStats.get(userId) || null;
  }
  // Hydrate from legacy competitionQueue cache on first migration
  if (!rec) {
    const legacy = await getCachedLeaderboard(userId).catch(() => null);
    if (legacy) {
      rec = {
        userId,
        snapshot: legacy,
        canonical: extractCanonicalStats(legacy.myStats),
        updatedAtMs: parseTimestampMs(legacy.generatedAt) || Date.now(),
      };
      await writeLocalCompetitionSnapshot(userId, legacy, { silent: true });
    }
  }
  if (rec) {
    memUserStats.set(userId, rec);
    updateAndEmitStatus(userId, {
      hasLocalData: true,
      lastLocalCommitMs: rec.updatedAtMs,
    });
  }
  return rec;
}

export async function writeLocalCompetitionSnapshot(
  userId: number,
  snapshot: CompetitionLeaderboardResponse,
  opts?: { silent?: boolean }
): Promise<StoredUserStatsRecord> {
  const nowMs = Date.now();
  const canonical = extractCanonicalStats({
    ...snapshot.myStats,
    updated_at_ms: Math.max(Number(snapshot.myStats?.updated_at_ms || 0), nowMs),
  });
  const record: StoredUserStatsRecord = {
    userId,
    snapshot: {
      ...snapshot,
      updated_at_ms: nowMs,
      state_version_v2: canonical.state_version_v2,
    },
    canonical,
    updatedAtMs: nowMs,
  };

  memUserStats.set(userId, record);

  const db = await getDb();
  if (db) {
    try {
      await db.put('userStats', record);
    } catch {
      // ignore idb write error, fallback below still runs
    }
  }
  const lsMap = readLsJson<Record<string, StoredUserStatsRecord>>(LS_USER_STATS_KEY, {});
  lsMap[String(userId)] = record;
  writeLsJson(LS_USER_STATS_KEY, lsMap);

  // Mirror into legacy competitionQueue cache so HomeView/offline reads stay aligned
  await saveCachedLeaderboard(userId, record.snapshot).catch(() => {});

  updateAndEmitStatus(userId, {
    hasLocalData: true,
    lastLocalCommitMs: nowMs,
  });

  if (!opts?.silent) {
    emitUserStatsLocal(record);
  }
  return record;
}

export async function getLocalAdminSnapshot(): Promise<StoredAdminSnapshotRecord | null> {
  const db = await getDb();
  let rec: StoredAdminSnapshotRecord | null = null;
  if (db) {
    try {
      rec = (await db.get('adminSnapshots', 'global')) || null;
    } catch {
      rec = null;
    }
  }
  if (!rec) {
    rec = readLsJson<StoredAdminSnapshotRecord | null>(LS_ADMIN_SNAPSHOT_KEY, null);
  }
  if (!rec) {
    rec = memAdminRecord;
  }
  if (rec) {
    memAdminRecord = rec;
  }
  return rec;
}

export async function writeLocalAdminSnapshot(
  snapshot: AdminDashboardSnapshot | null,
  allUsers: AdminUserRecord[],
  opts?: { silent?: boolean }
): Promise<StoredAdminSnapshotRecord> {
  const nowMs = Date.now();
  const rec: StoredAdminSnapshotRecord = {
    key: 'global',
    snapshot,
    allUsers,
    updatedAtMs: nowMs,
  };
  memAdminRecord = rec;

  const db = await getDb();
  if (db) {
    try {
      await db.put('adminSnapshots', rec);
    } catch {
      // ignore idb write error
    }
  }
  writeLsJson(LS_ADMIN_SNAPSHOT_KEY, rec);

  if (!opts?.silent) {
    emitAdminLocal(rec);
  }
  return rec;
}

const VIDEO_CURATION_META_KEY = 'video_curation_v1';
const LS_VIDEO_CURATION_BACKUP_KEY = 'grade9hub_video_curation_cache_v1';

export async function getIndexedDbVideoCuration(): Promise<VideoCurationState | null> {
  const db = await getDb();
  let fromMeta: VideoCurationState | null = null;
  if (db) {
    try {
      const rec = await db.get('syncMeta', VIDEO_CURATION_META_KEY);
      if (rec?.videoCuration) {
        fromMeta = rec.videoCuration;
      }
    } catch {
      fromMeta = null;
    }
  }
  if (!fromMeta) {
    fromMeta = readLsJson<VideoCurationState | null>(LS_VIDEO_CURATION_BACKUP_KEY, null);
  }
  return fromMeta;
}

export async function saveIndexedDbVideoCuration(
  curation: VideoCurationState
): Promise<void> {
  const db = await getDb();
  if (db) {
    try {
      const existing = await db.get('syncMeta', VIDEO_CURATION_META_KEY);
      await db.put('syncMeta', {
        key: VIDEO_CURATION_META_KEY,
        lastServerSyncMs: Math.max(existing?.lastServerSyncMs || 0, curation.updatedAtMs || 0, Date.now()),
        lastConsistencyCheckMs: existing?.lastConsistencyCheckMs || 0,
        lastMismatchRepairedAtMs: existing?.lastMismatchRepairedAtMs || 0,
        permissionDeniedScopes: existing?.permissionDeniedScopes || [],
        lastError: existing?.lastError ?? null,
        videoCuration: curation,
      });
    } catch {
      // ignore idb write errors; localStorage cache handles fallback
    }
  }
  writeLsJson(LS_VIDEO_CURATION_BACKUP_KEY, curation);
}

// ---------------- PENDING MUTATIONS & EXPONENTIAL BACKOFF ----------------
async function getPendingMutationsForUser(userId: number): Promise<PendingSyncMutation[]> {
  const map = new Map<string, PendingSyncMutation>();
  const db = await getDb();
  if (db) {
    try {
      const idbRows = await db.getAllFromIndex('pendingMutations', 'by-userId', userId);
      for (const r of idbRows) {
        if (r && r.mutationId) map.set(r.mutationId, r);
      }
    } catch {
      // ignore idb read error
    }
  }
  const lsRows = readLsJson<PendingSyncMutation[]>(LS_PENDING_MUTATIONS_KEY, []);
  for (const r of lsRows) {
    if (r && r.userId === userId && r.mutationId && !map.has(r.mutationId)) {
      map.set(r.mutationId, r);
    }
  }
  for (const r of memMutations.values()) {
    if (r.userId === userId && !map.has(r.mutationId)) {
      map.set(r.mutationId, r);
    }
  }
  return Array.from(map.values()).sort((a, b) => a.createdAtMs - b.createdAtMs);
}

async function putPendingMutation(m: PendingSyncMutation): Promise<void> {
  memMutations.set(m.mutationId, m);
  const db = await getDb();
  if (db) {
    try {
      await db.put('pendingMutations', m);
    } catch {
      // ignore idb error
    }
  }
  const lsRows = readLsJson<PendingSyncMutation[]>(LS_PENDING_MUTATIONS_KEY, []);
  const filtered = lsRows.filter((item) => item.mutationId !== m.mutationId);
  filtered.push(m);
  writeLsJson(LS_PENDING_MUTATIONS_KEY, filtered.slice(-150));
}

async function deletePendingMutations(mutationIds: string[]): Promise<void> {
  if (mutationIds.length === 0) return;
  const idSet = new Set(mutationIds);
  for (const id of mutationIds) {
    memMutations.delete(id);
  }
  const db = await getDb();
  if (db) {
    try {
      const tx = db.transaction('pendingMutations', 'readwrite');
      for (const id of mutationIds) {
        await tx.store.delete(id);
      }
      await tx.done;
    } catch {
      // ignore idb delete error
    }
  }
  const lsRows = readLsJson<PendingSyncMutation[]>(LS_PENDING_MUTATIONS_KEY, []);
  writeLsJson(
    LS_PENDING_MUTATIONS_KEY,
    lsRows.filter((item) => !idSet.has(item.mutationId))
  );
}

async function refreshPendingStatus(userId: number): Promise<{ count: number; points: number }> {
  const [mutations, legacySummary] = await Promise.all([
    getPendingMutationsForUser(userId),
    getQueuedPointsSummary(userId).catch(() => ({ count: 0, totalPendingPoints: 0, events: [] })),
  ]);
  const eventKeys = new Set(legacySummary.events.map((e) => e.eventKey));
  const extraMutations = mutations.filter(
    (m) => !m.payload.event?.eventKey || !eventKeys.has(m.payload.event.eventKey)
  );
  const count = legacySummary.count + extraMutations.length;
  const points =
    legacySummary.totalPendingPoints +
    extraMutations.reduce((s, m) => s + (Number(m.payload.event?.points) || 0), 0);
  updateAndEmitStatus(userId, { pendingCount: count, pendingPoints: points });
  return { count, points };
}

function buildCloudPayloadFromCanonical(c: CanonicalStatsV2): CloudSyncStatsInput {
  return {
    totalPoints: c.total_points_v2,
    quizPoints: c.quiz_points_v2,
    activityPoints: c.activity_points_v2,
    quizzesCompleted: c.quiz_attempt_count_v2,
    correctAnswers: c.correct_answers_v2,
    questionsAnswered: c.questions_answered_v2,
    avgScorePercent: c.avg_score_percent_v2,
    bestScorePercent: c.best_score_percent_v2,
    fairScore: c.fair_score_v2,
    activityScore: c.activity_score_v2,
    state_version_v2: c.state_version_v2,
    updated_at_ms: c.updated_at_ms,
  };
}

const flushLocks = new Map<number, Promise<void>>();
const backoffTimers = new Map<number, ReturnType<typeof setTimeout>>();

function scheduleBackoffRetry(user: User, attemptCount: number): void {
  const existingTimer = backoffTimers.get(user.id);
  if (existingTimer) clearTimeout(existingTimer);
  const delayMs = Math.min(60_000, 1_500 * Math.pow(2, Math.min(attemptCount, 5)));
  const nextRetryAtMs = Date.now() + delayMs;
  updateAndEmitStatus(user.id, {
    backoffAttempt: attemptCount,
    nextRetryAtMs,
  });
  const timer = setTimeout(() => {
    backoffTimers.delete(user.id);
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      void flushPendingMutationsWithBackoff(user);
    }
  }, delayMs);
  backoffTimers.set(user.id, timer);
}

export async function flushPendingMutationsWithBackoff(user: User): Promise<void> {
  if (!user?.id) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    updateAndEmitStatus(user.id, { phase: 'offline' });
    return;
  }

  const inFlight = flushLocks.get(user.id);
  if (inFlight) return inFlight;

  const runner = (async () => {
    try {
      const mutations = await getPendingMutationsForUser(user.id);
      const legacyQueued = await getQueuedPointEvents(user.id).catch(() => []);
      if (mutations.length === 0 && legacyQueued.length === 0) {
        await refreshPendingStatus(user.id);
        return;
      }

      updateAndEmitStatus(user.id, { phase: 'syncing' });

      // 1. Flush legacy competitionQueue point events to /api/competition/sync
      if (legacyQueued.length > 0) {
        const legacyRes = await withTimeout(
          flushCompetitionQueue(user.id).catch(() => null),
          9000,
          null
        );
        if (legacyRes?.snapshot) {
          const local = await getLocalCompetitionSnapshot(user.id);
          const merged = mergeCompetitionSnapshots(local?.snapshot || null, legacyRes.snapshot, user);
          await writeLocalCompetitionSnapshot(user.id, merged);
        }
      }

      await auth.authStateReady().catch(() => {});
      const trustedCloudNow = isTrustedCloudAuthUser(auth.currentUser);

      // 2. Process pending v2 mutations (quiz attempts & Firestore canonical sync)
      const nowMs = Date.now();
      const completedIds: string[] = [];
      let failedCount = 0;
      let maxAttempt = 0;
      let denied = false;
      let firestoreSyncedCanonical = false;
      let lastError: string | null = null;

      for (const m of mutations) {
        if (m.nextRetryAtMs > nowMs && m.attemptCount > 0) continue;

        let ok = false;
        let resultError: string | undefined;
        if (m.kind === 'quiz_outcome' && m.payload.quizAttempt) {
          const res = await withTimeout(
            recordQuizAttemptToCloud(
              m.payload.quizAttempt,
              buildCloudPayloadFromCanonical(m.payload.canonical),
              user
            ).catch((err) => ({
              ok: false,
              permissionDenied: isPermissionDeniedError(err),
              error: err instanceof Error ? err.message : String(err),
            })),
            8000,
            { ok: false, permissionDenied: false, error: 'Cloud quiz sync timed out' }
          );
          ok = res.ok;
          if (res.permissionDenied) denied = true;
          if ('error' in res && res.error) resultError = String(res.error);
        } else {
          const res = await withTimeout(
            syncCurrentUserToFirestore(
              user,
              buildCloudPayloadFromCanonical(m.payload.canonical)
            ).catch((err) => ({
              ok: false,
              permissionDenied: isPermissionDeniedError(err),
              error: err instanceof Error ? err.message : String(err),
            })),
            8000,
            { ok: false, permissionDenied: false, error: 'Cloud profile sync timed out' }
          );
          ok = res.ok;
          if (res.permissionDenied) denied = true;
          if (res.error) resultError = res.error;
        }

        if (ok) {
          firestoreSyncedCanonical = true;
        }
        if (resultError) {
          lastError = resultError;
        }

        if (ok || !trustedCloudNow) {
          completedIds.push(m.mutationId);
        } else {
          failedCount += 1;
          const nextAttempt = m.attemptCount + 1;
          maxAttempt = Math.max(maxAttempt, nextAttempt);
          await putPendingMutation({
            ...m,
            attemptCount: nextAttempt,
            nextRetryAtMs: Date.now() + Math.min(60_000, 1_500 * Math.pow(2, nextAttempt)),
            lastError: denied ? 'PERMISSION_DENIED' : lastError || 'Transient network sync error',
          });
        }
      }

      if (completedIds.length > 0) {
        await deletePendingMutations(completedIds);
      }

      // 3. Reconcile any remaining legacyQueued items if canonical stats were already persisted to Firestore
      // (prevents stuck "Syncing queued points..." banner when /api/competition/sync fails on static/iOS cookie blocks)
      const remainingLegacy = await getQueuedPointEvents(user.id).catch(() => []);
      if (remainingLegacy.length > 0 && trustedCloudNow) {
        if (!firestoreSyncedCanonical) {
          const localSnap = await getLocalCompetitionSnapshot(user.id);
          if (localSnap?.canonical) {
            const directSync = await withTimeout(
              syncCurrentUserToFirestore(
                user,
                buildCloudPayloadFromCanonical(localSnap.canonical)
              ).catch((err) => ({
                ok: false,
                permissionDenied: isPermissionDeniedError(err),
                error: err instanceof Error ? err.message : String(err),
              })),
              8000,
              { ok: false, permissionDenied: false, error: 'Direct canonical sync timed out' }
            );
            if (directSync.ok) {
              firestoreSyncedCanonical = true;
            } else {
              if (directSync.permissionDenied) denied = true;
              if (directSync.error) lastError = directSync.error;
            }
          }
        }

        if (firestoreSyncedCanonical) {
          await removeSyncedPointEvents(
            user.id,
            remainingLegacy.map((ev) => ev.eventKey)
          ).catch(() => {});
        } else {
          failedCount += 1;
          maxAttempt = Math.max(maxAttempt, 1);
        }
      } else if (remainingLegacy.length > 0 && !trustedCloudNow) {
        failedCount += 1;
        maxAttempt = Math.max(maxAttempt, 1);
      }

      await refreshPendingStatus(user.id);

      if (denied) {
        const prevScopes = defaultStatus(user.id).permissionDeniedScopes;
        updateAndEmitStatus(user.id, {
          phase: 'degraded',
          permissionDeniedScopes: Array.from(new Set([...prevScopes, 'firestore_write'])),
          lastError: 'Cloud sync restricted (PERMISSION_DENIED); data saved safely in local cache.',
        });
      } else if (failedCount > 0) {
        updateAndEmitStatus(user.id, {
          phase: 'degraded',
          lastError: lastError || 'Queued updates will retry automatically.',
        });
        scheduleBackoffRetry(user, maxAttempt);
      } else {
        updateAndEmitStatus(user.id, {
          phase: 'idle',
          backoffAttempt: 0,
          nextRetryAtMs: 0,
          lastError: null,
          lastServerSyncMs: Date.now(),
        });
      }
    } catch (err) {
      await refreshPendingStatus(user.id).catch(() => {});
      updateAndEmitStatus(user.id, {
        phase: 'degraded',
        lastError: err instanceof Error ? err.message : 'Sync interrupted; cached safely offline.',
      });
    }
  })();

  flushLocks.set(user.id, runner);
  try {
    await runner;
  } finally {
    flushLocks.delete(user.id);
  }
}

// ---------------- LOCAL-FIRST ATOMIC MUTATION WRITERS ----------------
function applyLocalCanonicalDeltaToSnapshot(
  user: User,
  existing: StoredUserStatsRecord | null,
  nextCanon: CanonicalStatsV2,
  newEventDescription?: { eventType: 'correct_answer' | 'quiz_completed' | 'curriculum_activity'; points: number; details: string; eventKey: string }
): CompetitionLeaderboardResponse {
  const base = existing?.snapshot || emptyLeaderboardSnapshot();
  const isStudent = user.role === 'student' && !user.isAdmin;
  const nowIso = new Date(nextCanon.updated_at_ms || Date.now()).toISOString();

  let updatedLeaderboard = [...base.leaderboard];
  if (isStudent) {
    const idx = updatedLeaderboard.findIndex(
      (e) => e.userId === user.id || e.isCurrentUser
    );
    const metrics = computeFairScoreMetrics({
      totalPoints: nextCanon.total_points_v2,
      quizPoints: nextCanon.quiz_points_v2,
      activityPoints: nextCanon.activity_points_v2,
      quizzesCompleted: nextCanon.quiz_attempt_count_v2,
      correctAnswers: nextCanon.correct_answers_v2,
      questionsAnswered: nextCanon.questions_answered_v2,
      legacyMissingQuestionsAnswered: nextCanon.questions_answered_v2 === 0,
    });
    const updatedRow: LeaderboardEntry = {
      rank: 0,
      userId: user.id,
      name: user.name,
      grade: user.grade || 'Grade 9',
      avatar_url: user.avatar_url || '',
      online: true,
      totalPoints: nextCanon.total_points_v2,
      quizPoints: nextCanon.quiz_points_v2,
      activityPoints: nextCanon.activity_points_v2,
      quizzesCompleted: nextCanon.quiz_attempt_count_v2,
      correctAnswers: nextCanon.correct_answers_v2,
      questionsAnswered: nextCanon.questions_answered_v2,
      accuracyPercent: metrics.accuracyPercent,
      avgScorePercent: nextCanon.avg_score_percent_v2,
      bestScorePercent: nextCanon.best_score_percent_v2,
      fairScore: nextCanon.fair_score_v2,
      activityScore: nextCanon.activity_score_v2,
      ...nextCanon,
      lastActiveAt: nowIso,
      badge: null,
      isCurrentUser: true,
    };
    if (idx >= 0) {
      updatedLeaderboard[idx] = { ...updatedLeaderboard[idx], ...updatedRow };
    } else {
      updatedLeaderboard.push(updatedRow);
    }
    updatedLeaderboard.sort(compareLeaderboardEntries);
    updatedLeaderboard = updatedLeaderboard.map((entry, i) => ({
      ...entry,
      rank: i + 1,
      badge: computeCompetitionMedal(i + 1),
    }));
  }

  const meEntry =
    updatedLeaderboard.find((e) => e.userId === user.id || e.isCurrentUser) || null;
  const meMetrics = computeFairScoreMetrics({
    totalPoints: nextCanon.total_points_v2,
    quizPoints: nextCanon.quiz_points_v2,
    activityPoints: nextCanon.activity_points_v2,
    quizzesCompleted: nextCanon.quiz_attempt_count_v2,
    correctAnswers: nextCanon.correct_answers_v2,
    questionsAnswered: nextCanon.questions_answered_v2,
    legacyMissingQuestionsAnswered: nextCanon.questions_answered_v2 === 0,
  });

  const nextEvents = newEventDescription && newEventDescription.points > 0
    ? [
        {
          id: Date.now(),
          event_key: newEventDescription.eventKey,
          event_type: newEventDescription.eventType,
          points: newEventDescription.points,
          chapter_number: null,
          details: newEventDescription.details,
          created_at: nowIso,
        },
        ...base.recentEvents.filter((e) => e.event_key !== newEventDescription.eventKey),
      ].slice(0, 25)
    : base.recentEvents;

  const topStudent =
    updatedLeaderboard.find(
      (e) =>
        (e.questionsAnswered ?? 0) > 0 || e.quizzesCompleted > 0 || e.totalPoints > 0
    ) || null;
  const mostActiveStudent =
    [...updatedLeaderboard]
      .filter((e) => (e.activityScore ?? 0) > 0 || e.online)
      .sort((a, b) =>
        compareStudentsByActivity(
          {
            name: a.name,
            online: a.online,
            fairScore: a.fairScore ?? a.accuracyPercent,
            accuracyPercent: a.accuracyPercent,
            quizzesCompleted: a.quizzesCompleted,
            correctAnswers: a.correctAnswers,
            questionsAnswered: a.questionsAnswered ?? a.correctAnswers,
            activityScore: a.activityScore ?? 0,
          },
          {
            name: b.name,
            online: b.online,
            fairScore: b.fairScore ?? b.accuracyPercent,
            accuracyPercent: b.accuracyPercent,
            quizzesCompleted: b.quizzesCompleted,
            correctAnswers: b.correctAnswers,
            questionsAnswered: b.questionsAnswered ?? b.correctAnswers,
            activityScore: b.activityScore ?? 0,
          }
        )
      )[0] || null;

  return {
    ...base,
    leaderboard: updatedLeaderboard,
    topThree: updatedLeaderboard.slice(0, 3),
    topStudent,
    mostActiveStudent,
    myStats: {
      rank: meEntry?.rank ?? base.myStats.rank ?? null,
      totalPoints: nextCanon.total_points_v2,
      quizPoints: nextCanon.quiz_points_v2,
      activityPoints: nextCanon.activity_points_v2,
      quizzesCompleted: nextCanon.quiz_attempt_count_v2,
      correctAnswers: nextCanon.correct_answers_v2,
      questionsAnswered: nextCanon.questions_answered_v2,
      accuracyPercent: meMetrics.accuracyPercent,
      avgScorePercent: nextCanon.avg_score_percent_v2,
      bestScorePercent: nextCanon.best_score_percent_v2,
      fairScore: nextCanon.fair_score_v2,
      activityScore: nextCanon.activity_score_v2,
      ...nextCanon,
      badge: meEntry?.badge ?? base.myStats.badge ?? null,
      totalStudents: updatedLeaderboard.length,
    },
    recentEvents: nextEvents,
    generatedAt: nowIso,
    updated_at_ms: nextCanon.updated_at_ms,
    state_version_v2: nextCanon.state_version_v2,
  };
}

export async function recordLocalAnswerOutcome(
  user: User | null | undefined,
  input: {
    questionId: number;
    selectedOption: 'A' | 'B' | 'C' | 'D';
    isCorrect: boolean;
    pointsAwarded: number;
    chapterNumber?: number | null;
    details?: string;
    isOffline?: boolean;
    serverTotalPoints?: number;
  }
): Promise<void> {
  if (!user?.id) return;
  const existing = await getLocalCompetitionSnapshot(user.id);
  const prev = existing?.canonical || extractCanonicalStats(null);
  const pts = Math.max(0, Math.round(Number(input.pointsAwarded) || 0));

  const nextQuizPts = prev.quiz_points_v2 + pts;
  const nextTotal = Math.max(
    prev.total_points_v2 + pts,
    Number(input.serverTotalPoints || 0),
    nextQuizPts + prev.activity_points_v2
  );
  const nextAnswered = prev.questions_answered_v2 + 1;
  const nextCorrect = prev.correct_answers_v2 + (input.isCorrect ? 1 : 0);
  const computed = computeStudentFairMetrics({
    correctAnswers: nextCorrect,
    questionsAnswered: nextAnswered,
    quizzesCompleted: prev.quiz_attempt_count_v2,
    avgScorePercent: prev.avg_score_percent_v2,
    bestScorePercent: prev.best_score_percent_v2,
    activityPoints: prev.activity_points_v2,
  });

  const nowMs = Date.now();
  const nextCanon: CanonicalStatsV2 = {
    total_points_v2: nextTotal,
    quiz_points_v2: nextQuizPts,
    activity_points_v2: prev.activity_points_v2,
    quiz_attempt_count_v2: prev.quiz_attempt_count_v2,
    questions_answered_v2: computed.questionsAnswered,
    correct_answers_v2: computed.correctAnswers,
    avg_score_percent_v2: computed.avgScorePercent,
    best_score_percent_v2: computed.bestScorePercent,
    fair_score_v2: computed.fairScore,
    activity_score_v2: Math.max(prev.activity_score_v2, computed.activityScore),
    state_version_v2: Math.max(prev.state_version_v2 + 1, nextTotal + computed.quizzesCompleted + computed.questionsAnswered),
    updated_at_ms: nowMs,
  };

  const eventKey = `ans-${user.id}-${input.questionId}-${nowMs}-${Math.random().toString(36).slice(2, 6)}`;
  const updatedSnap = applyLocalCanonicalDeltaToSnapshot(
    user,
    existing,
    nextCanon,
    pts > 0
      ? {
          eventKey,
          eventType: 'correct_answer',
          points: pts,
          details: input.details || `Question #${input.questionId}`,
        }
      : undefined
  );

  // 1. Atomic write to IndexedDB FIRST + notify UI subscribers immediately
  await writeLocalCompetitionSnapshot(user.id, updatedSnap);

  // 2. Enqueue server/cloud sync mutation
  const evPayload =
    input.isOffline && input.isCorrect && pts > 0
      ? {
          eventKey,
          eventType: 'correct_answer' as const,
          points: pts,
          chapterNumber: input.chapterNumber ?? null,
          questionId: input.questionId,
          selectedOption: input.selectedOption,
          details: input.details || `Question #${input.questionId}`,
          createdAt: new Date(nowMs).toISOString(),
        }
      : undefined;

  if (evPayload) {
    await enqueuePointEvent(user.id, evPayload);
  }

  await putPendingMutation({
    mutationId: eventKey,
    userId: user.id,
    kind: 'answer_outcome',
    payload: {
      ...(evPayload ? { event: evPayload } : {}),
      canonical: nextCanon,
    },
    attemptCount: 0,
    nextRetryAtMs: 0,
    createdAtMs: nowMs,
  });

  await refreshPendingStatus(user.id);
  if (!input.isOffline && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
    void flushPendingMutationsWithBackoff(user);
  }
}

export async function recordLocalQuizOutcome(
  user: User | null | undefined,
  input: {
    mode: 'all_chapters' | 'chapter' | 'general';
    chapterNumber: number | null;
    totalQuestions: number;
    correctCount: number;
    scorePercent: number;
    pointsAwarded: number;
    answers?: Record<string, string>;
    details?: string;
    isOffline?: boolean;
    serverTotalPoints?: number;
  }
): Promise<void> {
  if (!user?.id) return;
  const existing = await getLocalCompetitionSnapshot(user.id);
  const prev = existing?.canonical || extractCanonicalStats(null);
  const pts = Math.max(0, Math.round(Number(input.pointsAwarded) || 0));

  const nextQuizzes = prev.quiz_attempt_count_v2 + 1;
  const nextAvg =
    prev.quiz_attempt_count_v2 > 0
      ? Math.round(
          ((prev.avg_score_percent_v2 * prev.quiz_attempt_count_v2 + input.scorePercent) /
            nextQuizzes) *
            10
        ) / 10
      : Math.round(input.scorePercent * 10) / 10;
  const nextBest = Math.max(prev.best_score_percent_v2, input.scorePercent, nextAvg);
  const nextQuizPts = prev.quiz_points_v2 + pts;
  const nextTotal = Math.max(
    prev.total_points_v2 + pts,
    Number(input.serverTotalPoints || 0),
    nextQuizPts + prev.activity_points_v2
  );
  // Ensure quiz questions & correct answers are never lower than cumulative sum if user used Submit directly
  const nextAnswered = Math.max(prev.questions_answered_v2, input.totalQuestions);
  const nextCorrect = Math.max(prev.correct_answers_v2, input.correctCount);

  const computed = computeStudentFairMetrics({
    correctAnswers: nextCorrect,
    questionsAnswered: nextAnswered,
    quizzesCompleted: nextQuizzes,
    avgScorePercent: nextAvg,
    bestScorePercent: nextBest,
    activityPoints: prev.activity_points_v2,
  });

  const nowMs = Date.now();
  const nextCanon: CanonicalStatsV2 = {
    total_points_v2: nextTotal,
    quiz_points_v2: nextQuizPts,
    activity_points_v2: prev.activity_points_v2,
    quiz_attempt_count_v2: computed.quizzesCompleted,
    questions_answered_v2: computed.questionsAnswered,
    correct_answers_v2: computed.correctAnswers,
    avg_score_percent_v2: computed.avgScorePercent,
    best_score_percent_v2: computed.bestScorePercent,
    fair_score_v2: computed.fairScore,
    activity_score_v2: Math.max(prev.activity_score_v2, computed.activityScore),
    state_version_v2: Math.max(
      prev.state_version_v2 + 1,
      nextTotal + computed.quizzesCompleted + computed.questionsAnswered
    ),
    updated_at_ms: nowMs,
  };

  const eventKey = `quiz-${user.id}-${input.mode}-${input.chapterNumber ?? 'all'}-${nowMs}`;
  const updatedSnap = applyLocalCanonicalDeltaToSnapshot(user, existing, nextCanon, {
    eventKey,
    eventType: 'quiz_completed',
    points: pts,
    details: input.details || `${input.mode} (${input.correctCount}/${input.totalQuestions})`,
  });

  // 1. Atomic write to IndexedDB FIRST + notify UI immediately
  await writeLocalCompetitionSnapshot(user.id, updatedSnap);

  // 2. Queue offline/cloud attempt sync
  const evPayload = input.isOffline
    ? {
        eventKey,
        eventType: 'quiz_completed' as const,
        points: pts,
        chapterNumber: input.chapterNumber,
        mode: input.mode,
        answers: input.answers,
        details:
          input.details || `${input.mode} (${input.correctCount}/${input.totalQuestions})`,
        createdAt: new Date(nowMs).toISOString(),
      }
    : undefined;

  if (evPayload) {
    await enqueuePointEvent(user.id, evPayload);
  }

  await putPendingMutation({
    mutationId: eventKey,
    userId: user.id,
    kind: 'quiz_outcome',
    payload: {
      ...(evPayload ? { event: evPayload } : {}),
      quizAttempt: {
        mode: input.mode,
        chapterNumber: input.chapterNumber,
        totalQuestions: input.totalQuestions,
        correctCount: input.correctCount,
        scorePercent: input.scorePercent,
        pointsAwarded: pts,
      },
      canonical: nextCanon,
    },
    attemptCount: 0,
    nextRetryAtMs: 0,
    createdAtMs: nowMs,
  });

  await refreshPendingStatus(user.id);
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    void flushPendingMutationsWithBackoff(user);
  }
}

export async function recordLocalActivityPoints(
  user: User | null | undefined,
  input: {
    eventKey: string;
    points: number;
    chapterNumber?: number | null;
    details: string;
  }
): Promise<void> {
  if (!user?.id) return;
  const existing = await getLocalCompetitionSnapshot(user.id);
  const prev = existing?.canonical || extractCanonicalStats(null);
  const pts = Math.max(1, Math.round(Number(input.points) || 0));

  const nextActPts = prev.activity_points_v2 + pts;
  const nextTotal = Math.max(prev.total_points_v2 + pts, prev.quiz_points_v2 + nextActPts);
  const computed = computeStudentFairMetrics({
    correctAnswers: prev.correct_answers_v2,
    questionsAnswered: prev.questions_answered_v2,
    quizzesCompleted: prev.quiz_attempt_count_v2,
    avgScorePercent: prev.avg_score_percent_v2,
    bestScorePercent: prev.best_score_percent_v2,
    activityPoints: nextActPts,
  });

  const nowMs = Date.now();
  const nextCanon: CanonicalStatsV2 = {
    total_points_v2: nextTotal,
    quiz_points_v2: prev.quiz_points_v2,
    activity_points_v2: nextActPts,
    quiz_attempt_count_v2: prev.quiz_attempt_count_v2,
    questions_answered_v2: prev.questions_answered_v2,
    correct_answers_v2: prev.correct_answers_v2,
    avg_score_percent_v2: prev.avg_score_percent_v2,
    best_score_percent_v2: prev.best_score_percent_v2,
    fair_score_v2: computed.fairScore,
    activity_score_v2: Math.max(prev.activity_score_v2 + pts, computed.activityScore),
    state_version_v2: Math.max(
      prev.state_version_v2 + 1,
      nextTotal + computed.quizzesCompleted + computed.questionsAnswered
    ),
    updated_at_ms: nowMs,
  };

  const updatedSnap = applyLocalCanonicalDeltaToSnapshot(user, existing, nextCanon, {
    eventKey: input.eventKey,
    eventType: 'curriculum_activity',
    points: pts,
    details: input.details,
  });

  await writeLocalCompetitionSnapshot(user.id, updatedSnap);

  const evPayload = {
    eventKey: input.eventKey,
    eventType: 'curriculum_activity' as const,
    points: pts,
    chapterNumber: input.chapterNumber ?? null,
    details: input.details,
    createdAt: new Date(nowMs).toISOString(),
  };

  await enqueuePointEvent(user.id, evPayload);
  await putPendingMutation({
    mutationId: input.eventKey,
    userId: user.id,
    kind: 'activity_points',
    payload: {
      event: evPayload,
      canonical: nextCanon,
    },
    attemptCount: 0,
    nextRetryAtMs: 0,
    createdAtMs: nowMs,
  });

  await refreshPendingStatus(user.id);
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    void flushPendingMutationsWithBackoff(user);
  }
}

// ---------------- HYBRID SERVER-FIRST SYNC PIPELINE ----------------
const activeHybridSyncs = new Map<number, Promise<StoredUserStatsRecord | null>>();

export async function syncUserStatsHybrid(
  user: User | null | undefined,
  opts?: { flushPending?: boolean; reason?: string }
): Promise<StoredUserStatsRecord | null> {
  if (!user?.id) return null;

  const existingLock = activeHybridSyncs.get(user.id);
  if (existingLock) return existingLock;

  const runner = (async () => {
    const localRec = await getLocalCompetitionSnapshot(user.id);
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      updateAndEmitStatus(user.id, { phase: 'offline' });
      return localRec;
    }

    updateAndEmitStatus(user.id, { phase: 'syncing' });

    try {
      if (opts?.flushPending !== false) {
        await withTimeout(
          flushPendingMutationsWithBackoff(user).catch(() => {}),
          10_000,
          undefined
        );
      }

      await auth.authStateReady().catch(() => {});
      const fbUser = auth.currentUser;
      const hasTrustedCloud = isTrustedCloudAuthUser(fbUser);
      const isPrivileged =
        Boolean(fbUser?.emailVerified) && (user.role === 'teacher' || Boolean(user.isAdmin));

      const permissionDeniedScopes = new Set(defaultStatus(user.id).permissionDeniedScopes);
      let hadTransientError = false;

      const [
        apiRes,
        cloudLbRes,
        cloudPeersRes,
        cloudProfileRes,
        viewerAcctKey,
      ] = await Promise.all([
        withTimeout(
          apiFetch<CompetitionLeaderboardResponse>('/api/competition/leaderboard')
            .then((res) => ({ ok: true as const, data: res }))
            .catch(() => {
              hadTransientError = true;
              return { ok: false as const, data: null };
            }),
          8000,
          (() => {
            hadTransientError = true;
            return { ok: false as const, data: null };
          })()
        ),
        hasTrustedCloud
          ? withTimeout(fetchFirestoreLeaderboardFromServer(), 8000, {
              ok: false,
              data: [],
              fromServer: false,
              permissionDenied: false,
            })
          : Promise.resolve({
              ok: false,
              data: [],
              fromServer: false,
              permissionDenied: false,
            }),
        hasTrustedCloud
          ? withTimeout(fetchAllPeerPresenceFromServer(), 8000, {
              ok: false,
              data: [],
              fromServer: false,
              permissionDenied: false,
            })
          : Promise.resolve({
              ok: false,
              data: [],
              fromServer: false,
              permissionDenied: false,
            }),
        hasTrustedCloud && fbUser?.uid
          ? withTimeout(fetchUserStatsFromServer(fbUser.uid), 8000, {
              ok: false,
              data: { profile: null, attempts: [] },
              fromServer: false,
              permissionDenied: false,
            })
          : Promise.resolve({
              ok: false,
              data: { profile: null, attempts: [] },
              fromServer: false,
              permissionDenied: false,
            }),
        user.email ? sha256AccountKey(user.email).catch(() => '') : Promise.resolve(''),
      ]);

      if (cloudLbRes.permissionDenied) permissionDeniedScopes.add('leaderboard_entries');
      if (cloudPeersRes.permissionDenied) permissionDeniedScopes.add('peer_presence');
      if (cloudProfileRes.permissionDenied) permissionDeniedScopes.add('users_profile');

      const latestLocal = await getLocalCompetitionSnapshot(user.id);
      const remoteApiSnap = apiRes.ok ? apiRes.data : null;

      // Incorporate user's own cloud profile stats if higher than API / local
      let mergedSnap = mergeCompetitionSnapshots(
        latestLocal?.snapshot || null,
        remoteApiSnap,
        user,
        {
          cloudRows: cloudLbRes.data,
          cloudPeers: cloudPeersRes.data,
          viewerAcctKey,
          viewerFbUid: fbUser?.uid || '',
        }
      );

      if (cloudProfileRes.data.profile) {
        const pCanon = extractCanonicalStats(cloudProfileRes.data.profile);
        const curCanon = extractCanonicalStats(mergedSnap.myStats);
        const resolvedCanon = resolveMonotonicStats(curCanon, pCanon);
        mergedSnap = applyLocalCanonicalDeltaToSnapshot(
          user,
          {
            userId: user.id,
            snapshot: mergedSnap,
            canonical: curCanon,
            updatedAtMs: Date.now(),
          },
          resolvedCanon
        );
      }

      const stored = await writeLocalCompetitionSnapshot(user.id, mergedSnap);

      // Consistency check: if cloud profile is missing OR local canonical is strictly higher than Firestore server profile, push async
      if (hasTrustedCloud && cloudProfileRes.ok) {
        const serverCanon = cloudProfileRes.data.profile
          ? extractCanonicalStats(cloudProfileRes.data.profile)
          : null;
        if (
          !serverCanon ||
          stored.canonical.total_points_v2 > serverCanon.total_points_v2 ||
          stored.canonical.quiz_attempt_count_v2 > serverCanon.quiz_attempt_count_v2 ||
          stored.canonical.questions_answered_v2 > serverCanon.questions_answered_v2
        ) {
          void syncCurrentUserToFirestore(
            user,
            buildCloudPayloadFromCanonical(stored.canonical)
          ).catch(() => {});
        }
      }

      const deniedList = Array.from(permissionDeniedScopes);
      const nextPhase: DataSyncStatePhase =
        deniedList.length > 0 || hadTransientError ? 'degraded' : 'idle';

      updateAndEmitStatus(user.id, {
        phase: nextPhase,
        lastServerSyncMs: Date.now(),
        permissionDeniedScopes: deniedList,
        lastError:
          deniedList.length > 0
            ? 'Some cloud permissions are restricted; local cache preserved.'
            : hadTransientError
            ? 'Showing cached data while reconnecting to server.'
            : null,
      });

      await refreshPendingStatus(user.id);
      return stored;
    } catch (err) {
      updateAndEmitStatus(user.id, {
        phase: 'degraded',
        lastError: err instanceof Error ? err.message : 'Sync interrupted; using cached stats.',
      });
      return localRec;
    }
  })();

  activeHybridSyncs.set(user.id, runner);
  try {
    return await runner;
  } finally {
    activeHybridSyncs.delete(user.id);
  }
}

// ---------------- ADMIN LOCAL-FIRST HYBRID SYNC ----------------
export function mergeAdminStudents(
  baseStudents: AdminStudentPerformance[],
  cloudAccounts: Array<{
    uid?: string;
    accountKey?: string;
    email: string;
    name: string;
    role: 'student' | 'teacher';
    isAdmin: boolean;
    grade: string;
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
    state_version_v2?: number;
    updated_at_ms?: number;
    lastLoginAt: string;
    lastActiveAt: string;
  }>,
  cloudPeers: Array<{
    uid: string;
    numericId: number;
    name: string;
    role: 'student' | 'teacher';
    isAdmin: boolean;
    grade: string;
    avatarUrl: string;
    online: boolean;
    currentSection: string;
    lastActiveAtIso: string;
  }>,
  cloudLeaderboard: Array<{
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
    state_version_v2?: number;
    updated_at_ms?: number;
    lastActiveAt: string;
  }>
): AdminStudentPerformance[] {
  const byKey = new Map<string, AdminStudentPerformance>();
  const metaByKey = new Map<string, { rank: number; freshMs: number }>();
  const emailToKey = new Map<string, string>();
  const nameToKey = new Map<string, string>();
  const uidToKey = new Map<string, string>();
  const keyToUid = new Map<string, string>();

  const hasMergeConflict = (candidateKey: string, cleanEmail: string, uid: string): boolean => {
    const candidate = byKey.get(candidateKey);
    if (!candidate) return false;
    const candidateEmail = (candidate.email || '').trim().toLowerCase();
    const candidateUid = keyToUid.get(candidateKey) || '';
    if (cleanEmail && candidateEmail && cleanEmail !== candidateEmail) return true;
    if (isRealFirebaseUid(uid) && isRealFirebaseUid(candidateUid) && uid !== candidateUid) {
      return true;
    }
    return false;
  };

  const upsert = (
    item: Partial<AdminStudentPerformance> & { name: string; uid?: string; email?: string },
    sourceRank = 0
  ) => {
    const cleanEmail = (item.email || '').trim().toLowerCase();
    const cleanName = (item.name || 'Grade 9 Student').trim() || 'Grade 9 Student';
    const normName = cleanName.toLowerCase();
    const uid = (item.uid || '').trim();

    let key: string | undefined =
      (cleanEmail && emailToKey.get(cleanEmail)) || (uid && uidToKey.get(uid)) || undefined;

    if (key && hasMergeConflict(key, cleanEmail, uid)) {
      key = undefined;
    }

    if (!key && normName !== 'grade 9 student' && !normName.startsWith('student ')) {
      const nameCandidate = nameToKey.get(normName);
      if (nameCandidate && !hasMergeConflict(nameCandidate, cleanEmail, uid)) {
        key = nameCandidate;
      }
    }

    if (!key) {
      key = cleanEmail
        ? `email:${cleanEmail}`
        : uid
        ? `uid:${uid}`
        : `id:${item.id || stableNumericId(normName)}`;
    }

    const prev = byKey.get(key);
    const prevMeta = metaByKey.get(key);
    const mergedCanon = prev
      ? resolveMonotonicStats(extractCanonicalStats(prev), extractCanonicalStats(item))
      : extractCanonicalStats(item);

    const lastActive =
      [item.lastActiveAt, prev?.lastActiveAt]
        .filter((v): v is string => Boolean(v && v.trim()))
        .sort()
        .pop() || '';
    const lastLogin =
      [item.lastLoginAt, prev?.lastLoginAt]
        .filter((v): v is string => Boolean(v && v.trim()))
        .sort()
        .pop() || '';

    const isGeneric = (n?: string) =>
      !n || n.toLowerCase() === 'grade 9 student' || n.toLowerCase().startsWith('student ');
    const incomingFreshMs = Math.max(
      Number(item.updated_at_ms || 0),
      parseTimestampMs(item.lastActiveAt)
    );
    const incomingWinsProfile =
      !prev ||
      !prevMeta ||
      sourceRank > prevMeta.rank ||
      (sourceRank === prevMeta.rank && incomingFreshMs >= prevMeta.freshMs);

    const resolvedName =
      !isGeneric(cleanName) && (incomingWinsProfile || isGeneric(prev?.name))
        ? cleanName
        : prev?.name || cleanName;
    const incomingAvatar =
      item.avatar_url !== undefined ? sanitizePortableAvatarUrl(item.avatar_url) : undefined;
    const prevAvatar = prev?.avatar_url ? sanitizePortableAvatarUrl(prev.avatar_url) : '';
    const resolvedAvatar = incomingWinsProfile
      ? incomingAvatar !== undefined
        ? incomingAvatar
        : prevAvatar
      : prevAvatar || incomingAvatar || '';

    const next: AdminStudentPerformance = {
      id: prev?.id || item.id || stableNumericId(cleanEmail || uid || normName),
      name: resolvedName,
      email: cleanEmail || prev?.email || '',
      grade: incomingWinsProfile
        ? item.grade !== undefined
          ? item.grade || 'Grade 9'
          : prev?.grade || 'Grade 9'
        : prev?.grade || item.grade || 'Grade 9',
      avatar_url: resolvedAvatar,
      online: Boolean(prev?.online || item.online),
      currentSection: item.currentSection || prev?.currentSection || '',
      lastActiveAt: lastActive,
      lastLoginAt: lastLogin,
      isRestricted: Boolean(item.isRestricted ?? prev?.isRestricted ?? false),
      restrictionReason: item.restrictionReason ?? prev?.restrictionReason ?? '',
      quizzesCompleted: mergedCanon.quiz_attempt_count_v2,
      questionsAnswered: mergedCanon.questions_answered_v2,
      correctAnswers: mergedCanon.correct_answers_v2,
      accuracyPercent:
        mergedCanon.questions_answered_v2 > 0
          ? Math.round(
              (mergedCanon.correct_answers_v2 / mergedCanon.questions_answered_v2) * 1000
            ) / 10
          : mergedCanon.avg_score_percent_v2,
      avgScorePercent: mergedCanon.avg_score_percent_v2,
      bestScorePercent: mergedCanon.best_score_percent_v2,
      teacherMessagesCount: Math.max(
        prev?.teacherMessagesCount || 0,
        Number(item.teacherMessagesCount || 0)
      ),
      aiTutorTurns: Math.max(prev?.aiTutorTurns || 0, Number(item.aiTutorTurns || 0)),
      performanceScore: mergedCanon.fair_score_v2,
      fairScore: mergedCanon.fair_score_v2,
      activityScore: mergedCanon.activity_score_v2,
      totalPoints: mergedCanon.total_points_v2,
      quizPoints: mergedCanon.quiz_points_v2,
      activityPoints: mergedCanon.activity_points_v2,
      ...mergedCanon,
    };

    byKey.set(key, next);
    metaByKey.set(key, {
      rank: prevMeta ? Math.max(prevMeta.rank, sourceRank) : sourceRank,
      freshMs: incomingWinsProfile
        ? Math.max(prevMeta?.freshMs || 0, incomingFreshMs)
        : prevMeta?.freshMs || incomingFreshMs,
    });
    if (next.email) emailToKey.set(next.email, key);
    if (uid) {
      uidToKey.set(uid, key);
      if (!keyToUid.has(key) || isRealFirebaseUid(uid)) {
        keyToUid.set(key, uid);
      }
    }
    if (normName !== 'grade 9 student' && !normName.startsWith('student ') && !nameToKey.has(normName)) {
      nameToKey.set(normName, key);
    }
  };

  for (const s of baseStudents) {
    upsert(s, 0);
  }
  for (const ca of cloudAccounts) {
    if (ca.role === 'teacher' || ca.isAdmin) continue;
    if ((ca.email || '').toLowerCase() === MAIN_ADMIN_EMAIL) continue;
    upsert(
      {
        uid: ca.uid || ca.accountKey,
        id: ca.uid ? stableNumericId(ca.uid) : ca.email ? stableNumericId(ca.email) : stableNumericId(ca.name),
        name: ca.name,
        email: ca.email,
        grade: ca.grade,
        avatar_url: ca.avatarUrl,
        isRestricted: ca.isRestricted,
        restrictionReason: ca.restrictionReason,
        totalPoints: ca.totalPoints,
        quizPoints: ca.quizPoints,
        activityPoints: ca.activityPoints,
        quizzesCompleted: ca.quizzesCompleted,
        correctAnswers: ca.correctAnswers,
        questionsAnswered: ca.questionsAnswered,
        avgScorePercent: ca.avgScorePercent,
        bestScorePercent: ca.bestScorePercent,
        fairScore: ca.fairScore,
        activityScore: ca.activityScore,
        state_version_v2: ca.state_version_v2,
        updated_at_ms: ca.updated_at_ms,
        lastLoginAt: ca.lastLoginAt,
        lastActiveAt: ca.lastActiveAt,
      },
      3
    );
  }
  for (const lb of cloudLeaderboard) {
    upsert(
      {
        uid: lb.uid,
        id: stableNumericId(lb.uid),
        name: lb.name,
        grade: lb.grade,
        avatar_url: lb.avatarUrl,
        totalPoints: lb.totalPoints,
        quizPoints: lb.quizPoints,
        activityPoints: lb.activityPoints,
        quizzesCompleted: lb.quizzesCompleted,
        correctAnswers: lb.correctAnswers,
        questionsAnswered: lb.questionsAnswered,
        avgScorePercent: lb.avgScorePercent,
        bestScorePercent: lb.bestScorePercent,
        fairScore: lb.fairScore,
        activityScore: lb.activityScore,
        state_version_v2: lb.state_version_v2,
        updated_at_ms: lb.updated_at_ms,
        lastActiveAt: lb.lastActiveAt,
      },
      2
    );
  }
  for (const cp of cloudPeers) {
    if (cp.role === 'teacher' || cp.isAdmin) continue;
    upsert(
      {
        uid: cp.uid,
        id: cp.numericId,
        name: cp.name,
        grade: cp.grade,
        avatar_url: cp.avatarUrl,
        online: cp.online,
        currentSection: cp.currentSection,
        lastActiveAt: cp.lastActiveAtIso,
      },
      1
    );
  }

  const toRankable = (s: AdminStudentPerformance) => ({
    name: s.name,
    online: s.online,
    fairScore: s.fairScore ?? s.performanceScore ?? 0,
    accuracyPercent: s.accuracyPercent,
    avgScorePercent: s.avgScorePercent,
    totalPoints: s.totalPoints ?? 0,
    quizzesCompleted: s.quizzesCompleted,
    correctAnswers: s.correctAnswers,
    questionsAnswered: s.questionsAnswered,
    activityScore: s.activityScore ?? 0,
  });

  return Array.from(byKey.values()).sort(
    (a, b) =>
      Number(b.online) - Number(a.online) ||
      compareStudentsByFairRank(toRankable(a), toRankable(b)) ||
      compareStudentsByActivity(toRankable(a), toRankable(b))
  );
}

export async function syncAdminStatsHybrid(
  currentUser: User | null | undefined,
  initialSnapshot: AdminDashboardSnapshot | null = null
): Promise<StoredAdminSnapshotRecord | null> {
  if (!currentUser || (currentUser.role !== 'teacher' && !currentUser.isAdmin)) {
    return null;
  }

  const localAdmin = await getLocalAdminSnapshot();
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return localAdmin;
  }

  const [dashRes, usersPayload, cloudUsersRes, cloudPeersRes, cloudLbRes] = await Promise.all([
    withTimeout(
      apiFetch<AdminDashboardSnapshot>('/api/admin/dashboard').catch(() => null),
      8000,
      null
    ),
    withTimeout(
      apiFetch<{ users?: AdminUserRecord[] } | AdminUserRecord[]>('/api/admin/users').catch(
        () => null
      ),
      8000,
      null
    ),
    withTimeout(fetchCloudRegisteredUsersAsAdminFromServer(), 8000, {
      ok: false,
      data: [],
      fromServer: false,
      permissionDenied: false,
    }),
    withTimeout(fetchAllPeerPresenceFromServer(), 8000, {
      ok: false,
      data: [],
      fromServer: false,
      permissionDenied: false,
    }),
    withTimeout(fetchFirestoreLeaderboardFromServer(), 8000, {
      ok: false,
      data: [],
      fromServer: false,
      permissionDenied: false,
    }),
  ]);

  const extractedApiUsers: AdminUserRecord[] = Array.isArray(usersPayload)
    ? usersPayload
    : Array.isArray(usersPayload?.users)
    ? usersPayload.users
    : [];

  const baseDash = dashRes || localAdmin?.snapshot || initialSnapshot;
  const mergedStudents = mergeAdminStudents(
    baseDash?.students || [],
    cloudUsersRes.data,
    cloudPeersRes.data,
    cloudLbRes.data
  );

  const toRankable = (s: AdminStudentPerformance) => ({
    name: s.name,
    online: s.online,
    fairScore: s.fairScore ?? s.performanceScore ?? 0,
    accuracyPercent: s.accuracyPercent,
    avgScorePercent: s.avgScorePercent,
    totalPoints: s.totalPoints ?? 0,
    quizzesCompleted: s.quizzesCompleted,
    correctAnswers: s.correctAnswers,
    questionsAnswered: s.questionsAnswered,
    activityScore: s.activityScore ?? 0,
  });

  const activeStudents = mergedStudents
    .filter((s) => s.online)
    .sort((a, b) => a.name.localeCompare(b.name));
  const topSorted = [...mergedStudents]
    .filter((s) => s.questionsAnswered > 0 || s.quizzesCompleted > 0 || (s.totalPoints ?? 0) > 0)
    .sort((a, b) => compareStudentsByFairRank(toRankable(a), toRankable(b)));
  const activeSorted = [...mergedStudents]
    .filter((s) => s.activityScore > 0 || s.online)
    .sort((a, b) => compareStudentsByActivity(toRankable(a), toRankable(b)));

  const nextSnapshot: AdminDashboardSnapshot = {
    totalStudents: mergedStudents.length,
    activeCount: activeStudents.length,
    activeStudents,
    topStudent: topSorted[0] || null,
    mostActiveStudent: activeSorted[0] || null,
    students: mergedStudents,
    generatedAt: new Date().toISOString(),
    diagnostics: {
      hasError:
        Boolean(cloudUsersRes.permissionDenied || cloudPeersRes.permissionDenied) ||
        Boolean(baseDash?.diagnostics?.hasError),
      source: 'hybrid-indexeddb',
      errors: [
        ...(baseDash?.diagnostics?.errors || []),
        ...(cloudUsersRes.permissionDenied ? ['admin_users: PERMISSION_DENIED'] : []),
        ...(cloudPeersRes.permissionDenied ? ['peer_presence: PERMISSION_DENIED'] : []),
      ],
    },
  };

  // Merge full admin directory (teachers + students across local cache, API, Firestore users, leaderboard & presence)
  const dirByKey = new Map<string, AdminUserRecord>();
  const dirMetaByKey = new Map<string, { rank: number; freshMs: number }>();
  const emailToDirKey = new Map<string, string>();
  const uidToDirKey = new Map<string, string>();
  const idToDirKey = new Map<number, string>();

  const isGenericDirName = (n?: string) => {
    const s = (n || '').trim().toLowerCase();
    return !s || s === 'grade 9 student' || s === 'student' || /^student\s+[a-z0-9_-]{4,8}$/.test(s);
  };

  const upsertDirUser = (
    incoming: Partial<AdminUserRecord> & { name?: string },
    sourceHint: AdminUserRecord['source'] = 'local',
    sourceRank = 0
  ) => {
    const cleanEmail = (incoming.email || '').trim().toLowerCase();
    const uid = (incoming.cloudUid || incoming.accountKey || '').trim();
    const numericId =
      Number(incoming.id) ||
      (uid ? stableNumericId(uid) : cleanEmail ? stableNumericId(cleanEmail) : stableNumericId(incoming.name || 'student'));

    let key =
      (cleanEmail && emailToDirKey.get(cleanEmail)) ||
      (uid && uidToDirKey.get(uid)) ||
      undefined;
    if (!key) {
      const idCandidateKey = idToDirKey.get(numericId);
      if (idCandidateKey) {
        const cand = dirByKey.get(idCandidateKey);
        const emailConflict = Boolean(cleanEmail && cand?.email && cleanEmail !== cand.email);
        const candUid = (cand?.cloudUid || cand?.accountKey || '').trim();
        const uidConflict = Boolean(uid && candUid && uid !== candUid);
        if (!emailConflict && !uidConflict) {
          key = idCandidateKey;
        }
      }
    }
    if (!key) {
      key = cleanEmail ? `email:${cleanEmail}` : uid ? `uid:${uid}` : `id:${numericId}`;
    }

    const prev = dirByKey.get(key);
    const prevMeta = dirMetaByKey.get(key);
    const canon = resolveMonotonicStats(
      extractCanonicalStats(prev),
      extractCanonicalStats(incoming)
    );
    const resolvedEmail = cleanEmail || prev?.email || '';
    const rawIncomingName = (incoming.name || '').trim();
    const incomingFreshMs = Math.max(
      Number(incoming.updated_at_ms || 0),
      parseTimestampMs(incoming.lastActiveAt)
    );
    const incomingWinsProfile =
      !prev ||
      !prevMeta ||
      sourceRank > prevMeta.rank ||
      (sourceRank === prevMeta.rank && incomingFreshMs >= prevMeta.freshMs);

    const resolvedName =
      !isGenericDirName(rawIncomingName) && (incomingWinsProfile || isGenericDirName(prev?.name))
        ? rawIncomingName
        : prev?.name || rawIncomingName || 'Grade 9 Student';
    const incomingAvatar =
      incoming.avatar_url !== undefined ? sanitizePortableAvatarUrl(incoming.avatar_url) : undefined;
    const prevAvatar = prev?.avatar_url ? sanitizePortableAvatarUrl(prev.avatar_url) : '';
    const resolvedAvatar = incomingWinsProfile
      ? incomingAvatar !== undefined
        ? incomingAvatar
        : prevAvatar
      : prevAvatar || incomingAvatar || '';

    const mergedRecord: AdminUserRecord = {
      id: prev?.id || numericId,
      name: resolvedName,
      email: resolvedEmail,
      role: incoming.role || prev?.role || (resolvedEmail === MAIN_ADMIN_EMAIL ? 'teacher' : 'student'),
      isAdmin: Boolean(incoming.isAdmin ?? prev?.isAdmin ?? resolvedEmail === MAIN_ADMIN_EMAIL),
      grade: incomingWinsProfile
        ? incoming.grade !== undefined
          ? incoming.grade || 'Grade 9'
          : prev?.grade || 'Grade 9'
        : prev?.grade || incoming.grade || 'Grade 9',
      bio: incomingWinsProfile
        ? incoming.bio !== undefined
          ? incoming.bio
          : prev?.bio || ''
        : prev?.bio || incoming.bio || '',
      birthday: incomingWinsProfile
        ? incoming.birthday !== undefined
          ? incoming.birthday
          : prev?.birthday || ''
        : prev?.birthday || incoming.birthday || '',
      avatar_url: resolvedAvatar,
      online: Boolean(incoming.online ?? prev?.online),
      currentSection: incoming.currentSection || prev?.currentSection || '',
      isRestricted: Boolean(incoming.isRestricted ?? prev?.isRestricted ?? false),
      restrictionReason: incoming.restrictionReason ?? prev?.restrictionReason ?? '',
      lastLoginAt:
        [incoming.lastLoginAt, prev?.lastLoginAt]
          .filter((v): v is string => Boolean(v && v.trim()))
          .sort()
          .pop() || '',
      lastActiveAt:
        [incoming.lastActiveAt, prev?.lastActiveAt]
          .filter((v): v is string => Boolean(v && v.trim()))
          .sort()
          .pop() || '',
      quizzesCompleted: canon.quiz_attempt_count_v2,
      questionsAnswered: canon.questions_answered_v2,
      correctAnswers: canon.correct_answers_v2,
      avgScorePercent: canon.avg_score_percent_v2,
      bestScorePercent: canon.best_score_percent_v2,
      totalPoints: canon.total_points_v2,
      quizPoints: canon.quiz_points_v2,
      activityPoints: canon.activity_points_v2,
      fairScore: canon.fair_score_v2,
      activityScore: canon.activity_score_v2,
      ...canon,
      cloudUid: incoming.cloudUid || prev?.cloudUid,
      accountKey: incoming.accountKey || prev?.accountKey,
      source: sourceHint === 'cloud' || prev?.source === 'cloud' ? 'cloud' : incoming.source || prev?.source || sourceHint,
      created_at: incoming.created_at || prev?.created_at || new Date().toISOString(),
    };

    dirByKey.set(key, mergedRecord);
    dirMetaByKey.set(key, {
      rank: prevMeta ? Math.max(prevMeta.rank, sourceRank) : sourceRank,
      freshMs: incomingWinsProfile
        ? Math.max(prevMeta?.freshMs || 0, incomingFreshMs)
        : prevMeta?.freshMs || incomingFreshMs,
    });
    if (resolvedEmail) emailToDirKey.set(resolvedEmail, key);
    if (uid) uidToDirKey.set(uid, key);
    idToDirKey.set(mergedRecord.id, key);
  };

  for (const u of localAdmin?.allUsers || []) {
    upsertDirUser(u, u.source || 'local', 0);
  }
  for (const u of extractedApiUsers) {
    upsertDirUser(u, u.source || 'local', 1);
  }
  for (const cu of cloudUsersRes.data) {
    upsertDirUser(
      {
        id: cu.uid ? stableNumericId(cu.uid) : stableNumericId(cu.email),
        cloudUid: cu.uid,
        accountKey: cu.accountKey,
        name: cu.name,
        email: cu.email,
        role: cu.role,
        isAdmin: cu.isAdmin,
        grade: cu.grade || 'Grade 9',
        bio: cu.bio,
        birthday: cu.birthday,
        avatar_url: cu.avatarUrl,
        isRestricted: cu.isRestricted,
        restrictionReason: cu.restrictionReason,
        lastLoginAt: cu.lastLoginAt,
        lastActiveAt: cu.lastActiveAt,
        totalPoints: cu.totalPoints,
        quizPoints: cu.quizPoints,
        activityPoints: cu.activityPoints,
        quizzesCompleted: cu.quizzesCompleted,
        correctAnswers: cu.correctAnswers,
        questionsAnswered: cu.questionsAnswered,
        avgScorePercent: cu.avgScorePercent,
        bestScorePercent: cu.bestScorePercent,
        fairScore: cu.fairScore,
        activityScore: cu.activityScore,
        state_version_v2: cu.state_version_v2,
        updated_at_ms: cu.updated_at_ms,
        created_at: cu.createdAtIso,
      },
      'cloud',
      4
    );
  }
  for (const st of mergedStudents) {
    upsertDirUser(
      {
        id: st.id,
        name: st.name,
        email: st.email,
        role: 'student',
        isAdmin: false,
        grade: st.grade || 'Grade 9',
        avatar_url: st.avatar_url,
        online: st.online,
        currentSection: st.currentSection,
        isRestricted: st.isRestricted,
        restrictionReason: st.restrictionReason,
        lastLoginAt: st.lastLoginAt,
        lastActiveAt: st.lastActiveAt,
        totalPoints: st.totalPoints,
        quizPoints: st.quizPoints,
        activityPoints: st.activityPoints,
        quizzesCompleted: st.quizzesCompleted,
        correctAnswers: st.correctAnswers,
        questionsAnswered: st.questionsAnswered,
        avgScorePercent: st.avgScorePercent,
        bestScorePercent: st.bestScorePercent,
        fairScore: st.fairScore,
        activityScore: st.activityScore,
        state_version_v2: st.state_version_v2,
        updated_at_ms: st.updated_at_ms,
      },
      'cloud',
      2
    );
  }
  for (const cp of cloudPeersRes.data) {
    upsertDirUser(
      {
        id: cp.numericId || stableNumericId(cp.uid),
        cloudUid: cp.uid,
        name: cp.name,
        role: cp.role,
        isAdmin: cp.isAdmin,
        grade: cp.grade || 'Grade 9',
        avatar_url: cp.avatarUrl,
        online: cp.online,
        currentSection: cp.currentSection,
        lastActiveAt: cp.lastActiveAtIso,
      },
      'cloud',
      2
    );
  }
  for (const lb of cloudLbRes.data) {
    upsertDirUser(
      {
        id: stableNumericId(lb.uid),
        cloudUid: lb.uid,
        name: lb.name,
        role: 'student',
        isAdmin: false,
        grade: lb.grade || 'Grade 9',
        avatar_url: lb.avatarUrl,
        lastActiveAt: lb.lastActiveAt,
        totalPoints: lb.totalPoints,
        quizPoints: lb.quizPoints,
        activityPoints: lb.activityPoints,
        quizzesCompleted: lb.quizzesCompleted,
        correctAnswers: lb.correctAnswers,
        questionsAnswered: lb.questionsAnswered,
        avgScorePercent: lb.avgScorePercent,
        bestScorePercent: lb.bestScorePercent,
        fairScore: lb.fairScore,
        activityScore: lb.activityScore,
        state_version_v2: lb.state_version_v2,
        updated_at_ms: lb.updated_at_ms,
      },
      'cloud',
      3
    );
  }

  return writeLocalAdminSnapshot(
    nextSnapshot,
    Array.from(dirByKey.values()).sort(
      (a, b) =>
        Number(Boolean(b.isAdmin)) - Number(Boolean(a.isAdmin)) ||
        a.name.localeCompare(b.name)
    )
  );
}

/**
 * Optimistically apply a user's updated profile name/grade/bio/avatar across local IndexedDB
 * snapshots (`userStats` and `adminSnapshots`) so all views update immediately without touching
 * `*_v2` canonical point stats or pendingMutations.
 */
export async function applyUserProfileUpdateToLocalCache(updatedUser: User): Promise<void> {
  if (!updatedUser?.id) return;
  const cleanName = (updatedUser.name || '').trim() || updatedUser.name;
  const safeAvatar = sanitizePortableAvatarUrl(updatedUser.avatar_url);
  const nextGrade = updatedUser.grade ?? '';
  const nextBio = updatedUser.bio ?? '';
  const normEmail = (updatedUser.email || '').trim().toLowerCase();

  const localUserSnap = await getLocalCompetitionSnapshot(updatedUser.id).catch(() => null);
  if (localUserSnap?.snapshot) {
    const patchEntry = (entry: LeaderboardEntry): LeaderboardEntry =>
      entry.userId === updatedUser.id || entry.isCurrentUser
        ? {
            ...entry,
            name: cleanName,
            grade: nextGrade || entry.grade,
            avatar_url: safeAvatar,
          }
        : entry;

    const patchFeatured = (entry: LeaderboardEntry | null | undefined): LeaderboardEntry | null =>
      entry ? patchEntry(entry) : null;

    await writeLocalCompetitionSnapshot(updatedUser.id, {
      ...localUserSnap.snapshot,
      leaderboard: localUserSnap.snapshot.leaderboard.map(patchEntry),
      topThree: localUserSnap.snapshot.topThree.map(patchEntry),
      topStudent: patchFeatured(localUserSnap.snapshot.topStudent),
      mostActiveStudent: patchFeatured(localUserSnap.snapshot.mostActiveStudent),
    }).catch(() => {});
  }

  const localAdminSnap = await getLocalAdminSnapshot().catch(() => null);
  if (localAdminSnap) {
    const matchesStudent = (s: { id: number; email?: string }) =>
      s.id === updatedUser.id ||
      Boolean(normEmail && s.email && s.email.trim().toLowerCase() === normEmail);

    const nextSnap = localAdminSnap.snapshot
      ? {
          ...localAdminSnap.snapshot,
          activeStudents: localAdminSnap.snapshot.activeStudents.map((s) =>
            matchesStudent(s)
              ? { ...s, name: cleanName, grade: nextGrade || s.grade, avatar_url: safeAvatar }
              : s
          ),
          students: localAdminSnap.snapshot.students.map((s) =>
            matchesStudent(s)
              ? { ...s, name: cleanName, grade: nextGrade || s.grade, avatar_url: safeAvatar }
              : s
          ),
          topStudent:
            localAdminSnap.snapshot.topStudent && matchesStudent(localAdminSnap.snapshot.topStudent)
              ? {
                  ...localAdminSnap.snapshot.topStudent,
                  name: cleanName,
                  grade: nextGrade || localAdminSnap.snapshot.topStudent.grade,
                  avatar_url: safeAvatar,
                }
              : localAdminSnap.snapshot.topStudent,
          mostActiveStudent:
            localAdminSnap.snapshot.mostActiveStudent &&
            matchesStudent(localAdminSnap.snapshot.mostActiveStudent)
              ? {
                  ...localAdminSnap.snapshot.mostActiveStudent,
                  name: cleanName,
                  grade: nextGrade || localAdminSnap.snapshot.mostActiveStudent.grade,
                  avatar_url: safeAvatar,
                }
              : localAdminSnap.snapshot.mostActiveStudent,
        }
      : null;

    const nextUsers = localAdminSnap.allUsers.map((u) =>
      matchesStudent(u)
        ? {
            ...u,
            name: cleanName,
            grade: nextGrade || u.grade,
            bio: nextBio,
            avatar_url: safeAvatar,
          }
        : u
    );

    await writeLocalAdminSnapshot(nextSnap, nextUsers).catch(() => {});
  }
}

/**
 * Apply another user's live WS profile/presence delta (`name`, `grade`, `avatar_url`, `bio`, `online`)
 * into local IndexedDB snapshots without disturbing `*_v2` point stats.
 */
export async function applyPeerProfileDeltaToLocalCache(
  viewerUserId: number,
  delta: {
    userId: number;
    online?: boolean;
    name?: string;
    grade?: string;
    avatar_url?: string;
    bio?: string;
    lastActiveAt?: string;
  }
): Promise<void> {
  if (!delta?.userId) return;
  const hasName = typeof delta.name === 'string' && delta.name.trim().length > 0;
  const cleanName = hasName ? delta.name!.trim() : undefined;
  const hasAvatar = delta.avatar_url !== undefined;
  const cleanAvatar = hasAvatar ? sanitizePortableAvatarUrl(delta.avatar_url) : undefined;
  const hasGrade = typeof delta.grade === 'string';

  if (viewerUserId) {
    const localRec = await getLocalCompetitionSnapshot(viewerUserId).catch(() => null);
    if (localRec?.snapshot) {
      const patchEntry = (entry: LeaderboardEntry): LeaderboardEntry =>
        entry.userId === delta.userId
          ? {
              ...entry,
              ...(delta.online !== undefined ? { online: Boolean(delta.online) } : {}),
              ...(cleanName !== undefined ? { name: cleanName } : {}),
              ...(hasGrade ? { grade: delta.grade ?? entry.grade } : {}),
              ...(cleanAvatar !== undefined ? { avatar_url: cleanAvatar } : {}),
              ...(delta.lastActiveAt ? { lastActiveAt: delta.lastActiveAt } : {}),
            }
          : entry;

      await writeLocalCompetitionSnapshot(viewerUserId, {
        ...localRec.snapshot,
        leaderboard: localRec.snapshot.leaderboard.map(patchEntry),
        topThree: localRec.snapshot.topThree.map(patchEntry),
        topStudent: localRec.snapshot.topStudent
          ? patchEntry(localRec.snapshot.topStudent)
          : null,
        mostActiveStudent: localRec.snapshot.mostActiveStudent
          ? patchEntry(localRec.snapshot.mostActiveStudent)
          : null,
      }).catch(() => {});
    }
  }

  const localAdminSnap = await getLocalAdminSnapshot().catch(() => null);
  if (localAdminSnap) {
    const patchPerf = (s: AdminStudentPerformance): AdminStudentPerformance =>
      s.id === delta.userId
        ? {
            ...s,
            ...(delta.online !== undefined ? { online: Boolean(delta.online) } : {}),
            ...(cleanName !== undefined ? { name: cleanName } : {}),
            ...(hasGrade ? { grade: delta.grade || s.grade } : {}),
            ...(cleanAvatar !== undefined ? { avatar_url: cleanAvatar } : {}),
            ...(delta.lastActiveAt ? { lastActiveAt: delta.lastActiveAt } : {}),
          }
        : s;

    const nextSnap = localAdminSnap.snapshot
      ? {
          ...localAdminSnap.snapshot,
          activeStudents: localAdminSnap.snapshot.activeStudents.map(patchPerf),
          students: localAdminSnap.snapshot.students.map(patchPerf),
          topStudent: localAdminSnap.snapshot.topStudent
            ? patchPerf(localAdminSnap.snapshot.topStudent)
            : null,
          mostActiveStudent: localAdminSnap.snapshot.mostActiveStudent
            ? patchPerf(localAdminSnap.snapshot.mostActiveStudent)
            : null,
        }
      : null;

    const nextUsers = localAdminSnap.allUsers.map((u) =>
      u.id === delta.userId
        ? {
            ...u,
            ...(delta.online !== undefined ? { online: Boolean(delta.online) } : {}),
            ...(cleanName !== undefined ? { name: cleanName } : {}),
            ...(hasGrade ? { grade: delta.grade || u.grade } : {}),
            ...(delta.bio !== undefined ? { bio: delta.bio } : {}),
            ...(cleanAvatar !== undefined ? { avatar_url: cleanAvatar } : {}),
            ...(delta.lastActiveAt ? { lastActiveAt: delta.lastActiveAt } : {}),
          }
        : u
    );

    await writeLocalAdminSnapshot(nextSnap, nextUsers).catch(() => {});
  }
}

/**
 * Strip deleted account entries from IndexedDB (`grade9hub_datasync_v2`) so purged
 * students/test accounts never reappear from stale local snapshots. Preserves
 * remaining users' `*_v2` canonical point stats and `pendingMutations`.
 */
export async function purgeDeletedAccountsFromLocalCache(params: {
  viewerUserId?: number;
  userIds?: number[];
  emails?: string[];
  uids?: string[];
}): Promise<void> {
  const idSet = new Set((params.userIds || []).filter((id) => Number.isFinite(id) && id > 0));
  const emailSet = new Set(
    (params.emails || [])
      .map((e) => String(e || '').trim().toLowerCase())
      .filter((e) => Boolean(e) && e !== MAIN_ADMIN_EMAIL)
  );
  const uidSet = new Set(
    (params.uids || []).map((u) => String(u || '').trim()).filter(Boolean)
  );
  if (idSet.size === 0 && emailSet.size === 0 && uidSet.size === 0) return;

  const isDeletedPerf = (item?: { id?: number; email?: string; cloudUid?: string } | null): boolean => {
    if (!item) return false;
    if (typeof item.id === 'number' && idSet.has(item.id)) return true;
    const em = String(item.email || '').trim().toLowerCase();
    if (em === MAIN_ADMIN_EMAIL) return false;
    if (em && emailSet.has(em)) return true;
    const uid = String(item.cloudUid || '').trim();
    if (uid && uidSet.has(uid)) return true;
    return false;
  };

  const isDeletedLb = (item?: { userId?: number } | null): boolean => {
    if (!item) return false;
    return typeof item.userId === 'number' && idSet.has(item.userId);
  };

  if (params.viewerUserId && idSet.size > 0) {
    const localRec = await getLocalCompetitionSnapshot(params.viewerUserId).catch(() => null);
    if (localRec?.snapshot) {
      const nextLb = localRec.snapshot.leaderboard.filter((e) => !isDeletedLb(e));
      const nextTopThree = localRec.snapshot.topThree.filter((e) => !isDeletedLb(e));
      await writeLocalCompetitionSnapshot(params.viewerUserId, {
        ...localRec.snapshot,
        leaderboard: nextLb,
        topThree: nextTopThree,
        topStudent: isDeletedLb(localRec.snapshot.topStudent)
          ? nextLb[0] || null
          : localRec.snapshot.topStudent,
        mostActiveStudent: isDeletedLb(localRec.snapshot.mostActiveStudent)
          ? null
          : localRec.snapshot.mostActiveStudent,
      }).catch(() => {});
    }
  }

  const localAdminSnap = await getLocalAdminSnapshot().catch(() => null);
  if (localAdminSnap) {
    const nextSnap = localAdminSnap.snapshot
      ? {
          ...localAdminSnap.snapshot,
          activeStudents: localAdminSnap.snapshot.activeStudents.filter((s) => !isDeletedPerf(s)),
          students: localAdminSnap.snapshot.students.filter((s) => !isDeletedPerf(s)),
          topStudent: isDeletedPerf(localAdminSnap.snapshot.topStudent)
            ? null
            : localAdminSnap.snapshot.topStudent,
          mostActiveStudent: isDeletedPerf(localAdminSnap.snapshot.mostActiveStudent)
            ? null
            : localAdminSnap.snapshot.mostActiveStudent,
        }
      : null;

    const nextUsers = localAdminSnap.allUsers.filter((u) => !isDeletedPerf(u));
    await writeLocalAdminSnapshot(nextSnap, nextUsers).catch(() => {});
  }
}

// ---------------- BACKGROUND REALTIME DELTA PRODUCERS ----------------
// Note: These attach resilient listeners INSIDE dataSync.ts (never directly in UI components)
// and write incoming deltas through IndexedDB before notifying UI subscribers.
const activeDeltaProducerCleanup = new Map<number, () => void>();

export function ensureBackgroundDeltaProducers(user: User | null | undefined): () => void {
  if (!user?.id) return () => {};
  const existing = activeDeltaProducerCleanup.get(user.id);
  if (existing) return existing;

  let disposed = false;

  const unsubLb = subscribeFirestoreLeaderboard(
    (rows) => {
      if (disposed) return;
      void (async () => {
        const local = await getLocalCompetitionSnapshot(user.id);
        const fbUid = auth.currentUser?.uid || '';
        const viewerAcctKey = user.email ? await sha256AccountKey(user.email).catch(() => '') : '';
        const merged = mergeCompetitionSnapshots(local?.snapshot || null, null, user, {
          cloudRows: rows,
          viewerAcctKey,
          viewerFbUid: fbUid,
        });
        await writeLocalCompetitionSnapshot(user.id, merged);
      })();
    },
    (err) => {
      if (isPermissionDeniedError(err)) {
        const prev = defaultStatus(user.id).permissionDeniedScopes;
        updateAndEmitStatus(user.id, {
          phase: 'degraded',
          permissionDeniedScopes: Array.from(new Set([...prev, 'leaderboard_entries_live'])),
        });
      }
    }
  );

  const unsubPeers = subscribeAllPeerPresence(
    (peers) => {
      if (disposed) return;
      void (async () => {
        const local = await getLocalCompetitionSnapshot(user.id);
        const fbUid = auth.currentUser?.uid || '';
        const merged = mergeCompetitionSnapshots(local?.snapshot || null, null, user, {
          cloudPeers: peers,
          viewerFbUid: fbUid,
        });
        await writeLocalCompetitionSnapshot(user.id, merged);
      })();
    },
    (err) => {
      if (isPermissionDeniedError(err)) {
        const prev = defaultStatus(user.id).permissionDeniedScopes;
        updateAndEmitStatus(user.id, {
          phase: 'degraded',
          permissionDeniedScopes: Array.from(new Set([...prev, 'peer_presence_live'])),
        });
      }
    }
  );

  const cleanup = () => {
    disposed = true;
    unsubLb();
    unsubPeers();
    activeDeltaProducerCleanup.delete(user.id);
  };
  activeDeltaProducerCleanup.set(user.id, cleanup);
  return cleanup;
}

// ---------------- GLOBAL DATA CONSISTENCY CHECKER ----------------
let lastCheckerRunMs = 0;

export async function runConsistencyCheckNow(
  user: User | null | undefined,
  reason: 'focus' | 'visibility' | 'online' | 'interval' | 'manual' = 'manual'
): Promise<boolean> {
  if (!user?.id) return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    updateAndEmitStatus(user.id, { phase: 'offline' });
    return false;
  }
  const now = Date.now();
  // Throttle bursts of simultaneous focus + visibilitychange events (min 4s apart unless manual)
  if (reason !== 'manual' && now - lastCheckerRunMs < 4_000) {
    return false;
  }
  lastCheckerRunMs = now;

  updateAndEmitStatus(user.id, { lastConsistencyCheckMs: now });

  const localBefore = await getLocalCompetitionSnapshot(user.id);
  const beforePoints = localBefore?.canonical.total_points_v2 ?? 0;
  const beforeQuizzes = localBefore?.canonical.quiz_attempt_count_v2 ?? 0;

  // Flush any pending offline mutations first
  await withTimeout(flushPendingMutationsWithBackoff(user).catch(() => {}), 9000, undefined);

  // Check server state directly (bypassing SDK cache)
  await auth.authStateReady().catch(() => {});
  const fbUser = auth.currentUser;
  const [serverProfileRes, apiLb] = await Promise.all([
    fbUser?.uid && isTrustedCloudAuthUser(fbUser)
      ? withTimeout(fetchUserStatsFromServer(fbUser.uid), 8000, null)
      : Promise.resolve(null),
    withTimeout(
      apiFetch<CompetitionLeaderboardResponse>('/api/competition/leaderboard').catch(() => null),
      8000,
      null
    ),
  ]);

  let mismatchDetected = false;
  if (serverProfileRes?.ok && serverProfileRes.data.profile) {
    const serverCanon = extractCanonicalStats(serverProfileRes.data.profile);
    if (
      serverCanon.total_points_v2 !== beforePoints ||
      serverCanon.quiz_attempt_count_v2 !== beforeQuizzes
    ) {
      mismatchDetected = true;
    }
  }
  if (apiLb?.myStats) {
    const apiCanon = extractCanonicalStats(apiLb.myStats);
    if (
      apiCanon.total_points_v2 !== beforePoints ||
      apiCanon.quiz_attempt_count_v2 !== beforeQuizzes
    ) {
      mismatchDetected = true;
    }
  }

  if (mismatchDetected || !localBefore) {
    await syncUserStatsHybrid(user, { flushPending: true, reason: `consistency:${reason}` });
    updateAndEmitStatus(user.id, { lastMismatchRepairedAtMs: Date.now() });
    return true;
  }

  return false;
}

export function startGlobalConsistencyChecker(user: User | null | undefined): () => void {
  if (typeof window === 'undefined' || !user?.id) return () => {};

  const stopProducers = ensureBackgroundDeltaProducers(user);

  const onFocus = () => {
    void runConsistencyCheckNow(user, 'focus');
  };
  const onVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void runConsistencyCheckNow(user, 'visibility');
    }
  };
  const onOnline = () => {
    updateAndEmitStatus(user.id, { isOnline: true, phase: 'syncing' });
    void flushPendingMutationsWithBackoff(user).then(() =>
      runConsistencyCheckNow(user, 'online')
    );
  };
  const onOffline = () => {
    updateAndEmitStatus(user.id, { isOnline: false, phase: 'offline' });
  };

  window.addEventListener('focus', onFocus);
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }

  const intervalId = setInterval(() => {
    void runConsistencyCheckNow(user, 'interval');
  }, CONSISTENCY_CHECK_INTERVAL_MS);

  // Run initial hybrid boot sync immediately
  void syncUserStatsHybrid(user, { flushPending: true, reason: 'boot' });

  return () => {
    window.removeEventListener('focus', onFocus);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility);
    }
    clearInterval(intervalId);
    stopProducers();
  };
}

// ---------------- LOCAL-FIRST ADMIN USERS PRODUCER ----------------
let adminUsersProducerCleanup: (() => void) | null = null;
let adminUsersProducerUserId = 0;

export function ensureAdminUsersDeltaProducer(currentUser: User | null | undefined): () => void {
  if (!currentUser || (currentUser.role !== 'teacher' && !currentUser.isAdmin)) {
    return () => {};
  }
  if (adminUsersProducerCleanup && adminUsersProducerUserId === currentUser.id) {
    return adminUsersProducerCleanup;
  }
  if (adminUsersProducerCleanup) {
    adminUsersProducerCleanup();
  }
  let disposed = false;
  adminUsersProducerUserId = currentUser.id;
  const unsub = subscribeCloudRegisteredUsersAsAdmin(() => {
    if (disposed) return;
    void syncAdminStatsHybrid(currentUser).catch(() => {});
  });
  const cleanup = () => {
    disposed = true;
    unsub();
    if (adminUsersProducerCleanup === cleanup) {
      adminUsersProducerCleanup = null;
      adminUsersProducerUserId = 0;
    }
  };
  adminUsersProducerCleanup = cleanup;
  return cleanup;
}

// ---------------- LOCAL-FIRST HERO BANNERS BUS ----------------
const heroBannerSubscribers = new Set<(slides: HeroSlide[]) => void>();
let heroCloudProducerCleanup: (() => void) | null = null;

function ensureHeroCloudProducer(): void {
  if (heroCloudProducerCleanup) return;
  const unsubCloud = subscribeCloudHeroBanners((cloudSlides) => {
    const clean = sanitizeHeroSlidesList(cloudSlides);
    if (clean.length === 0) return;
    saveLocalHeroSlides(clean);
    broadcastHeroBannersUpdated(clean);
    heroBannerSubscribers.forEach((cb) => {
      try {
        cb(clean);
      } catch {
        // isolate subscriber errors
      }
    });
  });

  const handleLocalEvent = (e: Event) => {
    const detailSlides = sanitizeHeroSlidesList(
      (e as CustomEvent<{ slides?: HeroSlide[] }>)?.detail?.slides
    );
    if (detailSlides.length > 0) {
      heroBannerSubscribers.forEach((cb) => {
        try {
          cb(detailSlides);
        } catch {
          // isolate subscriber errors
        }
      });
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener(HERO_BANNERS_UPDATED_EVENT, handleLocalEvent);
  }

  heroCloudProducerCleanup = () => {
    unsubCloud();
    if (typeof window !== 'undefined') {
      window.removeEventListener(HERO_BANNERS_UPDATED_EVENT, handleLocalEvent);
    }
    heroCloudProducerCleanup = null;
  };
}

export function subscribeLocalHeroBanners(
  onBannersChanged: (slides: HeroSlide[]) => void
): () => void {
  heroBannerSubscribers.add(onBannersChanged);
  ensureHeroCloudProducer();

  const initial = loadLocalHeroSlides();
  if (initial.length > 0) {
    try {
      onBannersChanged(initial);
    } catch {
      // ignore initial callback error
    }
  }

  return () => {
    heroBannerSubscribers.delete(onBannersChanged);
    if (heroBannerSubscribers.size === 0 && heroCloudProducerCleanup) {
      heroCloudProducerCleanup();
    }
  };
}

// ---------------- LOCAL-FIRST ANNOUNCEMENTS PRODUCER ----------------
const LS_LOCAL_ANNOUNCEMENTS_KEY = 'grade9hub_static_announcements_v1';

export function subscribeLocalAnnouncements(
  user: User | null | undefined,
  onUpdate: (
    localAnnouncements: Announcement[],
    newFromOthers: Array<CloudAnnouncementRecord & { createdAtMs: number }>
  ) => void
): () => void {
  if (!user?.id) return () => {};
  const seenKey = `grade9hub_seen_cloud_ann_${user.id}`;
  let hasSeeded = false;
  const seenIds = new Set<string>();
  const rawSeen = readLsJson<unknown>(seenKey, null);
  if (Array.isArray(rawSeen)) {
    hasSeeded = true;
    for (const entry of rawSeen) {
      if (typeof entry === 'string') seenIds.add(entry);
    }
  }

  const persistSeen = () => {
    writeLsJson(seenKey, Array.from(seenIds).slice(-200));
  };

  return subscribeCloudAnnouncements((cloudList) => {
    let newlyFromOthers: Array<CloudAnnouncementRecord & { createdAtMs: number }> = [];
    if (!hasSeeded) {
      for (const item of cloudList) {
        seenIds.add(item.announcementId);
      }
      hasSeeded = true;
      persistSeen();
    } else {
      const myFbUid = auth.currentUser?.uid || '';
      const newlyArrived = cloudList.filter((item) => !seenIds.has(item.announcementId));
      if (newlyArrived.length > 0) {
        for (const item of newlyArrived) {
          seenIds.add(item.announcementId);
        }
        persistSeen();
        newlyFromOthers = newlyArrived
          .filter((item) => !myFbUid || item.authorUid !== myFbUid)
          .map((item) => ({
            ...item,
            createdAtMs: parseTimestampMs(item.created_at) || Date.now(),
          }));
      }
    }

    // Commit to local storage first before notifying UI subscriber
    const existingLocal = readLsJson<Announcement[]>(LS_LOCAL_ANNOUNCEMENTS_KEY, []);
    const byKey = new Map<string, Announcement>();
    for (const item of existingLocal) {
      byKey.set(`${item.title.trim()}::${item.content.trim()}`, item);
    }
    for (const item of cloudList) {
      const key = `${item.title.trim()}::${item.content.trim()}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          id: item.id,
          title: item.title,
          content: item.content,
          type: item.type,
          attachment_name: item.attachment_name,
          attachment_url: item.attachment_url,
          attachment_mime: item.attachment_mime,
          created_at: item.created_at,
          author_name: item.author_name,
        });
      }
    }
    const mergedLocal = Array.from(byKey.values())
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id)
      .slice(0, 60);
    writeLsJson(LS_LOCAL_ANNOUNCEMENTS_KEY, mergedLocal);

    onUpdate(mergedLocal, newlyFromOthers);
  });
}

// ---------------- LOCAL-FIRST DIRECT MESSAGES & ACCOUNT VALIDITY ----------------
const LS_DM_SYNC_MS_KEY = 'grade9hub_ds_dm_sync_ms_v1';

export function subscribeLocalDirectMessagesSync(onSyncNeeded: () => void): () => void {
  return subscribeCloudDirectMessages((cloudMsgs) => {
    writeLsJson(LS_DM_SYNC_MS_KEY, {
      count: cloudMsgs.length,
      updatedAtMs: Date.now(),
    });
    onSyncNeeded();
  });
}

export function subscribeAccountValidityLocal(
  email: string,
  onRevoked: (reason: 'account_deleted' | 'account_disabled') => void
): () => void {
  return subscribeCurrentUserAccountValidity(email, onRevoked);
}

// ---------------- LOCAL-FIRST NOTIFICATIONS CACHE (`grade9hub_datasync_v2`) ----------------
const LS_NOTIFICATIONS_CACHE_PREFIX = 'grade9hub_ds_notifs_v2_';
const MAX_CACHED_NOTIFICATIONS = 100;

export interface CachedNotificationsPayload {
  notifications: NotificationItem[];
  unreadCount: number;
  updatedAtMs: number;
}

const memNotifsCache = new Map<number, CachedNotificationsPayload>();

export async function saveCachedNotifications(
  userId: number,
  notifications: NotificationItem[],
  unreadCount: number
): Promise<void> {
  if (!Number.isFinite(userId) || userId <= 0) return;
  const trimmed = notifications.slice(0, MAX_CACHED_NOTIFICATIONS);
  const safeUnread = Number.isFinite(unreadCount)
    ? Math.max(0, Math.floor(unreadCount))
    : trimmed.filter((n) => n.is_read === 0).length;
  const updatedAtMs = Date.now();
  const payload: CachedNotificationsPayload = {
    notifications: trimmed,
    unreadCount: safeUnread,
    updatedAtMs,
  };
  memNotifsCache.set(userId, payload);
  writeLsJson(`${LS_NOTIFICATIONS_CACHE_PREFIX}${userId}`, payload);

  const metaKey = `notifications:${userId}`;
  const record: SyncMetaRecord = {
    key: metaKey,
    lastServerSyncMs: updatedAtMs,
    lastConsistencyCheckMs: 0,
    lastMismatchRepairedAtMs: 0,
    permissionDeniedScopes: [],
    lastError: null,
    cachedNotifications: trimmed,
    cachedUnreadCount: safeUnread,
  };
  memSyncMeta.set(metaKey, record);

  const db = await getDb();
  if (!db) return;
  try {
    await db.put('syncMeta', record);
  } catch {
    // non-fatal: memory/localStorage cache remains active
  }
}

export async function loadCachedNotifications(
  userId: number
): Promise<CachedNotificationsPayload | null> {
  if (!Number.isFinite(userId) || userId <= 0) return null;
  const inMem = memNotifsCache.get(userId);
  if (inMem) return inMem;

  const metaKey = `notifications:${userId}`;
  const db = await getDb();
  if (db) {
    try {
      const rec = await withTimeout(db.get('syncMeta', metaKey), 1500, undefined);
      if (rec && Array.isArray(rec.cachedNotifications)) {
        const loaded: CachedNotificationsPayload = {
          notifications: rec.cachedNotifications,
          unreadCount:
            typeof rec.cachedUnreadCount === 'number'
              ? rec.cachedUnreadCount
              : rec.cachedNotifications.filter((n) => n.is_read === 0).length,
          updatedAtMs: rec.lastServerSyncMs || 0,
        };
        memNotifsCache.set(userId, loaded);
        return loaded;
      }
    } catch {
      // fall through to localStorage
    }
  }

  const ls = readLsJson<CachedNotificationsPayload | null>(
    `${LS_NOTIFICATIONS_CACHE_PREFIX}${userId}`,
    null
  );
  if (ls && Array.isArray(ls.notifications)) {
    memNotifsCache.set(userId, ls);
    return ls;
  }
  return null;
}

export async function clearCachedNotifications(userId?: number): Promise<void> {
  if (typeof userId === 'number' && Number.isFinite(userId) && userId > 0) {
    memNotifsCache.delete(userId);
    memSyncMeta.delete(`notifications:${userId}`);
    try {
      window.localStorage?.removeItem(`${LS_NOTIFICATIONS_CACHE_PREFIX}${userId}`);
    } catch {
      // ignore storage error
    }
    const db = await getDb();
    if (db) {
      await db.delete('syncMeta', `notifications:${userId}`).catch(() => {});
    }
    return;
  }

  const userIds = Array.from(memNotifsCache.keys());
  memNotifsCache.clear();
  for (const id of userIds) {
    memSyncMeta.delete(`notifications:${id}`);
    try {
      window.localStorage?.removeItem(`${LS_NOTIFICATIONS_CACHE_PREFIX}${id}`);
    } catch {
      // ignore storage error
    }
  }
}
