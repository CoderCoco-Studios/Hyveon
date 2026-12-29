import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { toast } from 'sonner';
import { api, type GameStatus, type CostEstimates } from '../api.service.js';
import { usePoller } from './polling-provider.component.js';

/** Name under which the dashboard status poller is registered. */
export const GAME_STATUS_POLLER = 'status';

// @spec RT-TASK-UI-001
/**
 * Status poll cadence in milliseconds. Defaults to 20s and can be overridden
 * at build time via `VITE_STATUS_POLL_MS` so deployments that want to reduce
 * AWS API traffic (or testers running offline) can tune it without forking
 * the source.
 */
export const GAME_STATUS_INTERVAL_MS = (() => {
  const raw = import.meta.env?.VITE_STATUS_POLL_MS;
  if (typeof raw === 'string') {
    const parsed = parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 1000) return parsed;
  }
  return 20_000;
})();

interface GameStatusContextValue {
  statuses: GameStatus[];
  estimates: CostEstimates | null;
  /** Set when the latest `costs.estimate` fetch rejected; cleared by the next successful fetch. */
  estimatesError: Error | null;
  loading: boolean;
  /** Set when the most recent `fetchStatuses` call rejected; cleared on the next successful poll. */
  error: Error | null;
  /** Re-fetch every game (used after starts/stops if the caller wants the whole grid). */
  refresh: () => Promise<void>;
  /** Re-fetch a single game's status — used by `GameCard` after Start/Stop. */
  refreshGame: (game: string) => Promise<void>;
  /** Re-fetch `costs.estimate`; the Costs page calls it on mount so estimates reflect the latest apply. */
  reloadEstimates: () => Promise<void>;
}

const GameStatusCtx = createContext<GameStatusContextValue | null>(null);

// @spec RT-TASK-UI-001, RT-TASK-UI-002, RT-TASK-UI-003, RT-TASK-UI-004, RT-TASK-UI-005,
// @spec RT-TASK-UI-017, RT-TASK-UI-018
/**
 * Top-level provider for the dashboard's status + cost-estimate state. Lives
 * above the router so polling continues even when the user navigates to /logs
 * or /settings — that means the LIVE indicator and PollingIndicator stay
 * accurate on every primary route.
 *
 * Internally registers a `status` poller with the shared polling registry so
 * the top-bar Refresh button can trigger it alongside any other active poll.
 *
 * Cost estimates are fetched at mount, when a poll's set of games differs from the previous successful poll's (an apply
 * added or removed a game), and on demand through `reloadEstimates`, rather than on every poll —
 * the `costs.estimate` IPC channel loops over every configured game and calls
 * `EcsService.getTaskDefinition()` per game, so polling it every 20s on every
 * route would add steady ECS API traffic for data that only changes on
 * a Pulumi apply. A failed fetch is retried on later polls, exposed as `estimatesError` and toasted once,
 * so the dashboard and the Costs page never silently show empty estimates.
 */
export function GameStatusProvider({ children }: { children: ReactNode }) {
  const [statuses, setStatuses] = useState<GameStatus[]>([]);
  const [estimates, setEstimates] = useState<CostEstimates | null>(null);
  const [estimatesError, setEstimatesError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const mountedRef = useRef(true);
  /** Number of the most recently started estimate fetch; an older one may no longer write its result. */
  const estimateFetchRef = useRef(0);
  /** True while the latest estimate fetch has failed and no newer one has started. */
  const estimateRetryDueRef = useRef(false);
  /**
   * Fetches `costs.estimate` into state. Never rejects: a failure goes to `estimatesError` and marks a retry due,
   * and a fetch superseded by a newer one resolves without changing anything.
   *
   * @param toastFailure - Whether to toast a failure; `false` for retries, which would repeat the same toast.
   */
  const fetchEstimates = useCallback(async (toastFailure: boolean) => {
    const fetchId = ++estimateFetchRef.current;
    estimateRetryDueRef.current = false;
    try {
      const est = await api.costsEstimate();
      if (!mountedRef.current || fetchId !== estimateFetchRef.current) return;
      setEstimates(est);
      setEstimatesError(null);
    } catch (err: unknown) {
      if (!mountedRef.current || fetchId !== estimateFetchRef.current) return;
      estimateRetryDueRef.current = true;
      const failure = err instanceof Error ? err : new Error(String(err));
      setEstimatesError(failure);
      if (toastFailure) toast.error('Could not load cost estimates', { description: failure.message });
    }
  }, []);
  /** Fetches estimates for a new reason (mount, page open, changed games), toasting a failure. */
  const reloadEstimates = useCallback(() => fetchEstimates(true), [fetchEstimates]);

  /** Sorted game names from the last successful poll; `null` until one succeeds. */
  const polledGamesRef = useRef<string | null>(null);
  const fetchStatuses = useCallback(async () => {
    try {
      const s = await api.status();
      setStatuses(s);
      setError(null);
      const games = JSON.stringify(s.map((x) => x.game).sort());
      const gamesChanged = polledGamesRef.current !== null && polledGamesRef.current !== games;
      polledGamesRef.current = games;
      // Not awaited: estimates describe every game in turn and must not hold up the status poll.
      if (gamesChanged) void reloadEstimates();
      else if (estimateRetryDueRef.current) void fetchEstimates(false);
    } catch (err) {
      // Re-thrown below so `PollingProvider.runOne`'s own catch still sees the
      // rejection and records it on `pollers['status'].error` — this local
      // catch exists only to guarantee `loading` clears, not to swallow it.
      setError(err as Error);
      throw err;
    } finally {
      setLoading(false);
    }
  }, [fetchEstimates, reloadEstimates]);

  const { refresh } = usePoller(GAME_STATUS_POLLER, fetchStatuses, GAME_STATUS_INTERVAL_MS);

  useEffect(() => {
    mountedRef.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- setState runs after the awaited fetch, not synchronously
    void reloadEstimates();
    return () => {
      mountedRef.current = false;
    };
  }, [reloadEstimates]);

  const refreshGame = useCallback(async (game: string) => {
    const s = await api.statusGame(game);
    setStatuses((prev) =>
      prev.some((x) => x.game === game) ? prev.map((x) => (x.game === game ? s : x)) : [...prev, s],
    );
  }, []);

  const value = useMemo<GameStatusContextValue>(
    () => ({ statuses, estimates, estimatesError, loading, error, refresh, refreshGame, reloadEstimates }),
    [statuses, estimates, estimatesError, loading, error, refresh, refreshGame, reloadEstimates],
  );

  return <GameStatusCtx.Provider value={value}>{children}</GameStatusCtx.Provider>;
}

/**
 * Read the shared dashboard status state. Drop-in replacement for the previous
 * `useGameStatus` hook — same return shape, but the polling lifecycle now lives
 * in `GameStatusProvider` so multiple routes can subscribe without duplicate
 * fetches.
 */
export function useGameStatus(): GameStatusContextValue {
  const v = useContext(GameStatusCtx);
  if (!v) throw new Error('useGameStatus must be used inside <GameStatusProvider>');
  return v;
}
