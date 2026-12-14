import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ExternalLink,
  Film,
  Play,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import { useLanguage } from '../contexts/LanguageContext';
import { detectTextDirection } from '../lib/aiLanguage';
import { YOUTUBE_CHANNEL_URL } from '../lib/externalLinks';
import { useModalScrollLock } from '../lib/modalScrollLock';
import { PreviewPortal } from './PreviewModalShell';

export interface YoutubeVideoItem {
  id: string;
  videoId: string;
  title: string;
  duration?: string;
  isShort?: boolean;
  publishedAt?: string;
}

interface YoutubeVideosCatalog {
  channel?: {
    name?: string;
    handle?: string;
    url?: string;
  };
  videos: YoutubeVideoItem[];
}

const CACHE_KEY = 'grade9hub_youtube_videos_cache_v2';

function sanitizeCatalog(raw: unknown): YoutubeVideosCatalog | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawVideos = Array.isArray(obj.videos) ? obj.videos : [];
  const cleanVideos: YoutubeVideoItem[] = [];
  const seen = new Set<string>();

  for (const item of rawVideos) {
    if (!item || typeof item !== 'object') continue;
    const v = item as Record<string, unknown>;
    const videoId = String(v.videoId || '').trim();
    const title = String(v.title || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId) || !title || seen.has(videoId)) continue;
    seen.add(videoId);
    cleanVideos.push({
      id: String(v.id || videoId),
      videoId,
      title,
      duration: typeof v.duration === 'string' && v.duration.trim() ? v.duration.trim() : undefined,
      isShort: Boolean(v.isShort),
      publishedAt:
        typeof v.publishedAt === 'string' && v.publishedAt.trim()
          ? v.publishedAt.trim()
          : undefined,
    });
  }

  const rawChannel =
    obj.channel && typeof obj.channel === 'object'
      ? (obj.channel as Record<string, unknown>)
      : undefined;

  return {
    channel: rawChannel
      ? {
          name: typeof rawChannel.name === 'string' ? rawChannel.name : undefined,
          handle: typeof rawChannel.handle === 'string' ? rawChannel.handle : undefined,
          url: typeof rawChannel.url === 'string' ? rawChannel.url : undefined,
        }
      : undefined,
    videos: cleanVideos,
  };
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

export const VideosView: React.FC = () => {
  const { t, dir } = useLanguage();
  const [catalog, setCatalog] = useState<YoutubeVideosCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeVideo, setActiveVideo] = useState<YoutubeVideoItem | null>(null);
  const [failedThumbIds, setFailedThumbIds] = useState<Record<string, boolean>>({});
  const [reducedMotion, setReducedMotion] = useState<boolean>(isReducedMotionPreferred);

  const revealedIdsRef = useRef<Set<string>>(new Set());
  const cardElementsRef = useRef<Map<string, HTMLButtonElement>>(new Map());

  useModalScrollLock(Boolean(activeVideo));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const syncPreference = () => setReducedMotion(isReducedMotionPreferred());
    syncPreference();
    mq.addEventListener?.('change', syncPreference);
    return () => mq.removeEventListener?.('change', syncPreference);
  }, []);

  useEffect(() => {
    if (!activeVideo) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setActiveVideo(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeVideo]);

  const loadCatalog = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setLoadError(null);
      try {
        const response = await fetch('/youtube-videos.json', {
          cache: 'no-cache',
          signal,
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const parsed = sanitizeCatalog(await response.json());
        if (!parsed) {
          throw new Error('Invalid video catalog');
        }
        setCatalog(parsed);
        try {
          window.localStorage.setItem(CACHE_KEY, JSON.stringify(parsed));
        } catch {
          // ignore storage quota errors
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        try {
          const cachedRaw = window.localStorage.getItem(CACHE_KEY);
          if (cachedRaw) {
            const cached = sanitizeCatalog(JSON.parse(cachedRaw));
            if (cached) {
              setCatalog(cached);
              setLoading(false);
              return;
            }
          }
        } catch {
          // ignore cache parse errors
        }
        setLoadError(t.videos.loadError);
      } finally {
        setLoading(false);
      }
    },
    [t.videos.loadError]
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadCatalog(controller.signal);
    return () => controller.abort();
  }, [loadCatalog]);

  const videos = useMemo(() => catalog?.videos ?? [], [catalog]);

  const filteredVideos = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return videos;
    return videos.filter((video) => video.title.toLowerCase().includes(q));
  }, [searchQuery, videos]);

  const registerCardRef = useCallback(
    (videoId: string, index: number, el: HTMLButtonElement | null) => {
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

  const channelName = catalog?.channel?.name || 'Curiosity زانخوازی';
  const channelHandle = catalog?.channel?.handle || '@curiosity1179';
  const channelUrl = catalog?.channel?.url || YOUTUBE_CHANNEL_URL;

  return (
    <div className="space-y-5">
      {/* Compact Localized Heading, All Videos Filter & Search Bar */}
      <section className="rounded-2xl bg-white border border-[#E6DFD5] p-4 sm:p-5">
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
              {videos.length > 0 && (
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
      ) : loadError && videos.length === 0 ? (
        <div className="rounded-2xl bg-white border border-[#E6DFD5] p-8 sm:p-10 text-center space-y-3">
          <Film className="w-9 h-9 text-[#6B1118] mx-auto" />
          <p className="text-sm font-semibold text-[#1C1917]">{loadError}</p>
          <button
            type="button"
            onClick={() => void loadCatalog()}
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
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="inline-flex items-center gap-2 rounded-xl border border-[#E6DFD5] bg-[#FAF8F5] px-4 py-2 text-xs font-semibold text-[#6B1118] hover:border-[#6B1118] cursor-pointer min-h-[40px]"
            >
              <span>{t.videos.allFilter}</span>
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-5">
          {filteredVideos.map((video, index) => {
            const thumbFailed = Boolean(failedThumbIds[video.videoId]);
            const thumbUrl = `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`;
            const titleDir = detectTextDirection(video.title, dir);

            return (
              <button
                key={video.id}
                ref={(el) => registerCardRef(video.id, index, el)}
                data-video-id={video.id}
                type="button"
                onClick={() => setActiveVideo(video)}
                onTransitionEnd={(e) => {
                  if (e.propertyName === 'opacity' && e.currentTarget.style.transitionDelay) {
                    e.currentTarget.style.transitionDelay = '';
                  }
                }}
                className="g9-scroll-reveal group text-start rounded-2xl bg-white border border-[#E6DFD5] hover:border-[#6B1118]/60 overflow-hidden flex flex-col cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B1118]"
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

                <div className="p-4 flex-1 flex flex-col justify-between gap-3">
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
    </div>
  );
};
