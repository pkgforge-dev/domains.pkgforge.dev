import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const cases = [
  ['adapters/oi-nrd/record.mjs'],
  ['adapters/thc-ct/record.mjs'],
  ['packages/names/bin/split.mjs'],
  ['scripts/bench/feed-window.mjs'],
  ['scripts/bench/pack.mjs'],
  ['scripts/compact/assemble.mjs'],
  ['scripts/compact/day.mjs'],
  ['scripts/compact/history.mjs', 'plan'],
  ['scripts/compact/hour.mjs'],
  ['scripts/compact/measure.mjs', 'free'],
  ['scripts/compact/plan.mjs'],
  ['scripts/compact/range.mjs', 'count'],
  ['scripts/ghcr/ref-inputs.mjs', 'psl'],
  ['scripts/ingest/chain.mjs', 'due'],
  ['scripts/ingest/isc-adopt.mjs'],
  ['scripts/ingest/isc-archive.mjs'],
  ['scripts/ingest/plan.mjs'],
  ['scripts/ingest/run.mjs'],
  ['scripts/ingest/thc-plan.mjs'],
  ['scripts/measure/blockenc.mjs'],
  ['scripts/measure/clock-gaps.mjs'],
  ['scripts/measure/clock-verdict.mjs'],
  ['scripts/measure/ct-logs.mjs'],
  ['scripts/measure/ct-rates.mjs'],
  ['scripts/measure/ct-window.mjs'],
  ['scripts/measure/decode-cpu.mjs'],
  ['scripts/measure/feed-poll.mjs'],
  ['scripts/measure/feed-times.mjs'],
  ['scripts/measure/groups.mjs'],
  ['scripts/measure/kafka-conn.mjs'],
  ['scripts/measure/kafka-offsets.mjs'],
  ['scripts/measure/kafka-probe.mjs'],
  ['scripts/measure/kafka-record.mjs'],
  ['scripts/measure/kafka-runner.mjs'],
  ['scripts/measure/kafka-sample.mjs'],
  ['scripts/measure/kafka-window.mjs'],
  ['scripts/measure/kafka-worker.mjs'],
  ['scripts/measure/kafkafetch.mjs'],
  ['scripts/measure/kafkaprobe.mjs'],
  ['scripts/measure/make-sample-pack.mjs'],
  ['scripts/measure/psl.mjs'],
  ['scripts/measure/push-summary.mjs'],
  ['scripts/measure/range-load.mjs'],
  ['scripts/measure/regdoms.mjs'],
  ['scripts/measure/revlabel.mjs'],
  ['scripts/measure/thc-day.mjs'],
  ['scripts/measure/thc-list.mjs'],
  ['scripts/measure/thc-monthly.mjs'],
  ['scripts/measure/thc-union.mjs'],
  ['scripts/measure/thcstat.mjs'],
  ['scripts/measure/tiles-availability.mjs'],
  ['scripts/measure/tiles-probe.mjs'],
  ['scripts/measure/tiles-window.mjs'],
  ['scripts/measure/worker-clock-gaps.mjs'],
  ['scripts/ref/fetch-psl.mjs'],
  ['scripts/sources/build.mjs'],
  ['scripts/state/advance.mjs'],
  ['scripts/state/hours.mjs'],
  ['scripts/state/move.mjs', 'state'],
  ['scripts/test.mjs'],
  ['scripts/todo/next.mjs'],
  ['scripts/verify-pack.mjs'],
];

for (const [entry, ...args] of cases) {
  test(`${entry} reports reserved flags with its argument-error status`, () => {
    const script = fileURLToPath(new URL(`../../${entry}`, import.meta.url));
    const flag = args.length === 0 ? '--_' : '--__proto__';
    const status = entry === 'scripts/todo/next.mjs' ? 1 : 2;
    const result = spawnSync(process.execPath, ['--permission', `--allow-fs-read=${ROOT}`, script, ...args, `${flag}=value`], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.ok(result.stderr.includes(`reserved flag ${flag}`), result.stderr);
    assert.doesNotMatch(result.stderr, /^\s+at /m);
    assert.equal(result.stdout, '');
  });
}
