// The motionvideo.xyz catalog, read through the site's query endpoints
// (`/api/catalog/search`, `/api/catalog/videos/{slug}`, `/api/catalog/facets`,
// `/api/catalog/directories/search`). The site owns the filters and their
// meaning; this module only calls it. Request and response types, and the
// value lists below, are generated from the site's OpenAPI document into
// src/generated/site-api.ts (`pnpm api:generate`).

import { parseCacheControl, TtlLruCache } from "./cache.js";
import type {
  paths,
  SchemaDirectorySearchResult,
  SchemaFacets,
  SchemaInvalidParameter,
  SchemaVideoDetail,
  SchemaVideoNotFound,
  SchemaVideoSearchResult,
} from "./generated/site-api.js";

export {
  facetsDirectoriesSectionValues as DIRECTORY_SECTIONS,
  facetsMovesFamiliesIdValues as MOVE_FAMILIES,
  pathsApiCatalogDirectoriesSearchGetParametersQueryFilterValues as DIRECTORY_FILTERS,
  pathsApiCatalogDirectoriesSearchGetParametersQuerySortValues as DIRECTORY_SORTS,
  pathsApiCatalogSearchGetParametersQueryCategoryValues as MOTION_CATEGORIES,
  pathsApiCatalogSearchGetParametersQueryColorValues as COLOR_NAMES,
} from "./generated/site-api.js";

/** Public site. Point at a local dev server with MOTIONVIDEO_SITE_URL. */
export const SITE_URL = (
  process.env.MOTIONVIDEO_SITE_URL ?? "https://motionvideo.xyz"
).replace(/\/+$/u, "");

export const SEARCH_MAX_LIMIT = 50;
export const DIRECTORY_MAX_LIMIT = 100;

export type VideoSearchQuery = NonNullable<
  paths["/api/catalog/search"]["get"]["parameters"]["query"]
>;
export type DirectorySearchQuery =
  paths["/api/catalog/directories/search"]["get"]["parameters"]["query"];
export type VideoSearchResult = SchemaVideoSearchResult;
export type VideoDetail = SchemaVideoDetail;
export type VideoLookupResult =
  | { video: VideoDetail }
  | { notFound: SchemaVideoNotFound };
export type Facets = SchemaFacets;
export type DirectorySearchResult = SchemaDirectorySearchResult;

/**
 * A failed catalog call the model should read (the site is down, or it
 * rejected a filter), not a server fault.
 */
export class CatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogError";
  }
}

const unavailable = (path: string, reason: string) =>
  new CatalogError(
    `The motionvideo.xyz catalog is temporarily unavailable (${path}: ${reason}). Retry in a moment.`
  );

/** The site rejected a parameter: say which, and what it accepts. */
const rejected = ({ message, parameter, allowed }: SchemaInvalidParameter) =>
  new CatalogError(
    `motionvideo.xyz rejected ${parameter}: ${message}${allowed?.length ? ` Allowed: ${allowed.join(", ")}.` : ""}`
  );

/** Abandon a single call after this long. */
const FETCH_TIMEOUT_MS = 10 * 1000;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

const CACHE_BOUNDS = {
  maxFreshMs: 10 * MINUTE_MS,
  maxStaleMs: 24 * HOUR_MS,
} as const;

const NOT_FOUND_FRESH_MS = MINUTE_MS;

const videoSearchCache = new TtlLruCache<VideoSearchResult>({
  defaultFreshMs: 5 * MINUTE_MS,
  defaultStaleMs: HOUR_MS,
  maxEntries: 300,
});

const videoDetailCache = new TtlLruCache<VideoLookupResult>({
  defaultFreshMs: 5 * MINUTE_MS,
  defaultStaleMs: HOUR_MS,
  maxEntries: 500,
});

const directorySearchCache = new TtlLruCache<DirectorySearchResult>({
  defaultFreshMs: 5 * MINUTE_MS,
  defaultStaleMs: HOUR_MS,
  maxEntries: 200,
});

const FACETS_KEY = "/api/catalog/facets";
const facetsCache = new TtlLruCache<Facets>({
  defaultFreshMs: 10 * MINUTE_MS,
  defaultStaleMs: 24 * HOUR_MS,
  maxEntries: 1,
});

type QueryValue = string | number | readonly string[] | undefined;

/** Enum set filters whose order does not affect response payload ordering. */
const UNORDERED_ARRAY_PARAMS = new Set(["category", "color", "filter"]);

/**
 * Canonical query string: sorted keys, trimmed strings, and deduplicated/sorted
 * enum set lists (while preserving caller order for `model` and `creator`,
 * which the site echoes in `resolved`).
 */
const toSearchParams = (query: Record<string, QueryValue>) => {
  const params = new URLSearchParams();
  for (const key of Object.keys(query).toSorted()) {
    const value = query[key];
    if (Array.isArray(value)) {
      const items = UNORDERED_ARRAY_PARAMS.has(key)
        ? [...new Set(value)].toSorted()
        : value;
      if (items.length > 0) {
        params.set(key, items.join(","));
      }
    } else if (value !== undefined) {
      const trimmed = String(value).trim();
      if (trimmed !== "") {
        params.set(key, trimmed);
      }
    }
  }
  const text = params.toString();
  return text ? `?${text}` : "";
};

interface JsonResponse {
  body: unknown;
  freshMs?: number;
  staleMs?: number;
  status: 200 | 404;
}

/**
 * GET a catalog endpoint. 200 and 404 bodies come back to the caller; a 400
 * throws CatalogError, anything else throws unavailable CatalogError.
 */
const getJson = async (path: string, search = ""): Promise<JsonResponse> => {
  let response: Response;
  try {
    response = await fetch(`${SITE_URL}${path}${search}`, {
      headers: { accept: "application/json", "user-agent": "motionvideo-mcp" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    throw unavailable(
      path,
      error instanceof Error ? error.message : String(error)
    );
  }
  if (response.status === 400) {
    // SAFETY: the site answers 400 with the InvalidParameter body
    // documented in its OpenAPI document.
    throw rejected((await response.json()) as SchemaInvalidParameter);
  }
  if (response.status !== 200 && response.status !== 404) {
    throw unavailable(path, `HTTP ${response.status}`);
  }
  const { freshMs, staleMs } = parseCacheControl(
    response.headers.get("cache-control"),
    CACHE_BOUNDS
  );
  return {
    body: await response.json(),
    freshMs,
    staleMs,
    status: response.status,
  };
};

export const searchVideos = (
  query: VideoSearchQuery
): Promise<VideoSearchResult> => {
  const search = toSearchParams(query);
  return videoSearchCache.getOrLoad(search, async () => {
    const { body, freshMs, staleMs } = await getJson(
      "/api/catalog/search",
      search
    );
    // SAFETY: a 200 from /api/catalog/search is a VideoSearchResult (OpenAPI).
    return { freshMs, staleMs, value: body as VideoSearchResult };
  });
};

export const getVideo = (slug: string): Promise<VideoLookupResult> =>
  videoDetailCache.getOrLoad(slug, async () => {
    const { status, body, freshMs, staleMs } = await getJson(
      `/api/catalog/videos/${encodeURIComponent(slug)}`
    );
    if (status === 404) {
      // SAFETY: a 404 from /api/catalog/videos/{slug} is VideoNotFound (OpenAPI).
      const notFound = body as SchemaVideoNotFound;
      return {
        freshMs: NOT_FOUND_FRESH_MS,
        staleMs: 0,
        value: { notFound },
      };
    }
    // SAFETY: a 200 from /api/catalog/videos/{slug} is VideoDetail (OpenAPI).
    const video = body as VideoDetail;
    return {
      freshMs,
      staleMs,
      value: { video },
    };
  });

export const searchDirectory = (
  query: DirectorySearchQuery
): Promise<DirectorySearchResult> => {
  const search = toSearchParams(query);
  return directorySearchCache.getOrLoad(search, async () => {
    const { body, freshMs, staleMs } = await getJson(
      "/api/catalog/directories/search",
      search
    );
    // SAFETY: a 200 from the directory search is a DirectorySearchResult.
    return { freshMs, staleMs, value: body as DirectorySearchResult };
  });
};

/** Every filter value with its count; served from SWR cache when warm. */
export const loadFacets = (): Promise<Facets> =>
  facetsCache.getOrLoad(FACETS_KEY, async () => {
    const { body, freshMs, staleMs } = await getJson(FACETS_KEY);
    // SAFETY: a 200 from /api/catalog/facets is Facets (OpenAPI).
    return {
      freshMs: Math.max(freshMs ?? 0, 10 * MINUTE_MS),
      staleMs,
      value: body as Facets,
    };
  });

const runFacetsWarm = async (): Promise<void> => {
  try {
    await loadFacets();
  } catch {
    // Non-blocking warm-up; errors surface when a tool explicitly needs facets.
  }
};

/**
 * Trigger a non-blocking warm-up of facets and the keep-alive connection pool
 * to motionvideo.xyz. No-op when facets are already fresh or loading.
 */
export const warmFacets = (): void => {
  if (!facetsCache.isWarm(FACETS_KEY)) {
    void runFacetsWarm();
  }
};

/** Slugs starting with `prefix`, for argument completion; [] on failure. */
export const completeVideoSlug = async (prefix: string): Promise<string[]> => {
  const wanted = prefix.trim().toLowerCase();
  try {
    const { videos } = await searchVideos({
      limit: SEARCH_MAX_LIMIT,
      q: wanted.split("-")[0] || undefined,
    });
    const slugs: string[] = [];
    for (const video of videos) {
      if (video.slug.startsWith(wanted)) {
        slugs.push(video.slug);
      }
    }
    return slugs;
  } catch {
    return [];
  }
};

/** Clear all in-memory catalog caches (for tests and benchmarks). */
export const clearCatalogCaches = (): void => {
  videoSearchCache.clear();
  videoDetailCache.clear();
  directorySearchCache.clear();
  facetsCache.clear();
};
