// Dispatch boundary for the public source and the sole monthly archive writer.
import { createHash } from 'node:crypto';
import { appendFile, mkdir, open, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { NAMESPACE, repoOf } from '../../packages/ghcr/src/layout.ts';
import { DIGEST } from '../../packages/ghcr/src/reader.ts';
import { USER_AGENT } from '../lib/user-agent.mjs';
import { publishMonthlyArchive } from './archive.mjs';
import { approvedMonthlyPlan, monthlyPlanIdentity } from './chunks.mjs';
import { CHUNK_BYTES, CONTENT_ORIGIN, inspectMonthlyRelease, MAX_CHUNKS, monthlySource, releasePath, RESOLVE_BASE } from './monthly.mjs';
import { checkMonthlyWriter } from './tag-bind.mjs';

const WORKFLOW = '.github/workflows/rev-monthly.yml';
const PLAN_FILE = 'monthly-plan.json';
const PLAN_LIMIT = 32 * 1024;
const PROBE_BYTES = 1024 * 1024;
const PROBE_DEADLINE_MS = 10 * 60 * 1000;
const SCRATCH_RESERVE = 64n * 1024n ** 2n;
const REPOSITORY = repoOf('obs');
const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const SHA = /^[0-9a-f]{64}$/;
const SHA12 = /^[0-9a-f]{12}$/;
const GIT_SHA = /^[0-9a-f]{40}$/;
const ID = /^[1-9]\d{0,14}$/;
const SOURCE_KEYS = ['MONTHLY_RELEASE_PATH', 'MONTHLY_BYTES', 'MONTHLY_PREFIX_SHA'];
const PUBLISH_KEYS = ['MONTHLY_PLAN_RUN', 'MONTHLY_PLAN_ASSET', 'MONTHLY_PLAN_SHA', 'MONTHLY_TAG'];

function refuseMixed(env, keys) {
  if (keys.some((key) => env[key])) throw new Error('dispatch mixes source and publication inputs');
}

function monthOf(env) {
  if (!MONTH.test(env.MONTHLY_MONTH)) throw new Error('month must be YYYY-MM');
  return env.MONTHLY_MONTH;
}

function releaseOf(stage, env) {
  refuseMixed(env, PUBLISH_KEYS);
  const month = monthOf(env);
  const path = releasePath(month, env.MONTHLY_RELEASE_PATH);
  const bytes = Number(env.MONTHLY_BYTES);
  if (!/^[1-9]\d*$/.test(env.MONTHLY_BYTES) || !Number.isSafeInteger(bytes) || bytes > CHUNK_BYTES * MAX_CHUNKS)
    throw new Error('archive bytes must be an exact positive decimal count within the chunk limit');
  const prefixSha = env.MONTHLY_PREFIX_SHA || undefined;
  if (prefixSha !== undefined && (stage !== 'probe' || !SHA.test(prefixSha))) throw new Error('prefix SHA-256 is a lowercase hex digest for the probe stage');
  return { release: { month, path, bytes }, prefixSha };
}

function coordinatesOf(env) {
  refuseMixed(env, SOURCE_KEYS);
  const month = monthOf(env);
  const { MONTHLY_PLAN_RUN: run, MONTHLY_PLAN_ASSET: asset, MONTHLY_PLAN_SHA: approvedSha256, MONTHLY_TAG: monthTag } = env;
  if (!ID.test(run) || !ID.test(asset) || run === env.GITHUB_RUN_ID) throw new Error('publish requires a prior plan run ID and its exact artifact ID');
  if (!SHA.test(approvedSha256)) throw new Error('publish requires a lowercase canonical plan SHA-256');
  const base = `thc-rdns.${month.replace('-', '')}`;
  if (monthTag !== base && !(monthTag?.startsWith(`${base}.`) && SHA12.test(monthTag.slice(base.length + 1)))) throw new Error('publish requires a month tag or its exact SHA-12 revision tag');
  return { month, run, asset, approvedSha256, approvedTarget: { repository: REPOSITORY, monthTag } };
}

function selectedPlan(raw, { month, approvedSha256, approvedTarget }) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > PLAN_LIMIT) throw new Error('monthly plan exceeds its input byte limit or is absent');
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new Error('monthly plan artifact is not JSON');
  }
  const { plan } = approvedMonthlyPlan(input, { approvedSha256, approvedTarget });
  if (
    plan.source.month !== month ||
    plan.source.url !== new URL(`${plan.source.path}?download=true`, RESOLVE_BASE).href ||
    plan.source.contentOrigin !== CONTENT_ORIGIN ||
    plan.chunkBytes !== CHUNK_BYTES
  )
    throw new Error('monthly plan differs from the dispatch month, production source or chunk limit');
  return plan;
}

async function readPlan(path) {
  const file = await open(path, 'r');
  try {
    const status = await file.stat();
    if (!status.isFile() || status.size < 1 || status.size > PLAN_LIMIT) throw new Error('monthly plan artifact must be a nonempty regular file within its byte limit');
    const bytes = Buffer.alloc(PLAN_LIMIT + 1);
    const { bytesRead } = await file.read({ buffer: bytes, length: bytes.length });
    if (bytesRead !== status.size) throw new Error('monthly plan artifact size changed during the read');
    return new TextDecoder('utf8', { fatal: true }).decode(bytes.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

async function githubJson(path, credential, request) {
  const response = await request(`https://api.github.com/repos/${NAMESPACE}/actions/${path}`, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${credential}`,
      'user-agent': USER_AGENT,
    },
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub Actions metadata request failed (HTTP ${response.status})`);
  return response.json();
}

async function checkProducer({ env, request, log }) {
  const { month, run, asset } = coordinatesOf(env);
  if (!env.MONTHLY_ACTIONS_READ) throw new Error('plan lookup requires the workflow Actions read credential');
  const read = (path) => githubJson(path, env.MONTHLY_ACTIONS_READ, request);
  const artifact = await read(`artifacts/${asset}`);
  const attempt = /^thc-monthly-plan-([1-9]\d{0,14})$/.exec(artifact.name)?.[1];
  if (
    String(artifact.id) !== asset ||
    attempt === undefined ||
    artifact.expired !== false ||
    !DIGEST.test(artifact.digest) ||
    !Number.isSafeInteger(artifact.size_in_bytes) ||
    artifact.size_in_bytes < 1 ||
    artifact.size_in_bytes > PLAN_LIMIT ||
    String(artifact.workflow_run?.id) !== run ||
    !GIT_SHA.test(artifact.workflow_run.head_sha) ||
    artifact.workflow_run.head_branch !== 'main'
  )
    throw new Error('selected artifact is expired, oversized or absent from the pinned plan producer');

  // A rerun keeps the same run ID and commit. Its conclusion cannot vouch
  // for an artifact uploaded by a different attempt.
  const producer = await read(`runs/${run}/attempts/${attempt}`);
  if (
    String(producer.id) !== run ||
    producer.run_attempt !== Number(attempt) ||
    producer.path !== WORKFLOW ||
    producer.event !== 'workflow_dispatch' ||
    producer.head_branch !== 'main' ||
    producer.repository?.full_name !== NAMESPACE ||
    producer.head_repository?.full_name !== NAMESPACE ||
    producer.status !== 'completed' ||
    producer.conclusion !== 'success' ||
    producer.display_title !== `THC monthly plan ${month}` ||
    producer.head_sha !== artifact.workflow_run.head_sha
  )
    throw new Error('selected artifact is not from a successful main-branch monthly plan attempt for this month');
  log(`plan producer run ${run} attempt ${attempt} at ${producer.head_sha}, exact artifact ${asset}`);
}

async function availableBytes(directory) {
  const { bavail, bsize } = await statfs(directory, { bigint: true });
  return bavail * bsize;
}

async function emit(directory, name, data) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, name), `${JSON.stringify(data)}\n`, { flag: 'wx', mode: 0o600 });
}

async function probe(release, prefixSha, { source, directory, log }) {
  const signal = AbortSignal.timeout(PROBE_DEADLINE_MS);
  const pin = await source.pin(release, { signal });
  const expected = Math.min(pin.bytes, PROBE_BYTES);
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const part of source.read(pin, { start: 0, end: expected - 1, signal })) {
    bytes += part.length;
    if (bytes > expected) throw new Error('monthly probe exceeded its byte limit');
    hash.update(part);
  }
  if (bytes !== expected) throw new Error('monthly probe ended before its exact prefix length');
  const sha256 = hash.digest('hex');
  if (prefixSha !== undefined && sha256 !== prefixSha) throw new Error('monthly prefix differs from the supplied SHA-256');
  await emit(directory, 'probe.json', { schema: 'domains.thc-rdns-prefix-probe.v1', source: pin, prefix: { bytes, sha256 } });
  log(`source prefix ${pin.month}: ${bytes} bytes, SHA-256 ${sha256}, Xet ${pin.xetHash}, Last-Modified ${pin.lastModified}`);
}

async function planRelease(release, { source, directory, summary, log }) {
  const started = performance.now();
  const { plan, sha256 } = monthlyPlanIdentity((await inspectMonthlyRelease(release, { source })).plan);
  const base = `thc-rdns.${plan.source.month.replace('-', '')}`;
  const revision = `${base}.${plan.archive.sha256.slice(0, 12)}`;
  await emit(directory, PLAN_FILE, plan);
  const identity = `Canonical plan SHA-256 ${sha256}, source SHA-256 ${plan.archive.sha256}, candidates ${base} and ${revision}`;
  if (summary) await appendFile(summary, `${identity}\n\n`);
  log(identity);
  log(
    `plan ${plan.archive.bytes} archive bytes, ${plan.csv.decodedBytes} decoded bytes, ${plan.csv.records} records, ${plan.chunks.length} chunks, ${Math.round((performance.now() - started) / 1000)} s, max RSS ${process.resourceUsage().maxRSS} KiB`,
  );
}

export async function main(
  argv,
  { env = process.env, source = monthlySource(), request = fetch, mirror = publishMonthlyArchive, freeBytes = availableBytes, log = console.log, err = console.error } = {},
) {
  const [stage] = argv;
  if (argv.length !== 1 || !['probe', 'plan', 'check-producer', 'prepare', 'publish'].includes(stage)) {
    err('usage: node scripts/rdns/mirror.mjs probe|plan|check-producer|prepare|publish');
    return 2;
  }
  try {
    if (stage === 'check-producer') {
      await checkProducer({ env, request, log });
      return 0;
    }
    const directory = join(env.RUNNER_TEMP, 'rev-monthly');
    if (stage === 'probe' || stage === 'plan') {
      const { release, prefixSha } = releaseOf(stage, env);
      if (stage === 'probe') await probe(release, prefixSha, { source, directory, log });
      else await planRelease(release, { source, directory, summary: env.GITHUB_STEP_SUMMARY, log });
      return 0;
    }
    const coordinates = coordinatesOf(env);
    if (stage === 'prepare') {
      const plan = selectedPlan(await readPlan(join(directory, 'incoming', PLAN_FILE)), coordinates);
      await appendFile(env.GITHUB_OUTPUT, `plan_json=${JSON.stringify(plan)}\n`);
      log(`plan ${coordinates.approvedSha256} prepared for ${coordinates.approvedTarget.monthTag}`);
      return 0;
    }
    checkMonthlyWriter(env);
    if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_JOB !== 'mirror') throw new Error('monthly writes require the manually dispatched mirror job');
    const plan = selectedPlan(env.MONTHLY_PLAN_JSON, coordinates);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const required = 2n * BigInt(plan.chunks[0].size) + SCRATCH_RESERVE;
    const free = await freeBytes(directory);
    log(`scratch ${free} bytes free, ${required} bytes required for two copies of one chunk and filesystem overhead`);
    if (free < required) throw new Error('runner scratch is below the monthly publication disk floor');
    const { approvedSha256, approvedTarget } = coordinates;
    const receipt = await mirror(plan, { approvedSha256, approvedTarget, directory, env, source, log });
    await emit(directory, 'receipt.json', receipt);
    log(`public monthly manifest ${approvedTarget.monthTag} ${receipt.manifestDigest}`);
    return 0;
  } catch (error) {
    err(`monthly mirror ${stage}: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
