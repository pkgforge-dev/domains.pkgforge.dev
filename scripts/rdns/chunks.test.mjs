import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, lstat, mkdtemp, readFile, readdir, rename, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { artifactType } from '../../packages/ghcr/src/layout.ts';
import { TITLE } from '../../packages/ghcr/src/reader.ts';
import { consumeMonthlyChunks, monthlyPlanIdentity } from './chunks.mjs';
import { CHUNK_BYTES, inspectMonthlyRelease, MAX_CHUNKS, monthlySource } from './monthly.mjs';

const DAY = 'Fri, 02 Oct 2026 16:25:18 GMT';
const REPOSITORY = 'pkgforge-dev/domains.pkgforge.dev/obs';
const MONTH_TAG = 'thc-rdns.202609';
const ARCHIVE = Buffer.concat([gzipSync('192.0.2.1,first.example\n2001:db8::1,second.example\n'), Buffer.alloc(74)]);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const digest = (bytes) => `sha256:${hash(bytes)}`;

async function workDirectory(t, name) {
  const path = await mkdtemp(join(tmpdir(), name));
  t.after(async () => {
    for (const file of await readdir(path)) await unlink(join(path, file));
    await rmdir(path);
  });
  return path;
}

async function fixture(t) {
  const directory = await workDirectory(t, 'dom042-local-');
  const ranges = [];
  const calls = [];
  const state = { xet: 'a'.repeat(64), day: DAY, mutate: null, range: null };
  const server = createServer((req, res) => {
    const tag = `"${state.xet}"`;
    calls.push([req.method, req.url.startsWith('/resolve/')]);
    if (req.url.startsWith('/resolve/')) {
      res
        .writeHead(302, {
          Location: '/archive?signed=fixture',
          'X-Linked-Size': ARCHIVE.length,
          'X-Linked-ETag': tag,
          'X-Xet-Hash': state.xet,
          'Last-Modified': state.day,
        })
        .end();
      return;
    }
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '') ?? ['', '0', String(ARCHIVE.length - 1)];
    const start = Number(from);
    const end = Number(to);
    const payload = Buffer.from(ARCHIVE.subarray(start, end + 1));
    const headers = { 'Accept-Ranges': 'bytes', 'Content-Type': 'application/gzip', 'Content-Length': payload.length, ETag: tag };
    if (req.headers.range) headers['Content-Range'] = state.range ?? `bytes ${start}-${end}/${ARCHIVE.length}`;
    if (req.method === 'GET') {
      ranges.push([start, end]);
      state.mutate?.(payload);
    }
    res.writeHead(req.headers.range ? 206 : 200, headers).end(req.method === 'HEAD' ? undefined : payload);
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
  const source = monthlySource({ resolveBase: `${url}/resolve/`, contentOrigin: url, maxResumes: 0 });
  const { plan } = await inspectMonthlyRelease({ month: '2026-09', path: '2026/10/rdns-sept.csv.gz', bytes: ARCHIVE.length, expectedSha256: hash(ARCHIVE) }, { source, chunkBytes: 23 });
  ranges.length = 0;
  calls.length = 0;
  const options = { approvedSha256: hash(JSON.stringify(plan)), approvedTarget: { repository: REPOSITORY, monthTag: MONTH_TAG }, directory, source };
  return { calls, ranges, plan, options, state };
}

function manifestOf(expected, change = (manifest) => manifest) {
  const config = Buffer.from('{}');
  const raw = change({
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    artifactType: artifactType('rawchunk'),
    config: { mediaType: 'application/vnd.oci.empty.v1+json', size: config.length, digest: digest(config) },
    annotations: { 'dev.pkgforge.domains.sha256': expected.layer.digest.slice(7) },
    layers: [structuredClone(expected.layer)],
  });
  return Buffer.from(JSON.stringify(raw));
}

function observations({ target: { repository, tag } }, byTag, byDigest = byTag) {
  return {
    byTag: { repository, reference: tag, bytes: byTag, digest: digest(byTag) },
    byDigest: { repository, reference: digest(byTag), bytes: byDigest, digest: digest(byDigest) },
  };
}

async function readChunk({ read }) {
  const buffers = [];
  for await (const bytes of read()) buffers.push(bytes);
  return Buffer.concat(buffers);
}

async function registry(t) {
  const directory = await workDirectory(t, 'dom042-registry-fixture-');
  const tagPath = ({ repository, tag }) => join(directory, `${repository.replaceAll('/', '_')}.${tag}.ref`);
  const digestPath = ({ repository }, reference) => join(directory, `${repository.replaceAll('/', '_')}.${reference.slice(7)}.json`);
  return {
    async observe({ target }) {
      let reference;
      try {
        reference = await readFile(tagPath(target), 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
      const byTag = await readFile(digestPath(target, reference));
      const byDigest = await readFile(digestPath(target, digest(byTag)));
      return observations({ target }, byTag, byDigest);
    },
    async put(expected) {
      const bytes = await readChunk(expected);
      assert.equal(bytes.length, expected.layer.size);
      assert.equal(digest(bytes), expected.layer.digest);
      assert.deepEqual(bytes, ARCHIVE.subarray(expected.offset, expected.offset + expected.layer.size));
      const manifest = manifestOf(expected);
      const reference = digest(manifest);
      await writeFile(digestPath(expected.target, reference), manifest, { flag: 'wx' });
      await writeFile(tagPath(expected.target), reference, { flag: 'wx' });
    },
  };
}

test('stages one exact file at a time, handles duplicate payloads by position and reuses verified receipts', async (t) => {
  const f = await fixture(t);
  const remote = await registry(t);
  const before = new Set();
  const stageFiles = [];
  const receipts = await consumeMonthlyChunks(f.plan, {
    ...f.options,
    ...remote,
    async put(expected) {
      const { index, layer } = expected;
      assert(!before.has(index));
      before.add(index);
      assert.equal(expected.path, undefined);
      const inFlight = await readdir(f.options.directory);
      assert.equal(inFlight.length, 1);
      const path = join(f.options.directory, inFlight[0], layer.annotations[TITLE]);
      assert.deepEqual(await readdir(dirname(path)), [basename(path)]);
      stageFiles.push(path);
      await remote.put(expected);
    },
  });
  assert.equal(receipts.length, f.plan.chunks.length);
  assert(new Set(receipts.map((item) => item.layer.digest)).size < receipts.length);
  assert.deepEqual(
    f.ranges,
    f.plan.chunks.map(({ offset, size }) => [offset, offset + size - 1]),
  );
  assert.deepEqual(
    receipts.map((item) => item.index),
    f.plan.chunks.map((_, index) => index),
  );
  for (const [index, receipt] of receipts.entries()) {
    assert.equal(receipt.planSha256, f.options.approvedSha256);
    assert.deepEqual(receipt.target, { repository: REPOSITORY, tag: `${MONTH_TAG}.c${String(index).padStart(2, '0')}` });
    assert.equal(receipt.artifactType, artifactType('rawchunk'));
    assert.equal(receipt.layer.digest, `sha256:${f.plan.chunks[index].sha256}`);
    assert.equal(receipt.manifestDigest, (await remote.observe(receipt)).byTag.digest);
  }
  for (const path of stageFiles) await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.deepEqual(await readdir(f.options.directory), []);
  f.ranges.length = 0;
  const repeated = await consumeMonthlyChunks(f.plan, {
    ...f.options,
    ...remote,
    directory: join(f.options.directory, 'absent-stage-base'),
    put: () => assert.fail('duplicate put'),
  });
  assert.deepEqual(repeated, receipts);
  assert.deepEqual(f.ranges, []);
});

test('refuses invalid names, ranges, metadata and approval before fetching or observing', async (t) => {
  const f = await fixture(t);
  const bad = (edit) => {
    const value = structuredClone(f.plan);
    edit(value);
    return value;
  };
  const options = { ...f.options, observe: () => assert.fail('readback'), put: () => assert.fail('put') };
  const cases = [
    [
      'overlap',
      (p) => {
        p.chunks[1].offset--;
      },
      /offset or size/,
    ],
    [
      'invalid length',
      (p) => {
        p.chunks[0].size++;
      },
      /offset or size/,
    ],
    [
      'extra chunk',
      (p) => {
        p.chunks.push(p.chunks[0]);
      },
      /chunk count/,
    ],
    [
      'oversized chunk bound',
      (p) => {
        p.chunkBytes = CHUNK_BYTES + 1;
      },
      /chunk byte limit/,
    ],
    [
      'too many required chunks',
      (p) => {
        p.archive.bytes = p.chunkBytes * MAX_CHUNKS + 1;
      },
      /archive length/,
    ],
    [
      'directory escape',
      (p) => {
        p.source.path = '../rdns-sept.csv.gz';
      },
      /release path/,
    ],
    [
      'filename override',
      (p) => {
        p.chunks[0].title = '../../anything';
      },
      /chunk 0 fields/,
    ],
    [
      'unknown field',
      (p) => {
        p.fetchedAt = '2026-11-29T11:30:00Z';
      },
      /monthly plan fields/,
    ],
    [
      'wrong archive bytes',
      (p) => {
        p.source.bytes--;
      },
      /source pin length/,
    ],
    [
      'bad ETag',
      (p) => {
        p.source.etag = 'W/"example"';
      },
      /source ETag/,
    ],
    [
      'different origin',
      (p) => {
        p.source.contentOrigin = 'https://another.example';
      },
      /supported origins/,
    ],
    [
      'signed URL',
      (p) => {
        p.source.url += '&fixture=secret';
      },
      /URL or content origin/,
    ],
  ];
  for (const [name, edit, verdict] of cases) await t.test(name, () => assert.rejects(consumeMonthlyChunks(bad(edit), options), verdict));
  const tampered = bad((p) => {
    p.archive.sha256 = 'b'.repeat(64);
  });
  await assert.rejects(consumeMonthlyChunks(tampered, options), /approved SHA-256/);
  const ordered = monthlyPlanIdentity(f.plan);
  const shuffled = Object.fromEntries(Object.entries(f.plan).reverse());
  assert.equal(monthlyPlanIdentity(shuffled).sha256, ordered.sha256);
  assert.ok(Object.isFrozen(ordered.plan.chunks[0]));
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await readdir(f.options.directory), []);
});

test('re-pins the original release before using an existing receipt', async (t) => {
  const f = await fixture(t);
  for (const field of ['xet', 'day']) {
    f.calls.length = 0;
    f.state.xet = field === 'xet' ? 'c'.repeat(64) : 'a'.repeat(64);
    f.state.day = field === 'day' ? 'Sat, 03 Oct 2026 16:25:18 GMT' : DAY;
    await assert.rejects(
      consumeMonthlyChunks(f.plan, { ...f.options, observe: () => assert.fail('readback'), put: () => assert.fail('put') }),
      field === 'xet' ? /Xet hash differs/ : /Last-Modified differs/,
    );
    assert.deepEqual(f.calls, [['HEAD', true]]);
  }
});

test('checks exact staged bytes even under unchanged HTTP headers and refuses a shifted Content-Range', async (t) => {
  const f = await fixture(t);
  const sentinel = join(f.options.directory, 'chunk.000');
  await writeFile(sentinel, 'other caller');
  const callbacks = { observe: () => null, put: () => assert.fail('put before verification') };
  f.state.mutate = (bytes) => {
    bytes[0] ^= 1;
  };
  await assert.rejects(consumeMonthlyChunks(f.plan, { ...f.options, ...callbacks }), /staged bytes differ/);
  f.state.mutate = null;
  f.state.range = `bytes 1-23/${ARCHIVE.length}`;
  await assert.rejects(consumeMonthlyChunks(f.plan, { ...f.options, ...callbacks }), /Content-Range differs/);
  assert.equal(await readFile(sentinel, 'utf8'), 'other caller');
  assert.deepEqual(await readdir(f.options.directory), ['chunk.000']);
});

test('refuses overlong or short injected ranges and rolls back the partial file', async (t) => {
  const f = await fixture(t);
  for (const adjustment of [-1, 1]) {
    let closed = false;
    const source = {
      pin: f.options.source.pin,
      async *read(_pin, { start, end }) {
        try {
          yield ARCHIVE.subarray(start, start + 4);
          yield ARCHIVE.subarray(start + 4, end + 1 + adjustment);
        } finally {
          closed = true;
        }
      },
    };
    await assert.rejects(consumeMonthlyChunks(f.plan, { ...f.options, source, observe: () => null, put: () => assert.fail('put') }), adjustment < 0 ? /ended before/ : /exceeded/);
    assert(closed);
    assert.deepEqual(await readdir(f.options.directory), []);
  }
});

test('a same-annotation manifest must still match the actual layer and independently observed digest', async (t) => {
  const f = await fixture(t);
  const cases = [
    [
      'wrong layer digest',
      (layer) => {
        layer.digest = `sha256:${'d'.repeat(64)}`;
      },
    ],
    [
      'wrong layer length',
      (layer) => {
        layer.size++;
      },
    ],
    [
      'wrong layer title',
      (layer) => {
        layer.annotations[TITLE] = '../chunk.000';
      },
    ],
    [
      'wrong layer media type',
      (layer) => {
        layer.mediaType = 'application/gzip';
      },
    ],
    [
      'external layer location',
      (layer) => {
        layer.urls = ['https://another.example/chunk.000'];
      },
    ],
  ];
  for (const [name, alter] of cases) {
    await t.test(name, async () => {
      await assert.rejects(
        consumeMonthlyChunks(f.plan, {
          ...f.options,
          observe: (expected) =>
            observations(
              expected,
              manifestOf(expected, (manifest) => {
                alter(manifest.layers[0]);
                return manifest;
              }),
            ),
          put: () => assert.fail('put over an existing descriptor'),
        }),
        /exact planned layer descriptor/,
      );
    });
  }
  await assert.rejects(
    consumeMonthlyChunks(f.plan, {
      ...f.options,
      observe: (expected) =>
        observations(
          expected,
          manifestOf(expected),
          manifestOf(expected, (manifest) => ({ ...manifest, annotations: {} })),
        ),
      put: () => assert.fail('put over a raced tag'),
    }),
    /observations disagree/,
  );
  await assert.rejects(
    consumeMonthlyChunks(f.plan, {
      ...f.options,
      observe(expected) {
        const result = observations(expected, manifestOf(expected));
        result.byTag.digest = `sha256:${'e'.repeat(64)}`;
        return result;
      },
      put: () => assert.fail('put over a broken readback'),
    }),
    /invalid manifest bytes or digest/,
  );
  assert.deepEqual(f.ranges, []);
});

test('refuses an OCI index alias even when it refers to the exact planned chunk manifest', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    consumeMonthlyChunks(f.plan, {
      ...f.options,
      observe(expected) {
        const artifact = manifestOf(expected);
        return observations(
          expected,
          Buffer.from(
            JSON.stringify({
              schemaVersion: 2,
              mediaType: 'application/vnd.oci.image.index.v1+json',
              artifactType: artifactType('rawchunk'),
              manifests: [{ mediaType: 'application/vnd.oci.image.manifest.v1+json', size: artifact.length, digest: digest(artifact) }],
            }),
          ),
        );
      },
      put: () => assert.fail('put over an OCI index'),
    }),
    /exact planned layer descriptor/,
  );
  assert.deepEqual(f.ranges, []);
});

test('requires an approved canonical OCI target and binds both observations to it', async (t) => {
  const f = await fixture(t);
  const approvedTarget = { repository: REPOSITORY, monthTag: `${MONTH_TAG}.${f.plan.archive.sha256.slice(0, 12)}` };
  for (const target of [
    undefined,
    { ...approvedTarget, repository: `${REPOSITORY}-other` },
    { ...approvedTarget, monthTag: 'thc-rdns.202608' },
    { ...approvedTarget, monthTag: `${MONTH_TAG}.000000000000` },
  ]) {
    await assert.rejects(
      consumeMonthlyChunks(f.plan, {
        ...f.options,
        approvedTarget: target,
        observe: () => assert.fail('observation before target approval'),
        put: () => assert.fail('put before target approval'),
      }),
      /approved OCI target/,
    );
  }
  assert.deepEqual(f.calls, []);
  const wrongObservations = [
    ['byTag', 'reference', 'thc-rdns.202608.c00'],
    ['byTag', 'reference', `${MONTH_TAG}.c00`],
    ['byTag', 'reference', `${approvedTarget.monthTag}.c01`],
    ['byTag', 'repository', `${REPOSITORY}-other`],
    ['byDigest', 'repository', `${REPOSITORY}-other`],
    ['byDigest', 'reference', `${approvedTarget.monthTag}.c00`],
  ];
  for (const [lookup, field, value] of wrongObservations) {
    await assert.rejects(
      consumeMonthlyChunks(f.plan, {
        ...f.options,
        approvedTarget,
        observe(expected) {
          const found = observations(expected, manifestOf(expected));
          found[lookup][field] = value;
          return found;
        },
        put: () => assert.fail('put over a conflicting target'),
      }),
      /OCI target differs/,
    );
  }
  const receipts = await consumeMonthlyChunks(f.plan, {
    ...f.options,
    approvedTarget,
    observe: (expected) => observations(expected, manifestOf(expected)),
    put: () => assert.fail('put over a verified target'),
  });
  assert.equal(receipts.length, f.plan.chunks.length);
  assert.deepEqual(receipts[0].target, { repository: REPOSITORY, tag: `${approvedTarget.monthTag}.c00` });
  assert.deepEqual(f.ranges, []);
});

test('rejects an oversized manifest before parsing its body', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    consumeMonthlyChunks(f.plan, {
      ...f.options,
      observe(expected) {
        const found = observations(expected, manifestOf(expected));
        found.byTag.bytes = new Uint8Array(4 * 1024 * 1024 + 1);
        return found;
      },
      put: () => assert.fail('put over an oversized tag response'),
    }),
    /invalid manifest bytes or digest/,
  );
  assert.deepEqual(f.ranges, []);
});

test('resumes after interrupted staging or after a put lands without returning a receipt', async (t) => {
  const f = await fixture(t);
  const remote = await registry(t);
  const source = {
    pin: f.options.source.pin,
    async *read(pin, opts) {
      if (opts.start === f.plan.chunkBytes) {
        yield ARCHIVE.subarray(opts.start, opts.start + 5);
        throw new Error('simulated interruption');
      }
      yield* f.options.source.read(pin, opts);
    },
  };
  await assert.rejects(consumeMonthlyChunks(f.plan, { ...f.options, ...remote, source }), /simulated interruption/);
  assert.deepEqual(await readdir(f.options.directory), []);
  f.ranges.length = 0;
  await assert.rejects(
    consumeMonthlyChunks(f.plan, {
      ...f.options,
      ...remote,
      async put(expected) {
        assert.equal(expected.index, 1);
        await remote.put(expected);
        throw new Error('lost result after durable put');
      },
    }),
    /lost result after durable put/,
  );
  assert.deepEqual(f.ranges, [[f.plan.chunkBytes, 2 * f.plan.chunkBytes - 1]]);
  assert.deepEqual(await readdir(f.options.directory), []);
  f.ranges.length = 0;
  const final = await consumeMonthlyChunks(f.plan, { ...f.options, ...remote });
  assert.deepEqual(
    final.map((receipt) => receipt.index),
    f.plan.chunks.map((_, index) => index),
  );
  assert.deepEqual(
    f.ranges,
    f.plan.chunks.slice(2).map(({ offset, size }) => [offset, offset + size - 1]),
  );
});

test('interrupted cleanup refuses to follow a replacement staging directory', async (t) => {
  const f = await fixture(t);
  const outside = await workDirectory(t, 'dom042-other-caller-');
  const title = 'chunk.000';
  const sentinel = join(outside, title);
  const moved = join(f.options.directory, 'moved-stage');
  const movedFile = join(outside, 'moved-file');
  await writeFile(sentinel, 'other caller');
  let stage;
  let directoryMoved = false;
  let linked = false;
  try {
    await assert.rejects(
      consumeMonthlyChunks(f.plan, {
        ...f.options,
        observe: () => null,
        async put() {
          const [name] = await readdir(f.options.directory);
          stage = join(f.options.directory, name);
          await rename(join(stage, title), movedFile);
          await rename(stage, moved);
          directoryMoved = true;
          await symlink(outside, stage, 'junction');
          linked = true;
          throw new Error('simulated interruption after scratch moved');
        },
      }),
      /scratch retained for inspection.+staging directory was replaced or moved/,
    );
    assert.equal(await readFile(sentinel, 'utf8'), 'other caller');
    assert.deepEqual(await readFile(movedFile), ARCHIVE.subarray(0, f.plan.chunkBytes));
  } finally {
    if (linked) await unlink(stage);
    if (directoryMoved) await rmdir(moved);
  }
});

test('preserves a same-bytes hard link that replaced the original staged file', async (t) => {
  const f = await fixture(t);
  const outside = await workDirectory(t, 'dom042-other-file-');
  const external = join(outside, 'external');
  const moved = join(outside, 'moved');
  const data = ARCHIVE.subarray(0, f.plan.chunkBytes);
  await writeFile(external, data);
  let path;
  const source = {
    pin: f.options.source.pin,
    async *read() {
      yield data;
      const [name] = await readdir(f.options.directory);
      path = join(f.options.directory, name, 'chunk.000');
      await rename(path, moved);
      await link(external, path);
    },
  };
  try {
    await assert.rejects(
      consumeMonthlyChunks(f.plan, {
        ...f.options,
        source,
        observe: () => null,
        put: () => assert.fail('put received a substituted file'),
      }),
      /scratch retained for inspection.+staged file was replaced, moved or linked/,
    );
    assert.equal((await lstat(path, { bigint: true })).ino, (await lstat(external, { bigint: true })).ino);
    assert.notEqual((await lstat(path, { bigint: true })).ino, (await lstat(moved, { bigint: true })).ino);
    assert.deepEqual(await readFile(moved), data);
    assert.deepEqual(await readFile(external), data);
  } finally {
    if (path) {
      await unlink(path);
      await rmdir(dirname(path));
    }
  }
});

test('the uploader must exhaust the original file reader before returning', async (t) => {
  const f = await fixture(t);
  let observations = 0;
  await assert.rejects(
    consumeMonthlyChunks(f.plan, {
      ...f.options,
      observe() {
        observations++;
        return null;
      },
      async put({ read }) {
        for await (const bytes of read()) {
          assert.deepEqual(bytes, ARCHIVE.subarray(0, f.plan.chunkBytes));
          break;
        }
        await assert.rejects(async () => {
          for await (const _bytes of read()) {
            /* The second reader must throw. */
          }
        }, /available once/);
      },
    }),
    /put returned before reading the complete verified chunk/,
  );
  assert.equal(observations, 1);
  assert.deepEqual(await readdir(f.options.directory), []);
});

test('rejects a same-size overwrite of the original file during put before a fixture commit', async (t) => {
  const f = await fixture(t);
  let committed = false;
  let observations = 0;
  await assert.rejects(
    consumeMonthlyChunks(f.plan, {
      ...f.options,
      observe() {
        observations++;
        return null;
      },
      async put(expected) {
        const [stage] = await readdir(f.options.directory);
        const path = join(f.options.directory, stage, 'chunk.000');
        const old = await lstat(path, { bigint: true });
        await writeFile(path, Buffer.alloc(f.plan.chunkBytes, 0x7f));
        const changed = await lstat(path, { bigint: true });
        assert.equal(changed.ino, old.ino);
        assert.equal(changed.size, old.size);
        await readChunk(expected);
        committed = true;
      },
    }),
    /staged bytes differ from their approved digest or size/,
  );
  assert.equal(committed, false);
  assert.equal(observations, 1);
  assert.deepEqual(await readdir(f.options.directory), []);
});

test('a put alone cannot produce a receipt or advance the serial loop', async (t) => {
  const f = await fixture(t);
  const seen = [];
  await assert.rejects(
    consumeMonthlyChunks(f.plan, {
      ...f.options,
      observe: () => null,
      async put(expected) {
        await readChunk(expected);
        seen.push(expected.index);
      },
    }),
    /absent after put/,
  );
  assert.deepEqual(seen, [0]);
  assert.deepEqual(await readdir(f.options.directory), []);
});
