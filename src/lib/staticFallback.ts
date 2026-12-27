import curriculumData from './curriculumSnapshot.json';
import {
  DEFAULT_CHAPTER_SECTION_QA,
  DefaultChapterSectionQAItem,
} from './chapterSectionQaDefaults';
import { STATIC_CHAPTER_QA_ATTACHMENTS } from './chapterQaAttachments';
import { detectPromptLanguage } from './aiLanguage';
import {
  broadcastHeroBannersUpdated,
  sanitizeHeroSlidesList,
} from './heroSlidesStore';
import {
  broadcastVideoCurationUpdated,
  pickNewerVideoCuration,
  readCachedVideoCuration,
  sanitizeVideoCuration,
  writeCachedVideoCuration,
} from './videoCatalog';
import {
  AdminStudentPerformance,
  AdminUserRecord,
  Announcement,
  AppSettings,
  Chapter,
  ChapterQaAttachment,
  ChapterSectionQA,
  ChapterSectionQACategory,
  ChapterSectionQACounts,
  ChapterSectionQAResponse,
  CommunityDirectMessage,
  CommunityDmThread,
  CommunityGroup,
  CommunityGroupMember,
  CommunityGroupMessage,
  CommunityPeer,
  CommunityPost,
  CommunityReactionType,
  CompetitionLeaderboardResponse,
  CompetitionMedal,
  CompetitionPointEvent,
  CurriculumStudyQA,
  LeaderboardEntry,
  NotificationItem,
  Question,
  QuizAnswerCheckResult,
  QuizAttempt,
  QuizQuestionResult,
  QuizSubmissionResponse,
  TeacherMessage,
  TeacherThread,
  TextbookResource,
  TextbooksQAResponse,
  TextbookStudyQA,
  User,
} from '../types';
import { auth } from './firebase';
import {
  CloudUserProfile,
  createCloudAnnouncement,
  deleteCloudAnnouncement,
  deleteCloudDirectMessage,
  CLOUD_FIREBASE_AUTH_DELETION_NOTE,
  deleteCloudUserAsAdmin,
  encodeFileForFirestoreAttachment,
  fetchCloudAnnouncements,
  fetchCloudAppSettings,
  fetchCloudDirectMessages,
  fetchCloudHeroBanners,
  fetchCloudRegisteredUsersAsAdmin,
  fetchCloudTeacherMessages,
  fetchCloudVideoCuration,
  fetchFirestoreLeaderboard,
  getLastCloudSyncDiagnostics,
  getCurrentUserCloudRevocationReason,
  isPermissionDeniedError,
  isTrustedCloudAuthUser,
  MAIN_ADMIN_EMAIL,
  pullAllPeerPresence,
  pullCloudUserProfile,
  recordFreshLoginTimestamp,
  recordQuizAttemptToCloud,
  resolveCloudTeacherPeer,
  saveCloudAppSettings,
  signOutFirebaseCloud,
  saveCloudHeroBanners,
  saveCloudVideoCuration,
  sendCloudDirectMessage,
  syncCloudPeerPresence,
  syncCurrentUserToFirestore,
  TEACHER_CLOUD_INBOX_UID,
  updateCloudUserAsAdmin,
} from './cloudAccounts';
import { decryptAdminVaultWithPassword } from './recoveryVault';
import {
  compareStudentsByActivity,
  compareStudentsByFairRank,
  computeStudentFairMetrics,
} from '../utils/studentScoring';
import { compactAvatarFileToDataUrl, sanitizePortableAvatarUrl } from '../utils/avatarCompact';

const SESSION_TOKEN_KEY = 'grade9hub_session_token';
const CACHED_USER_KEY = 'grade9hub_cached_user';
const REMEMBER_ME_KEY = 'grade9hub_remember_me';
const STATIC_MODE_KEY = 'grade9hub_static_backend_mode';
const STATIC_PROFILES_KEY = 'grade9hub_static_profiles_v1';
const STATIC_STATS_KEY = 'grade9hub_static_stats_v1';
const STATIC_PRESENCE_KEY = 'grade9hub_static_presence_v1';
const STATIC_SETTINGS_KEY = 'grade9hub_static_settings_v1';
const STATIC_COMMUNITY_KEY = 'grade9hub_static_community_v1';
const STATIC_ANNOUNCEMENTS_KEY = 'grade9hub_static_announcements_v1';
const STATIC_NOTIFICATIONS_KEY = 'grade9hub_static_notifications_v1';
const STATIC_READ_ANNOUNCEMENTS_KEY = 'grade9hub_static_read_ann_ids_v1';
const STATIC_TEACHER_MESSAGES_KEY = 'grade9hub_static_teacher_messages_v1';
const PRESENCE_TTL_MS = 90_000;

interface StoredStaticTeacherMessage extends TeacherMessage {
  student_uid?: string;
  student_email?: string;
  student_name?: string;
  student_avatar_url?: string;
  cloud_message_id?: string;
}

function getStaticTeacherMessagesStore(): StoredStaticTeacherMessage[] {
  const raw = readLocalJson<unknown>(STATIC_TEACHER_MESSAGES_KEY, []);
  return Array.isArray(raw) ? (raw as StoredStaticTeacherMessage[]) : [];
}

function saveStaticTeacherMessagesStore(list: StoredStaticTeacherMessage[]): void {
  const trimmed = list.slice(-300);
  if (writeLocalJson(STATIC_TEACHER_MESSAGES_KEY, trimmed)) return;
  const compacted = trimmed.slice(-100).map((m) => ({
    ...m,
    attachment_url:
      m.attachment_url && m.attachment_url.length > 60_000 ? null : m.attachment_url,
  }));
  writeLocalJson(STATIC_TEACHER_MESSAGES_KEY, compacted);
}

function formatTeacherCloudError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || 'Failed to deliver message.');
  let parsedError = raw;
  if (raw.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(raw) as { error?: string };
      if (typeof obj?.error === 'string' && obj.error) {
        parsedError = obj.error;
      }
    } catch {
      // keep raw
    }
  }
  if (isPermissionDeniedError(parsedError) || isPermissionDeniedError(err)) {
    return 'Unable to send message due to cloud account permissions. Please sign out and sign back in with your verified Google account.';
  }
  const lower = parsedError.toLowerCase();
  if (lower.includes('offline') || lower.includes('network') || lower.includes('unavailable')) {
    return 'Network unavailable. Please check your internet connection and try again.';
  }
  return parsedError;
}

const DEFAULT_APP_SETTINGS: AppSettings = {
  allowStudentRegistration: true,
  communityEnabled: true,
  communityPostingEnabled: true,
  aiTutorEnabled: true,
  defaultLanguage: 'en',
  maintenanceMessage: '',
};

type SupportedLang = 'en' | 'ku' | 'ar';

interface SnapshotChapter {
  chapter_number: number;
  title: string;
  description: string;
  title_ku?: string | null;
  description_ku?: string | null;
  title_ar?: string | null;
  description_ar?: string | null;
  updated_at: string;
}

interface SnapshotQuestion {
  id: number;
  scope: 'chapter' | 'general';
  chapter_number: number | null;
  question_text: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  correct_option: 'A' | 'B' | 'C' | 'D';
  explanation: string;
  question_text_ku?: string | null;
  option_a_ku?: string | null;
  option_b_ku?: string | null;
  option_c_ku?: string | null;
  option_d_ku?: string | null;
  explanation_ku?: string | null;
  question_text_ar?: string | null;
  option_a_ar?: string | null;
  option_b_ar?: string | null;
  option_c_ar?: string | null;
  option_d_ar?: string | null;
  explanation_ar?: string | null;
  created_at: string;
}

interface SnapshotResource {
  id: number;
  chapter_number: number | null;
  title: string;
  summary: string;
  key_formulas: string;
  resource_type: 'textbook' | 'guide' | 'summary' | 'slides';
  attachment_name: string | null;
  attachment_url: string | null;
  attachment_mime: string | null;
  external_url: string | null;
  title_ku?: string | null;
  summary_ku?: string | null;
  title_ar?: string | null;
  summary_ar?: string | null;
  created_at: string;
}

interface SnapshotStudyQa {
  id: number;
  chapter_number: number;
  question_text: string;
  answer_text: string;
  explanation_text: string;
  source_label: string;
  question_text_ku?: string | null;
  answer_text_ku?: string | null;
  explanation_text_ku?: string | null;
  question_text_ar?: string | null;
  answer_text_ar?: string | null;
  explanation_text_ar?: string | null;
  created_at: string;
}

interface CurriculumSnapshot {
  chapters: SnapshotChapter[];
  questions: SnapshotQuestion[];
  resources: SnapshotResource[];
  studyQa: SnapshotStudyQa[];
}

interface StoredStaticStats {
  totalPoints: number;
  quizPoints: number;
  activityPoints: number;
  quizzesCompleted: number;
  correctAnswers: number;
  questionsAnswered: number;
  avgScorePercent?: number;
  bestScorePercent?: number;
  answeredQuestionIds: number[];
  attempts: Array<{
    id: number;
    mode: 'all_chapters' | 'chapter' | 'general';
    chapter_number: number | null;
    total_questions: number;
    correct_count: number;
    score_percent: number;
    created_at: string;
  }>;
  events: CompetitionPointEvent[];
}

const snapshot = curriculumData as CurriculumSnapshot;

const COMPETITION_RULES = {
  correctAnswer: 10,
  quizCompleted: 25,
  highScore80Bonus: 15,
  perfectScoreBonus: 30,
  curriculumActivity: 5,
};

let staticModeDetected = false;

export function isStaticHostMode(): boolean {
  if (staticModeDetected) return true;
  try {
    return (
      typeof window !== 'undefined' &&
      window.sessionStorage.getItem(STATIC_MODE_KEY) === '1'
    );
  } catch {
    return false;
  }
}

export function markStaticHostMode(): void {
  staticModeDetected = true;
  try {
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem(STATIC_MODE_KEY, '1');
    }
  } catch {
    // ignore storage errors
  }
}

export class StaticFallbackHttpError extends Error {
  status: number;
  data: Record<string, unknown>;

  constructor(message: string, status: number, data: Record<string, unknown> = {}) {
    super(message);
    this.name = 'StaticFallbackHttpError';
    this.status = status;
    this.data = data;
  }
}

function stableNumericId(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (Math.abs(hash) % 900000000) + 100000;
}

function formatDisplayNameFromEmail(email: string): string {
  const localPart = (email.split('@')[0] || '').trim();
  const cleaned = localPart
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
    .slice(0, 48);
  return cleaned.length >= 2 ? cleaned : 'Grade 9 Student';
}

function readLocalJson<T>(key: string, fallback: T): T {
  try {
    if (typeof window === 'undefined') return fallback;
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeLocalJson(key: string, value: unknown): boolean {
  try {
    if (typeof window === 'undefined') return false;
    window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function readRememberMeStatic(): boolean {
  try {
    if (typeof window === 'undefined') return true;
    return window.localStorage.getItem(REMEMBER_ME_KEY) !== 'false';
  } catch {
    return true;
  }
}

function saveSessionAndCachedUser(
  user: User,
  token: string,
  rememberMe: boolean = readRememberMeStatic()
): void {
  try {
    if (typeof window !== 'undefined') {
      const serialized = JSON.stringify(user);
      if (rememberMe) {
        window.localStorage.setItem(SESSION_TOKEN_KEY, token);
        window.localStorage.setItem(CACHED_USER_KEY, serialized);
        window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
        window.sessionStorage.removeItem(CACHED_USER_KEY);
      } else {
        window.sessionStorage.setItem(SESSION_TOKEN_KEY, token);
        window.sessionStorage.setItem(CACHED_USER_KEY, serialized);
        window.localStorage.removeItem(SESSION_TOKEN_KEY);
        window.localStorage.removeItem(CACHED_USER_KEY);
      }
    }
  } catch {
    // ignore storage errors
  }
  const profiles = readLocalJson<Record<string, User>>(STATIC_PROFILES_KEY, {});
  profiles[user.email.trim().toLowerCase()] = user;
  writeLocalJson(STATIC_PROFILES_KEY, profiles);
}

function getCachedUserLocal(): User | null {
  try {
    if (typeof window === 'undefined') return null;
    const raw =
      window.localStorage.getItem(CACHED_USER_KEY) ||
      window.sessionStorage.getItem(CACHED_USER_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as User;
  } catch {
    return null;
  }
}

function getSessionTokenLocal(): string | null {
  try {
    if (typeof window === 'undefined') return null;
    return (
      window.localStorage.getItem(SESSION_TOKEN_KEY) ||
      window.sessionStorage.getItem(SESSION_TOKEN_KEY)
    );
  } catch {
    return null;
  }
}

function clearStaticLocalSession(): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem(SESSION_TOKEN_KEY);
      window.localStorage.removeItem(CACHED_USER_KEY);
      window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
      window.sessionStorage.removeItem(CACHED_USER_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

function appendStaticNotification(
  item: Omit<NotificationItem, 'id' | 'user_id' | 'is_read' | 'created_at'> & { user_id?: number }
): void {
  const existing = readLocalJson<NotificationItem[]>(STATIC_NOTIFICATIONS_KEY, []);
  const next: NotificationItem = {
    id: Date.now(),
    user_id: item.user_id ?? getCachedUserLocal()?.id ?? 0,
    title: item.title,
    body: item.body,
    full_body: item.full_body ?? item.body,
    message: item.message ?? item.body,
    category: item.category,
    link_tab: item.link_tab,
    link_url: item.link_url ?? null,
    attachment_name: item.attachment_name ?? null,
    author_name: item.author_name ?? null,
    is_read: 0,
    created_at: new Date().toISOString(),
  };
  writeLocalJson(STATIC_NOTIFICATIONS_KEY, [next, ...existing].slice(0, 60));
}

function getUserStats(userId: number): StoredStaticStats {
  const all = readLocalJson<Record<string, StoredStaticStats>>(STATIC_STATS_KEY, {});
  return (
    all[String(userId)] || {
      totalPoints: 0,
      quizPoints: 0,
      activityPoints: 0,
      quizzesCompleted: 0,
      correctAnswers: 0,
      questionsAnswered: 0,
      answeredQuestionIds: [],
      attempts: [],
      events: [],
    }
  );
}

function saveUserStats(userId: number, stats: StoredStaticStats): void {
  const all = readLocalJson<Record<string, StoredStaticStats>>(STATIC_STATS_KEY, {});
  all[String(userId)] = {
    ...stats,
    attempts: stats.attempts.slice(0, 60),
    events: stats.events.slice(0, 80),
  };
  writeLocalJson(STATIC_STATS_KEY, all);
}

function computeStoredQuizAverages(stats: StoredStaticStats): {
  avgScorePercent: number;
  bestScorePercent: number;
} {
  if (stats.attempts.length > 0) {
    const sum = stats.attempts.reduce((acc, a) => acc + Number(a.score_percent || 0), 0);
    const avg = Math.round((sum / stats.attempts.length) * 10) / 10;
    const best = Math.round(Math.max(...stats.attempts.map((a) => Number(a.score_percent || 0))) * 10) / 10;
    return {
      avgScorePercent: Math.max(avg, Number(stats.avgScorePercent || 0) ? avg : 0),
      bestScorePercent: Math.max(best, Number(stats.bestScorePercent || 0)),
    };
  }
  const fallbackAcc =
    stats.questionsAnswered > 0
      ? Math.round((Math.min(stats.correctAnswers, stats.questionsAnswered) / stats.questionsAnswered) * 1000) / 10
      : 0;
  return {
    avgScorePercent: stats.avgScorePercent !== undefined ? Number(stats.avgScorePercent) : fallbackAcc,
    bestScorePercent:
      stats.bestScorePercent !== undefined
        ? Number(stats.bestScorePercent)
        : Math.max(Number(stats.avgScorePercent || 0), fallbackAcc),
  };
}

function buildCloudSyncPayload(stats: StoredStaticStats) {
  const avgs = computeStoredQuizAverages(stats);
  const fair = computeStudentFairMetrics({
    correctAnswers: stats.correctAnswers,
    questionsAnswered: stats.questionsAnswered,
    quizzesCompleted: stats.quizzesCompleted,
    avgScorePercent: avgs.avgScorePercent,
    bestScorePercent: avgs.bestScorePercent,
    activityPoints: stats.activityPoints,
  });
  return {
    totalPoints: stats.totalPoints,
    quizPoints: stats.quizPoints,
    activityPoints: stats.activityPoints,
    quizzesCompleted: fair.quizzesCompleted,
    correctAnswers: fair.correctAnswers,
    questionsAnswered: fair.questionsAnswered,
    avgScorePercent: fair.avgScorePercent,
    bestScorePercent: fair.bestScorePercent,
    fairScore: fair.fairScore,
    activityScore: fair.activityScore,
  };
}

function parseStaticTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 0 ? (raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)) : 0;
  }
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const normalized =
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed) && !trimmed.includes('T')
      ? `${trimmed.replace(' ', 'T')}Z`
      : trimmed;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

async function runCloudSyncWithTimeout(task: () => Promise<unknown>, timeoutMs = 3500): Promise<void> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;
  try {
    await Promise.race([
      task().catch((err) => {
        console.error('[Grade9Hub StaticSync] Cloud sync failed:', err);
      }),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  } catch {
    // non-fatal sync race error
  }
}

function normalizeLang(raw: string | null | undefined): SupportedLang {
  if (raw === 'ku' || raw === 'ar') return raw;
  return 'en';
}

function localizeChapter(row: SnapshotChapter, lang: SupportedLang, questionCount: number): Chapter {
  let title = row.title;
  let description = row.description;
  if (lang === 'ku') {
    title = (row.title_ku || '').trim() || (/^Chapter \d+$/i.test(row.title) ? `بەشی ${row.chapter_number}` : row.title);
    description = (row.description_ku || '').trim() || row.description;
  } else if (lang === 'ar') {
    title = (row.title_ar || '').trim() || (/^Chapter \d+$/i.test(row.title) ? `الفصل ${row.chapter_number}` : row.title);
    description = (row.description_ar || '').trim() || row.description;
  }
  return {
    chapter_number: row.chapter_number,
    title,
    description,
    raw_title: row.title,
    raw_description: row.description,
    updated_at: row.updated_at,
    question_count: questionCount,
  };
}

function getChapterTitleMap(lang: SupportedLang): Map<number, string> {
  const map = new Map<number, string>();
  for (const ch of snapshot.chapters) {
    map.set(ch.chapter_number, localizeChapter(ch, lang, 0).title);
  }
  return map;
}

function localizeQuestionFields(
  q: SnapshotQuestion,
  lang: SupportedLang,
  chapterMap: Map<number, string>
) {
  const chapterTitle = q.chapter_number ? chapterMap.get(q.chapter_number) || `Chapter ${q.chapter_number}` : null;
  if (lang === 'ku') {
    return {
      chapterTitle,
      questionText: (q.question_text_ku || '').trim() || q.question_text,
      optionA: (q.option_a_ku || '').trim() || q.option_a,
      optionB: (q.option_b_ku || '').trim() || q.option_b,
      optionC: (q.option_c_ku || '').trim() || q.option_c,
      optionD: (q.option_d_ku || '').trim() || q.option_d,
      explanation: (q.explanation_ku || '').trim() || q.explanation,
    };
  }
  if (lang === 'ar') {
    return {
      chapterTitle,
      questionText: (q.question_text_ar || '').trim() || q.question_text,
      optionA: (q.option_a_ar || '').trim() || q.option_a,
      optionB: (q.option_b_ar || '').trim() || q.option_b,
      optionC: (q.option_c_ar || '').trim() || q.option_c,
      optionD: (q.option_d_ar || '').trim() || q.option_d,
      explanation: (q.explanation_ar || '').trim() || q.explanation,
    };
  }
  return {
    chapterTitle,
    questionText: q.question_text,
    optionA: q.option_a,
    optionB: q.option_b,
    optionC: q.option_c,
    optionD: q.option_d,
    explanation: q.explanation,
  };
}

function getOptionText(
  loc: ReturnType<typeof localizeQuestionFields>,
  opt: 'A' | 'B' | 'C' | 'D'
): string {
  if (opt === 'A') return loc.optionA;
  if (opt === 'B') return loc.optionB;
  if (opt === 'C') return loc.optionC;
  return loc.optionD;
}

function isPrivilegedCachedUser(): boolean {
  const cached = getCachedUserLocal();
  return Boolean(cached && (cached.role === 'teacher' || cached.isAdmin));
}

function isAdminCachedUser(): boolean {
  const cached = getCachedUserLocal();
  if (!cached) return false;
  return Boolean(cached.isAdmin || cached.email?.trim().toLowerCase() === MAIN_ADMIN_EMAIL);
}

function buildFirebaseAppUser(
  uid: string,
  fbEmail: string,
  fbName: string,
  fbPhoto: string,
  emailVerified: boolean,
  cloudProfile: Partial<CloudUserProfile> | null
): User {
  const email =
    (fbEmail || cloudProfile?.email || '').trim().toLowerCase() ||
    `google_${uid}@grade9hub.local`;
  const isMainAdmin = emailVerified && email === MAIN_ADMIN_EMAIL;
  const profiles = readLocalJson<Record<string, User>>(STATIC_PROFILES_KEY, {});
  const prevProfile = profiles[email];
  const nowIso = new Date().toISOString();

  const resolvedRole: 'student' | 'teacher' = isMainAdmin
    ? 'teacher'
    : cloudProfile?.role === 'teacher' || prevProfile?.role === 'teacher'
    ? 'teacher'
    : 'student';
  const resolvedAdmin = isMainAdmin
    ? true
    : Boolean(cloudProfile?.isAdmin ?? prevProfile?.isAdmin ?? false);

  const name =
    (cloudProfile?.name || prevProfile?.name || fbName || (isMainAdmin ? 'Mr. Kasrawan' : formatDisplayNameFromEmail(email)))
      .trim()
      .slice(0, 120) || 'Grade 9 Student';

  const avatarCandidate =
    cloudProfile?.avatarUrl || prevProfile?.avatar_url || fbPhoto || '';

  return {
    id: prevProfile?.id || stableNumericId(uid),
    name,
    email,
    role: resolvedRole,
    isAdmin: resolvedAdmin,
    grade: cloudProfile?.grade || prevProfile?.grade || 'Grade 9',
    bio:
      cloudProfile?.bio ||
      prevProfile?.bio ||
      (isMainAdmin
        ? 'Science Teacher | Web Developer passionate about Grade 9 science education and building interactive educational tools.'
        : ''),
    birthday: cloudProfile?.birthday || prevProfile?.birthday || '',
    avatar_url: avatarCandidate,
    notif_prompt_status:
      cloudProfile?.notifPromptStatus ?? prevProfile?.notif_prompt_status ?? '',
    notifications_enabled:
      cloudProfile?.notificationsEnabled !== undefined
        ? cloudProfile.notificationsEnabled
        : prevProfile?.notifications_enabled !== false,
    isRestricted: isMainAdmin
      ? false
      : Boolean(cloudProfile?.isRestricted ?? prevProfile?.isRestricted ?? false),
    restrictionReason: isMainAdmin
      ? ''
      : cloudProfile?.restrictionReason ?? prevProfile?.restrictionReason ?? '',
    lastLoginAt: nowIso,
    created_at: prevProfile?.created_at || nowIso,
  };
}

interface StaticPresenceEntry {
  online: boolean;
  section: string;
  updatedAt: number;
}

function updateStaticPresence(userId: number, online: boolean, section = 'home'): void {
  const all = readLocalJson<Record<string, StaticPresenceEntry>>(STATIC_PRESENCE_KEY, {});
  all[String(userId)] = {
    online,
    section: online ? section : '',
    updatedAt: Date.now(),
  };
  writeLocalJson(STATIC_PRESENCE_KEY, all);
}

function getLocalAppSettings(): AppSettings {
  const stored = readLocalJson<Partial<AppSettings>>(STATIC_SETTINGS_KEY, {});
  const sanitizedSlides = sanitizeHeroSlidesList(stored.heroSlides);
  return {
    allowStudentRegistration:
      typeof stored.allowStudentRegistration === 'boolean'
        ? stored.allowStudentRegistration
        : DEFAULT_APP_SETTINGS.allowStudentRegistration,
    communityEnabled:
      typeof stored.communityEnabled === 'boolean'
        ? stored.communityEnabled
        : DEFAULT_APP_SETTINGS.communityEnabled,
    communityPostingEnabled:
      typeof stored.communityPostingEnabled === 'boolean'
        ? stored.communityPostingEnabled
        : DEFAULT_APP_SETTINGS.communityPostingEnabled,
    aiTutorEnabled:
      typeof stored.aiTutorEnabled === 'boolean'
        ? stored.aiTutorEnabled
        : DEFAULT_APP_SETTINGS.aiTutorEnabled,
    defaultLanguage:
      stored.defaultLanguage === 'ku' || stored.defaultLanguage === 'ar'
        ? stored.defaultLanguage
        : DEFAULT_APP_SETTINGS.defaultLanguage,
    maintenanceMessage:
      typeof stored.maintenanceMessage === 'string' ? stored.maintenanceMessage.slice(0, 300) : '',
    ...(sanitizedSlides.length > 0 ? { heroSlides: sanitizedSlides } : {}),
    authProviders: {
      google: stored.authProviders?.google !== false,
      emailPassword: stored.authProviders?.emailPassword !== false,
    },
    updatedAt: stored.updatedAt,
  };
}

function saveLocalAppSettingsWithStatus(
  patch: Partial<AppSettings> & { heroSlides?: AppSettings['heroSlides'] | null }
): { ok: boolean; settings: AppSettings } {
  const cur = getLocalAppSettings();
  let nextSlides = cur.heroSlides;
  if (patch.heroSlides === null) {
    nextSlides = undefined;
  } else if (patch.heroSlides !== undefined) {
    const cleanSlides = sanitizeHeroSlidesList(patch.heroSlides);
    nextSlides = cleanSlides.length > 0 ? cleanSlides : undefined;
  }

  const next: AppSettings = {
    allowStudentRegistration:
      typeof patch.allowStudentRegistration === 'boolean'
        ? patch.allowStudentRegistration
        : cur.allowStudentRegistration,
    communityEnabled:
      typeof patch.communityEnabled === 'boolean'
        ? patch.communityEnabled
        : cur.communityEnabled,
    communityPostingEnabled:
      typeof patch.communityPostingEnabled === 'boolean'
        ? patch.communityPostingEnabled
        : cur.communityPostingEnabled,
    aiTutorEnabled:
      typeof patch.aiTutorEnabled === 'boolean' ? patch.aiTutorEnabled : cur.aiTutorEnabled,
    defaultLanguage:
      patch.defaultLanguage === 'ku' || patch.defaultLanguage === 'ar' || patch.defaultLanguage === 'en'
        ? patch.defaultLanguage
        : cur.defaultLanguage,
    maintenanceMessage:
      typeof patch.maintenanceMessage === 'string'
        ? patch.maintenanceMessage.trim().slice(0, 300)
        : cur.maintenanceMessage,
    ...(nextSlides ? { heroSlides: nextSlides } : {}),
    authProviders: {
      google:
        typeof patch.authProviders?.google === 'boolean'
          ? patch.authProviders.google
          : cur.authProviders?.google !== false,
      emailPassword:
        typeof patch.authProviders?.emailPassword === 'boolean'
          ? patch.authProviders.emailPassword
          : cur.authProviders?.emailPassword !== false,
    },
    updatedAt: new Date().toISOString(),
  };
  const ok = writeLocalJson(STATIC_SETTINGS_KEY, next);
  return { ok, settings: next };
}

function saveLocalAppSettings(
  patch: Partial<AppSettings> & { heroSlides?: AppSettings['heroSlides'] | null }
): AppSettings {
  return saveLocalAppSettingsWithStatus(patch).settings;
}

interface StaticCommunityStore {
  posts: CommunityPost[];
  dms: CommunityDirectMessage[];
  groups: CommunityGroup[];
  groupMembers: Record<string, CommunityGroupMember[]>;
  groupMessages: Record<string, CommunityGroupMessage[]>;
}

function getStaticCommunityStore(): StaticCommunityStore {
  const raw = readLocalJson<Partial<StaticCommunityStore>>(STATIC_COMMUNITY_KEY, {});
  return {
    posts: Array.isArray(raw.posts) ? raw.posts : [],
    dms: Array.isArray(raw.dms) ? raw.dms : [],
    groups: Array.isArray(raw.groups) ? raw.groups : [],
    groupMembers: raw.groupMembers && typeof raw.groupMembers === 'object' ? raw.groupMembers : {},
    groupMessages: raw.groupMessages && typeof raw.groupMessages === 'object' ? raw.groupMessages : {},
  };
}

function saveStaticCommunityStore(store: StaticCommunityStore): void {
  writeLocalJson(STATIC_COMMUNITY_KEY, {
    posts: store.posts.slice(0, 100),
    dms: store.dms.slice(-300),
    groups: store.groups.slice(0, 40),
    groupMembers: store.groupMembers,
    groupMessages: store.groupMessages,
  });
}

async function buildMergedAccountsRegistry(): Promise<{
  users: Array<AdminUserRecord & { cloudUid?: string }>;
  peers: CommunityPeer[];
  diagnostics: { hasError: boolean; source: string; errors: string[] };
}> {
  const cached = getCachedUserLocal();
  const localProfiles = readLocalJson<Record<string, User>>(STATIC_PROFILES_KEY, {});
  const allStats = readLocalJson<Record<string, StoredStaticStats>>(STATIC_STATS_KEY, {});
  const localPresence = readLocalJson<Record<string, StaticPresenceEntry>>(STATIC_PRESENCE_KEY, {});
  const isPrivileged = Boolean(cached && (cached.role === 'teacher' || cached.isAdmin));
  const localErrors: string[] = [];

  const [cloudUsers, cloudPeers, cloudLeaderboard] = await Promise.all([
    isPrivileged
      ? fetchCloudRegisteredUsersAsAdmin().catch((err) => {
          localErrors.push(`admin_users: ${err instanceof Error ? err.message : String(err)}`);
          return [];
        })
      : Promise.resolve([]),
    pullAllPeerPresence().catch((err) => {
      localErrors.push(`peer_presence: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }),
    fetchFirestoreLeaderboard().catch((err) => {
      localErrors.push(`leaderboard_entries: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }),
  ]);

  const byId = new Map<number, AdminUserRecord & { cloudUid?: string }>();
  const metaById = new Map<number, { rank: number; freshMs: number }>();
  const emailToId = new Map<string, number>();
  const uidToId = new Map<string, number>();

  const isGenericName = (n?: string) => {
    const s = (n || '').trim().toLowerCase();
    return !s || s === 'grade 9 student' || s === 'student' || /^student\s+[a-z0-9_-]{4,8}$/.test(s);
  };

  const upsertProfile = (
    entry: {
      id?: number;
      cloudUid?: string;
      accountKey?: string;
      name: string;
      email: string;
      role: 'student' | 'teacher';
      isAdmin: boolean;
      grade?: string;
      bio?: string;
      birthday?: string;
      avatar_url?: string;
      online?: boolean;
      currentSection?: string;
      isRestricted?: boolean;
      restrictionReason?: string;
      lastLoginAt?: string;
      lastActiveAt?: string;
      quizzesCompleted?: number;
      questionsAnswered?: number;
      correctAnswers?: number;
      avgScorePercent?: number;
      bestScorePercent?: number;
      totalPoints?: number;
      quizPoints?: number;
      activityPoints?: number;
      fairScore?: number;
      activityScore?: number;
      state_version_v2?: number;
      updated_at_ms?: number;
      source?: 'local' | 'cloud';
      created_at?: string;
    },
    sourceRank = 0
  ) => {
    const normEmail = (entry.email || '').trim().toLowerCase();
    let existingId =
      (normEmail && emailToId.get(normEmail)) ||
      (entry.cloudUid && uidToId.get(entry.cloudUid)) ||
      (entry.accountKey && uidToId.get(entry.accountKey)) ||
      entry.id;
    if (existingId && byId.has(existingId)) {
      const collisionCandidate = byId.get(existingId)!;
      const emailMismatch =
        Boolean(normEmail && collisionCandidate.email && collisionCandidate.email !== normEmail);
      const uidMismatch =
        Boolean(entry.cloudUid && collisionCandidate.cloudUid && collisionCandidate.cloudUid !== entry.cloudUid);
      if (emailMismatch || uidMismatch) {
        existingId = undefined;
      }
    }
    let id =
      existingId ||
      stableNumericId(normEmail || entry.cloudUid || entry.accountKey || entry.name || String(Math.random()));
    while (byId.has(id)) {
      const candidate = byId.get(id)!;
      const sameEmail = Boolean(normEmail && candidate.email === normEmail);
      const sameUid = Boolean(entry.cloudUid && candidate.cloudUid === entry.cloudUid);
      const sameFallbackId =
        !normEmail &&
        !candidate.email &&
        !entry.cloudUid &&
        !candidate.cloudUid &&
        candidate.id === entry.id;
      if (sameEmail || sameUid || sameFallbackId) break;
      id += 1;
    }
    if (normEmail) emailToId.set(normEmail, id);
    if (entry.cloudUid) uidToId.set(entry.cloudUid, id);
    if (entry.accountKey) uidToId.set(entry.accountKey, id);

    const prev = byId.get(id);
    const prevMeta = metaById.get(id);
    const stats = allStats[String(id)];
    const locPres = localPresence[String(id)];
    const locPresOnline =
      Boolean(locPres && locPres.online && Date.now() - locPres.updatedAt <= PRESENCE_TTL_MS);

    const localAvgs = stats ? computeStoredQuizAverages(stats) : { avgScorePercent: 0, bestScorePercent: 0 };
    const quizzes = Math.max(
      Number(entry.quizzesCompleted || 0),
      Number(prev?.quizzesCompleted || 0),
      Number(stats?.quizzesCompleted || 0)
    );
    const correct = Math.max(
      Number(entry.correctAnswers || 0),
      Number(prev?.correctAnswers || 0),
      Number(stats?.correctAnswers || 0)
    );
    const answered = Math.max(
      Number(entry.questionsAnswered || 0),
      Number(prev?.questionsAnswered || 0),
      Number(stats?.questionsAnswered || 0),
      correct
    );
    const activityPoints = Math.max(
      Number(entry.activityPoints || 0),
      Number(prev?.activityPoints || 0),
      Number(stats?.activityPoints || 0)
    );
    const quizPoints = Math.max(
      Number(entry.quizPoints || 0),
      Number(prev?.quizPoints || 0),
      Number(stats?.quizPoints || 0)
    );
    const totalPoints = Math.max(
      Number(entry.totalPoints || 0),
      Number(prev?.totalPoints || 0),
      Number(stats?.totalPoints || 0),
      quizPoints + activityPoints
    );

    const candidateAvg =
      stats && stats.attempts.length > 0 && Number(stats.quizzesCompleted || 0) >= Math.max(Number(entry.quizzesCompleted || 0), Number(prev?.quizzesCompleted || 0))
        ? localAvgs.avgScorePercent
        : Number(entry.avgScorePercent || 0) ||
          Number(prev?.avgScorePercent || 0) ||
          localAvgs.avgScorePercent;

    const candidateBest = Math.max(
      Number(entry.bestScorePercent || 0),
      Number(prev?.bestScorePercent || 0),
      localAvgs.bestScorePercent,
      candidateAvg
    );

    const fair = computeStudentFairMetrics({
      correctAnswers: correct,
      questionsAnswered: answered,
      quizzesCompleted: quizzes,
      avgScorePercent: candidateAvg,
      bestScorePercent: candidateBest,
      activityPoints,
      aiTutorTurns: prev?.aiTutorTurns || 0,
    });

    const isMain = normEmail === MAIN_ADMIN_EMAIL;
    const isMe = Boolean(cached && (cached.id === id || (normEmail && cached.email.toLowerCase() === normEmail)));
    const resolvedOnline = Boolean(entry.online || prev?.online || locPresOnline || isMe);

    const latestActive = [
      entry.lastActiveAt,
      prev?.lastActiveAt,
      locPres ? new Date(locPres.updatedAt).toISOString() : '',
    ]
      .filter((v): v is string => Boolean(v && v.trim()))
      .sort()
      .pop() || '';
    const updatedAtMs = Math.max(
      Number(entry.updated_at_ms || 0),
      Number(prev?.updated_at_ms || 0),
      parseStaticTimestampMs(latestActive),
      parseStaticTimestampMs(entry.lastLoginAt),
      Date.now()
    );
    const activityScoreVal = Math.max(
      Number(entry.activityScore || 0),
      Number(prev?.activityScore || 0),
      fair.activityScore
    );
    const stateVersionV2 = Math.max(
      Number(entry.state_version_v2 || 0),
      Number(prev?.state_version_v2 || 0),
      totalPoints + fair.quizzesCompleted + fair.questionsAnswered,
      1
    );

    const incomingFreshMs = Math.max(
      Number(entry.updated_at_ms || 0),
      parseStaticTimestampMs(entry.lastActiveAt)
    );
    const incomingWinsProfile =
      !prev ||
      !prevMeta ||
      sourceRank > prevMeta.rank ||
      (sourceRank === prevMeta.rank && incomingFreshMs >= prevMeta.freshMs);

    const rawName = (entry.name || '').trim();
    const resolvedName =
      !isGenericName(rawName) && (incomingWinsProfile || isGenericName(prev?.name))
        ? rawName
        : prev?.name || rawName || 'Grade 9 Student';
    const incomingAvatar =
      entry.avatar_url !== undefined ? sanitizePortableAvatarUrl(entry.avatar_url) : undefined;
    const prevAvatar = prev?.avatar_url ? sanitizePortableAvatarUrl(prev.avatar_url) : '';
    const resolvedAvatar = incomingWinsProfile
      ? incomingAvatar !== undefined
        ? incomingAvatar
        : prevAvatar
      : prevAvatar || incomingAvatar || '';

    byId.set(id, {
      id,
      cloudUid: entry.cloudUid || prev?.cloudUid,
      name: resolvedName,
      email: normEmail || prev?.email || '',
      role: isMain ? 'teacher' : entry.role || prev?.role || 'student',
      isAdmin: isMain || Boolean(entry.isAdmin || prev?.isAdmin),
      grade: incomingWinsProfile
        ? entry.grade !== undefined
          ? entry.grade || prev?.grade || 'Grade 9'
          : prev?.grade || 'Grade 9'
        : prev?.grade || entry.grade || 'Grade 9',
      bio: incomingWinsProfile ? entry.bio ?? prev?.bio ?? '' : prev?.bio ?? entry.bio ?? '',
      birthday: incomingWinsProfile
        ? entry.birthday ?? prev?.birthday ?? ''
        : prev?.birthday ?? entry.birthday ?? '',
      avatar_url: resolvedAvatar,
      online: resolvedOnline,
      currentSection: resolvedOnline
        ? entry.currentSection || prev?.currentSection || locPres?.section || 'home'
        : '',
      isRestricted: isMain ? false : Boolean(entry.isRestricted ?? prev?.isRestricted ?? false),
      restrictionReason: isMain
        ? ''
        : entry.restrictionReason ?? prev?.restrictionReason ?? '',
      lastLoginAt: entry.lastLoginAt || prev?.lastLoginAt || '',
      lastActiveAt: latestActive,
      quizzesCompleted: fair.quizzesCompleted,
      questionsAnswered: fair.questionsAnswered,
      correctAnswers: fair.correctAnswers,
      avgScorePercent: fair.avgScorePercent,
      bestScorePercent: fair.bestScorePercent,
      totalPoints,
      quizPoints,
      activityPoints,
      fairScore: fair.fairScore,
      activityScore: activityScoreVal,
      total_points_v2: totalPoints,
      quiz_points_v2: quizPoints,
      activity_points_v2: activityPoints,
      quiz_attempt_count_v2: fair.quizzesCompleted,
      questions_answered_v2: fair.questionsAnswered,
      correct_answers_v2: fair.correctAnswers,
      avg_score_percent_v2: fair.avgScorePercent,
      best_score_percent_v2: fair.bestScorePercent,
      fair_score_v2: fair.fairScore,
      activity_score_v2: activityScoreVal,
      state_version_v2: stateVersionV2,
      updated_at_ms: updatedAtMs,
      aiTutorTurns: prev?.aiTutorTurns || 0,
      source: entry.source || prev?.source || 'local',
      created_at: entry.created_at || prev?.created_at || new Date().toISOString(),
    });
    metaById.set(id, {
      rank: prevMeta ? Math.max(prevMeta.rank, sourceRank) : sourceRank,
      freshMs: incomingWinsProfile
        ? Math.max(prevMeta?.freshMs || 0, incomingFreshMs)
        : prevMeta?.freshMs || incomingFreshMs,
    });
  };

  for (const cu of cloudUsers) {
    upsertProfile(
      {
        id: cu.uid
          ? stableNumericId(cu.uid)
          : cu.accountKey
          ? stableNumericId(cu.accountKey)
          : stableNumericId(cu.email),
        cloudUid: cu.uid || cu.accountKey,
        accountKey: cu.accountKey,
        name: cu.name,
        email: cu.email,
        role: cu.role,
        isAdmin: cu.isAdmin,
        grade: cu.grade,
        bio: cu.bio,
        birthday: cu.birthday,
        avatar_url: cu.avatarUrl,
        isRestricted: cu.isRestricted,
        restrictionReason: cu.restrictionReason,
        lastLoginAt: cu.lastLoginAt,
        lastActiveAt: cu.lastActiveAt,
        quizzesCompleted: cu.quizzesCompleted,
        questionsAnswered: cu.questionsAnswered,
        correctAnswers: cu.correctAnswers,
        avgScorePercent: cu.avgScorePercent,
        bestScorePercent: cu.bestScorePercent,
        totalPoints: cu.totalPoints,
        quizPoints: cu.quizPoints,
        activityPoints: cu.activityPoints,
        fairScore: cu.fairScore,
        activityScore: cu.activityScore,
        state_version_v2: cu.state_version_v2,
        updated_at_ms: cu.updated_at_ms,
        source: 'cloud',
        created_at: cu.createdAtIso,
      },
      3
    );
  }

  for (const cp of cloudPeers) {
    const matchedByUid = uidToId.get(cp.uid);
    const targetId = matchedByUid || cp.numericId || stableNumericId(cp.uid);
    upsertProfile(
      {
        id: targetId,
        cloudUid: cp.uid,
        name: cp.name,
        email: '',
        role: cp.role,
        isAdmin: cp.isAdmin,
        grade: cp.grade,
        bio: cp.bio,
        avatar_url: cp.avatarUrl,
        online: cp.online,
        currentSection: cp.currentSection,
        isRestricted: cp.isRestricted,
        lastActiveAt: cp.lastActiveAtIso,
        source: 'cloud',
      },
      1
    );
  }

  for (const lb of cloudLeaderboard) {
    const targetId = uidToId.get(lb.uid) || stableNumericId(lb.uid);
    upsertProfile(
      {
        id: targetId,
        cloudUid: lb.uid,
        name: lb.name,
        email: '',
        role: 'student',
        isAdmin: false,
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
        source: 'cloud',
      },
      2
    );
  }

  for (const [profileKey, lp] of Object.entries(localProfiles)) {
    const resolvedEmail = (lp?.email || profileKey || '').trim().toLowerCase();
    if (!lp || !resolvedEmail) continue;
    upsertProfile(
      {
        id: lp.id,
        name: lp.name || formatDisplayNameFromEmail(resolvedEmail),
        email: resolvedEmail,
        role: lp.role === 'teacher' ? 'teacher' : 'student',
        isAdmin: Boolean(lp.isAdmin),
        grade: lp.grade,
        bio: lp.bio,
        birthday: lp.birthday,
        avatar_url: lp.avatar_url,
        isRestricted: lp.isRestricted,
        restrictionReason: lp.restrictionReason,
        lastLoginAt: lp.lastLoginAt,
        source: 'local',
        created_at: lp.created_at,
      },
      0
    );
  }

  if (cached) {
    upsertProfile(
      {
        id: cached.id,
        cloudUid: auth.currentUser?.uid,
        name: cached.name,
        email: cached.email,
        role: cached.role,
        isAdmin: Boolean(cached.isAdmin),
        grade: cached.grade,
        bio: cached.bio,
        birthday: cached.birthday,
        avatar_url: cached.avatar_url,
        online: true,
        currentSection: localPresence[String(cached.id)]?.section || 'home',
        isRestricted: cached.isRestricted,
        restrictionReason: cached.restrictionReason,
        lastLoginAt: cached.lastLoginAt,
        lastActiveAt: new Date().toISOString(),
        source: auth.currentUser ? 'cloud' : 'local',
        created_at: cached.created_at,
      },
      4
    );
  }

  const users = Array.from(byId.values()).sort((a, b) => {
    if (Boolean(a.isAdmin) !== Boolean(b.isAdmin)) return a.isAdmin ? -1 : 1;
    if (a.role !== b.role) return a.role === 'teacher' ? -1 : 1;
    if (Boolean(a.online) !== Boolean(b.online)) return a.online ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const peers: CommunityPeer[] = users.map((u) => ({
    id: u.id,
    name: u.name,
    ...(isPrivileged && u.email ? { email: u.email } : {}),
    role: u.role,
    isAdmin: u.isAdmin,
    grade: u.grade,
    bio: u.bio || '',
    avatar_url: u.avatar_url || '',
    online: Boolean(u.online),
    currentSection: u.currentSection || '',
    lastActiveAt: u.lastActiveAt || '',
    lastLoginAt: u.lastLoginAt || '',
    isRestricted: Boolean(u.isRestricted),
  }));

  const cloudDiag = getLastCloudSyncDiagnostics();
  const combinedErrors = Array.from(new Set([...localErrors, ...cloudDiag.errors]));

  return {
    users,
    peers,
    diagnostics: {
      hasError: combinedErrors.length > 0,
      source: 'cloud-registry',
      errors: combinedErrors,
    },
  };
}

function computeMedal(rank: number): CompetitionMedal {
  if (rank === 1) return 'gold';
  if (rank === 2) return 'silver';
  if (rank === 3) return 'bronze';
  return null;
}

async function buildLeaderboardResponse(): Promise<CompetitionLeaderboardResponse> {
  const currentUser = getCachedUserLocal();
  const myStats = currentUser ? getUserStats(currentUser.id) : getUserStats(0);
  const myAvgs = computeStoredQuizAverages(myStats);
  const currentFbUid = auth.currentUser?.uid || '';

  const { users, diagnostics } = await buildMergedAccountsRegistry();
  const studentAccounts = users.filter((u) => u.role === 'student' && !u.isAdmin);

  const entries: LeaderboardEntry[] = studentAccounts.map((u) => {
    const isMe = Boolean(
      (currentUser &&
        (u.id === currentUser.id ||
          (u.email && currentUser.email && u.email.toLowerCase() === currentUser.email.toLowerCase()))) ||
        (currentFbUid && u.cloudUid === currentFbUid)
    );

    const quizPoints = isMe ? Math.max(Number(u.quizPoints || 0), myStats.quizPoints) : Number(u.quizPoints || 0);
    const activityPoints = isMe
      ? Math.max(Number(u.activityPoints || 0), myStats.activityPoints)
      : Number(u.activityPoints || 0);
    const totalPoints = isMe
      ? Math.max(Number(u.totalPoints || 0), myStats.totalPoints, quizPoints + activityPoints)
      : Math.max(Number(u.totalPoints || 0), quizPoints + activityPoints);
    const quizzesCompleted = isMe
      ? Math.max(Number(u.quizzesCompleted || 0), myStats.quizzesCompleted)
      : Number(u.quizzesCompleted || 0);
    const correctAnswers = isMe
      ? Math.max(Number(u.correctAnswers || 0), myStats.correctAnswers)
      : Number(u.correctAnswers || 0);
    const questionsAnswered = isMe
      ? Math.max(Number(u.questionsAnswered || 0), myStats.questionsAnswered, correctAnswers)
      : Math.max(Number(u.questionsAnswered || 0), correctAnswers);

    const metrics = computeStudentFairMetrics({
      correctAnswers,
      questionsAnswered,
      quizzesCompleted,
      avgScorePercent: isMe && myStats.attempts.length > 0 ? myAvgs.avgScorePercent : Number(u.avgScorePercent || 0),
      bestScorePercent: isMe
        ? Math.max(Number(u.bestScorePercent || 0), myAvgs.bestScorePercent)
        : Number(u.bestScorePercent || 0),
      activityPoints,
      aiTutorTurns: Number(u.aiTutorTurns || 0),
    });

    const activityScore = Math.max(Number(u.activityScore || 0), metrics.activityScore);
    const updatedAtMs = Math.max(
      Number(u.updated_at_ms || 0),
      parseStaticTimestampMs(u.lastActiveAt),
      parseStaticTimestampMs(u.lastLoginAt),
      Date.now()
    );
    const stateVersionV2 = Math.max(
      Number(u.state_version_v2 || 0),
      totalPoints + metrics.quizzesCompleted + metrics.questionsAnswered,
      1
    );

    return {
      rank: 0,
      userId: u.id,
      name: u.name,
      grade: u.grade || 'Grade 9',
      avatar_url: u.avatar_url || '',
      online: Boolean(u.online || isMe),
      totalPoints,
      quizPoints,
      activityPoints,
      quizzesCompleted: metrics.quizzesCompleted,
      correctAnswers: metrics.correctAnswers,
      questionsAnswered: metrics.questionsAnswered,
      accuracyPercent: metrics.accuracyPercent,
      avgScorePercent: metrics.avgScorePercent,
      bestScorePercent: metrics.bestScorePercent,
      fairScore: metrics.fairScore,
      activityScore,
      total_points_v2: totalPoints,
      quiz_points_v2: quizPoints,
      activity_points_v2: activityPoints,
      quiz_attempt_count_v2: metrics.quizzesCompleted,
      questions_answered_v2: metrics.questionsAnswered,
      correct_answers_v2: metrics.correctAnswers,
      avg_score_percent_v2: metrics.avgScorePercent,
      best_score_percent_v2: metrics.bestScorePercent,
      fair_score_v2: metrics.fairScore,
      activity_score_v2: activityScore,
      state_version_v2: stateVersionV2,
      updated_at_ms: updatedAtMs,
      lastActiveAt: u.lastActiveAt || '',
      badge: null,
      isCurrentUser: isMe,
    };
  });

  entries.sort((a, b) =>
    compareStudentsByFairRank(
      {
        name: a.name,
        online: a.online,
        fairScore: a.fairScore ?? a.accuracyPercent,
        accuracyPercent: a.accuracyPercent,
        avgScorePercent: a.avgScorePercent,
        totalPoints: a.totalPoints,
        quizzesCompleted: a.quizzesCompleted,
        correctAnswers: a.correctAnswers,
        questionsAnswered: a.questionsAnswered,
        activityScore: a.activityScore ?? 0,
      },
      {
        name: b.name,
        online: b.online,
        fairScore: b.fairScore ?? b.accuracyPercent,
        accuracyPercent: b.accuracyPercent,
        avgScorePercent: b.avgScorePercent,
        totalPoints: b.totalPoints,
        quizzesCompleted: b.quizzesCompleted,
        correctAnswers: b.correctAnswers,
        questionsAnswered: b.questionsAnswered,
        activityScore: b.activityScore ?? 0,
      }
    )
  );

  entries.forEach((entry, idx) => {
    entry.rank = idx + 1;
    entry.badge = computeMedal(entry.rank);
  });

  const topStudent =
    entries.find(
      (e) => e.questionsAnswered > 0 || e.quizzesCompleted > 0 || e.totalPoints > 0
    ) || null;

  const mostActiveStudent =
    [...entries]
      .filter((e) => (e.activityScore ?? 0) > 0 || e.online)
      .sort((a, b) =>
        compareStudentsByActivity(
          {
            name: a.name,
            online: a.online,
            fairScore: a.fairScore ?? 0,
            accuracyPercent: a.accuracyPercent,
            quizzesCompleted: a.quizzesCompleted,
            correctAnswers: a.correctAnswers,
            questionsAnswered: a.questionsAnswered,
            activityScore: a.activityScore ?? 0,
          },
          {
            name: b.name,
            online: b.online,
            fairScore: b.fairScore ?? 0,
            accuracyPercent: b.accuracyPercent,
            quizzesCompleted: b.quizzesCompleted,
            correctAnswers: b.correctAnswers,
            questionsAnswered: b.questionsAnswered,
            activityScore: b.activityScore ?? 0,
          }
        )
      )[0] || null;

  const meEntry = entries.find((e) => e.isCurrentUser);
  const myMetrics = computeStudentFairMetrics({
    correctAnswers: myStats.correctAnswers,
    questionsAnswered: myStats.questionsAnswered,
    quizzesCompleted: myStats.quizzesCompleted,
    avgScorePercent: myAvgs.avgScorePercent,
    bestScorePercent: myAvgs.bestScorePercent,
    activityPoints: myStats.activityPoints,
  });

  return {
    leaderboard: entries,
    topThree: entries.slice(0, 3),
    topStudent,
    mostActiveStudent,
    myStats: {
      rank: meEntry ? meEntry.rank : null,
      totalPoints: meEntry ? meEntry.totalPoints : myStats.totalPoints,
      quizPoints: meEntry ? meEntry.quizPoints : myStats.quizPoints,
      activityPoints: meEntry ? meEntry.activityPoints : myStats.activityPoints,
      quizzesCompleted: meEntry ? meEntry.quizzesCompleted : myStats.quizzesCompleted,
      correctAnswers: meEntry ? meEntry.correctAnswers : myStats.correctAnswers,
      questionsAnswered: meEntry ? meEntry.questionsAnswered : myStats.questionsAnswered,
      accuracyPercent: meEntry ? meEntry.accuracyPercent : myMetrics.accuracyPercent,
      avgScorePercent: meEntry ? meEntry.avgScorePercent : myMetrics.avgScorePercent,
      bestScorePercent: meEntry ? meEntry.bestScorePercent : myAvgs.bestScorePercent,
      fairScore: meEntry ? meEntry.fairScore : myMetrics.fairScore,
      activityScore: meEntry ? meEntry.activityScore : myMetrics.activityScore,
      total_points_v2: meEntry ? meEntry.total_points_v2 ?? meEntry.totalPoints : myStats.totalPoints,
      quiz_points_v2: meEntry ? meEntry.quiz_points_v2 ?? meEntry.quizPoints : myStats.quizPoints,
      activity_points_v2: meEntry ? meEntry.activity_points_v2 ?? meEntry.activityPoints : myStats.activityPoints,
      quiz_attempt_count_v2: meEntry ? meEntry.quiz_attempt_count_v2 ?? meEntry.quizzesCompleted : myStats.quizzesCompleted,
      questions_answered_v2: meEntry ? meEntry.questions_answered_v2 ?? meEntry.questionsAnswered : myStats.questionsAnswered,
      correct_answers_v2: meEntry ? meEntry.correct_answers_v2 ?? meEntry.correctAnswers : myStats.correctAnswers,
      avg_score_percent_v2: meEntry ? meEntry.avg_score_percent_v2 ?? meEntry.avgScorePercent : myMetrics.avgScorePercent,
      best_score_percent_v2: meEntry ? meEntry.best_score_percent_v2 ?? meEntry.bestScorePercent : myAvgs.bestScorePercent,
      fair_score_v2: meEntry ? meEntry.fair_score_v2 ?? meEntry.fairScore : myMetrics.fairScore,
      activity_score_v2: meEntry ? meEntry.activity_score_v2 ?? meEntry.activityScore : myMetrics.activityScore,
      state_version_v2: meEntry?.state_version_v2 ?? Math.max(1, myStats.totalPoints + myStats.quizzesCompleted + myStats.questionsAnswered),
      updated_at_ms: meEntry?.updated_at_ms ?? Date.now(),
      badge: meEntry ? meEntry.badge : null,
      totalStudents: entries.length,
    },
    recentEvents: myStats.events.slice(0, 25),
    rules: COMPETITION_RULES,
    generatedAt: new Date().toISOString(),
    diagnostics,
  };
}

function parseBody(options: RequestInit): Record<string, unknown> {
  if (!options.body || typeof options.body !== 'string') return {};
  try {
    return (JSON.parse(options.body) as Record<string, unknown>) || {};
  } catch {
    return {};
  }
}

export async function handleStaticApiFallback(
  rawUrl: string,
  options: RequestInit = {}
): Promise<unknown> {
  markStaticHostMode();
  const method = String(options.method || 'GET').toUpperCase();
  const parsed = new URL(rawUrl, 'http://localhost');
  const pathname = parsed.pathname;
  const search = parsed.searchParams;
  const body = parseBody(options);

  // 1. Auth Recovery Status
  if (pathname === '/api/auth/recovery-status') {
    const localSettings = getLocalAppSettings();
    return {
      dbEmpty: false,
      authProviders: {
        google: localSettings.authProviders?.google !== false,
        emailPassword: localSettings.authProviders?.emailPassword !== false,
      },
    };
  }

  // 2. Session Check (/api/auth/me)
  if (pathname === '/api/auth/me') {
    const cached = getCachedUserLocal();
    const token = getSessionTokenLocal();
    await auth.authStateReady().catch(() => {});
    const fbUser = auth.currentUser;

    if (cached || isTrustedCloudAuthUser(fbUser)) {
      const checkEmail = cached?.email || fbUser?.email || '';
      const revokedReason = await getCurrentUserCloudRevocationReason(
        checkEmail,
        fbUser?.uid
      ).catch(() => null);
      if (revokedReason) {
        clearStaticLocalSession();
        if (checkEmail) {
          const profiles = readLocalJson<Record<string, User>>(STATIC_PROFILES_KEY, {});
          delete profiles[checkEmail.trim().toLowerCase()];
          writeLocalJson(STATIC_PROFILES_KEY, profiles);
        }
        return {
          user: null,
          dbEmpty: false,
          sessionRevoked: true,
          reason: revokedReason,
        };
      }
    }

    if (cached && token) {
      return { user: cached, sessionToken: token, dbEmpty: false };
    }
    if (isTrustedCloudAuthUser(fbUser)) {
      const { profile } = await pullCloudUserProfile(fbUser.uid).catch(() => ({
        profile: null,
        attempts: [],
      }));
      const appUser = buildFirebaseAppUser(
        fbUser.uid,
        fbUser.email || '',
        fbUser.displayName || '',
        fbUser.photoURL || '',
        fbUser.emailVerified,
        profile
      );
      const nextToken = `fb_${fbUser.uid}`;
      saveSessionAndCachedUser(appUser, nextToken);
      return { user: appUser, sessionToken: nextToken, dbEmpty: false };
    }
    return { user: null, dbEmpty: false };
  }

  // 3. Firebase Google Sign-In (/api/auth/firebase-login)
  if (pathname === '/api/auth/firebase-login' && method === 'POST') {
    await auth.authStateReady().catch(() => {});
    const fbUser = auth.currentUser;
    if (!fbUser) {
      throw new StaticFallbackHttpError(
        'Google sign-in session could not be verified. Please try again.',
        401
      );
    }
    const revokedReason = await getCurrentUserCloudRevocationReason(
      fbUser.email || '',
      fbUser.uid
    ).catch(() => null);
    if (revokedReason) {
      await signOutFirebaseCloud().catch(() => {});
      clearStaticLocalSession();
      throw new StaticFallbackHttpError(
        revokedReason === 'account_disabled'
          ? 'This account has been disabled by an administrator.'
          : 'This account has been deleted by an administrator.',
        403
      );
    }
    const rememberMe = body.rememberMe !== false;
    const cloudProfile = (body.cloudProfile as Partial<CloudUserProfile> | null) || null;
    const appUser = buildFirebaseAppUser(
      fbUser.uid,
      fbUser.email || '',
      fbUser.displayName || '',
      fbUser.photoURL || '',
      fbUser.emailVerified,
      cloudProfile
    );
    const nextToken = `fb_${fbUser.uid}`;
    recordFreshLoginTimestamp();
    saveSessionAndCachedUser(appUser, nextToken, rememberMe);

    const stats = getUserStats(appUser.id);
    let statsChanged = false;
    if (cloudProfile) {
      const cloudPts = Number(cloudProfile.totalPoints || 0);
      const cloudQuizPts = Number(cloudProfile.quizPoints ?? cloudPts);
      const cloudActPts = Number(cloudProfile.activityPoints || 0);
      const cloudQuizzes = Number(cloudProfile.quizzesCompleted || 0);
      const cloudCorrect = Number(cloudProfile.correctAnswers || 0);
      const cloudAnswered = Math.max(Number(cloudProfile.questionsAnswered || 0), cloudCorrect);

      if (
        cloudPts > stats.totalPoints ||
        cloudQuizzes > stats.quizzesCompleted ||
        cloudAnswered > stats.questionsAnswered
      ) {
        stats.totalPoints = Math.max(stats.totalPoints, cloudPts);
        stats.quizPoints = Math.max(stats.quizPoints, cloudQuizPts);
        stats.activityPoints = Math.max(stats.activityPoints, cloudActPts);
        stats.quizzesCompleted = Math.max(stats.quizzesCompleted, cloudQuizzes);
        stats.correctAnswers = Math.max(stats.correctAnswers, cloudCorrect);
        stats.questionsAnswered = Math.max(stats.questionsAnswered, cloudAnswered);
        if (cloudProfile.avgScorePercent !== undefined) {
          stats.avgScorePercent = Number(cloudProfile.avgScorePercent || 0);
        }
        if (cloudProfile.bestScorePercent !== undefined) {
          stats.bestScorePercent = Math.max(
            Number(stats.bestScorePercent || 0),
            Number(cloudProfile.bestScorePercent || 0)
          );
        }
        statsChanged = true;
      }
    }
    const cloudAttempts = Array.isArray(body.cloudAttempts)
      ? (body.cloudAttempts as Array<{
          mode?: string;
          chapterNumber?: number | null;
          totalQuestions?: number;
          correctCount?: number;
          scorePercent?: number;
        }>)
      : [];
    if (cloudAttempts.length > 0 && stats.attempts.length === 0) {
      stats.attempts = cloudAttempts.slice(0, 60).map((a, idx) => ({
        id: Date.now() + idx,
        mode: a.mode === 'all_chapters' || a.mode === 'general' ? a.mode : 'chapter',
        chapter_number:
          a.chapterNumber && a.chapterNumber >= 1 && a.chapterNumber <= 11
            ? Number(a.chapterNumber)
            : null,
        total_questions: Number(a.totalQuestions || 0),
        correct_count: Number(a.correctCount || 0),
        score_percent: Number(a.scorePercent || 0),
        created_at: new Date().toISOString(),
      }));
      statsChanged = true;
    }
    if (statsChanged) {
      saveUserStats(appUser.id, stats);
    }

    return {
      user: appUser,
      sessionToken: nextToken,
      stats: {
        totalPoints: stats.totalPoints,
        quizzesCompleted: stats.quizzesCompleted,
        correctAnswers: stats.correctAnswers,
      },
    };
  }

  // 4. Email & Password Login (/api/auth/login)
  if (pathname === '/api/auth/login' && method === 'POST') {
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const rememberMe = body.rememberMe !== false;
    if (!email || !password) {
      throw new StaticFallbackHttpError('Email and password are required.', 400);
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new StaticFallbackHttpError('Please enter a valid email address.', 400);
    }

    if (email === MAIN_ADMIN_EMAIL) {
      const decrypted = await decryptAdminVaultWithPassword(email, password).catch(() => null);
      if (!decrypted) {
        throw new StaticFallbackHttpError(
          'Please click "Continue with Google" below to sign in to the administrator account.',
          401
        );
      }
      const profiles = readLocalJson<Record<string, User>>(STATIC_PROFILES_KEY, {});
      const prevAdmin = profiles[email];
      const nowIso = new Date().toISOString();
      const adminUser: User = {
        id: prevAdmin?.id || stableNumericId(email),
        name: prevAdmin?.name || 'Mr. Kasrawan',
        email,
        role: 'teacher',
        isAdmin: true,
        grade: prevAdmin?.grade || 'Grade 9',
        bio:
          prevAdmin?.bio ||
          'Science Teacher | Web Developer passionate about Grade 9 science education and building interactive educational tools.',
        birthday: prevAdmin?.birthday || '',
        avatar_url: prevAdmin?.avatar_url || '',
        notif_prompt_status: prevAdmin?.notif_prompt_status || '',
        notifications_enabled: prevAdmin?.notifications_enabled !== false,
        isRestricted: false,
        restrictionReason: '',
        lastLoginAt: nowIso,
        created_at: prevAdmin?.created_at || nowIso,
      };
      const token = `local_admin_${stableNumericId(email)}`;
      recordFreshLoginTimestamp();
      saveSessionAndCachedUser(adminUser, token, rememberMe);
      return { user: adminUser, sessionToken: token };
    }

    const profiles = readLocalJson<Record<string, User>>(STATIC_PROFILES_KEY, {});
    const prev = profiles[email];
    const nowIso = new Date().toISOString();
    const studentUser: User = {
      id: prev?.id || stableNumericId(email),
      name: prev?.name || formatDisplayNameFromEmail(email),
      email,
      role: 'student',
      isAdmin: false,
      grade: prev?.grade || 'Grade 9',
      bio: prev?.bio || '',
      birthday: prev?.birthday || '',
      avatar_url: prev?.avatar_url || '',
      notif_prompt_status: prev?.notif_prompt_status || '',
      notifications_enabled: prev?.notifications_enabled !== false,
      isRestricted: false,
      restrictionReason: '',
      lastLoginAt: nowIso,
      created_at: prev?.created_at || nowIso,
    };
    const token = `local_${stableNumericId(email)}`;
    recordFreshLoginTimestamp();
    saveSessionAndCachedUser(studentUser, token, rememberMe);
    updateStaticPresence(studentUser.id, true, 'home');
    const studentStats = getUserStats(studentUser.id);
    const avgs = computeStoredQuizAverages(studentStats);
    return {
      user: studentUser,
      sessionToken: token,
      stats: {
        totalPoints: studentStats.totalPoints,
        quizPoints: studentStats.quizPoints,
        activityPoints: studentStats.activityPoints,
        quizzesCompleted: studentStats.quizzesCompleted,
        correctAnswers: studentStats.correctAnswers,
        questionsAnswered: studentStats.questionsAnswered,
        avgScorePercent: avgs.avgScorePercent,
        bestScorePercent: avgs.bestScorePercent,
      },
    };
  }

  // 5. Logout
  if (pathname === '/api/auth/logout' && method === 'POST') {
    const cached = getCachedUserLocal();
    if (cached) {
      updateStaticPresence(cached.id, false, '');
      void syncCloudPeerPresence(cached, false, '').catch(() => {});
    }
    return { ok: true };
  }

  // 5b. Local/Static Registration
  if (pathname === '/api/auth/register' && method === 'POST') {
    const settings = getLocalAppSettings();
    const email = String(body.email || '').trim().toLowerCase();
    const name = String(body.name || '').trim();
    const password = String(body.password || '');
    const birthday = String(body.birthday || '').trim();
    const grade = String(body.grade || 'Grade 9').trim();
    const isMainAdmin = email === MAIN_ADMIN_EMAIL;
    if (!isMainAdmin && !settings.allowStudentRegistration) {
      throw new StaticFallbackHttpError(
        'New student registration is currently paused by the administrator.',
        403
      );
    }
    if (name.length < 2) {
      throw new StaticFallbackHttpError('Please enter your full name (at least 2 characters).', 400);
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new StaticFallbackHttpError('Please enter a valid email address.', 400);
    }
    if (password.length < 6) {
      throw new StaticFallbackHttpError('Password must be at least 6 characters long.', 400);
    }
    const profiles = readLocalJson<Record<string, User>>(STATIC_PROFILES_KEY, {});
    if (profiles[email] && !isMainAdmin) {
      throw new StaticFallbackHttpError('An account with this email already exists. Please log in.', 409);
    }
    const nowIso = new Date().toISOString();
    const newUser: User = {
      id: profiles[email]?.id || stableNumericId(email),
      name,
      email,
      role: isMainAdmin ? 'teacher' : 'student',
      isAdmin: isMainAdmin,
      grade,
      bio: '',
      birthday,
      avatar_url: '',
      notif_prompt_status: '',
      notifications_enabled: true,
      isRestricted: false,
      restrictionReason: '',
      lastLoginAt: nowIso,
      created_at: profiles[email]?.created_at || nowIso,
    };
    const token = `local_${newUser.id}`;
    recordFreshLoginTimestamp();
    saveSessionAndCachedUser(newUser, token, true);
    updateStaticPresence(newUser.id, true, 'home');
    const newStats = getUserStats(newUser.id);
    const avgs = computeStoredQuizAverages(newStats);
    return {
      user: newUser,
      sessionToken: token,
      stats: {
        totalPoints: newStats.totalPoints,
        quizPoints: newStats.quizPoints,
        activityPoints: newStats.activityPoints,
        quizzesCompleted: newStats.quizzesCompleted,
        correctAnswers: newStats.correctAnswers,
        questionsAnswered: newStats.questionsAnswered,
        avgScorePercent: avgs.avgScorePercent,
        bestScorePercent: avgs.bestScorePercent,
      },
    };
  }

  // 6. Forgot password on static host
  if (pathname.startsWith('/api/auth/forgot-password/')) {
    throw new StaticFallbackHttpError(
      'Email password reset requires the backend server. Students can sign in directly or use Google Sign-In.',
      400
    );
  }

  // 7. Chapters (/api/chapters)
  if (pathname === '/api/chapters') {
    const lang = normalizeLang(search.get('lang'));
    const countsByCh = new Map<number, number>();
    let generalCount = 0;
    for (const q of snapshot.questions) {
      if (q.scope === 'general') {
        generalCount += 1;
      } else if (typeof q.chapter_number === 'number') {
        countsByCh.set(q.chapter_number, (countsByCh.get(q.chapter_number) || 0) + 1);
      }
    }
    const chapters = snapshot.chapters.map((c) =>
      localizeChapter(c, lang, countsByCh.get(c.chapter_number) || 0)
    );
    let chapterQaItemsCount = DEFAULT_CHAPTER_SECTION_QA.length;
    let chapterQaAttachmentCount = STATIC_CHAPTER_QA_ATTACHMENTS.length;
    try {
      localStorage.removeItem('grade9hub_chapter_section_qa_v1');
      const rawStored = localStorage.getItem('grade9hub_chapter_section_qa_v2');
      if (rawStored) {
        const parsed = JSON.parse(rawStored) as unknown;
        if (Array.isArray(parsed)) {
          chapterQaItemsCount = parsed.length;
        }
      }
      const rawAttStored = localStorage.getItem('grade9hub_chapter_qa_attachments_v1');
      if (rawAttStored) {
        const parsedAtt = JSON.parse(rawAttStored) as unknown;
        if (Array.isArray(parsedAtt)) {
          chapterQaAttachmentCount += parsedAtt.length;
        }
      }
    } catch {
      // ignore localStorage read errors
    }
    const chapterSectionQaCount = chapterQaItemsCount + chapterQaAttachmentCount;
    return { chapters, generalCount, chapterSectionQaCount };
  }

  // 8. Questions (/api/questions)
  if (pathname === '/api/questions' && method === 'GET') {
    const lang = normalizeLang(search.get('lang'));
    const mode = search.get('mode') || 'all_chapters';
    const chapterNum = Number(search.get('chapterNumber') || 0);
    const chapterMap = getChapterTitleMap(lang);
    const privileged = isPrivilegedCachedUser();

    const filtered = snapshot.questions.filter((q) => {
      if (mode === 'general') return q.scope === 'general';
      if (mode === 'chapter' && chapterNum >= 1) {
        return q.scope === 'chapter' && q.chapter_number === chapterNum;
      }
      return q.scope === 'chapter';
    });

    const questions: Question[] = filtered.map((q) => {
      const loc = localizeQuestionFields(q, lang, chapterMap);
      const base: Question = {
        id: q.id,
        scope: q.scope,
        chapter_number: q.chapter_number,
        chapter_title: loc.chapterTitle,
        question_text: loc.questionText,
        option_a: loc.optionA,
        option_b: loc.optionB,
        option_c: loc.optionC,
        option_d: loc.optionD,
        created_at: q.created_at,
      };
      if (privileged) {
        base.correct_option = q.correct_option;
        base.explanation = loc.explanation;
        base.raw_question_text = q.question_text;
        base.raw_option_a = q.option_a;
        base.raw_option_b = q.option_b;
        base.raw_option_c = q.option_c;
        base.raw_option_d = q.option_d;
        base.raw_explanation = q.explanation;
      }
      return base;
    });

    return { questions };
  }

  // 9. Check single answer (/api/quizzes/check-answer)
  if (pathname === '/api/quizzes/check-answer' && method === 'POST') {
    const questionId = Number(body.questionId);
    const selectedOption = String(body.selectedOption || '').toUpperCase() as 'A' | 'B' | 'C' | 'D';
    const lang = normalizeLang(String(body.lang || 'en'));
    const q = snapshot.questions.find((item) => item.id === questionId);
    if (!q) {
      throw new StaticFallbackHttpError('Question not found.', 404);
    }
    const chapterMap = getChapterTitleMap(lang);
    const loc = localizeQuestionFields(q, lang, chapterMap);
    const isCorrect = selectedOption === q.correct_option;

    const skipSave = Boolean(body.skipSave);
    const currentUser = getCachedUserLocal();
    let pointsAwarded = 0;
    let totalPoints = 0;

    if (currentUser && currentUser.role === 'student' && !currentUser.isAdmin) {
      const stats = getUserStats(currentUser.id);
      if (!skipSave && !stats.answeredQuestionIds.includes(questionId)) {
        stats.answeredQuestionIds.push(questionId);
        stats.questionsAnswered += 1;
        if (isCorrect) {
          stats.correctAnswers += 1;
          pointsAwarded = COMPETITION_RULES.correctAnswer;
          stats.quizPoints += pointsAwarded;
          stats.totalPoints += pointsAwarded;
          stats.events.unshift({
            id: Date.now(),
            event_key: `q-${questionId}-${Date.now()}`,
            event_type: 'correct_answer',
            points: pointsAwarded,
            chapter_number: q.chapter_number,
            details: 'Correct quiz answer',
            created_at: new Date().toISOString(),
          });
        }
        saveUserStats(currentUser.id, stats);
        await runCloudSyncWithTimeout(() =>
          syncCurrentUserToFirestore(currentUser, buildCloudSyncPayload(stats))
        );
      }
      totalPoints = stats.totalPoints;
    }

    const res: QuizAnswerCheckResult = {
      questionId,
      selectedOption,
      selectedOptionText: getOptionText(loc, selectedOption),
      correctOption: q.correct_option,
      correctOptionText: getOptionText(loc, q.correct_option),
      isCorrect,
      explanation: loc.explanation,
      pointsAwarded,
      totalPoints,
    };
    return res;
  }

  // 10. Submit full quiz (/api/quizzes/submit)
  if (pathname === '/api/quizzes/submit' && method === 'POST') {
    const mode =
      body.mode === 'all_chapters' || body.mode === 'general' ? body.mode : 'chapter';
    const chapterNumber =
      typeof body.chapterNumber === 'number' ? body.chapterNumber : null;
    const answers = (body.answers || {}) as Record<string, string>;
    const lang = normalizeLang(String(body.lang || 'en'));
    const skipSave = Boolean(body.skipSave);
    const chapterMap = getChapterTitleMap(lang);

    const targetQuestions = snapshot.questions.filter((q) => {
      if (mode === 'general') return q.scope === 'general';
      if (mode === 'chapter' && chapterNumber) {
        return q.scope === 'chapter' && q.chapter_number === chapterNumber;
      }
      return q.scope === 'chapter';
    });

    let correctCount = 0;
    const results: QuizQuestionResult[] = targetQuestions.map((q) => {
      const loc = localizeQuestionFields(q, lang, chapterMap);
      const selected = String(answers[String(q.id)] || '').toUpperCase() || null;
      const isCorrect = selected === q.correct_option;
      if (isCorrect) correctCount += 1;
      return {
        questionId: q.id,
        chapterNumber: q.chapter_number,
        chapterTitle: loc.chapterTitle,
        questionText: loc.questionText,
        optionA: loc.optionA,
        optionB: loc.optionB,
        optionC: loc.optionC,
        optionD: loc.optionD,
        selectedOption: selected,
        correctOption: q.correct_option,
        isCorrect,
        explanation: loc.explanation,
      };
    });

    const totalQuestions = targetQuestions.length;
    const scorePercent =
      totalQuestions > 0 ? Math.round((correctCount / totalQuestions) * 1000) / 10 : 0;

    const currentUser = getCachedUserLocal();
    let pointsAwarded = 0;
    let totalPoints = 0;

    if (!skipSave && currentUser) {
      const stats = getUserStats(currentUser.id);
      if (currentUser.role === 'student' && !currentUser.isAdmin) {
        // Reconcile any answered questions submitted at once that were not already counted via check-answer
        let extraCorrectPts = 0;
        for (const r of results) {
          if (r.selectedOption && !stats.answeredQuestionIds.includes(r.questionId)) {
            stats.answeredQuestionIds.push(r.questionId);
            stats.questionsAnswered += 1;
            if (r.isCorrect) {
              stats.correctAnswers += 1;
              extraCorrectPts += COMPETITION_RULES.correctAnswer;
            }
          }
        }
        pointsAwarded = COMPETITION_RULES.quizCompleted;
        if (scorePercent >= 100) {
          pointsAwarded += COMPETITION_RULES.perfectScoreBonus;
        } else if (scorePercent >= 80) {
          pointsAwarded += COMPETITION_RULES.highScore80Bonus;
        }
        stats.quizzesCompleted += 1;
        stats.quizPoints += pointsAwarded + extraCorrectPts;
        stats.totalPoints += pointsAwarded + extraCorrectPts;
        stats.events.unshift({
          id: Date.now(),
          event_key: `quiz-${mode}-${chapterNumber ?? 'all'}-${Date.now()}`,
          event_type: 'quiz_completed',
          points: pointsAwarded,
          chapter_number: chapterNumber,
          details: `Completed ${mode} quiz (${scorePercent}%)`,
          created_at: new Date().toISOString(),
        });
      }
      stats.attempts.unshift({
        id: Date.now(),
        mode,
        chapter_number: chapterNumber,
        total_questions: totalQuestions,
        correct_count: correctCount,
        score_percent: scorePercent,
        created_at: new Date().toISOString(),
      });
      const avgs = computeStoredQuizAverages(stats);
      stats.avgScorePercent = avgs.avgScorePercent;
      stats.bestScorePercent = avgs.bestScorePercent;
      saveUserStats(currentUser.id, stats);
      totalPoints = stats.totalPoints;

      await runCloudSyncWithTimeout(() =>
        recordQuizAttemptToCloud(
          {
            mode,
            chapterNumber,
            totalQuestions,
            correctCount,
            scorePercent,
            pointsAwarded,
          },
          buildCloudSyncPayload(stats),
          currentUser
        )
      );
    }

    const res: QuizSubmissionResponse = {
      totalQuestions,
      correctCount,
      scorePercent,
      results,
      pointsAwarded,
      totalPoints,
    };
    return res;
  }

  // 11. Quiz History (/api/quizzes/history)
  if (pathname === '/api/quizzes/history') {
    const lang = normalizeLang(search.get('lang'));
    const chapterMap = getChapterTitleMap(lang);
    const currentUser = getCachedUserLocal();
    const stats = currentUser ? getUserStats(currentUser.id) : null;
    const attempts: QuizAttempt[] = (stats?.attempts || []).map((a) => ({
      ...a,
      chapter_title: a.chapter_number ? chapterMap.get(a.chapter_number) || null : null,
    }));
    return { attempts };
  }

  // 12. Textbooks & Study Q/A (/api/textbooks-qa)
  if (pathname === '/api/textbooks-qa') {
    const lang = normalizeLang(search.get('lang'));
    const countsByCh = new Map<number, number>();
    for (const q of snapshot.questions) {
      if (q.scope === 'chapter' && typeof q.chapter_number === 'number') {
        countsByCh.set(q.chapter_number, (countsByCh.get(q.chapter_number) || 0) + 1);
      }
    }
    const chapters = snapshot.chapters.map((c) =>
      localizeChapter(c, lang, countsByCh.get(c.chapter_number) || 0)
    );
    const chapterMap = getChapterTitleMap(lang);

    const resources: TextbookResource[] = snapshot.resources.map((r) => ({
      id: r.id,
      chapter_number: r.chapter_number,
      title:
        lang === 'ku'
          ? (r.title_ku || '').trim() || r.title
          : lang === 'ar'
          ? (r.title_ar || '').trim() || r.title
          : r.title,
      summary:
        lang === 'ku'
          ? (r.summary_ku || '').trim() || r.summary
          : lang === 'ar'
          ? (r.summary_ar || '').trim() || r.summary
          : r.summary,
      key_formulas: r.key_formulas,
      resource_type: r.resource_type,
      attachment_name: r.attachment_name,
      attachment_url: r.attachment_url,
      attachment_mime: r.attachment_mime,
      external_url: r.external_url,
      created_at: r.created_at,
      raw_title: r.title,
      raw_summary: r.summary,
    }));

    const studyQa: TextbookStudyQA[] = snapshot.studyQa.map((s) => ({
      id: s.id,
      chapter_number: s.chapter_number,
      question_text:
        lang === 'ku'
          ? (s.question_text_ku || '').trim() || s.question_text
          : lang === 'ar'
          ? (s.question_text_ar || '').trim() || s.question_text
          : s.question_text,
      answer_text:
        lang === 'ku'
          ? (s.answer_text_ku || '').trim() || s.answer_text
          : lang === 'ar'
          ? (s.answer_text_ar || '').trim() || s.answer_text
          : s.answer_text,
      explanation_text:
        lang === 'ku'
          ? (s.explanation_text_ku || '').trim() || s.explanation_text
          : lang === 'ar'
          ? (s.explanation_text_ar || '').trim() || s.explanation_text
          : s.explanation_text,
      source_label: s.source_label,
      created_at: s.created_at,
      raw_question_text: s.question_text,
      raw_answer_text: s.answer_text,
      raw_explanation_text: s.explanation_text,
    }));

    const curriculumQa: CurriculumStudyQA[] = snapshot.questions.map((q) => {
      const loc = localizeQuestionFields(q, lang, chapterMap);
      return {
        id: q.id,
        scope: q.scope,
        chapter_number: q.chapter_number,
        chapter_title: loc.chapterTitle,
        question_text: loc.questionText,
        option_a: loc.optionA,
        option_b: loc.optionB,
        option_c: loc.optionC,
        option_d: loc.optionD,
        correct_option: q.correct_option,
        correct_option_text: getOptionText(loc, q.correct_option),
        explanation: loc.explanation,
        created_at: q.created_at,
      };
    });

    const resp: TextbooksQAResponse = {
      chapters,
      resources,
      studyQa,
      curriculumQa,
      materials: [] as Announcement[],
    };
    return resp;
  }

  // 12b. Chapter & Section Q&A (/api/chapter-section-qa)
  if (
    pathname === '/api/chapter-section-qa' ||
    pathname.startsWith('/api/chapter-section-qa/')
  ) {
    const CHAPTER_QA_STORAGE_KEY = 'grade9hub_chapter_section_qa_v2';
    const CHAPTER_QA_ATT_STORAGE_KEY = 'grade9hub_chapter_qa_attachments_v1';
    try {
      localStorage.removeItem('grade9hub_chapter_section_qa_v1');
    } catch {
      // ignore storage cleanup errors
    }
    const readAttachmentStore = (): ChapterQaAttachment[] => {
      try {
        const raw = localStorage.getItem(CHAPTER_QA_ATT_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as unknown;
          if (Array.isArray(parsed)) return parsed as ChapterQaAttachment[];
        }
      } catch {
        // ignore storage errors
      }
      return [];
    };
    const writeAttachmentStore = (rows: ChapterQaAttachment[]) => {
      try {
        localStorage.setItem(CHAPTER_QA_ATT_STORAGE_KEY, JSON.stringify(rows));
      } catch {
        // ignore storage errors
      }
    };
    const readStore = (): DefaultChapterSectionQAItem[] => {
      try {
        const raw = localStorage.getItem(CHAPTER_QA_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as unknown;
          if (Array.isArray(parsed)) {
            return parsed as DefaultChapterSectionQAItem[];
          }
        }
      } catch {
        // ignore storage errors
      }
      return DEFAULT_CHAPTER_SECTION_QA.map((item) => ({ ...item }));
    };
    const writeStore = (rows: DefaultChapterSectionQAItem[]) => {
      try {
        localStorage.setItem(CHAPTER_QA_STORAGE_KEY, JSON.stringify(rows));
      } catch {
        // ignore storage errors
      }
    };

    const lang = normalizeLang(search.get('lang'));
    const privileged = isPrivilegedCachedUser();

    const formatItem = (item: DefaultChapterSectionQAItem): ChapterSectionQA => ({
      id: item.id,
      chapterId: item.chapterId,
      category: item.category,
      sectionId: item.sectionId || '',
      sectionTitle:
        lang === 'ku'
          ? (item.sectionTitleKu || '').trim() || item.sectionTitle || ''
          : lang === 'ar'
          ? (item.sectionTitleAr || '').trim() || item.sectionTitle || ''
          : item.sectionTitle || '',
      questionText:
        lang === 'ku'
          ? (item.questionTextKu || '').trim() || item.questionText || ''
          : lang === 'ar'
          ? (item.questionTextAr || '').trim() || item.questionText || ''
          : item.questionText || '',
      answerText:
        lang === 'ku'
          ? (item.answerTextKu || '').trim() || item.answerText || ''
          : lang === 'ar'
          ? (item.answerTextAr || '').trim() || item.answerText || ''
          : item.answerText || '',
      explanationText:
        lang === 'ku'
          ? (item.explanationTextKu || '').trim() || item.explanationText || ''
          : lang === 'ar'
          ? (item.explanationTextAr || '').trim() || item.explanationText || ''
          : item.explanationText || '',
      sourceLabel: item.sourceLabel || '',
      sortOrder: item.sortOrder ?? 0,
      createdAt: new Date().toISOString(),
      ...(privileged
        ? {
            raw_section_title: item.sectionTitle || '',
            raw_question_text: item.questionText || '',
            raw_answer_text: item.answerText || '',
            raw_explanation_text: item.explanationText || '',
            section_title_ku: item.sectionTitleKu || '',
            section_title_ar: item.sectionTitleAr || '',
            question_text_ku: item.questionTextKu || '',
            question_text_ar: item.questionTextAr || '',
            answer_text_ku: item.answerTextKu || '',
            answer_text_ar: item.answerTextAr || '',
            explanation_text_ku: item.explanationTextKu || '',
            explanation_text_ar: item.explanationTextAr || '',
          }
        : {}),
    });

    if (pathname === '/api/chapter-section-qa' && method === 'GET') {
      const store = readStore();
      const chFilter = search.get('chapterId') ? Number(search.get('chapterId')) : null;
      const catFilter = search.get('category') as ChapterSectionQACategory | null;
      const filtered = store
        .filter((row) => {
          if (chFilter && row.chapterId !== chFilter) return false;
          if (catFilter && row.category !== catFilter) return false;
          return true;
        })
        .sort((a, b) => a.chapterId - b.chapterId || a.sortOrder - b.sortOrder || a.id - b.id);

      const countsMap = new Map<number, ChapterSectionQACounts>();
      for (let ch = 1; ch <= 11; ch += 1) {
        countsMap.set(ch, {
          chapterId: ch,
          exercises: 0,
          section_review: 0,
          chapter_review: 0,
          total: 0,
        });
      }
      for (const row of store) {
        const bucket = countsMap.get(row.chapterId);
        if (!bucket) continue;
        bucket[row.category] += 1;
        bucket.total += 1;
      }

      const attStore = readAttachmentStore().filter((att) => {
        if (chFilter && att.chapterId !== chFilter) return false;
        if (catFilter && att.category !== catFilter) return false;
        return true;
      });

      const resp: ChapterSectionQAResponse = {
        items: filtered.map(formatItem),
        attachments: attStore,
        countsByChapter: Array.from(countsMap.values()),
        totalCount: store.length,
      };
      return resp;
    }

    if (!privileged) {
      throw new StaticFallbackHttpError('Teacher or admin access required.', 403);
    }

    if (pathname === '/api/chapter-section-qa/attachments' && method === 'POST') {
      const fd = options.body instanceof FormData ? options.body : null;
      const chapterId = Number(fd ? fd.get('chapterId') : body.chapterId);
      const category = String(fd ? fd.get('category') : body.category || '').trim() as ChapterSectionQACategory;
      const sectionId = String(fd ? fd.get('sectionId') : body.sectionId || '').trim();
      const sectionTitle = String(fd ? fd.get('sectionTitle') : body.sectionTitle || '').trim();
      const customTitle = String(fd ? fd.get('title') : body.title || '').trim();
      const description = String(fd ? fd.get('description') : body.description || '').trim();
      const pageRange = String(fd ? fd.get('pageRange') : body.pageRange || '').trim();

      if (!Number.isInteger(chapterId) || chapterId < 1 || chapterId > 11) {
        throw new StaticFallbackHttpError('Chapter ID must be between 1 and 11.', 400);
      }
      if (!['exercises', 'section_review', 'chapter_review'].includes(category)) {
        throw new StaticFallbackHttpError('Invalid category.', 400);
      }

      const uploadedFiles: File[] = fd
        ? fd.getAll('files').filter((v): v is File => v instanceof File)
        : [];
      if (uploadedFiles.length === 0) {
        throw new StaticFallbackHttpError('Please select at least one PDF or image file.', 400);
      }

      const toDataUrl = (file: File): Promise<string> =>
        new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
          reader.onerror = () => reject(new Error('Failed to read file.'));
          reader.readAsDataURL(file);
        });

      const store = readAttachmentStore();
      const added: ChapterQaAttachment[] = [];
      for (let i = 0; i < uploadedFiles.length; i += 1) {
        const f = uploadedFiles[i];
        const lowerName = (f.name || '').toLowerCase();
        const isPdf = f.type === 'application/pdf' || lowerName.endsWith('.pdf');
        const isAllowedImg =
          ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'].includes((f.type || '').toLowerCase()) ||
          /\.(png|jpe?g|webp)$/i.test(lowerName);
        if (!isPdf && !isAllowedImg) {
          throw new StaticFallbackHttpError('Only PDF, PNG, JPG, and WebP files are allowed.', 400);
        }
        const dataUrl = await toDataUrl(f);
        const att: ChapterQaAttachment = {
          id: `local-${Date.now()}-${i}`,
          chapterId,
          category,
          sectionId: category === 'chapter_review' ? '' : sectionId,
          sectionTitle: category === 'chapter_review' ? '' : sectionTitle,
          title:
            uploadedFiles.length === 1 && customTitle
              ? customTitle
              : customTitle
              ? `${customTitle} (${i + 1})`
              : f.name.replace(/\.[^.]+$/, ''),
          description,
          pageRange,
          fileType: isPdf ? 'pdf' : 'image',
          mimeType: isPdf ? 'application/pdf' : f.type || 'image/jpeg',
          url: dataUrl,
          fileName: f.name,
          sizeBytes: f.size,
          sortOrder: i,
          source: 'teacher',
          createdAt: new Date().toISOString(),
        };
        store.push(att);
        added.push(att);
      }
      writeAttachmentStore(store);
      return { attachments: added };
    }

    if (pathname.startsWith('/api/chapter-section-qa/attachments/') && method === 'DELETE') {
      const targetId = pathname.split('/').pop() || '';
      const store = readAttachmentStore();
      const next = store.filter((a) => a.id !== targetId);
      if (next.length === store.length) {
        throw new StaticFallbackHttpError('Attachment not found.', 404);
      }
      writeAttachmentStore(next);
      return { ok: true };
    }

    if (pathname === '/api/chapter-section-qa' && method === 'POST') {
      const chapterId = Number(body.chapterId);
      const category = String(body.category || '') as ChapterSectionQACategory;
      const questionText = String(body.questionText || '').trim();
      const answerText = String(body.answerText || '').trim();
      if (!Number.isInteger(chapterId) || chapterId < 1 || chapterId > 11) {
        throw new StaticFallbackHttpError('Chapter ID must be between 1 and 11.', 400);
      }
      if (!['exercises', 'section_review', 'chapter_review'].includes(category)) {
        throw new StaticFallbackHttpError('Invalid category.', 400);
      }
      if (!questionText || !answerText) {
        throw new StaticFallbackHttpError('Both question and answer are required.', 400);
      }
      const store = readStore();
      const nextId = store.reduce((m, r) => Math.max(m, r.id), 0) + 1;
      const created: DefaultChapterSectionQAItem = {
        id: nextId,
        chapterId,
        category,
        sectionId: category === 'chapter_review' ? '' : String(body.sectionId || '').trim(),
        sectionTitle: category === 'chapter_review' ? '' : String(body.sectionTitle || '').trim(),
        sectionTitleKu: category === 'chapter_review' ? '' : String(body.sectionTitleKu || '').trim(),
        sectionTitleAr: category === 'chapter_review' ? '' : String(body.sectionTitleAr || '').trim(),
        questionText,
        questionTextKu: String(body.questionTextKu || '').trim(),
        questionTextAr: String(body.questionTextAr || '').trim(),
        answerText,
        answerTextKu: String(body.answerTextKu || '').trim(),
        answerTextAr: String(body.answerTextAr || '').trim(),
        explanationText: String(body.explanationText || '').trim(),
        explanationTextKu: String(body.explanationTextKu || '').trim(),
        explanationTextAr: String(body.explanationTextAr || '').trim(),
        sourceLabel: String(body.sourceLabel || '').trim(),
        sortOrder: Number(body.sortOrder || 0),
      };
      store.push(created);
      writeStore(store);
      return { item: formatItem(created) };
    }

    const idPart = Number(pathname.split('/').pop() || '0');
    if (method === 'PUT' && idPart > 0) {
      const store = readStore();
      const idx = store.findIndex((r) => r.id === idPart);
      if (idx < 0) {
        throw new StaticFallbackHttpError('Chapter Q&A item not found.', 404);
      }
      const cur = store[idx];
      const category = String(body.category ?? cur.category) as ChapterSectionQACategory;
      const updated: DefaultChapterSectionQAItem = {
        ...cur,
        chapterId: Number(body.chapterId ?? cur.chapterId),
        category,
        sectionId: category === 'chapter_review' ? '' : String(body.sectionId ?? cur.sectionId).trim(),
        sectionTitle:
          category === 'chapter_review' ? '' : String(body.sectionTitle ?? cur.sectionTitle).trim(),
        sectionTitleKu:
          category === 'chapter_review'
            ? ''
            : String(body.sectionTitleKu ?? cur.sectionTitleKu).trim(),
        sectionTitleAr:
          category === 'chapter_review'
            ? ''
            : String(body.sectionTitleAr ?? cur.sectionTitleAr).trim(),
        questionText: String(body.questionText ?? cur.questionText).trim(),
        questionTextKu: String(body.questionTextKu ?? cur.questionTextKu).trim(),
        questionTextAr: String(body.questionTextAr ?? cur.questionTextAr).trim(),
        answerText: String(body.answerText ?? cur.answerText).trim(),
        answerTextKu: String(body.answerTextKu ?? cur.answerTextKu).trim(),
        answerTextAr: String(body.answerTextAr ?? cur.answerTextAr).trim(),
        explanationText: String(body.explanationText ?? cur.explanationText).trim(),
        explanationTextKu: String(body.explanationTextKu ?? cur.explanationTextKu).trim(),
        explanationTextAr: String(body.explanationTextAr ?? cur.explanationTextAr).trim(),
        sourceLabel: String(body.sourceLabel ?? cur.sourceLabel).trim(),
        sortOrder: Number(body.sortOrder ?? cur.sortOrder ?? 0),
      };
      store[idx] = updated;
      writeStore(store);
      return { item: formatItem(updated) };
    }

    if (method === 'DELETE' && idPart > 0) {
      const store = readStore();
      const next = store.filter((r) => r.id !== idPart);
      if (next.length === store.length) {
        throw new StaticFallbackHttpError('Chapter Q&A item not found.', 404);
      }
      writeStore(next);
      return { ok: true };
    }
  }

  // 13. Competition Leaderboard & Sync
  if (pathname === '/api/competition/leaderboard') {
    return buildLeaderboardResponse();
  }
  if (pathname === '/api/competition/sync' && method === 'POST') {
    const currentUser = getCachedUserLocal();
    const events = Array.isArray(body.events)
      ? (body.events as Array<{
          eventKey?: string;
          eventType?: string;
          points?: number;
          chapterNumber?: number | null;
          questionId?: number;
          selectedOption?: string;
          mode?: 'all_chapters' | 'chapter' | 'general';
          answers?: Record<string, string>;
          details?: string;
        }>)
      : [];
    let awardedPoints = 0;
    if (currentUser && currentUser.role === 'student' && !currentUser.isAdmin) {
      const stats = getUserStats(currentUser.id);
      for (const ev of events) {
        if (!ev?.eventKey) continue;
        if (stats.events.some((existing) => existing.event_key === ev.eventKey)) continue;

        if (ev.eventType === 'correct_answer') {
          const qId = Number(ev.questionId || 0);
          const qObj = snapshot.questions.find((item) => item.id === qId);
          const sel = String(ev.selectedOption || '').trim().toUpperCase();
          const verifiedCorrect = qObj ? qObj.correct_option === sel : true;
          if (qObj && !stats.answeredQuestionIds.includes(qObj.id)) {
            stats.answeredQuestionIds.push(qObj.id);
            stats.questionsAnswered += 1;
            if (verifiedCorrect) stats.correctAnswers += 1;
          }
          if (verifiedCorrect) {
            const pts = COMPETITION_RULES.correctAnswer;
            awardedPoints += pts;
            stats.quizPoints += pts;
            stats.totalPoints += pts;
            stats.events.unshift({
              id: Date.now(),
              event_key: ev.eventKey,
              event_type: 'correct_answer',
              points: pts,
              chapter_number: ev.chapterNumber ?? qObj?.chapter_number ?? null,
              details: ev.details || 'Offline correct answer',
              created_at: new Date().toISOString(),
            });
          }
        } else if (ev.eventType === 'quiz_completed') {
          let pts = Math.max(0, Math.round(Number(ev.points || COMPETITION_RULES.quizCompleted)));
          if (ev.mode && ev.answers && typeof ev.answers === 'object') {
            const qs = snapshot.questions.filter((item) => {
              if (ev.mode === 'general') return item.scope === 'general';
              if (ev.mode === 'chapter' && ev.chapterNumber) {
                return item.scope === 'chapter' && item.chapter_number === Number(ev.chapterNumber);
              }
              return item.scope === 'chapter';
            });
            if (qs.length > 0) {
              let correctCount = 0;
              for (const item of qs) {
                const sel = String(ev.answers[String(item.id)] || '').toUpperCase();
                if (sel === item.correct_option) correctCount += 1;
              }
              const pct = Math.round((correctCount / qs.length) * 1000) / 10;
              pts =
                COMPETITION_RULES.quizCompleted +
                (pct >= 100 ? COMPETITION_RULES.perfectScoreBonus : pct >= 80 ? COMPETITION_RULES.highScore80Bonus : 0);
              stats.quizzesCompleted += 1;
              stats.attempts.unshift({
                id: Date.now(),
                mode: ev.mode,
                chapter_number: ev.chapterNumber ?? null,
                total_questions: qs.length,
                correct_count: correctCount,
                score_percent: pct,
                created_at: new Date().toISOString(),
              });
            }
          } else {
            stats.quizzesCompleted += 1;
          }
          awardedPoints += pts;
          stats.quizPoints += pts;
          stats.totalPoints += pts;
          stats.events.unshift({
            id: Date.now(),
            event_key: ev.eventKey,
            event_type: 'quiz_completed',
            points: pts,
            chapter_number: ev.chapterNumber ?? null,
            details: ev.details || 'Offline completed quiz',
            created_at: new Date().toISOString(),
          });
        } else {
          const pts = Math.max(0, Math.round(Number(ev.points || 0)));
          awardedPoints += pts;
          stats.activityPoints += pts;
          stats.totalPoints += pts;
          stats.events.unshift({
            id: Date.now(),
            event_key: ev.eventKey,
            event_type: 'curriculum_activity',
            points: pts,
            chapter_number: ev.chapterNumber ?? null,
            details: ev.details || 'Curriculum activity',
            created_at: new Date().toISOString(),
          });
        }
      }
      const avgs = computeStoredQuizAverages(stats);
      stats.avgScorePercent = avgs.avgScorePercent;
      stats.bestScorePercent = avgs.bestScorePercent;
      saveUserStats(currentUser.id, stats);
      await runCloudSyncWithTimeout(() =>
        syncCurrentUserToFirestore(currentUser, buildCloudSyncPayload(stats))
      );
    }
    const lb = await buildLeaderboardResponse();
    return {
      syncedKeys: events.map((e) => e.eventKey).filter(Boolean),
      awardedPoints,
      totalPoints: lb.myStats.totalPoints,
      snapshot: lb,
    };
  }

  // 14. Profile Update & Notification Choice
  if (pathname === '/api/profile' && method === 'PUT') {
    const currentUser = getCachedUserLocal();
    if (!currentUser) {
      throw new StaticFallbackHttpError('Not signed in.', 401);
    }
    const updated: User = {
      ...currentUser,
      name: String(body.name || currentUser.name).trim().slice(0, 120) || currentUser.name,
      grade: String(body.grade ?? currentUser.grade).trim().slice(0, 40),
      bio: String(body.bio ?? currentUser.bio).trim().slice(0, 500),
      birthday: String(body.birthday ?? currentUser.birthday ?? '').trim().slice(0, 20),
      lastActiveAt: new Date().toISOString(),
    };
    const token = getSessionTokenLocal() || `local_${updated.id}`;
    saveSessionAndCachedUser(updated, token);
    await runCloudSyncWithTimeout(() => syncCurrentUserToFirestore(updated), 4500);
    return { user: updated };
  }

  if (pathname === '/api/profile/avatar' && method === 'POST') {
    const currentUser = getCachedUserLocal();
    if (!currentUser) {
      throw new StaticFallbackHttpError('Not signed in.', 401);
    }
    const formData = options.body instanceof FormData ? options.body : null;
    const rawFile = formData ? formData.get('avatar') : null;
    if (!(rawFile instanceof File)) {
      throw new StaticFallbackHttpError('Please upload an image file (PNG, JPG, WebP, or GIF).', 400);
    }
    if (rawFile.size > 4 * 1024 * 1024) {
      throw new StaticFallbackHttpError('Profile picture must be smaller than 4 MB.', 400);
    }
    const dataUrl = await compactAvatarFileToDataUrl(rawFile);
    if (!dataUrl) {
      throw new StaticFallbackHttpError('Unable to read uploaded profile picture.', 400);
    }
    const updated: User = {
      ...currentUser,
      avatar_url: dataUrl,
      lastActiveAt: new Date().toISOString(),
    };
    const token = getSessionTokenLocal() || `local_${updated.id}`;
    saveSessionAndCachedUser(updated, token);
    await runCloudSyncWithTimeout(() => syncCurrentUserToFirestore(updated), 4500);
    return { user: updated };
  }

  if (pathname === '/api/profile/avatar' && method === 'DELETE') {
    const currentUser = getCachedUserLocal();
    if (!currentUser) {
      throw new StaticFallbackHttpError('Not signed in.', 401);
    }
    const updated: User = {
      ...currentUser,
      avatar_url: '',
      lastActiveAt: new Date().toISOString(),
    };
    const token = getSessionTokenLocal() || `local_${updated.id}`;
    saveSessionAndCachedUser(updated, token);
    await runCloudSyncWithTimeout(() => syncCurrentUserToFirestore(updated), 4500);
    return { user: updated };
  }

  if (pathname === '/api/profile' && method === 'DELETE') {
    const currentUser = getCachedUserLocal();
    if (!currentUser) {
      throw new StaticFallbackHttpError('Not signed in.', 401);
    }
    if (currentUser.email.trim().toLowerCase() === MAIN_ADMIN_EMAIL) {
      throw new StaticFallbackHttpError('The main administrator account cannot be deleted.', 403);
    }
    if (String(body.confirmationText || '').trim().toUpperCase() !== 'DELETE') {
      throw new StaticFallbackHttpError(
        'Please type DELETE to confirm permanent account deletion.',
        400
      );
    }
    const profiles = readLocalJson<Record<string, User>>(STATIC_PROFILES_KEY, {});
    delete profiles[currentUser.email.trim().toLowerCase()];
    writeLocalJson(STATIC_PROFILES_KEY, profiles);

    const allStats = readLocalJson<Record<string, StoredStaticStats>>(STATIC_STATS_KEY, {});
    delete allStats[String(currentUser.id)];
    writeLocalJson(STATIC_STATS_KEY, allStats);

    try {
      if (typeof window !== 'undefined') {
        window.localStorage.removeItem(SESSION_TOKEN_KEY);
        window.localStorage.removeItem(CACHED_USER_KEY);
        window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
        window.sessionStorage.removeItem(CACHED_USER_KEY);
      }
    } catch {
      // ignore storage errors
    }
    return { ok: true };
  }

  if (pathname === '/api/presence/heartbeat' && method === 'POST') {
    const cached = getCachedUserLocal();
    const section = String(body.section || 'home').trim() || 'home';
    if (cached) {
      updateStaticPresence(cached.id, true, section);
      void syncCloudPeerPresence(cached, true, section).catch(() => {});
    }
    return { ok: true, online: true };
  }

  if (pathname === '/api/presence/offline' && method === 'POST') {
    const cached = getCachedUserLocal();
    if (cached) {
      updateStaticPresence(cached.id, false, '');
      void syncCloudPeerPresence(cached, false, '').catch(() => {});
    }
    return { ok: true, online: false };
  }

  if (pathname === '/api/notifications/permission-choice' && method === 'POST') {
    const currentUser = getCachedUserLocal();
    if (!currentUser) return { user: null };
    const choice = body.choice === 'allowed' ? 'allowed' : 'denied';
    const updated: User = {
      ...currentUser,
      notif_prompt_status: choice,
      notifications_enabled: choice === 'allowed',
    };
    const token = getSessionTokenLocal() || `local_${updated.id}`;
    saveSessionAndCachedUser(updated, token);
    void syncCurrentUserToFirestore(updated).catch(() => {});
    return { user: updated };
  }

  // 14b. App Settings (/api/settings/public, /api/admin/settings)
  if (pathname === '/api/settings/public' && method === 'GET') {
    const localSettings = getLocalAppSettings();
    const [cloud, cloudBanners] = await Promise.all([
      fetchCloudAppSettings().catch(() => null),
      fetchCloudHeroBanners().catch(() => null),
    ]);
    const resolvedSlides =
      cloudBanners && cloudBanners.length > 0 ? cloudBanners : localSettings.heroSlides;
    if (cloud || (resolvedSlides && resolvedSlides.length > 0)) {
      const merged: AppSettings = {
        ...(cloud || localSettings),
        ...(resolvedSlides && resolvedSlides.length > 0 ? { heroSlides: resolvedSlides } : {}),
      };
      writeLocalJson(STATIC_SETTINGS_KEY, merged);
      return { settings: merged };
    }
    return { settings: localSettings };
  }
  if (pathname === '/api/admin/settings' && method === 'GET') {
    if (!isPrivilegedCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const localSettings = getLocalAppSettings();
    const [cloud, cloudBanners] = await Promise.all([
      fetchCloudAppSettings().catch(() => null),
      fetchCloudHeroBanners().catch(() => null),
    ]);
    const resolvedSlides =
      cloudBanners && cloudBanners.length > 0 ? cloudBanners : localSettings.heroSlides;
    if (cloud || (resolvedSlides && resolvedSlides.length > 0)) {
      const merged: AppSettings = {
        ...(cloud || localSettings),
        ...(resolvedSlides && resolvedSlides.length > 0 ? { heroSlides: resolvedSlides } : {}),
      };
      writeLocalJson(STATIC_SETTINGS_KEY, merged);
      return { settings: merged };
    }
    return { settings: localSettings };
  }
  if (pathname === '/api/admin/settings' && method === 'PUT') {
    if (!isPrivilegedCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const patch = body as Partial<AppSettings>;
    const hasHeroPatch = Object.prototype.hasOwnProperty.call(patch, 'heroSlides');
    const localResult = saveLocalAppSettingsWithStatus(patch);
    const updated = localResult.settings;

    const [cloudSettingsOk, cloudBannersOk] = await Promise.all([
      saveCloudAppSettings(updated).catch(() => false),
      hasHeroPatch && updated.heroSlides && updated.heroSlides.length > 0
        ? saveCloudHeroBanners(updated.heroSlides).catch(() => false)
        : Promise.resolve(true),
    ]);

    if (hasHeroPatch && !localResult.ok && !cloudBannersOk) {
      throw new StaticFallbackHttpError(
        'Could not save banner slides (storage quota exceeded or permission denied).',
        500
      );
    }
    if (hasHeroPatch && updated.heroSlides) {
      broadcastHeroBannersUpdated(updated.heroSlides);
    }
    return {
      ok: true,
      cloudSynced: hasHeroPatch ? cloudBannersOk : cloudSettingsOk,
      settings: updated,
    };
  }

  // 14c. Global Video Curation (/api/videos/curation, /api/admin/videos/curation)
  if (pathname === '/api/videos/curation' && method === 'GET') {
    const local = readCachedVideoCuration();
    const cloud = await fetchCloudVideoCuration().catch(() => null);
    const resolved = pickNewerVideoCuration(local, cloud);
    if (cloud || resolved.updatedAtMs > 0) {
      writeCachedVideoCuration(resolved);
    }
    return { curation: resolved };
  }
  if (pathname === '/api/admin/videos/curation' && method === 'PUT') {
    if (!isPrivilegedCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const current = readCachedVideoCuration();
    const incoming = sanitizeVideoCuration(body);
    const next = sanitizeVideoCuration({
      orderedIds: incoming.orderedIds,
      deletedIds: incoming.deletedIds,
      updatedAtMs: Math.max(current.updatedAtMs + 1, incoming.updatedAtMs, Date.now()),
    });
    const cloudSynced = await saveCloudVideoCuration(next).catch(() => false);
    if (!cloudSynced && typeof navigator !== 'undefined' && navigator.onLine) {
      throw new StaticFallbackHttpError(
        'Could not save video changes globally to cloud database.',
        500
      );
    }
    broadcastVideoCurationUpdated(next);
    return {
      ok: true,
      cloudSynced,
      curation: next,
    };
  }

  // 15. Cloud & Local Fallbacks for Announcements / Notifications / Messages
  if (pathname === '/api/announcements' && method === 'GET') {
    const [cloudList, localList] = await Promise.all([
      fetchCloudAnnouncements().catch(() => []),
      Promise.resolve(readLocalJson<Announcement[]>(STATIC_ANNOUNCEMENTS_KEY, [])),
    ]);
    const mergedMap = new Map<number, Announcement>();
    for (const item of localList) {
      mergedMap.set(item.id, item);
    }
    for (const item of cloudList) {
      mergedMap.set(item.id, {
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
    const merged = Array.from(mergedMap.values()).sort(
      (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id
    );
    writeLocalJson(STATIC_ANNOUNCEMENTS_KEY, merged.slice(0, 60));
    return { announcements: merged };
  }

async function triggerVercelPushSend(payload: Record<string, unknown>): Promise<void> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return;
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    let token: string | null = null;
    try {
      token =
        window.localStorage.getItem('grade9hub_session_token') ||
        window.sessionStorage.getItem('grade9hub_session_token');
    } catch {
      token = null;
    }
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    if (auth.currentUser) {
      const fbToken = await auth.currentUser.getIdToken(false).catch(() => '');
      if (fbToken) {
        headers['X-Firebase-Id-Token'] = fbToken;
      }
    }
    if (!headers['Authorization'] && !headers['X-Firebase-Id-Token']) return;

    const createdAtMs =
      typeof payload.createdAtMs === 'number' && Number.isFinite(payload.createdAtMs)
        ? payload.createdAtMs
        : Date.now();
    const res = await fetch('/api/push/send', {
      method: 'POST',
      headers,
      credentials: 'include',
      keepalive: true,
      body: JSON.stringify({
        ...payload,
        createdAtMs,
      }),
    });
    if (res.ok) {
      const info = (await res.json().catch(() => null)) as {
        dispatchLatencyMs?: number;
        sent?: number;
      } | null;
      if (info && typeof info.dispatchLatencyMs === 'number') {
        console.debug(
          `[Grade9Hub Push] dispatch kind=${String(payload.kind || 'unknown')} sent=${Number(info.sent || 0)} latency=${info.dispatchLatencyMs}ms`
        );
      }
    }
  } catch {
    // non-fatal background push dispatch error
  }
}

  if (pathname === '/api/announcements' && method === 'POST') {
    const user = getCachedUserLocal();
    if (!user) throw new StaticFallbackHttpError('Not signed in.', 401);
    if (user.role !== 'teacher' && !user.isAdmin) {
      throw new StaticFallbackHttpError('Administrator or teacher permissions required.', 403);
    }
    const eventCreatedAtMs = Date.now();
    const formData = options.body instanceof FormData ? options.body : null;
    const title = (formData ? String(formData.get('title') || '') : String(body.title || '')).trim();
    const content = (formData ? String(formData.get('content') || '') : String(body.content || '')).trim();
    const rawType = formData ? formData.get('type') : body.type;
    const type: 'announcement' | 'material' = rawType === 'material' ? 'material' : 'announcement';
    const rawFile = formData ? formData.get('file') : null;

    if (!title || !content) {
      throw new StaticFallbackHttpError('Title and message content are required.', 400);
    }

    let encodedAttachment: {
      attachmentName: string;
      attachmentUrl: string;
      attachmentMime: string;
    } | null = null;
    if (rawFile instanceof File && rawFile.size > 0) {
      try {
        encodedAttachment = await encodeFileForFirestoreAttachment(rawFile);
      } catch (err) {
        throw new StaticFallbackHttpError(
          err instanceof Error ? err.message : 'Attachment file is too large.',
          400
        );
      }
    }

    const cloudCreated = await createCloudAnnouncement({
      title,
      content,
      type,
      authorName: user.name || 'Mr. Kasrawan',
      attachment: encodedAttachment,
    }).catch((err) => {
      if (auth.currentUser?.emailVerified) {
        throw new StaticFallbackHttpError(
          err instanceof Error ? err.message : 'Failed to publish announcement.',
          400
        );
      }
      return null;
    });

    const created: Announcement = cloudCreated
      ? {
          id: cloudCreated.id,
          title: cloudCreated.title,
          content: cloudCreated.content,
          type: cloudCreated.type,
          attachment_name: cloudCreated.attachment_name,
          attachment_url: cloudCreated.attachment_url,
          attachment_mime: cloudCreated.attachment_mime,
          created_at: cloudCreated.created_at,
          author_name: cloudCreated.author_name,
        }
      : {
          id: eventCreatedAtMs,
          title,
          content,
          type,
          attachment_name: encodedAttachment?.attachmentName || null,
          attachment_url: encodedAttachment?.attachmentUrl || null,
          attachment_mime: encodedAttachment?.attachmentMime || null,
          created_at: new Date(eventCreatedAtMs).toISOString(),
          author_name: user.name || 'Mr. Kasrawan',
        };

    const existing = readLocalJson<Announcement[]>(STATIC_ANNOUNCEMENTS_KEY, []);
    writeLocalJson(STATIC_ANNOUNCEMENTS_KEY, [created, ...existing.filter((a) => a.id !== created.id)].slice(0, 60));

    appendStaticNotification({
      title: type === 'material' ? `New Study Material: ${title}` : `Announcement: ${title}`,
      body: content,
      full_body: content,
      message: content,
      attachment_name: created.attachment_name,
      author_name: created.author_name,
      category: type === 'material' ? 'material' : 'announcement',
      link_tab: 'home',
    });

    void triggerVercelPushSend({
      kind: 'announcement',
      title,
      preview: content.slice(0, 140),
      fullBody: content,
      announcementType: type,
      announcementId: created.id,
      senderIcon: user.avatar_url || '',
      createdAtMs: eventCreatedAtMs,
    });

    return { announcement: created };
  }

  const staticAnnouncementDeleteMatch = pathname.match(/^\/api\/announcements\/(\d+)$/);
  if (staticAnnouncementDeleteMatch && method === 'DELETE') {
    if (!isPrivilegedCachedUser()) {
      throw new StaticFallbackHttpError('Administrator or teacher permissions required.', 403);
    }
    const targetId = Number(staticAnnouncementDeleteMatch[1]);
    const existing = readLocalJson<Announcement[]>(STATIC_ANNOUNCEMENTS_KEY, []);
    writeLocalJson(
      STATIC_ANNOUNCEMENTS_KEY,
      existing.filter((a) => a.id !== targetId)
    );
    await deleteCloudAnnouncement(targetId).catch(() => {});
    return { ok: true };
  }

  if (pathname === '/api/notifications' && method === 'GET') {
    const localItems = readLocalJson<NotificationItem[]>(STATIC_NOTIFICATIONS_KEY, []);
    const readAnnIds = new Set(readLocalJson<number[]>(STATIC_READ_ANNOUNCEMENTS_KEY, []));
    const localAnnouncements = readLocalJson<Announcement[]>(STATIC_ANNOUNCEMENTS_KEY, []);
    const cloudAnnouncements = await fetchCloudAnnouncements().catch(() => []);

    const byAnnId = new Map<number, Announcement>();
    for (const a of localAnnouncements) byAnnId.set(a.id, a);
    for (const a of cloudAnnouncements) {
      byAnnId.set(a.id, {
        id: a.id,
        title: a.title,
        content: a.content,
        type: a.type,
        attachment_name: a.attachment_name,
        attachment_url: a.attachment_url,
        attachment_mime: a.attachment_mime,
        created_at: a.created_at,
        author_name: a.author_name,
      });
    }

    const viewer = getCachedUserLocal();
    const annByTitle = new Map<string, Announcement>();
    for (const ann of byAnnId.values()) {
      const notifTitle =
        ann.type === 'material' ? `New Study Material: ${ann.title}` : `Announcement: ${ann.title}`;
      annByTitle.set(notifTitle, ann);
    }

    const enrichedLocalItems = localItems.map((item) => {
      const matchedAnn = byAnnId.get(item.id) || annByTitle.get(item.title);
      if (
        matchedAnn &&
        matchedAnn.content &&
        (matchedAnn.content.length > item.body.length || item.full_body !== matchedAnn.content)
      ) {
        return {
          ...item,
          body: matchedAnn.content,
          full_body: matchedAnn.content,
          message: matchedAnn.content,
          attachment_name: item.attachment_name ?? matchedAnn.attachment_name ?? null,
          author_name: item.author_name ?? matchedAnn.author_name ?? null,
        };
      }
      return item;
    });

    const existingIds = new Set(enrichedLocalItems.map((n) => n.id));
    const existingTitles = new Set(enrichedLocalItems.map((n) => n.title));
    const synthesized: NotificationItem[] = [];
    for (const ann of byAnnId.values()) {
      const notifTitle =
        ann.type === 'material' ? `New Study Material: ${ann.title}` : `Announcement: ${ann.title}`;
      const notifBody = ann.content || '';
      if (existingIds.has(ann.id) || existingTitles.has(notifTitle)) {
        continue;
      }
      synthesized.push({
        id: ann.id,
        user_id: viewer?.id || 0,
        title: notifTitle,
        body: notifBody,
        full_body: notifBody,
        message: notifBody,
        category: ann.type === 'material' ? 'material' : 'announcement',
        link_tab: 'home',
        attachment_name: ann.attachment_name ?? null,
        author_name: ann.author_name ?? null,
        is_read: readAnnIds.has(ann.id) ? 1 : 0,
        created_at: ann.created_at,
      });
    }

    const merged = [...synthesized, ...enrichedLocalItems]
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id)
      .slice(0, 60);
    const unreadCount = merged.filter((n) => n.is_read === 0).length;
    return { notifications: merged, unreadCount };
  }
  if (pathname === '/api/notifications/read-all' && method === 'POST') {
    const items = readLocalJson<NotificationItem[]>(STATIC_NOTIFICATIONS_KEY, []).map((n) => ({
      ...n,
      is_read: 1,
    }));
    writeLocalJson(STATIC_NOTIFICATIONS_KEY, items);
    const localAnnouncements = readLocalJson<Announcement[]>(STATIC_ANNOUNCEMENTS_KEY, []);
    const prevRead = new Set(readLocalJson<number[]>(STATIC_READ_ANNOUNCEMENTS_KEY, []));
    for (const n of items) prevRead.add(n.id);
    for (const a of localAnnouncements) prevRead.add(a.id);
    const cloudAnnouncements = await fetchCloudAnnouncements().catch(() => []);
    for (const a of cloudAnnouncements) prevRead.add(a.id);
    writeLocalJson(STATIC_READ_ANNOUNCEMENTS_KEY, Array.from(prevRead).slice(-200));
    return { ok: true };
  }
  const staticNotifReadMatch = pathname.match(/^\/api\/notifications\/(\d+)\/read$/);
  if (staticNotifReadMatch && method === 'POST') {
    const targetId = Number(staticNotifReadMatch[1]);
    const items = readLocalJson<NotificationItem[]>(STATIC_NOTIFICATIONS_KEY, []).map((n) =>
      n.id === targetId ? { ...n, is_read: 1 } : n
    );
    writeLocalJson(STATIC_NOTIFICATIONS_KEY, items);
    const prevRead = new Set(readLocalJson<number[]>(STATIC_READ_ANNOUNCEMENTS_KEY, []));
    prevRead.add(targetId);
    writeLocalJson(STATIC_READ_ANNOUNCEMENTS_KEY, Array.from(prevRead).slice(-200));
    return { ok: true };
  }
  if (pathname.startsWith('/api/notifications/') && method === 'POST') {
    return { ok: true };
  }
  if (pathname === '/api/push/vapid-public-key') {
    const rawKey =
      typeof import.meta !== 'undefined' &&
      import.meta.env &&
      typeof import.meta.env.VITE_VAPID_PUBLIC_KEY === 'string'
        ? import.meta.env.VITE_VAPID_PUBLIC_KEY.trim()
        : '';
    const unwrapped =
      rawKey.length >= 2 &&
      ((rawKey.startsWith('"') && rawKey.endsWith('"')) ||
        (rawKey.startsWith("'") && rawKey.endsWith("'")))
        ? rawKey.slice(1, -1).trim()
        : rawKey;
    const buildTimeKey = unwrapped.replace(/\s+/g, '').replace(/=+$/, '');
    return { publicKey: buildTimeKey || null, configured: Boolean(buildTimeKey) };
  }
  if (pathname === '/api/push/status') {
    return {
      configured: false,
      subscriptionCount: 0,
      currentEndpointRegistered: false,
      persistence: 'none',
    };
  }
  if (pathname === '/api/push/test') {
    return {
      ok: false,
      sent: 0,
      failed: 0,
      removed: 0,
      targetCount: 0,
      errors: [],
      error:
        'Background Web Push sending requires the live backend server. In-app realtime Firestore alerts remain active.',
    };
  }
  if (pathname.startsWith('/api/push/')) {
    return { ok: true };
  }
  if (pathname === '/api/messages/threads' && method === 'GET') {
    const viewer = getCachedUserLocal();
    if (!viewer) {
      throw new StaticFallbackHttpError('Please sign in to view teacher messages.', 401);
    }
    const isPrivileged = viewer.role === 'teacher' || Boolean(viewer.isAdmin);
    const localMsgs = getStaticTeacherMessagesStore();
    const [{ users, peers }, cloudMsgs] = await Promise.all([
      buildMergedAccountsRegistry().catch(() => ({ users: [], peers: [] })),
      fetchCloudTeacherMessages(isPrivileged ? 'teacher' : 'student').catch(() => []),
    ]);

    if (!isPrivileged) {
      const threads: TeacherThread[] = [
        {
          student_id: viewer.id,
          student_name: viewer.name,
          student_email: viewer.email,
          student_grade: viewer.grade || '',
          student_avatar_url: viewer.avatar_url || '',
          student_online: true,
          student_last_active_at: viewer.lastActiveAt || new Date().toISOString(),
          unread_count: 0,
        },
      ];
      return { threads };
    }

    const uidToAccount = new Map(
      users.filter((u) => Boolean(u.cloudUid)).map((u) => [u.cloudUid!, u])
    );
    const idToAccount = new Map(users.map((u) => [u.id, u]));
    const peerById = new Map(peers.map((p) => [p.id, p]));
    const myFbUid = auth.currentUser?.uid || '';

    interface ThreadAccum {
      student_id: number;
      student_name: string;
      student_email: string;
      student_grade: string;
      student_avatar_url?: string;
      student_online?: boolean;
      student_last_active_at?: string;
      last_message_at: string;
      last_message_text: string;
      last_attachment_name: string | null;
      unread_count: number;
    }

    const threadMap = new Map<number, ThreadAccum>();
    const upsertThreadFromMessage = (msg: {
      student_id: number;
      student_name?: string;
      student_email?: string;
      student_grade?: string;
      student_avatar_url?: string;
      message_text: string;
      attachment_name: string | null;
      created_at: string;
    }) => {
      const acc = idToAccount.get(msg.student_id);
      const peer = peerById.get(msg.student_id);
      const prev = threadMap.get(msg.student_id);
      const msgTime = Date.parse(msg.created_at) || 0;
      const prevTime = prev ? Date.parse(prev.last_message_at) || 0 : -1;
      const isNewer = msgTime >= prevTime;

      threadMap.set(msg.student_id, {
        student_id: msg.student_id,
        student_name:
          acc?.name || peer?.name || msg.student_name || prev?.student_name || 'Grade 9 Student',
        student_email: acc?.email || msg.student_email || prev?.student_email || '',
        student_grade: acc?.grade || peer?.grade || msg.student_grade || prev?.student_grade || '',
        student_avatar_url:
          acc?.avatar_url ||
          peer?.avatar_url ||
          msg.student_avatar_url ||
          prev?.student_avatar_url ||
          '',
        student_online: Boolean(acc?.online ?? peer?.online ?? prev?.student_online),
        student_last_active_at:
          acc?.lastActiveAt || peer?.lastActiveAt || prev?.student_last_active_at || '',
        last_message_at: isNewer ? msg.created_at : prev!.last_message_at,
        last_message_text: isNewer ? msg.message_text : prev!.last_message_text,
        last_attachment_name: isNewer ? msg.attachment_name : prev!.last_attachment_name,
        unread_count: 0,
      });
    };

    for (const m of localMsgs) {
      upsertThreadFromMessage({
        student_id: m.student_id,
        student_name: m.student_name || (m.sender_role === 'student' ? m.sender_name : undefined),
        student_email: m.student_email,
        student_avatar_url:
          m.student_avatar_url || (m.sender_role === 'student' ? m.sender_avatar_url : undefined),
        message_text: m.message_text,
        attachment_name: m.attachment_name,
        created_at: m.created_at,
      });
    }

    for (const cm of cloudMsgs) {
      const isTeacherSender =
        cm.senderRole === 'teacher' || (myFbUid && cm.senderUid === myFbUid);
      const studentUid = isTeacherSender ? cm.recipientUid : cm.senderUid;
      if (studentUid === TEACHER_CLOUD_INBOX_UID) continue;
      const matched = studentUid ? uidToAccount.get(studentUid) : undefined;
      if (matched && (matched.role === 'teacher' || matched.isAdmin)) continue;
      const studentId =
        matched?.id || (isTeacherSender ? cm.recipientNumericId : cm.senderNumericId);
      if (!studentId || studentId === viewer.id) continue;

      upsertThreadFromMessage({
        student_id: studentId,
        student_name: matched?.name || (isTeacherSender ? cm.recipientName : cm.senderName),
        student_email: matched?.email || '',
        student_grade: matched?.grade || '',
        student_avatar_url:
          matched?.avatar_url || (!isTeacherSender ? cm.senderAvatarUrl : undefined),
        message_text: cm.messageText,
        attachment_name: cm.attachmentName,
        created_at: cm.createdAtIso,
      });
    }

    const threads: TeacherThread[] = Array.from(threadMap.values()).sort(
      (a, b) => Date.parse(b.last_message_at) - Date.parse(a.last_message_at)
    );
    return { threads };
  }

  const staticTeacherDeleteMatch = pathname.match(/^\/api\/messages\/(\d+)$/);
  if (staticTeacherDeleteMatch && method === 'DELETE') {
    const viewer = getCachedUserLocal();
    if (!viewer) {
      throw new StaticFallbackHttpError('Please sign in first.', 401);
    }
    if (viewer.role !== 'teacher' && !viewer.isAdmin) {
      throw new StaticFallbackHttpError('Teacher access required.', 403);
    }
    const targetId = Number(staticTeacherDeleteMatch[1]);
    const localMsgs = getStaticTeacherMessagesStore();
    const removed = localMsgs.find((m) => m.id === targetId);
    saveStaticTeacherMessagesStore(localMsgs.filter((m) => m.id !== targetId));
    await deleteCloudDirectMessage(removed?.cloud_message_id || targetId).catch(() => {});
    return { ok: true };
  }

  const staticTeacherThreadMatch = pathname.match(/^\/api\/messages\/(\d+)$/);
  if (staticTeacherThreadMatch && method === 'GET') {
    const viewer = getCachedUserLocal();
    if (!viewer) {
      throw new StaticFallbackHttpError('Please sign in to view teacher messages.', 401);
    }
    const isPrivileged = viewer.role === 'teacher' || Boolean(viewer.isAdmin);
    const targetStudentId = Number(staticTeacherThreadMatch[1]);
    if (!isPrivileged && viewer.id !== targetStudentId) {
      throw new StaticFallbackHttpError(
        'You can only view your own conversation with your teacher.',
        403
      );
    }

    const localMsgs = getStaticTeacherMessagesStore();
    const [{ users }, cloudMsgs] = await Promise.all([
      buildMergedAccountsRegistry().catch(() => ({ users: [], peers: [] })),
      fetchCloudTeacherMessages(isPrivileged ? 'teacher' : 'student').catch(() => []),
    ]);

    const uidToAccount = new Map(
      users.filter((u) => Boolean(u.cloudUid)).map((u) => [u.cloudUid!, u])
    );
    const idToAccount = new Map(users.map((u) => [u.id, u]));
    const targetAccount = idToAccount.get(targetStudentId);
    const targetCloudUid = targetAccount?.cloudUid || '';
    const myFbUid = auth.currentUser?.uid || '';

    const mergedById = new Map<number, TeacherMessage>();
    for (const m of localMsgs) {
      const belongs = isPrivileged ? m.student_id === targetStudentId : m.student_id === viewer.id;
      if (belongs) {
        mergedById.set(m.id, {
          id: m.id,
          student_id: m.student_id,
          sender_id: m.sender_id,
          sender_name: m.sender_name,
          sender_role: m.sender_role,
          sender_avatar_url: m.sender_avatar_url,
          message_text: m.message_text,
          attachment_name: m.attachment_name,
          attachment_url: m.attachment_url,
          attachment_mime: m.attachment_mime,
          attachment_size: m.attachment_size,
          is_read_by_recipient: m.is_read_by_recipient,
          created_at: m.created_at,
        });
      }
    }

    for (const cm of cloudMsgs) {
      const isTeacherSender =
        cm.senderRole === 'teacher' || (isPrivileged && myFbUid && cm.senderUid === myFbUid);
      const studentUid = isTeacherSender ? cm.recipientUid : cm.senderUid;
      const matchedStudent =
        studentUid && studentUid !== TEACHER_CLOUD_INBOX_UID
          ? uidToAccount.get(studentUid)
          : undefined;
      const resolvedStudentId = !isPrivileged
        ? viewer.id
        : matchedStudent?.id || (isTeacherSender ? cm.recipientNumericId : cm.senderNumericId);

      const belongs = !isPrivileged
        ? (myFbUid && (cm.senderUid === myFbUid || cm.recipientUid === myFbUid)) ||
          cm.senderNumericId === viewer.id ||
          cm.recipientNumericId === viewer.id
        : resolvedStudentId === targetStudentId ||
          Boolean(
            targetCloudUid &&
              (cm.senderUid === targetCloudUid || cm.recipientUid === targetCloudUid)
          );
      if (!belongs) continue;

      const senderId = isTeacherSender
        ? isPrivileged
          ? viewer.id
          : cm.senderNumericId === viewer.id
          ? 1
          : cm.senderNumericId || 1
        : isPrivileged
        ? resolvedStudentId
        : viewer.id;

      mergedById.set(cm.id, {
        id: cm.id,
        student_id: isPrivileged ? targetStudentId : viewer.id,
        sender_id: senderId,
        sender_name: cm.senderName,
        sender_role: cm.senderRole,
        sender_avatar_url: cm.senderAvatarUrl,
        message_text: cm.messageText,
        attachment_name: cm.attachmentName,
        attachment_url: cm.attachmentUrl,
        attachment_mime: cm.attachmentMime,
        attachment_size: null,
        is_read_by_recipient: 1,
        created_at: cm.createdAtIso,
      });
    }

    const messages = Array.from(mergedById.values()).sort(
      (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id
    );
    return { messages };
  }

  if (pathname === '/api/messages' && method === 'POST') {
    const viewer = getCachedUserLocal();
    if (!viewer) {
      throw new StaticFallbackHttpError('Please sign in to send a message to your teacher.', 401);
    }
    const isPrivileged = viewer.role === 'teacher' || Boolean(viewer.isAdmin);
    const formData = options.body instanceof FormData ? options.body : null;
    const messageText = (
      formData ? String(formData.get('messageText') || '') : String(body.messageText || '')
    )
      .trim()
      .slice(0, 4000);
    const requestedStudentId = formData
      ? Number(formData.get('studentId'))
      : Number(body.studentId);
    const targetStudentId = isPrivileged ? requestedStudentId : viewer.id;

    if (!targetStudentId || !Number.isInteger(targetStudentId)) {
      throw new StaticFallbackHttpError('Valid student conversation ID is required.', 400);
    }

    const rawFile = formData ? formData.get('attachment') || formData.get('file') : null;
    const hasAttachment = rawFile instanceof File && rawFile.size > 0;
    if (!messageText && !hasAttachment) {
      throw new StaticFallbackHttpError('Please write a message or attach an image/file.', 400);
    }

    let encodedAttachment: {
      attachmentName: string;
      attachmentUrl: string;
      attachmentMime: string;
    } | null = null;
    if (hasAttachment && rawFile instanceof File) {
      try {
        encodedAttachment = await encodeFileForFirestoreAttachment(rawFile);
      } catch (err) {
        throw new StaticFallbackHttpError(
          err instanceof Error ? err.message : 'Attachment file is too large.',
          400
        );
      }
    }

    await auth.authStateReady().catch(() => {});
    const fbUser = auth.currentUser;
    const hasCloudAuth = isTrustedCloudAuthUser(fbUser);

    const [{ users, peers }, existingCloudMsgs] = await Promise.all([
      buildMergedAccountsRegistry().catch(() => ({ users: [], peers: [] })),
      hasCloudAuth
        ? fetchCloudTeacherMessages(isPrivileged ? 'teacher' : 'student').catch(() => [])
        : Promise.resolve([]),
    ]);

    const localMsgs = getStaticTeacherMessagesStore();
    const idToAccount = new Map(users.map((u) => [u.id, u]));
    const peerById = new Map(peers.map((p) => [p.id, p]));

    let recipientUid = '';
    let recipientEmail = '';
    let recipientNumericId = isPrivileged ? targetStudentId : 1;
    let recipientName = isPrivileged ? 'Grade 9 Student' : 'Mr. Kasrawan';

    if (!isPrivileged) {
      const teacherAcc = users.find((u) => u.role === 'teacher' || u.isAdmin);
      const teacherPeer = peers.find((p) => p.role === 'teacher' || p.isAdmin);
      const cloudTeacher = hasCloudAuth
        ? await resolveCloudTeacherPeer().catch(() => null)
        : null;
      const candidateUid =
        cloudTeacher?.uid || teacherAcc?.cloudUid || TEACHER_CLOUD_INBOX_UID;
      recipientUid = fbUser && candidateUid === fbUser.uid ? TEACHER_CLOUD_INBOX_UID : candidateUid;
      recipientEmail = teacherAcc?.email || MAIN_ADMIN_EMAIL;
      recipientNumericId =
        cloudTeacher?.numericId || teacherPeer?.id || teacherAcc?.id || 1;
      recipientName =
        cloudTeacher?.name || teacherPeer?.name || teacherAcc?.name || 'Mr. Kasrawan';
    } else {
      const targetAcc = idToAccount.get(targetStudentId);
      const targetPeer = peerById.get(targetStudentId);
      const fromCloudHistory = existingCloudMsgs.find(
        (cm) =>
          (cm.senderRole === 'student' && cm.senderNumericId === targetStudentId) ||
          cm.recipientNumericId === targetStudentId
      );
      const fromLocalHistory = localMsgs.find(
        (m) => m.student_id === targetStudentId && Boolean(m.student_uid)
      );
      recipientUid =
        targetAcc?.cloudUid ||
        (fromCloudHistory
          ? fromCloudHistory.senderRole === 'student'
            ? fromCloudHistory.senderUid
            : fromCloudHistory.recipientUid
          : '') ||
        fromLocalHistory?.student_uid ||
        '';
      recipientEmail = targetAcc?.email || fromLocalHistory?.student_email || '';
      recipientNumericId = targetStudentId;
      recipientName =
        targetAcc?.name ||
        targetPeer?.name ||
        fromLocalHistory?.student_name ||
        (fromCloudHistory
          ? fromCloudHistory.senderRole === 'student'
            ? fromCloudHistory.senderName
            : fromCloudHistory.recipientName
          : '') ||
        'Grade 9 Student';
    }

    let cloudSaved: Awaited<ReturnType<typeof sendCloudDirectMessage>> | null = null;
    if (
      hasCloudAuth &&
      fbUser &&
      recipientUid &&
      recipientUid !== fbUser.uid
    ) {
      try {
        cloudSaved = await sendCloudDirectMessage({
          recipientUid,
          senderNumericId: viewer.id,
          recipientNumericId,
          senderName: viewer.name,
          senderAvatarUrl: viewer.avatar_url || '',
          senderRole: isPrivileged ? 'teacher' : 'student',
          recipientName,
          messageText,
          attachment: encodedAttachment,
        });
      } catch (err) {
        const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        if (!isOffline) {
          throw new StaticFallbackHttpError(formatTeacherCloudError(err), 403);
        }
      }
    }

    const senderRole: 'student' | 'teacher' = isPrivileged ? 'teacher' : 'student';
    const created: StoredStaticTeacherMessage = {
      id: cloudSaved?.id || Date.now(),
      student_id: targetStudentId,
      sender_id: viewer.id,
      sender_name: viewer.name,
      sender_role: senderRole,
      sender_avatar_url: viewer.avatar_url || '',
      message_text: messageText,
      attachment_name: cloudSaved?.attachmentName ?? encodedAttachment?.attachmentName ?? null,
      attachment_url: cloudSaved?.attachmentUrl ?? encodedAttachment?.attachmentUrl ?? null,
      attachment_mime: cloudSaved?.attachmentMime ?? encodedAttachment?.attachmentMime ?? null,
      attachment_size: rawFile instanceof File ? rawFile.size : null,
      is_read_by_recipient: 1,
      created_at: cloudSaved?.createdAtIso || new Date().toISOString(),
      student_uid: isPrivileged ? recipientUid : fbUser?.uid || undefined,
      student_email: isPrivileged ? recipientEmail : viewer.email,
      student_name: isPrivileged ? recipientName : viewer.name,
      student_avatar_url: isPrivileged ? undefined : viewer.avatar_url || '',
      cloud_message_id: cloudSaved?.messageId,
    };

    const nextLocal = [...localMsgs.filter((m) => m.id !== created.id), created];
    saveStaticTeacherMessagesStore(nextLocal);

    const preview = messageText
      ? messageText.slice(0, 120)
      : created.attachment_name
      ? `Sent an attachment: ${created.attachment_name}`
      : 'Sent a message';
    void triggerVercelPushSend({
      kind: 'teacher_message',
      studentId: targetStudentId,
      messageId: created.id,
      preview,
      fullBody: messageText || preview,
      recipientUid,
      recipientEmail,
      recipientUserId: recipientNumericId,
      senderName: viewer.name,
      senderUserId: viewer.id,
      senderIcon: viewer.avatar_url || '',
      createdAtMs: Date.now(),
    });

    return {
      message: {
        id: created.id,
        student_id: created.student_id,
        sender_id: created.sender_id,
        sender_name: created.sender_name,
        sender_role: created.sender_role,
        sender_avatar_url: created.sender_avatar_url,
        message_text: created.message_text,
        attachment_name: created.attachment_name,
        attachment_url: created.attachment_url,
        attachment_mime: created.attachment_mime,
        attachment_size: created.attachment_size,
        is_read_by_recipient: created.is_read_by_recipient,
        created_at: created.created_at,
      } satisfies TeacherMessage,
    };
  }

  // 15a. Community Fallbacks with Live Online/Offline Status
  if (pathname === '/api/community/peers' && method === 'GET') {
    const viewer = getCachedUserLocal();
    const settings = getLocalAppSettings();
    if (viewer && viewer.role !== 'teacher' && !viewer.isAdmin && !settings.communityEnabled) {
      throw new StaticFallbackHttpError(
        'Student Community is currently disabled by the administrator.',
        403
      );
    }
    const { peers } = await buildMergedAccountsRegistry();
    return { peers };
  }

  if ((pathname === '/api/community/feed' || pathname === '/api/community/posts') && method === 'GET') {
    const viewer = getCachedUserLocal();
    const settings = getLocalAppSettings();
    if (viewer && viewer.role !== 'teacher' && !viewer.isAdmin && !settings.communityEnabled) {
      throw new StaticFallbackHttpError(
        'Student Community is currently disabled by the administrator.',
        403
      );
    }
    const q = String(search.get('q') || '').trim().toLowerCase();
    const chParam = search.get('chapter') ? Number(search.get('chapter')) : null;
    const store = getStaticCommunityStore();
    const { peers } = await buildMergedAccountsRegistry();
    const peerMap = new Map(peers.map((p) => [p.id, p]));

    const posts = store.posts
      .map((p) => {
        const authorPeer = peerMap.get(p.author_id);
        return {
          ...p,
          author_name: authorPeer?.name || p.author_name,
          author_avatar_url:
            authorPeer !== undefined ? authorPeer.avatar_url || '' : p.author_avatar_url,
          author_online: Boolean(authorPeer?.online),
          comments: (p.comments || []).map((c) => {
            const commentPeer = peerMap.get(c.author_id);
            return {
              ...c,
              author_name: commentPeer?.name || c.author_name,
              author_avatar_url:
                commentPeer !== undefined ? commentPeer.avatar_url || '' : c.author_avatar_url,
              author_online: Boolean(commentPeer?.online),
            };
          }),
        };
      })
      .filter((p) => {
        if (chParam && p.chapter_number !== chParam) return false;
        if (q && !`${p.content} ${p.author_name}`.toLowerCase().includes(q)) return false;
        return true;
      });
    return { posts };
  }

  if (pathname === '/api/community/posts' && method === 'POST') {
    const user = getCachedUserLocal();
    if (!user) throw new StaticFallbackHttpError('Not signed in.', 401);
    const settings = getLocalAppSettings();
    if (user.role !== 'teacher' && !user.isAdmin && (!settings.communityEnabled || !settings.communityPostingEnabled)) {
      throw new StaticFallbackHttpError('Community posting is currently paused by the administrator.', 403);
    }
    const formData = options.body instanceof FormData ? options.body : null;
    const content = formData
      ? String(formData.get('content') || '').trim()
      : String(body.content || '').trim();
    const rawCh = formData ? formData.get('chapterNumber') : body.chapterNumber;
    const chapterNumber = rawCh !== undefined && rawCh !== null && rawCh !== '' ? Number(rawCh) : null;
    if (!content) {
      throw new StaticFallbackHttpError('Please write an educational post.', 400);
    }
    const store = getStaticCommunityStore();
    const created: CommunityPost = {
      id: Date.now(),
      author_id: user.id,
      author_name: user.name,
      author_avatar_url: user.avatar_url || '',
      author_role: user.role,
      author_is_admin: Boolean(user.isAdmin),
      author_online: true,
      author_grade: user.grade || '',
      author_is_restricted: Boolean(user.isRestricted),
      chapter_number: chapterNumber,
      content,
      attachment_name: null,
      attachment_url: null,
      attachment_mime: null,
      created_at: new Date().toISOString(),
      reactionCounts: { like: 0, helpful: 0, celebrate: 0, insightful: 0 },
      totalReactions: 0,
      myReaction: null,
      comments: [],
    };
    store.posts.unshift(created);
    saveStaticCommunityStore(store);

    void triggerVercelPushSend({
      kind: 'community_post',
      postId: created.id,
      chapterNumber,
      preview: content.slice(0, 140),
      fullBody: content,
      senderName: user.name,
      senderUserId: user.id,
      senderIcon: user.avatar_url || '',
      createdAtMs: Date.now(),
    });

    return { post: created };
  }

  const staticPostDeleteMatch = pathname.match(/^\/api\/community\/posts\/(\d+)$/);
  if (staticPostDeleteMatch && method === 'DELETE') {
    const postId = Number(staticPostDeleteMatch[1]);
    const store = getStaticCommunityStore();
    store.posts = store.posts.filter((p) => p.id !== postId);
    saveStaticCommunityStore(store);
    return { ok: true };
  }

  const staticCommentMatch = pathname.match(/^\/api\/community\/posts\/(\d+)\/comments$/);
  if (staticCommentMatch && method === 'POST') {
    const user = getCachedUserLocal();
    if (!user) throw new StaticFallbackHttpError('Not signed in.', 401);
    const postId = Number(staticCommentMatch[1]);
    const content = String(body.content || '').trim();
    if (!content) throw new StaticFallbackHttpError('Comment text is required.', 400);
    const store = getStaticCommunityStore();
    const post = store.posts.find((p) => p.id === postId);
    if (!post) throw new StaticFallbackHttpError('Post not found.', 404);
    const comment = {
      id: Date.now(),
      post_id: postId,
      author_id: user.id,
      author_name: user.name,
      author_avatar_url: user.avatar_url || '',
      author_role: user.role,
      author_is_admin: Boolean(user.isAdmin),
      author_online: true,
      content,
      created_at: new Date().toISOString(),
    };
    post.comments.push(comment);
    saveStaticCommunityStore(store);

    if (post.author_id !== user.id) {
      const { users } = await buildMergedAccountsRegistry();
      const postAuthor = users.find((u) => u.id === post.author_id);
      if (postAuthor) {
        void triggerVercelPushSend({
          kind: 'community_comment',
          postId,
          commentId: comment.id,
          preview: content.slice(0, 140),
          fullBody: content,
          recipientUid: postAuthor.cloudUid || '',
          recipientEmail: postAuthor.email || '',
          recipientUserId: postAuthor.id,
          senderName: user.name,
          senderUserId: user.id,
          senderIcon: user.avatar_url || '',
          createdAtMs: Date.now(),
        });
      }
    }

    return { comment };
  }

  const staticReactMatch = pathname.match(/^\/api\/community\/posts\/(\d+)\/react$/);
  if (staticReactMatch && method === 'POST') {
    const postId = Number(staticReactMatch[1]);
    const reaction = String(body.reaction || 'like') as CommunityReactionType;
    const store = getStaticCommunityStore();
    const post = store.posts.find((p) => p.id === postId);
    if (!post) throw new StaticFallbackHttpError('Post not found.', 404);
    if (post.myReaction === reaction) {
      post.reactionCounts[reaction] = Math.max(0, (post.reactionCounts[reaction] || 1) - 1);
      post.myReaction = null;
    } else {
      if (post.myReaction) {
        post.reactionCounts[post.myReaction] = Math.max(0, (post.reactionCounts[post.myReaction] || 1) - 1);
      }
      post.reactionCounts[reaction] = (post.reactionCounts[reaction] || 0) + 1;
      post.myReaction = reaction;
    }
    post.totalReactions = Object.values(post.reactionCounts).reduce((a, b) => a + b, 0);
    saveStaticCommunityStore(store);
    return {
      reactionCounts: post.reactionCounts,
      totalReactions: post.totalReactions,
      myReaction: post.myReaction,
    };
  }

  if (pathname === '/api/community/dm/threads' && method === 'GET') {
    const viewer = getCachedUserLocal();
    const store = getStaticCommunityStore();
    const [{ users, peers }, cloudDms] = await Promise.all([
      buildMergedAccountsRegistry(),
      fetchCloudDirectMessages().catch(() => []),
    ]);
    const myFbUid = auth.currentUser?.uid || '';
    const uidToPeerId = new Map<string, number>();
    for (const u of users) {
      if (u.cloudUid) uidToPeerId.set(u.cloudUid, u.id);
    }

    const mappedCloudDms: CommunityDirectMessage[] = cloudDms.map((cm) => {
      const sId = uidToPeerId.get(cm.senderUid) || cm.senderNumericId;
      const rId = uidToPeerId.get(cm.recipientUid) || cm.recipientNumericId;
      return {
        id: cm.id,
        sender_id: myFbUid && cm.senderUid === myFbUid && viewer ? viewer.id : sId,
        recipient_id: myFbUid && cm.recipientUid === myFbUid && viewer ? viewer.id : rId,
        sender_name: cm.senderName,
        sender_avatar_url: cm.senderAvatarUrl,
        sender_role: cm.senderRole,
        recipient_name: cm.recipientName,
        message_text: cm.messageText,
        attachment_name: cm.attachmentName,
        attachment_url: cm.attachmentUrl,
        attachment_mime: cm.attachmentMime,
        is_read: 1,
        created_at: cm.createdAtIso,
      };
    });

    const combinedById = new Map<number, CommunityDirectMessage>();
    for (const m of store.dms) combinedById.set(m.id, m);
    for (const m of mappedCloudDms) combinedById.set(m.id, m);
    const allDms = Array.from(combinedById.values()).sort(
      (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id
    );

    const threads: CommunityDmThread[] = peers
      .filter((p) => !viewer || p.id !== viewer.id)
      .map((p) => {
        const peerCloudUid = users.find((u) => u.id === p.id)?.cloudUid;
        const convo = viewer
          ? allDms.filter((m) => {
              const cloudMatch = Boolean(
                peerCloudUid &&
                  cloudDms.some(
                    (cm) =>
                      cm.id === m.id &&
                      (cm.senderUid === peerCloudUid || cm.recipientUid === peerCloudUid)
                  )
              );
              const numericMatch =
                (m.sender_id === viewer.id && m.recipient_id === p.id) ||
                (m.sender_id === p.id && m.recipient_id === viewer.id);
              return cloudMatch || numericMatch;
            })
          : [];
        const last = convo[convo.length - 1];
        return {
          peer_id: p.id,
          peer_name: p.name,
          peer_avatar_url: p.avatar_url,
          peer_role: p.role,
          peer_is_admin: p.isAdmin,
          peer_grade: p.grade,
          peer_online: p.online,
          peer_is_restricted: p.isRestricted,
          last_message_at: last?.created_at || null,
          last_message_text: last?.message_text || '',
          last_attachment_name: last?.attachment_name || null,
          unread_count: 0,
        };
      })
      .sort((a, b) => {
        if (a.last_message_at && b.last_message_at) {
          return Date.parse(b.last_message_at) - Date.parse(a.last_message_at);
        }
        if (a.last_message_at) return -1;
        if (b.last_message_at) return 1;
        return a.peer_name.localeCompare(b.peer_name);
      });
    return { threads };
  }

  const staticDmDeleteMatch = pathname.match(/^\/api\/community\/dm\/message\/(\d+)$/);
  if (staticDmDeleteMatch && method === 'DELETE') {
    const user = getCachedUserLocal();
    if (!user) throw new StaticFallbackHttpError('Not signed in.', 401);
    const messageId = Number(staticDmDeleteMatch[1]);
    const store = getStaticCommunityStore();
    store.dms = store.dms.filter((m) => m.id !== messageId);
    saveStaticCommunityStore(store);
    await deleteCloudDirectMessage(messageId).catch(() => {});
    return { ok: true };
  }

  const staticDmPeerMatch = pathname.match(/^\/api\/community\/dm\/(\d+)$/);
  if (staticDmPeerMatch) {
    const user = getCachedUserLocal();
    if (!user) throw new StaticFallbackHttpError('Not signed in.', 401);
    const peerId = Number(staticDmPeerMatch[1]);
    const store = getStaticCommunityStore();
    const [{ users, peers }, cloudDms] = await Promise.all([
      buildMergedAccountsRegistry(),
      fetchCloudDirectMessages().catch(() => []),
    ]);
    const peerMap = new Map(peers.map((p) => [p.id, p]));
    const targetAccount = users.find((u) => u.id === peerId);
    const targetPeer = peerMap.get(peerId);
    const myFbUid = auth.currentUser?.uid || '';

    if (method === 'GET') {
      const mergedMap = new Map<number, CommunityDirectMessage>();
      for (const m of store.dms) {
        if (
          (m.sender_id === user.id && m.recipient_id === peerId) ||
          (m.sender_id === peerId && m.recipient_id === user.id)
        ) {
          mergedMap.set(m.id, m);
        }
      }
      for (const cm of cloudDms) {
        const matchesPeerUid = Boolean(
          targetAccount?.cloudUid &&
            (cm.senderUid === targetAccount.cloudUid || cm.recipientUid === targetAccount.cloudUid)
        );
        const matchesPeerNum =
          cm.senderNumericId === peerId || cm.recipientNumericId === peerId;
        if (!matchesPeerUid && !matchesPeerNum) continue;

        const isFromMe = Boolean(
          (myFbUid && cm.senderUid === myFbUid) || cm.senderNumericId === user.id
        );
        mergedMap.set(cm.id, {
          id: cm.id,
          sender_id: isFromMe ? user.id : peerId,
          recipient_id: isFromMe ? peerId : user.id,
          sender_name: cm.senderName,
          sender_avatar_url: cm.senderAvatarUrl,
          sender_role: cm.senderRole,
          recipient_name: cm.recipientName,
          message_text: cm.messageText,
          attachment_name: cm.attachmentName,
          attachment_url: cm.attachmentUrl,
          attachment_mime: cm.attachmentMime,
          is_read: 1,
          created_at: cm.createdAtIso,
        });
      }

      const messages = Array.from(mergedMap.values())
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id)
        .map((m) => ({
          ...m,
          sender_online: Boolean(peerMap.get(m.sender_id)?.online),
        }));
      return { messages };
    }

    if (method === 'POST') {
      const settings = getLocalAppSettings();
      if (
        user.role !== 'teacher' &&
        !user.isAdmin &&
        (user.isRestricted || !settings.communityEnabled || !settings.communityPostingEnabled)
      ) {
        throw new StaticFallbackHttpError(
          'Direct messaging is currently unavailable for this account.',
          403
        );
      }

      const formData = options.body instanceof FormData ? options.body : null;
      const messageText = (
        formData ? String(formData.get('messageText') || '') : String(body.messageText || '')
      ).trim();
      const rawFile = formData ? formData.get('attachment') || formData.get('file') : null;
      const hasAttachment = rawFile instanceof File && rawFile.size > 0;

      if (!messageText && !hasAttachment) {
        throw new StaticFallbackHttpError('Please enter a message or attach a file.', 400);
      }

      let encodedAttachment: {
        attachmentName: string;
        attachmentUrl: string;
        attachmentMime: string;
      } | null = null;
      if (hasAttachment && rawFile instanceof File) {
        try {
          encodedAttachment = await encodeFileForFirestoreAttachment(rawFile);
        } catch (err) {
          throw new StaticFallbackHttpError(
            err instanceof Error ? err.message : 'Attachment file is too large.',
            400
          );
        }
      }

      const recipientName = targetPeer?.name || targetAccount?.name || 'Classmate';
      const cloudSaved =
        myFbUid && targetAccount?.cloudUid && targetAccount.cloudUid !== myFbUid
          ? await sendCloudDirectMessage({
              recipientUid: targetAccount.cloudUid,
              senderNumericId: user.id,
              recipientNumericId: peerId,
              senderName: user.name,
              senderAvatarUrl: user.avatar_url || '',
              senderRole: user.role,
              recipientName,
              messageText,
              attachment: encodedAttachment,
            }).catch((err) => {
              throw new StaticFallbackHttpError(
                err instanceof Error ? err.message : 'Failed to send direct message.',
                400
              );
            })
          : null;

      const msg: CommunityDirectMessage = {
        id: cloudSaved?.id || Date.now(),
        sender_id: user.id,
        recipient_id: peerId,
        sender_name: user.name,
        sender_avatar_url: user.avatar_url || '',
        sender_role: user.role,
        sender_online: true,
        recipient_name: recipientName,
        message_text: messageText,
        attachment_name: cloudSaved?.attachmentName ?? encodedAttachment?.attachmentName ?? null,
        attachment_url: cloudSaved?.attachmentUrl ?? encodedAttachment?.attachmentUrl ?? null,
        attachment_mime: cloudSaved?.attachmentMime ?? encodedAttachment?.attachmentMime ?? null,
        is_read: 1,
        created_at: cloudSaved?.createdAtIso || new Date().toISOString(),
      };
      store.dms.push(msg);
      saveStaticCommunityStore(store);

      const dmCreatedAtMs = Date.now();
      const dmPreview = messageText
        ? messageText.slice(0, 120)
        : encodedAttachment?.attachmentName
        ? `Sent an attachment: ${encodedAttachment.attachmentName}`
        : 'Sent a message';
      void triggerVercelPushSend({
        kind: 'dm',
        messageId: msg.id,
        preview: dmPreview,
        fullBody: messageText || dmPreview,
        recipientUid: targetAccount?.cloudUid || '',
        recipientEmail: targetAccount?.email || '',
        recipientUserId: peerId,
        senderName: user.name,
        senderUserId: user.id,
        senderIcon: user.avatar_url || '',
        createdAtMs: dmCreatedAtMs,
      });

      return { message: msg };
    }
  }

  if (pathname === '/api/community/groups' && method === 'GET') {
    const store = getStaticCommunityStore();
    return { groups: store.groups };
  }

  if (pathname === '/api/community/groups' && method === 'POST') {
    const user = getCachedUserLocal();
    if (!user) throw new StaticFallbackHttpError('Not signed in.', 401);
    const name = String(body.name || '').trim();
    if (name.length < 2) throw new StaticFallbackHttpError('Group name must be at least 2 characters.', 400);
    const store = getStaticCommunityStore();
    const groupId = Date.now();
    const group: CommunityGroup = {
      id: groupId,
      name,
      description: String(body.description || '').trim(),
      is_public: body.isPublic !== false,
      created_by: user.id,
      creator_name: user.name,
      created_at: new Date().toISOString(),
      member_count: 1,
      message_count: 0,
      last_message_text: null,
      last_message_at: null,
      is_member: true,
    };
    store.groups.unshift(group);
    store.groupMembers[String(groupId)] = [
      {
        id: user.id,
        name: user.name,
        avatar_url: user.avatar_url || '',
        role: user.role,
        is_admin: Boolean(user.isAdmin),
        grade: user.grade || 'Grade 9',
        group_role: 'owner',
        online: true,
      },
    ];
    saveStaticCommunityStore(store);
    return { groupId };
  }

  const staticGroupMsgsMatch = pathname.match(/^\/api\/community\/groups\/(\d+)\/messages$/);
  if (staticGroupMsgsMatch) {
    const user = getCachedUserLocal();
    if (!user) throw new StaticFallbackHttpError('Not signed in.', 401);
    const groupId = Number(staticGroupMsgsMatch[1]);
    const store = getStaticCommunityStore();
    const group = store.groups.find((g) => g.id === groupId);
    if (!group) throw new StaticFallbackHttpError('Group not found.', 404);
    const { peers } = await buildMergedAccountsRegistry();
    const peerMap = new Map(peers.map((p) => [p.id, p]));
    if (method === 'GET') {
      const members = (store.groupMembers[String(groupId)] || []).map((m) => ({
        ...m,
        online: Boolean(peerMap.get(m.id)?.online),
      }));
      const messages = (store.groupMessages[String(groupId)] || []).map((m) => ({
        ...m,
        sender_online: Boolean(peerMap.get(m.sender_id)?.online),
      }));
      return { group, members, messages };
    }
    if (method === 'POST') {
      const formData = options.body instanceof FormData ? options.body : null;
      const messageText = formData
        ? String(formData.get('messageText') || '').trim()
        : String(body.messageText || '').trim();
      if (!messageText) throw new StaticFallbackHttpError('Please write a message.', 400);
      const msg: CommunityGroupMessage = {
        id: Date.now(),
        group_id: groupId,
        sender_id: user.id,
        sender_name: user.name,
        sender_avatar_url: user.avatar_url || '',
        sender_role: user.role,
        sender_is_admin: Boolean(user.isAdmin),
        sender_online: true,
        message_text: messageText,
        attachment_name: null,
        attachment_url: null,
        attachment_mime: null,
        created_at: new Date().toISOString(),
      };
      if (!store.groupMessages[String(groupId)]) store.groupMessages[String(groupId)] = [];
      store.groupMessages[String(groupId)].push(msg);
      group.message_count += 1;
      group.last_message_text = messageText;
      group.last_message_at = msg.created_at;
      saveStaticCommunityStore(store);

      const { users } = await buildMergedAccountsRegistry();
      const memberIds = new Set((store.groupMembers[String(groupId)] || []).map((m) => m.id));
      const recipientAccounts = users.filter((u) => u.id !== user.id && (memberIds.size === 0 || memberIds.has(u.id)));
      void triggerVercelPushSend({
        kind: 'group_message',
        groupId,
        groupName: group.name,
        messageId: msg.id,
        preview: messageText.slice(0, 140),
        fullBody: messageText,
        recipientUids: recipientAccounts.map((u) => u.cloudUid).filter(Boolean),
        recipientEmails: recipientAccounts.map((u) => u.email).filter(Boolean),
        recipientUserIds: recipientAccounts.map((u) => u.id),
        senderName: user.name,
        senderUserId: user.id,
        senderIcon: user.avatar_url || '',
        createdAtMs: Date.now(),
      });

      return { message: msg };
    }
  }

  if (pathname === '/api/admin/cloud-sync' && method === 'POST') {
    if (!isPrivilegedCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const incomingUsers = Array.isArray(body.cloudUsers)
      ? (body.cloudUsers as Array<{
          email?: string;
          name?: string;
          role?: string;
          isAdmin?: boolean;
          grade?: string;
          bio?: string;
          birthday?: string;
          avatarUrl?: string;
          isRestricted?: boolean;
          restrictionReason?: string;
          lastLoginAt?: string;
          createdAtIso?: string;
        }>)
      : [];
    const profiles = readLocalJson<Record<string, User>>(STATIC_PROFILES_KEY, {});
    let restoredCount = 0;
    for (const cu of incomingUsers) {
      const em = String(cu.email || '').trim().toLowerCase();
      if (!em) continue;
      if (!profiles[em]) {
        const isMain = em === MAIN_ADMIN_EMAIL;
        profiles[em] = {
          id: stableNumericId(em),
          name: String(cu.name || 'Grade 9 Student').trim() || 'Grade 9 Student',
          email: em,
          role: isMain || cu.role === 'teacher' ? 'teacher' : 'student',
          isAdmin: isMain || Boolean(cu.isAdmin),
          grade: String(cu.grade || 'Grade 9'),
          bio: String(cu.bio || ''),
          birthday: String(cu.birthday || ''),
          avatar_url: String(cu.avatarUrl || ''),
          notif_prompt_status: '',
          notifications_enabled: true,
          isRestricted: !isMain && Boolean(cu.isRestricted),
          restrictionReason: String(cu.restrictionReason || ''),
          lastLoginAt: String(cu.lastLoginAt || ''),
          created_at: String(cu.createdAtIso || new Date().toISOString()),
        };
        restoredCount += 1;
      }
    }
    if (restoredCount > 0) {
      writeLocalJson(STATIC_PROFILES_KEY, profiles);
    }
    const { users } = await buildMergedAccountsRegistry();
    return {
      ok: true,
      restoredCount,
      localAccounts: [],
      allAccountsSnapshot: users.map((u) => ({
        uid: u.cloudUid,
        accountKey: u.accountKey,
        numericId: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        isAdmin: Boolean(u.isAdmin),
        grade: u.grade,
        bio: u.bio || '',
        birthday: u.birthday || '',
        avatarUrl: u.avatar_url || '',
        isRestricted: Boolean(u.isRestricted),
        restrictionReason: u.restrictionReason || '',
        totalPoints: u.totalPoints ?? 0,
        quizPoints: u.quizPoints ?? 0,
        activityPoints: u.activityPoints ?? 0,
        quizzesCompleted: u.quizzesCompleted ?? 0,
        correctAnswers: u.correctAnswers ?? 0,
        questionsAnswered: u.questionsAnswered ?? 0,
        avgScorePercent: u.avgScorePercent ?? 0,
        bestScorePercent: u.bestScorePercent ?? 0,
        fairScore: u.fairScore ?? 0,
        activityScore: u.activityScore ?? 0,
        lastLoginAt: u.lastLoginAt || '',
        lastActiveAt: u.lastActiveAt || '',
        createdAtIso: u.created_at || '',
      })),
    };
  }

  // 15b. Admin Registered Accounts, Profile Inspection/Editing, Role, Restrict, Delete, Dashboard
  if (pathname === '/api/admin/users' && method === 'GET') {
    if (!isPrivilegedCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const q = String(search.get('q') || '').trim().toLowerCase();
    const roleFilter = String(search.get('role') || 'all').toLowerCase();
    const statusFilter = String(search.get('status') || 'all').toLowerCase();
    const { users } = await buildMergedAccountsRegistry();
    const filtered = users.filter((u) => {
      if (roleFilter === 'student' && (u.role !== 'student' || u.isAdmin)) return false;
      if (roleFilter === 'teacher' && u.role !== 'teacher' && !u.isAdmin) return false;
      if (statusFilter === 'online' && !u.online) return false;
      if (statusFilter === 'offline' && u.online) return false;
      if (statusFilter === 'restricted' && !u.isRestricted) return false;
      if (q && !`${u.name} ${u.email} ${u.grade} ${u.bio || ''}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
    return { users: filtered };
  }

  const adminUserDetailMatch = pathname.match(/^\/api\/admin\/users\/(\d+)$/);
  if (adminUserDetailMatch && method === 'GET') {
    if (!isPrivilegedCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const targetId = Number(adminUserDetailMatch[1]);
    const { users } = await buildMergedAccountsRegistry();
    const target = users.find((u) => u.id === targetId);
    if (!target) {
      throw new StaticFallbackHttpError('User account not found.', 404);
    }
    const stats = getUserStats(target.id);
    const chapterMap = getChapterTitleMap('en');
    return {
      user: target,
      attempts: stats.attempts.slice(0, 20).map((a) => ({
        id: a.id,
        mode: a.mode,
        chapter_number: a.chapter_number,
        chapter_title: a.chapter_number ? chapterMap.get(a.chapter_number) || `Chapter ${a.chapter_number}` : null,
        total_questions: a.total_questions,
        correct_count: a.correct_count,
        score_percent: a.score_percent,
        created_at: a.created_at,
      })),
      recentActivity: [],
    };
  }

  if (adminUserDetailMatch && method === 'PUT') {
    if (!isPrivilegedCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const targetId = Number(adminUserDetailMatch[1]);
    const acting = getCachedUserLocal();
    const { users } = await buildMergedAccountsRegistry();
    const target = users.find((u) => u.id === targetId);
    if (!target) {
      throw new StaticFallbackHttpError('User account not found.', 404);
    }
    const isMain = target.email.toLowerCase() === MAIN_ADMIN_EMAIL;
    const nextName =
      body.name !== undefined ? String(body.name || '').trim().slice(0, 120) : target.name;
    if (nextName.length < 2) {
      throw new StaticFallbackHttpError('Name must be at least 2 characters.', 400);
    }
    const requestedRole =
      body.role === 'teacher' ? 'teacher' : body.role === 'student' ? 'student' : target.role;
    if (isMain && requestedRole !== 'teacher') {
      throw new StaticFallbackHttpError(
        'The main administrator account (mohamdm791@gmail.com) cannot be demoted.',
        400
      );
    }
    if (acting && acting.id === targetId && requestedRole !== 'teacher') {
      throw new StaticFallbackHttpError('You cannot demote your own administrator account.', 400);
    }
    const nextAdmin = isMain
      ? true
      : body.isAdmin !== undefined
      ? Boolean(body.isAdmin) && requestedRole === 'teacher'
      : requestedRole === 'teacher';
    const nextGrade =
      body.grade !== undefined ? String(body.grade || '').trim().slice(0, 40) : target.grade;
    const nextBio =
      body.bio !== undefined ? String(body.bio || '').trim().slice(0, 500) : target.bio || '';
    const nextBirthday =
      body.birthday !== undefined ? String(body.birthday || '').trim() : target.birthday || '';
    const nextRestricted = isMain
      ? false
      : body.restricted !== undefined
      ? Boolean(body.restricted)
      : Boolean(target.isRestricted);
    const nextReason = nextRestricted
      ? String(body.reason ?? target.restrictionReason ?? '').trim().slice(0, 300)
      : '';

    const profiles = readLocalJson<Record<string, User>>(STATIC_PROFILES_KEY, {});
    if (target.email) {
      const existingLocal = profiles[target.email];
      profiles[target.email] = {
        id: target.id,
        name: nextName,
        email: target.email,
        role: isMain ? 'teacher' : requestedRole,
        isAdmin: nextAdmin,
        grade: nextGrade,
        bio: nextBio,
        birthday: nextBirthday,
        avatar_url: target.avatar_url || existingLocal?.avatar_url || '',
        notif_prompt_status: existingLocal?.notif_prompt_status || '',
        notifications_enabled: existingLocal?.notifications_enabled !== false,
        isRestricted: nextRestricted,
        restrictionReason: nextReason,
        lastLoginAt: target.lastLoginAt || '',
        created_at: target.created_at,
      };
      writeLocalJson(STATIC_PROFILES_KEY, profiles);
    }

    if (target.email || target.cloudUid) {
      await updateCloudUserAsAdmin({
        email: target.email,
        uid: target.cloudUid,
        name: nextName,
        grade: nextGrade,
        bio: nextBio,
        birthday: nextBirthday,
        role: isMain ? 'teacher' : requestedRole,
        isAdmin: nextAdmin,
        isRestricted: nextRestricted,
        restrictionReason: nextReason,
      }).catch(() => {});
    }

    return {
      ok: true,
      user: {
        ...target,
        name: nextName,
        grade: nextGrade,
        bio: nextBio,
        birthday: nextBirthday,
        role: isMain ? 'teacher' : requestedRole,
        isAdmin: nextAdmin,
        isRestricted: nextRestricted,
        restrictionReason: nextReason,
      },
    };
  }

  const adminRoleMatch = pathname.match(/^\/api\/admin\/users\/(\d+)\/role$/);
  if (adminRoleMatch && method === 'PUT') {
    if (!isPrivilegedCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const targetId = Number(adminRoleMatch[1]);
    const acting = getCachedUserLocal();
    const { users } = await buildMergedAccountsRegistry();
    const target = users.find((u) => u.id === targetId);
    if (!target) throw new StaticFallbackHttpError('User account not found.', 404);
    if (target.email.toLowerCase() === MAIN_ADMIN_EMAIL) {
      throw new StaticFallbackHttpError(
        'The main administrator account (mohamdm791@gmail.com) cannot be demoted.',
        400
      );
    }
    const nextRole = body.role === 'teacher' ? 'teacher' : 'student';
    if (acting && acting.id === targetId && nextRole !== 'teacher') {
      throw new StaticFallbackHttpError('You cannot demote your own administrator account.', 400);
    }
    const nextAdmin = nextRole === 'teacher' && body.isAdmin !== false;
    const profiles = readLocalJson<Record<string, User>>(STATIC_PROFILES_KEY, {});
    if (target.email && profiles[target.email]) {
      profiles[target.email] = { ...profiles[target.email], role: nextRole, isAdmin: nextAdmin };
      writeLocalJson(STATIC_PROFILES_KEY, profiles);
    }
    await updateCloudUserAsAdmin({
      email: target.email,
      uid: target.cloudUid,
      role: nextRole,
      isAdmin: nextAdmin,
    }).catch(() => {});
    return { ok: true, role: nextRole, isAdmin: nextAdmin };
  }

  const adminRestrictMatch = pathname.match(/^\/api\/admin\/users\/(\d+)\/restrict$/);
  if (adminRestrictMatch && method === 'PUT') {
    if (!isPrivilegedCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const targetId = Number(adminRestrictMatch[1]);
    const { users } = await buildMergedAccountsRegistry();
    const target = users.find((u) => u.id === targetId);
    if (!target) throw new StaticFallbackHttpError('User account not found.', 404);
    if (target.email.toLowerCase() === MAIN_ADMIN_EMAIL) {
      throw new StaticFallbackHttpError('The main administrator account cannot be restricted.', 400);
    }
    const restricted = Boolean(body.restricted);
    const reason = restricted ? String(body.reason || '').trim().slice(0, 300) : '';
    const profiles = readLocalJson<Record<string, User>>(STATIC_PROFILES_KEY, {});
    if (target.email && profiles[target.email]) {
      profiles[target.email] = {
        ...profiles[target.email],
        isRestricted: restricted,
        restrictionReason: reason,
      };
      writeLocalJson(STATIC_PROFILES_KEY, profiles);
    }
    await updateCloudUserAsAdmin({
      email: target.email,
      uid: target.cloudUid,
      isRestricted: restricted,
      restrictionReason: reason,
    }).catch(() => {});
    return { ok: true, restricted, reason };
  }

  if (adminUserDetailMatch && method === 'DELETE') {
    if (!isPrivilegedCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const targetId = Number(adminUserDetailMatch[1]);
    const acting = getCachedUserLocal();
    if (acting && acting.id === targetId) {
      throw new StaticFallbackHttpError('You cannot delete your own active account.', 400);
    }
    const { users } = await buildMergedAccountsRegistry();
    const target = users.find((u) => u.id === targetId);
    if (target && target.email.toLowerCase() === MAIN_ADMIN_EMAIL) {
      throw new StaticFallbackHttpError(
        'The main administrator account (mohamdm791@gmail.com) cannot be deleted.',
        403
      );
    }
    if (target?.email) {
      const profiles = readLocalJson<Record<string, User>>(STATIC_PROFILES_KEY, {});
      delete profiles[target.email.toLowerCase()];
      writeLocalJson(STATIC_PROFILES_KEY, profiles);
    }
    const allStats = readLocalJson<Record<string, StoredStaticStats>>(STATIC_STATS_KEY, {});
    delete allStats[String(targetId)];
    writeLocalJson(STATIC_STATS_KEY, allStats);
    const presence = readLocalJson<Record<string, StaticPresenceEntry>>(STATIC_PRESENCE_KEY, {});
    delete presence[String(targetId)];
    writeLocalJson(STATIC_PRESENCE_KEY, presence);
    if (target?.email) {
      await deleteCloudUserAsAdmin(target.email, target.cloudUid).catch(() => {});
    }
    return { ok: true, deletedUserId: targetId };
  }

  if (pathname === '/api/admin/cleanup/audit' && method === 'POST') {
    if (!isAdminCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const rawDays = Number(body?.inactiveDays);
    const inactiveDays = Number.isFinite(rawDays)
      ? Math.min(365, Math.max(7, Math.floor(rawDays)))
      : 60;
    const allowedUids = Array.isArray(body?.allowedGoogleUids)
      ? body.allowedGoogleUids.map((u: unknown) => String(u || '').trim()).filter(Boolean)
      : [];
    const allowedEmails = Array.isArray(body?.allowedGoogleEmails)
      ? body.allowedGoogleEmails.map((e: unknown) => String(e || '').trim().toLowerCase()).filter(Boolean)
      : [];
    // In cloud/static mode, Firestore audit & orphan discovery run directly in AccountCleanupPanel.
    return {
      generatedAt: new Date().toISOString(),
      inactiveDaysThreshold: inactiveDays,
      summary: {
        totalScanned: 0,
        protectedCount: 0,
        duplicateOrOrphanedCount: 0,
        inactiveCount: 0,
        sqliteTotal: 0,
        firestoreTotal: 0,
        orphanDocsByCollection: {
          leaderboard_entries: 0,
          peer_presence: 0,
          fcm_tokens: 0,
          school_accounts: 0,
        },
        totalOrphanDocs: 0,
      },
      items: [],
      orphanRefs: [],
      backupAvailable: false,
      firebaseAuthNote: CLOUD_FIREBASE_AUTH_DELETION_NOTE,
      googleReconcileActive: allowedUids.length > 0 || allowedEmails.length > 0,
      allowedGoogleUidsCount: allowedUids.length,
      allowedGoogleEmailsCount: allowedEmails.length,
    };
  }

  if (pathname === '/api/admin/cleanup/purge' && method === 'POST') {
    if (!isAdminCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const confirmationText = String(body?.confirmationText || '').trim().toUpperCase();
    if (confirmationText !== 'PURGE') {
      throw new StaticFallbackHttpError(
        'Explicit confirmation required. Please type PURGE to proceed.',
        400
      );
    }
    // Disk backups in data/backups/ and SQLite rows only exist when the live Express server is active.
    return {
      ok: true,
      backupDbFile: null,
      backupJsonFile: null,
      deletedSqliteIds: [],
      deletedCloudUids: [],
      deletedEmails: [],
      deletedOrphanDocs: 0,
      skipped: [],
      errors: [],
      firebaseAuthNote: CLOUD_FIREBASE_AUTH_DELETION_NOTE,
    };
  }

  if (pathname === '/api/admin/dashboard' && method === 'GET') {
    if (!isPrivilegedCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const { users, diagnostics } = await buildMergedAccountsRegistry();
    const studentUsers = users.filter((u) => u.role === 'student' && !u.isAdmin);
    const students: AdminStudentPerformance[] = studentUsers.map((u) => {
      const metrics = computeStudentFairMetrics({
        correctAnswers: Number(u.correctAnswers || 0),
        questionsAnswered: Number(u.questionsAnswered || 0),
        quizzesCompleted: Number(u.quizzesCompleted || 0),
        avgScorePercent: Number(u.avgScorePercent || 0),
        bestScorePercent: Number(u.bestScorePercent || 0),
        activityPoints: Number(u.activityPoints || 0),
        aiTutorTurns: Number(u.aiTutorTurns || 0),
      });
      const actScore = Math.max(Number(u.activityScore || 0), metrics.activityScore);
      const totPts = Number(u.totalPoints || 0);
      return {
        id: u.id,
        name: u.name,
        email: u.email,
        grade: u.grade,
        avatar_url: u.avatar_url || '',
        online: Boolean(u.online),
        currentSection: u.currentSection || '',
        lastActiveAt: u.lastActiveAt || '',
        lastLoginAt: u.lastLoginAt || '',
        isRestricted: Boolean(u.isRestricted),
        restrictionReason: u.restrictionReason || '',
        quizzesCompleted: metrics.quizzesCompleted,
        questionsAnswered: metrics.questionsAnswered,
        correctAnswers: metrics.correctAnswers,
        accuracyPercent: metrics.accuracyPercent,
        avgScorePercent: metrics.avgScorePercent,
        bestScorePercent: metrics.bestScorePercent,
        teacherMessagesCount: 0,
        aiTutorTurns: Number(u.aiTutorTurns || 0),
        performanceScore: metrics.fairScore,
        fairScore: metrics.fairScore,
        totalPoints: totPts,
        quizPoints: Number(u.quizPoints || 0),
        activityPoints: Number(u.activityPoints || 0),
        activityScore: actScore,
        total_points_v2: totPts,
        quiz_points_v2: Number(u.quizPoints || 0),
        activity_points_v2: Number(u.activityPoints || 0),
        quiz_attempt_count_v2: metrics.quizzesCompleted,
        questions_answered_v2: metrics.questionsAnswered,
        correct_answers_v2: metrics.correctAnswers,
        avg_score_percent_v2: metrics.avgScorePercent,
        best_score_percent_v2: metrics.bestScorePercent,
        fair_score_v2: metrics.fairScore,
        activity_score_v2: actScore,
        state_version_v2: Math.max(Number(u.state_version_v2 || 0), totPts + metrics.quizzesCompleted + metrics.questionsAnswered, 1),
        updated_at_ms: u.updated_at_ms || parseStaticTimestampMs(u.lastActiveAt) || Date.now(),
      };
    });
    const activeStudents = students.filter((s) => s.online);
    const topSorted = [...students]
      .filter((s) => s.questionsAnswered > 0 || s.quizzesCompleted > 0 || (s.totalPoints ?? 0) > 0)
      .sort((a, b) =>
        compareStudentsByFairRank(
          {
            name: a.name,
            online: a.online,
            fairScore: a.fairScore ?? a.performanceScore,
            accuracyPercent: a.accuracyPercent,
            avgScorePercent: a.avgScorePercent,
            totalPoints: a.totalPoints,
            quizzesCompleted: a.quizzesCompleted,
            correctAnswers: a.correctAnswers,
            questionsAnswered: a.questionsAnswered,
            activityScore: a.activityScore,
          },
          {
            name: b.name,
            online: b.online,
            fairScore: b.fairScore ?? b.performanceScore,
            accuracyPercent: b.accuracyPercent,
            avgScorePercent: b.avgScorePercent,
            totalPoints: b.totalPoints,
            quizzesCompleted: b.quizzesCompleted,
            correctAnswers: b.correctAnswers,
            questionsAnswered: b.questionsAnswered,
            activityScore: b.activityScore,
          }
        )
      );
    const activeSorted = [...students]
      .filter((s) => s.activityScore > 0 || s.online)
      .sort((a, b) =>
        compareStudentsByActivity(
          {
            name: a.name,
            online: a.online,
            fairScore: a.fairScore ?? a.performanceScore,
            accuracyPercent: a.accuracyPercent,
            quizzesCompleted: a.quizzesCompleted,
            correctAnswers: a.correctAnswers,
            questionsAnswered: a.questionsAnswered,
            activityScore: a.activityScore,
          },
          {
            name: b.name,
            online: b.online,
            fairScore: b.fairScore ?? b.performanceScore,
            accuracyPercent: b.accuracyPercent,
            quizzesCompleted: b.quizzesCompleted,
            correctAnswers: b.correctAnswers,
            questionsAnswered: b.questionsAnswered,
            activityScore: b.activityScore,
          }
        )
      );
    const sortedAllStudents = [...students].sort(
      (a, b) =>
        Number(b.online) - Number(a.online) ||
        compareStudentsByFairRank(
          {
            name: a.name,
            online: a.online,
            fairScore: a.fairScore ?? a.performanceScore,
            accuracyPercent: a.accuracyPercent,
            avgScorePercent: a.avgScorePercent,
            totalPoints: a.totalPoints,
            quizzesCompleted: a.quizzesCompleted,
            correctAnswers: a.correctAnswers,
            questionsAnswered: a.questionsAnswered,
            activityScore: a.activityScore,
          },
          {
            name: b.name,
            online: b.online,
            fairScore: b.fairScore ?? b.performanceScore,
            accuracyPercent: b.accuracyPercent,
            avgScorePercent: b.avgScorePercent,
            totalPoints: b.totalPoints,
            quizzesCompleted: b.quizzesCompleted,
            correctAnswers: b.correctAnswers,
            questionsAnswered: b.questionsAnswered,
            activityScore: b.activityScore,
          }
        )
    );
    return {
      totalStudents: students.length,
      activeCount: activeStudents.length,
      activeStudents,
      topStudent: topSorted[0] || null,
      mostActiveStudent: activeSorted[0] || null,
      students: sortedAllStudents,
      generatedAt: new Date().toISOString(),
      diagnostics,
    };
  }

  const adminStudentStatsMatch = pathname.match(/^\/api\/admin\/students\/(\d+)\/stats$/);
  if (adminStudentStatsMatch && method === 'GET') {
    if (!isPrivilegedCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const targetId = Number(adminStudentStatsMatch[1]);
    const { users } = await buildMergedAccountsRegistry();
    const u = users.find((row) => row.id === targetId);
    if (!u) throw new StaticFallbackHttpError('Student not found.', 404);
    const stats = getUserStats(u.id);
    const avgs = computeStoredQuizAverages(stats);
    const chapterMap = getChapterTitleMap(normalizeLang(search.get('lang')));
    const metrics = computeStudentFairMetrics({
      correctAnswers: Math.max(Number(u.correctAnswers || 0), stats.correctAnswers),
      questionsAnswered: Math.max(Number(u.questionsAnswered || 0), stats.questionsAnswered),
      quizzesCompleted: Math.max(Number(u.quizzesCompleted || 0), stats.quizzesCompleted),
      avgScorePercent: stats.attempts.length > 0 ? avgs.avgScorePercent : Number(u.avgScorePercent || 0),
      bestScorePercent: Math.max(Number(u.bestScorePercent || 0), avgs.bestScorePercent),
      activityPoints: Math.max(Number(u.activityPoints || 0), stats.activityPoints),
      aiTutorTurns: Number(u.aiTutorTurns || 0),
    });
    return {
      student: {
        id: u.id,
        name: u.name,
        email: u.email,
        grade: u.grade,
        avatar_url: u.avatar_url || '',
        online: Boolean(u.online),
        currentSection: u.currentSection || '',
        lastActiveAt: u.lastActiveAt || '',
        lastLoginAt: u.lastLoginAt || '',
        isRestricted: Boolean(u.isRestricted),
        restrictionReason: u.restrictionReason || '',
        quizzesCompleted: metrics.quizzesCompleted,
        questionsAnswered: metrics.questionsAnswered,
        correctAnswers: metrics.correctAnswers,
        accuracyPercent: metrics.accuracyPercent,
        avgScorePercent: metrics.avgScorePercent,
        bestScorePercent: metrics.bestScorePercent,
        teacherMessagesCount: 0,
        aiTutorTurns: Number(u.aiTutorTurns || 0),
        performanceScore: metrics.fairScore,
        fairScore: metrics.fairScore,
        totalPoints: Math.max(Number(u.totalPoints || 0), stats.totalPoints),
        activityScore: Math.max(Number(u.activityScore || 0), metrics.activityScore),
      },
      attempts: stats.attempts.slice(0, 25).map((a) => ({
        id: a.id,
        mode: a.mode,
        chapter_number: a.chapter_number,
        chapter_title: a.chapter_number ? chapterMap.get(a.chapter_number) || `Chapter ${a.chapter_number}` : null,
        total_questions: a.total_questions,
        correct_count: a.correct_count,
        score_percent: a.score_percent,
        created_at: a.created_at,
      })),
    };
  }

  if (pathname === '/api/admin/search' && method === 'GET') {
    if (!isPrivilegedCachedUser()) {
      throw new StaticFallbackHttpError('Administrator privileges required.', 403);
    }
    const q = String(search.get('q') || '').trim().toLowerCase();
    const lang = normalizeLang(search.get('lang'));
    const chapterMap = getChapterTitleMap(lang);
    const { users } = await buildMergedAccountsRegistry();
    const students = users
      .filter((u) => u.role === 'student' && !u.isAdmin)
      .filter((u) => !q || `${u.name} ${u.email} ${u.grade}`.toLowerCase().includes(q))
      .slice(0, 20)
      .map((u) => {
        const metrics = computeStudentFairMetrics({
          correctAnswers: Number(u.correctAnswers || 0),
          questionsAnswered: Number(u.questionsAnswered || 0),
          quizzesCompleted: Number(u.quizzesCompleted || 0),
          avgScorePercent: Number(u.avgScorePercent || 0),
          bestScorePercent: Number(u.bestScorePercent || 0),
          activityPoints: Number(u.activityPoints || 0),
        });
        return {
          id: u.id,
          name: u.name,
          email: u.email,
          grade: u.grade,
          avatar_url: u.avatar_url || '',
          online: Boolean(u.online),
          currentSection: u.currentSection || '',
          lastActiveAt: u.lastActiveAt || '',
          quizzesCompleted: metrics.quizzesCompleted,
          questionsAnswered: metrics.questionsAnswered,
          correctAnswers: metrics.correctAnswers,
          accuracyPercent: metrics.accuracyPercent,
          avgScorePercent: metrics.avgScorePercent,
          bestScorePercent: metrics.bestScorePercent,
          teacherMessagesCount: 0,
          aiTutorTurns: 0,
          performanceScore: metrics.fairScore,
          fairScore: metrics.fairScore,
          totalPoints: Number(u.totalPoints || 0),
          activityScore: Math.max(Number(u.activityScore || 0), metrics.activityScore),
        };
      });
    const chapters = snapshot.chapters
      .map((c) => localizeChapter(c, lang, 0))
      .filter((c) => !q || `${c.title} ${c.description}`.toLowerCase().includes(q));
    const questions = snapshot.questions
      .filter((item) => !q || `${item.question_text} ${item.question_text_ku || ''} ${item.question_text_ar || ''}`.toLowerCase().includes(q))
      .slice(0, 20)
      .map((item) => ({
        id: item.id,
        scope: item.scope,
        chapter_number: item.chapter_number,
        chapter_title: item.chapter_number ? chapterMap.get(item.chapter_number) || `Chapter ${item.chapter_number}` : null,
        question_text: localizeQuestionFields(item, lang, chapterMap).questionText,
        correct_option: item.correct_option,
      }));
    return { students, questions, chapters, messages: [] };
  }

  if (pathname === '/api/admin/community/overview' && method === 'GET') {
    const store = getStaticCommunityStore();
    const { users } = await buildMergedAccountsRegistry();
    return {
      overview: {
        postsCount: store.posts.length,
        commentsCount: store.posts.reduce((sum, p) => sum + (p.comments?.length || 0), 0),
        reactionsCount: store.posts.reduce((sum, p) => sum + (p.totalReactions || 0), 0),
        dmCount: store.dms.length,
        groupCount: store.groups.length,
        groupMsgCount: Object.values(store.groupMessages).reduce((sum, arr) => sum + arr.length, 0),
        openReportsCount: 0,
        restrictedCount: users.filter((u) => u.isRestricted).length,
      },
    };
  }
  if (pathname === '/api/admin/community/reports' && method === 'GET') {
    return { reports: [] };
  }
  if (pathname === '/api/admin/community/dms' && method === 'GET') {
    return { conversations: [] };
  }
  if (pathname === '/api/admin/activity' && method === 'GET') {
    return { logs: [] };
  }

  // 15b. Offline/Static Curriculum Study Assistant Fallback for /api/ai/chat
  if (pathname === '/api/ai/chat' && method === 'POST') {
    const docLang = typeof document !== 'undefined' ? document.documentElement.lang : 'en';
    const uiLang = normalizeLang(typeof body.lang === 'string' ? body.lang : docLang);
    const messageText = String(body.message || '').trim();
    const historyTurns = Array.isArray(body.history)
      ? (body.history as Array<{ role?: string; text?: string }>)
      : [];

    if (!messageText) {
      throw new StaticFallbackHttpError('Please enter a message for the AI tutor.', 400);
    }

    const reqRespLang = typeof body.responseLanguage === 'string' ? body.responseLanguage : 'auto';
    const detectedPrompt = detectPromptLanguage(
      messageText,
      historyTurns.map((h) => ({ role: String(h?.role || 'user'), text: String(h?.text || '') }))
    );
    const lang: 'en' | 'ku' | 'ar' =
      reqRespLang === 'ku' || reqRespLang === 'ar' || reqRespLang === 'en'
        ? reqRespLang
        : detectedPrompt.language === 'ku' ||
          detectedPrompt.language === 'ar' ||
          detectedPrompt.language === 'en'
        ? detectedPrompt.language
        : uiLang;

    const recentContextText = historyTurns
      .slice(-4)
      .filter((turn) => turn?.role === 'user')
      .map((turn) => String(turn?.text || ''))
      .join(' ');
    const querySource = `${messageText} ${recentContextText}`.toLowerCase();
    const tokens = Array.from(
      new Set(
        querySource
          .replace(/[^\p{L}\p{N}\s²³/+.-]/gu, ' ')
          .split(/\s+/)
          .filter((w) => w.length >= 2)
      )
    );

    const chapterMatch = messageText.match(/(?:chapter|ch|بەشی|فصل|الفصل)\s*(\d{1,2})/i);
    const requestedChapter = chapterMatch ? Number(chapterMatch[1]) : null;
    const chapterMap = getChapterTitleMap(lang);

    const scoreText = (haystack: string, chNum: number | null) => {
      const lower = haystack.toLowerCase();
      let score = requestedChapter && chNum === requestedChapter ? 12 : 0;
      for (const tok of tokens) {
        if (lower.includes(tok)) {
          score += tok.length >= 5 ? 3 : 2;
        }
      }
      return score;
    };

    const qaMatches = snapshot.studyQa
      .map((item) => {
        const q =
          lang === 'ku'
            ? item.question_text_ku || item.question_text
            : lang === 'ar'
            ? item.question_text_ar || item.question_text
            : item.question_text;
        const a =
          lang === 'ku'
            ? item.answer_text_ku || item.answer_text
            : lang === 'ar'
            ? item.answer_text_ar || item.answer_text
            : item.answer_text;
        const exp =
          lang === 'ku'
            ? item.explanation_text_ku || item.explanation_text
            : lang === 'ar'
            ? item.explanation_text_ar || item.explanation_text
            : item.explanation_text;
        const combined = `${q} ${a} ${exp} ${item.question_text} ${item.answer_text}`;
        return {
          score: scoreText(combined, item.chapter_number),
          chapter: item.chapter_number,
          q,
          a,
          exp,
        };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);

    const resourceMatches = snapshot.resources
      .map((res) => {
        const title =
          lang === 'ku'
            ? res.title_ku || res.title
            : lang === 'ar'
            ? res.title_ar || res.title
            : res.title;
        const summary =
          lang === 'ku'
            ? res.summary_ku || res.summary
            : lang === 'ar'
            ? res.summary_ar || res.summary
            : res.summary;
        const combined = `${title} ${summary} ${res.key_formulas} ${res.title} ${res.summary}`;
        return {
          score: scoreText(combined, res.chapter_number),
          chapter: res.chapter_number,
          title,
          summary,
          formulas: res.key_formulas,
        };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);

    const questionMatches = snapshot.questions
      .map((q) => {
        const loc = localizeQuestionFields(q, lang, chapterMap);
        const answerText = getOptionText(loc, q.correct_option);
        const combined = `${loc.questionText} ${loc.explanation} ${answerText} ${q.question_text}`;
        return {
          score: scoreText(combined, q.chapter_number),
          chapter: q.chapter_number,
          question: loc.questionText,
          answer: answerText,
          explanation: loc.explanation,
        };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);

    const parts: string[] = [];

    if (resourceMatches.length > 0) {
      for (const res of resourceMatches) {
        const chTitle = res.chapter ? chapterMap.get(res.chapter) || `Chapter ${res.chapter}` : '';
        parts.push(
          `${chTitle ? `**${chTitle}** — ` : ''}${res.title}\n${res.summary}${
            res.formulas ? `\n\nKey formulas / SI units:\n${res.formulas}` : ''
          }`
        );
      }
    }

    if (qaMatches.length > 0) {
      for (const qa of qaMatches) {
        parts.push(
          `Q: ${qa.q}\nAnswer: ${qa.a}${qa.exp ? `\nExplanation: ${qa.exp}` : ''}`
        );
      }
    } else if (questionMatches.length > 0 && resourceMatches.length === 0) {
      for (const qm of questionMatches) {
        parts.push(
          `${qm.question}\nAnswer: ${qm.answer}${qm.explanation ? `\nExplanation: ${qm.explanation}` : ''}`
        );
      }
    }

    if (parts.length === 0) {
      const chapterList = snapshot.chapters
        .slice(0, 6)
        .map((ch) => `• Ch ${ch.chapter_number}: ${localizeChapter(ch, lang, 0).title}`)
        .join('\n');
      const greeting =
        lang === 'ku'
          ? 'ئامادەم یارمەتیت بدەم لە وانەکانی زانستی پۆلی ٩! پرسیار بکە دەربارەی هەر بەشێک یان هاوکێشەیەک (بۆ نموونە: بەشی ١، هێز، جووڵە، چڕی، وزە، کارەبا، یان کیمیا):'
          : lang === 'ar'
          ? 'أنا مستعد لمساعدتك في علوم الصف التاسع! اسأل عن أي فصل أو قانون علمي (مثل: القوة، الحركة، الكثافة، الطاقة، الكهرباء، أو التفاعلات):'
          : 'I am ready to help with your Grade 9 Science studies! Ask about any chapter, concept, or SI formula (for example: Chapter 1, speed, force, density, energy, circuits, or waves):';
      return {
        reply: `${greeting}\n\n${chapterList}`,
        model: String(body.model || 'gemini-3.5-flash-lite'),
      };
    }

    return {
      reply: parts.join('\n\n---\n\n'),
      model: String(body.model || 'gemini-3.5-flash-lite'),
    };
  }

  if (pathname === '/api/ai/generate-image' && method === 'POST') {
    const promptText = String(body.prompt || '').trim();
    if (!promptText) {
      throw new StaticFallbackHttpError(
        'Please describe the scientific diagram or illustration you want to generate.',
        400
      );
    }
    const safeTitle = promptText
      .replace(/[<>&"']/g, ' ')
      .trim()
      .slice(0, 56);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 450" width="800" height="450">
  <rect width="800" height="450" fill="#FAF8F5"/>
  <rect x="20" y="20" width="760" height="410" rx="16" fill="#FFFFFF" stroke="#E6DFD5" stroke-width="2"/>
  <text x="400" y="68" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="22" font-weight="bold" fill="#6B1118">Grade 9 Science Study Visual</text>
  <text x="400" y="98" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="14" fill="#57534E">${safeTitle}</text>
  <line x1="120" y1="240" x2="320" y2="210" stroke="#D9A62E" stroke-width="4" stroke-linecap="round"/>
  <polygon points="400,135 495,305 305,305" fill="#F9EFF0" stroke="#6B1118" stroke-width="3" stroke-linejoin="round"/>
  <line x1="450" y1="215" x2="660" y2="175" stroke="#D9A62E" stroke-width="3"/>
  <line x1="454" y1="226" x2="660" y2="226" stroke="#6B1118" stroke-width="3"/>
  <line x1="458" y1="238" x2="660" y2="278" stroke="#2A7B76" stroke-width="3"/>
  <circle cx="400" cy="360" r="18" fill="none" stroke="#6B1118" stroke-width="2"/>
  <text x="400" y="398" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="13" fill="#57534E">Offline study schematic — live AI diagram rendering resumes when backend is connected.</text>
</svg>`;
    const encodedSvg =
      typeof btoa === 'function'
        ? btoa(unescape(encodeURIComponent(svg)))
        : '';
    return {
      imageUrl: `data:image/svg+xml;base64,${encodedSvg}`,
      caption: `Grade 9 Hub offline science schematic for "${safeTitle}".`,
    };
  }

  // 16. Interactive write actions requiring full backend server
  throw new StaticFallbackHttpError(
    'This action requires the live backend server. Sign in, quizzes, textbooks, and profile sync work in cloud mode.',
    503
  );
}
