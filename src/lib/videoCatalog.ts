import { VideoCurationState, YoutubeVideoItem } from '../types';
import { apiFetch, isStaticBackendActive } from './api';
import {
  fetchCloudVideoCuration,
  saveCloudVideoCuration,
  subscribeCloudVideoCuration,
} from './cloudAccounts';
import { getIndexedDbVideoCuration, saveIndexedDbVideoCuration } from './dataSync';
import { auth } from './firebase';

export const VIDEO_CURATION_STORAGE_KEY = 'grade9hub_video_curation_cache_v1';
export const VIDEO_CURATION_UPDATED_EVENT = 'grade9hub:video-curation-updated';
export const VIDEO_CURATION_CHANNEL_NAME = 'grade9hub-video-curation';
const VIDEO_ID_REGEX = /^[A-Za-z0-9_-]{1,32}$/;
const CATALOG_CACHE_KEY = 'grade9hub_youtube_videos_cache_v2';

export const EMPTY_VIDEO_CURATION: VideoCurationState = {
  orderedIds: [],
  deletedIds: [],
  updatedAtMs: 0,
};

export interface YoutubeVideosCatalog {
  channel?: {
    name?: string;
    handle?: string;
    url?: string;
  };
  videos: YoutubeVideoItem[];
}

export function sanitizeVideoIdList(raw: unknown, maxLen: number = 500): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!VIDEO_ID_REGEX.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    clean.push(trimmed);
    if (clean.length >= maxLen) break;
  }
  return clean;
}

export function sanitizeVideoCuration(raw: unknown): VideoCurationState {
  if (!raw || typeof raw !== 'object') {
    return { ...EMPTY_VIDEO_CURATION };
  }
  const rec = raw as Record<string, unknown>;
  const deletedIds = sanitizeVideoIdList(rec.deletedIds, 500);
  const deletedSet = new Set(deletedIds);
  const orderedIds = sanitizeVideoIdList(rec.orderedIds, 500).filter(
    (id) => !deletedSet.has(id)
  );
  const updatedAtMs =
    typeof rec.updatedAtMs === 'number' &&
    Number.isFinite(rec.updatedAtMs) &&
    rec.updatedAtMs >= 0
      ? Math.min(9_999_999_999_999, Math.round(rec.updatedAtMs))
      : 0;
  return {
    orderedIds,
    deletedIds,
    updatedAtMs,
  };
}

export function areVideoCurationsEqual(
  a: VideoCurationState | null | undefined,
  b: VideoCurationState | null | undefined
): boolean {
  const cleanA = sanitizeVideoCuration(a);
  const cleanB = sanitizeVideoCuration(b);
  if (cleanA.updatedAtMs !== cleanB.updatedAtMs) return false;
  if (cleanA.orderedIds.length !== cleanB.orderedIds.length) return false;
  if (cleanA.deletedIds.length !== cleanB.deletedIds.length) return false;
  for (let i = 0; i < cleanA.orderedIds.length; i += 1) {
    if (cleanA.orderedIds[i] !== cleanB.orderedIds[i]) return false;
  }
  for (let i = 0; i < cleanA.deletedIds.length; i += 1) {
    if (cleanA.deletedIds[i] !== cleanB.deletedIds[i]) return false;
  }
  return true;
}

export function pickNewerVideoCuration(
  a: VideoCurationState | null | undefined,
  b: VideoCurationState | null | undefined
): VideoCurationState {
  const cleanA = sanitizeVideoCuration(a);
  const cleanB = sanitizeVideoCuration(b);
  if (cleanB.updatedAtMs > cleanA.updatedAtMs) return cleanB;
  if (cleanA.updatedAtMs > cleanB.updatedAtMs) return cleanA;
  // Equal timestamps (including 0): prefer non-empty state if one is populated
  const aWeight = cleanA.orderedIds.length + cleanA.deletedIds.length;
  const bWeight = cleanB.orderedIds.length + cleanB.deletedIds.length;
  return bWeight > aWeight ? cleanB : cleanA;
}

export function sanitizeVideoCatalog(raw: unknown): YoutubeVideosCatalog | null {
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

export function applyVideoCuration(
  baseVideos: YoutubeVideoItem[],
  curation?: VideoCurationState | null
): YoutubeVideoItem[] {
  const cleanCuration = sanitizeVideoCuration(curation);
  const deletedSet = new Set(cleanCuration.deletedIds);
  const activeMap = new Map<string, YoutubeVideoItem>();

  for (const video of baseVideos) {
    const key = video.videoId || video.id;
    if (deletedSet.has(key) || deletedSet.has(video.id)) continue;
    activeMap.set(key, video);
  }

  const result: YoutubeVideoItem[] = [];
  const placed = new Set<string>();

  for (const orderedId of cleanCuration.orderedIds) {
    const match = activeMap.get(orderedId);
    if (match && !placed.has(orderedId)) {
      result.push(match);
      placed.add(orderedId);
    }
  }

  for (const video of baseVideos) {
    const key = video.videoId || video.id;
    if (deletedSet.has(key) || deletedSet.has(video.id) || placed.has(key)) continue;
    result.push(video);
    placed.add(key);
  }

  return result;
}

export function buildMoveVideoUpCuration(
  baseVideos: YoutubeVideoItem[],
  currentCuration: VideoCurationState,
  targetVideoId: string
): VideoCurationState | null {
  const visible = applyVideoCuration(baseVideos, currentCuration);
  const currentIds = visible.map((v) => v.videoId || v.id);
  const idx = currentIds.indexOf(targetVideoId);
  if (idx <= 0) return null;

  const nextOrderedIds = [...currentIds];
  const prev = nextOrderedIds[idx - 1];
  nextOrderedIds[idx - 1] = nextOrderedIds[idx];
  nextOrderedIds[idx] = prev;

  return sanitizeVideoCuration({
    orderedIds: nextOrderedIds,
    deletedIds: currentCuration.deletedIds,
    updatedAtMs: Math.max(currentCuration.updatedAtMs + 1, Date.now()),
  });
}

export function buildDeleteVideoCuration(
  baseVideos: YoutubeVideoItem[],
  currentCuration: VideoCurationState,
  targetVideoId: string
): VideoCurationState {
  const visible = applyVideoCuration(baseVideos, currentCuration);
  const nextOrderedIds = visible
    .map((v) => v.videoId || v.id)
    .filter((id) => id !== targetVideoId);
  const nextDeletedIds = Array.from(
    new Set([...currentCuration.deletedIds, targetVideoId])
  );

  return sanitizeVideoCuration({
    orderedIds: nextOrderedIds,
    deletedIds: nextDeletedIds,
    updatedAtMs: Math.max(currentCuration.updatedAtMs + 1, Date.now()),
  });
}

export function buildRestoreDeletedVideosCuration(
  baseVideos: YoutubeVideoItem[],
  currentCuration: VideoCurationState,
  targetVideoId?: string
): VideoCurationState {
  const nextDeletedIds = targetVideoId
    ? currentCuration.deletedIds.filter((id) => id !== targetVideoId)
    : [];
  const nextBaseOrdered = applyVideoCuration(baseVideos, {
    orderedIds: currentCuration.orderedIds,
    deletedIds: nextDeletedIds,
    updatedAtMs: currentCuration.updatedAtMs,
  }).map((v) => v.videoId || v.id);

  return sanitizeVideoCuration({
    orderedIds: nextBaseOrdered,
    deletedIds: nextDeletedIds,
    updatedAtMs: Math.max(currentCuration.updatedAtMs + 1, Date.now()),
  });
}

export function readCachedVideoCuration(): VideoCurationState {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { ...EMPTY_VIDEO_CURATION };
    }
    const raw = window.localStorage.getItem(VIDEO_CURATION_STORAGE_KEY);
    if (!raw) return { ...EMPTY_VIDEO_CURATION };
    return sanitizeVideoCuration(JSON.parse(raw));
  } catch {
    return { ...EMPTY_VIDEO_CURATION };
  }
}

export function writeCachedVideoCuration(curation: VideoCurationState): VideoCurationState {
  const clean = sanitizeVideoCuration(curation);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(VIDEO_CURATION_STORAGE_KEY, JSON.stringify(clean));
    }
  } catch {
    // ignore quota errors
  }
  void saveIndexedDbVideoCuration(clean).catch(() => {});
  return clean;
}

export function broadcastVideoCurationUpdated(curation: VideoCurationState): void {
  const clean = writeCachedVideoCuration(curation);
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(
      new CustomEvent(VIDEO_CURATION_UPDATED_EVENT, {
        detail: { curation: clean },
      })
    );
  } catch {
    // ignore CustomEvent errors
  }
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(VIDEO_CURATION_CHANNEL_NAME);
      channel.postMessage({ type: 'VIDEO_CURATION_UPDATED', curation: clean });
      channel.close();
    }
  } catch {
    // ignore BroadcastChannel failures
  }
}

export async function hydrateVideoCurationFromIndexedDb(): Promise<VideoCurationState> {
  const localCache = readCachedVideoCuration();
  try {
    const idbRaw = await getIndexedDbVideoCuration();
    if (!idbRaw) return localCache;
    const idbClean = sanitizeVideoCuration(idbRaw);
    const best = pickNewerVideoCuration(localCache, idbClean);
    if (!areVideoCurationsEqual(best, localCache)) {
      broadcastVideoCurationUpdated(best);
    }
    return best;
  } catch {
    return localCache;
  }
}

export function subscribeLocalVideoCuration(
  onChanged: (curation: VideoCurationState) => void
): () => void {
  if (typeof window === 'undefined') return () => {};

  const handleCustom = (event: Event) => {
    const custom = event as CustomEvent<{ curation?: VideoCurationState }>;
    if (custom.detail?.curation) {
      onChanged(sanitizeVideoCuration(custom.detail.curation));
    }
  };

  const handleStorage = (event: StorageEvent) => {
    if (event.key === VIDEO_CURATION_STORAGE_KEY && event.newValue) {
      try {
        onChanged(sanitizeVideoCuration(JSON.parse(event.newValue)));
      } catch {
        // ignore parse errors
      }
    }
  };

  let bc: BroadcastChannel | null = null;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      bc = new BroadcastChannel(VIDEO_CURATION_CHANNEL_NAME);
      bc.onmessage = (event: MessageEvent) => {
        const data = event.data as { type?: string; curation?: VideoCurationState } | null;
        if (data?.type === 'VIDEO_CURATION_UPDATED' && data.curation) {
          onChanged(sanitizeVideoCuration(data.curation));
        }
      };
    }
  } catch {
    // ignore BroadcastChannel setup failures
  }

  window.addEventListener(VIDEO_CURATION_UPDATED_EVENT, handleCustom);
  window.addEventListener('storage', handleStorage);

  return () => {
    window.removeEventListener(VIDEO_CURATION_UPDATED_EVENT, handleCustom);
    window.removeEventListener('storage', handleStorage);
    if (bc) {
      try {
        bc.close();
      } catch {
        // ignore close failure
      }
    }
  };
}

export async function loadBaseVideoCatalog(signal?: AbortSignal): Promise<YoutubeVideosCatalog> {
  try {
    const response = await fetch('/youtube-videos.json', {
      cache: 'no-cache',
      signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const parsed = sanitizeVideoCatalog(await response.json());
    if (!parsed) {
      throw new Error('Invalid video catalog');
    }
    try {
      window.localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(parsed));
    } catch {
      // ignore storage quota errors
    }
    return parsed;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    try {
      const cachedRaw = window.localStorage.getItem(CATALOG_CACHE_KEY);
      if (cachedRaw) {
        const cached = sanitizeVideoCatalog(JSON.parse(cachedRaw));
        if (cached) return cached;
      }
    } catch {
      // ignore cache parse errors
    }
    throw err;
  }
}

export async function fetchEffectiveVideoCuration(opts?: {
  allowAdminReconcile?: boolean;
}): Promise<VideoCurationState> {
  const [serverRes, cloudRes, idbLocal] = await Promise.all([
    apiFetch<{ curation?: VideoCurationState }>('/api/videos/curation').catch(() => null),
    fetchCloudVideoCuration().catch(() => null),
    hydrateVideoCurationFromIndexedDb().catch(() => readCachedVideoCuration()),
  ]);

  const serverClean = serverRes?.curation ? sanitizeVideoCuration(serverRes.curation) : null;
  const cloudClean = cloudRes ? sanitizeVideoCuration(cloudRes) : null;

  if (serverClean || cloudClean) {
    const remoteBest = pickNewerVideoCuration(serverClean, cloudClean);

    // If an admin session detects divergence between Express SQLite and Firestore, reconcile the lagging remote store quietly
    if (opts?.allowAdminReconcile && serverClean && cloudClean && !areVideoCurationsEqual(serverClean, cloudClean)) {
      if (serverClean.updatedAtMs > cloudClean.updatedAtMs && auth.currentUser) {
        void saveCloudVideoCuration(serverClean).catch(() => {});
      } else if (cloudClean.updatedAtMs > serverClean.updatedAtMs && !isStaticBackendActive()) {
        void apiFetch('/api/admin/videos/curation', {
          method: 'PUT',
          body: JSON.stringify(cloudClean),
        }).catch(() => {});
      }
    }

    if (!areVideoCurationsEqual(remoteBest, idbLocal)) {
      broadcastVideoCurationUpdated(remoteBest);
    } else {
      writeCachedVideoCuration(remoteBest);
    }
    return remoteBest;
  }

  return idbLocal;
}

// Singleton global producer so Firestore `video_curation/global` + IndexedDB stay unified app-wide
let globalVideoSyncConsumers = 0;
let globalVideoCloudUnsub: (() => void) | null = null;
let globalVideoAdminReconcile = false;

export function ensureGlobalVideoCurationSync(opts?: {
  allowAdminReconcile?: boolean;
}): () => void {
  globalVideoSyncConsumers += 1;
  if (opts?.allowAdminReconcile) {
    globalVideoAdminReconcile = true;
  }
  if (!globalVideoCloudUnsub) {
    globalVideoCloudUnsub = subscribeCloudVideoCuration((cloudCuration) => {
      const cleanCloud = sanitizeVideoCuration(cloudCuration);
      const currentLocal = readCachedVideoCuration();
      const nextBest = pickNewerVideoCuration(currentLocal, cleanCloud);
      if (!areVideoCurationsEqual(nextBest, currentLocal)) {
        broadcastVideoCurationUpdated(nextBest);
      } else {
        writeCachedVideoCuration(nextBest);
      }
      if (
        globalVideoAdminReconcile &&
        !isStaticBackendActive() &&
        cleanCloud.updatedAtMs > currentLocal.updatedAtMs
      ) {
        void apiFetch('/api/admin/videos/curation', {
          method: 'PUT',
          body: JSON.stringify(cleanCloud),
        }).catch(() => {});
      }
    });
  }
  void fetchEffectiveVideoCuration({ allowAdminReconcile: globalVideoAdminReconcile }).catch(
    () => {}
  );

  return () => {
    globalVideoSyncConsumers = Math.max(0, globalVideoSyncConsumers - 1);
    if (globalVideoSyncConsumers === 0 && globalVideoCloudUnsub) {
      globalVideoCloudUnsub();
      globalVideoCloudUnsub = null;
      globalVideoAdminReconcile = false;
    }
  };
}

export async function saveGlobalVideoCuration(
  nextCuration: VideoCurationState
): Promise<{
  ok: boolean;
  curation: VideoCurationState;
  error?: string;
}> {
  const normalized = sanitizeVideoCuration({
    ...nextCuration,
    updatedAtMs: Math.max(nextCuration.updatedAtMs || 0, Date.now()),
  });

  if (isStaticBackendActive()) {
    try {
      const res = await apiFetch<{ ok?: boolean; curation?: VideoCurationState }>(
        '/api/admin/videos/curation',
        {
          method: 'PUT',
          body: JSON.stringify(normalized),
        }
      );
      const saved = sanitizeVideoCuration(res?.curation || normalized);
      broadcastVideoCurationUpdated(saved);
      return { ok: true, curation: saved };
    } catch (err) {
      return {
        ok: false,
        curation: normalized,
        error: err instanceof Error ? err.message : 'Failed to save video curation.',
      };
    }
  }

  let serverError: string | undefined;
  let savedFromServer: VideoCurationState | null = null;
  try {
    const res = await apiFetch<{ ok?: boolean; curation?: VideoCurationState }>(
      '/api/admin/videos/curation',
      {
        method: 'PUT',
        body: JSON.stringify(normalized),
      }
    );
    savedFromServer = sanitizeVideoCuration(res?.curation || normalized);
  } catch (err) {
    serverError = err instanceof Error ? err.message : 'Server save failed.';
  }

  let cloudOk = false;
  if (auth.currentUser) {
    cloudOk = await saveCloudVideoCuration(savedFromServer || normalized).catch(() => false);
  }

  if (savedFromServer || cloudOk) {
    const finalState = savedFromServer || normalized;
    broadcastVideoCurationUpdated(finalState);
    return { ok: true, curation: finalState };
  }

  return {
    ok: false,
    curation: normalized,
    error: serverError || 'Could not save video changes globally.',
  };
}
