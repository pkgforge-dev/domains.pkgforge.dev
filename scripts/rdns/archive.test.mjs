import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { artifactType, NAMESPACE, REGISTRY_HOST, repoOf } from '../../packages/ghcr/src/layout.ts';
import { GhcrError, MANIFEST_LIMIT_BYTES, TITLE, TOKEN_MAX_BYTES } from '../../packages/ghcr/src/reader.ts';
import { publishMonthlyArchive } from './archive.mjs';
import { monthlyPlanIdentity } from './chunks.mjs';
import { CONTENT_ORIGIN, inspectMonthlyRelease, RESOLVE_BASE } from './monthly.mjs';

const REPOSITORY = repoOf('obs');
const REF = `${REGISTRY_HOST}/${REPOSITORY}`;
const MONTH_TAG = 'thc-rdns.202609';
const PART_TAG = `${MONTH_TAG}.c00`;
const MANIFEST_PATH = `/v2/${REPOSITORY}/manifests/`;
const FIXTURE_BEARER = 'fake.registry.credential';
const REPLACEMENT = Buffer.from('{"replacement":true}');
const ARCHIVE = gzipSync('192.0.2.1,first.example\n2001:db8::1,second.example\n');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const digestOf = (bytes) => `sha256:${hash(bytes)}`;
const ok = (entry) => ({ code: 0, stdout: entry === undefined ? '' : JSON.stringify(entry), stderr: '' });
const error = (stderr) => ({ code: 1, stdout: '', stderr });
const descriptor = (bytes) => ({ size: bytes.length, digest: digestOf(bytes) });
const missing = (ref) => new GhcrError('missing', `${ref} was not found`, 404);

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rdns-archive-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = '2026/10/rdns-sept.csv.gz';
  const pin = {
    month: '2026-09',
    path,
    url: new URL(`${path}?download=true`, RESOLVE_BASE).href,
    contentOrigin: CONTENT_ORIGIN,
    bytes: ARCHIVE.length,
    etag: `"${'a'.repeat(64)}"`,
    xetHash: 'a'.repeat(64),
    lastModified: '2026-10-02T16:25:18Z',
  };
  const ranges = [];
  const source = {
    async pin() {
      return pin;
    },
    async *read(_pin, { start = 0, end = ARCHIVE.length - 1 } = {}) {
      ranges.push([start, end]);
      yield ARCHIVE.subarray(start, end + 1);
    },
  };
  const { plan } = await inspectMonthlyRelease({ month: pin.month, path, bytes: ARCHIVE.length, expectedSha256: hash(ARCHIVE) }, { source, chunkBytes: 29 });
  ranges.length = 0;
  const tags = new Map();
  const manifests = new Map();
  const blobs = new Map();
  const calls = [];
  const hooks = {};
  function assign(tag, bytes) {
    const digest = digestOf(bytes);
    manifests.set(digest, bytes);
    tags.set(tag, digest);
  }
  const env = {
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: NAMESPACE,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW_REF: `${NAMESPACE}/.github/workflows/rev-monthly.yml@refs/heads/main`,
    GITHUB_ACTOR: 'fixture-actor',
    REGISTRY_TOKEN: 'fixture',
  };
  const handlerErrors = [];
  async function handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/token') {
      assert.equal(req.method, 'GET');
      assert.equal(req.headers.authorization, `Basic ${Buffer.from(`${env.GITHUB_ACTOR}:${env.REGISTRY_TOKEN}`).toString('base64')}`);
      assert.deepEqual(
        [...url.searchParams],
        [
          ['service', REGISTRY_HOST],
          ['scope', `repository:${REPOSITORY}:pull,push`],
        ],
      );
      calls.push(['token']);
      const result = (await hooks.authorization?.()) ?? { status: 200, body: JSON.stringify({ token: FIXTURE_BEARER }) };
      res.writeHead(result.status, result.headers).end(result.body);
      return;
    }
    assert.ok(url.pathname.startsWith(MANIFEST_PATH));
    assert.equal(url.search, '');
    assert.equal(req.method, 'PUT');
    assert.equal(req.headers.authorization, `Bearer ${FIXTURE_BEARER}`);
    assert.equal(req.headers['content-type'], 'application/vnd.oci.image.manifest.v1+json');
    const chunks = [];
    for await (const bytes of req) chunks.push(bytes);
    const bytes = Buffer.concat(chunks);
    assert.equal(req.headers['content-length'], String(bytes.length));
    const tag = url.pathname.slice(MANIFEST_PATH.length);
    const digest = digestOf(bytes);
    assert.deepEqual(manifests.get(digest), bytes);
    calls.push(['bind', tag, digest]);
    const result = await hooks.bind?.(tag, digest);
    if (result?.disconnect) req.socket.destroy();
    else if (result) res.writeHead(result.status, result.headers).end(result.body);
    else {
      tags.set(tag, digest);
      res.writeHead(201, { 'Docker-Content-Digest': digest }).end();
    }
  }
  const server = createServer((req, res) => {
    handle(req, res).catch((failure) => {
      handlerErrors.push(failure);
      res.destroy();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const loopback = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    assert.deepEqual(handlerErrors, []);
  });
  const options = {
    approvedSha256: monthlyPlanIdentity(plan).sha256,
    approvedTarget: { repository: REPOSITORY, monthTag: MONTH_TAG },
    directory,
    source,
    env,
    sleep: async (ms) => hooks.sleep?.(ms),
    random: () => 0,
    request(url, options, callback) {
      assert.equal(url.origin, `https://${REGISTRY_HOST}`);
      assert.equal(options.agent, false);
      return httpRequest(`${loopback}${url.pathname}${url.search}`, options, callback);
    },
    reader: {
      async getManifest(repo, ref, options) {
        assert.equal(repo, REPOSITORY);
        assert.deepEqual(options, { maxBytes: MANIFEST_LIMIT_BYTES });
        calls.push(['public', ref]);
        const digest = ref.startsWith('sha256:') ? ref : tags.get(ref);
        const bytes = manifests.get(digest);
        const result = await hooks.public?.(ref, { from: 'registry', repo, ref, bytes, digest });
        if (result !== undefined) return result;
        if (!bytes) throw missing(ref);
        return { from: 'registry', repo, ref, bytes, digest };
      },
    },
    async oras(args, options) {
      const [kind, operation] = args;
      assert.ok(options.signal instanceof AbortSignal);
      if (kind === 'login') {
        assert.equal(args.at(-1), REGISTRY_HOST);
        assert.equal(options.input, env.REGISTRY_TOKEN);
        calls.push(['login']);
        return ok();
      }
      assert.equal(options.input, undefined);
      assert.ok(args.includes('--registry-config'));
      if (kind === 'manifest' && operation === 'fetch') {
        assert.ok(args.includes('--descriptor'));
        const ref = args.at(-1);
        assert.ok(ref.startsWith(`${REF}:`));
        const tag = ref.slice(REF.length + 1);
        calls.push(['auth', tag]);
        const bytes = manifests.get(tags.get(tag));
        return (await hooks.auth?.(tag, ref)) ?? (bytes ? ok(descriptor(bytes)) : error(`Error response from registry: failed to find "${ref}": ${ref}: not found`));
      }
      assert.equal(operation, 'push');
      assert.ok(args.includes('--descriptor'));
      const [fixed, file] = args.slice(-2);
      assert.ok(fixed.startsWith(`${REF}@`));
      const bytes = await readFile(file);
      const entry = descriptor(bytes);
      assert.equal(fixed, `${REF}@${entry.digest}`);
      calls.push([kind, entry.digest]);
      const alternative = await hooks.push?.(kind, bytes, entry);
      if (alternative !== undefined) return alternative;
      if (kind === 'blob') blobs.set(entry.digest, bytes);
      else {
        assert.equal(kind, 'manifest');
        const { layers, config } = JSON.parse(bytes);
        for (const item of [config, ...layers]) assert.equal(blobs.get(item.digest)?.length, item.size);
        manifests.set(entry.digest, bytes);
      }
      return ok(entry);
    },
  };
  return { plan, options, ranges, calls, hooks, tags, manifests, blobs, assign, run: (overrides) => publishMonthlyArchive(plan, { ...options, ...overrides }) };
}

const remoteWrites = (calls) => calls.filter(([kind]) => ['blob', 'manifest', 'bind'].includes(kind));

test('publishes chunks and month by immutable digest, verifies exact original bytes and reuses them anonymously', async (t) => {
  const f = await fixture(t);
  const receipt = await f.run();
  assert.equal(receipt.schema, 'domains.thc-rdns-archive-receipt.v1');
  assert.equal(receipt.planSha256, f.options.approvedSha256);
  assert.deepEqual(receipt.target, f.options.approvedTarget);
  assert.deepEqual(receipt.archive, { bytes: ARCHIVE.length, sha256: hash(ARCHIVE) });
  assert.equal(receipt.manifestDigest, f.tags.get(MONTH_TAG));
  const manifest = JSON.parse(f.manifests.get(receipt.manifestDigest));
  assert.equal(manifest.artifactType, artifactType('rawchunk'));
  assert.equal(manifest.annotations['dev.pkgforge.domains.records'], '2');
  assert.equal(manifest.annotations['dev.pkgforge.domains.plan-sha256'], receipt.planSha256);
  assert.equal(manifest.annotations['dev.pkgforge.domains.sha256'], hash(ARCHIVE));
  assert.deepEqual(
    manifest.layers,
    receipt.chunks.map((chunk) => chunk.layer),
  );
  assert.deepEqual(
    manifest.layers.map((layer) => layer.annotations[TITLE]),
    f.plan.chunks.map((_, index) => `chunk.00${index}`),
  );
  assert.deepEqual(Buffer.concat(manifest.layers.map((layer) => f.blobs.get(layer.digest))), ARCHIVE);
  assert.equal(f.calls.filter(([kind]) => kind === 'blob').length, manifest.layers.length + 1);
  const bindings = f.calls.filter(([kind]) => kind === 'bind');
  assert.deepEqual(
    bindings.map(([, tag]) => tag),
    [...receipt.chunks.map((chunk) => chunk.target.tag), MONTH_TAG],
  );
  for (const [index, call] of f.calls.entries()) {
    if (call[0] !== 'bind') continue;
    assert.deepEqual(f.calls[index - 1], ['auth', call[1]]);
    assert.deepEqual(f.calls.slice(index + 1, index + 3), [
      ['public', call[1]],
      ['public', call[2]],
    ]);
  }
  assert.deepEqual(await readdir(f.options.directory), []);
  f.calls.length = 0;
  f.ranges.length = 0;
  assert.deepEqual(await f.run({ env: {} }), receipt);
  assert.equal(
    f.calls.every(([kind]) => kind === 'public'),
    true,
  );
  assert.deepEqual(f.ranges, []);
});

test('refuses an unapproved plan and a month collision before staging or login', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.run({ approvedSha256: '0'.repeat(64) }), /approved SHA-256/);
  assert.deepEqual(f.calls, []);
  f.assign(MONTH_TAG, REPLACEMENT);
  await assert.rejects(f.run(), /different archive manifest/);
  assert.deepEqual(f.calls, [
    ['public', MONTH_TAG],
    ['public', digestOf(REPLACEMENT)],
  ]);
  assert.deepEqual(f.ranges, []);
});

test('refuses write entry outside the serialized monthly workflow identity', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.run({ env: { ...f.options.env, GITHUB_WORKFLOW_REF: `${NAMESPACE}/.github/workflows/ci.yml@refs/heads/main` } }), /require rev-monthly/);
  assert.equal(
    f.calls.some(([kind]) => kind === 'login'),
    false,
  );
  assert.deepEqual(remoteWrites(f.calls), []);
  assert.deepEqual(await readdir(f.options.directory), []);
});

test('distinguishes a real absent tag from private access and unclassified ORAS errors', async (t) => {
  const f = await fixture(t);
  f.hooks.public = () => {
    throw new GhcrError('refused', 'private archive', 403);
  };
  await assert.rejects(f.run(), /private archive/);
  assert.deepEqual(f.calls, [['public', MONTH_TAG]]);
  delete f.hooks.public;
  f.hooks.auth = () => error('Error: registry login file not found');
  await assert.rejects(f.run(), /failed 3 times/);
  assert.equal(f.calls.filter(([kind]) => kind === 'auth').length, 3);
  assert.deepEqual(remoteWrites(f.calls), []);
});

test('refuses a hidden chunk collision before transferring an immutable object', async (t) => {
  const f = await fixture(t);
  f.assign(PART_TAG, REPLACEMENT);
  f.hooks.public = (ref) => {
    if (ref === PART_TAG) throw missing(ref);
  };
  await assert.rejects(f.run(), /holds sha256:.+, expected sha256:/);
  assert.deepEqual(remoteWrites(f.calls), []);
  assert.equal(f.tags.get(PART_TAG), digestOf(REPLACEMENT));
  assert.equal(f.tags.has(MONTH_TAG), false);
});

test('preserves a collision that lands during immutable transfer and leaves the month unbound', async (t) => {
  const f = await fixture(t);
  f.hooks.push = (kind) => {
    if (kind === 'manifest') f.assign(PART_TAG, REPLACEMENT);
  };
  await assert.rejects(f.run(), /holds sha256:.+, expected sha256:/);
  assert.deepEqual(
    f.calls.filter(([kind]) => kind === 'bind'),
    [],
  );
  assert.equal(f.tags.get(PART_TAG), digestOf(REPLACEMENT));
  assert.equal(f.tags.has(MONTH_TAG), false);
});

test('checks the tag again after a rate-limited bind before another attempt', async (t) => {
  const f = await fixture(t);
  f.hooks.bind = () => ({ status: 429, headers: { 'Retry-After': '0' } });
  f.hooks.sleep = (ms) => {
    assert.equal(ms, 20_000);
    f.assign(PART_TAG, REPLACEMENT);
  };
  await assert.rejects(f.run(), /holds sha256:.+, expected sha256:/);
  assert.equal(f.calls.filter(([kind]) => kind === 'bind').length, 1);
  assert.equal(f.tags.get(PART_TAG), digestOf(REPLACEMENT));
});

test('recovers a lost bind result and resumes a run that stopped before the month bind', async (t) => {
  const f = await fixture(t);
  f.hooks.bind = (tag, digest) => {
    if (tag === MONTH_TAG) return { status: 503 };
    f.tags.set(tag, digest);
    return { disconnect: true };
  };
  await assert.rejects(f.run(), /bind .+ failed 3 times/);
  assert.equal(f.tags.has(MONTH_TAG), false);
  assert.equal(f.tags.size, f.plan.chunks.length);
  delete f.hooks.bind;
  f.calls.length = 0;
  f.ranges.length = 0;
  const receipt = await f.run();
  assert.deepEqual(f.ranges, []);
  assert.equal(receipt.manifestDigest, f.tags.get(MONTH_TAG));
  assert.deepEqual(
    f.calls.filter(([kind]) => kind === 'bind').map(([, tag]) => tag),
    [MONTH_TAG],
  );
});

test('validates the token exchange and never forwards the workflow credential to a redirect', async (t) => {
  for (const [name, response, message] of [
    ['redirect', { status: 307, headers: { Location: 'https://wrong.example/destination' } }, /HTTP 307/],
    ['malformed JSON', { status: 200, body: FIXTURE_BEARER }, /invalid JSON/],
    ['oversize', { status: 200, body: 'a'.repeat(TOKEN_MAX_BYTES + 1) }, /invalid JSON/],
    ['conflicting tokens', { status: 200, body: JSON.stringify({ token: FIXTURE_BEARER, access_token: 'other' }) }, /invalid bearer/],
  ]) {
    await t.test(name, async (subtest) => {
      const f = await fixture(subtest);
      f.hooks.authorization = () => response;
      await assert.rejects(f.run(), (failure) => message.test(failure.message) && !failure.message.includes(FIXTURE_BEARER));
      assert.equal(f.calls.filter(([kind]) => kind === 'token').length, 1);
      assert.deepEqual(
        f.calls.filter(([kind]) => kind === 'bind'),
        [],
      );
    });
  }
});

test('requires HTTP 201 and the expected digest, with no redirect follow or credential echo', async (t) => {
  for (const [name, response, message] of [
    ['redirect', { status: 307, headers: { Location: 'https://wrong.example/destination' } }, /HTTP 307/],
    ['unauthorized', { status: 401, body: FIXTURE_BEARER }, /HTTP 401/],
    ['wrong success status', { status: 200, body: FIXTURE_BEARER }, /HTTP 200/],
    ['missing digest', { status: 201 }, /unexpected manifest digest/],
    ['wrong digest', { status: 201, headers: { 'Docker-Content-Digest': digestOf(REPLACEMENT) } }, /unexpected manifest digest/],
  ]) {
    await t.test(name, async (subtest) => {
      const f = await fixture(subtest);
      f.hooks.bind = (tag, digest) => {
        f.tags.set(tag, digest);
        return response;
      };
      await assert.rejects(f.run(), (failure) => message.test(failure.message) && !failure.message.includes(FIXTURE_BEARER));
      assert.equal(f.calls.filter(([kind]) => kind === 'bind').length, 1);
      assert.equal(f.tags.has(MONTH_TAG), false);
    });
  }
});

test('requires an independent registry digest read before continuing to the next chunk', async (t) => {
  const f = await fixture(t);
  f.hooks.public = (ref, result) => {
    if (f.tags.has(PART_TAG) && ref === f.tags.get(PART_TAG)) return { ...result, from: 'cache' };
  };
  await assert.rejects(f.run(), /unexpected anonymous registry coordinates/);
  assert.equal(f.tags.size, 1);
  assert.equal(f.tags.has(MONTH_TAG), false);
});

test('withholds the receipt when the bound month cannot be read anonymously', async (t) => {
  const f = await fixture(t);
  f.hooks.public = (ref) => {
    if (f.tags.has(MONTH_TAG) && ref === f.tags.get(MONTH_TAG)) throw missing(ref);
  };
  await assert.rejects(f.run(), /was not found/);
  assert.equal(f.tags.has(MONTH_TAG), true);
  assert.equal(f.calls.filter(([kind, ref]) => kind === 'public' && ref === f.tags.get(MONTH_TAG)).length, 3);
  assert.deepEqual(await readdir(f.options.directory), []);
});

test('an aborted transfer never binds a tag', async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  f.hooks.push = (kind) => {
    if (kind === 'manifest') controller.abort(new Error('stopped during transfer'));
  };
  await assert.rejects(f.run({ signal: controller.signal }), /stopped during transfer/);
  assert.deepEqual(
    f.calls.filter(([kind]) => kind === 'bind'),
    [],
  );
  assert.deepEqual(await readdir(f.options.directory), []);
});
