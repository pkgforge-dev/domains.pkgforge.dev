import assert from "node:assert/strict";
import { test } from "node:test";
import { firstSeen, isoOf, lastSeen, precisionsOf } from "@domains/ledger";
import { BASIS, DOMAINS_CODEC, type DomainRecord, MemorySink, mergePacks, PackReader, partsSource, sha256Hex, writePack } from "@domains/pack";
import { nodeCompress } from "@domains/pack/node";
import { buildLifetimeShard } from "../src/lifetime.ts";
import { collect } from "./helpers.ts";

const digest = (label: string): string => `sha256:${sha256Hex(new TextEncoder().encode(label))}`;
const row = (key: string, time: number): DomainRecord => ({ key, flags: 1, sources: [{ bit: 0, first: time, last: time }], evidence: [] });
const rdap = (at: number, confidence: number) => ({ tier: 2, basis: BASIS["nrd-ct+rdap"], source: 0, at, confidence });
const list = { tier: 2, basis: BASIS["nrd-list"], source: 3, at: 86_400, confidence: 0 };

async function fixture(rows: readonly DomainRecord[], recordsPerBlock = 2, duringRead?: () => void) {
  const sink = new MemorySink();
  const summary = await writePack(rows, { codec: DOMAINS_CODEC, compress: nodeCompress, sink, recordsPerBlock });
  const parts = sink.parts();
  // An immutable fixture identity over the independently hashed index and parts.
  const manifest = digest([sha256Hex(summary.idx), ...parts.map(sha256Hex)].join("\n"));
  const source = partsSource(parts);
  const reads: number[] = [];
  const reader = await PackReader.open(
    summary.idx,
    {
      read(part, offset, length) {
        reads.push(offset);
        duringRead?.();
        return source.read(part, offset, length);
      },
    },
    DOMAINS_CODEC,
    { partSizes: parts.map((part) => part.length) },
  );
  return { manifest, reader, reads, summary };
}

const limits = {
  inputs: 3,
  inputRecords: 16,
  inputBytes: 10_000,
  outputRecords: 16,
  outputRawBytes: 10_000,
  outputBytes: 10_000,
};
const options = {
  root: digest("verified root fixture"),
  range: 1,
  cuts: ["com.b", "com.e"],
  compress: nodeCompress,
  recordsPerBlock: 2,
  limits,
};

async function readShard(shard: Awaited<ReturnType<typeof buildLifetimeShard>>) {
  const reader = await PackReader.open(shard.summary.idx, partsSource(shard.parts), DOMAINS_CODEC, {
    partSizes: shard.parts.map((part) => part.length),
  });
  return collect(reader.scan());
}

test("lifetime shard: adjacent ranges own each key once and merge held evidence with source precision", async () => {
  const steady: DomainRecord = { key: "com.b", flags: 1, sources: [{ bit: 0, first: 86_405, last: 172_805 }], evidence: [rdap(12, 7)] };
  const change: DomainRecord = {
    key: "com.b",
    flags: 2,
    sources: [
      { bit: 0, first: 86_403, last: 259_205 },
      { bit: 3, first: 1, last: 3 },
    ],
    evidence: [list, rdap(10, 2)],
  };
  const a = await fixture([row("com.a", 1), steady, row("com.c", 2), row("com.e", 3)]);
  const b = await fixture([change, row("com.d", 4), row("com.f", 5)]);
  const inputs = [a, b];
  const middle = await buildLifetimeShard({ ...options, inputs });
  // The first block of A begins outside the shard. B's second block begins
  // above the cut and its body need not be read.
  assert.deepEqual(
    a.reads,
    a.summary.entries.map((entry) => entry.offset),
  );
  assert.deepEqual(b.reads, [b.summary.entries[0].offset]);
  assert.equal(middle.root, options.root);
  assert.deepEqual(middle.manifests, inputs.map((input) => input.manifest).sort());
  assert.deepEqual([middle.range, middle.lo, middle.hi], [1, "com.b", "com.e"]);
  const rows = await readShard(middle);
  assert.deepEqual(rows, [{ ...change, flags: 3 }, row("com.c", 2), row("com.d", 4)]);
  const precision = precisionsOf([
    { bit: 0, precision: "second" },
    { bit: 3, precision: "day" },
  ]);
  assert.equal(isoOf(firstSeen(rows[0], precision)), "2026-01-02");
  assert.equal(isoOf(lastSeen(rows[0], precision)), "2026-01-04");
  assert.equal(rows[0].sources[0].last, 259_205);

  const reordered = await buildLifetimeShard({ ...options, inputs: [b, a] });
  assert.deepEqual(reordered, middle);
  const left = await buildLifetimeShard({ ...options, range: 0, inputs });
  const right = await buildLifetimeShard({ ...options, range: 2, inputs });
  const plain = await collect(
    mergePacks(
      inputs.map((input) => input.reader),
      DOMAINS_CODEC,
    ),
  );
  assert.deepEqual([...(await readShard(left)), ...rows, ...(await readShard(right))], plain);
});

test("lifetime shard: replacement rebuild removes stale extrema, evidence, source and a withdrawn key", async () => {
  const steady = await fixture([{ ...row("com.b", 86_405), sources: [{ bit: 0, first: 86_405, last: 172_805 }], evidence: [rdap(12, 7)] }]);
  const withdrawn = await fixture([
    {
      key: "com.b",
      flags: 2,
      sources: [
        { bit: 0, first: 86_403, last: 259_205 },
        { bit: 3, first: 1, last: 3 },
      ],
      evidence: [list, rdap(10, 2)],
    },
    row("com.d", 7),
  ]);
  const replacement = await fixture([{ ...row("com.b", 86_404), sources: [{ bit: 0, first: 86_404, last: 172_806 }], evidence: [rdap(14, 5)] }]);
  const before = await buildLifetimeShard({ ...options, inputs: [steady, withdrawn] });
  const after = await buildLifetimeShard({ ...options, root: digest("replacement root fixture"), inputs: [steady, replacement] });
  assert.deepEqual(await readShard(before), [
    {
      key: "com.b",
      flags: 3,
      sources: [
        { bit: 0, first: 86_403, last: 259_205 },
        { bit: 3, first: 1, last: 3 },
      ],
      evidence: [list, rdap(10, 2)],
    },
    row("com.d", 7),
  ]);
  assert.deepEqual(await readShard(after), [{ key: "com.b", flags: 1, sources: [{ bit: 0, first: 86_404, last: 172_806 }], evidence: [rdap(12, 5)] }]);
  assert.notEqual(after.root, before.root);
  assert.ok(!after.manifests.includes(withdrawn.manifest));
  assert.notEqual(after.summary.sha256, before.summary.sha256);
});

test("lifetime shard: malformed ranges, identities and input budgets fail before a part read", async () => {
  const input = await fixture([row("com.a", 1), row("com.b", 2)]);
  const { raw, packed } = input.summary.entries[0];
  const build = { ...options, inputs: [input] };
  await assert.rejects(buildLifetimeShard({ ...build, cuts: ["com.e", "com.b"] }), /cut 1 must be above/);
  await assert.rejects(buildLifetimeShard({ ...build, root: "latest" }), /root manifest digest/);
  await assert.rejects(buildLifetimeShard({ ...build, inputs: [{ ...input, manifest: "latest" }] }), /input 0 requires a manifest digest/);
  await assert.rejects(buildLifetimeShard({ ...build, inputs: [input, input] }), /repeats input manifest/);
  await assert.rejects(buildLifetimeShard({ ...build, inputs: [input, input], limits: { ...limits, inputs: 1 } }), /inputs limit/);
  await assert.rejects(buildLifetimeShard({ ...build, limits: { ...limits, inputRecords: 1 } }), /input records remaining/);
  await assert.rejects(buildLifetimeShard({ ...build, limits: { ...limits, inputBytes: raw + packed - 1 } }), /input bytes remaining/);
  assert.deepEqual(input.reads, []);
  const exact = await buildLifetimeShard({ ...build, limits: { ...limits, inputRecords: 2, inputBytes: raw + packed } });
  assert.deepEqual(await readShard(exact), [row("com.b", 2)]);
  assert.equal(input.reads.length, 1);
});

test("lifetime shard: output limits include the index and an empty range remains an ordinary pack", async () => {
  const input = await fixture([row("com.b", 1), row("com.c", 2)]);
  const build = { ...options, inputs: [input] };
  const { summary } = await buildLifetimeShard(build);
  await assert.rejects(buildLifetimeShard({ ...build, limits: { ...limits, outputRecords: 1 } }), /output records limit/);
  await assert.rejects(buildLifetimeShard({ ...build, limits: { ...limits, outputRawBytes: summary.rawBytes - 1 } }), /output raw bytes remaining/);
  await assert.rejects(buildLifetimeShard({ ...build, limits: { ...limits, outputBytes: summary.partBytes - 1 } }), /pack needs at least .* bytes, above/);
  await assert.rejects(buildLifetimeShard({ ...build, limits: { ...limits, outputBytes: summary.bytes - 1 } }), /pack needs at least .* bytes, above/);
  const exact = await buildLifetimeShard({ ...build, limits: { ...limits, outputRecords: 2, outputRawBytes: summary.rawBytes, outputBytes: summary.bytes } });
  assert.deepEqual(exact.summary, summary);
  const empty = await buildLifetimeShard({ ...build, range: 2 });
  assert.equal(empty.summary.records, 0);
  assert.deepEqual(await readShard(empty), []);
});

test("lifetime shard: a range close to 1 MiB writes, and a larger range stops before compressing all its blocks", async () => {
  const records = Array.from({ length: 6000 }, (_, index) => row(`com.${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${String(index).padStart(4, "0")}`, index + 1));
  const input = await fixture(records, 256);
  let compressed = 0;
  const build = {
    ...options,
    inputs: [input],
    cuts: [],
    range: 0,
    recordsPerBlock: 1,
    limits: { ...limits, inputRecords: 6000, inputBytes: 4_000_000, outputRecords: 6000, outputRawBytes: 4_000_000, outputBytes: 4_000_000 },
    compress(codec: number, raw: Uint8Array) {
      compressed += 1;
      return nodeCompress(codec, raw);
    },
  };
  const indexLimit = 1024 * 1024;
  await assert.rejects(buildLifetimeShard(build), /index needs at least .* above its 1048576 byte limit/);
  assert.ok(compressed > 4000 && compressed < records.length, `refused after ${compressed} compressions`);
  // The streaming bound reserves one byte for the unknown final key. Leave
  // one block for the actual last key, and verify that the viable prefix fits.
  const prefixRecords = compressed - 1;
  const prefix = await buildLifetimeShard({ ...build, cuts: [records[prefixRecords].key] });
  assert.equal(prefix.summary.records, prefixRecords);
  assert.ok(prefix.summary.idx.length <= indexLimit && prefix.summary.idx.length > indexLimit - 1024);
});

test("lifetime shard: a reader callback cannot change its verified manifest or the selected range and budgets", async () => {
  let duringRead = (): void => undefined;
  const input = await fixture([row("com.b", 7), row("com.c", 8)], 2, () => duringRead());
  const descriptor = { manifest: input.manifest, reader: input.reader };
  const build = { ...options, inputs: [descriptor], cuts: [...options.cuts], limits: { ...limits } };
  duringRead = () => {
    descriptor.manifest = digest("substituted fixture");
    build.root = digest("substituted root");
    build.cuts[1] = "com.c";
    build.limits.outputRecords = 1;
  };
  const shard = await buildLifetimeShard(build);
  assert.equal(shard.root, options.root);
  assert.deepEqual(shard.manifests, [input.manifest]);
  assert.deepEqual([shard.lo, shard.hi], ["com.b", "com.e"]);
  assert.deepEqual(await readShard(shard), [row("com.b", 7), row("com.c", 8)]);
});

test("lifetime shard: staged parts own bytes from a compressor that reuses a Buffer", async () => {
  const records = [row("com.b", 1), row("com.c", 200)];
  const input = await fixture(records);
  const store = Buffer.alloc(512);
  const shard = await buildLifetimeShard({
    ...options,
    inputs: [input],
    recordsPerBlock: 1,
    async compress(codec, raw) {
      const packed = await nodeCompress(codec, raw);
      store.set(packed);
      return store.subarray(0, packed.length);
    },
  });
  store.fill(0);
  assert.deepEqual(await readShard(shard), records);
});
