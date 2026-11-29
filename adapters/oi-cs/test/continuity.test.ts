import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Connect, type Cursor, encodeTcpRecording, memoryWriter, tapConnect } from "@domains/adapter";
import { ZONESTREAM } from "@domains/adapter/kafka";
import { advance, cursorOf, emptyState, encodeState, parseProposal, proposalFile } from "@domains/state";
import { main } from "../../../scripts/ingest/run.mjs";
import { USER_AGENT } from "../../../scripts/lib/user-agent.mjs";
import { FakeBroker } from "../../../scripts/measure/fixtures/kafka/broker.mjs";
import { run } from "../src/index.ts";
import { BEFORE, END, END_MS, fixtureConnect, input, makeBroker, NEXT_END, noHttp, NOW, PSL, PSL_FILE, START, START_MS } from "./fixtures.ts";

const iso = (ms: number): string => new Date(ms).toISOString().replace(".000Z", "Z");

async function drive(cursor: Cursor, connect: Connect, now: string) {
  const writer = memoryWriter();
  const result = await run(cursor, { connect, fetch: noHttp, now, psl: PSL, userAgent: USER_AGENT, writer });
  return { result, written: writer.written };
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

  async function ordinary(outDir: string, now: string, runId: string, replay = recordings) {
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
  }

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

test("oi-cs holds the cursor when a fetched payload names the exclusive window end", async () => {
  const broker = makeBroker([input(START_MS, ["inside.example.com"]), input(START_MS + 1000, ["at-edge.example.com"], { seen: END_MS / 1000 }), input(END_MS, ["later.example.com"])]);
  const rejected = await drive(BEFORE, fixtureConnect(broker), NOW);
  assert.equal(rejected.result.errors[0]?.code, "seen-outside-window");
  assert.deepEqual(rejected.result.cursor, BEFORE);
  assert.deepEqual(rejected.written, []);
});
