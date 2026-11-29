import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { dayOf } from '@domains/compact';
import { parse } from 'yaml';
import { digestOf, pack } from '../../packages/root/test/helpers.ts';
import { pinnedDay, repairAction } from './repair-ledger.mjs';

const day = dayOf('2026-11-28');
const older = dayOf('2026-11-27');
const newer = dayOf('2026-11-29');
const basis = digestOf('test basis');
const filter = (d, crc = 12) => ({ asOf: d.t1, crc });
const delta = (d, crc = 12) => ({ filterAsOf: d.t1, filterCrc: crc });
const state = (f, d, annotation = basis, crc = 12, recordedTag = d.filterTag) => repairAction(day, basis, f.filterTag, filter(f), delta(d, crc), annotation, recordedTag);

test('recovery builds from an older paired ledger, resumes a bound same-day filter, and keeps a complete pair', () => {
  assert.equal(state(older, older), 'build');
  assert.equal(state(day, older), 'move');
  assert.equal(state(day, day), 'complete');
  assert.throws(() => state(day, older, digestOf('stale basis')), /without a matching ledger basis/);
  assert.throws(() => state(day, day, basis, 99), /equal or newer different filter/);
});

test('a verified newer ledger supersedes recovery and a mismatched pair is refused', () => {
  assert.equal(state(newer, newer), 'superseded');
  assert.throws(() => state(newer, day), /newer than .* but has no matching live delta/);
  assert.throws(() => state(day, newer), /equal or newer different filter/);
  assert.throws(() => state(older, older, basis, 99), /do not pair/);
  assert.throws(() => state(newer, newer, basis, 12, day.filterTag), /disagrees with its stored tag/);
});

test('repair requires the exact admitted day pair and its basis disregards later days', () => {
  const domains = pack('domains', 'd', day.start).pack;
  const feed = pack('feed', 'd', day.start).pack;
  const later = pack('domains', 'd', day.end).pack;
  const prior = pack('domains', 'd', older.start).pack;
  const late = pack('domains', 'seg', day.start, { sources: ['isc-new'] }).pack;
  const check = (domainsEntries, feedEntries = [feed]) => pinnedDay({ datasets: { domains: domainsEntries, feed: feedEntries } }, day, domains.manifest, feed.manifest);
  assert.equal(check([prior, domains]), check([prior, domains, later]));
  assert.notEqual(check([prior, domains]), check([domains]));
  assert.throws(() => check([domains], []), /pinned domains and feed manifests/);
  assert.throws(() => check([domains], [{ ...feed, manifest: digestOf('wrong') }]), /pinned domains and feed manifests/);
  assert.throws(() => check([domains, late]), /unapplied segment/);
});

test('the two job repair builds anonymously and only publishes a verified filter and delta in root-writer', () => {
  const wf = parse(readFileSync(new URL('../../.github/workflows/compact-ledger-repair.yml', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(wf.on), ['workflow_dispatch']);
  const { build, push: publish } = wf.jobs;
  const main = "github.ref == 'refs/heads/main'";
  assert.equal(build.if, main);
  assert.match(publish.if, new RegExp(main));
  assert.equal(build.concurrency, undefined);
  assert.deepEqual(build.permissions, { contents: 'read' });
  assert.deepEqual(publish.concurrency, { group: 'root-writer', queue: 'max', 'cancel-in-progress': false });
  const names = publish.steps.map((step) => step.name);
  const gate = names.indexOf('Recheck the live pair and state under root-writer');
  const push = names.indexOf('Publish the rebuilt filter');
  const read = names.indexOf('Read the published filter back anonymously');
  const move = names.indexOf('Rebase and move the live delta');
  assert.ok(gate < push && push < read && read < move);
  assert.equal(publish.steps[push].if, "steps.guard.outputs.action == 'build'");
  assert.ok(publish.steps[move].if.includes("steps.guard.outputs.action == 'move'"));
  assert.deepEqual(
    publish.steps.filter((s) => s.env?.REGISTRY_TOKEN).map((s) => s.name),
    [names[push], names[move]],
  );
});
