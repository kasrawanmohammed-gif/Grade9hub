import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  CheckCircle2,
  ExternalLink,
  Film,
  Loader2,
  Play,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useLanguage } from '../contexts/LanguageContext';
import { formatMsg } from '../i18n/translations';
import { detectTextDirection } from '../lib/aiLanguage';
import { YOUTUBE_CHANNEL_URL } from '../lib/externalLinks';
import { useModalScrollLock } from '../lib/modalScrollLock';
import {
  applyVideoCuration,
  buildDeleteVideoCuration,
  buildMoveVideoUpCuration,
  buildRestoreDeletedVideosCuration,
  ensureGlobalVideoCurationSync,
  fetchEffectiveVideoCuration,
  hydrateVideoCurationFromIndexedDb,
  loadBaseVideoCatalog,
  pickNewerVideoCuration,
  readCachedVideoCuration,
  sanitizeVideoCuration,
  saveGlobalVideoCuration,
  subscribeLocalVideoCuration,
  writeCachedVideoCuration,
  type YoutubeVideosCatalog,
} from '../lib/videoCatalog';
import { User, VideoCurationState, YoutubeVideoItem } from '../types';
import type { LiveCommunityEvent } from './CommunityView';
import { PreviewPortal } from './PreviewModalShell';

export type { YoutubeVideoItem };

interface VideosViewProps {
  user?: User | null;
  liveEvent?: LiveCommunityEvent | null;
}

function isReducedMotionPreferred(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  try {
    return (
      document.documentElement.classList.contains('reduce-motion') ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  } catch {
    return false;
  }
}

export const VideosView: React.FC<VideosViewProps> = ({ user, liveEvent }) => {
  const { t, dir } = useLanguage();
  const [catalog, setCatalog] = useState<YoutubeVideosCatalog | null>(null);
  const [curation, setCuration] = useState<VideoCurationState>(() => readCachedVideoCuration());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeVideo, setActiveVideo] = useState<YoutubeVideoItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<YoutubeVideoItem | null>(null);
  const [savingActionId, setSavingActionId] = useState<string | null>(null);
  const [adminStatusMsg, setAdminStatusMsg] = useState<string | null>(null);
  const [adminErrorMsg, setAdminErrorMsg] = useState<string | null>(null);
  const [failedThumbIds, setFailedThumbIds] = useState<Record<string, boolean>>({});
  const [reducedMotion, setReducedMotion] = useState<boolean>(isReducedMotionPreferred);

  const revealedIdsRef = useRef<Set<string>>(new Set());
  const cardElementsRef = useRef<Map<string, HTMLElement>>(new Map());
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const canManageVideos = Boolean(user && (user.isAdmin || user.role === 'teacher'));

  useModalScrollLock(Boolean(activeVideo || deleteTarget));

  const showTempAdminMessage = useCallback((msg: string) => {
    if (statusTimerRef.current) {
      clearTimeout(statusTimerRef.current);
    }
    setAdminErrorMsg(null);
    setAdminStatusMsg(msg);
    statusTimerRef.current = setTimeout(() => {
      statusTimerRef.current = null;
      setAdminStatusMsg(null);
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (statusTimerRef.current) {
        clearTimeout(statusTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const syncPreference = () => setReducedMotion(isReducedMotionPreferred());
    syncPreference();
    mq.addEventListener?.('change', syncPreference);
    return () => mq.removeEventListener?.('change', syncPreference);
  }, []);

  useEffect(() => {
    if (!activeVideo && !deleteTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (deleteTarget && !savingActionId) {
          setDeleteTarget(null);
        } else if (activeVideo) {
          setActiveVideo(null);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeVideo, deleteTarget, savingActionId]);

  const loadCatalogAndCuration = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setLoadError(null);
      try {
        const idbCuration = await hydrateVideoCurationFromIndexedDb().catch(() =>
          readCachedVideoCuration()
        );
        setCuration((prev) => pickNewerVideoCuration(prev, idbCuration));
        const [loadedCatalog, remoteCuration] = await Promise.all([
          loadBaseVideoCatalog(signal),
          fetchEffectiveVideoCuration({ allowAdminReconcile: canManageVideos }).catch(() =>
            readCachedVideoCuration()
          ),
        ]);
        setCatalog(loadedCatalog);
        setCuration((prev) => pickNewerVideoCuration(prev, remoteCuration));
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setLoadError(t.videos.loadError);
      } finally {
        setLoading(false);
      }
    },
    [canManageVideos, t.videos.loadError]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadCatalogAndCuration(controller.signal);
    return () => controller.abort();
  }, [loadCatalogAndCuration]);

  // Unified real-time cloud (singleton) & cross-tab sync so deletions and reorders propagate to all users
  useEffect(() => {
    const unsubGlobal = ensureGlobalVideoCurationSync({ allowAdminReconcile: canManageVideos });
    const unsubLocal = subscribeLocalVideoCuration((localCuration) => {
      setCuration((prev) => pickNewerVideoCuration(prev, localCuration));
    });
    return () => {
      unsubGlobal();
      unsubLocal();
    };
  }, [canManageVideos]);

  // WebSocket broadcast listener from Express server
  useEffect(() => {
    if (!liveEvent || liveEvent.type !== 'videos:curation' || !liveEvent.payload) return;
    const incoming = sanitizeVideoCuration(liveEvent.payload);
    setCuration((prev) => {
      const best = pickNewerVideoCuration(prev, incoming);
      writeCachedVideoCuration(best);
      return best;
    });
  }, [liveEvent]);

  const baseVideos = useMemo(() => catalog?.videos ?? [], [catalog]);

  const curatedVideos = useMemo(
    () => applyVideoCuration(baseVideos, curation),
    [baseVideos, curation]
  );

  const deletedCount = useMemo(() => {
    if (baseVideos.length === 0) return curation.deletedIds.length;
    const deletedSet = new Set(curation.deletedIds);
    return baseVideos.filter((v) => deletedSet.has(v.videoId) || deletedSet.has(v.id)).length;
  }, [baseVideos, curation.deletedIds]);

  const filteredVideos = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return curatedVideos;
    return curatedVideos.filter((video) => video.title.toLowerCase().includes(q));
  }, [curatedVideos, searchQuery]);

  // Close active modal automatically if the playing video was deleted globally
  useEffect(() => {
    if (!activeVideo) return;
    const deletedSet = new Set(curation.deletedIds);
    if (deletedSet.has(activeVideo.videoId) || deletedSet.has(activeVideo.id)) {
      setActiveVideo(null);
    }
  }, [activeVideo, curation.deletedIds]);

  const registerCardRef = useCallback(
    (videoId: string, index: number, el: HTMLElement | null) => {
      if (!el) {
        cardElementsRef.current.delete(videoId);
        return;
      }
      cardElementsRef.current.set(videoId, el);
      if (reducedMotion || index < 3 || revealedIdsRef.current.has(videoId)) {
        el.dataset.revealed = 'true';
        el.style.transitionDelay = '';
        revealedIdsRef.current.add(videoId);
      } else if (el.dataset.revealed !== 'true') {
        el.dataset.revealed = 'false';
      }
    },
    [reducedMotion]
  );

  useEffect(() => {
    const cards = Array.from(cardElementsRef.current.values());
    if (cards.length === 0) return;

    if (reducedMotion || typeof IntersectionObserver === 'undefined') {
      for (const el of cards) {
        el.dataset.revealed = 'true';
        el.style.transitionDelay = '';
        if (el.dataset.videoId) {
          revealedIdsRef.current.add(el.dataset.videoId);
        }
      }
      return;
    }

    const observer = new IntersectionObserver(
      (entries, obs) => {
        let batchIndex = 0;
        for (const entry of entries) {
          const el = entry.target as HTMLElement;
          if (!entry.isIntersecting && entry.boundingClientRect.top >= window.innerHeight) {
            continue;
          }
          if (entry.isIntersecting) {
            const delayMs = Math.min(batchIndex * 40, 120);
            batchIndex += 1;
            if (delayMs > 0) {
              el.style.transitionDelay = `${delayMs}ms`;
            }
          } else {
            el.style.transitionDelay = '';
          }
          el.dataset.revealed = 'true';
          if (el.dataset.videoId) {
            revealedIdsRef.current.add(el.dataset.videoId);
          }
          obs.unobserve(el);
        }
      },
      {
        root: null,
        rootMargin: '0px 0px 48px 0px',
        threshold: 0.04,
      }
    );

    for (const el of cards) {
      if (el.dataset.revealed !== 'true') {
        observer.observe(el);
      }
    }

    return () => observer.disconnect();
  }, [filteredVideos, reducedMotion]);

  const persistCurationUpdate = useCallback(
    async (nextCuration: VideoCurationState, actionKey: string): Promise<boolean> => {
      const previous = curation;
      setSavingActionId(actionKey);
      setAdminErrorMsg(null);
      setCuration(nextCuration);

      const res = await saveGlobalVideoCuration(nextCuration);
      setSavingActionId(null);

      if (res.ok) {
        setCuration(res.curation);
        showTempAdminMessage(t.videos.savedGlobalMsg);
        return true;
      }

      setCuration(previous);
      setAdminErrorMsg(res.error || t.videos.saveErrorMsg);
      return false;
    },
    [curation, showTempAdminMessage, t.videos.saveErrorMsg, t.videos.savedGlobalMsg]
  );

  const handleMoveUp = useCallback(
    async (video: YoutubeVideoItem) => {
      if (!canManageVideos || savingActionId || searchQuery.trim()) return;
      const targetKey = video.videoId || video.id;
      const next = buildMoveVideoUpCuration(baseVideos, curation, targetKey);
      if (!next) return;
      revealedIdsRef.current.add(video.id);
      await persistCurationUpdate(next, `move:${targetKey}`);
    },
    [baseVideos, canManageVideos, curation, persistCurationUpdate, savingActionId, searchQuery]
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!canManageVideos || !deleteTarget || savingActionId) return;
    const targetKey = deleteTarget.videoId || deleteTarget.id;
    const next = buildDeleteVideoCuration(baseVideos, curation, targetKey);
    const ok = await persistCurationUpdate(next, `delete:${targetKey}`);
    if (ok) {
      if (activeVideo && (activeVideo.videoId === targetKey || activeVideo.id === deleteTarget.id)) {
        setActiveVideo(null);
      }
      setDeleteTarget(null);
    }
  }, [activeVideo, baseVideos, canManageVideos, curation, deleteTarget, persistCurationUpdate, savingActionId]);

  const handleRestoreAll = useCallback(async () => {
    if (!canManageVideos || savingActionId || deletedCount === 0) return;
    const next = buildRestoreDeletedVideosCuration(baseVideos, curation);
    await persistCurationUpdate(next, 'restore-all');
  }, [baseVideos, canManageVideos, curation, deletedCount, persistCurationUpdate, savingActionId]);

  const channelName = catalog?.channel?.name || 'Curiosity زانخوازی';
  const channelHandle = catalog?.channel?.handle || '@curiosity1179';
  const channelUrl = catalog?.channel?.url || YOUTUBE_CHANNEL_URL;
  const hasSearchFilter = Boolean(searchQuery.trim());

  return (
    <div className="space-y-5">
      {/* Compact Localized Heading, All Videos Filter & Search Bar */}
      <section className="rounded-2xl bg-white border border-[#E6DFD5] p-4 sm:p-5 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
            <h2 className="text-lg sm:text-xl font-bold text-[#1C1917] tracking-tight">
              {t.videos.title}
            </h2>
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-semibold bg-[#6B1118] text-white cursor-pointer min-h-[40px] whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5 text-[#E5B742] fill-current" />
              <span>{t.videos.allFilter}</span>
              {curatedVideos.length > 0 && (
                <span className="tabular-nums text-[#E5B742]">({filteredVideos.length})</span>
              )}
            </button>
          </div>

          <div className="relative w-full sm:w-72 shrink-0">
            <Search className="w-4 h-4 text-[#57534E] absolute top-1/2 -translate-y-1/2 start-3 pointer-events-none" />
            <input
              type="search"
              dir="auto"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t.videos.searchPlaceholder}
              aria-label={t.videos.searchPlaceholder}
              className="w-full rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] ps-9 pe-8 py-2 text-sm text-[#1C1917] placeholder:text-[#57534E]/75 focus:outline-none focus:border-[#6B1118] min-h-[44px]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label={t.videos.clearSearch}
                className="p-1 rounded-md text-[#57534E] hover:text-[#1C1917] absolute top-1/2 -translate-y-1/2 end-2 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>

        {/* Admin Global Curation Feedback & Restore Bar */}
        {canManageVideos && (savingActionId || adminStatusMsg || adminErrorMsg || deletedCount > 0) && (
          <div className="pt-2 border-t border-[#E6DFD5] flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              {savingActionId ? (
                <span className="inline-flex items-center gap-1.5 text-[#6B1118] font-semibold">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>{t.videos.savingOrderMsg}</span>
                </span>
              ) : adminErrorMsg ? (
                <span className="inline-flex items-center gap-1.5 text-[#DC2626] font-semibold">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>{adminErrorMsg}</span>
                </span>
              ) : adminStatusMsg ? (
                <span className="inline-flex items-center gap-1.5 text-[#059669] font-semibold">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>{adminStatusMsg}</span>
                </span>
              ) : (
                <span className="text-[#57534E] font-medium">
                  {formatMsg(t.videos.deletedCountLabel, { count: deletedCount })}
                </span>
              )}
            </div>

            {deletedCount > 0 && (
              <button
                type="button"
                disabled={Boolean(savingActionId)}
                onClick={() => void handleRestoreAll()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#E6DFD5] bg-[#FAF8F5] px-3 py-1.5 font-semibold text-[#6B1118] hover:border-[#6B1118] disabled:opacity-50 cursor-pointer min-h-[36px]"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>{t.videos.restoreBtn}</span>
              </button>
            )}
          </div>
        )}
      </section>

      {/* Videos Grid */}
      {loading && !catalog ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-5">
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <div
              key={n}
              className="rounded-2xl bg-white border border-[#E6DFD5] overflow-hidden animate-pulse"
            >
              <div className="aspect-video bg-[#EFE9DF]" />
              <div className="p-4 space-y-2.5">
                <div className="h-3 w-1/3 rounded-full bg-[#EFE9DF]" />
                <div className="h-4 w-5/6 rounded-full bg-[#EFE9DF]" />
                <div className="h-4 w-2/3 rounded-full bg-[#EFE9DF]" />
              </div>
            </div>
          ))}
        </div>
      ) : loadError && curatedVideos.length === 0 ? (
        <div className="rounded-2xl bg-white border border-[#E6DFD5] p-8 sm:p-10 text-center space-y-3">
          <Film className="w-9 h-9 text-[#6B1118] mx-auto" />
          <p className="text-sm font-semibold text-[#1C1917]">{loadError}</p>
          <button
            type="button"
            onClick={() => void loadCatalogAndCuration()}
            className="inline-flex items-center gap-2 rounded-xl bg-[#6B1118] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#530D12] cursor-pointer min-h-[44px]"
          >
            <RotateCcw className="w-4 h-4 text-[#E5B742]" />
            <span>{t.videos.retryBtn}</span>
          </button>
        </div>
      ) : filteredVideos.length === 0 ? (
        <div className="rounded-2xl bg-white border border-[#E6DFD5] p-8 sm:p-10 text-center space-y-3">
          <Film className="w-9 h-9 text-[#D9A62E] mx-auto" />
          <p className="text-base font-bold text-[#1C1917]">{t.videos.noVideosTitle}</p>
          <p className="text-sm text-[#57534E]">{t.videos.noVideosDesc}</p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="inline-flex items-center gap-2 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-4 py-2 text-xs font-semibold text-[#6B1118] hover:border-[#6B1118] cursor-pointer min-h-[40px]"
              >
                <span>{t.videos.allFilter}</span>
              </button>
            )}
            {canManageVideos && deletedCount > 0 && !searchQuery && (
              <button
                type="button"
                disabled={Boolean(savingActionId)}
                onClick={() => void handleRestoreAll()}
                className="inline-flex items-center gap-2 rounded-xl bg-[#6B1118] px-4 py-2 text-xs font-semibold text-white hover:bg-[#530D12] disabled:opacity-50 cursor-pointer min-h-[40px]"
              >
                <RotateCcw className="w-3.5 h-3.5 text-[#E5B742]" />
                <span>{t.videos.restoreBtn}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-5">
          {filteredVideos.map((video, index) => {
            const thumbFailed = Boolean(failedThumbIds[video.videoId]);
            const thumbUrl = `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`;
            const titleDir = detectTextDirection(video.title, dir);
            const isFirst = index === 0;
            const moveUpDisabled = isFirst || hasSearchFilter || Boolean(savingActionId);
            const isBusyThis =
              savingActionId === `move:${video.videoId}` ||
              savingActionId === `delete:${video.videoId}`;

            return (
              <article
                key={video.id}
                ref={(el) => registerCardRef(video.id, index, el)}
                data-video-id={video.id}
                onTransitionEnd={(e) => {
                  if (e.propertyName === 'opacity' && e.currentTarget.style.transitionDelay) {
                    e.currentTarget.style.transitionDelay = '';
                  }
                }}
                className="g9-scroll-reveal rounded-2xl bg-white border border-[#E6DFD5] hover:border-[#6B1118]/60 overflow-hidden flex flex-col"
              >
                <button
                  type="button"
                  onClick={() => setActiveVideo(video)}
                  className="group text-start flex-1 flex flex-col cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#6B1118]"
                >
                  <div className="relative w-full aspect-video bg-gradient-to-br from-[#4E0B11] via-[#2C1014] to-[#1A1616] overflow-hidden shrink-0">
                    {!thumbFailed ? (
                      <img
                        src={thumbUrl}
                        alt={video.title}
                        loading="lazy"
                        referrerPolicy="no-referrer"
                        onError={() =>
                          setFailedThumbIds((prev) => ({ ...prev, [video.videoId]: true }))
                        }
                        className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-200"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center">
                        <Film className="w-9 h-9 text-[#E5B742]/75" />
                      </div>
                    )}
                    <div
                      aria-hidden="true"
                      className="absolute inset-0 bg-gradient-to-t from-black/55 via-black/10 to-transparent flex items-center justify-center"
                    >
                      <span className="w-12 h-12 rounded-full bg-[#1C1917]/80 group-hover:bg-[#6B1118] border border-white/30 flex items-center justify-center transition-colors shadow-lg">
                        <Play className="w-5 h-5 text-[#E5B742] fill-current ms-0.5" />
                      </span>
                    </div>
                    {video.isShort && (
                      <span className="absolute bottom-2 end-2 rounded-md bg-black/80 px-2 py-0.5 text-[11px] font-semibold text-[#E5B742] border border-white/15">
                        Shorts
                      </span>
                    )}
                  </div>

                  <div className="p-4 flex-1 w-full flex flex-col justify-between gap-3">
                    <div className="space-y-1.5">
                      <h3
                        dir={titleDir}
                        className="text-sm sm:text-base font-bold text-[#1C1917] leading-snug line-clamp-2"
                      >
                        {video.title}
                      </h3>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-[#57534E]">
                        <span className="font-medium">{channelName}</span>
                        {video.publishedAt && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span dir="ltr" className="tabular-nums">
                              {video.publishedAt}
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#6B1118]">
                      <Play className="w-3.5 h-3.5 fill-current" />
                      <span>{t.videos.watchInAppBtn}</span>
                    </span>
                  </div>
                </button>

                {/* Admin / Teacher Global Video Controls */}
                {canManageVideos && (
                  <div className="px-3.5 py-2.5 border-t border-[#E6DFD5] bg-[#FAF8F5] flex items-center justify-between gap-2">
                    <button
                      type="button"
                      disabled={moveUpDisabled}
                      title={hasSearchFilter ? t.videos.searchReorderHint : t.videos.moveUpBtn}
                      onClick={() => void handleMoveUp(video)}
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#E6DFD5] bg-white px-3 py-2 text-xs font-semibold text-[#1C1917] hover:border-[#6B1118] hover:text-[#6B1118] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer min-h-[40px] flex-1 transition-colors"
                    >
                      {isBusyThis && savingActionId?.startsWith('move:') ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <ArrowUp className="w-3.5 h-3.5" />
                      )}
                      <span>{t.videos.moveUpBtn}</span>
                    </button>

                    <button
                      type="button"
                      disabled={Boolean(savingActionId)}
                      onClick={() => setDeleteTarget(video)}
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#DC2626]/30 bg-[#FEF2F2] px-3 py-2 text-xs font-semibold text-[#B91C1C] hover:bg-[#FEE2E2] hover:border-[#DC2626]/60 disabled:opacity-50 cursor-pointer min-h-[40px] flex-1 transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{t.videos.deleteBtn}</span>
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {/* In-App Embedded Video Player Modal (youtube-nocookie.com) */}
      {activeVideo && (
        <PreviewPortal>
          <div
            dir={dir}
            className="fixed inset-0 z-50 h-dvh max-h-dvh w-full max-w-full overflow-hidden flex items-center justify-center bg-[#0D0809]/85 backdrop-blur-sm p-3 sm:p-5 pb-[max(0.75rem,env(safe-area-inset-bottom))] overscroll-contain g9-animate-fade-in"
            onClick={() => setActiveVideo(null)}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="video-player-modal-title"
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-4xl max-h-[92dvh] flex flex-col rounded-2xl bg-[#1A1616] border border-[#6B1118]/65 shadow-[0_24px_64px_rgba(0,0,0,0.72)] overflow-hidden text-[#F5F1EB] g9-animate-modal-pop"
            >
              {/* Sticky Dark Maroon Header with Prominent Close (×) Button */}
              <header className="sticky top-0 z-20 shrink-0 bg-gradient-to-r from-[#4E0B11] via-[#651018] to-[#3A070C] border-b border-white/15 px-4 py-3 sm:px-5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-9 h-9 rounded-xl bg-black/25 border border-[#E5B742]/35 flex items-center justify-center shrink-0">
                    <Play className="w-4 h-4 text-[#E5B742] fill-current" />
                  </div>
                  <div className="min-w-0">
                    <h3
                      id="video-player-modal-title"
                      dir={detectTextDirection(activeVideo.title, dir)}
                      className="text-sm sm:text-base font-bold text-white truncate"
                    >
                      {activeVideo.title}
                    </h3>
                    <p className="text-[11px] text-[#FCE1E4]/80 truncate">
                      {channelName} · <span dir="ltr">{channelHandle}</span>
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setActiveVideo(null)}
                  aria-label={t.videos.closePlayer}
                  title={t.videos.closePlayer}
                  className="inline-flex items-center justify-center w-11 h-11 min-w-[44px] min-h-[44px] rounded-full border border-white/25 bg-black/25 text-white hover:bg-white/15 hover:border-[#E5B742]/70 active:bg-white/25 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5B742]"
                >
                  <X className="w-5 h-5" />
                </button>
              </header>

              {/* Embedded 16:9 Player + Metadata Body */}
              <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-3.5 sm:p-5 space-y-4 bg-[#141212]">
                <div className="relative w-full aspect-video rounded-xl overflow-hidden bg-black border border-white/10">
                  <iframe
                    src={`https://www.youtube-nocookie.com/embed/${encodeURIComponent(
                      activeVideo.videoId
                    )}?rel=0&modestbranding=1`}
                    title={activeVideo.title}
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                    allowFullScreen
                    referrerPolicy="strict-origin-when-cross-origin"
                    className="absolute inset-0 w-full h-full border-0"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <div className="text-xs text-[#B8B0A6] flex flex-wrap items-center gap-2">
                    <a
                      href={channelUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-semibold text-[#F5F1EB] hover:text-[#E5B742] transition-colors"
                    >
                      {channelName}
                    </a>
                    <span aria-hidden="true">·</span>
                    <span dir="ltr">{channelHandle}</span>
                    {activeVideo.publishedAt && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span dir="ltr" className="tabular-nums">
                          {activeVideo.publishedAt}
                        </span>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <a
                      href={`https://www.youtube.com/watch?v=${encodeURIComponent(activeVideo.videoId)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-xl border border-white/15 bg-[#241F1E] px-3.5 py-2 text-xs font-semibold text-[#D6CFC7] hover:text-white hover:border-white/30 transition-colors min-h-[40px]"
                    >
                      <span>{t.videos.openOnYoutubeSecondary}</span>
                      <ExternalLink className="w-3.5 h-3.5 text-[#E5B742]" />
                    </a>
                    <button
                      type="button"
                      onClick={() => setActiveVideo(null)}
                      className="inline-flex items-center justify-center rounded-xl bg-[#6B1118] border border-[#E5B742]/35 px-4 py-2 text-xs font-semibold text-white hover:bg-[#82161E] transition-colors cursor-pointer min-h-[40px]"
                    >
                      {t.videos.closePlayer}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </PreviewPortal>
      )}

      {/* Admin Delete Confirmation Modal */}
      {deleteTarget && (
        <PreviewPortal>
          <div
            dir={dir}
            className="fixed inset-0 z-50 h-dvh max-h-dvh w-full max-w-full overflow-hidden flex items-center justify-center bg-[#0D0809]/85 backdrop-blur-sm p-4 overscroll-contain g9-animate-fade-in"
            onClick={() => {
              if (!savingActionId) setDeleteTarget(null);
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="delete-video-confirm-title"
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md rounded-2xl bg-[#1A1616] border border-[#6B1118]/70 shadow-[0_24px_64px_rgba(0,0,0,0.75)] overflow-hidden text-[#F5F1EB] g9-animate-modal-pop"
            >
              <header className="bg-gradient-to-r from-[#4E0B11] via-[#651018] to-[#3A070C] border-b border-white/15 px-5 py-3.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <AlertTriangle className="w-5 h-5 text-[#E5B742] shrink-0" />
                  <h3 id="delete-video-confirm-title" className="text-sm sm:text-base font-bold text-white truncate">
                    {t.videos.deleteConfirmTitle}
                  </h3>
                </div>
                <button
                  type="button"
                  disabled={Boolean(savingActionId)}
                  onClick={() => setDeleteTarget(null)}
                  aria-label={t.videos.cancelBtn}
                  className="inline-flex items-center justify-center w-10 h-10 rounded-full border border-white/20 bg-black/25 text-white hover:bg-white/15 disabled:opacity-50 cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </header>

              <div className="p-5 space-y-5 bg-[#141212]">
                <p dir="auto" className="text-sm text-[#E5DFD7] leading-relaxed">
                  {formatMsg(t.videos.deleteConfirmDesc, { title: deleteTarget.title })}
                </p>

                <div className="flex items-center justify-end gap-2.5">
                  <button
                    type="button"
                    disabled={Boolean(savingActionId)}
                    onClick={() => setDeleteTarget(null)}
                    className="inline-flex items-center justify-center rounded-xl border border-white/20 bg-[#241F1E] px-4 py-2.5 text-xs font-semibold text-[#E5DFD7] hover:bg-white/10 disabled:opacity-50 cursor-pointer min-h-[44px]"
                  >
                    {t.videos.cancelBtn}
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(savingActionId)}
                    onClick={() => void handleConfirmDelete()}
                    className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#B91C1C] border border-[#EF4444]/40 px-4 py-2.5 text-xs font-semibold text-white hover:bg-[#DC2626] disabled:opacity-50 cursor-pointer min-h-[44px]"
                  >
                    {savingActionId ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Trash2 className="w-4 h-4" />
                    )}
                    <span>{t.videos.confirmDeleteBtn}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </PreviewPortal>
      )}
    </div>
  );
};
