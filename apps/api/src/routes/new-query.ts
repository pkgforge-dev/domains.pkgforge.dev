// The request parameters of GET /v1/new (docs/architecture.md section 7.3).
// The caller supplies the PSL of the selected root and one request clock.
import {
  BASIS_FILTERS,
  checkFilter,
  DEFAULT_LIMIT,
  FEED_ORDERS,
  type FeedFilter,
  type FeedOrder,
  HOUR_SECONDS,
  MAX_LIMIT,
  PROVISIONAL_FILTERS,
  SUSPECT_FILTERS,
  type WindowQuery,
} from "@domains/feed";
import { MAX_SOURCE_ID, SOURCE_ID } from "@domains/ghcr";
import { DAY_SECONDS, EPOCH_MS, LedgerError, secondsOf } from "@domains/ledger";
import { checkLabels, isListedPublicSuffix, NameError, type Psl, scan, toAscii } from "@domains/names";

const PARAMETERS = new Set(["since", "until", "kind", "suffix", "under", "basis", "source", "min_confidence", "suspect", "provisional", "order", "limit", "cursor", "format"]);
const KINDS = ["registrable", "fqdn"] as const;
const FORMATS = ["json", "ndjson", "csv", "txt"] as const;
const HOURS = new Map([
  ["1h", HOUR_SECONDS],
  ["6h", 6 * HOUR_SECONDS],
  ["12h", 12 * HOUR_SECONDS],
]);
const MAX_WINDOW_MS = 31 * DAY_SECONDS * 1000;
const DEFAULT_FILTER = checkFilter();

type QueryReason = "bad-parameter" | "bad-window" | "window-too-large" | "unknown-suffix" | "bad-cursor" | "not-implemented";

export class NewQueryError extends Error {
  readonly reason: QueryReason;
  readonly status: 400 | 501;

  constructor(reason: QueryReason, message: string) {
    super(message);
    this.name = "NewQueryError";
    this.reason = reason;
    this.status = reason === "not-implemented" ? 501 : 400;
  }
}

interface WindowBounds {
  readonly sinceMs: number;
  readonly untilMs: number;
}

export interface NewQuery {
  readonly window: WindowQuery & { readonly kind: "registrable" };
  // The exact half-open UTC window as Unix milliseconds, for cursor binding.
  readonly windowMs: WindowBounds;
  readonly filter: Omit<FeedFilter, "sources">;
  // IDs become source bits against the selected root's source registry.
  readonly sourceIds: readonly string[];
  readonly order: FeedOrder;
  readonly limit: number;
  readonly format: (typeof FORMATS)[number];
  readonly cursor: string | null;
}

function oneOf<T extends string>(params: URLSearchParams, name: string, allowed: readonly T[], fallback: T): T {
  const value = params.get(name);
  if (value === null) return fallback;
  const match = allowed.find((option) => option === value);
  if (match === undefined) throw new NewQueryError("bad-parameter", `${name} must be one of ${allowed.join(", ")}.`);
  return match;
}

function boundedInteger(value: string, name: string, max: number): number {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(n) || n < 1 || n > max) throw new NewQueryError("bad-parameter", `${name} must be an integer from 1 to ${max}.`);
  return n;
}

function millisecondsOf(value: string, name: "since" | "until"): number {
  try {
    secondsOf(value);
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    throw new NewQueryError("bad-window", `${name} must be a valid ISO 8601 UTC date or time on or after 2026-01-01.`);
  }
  // The ledger validates the calendar and UTC spelling. Keep the fraction
  // here so the window cap is checked before conversion to stored seconds.
  return Date.parse(value);
}

function resolveBounds(since: string, until: string | null, nowMs: number): WindowBounds {
  const untilMs = until === null ? nowMs : millisecondsOf(until, "until");
  const days = /^(\d+)d$/.exec(since);
  const duration = days === null ? HOURS.get(since) : Number(days[1]) * DAY_SECONDS;
  if (duration === 0) throw new NewQueryError("bad-window", "since must specify at least one day or a supported hour window.");
  const sinceMs = duration === undefined ? millisecondsOf(since, "since") : untilMs - duration * 1000;
  if (untilMs - sinceMs > MAX_WINDOW_MS) throw new NewQueryError("window-too-large", "The window may span at most 31 days.");
  if (!Number.isSafeInteger(sinceMs) || !Number.isSafeInteger(untilMs) || sinceMs < EPOCH_MS || sinceMs >= untilMs)
    throw new NewQueryError("bad-window", "since must precede until, and the window must start on or after 2026-01-01.");
  return { sinceMs, untilMs };
}

function nameOf(value: string, name: "suffix" | "under"): string {
  const bare = value.endsWith(".") ? value.slice(0, -1) : value;
  const ascii = scan(bare).fault === null ? bare.toLowerCase() : toAscii(bare);
  const invalid = () => new NewQueryError(name === "suffix" ? "unknown-suffix" : "bad-parameter", `${name} must be a valid DNS name.`);
  if (ascii === null) throw invalid();
  try {
    if (!checkLabels(ascii).numericTld) return ascii;
  } catch (error) {
    if (!(error instanceof NameError)) throw error;
  }
  throw invalid();
}

export function parseNewQuery(request: Request, psl: Psl, nowMs: number): NewQuery {
  return parseNewParameters(new URL(request.url).searchParams, psl, nowMs);
}

export function parseNewParameters(params: URLSearchParams, psl: Psl, nowMs: number): NewQuery {
  const seen = new Set<string>();
  for (const name of params.keys()) {
    if (!PARAMETERS.has(name)) throw new NewQueryError("bad-parameter", "The request contains an unknown parameter.");
    if (name !== "source" && seen.has(name)) throw new NewQueryError("bad-parameter", `${name} can only be supplied once.`);
    seen.add(name);
  }

  const kind = oneOf(params, "kind", KINDS, "registrable");
  if (kind === "fqdn") throw new NewQueryError("not-implemented", "kind=fqdn is not available yet.");
  const windowMs = resolveBounds(params.get("since") ?? "1d", params.get("until"), nowMs);
  // Feed row intervals begin and end at whole seconds. Rounding outward
  // preserves their overlap with the exact half-open query window.
  const t0 = Math.floor((windowMs.sinceMs - EPOCH_MS) / 1000);
  const t1 = Math.ceil((windowMs.untilMs - EPOCH_MS) / 1000);
  const suffixValue = params.get("suffix");
  const suffix = suffixValue === null ? null : nameOf(suffixValue.replace(/^\./, ""), "suffix");
  if (suffix !== null && !isListedPublicSuffix(suffix, psl)) throw new NewQueryError("unknown-suffix", "suffix must be an ICANN public suffix in the selected list.");
  const underValue = params.get("under");
  const under = underValue === null ? null : nameOf(underValue, "under");

  const sourceIds = [...new Set(params.getAll("source").flatMap((value) => value.split(",")))].sort();
  if (sourceIds.some((id) => id.length > MAX_SOURCE_ID || !SOURCE_ID.test(id))) throw new NewQueryError("bad-parameter", "source must contain one or more valid source IDs.");
  const minConfidence = params.get("min_confidence");
  const limit = params.get("limit");
  const cursor = params.get("cursor");
  if (cursor === "") throw new NewQueryError("bad-cursor", "cursor must be a value returned by this route.");
  return {
    window: { t0, t1, kind, suffix, under },
    windowMs,
    filter: {
      basis: oneOf(params, "basis", BASIS_FILTERS, DEFAULT_FILTER.basis),
      suspect: oneOf(params, "suspect", SUSPECT_FILTERS, DEFAULT_FILTER.suspect),
      provisional: oneOf(params, "provisional", PROVISIONAL_FILTERS, DEFAULT_FILTER.provisional),
      minConfidence: minConfidence === null ? undefined : boundedInteger(minConfidence, "min_confidence", 10),
    },
    sourceIds,
    order: oneOf(params, "order", FEED_ORDERS, "first_seen.desc"),
    limit: limit === null ? DEFAULT_LIMIT : boundedInteger(limit, "limit", MAX_LIMIT),
    format: oneOf(params, "format", FORMATS, "json"),
    cursor,
  };
}
