import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { checkText } from '../check-workflows.mjs';
import { depsFor } from '../root/fixture.mjs';
import { call, copied, inRegistry, inTmp } from './fixture.mjs';
import { main } from './rolling-nrd-archive.mjs';
import { TARGETS, coordinates } from './rolling-nrd-source.mjs';

const COMMIT = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const COMMIT_AT = '2026-12-02T07:15:24Z';
const NOW = '2026-12-03T02:04:17.025Z';
const HTTP_EXPIRES = 'Thu, 03 Dec 2026 02:09:16 GMT';
const ETAG = 'W/"a-transport-validator"';
const SOURCE_DOOR = () => assert.fail('a publication or verification must not open the source');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const gitBlob = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const summary = ({ out }) => out.map((line) => JSON.parse(line));

function textOf(target, { rows = ['α.example', 'Sub.A.B.Example'], declared = rows.length, headers = [], lineEnd = '\r\n' } = {}) {
  const publisher =
    target === 'cenk-10'
      ? ['# Newly Registered Domains (Last 10 days)', '# https://github.com/cenk/nrd', '# Last update: 2 Dec 2026 04:02:02 UTC', `# Domains: ${declared}`]
      : [
          '# Title: Newly Registered Domains (NRD)',
          `# Description: ${TARGETS[target].label}`,
          '# Expires: 8 hours',
          '# Last modified: 02 Dec 2026 07:00 UTC',
          '# Version: 2026.1202.0700.52',
          `# Number of entries: ${declared}`,
          '#',
        ];
  return Buffer.from(['\ufeff' + publisher[0], ...publisher.slice(1), ...headers, ...rows].join(lineEnd));
}

function fixture(target = 'hagezi-14-8', raw = textOf(target), { commit = COMMIT, blob = gitBlob(raw) } = {}) {
  const pin = coordinates(target, commit, blob, raw.length);
  const api = `https://api.github.com/repos/${pin.repo}`;
  const history = `${api}/commits?sha=${commit}&path=${encodeURIComponent(pin.path)}&per_page=1`;
  const contents = `${api}/contents/${pin.path}?ref=${commit}`;
  const pathCommit = [{ sha: commit, commit: { committer: { date: COMMIT_AT } } }];
  const file = { type: 'file', path: pin.path, size: raw.length, sha: blob, download_url: pin.url };
  return { pin, history, contents, pathCommit, file, raw, args: ['--target', target, '--commit', commit, '--blob', blob, '--bytes', String(raw.length)] };
}

function upstream(f, { overrides = new Map(), seen = [] } = {}) {
  return async (url, init) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.get('accept-encoding'), 'identity');
    assert.equal(headers.has('authorization'), false);
    assert.equal(headers.has('if-none-match'), false);
    assert.equal(headers.has('range'), false);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    seen.push(url);
    if (overrides.has(url)) return overrides.get(url);
    if (url === f.history) return Response.json(f.pathCommit);
    if (url === f.contents) return Response.json(f.file);
    assert.equal(url, f.pin.url);
    // Split the BOM, Unicode and CRLF at arbitrary byte boundaries.
    let next = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (next === f.raw.length) controller.close();
        else {
          const end = Math.min(f.raw.length, next + 2);
          controller.enqueue(f.raw.subarray(next, end));
          next = end;
        }
      },
    });
    return new Response(body, { headers: { 'content-length': String(f.raw.length), etag: ETAG, expires: HTTP_EXPIRES } });
  };
}

async function stage(f, dir, options = {}) {
  return call(main, ['stage', ...f.args, '--out', dir], { now: options.now ?? NOW, extra: { fetch: upstream(f, options) } });
}

const publish = (f, reg, dir, extra = {}) =>
  call(main, ['publish', ...f.args, '--stage', dir], {
    reg,
    extra: { fetch: SOURCE_DOOR, env: { ...depsFor(reg).env, GITHUB_REF: 'refs/heads/main' }, ...extra },
  });
const verify = (f, reg, rawSha, manifest) => call(main, ['verify', ...f.args, '--raw-sha256', rawSha, '--manifest', manifest], { reg, extra: { fetch: SOURCE_DOOR } });

test('the manual main-only workflow hands its quoted pins and only the last step receives the job token', async () => {
  const yaml = await readFile(new URL('../../.github/workflows/ingest-rolling-nrd-archive.yml', import.meta.url), 'utf8');
  assert.deepEqual(checkText(yaml, '.github/workflows/ingest-rolling-nrd-archive.yml'), []);
  const workflow = parse(yaml);
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.target.options, Object.keys(TARGETS));
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  const job = workflow.jobs.ingest;
  assert.equal(job.if, "github.ref == 'refs/heads/main'");
  assert.equal(job.steps.filter((step) => step.env?.REGISTRY_TOKEN).length, 1);
  assert.equal(job.steps.at(-1).env.REGISTRY_TOKEN, '${{ github.token }}');
  for (const name of Object.keys(workflow.env).filter((name) => name.startsWith('ARCHIVE_'))) {
    assert.ok(job.steps.find((step) => step.name?.startsWith('Stage')).run.includes(`"$${name}"`));
    assert.ok(job.steps.at(-1).run.includes(`"$${name}"`));
  }
});

test('each closed path preserves exact split UTF-8 bytes and its own publisher, path and HTTP clocks', () =>
  inTmp(async (tmp) => {
    const rows = Array(1000).fill('é.example');
    const cases = [fixture('cenk-10', textOf('cenk-10', { rows, declared: '1,000' })), fixture('hagezi-7'), fixture()];
    for (const f of cases) {
      const dir = join(tmp, f.pin.target);
      const seen = [];
      const result = await stage(f, dir, { seen });
      assert.equal(result.code, 0, result.text);
      assert.deepEqual(seen, [f.history, f.contents, f.pin.url]);
      const [{ capture }] = summary(result);
      assert.deepEqual(await readFile(join(dir, 'raw.000')), f.raw);
      assert.equal(capture.origin.blob, gitBlob(f.raw));
      assert.deepEqual(capture.raw, { bytes: f.raw.length, sha256: hash(f.raw) });
      assert.equal(capture.window, f.pin.window);
      assert.equal(capture.origin.commitAt, COMMIT_AT);
      assert.deepEqual(capture.transport, { capturedAt: NOW, etag: ETAG, httpExpires: HTTP_EXPIRES, lastModified: null });
      if (f.pin.target === 'cenk-10') {
        assert.equal(capture.publisher.declaredRows, 1000);
        assert.equal(capture.publisher.publishedAt, '2026-12-02T04:02:02Z');
        assert.equal(capture.publisher.expired, null);
        assert.equal(capture.pathCommit.olderThan48Hours, false);
      } else {
        assert.equal(capture.publisher.declaredRows, 2);
        assert.equal(capture.publisher.expiresAt, '2026-12-02T15:00:00Z');
        assert.equal(capture.publisher.expired, true);
        assert.equal(capture.publisher.olderThan48Hours, false);
        assert.equal(capture.pathCommit.olderThan48Hours, null);
      }
    }
  }));

test('expiry, publisher age and path commit age are measured independently at their boundaries', () =>
  inTmp(async (tmp) => {
    const f = fixture();
    const cases = [
      [f, '2026-12-02T14:59:59.999Z', false, false, null],
      [f, '2026-12-02T15:00:00Z', true, false, null],
      [f, '2026-12-04T07:00:00.001Z', true, true, null],
      [fixture('cenk-10'), '2026-12-04T07:15:24.001Z', null, null, true],
    ];
    for (const [index, [source, now, expiry, publisherLate, commitLate]] of cases.entries()) {
      const result = await stage(source, join(tmp, String(index)), { now });
      assert.equal(result.code, 0, result.text);
      const [{ capture }] = summary(result);
      assert.deepEqual([capture.publisher.expired, capture.publisher.olderThan48Hours, capture.pathCommit.olderThan48Hours], [expiry, publisherLate, commitLate]);
    }
  }));

test('bad pins, path history drift and changed Contents stop before the raw request', () =>
  inTmp(async (tmp) => {
    const f = fixture();
    for (const [option, value] of [
      ['target', 'https://example.invalid'],
      ['commit', 'main'],
      ['blob', 'bad'],
      ['bytes', '67108865'],
    ]) {
      const args = [...f.args];
      args[args.indexOf(`--${option}`) + 1] = value;
      const bad = await call(main, ['stage', ...args, '--out', join(tmp, 'never')], { extra: { fetch: SOURCE_DOOR } });
      assert.equal(bad.code, 2);
    }
    const cases = [
      [f.history, [{ ...f.pathCommit[0], sha: OTHER }]],
      [f.contents, { ...f.file, sha: OTHER }],
      [f.contents, { ...f.file, size: f.raw.length + 1 }],
      [f.contents, { ...f.file, download_url: f.pin.url.replace(COMMIT, 'main') }],
      [f.contents, { ...f.file, path: 'domains/nrd7.txt' }],
    ];
    for (const [index, [url, response]] of cases.entries()) {
      const seen = [];
      const result = await stage(f, join(tmp, String(index)), { seen, overrides: new Map([[url, Response.json(response)]]) });
      assert.equal(result.code, 1, result.text);
      assert.ok(!seen.includes(f.pin.url));
      assert.equal(result.out.length, 0);
    }
    assert.deepEqual(await readdir(tmp), []);
  }));

test('failed HTTP responses identify the origin stage and report only bounded rate metadata', () =>
  inTmp(async (tmp) => {
    const f = fixture();
    const urls = [f.history, f.contents, f.pin.url];
    const marker = 'do-not-echo';
    const cases = [
      [
        0,
        403,
        { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1796288400' },
        'the pinned origin commit path history returned HTTP 403 (GitHub API primary rate limit exhausted, x-ratelimit-limit=60, x-ratelimit-remaining=0, x-ratelimit-reset=1796288400)',
      ],
      [
        1,
        403,
        { 'x-ratelimit-limit': '9'.repeat(13), 'x-ratelimit-remaining': '12', 'x-ratelimit-reset': `9, ${marker}`, 'retry-after': marker },
        'the pinned origin exact Contents returned HTTP 403 (x-ratelimit-remaining=12)',
      ],
      [2, 429, { 'x-ratelimit-remaining': '0', 'retry-after': '30' }, 'the pinned origin raw body returned HTTP 429 (retry-after=30)'],
      [2, 404, { 'retry-after': '30' }, 'the pinned origin raw body returned HTTP 404'],
    ];
    for (const [index, [stageIndex, status, headers, message]] of cases.entries()) {
      let cancelled = false;
      const body = new ReadableStream(
        {
          pull(controller) {
            controller.enqueue(Buffer.from(marker));
            controller.close();
          },
          cancel() {
            cancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      const response = new Response(body, { status, statusText: marker, headers: { ...headers, authorization: marker, location: `https://${marker}.invalid/` } });
      const seen = [];
      const result = await stage(f, join(tmp, String(index)), { seen, overrides: new Map([[urls[stageIndex], response]]) });
      assert.equal(result.code, 1, result.text);
      assert.deepEqual(result.out, []);
      assert.deepEqual(result.err, [message]);
      assert.deepEqual(seen, urls.slice(0, stageIndex + 1));
      assert.equal(cancelled, true);
    }
    assert.deepEqual(await readdir(tmp), []);
  }));

test('partial content, compressed transport, size drift and bounded metadata or headers never leave a stage', () =>
  inTmp(async (tmp) => {
    const f = fixture();
    const length = String(f.raw.length);
    const cases = [
      [f.pin.url, new Response(null, { status: 304 })],
      [f.pin.url, new Response(f.raw, { status: 206, headers: { 'content-length': length } })],
      [f.pin.url, new Response(f.raw, { headers: { 'content-length': length, 'content-encoding': 'gzip' } })],
      [f.pin.url, new Response(f.raw)],
      [f.pin.url, new Response(f.raw, { headers: { 'content-length': length, 'content-range': `bytes 0-1/${length}` } })],
      [f.pin.url, new Response(f.raw.subarray(0, -1), { headers: { 'content-length': length } })],
      [f.pin.url, new Response(Buffer.concat([f.raw, Buffer.from('x')]), { headers: { 'content-length': length } })],
      [f.pin.url, new Response(f.raw, { headers: { 'content-length': length, 'x-oversize': 'x'.repeat(16_400) } })],
      [f.history, new Response('x'.repeat(65_537))],
    ];
    for (const [index, [url, response]] of cases.entries()) {
      const result = await stage(f, join(tmp, String(index)), { overrides: new Map([[url, response]]) });
      assert.equal(result.code, 1, result.text);
      assert.equal(result.out.length, 0);
    }
    assert.deepEqual(await readdir(tmp), []);
  }));

test('a wrong blob and malformed whole-body text, band, count and header metadata are refused', () =>
  inTmp(async (tmp) => {
    const t = 'hagezi-14-8';
    const valid = textOf(t);
    const cases = [
      [fixture(t, valid, { blob: OTHER }), /pinned Git blob/],
      [fixture(t, textOf('hagezi-7')), /different rolling window/],
      [fixture(t, textOf(t, { declared: 3 })), /row count differs/],
      [fixture(t, textOf(t, { declared: 1 })), /row count exceeds/],
      [fixture(t, textOf(t, { headers: ['# Expires: 9 hours'] })), /appears more than once/],
      [fixture(t, textOf(t, { headers: Array(64).fill('# harmless') })), /header exceeds/],
      [fixture(t, textOf(t, { rows: ['a'.repeat(1025)] })), /line exceeds/],
      [fixture(t, Buffer.concat([valid.subarray(0, -1), Buffer.from([0xff])])), /invalid UTF-8/],
      [fixture(t, textOf(t, { rows: ['abc\0.example'] })), /text control/],
      [fixture(t, textOf(t, { rows: ['a.example b.example'] })), /one unspaced row/],
      [fixture(t, Buffer.from(valid.toString().replace('02 Dec', '32 Dec'))), /UTC/],
    ];
    for (const [index, [f, error]] of cases.entries()) {
      const result = await stage(f, join(tmp, String(index)));
      assert.equal(result.code, 1, result.text);
      assert.match(result.text, error);
    }
    assert.deepEqual(await readdir(tmp), []);
  }));

test('the ordinary OBS writer preserves the first receipt on retry and independently verifies the exact archived bytes', () =>
  inRegistry(async (reg, tmp) => {
    const f = fixture();
    const dir = join(tmp, 'first');
    const staged = await stage(f, dir);
    assert.equal(staged.code, 0, staged.text);
    const first = await publish(f, reg, dir);
    assert.equal(first.code, 0, first.text);
    const [receipt] = summary(first);
    assert.equal(receipt.action, 'public-archive-verified');
    assert.deepEqual(receipt.capture, summary(staged)[0].capture);
    assert.equal(receipt.tag, `raw-${f.pin.target}-${COMMIT}-${hash(f.raw)}`);
    assert.deepEqual(copied(reg), [receipt.tag]);
    assert.deepEqual(Buffer.from(reg.bytes.get(`sha256:${hash(f.raw)}`)), f.raw);
    assert.ok([...reg.w.manifests.keys()].every((name) => name.startsWith('obs:')));

    const retryDir = join(tmp, 'retry');
    const later = await stage(f, retryDir, { now: '2026-12-05T00:00:00Z' });
    assert.equal(later.code, 0, later.text);
    assert.notDeepEqual(summary(later)[0].capture, receipt.capture);
    assert.deepEqual(summary(await publish(f, reg, retryDir)), [receipt]);
    assert.deepEqual(copied(reg), [receipt.tag]);
    assert.deepEqual(summary(await verify(f, reg, hash(f.raw), receipt.manifest)), [receipt]);
    assert.equal((await verify(f, reg, hash(f.raw), `sha256:${'b'.repeat(64)}`)).code, 1);

    const damaged = Buffer.from(f.raw);
    damaged[damaged.length - 1] = 'z'.charCodeAt(0);
    reg.bytes.set(`sha256:${hash(f.raw)}`, damaged);
    const broken = await verify(f, reg, hash(f.raw), receipt.manifest);
    assert.equal(broken.code, 1, broken.text);
    assert.deepEqual(broken.out, []);
  }));

test('publication refuses a wrong branch or a modified local receipt before copying any layer', () =>
  inRegistry(async (reg, tmp) => {
    const f = fixture();
    const dir = join(tmp, 'staged');
    assert.equal((await stage(f, dir)).code, 0);
    const offMain = await publish(f, reg, dir, { env: { GITHUB_REF: 'refs/heads/feature' } });
    assert.equal(offMain.code, 2);
    const path = join(dir, 'capture.json');
    await writeFile(path, (await readFile(path, 'utf8')).replace('"expired":true', '"expired":false'));
    const rejected = await publish(f, reg, dir);
    assert.equal(rejected.code, 1, rejected.text);
    assert.match(rejected.text, /closed custody facts/);
    assert.deepEqual(copied(reg), []);
  }));
