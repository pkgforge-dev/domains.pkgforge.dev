// Offline DOM-032 seam. The caller supplies verified verdict-input lineage.
// The observation scope is the verdict's input, never the live root's ledger.
import type { PackRead, ReadTier } from "@domains/core";
import {
  confidenceOf,
  dayStart,
  DEFAULT_LIMIT,
  DEFAULT_MAX_BLOCKS,
  describeRow,
  type FeedCursor,
  FeedError,
  type FeedFilter,
  type FeedOrder,
  HOUR_SECONDS,
  MAX_LIMIT,
  planWindow,
  readFeed,
  rowPrecision,
  sourceTable,
  type SourceTable,
  type Window,
  type WindowQuery,
} from "@domains/feed";
import { GhcrError, type GhcrReader } from "@domains/ghcr";
import { DAY_SECONDS, firstSeen, isoOf, lastSeen, LedgerError } from "@domains/ledger";
import { fromKey } from "@domains/names";
import { BASIS, type BlockEntry, DOMAINS_CODEC, type DomainRecord, FEED_CODEC, FEED_PROVISIONAL, FEED_TIME_CODEC, type FeedRecord, PackError, type PackReader, type PackRecord } from "@domains/pack";
import { checkSourcesLayer, type PackEntry, RootError } from "@domains/root";
import type { ApiCache } from "./cache.ts";
import { ImmutableError, keepImmutable, readImmutable } from "./ghcr.ts";
import { openPack } from "./pack.ts";
import { type LoadedRoot, ROOT_REPO } from "./root.ts";

const MAX_PACKS = 60;
const MAX_SOURCES_BYTES = 1024 * 1024;

// Keyed by the immutable feed manifest from root.json. The binding producer
// verifies that this single domains artifact holds the exact admissible input
// used by the hour/day verdict. Matching spans or row fields do not prove it.
export type VerdictInputs = ReadonlyMap<string, PackEntry>;

interface EvidenceReadOptions {
  readonly g: GhcrReader;
  readonly cache: ApiCache;
  readonly root: LoadedRoot;
  readonly inputs: VerdictInputs;
  readonly order?: FeedOrder;
  readonly limit?: number;
  readonly after?: FeedCursor | null;
  readonly filter?: FeedFilter;
  readonly maxPacks?: number;
  readonly maxBlocks?: number;
}

interface RegistrationEvidence {
  readonly basis: "zone" | "rdap" | "nrd-ct+rdap";
  readonly source: string;
  readonly confidence?: number;
}

interface VerdictRow {
  readonly domain: string;
  readonly first_seen: string;
  readonly first_seen_precision: "day" | "second";
  readonly flags: readonly string[];
  readonly basis: readonly string[];
  readonly registered_evidence: readonly RegistrationEvidence[];
  readonly observations: {
    readonly scope: "verdict-input";
    readonly span: PackEntry["span"];
    readonly last_seen: string;
    readonly sources: Readonly<Record<string, { readonly kind: string; readonly first: string; readonly last: string }>>;
  };
}

type StopReason = "work-budget" | "source-layer-unavailable" | "missing-verdict-input" | "unsupported-verdict-span" | "unsupported-psl" | "verdict-input-mismatch" | "pack-unavailable";

interface EvidencePage {
  readonly rows: readonly VerdictRow[];
  readonly next: FeedCursor | null;
  readonly partial: boolean;
  readonly meta: {
    readonly reason: StopReason | null;
    readonly sources_used: readonly string[];
    // Operational reads accepted by the immutable readers, including indices.
    readonly tiers_read: readonly ReadTier[];
    readonly work: { readonly packs: number; readonly blocks: number };
  };
}

function bounded(value: number, cap: number): number {
  if (!Number.isInteger(value) || value < 1 || value > cap) throw new RangeError(`expected a work bound from 1 to ${cap}`);
  return value;
}

function feedReader(reader: PackReader<PackRecord>, dataset: number): PackReader<FeedRecord> {
  if (reader.index.header.dataset !== dataset) throw new PackError("dataset", "the feed copy has an unexpected dataset");
  return reader as PackReader<FeedRecord>;
}

const cursorOf = (row: FeedRecord): FeedCursor => ({ firstSeen: row.firstSeen, key: row.key });

function scopedRow(row: FeedRecord, record: DomainRecord, span: PackEntry["span"], window: Window, table: SourceTable, provisional: boolean): VerdictRow | null {
  if (record.sources.length === 0 || record.sources.length !== row.sources.length) return null;
  const earliest = firstSeen(record, table.precision);
  if (earliest.at !== row.firstSeen || earliest.at < window.t0 || earliest.at >= window.t1) return null;
  if (provisional !== ((row.feedFlags & FEED_PROVISIONAL) !== 0)) return null;
  const sources: [string, { kind: string; first: string; last: string }][] = [];
  for (const [i, seen] of record.sources.entries()) {
    const { bit } = seen;
    if (bit !== row.sources[i]) return null;
    const precision = table.precision(bit);
    const unit = precision === "day" ? DAY_SECONDS : 1;
    const first = seen.first * unit;
    const last = seen.last * unit;
    if (first + unit <= window.t0 || last >= window.t1) return null;
    sources.push([table.id(bit), { kind: table.kind(bit), first: isoOf({ at: first, precision, bit }), last: isoOf({ at: last, precision, bit }) }]);
  }
  if (record.evidence.some((entry) => !row.sources.includes(entry.source))) return null;
  const confidence = confidenceOf(record.sources, record.evidence, { table, window });
  if (confidence.basis !== row.basis || confidence.oiLevel !== row.confidence) return null;
  const registered: RegistrationEvidence[] = [];
  for (const why of confidence.why) {
    if (why.rule === "zone" || why.rule === "rdap") registered.push({ basis: why.rule, source: table.id(why.bit) });
  }
  // The feed class only calls levels 1–5 confirmed. Its registry-claim
  // filter and evidence retain all stated OpenINTEL levels from 1 to 10.
  for (const entry of record.evidence) {
    if (entry.basis === BASIS["nrd-ct+rdap"] && entry.confidence >= 1 && entry.confidence <= 10)
      registered.push({ basis: "nrd-ct+rdap", source: table.id(entry.source), confidence: entry.confidence });
  }
  const precision = rowPrecision(row, table.precision);
  const description = describeRow(row, table);
  return {
    domain: fromKey(row.key),
    first_seen: isoOf({ ...earliest, precision }),
    first_seen_precision: precision,
    flags: description.flags,
    basis: description.basis,
    registered_evidence: registered,
    observations: { scope: "verdict-input", span, last_seen: isoOf(lastSeen(record, table.precision)), sources: Object.fromEntries(sources) },
  };
}

interface BlockLookups {
  readonly entry: BlockEntry;
  readonly rows: { readonly i: number; readonly row: FeedRecord }[];
}

interface DomainsRead {
  readonly reader: PackReader<PackRecord>;
  recent?: { readonly index: number; readonly records: readonly PackRecord[] };
}

async function joinRows(
  rows: readonly FeedRecord[],
  input: DomainsRead,
  table: SourceTable,
  span: PackEntry["span"],
  window: Window,
  provisional: boolean,
  blocksLeft: number,
): Promise<VerdictRow[] | null> {
  const { reader, recent } = input;
  const byBlock = new Map<number, BlockLookups>();
  let reads = 0;
  let length = 0;
  for (const row of rows) {
    if (reader.index.head.keyMax === null || row.key > reader.index.head.keyMax) return null;
    const entry = await reader.blockOf(row.key);
    if (entry === null) return null;
    let group = byBlock.get(entry.index);
    if (group === undefined) {
      if (entry.index !== recent?.index) {
        if (reads >= blocksLeft) break;
        reads += 1;
      }
      group = { entry, rows: [] };
      byBlock.set(entry.index, group);
    }
    group.rows.push({ i: length, row });
    length += 1;
  }

  const result: VerdictRow[] = new Array(length);
  for (const { entry, rows: lookups } of byBlock.values()) {
    const wanted = new Map(lookups.map((lookup) => [lookup.row.key, lookup] as const));
    const records = entry.index === recent?.index ? recent.records : await reader.records(entry);
    input.recent = { index: entry.index, records };
    for (const record of records) {
      if (!("evidence" in record)) throw new PackError("dataset", "the verdict input did not decode a domains record");
      const lookup = wanted.get(record.key);
      if (lookup === undefined) continue;
      const item = scopedRow(lookup.row, record, span, window, table, provisional);
      if (item === null) return null;
      result[lookup.i] = item;
      wanted.delete(record.key);
    }
    if (wanted.size > 0) return null;
  }
  return result;
}

function dataFault(error: unknown): boolean {
  return (
    error instanceof ImmutableError ||
    error instanceof PackError ||
    error instanceof LedgerError ||
    (error instanceof GhcrError && error.code !== "usage") ||
    (error instanceof FeedError && ["facts", "precision", "time"].includes(error.code))
  );
}

export async function readNewEvidence(query: WindowQuery, options: EvidenceReadOptions): Promise<EvidencePage> {
  const { g, cache } = options;
  const root = options.root.datasets();
  const sources = options.root.sources;
  if (query.kind === "fqdn") throw new RangeError("verdict inputs are available only for the registrable feed");
  const maxPacks = bounded(options.maxPacks ?? MAX_PACKS, MAX_PACKS);
  const maxBlocks = bounded(options.maxBlocks ?? DEFAULT_MAX_BLOCKS, DEFAULT_MAX_BLOCKS);
  const limit = bounded(options.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
  const plan = planWindow(root.datasets, query);
  const rows: VerdictRow[] = [];
  const reads: PackRead[] = [];
  let sourceTier: ReadTier | null = null;
  let packs = 0;
  let blocks = 0;
  let last: FeedCursor | null = null;
  const finish = (reason: StopReason | null, next: FeedCursor | null = last): EvidencePage => ({
    rows,
    next,
    partial: reason !== null && next !== null,
    meta: {
      reason,
      sources_used: [...new Set(rows.flatMap((row) => Object.keys(row.observations.sources)))].sort(),
      tiers_read: [...new Set(sourceTier === null ? reads.map((read) => read.tier) : [sourceTier, ...reads.map((read) => read.tier)])],
      work: { packs, blocks },
    },
  });

  let table: SourceTable;
  let daySources: ReadonlySet<string>;
  if (sources === null || !Number.isSafeInteger(sources.size) || sources.size < 1 || sources.size > MAX_SOURCES_BYTES) return finish("source-layer-unavailable");
  try {
    const layer = await readImmutable(g, cache, ROOT_REPO, sources.digest, 0, sources.size, { whole: sources.size });
    const decoded: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(layer.bytes));
    const checked = checkSourcesLayer(root, decoded);
    const sourceRows = checked.sources.map(({ id, bit, family, precision, kind }) => {
      if ((bit !== null && typeof bit !== "number") || typeof family !== "string" || typeof precision !== "string" || typeof kind !== "string")
        throw new RootError("sources", `source ${id} has invalid feed metadata`);
      return { id, bit, family, precision, kind };
    });
    table = sourceTable(sourceRows);
    daySources = new Set(sourceRows.filter((source) => source.bit !== null && source.precision === "day").map((source) => source.id));
    sourceTier = layer.tier;
    keepImmutable(cache, layer);
  } catch (error) {
    if (dataFault(error) || error instanceof RootError || error instanceof SyntaxError || error instanceof TypeError || (error instanceof FeedError && error.code === "usage"))
      return finish("source-layer-unavailable");
    throw error;
  }

  // The planner's time-overlap candidates miss an earlier midnight hour
  // whose day-precision rows still overlap this query. Only that earlier
  // candidate can contribute day rows, and only when its sources include a
  // day source. The feed reader still applies the original query interval.
  const midnight = dayStart(plan.window.t0);
  const earlier =
    midnight < plan.window.t0
      ? planWindow(root.datasets, { ...query, t0: midnight, t1: midnight + 1 }).packs.filter(({ pack, span }) => span.t1 <= plan.window.t0 && pack.sources.some((id) => daySources.has(id)))
      : [];
  const candidates = [...earlier, ...plan.packs];
  const ascending = options.order === "first_seen.asc";
  const after = options.after ?? null;
  const onBlock = (): void => {
    if (blocks >= maxBlocks) throw new RangeError("a logical block was not reserved");
    blocks += 1;
  };

  for (const planned of ascending ? candidates : candidates.reverse()) {
    const { pack, span } = planned;
    if (after !== null && (ascending ? span.t1 <= after.firstSeen : span.t0 > after.firstSeen)) continue;
    if (pack.psl !== root.psl) return finish("unsupported-psl");
    if (packs >= maxPacks || blocks >= maxBlocks) return finish("work-budget");
    const hour = pack.tier === "h";
    const length = hour ? HOUR_SECONDS : DAY_SECONDS;
    let input: DomainsRead | undefined;
    let reason: StopReason | null = null;
    try {
      const picked = await readFeed(
        { ...plan, packs: [planned] },
        {
          table,
          maxBlocks: maxBlocks - blocks,
          limit: limit - rows.length,
          order: options.order,
          after,
          filter: options.filter,
          // The time copy can prove the earliest rows one block at a time.
          // A key-only pack still has to sort its whole affordable key range.
          copy: "time",
          async open() {
            packs += 1;
            const opened = await openPack(g, cache, pack, reads, { onBlock });
            return {
              reader: feedReader(opened, FEED_CODEC.id),
              time: pack.time ? feedReader(await openPack(g, cache, { ...pack, ...pack.time }, reads, { onBlock }), FEED_TIME_CODEC.id) : null,
            };
          },
          async accept(candidates, blocksLeft) {
            const startBlocks = blocks;
            const stop = (why: StopReason) => {
              reason = why;
              return { accepted: 0, blocks: blocks - startBlocks };
            };
            if (input === undefined) {
              if ((!hour && pack.tier !== "d") || span.t0 % length !== 0 || span.t1 - span.t0 !== length) return stop("unsupported-verdict-span");
              const binding = options.inputs.get(pack.manifest);
              if (binding === undefined) return stop("missing-verdict-input");
              if (binding.quarantine || binding.psl !== pack.psl || binding.span.start !== pack.span.start || binding.span.end !== pack.span.end) return stop("verdict-input-mismatch");
              if (packs >= maxPacks || blocksLeft === 0) return stop("work-budget");
              packs += 1;
              const reader = await openPack(g, cache, binding, reads, { onBlock });
              if (reader.index.header.dataset !== DOMAINS_CODEC.id) throw new PackError("dataset", "the verdict input is not a domains pack");
              input = { reader };
            }
            const joined = await joinRows(candidates, input, table, pack.span, span, hour, blocksLeft);
            if (joined === null) return stop("verdict-input-mismatch");
            rows.push(...joined);
            if (joined.length > 0) last = cursorOf(candidates[joined.length - 1]);
            return { accepted: joined.length, blocks: blocks - startBlocks };
          },
        },
      );
      if (picked.partial) return finish(reason ?? "work-budget");
    } catch (error) {
      if (error instanceof FeedError && error.code === "budget") return finish(reason ?? "work-budget");
      if (dataFault(error)) return finish("pack-unavailable");
      throw error;
    }
    if (rows.length === limit) return finish(null);
  }
  return finish(null, null);
}
