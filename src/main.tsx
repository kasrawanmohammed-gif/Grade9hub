import './polyfills';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import { LanguageProvider } from './contexts/LanguageContext';
import { SettingsProvider } from './contexts/SettingsContext';
import { FirestoreErrorBoundary } from './components/FirestoreErrorBoundary';
import { getOrRegisterServiceWorker } from './utils/serviceWorker';
import './index.css';

declare global {
  interface Window {
    __G9H_MOUNTED__?: boolean;
    __G9H_RECOVER__?: (isManual?: boolean) => void;
    __G9H_TRY_CHUNK_RELOAD__?: (reason?: string) => boolean;
    __G9H_SHOW_RECOVERY__?: (errorMsg?: string) => void;
  }
}

const SW_RELOAD_GUARD_KEY = 'grade9hub_sw_reloaded_at';

function isDynamicChunkError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? `${err.name} ${err.message}`
      : typeof err === 'string'
      ? err
      : '';
  const lower = msg.toLowerCase();
  return (
    lower.includes('chunkloaderror') ||
    lower.includes('loading chunk') ||
    lower.includes('failed to fetch dynamically imported module') ||
    lower.includes('importing a module script failed') ||
    lower.includes('error loading dynamically imported module') ||
    lower.includes('unable to preload css')
  );
}

if (typeof window !== 'undefined') {
  try {
    window.addEventListener('vite:preloadError', (event) => {
      event.preventDefault();
      if (typeof window.__G9H_TRY_CHUNK_RELOAD__ === 'function') {
        window.__G9H_TRY_CHUNK_RELOAD__('vite:preloadError');
      } else {
        window.location.reload();
      }
    });

    window.addEventListener('error', (event) => {
      const msg = event?.message || event?.error?.message || '';
      if (isDynamicChunkError(event?.error || msg)) {
        if (!window.__G9H_TRY_CHUNK_RELOAD__?.(msg)) {
          window.__G9H_SHOW_RECOVERY__?.(msg);
        }
      }
    });

    window.addEventListener('unhandledrejection', (event) => {
      if (isDynamicChunkError(event?.reason)) {
        const msg =
          event.reason instanceof Error
            ? event.reason.message
            : String(event.reason || 'Dynamic module load failed');
        if (!window.__G9H_TRY_CHUNK_RELOAD__?.(msg)) {
          window.__G9H_SHOW_RECOVERY__?.(msg);
        }
      }
    });
  } catch {
    // ignore listener setup issues on restricted WebViews
  }
}

try {
  if (typeof window !== 'undefined' && typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    const hadControllerAtBoot = Boolean(navigator.serviceWorker.controller);

    if (import.meta.env.PROD) {
      const updateSW = registerSW({
        immediate: true,
        onNeedRefresh() {
          try {
            void updateSW(true);
          } catch {
            // ignore SW update failure on restricted browsers
          }
        },
        onRegisteredSW(_swUrl, registration) {
          if (registration) {
            if (registration.waiting) {
              try {
                registration.waiting.postMessage({ type: 'SKIP_WAITING' });
              } catch {
                // ignore
              }
            }
            void registration.update().catch(() => {});
          }
        },
        onRegisterError() {
          void getOrRegisterServiceWorker();
        },
      });
    } else {
      void getOrRegisterServiceWorker();
    }

    let refreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadControllerAtBoot || refreshing || !navigator.serviceWorker.controller) return;
      try {
        const lastReloadRaw = window.sessionStorage?.getItem(SW_RELOAD_GUARD_KEY);
        const lastReload = lastReloadRaw ? Number(lastReloadRaw) : 0;
        if (Number.isFinite(lastReload) && Date.now() - lastReload < 15000) {
          return;
        }
        window.sessionStorage?.setItem(SW_RELOAD_GUARD_KEY, String(Date.now()));
      } catch {
        // ignore sessionStorage failures in private browsing
      }
      refreshing = true;
      window.location.reload();
    });
  }
} catch {
  // Never allow Service Worker setup errors to prevent app mount
}

const rootEl = typeof document !== 'undefined' ? document.getElementById('root') : null;
if (rootEl) {
  try {
    createRoot(rootEl).render(
      <StrictMode>
        <FirestoreErrorBoundary>
          <SettingsProvider>
            <LanguageProvider>
              <App />
            </LanguageProvider>
          </SettingsProvider>
        </FirestoreErrorBoundary>
      </StrictMode>
    );
    if (typeof window !== 'undefined') {
      window.__G9H_MOUNTED__ = true;
    }
  } catch (err) {
    if (typeof window !== 'undefined' && typeof window.__G9H_SHOW_RECOVERY__ === 'function') {
      window.__G9H_SHOW_RECOVERY__(
        err instanceof Error ? err.message : 'Failed to initialize Grade 9 Hub UI.'
      );
    }
  }
}
