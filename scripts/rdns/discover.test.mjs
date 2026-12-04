import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { USER_AGENT } from '../lib/user-agent.mjs';
import { discoverMonthlyReleases } from './discover.mjs';
import { CHUNK_BYTES, MAX_CHUNKS, releasePath } from './monthly.mjs';

const EVIDENCE = new URL('../../docs/research/measure/DOM-042/', import.meta.url);
const ROW = {
  type: 'file',
  path: '2026/10/rdns-sep.csv.gz',
  size: 100,
  xetHash: 'a'.repeat(64),
  mtime: '2026-10-01T12:00:00.000Z',
  uploadedAt: '2026-10-08T20:00:00.061Z',
};

async function fixture(t, reply) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    reply(res);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const listingUrl = `http://127.0.0.1:${server.address().port}/tree?recursive=true`;
  return { listingUrl, requests, read: () => discoverMonthlyReleases({ listingUrl }) };
}

const listing = (t, rows) => fixture(t, (res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(rows)));

test('discovery selects the CSVs in the exact surveyed listing, in data-month order', async (t) => {
  const raw = readFileSync(new URL('hf-monthly-tree-20261203.json', EVIDENCE));
  const observed = JSON.parse(readFileSync(new URL('hf-monthly-discovery-20261203.json', EVIDENCE)));
  const server = await fixture(t, (res) => res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': raw.length }).end(raw));
  const report = await server.read();
  assert.equal(report.schema, 'domains.thc-rdns-discovery.v1');
  assert.deepEqual(report.listing, { url: server.listingUrl, bytes: observed.tree.bytes, sha256: observed.tree.sha256 });
  assert.deepEqual(
    report.releases,
    observed.releases.map(({ month, path, url, bytes, xetHash, listingMtime, listingUploadedAt }) => ({ month, path, url, bytes, xetHash, listingMtime, listingUploadedAt })),
  );
  assert.equal(server.requests.length, 1);
  const [request] = server.requests;
  assert.equal(request.method, 'GET');
  assert.equal(request.url, '/tree?recursive=true');
  assert.equal(request.headers.accept, 'application/json');
  assert.equal(request.headers['accept-encoding'], 'identity');
  assert.equal(request.headers['user-agent'], USER_AGENT);
  assert.equal(request.headers.authorization, undefined);
});

test('discovery shares the manual plan month rules, including sep and December under January', async (t) => {
  const december = { ...ROW, path: '2027/1/rdns-dec.csv.gz' };
  const server = await listing(t, [december, { type: 'directory', path: '2026/10' }, ROW]);
  const { releases } = await server.read();
  assert.deepEqual(
    releases.map((release) => [release.month, release.path]),
    [
      ['2026-09', ROW.path],
      ['2026-12', december.path],
    ],
  );
  for (const release of releases) {
    assert.equal(releasePath(release.month, release.path), release.path);
    assert.equal(release.listingMtime, ROW.mtime);
    assert.equal(release.listingUploadedAt, ROW.uploadedAt);
    assert.equal(release.lastModified, undefined);
  }
  assert.equal(releasePath('2026-09', '2026/10/rdns-sept.csv.gz'), '2026/10/rdns-sept.csv.gz');
});

test('discovery refuses more than one CSV for a month, including sep and sept aliases', async (t) => {
  for (const other of [ROW, { ...ROW, path: '2026/11/rdns-sept.csv.gz' }]) {
    const server = await listing(t, [ROW, other]);
    await assert.rejects(server.read(), /multiple CSV releases for 2026-09/);
  }
});

test('discovery rejects malformed CSV paths and release metadata', async (t) => {
  const wrong = [
    [{ ...ROW, path: 'rdns-sep.csv.gz' }, /invalid monthly release path/],
    [{ ...ROW, path: '2026/10/rdns-zzz.csv.gz' }, /data month/],
    [{ ...ROW, path: '2026/10/rdns-SEP.CSV.GZ' }, /invalid monthly release path/],
    [{ ...ROW, type: 'directory' }, /invalid release metadata/],
    [{ ...ROW, size: 0 }, /invalid release metadata/],
    [{ ...ROW, size: CHUNK_BYTES * MAX_CHUNKS + 1 }, /invalid release metadata/],
    [{ ...ROW, xetHash: 'abc' }, /invalid release metadata/],
    [{ ...ROW, mtime: '2026-02-30T12:00:00.000Z' }, /invalid release metadata/],
    [{ ...ROW, uploadedAt: undefined }, /invalid release metadata/],
    [{ ...ROW, path: undefined }, /invalid type or path/],
  ];
  for (const [row, message] of wrong) {
    const server = await listing(t, [row]);
    await assert.rejects(server.read(), message);
  }
});

test('discovery refuses partial or paginated listings and a redirect', async (t) => {
  const cases = [
    [206, {}, /complete HTTP 200/],
    [200, { 'content-range': 'bytes 0-1/6' }, /complete HTTP 200/],
    [200, { link: '<https://huggingface.co/next>; rel="next"' }, /may have another page/],
    [302, { location: '/tree?cursor=next' }, /complete HTTP 200/],
    [200, { 'content-encoding': 'gzip' }, /identity-encoded JSON/],
  ];
  for (const [status, headers, message] of cases) {
    const server = await fixture(t, (res) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end('[]'));
    await assert.rejects(server.read(), message);
    assert.equal(server.requests.length, 1);
  }
  const paged = await fixture(t, (res) => {
    res.writeHead(200, { 'content-type': 'application/json', trailer: 'Link' });
    res.write('[]');
    res.addTrailers({ Link: '</tree?cursor=next>; rel="next"' });
    res.end();
  });
  await assert.rejects(paged.read(), /trailers indicate an incomplete listing/);
});

test('discovery refuses oversized declarations and streams, truncated bodies and invalid JSON', async (t) => {
  const data = [
    [{ 'content-length': '65537' }, '[]', /65536 B listing limit/],
    [{ 'transfer-encoding': 'chunked' }, `[]${' '.repeat(65536)}`, /65536 B listing limit/],
    [{ 'content-length': '4' }, '[]', /aborted|complete listing/],
    [{}, '{"files":[]}', /not a list/],
    [{}, '[', /not UTF-8 JSON/],
  ];
  for (const [headers, body, message] of data) {
    const server = await fixture(t, (res) => res.writeHead(200, { 'content-type': 'application/json', ...headers }).end(body));
    await assert.rejects(server.read(), message);
  }
});

test('discovery CLI refuses extra operands before any request', () => {
  const script = fileURLToPath(new URL('./discover.mjs', import.meta.url));
  const cli = spawnSync(process.execPath, [script, '2026-10'], { encoding: 'utf8' });
  assert.equal(cli.status, 2, cli.stderr);
  assert.equal(cli.stdout, '');
  assert.match(cli.stderr, /usage: node scripts\/rdns\/discover\.mjs/);
});
