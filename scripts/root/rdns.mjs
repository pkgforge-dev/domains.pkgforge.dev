// Admit only an exact month whose completed full-body proof was reviewed
// into main. The registry reads below verify immutable metadata in the
// writer; they do not substitute for the independent anonymous body read.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DIGEST, NAMESPACE, repoOf } from '@domains/ghcr';
import { msOf, RDNS_MONTH_TAG } from '@domains/root';
import { readPaused } from '../ghcr/rate.mjs';
import { monthlyArchiveManifest, monthlyChunkManifest } from '../rdns/archive.mjs';
import { monthlyLayer } from '../rdns/chunks.mjs';
import { CHUNK_BYTES, CONTENT_ORIGIN, MAX_CHUNKS, releasePath, RESOLVE_BASE } from '../rdns/monthly.mjs';
import { Fault, UsageError } from './lib.mjs';

const REPO = repoOf('obs');
const WORKFLOW = `${NAMESPACE}/.github/workflows/root-promote.yml@refs/heads/main`;
const SHA = /^[0-9a-f]{64}$/;
const SHA1 = /^[0-9a-f]{40}$/;
const EVIDENCE = new URL('../../config/rdns-admissions.json', import.meta.url);
const whole = (n) => Number.isSafeInteger(n) && n > 0;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function parseRdnsPin(word) {
  const [tag, manifest, ...extra] = word.split('@');
  if (extra.length > 0 || !RDNS_MONTH_TAG.test(tag) || !DIGEST.test(manifest)) throw new UsageError('--add-rdns needs thc-rdns.YYYYMM[.sha12]@sha256:<64 lowercase hex digits>');
  return { tag, manifest };
}

export function checkRdnsWriter(env) {
  if (
    env.GITHUB_ACTIONS !== 'true' ||
    env.GITHUB_REPOSITORY !== NAMESPACE ||
    env.GITHUB_REF !== 'refs/heads/main' ||
    env.GITHUB_WORKFLOW_REF !== WORKFLOW ||
    env.GITHUB_EVENT_NAME !== 'workflow_dispatch'
  ) {
    throw new UsageError('archive admission requires a direct dispatch of root-promote.yml on this repository’s main branch');
  }
}

export function rdnsEvidence(pin) {
  const admissions = JSON.parse(readFileSync(EVIDENCE, 'utf8'));
  const evidence = admissions[`${pin.tag}@${pin.manifest}`];
  if (evidence === undefined) throw new Fault(`no reviewed full archive readback for ${pin.tag}@${pin.manifest}`);
  const report = new URL(`../../docs/research/measure/DOM-042/${pin.tag}-readback.json`, import.meta.url);
  const bytes = readFileSync(report);
  if (hash(bytes) !== evidence.readbackSha256) throw new Fault(`the full archive readback digest differs for ${pin.tag}`);
  return { ...evidence, readback: JSON.parse(bytes) };
}

// The tracked receipt reports the full read and all ordered layer hashes,
// as well as the successful producer attempt and its immutable artifact.
// Exact manifest construction binds those observations to the current pin.
function expectedArchive(pin, evidence) {
  const { tag, manifest } = pin;
  const fail = (what) => new Fault(`the reviewed archive proof for ${tag} has inconsistent ${what}`);
  const { readback, readbackSha256, path, lastModified, etag, records } = evidence;
  const { publication, planArtifact, target, archive, chunks, stableTags, rangeBytes, ranges } = readback;
  const [, compactMonth, revision] = RDNS_MONTH_TAG.exec(tag);
  const month = `${compactMonth.slice(0, 4)}-${compactMonth.slice(4)}`;
  releasePath(month, path);
  msOf(lastModified, 'archive Last-Modified');
  if (!/^"[0-9a-f]{64}"$/.test(etag) || !whole(records)) throw fail('source metadata');
  if (
    readback.schema !== 'domains.thc-rdns-anonymous-readback.v1' ||
    !SHA.test(readbackSha256) ||
    !(Date.parse(readback.completedAt) > Date.parse(readback.startedAt)) ||
    !whole(publication.run) ||
    !whole(publication.attempt) ||
    !whole(publication.artifactId) ||
    !SHA1.test(publication.head) ||
    !SHA.test(publication.artifactZipSha256) ||
    !SHA.test(publication.receiptFileSha256) ||
    !whole(planArtifact.run) ||
    !whole(planArtifact.attempt) ||
    !whole(planArtifact.artifact) ||
    !SHA.test(planArtifact.fileSha256) ||
    !SHA.test(readback.planSha256) ||
    readback.planSha256 !== planArtifact.sha256
  )
    throw fail('readback or producer provenance');
  if (
    target.repository !== REPO ||
    target.monthTag !== tag ||
    archive.manifestDigest !== manifest ||
    !whole(archive.bytes) ||
    !SHA.test(archive.sha256) ||
    (revision !== undefined && !archive.sha256.startsWith(revision)) ||
    archive.bytes !== planArtifact.bytes ||
    archive.sha256 !== planArtifact.archiveSha256
  )
    throw fail('month archive identity');
  if (!Array.isArray(chunks) || chunks.length === 0 || chunks.length > MAX_CHUNKS || !whole(rangeBytes) || rangeBytes > 16 * 1024 ** 2 || !whole(ranges)) {
    throw fail('chunk count or readback range count');
  }
  const plan = {
    source: { url: `${RESOLVE_BASE}${path}?download=true`, contentOrigin: CONTENT_ORIGIN, lastModified, etag },
    archive,
    csv: { records },
    chunks: [],
  };
  const manifests = [];
  let offset = 0;
  let rangeCount = 0;
  for (const [index, chunk] of chunks.entries()) {
    const chunkTag = `${tag}.c${String(index).padStart(2, '0')}`;
    if (
      chunk.index !== index ||
      chunk.offset !== offset ||
      chunk.tag !== chunkTag ||
      !whole(chunk.bytes) ||
      chunk.bytes > CHUNK_BYTES ||
      (index < chunks.length - 1 && chunk.bytes !== CHUNK_BYTES) ||
      !SHA.test(chunk.sha256) ||
      !DIGEST.test(chunk.manifestDigest)
    )
      throw fail('ordered chunk descriptors');
    const part = { size: chunk.bytes, sha256: chunk.sha256 };
    const expected = monthlyChunkManifest(monthlyLayer(part, index), lastModified);
    if (expected.digest !== chunk.manifestDigest) throw fail(`companion manifest ${chunkTag}`);
    manifests.push({ tag: chunkTag, ...expected });
    plan.chunks.push(part);
    offset += chunk.bytes;
    rangeCount += Math.ceil(chunk.bytes / rangeBytes);
  }
  const monthManifest = monthlyArchiveManifest(plan, readback.planSha256);
  if (monthManifest.digest !== manifest || offset !== archive.bytes || rangeCount !== ranges || JSON.stringify(stableTags) !== JSON.stringify([tag, ...manifests.map((part) => part.tag)]))
    throw fail('aggregate manifest, bytes, or stable tag report');
  return { archive, manifests: [{ tag, ...monthManifest }, ...manifests], publication, planArtifact, readbackSha256 };
}

export async function readRdnsArchive(reader, pin, deps) {
  let proof;
  try {
    proof = expectedArchive(pin, rdnsEvidence(pin));
  } catch (e) {
    if (e instanceof Fault) throw e;
    throw new Fault(`the reviewed archive proof for ${pin.tag} does not read: ${e.message}`);
  }
  for (const expected of proof.manifests) {
    for (const ref of [expected.tag, expected.digest]) {
      const actual = await readPaused(`archive manifest ${REPO}:${ref}`, () => reader.getManifest(REPO, ref, { maxBytes: expected.size }), deps);
      if (actual.from !== 'registry' || actual.repo !== REPO || actual.ref !== ref || actual.digest !== expected.digest || !expected.bytes.equals(actual.bytes)) {
        throw new Fault(`archive manifest ${REPO}:${ref} disagrees with the full readback proof`);
      }
    }
  }
  const { publication, planArtifact, readbackSha256 } = proof;
  deps.out(
    `verified archive manifests ${pin.tag} ${pin.manifest}, prior full readback ${proof.archive.bytes} B, archive sha256:${proof.archive.sha256}, report sha256:${readbackSha256}, publication ${publication.run}/${publication.attempt} at ${publication.head} artifact ${publication.artifactId}, plan ${planArtifact.run}/${planArtifact.attempt} artifact ${planArtifact.artifact} sha256:${planArtifact.sha256}`,
  );
  return { ...pin, sha256: proof.archive.sha256 };
}
