// DOM-036. Read retained Kafka offsets around ten UTC boundaries and compare
// each record's Kafka time with the payload time used by the ordinary adapter.
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { decodeBatch, EARLIEST, KafkaConnection, LATEST, partitionKey, ZONESTREAM } from '@domains/adapter/kafka';
import { liveConnect } from '@domains/adapter/node';
import { EPOCH_S, Observations } from '../../adapters/oi-cs/src/events.ts';
import { TOPIC } from '../../adapters/oi-cs/src/index.ts';
import { USER_AGENT } from '../lib/user-agent.mjs';

const MINUTE_MS = 60_000;
const WINDOW_MS = 10 * MINUTE_MS;
const MINUTES_BEFORE_ANCHOR = [1010, 860, 710, 590, 480, 370, 270, 190, 80, 10];
const ASK = { topic: TOPIC, partition: 0 };
const PARTITION_KEY = partitionKey(TOPIC, ASK.partition);
const TIMESTAMP_TYPES = ['create_time', 'log_append_time'];
export const SCHEMA = 'domains.pkgforge.dev/measure/DOM-036/oi-cs-skew@1';
export const DRAIN_SCHEMA = 'domains.pkgforge.dev/measure/DOM-036/oi-cs-drain@1';
const COMMON_LIMITS = {
  wall_ms: 60_000,
  fetch_frames: 96,
  fetch_wire_bytes: 32 * 1024 * 1024,
  socket_bytes: 33 * 1024 * 1024,
  raw_batch_bytes: 32 * 1024 * 1024,
  decoded_bytes: 96 * 1024 * 1024,
  decoded_batch_bytes: 8 * 1024 * 1024,
  batch_records: 50_000,
  value_bytes: 128 * 1024,
};
export const LIMITS = Object.freeze({
  offsets_per_side: 2500,
  offsets: 50_000,
  ...COMMON_LIMITS,
  keys_per_side: 150_000,
});
const BLOCKS = 3;
const ARRIVAL_WINDOW_MIN = 30;
const ARRIVAL_START_MINUTES = [1020, 540, 240, 30];
const BOOTSTRAP_MS = 20 * 60 * MINUTE_MS;
export const DRAIN_LIMITS = Object.freeze({
  offsets_per_block: COMMON_LIMITS.batch_records,
  offsets: BLOCKS * COMMON_LIMITS.batch_records,
  ...COMMON_LIMITS,
  decoded_fetch_bytes: 2 * COMMON_LIMITS.decoded_batch_bytes,
  keys_per_block: LIMITS.keys_per_side,
});
const FETCH = { maxWaitMs: 300, maxBytes: 1024 * 1024 };
const FRAMES = { smallFrame: 1024 * 1024, frameSlack: 1024 * 1024 };
const DEFINITIONS = {
  selected: 'contiguous requested offsets visited, including control, malformed and unusable records',
  fetch_requests: 'Fetch v4 requests issued; the response may be incomplete or absent',
  fetch_frames: 'whole Fetch v4 frames parsed by KafkaConnection',
  fetch_wire_bytes: 'whole parsed Fetch frames, including framing, unselected batch bytes and partial trailing batches',
  socket_bytes: 'transport stop threshold, checked after a delivered chunk adds to socket bytes including metadata',
  wall_ms: 'Kafka deadline and clock threshold; reported elapsed includes timeout handling and connection cleanup',
  raw_sha256: 'SHA-256 of the concatenated complete, decoded and CRC-checked batch envelopes, in Fetch order for each cut',
  envelope: 'unselected decoded records from a batch that overlapped the selected offset interval',
  counts: 'production parser counters and distinct names and domains for selected offsets on that side of the broker boundary',
  broker_quiet: 'equal broker ListOffsets replies at both side boundaries; evidence is limited to those offset lookups',
  kafka_window: 'timestamp bounds checked on every selected record, including control and malformed payloads',
  keys_per_side: 'cap on retained distinct names and domains; a value is parsed into temporary per-payload keys before admission',
  kafka_minus_seen_ms: 'Kafka record milliseconds minus payload seen seconds times 1000, by Kafka timestamp type; nearest-rank percentiles',
  seen_backstep: 'payload seen decreases between consecutive parsed records within a cut, through a timestamp-type or side change',
};
const DRAIN_DEFINITIONS = {
  selected: DEFINITIONS.selected,
  fetch_requests: DEFINITIONS.fetch_requests,
  fetch_frames: DEFINITIONS.fetch_frames,
  fetch_wire_bytes: DEFINITIONS.fetch_wire_bytes,
  socket_bytes: DEFINITIONS.socket_bytes,
  wall_ms: DEFINITIONS.wall_ms,
  raw_sha256: 'SHA-256 of complete, decoded and CRC-checked batch envelopes for this read, in Fetch order',
  envelope: DEFINITIONS.envelope,
  interval_rate: 'difference of two ListOffsets broker timestamp index lookups divided by requested interval seconds',
  head_rate: 'difference of two ListOffsets LATEST replies divided by elapsed time between their receipt',
  bootstrap_margin: 'offset indexed at 20 hours before the anchor minus the initial earliest offset',
  bootstrap_backlog: 'initial exclusive head minus the offset indexed at 20 hours before the anchor',
  processed: 'selected offsets whose records completed control handling or the production parser and aggregation',
  block_counts: 'production parser statistics for each aggregation block; a partial block can include the last attempted payload in parser counters',
  drain_rate: 'processed offsets divided by elapsed Fetch, decode, parse and aggregation time on a completed contiguous read',
  coverage: 'offset evidence from a retained sample. This instrument supplies no payload-time watermark, verify, upload, or scheduled throughput measurement',
};

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const iso = (time) => new Date(time).toISOString();
const isOffset = (offset) => Number.isSafeInteger(offset) && offset >= 0;

class ProbeFault extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function cutTimes(anchor) {
  const time = Date.parse(anchor);
  if (!Number.isSafeInteger(time) || iso(time) !== anchor || time % WINDOW_MS !== 0 || time - 17 * 60 * MINUTE_MS < EPOCH_S * 1000) {
    throw new ProbeFault('anchor', 'anchor must be an exact ISO UTC ten-minute boundary with milliseconds and 17 hours after the DPK1 epoch');
  }
  return MINUTES_BEFORE_ANCHOR.map((minutes) => time - minutes * MINUTE_MS);
}

function chooseSide(from, through, lo, hi, before, count) {
  const start = before ? Math.max(lo, hi - count) : lo;
  const stop = before ? hi : Math.min(hi, lo + count);
  const size = stop - start;
  return { from: iso(from), through: iso(through), start, stop, size, status: size === 0 ? 'broker_quiet' : size < count ? 'short' : 'ready' };
}

function planCut(cut, triplet, bounds, count) {
  const [lo, at, hi] = triplet;
  const plan = { cut: iso(cut), list_offsets: { previous: lo, boundary: at, next: hi }, status: 'ready', sides: null };
  const status = offsetWindowStatus(triplet, bounds);
  if (status !== 'ready') return { ...plan, status };
  return {
    ...plan,
    sides: {
      before: chooseSide(cut - WINDOW_MS, cut, lo, at, true, count),
      after: chooseSide(cut, cut + WINDOW_MS, at, hi, false, count),
    },
  };
}

function offsetWindowStatus(offsets, bounds) {
  if (offsets.includes(-1)) return 'timestamp_missing';
  if (!offsets.every(isOffset) || offsets.some((offset, index) => index > 0 && offset < offsets[index - 1])) return 'invalid_offsets';
  if (offsets[0] <= bounds.earliest || offsets.at(-1) >= bounds.head) return 'retained_window_unproved';
  return 'ready';
}

function requireWithin(total, limit, what) {
  if (total > limit) throw new ProbeFault('limit', `${what} exceeds ${limit}`);
}

function deadlineConnect(limits, remaining, expired) {
  const dial = liveConnect({ connectMs: 10_000, idleMs: 10_000, lifeMs: limits.wall_ms, maxBytes: limits.socket_bytes });
  return (address, options) => {
    const socket = dial(address, options);
    const timer = setTimeout(
      () => {
        expired();
        socket.close().catch(() => {});
      },
      Math.max(0, Math.ceil(remaining())),
    );
    return {
      ...socket,
      close: async () => {
        clearTimeout(timer);
        await socket.close();
      },
    };
  };
}

function offsetsForPlan(cuts, limit) {
  let prior = -1;
  let total = 0;
  for (const cut of cuts) {
    if (cut.sides === null) continue;
    for (const side of Object.values(cut.sides)) {
      if (side.start < prior) throw new ProbeFault('plan_overlap', `${cut.cut} starts at ${side.start} before the earlier selected stop ${prior}`);
      prior = side.stop;
      total += side.size;
    }
  }
  requireWithin(total, limit, 'planned offsets');
  return total;
}

function countReason(counts, reason, evidence) {
  const item = counts[reason];
  if (item === undefined) counts[reason] = { count: 1, first: evidence, last: evidence };
  else {
    item.count += 1;
    item.last = evidence;
  }
}

function summary(values) {
  if (values.length === 0) return { count: 0, min: null, p01: null, p50: null, p95: null, p99: null, max: null };
  values.sort((a, b) => a - b);
  const percentile = (p) => values[Math.ceil(values.length * p) - 1];
  return { count: values.length, min: values[0], p01: percentile(0.01), p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: values.at(-1) };
}

function observeSide(plan, psl) {
  const observations = new Observations(psl);
  const from = Date.parse(plan.from);
  const through = Date.parse(plan.through);
  const modes = Object.fromEntries(TIMESTAMP_TYPES.map((type) => [type, { selected: 0, control: 0, malformed: 0, unusable: 0, reasons: {}, difference: [] }]));
  return {
    add(record, decoded, priorSeen, limits) {
      const mode = modes[decoded.timestampType];
      mode.selected += 1;
      const kafkaMs = record.timestamp;
      const kafkaValid = isOffset(kafkaMs);
      const kafkaEvidence = { offset: record.offset, kafka_ms: kafkaMs };
      if (!kafkaValid) countReason(mode.reasons, 'invalid_kafka_clock', kafkaEvidence);
      else if (kafkaMs < from) countReason(mode.reasons, 'kafka_before_window', kafkaEvidence);
      else if (kafkaMs >= through) countReason(mode.reasons, 'kafka_after_window', kafkaEvidence);
      if (decoded.isControl) {
        mode.control += 1;
        return priorSeen;
      }
      requireWithin(record.value?.byteLength ?? 0, limits.value_bytes, `value bytes at offset ${record.offset}`);
      const event = observations.parse(record.value);
      if (event === null) {
        mode.malformed += 1;
        return priorSeen;
      }
      if (event.names.size === 0) mode.unusable += 1;
      const seenMs = event.seen * 1000;
      const evidence = { ...kafkaEvidence, seen_s: event.seen };
      if (!Number.isSafeInteger(seenMs) || event.seen < EPOCH_S) countReason(mode.reasons, 'invalid_seen_clock', evidence);
      else if (kafkaValid) mode.difference.push(kafkaMs - seenMs);
      if (event.seen < from / 1000) countReason(mode.reasons, 'seen_before_window', evidence);
      else if (event.seen >= through / 1000) countReason(mode.reasons, 'seen_after_window', evidence);
      if (priorSeen !== null && event.seen < priorSeen.seen) {
        countReason(mode.reasons, 'seen_backstep', { ...evidence, previous_seen_s: priorSeen.seen, previous_offset: priorSeen.offset, previous_timestamp_type: priorSeen.type });
      }
      if (!observations.add(event, limits.keys_per_side)) throw new ProbeFault('limit', `observation keys on ${plan.from} would exceed ${limits.keys_per_side}`);
      return { seen: event.seen, offset: record.offset, type: decoded.timestampType };
    },
    result() {
      const timestamp_types = {};
      for (const [type, { difference, ...counts }] of Object.entries(modes)) {
        timestamp_types[type] = { ...counts, kafka_minus_seen_ms: summary(difference) };
      }
      return { ...plan, selected: Object.values(modes).reduce((total, mode) => total + mode.selected, 0), counts: observations.counts(), timestamp_types };
    },
  };
}

async function readOffsets(connection, bounds, { start, stop }, totals, limits, checkClock, { consume, report }) {
  const raw = createHash('sha256');
  const stats = {
    next_offset: start,
    batches: 0,
    fetch_requests: 0,
    fetch_frames: 0,
    fetch_wire_bytes: 0,
    raw_batch_bytes: 0,
    decoded_bytes: 0,
    decoded_records: 0,
    envelope_before: 0,
    envelope_after: 0,
    trailing_fetch_bytes: 0,
  };
  const add = (key, amount) => {
    stats[key] += amount;
    totals[key] += amount;
  };
  let offset = start;
  let complete = false;
  try {
    while (offset < stop) {
      checkClock();
      requireWithin(totals.fetch_requests + 1, limits.fetch_frames, 'Fetch requests');
      const remainingWire = limits.fetch_wire_bytes - totals.fetch_wire_bytes;
      const maxBytes = Math.min(FETCH.maxBytes, remainingWire - FRAMES.frameSlack - 4);
      if (maxBytes < 1) throw new ProbeFault('limit', 'insufficient Fetch wire budget for the next frame and broker batch slack');
      add('fetch_requests', 1);
      const response = await connection.fetch([{ ...ASK, offset, maxBytes }], { ...FETCH, maxBytes });
      add('fetch_frames', 1);
      add('fetch_wire_bytes', response.frameBytes);
      requireWithin(totals.fetch_wire_bytes, limits.fetch_wire_bytes, 'Fetch wire bytes');
      const part = response.partitions.get(PARTITION_KEY);
      if (part.errorCode !== 0) throw new ProbeFault(part.errorCode === 1 ? 'offset_unavailable' : 'broker', `Fetch error ${part.errorCode} at offset ${offset}`);
      if (part.highWatermark < bounds.head) throw new ProbeFault('head_regressed', `Fetch watermark ${part.highWatermark} below pinned head ${bounds.head}`);
      add('trailing_fetch_bytes', part.partial);
      const requestOffset = offset;
      let frameDecoded = 0;
      for (const batch of part.batches) {
        if (offset === stop) break;
        if (!isOffset(batch.baseOffset) || !isOffset(batch.lastOffset) || batch.lastOffset < batch.baseOffset) throw new ProbeFault('decode', 'invalid batch offsets');
        if (batch.lastOffset < offset) continue;
        if (batch.baseOffset > offset) throw new ProbeFault('offset_gap', `expected offset ${offset}; next batch starts at ${batch.baseOffset}`);
        if (batch.recordCount !== null && batch.recordCount < 1) throw new ProbeFault('decode', `invalid record count at offset ${batch.baseOffset}`);
        requireWithin(batch.recordCount ?? 0, limits.batch_records, `batch records at offset ${batch.baseOffset}`);
        requireWithin(totals.raw_batch_bytes + batch.size, limits.raw_batch_bytes, 'raw batch bytes');
        const decoded = decodeBatch(batch.bytes, Math.min(limits.decoded_batch_bytes, limits.decoded_bytes - totals.decoded_bytes, (limits.decoded_fetch_bytes ?? Infinity) - frameDecoded));
        frameDecoded += decoded.decodedBytes;
        add('decoded_bytes', decoded.decodedBytes);
        add('decoded_records', decoded.recordCount);
        add('batches', 1);
        add('raw_batch_bytes', batch.size);
        raw.update(batch.bytes);
        let next = batch.baseOffset;
        for (const record of decoded.records) {
          checkClock();
          if (record.offset !== next) throw new ProbeFault('offset_gap', `expected batch offset ${next}; got ${record.offset}`);
          next += 1;
          if (record.offset < requestOffset) {
            if (record.offset >= start) throw new ProbeFault('offset_overlap', `Fetch repeated selected offset ${record.offset}`);
            add('envelope_before', 1);
          } else if (record.offset >= stop) {
            add('envelope_after', 1);
          } else {
            if (record.offset !== offset) throw new ProbeFault('offset_overlap', `expected selected offset ${offset}; got ${record.offset}`);
            requireWithin(totals.selected + 1, limits.offsets, 'selected offsets');
            offset += 1;
            stats.next_offset = offset;
            totals.selected += 1;
            consume(record, decoded);
          }
        }
        if (next !== decoded.lastOffset + 1) throw new ProbeFault('offset_gap', `batch at offset ${batch.baseOffset} ends at ${next - 1} before declared ${decoded.lastOffset}`);
      }
      if (offset === requestOffset) throw new ProbeFault('fetch_stalled', `no whole record at offset ${offset} (${part.partial} trailing bytes)`);
    }
    checkClock();
    complete = true;
  } finally {
    report({ ...stats, raw_sha256: stats.batches === 0 ? null : raw.digest('hex'), complete });
  }
}

async function readCut(connection, bounds, cut, psl, result, limits, checkClock) {
  const { before, after } = cut.sides;
  const beforeStats = observeSide(before, psl);
  const afterStats = observeSide(after, psl);
  let previousSeen = null;
  await readOffsets(connection, bounds, { start: before.start, stop: after.stop }, result.totals, limits, checkClock, {
    consume(record, decoded) {
      const side = record.offset < after.start ? beforeStats : afterStats;
      previousSeen = side.add(record, decoded, previousSeen, limits);
    },
    report(stats) {
      result.cuts.push({ cut: cut.cut, ...stats, before: beforeStats.result(), after: afterStats.result() });
    },
  });
}

const elapsedUs = (clock, started) => Math.ceil((clock() - started) * 1000);

async function readDrain(connection, bounds, range, psl, result, limits, clock, checkClock) {
  const blocks = [];
  let observations = new Observations(psl);
  let start = range.start;
  let processed = 0;
  let control = 0;
  let timestampTypes = { create_time: 0, log_append_time: 0 };
  const finishBlock = () => {
    const counts = observations.counts();
    if (processed > 0 || counts.messages > 0) blocks.push({ start, stop: start + processed, processed, control, timestamp_types: timestampTypes, counts });
  };
  const started = clock();
  await readOffsets(connection, bounds, range, result.totals, limits, checkClock, {
    consume(record, decoded) {
      if (processed === limits.offsets_per_block) {
        finishBlock();
        start += processed;
        observations = new Observations(psl);
        processed = 0;
        control = 0;
        timestampTypes = { create_time: 0, log_append_time: 0 };
      }
      if (decoded.isControl) control += 1;
      else {
        requireWithin(record.value?.byteLength ?? 0, limits.value_bytes, `value bytes at offset ${record.offset}`);
        const event = observations.parse(record.value);
        if (event !== null && !observations.add(event, limits.keys_per_block)) throw new ProbeFault('limit', `observation keys in block starting at ${start} would exceed ${limits.keys_per_block}`);
      }
      timestampTypes[decoded.timestampType] += 1;
      processed += 1;
    },
    report(stats) {
      const us = elapsedUs(clock, started);
      finishBlock();
      const count = blocks.reduce((sum, block) => sum + block.processed, 0);
      result.drain = { ...stats, processed: count, processed_stop: range.start + count, elapsed_us: us, offsets_per_second: stats.complete && us > 0 ? (count * 1_000_000) / us : null, blocks };
    },
  });
}

async function planDrain(anchor, offsetAt, result, limits) {
  const time = Date.parse(anchor);
  const { plan } = result;
  const { bounds } = plan;
  let prior = null;
  for (const minutes of ARRIVAL_START_MINUTES) {
    const from = time - minutes * MINUTE_MS;
    const through = from + ARRIVAL_WINDOW_MIN * MINUTE_MS;
    const start = await offsetAt(from);
    const stop = await offsetAt(through);
    let status = offsetWindowStatus([start, stop], bounds);
    if (status === 'ready' && prior !== null && start < prior) status = 'invalid_offsets';
    if (status === 'ready') prior = stop;
    const offsets = status === 'ready' ? stop - start : null;
    plan.arrivals.push({ from: iso(from), through: iso(through), start, stop, status, offsets, offsets_per_second: offsets === null ? null : offsets / (ARRIVAL_WINDOW_MIN * 60) });
  }
  const bootstrapTime = time - BOOTSTRAP_MS;
  const offset = await offsetAt(bootstrapTime);
  const status = offsetWindowStatus([offset], bounds);
  plan.bootstrap = {
    timestamp: iso(bootstrapTime),
    offset,
    status,
    retained_prefix_offsets: status === 'ready' ? offset - bounds.earliest : null,
    backlog_offsets: status === 'ready' ? bounds.head - offset : null,
  };
  const recent = plan.arrivals.at(-1);
  const stop = recent.stop;
  if (recent.status !== 'ready') plan.range = { start: null, stop, status: recent.status };
  else if (recent.offsets < limits.offsets) plan.range = { start: null, stop, status: 'short' };
  else plan.range = { start: stop - limits.offsets, stop, status: 'ready' };
  const { sha256: _unused, ...fields } = plan;
  plan.sha256 = sha256(JSON.stringify({ anchor, topic: TOPIC, partition: ASK.partition, psl: result.psl, limits, ...fields }));
}

export async function measure(anchor, pin, { mode = 'boundary', limits = mode === 'drain' ? DRAIN_LIMITS : LIMITS, clock = () => performance.now(), now = Date.now, connect } = {}) {
  if (mode !== 'boundary' && mode !== 'drain') throw new ProbeFault('mode', 'expected boundary or drain');
  const drain = mode === 'drain';
  for (const [key, max] of Object.entries(drain ? DRAIN_LIMITS : LIMITS)) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > max) throw new Error(`invalid probe limit ${key}`);
  }
  if (drain && limits.offsets !== BLOCKS * limits.offsets_per_block) throw new ProbeFault('limit', `drain requires exactly ${BLOCKS} equal offset blocks`);
  const times = cutTimes(anchor);
  if (drain && Date.parse(anchor) - BOOTSTRAP_MS < EPOCH_S * 1000) throw new ProbeFault('anchor', 'drain anchor must be at least 20 hours after the DPK1 epoch');
  if (times.at(-1) + WINDOW_MS > now()) throw new ProbeFault('anchor', 'anchor lies later than the measurement clock');
  const { psl, manifest } = pin;
  const started = clock();
  const result = {
    schema: drain ? DRAIN_SCHEMA : SCHEMA,
    started_at: iso(now()),
    anchor,
    broker: ZONESTREAM,
    topic: TOPIC,
    partition: ASK.partition,
    psl: { sha256: psl.sha256, manifest },
    runner: {
      node: process.version,
      os: process.platform,
      arch: process.arch,
      sha: process.env.GITHUB_SHA ?? null,
      run_id: process.env.GITHUB_RUN_ID ?? null,
      run_attempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
    },
    limits,
    ...(drain
      ? { plan: { bounds: null, arrivals: [], bootstrap: null, range: null, sha256: null }, drain: null, head_observations: null }
      : { plan: { bounds: null, cuts: [], offsets: null, sha256: null }, cuts: [] }),
    totals: {
      batches: 0,
      fetch_requests: 0,
      fetch_frames: 0,
      fetch_wire_bytes: 0,
      raw_batch_bytes: 0,
      decoded_bytes: 0,
      decoded_records: 0,
      envelope_before: 0,
      envelope_after: 0,
      trailing_fetch_bytes: 0,
      selected: 0,
    },
    error: null,
    definitions: drain ? DRAIN_DEFINITIONS : DEFINITIONS,
  };
  const checkClock = () => requireWithin(clock() - started, limits.wall_ms, 'Kafka measurement elapsed ms');
  let connection;
  let expired = false;
  const dial =
    connect ??
    deadlineConnect(
      limits,
      () => limits.wall_ms - (clock() - started),
      () => {
        expired = true;
      },
    );
  try {
    checkClock();
    connection = await KafkaConnection.open(dial, ZONESTREAM, USER_AGENT, FRAMES);
    const partitions = (await connection.metadata([TOPIC])).get(TOPIC);
    if (partitions.length !== 1 || partitions[0] !== ASK.partition) throw new ProbeFault('partition', `expected partition 0 alone; received ${partitions.join(',')}`);
    const offsetAt = async (timestamp) => {
      checkClock();
      const map = await connection.listOffsets([ASK], timestamp);
      checkClock();
      return map.get(PARTITION_KEY);
    };
    const bounds = { earliest: await offsetAt(EARLIEST), head: await offsetAt(LATEST) };
    result.plan.bounds = bounds;
    if (!isOffset(bounds.earliest) || !isOffset(bounds.head) || bounds.head < bounds.earliest) throw new ProbeFault('bounds', 'invalid earliest/head offsets');
    if (drain) {
      result.head_observations = { initial_head_elapsed_us: elapsedUs(clock, started), final: null };
      await planDrain(anchor, offsetAt, result, limits);
      if (result.plan.range.status === 'ready') await readDrain(connection, bounds, result.plan.range, psl, result, limits, clock, checkClock);
      const final = { earliest: await offsetAt(EARLIEST), head: await offsetAt(LATEST), head_elapsed_us: elapsedUs(clock, started) };
      result.head_observations.final = final;
      if (!isOffset(final.earliest) || !isOffset(final.head) || final.earliest < bounds.earliest || final.head < bounds.head || final.head < final.earliest) {
        throw new ProbeFault('bounds', 'invalid or regressed final earliest/head offsets');
      }
      const delta = final.head_elapsed_us - result.head_observations.initial_head_elapsed_us;
      result.head_observations.head_advance_offsets = final.head - bounds.head;
      result.head_observations.earliest_advance_offsets = final.earliest - bounds.earliest;
      result.head_observations.offsets_per_second = delta > 0 ? ((final.head - bounds.head) * 1_000_000) / delta : null;
    } else {
      for (const cut of times) {
        const triplet = [];
        for (const time of [cut - WINDOW_MS, cut, cut + WINDOW_MS]) triplet.push(await offsetAt(time));
        result.plan.cuts.push(planCut(cut, triplet, bounds, limits.offsets_per_side));
      }
      result.plan.offsets = offsetsForPlan(result.plan.cuts, limits.offsets);
      result.plan.sha256 = sha256(JSON.stringify({ anchor, topic: TOPIC, partition: ASK.partition, psl: result.psl, bounds, cuts: result.plan.cuts }));
      for (const cut of result.plan.cuts) {
        if (cut.sides !== null) await readCut(connection, bounds, cut, psl, result, limits, checkClock);
      }
    }
    checkClock();
  } catch (error) {
    result.error = expired ? { code: 'limit', message: `Kafka measurement reached its ${limits.wall_ms} ms deadline` } : { code: error.kind ?? error.code ?? 'broker', message: error.message };
  } finally {
    try {
      await connection?.close();
    } catch (error) {
      result.error ??= { code: error.code ?? 'close', message: error.message };
    }
  }
  result.elapsed_ms = Math.ceil(clock() - started);
  result.complete =
    result.error === null &&
    result.plan.sha256 !== null &&
    result.totals.selected === limits.offsets &&
    (drain
      ? result.drain?.complete === true &&
        result.drain.processed === limits.offsets &&
        result.plan.arrivals.every(({ status }) => status === 'ready') &&
        result.plan.bootstrap.status === 'ready' &&
        result.head_observations.final !== null
      : result.plan.cuts.length === MINUTES_BEFORE_ANCHOR.length &&
        result.cuts.length === result.plan.cuts.length &&
        result.plan.cuts.every((cut) => cut.sides !== null && Object.values(cut.sides).every((side) => side.status === 'ready')) &&
        result.plan.offsets === limits.offsets &&
        result.cuts.every((cut) => cut.complete && cut.before.counts.names > 0 && cut.after.counts.names > 0));
  return { ...result, receipt_sha256: sha256(JSON.stringify(result)) };
}
