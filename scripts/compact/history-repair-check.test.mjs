import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { QUARANTINED_INPUTS_ANNOTATION } from '@domains/compact';
import { fileTag, packageOfDataset, segTag, tierTag } from '@domains/ghcr';
import { buildRoot, layerBytes } from '@domains/root';
import { anonymousReader } from '../ghcr/check-public.mjs';
import { PSL_LIVE, registry, sha } from '../root/fixture.mjs';
import { packFacts } from '../root/lib.mjs';
import { inspectHistoryRepair } from './history-repair-check.mjs';

const bounds = (start, end) => ({ start: `${start}T00:00:00Z`, end: `${end}T00:00:00Z` });
const GAP_DATES = ['2026-10-04', '2026-10-09', '2026-11-18'];
const QUARANTINED = 'sha256:9080288d595236704b3936ce25e1ecf64e30a453e38a21c4d19147a34b835c90';
const W45 = bounds('2026-11-02', '2026-11-09');
const W48 = bounds('2026-11-23', '2026-11-30');
const NOV30 = bounds('2026-11-30', '2026-12-01');
const FIRST_HOUR = { start: '2026-12-01T00:00:00Z', end: '2026-12-01T01:00:00Z' };
const NEXT_HOUR = { start: FIRST_HOUR.end, end: '2026-12-01T02:00:00Z' };
const NOW = '2026-12-03T08:30:00Z';
const TEST_PINS = new Map();
let basis;
let parent;
let report;
let manifests;
let input;
let oldInputs;
let week48Days;
let firstHour;
let nextHour;
let extraOverlay;
let orphan;
let crossingOverlay;
let remainingHours;

before(async () => {
  const reg = registry();
  try {
    const reader = anonymousReader();
    async function pack(dataset, tier, span, { revision, sources = ['oi-nrd'], quarantine } = {}) {
      const pkg = tier === 'seg' ? 'obs' : packageOfDataset(dataset);
      let tag;
      if (tier !== 'seg') tag = tierTag(dataset, tier, span.start, revision);
      else if (sources[0] === 'thc-ct') tag = fileTag(sources[0], span.start, '1'.repeat(64), 'd');
      else tag = segTag(sources[0], span.start, span.end, 'd');
      const extra = quarantine ? { 'dev.pkgforge.domains.quarantine': '1' } : {};
      const seed = await reg.seedPack(pkg, tag, { dataset, tier, ...span, sources, time: dataset === 'feed', records: revision ?? 1, extra });
      const facts = await packFacts(reader, seed.ref, {}, seed.digest);
      TEST_PINS.set(facts.pack.manifest, Buffer.from(reg.w.manifests.get(`${pkg}:${seed.digest}`)));
      return facts;
    }
    const pair = async (tier, span) => [await pack('domains', tier, span), await pack('feed', tier, span)];
    const old = [];
    for (const [month, days] of [
      ['10', [27, 28, 29, 30, 31]],
      ['11', [1]],
    ]) {
      for (const day of days) {
        const start = `2026-${month}-${String(day).padStart(2, '0')}`;
        const end = new Date(Date.parse(start) + 86_400_000).toISOString().slice(0, 10);
        old.push(...(await pair('d', bounds(start, end))));
      }
    }
    for (const span of [W45, bounds('2026-11-09', '2026-11-16'), bounds('2026-11-16', '2026-11-23'), W48]) old.push(...(await pair('w', span)));
    const cover = await pack('domains', 'seg', bounds('2026-11-02', '2026-11-03'), { sources: ['thc-ct'] });
    const quarantined = await pack('domains', 'seg', bounds('2026-11-19', '2026-11-20'), { sources: ['thc-ct'], quarantine: true });
    old.push(cover, { ...quarantined, pack: { ...quarantined.pack, manifest: QUARANTINED } });
    old.push(...(await pair('d', NOV30)));
    week48Days = [];
    for (let day = 23; day < 30; day++) week48Days.push(await pack('feed', 'd', bounds(`2026-11-${day}`, `2026-11-${day + 1}`)));
    firstHour = await pack('feed', 'h', FIRST_HOUR);
    nextHour = await pack('feed', 'h', NEXT_HOUR);
    extraOverlay = await pack('domains', 'seg', bounds('2026-11-03', '2026-11-04'), { sources: ['thc-ct'] });
    orphan = await pack('domains', 'seg', NOV30, { sources: ['thc-ct'] });
    crossingOverlay = await pack('domains', 'seg', bounds('2026-11-23', '2026-11-25'), { sources: ['isc-new'] });
    remainingHours = [];
    for (let hour = 2; hour <= 24; hour++) {
      const boundary = (offset) => new Date(Date.parse(FIRST_HOUR.start) + offset * 3_600_000).toISOString().replace('.000Z', 'Z');
      remainingHours.push(await pack('feed', 'h', { start: boundary(hour), end: boundary(hour + 1) }));
    }
    oldInputs = old;

    const start = buildRoot({
      live: null,
      add: [...old.filter(({ pack }) => pack.tag !== 'feed-w-2026w48'), ...week48Days],
      psl: PSL_LIVE,
      now: '2026-12-03T01:30:00Z',
      gaps: { 'thc-ct': GAP_DATES },
    });
    basis = pin(reg, start);
    const retained = rootMetadata(old.concat(firstHour), basis.digest);
    parent = pin(reg, retained);
    const domains = await pack('domains', 'w', W45, { revision: 2, sources: ['oi-nrd', 'thc-ct'] });
    const feed = await pack('feed', 'w', W45, { revision: 2 });
    report = {
      format: 'domains.compact-history-build.v1',
      publicationReady: false,
      root: { digest: basis.digest, seq: 1, psl: PSL_LIVE },
      span: W45,
      reconciled: Array.from({ length: 7 }, (_, day) => ({ date: `2026-11-0${day + 2}` })),
      replacements: [
        { dataset: 'domains', old: [retained.datasets.domains.find(({ tag }) => tag === 'domains-w-2026w45'), cover.pack], new: domains.pack },
        { dataset: 'feed', old: [retained.datasets.feed.find(({ tag }) => tag === 'feed-w-2026w45')], new: feed.pack },
      ],
    };
    manifests = new Map(report.replacements.map(({ new: pack }) => [pack.manifest, TEST_PINS.get(pack.manifest)]));
    input = { basis, parent, expectedParent: parent.digest, report: seal(report), manifests };
  } finally {
    reg.close();
  }
});

function pin(reg, root) {
  const digest = reg.seedRoot(root);
  return { digest, manifestBytes: Buffer.from(reg.w.manifests.get(`root:${digest}`)), rootBytes: layerBytes(root) };
}

function rootMetadata(add, previous, gaps = GAP_DATES) {
  const root = buildRoot({ live: null, add, psl: PSL_LIVE, now: NOW, gaps: { 'thc-ct': gaps } });
  return { ...root, root_seq: 2, previous };
}

function newParent(add, gaps) {
  const reg = registry();
  try {
    return pin(reg, rootMetadata(add, basis.digest, gaps));
  } finally {
    reg.close();
  }
}

function seal(value) {
  const bytes = layerBytes(value);
  return { bytes, digest: sha(bytes) };
}

function revised(change) {
  const copy = structuredClone(report);
  change(copy);
  return { ...input, report: seal(copy) };
}

test('verified metadata leaves a scoped waiting verdict over the full original spans and tail', async () => {
  const result = await inspectHistoryRepair(input);
  assert.equal(result.verdict, 'waiting');
  assert.equal(result.publicationReady, false);
  assert.deepEqual(result.namedGaps['thc-ct'], GAP_DATES);
  assert.equal(result.exactThrough, FIRST_HOUR.start);
  assert.equal(result.proposals.filter((proposal) => proposal.manifestChecked).length, 2);
  assert.deepEqual(
    result.waiting.map(({ scope, targets }) => [scope, targets.length]),
    [
      ['Week 45', 2],
      ['Week 46', 2],
      ['October bridge', 12],
      ['Week 47', 2],
      ['Week 48', 2],
      ['exact tail', 2],
      ['provisional tail', 1],
    ],
  );
  const scope = (name) => result.waiting.find((entry) => entry.scope === name);
  assert.equal(scope('Week 45').manifestBindingsComplete, true);
  assert.equal(scope('Week 45').terminalEvidence, 'unchecked');
  const week47 = scope('Week 47').targets;
  assert.deepEqual(week47[0].quarantined, [QUARANTINED]);
  assert.deepEqual(week47[1].quarantined, []);
  assert.equal(scope('Week 48').targets[1].old[0].tag, 'feed-w-2026w48');
  assert.deepEqual(
    scope('Week 48').frozenDailyCarryPins.map(({ manifest }) => manifest),
    week48Days.map(({ pack }) => pack.manifest),
  );
  assert.deepEqual(scope('exact tail').unresolved, []);
  assert.equal(scope('provisional tail').targets[0].old[0].manifest, firstHour.pack.manifest);
  const missing = await inspectHistoryRepair({ ...input, manifests: new Map() });
  assert.equal(missing.waiting[0].scope, 'Week 45');
  assert.equal(missing.waiting[0].manifestBindingsComplete, false);
});

test('a finalized feed day with only a domains segment names its unresolved original and segment', async () => {
  const changed = newParent([...oldInputs.filter(({ pack }) => pack.tag !== 'domains-d-20261130'), orphan, firstHour]);
  const result = await inspectHistoryRepair({ ...input, parent: changed, expectedParent: changed.digest });
  const tail = result.waiting.find(({ scope }) => scope === 'exact tail');
  assert.equal(result.publicationReady, false);
  assert.deepEqual(
    tail.targets.map(({ dataset }) => dataset),
    ['feed'],
  );
  assert.deepEqual(tail.unresolved, [
    {
      dataset: 'domains',
      span: NOV30,
      reason: 'no live canonical original covers the exact replay day',
      segments: [{ repo: orphan.pack.repo, tag: orphan.pack.tag, manifest: orphan.pack.manifest, tier: 'seg', span: NOV30 }],
    },
  ]);
});

test('a Week 48 overlay within the week but across daily replay boundaries refuses', async () => {
  const changed = newParent([...oldInputs, crossingOverlay, firstHour]);
  await assert.rejects(inspectHistoryRepair({ ...input, parent: changed, expectedParent: changed.digest }), /2026-11-23: a live segment crosses its day boundary/);
});

test('later provisional hours list each intervening exact day while immediate hours list none', async () => {
  const changed = newParent([...oldInputs, firstHour, nextHour, ...remainingHours]);
  const result = await inspectHistoryRepair({ ...input, parent: changed, expectedParent: changed.digest });
  const hours = result.waiting.find(({ scope }) => scope === 'provisional tail').targets;
  assert.equal(hours.length, 25);
  assert.ok(hours.slice(0, 24).every(({ interveningExactDays }) => interveningExactDays.length === 0));
  assert.equal(hours[24].old[0].span.start, '2026-12-02T00:00:00Z');
  assert.deepEqual(hours[24].interveningExactDays, ['2026-12-01']);
});

test('stale parent, changed root bytes and changed frozen inputs refuse', async () => {
  await assert.rejects(inspectHistoryRepair({ ...input, expectedParent: basis.digest }), /expected immutable parent/);
  await assert.rejects(inspectHistoryRepair({ ...input, parent: { ...parent, rootBytes: basis.rootBytes } }), /does not match the pinned layer/);
  const later = newParent([...oldInputs, firstHour, nextHour]);
  await assert.rejects(inspectHistoryRepair({ ...input, parent: later }), /expected immutable parent/);
  const rescoped = await inspectHistoryRepair({ ...input, parent: later, expectedParent: later.digest });
  assert.deepEqual(
    rescoped.waiting.at(-1).targets.map(({ old }) => old[0].manifest),
    [firstHour.pack.manifest, nextHour.pack.manifest],
  );
  const overlay = newParent([...oldInputs, firstHour, extraOverlay]);
  await assert.rejects(inspectHistoryRepair({ ...input, parent: overlay, expectedParent: overlay.digest }), /prefix.*overlay changed/);
});

test('a split W48 topology, lost named gap, or missing quarantine refuses', async () => {
  const split = newParent([...oldInputs.filter(({ pack }) => pack.tag !== 'feed-w-2026w48'), ...week48Days, firstHour]);
  await assert.rejects(inspectHistoryRepair({ ...input, parent: split, expectedParent: split.digest }), /Week 48 feed: expected the complete live w original/);
  const gap = newParent([...oldInputs, firstHour], GAP_DATES.slice(0, -1));
  await assert.rejects(inspectHistoryRepair({ ...input, parent: gap, expectedParent: gap.digest }), /named THC gaps/);
  const without = newParent([...oldInputs.filter(({ pack }) => pack.manifest !== QUARANTINED), firstHour]);
  await assert.rejects(inspectHistoryRepair({ ...input, parent: without, expectedParent: without.digest }), /original November 19 quarantine/);
});

test('metadata rejects an unbound report, duplicate or conflated OLD list, and missing changed pair', async () => {
  await assert.rejects(inspectHistoryRepair({ ...input, report: { ...input.report, digest: basis.digest } }), /report bytes do not match/);
  await assert.rejects(
    inspectHistoryRepair(
      revised((copy) => {
        copy.root.digest = parent.digest;
      }),
    ),
    /neither verified root/,
  );
  await assert.rejects(inspectHistoryRepair(revised((copy) => copy.reconciled.pop())), /every replay date/);
  await assert.rejects(inspectHistoryRepair(revised((copy) => copy.replacements[0].old.pop())), /complete live original and its overlays/);
  await assert.rejects(inspectHistoryRepair(revised((copy) => copy.replacements[1].old.push(...copy.replacements[0].old))), /complete live original and its overlays/);
  await assert.rejects(inspectHistoryRepair(revised((copy) => copy.replacements.push(copy.replacements[0]))), /used twice/);
  await assert.rejects(inspectHistoryRepair(revised((copy) => copy.replacements.pop())), /only one of the two known changed targets/);
});

test('metadata rejects non-revisions, changed bounds, lost source coverage, and wrong RHS bytes', async () => {
  await assert.rejects(
    inspectHistoryRepair(
      revised((copy) => {
        copy.replacements[0].new.tag = 'domains-w-2026w45';
      }),
    ),
    /write-once revision/,
  );
  await assert.rejects(
    inspectHistoryRepair(
      revised((copy) => {
        copy.replacements[0].new.span.end = W48.end;
      }),
    ),
    /tier|bounds|span/,
  );
  await assert.rejects(
    inspectHistoryRepair(
      revised((copy) => {
        copy.replacements[0].new.sources = ['oi-nrd'];
      }),
    ),
    /omits an original source/,
  );
  const [domains] = [...manifests.keys()];
  const altered = JSON.parse(manifests.get(domains));
  altered.annotations['org.opencontainers.image.description'] = 'Same pack descriptors with a different manifest digest';
  await assert.rejects(inspectHistoryRepair({ ...input, manifests: new Map(manifests).set(domains, layerBytes(altered)) }), /candidate manifest bytes do not match/);
});

test('unchanged old descriptors do not excuse a contradictory quarantine annotation', async () => {
  const [domains] = [...manifests.keys()];
  const candidate = JSON.parse(manifests.get(domains));
  candidate.annotations[QUARANTINED_INPUTS_ANNOTATION] = 'thc-ct';
  const { digest, bytes } = seal(candidate);
  const next = revised((copy) => {
    copy.replacements[0].new.manifest = digest;
  });
  await assert.rejects(inspectHistoryRepair({ ...next, manifests: new Map(manifests).set(digest, bytes) }), /incorrect quarantined sources/);
});

test('the ordinary builder still refuses a higher-tier promotion with pending eligible overlays', () => {
  const live = { root: JSON.parse(new TextDecoder().decode(parent.rootBytes)), digest: parent.digest };
  const replace = report.replacements.map(({ dataset, old, new: pack }) => ({ old: old.map(({ manifest }) => manifest), new: { dataset, pack } }));
  assert.throws(() => buildRoot({ live, replace, psl: PSL_LIVE, now: '2026-12-03T09:00:00Z' }), /must wait for the daily exact feed join/);
});
