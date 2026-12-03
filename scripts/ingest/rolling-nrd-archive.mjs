import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { canonicalJson } from '@domains/adapter';
import { EMPTY_CONFIG } from '@domains/compact';
import { GhcrError, MANIFEST_LIMIT_BYTES, parseManifest, SOURCE_URL, WORKFLOW_RUN_ID, repoOf } from '@domains/ghcr';
import { anonymousReader } from '../ghcr/check-public.mjs';
import { layerRanges } from '../ghcr/layer-ranges.mjs';
import { CREATED, EXIT as PUSH_EXIT, SOURCE, TITLE } from '../ghcr/push.mjs';
import { readPaused } from '../ghcr/rate.mjs';
import { readBlob, tempDir } from '../root/lib.mjs';
import { pushFiles } from './pack.mjs';
import { RAW_LIMIT, RollingArchiveError, SHA256, captureOrigin, coordinates, inspectRaw, receiptOf } from './rolling-nrd-source.mjs';
import { RAW_MEDIA_TYPE, RAW_TYPE } from './writer.mjs';

const PKG = 'obs';
const OBS = repoOf(PKG);
const RAW = 'raw.000';
const RECEIPT = 'capture.json';
const RECEIPT_MEDIA = 'application/json';
const RECEIPT_LIMIT = 4096;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ARCHIVE_PROFILE = 'rolling-nrd-capture-v1';
const PINS = ['target', 'commit', 'blob', 'bytes'];
const MODES = { stage: [...PINS, 'out'], publish: [...PINS, 'stage'], verify: [...PINS, 'raw-sha256', 'manifest'] };
const OPTS = Object.fromEntries([...new Set(Object.values(MODES).flat())].map((name) => [name, { type: 'string' }]));
const fault = (message) => new RollingArchiveError(message);
const digestOf = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const encode = (value) => Buffer.from(`${canonicalJson(value)}\n`);

function tagOf(pin, sha256) {
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) throw fault('the archive needs a full lowercase raw SHA-256');
  return `raw-${pin.target}-${pin.commit}-${sha256}`;
}

function annotations(pin) {
  return {
    'dev.pkgforge.domains.source': pin.source,
    'dev.pkgforge.domains.archive.profile': ARCHIVE_PROFILE,
    'dev.pkgforge.domains.archive.path': pin.path,
    'dev.pkgforge.domains.archive.commit': pin.commit,
  };
}

async function verifyReceipt(bytes, pin, input, write) {
  let row;
  try {
    row = JSON.parse(bytes);
  } catch {
    throw fault('the archive receipt is not JSON');
  }
  if (row?.target !== pin.target || row.origin?.commit !== pin.commit || row.origin.blob !== pin.blob || row.raw?.bytes !== pin.bytes || !SHA256.test(row.raw.sha256)) {
    throw fault('the archive receipt does not bind the requested coordinates');
  }
  const checked = await inspectRaw(input, pin, write);
  const expected = receiptOf(pin, checked, row.origin.commitAt, row.transport?.capturedAt, row.transport ?? {});
  if (!bytes.equals(encode(expected))) throw fault('the archive receipt does not bind the exact raw bytes and closed custody facts');
  return expected;
}

async function withRegularFile(dir, title, limit, use) {
  const path = join(dir, title);
  const before = await lstat(path);
  if (!before.isFile() || before.size < 1 || before.size > limit) throw fault('a stage file has an invalid type or size');
  const file = await open(path, 'r');
  try {
    const actual = await file.stat();
    if (!actual.isFile() || actual.ino !== before.ino || actual.dev !== before.dev || actual.size !== before.size) throw fault('a stage file changed while opening');
    return await use(file, actual.size);
  } finally {
    await file.close();
  }
}

async function withSpool(dir, consume) {
  const file = await open(join(dir, RAW), 'wx', 0o600);
  try {
    const capture = await consume((chunk) => file.writeFile(chunk));
    await writeFile(join(dir, RECEIPT), encode(capture), { flag: 'wx', mode: 0o600 });
    return capture;
  } finally {
    await file.close();
  }
}

async function clearSpool(dir) {
  await rm(join(dir, RAW), { force: true });
  await rm(join(dir, RECEIPT), { force: true });
  await rmdir(dir);
}

async function stage(pin, dir, deps) {
  await mkdir(dir, { mode: 0o700 });
  try {
    return await withSpool(dir, (write) => captureOrigin(pin, write, deps));
  } catch (error) {
    await clearSpool(dir);
    throw error;
  }
}

async function checkStage(dir, pin, write) {
  const titles = await readdir(dir);
  if (titles.length !== 2 || !titles.includes(RAW) || !titles.includes(RECEIPT)) throw fault('the stage must contain exactly the two archive files');
  const bytes = await withRegularFile(dir, RECEIPT, RECEIPT_LIMIT, async (file, size) => {
    const bytes = Buffer.alloc(size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== size) throw fault('the stage receipt changed while being read');
    return bytes.subarray(0, size);
  });
  return withRegularFile(dir, RAW, pin.bytes, (file, size) => {
    if (size !== pin.bytes) throw fault('the stage raw length differs from the pin');
    return verifyReceipt(bytes, pin, file.createReadStream({ autoClose: false }), write);
  });
}

async function readManifest(deps, ref) {
  const { bytes, digest } = await readPaused(`rolling archive manifest ${ref}`, () => deps.reader.getManifest(OBS, ref, { maxBytes: MANIFEST_LIMIT_BYTES }), deps);
  if (bytes.byteLength > MANIFEST_LIMIT_BYTES || !DIGEST.test(digest) || digest !== digestOf(bytes)) throw fault('an archive manifest failed public digest verification');
  return { bytes, digest, json: parseManifest(bytes, ref) };
}

async function verifyPublic(pin, sha256, deps, { expected = null, missingOk = false } = {}) {
  const tag = tagOf(pin, sha256);
  let named;
  try {
    named = await readManifest(deps, tag);
  } catch (error) {
    if (missingOk && error instanceof GhcrError && error.code === 'missing') return null;
    throw error;
  }
  const pinned = await readManifest(deps, named.digest);
  if ((expected !== null && named.digest !== expected) || pinned.digest !== named.digest || !Buffer.from(named.bytes).equals(pinned.bytes)) {
    throw fault('the archive tag and immutable manifest do not match');
  }
  const { layers, config, annotations: actualAnnotations } = pinned.json;
  if (
    pinned.json.artifactType !== RAW_TYPE ||
    pinned.json.manifests !== undefined ||
    config?.digest !== EMPTY_CONFIG.digest ||
    config.mediaType !== EMPTY_CONFIG.mediaType ||
    config.size !== EMPTY_CONFIG.size ||
    layers?.length !== 2
  ) {
    throw fault('the public artifact is outside its fixed archive profile');
  }
  const [raw, metadata] = layers;
  if (
    raw.digest !== `sha256:${sha256}` ||
    raw.size !== pin.bytes ||
    raw.size > RAW_LIMIT ||
    raw.mediaType !== RAW_MEDIA_TYPE ||
    canonicalJson(raw.annotations ?? {}) !== canonicalJson({ [TITLE]: RAW }) ||
    !DIGEST.test(metadata.digest) ||
    metadata.mediaType !== RECEIPT_MEDIA ||
    canonicalJson(metadata.annotations ?? {}) !== canonicalJson({ [TITLE]: RECEIPT })
  ) {
    throw fault('the public layer descriptors differ from the archive profile');
  }
  const bytes = Buffer.from(await readBlob(deps.reader, OBS, metadata, deps, RECEIPT_LIMIT));
  const capture = await verifyReceipt(bytes, pin, layerRanges(deps.reader, OBS, raw, RAW));
  if (capture.raw.sha256 !== sha256 || canonicalJson(actualAnnotations ?? {}) !== canonicalJson({ [CREATED]: capture.origin.commitAt, [SOURCE]: SOURCE_URL, ...annotations(pin) })) {
    throw fault('the stored archive does not bind its manifest identity');
  }
  const after = await readManifest(deps, tag);
  if (after.digest !== pinned.digest) throw fault('the archive tag changed during public verification');
  return { action: 'public-archive-verified', tag, manifest: pinned.digest, capture };
}

async function publish(pin, staged, deps) {
  const privateDir = tempDir(deps.tmp ?? deps.env.RUNNER_TEMP, 'rolling-nrd-');
  try {
    const capture = await withSpool(privateDir, (write) => checkStage(staged, pin, write));
    const sha256 = capture.raw.sha256;
    const tag = tagOf(pin, sha256);
    const prior = await verifyPublic(pin, sha256, deps, { missingOk: true });
    if (prior !== null) return prior;
    const pushed = await pushFiles(
      {
        pkg: PKG,
        tag,
        artifactType: RAW_TYPE,
        created: capture.origin.commitAt,
        annotations: Object.entries(annotations(pin)),
        files: [
          { path: join(privateDir, RAW), mediaType: RAW_MEDIA_TYPE },
          { path: join(privateDir, RECEIPT), mediaType: RECEIPT_MEDIA },
        ],
      },
      { ...deps, err: () => {} },
    );
    if (pushed.code === PUSH_EXIT.private) throw new GhcrError('refused', 'the capture did not read anonymously');
    if (pushed.code === PUSH_EXIT.replaced) return verifyPublic(pin, sha256, deps);
    if (pushed.code !== PUSH_EXIT.ok || !DIGEST.test(pushed.digest)) throw fault('the ordinary OBS writer refused the archive');
    return verifyPublic(pin, sha256, deps, { expected: pushed.digest });
  } finally {
    await clearSpool(privateDir);
  }
}

function argumentsOf(argv) {
  const { positionals, tokens, values } = parseArgs({ args: argv, options: OPTS, allowPositionals: true, tokens: true });
  const [mode] = positionals;
  const used = tokens.filter((token) => token.kind === 'option').map((token) => token.name);
  if (positionals.length !== 1 || !Object.hasOwn(MODES, mode) || used.length !== MODES[mode].length || MODES[mode].some((name) => !values[name])) {
    throw fault('use stage, publish or verify with the exact target, commit, blob and bytes plus the operation-specific arguments');
  }
  const pin = coordinates(values.target, values.commit, values.blob, values.bytes);
  if (mode === 'verify' && (!SHA256.test(values['raw-sha256']) || !DIGEST.test(values.manifest))) throw fault('verify requires the full raw SHA-256 and immutable manifest digest');
  return { mode, pin, values };
}

export async function main(argv, deps = {}) {
  const { out = console.log, err = console.error } = deps;
  let args;
  try {
    args = argumentsOf(argv);
  } catch (error) {
    err(error instanceof RollingArchiveError ? error.message : 'invalid archive command arguments');
    return 2;
  }
  try {
    const { mode, pin, values } = args;
    let result;
    if (mode === 'stage') {
      result = { action: 'staged', capture: await stage(pin, values.out, deps) };
    } else if (mode === 'verify') {
      result = await verifyPublic(pin, values['raw-sha256'], { ...deps, reader: deps.reader ?? anonymousReader() }, { expected: values.manifest });
    } else {
      const env = deps.env ?? { ...process.env };
      if (deps.env === undefined) delete process.env.REGISTRY_TOKEN;
      if (env.GITHUB_REF !== 'refs/heads/main' || !env.REGISTRY_TOKEN || !env.GITHUB_ACTOR || !WORKFLOW_RUN_ID.test(env.GITHUB_RUN_ID ?? '')) {
        err('archive publication requires the main workflow actor, run id and its own token');
        return 2;
      }
      result = await publish(pin, values.stage, { ...deps, env, reader: deps.reader ?? anonymousReader() });
    }
    out(JSON.stringify(result));
    return 0;
  } catch (error) {
    if (error instanceof GhcrError && (error.code === 'refused' || error.code === 'missing')) {
      err('the requested archive evidence did not read anonymously');
      return 4;
    }
    err(error instanceof RollingArchiveError ? error.message : 'the rolling archive operation failed');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
