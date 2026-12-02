// The local second pass for DOM-042. A caller owns the registry operations.
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { artifactType, repoOf } from '../../packages/ghcr/src/layout.ts';
import { DIGEST, MANIFEST_LIMIT_BYTES, parseManifest, TITLE } from '../../packages/ghcr/src/reader.ts';
import { CHUNK_BYTES, CONTENT_ORIGIN, isLoopback, MAX_CHUNKS, MAX_DECODED_BYTES, MONTHLY_PLAN_SCHEMA, monthlySource, PASS_DEADLINE_MS, releasePath, RESOLVE_BASE } from './monthly.mjs';

const SHA = /^[0-9a-f]{64}$/;
const REPOSITORY = repoOf('obs');
const RAWCHUNK = artifactType('rawchunk');
const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const OCTETS = 'application/octet-stream';
const RECEIPT_SCHEMA = 'domains.thc-rdns-chunk-receipt.v1';
const READ_BYTES = 4 * 1024 * 1024;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

class ChunkError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'ChunkError';
  }
}

function integer(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new ChunkError(`invalid ${label}`);
}

function sha(value, label) {
  if (typeof value !== 'string' || !SHA.test(value)) throw new ChunkError(`invalid ${label}`);
}

// Copy a closed JSON object in schema order, independent of input key order.
function record(input, keys, label) {
  const proto = input && Object.getPrototypeOf(input);
  if ((proto !== Object.prototype && proto !== null) || !input || Reflect.ownKeys(input).length !== keys.length) throw new ChunkError(`invalid ${label} fields`);
  const properties = keys.map((key) => {
    const item = Object.getOwnPropertyDescriptor(input, key);
    if (!item?.enumerable || !Object.hasOwn(item, 'value')) throw new ChunkError(`invalid ${label} field ${key}`);
    return [key, item.value];
  });
  return Object.freeze(Object.fromEntries(properties));
}

function pinOf(input, expectedBytes) {
  const pin = record(input, ['month', 'path', 'url', 'contentOrigin', 'bytes', 'etag', 'xetHash', 'lastModified'], 'source pin');
  if (pin.bytes !== expectedBytes) throw new ChunkError('source pin length differs from archive length');
  sha(pin.xetHash, 'source Xet hash');
  if (pin.etag !== `"${pin.xetHash}"`) throw new ChunkError('invalid source ETag');
  if (typeof pin.lastModified !== 'string') throw new ChunkError('invalid source Last-Modified');
  const modified = Date.parse(pin.lastModified);
  if (!Number.isFinite(modified) || new Date(modified).toISOString().replace('.000Z', 'Z') !== pin.lastModified) throw new ChunkError('invalid source Last-Modified');
  if (typeof pin.path !== 'string') throw new ChunkError('invalid source path');
  releasePath(pin.month, pin.path);
  const url = typeof pin.url === 'string' ? URL.parse(pin.url) : null;
  const origin = typeof pin.contentOrigin === 'string' ? URL.parse(pin.contentOrigin) : null;
  if (!url || !origin || url.href !== pin.url || url.search !== '?download=true' || url.hash || !url.pathname.endsWith(`/${pin.path}`) || origin.origin !== pin.contentOrigin) {
    throw new ChunkError('invalid source URL or content origin');
  }
  const primary = url.href === new URL(`${pin.path}?download=true`, RESOLVE_BASE).href && pin.contentOrigin === CONTENT_ORIGIN;
  if (!primary && !(isLoopback(url) && isLoopback(origin))) throw new ChunkError('source pin leaves the supported origins');
  return pin;
}

/** The verified first-pass shape and its SHA-256 over canonical UTF-8 JSON. */
export function monthlyPlanIdentity(input) {
  const shape = record(input, ['schema', 'source', 'archive', 'gzip', 'csv', 'chunkBytes', 'chunks'], 'monthly plan');
  if (shape.schema !== MONTHLY_PLAN_SCHEMA) throw new ChunkError('unsupported monthly plan schema');
  const archive = record(shape.archive, ['bytes', 'sha256'], 'archive');
  integer(shape.chunkBytes, 1, CHUNK_BYTES, 'chunk byte limit');
  integer(archive.bytes, 1, shape.chunkBytes * MAX_CHUNKS, 'archive length');
  sha(archive.sha256, 'archive SHA-256');
  const source = pinOf(shape.source, archive.bytes);
  const gzip = record(shape.gzip, ['paddingBytes'], 'gzip');
  integer(gzip.paddingBytes, 0, archive.bytes - 1, 'gzip padding length');
  const csv = record(shape.csv, ['records', 'decodedBytes'], 'CSV');
  integer(csv.decodedBytes, 1, MAX_DECODED_BYTES, 'decoded length');
  integer(csv.records, 1, csv.decodedBytes, 'record count');
  const count = Math.ceil(archive.bytes / shape.chunkBytes);
  if (!Array.isArray(shape.chunks) || shape.chunks.length !== count || Reflect.ownKeys(shape.chunks).length !== count + 1) throw new ChunkError('invalid chunk count');
  const chunks = [];
  for (let index = 0; index < count; index++) {
    const entry = Object.getOwnPropertyDescriptor(shape.chunks, String(index));
    if (!entry?.enumerable || !Object.hasOwn(entry, 'value')) throw new ChunkError(`missing planned chunk ${index}`);
    const part = record(entry.value, ['offset', 'size', 'sha256'], `chunk ${index}`);
    const offset = index * shape.chunkBytes;
    if (part.offset !== offset || part.size !== Math.min(shape.chunkBytes, archive.bytes - offset)) throw new ChunkError(`chunk ${index} has an invalid offset or size`);
    sha(part.sha256, `chunk ${index} SHA-256`);
    chunks.push(part);
  }
  const plan = Object.freeze({ schema: shape.schema, source, archive, gzip, csv, chunkBytes: shape.chunkBytes, chunks: Object.freeze(chunks) });
  return Object.freeze({ plan, sha256: hash(JSON.stringify(plan)) });
}

function targetOf(input, plan) {
  const { repository, monthTag } = record(input, ['repository', 'monthTag'], 'approved OCI target');
  const base = `thc-rdns.${plan.source.month.replace('-', '')}`;
  if (repository !== REPOSITORY || (monthTag !== base && monthTag !== `${base}.${plan.archive.sha256.slice(0, 12)}`)) {
    throw new ChunkError('approved OCI target differs from the canonical archive repository or release tag');
  }
  return Object.freeze({ repository, monthTag });
}

export function approvedMonthlyPlan(input, { approvedSha256, approvedTarget }) {
  const { plan, sha256 } = monthlyPlanIdentity(input);
  if (approvedSha256 !== sha256) throw new ChunkError('monthly plan differs from its approved SHA-256');
  return Object.freeze({ plan, sha256, target: targetOf(approvedTarget, plan) });
}

export function monthlyLayer(part, index) {
  return Object.freeze({
    mediaType: OCTETS,
    digest: `sha256:${part.sha256}`,
    size: part.size,
    annotations: Object.freeze({ [TITLE]: `chunk.${String(index).padStart(3, '0')}` }),
  });
}

function expectation(part, index, planSha256, { repository, monthTag }) {
  return Object.freeze({
    planSha256,
    index,
    offset: part.offset,
    target: Object.freeze({ repository, tag: `${monthTag}.c${String(index).padStart(2, '0')}` }),
    layer: monthlyLayer(part, index),
  });
}

function checkedManifest(value, repository, reference, label) {
  const result = record(value, ['repository', 'reference', 'bytes', 'digest'], label);
  if (result.repository !== repository || result.reference !== reference) throw new ChunkError(`${label} OCI target differs from the approved target`);
  const { bytes, digest } = result;
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MANIFEST_LIMIT_BYTES || typeof digest !== 'string' || !DIGEST.test(digest)) {
    throw new ChunkError(`${label} has invalid manifest bytes or digest`);
  }
  const raw = Buffer.from(bytes);
  if (digest !== `sha256:${hash(raw)}`) throw new ChunkError(`${label} has invalid manifest bytes or digest`);
  return { raw, digest };
}

function receipt(expected, observed) {
  const title = expected.layer.annotations[TITLE];
  const { repository, tag: tagRef } = expected.target;
  const { byTag, byDigest } = record(observed, ['byTag', 'byDigest'], `${title} observations`);
  const tag = checkedManifest(byTag, repository, tagRef, `${title} tag readback`);
  const fixed = checkedManifest(byDigest, repository, tag.digest, `${title} digest readback`);
  if (tag.digest !== fixed.digest || !tag.raw.equals(fixed.raw)) throw new ChunkError(`${title} tag and digest observations disagree`);
  const manifest = parseManifest(tag.raw, title);
  const layer = manifest.layers?.[0];
  const want = expected.layer;
  if (
    manifest.mediaType !== OCI_MANIFEST ||
    manifest.artifactType !== RAWCHUNK ||
    !manifest.config ||
    manifest.manifests !== undefined ||
    manifest.layers?.length !== 1 ||
    layer?.mediaType !== want.mediaType ||
    layer.digest !== want.digest ||
    layer.size !== want.size ||
    layer.annotations?.[TITLE] !== title ||
    Object.keys(layer).length !== 4 ||
    Object.keys(layer.annotations).length !== 1
  ) {
    throw new ChunkError(`${title} manifest does not hold the exact planned layer descriptor`);
  }
  return Object.freeze({ schema: RECEIPT_SCHEMA, ...expected, artifactType: RAWCHUNK, manifestDigest: tag.digest });
}

async function writeRange(file, source, pin, expected, signal) {
  const { offset, layer } = expected;
  const title = layer.annotations[TITLE];
  const end = offset + layer.size - 1;
  let size = 0;
  for await (const bytes of source.read(pin, { start: offset, end, signal })) {
    signal.throwIfAborted();
    if (!(bytes instanceof Uint8Array)) throw new ChunkError(`${title} returned a non-byte range`);
    if (bytes.length > layer.size - size) throw new ChunkError(`${title} exceeded the planned range length`);
    let written = 0;
    while (written < bytes.length) {
      const { bytesWritten } = await file.write(bytes, written, bytes.length - written);
      if (bytesWritten === 0) throw new ChunkError(`${title} file write made no progress`);
      written += bytesWritten;
    }
    size += bytes.length;
  }
  if (size !== layer.size) throw new ChunkError(`${title} ended before its planned range length`);
  await file.sync();
}

async function openStage(directory) {
  const path = await mkdtemp(join(await realpath(directory), 'thc-rdns-'));
  const { dev, ino } = await lstat(path, { bigint: true });
  return { path, dev, ino };
}

async function checkStage(stage) {
  const status = await lstat(stage.path, { bigint: true, throwIfNoEntry: false });
  if (!status?.isDirectory() || status.dev !== stage.dev || status.ino !== stage.ino || (await realpath(stage.path)) !== stage.path) {
    throw new ChunkError('monthly chunk staging directory was replaced or moved');
  }
}

function isOwnedFile(status, original) {
  return status?.isFile() && status.dev === original.dev && status.ino === original.ino && status.nlink === 1n;
}

async function checkChild({ file, stage, path, original }) {
  await checkStage(stage);
  if (!isOwnedFile(await lstat(path, { bigint: true, throwIfNoEntry: false }), original)) {
    throw new ChunkError('monthly chunk staged file was replaced, moved or linked');
  }
  const status = await file.stat({ bigint: true });
  if (!isOwnedFile(status, original)) throw new ChunkError('monthly chunk staged handle lost exclusive ownership');
  return status;
}

async function* readStaged(staged, expected, signal) {
  const { file } = staged;
  const { size, digest, annotations } = expected.layer;
  const wrongBytes = () => new ChunkError(`${annotations[TITLE]} staged bytes differ from their approved digest or size`);
  signal.throwIfAborted();
  const before = await checkChild(staged);
  if (before.size !== BigInt(size)) throw wrongBytes();
  const checksum = createHash('sha256');
  for (let offset = 0; offset < size; ) {
    signal.throwIfAborted();
    const buffer = Buffer.allocUnsafe(Math.min(READ_BYTES, size - offset));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (bytesRead === 0) throw wrongBytes();
    const bytes = buffer.subarray(0, bytesRead);
    checksum.update(bytes);
    offset += bytesRead;
    yield bytes;
  }
  signal.throwIfAborted();
  const after = await checkChild(staged);
  if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || digest !== `sha256:${checksum.digest('hex')}`) {
    throw wrongBytes();
  }
}

async function putStaged(staged, expected, put, signal) {
  // Check the original handle before giving its bounded reader to the caller.
  for await (const _bytes of readStaged(staged, expected, signal)) {
    // The reader checks its size and checksum when the stream ends.
  }
  let active = true;
  let started = false;
  let complete = false;
  async function* read() {
    if (!active || started) throw new ChunkError('the staged chunk reader is available once during put');
    started = true;
    for await (const bytes of readStaged(staged, expected, signal)) {
      if (!active) throw new ChunkError('put ended before the staged chunk reader');
      yield bytes;
    }
    complete = true;
  }
  signal.throwIfAborted();
  try {
    await put(Object.freeze({ ...expected, read }), { signal });
    if (!complete) throw new ChunkError('put returned before reading the complete verified chunk');
  } finally {
    active = false;
  }
}

async function stageMissing({ directory, source, pin, expected, observe, put, signal }) {
  const stage = await openStage(directory);
  const path = join(stage.path, expected.layer.annotations[TITLE]);
  let file;
  let original;
  let result;
  let failure;
  try {
    await checkStage(stage);
    file = await open(path, 'wx+', 0o600);
    original = await file.stat({ bigint: true });
    await writeRange(file, source, pin, expected, signal);
    await putStaged({ file, stage, path, original }, expected, put, signal);
    signal.throwIfAborted();
    const after = await observe(expected, { signal });
    signal.throwIfAborted();
    if (after === null) throw new ChunkError(`${expected.layer.annotations[TITLE]} is absent after put`);
    result = receipt(expected, after);
  } catch (error) {
    failure = { error };
  }
  try {
    await file?.close();
    await checkStage(stage);
    if (original) {
      const current = await lstat(path, { bigint: true, throwIfNoEntry: false });
      if (!isOwnedFile(current, original)) throw new ChunkError('monthly chunk staged file was replaced, moved or linked');
      await unlink(path);
    }
    await rmdir(stage.path);
  } catch (error) {
    const cause = failure ? new AggregateError([failure.error, error]) : error;
    throw new ChunkError(`monthly chunk scratch retained for inspection at ${stage.path}: ${error.message}`, { cause });
  }
  if (failure) throw failure.error;
  return result;
}

/**
 * Consume the approved plan one part at a time. A caller supplies independent
 * tag and digest observations carrying the exact registry repository and
 * reference. observe returns null only for an absent tag. On retry, the
 * registry's checked manifest can replace the need for fresh staging.
 * Results are in-process receipts. put must finish reading the one-use
 * verified iterator before committing bytes and enforce write-once behavior.
 */
export async function consumeMonthlyChunks(input, { approvedSha256, approvedTarget, directory, observe, put, source = monthlySource(), signal: cancellation }) {
  const { plan, sha256: planSha256, target } = approvedMonthlyPlan(input, { approvedSha256, approvedTarget });
  if (typeof observe !== 'function' || typeof put !== 'function') throw new ChunkError('chunk observation and put callbacks are required');
  const limit = AbortSignal.timeout(PASS_DEADLINE_MS);
  const signal = cancellation === undefined ? limit : AbortSignal.any([limit, cancellation]);
  signal.throwIfAborted();
  const pin = pinOf(await source.pin(plan.source, { signal }), plan.archive.bytes);
  if (JSON.stringify(pin) !== JSON.stringify(plan.source)) throw new ChunkError('the current source pin differs from the approved plan');

  const receipts = [];
  for (const [index, part] of plan.chunks.entries()) {
    signal.throwIfAborted();
    const expected = expectation(part, index, planSha256, target);
    const before = await observe(expected, { signal });
    signal.throwIfAborted();
    receipts.push(before === null ? await stageMissing({ directory, source, pin, expected, observe, put, signal }) : receipt(expected, before));
  }
  return Object.freeze(receipts);
}
