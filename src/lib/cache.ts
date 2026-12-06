// A small in-memory cache for read requests to the cluster. It does three
// things: views asking for the same data share one request, a view that
// opens shows the last copy at once instead of a spinner, and a copy that is
// fresh enough is reused instead of fetched again.
//
// Nothing is written to disk, and the cache is emptied when the connection
// changes.

interface Entry {
  value: unknown;
  /** When the value arrived (ms since epoch). */
  at: number;
}

/** Copies nobody refreshed for this long are dropped. */
const EVICT_AFTER_MS = 5 * 60_000;

const entries = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();
// Bumped when the cache is cleared, so an answer still on its way from the
// previous connection is not stored.
let generation = 0;

/** The cached copy for `key`, however old. */
export function peekCache<T>(key: string): { value: T; at: number } | undefined {
  return entries.get(key) as { value: T; at: number } | undefined;
}

/**
 * Returns the copy for `key` if it is younger than `maxAgeMs`, and fetches
 * otherwise. Callers asking for the same key while a request is on its way
 * share that request. `maxAgeMs` 0 always fetches.
 */
export function cachedFetch<T>(key: string, fetcher: () => Promise<T>, maxAgeMs: number): Promise<T> {
  const entry = entries.get(key);
  if (entry && maxAgeMs > 0 && Date.now() - entry.at < maxAgeMs) return Promise.resolve(entry.value as T);

  const running = inflight.get(key);
  if (running) return running as Promise<T>;

  const startedIn = generation;
  const request = fetcher()
    .then((value) => {
      if (startedIn === generation) {
        const now = Date.now();
        entries.set(key, { value, at: now });
        for (const [k, e] of entries) if (now - e.at > EVICT_AFTER_MS) entries.delete(k);
      }
      return value;
    })
    .finally(() => {
      if (inflight.get(key) === request) inflight.delete(key);
    });
  inflight.set(key, request);
  return request;
}

/** Forgets everything, e.g. when connecting to another cluster. */
export function clearCache() {
  generation++;
  entries.clear();
  inflight.clear();
}
