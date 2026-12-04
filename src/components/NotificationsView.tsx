import React, { useEffect, useState } from 'react';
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
import { NotificationItem, TabId } from '../types';
import { formatUtcDateTime } from '../utils/dateFormat';

export interface InitialNotificationTarget {
  seq: number;
  id?: number | null;
  fallback?: Partial<NotificationItem>;
}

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
  const [readIds, setReadIds] = useState<Record<number, boolean>>({});
  const handledTargetSeqRef = React.useRef<number>(0);

  useEffect(() => {
    if (!selectedNotification) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSelectedNotification(null);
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

  const handleOpenNotification = async (item: NotificationItem) => {
    setActionError(null);
    const alreadyRead = isNotificationRead(item);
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
  };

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

  const getCategoryIcon = (cat: NotificationItem['category']) => {
    switch (cat) {
      case 'question':
      case 'chapter':
        return <BookOpen className="w-4 h-4 text-[#6B1118]" />;
      case 'material':
        return <FileText className="w-4 h-4 text-[#D9A62E]" />;
      case 'reply':
        return <MessageSquare className="w-4 h-4 text-[#6B1118]" />;
      default:
        return <Megaphone className="w-4 h-4 text-[#6B1118]" />;
    }
  };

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
          notifications.map((n) => {
            const read = isNotificationRead(n);
            const fullBody = getFullNotificationBody(n);
            return (
              <button
                key={n.id}
                type="button"
                onClick={() => void handleOpenNotification(n)}
                className={`w-full text-start p-4 sm:p-5 flex items-start justify-between gap-3 sm:gap-4 transition-colors cursor-pointer ${
                  !read ? 'bg-[#F9EFF0]/60 hover:bg-[#F9EFF0]' : 'hover:bg-[#FAF8F5]'
                }`}
              >
                <div className="flex items-start gap-3.5 min-w-0 flex-1">
                  <div className="w-9 h-9 rounded-xl bg-white border border-[#E6DFD5] flex items-center justify-center shrink-0 mt-0.5">
                    {getCategoryIcon(n.category)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[#57534E]">
                      <span className="font-semibold text-[#6B1118]">
                        {t.notifications.categories[n.category] || n.category}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">{formatUtcDateTime(n.created_at)}</span>
                      {!read && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-bold text-[#6B1118]">
                            {t.notifications.unreadTag}
                          </span>
                        </>
                      )}
                    </div>
                    <h4 className="mt-1 text-sm sm:text-base font-semibold text-[#1C1917] break-words">
                      {n.title}
                    </h4>
                    <p className="mt-0.5 text-sm text-[#57534E] line-clamp-2 whitespace-pre-line break-words">
                      {fullBody}
                    </p>
                    <span className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-[#6B1118]">
                      <span>{t.notifications.viewDetails}</span>
                      <NavArrow className="w-3.5 h-3.5 shrink-0" />
                    </span>
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>

      {selectedNotification && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 backdrop-blur-[2px] p-0 sm:p-4 g9-animate-fade-in overscroll-contain"
          onClick={() => setSelectedNotification(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="notification-detail-title"
            aria-describedby="notification-detail-body"
            onClick={(e) => e.stopPropagation()}
            className="w-full sm:max-w-xl max-h-[85vh] max-h-[85dvh] flex flex-col rounded-t-3xl sm:rounded-2xl bg-white border border-[#E6DFD5] shadow-2xl overflow-hidden g9-animate-modal-pop"
          >
            <div className="px-5 py-4 sm:px-6 border-b border-[#E6DFD5] flex items-start justify-between gap-3 shrink-0">
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-[#FAF8F5] border border-[#E6DFD5] flex items-center justify-center shrink-0 mt-0.5">
                  {getCategoryIcon(selectedNotification.category)}
                </div>
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center rounded-md bg-[#F9EFF0] px-2.5 py-0.5 text-xs font-semibold text-[#6B1118]">
                      {t.notifications.categories[selectedNotification.category] ||
                        selectedNotification.category}
                    </span>
                    <span className="inline-flex items-center rounded-md bg-[#ECFDF5] px-2 py-0.5 text-[11px] font-semibold text-[#065F46]">
                      {t.notifications.readTag}
                    </span>
                  </div>
                  <p className="text-xs text-[#57534E] tabular-nums">
                    {t.notifications.receivedLabel}: {formatUtcDateTime(selectedNotification.created_at)}
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setSelectedNotification(null)}
                aria-label={t.notifications.closeDetail}
                className="inline-flex items-center justify-center w-11 h-11 rounded-xl border border-[#E6DFD5] bg-white text-[#57534E] hover:text-[#1C1917] hover:border-[#6B1118] transition-colors cursor-pointer shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6 space-y-4">
              <h3
                id="notification-detail-title"
                className="text-lg sm:text-xl font-bold text-[#1C1917] leading-snug break-words"
              >
                {selectedNotification.title}
              </h3>

              {selectedNotification.author_name && (
                <div className="inline-flex items-center gap-2 text-xs font-medium text-[#57534E]">
                  <UserIcon className="w-3.5 h-3.5 text-[#6B1118] shrink-0" />
                  <span className="break-words">{selectedNotification.author_name}</span>
                </div>
              )}

              <div
                id="notification-detail-body"
                className="text-sm sm:text-base text-[#1C1917] leading-relaxed whitespace-pre-line break-words"
              >
                {getFullNotificationBody(selectedNotification)}
              </div>

              {selectedNotification.attachment_name && (
                <div className="inline-flex items-center gap-2 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-3.5 py-2 text-xs sm:text-sm text-[#57534E] max-w-full">
                  <Paperclip className="w-4 h-4 text-[#6B1118] shrink-0" />
                  <span className="break-all">
                    {t.notifications.attachmentLabel}: {selectedNotification.attachment_name}
                  </span>
                </div>
              )}
            </div>

            <div className="px-5 pt-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] sm:px-6 border-t border-[#E6DFD5] bg-[#FAF8F5] flex flex-wrap items-center justify-end gap-3 shrink-0">
              <button
                type="button"
                onClick={() => setSelectedNotification(null)}
                className="inline-flex items-center justify-center rounded-xl border border-[#E6DFD5] bg-white px-4 py-2.5 text-sm font-semibold text-[#1C1917] hover:border-[#6B1118] transition-colors cursor-pointer min-h-[44px]"
              >
                {t.notifications.closeDetail}
              </button>

              {selectedNotification.link_tab &&
                selectedNotification.link_tab !== 'notifications' && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetTab = selectedNotification.link_tab;
                      setSelectedNotification(null);
                      onNavigate(targetTab);
                    }}
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#6B1118] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] transition-colors cursor-pointer min-h-[44px]"
                  >
                    <span>
                      {t.notifications.openSection} {getTargetTabLabel(selectedNotification.link_tab)}
                    </span>
                    <NavArrow className="w-4 h-4 shrink-0" />
                  </button>
                )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
