import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sortTimeCopy } from '@domains/compact';
import { FEED_CODEC, FEED_TIME_CODEC, MemorySink, PackReader, partsSource } from '@domains/pack';
import { nodeCompress } from '@domains/pack/node';
import { externalTimeSort } from './time-sort.mjs';

const options = { compress: nodeCompress, recordsPerBlock: 2, pageEntries: 2, partLimit: 80 };
const rows = [
  { key: 'com.a', flags: 1, firstSeen: 500, sources: [2, 63], basis: 4, confidence: 30, feedFlags: 18 },
  { key: 'com.b', flags: 0, firstSeen: 1, sources: [2], basis: 16, confidence: 130, feedFlags: 0 },
  { key: 'com.c', flags: 2, firstSeen: 12, sources: [1, 63], basis: 6, confidence: 30, feedFlags: 4 },
  { key: 'com.d', flags: 1, firstSeen: 500, sources: [9], basis: 20, confidence: 130, feedFlags: 34 },
  { key: 'com.e', flags: 0, firstSeen: 0xffff_ffff, sources: [0], basis: 2, confidence: 0, feedFlags: 1 },
  { key: 'com.f', flags: 0, firstSeen: 1, sources: [31, 32], basis: 16, confidence: 99, feedFlags: 8 },
  { key: 'com.g', flags: 3, firstSeen: 0, sources: [19], basis: 16, confidence: 101, feedFlags: 0 },
];

async function inScratch(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'compact-time-sort-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('external time sort: time ties across runs, evidence, parts and the digest match the in-memory writer', () =>
  inScratch(async (dir) => {
    const actual = new MemorySink();
    const expected = new MemorySink();
    const sorted = await externalTimeSort(rows, FEED_CODEC, rows.length, dir, actual, options, { runRows: 2, maxRuns: 4 });
    const reference = await sortTimeCopy(rows, FEED_CODEC, expected, options);
    assert.ok(sorted.parts.length > 1);
    assert.deepEqual(sorted.idx, reference.idx);
    assert.equal(sorted.sha256, reference.sha256);
    assert.deepEqual(actual.parts(), expected.parts());
    const reader = await PackReader.open(sorted.idx, partsSource(actual.parts()), FEED_TIME_CODEC);
    const ordered = [];
    for await (const row of reader.scan()) ordered.push(row);
    assert.deepEqual(ordered, [rows[6], rows[1], rows[5], rows[2], rows[0], rows[3], rows[4]]);
  }));

test('external time sort: count, input order and timestamp faults refuse before writing the final sink', async () => {
  const cases = [
    [rows.slice(0, 4), 3, /read more than the key copy's 3 rows/],
    [rows.slice(0, 3), 4, /read 3 of the key copy's 4 rows/],
    [[rows[0], rows[1], rows[0]], 3, /a key copy that is out of order/],
    [[rows[0], rows[1], { ...rows[2], firstSeen: 0x1_0000_0000 }], 3, /first_seen .* a time key cannot hold/],
  ];
  for (const [input, count, fault] of cases) {
    await inScratch(async (dir) => {
      const sink = new MemorySink();
      await assert.rejects(externalTimeSort(input, FEED_CODEC, count, dir, sink, options, { runRows: 2 }), fault);
      assert.deepEqual(sink.parts(), []);
    });
  }
});

test('external time sort: a changed evidence field with the same keys and count fails the row bind', () =>
  inScratch(async (dir) => {
    async function* altered() {
      const row = { ...rows[0] };
      yield row;
      row.feedFlags = 34;
      yield rows[1];
    }
    await assert.rejects(externalTimeSort(altered(), FEED_CODEC, 2, dir, new MemorySink(), options, { runRows: 2 }), /the sorted rows differ from the canonical key copy/);
  }));
