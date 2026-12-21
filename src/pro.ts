// Pro access to the motionvideo.xyz Moves library.
//
// Pro tools need the user signed in with their motionvideo.xyz account
// (OAuth 2.1, `account` scope) and an active MotionVideo Pro or Business plan
// on it, or a Business seat. This module reads the site's `/api/mcp/moves`
// endpoints through `fetchSiteApi`, which forwards the verified access token;
// the site checks the plan and serves the copy-ready prompts. Keep the field
// names in sync with motionvideo.xyz/src/lib/moves.ts and the site's
// `/api/mcp/moves` routes.

import { z } from "zod";

import { createCoalescer, TtlLruCache } from "./cache.js";
import { MOVE_FAMILIES, SITE_URL } from "./catalog.js";
import { fetchSiteApi } from "./site-api.js";

const MOVES_PATH = "/api/mcp/moves";

/** A successful list response is served this long per user before refetching. */
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHED_USERS = 500;
const MAX_CACHED_SINGLE_MOVES = 500;

export type MoveFamily = (typeof MOVE_FAMILIES)[number];

export const proMoveSchema = z.object({
  aka: z.array(z.string()),
  family: z.enum(MOVE_FAMILIES),
  goodFor: z.array(z.string()),
  name: z.string(),
  parameters: z.array(z.string()),
  prompt: z.string(),
  slug: z.string(),
  summary: z.string(),
});

export type ProMove = z.infer<typeof proMoveSchema>;

const movesResponseSchema = z.object({ moves: z.array(proMoveSchema) });
const moveResponseSchema = z.object({ move: proMoveSchema });

/** A move's page on the site: `/moves/<family>/<slug>`. */
export const movePageUrl = (move: Pick<ProMove, "family" | "slug">): string =>
  `https://motionvideo.xyz/moves/${move.family}/${move.slug}`;

/** The signed-in caller, from the verified OAuth access token. */
export interface ProCaller {
  /** Access token the MCP server verified; forwarded to the site unchanged. */
  accessToken: string;
  /** Aborted when the MCP client cancels the call or disconnects. */
  signal: AbortSignal;
  /** Better Auth user id; keys the moves cache. */
  userId: string;
}

export type ProResult<T> = { data: T } | { error: string };

export interface MoveSummary {
  aka: string[];
  family: MoveFamily;
  goodFor: string[];
  name: string;
  pageUrl: string;
  slug: string;
  summary: string;
}

export interface IndexedMove {
  haystack: string;
  line: string;
  move: ProMove;
  summary: MoveSummary;
}

export interface ProMovesIndex {
  byFamily: Map<MoveFamily, IndexedMove[]>;
  bySlug: Map<string, ProMove>;
  moves: IndexedMove[];
}

const buildMovesIndex = (moves: ProMove[]): ProMovesIndex => {
  const bySlug = new Map<string, ProMove>();
  const byFamily = new Map<MoveFamily, IndexedMove[]>();
  const indexed: IndexedMove[] = [];

  for (const move of moves) {
    bySlug.set(move.slug, move);
    const pageUrl = movePageUrl(move);
    const entry: IndexedMove = {
      haystack: [move.name, move.summary, ...move.aka, ...move.goodFor]
        .join("\0")
        .toLowerCase(),
      line: `- ${move.name} [${move.family}] (${move.slug}) — ${move.summary}`,
      move,
      summary: {
        aka: move.aka,
        family: move.family,
        goodFor: move.goodFor,
        name: move.name,
        pageUrl,
        slug: move.slug,
        summary: move.summary,
      },
    };
    indexed.push(entry);
    const familyList = byFamily.get(move.family);
    if (familyList) {
      familyList.push(entry);
    } else {
      byFamily.set(move.family, [entry]);
    }
  }

  return { byFamily, bySlug, moves: indexed };
};

/** Pre-indexed moves lists keyed by user id: access depends on that user's plan. */
const indexCache = new TtlLruCache<ProMovesIndex>({
  defaultFreshMs: CACHE_TTL_MS,
  defaultStaleMs: 0,
  maxEntries: MAX_CACHED_USERS,
  staleIfError: false,
});

/** Single-move lookups cached per user when `get-move-prompt` runs before `search-moves`. */
const singleMoveCache = new TtlLruCache<ProMove | undefined>({
  defaultFreshMs: CACHE_TTL_MS,
  defaultStaleMs: 0,
  maxEntries: MAX_CACHED_SINGLE_MOVES,
  staleIfError: false,
});

const listCoalescer = createCoalescer<ProResult<ProMovesIndex>>();
const singleCoalescer = createCoalescer<ProResult<ProMove | undefined>>();

const CANCELLED_RESULT = { error: "The request was cancelled." } as const;

/** Pre-indexed moves list, cached per user for 10 minutes with in-flight coalescing. */
export const loadProMovesIndex = async ({
  accessToken,
  signal,
  userId,
}: ProCaller): Promise<ProResult<ProMovesIndex>> => {
  const cached = indexCache.getFresh(userId);
  if (cached) {
    return { data: cached };
  }

  try {
    return await listCoalescer.run(
      userId,
      async () => {
        // Decouple shared upstream fetch from a single caller's signal so
        // cancelling one caller does not abort sibling coalesced callers.
        const controller = new AbortController();
        const result = await fetchSiteApi(MOVES_PATH, {
          accessToken,
          signal: controller.signal,
        });
        if ("error" in result) {
          return { error: result.error };
        }
        const parsed = movesResponseSchema.safeParse(result.body);
        if (!parsed.success) {
          return {
            error: `${SITE_URL} returned moves in an unexpected shape.`,
          };
        }
        const index = buildMovesIndex(parsed.data.moves);
        indexCache.set(userId, index, CACHE_TTL_MS, 0);
        return { data: index };
      },
      signal
    );
  } catch {
    return CANCELLED_RESULT;
  }
};

/** Every move with its prompt, cached per user for 10 minutes. */
export const loadProMoves = async (
  caller: ProCaller
): Promise<ProResult<ProMove[]>> => {
  const result = await loadProMovesIndex(caller);
  if ("error" in result) {
    return result;
  }
  return { data: result.data.moves.map((entry) => entry.move) };
};

/**
 * One move with its prompt; `undefined` data for an unknown slug.
 * Served in O(1) from the user's cached moves index when warm.
 */
export const loadProMove = async (
  { accessToken, signal, userId }: ProCaller,
  slug: string
): Promise<ProResult<ProMove | undefined>> => {
  const cachedIndex = indexCache.getFresh(userId);
  if (cachedIndex) {
    return { data: cachedIndex.bySlug.get(slug) };
  }

  const singleKey = `${userId}\0${slug}`;
  const cachedSingle = singleMoveCache.getFresh(singleKey);
  if (cachedSingle !== undefined) {
    return { data: cachedSingle };
  }

  try {
    return await singleCoalescer.run(
      singleKey,
      async () => {
        const controller = new AbortController();
        const result = await fetchSiteApi(
          `${MOVES_PATH}/${encodeURIComponent(slug)}`,
          { accessToken, signal: controller.signal }
        );
        if ("error" in result) {
          return result.status === 404
            ? { data: undefined }
            : { error: result.error };
        }
        const parsed = moveResponseSchema.safeParse(result.body);
        if (!parsed.success) {
          return {
            error: `${SITE_URL} returned the move in an unexpected shape.`,
          };
        }
        singleMoveCache.set(singleKey, parsed.data.move, CACHE_TTL_MS, 0);
        return { data: parsed.data.move };
      },
      signal
    );
  } catch {
    return CANCELLED_RESULT;
  }
};

export interface MoveSearchInput {
  query?: string;
  family?: MoveFamily;
  limit?: number;
}

export const MOVES_MAX_LIMIT = 30;

/** Zero-allocation case-insensitive search over a pre-indexed moves list. */
export const searchIndexedMoves = (
  index: ProMovesIndex,
  { query, family, limit = 12 }: MoveSearchInput
) => {
  const pool = family ? (index.byFamily.get(family) ?? []) : index.moves;
  const needle = query?.trim().toLowerCase();
  if (!needle) {
    return { entries: pool.slice(0, limit), total: pool.length };
  }
  const entries: IndexedMove[] = [];
  let total = 0;
  for (const entry of pool) {
    if (entry.haystack.includes(needle)) {
      total += 1;
      if (entries.length < limit) {
        entries.push(entry);
      }
    }
  }
  return { entries, total };
};

/** Case-insensitive match on name, aka, summary, and good-for tags. */
export const searchMoves = (moves: ProMove[], input: MoveSearchInput) => {
  const { entries, total } = searchIndexedMoves(buildMovesIndex(moves), input);
  return { moves: entries.map((entry) => entry.move), total };
};
