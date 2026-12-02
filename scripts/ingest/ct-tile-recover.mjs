// Recover one already-published names/domains pair as a cursor-preserving
// state proposal. Stdout is the proposal only after all exact reads pass.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { canonicalJson } from '@domains/adapter';
import { CREATED_ANNOTATION, EMPTY_CONFIG, LAYER_MEDIA_TYPE, MANIFEST_MEDIA_TYPE, MAX_LAYERS, SOURCE_ANNOTATION } from '@domains/compact';
import { artifactType, DIGEST, GhcrError, LATEST, repoOf, segTag, SOURCE_URL, TITLE } from '@domains/ghcr';
import { loadPsl } from '@domains/names';
import { expectFromAnnotations, IDX_TITLE, PackError, partTitle, VERIFY_ANNOTATIONS, verifyPack } from '@domains/pack';
import { QUARANTINE_ANNOTATION, TIER_ANNOTATION } from '@domains/root';
import { cursorOf, encodeProposal, isSecond, propose, RUN_ID, StateError } from '@domains/state';
import { LOG_LIST_MAX_BYTES, SOURCE_BITS, verifyLogList } from '../../adapters/ct-tiles/src/index.ts';
import { layerRanges } from '../ghcr/layer-ranges.mjs';
import { RateLimitError, readPaused } from '../ghcr/rate.mjs';
import { MAX_BYTES as PSL_MAX_BYTES } from '../ref/fetch-psl.mjs';
import { Fault } from '../root/lib.mjs';
import { readStateAt, STATE_REPO } from '../state/lib.mjs';
import { DEFAULT_SOURCES, ghcrFormReader, loadRegistry, openPack } from '../verify-pack.mjs';
import { verifyCtTileRawOci } from './ct-tile-raw.mjs';
import { readBoundedFile } from './ct-tiles.mjs';
import { RAW_MEMBER_LIMITS } from './raw-members.mjs';
import { RAW_PART_BYTES } from './writer.mjs';

const PLAN_FORMAT = 'domains.ct-tile-recovery.v1';
const ADAPTER = 'ct-tiles';
const ANN = 'dev.pkgforge.domains.';
const A = VERIFY_ANNOTATIONS;
const OBS = repoOf('obs');
const SHA256 = /^[0-9a-f]{64}$/;
const DATASETS = ['names', 'domains'];
const HOUR_MS = 3_600_000;
const PLAN_MAX_BYTES = RAW_MEMBER_LIMITS.maxIndexBytes;
// The ordinary verifier reads the entire index and streams blocks from parts.
const PACK_MAX_BYTES = 256 * 1024 * 1024;
const PACK_INDEX_MAX_BYTES = 16 * 1024 * 1024;
const REQUIRE = ['dataset', 'length', 'count', 'sha256', 'psl', 'sources', 'precision'];
const USAGE = 'usage: node scripts/ingest/ct-tile-recover.mjs --plan FILE --ct-list FILE --psl FILE';
const FLAGS = ['plan', 'ct-list', 'psl'];
const PLAN_FIELDS = ['format', 'source', 'window', 'ctListSha256', 'pslSha256', 'stateDigest', 'rawDigest', 'partners', 'tiles', 'run', 'attempt', 'at'];
const TILE_FIELDS = ['logId', 'tile', 'width', 'usedStart', 'usedEnd', 'length', 'sha256'];

class RecoveryError extends Error {}

function fields(value, required, optional = []) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

function parsePlan(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const plan = JSON.parse(text);
  if (!fields(plan, PLAN_FIELDS, ['partBytes']) || plan.format !== PLAN_FORMAT || text !== `${canonicalJson(plan)}\n`) {
    throw new RecoveryError(`the plan must be canonical ${PLAN_FORMAT} JSON`);
  }
  if (typeof plan.source !== 'string' || !Object.hasOwn(SOURCE_BITS, plan.source)) throw new RecoveryError('the plan must name a CT tile source');
  if (!fields(plan.window, ['start', 'end']) || !isSecond(plan.window.start) || !isSecond(plan.window.end) || plan.window.start >= plan.window.end) {
    throw new RecoveryError('the plan needs one nonempty UTC window');
  }
  const { start, end } = plan.window;
  if (Math.floor(Date.parse(start) / HOUR_MS) !== Math.floor((Date.parse(end) - 1) / HOUR_MS)) throw new RecoveryError('the planned window crosses an hour edge');
  if (!isSecond(plan.at) || end > plan.at || typeof plan.run !== 'string' || !RUN_ID.test(plan.run) || !Number.isSafeInteger(plan.attempt) || plan.attempt < 1) {
    throw new RecoveryError('the plan needs a run, attempt and time at or after its window end');
  }
  if (!fields(plan.partners, DATASETS)) throw new RecoveryError('the plan must pin exactly one names and one domains partner');
  const pinned = [plan.stateDigest, plan.rawDigest, ...DATASETS.map((name) => plan.partners[name])];
  if (pinned.some((value) => typeof value !== 'string' || !DIGEST.test(value)) || new Set(pinned).size !== pinned.length) {
    throw new RecoveryError('the plan must give distinct full OCI digests for state, raw and both partners');
  }
  if ([plan.ctListSha256, plan.pslSha256].some((value) => typeof value !== 'string' || !SHA256.test(value))) throw new RecoveryError('the plan needs full Chrome list and PSL hashes');
  if (!Array.isArray(plan.tiles) || plan.tiles.length < 1 || plan.tiles.length > RAW_MEMBER_LIMITS.maxMembers || plan.tiles.some((tile) => !fields(tile, TILE_FIELDS))) {
    throw new RecoveryError('the plan must give a bounded exact tile capture');
  }
  if (plan.partBytes !== undefined && (!Number.isSafeInteger(plan.partBytes) || plan.partBytes < 1 || plan.partBytes > RAW_PART_BYTES)) {
    throw new RecoveryError('the planned raw part size exceeds its bounds');
  }
  return plan;
}

async function loadInputs(options) {
  try {
    const plan = parsePlan(await readBoundedFile(options.plan, PLAN_MAX_BYTES));
    const [listBytes, pslBytes] = await Promise.all([readBoundedFile(options['ct-list'], LOG_LIST_MAX_BYTES), readBoundedFile(options.psl, PSL_MAX_BYTES)]);
    const list = verifyLogList(listBytes, plan.ctListSha256);
    const psl = await loadPsl(pslBytes);
    if (psl.sha256 !== plan.pslSha256) throw new RecoveryError('the PSL differs from the recovery plan');
    return { plan, list, psl };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new RecoveryError(`recovery input: ${error.message}`, { cause: error });
  }
}

async function headPin(reader, repo, tag, digest) {
  const found = await readPaused(`${repo}:${tag}`, () => reader.headManifest(repo, tag));
  if (found.digest !== digest) throw new RecoveryError(`${repo}:${tag} holds ${found.digest}, expected ${digest}`);
  return found.size;
}

function checkPartner(manifest, tag, dataset, raw, plan, row) {
  const fail = (detail) => new RecoveryError(`obs:${tag}: ${detail}`);
  if (manifest.artifactType !== artifactType('segment') || manifest.mediaType !== MANIFEST_MEDIA_TYPE || manifest.manifests !== undefined) {
    throw fail('requires an OCI segment manifest');
  }
  if (Object.entries(EMPTY_CONFIG).some(([key, value]) => manifest.config?.[key] !== value)) throw fail('requires the empty OCI pack config');
  const a = manifest.annotations;
  const expected = {
    [SOURCE_ANNOTATION]: SOURCE_URL,
    [CREATED_ANNOTATION]: plan.window.end,
    [TIER_ANNOTATION]: 'seg',
    [A.dataset]: dataset,
    [A.source]: plan.source,
    [A.spanStart]: plan.window.start,
    [A.spanEnd]: plan.window.end,
    [A.precision]: 'second',
    [A.psl]: plan.pslSha256,
    [`${ANN}adapter`]: ADAPTER,
    [`${ANN}parser`]: row.parser,
    [`${ANN}raw`]: raw.tag,
    [`${ANN}raw.manifest`]: raw.manifestDigest,
    [`${ANN}raw.index`]: `sha256:${raw.indexSha256}`,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (a?.[key] !== value) throw fail(`unexpected ${key} annotation`);
  }
  if (a[QUARANTINE_ANNOTATION] !== undefined) throw fail('a quarantined partner cannot enter tile recovery');
  const layers = manifest.layers ?? [];
  if (layers.length < 2 || layers.length > MAX_LAYERS) throw fail('unexpected partner layer count');
  let total = 0;
  for (const [i, layer] of layers.entries()) {
    const index = i === layers.length - 1;
    const title = index ? IDX_TITLE : partTitle(i);
    const limit = index ? PACK_INDEX_MAX_BYTES : PACK_MAX_BYTES;
    if (layer.annotations?.[TITLE] !== title || layer.mediaType !== LAYER_MEDIA_TYPE || layer.size < 1 || layer.size > limit) throw fail(`invalid layer ${title}`);
    total += layer.size;
    if (total > PACK_MAX_BYTES) throw fail('partner exceeds its total byte cap');
  }
}

async function* hashLayer(reader, layer, tag, title) {
  const hash = createHash('sha256');
  for await (const bytes of layerRanges(reader, OBS, layer, title)) {
    hash.update(bytes);
    yield bytes;
  }
  if (`sha256:${hash.digest('hex')}` !== layer.digest) throw new RecoveryError(`obs:${tag}/${title}: OCI layer digest differs`);
}

async function verifyPartnerBody(reader, { tag, json }, psl, registry, at) {
  // The ordinary verifier opens exactly the bytes whose OCI hashes passed.
  // A second registry read of a layer cannot substitute different bytes.
  const dir = await mkdtemp(join(tmpdir(), 'domains-tile-recover-'));
  try {
    const files = [];
    for (const layer of json.layers) {
      const title = layer.annotations[TITLE];
      const file = join(dir, title);
      await pipeline(hashLayer(reader, layer, tag, title), createWriteStream(file, { flags: 'wx', mode: 0o600 }));
      files.push(file);
    }
    const pack = await openPack({ parts: files.slice(0, -1), idx: files.at(-1) });
    let result;
    try {
      result = await verifyPack(pack.idx, pack.parts, expectFromAnnotations(json.annotations), { psl, registry, now: at, require: REQUIRE });
    } finally {
      await pack.close();
    }
    if (!result.ok) {
      const details = [...result.errors.map(({ check }) => check), ...result.unverified.filter((check) => REQUIRE.includes(check))];
      throw new RecoveryError(`obs:${tag}: pack verification ${result.verdict} (${details.join(', ')})`);
    }
    return result.stats.records;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readPartner(reader, { tag, digest, dataset }, size, raw, plan, row, psl, registry) {
  const { bytes, json } = await readPaused(`obs:${tag}@${digest}`, () => reader.getManifest(OBS, digest));
  if (bytes.length !== size) throw new RecoveryError(`obs:${tag}: manifest and tag lengths differ`);
  checkPartner(json, tag, dataset, raw, plan, row);
  const count = await verifyPartnerBody(reader, { tag, json }, psl, registry, plan.at);
  return { ref: `obs:${tag}`, digest, source: plan.source, dataset, ...plan.window, count, quarantined: false };
}

async function recover({ plan, list, psl }) {
  const reader = ghcrFormReader();
  const registry = loadRegistry(DEFAULT_SOURCES);
  const row = registry.find((s) => s.id === plan.source);
  if (row === undefined) throw new RecoveryError('the recovery source is absent from the registry');
  const { start, end } = plan.window;
  const partners = DATASETS.map((dataset) => ({ dataset, tag: segTag(plan.source, start, end, dataset === 'domains' ? 'd' : undefined), digest: plan.partners[dataset] }));
  const pinnedState = () => headPin(reader, STATE_REPO, LATEST, plan.stateDigest);
  const checkPartners = () => Promise.all(partners.map(({ tag, digest }) => headPin(reader, OBS, tag, digest)));
  await pinnedState();
  const sizes = await checkPartners();
  const { state } = await readStateAt(reader, plan.stateDigest);
  const raw = await verifyCtTileRawOci({
    source: plan.source,
    window: plan.window,
    list,
    psl,
    tiles: plan.tiles,
    digest: plan.rawDigest,
    ...(plan.partBytes === undefined ? {} : { limits: { partBytes: plan.partBytes } }),
  }).catch((error) => {
    if (!(error instanceof Error)) throw error;
    throw new RecoveryError(`raw readback: ${error.message}`, { cause: error });
  });
  const segments = [];
  for (const [i, partner] of partners.entries()) segments.push(await readPartner(reader, partner, sizes[i], raw, plan, row, psl, registry));
  // The immutable reads can take longer than a tag lookup. Check every
  // alias again before making either verified partner eligible for state.
  await Promise.all([headPin(reader, OBS, raw.tag, raw.manifestDigest), checkPartners()]);
  await pinnedState();
  const cursor = cursorOf(state, ADAPTER);
  return propose({
    adapter: ADAPTER,
    lane: null,
    run: plan.run,
    attempt: plan.attempt,
    at: plan.at,
    before: cursor,
    after: cursor,
    segments,
    raw: [{ ref: `obs:${raw.tag}`, digest: raw.manifestDigest, source: plan.source, ...plan.window }],
    history: [],
  });
}

export async function main(argv, { out = (bytes) => process.stdout.write(bytes), err = console.error } = {}) {
  let values;
  try {
    const parsed = parseArgs({ args: argv, tokens: true, options: Object.fromEntries(FLAGS.map((name) => [name, { type: 'string' }])) });
    values = parsed.values;
    if (parsed.tokens.length !== FLAGS.length || FLAGS.some((flag) => typeof values[flag] !== 'string' || values[flag].trim() === '')) throw new RecoveryError(USAGE);
  } catch {
    err(USAGE);
    return 2;
  }
  try {
    const bytes = encodeProposal(await recover(await loadInputs(values)));
    out(bytes);
    return 0;
  } catch (error) {
    if (error instanceof RecoveryError || error instanceof Fault || error instanceof StateError || error instanceof GhcrError || error instanceof RateLimitError || error instanceof PackError) {
      err(`ct-tile-recover: ${error.message}`);
      return 1;
    }
    err(`ct-tile-recover: internal error: ${error instanceof Error ? error.stack : String(error)}`);
    return 70;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
