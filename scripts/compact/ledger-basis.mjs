// Check a built ledger against the current live root before state publication.
// Run with root-writer held, after the day's eligible packs have been admitted.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { basePacks, dayOf, FILTER_TITLE, planTier } from '@domains/compact';
import { LATEST, MANIFEST_LIMIT_BYTES } from '@domains/ghcr';
import { anonymousReader } from '../ghcr/check-public.mjs';
import { readPaused } from '../ghcr/rate.mjs';
import { Fault, readRoot } from '../root/lib.mjs';
import { STATE_REPO, STATE_TYPE } from '../state/lib.mjs';
import { DAY_FORMAT } from './day-artifacts.mjs';

export const BASIS_ANNOTATION = 'dev.pkgforge.domains.ledger-basis';
const SHA = /^[0-9a-f]{64}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const TITLE = 'org.opencontainers.image.title';
const packId = (pack) => `${pack.repo}:${pack.tag}@${pack.manifest}`;
class PriorInputsChanged extends Fault {}

const dayPlan = (root, day, dataset) => planTier(root, dataset, 'd', day.start, { absorb: true });
const presentDay = (plan) => (plan.verdict === 'present' && plan.present.tier === 'd' ? plan.present : null);

export function liveDayPack(root, day, dataset) {
  const plan = dayPlan(root, day, dataset);
  return presentDay(plan);
}

export function priorLedgerInputs(root, day) {
  return basePacks(root, day).map(packId).sort();
}

export function checkPriorLedgerInputs(built, live, day) {
  const before = priorLedgerInputs(built, day);
  const after = priorLedgerInputs(live, day);
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  const added = after.filter((p) => !beforeSet.has(p));
  const removed = before.filter((p) => !afterSet.has(p));
  if (added.length || removed.length) {
    throw new PriorInputsChanged(`${day.filterTag}: earlier domains inputs changed after the build; added ${added.join(', ') || 'none'}; removed ${removed.join(', ') || 'none'}`);
  }
  return after;
}

export function basisDigest(day, prior, domains, feed) {
  const data = ['domains.ledger-basis.v1', day.date, prior, packId(domains), feed === null ? null : packId(feed)];
  return `sha256:${createHash('sha256').update(JSON.stringify(data)).digest('hex')}`;
}

// ORAS assembles a registry manifest independently of the builder's local
// manifest. Compare the intended artifact type, required annotations and
// every layer descriptor, including the feed time copy and summary.
export function matchesPublishedPack(planned, published) {
  if (published.artifactType !== planned.artifactType || !Array.isArray(planned.layers) || published.layers?.length !== planned.layers.length) return false;
  if (!Object.entries(planned.annotations ?? {}).every(([key, value]) => published.annotations?.[key] === value)) return false;
  if (Object.keys(published.annotations ?? {}).some((key) => key.startsWith('dev.pkgforge.domains.') && !Object.hasOwn(planned.annotations ?? {}, key))) return false;
  const byTitle = new Map(published.layers.map((layer) => [layer.annotations?.[TITLE], layer]));
  if (byTitle.size !== published.layers.length) return false;
  const seen = new Set();
  for (const layer of planned.layers) {
    const title = layer.annotations?.[TITLE];
    const remote = byTitle.get(title);
    if (!title || seen.has(title) || remote?.digest !== layer.digest || remote.size !== layer.size || remote.mediaType !== layer.mediaType) return false;
    seen.add(title);
  }
  return true;
}

async function admittedReport(reader, live, path, deps) {
  const report = JSON.parse(readFileSync(path, 'utf8'));
  const day = dayOf(report.day);
  await Promise.all(
    ['domains', 'feed'].map(async (dataset) => {
      const built = report[dataset];
      if (built?.action !== 'write') return;
      const pack = liveDayPack(live, day, dataset);
      if (pack === null || pack.tag !== built.tag) return; // checkPack reports the failed admission.
      const bytes = readFileSync(join(dirname(path), dataset, 'manifest.json'));
      const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      if (digest !== built.manifest) throw new Fault(`${built.tag}: the local manifest does not match the day report`);
      const published = await readPaused(`the manifest of ${packId(pack)}`, () => reader.getManifest(pack.repo, pack.manifest, { maxBytes: MANIFEST_LIMIT_BYTES }), deps);
      if (published.digest !== pack.manifest || !matchesPublishedPack(JSON.parse(bytes.toString('utf8')), published.json)) {
        throw new Fault(`${built.tag}: the admitted registry manifest does not hold the verified build's layers and annotations`);
      }
      report[dataset] = { ...built, manifest: published.digest };
    }),
  );
  return report;
}

export async function verifyPublishedFilter(reader, day, digest, bytes, basis, deps = {}) {
  if (!DIGEST.test(digest) || !DIGEST.test(basis) || !Number.isSafeInteger(bytes) || bytes <= 0) throw new Fault(`${day.filterTag}: invalid filter digest, byte count, or basis`);
  const tag = day.filterTag;
  const manifest = await readPaused(`state:${tag}`, () => reader.getManifest(STATE_REPO, tag, { maxBytes: MANIFEST_LIMIT_BYTES }), deps);
  const { artifactType, annotations, layers } = manifest.json;
  const layer = layers?.[0];
  if (
    artifactType !== STATE_TYPE ||
    layers?.length !== 1 ||
    layer?.annotations?.[TITLE] !== FILTER_TITLE ||
    layer.mediaType !== 'application/octet-stream' ||
    layer.digest !== digest ||
    layer.size !== bytes ||
    annotations?.[BASIS_ANNOTATION] !== basis ||
    annotations?.['dev.pkgforge.domains.sha256'] !== digest.slice('sha256:'.length) ||
    annotations?.['org.opencontainers.image.created'] !== day.end
  )
    throw new Fault(`state:${tag} does not hold the expected filter bytes and ledger basis`);
  return manifest.digest;
}

const feedInputsInDay = (root, day) =>
  (root.datasets.feed ?? [])
    .filter((pack) => pack.span.start < day.end && pack.span.end > day.start)
    .map(packId)
    .sort();

function checkPack(root, day, dataset, built, buildRoot) {
  const plan = dayPlan(root, day, dataset);
  const pack = presentDay(plan);
  if (dataset === 'feed' && built?.manifest === null) {
    if (built.action === 'skip' && plan.verdict === 'skip') return null;
    if (built.action === 'keep' && pack === null && JSON.stringify(feedInputsInDay(root, day)) === JSON.stringify(feedInputsInDay(buildRoot, day))) return null;
  }
  if (pack === null || pack.tag !== built?.tag) {
    throw new Fault(`${day.filterTag}: expected ${dataset}:${built?.tag} to be live for the whole day without an unapplied segment`);
  }
  if (DIGEST.test(built.manifest)) {
    if (pack.manifest !== built.manifest) throw new Fault(`${day.filterTag}: ${dataset}:${built.tag} has a different live manifest`);
  } else if (built.action === 'present' && SHA.test(built.sha256)) {
    if (pack.pack.sha256 !== built.sha256) throw new Fault(`${day.filterTag}: ${dataset}:${built.tag} has different live pack bytes than the rebuild`);
  } else {
    throw new Fault(`${day.filterTag}: the build report does not identify the admitted ${dataset} pack`);
  }
  return pack;
}

export function checkLedgerBasis(builtRoot, liveRoot, day, report) {
  const domains = checkPack(liveRoot, day, 'domains', report.domains);
  const feed = checkPack(liveRoot, day, 'feed', report.feed, builtRoot);
  const prior = checkPriorLedgerInputs(builtRoot, liveRoot, day);
  return basisDigest(day, prior, domains, feed);
}

export function checkLedgerReports(built, live, reports, err) {
  const checked = [];
  const held = [];
  for (const report of reports) {
    const day = dayOf(report.day);
    if (
      report.format !== DAY_FORMAT ||
      report.root !== built.digest ||
      report.ledger?.action !== 'write' ||
      report.ledger.tag !== day.filterTag ||
      !DIGEST.test(report.ledger.filter) ||
      !Number.isSafeInteger(report.ledger.bytes) ||
      report.ledger.bytes <= 0
    ) {
      throw new Fault(`${day.date} is not a ledger write from ${built.digest}`);
    }
    try {
      const basis = checkLedgerBasis(built.root, live.root, day, report);
      checked.push([day.date, day.filterTag, report.ledger.filter, basis, report.ledger.bytes].join('\t'));
      err(`${day.filterTag}: verified the day packs and earlier inputs in live root ${live.digest}; basis ${basis}`);
    } catch (error) {
      if (!(error instanceof PriorInputsChanged)) throw error;
      held.push(day.date);
      err(`::warning::${error.message}. Rebuild the ledger from its current basis.`);
    }
  }
  if (checked.length === 0 && held.length > 0) throw new Fault(`no current ledger basis for ${held.join(', ')}`);
  return checked;
}

export async function main(argv, { reader = anonymousReader(), out = console.log, err = console.error, sleep, random } = {}) {
  try {
    await run(argv, { reader, out, err, sleep, random });
    return 0;
  } catch (error) {
    err(`ledger-basis: ${error.message}`);
    return 1;
  }
}

async function run(argv, { reader, out, err, sleep, random }) {
  const [ref, ...paths] = argv;
  const deps = { log: err, sleep, random };
  if (ref === 'verify-filter' && paths.length === 4) {
    const [date, digest, bytes, basis] = paths;
    const day = dayOf(date);
    const manifest = await verifyPublishedFilter(reader, day, digest, Number(bytes), basis, deps);
    out(`state:${day.filterTag} ${manifest} holds the expected filter and ledger basis, read back with no credential`);
    return;
  }
  if (!DIGEST.test(ref) || paths.length === 0) throw new Fault('expected a pinned root digest and one or more day.json files');
  const [built, live] = await Promise.all([readRoot(reader, ref, deps), readRoot(reader, LATEST, deps)]);
  if (built.digest !== ref) throw new Fault(`the build root resolved to ${built.digest}, expected ${ref}`);
  const reports = await Promise.all(paths.map((path) => admittedReport(reader, live.root, path, deps)));
  const checked = checkLedgerReports(built, live, reports, err);
  for (const line of checked) out(line);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
