import assert from "node:assert/strict";
import { test } from "node:test";
import { type Basis, canonicalJson, validateRegistry } from "@domains/adapter";
import { classOf, feedRowOf, rowMatches, sourceTable } from "@domains/feed";
import { repoOf } from "@domains/ghcr";
import { BloomFilter, HashDelta } from "@domains/ledger";
import {
  BASIS,
  DOMAINS_CODEC,
  type DomainRecord,
  FEED_CODEC,
  FEED_PROVISIONAL,
  FEED_SUSPECT,
  type FeedRecord,
  MemorySink,
  mergePacks,
  PackReader,
  partsSource,
  timeCodecOf,
  writePack,
} from "@domains/pack";
import { nodeCompress } from "@domains/pack/node";
import { buildDay, dayOf, joinInputs } from "../src/daily.ts";
import { eventFactsOf } from "../src/facts.ts";
import { buildHour, type HourOptions, hourOf, membershipOf, planHour } from "../src/hour.ts";
import { QUARANTINED_INPUTS_ANNOTATION } from "../src/manifest.ts";
import { planTier } from "../src/plan.ts";
import { mergeSpan } from "../src/range.ts";
import { blobOf, checkLeaf, checkReceipt, type LeafScope, type ReceiptScope, receiptFor, receiptPin, registrationOf, registryPin } from "../src/verdict.ts";
import { collect, domain, PSL, secs, segment, tierPack } from "./daily-helpers.ts";
import { bits, checkDayDomainInputs, checkedFeed, rawRegistry, registry, type Retained, type Verified, verifyRetained, writtenFeed } from "./verdict-fixture.ts";

const HOUR = hourOf("2026101905");
const DAY = dayOf("2026-10-19");
const NEXT = dayOf("2026-10-20");
const spanOf = ({ start, end }: { start: string; end: string }) => ({ start, end });
const context = { psl: PSL, registry: registryPin(registry), producer: { revision: "549e8bb+scratch-receipt-prototype", run: "fixture" } };
const CLAIM = 1 << BASIS["nrd-ct+rdap"];
const KEY_ONE = "com.level-one-synthetic";
const KEY_TEN = "com.level-ten-synthetic";
const KEY_CT = "com.ct-only-synthetic";
const KEY_LIST = "com.confirmed-list-synthetic";
const KEY_OLD = "com.retracted-synthetic";
const KEY_DEMOTED = "com.demoted-synthetic";
const KEY_QUARANTINE = "com.quarantined-synthetic";
const CONFIRMED = "oi-nrd-confirmed";

const encode = (value: unknown) => new TextEncoder().encode(canonicalJson(value));
const nrd = (key: string, source: string, at: number, basis: Basis, confidence: number, evidenceAt = at): DomainRecord => {
  const record = domain(key, source, at);
  const tier = basis === "zone" || basis === "rdap" ? 1 : basis === "ct-first" ? 3 : 2;
  return { ...record, evidence: [{ tier, basis: BASIS[basis], source: record.sources[0].bit, at: evidenceAt, confidence }] };
};
const reg = (key: string, at: number, confidence: number) => nrd(key, CONFIRMED, at, "nrd-ct+rdap", confidence);
const keepList = (key: string, at: number) => nrd(key, CONFIRMED, at, "nrd-list", 7);
const verifyDomain = (p: Retained & { readonly digest: string }, segment = true) => verifyRetained(repoOf(segment ? "obs" : "names"), p.digest, p, DOMAINS_CODEC);
const sinks = () => ({ key: new MemorySink(), time: new MemorySink() });
const factsOf = (inputs: readonly Verified<DomainRecord>[]) => eventFactsOf(inputs.flatMap((p) => (p.facts === null ? [] : [p.facts])));

async function hour(inputs: readonly Verified<DomainRecord>[]) {
  const opts = inputs.map(({ entry, json, idx }) => ({ tag: entry.tag, digest: entry.manifest, json, idx }));
  const plan = planHour(opts, HOUR, registry.sources);
  assert.equal(plan.verdict, "ready", plan.reason);
  const admitted = plan.inputs.map((entry) => {
    const input = inputs.find((p) => p.entry.manifest === entry.manifest);
    assert.ok(input);
    return input;
  });
  const f = BloomFilter.forKeys(1, { asOf: HOUR.t0 });
  const filter = f.encode();
  const delta = HashDelta.empty(f).encode();
  const scope: LeafScope = { ...context, kind: "hour", span: spanOf(HOUR), admitted: admitted.map((p) => p.pin), filter: blobOf(filter), delta: blobOf(delta) };
  const checked = checkLeaf(scope, registry);
  const sink = sinks();
  const built = await buildHour(
    admitted.map((p) => p.reader),
    membershipOf(filter, delta, HOUR),
    {
      hour: HOUR,
      registry: registry.sources,
      compress: nodeCompress,
      sink: sink.key,
      time: { sink: sink.time },
      recordsPerBlock: 2,
      facts: factsOf(admitted),
      checkEvent: checked.checkEvent,
    },
  );
  const bytes = writtenFeed(built, sink.key, sink.time, "h", scope.span, plan.sources);
  const verified = await checkedFeed(bytes, FEED_CODEC);
  const receipt = receiptFor(scope, verified.descriptor, bytes.copies, checked.checked());
  return { built, bytes, scope, verified, receipt, approved: receiptPin(receipt) };
}

async function day(date: typeof DAY, candidates: readonly Verified<DomainRecord>[], base: readonly Verified<DomainRecord>[], carry: readonly Verified<FeedRecord>[]) {
  checkDayDomainInputs(candidates, date.start, date.end);
  for (const { entry } of base) assert.ok(entry.span.end <= date.start, "base is earlier than the day");
  for (const { entry } of carry) assert.ok(entry.tier === "h" && entry.span.start >= date.start && entry.span.end <= date.end, "carry is from the day");
  const chosen = joinInputs(
    candidates.map((p) => p.entry),
    candidates,
  );
  const basePins = base.map((p) => p.pin);
  const carryPins = carry.map((p) => p.pin);
  const fakeRoot = { fixture: "test-day-plan", day: date.start, domains: candidates.map((p) => p.pin), basePins, carryPins };
  const scope: LeafScope = {
    ...context,
    kind: "day",
    span: spanOf(date),
    planningRoot: blobOf(encode(fakeRoot)).digest,
    admitted: chosen.readers.map((p) => p.pin),
    excluded: chosen.left.map(({ repo, manifest }) => {
      const selected = candidates.find((p) => p.pin.repo === repo && p.pin.manifest === manifest);
      assert.ok(selected);
      return selected.pin;
    }),
    base: basePins,
    carry: carryPins,
  };
  const checked = checkLeaf(scope, registry);
  const sink = sinks();
  const built = await buildDay({
    day: date,
    registry: registry.sources,
    compress: nodeCompress,
    sink: sink.key,
    time: { sink: sink.time },
    recordsPerBlock: 2,
    records: () =>
      mergePacks(
        chosen.readers.map((p) => p.reader),
        DOMAINS_CODEC,
      ),
    base: base.map((p) => p.reader),
    carry: mergePacks(
      carry.map((p) => p.reader),
      FEED_CODEC,
    ),
    facts: factsOf(chosen.readers),
    checkEvent: checked.checkEvent,
  });
  const sources = [...new Set([...chosen.sources, ...carry.flatMap((p) => p.entry.sources)])].sort();
  const bytes = writtenFeed(built, sink.key, sink.time, "d", scope.span, sources);
  const verified = await checkedFeed(bytes, FEED_CODEC);
  const receipt = receiptFor(scope, verified.descriptor, bytes.copies, checked.checked());
  return { built, bytes, scope, verified, receipt, approved: receiptPin(receipt) };
}

async function compact(children: readonly Awaited<ReturnType<typeof day>>[]) {
  const live = { datasets: { feed: children.map((p) => p.verified.entry) }, gaps: { [CONFIRMED]: ["2026-10-21", "2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25"] } };
  const plan = planTier(live, "feed", "w", DAY.start, { expected: [] });
  assert.equal(plan.verdict, "ready", plan.reason);
  const inputs = plan.inputs.map((entry) => {
    const selected = children.find((p) => p.verified.entry.manifest === entry.manifest);
    assert.ok(selected, "child receipt required");
    checkReceipt(selected.receipt, selected.approved, selected.scope, registry, selected.verified.descriptor);
    return selected;
  });
  const scope: ReceiptScope = { ...context, kind: "merge", span: plan.span, children: inputs.map((p) => ({ input: p.verified.pin, receipt: p.approved })) };
  const readers = inputs.map((p) => p.verified.reader);
  const sink = sinks();
  const summary = await mergeSpan(readers, FEED_CODEC, sink.key, { compress: nodeCompress, cuts: ["com.level-one-synthetic"], recordsPerBlock: 2, pageEntries: 2 });
  const ranged = await PackReader.open(summary.idx, partsSource(sink.key.parts()), FEED_CODEC);
  const timeCodec = timeCodecOf(FEED_CODEC.id);
  assert.ok(timeCodec);
  const rows = await collect(ranged.scan());
  const timeRows = [...rows].sort((a, b) => a.firstSeen - b.firstSeen || (a.key < b.key ? -1 : 1));
  const time = await writePack(timeRows, { codec: timeCodec, compress: nodeCompress, sink: sink.time, recordsPerBlock: 2 });
  const bytes = writtenFeed({ summary, time }, sink.key, sink.time, "w", scope.span, plan.sources);
  const verified = await checkedFeed(bytes, FEED_CODEC);
  // Compare every retained key-copy row to the canonical child merge. The
  // reader independently checked every time-copy row against its key row.
  assert.deepEqual(await collect(verified.reader.scan()), await collect(mergePacks(readers, FEED_CODEC)));
  const receipt = receiptFor(scope, verified.descriptor, bytes.copies, { rows: rows.length, claims: rows.filter((row) => registrationOf(row) !== null).length });
  return { bytes, scope, verified, receipt, approved: receiptPin(receipt) };
}

async function history() {
  const at = (delta: number) => HOUR.t0 + delta;
  const earlyEnd = "2026-10-19T05:30:00Z";
  const early = await segment(CONFIRMED, HOUR.start, earlyEnd, [reg(KEY_ONE, at(22), 1), reg(KEY_TEN, at(29), 10), reg(KEY_OLD, at(30), 6), keepList(KEY_LIST, at(40))]);
  const late = await segment(CONFIRMED, earlyEnd, HOUR.end, [reg(KEY_DEMOTED, at(1830), 3)], { facts: [{ key: KEY_DEMOTED, cert_age: 8 * 86400 }] });
  const ct = await segment("ct-le", HOUR.start, HOUR.end, [domain(KEY_CT, "ct-le", at(7)), domain(KEY_TEN, "ct-le", at(9))]);
  const hourly = await hour(await Promise.all([ct, late, early].map((p) => verifyDomain(p))));
  const net = await segment("oi-nrd", HOUR.start, HOUR.end, [nrd(KEY_DEMOTED, "oi-nrd", at(1830), "nrd-list", 0)]);
  const quarantined = await segment(CONFIRMED, earlyEnd, HOUR.end, [reg(KEY_DEMOTED, at(1830), 3), reg(KEY_QUARANTINE, at(1840), 1)], { quarantine: true });
  const previous = await tierPack("domains", "d", "2026-10-18T00:00:00Z", [domain(KEY_OLD, CONFIRMED, secs("2026-10-18T01:00:00Z"))], { sources: [CONFIRMED] });
  const daily = await day(DAY, await Promise.all([ct, early, net, quarantined].map((p) => verifyDomain(p))), [await verifyDomain(previous, false)], [hourly.verified]);
  const second = await segment(CONFIRMED, NEXT.start, NEXT.end, [reg(KEY_TEN, NEXT.t0 + 35, 2)]);
  const next = await day(NEXT, [await verifyDomain(second)], [], []);
  const weekly = await compact([daily, next]);
  return { hourly, daily, next, weekly, quarantined, early };
}

let fixture: ReturnType<typeof history>;
const scenario = () => (fixture ??= history());
const rowAt = async (pack: Verified<FeedRecord>, key: string) => {
  const row = await pack.reader.get(key);
  assert.ok(row, key);
  return row;
};

test("verdict: real hour and day outputs preserve only the admitted registration claims", async () => {
  const { hourly, daily } = await scenario();
  for (const pack of [hourly, daily]) checkReceipt(pack.receipt, pack.approved, pack.scope, registry, pack.verified.descriptor);
  assert.equal(hourly.receipt.claims, 4);
  assert.equal(daily.receipt.claims, 2);
  assert.equal(daily.built.carry.retracted, 1);
  assert.equal(daily.scope.kind === "day" && daily.scope.excluded.length, 1);
  assert.equal(await daily.verified.reader.get(KEY_OLD), null);
  assert.equal(await daily.verified.reader.get(KEY_QUARANTINE), null);
  assert.deepEqual(registrationOf(await rowAt(hourly.verified, KEY_DEMOTED)), { basis: "nrd-ct+rdap", confidence: 3, sources: [CONFIRMED] });
  const demoted = await rowAt(daily.verified, KEY_DEMOTED);
  assert.equal(registrationOf(demoted), null);
  assert.equal(demoted.feedFlags & FEED_SUSPECT, FEED_SUSPECT);
  const one = await rowAt(daily.verified, KEY_ONE);
  const ten = await rowAt(daily.verified, KEY_TEN);
  assert.deepEqual(registrationOf(one), { basis: "nrd-ct+rdap", confidence: 1, sources: [CONFIRMED] });
  assert.deepEqual(registrationOf(ten), { basis: "nrd-ct+rdap", confidence: 10, sources: [CONFIRMED] });
  assert.notEqual(classOf(ten), "registered-confirmed");
  assert.deepEqual(ten.sources, [3, 5]);
  assert.ok((await rowAt(hourly.verified, KEY_ONE)).feedFlags & FEED_PROVISIONAL);
  assert.equal(one.feedFlags & FEED_PROVISIONAL, 0);
  const ct = await rowAt(daily.verified, KEY_CT);
  const list = await rowAt(daily.verified, KEY_LIST);
  assert.equal(registrationOf(ct), null);
  assert.equal(registrationOf(list), null);
  assert.equal(list.confidence, 0);
  assert.equal(rowMatches(ct, { basis: "claimed" }), false);
  assert.equal(rowMatches(list, { basis: "claimed" }), true);
  assert.equal(rowMatches(list, { basis: "registered" }), false);
  assert.equal(rowMatches(ten, { basis: "registered", minConfidence: 10 }), true);
  assert.equal(rowMatches(ten, { basis: "registered", minConfidence: 9 }), false);
});

test("verdict: canonical weekly merge binds both copies and keeps the strongest child claim", async (t) => {
  const { hourly, daily, next, weekly } = await scenario();
  const merged = await rowAt(weekly.verified, KEY_TEN);
  assert.equal(merged.firstSeen, (await rowAt(daily.verified, KEY_TEN)).firstSeen);
  assert.equal(registrationOf(merged)?.confidence, 2);
  assert.equal((await rowAt(next.verified, KEY_TEN)).confidence, 2);
  assert.equal(weekly.scope.kind === "merge" && weekly.scope.children.length, 2);
  assert.equal(weekly.receipt.claims, 2);
  checkReceipt(weekly.receipt, weekly.approved, weekly.scope, registry, weekly.verified.descriptor);
  await assert.rejects(compact([{ ...daily, receipt: { ...daily.receipt, claims: 0 } }, next]), /unapproved receipt/);
  for (const p of [hourly, daily, next, weekly]) {
    t.diagnostic(JSON.stringify({ tier: p.verified.entry.tier, rows: p.verified.entry.count, claims: p.receipt.claims, manifest: p.bytes.digest, receipt: p.approved }));
  }
});

test("verdict: a domains day that absorbed quarantine requires the original inputs", async () => {
  const absorbed = await tierPack("domains", "d", DAY.start, [reg(KEY_QUARANTINE, DAY.t0 + 5, 1)], {
    sources: [CONFIRMED],
    annotations: { [QUARANTINED_INPUTS_ANNOTATION]: CONFIRMED },
  });
  const verified = await verifyDomain(absorbed, false);
  await assert.rejects(day(DAY, [verified], [], []), /absorbed day requires original inputs/);
});

test("verdict: the receipt rejects alternate lineage, registry semantics and retained copies", async () => {
  const { hourly, daily } = await scenario();
  const { receipt, scope, verified, approved } = daily;
  assert.equal(scope.kind, "day");
  if (scope.kind !== "day") throw new Error("expected a day scope");
  const wrongLineage = { ...scope, carry: [], base: [] };
  assert.throws(() => checkReceipt(receipt, approved, wrongLineage, registry, verified.descriptor), /input scope differs/);
  assert.throws(() => checkReceipt({ ...receipt, scope: wrongLineage }, approved, wrongLineage, registry, verified.descriptor), /unapproved receipt/);
  assert.throws(() => checkReceipt(hourly.receipt, approved, hourly.scope, registry, hourly.verified.descriptor), /unapproved receipt/);
  const other = rawRegistry();
  other.sources.find((source: { id: string }) => source.id === CONFIRMED).parser = "oi-nrd/999";
  const changed = validateRegistry(other, bits);
  assert.throws(() => checkReceipt(receipt, approved, scope, changed, verified.descriptor), /serving registry differs/);
  const tagsSameCopies = { ...verified.descriptor, pack: { ...verified.entry, manifest: hourly.verified.entry.manifest } };
  assert.throws(() => checkReceipt(receipt, approved, scope, registry, tagsSameCopies), /retained output differs/);
  assert.throws(() => checkReceipt(receipt, approved, scope, registry, { ...verified.descriptor, dataset: "new-name" }), /needs both feed copies/);
  assert.throws(() => receiptFor(scope, verified.descriptor, hourly.bytes.copies, { rows: verified.entry.count, claims: 2 }), /retained copies differ/);
  const time = daily.bytes.retained.time;
  const damaged = { ...time, idx: Uint8Array.from(time.idx) };
  damaged.idx[damaged.idx.length - 1] ^= 1;
  await assert.rejects(verifyRetained(daily.bytes.repo, daily.bytes.digest, { ...daily.bytes.retained, time: damaged }, FEED_CODEC), /time\.idx bytes/);
  await assert.rejects(verifyRetained(daily.bytes.repo, hourly.bytes.digest, daily.bytes.retained, FEED_CODEC), /manifest digest/);
});

test("verdict: unsupported origins and malformed singleton tuples fail at the hour event seam", async () => {
  const confirmed = await segment(CONFIRMED, HOUR.start, HOUR.end, [keepList(KEY_LIST, HOUR.t0 + 5)]);
  const alternate = await segment("oi-nrd", HOUR.start, HOUR.end, [nrd(KEY_LIST, "oi-nrd", HOUR.t0 + 5, "nrd-ct+rdap", 1)]);
  await assert.rejects(hour(await Promise.all([confirmed, alternate].map((p) => verifyDomain(p)))), /unsupported OpenINTEL claim evidence/);
  for (const [basis, level, when] of [
    ["zone", 0, HOUR.t0],
    ["rdap", 0, HOUR.t0],
    ["rdap", 0, HOUR.t0 - 1],
    ["nrd-ct+rdap", 0, HOUR.t0],
    ["nrd-ct+rdap", 11, HOUR.t0],
  ] as const) {
    const scope: LeafScope = { ...context, kind: "hour", span: spanOf(HOUR), admitted: [], filter: context.registry, delta: context.registry };
    const checked = checkLeaf(scope, registry);
    const event = nrd(KEY_LIST, CONFIRMED, HOUR.t0 + 1, basis, level, when);
    assert.throws(
      () => feedRowOf(event, { table: sourceTable(registry.sources), window: { t0: HOUR.t0, t1: HOUR.t1 }, checkEvent: checked.checkEvent }, true),
      /unsupported (OpenINTEL claim|zone or rdap) evidence/,
    );
  }
  const { hourly, early } = await scenario();
  const wrongPolicy = rawRegistry();
  wrongPolicy.sources.find((source: { id: string }) => source.id === "oi-nrd").basis.push("nrd-ct+rdap");
  assert.throws(() => registryPin(validateRegistry(wrongPolicy, bits)), /outside the singleton policy/);
  const good = await rowAt(hourly.verified, KEY_ONE);
  assert.throws(() => registrationOf({ ...good, sources: [5] }), /invalid singleton tuple/);
  assert.throws(() => registrationOf({ ...good, basis: 0 }), /confidence without a registry claim/);
  assert.throws(() => registrationOf({ ...good, basis: CLAIM, confidence: 11 }), /invalid singleton tuple/);
  assert.equal(hourly.scope.kind, "hour");
  if (hourly.scope.kind !== "hour") throw new Error("expected an hour scope");
  const checked = checkLeaf(hourly.scope, registry);
  const actual = early.reader;
  const event = await actual.get(KEY_ONE);
  assert.ok(event);
  assert.throws(() => checked.checkEvent(event, good, { t0: HOUR.t1, t1: HOUR.t1 + 3600 }), /outside the verified producer window/);
  assert.throws(() => checked.checkEvent(event, { ...good, confidence: 2 }, { t0: HOUR.t0, t1: HOUR.t1 }), /differs from the qualifying input evidence/);
});

test("verdict: an observer cannot rewrite a checked claim before writing either copy", async () => {
  const input = await verifyDomain(await segment(CONFIRMED, HOUR.start, HOUR.end, [reg(KEY_ONE, HOUR.t0 + 30, 1)]));
  const membership = BloomFilter.forKeys(1, { asOf: HOUR.t0 });
  const filter = membership.encode();
  const delta = HashDelta.empty(membership).encode();
  const scope: LeafScope = { ...context, kind: "hour", span: spanOf(HOUR), admitted: [input.pin], filter: blobOf(filter), delta: blobOf(delta) };
  const checked = checkLeaf(scope, registry);
  const build = async (checkEvent?: HourOptions["checkEvent"]) => {
    const sink = sinks();
    const built = await buildHour([input.reader], membershipOf(filter, delta, HOUR), {
      hour: HOUR,
      registry: registry.sources,
      compress: nodeCompress,
      sink: sink.key,
      time: { sink: sink.time },
      recordsPerBlock: 2,
      ...(checkEvent === undefined ? {} : { checkEvent }),
    });
    return writtenFeed(built, sink.key, sink.time, "h", scope.span, [CONFIRMED]);
  };
  const ordinary = await build();
  let rewritten: boolean | undefined;
  const observed = await build((event, row, window) => {
    checked.checkEvent(event, row, window);
    rewritten = Reflect.set(row, "confidence", 9);
  });
  const retained = await checkedFeed(observed, FEED_CODEC);
  const receipt = receiptFor(scope, retained.descriptor, observed.copies, checked.checked());
  checkReceipt(receipt, receiptPin(receipt), scope, registry, retained.descriptor);
  assert.equal((await rowAt(retained, KEY_ONE)).confidence, 1);
  assert.equal(rewritten, false);
  assert.equal(receipt.claims, 1);
  assert.deepEqual(observed.copies, ordinary.copies);
  assert.equal(observed.digest, ordinary.digest);
});

test("verdict: the observer sees the frozen inputs used by confidence without a builder receiver", () => {
  const event = {
    ...reg(KEY_ONE, HOUR.t0 + 10, 1),
    facts: { certAges: [{ bit: 3, seconds: 8 * 86400 }], rdapCreated: [{ bit: 3, date: "2025-12-31" }] },
  };
  const window = { t0: HOUR.t0, t1: HOUR.t1 };
  const expectedEvent = structuredClone(event);
  const expectedWindow = { ...window };
  let receiver: unknown;
  let changes: boolean[] = [];
  const ordinary = feedRowOf(event, { table: sourceTable(registry.sources), window }, true);
  const observed = feedRowOf(
    event,
    {
      table: sourceTable(registry.sources),
      window,
      checkEvent(snapshot, row, span) {
        receiver = this;
        assert.deepEqual(snapshot, expectedEvent);
        assert.deepEqual(row, ordinary);
        assert.deepEqual(span, expectedWindow);
        const facts = snapshot.facts;
        assert.ok(facts?.certAges && facts.rdapCreated);
        const { certAges, rdapCreated } = facts;
        changes = [
          Reflect.set(snapshot.sources[0], "first", 0),
          Reflect.set(snapshot.sources, 0, null),
          Reflect.set(snapshot.evidence[0], "confidence", 9),
          Reflect.set(snapshot.evidence, 0, null),
          Reflect.set(certAges[0], "seconds", 0),
          Reflect.set(certAges, 0, null),
          Reflect.set(rdapCreated[0], "date", "1970-01-01"),
          Reflect.set(rdapCreated, 0, null),
          Reflect.set(facts, "certAges", []),
          Reflect.set(snapshot, "key", "com.rewritten-synthetic"),
          Reflect.set(row.sources, 0, 5),
          Reflect.set(span, "t1", HOUR.t1 + 1),
        ];
      },
    },
    true,
  );
  assert.deepEqual(changes, Array<boolean>(12).fill(false));
  assert.equal(receiver, undefined);
  assert.deepEqual(event, expectedEvent);
  assert.deepEqual(window, expectedWindow);
  assert.deepEqual(observed, ordinary);
});
