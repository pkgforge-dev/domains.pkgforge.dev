import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { canonicalJson } from '@domains/adapter';
import { artifactType, SOURCE_URL, TITLE } from '@domains/ghcr';
import { loadPsl } from '@domains/names';
import { advance, cursorOf, emptyState, encodeProposal, encodeState, parseProposal, proposedRefs } from '@domains/state';
import { readPinnedTile, verifyLogList } from '../../adapters/ct-tiles/src/index.ts';
import { registry, sha } from '../root/fixture.mjs';
import { DEFAULT_PSL, DEFAULT_SOURCES, loadRegistry } from '../verify-pack.mjs';
import { writeCtTileRaw } from './ct-tile-raw.mjs';
import { main } from './ct-tile-recover.mjs';
import { diskWriter } from './writer.mjs';

const LIST = fileURLToPath(new URL('../../adapters/ct-tiles/test/fixtures/chrome-v3-98.9.json', import.meta.url));
const LIST_PIN = '073e0f144677b7a65bb05788b0d6f29a70c10d23b9b42dec5dcf410a7dc293ad';
const START = '2026-11-29T06:30:00Z';
const END = '2026-11-29T07:00:00Z';
const AT = '2026-11-29T07:01:00Z';
const SOURCE = 'ct-geomys';
const RUN = '917';
const ANN = 'dev.pkgforge.domains.';
const CREATED = 'org.opencontainers.image.created';
const CT_REPO = '/domains.pkgforge.dev/obs/';
const OLD_TAG = `sha256:${'0'.repeat(64)}`;

function seedState(reg, state, tag = 'latest') {
  return reg.seed('state', tag, artifactType('state'), { [CREATED]: state.updated }, [{ title: 'state.json', bytes: encodeState(state), mediaType: 'application/json' }]);
}

async function fixture(t, { initialCursor, names = [['www.example.com'], ['*.example.org']] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ct-tile-recover-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reg = registry({ t0: Date.parse(AT) });
  t.after(reg.close);
  const state = emptyState(END);
  if (initialCursor !== undefined) {
    state.cursors['ct-tiles'] = initialCursor;
    state.moved['ct-tiles'] = { at: END, run: '889' };
  }
  const stateDigest = seedState(reg, state);
  const list = verifyLogList(readFileSync(LIST), LIST_PIN);
  const psl = await loadPsl(readFileSync(DEFAULT_PSL));
  const body = gzipSync(
    [
      { Timestamp: Date.parse(START) + 1000, DNS: names[0] },
      { Timestamp: Date.parse(START) + 2000, DNS: names[1] },
    ]
      .map((row) => `${JSON.stringify(row)}\n`)
      .join(''),
  );
  const index = 3429226;
  const tile = { logId: 'WW5sM4aUsllyolbIoOjdkEp26Ag92oc7AQg4KBQ87lk=', tile: index, width: 2, usedStart: index * 256, usedEnd: index * 256 + 2, length: body.length, sha256: sha(body).slice(7) };
  const window = { start: START, end: END };
  const get = async () => new Response(body, { headers: { 'content-type': 'application/jsonl', 'content-encoding': 'gzip' } });
  const decoded = await readPinnedTile(list, tile, psl, get, tile.sha256);
  const rawDir = join(root, 'raw');
  const partBytes = 64;
  const raw = await writeCtTileRaw({ directory: rawDir, source: SOURCE, window, list, psl, tiles: [tile], limits: { partBytes }, get });
  const rawDigest = reg.seed(
    'obs',
    raw.tag,
    artifactType('raw'),
    {
      'org.opencontainers.image.source': SOURCE_URL,
      [CREATED]: END,
      [`${ANN}source`]: SOURCE,
      [`${ANN}span.start`]: START,
      [`${ANN}span.end`]: END,
      [`${ANN}bytes`]: String(raw.bytes),
      [`${ANN}members`]: String(raw.members),
      [`${ANN}sha256`]: raw.payloadSha256,
      [`${ANN}adapter`]: 'ct-tiles',
      [`${ANN}parser`]: 'ct-tiles/1',
      [`${ANN}url`]: 'https://www.gstatic.com/ct/log_list/v3/log_list.json',
      [`${ANN}fetched`]: AT,
      [`${ANN}run`]: RUN,
    },
    raw.layers.map(({ title, mediaType }) => ({ title, mediaType, bytes: readFileSync(join(rawDir, title)) })),
  );
  const packDir = join(root, 'packs');
  mkdirSync(packDir);
  const writer = diskWriter({ dir: packDir, adapter: 'ct-tiles', sources: loadRegistry(DEFAULT_SOURCES), psl: psl.sha256, run: RUN, fetched: AT });
  const datasets = ['names', 'domains'];
  for (const dataset of datasets) {
    await writer.write({ source: SOURCE, dataset, window, cursorBefore: null, cursorAfter: null, precision: 'second' }, decoded[dataset]);
  }
  function seedPartner(dataset, edit = () => undefined) {
    const pack = writer.segments.find((w) => w.segment.dataset === dataset);
    const { annotations, layers, artifactType: kind } = pack.manifest.json;
    const head = { ...annotations, [`${ANN}raw`]: raw.tag, [`${ANN}raw.manifest`]: rawDigest, [`${ANN}raw.index`]: `sha256:${raw.indexSha256}` };
    const files = layers.map((layer) => {
      const title = layer.annotations[TITLE];
      return { title, mediaType: layer.mediaType, bytes: readFileSync(join(pack.dir, title)) };
    });
    edit(head, files);
    const digest = reg.seed('obs', pack.tag, kind, head, files);
    return { digest, tag: pack.tag };
  }
  const pinned = Object.fromEntries(datasets.map((dataset) => [dataset, seedPartner(dataset)]));
  const plan = {
    format: 'domains.ct-tile-recovery.v1',
    source: SOURCE,
    window,
    ctListSha256: LIST_PIN,
    pslSha256: psl.sha256,
    stateDigest,
    rawDigest,
    partners: Object.fromEntries(datasets.map((dataset) => [dataset, pinned[dataset].digest])),
    tiles: [tile],
    partBytes,
    run: RUN,
    attempt: 1,
    at: AT,
  };
  const planPath = join(root, 'plan.json');
  const argv = ['--plan', planPath, '--ct-list', LIST, '--psl', DEFAULT_PSL];
  async function run(input = plan, args = argv) {
    writeFileSync(planPath, typeof input === 'string' ? input : `${canonicalJson(input)}\n`);
    const output = [];
    const errors = [];
    const code = await main(args, { out: (value) => output.push(Buffer.from(value)), err: (line) => errors.push(line) });
    return { code, output, errors };
  }
  const keep = () => new Map(reg.w.manifests);
  return { reg, state, raw, plan, pinned, argv, run, keep, seedPartner };
}

function refused(result, pattern) {
  assert.equal(result.code, 1, result.errors.join('\n'));
  assert.deepEqual(result.output, []);
  assert.match(result.errors.join('\n'), pattern);
}

test('an interrupted tile run yields one exact proposal only once both tags have verified partners', async (t) => {
  const f = await fixture(t, { initialCursor: { logs: { pinned: { next: 92 } } } });
  const tags = Object.values(f.pinned).map(({ tag }) => `obs:${tag}`);
  const original = f.keep();
  for (const tag of tags) f.reg.w.manifests.delete(tag);
  const before = f.reg.w.requests.length;
  refused(await f.run(), /GHCR holds no manifest/);
  assert.ok(f.reg.w.requests.slice(before).every(({ init }) => init.method === 'HEAD'));
  f.reg.w.manifests.set(tags[0], original.get(tags[0]));
  refused(await f.run(), /GHCR holds no manifest/);
  f.reg.w.manifests.delete(tags[0]);
  f.reg.w.manifests.set(tags[1], original.get(tags[1]));
  refused(await f.run(), /GHCR holds no manifest/);
  f.reg.w.manifests.set(tags[0], original.get(tags[0]));
  assert.deepEqual(f.keep(), original);
  const once = await f.run();
  assert.equal(once.code, 0, once.errors.join('\n'));
  assert.deepEqual(once.errors, []);
  assert.equal(once.output.length, 1);
  const proposal = parseProposal(once.output[0]);
  assert.deepEqual(once.output[0], Buffer.from(encodeProposal(proposal)));
  assert.equal(proposal.adapter, 'ct-tiles');
  assert.equal(proposal.lane, null);
  assert.deepEqual(proposal.before, cursorOf(f.state, 'ct-tiles'));
  assert.deepEqual(proposal.after, proposal.before);
  assert.deepEqual(
    proposal.segments.map(({ dataset, count }) => ({ dataset, count })),
    [
      { dataset: 'names', count: 2 },
      { dataset: 'domains', count: 2 },
    ],
  );
  assert.deepEqual(proposal.raw, [{ ref: `obs:${f.raw.tag}`, digest: f.plan.rawDigest, source: SOURCE, start: START, end: END }]);
  assert.deepEqual(await f.run(), once);
  assert.deepEqual(f.keep(), original);
  assert.ok(f.reg.w.requests.every(({ init }) => init.method === 'GET' || init.method === 'HEAD'));
  const refs = new Map(proposedRefs(proposal).map(({ ref, digest }) => [ref, digest]));
  const applied = advance(f.state, [proposal], (ref) => refs.get(ref), { now: AT, run: RUN });
  assert.equal(applied.accepted.length, 1);
  assert.deepEqual(
    applied.state.owed.map(({ ref, digest }) => [ref, digest]),
    tags.map((ref) => [ref, refs.get(ref)]).sort(),
  );
  assert.deepEqual(cursorOf(applied.state, 'ct-tiles'), proposal.before);
  for (const ref of refs.keys()) {
    const withheld = advance(f.state, [proposal], (wanted) => (wanted === ref ? null : refs.get(wanted)), { now: AT, run: RUN });
    assert.equal(withheld.accepted.length, 0);
    assert.deepEqual(withheld.state.owed, []);
    assert.equal(withheld.dropped[0].code, 'missing-tag');
  }
});

test('a bootstrap recovery preserves a null cursor and checks a terminal state pin', async (t) => {
  const f = await fixture(t);
  const good = await f.run();
  assert.equal(good.code, 0, good.errors.join('\n'));
  assert.equal(parseProposal(good.output[0]).after, null);
  const newer = seedState(f.reg, emptyState(AT), 'other');
  const before = f.keep();
  const intercept = f.reg.w.intercept;
  let stateHeads = 0;
  f.reg.w.intercept = (url, init) => {
    if (init.method === 'HEAD' && url.endsWith('/state/manifests/latest') && ++stateHeads === 2) f.reg.w.manifests.set('state:latest', before.get(`state:${newer}`));
    return intercept(url, init);
  };
  refused(await f.run(), /state:latest holds/);
  assert.equal(stateHeads, 2);
});

test('a pinned nonempty capture can produce two verified empty segments', async (t) => {
  const f = await fixture(t, { names: [[], []] });
  const result = await f.run();
  assert.equal(result.code, 0, result.errors.join('\n'));
  assert.deepEqual(
    parseProposal(result.output[0]).segments.map(({ count }) => count),
    [0, 0],
  );
});

test('a stale state or partner digest stops before reading any artifact bodies', async (t) => {
  const f = await fixture(t);
  for (const plan of [
    { ...f.plan, stateDigest: OLD_TAG },
    { ...f.plan, partners: { ...f.plan.partners, domains: OLD_TAG } },
  ]) {
    const at = f.reg.w.requests.length;
    refused(await f.run(plan), /holds .* expected/);
    assert.ok(f.reg.w.requests.slice(at).every(({ init }) => init.method === 'HEAD'));
  }
});

test('each partner must name the same exact raw tag, manifest digest and index digest', async (t) => {
  const f = await fixture(t);
  for (const dataset of ['names', 'domains']) {
    for (const key of ['raw', 'raw.manifest', 'raw.index']) {
      const { digest } = f.seedPartner(dataset, (annotations) => {
        annotations[`${ANN}${key}`] = key === 'raw' ? 'raw-wrong' : OLD_TAG;
      });
      refused(await f.run({ ...f.plan, partners: { ...f.plan.partners, [dataset]: digest } }), new RegExp(`unexpected dev\\.pkgforge\\.domains\\.${key.replaceAll('.', '\\.')} annotation`));
    }
    f.seedPartner(dataset);
  }
  refused(await f.run({ ...f.plan, tiles: f.plan.tiles.map((tile) => ({ ...tile, usedStart: tile.usedStart + 1 })) }), /canonical capture plan/);
});

test('recovery hashes both OCI partner layers and verifies their DPK1 content against the same checked bytes', async (t) => {
  const f = await fixture(t);
  const manifest = JSON.parse(f.reg.w.manifests.get(`obs:${f.pinned.domains.digest}`));
  const idx = manifest.layers.at(-1).digest;
  const bytes = f.reg.bytes.get(idx);
  const altered = new Uint8Array(bytes);
  altered[0] ^= 1;
  f.reg.bytes.set(idx, altered);
  const tempBefore = readdirSync(tmpdir()).filter((name) => name.startsWith('domains-tile-recover-'));
  refused(await f.run(), /OCI layer digest differs/);
  f.reg.bytes.set(idx, bytes);
  const { digest } = f.seedPartner('domains', (_annotations, layers) => {
    layers.at(-1).bytes[0] ^= 1;
  });
  refused(await f.run({ ...f.plan, partners: { ...f.plan.partners, domains: digest } }), /pack verification fail \(idx/);
  assert.deepEqual(
    readdirSync(tmpdir()).filter((name) => name.startsWith('domains-tile-recover-')),
    tempBefore,
  );
});

test('the final tag recheck rejects a raw alias that moved while verifying the partners', async (t) => {
  const f = await fixture(t);
  const reg = f.reg;
  const intercept = reg.w.intercept;
  const wrongRaw = reg.w.manifests.get(`obs:${f.pinned.names.digest}`);
  let rawHeads = 0;
  reg.w.intercept = (url, init) => {
    if (init.method === 'HEAD' && url.endsWith(`${CT_REPO}manifests/${f.raw.tag}`) && ++rawHeads === 3) reg.w.manifests.set(`obs:${f.raw.tag}`, wrongRaw);
    return intercept(url, init);
  };
  refused(await f.run(), /raw-ct-geomys.*holds/);
  assert.equal(rawHeads, 3);
});

test('the final tag recheck rejects a partner alias that moved while verifying the pack', async (t) => {
  const f = await fixture(t);
  const { reg, pinned } = f;
  const intercept = reg.w.intercept;
  const moved = reg.w.manifests.get(`obs:${pinned.names.digest}`);
  let domainHeads = 0;
  reg.w.intercept = (url, init) => {
    if (init.method === 'HEAD' && url.endsWith(`${CT_REPO}manifests/${pinned.domains.tag}`) && ++domainHeads === 2) reg.w.manifests.set(`obs:${pinned.domains.tag}`, moved);
    return intercept(url, init);
  };
  refused(await f.run(), /ct-geomys.*-d holds/);
  assert.equal(domainHeads, 2);
});

test('an invalid plan or local hash pin is refused before contacting the registry', async (t) => {
  const f = await fixture(t);
  const at = f.reg.w.requests.length;
  refused(await f.run({ ...f.plan, pslSha256: OLD_TAG.slice(7) }), /PSL differs/);
  refused(await f.run(JSON.stringify(f.plan)), /canonical/);
  refused(await f.run({ ...f.plan, at: START }), /time at or after/);
  refused(await f.run({ ...f.plan, window: { start: START, end: '2026-11-29T07:00:01Z' } }), /hour edge/);
  assert.equal(f.reg.w.requests.length, at);
  const repeated = await f.run(f.plan, [...f.argv, '--plan', f.argv[1]]);
  assert.equal(repeated.code, 2);
  assert.deepEqual(repeated.output, []);
});
