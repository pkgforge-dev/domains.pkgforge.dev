// DOM-042 archive publication core. The monthly workflow must hold the
// rev-monthly concurrency group for the whole run and be the sole tag writer.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { artifactType, REGISTRY_HOST, SOURCE_URL } from '../../packages/ghcr/src/layout.ts';
import { DIGEST, GhcrError, MANIFEST_LIMIT_BYTES } from '../../packages/ghcr/src/reader.ts';
import { anonymousReader, isNotPublic } from '../ghcr/check-public.mjs';
import { ATTEMPTS, CREATED, loginOras, orasCall, orasEnv, orasRunner, PushFault, READ_TIMEOUT_S, READBACK_ATTEMPTS, RETRY_PAUSE_S, retryOras, SHA256_ANNOTATION, SOURCE } from '../ghcr/push.mjs';
import { attemptSeconds, RATE_CAPS_S, readPaused, underRateLimit } from '../ghcr/rate.mjs';
import { approvedMonthlyPlan, consumeMonthlyChunks, monthlyLayer } from './chunks.mjs';
import { PASS_DEADLINE_MS } from './monthly.mjs';
import { authorizeMonthlyBind, checkMonthlyWriter } from './tag-bind.mjs';

const MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const RAWCHUNK = artifactType('rawchunk');
const RECEIPT = 'domains.thc-rdns-archive-receipt.v1';
const PREFIX = 'dev.pkgforge.domains.';
const digestOf = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const configBytes = Buffer.from('{}');
const configDescriptor = Object.freeze({ mediaType: 'application/vnd.oci.empty.v1+json', digest: digestOf(configBytes), size: configBytes.length, data: configBytes.toString('base64') });

function artifact(layers, changed, annotations) {
  const bytes = Buffer.from(
    JSON.stringify({ schemaVersion: 2, mediaType: MANIFEST, artifactType: RAWCHUNK, config: configDescriptor, layers, annotations: { [SOURCE]: SOURCE_URL, [CREATED]: changed, ...annotations } }),
  );
  return { bytes, digest: digestOf(bytes), size: bytes.length };
}

export function monthlyArchiveManifest(plan, sha256) {
  return artifact(plan.chunks.map(monthlyLayer), plan.source.lastModified, {
    [SHA256_ANNOTATION]: plan.archive.sha256,
    [`${PREFIX}source`]: 'thc-rdns',
    [`${PREFIX}url`]: plan.source.url,
    [`${PREFIX}host`]: new URL(plan.source.url).hostname,
    [`${PREFIX}content-origin`]: plan.source.contentOrigin,
    [`${PREFIX}last-modified`]: plan.source.lastModified,
    [`${PREFIX}etag`]: plan.source.etag,
    [`${PREFIX}content-length`]: String(plan.archive.bytes),
    [`${PREFIX}chunks`]: String(plan.chunks.length),
    [`${PREFIX}records`]: String(plan.csv.records),
    [`${PREFIX}plan-sha256`]: sha256,
  });
}

export function monthlyChunkManifest(layer, changed) {
  return artifact([layer], changed, { [SHA256_ANNOTATION]: layer.digest.slice(7) });
}

async function observe(reader, repository, tag, deps) {
  async function read(reference) {
    deps.signal.throwIfAborted();
    const result = await readPaused(`read ${repository}:${reference} anonymously`, () => reader.getManifest(repository, reference, { maxBytes: MANIFEST_LIMIT_BYTES }), deps);
    deps.signal.throwIfAborted();
    if (result.from !== 'registry' || result.repo !== repository || result.ref !== reference) throw new PushFault(`unexpected anonymous registry coordinates for ${repository}:${reference}`);
    const { bytes, digest } = result;
    if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MANIFEST_LIMIT_BYTES || digestOf(bytes) !== digest) {
      throw new PushFault(`unexpected anonymous manifest bytes for ${repository}:${reference}`);
    }
    if (DIGEST.test(reference) && digest !== reference) throw new PushFault(`unexpected manifest digest for ${repository}@${reference}`);
    return { repository, reference, bytes, digest };
  }

  let byTag;
  try {
    byTag = await read(tag);
  } catch (error) {
    if (error instanceof GhcrError && error.code === 'missing' && error.status === 404) return null;
    throw error;
  }
  const byDigest = await read(byTag.digest);
  if (!Buffer.from(byTag.bytes).equals(byDigest.bytes)) throw new PushFault(`${repository}:${tag} disagrees with its immutable manifest`);
  return { byTag, byDigest };
}

function descriptorOf(result, label) {
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new PushFault(`${label} returned no JSON descriptor`);
  }
  if (!DIGEST.test(parsed?.digest) || !Number.isSafeInteger(parsed?.size) || parsed.size < 1) throw new PushFault(`${label} returned an invalid OCI descriptor`);
  return parsed;
}

// ORAS is allowed to report the first spelling directly for a missing object.
// Require the exact reference in the diagnostic before taking either spelling
// as permission to attempt a write. A removed binary or lost config fails shut.
function absent(stderr, ref) {
  return stderr.split('\n').some((line) => {
    const message = line.trim();
    return (
      message === `Error: ${ref}: not found` ||
      message === `Error response from registry: failed to find "${ref}": ${ref}: not found` ||
      (message.includes(ref) && /\bstatus code 404\b.*\b(?:manifest[_ ]unknown|name[_ ]unknown)\b/i.test(message))
    );
  });
}

function writer(work, ref, deps) {
  const config = join(work, 'login', 'config.json');
  let ready;
  const login = () => {
    checkMonthlyWriter(deps.env);
    ready ??= loginOras(config, deps, deps.signal);
    return ready;
  };
  const auth = ['--registry-config', config];
  const opts = { signal: deps.signal, timeoutMs: READ_TIMEOUT_S * 1000 };
  async function call(label, args, options, cap) {
    deps.signal.throwIfAborted();
    const result = await orasCall(label, args, options, cap, deps);
    deps.signal.throwIfAborted();
    return result;
  }

  async function tagDigest(tag) {
    const tagged = `${ref}:${tag}`;
    const label = `read ${tagged} with the workflow credential`;
    for (let attempt = 1; ; attempt++) {
      const result = await call(label, ['manifest', 'fetch', ...auth, '--descriptor', tagged], opts, RATE_CAPS_S.manifest);
      if (result.code === 0) return descriptorOf(result, label).digest;
      if (absent(result.stderr, tagged)) return null;
      await retryOras(label, attempt, result, deps);
    }
  }

  async function present(tag, digest) {
    const held = await tagDigest(tag);
    if (held !== null && held !== digest) throw new PushFault(`${ref}:${tag} holds ${held}, expected ${digest}`);
    return held !== null;
  }

  async function putImmutable(kind, entry, options, tail, cap) {
    const fixed = `${ref}@${entry.digest}`;
    const label = `publish ${kind} ${fixed}`;
    for (let attempt = 1; ; attempt++) {
      const result = await call(label, [kind, 'push', ...auth, '--descriptor', ...tail, fixed, options.path], options.process, cap);
      if (result.code === 0) {
        const { digest, size } = descriptorOf(result, label);
        if (digest !== entry.digest || size !== entry.size) throw new PushFault(`${label} returned a different digest or size`);
        return;
      }
      await retryOras(label, attempt, result, deps);
    }
  }

  async function bind(tag, manifest) {
    const { digest } = manifest;
    const label = `bind ${ref}:${tag} to ${digest}`;
    for (let attempt = 1; ; attempt++) {
      const { result } = await underRateLimit(
        label,
        RATE_CAPS_S.tag,
        async () => {
          const put = await authorizeMonthlyBind({ env: deps.env, signal: deps.signal, request: deps.request });
          if (put === null) return { limited: true };
          // Authorize before the final guard. Each check permits one PUT.
          // The serialized workflow owns the remaining check-to-PUT interval.
          if (await present(tag, digest)) return { bound: true };
          return put(tag, manifest);
        },
        deps,
      );
      if (result.bound || (await present(tag, digest))) return;
      if (attempt >= ATTEMPTS) throw new PushFault(`${label} failed ${ATTEMPTS} times: ${result.uncertain}`);
      deps.log(`${label}: attempt ${attempt} of ${ATTEMPTS} was uncertain (${result.uncertain}); again in ${RETRY_PAUSE_S} s`);
      await deps.sleep(RETRY_PAUSE_S * 1000);
    }
  }

  async function putBlob(path, entry) {
    await putImmutable('blob', entry, { path, process: { ...opts, timeoutMs: attemptSeconds(entry.size) * 1000 } }, ['--size', String(entry.size)], RATE_CAPS_S.part);
  }

  let configSeeded;
  async function seedConfig() {
    const path = join(work, 'empty.json');
    await writeFile(path, configBytes, { flag: 'wx', mode: 0o600 });
    await putBlob(path, configDescriptor);
  }

  async function publish(tag, manifest, layer, read) {
    await login();
    const manifestPath = join(work, 'manifest.json');
    const layerPath = join(work, 'chunk');
    try {
      // Retain one private retry copy. The registry upload uses the exact
      // planned digest and starts after the verified iterator reaches EOF.
      if (layer) await pipeline(Readable.from(read(), { objectMode: false }), createWriteStream(layerPath, { flags: 'wx', mode: 0o600 }), { signal: deps.signal });
      if (await present(tag, manifest.digest)) return;
      configSeeded ??= seedConfig();
      await configSeeded;
      if (layer) await putBlob(layerPath, layer);
      await writeFile(manifestPath, manifest.bytes, { flag: 'wx', mode: 0o600 });
      await putImmutable('manifest', manifest, { path: manifestPath, process: opts }, [], RATE_CAPS_S.manifest);
      await bind(tag, manifest);
    } finally {
      await rm(layerPath, { force: true });
      await rm(manifestPath, { force: true });
    }
  }

  return publish;
}

function requireArtifact(observed, manifest, tag) {
  if (observed !== null && !manifest.bytes.equals(observed.byTag.bytes)) throw new PushFault(`monthly tag ${tag} holds a different archive manifest`);
  return observed;
}

/** Mirror one approved month through GHCR and return manifest evidence only. */
export async function publishMonthlyArchive(
  input,
  {
    approvedSha256,
    approvedTarget,
    directory,
    source,
    reader = anonymousReader(),
    env = process.env,
    oras = orasRunner(env.ORAS || 'oras', orasEnv(env)),
    request,
    random = Math.random,
    log = () => undefined,
    sleep,
    signal: cancellation,
  },
) {
  const { plan, sha256, target } = approvedMonthlyPlan(input, { approvedSha256, approvedTarget });
  const limit = AbortSignal.timeout(PASS_DEADLINE_MS);
  const signal = cancellation === undefined ? limit : AbortSignal.any([limit, cancellation]);
  signal.throwIfAborted();
  const deps = { env, oras, request, random, log, signal, sleep: sleep ?? ((ms) => delay(ms, undefined, { signal })) };
  const { repository, monthTag } = target;
  const read = (tag) => observe(reader, repository, tag, deps);
  const manifest = monthlyArchiveManifest(plan, sha256);
  const before = requireArtifact(await read(monthTag), manifest, monthTag);
  const work = await mkdtemp(join(await realpath(directory), 'thc-rdns-oci-'));
  const publish = writer(work, `${REGISTRY_HOST}/${repository}`, deps);
  async function published(tag, expectedDigest) {
    for (let attempt = 1; ; attempt++) {
      try {
        const held = await read(tag);
        if (held !== null) {
          if (held.byTag.digest !== expectedDigest) throw new PushFault(`${tag} changed before anonymous read-back`);
          return held;
        }
      } catch (error) {
        if (!isNotPublic(error) || attempt >= READBACK_ATTEMPTS) throw error;
      }
      if (attempt >= READBACK_ATTEMPTS) throw new PushFault(`${tag} is absent after publication`);
      await deps.sleep(RETRY_PAUSE_S * 1000);
    }
  }
  try {
    const written = new Map();
    const chunks = await consumeMonthlyChunks(plan, {
      approvedSha256: sha256,
      approvedTarget: target,
      directory,
      source,
      signal,
      observe: ({ target: { tag } }) => (written.has(tag) ? published(tag, written.get(tag)) : read(tag)),
      put: async ({ target: { tag }, layer, read }) => {
        const part = monthlyChunkManifest(layer, plan.source.lastModified);
        await publish(tag, part, layer, read);
        written.set(tag, part.digest);
      },
    });
    if (before === null) await publish(monthTag, manifest);
    const after = requireArtifact(await published(monthTag, manifest.digest), manifest, monthTag);
    return Object.freeze({ schema: RECEIPT, planSha256: sha256, target, archive: plan.archive, manifestDigest: after.byTag.digest, chunks });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
