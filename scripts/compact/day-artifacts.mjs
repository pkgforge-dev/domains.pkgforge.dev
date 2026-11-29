// Give both download-artifact layouts one path for the filter push and delta
// move. Validate every planned day before staging any of them for publication.
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dayOf, DELTA_TITLE, FILTER_TITLE } from '@domains/compact';
import { fileDigest } from '@domains/compact/node';

export const DAY_FORMAT = 'domains.compact-day.v1';
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const fileAt = (file) => lstatSync(file, { throwIfNoEntry: false });
const dayDir = (day) => `day.${day.date}`;

export async function readDayArtifact(dir, day, root) {
  const meta = join(dir, 'day.json');
  if (!fileAt(meta)?.isFile()) throw new Error(`${dayDir(day)} is missing a regular day.json`);
  const report = JSON.parse(readFileSync(meta, 'utf8'));
  if (report?.format !== DAY_FORMAT || report.day !== day.date || report.root !== root) {
    throw new Error(`${dayDir(day)} day.json does not name format ${DAY_FORMAT}, day ${day.date}, and root ${root}`);
  }
  const ledger = report.ledger;
  const ledgerDir = join(dir, 'ledger');
  const filter = join(ledgerDir, FILTER_TITLE);
  const delta = join(ledgerDir, DELTA_TITLE);
  if (ledger !== null && (ledger?.tag !== day.filterTag || (ledger.action !== 'present' && ledger.action !== 'write'))) {
    throw new Error(`${dayDir(day)} day.json has invalid ledger metadata, expected null or ${day.filterTag}`);
  }
  if (ledger?.action !== 'write') {
    if (fileAt(ledgerDir)) throw new Error(`${dayDir(day)} contains ledger files without a ledger write`);
    return report;
  }
  if (!DIGEST.test(ledger.filter) || !DIGEST.test(ledger.delta) || !Number.isSafeInteger(ledger.bytes) || ledger.bytes <= 0) {
    throw new Error(`${dayDir(day)} day.json has invalid ledger digests or byte count`);
  }
  if (!fileAt(ledgerDir)?.isDirectory() || !fileAt(filter)?.isFile() || !fileAt(delta)?.isFile()) {
    throw new Error(`${dayDir(day)} ledger write is missing its filter or delta file`);
  }
  // Only the filter is used for publication. The live delta is rebased.
  const actual = await fileDigest(filter);
  if (actual.digest !== ledger.filter || actual.size !== ledger.bytes) throw new Error(`${dayDir(day)} filter does not match the digest and size in day.json`);
  return report;
}

async function normalize(download, output, matrix, root) {
  if (!DIGEST.test(root) || !Array.isArray(matrix?.include) || matrix.include.length === 0) {
    throw new Error('expected a non-empty day matrix and a pinned root digest');
  }
  const days = matrix.include.map((item) => dayOf(item?.day));
  const names = new Set(days.map(dayDir));
  if (names.size !== days.length) throw new Error('the day matrix repeats a day');
  if (!fileAt(download)?.isDirectory()) throw new Error('no day artifacts downloaded');
  const entries = readdirSync(download, { withFileTypes: true });
  // A solitary match is flattened even with merge-multiple false.
  const flat = entries.some((entry) => entry.name === 'day.json');
  if (flat) {
    if (days.length !== 1 || entries.some((entry) => entry.isDirectory() && entry.name.startsWith('day.'))) {
      throw new Error('flattened day artifact with multiple expected days or nested day artifacts');
    }
  } else if (entries.length !== days.length || entries.some((entry) => !entry.isDirectory() || !names.has(entry.name))) {
    throw new Error(`downloaded day artifacts do not match the plan: expected ${[...names].join(', ')}`);
  }
  const paths = days.map((day) => (flat ? download : join(download, dayDir(day))));
  for (const [i, day] of days.entries()) {
    const report = await readDayArtifact(paths[i], day, root);
    console.log(`${dayDir(day)}: ledger ${report.ledger?.action ?? 'not requested'}`);
  }
  mkdirSync(output);
  for (const [i, day] of days.entries()) renameSync(paths[i], join(output, dayDir(day)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [download, output, matrix, root] = process.argv.slice(2);
    if (process.argv.length !== 6) throw new Error('expected DOWNLOAD OUTPUT DAY_MATRIX ROOT_DIGEST');
    await normalize(download, output, JSON.parse(matrix), root);
  } catch (error) {
    console.error(`day-artifacts: ${error.message}`);
    process.exitCode = 1;
  }
}
