import { useCallback, useEffect, useState } from 'react';
import type {
  AdminDashboardSnapshot,
  AdminUserRecord,
  CompetitionLeaderboardResponse,
  CompetitionMyStats,
  DataSyncStatus,
  LeaderboardEntry,
  User,
} from '../types';
import {
  ensureAdminUsersDeltaProducer,
  ensureBackgroundDeltaProducers,
  flushPendingMutationsWithBackoff,
  getDataSyncStatusSnapshot,
  getLocalAdminSnapshot,
  getLocalCompetitionSnapshot,
  runConsistencyCheckNow,
  subscribeDataSyncStatus,
  subscribeLocalAdminStats,
  subscribeLocalStats,
  syncAdminStatsHybrid,
  syncUserStatsHybrid,
  writeLocalCompetitionSnapshot,
} from '../lib/dataSync';
import { getQueuedPointsSummary, type QueuedPointsSummary } from '../lib/competitionQueue';
import { compareLeaderboardEntries } from '../lib/competitionScoring';

export interface LivePresenceDeltaEvent {
  type: string;
  payload?: unknown;
}

export interface UseStatsOptions {
  leaderboardVersion?: number;
  liveEvent?: LivePresenceDeltaEvent | null;
}

export interface UseStatsResult {
  data: CompetitionLeaderboardResponse | null;
  leaderboard: LeaderboardEntry[];
  topThree: LeaderboardEntry[];
  myStats: CompetitionMyStats | null;
  topStudent: LeaderboardEntry | null;
  mostActiveStudent: LeaderboardEntry | null;
  pending: QueuedPointsSummary;
  status: DataSyncStatus;
  isInitialHydrating: boolean;
  isSyncing: boolean;
  refreshNow: () => Promise<void>;
  flushPendingNow: () => Promise<void>;
}

/**
 * Local-First Reactive Stats Hook.
 * Reads ONLY from local IndexedDB/cache and local subscriber events from dataSync.ts.
 * Never attaches Firestore or network listeners directly inside UI components.
 */
export function useStats(
  user: User | null | undefined,
  options: UseStatsOptions = {}
): UseStatsResult {
  const userId = user?.id ?? 0;
  const leaderboardVersion = options.leaderboardVersion ?? 0;
  const liveEvent = options.liveEvent ?? null;

  const [data, setData] = useState<CompetitionLeaderboardResponse | null>(null);
  const [isInitialHydrating, setIsInitialHydrating] = useState<boolean>(Boolean(userId));
  const [status, setStatus] = useState<DataSyncStatus>(() => getDataSyncStatusSnapshot(userId));
  const [pending, setPending] = useState<QueuedPointsSummary>({
    count: 0,
    totalPendingPoints: 0,
    events: [],
  });

  useEffect(() => {
    if (!userId) {
      setData(null);
      setIsInitialHydrating(false);
      return;
    }

    let cancelled = false;
    setIsInitialHydrating(true);

    // 1. Hydrate immediately from local IndexedDB store (instant UI paint, zero flash)
    void getLocalCompetitionSnapshot(userId).then((rec) => {
      if (cancelled) return;
      if (rec?.snapshot) {
        setData(rec.snapshot);
      }
      setIsInitialHydrating(false);
    });

    void getQueuedPointsSummary(userId).then((summary) => {
      if (!cancelled) setPending(summary);
    });

    // 2. Subscribe ONLY to local dataSync store commits & status updates
    const unsubStats = subscribeLocalStats(userId, (rec) => {
      if (!cancelled) {
        setData(rec.snapshot);
        setIsInitialHydrating(false);
      }
    });

    const unsubStatus = subscribeDataSyncStatus(userId, (nextStatus) => {
      if (!cancelled) {
        setStatus(nextStatus);
      }
    });

    // 3. Ensure background cloud/server delta producers + initial hybrid sync run safely
    const stopProducers = user ? ensureBackgroundDeltaProducers(user) : () => {};
    if (user) {
      void syncUserStatsHybrid(user, { flushPending: true, reason: 'hook-mount' }).finally(() => {
        if (!cancelled) setIsInitialHydrating(false);
        void getQueuedPointsSummary(userId).then((summary) => {
          if (!cancelled) setPending(summary);
        });
      });
    }

    return () => {
      cancelled = true;
      unsubStats();
      unsubStatus();
      stopProducers();
    };
  }, [userId, user?.email, user?.role]);

  // Trigger resilient consistency sync whenever app-wide leaderboardVersion bumps
  useEffect(() => {
    if (!user || leaderboardVersion === 0) return;
    void syncUserStatsHybrid(user, { flushPending: true, reason: 'version-bump' }).finally(() => {
      void getQueuedPointsSummary(user.id)
        .then(setPending)
        .catch(() => {});
    });
  }, [leaderboardVersion, user?.id]);

  // Apply websocket live presence deltas into IndexedDB local cache cleanly
  useEffect(() => {
    if (!liveEvent || !user?.id) return;
    if (liveEvent.type === 'leaderboard:update' || liveEvent.type === 'admin:users_updated') {
      void syncUserStatsHybrid(user, { flushPending: false, reason: 'ws-leaderboard' });
      return;
    }
    if (
      (liveEvent.type === 'presence:update' || liveEvent.type === 'community:presence') &&
      liveEvent.payload &&
      typeof liveEvent.payload === 'object'
    ) {
      const p = liveEvent.payload as { userId?: number; online?: boolean };
      if (!p.userId) return;
      const targetUserId = p.userId;
      const isOnline = Boolean(p.online);
      void getLocalCompetitionSnapshot(user.id).then((localRec) => {
        if (!localRec?.snapshot) return;
        const nextSnap: CompetitionLeaderboardResponse = {
          ...localRec.snapshot,
          leaderboard: localRec.snapshot.leaderboard.map((entry) =>
            entry.userId === targetUserId ? { ...entry, online: isOnline } : entry
          ),
          topThree: localRec.snapshot.topThree.map((entry) =>
            entry.userId === targetUserId ? { ...entry, online: isOnline } : entry
          ),
        };
        void writeLocalCompetitionSnapshot(user.id, nextSnap);
      });
    }
  }, [liveEvent, user?.id]);

  const refreshNow = useCallback(async () => {
    if (!user) return;
    await runConsistencyCheckNow(user, 'manual').catch(() => false);
    const summary = await getQueuedPointsSummary(user.id).catch(() => ({
      count: 0,
      totalPendingPoints: 0,
      events: [],
    }));
    setPending(summary);
  }, [user]);

  const flushPendingNow = useCallback(async () => {
    if (!user) return;
    await flushPendingMutationsWithBackoff(user).catch(() => {});
    await syncUserStatsHybrid(user, { flushPending: true, reason: 'manual-flush' }).catch(() => null);
    const summary = await getQueuedPointsSummary(user.id).catch(() => ({
      count: 0,
      totalPendingPoints: 0,
      events: [],
    }));
    setPending(summary);
  }, [user]);

  const leaderboard = data?.leaderboard
    ? [...data.leaderboard].sort(compareLeaderboardEntries)
    : [];

  return {
    data,
    leaderboard,
    topThree: data?.topThree || leaderboard.slice(0, 3),
    myStats: data?.myStats || null,
    topStudent: data?.topStudent || null,
    mostActiveStudent: data?.mostActiveStudent || null,
    pending,
    status,
    isInitialHydrating,
    isSyncing: status.phase === 'syncing',
    refreshNow,
    flushPendingNow,
  };
}

export interface UseAdminStatsResult {
  snapshot: AdminDashboardSnapshot | null;
  allUsers: AdminUserRecord[];
  isLoading: boolean;
  status: DataSyncStatus;
  refreshAdminNow: () => Promise<void>;
}

/**
 * Local-First Reactive Admin Stats Hook.
 * Reads from IndexedDB adminSnapshots cache first, then reconciles with API + Firestore server deltas.
 */
export function useAdminStats(
  currentUser: User | null | undefined,
  initialSnapshot: AdminDashboardSnapshot | null = null
): UseAdminStatsResult {
  const userId = currentUser?.id ?? 0;
  const isPrivileged = Boolean(
    currentUser && (currentUser.role === 'teacher' || currentUser.isAdmin)
  );

  const [snapshot, setSnapshot] = useState<AdminDashboardSnapshot | null>(initialSnapshot);
  const [allUsers, setAllUsers] = useState<AdminUserRecord[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(!initialSnapshot && isPrivileged);
  const [status, setStatus] = useState<DataSyncStatus>(() => getDataSyncStatusSnapshot(userId));

  useEffect(() => {
    if (!isPrivileged || !currentUser) return;
    let cancelled = false;

    void getLocalAdminSnapshot().then((rec) => {
      if (cancelled) return;
      if (rec?.snapshot) {
        setSnapshot(rec.snapshot);
        setAllUsers(rec.allUsers || []);
        setIsLoading(false);
      }
    });

    const unsubAdmin = subscribeLocalAdminStats((rec) => {
      if (cancelled) return;
      if (rec.snapshot) setSnapshot(rec.snapshot);
      if (rec.allUsers) setAllUsers(rec.allUsers);
      setIsLoading(false);
    });

    const unsubStatus = subscribeDataSyncStatus(currentUser.id, (nextStatus) => {
      if (!cancelled) setStatus(nextStatus);
    });

    const stopAdminDeltaProducer = ensureAdminUsersDeltaProducer(currentUser);

    void syncAdminStatsHybrid(currentUser, initialSnapshot).finally(() => {
      if (!cancelled) setIsLoading(false);
    });

    return () => {
      cancelled = true;
      unsubAdmin();
      unsubStatus();
      stopAdminDeltaProducer();
    };
  }, [currentUser?.id, isPrivileged, initialSnapshot]);

  const refreshAdminNow = useCallback(async () => {
    if (!currentUser || !isPrivileged) return;
    await syncAdminStatsHybrid(currentUser, initialSnapshot);
  }, [currentUser, isPrivileged, initialSnapshot]);

  return {
    snapshot,
    allUsers,
    isLoading,
    status,
    refreshAdminNow,
  };
}
