// Historical feed replay through the plan and build CLI doors with immutable
// root edges and local DPK1 artifacts. Only the registry transport is a double.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dayOf, SUMMARY_TITLE, timeCodecFor } from '@domains/compact';
import { openCopy } from '@domains/compact/node';
import { tierTag } from '@domains/ghcr';
import { FEED_CODEC, FEED_PROVISIONAL, FEED_SUSPECT, FEED_SUSPECT_CERT, FEED_TIME_CODEC, IDX_TITLE, TIME_IDX_TITLE, VERIFY_ANNOTATIONS } from '@domains/pack';
import { buildRoot, layerBytes, rollbackRoot, TIER_ANNOTATION } from '@domains/root';
import { BLOB_HOST } from '@domains/testkit';
import { BIT, blobsOf, dayNo, domain, entryOf, PSL, REGISTRY, secs, segment, tierPack, writeDir } from '../../packages/compact/test/daily-helpers.ts';
import { pack } from '../../packages/root/test/helpers.ts';
import { registry } from '../root/fixture.mjs';
import { buildHistory, entryOfOutput } from './history-build.mjs';
import { main } from './history.mjs';

const utc = (day) => `2026-11-${String(day).padStart(2, '0')}T00:00:00Z`;
const OLD = { sources: ['oi-nrd'], psl: PSL };
const DEFINITIONS = ['domains', 'feed'];
const read = (path) => JSON.parse(readFileSync(path));
const save = (path, value) => writeFileSync(path, JSON.stringify(value));
const digest = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

function withUnfetchedRaw(pack) {
  const bytes = Buffer.from('the historical raw bytes are deliberately absent from the local replay archive');
  const raw = { mediaType: 'application/gzip', digest: digest(bytes), size: bytes.length, annotations: { 'org.opencontainers.image.title': 'raw.txt.gz' } };
  const json = { ...pack.json, layers: [...pack.json.layers, raw] };
  const text = JSON.stringify(json);
  return { ...pack, json, text, digest: digest(text) };
}

async function call(argv, reader) {
  const lines = [];
  const code = await main(argv, { reader, out: (l) => lines.push(l), err: (l) => lines.push(l) });
  return { code, text: lines.join('\n') };
}

async function fixture(t, { changedWhilePlanning = false, lastRowOnly = false, weekManifests = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'compact-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reg = registry();
  t.after(() => reg.close());
  const inputDir = join(dir, 'archive');
  const byDay = [];
  const inventory = [];
  const secondWeekKeys = lastRowOnly ? ['com.moved'] : ['com.moved', 'com.quarantined', 'com.unchanged'];
  for (let i = 2; i <= 15; i += 1) {
    const keys = i === 11 ? secondWeekKeys : [];
    const rows = keys.map((key, index) => ({
      key,
      flags: 0,
      firstSeen: secs(utc(i)) + index + 1,
      sources: [BIT['oi-nrd']],
      basis: 0,
      confidence: 0,
      feedFlags: key === 'com.unchanged' ? FEED_SUSPECT | FEED_SUSPECT_CERT : 0,
    }));
    const domains = await tierPack(
      'domains',
      'd',
      utc(i),
      rows.map((row) => domain(row.key, 'oi-nrd', row.firstSeen)),
      OLD,
    );
    const feed = await tierPack('feed', 'd', utc(i), rows, OLD);
    byDay.push([domains, feed]);
    for (const p of [domains, feed]) {
      writeDir(inputDir, p);
      inventory.push({ dataset: p.dataset, tag: p.tag, digest: p.digest, repo: entryOf(p).pack.repo, annotations: p.json.annotations });
    }
  }
  const old = byDay.flatMap((pair) => pair.map(entryOf));
  const later = pack('feed', 'h', utc(16), OLD);
  const pinned = buildRoot({ live: null, now: utc(17), psl: PSL, add: [...old, later] });
  const pinnedDigest = reg.seedRoot(pinned);
  function week(ds, start, end, rows, count) {
    if (!weekManifests) return pack(ds, 'w', utc(start), { ...OLD, count });
    const old = rows[DEFINITIONS.indexOf(ds)];
    const tag = tierTag(ds, 'w', utc(start));
    const annotations = {
      ...old.json.annotations,
      [TIER_ANNOTATION]: 'w',
      [VERIFY_ANNOTATIONS.spanStart]: utc(start),
      [VERIFY_ANNOTATIONS.spanEnd]: utc(end),
    };
    const json = { ...old.json, annotations };
    const text = JSON.stringify(json);
    const dir = join(inputDir, tag);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), text);
    return entryOf({ ...old, tag, json, text, digest: digest(text) });
  }
  const w45 = DEFINITIONS.map((ds) => week(ds, 2, 9, byDay[0], 0));
  const w46 = DEFINITIONS.map((ds) => week(ds, 9, 16, byDay[9], secondWeekKeys.length));
  const one = buildRoot({
    live: { root: pinned, digest: pinnedDigest },
    psl: PSL,
    now: '2026-11-17T01:00:00Z',
    replace: [...w45, ...w46].map((p) => ({
      old: old.filter((r) => r.dataset === p.dataset && r.pack.span.start >= p.pack.span.start && r.pack.span.end <= p.pack.span.end).map((r) => r.pack.manifest),
      new: p,
    })),
  });
  const compactionDigest = reg.seedRoot(one);
  const extras = await Promise.all(
    [
      [3, 'com.moved', false],
      [4, 'com.quarantined', true],
    ].map(async ([value, key, quarantine]) => {
      const day = dayOf(utc(value).slice(0, 10));
      return withUnfetchedRaw(await segment('thc-ct', day.start, day.end, [domain(key, 'thc-ct', dayNo(day.date))], { quarantine }));
    }),
  );
  const current = buildRoot({ live: { root: one, digest: compactionDigest }, now: '2026-11-17T02:00:00Z', psl: PSL, add: extras.map(entryOf) });
  const currentDigest = reg.seedRoot(current);
  for (const item of extras) writeDir(inputDir, item);
  const hints = [{ before: { digest: changedWhilePlanning ? compactionDigest : pinnedDigest }, after: { digest: compactionDigest } }];
  const planDir = join(dir, 'plan');
  const resultDir = join(dir, 'result');
  const inventoryPath = join(dir, 'inventory.json');
  const edgePath = join(dir, 'edges.json');
  const sources = join(dir, 'sources.json');
  save(sources, { sources: REGISTRY });
  save(inventoryPath, inventory);
  save(edgePath, hints);
  return {
    dir,
    reg,
    inputDir,
    planDir,
    resultDir,
    inventory,
    inventoryPath,
    edgePath,
    pinned: { root: pinned, digest: pinnedDigest },
    compacted: { root: one, digest: compactionDigest },
    planArgs: ['plan', '--ref', currentDigest, '--inventory', inventoryPath, '--edges', edgePath, '--from', '2026-11-02', '--to', '2026-11-15', '--out', planDir],
    buildArgs: ['build', '--plan', join(planDir, 'history-plan.json'), '--inputs', inputDir, '--sources', sources, '--run', '1', '--out', resultDir],
  };
}

async function readRows(dir, copy, codec) {
  const opened = await openCopy(dir, copy, codec);
  try {
    const names = [];
    for await (const row of opened.reader.scan()) names.push(row);
    return names;
  } finally {
    await opened.close();
  }
}

test('changed domains target evidence distinguishes a verified archived manifest from an absent one', async (t) => {
  for (const weekManifests of [true, false]) {
    const f = await fixture(t, { weekManifests });
    const planned = await call(f.planArgs);
    assert.equal(planned.code, 0, planned.text);
    const { plan } = read(join(f.planDir, 'history-plan.json'));
    const target = plan.targets.find(({ dataset, pack }) => dataset === 'domains' && pack.span.start === utc(2));
    assert.ok(target);
    const original = join(f.inputDir, target.pack.tag);
    if (weekManifests) assert.deepEqual(readdirSync(original), ['manifest.json']);
    else assert.equal(existsSync(join(original, 'manifest.json')), false);
    mkdirSync(f.resultDir);
    const outcomes = [];
    const result = await buildHistory(plan, f.inputDir, f.resultDir, REGISTRY, { run: '1', onTarget: (outcome) => outcomes.push(outcome) });
    const outcome = outcomes.find(({ pack }) => pack.tag === target.pack.tag);
    assert.ok(outcome);
    assert.equal(outcome.dataset, 'domains');
    assert.deepEqual(outcome.pack, target.pack);
    assert.equal(outcome.archiveEvidence, weekManifests ? 'manifest-only' : 'missing-manifest');
    assert.equal(outcome.disposition, weekManifests ? 'replaced' : 'awaiting');
    assert.equal(result.publicationReady, false);
    const replacement = result.replacements.find(({ old }) => old[0].manifest === target.pack.manifest);
    assert.deepEqual(outcome.replacement, replacement);
    assert.ok(replacement.old.length > 1);
  }
});

test('historical replay binds exact archived days, retracts downstream keys and assembles original spans locally', async (t) => {
  const f = await fixture(t);
  const latest = f.reg.w.manifests.get('root:latest');
  const planned = await call(f.planArgs);
  assert.equal(planned.code, 0, planned.text);
  const { plan } = read(join(f.planDir, 'history-plan.json'));
  assert.equal(Object.keys(plan.evidence).length, 4);
  assert.equal(plan.replay.length, 14);
  assert.deepEqual(
    plan.downstream.map((p) => p.tag),
    ['feed-h-2026111600'],
  );
  assert.deepEqual(
    plan.replay[2].domains.map((p) => p.quarantine ?? null),
    [null, true],
  );
  const archivedSegment = join(f.inputDir, plan.replay[1].domains[1].tag);
  assert.equal(read(join(archivedSegment, 'manifest.json')).layers.at(-1).annotations['org.opencontainers.image.title'], 'raw.txt.gz');
  assert.equal(existsSync(join(archivedSegment, 'raw.txt.gz')), false);
  const built = await call(f.buildArgs);
  assert.equal(built.code, 0, built.text);
  const result = read(join(f.resultDir, 'history-build.json'));
  assert.equal(result.publicationReady, false);
  assert.equal(result.reconciled[9].carry.retracted, 2);
  assert.equal(result.reconciled[9].carry.carried, 1);
  const changes = readFileSync(join(f.resultDir, 'changes.ndjson'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(changes, [
    { date: '2026-11-03', kind: 'added', key: 'com.moved' },
    { date: '2026-11-11', kind: 'removed', key: 'com.moved' },
    { date: '2026-11-11', kind: 'removed', key: 'com.quarantined' },
  ]);
  const domain = result.replacements.find((p) => p.new.tag === 'domains-w-2026w45-r2');
  assert.equal(domain.old.length, 3, 'the week and both live overlay segments are named for replacement');
  for (const [week, key] of [
    [45, 'com.moved'],
    [46, 'com.unchanged'],
  ]) {
    const replacement = result.replacements.find((p) => p.new.tag === `feed-w-2026w${week}-r2`);
    assert.deepEqual(replacement.new.span, replacement.old[0].span);
    assert.ok(replacement.new.sources.includes('oi-nrd'));
    const keyRows = await readRows(replacement.dir, 'key', FEED_CODEC);
    const timeRows = await readRows(replacement.dir, 'time', timeCodecFor('feed', 'w'));
    assert.deepEqual(
      keyRows.map((row) => row.key),
      [key],
    );
    assert.deepEqual(timeRows, keyRows);
  }
  assert.equal(f.reg.w.manifests.get('root:latest'), latest);
  assert.deepEqual(f.reg.calls, []);
});

test('historical replay writes a canonical empty week after retracting its last feed row', async (t) => {
  const f = await fixture(t, { lastRowOnly: true });
  const latest = f.reg.w.manifests.get('root:latest');
  const planned = await call(f.planArgs);
  assert.equal(planned.code, 0, planned.text);
  const built = await call(f.buildArgs);
  assert.equal(built.code, 0, built.text);
  const result = read(join(f.resultDir, 'history-build.json'));
  assert.equal(result.publicationReady, false);
  assert.equal(result.reconciled[9].removed, 1);
  assert.equal(result.reconciled[9].carry.retracted, 1);
  const replacement = result.replacements.find((p) => p.new.tag === 'feed-w-2026w46-r2');
  assert.equal(replacement.old[0].count, 1);
  assert.equal(replacement.new.count, 0);
  assert.deepEqual(replacement.new.span, replacement.old[0].span);
  assert.deepEqual(replacement.new.sources, replacement.old[0].sources);
  assert.deepEqual(await readRows(replacement.dir, 'key', FEED_CODEC), []);
  assert.deepEqual(await readRows(replacement.dir, 'time', timeCodecFor('feed', 'w')), []);
  assert.equal(f.reg.w.manifests.get('root:latest'), latest);
  assert.deepEqual(f.reg.calls, []);
});

test('historical plan refuses an unproved edge and an inventory that names a different original', async (t) => {
  const badEdge = await fixture(t, { changedWhilePlanning: true });
  const edge = await call(badEdge.planArgs);
  assert.equal(edge.code, 1, edge.text);
  assert.match(edge.text, /are not adjacent roots/);

  const wrong = await fixture(t);
  const item = wrong.inventory.find((p) => p.tag === 'feed-d-20261103');
  item.digest = `sha256:${'a'.repeat(64)}`;
  save(wrong.inventoryPath, wrong.inventory);
  const missing = await call(wrong.planArgs);
  assert.equal(missing.code, 1, missing.text);
  assert.match(missing.text, /feed-d-20261103.*no matching archive inventory entry/);
});

test('historical plan distinguishes original compaction from a rollback that restores the same weeks over rebuilt days', async (t) => {
  const f = await fixture(t);
  const restoreDays = rollbackRoot({ live: f.compacted, target: f.pinned.root, between: [], psl: PSL, now: '2026-11-17T02:10:00Z' });
  const restoreDigest = f.reg.seedRoot(restoreDays);
  const revision = pack('feed', 'd', utc(3), { ...OLD, rebuild: 2 });
  const original = restoreDays.datasets.feed.find((p) => p.tag === 'feed-d-20261103');
  const revised = buildRoot({
    live: { root: restoreDays, digest: restoreDigest },
    psl: PSL,
    now: '2026-11-17T02:20:00Z',
    replace: [{ old: [original.manifest], new: revision }],
  });
  const revisedDigest = f.reg.seedRoot(revised);
  f.inventory.push({
    dataset: 'feed',
    tag: revision.pack.tag,
    digest: revision.pack.manifest,
    repo: revision.pack.repo,
    annotations: { 'dev.pkgforge.domains.span.start': revision.pack.span.start, 'dev.pkgforge.domains.span.end': revision.pack.span.end },
  });
  save(f.inventoryPath, f.inventory);
  const planAt = (digest, out) => {
    const args = [...f.planArgs];
    args[args.indexOf('--ref') + 1] = digest;
    args[args.indexOf('--out') + 1] = join(f.dir, out);
    return call(args);
  };
  for (const [i, [now, reason]] of [
    ['2026-11-17T02:30:00Z', /changes withdrawals like a rollback/],
    ['2026-12-20T02:30:00Z', /beyond the 31-day withdrawal window.*ambiguous/],
  ].entries()) {
    const restored = rollbackRoot({ live: { root: revised, digest: revisedDigest }, target: f.compacted.root, between: [restoreDays], psl: PSL, now });
    const after = f.reg.seedRoot(restored);
    assert.ok(restored.datasets.feed.some((p) => p.manifest === f.compacted.root.datasets.feed[0].manifest));
    assert.equal(
      restored.withdrawn.some((p) => p.manifest === revision.pack.manifest),
      i === 0,
    );
    save(f.edgePath, [{ before: { digest: revisedDigest }, after: { digest: after } }]);
    const ambiguous = await planAt(after, `bad-${i}`);
    assert.equal(ambiguous.code, 1, ambiguous.text);
    assert.match(ambiguous.text, reason);

    save(f.edgePath, [{ before: { digest: f.pinned.digest }, after: { digest: f.compacted.digest } }]);
    const proved = await planAt(after, `good-${i}`);
    assert.equal(proved.code, 0, proved.text);
    const { plan } = read(join(f.dir, `good-${i}`, 'history-plan.json'));
    assert.equal(plan.replay[1].carry.manifest, original.manifest);
  }
});

test('historical plan follows legitimate week and month compactions to their canonical days', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'compact-history-nested-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reg = registry();
  t.after(() => reg.close());
  const daily = DEFINITIONS.flatMap((dataset) => Array.from({ length: 30 }, (_, i) => pack(dataset, 'd', utc(i + 1), OLD)));
  const originals = buildRoot({ live: null, psl: PSL, now: '2026-12-01T00:00:00Z', add: daily });
  const originalDigest = reg.seedRoot(originals);
  const weeks = DEFINITIONS.map((dataset) => pack(dataset, 'w', utc(2), OLD));
  const withWeeks = buildRoot({
    live: { root: originals, digest: originalDigest },
    psl: PSL,
    now: '2026-12-01T00:01:00Z',
    replace: weeks.map((week) => ({
      old: originals.datasets[week.dataset].filter((p) => p.span.start >= week.pack.span.start && p.span.end <= week.pack.span.end).map((p) => p.manifest),
      new: week,
    })),
  });
  const weekDigest = reg.seedRoot(withWeeks);
  const withMonths = buildRoot({
    live: { root: withWeeks, digest: weekDigest },
    psl: PSL,
    now: '2026-12-01T00:02:00Z',
    replace: DEFINITIONS.map((dataset) => ({ old: withWeeks.datasets[dataset].map((p) => p.manifest), new: pack(dataset, 'm', utc(1), OLD) })),
  });
  const monthDigest = reg.seedRoot(withMonths);
  const inventory = join(dir, 'inventory.json');
  const edges = join(dir, 'edges.json');
  save(
    inventory,
    daily.map(({ dataset, pack: p }) => ({
      dataset,
      tag: p.tag,
      digest: p.manifest,
      repo: p.repo,
      annotations: { 'dev.pkgforge.domains.span.start': p.span.start, 'dev.pkgforge.domains.span.end': p.span.end },
    })),
  );
  save(edges, [
    { before: { digest: originalDigest }, after: { digest: weekDigest } },
    { before: { digest: weekDigest }, after: { digest: monthDigest } },
  ]);
  const output = join(dir, 'plan');
  const result = await call(['plan', '--ref', monthDigest, '--inventory', inventory, '--edges', edges, '--from', '2026-11-01', '--to', '2026-11-30', '--out', output]);
  assert.equal(result.code, 0, result.text);
  const { plan } = read(join(output, 'history-plan.json'));
  assert.equal(plan.replay.length, 30);
  assert.equal(Object.keys(plan.evidence).length, 4);
  assert.deepEqual(
    plan.targets.map((t) => t.pack.tag),
    ['domains-m-202611', 'feed-m-202611'],
  );
  assert.equal(plan.replay[2].carry.manifest, originals.datasets.feed[2].manifest);
});

test('historical build refuses a tampered archive blob', async (t) => {
  const f = await fixture(t);
  const planned = await call(f.planArgs);
  assert.equal(planned.code, 0, planned.text);
  const target = join(f.inputDir, 'domains-d-20261103', 'idx');
  const index = readFileSync(target);
  index[index.length - 1] ^= 1;
  writeFileSync(target, index);
  const built = await call(f.buildArgs);
  assert.equal(built.code, 1, built.text);
  assert.match(built.text, /domains-d-20261103: archive layer idx does not match its manifest/);
});

test('history omits an equivalent span but keeps same-record summary, time-copy and late-input replacements', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'compact-history-equivalence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reg = registry();
  t.after(() => reg.close());
  const day = dayOf('2026-11-03');
  const tags = { domains: day.domainsTag, feed: day.feedTag };
  const edges = join(dir, 'edges.json');
  const sources = join(dir, 'sources.json');
  save(edges, []);
  save(sources, { sources: REGISTRY });

  async function rebuild(archive, label, extra = []) {
    const entries = DEFINITIONS.map((dataset) => entryOfOutput(join(archive, tags[dataset]), dataset, tags[dataset]));
    const root = reg.seedRoot(buildRoot({ live: null, psl: PSL, now: utc(5), add: [...entries, ...extra] }));
    const inventory = join(dir, `${label}-inventory.json`);
    save(
      inventory,
      entries.map(({ dataset, pack }) => ({ dataset, tag: pack.tag, digest: pack.manifest, repo: pack.repo, annotations: read(join(archive, pack.tag, 'manifest.json')).annotations })),
    );
    const planDir = join(dir, `${label}-plan`);
    const planned = await call(['plan', '--ref', root, '--inventory', inventory, '--edges', edges, '--from', day.date, '--to', day.date, '--out', planDir]);
    assert.equal(planned.code, 0, planned.text);
    const output = join(dir, `${label}-build`);
    const built = await call(['build', '--plan', join(planDir, 'history-plan.json'), '--inputs', archive, '--out', output, '--sources', sources, '--run', label === 'seed' ? '10' : '11']);
    assert.equal(built.code, 0, built.text);
    return { output, report: read(join(output, 'history-build.json')) };
  }

  const seedArchive = join(dir, 'seed-archive');
  for (const dataset of DEFINITIONS) writeDir(seedArchive, await tierPack(dataset, 'd', day.start, [], OLD));
  const seed = await rebuild(seedArchive, 'seed');
  const ready = (label, alter) => {
    const archive = join(dir, `${label}-archive`);
    for (const dataset of DEFINITIONS) {
      const from = join(seed.output, 'days', tags[dataset]);
      const to = join(archive, tags[dataset]);
      mkdirSync(to, { recursive: true });
      for (const name of readdirSync(from)) copyFileSync(join(from, name), join(to, name));
      if (alter !== undefined && dataset === 'feed') {
        const file = join(to, 'manifest.json');
        const manifest = read(file);
        const changed = manifest.layers.find((p) => p.annotations['org.opencontainers.image.title'] === alter);
        assert.ok(changed, alter);
        changed.digest = digest(`stale ${alter}`);
        save(file, manifest);
      }
    }
    return archive;
  };

  const unchanged = await rebuild(ready('same'), 'same');
  assert.deepEqual(unchanged.report.replacements, []);
  for (const title of [SUMMARY_TITLE, TIME_IDX_TITLE]) {
    const result = await rebuild(ready(title, title), title);
    assert.equal(result.report.publicationReady, false);
    assert.deepEqual(
      result.report.replacements.map((p) => p.dataset),
      ['feed'],
    );
    const [replacement] = result.report.replacements;
    assert.equal(replacement.new.pack.sha256, replacement.old[0].pack.sha256, 'record identity is unchanged');
    assert.deepEqual(replacement.new.sources, replacement.old[0].sources);
  }

  const archive = ready('late');
  const late = await segment('thc-ct', day.start, day.end, [], { quarantine: true });
  writeDir(archive, late);
  const result = await rebuild(archive, 'late', [entryOf(late)]);
  const replacement = result.report.replacements.find((p) => p.dataset === 'domains');
  assert.ok(replacement, 'the empty late input still needs a domains replacement');
  assert.equal(replacement.new.pack.sha256, replacement.old[0].pack.sha256);
  assert.equal(replacement.old[1].manifest, late.digest);
  assert.equal(result.report.publicationReady, false);
});

test('history rejects repeated flags before reading any files or roots', async () => {
  const plan = await call([
    'plan',
    '--ref',
    'latest',
    '--inventory',
    'absent-inventory.json',
    '--edges',
    'absent-edges.json',
    '--from',
    '2026-11-02',
    '--to',
    '2026-11-15',
    '--out',
    'unused',
    '--ref=other',
  ]);
  assert.equal(plan.code, 2, plan.text);
  assert.match(plan.text, /--ref is given twice/);
  const built = await call(['build', '--plan', 'absent-plan.json', '--inputs', 'one', '--out', 'unused', '--inputs', 'two']);
  assert.equal(built.code, 2, built.text);
  assert.match(built.text, /--inputs is given twice/);
});

async function auditFixture(t, { gapOverlay = false, gapDay = false, staleQuarantine = false, wrongSourceBit = false, archiveHours = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'compact-history-audit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reg = registry();
  t.after(() => reg.close());
  const archive = join(dir, 'archive');
  const inventory = join(dir, 'inventory.json');
  const edges = join(dir, 'edges.json');
  const sources = join(dir, 'sources.json');
  save(edges, []);
  save(sources, { sources: REGISTRY });
  const suspect = FEED_SUSPECT | FEED_SUSPECT_CERT;
  const row = (key, firstSeen, feedFlags = 0) => ({ key, flags: 0, firstSeen, sources: [BIT['oi-nrd']], basis: 0, confidence: 0, feedFlags });
  async function makeDay(i, keys) {
    const rows = keys.map((key, j) => row(key, secs(utc(i)) + j + 1, key.endsWith('suspect') ? suspect : 0));
    const built = await Promise.all([
      tierPack(
        'domains',
        'd',
        utc(i),
        rows.map((r) => domain(r.key, 'oi-nrd', r.firstSeen)),
        OLD,
      ),
      tierPack('feed', 'd', utc(i), rows, OLD),
    ]);
    for (const item of built) writeDir(archive, item);
    return built.map(entryOf);
  }
  function writeInventory(entries) {
    save(
      inventory,
      entries.map(({ dataset, pack }) => ({
        dataset,
        tag: pack.tag,
        repo: pack.repo,
        digest: pack.manifest,
        annotations: read(join(archive, pack.tag, 'manifest.json')).annotations,
      })),
    );
  }
  const unchanged = await makeDay(17, ['com.intervening-suspect']);
  const before = reg.seedRoot(buildRoot({ live: null, psl: PSL, now: utc(18), add: unchanged }), { latest: false });
  writeInventory(unchanged);
  const planDir = join(dir, 'plan');
  const planned = await call(['plan', '--ref', before, '--inventory', inventory, '--edges', edges, '--from', '2026-11-17', '--to', '2026-11-17', '--out', planDir]);
  assert.equal(planned.code, 0, planned.text);
  const warmup = join(dir, 'warmup');
  const built = await call(['build', '--plan', join(planDir, 'history-plan.json'), '--inputs', archive, '--sources', sources, '--run', '1', '--out', warmup]);
  assert.equal(built.code, 0, built.text);
  const equivalent = unchanged.map(({ dataset, pack: { tag } }) => {
    const actual = join(warmup, 'days', tag);
    for (const name of readdirSync(actual)) copyFileSync(join(actual, name), join(archive, tag, name));
    return entryOfOutput(actual, dataset, tag);
  });
  const late = [...(gapDay ? ['com.compacted-gap'] : []), 'com.late-suspect', 'com.moved', 'com.older', 'com.quarantined'];
  const exact = [...(await makeDay(16, [])), ...equivalent, ...(await makeDay(19, [])), ...(await makeDay(20, late))];
  if (gapDay) {
    const input = await tierPack('domains', 'd', utc(18), [domain('com.compacted-gap', 'oi-nrd', secs(utc(18)) + 1)], OLD);
    writeDir(archive, input);
    exact.push(entryOf(input));
  }
  writeInventory(exact);

  const opened = [];
  const hourPacks = [];
  for (const [i, keys] of [
    [0, ['com.hour-suspect', 'com.older']],
    [1, ['com.quarantined']],
    [2, ['com.unread']],
    [3, ['com.future']],
    [4, ['com.unread-last']],
  ]) {
    const start = `2026-11-21T0${i}:00:00Z`;
    const rows = keys.map((key, j) => row(key, secs(start) + j + 1, FEED_PROVISIONAL | (key.endsWith('suspect') ? suspect : 0)));
    const hour = await tierPack('feed', 'h', start, rows, OLD);
    if (archiveHours && i !== 2 && i !== 4) writeDir(archive, hour);
    hourPacks.push(hour);
    opened.push(entryOf(hour));
  }
  const gaps = { 'oi-nrd': ['2026-11-18'], 'thc-ct': ['2026-11-18'] };
  const initialRoot = buildRoot({ live: null, psl: PSL, now: utc(22), gaps, add: [...exact, ...opened] });
  const initial = reg.seedRoot(initialRoot, { latest: false });
  const quarantineDay = gapOverlay ? 18 : 19;
  const overlays = await Promise.all([
    segment('isc-new', utc(15), utc(16), [domain('com.older', 'isc-new', dayNo('2026-11-15'))]),
    segment('thc-ct', utc(16), utc(17), [domain('com.moved', wrongSourceBit ? 'isc-new' : 'thc-ct', dayNo('2026-11-16'))]),
    segment('thc-ct', utc(quarantineDay), utc(quarantineDay + 1), [domain('com.quarantined', 'thc-ct', dayNo(utc(quarantineDay).slice(0, 10)))], { quarantine: true }),
    segment('oi-nrd', '2026-11-21T00:00:00Z', '2026-11-21T05:00:00Z', [domain('com.future', 'oi-nrd', secs('2026-11-21T03:00:01Z'))]),
  ]);
  for (const item of overlays) writeDir(archive, item);
  const admitted = overlays.map(entryOf);
  if (staleQuarantine) delete admitted[2].pack.quarantine;
  const root = buildRoot({
    live: { root: initialRoot, digest: initial },
    psl: PSL,
    now: '2026-11-22T01:00:00Z',
    add: admitted,
  });
  const ref = reg.seedRoot(root);
  const args = ['audit', '--ref', ref, '--inventory', inventory, '--edges', edges, '--inputs', archive, '--sources', sources, '--run', '2'];
  return { dir, archive, reg, root, ref, args, opened, hourPacks, suspect, sources, admitted };
}

function remoteHours(f, hours = f.hourPacks) {
  for (const pack of hours) {
    f.reg.w.manifests.set(`feed:${pack.digest}`, pack.text);
    for (const [digest, bytes] of blobsOf(pack)) {
      f.reg.bytes.set(digest, bytes);
      f.reg.w.blobs.set(`feed@${digest}`, true);
    }
  }
}

function collectHoursArgs(f, { root = f.root, ref = f.ref, out = f.archive } = {}) {
  const rootFile = join(f.dir, 'pinned-root.json');
  writeFileSync(rootFile, layerBytes(root));
  return ['collect-hours', '--ref', ref, '--root', rootFile, '--out', out];
}

function rewrittenHour(original, { layers = original.json.layers, annotations = original.json.annotations, time = original.time } = {}) {
  const json = { ...original.json, layers, annotations };
  const text = JSON.stringify(json);
  return { ...original, json, text, digest: digest(text), time };
}

function recordReads(f) {
  const requests = [];
  const intercept = f.reg.w.intercept;
  f.reg.w.intercept = (url, init) => {
    requests.push(url);
    return intercept(url, init);
  };
  return requests;
}

test('collect-hours preflight reads only pinned metadata and collection furnishes the audit retractions', async (t) => {
  const f = await auditFixture(t, { archiveHours: false });
  const previous = structuredClone(f.root);
  const old = f.hourPacks[2];
  const legacyAnnotations = { ...old.json.annotations };
  delete legacyAnnotations[VERIFY_ANNOTATIONS.precision];
  const keyOnly = rewrittenHour(old, {
    layers: old.json.layers.filter((layer) => !layer.annotations['org.opencontainers.image.title'].startsWith('time.')),
    annotations: legacyAnnotations,
    time: null,
  });
  previous.datasets.feed = previous.datasets.feed.map((pack) => (pack.manifest === old.digest ? entryOf(keyOnly).pack : pack));
  const before = f.reg.seedRoot(previous, { latest: false });
  const later = await tierPack('feed', 'h', utc(22), [], OLD);
  const root = buildRoot({
    live: { root: previous, digest: before },
    now: utc(23),
    psl: PSL,
    add: [entryOf(later)],
    gaps: { ...previous.gaps, 'oi-nrd': ['2026-11-18', '2026-11-21'] },
  });
  const ref = f.reg.seedRoot(root);
  const hours = f.hourPacks.map((pack) => (pack === old ? keyOnly : pack));
  remoteHours(f, hours);
  const requests = recordReads(f);
  const args = [...collectHoursArgs(f, { root, ref }), '--sources', f.sources];
  const previewDir = join(f.dir, 'missing-preview');
  const preflight = await call([...collectHoursArgs(f, { root, ref, out: previewDir }), '--preflight']);
  assert.equal(preflight.code, 0, preflight.text);
  const preview = JSON.parse(preflight.text);
  assert.deepEqual(preview.root, { digest: ref, seq: root.root_seq });
  assert.equal(preview.day, '2026-11-21');
  assert.deepEqual(
    preview.hours,
    hours.map(({ tag, digest }) => ({ tag, digest })),
  );
  assert.deepEqual(preview.deferred, [{ tag: later.tag, digest: later.digest, reason: 'needs intervening exact day evidence' }]);
  assert.equal(preview.manifestReads, hours.length);
  assert.equal(preview.installed, 0);
  assert.ok(preview.missingBlobBytes > 0);
  assert.equal(requests.filter((url) => url.includes('/manifests/')).length, 1 + hours.length);
  assert.ok(requests.filter((url) => url.includes('/manifests/')).every((url) => decodeURIComponent(url).includes('/manifests/sha256:')));
  assert.ok(requests.every((url) => !url.includes('/blobs/') && !url.startsWith(`${BLOB_HOST}/`)));
  assert.equal(existsSync(previewDir), false);
  assert.ok(hours.every(({ tag }) => !existsSync(join(f.archive, tag))));

  const collected = await call(args);
  assert.equal(collected.code, 0, collected.text);
  const report = JSON.parse(collected.text);
  assert.equal(report.sourceRegistry.digest, digest(readFileSync(f.sources)));
  assert.equal(report.installed, preview.files);
  assert.equal(report.bytes, preview.bytes);
  assert.ok(requests.some((url) => url.startsWith(`${BLOB_HOST}/`)));
  for (const hour of hours) {
    const dir = join(f.archive, hour.tag);
    assert.equal(readFileSync(join(dir, 'manifest.json'), 'utf8'), hour.text);
    assert.equal(existsSync(join(dir, TIME_IDX_TITLE)), hour.time !== null);
  }
  const reused = await call(args);
  assert.equal(reused.code, 0, reused.text);
  assert.equal(JSON.parse(reused.text).missingRanges, 0);
  assert.equal(JSON.parse(reused.text).reused, preview.files);

  const audit = [...f.args];
  audit[audit.indexOf('--ref') + 1] = ref;
  const out = join(f.dir, 'collected-audit');
  const result = await call([...audit, '--out', out]);
  assert.equal(result.code, 0, result.text);
  const replayed = read(join(out, 'history-audit.json'));
  const provisional = replayed.feed.filter(({ pack }) => pack.tier === 'h');
  assert.deepEqual(
    provisional.map(({ disposition }) => disposition),
    ['recomputed', 'retracted', 'equivalent', 'equivalent', 'equivalent', 'awaiting'],
  );
  assert.equal(provisional[2].timeCompared, false);
  const keys = await readRows(provisional[0].candidate.dir, 'key', FEED_CODEC);
  assert.deepEqual(keys, await readRows(provisional[0].candidate.dir, 'time', FEED_TIME_CODEC));
  assert.equal(keys[0].feedFlags, FEED_PROVISIONAL | f.suspect);
  assert.deepEqual(await readRows(provisional[1].candidate.dir, 'key', FEED_CODEC), []);
  assert.equal(replayed.publicationReady, false);
  assert.deepEqual(f.reg.calls, []);
});

test('collect-hours refuses mutable, altered and ambiguous root inputs before requesting hour manifests', async (t) => {
  const f = await auditFixture(t, { archiveHours: false });
  const out = join(f.dir, 'untouched');
  const requests = recordReads(f);
  const mutable = await call(collectHoursArgs(f, { ref: 'latest', out }));
  assert.equal(mutable.code, 2, mutable.text);
  assert.match(mutable.text, /immutable root digest/);
  assert.deepEqual(requests, []);

  const mismatched = structuredClone(f.root);
  mismatched.psl = 'c'.repeat(64);
  const badJson = await call(collectHoursArgs(f, { root: mismatched, out }));
  assert.equal(badJson.code, 1, badJson.text);
  assert.match(badJson.text, /local root.json does not match the pinned layer descriptor/);
  assert.ok(requests.every((url) => !url.includes('/feed/manifests/') && !url.includes('/blobs/')));
  const trueManifest = f.reg.w.manifests.get(`root:${f.ref}`);
  f.reg.w.manifests.set(`root:${f.ref}`, `${trueManifest}\n`);
  const badRootManifest = await call(collectHoursArgs(f, { out }));
  assert.equal(badRootManifest.code, 1, badRootManifest.text);
  assert.match(badRootManifest.text, /digest|hash/);
  f.reg.w.manifests.set(`root:${f.ref}`, trueManifest);
  const falseResponse = await call([...collectHoursArgs(f, { out }), '--preflight'], {
    async getManifest(_repo, requested) {
      if (requested === f.ref) return { bytes: Buffer.from(`${trueManifest}\n`), digest: f.ref, json: JSON.parse(trueManifest) };
      const hour = f.hourPacks.find(({ digest }) => digest === requested);
      assert.notEqual(hour, undefined);
      return { bytes: Buffer.from(hour.text) };
    },
  });
  assert.equal(falseResponse.code, 1, falseResponse.text);
  assert.match(falseResponse.text, /manifest bytes read as sha256:/);

  const ambiguous = structuredClone(f.root);
  const hours = ambiguous.datasets.feed.filter(({ tier }) => tier === 'h');
  hours[1].manifest = hours[0].manifest;
  const ref = f.reg.seedRoot(ambiguous, { latest: false });
  const duplicate = await call(collectHoursArgs(f, { root: ambiguous, ref, out }));
  assert.equal(duplicate.code, 1, duplicate.text);
  assert.match(duplicate.text, /repeats a feed manifest digest|manifest .* names too/);

  const interleaved = await tierPack('feed', 'h', utc(17), [], OLD);
  const add = Object.entries(f.root.datasets).flatMap(([dataset, packs]) => packs.filter(({ tag }) => tag !== 'feed-d-20261117').map((pack) => ({ dataset, pack })));
  const conflict = buildRoot({
    live: null,
    now: utc(23),
    psl: PSL,
    add: [...add, entryOf(interleaved)],
    gaps: { ...f.root.gaps, 'oi-nrd': ['2026-11-17', '2026-11-18'] },
  });
  const conflictRef = f.reg.seedRoot(conflict, { latest: false });
  const wrongOrder = await call(collectHoursArgs(f, { root: conflict, ref: conflictRef, out }));
  assert.equal(wrongOrder.code, 1, wrongOrder.text);
  assert.match(wrongOrder.text, /only exact feed spans followed by provisional hours/);
  assert.equal(existsSync(out), false);
  assert.ok(requests.every((url) => !url.includes('/feed/manifests/') && !url.includes('/blobs/')));
});

test('collect-hours preflight rejects directory aliases and reordered or tampered manifests without range reads', async (t) => {
  const f = await auditFixture(t, { archiveHours: false });
  remoteHours(f);
  const [hour] = f.hourPacks;
  const requests = recordReads(f);
  const redirected = join(f.dir, 'redirected');
  mkdirSync(redirected);
  symlinkSync(redirected, join(f.archive, hour.tag), 'junction');
  const path = await call([...collectHoursArgs(f), '--preflight']);
  assert.equal(path.code, 1, path.text);
  assert.match(path.text, /archive path must be a real directory/);
  assert.deepEqual(readdirSync(redirected), []);

  const layers = [...hour.json.layers];
  [layers[0], layers[1]] = [layers[1], layers[0]];
  const reordered = rewrittenHour(hour, { layers });
  const root = structuredClone(f.root);
  root.datasets.feed = root.datasets.feed.map((pack) => (pack.manifest === hour.digest ? entryOf(reordered).pack : pack));
  const ref = f.reg.seedRoot(root, { latest: false });
  remoteHours(f, [reordered]);
  const out = join(f.dir, 'bad-order');
  const layout = await call([...collectHoursArgs(f, { root, ref, out }), '--preflight']);
  assert.equal(layout.code, 1, layout.text);
  assert.match(layout.text, /unexpected layers or copy order/);
  assert.equal(existsSync(out), false);

  f.reg.w.manifests.set(`feed:${hour.digest}`, `${hour.text}\n`);
  const tampered = await call([...collectHoursArgs(f, { out }), '--preflight']);
  assert.equal(tampered.code, 1, tampered.text);
  assert.match(tampered.text, /digest|hash/);
  assert.equal(existsSync(out), false);
  assert.ok(requests.every((url) => !url.includes('/blobs/') && !url.startsWith(`${BLOB_HOST}/`)));
});

test('collect-hours leaves an invalid range or SHA-256 off disk and retries the immutable hour', async (t) => {
  const f = await auditFixture(t, { archiveHours: false });
  remoteHours(f);
  const [{ pack }] = f.opened;
  const desc = pack.idx;
  const right = f.reg.bytes.get(desc.digest);
  const output = join(f.archive, pack.tag, IDX_TITLE);
  const args = collectHoursArgs(f);

  f.reg.bytes.set(desc.digest, right.slice(0, -1));
  const short = await call(args);
  assert.equal(short.code, 1, short.text);
  assert.match(short.text, /range|length|partial/i);
  assert.equal(existsSync(output), false);

  const wrong = right.slice();
  wrong[wrong.length - 1] ^= 1;
  f.reg.bytes.set(desc.digest, wrong);
  const digestFailure = await call(args);
  assert.equal(digestFailure.code, 1, digestFailure.text);
  assert.match(digestFailure.text, /expected .*read .*sha256/);
  assert.equal(existsSync(output), false);

  f.reg.bytes.set(desc.digest, right);
  const retry = await call(args);
  assert.equal(retry.code, 0, retry.text);
  assert.deepEqual(readFileSync(output), Buffer.from(right));
  assert.equal(JSON.parse(retry.text).packs, f.hourPacks.length);
});

test('collect-hours rejects wrong key and time MIME types, annotations and declared precision before any archive install', async (t) => {
  const f = await auditFixture(t, { archiveHours: false });
  const old = f.hourPacks.at(-1);
  const reads = recordReads(f);
  remoteHours(f);
  const badMedia = (name) => old.json.layers.map((layer) => (layer.annotations['org.opencontainers.image.title'] === name ? { ...layer, mediaType: 'text/plain' } : layer));
  const variants = [
    ['key-media', { layers: badMedia(IDX_TITLE) }, /idx: provisional copy layer requires media type application\/octet-stream/],
    ['time-media', { layers: badMedia(TIME_IDX_TITLE) }, /time.idx: provisional copy layer requires media type application\/octet-stream/],
    ['annotation', { annotations: { ...old.json.annotations, 'dev.pkgforge.domains.unrecognized': 'witness' } }, /manifest annotations outside the ordinary hourly writer/],
    ['precision', { annotations: { ...old.json.annotations, [VERIFY_ANNOTATIONS.precision]: 'day' } }, /precision outside the ordinary hourly writer/],
  ];
  for (const [label, changes, diagnostic] of variants) {
    const next = rewrittenHour(old, changes);
    remoteHours(f, [next]);
    const root = structuredClone(f.root);
    root.datasets.feed = root.datasets.feed.map((pack) => (pack.manifest === old.digest ? entryOf(next).pack : pack));
    const ref = f.reg.seedRoot(root, { latest: false });
    const out = join(f.dir, label);
    for (const mode of [[], ['--preflight']]) {
      const result = await call([...collectHoursArgs(f, { root, ref, out }), ...mode]);
      assert.equal(result.code, 1, result.text);
      assert.match(result.text, diagnostic);
      assert.equal(existsSync(out), false);
    }
  }
  assert.ok(reads.every((url) => !url.includes('/blobs/') && !url.startsWith(`${BLOB_HOST}/`)));
});

test('collect-hours rejects a pinned day-precision source before requesting provisional manifests', async (t) => {
  const f = await auditFixture(t, { archiveHours: false });
  const old = f.opened.at(-1).pack;
  const next = await tierPack('feed', 'h', old.span.start, [], { ...OLD, sources: ['thc-ct'] });
  const add = Object.entries(f.root.datasets).flatMap(([dataset, packs]) => packs.filter((pack) => pack.manifest !== old.manifest).map((pack) => ({ dataset, pack })));
  const root = buildRoot({ live: null, now: utc(23), psl: PSL, add: [...add, entryOf(next)], gaps: f.root.gaps });
  const ref = f.reg.seedRoot(root, { latest: false });
  const reads = recordReads(f);
  const out = join(f.dir, 'day-source');
  const result = await call([...collectHoursArgs(f, { root, ref, out }), '--preflight']);
  assert.equal(result.code, 1, result.text);
  assert.match(result.text, /provisional sources require second precision/);
  assert.equal(reads.filter((url) => url.includes('/manifests/')).length, 1);
  assert.equal(existsSync(out), false);
});

test('collect-hours refuses an archive whose missing leaf is below an existing aliased ancestor', async (t) => {
  const f = await auditFixture(t);
  remoteHours(f);
  const target = join(f.dir, 'target');
  const alias = join(f.dir, 'alias');
  mkdirSync(target);
  symlinkSync(target, alias, 'junction');
  const out = join(alias, 'nested', 'absent');
  const reads = recordReads(f);
  for (const mode of [[], ['--preflight']]) {
    const result = await call([...collectHoursArgs(f, { out }), ...mode]);
    assert.equal(result.code, 1, result.text);
    assert.match(result.text, /alias: archive path must be a real directory/);
    assert.deepEqual(reads, []);
    assert.deepEqual(readdirSync(target), []);
  }
});

test('collect-hours rechecks output ancestry before creating the archive directories', async (t) => {
  const f = await auditFixture(t, { archiveHours: false });
  remoteHours(f);
  const last = f.hourPacks.at(-1);
  const target = join(f.dir, 'creation-target');
  const late = join(f.dir, 'creation-alias');
  const out = join(late, 'nested');
  mkdirSync(target);
  const reads = recordReads(f);
  const intercept = f.reg.w.intercept;
  f.reg.w.intercept = (url, init) => {
    if (decodeURIComponent(url).endsWith(`/manifests/${last.digest}`) && !existsSync(late)) symlinkSync(target, late, 'junction');
    return intercept(url, init);
  };
  const result = await call(collectHoursArgs(f, { out }));
  assert.equal(result.code, 1, result.text);
  assert.match(result.text, /creation-alias: archive path must be a real directory/);
  assert.ok(reads.every((url) => !url.includes('/blobs/') && !url.startsWith(`${BLOB_HOST}/`)));
  assert.deepEqual(readdirSync(target), []);
});

test('full feed audit follows the pinned corpus through an unchanged day, a named gap, and every provisional hour', async (t) => {
  const f = await auditFixture(t);
  const out = join(f.dir, 'audit');
  const latest = f.reg.w.manifests.get('root:latest');
  const result = await call([...f.args, '--out', out]);
  assert.equal(result.code, 0, result.text);
  const report = read(join(out, 'history-audit.json'));
  assert.deepEqual(
    report.feed.map(({ pack }) => pack.manifest),
    f.root.datasets.feed.map((pack) => pack.manifest),
  );
  assert.deepEqual(
    report.feed.map(({ disposition }) => disposition),
    ['replaced', 'equivalent', 'replaced', 'replaced', 'recomputed', 'retracted', 'awaiting', 'equivalent', 'awaiting'],
  );
  assert.deepEqual(report.gaps, [{ date: '2026-11-18', sources: ['oi-nrd', 'thc-ct'], domains: [] }]);
  assert.equal(report.sourceRegistry.digest, digest(readFileSync(f.sources)));
  assert.equal(report.sourceRegistry.bitMap, digest(readFileSync(new URL('../../config/source-bits.json', import.meta.url))));
  assert.equal(report.sourceRegistry.repository, digest(readFileSync(new URL('../../config/sources.json', import.meta.url))));
  assert.equal(report.lastFeed.manifest, f.opened.at(-1).pack.manifest);
  assert.equal(report.lastCheckedFeed.manifest, f.opened[3].pack.manifest);
  assert.equal(report.completeExactReplay, true);
  assert.ok(report.feed.slice(0, 4).every(({ archiveEvidence }) => archiveEvidence === 'manifest-and-key-index'));
  assert.equal(report.fullHourReconciliation, false);
  assert.equal(report.publicationReady, false);
  assert.deepEqual(f.reg.calls, []);
  assert.equal(f.reg.w.manifests.get('root:latest'), latest);

  const changes = readFileSync(join(out, 'changes.ndjson'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    changes.map(({ date, kind, key }) => [date, kind, key]),
    [
      ['2026-11-16', 'added', 'com.moved'],
      ['2026-11-20', 'removed', 'com.moved'],
      ['2026-11-20', 'removed', 'com.older'],
      ['2026-11-20', 'removed', 'com.quarantined'],
    ],
  );
  const exact = await readRows(report.feed[3].candidate.dir, 'key', FEED_CODEC);
  const time = await readRows(report.feed[3].candidate.dir, 'time', timeCodecFor('feed', 'd'));
  assert.deepEqual(exact, time);
  assert.equal(exact[0].key, 'com.late-suspect');
  assert.equal(exact[0].feedFlags, f.suspect);
  const summary = read(join(report.feed[3].candidate.dir, SUMMARY_TITLE));
  assert.equal(summary.rows, 1);
  assert.deepEqual(summary.suffixes.com, { new_registrable: 1, suspect: 1, by_source: { 'oi-nrd': 1 } });
  const [partial, retracted] = report.feed.slice(4, 6);
  const keyRows = await readRows(partial.candidate.dir, 'key', FEED_CODEC);
  const timeRows = await readRows(partial.candidate.dir, 'time', FEED_TIME_CODEC);
  assert.deepEqual(keyRows, timeRows);
  assert.deepEqual(
    keyRows.map(({ key, firstSeen, feedFlags, sources }) => [key, firstSeen, feedFlags, sources]),
    [['com.hour-suspect', secs('2026-11-21T00:00:01Z'), FEED_PROVISIONAL | f.suspect, [BIT['oi-nrd']]]],
  );
  assert.equal(retracted.candidate.pack.count, 0);
  assert.deepEqual(await readRows(retracted.candidate.dir, 'key', FEED_CODEC), []);
  assert.deepEqual(await readRows(retracted.candidate.dir, 'time', FEED_TIME_CODEC), []);
});

test('full feed audit refuses damage in a pinned later hour even after an unchanged exact day', async (t) => {
  const f = await auditFixture(t);
  const timeIndex = join(f.archive, f.opened[3].pack.tag, TIME_IDX_TITLE);
  const broken = readFileSync(timeIndex);
  broken[broken.length - 1] ^= 1;
  writeFileSync(timeIndex, broken);
  const out = join(f.dir, 'damaged');
  const result = await call([...f.args, '--out', out]);
  assert.equal(result.code, 1, result.text);
  assert.match(result.text, /feed-h-2026112103: archive layer time.idx does not match its manifest/);
  assert.equal(existsSync(join(out, 'history-audit.json')), false);
});

test('full feed audit leaves missing original weekly manifests unsettled even when local replacements exist', async (t) => {
  const f = await fixture(t);
  const output = join(f.dir, 'audit');
  const ref = f.planArgs[f.planArgs.indexOf('--ref') + 1];
  const sources = f.buildArgs[f.buildArgs.indexOf('--sources') + 1];
  const result = await call(['audit', '--ref', ref, '--inventory', f.inventoryPath, '--edges', f.edgePath, '--inputs', f.inputDir, '--sources', sources, '--run', '1', '--out', output]);
  assert.equal(result.code, 0, result.text);
  const report = read(join(output, 'history-audit.json'));
  assert.deepEqual(
    report.feed.map(({ disposition }) => disposition),
    ['awaiting', 'awaiting', 'awaiting'],
  );
  assert.equal(report.feed[0].reason, 'missing original exact pack manifest');
  assert.ok(report.feed[0].candidate);
  assert.equal(report.feed[0].archiveEvidence, 'missing-manifest');
  assert.equal(report.lastCheckedFeed, null);
  assert.equal(Object.keys(report.evidence).length, 4);
  assert.equal(report.completeExactReplay, false);
  assert.equal(report.publicationReady, false);
});

test('full feed audit labels old compacted targets checked by manifest without index or part bodies', async (t) => {
  const f = await fixture(t, { weekManifests: true });
  const output = join(f.dir, 'manifest-audit');
  const ref = f.planArgs[f.planArgs.indexOf('--ref') + 1];
  const sources = f.buildArgs[f.buildArgs.indexOf('--sources') + 1];
  const result = await call(['audit', '--ref', ref, '--inventory', f.inventoryPath, '--edges', f.edgePath, '--inputs', f.inputDir, '--sources', sources, '--run', '1', '--out', output]);
  assert.equal(result.code, 0, result.text);
  const report = read(join(output, 'history-audit.json'));
  const weeks = report.feed.filter(({ pack }) => pack.tier === 'w');
  assert.equal(weeks.length, 2);
  for (const { pack, archiveEvidence, disposition } of weeks) {
    assert.equal(archiveEvidence, 'manifest-only');
    assert.equal(disposition, 'replaced');
    assert.deepEqual(readdirSync(join(f.inputDir, pack.tag)), ['manifest.json']);
  }
  assert.equal(report.publicationReady, false);
});

test('a named feed gap carries verified domains observations into later membership without building a feed day', async (t) => {
  const f = await auditFixture(t, { gapOverlay: true, gapDay: true });
  const out = join(f.dir, 'gap');
  const result = await call([...f.args, '--out', out]);
  assert.equal(result.code, 0, result.text);
  const report = read(join(out, 'history-audit.json'));
  const gap = report.gaps[0];
  assert.equal(gap.date, '2026-11-18');
  assert.deepEqual(
    gap.domains.map(({ manifest }) => manifest),
    [f.root.datasets.domains.find(({ tag }) => tag === 'domains-d-20261118').manifest, f.admitted[2].pack.manifest],
  );
  assert.equal(
    report.reconciled.some(({ date }) => date === gap.date),
    false,
  );
  assert.equal(existsSync(join(out, 'days', 'feed-d-20261118')), false);
  assert.ok(report.exactReplacements.every(({ old }) => old.every(({ manifest }) => !gap.domains.some((input) => input.manifest === manifest))));
  const exact = await readRows(report.feed[3].candidate.dir, 'key', FEED_CODEC);
  assert.deepEqual(
    exact.map(({ key }) => key),
    ['com.late-suspect'],
  );
  assert.equal(report.feed[5].disposition, 'retracted');
  assert.equal(report.publicationReady, false);
});

test('audit rejects a quarantine disagreement between the root and the immutable archive before using the rows', async (t) => {
  const f = await auditFixture(t, { staleQuarantine: true });
  const out = join(f.dir, 'quarantine');
  const result = await call([...f.args, '--out', out]);
  assert.equal(result.code, 1, result.text);
  assert.match(result.text, /immutable manifest disagrees with the planned pack/);
  assert.equal(existsSync(join(out, 'days', 'feed-d-20261119')), false);
  assert.equal(existsSync(join(out, 'history-audit.json')), false);
});

test('direct build rejects contradictory archive source, span, PSL and quarantine facts in a rehashed plan', async (t) => {
  const f = await fixture(t);
  const planned = await call(f.planArgs);
  assert.equal(planned.code, 0, planned.text);
  const path = join(f.planDir, 'history-plan.json');
  const original = read(path);
  for (const [name, alter] of [
    [
      'source',
      (input) => {
        input.sources = ['isc-new'];
      },
    ],
    [
      'span',
      (input) => {
        input.span.start = input.span.start.replace('00:00:00', '01:00:00');
      },
    ],
    [
      'psl',
      (input) => {
        input.psl = 'c'.repeat(64);
      },
    ],
    [
      'quarantine',
      (input) => {
        delete input.quarantine;
      },
    ],
  ]) {
    const saved = structuredClone(original);
    const input = saved.plan.replay[2].domains.find((pack) => pack.quarantine);
    alter(input);
    saved.id = digest(JSON.stringify(saved.plan));
    save(path, saved);
    const out = join(f.dir, `false-${name}`);
    const result = await call(f.buildArgs.slice(0, -1).concat(out));
    assert.equal(result.code, 1, result.text);
    assert.match(result.text, /immutable manifest disagrees with the planned pack|replay inputs do not share a PSL/);
    assert.equal(existsSync(join(out, 'history-build.json')), false);
  }
});

test('audit rejects an expected time descriptor that differs from the archived carry manifest', async (t) => {
  const f = await auditFixture(t);
  const falseRoot = structuredClone(f.root);
  const carry = falseRoot.datasets.feed.find((pack) => pack.tag === 'feed-d-20261120');
  carry.time.idx.digest = digest('inconsistent root time index');
  const ref = f.reg.seedRoot(falseRoot, { latest: false });
  const args = [...f.args];
  args[args.indexOf('--ref') + 1] = ref;
  const out = join(f.dir, 'time-conflict');
  const result = await call([...args, '--out', out]);
  assert.equal(result.code, 1, result.text);
  assert.match(result.text, /feed-d-20261120\/time.idx: expected /);
  assert.equal(existsSync(join(out, 'history-audit.json')), false);
});

test('audit rejects contradictory pinned exact index bounds even when the archive hashes agree', async (t) => {
  const f = await auditFixture(t);
  const falseRoot = structuredClone(f.root);
  const carry = falseRoot.datasets.feed.find((pack) => pack.tag === 'feed-d-20261120');
  carry.key_min = 'com.fake-smaller-key';
  const ref = f.reg.seedRoot(falseRoot, { latest: false });
  const args = [...f.args];
  args[args.indexOf('--ref') + 1] = ref;
  const out = join(f.dir, 'head-conflict');
  const result = await call([...args, '--out', out]);
  assert.equal(result.code, 1, result.text);
  assert.match(result.text, /feed-d-20261120: archive index head idx differs from the planned pack's dataset, count, bounds or part sizes/);
  assert.equal(existsSync(join(out, 'days', 'feed-d-20261120')), false);
  assert.equal(existsSync(join(out, 'history-audit.json')), false);
});

test('audit rejects stable bit substitutions and out-of-scope source bits in immutable replay rows', async (t) => {
  const f = await auditFixture(t, { wrongSourceBit: true });
  const badRow = join(f.dir, 'wrong-row');
  const row = await call([...f.args, '--out', badRow]);
  assert.equal(row.code, 1, row.text);
  assert.match(row.text, /a decoded row has a source bit outside its immutable manifest scope/);
  assert.equal(existsSync(join(badRow, 'history-audit.json')), false);

  const swapped = REGISTRY.map((row) => (row.id === 'thc-ct' ? { ...row, bit: BIT['isc-new'] } : row.id === 'isc-new' ? { ...row, bit: BIT['thc-ct'] } : row));
  save(f.sources, { sources: swapped });
  const badRegistry = join(f.dir, 'wrong-registry');
  const registry = await call([...f.args, '--out', badRegistry]);
  assert.equal(registry.code, 1, registry.text);
  assert.match(registry.text, /thc-ct: local registry bit 8 differs from the repository assignment 0/);
  assert.equal(existsSync(badRegistry), false);

  save(f.sources, { sources: REGISTRY.map((row) => (row.id === 'oi-nrd' ? { ...row, precision: 'day' } : row)) });
  const precision = await call([...f.args, '--out', badRegistry]);
  assert.equal(precision.code, 1, precision.text);
  assert.match(precision.text, /oi-nrd: local registry precision differs from the repository definition/);
  assert.equal(existsSync(badRegistry), false);
});
