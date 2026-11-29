import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type AdapterContext, canonicalJson, checkResult, checkSources, type Cursor, encodeTcpRecording, HARNESS_USER_AGENT, memoryWriter } from "@domains/adapter";
import { splitBatches, ZONESTREAM } from "@domains/adapter/kafka";
import { runSandboxed } from "@domains/adapter/node";
import { classOf, feedRowOf, rowMatches, sourceTable } from "@domains/feed";
import { key, normalise, split } from "@domains/names";
import { BASIS, type DomainRecord, DOMAINS_CODEC, FLAG_EXACT, FLAG_WILDCARD } from "@domains/pack";
import { emptyState, encodeState } from "@domains/state";
import { withWorker } from "@domains/testkit";
import { verifyDir } from "../../../scripts/ingest/pack.mjs";
import { main, REQUIRE } from "../../../scripts/ingest/run.mjs";
import { diskWriter } from "../../../scripts/ingest/writer.mjs";
import { USER_AGENT } from "../../../scripts/lib/user-agent.mjs";
import { FakeBroker, makePartition } from "../../../scripts/measure/fixtures/kafka/broker.mjs";
import { buildBatch } from "../../../scripts/measure/fixtures/kafka/build.mjs";
import { BIT, EPOCH_S } from "../src/events.ts";
import { run, TOPIC } from "../src/index.ts";
import {
  ADAPTER,
  AFTER,
  BATCH,
  BEFORE,
  END_MS,
  fixtureConnect,
  input,
  makeBroker,
  NEXT_END,
  noHttp,
  NOW,
  PSL,
  PSL_FILE,
  PSL_TEXT,
  recordedBroker,
  RECORDS,
  ROOT,
  SOURCE_FILE,
  SOURCES,
  START,
  START_MS,
  tape,
} from "./fixtures.ts";

const ctx = (broker: FakeBroker, writer: AdapterContext["writer"]): AdapterContext => ({
  connect: fixtureConnect(broker),
  fetch: noHttp,
  psl: PSL,
  now: NOW,
  userAgent: HARNESS_USER_AGENT,
  writer,
});

async function read(broker: FakeBroker, cursor: Cursor = BEFORE) {
  const writer = memoryWriter({ sources: SOURCES });
  const result = checkResult(await run(cursor, ctx(broker, writer)), "oi-cs");
  checkSources(result.segments, SOURCES, "oi-cs");
  assert.deepEqual(
    result.segments,
    writer.written.map((w) => w.segment),
  );
  return { result, written: writer.written };
}

const observed = (ms: number): number => Math.floor(ms / 1000) - EPOCH_S;

test("oi-cs repeats byte for byte with a real batch in the offline Node sandbox and in workerd", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "domains-oi-cs-recording-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const recording = encodeTcpRecording({ address: ZONESTREAM, origin: "synthetic", exchanges: await tape() });
  writeFileSync(join(dir, "bootstrap.tcp.json"), recording);
  const sandbox = await runSandboxed({ module: join(ADAPTER, "src", "index.ts"), sourceFile: SOURCE_FILE, recordings: dir, psl: PSL_FILE, cursor: BEFORE, now: NOW });
  const { first, again, next } = sandbox;
  assert.equal(RECORDS.length, 214);
  assert.deepEqual(first.result.errors, []);
  assert.deepEqual(first.result.cursor, AFTER);
  assert.equal(first.result.stats.messages, RECORDS.length);
  assert.ok((first.result.stats.kafka_minus_seen_min_ms ?? 0) > 0);
  assert.equal(first.result.stats["log.DigiCert Wyvern2026h2"]! + first.result.stats["log.Sectigo Tiger2027h1"]!, 214);
  assert.equal(first.result.stats.sld_compared, 214);
  assert.equal(first.result.stats.sld_unusable, 0);
  assert.equal(first.result.stats.sld_disagreed, 31);
  assert.equal(first.result.stats.sld_disagreement_rate, 31 / 214);
  assert.ok(canonicalJson(first.result.cursor).length < 1024);
  assert.deepEqual(first.written, again.written);
  assert.deepEqual(first.result, again.result);
  assert.deepEqual(next.result.segments, []);
  assert.deepEqual(next.result.errors, []);
  assert.deepEqual(next.result.cursor, AFTER);

  const expected = new Map<string, number>();
  const expectedDomains = new Set<string>();
  for (const record of RECORDS) {
    const payload = JSON.parse(Buffer.from(record.value!).toString("utf8")) as { domain_list: string[]; seen: number };
    assert.equal(payload.seen * 1000, START_MS);
    for (const name of payload.domain_list) {
      const normalized = normalise(name, PSL);
      if ("refused" in normalized) continue;
      const nameKey = key(normalized.name);
      expected.set(nameKey, (expected.get(nameKey) ?? 0) | (normalized.wild ? FLAG_WILDCARD : FLAG_EXACT));
      expectedDomains.add(key(split(normalized.name, PSL).reg!));
    }
  }
  const [names, domains] = first.written;
  assert.equal(names!.segment.dataset, "names");
  assert.equal(domains!.segment.dataset, "domains");
  assert.deepEqual(
    names!.records.map((r) => [r.key, r.flags]),
    [...expected].sort(),
  );
  assert.deepEqual(
    domains!.records.map((r) => r.key),
    [...expectedDomains].sort(),
  );
  for (const w of first.written) {
    assert.deepEqual(w.segment.cursorBefore, BEFORE);
    assert.equal(Buffer.compare(w.raw!, BATCH.bytes), 0);
    assert.deepEqual(w.rawMember, { topic: "certstream_domains", partition: 0, base_offset: BEFORE.offset, last_offset: AFTER.offset - 1, batches: 1 });
    assert.ok(w.records.every((r) => canonicalJson(r.sources!) === canonicalJson([{ bit: 4, first: observed(START_MS), last: observed(START_MS) }])));
  }

  await withWorker({ scriptPath: join(import.meta.dirname, "oi-cs-worker.ts") }, async (worker) => {
    const response = await worker.fetch("/", { method: "POST", body: JSON.stringify({ psl: PSL_TEXT, recording: JSON.parse(recording), now: NOW, cursor: BEFORE }) });
    assert.equal(response.status, 200, response.statusText);
    assert.deepEqual(await response.json(), { result: first.result, misses: [] });
    assert.deepEqual(worker.outbound, []);
  });
});

test("oi-cs holds exact payload times, flags, PSL-derived domains, and CT-only feed evidence", async () => {
  const first = START_MS + 2000;
  const later = START_MS + 5000;
  const result = await read(
    makeBroker([
      input(first, ["a.example.com", "*.A.EXAMPLE.COM.", 1, "org", "www.example.co.uk"], { sld_list: ["EXAMPLE.COM.", "example.co.uk"], source: "First Log" }),
      input(later, ["a.example.com", "b.example.com"], { seen: (first + 1000) / 1000, sld_list: ["unrelated.com"], source: "Second Log" }),
      input(later + 1000, ["a.example.com"], { seen: START_MS / 1000, sld_list: null, source: "Third Log" }),
      { timestamp: later + 2000, value: "{" },
      input(END_MS, ["out.example.com"]),
    ]),
  );
  const [names, domains] = result.written;
  assert.deepEqual(
    result.result.errors.map((e) => e.code),
    ["malformed"],
  );
  assert.equal(result.result.stats.malformed_names, 1);
  assert.equal(result.result.stats.refused_names, 1);
  assert.equal(result.result.stats.sld_compared, 2);
  assert.equal(result.result.stats.sld_unusable, 1);
  assert.equal(result.result.stats.sld_disagreed, 1);
  assert.equal(result.result.stats.sld_disagreement_rate, 0.5);
  assert.equal(result.result.stats.seen_backsteps, 1);
  assert.equal(result.result.stats.kafka_minus_seen_max_ms, 6000);
  assert.deepEqual(names!.records[0], { key: "com.example.a", flags: FLAG_EXACT | FLAG_WILDCARD, sources: [{ bit: BIT, first: observed(START_MS), last: observed(first + 1000) }] });
  assert.deepEqual(
    domains!.records.map((r) => r.key),
    ["com.example", "uk.co.example"],
  );
  const row = domains!.records[0]! as unknown as DomainRecord;
  assert.deepEqual(row.evidence, [{ tier: 3, basis: BASIS["ct-first"], source: 4, at: observed(START_MS), confidence: 0 }]);
  assert.deepEqual(
    DOMAINS_CODEC.merge(row, { ...row, sources: [{ bit: 0, first: 0, last: 0 }], evidence: [] }).sources.map((s) => s.bit),
    [0, 4],
  );
  const feed = feedRowOf({ ...row, facts: {} }, { window: { t0: observed(START_MS), t1: observed(END_MS) }, table: sourceTable(SOURCES) }, false);
  assert.equal(classOf(feed), "single");
  assert.equal(rowMatches(feed, { basis: "ct", sources: [4] }), true);
  assert.equal(rowMatches(feed, { basis: "registered" }), false);
});

test("oi-cs clips one shared boundary batch by the offset cursors of consecutive windows", async () => {
  const broker = makeBroker([input(START_MS, ["first.example.com"]), input(END_MS, ["second.example.com"]), input(Date.parse(NEXT_END), ["third.example.com"])]);
  const first = await read(broker);
  const next = await read(broker, first.result.cursor);
  assert.deepEqual(first.result.errors, []);
  assert.deepEqual(next.result.errors, []);
  assert.deepEqual(
    first.written[0]!.records.map((r) => r.key),
    ["com.example.first"],
  );
  assert.deepEqual(
    next.written[0]!.records.map((r) => r.key),
    ["com.example.second"],
  );
  assert.deepEqual(first.written[0]!.raw, next.written[0]!.raw);
  assert.equal(splitBatches(next.written[0]!.raw!).batches[0]!.recordCount, 3);
  assert.equal(next.written[0]!.segment.window.end, NEXT_END);
  assert.deepEqual(next.written[0]!.segment.cursorBefore, first.result.cursor);
});

test("oi-cs keeps intervening Kafka control records in the original batch stream", async () => {
  const partition = makePartition({
    baseOffset: BEFORE.offset,
    records: [input(START_MS, ["first.example.com"]), input(START_MS + 1000, ["not-ct.example.com"]), input(END_MS, ["later.example.com"])],
    perBatch: 1,
    codec: "none",
  });
  partition.batches[1]!.bytes = buildBatch({
    baseOffset: BEFORE.offset + 1,
    records: [input(START_MS + 1000, ["not-ct.example.com"])],
    codec: "none",
    control: true,
  });
  const { result, written } = await read(new FakeBroker({ [TOPIC]: [partition] }));
  assert.deepEqual(result.errors, []);
  assert.equal(result.stats.control_records, 1);
  assert.equal(result.stats.messages, 1);
  assert.equal(written[0]!.segment.count, 1);
  assert.equal(splitBatches(written[0]!.raw!).batches[1]!.isControl, true);
});

test("oi-cs refuses late observations, bad CRC, incomplete windows and retention loss before any write", async () => {
  const early = input(START_MS, ["first.example.com"]);
  const late = input(END_MS, ["late.example.com"], { seen: START_MS / 1000 });
  const edge = input(Date.parse(NEXT_END), ["edge.example.com"]);
  const broker = makeBroker([early, late, edge]);
  const first = await read(broker);
  const patch = await read(broker, first.result.cursor);
  assert.deepEqual(patch.result.cursor, first.result.cursor);
  assert.equal(patch.written.length, 0);
  assert.equal(patch.result.errors[0]!.code, "seen-outside-window");
  assert.match(patch.result.errors[0]!.detail, /seen \d+s, Kafka \d+ms/);

  const crc = await read(makeBroker([early, input(START_MS + 1000, ["corrupt.example.com"]), late], 1, {}, [BEFORE.offset + 1]));
  assert.equal(crc.result.errors[0]!.code, "decode");
  assert.match(crc.result.errors[0]!.detail, /CRC-32C/);
  assert.equal(crc.written.length, 0);
  assert.deepEqual(crc.result.cursor, BEFORE);

  const unfinished = await read(makeBroker([early]));
  assert.deepEqual(unfinished.result.errors, []);
  assert.equal(unfinished.written.length, 0);
  assert.deepEqual(unfinished.result.cursor, BEFORE);

  const expired = { ...BEFORE, offset: BEFORE.offset - 2 };
  const gap = await read(makeBroker([early]), expired);
  assert.deepEqual(gap.result.cursor, expired);
  assert.equal(gap.result.stats.lost_offsets, 2);
  assert.equal(gap.result.errors[0]!.code, "retention-gap");
  assert.equal(gap.result.gaps, undefined);
  assert.equal(gap.written.length, 0);

  const prefix = makePartition({ baseOffset: BEFORE.offset, records: [early], codec: "none" });
  const suffix = makePartition({ baseOffset: BEFORE.offset + 2, records: [input(START_MS + 2000, ["after-gap.example.com"]), late], codec: "none" });
  const hole = await read(new FakeBroker({ [TOPIC]: [{ earliest: prefix.earliest, hwm: suffix.hwm, batches: [...prefix.batches, ...suffix.batches] }] }));
  assert.equal(hole.result.errors[0]!.code, "offset-gap");
  assert.deepEqual(hole.result.cursor, BEFORE);
  assert.deepEqual(hole.written, []);
});

test("oi-cs closes a whole-second prefix before the message cap and holds on an over-cap second", async () => {
  const records = [input(START_MS, ["first.example.com"]), ...Array(50_001).fill(input(START_MS + 1000, ["overflow.example.com"])), input(END_MS, ["end.example.com"])];
  const partition = makePartition({ baseOffset: BEFORE.offset, records, perBatch: 4000, codec: "none" });
  const broker = new FakeBroker({ [TOPIC]: [partition] });
  const first = await read(broker);
  assert.deepEqual(first.result.errors, []);
  assert.deepEqual(first.result.cursor, { offset: BEFORE.offset + 1, through: new Date(START_MS + 1000).toISOString().replace(".000Z", "Z") });
  assert.equal(first.result.stats.messages, 1);
  assert.equal(first.written[0]!.segment.count, 1);
  const kept = await read(broker, first.result.cursor);
  assert.deepEqual(kept.result.cursor, first.result.cursor);
  assert.deepEqual(kept.written, []);
  assert.equal(kept.result.errors[0]!.code, "limit");
});

test("oi-cs holds at an unrecognized partition, empty observations, and ambiguous bootstrap coverage", async () => {
  const early = input(START_MS, ["example.com"]);
  const edge = input(END_MS, ["edge.example.com"]);
  const partition = makePartition({ baseOffset: BEFORE.offset, records: [early, edge], codec: "none" });
  const changed = await read(new FakeBroker({ [TOPIC]: [partition, partition] }));
  assert.equal(changed.result.errors[0]!.code, "partition");
  assert.deepEqual(changed.result.cursor, BEFORE);

  const absent = await read(makeBroker([{ timestamp: START_MS, value: null }, edge]));
  assert.equal(absent.result.errors[0]!.code, "no-observations");
  assert.equal(absent.result.stats.sld_disagreement_rate, undefined);
  assert.deepEqual(absent.written, []);

  const bootstrap = await read(makeBroker([early, edge]), null);
  assert.equal(bootstrap.result.errors[0]!.code, "bootstrap-retention");
  assert.deepEqual(bootstrap.result.cursor, { bootstrap: START });
  assert.deepEqual(bootstrap.written, []);
});

test("oi-cs writes and verifies paired DPK1 segments with one byte-identical raw member", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "domains-oi-cs-writer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const writer = diskWriter({ dir, adapter: "oi-cs", sources: SOURCES, psl: PSL.sha256, run: "123456", fetched: NOW });
  const result = await run(BEFORE, ctx(recordedBroker(), writer));
  assert.deepEqual(result.errors, []);
  assert.equal(writer.raws.length, 1);
  const raw = writer.raws[0]!;
  assert.equal(writer.segments.length, 2);
  assert.equal(raw.tag, writer.segments[0]!.raw);
  assert.equal(raw.tag, writer.segments[1]!.raw);
  assert.equal(Buffer.compare(readFileSync(join(raw.dir, "raw.000")), BATCH.bytes), 0);
  const sha256 = createHash("sha256").update(BATCH.bytes).digest("hex");
  assert.deepEqual(JSON.parse(readFileSync(join(raw.dir, "members.json"), "utf8")).members, [
    { topic: "certstream_domains", partition: 0, base_offset: BEFORE.offset, last_offset: AFTER.offset - 1, batches: 1, offset: 0, length: BATCH.size, sha256 },
  ]);
  for (const segment of writer.segments) {
    const checked = await verifyDir({ blobs: segment.blobs, annotations: segment.manifest.annotations, require: REQUIRE, psl: PSL_FILE, sources: join(ROOT, "config", "sources.json"), work: dir });
    assert.equal(checked.code, 0, JSON.stringify(checked));
    assert.equal(checked.verdict, "ok");
    assert.deepEqual(segment.segment.raw, { bytes: BATCH.size, sha256 });
  }
});

test("oi-cs never returns a cursor advance if the writer refuses the paired segment", async () => {
  const writer = memoryWriter();
  const wrapped: AdapterContext["writer"] = {
    async write(draft, records, raw) {
      if (draft.dataset === "domains") throw new Error("forced domains write failure");
      return await writer.write(draft, records, raw);
    },
  };
  await assert.rejects(run(BEFORE, ctx(recordedBroker(), wrapped)), /forced domains write failure/);
  assert.deepEqual(
    writer.written.map((w) => w.segment.dataset),
    ["names"],
  );
});

test("oi-cs enters through the ordinary ingest runner using only local state, PSL and TCP replay", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "domains-oi-cs-ingest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, "state.json");
  const recordings = join(dir, "recordings");
  const outDir = join(dir, "output");
  mkdirSync(recordings);
  const pinned = { ...emptyState(NOW), cursors: { "oi-cs": BEFORE }, moved: { "oi-cs": { at: NOW, run: "123455" } } };
  writeFileSync(state, encodeState(pinned));
  writeFileSync(join(recordings, "bootstrap.tcp.json"), encodeTcpRecording({ address: ZONESTREAM, origin: "synthetic", exchanges: await tape(USER_AGENT) }));
  const output: string[] = [];
  const errors: string[] = [];
  const exit = await main(["--adapter", "oi-cs", "--out", outDir, "--state", state, "--recordings", recordings, "--psl", PSL_FILE, "--now", NOW, "--run", "123456", "--no-push"], {
    env: {},
    tmp: dir,
    out: (line: string) => output.push(line),
    err: (line: string) => errors.push(line),
  });
  assert.equal(exit, 0, errors.join("\n"));
  assert.match(output.join("\n"), /no push: --no-push; 2 segment\(s\) verified and 1 raw lane object\(s\) prepared locally/);
  assert.equal(existsSync(join(outDir, "proposals")), false);
  assert.deepEqual(readFileSync(state), Buffer.from(encodeState(pinned)));
});
