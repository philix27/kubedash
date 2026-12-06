import { useCallback, useEffect, useRef, useState } from "react";

import { useReload } from "@/hooks/use-reload";
import { useTabActive } from "@/hooks/use-tab-active";
import { cachedFetch, peekCache } from "@/lib/cache";
import { onResourcesChanged } from "@/lib/cluster";
import { errorMessage } from "@/lib/credentials";

export const REFRESH_MS = 10_000;

interface PollingState<T> {
  data: T | undefined;
  error: string | null;
  /** No data yet and a request is on its way. Background refreshes don't count. */
  loading: boolean;
  /** Fetches now, past the cache. */
  refresh: () => void;
}

/**
 * Calls `fetcher` now, whenever `deps` change, and every `intervalMs`.
 * Keeps the last good data visible while a refresh is in flight or fails.
 * A refresh that brings back the same data (the very same value) causes no
 * re-render.
 * Pauses while its tab is in the background or the window is hidden, and
 * refreshes on return if the data is older than one interval. Also refreshes
 * on ⌘R / Ctrl+R.
 *
 * With a `cacheKey` the result goes through the client cache: the last copy
 * is shown at once when the view opens, every view with the same key shares
 * one request per interval, and a copy another view just fetched is reused.
 * ⌘R and `refresh()` always ask the cluster. `fetcher` is told whether the
 * call is such a forced one, for fetchers that use the cache themselves.
 * A key of a resource list also refreshes the moment the cluster reports a
 * change to that list.
 */
export function usePolling<T>(
  fetcher: (force: boolean) => Promise<T>,
  deps: unknown[],
  intervalMs = REFRESH_MS,
  cacheKey?: string,
): PollingState<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Whether data is on screen, so a background refresh doesn't flip `loading`.
  const hasData = useRef(false);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const keyRef = useRef(cacheKey);
  keyRef.current = cacheKey;
  // Ignore responses from requests superseded by a newer one.
  const requestId = useRef(0);
  const lastRun = useRef(0);
  const active = useTabActive();
  const activeRef = useRef(active);
  activeRef.current = active;

  const run = useCallback(
    async (force: boolean) => {
      const id = ++requestId.current;
      lastRun.current = Date.now();
      if (!hasData.current) setLoading(true);
      try {
        const key = keyRef.current;
        const result = key
          ? // Half an interval: a copy a neighbouring view fetched for this same tick is reused.
            await cachedFetch(key, () => fetcherRef.current(force), force ? 0 : intervalMs / 2)
          : await fetcherRef.current(force);
        if (id !== requestId.current) return;
        hasData.current = true;
        setData(result);
        setError(null);
      } catch (err) {
        if (id !== requestId.current) return;
        setError(errorMessage(err));
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    },
    [intervalMs],
  );

  useEffect(() => {
    // Show the last copy straight away; `run` replaces it if it is too old.
    const cached = cacheKey ? peekCache<T>(cacheKey) : undefined;
    hasData.current = cached !== undefined;
    setData(cached?.value);
    run(false);

    // The next refresh is due one interval after the data arrived (or after
    // the last attempt), so views sharing a key stay in step with each other.
    let timer: number;
    let stopped = false;
    const schedule = () => {
      if (stopped) return;
      const at = (cacheKey && peekCache(cacheKey)?.at) || 0;
      const due = Math.max(at, lastRun.current) + intervalMs - Date.now();
      timer = window.setTimeout(
        () => {
          if (activeRef.current && !document.hidden) run(false).finally(schedule);
          else schedule();
        },
        Math.min(intervalMs, Math.max(1_000, due)),
      );
    };
    schedule();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, intervalMs, cacheKey, run]);

  const refresh = useCallback(() => run(true), [run]);
  useReload(refresh);

  // The cluster reported a change to this list: show it now, or on return
  // if this view is in the background.
  const missed = useRef(false);
  useEffect(() => {
    if (!cacheKey) return;
    return onResourcesChanged(cacheKey, () => {
      if (activeRef.current && !document.hidden) run(true);
      else missed.current = true;
    });
  }, [cacheKey, run]);

  // Back in view (tab or window): catch up if a refresh was skipped.
  useEffect(() => {
    const catchUp = () => {
      if (!activeRef.current || document.hidden) return;
      if (missed.current) {
        missed.current = false;
        run(true);
      } else if (Date.now() - lastRun.current >= intervalMs) run(false);
    };
    catchUp();
    document.addEventListener("visibilitychange", catchUp);
    return () => document.removeEventListener("visibilitychange", catchUp);
  }, [active, intervalMs, run]);

  return { data, error, loading, refresh };
}
