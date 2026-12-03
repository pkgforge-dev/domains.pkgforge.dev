import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NAMESPACE, rootTag } from '@domains/ghcr';
import { buildRoot, checkForward, validateRoot } from '@domains/root';
import { pack } from '../../packages/root/test/helpers.ts';
import { anonymousReader } from '../ghcr/check-public.mjs';
import { monthlyArchiveManifest, monthlyChunkManifest } from '../rdns/archive.mjs';
import { monthlyLayer } from '../rdns/chunks.mjs';
import { CONTENT_ORIGIN, RESOLVE_BASE } from '../rdns/monthly.mjs';
import { depsFor, PSL_LIVE, registry, sha } from './fixture.mjs';
import { LAYER_MAX_BYTES, readRoot } from './lib.mjs';
import { EXIT, main, parsePromoteArgs } from './promote.mjs';
import { rdnsEvidence } from './rdns.mjs';
import { main as rollback } from './rollback.mjs';

const tag = 'thc-rdns.202608';
const manifest = 'sha256:bd705bd81eac2b2c66e97e351ccd4cab63e36e17defbb7d0fd7f79907eee4219';
const pin = `${tag}@${manifest}`;
const t1 = '2026-12-03T08:00:00Z';
const t2 = '2026-12-03T08:01:00Z';
const t3 = '2026-12-03T08:02:00Z';
const t4 = '2026-12-03T08:03:00Z';
const t5 = '2026-12-03T08:04:00Z';
const digestOf = (reg) => sha(reg.w.manifests.get('root:latest'));
const added = (expectedRoot, add = pin) => ['--add-rdns', add, '--expect-root', expectedRoot];
const writes = (reg) => reg.calls.filter((call) => ['copy', 'push', 'tag'].includes(call.verb));
const rootAt = (tagRef) => readRoot(anonymousReader(), tagRef);

async function withRegistry(fn) {
  const reg = registry();
  try {
    await fn(reg);
    assert.deepEqual(reg.w.unusedBodies(), []);
  } finally {
    reg.close();
  }
}

function seedArchive(reg) {
  const { path, lastModified, etag, records, readback } = rdnsEvidence({ tag, manifest });
  const { archive, chunks, planSha256 } = readback;
  const parts = chunks.map((chunk) => ({ size: chunk.bytes, sha256: chunk.sha256 }));
  const plan = {
    source: { url: `${RESOLVE_BASE}${path}?download=true`, contentOrigin: CONTENT_ORIGIN, lastModified, etag },
    archive,
    csv: { records },
    chunks: parts,
  };
  const seed = (tagRef, expected, observed) => {
    assert.equal(observed.digest, expected);
    const text = observed.bytes.toString();
    reg.w.manifests.set(`obs:${tagRef}`, text);
    reg.w.manifests.set(`obs:${expected}`, text);
  };
  seed(tag, manifest, monthlyArchiveManifest(plan, planSha256));
  for (const [index, chunk] of chunks.entries()) seed(chunk.tag, chunk.manifestDigest, monthlyChunkManifest(monthlyLayer(parts[index], index), lastModified));
  return { tag, manifest, sha256: archive.sha256 };
}

function args(reg, now, { attempt = '1', overrides = {}, err = [] } = {}) {
  const deps = depsFor(reg, { now, attempt, err: (line) => err.push(line) });
  Object.assign(deps.env, {
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: NAMESPACE,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW_REF: `${NAMESPACE}/.github/workflows/root-promote.yml@refs/heads/main`,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    ...overrides,
  });
  return deps;
}

test('archive promotion leaves the three root layers and indexed coverage intact, replays and carries forward', () =>
  withRegistry(async (reg) => {
    const original = buildRoot({ live: null, psl: PSL_LIVE, now: t1 });
    const digest = reg.seedRoot(original, { coverage: { sample: 'unchanged bytes' } });
    const before = await rootAt('latest');
    const dump = seedArchive(reg);
    const err = [];
    const logs = [];
    const deps = args(reg, t2, { err });
    deps.out = (line) => logs.push(line);
    assert.equal(await main(added(digest), deps), EXIT.ok, err.join('\n'));
    const { readbackSha256 } = rdnsEvidence({ tag, manifest });
    assert.ok(
      logs.some((line) => line.includes(`archive sha256:${dump.sha256}, report sha256:${readbackSha256}`)),
      logs.join('\n'),
    );
    const admitted = await rootAt('latest');
    assert.equal(admitted.root.previous, digest);
    const { root_seq, previous, created, dumps, ...rest } = admitted.root;
    assert.deepEqual(dumps, { rdns: [dump] });
    assert.deepEqual({ ...rest, root_seq: root_seq - 1, previous: original.previous, created: original.created }, original);
    for (const layer of ['sources.json', 'coverage.json']) assert.deepEqual(admitted.layers[layer], before.layers[layer]);
    assert.deepEqual([...Object.keys(admitted.layers)], ['root.json', 'sources.json', 'coverage.json']);
    assert.equal(writes(reg).filter((call) => call.verb === 'tag').length, 1);
    const written = writes(reg).length;
    const stale = [];
    assert.equal(await main(added(digest), args(reg, t3, { attempt: '2', err: stale })), EXIT.fault);
    assert.match(stale.join('\n'), /root:latest changed/);
    for (const attempt of ['1', '2']) {
      assert.equal(await main(added(admitted.digest), args(reg, t3, { attempt, err })), EXIT.ok, err.join('\n'));
    }
    assert.equal(writes(reg).length, written);
    assert.equal(digestOf(reg), admitted.digest);
    assert.equal(await main(['--gap', 'thc-ct=2026-10-04'], args(reg, t3, { err })), EXIT.ok, err.join('\n'));
    const newer = await rootAt('latest');
    assert.deepEqual(newer.root.dumps, admitted.root.dumps);
    assert.deepEqual(newer.root.gaps, { 'thc-ct': ['2026-10-04'] });
  }));

test('ordinary promotion refuses a missing retained archive before either root write', () =>
  withRegistry(async (reg) => {
    const first = buildRoot({ live: null, psl: PSL_LIVE, now: t1, addRdns: seedArchive(reg) });
    const absent = { tag: `${tag}.${'a'.repeat(12)}`, manifest: sha('absent correction'), sha256: 'a'.repeat(64) };
    const root = buildRoot({ live: { root: first, digest: reg.seedRoot(first) }, psl: PSL_LIVE, now: t2, addRdns: absent });
    const digest = reg.seedRoot(root);
    const err = [];
    assert.equal(await main(['--gap', 'thc-ct=2026-10-04'], args(reg, t3, { err })), EXIT.fault);
    assert.ok(err.join('\n').includes(`the next root names 1 archive(s) GHCR does not hold, so latest is left as it is: obs:${absent.tag} ${absent.manifest}`));
    assert.deepEqual(writes(reg), []);
    assert.equal(digestOf(reg), digest);
  }));

test('an oversized root layer fails before any dated or latest write', () =>
  withRegistry(async (reg) => {
    const digest = reg.seedRoot(buildRoot({ live: null, psl: PSL_LIVE, now: t1 }));
    const dir = mkdtempSync(join(tmpdir(), 'root-layer-limit-'));
    try {
      const path = join(dir, 'coverage.json');
      writeFileSync(path, JSON.stringify({ example: 'x'.repeat(LAYER_MAX_BYTES) }));
      const err = [];
      assert.equal(await main(['--coverage', path], args(reg, t2, { err })), EXIT.fault);
      assert.match(err.join('\n'), /coverage\.json exceeds the root layer limit of 8388608 B/);
      assert.deepEqual(writes(reg), []);
      assert.equal(digestOf(reg), digest);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }));

test('archive promotion refuses an unapproved release, stale preflight, wrong workflow and changed companion or immutable manifest', () =>
  withRegistry(async (reg) => {
    const digest = reg.seedRoot(buildRoot({ live: null, psl: PSL_LIVE, now: t1 }));
    seedArchive(reg);
    const stale = sha('newer root');
    assert.equal(await main(added(stale), args(reg, t2)), EXIT.fault);
    const unreviewed = [];
    assert.equal(await main(added(digest, `thc-rdns.202607@${sha('unreviewed archive')}`), args(reg, t2, { err: unreviewed })), EXIT.fault);
    assert.match(unreviewed.join('\n'), /no reviewed full archive readback for thc-rdns\.202607/);
    assert.equal(await main(added(digest), args(reg, t2, { overrides: { GITHUB_EVENT_NAME: 'push' } })), EXIT.usage);
    const part = `obs:${tag}.c08`;
    const original = reg.w.manifests.get(part);
    reg.w.manifests.set(part, original.replace('chunk.008', 'chunk.000'));
    assert.equal(await main(added(digest), args(reg, t2)), EXIT.fault);
    reg.w.manifests.set(part, original);
    reg.w.manifests.delete(`obs:${manifest}`);
    assert.equal(await main(added(digest), args(reg, t2)), EXIT.fault);
    assert.deepEqual(writes(reg), []);
    assert.equal(digestOf(reg), digest);
  }));

test('archive rollback withdraws the removed catalog and same-attempt replay cannot restore it', () =>
  withRegistry(async (reg) => {
    const digest = reg.seedRoot(buildRoot({ live: null, psl: PSL_LIVE, now: t1 }));
    seedArchive(reg);
    assert.equal(await main(added(digest), args(reg, t2)), EXIT.ok);
    assert.equal(await rollback(['--to', rootTag(t1)], args(reg, t3, { attempt: '2' })), EXIT.fault);
    assert.equal(await rollback(['--to', rootTag(t1)], args(reg, t3)), EXIT.ok);
    const rolled = await rootAt('latest');
    assert.equal(rolled.root.dumps, undefined);
    assert.deepEqual(rolled.root.withdrawn, [{ manifest, at: t3 }]);
    assert.ok(reg.w.manifests.has(`obs:${manifest}`));
    const written = writes(reg).length;
    assert.equal(await main(added(rolled.digest), args(reg, t4)), EXIT.fault);
    assert.equal(writes(reg).length, written);
    const key = `obs:${manifest}`;
    const original = reg.w.manifests.get(key);
    reg.w.manifests.delete(key);
    const err = [];
    assert.equal(await rollback(['--to', rootTag(t2)], args(reg, t5, { err })), EXIT.fault);
    assert.match(err.join('\n'), /the rolled-back root names 1 archive\(s\) GHCR does not hold/);
    assert.equal(writes(reg).length, written);
    reg.w.manifests.set(key, original);
    assert.equal(await rollback(['--to', rootTag(t2)], args(reg, t5)), EXIT.ok);
    assert.deepEqual(
      (await rootAt('latest')).root.dumps.rdns.map((dump) => dump.manifest),
      [manifest],
    );
  }));

test('archive catalog retains pack derivations and accepts only distinct immutable corrected archives', () => {
  const earliest = '2026-10-26T00:00:00Z';
  const root = buildRoot({ live: null, psl: PSL_LIVE, now: t1, add: [pack('names', 'd', earliest)] });
  const live = { root, digest: sha('root') };
  const base = { tag, manifest, sha256: 'a'.repeat(64) };
  const admitted = buildRoot({ live, psl: PSL_LIVE, now: t2, addRdns: base });
  const revision = { tag: `${tag}.${'b'.repeat(12)}`, manifest: sha('revision'), sha256: 'b'.repeat(64) };
  const after = buildRoot({ live: { root: admitted, digest: sha('admitted') }, psl: PSL_LIVE, now: t3, addRdns: revision });
  assert.deepEqual(after.dumps.rdns, [base, revision]);
  assert.equal(after.as_of, root.as_of);
  assert.deepEqual(after.through, root.through);
  assert.deepEqual(after.counts, root.counts);
  assert.throws(() => validateRoot({ ...after, dumps: { rdns: [base, { ...revision, sha256: base.sha256 }] } }), /matching archive SHA-256/);
  assert.throws(() => validateRoot({ ...after, dumps: { rdns: [base, { ...revision, tag: `${tag}.${base.sha256.slice(0, 12)}`, sha256: base.sha256 }] } }), /repeats the archive SHA-256/);
  assert.throws(() => validateRoot({ ...after, dumps: { rdns: [revision, base] } }), /not sorted/);
  assert.throws(() => validateRoot({ ...after, as_of: null }, { strict: false }), /as_of/);
  assert.throws(() => checkForward(admitted, { ...after, dumps: { rdns: [revision] } }), /only a rollback removes/);
  const future = { ...after, dumps: { rdns: [base, revision], future: {} } };
  assert.equal(validateRoot(future, { strict: false }), future);
  assert.throws(() => validateRoot(future), /unknown field/);
});

test('archive CLI requires a canonical immutable pin and excludes indexed moves', () => {
  const digest = sha('root');
  for (const wrong of [tag, `thc-rdns.202600@${manifest}`, `${tag}.c00@${manifest}`, `${pin} --partial`, `${pin}@${manifest}`]) {
    assert.throws(() => parsePromoteArgs(added(digest, wrong)), /--add-rdns needs/);
  }
  assert.throws(() => parsePromoteArgs(['--add-rdns', pin]), /requires --expect-root/);
  assert.throws(() => parsePromoteArgs([...added(digest), '--partial']), /takes only --expect-root/);
});
