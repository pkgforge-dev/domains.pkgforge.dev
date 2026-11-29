import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dayOf } from '@domains/compact';
import { DAY_FORMAT } from './day-artifacts.mjs';

const SCRIPT = fileURLToPath(new URL('./day-artifacts.mjs', import.meta.url));
const DAY = '2026-11-28';
const OLDER = '2026-11-27';
const ROOT = `sha256:${'1'.repeat(64)}`;
const FILTER = 'filter bytes';
const DELTA = 'delta bytes';
const digest = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const dayPath = (base, day) => join(base, `day.${day}`);

function world(t) {
  const work = mkdtempSync(join(tmpdir(), 'compact-artifacts-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const download = join(work, 'day-download');
  const output = join(work, 'days');
  return {
    download,
    output,
    run(days) {
      const matrix = { include: days.map((day) => ({ day, rebuild: '' })) };
      return spawnSync(process.execPath, [SCRIPT, download, output, JSON.stringify(matrix), ROOT], { encoding: 'utf8' });
    },
  };
}

// v8.0.2 unpacks the original archive tree into the download directory for
// one match, or into per-artifact directories for several matches. The
// archive's root contains day.json and ledger/, not a day.* wrapper.
function artifact(dir, day, { action = 'write', change = () => {}, noDelta = false, noReport = false } = {}) {
  const tag = dayOf(day).filterTag;
  const ledger = action === 'write' ? { action, tag, filter: digest(FILTER), delta: digest(DELTA), bytes: FILTER.length } : action === 'present' ? { action, tag } : null;
  const report = { format: DAY_FORMAT, root: ROOT, day, ledger };
  change(report);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'day.txt'), `day build ${day}\n`);
  if (!noReport) writeFileSync(join(dir, 'day.json'), JSON.stringify(report));
  if (action === 'write') {
    mkdirSync(join(dir, 'ledger'));
    writeFileSync(join(dir, 'ledger', 'filter.dlbf'), FILTER);
    if (!noDelta) writeFileSync(join(dir, 'ledger', 'delta.dlbd'), DELTA);
  }
}

test('one flattened day stages the original filter at the shared path used for push and rebase', (t) => {
  const { download, output, run } = world(t);
  artifact(download, DAY);
  const result = run([DAY]);
  assert.equal(result.status, 0, result.stderr);
  const canonical = dayPath(output, DAY);
  assert.equal(readFileSync(join(canonical, 'ledger', 'filter.dlbf'), 'utf8'), FILTER);
  assert.equal(readFileSync(join(canonical, 'ledger', 'delta.dlbd'), 'utf8'), DELTA);
  assert.match(result.stdout, /day\.2026-11-28: ledger write/);
});

test('multiple named downloads retain their day paths, including legitimate no-ledger and already-present reports', (t) => {
  const { download, output, run } = world(t);
  const oldest = '2026-11-26';
  artifact(dayPath(download, DAY), DAY);
  artifact(dayPath(download, OLDER), OLDER, { action: 'none' });
  artifact(dayPath(download, oldest), oldest, { action: 'present' });
  const result = run([oldest, OLDER, DAY]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(dayPath(output, DAY), 'ledger', 'filter.dlbf'), 'utf8'), FILTER);
  assert.ok(!existsSync(join(dayPath(output, OLDER), 'ledger')));
  assert.ok(!existsSync(join(dayPath(output, oldest), 'ledger')));
  assert.match(result.stdout, /day\.2026-11-27: ledger not requested/);
  assert.match(result.stdout, /day\.2026-11-26: ledger present/);
});

test('a partial, missing, or mixed download cannot stage a filter', async (t) => {
  for (const [name, prepare, days] of [
    [
      'mixed flat and named paths',
      (dir) => {
        artifact(dir, DAY);
        artifact(dayPath(dir, OLDER), OLDER);
      },
      [DAY],
    ],
    ['one flat result for two expected days', (dir) => artifact(dir, DAY), [OLDER, DAY]],
    [
      'a named artifact without its report',
      (dir) => {
        artifact(dayPath(dir, OLDER), OLDER);
        artifact(dayPath(dir, DAY), DAY, { noReport: true });
      },
      [OLDER, DAY],
    ],
    ['no download', () => {}, [DAY]],
  ]) {
    await t.test(name, (sub) => {
      const { download, output, run } = world(sub);
      prepare(download);
      const result = run(days);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /day-artifacts:/);
      assert.ok(!existsSync(output));
    });
  }
});

test('invalid day metadata or a damaged filter fails before publication', async (t) => {
  for (const [name, options, message] of [
    [
      'bad format',
      {
        change: (r) => {
          r.format = 'future';
        },
      },
      /does not name format/,
    ],
    [
      'wrong day',
      {
        change: (r) => {
          r.day = OLDER;
        },
      },
      /does not name format/,
    ],
    [
      'wrong root',
      {
        change: (r) => {
          r.root = digest('another root');
        },
      },
      /does not name format/,
    ],
    [
      'absent ledger metadata',
      {
        change: (r) => {
          delete r.ledger;
        },
      },
      /invalid ledger metadata/,
    ],
    [
      'wrong filter tag',
      {
        change: (r) => {
          r.ledger.tag = dayOf(OLDER).filterTag;
        },
      },
      /invalid ledger metadata/,
    ],
    [
      'no ledger event with bytes',
      {
        change: (r) => {
          r.ledger = null;
        },
      },
      /without a ledger write/,
    ],
    [
      'changed filter bytes',
      {
        change: (r) => {
          r.ledger.filter = digest('another filter');
        },
      },
      /does not match the digest and size/,
    ],
    [
      'changed filter size',
      {
        change: (r) => {
          r.ledger.bytes += 1;
        },
      },
      /does not match the digest and size/,
    ],
    ['missing delta file', { noDelta: true }, /missing its filter or delta/],
  ]) {
    await t.test(name, (sub) => {
      const { download, output, run } = world(sub);
      artifact(download, DAY, options);
      const result = run([DAY]);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, message);
      assert.ok(!existsSync(output));
    });
  }
});
