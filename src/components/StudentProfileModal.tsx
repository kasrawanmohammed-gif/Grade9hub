import React, { useEffect, useState } from 'react';
import { Award, Flame, GraduationCap, MessageSquare, Shield, Trophy, User as UserIcon, X } from 'lucide-react';
import { useLanguage } from '../contexts/LanguageContext';
import { useModalScrollLock } from '../lib/modalScrollLock';
import { CompetitionMedal } from '../types';
import { formatRelativeLastActive, resolveMostRecentActivityMs } from '../utils/dateFormat';
import { PreviewPortal } from './PreviewModalShell';
import { UserAvatar } from './UserAvatar';

export interface StudentProfileModalData {
  userId: number;
  name: string;
  grade?: string;
  bio?: string;
  avatar_url?: string;
  role?: 'student' | 'teacher';
  isAdmin?: boolean;
  online?: boolean;
  lastActiveAt?: string;
  lastLoginAt?: string;
  rank?: number | null;
  badge?: CompetitionMedal | null;
  fairScore?: number;
  totalPoints?: number;
  quizPoints?: number;
  activityPoints?: number;
  accuracyPercent?: number;
  avgScorePercent?: number;
  bestScorePercent?: number;
  quizzesCompleted?: number;
  correctAnswers?: number;
  questionsAnswered?: number;
  activityScore?: number;
  isCurrentUser?: boolean;
}

interface StudentProfileModalProps {
  student: StudentProfileModalData;
  onClose: () => void;
  onMessage?: () => void;
}

function medalForRank(badge?: CompetitionMedal | null, rank?: number | null): string {
  if (badge === 'gold' || rank === 1) return '🥇';
  if (badge === 'silver' || rank === 2) return '🥈';
  if (badge === 'bronze' || rank === 3) return '🥉';
  return '';
}

export const StudentProfileModal: React.FC<StudentProfileModalProps> = ({
  student,
  onClose,
  onMessage,
}) => {
  const { t, language, dir } = useLanguage();
  const [nowMs, setNowMs] = useState(() => Date.now());

  useModalScrollLock(true);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const isTeacher = student.role === 'teacher' || Boolean(student.isAdmin);
  const lastSeenMs = resolveMostRecentActivityMs(student.lastActiveAt, student.lastLoginAt);
  const rel = formatRelativeLastActive(lastSeenMs, language, {
    nowMs,
    isOnline: Boolean(student.online),
  });
  const showGreenDot = Boolean(student.online) || rel.isRecentlyActive;
  const medal = medalForRank(student.badge, student.rank);
  const cleanBio = (student.bio || '').trim();
  const hasStats =
    !isTeacher &&
    (student.fairScore !== undefined ||
      student.totalPoints !== undefined ||
      student.quizzesCompleted !== undefined ||
      student.questionsAnswered !== undefined);

  return (
    <PreviewPortal>
      <div
        dir={dir}
        role="dialog"
        aria-modal="true"
        aria-labelledby="student-profile-modal-title"
        onClick={onClose}
        className="fixed inset-0 z-[9998] bg-black/60 backdrop-blur-sm flex items-center justify-center p-3 sm:p-6 overflow-hidden overscroll-contain"
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="w-full max-w-lg max-h-[90dvh] rounded-2xl bg-white dark:bg-[#1E1A1A] border border-[#E6DFD5] dark:border-[#342D2D] shadow-2xl flex flex-col overflow-hidden"
        >
          {/* Sticky Modal Header */}
          <header className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-[#E6DFD5] dark:border-[#342D2D] bg-white/95 dark:bg-[#1E1A1A]/95 backdrop-blur px-5 py-3.5 shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-[#F9EFF0] dark:bg-[#2B2022] border border-[#E6DFD5] dark:border-[#3A2E2E] flex items-center justify-center shrink-0">
                <UserIcon className="w-4 h-4 text-[#6B1118] dark:text-[#E5B742]" />
              </div>
              <h3
                id="student-profile-modal-title"
                className="text-base sm:text-lg font-bold text-[#1C1917] dark:text-[#F5EFE9] truncate"
              >
                {t.competition.studentProfileTitle}
              </h3>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label={t.admin.closeBtn}
              title={t.admin.closeBtn}
              className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] rounded-xl border border-[#E6DFD5] dark:border-[#342D2D] bg-[#FAF8F5] dark:bg-[#272222] text-[#1C1917] dark:text-[#F5EFE9] hover:border-[#6B1118] hover:bg-[#F9EFF0] dark:hover:bg-[#2F2426] transition-colors cursor-pointer shrink-0"
            >
              <X className="w-5 h-5" />
            </button>
          </header>

          {/* Scrollable Profile Body */}
          <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-5">
            {/* Identity Header */}
            <div className="flex items-start gap-4">
              <div className="relative shrink-0">
                <UserAvatar
                  name={student.name}
                  avatarUrl={student.avatar_url}
                  sizeClass="w-16 h-16 sm:w-20 sm:h-20"
                  textClass="text-xl sm:text-2xl"
                  borderClass="border-2 border-[#D9A62E]"
                />
                <span
                  title={student.online ? t.community.onlineStatus : t.community.offlineStatus}
                  className={`absolute bottom-0.5 end-0.5 w-3.5 h-3.5 rounded-full ring-2 ring-white dark:ring-[#1E1A1A] ${
                    showGreenDot ? 'bg-[#059669]' : 'bg-[#A8A29E]'
                  }`}
                />
              </div>

              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <h4 className="text-lg sm:text-xl font-bold text-[#1C1917] dark:text-[#F5EFE9] break-words">
                    {student.name}
                  </h4>
                  {student.isCurrentUser && (
                    <span className="rounded-lg bg-[#F9EFF0] border border-[#E6DFD5] px-2 py-0.5 text-xs font-bold text-[#6B1118]">
                      {t.competition.youBadge}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {isTeacher ? (
                    <span className="inline-flex items-center gap-1 rounded-lg bg-[#FBF4DF] border border-[#D9A62E]/40 px-2.5 py-1 font-bold text-[#6B1118]">
                      <Shield className="w-3.5 h-3.5 text-[#D9A62E]" />
                      <span>{t.community.teacherBadge}</span>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 rounded-lg bg-[#FAF8F5] dark:bg-[#272222] border border-[#E6DFD5] dark:border-[#342D2D] px-2.5 py-1 font-semibold text-[#57534E] dark:text-[#B8AEA5]">
                      <GraduationCap className="w-3.5 h-3.5 text-[#6B1118] dark:text-[#E5B742]" />
                      <span>{student.grade || t.home.studentPortal}</span>
                    </span>
                  )}

                  {student.rank && (
                    <span className="inline-flex items-center gap-1 rounded-lg bg-[#FBF4DF] border border-[#D9A62E]/40 px-2.5 py-1 font-bold text-[#6B1118] tabular-nums">
                      {medal ? (
                        <span aria-hidden="true">{medal}</span>
                      ) : (
                        <Trophy className="w-3.5 h-3.5 text-[#D9A62E]" />
                      )}
                      <span>#{student.rank}</span>
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-0.5 text-xs">
                  <span
                    className={`inline-flex items-center gap-1.5 font-semibold ${
                      student.online ? 'text-[#065F46]' : 'text-[#57534E] dark:text-[#B8AEA5]'
                    }`}
                  >
                    <span
                      className={`w-2 h-2 rounded-full ${
                        showGreenDot ? 'bg-[#059669]' : 'bg-[#A8A29E]'
                      }`}
                    />
                    <span>
                      {student.online ? t.community.onlineStatus : t.community.offlineStatus}
                    </span>
                  </span>
                  {rel.text && (
                    <span className="text-[#78716C] dark:text-[#B8AEA5]">· {rel.text}</span>
                  )}
                </div>
              </div>
            </div>

            {/* Bio */}
            {cleanBio && (
              <div className="rounded-xl border border-[#E6DFD5] dark:border-[#342D2D] bg-[#FAF8F5] dark:bg-[#272222] p-4 space-y-1">
                <p className="text-[11px] font-bold uppercase tracking-wide text-[#57534E] dark:text-[#B8AEA5]">
                  {t.competition.bioLabel}
                </p>
                <p className="text-sm text-[#1C1917] dark:text-[#F5EFE9] leading-relaxed whitespace-pre-wrap break-words">
                  {cleanBio}
                </p>
              </div>
            )}

            {/* Academic Summary */}
            {hasStats && (
              <div className="space-y-3">
                <div className="flex items-center gap-2 text-xs font-bold text-[#6B1118] dark:text-[#E5B742]">
                  <Award className="w-4 h-4" />
                  <span>{t.competition.statsSummaryTitle}</span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
                  <div className="rounded-xl border border-[#E6DFD5] dark:border-[#342D2D] bg-[#FAF8F5] dark:bg-[#272222] p-3.5">
                    <p className="text-[#57534E] dark:text-[#B8AEA5]">
                      {t.competition.fairScoreLabel}
                    </p>
                    <p className="mt-1 text-lg font-bold text-[#6B1118] dark:text-[#E5B742] tabular-nums">
                      {student.fairScore ?? 0}%
                    </p>
                  </div>

                  <div className="rounded-xl border border-[#E6DFD5] dark:border-[#342D2D] bg-[#FAF8F5] dark:bg-[#272222] p-3.5">
                    <p className="text-[#57534E] dark:text-[#B8AEA5]">
                      {t.competition.totalPointsLabel}
                    </p>
                    <p className="mt-1 text-lg font-bold text-[#1C1917] dark:text-[#F5EFE9] tabular-nums">
                      {student.totalPoints ?? 0}{' '}
                      <span className="text-xs font-semibold">{t.competition.ptsUnit}</span>
                    </p>
                  </div>

                  <div className="rounded-xl border border-[#E6DFD5] dark:border-[#342D2D] bg-[#FAF8F5] dark:bg-[#272222] p-3.5">
                    <p className="text-[#57534E] dark:text-[#B8AEA5]">
                      {t.competition.accuracyLabel}
                    </p>
                    <p className="mt-1 text-lg font-bold text-[#059669] tabular-nums">
                      {student.accuracyPercent ?? 0}%
                    </p>
                  </div>

                  <div className="rounded-xl border border-[#E6DFD5] dark:border-[#342D2D] bg-[#FAF8F5] dark:bg-[#272222] p-3.5">
                    <p className="text-[#57534E] dark:text-[#B8AEA5]">
                      {t.competition.quizzesLabel}
                    </p>
                    <p className="mt-1 text-base font-bold text-[#1C1917] dark:text-[#F5EFE9] tabular-nums">
                      {student.quizzesCompleted ?? 0}
                    </p>
                  </div>

                  <div className="rounded-xl border border-[#E6DFD5] dark:border-[#342D2D] bg-[#FAF8F5] dark:bg-[#272222] p-3.5">
                    <p className="text-[#57534E] dark:text-[#B8AEA5]">
                      {t.competition.answeredCol}
                    </p>
                    <p className="mt-1 text-base font-bold text-[#1C1917] dark:text-[#F5EFE9] tabular-nums">
                      {student.correctAnswers ?? 0}/{student.questionsAnswered ?? 0}
                    </p>
                  </div>

                  <div className="rounded-xl border border-[#E6DFD5] dark:border-[#342D2D] bg-[#FAF8F5] dark:bg-[#272222] p-3.5">
                    <p className="text-[#57534E] dark:text-[#B8AEA5] inline-flex items-center gap-1">
                      <Flame className="w-3.5 h-3.5 text-[#D9A62E]" />
                      <span>{t.competition.activityCol}</span>
                    </p>
                    <p className="mt-1 text-base font-bold text-[#1C1917] dark:text-[#F5EFE9] tabular-nums">
                      {student.activityScore ?? 0}
                    </p>
                  </div>

                  {(student.avgScorePercent !== undefined || student.bestScorePercent !== undefined) && (
                    <>
                      <div className="rounded-xl border border-[#E6DFD5] dark:border-[#342D2D] bg-[#FAF8F5] dark:bg-[#272222] p-3.5">
                        <p className="text-[#57534E] dark:text-[#B8AEA5]">
                          {t.competition.avgScoreLabel}
                        </p>
                        <p className="mt-1 text-base font-bold text-[#1C1917] dark:text-[#F5EFE9] tabular-nums">
                          {student.avgScorePercent ?? 0}%
                        </p>
                      </div>

                      <div className="rounded-xl border border-[#E6DFD5] dark:border-[#342D2D] bg-[#FAF8F5] dark:bg-[#272222] p-3.5">
                        <p className="text-[#57534E] dark:text-[#B8AEA5]">
                          {t.competition.bestScoreLabel}
                        </p>
                        <p className="mt-1 text-base font-bold text-[#059669] tabular-nums">
                          {student.bestScorePercent ?? 0}%
                        </p>
                      </div>

                      <div className="rounded-xl border border-[#E6DFD5] dark:border-[#342D2D] bg-[#FAF8F5] dark:bg-[#272222] p-3.5">
                        <p className="text-[#57534E] dark:text-[#B8AEA5]">
                          {t.competition.quizPointsLabel}
                        </p>
                        <p className="mt-1 text-base font-bold text-[#6B1118] dark:text-[#E5B742] tabular-nums">
                          {student.quizPoints ?? 0}
                        </p>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Sticky / Fixed Footer */}
          <footer className="border-t border-[#E6DFD5] dark:border-[#342D2D] bg-[#FAF8F5] dark:bg-[#272222] px-5 py-3.5 flex items-center justify-end gap-2.5 shrink-0">
            {onMessage && !student.isCurrentUser && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onMessage();
                }}
                className="inline-flex items-center gap-2 rounded-xl bg-[#6B1118] px-4 py-2 text-xs sm:text-sm font-semibold text-white hover:bg-[#530D12] cursor-pointer min-h-[40px]"
              >
                <MessageSquare className="w-4 h-4 text-[#E5B742]" />
                <span>{t.community.messagePeerBtn}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[#E6DFD5] dark:border-[#342D2D] bg-white dark:bg-[#1E1A1A] px-4 py-2 text-xs sm:text-sm font-semibold text-[#1C1917] dark:text-[#F5EFE9] hover:border-[#6B1118] cursor-pointer min-h-[40px]"
            >
              {t.admin.closeBtn}
            </button>
          </footer>
        </div>
      </div>
    </PreviewPortal>
  );
};
