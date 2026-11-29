import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dayOf } from '@domains/compact';
import { digestOf, pack } from '../../packages/root/test/helpers.ts';
import { STATE_TYPE } from '../state/lib.mjs';
import { DAY_FORMAT } from './day-artifacts.mjs';
import { BASIS_ANNOTATION, checkLedgerBasis, checkLedgerReports, liveDayPack, matchesPublishedPack, verifyPublishedFilter } from './ledger-basis.mjs';

const DAY = dayOf('2026-11-28');
const NOV20 = '2026-11-20T00:00:00Z';
const NOV21 = '2026-11-21T00:00:00Z';
const domains = pack('domains', 'd', DAY.start).pack;
const feed = pack('feed', 'd', DAY.start).pack;
const prior = pack('domains', 'd', NOV20).pack;
const isc = pack('domains', 'seg', NOV21, { sources: ['isc-new'], end: '2026-11-22T00:00:00Z' }).pack;
const reportOf = (p) => ({ action: 'write', manifest: p.manifest, tag: p.tag });
const report = { domains: reportOf(domains), feed: reportOf(feed) };
const built = { datasets: { domains: [prior] } };
const root = (domainsPacks, feedPacks = [feed]) => ({ datasets: { domains: domainsPacks, feed: feedPacks } });

test('a later admission for an earlier ISC span invalidates the built filter even when both target packs were admitted', () => {
  const live = root([prior, isc, domains]);
  assert.equal(liveDayPack(live, DAY, 'domains'), domains);
  assert.equal(liveDayPack(live, DAY, 'feed'), feed);
  assert.throws(() => checkLedgerBasis(built, live, DAY, report), /earlier domains inputs changed after the build; added .*isc.*; removed none/);
});

test('a removed or replaced historical input cannot be treated as the one the filter read', () => {
  const replacement = pack('domains', 'd', NOV20, { rebuild: 2 }).pack;
  assert.throws(() => checkLedgerBasis(built, root([domains]), DAY, report), /added none; removed .*domains-d-20261120/);
  assert.throws(() => checkLedgerBasis(built, root([replacement, domains]), DAY, report), /added .*domains-d-20261120-r2.*; removed .*domains-d-20261120/);
});

test('only pre-boundary domains inputs and admitted day packs affect the ledger basis', () => {
  const next = pack('domains', 'd', DAY.end).pack;
  const nextFeed = pack('feed', 'd', DAY.end).pack;
  const stable = checkLedgerBasis(built, root([prior, domains]), DAY, report);
  assert.match(stable, /^sha256:[a-f0-9]{64}$/);
  assert.equal(checkLedgerBasis(built, root([prior, domains, next], [feed, nextFeed]), DAY, report), stable);
  assert.notEqual(checkLedgerBasis(root([prior, isc]), root([prior, isc, domains]), DAY, report), stable);
  assert.equal(checkLedgerBasis(root([isc, prior]), root([prior, isc, domains]), DAY, report), checkLedgerBasis(root([prior, isc]), root([isc, prior, domains]), DAY, report));
});

test('the admitted domains and exact feed both match the build report, with no intervening target-day observations', () => {
  const replaced = pack('feed', 'd', DAY.start, { salt: 'other' }).pack;
  const sameDay = pack('domains', 'seg', DAY.start, { sources: ['isc-new'] }).pack;
  assert.throws(() => checkLedgerBasis(built, root([prior, domains], []), DAY, report), /expected feed:feed-d-20261128 to be live/);
  assert.throws(() => checkLedgerBasis(built, root([prior], [feed]), DAY, report), /expected domains:domains-d-20261128 to be live/);
  assert.throws(() => checkLedgerBasis(built, root([prior, domains], [replaced]), DAY, report), /different live manifest/);
  assert.throws(() => checkLedgerBasis(built, root([prior, domains, sameDay]), DAY, report), /without an unapplied segment/);
});

test('explicit no-feed reports can publish, but a promised feed or unpinned domains pack has to match', () => {
  const noFeed = { ...report, feed: { action: 'skip', tag: feed.tag, manifest: null } };
  const beforeFeedCorpus = { ...root([prior, domains], []), corpus_since: { feed: DAY.end } };
  assert.match(checkLedgerBasis(built, beforeFeedCorpus, DAY, noFeed), /^sha256:/);
  assert.throws(() => checkLedgerBasis(built, root([prior, domains], [pack('feed', 'h', DAY.start).pack]), DAY, noFeed), /expected feed:feed-d-20261128/);
  assert.throws(() => checkLedgerBasis(built, root([prior, domains]), DAY, { ...report, domains: { action: 'present', tag: domains.tag, manifest: null } }), /does not identify/);
  const matchedLocalRebuild = { ...report, domains: { action: 'present', tag: domains.tag, manifest: null, sha256: domains.pack.sha256 } };
  assert.equal(checkLedgerBasis(built, root([prior, domains]), DAY, matchedLocalRebuild), checkLedgerBasis(built, root([prior, domains]), DAY, report));
});

test('a batch publishes the verified earlier filter while identifying the later filter displaced by the earlier promotion', () => {
  const early = dayOf('2026-11-27');
  const earlyHour = pack('domains', 'h', early.start).pack;
  const earlyDomains = pack('domains', 'd', early.start).pack;
  const earlyFeed = pack('feed', 'd', early.start).pack;
  const built = { digest: digestOf('build root'), root: root([prior, earlyHour], []) };
  const live = { digest: digestOf('live root'), root: root([prior, earlyDomains, domains], [earlyFeed, feed]) };
  const write = (day, domain, exact) => ({
    format: DAY_FORMAT,
    day: day.date,
    root: built.digest,
    domains: reportOf(domain),
    feed: reportOf(exact),
    ledger: { action: 'write', tag: day.filterTag, filter: digestOf(day.date), bytes: 20 },
  });
  const reports = [write(early, earlyDomains, earlyFeed), write(DAY, domains, feed)];
  const logs = [];
  const err = (line) => logs.push(line);
  const checked = checkLedgerReports(built, live, reports, err);
  assert.equal(checked.length, 1);
  assert.match(checked[0], /^2026-11-27\tledger-filter-20261127\t/);
  assert.match(logs.join('\n'), /::warning::ledger-filter-20261128: earlier domains inputs changed/);
  assert.throws(() => checkLedgerReports(built, live, reports.slice(1), err), /no current ledger basis for 2026-11-28/);
  assert.throws(() => checkLedgerReports(built, live, [reports[0], { ...reports[1], feed: { ...reportOf(feed), tag: 'bad' } }], err), /expected feed:bad/);
});

const TITLE = 'org.opencontainers.image.title';
const layer = (title, text) => ({ digest: digestOf(text), size: text.length, mediaType: 'application/octet-stream', annotations: { [TITLE]: title } });

test('registry manifest packaging may change order or config while all day pack layer identities remain exact', () => {
  const planned = { artifactType: 'test/type', annotations: { 'test.key': 'value' }, layers: [layer('idx', 'abc'), layer('time.idx', 'defg'), layer('summary.json', '{}')] };
  const published = { ...planned, config: { digest: digestOf('oras config') }, layers: [...planned.layers].reverse() };
  assert.equal(matchesPublishedPack(planned, published), true);
  assert.equal(matchesPublishedPack(planned, { ...published, layers: [layer('summary.json', '[]'), ...published.layers.slice(1)] }), false);
  assert.equal(matchesPublishedPack(planned, { ...published, layers: [layer('time.idx', 'other'), ...published.layers.slice(1)] }), false);
  assert.equal(matchesPublishedPack(planned, { ...published, annotations: { 'test.key': 'different' } }), false);
  assert.equal(matchesPublishedPack(planned, { ...published, annotations: { ...published.annotations, 'org.opencontainers.image.description': 'extra' } }), true);
  assert.equal(matchesPublishedPack(planned, { ...published, annotations: { ...published.annotations, 'dev.pkgforge.domains.quarantined-inputs': 'thc-ct' } }), false);
});

test('a write-once tag is read back by actual filter layer identity and basis', async () => {
  const filter = layer('filter.dlbf', 'filter');
  const basis = digestOf('basis');
  const manifest = {
    artifactType: STATE_TYPE,
    annotations: { [BASIS_ANNOTATION]: basis, 'dev.pkgforge.domains.sha256': filter.digest.slice(7), 'org.opencontainers.image.created': DAY.end },
    layers: [filter],
  };
  const run = (json) =>
    verifyPublishedFilter(
      {
        getManifest: async (_repo, tag) => {
          assert.equal(tag, DAY.filterTag);
          return { digest: digestOf('manifest'), json };
        },
      },
      DAY,
      filter.digest,
      filter.size,
      basis,
    );
  assert.equal(await run(manifest), digestOf('manifest'));
  for (const invalid of [
    { ...manifest, artifactType: 'test/type' },
    { ...manifest, layers: [layer('filter.dlbf', 'other!')] },
    { ...manifest, layers: [{ ...filter, size: filter.size + 1 }] },
    { ...manifest, annotations: { ...manifest.annotations, [BASIS_ANNOTATION]: digestOf('other basis') } },
  ])
    await assert.rejects(run(invalid), /does not hold the expected filter bytes and ledger basis/);
});
