// Anonymous materialization of the files an offline history build reads.
// The first pass verifies every manifest and counts missing bytes and ranges.
// Each file then appears at its archive path only after its bytes verify.
import { createHash } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, open, readFile, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { FACTS_MAX_BYTES, FACTS_TITLE } from '@domains/adapter';
import { CREATED_ANNOTATION, dayOf, DEFAULT_SORT_ROWS, LAYER_MEDIA_TYPE, QUARANTINED_INPUTS_ANNOTATION, RUN_ANNOTATION, SOURCE_ANNOTATION } from '@domains/compact';
import { fileDigest } from '@domains/compact/node';
import { artifactType, DIGEST, MANIFEST_LIMIT_BYTES, parseManifest, TITLE } from '@domains/ghcr';
import { IDX_TITLE, partTitle, TIME_IDX_TITLE, timePartTitle, VERIFY_ANNOTATIONS } from '@domains/pack';
import { QUARANTINE_ANNOTATION, TIER_ANNOTATION, validatePack, validateRoot } from '@domains/root';
import { readPaused } from '../ghcr/rate.mjs';
import { Fault, LAYER_MAX_BYTES, readRootJson, UsageError } from '../root/lib.mjs';
import { blobSource } from '../verify-pack.mjs';
import { auditFeedScope, HISTORY_PLAN_FORMAT } from './history-plan.mjs';
import { bitsOf } from './hour.mjs';
import { IDX_MAX_BYTES } from './plan.mjs';

export const HISTORY_CHUNK_BYTES = 4 * 1024 * 1024;
const MANIFEST = 'manifest.json';
const UNSAFE_PATH = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const DATASETS = ['domains', 'feed'];
const HOUR_ANNOTATIONS = new Set([...Object.values(VERIFY_ANNOTATIONS), CREATED_ANNOTATION, RUN_ANNOTATION, SOURCE_ANNOTATION, TIER_ANNOTATION]);
const sameSpan = (a, b) => a.start === b.start && a.end === b.end;
const isDigest = (value) => typeof value === 'string' && DIGEST.test(value);
const describe = (bytes) => ({ digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, size: bytes.byteLength });

// A tag is the complete archive directory key, including on Windows.
// Duplicates of the same pack may add a role; conflicting packs cannot.
function archivePacks(plan) {
  if (
    plan?.format !== HISTORY_PLAN_FORMAT ||
    !isDigest(plan.root?.digest) ||
    !Number.isSafeInteger(plan.root.seq) ||
    plan.root.seq < 1 ||
    typeof plan.root.psl !== 'string' ||
    !/^[0-9a-f]{64}$/.test(plan.root.psl) ||
    !['earlier', 'replay', 'targets', 'tags', 'downstream'].every((field) => Array.isArray(plan[field]))
  ) {
    throw new Fault('the input is not a complete historical compaction plan');
  }
  if (plan.replay.length < 1 || plan.replay.length > 366 || !plan.span) throw new Fault('the historical replay must span 1 to 366 days');
  const entries = new Map();
  function add(dataset, entry, role) {
    const pack = validatePack(dataset, entry, `historical ${role} ${dataset} pack`);
    if (UNSAFE_PATH.test(pack.tag) || pack.tag.endsWith('.')) throw new Fault(`${pack.tag}: unsafe archive path`);
    const old = entries.get(pack.tag);
    if (old !== undefined && (old.dataset !== dataset || !isDeepStrictEqual(old.pack, pack))) throw new Fault(`${pack.tag}: conflicting immutable archive references`);
    const item = old ?? { dataset, pack, key: false, facts: false };
    item.key ||= role !== 'target';
    item.facts ||= role === 'day domains';
    entries.set(pack.tag, item);
    return pack;
  }
  let at = plan.span.start;
  const dates = new Map();
  for (const saved of plan.replay) {
    const day = dayOf(saved?.date);
    if (day.start !== at || !Array.isArray(saved.domains)) throw new Fault(`${day.date}: replay dates and domains inputs do not form the planned span`);
    const domains = saved.domains.map((p) => add('domains', p, 'day domains'));
    if (
      domains.filter((p) => p.tier === 'd').length !== 1 ||
      domains.some((p) => !['d', 'seg'].includes(p.tier) || p.span.start < day.start || p.span.end > day.end) ||
      new Set(domains.map((p) => p.tag)).size !== domains.length
    ) {
      throw new Fault(`${day.date}: unsupported historical domains inputs`);
    }
    const carry = add('feed', saved.carry, 'carry');
    if (carry.tier !== 'd' || !sameSpan(carry.span, day)) throw new Fault(`${day.date}: its archived carry must cover the exact feed day`);
    dates.set(day.date, day);
    at = day.end;
  }
  if (at !== plan.span.end) throw new Fault('replay days do not exhaust the historical span');
  for (const entry of plan.earlier) {
    const pack = add('domains', entry, 'earlier');
    if (pack.span.end > plan.span.start) throw new Fault(`${pack.tag}: earlier domains input crosses into the replay`);
  }
  const covered = new Set();
  for (const target of plan.targets) {
    if (!DATASETS.includes(target?.dataset) || !Array.isArray(target.days) || target.days.length === 0) throw new Fault('unsupported historical target');
    const pack = add(target.dataset, target.pack, 'target');
    if (!['d', 'w', 'm'].includes(pack.tier)) throw new Fault(`${pack.tag}: unsupported historical target tier`);
    let next = pack.span.start;
    for (const date of target.days) {
      const day = dates.get(date);
      const key = `${target.dataset}:${date}`;
      if (day === undefined || day.start !== next || covered.has(key)) throw new Fault(`${pack.tag}: target days overlap or do not cover the original span`);
      covered.add(key);
      next = day.end;
    }
    if (next !== pack.span.end) throw new Fault(`${pack.tag}: target days do not cover the original span`);
  }
  if (covered.size !== DATASETS.length * dates.size) throw new Fault('targets do not cover every replay day');
  if (new Set([...entries.values()].filter((item) => item.key).map((item) => item.pack.psl)).size !== 1) throw new Fault('historical inputs do not share a PSL');
  return entries.values();
}

async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function directory(path, create = false) {
  if (create) await mkdir(path, { recursive: true });
  const info = await statIfPresent(path);
  if (info !== null && !info.isDirectory()) throw new Fault(`${path}: archive path must be a real directory`);
}

async function unaliasedArchivePath(path, create = false) {
  const chain = [];
  for (let directoryPath = path; ; directoryPath = dirname(directoryPath)) {
    chain.push(directoryPath);
    if (dirname(directoryPath) === directoryPath) break;
  }
  for (const segment of chain.reverse()) await directory(segment);
  if (create) await directory(path, true);
}

async function existing(path) {
  const info = await statIfPresent(path);
  if (info !== null && !info.isFile()) throw new Fault(`${path}: archive path must be a regular file`);
  return info;
}

function checkDescription(got, want, label) {
  if (got.size !== want.size || got.digest !== want.digest) throw new Fault(`${label}: expected ${want.size} B at ${want.digest}, read ${got.size} B at ${got.digest}`);
}

export function provisionalBits(registry, pack) {
  const bits = bitsOf(registry, pack.sources, pack.tag);
  if (registry.some((source) => bits.has(source.bit) && source.precision !== 'second')) throw new Fault(`${pack.tag}: provisional sources require second precision`);
  return bits;
}

export function hourAnnotationProblem(manifest, pack) {
  const annotations = manifest.annotations ?? {};
  if (Object.keys(annotations).some((name) => !HOUR_ANNOTATIONS.has(name))) return 'hour has manifest annotations outside the ordinary hourly writer';
  const precision = annotations[VERIFY_ANNOTATIONS.precision];
  if (precision !== undefined && (precision !== 'second' || pack.sources.length !== 1)) return 'hour declares precision outside the ordinary hourly writer';
  return null;
}

function checkHourManifest(archive, pack) {
  const parts = [...pack.parts.map((_, index) => partTitle(index)), IDX_TITLE, ...(pack.time === undefined ? [] : [...pack.time.parts.map((_, index) => timePartTitle(index)), TIME_IDX_TITLE])];
  if (!isDeepStrictEqual([...archive.layers.keys()], parts)) throw new Fault(`${pack.tag}: provisional manifest has unexpected layers or copy order`);
  for (const [title, { mediaType }] of archive.layers) {
    if (mediaType !== LAYER_MEDIA_TYPE) throw new Fault(`${pack.tag}/${title}: provisional copy layer requires media type ${LAYER_MEDIA_TYPE}`);
  }
  const problem = hourAnnotationProblem(archive.json, pack);
  if (problem !== null) throw new Fault(`${pack.tag}: ${problem}`);
}

async function verifiedFile(path, want) {
  const info = await existing(path);
  if (info === null) return false;
  if (info.size !== want.size) throw new Fault(`${path}: expected ${want.size} B, found ${info.size} B`);
  checkDescription(await fileDigest(path), want, path);
  return true;
}

export function checkedArchiveManifest(bytes, dataset, pack) {
  const json = parseManifest(bytes, `${pack.tag} archive manifest`);
  const a = json.annotations ?? {};
  const A = VERIFY_ANNOTATIONS;
  const sources = [...new Set(a[A.source]?.split(',').map((source) => source.trim()))].sort();
  if (
    json.artifactType !== artifactType(pack.tier === 'seg' ? 'segment' : 'pack') ||
    a[A.dataset] !== dataset ||
    a[TIER_ANNOTATION] !== pack.tier ||
    a[A.spanStart] !== pack.span.start ||
    a[A.spanEnd] !== pack.span.end ||
    a[A.psl] !== pack.psl ||
    !isDeepStrictEqual(sources, pack.sources) ||
    a[A.sha256] !== pack.pack.sha256 ||
    a[A.count] !== String(pack.count) ||
    a[A.bytes] !== String(pack.pack.bytes) ||
    a[QUARANTINE_ANNOTATION] !== (pack.quarantine ? '1' : undefined) ||
    json.layers === undefined
  )
    throw new Fault(`${pack.tag}: immutable manifest disagrees with the planned pack`);

  const layers = new Map();
  for (const layer of json.layers) {
    const title = layer.annotations?.[TITLE];
    if (typeof title !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(title) || title.endsWith('.') || UNSAFE_PATH.test(title) || title === MANIFEST || layers.has(title) || layer.size === 0) {
      throw new Fault(`${pack.tag}: invalid or colliding manifest layer title or descriptor`);
    }
    layers.set(title, layer);
  }
  const keyLayers = [[IDX_TITLE, pack.idx], ...pack.parts.map((p, i) => [partTitle(i), p])];
  const timeLayers = pack.time === undefined ? [] : [[TIME_IDX_TITLE, pack.time.idx], ...pack.time.parts.map((p, i) => [timePartTitle(i), p])];
  const foundTime = [...layers.keys()].filter((title) => title === TIME_IDX_TITLE || /^time\.part\.[0-9]{3,}$/.test(title));
  if (foundTime.length !== timeLayers.length) throw new Fault(`${pack.tag}: immutable manifest disagrees with the planned time copy`);
  for (const [title, want] of [...keyLayers, ...timeLayers]) {
    const layer = layers.get(title);
    if (layer === undefined) throw new Fault(`${pack.tag}: immutable manifest omits ${title}`);
    checkDescription(layer, want, `${pack.tag}/${title}`);
  }
  return { json, layers, keyLayers, timeLayers };
}

export function archiveReplayLayers({ json, layers, keyLayers, timeLayers }, { pack, key, facts, time = false }) {
  if (facts && json.annotations[QUARANTINED_INPUTS_ANNOTATION] !== undefined) throw new Fault(`${pack.tag}: recover separate canonical quarantine inputs before this replay`);
  if (!key) return [];
  if (pack.idx.size > IDX_MAX_BYTES) throw new Fault(`${pack.tag}/${IDX_TITLE}: layer exceeds the supported input size`);
  if (time && pack.time?.idx.size > IDX_MAX_BYTES) throw new Fault(`${pack.tag}/${TIME_IDX_TITLE}: layer exceeds the supported input size`);
  const factsLayer = layers.get(FACTS_TITLE);
  if (facts && factsLayer?.size > FACTS_MAX_BYTES) throw new Fault(`${pack.tag}/${FACTS_TITLE}: layer exceeds the supported input size`);
  return [...keyLayers, ...(time ? timeLayers : []), ...(facts && factsLayer !== undefined ? [[FACTS_TITLE, factsLayer]] : [])];
}

async function immutableManifest(path, pack, reader, deps) {
  const info = await existing(path);
  let bytes;
  if (info !== null) {
    if (info.size > MANIFEST_LIMIT_BYTES) throw new Fault(`${path}: archive manifest exceeds ${MANIFEST_LIMIT_BYTES} B`);
    bytes = await readFile(path);
  } else {
    const result = await readPaused(`${pack.tag} manifest ${pack.manifest}`, () => reader.getManifest(pack.repo, pack.manifest, { maxBytes: MANIFEST_LIMIT_BYTES }), deps);
    bytes = result.bytes;
  }
  const desc = describe(bytes);
  if (desc.size > MANIFEST_LIMIT_BYTES || desc.digest !== pack.manifest) throw new Fault(`${pack.tag}: manifest bytes do not match planned immutable digest ${pack.manifest}`);
  return { bytes, desc, present: info !== null };
}

// A hard link installs a verified file atomically on the same filesystem
// with exclusive creation. A concurrent identical install is reusable.
async function install(path, want, write) {
  if (await verifiedFile(path, want)) return false;
  const stage = await mkdtemp(join(dirname(path), '.history-stage-'));
  const temporary = join(stage, 'payload');
  try {
    const handle = await open(temporary, 'wx');
    try {
      await write(handle);
      await handle.sync();
    } finally {
      await handle.close();
    }
    checkDescription(await fileDigest(temporary), want, path);
    try {
      await link(temporary, path);
      return true;
    } catch (error) {
      if (error?.code !== 'EEXIST' || !(await verifiedFile(path, want))) throw error;
      return false;
    }
  } finally {
    if ((await statIfPresent(temporary)) !== null) await unlink(temporary);
    await rmdir(stage);
  }
}

export async function collectHistory(plan, output, reader, { preflight = false, log = () => undefined } = {}) {
  return collectArchive([...archivePacks(plan)], output, reader, { preflight, log });
}

export async function collectHistoryHours({ ref, rootFile, registry }, output, reader, { preflight = false, log = () => undefined } = {}) {
  if (!isDigest(ref)) throw new UsageError('--ref needs an immutable root digest');
  await unaliasedArchivePath(resolve(output));
  const local = await existing(rootFile);
  if (local === null) throw new UsageError(`${rootFile}: supply the pinned root.json bytes`);
  if (local.size > LAYER_MAX_BYTES) throw new Fault(`${rootFile}: root.json exceeds ${LAYER_MAX_BYTES} B`);
  const { digest, root } = await readRootJson(reader, ref, { log }, { localBytes: await readFile(rootFile) });
  const { span, downstream } = auditFeedScope(validateRoot(root));
  const day = dayOf(span.end.slice(0, 10));
  const packs = [];
  const deferred = [];
  for (const pack of downstream) {
    if (pack.span.start >= day.end) deferred.push({ tag: pack.tag, digest: pack.manifest, reason: 'needs intervening exact day evidence' });
    else if (pack.count > DEFAULT_SORT_ROWS) deferred.push({ tag: pack.tag, digest: pack.manifest, reason: 'exceeds the local time-copy sort bound' });
    else {
      provisionalBits(registry, pack);
      packs.push({ dataset: 'feed', pack, key: true, time: true, provisional: true });
    }
  }
  const report = await collectArchive(packs, output, reader, { preflight, log, checkDirectory: unaliasedArchivePath });
  return { root: { digest, seq: root.root_seq }, day: day.date, hours: packs.map(({ pack }) => ({ tag: pack.tag, digest: pack.manifest })), deferred, ...report };
}

async function collectArchive(packs, output, reader, { preflight, log, checkDirectory = directory }) {
  const root = resolve(output);
  await checkDirectory(root);
  // Finish path and root-descriptor validation before any manifest request.
  for (const { pack } of packs) {
    const dir = join(root, pack.tag);
    await checkDirectory(dir);
    await existing(join(dir, MANIFEST));
  }
  const pending = [];
  const report = {
    mode: preflight ? 'preflight' : 'collect',
    packs: packs.length,
    files: 0,
    bytes: 0,
    manifestReads: 0,
    manifestBytesRead: 0,
    missingRanges: 0,
    missingBlobBytes: 0,
    rangeBytes: HISTORY_CHUNK_BYTES,
    installed: 0,
    reused: 0,
  };
  const deps = { log };
  for (const item of packs) {
    const { pack } = item;
    const dir = join(root, pack.tag);
    const manifest = await immutableManifest(join(dir, MANIFEST), pack, reader, deps);
    const archive = checkedArchiveManifest(manifest.bytes, item.dataset, pack);
    if (item.provisional) checkHourManifest(archive, pack);
    const layers = archiveReplayLayers(archive, item);
    report.files += 1;
    report.bytes += manifest.desc.size;
    if (manifest.present) report.reused += 1;
    else {
      report.manifestReads += 1;
      report.manifestBytesRead += manifest.desc.size;
    }
    const blobs = [];
    for (const [title, desc] of layers) {
      const present = await verifiedFile(join(dir, title), desc);
      report.files += 1;
      report.bytes += desc.size;
      if (present) report.reused += 1;
      else {
        report.missingRanges += Math.ceil(desc.size / HISTORY_CHUNK_BYTES);
        report.missingBlobBytes += desc.size;
        blobs.push({ title, desc });
      }
    }
    if (!preflight && (!manifest.present || blobs.length > 0)) pending.push({ pack, dir, manifest: manifest.present ? null : manifest, blobs });
  }
  if (!Number.isSafeInteger(report.bytes)) throw new Fault('historical archive byte count exceeds the supported integer range');
  if (preflight || pending.length === 0) return report;

  await checkDirectory(root, true);
  for (const { pack, dir, manifest, blobs } of pending) {
    await checkDirectory(dir, true);
    if (manifest !== null) {
      if (await install(join(dir, MANIFEST), manifest.desc, (handle) => handle.writeFile(manifest.bytes))) report.installed += 1;
      else report.reused += 1;
    }
    for (const { title, desc } of blobs) {
      const source = blobSource(reader, pack.repo, desc, deps);
      const wrote = await install(join(dir, title), desc, async (handle) => {
        for (let at = 0; at < desc.size; at += HISTORY_CHUNK_BYTES) {
          await handle.writeFile(await source.read(at, Math.min(HISTORY_CHUNK_BYTES, desc.size - at)));
        }
      });
      if (wrote) report.installed += 1;
      else report.reused += 1;
    }
  }
  return report;
}
