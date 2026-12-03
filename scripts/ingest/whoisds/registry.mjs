import { rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson } from '@domains/adapter';
import { EMPTY_CONFIG } from '@domains/compact';
import { GhcrError, repoOf, SOURCE_URL } from '@domains/ghcr';
import { CREATED, EXIT as PUSH_EXIT, SOURCE as OCI_SOURCE, TITLE } from '../../ghcr/push.mjs';
import { readPaused } from '../../ghcr/rate.mjs';
import { readBlob, tempDir } from '../../root/lib.mjs';
import { pushFiles } from '../pack.mjs';
import { RAW_MEDIA_TYPE, RAW_TYPE } from '../writer.mjs';
import {
  ANCHOR_TITLE,
  CAPTURE_TITLE,
  JSON_LIMIT,
  PAYLOAD_FORMAT,
  SHA,
  SOURCE,
  ZIP_TITLE,
  captureTag,
  checkCapture,
  digest,
  encode,
  fail,
  loadStage,
  parseCanonical,
  payloadTag,
  second,
} from './model.mjs';
import { ZIP_LIMIT } from './zip.ts';

const PKG = 'obs';
const REPO = repoOf(PKG);
const PREFIX = 'dev.pkgforge.domains.';
const JSON_MEDIA = 'application/json';
const PROFILES = Object.freeze({
  capture: {
    type: 'whoisds-zip-capture-v1',
    layers: [
      [ZIP_TITLE, RAW_MEDIA_TYPE, ZIP_LIMIT],
      [CAPTURE_TITLE, JSON_MEDIA, JSON_LIMIT],
    ],
  },
  payload: { type: 'whoisds-payload-anchor-v1', layers: [[ANCHOR_TITLE, JSON_MEDIA, JSON_LIMIT]] },
});

function descriptor(profile, name, createdAt, identity) {
  const created = second(createdAt);
  const annotations = {
    [`${PREFIX}source`]: SOURCE,
    [`${PREFIX}archive.profile`]: PROFILES[profile].type,
    [`${PREFIX}archive.identity`]: identity,
  };
  return { pkg: PKG, tag: name, artifactType: RAW_TYPE, created, annotations };
}

async function exactManifest(tag, deps, { missingOk = false, expected = null } = {}) {
  let named;
  try {
    named = await readPaused(`archive manifest ${tag}`, () => deps.reader.getManifest(REPO, tag), deps);
  } catch (error) {
    if (missingOk && error instanceof GhcrError && error.code === 'missing') return null;
    throw error;
  }
  if (!SHA.test(named.digest) || (expected !== null && named.digest !== expected) || `sha256:${digest(named.bytes)}` !== named.digest)
    throw fail('the public archive tag does not bind its expected manifest digest');
  const pinned = await readPaused(`archive digest ${named.digest}`, () => deps.reader.getManifest(REPO, named.digest), deps);
  if (pinned.digest !== named.digest || !Buffer.from(named.bytes).equals(pinned.bytes)) throw fail('the public tag and digest read back different manifest bytes');
  return pinned;
}

function layersFor(manifest, profile) {
  const shapes = PROFILES[profile].layers;
  const layers = manifest.json.layers;
  const config = manifest.json.config;
  if (
    manifest.json.artifactType !== RAW_TYPE ||
    manifest.json.manifests !== undefined ||
    config?.mediaType !== EMPTY_CONFIG.mediaType ||
    config.digest !== EMPTY_CONFIG.digest ||
    config.size !== EMPTY_CONFIG.size ||
    !Array.isArray(layers) ||
    layers.length !== shapes.length ||
    layers.some((layer, index) => {
      const [title, type, limit] = shapes[index];
      return (
        layer.mediaType !== type ||
        canonicalJson(layer.annotations ?? {}) !== canonicalJson({ [TITLE]: title }) ||
        !SHA.test(layer.digest) ||
        !Number.isSafeInteger(layer.size) ||
        layer.size < 1 ||
        layer.size > limit
      );
    })
  )
    throw fail('the public archive manifest is outside its fixed artifact and layer profile');
  return layers;
}

async function bytesOf(layer, deps, limit) {
  try {
    return Buffer.from(await readBlob(deps.reader, REPO, layer, deps, limit));
  } catch {
    throw fail('an archive layer failed public byte and digest verification');
  }
}

function checkAnnotations(manifest, plan) {
  const expected = { [CREATED]: plan.created, [OCI_SOURCE]: SOURCE_URL, ...plan.annotations };
  if (canonicalJson(manifest.json.annotations ?? {}) !== canonicalJson(expected)) throw fail('the public manifest annotations do not bind the allowed archive facts');
}

function capturePlan(capture) {
  return descriptor('capture', captureTag(capture.pathDay, capture.zip.sha256), capture.capturedAt, capture.zip.sha256);
}

async function readCapture(day, zipSha256, deps, options) {
  const tag = captureTag(day, zipSha256);
  const manifest = await exactManifest(tag, deps, options);
  if (manifest === null) return null;
  const [zip, metadata] = layersFor(manifest, 'capture');
  if (zip.digest !== `sha256:${zipSha256}`) throw fail('the public ZIP layer differs from the capture tag');
  const [raw, json] = await Promise.all([bytesOf(zip, deps, ZIP_LIMIT), bytesOf(metadata, deps, JSON_LIMIT)]);
  const capture = await checkCapture(json, raw, day);
  checkAnnotations(manifest, capturePlan(capture));
  return { tag, digest: manifest.digest, capture };
}

function payloadBinding(proof) {
  const { capture } = proof;
  const { member, bytes, sha256, crc32 } = capture.payload;
  return {
    format: PAYLOAD_FORMAT,
    source: SOURCE,
    payload: { member, bytes, sha256, crc32, rows: capture.sample.rows },
    capture: { tag: proof.tag, manifest: proof.digest, pathDay: capture.pathDay, zipSha256: capture.zip.sha256 },
    capturedAt: capture.capturedAt,
  };
}

function anchorPlan(anchor) {
  return descriptor('payload', payloadTag(anchor.payload.sha256), anchor.capturedAt, anchor.payload.sha256);
}

async function readAnchor(payloadSha256, deps, options, knownCapture = null) {
  const tag = payloadTag(payloadSha256);
  const manifest = await exactManifest(tag, deps, options);
  if (manifest === null) return null;
  const [metadata] = layersFor(manifest, 'payload');
  const bytes = await bytesOf(metadata, deps, JSON_LIMIT);
  const anchor = parseCanonical(bytes);
  const link = anchor.capture;
  if (anchor.format !== PAYLOAD_FORMAT || anchor.source !== SOURCE || anchor.payload?.sha256 !== payloadSha256 || !SHA.test(link?.manifest) || link.tag !== captureTag(link.pathDay, link.zipSha256)) {
    throw fail('the public payload anchor does not name the source and an immutable capture');
  }
  const proof = knownCapture?.digest === link.manifest && knownCapture.tag === link.tag ? knownCapture : await readCapture(link.pathDay, link.zipSha256, deps, { expected: link.manifest });
  const expected = payloadBinding(proof);
  if (!bytes.equals(encode(expected))) throw fail('the payload anchor does not match the verified contents of its pinned ZIP');
  checkAnnotations(manifest, anchorPlan(expected));
  return { tag, digest: manifest.digest, firstCapture: proof };
}

async function publishPlan(plan, dir, files, deps) {
  const payload = { ...plan, annotations: Object.entries(plan.annotations), files: files.map(([name, mediaType]) => ({ path: join(dir, name), mediaType })) };
  let pushed;
  try {
    pushed = await pushFiles(payload, { ...deps, tmp: deps.tmp ?? deps.env.RUNNER_TEMP, err: () => {} });
  } catch {
    throw fail('the ordinary GHCR writer could not complete the archive operation');
  }
  if (pushed.code === PUSH_EXIT.replaced) return null;
  if (pushed.code === PUSH_EXIT.private) throw new GhcrError('refused', 'the archive could not be proved publicly readable');
  if (pushed.code !== PUSH_EXIT.ok || !SHA.test(pushed.digest)) throw fail(`the ordinary GHCR writer refused ${plan.tag}`);
  return pushed.digest;
}

async function withArchiveFiles(deps, prefix, files, fn) {
  const dir = tempDir(deps.tmp ?? deps.env.RUNNER_TEMP, prefix);
  try {
    for (const [name, bytes] of files) await writeFile(join(dir, name), bytes, { flag: 'wx' });
    return await fn(dir);
  } finally {
    for (const [name] of files) await rm(join(dir, name), { force: true });
    await rmdir(dir);
  }
}

async function ensureCapture(stage, deps) {
  const { capture, raw, metadata } = stage;
  const { pathDay: day, zip } = capture;
  const prior = await readCapture(day, zip.sha256, deps, { missingOk: true });
  if (prior !== null) return prior;

  // The stage directory may change while a registry lookup waits. Only the
  // verified buffers enter this writer's private, exclusively created files.
  const files = [
    [ZIP_TITLE, raw],
    [CAPTURE_TITLE, metadata],
  ];
  const digest = await withArchiveFiles(deps, 'whoisds-capture-', files, (dir) => publishPlan(capturePlan(capture), dir, PROFILES.capture.layers, deps));
  return readCapture(day, zip.sha256, deps, { expected: digest });
}

async function ensureAnchor(capture, deps) {
  const sha256 = capture.capture.payload.sha256;
  const previous = await readAnchor(sha256, deps, { missingOk: true }, capture);
  if (previous !== null) return previous;

  const anchor = payloadBinding(capture);
  const files = [[ANCHOR_TITLE, encode(anchor)]];
  const digest = await withArchiveFiles(deps, 'whoisds-payload-', files, (dir) => publishPlan(anchorPlan(anchor), dir, PROFILES.payload.layers, deps));
  return readAnchor(sha256, deps, { expected: digest }, capture);
}

function receipt(proof, anchor) {
  const { capture } = proof;
  return {
    action: 'public-archive-verified',
    pathDay: capture.pathDay,
    captureTag: proof.tag,
    captureManifest: proof.digest,
    rawSha256: capture.zip.sha256,
    payloadSha256: capture.payload.sha256,
    payloadTag: anchor.tag,
    payloadManifest: anchor.digest,
    firstCaptureManifest: anchor.firstCapture.digest,
  };
}

async function finish(proof, deps) {
  const anchor = await ensureAnchor(proof, deps);
  return receipt(proof, anchor);
}

export async function publish(day, dir, deps) {
  const stage = await loadStage(dir, day);
  if (stage === null) return { action: 'pending', pathDay: day };
  return finish(await ensureCapture(stage, deps), deps);
}

export async function resume(day, zipSha256, deps) {
  // A resume must first prove the exact existing capture. Only its payload
  // anchor can be written by this entry point.
  return finish(await readCapture(day, zipSha256, deps), deps);
}

async function readArchive(day, zipSha256, deps, { captureManifest = null, payloadManifest = null } = {}) {
  const proof = await readCapture(day, zipSha256, deps, { expected: captureManifest });
  const anchor = await readAnchor(proof.capture.payload.sha256, deps, { expected: payloadManifest }, proof);
  return { proof, anchor };
}

export async function verify(day, zipSha256, deps) {
  const { proof, anchor } = await readArchive(day, zipSha256, deps);
  return receipt(proof, anchor);
}

export async function inspectAttribution(day, zipSha256, { captureManifest, payloadManifest }, deps) {
  if (typeof captureManifest !== 'string' || !SHA.test(captureManifest) || typeof payloadManifest !== 'string' || !SHA.test(payloadManifest)) {
    throw fail('attribution inspection needs both full sha256: manifest digests');
  }
  const { proof, anchor } = await readArchive(day, zipSha256, deps, { captureManifest, payloadManifest });
  const { pathDay, capturedAt } = anchor.firstCapture.capture;
  return {
    format: 'domains.whoisds-attribution-input.v1',
    action: 'archive-only',
    reason: 'source-day-unverified',
    archive: receipt(proof, anchor),
    capture: proof.capture,
    anchorCapture: { pathDay, capturedAt },
  };
}
