import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Connect, HARNESS_USER_AGENT, memoryWriter, tapConnect, validateSourceFile } from "@domains/adapter";
import { decodeBatch, splitBatches, ZONESTREAM } from "@domains/adapter/kafka";
import { parseFetch, Reader } from "@domains/adapter/kafka-protocol";
import { readBits } from "@domains/adapter/node";
import { loadPsl } from "@domains/names";
import { FakeBroker, makePartition } from "../../../scripts/measure/fixtures/kafka/broker.mjs";
import { run, TOPIC } from "../src/index.ts";

export const ADAPTER = join(import.meta.dirname, "..");
export const ROOT = join(ADAPTER, "..", "..");
export const PSL_FILE = join(ROOT, "packages", "names", "test", "fixtures", "psl-2026-10-27.dat");
export const PSL_TEXT = readFileSync(PSL_FILE, "utf8");
export const PSL = await loadPsl(PSL_TEXT);
export const SOURCE_FILE = join(ADAPTER, "source.json");
export const SOURCES = validateSourceFile(JSON.parse(readFileSync(SOURCE_FILE, "utf8")), readBits(ROOT)).sources;
export const NOW = "2026-10-29T06:40:41Z";
export const START = "2026-10-28T10:40:41Z";
export const END = "2026-10-28T10:50:00Z";
export const NEXT_END = "2026-10-28T11:00:00Z";
export const START_MS = Date.parse(START);
export const END_MS = Date.parse(END);

const frame = readFileSync(join(ROOT, "scripts", "measure", "fixtures", "kafka", "fetch-v4-certstream_domains.bin"));
const original = parseFetch(new Reader(frame.subarray(8), "recorded Fetch")).topics[0]!;
assert.equal(original.topic, TOPIC);
const originalBatches = splitBatches(original.partitions[0]!.records!);
assert.equal(originalBatches.partial, 0);
assert.equal(originalBatches.batches.length, 1);
export const BATCH = originalBatches.batches[0]!;
export const RECORDS = decodeBatch(BATCH.bytes).records;
export const BEFORE = { offset: BATCH.baseOffset, through: START };
export const AFTER = { offset: BATCH.lastOffset + 1, through: END };

type Input = { timestamp: number; value: string | Uint8Array | null };
type Partition = ReturnType<typeof makePartition>;

export function input(timestamp: number, names: unknown[], extra: Record<string, unknown> = {}): Input {
  return { timestamp, value: JSON.stringify({ domain_list: names, seen: Math.floor(timestamp / 1000), source: "Synthetic Log", sld_list: ["example.com"], ...extra }) };
}

export function makeBroker(records: readonly Input[], perBatch = records.length, faults = {}, corrupt: number[] = []): FakeBroker {
  const partition = makePartition({ baseOffset: BATCH.baseOffset, records, perBatch, codec: "snappy", corrupt: corrupt as never[] });
  return new FakeBroker({ [TOPIC]: [partition] }, faults);
}

export function recordedBroker(): FakeBroker {
  const before = makePartition({ baseOffset: BATCH.baseOffset - 1, records: [input(START_MS - 1000, ["before.example.com"])], codec: "snappy" });
  const after = makePartition({ baseOffset: AFTER.offset, records: [input(END_MS, ["after.example.com"])], codec: "snappy" });
  const partition: Partition = {
    earliest: before.earliest,
    hwm: after.hwm,
    batches: [
      ...before.batches,
      { baseOffset: BATCH.baseOffset, lastOffset: BATCH.lastOffset, timestamps: RECORDS.map((record) => record.timestamp), bytes: Buffer.from(BATCH.bytes) },
      ...after.batches,
    ],
  };
  return new FakeBroker({ [TOPIC]: [partition] });
}

// Exercise the actual Kafka stream exchange through the fixture broker's
// protocol handler. There is no TCP listener or outbound connection.
export function fixtureConnect(broker: FakeBroker): Connect {
  return (address) => {
    assert.deepEqual(address, ZONESTREAM);
    let stream: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({
      start: (controller) => {
        stream = controller;
      },
    });
    const writable = new WritableStream<Uint8Array>({
      write(request) {
        const answer = broker.handle(Buffer.from(request.subarray(4)));
        if (answer === null) stream.error(new Error("synthetic broker failure"));
        else stream.enqueue(new Uint8Array(answer));
      },
    });
    return { readable, writable, opened: Promise.resolve(), close: async () => stream.close() };
  };
}

export const noHttp = async (): Promise<never> => {
  throw new Error("oi-cs HTTP request");
};

export async function tape(userAgent = HARNESS_USER_AGENT) {
  const tap = tapConnect(fixtureConnect(recordedBroker()));
  const ctx = { connect: tap.connect, fetch: noHttp, psl: PSL, now: NOW, userAgent, writer: memoryWriter() };
  const bootstrap = await run(null, ctx);
  assert.deepEqual(bootstrap.errors, []);
  assert.deepEqual(bootstrap.segments, []);
  assert.deepEqual(bootstrap.cursor, BEFORE);
  const first = await run(bootstrap.cursor, ctx);
  assert.deepEqual(first.errors, []);
  assert.deepEqual(first.cursor, AFTER);
  const next = await run(first.cursor, ctx);
  assert.deepEqual(next.errors, []);
  assert.deepEqual(next.segments, []);
  return tap.exchanges;
}
