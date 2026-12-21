// Bounded in-memory LRU cache with stale-while-revalidate (SWR), stale-if-error,
// Cache-Control parsing, and in-flight request coalescing.

import { once } from "node:events";

export interface CacheLoadResult<V> {
  freshMs?: number;
  staleMs?: number;
  value: V;
}

export interface CacheOptions {
  /** Freshness window when the loader doesn't supply one. */
  defaultFreshMs: number;
  /** Additional window after expiry during which stale data is served while refreshing. */
  defaultStaleMs: number;
  /** Maximum entries retained before evicting the least recently used. */
  maxEntries: number;
  /** Serve an expired entry if the upstream refresh fails (default true). */
  staleIfError?: boolean;
}

export interface ParsedCacheControl {
  freshMs?: number;
  staleMs?: number;
}

interface CacheEntry<V> {
  freshUntil: number;
  staleUntil: number;
  value: V;
}

const MAX_AGE_RE = /(?:^|,)\s*max-age=(?<seconds>\d+)/iu;
const SWR_RE = /(?:^|,)\s*stale-while-revalidate=(?<seconds>\d+)/iu;
const NO_STORE_RE = /(?:^|,)\s*(?:no-store|no-cache)(?:\s*,|$)/iu;

/**
 * Extract `max-age` and `stale-while-revalidate` durations (in ms) from an HTTP
 * `Cache-Control` header, clamped to optional bounds.
 */
export const parseCacheControl = (
  header: string | null,
  bounds?: { maxFreshMs?: number; maxStaleMs?: number }
): ParsedCacheControl => {
  if (!header) {
    return {};
  }
  if (NO_STORE_RE.test(header)) {
    return { freshMs: 0, staleMs: 0 };
  }
  const maxAgeMatch = MAX_AGE_RE.exec(header);
  const swrMatch = SWR_RE.exec(header);
  let freshMs = maxAgeMatch?.groups?.seconds
    ? Number(maxAgeMatch.groups.seconds) * 1000
    : undefined;
  let staleMs = swrMatch?.groups?.seconds
    ? Number(swrMatch.groups.seconds) * 1000
    : undefined;
  if (freshMs !== undefined && bounds?.maxFreshMs !== undefined) {
    freshMs = Math.min(freshMs, bounds.maxFreshMs);
  }
  if (staleMs !== undefined && bounds?.maxStaleMs !== undefined) {
    staleMs = Math.min(staleMs, bounds.maxStaleMs);
  }
  return { freshMs, staleMs };
};

const toAbortError = (signal: AbortSignal): Error =>
  signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted.", "AbortError");

/** Wait for `promise`, or reject with `signal.reason` if `signal` aborts first. */
export const raceWithAbort = async <T>(
  promise: Promise<T>,
  signal: AbortSignal
): Promise<T> => {
  if (signal.aborted) {
    throw toAbortError(signal);
  }
  const cleanup = new AbortController();
  const waitForAbort = async (): Promise<never> => {
    try {
      await once(signal, "abort", { signal: cleanup.signal });
    } catch {
      // Listener cleaned up after `promise` won the race.
      await promise;
      throw toAbortError(signal);
    }
    throw toAbortError(signal);
  };
  try {
    return await Promise.race([promise, waitForAbort()]);
  } finally {
    cleanup.abort();
  }
};

export interface Coalescer<V> {
  run: (
    key: string,
    loader: () => Promise<V>,
    signal?: AbortSignal
  ) => Promise<V>;
}

/**
 * Coalesce concurrent identical calls without retaining any data once settled.
 * Individual callers can still cancel via their own `AbortSignal` without
 * aborting sibling callers.
 */
export const createCoalescer = <V>(): Coalescer<V> => {
  const inFlight = new Map<string, Promise<V>>();

  const runShared = async (
    key: string,
    loader: () => Promise<V>
  ): Promise<V> => {
    try {
      return await loader();
    } finally {
      inFlight.delete(key);
    }
  };

  return {
    run: (key, loader, signal) => {
      let pending = inFlight.get(key);
      if (!pending) {
        pending = runShared(key, loader);
        inFlight.set(key, pending);
      }
      return signal ? raceWithAbort(pending, signal) : pending;
    },
  };
};

export class TtlLruCache<V> {
  readonly #entries = new Map<string, CacheEntry<V>>();
  readonly #inFlight = new Map<string, Promise<V>>();
  readonly #defaultFreshMs: number;
  readonly #defaultStaleMs: number;
  readonly #maxEntries: number;
  readonly #staleIfError: boolean;

  constructor(options: CacheOptions) {
    this.#defaultFreshMs = options.defaultFreshMs;
    this.#defaultStaleMs = options.defaultStaleMs;
    this.#maxEntries = options.maxEntries;
    this.#staleIfError = options.staleIfError ?? true;
  }

  get size(): number {
    return this.#entries.size;
  }

  /** Return a fresh entry (updating LRU recency), or undefined. */
  getFresh(key: string, now = Date.now()): V | undefined {
    const entry = this.#entries.get(key);
    if (!entry || entry.freshUntil <= now) {
      return undefined;
    }
    this.#touch(key, entry);
    return entry.value;
  }

  /** Whether a fresh entry exists or a refresh is already running. */
  isWarm(key: string, now = Date.now()): boolean {
    if (this.#inFlight.has(key)) {
      return true;
    }
    const entry = this.#entries.get(key);
    return entry !== undefined && entry.freshUntil > now;
  }

  set(
    key: string,
    value: V,
    freshMs = this.#defaultFreshMs,
    staleMs = this.#defaultStaleMs,
    now = Date.now()
  ): void {
    if (freshMs <= 0 && staleMs <= 0) {
      return;
    }
    const freshUntil = now + Math.max(0, freshMs);
    const staleUntil = freshUntil + Math.max(0, staleMs);
    this.#entries.delete(key);
    this.#entries.set(key, { freshUntil, staleUntil, value });
    this.#evictOverflow();
  }

  /**
   * Serve fresh cache immediately, serve stale cache immediately while
   * refreshing in the background, or coalesce concurrent cold fetches into one.
   */
  async getOrLoad(
    key: string,
    loader: () => Promise<CacheLoadResult<V>>
  ): Promise<V> {
    const now = Date.now();
    const entry = this.#entries.get(key);

    if (entry && entry.freshUntil > now) {
      this.#touch(key, entry);
      return entry.value;
    }

    if (entry && entry.staleUntil > now) {
      this.#touch(key, entry);
      if (!this.#inFlight.has(key)) {
        void this.#refreshInBackground(key, loader);
      }
      return entry.value;
    }

    try {
      return await this.#refresh(key, loader);
    } catch (error) {
      if (this.#staleIfError && entry) {
        return entry.value;
      }
      throw error;
    }
  }

  clear(): void {
    this.#entries.clear();
    this.#inFlight.clear();
  }

  #touch(key: string, entry: CacheEntry<V>): void {
    this.#entries.delete(key);
    this.#entries.set(key, entry);
  }

  #evictOverflow(): void {
    while (this.#entries.size > this.#maxEntries) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.#entries.delete(oldestKey);
    }
  }

  async #refreshInBackground(
    key: string,
    loader: () => Promise<CacheLoadResult<V>>
  ): Promise<void> {
    try {
      await this.#refresh(key, loader);
    } catch {
      // Stale entry remains served until a later refresh succeeds.
    }
  }

  async #runRefresh(
    key: string,
    loader: () => Promise<CacheLoadResult<V>>
  ): Promise<V> {
    try {
      const result = await loader();
      this.set(key, result.value, result.freshMs, result.staleMs);
      return result.value;
    } finally {
      this.#inFlight.delete(key);
    }
  }

  #refresh(key: string, loader: () => Promise<CacheLoadResult<V>>): Promise<V> {
    const existing = this.#inFlight.get(key);
    if (existing) {
      return existing;
    }
    const pending = this.#runRefresh(key, loader);
    this.#inFlight.set(key, pending);
    return pending;
  }
}
