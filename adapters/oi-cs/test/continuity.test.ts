import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Connect, type Cursor, encodeTcpRecording, memoryWriter, tapConnect } from "@domains/adapter";
import { decodeBatch, splitBatches, ZONESTREAM } from "@domains/adapter/kafka";
import { advance, cursorOf, emptyState, encodeState, parseProposal, proposalFile } from "@domains/state";
import { main } from "../../../scripts/ingest/run.mjs";
import { USER_AGENT } from "../../../scripts/lib/user-agent.mjs";
import { FakeBroker, makePartition } from "../../../scripts/measure/fixtures/kafka/broker.mjs";
import { buildBatch } from "../../../scripts/measure/fixtures/kafka/build.mjs";
import { run, TOPIC } from "../src/index.ts";
import { BEFORE, END, END_MS, fixtureConnect, input, makeBroker, NEXT_END, noHttp, NOW, PSL, PSL_FILE, START, START_MS } from "./fixtures.ts";

const iso = (ms: number): string => new Date(ms).toISOString().replace(".000Z", "Z");

async function drive(cursor: Cursor, connect: Connect, now: string) {
  const writer = memoryWriter();
  const result = await run(cursor, { connect, fetch: noHttp, now, psl: PSL, userAgent: USER_AGENT, writer });
  return { result, written: writer.written };
}

function ordinaryRunner(dir: string, stateFile: string, recordings: string) {
  return async (outDir: string, now: string, runId: string, replay = recordings) => {
    const output: string[] = [];
    const errors: string[] = [];
    const exit = await main(["--adapter", "oi-cs", "--out", outDir, "--state", stateFile, "--recordings", replay, "--psl", PSL_FILE, "--now", now, "--run", runId], {
      env: { REGISTRY_TOKEN: "fixture", GITHUB_ACTOR: "fixture" },
      tmp: dir,
      oras: () => {
        throw new Error("unexpected registry operation");
      },
      out: (line: string) => output.push(line),
      err: (line: string) => errors.push(line),
    });
    return { exit, output, errors };
  };
}

test("oi-cs durably pins bootstrap through the normal runner before a later invocation can skip a fault", async (t) => {
  const broker = makeBroker([
    input(START_MS - 1000, ["older.example.com"]),
    input(START_MS, ["rejected.example.com"], { seen: (START_MS - 1000) / 1000 }),
    input(START_MS + 60_000, ["kept.example.com"]),
    input(END_MS, ["edge.example.com"]),
  ]);
  const later = iso(Date.parse(NOW) + 60_000);
  const retryAt = iso(Date.parse(NOW) + 120_000);
  const pinned = { offset: BEFORE.offset + 1, through: START };
  const unavailable = tapConnect(fixtureConnect(new FakeBroker({})));
  const failedInitial = await drive(null, unavailable.connect, NOW);
  assert.deepEqual(failedInitial.result.cursor, { bootstrap: START });
  assert.equal(failedInitial.result.errors[0]!.code, "broker");

  const tap = tapConnect(fixtureConnect(broker));
  const initial = await drive(failedInitial.result.cursor, tap.connect, later);
  assert.equal(initial.written.length, 0);
  assert.deepEqual(initial.result.errors, []);
  assert.deepEqual(initial.result.cursor, pinned);
  assert.equal(
    broker.requests.some(({ apiKey }) => apiKey === 1),
    false,
    "initial run never attempts Fetch",
  );
  await drive(pinned, tap.connect, retryAt);

  const dir = mkdtempSync(join(tmpdir(), "domains-oi-cs-continuity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const recordings = join(dir, "recordings");
  const offlineRecordings = join(dir, "fault-recordings");
  const stateFile = join(dir, "state.json");
  mkdirSync(recordings);
  mkdirSync(offlineRecordings);
  writeFileSync(join(recordings, "broker.tcp.json"), encodeTcpRecording({ address: ZONESTREAM, origin: "synthetic", exchanges: tap.exchanges }));
  writeFileSync(join(offlineRecordings, "broker.tcp.json"), encodeTcpRecording({ address: ZONESTREAM, origin: "synthetic", exchanges: unavailable.exchanges }));
  const state = emptyState(NOW);
  writeFileSync(stateFile, encodeState(state));

  const ordinary = ordinaryRunner(dir, stateFile, recordings);

  const fault = join(dir, "fault");
  const failedRun = await ordinary(fault, NOW, "123455", offlineRecordings);
  assert.equal(failedRun.exit, 1, failedRun.errors.join("\n"));
  assert.match(failedRun.output.join("\n"), /fault oi-cs broker/);
  const timeProposal = parseProposal(readFileSync(join(fault, "proposals", proposalFile("oi-cs"))));
  assert.deepEqual(timeProposal.after, { bootstrap: START });
  assert.deepEqual(timeProposal.segments, []);
  assert.deepEqual(timeProposal.raw, []);
  const storedTime = advance(
    state,
    [timeProposal],
    () => {
      throw new Error("unexpected registry reference");
    },
    { now: NOW, run: "123455" },
  );
  assert.equal(storedTime.accepted.length, 1);
  writeFileSync(stateFile, encodeState(storedTime.state));

  const first = join(dir, "first");
  const bootstrap = await ordinary(first, later, "123456");
  assert.equal(bootstrap.exit, 0, bootstrap.errors.join("\n"));
  const proposal = parseProposal(readFileSync(join(first, "proposals", proposalFile("oi-cs"))));
  assert.deepEqual(proposal.after, pinned);
  assert.deepEqual(proposal.segments, []);
  assert.deepEqual(proposal.raw, []);
  const stored = advance(
    storedTime.state,
    [proposal],
    () => {
      throw new Error("unexpected registry reference");
    },
    { now: later, run: "123456" },
  );
  assert.equal(stored.accepted.length, 1);
  assert.deepEqual(cursorOf(stored.state, "oi-cs"), pinned);
  assert.deepEqual(stored.state.owed, []);
  writeFileSync(stateFile, encodeState(stored.state));

  const second = join(dir, "second");
  const retry = await ordinary(second, retryAt, "123457");
  assert.equal(retry.exit, 1, retry.errors.join("\n"));
  assert.match(retry.output.join("\n"), new RegExp(`fault oi-cs seen-outside-window offset ${pinned.offset}\\b`));
  assert.equal(existsSync(join(second, "proposals")), false);
  assert.deepEqual(readFileSync(stateFile), Buffer.from(encodeState(stored.state)));
});

test("oi-cs holds and replays the 116-offset late burst through the ordinary runner", async (t) => {
  // Receipt 46876178308 supplies the cut, endpoints and payload second.
  // Names, intermediate Kafka times and surrounding events are synthetic.
  const cut = Date.parse("2026-12-02T10:30:00Z");
  const baseOffset = 45_811_100_690;
  const seen = cut / 1000;
  const burst = Array.from({ length: 116 }, (_, i) => input(cut + Math.floor((i * 10) / 115), [`late-${i}.example.com`], { seen: seen - 1 }));
  const records = [
    ...burst,
    input(cut + 1992, ["minus-eight.example.com"], { seen: seen + 2 }),
    input(cut + 3000, ["forward.example.com"]),
    input(cut + 3012, ["plus-1012.example.com"], { seen: seen + 2 }),
    input(cut + 600_000, ["exclusive.example.com"]),
  ];
  const partition = makePartition({ baseOffset, records, perBatch: 20, codec: "snappy" });
  const broker = new FakeBroker({ [TOPIC]: [partition] });
  const cursor = { offset: baseOffset, through: iso(cut) };
  const now = iso(cut + 900_000);
  const tap = tapConnect(fixtureConnect(broker));
  const sampled = await drive(cursor, tap.connect, now);
  assert.deepEqual(sampled.result.cursor, cursor);
  assert.deepEqual(sampled.result.segments, []);
  assert.deepEqual(sampled.written, []);

  const dir = mkdtempSync(join(tmpdir(), "domains-oi-cs-late-burst-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const recordings = join(dir, "recordings");
  const stateFile = join(dir, "state.json");
  mkdirSync(recordings);
  writeFileSync(join(recordings, "broker.tcp.json"), encodeTcpRecording({ address: ZONESTREAM, origin: "synthetic", exchanges: tap.exchanges }));
  const before = encodeState({ ...emptyState(now), cursors: { "oi-cs": cursor }, moved: { "oi-cs": { at: now, run: "123456" } } });
  writeFileSync(stateFile, before);
  const ordinary = ordinaryRunner(dir, stateFile, recordings);
  const expectedFault = `fault oi-cs seen-outside-window offset ${baseOffset}: seen ${seen - 1}s, Kafka ${cut}ms, expected [${cursor.through}, ${iso(cut + 600_000)})`;
  const reports: string[] = [];
  for (const runId of ["123457", "123458"]) {
    const outDir = join(dir, runId);
    const replay = await ordinary(outDir, now, runId);
    assert.equal(replay.exit, 1, replay.errors.join("\n"));
    assert.ok(replay.output.includes(expectedFault), replay.output.join("\n"));
    assert.ok(replay.output.includes("no proposal: no segment was written and the cursor did not move"));
    assert.equal(existsSync(join(outDir, "proposals")), false);
    assert.deepEqual(readdirSync(join(outDir, "work", "oi-cs")), []);
    const report = replay.output.find((line) => line.startsWith("stats oi-cs "));
    assert.ok(report);
    reports.push(report);
  }
  assert.equal(reports[0], reports[1]);
  const stats = JSON.parse(reports[0]!.slice("stats oi-cs ".length)) as Record<string, number>;
  assert.equal(stats.messages, 119);
  assert.equal(stats.start_offset, baseOffset);
  assert.equal(stats.ownership_scan_stop_offset, baseOffset + 119);
  assert.equal(stats.ownership_first_envelope_offset, baseOffset);
  assert.equal(stats.ownership_last_envelope_offset, baseOffset + 119);
  assert.equal(stats.ownership_seen_before_start, 116);
  assert.equal(stats.ownership_start_cut_min_offset, baseOffset + 116);
  assert.equal(stats.ownership_start_cut_max_offset, baseOffset + 116);
  assert.equal(stats.kafka_minus_seen_min_ms, -8);
  assert.equal(stats.kafka_minus_seen_max_ms, 1012);
  assert.equal(stats.seen_backsteps, 1);

  // Drive the suffix with a supplied fence, as if the earlier pack had been
  // repaired. The real held checkpoint is still the original offset.
  const fence = { ...cursor, offset: stats.ownership_start_cut_min_offset! };
  const resumed = await drive(fence, fixtureConnect(broker), now);
  assert.deepEqual(resumed.result.errors, []);
  assert.deepEqual(resumed.result.cursor, { offset: baseOffset + 119, through: iso(cut + 600_000) });
  const [names, domains] = resumed.written;
  assert.deepEqual(names!.segment.cursorBefore, fence);
  assert.deepEqual(domains!.segment.cursorBefore, fence);
  assert.deepEqual(names!.raw, domains!.raw);
  const envelopes = splitBatches(names!.raw!).batches;
  assert.equal(envelopes.length, 1);
  assert.deepEqual(envelopes[0]!.bytes, new Uint8Array(partition.batches.at(-1)!.bytes));
  const decoded = decodeBatch(envelopes[0]!.bytes).records;
  assert.equal(decoded[0]!.offset, baseOffset + 100);
  assert.equal(decoded.at(-1)!.offset, baseOffset + 119);
  assert.deepEqual(
    names!.records.map((r) => r.key),
    ["com.example.forward", "com.example.minus-eight", "com.example.plus-1012"],
  );
  assert.deepEqual(
    decoded.filter((r) => r.offset >= fence.offset && r.offset < baseOffset + 119).map((r) => r.offset),
    [baseOffset + 116, baseOffset + 117, baseOffset + 118],
  );
  assert.deepEqual(readFileSync(stateFile), Buffer.from(before));
});

test("oi-cs progresses through broker-proven quiet windows without emitting public coverage", async () => {
  const next = Date.parse(NEXT_END);
  const broker = makeBroker([input(next, ["next.example.com"]), input(next + 1000, ["later.example.com"]), input(next + 600_000, ["edge.example.com"])]);
  const first = await drive(BEFORE, fixtureConnect(broker), NOW);
  const second = await drive(first.result.cursor, fixtureConnect(broker), NOW);
  assert.deepEqual(first.result.cursor, { ...BEFORE, through: END });
  assert.deepEqual(second.result.cursor, { ...BEFORE, through: NEXT_END });
  for (const quiet of [first, second]) {
    assert.deepEqual(quiet.result.errors, []);
    assert.deepEqual(quiet.result.segments, []);
    assert.deepEqual(quiet.written, []);
    assert.equal(quiet.result.gaps, undefined);
    assert.ok((quiet.result.stats.quiet_s ?? 0) > 0);
  }
  assert.equal(
    broker.requests.some(({ apiKey }) => apiKey === 1),
    false,
    "quiet boundaries do not consume the next offset",
  );

  const active = await drive(second.result.cursor, fixtureConnect(broker), NOW);
  assert.deepEqual(active.result.errors, []);
  assert.deepEqual(
    active.written.map(({ segment }) => segment.window.start),
    [NEXT_END, NEXT_END],
  );
  assert.deepEqual(
    active.written[0]!.records.map(({ key }) => key),
    ["com.example.later", "com.example.next"],
  );
});

test("oi-cs holds when an event at the exclusive end interleaves the two payload windows", async () => {
  const broker = makeBroker([
    input(START_MS, ["inside.example.com"]),
    input(END_MS - 8, ["at-edge.example.com"], { seen: END_MS / 1000 }),
    input(END_MS - 1, ["still-inside.example.com"]),
    input(END_MS, ["later.example.com"]),
  ]);
  const rejected = await drive(BEFORE, fixtureConnect(broker), NOW);
  assert.equal(rejected.result.errors[0]?.code, "seen-outside-window");
  assert.deepEqual(rejected.result.cursor, BEFORE);
  assert.deepEqual(rejected.written, []);
  assert.equal(rejected.result.stats.ownership_scan_stop_offset, BEFORE.offset + 3);
  assert.equal(rejected.result.stats.ownership_seen_at_or_after_end, 1);
  assert.equal(rejected.result.stats.ownership_end_cut_min_offset, BEFORE.offset + 3);
  assert.equal(rejected.result.stats.ownership_end_cut_max_offset, BEFORE.offset + 1);
});

async function assertIncompleteOwnership(broker: FakeBroker, code: string) {
  const held = await drive(BEFORE, fixtureConnect(broker), NOW);
  assert.equal(held.result.errors[0]?.code, code, held.result.errors[0]?.detail);
  assert.equal(held.result.stats.ownership_seen_before_start, 1);
  assert.equal(held.result.stats.ownership_scan_stop_offset, undefined);
  assert.equal(held.result.stats.ownership_start_cut_min_offset, undefined);
  assert.equal(held.result.stats.ownership_start_cut_max_offset, undefined);
  assert.deepEqual(held.result.cursor, BEFORE);
  assert.deepEqual(held.written, []);
  return held.result.stats;
}

test("oi-cs reports no ownership cut if a later batch fails CRC or exceeds the decode budget", async () => {
  const records = [input(START_MS, ["late.example.com"], { seen: START_MS / 1000 - 1 }), input(START_MS + 1000, ["corrupt.example.com"]), input(END_MS, ["exclusive.example.com"])];
  const first = makePartition({ baseOffset: BEFORE.offset, records: records.slice(0, 1) });
  const oversized = makePartition({
    baseOffset: BEFORE.offset + 1,
    records: [records[1]!, { timestamp: END_MS, value: Buffer.alloc(8 * 1024 * 1024) }],
  });
  // The oversized record is beyond the selected stop but shares the last
  // batch with a selected offset. The decode budget covers the whole batch.
  const limited = new FakeBroker({ [TOPIC]: [{ ...oversized, earliest: first.earliest, batches: [...first.batches, ...oversized.batches] }] });
  await assertIncompleteOwnership(makeBroker(records, 1, {}, [BEFORE.offset + 1]), "decode");
  await assertIncompleteOwnership(limited, "decode-limit");
});

test("oi-cs holds without a complete cut at the cumulative Fetch and scan decode limits", async () => {
  const value = Buffer.alloc(6 * 1024 * 1024);
  const first = makePartition({ baseOffset: BEFORE.offset, records: [input(START_MS, ["late.example.com"], { seen: START_MS / 1000 - 1 })] });
  function repeatedControls(count: number) {
    const base = BEFORE.offset + 1;
    const time = START_MS + 1000;
    const template = buildBatch({ baseOffset: base, records: [{ timestamp: time, value }], control: true });
    const batches = Array.from({ length: count }, (_, i) => {
      const offset = base + i;
      const bytes = Buffer.from(template);
      // Kafka places the base offset outside the batch CRC.
      bytes.writeBigInt64BE(BigInt(offset), 0);
      return { baseOffset: offset, lastOffset: offset, timestamps: [time], bytes };
    });
    const end = makePartition({ baseOffset: base + count, records: [input(END_MS, ["exclusive.example.com"])] });
    return new FakeBroker({ [TOPIC]: [{ ...end, earliest: first.earliest, batches: [...first.batches, ...batches, ...end.batches] }] });
  }

  // The three highly compressed batches fit into one Fetch frame, but
  // only two fit its decoded-byte allowance.
  const singleFetch = repeatedControls(3);
  assert.equal((await assertIncompleteOwnership(singleFetch, "decode-limit")).control_records, 2);
  assert.equal(singleFetch.requests.filter(({ apiKey }) => apiKey === 1).length, 1);

  // A deterministic noisy prefix makes each frame carry one 6 MiB batch.
  // Each decode fits the frame budget, but the sixteenth exceeds the scan cap.
  let seed = 42;
  for (let i = 0; i < 320_000; i += 1) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    value[i] = seed & 0xff;
  }
  const manyFetches = repeatedControls(16);
  assert.equal((await assertIncompleteOwnership(manyFetches, "decode-limit")).control_records, 15);
  assert.equal(manyFetches.requests.filter(({ apiKey }) => apiKey === 1).length, 16);
});
