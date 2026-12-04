// The opaque continuation of GET /v1/new. The query hash binds the cursor
// to a root and request; it is public and provides no authentication.
import { dayStart, type FeedCursor, inRange, keyRangeOf, type LivePack } from "@domains/feed";
import { DIGEST, sha256Digest } from "@domains/ghcr";
import { EPOCH_MS, secondsOf } from "@domains/ledger";
import { type Psl, scan } from "@domains/names";
import { MAX_TIME_FIRST_SEEN } from "@domains/pack";
import { type NewQuery, NewQueryError, parseNewParameters } from "./routes/new-query.ts";

// A 253-byte DNS key, two digests, two integers and the JSON field names
// fit within this unpadded base64url limit.
const MAX_CURSOR_CHARS = 576;
const MAX_UNTIL_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
const MAX_TIER_INDEX = 0xffff_fffe;

interface CursorPayload {
  readonly v: 1;
  readonly root: string;
  readonly q: string;
  // One exact anchor is sufficient: the parser resolves since against it.
  readonly untilMs: number;
  // The index of the pair's pack in the selected root's feed list.
  readonly tier: number;
  readonly after: readonly [firstSeen: number, key: string];
}

interface BoundNewQuery {
  readonly query: NewQuery;
  readonly after: FeedCursor | null;
  nextCursor(after: FeedCursor | null): string | null;
}

const badCursor = (): NewQueryError => new NewQueryError("bad-cursor", "The cursor does not match this root and query. Start the listing again.");

function base64url(text: string): string {
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function integerBetween(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isDomainKey(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const { fault, upper, dots } = scan(value);
  return fault === null && !upper && dots > 0 && !/^\d+\./.test(value);
}

function decodeCursor(token: string): CursorPayload {
  if (token.length > MAX_CURSOR_CHARS || !/^[A-Za-z0-9_-]+$/.test(token)) throw badCursor();
  let json: string;
  let decoded: unknown;
  try {
    json = atob(token.replaceAll("-", "+").replaceAll("_", "/"));
    decoded = JSON.parse(json);
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof DOMException && error.name === "InvalidCharacterError")) throw badCursor();
    throw error;
  }
  if (base64url(json) !== token || decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) throw badCursor();
  const { v, root, q, untilMs, tier, after } = decoded as Record<string, unknown>;
  if (
    v !== 1 ||
    typeof root !== "string" ||
    !/^[0-9a-f]{12}$/.test(root) ||
    typeof q !== "string" ||
    !/^[0-9a-f]{64}$/.test(q) ||
    !integerBetween(untilMs, EPOCH_MS + 1, MAX_UNTIL_MS) ||
    !integerBetween(tier, 0, MAX_TIER_INDEX) ||
    !Array.isArray(after) ||
    after.length !== 2 ||
    !integerBetween(after[0], 0, MAX_TIME_FIRST_SEEN) ||
    !isDomainKey(after[1])
  )
    throw badCursor();
  const payload: CursorPayload = { v, root, q, untilMs, tier, after: [after[0], after[1]] };
  // Exact canonical JSON rules out extra fields and duplicate names, which
  // JSON.parse otherwise accepts by discarding the earlier value.
  if (JSON.stringify(payload) !== json) throw badCursor();
  return payload;
}

async function queryHash(rootDigest: string, query: NewQuery): Promise<string> {
  const { window, windowMs, filter, sourceIds, order, limit, format } = query;
  const normalized = {
    root: rootDigest,
    kind: window.kind,
    suffix: window.suffix,
    under: window.under,
    sinceMs: windowMs.sinceMs,
    untilMs: windowMs.untilMs,
    basis: filter.basis === "seen" ? "any" : filter.basis,
    sourceIds,
    minConfidence: filter.minConfidence ?? null,
    suspect: filter.suspect,
    provisional: filter.provisional,
    order,
    limit,
    format,
  };
  return (await sha256Digest(new TextEncoder().encode(JSON.stringify(normalized)))).slice("sha256:".length);
}

function matchesPosition(pack: LivePack | undefined, after: FeedCursor): boolean {
  return (
    pack !== undefined &&
    pack.key_min !== null &&
    pack.key_max !== null &&
    after.key >= pack.key_min &&
    after.key <= pack.key_max &&
    after.firstSeen >= secondsOf(pack.span.start) &&
    after.firstSeen < secondsOf(pack.span.end)
  );
}

// Pass the selected root's validated feed list. Its stable indexes also
// cover a midnight hour outside the nominal plan whose day rows can overlap.
export async function bindNewQuery(request: Request, psl: Psl, nowMs: number, rootDigest: string, packs: readonly LivePack[]): Promise<BoundNewQuery> {
  if (!DIGEST.test(rootDigest)) throw new RangeError("Expected the full digest of the selected root.");
  const root = rootDigest.slice("sha256:".length, "sha256:".length + 12);
  const params = new URL(request.url).searchParams;
  const tokens = params.getAll("cursor");
  const cursor = tokens.length === 1 ? decodeCursor(tokens[0]) : null;
  if (cursor !== null) {
    if (cursor.root !== root) throw badCursor();
    if (!params.has("until")) {
      if (cursor.untilMs > nowMs) throw badCursor();
      params.set("until", new Date(cursor.untilMs).toISOString());
    }
  }
  let query: NewQuery;
  try {
    query = parseNewParameters(params, psl, nowMs);
  } catch (error) {
    if (cursor !== null && error instanceof NewQueryError && (error.reason === "bad-window" || error.reason === "window-too-large")) throw badCursor();
    throw error;
  }
  const q = await queryHash(rootDigest, query);
  const range = keyRangeOf(query.window);
  const validPair = ({ firstSeen, key }: FeedCursor): boolean =>
    integerBetween(firstSeen, 0, MAX_TIME_FIRST_SEEN) &&
    // Only the preceding day start can contribute a row before t0.
    (firstSeen >= query.window.t0 || firstSeen === dayStart(query.window.t0)) &&
    firstSeen < query.window.t1 &&
    isDomainKey(key) &&
    inRange(range, key);
  const after = cursor === null ? null : { firstSeen: cursor.after[0], key: cursor.after[1] };
  if (cursor !== null && after !== null) {
    if (cursor.untilMs !== query.windowMs.untilMs || cursor.q !== q || !validPair(after) || !matchesPosition(packs[cursor.tier], after)) throw badCursor();
  }
  return {
    query,
    after,
    nextCursor(next) {
      if (next === null) return null;
      const tier = packs.findIndex((pack) => matchesPosition(pack, next));
      if (tier < 0 || !validPair(next)) throw new RangeError("Expected a continuation pair from this query's feed packs.");
      const payload: CursorPayload = { v: 1, root, q, untilMs: query.windowMs.untilMs, tier, after: [next.firstSeen, next.key] };
      return base64url(JSON.stringify(payload));
    },
  };
}
