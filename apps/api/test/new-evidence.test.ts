import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildFeedDay, buildFeedHour, planWindow, sourceTable, writeFeedPack } from "@domains/feed";
import { DAY_SECONDS, EPOCH_MS, secondsOf } from "@domains/ledger";
import { loadPsl } from "@domains/names";
import { BASIS, DOMAINS_CODEC, type DomainRecord, MemorySink, PART_HEADER_BYTES, type PackSummary, writePack } from "@domains/pack";
import { nodeCompress } from "@domains/pack/node";
import { buildRoot, layerBytes, type PackEntry, SOURCES_LAYER_FORMAT } from "@domains/root";
import { BLOB_HOST, type World } from "@domains/testkit";
import { pack, PSL_LIVE } from "../../../packages/root/test/helpers.ts";
import { ApiCache } from "../src/cache.ts";
import { bindNewQuery } from "../src/cursor.ts";
import { readerOf } from "../src/ghcr.ts";
import { readNewEvidence } from "../src/new-evidence.ts";
import type { BlobRef } from "../src/pack.ts";
import { ROOT_TYPE, rootOf } from "../src/root.ts";
import { apiWorld, type Blobs, iso, sha256 } from "./helpers.ts";

const D = secondsOf("2026-10-26");
const H = D + DAY_SECONDS;
const stamp = (at: number) => iso(EPOCH_MS + at * 1000);
const NEWER = "2026-10-29T00:00:00Z";
const registry = [
  { id: "thc-ct", bit: 0, family: "ct", precision: "day", kind: "ct_name" },
  { id: "oi-nrd", bit: 1, family: "oi", precision: "second", kind: "registered_claim" },
  { id: "oi-nrd-confirmed", bit: 2, family: "oi", precision: "second", kind: "registered_claim" },
  { id: "registry-a", bit: 3, family: "registry-a", precision: "second", kind: "registered_claim" },
  { id: "registry-b", bit: 4, family: "registry-b", precision: "second", kind: "registered_claim" },
  { id: "isc-new", bit: 5, family: "isc", precision: "day", kind: "new_to_source" },
  { id: "other-list", bit: 6, family: "other", precision: "second", kind: "new_to_source" },
  { id: "other-ct", bit: 7, family: "other-ct", precision: "second", kind: "ct_name" },
];
const table = sourceTable(registry);
const seen = (bit: number, first: number, last = first) => ({ bit, first, last });
const exact: DomainRecord[] = [
  {
    key: "com.alpha",
    flags: 0,
    sources: [seen(0, D / DAY_SECONDS), seen(1, D, D + 7220), seen(2, D + 1), seen(3, D + 20), seen(4, D + 30)],
    evidence: [
      { tier: 1, basis: BASIS.rdap, source: 3, at: D + 20, confidence: 0 },
      { tier: 1, basis: BASIS.rdap, source: 4, at: D - 30, confidence: 0 },
      { tier: 2, basis: BASIS["nrd-ct+rdap"], source: 2, at: D + 1, confidence: 3 },
    ],
  },
  {
    key: "com.bravo",
    flags: 0,
    sources: [seen(5, D / DAY_SECONDS)],
    evidence: [{ tier: 2, basis: BASIS["nrd-list"], source: 5, at: D / DAY_SECONDS, confidence: 0 }],
  },
  { key: "com.charlie", flags: 0, sources: [seen(7, D + 360, D + 400)], evidence: [] },
  { key: "com.retracted", flags: 0, sources: [seen(6, D + 405)], evidence: [] },
];
const hot: DomainRecord[] = [
  { key: "com.delta", flags: 0, sources: [seen(0, H / DAY_SECONDS), seen(1, H)], evidence: [] },
  { key: "com.echo", flags: 0, sources: [seen(7, H + 50)], evidence: [] },
];

async function blob(w: World, blobs: Blobs, pkg: string, bytes: Uint8Array) {
  const digest = await sha256(bytes);
  blobs.set(digest, bytes);
  w.blobs.set(`${pkg}@${digest}`, true);
  return { digest, size: bytes.length };
}

async function layers(w: World, blobs: Blobs, pkg: string, summary: PackSummary, sink: MemorySink) {
  const idx = await blob(w, blobs, pkg, summary.idx);
  const parts = await Promise.all(sink.parts().map((part) => blob(w, blobs, pkg, part)));
  return { idx, parts };
}

function withBytes(base: PackEntry, summary: PackSummary, refs: Awaited<ReturnType<typeof layers>>): PackEntry {
  return {
    ...base,
    ...refs,
    count: summary.records,
    key_min: summary.keyMin,
    key_max: summary.keyMax,
    pack: { sha256: summary.sha256, bytes: refs.idx.size + refs.parts.reduce((n, part) => n + part.size, 0) },
  };
}

async function fixture(w: World, blobs: Blobs, live: "both" | "retracted" = "both", timeRecordsPerBlock = 8) {
  const write = async (records: DomainRecord[], t0: number, tier: "d" | "h", retract = false) => {
    const span = { t0, t1: t0 + (tier === "d" ? DAY_SECONDS : 3600) };
    const date = stamp(t0);
    const sources = [...new Set(records.flatMap((row) => row.sources.map((s) => table.id(s.bit))))];
    const sink = new MemorySink();
    const time = new MemorySink();
    // The exact day's previous provisional verdict included retracted.com.
    const carry = retract ? buildFeedHour(records.slice(-1), new Set(), { table, window: { t0, t1: t0 + 3600 } }) : undefined;
    const rows =
      tier === "h"
        ? buildFeedHour(records, new Set(), { table, window: span })
        : buildFeedDay(
            records,
            records.slice(0, -1).map((record) => record.key),
            { table, window: span, carry },
          );
    const feed = await writeFeedPack(rows, { compress: nodeCompress, sink, recordsPerBlock: 8, time: { sink: time, recordsPerBlock: timeRecordsPerBlock } });
    assert.ok(feed.time);
    const feedEntry = withBytes(pack("feed", tier, date, { sources, time: false }).pack, feed.summary, await layers(w, blobs, "feed", feed.summary, sink));
    const ref = { ...feedEntry, time: await layers(w, blobs, "feed", feed.time, time) };

    const unsplit = await writePack(records, { codec: DOMAINS_CODEC, compress: nodeCompress, sink: new MemorySink(), recordsPerBlock: 2 });
    const partLimit = PART_HEADER_BYTES + Math.max(...unsplit.entries.map((entry) => entry.packed));
    const domainsSink = new MemorySink();
    const domains = await writePack(records, { codec: DOMAINS_CODEC, compress: nodeCompress, sink: domainsSink, recordsPerBlock: 2, partLimit });
    const input = withBytes(pack("domains", tier, date, { sources }).pack, domains, await layers(w, blobs, "names", domains, domainsSink));
    return { feed: ref, input };
  };
  const closed = await write(exact, D, "d", true);
  const hour = await write(hot, H, "h");
  const beforeClose = live === "retracted" ? await write(exact.slice(-1), D, "h") : null;
  const listed = live === "both" ? [closed, hour] : [beforeClose ?? hour];
  const otherInput = async (at: number, end: number, quarantine = false) => {
    const alternate = pack("domains", "seg", stamp(at), { sources: ["other-ct"], end: stamp(end), quarantine });
    const sink = new MemorySink();
    const summary = await writePack([{ key: "com.alpha", flags: 0, sources: [seen(7, at)], evidence: [] }], { codec: DOMAINS_CODEC, compress: nodeCompress, sink });
    return { ...alternate, pack: withBytes(alternate.pack, summary, await layers(w, blobs, "obs", summary, sink)) };
  };
  const older = await otherInput(D - 600, D);
  const quarantined = await otherInput(D, H, true);
  const newer = await otherInput(H, H + 600);
  const root = buildRoot({
    live: null,
    psl: PSL_LIVE,
    now: NEWER,
    gaps: { "isc-new": ["2026-10-25"] },
    add: [...listed.map(({ feed }) => ({ dataset: "feed" as const, pack: feed })), older, quarantined, newer],
  });
  const refs = { format: SOURCES_LAYER_FORMAT, sources: registry.map((row) => ({ ...row, through: root.through[row.id] ?? null, fetched: null })) };
  const sources = await blob(w, blobs, "root", layerBytes(refs));
  const inputs = new Map(listed.map(({ feed, input }) => [feed.manifest, input]));
  const waits: Promise<unknown>[] = [];
  const rootBytes = await blob(w, blobs, "root", layerBytes(root));
  const load = async (descriptors: readonly BlobRef[]) => {
    const manifest = w.manifest("root:latest", [["root.json", rootBytes.digest, rootBytes.size], ...descriptors.map(({ digest, size }) => ["sources.json", digest, size] as const)], {
      artifactType: ROOT_TYPE,
    });
    const id = (await sha256(manifest)).slice(7, 19);
    const cache = new ApiCache({ host: `${id}.domains.example.test`, ray: "-", waitUntil: (p) => waits.push(p), cache: w.cache });
    const g = readerOf(cache);
    return { root: (await rootOf(g, cache, () => undefined)).root, g, cache };
  };
  return { ...(await load([sources])), load, sources, inputs, closed, hour, waits, alternateInputs: [older, quarantined, newer] };
}

const signedReads = (w: World, digest: string, from = 0) => w.since(from).filter(({ url }) => url.startsWith(BLOB_HOST) && url.includes(digest));

test("new evidence: pinned exact verdict and scoped source observations survive the pack join", async () => {
  await apiWorld(
    () => undefined,
    async (w, blobs) => {
      const f = await fixture(w, blobs);
      const page = await readNewEvidence({ t0: D + 60, t1: H }, { ...f, order: "first_seen.asc" });
      assert.deepEqual(
        page.rows.map((row) => row.domain),
        ["alpha.com", "bravo.com", "charlie.com"],
      );
      assert.deepEqual(page.meta.work, { packs: 2, blocks: 3 });
      assert.equal(signedReads(w, f.closed.feed.time.parts[0]!.digest).length, 1, "the ordinary day reads its time copy");
      assert.equal(signedReads(w, f.closed.feed.parts[0]!.digest).length, 0, "the key copy is index-only");
      assert.equal(signedReads(w, f.closed.input.parts[0]!.digest).length, 1, "alpha and bravo share one lookup block");
      for (const alternate of f.alternateInputs) {
        assert.equal(signedReads(w, alternate.pack.idx.digest).length, 0, "current root packs cannot supply verdict attribution");
      }
      const alpha = page.rows[0]!;
      assert.equal(alpha.first_seen, "2026-10-26");
      assert.equal(alpha.first_seen_precision, "day");
      assert.deepEqual(alpha.observations, {
        scope: "verdict-input",
        span: { start: "2026-10-26T00:00:00Z", end: "2026-10-27T00:00:00Z" },
        last_seen: "2026-10-26",
        sources: {
          "thc-ct": { kind: "ct_name", first: "2026-10-26", last: "2026-10-26" },
          "oi-nrd": { kind: "registered_claim", first: stamp(D), last: stamp(D + 7220) },
          "oi-nrd-confirmed": { kind: "registered_claim", first: stamp(D + 1), last: stamp(D + 1) },
          "registry-a": { kind: "registered_claim", first: stamp(D + 20), last: stamp(D + 20) },
          "registry-b": { kind: "registered_claim", first: stamp(D + 30), last: stamp(D + 30) },
        },
      });
      assert.deepEqual(alpha.registered_evidence, [
        { basis: "rdap", source: "registry-a" },
        { basis: "nrd-ct+rdap", source: "oi-nrd-confirmed", confidence: 3 },
      ]);
      assert.deepEqual(page.rows[1]!.basis, ["nrd-list"]);
      assert.deepEqual(page.rows[1]!.registered_evidence, []);
      assert.deepEqual(page.rows[2]!.basis, ["ct-first"]);
      assert.deepEqual(page.rows[2]!.registered_evidence, []);
      assert.deepEqual(page.meta.sources_used, ["isc-new", "oi-nrd", "oi-nrd-confirmed", "other-ct", "registry-a", "registry-b", "thc-ct"]);
      const earlier = await fixture(w, blobs, "retracted");
      const retracted = await readNewEvidence({ t0: D, t1: D + 3600 }, earlier);
      assert.deepEqual(
        retracted.rows.map((row) => row.domain),
        ["retracted.com"],
      );
      assert.deepEqual(retracted.rows[0]!.flags, ["provisional"]);
    },
  );
});

test("new evidence: budget reserves index-only copies and returns an ordered multipart prefix", async () => {
  await apiWorld(
    () => undefined,
    async (w, blobs) => {
      const f = await fixture(w, blobs);
      const query = { t0: D, t1: H };
      const indexOnly = await readNewEvidence(query, { ...f, maxPacks: 1 });
      assert.deepEqual(indexOnly.meta.work, { packs: 1, blocks: 1 });
      assert.equal(indexOnly.meta.reason, "work-budget");
      assert.equal(indexOnly.next, null);
      assert.equal(signedReads(w, f.closed.input.idx.digest).length, 0);
      assert.equal(signedReads(w, f.closed.feed.idx.digest).length, 1);
      assert.equal(signedReads(w, f.closed.feed.time.idx.digest).length, 1);
      assert.equal(f.closed.input.parts.length, 2);
      const noBlock = await readNewEvidence(query, { ...f, maxBlocks: 1 });
      assert.equal(noBlock.meta.reason, "work-budget");
      assert.deepEqual(noBlock.meta.work, { packs: 1, blocks: 1 });
      assert.deepEqual(noBlock.rows, []);
      assert.equal(signedReads(w, f.closed.input.idx.digest).length, 0);

      const first = await readNewEvidence(query, { ...f, order: "first_seen.asc", maxBlocks: 2 });
      assert.equal(first.partial, true);
      assert.equal(first.meta.reason, "work-budget");
      assert.deepEqual(
        first.rows.map((row) => row.domain),
        ["alpha.com", "bravo.com"],
      );
      assert.deepEqual(first.next, { firstSeen: D, key: "com.bravo" });
      assert.deepEqual(first.meta.work, { packs: 2, blocks: 2 });
      assert.equal(signedReads(w, f.closed.input.parts[1]!.digest).length, 0, "the second data part is beyond the budget");

      const rest = await readNewEvidence(query, { ...f, order: "first_seen.asc", maxBlocks: 2, after: first.next });
      assert.deepEqual(
        rest.rows.map((row) => row.domain),
        ["charlie.com"],
      );
      assert.equal(rest.next, null);
      assert.deepEqual(rest.meta.work, { packs: 2, blocks: 2 });
    },
  );
});

test("new evidence: a midnight hour contributes only day precision after its span and retains feed order across midnight", async () => {
  await apiWorld(
    () => undefined,
    async (w, blobs) => {
      const f = await fixture(w, blobs);
      const laterWindow = { t0: H + 3600, t1: H + 3601 };
      assert.deepEqual(planWindow(f.root.datasets().datasets, laterWindow).packs, [], "ordinary planner drops the elapsed hour");
      const fromMidnight = await readNewEvidence(laterWindow, { ...f, limit: 1 });
      assert.deepEqual(
        fromMidnight.rows.map((row) => row.domain),
        ["delta.com"],
      );
      assert.equal(fromMidnight.rows[0]!.first_seen_precision, "day");
      assert.ok(fromMidnight.rows[0]!.flags.includes("provisional"));
      const exactOnly = await readNewEvidence(laterWindow, { ...f, filter: { provisional: "exclude" } });
      assert.deepEqual(exactOnly.rows, []);
      assert.deepEqual(exactOnly.meta.work, { packs: 1, blocks: 1 });

      const psl = await loadPsl(readFileSync(new URL("../../../packages/names/test/fixtures/psl-2026-10-27.dat", import.meta.url), "utf8"));
      const url = new URL("https://worker.test/v1/new");
      url.searchParams.set("since", stamp(H - 1));
      url.searchParams.set("limit", "1");
      url.searchParams.set("order", "first_seen.asc");
      const packs = f.root.datasets().datasets.feed ?? [];
      const domains: string[] = [];
      let now = EPOCH_MS + H * 1000 + 1;
      for (let i = 0; i < 4; i += 1) {
        const bound = await bindNewQuery(new Request(url), psl, now, f.root.digest, packs);
        const { window, order, limit } = bound.query;
        const page = await readNewEvidence(window, { ...f, order, limit, after: bound.after });
        domains.push(...page.rows.map((row) => row.domain));
        const next = bound.nextCursor(page.next);
        if (i < 3) {
          assert.ok(next);
          url.searchParams.set("cursor", next);
        } else {
          assert.equal(next, null);
        }
        now += 60_000;
      }
      assert.deepEqual(domains, ["alpha.com", "bravo.com", "delta.com"]);
    },
  );
});

test("new evidence: missing or quarantined input and bad source/index bytes give truthful failure metadata", async () => {
  await apiWorld(
    () => undefined,
    async (w, blobs) => {
      const f = await fixture(w, blobs);
      const query = { t0: D, t1: H };
      const missing = await readNewEvidence(query, { ...f, inputs: new Map() });
      assert.equal(missing.meta.reason, "missing-verdict-input");
      assert.deepEqual(missing.meta.sources_used, []);
      const quarantined = new Map([[f.closed.feed.manifest, { ...f.closed.input, quarantine: true as const }]]);
      const wrong = await readNewEvidence(query, { ...f, inputs: quarantined });
      assert.equal(wrong.meta.reason, "verdict-input-mismatch");
      assert.equal(signedReads(w, f.closed.input.idx.digest).length, 0);

      const fakeSource = await blob(w, blobs, "root", new Uint8Array(f.sources.size));
      blobs.set(fakeSource.digest, blobs.get(f.sources.digest)!);
      const substitute = { ...f, sources: fakeSource };
      const pinned = await readNewEvidence(query, substitute);
      assert.equal(pinned.meta.reason, null, "the verified root ignores a separate descriptor");
      assert.equal(signedReads(w, fakeSource.digest).length, 0);
      const badSource = await readNewEvidence(query, { ...f, ...(await f.load([fakeSource])) });
      assert.equal(badSource.meta.reason, "source-layer-unavailable");
      assert.deepEqual(badSource.meta.tiers_read, []);
      assert.deepEqual(badSource.meta.work, { packs: 0, blocks: 0 });

      const bad = blobs.get(f.closed.input.idx.digest)!.slice();
      bad[0] = 0;
      const freshIndex = await blob(w, blobs, "names", new Uint8Array(bad.length));
      blobs.set(freshIndex.digest, bad);
      const badInputs = new Map([[f.closed.feed.manifest, { ...f.closed.input, idx: freshIndex }]]);
      const badIndex = await readNewEvidence(query, { ...f, inputs: badInputs });
      assert.equal(badIndex.meta.reason, "pack-unavailable");
      assert.deepEqual(badIndex.meta.work, { packs: 2, blocks: 1 });
      assert.deepEqual(badIndex.meta.sources_used, []);
    },
  );
});

test("new evidence: the time-copy scan enriches each block before advancing under a shared budget", async () => {
  await apiWorld(
    () => undefined,
    async (w, blobs) => {
      const f = await fixture(w, blobs, "both", 1);
      const query = { t0: D, t1: H };
      const ascending = { ...f, order: "first_seen.asc" as const, limit: 3 };
      const first = await readNewEvidence(query, { ...ascending, maxBlocks: 2 });
      assert.deepEqual(
        first.rows.map((row) => row.domain),
        ["alpha.com"],
      );
      assert.deepEqual(first.meta.work, { packs: 2, blocks: 2 });
      assert.equal(first.meta.reason, "work-budget");
      assert.deepEqual(first.next, { firstSeen: D, key: "com.alpha" });
      assert.equal(signedReads(w, f.closed.feed.time.parts[0]!.digest).length, 1, "no second feed range before evidence");
      const second = await readNewEvidence(query, { ...ascending, maxBlocks: 2, after: first.next });
      assert.deepEqual(
        second.rows.map((row) => row.domain),
        ["bravo.com"],
      );
      assert.deepEqual(second.next, { firstSeen: D, key: "com.bravo" });
      const third = await readNewEvidence(query, { ...ascending, maxBlocks: 2, after: second.next });
      assert.deepEqual(
        third.rows.map((row) => row.domain),
        ["charlie.com"],
      );
      assert.equal(third.next, null);

      const cached = await readNewEvidence(query, { ...ascending, maxBlocks: 3 });
      assert.deepEqual(
        cached.rows.map((row) => row.domain),
        ["alpha.com", "bravo.com"],
      );
      assert.deepEqual(cached.meta.work, { packs: 2, blocks: 3 }, "two feed blocks share the same decoded evidence block");
      assert.deepEqual(cached.next, { firstSeen: D, key: "com.bravo" });
      const descending = await readNewEvidence(query, { ...f, maxBlocks: 2, order: "first_seen.desc", limit: 3 });
      assert.deepEqual(
        descending.rows.map((row) => row.domain),
        ["charlie.com"],
      );
      assert.equal(descending.meta.reason, "work-budget");
      const reverseTies = await readNewEvidence(query, { ...f, maxBlocks: 3, order: "first_seen.desc", limit: 3, after: descending.next });
      assert.deepEqual(
        reverseTies.rows.map((row) => row.domain),
        ["bravo.com", "alpha.com"],
      );
      assert.deepEqual(reverseTies.meta.work, { packs: 2, blocks: 3 });
      assert.equal(reverseTies.next, null);
      const blocked = await readNewEvidence(query, { ...ascending, maxBlocks: 1 });
      assert.deepEqual(blocked.rows, []);
      assert.equal(blocked.next, null);
      assert.equal(blocked.meta.reason, "work-budget");
    },
  );
});

test("new evidence: a pair-only cursor charges a multi-record floor block that the index cannot exclude", async () => {
  await apiWorld(
    () => undefined,
    async (w, blobs) => {
      const f = await fixture(w, blobs, "both", 2);
      const query = { t0: D, t1: H };
      const options = { ...f, order: "first_seen.asc" as const, limit: 3 };
      const initial = await readNewEvidence(query, { ...options, maxBlocks: 2 });
      assert.deepEqual(
        initial.rows.map((row) => row.domain),
        ["alpha.com", "bravo.com"],
      );
      assert.deepEqual(initial.next, { firstSeen: D, key: "com.bravo" });

      const insufficient = await readNewEvidence(query, { ...options, maxBlocks: 2, after: initial.next });
      assert.deepEqual(insufficient.rows, []);
      assert.equal(insufficient.next, null);
      assert.equal(insufficient.meta.reason, "work-budget");
      assert.deepEqual(insufficient.meta.work, { packs: 1, blocks: 2 });
      const complete = await readNewEvidence(query, { ...options, maxBlocks: 3, after: initial.next });
      assert.deepEqual(
        complete.rows.map((row) => row.domain),
        ["charlie.com"],
      );
      assert.deepEqual(complete.meta.work, { packs: 2, blocks: 3 });
      assert.equal(complete.next, null);
    },
  );
});

test("new evidence: only a uniquely named sources layer from the selected root can supply source facts", async () => {
  await apiWorld(
    () => undefined,
    async (w, blobs) => {
      const f = await fixture(w, blobs);
      for (const descriptors of [[], [f.sources, f.sources]]) {
        const mounted = await f.load(descriptors);
        assert.equal(mounted.root.head.root_seq, f.root.head.root_seq, "the metadata root remains readable");
        assert.equal(mounted.root.sources, null);
        const page = await readNewEvidence({ t0: D, t1: H }, { ...f, ...mounted });
        assert.equal(page.meta.reason, "source-layer-unavailable");
        assert.deepEqual(page.meta.work, { packs: 0, blocks: 0 });
      }
      assert.equal(signedReads(w, f.sources.digest).length, 0);
    },
  );
});

test("new evidence: corrupt cached domain block retries only that logical block", async () => {
  await apiWorld(
    () => undefined,
    async (w, blobs) => {
      const f = await fixture(w, blobs);
      const query = { t0: D, t1: H };
      const cold = await readNewEvidence(query, f);
      await Promise.all(f.waits);
      const digest = f.closed.input.parts[0]!.digest;
      const found = [...w.cache.entries].find(([key]) => decodeURIComponent(key).includes(`@${digest}/`));
      assert.ok(found);
      const [cacheKey, cacheRow] = found;
      const good = cacheRow.bytes.slice();
      cacheRow.bytes[Math.floor(good.length / 2)] ^= 0xff;
      const from = w.requests.length;
      const healed = await readNewEvidence(query, f);
      assert.deepEqual(healed.rows, cold.rows);
      assert.deepEqual(healed.meta.work, cold.meta.work);
      assert.deepEqual(healed.meta.tiers_read, ["cache", "ghcr"]);
      assert.equal(signedReads(w, digest, from).length, 1);
      assert.ok(w.errors.some(([line]) => String(line).includes("block 0 fails its check")));
      await Promise.all(f.waits);
      assert.deepEqual(w.cache.entries.get(cacheKey)?.bytes, good);
    },
  );
});
