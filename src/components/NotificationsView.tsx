import React, { useCallback, useEffect, useState } from 'react';
import {
  Bell,
  BellOff,
  BookOpen,
  CheckCheck,
  ChevronLeft,
  ChevronRight,
  FileText,
  Megaphone,
  MessageSquare,
  Paperclip,
  User as UserIcon,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { type PushUnsupportedReason } from '../hooks/usePushNotifications';
import { useLanguage } from '../contexts/LanguageContext';
import { useModalScrollLock } from '../lib/modalScrollLock';
import { NotificationItem, TabId } from '../types';
import { formatUtcDateTime } from '../utils/dateFormat';
import { PreviewPortal } from './PreviewModalShell';

const RTL_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const RTL_CHAR_GLOBAL_RE =
  /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LTR_CHAR_GLOBAL_RE = /[A-Za-z]/g;

function detectTextDirection(text: string, fallbackDir: 'rtl' | 'ltr'): 'rtl' | 'ltr' {
  const rtlCount = text.match(RTL_CHAR_GLOBAL_RE)?.length ?? 0;
  const ltrCount = text.match(LTR_CHAR_GLOBAL_RE)?.length ?? 0;
  if (rtlCount === 0 && ltrCount === 0) return fallbackDir;
  if (rtlCount > 0 && ltrCount === 0) return 'rtl';
  if (ltrCount > 0 && rtlCount === 0) return 'ltr';

  for (const ch of text) {
    if (RTL_CHAR_RE.test(ch)) return 'rtl';
    if (/[A-Za-z]/.test(ch)) {
      return rtlCount >= ltrCount ? 'rtl' : 'ltr';
    }
  }
  return fallbackDir;
}

function renderInlineEmphasis(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  if (parts.length === 1) return text;
  return parts.map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-white">
          {part.slice(2, -2)}
        </strong>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

type BodyBlock =
  | { type: 'spacer' }
  | { type: 'bullet-list'; items: string[] }
  | { type: 'ordered-list'; items: string[] }
  | { type: 'paragraph'; text: string };

function parseNotificationBodyBlocks(rawBody: string): BodyBlock[] {
  const lines = rawBody.split(/\r?\n/);
  const blocks: BodyBlock[] = [];
  let activeBullets: string[] | null = null;
  let activeOrdered: string[] | null = null;

  const flushLists = () => {
    if (activeBullets && activeBullets.length > 0) {
      blocks.push({ type: 'bullet-list', items: activeBullets });
      activeBullets = null;
    }
    if (activeOrdered && activeOrdered.length > 0) {
      blocks.push({ type: 'ordered-list', items: activeOrdered });
      activeOrdered = null;
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushLists();
      const prev = blocks[blocks.length - 1];
      if (prev && prev.type !== 'spacer') {
        blocks.push({ type: 'spacer' });
      }
      continue;
    }

    const bulletMatch = trimmed.match(/^(?:[•▪▸●◦‣–—]|\*(?!\*)|-(?!-))\s+(.+)$/);
    if (bulletMatch) {
      if (activeOrdered) flushLists();
      if (!activeBullets) activeBullets = [];
      activeBullets.push(bulletMatch[1].trim());
      continue;
    }

    const orderedMatch = trimmed.match(/^[0-9\u0660-\u0669]+[.)]\s+(.+)$/);
    if (orderedMatch) {
      if (activeBullets) flushLists();
      if (!activeOrdered) activeOrdered = [];
      activeOrdered.push(orderedMatch[1].trim());
      continue;
    }

    flushLists();
    blocks.push({ type: 'paragraph', text: trimmed });
  }

  flushLists();
  while (blocks.length > 0 && blocks[blocks.length - 1].type === 'spacer') {
    blocks.pop();
  }
  return blocks;
}

function renderFormattedNotificationBody(
  rawBody: string,
  fallbackDir: 'rtl' | 'ltr'
): React.ReactNode {
  const trimmedBody = rawBody.trim();
  if (!trimmedBody) return null;

  const blocks = parseNotificationBodyBlocks(trimmedBody);
  return blocks.map((block, index) => {
    if (block.type === 'spacer') {
      return <div key={`sp-${index}`} className="h-1" aria-hidden="true" />;
    }

    if (block.type === 'bullet-list') {
      const joined = block.items.join(' ');
      const listDir = detectTextDirection(joined, fallbackDir);
      return (
        <ul
          key={`ul-${index}`}
          dir={listDir}
          className="list-disc ps-5 space-y-1.5 text-sm sm:text-[15px] text-[#EDE7DF] leading-relaxed marker:text-[#E5B742]"
        >
          {block.items.map((item, itemIdx) => (
            <li key={itemIdx} className="break-words">
              <bdi dir="auto">{renderInlineEmphasis(item)}</bdi>
            </li>
          ))}
        </ul>
      );
    }

    if (block.type === 'ordered-list') {
      const joined = block.items.join(' ');
      const listDir = detectTextDirection(joined, fallbackDir);
      return (
        <ol
          key={`ol-${index}`}
          dir={listDir}
          className="list-decimal ps-5 space-y-1.5 text-sm sm:text-[15px] text-[#EDE7DF] leading-relaxed marker:text-[#E5B742] marker:font-semibold"
        >
          {block.items.map((item, itemIdx) => (
            <li key={itemIdx} className="break-words">
              <bdi dir="auto">{renderInlineEmphasis(item)}</bdi>
            </li>
          ))}
        </ol>
      );
    }

    const lineDir = detectTextDirection(block.text, fallbackDir);
    const nextBlock = blocks[index + 1];
    const isSubheading =
      block.text.endsWith(':') &&
      block.text.length <= 90 &&
      nextBlock &&
      (nextBlock.type === 'bullet-list' || nextBlock.type === 'ordered-list');

    return (
      <p
        key={`p-${index}`}
        dir={lineDir}
        className={`break-words leading-relaxed ${
          isSubheading
            ? 'text-sm sm:text-[15px] font-semibold text-white pt-1'
            : 'text-sm sm:text-[15px] text-[#E3DCD3]'
        }`}
      >
        <bdi dir="auto">{renderInlineEmphasis(block.text)}</bdi>
      </p>
    );
  });
}

export interface InitialNotificationTarget {
  seq: number;
  id?: number | null;
  fallback?: Partial<NotificationItem>;
}

function renderNotificationCategoryIcon(
  cat: NotificationItem['category'],
  onDark = false
): React.ReactNode {
  const iconColor = onDark ? 'text-[#E5B742]' : 'text-[#6B1118]';
  switch (cat) {
    case 'question':
    case 'chapter':
      return <BookOpen className={`w-4 h-4 ${iconColor}`} />;
    case 'material':
      return <FileText className="w-4 h-4 text-[#D9A62E]" />;
    case 'reply':
      return <MessageSquare className={`w-4 h-4 ${iconColor}`} />;
    default:
      return <Megaphone className={`w-4 h-4 ${iconColor}`} />;
  }
}

interface NotificationRowProps {
  item: NotificationItem;
  read: boolean;
  fullBody: string;
  categoryLabel: string;
  unreadTagLabel: string;
  viewDetailsLabel: string;
  dir: 'rtl' | 'ltr';
  onOpen: (item: NotificationItem) => void;
}

const NotificationRow = React.memo<NotificationRowProps>(
  ({
    item,
    read,
    fullBody,
    categoryLabel,
    unreadTagLabel,
    viewDetailsLabel,
    dir,
    onOpen,
  }) => {
    const NavArrow = dir === 'rtl' ? ChevronLeft : ChevronRight;
    const titleDir = detectTextDirection(item.title, dir);
    const bodyDir = detectTextDirection(fullBody, dir);
    return (
      <button
        type="button"
        onClick={() => onOpen(item)}
        className={`w-full text-start p-4 sm:p-5 flex items-start justify-between gap-3 sm:gap-4 transition-colors cursor-pointer ${
          !read ? 'bg-[#F9EFF0]/60 hover:bg-[#F9EFF0]' : 'hover:bg-[#FAF8F5]'
        }`}
      >
        <div className="flex items-start gap-3.5 min-w-0 flex-1">
          <div className="w-9 h-9 rounded-xl bg-white border border-[#E6DFD5] flex items-center justify-center shrink-0 mt-0.5">
            {renderNotificationCategoryIcon(item.category)}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#57534E]">
              <span className="font-semibold text-[#6B1118]">{categoryLabel}</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">{formatUtcDateTime(item.created_at)}</span>
              {!read && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-bold text-[#6B1118]">{unreadTagLabel}</span>
                </>
              )}
            </div>
            <h4
              dir={titleDir}
              className="mt-1 text-sm sm:text-base font-semibold text-[#1C1917] break-words"
            >
              {item.title}
            </h4>
            <p
              dir={bodyDir}
              className="mt-0.5 text-sm text-[#57534E] line-clamp-2 whitespace-pre-line break-words"
            >
              {fullBody}
            </p>
            <span className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-[#6B1118]">
              <span>{viewDetailsLabel}</span>
              <NavArrow className="w-3.5 h-3.5 shrink-0" />
            </span>
          </div>
        </div>
      </button>
    );
  }
);
NotificationRow.displayName = 'NotificationRow';

interface NotificationsViewProps {
  notifications: NotificationItem[];
  unreadCount: number;
  pushSupported: boolean;
  pushSubscribed: boolean;
  pushPermission?: NotificationPermission;
  pushBusy: boolean;
  pushError: string | null;
  pushUnsupportedReason?: PushUnsupportedReason;
  pushVapidMissingDetails?: string | null;
  pushTestBusy?: boolean;
  pushTestResult?: { ok: boolean; message: string } | null;
  onEnablePush: () => Promise<boolean>;
  onDisablePush: () => Promise<void>;
  onSendTestPush?: () => Promise<boolean>;
  onRefresh: () => Promise<void>;
  onNavigate: (tab: TabId) => void;
  initialNotificationTarget?: InitialNotificationTarget | null;
  onClearInitialNotificationTarget?: () => void;
}

export const NotificationsView: React.FC<NotificationsViewProps> = ({
  notifications,
  unreadCount,
  pushSupported,
  pushSubscribed,
  pushPermission = 'default',
  pushBusy,
  pushError,
  pushUnsupportedReason = null,
  pushVapidMissingDetails = null,
  onEnablePush,
  onDisablePush,
  onRefresh,
  onNavigate,
  initialNotificationTarget = null,
  onClearInitialNotificationTarget,
}) => {
  const { t, dir } = useLanguage();
  const [actionError, setActionError] = useState<string | null>(null);
  const [selectedNotification, setSelectedNotification] = useState<NotificationItem | null>(null);
  const [selectedWasUnread, setSelectedWasUnread] = useState<boolean>(false);
  const [readIds, setReadIds] = useState<Record<number, boolean>>({});
  const handledTargetSeqRef = React.useRef<number>(0);

  useModalScrollLock(Boolean(selectedNotification));

  const closeDetailModal = () => {
    setSelectedNotification(null);
    setSelectedWasUnread(false);
  };

  useEffect(() => {
    if (!selectedNotification) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeDetailModal();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [selectedNotification]);

  const isNotificationRead = (item: NotificationItem): boolean =>
    item.is_read !== 0 || Boolean(readIds[item.id]);

  const getFullNotificationBody = (item: NotificationItem): string =>
    item.full_body || item.message || item.body || '';

  const getTargetTabLabel = (tab: TabId): string => {
    switch (tab) {
      case 'home':
        return t.nav.home;
      case 'community':
        return t.nav.community;
      case 'competition':
        return t.nav.competition;
      case 'admin-dashboard':
        return t.nav.adminDashboard;
      case 'multiple-choice':
        return t.nav.multipleChoice;
      case 'textbooks-qa':
        return t.nav.textbooksQa;
      case 'general-questions':
        return t.nav.generalQuestions;
      case 'ask-teacher':
        return t.nav.askTeacher;
      case 'notifications':
        return t.nav.notifications;
      case 'ai-studio':
        return t.nav.scienceStudio;
      case 'profile':
        return t.nav.profile;
      case 'settings':
        return t.nav.settings;
      case 'about':
        return t.nav.about;
      default:
        return t.nav.home;
    }
  };

  const readIdsRef = React.useRef(readIds);
  useEffect(() => {
    readIdsRef.current = readIds;
  }, [readIds]);

  const handleOpenNotification = useCallback(
    async (item: NotificationItem) => {
      setActionError(null);
      const alreadyRead = item.is_read !== 0 || Boolean(readIdsRef.current[item.id]);
      setSelectedWasUnread(!alreadyRead);
      setSelectedNotification({ ...item, is_read: 1 });

      if (!alreadyRead && item.id > 0) {
        setReadIds((prev) => ({ ...prev, [item.id]: true }));
        try {
          await apiFetch(`/api/notifications/${item.id}/read`, { method: 'POST' });
          await onRefresh();
        } catch (err) {
          setActionError(
            err instanceof Error ? err.message : 'Unable to mark notification as read.'
          );
        }
      }
    },
    [onRefresh]
  );

  useEffect(() => {
    if (!initialNotificationTarget || initialNotificationTarget.seq === handledTargetSeqRef.current) {
      return;
    }

    const targetId = initialNotificationTarget.id ?? null;
    const matched = targetId
      ? notifications.find((item) => item.id === targetId)
      : initialNotificationTarget.fallback?.title
      ? notifications.find(
          (item) =>
            item.title.trim() === initialNotificationTarget.fallback?.title?.trim()
        )
      : notifications[0];

    if (matched) {
      handledTargetSeqRef.current = initialNotificationTarget.seq;
      void handleOpenNotification(matched);
      onClearInitialNotificationTarget?.();
      return;
    }

    if (initialNotificationTarget.fallback?.title || initialNotificationTarget.fallback?.body) {
      handledTargetSeqRef.current = initialNotificationTarget.seq;
      const synthetic: NotificationItem = {
        id: targetId && targetId > 0 ? targetId : 0,
        user_id: 0,
        title: initialNotificationTarget.fallback.title || 'Grade 9 Hub',
        body: initialNotificationTarget.fallback.body || '',
        full_body:
          initialNotificationTarget.fallback.full_body ||
          initialNotificationTarget.fallback.message ||
          initialNotificationTarget.fallback.body ||
          '',
        message:
          initialNotificationTarget.fallback.message ||
          initialNotificationTarget.fallback.body ||
          '',
        category: initialNotificationTarget.fallback.category || 'announcement',
        link_tab: initialNotificationTarget.fallback.link_tab || 'notifications',
        link_url: initialNotificationTarget.fallback.link_url || null,
        attachment_name: initialNotificationTarget.fallback.attachment_name || null,
        author_name: initialNotificationTarget.fallback.author_name || null,
        is_read: 1,
        created_at:
          initialNotificationTarget.fallback.created_at || new Date().toISOString(),
      };
      setSelectedWasUnread(true);
      setSelectedNotification(synthetic);
      onClearInitialNotificationTarget?.();
    }
  }, [initialNotificationTarget, notifications]);

  const handleMarkAllRead = async () => {
    setActionError(null);
    const nextMap: Record<number, boolean> = {};
    for (const item of notifications) {
      nextMap[item.id] = true;
    }
    setReadIds((prev) => ({ ...prev, ...nextMap }));
    setSelectedNotification((prev) => (prev ? { ...prev, is_read: 1 } : prev));
    try {
      await apiFetch('/api/notifications/read-all', { method: 'POST' });
      await onRefresh();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Unable to mark all notifications as read.'
      );
    }
  };

  const getCategoryIcon = renderNotificationCategoryIcon;

  const NavArrow = dir === 'rtl' ? ChevronLeft : ChevronRight;

  const statusTone =
    pushUnsupportedReason !== null
      ? 'bg-[#FBF4DF]/80 text-[#6B1118] border border-[#D9A62E]/40'
      : pushSubscribed
      ? 'bg-[#ECFDF5] text-[#065F46] border border-[#059669]/30'
      : pushPermission === 'denied'
      ? 'bg-[#FEF2F2] text-[#991B1B] border border-[#DC2626]/30'
      : 'bg-[#FAF8F5] text-[#57534E] border border-[#E6DFD5]';

  const statusText =
    pushUnsupportedReason !== null
      ? t.notifications.statusSetupRequired
      : pushSubscribed
      ? t.notifications.statusEnabled
      : pushPermission === 'denied'
      ? t.notifications.statusBlocked
      : t.notifications.statusDisabled;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-2xl sm:text-3xl font-bold text-[#1C1917]">
              {t.notifications.title}
            </h2>
            <span className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${statusTone}`}>
              {statusText}
            </span>
          </div>
          <p className="text-sm text-[#57534E] mt-1 tabular-nums">
            {unreadCount} {t.notifications.unreadLabel}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {pushSupported && pushUnsupportedReason !== 'vapid_missing' && (
            <button
              type="button"
              disabled={pushBusy}
              onClick={pushSubscribed ? onDisablePush : onEnablePush}
              className={`inline-flex items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors cursor-pointer min-h-[44px] disabled:opacity-60 ${
                pushSubscribed
                  ? 'border border-[#E6DFD5] bg-white text-[#1C1917] hover:border-[#6B1118]'
                  : 'bg-[#6B1118] text-white hover:bg-[#530D12]'
              }`}
            >
              {pushSubscribed ? (
                <>
                  <BellOff className="w-4 h-4 text-[#57534E]" />
                  <span>{t.notifications.pushActive}</span>
                </>
              ) : (
                <>
                  <Bell className="w-4 h-4 text-[#E5B742]" />
                  <span>
                    {pushBusy ? t.notifications.enablingPush : t.notifications.enablePush}
                  </span>
                </>
              )}
            </button>
          )}

          {unreadCount > 0 && (
            <button
              type="button"
              onClick={handleMarkAllRead}
              className="inline-flex items-center gap-2 rounded-xl border border-[#E6DFD5] bg-white px-4 py-2.5 text-sm font-semibold text-[#6B1118] hover:border-[#6B1118] cursor-pointer min-h-[44px]"
            >
              <CheckCheck className="w-4 h-4" />
              <span>{t.notifications.markAllRead}</span>
            </button>
          )}
        </div>
      </div>

      {(pushError || actionError) && (
        <div className="rounded-xl border border-[#DC2626]/30 bg-[#FEF2F2] px-4 py-3 text-sm text-[#991B1B]">
          {actionError || pushError}
        </div>
      )}

      {pushPermission === 'denied' && pushUnsupportedReason === null && (
        <div
          role="status"
          className="rounded-2xl border border-[#DC2626]/30 bg-[#FEF2F2] px-5 py-4 text-xs sm:text-sm text-[#991B1B] leading-relaxed"
        >
          {t.settings.notificationsBlockedHelp}
        </div>
      )}

      {pushUnsupportedReason === 'ios_home_screen' && (
        <div
          role="region"
          aria-label={t.notifications.iosBrowserTitle}
          className="rounded-2xl border border-[#D9A62E]/45 bg-[#FBF4DF]/75 px-5 py-4 space-y-1.5"
        >
          <p className="text-sm font-bold text-[#6B1118] flex items-center gap-2">
            <Bell className="w-4 h-4 text-[#D9A62E] shrink-0" />
            <span>{t.notifications.iosBrowserTitle}</span>
          </p>
          <p className="text-xs sm:text-sm text-[#57534E] leading-relaxed">
            {t.notifications.iosBrowserSteps}
          </p>
        </div>
      )}

      {pushUnsupportedReason === 'unsupported' && (
        <div
          role="region"
          aria-label={t.notifications.unsupportedTitle}
          className="rounded-2xl border border-[#E6DFD5] bg-[#FAF8F5] px-5 py-4 space-y-1.5"
        >
          <p className="text-sm font-bold text-[#1C1917] flex items-center gap-2">
            <BellOff className="w-4 h-4 text-[#57534E] shrink-0" />
            <span>{t.notifications.unsupportedTitle}</span>
          </p>
          <p className="text-xs sm:text-sm text-[#57534E] leading-relaxed">
            {t.notifications.unsupportedDesc}
          </p>
        </div>
      )}

      {pushUnsupportedReason === 'vapid_missing' && (
        <div
          role="status"
          className="rounded-2xl border border-[#D9A62E]/45 bg-[#FBF4DF]/75 px-5 py-3.5 text-xs sm:text-sm text-[#57534E] leading-relaxed space-y-1"
        >
          <p>{t.notifications.vapidUnavailableDesc}</p>
          {pushVapidMissingDetails && (
            <p className="text-[11px] font-mono text-[#6B1118]/90 break-words" dir="ltr">
              {pushVapidMissingDetails}
            </p>
          )}
        </div>
      )}

      <div className="rounded-2xl bg-white border border-[#E6DFD5] divide-y divide-[#E6DFD5] overflow-hidden">
        {notifications.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <Bell className="w-9 h-9 text-[#D9A62E] mx-auto" />
            <p className="text-base font-semibold text-[#1C1917]">
              {t.notifications.allCaughtUp}
            </p>
            <p className="text-sm text-[#57534E]">{t.notifications.emptyDesc}</p>
          </div>
        ) : (
          notifications.map((n) => (
            <NotificationRow
              key={n.id}
              item={n}
              read={isNotificationRead(n)}
              fullBody={getFullNotificationBody(n)}
              categoryLabel={t.notifications.categories[n.category] || n.category}
              unreadTagLabel={t.notifications.unreadTag}
              viewDetailsLabel={t.notifications.viewDetails}
              dir={dir}
              onOpen={handleOpenNotification}
            />
          ))
        )}
      </div>

      {selectedNotification && (
        <PreviewPortal>
          <div
            dir={dir}
            className="fixed inset-0 z-[9999] h-dvh max-h-dvh w-full max-w-full overflow-hidden flex items-center justify-center bg-[#0D0809]/80 backdrop-blur-sm p-3 sm:p-5 pb-[max(0.75rem,env(safe-area-inset-bottom))] overscroll-contain g9-animate-fade-in"
            onClick={closeDetailModal}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="notification-detail-title"
              aria-describedby="notification-detail-body"
              onClick={(e) => e.stopPropagation()}
              className="w-full sm:max-w-xl max-h-[86dvh] flex flex-col rounded-2xl bg-[#1A1616] border border-[#6B1118]/65 shadow-[0_24px_64px_rgba(0,0,0,0.68)] overflow-hidden text-[#F5F1EB] g9-animate-modal-pop"
            >
              {/* Sticky Dark Maroon Header Bar */}
              <header className="sticky top-0 z-20 shrink-0 bg-gradient-to-r from-[#4E0B11] via-[#651018] to-[#3A070C] border-b border-white/15 px-4 py-3 sm:px-5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-9 h-9 rounded-xl bg-black/25 border border-[#E5B742]/35 flex items-center justify-center shrink-0">
                    {getCategoryIcon(selectedNotification.category, true)}
                  </div>
                  <p className="text-sm sm:text-base font-bold text-white truncate">
                    {t.notifications.detailHeaderTitle}
                  </p>
                </div>

                <button
                  type="button"
                  onClick={closeDetailModal}
                  aria-label={t.notifications.closeDetail}
                  title={t.notifications.closeDetail}
                  className="inline-flex items-center justify-center w-11 h-11 min-w-[44px] min-h-[44px] rounded-full border border-white/25 bg-black/25 text-white hover:bg-white/15 hover:border-[#E5B742]/70 active:bg-white/25 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5B742]"
                >
                  <X className="w-5 h-5" />
                </button>
              </header>

              {/* Scrollable Dark Charcoal Card Body */}
              <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6 sm:py-5 space-y-4 bg-[#1A1616]">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-white/10">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center rounded-lg bg-[#6B1118]/40 border border-[#8E1C26]/65 px-2.5 py-1 text-xs font-semibold text-[#FCE1E4]">
                      {selectedWasUnread
                        ? t.notifications.newNotificationBadge
                        : t.notifications.categories[selectedNotification.category] ||
                          selectedNotification.category}
                    </span>
                    <span className="text-xs font-medium text-[#B8B0A6]">
                      {selectedWasUnread
                        ? t.notifications.categories[selectedNotification.category] ||
                          selectedNotification.category
                        : t.notifications.readTag}
                    </span>
                  </div>
                  <p className="text-xs text-[#B8B0A6] tabular-nums">
                    {t.notifications.receivedLabel}:{' '}
                    {formatUtcDateTime(selectedNotification.created_at)}
                  </p>
                </div>

                <h3
                  id="notification-detail-title"
                  dir={detectTextDirection(selectedNotification.title, dir)}
                  className="text-lg sm:text-xl font-bold text-[#F5F1EB] leading-snug break-words"
                >
                  {selectedNotification.title}
                </h3>

                {selectedNotification.author_name && (
                  <div className="inline-flex items-center gap-2 text-xs font-medium text-[#B8B0A6]">
                    <UserIcon className="w-3.5 h-3.5 text-[#E5B742] shrink-0" />
                    <span className="break-words">{selectedNotification.author_name}</span>
                  </div>
                )}

                <div
                  id="notification-detail-body"
                  className="rounded-xl border border-white/10 bg-[#231D1D] p-4 sm:p-5 space-y-2.5"
                >
                  {renderFormattedNotificationBody(
                    getFullNotificationBody(selectedNotification),
                    dir
                  )}
                </div>

                {selectedNotification.attachment_name && (
                  <div className="inline-flex items-center gap-2 rounded-xl border border-white/15 bg-[#231D1D] px-3.5 py-2.5 text-xs sm:text-sm text-[#D6CFC7] max-w-full">
                    <Paperclip className="w-4 h-4 text-[#E5B742] shrink-0" />
                    <span className="break-all">
                      {t.notifications.attachmentLabel}: {selectedNotification.attachment_name}
                    </span>
                  </div>
                )}
              </div>

              {/* Bottom Action Footer */}
              <footer className="px-4 py-3.5 sm:px-6 border-t border-white/10 bg-[#211B1B] flex flex-wrap items-center justify-end gap-2.5 shrink-0">
                <button
                  type="button"
                  onClick={closeDetailModal}
                  className="inline-flex items-center justify-center rounded-xl border border-white/15 bg-white/5 px-4 py-2.5 text-sm font-semibold text-[#F5F1EB] hover:bg-white/15 hover:border-white/30 transition-colors cursor-pointer min-h-[44px]"
                >
                  {t.notifications.closeDetail}
                </button>

                {selectedNotification.link_tab &&
                  selectedNotification.link_tab !== 'notifications' && (
                    <button
                      type="button"
                      onClick={() => {
                        const targetTab = selectedNotification.link_tab;
                        closeDetailModal();
                        onNavigate(targetTab);
                      }}
                      className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#6B1118] border border-[#E5B742]/30 px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] transition-colors cursor-pointer min-h-[44px]"
                    >
                      <span>
                        {t.notifications.openSection}{' '}
                        {getTargetTabLabel(selectedNotification.link_tab)}
                      </span>
                      <NavArrow className="w-4 h-4 shrink-0 text-[#E5B742]" />
                    </button>
                  )}
              </footer>
            </div>
          </div>
        </PreviewPortal>
      )}
    </div>
  );
};
