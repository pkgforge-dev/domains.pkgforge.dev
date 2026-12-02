import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { artifactType, repoOf, SOURCE_URL } from '@domains/ghcr';
import { PSL, PSL_FILE, fixtureConnect, input } from '../../adapters/oi-cs/test/fixtures.ts';
import { TOPIC } from '../../adapters/oi-cs/src/index.ts';
import { DEFAULT_URL, MAX_BYTES } from '../ref/fetch-psl.mjs';
import { FakeBroker, makePartition } from './fixtures/kafka/broker.mjs';
import { buildBatch, frame, listOffsetsResponse } from './fixtures/kafka/build.mjs';
import { loadPinnedPsl, main } from './oi-cs-skew-cli.mjs';
import { cutTimes, LIMITS, measure, sha256 } from './oi-cs-skew.mjs';

const ANCHOR = '2026-12-02T00:00:00.000Z';
const TIMES = cutTimes(ANCHOR);
const NOW = Date.parse(ANCHOR) + 1000;
const WINDOW = 600_000;
const FIRST = 42_000_000_000;
const PSL_BYTES = readFileSync(PSL_FILE);
const OFFLINE_PIN = { psl: PSL, manifest: `sha256:${'1'.repeat(64)}` };
const SMALL = { ...LIMITS, offsets_per_side: 3, offsets: 60 };

function buildPartition(transform = () => {}) {
  let offset = FIRST;
  const batches = [];
  const spans = [];
  const append = (records, encoding) => {
    const bytes = buildBatch({ baseOffset: offset, records, codec: 'snappy', ...encoding });
    const timestamps = records.map((r) => (encoding?.logAppendTime ? records.at(-1).timestamp : r.timestamp));
    const batch = { baseOffset: offset, lastOffset: offset + records.length - 1, timestamps, bytes };
    batches.push(batch);
    offset += records.length;
  };
  append([input(TIMES[0] - WINDOW - 1, ['retention.example.com'])]);
  for (const cut of TIMES) {
    const base = offset;
    const firstBatch = batches.length;
    const left = [
      [[input(cut - 60_000, ['excluded.example.com']), input(cut - 3000, ['before.example.com'])]],
      [[input(cut - 2000, ['control.example.com'])], { codec: 'none', control: true }],
      [[input(cut - 1000, ['*.late.example.com'], { seen: cut / 1000 + 1, sld_list: ['wrong.example.org'] })]],
    ];
    const right = [
      [[input(cut, ['early.example.com'], { seen: cut / 1000 - 1 }), input(cut + 200, [null, 'not a name'])], { logAppendTime: true }],
      [[{ timestamp: cut + 300, value: '{' }, input(cut + 400, ['excluded.example.com'])], { xerialChunk: 64 }],
    ];
    transform({ cut, left, right });
    for (const batch of [...left, ...right]) append(...batch);
    const lastBatch = batches.length;
    append([input(cut + WINDOW, ['next.example.com'])]);
    spans.push({ base, bytes: Buffer.concat(batches.slice(firstBatch, lastBatch).map((batch) => batch.bytes)) });
  }
  return { part: { earliest: FIRST, hwm: offset, batches }, spans };
}

async function sample(part, { options = {}, faults = {}, pin = OFFLINE_PIN } = {}) {
  const broker = new FakeBroker({ [TOPIC]: [part] }, faults);
  const result = await measure(ANCHOR, pin, { limits: SMALL, now: () => NOW, connect: fixtureConnect(broker), ...options });
  return { result, requests: broker.requests.map((request) => request.apiKey) };
}

test('certstream skew fixes ten UTC boundaries across distinct hours and fails closed on a future or rounded anchor', async () => {
  assert.equal(TIMES.length, 10);
  assert.equal(new Set(TIMES.map((ms) => new Date(ms).toISOString().slice(0, 13))).size, 10);
  assert.equal(TIMES[0] - WINDOW, Date.parse(ANCHOR) - 17 * 3_600_000);
  assert.equal(TIMES.at(-1) + WINDOW, Date.parse(ANCHOR));
  for (const value of ['2026-12-02T00:04:00.000Z', '2026-12-02T00:00:00Z', '2026-02-30T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'not a date']) {
    assert.throws(() => cutTimes(value), { code: 'anchor' }, value);
  }
  await assert.rejects(measure(ANCHOR, OFFLINE_PIN, { now: () => NOW - 2000, connect: assert.fail }), { code: 'anchor' });
  await assert.rejects(measure(ANCHOR, OFFLINE_PIN, { limits: { ...LIMITS, offsets: LIMITS.offsets + 1 }, connect: assert.fail }), /invalid probe limit offsets/);
});

test('certstream skew freezes all triplets before Fetch and clips real batch envelopes on both sides', async () => {
  const { part, spans } = buildPartition();
  const { result, requests } = await sample(part);
  assert.equal(result.error, null);
  assert.equal(result.complete, true);
  assert.deepEqual(requests, [18, 3, ...Array(32).fill(2), ...Array(10).fill(1)]);
  assert.deepEqual(result.plan.bounds, { earliest: FIRST, head: FIRST + 91 });
  assert.equal(result.plan.offsets, 60);
  assert.equal(result.totals.selected, 60);
  assert.equal(result.totals.decoded_records, 80);
  assert.equal(result.totals.envelope_before, 10);
  assert.equal(result.totals.envelope_after, 10);
  const cut = result.cuts[0];
  const loc = spans[0].base;
  assert.deepEqual(result.plan.cuts[0].list_offsets, { previous: loc, boundary: loc + 4, next: loc + 8 });
  assert.deepEqual([cut.before.start, cut.before.stop, cut.after.start, cut.after.stop], [loc + 1, loc + 4, loc + 4, loc + 7]);
  assert.equal(cut.raw_sha256, sha256(spans[0].bytes));
  assert.equal(cut.raw_batch_bytes, spans[0].bytes.length);
  assert.equal(cut.before.counts.names, 2);
  assert.equal(cut.before.counts.domains, 1);
  assert.equal(cut.before.counts.sld_compared, 2);
  assert.equal(cut.before.counts.sld_disagreed, 1);
  assert.equal(cut.before.counts['log.Synthetic Log'], 2);
  assert.equal(cut.after.counts.malformed_names, 1);
  assert.equal(cut.after.counts.refused_names, 1);
  const { create_time: before } = cut.before.timestamp_types;
  const { create_time: after, log_append_time: append } = cut.after.timestamp_types;
  assert.equal(before.control, 1);
  assert.equal(after.malformed, 1);
  assert.equal(append.unusable, 1);
  assert.deepEqual(before.kafka_minus_seen_ms, { count: 2, min: -2000, p01: -2000, p50: -2000, p95: 0, p99: 0, max: 0 });
  assert.deepEqual(append.kafka_minus_seen_ms, { count: 2, min: 200, p01: 200, p50: 200, p95: 1200, p99: 1200, max: 1200 });
  assert.equal(before.reasons.seen_after_window.first.offset, loc + 3);
  assert.equal(append.reasons.seen_before_window.first.offset, loc + 4);
  assert.equal(append.reasons.seen_backstep.first.previous_offset, loc + 3);
  assert.equal(append.reasons.seen_backstep.first.previous_timestamp_type, 'create_time');
  const { receipt_sha256: receipt, ...body } = result;
  assert.equal(receipt, sha256(JSON.stringify(body)));
  const {
    psl,
    plan: { bounds, cuts, sha256: planSha },
    anchor,
    topic,
    partition,
  } = result;
  assert.equal(planSha, sha256(JSON.stringify({ anchor, topic, partition, psl, bounds, cuts })));
  const { result: changedPin } = await sample(part, { pin: { ...OFFLINE_PIN, manifest: `sha256:${'2'.repeat(64)}` } });
  assert.notEqual(changedPin.plan.sha256, planSha);
});

test('certstream skew checks Kafka timestamps even for control and malformed payloads', async () => {
  const { part } = buildPartition();
  const cut = TIMES[0];
  const control = part.batches[2];
  const malformed = part.batches[5];
  // Leave the fixture broker's independent offset lookups in place and
  // replace the timestamps carried in the two CRC-valid batch envelopes.
  control.bytes = buildBatch({ baseOffset: control.baseOffset, records: [{ timestamp: cut + 1, value: null }], control: true });
  malformed.bytes = buildBatch({ baseOffset: malformed.baseOffset, records: [{ timestamp: cut - 1, value: '{' }, input(cut + 400, ['excluded.example.com'])], xerialChunk: 64, codec: 'snappy' });
  const { result } = await sample(part);
  assert.equal(result.complete, true);
  const before = result.cuts[0].before.timestamp_types.create_time;
  const after = result.cuts[0].after.timestamp_types.create_time;
  assert.equal(before.control, 1);
  assert.equal(after.malformed, 1);
  assert.equal(before.kafka_minus_seen_ms.count, 2);
  assert.equal(after.kafka_minus_seen_ms.count, 0);
  assert.deepEqual(before.reasons.kafka_after_window.first, { offset: control.baseOffset, kafka_ms: cut + 1 });
  assert.deepEqual(after.reasons.kafka_before_window.first, { offset: malformed.baseOffset, kafka_ms: cut - 1 });
});

test('certstream skew selects exactly 50,000 offsets at the hosted defaults', async () => {
  const names = ['saturated.example.com'];
  const perSide = LIMITS.offsets_per_side;
  const records = [input(TIMES[0] - WINDOW - 1, names)];
  for (const cut of TIMES) {
    for (let i = -perSide; i < perSide; i += 1) records.push(input(cut + i, names));
    records.push(input(cut + WINDOW, names));
  }
  const part = makePartition({ baseOffset: FIRST, records, perBatch: 250, xerialChunk: 4096 });
  const { result } = await sample(part, { options: { limits: LIMITS } });
  assert.equal(result.complete, true, JSON.stringify(result.error));
  assert.equal(result.plan.offsets, 50_000);
  assert.equal(result.totals.selected, 50_000);
  for (const cut of result.cuts) {
    assert.equal(cut.before.selected, 2500);
    assert.equal(cut.after.selected, 2500);
  }
});

test('certstream skew distinguishes broker-quiet, short, missing and uncertain retention evidence', async () => {
  const { part } = buildPartition(({ cut, left, right }) => {
    if (cut === TIMES[1]) left.length = 0;
    if (cut === TIMES[2]) right.splice(0, 1);
  });
  part.earliest += 1;
  part.batches.pop();
  part.hwm -= 1;
  const { result } = await sample(part);
  assert.equal(result.complete, false);
  assert.equal(result.error, null);
  assert.equal(result.plan.cuts[0].status, 'retained_window_unproved');
  assert.equal(result.plan.cuts[1].sides.before.status, 'broker_quiet');
  assert.equal(result.plan.cuts[2].sides.after.status, 'short');
  assert.equal(result.plan.cuts.at(-1).status, 'timestamp_missing');
  assert.equal(result.cuts[0].before.selected, 0);
  assert.equal(result.cuts[1].after.selected, 2);
});

test('certstream skew rejects global plan overflow before issuing any Fetch', async () => {
  const { part } = buildPartition();
  const { result, requests } = await sample(part, { options: { limits: { ...SMALL, offsets: 59 } } });
  assert.equal(result.complete, false);
  assert.equal(result.plan.cuts.length, 10);
  assert.equal(result.plan.sha256, null);
  assert.equal(result.error.code, 'limit');
  assert.equal(result.totals.selected, 0);
  assert.ok(!requests.includes(1));
});

test('certstream skew rejects overlapping selections even when each ListOffsets triplet is locally valid', async () => {
  const { part } = buildPartition();
  const broker = new FakeBroker({ [TOPIC]: [part] });
  const normal = broker.handle.bind(broker);
  let lists = 0;
  broker.handle = (request) => {
    const response = normal(request);
    if (request.readInt16BE(0) !== 2) return response;
    lists += 1;
    if (lists < 6 || lists > 8) return response;
    const offset = [FIRST + 2, FIRST + 4, FIRST + 7][lists - 6];
    return frame(request.readInt32BE(4), listOffsetsResponse([{ topic: TOPIC, partitions: [{ partition: 0, offset, timestamp: Date.parse(ANCHOR) }] }]));
  };
  const result = await measure(ANCHOR, OFFLINE_PIN, { limits: SMALL, now: () => NOW, connect: fixtureConnect(broker) });
  assert.equal(result.error.code, 'plan_overlap');
  assert.equal(result.plan.cuts[1].status, 'ready');
  assert.equal(result.plan.sha256, null);
  assert.ok(!broker.requests.some((request) => request.apiKey === 1));
});

test('certstream skew keeps an incomplete receipt when resource budgets or Kafka errors interrupt it', async () => {
  const { part } = buildPartition();
  let ticks = 0;
  const cases = [
    { override: { fetch_frames: 1 }, match: /Fetch requests/, taken: 6, frames: 1 },
    { override: { fetch_wire_bytes: 1 }, match: /Fetch wire budget/, taken: 0, frames: 0 },
    { override: { raw_batch_bytes: 1 }, match: /raw batch bytes/, taken: 0, frames: 1 },
    { override: { decoded_bytes: 1 }, match: /decode budget/, taken: 0, frames: 1 },
    { override: { decoded_batch_bytes: 1 }, match: /decode budget/, taken: 0, frames: 1 },
    { override: { batch_records: 1 }, match: /batch records/, taken: 0, frames: 1 },
    { override: { value_bytes: 1 }, match: /value bytes/, taken: 1, frames: 1 },
    { override: { keys_per_side: 1 }, match: /observation keys/, taken: 1, frames: 1 },
    { override: { wall_ms: 68 }, clock: () => ticks++, match: /elapsed ms/, taken: 1, frames: 1 },
  ];
  for (const { override, clock, match, taken, frames } of cases) {
    const { result } = await sample(part, { options: { limits: { ...SMALL, ...override }, ...(clock ? { clock } : {}) } });
    assert.equal(result.complete, false, String(match));
    assert.equal(result.error.code, 'limit', String(match));
    assert.match(result.error.message, match);
    assert.equal(result.totals.selected, taken, String(match));
    assert.equal(result.totals.fetch_frames, frames, String(match));
    if (override.keys_per_side === 1) {
      assert.equal(result.cuts[0].before.counts.names, 0);
      assert.equal(result.cuts[0].before.counts.domains, 0);
      assert.equal(result.cuts[0].before.counts.messages, 1);
    }
    const { receipt_sha256: receipt, ...body } = result;
    assert.equal(receipt, sha256(JSON.stringify(body)));
  }
  for (const [faults, code] of [
    [{ emptyFetch: true }, 'fetch_stalled'],
    [{ fetchError: { topic: TOPIC, partition: 0, code: 1 } }, 'offset_unavailable'],
  ]) {
    const { result } = await sample(part, { faults });
    assert.equal(result.error.code, code);
    assert.equal(result.totals.selected, 0);
    assert.equal(result.cuts[0].complete, false);
  }
  part.batches[1].bytes[part.batches[1].bytes.length - 1] ^= 1;
  assert.equal((await sample(part)).result.error.code, 'crc');
});

function pslFixture({ rewrite = () => {}, content = PSL_BYTES } = {}) {
  const sha = sha256(PSL_BYTES);
  const json = {
    schemaVersion: 2,
    artifactType: artifactType('ref'),
    annotations: {
      'dev.pkgforge.domains.sha256': sha,
      'dev.pkgforge.domains.url': DEFAULT_URL,
      'dev.pkgforge.domains.bytes': String(PSL_BYTES.byteLength),
      'org.opencontainers.image.source': SOURCE_URL,
    },
    layers: [{ mediaType: 'text/plain', digest: `sha256:${sha}`, size: PSL_BYTES.byteLength, annotations: { 'org.opencontainers.image.title': 'public_suffix_list.dat' } }],
  };
  rewrite(json);
  const bytes = Buffer.from(JSON.stringify(json));
  const manifest = `sha256:${sha256(bytes)}`;
  const requests = [];
  const reader = {
    async getManifest(repo, digest) {
      assert.equal(repo, repoOf('ref'));
      requests.push({ kind: 'manifest', digest });
      return { bytes, digest };
    },
    async readRange(repo, digest, start, end) {
      assert.equal(repo, repoOf('ref'));
      requests.push({ kind: 'range', digest, start, end });
      return { bytes: content };
    },
  };
  return { sha, manifest, reader, requests };
}

const cliArgs = (pin, file) => ['--anchor', ANCHOR, '--psl-manifest', pin.manifest, '--psl-sha256', pin.sha, '--out', file];

function temporaryDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'oi-cs-skew-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('certstream skew checks the immutable OCI manifest, bounded layer and loaded PSL bytes before Kafka', async (t) => {
  const good = pslFixture();
  const pin = await loadPinnedPsl(good.reader, good.manifest, good.sha);
  assert.equal(pin.psl.sha256, PSL.sha256);
  assert.equal(pin.manifest, good.manifest);
  assert.deepEqual(good.requests, [
    { kind: 'manifest', digest: good.manifest },
    { kind: 'range', digest: `sha256:${good.sha}`, start: 0, end: PSL_BYTES.byteLength },
  ]);
  await assert.rejects(loadPinnedPsl(good.reader, 'latest', good.sha), /full manifest digest/);
  await assert.rejects(loadPinnedPsl(good.reader, OFFLINE_PIN.manifest, good.sha), /bytes differ from the digest/);
  await assert.rejects(loadPinnedPsl(good.reader, good.manifest, '3'.repeat(64)), /does not describe/);
  const huge = pslFixture({
    rewrite(json) {
      json.layers[0].size = MAX_BYTES + 1;
      json.annotations['dev.pkgforge.domains.bytes'] = String(MAX_BYTES + 1);
    },
  });
  await assert.rejects(loadPinnedPsl(huge.reader, huge.manifest, huge.sha), /exceeds the file limit/);
  assert.equal(huge.requests.length, 1);
  const corrupt = pslFixture({ content: Buffer.alloc(PSL_BYTES.byteLength) });
  const dir = temporaryDirectory(t);
  const file = join(dir, 'receipt.json');
  const code = await main(cliArgs(corrupt, file), { reader: corrupt.reader, measureProbe: assert.fail, out: () => {} });
  assert.equal(code, 1);
  const { receipt_sha256: receipt, ...body } = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(body.complete, false);
  assert.match(body.error.message, /PSL layer differs from the byte pin/);
  assert.equal(receipt, sha256(JSON.stringify(body)));
  const { part } = buildPartition();
  const fixture = new FakeBroker({ [TOPIC]: [part] });
  const newFile = join(dir, 'success.json');
  const passed = await main(cliArgs(good, newFile), {
    reader: good.reader,
    measureProbe: (anchor, pin) => measure(anchor, pin, { limits: SMALL, now: () => NOW, connect: fixtureConnect(fixture) }),
    out: () => {},
  });
  assert.equal(passed, 0);
  const updated = JSON.parse(readFileSync(newFile, 'utf8'));
  assert.deepEqual(updated.psl, { sha256: good.sha, manifest: good.manifest });
  assert.equal(updated.complete, true);
});

test('certstream skew refuses invalid output syntax and existing output paths before input reads', async (t) => {
  const pin = pslFixture();
  const dir = temporaryDirectory(t);
  const input = join(dir, 'input');
  const alias = join(dir, 'hardlink');
  writeFileSync(input, 'keep');
  linkSync(input, alias);
  const outputs = [dir, input, alias];
  if (process.platform !== 'win32') {
    const dangling = join(dir, 'dangling');
    symlinkSync(join(dir, 'missing'), dangling);
    outputs.push(dangling);
  }
  for (const value of ['', 'invalid\0name']) await assert.rejects(main(cliArgs(pin, value), { reader: pin.reader, measureProbe: assert.fail }), { name: 'UsageError' });
  for (const value of outputs) await assert.rejects(main(cliArgs(pin, value), { reader: pin.reader, measureProbe: assert.fail }), /receipt output .*destination already exists/);
  await assert.rejects(main(cliArgs(pin, join(input, 'receipt.json')), { reader: pin.reader, measureProbe: assert.fail }), /receipt output/);
  assert.deepEqual(pin.requests, []);
  assert.equal(readFileSync(input, 'utf8'), 'keep');
  assert.ok(!readdirSync(dir).some((entry) => entry.startsWith('.oi-cs-receipt-')));
});

const completeReceipt = { complete: true, receipt_sha256: sha256('offline fixture output') };

test('certstream skew installs through a resolved directory alias and leaves an old predictable temp hardlink untouched', async (t) => {
  const pin = pslFixture();
  const root = temporaryDirectory(t);
  const dir = join(root, 'directory');
  mkdirSync(dir);
  const alias = join(root, 'directory-alias');
  symlinkSync(dir, alias, 'junction');
  const file = join(dir, 'receipt.json');
  const oldTemp = `${file}.${process.pid}.tmp`;
  const input = join(root, 'input');
  writeFileSync(input, 'keep');
  linkSync(input, oldTemp);
  const output = [];
  const status = await main(cliArgs(pin, join(alias, 'receipt.json')), { reader: pin.reader, measureProbe: async () => completeReceipt, out: (line) => output.push(line) });
  assert.equal(status, 0);
  assert.ok(output[0].includes(join(realpathSync(dir), 'receipt.json')));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), completeReceipt);
  assert.equal(readFileSync(input, 'utf8'), 'keep');
  assert.equal(readFileSync(oldTemp, 'utf8'), 'keep');
  assert.deepEqual(readdirSync(dir).sort(), ['receipt.json', `receipt.json.${process.pid}.tmp`]);
});

test('certstream skew leaves a destination that appeared during the probe intact and cleans its own temporary files', async (t) => {
  const pin = pslFixture();
  const dir = temporaryDirectory(t);
  const file = join(dir, 'receipt.json');
  const input = join(dir, 'input');
  writeFileSync(input, 'keep');
  await assert.rejects(
    main(cliArgs(pin, file), {
      reader: pin.reader,
      measureProbe: async () => {
        linkSync(input, file);
        return completeReceipt;
      },
      out: assert.fail,
    }),
    /receipt output .*destination already exists/,
  );
  assert.equal(readFileSync(file, 'utf8'), 'keep');
  assert.equal(readFileSync(input, 'utf8'), 'keep');
  assert.deepEqual(readdirSync(dir).sort(), ['input', 'receipt.json']);
});

test('certstream skew leaves a substituted temporary alias and its original file untouched', async (t) => {
  const pin = pslFixture();
  const dir = temporaryDirectory(t);
  const file = join(dir, 'receipt.json');
  const input = join(dir, 'input');
  writeFileSync(input, 'keep');
  let replacement;
  await assert.rejects(
    main(cliArgs(pin, file), {
      reader: pin.reader,
      measureProbe: async () => {
        const owned = readdirSync(dir).find((entry) => entry.startsWith('.oi-cs-receipt-'));
        replacement = join(dir, owned, 'receipt');
        renameSync(replacement, `${replacement}-original`);
        linkSync(input, replacement);
        return completeReceipt;
      },
      out: assert.fail,
    }),
    /receipt output .*temporary file changed/,
  );
  assert.equal(readFileSync(input, 'utf8'), 'keep');
  assert.equal(readFileSync(replacement, 'utf8'), 'keep');
  assert.equal(readFileSync(`${replacement}-original`, 'utf8'), '');
  assert.ok(!readdirSync(dir).includes('receipt.json'));
});
