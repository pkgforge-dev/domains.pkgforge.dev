import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { parse } from 'yaml';
import { artifactType, NAMESPACE, repoOf } from '../../packages/ghcr/src/layout.ts';
import { main as genericPush, EXIT } from '../ghcr/push.mjs';
import { approvedMonthlyPlan, monthlyPlanIdentity } from './chunks.mjs';
import { main } from './mirror.mjs';
import { CHUNK_BYTES, CONTENT_ORIGIN, RESOLVE_BASE } from './monthly.mjs';

const ARCHIVE = gzipSync('192.0.2.1,first.example\n2001:db8::1,second.example\n');
const MONTH = '2026-09';
const PATH = '2026/10/rdns-sept.csv.gz';
const TAG = 'thc-rdns.202609';
const WORKFLOW = '.github/workflows/rev-monthly.yml';
const COMMIT = 'b'.repeat(40);
const digest = (data) => createHash('sha256').update(data).digest('hex');
const PIN = Object.freeze({
  month: MONTH,
  path: PATH,
  url: new URL(`${PATH}?download=true`, RESOLVE_BASE).href,
  contentOrigin: CONTENT_ORIGIN,
  bytes: ARCHIVE.length,
  etag: `"${'a'.repeat(64)}"`,
  xetHash: 'a'.repeat(64),
  lastModified: '2026-10-02T16:25:18Z',
});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rdns-mirror-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const log = [];
  const errors = [];
  const reads = [];
  const source = {
    async pin(release, options) {
      assert.deepEqual(release, { month: MONTH, path: PATH, bytes: PIN.bytes });
      assert.ok(options.signal instanceof AbortSignal);
      return PIN;
    },
    async *read(pin, { start = 0, end = ARCHIVE.length - 1, signal }) {
      assert.equal(pin, PIN);
      assert.ok(signal instanceof AbortSignal);
      reads.push([start, end]);
      yield ARCHIVE.subarray(start, end + 1);
    },
  };
  const env = { RUNNER_TEMP: directory, MONTHLY_MONTH: MONTH };
  const release = { MONTHLY_RELEASE_PATH: PATH, MONTHLY_BYTES: String(PIN.bytes) };
  const run = (stage, vars, extra) => main([stage], { env: { ...env, ...vars }, source, log: (line) => log.push(line), err: (line) => errors.push(line), ...extra });
  async function plan() {
    assert.equal(await run('plan', release), 0);
    const raw = await readFile(join(directory, 'rev-monthly', 'monthly-plan.json'), 'utf8');
    return { raw, ...monthlyPlanIdentity(JSON.parse(raw)) };
  }
  return { directory, reads, log, errors, run, plan, release };
}

const publishInputs = (sha256) => ({ MONTHLY_PLAN_RUN: '12000', MONTHLY_PLAN_ASSET: '34000', MONTHLY_PLAN_SHA: sha256, MONTHLY_TAG: TAG });

test('probe fetches only the bounded source prefix and emits separate evidence', async (t) => {
  const { directory, errors, log, run } = await fixture(t);
  const expected = Buffer.alloc(1024 * 1024, 0xd1);
  const bytes = expected.length + 512;
  const sha256 = digest(expected);
  const pin = { ...PIN, bytes };
  const source = {
    async pin(release) {
      assert.equal(release.bytes, bytes);
      return pin;
    },
    async *read(held, { start, end }) {
      assert.equal(held, pin);
      assert.deepEqual([start, end], [0, expected.length - 1]);
      yield expected.subarray(0, 13);
      yield expected.subarray(13);
    },
  };
  const vars = { MONTHLY_RELEASE_PATH: PATH, MONTHLY_BYTES: String(bytes), MONTHLY_PREFIX_SHA: '0'.repeat(64) };
  assert.equal(await run('probe', vars, { source }), 1);
  assert.match(errors.at(-1), /differs from the supplied SHA-256/);
  assert.equal(await run('probe', { ...vars, MONTHLY_PREFIX_SHA: sha256 }, { source }), 0);
  const report = JSON.parse(await readFile(join(directory, 'rev-monthly', 'probe.json'), 'utf8'));
  assert.deepEqual(report.prefix, { bytes: expected.length, sha256 });
  assert.match(log.at(-1), new RegExp(sha256));
  await assert.rejects(readFile(join(directory, 'rev-monthly', 'monthly-plan.json')), { code: 'ENOENT' });
});

test('full plan is canonical and preparation emits only the verified plan', async (t) => {
  const { directory, run, reads, log, plan } = await fixture(t);
  const { raw, plan: inspected, sha256 } = await plan();
  assert.equal(inspected.archive.sha256, digest(ARCHIVE));
  assert.equal(inspected.csv.records, 2);
  assert.equal(inspected.chunkBytes, CHUNK_BYTES);
  assert.equal(raw, `${JSON.stringify(inspected)}\n`);
  assert.deepEqual(reads, [[0, PIN.bytes - 1]]);
  assert.ok(log.some((line) => line.includes(`Canonical plan SHA-256 ${sha256}`)));
  const incoming = join(directory, 'rev-monthly', 'incoming');
  const planFile = join(incoming, 'monthly-plan.json');
  const output = join(directory, 'output');
  await mkdir(incoming);
  await writeFile(planFile, raw);
  assert.equal(await run('prepare', { ...publishInputs('a'.repeat(64)), GITHUB_OUTPUT: output }), 1);
  await assert.rejects(readFile(output), { code: 'ENOENT' });
  assert.equal(await run('prepare', { ...publishInputs(sha256), GITHUB_OUTPUT: output }), 0);
  assert.equal(await readFile(output, 'utf8'), `plan_json=${JSON.stringify(inspected)}\n`);
});

test('cross-run planning requires the exact producer attempt for the pinned artifact', async (t) => {
  const { run, log, errors } = await fixture(t);
  const vars = { ...publishInputs('a'.repeat(64)), GITHUB_RUN_ID: '56000', MONTHLY_ACTIONS_READ: 'fixture-read-credential' };
  const producer = {
    id: 12000,
    run_attempt: 1,
    path: WORKFLOW,
    event: 'workflow_dispatch',
    head_branch: 'main',
    repository: { full_name: NAMESPACE },
    head_repository: { full_name: NAMESPACE },
    head_sha: COMMIT,
    display_title: `THC monthly plan ${MONTH}`,
    status: 'completed',
    conclusion: 'success',
  };
  const artifact = {
    id: 34000,
    name: 'thc-monthly-plan-1',
    expired: false,
    size_in_bytes: 987,
    digest: `sha256:${'c'.repeat(64)}`,
    workflow_run: { id: 12000, head_sha: COMMIT, head_branch: 'main' },
  };
  const reads = [];
  const requestOf =
    (attemptRecord, assetRecord, latestConclusion = 'success') =>
    async (url, options) => {
      const base = `https://api.github.com/repos/${NAMESPACE}/actions/`;
      assert.equal(options.headers.authorization, `Bearer ${vars.MONTHLY_ACTIONS_READ}`);
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      reads.push(url);
      if (url === `${base}runs/12000`) return Response.json({ ...producer, run_attempt: 2, conclusion: latestConclusion });
      if (url === `${base}artifacts/34000`) return Response.json(assetRecord);
      assert.equal(url, `${base}runs/12000/attempts/1`);
      return Response.json(attemptRecord);
    };
  const paths = () => reads.map((url) => new URL(url).pathname.split('/actions/')[1]);
  assert.equal(await run('check-producer', vars, { request: requestOf({ ...producer, conclusion: 'failure' }, artifact) }), 1);
  assert.deepEqual(paths(), ['artifacts/34000', 'runs/12000/attempts/1']);
  assert.match(errors.at(-1), /not from a successful main-branch monthly plan attempt/);
  reads.length = 0;
  assert.equal(await run('check-producer', vars, { request: requestOf(producer, artifact, 'failure') }), 0);
  assert.deepEqual(paths(), ['artifacts/34000', 'runs/12000/attempts/1']);
  assert.match(log.at(-1), /run 12000 attempt 1 .*exact artifact 34000/);
  for (const changed of [
    { id: 12001 },
    { run_attempt: 2 },
    { status: 'in_progress' },
    { head_branch: 'other' },
    { head_sha: 'd'.repeat(40) },
    { head_repository: { full_name: 'fixture/fork' } },
    { repository: { full_name: 'fixture/other' } },
    { event: 'schedule' },
    { display_title: `THC monthly probe ${MONTH}` },
    { path: '.github/workflows/another.yml' },
  ]) {
    reads.length = 0;
    assert.equal(await run('check-producer', vars, { request: requestOf({ ...producer, ...changed }, artifact) }), 1);
    assert.deepEqual(paths(), ['artifacts/34000', 'runs/12000/attempts/1']);
    assert.match(errors.at(-1), /not from a successful main-branch monthly plan attempt/);
  }
  for (const changed of [
    { id: 34001 },
    { name: 'thc-monthly-plan-01' },
    { name: 'thc-monthly-plan-1000000000000000' },
    { expired: true },
    { size_in_bytes: 32769 },
    { workflow_run: { ...artifact.workflow_run, id: 12001 } },
    { workflow_run: { ...artifact.workflow_run, head_branch: 'other' } },
    { workflow_run: { ...artifact.workflow_run, head_sha: 'invalid' } },
  ]) {
    reads.length = 0;
    assert.equal(await run('check-producer', vars, { request: requestOf(producer, { ...artifact, ...changed }) }), 1);
    assert.deepEqual(paths(), ['artifacts/34000']);
    assert.match(errors.at(-1), /absent from the pinned plan producer/);
  }
  reads.length = 0;
  assert.equal(await run('check-producer', { ...vars, MONTHLY_PLAN_RUN: vars.GITHUB_RUN_ID }, { request: requestOf(producer, artifact) }), 1);
  assert.equal(reads.length, 0);
});

test('publication requires the workflow identity, exact plan, matching revision and disk', async (t) => {
  const { directory, run, plan } = await fixture(t);
  const { raw, sha256, plan: inspected } = await plan();
  const tag = `${TAG}.${inspected.archive.sha256.slice(0, 12)}`;
  const vars = {
    ...publishInputs(sha256),
    MONTHLY_TAG: tag,
    MONTHLY_PLAN_JSON: raw,
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: NAMESPACE,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW_REF: `${NAMESPACE}/${WORKFLOW}@refs/heads/main`,
    GITHUB_ACTOR: 'fixture-writer',
    REGISTRY_TOKEN: 'fixture-writer-credential',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_JOB: 'mirror',
  };
  const target = { repository: repoOf('obs'), monthTag: tag };
  const receipt = { target, manifestDigest: `sha256:${'a'.repeat(64)}` };
  let writes = 0;
  const deps = {
    freeBytes: async () => 12n * 1024n ** 3n,
    async mirror(plan, opts) {
      writes++;
      assert.deepEqual(opts.approvedTarget, target);
      assert.equal(opts.approvedSha256, sha256);
      assert.equal(opts.directory, join(directory, 'rev-monthly'));
      assert.equal(opts.env.REGISTRY_TOKEN, vars.REGISTRY_TOKEN);
      assert.deepEqual(approvedMonthlyPlan(plan, opts).plan, inspected);
      return receipt;
    },
  };
  for (const changed of [
    { GITHUB_REF: 'refs/heads/topic' },
    { GITHUB_EVENT_NAME: 'schedule' },
    { GITHUB_JOB: 'prepare' },
    { MONTHLY_PLAN_SHA: '0'.repeat(64) },
    { MONTHLY_TAG: `${TAG}.000000000000` },
    { MONTHLY_RELEASE_PATH: PATH },
    { MONTHLY_PLAN_JSON: 'x'.repeat(32769) },
  ]) {
    assert.equal(await run('publish', { ...vars, ...changed }, deps), 1);
  }
  assert.equal(await run('publish', vars, { ...deps, freeBytes: async () => 0n }), 1);
  assert.equal(writes, 0);
  assert.equal(await run('publish', vars, deps), 0);
  assert.equal(writes, 1);
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'rev-monthly', 'receipt.json'), 'utf8')), receipt);
});

test('the generic GHCR push path cannot claim a monthly archive tag', async () => {
  const errors = [];
  const code = await genericPush(['obs', `${TAG}.c00`, 'unused:application/octet-stream', '--artifact-type', artifactType('rawchunk'), '--created', PIN.lastModified], {
    env: {},
    err: (line) => errors.push(line),
    oras: () => assert.fail('the generic push path must not reach ORAS'),
  });
  assert.equal(code, EXIT.usage);
  assert.match(errors.at(-1), /reserved for the serialized rev-monthly workflow/);
});

test('the dispatch workflow serializes all stages and gives publication one writer step', async () => {
  const workflow = parse(await readFile(new URL(`../../${WORKFLOW}`, import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(workflow.concurrency, { group: 'rev-monthly', queue: 'max', 'cancel-in-progress': false });
  assert.deepEqual(workflow.permissions, {});
  const { inspect, prepare, mirror } = workflow.jobs;
  assert.deepEqual(inspect.permissions, { contents: 'read' });
  assert.deepEqual(prepare.permissions, { contents: 'read', actions: 'read' });
  assert.deepEqual(mirror.permissions, { contents: 'read', packages: 'write' });
  assert.equal(mirror.needs, 'prepare');
  assert.equal(mirror.if, "github.ref == 'refs/heads/main' && inputs.stage == 'publish'");
  const allSteps = Object.values(workflow.jobs).flatMap((job) => job.steps);
  assert.deepEqual(
    allSteps.filter((step) => step.env?.REGISTRY_TOKEN).map((step) => step.run),
    ['node scripts/rdns/mirror.mjs publish'],
  );
  const download = prepare.steps.find((step) => step.uses?.startsWith('actions/download-artifact@'));
  assert.equal(download.with['artifact-ids'], '${{ inputs.plan_artifact }}');
  assert.equal(download.with['digest-mismatch'], 'error');
  assert.equal(Object.keys(workflow.jobs).length, 3);
});
