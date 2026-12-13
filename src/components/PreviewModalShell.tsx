import React, { Component, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Download, ExternalLink, X } from 'lucide-react';
import { useModalScrollLock } from '../lib/modalScrollLock';

export const PreviewPortal: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  if (typeof document === 'undefined') {
    return <>{children}</>;
  }
  return createPortal(children, document.body);
};

interface PreviewLoadingOverlayProps {
  title: string;
  loadingText: string;
  closeLabel: string;
  dir?: 'ltr' | 'rtl';
  onClose: () => void;
}

export const PreviewLoadingOverlay: React.FC<PreviewLoadingOverlayProps> = ({
  title,
  loadingText,
  closeLabel,
  dir = 'ltr',
  onClose,
}) => {
  useModalScrollLock(true);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <PreviewPortal>
      <div
        dir={dir}
        className="fixed inset-0 z-[9999] h-dvh max-h-dvh w-full max-w-full overflow-hidden flex flex-col bg-[#1C1917]/95 backdrop-blur-sm overscroll-contain"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header className="sticky top-0 z-20 flex items-center justify-between gap-2 border-b border-white/15 bg-[#1C1917] px-3 py-2 sm:px-5 text-white shrink-0">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <button
              type="button"
              onClick={onClose}
              aria-label={closeLabel}
              title={closeLabel}
              className="inline-flex items-center justify-center rounded-lg border border-white/25 bg-white/10 p-2 text-white hover:bg-white/20 active:bg-white/25 transition-colors cursor-pointer min-h-[44px] min-w-[44px] shrink-0"
            >
              <X className="w-5 h-5" />
            </button>
            <h3 className="text-sm sm:text-base font-bold truncate text-white">{title}</h3>
          </div>
        </header>
        <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-3 p-6 text-white">
          <span className="w-7 h-7 rounded-full border-2 border-[#E5B742] border-t-transparent animate-spin" />
          <p className="text-xs sm:text-sm text-white/80 font-medium">{loadingText}</p>
        </div>
      </div>
    </PreviewPortal>
  );
};

interface PreviewErrorBoundaryProps {
  fallback: React.ReactNode;
  resetKey: string;
  children: React.ReactNode;
}

interface PreviewErrorBoundaryState {
  hasError: boolean;
}

export class PreviewErrorBoundary extends Component<
  PreviewErrorBoundaryProps,
  PreviewErrorBoundaryState
> {
  state: PreviewErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): PreviewErrorBoundaryState {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: PreviewErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

interface PdfViewerShellFallbackProps {
  url: string;
  downloadHref: string;
  title: string;
  fileName: string;
  closeLabel: string;
  openLabel: string;
  downloadLabel: string;
  dir?: 'ltr' | 'rtl';
  onClose: () => void;
}

export const PdfViewerShellFallback: React.FC<PdfViewerShellFallbackProps> = ({
  url,
  downloadHref,
  title,
  fileName,
  closeLabel,
  openLabel,
  downloadLabel,
  dir = 'ltr',
  onClose,
}) => {
  useModalScrollLock(true);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <PreviewPortal>
      <div
        dir={dir}
        className="fixed inset-0 z-[9999] h-dvh max-h-dvh w-full max-w-full overflow-hidden flex flex-col bg-[#1C1917]/95 backdrop-blur-sm overscroll-contain"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header className="sticky top-0 z-20 flex items-center justify-between gap-2 border-b border-white/15 bg-[#1C1917] px-3 py-2 sm:px-5 text-white shrink-0">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <button
              type="button"
              onClick={onClose}
              aria-label={closeLabel}
              title={closeLabel}
              className="inline-flex items-center justify-center rounded-lg border border-white/25 bg-white/10 p-2 text-white hover:bg-white/20 active:bg-white/25 min-h-[44px] min-w-[44px] cursor-pointer shrink-0"
            >
              <X className="w-5 h-5" />
            </button>
            <h3 className="text-sm sm:text-base font-bold truncate text-white">{title}</h3>
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              className="hidden sm:inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-semibold text-white hover:bg-white/15 min-h-[40px]"
            >
              <ExternalLink className="w-3.5 h-3.5 text-[#E5B742]" />
              <span>{openLabel}</span>
            </a>
            <a
              href={downloadHref}
              download={fileName}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#6B1118] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#82161E] min-h-[40px]"
            >
              <Download className="w-3.5 h-3.5 text-[#E5B742]" />
              <span>{downloadLabel}</span>
            </a>
          </div>
        </header>
        <div className="flex-1 min-h-0 p-2 sm:p-4 bg-[#24201E] flex flex-col overflow-auto overscroll-contain">
          <iframe
            src={url}
            title={title}
            className="w-full flex-1 min-h-0 rounded-xl border border-white/10 bg-white"
          />
        </div>
      </div>
    </PreviewPortal>
  );
};

interface ImageViewerShellFallbackProps {
  url: string;
  downloadHref: string;
  title: string;
  fileName: string;
  closeLabel: string;
  downloadLabel: string;
  dir?: 'ltr' | 'rtl';
  onClose: () => void;
}

export const ImageViewerShellFallback: React.FC<ImageViewerShellFallbackProps> = ({
  url,
  downloadHref,
  title,
  fileName,
  closeLabel,
  downloadLabel,
  dir = 'ltr',
  onClose,
}) => {
  useModalScrollLock(true);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <PreviewPortal>
      <div
        dir={dir}
        className="fixed inset-0 z-[9999] h-dvh max-h-dvh w-full max-w-full overflow-hidden flex flex-col bg-[#1C1917]/95 backdrop-blur-sm overscroll-contain"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header className="sticky top-0 z-20 flex items-center justify-between gap-2 border-b border-white/15 bg-[#1C1917] px-3 py-2 sm:px-5 text-white shrink-0">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <button
              type="button"
              onClick={onClose}
              aria-label={closeLabel}
              title={closeLabel}
              className="inline-flex items-center justify-center rounded-lg border border-white/25 bg-white/10 p-2 text-white hover:bg-white/20 active:bg-white/25 min-h-[44px] min-w-[44px] cursor-pointer shrink-0"
            >
              <X className="w-5 h-5" />
            </button>
            <h3 className="text-sm sm:text-base font-bold truncate text-white">{title}</h3>
          </div>
          <a
            href={downloadHref}
            download={fileName}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#6B1118] px-3 py-1.5 text-xs font-semibold text-white min-h-[40px] shrink-0"
          >
            <Download className="w-3.5 h-3.5 text-[#E5B742]" />
            <span>{downloadLabel}</span>
          </a>
        </header>
        <div className="flex-1 min-h-0 flex overflow-auto overscroll-contain p-4 bg-[#24201E]">
          <img
            src={url}
            alt={title}
            referrerPolicy="no-referrer"
            className="m-auto max-h-full max-w-full object-contain rounded-xl bg-white"
          />
        </div>
      </div>
    </PreviewPortal>
  );
};
