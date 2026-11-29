// Repair a missing daily filter or finish its guarded delta move. Reads are
// anonymous. The workflow holds root-writer only for verify and publishing.
import { appendFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dayOf, DELTA_TITLE, FILTER_TITLE } from '@domains/compact';
import { LATEST, LEDGER_DELTA_TAG } from '@domains/ghcr';
import { BloomFilter, HashDelta } from '@domains/ledger';
import { anonymousReader } from '../ghcr/check-public.mjs';
import { readPaused } from '../ghcr/rate.mjs';
import { Fault, readRoot } from '../root/lib.mjs';
import { filterTagOf, newestFilterTag, readLedgerObject, STATE_REPO } from '../state/lib.mjs';
import { readDayArtifact } from './day-artifacts.mjs';
import { BASIS_ANNOTATION, basisDigest, checkLedgerBasis, checkPriorLedgerInputs, liveDayPack, priorLedgerInputs, verifyPublishedFilter } from './ledger-basis.mjs';

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const DELTA_FILTER = 'dev.pkgforge.domains.filter';

export function pinnedDay(root, day, domainsManifest, feedManifest) {
  const domains = liveDayPack(root, day, 'domains');
  const feed = liveDayPack(root, day, 'feed');
  if (domains?.manifest !== domainsManifest || feed?.manifest !== feedManifest) {
    throw new Fault(`${day.date}: the pinned domains and feed manifests must both be live for the whole day without an unapplied segment`);
  }
  return basisDigest(day, priorLedgerInputs(root, day), domains, feed);
}

export function repairAction(day, basis, newest, filter, delta, recordedBasis, recordedDeltaFilter) {
  const paired = filter.asOf === delta.filterAsOf && filter.crc === delta.filterCrc;
  if (filterTagOf(filter) !== newest || filterTagOf({ asOf: delta.filterAsOf }) !== recordedDeltaFilter) {
    throw new Fault('live ledger filter or delta identity disagrees with its stored tag');
  }
  if (newest > day.filterTag) {
    if (!paired) throw new Fault(`${newest} is newer than ${day.filterTag} but has no matching live delta; recover the newer ledger`);
    return 'superseded';
  }
  if (newest === day.filterTag) {
    if (recordedBasis !== basis) throw new Fault(`${newest} exists without a matching ledger basis for the current root`);
    if (paired) return 'complete';
    if (delta.filterAsOf < filter.asOf) return 'move';
    throw new Fault(`the live delta cannot move onto ${newest} because it pairs with an equal or newer different filter`);
  }
  if (!paired) throw new Fault(`${newest} and the live delta do not pair; recover that ledger first`);
  return 'build';
}

async function stateOf(reader, work, day, basis, deps) {
  const list = await readPaused('state tags', () => reader.listTags(STATE_REPO), deps);
  if (list.truncated) throw new Fault('state tag list was truncated');
  const newest = newestFilterTag(list.tags);
  if (newest === null) throw new Fault('repair requires an existing ledger filter and delta');
  const dir = join(work, 'live');
  mkdirSync(dir, { recursive: true });
  const [old, live] = await Promise.all([readLedgerObject(reader, newest, FILTER_TITLE, dir, deps), readLedgerObject(reader, LEDGER_DELTA_TAG, DELTA_TITLE, dir, deps)]);
  if (old === null || live === null) throw new Fault(`${newest} and the live delta must both read anonymously`);
  const filter = BloomFilter.decode(old.bytes);
  const delta = HashDelta.decode(live.bytes);
  const action = repairAction(day, basis, newest, filter, delta, old.annotations[BASIS_ANNOTATION], live.annotations[DELTA_FILTER]);
  if (action === 'complete' || action === 'move') {
    await verifyPublishedFilter(reader, day, `sha256:${old.annotations['dev.pkgforge.domains.sha256']}`, old.bytes.byteLength, basis, deps);
  }
  return { action, filterPath: old.path, newest };
}

async function main(argv, { reader = anonymousReader(), env = process.env, out = console.log, err = console.error } = {}) {
  const [command, date, domains, feed, work, ref, expected] = argv;
  if (
    !DIGEST.test(domains) ||
    !DIGEST.test(feed) ||
    !work ||
    !env.GITHUB_OUTPUT ||
    (command === 'plan' ? argv.length !== 5 : command !== 'verify' || argv.length !== 7 || !DIGEST.test(ref) || !DIGEST.test(expected))
  ) {
    throw new Fault('usage: repair-ledger.mjs plan DAY DOMAINS_MANIFEST FEED_MANIFEST WORK | verify DAY DOMAINS_MANIFEST FEED_MANIFEST WORK BUILD_ROOT BUILD_BASIS');
  }
  const deps = { log: err };
  const day = dayOf(date);
  const live = await readRoot(reader, LATEST, deps);
  const basis = pinnedDay(live.root, day, domains, feed);
  const state = await stateOf(reader, work, day, basis, deps);
  const results = [`action=${state.action}`, `root=${live.digest}`, `basis=${basis}`];
  if (command === 'verify' && (state.action === 'build' || state.action === 'move')) {
    const built = await readRoot(reader, ref, deps);
    if (built.digest !== ref) throw new Fault(`build root resolved to ${built.digest}, expected ${ref}`);
    checkPriorLedgerInputs(built.root, live.root, day);
    if (basis !== expected) throw new Fault(`${day.filterTag}: live day pair or earlier domains inputs changed during the rebuild`);
    const path = join(work, FILTER_TITLE);
    if (state.action === 'build') {
      const dir = join(work, 'built');
      const report = await readDayArtifact(dir, day, built.digest);
      if (report.ledger?.action !== 'write' || checkLedgerBasis(built.root, live.root, day, report) !== basis) {
        throw new Fault(`${day.filterTag}: artifact does not contain a filter from the pinned pair and basis`);
      }
      renameSync(join(dir, 'ledger', FILTER_TITLE), path);
      results.push(`tag=${day.filterTag}`, `created=${day.end}`, `sha256=${report.ledger.filter.slice('sha256:'.length)}`, `bytes=${report.ledger.bytes}`);
    } else {
      renameSync(state.filterPath, path);
    }
  }
  appendFileSync(env.GITHUB_OUTPUT, `${results.join('\n')}\n`);
  out(`${day.filterTag}: ${state.action}, live filter ${state.newest}, root ${live.digest}, basis ${basis}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`repair-ledger: ${error.message}`);
    process.exitCode = 1;
  }
}
