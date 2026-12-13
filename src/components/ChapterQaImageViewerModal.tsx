import React, { useCallback, useEffect, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  ImageOff,
  Maximize2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useLanguage } from '../contexts/LanguageContext';
import { useModalScrollLock } from '../lib/modalScrollLock';
import { getAttachmentDownloadHref } from '../lib/textbookCatalog';
import { PreviewPortal } from './PreviewModalShell';

export interface ImageViewerItem {
  id: string;
  url: string;
  title: string;
  fileName: string;
  metaText?: string;
}

interface ChapterQaImageViewerModalProps {
  images: ImageViewerItem[];
  initialIndex?: number;
  onClose: () => void;
}

export const ChapterQaImageViewerModal: React.FC<ChapterQaImageViewerModalProps> = ({
  images,
  initialIndex = 0,
  onClose,
}) => {
  const { t, dir } = useLanguage();
  const safeImages = Array.isArray(images) ? images : [];
  const [currentIndex, setCurrentIndex] = useState<number>(
    Math.min(Math.max(0, initialIndex), Math.max(0, safeImages.length - 1))
  );
  const [zoom, setZoom] = useState<number>(1);
  const [imgLoading, setImgLoading] = useState<boolean>(true);
  const [imgError, setImgError] = useState<boolean>(false);

  const active = safeImages[currentIndex] || safeImages[0] || null;

  useEffect(() => {
    const clamped = Math.min(Math.max(0, initialIndex), Math.max(0, safeImages.length - 1));
    setCurrentIndex(clamped);
    setZoom(1);
    setImgError(false);
    setImgLoading(true);
  }, [initialIndex, safeImages.length]);

  useModalScrollLock(true);

  const goToIndex = useCallback(
    (nextIdx: number) => {
      if (safeImages.length <= 0) return;
      const clamped = (nextIdx + safeImages.length) % safeImages.length;
      setCurrentIndex(clamped);
      setZoom(1);
      setImgError(false);
      setImgLoading(true);
    },
    [safeImages.length]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (safeImages.length > 1) {
        if (e.key === 'ArrowRight') {
          goToIndex(dir === 'rtl' ? currentIndex - 1 : currentIndex + 1);
        } else if (e.key === 'ArrowLeft') {
          goToIndex(dir === 'rtl' ? currentIndex + 1 : currentIndex - 1);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentIndex, dir, goToIndex, onClose, safeImages.length]);

  if (!active) return null;

  const downloadHref = getAttachmentDownloadHref(active.url, active.fileName);

  return (
    <PreviewPortal>
      <div
        dir={dir}
        className="fixed inset-0 z-[9999] h-dvh max-h-dvh w-full max-w-full overflow-hidden flex flex-col bg-[#1C1917]/95 backdrop-blur-sm overscroll-contain"
        role="dialog"
        aria-modal="true"
        aria-label={active.title}
      >
        {/* Sticky Top Toolbar */}
        <header className="sticky top-0 z-20 w-full max-w-full flex items-center justify-between gap-2 border-b border-white/15 bg-[#1C1917] px-3 py-2 sm:px-5 text-white shrink-0 overflow-hidden">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <button
              type="button"
              onClick={onClose}
              aria-label={t.chapterSectionQa.closeZoomBtn}
              title={t.chapterSectionQa.closeZoomBtn}
              className="inline-flex items-center justify-center rounded-lg border border-white/25 bg-white/10 p-2 text-white hover:bg-white/20 active:bg-white/25 transition-colors cursor-pointer min-h-[44px] min-w-[44px] shrink-0"
            >
              <X className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              <h3 className="text-sm sm:text-base font-bold truncate text-white">{active.title}</h3>
              {(active.metaText || safeImages.length > 1) && (
                <p className="text-[11px] text-white/70 tabular-nums truncate">
                  {active.metaText}
                  {active.metaText && safeImages.length > 1 ? ' · ' : ''}
                  {safeImages.length > 1 ? `${currentIndex + 1} / ${safeImages.length}` : ''}
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <a
              href={active.url}
              target="_blank"
              rel="noreferrer"
              className="hidden sm:inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/15 transition-colors whitespace-nowrap min-h-[40px]"
            >
              <ExternalLink className="w-3.5 h-3.5 text-[#E5B742]" />
              <span>{t.chapterSectionQa.openFileBtn}</span>
            </a>
            <a
              href={downloadHref}
              download={active.fileName}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#6B1118] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#82161E] transition-colors whitespace-nowrap min-h-[40px]"
            >
              <Download className="w-3.5 h-3.5 text-[#E5B742]" />
              <span>{t.chapterSectionQa.downloadFileBtn}</span>
            </a>
          </div>
        </header>

        {/* Main Zoomable Image Canvas with Confined Scroll */}
        <div
          className={`flex-1 min-h-0 min-w-0 w-full max-w-full bg-[#24201E] overflow-auto overscroll-contain flex ${
            zoom > 1 ? 'p-4 sm:p-6' : 'p-3 sm:p-6'
          }`}
          onClick={(e) => {
            if (e.target === e.currentTarget && zoom === 1) {
              onClose();
            }
          }}
        >
          {imgError ? (
            <div className="m-auto max-w-md w-full rounded-2xl bg-[#FAF8F5] border border-[#E6DFD5] p-6 text-center space-y-4">
              <ImageOff className="w-9 h-9 text-[#D9A62E] mx-auto" />
              <p className="text-sm font-medium text-[#1C1917] leading-relaxed">
                {t.chapterSectionQa.imageLoadErrorMsg}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                <a
                  href={active.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[#E6DFD5] bg-white px-4 py-2 text-xs font-semibold text-[#1C1917] hover:border-[#6B1118] min-h-[40px]"
                >
                  <ExternalLink className="w-4 h-4 text-[#6B1118]" />
                  <span>{t.chapterSectionQa.openFileBtn}</span>
                </a>
                <a
                  href={downloadHref}
                  download={active.fileName}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[#6B1118] px-4 py-2 text-xs font-semibold text-white hover:bg-[#530D12] min-h-[40px]"
                >
                  <Download className="w-4 h-4 text-[#E5B742]" />
                  <span>{t.chapterSectionQa.downloadFileBtn}</span>
                </a>
              </div>
            </div>
          ) : (
            <div className="relative m-auto flex items-center justify-center">
              {imgLoading && (
                <div className="pointer-events-none absolute z-10 inline-flex items-center gap-2 rounded-lg bg-[#1C1917]/90 border border-white/15 px-3 py-1.5 text-xs font-medium text-white shadow-lg">
                  <span className="w-3.5 h-3.5 rounded-full border-2 border-[#E5B742] border-t-transparent animate-spin" />
                </div>
              )}
              <button
                type="button"
                onClick={() => setZoom((z) => (z === 1 ? 1.75 : 1))}
                aria-label={`${active.title} — ${
                  zoom === 1 ? t.chapterSectionQa.zoomInBtn : t.chapterSectionQa.resetZoomBtn
                }`}
                className={`rounded-xl bg-white shadow-2xl overflow-hidden transition-transform duration-150 ${
                  zoom === 1 ? 'cursor-zoom-in max-h-full max-w-full' : 'cursor-zoom-out'
                }`}
                style={
                  zoom > 1
                    ? {
                        width: `${Math.round(zoom * 100)}%`,
                        minWidth: `${Math.round(zoom * 320)}px`,
                        maxWidth: `${Math.round(zoom * 900)}px`,
                      }
                    : undefined
                }
              >
                <img
                  src={active.url}
                  alt={active.title}
                  referrerPolicy="no-referrer"
                  onLoad={() => setImgLoading(false)}
                  onError={() => {
                    setImgLoading(false);
                    setImgError(true);
                  }}
                  className={`block bg-white select-none ${
                    zoom === 1
                      ? 'max-h-[calc(100dvh-9rem)] max-w-full w-auto h-auto object-contain mx-auto'
                      : 'w-full h-auto object-contain'
                  }`}
                />
              </button>
            </div>
          )}
        </div>

      {/* Bottom Zoom & Gallery Bar */}
      <footer className="w-full max-w-full border-t border-white/10 bg-[#1C1917] px-2.5 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-5 flex items-center justify-between gap-2 text-white shrink-0 overflow-hidden">
        <div className="flex items-center gap-1.5 min-w-0">
          {safeImages.length > 1 && (
            <>
              <button
                type="button"
                onClick={() => goToIndex(currentIndex - 1)}
                aria-label={t.chapterSectionQa.prevImageBtn}
                title={t.chapterSectionQa.prevImageBtn}
                className="inline-flex items-center justify-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/15 cursor-pointer min-h-[40px] min-w-[40px] whitespace-nowrap"
              >
                {dir === 'rtl' ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
                <span className="hidden sm:inline">{t.chapterSectionQa.prevImageBtn}</span>
              </button>
              <button
                type="button"
                onClick={() => goToIndex(currentIndex + 1)}
                aria-label={t.chapterSectionQa.nextImageBtn}
                title={t.chapterSectionQa.nextImageBtn}
                className="inline-flex items-center justify-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/15 cursor-pointer min-h-[40px] min-w-[40px] whitespace-nowrap"
              >
                <span className="hidden sm:inline">{t.chapterSectionQa.nextImageBtn}</span>
                {dir === 'rtl' ? <ChevronLeft className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
              </button>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.75, Number((z - 0.25).toFixed(2))))}
            aria-label={t.chapterSectionQa.zoomOutBtn}
            className="p-2 rounded-lg border border-white/15 bg-white/5 hover:bg-white/15 text-white min-h-[40px] min-w-[40px] flex items-center justify-center cursor-pointer"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setZoom(1)}
            aria-label={t.chapterSectionQa.resetZoomBtn}
            className="px-2.5 sm:px-3 py-1.5 rounded-lg border border-white/15 bg-white/5 hover:bg-white/15 text-xs font-semibold text-white tabular-nums min-h-[40px] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            {zoom !== 1 ? (
              <RotateCcw className="hidden sm:inline w-3.5 h-3.5 text-[#E5B742]" />
            ) : (
              <Maximize2 className="hidden sm:inline w-3.5 h-3.5 text-[#E5B742]" />
            )}
            <span>{Math.round(zoom * 100)}%</span>
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
            aria-label={t.chapterSectionQa.zoomInBtn}
            className="p-2 rounded-lg border border-white/15 bg-white/5 hover:bg-white/15 text-white min-h-[40px] min-w-[40px] flex items-center justify-center cursor-pointer"
          >
            <ZoomIn className="w-4 h-4" />
          </button>
        </div>
      </footer>
      </div>
    </PreviewPortal>
  );
};
