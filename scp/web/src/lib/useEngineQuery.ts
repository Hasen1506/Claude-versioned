import { useCallback, useEffect, useRef, useState, type DependencyList } from "react";
import { store, useStore } from "../state/store";

export interface EngineQueryOptions {
  /** Automatically execute on mount and whenever `deps` or dataset revision changes (default: false). */
  auto?: boolean;
  /** Keep showing previous same-epoch data marked `stale: true` when dataset revision changes (default: false).
   *  Across company/load epoch changes, previous data is ALWAYS cleared immediately. */
  keepPreviousOnRev?: boolean;
  /** When false, suppresses auto-execution (default: true). */
  enabled?: boolean;
}

export interface EngineQueryState<T> {
  data: T | null;
  loading: boolean;
  stale: boolean;
  error: string | null;
  /** Dataset revision associated with `data` (null when empty). */
  revision: number | null;
  /** Load epoch associated with `data` (null when empty). */
  epoch: number | null;
  /** Trigger execution manually; returns resolved data or null if aborted, superseded, or failed. */
  run: () => Promise<T | null>;
  /** Abort any in-flight call and clear data/error immediately. */
  clear: () => void;
}

interface InternalEntry<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  revision: number | null;
  epoch: number | null;
}

const EMPTY_ENTRY = { data: null, error: null, loading: false, revision: null, epoch: null };

/**
 * Reusable async engine-query hook backed by `store` loadEpoch, dataset revision,
 * monotonic request-ID, and AbortController. Prevents stale cross-company or
 * out-of-order responses from overwriting current state.
 */
export function useEngineQuery<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  deps: DependencyList,
  options?: EngineQueryOptions,
): EngineQueryState<T> {
  const auto = options?.auto ?? false;
  const keepPreviousOnRev = options?.keepPreviousOnRev ?? false;
  const enabled = options?.enabled ?? true;

  const currentRev = useStore((s) => s.revision);
  const currentEpoch = store.getLoadEpoch();

  const fnRef = useRef(fn);
  fnRef.current = fn;
  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const [entry, setEntry] = useState<InternalEntry<T>>(EMPTY_ENTRY);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqIdRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const clear = useCallback(() => {
    reqIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setEntry(EMPTY_ENTRY);
  }, []);

  const run = useCallback(async (): Promise<T | null> => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const reqId = ++reqIdRef.current;
    const startedEpoch = store.getLoadEpoch();
    const startedRev = store.get().revision;

    setEntry((prev) => ({
      data: prev.epoch === startedEpoch && (prev.revision === startedRev || keepPreviousOnRev) ? prev.data : null,
      error: null,
      loading: true,
      revision: prev.epoch === startedEpoch && (prev.revision === startedRev || keepPreviousOnRev) ? prev.revision : null,
      epoch: prev.epoch === startedEpoch && (prev.revision === startedRev || keepPreviousOnRev) ? prev.epoch : null,
    }));

    try {
      const data = await fnRef.current(ctrl.signal);
      if (
        !mountedRef.current ||
        ctrl.signal.aborted ||
        reqId !== reqIdRef.current ||
        store.getLoadEpoch() !== startedEpoch ||
        store.get().revision !== startedRev
      ) {
        return null;
      }
      setEntry({ data, error: null, loading: false, revision: startedRev, epoch: startedEpoch });
      return data;
    } catch (e) {
      if (
        !mountedRef.current ||
        ctrl.signal.aborted ||
        reqId !== reqIdRef.current ||
        store.getLoadEpoch() !== startedEpoch ||
        store.get().revision !== startedRev
      ) {
        return null;
      }
      const msg = e instanceof Error ? e.message : String(e);
      setEntry((prev) => ({
        data: prev.epoch === startedEpoch && keepPreviousOnRev ? prev.data : null,
        error: msg,
        loading: false,
        revision: prev.epoch === startedEpoch && keepPreviousOnRev ? prev.revision : null,
        epoch: prev.epoch === startedEpoch && keepPreviousOnRev ? prev.epoch : null,
      }));
      return null;
    }
  }, [keepPreviousOnRev]);

  // Abort & clear whenever the company/load epoch changes, or when revision changes without keepPreviousOnRev.
  useEffect(() => {
    setEntry((prev) => {
      if (prev.epoch !== null && prev.epoch !== currentEpoch) {
        reqIdRef.current += 1;
        abortRef.current?.abort();
        abortRef.current = null;
        return EMPTY_ENTRY;
      }
      if (!keepPreviousOnRev && prev.revision !== null && prev.revision !== currentRev) {
        reqIdRef.current += 1;
        abortRef.current?.abort();
        abortRef.current = null;
        return EMPTY_ENTRY;
      }
      return prev;
    });
  }, [currentEpoch, currentRev, keepPreviousOnRev]);

  useEffect(() => {
    if (!auto || !enabled) return;
    void run();
    return () => {
      abortRef.current?.abort();
    };
  }, [auto, enabled, currentEpoch, currentRev, run, ...deps]);

  const epochMatches = entry.epoch === currentEpoch;
  const revMatches = entry.revision === currentRev;
  const visibleData = entry.data !== null && epochMatches && (revMatches || keepPreviousOnRev) ? entry.data : null;
  const stale = visibleData !== null && !revMatches;

  return {
    data: visibleData,
    loading: entry.loading && (epochMatches || entry.epoch === null),
    stale,
    error: epochMatches || entry.epoch === null ? entry.error : null,
    revision: visibleData !== null ? entry.revision : null,
    epoch: visibleData !== null ? entry.epoch : null,
    run,
    clear,
  };
}
