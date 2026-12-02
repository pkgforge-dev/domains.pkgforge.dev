// Raw lane spool and verifier. The caller supplies the identity of
// every original member before the spool opens. A verified receipt includes
// both payload and index identities so a retry can hold each independently.
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, opendir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, checkRawMember, checkWindow } from '@domains/adapter';
import { annotationProblem, DIGEST, ghcrReader, MANIFEST_MAX_BYTES, memoryCache, rawTag, repoOf, SOURCE_URL, TITLE, WORKFLOW_RUN_ID } from '@domains/ghcr';
import { isSecond } from '@domains/state';
import { readPaused } from '../ghcr/rate.mjs';
import { USER_AGENT } from '../lib/user-agent.mjs';
import { MEMBERS_TITLE, partName, RAW_MEDIA_TYPE, RAW_PART_BYTES, RAW_TYPE, rawMembersJson, writeRaw } from './writer.mjs';

const READ_BYTES = 64 * 1024;
const RANGE_BYTES = 1024 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;
const OBS = repoOf('obs');
const ANN = 'dev.pkgforge.domains.';
const OCI_IMAGE_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
export const RAW_MEMBER_LIMITS = Object.freeze({
  partBytes: RAW_PART_BYTES,
  maxParts: 64,
  maxPayloadBytes: 256 * 1024 * 1024,
  maxMemberBytes: 64 * 1024 * 1024,
  maxMembers: 16_384,
  maxIndexBytes: 16 * 1024 * 1024,
});
const newHash = () => createHash('sha256');
const descriptor = (title, mediaType, size, sha) => ({ title, mediaType, size, digest: `sha256:${sha}` });

function positive(value, max) {
  return Number.isSafeInteger(value) && value > 0 && value <= max;
}

function prepare({ source, window, members, limits }) {
  const bounds = { ...RAW_MEMBER_LIMITS, ...limits };
  for (const [name, value] of Object.entries(bounds)) {
    if (!Object.hasOwn(RAW_MEMBER_LIMITS, name) || !positive(value, RAW_MEMBER_LIMITS[name])) throw new Error(`raw capture has an invalid ${name} limit`);
  }
  checkWindow(window, 'second', 'raw capture');
  const tag = rawTag(source, window.start, window.end);
  if (!Array.isArray(members) || !positive(members.length, bounds.maxMembers)) throw new Error('raw capture has an invalid member count');
  const maxBytes = Math.min(bounds.maxPayloadBytes, bounds.partBytes * bounds.maxParts);
  const rows = [];
  let indexBytes = Buffer.byteLength(rawMembersJson(source, window, []));
  let offset = 0;
  for (const [i, item] of members.entries()) {
    const what = `raw member ${i}`;
    checkRawMember(item.fields, 'second', what);
    const { length, sha256: digest } = item;
    if (!positive(length, bounds.maxMemberBytes) || typeof digest !== 'string' || !SHA256.test(digest)) throw new Error(`${what} has an invalid length or SHA-256`);
    if (length > maxBytes - offset) throw new Error('raw capture exceeds its payload or part budget');
    const row = Object.freeze({ ...item.fields, offset, length, sha256: digest });
    indexBytes += Buffer.byteLength(canonicalJson(row)) + (i === 0 ? 0 : 1);
    if (indexBytes > bounds.maxIndexBytes) throw new Error('raw capture exceeds its index budget');
    rows.push(row);
    offset += length;
  }
  const index = Buffer.from(rawMembersJson(source, window, rows));
  if (index.length !== indexBytes) throw new Error('raw capture index length differs from the plan');
  const parts = [];
  for (let at = 0; at < offset; at += bounds.partBytes) {
    parts.push({ title: partName(parts.length), size: Math.min(bounds.partBytes, offset - at) });
  }
  return { tag, bounds, index, rows, parts, size: offset };
}

// Read each regular file by its expected name and length. No receipt can use
// a symlink or a file that was replaced before it was opened.
async function readChunks(path, expected, onChunk) {
  const said = await lstat(path);
  if (!said.isFile() || said.size !== expected) throw new Error(`${path} is not a regular file of ${expected} bytes`);
  const fd = await open(path, 'r');
  try {
    const got = await fd.stat();
    if (!got.isFile() || said.ino !== got.ino || said.dev !== got.dev || said.size !== got.size) throw new Error(`${path} changed before it was opened`);
    const buffer = Buffer.allocUnsafe(Math.min(READ_BYTES, expected));
    let at = 0;
    while (at < expected) {
      const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, expected - at), at);
      if (bytesRead === 0) throw new Error(`${path} ended at ${at} of ${expected} bytes`);
      await onChunk(buffer.subarray(0, bytesRead));
      at += bytesRead;
    }
    if ((await fd.read(buffer, 0, 1, at)).bytesRead !== 0) throw new Error(`${path} exceeds ${expected} bytes`);
    const final = await fd.stat();
    if (got.size !== final.size || got.mtimeMs !== final.mtimeMs || got.ctimeMs !== final.ctimeMs) throw new Error(`${path} changed while it was read`);
  } finally {
    await fd.close();
  }
}

async function verify(plan, inspectMember, readLayer) {
  const indexHash = newHash();
  let indexAt = 0;
  await readLayer(MEMBERS_TITLE, plan.index.length, (chunk) => {
    if (!chunk.equals(plan.index.subarray(indexAt, indexAt + chunk.length))) throw new Error('raw members.json does not match the canonical capture plan');
    indexHash.update(chunk);
    indexAt += chunk.length;
  });

  const layers = [];
  const payloadHash = newHash();
  let memberIndex = 0;
  let memberAt = 0;
  let memberHash = newHash();
  let memberBytes = inspectMember === undefined ? null : Buffer.allocUnsafe(plan.rows[0].length);
  for (const { title, size } of plan.parts) {
    const partHash = newHash();
    await readLayer(title, size, async (chunk) => {
      payloadHash.update(chunk);
      partHash.update(chunk);
      let at = 0;
      while (at < chunk.length) {
        const member = plan.rows[memberIndex];
        const piece = chunk.subarray(at, at + Math.min(member.length - memberAt, chunk.length - at));
        memberHash.update(piece);
        if (memberBytes !== null) piece.copy(memberBytes, memberAt);
        memberAt += piece.length;
        at += piece.length;
        if (memberAt !== member.length) continue;
        if (memberHash.digest('hex') !== member.sha256) throw new Error(`raw member ${memberIndex} does not match the expected payload SHA-256`);
        if (memberBytes !== null) await inspectMember(member, memberBytes);
        memberIndex += 1;
        memberAt = 0;
        memberHash = newHash();
        if (memberBytes !== null) memberBytes = memberIndex === plan.rows.length ? null : Buffer.allocUnsafe(plan.rows[memberIndex].length);
      }
    });
    layers.push(descriptor(title, RAW_MEDIA_TYPE, size, partHash.digest('hex')));
  }
  if (memberIndex !== plan.rows.length || memberAt !== 0) throw new Error('raw payload does not cover all of its planned members');
  const indexSha256 = indexHash.digest('hex');
  layers.push(descriptor(MEMBERS_TITLE, 'application/json', plan.index.length, indexSha256));
  return { tag: plan.tag, bytes: plan.size, members: plan.rows.length, payloadSha256: payloadHash.digest('hex'), indexSha256, layers };
}

async function verifyLocal(directory, plan, inspectMember) {
  if (!(await lstat(directory)).isDirectory()) throw new Error('raw capture is not a regular directory');
  const names = new Set([MEMBERS_TITLE, ...plan.parts.map(({ title }) => title)]);
  for await (const entry of await opendir(directory)) {
    if (!names.delete(entry.name)) throw new Error('raw capture has an unexpected file');
  }
  if (names.has(MEMBERS_TITLE)) throw new Error('raw capture is held without members.json');
  if (names.size !== 0) throw new Error('raw capture has missing parts');
  return verify(plan, inspectMember, (title, size, onChunk) => readChunks(join(directory, title), size, onChunk));
}

export async function verifyRawMembers({ directory, inspectMember, ...spec }) {
  return verifyLocal(directory, prepare(spec), inspectMember);
}

function rawManifestLayers(json, plan, { source, window, adapter, parser, url }) {
  if (json.artifactType !== RAW_TYPE || json.mediaType !== OCI_IMAGE_MANIFEST || json.manifests !== undefined) throw new Error('raw capture requires a raw OCI image manifest');
  const annotations = json.annotations ?? {};
  const expected = {
    'org.opencontainers.image.source': SOURCE_URL,
    'org.opencontainers.image.created': window.end,
    [`${ANN}source`]: source,
    [`${ANN}span.start`]: window.start,
    [`${ANN}span.end`]: window.end,
    [`${ANN}bytes`]: String(plan.size),
    [`${ANN}members`]: String(plan.rows.length),
    [`${ANN}adapter`]: adapter,
    [`${ANN}parser`]: parser,
    [`${ANN}url`]: url,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (annotations[key] !== value) throw new Error(`raw capture manifest disagrees with the plan for ${key}`);
  }
  if (!SHA256.test(annotations[`${ANN}sha256`]) || !isSecond(annotations[`${ANN}fetched`]) || !WORKFLOW_RUN_ID.test(annotations[`${ANN}run`])) {
    throw new Error('raw capture manifest has invalid payload or run annotations');
  }

  const index = descriptor(MEMBERS_TITLE, 'application/json', plan.index.length, newHash().update(plan.index).digest('hex'));
  const expectedLayers = [...plan.parts.map((part) => ({ ...part, mediaType: RAW_MEDIA_TYPE })), index];
  if (json.layers?.length !== expectedLayers.length) throw new Error('raw capture manifest has an unexpected layer count');
  const layers = new Map();
  for (const [i, { title, size, mediaType, digest }] of expectedLayers.entries()) {
    const found = json.layers[i];
    if (found.annotations?.[TITLE] !== title || found.size !== size || found.mediaType !== mediaType) throw new Error(`raw capture manifest has an unexpected descriptor for ${title}`);
    if (digest !== undefined && found.digest !== digest) throw new Error('raw capture manifest members.json digest differs from the canonical capture plan');
    layers.set(title, found);
  }
  return layers;
}

export async function verifyRawMembersOci({ digest, adapter, parser, url, inspectMember, ...spec }) {
  if (typeof digest !== 'string' || !DIGEST.test(digest)) throw new Error('raw capture requires a full OCI manifest digest');
  if ([adapter, parser, url].some((value) => annotationProblem(value) !== null)) throw new Error('raw capture requires planned adapter, parser and URL annotations');
  const plan = prepare(spec);
  // Cache only manifest metadata and signed URLs. Payloads stream one bounded
  // range at a time, and the verifier can assemble at most one member.
  const reader = ghcrReader({ userAgent: USER_AGENT, cache: memoryCache() });
  async function tagSize() {
    const head = await readPaused(`raw capture tag ${plan.tag}`, () => reader.headManifest(OBS, plan.tag));
    if (head.digest !== digest) throw new Error(`raw capture tag ${plan.tag} does not name ${digest}`);
    return head.size;
  }
  const size = await tagSize();
  if (size > MANIFEST_MAX_BYTES) throw new Error('raw capture manifest exceeds its byte limit');
  const manifest = await readPaused(`raw capture manifest ${digest}`, () => reader.getManifest(OBS, digest));
  if (size !== manifest.bytes.length) throw new Error('raw capture tag and manifest lengths differ');
  const layers = rawManifestLayers(manifest.json, plan, { ...spec, adapter, parser, url });
  const receipt = await verify(plan, inspectMember, async (title, size, onChunk) => {
    const { digest: blob } = layers.get(title);
    for (let start = 0; start < size; start += RANGE_BYTES) {
      const end = Math.min(start + RANGE_BYTES, size);
      const range = await readPaused(`raw capture layer ${title} bytes ${start} to ${end - 1}`, () => reader.readRange(OBS, blob, start, end));
      if (range.size !== size) throw new Error(`raw capture layer ${title} reports a different total length`);
      await onChunk(Buffer.from(range.bytes.buffer, range.bytes.byteOffset, range.bytes.byteLength));
    }
  });
  for (const layer of receipt.layers) {
    if (layers.get(layer.title).digest !== layer.digest) throw new Error(`raw capture layer ${layer.title} does not hash to its manifest digest`);
  }
  if (manifest.json.annotations[`${ANN}sha256`] !== receipt.payloadSha256) throw new Error('raw capture payload does not hash to the manifest annotation');
  if ((await tagSize()) !== size) throw new Error('raw capture tag length changed during verification');
  return { ...receipt, manifestDigest: digest };
}

async function* payload(plan, openMember) {
  for (const [i, member] of plan.rows.entries()) {
    const input = await openMember(member, i);
    const chunks = input instanceof Uint8Array ? [input] : input;
    let length = 0;
    const hash = newHash();
    for await (const chunk of chunks) {
      if (!(chunk instanceof Uint8Array) || chunk.length === 0) throw new Error(`raw member ${i} produced an invalid byte chunk`);
      length += chunk.length;
      if (length > member.length) throw new Error(`raw member ${i} exceeds its planned length`);
      // Own the bytes before an asynchronous sink can yield control.
      const owned = Buffer.from(chunk);
      hash.update(owned);
      yield owned;
    }
    if (length !== member.length || hash.digest('hex') !== member.sha256) throw new Error(`raw member ${i} does not match the expected length and SHA-256`);
  }
}

export async function writeRawMembers({ directory, openMember, inspectMember, ...spec }) {
  const plan = prepare(spec);
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // A complete exact capture can be reused without reopening the source.
    // An incomplete or conflicting capture stays held at its original path.
    return verifyLocal(directory, plan, inspectMember);
  }
  const written = await writeRaw(payload(plan, openMember), directory, { maxParts: plan.parts.length, partBytes: plan.bounds.partBytes, what: plan.tag });
  if (written.bytes !== plan.size) throw new Error('raw writer did not produce the planned length');
  await writeFile(join(directory, MEMBERS_TITLE), plan.index, { flag: 'wx', mode: 0o600 });
  const receipt = await verifyLocal(directory, plan, inspectMember);
  if (receipt.payloadSha256 !== written.sha256) throw new Error('raw payload differs from what the writer streamed');
  return receipt;
}
