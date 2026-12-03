import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { verifyCheckpoint, verifyLogList } from '../src/index.ts';

const fixtures = new URL('./fixtures/', import.meta.url);
const listBytes = readFileSync(new URL('chrome-v3-98.9.json', fixtures));
const list = verifyLogList(listBytes, '073e0f144677b7a65bb05788b0d6f29a70c10d23b9b42dec5dcf410a7dc293ad');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest();
const cases = [
  {
    file: 'sycamore2027h1',
    sha: 'abb5a483f24b6b5ff64e02d069262413fa6913d4badc153c5e4009c3c2e49bb9',
    logId: 'jspHC6zeavOiBrCkeoS3Rv4fxr+VPiXmm07kAkjzxug=',
    origin: 'log.sycamore.ct.letsencrypt.org/2027h1',
    keyId: '99b1d7d2',
    treeSize: 1528874147,
    rootHash: 'tFjVvz465d0ehfU862LrLpSFTRI2GiFaoguoPEmT4AA=',
    timestamp: '2026-11-29T06:35:55.924Z',
  },
  {
    file: 'tuscolo2027h1',
    sha: '22303132fd8196915e0673a896ac4264d165b2c4c16352591a1c978f176f5dff',
    logId: 'WW5sM4aUsllyolbIoOjdkEp26Ag92oc7AQg4KBQ87lk=',
    origin: 'tuscolo2027h1.sunlight.geomys.org',
    keyId: '72e2536d',
    treeSize: 877882213,
    rootHash: 'EU41EMQtlpzlikbnCL3MwtWHnPeOa9OR/moIM6MfUls=',
    timestamp: '2026-11-29T06:35:57.938Z',
  },
  {
    file: 'gouda2027h1',
    sha: 'ab165b8c9f459f8a9245991bfd13b11f72378a87cd7a4f96decd5d202a8a2a59',
    logId: 'Gouda43XkdHNBUnttgNV1ga2T60w23H+eI8Px8j7xLE=',
    origin: 'gouda2027h1.log.ct.ipng.ch',
    keyId: '4624c84c',
    treeSize: 591631936,
    rootHash: 'pWZkhbxF+6e0aekXMobDUhbJzhMdbtVVnYI83gNyFTI=',
    timestamp: '2026-11-29T06:35:59.787Z',
  },
];

const input = ({ file }) => readFileSync(new URL(`${file}.checkpoint.txt`, fixtures));
const note = (value) => Buffer.from(value.join('\n'));
const split = ({ sample = cases[0], bytes = input(sample) } = {}) => bytes.toString().split('\n');
const signature = (line) => Buffer.from(line.split(' ')[2], 'base64');
const signedBy = (origin, bytes) => `— ${origin} ${bytes.toString('base64')}`;
const findLog = (chrome, logId) => chrome.operators.flatMap(({ tiled_logs }) => tiled_logs ?? []).find(({ log_id }) => log_id === logId);

function signatureFor(lines, sample) {
  return lines.slice(4, -1).findIndex((line) => signature(line).subarray(0, 4).toString('hex') === sample.keyId) + 4;
}

for (const sample of cases) {
  test(`${sample.file} checkpoint verifies the recorded tree size, root and exact millisecond UTC`, async () => {
    const { file, sha, timestamp, ...expected } = sample;
    const bytes = input(sample);
    assert.equal(sha256(bytes).toString('hex'), sha, file);
    const result = await verifyCheckpoint(list, sample.logId, bytes);
    assert.deepEqual(result, { ...expected, timestampMs: Date.parse(timestamp), timestamp });

    const lines = split({ sample, bytes });
    const signed = signature(lines[signatureFor(lines, sample)]);
    const spki = Buffer.from(findLog(JSON.parse(listBytes), sample.logId).key, 'base64');
    assert.equal(sha256(spki).toString('base64'), sample.logId);
    const pem = createPublicKey({ format: 'der', type: 'spki', key: spki });
    const raw = Buffer.alloc(50);
    raw.writeUInt16BE(1);
    raw.writeBigUInt64BE(BigInt(result.timestampMs), 2);
    raw.writeBigUInt64BE(BigInt(result.treeSize), 10);
    Buffer.from(result.rootHash, 'base64').copy(raw, 18);
    assert.equal(verify('sha256', raw, pem, signed.subarray(16)), true);
  });
}

test('the origin must match the catalog independently of the valid RFC6962 signature', async () => {
  const sample = cases[0];
  const original = split();
  const at = signatureFor(original, sample);
  const reference = signature(original[at]);
  const alias = 'log.unrelated.example/2027h1';
  const bodyOnly = [...original];
  bodyOnly[0] = alias;
  await assert.rejects(verifyCheckpoint(list, sample.logId, note(bodyOnly)), /origin differs from the pinned origin/);
  const repinned = Buffer.from(reference);
  const keyId = sha256(Buffer.concat([Buffer.from(`${alias}\n`), Buffer.of(5), Buffer.from(sample.logId, 'base64')])).subarray(0, 4);
  keyId.copy(repinned);
  assert.deepEqual(repinned.subarray(4), reference.subarray(4));
  bodyOnly[at] = signedBy(alias, repinned);
  await assert.rejects(verifyCheckpoint(list, sample.logId, note(bodyOnly)), /origin differs from the pinned origin/);
  await assert.rejects(verifyCheckpoint(list, cases[1].logId, input(sample)), /origin differs from the pinned origin/);
});

test('signature lookup requires both the configured key name and its RFC6962 key ID', async () => {
  const sample = cases[0];
  const lines = split();
  const at = signatureFor(lines, sample);
  const reference = signature(lines[at]);
  const otherKey = Buffer.from(reference);
  otherKey[0] ^= 1;
  lines[at] = signedBy(sample.origin, otherKey);
  await assert.rejects(verifyCheckpoint(list, sample.logId, note(lines)), /no signature for the pinned origin and key ID/);
  lines[at] = signedBy('unknown.example', reference);
  await assert.rejects(verifyCheckpoint(list, sample.logId, note(lines)), /no signature for the pinned origin and key ID/);
  lines[at] = signedBy(sample.origin, reference);
  const unknown = signedBy(sample.origin, Buffer.from('0123456789', 'hex'));
  const valid = note([...lines.slice(0, 4), unknown, signedBy('unknown.example', reference), lines[at], '']);
  assert.equal((await verifyCheckpoint(list, sample.logId, valid)).timestamp, sample.timestamp);
});

test('a repinned Chrome list cannot replace the origin, endpoints or public key for a catalog ID', async () => {
  const sample = cases[0];
  for (const [change, expected] of [
    [(row) => (row.submission_url = 'https://log.unrelated.example/2027h1/'), /endpoints differ/],
    [(row) => (row.monitoring_url = 'https://mon.unrelated.ct.letsencrypt.org/2027h1/'), /endpoints differ/],
    [(row, chrome) => (row.key = findLog(chrome, cases[1].logId).key), /does not match the pinned log ID/],
    [(row) => delete row.key, /endpoints differ/],
  ]) {
    const chrome = JSON.parse(listBytes);
    change(findLog(chrome, sample.logId), chrome);
    const bytes = Buffer.from(JSON.stringify(chrome));
    const repinned = verifyLogList(bytes, sha256(bytes).toString('hex'));
    await assert.rejects(verifyCheckpoint(repinned, sample.logId, input(sample)), expected);
  }
  const chrome = JSON.parse(listBytes);
  const other = chrome.operators.flatMap(({ tiled_logs }) => tiled_logs ?? []).find(({ monitoring_url }) => monitoring_url?.includes('halloumi2027h1'));
  assert.equal(list.select(other.log_id).source, 'ct-ipng');
  await assert.rejects(verifyCheckpoint(list, other.log_id, input(sample)), /outside the supported catalog/);
});

test('the root, size and timestamp all have to match the same valid signature', async () => {
  const sample = cases[0];
  for (const change of [
    (lines) => (lines[1] = String(sample.treeSize + 1)),
    (lines) => (lines[2] = sha256('a different root').toString('base64')),
    (lines) => changeSignature(lines, (sig) => sig.writeBigUInt64BE(sig.readBigUInt64BE(4) + 1n, 4)),
    (lines) => changeSignature(lines, (sig) => (sig[sig.length - 1] ^= 1)),
  ]) {
    const lines = split();
    change(lines);
    await assert.rejects(verifyCheckpoint(list, sample.logId, note(lines)), /tree head signature does not verify/);
  }
});

function changeSignature(lines, edit) {
  const sample = cases[0];
  const at = signatureFor(lines, sample);
  const signed = signature(lines[at]);
  edit(signed);
  lines[at] = signedBy(sample.origin, signed);
}

test('TLS framing, unsafe timestamps and invalid DER signatures are refused', async () => {
  const sample = cases[0];
  for (const [change, expected] of [
    [(sig) => (sig[12] = 5), /TLS signature algorithm/],
    [(sig) => (sig[13] = 1), /TLS signature algorithm/],
    [(sig) => sig.writeUInt16BE(sig.length - 17, 14), /TLS signature algorithm or length/],
    [(sig) => sig.writeBigUInt64BE(8_640_000_000_000_001n, 4), /representable UTC range/],
    [(sig) => (sig[16] = 0x31), /invalid DER/],
    [(sig) => (sig[17] = 0x80), /invalid DER/],
    [(sig) => (sig[19] = 0x80), /invalid DER/],
    [(sig) => (sig[20] = 0xff), /invalid DER/],
  ]) {
    const lines = split();
    changeSignature(lines, change);
    await assert.rejects(verifyCheckpoint(list, sample.logId, note(lines)), expected);
  }
  const lines = split();
  const at = signatureFor(lines, sample);
  lines[at] = signedBy(sample.origin, signature(lines[at]).subarray(0, 5));
  await assert.rejects(verifyCheckpoint(list, sample.logId, note(lines)), /truncated RFC6962/);
});

test('the note requires exact UTF-8, three checkpoint lines and canonical fields', async () => {
  const sample = cases[0];
  for (const [change, expected] of [
    [(lines) => lines.splice(3, 0, 'extension'), /signed-note envelope/],
    [(lines) => lines.pop(), /signed-note envelope/],
    [(lines) => lines.push(''), /invalid signature line/],
    [(lines) => (lines[4] = signedBy('unknown\u0085name', Buffer.from('0000000000', 'hex'))), /invalid signature line/],
    [(lines) => (lines[0] += '\r'), /ASCII control character/],
    [(lines) => (lines[1] = `0${lines[1]}`), /safe canonical integer/],
    [(lines) => (lines[1] = '9007199254740992'), /safe canonical integer/],
    [(lines) => (lines[1] = '0'), /invalid SHA-256 root/],
    [(lines) => (lines[2] = lines[2].slice(0, -2) + 'B='), /root is not canonical base64/],
  ]) {
    const lines = split();
    change(lines);
    await assert.rejects(verifyCheckpoint(list, sample.logId, note(lines)), expected);
  }
  await assert.rejects(verifyCheckpoint(list, sample.logId, Buffer.concat([Buffer.of(0xff), input(sample)])), /encoded data.*utf-8/i);
  await assert.rejects(verifyCheckpoint(list, sample.logId, Buffer.alloc(128 * 1024 + 1)), /invalid byte length/);
});

test('the checkpoint refuses repeated signature tuples from the log and an unknown signer', async () => {
  const sample = cases[0];
  const lines = split();
  const at = signatureFor(lines, sample);
  const unknown = lines.slice(4, -1).find((line) => line !== lines[at]);
  for (const repeated of [lines[at], unknown]) {
    const withDuplicate = [...lines.slice(0, -1), repeated, ''];
    await assert.rejects(verifyCheckpoint(list, sample.logId, note(withDuplicate)), /repeats a signature key name and ID/);
  }
});

test('the note can carry 16 distinct signatures and still refuses a bad matching signature', async () => {
  const sample = cases[0];
  const lines = split();
  const at = signatureFor(lines, sample);
  const matching = lines[at];
  const unknown = (i) => signedBy(`elsewhere-${i}.example`, Buffer.from('0000000000', 'hex'));
  const max = [...lines.slice(0, 4), ...Array.from({ length: 15 }, (_, i) => unknown(i)), matching, ''];
  assert.equal((await verifyCheckpoint(list, sample.logId, note(max))).timestamp, sample.timestamp);
  max.splice(-1, 0, unknown(15));
  await assert.rejects(verifyCheckpoint(list, sample.logId, note(max)), /signed-note envelope/);
  const bad = signature(matching);
  bad[bad.length - 1] ^= 1;
  lines[at] = signedBy(sample.origin, bad);
  await assert.rejects(verifyCheckpoint(list, sample.logId, note(lines)), /tree head signature does not verify/);
});
