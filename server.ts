import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import http from 'http';
import sharp from 'sharp';
import { WebSocketServer, WebSocket } from 'ws';
import {
  BOOTSTRAP_PENDING_HASH,
  checkpointDatabase,
  db,
  ensureMainAdminPermissions,
  getRealUserCount,
  TEACHER_EMAIL,
  uploadsDir,
} from './server/db.ts';
import {
  AccountPassportPayload,
  BackupRow,
  LATEST_RECOVERY_FILENAME,
  buildPortableBackupPayload,
  createFullBackup,
  ensureHydratedFromPersistentBackupSync,
  flushPendingRecoverySnapshotSync,
  getDatabaseHealthStats,
  initBackupAndRecovery,
  listBackups,
  restoreFromBackupPayload,
  restoreFromServerBackupFile,
  restoreMissingUserFromPersistentBackupSync,
  restoreUserPassportRecord,
  sanitizeBackupFilename,
  scheduleAutoRecoverySnapshot,
  writeRecoverySnapshotSync,
} from './server/backup.ts';
import {
  decryptSignedJson,
  encryptSignedJson,
  hashToken,
  signSessionJwt,
  verifySessionJwt,
} from './server/authSecret.ts';
import { seedChapters1To3IfNeeded } from './server/seedChapters123.ts';
import { seedChapter4IfNeeded } from './server/seedChapter4.ts';
import { seedChapter5IfNeeded } from './server/seedChapter5.ts';
import { populateMissingExplanations123 } from './server/explanations123.ts';
import { populateMissingExplanations4 } from './server/explanationsCh4.ts';
import { populateMissingExplanations5 } from './server/explanationsCh5.ts';
import {
  populateTranslations123,
  populateTranslations4,
  populateTranslations5,
  autoTranslateQuestionInBackground,
  autoTranslateChapterInBackground,
} from './server/populateTranslations.ts';
import { buildWrongOptionExplanation, SupportedLang } from './server/wrongOptionExplainer.ts';
import { sendVerificationCodeEmail, isSmtpConfigured } from './server/email.ts';
import {
  countUserPushSubscriptions,
  getPublicVapidKey,
  getVapidKeyMeta,
  LocalizedPushFactory,
  normalizePushLang,
  PushLang,
  sanitizePushIconUrl,
  sendPushToAllStudents,
  sendPushToUser,
} from './server/push.ts';
import {
  generateStudyImage,
  getGeminiErrorStatus,
  runTutorChat,
  runTutorChatStream,
} from './server/gemini.ts';
import { registerCommunityRoutes, logStudentActivity } from './server/communityRoutes.ts';
import { normalizeScientificUnits } from './server/unitSanitizer.ts';
import { seedTextbooksIfNeeded } from './server/seedTextbooks.ts';
import { seedChapterSectionQaIfNeeded } from './server/seedChapterSectionQA.ts';
import { verifyFirebaseIdToken } from './server/firebaseVerify.ts';
import {
  computeStudentFairMetrics,
  compareStudentsByFairRank,
  compareStudentsByActivity,
} from './src/utils/studentScoring.ts';
import { STATIC_CHAPTER_QA_ATTACHMENTS } from './src/lib/chapterQaAttachments.ts';

function normalizeLang(raw: unknown): SupportedLang {
  if (raw === 'ku' || raw === 'ar') return raw;
  return 'en';
}

interface RawChapterRow {
  chapter_number: number;
  title: string;
  description: string;
  title_ku?: string;
  description_ku?: string;
  title_ar?: string;
  description_ar?: string;
  updated_at: string;
  question_count?: number;
}

function pickLocalizedChapter(row: RawChapterRow, lang: SupportedLang) {
  let title = row.title;
  let description = row.description;
  if (lang === 'ku') {
    title = (row.title_ku || '').trim() || `بەشی ${row.chapter_number}: ${row.title}`;
    if (row.title_ku?.trim()) {
      title = row.title_ku.trim();
    } else if (/^Chapter \d+$/i.test(row.title.trim())) {
      title = `بەشی ${row.chapter_number}`;
    }
    description = (row.description_ku || '').trim() || row.description;
  } else if (lang === 'ar') {
    title = (row.title_ar || '').trim() || row.title;
    if (row.title_ar?.trim()) {
      title = row.title_ar.trim();
    } else if (/^Chapter \d+$/i.test(row.title.trim())) {
      title = `الفصل ${row.chapter_number}`;
    }
    description = (row.description_ar || '').trim() || row.description;
  }
  return {
    chapter_number: row.chapter_number,
    title,
    description,
    raw_title: row.title,
    raw_description: row.description,
    updated_at: row.updated_at,
    question_count: row.question_count ?? 0,
  };
}

interface RawQuestionRow {
  id: number;
  scope: 'chapter' | 'general';
  chapter_number: number | null;
  chapter_title: string | null;
  chapter_title_ku?: string | null;
  chapter_title_ar?: string | null;
  question_text: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  correct_option: 'A' | 'B' | 'C' | 'D';
  explanation: string;
  question_text_ku?: string;
  option_a_ku?: string;
  option_b_ku?: string;
  option_c_ku?: string;
  option_d_ku?: string;
  explanation_ku?: string;
  question_text_ar?: string;
  option_a_ar?: string;
  option_b_ar?: string;
  option_c_ar?: string;
  option_d_ar?: string;
  explanation_ar?: string;
  created_at: string;
}

function getLocalizedQuestionFields(row: RawQuestionRow, lang: SupportedLang) {
  if (lang === 'ku') {
    return {
      chapterTitle:
        (row.chapter_title_ku || '').trim() ||
        (row.chapter_number ? `بەشی ${row.chapter_number}` : row.chapter_title),
      questionText: normalizeScientificUnits((row.question_text_ku || '').trim() || row.question_text),
      optionA: normalizeScientificUnits((row.option_a_ku || '').trim() || row.option_a),
      optionB: normalizeScientificUnits((row.option_b_ku || '').trim() || row.option_b),
      optionC: normalizeScientificUnits((row.option_c_ku || '').trim() || row.option_c),
      optionD: normalizeScientificUnits((row.option_d_ku || '').trim() || row.option_d),
      explanation: normalizeScientificUnits((row.explanation_ku || '').trim() || row.explanation),
    };
  }
  if (lang === 'ar') {
    return {
      chapterTitle:
        (row.chapter_title_ar || '').trim() ||
        (row.chapter_number ? `الفصل ${row.chapter_number}` : row.chapter_title),
      questionText: normalizeScientificUnits((row.question_text_ar || '').trim() || row.question_text),
      optionA: normalizeScientificUnits((row.option_a_ar || '').trim() || row.option_a),
      optionB: normalizeScientificUnits((row.option_b_ar || '').trim() || row.option_b),
      optionC: normalizeScientificUnits((row.option_c_ar || '').trim() || row.option_c),
      optionD: normalizeScientificUnits((row.option_d_ar || '').trim() || row.option_d),
      explanation: normalizeScientificUnits((row.explanation_ar || '').trim() || row.explanation),
    };
  }
  return {
    chapterTitle: row.chapter_title,
    questionText: row.question_text,
    optionA: row.option_a,
    optionB: row.option_b,
    optionC: row.option_c,
    optionD: row.option_d,
    explanation: row.explanation,
  };
}

function serializeQuestionForClient(
  row: RawQuestionRow,
  lang: SupportedLang,
  isPrivileged: boolean
) {
  const loc = getLocalizedQuestionFields(row, lang);
  const base = {
    id: row.id,
    scope: row.scope,
    chapter_number: row.chapter_number,
    chapter_title: loc.chapterTitle,
    question_text: loc.questionText,
    option_a: loc.optionA,
    option_b: loc.optionB,
    option_c: loc.optionC,
    option_d: loc.optionD,
    created_at: row.created_at,
  };
  if (!isPrivileged) {
    return base;
  }
  return {
    ...base,
    correct_option: row.correct_option,
    explanation: loc.explanation,
    raw_question_text: row.question_text,
    raw_option_a: row.option_a,
    raw_option_b: row.option_b,
    raw_option_c: row.option_c,
    raw_option_d: row.option_d,
    raw_explanation: row.explanation,
  };
}

interface AuthUser {
  id: number;
  name: string;
  email: string;
  role: 'student' | 'teacher';
  isAdmin: boolean;
  grade: string;
  bio: string;
  birthday: string;
  avatar_url: string;
  notif_prompt_status: 'allowed' | 'denied' | '';
  notifications_enabled: boolean;
  isRestricted: boolean;
  restrictionReason: string;
  lastLoginAt: string;
  created_at: string;
}

interface DbUserRow {
  id: number;
  name: string;
  email: string;
  role: 'student' | 'teacher';
  is_admin?: number;
  grade: string;
  bio: string;
  birthday?: string;
  avatar_url?: string;
  notif_prompt_status?: string;
  notifications_enabled?: number;
  is_restricted?: number;
  restriction_reason?: string;
  last_login_at?: string;
  created_at: string;
}

const USER_SELECT_COLS =
  'id, name, email, role, is_admin, grade, bio, birthday, avatar_url, notif_prompt_status, notifications_enabled, is_restricted, restriction_reason, last_login_at, created_at';

function serializeAuthUser(row: DbUserRow): AuthUser {
  const isMainAdmin = row.email.toLowerCase() === TEACHER_EMAIL.toLowerCase();
  const promptStatus =
    row.notif_prompt_status === 'allowed' || row.notif_prompt_status === 'denied'
      ? row.notif_prompt_status
      : '';
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: isMainAdmin ? 'teacher' : row.role,
    isAdmin: isMainAdmin || Boolean(row.is_admin),
    grade: row.grade,
    bio: row.bio,
    birthday: row.birthday || '',
    avatar_url: row.avatar_url || '',
    notif_prompt_status: promptStatus,
    notifications_enabled: row.notifications_enabled !== 0,
    isRestricted: Boolean(row.is_restricted),
    restrictionReason: row.restriction_reason || '',
    lastLoginAt: row.last_login_at || '',
    created_at: row.created_at,
  };
}

interface AuthenticatedRequest extends Request {
  user?: AuthUser;
}

const SESSION_COOKIE = 'majquiz_session';
const SESSION_TTL_DAYS = 90;

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).replace(/[^a-zA-Z0-9.]/g, '');
    const unique = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
    cb(null, unique);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 15 * 1024 * 1024, // 15MB max attachment size
  },
});

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return forwardedProto === 'https';
}

function extractSessionTokens(req: Request): string[] {
  const tokens: string[] = [];
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) tokens.push(bearer);
  }
  const cookieToken = req.cookies?.[SESSION_COOKIE];
  if (cookieToken && typeof cookieToken === 'string' && !tokens.includes(cookieToken)) {
    tokens.push(cookieToken);
  }
  return tokens;
}

function extractSessionToken(req: Request): string | undefined {
  return extractSessionTokens(req)[0];
}

function extractTokenFromCookieHeader(cookieHeader?: string): string | undefined {
  if (!cookieHeader) return undefined;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === SESSION_COOKIE) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return undefined;
}

function buildAccountPassportForUser(userId: number): string | null {
  const row = db
    .prepare(
      `SELECT id, name, email, password_hash, role, is_admin, grade, bio, birthday, avatar_url,
              notif_prompt_status, notifications_enabled, ai_tutor_turns, last_login_at,
              last_active_at, created_at, is_restricted, restriction_reason, restricted_at
       FROM users WHERE id = ?`
    )
    .get(userId) as
    | (DbUserRow & {
        password_hash: string;
        ai_tutor_turns?: number;
        last_active_at?: string;
        restricted_at?: string;
      })
    | undefined;

  if (!row || !row.password_hash || row.password_hash === BOOTSTRAP_PENDING_HASH) {
    return null;
  }

  const quizAttempts = db
    .prepare(
      `SELECT mode, chapter_number, total_questions, correct_count, score_percent, answers_json, created_at
       FROM quiz_attempts WHERE user_id = ? ORDER BY id DESC LIMIT 200`
    )
    .all(userId) as BackupRow[];

  const questionAnswers = db
    .prepare(
      `SELECT question_id, is_correct, created_at
       FROM student_question_answers WHERE user_id = ? ORDER BY id DESC LIMIT 500`
    )
    .all(userId) as BackupRow[];

  const competitionEvents = db
    .prepare(
      `SELECT event_key, event_type, points, chapter_number, details, created_at
       FROM competition_point_events WHERE user_id = ? ORDER BY id DESC LIMIT 500`
    )
    .all(userId) as BackupRow[];

  const isMainAdmin = row.email.toLowerCase() === TEACHER_EMAIL.toLowerCase();
  const payload: AccountPassportPayload = {
    v: 1,
    issuedAt: new Date().toISOString(),
    user: {
      id: row.id,
      name: row.name,
      email: row.email,
      password_hash: row.password_hash,
      role: isMainAdmin ? 'teacher' : row.role,
      is_admin: isMainAdmin ? 1 : Number(row.is_admin ? 1 : 0),
      grade: row.grade || '',
      bio: row.bio || '',
      birthday: row.birthday || '',
      avatar_url: row.avatar_url || '',
      notif_prompt_status: row.notif_prompt_status || '',
      notifications_enabled: row.notifications_enabled === 0 ? 0 : 1,
      ai_tutor_turns: Number(row.ai_tutor_turns || 0),
      last_login_at: row.last_login_at || '',
      last_active_at: row.last_active_at || '',
      created_at: row.created_at,
      is_restricted: Number(row.is_restricted ? 1 : 0),
      restriction_reason: row.restriction_reason || '',
      restricted_at: row.restricted_at || '',
    },
    quiz_attempts: [...quizAttempts].reverse(),
    student_question_answers: [...questionAnswers].reverse(),
    competition_point_events: [...competitionEvents].reverse(),
  };

  return encryptSignedJson('user-passport', payload);
}

function createSessionForUser(userId: number): { token: string; expiresAt: Date } {
  const row = db
    .prepare('SELECT id, email, role, is_admin FROM users WHERE id = ?')
    .get(userId) as { id: number; email: string; role: 'student' | 'teacher'; is_admin: number } | undefined;

  if (!row) {
    throw new Error('Cannot create session for missing user.');
  }

  const isMainAdmin = row.email.toLowerCase() === TEACHER_EMAIL.toLowerCase();
  const { token, expiresAt } = signSessionJwt({
    userId: row.id,
    email: row.email,
    role: isMainAdmin ? 'teacher' : row.role,
    isAdmin: isMainAdmin || Boolean(row.is_admin),
    ttlDays: SESSION_TTL_DAYS,
  });

  db.prepare('INSERT OR REPLACE INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(
    token,
    userId,
    expiresAt.toISOString()
  );
  return { token, expiresAt };
}

function setSessionCookie(
  req: Request,
  res: Response,
  token: string,
  expiresAt: Date,
  rememberMe = true
): void {
  const isHttps = isHttpsRequest(req);
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: isHttps ? 'none' : 'lax',
    secure: isHttps,
    ...(rememberMe ? { expires: expiresAt } : {}),
    path: '/',
  });
}

function isTokenRevoked(token: string): boolean {
  try {
    const found = db
      .prepare('SELECT 1 AS revoked FROM revoked_sessions WHERE token_hash = ?')
      .get(hashToken(token)) as { revoked: number } | undefined;
    return Boolean(found);
  } catch {
    return false;
  }
}

function getAccountDeletedAtMs(email: string): number | null {
  const norm = email.trim().toLowerCase();
  if (!norm) return null;
  try {
    const row = db
      .prepare('SELECT deleted_at FROM deleted_accounts WHERE email_hash = ?')
      .get(hashToken(norm)) as { deleted_at: string } | undefined;
    if (!row?.deleted_at) return null;
    const ms = Date.parse(row.deleted_at);
    return Number.isFinite(ms) ? ms : Date.now();
  } catch {
    return null;
  }
}

function markAccountDeleted(email: string): void {
  const norm = email.trim().toLowerCase();
  if (!norm || norm === TEACHER_EMAIL.toLowerCase()) return;
  db.prepare('INSERT OR REPLACE INTO deleted_accounts (email_hash, deleted_at) VALUES (?, ?)').run(
    hashToken(norm),
    new Date().toISOString()
  );
}

function clearAccountDeleted(email: string): void {
  const norm = email.trim().toLowerCase();
  if (!norm) return;
  try {
    db.prepare('DELETE FROM deleted_accounts WHERE email_hash = ?').run(hashToken(norm));
  } catch {
    // ignore cleanup error
  }
}

function resolveSessionToken(token?: string): {
  user?: AuthUser;
  needsPassportRestore?: boolean;
  revoked?: boolean;
} {
  if (!token) return {};
  if (isTokenRevoked(token)) return { revoked: true };

  const row = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.password_hash, u.role, u.is_admin, u.grade, u.bio, u.birthday, u.avatar_url,
              u.notif_prompt_status, u.notifications_enabled, u.is_restricted, u.restriction_reason,
              u.last_login_at, u.created_at, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ?`
    )
    .get(token) as (DbUserRow & { password_hash: string; expires_at: string }) | undefined;

  if (row) {
    if (row.password_hash === BOOTSTRAP_PENDING_HASH) {
      restoreMissingUserFromPersistentBackupSync(row.email);
      const healed = db
        .prepare(`SELECT ${USER_SELECT_COLS}, password_hash FROM users WHERE id = ?`)
        .get(row.id) as (DbUserRow & { password_hash: string }) | undefined;
      if (healed && healed.password_hash !== BOOTSTRAP_PENDING_HASH) {
        return { user: serializeAuthUser(healed) };
      }
      return { needsPassportRestore: true };
    }
    const expiryMs = new Date(row.expires_at).getTime();
    if (expiryMs < Date.now()) {
      db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
      return {};
    }

    // Sliding renewal: refresh 90-day expiration when fewer than 45 days remain
    const halfWindowMs = (SESSION_TTL_DAYS / 2) * 24 * 60 * 60 * 1000;
    if (expiryMs - Date.now() < halfWindowMs) {
      const nextExpiry = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
      db.prepare('UPDATE sessions SET expires_at = ? WHERE token = ?').run(
        nextExpiry.toISOString(),
        token
      );
    }

    if (
      row.email.toLowerCase() === TEACHER_EMAIL.toLowerCase() &&
      (row.role !== 'teacher' || !row.is_admin)
    ) {
      db.prepare("UPDATE users SET role = 'teacher', is_admin = 1 WHERE id = ?").run(row.id);
      row.role = 'teacher';
      row.is_admin = 1;
    }

    return { user: serializeAuthUser(row) };
  }

  // Zero-Logout Fallback: Verify stateless HMAC-signed session JWT across server/DB rebuilds & URL changes
  const jwtPayload = verifySessionJwt(token);
  if (!jwtPayload) {
    return {};
  }

  const deletedAtMs = getAccountDeletedAtMs(jwtPayload.email);
  if (deletedAtMs !== null && (!jwtPayload.iat || jwtPayload.iat * 1000 <= deletedAtMs + 1000)) {
    return { revoked: true };
  }

  let userRow = db
    .prepare(
      `SELECT ${USER_SELECT_COLS}, password_hash FROM users WHERE LOWER(email) = LOWER(?)`
    )
    .get(jwtPayload.email) as (DbUserRow & { password_hash: string }) | undefined;

  if (!userRow || userRow.password_hash === BOOTSTRAP_PENDING_HASH) {
    if (restoreMissingUserFromPersistentBackupSync(jwtPayload.email)) {
      userRow = db
        .prepare(
          `SELECT ${USER_SELECT_COLS}, password_hash FROM users WHERE LOWER(email) = LOWER(?)`
        )
        .get(jwtPayload.email) as (DbUserRow & { password_hash: string }) | undefined;
    }
  }

  if (!userRow || userRow.password_hash === BOOTSTRAP_PENDING_HASH) {
    return { needsPassportRestore: true };
  }

  if (
    userRow.email.toLowerCase() === TEACHER_EMAIL.toLowerCase() &&
    (userRow.role !== 'teacher' || !userRow.is_admin)
  ) {
    db.prepare("UPDATE users SET role = 'teacher', is_admin = 1 WHERE id = ?").run(userRow.id);
    userRow.role = 'teacher';
    userRow.is_admin = 1;
  }

  const nextExpiry = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
  db.prepare('INSERT OR REPLACE INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(
    token,
    userRow.id,
    nextExpiry.toISOString()
  );
  return { user: serializeAuthUser(userRow) };
}

function getAuthenticatedUserByToken(token?: string): AuthUser | undefined {
  return resolveSessionToken(token).user;
}

function getAuthenticatedUserWithMeta(req: Request): {
  user?: AuthUser;
  needsPassportRestore: boolean;
  sessionRevoked: boolean;
} {
  let needsPassportRestore = false;
  let sessionRevoked = false;
  for (const token of extractSessionTokens(req)) {
    const resolved = resolveSessionToken(token);
    if (resolved.user) {
      return { user: resolved.user, needsPassportRestore: false, sessionRevoked: false };
    }
    if (resolved.revoked) {
      sessionRevoked = true;
    }
    if (resolved.needsPassportRestore) {
      needsPassportRestore = true;
    }
  }
  return { needsPassportRestore, sessionRevoked };
}

function getAuthenticatedUser(req: Request): AuthUser | undefined {
  return getAuthenticatedUserWithMeta(req).user;
}

// ---------------- REAL-TIME PRESENCE & EDUCATIONAL RANKINGS ----------------
const activeUserSockets = new Map<number, Set<WebSocket>>();
const userActiveSection = new Map<number, string>();
const lastHttpPresenceAt = new Map<number, number>();
const adminDashboardSockets = new Set<WebSocket>();
const PRESENCE_HEARTBEAT_TTL_MS = 45000;

function isUserOnline(userId: number): boolean {
  if (activeUserSockets.has(userId)) return true;
  const lastPing = lastHttpPresenceAt.get(userId);
  if (!lastPing) return false;
  return Date.now() - lastPing <= PRESENCE_HEARTBEAT_TTL_MS;
}

const ALLOWED_PRESENCE_SECTIONS = new Set([
  'home',
  'community',
  'competition',
  'multiple-choice',
  'textbooks-qa',
  'general-questions',
  'ask-teacher',
  'notifications',
  'ai-studio',
  'profile',
  'settings',
  'about',
  'admin-dashboard',
]);

interface ServerHeroSlide {
  id: string;
  src: string;
  alt: string;
  altKu?: string;
  altAr?: string;
  caption?: string;
  captionKu?: string;
  captionAr?: string;
  subtitle?: string;
  subtitleKu?: string;
  subtitleAr?: string;
  link?: string;
  objectPosition?: string;
}

interface ServerVideoCuration {
  orderedIds: string[];
  deletedIds: string[];
  updatedAtMs: number;
}

interface ServerAuthProviders {
  google: boolean;
  emailPassword: boolean;
}

interface ServerAppSettings {
  allowStudentRegistration: boolean;
  communityEnabled: boolean;
  communityPostingEnabled: boolean;
  aiTutorEnabled: boolean;
  defaultLanguage: 'en' | 'ku' | 'ar';
  maintenanceMessage: string;
  heroSlides?: ServerHeroSlide[];
  videoCuration?: ServerVideoCuration;
  authProviders?: ServerAuthProviders;
  updatedAt?: string;
}

const DEFAULT_SERVER_AUTH_PROVIDERS: ServerAuthProviders = {
  google: true,
  emailPassword: true,
};

const DEFAULT_SERVER_APP_SETTINGS: ServerAppSettings = {
  allowStudentRegistration: true,
  communityEnabled: true,
  communityPostingEnabled: true,
  aiTutorEnabled: true,
  defaultLanguage: 'en',
  maintenanceMessage: '',
  authProviders: { ...DEFAULT_SERVER_AUTH_PROVIDERS },
};

function sanitizeServerAuthProviders(raw: unknown): ServerAuthProviders {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_SERVER_AUTH_PROVIDERS };
  }
  const rec = raw as Record<string, unknown>;
  return {
    google: typeof rec.google === 'boolean' ? rec.google : true,
    emailPassword: typeof rec.emailPassword === 'boolean' ? rec.emailPassword : true,
  };
}

const VIDEO_CURATION_SETTINGS_KEY = 'video_curation_v1';
const SERVER_VIDEO_ID_REGEX = /^[A-Za-z0-9_-]{1,32}$/;

function sanitizeServerVideoIdList(raw: unknown, maxLen: number = 500): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!SERVER_VIDEO_ID_REGEX.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    clean.push(trimmed);
    if (clean.length >= maxLen) break;
  }
  return clean;
}

function sanitizeServerVideoCuration(raw: unknown): ServerVideoCuration {
  if (!raw || typeof raw !== 'object') {
    return { orderedIds: [], deletedIds: [], updatedAtMs: 0 };
  }
  const rec = raw as Record<string, unknown>;
  const deletedIds = sanitizeServerVideoIdList(rec.deletedIds, 500);
  const deletedSet = new Set(deletedIds);
  const orderedIds = sanitizeServerVideoIdList(rec.orderedIds, 500).filter(
    (id) => !deletedSet.has(id)
  );
  const updatedAtMs =
    typeof rec.updatedAtMs === 'number' &&
    Number.isFinite(rec.updatedAtMs) &&
    rec.updatedAtMs >= 0
      ? Math.min(9_999_999_999_999, Math.round(rec.updatedAtMs))
      : 0;
  return { orderedIds, deletedIds, updatedAtMs };
}

function getVideoCuration(): ServerVideoCuration {
  try {
    const row = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(VIDEO_CURATION_SETTINGS_KEY) as { value: string } | undefined;
    if (!row?.value) return { orderedIds: [], deletedIds: [], updatedAtMs: 0 };
    return sanitizeServerVideoCuration(JSON.parse(row.value));
  } catch {
    return { orderedIds: [], deletedIds: [], updatedAtMs: 0 };
  }
}

function saveVideoCuration(raw: unknown): ServerVideoCuration {
  const current = getVideoCuration();
  const clean = sanitizeServerVideoCuration(raw);
  const next: ServerVideoCuration = {
    orderedIds: clean.orderedIds,
    deletedIds: clean.deletedIds,
    updatedAtMs: Math.max(current.updatedAtMs + 1, clean.updatedAtMs, Date.now()),
  };
  db.prepare(
    `INSERT INTO app_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(VIDEO_CURATION_SETTINGS_KEY, JSON.stringify(next));
  return next;
}

function isValidServerHeroSlideSrc(src: unknown): src is string {
  if (typeof src !== 'string') return false;
  const trimmed = src.trim();
  if (!trimmed || trimmed.length > 900_000) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return !/[\s<>"'`]/.test(trimmed);
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      return false;
    }
  }
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed);
}

function sanitizeServerHeroLink(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 500) return undefined;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return !/[\s<>"'`]/.test(trimmed) ? trimmed : undefined;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && Boolean(parsed.hostname)
        ? trimmed
        : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function sanitizeServerHeroSlides(raw: unknown): ServerHeroSlide[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seenIds = new Set<string>();
  const clean: ServerHeroSlide[] = [];

  for (let i = 0; i < raw.length && clean.length < 12; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (!isValidServerHeroSlideSrc(rec.src)) continue;

    let id =
      typeof rec.id === 'string' && rec.id.trim()
        ? rec.id.trim().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 80)
        : `slide-${i + 1}`;
    while (seenIds.has(id)) {
      id = `${id}-${clean.length + 1}`;
    }
    seenIds.add(id);

    const pickStr = (val: unknown, max: number) =>
      typeof val === 'string' && val.trim()
        ? val.replace(/[\r\n\t]+/g, ' ').trim().slice(0, max)
        : undefined;

    const subtitle = pickStr(rec.subtitle, 160);
    const subtitleKu = pickStr(rec.subtitleKu, 160);
    const subtitleAr = pickStr(rec.subtitleAr, 160);
    const link = sanitizeServerHeroLink(rec.link);

    clean.push({
      id,
      src: rec.src.trim(),
      alt: pickStr(rec.alt, 180) || 'Grade 9 Hub science showcase banner',
      ...(pickStr(rec.altKu, 180) ? { altKu: pickStr(rec.altKu, 180) } : {}),
      ...(pickStr(rec.altAr, 180) ? { altAr: pickStr(rec.altAr, 180) } : {}),
      ...(pickStr(rec.caption, 140) ? { caption: pickStr(rec.caption, 140) } : {}),
      ...(pickStr(rec.captionKu, 140) ? { captionKu: pickStr(rec.captionKu, 140) } : {}),
      ...(pickStr(rec.captionAr, 140) ? { captionAr: pickStr(rec.captionAr, 140) } : {}),
      ...(subtitle ? { subtitle } : {}),
      ...(subtitleKu ? { subtitleKu } : {}),
      ...(subtitleAr ? { subtitleAr } : {}),
      ...(link ? { link } : {}),
      ...(pickStr(rec.objectPosition, 40) ? { objectPosition: pickStr(rec.objectPosition, 40) } : {}),
    });
  }

  return clean.length > 0 ? clean : undefined;
}

function getAppSettings(): ServerAppSettings {
  try {
    const row = db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get('app_settings_v1') as { value: string } | undefined;
    if (!row?.value) return { ...DEFAULT_SERVER_APP_SETTINGS };
    const parsed = JSON.parse(row.value) as Partial<ServerAppSettings>;
    const heroSlides = sanitizeServerHeroSlides(parsed.heroSlides);
    return {
      allowStudentRegistration:
        typeof parsed.allowStudentRegistration === 'boolean'
          ? parsed.allowStudentRegistration
          : true,
      communityEnabled:
        typeof parsed.communityEnabled === 'boolean' ? parsed.communityEnabled : true,
      communityPostingEnabled:
        typeof parsed.communityPostingEnabled === 'boolean'
          ? parsed.communityPostingEnabled
          : true,
      aiTutorEnabled:
        typeof parsed.aiTutorEnabled === 'boolean' ? parsed.aiTutorEnabled : true,
      defaultLanguage: normalizeLang(parsed.defaultLanguage),
      maintenanceMessage:
        typeof parsed.maintenanceMessage === 'string'
          ? parsed.maintenanceMessage.slice(0, 300)
          : '',
      ...(heroSlides ? { heroSlides } : {}),
      videoCuration: getVideoCuration(),
      authProviders: sanitizeServerAuthProviders(parsed.authProviders),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
    };
  } catch {
    return {
      ...DEFAULT_SERVER_APP_SETTINGS,
      videoCuration: getVideoCuration(),
      authProviders: { ...DEFAULT_SERVER_AUTH_PROVIDERS },
    };
  }
}

function saveAppSettings(patch: Partial<ServerAppSettings> & { heroSlides?: ServerHeroSlide[] | null }): ServerAppSettings {
  const current = getAppSettings();
  let nextHeroSlides = current.heroSlides;
  if (patch.heroSlides === null) {
    nextHeroSlides = undefined;
  } else if (patch.heroSlides !== undefined) {
    nextHeroSlides = sanitizeServerHeroSlides(patch.heroSlides);
  }
  const nextAuthProviders =
    patch.authProviders !== undefined
      ? sanitizeServerAuthProviders({
          ...(current.authProviders || DEFAULT_SERVER_AUTH_PROVIDERS),
          ...patch.authProviders,
        })
      : sanitizeServerAuthProviders(current.authProviders);

  const next: ServerAppSettings = {
    allowStudentRegistration:
      typeof patch.allowStudentRegistration === 'boolean'
        ? patch.allowStudentRegistration
        : current.allowStudentRegistration,
    communityEnabled:
      typeof patch.communityEnabled === 'boolean'
        ? patch.communityEnabled
        : current.communityEnabled,
    communityPostingEnabled:
      typeof patch.communityPostingEnabled === 'boolean'
        ? patch.communityPostingEnabled
        : current.communityPostingEnabled,
    aiTutorEnabled:
      typeof patch.aiTutorEnabled === 'boolean' ? patch.aiTutorEnabled : current.aiTutorEnabled,
    defaultLanguage:
      patch.defaultLanguage !== undefined
        ? normalizeLang(patch.defaultLanguage)
        : current.defaultLanguage,
    maintenanceMessage:
      typeof patch.maintenanceMessage === 'string'
        ? patch.maintenanceMessage.trim().slice(0, 300)
        : current.maintenanceMessage,
    ...(nextHeroSlides ? { heroSlides: nextHeroSlides } : {}),
    authProviders: nextAuthProviders,
    updatedAt: new Date().toISOString(),
  };

  db.prepare(
    `INSERT INTO app_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run('app_settings_v1', JSON.stringify(next));
  return next;
}

interface StudentStatsRow {
  id: number;
  name: string;
  email: string;
  grade: string;
  avatar_url: string;
  last_active_at: string;
  last_login_at: string;
  is_restricted: number;
  restriction_reason: string;
  ai_tutor_turns: number;
  quizzes_completed: number;
  quiz_questions_total: number;
  quiz_correct_total: number;
  avg_score_percent: number;
  best_score_percent: number;
  live_answered_count: number;
  live_correct_count: number;
  teacher_messages_count: number;
  latest_quiz_at: string | null;
  latest_message_at: string | null;
  total_points: number;
  quiz_points: number;
  activity_points: number;
}

function parseServerTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 0 ? (raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw)) : 0;
  }
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  // Normalize SQLite "YYYY-MM-DD HH:MM:SS" into ISO UTC for iOS Safari compatibility
  const normalized =
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed) && !trimmed.includes('T')
      ? `${trimmed.replace(' ', 'T')}Z`
      : trimmed;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function buildStudentPerformanceList() {
  const rows = db
    .prepare(
      `SELECT u.id, u.name, u.email, u.grade, u.avatar_url, u.last_active_at, u.last_login_at,
              u.is_restricted, u.restriction_reason, u.ai_tutor_turns,
              COALESCE(qa.quizzes_completed, 0) AS quizzes_completed,
              COALESCE(qa.quiz_questions_total, 0) AS quiz_questions_total,
              COALESCE(qa.quiz_correct_total, 0) AS quiz_correct_total,
              COALESCE(qa.avg_score_percent, 0) AS avg_score_percent,
              COALESCE(qa.best_score_percent, 0) AS best_score_percent,
              qa.latest_quiz_at AS latest_quiz_at,
              COALESCE(sqa.live_answered_count, 0) AS live_answered_count,
              COALESCE(sqa.live_correct_count, 0) AS live_correct_count,
              COALESCE(tm.teacher_messages_count, 0) AS teacher_messages_count,
              tm.latest_message_at AS latest_message_at,
              COALESCE(cp.total_points, 0) AS total_points,
              COALESCE(cp.quiz_points, 0) AS quiz_points,
              COALESCE(cp.activity_points, 0) AS activity_points
       FROM users u
       LEFT JOIN (
         SELECT user_id,
                COUNT(*) AS quizzes_completed,
                SUM(total_questions) AS quiz_questions_total,
                SUM(correct_count) AS quiz_correct_total,
                ROUND(AVG(score_percent), 1) AS avg_score_percent,
                ROUND(MAX(score_percent), 1) AS best_score_percent,
                MAX(created_at) AS latest_quiz_at
         FROM quiz_attempts
         GROUP BY user_id
       ) qa ON qa.user_id = u.id
       LEFT JOIN (
         SELECT user_id,
                COUNT(*) AS live_answered_count,
                SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS live_correct_count
         FROM student_question_answers
         GROUP BY user_id
       ) sqa ON sqa.user_id = u.id
       LEFT JOIN (
         SELECT sender_id,
                COUNT(*) AS teacher_messages_count,
                MAX(created_at) AS latest_message_at
         FROM teacher_messages
         WHERE sender_role = 'student'
         GROUP BY sender_id
       ) tm ON tm.sender_id = u.id
       LEFT JOIN (
         SELECT user_id,
                COALESCE(SUM(points), 0) AS total_points,
                COALESCE(SUM(CASE WHEN event_type IN ('correct_answer', 'quiz_completed') THEN points ELSE 0 END), 0) AS quiz_points,
                COALESCE(SUM(CASE WHEN event_type = 'curriculum_activity' THEN points ELSE 0 END), 0) AS activity_points
         FROM competition_point_events
         GROUP BY user_id
       ) cp ON cp.user_id = u.id
       WHERE COALESCE(u.is_admin, 0) = 0
         AND LOWER(TRIM(COALESCE(NULLIF(u.role, ''), 'student'))) = 'student'`
    )
    .all() as StudentStatsRow[];

  return rows.map((r) => {
    const questionsAnswered = Math.max(r.live_answered_count, r.quiz_questions_total);
    const correctAnswers = Math.max(r.live_correct_count, r.quiz_correct_total);
    const fair = computeStudentFairMetrics({
      correctAnswers,
      questionsAnswered,
      quizzesCompleted: r.quizzes_completed,
      avgScorePercent: r.avg_score_percent,
      bestScorePercent: r.best_score_percent,
      activityPoints: r.activity_points,
      teacherMessagesCount: r.teacher_messages_count,
      aiTutorTurns: r.ai_tutor_turns,
    });

    const online = isUserOnline(r.id);
    const currentSection = online ? userActiveSection.get(r.id) || 'home' : '';
    const lastActiveAt =
      [r.last_active_at, r.latest_quiz_at, r.latest_message_at]
        .filter((v): v is string => Boolean(v && v.trim()))
        .sort()
        .pop() || '';

    const totalPoints = Number(r.total_points || 0);
    const quizPoints = Number(r.quiz_points || 0);
    const activityPoints = Number(r.activity_points || 0);
    const updatedAtMs =
      parseServerTimestampMs(lastActiveAt) || parseServerTimestampMs(r.last_login_at) || Date.now();
    const stateVersionV2 = Math.max(1, totalPoints + fair.quizzesCompleted + fair.questionsAnswered);

    return {
      id: r.id,
      name: r.name,
      email: r.email,
      grade: r.grade,
      avatar_url: r.avatar_url || '',
      online,
      currentSection,
      lastActiveAt,
      lastLoginAt: r.last_login_at || '',
      isRestricted: Boolean(r.is_restricted),
      restrictionReason: r.restriction_reason || '',
      quizzesCompleted: fair.quizzesCompleted,
      questionsAnswered: fair.questionsAnswered,
      correctAnswers: fair.correctAnswers,
      accuracyPercent: fair.accuracyPercent,
      avgScorePercent: fair.avgScorePercent,
      bestScorePercent: fair.bestScorePercent,
      teacherMessagesCount: r.teacher_messages_count,
      aiTutorTurns: r.ai_tutor_turns,
      performanceScore: fair.fairScore,
      fairScore: fair.fairScore,
      activityScore: fair.activityScore,
      totalPoints,
      quizPoints,
      activityPoints,
      total_points_v2: totalPoints,
      quiz_points_v2: quizPoints,
      activity_points_v2: activityPoints,
      quiz_attempt_count_v2: fair.quizzesCompleted,
      questions_answered_v2: fair.questionsAnswered,
      correct_answers_v2: fair.correctAnswers,
      avg_score_percent_v2: fair.avgScorePercent,
      best_score_percent_v2: fair.bestScorePercent,
      fair_score_v2: fair.fairScore,
      activity_score_v2: fair.activityScore,
      state_version_v2: stateVersionV2,
      updated_at_ms: updatedAtMs,
    };
  });
}

function computeAdminDashboardSnapshot() {
  const students = buildStudentPerformanceList();

  const activeStudents = students
    .filter((s) => s.online)
    .sort((a, b) => a.name.localeCompare(b.name));

  const topCandidates = students.filter(
    (s) => s.questionsAnswered > 0 || s.quizzesCompleted > 0 || (s.totalPoints ?? 0) > 0
  );
  topCandidates.sort(compareStudentsByFairRank);
  const topStudent = topCandidates[0] || null;

  const activeCandidates = students.filter((s) => s.activityScore > 0 || s.online);
  activeCandidates.sort(compareStudentsByActivity);
  const mostActiveStudent = activeCandidates[0] || null;

  const sortedStudents = [...students].sort(
    (a, b) =>
      Number(b.online) - Number(a.online) ||
      compareStudentsByFairRank(a, b) ||
      compareStudentsByActivity(a, b)
  );

  return {
    totalStudents: students.length,
    activeCount: activeStudents.length,
    activeStudents,
    topStudent,
    mostActiveStudent,
    students: sortedStudents,
    generatedAt: new Date().toISOString(),
    diagnostics: { hasError: false, source: 'sqlite', errors: [] },
  };
}

function touchUserActivity(userId: number): void {
  db.prepare("UPDATE users SET last_active_at = datetime('now') WHERE id = ?").run(userId);
}

function broadcastAdminDashboard(): void {
  if (adminDashboardSockets.size === 0) return;
  const payload = JSON.stringify({
    type: 'admin:dashboard',
    payload: computeAdminDashboardSnapshot(),
  });
  for (const client of adminDashboardSockets) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

function broadcastToUser(userId: number, event: unknown): void {
  const set = activeUserSockets.get(userId);
  if (!set || set.size === 0) return;
  const raw = JSON.stringify(event);
  for (const client of set) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(raw);
    }
  }
}

function broadcastToAllUsers(event: unknown): void {
  if (activeUserSockets.size === 0) return;
  const raw = JSON.stringify(event);
  for (const set of activeUserSockets.values()) {
    for (const client of set) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(raw);
      }
    }
  }
}

function broadcastToAdmins(event: unknown): void {
  if (adminDashboardSockets.size === 0) return;
  const raw = JSON.stringify(event);
  for (const client of adminDashboardSockets) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(raw);
    }
  }
}

// ---------------- STUDENT COMPETITION & LEADERBOARD HELPERS ----------------
const COMPETITION_RULES = {
  correctAnswer: 10,
  quizCompleted: 25,
  highScore80Bonus: 15,
  perfectScoreBonus: 30,
  curriculumActivity: 5,
};

function getUserCompetitionTotal(userId: number): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(points), 0) AS total FROM competition_point_events WHERE user_id = ?')
    .get(userId) as { total: number } | undefined;
  return Number(row?.total || 0);
}

function awardCompetitionPoints(params: {
  userId: number;
  eventKey: string;
  eventType: 'correct_answer' | 'quiz_completed' | 'curriculum_activity';
  points: number;
  chapterNumber?: number | null;
  details?: string;
  createdAt?: string;
  skipBroadcast?: boolean;
}): { awarded: number; totalPoints: number } {
  const target = db
    .prepare('SELECT id, role, is_admin FROM users WHERE id = ?')
    .get(params.userId) as { id: number; role: string; is_admin: number } | undefined;

  if (
    !target ||
    String(target.role || 'student').trim().toLowerCase() !== 'student' ||
    Boolean(target.is_admin)
  ) {
    return { awarded: 0, totalPoints: 0 };
  }

  const safePoints = Math.max(0, Math.min(100, Math.round(Number(params.points) || 0)));
  if (safePoints <= 0 || !params.eventKey) {
    return { awarded: 0, totalPoints: getUserCompetitionTotal(params.userId) };
  }

  const res = db
    .prepare(
      `INSERT OR IGNORE INTO competition_point_events
         (user_id, event_key, event_type, points, chapter_number, details, created_at)
       VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`
    )
    .run(
      params.userId,
      params.eventKey.slice(0, 140),
      params.eventType,
      safePoints,
      params.chapterNumber ?? null,
      String(params.details || '').slice(0, 200),
      params.createdAt || null
    );

  const totalPoints = getUserCompetitionTotal(params.userId);
  const awarded = res.changes > 0 ? safePoints : 0;

  if (awarded > 0 && !params.skipBroadcast) {
    broadcastToAllUsers({
      type: 'leaderboard:update',
      payload: { userId: params.userId, pointsAwarded: awarded, totalPoints },
    });
  }

  return { awarded, totalPoints };
}

function buildCompetitionLeaderboard(viewerUserId: number) {
  const rows = db
    .prepare(
      `SELECT u.id, u.name, u.grade, u.avatar_url, u.last_active_at, u.ai_tutor_turns,
              COALESCE(cp.total_points, 0) AS total_points,
              COALESCE(cp.quiz_points, 0) AS quiz_points,
              COALESCE(cp.activity_points, 0) AS activity_points,
              COALESCE(qa.quizzes_completed, 0) AS quizzes_completed,
              COALESCE(qa.quiz_questions_total, 0) AS quiz_questions_total,
              COALESCE(qa.quiz_correct_total, 0) AS quiz_correct_total,
              COALESCE(qa.avg_score_percent, 0) AS avg_score_percent,
              COALESCE(qa.best_score_percent, 0) AS best_score_percent,
              qa.latest_quiz_at AS latest_quiz_at,
              COALESCE(sqa.live_answered_count, 0) AS live_answered_count,
              COALESCE(sqa.live_correct_count, 0) AS live_correct_count,
              COALESCE(tm.teacher_messages_count, 0) AS teacher_messages_count,
              tm.latest_message_at AS latest_message_at
       FROM users u
       LEFT JOIN (
         SELECT user_id,
                COALESCE(SUM(points), 0) AS total_points,
                COALESCE(SUM(CASE WHEN event_type IN ('correct_answer', 'quiz_completed') THEN points ELSE 0 END), 0) AS quiz_points,
                COALESCE(SUM(CASE WHEN event_type = 'curriculum_activity' THEN points ELSE 0 END), 0) AS activity_points
         FROM competition_point_events
         GROUP BY user_id
       ) cp ON cp.user_id = u.id
       LEFT JOIN (
         SELECT user_id,
                COUNT(*) AS quizzes_completed,
                SUM(total_questions) AS quiz_questions_total,
                SUM(correct_count) AS quiz_correct_total,
                ROUND(AVG(score_percent), 1) AS avg_score_percent,
                ROUND(MAX(score_percent), 1) AS best_score_percent,
                MAX(created_at) AS latest_quiz_at
         FROM quiz_attempts
         GROUP BY user_id
       ) qa ON qa.user_id = u.id
       LEFT JOIN (
         SELECT user_id,
                COUNT(*) AS live_answered_count,
                SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS live_correct_count
         FROM student_question_answers
         GROUP BY user_id
       ) sqa ON sqa.user_id = u.id
       LEFT JOIN (
         SELECT sender_id,
                COUNT(*) AS teacher_messages_count,
                MAX(created_at) AS latest_message_at
         FROM teacher_messages
         WHERE sender_role = 'student'
         GROUP BY sender_id
       ) tm ON tm.sender_id = u.id
       WHERE COALESCE(u.is_admin, 0) = 0
         AND LOWER(TRIM(COALESCE(u.role, 'student'))) = 'student'`
    )
    .all() as Array<{
    id: number;
    name: string;
    grade: string;
    avatar_url: string;
    last_active_at: string;
    ai_tutor_turns: number;
    total_points: number;
    quiz_points: number;
    activity_points: number;
    quizzes_completed: number;
    quiz_questions_total: number;
    quiz_correct_total: number;
    avg_score_percent: number;
    best_score_percent: number;
    latest_quiz_at: string | null;
    live_answered_count: number;
    live_correct_count: number;
    teacher_messages_count: number;
    latest_message_at: string | null;
  }>;

  const computedEntries = rows.map((r) => {
    const questionsAnswered = Math.max(Number(r.live_answered_count || 0), Number(r.quiz_questions_total || 0));
    const correctAnswers = Math.max(Number(r.live_correct_count || 0), Number(r.quiz_correct_total || 0));
    const totalPoints = Number(r.total_points || 0);
    const quizPoints = Number(r.quiz_points || 0);
    const activityPoints = Number(r.activity_points || 0);

    const fair = computeStudentFairMetrics({
      correctAnswers,
      questionsAnswered,
      quizzesCompleted: r.quizzes_completed,
      avgScorePercent: r.avg_score_percent,
      bestScorePercent: r.best_score_percent,
      activityPoints,
      teacherMessagesCount: r.teacher_messages_count,
      aiTutorTurns: r.ai_tutor_turns,
    });

    const lastActiveAt =
      [r.last_active_at, r.latest_quiz_at, r.latest_message_at]
        .filter((v): v is string => Boolean(v && v.trim()))
        .sort()
        .pop() || '';

    const updatedAtMs = parseServerTimestampMs(lastActiveAt) || Date.now();
    const stateVersionV2 = Math.max(1, totalPoints + fair.quizzesCompleted + fair.questionsAnswered);

    return {
      userId: r.id,
      name: r.name,
      grade: r.grade || '',
      avatar_url: r.avatar_url || '',
      online: isUserOnline(r.id),
      totalPoints,
      quizPoints,
      activityPoints,
      quizzesCompleted: fair.quizzesCompleted,
      correctAnswers: fair.correctAnswers,
      questionsAnswered: fair.questionsAnswered,
      accuracyPercent: fair.accuracyPercent,
      avgScorePercent: fair.avgScorePercent,
      bestScorePercent: fair.bestScorePercent,
      fairScore: fair.fairScore,
      activityScore: fair.activityScore,
      total_points_v2: totalPoints,
      quiz_points_v2: quizPoints,
      activity_points_v2: activityPoints,
      quiz_attempt_count_v2: fair.quizzesCompleted,
      questions_answered_v2: fair.questionsAnswered,
      correct_answers_v2: fair.correctAnswers,
      avg_score_percent_v2: fair.avgScorePercent,
      best_score_percent_v2: fair.bestScorePercent,
      fair_score_v2: fair.fairScore,
      activity_score_v2: fair.activityScore,
      state_version_v2: stateVersionV2,
      updated_at_ms: updatedAtMs,
      lastActiveAt,
      isCurrentUser: r.id === viewerUserId,
    };
  });

  computedEntries.sort(compareStudentsByFairRank);

  const leaderboard = computedEntries.map((entry, idx) => {
    const rank = idx + 1;
    const badge: 'gold' | 'silver' | 'bronze' | null =
      rank === 1 ? 'gold' : rank === 2 ? 'silver' : rank === 3 ? 'bronze' : null;
    return {
      rank,
      ...entry,
      badge,
    };
  });

  const topStudent =
    leaderboard.find(
      (e) => e.questionsAnswered > 0 || e.quizzesCompleted > 0 || e.totalPoints > 0
    ) || null;
  const activeCandidates = leaderboard.filter((e) => e.activityScore > 0 || e.online);
  activeCandidates.sort(compareStudentsByActivity);
  const mostActiveStudent = activeCandidates[0] || null;

  const meEntry = leaderboard.find((e) => e.userId === viewerUserId) || null;
  const recentEvents = db
    .prepare(
      `SELECT id, event_key, event_type, points, chapter_number, details, created_at
       FROM competition_point_events
       WHERE user_id = ?
       ORDER BY id DESC
       LIMIT 20`
    )
    .all(viewerUserId) as Array<{
    id: number;
    event_key: string;
    event_type: string;
    points: number;
    chapter_number: number | null;
    details: string;
    created_at: string;
  }>;

  return {
    leaderboard,
    topThree: leaderboard.slice(0, 3),
    topStudent,
    mostActiveStudent,
    myStats: {
      rank: meEntry?.rank ?? null,
      totalPoints: meEntry ? meEntry.totalPoints : getUserCompetitionTotal(viewerUserId),
      quizPoints: meEntry?.quizPoints ?? 0,
      activityPoints: meEntry?.activityPoints ?? 0,
      quizzesCompleted: meEntry?.quizzesCompleted ?? 0,
      correctAnswers: meEntry?.correctAnswers ?? 0,
      questionsAnswered: meEntry?.questionsAnswered ?? 0,
      accuracyPercent: meEntry?.accuracyPercent ?? 0,
      avgScorePercent: meEntry?.avgScorePercent ?? 0,
      bestScorePercent: meEntry?.bestScorePercent ?? 0,
      fairScore: meEntry?.fairScore ?? 0,
      activityScore: meEntry?.activityScore ?? 0,
      total_points_v2: meEntry?.total_points_v2 ?? (meEntry ? meEntry.totalPoints : getUserCompetitionTotal(viewerUserId)),
      quiz_points_v2: meEntry?.quiz_points_v2 ?? (meEntry?.quizPoints ?? 0),
      activity_points_v2: meEntry?.activity_points_v2 ?? (meEntry?.activityPoints ?? 0),
      quiz_attempt_count_v2: meEntry?.quiz_attempt_count_v2 ?? (meEntry?.quizzesCompleted ?? 0),
      questions_answered_v2: meEntry?.questions_answered_v2 ?? (meEntry?.questionsAnswered ?? 0),
      correct_answers_v2: meEntry?.correct_answers_v2 ?? (meEntry?.correctAnswers ?? 0),
      avg_score_percent_v2: meEntry?.avg_score_percent_v2 ?? (meEntry?.avgScorePercent ?? 0),
      best_score_percent_v2: meEntry?.best_score_percent_v2 ?? (meEntry?.bestScorePercent ?? 0),
      fair_score_v2: meEntry?.fair_score_v2 ?? (meEntry?.fairScore ?? 0),
      activity_score_v2: meEntry?.activity_score_v2 ?? (meEntry?.activityScore ?? 0),
      state_version_v2: meEntry?.state_version_v2 ?? 1,
      updated_at_ms: meEntry?.updated_at_ms ?? Date.now(),
      badge: meEntry?.badge ?? null,
      totalStudents: leaderboard.length,
    },
    recentEvents,
    rules: COMPETITION_RULES,
    generatedAt: new Date().toISOString(),
    diagnostics: { hasError: false, source: 'sqlite', errors: [] },
  };
}

function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const { user, needsPassportRestore, sessionRevoked } = getAuthenticatedUserWithMeta(req);
  if (!user) {
    res.status(401).json({
      error: sessionRevoked
        ? 'Your account session was ended or removed by an administrator.'
        : 'Authentication required. Please log in.',
      ...(sessionRevoked ? { sessionRevoked: true, reason: 'account_deleted' } : {}),
      ...(needsPassportRestore && !sessionRevoked
        ? { needsPassportRestore: true, dbEmpty: getRealUserCount() === 0 }
        : {}),
    });
    return;
  }
  req.user = user;
  next();
}

function requireTeacher(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const { user, needsPassportRestore, sessionRevoked } = getAuthenticatedUserWithMeta(req);
  if (!user) {
    res.status(401).json({
      error: sessionRevoked
        ? 'Your account session was ended or removed by an administrator.'
        : 'Authentication required.',
      ...(sessionRevoked ? { sessionRevoked: true, reason: 'account_deleted' } : {}),
      ...(needsPassportRestore && !sessionRevoked
        ? { needsPassportRestore: true, dbEmpty: getRealUserCount() === 0 }
        : {}),
    });
    return;
  }
  if (user.role !== 'teacher' && !user.isAdmin) {
    res.status(403).json({ error: 'Administrator or teacher permissions required.' });
    return;
  }
  req.user = user;
  next();
}

function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const { user, needsPassportRestore, sessionRevoked } = getAuthenticatedUserWithMeta(req);
  if (!user) {
    res.status(401).json({
      error: sessionRevoked
        ? 'Your account session was ended or removed by an administrator.'
        : 'Authentication required.',
      ...(sessionRevoked ? { sessionRevoked: true, reason: 'account_deleted' } : {}),
      ...(needsPassportRestore && !sessionRevoked
        ? { needsPassportRestore: true, dbEmpty: getRealUserCount() === 0 }
        : {}),
    });
    return;
  }
  const isMainAdmin = user.email.trim().toLowerCase() === TEACHER_EMAIL.toLowerCase();
  if (!user.isAdmin && !isMainAdmin) {
    res.status(403).json({ error: 'Administrator privileges required.' });
    return;
  }
  req.user = user;
  next();
}

async function requirePushAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const { user, needsPassportRestore, sessionRevoked } = getAuthenticatedUserWithMeta(req);
  if (user) {
    req.user = user;
    next();
    return;
  }

  const fbTokenRaw = req.headers['x-firebase-id-token'];
  const fbToken = typeof fbTokenRaw === 'string' ? fbTokenRaw.trim() : '';
  if (fbToken) {
    try {
      const verified = await verifyFirebaseIdToken(fbToken);
      const emailLower = verified.email.trim().toLowerCase();
      if (getAccountDeletedAtMs(emailLower) !== null) {
        res.status(401).json({
          error: 'Your account session was ended or removed by an administrator.',
          sessionRevoked: true,
          reason: 'account_deleted',
        });
        return;
      }

      const row = db
        .prepare(`SELECT ${USER_SELECT_COLS}, password_hash FROM users WHERE LOWER(email) = LOWER(?)`)
        .get(emailLower) as (DbUserRow & { password_hash: string }) | undefined;

      if (row && row.password_hash !== BOOTSTRAP_PENDING_HASH) {
        req.user = serializeAuthUser(row);
        next();
        return;
      }
    } catch {
      // Fall through to standard 401 response
    }
  }

  res.status(401).json({
    error: sessionRevoked
      ? 'Your account session was ended or removed by an administrator.'
      : 'Authentication required. Please log in.',
    ...(sessionRevoked ? { sessionRevoked: true, reason: 'account_deleted' } : {}),
    ...(needsPassportRestore && !sessionRevoked
      ? { needsPassportRestore: true, dbEmpty: getRealUserCount() === 0 }
      : {}),
  });
}

function notifyAllStudents(params: {
  title: string;
  body: string;
  pushBody?: string;
  category: 'announcement' | 'question' | 'chapter' | 'material';
  linkTab: string;
  linkUrl?: string;
  tag?: string;
  icon?: string;
  createdAtMs?: number;
  data?: Record<string, unknown>;
  excludeUserId?: number;
  includeTeachers?: boolean;
  localizedFactory?: LocalizedPushFactory;
}): void {
  const createdAtMs = params.createdAtMs || Date.now();
  const recipients = (
    params.includeTeachers
      ? db
          .prepare('SELECT id FROM users WHERE id != ?')
          .all(params.excludeUserId ?? -1)
      : db
          .prepare(
            "SELECT id FROM users WHERE COALESCE(is_admin, 0) = 0 AND LOWER(TRIM(COALESCE(role, 'student'))) = 'student' AND id != ?"
          )
          .all(params.excludeUserId ?? -1)
  ) as Array<{ id: number }>;

  const insertNotif = db.prepare(
    `INSERT INTO notifications (user_id, title, body, category, link_tab)
     VALUES (?, ?, ?, ?, ?)`
  );

  const tx = db.transaction(() => {
    for (const st of recipients) {
      insertNotif.run(st.id, params.title, params.body, params.category, params.linkTab);
    }
  });
  tx();

  const url = params.linkUrl || `/?tab=${encodeURIComponent(params.linkTab)}`;
  const tag = params.tag || `grade9hub-${params.category}-${createdAtMs}`;
  const icon = sanitizePushIconUrl(params.icon);
  const compactPushBody = params.pushBody ?? params.body.slice(0, 200);
  const fullPushBody = params.body;
  const baseData = {
    ...(params.data || {}),
    category: params.category,
    createdAtMs,
  };

  void sendPushToAllStudents(
    params.localizedFactory
      ? (lang) => {
          const item = params.localizedFactory!(lang);
          return {
            ...item,
            fullBody: item.fullBody || fullPushBody,
            createdAtMs: item.createdAtMs || createdAtMs,
            data: {
              ...baseData,
              ...(item.data || {}),
            },
          };
        }
      : {
          title: params.title,
          body: compactPushBody,
          fullBody: fullPushBody,
          url,
          tab: params.linkTab,
          tag,
          icon,
          createdAtMs,
          data: baseData,
        },
    {
      excludeUserId: params.excludeUserId,
      includeTeachers: params.includeTeachers,
    }
  );
}

function notifySingleUser(params: {
  userId: number;
  title: string;
  body: string;
  pushBody?: string;
  category: 'announcement' | 'question' | 'chapter' | 'material' | 'reply';
  linkTab: string;
  linkUrl?: string;
  tag?: string;
  icon?: string;
  createdAtMs?: number;
  data?: Record<string, unknown>;
  localizedFactory?: LocalizedPushFactory;
}): void {
  const createdAtMs = params.createdAtMs || Date.now();
  const insertRes = db
    .prepare(
      `INSERT INTO notifications (user_id, title, body, category, link_tab)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(params.userId, params.title, params.body, params.category, params.linkTab);
  const notificationId = Number(insertRes.lastInsertRowid) || undefined;

  const url = params.linkUrl || `/?tab=${encodeURIComponent(params.linkTab)}`;
  const tag =
    params.tag ||
    (notificationId
      ? `grade9hub-notif-${notificationId}`
      : `grade9hub-${params.category}-${createdAtMs}`);
  const icon = sanitizePushIconUrl(params.icon);
  const compactPushBody = params.pushBody ?? params.body.slice(0, 200);
  const fullPushBody = params.body;
  const baseData = {
    ...(params.data || {}),
    category: params.category,
    createdAtMs,
    ...(notificationId ? { notificationId } : {}),
  };

  void sendPushToUser(
    params.userId,
    params.localizedFactory
      ? (lang) => {
          const item = params.localizedFactory!(lang);
          return {
            ...item,
            fullBody: item.fullBody || fullPushBody,
            createdAtMs: item.createdAtMs || createdAtMs,
            data: {
              ...baseData,
              ...(item.data || {}),
            },
          };
        }
      : {
          title: params.title,
          body: compactPushBody,
          fullBody: fullPushBody,
          url,
          tab: params.linkTab,
          tag,
          icon,
          createdAtMs,
          data: baseData,
        }
  );
}

async function compactAvatarToBase64(rawBuffer: Buffer, mimeType: string): Promise<string> {
  if (mimeType === 'image/svg+xml') {
    throw new Error('SVG files are not allowed for profile pictures. Please upload PNG, JPG, or WebP.');
  }
  const MAX_RAW_BYTES = 130 * 1024; // ~174k chars base64 data URI (safely under Firestore 200k rule)
  try {
    const attempts: Array<{ size: number; quality: number }> = [
      { size: 256, quality: 80 },
      { size: 224, quality: 68 },
      { size: 192, quality: 56 },
      { size: 160, quality: 50 },
    ];
    for (const step of attempts) {
      const compacted = await sharp(rawBuffer)
        .rotate()
        .resize(step.size, step.size, { fit: 'cover', position: 'attention' })
        .webp({ quality: step.quality })
        .toBuffer();
      if (compacted.length <= MAX_RAW_BYTES) {
        return `data:image/webp;base64,${compacted.toString('base64')}`;
      }
    }
    const jpegFallback = await sharp(rawBuffer)
      .rotate()
      .resize(160, 160, { fit: 'cover', position: 'attention' })
      .jpeg({ quality: 65 })
      .toBuffer();
    if (jpegFallback.length <= MAX_RAW_BYTES) {
      return `data:image/jpeg;base64,${jpegFallback.toString('base64')}`;
    }
    throw new Error('Image could not be compressed small enough. Please choose another photo.');
  } catch (err) {
    if (rawBuffer.length <= MAX_RAW_BYTES) {
      return `data:${mimeType};base64,${rawBuffer.toString('base64')}`;
    }
    throw err instanceof Error && err.message.includes('compressed')
      ? err
      : new Error('Could not process this image file. Please try a standard PNG or JPG photo.');
  }
}

async function migrateDiskAvatarsToBase64(): Promise<void> {
  const diskAvatarRows = db
    .prepare("SELECT id, avatar_url FROM users WHERE avatar_url LIKE '/uploads/%'")
    .all() as Array<{ id: number; avatar_url: string }>;

  if (diskAvatarRows.length === 0) return;

  let changed = false;
  for (const row of diskAvatarRows) {
    const filename = path.basename(row.avatar_url);
    const fullPath = path.join(uploadsDir, filename);
    if (fs.existsSync(fullPath)) {
      try {
        const buf = fs.readFileSync(fullPath);
        const ext = path.extname(filename).toLowerCase();
        const mime =
          ext === '.png'
            ? 'image/png'
            : ext === '.webp'
            ? 'image/webp'
            : ext === '.gif'
            ? 'image/gif'
            : 'image/jpeg';
        const dataUri = await compactAvatarToBase64(buf, mime);
        db.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').run(dataUri, row.id);
        changed = true;
        try {
          fs.unlinkSync(fullPath);
        } catch {
          // ignore
        }
      } catch {
        // leave intact or clear if unreadable
      }
    } else {
      // Ephemeral /uploads file was wiped on rebuild; clear broken path so clean initials fallback renders
      db.prepare("UPDATE users SET avatar_url = '' WHERE id = ?").run(row.id);
      changed = true;
    }
  }

  if (changed) {
    checkpointDatabase();
  }
}

async function startServer() {
  await initBackupAndRecovery();
  if (getRealUserCount() === 0) {
    ensureHydratedFromPersistentBackupSync();
  }
  db.prepare("DELETE FROM sessions WHERE julianday(expires_at) < julianday('now')").run();
  seedChapters1To3IfNeeded();
  seedChapter4IfNeeded();
  seedChapter5IfNeeded();
  populateMissingExplanations123();
  populateMissingExplanations4();
  populateMissingExplanations5();
  populateTranslations123();
  populateTranslations4();
  populateTranslations5();
  seedTextbooksIfNeeded();
  seedChapterSectionQaIfNeeded();
  await migrateDiskAvatarsToBase64();
  checkpointDatabase();
  writeRecoverySnapshotSync('startup-ready');

  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: '25mb' }));
  app.use(cookieParser());

  // Allow cross-origin frontend deployments (e.g., grade9hub.vercel.app -> Cloud Run API)
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Remember-Me, X-Firebase-Id-Token, Accept'
      );
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Request-level guard: if SQLite users table is ever empty (e.g. rebuild/URL swap/restart),
  // immediately hydrate from src/data/persistent_backup.json before handling ANY API request.
  app.use('/api', (_req: Request, _res: Response, next: NextFunction) => {
    try {
      if (getRealUserCount() === 0) {
        ensureHydratedFromPersistentBackupSync();
      }
    } catch (err) {
      console.warn('[Recovery Middleware] Hydration check warning:', err);
    }
    next();
  });

  // Keep WAL flushed, recovery snapshot fresh, and admin browser vault synced after any successful mutating API request
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (
      req.path.startsWith('/api/') &&
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) &&
      !req.path.startsWith('/api/admin/backups') &&
      !req.path.startsWith('/api/presence/') &&
      !(req.method === 'DELETE' && req.path.startsWith('/api/admin/users/')) &&
      !(req.method === 'DELETE' && req.path === '/api/profile') &&
      req.path !== '/api/auth/logout'
    ) {
      res.on('finish', () => {
        if (res.statusCode < 400) {
          scheduleAutoRecoverySnapshot('auto-mutation');
          broadcastToAdmins({ type: 'admin:vault_dirty' });
        }
      });
    }
    next();
  });

  // Serve uploaded attachments cleanly with explicit Accept-Ranges & safe MIME headers; never fall through to SPA HTML
  app.use(
    '/uploads',
    express.static(uploadsDir, {
      acceptRanges: true,
      setHeaders: (res, filePath) => {
        const ext = path.extname(filePath).toLowerCase();
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (ext === '.pdf') {
          res.setHeader('Content-Type', 'application/pdf');
        } else if (ext === '.png') {
          res.setHeader('Content-Type', 'image/png');
        } else if (ext === '.jpg' || ext === '.jpeg') {
          res.setHeader('Content-Type', 'image/jpeg');
        } else if (ext === '.webp') {
          res.setHeader('Content-Type', 'image/webp');
        }
      },
    }),
    (_req: Request, res: Response) => {
      res.status(404).end();
    }
  );

  // Download route forcing attachment disposition when requested
  app.get('/api/uploads/download/:filename', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const safeName = path.basename(req.params.filename);
    const fullPath = path.join(uploadsDir, safeName);
    if (!fs.existsSync(fullPath)) {
      res.status(404).json({ error: 'Attachment not found.' });
      return;
    }
    const originalName = typeof req.query.name === 'string' && req.query.name.trim()
      ? path.basename(req.query.name.trim())
      : safeName;
    res.download(fullPath, originalName);
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, smtpConfigured: isSmtpConfigured() });
  });

  // ---------------- AUTHENTICATION ----------------
  app.get('/api/auth/me', (req: AuthenticatedRequest, res: Response) => {
    const tokens = extractSessionTokens(req);
    let activeToken: string | undefined;
    let user: AuthUser | undefined;
    let needsPassportRestore = false;
    let sessionRevoked = false;

    for (const candidate of tokens) {
      const resolved = resolveSessionToken(candidate);
      if (resolved.user) {
        activeToken = candidate;
        user = resolved.user;
        break;
      }
      if (resolved.revoked) {
        sessionRevoked = true;
      }
      if (resolved.needsPassportRestore) {
        needsPassportRestore = true;
      }
    }

    if (!user) {
      res.json({
        user: null,
        dbEmpty: getRealUserCount() === 0,
        needsPassportRestore: needsPassportRestore && !sessionRevoked,
        sessionRevoked,
        ...(sessionRevoked ? { reason: 'account_deleted' } : {}),
      });
      return;
    }

    if (activeToken) {
      const rememberMe = req.headers['x-remember-me'] !== '0';
      const nextExpiry = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
      db.prepare('INSERT OR REPLACE INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(
        activeToken,
        user.id,
        nextExpiry.toISOString()
      );
      setSessionCookie(req, res, activeToken, nextExpiry, rememberMe);
    }

    res.json({
      user,
      sessionToken: activeToken,
      accountPassport: buildAccountPassportForUser(user.id),
    });
  });

  app.post('/api/auth/restore-passport', (req: Request, res: Response) => {
    const sessionToken =
      String(req.body?.sessionToken || '').trim() || extractSessionToken(req) || '';
    const passportToken = String(req.body?.passport || '').trim();

    if (!sessionToken || !passportToken) {
      res.status(400).json({ error: 'Session token and encrypted account passport are required.' });
      return;
    }

    if (isTokenRevoked(sessionToken)) {
      res.status(401).json({ error: 'Session has been logged out.' });
      return;
    }

    const jwtPayload = verifySessionJwt(sessionToken);
    if (!jwtPayload) {
      res.status(401).json({ error: 'Session token is invalid or expired.' });
      return;
    }

    const deletedAtMs = getAccountDeletedAtMs(jwtPayload.email);
    if (deletedAtMs !== null && (!jwtPayload.iat || jwtPayload.iat * 1000 <= deletedAtMs + 1000)) {
      res.status(401).json({
        error: 'This account was deleted by an administrator.',
        sessionRevoked: true,
        reason: 'account_deleted',
      });
      return;
    }

    const passportData = decryptSignedJson<AccountPassportPayload>('user-passport', passportToken);
    if (!passportData || passportData.v !== 1 || !passportData.user?.email) {
      res.status(400).json({ error: 'Encrypted account passport is invalid.' });
      return;
    }

    if (passportData.user.email.trim().toLowerCase() !== jwtPayload.email.trim().toLowerCase()) {
      res.status(403).json({ error: 'Account passport does not match the active session user.' });
      return;
    }

    try {
      const restoredId = restoreUserPassportRecord(passportData);
      const nextExpiry = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
      db.prepare('INSERT OR REPLACE INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(
        sessionToken,
        restoredId,
        nextExpiry.toISOString()
      );
      const rememberMe = req.body?.rememberMe !== false && req.headers['x-remember-me'] !== '0';
      db.prepare("UPDATE users SET last_active_at = datetime('now') WHERE id = ?").run(restoredId);
      setSessionCookie(req, res, sessionToken, nextExpiry, rememberMe);

      const restoredRow = db
        .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?`)
        .get(restoredId) as DbUserRow | undefined;

      if (!restoredRow) {
        res.status(500).json({ error: 'Failed to load restored user account.' });
        return;
      }

      checkpointDatabase();
      writeRecoverySnapshotSync('passport-session-resume');

      res.json({
        ok: true,
        restored: true,
        user: serializeAuthUser(restoredRow),
        sessionToken,
        accountPassport: buildAccountPassportForUser(restoredId),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to restore account passport.';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/auth/register', async (req: Request, res: Response) => {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const confirmPassword =
      req.body?.confirmPassword !== undefined ? String(req.body.confirmPassword) : undefined;
    const birthday = String(req.body?.birthday || '').trim();
    const grade = String(req.body?.grade || '').trim();

    if (name.length < 2) {
      res.status(400).json({ error: 'Please enter your full name (at least 2 characters).' });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }
    if (password.length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters long.' });
      return;
    }
    if (confirmPassword !== undefined && password !== confirmPassword) {
      res.status(400).json({ error: 'Passwords do not match.' });
      return;
    }
    if (birthday && !/^\d{4}-\d{2}-\d{2}$/.test(birthday)) {
      res.status(400).json({ error: 'Please enter a valid birthday date (YYYY-MM-DD).' });
      return;
    }

    const existing = db
      .prepare('SELECT id, password_hash FROM users WHERE LOWER(email) = LOWER(?)')
      .get(email) as { id: number; password_hash: string } | undefined;

    const isMainAdmin = email === TEACHER_EMAIL.toLowerCase();
    const claimingPendingAdmin =
      Boolean(existing) &&
      existing!.password_hash === BOOTSTRAP_PENDING_HASH &&
      isMainAdmin;

    if (!isMainAdmin && !claimingPendingAdmin && !getAppSettings().allowStudentRegistration) {
      res.status(403).json({
        error: 'New student registration is currently paused by the administrator.',
      });
      return;
    }

    if (existing && !claimingPendingAdmin) {
      res.status(409).json({ error: 'An account with this email already exists. Please log in.' });
      return;
    }

    const role: 'student' | 'teacher' = isMainAdmin ? 'teacher' : 'student';
    const isAdminFlag = isMainAdmin ? 1 : 0;

    const passwordHash = await bcrypt.hash(password, 10);
    const bio =
      role === 'teacher'
        ? 'Science Teacher | Web Developer passionate about Grade 9 science education and building interactive educational tools.'
        : '';

    let userId: number;
    if (claimingPendingAdmin && existing) {
      db.prepare(
        `UPDATE users
         SET name = ?, password_hash = ?, role = 'teacher', is_admin = 1, grade = ?, bio = ?, birthday = ?,
             last_login_at = datetime('now'), last_active_at = datetime('now')
         WHERE id = ?`
      ).run(name, passwordHash, grade, bio, birthday, existing.id);
      userId = existing.id;
    } else {
      const result = db
        .prepare(
          `INSERT INTO users (name, email, password_hash, role, is_admin, grade, bio, birthday)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(name, email, passwordHash, role, isAdminFlag, grade, bio, birthday);
      userId = Number(result.lastInsertRowid);
      db.prepare(
        "UPDATE users SET last_login_at = datetime('now'), last_active_at = datetime('now') WHERE id = ?"
      ).run(userId);
    }

    ensureMainAdminPermissions();
    logStudentActivity(
      userId,
      'register',
      role === 'teacher' ? 'Registered administrator account' : 'Created student account',
      'user',
      userId
    );
    const createdRow = db
      .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?`)
      .get(userId) as DbUserRow;
    const user = serializeAuthUser(createdRow);

    // Create a welcome notification for newly registered student
    if (role === 'student') {
      db.prepare(
        `INSERT INTO notifications (user_id, title, body, category, link_tab)
         VALUES (?, ?, ?, 'announcement', 'home')`
      ).run(
        userId,
        'Welcome to Grade 9 Hub',
        'Your account is ready. Explore the 11 chapters, General Questions, Student Community, Ask Your Teacher, and Science AI Studio.'
      );
    }

    clearAccountDeleted(email);
    const { token, expiresAt } = createSessionForUser(userId);
    setSessionCookie(req, res, token, expiresAt);
    checkpointDatabase();
    writeRecoverySnapshotSync('user-register');
    broadcastAdminDashboard();
    broadcastToAdmins({ type: 'admin:users_updated' });
    broadcastToAllUsers({ type: 'community:presence', payload: { userId, online: true } });
    broadcastToAllUsers({ type: 'leaderboard:update', payload: { userId } });
    broadcastToAdmins({ type: 'admin:vault_dirty', payload: { reason: 'user-register' } });

    res.status(201).json({
      user,
      sessionToken: token,
      accountPassport: buildAccountPassportForUser(userId),
      isNewAccount: true,
      firebaseLinked: false,
    });
  });

  app.post('/api/auth/login', async (req: Request, res: Response) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const clientPassportToken =
      typeof req.body?.passport === 'string' ? req.body.passport.trim() : '';

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }

    const currentSettings = getAppSettings();
    const isMainAdminEmail = email === TEACHER_EMAIL.toLowerCase();
    if (currentSettings.authProviders?.emailPassword === false && !isMainAdminEmail) {
      res.status(403).json({
        error: 'Email and password sign-in is currently disabled.',
        providerDisabled: true,
        provider: 'emailPassword',
      });
      return;
    }

    // Never auto-recreate or restore a deleted non-admin account from backup.
    if (!isMainAdminEmail && getAccountDeletedAtMs(email) !== null) {
      res.status(403).json({
        error: 'This account has been deleted or disabled by an administrator.',
        accountRevoked: true,
        reason: 'account_deleted',
      });
      return;
    }

    let row = db
      .prepare(
        `SELECT ${USER_SELECT_COLS}, password_hash FROM users WHERE LOWER(email) = LOWER(?)`
      )
      .get(email) as (DbUserRow & { password_hash: string }) | undefined;

    if (!row || row.password_hash === BOOTSTRAP_PENDING_HASH) {
      // First check tracked server-side persistent backup (survives URL changes & container rebuilds)
      if (restoreMissingUserFromPersistentBackupSync(email)) {
        row = db
          .prepare(
            `SELECT ${USER_SELECT_COLS}, password_hash FROM users WHERE LOWER(email) = LOWER(?)`
          )
          .get(email) as (DbUserRow & { password_hash: string }) | undefined;
      }
    }

    const isPrivilegedAccount =
      isMainAdminEmail || Boolean(row && (row.role === 'teacher' || row.is_admin));

    let isNewAccount = false;
    if (isPrivilegedAccount) {
      if (!row || row.password_hash === BOOTSTRAP_PENDING_HASH) {
        // Universal client-side auto-recovery: if server DB lost this account across a container reset,
        // decrypt & verify the user's server-signed encrypted passport and bcrypt password hash before restoring!
        let restoredViaPassport = false;
        if (clientPassportToken) {
          const passportData = decryptSignedJson<AccountPassportPayload>(
            'user-passport',
            clientPassportToken
          );
          if (
            passportData &&
            passportData.v === 1 &&
            passportData.user?.email?.trim().toLowerCase() === email &&
            passportData.user.password_hash &&
            passportData.user.password_hash !== BOOTSTRAP_PENDING_HASH
          ) {
            const passportPasswordOk = await bcrypt.compare(
              password,
              passportData.user.password_hash
            );
            if (passportPasswordOk) {
              restoreUserPassportRecord(passportData);
              row = db
                .prepare(
                  `SELECT ${USER_SELECT_COLS}, password_hash FROM users WHERE LOWER(email) = LOWER(?)`
                )
                .get(email) as (DbUserRow & { password_hash: string }) | undefined;
              restoredViaPassport = Boolean(row && row.password_hash !== BOOTSTRAP_PENDING_HASH);
            }
          }
        }

        if (!restoredViaPassport) {
          const dbEmpty = getRealUserCount() === 0;
          res.status(401).json({
            error: 'Invalid email or password.',
            dbEmpty,
            bootstrapPending: row?.password_hash === BOOTSTRAP_PENDING_HASH,
          });
          return;
        }
      } else if (row.password_hash.startsWith('!FIREBASE_GOOGLE_LINKED!')) {
        res.status(401).json({
          error:
            'This account uses Google Sign-In. Please click "Continue with Google" above or use Forgot Password to set an email password.',
          dbEmpty: false,
          googleLinkedOnly: true,
        });
        return;
      } else {
        const matches = await bcrypt.compare(password, row.password_hash);
        if (!matches) {
          res.status(401).json({ error: 'Invalid email or password.', dbEmpty: false });
          return;
        }
      }
    } else if (!row || row.password_hash === BOOTSTRAP_PENDING_HASH) {
      isNewAccount = true;
      // Instant student login: automatically initialize/create a student account on the fly
      const localPart = email.split('@')[0] || '';
      const cleanedName = localPart
        .replace(/[._-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .split(' ')
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(' ')
        .slice(0, 48);
      const derivedName = cleanedName.length >= 2 ? cleanedName : 'Grade 9 Student';
      const passwordHash = await bcrypt.hash(password, 10);

      let userId: number;
      if (row && row.password_hash === BOOTSTRAP_PENDING_HASH) {
        db.prepare(
          `UPDATE users
           SET name = CASE WHEN LENGTH(TRIM(name)) >= 2 THEN name ELSE ? END,
               password_hash = ?,
               role = 'student',
               is_admin = 0,
               last_login_at = datetime('now'),
               last_active_at = datetime('now')
           WHERE id = ?`
        ).run(derivedName, passwordHash, row.id);
        userId = row.id;
      } else {
        const result = db
          .prepare(
            `INSERT INTO users (name, email, password_hash, role, is_admin, grade, bio, birthday)
             VALUES (?, ?, ?, 'student', 0, 'Grade 9', '', '')`
          )
          .run(derivedName, email, passwordHash);
        userId = Number(result.lastInsertRowid);
        db.prepare(
          `INSERT INTO notifications (user_id, title, body, category, link_tab)
           VALUES (?, ?, ?, 'announcement', 'home')`
        ).run(
          userId,
          'Welcome to Grade 9 Hub',
          'Your account is ready. Explore the 11 chapters, General Questions, Student Community, Ask Your Teacher, and Science AI Studio.'
        );
        logStudentActivity(userId, 'register', 'Created student account', 'user', userId);
      }

      row = db
        .prepare(
          `SELECT ${USER_SELECT_COLS}, password_hash FROM users WHERE id = ?`
        )
        .get(userId) as (DbUserRow & { password_hash: string }) | undefined;
    }

    if (!row) {
      res.status(500).json({ error: 'Unable to initialize student session.' });
      return;
    }

    if (
      row.email.toLowerCase() === TEACHER_EMAIL.toLowerCase() &&
      (row.role !== 'teacher' || !row.is_admin)
    ) {
      db.prepare("UPDATE users SET role = 'teacher', is_admin = 1 WHERE id = ?").run(row.id);
      row.role = 'teacher';
      row.is_admin = 1;
    }

    clearAccountDeleted(email);
    const rememberMe = req.body?.rememberMe !== false && req.headers['x-remember-me'] !== '0';
    const { token, expiresAt } = createSessionForUser(row.id);
    setSessionCookie(req, res, token, expiresAt, rememberMe);
    db.prepare("UPDATE users SET last_login_at = datetime('now'), last_active_at = datetime('now') WHERE id = ?").run(
      row.id
    );
    logStudentActivity(row.id, 'login', 'Signed in to Grade 9 Hub', 'user', row.id);
    const freshRow = db
      .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?`)
      .get(row.id) as DbUserRow;
    checkpointDatabase();
    writeRecoverySnapshotSync('user-login');
    broadcastAdminDashboard();
    broadcastToAdmins({ type: 'admin:users_updated' });
    broadcastToAllUsers({ type: 'community:presence', payload: { userId: row.id, online: true } });
    broadcastToAllUsers({ type: 'leaderboard:update', payload: { userId: row.id } });
    broadcastToAdmins({ type: 'admin:vault_dirty', payload: { reason: 'user-login' } });

    const compTotal = getUserCompetitionTotal(row.id);
    const compBreakdown = db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN event_type IN ('correct_answer', 'quiz_completed') THEN points ELSE 0 END), 0) AS quiz_points,
                COALESCE(SUM(CASE WHEN event_type = 'curriculum_activity' THEN points ELSE 0 END), 0) AS activity_points
         FROM competition_point_events WHERE user_id = ?`
      )
      .get(row.id) as { quiz_points: number; activity_points: number } | undefined;
    const quizStatsRow = db
      .prepare(
        `SELECT COALESCE(COUNT(*), 0) AS quizzes,
                COALESCE(SUM(correct_count), 0) AS correct,
                COALESCE(SUM(total_questions), 0) AS answered,
                ROUND(COALESCE(AVG(score_percent), 0), 1) AS avg_score,
                ROUND(COALESCE(MAX(score_percent), 0), 1) AS best_score
         FROM quiz_attempts WHERE user_id = ?`
      )
      .get(row.id) as
      | { quizzes: number; correct: number; answered: number; avg_score: number; best_score: number }
      | undefined;

    const fbLinkedRow = db
      .prepare('SELECT firebase_uid FROM users WHERE id = ?')
      .get(row.id) as { firebase_uid?: string } | undefined;

    res.json({
      user: serializeAuthUser(freshRow),
      sessionToken: token,
      accountPassport: buildAccountPassportForUser(row.id),
      isNewAccount,
      firebaseLinked: Boolean((fbLinkedRow?.firebase_uid || '').trim()),
      stats: {
        totalPoints: compTotal,
        quizPoints: Number(compBreakdown?.quiz_points || 0),
        activityPoints: Number(compBreakdown?.activity_points || 0),
        quizzesCompleted: Number(quizStatsRow?.quizzes || 0),
        correctAnswers: Number(quizStatsRow?.correct || 0),
        questionsAnswered: Number(quizStatsRow?.answered || 0),
        avgScorePercent: Number(quizStatsRow?.avg_score || 0),
        bestScorePercent: Number(quizStatsRow?.best_score || 0),
      },
    });
  });

  app.post('/api/auth/firebase-login', async (req: Request, res: Response) => {
    const idToken = String(req.body?.idToken || '').trim();
    const cloudProfile = (req.body?.cloudProfile || null) as {
      name?: string;
      grade?: string;
      bio?: string;
      birthday?: string;
      avatarUrl?: string;
      notificationsEnabled?: boolean;
      notifPromptStatus?: string;
      totalPoints?: number;
    } | null;
    const cloudAttempts = Array.isArray(req.body?.cloudAttempts)
      ? (req.body.cloudAttempts as Array<{
          mode?: string;
          chapterNumber?: number | null;
          totalQuestions?: number;
          correctCount?: number;
          scorePercent?: number;
          pointsAwarded?: number;
        }>)
      : [];

    if (!idToken) {
      res.status(400).json({ error: 'Firebase ID token is required.' });
      return;
    }

    let identity;
    try {
      identity = await verifyFirebaseIdToken(idToken);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to verify social sign-in token.';
      res.status(401).json({ error: msg });
      return;
    }

    const email = identity.email.trim().toLowerCase();
    const isMainAdmin = identity.emailVerified && email === TEACHER_EMAIL.toLowerCase();
    const safeRole: 'student' | 'teacher' = isMainAdmin ? 'teacher' : 'student';
    const isAdminFlag = isMainAdmin ? 1 : 0;

    if (!identity.emailVerified && email === TEACHER_EMAIL.toLowerCase()) {
      res.status(401).json({ error: 'Verified email is required to access this administrator account.' });
      return;
    }

    const currentSettings = getAppSettings();
    if (
      identity.provider === 'google.com' &&
      currentSettings.authProviders?.google === false &&
      !isMainAdmin
    ) {
      res.status(403).json({
        error: 'Google sign-in is currently disabled.',
        providerDisabled: true,
        provider: 'google',
      });
      return;
    }

    if (identity.provider === 'facebook.com' && !isMainAdmin) {
      res.status(403).json({
        error: 'Facebook sign-in is disabled. Please sign in with Google or Email & Password.',
        providerDisabled: true,
        provider: 'facebook',
      });
      return;
    }

    // Prevent deleted accounts from being restored from backup or silently recreated via Google sign-in.
    if (!isMainAdmin && getAccountDeletedAtMs(email) !== null) {
      res.status(403).json({
        error: 'This account has been deleted or disabled by an administrator.',
        accountRevoked: true,
        reason: 'account_deleted',
      });
      return;
    }

    let row = db
      .prepare(`SELECT ${USER_SELECT_COLS}, password_hash FROM users WHERE LOWER(email) = LOWER(?)`)
      .get(email) as (DbUserRow & { password_hash: string }) | undefined;

    if (!row || row.password_hash === BOOTSTRAP_PENDING_HASH) {
      restoreMissingUserFromPersistentBackupSync(email);
      row = db
        .prepare(`SELECT ${USER_SELECT_COLS}, password_hash FROM users WHERE LOWER(email) = LOWER(?)`)
        .get(email) as (DbUserRow & { password_hash: string }) | undefined;
    }

    if (row && !identity.emailVerified && (row.is_admin || row.role === 'teacher')) {
      res.status(401).json({ error: 'Verified email is required to access this teacher account.' });
      return;
    }

    const preferredName =
      String(
        cloudProfile?.name ||
          identity.name ||
          (isMainAdmin ? 'Mr. Kasrawan' : email.split('@')[0])
      )
        .trim()
        .slice(0, 120) || 'Grade 9 User';
    const cloudAvatar = String(cloudProfile?.avatarUrl || '').trim();
    const fallbackBio = isMainAdmin
      ? 'Science Teacher | Web Developer passionate about Grade 9 science education and building interactive educational tools.'
      : '';

    let userId: number;
    if (!row) {
      const markerHash = `!FIREBASE_GOOGLE_LINKED!${crypto.randomUUID()}`;
      const inserted = db
        .prepare(
          `INSERT INTO users (
             name, email, password_hash, role, is_admin, grade, bio, birthday, avatar_url,
             notif_prompt_status, notifications_enabled, last_login_at, last_active_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`
        )
        .run(
          preferredName,
          email,
          markerHash,
          safeRole,
          isAdminFlag,
          String(cloudProfile?.grade || '').slice(0, 40),
          String(cloudProfile?.bio || fallbackBio).slice(0, 500),
          String(cloudProfile?.birthday || '').slice(0, 20),
          cloudAvatar.startsWith('data:image/') ? cloudAvatar : '',
          cloudProfile?.notifPromptStatus === 'allowed' || cloudProfile?.notifPromptStatus === 'denied'
            ? cloudProfile.notifPromptStatus
            : '',
          cloudProfile?.notificationsEnabled === false ? 0 : 1
        );
      userId = Number(inserted.lastInsertRowid);
      logStudentActivity(
        userId,
        'register',
        isMainAdmin
          ? 'Signed in as administrator with Google'
          : 'Created student account with Google',
        'user',
        userId
      );
      if (safeRole === 'student') {
        db.prepare(
          `INSERT INTO notifications (user_id, title, body, category, link_tab)
           VALUES (?, ?, ?, 'announcement', 'home')`
        ).run(
          userId,
          'Welcome to Grade 9 Hub',
          'Your Google account is ready. Your progress and account are safely backed up across updates.'
        );
      }
    } else if (row.password_hash === BOOTSTRAP_PENDING_HASH) {
      const markerHash = `!FIREBASE_GOOGLE_LINKED!${crypto.randomUUID()}`;
      db.prepare(
        `UPDATE users
         SET name = ?, password_hash = ?, role = ?, is_admin = ?,
             grade = COALESCE(NULLIF(?, ''), grade),
             bio = COALESCE(NULLIF(?, ''), bio),
             birthday = COALESCE(NULLIF(?, ''), birthday),
             avatar_url = CASE WHEN ? != '' AND avatar_url = '' THEN ? ELSE avatar_url END,
             last_login_at = datetime('now'), last_active_at = datetime('now')
         WHERE id = ?`
      ).run(
        preferredName,
        markerHash,
        safeRole,
        isAdminFlag,
        String(cloudProfile?.grade || '').slice(0, 40),
        String(cloudProfile?.bio || fallbackBio).slice(0, 500),
        String(cloudProfile?.birthday || '').slice(0, 20),
        cloudAvatar.startsWith('data:image/') ? cloudAvatar : '',
        cloudAvatar.startsWith('data:image/') ? cloudAvatar : '',
        row.id
      );
      userId = row.id;
    } else {
      userId = row.id;
      const nextAvatar =
        cloudAvatar.startsWith('data:image/') && (!row.avatar_url || row.avatar_url.startsWith('/uploads/'))
          ? cloudAvatar
          : row.avatar_url || '';
      db.prepare(
        `UPDATE users
         SET role = ?, is_admin = ?,
             avatar_url = ?,
             grade = COALESCE(NULLIF(grade, ''), ?),
             bio = COALESCE(NULLIF(bio, ''), ?),
             birthday = COALESCE(NULLIF(birthday, ''), ?),
             last_login_at = datetime('now'), last_active_at = datetime('now')
         WHERE id = ?`
      ).run(
        isMainAdmin ? 'teacher' : row.role,
        isMainAdmin ? 1 : row.is_admin ? 1 : 0,
        nextAvatar,
        String(cloudProfile?.grade || '').slice(0, 40),
        String(cloudProfile?.bio || '').slice(0, 500),
        String(cloudProfile?.birthday || '').slice(0, 20),
        userId
      );
      logStudentActivity(userId, 'login', 'Signed in via Google', 'user', userId);
    }

    // Merge cloud competition points if SQLite has fewer points (e.g., after container rebuild)
    const cloudPoints = Math.max(0, Math.round(Number(cloudProfile?.totalPoints || 0)));
    const currentPoints = getUserCompetitionTotal(userId);
    if (!isMainAdmin && cloudPoints > currentPoints) {
      const diff = cloudPoints - currentPoints;
      db.prepare(
        `INSERT OR IGNORE INTO competition_point_events
           (user_id, event_key, event_type, points, chapter_number, details)
         VALUES (?, ?, 'curriculum_activity', ?, NULL, 'Restored from Firebase Cloud')`
      ).run(userId, `cloud-restore-${userId}-${cloudPoints}`, diff);
    }

    if (cloudAttempts.length > 0) {
      const existingCountRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM quiz_attempts WHERE user_id = ?')
        .get(userId) as { cnt: number };
      if ((existingCountRow?.cnt || 0) === 0) {
        const insertAttempt = db.prepare(
          `INSERT INTO quiz_attempts (user_id, mode, chapter_number, total_questions, correct_count, score_percent, answers_json)
           VALUES (?, ?, ?, ?, ?, ?, '{}')`
        );
        for (const a of cloudAttempts.slice(0, 100)) {
          const mode =
            a.mode === 'all_chapters' || a.mode === 'general' ? a.mode : 'chapter';
          const chNum =
            a.chapterNumber && a.chapterNumber >= 1 && a.chapterNumber <= 11
              ? Number(a.chapterNumber)
              : null;
          insertAttempt.run(
            userId,
            mode,
            chNum,
            Number(a.totalQuestions || 0),
            Number(a.correctCount || 0),
            Number(a.scorePercent || 0)
          );
        }
      }
    }

    clearAccountDeleted(email);
    const rememberMe = req.body?.rememberMe !== false && req.headers['x-remember-me'] !== '0';
    ensureMainAdminPermissions();
    const { token, expiresAt } = createSessionForUser(userId);
    setSessionCookie(req, res, token, expiresAt, rememberMe);
    if (identity.uid) {
      db.prepare('UPDATE users SET firebase_uid = ? WHERE id = ?').run(
        String(identity.uid).slice(0, 128),
        userId
      );
    }
    const freshRow = db
      .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?`)
      .get(userId) as DbUserRow;
    checkpointDatabase();
    writeRecoverySnapshotSync('firebase-google-login');
    broadcastAdminDashboard();
    broadcastToAdmins({ type: 'admin:users_updated' });
    broadcastToAllUsers({ type: 'community:presence', payload: { userId, online: true } });
    broadcastToAllUsers({ type: 'leaderboard:update', payload: { userId } });
    broadcastToAdmins({ type: 'admin:vault_dirty', payload: { reason: 'firebase-google-login' } });

    const compTotal = getUserCompetitionTotal(userId);
    const compBreakdown = db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN event_type IN ('correct_answer', 'quiz_completed') THEN points ELSE 0 END), 0) AS quiz_points,
                COALESCE(SUM(CASE WHEN event_type = 'curriculum_activity' THEN points ELSE 0 END), 0) AS activity_points
         FROM competition_point_events WHERE user_id = ?`
      )
      .get(userId) as { quiz_points: number; activity_points: number } | undefined;
    const quizStatsRow = db
      .prepare(
        `SELECT COALESCE(COUNT(*), 0) AS quizzes,
                COALESCE(SUM(correct_count), 0) AS correct,
                COALESCE(SUM(total_questions), 0) AS answered,
                ROUND(COALESCE(AVG(score_percent), 0), 1) AS avg_score,
                ROUND(COALESCE(MAX(score_percent), 0), 1) AS best_score
         FROM quiz_attempts WHERE user_id = ?`
      )
      .get(userId) as
      | { quizzes: number; correct: number; answered: number; avg_score: number; best_score: number }
      | undefined;

    res.json({
      user: serializeAuthUser(freshRow),
      sessionToken: token,
      accountPassport: buildAccountPassportForUser(userId),
      stats: {
        totalPoints: compTotal,
        quizPoints: Number(compBreakdown?.quiz_points || 0),
        activityPoints: Number(compBreakdown?.activity_points || 0),
        quizzesCompleted: Number(quizStatsRow?.quizzes || 0),
        correctAnswers: Number(quizStatsRow?.correct || 0),
        questionsAnswered: Number(quizStatsRow?.answered || 0),
        avgScorePercent: Number(quizStatsRow?.avg_score || 0),
        bestScorePercent: Number(quizStatsRow?.best_score || 0),
      },
    });
  });

  app.post('/api/auth/link-firebase', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const uid = String(req.body?.uid || '').trim();
    if (!req.user || !/^[a-zA-Z0-9_-]{1,128}$/.test(uid)) {
      res.status(400).json({ error: 'Valid Firebase UID is required.' });
      return;
    }
    db.prepare('UPDATE users SET firebase_uid = ? WHERE id = ?').run(uid, req.user.id);
    res.json({ ok: true });
  });

  app.post('/api/admin/cloud-sync', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const incomingAccounts = Array.isArray(req.body?.cloudAccounts)
      ? (req.body.cloudAccounts as Array<{
          email?: string;
          name?: string;
          role?: string;
          isAdmin?: boolean;
          passwordHash?: string;
          grade?: string;
          bio?: string;
          birthday?: string;
          avatarUrl?: string;
          notifPromptStatus?: string;
          notificationsEnabled?: boolean;
          createdAtIso?: string;
        }>)
      : [];

    const incomingCloudUsers = Array.isArray(req.body?.cloudUsers)
      ? (req.body.cloudUsers as Array<{
          uid?: string;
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
          totalPoints?: number;
          quizPoints?: number;
          activityPoints?: number;
          quizzesCompleted?: number;
          correctAnswers?: number;
          questionsAnswered?: number;
          avgScorePercent?: number;
          bestScorePercent?: number;
          lastLoginAt?: string;
          lastActiveAt?: string;
          createdAtIso?: string;
        }>)
      : [];

    let restoredCount = 0;
    const tx = db.transaction(() => {
      for (const acct of incomingAccounts) {
        const email = String(acct.email || '').trim().toLowerCase();
        const pwHash = String(acct.passwordHash || '').trim();
        if (!email || !pwHash || pwHash === BOOTSTRAP_PENDING_HASH) continue;

        const deletedAtMs = getAccountDeletedAtMs(email);
        const createdMs = acct.createdAtIso ? Date.parse(acct.createdAtIso) : 0;
        if (deletedAtMs !== null && (!Number.isFinite(createdMs) || createdMs <= deletedAtMs + 1000)) {
          continue;
        }

        const isMain = email === TEACHER_EMAIL.toLowerCase();
        const safeRole: 'student' | 'teacher' = isMain
          ? 'teacher'
          : acct.role === 'teacher'
          ? 'teacher'
          : 'student';
        const safeAdmin = isMain ? 1 : acct.isAdmin ? 1 : 0;

        const existing = db
          .prepare('SELECT id, password_hash, avatar_url FROM users WHERE LOWER(email) = LOWER(?)')
          .get(email) as { id: number; password_hash: string; avatar_url: string } | undefined;

        if (!existing) {
          db.prepare(
            `INSERT INTO users (
               name, email, password_hash, role, is_admin, grade, bio, birthday, avatar_url,
               notif_prompt_status, notifications_enabled, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(NULLIF(?, ''), datetime('now')))`
          ).run(
            String(acct.name || 'Grade 9 Student').slice(0, 120),
            email,
            pwHash,
            safeRole,
            safeAdmin,
            String(acct.grade || '').slice(0, 40),
            String(acct.bio || '').slice(0, 500),
            String(acct.birthday || '').slice(0, 20),
            String(acct.avatarUrl || ''),
            acct.notifPromptStatus === 'allowed' || acct.notifPromptStatus === 'denied'
              ? acct.notifPromptStatus
              : '',
            acct.notificationsEnabled === false ? 0 : 1,
            String(acct.createdAtIso || '').slice(0, 64)
          );
          restoredCount += 1;
        } else if (existing.password_hash === BOOTSTRAP_PENDING_HASH) {
          db.prepare(
            `UPDATE users
             SET name = ?, password_hash = ?, role = ?, is_admin = ?, grade = ?, bio = ?,
                 birthday = ?, avatar_url = ?
             WHERE id = ?`
          ).run(
            String(acct.name || 'Mr. Kasrawan').slice(0, 120),
            pwHash,
            safeRole,
            safeAdmin,
            String(acct.grade || '').slice(0, 40),
            String(acct.bio || '').slice(0, 500),
            String(acct.birthday || '').slice(0, 20),
            String(acct.avatarUrl || ''),
            existing.id
          );
          restoredCount += 1;
        } else {
          const cloudAvatar = String(acct.avatarUrl || '');
          if (
            cloudAvatar.startsWith('data:image/') &&
            (!existing.avatar_url || existing.avatar_url.startsWith('/uploads/'))
          ) {
            db.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').run(cloudAvatar, existing.id);
          }
        }
      }

      for (const cu of incomingCloudUsers) {
        const email = String(cu.email || '').trim().toLowerCase();
        if (!email) continue;

        const deletedAtMs = getAccountDeletedAtMs(email);
        const createdMs = cu.createdAtIso ? Date.parse(cu.createdAtIso) : 0;
        if (deletedAtMs !== null && (!Number.isFinite(createdMs) || createdMs <= deletedAtMs + 1000)) {
          continue;
        }

        const isMain = email === TEACHER_EMAIL.toLowerCase();
        const safeRole: 'student' | 'teacher' = isMain
          ? 'teacher'
          : cu.role === 'teacher'
          ? 'teacher'
          : 'student';
        const safeAdmin = isMain ? 1 : cu.isAdmin ? 1 : 0;
        const safeName = String(cu.name || (isMain ? 'Mr. Kasrawan' : 'Grade 9 Student')).trim().slice(0, 120) || 'Grade 9 Student';
        const safeAvatar = String(cu.avatarUrl || '').trim();
        const validCloudAvatar = safeAvatar.startsWith('data:image/') ? safeAvatar : '';

        const existing = db
          .prepare('SELECT id, password_hash, avatar_url, last_login_at, last_active_at FROM users WHERE LOWER(email) = LOWER(?)')
          .get(email) as
          | {
              id: number;
              password_hash: string;
              avatar_url: string;
              last_login_at: string;
              last_active_at: string;
            }
          | undefined;

        let userId: number;
        if (!existing) {
          const markerHash = `!FIREBASE_GOOGLE_LINKED!cloudsync_${crypto.randomUUID()}`;
          const inserted = db
            .prepare(
              `INSERT INTO users (
                 name, email, password_hash, role, is_admin, grade, bio, birthday, avatar_url,
                 is_restricted, restriction_reason, last_login_at, last_active_at, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(NULLIF(?, ''), ''), COALESCE(NULLIF(?, ''), ''), COALESCE(NULLIF(?, ''), datetime('now')))`
            )
            .run(
              safeName,
              email,
              markerHash,
              safeRole,
              safeAdmin,
              String(cu.grade || '').slice(0, 40),
              String(cu.bio || '').slice(0, 500),
              String(cu.birthday || '').slice(0, 20),
              validCloudAvatar,
              !isMain && cu.isRestricted ? 1 : 0,
              !isMain && cu.isRestricted ? String(cu.restrictionReason || '').slice(0, 300) : '',
              String(cu.lastLoginAt || '').slice(0, 64),
              String(cu.lastActiveAt || '').slice(0, 64),
              String(cu.createdAtIso || '').slice(0, 64)
            );
          userId = Number(inserted.lastInsertRowid);
          restoredCount += 1;
        } else {
          userId = existing.id;
          if (existing.password_hash === BOOTSTRAP_PENDING_HASH && isMain) {
            db.prepare(
              `UPDATE users
               SET name = ?, password_hash = ?, role = 'teacher', is_admin = 1
               WHERE id = ?`
            ).run(safeName, `!FIREBASE_GOOGLE_LINKED!cloudsync_${crypto.randomUUID()}`, userId);
            restoredCount += 1;
          }
          if (
            validCloudAvatar &&
            (!existing.avatar_url || existing.avatar_url.startsWith('/uploads/'))
          ) {
            db.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').run(validCloudAvatar, userId);
          }
          if (cu.lastActiveAt && (!existing.last_active_at || cu.lastActiveAt > existing.last_active_at)) {
            db.prepare('UPDATE users SET last_active_at = ? WHERE id = ?').run(
              String(cu.lastActiveAt).slice(0, 64),
              userId
            );
          }
          if (cu.lastLoginAt && (!existing.last_login_at || cu.lastLoginAt > existing.last_login_at)) {
            db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(
              String(cu.lastLoginAt).slice(0, 64),
              userId
            );
          }
        }

        // Reconcile cloud stats into SQLite for students when SQLite has missing progress
        if (safeRole === 'student' && !safeAdmin) {
          const cloudTotalPts = Math.max(0, Math.round(Number(cu.totalPoints || 0)));
          const localTotalPts = getUserCompetitionTotal(userId);
          if (cloudTotalPts > localTotalPts) {
            const diff = cloudTotalPts - localTotalPts;
            db.prepare(
              `INSERT OR IGNORE INTO competition_point_events
                 (user_id, event_key, event_type, points, chapter_number, details)
               VALUES (?, ?, 'curriculum_activity', ?, NULL, 'Synced from Firebase Cloud')`
            ).run(userId, `cloud-sync-pts-${userId}-${cloudTotalPts}`, diff);
            restoredCount += 1;
          }

          const cloudQuizzes = Math.max(0, Math.round(Number(cu.quizzesCompleted || 0)));
          const cloudAnswered = Math.max(0, Math.round(Number(cu.questionsAnswered || 0)));
          const cloudCorrect = Math.min(
            cloudAnswered,
            Math.max(0, Math.round(Number(cu.correctAnswers || 0)))
          );
          const localQaCountRow = db
            .prepare('SELECT COUNT(*) AS cnt FROM quiz_attempts WHERE user_id = ?')
            .get(userId) as { cnt: number };
          if (cloudQuizzes > 0 && (localQaCountRow?.cnt || 0) === 0 && cloudAnswered > 0) {
            const avgScore =
              Number(cu.avgScorePercent || 0) ||
              Math.round((cloudCorrect / cloudAnswered) * 1000) / 10;
            db.prepare(
              `INSERT INTO quiz_attempts
                 (user_id, mode, chapter_number, total_questions, correct_count, score_percent, answers_json)
               VALUES (?, 'all_chapters', NULL, ?, ?, ?, '{}')`
            ).run(userId, cloudAnswered, cloudCorrect, avgScore);
            restoredCount += 1;
          }
        }
      }

      ensureMainAdminPermissions();
    });

    tx();
    checkpointDatabase();
    if (restoredCount > 0) {
      writeRecoverySnapshotSync('cloud-accounts-sync');
      broadcastAdminDashboard();
      broadcastToAdmins({ type: 'admin:users_updated' });
      broadcastToAllUsers({ type: 'leaderboard:update', payload: {} });
      broadcastToAllUsers({ type: 'community:presence', payload: {} });
    }

    const allUsers = db
      .prepare(
        `SELECT email, name, role, is_admin, password_hash, grade, bio, birthday, avatar_url,
                notif_prompt_status, notifications_enabled, created_at
         FROM users
         WHERE password_hash != ?
           AND password_hash NOT LIKE '!FIREBASE_GOOGLE_LINKED!%'`
      )
      .all(BOOTSTRAP_PENDING_HASH) as Array<{
      email: string;
      name: string;
      role: 'student' | 'teacher';
      is_admin: number;
      password_hash: string;
      grade: string;
      bio: string;
      birthday: string;
      avatar_url: string;
      notif_prompt_status: string;
      notifications_enabled: number;
      created_at: string;
    }>;

    const studentPerfById = new Map(buildStudentPerformanceList().map((s) => [s.id, s]));
    const allSqlUsers = db
      .prepare(
        `SELECT id, name, email, role, is_admin, grade, bio, birthday, avatar_url,
                is_restricted, restriction_reason, last_login_at, last_active_at, created_at
         FROM users
         WHERE password_hash != ?`
      )
      .all(BOOTSTRAP_PENDING_HASH) as Array<{
      id: number;
      name: string;
      email: string;
      role: 'student' | 'teacher';
      is_admin: number;
      grade: string;
      bio: string;
      birthday: string;
      avatar_url: string;
      is_restricted: number;
      restriction_reason: string;
      last_login_at: string;
      last_active_at: string;
      created_at: string;
    }>;

    const allAccountsSnapshot = allSqlUsers.map((u) => {
      const perf = studentPerfById.get(u.id);
      const isMain = u.email.toLowerCase() === TEACHER_EMAIL.toLowerCase();
      return {
        numericId: u.id,
        email: u.email.trim().toLowerCase(),
        name: u.name,
        role: isMain || u.role === 'teacher' || Boolean(u.is_admin) ? ('teacher' as const) : ('student' as const),
        isAdmin: isMain || Boolean(u.is_admin),
        grade: u.grade || '',
        bio: u.bio || '',
        birthday: u.birthday || '',
        avatarUrl: u.avatar_url || '',
        isRestricted: !isMain && Boolean(u.is_restricted),
        restrictionReason: u.restriction_reason || '',
        totalPoints: perf?.totalPoints ?? 0,
        quizPoints: perf?.totalPoints ?? 0,
        activityPoints: 0,
        quizzesCompleted: perf?.quizzesCompleted ?? 0,
        correctAnswers: perf?.correctAnswers ?? 0,
        questionsAnswered: perf?.questionsAnswered ?? 0,
        avgScorePercent: perf?.avgScorePercent ?? 0,
        bestScorePercent: perf?.bestScorePercent ?? 0,
        fairScore: perf?.fairScore ?? 0,
        activityScore: perf?.activityScore ?? 0,
        lastLoginAt: u.last_login_at || '',
        lastActiveAt: perf?.lastActiveAt || u.last_active_at || '',
        createdAtIso: u.created_at || '',
      };
    });

    const pushUserRow = db
      .prepare('SELECT COUNT(DISTINCT user_id) AS cnt FROM push_subscriptions WHERE user_id IS NOT NULL')
      .get() as { cnt: number } | undefined;

    res.json({
      ok: true,
      restoredCount,
      sqliteUsersCount: allSqlUsers.length,
      sqlitePushUsersCount: Number(pushUserRow?.cnt || 0),
      localAccounts: allUsers.map((u) => ({
        email: u.email,
        name: u.name,
        role: u.role,
        isAdmin: Boolean(u.is_admin),
        passwordHash: u.password_hash,
        grade: u.grade || '',
        bio: u.bio || '',
        birthday: u.birthday || '',
        avatarUrl: u.avatar_url || '',
        notifPromptStatus:
          u.notif_prompt_status === 'allowed' || u.notif_prompt_status === 'denied'
            ? u.notif_prompt_status
            : '',
        notificationsEnabled: u.notifications_enabled !== 0,
        createdAtIso: u.created_at || '',
      })),
      allAccountsSnapshot,
    });
  });

  app.get('/api/auth/recovery-status', (_req: Request, res: Response) => {
    const userCount = getRealUserCount();
    const settings = getAppSettings();
    res.json({
      dbEmpty: userCount === 0,
      userCount,
      authProviders: sanitizeServerAuthProviders(settings.authProviders),
    });
  });

  app.post('/api/auth/recover-from-vault', async (req: Request, res: Response) => {
    const mainAdminPending = Boolean(
      db
        .prepare('SELECT 1 FROM users WHERE LOWER(email) = LOWER(?) AND password_hash = ?')
        .get(TEACHER_EMAIL, BOOTSTRAP_PENDING_HASH)
    );
    if (getRealUserCount() > 0 && !mainAdminPending) {
      res.status(409).json({
        error: 'Database already contains active user accounts. Please log in normally or use Admin Dashboard > Backups.',
      });
      return;
    }

    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const backup = req.body?.backup as {
      format?: string;
      tables?: { users?: Array<Record<string, unknown>> };
    } | undefined;

    if (!email || !password) {
      res.status(400).json({ error: 'Administrator email and password are required to verify backup recovery.' });
      return;
    }

    if (!backup || backup.format !== 'grade9hub-backup-v1' || !Array.isArray(backup.tables?.users)) {
      res.status(400).json({ error: 'Invalid Grade 9 Hub backup format.' });
      return;
    }

    const targetBackupUser = backup.tables.users.find(
      (u) => String(u.email || '').trim().toLowerCase() === email
    );

    if (!targetBackupUser) {
      res.status(401).json({ error: 'This email address was not found in the provided backup.' });
      return;
    }

    const isPrivilegedBackupUser =
      String(targetBackupUser.role || '') === 'teacher' ||
      Boolean(targetBackupUser.is_admin) ||
      email === TEACHER_EMAIL.toLowerCase();

    if (!isPrivilegedBackupUser) {
      res.status(403).json({ error: 'Only an administrator or teacher account can authorize full database recovery.' });
      return;
    }

    const storedHash = String(targetBackupUser.password_hash || '');
    const passwordMatches = storedHash ? await bcrypt.compare(password, storedHash) : false;
    if (!passwordMatches) {
      res.status(401).json({ error: 'Invalid email or password for the backup administrator account.' });
      return;
    }

    try {
      const result = await restoreFromBackupPayload(backup, 'merge');
      const restoredRow = db
        .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE LOWER(email) = LOWER(?)`)
        .get(email) as DbUserRow | undefined;

      if (!restoredRow) {
        res.status(500).json({ error: 'Backup restored, but administrator account could not be loaded.' });
        return;
      }

      if (
        restoredRow.email.toLowerCase() === TEACHER_EMAIL.toLowerCase() &&
        (restoredRow.role !== 'teacher' || !restoredRow.is_admin)
      ) {
        db.prepare("UPDATE users SET role = 'teacher', is_admin = 1 WHERE id = ?").run(restoredRow.id);
        restoredRow.role = 'teacher';
        restoredRow.is_admin = 1;
      }

      const { token, expiresAt } = createSessionForUser(restoredRow.id);
      setSessionCookie(req, res, token, expiresAt);
      db.prepare("UPDATE users SET last_login_at = datetime('now'), last_active_at = datetime('now') WHERE id = ?").run(
        restoredRow.id
      );
      logStudentActivity(
        restoredRow.id,
        'login',
        `Recovered ${result.restoredCounts.users} accounts from backup vault`,
        'user',
        restoredRow.id
      );
      const freshRow = db
        .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?`)
        .get(restoredRow.id) as DbUserRow;
      checkpointDatabase();
      writeRecoverySnapshotSync('vault-recovery');

      res.json({
        ok: true,
        recovered: true,
        user: serializeAuthUser(freshRow),
        sessionToken: token,
        accountPassport: buildAccountPassportForUser(restoredRow.id),
        restoredCounts: result.restoredCounts,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to restore backup.';
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/auth/auto-restore-session', async (req: Request, res: Response) => {
    if (getRealUserCount() > 0) {
      res.status(409).json({ error: 'Database already contains active accounts.' });
      return;
    }

    const sessionToken = String(req.body?.sessionToken || '').trim() || extractSessionToken(req) || '';
    const backup = req.body?.backup as {
      format?: string;
      tables?: {
        users?: Array<Record<string, unknown>>;
        sessions?: Array<Record<string, unknown>>;
      };
    } | undefined;

    if (!sessionToken || sessionToken.length < 16 || isTokenRevoked(sessionToken)) {
      res.status(400).json({ error: 'Active session token is required for automatic session resume.' });
      return;
    }

    if (
      !backup ||
      backup.format !== 'grade9hub-backup-v1' ||
      !Array.isArray(backup.tables?.users) ||
      !Array.isArray(backup.tables?.sessions)
    ) {
      res.status(400).json({ error: 'Invalid backup payload.' });
      return;
    }

    const jwtPayload = verifySessionJwt(sessionToken);
    const matchingSession = backup.tables.sessions.find(
      (s) => String(s.token || '') === sessionToken
    );

    if (!matchingSession && !jwtPayload) {
      res.status(401).json({ error: 'Session token not found in encrypted recovery backup.' });
      return;
    }

    if (matchingSession) {
      const expiresAtMs = new Date(String(matchingSession.expires_at || '')).getTime();
      if (!Number.isFinite(expiresAtMs) || expiresAtMs < Date.now()) {
        res.status(401).json({ error: 'Saved session has expired.' });
        return;
      }
    }

    const backupUser = matchingSession
      ? backup.tables.users.find((u) => Number(u.id) === Number(matchingSession.user_id))
      : backup.tables.users.find(
          (u) => String(u.email || '').trim().toLowerCase() === jwtPayload?.email.toLowerCase()
        );
    if (!backupUser) {
      res.status(401).json({ error: 'Session user not found in backup.' });
      return;
    }

    const backupEmail = String(backupUser.email || '').trim().toLowerCase();
    const isPrivilegedBackupUser =
      String(backupUser.role || '') === 'teacher' ||
      Boolean(backupUser.is_admin) ||
      backupEmail === TEACHER_EMAIL.toLowerCase();

    if (!isPrivilegedBackupUser) {
      res.status(403).json({ error: 'Administrator session required for full database resume.' });
      return;
    }

    try {
      const result = await restoreFromBackupPayload(backup, 'merge');
      const restoredUser = getAuthenticatedUserByToken(sessionToken);
      if (!restoredUser) {
        res.status(500).json({ error: 'Database restored, but session could not be resumed.' });
        return;
      }

      const nextExpiry = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
      db.prepare('INSERT OR REPLACE INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(
        sessionToken,
        restoredUser.id,
        nextExpiry.toISOString()
      );
      setSessionCookie(req, res, sessionToken, nextExpiry);
      db.prepare("UPDATE users SET last_active_at = datetime('now') WHERE id = ?").run(restoredUser.id);
      checkpointDatabase();
      writeRecoverySnapshotSync('auto-session-resume');

      res.json({
        ok: true,
        restored: true,
        user: restoredUser,
        sessionToken,
        accountPassport: buildAccountPassportForUser(restoredUser.id),
        restoredCounts: result.restoredCounts,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to resume session from vault.';
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const cookieToken = req.cookies?.[SESSION_COOKIE];
    const headerToken = extractSessionToken(req);
    const actingUser = getAuthenticatedUserByToken(headerToken || cookieToken);
    if (actingUser) {
      lastHttpPresenceAt.delete(actingUser.id);
      if (!activeUserSockets.has(actingUser.id)) {
        userActiveSection.delete(actingUser.id);
      }
      logStudentActivity(actingUser.id, 'logout', 'Logged out of Grade 9 Hub', 'user', actingUser.id);
      broadcastToAllUsers({
        type: 'community:presence',
        payload: { userId: actingUser.id, online: activeUserSockets.has(actingUser.id) },
      });
      broadcastAdminDashboard();
    }
    const revoke = (tok?: string) => {
      if (!tok || typeof tok !== 'string') return;
      db.prepare('DELETE FROM sessions WHERE token = ?').run(tok);
      db.prepare('INSERT OR IGNORE INTO revoked_sessions (token_hash) VALUES (?)').run(hashToken(tok));
    };
    revoke(cookieToken);
    if (headerToken && headerToken !== cookieToken) {
      revoke(headerToken);
    }
    const isHttps = isHttpsRequest(req);
    res.clearCookie(SESSION_COOKIE, {
      path: '/',
      httpOnly: true,
      sameSite: isHttps ? 'none' : 'lax',
      secure: isHttps,
    });
    checkpointDatabase();
    writeRecoverySnapshotSync('user-logout');
    res.json({ ok: true });
  });

  // ---------------- FORGOT PASSWORD (GMAIL VERIFICATION) ----------------
  app.post('/api/auth/forgot-password/request', async (req: Request, res: Response) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Please enter a valid registered email address.' });
      return;
    }

    const user = db
      .prepare('SELECT id, name, email FROM users WHERE LOWER(email) = LOWER(?)')
      .get(email) as { id: number; name: string; email: string } | undefined;

    if (!user) {
      res.status(404).json({ error: 'No account found with that email address.' });
      return;
    }

    const code = String(crypto.randomInt(100000, 999999));
    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    // Mark previous unused codes for this email as used
    db.prepare('UPDATE password_resets SET used = 1 WHERE LOWER(email) = LOWER(?) AND used = 0').run(email);
    db.prepare(
      'INSERT INTO password_resets (email, code_hash, expires_at) VALUES (?, ?, ?)'
    ).run(email, codeHash, expiresAt);

    const emailResult = await sendVerificationCodeEmail(user.email, user.name, code);
    if (!emailResult.sent) {
      res.status(503).json({
        error: emailResult.error || 'Could not send verification email.',
        smtpConfigured: emailResult.configured,
      });
      return;
    }

    res.json({
      ok: true,
      message: `A 6-digit verification code has been sent to ${user.email}.`,
    });
  });

  app.post('/api/auth/forgot-password/verify', (req: Request, res: Response) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();

    if (!email || !/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'Please enter your email and the 6-digit verification code.' });
      return;
    }

    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    const record = db
      .prepare(
        `SELECT id, expires_at FROM password_resets
         WHERE LOWER(email) = LOWER(?) AND code_hash = ? AND used = 0
         ORDER BY id DESC LIMIT 1`
      )
      .get(email, codeHash) as { id: number; expires_at: string } | undefined;

    if (!record) {
      res.status(400).json({ error: 'Invalid verification code.' });
      return;
    }

    if (new Date(record.expires_at).getTime() < Date.now()) {
      res.status(400).json({ error: 'This verification code has expired. Request a new code.' });
      return;
    }

    db.prepare('UPDATE password_resets SET verified = 1 WHERE id = ?').run(record.id);
    res.json({ ok: true, verified: true });
  });

  app.post('/api/auth/forgot-password/reset', async (req: Request, res: Response) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const code = String(req.body?.code || '').trim();
    const newPassword = String(req.body?.newPassword || '');

    if (newPassword.length < 6) {
      res.status(400).json({ error: 'New password must be at least 6 characters long.' });
      return;
    }

    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    const record = db
      .prepare(
        `SELECT id, expires_at, verified FROM password_resets
         WHERE LOWER(email) = LOWER(?) AND code_hash = ? AND used = 0 AND verified = 1
         ORDER BY id DESC LIMIT 1`
      )
      .get(email, codeHash) as { id: number; expires_at: string; verified: number } | undefined;

    if (!record) {
      res.status(400).json({ error: 'Please verify your 6-digit code before resetting your password.' });
      return;
    }

    if (new Date(record.expires_at).getTime() < Date.now()) {
      res.status(400).json({ error: 'This verification code has expired. Please request a new one.' });
      return;
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    db.prepare('UPDATE users SET password_hash = ? WHERE LOWER(email) = LOWER(?)').run(passwordHash, email);
    db.prepare('UPDATE password_resets SET used = 1 WHERE id = ?').run(record.id);
    db.prepare(
      'DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE LOWER(email) = LOWER(?))'
    ).run(email);
    checkpointDatabase();
    writeRecoverySnapshotSync('password-reset');

    res.json({ ok: true, message: 'Your password has been updated. You can now log in.' });
  });

  // ---------------- PROFILE ----------------
  app.put('/api/profile', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const name = String(req.body?.name ?? user.name).trim();
    const grade = String(req.body?.grade ?? user.grade).trim();
    const bio = String(req.body?.bio ?? user.bio).trim();
    const birthday = String(req.body?.birthday ?? user.birthday).trim();
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');

    if (name.length < 2) {
      res.status(400).json({ error: 'Name must be at least 2 characters.' });
      return;
    }

    if (birthday && !/^\d{4}-\d{2}-\d{2}$/.test(birthday)) {
      res.status(400).json({ error: 'Please enter a valid birthday date (YYYY-MM-DD).' });
      return;
    }

    if (newPassword) {
      if (newPassword.length < 6) {
        res.status(400).json({ error: 'New password must be at least 6 characters.' });
        return;
      }
      const row = db
        .prepare('SELECT password_hash FROM users WHERE id = ?')
        .get(user.id) as { password_hash: string };
      const valid = await bcrypt.compare(currentPassword, row.password_hash);
      if (!valid) {
        res.status(400).json({ error: 'Current password is incorrect.' });
        return;
      }
      const newHash = await bcrypt.hash(newPassword, 10);
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(newHash, user.id);
      const currentToken = extractSessionToken(req);
      if (currentToken) {
        db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(
          user.id,
          currentToken
        );
      }
    }

    db.prepare(
      "UPDATE users SET name = ?, grade = ?, bio = ?, birthday = ?, last_active_at = datetime('now') WHERE id = ?"
    ).run(name, grade, bio, birthday, user.id);

    const updatedRow = db
      .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?`)
      .get(user.id) as DbUserRow;
    const nowIso = new Date().toISOString();
    checkpointDatabase();
    writeRecoverySnapshotSync('profile-update');
    broadcastAdminDashboard();
    broadcastToAdmins({ type: 'admin:users_updated' });
    broadcastToAllUsers({ type: 'leaderboard:update', payload: { userId: user.id } });
    broadcastToAllUsers({
      type: 'community:presence',
      payload: {
        userId: user.id,
        online: true,
        name: updatedRow.name,
        grade: updatedRow.grade || '',
        avatar_url: updatedRow.avatar_url || '',
        bio: updatedRow.bio || '',
        lastActiveAt: nowIso,
      },
    });

    res.json({
      user: serializeAuthUser(updatedRow),
      accountPassport: buildAccountPassportForUser(user.id),
    });
  });

  app.post(
    '/api/profile/avatar',
    requireAuth,
    upload.single('avatar'),
    async (req: AuthenticatedRequest, res: Response) => {
      const user = req.user!;
      if (!req.file) {
        res.status(400).json({ error: 'Please choose an image file to upload.' });
        return;
      }

      const tempPath = req.file.path;
      const cleanupTemp = () => {
        try {
          if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
        } catch {
          // ignore
        }
      };

      if (!req.file.mimetype.startsWith('image/')) {
        cleanupTemp();
        res.status(400).json({ error: 'Only image files (PNG, JPG, WebP, GIF) are allowed.' });
        return;
      }

      let nextUrl = '';
      try {
        const rawBuffer = fs.readFileSync(tempPath);
        nextUrl = await compactAvatarToBase64(rawBuffer, req.file.mimetype);
      } catch (err) {
        cleanupTemp();
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Unable to process image upload.',
        });
        return;
      } finally {
        cleanupTemp();
      }

      if (user.avatar_url && user.avatar_url.startsWith('/uploads/')) {
        const oldPath = path.join(uploadsDir, path.basename(user.avatar_url));
        if (fs.existsSync(oldPath)) {
          try {
            fs.unlinkSync(oldPath);
          } catch {
            // ignore
          }
        }
      }

      db.prepare("UPDATE users SET avatar_url = ?, last_active_at = datetime('now') WHERE id = ?").run(
        nextUrl,
        user.id
      );

      const updatedRow = db
        .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?`)
        .get(user.id) as DbUserRow;
      const nowIso = new Date().toISOString();
      broadcastAdminDashboard();
      broadcastToAdmins({ type: 'admin:users_updated' });
      broadcastToAllUsers({ type: 'leaderboard:update', payload: { userId: user.id } });
      broadcastToAllUsers({
        type: 'community:presence',
        payload: {
          userId: user.id,
          online: true,
          name: updatedRow.name,
          grade: updatedRow.grade || '',
          avatar_url: updatedRow.avatar_url || '',
          bio: updatedRow.bio || '',
          lastActiveAt: nowIso,
        },
      });
      checkpointDatabase();
      writeRecoverySnapshotSync('avatar-update');

      res.json({
        user: serializeAuthUser(updatedRow),
        accountPassport: buildAccountPassportForUser(user.id),
      });
    }
  );

  app.delete('/api/profile/avatar', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    if (user.avatar_url && user.avatar_url.startsWith('/uploads/')) {
      const oldPath = path.join(uploadsDir, path.basename(user.avatar_url));
      if (fs.existsSync(oldPath)) {
        try {
          fs.unlinkSync(oldPath);
        } catch {
          // ignore
        }
      }
    }

    db.prepare("UPDATE users SET avatar_url = '', last_active_at = datetime('now') WHERE id = ?").run(
      user.id
    );
    const updatedRow = db
      .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?`)
      .get(user.id) as DbUserRow;
    const nowIso = new Date().toISOString();
    broadcastAdminDashboard();
    broadcastToAdmins({ type: 'admin:users_updated' });
    broadcastToAllUsers({ type: 'leaderboard:update', payload: { userId: user.id } });
    broadcastToAllUsers({
      type: 'community:presence',
      payload: {
        userId: user.id,
        online: true,
        name: updatedRow.name,
        grade: updatedRow.grade || '',
        avatar_url: '',
        bio: updatedRow.bio || '',
        lastActiveAt: nowIso,
      },
    });
    checkpointDatabase();
    writeRecoverySnapshotSync('avatar-remove');

    res.json({
      user: serializeAuthUser(updatedRow),
      accountPassport: buildAccountPassportForUser(user.id),
    });
  });

  function permanentlyDeleteUserAccount(
    targetId: number,
    options: { extraRevokeTokens?: Array<string | undefined | null>; reason: string }
  ): { ok: true; deletedEmail: string } | { ok: false; status: number; error: string } {
    const target = db
      .prepare('SELECT id, email, avatar_url FROM users WHERE id = ?')
      .get(targetId) as { id: number; email: string; avatar_url: string } | undefined;

    if (!target) {
      return { ok: false, status: 404, error: 'User account not found.' };
    }
    if (target.email.toLowerCase() === TEACHER_EMAIL.toLowerCase()) {
      return { ok: false, status: 400, error: 'The main administrator account cannot be deleted.' };
    }

    const sessionRows = db
      .prepare('SELECT token FROM sessions WHERE user_id = ?')
      .all(targetId) as Array<{ token: string }>;

    const tokensToRevoke = new Set<string>();
    for (const s of sessionRows) {
      if (s.token) tokensToRevoke.add(s.token);
    }
    for (const tok of options.extraRevokeTokens || []) {
      if (tok && typeof tok === 'string') tokensToRevoke.add(tok);
    }

    if (target.avatar_url && target.avatar_url.startsWith('/uploads/')) {
      const oldPath = path.join(uploadsDir, path.basename(target.avatar_url));
      if (fs.existsSync(oldPath)) {
        try {
          fs.unlinkSync(oldPath);
        } catch {
          // ignore
        }
      }
    }

    const tx = db.transaction(() => {
      const insertRevoked = db.prepare(
        'INSERT OR IGNORE INTO revoked_sessions (token_hash) VALUES (?)'
      );
      for (const tok of tokensToRevoke) {
        insertRevoked.run(hashToken(tok));
      }
      markAccountDeleted(target.email);
      db.prepare('DELETE FROM password_resets WHERE LOWER(email) = LOWER(?)').run(target.email);
      db.prepare("DELETE FROM community_reports WHERE target_type = 'user' AND target_id = ?").run(
        targetId
      );
      db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
    });
    tx();

    lastHttpPresenceAt.delete(targetId);
    userActiveSection.delete(targetId);
    const sockets = activeUserSockets.get(targetId);
    if (sockets) {
      activeUserSockets.delete(targetId);
      const disconnectPayload = JSON.stringify({
        type: 'auth:force_logout',
        payload: { reason: 'account_deleted' },
      });
      for (const client of sockets) {
        adminDashboardSockets.delete(client);
        try {
          if (client.readyState === WebSocket.OPEN) {
            client.send(disconnectPayload);
          }
          client.close(1000, 'Account deleted');
        } catch {
          // ignore close errors
        }
      }
    }

    checkpointDatabase();
    writeRecoverySnapshotSync(options.reason, { allowUserRemoval: true });
    broadcastToAllUsers({
      type: 'community:presence',
      payload: { userId: targetId, online: false, deleted: true },
    });
    broadcastToAllUsers({
      type: 'leaderboard:update',
      payload: { userId: targetId, deleted: true },
    });
    broadcastAdminDashboard();

    return { ok: true, deletedEmail: target.email };
  }

  app.delete('/api/profile', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const confirmationText = String(req.body?.confirmationText || '').trim().toUpperCase();
    if (confirmationText !== 'DELETE') {
      res.status(400).json({ error: 'Please type DELETE to confirm permanent account deletion.' });
      return;
    }

    const cookieToken = req.cookies?.[SESSION_COOKIE];
    const headerToken = extractSessionToken(req);
    const result = permanentlyDeleteUserAccount(user.id, {
      extraRevokeTokens: [cookieToken, headerToken],
      reason: 'self-delete-account',
    });

    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    const isHttps = isHttpsRequest(req);
    res.clearCookie(SESSION_COOKIE, {
      path: '/',
      httpOnly: true,
      sameSite: isHttps ? 'none' : 'lax',
      secure: isHttps,
    });
    res.json({ ok: true, deletedUserId: user.id, deletedEmail: result.deletedEmail });
  });

  app.post('/api/presence/heartbeat', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const isPrivileged = user.role === 'teacher' || user.isAdmin;
    const wasOnline = isUserOnline(user.id);

    lastHttpPresenceAt.set(user.id, Date.now());
    const section = typeof req.body?.section === 'string' ? req.body.section : '';
    const safeSection = ALLOWED_PRESENCE_SECTIONS.has(section)
      ? section
      : userActiveSection.get(user.id) || 'home';
    userActiveSection.set(user.id, safeSection);
    touchUserActivity(user.id);

    if (!wasOnline && !isPrivileged) {
      logStudentActivity(user.id, 'online', 'Came online in Grade 9 Hub', 'user', user.id);
    }
    if (!wasOnline || !isPrivileged) {
      broadcastAdminDashboard();
      broadcastToAllUsers({
        type: 'community:presence',
        payload: { userId: user.id, online: true, section: safeSection },
      });
    }

    res.json({ ok: true, online: true });
  });

  app.post('/api/presence/offline', (req: Request, res: Response) => {
    const bodyToken = typeof req.body?.token === 'string' ? req.body.token : undefined;
    const actingUser =
      getAuthenticatedUser(req) || (bodyToken ? getAuthenticatedUserByToken(bodyToken) : undefined);

    if (actingUser) {
      const wasHttpOnline = lastHttpPresenceAt.has(actingUser.id);
      lastHttpPresenceAt.delete(actingUser.id);
      if (!activeUserSockets.has(actingUser.id)) {
        userActiveSection.delete(actingUser.id);
        if (wasHttpOnline && actingUser.role !== 'teacher' && !actingUser.isAdmin) {
          logStudentActivity(actingUser.id, 'offline', 'Disconnected from Grade 9 Hub', 'user', actingUser.id);
        }
        broadcastToAllUsers({
          type: 'community:presence',
          payload: { userId: actingUser.id, online: false },
        });
        broadcastAdminDashboard();
      }
    }

    res.json({ ok: true });
  });

  // ---------------- APP SETTINGS & ADMIN USER MANAGEMENT ----------------
  app.get('/api/settings/public', (_req: Request, res: Response) => {
    res.json({ settings: getAppSettings() });
  });

  app.get('/api/admin/settings', requireTeacher, (_req: AuthenticatedRequest, res: Response) => {
    res.json({ settings: getAppSettings() });
  });

  app.put('/api/admin/settings', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const patch = (req.body || {}) as Partial<ServerAppSettings>;
    const updatedCuration =
      patch.videoCuration !== undefined ? saveVideoCuration(patch.videoCuration) : null;
    const updated = saveAppSettings(patch);
    checkpointDatabase();
    writeRecoverySnapshotSync('admin-settings-update');
    broadcastToAllUsers({ type: 'app:settings', payload: updated });
    if (updatedCuration) {
      broadcastToAllUsers({ type: 'videos:curation', payload: updatedCuration });
    }
    res.json({ ok: true, settings: updated });
  });

  app.get('/api/videos/curation', (_req: Request, res: Response) => {
    res.json({ curation: getVideoCuration() });
  });

  app.put('/api/admin/videos/curation', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const updated = saveVideoCuration(req.body || {});
    checkpointDatabase();
    writeRecoverySnapshotSync('admin-video-curation-update');
    broadcastToAllUsers({ type: 'videos:curation', payload: updated });
    res.json({ ok: true, curation: updated });
  });

  app.get('/api/admin/users', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const roleFilter = String(req.query.role || 'all').toLowerCase();
    const statusFilter = String(req.query.status || 'all').toLowerCase();

    const rows = db
      .prepare(
        `SELECT u.id, u.name, u.email, u.role, u.is_admin, u.grade, u.bio, u.birthday, u.avatar_url,
                u.is_restricted, u.restriction_reason, u.last_login_at, u.last_active_at,
                u.ai_tutor_turns, u.created_at,
                COALESCE(qa.quizzes_completed, 0) AS quizzes_completed,
                COALESCE(qa.quiz_questions_total, 0) AS quiz_questions_total,
                COALESCE(qa.quiz_correct_total, 0) AS quiz_correct_total,
                COALESCE(qa.avg_score_percent, 0) AS avg_score_percent
         FROM users u
         LEFT JOIN (
           SELECT user_id,
                  COUNT(*) AS quizzes_completed,
                  SUM(total_questions) AS quiz_questions_total,
                  SUM(correct_count) AS quiz_correct_total,
                  ROUND(AVG(score_percent), 1) AS avg_score_percent
           FROM quiz_attempts
           GROUP BY user_id
         ) qa ON qa.user_id = u.id
         ORDER BY u.is_admin DESC, CASE WHEN u.role = 'teacher' THEN 0 ELSE 1 END, u.id DESC`
      )
      .all() as Array<
      DbUserRow & {
        last_active_at?: string;
        ai_tutor_turns?: number;
        quizzes_completed?: number;
        quiz_questions_total?: number;
        quiz_correct_total?: number;
        avg_score_percent?: number;
      }
    >;

    const studentPerfById = new Map(buildStudentPerformanceList().map((s) => [s.id, s]));
    const mapped = rows
      .map((r) => {
        const isMain = r.email.toLowerCase() === TEACHER_EMAIL.toLowerCase();
        const role: 'student' | 'teacher' =
          isMain || r.role === 'teacher' || Boolean(r.is_admin) ? 'teacher' : 'student';
        const isAdmin = isMain || Boolean(r.is_admin);
        const online = isUserOnline(r.id);
        const perf = studentPerfById.get(r.id);
        const totalPoints = perf?.totalPoints ?? 0;
        const quizPoints = perf?.quizPoints ?? 0;
        const activityPoints = perf?.activityPoints ?? 0;
        const quizzesCompleted = Math.max(Number(r.quizzes_completed || 0), perf?.quizzesCompleted ?? 0);
        const questionsAnswered = Math.max(Number(r.quiz_questions_total || 0), perf?.questionsAnswered ?? 0);
        const correctAnswers = Math.max(Number(r.quiz_correct_total || 0), perf?.correctAnswers ?? 0);
        const avgScorePercent = perf?.avgScorePercent ?? Number(r.avg_score_percent || 0);
        const bestScorePercent = perf?.bestScorePercent ?? 0;
        const fairScore = perf?.fairScore ?? 0;
        const activityScore = perf?.activityScore ?? 0;
        return {
          id: r.id,
          name: r.name,
          email: r.email,
          role,
          isAdmin,
          grade: r.grade || '',
          bio: r.bio || '',
          birthday: r.birthday || '',
          avatar_url: r.avatar_url || '',
          online,
          currentSection: online ? userActiveSection.get(r.id) || 'home' : '',
          isRestricted: !isMain && Boolean(r.is_restricted),
          restrictionReason: r.restriction_reason || '',
          lastLoginAt: r.last_login_at || '',
          lastActiveAt: perf?.lastActiveAt || r.last_active_at || '',
          quizzesCompleted,
          questionsAnswered,
          correctAnswers,
          avgScorePercent,
          bestScorePercent,
          totalPoints,
          quizPoints,
          activityPoints,
          fairScore,
          activityScore,
          total_points_v2: totalPoints,
          quiz_points_v2: quizPoints,
          activity_points_v2: activityPoints,
          quiz_attempt_count_v2: quizzesCompleted,
          questions_answered_v2: questionsAnswered,
          correct_answers_v2: correctAnswers,
          avg_score_percent_v2: avgScorePercent,
          best_score_percent_v2: bestScorePercent,
          fair_score_v2: fairScore,
          activity_score_v2: activityScore,
          state_version_v2: Math.max(1, totalPoints + quizzesCompleted + questionsAnswered),
          updated_at_ms: perf?.updated_at_ms ?? Date.now(),
          aiTutorTurns: Number(r.ai_tutor_turns || 0),
          source: 'local' as const,
          created_at: r.created_at,
        };
      })
      .filter((u) => {
        if (roleFilter === 'student' && (u.role !== 'student' || u.isAdmin)) return false;
        if (roleFilter === 'teacher' && u.role !== 'teacher' && !u.isAdmin) return false;
        if (statusFilter === 'online' && !u.online) return false;
        if (statusFilter === 'offline' && u.online) return false;
        if (statusFilter === 'restricted' && !u.isRestricted) return false;
        if (q) {
          const hay = `${u.name} ${u.email} ${u.grade} ${u.bio}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

    res.json({ users: mapped });
  });

  app.get('/api/admin/users/:id', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const targetId = Number(req.params.id);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      res.status(400).json({ error: 'Invalid user ID.' });
      return;
    }

    const row = db
      .prepare(
        `SELECT u.id, u.name, u.email, u.role, u.is_admin, u.grade, u.bio, u.birthday, u.avatar_url,
                u.is_restricted, u.restriction_reason, u.last_login_at, u.last_active_at,
                u.ai_tutor_turns, u.created_at,
                COALESCE(qa.quizzes_completed, 0) AS quizzes_completed,
                COALESCE(qa.quiz_questions_total, 0) AS quiz_questions_total,
                COALESCE(qa.quiz_correct_total, 0) AS quiz_correct_total,
                COALESCE(qa.avg_score_percent, 0) AS avg_score_percent
         FROM users u
         LEFT JOIN (
           SELECT user_id,
                  COUNT(*) AS quizzes_completed,
                  SUM(total_questions) AS quiz_questions_total,
                  SUM(correct_count) AS quiz_correct_total,
                  ROUND(AVG(score_percent), 1) AS avg_score_percent
           FROM quiz_attempts
           GROUP BY user_id
         ) qa ON qa.user_id = u.id
         WHERE u.id = ?`
      )
      .get(targetId) as
      | (DbUserRow & {
          last_active_at?: string;
          ai_tutor_turns?: number;
          quizzes_completed?: number;
          quiz_questions_total?: number;
          quiz_correct_total?: number;
          avg_score_percent?: number;
        })
      | undefined;

    if (!row) {
      res.status(404).json({ error: 'User account not found.' });
      return;
    }

    const isMain = row.email.toLowerCase() === TEACHER_EMAIL.toLowerCase();
    const online = isUserOnline(row.id);

    const attempts = db
      .prepare(
        `SELECT qa.id, qa.mode, qa.chapter_number, c.title AS chapter_title,
                qa.total_questions, qa.correct_count, qa.score_percent, qa.created_at
         FROM quiz_attempts qa
         LEFT JOIN chapters c ON c.chapter_number = qa.chapter_number
         WHERE qa.user_id = ?
         ORDER BY qa.id DESC
         LIMIT 20`
      )
      .all(targetId);

    const recentActivity = db
      .prepare(
        `SELECT id, action_type, details, target_type, created_at
         FROM student_activity_logs
         WHERE user_id = ?
         ORDER BY id DESC
         LIMIT 25`
      )
      .all(targetId);

    res.json({
      user: {
        id: row.id,
        name: row.name,
        email: row.email,
        role: isMain ? 'teacher' : (row.role as 'student' | 'teacher'),
        isAdmin: isMain || Boolean(row.is_admin),
        grade: row.grade || '',
        bio: row.bio || '',
        birthday: row.birthday || '',
        avatar_url: row.avatar_url || '',
        online,
        currentSection: online ? userActiveSection.get(row.id) || 'home' : '',
        isRestricted: !isMain && Boolean(row.is_restricted),
        restrictionReason: row.restriction_reason || '',
        lastLoginAt: row.last_login_at || '',
        lastActiveAt: row.last_active_at || '',
        quizzesCompleted: Number(row.quizzes_completed || 0),
        questionsAnswered: Number(row.quiz_questions_total || 0),
        correctAnswers: Number(row.quiz_correct_total || 0),
        avgScorePercent: Number(row.avg_score_percent || 0),
        aiTutorTurns: Number(row.ai_tutor_turns || 0),
        source: 'local',
        created_at: row.created_at,
      },
      attempts,
      recentActivity,
    });
  });

  app.put('/api/admin/users/:id', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const requester = req.user!;
    const targetId = Number(req.params.id);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      res.status(400).json({ error: 'Invalid user ID.' });
      return;
    }

    const target = db
      .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?`)
      .get(targetId) as DbUserRow | undefined;

    if (!target) {
      res.status(404).json({ error: 'User account not found.' });
      return;
    }

    const isMain = target.email.toLowerCase() === TEACHER_EMAIL.toLowerCase();
    const name =
      req.body?.name !== undefined ? String(req.body.name || '').trim() : target.name;
    const grade =
      req.body?.grade !== undefined ? String(req.body.grade || '').trim().slice(0, 40) : target.grade;
    const bio =
      req.body?.bio !== undefined ? String(req.body.bio || '').trim().slice(0, 500) : target.bio;
    const birthday =
      req.body?.birthday !== undefined ? String(req.body.birthday || '').trim() : target.birthday || '';

    if (name.length < 2) {
      res.status(400).json({ error: 'Name must be at least 2 characters.' });
      return;
    }
    if (birthday && !/^\d{4}-\d{2}-\d{2}$/.test(birthday)) {
      res.status(400).json({ error: 'Birthday must be in YYYY-MM-DD format.' });
      return;
    }

    let nextRole: 'student' | 'teacher' = target.role as 'student' | 'teacher';
    let nextAdmin = target.is_admin ? 1 : 0;

    if (req.body?.role !== undefined) {
      const requestedRole = req.body.role === 'teacher' ? 'teacher' : 'student';
      if (isMain && requestedRole !== 'teacher') {
        res.status(400).json({
          error: 'The main administrator account (mohamdm791@gmail.com) cannot be demoted.',
        });
        return;
      }
      if (targetId === requester.id && requestedRole !== 'teacher') {
        res.status(400).json({ error: 'You cannot demote your own administrator account.' });
        return;
      }
      nextRole = requestedRole;
      if (req.body?.isAdmin !== undefined) {
        nextAdmin = requestedRole === 'teacher' && Boolean(req.body.isAdmin) ? 1 : 0;
      } else {
        nextAdmin = requestedRole === 'teacher' ? 1 : 0;
      }
    } else if (req.body?.isAdmin !== undefined && !isMain) {
      nextAdmin = Boolean(req.body.isAdmin) ? 1 : 0;
      if (nextAdmin === 1) nextRole = 'teacher';
    }

    if (isMain) {
      nextRole = 'teacher';
      nextAdmin = 1;
    }

    let nextRestricted = target.is_restricted ? 1 : 0;
    let nextReason = target.restriction_reason || '';
    if (req.body?.restricted !== undefined) {
      const wantRestrict = Boolean(req.body.restricted);
      if (isMain && wantRestrict) {
        res.status(400).json({
          error: 'The main administrator account cannot be restricted.',
        });
        return;
      }
      if (targetId === requester.id && wantRestrict) {
        res.status(400).json({ error: 'You cannot restrict your own active account.' });
        return;
      }
      nextRestricted = wantRestrict ? 1 : 0;
      nextReason = wantRestrict
        ? String(req.body?.reason || '').trim().slice(0, 300)
        : '';
    }

    db.prepare(
      `UPDATE users
       SET name = ?, grade = ?, bio = ?, birthday = ?, role = ?, is_admin = ?,
           is_restricted = ?, restriction_reason = ?
       WHERE id = ?`
    ).run(
      name,
      grade,
      bio,
      birthday,
      nextRole,
      nextAdmin,
      nextRestricted,
      nextReason,
      targetId
    );

    checkpointDatabase();
    writeRecoverySnapshotSync('admin-user-update');
    broadcastAdminDashboard();
    broadcastToAdmins({ type: 'admin:users_updated' });

    const updated = db
      .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?`)
      .get(targetId) as DbUserRow;
    const activeAtRow = db
      .prepare('SELECT last_active_at FROM users WHERE id = ?')
      .get(targetId) as { last_active_at?: string } | undefined;
    const targetLastActive = activeAtRow?.last_active_at || updated.last_login_at || '';
    const targetOnline = isUserOnline(updated.id);
    broadcastToAllUsers({ type: 'leaderboard:update', payload: { userId: targetId } });
    broadcastToAllUsers({
      type: 'community:presence',
      payload: {
        userId: targetId,
        online: targetOnline,
        name: updated.name,
        grade: updated.grade || '',
        avatar_url: updated.avatar_url || '',
        bio: updated.bio || '',
        lastActiveAt: targetLastActive,
      },
    });

    res.json({
      ok: true,
      user: {
        id: updated.id,
        name: updated.name,
        email: updated.email,
        role: isMain ? 'teacher' : updated.role,
        isAdmin: isMain || Boolean(updated.is_admin),
        grade: updated.grade || '',
        bio: updated.bio || '',
        birthday: updated.birthday || '',
        avatar_url: updated.avatar_url || '',
        online: isUserOnline(updated.id),
        isRestricted: !isMain && Boolean(updated.is_restricted),
        restrictionReason: updated.restriction_reason || '',
        lastLoginAt: updated.last_login_at || '',
        created_at: updated.created_at,
      },
    });
  });

  app.put('/api/admin/users/:id/role', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const requester = req.user!;
    const targetId = Number(req.params.id);
    const target = db
      .prepare('SELECT id, email, role, is_admin FROM users WHERE id = ?')
      .get(targetId) as { id: number; email: string; role: string; is_admin: number } | undefined;

    if (!target) {
      res.status(404).json({ error: 'User account not found.' });
      return;
    }

    if (target.email.toLowerCase() === TEACHER_EMAIL.toLowerCase()) {
      res.status(400).json({ error: 'The main administrator account (mohamdm791@gmail.com) cannot be demoted.' });
      return;
    }

    const nextRole = req.body?.role === 'teacher' ? 'teacher' : 'student';
    if (targetId === requester.id && nextRole !== 'teacher') {
      res.status(400).json({ error: 'You cannot demote your own administrator account.' });
      return;
    }

    const nextAdmin = nextRole === 'teacher' && req.body?.isAdmin !== false ? 1 : 0;

    db.prepare('UPDATE users SET role = ?, is_admin = ? WHERE id = ?').run(
      nextRole,
      nextAdmin,
      targetId
    );
    checkpointDatabase();
    writeRecoverySnapshotSync('admin-role-update');
    broadcastAdminDashboard();
    broadcastToAdmins({ type: 'admin:users_updated' });

    res.json({ ok: true, role: nextRole, isAdmin: Boolean(nextAdmin) });
  });

  app.delete('/api/admin/users/:id', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const requester = req.user!;
    const targetId = Number(req.params.id);
    if (!Number.isInteger(targetId) || targetId <= 0) {
      res.status(400).json({ error: 'Invalid user ID.' });
      return;
    }
    if (targetId === requester.id) {
      res.status(400).json({ error: 'You cannot delete your own active account.' });
      return;
    }

    const result = permanentlyDeleteUserAccount(targetId, {
      reason: 'admin-delete-user',
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    broadcastToAdmins({ type: 'admin:users_updated' });

    res.json({ ok: true, deletedUserId: targetId, deletedEmail: result.deletedEmail });
  });

  // ---------------- ADMIN SAFE ACCOUNT CLEANUP (DRY-RUN + CONFIRMED PURGE) ----------------
  const FIREBASE_AUTH_DELETION_NOTE =
    'Deleting Firestore documents and SQLite rows does not delete Firebase Authentication login records. Removing Firebase Auth users separately requires the Firebase Admin SDK / Cloud Functions (on a project you own) or the Firebase Console.';

  const parseCleanupTimestampMs = (raw?: string | null): number => {
    if (!raw) return 0;
    const trimmed = String(raw).trim();
    if (!trimmed) return 0;
    const hasTz = /(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(trimmed);
    const normalized =
      !hasTz && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmed)
        ? `${trimmed.replace(' ', 'T')}Z`
        : trimmed;
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  };

  const isCleanupTestAccount = (name?: string | null, email?: string | null): boolean => {
    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const emailLocal = cleanEmail.includes('@') ? cleanEmail.split('@')[0] : cleanEmail;
    return /^(?:e2e|probe)/i.test(cleanName) || /^(?:e2e|probe)/i.test(emailLocal);
  };

  app.post('/api/admin/cleanup/audit', requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const requester = req.user!;
    const rawDays = Number(req.body?.inactiveDays);
    const inactiveDays = Number.isFinite(rawDays)
      ? Math.min(365, Math.max(7, Math.floor(rawDays)))
      : 60;
    const allowedUidSet = new Set(
      (Array.isArray(req.body?.allowedGoogleUids) ? req.body.allowedGoogleUids : [])
        .map((u: unknown) => String(u || '').trim())
        .filter((u: string) => u.length > 0 && u.length <= 128)
        .slice(0, 2000)
    );
    const allowedEmailSet = new Set(
      (Array.isArray(req.body?.allowedGoogleEmails) ? req.body.allowedGoogleEmails : [])
        .map((e: unknown) => String(e || '').trim().toLowerCase())
        .filter((e: string) => e.length > 0 && e.length <= 180 && e.includes('@'))
        .slice(0, 2000)
    );
    const googleReconcileActive = allowedUidSet.size > 0 || allowedEmailSet.size > 0;
    const matchesGoogleAllowlist = (uid: string, email: string): boolean => {
      if (email === TEACHER_EMAIL.toLowerCase()) return true;
      if (uid && allowedUidSet.has(uid)) return true;
      if (email && allowedEmailSet.has(email)) return true;
      return false;
    };
    const nowMs = Date.now();
    const thresholdMs = inactiveDays * 24 * 60 * 60 * 1000;

    const rows = db
      .prepare(
        `SELECT u.id, u.name, u.email, u.firebase_uid, u.role, u.is_admin, u.grade,
                u.created_at, u.last_active_at, u.last_login_at,
                COALESCE(qa.quizzes_completed, 0) AS quizzes_completed,
                qa.latest_quiz_at AS latest_quiz_at,
                COALESCE(sqa.answers_count, 0) AS answers_count,
                sqa.latest_answer_at AS latest_answer_at,
                COALESCE(tm.messages_count, 0) AS teacher_messages_count,
                tm.latest_message_at AS latest_teacher_msg_at,
                COALESCE(cp_posts.posts_count, 0) AS posts_count,
                cp_posts.latest_post_at AS latest_post_at,
                COALESCE(cdm.dm_count, 0) AS dm_count,
                cdm.latest_dm_at AS latest_dm_at,
                COALESCE(pts.total_points, 0) AS total_points,
                COALESCE(sess.session_count, 0) AS session_count
         FROM users u
         LEFT JOIN (
           SELECT user_id, COUNT(*) AS quizzes_completed, MAX(created_at) AS latest_quiz_at
           FROM quiz_attempts GROUP BY user_id
         ) qa ON qa.user_id = u.id
         LEFT JOIN (
           SELECT user_id, COUNT(*) AS answers_count, MAX(created_at) AS latest_answer_at
           FROM student_question_answers GROUP BY user_id
         ) sqa ON sqa.user_id = u.id
         LEFT JOIN (
           SELECT sender_id AS user_id, COUNT(*) AS messages_count, MAX(created_at) AS latest_message_at
           FROM teacher_messages WHERE sender_role = 'student' GROUP BY sender_id
         ) tm ON tm.user_id = u.id
         LEFT JOIN (
           SELECT author_id AS user_id, COUNT(*) AS posts_count, MAX(created_at) AS latest_post_at
           FROM community_posts GROUP BY author_id
         ) cp_posts ON cp_posts.user_id = u.id
         LEFT JOIN (
           SELECT sender_id AS user_id, COUNT(*) AS dm_count, MAX(created_at) AS latest_dm_at
           FROM community_direct_messages GROUP BY sender_id
         ) cdm ON cdm.user_id = u.id
         LEFT JOIN (
           SELECT user_id, COALESCE(SUM(points), 0) AS total_points
           FROM competition_point_events GROUP BY user_id
         ) pts ON pts.user_id = u.id
         LEFT JOIN (
           SELECT user_id, COUNT(*) AS session_count
           FROM sessions GROUP BY user_id
         ) sess ON sess.user_id = u.id
         ORDER BY u.id ASC`
      )
      .all() as Array<{
      id: number;
      name: string;
      email: string;
      firebase_uid: string | null;
      role: string;
      is_admin: number;
      grade: string;
      created_at: string;
      last_active_at: string;
      last_login_at: string;
      quizzes_completed: number;
      latest_quiz_at: string | null;
      answers_count: number;
      latest_answer_at: string | null;
      teacher_messages_count: number;
      latest_teacher_msg_at: string | null;
      posts_count: number;
      latest_post_at: string | null;
      dm_count: number;
      latest_dm_at: string | null;
      total_points: number;
      session_count: number;
    }>;

    // Detect duplicate normalized emails in SQLite
    const emailGroups = new Map<string, typeof rows>();
    for (const r of rows) {
      const normEmail = String(r.email || '').trim().toLowerCase();
      if (!normEmail) continue;
      const list = emailGroups.get(normEmail) || [];
      list.push(r);
      emailGroups.set(normEmail, list);
    }

    const keeperIdByEmail = new Map<string, number>();
    for (const [normEmail, group] of emailGroups.entries()) {
      if (group.length <= 1) continue;
      const sorted = [...group].sort((a, b) => {
        const aPriv = a.role === 'teacher' || a.is_admin === 1 ? 1 : 0;
        const bPriv = b.role === 'teacher' || b.is_admin === 1 ? 1 : 0;
        if (aPriv !== bPriv) return bPriv - aPriv;
        const aScore = a.total_points + a.quizzes_completed * 20 + a.teacher_messages_count * 5;
        const bScore = b.total_points + b.quizzes_completed * 20 + b.teacher_messages_count * 5;
        if (aScore !== bScore) return bScore - aScore;
        const aMs = Math.max(
          parseCleanupTimestampMs(a.last_active_at),
          parseCleanupTimestampMs(a.last_login_at),
          parseCleanupTimestampMs(a.created_at)
        );
        const bMs = Math.max(
          parseCleanupTimestampMs(b.last_active_at),
          parseCleanupTimestampMs(b.last_login_at),
          parseCleanupTimestampMs(b.created_at)
        );
        return bMs - aMs;
      });
      keeperIdByEmail.set(normEmail, sorted[0].id);
    }

    const items = rows.map((r) => {
      const normEmail = String(r.email || '').trim().toLowerCase();
      const fbUid = String(r.firebase_uid || '').trim();
      const isMainAdmin = normEmail === TEACHER_EMAIL.toLowerCase();
      const isSelf = r.id === requester.id;
      const isPrivileged = r.role === 'teacher' || Boolean(r.is_admin);
      const isTestAccount = isCleanupTestAccount(r.name, r.email);
      const keeperId = keeperIdByEmail.get(normEmail);
      const isDuplicate = keeperId !== undefined && keeperId !== r.id;
      const isOrphaned = !normEmail;
      const notInGoogleAllowlist =
        googleReconcileActive && !isMainAdmin && !isSelf && !matchesGoogleAllowlist(fbUid, normEmail);

      const latestCandidates = [
        r.last_active_at,
        r.last_login_at,
        r.latest_quiz_at,
        r.latest_answer_at,
        r.latest_teacher_msg_at,
        r.latest_post_at,
        r.latest_dm_at,
        r.created_at,
      ];
      let latestMs = 0;
      let latestIso = '';
      for (const candidate of latestCandidates) {
        const ms = parseCleanupTimestampMs(candidate);
        if (ms > latestMs) {
          latestMs = ms;
          latestIso = String(candidate || '');
        }
      }

      const ageMs = latestMs > 0 ? Math.max(0, nowMs - latestMs) : Number.POSITIVE_INFINITY;
      const daysInactive =
        Number.isFinite(ageMs) && latestMs > 0 ? Math.floor(ageMs / (24 * 60 * 60 * 1000)) : null;
      const messagesCount = r.teacher_messages_count + r.posts_count + r.dm_count;
      const hasEngagement =
        r.quizzes_completed > 0 ||
        r.answers_count > 0 ||
        messagesCount > 0 ||
        r.total_points > 0;
      const isRecent = latestMs > 0 && ageMs < thresholdMs;

      const collections: string[] = ['users'];
      if (r.quizzes_completed > 0) collections.push('quiz_attempts');
      if (r.teacher_messages_count > 0) collections.push('teacher_messages');
      if (r.posts_count > 0) collections.push('community_posts');
      if (r.dm_count > 0) collections.push('community_direct_messages');
      if (r.total_points > 0) collections.push('competition_point_events');
      if (r.session_count > 0) collections.push('sessions');

      const reasons: string[] = [];
      let category: 'protected' | 'duplicate_or_orphaned' | 'inactive' = 'protected';

      if (isMainAdmin) {
        category = 'protected';
        reasons.push('Main administrator account');
      } else if (isSelf) {
        category = 'protected';
        reasons.push('Your active administrator account');
      } else if (isPrivileged) {
        category = 'protected';
        reasons.push('Teacher / administrator role');
        if (notInGoogleAllowlist) {
          reasons.push('Not in Google allowlist — review manually');
        }
      } else if (notInGoogleAllowlist) {
        category = 'duplicate_or_orphaned';
        reasons.push('Not in remaining Google Auth allowlist');
        if (!fbUid) {
          reasons.push('No linked Firebase Google UID');
        }
      } else if (isTestAccount) {
        category = 'duplicate_or_orphaned';
        reasons.push('Test/probe account prefix');
        if (hasEngagement) {
          reasons.push('Contains test activity (review before purge)');
        }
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
        category = 'protected';
        if (googleReconcileActive) reasons.push('Matched remaining Google Auth allowlist');
        if (isRecent) reasons.push(`Active within last ${inactiveDays} days`);
        if (r.quizzes_completed > 0) reasons.push(`${r.quizzes_completed} quiz attempt(s)`);
        if (r.answers_count > 0) reasons.push(`${r.answers_count} answered question(s)`);
        if (messagesCount > 0) reasons.push(`${messagesCount} message(s)/post(s)`);
        if (r.total_points > 0) reasons.push(`${r.total_points} point(s)`);
      }

      return {
        key: `sqlite:${r.id}`,
        source: 'sqlite' as const,
        id: r.id,
        uid: fbUid || undefined,
        email: r.email || '',
        name: r.name || 'Grade 9 Student',
        role: (r.role === 'teacher' ? 'teacher' : 'student') as 'student' | 'teacher',
        isAdmin: Boolean(r.is_admin) || isMainAdmin,
        category,
        reasons,
        createdAt: r.created_at || '',
        lastActiveAt: latestIso || '',
        daysInactive,
        totalPoints: r.total_points,
        quizzesCompleted: r.quizzes_completed,
        messagesCount,
        collections,
        isDuplicate,
        isTestAccount,
        isOrphaned,
        notInGoogleAllowlist,
      };
    });

    const summary = {
      totalScanned: items.length,
      protectedCount: items.filter((i) => i.category === 'protected').length,
      duplicateOrOrphanedCount: items.filter((i) => i.category === 'duplicate_or_orphaned').length,
      inactiveCount: items.filter((i) => i.category === 'inactive').length,
      sqliteTotal: items.length,
      firestoreTotal: 0,
      orphanDocsByCollection: {
        leaderboard_entries: 0,
        peer_presence: 0,
        fcm_tokens: 0,
        school_accounts: 0,
      },
      totalOrphanDocs: 0,
    };

    res.json({
      generatedAt: new Date().toISOString(),
      inactiveDaysThreshold: inactiveDays,
      summary,
      items,
      orphanRefs: [],
      backupAvailable: true,
      firebaseAuthNote: FIREBASE_AUTH_DELETION_NOTE,
      googleReconcileActive,
      allowedGoogleUidsCount: allowedUidSet.size,
      allowedGoogleEmailsCount: allowedEmailSet.size,
    });
  });

  app.post(
    '/api/admin/cleanup/purge',
    requireAdmin,
    async (req: AuthenticatedRequest, res: Response) => {
      const requester = req.user!;
      const confirmationText = String(req.body?.confirmationText || '').trim().toUpperCase();
      if (confirmationText !== 'PURGE') {
        res.status(400).json({
          error: 'Explicit confirmation required. Please type PURGE to proceed.',
        });
        return;
      }

      const rawIds: unknown[] = Array.isArray(req.body?.userIds) ? req.body.userIds : [];
      const uniqueIds = Array.from(
        new Set(
          rawIds
            .map((id) => Number(id))
            .filter((n) => Number.isInteger(n) && n > 0)
        )
      ).slice(0, 500);

      if (uniqueIds.length === 0) {
        res.status(400).json({ error: 'No valid account IDs selected for purge.' });
        return;
      }

      // Always create a timestamped pre-purge backup snapshot in data/backups/ first
      let backupDbFile: string | null = null;
      let backupJsonFile: string | null = null;
      try {
        const backup = await createFullBackup('pre-account-cleanup', {
          saveTimestampedDb: true,
          saveTimestampedJson: true,
          forceSnapshot: true,
        });
        backupDbFile = backup.dbFilename;
        backupJsonFile = backup.jsonFilename;
      } catch (err) {
        res.status(500).json({
          error:
            err instanceof Error
              ? `Aborted purge because pre-purge backup failed: ${err.message}`
              : 'Aborted purge because pre-purge backup failed.',
        });
        return;
      }

      const deletedSqliteIds: number[] = [];
      const deletedCloudUids: string[] = [];
      const deletedEmails: string[] = [];
      const skipped: Array<{ label: string; reason: string }> = [];
      const errors: string[] = [];

      for (const targetId of uniqueIds) {
        if (targetId === requester.id) {
          skipped.push({ label: `#${targetId}`, reason: 'Cannot delete your own active account' });
          continue;
        }
        const row = db
          .prepare('SELECT id, name, email, firebase_uid, role, is_admin FROM users WHERE id = ?')
          .get(targetId) as
          | {
              id: number;
              name: string;
              email: string;
              firebase_uid: string | null;
              role: string;
              is_admin: number;
            }
          | undefined;

        if (!row) {
          skipped.push({ label: `#${targetId}`, reason: 'Account not found in SQLite' });
          continue;
        }
        const normEmail = String(row.email || '').trim().toLowerCase();
        if (normEmail === TEACHER_EMAIL.toLowerCase()) {
          skipped.push({ label: row.email || `#${targetId}`, reason: 'Main admin is protected' });
          continue;
        }
        if (row.role === 'teacher' || row.is_admin === 1) {
          skipped.push({
            label: row.email || row.name || `#${targetId}`,
            reason: 'Teacher/admin accounts are protected',
          });
          continue;
        }

        const result = permanentlyDeleteUserAccount(targetId, {
          reason: 'admin-cleanup-purge',
        });
        if (result.ok) {
          deletedSqliteIds.push(targetId);
          if (result.deletedEmail) deletedEmails.push(result.deletedEmail);
          const cleanUid = String(row.firebase_uid || '').trim();
          if (cleanUid) deletedCloudUids.push(cleanUid);
        } else {
          errors.push(`#${targetId}: ${result.error}`);
        }
      }

      if (deletedSqliteIds.length > 0) {
        broadcastToAdmins({ type: 'admin:users_updated' });
        broadcastAdminDashboard();
      }

      res.json({
        ok: errors.length === 0,
        backupDbFile,
        backupJsonFile,
        deletedSqliteIds,
        deletedCloudUids,
        deletedEmails,
        deletedOrphanDocs: 0,
        skipped,
        errors,
        firebaseAuthNote: FIREBASE_AUTH_DELETION_NOTE,
      });
    }
  );

  // ---------------- ADMIN ANALYTICS, ACTIVE PRESENCE & SEARCH ----------------
  app.get('/api/admin/dashboard', requireTeacher, (_req: AuthenticatedRequest, res: Response) => {
    res.json(computeAdminDashboardSnapshot());
  });

  app.get('/api/admin/students/:id/stats', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const studentId = Number(req.params.id);
    const lang = normalizeLang(req.query.lang);
    const allStudents = buildStudentPerformanceList();
    const student = allStudents.find((s) => s.id === studentId);

    if (!student) {
      res.status(404).json({ error: 'Student not found.' });
      return;
    }

    const attemptRows = db
      .prepare(
        `SELECT qa.id, qa.mode, qa.chapter_number,
                c.title AS chapter_title, c.title_ku AS chapter_title_ku, c.title_ar AS chapter_title_ar,
                qa.total_questions, qa.correct_count, qa.score_percent, qa.created_at
         FROM quiz_attempts qa
         LEFT JOIN chapters c ON c.chapter_number = qa.chapter_number
         WHERE qa.user_id = ?
         ORDER BY qa.id DESC
         LIMIT 25`
      )
      .all(studentId) as Array<{
      id: number;
      mode: 'all_chapters' | 'chapter' | 'general';
      chapter_number: number | null;
      chapter_title: string | null;
      chapter_title_ku?: string | null;
      chapter_title_ar?: string | null;
      total_questions: number;
      correct_count: number;
      score_percent: number;
      created_at: string;
    }>;

    const attempts = attemptRows.map((a) => ({
      id: a.id,
      mode: a.mode,
      chapter_number: a.chapter_number,
      chapter_title:
        lang === 'ku'
          ? (a.chapter_title_ku || '').trim() || a.chapter_title
          : lang === 'ar'
          ? (a.chapter_title_ar || '').trim() || a.chapter_title
          : a.chapter_title,
      total_questions: a.total_questions,
      correct_count: a.correct_count,
      score_percent: a.score_percent,
      created_at: a.created_at,
    }));

    res.json({ student, attempts });
  });

  app.get('/api/admin/search', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const rawQ = String(req.query.q || '').trim();
    const lang = normalizeLang(req.query.lang);

    if (!rawQ) {
      res.json({ students: [], questions: [], chapters: [], messages: [] });
      return;
    }

    const needle = rawQ.toLowerCase();
    const likePattern = `%${rawQ}%`;

    const students = buildStudentPerformanceList()
      .filter(
        (s) =>
          s.name.toLowerCase().includes(needle) ||
          s.email.toLowerCase().includes(needle) ||
          s.grade.toLowerCase().includes(needle)
      )
      .slice(0, 12);

    const chapterRows = db
      .prepare(
        `SELECT c.chapter_number, c.title, c.description,
                c.title_ku, c.description_ku, c.title_ar, c.description_ar,
                c.updated_at,
                COUNT(q.id) AS question_count
         FROM chapters c
         LEFT JOIN questions q ON q.scope = 'chapter' AND q.chapter_number = c.chapter_number
         WHERE c.title LIKE ? OR c.description LIKE ?
            OR c.title_ku LIKE ? OR c.description_ku LIKE ?
            OR c.title_ar LIKE ? OR c.description_ar LIKE ?
            OR CAST(c.chapter_number AS TEXT) = ?
         GROUP BY c.chapter_number
         ORDER BY c.chapter_number ASC
         LIMIT 11`
      )
      .all(
        likePattern,
        likePattern,
        likePattern,
        likePattern,
        likePattern,
        likePattern,
        rawQ.replace(/\D/g, '') || '-1'
      ) as RawChapterRow[];

    const chapters = chapterRows.map((row) => pickLocalizedChapter(row, lang));

    const questionRows = db
      .prepare(
        `SELECT q.id, q.scope, q.chapter_number,
                c.title AS chapter_title, c.title_ku AS chapter_title_ku, c.title_ar AS chapter_title_ar,
                q.question_text, q.option_a, q.option_b, q.option_c, q.option_d, q.correct_option, q.explanation,
                q.question_text_ku, q.option_a_ku, q.option_b_ku, q.option_c_ku, q.option_d_ku, q.explanation_ku,
                q.question_text_ar, q.option_a_ar, q.option_b_ar, q.option_c_ar, q.option_d_ar, q.explanation_ar,
                q.created_at
         FROM questions q
         LEFT JOIN chapters c ON c.chapter_number = q.chapter_number
         WHERE q.question_text LIKE ? OR q.option_a LIKE ? OR q.option_b LIKE ? OR q.option_c LIKE ? OR q.option_d LIKE ? OR q.explanation LIKE ?
            OR q.question_text_ku LIKE ? OR q.option_a_ku LIKE ? OR q.option_b_ku LIKE ? OR q.option_c_ku LIKE ? OR q.option_d_ku LIKE ? OR q.explanation_ku LIKE ?
            OR q.question_text_ar LIKE ? OR q.option_a_ar LIKE ? OR q.option_b_ar LIKE ? OR q.option_c_ar LIKE ? OR q.option_d_ar LIKE ? OR q.explanation_ar LIKE ?
         ORDER BY q.id DESC
         LIMIT 15`
      )
      .all(
        likePattern, likePattern, likePattern, likePattern, likePattern, likePattern,
        likePattern, likePattern, likePattern, likePattern, likePattern, likePattern,
        likePattern, likePattern, likePattern, likePattern, likePattern, likePattern
      ) as RawQuestionRow[];

    const questions = questionRows.map((row) => {
      const loc = getLocalizedQuestionFields(row, lang);
      return {
        id: row.id,
        scope: row.scope,
        chapter_number: row.chapter_number,
        chapter_title: loc.chapterTitle,
        question_text: loc.questionText,
        correct_option: row.correct_option,
      };
    });

    const messages = db
      .prepare(
        `SELECT m.id, m.student_id, st.name AS student_name,
                sender.name AS sender_name, m.sender_role,
                m.message_text, m.attachment_name, m.created_at
         FROM teacher_messages m
         JOIN users st ON st.id = m.student_id
         JOIN users sender ON sender.id = m.sender_id
         WHERE m.message_text LIKE ?
            OR m.attachment_name LIKE ?
            OR st.name LIKE ?
            OR sender.name LIKE ?
         ORDER BY m.id DESC
         LIMIT 15`
      )
      .all(likePattern, likePattern, likePattern, likePattern);

    res.json({ students, questions, chapters, messages });
  });

  // ---------------- DATABASE BACKUP & RECOVERY ----------------
  app.get('/api/admin/backups', requireTeacher, (_req: AuthenticatedRequest, res: Response) => {
    res.json({
      stats: getDatabaseHealthStats(),
      backups: listBackups(),
    });
  });

  app.post('/api/admin/backups', requireTeacher, async (_req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await createFullBackup('manual', {
        saveTimestampedDb: true,
        saveTimestampedJson: true,
        forceSnapshot: true,
      });
      res.status(201).json({
        ok: true,
        dbFilename: result.dbFilename,
        jsonFilename: result.jsonFilename,
        counts: result.payload.counts,
        stats: getDatabaseHealthStats(),
        backups: listBackups(),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to create backup.',
      });
    }
  });

  app.get('/api/admin/backups/export', requireTeacher, (_req: AuthenticatedRequest, res: Response) => {
    const payload = buildPortableBackupPayload('manual-download');
    const dateSlug = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="grade9hub-backup-${dateSlug}.json"`
    );
    res.send(JSON.stringify(payload, null, 2));
  });

  app.get(
    '/api/admin/backups/download/:filename',
    requireTeacher,
    (req: AuthenticatedRequest, res: Response) => {
      const fullPath = sanitizeBackupFilename(req.params.filename);
      if (!fullPath) {
        res.status(404).json({ error: 'Backup file not found.' });
        return;
      }
      res.download(fullPath, path.basename(fullPath));
    }
  );

  app.post(
    '/api/admin/backups/restore',
    requireTeacher,
    async (req: AuthenticatedRequest, res: Response) => {
      try {
        const mode = req.body?.mode === 'replace' ? 'replace' : 'merge';
        const filename = typeof req.body?.filename === 'string' ? req.body.filename.trim() : '';
        const backupPayload = req.body?.backup;

        let result;
        if (filename) {
          result = await restoreFromServerBackupFile(filename, mode);
        } else if (backupPayload) {
          result = await restoreFromBackupPayload(backupPayload, mode);
        } else {
          res.status(400).json({ error: 'Please select a server backup or upload a backup JSON file.' });
          return;
        }

        broadcastAdminDashboard();
        res.json({
          ok: true,
          mode: result.mode,
          restoredCounts: result.restoredCounts,
          safetyBackupFile: result.safetyBackupFile,
          stats: getDatabaseHealthStats(),
          backups: listBackups(),
        });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Failed to restore backup.',
        });
      }
    }
  );

  app.delete(
    '/api/admin/backups/:filename',
    requireTeacher,
    (req: AuthenticatedRequest, res: Response) => {
      const fullPath = sanitizeBackupFilename(req.params.filename);
      if (!fullPath) {
        res.status(404).json({ error: 'Backup file not found.' });
        return;
      }
      if (path.basename(fullPath) === LATEST_RECOVERY_FILENAME) {
        res.status(400).json({ error: 'The active automatic recovery snapshot cannot be deleted.' });
        return;
      }
      fs.unlinkSync(fullPath);
      res.json({
        ok: true,
        stats: getDatabaseHealthStats(),
        backups: listBackups(),
      });
    }
  );

  // ---------------- CHAPTERS (1..11) ----------------
  app.get('/api/chapters', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const lang = normalizeLang(req.query.lang);
    const rows = db
      .prepare(
        `SELECT c.chapter_number, c.title, c.description,
                c.title_ku, c.description_ku, c.title_ar, c.description_ar,
                c.updated_at,
                COUNT(q.id) AS question_count
         FROM chapters c
         LEFT JOIN questions q ON q.scope = 'chapter' AND q.chapter_number = c.chapter_number
         GROUP BY c.chapter_number
         ORDER BY c.chapter_number ASC`
      )
      .all() as RawChapterRow[];

    const chapters = rows.map((row) => pickLocalizedChapter(row, lang));

    const generalCountRow = db
      .prepare("SELECT COUNT(*) AS count FROM questions WHERE scope = 'general'")
      .get() as { count: number };

    const chapterSectionQaCountRow = db
      .prepare('SELECT COUNT(*) AS count FROM chapter_section_qa')
      .get() as { count: number };

    const chapterQaAttachmentsCountRow = db
      .prepare('SELECT COUNT(*) AS count FROM chapter_qa_attachments')
      .get() as { count: number };

    res.json({
      chapters,
      generalCount: generalCountRow.count,
      chapterSectionQaCount:
        chapterSectionQaCountRow.count +
        STATIC_CHAPTER_QA_ATTACHMENTS.length +
        chapterQaAttachmentsCountRow.count,
    });
  });

  app.put('/api/chapters/:chapterNumber', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const chapterNumber = Number(req.params.chapterNumber);
    if (!Number.isInteger(chapterNumber) || chapterNumber < 1 || chapterNumber > 11) {
      res.status(400).json({ error: 'Chapter number must be between 1 and 11.' });
      return;
    }

    const title = String(req.body?.title || '').trim();
    const description = String(req.body?.description || '').trim();
    if (!title) {
      res.status(400).json({ error: 'Chapter title is required.' });
      return;
    }

    db.prepare(
      `UPDATE chapters
       SET title = ?, description = ?, title_ku = '', description_ku = '', title_ar = '', description_ar = '', updated_at = datetime('now')
       WHERE chapter_number = ?`
    ).run(title, description, chapterNumber);

    void autoTranslateChapterInBackground(chapterNumber);

    const chapterTag = `grade9hub-chapter-${chapterNumber}-${Date.now()}`;
    const chapterUrl = `/?tab=multiple-choice&chapter=${chapterNumber}`;
    const chapterFullBody = `Mr. Kasrawan updated Chapter ${chapterNumber}: "${title}".`;
    notifyAllStudents({
      title: `Chapter ${chapterNumber} Updated`,
      body: chapterFullBody,
      pushBody: chapterFullBody.slice(0, 140),
      category: 'chapter',
      linkTab: 'multiple-choice',
      linkUrl: chapterUrl,
      tag: chapterTag,
      excludeUserId: req.user?.id,
      includeTeachers: true,
      data: { chapterNumber },
      localizedFactory: (lang: PushLang) => ({
        title:
          lang === 'ku'
            ? `بەشی ${chapterNumber} نوێ کرایەوە`
            : lang === 'ar'
            ? `تم تحديث الفصل ${chapterNumber}`
            : `Chapter ${chapterNumber} Updated`,
        body:
          lang === 'ku'
            ? `م. کەسرەوان بەشی ${chapterNumber}ی نوێ کردەوە: "${title}".`.slice(0, 160)
            : lang === 'ar'
            ? `حدّث الأستاذ كسروان الفصل ${chapterNumber}: "${title}".`.slice(0, 160)
            : chapterFullBody.slice(0, 160),
        fullBody: chapterFullBody,
        url: chapterUrl,
        tab: 'multiple-choice',
        tag: chapterTag,
        lang,
        dir: lang === 'en' ? 'ltr' : 'rtl',
        data: { chapterNumber },
      }),
    });

    const updated = db
      .prepare('SELECT * FROM chapters WHERE chapter_number = ?')
      .get(chapterNumber);
    res.json({ chapter: updated });
  });

  // ---------------- QUESTIONS & QUIZZES ----------------
  app.get('/api/questions', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const mode = String(req.query.mode || 'chapter');
    const lang = normalizeLang(req.query.lang);
    const chapterNumber = req.query.chapterNumber ? Number(req.query.chapterNumber) : null;

    const isPrivileged = user.role === 'teacher' || user.isAdmin;
    const selectCols = `
      q.id, q.scope, q.chapter_number,
      c.title AS chapter_title, c.title_ku AS chapter_title_ku, c.title_ar AS chapter_title_ar,
      q.question_text, q.option_a, q.option_b, q.option_c, q.option_d, q.correct_option, q.explanation,
      q.question_text_ku, q.option_a_ku, q.option_b_ku, q.option_c_ku, q.option_d_ku, q.explanation_ku,
      q.question_text_ar, q.option_a_ar, q.option_b_ar, q.option_c_ar, q.option_d_ar, q.explanation_ar,
      q.created_at
    `;

    let rows: RawQuestionRow[] = [];

    if (mode === 'all_chapters') {
      rows = db
        .prepare(
          `SELECT ${selectCols}
           FROM questions q
           LEFT JOIN chapters c ON c.chapter_number = q.chapter_number
           WHERE q.scope = 'chapter'
           ORDER BY q.chapter_number ASC, q.id ASC`
        )
        .all() as RawQuestionRow[];
    } else if (mode === 'general') {
      rows = db
        .prepare(
          `SELECT ${selectCols}
           FROM questions q
           LEFT JOIN chapters c ON c.chapter_number = q.chapter_number
           WHERE q.scope = 'general'
           ORDER BY q.id ASC`
        )
        .all() as RawQuestionRow[];
    } else if (chapterNumber && chapterNumber >= 1 && chapterNumber <= 11) {
      rows = db
        .prepare(
          `SELECT ${selectCols}
           FROM questions q
           LEFT JOIN chapters c ON c.chapter_number = q.chapter_number
           WHERE q.scope = 'chapter' AND q.chapter_number = ?
           ORDER BY q.id ASC`
        )
        .all(chapterNumber) as RawQuestionRow[];
    } else if (isPrivileged) {
      rows = db
        .prepare(
          `SELECT ${selectCols}
           FROM questions q
           LEFT JOIN chapters c ON c.chapter_number = q.chapter_number
           ORDER BY q.scope ASC, q.chapter_number ASC, q.id ASC`
        )
        .all() as RawQuestionRow[];
    }

    res.json({
      questions: rows.map((row) => serializeQuestionForClient(row, lang, isPrivileged)),
    });
  });

  app.post('/api/questions', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const scope = req.body?.scope === 'general' ? 'general' : 'chapter';
    const chapterNumber =
      scope === 'chapter' ? Number(req.body?.chapterNumber) : null;

    if (scope === 'chapter' && (!Number.isInteger(chapterNumber) || chapterNumber! < 1 || chapterNumber! > 11)) {
      res.status(400).json({ error: 'Chapter number must be between 1 and 11.' });
      return;
    }

    const questionText = String(req.body?.questionText || '').trim();
    const optionA = String(req.body?.optionA || '').trim();
    const optionB = String(req.body?.optionB || '').trim();
    const optionC = String(req.body?.optionC || '').trim();
    const optionD = String(req.body?.optionD || '').trim();
    const correctOption = String(req.body?.correctOption || '').trim().toUpperCase();
    const explanation = String(req.body?.explanation || '').trim();

    if (!questionText || !optionA || !optionB || !optionC || !optionD) {
      res.status(400).json({ error: 'Question text and all four options (A, B, C, D) are required.' });
      return;
    }
    if (!['A', 'B', 'C', 'D'].includes(correctOption)) {
      res.status(400).json({ error: 'Correct option must be A, B, C, or D.' });
      return;
    }

    const result = db
      .prepare(
        `INSERT INTO questions (scope, chapter_number, question_text, option_a, option_b, option_c, option_d, correct_option, explanation, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        scope,
        chapterNumber,
        questionText,
        optionA,
        optionB,
        optionC,
        optionD,
        correctOption,
        explanation,
        user.id
      );

    const newId = Number(result.lastInsertRowid);
    void autoTranslateQuestionInBackground(newId);

    const targetLabel = scope === 'general' ? 'General Questions' : `Chapter ${chapterNumber}`;
    const questionTab = scope === 'general' ? 'general-questions' : 'multiple-choice';
    const questionUrl =
      scope === 'general'
        ? '/?tab=general-questions'
        : `/?tab=multiple-choice&chapter=${chapterNumber}`;
    const questionTag = `grade9hub-question-${newId}`;
    const questionFullBody = `Mr. Kasrawan added a new question to ${targetLabel}:\n${questionText}`;
    notifyAllStudents({
      title: `New Question in ${targetLabel}`,
      body: questionFullBody,
      pushBody: `Mr. Kasrawan added a new question to ${targetLabel}.`,
      category: 'question',
      linkTab: questionTab,
      linkUrl: questionUrl,
      tag: questionTag,
      excludeUserId: user.id,
      includeTeachers: true,
      data: { questionId: newId, chapterNumber },
      localizedFactory: (lang: PushLang) => ({
        title:
          lang === 'ku'
            ? scope === 'general'
              ? 'پرسیارێکی نوێ لە پرسیارە گشتییەکان'
              : `پرسیارێکی نوێ لە بەشی ${chapterNumber}`
            : lang === 'ar'
            ? scope === 'general'
              ? 'سؤال جديد في الأسئلة العامة'
              : `سؤال جديد في الفصل ${chapterNumber}`
            : `New Question in ${targetLabel}`,
        body:
          lang === 'ku'
            ? `م. کەسرەوان پرسیارێکی نوێی زیاد کرد بۆ ${scope === 'general' ? 'پرسیارە گشتییەکان' : `بەشی ${chapterNumber}`}.`
            : lang === 'ar'
            ? `أضاف الأستاذ كسروان سؤالاً جديداً إلى ${scope === 'general' ? 'الأسئلة العامة' : `الفصل ${chapterNumber}`}.`
            : `Mr. Kasrawan added a new question to ${targetLabel}.`,
        fullBody: questionFullBody,
        url: questionUrl,
        tab: questionTab,
        tag: questionTag,
        lang,
        dir: lang === 'en' ? 'ltr' : 'rtl',
        data: { questionId: newId, chapterNumber },
      }),
    });

    const created = db.prepare('SELECT * FROM questions WHERE id = ?').get(newId);
    res.status(201).json({ question: created });
  });

  app.post('/api/questions/bulk', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const items = Array.isArray(req.body?.questions) ? req.body.questions : [];
    if (items.length === 0) {
      res.status(400).json({ error: 'Please provide at least one question to import.' });
      return;
    }

    const insertStmt = db.prepare(
      `INSERT INTO questions (scope, chapter_number, question_text, option_a, option_b, option_c, option_d, correct_option, explanation, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    const chaptersAffected = new Set<string>();
    const insertedIds: number[] = [];

    const tx = db.transaction(() => {
      for (const item of items) {
        const scope = item.scope === 'general' ? 'general' : 'chapter';
        const chapterNumber = scope === 'chapter' ? Number(item.chapterNumber) : null;
        if (scope === 'chapter' && (!Number.isInteger(chapterNumber) || chapterNumber! < 1 || chapterNumber! > 11)) {
          throw new Error('All chapter questions must belong to Chapter 1–11.');
        }
        const qt = String(item.questionText || '').trim();
        const a = String(item.optionA || '').trim();
        const b = String(item.optionB || '').trim();
        const c = String(item.optionC || '').trim();
        const d = String(item.optionD || '').trim();
        const corr = String(item.correctOption || '').trim().toUpperCase();
        const exp = String(item.explanation || '').trim();

        if (!qt || !a || !b || !c || !d || !['A', 'B', 'C', 'D'].includes(corr)) {
          throw new Error('Each question requires full text, options A-D, and a valid correct answer (A, B, C, or D).');
        }

        const r = insertStmt.run(scope, chapterNumber, qt, a, b, c, d, corr, exp, user.id);
        insertedIds.push(Number(r.lastInsertRowid));
        chaptersAffected.add(scope === 'general' ? 'General Questions' : `Chapter ${chapterNumber}`);
      }
    });

    try {
      tx();
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Bulk import failed.' });
      return;
    }

    for (const qId of insertedIds) {
      void autoTranslateQuestionInBackground(qId);
    }

    const summary = Array.from(chaptersAffected).join(', ');
    const bulkTag = `grade9hub-question-bulk-${Date.now()}`;
    const bulkBody = `Mr. Kasrawan published ${items.length} new questions in ${summary}.`;
    notifyAllStudents({
      title: `${items.length} New Questions Added`,
      body: bulkBody,
      pushBody: bulkBody.slice(0, 160),
      category: 'question',
      linkTab: 'multiple-choice',
      linkUrl: '/?tab=multiple-choice',
      tag: bulkTag,
      excludeUserId: user.id,
      includeTeachers: true,
      data: { count: items.length },
      localizedFactory: (lang: PushLang) => ({
        title:
          lang === 'ku'
            ? `${items.length} پرسیاری نوێ زیاد کران`
            : lang === 'ar'
            ? `تمت إضافة ${items.length} أسئلة جديدة`
            : `${items.length} New Questions Added`,
        body:
          lang === 'ku'
            ? `م. کەسرەوان ${items.length} پرسیاری نوێی بڵاوکردەوە لە ${summary}.`.slice(0, 160)
            : lang === 'ar'
            ? `نشر الأستاذ كسروان ${items.length} أسئلة جديدة في ${summary}.`.slice(0, 160)
            : bulkBody.slice(0, 160),
        fullBody: bulkBody,
        url: '/?tab=multiple-choice',
        tab: 'multiple-choice',
        tag: bulkTag,
        lang,
        dir: lang === 'en' ? 'ltr' : 'rtl',
        data: { count: items.length },
      }),
    });

    res.status(201).json({ ok: true, count: items.length });
  });

  app.put('/api/questions/:id', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT id FROM questions WHERE id = ?').get(id);
    if (!existing) {
      res.status(404).json({ error: 'Question not found.' });
      return;
    }

    const scope = req.body?.scope === 'general' ? 'general' : 'chapter';
    const chapterNumber = scope === 'chapter' ? Number(req.body?.chapterNumber) : null;
    if (scope === 'chapter' && (!Number.isInteger(chapterNumber) || chapterNumber! < 1 || chapterNumber! > 11)) {
      res.status(400).json({ error: 'Chapter number must be between 1 and 11.' });
      return;
    }

    const questionText = String(req.body?.questionText || '').trim();
    const optionA = String(req.body?.optionA || '').trim();
    const optionB = String(req.body?.optionB || '').trim();
    const optionC = String(req.body?.optionC || '').trim();
    const optionD = String(req.body?.optionD || '').trim();
    const correctOption = String(req.body?.correctOption || '').trim().toUpperCase();
    const explanation = String(req.body?.explanation || '').trim();

    if (!questionText || !optionA || !optionB || !optionC || !optionD || !['A', 'B', 'C', 'D'].includes(correctOption)) {
      res.status(400).json({ error: 'Valid question text, options A-D, and correct option are required.' });
      return;
    }

    db.prepare(
      `UPDATE questions
       SET scope = ?, chapter_number = ?, question_text = ?, option_a = ?, option_b = ?, option_c = ?, option_d = ?, correct_option = ?, explanation = ?,
           question_text_ku = '', option_a_ku = '', option_b_ku = '', option_c_ku = '', option_d_ku = '', explanation_ku = '',
           question_text_ar = '', option_a_ar = '', option_b_ar = '', option_c_ar = '', option_d_ar = '', explanation_ar = '',
           updated_at = datetime('now')
       WHERE id = ?`
    ).run(scope, chapterNumber, questionText, optionA, optionB, optionC, optionD, correctOption, explanation, id);

    void autoTranslateQuestionInBackground(id);

    const updated = db.prepare('SELECT * FROM questions WHERE id = ?').get(id);
    res.json({ question: updated });
  });

  app.delete('/api/questions/:id', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const id = Number(req.params.id);
    const result = db.prepare('DELETE FROM questions WHERE id = ?').run(id);
    if (result.changes === 0) {
      res.status(404).json({ error: 'Question not found.' });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/quizzes/check-answer', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const questionId = Number(req.body?.questionId);
    const selectedOption = String(req.body?.selectedOption || '').trim().toUpperCase();
    const lang = normalizeLang(req.body?.lang);
    const skipSave = Boolean(req.body?.skipSave);

    if (!Number.isInteger(questionId) || !['A', 'B', 'C', 'D'].includes(selectedOption)) {
      res.status(400).json({ error: 'Valid question ID and answer choice (A, B, C, or D) are required.' });
      return;
    }

    const q = db
      .prepare(
        `SELECT id, scope, chapter_number, NULL AS chapter_title,
                question_text, option_a, option_b, option_c, option_d, correct_option, explanation,
                question_text_ku, option_a_ku, option_b_ku, option_c_ku, option_d_ku, explanation_ku,
                question_text_ar, option_a_ar, option_b_ar, option_c_ar, option_d_ar, explanation_ar,
                created_at
         FROM questions
         WHERE id = ?`
      )
      .get(questionId) as RawQuestionRow | undefined;

    if (!q) {
      res.status(404).json({ error: 'Question not found.' });
      return;
    }

    const loc = getLocalizedQuestionFields(q, lang);

    const optionMap: Record<'A' | 'B' | 'C' | 'D', string> = {
      A: loc.optionA,
      B: loc.optionB,
      C: loc.optionC,
      D: loc.optionD,
    };

    const isCorrect = selectedOption === q.correct_option;
    const correctOptionText = optionMap[q.correct_option];
    const selectedOptionText = optionMap[selectedOption as 'A' | 'B' | 'C' | 'D'];
    const storedExplanation = (loc.explanation || '').trim();
    const fallbackExplanation =
      lang === 'ku'
        ? `هەڵبژاردنی ${q.correct_option} («${correctOptionText}») وەڵامە دروستەکەی ئەم پرسیارەیە.`
        : lang === 'ar'
        ? `الخيار ${q.correct_option} («${correctOptionText}») هو الإجابة الصحيحة لهذا السؤال.`
        : `Option ${q.correct_option} ("${correctOptionText}") is the correct answer for this curriculum question.`;
    const explanation = storedExplanation || fallbackExplanation;

    const wrongReason = isCorrect
      ? undefined
      : buildWrongOptionExplanation({
          questionText: loc.questionText,
          selectedOption: selectedOption as 'A' | 'B' | 'C' | 'D',
          selectedOptionText,
          correctOption: q.correct_option,
          correctOptionText,
          trueExplanation: explanation,
          lang,
        });

    const actingUser = req.user!;
    let pointsAwarded = 0;
    let totalPoints = getUserCompetitionTotal(actingUser.id);

    if (!skipSave) {
      const ansRes = db
        .prepare('INSERT INTO student_question_answers (user_id, question_id, is_correct) VALUES (?, ?, ?)')
        .run(actingUser.id, q.id, isCorrect ? 1 : 0);

      if (isCorrect) {
        const pts = awardCompetitionPoints({
          userId: actingUser.id,
          eventKey: `sqa-${ansRes.lastInsertRowid}`,
          eventType: 'correct_answer',
          points: COMPETITION_RULES.correctAnswer,
          chapterNumber: q.chapter_number,
          details: `Question #${q.id}`,
        });
        pointsAwarded = pts.awarded;
        totalPoints = pts.totalPoints;
      }

      touchUserActivity(actingUser.id);
      logStudentActivity(
        actingUser.id,
        'question_answered',
        `Question #${q.id} (${isCorrect ? 'Correct' : 'Incorrect'})`,
        'question',
        q.id
      );
      broadcastAdminDashboard();
      if (pointsAwarded === 0) {
        broadcastToAllUsers({
          type: 'leaderboard:update',
          payload: { userId: actingUser.id, pointsAwarded: 0, totalPoints },
        });
      }
      checkpointDatabase();
      writeRecoverySnapshotSync('question-answered');
    }

    res.json({
      questionId: q.id,
      selectedOption,
      selectedOptionText,
      correctOption: q.correct_option,
      correctOptionText,
      isCorrect,
      explanation,
      wrongReason,
      pointsAwarded,
      totalPoints,
      accountPassport: skipSave ? undefined : buildAccountPassportForUser(actingUser.id),
    });
  });

  app.post('/api/quizzes/submit', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const mode = req.body?.mode as 'all_chapters' | 'chapter' | 'general';
    const chapterNumber =
      mode === 'chapter' ? Number(req.body?.chapterNumber) : null;
    const answers = (req.body?.answers || {}) as Record<string, string>;
    const lang = normalizeLang(req.body?.lang);
    const skipSave = Boolean(req.body?.skipSave);

    if (!['all_chapters', 'chapter', 'general'].includes(mode)) {
      res.status(400).json({ error: 'Invalid quiz mode.' });
      return;
    }

    let questionRows: RawQuestionRow[] = [];

    if (mode === 'all_chapters') {
      questionRows = db
        .prepare(
          `SELECT q.*, c.title AS chapter_title, c.title_ku AS chapter_title_ku, c.title_ar AS chapter_title_ar
           FROM questions q
           LEFT JOIN chapters c ON c.chapter_number = q.chapter_number
           WHERE q.scope = 'chapter'
           ORDER BY q.chapter_number ASC, q.id ASC`
        )
        .all() as RawQuestionRow[];
    } else if (mode === 'general') {
      questionRows = db
        .prepare(
          `SELECT q.*, NULL AS chapter_title, NULL AS chapter_title_ku, NULL AS chapter_title_ar
           FROM questions q
           WHERE q.scope = 'general'
           ORDER BY q.id ASC`
        )
        .all() as RawQuestionRow[];
    } else {
      questionRows = db
        .prepare(
          `SELECT q.*, c.title AS chapter_title, c.title_ku AS chapter_title_ku, c.title_ar AS chapter_title_ar
           FROM questions q
           LEFT JOIN chapters c ON c.chapter_number = q.chapter_number
           WHERE q.scope = 'chapter' AND q.chapter_number = ?
           ORDER BY q.id ASC`
        )
        .all(chapterNumber) as RawQuestionRow[];
    }

    if (questionRows.length === 0) {
      res.status(400).json({ error: 'No questions available in this quiz yet.' });
      return;
    }

    let correctCount = 0;
    const results = questionRows.map((q) => {
      const selected = String(answers[String(q.id)] || '').toUpperCase() || null;
      const isCorrect = selected === q.correct_option;
      if (isCorrect) correctCount++;
      const loc = getLocalizedQuestionFields(q, lang);
      const optMap: Record<string, string> = {
        A: loc.optionA,
        B: loc.optionB,
        C: loc.optionC,
        D: loc.optionD,
      };
      const fallbackExp =
        lang === 'ku'
          ? `هەڵبژاردنی ${q.correct_option} («${optMap[q.correct_option] || ''}») وەڵامە دروستەکەیە.`
          : lang === 'ar'
          ? `الخيار ${q.correct_option} («${optMap[q.correct_option] || ''}») هو الإجابة الصحيحة.`
          : `Option ${q.correct_option} ("${optMap[q.correct_option] || ''}") is the correct answer.`;
      const explanation = (loc.explanation || '').trim() || fallbackExp;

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
        explanation,
      };
    });

    const totalQuestions = questionRows.length;
    const scorePercent = Math.round((correctCount / totalQuestions) * 1000) / 10;

    let pointsAwarded = 0;
    let totalPoints = getUserCompetitionTotal(user.id);

    if (!skipSave) {
      const attemptRes = db
        .prepare(
          `INSERT INTO quiz_attempts (user_id, mode, chapter_number, total_questions, correct_count, score_percent, answers_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          user.id,
          mode,
          chapterNumber,
          totalQuestions,
          correctCount,
          scorePercent,
          JSON.stringify(answers)
        );

      const completionPts =
        COMPETITION_RULES.quizCompleted +
        (scorePercent >= 100
          ? COMPETITION_RULES.perfectScoreBonus
          : scorePercent >= 80
          ? COMPETITION_RULES.highScore80Bonus
          : 0);

      const pts = awardCompetitionPoints({
        userId: user.id,
        eventKey: `qa-${attemptRes.lastInsertRowid}`,
        eventType: 'quiz_completed',
        points: completionPts,
        chapterNumber,
        details: `${mode}${chapterNumber ? ` Ch.${chapterNumber}` : ''} (${correctCount}/${totalQuestions})`,
      });
      pointsAwarded = pts.awarded;
      totalPoints = pts.totalPoints;

      touchUserActivity(user.id);
      logStudentActivity(
        user.id,
        'quiz_completed',
        `${mode}${chapterNumber ? ` Ch.${chapterNumber}` : ''}: ${correctCount}/${totalQuestions} (${scorePercent}%)`,
        'quiz',
        chapterNumber
      );
      broadcastAdminDashboard();
      if (pointsAwarded === 0) {
        broadcastToAllUsers({
          type: 'leaderboard:update',
          payload: { userId: user.id, pointsAwarded: 0, totalPoints },
        });
      }
      checkpointDatabase();
      writeRecoverySnapshotSync('quiz-submit');
    }

    res.json({
      totalQuestions,
      correctCount,
      scorePercent,
      results,
      pointsAwarded,
      totalPoints,
      accountPassport: !skipSave ? buildAccountPassportForUser(user.id) : undefined,
    });
  });

  app.get('/api/quizzes/history', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const lang = normalizeLang(req.query.lang);
    const rows = db
      .prepare(
        `SELECT qa.id, qa.mode, qa.chapter_number,
                c.title AS chapter_title, c.title_ku AS chapter_title_ku, c.title_ar AS chapter_title_ar,
                qa.total_questions, qa.correct_count, qa.score_percent, qa.created_at
         FROM quiz_attempts qa
         LEFT JOIN chapters c ON c.chapter_number = qa.chapter_number
         WHERE qa.user_id = ?
         ORDER BY qa.id DESC
         LIMIT 30`
      )
      .all(user.id) as Array<{
      id: number;
      mode: 'all_chapters' | 'chapter' | 'general';
      chapter_number: number | null;
      chapter_title: string | null;
      chapter_title_ku?: string | null;
      chapter_title_ar?: string | null;
      total_questions: number;
      correct_count: number;
      score_percent: number;
      created_at: string;
    }>;

    const attempts = rows.map((a) => ({
      id: a.id,
      mode: a.mode,
      chapter_number: a.chapter_number,
      chapter_title:
        lang === 'ku'
          ? (a.chapter_title_ku || '').trim() || a.chapter_title
          : lang === 'ar'
          ? (a.chapter_title_ar || '').trim() || a.chapter_title
          : a.chapter_title,
      total_questions: a.total_questions,
      correct_count: a.correct_count,
      score_percent: a.score_percent,
      created_at: a.created_at,
    }));

    res.json({ attempts });
  });

  // ---------------- ANNOUNCEMENTS & MATERIALS ----------------
  app.get('/api/announcements', requireAuth, (_req: AuthenticatedRequest, res: Response) => {
    const items = db
      .prepare(
        `SELECT a.*, u.name AS author_name
         FROM announcements a
         LEFT JOIN users u ON u.id = a.created_by
         ORDER BY a.id DESC`
      )
      .all();
    res.json({ announcements: items });
  });

  app.post(
    '/api/announcements',
    requireTeacher,
    upload.single('file'),
    (req: AuthenticatedRequest, res: Response) => {
      const user = req.user!;
      const title = String(req.body?.title || '').trim();
      const content = String(req.body?.content || '').trim();
      const type = req.body?.type === 'material' ? 'material' : 'announcement';

      if (!title || !content) {
        res.status(400).json({ error: 'Title and message content are required.' });
        return;
      }

      const attachmentName = req.file ? req.file.originalname : null;
      const attachmentUrl = req.file ? `/uploads/${req.file.filename}` : null;
      const attachmentMime = req.file ? req.file.mimetype : null;

      const result = db
        .prepare(
          `INSERT INTO announcements (title, content, type, attachment_name, attachment_url, attachment_mime, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(title, content, type, attachmentName, attachmentUrl, attachmentMime, user.id);

      const announcementId = Number(result.lastInsertRowid);
      const notifTitle =
        type === 'material' ? `New Study Material: ${title}` : `Announcement: ${title}`;
      const notifFullBody = attachmentName ? `${content}\n\nAttachment: ${attachmentName}` : content;
      const notifPushBody = content.slice(0, 140);
      const linkUrl = `/?tab=home&announcementId=${announcementId}`;
      const pushTag = `grade9hub-announcement-${announcementId}`;
      const pushIcon = sanitizePushIconUrl(user.avatar_url);

      notifyAllStudents({
        title: notifTitle,
        body: notifFullBody,
        pushBody: notifPushBody,
        category: type === 'material' ? 'material' : 'announcement',
        linkTab: 'home',
        linkUrl,
        tag: pushTag,
        icon: pushIcon,
        data: { announcementId },
        excludeUserId: user.id,
        includeTeachers: true,
        localizedFactory: (lang: PushLang) => ({
          title:
            lang === 'ku'
              ? type === 'material'
                ? `مەلزەمەی نوێ: ${title}`
                : `ڕاگەیاندن: ${title}`
              : lang === 'ar'
              ? type === 'material'
                ? `مادة دراسية جديدة: ${title}`
                : `إعلان: ${title}`
              : notifTitle,
          body: notifPushBody,
          url: linkUrl,
          tab: 'home',
          tag: pushTag,
          icon: pushIcon,
          lang,
          dir: lang === 'en' ? 'ltr' : 'rtl',
          data: { announcementId },
        }),
      });

      const created = db
        .prepare(
          `SELECT a.*, u.name AS author_name
           FROM announcements a
           LEFT JOIN users u ON u.id = a.created_by
           WHERE a.id = ?`
        )
        .get(announcementId);
      const annCreatedAtMs = Date.now();
      broadcastToAllUsers({
        type: 'announcement:created',
        payload: { ...(created as Record<string, unknown>), createdAtMs: annCreatedAtMs, tag: pushTag },
      });
      broadcastToAllUsers({
        type: 'notification:new',
        payload: {
          title: notifTitle,
          body: notifFullBody,
          category: type === 'material' ? 'material' : 'announcement',
          linkTab: 'home',
          linkUrl,
          announcementId,
          tag: pushTag,
          createdAtMs: annCreatedAtMs,
          createdBy: user.id,
        },
      });
      res.status(201).json({ announcement: created });
    }
  );

  app.delete('/api/announcements/:id', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const id = Number(req.params.id);
    db.prepare('DELETE FROM announcements WHERE id = ?').run(id);
    broadcastToAllUsers({ type: 'announcement:deleted', payload: { id } });
    res.json({ ok: true });
  });

  // ---------------- TEXTBOOKS & STUDY Q&A ----------------
  app.get('/api/textbooks-qa', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const lang = normalizeLang(req.query.lang);
    const isPrivileged = req.user!.role === 'teacher' || req.user!.isAdmin;

    const chapterRows = db
      .prepare(
        `SELECT c.chapter_number, c.title, c.description,
                c.title_ku, c.description_ku, c.title_ar, c.description_ar,
                c.updated_at,
                COUNT(q.id) AS question_count
         FROM chapters c
         LEFT JOIN questions q ON q.scope = 'chapter' AND q.chapter_number = c.chapter_number
         GROUP BY c.chapter_number
         ORDER BY c.chapter_number ASC`
      )
      .all() as RawChapterRow[];

    const chapters = chapterRows.map((row) => pickLocalizedChapter(row, lang));

    interface RawTextbookResourceRow {
      id: number;
      chapter_number: number | null;
      title: string;
      title_ku: string;
      title_ar: string;
      summary: string;
      summary_ku: string;
      summary_ar: string;
      key_formulas: string;
      resource_type: 'textbook' | 'guide' | 'summary' | 'slides';
      attachment_name: string | null;
      attachment_url: string | null;
      attachment_mime: string | null;
      external_url: string | null;
      created_at: string;
    }

    const rawResources = db
      .prepare(
        `SELECT id, chapter_number, title, title_ku, title_ar, summary, summary_ku, summary_ar,
                key_formulas, resource_type, attachment_name, attachment_url, attachment_mime,
                external_url, created_at
         FROM textbook_resources
         ORDER BY COALESCE(chapter_number, 0) ASC, id ASC`
      )
      .all() as RawTextbookResourceRow[];

    const resources = rawResources.map((r) => {
      const locTitle =
        lang === 'ku'
          ? (r.title_ku || '').trim() || r.title
          : lang === 'ar'
          ? (r.title_ar || '').trim() || r.title
          : r.title;
      const locSummary =
        lang === 'ku'
          ? normalizeScientificUnits((r.summary_ku || '').trim() || r.summary)
          : lang === 'ar'
          ? normalizeScientificUnits((r.summary_ar || '').trim() || r.summary)
          : r.summary;
      return {
        id: r.id,
        chapter_number: r.chapter_number,
        title: locTitle,
        summary: locSummary,
        key_formulas: r.key_formulas || '',
        resource_type: r.resource_type,
        attachment_name: r.attachment_name,
        attachment_url: r.attachment_url,
        attachment_mime: r.attachment_mime,
        external_url: r.external_url,
        created_at: r.created_at,
        ...(isPrivileged ? { raw_title: r.title, raw_summary: r.summary } : {}),
      };
    });

    interface RawStudyQARow {
      id: number;
      chapter_number: number;
      question_text: string;
      question_text_ku: string;
      question_text_ar: string;
      answer_text: string;
      answer_text_ku: string;
      answer_text_ar: string;
      explanation_text: string;
      explanation_text_ku: string;
      explanation_text_ar: string;
      source_label: string;
      created_at: string;
    }

    const rawStudyQa = db
      .prepare(
        `SELECT id, chapter_number,
                question_text, question_text_ku, question_text_ar,
                answer_text, answer_text_ku, answer_text_ar,
                explanation_text, explanation_text_ku, explanation_text_ar,
                source_label, created_at
         FROM textbook_study_qa
         ORDER BY chapter_number ASC, id ASC`
      )
      .all() as RawStudyQARow[];

    const studyQa = rawStudyQa.map((q) => {
      const qt =
        lang === 'ku'
          ? normalizeScientificUnits((q.question_text_ku || '').trim() || q.question_text)
          : lang === 'ar'
          ? normalizeScientificUnits((q.question_text_ar || '').trim() || q.question_text)
          : q.question_text;
      const ans =
        lang === 'ku'
          ? normalizeScientificUnits((q.answer_text_ku || '').trim() || q.answer_text)
          : lang === 'ar'
          ? normalizeScientificUnits((q.answer_text_ar || '').trim() || q.answer_text)
          : q.answer_text;
      const exp =
        lang === 'ku'
          ? normalizeScientificUnits((q.explanation_text_ku || '').trim() || q.explanation_text)
          : lang === 'ar'
          ? normalizeScientificUnits((q.explanation_text_ar || '').trim() || q.explanation_text)
          : q.explanation_text;
      return {
        id: q.id,
        chapter_number: q.chapter_number,
        question_text: qt,
        answer_text: ans,
        explanation_text: exp,
        source_label: q.source_label || 'Textbook Study Guide',
        created_at: q.created_at,
        ...(isPrivileged
          ? {
              raw_question_text: q.question_text,
              raw_answer_text: q.answer_text,
              raw_explanation_text: q.explanation_text,
            }
          : {}),
      };
    });

    const rawQuestions = db
      .prepare(
        `SELECT q.id, q.scope, q.chapter_number,
                c.title AS chapter_title, c.title_ku AS chapter_title_ku, c.title_ar AS chapter_title_ar,
                q.question_text, q.option_a, q.option_b, q.option_c, q.option_d, q.correct_option, q.explanation,
                q.question_text_ku, q.option_a_ku, q.option_b_ku, q.option_c_ku, q.option_d_ku, q.explanation_ku,
                q.question_text_ar, q.option_a_ar, q.option_b_ar, q.option_c_ar, q.option_d_ar, q.explanation_ar,
                q.created_at
         FROM questions q
         LEFT JOIN chapters c ON c.chapter_number = q.chapter_number
         ORDER BY CASE WHEN q.scope = 'chapter' THEN 0 ELSE 1 END, COALESCE(q.chapter_number, 99) ASC, q.id ASC`
      )
      .all() as RawQuestionRow[];

    const curriculumQa = rawQuestions.map((row) => {
      const loc = getLocalizedQuestionFields(row, lang);
      const optMap: Record<'A' | 'B' | 'C' | 'D', string> = {
        A: loc.optionA,
        B: loc.optionB,
        C: loc.optionC,
        D: loc.optionD,
      };
      const correctOptionText = optMap[row.correct_option] || '';
      const storedExp = (loc.explanation || '').trim();
      const fallbackExp =
        lang === 'ku'
          ? `هەڵبژاردنی ${row.correct_option} («${correctOptionText}») وەڵامە دروستەکەی ئەم پرسیارەیە.`
          : lang === 'ar'
          ? `الخيار ${row.correct_option} («${correctOptionText}») هو الإجابة الصحيحة لهذا السؤال.`
          : `Option ${row.correct_option} ("${correctOptionText}") is the correct answer for this curriculum question.`;

      return {
        id: row.id,
        scope: row.scope,
        chapter_number: row.chapter_number,
        chapter_title: loc.chapterTitle,
        question_text: loc.questionText,
        option_a: loc.optionA,
        option_b: loc.optionB,
        option_c: loc.optionC,
        option_d: loc.optionD,
        correct_option: row.correct_option,
        correct_option_text: correctOptionText,
        explanation: storedExp || fallbackExp,
        created_at: row.created_at,
      };
    });

    const materials = db
      .prepare(
        `SELECT a.*, u.name AS author_name
         FROM announcements a
         LEFT JOIN users u ON u.id = a.created_by
         WHERE a.type = 'material'
         ORDER BY a.id DESC`
      )
      .all();

    res.json({ chapters, resources, studyQa, curriculumQa, materials });
  });

  app.post(
    '/api/textbooks-qa/resources',
    requireTeacher,
    upload.single('file'),
    (req: AuthenticatedRequest, res: Response) => {
      const user = req.user!;
      const chapterRaw = req.body?.chapterNumber;
      const chapterNumber =
        chapterRaw === '' || chapterRaw === null || chapterRaw === undefined || chapterRaw === 'all'
          ? null
          : Number(chapterRaw);
      if (
        chapterNumber !== null &&
        (!Number.isInteger(chapterNumber) || chapterNumber < 1 || chapterNumber > 11)
      ) {
        res.status(400).json({ error: 'Chapter number must be between 1 and 11, or general.' });
        return;
      }

      const title = String(req.body?.title || '').trim();
      const summary = String(req.body?.summary || '').trim();
      const keyFormulas = String(req.body?.keyFormulas || '').trim();
      const externalUrl = String(req.body?.externalUrl || '').trim() || null;
      const rawType = String(req.body?.resourceType || 'guide');
      const resourceType = ['textbook', 'guide', 'summary', 'slides'].includes(rawType)
        ? rawType
        : 'guide';

      if (!title) {
        res.status(400).json({ error: 'Resource title is required.' });
        return;
      }

      const attachmentName = req.file ? req.file.originalname : null;
      const attachmentUrl = req.file ? `/uploads/${req.file.filename}` : null;
      const attachmentMime = req.file ? req.file.mimetype : null;

      const result = db
        .prepare(
          `INSERT INTO textbook_resources
           (chapter_number, title, summary, key_formulas, resource_type, attachment_name, attachment_url, attachment_mime, external_url, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          chapterNumber,
          title,
          summary,
          keyFormulas,
          resourceType,
          attachmentName,
          attachmentUrl,
          attachmentMime,
          externalUrl,
          user.id
        );

      const resourceId = Number(result.lastInsertRowid);
      const resourceTag = `grade9hub-material-${resourceId}`;
      const resourceUrl = chapterNumber
        ? `/?tab=textbooks-qa&chapter=${chapterNumber}`
        : '/?tab=textbooks-qa';
      const resourceFullBody = chapterNumber
        ? `Added to Chapter ${chapterNumber} in Textbooks & Study Q&A.${summary ? `\n\n${summary}` : ''}`
        : `Added to Grade 9 Textbooks & Study Q&A.${summary ? `\n\n${summary}` : ''}`;

      notifyAllStudents({
        title: `New Textbook Material: ${title}`,
        body: resourceFullBody,
        pushBody: (chapterNumber
          ? `Added to Chapter ${chapterNumber} in Textbooks & Study Q&A.`
          : 'Added to Grade 9 Textbooks & Study Q&A.'
        ).slice(0, 160),
        category: 'material',
        linkTab: 'textbooks-qa',
        linkUrl: resourceUrl,
        tag: resourceTag,
        excludeUserId: user.id,
        includeTeachers: true,
        data: { resourceId, chapterNumber },
        localizedFactory: (lang: PushLang) => ({
          title:
            lang === 'ku'
              ? `سەرچاوەی خوێندنی نوێ: ${title}`
              : lang === 'ar'
              ? `مادة دراسية جديدة: ${title}`
              : `New Textbook Material: ${title}`,
          body:
            lang === 'ku'
              ? chapterNumber
                ? `زیادکرا بۆ بەشی ${chapterNumber} لە کتێب و پرسیار و وەڵام.`
                : 'زیادکرا بۆ بەشی کتێب و پرسیار و وەڵام.'
              : lang === 'ar'
              ? chapterNumber
                ? `أضيفت إلى الفصل ${chapterNumber} في الكتب الدراسية.`
                : 'أضيفت إلى قسم الكتب الدراسية والأسئلة.'
              : chapterNumber
              ? `Added to Chapter ${chapterNumber} in Textbooks & Study Q&A.`
              : 'Added to Grade 9 Textbooks & Study Q&A.',
          fullBody: resourceFullBody,
          url: resourceUrl,
          tab: 'textbooks-qa',
          tag: resourceTag,
          lang,
          dir: lang === 'en' ? 'ltr' : 'rtl',
          data: { resourceId, chapterNumber },
        }),
      });

      checkpointDatabase();
      writeRecoverySnapshotSync('textbook-resource-added');
      const created = db
        .prepare('SELECT * FROM textbook_resources WHERE id = ?')
        .get(result.lastInsertRowid);
      res.status(201).json({ resource: created });
    }
  );

  app.delete(
    '/api/textbooks-qa/resources/:id',
    requireTeacher,
    (req: AuthenticatedRequest, res: Response) => {
      const id = Number(req.params.id);
      const result = db.prepare('DELETE FROM textbook_resources WHERE id = ?').run(id);
      if (result.changes === 0) {
        res.status(404).json({ error: 'Textbook resource not found.' });
        return;
      }
      checkpointDatabase();
      writeRecoverySnapshotSync('textbook-resource-deleted');
      res.json({ ok: true });
    }
  );

  app.post('/api/textbooks-qa/qa', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const chapterNumber = Number(req.body?.chapterNumber);
    const questionText = String(req.body?.questionText || '').trim();
    const answerText = String(req.body?.answerText || '').trim();
    const explanationText = String(req.body?.explanationText || '').trim();
    const sourceLabel = String(req.body?.sourceLabel || '').trim() || 'Textbook Study Guide';

    if (!Number.isInteger(chapterNumber) || chapterNumber < 1 || chapterNumber > 11) {
      res.status(400).json({ error: 'Chapter number must be between 1 and 11.' });
      return;
    }
    if (!questionText || !answerText) {
      res.status(400).json({ error: 'Both study question and answer are required.' });
      return;
    }

    const result = db
      .prepare(
        `INSERT INTO textbook_study_qa
         (chapter_number, question_text, answer_text, explanation_text, source_label, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(chapterNumber, questionText, answerText, explanationText, sourceLabel, user.id);

    checkpointDatabase();
    writeRecoverySnapshotSync('textbook-qa-added');
    const created = db
      .prepare('SELECT * FROM textbook_study_qa WHERE id = ?')
      .get(result.lastInsertRowid);
    res.status(201).json({ qa: created });
  });

  app.put('/api/textbooks-qa/qa/:id', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT id FROM textbook_study_qa WHERE id = ?').get(id);
    if (!existing) {
      res.status(404).json({ error: 'Study Q&A not found.' });
      return;
    }

    const chapterNumber = Number(req.body?.chapterNumber);
    const questionText = String(req.body?.questionText || '').trim();
    const answerText = String(req.body?.answerText || '').trim();
    const explanationText = String(req.body?.explanationText || '').trim();
    const sourceLabel = String(req.body?.sourceLabel || '').trim() || 'Textbook Study Guide';

    if (!Number.isInteger(chapterNumber) || chapterNumber < 1 || chapterNumber > 11) {
      res.status(400).json({ error: 'Chapter number must be between 1 and 11.' });
      return;
    }
    if (!questionText || !answerText) {
      res.status(400).json({ error: 'Both study question and answer are required.' });
      return;
    }

    db.prepare(
      `UPDATE textbook_study_qa
       SET chapter_number = ?, question_text = ?, question_text_ku = '', question_text_ar = '',
           answer_text = ?, answer_text_ku = '', answer_text_ar = '',
           explanation_text = ?, explanation_text_ku = '', explanation_text_ar = '',
           source_label = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).run(chapterNumber, questionText, answerText, explanationText, sourceLabel, id);

    checkpointDatabase();
    writeRecoverySnapshotSync('textbook-qa-updated');
    const updated = db.prepare('SELECT * FROM textbook_study_qa WHERE id = ?').get(id);
    res.json({ qa: updated });
  });

  app.delete('/api/textbooks-qa/qa/:id', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const id = Number(req.params.id);
    const result = db.prepare('DELETE FROM textbook_study_qa WHERE id = ?').run(id);
    if (result.changes === 0) {
      res.status(404).json({ error: 'Study Q&A not found.' });
      return;
    }
    checkpointDatabase();
    writeRecoverySnapshotSync('textbook-qa-deleted');
    res.json({ ok: true });
  });

  // ---------------- CHAPTER & SECTION Q&A ----------------
  interface RawChapterSectionQARow {
    id: number;
    chapter_id: number;
    category: 'exercises' | 'section_review' | 'chapter_review';
    section_id: string;
    section_title: string;
    section_title_ku: string;
    section_title_ar: string;
    question_text: string;
    question_text_ku: string;
    question_text_ar: string;
    answer_text: string;
    answer_text_ku: string;
    answer_text_ar: string;
    explanation_text: string;
    explanation_text_ku: string;
    explanation_text_ar: string;
    source_label: string;
    sort_order: number;
    created_at: string;
  }

  const formatChapterSectionQARow = (
    row: RawChapterSectionQARow,
    lang: SupportedLang,
    isPrivileged: boolean
  ) => {
    const locSectionTitle =
      lang === 'ku'
        ? (row.section_title_ku || '').trim() || row.section_title || ''
        : lang === 'ar'
        ? (row.section_title_ar || '').trim() || row.section_title || ''
        : row.section_title || '';
    const locQuestion =
      lang === 'ku'
        ? normalizeScientificUnits((row.question_text_ku || '').trim() || row.question_text)
        : lang === 'ar'
        ? normalizeScientificUnits((row.question_text_ar || '').trim() || row.question_text)
        : row.question_text;
    const locAnswer =
      lang === 'ku'
        ? normalizeScientificUnits((row.answer_text_ku || '').trim() || row.answer_text)
        : lang === 'ar'
        ? normalizeScientificUnits((row.answer_text_ar || '').trim() || row.answer_text)
        : row.answer_text;
    const locExplanation =
      lang === 'ku'
        ? normalizeScientificUnits((row.explanation_text_ku || '').trim() || row.explanation_text || '')
        : lang === 'ar'
        ? normalizeScientificUnits((row.explanation_text_ar || '').trim() || row.explanation_text || '')
        : row.explanation_text || '';

    return {
      id: row.id,
      chapterId: row.chapter_id,
      category: row.category,
      sectionId: row.section_id || '',
      sectionTitle: locSectionTitle,
      questionText: locQuestion,
      answerText: locAnswer,
      explanationText: locExplanation,
      sourceLabel: row.source_label || '',
      sortOrder: row.sort_order ?? 0,
      createdAt: row.created_at,
      ...(isPrivileged
        ? {
            raw_section_title: row.section_title || '',
            raw_question_text: row.question_text,
            raw_answer_text: row.answer_text,
            raw_explanation_text: row.explanation_text || '',
            section_title_ku: row.section_title_ku || '',
            section_title_ar: row.section_title_ar || '',
            question_text_ku: row.question_text_ku || '',
            question_text_ar: row.question_text_ar || '',
            answer_text_ku: row.answer_text_ku || '',
            answer_text_ar: row.answer_text_ar || '',
            explanation_text_ku: row.explanation_text_ku || '',
            explanation_text_ar: row.explanation_text_ar || '',
          }
        : {}),
    };
  };

  const VALID_CHAPTER_QA_CATEGORIES = new Set(['exercises', 'section_review', 'chapter_review']);

  app.get('/api/chapter-section-qa', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const lang = normalizeLang(req.query.lang);
    const isPrivileged = req.user!.role === 'teacher' || req.user!.isAdmin;
    const rawChapterId = req.query.chapterId ? Number(req.query.chapterId) : null;
    const rawCategory =
      typeof req.query.category === 'string' && VALID_CHAPTER_QA_CATEGORIES.has(req.query.category)
        ? req.query.category
        : null;

    const whereClauses: string[] = [];
    const params: unknown[] = [];
    if (rawChapterId !== null && Number.isInteger(rawChapterId) && rawChapterId >= 1 && rawChapterId <= 11) {
      whereClauses.push('chapter_id = ?');
      params.push(rawChapterId);
    }
    if (rawCategory) {
      whereClauses.push('category = ?');
      params.push(rawCategory);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT id, chapter_id, category, section_id,
                section_title, section_title_ku, section_title_ar,
                question_text, question_text_ku, question_text_ar,
                answer_text, answer_text_ku, answer_text_ar,
                explanation_text, explanation_text_ku, explanation_text_ar,
                source_label, sort_order, created_at
         FROM chapter_section_qa
         ${whereSql}
         ORDER BY chapter_id ASC, sort_order ASC, id ASC`
      )
      .all(...params) as RawChapterSectionQARow[];

    const items = rows.map((row) => formatChapterSectionQARow(row, lang, isPrivileged));

    const countRows = db
      .prepare(
        `SELECT chapter_id, category, COUNT(*) AS cnt
         FROM chapter_section_qa
         GROUP BY chapter_id, category`
      )
      .all() as Array<{
      chapter_id: number;
      category: 'exercises' | 'section_review' | 'chapter_review';
      cnt: number;
    }>;

    const countsMap = new Map<
      number,
      { chapterId: number; exercises: number; section_review: number; chapter_review: number; total: number }
    >();
    for (let ch = 1; ch <= 11; ch += 1) {
      countsMap.set(ch, {
        chapterId: ch,
        exercises: 0,
        section_review: 0,
        chapter_review: 0,
        total: 0,
      });
    }
    let totalCount = 0;
    for (const r of countRows) {
      const bucket = countsMap.get(r.chapter_id);
      if (!bucket) continue;
      bucket[r.category] = r.cnt;
      bucket.total += r.cnt;
      totalCount += r.cnt;
    }

    const attWhereClauses: string[] = [];
    const attParams: unknown[] = [];
    if (rawChapterId !== null && Number.isInteger(rawChapterId) && rawChapterId >= 1 && rawChapterId <= 11) {
      attWhereClauses.push('chapter_id = ?');
      attParams.push(rawChapterId);
    }
    if (rawCategory) {
      attWhereClauses.push('category = ?');
      attParams.push(rawCategory);
    }
    const attWhereSql = attWhereClauses.length > 0 ? `WHERE ${attWhereClauses.join(' AND ')}` : '';
    const attachmentRows = db
      .prepare(
        `SELECT id, chapter_id, category, section_id, section_title, title, description, page_range,
                file_type, mime_type, file_name, file_url, size_bytes, sort_order, created_at
         FROM chapter_qa_attachments
         ${attWhereSql}
         ORDER BY chapter_id ASC, sort_order ASC, id ASC`
      )
      .all(...attParams) as Array<{
      id: number;
      chapter_id: number;
      category: 'exercises' | 'section_review' | 'chapter_review';
      section_id: string;
      section_title: string;
      title: string;
      description: string;
      page_range: string;
      file_type: 'pdf' | 'image';
      mime_type: string;
      file_name: string;
      file_url: string;
      size_bytes: number;
      sort_order: number;
      created_at: string;
    }>;

    const attachments = attachmentRows.map((a) => ({
      id: `db-${a.id}`,
      chapterId: a.chapter_id,
      category: a.category,
      sectionId: a.section_id || '',
      sectionTitle: a.section_title || '',
      title: a.title || a.file_name,
      description: a.description || '',
      pageRange: a.page_range || '',
      fileType: a.file_type,
      mimeType: a.mime_type || (a.file_type === 'pdf' ? 'application/pdf' : 'image/jpeg'),
      url: a.file_url,
      fileName: a.file_name,
      sizeBytes: a.size_bytes || 0,
      sortOrder: a.sort_order ?? 0,
      source: 'teacher' as const,
      createdAt: a.created_at,
    }));

    res.json({
      items,
      attachments,
      countsByChapter: Array.from(countsMap.values()),
      totalCount,
    });
  });

  const ALLOWED_CHAPTER_QA_ATTACHMENT_EXTS = new Set(['.pdf', '.png', '.jpg', '.jpeg', '.webp']);
  const ALLOWED_CHAPTER_QA_ATTACHMENT_MIMES = new Set([
    'application/pdf',
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/webp',
  ]);

  app.post(
    '/api/chapter-section-qa/attachments',
    requireTeacher,
    upload.array('files', 12),
    (req: AuthenticatedRequest, res: Response) => {
      const user = req.user!;
      const files = Array.isArray(req.files) ? (req.files as Express.Multer.File[]) : [];
      const cleanupUploaded = () => {
        for (const f of files) {
          try {
            if (f.path && fs.existsSync(f.path)) fs.unlinkSync(f.path);
          } catch {
            // ignore cleanup errors
          }
        }
      };

      const chapterId = Number(req.body?.chapterId);
      const category = String(req.body?.category || '').trim();
      const sectionId = String(req.body?.sectionId || '').trim().slice(0, 40);
      const sectionTitle = String(req.body?.sectionTitle || '').trim().slice(0, 160);
      const customTitle = String(req.body?.title || '').trim().slice(0, 180);
      const description = String(req.body?.description || '').trim().slice(0, 400);
      const pageRange = String(req.body?.pageRange || '').trim().slice(0, 60);

      if (!Number.isInteger(chapterId) || chapterId < 1 || chapterId > 11) {
        cleanupUploaded();
        res.status(400).json({ error: 'Chapter ID must be between 1 and 11.' });
        return;
      }
      if (!VALID_CHAPTER_QA_CATEGORIES.has(category)) {
        cleanupUploaded();
        res.status(400).json({ error: 'Category must be exercises, section_review, or chapter_review.' });
        return;
      }
      if (files.length === 0) {
        res.status(400).json({ error: 'Please select one or more PDF, PNG, JPG, or WebP files.' });
        return;
      }

      for (const f of files) {
        const ext = path.extname(f.originalname || '').toLowerCase();
        const mime = String(f.mimetype || '').toLowerCase();
        if (
          !ALLOWED_CHAPTER_QA_ATTACHMENT_EXTS.has(ext) &&
          !ALLOWED_CHAPTER_QA_ATTACHMENT_MIMES.has(mime)
        ) {
          cleanupUploaded();
          res.status(400).json({
            error: 'Only PDF, PNG, JPG, and WebP answer files are supported.',
          });
          return;
        }
      }

      const insertStmt = db.prepare(
        `INSERT INTO chapter_qa_attachments
         (chapter_id, category, section_id, section_title, title, description, page_range,
          file_type, mime_type, file_name, file_url, size_bytes, sort_order, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      const createdAttachments: Array<Record<string, unknown>> = [];
      const insertAll = db.transaction(() => {
        files.forEach((f, idx) => {
          const ext = path.extname(f.originalname || '').toLowerCase();
          const mime = String(f.mimetype || '').toLowerCase();
          const isPdf = ext === '.pdf' || mime === 'application/pdf';
          const resolvedMime = isPdf
            ? 'application/pdf'
            : mime && mime.startsWith('image/') && !mime.includes('svg')
            ? mime
            : ext === '.png'
            ? 'image/png'
            : ext === '.webp'
            ? 'image/webp'
            : 'image/jpeg';
          const safeOriginal = path.basename(f.originalname || (isPdf ? 'answer.pdf' : 'answer.jpg'));
          const baseTitle = safeOriginal.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
          const resolvedTitle =
            files.length === 1 && customTitle
              ? customTitle
              : customTitle
              ? `${customTitle} (${idx + 1})`
              : baseTitle || safeOriginal;
          const fileUrl = `/uploads/${f.filename}`;

          const info = insertStmt.run(
            chapterId,
            category,
            category === 'chapter_review' ? '' : sectionId,
            category === 'chapter_review' ? '' : sectionTitle,
            resolvedTitle,
            description,
            pageRange,
            isPdf ? 'pdf' : 'image',
            resolvedMime,
            safeOriginal,
            fileUrl,
            f.size || 0,
            idx,
            user.id
          );

          createdAttachments.push({
            id: `db-${info.lastInsertRowid}`,
            chapterId,
            category,
            sectionId: category === 'chapter_review' ? '' : sectionId,
            sectionTitle: category === 'chapter_review' ? '' : sectionTitle,
            title: resolvedTitle,
            description,
            pageRange,
            fileType: isPdf ? 'pdf' : 'image',
            mimeType: resolvedMime,
            url: fileUrl,
            fileName: safeOriginal,
            sizeBytes: f.size || 0,
            sortOrder: idx,
            source: 'teacher',
            createdAt: new Date().toISOString(),
          });
        });
      });

      insertAll();
      checkpointDatabase();
      writeRecoverySnapshotSync('chapter-qa-attachments-added');
      res.status(201).json({ attachments: createdAttachments });
    }
  );

  app.delete(
    '/api/chapter-section-qa/attachments/:id',
    requireTeacher,
    (req: AuthenticatedRequest, res: Response) => {
      const rawId = String(req.params.id || '').replace(/^db-/, '');
      const id = Number(rawId);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: 'Invalid attachment ID.' });
        return;
      }
      const existing = db
        .prepare('SELECT id, file_url FROM chapter_qa_attachments WHERE id = ?')
        .get(id) as { id: number; file_url: string } | undefined;
      if (!existing) {
        res.status(404).json({ error: 'Attachment not found.' });
        return;
      }
      db.prepare('DELETE FROM chapter_qa_attachments WHERE id = ?').run(id);
      if (existing.file_url && existing.file_url.startsWith('/uploads/')) {
        const filePath = path.join(uploadsDir, path.basename(existing.file_url));
        try {
          if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        } catch {
          // ignore disk unlink error
        }
      }
      checkpointDatabase();
      writeRecoverySnapshotSync('chapter-qa-attachment-deleted');
      res.json({ ok: true });
    }
  );

  app.post('/api/chapter-section-qa', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const chapterId = Number(req.body?.chapterId);
    const category = String(req.body?.category || '').trim();
    const sectionId = String(req.body?.sectionId || '').trim().slice(0, 40);
    const sectionTitle = String(req.body?.sectionTitle || '').trim().slice(0, 160);
    const sectionTitleKu = String(req.body?.sectionTitleKu || '').trim().slice(0, 160);
    const sectionTitleAr = String(req.body?.sectionTitleAr || '').trim().slice(0, 160);
    const questionText = String(req.body?.questionText || '').trim();
    const questionTextKu = String(req.body?.questionTextKu || '').trim();
    const questionTextAr = String(req.body?.questionTextAr || '').trim();
    const answerText = String(req.body?.answerText || '').trim();
    const answerTextKu = String(req.body?.answerTextKu || '').trim();
    const answerTextAr = String(req.body?.answerTextAr || '').trim();
    const explanationText = String(req.body?.explanationText || '').trim();
    const explanationTextKu = String(req.body?.explanationTextKu || '').trim();
    const explanationTextAr = String(req.body?.explanationTextAr || '').trim();
    const sourceLabel = String(req.body?.sourceLabel || '').trim().slice(0, 120);
    const sortOrderRaw = Number(req.body?.sortOrder ?? 0);
    const sortOrder = Number.isFinite(sortOrderRaw) ? Math.round(sortOrderRaw) : 0;

    if (!Number.isInteger(chapterId) || chapterId < 1 || chapterId > 11) {
      res.status(400).json({ error: 'Chapter ID must be between 1 and 11.' });
      return;
    }
    if (!VALID_CHAPTER_QA_CATEGORIES.has(category)) {
      res.status(400).json({ error: 'Category must be exercises, section_review, or chapter_review.' });
      return;
    }
    if (!questionText || !answerText) {
      res.status(400).json({ error: 'Both question and answer are required.' });
      return;
    }

    const result = db
      .prepare(
        `INSERT INTO chapter_section_qa
         (chapter_id, category, section_id,
          section_title, section_title_ku, section_title_ar,
          question_text, question_text_ku, question_text_ar,
          answer_text, answer_text_ku, answer_text_ar,
          explanation_text, explanation_text_ku, explanation_text_ar,
          source_label, sort_order, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        chapterId,
        category,
        category === 'chapter_review' ? '' : sectionId,
        category === 'chapter_review' ? '' : sectionTitle,
        category === 'chapter_review' ? '' : sectionTitleKu,
        category === 'chapter_review' ? '' : sectionTitleAr,
        questionText,
        questionTextKu,
        questionTextAr,
        answerText,
        answerTextKu,
        answerTextAr,
        explanationText,
        explanationTextKu,
        explanationTextAr,
        sourceLabel,
        sortOrder,
        user.id
      );

    checkpointDatabase();
    writeRecoverySnapshotSync('chapter-section-qa-added');
    const created = db
      .prepare('SELECT * FROM chapter_section_qa WHERE id = ?')
      .get(result.lastInsertRowid) as RawChapterSectionQARow;
    res.status(201).json({
      item: formatChapterSectionQARow(created, normalizeLang(req.query.lang), true),
    });
  });

  app.put('/api/chapter-section-qa/:id', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid Q&A ID.' });
      return;
    }
    const existing = db
      .prepare('SELECT * FROM chapter_section_qa WHERE id = ?')
      .get(id) as RawChapterSectionQARow | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Chapter Q&A item not found.' });
      return;
    }

    const chapterId = Number(req.body?.chapterId ?? existing.chapter_id);
    const category = String(req.body?.category ?? existing.category).trim();
    const sectionId = String(req.body?.sectionId ?? existing.section_id).trim().slice(0, 40);
    const sectionTitle = String(req.body?.sectionTitle ?? existing.section_title).trim().slice(0, 160);
    const sectionTitleKu =
      req.body?.sectionTitleKu !== undefined
        ? String(req.body.sectionTitleKu || '').trim().slice(0, 160)
        : existing.section_title_ku || '';
    const sectionTitleAr =
      req.body?.sectionTitleAr !== undefined
        ? String(req.body.sectionTitleAr || '').trim().slice(0, 160)
        : existing.section_title_ar || '';
    const questionText = String(req.body?.questionText ?? existing.question_text).trim();
    const questionTextKu =
      req.body?.questionTextKu !== undefined
        ? String(req.body.questionTextKu || '').trim()
        : existing.question_text_ku || '';
    const questionTextAr =
      req.body?.questionTextAr !== undefined
        ? String(req.body.questionTextAr || '').trim()
        : existing.question_text_ar || '';
    const answerText = String(req.body?.answerText ?? existing.answer_text).trim();
    const answerTextKu =
      req.body?.answerTextKu !== undefined
        ? String(req.body.answerTextKu || '').trim()
        : existing.answer_text_ku || '';
    const answerTextAr =
      req.body?.answerTextAr !== undefined
        ? String(req.body.answerTextAr || '').trim()
        : existing.answer_text_ar || '';
    const explanationText = String(req.body?.explanationText ?? existing.explanation_text).trim();
    const explanationTextKu =
      req.body?.explanationTextKu !== undefined
        ? String(req.body.explanationTextKu || '').trim()
        : existing.explanation_text_ku || '';
    const explanationTextAr =
      req.body?.explanationTextAr !== undefined
        ? String(req.body.explanationTextAr || '').trim()
        : existing.explanation_text_ar || '';
    const sourceLabel = String(req.body?.sourceLabel ?? existing.source_label).trim().slice(0, 120);
    const sortOrderRaw = Number(req.body?.sortOrder ?? existing.sort_order ?? 0);
    const sortOrder = Number.isFinite(sortOrderRaw) ? Math.round(sortOrderRaw) : 0;

    if (!Number.isInteger(chapterId) || chapterId < 1 || chapterId > 11) {
      res.status(400).json({ error: 'Chapter ID must be between 1 and 11.' });
      return;
    }
    if (!VALID_CHAPTER_QA_CATEGORIES.has(category)) {
      res.status(400).json({ error: 'Category must be exercises, section_review, or chapter_review.' });
      return;
    }
    if (!questionText || !answerText) {
      res.status(400).json({ error: 'Both question and answer are required.' });
      return;
    }

    db.prepare(
      `UPDATE chapter_section_qa
       SET chapter_id = ?, category = ?, section_id = ?,
           section_title = ?, section_title_ku = ?, section_title_ar = ?,
           question_text = ?, question_text_ku = ?, question_text_ar = ?,
           answer_text = ?, answer_text_ku = ?, answer_text_ar = ?,
           explanation_text = ?, explanation_text_ku = ?, explanation_text_ar = ?,
           source_label = ?, sort_order = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).run(
      chapterId,
      category,
      category === 'chapter_review' ? '' : sectionId,
      category === 'chapter_review' ? '' : sectionTitle,
      category === 'chapter_review' ? '' : sectionTitleKu,
      category === 'chapter_review' ? '' : sectionTitleAr,
      questionText,
      questionTextKu,
      questionTextAr,
      answerText,
      answerTextKu,
      answerTextAr,
      explanationText,
      explanationTextKu,
      explanationTextAr,
      sourceLabel,
      sortOrder,
      id
    );

    checkpointDatabase();
    writeRecoverySnapshotSync('chapter-section-qa-updated');
    const updated = db
      .prepare('SELECT * FROM chapter_section_qa WHERE id = ?')
      .get(id) as RawChapterSectionQARow;
    res.json({
      item: formatChapterSectionQARow(updated, normalizeLang(req.query.lang), true),
    });
  });

  app.delete('/api/chapter-section-qa/:id', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'Invalid Q&A ID.' });
      return;
    }
    const result = db.prepare('DELETE FROM chapter_section_qa WHERE id = ?').run(id);
    if (result.changes === 0) {
      res.status(404).json({ error: 'Chapter Q&A item not found.' });
      return;
    }
    checkpointDatabase();
    writeRecoverySnapshotSync('chapter-section-qa-deleted');
    res.json({ ok: true });
  });

  // ---------------- ASK YOUR TEACHER MESSAGING ----------------
  app.get('/api/messages/threads', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const isPrivileged = user.role === 'teacher' || user.isAdmin;

    if (isPrivileged) {
      const threads = db
        .prepare(
          `SELECT u.id AS student_id, u.name AS student_name, u.email AS student_email, u.grade AS student_grade, u.avatar_url AS student_avatar_url,
                  u.last_active_at AS student_last_active_at,
                  MAX(m.created_at) AS last_message_at,
                  (SELECT tm.message_text FROM teacher_messages tm WHERE tm.student_id = u.id ORDER BY tm.id DESC LIMIT 1) AS last_message_text,
                  (SELECT tm.attachment_name FROM teacher_messages tm WHERE tm.student_id = u.id ORDER BY tm.id DESC LIMIT 1) AS last_attachment_name,
                  SUM(CASE WHEN m.sender_role = 'student' AND m.is_read_by_recipient = 0 THEN 1 ELSE 0 END) AS unread_count
           FROM users u
           JOIN teacher_messages m ON m.student_id = u.id
           WHERE u.role = 'student'
           GROUP BY u.id
           ORDER BY last_message_at DESC`
        )
        .all() as Array<{
        student_id: number;
        student_name: string;
        student_email: string;
        student_grade: string;
        student_avatar_url: string;
        student_last_active_at: string;
        last_message_at: string;
        last_message_text: string | null;
        last_attachment_name: string | null;
        unread_count: number;
      }>;

      res.json({
        threads: threads.map((th) => ({
          ...th,
          student_online: isUserOnline(th.student_id),
        })),
      });
      return;
    }

    const unreadCountRow = db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM teacher_messages
         WHERE student_id = ? AND sender_role = 'teacher' AND is_read_by_recipient = 0`
      )
      .get(user.id) as { count: number };

    res.json({
      threads: [
        {
          student_id: user.id,
          student_name: user.name,
          student_email: user.email,
          student_grade: user.grade,
          student_avatar_url: user.avatar_url,
          student_online: isUserOnline(user.id),
          unread_count: unreadCountRow.count,
        },
      ],
    });
  });

  app.get('/api/messages/:studentId', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const isPrivileged = user.role === 'teacher' || user.isAdmin;
    const studentId = Number(req.params.studentId);

    if (!isPrivileged && user.id !== studentId) {
      res.status(403).json({ error: 'You can only view your own conversation with your teacher.' });
      return;
    }

    const messages = db
      .prepare(
        `SELECT m.*, u.name AS sender_name, u.avatar_url AS sender_avatar_url
         FROM teacher_messages m
         JOIN users u ON u.id = m.sender_id
         WHERE m.student_id = ?
         ORDER BY m.id ASC`
      )
      .all(studentId);

    // Mark incoming messages as read for the viewer
    if (isPrivileged) {
      db.prepare(
        `UPDATE teacher_messages SET is_read_by_recipient = 1
         WHERE student_id = ? AND sender_role = 'student' AND is_read_by_recipient = 0`
      ).run(studentId);
    } else {
      db.prepare(
        `UPDATE teacher_messages SET is_read_by_recipient = 1
         WHERE student_id = ? AND sender_role = 'teacher' AND is_read_by_recipient = 0`
      ).run(studentId);
    }

    res.json({ messages });
  });

  app.delete('/api/messages/:id', requireTeacher, (req: AuthenticatedRequest, res: Response) => {
    const id = Number(req.params.id);
    const existing = db
      .prepare('SELECT id, student_id FROM teacher_messages WHERE id = ?')
      .get(id) as { id: number; student_id: number } | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Message not found.' });
      return;
    }
    db.prepare('DELETE FROM teacher_messages WHERE id = ?').run(id);
    broadcastToUser(existing.student_id, {
      type: 'teacher:message_deleted',
      payload: { id, studentId: existing.student_id },
    });
    broadcastToAdmins({
      type: 'teacher:message_deleted',
      payload: { id, studentId: existing.student_id },
    });
    res.json({ ok: true });
  });

  app.post(
    '/api/messages',
    requireAuth,
    upload.single('attachment'),
    (req: AuthenticatedRequest, res: Response) => {
      const user = req.user!;
      const isPrivileged = user.role === 'teacher' || user.isAdmin;
      const messageText = String(req.body?.messageText || '').trim();
      const targetStudentId = isPrivileged ? Number(req.body?.studentId) : user.id;

      if (!targetStudentId || !Number.isInteger(targetStudentId)) {
        res.status(400).json({ error: 'Valid student conversation ID is required.' });
        return;
      }

      if (!messageText && !req.file) {
        res.status(400).json({ error: 'Please write a message or attach an image/file.' });
        return;
      }

      const attachmentName = req.file ? req.file.originalname : null;
      const attachmentUrl = req.file ? `/uploads/${req.file.filename}` : null;
      const attachmentMime = req.file ? req.file.mimetype : null;
      const attachmentSize = req.file ? req.file.size : null;

      const senderRole: 'student' | 'teacher' = isPrivileged ? 'teacher' : 'student';

      const result = db
        .prepare(
          `INSERT INTO teacher_messages (student_id, sender_id, sender_role, message_text, attachment_name, attachment_url, attachment_mime, attachment_size)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          targetStudentId,
          user.id,
          senderRole,
          messageText,
          attachmentName,
          attachmentUrl,
          attachmentMime,
          attachmentSize
        );

      const teacherMessageId = Number(result.lastInsertRowid);
      const teacherChatUrl = `/?tab=ask-teacher&studentId=${targetStudentId}`;
      const teacherChatTag = `grade9hub-teacher-${targetStudentId}-${teacherMessageId}`;
      const senderIcon = sanitizePushIconUrl(user.avatar_url);
      const fullNotifBody = messageText
        ? attachmentName
          ? `${messageText}\n\nAttachment: ${attachmentName}`
          : messageText
        : `Sent an attachment: ${attachmentName}`;
      const previewBody = messageText
        ? messageText.slice(0, 120)
        : `Sent an attachment: ${attachmentName}`;

      if (isPrivileged) {
        const senderDisplay = user.name || 'Mr. Kasrawan';
        notifySingleUser({
          userId: targetStudentId,
          title: `Reply from ${senderDisplay}`,
          body: fullNotifBody,
          pushBody: previewBody,
          category: 'reply',
          linkTab: 'ask-teacher',
          linkUrl: teacherChatUrl,
          tag: teacherChatTag,
          icon: senderIcon,
          data: { studentId: targetStudentId, messageId: teacherMessageId },
          localizedFactory: (lang: PushLang) => ({
            title:
              lang === 'ku'
                ? `وەڵام لە ${senderDisplay}`
                : lang === 'ar'
                ? `رد من ${senderDisplay}`
                : `Reply from ${senderDisplay}`,
            body: messageText
              ? messageText.slice(0, 120)
              : lang === 'ku'
              ? `هاوپێچێکی نارد: ${attachmentName}`
              : lang === 'ar'
              ? `أرسل مرفقاً: ${attachmentName}`
              : previewBody,
            fullBody: fullNotifBody,
            url: teacherChatUrl,
            tab: 'ask-teacher',
            tag: teacherChatTag,
            icon: senderIcon,
            lang,
            dir: lang === 'en' ? 'ltr' : 'rtl',
            data: { studentId: targetStudentId, messageId: teacherMessageId },
          }),
        });
      } else {
        const teachers = db
          .prepare("SELECT id FROM users WHERE role = 'teacher' OR is_admin = 1")
          .all() as Array<{ id: number }>;
        for (const t of teachers) {
          notifySingleUser({
            userId: t.id,
            title: `Question from ${user.name}`,
            body: fullNotifBody,
            pushBody: previewBody,
            category: 'reply',
            linkTab: 'ask-teacher',
            linkUrl: teacherChatUrl,
            tag: teacherChatTag,
            icon: senderIcon,
            data: { studentId: targetStudentId, messageId: teacherMessageId },
            localizedFactory: (lang: PushLang) => ({
              title:
                lang === 'ku'
                  ? `پرسیار لە ${user.name}`
                  : lang === 'ar'
                  ? `سؤال من ${user.name}`
                  : `Question from ${user.name}`,
              body: messageText
                ? messageText.slice(0, 120)
                : lang === 'ku'
                ? `هاوپێچێکی نارد: ${attachmentName}`
                : lang === 'ar'
                ? `أرسل مرفقاً: ${attachmentName}`
                : previewBody,
              fullBody: fullNotifBody,
              url: teacherChatUrl,
              tab: 'ask-teacher',
              tag: teacherChatTag,
              icon: senderIcon,
              lang,
              dir: lang === 'en' ? 'ltr' : 'rtl',
              data: { studentId: targetStudentId, messageId: teacherMessageId },
            }),
          });
        }
      }

      const created = db
        .prepare(
          `SELECT m.*, u.name AS sender_name, u.avatar_url AS sender_avatar_url
           FROM teacher_messages m
           JOIN users u ON u.id = m.sender_id
           WHERE m.id = ?`
        )
        .get(result.lastInsertRowid);

      touchUserActivity(user.id);
      logStudentActivity(
        user.id,
        'teacher_message_sent',
        messageText ? messageText.slice(0, 100) : `Attachment: ${attachmentName}`,
        'teacher_message',
        Number(result.lastInsertRowid)
      );
      if (!isPrivileged) {
        awardCompetitionPoints({
          userId: user.id,
          eventKey: `teacher-msg-${result.lastInsertRowid}`,
          eventType: 'curriculum_activity',
          points: COMPETITION_RULES.curriculumActivity,
          chapterNumber: null,
          details: 'Asked teacher a science question',
        });
      }
      broadcastAdminDashboard();
      broadcastToUser(targetStudentId, {
        type: 'teacher:message',
        payload: { studentId: targetStudentId, message: created },
      });
      broadcastToAdmins({
        type: 'teacher:message',
        payload: { studentId: targetStudentId, message: created },
      });

      res.status(201).json({ message: created });
    }
  );

  // ---------------- NOTIFICATIONS & WEB PUSH ----------------
  app.get('/api/notifications', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const notifications = db
      .prepare(
        `SELECT * FROM notifications
         WHERE user_id = ?
         ORDER BY id DESC
         LIMIT 60`
      )
      .all(user.id);

    const unreadRow = db
      .prepare('SELECT COUNT(*) AS count FROM notifications WHERE user_id = ? AND is_read = 0')
      .get(user.id) as { count: number };

    res.json({ notifications, unreadCount: unreadRow.count });
  });

  app.post('/api/notifications/:id/read', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const id = Number(req.params.id);
    db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?').run(id, user.id);
    res.json({ ok: true });
  });

  app.post('/api/notifications/read-all', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(user.id);
    res.json({ ok: true });
  });

  app.post('/api/notifications/permission-choice', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const choice = req.body?.choice === 'allowed' ? 'allowed' : req.body?.choice === 'denied' ? 'denied' : null;
    if (!choice) {
      res.status(400).json({ error: 'Choice must be "allowed" or "denied".' });
      return;
    }

    const enabled = choice === 'allowed' ? 1 : 0;
    db.prepare('UPDATE users SET notif_prompt_status = ?, notifications_enabled = ? WHERE id = ?').run(
      choice,
      enabled,
      user.id
    );

    const updatedRow = db
      .prepare(`SELECT ${USER_SELECT_COLS} FROM users WHERE id = ?`)
      .get(user.id) as DbUserRow;

    res.json({ user: serializeAuthUser(updatedRow) });
  });

  app.get('/api/push/vapid-public-key', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ publicKey: getPublicVapidKey(), configured: true, source: getVapidKeyMeta().source });
  });

  app.get('/api/push/status', requirePushAuth, (req: AuthenticatedRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = req.user!;
    const endpoint = typeof req.query?.endpoint === 'string' ? req.query.endpoint.trim() : '';
    const subscriptionCount = countUserPushSubscriptions(user.id);
    let currentEndpointRegistered = false;
    if (endpoint) {
      const match = db
        .prepare('SELECT id FROM push_subscriptions WHERE endpoint = ? AND user_id = ?')
        .get(endpoint, user.id) as { id: number } | undefined;
      currentEndpointRegistered = Boolean(match);
    }
    const userPref = db
      .prepare('SELECT notifications_enabled FROM users WHERE id = ?')
      .get(user.id) as { notifications_enabled?: number } | undefined;
    res.json({
      configured: true,
      vapidSource: getVapidKeyMeta().source,
      notificationsEnabled: userPref?.notifications_enabled !== 0,
      subscriptionCount,
      currentEndpointRegistered,
      persistence: 'sqlite',
    });
  });

  app.post('/api/push/subscribe', requirePushAuth, (req: AuthenticatedRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = req.user!;
    const sub = req.body?.subscription as
      | { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }
      | undefined;
    const endpoint = typeof sub?.endpoint === 'string' ? sub.endpoint.trim() : '';
    const p256dh = typeof sub?.keys?.p256dh === 'string' ? sub.keys.p256dh.trim() : '';
    const authKey = typeof sub?.keys?.auth === 'string' ? sub.keys.auth.trim() : '';

    if (
      !endpoint ||
      !/^https:\/\//i.test(endpoint) ||
      endpoint.length > 2048 ||
      !p256dh ||
      !authKey
    ) {
      res.status(400).json({ error: 'Invalid push subscription object.' });
      return;
    }

    const lang = normalizePushLang(req.body?.lang);
    const effectiveRole = user.role === 'teacher' || user.isAdmin ? 'teacher' : 'student';
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 250);
    const updatedAt = new Date().toISOString();

    db.prepare(
      `INSERT OR REPLACE INTO push_subscriptions
       (user_id, endpoint, keys_p256dh, keys_auth, role, lang, user_agent, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(user.id, endpoint, p256dh, authKey, effectiveRole, lang, userAgent, updatedAt);

    db.prepare("UPDATE users SET notif_prompt_status = 'allowed', notifications_enabled = 1 WHERE id = ?").run(
      user.id
    );

    res.json({ ok: true, subscriptionCount: countUserPushSubscriptions(user.id) });
  });

  app.post('/api/push/unsubscribe', requirePushAuth, (req: AuthenticatedRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = req.user!;
    const endpoint = String(req.body?.endpoint || '').trim();
    if (endpoint) {
      db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?').run(
        endpoint,
        user.id
      );
    }
    if (req.body?.keepEnabled !== true) {
      db.prepare('UPDATE users SET notifications_enabled = 0 WHERE id = ?').run(user.id);
    }
    res.json({ ok: true, subscriptionCount: countUserPushSubscriptions(user.id) });
  });

  app.post('/api/push/test', requirePushAuth, async (req: AuthenticatedRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = req.user!;
    const lang = normalizePushLang(req.body?.lang);
    const createdAtMs = Date.now();
    const totalStoredSubscriptions = countUserPushSubscriptions(user.id);
    const userPref = db
      .prepare('SELECT notifications_enabled FROM users WHERE id = ?')
      .get(user.id) as { notifications_enabled?: number } | undefined;
    const notificationsEnabled = userPref?.notifications_enabled !== 0;

    const result = await sendPushToUser(user.id, {
      title:
        lang === 'ku'
          ? 'تاقیکردنەوەی ئاگاداری پۆلی ٩'
          : lang === 'ar'
          ? 'اختبار إشعارات منصة الصف التاسع'
          : 'Grade 9 Hub · Test Notification',
      body:
        lang === 'ku'
          ? 'ئاگادارکردنەوەی سیستەم و شاشەی قوفڵ بە سەرکەوتوویی کار دەکات.'
          : lang === 'ar'
          ? 'تنبيهات النظام وشاشة القفل تعمل بنجاح على جهازك.'
          : 'Background and lock-screen push alerts are active on this device.',
      url: '/?tab=notifications',
      tab: 'notifications',
      tag: `grade9hub-test-${user.id}-${createdAtMs}`,
      icon: '/pwa-192x192.png',
      lang,
      dir: lang === 'en' ? 'ltr' : 'rtl',
      createdAtMs,
      data: { category: 'announcement', createdAtMs },
    });

    if (result.sent === 0) {
      const errorMsg =
        totalStoredSubscriptions === 0
          ? 'No active push subscription found on this account. Enable Push Notifications first.'
          : !notificationsEnabled
          ? 'Notifications are turned off on this account profile. Enable Push Notifications first.'
          : result.errors.length > 0
          ? `Push delivery failed for ${result.failed}/${result.targetCount} device(s): ${result.errors
              .map((e) => `${e.host} (${e.statusCode ?? 'err'}): ${e.message}`)
              .join('; ')}`
          : 'Push delivery failed with no successful targets.';

      res.status(400).json({
        ok: false,
        sent: 0,
        failed: result.failed,
        removed: result.removed,
        targetCount: result.targetCount,
        storedSubscriptions: totalStoredSubscriptions,
        notificationsEnabled,
        vapidSource: getVapidKeyMeta().source,
        errors: result.errors,
        error: errorMsg,
      });
      return;
    }

    res.json({
      ok: true,
      sent: result.sent,
      failed: result.failed,
      removed: result.removed,
      targetCount: result.targetCount,
      storedSubscriptions: totalStoredSubscriptions,
      notificationsEnabled,
      vapidSource: getVapidKeyMeta().source,
      errors: result.errors,
      createdAtMs: result.createdAtMs,
      dispatchedAtMs: result.dispatchedAtMs,
      dispatchLatencyMs: result.dispatchLatencyMs,
    });
  });

  // ---------------- GEMINI AI TUTOR & IMAGE GENERATOR ----------------
  // Optional user resolver: attaches req.user for activity/points tracking when signed in,
  // but never blocks AI Studio chat or diagram generation when unauthenticated or in cloud/guest mode.
  const optionalAiAuth = async (
    req: AuthenticatedRequest,
    _res: Response,
    next: NextFunction
  ): Promise<void> => {
    const { user } = getAuthenticatedUserWithMeta(req);
    if (user) {
      req.user = user;
      next();
      return;
    }

    const fbTokenRaw = req.headers['x-firebase-id-token'];
    const fbToken = typeof fbTokenRaw === 'string' ? fbTokenRaw.trim() : '';
    if (fbToken) {
      try {
        const verified = await verifyFirebaseIdToken(fbToken);
        const row = db
          .prepare('SELECT id, email, role, is_admin, name FROM users WHERE lower(email) = ?')
          .get(verified.email.toLowerCase()) as
          | { id: number; email: string; role: string; is_admin: number; name: string }
          | undefined;
        if (row) {
          req.user = {
            id: row.id,
            email: row.email,
            role: row.role as 'student' | 'teacher',
            isAdmin: Boolean(row.is_admin),
            name: row.name,
          } as AuthenticatedRequest['user'];
        }
      } catch {
        // Proceed without req.user so AI chat remains unblocked
      }
    }

    next();
  };

  app.post('/api/ai/chat', optionalAiAuth, async (req: AuthenticatedRequest, res: Response) => {
    if (req.user && req.user.role === 'student' && !req.user.isAdmin && !getAppSettings().aiTutorEnabled) {
      res.status(403).json({ error: 'AI Studio is currently disabled by the administrator.' });
      return;
    }
    const model = String(req.body?.model || 'gemini-3.5-flash-lite');
    const responseLanguage =
      typeof req.body?.responseLanguage === 'string' ? req.body.responseLanguage : 'auto';
    const systemInstruction = String(req.body?.systemInstruction || '');
    const history = Array.isArray(req.body?.history) ? req.body.history : [];
    const message = String(req.body?.message || '').trim();
    const wantsStream =
      Boolean(req.body?.stream) ||
      String(req.headers.accept || '').toLowerCase().includes('text/event-stream');

    if (!message) {
      res.status(400).json({ error: 'Please enter a message for the AI tutor.' });
      return;
    }

    const recordAiTurn = () => {
      try {
        const chatUser = req.user;
        if (!chatUser) return;
        db.prepare(
          "UPDATE users SET ai_tutor_turns = ai_tutor_turns + 1, last_active_at = datetime('now') WHERE id = ?"
        ).run(chatUser.id);
        logStudentActivity(chatUser.id, 'ai_tutor_used', message.slice(0, 100), 'ai_chat', null);
        awardCompetitionPoints({
          userId: chatUser.id,
          eventKey: `ai-chat-${chatUser.id}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
          eventType: 'curriculum_activity',
          points: COMPETITION_RULES.curriculumActivity,
          chapterNumber: null,
          details: 'Practiced science with AI Tutor',
        });
        broadcastAdminDashboard();
      } catch {
        // ignore telemetry/stat write failure
      }
    };

    const requestAbortController = new AbortController();
    const onClientClose = () => {
      if (!res.writableFinished) {
        requestAbortController.abort();
      }
    };
    res.on('close', onClientClose);

    if (wantsStream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      if (!res.writableEnded) {
        res.write(': stream-open\n\n');
      }

      const keepalive = setInterval(() => {
        if (!res.writableEnded && !requestAbortController.signal.aborted) {
          res.write(': ping\n\n');
        }
      }, 4000);

      try {
        const stream = runTutorChatStream({
          model,
          systemInstruction,
          history,
          message,
          responseLanguage,
          signal: requestAbortController.signal,
        });

        let finalModel = model;
        let receivedAny = false;
        for await (const part of stream) {
          if (requestAbortController.signal.aborted || res.writableEnded) break;
          finalModel = part.model;
          if (part.chunk) {
            receivedAny = true;
            res.write(`data: ${JSON.stringify({ chunk: part.chunk, model: part.model })}\n\n`);
          }
        }
        if (!requestAbortController.signal.aborted && !res.writableEnded) {
          if (!receivedAny) {
            res.write(
              `data: ${JSON.stringify({ chunk: 'I could not generate a response for that question.', model: finalModel })}\n\n`
            );
          }
          res.write(`data: ${JSON.stringify({ done: true, model: finalModel })}\n\n`);
          res.end();
          recordAiTurn();
        }
      } catch (err) {
        if (!requestAbortController.signal.aborted && !res.writableEnded) {
          const msg = err instanceof Error ? err.message : 'AI Tutor request failed.';
          res.write(`data: ${JSON.stringify({ error: msg })}\n\n`);
          res.end();
        }
      } finally {
        clearInterval(keepalive);
        res.off('close', onClientClose);
      }
      return;
    }

    try {
      const result = await runTutorChat({
        model,
        systemInstruction,
        history,
        message,
        responseLanguage,
        signal: requestAbortController.signal,
      });
      recordAiTurn();
      res.json(result);
    } catch (err) {
      if (!res.headersSent && !requestAbortController.signal.aborted) {
        const msg = err instanceof Error ? err.message : 'AI Tutor request failed.';
        res.status(getGeminiErrorStatus(err)).json({ error: msg });
      }
    } finally {
      res.off('close', onClientClose);
    }
  });

  app.post('/api/ai/generate-image', optionalAiAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const prompt = String(req.body?.prompt || '').trim();
      const imageSize = String(req.body?.imageSize || '1K');
      const aspectRatio = String(req.body?.aspectRatio || '1:1');

      if (!prompt) {
        res.status(400).json({ error: 'Please describe the scientific diagram or illustration you want to generate.' });
        return;
      }

      const result = await generateStudyImage({ prompt, imageSize, aspectRatio });
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Image generation failed.';
      res.status(getGeminiErrorStatus(err)).json({ error: msg });
    }
  });

  // ---------------- STUDENT COMPETITION & HYBRID OFFLINE SYNC ----------------
  app.get('/api/competition/leaderboard', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    res.json(buildCompetitionLeaderboard(user.id));
  });

  app.post('/api/competition/sync', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.user!;
    const rawEvents = Array.isArray(req.body?.events) ? req.body.events : [];
    const syncedKeys: string[] = [];
    let totalAwarded = 0;

    for (const rawEv of rawEvents.slice(0, 100)) {
      if (!rawEv || typeof rawEv !== 'object') continue;
      const ev = rawEv as {
        eventKey?: string;
        eventType?: string;
        points?: number;
        chapterNumber?: number | null;
        questionId?: number;
        selectedOption?: string;
        mode?: 'all_chapters' | 'chapter' | 'general';
        answers?: Record<string, string>;
        details?: string;
        createdAt?: string;
      };

      const eventKey = String(ev.eventKey || '').trim().slice(0, 140);
      if (!eventKey) continue;

      const existing = db
        .prepare('SELECT id FROM competition_point_events WHERE event_key = ?')
        .get(eventKey);
      if (existing) {
        syncedKeys.push(eventKey);
        continue;
      }

      const evType = ev.eventType;
      const createdAt = ev.createdAt ? String(ev.createdAt).slice(0, 40) : undefined;

      if (evType === 'correct_answer') {
        let verifiedCorrect = true;
        let chNum = ev.chapterNumber ?? null;
        const qId = Number(ev.questionId);
        const sel = String(ev.selectedOption || '').trim().toUpperCase();

        if (Number.isInteger(qId) && qId > 0 && ['A', 'B', 'C', 'D'].includes(sel)) {
          const qRow = db
            .prepare('SELECT id, chapter_number, correct_option FROM questions WHERE id = ?')
            .get(qId) as { id: number; chapter_number: number | null; correct_option: string } | undefined;
          if (qRow) {
            chNum = qRow.chapter_number;
            verifiedCorrect = qRow.correct_option === sel;
            db.prepare(
              'INSERT INTO student_question_answers (user_id, question_id, is_correct) VALUES (?, ?, ?)'
            ).run(user.id, qRow.id, verifiedCorrect ? 1 : 0);
          }
        }

        if (verifiedCorrect) {
          const awarded = awardCompetitionPoints({
            userId: user.id,
            eventKey,
            eventType: 'correct_answer',
            points: COMPETITION_RULES.correctAnswer,
            chapterNumber: chNum,
            details: String(ev.details || (qId ? `Question #${qId}` : 'Offline correct answer')),
            createdAt,
            skipBroadcast: true,
          });
          totalAwarded += awarded.awarded;
        }
        syncedKeys.push(eventKey);
      } else if (evType === 'quiz_completed') {
        const mode = ev.mode;
        const chNum = mode === 'chapter' && ev.chapterNumber ? Number(ev.chapterNumber) : null;
        let awardedPts = Math.max(0, Math.min(55, Math.round(Number(ev.points) || COMPETITION_RULES.quizCompleted)));
        let summaryDetails = String(ev.details || 'Offline quiz completion');

        if (mode && ['all_chapters', 'chapter', 'general'].includes(mode) && ev.answers && typeof ev.answers === 'object') {
          let questionRows: Array<{ id: number; correct_option: string }> = [];
          if (mode === 'all_chapters') {
            questionRows = db
              .prepare("SELECT id, correct_option FROM questions WHERE scope = 'chapter'")
              .all() as Array<{ id: number; correct_option: string }>;
          } else if (mode === 'general') {
            questionRows = db
              .prepare("SELECT id, correct_option FROM questions WHERE scope = 'general'")
              .all() as Array<{ id: number; correct_option: string }>;
          } else if (chNum) {
            questionRows = db
              .prepare("SELECT id, correct_option FROM questions WHERE scope = 'chapter' AND chapter_number = ?")
              .all(chNum) as Array<{ id: number; correct_option: string }>;
          }

          if (questionRows.length > 0) {
            let correctCount = 0;
            for (const qr of questionRows) {
              if (String(ev.answers[String(qr.id)] || '').toUpperCase() === qr.correct_option) {
                correctCount++;
              }
            }
            const scorePercent = Math.round((correctCount / questionRows.length) * 1000) / 10;
            awardedPts =
              COMPETITION_RULES.quizCompleted +
              (scorePercent >= 100
                ? COMPETITION_RULES.perfectScoreBonus
                : scorePercent >= 80
                ? COMPETITION_RULES.highScore80Bonus
                : 0);
            summaryDetails = `${mode}${chNum ? ` Ch.${chNum}` : ''} (${correctCount}/${questionRows.length})`;

            db.prepare(
              `INSERT INTO quiz_attempts (user_id, mode, chapter_number, total_questions, correct_count, score_percent, answers_json)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).run(
              user.id,
              mode,
              chNum,
              questionRows.length,
              correctCount,
              scorePercent,
              JSON.stringify(ev.answers)
            );
          }
        }

        const awarded = awardCompetitionPoints({
          userId: user.id,
          eventKey,
          eventType: 'quiz_completed',
          points: awardedPts,
          chapterNumber: chNum,
          details: summaryDetails,
          createdAt,
          skipBroadcast: true,
        });
        totalAwarded += awarded.awarded;
        syncedKeys.push(eventKey);
      } else if (evType === 'curriculum_activity') {
        const safeActPts = Math.max(1, Math.min(15, Math.round(Number(ev.points) || COMPETITION_RULES.curriculumActivity)));
        const awarded = awardCompetitionPoints({
          userId: user.id,
          eventKey,
          eventType: 'curriculum_activity',
          points: safeActPts,
          chapterNumber: ev.chapterNumber ?? null,
          details: String(ev.details || 'Offline curriculum activity'),
          createdAt,
          skipBroadcast: true,
        });
        totalAwarded += awarded.awarded;
        syncedKeys.push(eventKey);
      }
    }

    if (totalAwarded > 0) {
      touchUserActivity(user.id);
      broadcastAdminDashboard();
      broadcastToAllUsers({
        type: 'leaderboard:update',
        payload: { userId: user.id, pointsAwarded: totalAwarded, totalPoints: getUserCompetitionTotal(user.id) },
      });
      checkpointDatabase();
      writeRecoverySnapshotSync('competition-sync');
    }

    const snapshot = buildCompetitionLeaderboard(user.id);
    res.json({
      syncedKeys,
      awardedPoints: totalAwarded,
      totalPoints: getUserCompetitionTotal(user.id),
      accountPassport: buildAccountPassportForUser(user.id),
      snapshot,
    });
  });

  registerCommunityRoutes({
    app,
    requireAuth,
    requireTeacher,
    upload,
    isUserOnline: (userId) => isUserOnline(userId),
    getUserSection: (userId) => userActiveSection.get(userId) || 'home',
    touchUserActivity,
    broadcastAdminDashboard,
    broadcastToUser,
    broadcastToAllUsers,
    broadcastToAdmins,
    notifySingleUser,
    notifyCommunityStudents: ({ excludeUserId, localizedFactory }) => {
      void sendPushToAllStudents(localizedFactory, {
        excludeUserId,
        includeTeachers: true,
      });
    },
    onAwardCurriculumPoints: (params) => {
      awardCompetitionPoints(params);
    },
  });

  const httpServer = http.createServer(app);

  // ---------------- REAL-TIME PRESENCE & ADMIN DASHBOARD WEBSOCKET ----------------
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    let queryToken = '';
    try {
      const parsed = new URL(req.url || '/', 'http://localhost');
      pathname = parsed.pathname;
      queryToken = parsed.searchParams.get('token') || '';
    } catch {
      return;
    }

    if (pathname !== '/ws') {
      return;
    }

    const token = queryToken || extractTokenFromCookieHeader(req.headers.cookie);
    const user = getAuthenticatedUserByToken(token);
    if (!user) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, user);
    });
  });

  interface AliveWebSocket extends WebSocket {
    isAlive?: boolean;
  }

  wss.on('connection', (ws: AliveWebSocket, _req: http.IncomingMessage, user: AuthUser) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const isPrivileged = user.role === 'teacher' || user.isAdmin;
    let socketSet = activeUserSockets.get(user.id);
    const wasOffline = !socketSet || socketSet.size === 0;
    if (!socketSet) {
      socketSet = new Set<WebSocket>();
      activeUserSockets.set(user.id, socketSet);
    }
    socketSet.add(ws);
    if (!userActiveSection.has(user.id)) {
      userActiveSection.set(user.id, 'home');
    }
    touchUserActivity(user.id);
    if (wasOffline && !isPrivileged) {
      logStudentActivity(user.id, 'online', 'Came online in Grade 9 Hub', 'user', user.id);
    }

    if (isPrivileged) {
      adminDashboardSockets.add(ws);
      ws.send(
        JSON.stringify({
          type: 'admin:dashboard',
          payload: computeAdminDashboardSnapshot(),
        })
      );
    } else {
      broadcastAdminDashboard();
    }
    ws.send(
      JSON.stringify({
        type: 'videos:curation',
        payload: getVideoCuration(),
      })
    );
    if (wasOffline) {
      broadcastToAllUsers({ type: 'community:presence', payload: { userId: user.id, online: true } });
    }

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as { type?: string; section?: string };
        if (msg.type === 'presence:section' && typeof msg.section === 'string') {
          const safeSection = ALLOWED_PRESENCE_SECTIONS.has(msg.section) ? msg.section : 'home';
          userActiveSection.set(user.id, safeSection);
          touchUserActivity(user.id);
          if (!isPrivileged) {
            broadcastAdminDashboard();
            broadcastToAllUsers({
              type: 'community:presence',
              payload: { userId: user.id, online: true, section: safeSection },
            });
          }
        } else if (msg.type === 'presence:heartbeat') {
          ws.isAlive = true;
          if (typeof msg.section === 'string' && ALLOWED_PRESENCE_SECTIONS.has(msg.section)) {
            userActiveSection.set(user.id, msg.section);
          }
          touchUserActivity(user.id);
        }
      } catch {
        // ignore malformed frames
      }
    });

    ws.on('close', () => {
      adminDashboardSockets.delete(ws);
      const set = activeUserSockets.get(user.id);
      let wentOffline = false;
      if (set) {
        set.delete(ws);
        if (set.size === 0) {
          activeUserSockets.delete(user.id);
          if (!lastHttpPresenceAt.has(user.id)) {
            userActiveSection.delete(user.id);
            wentOffline = true;
          }
        }
      }
      if (wentOffline && !isPrivileged) {
        logStudentActivity(user.id, 'offline', 'Disconnected from Grade 9 Hub', 'user', user.id);
      }
      if (!isPrivileged) {
        broadcastAdminDashboard();
      }
      if (wentOffline) {
        broadcastToAllUsers({ type: 'community:presence', payload: { userId: user.id, online: false } });
      }
    });
  });

  const wsHeartbeat = setInterval(() => {
    for (const client of wss.clients) {
      const aliveClient = client as AliveWebSocket;
      if (aliveClient.isAlive === false) {
        aliveClient.terminate();
        continue;
      }
      aliveClient.isAlive = false;
      aliveClient.ping();
    }

    const now = Date.now();
    let expiredAny = false;
    for (const [uid, lastPing] of Array.from(lastHttpPresenceAt.entries())) {
      if (now - lastPing > PRESENCE_HEARTBEAT_TTL_MS) {
        lastHttpPresenceAt.delete(uid);
        if (!activeUserSockets.has(uid)) {
          userActiveSection.delete(uid);
          expiredAny = true;
          const uRow = db.prepare('SELECT role, is_admin FROM users WHERE id = ?').get(uid) as
            | { role: string; is_admin: number }
            | undefined;
          if (uRow && uRow.role === 'student' && !uRow.is_admin) {
            logStudentActivity(uid, 'offline', 'Disconnected from Grade 9 Hub', 'user', uid);
          }
          broadcastToAllUsers({
            type: 'community:presence',
            payload: { userId: uid, online: false },
          });
        }
      }
    }
    if (expiredAny) {
      broadcastAdminDashboard();
    }
  }, 15000);

  wss.on('close', () => {
    clearInterval(wsHeartbeat);
  });

  // Clean JSON error handler for Multer & API upload/request failures
  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err && typeof err === 'object' && 'name' in err && (err as { name?: string }).name === 'MulterError') {
      const code = (err as { code?: string }).code;
      const msg =
        code === 'LIMIT_FILE_SIZE'
          ? 'Attached file is too large. Please keep uploads under 10 MB.'
          : (err as { message?: string }).message || 'File upload failed.';
      res.status(400).json({ error: msg });
      return;
    }
    const msg = err instanceof Error ? err.message : 'Unexpected server error.';
    const status =
      err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number'
        ? ((err as { status: number }).status)
        : 500;
    res.status(status >= 400 && status < 600 ? status : 500).json({ error: msg });
  });

  // Block HTTP access to tracked encrypted backup files and server internals
  app.use(['/src/data', '/server', '/data'], (_req, res) => {
    res.status(404).send('Not found');
  });

  // ---------------- VITE / STATIC SERVING ----------------
  const textbookPdfPath = path.resolve(
    process.cwd(),
    'public/assets/aistudio/Science_9_Book_2409ed82.pdf'
  );
  app.get('/assets/aistudio/Science_9_Book_2409ed82.pdf', (_req, res) => {
    if (!fs.existsSync(textbookPdfPath)) {
      return res.status(404).send('Textbook PDF not found');
    }
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(textbookPdfPath, { acceptRanges: true });
  });

  // Serve Chapter & Section Q&A static PDFs/images directly BEFORE Vite/SPA fallback in BOTH dev and prod
  const chapterQaPublicDir = path.resolve(process.cwd(), 'public/chapter-qa');
  if (fs.existsSync(chapterQaPublicDir)) {
    app.use(
      '/chapter-qa',
      express.static(chapterQaPublicDir, {
        acceptRanges: true,
        setHeaders: (res, filePath) => {
          const ext = path.extname(filePath).toLowerCase();
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
          if (ext === '.pdf') {
            res.setHeader('Content-Type', 'application/pdf');
          } else if (ext === '.png') {
            res.setHeader('Content-Type', 'image/png');
          } else if (ext === '.jpg' || ext === '.jpeg') {
            res.setHeader('Content-Type', 'image/jpeg');
          } else if (ext === '.webp') {
            res.setHeader('Content-Type', 'image/webp');
          }
        },
      }),
      (_req: Request, res: Response) => {
        res.status(404).end();
      }
    );
  }

  app.use((req, res, next) => {
    if (req.path === '/sw.js' || req.path === '/manifest.webmanifest') {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      if (req.path === '/sw.js') {
        res.setHeader('Service-Worker-Allowed', '/');
      }
    }
    next();
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
        watch:
          process.env.DISABLE_HMR === 'true'
            ? null
            : {
                ignored: ['**/data/**', '**/src/data/**'],
              },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(
      express.static(distDir, {
        setHeaders: (res, filePath) => {
          const baseName = path.basename(filePath);
          if (baseName === 'sw.js' || baseName === 'manifest.webmanifest' || baseName === 'index.html') {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          } else if (filePath.includes(`${path.sep}chapter-qa${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
          }
          if (baseName === 'sw.js') {
            res.setHeader('Service-Worker-Allowed', '/');
          }
        },
      })
    );
    app.use('/chapter-qa', (_req: Request, res: Response) => {
      res.status(404).end();
    });
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Exiting cleanly so the process supervisor can restart.`);
      process.exit(1);
    }
    throw err;
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Grade 9 Hub running on http://localhost:${PORT}`);
  });

  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Server] Received ${signal}, flushing SQLite WAL and saving recovery snapshot...`);
    try {
      checkpointDatabase();
      flushPendingRecoverySnapshotSync(`shutdown-${signal.toLowerCase()}`);
    } catch (err) {
      console.error('[Server] Shutdown persistence error:', err);
    }
    try {
      wss.close();
      httpServer.close(() => {
        try {
          checkpointDatabase();
          db.close();
        } catch {
          // ignore
        }
        process.exit(0);
      });
      setTimeout(() => {
        try {
          checkpointDatabase();
          db.close();
        } catch {
          // ignore
        }
        process.exit(0);
      }, 2000).unref();
    } catch {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('beforeExit', () => {
    try {
      flushPendingRecoverySnapshotSync('before-exit');
    } catch {
      // ignore
    }
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
