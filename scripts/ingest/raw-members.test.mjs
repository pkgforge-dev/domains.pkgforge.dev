import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { parseRecording, replayFetch } from '@domains/adapter';
import { loadPsl } from '@domains/names';
import { resolvePinnedTile, tileHeaders, verifyLogList } from '../../adapters/ct-tiles/src/index.ts';
import { USER_AGENT } from '../lib/user-agent.mjs';
import { verifyCtTileRaw, writeCtTileRaw } from './ct-tile-raw.mjs';
import { verifyRawMembers, writeRawMembers } from './raw-members.mjs';
import { MEMBERS_TITLE, rawMembersJson } from './writer.mjs';

const fixtures = new URL('../../adapters/ct-tiles/test/fixtures/', import.meta.url);
const listPin = '073e0f144677b7a65bb05788b0d6f29a70c10d23b9b42dec5dcf410a7dc293ad';
const list = verifyLogList(readFileSync(new URL('chrome-v3-98.9.json', fixtures)), listPin);
const psl = await loadPsl(readFileSync(new URL('../../packages/names/test/fixtures/psl-2026-10-27.dat', import.meta.url)));
const window = { start: '2026-11-29T06:30:00Z', end: '2026-11-29T07:00:00Z' };
const sha = (body) => createHash('sha256').update(body).digest('hex');
const cases = [
  ['sycamore2027h1', 'ct-le', 'jspHC6zeavOiBrCkeoS3Rv4fxr+VPiXmm07kAkjzxug=', 5972163, '9406221817ff793dcc1d6995844c1278bc777b7b934b21ea9079e7d7aeda736f'],
  ['tuscolo2027h1', 'ct-geomys', 'WW5sM4aUsllyolbIoOjdkEp26Ag92oc7AQg4KBQ87lk=', 3429226, '6fdf43ee34cb2c831de22bb91c3afb7478a4e682c19782106311279f10096018'],
  ['gouda2027h1', 'ct-ipng', 'Gouda43XkdHNBUnttgNV1ga2T60w23H+eI8Px8j7xLE=', 2311061, '54b5aac40777e00e3f9d1af74992c2cd1467b971a688d2cb7445b3c81c822c9a'],
];

function exactSample([name, source, logId, tile, sha256]) {
  const recording = parseRecording(JSON.parse(readFileSync(new URL(`${name}.http.json`, fixtures), 'utf8')), name);
  const body = Buffer.from(recording.response.body);
  assert.equal(sha(body), sha256);
  return { source, recording, body, tile: { logId, tile, width: 256, length: body.length, sha256, usedStart: tile * 256, usedEnd: (tile + 1) * 256 } };
}

function tmp(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dom037-raw-members-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const headers = { 'content-type': 'application/jsonl', 'content-encoding': 'gzip' };
const rows = ['{"Timestamp":1795934180000,"DNS":["example.com"]}\n', '{"Timestamp":1795934181000,"DNS":["www.example.org"]}\n'];

function partialOf(captured, { body = gzipSync(rows.join('')), tile = captured.tile.tile + 1 } = {}) {
  const request = { logId: captured.tile.logId, tile, width: 2 };
  const { url, entryStart } = resolvePinnedTile(list, request);
  const recording = parseRecording(
    {
      format: 'domains.http-recording.v1',
      origin: 'synthetic',
      request: { method: 'GET', url, headers: tileHeaders(USER_AGENT) },
      response: { status: 200, headers, body_base64: body.toString('base64') },
    },
    'synthetic-partial',
  );
  return { recording, body, tile: { ...request, length: body.length, sha256: sha(body), usedStart: entryStart + 1, usedEnd: entryStart + 2 } };
}

function recordDoor(recordings) {
  const wire = replayFetch(recordings);
  return { ...wire, get: (url) => wire.fetch(url, { redirect: 'manual', headers: tileHeaders(USER_AGENT) }) };
}

function pair(t) {
  const full = exactSample(cases[1]);
  const partial = partialOf(full);
  const wire = recordDoor([full.recording, partial.recording]);
  const options = { list, psl, window, source: full.source, tiles: [partial.tile, full.tile], limits: { partBytes: 6000 }, directory: join(tmp(t), 'captured') };
  return { full, partial, wire, options };
}

for (const sample of cases) {
  test(`${sample[0]} keeps its captured public gzip byte for byte in its own source artifact`, async (t) => {
    const capture = exactSample(sample);
    const wire = recordDoor([capture.recording]);
    const directory = join(tmp(t), 'captured');
    const options = { directory, source: capture.source, list, psl, window, tiles: [capture.tile] };
    const receipt = await writeCtTileRaw({ ...options, get: wire.get });
    assert.equal(receipt.members, 1);
    assert.equal(receipt.payloadSha256, sample[4]);
    assert.deepEqual(readFileSync(join(directory, 'raw.000')), capture.body);
    assert.equal(wire.misses.length, 0);
    assert.equal(wire.requests.length, 1);
    assert.deepEqual(await verifyCtTileRaw(options), receipt);
  });
}

test('multi-member raw preserves original bytes and canonical geometry across a part boundary', async (t) => {
  const { full, partial, wire, options } = pair(t);
  const identity = await writeCtTileRaw({ ...options, get: wire.get });
  const expected = Buffer.concat([full.body, partial.body]);
  const first = readFileSync(join(options.directory, 'raw.000'));
  const second = readFileSync(join(options.directory, 'raw.001'));
  assert.equal(first.length, 6000);
  assert.ok(first.length < full.body.length);
  assert.deepEqual(Buffer.concat([first, second]), expected);
  assert.deepEqual(
    wire.requests.map(({ url }) => url),
    [full.recording.request.url, partial.recording.request.url],
  );
  assert.equal(wire.misses.length, 0);
  const json = readFileSync(join(options.directory, MEMBERS_TITLE));
  const index = JSON.parse(json);
  assert.equal(index.source, options.source);
  assert.deepEqual([index.start, index.end], [window.start, window.end]);
  assert.deepEqual(
    index.members.map(({ offset, length, sha256 }) => [offset, length, sha256]),
    [
      [0, full.body.length, full.tile.sha256],
      [full.body.length, partial.body.length, partial.tile.sha256],
    ],
  );
  for (const [i, sample] of [full, partial].entries()) {
    const { fields, ...rest } = rawMember(sample);
    assert.deepEqual(index.members[i], { ...fields, ...rest, offset: i === 0 ? 0 : full.body.length });
  }
  assert.equal(json.toString(), rawMembersJson(options.source, window, index.members));
  assert.equal(identity.bytes, expected.length);
  assert.equal(identity.payloadSha256, sha(expected));
  assert.equal(identity.indexSha256, sha(json));
  assert.deepEqual(identity.layers, [
    { title: 'raw.000', mediaType: 'application/octet-stream', size: first.length, digest: `sha256:${sha(first)}` },
    { title: 'raw.001', mediaType: 'application/octet-stream', size: second.length, digest: `sha256:${sha(second)}` },
    { title: MEMBERS_TITLE, mediaType: 'application/json', size: json.length, digest: `sha256:${sha(json)}` },
  ]);
  assert.deepEqual(await writeCtTileRaw({ ...options, get: () => assert.fail('an exact retry opened the source') }), identity);
});

function rawMember({ tile }) {
  const { entryStart, entryEnd, url } = resolvePinnedTile(list, tile);
  return {
    length: tile.length,
    sha256: tile.sha256,
    fields: {
      log_id: tile.logId,
      tile: tile.tile,
      width: tile.width,
      url,
      encoding: 'gzip',
      ct_list_sha256: listPin,
      entry_start: entryStart,
      entry_end: entryEnd,
      used_start: tile.usedStart,
      used_end: tile.usedEnd,
    },
  };
}

test('identical payload under a different valid clip has a different index identity', async (t) => {
  const { full, partial, wire, options } = pair(t);
  const first = await writeCtTileRaw({ ...options, get: wire.get });
  const differentClip = { ...options, directory: join(tmp(t), 'clipped'), tiles: [{ ...full.tile, usedStart: full.tile.usedStart + 1 }, partial.tile] };
  const second = await writeCtTileRaw({ ...differentClip, get: wire.get });
  assert.equal(first.payloadSha256, second.payloadSha256);
  assert.notEqual(first.indexSha256, second.indexSha256);
  assert.deepEqual(first.layers.slice(0, -1), second.layers.slice(0, -1));
  const conflict = { ...differentClip, directory: options.directory };
  await assert.rejects(verifyCtTileRaw(conflict), /does not match the canonical capture plan/);
  await assert.rejects(writeCtTileRaw({ ...conflict, get: () => assert.fail('a conflicting retry opened the source') }), /does not match the canonical capture plan/);
});

test('adjacent consumed clips in one tile can run opposite to canonical width order', async (t) => {
  const full = exactSample(cases[1]);
  const prefix = gunzipSync(full.body).toString().split('\n').slice(0, 2);
  const partial = partialOf(full, { tile: full.tile.tile, body: gzipSync(`${prefix.join('\n')}\n`) });
  const wire = recordDoor([full.recording, partial.recording]);
  const directory = join(tmp(t), 'adjacent-clips');
  const start = full.tile.usedStart;
  const clippedFull = { ...full.tile, usedEnd: start + 1 };
  const options = { directory, source: full.source, list, psl, window, tiles: [clippedFull, partial.tile] };
  const receipt = await writeCtTileRaw({ ...options, get: wire.get });
  const payload = Buffer.concat([partial.body, full.body]);
  assert.deepEqual(readFileSync(join(directory, 'raw.000')), payload);
  assert.equal(receipt.payloadSha256, sha(payload));
  assert.deepEqual(
    wire.requests.map(({ url }) => url),
    [partial.recording.request.url, full.recording.request.url],
  );
  const index = JSON.parse(readFileSync(join(directory, MEMBERS_TITLE), 'utf8'));
  assert.deepEqual(
    index.members.map(({ width, offset, used_start, used_end }) => [width, offset, used_start, used_end]),
    [
      [2, 0, start + 1, start + 2],
      [256, partial.body.length, start, start + 1],
    ],
  );
  assert.deepEqual(await verifyCtTileRaw(options), receipt);
  await assert.rejects(
    verifyCtTileRaw({
      ...options,
      tiles: [
        { ...clippedFull, usedStart: start + 1, usedEnd: start + 2 },
        { ...partial.tile, usedStart: start, usedEnd: start + 1 },
      ],
    }),
    /does not match the canonical capture plan/,
  );
  assert.deepEqual(await writeCtTileRaw({ ...options, tiles: [partial.tile, clippedFull], get: () => assert.fail('an exact retry reopened the source') }), receipt);
});

test('overlapping consumption and duplicate tile representations are refused before opening the spool', async (t) => {
  const { full, options } = pair(t);
  const partial = partialOf(full, { tile: full.tile.tile });
  const start = full.tile.usedStart;
  const get = () => assert.fail('invalid geometry opened the source');
  await assert.rejects(writeCtTileRaw({ ...options, tiles: [{ ...full.tile, usedEnd: start + 2 }, partial.tile], get }), /repeats a consumed log entry/);
  const tiles = [
    { ...full.tile, usedEnd: start + 1 },
    { ...full.tile, usedStart: start + 1, usedEnd: start + 2 },
  ];
  await assert.rejects(writeCtTileRaw({ ...options, tiles, get }), /repeats a tile member/);
  assert.equal(existsSync(options.directory), false);
});

test('wrong canonical index, coordinates and list pins are refused with the original payload still present', async (t) => {
  const { full, partial, options, wire } = pair(t);
  await writeCtTileRaw({ ...options, get: wire.get });
  const path = join(options.directory, MEMBERS_TITLE);
  const original = readFileSync(path);
  for (const change of [
    (m) => (m.members[1].offset += 1),
    (m) => (m.members[0].tile += 1),
    (m) => (m.members[0].ct_list_sha256 = '0'.repeat(64)),
    (m) => (m.members[0].used_start += 1),
    (m) => (m.start = '2026-11-29T06:31:00Z'),
    (m) => m.members.reverse(),
  ]) {
    const copy = JSON.parse(original);
    change(copy);
    writeFileSync(path, rawMembersJson(copy.source, copy, copy.members));
    await assert.rejects(verifyCtTileRaw(options), /canonical capture plan|regular file/);
  }
  writeFileSync(path, original);
  const wrong = { ...full.tile, tile: full.tile.tile - 1, usedStart: full.tile.usedStart - 256, usedEnd: full.tile.usedEnd - 256 };
  const wrongPlan = { ...options, tiles: [wrong, partial.tile] };
  await assert.rejects(verifyCtTileRaw(wrongPlan), /canonical capture plan|regular file/);
  const otherDirectory = join(tmp(t), 'wrong-coordinate');
  await assert.rejects(writeCtTileRaw({ ...wrongPlan, directory: otherDirectory, get: wire.get }), /no recording/);
  assert.equal(existsSync(join(otherDirectory, MEMBERS_TITLE)), false);
});

test('the verifier rejects equal-length payload corruption, part truncation and extra files', async (t) => {
  const { options, wire } = pair(t);
  await writeCtTileRaw({ ...options, get: wire.get });
  const path = join(options.directory, 'raw.001');
  const original = readFileSync(path);
  const corrupted = Buffer.from(original);
  corrupted[0] ^= 1;
  writeFileSync(path, corrupted);
  await assert.rejects(verifyCtTileRaw(options), /payload SHA-256/);
  writeFileSync(path, original.subarray(0, -1));
  await assert.rejects(verifyCtTileRaw(options), /regular file/);
  writeFileSync(path, original);
  writeFileSync(join(options.directory, 'raw.002'), 'extra');
  await assert.rejects(verifyCtTileRaw(options), /unexpected file/);
});

test('interrupted and simultaneous attempts leave partial bytes held without accepting a retry', async (t) => {
  const { full, partial, options, wire } = pair(t);
  const inside = Promise.withResolvers();
  const release = Promise.withResolvers();
  const incomplete = writeCtTileRaw({
    ...options,
    async get(url) {
      if (url === full.recording.request.url) return wire.get(url);
      assert.equal(url, partial.recording.request.url);
      inside.resolve();
      await release.promise;
      throw new Error('wire stopped mid-capture');
    },
  });
  const refused = assert.rejects(incomplete, /mid-capture/);
  await Promise.race([inside.promise, refused]);
  try {
    assert.deepEqual(readdirSync(options.directory).sort(), ['raw.000', 'raw.001']);
    await assert.rejects(writeCtTileRaw({ ...options, get: () => assert.fail('a simultaneous retry opened the source') }), /held without members.json/);
  } finally {
    release.resolve();
    await refused;
  }
  await assert.rejects(verifyCtTileRaw(options), /held without members.json/);
  assert.deepEqual(readdirSync(options.directory).sort(), ['raw.000', 'raw.001']);
});

test('raw member, index, total and part budgets refuse before the spool is created', async (t) => {
  const { full, partial, options } = pair(t);
  const get = () => assert.fail('invalid layout opened the source');
  for (const limits of [
    { maxMemberBytes: full.body.length - 1 },
    { maxMembers: 1 },
    { maxIndexBytes: 32 },
    { maxPayloadBytes: full.body.length + partial.body.length - 1 },
    { partBytes: 6000, maxParts: 1 },
  ]) {
    await assert.rejects(writeCtTileRaw({ ...options, limits, get }), /invalid member count|invalid length|budget/);
    assert.equal(existsSync(options.directory), false);
  }
  await assert.rejects(writeCtTileRaw({ ...options, tiles: [full.tile, full.tile], get }), /repeats a tile member/);
  await assert.rejects(writeCtTileRaw({ ...options, tiles: [{ ...full.tile, usedEnd: full.tile.usedEnd + 1 }], get }), /interval lies outside/);
  await assert.rejects(writeCtTileRaw({ ...options, source: 'ct-ipng', get }), /operator differs/);
  assert.equal(existsSync(options.directory), false);
});

test('the CT verifier refuses a repinned two-member gzip even when generic raw identity is exact', async (t) => {
  const full = exactSample(cases[1]);
  const twoGzipMembers = Buffer.concat(rows.map((row) => gzipSync(row)));
  assert.equal(gunzipSync(twoGzipMembers).toString(), rows.join(''));
  const bad = partialOf(full, { body: twoGzipMembers });
  const directory = join(tmp(t), 'structurally-invalid-gzip');
  const spec = { directory, source: full.source, window, members: [rawMember(bad)] };
  const receipt = await writeRawMembers({ ...spec, openMember: () => twoGzipMembers });
  assert.deepEqual(await verifyRawMembers(spec), receipt);
  await assert.rejects(verifyCtTileRaw({ directory, source: full.source, window, list, psl, tiles: [bad.tile] }), { name: 'NamesTileError', code: 'gzip' });
  const replay = recordDoor([bad.recording]);
  const newDirectory = join(tmp(t), 'invalid-wire');
  await assert.rejects(writeCtTileRaw({ directory: newDirectory, source: full.source, window, list, psl, tiles: [bad.tile], get: replay.get }), { name: 'NamesTileError', code: 'gzip' });
  assert.equal(existsSync(join(newDirectory, MEMBERS_TITLE)), false);
});

test('the writer preserves a conflicting existing path and rejects a source that does not provide its pinned bytes', async (t) => {
  const { full, options } = pair(t);
  mkdirSync(options.directory);
  const sentinel = join(options.directory, 'held.txt');
  writeFileSync(sentinel, 'held');
  await assert.rejects(writeCtTileRaw({ ...options, get: () => assert.fail('opened the source under a conflicting path') }), /unexpected file/);
  assert.equal(readFileSync(sentinel, 'utf8'), 'held');
  const directory = join(tmp(t), 'payload-mismatch');
  const spec = { directory, window, source: full.source, members: [rawMember(full)] };
  await assert.rejects(writeRawMembers({ ...spec, openMember: () => Buffer.alloc(full.body.length) }), /expected length and SHA-256/);
  assert.equal(existsSync(join(directory, MEMBERS_TITLE)), false);
  await assert.rejects(verifyRawMembers(spec), /held without members.json/);
});
