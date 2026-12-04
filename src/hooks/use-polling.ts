import { useCallback, useEffect, useRef, useState } from "react";

import { useReload } from "@/hooks/use-reload";
import { useTabActive } from "@/hooks/use-tab-active";
import { errorMessage } from "@/lib/credentials";

export const REFRESH_MS = 10_000;

interface PollingState<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  /** When `data` was last fetched successfully. */
  updatedAt: Date | null;
  refresh: () => void;
}

/**
 * Calls `fetcher` now, whenever `deps` change, and every `intervalMs`.
 * Keeps the last good data visible while a refresh is in flight or fails.
 * Pauses while its tab is in the background, and refreshes on return if the
 * data is older than one interval. Also refreshes on ⌘R / Ctrl+R.
 */
export function usePolling<T>(
  fetcher: () => Promise<T>,
  deps: unknown[],
  intervalMs = REFRESH_MS,
): PollingState<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  // Ignore responses from requests superseded by a newer one.
  const requestId = useRef(0);
  const lastRun = useRef(0);
  const active = useTabActive();
  const activeRef = useRef(active);
  activeRef.current = active;

  const run = useCallback(async () => {
    const id = ++requestId.current;
    lastRun.current = Date.now();
    setLoading(true);
    try {
      const result = await fetcherRef.current();
      if (id !== requestId.current) return;
      setData(result);
      setError(null);
      setUpdatedAt(new Date());
    } catch (err) {
      if (id !== requestId.current) return;
      setError(errorMessage(err));
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setData(undefined);
    run();
    const timer = window.setInterval(() => activeRef.current && run(), intervalMs);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, intervalMs, run]);

  useReload(run);

  // Back in view: catch up if a refresh was skipped.
  useEffect(() => {
    if (active && Date.now() - lastRun.current >= intervalMs) run();
  }, [active, intervalMs, run]);

  return { data, error, loading, updatedAt, refresh: run };
}
