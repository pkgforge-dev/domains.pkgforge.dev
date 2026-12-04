import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256Digest } from "@domains/ghcr";
import { DEFAULT_PART_LIMIT, DOMAINS_CODEC, type DomainRecord, encodeIdx, MemorySink, NAMES_CODEC, PackReader, partsSource, readIdx, writePack } from "@domains/pack";
import { nodeCompress } from "@domains/pack/node";
import { buildRoot, canonical, checkSourcesLayer, layerBytes, type NewPack, rollbackRoot, type RootJson, sourcesLayer } from "@domains/root";
import { buildLifetimeShard } from "../../../packages/compact/src/lifetime.ts";
import { pack, PSL_LIVE, PSL_OLD } from "../../../packages/root/test/helpers.ts";
import { ApiCache } from "../src/cache.ts";
import { readerOf } from "../src/ghcr.ts";
import {
  LIFETIME_DIRECTORY_FORMAT,
  LIFETIME_POLICY,
  LifetimeDirectory,
  LifetimeDirectoryError,
  lifetimeBasis,
  MAX_LIFETIME_DIRECTORY_BYTES,
  verifyLifetimeShardIndex,
} from "../src/lifetime-directory.ts";
import { MAX_IDX_BYTES, MAX_PAGE_ENTRIES, MAX_RECORDS_PER_BLOCK } from "../src/pack.ts";
import { headOf, LoadedRoot, ROOT_TYPE, rootOf } from "../src/root.ts";
import { apiWorld } from "./helpers.ts";

const start = "2026-10-26T00:00:00Z";
const hour = "2026-10-26T01:00:00Z";
const end = "2026-10-27T00:00:00Z";
const later = "2026-10-28T00:00:00Z";
const created = "2026-10-27T00:01:00Z";
const cuts = ["com.b", "com.y"];
const registry = [
  { id: "thc-ct", bit: 0, family: "ct", precision: "second", kind: "ct_name" },
  { id: "oi-nrd", bit: 1, family: "oi", precision: "second", kind: "registered_claim" },
  { id: "later-ct", bit: 2, family: "later-ct", precision: "second", kind: "ct_name" },
];
const enc = new TextEncoder();
const keyRow = (key: string, bit: number, at: number): DomainRecord => ({ key, flags: 1, sources: [{ bit, first: at, last: at }], evidence: [] });
const early = keyRow("com.a", 0, 1);
const boundary = keyRow("com.y", 1, 3);
const removed = keyRow("com.z", 0, 2);
const laterObservation = keyRow("com.a", 2, 4);

async function pin(bytes: Uint8Array) {
  return { digest: await sha256Digest(bytes), size: bytes.length };
}

async function packedInput(base: NewPack, records: readonly DomainRecord[]) {
  const sink = new MemorySink();
  const summary = await writePack(records, { codec: DOMAINS_CODEC, sink, compress: nodeCompress, recordsPerBlock: 1 });
  const idx = await pin(summary.idx);
  const parts = await Promise.all(sink.parts().map(pin));
  const manifestBytes = layerBytes({ fixture: base.pack.tag, idx, parts });
  const manifest = await sha256Digest(manifestBytes);
  const entry = {
    ...base.pack,
    manifest,
    idx,
    parts,
    count: summary.records,
    key_min: summary.keyMin,
    key_max: summary.keyMax,
    pack: { bytes: summary.bytes, sha256: summary.sha256 },
  };
  const partBytes = sink.parts();
  assert.equal(await sha256Digest(manifestBytes), entry.manifest);
  assert.deepEqual(await pin(summary.idx), entry.idx);
  assert.deepEqual(await Promise.all(partBytes.map(pin)), entry.parts);
  const reader = await PackReader.open(summary.idx, partsSource(partBytes), DOMAINS_CODEC, { partSizes: parts.map((part) => part.size) });
  return { entry: { ...base, pack: entry }, manifest, reader };
}

async function fixture() {
  const day = await packedInput(pack("domains", "d", start), [early, removed]);
  const empty = await packedInput(pack("domains", "seg", start, { end: hour, sources: ["oi-nrd"] }), []);
  const segment = await packedInput(pack("domains", "seg", hour, { end, sources: ["oi-nrd"] }), [boundary]);
  const inputs = [day, empty, segment];
  const root = buildRoot({ live: null, psl: PSL_LIVE, now: created, add: inputs.map((input) => input.entry) });
  return { root, inputs };
}

async function loaded(root: RootJson, sourceRows = registry, fetched?: Readonly<Record<string, string>>) {
  const rootBytes = layerBytes(root);
  const sourceValue = sourcesLayer({ registry: sourceRows, root, fetched });
  checkSourcesLayer(root, sourceValue);
  const sourceBytes = layerBytes(sourceValue);
  const rootPin = await pin(rootBytes);
  const sources = await pin(sourceBytes);
  const manifestPin = await pin(layerBytes({ fixture: "root", root: rootPin, sources }));
  const json: unknown = JSON.parse(new TextDecoder().decode(rootBytes));
  assert.ok(json !== null && typeof json === "object" && !Array.isArray(json));
  return new LoadedRoot(manifestPin.digest, rootPin, headOf(json), { json: json as Record<string, unknown>, validated: null }, sources);
}

async function wrap(value: unknown) {
  const bytes = enc.encode(canonical(value));
  return { pin: await pin(bytes), bytes };
}

async function staged(root: LoadedRoot, inputs: Awaited<ReturnType<typeof fixture>>["inputs"]) {
  const basis = await lifetimeBasis(root);
  const receipts = [];
  const layers = [];
  for (let i = 0; i <= cuts.length; i += 1) {
    const output = await buildLifetimeShard({
      root: root.digest,
      inputs,
      cuts,
      range: i,
      limits: { inputs: 8, inputBytes: 10_000, inputRecords: 16, outputRecords: 16, outputRawBytes: 10_000, outputBytes: 10_000 },
      compress: nodeCompress,
      recordsPerBlock: 1,
    });
    assert.deepEqual(output.manifests, [...basis.manifests].sort());
    assert.equal(output.parts.length, 1);
    const part = output.parts[0];
    const { summary } = output;
    receipts.push({
      ordinal: output.range,
      lo: output.lo ?? null,
      hi: output.hi ?? null,
      basis: basis.digest,
      count: summary.records,
      key_min: summary.keyMin,
      key_max: summary.keyMax,
      idx: await pin(summary.idx),
      part: await pin(part),
    });
    layers.push({ idx: summary.idx, part });
  }
  const doc = { format: LIFETIME_DIRECTORY_FORMAT, policy: LIFETIME_POLICY, basis: basis.digest, inputs: [...basis.manifests], cuts, shards: receipts };
  const blob = await wrap(doc);
  return { doc, ...blob, layers };
}

async function rowsOf(f: Awaited<ReturnType<typeof staged>>, directory: LifetimeDirectory, key: string) {
  const shard = directory.seek(key);
  const { idx, part } = f.layers[shard.ordinal];
  const index = await verifyLifetimeShardIndex(shard, idx);
  assert.deepEqual(shard.part, await pin(part));
  const reader = await PackReader.open(idx, partsSource([part]), DOMAINS_CODEC, { partSizes: [shard.part.size] });
  const rows: DomainRecord[] = [];
  for await (const row of reader.scan()) rows.push(row);
  assert.equal(rows.length, index.head.header.records);
  return rows;
}

async function validate(root: LoadedRoot, value: unknown) {
  const doc = await wrap(value);
  return LifetimeDirectory.verify(root, doc.pin, doc.bytes);
}

test("lifetime directory: live mixed tiers, exact boundary ownership and the adjacent empty shard", async () => {
  const f = await fixture();
  const root = await loaded(f.root);
  const directory = await staged(root, f.inputs);
  const checked = await LifetimeDirectory.verify(root, directory.pin, directory.bytes);
  assert.deepEqual(new Set(f.root.datasets.domains.map((pack) => pack.tier)), new Set(["d", "seg"]));
  assert.equal(checked.seek("com.a").ordinal, 0);
  assert.equal(checked.seek("com.b").ordinal, 1);
  assert.equal(checked.seek("com.xzz").count, 0);
  assert.equal(checked.seek("com.y").ordinal, 2);
  assert.equal(checked.seek("net").ordinal, 2);
  assert.deepEqual(await rowsOf(directory, checked, "com.a"), [early]);
  assert.deepEqual(await rowsOf(directory, checked, "com.b"), []);
  assert.deepEqual(await rowsOf(directory, checked, "com.y"), [boundary, removed]);
  const immutable = checked.seek("com.y");
  assert.ok(Object.isFrozen(immutable) && Object.isFrozen(immutable.idx) && Object.isFrozen(immutable.part));
  assert.throws(() => checked.seek("com..broken"), LifetimeDirectoryError);
});

test("lifetime directory: exact source layer, newer observations, replacements and removals change the basis", async () => {
  const f = await fixture();
  const oldRoot = await loaded(f.root);
  const old = await staged(oldRoot, f.inputs);
  const sourceChange = await loaded(
    f.root,
    registry.map((source) => (source.id === "thc-ct" ? { ...source, precision: "day" } : source)),
  );
  const fetchedChange = await loaded(f.root, registry, { "thc-ct": created });
  for (const changed of [sourceChange, fetchedChange]) await assert.rejects(LifetimeDirectory.verify(changed, old.pin, old.bytes), /different live input basis/);

  const extension = await packedInput(pack("domains", "seg", end, { end: later, sources: ["later-ct"] }), [laterObservation]);
  const laterRoot = buildRoot({ live: { root: f.root, digest: oldRoot.digest }, psl: PSL_LIVE, now: later, add: [extension.entry] });
  assert.equal(f.root.through["later-ct"], undefined);
  assert.equal(laterRoot.through["later-ct"], later);
  const next = await loaded(laterRoot);
  const newer = await staged(next, [...f.inputs, extension]);
  await assert.rejects(LifetimeDirectory.verify(oldRoot, newer.pin, newer.bytes), /different live input basis/);
  const newerDirectory = await LifetimeDirectory.verify(next, newer.pin, newer.bytes);
  assert.deepEqual(await rowsOf(newer, newerDirectory, "com.a"), [{ ...early, sources: [...early.sources, ...laterObservation.sources] }]);

  const replacement = await packedInput(pack("domains", "d", start, { rebuild: 2 }), [early]);
  const replaced = await loaded(buildRoot({ live: null, psl: PSL_LIVE, now: created, add: [replacement.entry, ...f.inputs.slice(1).map((input) => input.entry)] }));
  const withoutEmpty = await loaded(buildRoot({ live: null, psl: PSL_LIVE, now: created, add: f.inputs.filter((_, i) => i !== 1).map((input) => input.entry) }));
  for (const changed of [replaced, withoutEmpty]) {
    assert.deepEqual(changed.sources, oldRoot.sources);
    await assert.rejects(LifetimeDirectory.verify(changed, old.pin, old.bytes), /different live input basis/);
  }

  const rebuilt = await staged(replaced, [replacement, ...f.inputs.slice(1)]);
  const rebuiltDirectory = await LifetimeDirectory.verify(replaced, rebuilt.pin, rebuilt.bytes);
  assert.deepEqual(await rowsOf(rebuilt, rebuiltDirectory, "com.y"), [boundary]);

  const rollback = rollbackRoot({ live: { root: laterRoot, digest: next.digest }, target: f.root, between: [], psl: PSL_LIVE, now: "2026-10-28T00:01:00Z" });
  const restored = await loaded(rollback);
  assert.notEqual(restored.digest, oldRoot.digest);
  assert.equal(restored.datasets().root_seq, laterRoot.root_seq + 1);
  assert.equal((await lifetimeBasis(restored)).digest, (await lifetimeBasis(oldRoot)).digest);
  assert.equal((await LifetimeDirectory.verify(restored, old.pin, old.bytes)).seek("com.y").count, 2);
  await assert.rejects(LifetimeDirectory.verify(restored, newer.pin, newer.bytes), /different live input basis/);
});

test("lifetime directory: complete coverage, identity, PSL and every interval are validated before lookup", async () => {
  const f = await fixture();
  const root = await loaded(f.root);
  const { doc } = await staged(root, f.inputs);
  const [left, empty, right] = doc.shards;
  for (const [changed, message] of [
    [{ ...doc, policy: "future" }, /unsupported/],
    [{ ...doc, inputs: doc.inputs.slice(1) }, /exact live inputs/],
    [{ ...doc, inputs: [doc.inputs[0], doc.inputs[0], doc.inputs[2]] }, /exact live inputs/],
    [{ ...doc, cuts: ["com.y", "com.y"] }, /strictly ascending/],
    [{ ...doc, cuts: ["com.y", "com.b"] }, /strictly ascending/],
    [{ ...doc, cuts: ["com.B", "com.y"] }, /not a domains key/],
    [{ ...doc, cuts: Array.from({ length: 256 }, (_, i) => `com.x${i}`) }, /fewer than 256/],
    [{ ...doc, shards: [left, right] }, /one receipt for each interval/],
    [{ ...doc, shards: [left, { ...empty, ordinal: 2 }, right] }, /different basis or interval/],
    [{ ...doc, shards: [left, { ...empty, basis: `sha256:${"9".repeat(64)}` }, right] }, /different basis or interval/],
    [{ ...doc, shards: [left, { ...empty, lo: "com.a" }, right] }, /different basis or interval/],
    [{ ...doc, shards: [{ ...left, key_min: "com.b", key_max: "com.b" }, empty, right] }, /inconsistent key bounds/],
    [{ ...doc, shards: [left, { ...empty, key_min: "com.b" }, right] }, /bounds for an empty pack/],
    [{ ...doc, shards: [left, { ...empty, idx: null }, right] }, /index is not an object/],
    [{ ...doc, shards: [left, { ...empty, part: { ...empty.part, size: empty.part.size + 1 } }, right] }, /part needs a digest and a size/],
    [{ ...doc, shards: [left, empty, { ...right, idx: { ...right.idx, size: MAX_IDX_BYTES + 1 } }] }, /index needs a digest and a size/],
    [{ ...doc, shards: [left, empty, { ...right, part: { ...right.part, size: DEFAULT_PART_LIMIT + 1 } }] }, /part needs a digest and a size/],
    [{ ...doc, shards: [left, empty, { ...right, part: { ...right.part, digest: "tag" } }] }, /part needs a digest and a size/],
    [{ ...doc, shards: [left, empty, { ...right, repo: "outside/repository" }] }, /missing or unknown fields/],
  ] as const) {
    await assert.rejects(validate(root, changed), message);
  }

  // Permuting JSON object fields changes the blob, never the ordered tuple.
  const reordered = await loaded({ ...f.root, datasets: { domains: f.root.datasets.domains.map((p) => Object.fromEntries(Object.entries(p).reverse()) as typeof p) } });
  assert.notEqual(reordered.layer.digest, root.layer.digest);
  assert.equal((await lifetimeBasis(reordered)).digest, doc.basis);
  const original = f.inputs[0].entry;
  const changedIndex = { ...original, pack: { ...original.pack, idx: { ...original.pack.idx, digest: await sha256Digest(enc.encode("changed index")) } } };
  const changedRoot = await loaded(buildRoot({ live: null, psl: PSL_LIVE, now: created, add: [changedIndex, ...f.inputs.slice(1).map((i) => i.entry)] }));
  assert.deepEqual((await lifetimeBasis(changedRoot)).manifests, doc.inputs);
  await assert.rejects(validate(changedRoot, doc), /different live input basis/);
  const duplicate = await loaded({
    ...f.root,
    datasets: { domains: f.root.datasets.domains.map((p, i) => (i === 1 ? { ...p, manifest: f.root.datasets.domains[0].manifest } : p)) },
  });
  await assert.rejects(lifetimeBasis(duplicate), /names the manifest .* which datasets\.domains\[0\] names too/);
  const mixed = await loaded(buildRoot({ live: null, psl: PSL_LIVE, now: created, add: [{ ...original, pack: { ...original.pack, psl: PSL_OLD } }, ...f.inputs.slice(1).map((i) => i.entry)] }));
  await assert.rejects(lifetimeBasis(mixed), /different PSL/);
});

test("lifetime directory: verifies the digest, size and canonical bytes of the pinned layer", async () => {
  const f = await fixture();
  const root = await loaded(f.root);
  const good = await staged(root, f.inputs);
  await assert.rejects(LifetimeDirectory.verify(root, { ...good.pin, size: 1 }, good.bytes), /different size/);
  await assert.rejects(LifetimeDirectory.verify(root, { ...good.pin, size: MAX_LIFETIME_DIRECTORY_BYTES + 1 }, good.bytes), /needs a digest and a size/);
  const changed = good.bytes.slice();
  changed[1] ^= 1;
  await assert.rejects(LifetimeDirectory.verify(root, good.pin, changed), /different digest/);
  const duplicate = enc.encode(`{"basis":"another",${canonical(good.doc).slice(1)}`);
  await assert.rejects(LifetimeDirectory.verify(root, await pin(duplicate), duplicate), /canonical JSON/);
  const malformed = enc.encode("{");
  await assert.rejects(LifetimeDirectory.verify(root, await pin(malformed), malformed), /not UTF-8 JSON/);
});

test("lifetime directory: selected shard index must agree with the receipt and reader limits", async () => {
  const f = await fixture();
  const root = await loaded(f.root);
  const good = await staged(root, f.inputs);
  const goodDirectory = await LifetimeDirectory.verify(root, good.pin, good.bytes);
  const goodIndex = good.layers[2].idx;
  const damaged = goodIndex.slice();
  damaged[0] ^= 1;
  await assert.rejects(verifyLifetimeShardIndex(goodDirectory.seek("com.z"), damaged), /different digest/);
  await assert.rejects(verifyLifetimeShardIndex(goodDirectory.seek("com.z"), damaged.subarray(1)), /invalid size or disagrees/);

  const withReceipt = async (extra: object) => validate(root, { ...good.doc, shards: good.doc.shards.map((shard, i) => (i === 2 ? { ...shard, ...extra } : shard)) });
  for (const extra of [{ count: 3 }, { key_max: "com.zz" }]) {
    const changed = await withReceipt(extra);
    await assert.rejects(verifyLifetimeShardIndex(changed.seek("com.z"), goodIndex), /dataset, count or bounds/);
  }
  const wrongSize = await withReceipt({ part: { ...goodDirectory.seek("com.z").part, size: 100 } });
  await assert.rejects(verifyLifetimeShardIndex(wrongSize.seek("com.z"), goodIndex), /store holds 100 B/);

  for (const opts of [{ recordsPerBlock: MAX_RECORDS_PER_BLOCK + 1 }, { pageEntries: MAX_PAGE_ENTRIES + 1 }]) {
    const sink = new MemorySink();
    const output = await writePack([boundary, removed], { codec: DOMAINS_CODEC, sink, compress: nodeCompress, ...opts });
    const changed = await withReceipt({ idx: await pin(output.idx), part: await pin(sink.parts()[0]) });
    await assert.rejects(verifyLifetimeShardIndex(changed.seek("com.z"), output.idx), /block or page limits/);
  }
  const falseEmpty = await validate(root, {
    ...good.doc,
    shards: good.doc.shards.map((shard, i) => (i === 1 ? { ...shard, idx: good.doc.shards[0].idx } : shard)),
  });
  await assert.rejects(verifyLifetimeShardIndex(falseEmpty.seek("com.b"), good.layers[0].idx), /dataset, count or bounds/);

  const sink = new MemorySink();
  const wrongDataset = await writePack([], { codec: NAMES_CODEC, sink, compress: nodeCompress });
  const changed = await validate(root, {
    ...good.doc,
    shards: await Promise.all(good.doc.shards.map(async (shard, i) => (i === 1 ? { ...shard, idx: await pin(wrongDataset.idx), part: await pin(sink.parts()[0]) } : shard))),
  });
  await assert.rejects(verifyLifetimeShardIndex(changed.seek("com.b"), wrongDataset.idx), /dataset, count or bounds/);
});

async function bindIndex(root: LoadedRoot, doc: Awaited<ReturnType<typeof staged>>["doc"], idx: Uint8Array, part: Uint8Array) {
  const { head } = readIdx(idx);
  const receipt = { ...doc.shards[2], idx: await pin(idx), part: await pin(part), count: head.header.records, key_min: head.keyMin, key_max: head.keyMax };
  const checked = await validate(root, { ...doc, shards: [doc.shards[0], doc.shards[1], receipt] });
  return checked.seek("com.z");
}

test("lifetime directory: digest-valid singleton index bounds must agree with the first and last starts", async (t) => {
  const f = await fixture();
  const root = await loaded(f.root);
  const good = await staged(root, f.inputs);
  const layer = good.layers[2];
  const { head, entries } = readIdx(layer.idx);
  const source = partsSource([layer.part]);
  const original = await PackReader.open(layer.idx, source, DOMAINS_CODEC);
  assert.deepEqual(await original.get("com.z"), removed);
  for (const [label, change, reason] of [
    ["maximum below the last start", { keyMax: "com.yy" }, /maximum disagrees with the final block/],
    ["minimum above the first start", { keyMin: "com.ya" }, /minimum disagrees with the first block/],
    ["maximum above the last singleton start", { keyMax: "com.zz" }, /maximum disagrees with the final block/],
  ] as const) {
    await t.test(label, async () => {
      const idx = encodeIdx({ ...head.header, parts: head.parts, entries, keyMin: head.keyMin, keyMax: head.keyMax, ...change });
      if ("keyMax" in change && change.keyMax === "com.yy") {
        const misleading = await PackReader.open(idx, source, DOMAINS_CODEC);
        assert.equal(await misleading.get("com.z"), null);
      }
      const shard = await bindIndex(root, good.doc, idx, layer.part);
      await assert.rejects(verifyLifetimeShardIndex(shard, idx), reason);
    });
  }
});

test("lifetime directory: selected domains block starts must be distinct", async () => {
  const f = await fixture();
  const root = await loaded(f.root);
  const { doc } = await staged(root, f.inputs);
  const sink = new MemorySink();
  const rows = [boundary, keyRow("com.ya", 1, 5), removed];
  const packed = await writePack(rows, { codec: DOMAINS_CODEC, sink, compress: nodeCompress, recordsPerBlock: 1, pageEntries: 1 });
  const { head, entries } = readIdx(packed.idx);
  const repeated = entries.map((entry, i) => (i === 1 ? { ...entry, key: entries[0].key } : entry));
  const idx = encodeIdx({ ...head.header, parts: head.parts, entries: repeated, keyMin: head.keyMin, keyMax: head.keyMax });
  const shard = await bindIndex(root, doc, idx, sink.parts()[0]);
  await assert.rejects(verifyLifetimeShardIndex(shard, idx), /block starts must be strictly ascending/);
});

test("lifetime directory: a multi-record tail needs a maximum above its start", async () => {
  const f = await fixture();
  const root = await loaded(f.root);
  const { doc } = await staged(root, f.inputs);
  const sink = new MemorySink();
  const tail = keyRow("com.za", 1, 6);
  const rows = [boundary, keyRow("com.ya", 1, 5), removed, tail];
  const packed = await writePack(rows, { codec: DOMAINS_CODEC, sink, compress: nodeCompress, recordsPerBlock: 2 });
  const part = sink.parts()[0];
  const shard = await bindIndex(root, doc, packed.idx, part);
  const { head, entries } = await verifyLifetimeShardIndex(shard, packed.idx);
  assert.equal(entries[1].records, 2);
  assert.equal(entries[1].key, "com.z");
  const reader = await PackReader.open(packed.idx, partsSource([part]), DOMAINS_CODEC);
  assert.deepEqual(await reader.get("com.za"), tail);
  const idx = encodeIdx({ ...head.header, parts: head.parts, entries, keyMin: head.keyMin, keyMax: entries[1].key });
  const contradicted = await bindIndex(root, doc, idx, part);
  await assert.rejects(verifyLifetimeShardIndex(contradicted, idx), /maximum disagrees with the final block/);
});

test("lifetime directory: the selected root manifest must have one accepted sources.json descriptor", async () => {
  await apiWorld(
    () => undefined,
    async (w, blobs) => {
      const f = await fixture();
      const sourceLayer = sourcesLayer({ root: f.root, registry });
      const rootBytes = layerBytes(f.root);
      const sourceBytes = layerBytes(sourceLayer);
      const r = await pin(rootBytes);
      const s = await pin(sourceBytes);
      for (const [ref, bytes] of [
        [r, rootBytes],
        [s, sourceBytes],
      ] as const) {
        blobs.set(ref.digest, bytes);
        w.blobs.set(`root@${ref.digest}`, true);
      }
      const load = async (copies: number) => {
        w.manifest("root:latest", [["root.json", r.digest, r.size], ...Array.from({ length: copies }, () => ["sources.json", s.digest, s.size] as const)], { artifactType: ROOT_TYPE });
        const cache = new ApiCache({ host: `${copies}.domains.example.test`, ray: "-", waitUntil: () => undefined, cache: w.cache });
        return (await rootOf(readerOf(cache), cache, () => undefined)).root;
      };
      const current = await load(1);
      assert.deepEqual(current.sources, s);
      const good = await staged(current, f.inputs);
      assert.equal((await LifetimeDirectory.verify(current, good.pin, good.bytes)).seek("com.b").count, 0);
      for (const copies of [0, 2]) {
        const missing = await load(copies);
        assert.equal(missing.sources, null);
        await assert.rejects(LifetimeDirectory.verify(missing, good.pin, good.bytes), /no valid sources.json pin/);
      }
    },
  );
});
