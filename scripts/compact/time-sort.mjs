// The assembly fallback for overlapping keys or inputs without time copies.
// Runs use the ordinary time pack format, and the final writer sees the same
// stream as an in-memory sort of the canonical key copy.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CompactError, sortTimeCopy } from '@domains/compact';
import { DirPartsSink, openCopy } from '@domains/compact/node';
import { mergeRecords, RowSum, TIME_IDX_TITLE, timeCodecOf, writePack } from '@domains/pack';

const RUN_ROWS = 500_000;
const MAX_RUNS = 128;
const MAX_BYTES = 4 * 1024 ** 3;
// The merge holds one decoded block per run.
const RUN_BLOCK_ROWS = 512;

function limit(value, max, label) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new CompactError('usage', `${label} must be an integer from 1 to ${max}`);
  return value;
}

function byteBudget(max, label) {
  let bytes = 0;
  function take(size) {
    if (size > max - bytes) throw new CompactError('sort', `the time sort's ${label} would exceed ${max} bytes`);
    bytes += size;
  }
  return {
    take,
    sink: (sink) => ({
      write(part, data) {
        take(data.length);
        return sink.write(part, data);
      },
    }),
  };
}

// 'scratch' is owned and cleaned by the caller, even on a refused run.
export async function externalTimeSort(rows, keyCodec, records, scratch, sink, options, limits = {}) {
  const timeCodec = timeCodecOf(keyCodec.id);
  if (timeCodec === null) throw new CompactError('usage', `dataset ${keyCodec.id} (${keyCodec.name}) has no time copy`);
  const runRows = limit(limits.runRows ?? RUN_ROWS, RUN_ROWS, 'time sort run row limit');
  const maxRuns = limit(limits.maxRuns ?? MAX_RUNS, MAX_RUNS, 'time sort run count limit');
  const spool = byteBudget(limit(limits.spoolBytes ?? MAX_BYTES, MAX_BYTES, 'time sort spool limit'), 'spool');
  const output = byteBudget(limit(limits.outputBytes ?? MAX_BYTES, MAX_BYTES, 'time sort output limit'), 'output');
  if (!Number.isSafeInteger(records) || records < 0) throw new CompactError('usage', "the time sort needs the key copy's record count");
  if (records > runRows * maxRuns) throw new CompactError('sort', `${records} key rows exceed ${maxRuns} time sort runs of ${runRows} rows`);

  const runs = [];
  const inputRows = new RowSum();
  let held = [];
  async function spill() {
    const dir = join(scratch, `run-${runs.length}`);
    await mkdir(dir);
    const runSink = new DirPartsSink(dir, 'time');
    let summary;
    try {
      summary = await sortTimeCopy(held, keyCodec, spool.sink(runSink), { compress: options.compress, maxRows: runRows, recordsPerBlock: RUN_BLOCK_ROWS });
    } finally {
      await runSink.close();
    }
    spool.take(summary.idx.length);
    await writeFile(join(dir, TIME_IDX_TITLE), summary.idx, { flag: 'wx' });
    runs.push(dir);
    held = [];
  }

  let last = null;
  for await (const row of rows) {
    if (inputRows.count === records) throw new CompactError('count', `the time sort read more than the key copy's ${records} rows`);
    if (last !== null && row.key <= last) throw new CompactError('time', 'the time sort read a key copy that is out of order');
    last = row.key;
    inputRows.add(row);
    held.push(row);
    if (held.length === runRows) await spill();
  }
  if (inputRows.count !== records) throw new CompactError('count', `the time sort read ${inputRows.count} of the key copy's ${records} rows`);
  if (held.length > 0) await spill();

  // A canonical key occurs only once. Equal time keys between runs would
  // otherwise fold through the shared merge primitive.
  const unique = {
    ...timeCodec,
    merge() {
      throw new CompactError('time', 'the sorted runs contain the same time key');
    },
  };
  const opened = [];
  const outputRows = new RowSum();
  async function* checked() {
    for await (const row of mergeRecords(
      opened.map((copy) => copy.reader.scan()),
      unique,
    )) {
      outputRows.add(row);
      yield row;
    }
    if (outputRows.count !== records || outputRows.hex() !== inputRows.hex()) throw new CompactError('time', 'the sorted rows differ from the canonical key copy');
  }
  try {
    for (const run of runs) opened.push(await openCopy(run, 'time', timeCodec));
    const summary = await writePack(checked(), { ...options, codec: timeCodec, sink: output.sink(sink) });
    output.take(summary.idx.length);
    return summary;
  } finally {
    await Promise.all(opened.map((copy) => copy.close()));
  }
}
