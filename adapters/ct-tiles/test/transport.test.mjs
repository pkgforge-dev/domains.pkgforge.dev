import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { parseRecording } from '@domains/adapter';
import { runSandboxed } from '@domains/adapter/node';
import { artifactType, repoOf, SOURCE_URL } from '@domains/ghcr';
import { EPOCH_MS } from '@domains/ledger';
import { loadPsl } from '@domains/names';
import { BASIS, FLAG_EXACT, FLAG_WILDCARD } from '@domains/pack';
import { getTileWire, readRefList } from '../../../scripts/ingest/ct-tiles.mjs';
import { LOG_LIST_URL } from '../../../scripts/ghcr/ref-inputs.mjs';
import { USER_AGENT } from '../../../scripts/lib/user-agent.mjs';
import { LOG_LIST_MAX_BYTES, NamesTileError, readPinnedTile, replayTileWire, SOURCE_BITS, verifyLogList } from '../src/index.ts';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const fixtureDir = join(root, 'adapters', 'ct-tiles', 'test', 'fixtures');
const cli = join(root, 'scripts', 'ingest', 'ct-tiles.mjs');
const pslPath = join(root, 'packages', 'names', 'test', 'fixtures', 'psl-2026-10-27.dat');
const psl = await loadPsl(readFileSync(pslPath));
const pslSha256 = '0232f4df0831911356e8ee1f4d5c3b6b12c0ed3f6bd66b0f81c8ab5d3d49e9ca';
const listPath = join(fixtureDir, 'chrome-v3-98.9.json');
const listBytes = readFileSync(listPath);
const pin = '073e0f144677b7a65bb05788b0d6f29a70c10d23b9b42dec5dcf410a7dc293ad';
const list = verifyLogList(listBytes, pin);
const sha256 = (body) => createHash('sha256').update(body).digest('hex');

const cases = [
  {
    file: 'sycamore2027h1',
    source: 'ct-le',
    id: 'jspHC6zeavOiBrCkeoS3Rv4fxr+VPiXmm07kAkjzxug=',
    tile: 5972163,
    url: 'https://mon.sycamore.ct.letsencrypt.org/2027h1/tile/names/x005/x972/163',
    sha: '9406221817ff793dcc1d6995844c1278bc777b7b934b21ea9079e7d7aeda736f',
    bytes: 6022,
    decoded: 34096,
  },
  {
    file: 'tuscolo2027h1',
    source: 'ct-geomys',
    id: 'WW5sM4aUsllyolbIoOjdkEp26Ag92oc7AQg4KBQ87lk=',
    tile: 3429226,
    url: 'https://tuscolo2027h1.skylight.geomys.org/tile/names/x003/x429/226',
    sha: '6fdf43ee34cb2c831de22bb91c3afb7478a4e682c19782106311279f10096018',
    bytes: 6417,
    decoded: 36615,
  },
  {
    file: 'gouda2027h1',
    source: 'ct-ipng',
    id: 'Gouda43XkdHNBUnttgNV1ga2T60w23H+eI8Px8j7xLE=',
    tile: 2311061,
    url: 'https://gouda2027h1.mon.ct.ipng.ch/tile/names/x002/x311/061',
    sha: '54b5aac40777e00e3f9d1af74992c2cd1467b971a688d2cb7445b3c81c822c9a',
    bytes: 6180,
    decoded: 35871,
  },
];

function runCli(tile, extra = []) {
  // The extra root is only distinct in a scratch checkout with a dependency
  // junction. Network permission is absent in both environments.
  const depsRoot = dirname(realpathSync(join(root, 'node_modules')));
  return spawnSync(
    process.execPath,
    [
      '--permission',
      `--allow-fs-read=${root}`,
      `--allow-fs-read=${depsRoot}`,
      cli,
      '--ct-list',
      listPath,
      '--ct-list-sha256',
      pin,
      '--psl',
      pslPath,
      '--log-id',
      tile.id,
      '--tile',
      String(tile.tile),
      '--width',
      '256',
      '--recording',
      join(fixtureDir, `${tile.file}.http.json`),
      '--wire-sha256',
      tile.sha,
      ...extra,
    ],
    { encoding: 'utf8', timeout: 15_000 },
  );
}

for (const sample of cases) {
  test(`${sample.file} replays exact wire bytes through the CLI without network access`, async () => {
    const recording = parseRecording(JSON.parse(readFileSync(join(fixtureDir, `${sample.file}.http.json`), 'utf8')), sample.file);
    assert.equal(recording.origin, 'recorded');
    assert.equal(sha256(recording.response.body), sample.sha);
    assert.equal(recording.response.headers['content-length'], sample.source === 'ct-le' ? String(sample.bytes) : undefined);
    const decoded = gunzipSync(recording.response.body);
    assert.equal(decoded.length, sample.decoded);
    const rows = decoded.toString('utf8').trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 256);

    const first = runCli(sample);
    const again = runCli(sample);
    assert.equal(first.status, 0, first.error?.message ?? first.stderr);
    assert.equal(again.status, 0, again.error?.message ?? again.stderr);
    assert.equal(again.stdout, first.stdout);
    const result = JSON.parse(first.stdout);
    assert.equal(result.transport, 'recording');
    assert.equal(result.ct_list_sha256, pin);
    assert.equal(result.ct_list_manifest, null);
    assert.equal(result.psl_sha256, pslSha256);
    assert.equal(result.source, sample.source);
    assert.equal(result.log_id, sample.id);
    assert.equal(result.url, sample.url);
    assert.equal(result.entries, rows.length);
    assert.equal(result.before_epoch, 0);
    assert.equal(result.raw_bytes, sample.bytes);
    assert.equal(result.raw_sha256, sample.sha);
    assert.equal(result.decoded_bytes, sample.decoded);
    const inspected = await readPinnedTile(list, { logId: sample.id, tile: sample.tile, width: 256 }, psl, replayTileWire(recording, USER_AGENT), sample.sha);
    assert.deepEqual(Buffer.concat(inspected.raw.chunks), Buffer.from(recording.response.body));
    assert.equal(result.names, inspected.names.length);
    assert.equal(result.domains, inspected.domains.length);
    const seconds = new Set(rows.map((row) => Math.floor((row.Timestamp - EPOCH_MS) / 1000)));
    for (const record of [...inspected.names, ...inspected.domains]) {
      assert.equal(record.sources[0].bit, SOURCE_BITS[sample.source]);
      assert.ok(seconds.has(record.sources[0].first));
      assert.ok(seconds.has(record.sources[0].last));
    }
  });
}

test('offline CLI refuses conflicting modes, mismatched pins and absent requested coordinates', () => {
  const sample = cases[0];
  const conflicting = runCli(sample, ['--live']);
  assert.equal(conflicting.status, 2);
  assert.match(conflicting.stderr, /usage:/);
  const wireMismatch = runCli({ ...sample, sha: '0'.repeat(64) });
  assert.equal(wireMismatch.status, 1);
  assert.match(wireMismatch.stderr, /wire SHA-256/);
  const missing = runCli({ ...sample, tile: sample.tile + 1 });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no recording/);
  assert.equal(missing.stdout, '');
});

test('offline CLI refuses unexpected operands and invalid option names', () => {
  for (const args of [['unexpected'], ['--unknown'], ['--_'], ['--__proto__'], ['--width', '256']]) {
    const result = runCli(cases[0], args);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /usage:/);
    assert.equal(result.stdout, '');
  }
});

test('the repository sandbox replays the pinned reader through its restricted HTTP door', async () => {
  const result = await runSandboxed({
    module: join(root, 'adapters', 'ct-tiles', 'sandbox-witness.ts'),
    recordings: fixtureDir,
    psl: pslPath,
    root,
    cursor: null,
    now: '2026-11-29T06:36:00Z',
    userAgent: USER_AGENT,
  });
  for (const run of [result.first, result.again, result.next]) {
    assert.deepEqual(run.result.stats, { entries: 256, names: 304, domains: 207, wire_bytes: 6022 });
    assert.deepEqual(run.requests, [{ method: 'GET', url: cases[0].url, userAgent: USER_AGENT, recording: 'sycamore2027h1.http.json' }]);
    assert.deepEqual(run.written, []);
  }
});

function listWith(edit) {
  const json = JSON.parse(listBytes);
  edit(json.operators);
  const bytes = Buffer.from(JSON.stringify(json));
  return verifyLogList(bytes, sha256(bytes));
}

test('list verification holds the entire SHA and rejects duplicate IDs and URL impersonation', () => {
  assert.throws(() => verifyLogList(listBytes, pin.slice(0, 12)), /full lowercase SHA-256/);
  assert.throws(() => verifyLogList(Buffer.concat([listBytes, Buffer.from(' ')]), pin), /do not match/);
  const le = (operators) => operators.find((op) => op.name === "Let's Encrypt").tiled_logs;
  assert.throws(() => listWith((operators) => le(operators).push(le(operators)[0])), /repeated tiled log ID/);
  for (const url of [
    'https://mon.sycamore.ct.letsencrypt.org.example/2026h2/',
    'https://ccmon.sycamore.ct.letsencrypt.org/2026h2/',
    'https://mon.sycamore.ct.letsencrypt.org:443/2026h2/',
    'https://user@mon.sycamore.ct.letsencrypt.org/2026h2/',
    'https://mon.sycamore.ct.letsencrypt.org/2026h2/?v=1',
    'https://mon.sycamore.ct.letsencrypt.org/shadow/../2026h2/',
    'http://mon.sycamore.ct.letsencrypt.org/2026h2/',
  ]) {
    assert.throws(() => listWith((operators) => (le(operators)[0].monitoring_url = url)), /monitoring URL/);
  }
  assert.throws(() => list.select('jspHC6zeavOiBrCkeoS3Rv4fxr+VPiXmm07kAkjzxuh='), /canonical base64/);
});

test('re-pinned lists refuse malformed or conflicting Chrome states and exclude valid ineligible states', () => {
  const timestamp = '2026-11-01T00:00:00Z';
  const replace = (state, index = 1) => listWith((operators) => (operators.find((op) => op.name === "Let's Encrypt").tiled_logs[index].state = state));
  for (const state of [{ usable: null }, { qualified: 'bogus' }, { usable: {} }, { retired: { timestamp: '2026-11-31T00:00:00Z' } }]) {
    assert.throws(() => replace(state), /state requires a valid UTC timestamp/);
  }
  assert.throws(() => replace({ usable: { timestamp }, qualified: { timestamp } }), /must have one Chrome state/);
  assert.throws(() => replace({ usabel: {} }, 0), /unknown Chrome state/);
  assert.throws(() => replace({ readonly: { timestamp } }), /requires a valid final tree head/);

  const retired = replace({ retired: { timestamp } });
  const readonly = replace({ readonly: { timestamp, final_tree_head: { tree_size: 1, sha256_root_hash: `${'A'.repeat(43)}=` } } });
  for (const list of [retired, readonly]) {
    assert.throws(() => list.select(cases[0].id), /absent or ineligible/);
    assert.equal(list.select(cases[1].id).source, 'ct-geomys');
  }
});

test('operator policy preserves qualified, Trastevere and Halloumi variants independently of expiry dates', () => {
  const qualified = 'G3i5n/pJwlzEUFl1q/10eRTf3fp7/dOdKjW5WQStPog=';
  const trastevere = 'F23RQr8KrLyBjUUTu9zDCtteWTJiU5KLmtfLdg/247k=';
  const halloumi = 'ROgi/CurDpLu0On61pZkYCd20Bdg4IkFCckjobA/w38=';
  assert.equal(list.select(qualified).monitoringUrl, 'https://mon.sycamore.ct.letsencrypt.org/2028h1/');
  assert.equal(list.select(trastevere).monitoringUrl, 'https://trastevere2027h1.skylight.geomys.org/');
  assert.equal(list.select(halloumi).monitoringUrl, 'https://halloumi2027h1.mon.ct.ipng.ch/');
});

test('GHCR list selection uses the short tag and independently checks manifest metadata and the full body digest', async () => {
  const repository = repoOf('ref');
  const remoteDigest = `sha256:${'a'.repeat(64)}`;
  const manifest = {
    artifactType: artifactType('ref'),
    layers: [{ annotations: { 'org.opencontainers.image.title': 'log_list.json' }, mediaType: 'application/json', digest: `sha256:${pin}`, size: listBytes.length }],
    annotations: {
      'org.opencontainers.image.source': SOURCE_URL,
      'dev.pkgforge.domains.sha256': pin,
      'dev.pkgforge.domains.bytes': String(listBytes.length),
      'dev.pkgforge.domains.url': LOG_LIST_URL,
    },
  };
  const reader = {
    getManifest: async (repo, tag) => {
      assert.equal(repo, repository);
      assert.equal(tag, `ctlogs-${pin.slice(0, 12)}`);
      return { json: structuredClone(manifest), digest: remoteDigest };
    },
    readRange: async (repo, digest, start, end) => {
      assert.equal(repo, repository);
      assert.equal(digest, `sha256:${pin}`);
      assert.equal(start, 0);
      assert.equal(end, listBytes.length);
      return { bytes: listBytes };
    },
  };
  assert.deepEqual(await readRefList(reader, pin), { bytes: new Uint8Array(listBytes), digest: remoteDigest });
  await assert.rejects(readRefList({ ...reader, readRange: async () => ({ bytes: new Uint8Array(listBytes.length) }) }, pin), /hashing to/);
  for (const edit of [
    (m) => (m.artifactType = artifactType('raw')),
    (m) => m.layers.push(m.layers[0]),
    (m) => (m.layers[0].digest = `sha256:${pin.slice(0, 12)}${'0'.repeat(52)}`),
    (m) => (m.layers[0].mediaType = 'text/plain'),
    (m) => (m.layers[0].annotations['org.opencontainers.image.title'] = 'other.json'),
    (m) => (m.annotations['dev.pkgforge.domains.sha256'] = pin.slice(0, 12)),
    (m) => (m.annotations['dev.pkgforge.domains.url'] = 'https://www.gstatic.com/other/log_list.json'),
    (m) => (m.annotations['org.opencontainers.image.source'] = 'https://example.test/'),
  ]) {
    const json = structuredClone(manifest);
    edit(json);
    await assert.rejects(readRefList({ getManifest: async () => ({ json, digest: remoteDigest }), readRange: async () => assert.fail('read before manifest verification') }, pin), /does not describe/);
  }
  manifest.layers[0].size = LOG_LIST_MAX_BYTES + 1;
  manifest.annotations['dev.pkgforge.domains.bytes'] = String(LOG_LIST_MAX_BYTES + 1);
  await assert.rejects(readRefList({ ...reader, readRange: async () => assert.fail('read an oversized list') }, pin), /a layer here is/);
});

const rows = [
  { Timestamp: EPOCH_MS + 9001, Subject: { CommonName: '*.www.example.com', CN: 'ignore.example.org' }, not_after: EPOCH_MS + 999_000 },
  { Timestamp: EPOCH_MS + 2000, DNS: ['www.example.com'] },
];
const synthetic = gzipSync(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
const testRequest = { logId: cases[0].id, tile: 1000, width: 2 };
const reply = (bytes, status = 200) => new Response(bytes, { status, headers: { 'content-encoding': 'gzip', 'content-type': 'application/jsonl; charset=utf-8', location: 'https://example.test/' } });

test('partial shape preserves exact and wildcard source observations at log event time', async () => {
  const tile = await readPinnedTile(list, testRequest, psl, async (url) => {
    assert.equal(url, 'https://mon.sycamore.ct.letsencrypt.org/2027h1/tile/names/x001/000.p/2');
    return reply(synthetic);
  });
  assert.deepEqual(tile.names, [{ key: 'com.example.www', flags: FLAG_EXACT | FLAG_WILDCARD, sources: [{ bit: 5, first: 2, last: 9 }] }]);
  assert.deepEqual(tile.domains, [{ key: 'com.example', flags: 0, sources: [{ bit: 5, first: 2, last: 9 }], evidence: [{ tier: 3, basis: BASIS['ct-first'], source: 5, at: 2, confidence: 0 }] }]);
});

test('invalid coordinates and digests fail before requesting a tile', async () => {
  const get = () => assert.fail('requested invalid coordinates');
  for (const request of [
    { ...testRequest, tile: -1 },
    { ...testRequest, tile: Number.MAX_SAFE_INTEGER },
    { ...testRequest, width: 0 },
    { ...testRequest, width: 257 },
  ]) {
    await assert.rejects(readPinnedTile(list, request, psl, get), /tile (index|width)/);
  }
  await assert.rejects(readPinnedTile(list, testRequest, psl, get, 'dead'), /invalid pinned wire/);
  await assert.rejects(getTileWire('http://example.test/x'), /invalid names tile HTTPS request/);
});

test('the pinned read diagnoses redirect, absence, rate limit and malformed gzip without fallback', async () => {
  for (const status of [302, 404, 429]) {
    let calls = 0;
    const get = () => {
      calls += 1;
      return reply(null, status);
    };
    await assert.rejects(readPinnedTile(list, testRequest, psl, get), { name: 'NamesTileError', code: 'status', message: `names tile returned HTTP ${status}` });
    assert.equal(calls, 1);
  }
  const concatenated = Buffer.concat(rows.map((row) => gzipSync(`${JSON.stringify(row)}\n`)));
  assert.equal(gunzipSync(concatenated).toString().split('\n').length, 3);
  for (const malformed of [concatenated, Buffer.concat([synthetic, Buffer.from([0])]), synthetic.subarray(0, synthetic.length - 1)]) {
    await assert.rejects(
      readPinnedTile(list, testRequest, psl, async () => reply(malformed)),
      (e) => e instanceof NamesTileError && e.code === 'gzip',
    );
  }
});
