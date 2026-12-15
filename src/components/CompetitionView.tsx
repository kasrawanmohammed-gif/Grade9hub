import React, { useCallback, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Award,
  CheckCircle2,
  CloudUpload,
  Flame,
  History,
  RefreshCw,
  Search,
  Sparkles,
  Trophy,
  Wifi,
  WifiOff,
} from 'lucide-react';
import { useStats } from '../hooks/useStats';
import { useLanguage } from '../contexts/LanguageContext';
import { formatMsg } from '../i18n/translations';
import {
  CompetitionMedal,
  LeaderboardEntry,
  TabId,
  User,
} from '../types';
import {
  compareStudentsByActivity,
  compareStudentsByFairRank,
  compareStudentsByTotalPoints,
  computeStudentFairMetrics,
} from '../utils/studentScoring';
import type { LiveCommunityEvent } from './CommunityView';
import { StudentProfileModal, type StudentProfileModalData } from './StudentProfileModal';
import { UserAvatar } from './UserAvatar';
import { formatUtcDate } from '../utils/dateFormat';

interface CompetitionViewProps {
  user: User;
  leaderboardVersion: number;
  liveEvent?: LiveCommunityEvent | null;
  onNavigate: (tab: TabId) => void;
}

type LeaderboardSortMode = 'fair' | 'points' | 'activity';

const DEFAULT_RULES = {
  correctAnswer: 10,
  quizCompleted: 25,
  highScore80Bonus: 15,
  perfectScoreBonus: 30,
  curriculumActivity: 5,
};

function getMedalEmoji(badge: CompetitionMedal | number): string {
  if (badge === 'gold' || badge === 1) return '🥇';
  if (badge === 'silver' || badge === 2) return '🥈';
  if (badge === 'bronze' || badge === 3) return '🥉';
  return '';
}

export const CompetitionView: React.FC<CompetitionViewProps> = ({
  user,
  leaderboardVersion,
  liveEvent,
  onNavigate,
}) => {
  const { t } = useLanguage();
  const isPrivileged = user.role === 'teacher' || Boolean(user.isAdmin);

  const {
    data,
    leaderboard: storeLeaderboard,
    myStats: storeMyStats,
    topStudent: storeTopStudent,
    mostActiveStudent: storeMostActiveStudent,
    pending,
    status,
    isInitialHydrating,
    isSyncing,
    refreshNow,
    flushPendingNow,
  } = useStats(user, { leaderboardVersion, liveEvent });

  const [manualBusy, setManualBusy] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [manualError, setManualError] = useState<string | null>(null);
  const [sortMode, setSortMode] = useState<LeaderboardSortMode>('fair');
  const [search, setSearch] = useState('');
  const [selectedStudent, setSelectedStudent] = useState<StudentProfileModalData | null>(null);

  const isOnline = status.isOnline;
  const syncing = isSyncing || manualBusy;
  const loading = isInitialHydrating && !data;
  const usingCachedOffline = !isOnline && Boolean(data);

  const handleManualSync = useCallback(async () => {
    if (!isOnline || manualBusy) return;
    setManualBusy(true);
    setSyncNotice(null);
    setManualError(null);
    const prevPendingCount = pending.count;
    const prevPendingPoints = pending.totalPendingPoints;
    try {
      if (prevPendingCount > 0) {
        await flushPendingNow();
        setSyncNotice(
          formatMsg(t.competition.syncedSuccessMsg, {
            count: prevPendingCount,
            pts: prevPendingPoints,
          })
        );
      } else {
        await refreshNow();
      }
    } catch (err) {
      setManualError(err instanceof Error ? err.message : 'Sync failed.');
    } finally {
      setManualBusy(false);
    }
  }, [
    flushPendingNow,
    isOnline,
    manualBusy,
    pending.count,
    pending.totalPendingPoints,
    refreshNow,
    t.competition.syncedSuccessMsg,
  ]);

  const isEntryOnline = useCallback(
    (entry: LeaderboardEntry) => Boolean(entry.online || entry.isCurrentUser),
    []
  );

  const openStudentProfile = useCallback(
    (entry: LeaderboardEntry) => {
      const isMe = entry.userId === user.id || Boolean(entry.isCurrentUser);
      setSelectedStudent({
        userId: entry.userId,
        name: entry.name,
        grade: entry.grade,
        bio: isMe ? user.bio : undefined,
        avatar_url: entry.avatar_url,
        role: 'student',
        isAdmin: false,
        online: isEntryOnline(entry),
        lastActiveAt: entry.lastActiveAt,
        rank: entry.rank || null,
        badge: entry.badge ?? null,
        fairScore: entry.fairScore ?? 0,
        totalPoints: entry.totalPoints ?? 0,
        quizPoints: entry.quizPoints ?? 0,
        activityPoints: entry.activityPoints ?? 0,
        accuracyPercent: entry.accuracyPercent ?? 0,
        avgScorePercent: entry.avgScorePercent,
        bestScorePercent: entry.bestScorePercent,
        quizzesCompleted: entry.quizzesCompleted ?? 0,
        correctAnswers: entry.correctAnswers ?? 0,
        questionsAnswered: entry.questionsAnswered ?? 0,
        activityScore: entry.activityScore ?? 0,
        isCurrentUser: isMe,
      });
    },
    [isEntryOnline, user.bio, user.id]
  );

  const rules = data?.rules || DEFAULT_RULES;

  // Normalized entries from local IndexedDB store (all cloud + server + offline deltas merged monotonically)
  const displayedLeaderboard = useMemo<LeaderboardEntry[]>(() => {
    const normalized: LeaderboardEntry[] = storeLeaderboard.map((entry) => {
      const isMe = entry.userId === user.id || Boolean(entry.isCurrentUser);
      const fair = computeStudentFairMetrics({
        correctAnswers: entry.correctAnswers,
        questionsAnswered: entry.questionsAnswered,
        quizzesCompleted: entry.quizzesCompleted,
        avgScorePercent: entry.avgScorePercent ?? entry.accuracyPercent,
        bestScorePercent: entry.bestScorePercent ?? entry.accuracyPercent,
        activityPoints: entry.activityPoints,
      });

      const resolvedFairScore =
        entry.fairScore !== undefined && entry.fairScore > 0 ? entry.fairScore : fair.fairScore;
      const resolvedActivityScore =
        entry.activityScore !== undefined && entry.activityScore > 0
          ? entry.activityScore
          : fair.activityScore;

      return {
        ...entry,
        questionsAnswered: fair.questionsAnswered,
        correctAnswers: fair.correctAnswers,
        accuracyPercent: fair.accuracyPercent,
        avgScorePercent: entry.avgScorePercent ?? fair.avgScorePercent,
        bestScorePercent: entry.bestScorePercent ?? fair.bestScorePercent,
        fairScore: resolvedFairScore,
        activityScore: resolvedActivityScore,
        totalPoints: entry.totalPoints || 0,
        isCurrentUser: isMe,
      };
    });

    if (!isPrivileged && !normalized.some((e) => e.userId === user.id || e.isCurrentUser)) {
      const baseCorrect = storeMyStats?.correctAnswers ?? 0;
      const baseAnswered = storeMyStats?.questionsAnswered ?? baseCorrect;
      const baseQuizzes = storeMyStats?.quizzesCompleted ?? 0;
      const baseActPts = storeMyStats?.activityPoints ?? 0;
      const fair = computeStudentFairMetrics({
        correctAnswers: baseCorrect,
        questionsAnswered: baseAnswered,
        quizzesCompleted: baseQuizzes,
        avgScorePercent: storeMyStats?.avgScorePercent ?? storeMyStats?.accuracyPercent ?? 0,
        bestScorePercent: storeMyStats?.bestScorePercent ?? storeMyStats?.accuracyPercent ?? 0,
        activityPoints: baseActPts,
      });

      normalized.push({
        rank: normalized.length + 1,
        userId: user.id,
        name: user.name,
        grade: user.grade || '',
        avatar_url: user.avatar_url || '',
        online: isOnline,
        totalPoints: storeMyStats?.totalPoints ?? 0,
        quizPoints: storeMyStats?.quizPoints ?? 0,
        activityPoints: baseActPts,
        quizzesCompleted: fair.quizzesCompleted,
        correctAnswers: fair.correctAnswers,
        questionsAnswered: fair.questionsAnswered,
        accuracyPercent: fair.accuracyPercent,
        avgScorePercent: fair.avgScorePercent,
        bestScorePercent: fair.bestScorePercent,
        fairScore: storeMyStats?.fairScore ?? fair.fairScore,
        activityScore: storeMyStats?.activityScore ?? fair.activityScore,
        badge: null,
        isCurrentUser: true,
      });
    }

    const comparator =
      sortMode === 'points'
        ? compareStudentsByTotalPoints
        : sortMode === 'activity'
        ? compareStudentsByActivity
        : compareStudentsByFairRank;

    normalized.sort((a, b) =>
      comparator(
        {
          name: a.name,
          online: isEntryOnline(a),
          fairScore: a.fairScore ?? 0,
          accuracyPercent: a.accuracyPercent,
          avgScorePercent: a.avgScorePercent ?? a.accuracyPercent,
          totalPoints: a.totalPoints,
          quizzesCompleted: a.quizzesCompleted,
          correctAnswers: a.correctAnswers,
          questionsAnswered: a.questionsAnswered,
          activityScore: a.activityScore ?? 0,
        },
        {
          name: b.name,
          online: isEntryOnline(b),
          fairScore: b.fairScore ?? 0,
          accuracyPercent: b.accuracyPercent,
          avgScorePercent: b.avgScorePercent ?? b.accuracyPercent,
          totalPoints: b.totalPoints,
          quizzesCompleted: b.quizzesCompleted,
          correctAnswers: b.correctAnswers,
          questionsAnswered: b.questionsAnswered,
          activityScore: b.activityScore ?? 0,
        }
      )
    );

    return normalized.map((entry, idx) => ({
      ...entry,
      rank: idx + 1,
      badge: idx === 0 ? 'gold' : idx === 1 ? 'silver' : idx === 2 ? 'bronze' : null,
    }));
  }, [
    isEntryOnline,
    isOnline,
    isPrivileged,
    sortMode,
    storeLeaderboard,
    storeMyStats,
    user.avatar_url,
    user.grade,
    user.id,
    user.name,
  ]);

  const topFairLeader = useMemo(() => {
    const candidates = displayedLeaderboard.filter(
      (e) => e.questionsAnswered > 0 || e.quizzesCompleted > 0 || e.totalPoints > 0
    );
    if (candidates.length === 0) return storeTopStudent;
    const sorted = [...candidates].sort((a, b) =>
      compareStudentsByFairRank(
        {
          name: a.name,
          online: isEntryOnline(a),
          fairScore: a.fairScore ?? 0,
          accuracyPercent: a.accuracyPercent,
          avgScorePercent: a.avgScorePercent ?? a.accuracyPercent,
          totalPoints: a.totalPoints,
          quizzesCompleted: a.quizzesCompleted,
          correctAnswers: a.correctAnswers,
          questionsAnswered: a.questionsAnswered,
          activityScore: a.activityScore ?? 0,
        },
        {
          name: b.name,
          online: isEntryOnline(b),
          fairScore: b.fairScore ?? 0,
          accuracyPercent: b.accuracyPercent,
          avgScorePercent: b.avgScorePercent ?? b.accuracyPercent,
          totalPoints: b.totalPoints,
          quizzesCompleted: b.quizzesCompleted,
          correctAnswers: b.correctAnswers,
          questionsAnswered: b.questionsAnswered,
          activityScore: b.activityScore ?? 0,
        }
      )
    );
    return sorted[0] || null;
  }, [displayedLeaderboard, isEntryOnline, storeTopStudent]);

  const mostActiveClassmate = useMemo(() => {
    const candidates = displayedLeaderboard.filter(
      (e) => (e.activityScore ?? 0) > 0 || isEntryOnline(e)
    );
    if (candidates.length === 0) return storeMostActiveStudent;
    const sorted = [...candidates].sort((a, b) =>
      compareStudentsByActivity(
        {
          name: a.name,
          online: isEntryOnline(a),
          fairScore: a.fairScore ?? 0,
          accuracyPercent: a.accuracyPercent,
          avgScorePercent: a.avgScorePercent ?? a.accuracyPercent,
          totalPoints: a.totalPoints,
          quizzesCompleted: a.quizzesCompleted,
          correctAnswers: a.correctAnswers,
          questionsAnswered: a.questionsAnswered,
          activityScore: a.activityScore ?? 0,
        },
        {
          name: b.name,
          online: isEntryOnline(b),
          fairScore: b.fairScore ?? 0,
          accuracyPercent: b.accuracyPercent,
          avgScorePercent: b.avgScorePercent ?? b.accuracyPercent,
          totalPoints: b.totalPoints,
          quizzesCompleted: b.quizzesCompleted,
          correctAnswers: b.correctAnswers,
          questionsAnswered: b.questionsAnswered,
          activityScore: b.activityScore ?? 0,
        }
      )
    );
    return sorted[0] || null;
  }, [displayedLeaderboard, isEntryOnline, storeMostActiveStudent]);

  const topThree = useMemo(() => displayedLeaderboard.slice(0, 3), [displayedLeaderboard]);

  const myRow = useMemo(
    () => displayedLeaderboard.find((item) => item.userId === user.id || item.isCurrentUser) || null,
    [displayedLeaderboard, user.id]
  );

  const effectiveMyStats = useMemo(() => {
    const base = storeMyStats;
    const totalPoints = myRow?.totalPoints ?? base?.totalPoints ?? 0;
    return {
      rank: myRow?.rank ?? base?.rank ?? null,
      totalPoints,
      quizPoints: myRow?.quizPoints ?? base?.quizPoints ?? 0,
      activityPoints: myRow?.activityPoints ?? base?.activityPoints ?? 0,
      quizzesCompleted: myRow?.quizzesCompleted ?? base?.quizzesCompleted ?? 0,
      correctAnswers: myRow?.correctAnswers ?? base?.correctAnswers ?? 0,
      questionsAnswered: myRow?.questionsAnswered ?? base?.questionsAnswered ?? 0,
      accuracyPercent: myRow?.accuracyPercent ?? base?.accuracyPercent ?? 0,
      avgScorePercent: myRow?.avgScorePercent ?? base?.avgScorePercent ?? 0,
      fairScore: myRow?.fairScore ?? base?.fairScore ?? 0,
      activityScore: myRow?.activityScore ?? base?.activityScore ?? 0,
      badge: myRow?.badge ?? base?.badge ?? null,
      totalStudents: displayedLeaderboard.length || base?.totalStudents || 0,
    };
  }, [displayedLeaderboard.length, myRow, storeMyStats]);

  const filteredStudents = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return displayedLeaderboard;
    return displayedLeaderboard.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        (s.grade && s.grade.toLowerCase().includes(q))
    );
  }, [displayedLeaderboard, search]);

  // Show only non-permission operational diagnostics when needed; permission-denied falls back silently to cached data
  const diagnosticMessages = useMemo(() => {
    const msgs: string[] = [];
    if (manualError) msgs.push(manualError);
    if (status.lastError && status.permissionDeniedScopes.length === 0 && !status.hasLocalData) {
      msgs.push(status.lastError);
    }
    if (data?.diagnostics?.hasError && data.diagnostics.errors.length > 0 && !status.hasLocalData) {
      msgs.push(...data.diagnostics.errors);
    }
    return Array.from(new Set(msgs.filter(Boolean)));
  }, [data?.diagnostics, manualError, status.hasLocalData, status.lastError, status.permissionDeniedScopes.length]);

  const recentEvents = data?.recentEvents || [];

  const getEventTypeLabel = (eventType: string) => {
    if (eventType === 'correct_answer') return t.competition.eventCorrectAnswer;
    if (eventType === 'quiz_completed') return t.competition.eventQuizCompleted;
    return t.competition.eventCurriculumActivity;
  };

  return (
    <div className="space-y-6">
      {/* Header & Hybrid Sync Status Bar */}
      <section className="rounded-2xl bg-white border border-[#E6DFD5] p-6 sm:p-7 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-3.5">
            <div className="w-12 h-12 rounded-xl bg-[#F9EFF0] border border-[#E6DFD5] flex items-center justify-center shrink-0">
              <Trophy className="w-6 h-6 text-[#D9A62E]" />
            </div>
            <div>
              <h2 className="text-2xl sm:text-3xl font-bold text-[#1C1917] [text-wrap:balance]">
                {t.competition.title}
              </h2>
              <p className="text-sm text-[#57534E] mt-1 max-w-2xl">
                {t.competition.subtitle}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {syncing ? (
              <div className="inline-flex items-center gap-2 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2 text-xs font-semibold text-[#6B1118]">
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                <span>{t.competition.syncingBadge}</span>
              </div>
            ) : !isOnline ? (
              <div className="inline-flex items-center gap-2 rounded-xl border border-[#D9A62E]/45 bg-[#FEFCE8] px-3.5 py-2 text-xs font-semibold text-[#92400E]">
                <WifiOff className="w-3.5 h-3.5" />
                <span>
                  {formatMsg(t.competition.offlineQueuedBadge, {
                    count: pending.count,
                    pts: pending.totalPendingPoints,
                  })}
                </span>
              </div>
            ) : (
              <div className="inline-flex items-center gap-2 rounded-xl border border-[#059669]/30 bg-[#ECFDF5] px-3.5 py-2 text-xs font-semibold text-[#065F46]">
                <Wifi className="w-3.5 h-3.5" />
                <span>{t.competition.onlineLiveBadge}</span>
              </div>
            )}

            <button
              type="button"
              onClick={() => (pending.count > 0 && isOnline ? handleManualSync() : void refreshNow())}
              disabled={syncing || !isOnline}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2 text-xs font-semibold text-[#1C1917] hover:border-[#6B1118] disabled:opacity-50 transition-colors cursor-pointer min-h-[38px]"
            >
              {pending.count > 0 && isOnline ? (
                <>
                  <CloudUpload className="w-3.5 h-3.5 text-[#6B1118]" />
                  <span>{t.competition.syncNowBtn}</span>
                </>
              ) : (
                <>
                  <RefreshCw className="w-3.5 h-3.5 text-[#6B1118]" />
                  <span>{t.competition.syncNowBtn}</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Diagnostic Sync Error Banner (Never Silent) */}
        {diagnosticMessages.length > 0 && (
          <div className="rounded-xl border border-[#DC2626]/35 bg-[#FEF2F2] px-4 py-3 flex items-start gap-2.5 text-xs sm:text-sm text-[#991B1B]">
            <AlertTriangle className="w-4 h-4 text-[#DC2626] shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">{t.competition.syncErrorNotice}</p>
              <p className="mt-0.5 break-words">{diagnosticMessages.join(' · ')}</p>
            </div>
          </div>
        )}

        {/* Pending Offline Points Banner */}
        {pending.count > 0 && (
          <div className="rounded-xl border border-[#D9A62E]/40 bg-[#FAF8F5] px-4 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 text-xs sm:text-sm text-[#1C1917]">
              <CloudUpload className="w-4 h-4 text-[#D9A62E] shrink-0" />
              <span>
                {formatMsg(t.competition.pendingPointsNotice, {
                  count: pending.count,
                  pts: pending.totalPendingPoints,
                })}
              </span>
            </div>
            {isOnline && (
              <button
                type="button"
                onClick={handleManualSync}
                disabled={syncing}
                className="rounded-lg bg-[#6B1118] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#530D12] disabled:opacity-50 cursor-pointer"
              >
                {syncing ? t.competition.syncingBadge : t.competition.syncNowBtn}
              </button>
            )}
          </div>
        )}

        {syncNotice && (
          <div className="rounded-xl border border-[#059669]/30 bg-[#ECFDF5] px-4 py-3 flex items-center gap-2 text-xs sm:text-sm font-medium text-[#065F46]">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{syncNotice}</span>
          </div>
        )}

        {usingCachedOffline && (
          <div className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-4 py-3 flex items-center gap-2 text-xs sm:text-sm text-[#57534E]">
            <WifiOff className="w-4 h-4 text-[#D9A62E] shrink-0" />
            <span>{t.competition.cachedOfflineNotice}</span>
          </div>
        )}

        {isPrivileged && (
          <div className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-4 py-3 text-xs sm:text-sm text-[#57534E]">
            {t.competition.teacherViewNotice}
          </div>
        )}

        {/* Student Standing Summary */}
        {!isPrivileged && (
          <div className="pt-2 border-t border-[#E6DFD5]">
            <p className="text-xs font-semibold text-[#6B1118] mb-3">
              {t.competition.yourStandingTitle}
            </p>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
              <div className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] p-4">
                <p className="text-xs text-[#57534E]">{t.competition.rankLabel}</p>
                <p className="mt-1.5 text-2xl font-bold text-[#1C1917] tabular-nums flex items-center gap-1.5">
                  {effectiveMyStats.badge && (
                    <span aria-hidden="true">{getMedalEmoji(effectiveMyStats.badge)}</span>
                  )}
                  <span>
                    {effectiveMyStats.rank
                      ? `#${effectiveMyStats.rank}`
                      : t.competition.unrankedLabel}
                  </span>
                </p>
                <p className="mt-1 text-xs text-[#57534E] tabular-nums">
                  {effectiveMyStats.totalStudents} {t.competition.allStudentsTitle}
                </p>
              </div>

              <div className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] p-4">
                <p className="text-xs text-[#57534E]">{t.competition.fairScoreLabel}</p>
                <p className="mt-1.5 text-2xl font-bold text-[#6B1118] tabular-nums">
                  {effectiveMyStats.fairScore}%
                </p>
                <p className="mt-1 text-xs text-[#57534E] tabular-nums">
                  {t.competition.accuracyLabel}: {effectiveMyStats.accuracyPercent}% ·{' '}
                  {effectiveMyStats.correctAnswers}/{effectiveMyStats.questionsAnswered}
                </p>
              </div>

              <div className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] p-4">
                <p className="text-xs text-[#57534E]">{t.competition.totalPointsLabel}</p>
                <p className="mt-1.5 text-2xl font-bold text-[#1C1917] tabular-nums">
                  {effectiveMyStats.totalPoints}{' '}
                  <span className="text-sm font-semibold">{t.competition.ptsUnit}</span>
                </p>
                <p className="mt-1 text-xs text-[#57534E] tabular-nums">
                  {t.competition.quizPointsLabel}: {effectiveMyStats.quizPoints} ·{' '}
                  {t.competition.activityPointsLabel}: {effectiveMyStats.activityPoints}
                </p>
              </div>

              <div className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] p-4">
                <p className="text-xs text-[#57534E]">{t.competition.activityCol}</p>
                <p className="mt-1.5 text-2xl font-bold text-[#1C1917] tabular-nums">
                  {effectiveMyStats.activityScore}
                </p>
                <p className="mt-1 text-xs text-[#57534E] tabular-nums">
                  {effectiveMyStats.quizzesCompleted} {t.competition.quizzesLabel}
                </p>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Shared Highlight Cards: Top Fair Leader & Most Active Classmate (Visible to Both Admin & Students) */}
      {(topFairLeader || mostActiveClassmate) && (
        <section className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {topFairLeader && (
            <button
              type="button"
              onClick={() => openStudentProfile(topFairLeader)}
              className="w-full text-start rounded-2xl bg-white border border-[#E6DFD5] hover:border-[#D9A62E] p-5 flex items-center justify-between gap-4 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-3.5 min-w-0">
                <div className="relative shrink-0">
                  <UserAvatar
                    name={topFairLeader.name}
                    avatarUrl={topFairLeader.avatar_url}
                    sizeClass="w-12 h-12"
                    textClass="text-sm"
                    borderClass="border-2 border-[#D9A62E]"
                  />
                  {isEntryOnline(topFairLeader) && (
                    <span className="absolute bottom-0 end-0 w-3 h-3 rounded-full bg-[#059669] ring-2 ring-white dark:ring-[#1E1A1A]" />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="inline-flex items-center gap-1.5 text-xs font-bold text-[#D9A62E]">
                    <Trophy className="w-3.5 h-3.5" />
                    <span>{t.competition.topLeaderTitle}</span>
                  </div>
                  <p className="text-base font-bold text-[#1C1917] truncate mt-0.5">
                    {topFairLeader.name}
                    {topFairLeader.userId === user.id ? ` (${t.competition.youBadge})` : ''}
                  </p>
                  <p className="text-xs text-[#57534E] tabular-nums truncate">
                    {topFairLeader.correctAnswers}/{topFairLeader.questionsAnswered} ·{' '}
                    {topFairLeader.accuracyPercent}% {t.competition.accuracyLabel}
                  </p>
                </div>
              </div>
              <div className="text-end shrink-0 tabular-nums">
                <p className="text-xl font-bold text-[#6B1118]">{topFairLeader.fairScore ?? 0}%</p>
                <p className="text-xs text-[#57534E]">
                  {topFairLeader.totalPoints} {t.competition.ptsUnit}
                </p>
              </div>
            </button>
          )}

          {mostActiveClassmate && (
            <button
              type="button"
              onClick={() => openStudentProfile(mostActiveClassmate)}
              className="w-full text-start rounded-2xl bg-white border border-[#E6DFD5] hover:border-[#6B1118] p-5 flex items-center justify-between gap-4 transition-colors cursor-pointer"
            >
              <div className="flex items-center gap-3.5 min-w-0">
                <div className="relative shrink-0">
                  <UserAvatar
                    name={mostActiveClassmate.name}
                    avatarUrl={mostActiveClassmate.avatar_url}
                    sizeClass="w-12 h-12"
                    textClass="text-sm"
                    borderClass="border-2 border-[#6B1118]"
                  />
                  {isEntryOnline(mostActiveClassmate) && (
                    <span className="absolute bottom-0 end-0 w-3 h-3 rounded-full bg-[#059669] ring-2 ring-white dark:ring-[#1E1A1A]" />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="inline-flex items-center gap-1.5 text-xs font-bold text-[#6B1118]">
                    <Flame className="w-3.5 h-3.5" />
                    <span>{t.competition.mostActiveClassmateTitle}</span>
                  </div>
                  <p className="text-base font-bold text-[#1C1917] truncate mt-0.5">
                    {mostActiveClassmate.name}
                    {mostActiveClassmate.userId === user.id ? ` (${t.competition.youBadge})` : ''}
                  </p>
                  <p className="text-xs text-[#57534E] tabular-nums truncate">
                    {mostActiveClassmate.questionsAnswered} {t.competition.answeredCol} ·{' '}
                    {mostActiveClassmate.quizzesCompleted} {t.competition.quizzesLabel}
                  </p>
                </div>
              </div>
              <div className="text-end shrink-0 tabular-nums">
                <p className="text-xl font-bold text-[#6B1118]">
                  {mostActiveClassmate.activityScore ?? 0}
                </p>
                <p className="text-xs text-[#57534E]">{t.competition.activityCol}</p>
              </div>
            </button>
          )}
        </section>
      )}

      {/* Top 3 Champions Podium */}
      <section className="rounded-2xl bg-white border border-[#E6DFD5] p-6 sm:p-7 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-xl font-bold text-[#1C1917]">{t.competition.podiumTitle}</h3>
            <p className="text-sm text-[#57534E] mt-0.5">{t.competition.podiumSub}</p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('multiple-choice')}
            className="inline-flex items-center gap-1.5 rounded-xl bg-[#6B1118] px-4 py-2 text-xs font-semibold text-white hover:bg-[#530D12] cursor-pointer min-h-[40px]"
          >
            <Sparkles className="w-3.5 h-3.5 text-[#E5B742]" />
            <span>{t.nav.multipleChoice}</span>
          </button>
        </div>

        {loading && topThree.length === 0 ? (
          <div className="py-10 text-center text-sm text-[#57534E]">
            {t.quiz.loadingQuestions}
          </div>
        ) : topThree.length === 0 ? (
          <div className="rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] p-8 text-center space-y-2">
            <Trophy className="w-9 h-9 text-[#D9A62E] mx-auto" />
            <p className="text-sm text-[#57534E]">{t.competition.noStudentsYet}</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
            {topThree.map((entry) => {
              const isFirst = entry.rank === 1;
              const isSecond = entry.rank === 2;
              const orderClass = isFirst
                ? 'md:order-2'
                : isSecond
                ? 'md:order-1'
                : 'md:order-3';
              const placeLabel = isFirst
                ? t.competition.firstPlace
                : isSecond
                ? t.competition.secondPlace
                : t.competition.thirdPlace;
              const medal = getMedalEmoji(entry.rank);
              const surfaceClass = isFirst
                ? 'bg-[#6B1118] text-white border-[#6B1118] md:pb-8'
                : 'bg-[#FAF8F5] text-[#1C1917] border-[#E6DFD5]';

              return (
                <button
                  key={`${entry.userId}-${entry.rank}`}
                  type="button"
                  onClick={() => openStudentProfile(entry)}
                  className={`w-full rounded-2xl border p-5 flex flex-col items-center text-center transition-all hover:shadow-md cursor-pointer ${orderClass} ${surfaceClass}`}
                >
                  <div className="text-3xl leading-none mb-2" aria-hidden="true">
                    {medal}
                  </div>
                  <p
                    className={`text-xs font-bold tracking-wide mb-3 ${
                      isFirst ? 'text-[#E5B742]' : 'text-[#6B1118]'
                    }`}
                  >
                    {placeLabel}
                  </p>

                  <div className="relative">
                    <UserAvatar
                      name={entry.name}
                      avatarUrl={entry.avatar_url}
                      sizeClass={isFirst ? 'w-16 h-16' : 'w-14 h-14'}
                      textClass="text-lg"
                      borderClass={isFirst ? 'border-2 border-[#E5B742]' : 'border-2 border-[#D9A62E]'}
                      fallbackClass={isFirst ? 'bg-white text-[#6B1118]' : 'bg-[#6B1118] text-white'}
                    />
                    {isEntryOnline(entry) && (
                      <span
                        title={t.askTeacher.onlineLabel}
                        aria-label={t.askTeacher.onlineLabel}
                        className={`absolute bottom-0 end-0 w-3.5 h-3.5 rounded-full bg-[#059669] ring-2 ${
                          isFirst ? 'ring-[#6B1118]' : 'ring-[#FAF8F5] dark:ring-[#272222]'
                        }`}
                      />
                    )}
                  </div>

                  <h4 className="mt-3 text-base font-bold max-w-full truncate">
                    {entry.name}
                    {entry.userId === user.id ? ` (${t.competition.youBadge})` : ''}
                  </h4>
                  <p
                    className={`text-xs mt-0.5 truncate max-w-full ${
                      isFirst ? 'text-[#FBF4DF]/80' : 'text-[#57534E]'
                    }`}
                  >
                    {entry.grade || t.home.studentPortal}
                  </p>

                  <p
                    className={`mt-3 text-2xl font-bold tabular-nums ${
                      isFirst ? 'text-[#E5B742]' : 'text-[#6B1118]'
                    }`}
                  >
                    {sortMode === 'points'
                      ? `${entry.totalPoints} ${t.competition.ptsUnit}`
                      : sortMode === 'activity'
                      ? `${entry.activityScore ?? 0} ${t.competition.activityCol}`
                      : `${entry.fairScore ?? 0}%`}
                  </p>

                  <p
                    className={`mt-1 text-xs tabular-nums ${
                      isFirst ? 'text-[#FBF4DF]/85' : 'text-[#57534E]'
                    }`}
                  >
                    {entry.correctAnswers}/{entry.questionsAnswered} ({entry.accuracyPercent}%) ·{' '}
                    {entry.totalPoints} {t.competition.ptsUnit}
                  </p>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Full Student Rankings Table */}
      <section className="rounded-2xl bg-white border border-[#E6DFD5] p-6 sm:p-7 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-xl font-bold text-[#1C1917]">
              {t.competition.allStudentsTitle}{' '}
              <span className="text-sm font-medium text-[#57534E] tabular-nums">
                ({filteredStudents.length})
              </span>
            </h3>
            <p className="text-xs text-[#57534E] mt-1 max-w-2xl">
              {t.competition.fairScoringNote}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto">
            <div className="inline-flex rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] p-1">
              {(
                [
                  { id: 'fair', label: t.competition.sortByFairLabel },
                  { id: 'points', label: t.competition.sortByPointsLabel },
                  { id: 'activity', label: t.competition.sortByActivityLabel },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setSortMode(opt.id)}
                  className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                    sortMode === opt.id
                      ? 'bg-[#6B1118] text-white'
                      : 'text-[#57534E] hover:text-[#1C1917]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="relative w-full sm:w-64">
              <Search className="w-4 h-4 text-[#57534E] absolute start-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t.competition.searchPlaceholder}
                className="w-full rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] ps-9 pe-3.5 py-2 text-sm text-[#1C1917] focus:outline-none focus:border-[#6B1118]"
              />
            </div>
          </div>
        </div>

        {filteredStudents.length === 0 ? (
          <div className="py-8 text-center text-sm text-[#57534E]">
            {t.competition.noStudentsYet}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-start border-collapse">
              <thead>
                <tr className="border-b border-[#E6DFD5] text-xs font-semibold text-[#57534E]">
                  <th className="py-3 px-3 text-start w-16">{t.competition.rankCol}</th>
                  <th className="py-3 px-3 text-start">{t.competition.studentCol}</th>
                  <th className="py-3 px-3 text-end">{t.competition.fairScoreCol}</th>
                  <th className="py-3 px-3 text-end hidden md:table-cell">
                    {t.competition.quizzesCol}
                  </th>
                  <th className="py-3 px-3 text-end hidden sm:table-cell">
                    {t.competition.answeredCol}
                  </th>
                  <th className="py-3 px-3 text-end hidden sm:table-cell">
                    {t.competition.accuracyCol}
                  </th>
                  <th className="py-3 px-3 text-end hidden lg:table-cell">
                    {t.competition.activityCol}
                  </th>
                  <th className="py-3 px-3 text-end">{t.competition.pointsCol}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E6DFD5]">
                {filteredStudents.map((entry, idx) => {
                  const isMe = entry.userId === user.id || entry.isCurrentUser;
                  const medal = getMedalEmoji(entry.rank);
                  return (
                    <tr
                      key={`${entry.userId}-${entry.rank}-${idx}`}
                      tabIndex={0}
                      onClick={() => openStudentProfile(entry)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          openStudentProfile(entry);
                        }
                      }}
                      className={`cursor-pointer transition-colors ${
                        isMe ? 'bg-[#F9EFF0] hover:bg-[#F3E2E4]' : 'hover:bg-[#FAF8F5]'
                      }`}
                    >
                      <td className="py-3.5 px-3 text-sm font-bold tabular-nums text-[#1C1917]">
                        {medal ? (
                          <span className="inline-flex items-center gap-1">
                            <span aria-hidden="true" className="text-base">
                              {medal}
                            </span>
                            <span>#{entry.rank}</span>
                          </span>
                        ) : (
                          `#${entry.rank}`
                        )}
                      </td>
                      <td className="py-3.5 px-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="relative shrink-0">
                            <UserAvatar
                              name={entry.name}
                              avatarUrl={entry.avatar_url}
                              sizeClass="w-9 h-9"
                              textClass="text-xs"
                            />
                            {isEntryOnline(entry) && (
                              <span
                                title={t.askTeacher.onlineLabel}
                                aria-label={t.askTeacher.onlineLabel}
                                className="absolute bottom-0 end-0 w-2.5 h-2.5 rounded-full bg-[#059669] ring-2 ring-white dark:ring-[#1E1A1A]"
                              />
                            )}
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-[#1C1917] truncate">
                              {entry.name}
                              {isMe && (
                                <span className="ms-1.5 text-xs font-bold text-[#6B1118]">
                                  · {t.competition.youBadge}
                                </span>
                              )}
                            </p>
                            <p className="text-xs text-[#57534E] truncate">
                              {entry.grade || t.home.studentPortal}
                              <span className="sm:hidden tabular-nums">
                                {' '}
                                · {entry.correctAnswers}/{entry.questionsAnswered} ({entry.accuracyPercent}%) ·{' '}
                                {entry.quizzesCompleted} {t.competition.quizzesLabel}
                              </span>
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="py-3.5 px-3 text-sm font-bold text-end text-[#6B1118] tabular-nums whitespace-nowrap">
                        {entry.fairScore ?? 0}%
                      </td>
                      <td className="py-3.5 px-3 text-sm text-end text-[#57534E] tabular-nums hidden md:table-cell">
                        {entry.quizzesCompleted}
                      </td>
                      <td className="py-3.5 px-3 text-sm text-end text-[#57534E] tabular-nums hidden sm:table-cell">
                        {entry.correctAnswers}/{entry.questionsAnswered}
                      </td>
                      <td className="py-3.5 px-3 text-sm text-end text-[#059669] font-semibold tabular-nums hidden sm:table-cell">
                        {entry.accuracyPercent}%
                      </td>
                      <td className="py-3.5 px-3 text-sm text-end text-[#57534E] tabular-nums hidden lg:table-cell">
                        {entry.activityScore ?? 0}
                      </td>
                      <td className="py-3.5 px-3 text-sm font-bold text-end text-[#1C1917] tabular-nums whitespace-nowrap">
                        {entry.totalPoints} {t.competition.ptsUnit}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Scoring Rules & Recent Point Activity */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-5 rounded-2xl bg-white border border-[#E6DFD5] p-6 space-y-4">
          <div className="flex items-center gap-2.5">
            <Award className="w-5 h-5 text-[#D9A62E]" />
            <h3 className="text-lg font-bold text-[#1C1917]">
              {t.competition.pointsRulesTitle}
            </h3>
          </div>

          <ul className="space-y-2.5 text-sm text-[#1C1917]">
            <li className="flex items-center justify-between gap-3 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5">
              <span>{formatMsg(t.competition.ruleCorrectAnswer, { pts: rules.correctAnswer })}</span>
              <span className="font-bold text-[#6B1118] tabular-nums shrink-0">
                +{rules.correctAnswer} {t.competition.ptsUnit}
              </span>
            </li>
            <li className="flex items-center justify-between gap-3 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5">
              <span>{formatMsg(t.competition.ruleQuizCompleted, { pts: rules.quizCompleted })}</span>
              <span className="font-bold text-[#6B1118] tabular-nums shrink-0">
                +{rules.quizCompleted} {t.competition.ptsUnit}
              </span>
            </li>
            <li className="flex items-center justify-between gap-3 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5">
              <span>{formatMsg(t.competition.ruleHighScore, { pts: rules.highScore80Bonus })}</span>
              <span className="font-bold text-[#6B1118] tabular-nums shrink-0">
                +{rules.highScore80Bonus} {t.competition.ptsUnit}
              </span>
            </li>
            <li className="flex items-center justify-between gap-3 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5">
              <span>{formatMsg(t.competition.rulePerfectScore, { pts: rules.perfectScoreBonus })}</span>
              <span className="font-bold text-[#6B1118] tabular-nums shrink-0">
                +{rules.perfectScoreBonus} {t.competition.ptsUnit}
              </span>
            </li>
            <li className="flex items-center justify-between gap-3 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2.5">
              <span>{formatMsg(t.competition.ruleCurriculumActivity, { pts: rules.curriculumActivity })}</span>
              <span className="font-bold text-[#6B1118] tabular-nums shrink-0">
                +{rules.curriculumActivity} {t.competition.ptsUnit}
              </span>
            </li>
          </ul>

          <p className="text-xs text-[#57534E] leading-relaxed pt-1">
            {t.competition.offlineNote}
          </p>
        </div>

        <div className="lg:col-span-7 rounded-2xl bg-white border border-[#E6DFD5] p-6 space-y-4">
          <div className="flex items-center gap-2.5">
            <History className="w-5 h-5 text-[#6B1118]" />
            <h3 className="text-lg font-bold text-[#1C1917]">
              {t.competition.recentHistoryTitle}
            </h3>
          </div>

          {pending.events.length === 0 && recentEvents.length === 0 ? (
            <div className="py-8 text-center text-sm text-[#57534E]">
              {t.competition.noHistoryYet}
            </div>
          ) : (
            <div className="divide-y divide-[#E6DFD5]">
              {pending.events
                .slice()
                .reverse()
                .map((ev) => (
                  <div
                    key={ev.eventKey}
                    className="py-3 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-[#1C1917] truncate">
                        {getEventTypeLabel(ev.eventType)} ·{' '}
                        {formatMsg(t.competition.syncReadyBadge, { count: 1, pts: ev.points })}
                      </p>
                      <p className="text-xs text-[#57534E] truncate">{ev.details}</p>
                    </div>
                    <span className="text-sm font-bold text-[#D9A62E] tabular-nums shrink-0">
                      +{ev.points} {t.competition.ptsUnit}
                    </span>
                  </div>
                ))}

              {recentEvents.map((ev) => (
                <div
                  key={ev.id}
                  className="py-3 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-[#1C1917] truncate">
                      {getEventTypeLabel(ev.event_type)}
                    </p>
                    <p className="text-xs text-[#57534E] truncate">
                      {ev.details} ·{' '}
                      <span className="tabular-nums">
                        {formatUtcDate(ev.created_at)}
                      </span>
                    </p>
                  </div>
                  <span className="text-sm font-bold text-[#059669] tabular-nums shrink-0">
                    +{ev.points} {t.competition.ptsUnit}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {selectedStudent && (
        <StudentProfileModal
          student={selectedStudent}
          onClose={() => setSelectedStudent(null)}
        />
      )}
    </div>
  );
};
