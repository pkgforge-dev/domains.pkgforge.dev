// One bounded, replayable range from OpenINTEL's certstream_domains. Kafka
// indexes the range, while the payload's seen is the only packed observation
// time. The lane stays inactive pending measurement of the boundary skew.
import { type AdapterContext, type Cursor, isIsoUtc, type RunResult, type SegmentDraft } from "@domains/adapter";
import { decodeBatch, EARLIEST, KafkaConnection, KafkaDecodeError, LATEST, partitionKey, type SplitBatch, ZONESTREAM } from "@domains/adapter/kafka";
import { EPOCH_S, Observations, SOURCE } from "./events.ts";

export const TOPIC = "certstream_domains";
const PARTITION = 0;
const WINDOW_S = 600;
const BOOTSTRAP_S = 20 * 3600;
const MAX_MESSAGES = 50_000;
const MAX_KEYS = 150_000;
const MAX_VALUE_BYTES = 128 * 1024;
const MAX_WIRE_BYTES = 24 * 1024 * 1024;
const MAX_FETCHES = 64;
// Use the hosted probe's batch and scan ceilings. One Fetch can spend at
// most two batch allowances, including records clipped by either offset cut.
const MAX_DECODED_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_DECODED_FETCH_BYTES = 2 * MAX_DECODED_BATCH_BYTES;
const MAX_DECODED_SCAN_BYTES = 96 * 1024 * 1024;
const FETCH_OPTIONS = { maxWaitMs: 300, maxBytes: 1024 * 1024 };
const ASK = { topic: TOPIC, partition: PARTITION };
const PART = partitionKey(TOPIC, PARTITION);

type Position = {
  readonly offset: number;
  // A private processing boundary. Root coverage comes from rooted packs.
  readonly through: string;
};
type Checkpoint = Position | { readonly bootstrap: string };

interface ReadRange {
  readonly start: Position;
  readonly end: Position;
  readonly batches: readonly SplitBatch[];
}

class ReadFault extends Error {
  readonly code: string;

  constructor(code: string, detail: string) {
    super(detail);
    this.code = code;
  }
}

// An offset cut within a verified scan can separate the two event-time
// sides iff every earlier event lies before every event at or after the cut.
// Unparsed and control records still occupy offsets between those bounds.
class ScannedCut {
  private readonly second: number;
  private lastBefore: number | null = null;
  private firstAtOrAfter: number | null = null;

  constructor(second: number) {
    this.second = second;
  }

  observe(offset: number, seen: number): void {
    if (seen < this.second) this.lastBefore = offset;
    else this.firstAtOrAfter ??= offset;
  }

  report(side: "start" | "end", scanStart: number, scanStop: number, stats: Record<string, number>): void {
    stats[`ownership_${side}_cut_min_offset`] = this.lastBefore === null ? scanStart : this.lastBefore + 1;
    stats[`ownership_${side}_cut_max_offset`] = this.firstAtOrAfter ?? scanStop;
  }
}

const iso = (s: number): string => `${new Date(s * 1000).toISOString().slice(0, 19)}Z`;
const validOffset = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const validTime = (value: unknown): value is string => isIsoUtc(value) && value.length === 20 && Date.parse(value) >= EPOCH_S * 1000;

function checkpointOf(cursor: Cursor, now: number): Checkpoint {
  if (cursor === null) {
    const start = now - BOOTSTRAP_S;
    if (start < EPOCH_S) throw new ReadFault("clock", "the bootstrap start precedes the DPK1 epoch");
    return { bootstrap: iso(start) };
  }
  if (typeof cursor === "object") {
    if ("bootstrap" in cursor && Object.keys(cursor).length === 1 && validTime(cursor.bootstrap)) return { bootstrap: cursor.bootstrap };
    if ("offset" in cursor && "through" in cursor && Object.keys(cursor).length === 2 && validOffset(cursor.offset) && validTime(cursor.through)) {
      return { offset: cursor.offset, through: cursor.through };
    }
  }
  throw new ReadFault("cursor", "expected a bootstrap UTC time or a partition-0 offset and UTC through time to the second");
}

async function offsetAt(connection: KafkaConnection, timestamp: number): Promise<number> {
  return (await connection.listOffsets([ASK], timestamp)).get(PART)!;
}

async function chooseEnd(connection: KafkaConnection, start: Position, now: number, head: number): Promise<Position | null> {
  const startS = Date.parse(start.through) / 1000;
  const windowEnd = Math.floor(startS / WINDOW_S) * WINDOW_S + WINDOW_S;
  if (windowEnd > now) return null;
  const endOffset = await offsetAt(connection, windowEnd * 1000);
  if (endOffset === -1 || endOffset >= head) return null;
  if (!validOffset(endOffset) || endOffset < start.offset) throw new ReadFault("offsets", `boundary offset ${endOffset} is below cursor offset ${start.offset}`);
  if (endOffset - start.offset <= MAX_MESSAGES) return { offset: endOffset, through: iso(windowEnd) };

  // Find a smaller end-exclusive, whole-second boundary within the same
  // window. A same-second burst above the cap requires a separate repair.
  let low = startS + 1;
  let high = windowEnd - 1;
  let end: Position | null = null;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const offset = await offsetAt(connection, middle * 1000);
    if (offset < start.offset || offset > endOffset) throw new ReadFault("offsets", `boundary offset ${offset} is outside ${start.offset}…${endOffset}`);
    if (offset - start.offset <= MAX_MESSAGES) {
      if (offset > start.offset) end = { offset, through: iso(middle) };
      low = middle + 1;
    } else high = middle - 1;
  }
  if (end === null) throw new ReadFault("limit", `no positive range of at most ${MAX_MESSAGES} offsets fits a whole-second boundary`);
  return end;
}

async function readRange(connection: KafkaConnection, range: Omit<ReadRange, "batches">, observations: Observations, stats: Record<string, number>): Promise<ReadRange> {
  const { start, end } = range;
  const from = Date.parse(start.through) / 1000;
  const to = Date.parse(end.through) / 1000;
  const startCut = new ScannedCut(from);
  const endCut = new ScannedCut(to);
  const batches: SplitBatch[] = [];
  let boundaryFault: ReadFault | null = null;
  let offset = start.offset;
  let previousSeen: number | null = null;
  for (let fetches = 0; offset < end.offset; fetches += 1) {
    if (fetches >= MAX_FETCHES) throw new ReadFault("limit", `exceeded the ${MAX_FETCHES}-response window limit`);
    const response = await connection.fetch([{ ...ASK, offset, maxBytes: FETCH_OPTIONS.maxBytes }], FETCH_OPTIONS);
    stats.wire_bytes = (stats.wire_bytes ?? 0) + response.frameBytes;
    if (stats.wire_bytes > MAX_WIRE_BYTES) throw new ReadFault("limit", `exceeded the ${MAX_WIRE_BYTES}-byte Fetch budget`);
    const part = response.partitions.get(PART)!;
    if (part.errorCode !== 0) throw new ReadFault(part.errorCode === 1 ? "offsets" : "broker", `Fetch error ${part.errorCode} at offset ${offset}`);
    if (part.highWatermark < end.offset) throw new ReadFault("offsets", `Fetch watermark ${part.highWatermark} is below boundary ${end.offset}`);

    const previousOffset = offset;
    let fetchDecodedBytes = 0;
    for (const batch of part.batches) {
      if (offset === end.offset) break;
      if (!validOffset(batch.baseOffset) || !validOffset(batch.lastOffset) || batch.lastOffset < batch.baseOffset) {
        throw new ReadFault("decode", `invalid batch offsets ${batch.baseOffset}…${batch.lastOffset}`);
      }
      if (batch.lastOffset < offset) continue;
      if (batch.baseOffset > offset) throw new ReadFault("offset-gap", `expected offset ${offset}; next batch starts at ${batch.baseOffset}`);
      if (batch.recordCount !== null && batch.recordCount > MAX_MESSAGES) throw new ReadFault("limit", `batch at offset ${batch.baseOffset} declares ${batch.recordCount} records`);
      const scanDecodedBytes = stats.decoded_bytes ?? 0;
      const decodeBudget = Math.min(MAX_DECODED_BATCH_BYTES, MAX_DECODED_FETCH_BYTES - fetchDecodedBytes, MAX_DECODED_SCAN_BYTES - scanDecodedBytes);
      let decoded: ReturnType<typeof decodeBatch>;
      try {
        decoded = decodeBatch(batch.bytes, decodeBudget);
      } catch (error) {
        if (error instanceof KafkaDecodeError && error.kind === "limit") throw new ReadFault("decode-limit", `batch at offset ${batch.baseOffset}: ${error.message}`);
        throw error;
      }
      fetchDecodedBytes += decoded.decodedBytes;
      stats.decoded_bytes = scanDecodedBytes + decoded.decodedBytes;
      let consumed = false;
      for (const record of decoded.records) {
        if (offset === end.offset) break;
        if (record.offset < offset && !consumed && offset === previousOffset) continue;
        if (record.offset !== offset) throw new ReadFault("offset-gap", `expected offset ${offset}; got ${record.offset}`);
        if (!validOffset(record.timestamp)) throw new ReadFault("clock", `invalid Kafka milliseconds at offset ${record.offset}`);
        consumed = true;
        offset += 1;
        if (decoded.isControl) {
          stats.control_records = (stats.control_records ?? 0) + 1;
          continue;
        }
        if (record.value !== null && record.value.byteLength > MAX_VALUE_BYTES) throw new ReadFault("limit", `value at offset ${record.offset} exceeds ${MAX_VALUE_BYTES} bytes`);
        const event = observations.parse(record.value);
        if (event === null) continue;

        startCut.observe(record.offset, event.seen);
        endCut.observe(record.offset, event.seen);
        if (event.seen < from) stats.ownership_seen_before_start = (stats.ownership_seen_before_start ?? 0) + 1;
        if (event.seen >= to) stats.ownership_seen_at_or_after_end = (stats.ownership_seen_at_or_after_end ?? 0) + 1;
        if (event.seen < from || event.seen >= to) {
          boundaryFault ??= new ReadFault("seen-outside-window", `offset ${record.offset}: seen ${event.seen}s, Kafka ${record.timestamp}ms, expected [${start.through}, ${end.through})`);
        }
        const seenMs = event.seen * 1000;
        const delta = record.timestamp - seenMs;
        if (Number.isSafeInteger(seenMs) && Number.isSafeInteger(delta)) {
          stats.kafka_minus_seen_min_ms = Math.min(stats.kafka_minus_seen_min_ms ?? delta, delta);
          stats.kafka_minus_seen_max_ms = Math.max(stats.kafka_minus_seen_max_ms ?? delta, delta);
        }
        if (previousSeen !== null && event.seen < previousSeen) stats.seen_backsteps = (stats.seen_backsteps ?? 0) + 1;
        previousSeen = event.seen;
        // A held range still yields bounded offset evidence for repair.
        if (boundaryFault !== null) continue;
        observations.add(event);
        if (observations.keys > MAX_KEYS) throw new ReadFault("limit", `exceeded the ${MAX_KEYS}-key window limit`);
      }
      if (!consumed || offset < Math.min(end.offset, batch.lastOffset + 1)) throw new ReadFault("offset-gap", `batch at ${batch.baseOffset} ends before expected offset ${offset}`);
      batches.push(batch);
      stats.raw_bytes = (stats.raw_bytes ?? 0) + batch.size;
    }
    if (offset === previousOffset) throw new ReadFault("fetch-stalled", `no whole record at offset ${offset} (${part.partial} trailing bytes)`);
  }
  if (boundaryFault !== null) {
    // These bounds describe only the selected offsets. They supply neither
    // a publisher watermark nor evidence about unselected Kafka envelopes.
    stats.ownership_scan_stop_offset = offset;
    stats.ownership_first_envelope_offset = batches[0]!.baseOffset;
    stats.ownership_last_envelope_offset = batches.at(-1)!.lastOffset;
    if (stats.ownership_seen_before_start !== undefined) startCut.report("start", start.offset, offset, stats);
    if (stats.ownership_seen_at_or_after_end !== undefined) endCut.report("end", start.offset, offset, stats);
    throw boundaryFault;
  }
  return { ...range, batches };
}

async function read(checkpoint: Checkpoint, now: number, ctx: AdapterContext, observations: Observations, stats: Record<string, number>): Promise<ReadRange | Position | null> {
  const bootstrapping = "bootstrap" in checkpoint;
  const through = bootstrapping ? checkpoint.bootstrap : checkpoint.through;
  const startS = Date.parse(through) / 1000;
  if (startS > now) throw new ReadFault("clock", "the cursor through time is later than the run time");
  stats.start_lag_s = now - startS;
  stats.lag_s = stats.start_lag_s;
  stats.retention_alarm = Number(stats.start_lag_s > BOOTSTRAP_S);
  const connection = await KafkaConnection.open(ctx.connect, ZONESTREAM, ctx.userAgent);
  try {
    const partitions = (await connection.metadata([TOPIC])).get(TOPIC)!;
    if (partitions.length !== 1 || partitions[0] !== PARTITION) throw new ReadFault("partition", `expected only partition 0; got [${partitions.join(", ")}]`);
    const earliest = await offsetAt(connection, EARLIEST);
    const head = await offsetAt(connection, LATEST);
    if (!validOffset(earliest) || !validOffset(head) || head < earliest) throw new ReadFault("offsets", `invalid retained offsets [${earliest}, ${head})`);
    stats.earliest_offset = earliest;
    stats.head_offset = head;
    if (bootstrapping) {
      const offset = await offsetAt(connection, startS * 1000);
      if (offset === -1 || offset === head) return null;
      if (!validOffset(offset) || offset > head) throw new ReadFault("offsets", `invalid bootstrap offset ${offset} at snapshotted head ${head}`);
      if (offset <= earliest) throw new ReadFault("bootstrap-retention", `bootstrap ${through} reaches earliest offset ${earliest}; prefix coverage is unknown`);
      // Persist the chosen partition offset before any Fetch or pack write.
      stats.bootstrap_offset = offset;
      return { offset, through };
    }
    const start = checkpoint;
    if (start.offset < earliest) {
      stats.lost_offsets = earliest - start.offset;
      throw new ReadFault("retention-gap", `lost offsets ${start.offset}…${earliest - 1}; last committed through ${start.through}; time of first retained record is unknown`);
    }
    if (start.offset > head) throw new ReadFault("offset-ahead", `stored offset ${start.offset} is above the snapshotted head ${head}`);
    stats.start_offset = start.offset;
    stats.remaining_offsets = head - start.offset;
    if (start.offset === head) return null;

    const end = await chooseEnd(connection, start, now, head);
    if (end === null) return null;
    if (end.offset === start.offset) {
      // The broker supplied a later time boundary at the same offset. Move
      // only the state cursor. No pack or gap claims payload-time coverage.
      stats.quiet_s = Date.parse(end.through) / 1000 - startS;
      stats.lag_s -= stats.quiet_s;
      return end;
    }
    const range = await readRange(connection, { start, end }, observations, stats);
    if (observations.keys === 0) throw new ReadFault("no-observations", `no normalized names between offsets ${start.offset} and ${end.offset - 1}`);
    stats.end_offset = end.offset;
    stats.remaining_offsets = head - end.offset;
    stats.lag_s = Math.max(0, now - Date.parse(end.through) / 1000);
    return range;
  } finally {
    await connection.close();
  }
}

export async function run(cursor: Cursor, ctx: AdapterContext): Promise<RunResult> {
  const observations = new Observations(ctx.psl);
  const stats: Record<string, number> = {};
  let held = cursor;
  let range: ReadRange | Position | null;
  try {
    const now = Math.floor(Date.parse(ctx.now) / 1000);
    if (!isIsoUtc(ctx.now) || now < EPOCH_S) throw new ReadFault("clock", "the run time cannot select a window after the DPK1 epoch");
    const checkpoint = checkpointOf(cursor, now);
    held = checkpoint;
    range = await read(checkpoint, now, ctx, observations, stats);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const code = error instanceof ReadFault ? error.code : error instanceof KafkaDecodeError ? "decode" : "broker";
    return { segments: [], cursor: held, stats: { ...observations.counts(), ...stats }, errors: [{ source: SOURCE, code, detail }] };
  }
  const counts = { ...observations.counts(), ...stats };
  if (range === null || !("batches" in range)) return { segments: [], cursor: range ?? held, stats: counts, errors: [] };

  const { start, end, batches } = range;
  const draft = {
    source: SOURCE,
    precision: "second",
    window: { start: start.through, end: end.through },
    cursorBefore: start,
    cursorAfter: end,
    rawMember: { topic: TOPIC, partition: PARTITION, base_offset: batches[0]!.baseOffset, last_offset: batches.at(-1)!.lastOffset, batches: batches.length },
  } satisfies Omit<SegmentDraft, "dataset">;

  // A reader clips whole raw batches with the segment's cursor interval.
  async function* raw(): AsyncIterable<Uint8Array> {
    for (const batch of batches) yield batch.bytes;
  }
  const names = await ctx.writer.write({ ...draft, dataset: "names" }, observations.records("names"), raw());
  const domains = await ctx.writer.write({ ...draft, dataset: "domains" }, observations.records("domains"), raw());
  const malformed = counts.malformed ?? 0;
  const errors = malformed === 0 ? [] : [{ source: SOURCE, code: "malformed", detail: `${malformed} malformed value(s) retained between offsets ${start.offset} and ${end.offset - 1}` }];
  return { segments: [names, domains], cursor: end, stats: counts, errors };
}
