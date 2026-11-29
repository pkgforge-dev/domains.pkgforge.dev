// Full feed census and bounded provisional retraction against a pinned root.
// The audit derives all dispositions itself and emits local candidates only.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { basePacks, bindFault, dayOf, DEFAULT_SORT_ROWS, hourOf } from '@domains/compact';
import { DirPartsSink } from '@domains/compact/node';
import { writeFeedPack } from '@domains/feed';
import { nextTierTag } from '@domains/ghcr';
import { exactNew } from '@domains/ledger';
import { DOMAINS_CODEC, FEED_CODEC, FEED_PROVISIONAL, FEED_TIME_CODEC, RowSum } from '@domains/pack';
import { nodeCompress } from '@domains/pack/node';
import { Fault } from '../root/lib.mjs';
import { buildHistory, entryOfOutput, scopedReader, verifyLocalInput, writeLocalManifest } from './history-build.mjs';
import { hourAnnotationProblem, provisionalBits } from './history-collect.mjs';
import { planHistory } from './history-plan.mjs';
import { freshDir } from './plan.mjs';
import { openInputs } from './range.mjs';

const missing = (error) => error?.code === 'ENOENT';

async function retractionRows(pack, hour, original, earlier, bits) {
  const kept = [];
  const oldRows = new RowSum();
  let row;
  async function* keys() {
    for await (const record of original.scan()) {
      const wrongTime = record.firstSeen < hour.t0 || record.firstSeen >= hour.t1;
      if (wrongTime || (record.feedFlags & FEED_PROVISIONAL) === 0 || record.sources.some((bit) => !bits.has(bit))) {
        throw new Fault(`${pack.tag}: archived hourly row violates its time, provisional flag or source scope`);
      }
      row = record;
      oldRows.add(record);
      yield { key: record.key, flags: 0, sources: [], evidence: [] };
    }
  }
  // exactNew advances keys in order and only reads the key in membership-only
  // mode. At each yield, row still holds the original feed row with that key.
  for await (const { key } of exactNew(keys(), earlier)) {
    if (row.key !== key) throw new Fault(`${pack.tag}: hourly membership lost its current archive row`);
    kept.push(row);
  }
  if (oldRows.count !== pack.count) throw new Fault(`${pack.tag}: archived hourly row count differs from the pinned pack`);
  return { kept, oldRows };
}

async function inspectHour(pack, history, archive, out, registry, run, cache) {
  const day = dayOf(pack.span.start.slice(0, 10));
  const awaitEvidence = (reason) => ({ disposition: 'awaiting', reason });
  if (day.start !== history.span.end) return awaitEvidence('separate intervening exact day evidence is required');
  if (pack.count > DEFAULT_SORT_ROWS) return awaitEvidence('hour exceeds the bounded local time-copy sort');
  if (history.audit.domainLive.some((input) => input.span.start < day.start && input.span.end > day.start)) {
    return awaitEvidence('a live domains pack crosses the hourly day-start boundary');
  }
  const earlier = basePacks({ datasets: { domains: history.audit.domainLive } }, day);
  if (earlier.some((input) => input.psl !== pack.psl)) return awaitEvidence('earlier domains observations require mixed PSLs');
  const bits = provisionalBits(registry, pack);

  let manifest;
  try {
    manifest = await verifyLocalInput(archive, 'feed', pack, cache, { time: true, registry });
    for (const input of earlier) await verifyLocalInput(archive, 'domains', input, cache, { registry });
  } catch (error) {
    if (!missing(error)) throw error;
    return awaitEvidence(`missing archive evidence for ${error.path}`);
  }
  const layerCount = 1 + pack.parts.length + (pack.time === undefined ? 0 : 1 + pack.time.parts.length);
  if (manifest.layers.length !== layerCount) return awaitEvidence('hour has extra manifest layers');
  const problem = hourAnnotationProblem(manifest, pack);
  if (problem !== null) return awaitEvidence(problem);
  if (!isDeepStrictEqual(entryOfOutput(join(archive, pack.tag), 'feed', pack.tag).pack, pack)) throw new Fault(`${pack.tag}: archived hourly manifest and heads differ from the pinned pack`);

  const tagParts = pack.span.start.slice(0, 13).replaceAll(/[^0-9]/g, '');
  const hour = hourOf(tagParts);
  if (pack.span.end !== hour.end) throw new Fault(`${pack.tag}: invalid hourly span`);
  const opened = [];
  let result;
  try {
    opened.push(await openInputs({ inputs: [pack] }, 'key', FEED_CODEC, archive));
    opened.push(await openInputs({ inputs: earlier }, 'key', DOMAINS_CODEC, archive));
    const [key, prior] = opened;
    result = await retractionRows(
      pack,
      hour,
      key.readers[0],
      prior.readers.map((reader, i) => scopedReader(reader, 'domains', earlier[i], registry)),
      bits,
    );
    if (pack.time !== undefined) {
      const time = await openInputs({ inputs: [pack] }, 'time', FEED_TIME_CODEC, archive);
      opened.push(time);
      // PackReader's heads were opened from the already digest-checked indexes.
      const timeRows = new RowSum();
      for await (const row of time.readers[0].scan()) timeRows.add(row);
      if (timeRows.count !== result.oldRows.count || timeRows.hex() !== result.oldRows.hex()) throw new Fault(`${pack.tag}: archived time and key copies disagree`);
    }
  } finally {
    await Promise.all(opened.map((input) => input.close()));
  }
  const { kept, oldRows } = result;
  const removed = oldRows.count - kept.length;
  const evidence = { method: 'prior-day-retraction-only', rowsBefore: oldRows.count, rowsAfter: kept.length, removed, timeCompared: pack.time !== undefined };
  if (removed === 0) return { disposition: 'equivalent', ...evidence };
  const dir = join(out, 'hours', pack.tag);
  mkdirSync(dir, { recursive: true });
  const key = new DirPartsSink(dir, 'key');
  const time = pack.time === undefined ? null : new DirPartsSink(dir, 'time');
  let built;
  try {
    built = await writeFeedPack(kept, { codec: FEED_CODEC, compress: nodeCompress, sink: key, ...(time === null ? {} : { time: { sink: time } }) });
  } finally {
    await Promise.all([key.close(), time?.close()]);
  }
  if (built.time !== null) {
    const problem = bindFault(built.summary.idx, built.time.idx, pack.span);
    if (problem !== null) throw new Fault(`${pack.tag}: ${problem}`);
  }
  const tag = nextTierTag('feed', 'h', pack.span.start, [...history.tags, ...history.audit.allFeed.map((input) => input.tag)]);
  const candidate = await writeLocalManifest({
    dataset: 'feed',
    tier: 'h',
    span: pack.span,
    tag,
    dir,
    sources: pack.sources,
    psl: pack.psl,
    registry,
    run,
    summary: built.summary,
    timeSummary: built.time,
    sinks: time === null ? { key } : { key, time },
  });
  return { disposition: kept.length === 0 ? 'retracted' : 'recomputed', ...evidence, candidate: { dir, pack: candidate.pack } };
}

export async function auditHistory({ ref, inventory, hints, inputDir, output, registry, sourceRegistry, run }, reader, { log } = {}) {
  const history = await planHistory({ ref, inventory, hints, fullFeed: true }, reader, { log });
  freshDir(output, 'history audit');
  const dispositions = new Map(history.audit.allFeed.map((pack) => [pack.manifest, { pack }]));
  function record(pack, outcome) {
    const current = dispositions.get(pack.manifest);
    if (current === undefined || current.disposition !== undefined || !isDeepStrictEqual(current.pack, pack)) throw new Fault(`${pack.tag}: outcome does not name one unsettled live feed pack`);
    dispositions.set(pack.manifest, { pack, ...outcome });
  }
  const result = await buildHistory(history, inputDir, output, registry, {
    run,
    log,
    gapInputs: history.audit.gaps,
    onTarget: ({ dataset, pack, disposition, archiveEvidence, replacement }) => {
      if (dataset !== 'feed') return;
      record(pack, {
        disposition,
        archiveEvidence,
        method: 'exact-day-replay',
        ...(replacement === undefined ? {} : { candidate: { dir: replacement.dir, pack: replacement.new } }),
        ...(disposition === 'awaiting' ? { reason: 'missing original exact pack manifest' } : {}),
      });
    },
  });
  const archiveCache = new Map();
  for (const hour of history.downstream) record(hour, await inspectHour(hour, history, inputDir, output, registry, run, archiveCache));
  const feed = [...dispositions.values()];
  if (feed.some((item) => item.disposition === undefined)) throw new Fault('an original live feed digest has no audit disposition');
  const identity = ({ repo, tag, manifest }) => ({ repo, tag, manifest });
  const feedPosition = (pack) => ({ ...identity(pack), span: pack.span });
  const checked = feed.findLast((item) => item.disposition !== 'awaiting');
  return {
    format: 'domains.compact-history-audit.v1',
    root: history.root,
    span: history.span,
    evidence: history.evidence,
    gaps: history.audit.gaps.map(({ date, sources, domains }) => ({ date, sources, domains: domains.map(identity) })),
    sourceRegistry,
    lastFeed: feedPosition(feed.at(-1).pack),
    lastCheckedFeed: checked === undefined ? null : feedPosition(checked.pack),
    feed,
    exactInputs: {
      earlier: history.earlier.map(identity),
      days: history.replay.map(({ date, domains, carry }) => ({ date, domains: domains.map(identity), carry: identity(carry) })),
    },
    provisionalBase: history.downstream.length === 0 ? [] : history.audit.domainLive.filter((pack) => pack.span.end <= history.span.end).map(identity),
    reconciled: result.reconciled,
    exactReplacements: result.replacements,
    completeExactReplay: feed.filter(({ pack }) => pack.tier !== 'h').every(({ disposition }) => disposition !== 'awaiting'),
    fullHourReconciliation: history.downstream.length === 0,
    publicationReady: false,
  };
}
