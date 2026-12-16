import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Download,
  FileText,
  Image as ImageIcon,
  MessageSquare,
  Paperclip,
  Send,
  Trash2,
  User as UserIcon,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { isPermissionDeniedError, subscribeCloudTeacherMessages } from '../lib/cloudAccounts';
import { useLanguage } from '../contexts/LanguageContext';
import { TeacherMessage, TeacherThread, User } from '../types';
import type { LiveCommunityEvent } from './CommunityView';
import { UserAvatar } from './UserAvatar';
import { formatUtcDateTime } from '../utils/dateFormat';
import { getAttachmentDownloadHref } from '../lib/textbookCatalog';
import { useModalScrollLock } from '../lib/modalScrollLock';
import { PreviewPortal } from './PreviewModalShell';

function formatFriendlyMessagingError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err || fallback);
  let msg = raw;
  if (raw.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as { error?: string };
      if (typeof parsed?.error === 'string' && parsed.error) {
        msg = parsed.error;
      }
    } catch {
      // ignore non-JSON
    }
  }
  if (isPermissionDeniedError(msg) || isPermissionDeniedError(err)) {
    return 'Unable to send message due to cloud permissions. Please sign out and sign back in with your verified account.';
  }
  if (msg.toLowerCase().includes('requires the live backend server')) {
    return fallback;
  }
  return msg || fallback;
}

interface AskTeacherViewProps {
  user: User;
  initialStudentId?: number | null;
  liveEvent?: LiveCommunityEvent | null;
  onClearInitialStudentId?: () => void;
  onRefreshNotifications: () => Promise<void>;
}

export const AskTeacherView: React.FC<AskTeacherViewProps> = ({
  user,
  initialStudentId,
  liveEvent,
  onClearInitialStudentId,
  onRefreshNotifications,
}) => {
  const { t, dir } = useLanguage();
  const isPrivileged = user.role === 'teacher' || Boolean(user.isAdmin);
  const BackIcon = dir === 'rtl' ? ArrowRight : ArrowLeft;

  const [threads, setThreads] = useState<TeacherThread[]>([]);
  const [activeStudentId, setActiveStudentId] = useState<number | null>(
    isPrivileged ? initialStudentId ?? null : user.id
  );
  const [mobileShowChat, setMobileShowChat] = useState(Boolean(initialStudentId));
  const [messages, setMessages] = useState<TeacherMessage[]>([]);
  const [messageText, setMessageText] = useState('');
  const [attachment, setAttachment] = useState<File | null>(null);
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [previewImage, setPreviewImage] = useState<{ url: string; name: string } | null>(null);

  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const activeStudentIdRef = useRef<number | null>(activeStudentId);

  useEffect(() => {
    activeStudentIdRef.current = activeStudentId;
  }, [activeStudentId]);

  useModalScrollLock(Boolean(previewImage));

  useEffect(() => {
    if (!previewImage) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPreviewImage(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewImage]);

  const loadThreads = useCallback(async () => {
    try {
      const data = await apiFetch<{ threads: TeacherThread[] }>('/api/messages/threads');
      setThreads(data.threads);
      if (
        isPrivileged &&
        !initialStudentId &&
        activeStudentIdRef.current === null &&
        data.threads.length > 0
      ) {
        setActiveStudentId(data.threads[0].student_id);
      }
    } catch {
      // ignore transient thread load failures
    } finally {
      setLoading(false);
    }
  }, [isPrivileged, initialStudentId]);

  const loadMessages = useCallback(
    async (studentId: number) => {
      try {
        const data = await apiFetch<{ messages: TeacherMessage[] }>(`/api/messages/${studentId}`);
        setError(null);
        setMessages(data.messages);
        await onRefreshNotifications();
      } catch (err) {
        setError(formatFriendlyMessagingError(err, 'Unable to load conversation.'));
      }
    },
    [onRefreshNotifications]
  );

  useEffect(() => {
    void loadThreads();
  }, [loadThreads]);

  useEffect(() => {
    if (isPrivileged && initialStudentId) {
      setActiveStudentId(initialStudentId);
      setMobileShowChat(true);
      onClearInitialStudentId?.();
    }
  }, [isPrivileged, initialStudentId, onClearInitialStudentId]);

  useEffect(() => {
    if (activeStudentId !== null) {
      void loadMessages(activeStudentId);
    }
  }, [activeStudentId, loadMessages]);

  // Realtime Firestore onSnapshot sync so teacher/student messages appear live even in cloud/static mode
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = subscribeCloudTeacherMessages(isPrivileged ? 'teacher' : 'student', () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void loadThreads();
        const targetId = activeStudentIdRef.current;
        if (targetId !== null) {
          void loadMessages(targetId);
        }
      }, 120);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsub();
    };
  }, [isPrivileged, loadThreads, loadMessages]);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  useEffect(() => {
    if (!liveEvent) return;
    if (liveEvent.type === 'community:presence' && liveEvent.payload) {
      const p = liveEvent.payload as {
        userId?: number;
        online?: boolean;
        lastActiveAt?: string;
      };
      if (typeof p.userId !== 'number') return;
      setThreads((prev) =>
        prev.map((th) =>
          th.student_id === p.userId
            ? {
                ...th,
                student_online: Boolean(p.online),
                student_last_active_at: p.lastActiveAt || th.student_last_active_at,
              }
            : th
        )
      );
      return;
    }

    if (liveEvent.type === 'teacher:message' && liveEvent.payload) {
      const p = liveEvent.payload as {
        studentId?: number;
        message?: TeacherMessage;
      };
      void loadThreads();
      if (
        typeof p.studentId === 'number' &&
        activeStudentIdRef.current === p.studentId &&
        p.message
      ) {
        const incoming = p.message;
        setMessages((prev) =>
          prev.some((m) => m.id === incoming.id) ? prev : [...prev, incoming]
        );
      }
      return;
    }

    if (liveEvent.type === 'teacher:message_deleted' && liveEvent.payload) {
      const p = liveEvent.payload as { id?: number; studentId?: number };
      if (typeof p.id === 'number') {
        setMessages((prev) => prev.filter((m) => m.id !== p.id));
      }
      void loadThreads();
    }
  }, [liveEvent, loadThreads]);

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeStudentId) return;
    if (!messageText.trim() && !attachment) return;

    setSending(true);
    setError(null);
    try {
      const formData = new FormData();
      formData.append('messageText', messageText);
      if (isPrivileged) {
        formData.append('studentId', String(activeStudentId));
      }
      if (attachment) {
        formData.append('attachment', attachment);
      }
      const res = await apiFetch<{ message?: TeacherMessage }>('/api/messages', {
        method: 'POST',
        body: formData,
      });
      if (res?.message) {
        const createdMsg = res.message;
        setMessages((prev) =>
          prev.some((m) => m.id === createdMsg.id) ? prev : [...prev, createdMsg]
        );
      }
      setMessageText('');
      setAttachment(null);
      await loadMessages(activeStudentId);
      await loadThreads();
    } catch (err) {
      setError(formatFriendlyMessagingError(err, 'Failed to send message.'));
    } finally {
      setSending(false);
    }
  };

  const handleDeleteMessage = async (msgId: number) => {
    try {
      await apiFetch(`/api/messages/${msgId}`, { method: 'DELETE' });
      setMessages((prev) => prev.filter((m) => m.id !== msgId));
      if (activeStudentId !== null) {
        await loadMessages(activeStudentId);
        await loadThreads();
      }
    } catch (err) {
      setError(formatFriendlyMessagingError(err, 'Failed to delete message.'));
    }
  };

  const activeThread = threads.find((th) => th.student_id === activeStudentId);

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-2xl sm:text-3xl font-bold text-[#1C1917]">{t.askTeacher.title}</h2>
        <p className="text-sm text-[#57534E] mt-1">
          {isPrivileged ? t.askTeacher.teacherSub : t.askTeacher.studentSub}
        </p>
      </div>

      {error && (
        <div className="rounded-xl border border-[#DC2626]/30 bg-[#FEF2F2] px-4 py-3 text-sm text-[#991B1B]">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
        {/* Teacher Student Inbox Sidebar */}
        {isPrivileged && (
          <div
            className={`lg:col-span-4 rounded-2xl bg-white border border-[#E6DFD5] overflow-hidden flex-col ${
              mobileShowChat ? 'hidden lg:flex' : 'flex'
            }`}
          >
            <div className="px-5 py-4 border-b border-[#E6DFD5] bg-[#FAF8F5]">
              <h3 className="text-sm font-bold text-[#1C1917]">
                {t.askTeacher.studentConversations} ({threads.length})
              </h3>
            </div>
            <div className="divide-y divide-[#E6DFD5] max-h-[540px] overflow-y-auto">
              {loading ? (
                <p className="p-5 text-sm text-[#57534E]">{t.askTeacher.loadingThreads}</p>
              ) : threads.length === 0 ? (
                <p className="p-6 text-sm text-[#57534E]">{t.askTeacher.noMessagesTeacher}</p>
              ) : (
                threads.map((th) => {
                  const selected = th.student_id === activeStudentId;
                  return (
                    <button
                      key={th.student_id}
                      type="button"
                      onClick={() => {
                        setActiveStudentId(th.student_id);
                        setMobileShowChat(true);
                      }}
                      className={`w-full text-start px-5 py-4 transition-colors cursor-pointer flex items-start gap-3 ${
                        selected ? 'bg-[#F9EFF0]' : 'hover:bg-[#FAF8F5]'
                      }`}
                    >
                      <div className="relative shrink-0 mt-0.5">
                        <UserAvatar
                          name={th.student_name}
                          avatarUrl={th.student_avatar_url}
                          sizeClass="w-9 h-9"
                          textClass="text-xs"
                          fallbackClass="bg-[#6B1118]/10 text-[#6B1118]"
                        />
                        <span
                          title={th.student_online ? t.askTeacher.onlineLabel : t.askTeacher.offlineLabel}
                          aria-label={th.student_online ? t.askTeacher.onlineLabel : t.askTeacher.offlineLabel}
                          className={`absolute bottom-0 end-0 w-2.5 h-2.5 rounded-full ring-2 ring-white dark:ring-[#1E1A1A] ${
                            th.student_online ? 'bg-[#059669]' : 'bg-[#A8A29E]'
                          }`}
                        />
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="font-semibold text-sm text-[#1C1917] truncate">
                              {th.student_name}
                            </span>
                            {th.student_online && (
                              <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-[#ECFDF5] text-[#065F46] shrink-0">
                                {t.askTeacher.onlineLabel}
                              </span>
                            )}
                          </div>
                          {th.unread_count > 0 && (
                            <span className="text-xs font-bold text-[#6B1118] tabular-nums shrink-0">
                              {th.unread_count} {t.askTeacher.newBadge}
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-[#57534E] truncate mt-0.5">
                          {th.student_email}
                        </p>
                        {(th.last_message_text || th.last_attachment_name) && (
                          <p className="text-xs text-[#57534E] truncate mt-1.5">
                            {th.last_message_text || th.last_attachment_name}
                          </p>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* Active Conversation Panel */}
        <div
          className={`${
            isPrivileged
              ? `lg:col-span-8 ${mobileShowChat ? 'flex' : 'hidden lg:flex'}`
              : 'lg:col-span-12 flex'
          } rounded-2xl bg-white border border-[#E6DFD5] flex-col min-h-[500px] max-h-[700px] overflow-hidden`}
        >
          {/* Conversation Header */}
          <div className="px-4 sm:px-6 py-4 border-b border-[#E6DFD5] bg-[#FAF8F5] flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              {isPrivileged && (
                <button
                  type="button"
                  onClick={() => setMobileShowChat(false)}
                  className="lg:hidden inline-flex items-center gap-1 rounded-lg border border-[#E6DFD5] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#1C1917] cursor-pointer shrink-0 min-h-[36px]"
                >
                  <BackIcon className="w-3.5 h-3.5" />
                  <span>{t.askTeacher.backToStudents}</span>
                </button>
              )}
              {isPrivileged && activeThread ? (
                <div className="relative shrink-0">
                  <UserAvatar
                    name={activeThread.student_name}
                    avatarUrl={activeThread.student_avatar_url}
                    sizeClass="w-10 h-10"
                    textClass="text-sm"
                  />
                  <span
                    title={
                      activeThread.student_online
                        ? t.askTeacher.onlineLabel
                        : t.askTeacher.offlineLabel
                    }
                    className={`absolute bottom-0 end-0 w-3 h-3 rounded-full ring-2 ring-[#FAF8F5] dark:ring-[#1E1A1A] ${
                      activeThread.student_online ? 'bg-[#059669]' : 'bg-[#A8A29E]'
                    }`}
                  />
                </div>
              ) : (
                <div className="w-10 h-10 rounded-full bg-[#6B1118] text-white flex items-center justify-center shrink-0 overflow-hidden">
                  <UserIcon className="w-5 h-5 text-[#E5B742]" />
                </div>
              )}
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-sm font-bold text-[#1C1917] truncate">
                    {isPrivileged
                      ? activeThread
                        ? activeThread.student_name
                        : t.askTeacher.selectStudent
                      : t.about.name}
                  </h3>
                  {isPrivileged && activeThread && (
                    <span
                      className={`text-[11px] font-semibold px-2 py-0.5 rounded ${
                        activeThread.student_online
                          ? 'bg-[#ECFDF5] text-[#065F46]'
                          : 'bg-white border border-[#E6DFD5] text-[#57534E]'
                      }`}
                    >
                      {activeThread.student_online
                        ? t.askTeacher.onlineLabel
                        : t.askTeacher.offlineLabel}
                    </span>
                  )}
                </div>
                <p className="text-xs text-[#57534E] truncate">
                  {isPrivileged
                    ? activeThread
                      ? activeThread.student_email
                      : t.askTeacher.chooseLeft
                    : t.askTeacher.teacherRoleSub}
                </p>
              </div>
            </div>
          </div>

          {/* Messages Scroll Area */}
          <div className="flex-1 overflow-y-auto p-5 space-y-4 bg-[#FAF8F5]/60">
            {isPrivileged && !activeStudentId ? (
              <div className="h-full flex flex-col items-center justify-center text-center py-12 text-sm text-[#57534E]">
                <MessageSquare className="w-9 h-9 text-[#D9A62E] mb-2" />
                <p>{t.askTeacher.selectPrompt}</p>
              </div>
            ) : messages.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center py-12 text-sm text-[#57534E]">
                <MessageSquare className="w-9 h-9 text-[#D9A62E] mb-2" />
                <p>{t.askTeacher.noMessagesChat}</p>
              </div>
            ) : (
              messages.map((msg) => {
                const isOwn = msg.sender_id === user.id;
                const isImage = msg.attachment_mime?.startsWith('image/');
                return (
                  <div
                    key={msg.id}
                    className={`flex flex-col ${isOwn ? 'items-end' : 'items-start'}`}
                  >
                    <div className="flex items-center gap-2 mb-1 px-1">
                      {msg.sender_avatar_url && (
                        <UserAvatar
                          name={msg.sender_name}
                          avatarUrl={msg.sender_avatar_url}
                          sizeClass="w-5 h-5"
                          textClass="text-[9px]"
                        />
                      )}
                      <span className="text-[11px] text-[#57534E]">
                        {msg.sender_name} ·{' '}
                        {formatUtcDateTime(msg.created_at, undefined, {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                      {isPrivileged && (
                        <button
                          type="button"
                          onClick={() => handleDeleteMessage(msg.id)}
                          aria-label="Delete message"
                          className="text-[#57534E] hover:text-[#DC2626] cursor-pointer p-0.5"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                    <div
                      className={`max-w-[85%] sm:max-w-[72%] rounded-2xl px-4 py-3 text-sm space-y-2.5 ${
                        isOwn
                          ? 'bg-[#6B1118] text-white'
                          : 'bg-white border border-[#E6DFD5] text-[#1C1917]'
                      }`}
                    >
                      {msg.message_text && (
                        <p className="whitespace-pre-wrap leading-relaxed" dir="auto">
                          {msg.message_text}
                        </p>
                      )}

                      {msg.attachment_url && msg.attachment_name && (
                        <div className="pt-1">
                          {isImage ? (
                            <div className="space-y-2">
                              <button
                                type="button"
                                onClick={() =>
                                  setPreviewImage({
                                    url: msg.attachment_url!,
                                    name: msg.attachment_name!,
                                  })
                                }
                                className="block rounded-xl overflow-hidden border border-white/20 cursor-pointer"
                              >
                                <img
                                  src={msg.attachment_url}
                                  alt={msg.attachment_name}
                                  referrerPolicy="no-referrer"
                                  className="max-h-56 object-contain bg-black/5"
                                />
                              </button>
                              <a
                                href={getAttachmentDownloadHref(
                                  msg.attachment_url,
                                  msg.attachment_name
                                )}
                                className={`inline-flex items-center gap-1.5 text-xs font-semibold hover:underline ${
                                  isOwn ? 'text-[#E5B742]' : 'text-[#6B1118]'
                                }`}
                              >
                                <Download className="w-3.5 h-3.5" />
                                <span>
                                  {t.askTeacher.download} {msg.attachment_name}
                                </span>
                              </a>
                            </div>
                          ) : (
                            <a
                              href={getAttachmentDownloadHref(
                                msg.attachment_url,
                                msg.attachment_name
                              )}
                              className={`inline-flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-xs font-semibold border ${
                                isOwn
                                  ? 'border-white/25 bg-white/10 text-white hover:bg-white/20'
                                  : 'border-[#E6DFD5] bg-[#FAF8F5] text-[#6B1118] hover:border-[#6B1118]'
                              }`}
                            >
                              <FileText className="w-4 h-4 shrink-0" />
                              <span className="truncate max-w-[200px]">{msg.attachment_name}</span>
                              <Download className="w-3.5 h-3.5 shrink-0" />
                            </a>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
            <div ref={threadEndRef} />
          </div>

          {/* Composer */}
          {(!isPrivileged || activeStudentId !== null) && (
            <form onSubmit={handleSend} className="p-4 border-t border-[#E6DFD5] bg-white space-y-3">
              {attachment && (
                <div className="flex items-center justify-between gap-3 rounded-lg bg-[#FAF8F5] border border-[#E6DFD5] px-3 py-2 text-xs">
                  <div className="flex items-center gap-2 truncate text-[#1C1917]">
                    {attachment.type.startsWith('image/') ? (
                      <ImageIcon className="w-4 h-4 text-[#6B1118] shrink-0" />
                    ) : (
                      <FileText className="w-4 h-4 text-[#6B1118] shrink-0" />
                    )}
                    <span className="truncate font-medium">{attachment.name}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setAttachment(null)}
                    className="p-1 text-[#57534E] hover:text-[#DC2626] cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              )}

              <div className="flex items-end gap-2.5">
                <label
                  title="Attach image or document"
                  className="p-3 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] text-[#6B1118] hover:border-[#6B1118] cursor-pointer shrink-0 min-h-[44px] min-w-[44px] flex items-center justify-center"
                >
                  <Paperclip className="w-5 h-5" />
                  <input
                    type="file"
                    accept="image/*,.pdf,.doc,.docx,.ppt,.pptx,.txt,.zip"
                    className="hidden"
                    onChange={(e) => setAttachment(e.target.files?.[0] || null)}
                  />
                </label>

                <textarea
                  rows={1}
                  dir="auto"
                  value={messageText}
                  onChange={(e) => setMessageText(e.target.value)}
                  placeholder={
                    isPrivileged ? t.askTeacher.replyPlaceholder : t.askTeacher.askPlaceholder
                  }
                  className="flex-1 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-4 py-2.5 text-sm text-[#1C1917] focus:outline-none focus:border-[#6B1118] resize-none min-h-[44px]"
                />

                <button
                  type="submit"
                  disabled={sending || (!messageText.trim() && !attachment)}
                  className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#6B1118] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] disabled:opacity-50 cursor-pointer shrink-0 min-h-[44px]"
                >
                  <Send className="w-4 h-4 text-[#E5B742]" />
                  <span className="hidden sm:inline">
                    {sending ? t.askTeacher.sending : t.askTeacher.send}
                  </span>
                </button>
              </div>
            </form>
          )}
        </div>
      </div>

      {/* Image Lightbox */}
      {previewImage && (
        <PreviewPortal>
          <div
            dir={dir}
            onClick={() => setPreviewImage(null)}
            role="dialog"
            aria-modal="true"
            aria-label={previewImage.name}
            className="fixed inset-0 z-[9999] h-dvh max-h-dvh w-full max-w-full overflow-hidden flex flex-col bg-[#1C1917]/95 backdrop-blur-sm overscroll-contain"
          >
            <header
              onClick={(e) => e.stopPropagation()}
              className="sticky top-0 z-20 flex items-center justify-between gap-2 border-b border-white/15 bg-[#1C1917] px-3 py-2 sm:px-5 text-white shrink-0"
            >
              <div className="flex items-center gap-2.5 min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => setPreviewImage(null)}
                  aria-label={t.chapterSectionQa.closeZoomBtn}
                  title={t.chapterSectionQa.closeZoomBtn}
                  className="inline-flex items-center justify-center rounded-lg border border-white/25 bg-white/10 p-2 text-white hover:bg-white/20 active:bg-white/25 transition-colors cursor-pointer min-h-[44px] min-w-[44px] shrink-0"
                >
                  <X className="w-5 h-5" />
                </button>
                <p className="text-sm sm:text-base font-bold text-white truncate">
                  {previewImage.name}
                </p>
              </div>
              <a
                href={getAttachmentDownloadHref(previewImage.url, previewImage.name)}
                download={previewImage.name}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#6B1118] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#82161E] min-h-[40px] shrink-0"
              >
                <Download className="w-3.5 h-3.5 text-[#E5B742]" />
                <span>{t.chapterSectionQa.downloadFileBtn}</span>
              </a>
            </header>
            <div className="flex-1 min-h-0 flex overflow-auto overscroll-contain p-4 bg-[#24201E]">
              <img
                onClick={(e) => e.stopPropagation()}
                src={previewImage.url}
                alt={previewImage.name}
                referrerPolicy="no-referrer"
                className="m-auto max-h-full max-w-full object-contain rounded-xl bg-white shadow-2xl"
              />
            </div>
          </div>
        </PreviewPortal>
      )}
    </div>
  );
};
