import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { CHUNK_BYTES, inspectMonthlyRelease, monthlySource } from './monthly.mjs';

const XET = 'a'.repeat(64);
const TAG = `"${XET}"`;
const MODIFIED = 'Fri, 02 Oct 2026 16:25:18 GMT';
const PATH = '2026/10/rdns-sept.csv.gz';
const MONTH = '2026-09';
const CSV = '192.0.2.1,first.example\n2001:db8::1,*.second.example\r\n198.51.100.10,third.example';
const gzip = gzipSync(CSV);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function fixture(t, payload = gzip, { resolveChange, contentChange, idleMs, maxHeadRetries, maxResumes } = {}) {
  const requests = [];
  let bytesSent = 0;
  const server = createServer((req, res) => {
    const isResolve = req.url.startsWith('/resolve/');
    requests.push({ isResolve, method: req.method, range: req.headers.range, encoding: req.headers['accept-encoding'] });
    if (isResolve) {
      const headers = {
        Location: '/content?synthetic=signed-value',
        'X-Linked-Size': String(payload.length),
        'X-Linked-ETag': TAG,
        'X-Xet-Hash': XET,
        'Last-Modified': MODIFIED,
      };
      const status = resolveChange?.(headers, req);
      res.writeHead(typeof status === 'number' ? status : 302, headers).end();
      return;
    }
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '') ?? ['', '0', String(payload.length - 1)];
    const body = payload.subarray(Number(from), Number(to) + 1);
    const headers = {
      ETag: TAG,
      'Content-Type': 'application/gzip',
      'Content-Length': String(body.length),
      'Accept-Ranges': 'bytes',
    };
    if (req.headers.range) headers['Content-Range'] = `bytes ${from}-${to}/${payload.length}`;
    const config = {
      status: req.headers.range ? 206 : 200,
      headers,
      body,
      cut: 0,
    };
    contentChange?.(config, req);
    res.writeHead(config.status, headers);
    if (req.method === 'HEAD') {
      res.end();
    } else if (config.cut > 0) {
      bytesSent += config.cut;
      res.write(config.body.subarray(0, config.cut), () => setTimeout(() => res.destroy(), 25));
    } else {
      bytesSent += config.body.length;
      res.end(config.body);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    source: monthlySource({ resolveBase: `${url}/resolve/`, contentOrigin: url, idleMs, maxHeadRetries, maxResumes }),
    release: { month: MONTH, path: PATH, bytes: payload.length },
    requests,
    bytesSent: () => bytesSent,
  };
}

test('one body pass verifies compressed hashes and decoded rows and returns a reusable pin', async (t) => {
  const f = await fixture(t);
  const { plan, fetchedAt } = await inspectMonthlyRelease({ ...f.release, expectedSha256: sha(gzip), expectedRecords: 3 }, { source: f.source, chunkBytes: 19 });
  assert.equal(plan.schema, 'domains.thc-rdns-mirror-plan.v1');
  assert.equal(plan.source.lastModified, '2026-10-02T16:25:18Z');
  assert.equal(plan.source.xetHash, XET);
  assert.equal(plan.source.etag, TAG);
  assert.ok(plan.source.url.endsWith(`/resolve/${PATH}?download=true`));
  assert.ok(!JSON.stringify(plan).includes('signed-value'));
  assert.ok(Number.isFinite(Date.parse(fetchedAt)));
  assert.deepEqual(plan.archive, { bytes: gzip.length, sha256: sha(gzip) });
  assert.deepEqual(plan.gzip, { paddingBytes: 0 });
  assert.deepEqual(plan.csv, { records: 3, decodedBytes: Buffer.byteLength(CSV) });
  assert.equal(plan.chunkBytes, 19);
  assert.equal(plan.chunks.length, Math.ceil(gzip.length / plan.chunkBytes));
  for (const [index, chunk] of plan.chunks.entries()) {
    const offset = index * plan.chunkBytes;
    const fragment = gzip.subarray(offset, offset + plan.chunkBytes);
    assert.deepEqual(chunk, { offset, size: fragment.length, sha256: sha(fragment) });
  }
  assert.equal(f.bytesSent(), gzip.length);
  assert.deepEqual(
    f.requests.map(({ method, range, encoding }) => [method, range, encoding]),
    [
      ['HEAD', undefined, 'identity'],
      ['HEAD', undefined, 'identity'],
      ['GET', undefined, 'identity'],
      ['GET', undefined, 'identity'],
    ],
  );

  const pin = JSON.parse(JSON.stringify(plan.source));
  const [, part] = plan.chunks;
  const body = await Array.fromAsync(f.source.read(pin, { start: part.offset, end: part.offset + part.size - 1 }));
  assert.equal(sha(Buffer.concat(body)), part.sha256);
  assert.equal(f.bytesSent(), gzip.length + part.size);
  assert.deepEqual(
    f.requests.slice(-2).map(({ range }) => range),
    ['bytes=19-37', 'bytes=19-37'],
  );
});

test('resumes twice from the exact next byte without rehashing or redownloading any prefix', async (t) => {
  let gets = 0;
  const f = await fixture(t, gzip, {
    contentChange(config, req) {
      if (req.method === 'GET' && gets++ < 2) config.cut = 21;
    },
  });
  const { plan } = await inspectMonthlyRelease(f.release, { source: f.source, chunkBytes: 20 });
  assert.equal(plan.archive.sha256, sha(gzip));
  assert.equal(plan.csv.records, 3);
  assert.equal(f.bytesSent(), gzip.length);
  assert.deepEqual(
    f.requests.filter(({ method }) => method === 'GET').map(({ range }) => range),
    [undefined, undefined, `bytes=21-${gzip.length - 1}`, `bytes=21-${gzip.length - 1}`, `bytes=42-${gzip.length - 1}`, `bytes=42-${gzip.length - 1}`],
  );
});

test('refuses an invalid resumed range or a full response to the range request', async (t) => {
  for (const verdict of ['shifted', 'missing', 'total', 'whole']) {
    await t.test(verdict, async (s) => {
      const f = await fixture(s, gzip, {
        contentChange(config, req) {
          if (req.method === 'GET' && !req.headers.range) config.cut = 23;
          if (!req.headers.range) return;
          if (verdict === 'whole') config.status = 200;
          if (verdict === 'shifted') config.headers['Content-Range'] = `bytes 24-${gzip.length - 1}/${gzip.length}`;
          if (verdict === 'missing') delete config.headers['Content-Range'];
          if (verdict === 'total') config.headers['Content-Range'] = `bytes 23-${gzip.length - 1}/${gzip.length + 1}`;
        },
      });
      await assert.rejects(inspectMonthlyRelease(f.release, { source: f.source }), verdict === 'whole' ? /expected 206/ : /Content-Range/);
      assert.equal(f.requests.filter(({ isResolve, method }) => !isResolve && method === 'GET').length, 2);
    });
  }
});

test('refuses metadata drift and responses outside the closed source', async (t) => {
  const cases = [
    ['missing redirect Location', { resolveChange: (h) => delete h.Location }, /no usable redirect/],
    ['changed CDN origin', { resolveChange: (h) => (h.Location = 'http://127.0.0.1:1/other') }, /pinned content origin/],
    ['weak resolve validator', { resolveChange: (h) => (h['X-Linked-ETag'] = `W/${TAG}`) }, /strong Xet validators/],
    ['missing last-modified', { resolveChange: (h) => delete h['Last-Modified'] }, /Last-Modified/],
    ['changed release size', { resolveChange: (h) => (h['X-Linked-Size'] = '1') }, /X-Linked-Size/],
    [
      'changed resolve date after pin',
      {
        resolveChange: (h, req) => {
          if (req.method === 'GET') h['Last-Modified'] = 'Sat, 03 Oct 2026 16:25:18 GMT';
        },
      },
      /Last-Modified differs/,
    ],
    [
      'changed final ETag after pin',
      {
        contentChange: ({ headers }, req) => {
          if (req.method === 'GET') headers.ETag = `"${'b'.repeat(64)}"`;
        },
      },
      /content ETag differs/,
    ],
    [
      'wrong final response length',
      {
        contentChange: ({ headers }, req) => {
          if (req.method === 'GET') headers['Content-Length'] = '1';
        },
      },
      /Content-Length/,
    ],
    [
      'transformed body encoding',
      {
        contentChange: ({ headers }, req) => {
          if (req.method === 'GET') headers['Content-Encoding'] = 'gzip';
        },
      },
      /Content-Encoding/,
    ],
    ['other body media', { contentChange: ({ headers }) => (headers['Content-Type'] = 'text/html') }, /gzip media type/],
  ];
  for (const [name, changes, expected] of cases) {
    await t.test(name, async (s) => {
      const f = await fixture(s, gzip, changes);
      await assert.rejects(inspectMonthlyRelease(f.release, { source: f.source }), expected);
    });
  }
  const f = await fixture(t);
  await assert.rejects(f.source.pin({ ...f.release, month: '2026-08' }), /requested data month/);
  await assert.rejects(f.source.pin({ ...f.release, path: `../${PATH}` }), /invalid monthly release path/);
  await assert.rejects(f.source.pin({ ...f.release, bytes: 0 }), /archive byte length/);
  await assert.rejects(inspectMonthlyRelease({ ...f.release, bytes: 101 * CHUNK_BYTES }, { source: f.source }), /archive byte length/);
  assert.equal(f.requests.length, 0);
});

test('accepts a CSV row spanning concatenated gzip members including an empty member', async (t) => {
  const csv = `192.0.2.1,${'a'.repeat(140)}.example\n`.repeat(1500);
  const archive = Buffer.concat([gzipSync(csv.slice(0, 55)), gzipSync(''), gzipSync(csv.slice(55))]);
  const f = await fixture(t, archive);
  const first = await inspectMonthlyRelease(f.release, { source: f.source, chunkBytes: archive.length });
  const fragmented = {
    pin: async () => first.plan.source,
    async *read() {
      for (let offset = 0; offset < archive.length; offset++) yield archive.subarray(offset, offset + 1);
    },
  };
  const second = await inspectMonthlyRelease(f.release, { source: fragmented, chunkBytes: archive.length });
  assert.deepEqual(first.plan, second.plan);
  assert.deepEqual(first.plan.chunks, [{ offset: 0, size: archive.length, sha256: sha(archive) }]);
  assert.deepEqual(first.plan.csv, { records: 1500, decodedBytes: Buffer.byteLength(csv) });
  assert.equal(f.bytesSent(), archive.length);
});

test('accepts terminal zero padding as part of the compressed identity across reads and refuses nonzero data after it', async () => {
  const parts = [gzip.subarray(0, -1), gzip.subarray(-1), Buffer.alloc(30), Buffer.alloc(40)];
  const wire = Buffer.concat(parts);
  const source = (segments) => ({
    pin: async () => ({ bytes: segments.reduce((total, input) => total + input.length, 0) }),
    async *read() {
      yield* segments;
    },
  });
  const { plan } = await inspectMonthlyRelease({ bytes: wire.length, expectedSha256: sha(wire) }, { source: source(parts), chunkBytes: 17 });
  assert.equal(plan.gzip.paddingBytes, 70);
  assert.equal(plan.csv.records, 3);
  for (const part of plan.chunks) {
    assert.equal(part.sha256, sha(wire.subarray(part.offset, part.offset + part.size)));
  }
  for (const tail of [Buffer.from([1]), gzip, gzipSync('')]) {
    await assert.rejects(inspectMonthlyRelease({ bytes: wire.length + tail.length }, { source: source([...parts, tail]) }), /nonzero data after/);
  }
});

test('allows empty names and keeps only parser state across long address, name and CRLF boundaries', async (t) => {
  const prefix = '192.0.2.1,';
  const splitCrLf = `${prefix}${'a'.repeat(16 * 1024 - prefix.length - 1)}\r\n`;
  const csv = `${splitCrLf}${'9'.repeat(40_000)}.0.0.1,\n2001:db8::1,${'a'.repeat(40_000)}\n198.51.100.1,`;
  const f = await fixture(t, gzipSync(csv));
  const { plan } = await inspectMonthlyRelease(f.release, { source: f.source });
  assert.deepEqual(plan.csv, { records: 4, decodedBytes: Buffer.byteLength(csv) });
});

test('refuses bad gzip trailers, upstream overruns and decoded records outside the measured profile', async (t) => {
  const badCrc = Buffer.from(gzip);
  badCrc[badCrc.length - 8] ^= 0xff;
  const badSize = Buffer.from(gzip);
  badSize[badSize.length - 4] ^= 0xff;
  const cases = [
    ['truncation', gzip.subarray(0, -1), { code: 'Z_BUF_ERROR' }],
    ['corrupt gzip CRC', badCrc, { code: 'Z_DATA_ERROR' }],
    ['corrupt gzip ISIZE', badSize, { code: 'Z_DATA_ERROR' }],
    ['trailing garbage', Buffer.concat([gzip, Buffer.from('junk')]), { code: 'Z_DATA_ERROR' }],
    ['extra CSV field', gzipSync('192.0.2.1,x.example,cname.example\n'), /decoded row 1/],
    ['invalid first field', gzipSync('ip,name\n'), /decoded row 1/],
    ['empty CSV', gzipSync(''), /no records/],
    ['non-ASCII name', gzipSync('192.0.2.1,ñ.example\n'), /decoded row 1/],
    ['control byte after a decoder buffer boundary', gzipSync(`192.0.2.1,${'x'.repeat(40_000)}\u0000\n`), /decoded row 1/],
    ['invalid partial IPv4 first field', gzipSync(`${'9'.repeat(40_000)}.0.1,example\n`), /decoded row 1/],
    ['bare terminal CR', gzipSync('192.0.2.1,example.test\r'), /bare CR/],
  ];
  for (const [name, payload, expected] of cases) {
    await t.test(name, async (s) => {
      const f = await fixture(s, payload);
      await assert.rejects(inspectMonthlyRelease(f.release, { source: f.source }), expected);
      assert.equal(f.requests.filter(({ isResolve, method }) => !isResolve && method === 'GET').length, 1);
    });
  }
  const extra = await fixture(t, gzip, {
    contentChange(cfg, req) {
      if (req.method === 'GET') cfg.body = Buffer.concat([cfg.body, Buffer.from('extra')]);
    },
  });
  await assert.rejects(inspectMonthlyRelease(extra.release, { source: extra.source }), /Parse Error/);
});

test('stops an injected source at the first compressed overrun and rejects a short source', async () => {
  let buffers = 0;
  let released = false;
  const source = {
    pin: async () => ({ bytes: gzip.length }),
    async *read() {
      try {
        for (let i = 0; i < 1000; i++) {
          buffers++;
          yield Buffer.from(gzip);
        }
      } finally {
        released = true;
      }
    },
  };
  await assert.rejects(inspectMonthlyRelease({ bytes: gzip.length }, { source, chunkBytes: 2 }), /exceeds the pinned archive length/);
  assert.equal(buffers, 2);
  assert.equal(released, true);
  await assert.rejects(
    inspectMonthlyRelease(
      { bytes: gzip.length + 1 },
      {
        source: {
          pin: async () => ({ bytes: gzip.length + 1 }),
          async *read() {
            yield gzip;
          },
        },
      },
    ),
    /ended before the pinned archive length/,
  );
});

test('checks optional supplied release validators and treats the listing upload date separately', async (t) => {
  const f = await fixture(t);
  const lastModified = '2026-10-02T16:25:18Z';
  await assert.rejects(f.source.pin({ ...f.release, xetHash: '0'.repeat(64) }), /Xet hash differs/);
  await assert.rejects(f.source.pin({ ...f.release, lastModified: '2026-10-01T16:25:18Z' }), /Last-Modified differs/);
  await assert.rejects(f.source.pin({ ...f.release, lastModified: MODIFIED }), /invalid supplied resolve Last-Modified/);
  assert.deepEqual(
    f.requests.map(({ method, isResolve }) => [method, isResolve]),
    [
      ['HEAD', true],
      ['HEAD', true],
    ],
  );
  const pin = await f.source.pin({ ...f.release, xetHash: XET, lastModified, uploadedAt: '2026-10-03T14:10:06.063Z' });
  assert.equal(pin.xetHash, XET);
  assert.equal(pin.lastModified, lastModified);
});

test('retries transient resolve and CDN HEAD errors from the stable URL and enforces the attempt bound', async (t) => {
  let firstResolveHead = true;
  let firstCdnHead = true;
  const f = await fixture(t, gzip, {
    resolveChange(h, req) {
      if (req.method !== 'HEAD' || !firstResolveHead) return;
      firstResolveHead = false;
      h['Retry-After'] = '0';
      return 503;
    },
    contentChange(config, req) {
      if (req.method !== 'HEAD' || !firstCdnHead) return;
      firstCdnHead = false;
      config.headers['Retry-After'] = '0';
      config.status = 429;
    },
  });
  const pin = await f.source.pin(f.release);
  assert.equal(pin.bytes, gzip.length);
  assert.deepEqual(
    f.requests.map(({ isResolve }) => isResolve),
    [true, true, false, true, false],
  );
  assert.equal(f.bytesSent(), 0);

  const capped = await fixture(t, gzip, { maxHeadRetries: 1, resolveChange: () => 503 });
  await assert.rejects(capped.source.pin(capped.release), /resolve HTTP 503/);
  assert.deepEqual(
    capped.requests.map(({ isResolve }) => isResolve),
    [true, true],
  );
});

test('refuses wrong independent digest or record count and enforces the decoded byte budget', async (t) => {
  const f = await fixture(t);
  const run = (release, opts) => inspectMonthlyRelease({ ...f.release, ...release }, { source: f.source, ...opts });
  await assert.rejects(run({ expectedSha256: XET }), /compressed SHA-256 differs/);
  await assert.rejects(run({ expectedRecords: 4 }), /decoded record count differs/);
  await assert.rejects(run({}, { maxDecodedBytes: 20 }), /decoded byte budget exceeded/);
});

test('fails an incomplete transfer after the retry budget and honors cancellation before any body read', async (t) => {
  const f = await fixture(t, gzip, {
    maxResumes: 0,
    contentChange(config, req) {
      if (req.method === 'GET') config.cut = 10;
    },
  });
  await assert.rejects(inspectMonthlyRelease(f.release, { source: f.source }), { code: 'ECONNRESET' });
  assert.equal(f.bytesSent(), 10);
  await assert.rejects(inspectMonthlyRelease(f.release, { source: f.source, signal: AbortSignal.abort() }), { code: 'ABORT_ERR' });
  assert.equal(f.bytesSent(), 10);
});
