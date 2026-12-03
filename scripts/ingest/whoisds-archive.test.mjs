import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { parse } from 'yaml';
import { USER_AGENT } from '@domains/core';
import { checkText } from '../check-workflows.mjs';
import { CREATED, TITLE } from '../ghcr/push.mjs';
import { anonymousReader } from '../ghcr/check-public.mjs';
import { BASH, runStep } from '../lib/workflow-step.mjs';
import { call, copied, inRegistry } from './fixture.mjs';
import { EXIT, main } from './whoisds-archive.mjs';
import { ANCHOR_TITLE, CAPTURE_TITLE, ZIP_TITLE, captureTag, digest, encode, inspect, payloadTag, zipUrl } from './whoisds/model.mjs';

const D25 = '2026-11-25';
const D26 = '2026-11-26';
const D27 = '2026-11-27';
const D28 = '2026-11-28';
const NOW = '2026-11-28T01:10:05.345Z';
const LATER = '2026-11-29T01:10:05Z';
const source = (day) => new URL(`./fixtures/whoisds-archive/whoisds-${day}.zip`, import.meta.url);
const [zip25, zip26] = await Promise.all([readFile(source(D25)), readFile(source(D26))]);
const raw25 = 'c7c30309f632f255eb0f78a3884278f8b5b834c781cea16dfe4fd1c69d53d6be';
const raw26 = 'e22cc31de2a4bcaf212bea748ccdcd6bdc8da8ea02d92ac9aac977f3decda13b';
const payload25 = '84e9064f2de258cc5f118db793fe905a6534f83f8e3239db7a0872c124d8fa61';
const payload26 = '7255961ac24c57d7b1b38a1b059838b9670aafa7d7bf5fa184aeeba0e437f371';
const forbidden = () => assert.fail('publication must not call the WhoisDS source door');

function publisher(day, content, seen = []) {
  return async (url, init) => {
    assert.equal(url, zipUrl(day));
    assert.equal(new Headers(init.headers).get('user-agent'), USER_AGENT);
    assert.equal(new Headers(init.headers).get('accept-encoding'), 'identity');
    assert.equal(new Headers(init.headers).has('authorization'), false);
    assert.equal(init.redirect, 'manual');
    seen.push(url);
    if (content instanceof Response) return content;
    return new Response(content, { headers: { 'content-length': String(content.length) } });
  };
}

async function stage(tmp, day, zip, { at = NOW, label = day, status = EXIT.ok } = {}) {
  const dir = join(tmp, label);
  const seen = [];
  const run = await call(main, ['stage', '--day', day, '--out', dir], { now: at, extra: { fetch: publisher(day, zip, seen) } });
  assert.equal(run.code, status, run.text);
  assert.deepEqual(seen, [zipUrl(day)]);
  return { dir, rows: run.out.map((line) => JSON.parse(line)), err: run.err };
}

const publish = (reg, day, dir, extra = {}) => call(main, ['publish', '--day', day, '--stage', dir], { reg, now: LATER, extra: { fetch: forbidden, ...extra } });
const resume = (reg, day, sha256, extra = {}) => call(main, ['resume', '--day', day, '--zip-sha256', sha256], { reg, now: LATER, extra: { fetch: forbidden, ...extra } });
const verify = (reg, day, sha256) => call(main, ['verify', '--day', day, '--zip-sha256', sha256], { reg, extra: { fetch: forbidden } });
const summary = (r) => r.out.map((line) => JSON.parse(line));
const safeWrap = (zip) => {
  const bytes = Buffer.from(zip);
  const end = bytes.length - 22;
  const central = bytes.readUInt32LE(end + 16);
  const time = (8 << 11) | (22 << 5) | 2;
  bytes.writeUInt16LE(time, 10);
  bytes.writeUInt16LE(time, central + 12);
  return bytes;
};

function storedZip(text, { comment = '' } = {}) {
  const bytes = Buffer.from(text);
  const name = Buffer.from('domain-names.txt');
  const note = Buffer.from(comment);
  const date = ((2026 - 1980) << 9) | (11 << 5) | 26;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(date, 12);
  local.writeUInt32LE(crc32(bytes), 14);
  local.writeUInt32LE(bytes.length, 18);
  local.writeUInt32LE(bytes.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(date, 14);
  central.writeUInt32LE(crc32(bytes), 16);
  central.writeUInt32LE(bytes.length, 20);
  central.writeUInt32LE(bytes.length, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + bytes.length, 16);
  end.writeUInt16LE(note.length, 20);
  return Buffer.concat([local, name, bytes, central, name, end, note]);
}

test('manual workflow stages only for capture and routes both writes through the same token-bearing step', async () => {
  const path = new URL('../../.github/workflows/ingest-whoisds-archive.yml', import.meta.url);
  const yaml = await readFile(path, 'utf8');
  assert.deepEqual(checkText(yaml, '.github/workflows/ingest-whoisds-archive.yml'), []);
  const workflow = parse(yaml);
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs), ['day', 'operation', 'zip_sha256']);
  assert.deepEqual(inputs.operation.options, ['capture', 'resume']);
  assert.equal(inputs.operation.default, 'capture');
  assert.deepEqual(workflow.permissions, {});
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
  assert.equal(workflow.jobs.ingest.if, "github.ref == 'refs/heads/main'");
  const steps = workflow.jobs.ingest.steps;
  assert.equal(steps.filter((step) => step.env?.REGISTRY_TOKEN).length, 1);
  const writer = steps.find((step) => step.env?.REGISTRY_TOKEN);
  assert.equal(writer.env.REGISTRY_TOKEN, '${{ github.token }}');
  assert.match(writer.run, /publish --day/);
  assert.match(writer.run, /resume --day "\$PATH_DAY" --zip-sha256 "\$ZIP_SHA256"/);
  const collector = steps.find((step) => step.run?.includes(' stage --day'));
  assert.equal(collector.if, "inputs.operation == 'capture' && inputs.zip_sha256 == ''");
  assert.match(collector.run, /--out "\$RUNNER_TEMP\/whoisds-archive"/);
});

test('actual recorded ZIPs keep the first verified capture at one payload identity through later wrappers and retries', () =>
  inRegistry(async (reg, tmp) => {
    const a = await stage(tmp, D25, zip25);
    const b = await stage(tmp, D26, zip26);
    const output25 = await publish(reg, D25, a.dir);
    const output26 = await publish(reg, D26, b.dir);
    assert.equal(output25.code, EXIT.ok, output25.text);
    assert.equal(output26.code, EXIT.ok, output26.text);
    const [aReceipt] = summary(output25);
    const [bReceipt] = summary(output26);
    const expected = [captureTag(D25, raw25), payloadTag(payload25), captureTag(D26, raw26), payloadTag(payload26)];
    assert.deepEqual(copied(reg), expected);
    assert.equal(aReceipt.rawSha256, raw25);
    assert.equal(aReceipt.payloadSha256, payload25);
    assert.equal(bReceipt.rawSha256, raw26);
    assert.equal(bReceipt.payloadSha256, payload26);
    const manifest = JSON.parse(reg.w.manifests.get(`obs:${bReceipt.captureTag}`));
    const raw = Buffer.from(reg.bytes.get(`sha256:${raw26}`));
    const capture = JSON.parse(Buffer.from(reg.bytes.get(manifest.layers[1].digest)));
    assert.deepEqual(
      manifest.layers.map((layer) => layer.annotations[TITLE]),
      [ZIP_TITLE, CAPTURE_TITLE],
    );
    assert.ok(manifest.annotations[CREATED] === '2026-11-28T01:10:05Z');
    assert.equal(capture.capturedAt, NOW);
    assert.equal(capture.payload.civilStamp, '2026-11-26T19:11:52');
    assert.deepEqual(capture.sample, { cap: 70_000, rows: 70_000 });
    assert.deepEqual(raw, zip26);
    assert.equal(reg.w.manifests.get(`obs:${bReceipt.captureManifest}`), reg.w.manifests.get(`obs:${bReceipt.captureTag}`));
    assert.equal('observationDay' in capture, false);

    assert.equal(reg.w.manifests.size, 8);

    const altered = safeWrap(zip26);
    const wrapped = await stage(tmp, D27, altered);
    const other = await publish(reg, D27, wrapped.dir);
    assert.equal(other.code, EXIT.ok, other.text);
    const [duplicated] = summary(other);
    assert.deepEqual(copied(reg), [...expected, captureTag(D27, digest(altered))]);
    assert.equal(duplicated.payloadManifest, bReceipt.payloadManifest);
    assert.equal(duplicated.firstCaptureManifest, bReceipt.captureManifest);
    assert.equal(duplicated.pathDay, D27);
    assert.deepEqual(Buffer.from(reg.bytes.get(`sha256:${digest(altered)}`)), altered);

    const sameRawNewPath = await stage(tmp, D28, zip26);
    const sameRaw = await publish(reg, D28, sameRawNewPath.dir);
    assert.equal(sameRaw.code, EXIT.ok, sameRaw.text);
    assert.equal(summary(sameRaw)[0].payloadManifest, bReceipt.payloadManifest);

    const historicalPath = '2026-11-24';
    const historical = await stage(tmp, historicalPath, zip26);
    const old = await publish(reg, historicalPath, historical.dir);
    assert.equal(old.code, EXIT.ok, old.text);
    assert.equal(summary(old)[0].firstCaptureManifest, bReceipt.captureManifest);

    const retry = await stage(tmp, D26, zip26, { at: LATER, label: 'retry-same' });
    const again = await publish(reg, D26, retry.dir);
    assert.equal(again.code, EXIT.ok, again.text);
    assert.deepEqual(summary(again), [bReceipt]);
    assert.deepEqual(copied(reg), [...expected, captureTag(D27, digest(altered)), captureTag(D28, raw26), captureTag(historicalPath, raw26)]);
    const checked = await verify(reg, D27, digest(altered));
    assert.equal(checked.code, EXIT.ok, checked.text);
    assert.deepEqual(summary(checked), [duplicated]);
    assert.equal(
      [...reg.w.manifests.keys()].some((key) => key.startsWith('root:') || key.startsWith('state:')),
      false,
    );
  }));

test('attribution inspection requires both pins and keeps a reused payload archive-only on either path', () =>
  inRegistry(async (reg, tmp) => {
    const original = await stage(tmp, D26, zip26);
    const earlier = await stage(tmp, D25, safeWrap(zip26), { at: LATER });
    const first = await publish(reg, D26, original.dir);
    const second = await publish(reg, D25, earlier.dir);
    assert.equal(first.code, EXIT.ok, first.text);
    assert.equal(second.code, EXIT.ok, second.text);
    const [anchor] = summary(first);
    const [alternate] = summary(second);
    assert.notEqual(alternate.rawSha256, anchor.rawSha256);
    assert.equal(alternate.payloadSha256, payload26);
    assert.equal(alternate.payloadManifest, anchor.payloadManifest);
    assert.equal(alternate.firstCaptureManifest, anchor.captureManifest);

    const args = (row, capture = row.captureManifest, payload = row.payloadManifest) => [
      'inspect-attribution',
      '--day',
      row.pathDay,
      '--zip-sha256',
      row.rawSha256,
      '--capture-manifest',
      capture,
      '--payload-manifest',
      payload,
    ];
    const check = (argv, env) => call(main, argv, { reg, env, extra: { fetch: forbidden, oras: forbidden } });
    reg.calls.length = 0;
    for (const [row, staged, capturedAt, civilStamp] of [
      [anchor, original, NOW, '2026-11-26T19:11:52'],
      [alternate, earlier, '2026-11-29T01:10:05.000Z', '2026-11-26T08:22:04'],
    ]) {
      const result = await check(args(row), {});
      assert.equal(result.code, EXIT.ok, result.text);
      const [input] = summary(result);
      assert.deepEqual(input, {
        format: 'domains.whoisds-attribution-input.v1',
        action: 'archive-only',
        reason: 'source-day-unverified',
        archive: row,
        capture: JSON.parse(await readFile(join(staged.dir, CAPTURE_TITLE), 'utf8')),
        anchorCapture: { pathDay: D26, capturedAt: NOW },
      });
      assert.equal(input.capture.pathDay, row.pathDay);
      assert.equal(input.capture.capturedAt, capturedAt);
      assert.equal(input.capture.payload.civilStamp, civilStamp);
      assert.equal(input.capture.payload.sha256, payload26);
      assert.deepEqual(input.capture.sample, { cap: 70_000, rows: 70_000 });
      assert.equal('claimedDay' in input.capture, false);
    }

    for (const argv of [args(alternate, anchor.captureManifest), args(alternate, alternate.captureManifest, anchor.captureManifest)]) {
      const refused = await check(argv);
      assert.equal(refused.code, EXIT.fault, refused.text);
      assert.match(refused.text, /does not bind its expected manifest digest/);
      assert.deepEqual(refused.out, []);
    }
    for (const argv of [args(alternate).slice(0, -2), args(alternate, alternate.captureManifest.slice(0, 19)), [...args(alternate), '--claimed-day', D25]]) {
      const refused = await check(argv);
      assert.equal(refused.code, EXIT.usage, refused.text);
      assert.deepEqual(refused.out, []);
    }

    reg.w.manifests.delete(`obs:${anchor.payloadManifest}`);
    const missing = await check(args(alternate));
    assert.equal(missing.code, EXIT.private, missing.text);
    assert.deepEqual(missing.out, []);
    assert.deepEqual(reg.calls, []);
  }));

test('pending and out-of-profile responses cannot publish and stage rejects unexpected files or metadata', () =>
  inRegistry(async (reg, tmp) => {
    for (const [tag, data] of [
      ['empty', Buffer.alloc(0)],
      ['missing', new Response(null, { status: 404 })],
    ]) {
      const result = await stage(tmp, D26, data, { label: tag });
      assert.deepEqual(result.rows, [{ action: 'pending', pathDay: D26 }]);
      const r = await publish(reg, D26, result.dir);
      assert.equal(r.code, EXIT.ok, r.text);
      assert.deepEqual(summary(r), [{ action: 'pending', pathDay: D26 }]);
    }
    const unknownMetadata = Buffer.from(zip26);
    const central = unknownMetadata.readUInt32LE(unknownMetadata.length - 22 + 16);
    const extra = central + 46 + unknownMetadata.readUInt16LE(central + 28);
    unknownMetadata.writeUInt16LE(0x9999, extra);
    for (const [tag, data] of [
      ['unknown-extra', unknownMetadata],
      ['html', Buffer.from('<html>unrelated</html>')],
      ['commentary', storedZip('example.com\n# unverified metadata\n')],
      ['non-domain', storedZip('contact@example.com\n')],
      ['zip-note', storedZip('example.com\n', { comment: 'extra note' })],
      ['redirect', new Response('unused', { status: 302, headers: { location: 'https://example.invalid/nrd' } })],
    ]) {
      const refused = await stage(tmp, D26, data, { label: tag, status: EXIT.fault });
      assert.deepEqual(refused.rows, []);
    }
    const ready = await stage(tmp, D26, zip26, { label: 'tampered' });
    await writeFile(join(ready.dir, 'unexpected.text'), 'fixture text');
    let error = await publish(reg, D26, ready.dir);
    assert.equal(error.code, EXIT.fault, error.text);
    assert.match(error.text, /unexpected files/);

    const altered = join(tmp, 'wrong-metadata');
    await mkdir(altered);
    await writeFile(join(altered, CAPTURE_TITLE), encode({ ...(await inspect(zip26, D26, NOW)), unexpected: true }));
    await writeFile(join(altered, ZIP_TITLE), zip26);
    error = await publish(reg, D26, altered);
    assert.equal(error.code, EXIT.fault, error.text);
    assert.match(error.text, /does not bind the exact ZIP/);
    assert.deepEqual(reg.calls, []);
  }));

test('a corrupt public ZIP prevents the payload anchor and receipt, then resumes after exact bytes are readable', () =>
  inRegistry(async (reg, tmp) => {
    const { dir } = await stage(tmp, D26, zip26);
    const rawSha256 = `sha256:${raw26}`;
    const corrupt = Buffer.from(zip26);
    corrupt[100] ^= 1;
    const oras = async (...args) => {
      const answer = await reg.oras(...args);
      if (args[0][0] === 'copy') reg.bytes.set(rawSha256, corrupt);
      return answer;
    };
    const broken = await publish(reg, D26, dir, { oras });
    assert.equal(broken.code, EXIT.fault, broken.text);
    assert.deepEqual(broken.out, []);
    assert.match(broken.text, /failed public byte and digest verification/);
    assert.deepEqual(copied(reg), [captureTag(D26, raw26)]);
    assert.equal(reg.w.manifests.has(`obs:${payloadTag(payload26)}`), false);

    reg.bytes.set(rawSha256, zip26);
    const recovered = await publish(reg, D26, dir);
    assert.equal(recovered.code, EXIT.ok, recovered.text);
    assert.deepEqual(copied(reg), [captureTag(D26, raw26), payloadTag(payload26)]);
    assert.equal(summary(recovered)[0].action, 'public-archive-verified');
    assert.equal(reg.w.manifests.has(`obs:${summary(recovered)[0].payloadManifest}`), true);
  }));

test('the independent verifier refuses a payload redirect to another capture and an absent immutable digest', () =>
  inRegistry(async (reg, tmp) => {
    const a = await stage(tmp, D25, zip25);
    const b = await stage(tmp, D26, zip26);
    const [one] = summary(await publish(reg, D25, a.dir));
    const [two] = summary(await publish(reg, D26, b.dir));
    const tag = payloadTag(payload26);
    const manifest = JSON.parse(reg.w.manifests.get(`obs:${tag}`));
    const anchor = JSON.parse(Buffer.from(reg.bytes.get(manifest.layers[0].digest)));
    const incorrect = encode({ ...anchor, capture: { tag: one.captureTag, manifest: one.captureManifest, pathDay: D25, zipSha256: raw25 } });
    reg.seed('obs', tag, manifest.artifactType, manifest.annotations, [{ title: ANCHOR_TITLE, mediaType: 'application/json', bytes: incorrect }]);
    const wrong = await verify(reg, D26, raw26);
    assert.equal(wrong.code, EXIT.fault, wrong.text);
    assert.deepEqual(wrong.out, []);
    assert.match(wrong.text, /does not match the verified contents/);

    reg.w.manifests.delete(`obs:${two.captureManifest}`);
    const half = await verify(reg, D26, raw26);
    assert.equal(half.code, EXIT.private, half.text);
    assert.deepEqual(half.out, []);
  }));

test('invalid commands and missing workflow capability fail before the source and registry doors', async () => {
  for (const argv of [
    ['stage', '--day', D26, '--day', D25, '--out', 'unused'],
    ['stage', '--day', '2026-09-31', '--out', 'unused'],
    ['stage', '--day', '2026-08-31', '--out', 'unused'],
    ['publish', '--day', D26, '--stage', 'unused'],
  ]) {
    const result = await call(main, argv, { env: {}, extra: { fetch: forbidden, reader: { getManifest: forbidden } } });
    assert.equal(result.code, EXIT.usage, result.text);
    assert.deepEqual(result.out, []);
  }
});

test('the write uses the verified buffers even if caller-supplied stage files change during registry lookup', () =>
  inRegistry(async (reg, tmp) => {
    const { dir } = await stage(tmp, D26, zip26);
    const reader = anonymousReader();
    let changed = false;
    const result = await publish(reg, D26, dir, {
      reader: {
        ...reader,
        async getManifest(repo, ref, options) {
          if (!changed && ref === captureTag(D26, raw26)) {
            changed = true;
            await writeFile(join(dir, ZIP_TITLE), zip25);
            await writeFile(join(dir, CAPTURE_TITLE), encode({ unexpected: true }));
          }
          return reader.getManifest(repo, ref, options);
        },
      },
    });
    assert.equal(result.code, EXIT.ok, result.text);
    assert.equal(changed, true);
    assert.deepEqual(copied(reg), [captureTag(D26, raw26), payloadTag(payload26)]);
    assert.deepEqual(Buffer.from(reg.bytes.get(`sha256:${raw26}`)), zip26);
    assert.equal(summary(result)[0].payloadSha256, payload26);
  }));

test('workflow shell passes resume identity exactly and refuses missing or conflicting inputs before Node', { skip: !BASH }, async (t) => {
  const yaml = await readFile(new URL('../../.github/workflows/ingest-whoisds-archive.yml', import.meta.url), 'utf8');
  const publishStep = parse(yaml).jobs.ingest.steps.find((step) => step.env?.REGISTRY_TOKEN);
  const script = 'node() { printf "%s\\n" "$@"; }\n' + publishStep.run;
  const route = (operation, sha256) => runStep(t, script, { env: { OPERATION: operation, ZIP_SHA256: sha256, PATH_DAY: D26 } });

  const resumed = route('resume', raw26);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(resumed.stdout.trim().split(/\r?\n/), ['scripts/ingest/whoisds-archive.mjs', 'resume', '--day', D26, '--zip-sha256', raw26]);

  const captured = route('capture', '');
  assert.equal(captured.status, 0, captured.stderr);
  assert.match(captured.stdout, /publish[\r\n]+--day/);
  for (const [operation, sha256] of [
    ['resume', ''],
    ['capture', raw26],
    ['unknown', raw26],
  ]) {
    const rejected = route(operation, sha256);
    assert.equal(rejected.status, 2, rejected.stderr);
    assert.equal(rejected.stdout, '');
  }
});

test('explicit resume finishes an original same-day capture after fresh publisher 404 and changed ZIP', () =>
  inRegistry(async (reg, tmp) => {
    const first = await stage(tmp, D26, zip26);
    const rawDigest = `sha256:${raw26}`;
    const originalCapture = captureTag(D26, raw26);
    const corrupt = Buffer.from(zip26);
    corrupt[100] ^= 1;
    const oras = async (...args) => {
      const answer = await reg.oras(...args);
      if (args[0][0] === 'copy') reg.bytes.set(rawDigest, corrupt);
      return answer;
    };
    const interrupted = await publish(reg, D26, first.dir, { oras });
    assert.equal(interrupted.code, EXIT.fault, interrupted.text);
    assert.deepEqual(interrupted.out, []);
    assert.deepEqual(copied(reg), [originalCapture]);
    reg.bytes.set(rawDigest, zip26);
    const immutable = digest(reg.w.manifests.get(`obs:${originalCapture}`));

    const empty = await stage(tmp, D26, new Response(null, { status: 404 }), { label: 'fresh-404', at: LATER });
    const missing = await publish(reg, D26, empty.dir);
    assert.equal(missing.code, EXIT.ok, missing.text);
    assert.deepEqual(summary(missing), [{ action: 'pending', pathDay: D26 }]);
    const changed = await stage(tmp, D26, zip25, { label: 'fresh-other-zip', at: LATER });
    const later = await publish(reg, D26, changed.dir);
    assert.equal(later.code, EXIT.ok, later.text);
    assert.equal(summary(later)[0].payloadSha256, payload25);

    const partial = await verify(reg, D26, raw26);
    assert.equal(partial.code, EXIT.private, partial.text);
    assert.deepEqual(partial.out, []);
    assert.deepEqual(copied(reg), [originalCapture, captureTag(D26, raw25), payloadTag(payload25)]);

    // A hosted rerun has no earlier shared stage directory or publisher bytes.
    let upstreamReads = 0;
    const wouldFetch = (response) => async () => {
      upstreamReads += 1;
      return response;
    };
    const recovered = await resume(reg, D26, raw26, { fetch: wouldFetch(new Response(null, { status: 404 })) });
    assert.equal(recovered.code, EXIT.ok, recovered.text);
    const [receipt] = summary(recovered);
    assert.equal(receipt.captureTag, originalCapture);
    assert.equal(receipt.captureManifest, `sha256:${immutable}`);
    assert.equal(receipt.firstCaptureManifest, receipt.captureManifest);
    assert.equal(receipt.rawSha256, raw26);
    assert.equal(receipt.payloadSha256, payload26);
    assert.deepEqual(copied(reg), [originalCapture, captureTag(D26, raw25), payloadTag(payload25), payloadTag(payload26)]);

    const repeated = await resume(reg, D26, raw26, { fetch: wouldFetch(new Response(zip25)) });
    assert.equal(repeated.code, EXIT.ok, repeated.text);
    assert.deepEqual(summary(repeated), [receipt]);
    assert.deepEqual(summary(await verify(reg, D26, raw26)), [receipt]);
    assert.deepEqual(copied(reg), [originalCapture, captureTag(D26, raw25), payloadTag(payload25), payloadTag(payload26)]);
    assert.equal(upstreamReads, 0);
  }));

test('resume refuses unsafe inputs, absent identities, cross-tag digest aliases and wrong-day captures before writing', () =>
  inRegistry(async (reg, tmp) => {
    const sample = await stage(tmp, D26, zip26);
    const made = await publish(reg, D26, sample.dir);
    assert.equal(made.code, EXIT.ok, made.text);
    const [receipt] = summary(made);
    const publicCapture = reg.w.manifests.get(`obs:${receipt.captureTag}`);
    reg.calls.length = 0;

    for (const [argv, env] of [
      [['--day', D26], undefined],
      [['--day', D26, '--zip-sha256', ''], undefined],
      [['--day', D26, '--zip-sha256', raw26.slice(0, 12)], undefined],
      [['--day', D26, '--zip-sha256', `sha256:${raw26}`], undefined],
      [['--day', D26, '--zip-sha256', raw26.toUpperCase()], undefined],
      [['--day', D26, '--zip-sha256', raw26, '--zip-sha256', raw25], undefined],
      [['--day', D26, '--zip-sha256', raw26, '--stage', sample.dir], undefined],
      [['--day', D26, '--zip-sha256', raw26, '--source', 'other'], undefined],
      [['--day', '2026-11-31', '--zip-sha256', raw26], undefined],
      [['--day', '2026-11-30', '--zip-sha256', raw26], undefined],
      [['--day', D26, '--zip-sha256', raw26], {}],
    ]) {
      let attempted = false;
      const bad = await call(main, ['resume', ...argv], {
        reg,
        env,
        now: LATER,
        extra: {
          fetch: forbidden,
          reader: {
            async getManifest() {
              attempted = true;
              assert.fail('unexpected registry request');
            },
          },
        },
      });
      assert.equal(bad.code, EXIT.usage, bad.text);
      assert.deepEqual(bad.out, []);
      assert.equal(attempted, false);
    }

    const absent = await resume(reg, D26, raw25);
    assert.equal(absent.code, EXIT.private, absent.text);
    assert.deepEqual(absent.out, []);
    reg.w.manifests.set(`obs:${captureTag(D26, raw25)}`, publicCapture);
    const switched = await resume(reg, D26, raw25);
    assert.equal(switched.code, EXIT.fault, switched.text);
    assert.match(switched.text, /ZIP layer differs from the capture tag/);
    assert.deepEqual(switched.out, []);

    reg.w.manifests.set(`obs:${captureTag(D27, raw26)}`, publicCapture);
    const wrongDay = await resume(reg, D27, raw26);
    assert.equal(wrongDay.code, EXIT.fault, wrongDay.text);
    assert.match(wrongDay.text, /does not bind its expected request day/);
    assert.deepEqual(wrongDay.out, []);
    assert.deepEqual(reg.calls, []);
  }));
