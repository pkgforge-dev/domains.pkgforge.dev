// Single names-tile replay candidate for DOM-037. The transport supplies the
// original HTTP body representation. Global Fetch can decode it before delivery.
import { EPOCH_MS } from "@domains/ledger";
import { key, normalise, type Psl, type Refusal, split } from "@domains/names";
import { BASIS, BASIS_TIER, type DomainRecord, FLAG_EXACT, FLAG_WILDCARD, type NameRecord, Sha256 } from "@domains/pack";
import { SOURCE_BITS, type TileSource } from "./log-list.ts";

export const TILE_WIDTH = 256;
const INPUT_SLICE_BYTES = 4096;
const CT_FIRST = BASIS["ct-first"];

export interface WireReply {
  readonly status: number;
  readonly headers: Pick<Headers, "get">;
  readonly body: ReadableStream<Uint8Array> | null;
}

interface TileOptions {
  readonly source: TileSource;
  readonly psl: Psl;
  readonly width: number;
  readonly maxWireBytes: number;
  readonly maxDecodedBytes: number;
  readonly expectedWireSha256?: string;
}

interface Tile {
  readonly entries: number;
  readonly beforeEpoch: number;
  readonly names: readonly NameRecord[];
  readonly domains: readonly DomainRecord[];
  readonly refused: Readonly<Partial<Record<Refusal, number>>>;
  readonly decodedBytes: number;
  readonly raw: {
    readonly encoding: "gzip";
    readonly chunks: readonly Uint8Array[];
    readonly length: number;
    readonly sha256: string;
  };
}

type Fault = "options" | "status" | "encoding" | "media-type" | "length" | "wire-limit" | "wire-read" | "digest" | "gzip" | "decoded-limit" | "utf8" | "row" | "width";

export class NamesTileError extends Error {
  readonly code: Fault;

  constructor(code: Fault, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NamesTileError";
    this.code = code;
  }
}

function contentLength(header: string | null): number | null {
  if (header === null) return null;
  const value = Number(header);
  if (!/^\d+$/.test(header) || !Number.isSafeInteger(value)) throw new NamesTileError("length", "invalid Content-Length");
  return value;
}

async function readWire(reply: WireReply, options: TileOptions): Promise<Tile["raw"]> {
  const body = reply.body;
  try {
    if (!Number.isInteger(options.width) || options.width < 1 || options.width > TILE_WIDTH) throw new NamesTileError("options", "tile width must be 1 to 256");
    const { maxWireBytes, maxDecodedBytes, expectedWireSha256 } = options;
    if (!Number.isSafeInteger(maxWireBytes) || maxWireBytes < 1 || !Number.isSafeInteger(maxDecodedBytes) || maxDecodedBytes < 1)
      throw new NamesTileError("options", "byte limits must be positive safe integers");
    if (!Object.hasOwn(SOURCE_BITS, options.source)) throw new NamesTileError("options", "unrecognized CT operator source");
    if (expectedWireSha256 !== undefined && !/^[0-9a-f]{64}$/.test(expectedWireSha256)) throw new NamesTileError("options", "invalid pinned wire SHA-256");
    if (reply.status !== 200) throw new NamesTileError("status", `names tile returned HTTP ${reply.status}`);
    if (reply.headers.get("content-encoding")?.toLowerCase() !== "gzip") throw new NamesTileError("encoding", "names tile requires a gzip representation");
    if (reply.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/jsonl") throw new NamesTileError("media-type", "names tile requires application/jsonl");

    const declared = contentLength(reply.headers.get("content-length"));
    if (declared !== null && declared > maxWireBytes) throw new NamesTileError("wire-limit", `declared wire body exceeds ${maxWireBytes} bytes`);
    if (body === null) throw new NamesTileError("length", "names tile body is missing");

    const reader = body.getReader();
    const hash = new Sha256();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        const { value } = result;
        if (value.byteLength === 0) continue;
        length += value.byteLength;
        if (length > maxWireBytes) throw new NamesTileError("wire-limit", `received wire body exceeds ${maxWireBytes} bytes`);
        if (declared !== null && length > declared) throw new NamesTileError("length", `received more than the declared ${declared} bytes`);
        const owned = new Uint8Array(value);
        hash.update(owned);
        chunks.push(owned);
      }
    } finally {
      reader.releaseLock();
    }
    if (length === 0 || (declared !== null && declared !== length)) throw new NamesTileError("length", "missing or incomplete wire body");
    const sha256 = hash.hex();
    if (expectedWireSha256 !== undefined && sha256 !== expectedWireSha256) throw new NamesTileError("digest", "wire SHA-256 does not match the recording pin");
    return { encoding: "gzip", chunks, length, sha256 };
  } catch (error) {
    await body?.cancel(error).catch(() => {
      // Cancellation can repeat the stream failure already being reported.
    });
    if (error instanceof NamesTileError) throw error;
    throw new NamesTileError("wire-read", "could not read the wire body", { cause: error });
  }
}

interface Row {
  readonly timestamp: number;
  readonly dns: readonly string[];
  readonly commonName: string | undefined;
}
type Dict = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is Dict => typeof value === "object" && value !== null && !Array.isArray(value);

function parseRow(line: string, lineNumber: number): Row {
  const bad = (detail: string): NamesTileError => new NamesTileError("row", `names tile line ${lineNumber}: ${detail}`);
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    throw bad("invalid JSON");
  }
  if (!isObject(row)) throw bad("expected an object");
  const { Timestamp, DNS, Subject } = row;
  if (typeof Timestamp !== "number" || !Number.isSafeInteger(Timestamp) || Timestamp < 0) throw bad("invalid Timestamp in milliseconds");
  if (DNS !== undefined && (!Array.isArray(DNS) || !DNS.every((name) => typeof name === "string"))) throw bad("DNS must be an array of strings");
  if (Subject !== undefined && !isObject(Subject)) throw bad("Subject must be an object");
  const commonName = Subject?.CommonName;
  if (commonName !== undefined && typeof commonName !== "string") throw bad("Subject.CommonName must be a string");
  return { timestamp: Timestamp, dns: DNS ?? [], commonName };
}

interface Sighting {
  first: number;
  last: number;
  flags: number;
}

function addSighting(records: Map<string, Sighting>, k: string, at: number, flags: number): void {
  const seen = records.get(k);
  if (seen === undefined) records.set(k, { first: at, last: at, flags });
  else {
    seen.first = Math.min(seen.first, at);
    seen.last = Math.max(seen.last, at);
    seen.flags |= flags;
  }
}

function aggregate(psl: Psl, source: TileSource) {
  const names = new Map<string, Sighting>();
  const domains = new Map<string, Sighting>();
  const refused: Partial<Record<Refusal, number>> = {};
  let beforeEpoch = 0;

  function observe({ timestamp, dns, commonName }: Row): void {
    if (timestamp < EPOCH_MS) {
      beforeEpoch += 1;
      return;
    }
    const at = Math.floor((timestamp - EPOCH_MS) / 1000);
    for (const name of commonName === undefined ? dns : [...dns, commonName]) {
      const value = normalise(name, psl);
      if ("refused" in value) {
        refused[value.refused] = (refused[value.refused] ?? 0) + 1;
        continue;
      }
      addSighting(names, key(value.name), at, value.wild ? FLAG_WILDCARD : FLAG_EXACT);
      const { reg } = split(value.name, psl);
      // normalise refuses each ICANN suffix, so a valid name always has a reg.
      if (reg === null) throw new Error("normalized CT name has no registrable domain");
      addSighting(domains, key(reg), at, 0);
    }
  }

  function finish(): Pick<Tile, "names" | "domains" | "refused" | "beforeEpoch"> {
    const bit = SOURCE_BITS[source];
    const records = (map: Map<string, Sighting>): NameRecord[] =>
      [...map.keys()].sort().map((k) => {
        const { first, last, flags } = map.get(k)!;
        return { key: k, flags, sources: [{ bit, first, last }] };
      });
    return {
      names: records(names),
      domains: records(domains).map((record) => ({
        ...record,
        evidence: [{ tier: BASIS_TIER[CT_FIRST]!, basis: CT_FIRST, source: bit, at: record.sources[0]!.first, confidence: 0 }],
      })),
      refused,
      beforeEpoch,
    };
  }
  return { observe, finish };
}

function rawSlices(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  function* slices(): Generator<Uint8Array> {
    for (const chunk of chunks) {
      for (let offset = 0; offset < chunk.byteLength; offset += INPUT_SLICE_BYTES) yield chunk.subarray(offset, offset + INPUT_SLICE_BYTES);
    }
  }
  const input = slices();
  return new ReadableStream({
    pull(controller) {
      const { done, value } = input.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
  });
}

// The common shape of Node's and workerd's web gzip streams. The default
// input stream above keeps the raw buffers attached for later publication.
interface ByteTransform {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<ArrayBuffer | ArrayBufferView>;
}

export async function readNamesTile(reply: WireReply, options: TileOptions): Promise<Tile> {
  const raw = await readWire(reply, options);
  const gzip: ByteTransform = new DecompressionStream("gzip");
  const reader = rawSlices(raw.chunks).pipeThrough(gzip).getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const records = aggregate(options.psl, options.source);
  let tail = "";
  let entries = 0;
  let decodedBytes = 0;
  let done = false;

  function observeLine(line: string): void {
    entries += 1;
    if (entries > options.width) throw new NamesTileError("width", `names tile exceeds its ${options.width}-entry width`);
    records.observe(parseRow(line, entries));
  }

  function feedText(bytes?: Uint8Array): void {
    let text: string;
    try {
      // A decompressor's output is backed by its own ArrayBuffer.
      text = decoder.decode(bytes as Uint8Array<ArrayBuffer> | undefined, { stream: bytes !== undefined });
    } catch (error) {
      throw new NamesTileError("utf8", "names tile is not UTF-8", { cause: error });
    }
    let start = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
      observeLine(tail + text.slice(start, end));
      tail = "";
      start = end + 1;
    }
    tail += text.slice(start);
  }

  try {
    for (;;) {
      const result = await reader.read().catch((error: unknown) => {
        throw new NamesTileError("gzip", "names tile gzip validation failed", { cause: error });
      });
      if (result.done) break;
      decodedBytes += result.value.byteLength;
      if (decodedBytes > options.maxDecodedBytes) throw new NamesTileError("decoded-limit", `decoded names tile exceeds ${options.maxDecodedBytes} bytes`);
      feedText(result.value);
    }
    done = true;
    feedText();
    if (tail.length > 0) observeLine(tail);
    if (entries !== options.width) throw new NamesTileError("width", `names tile has ${entries} entries instead of ${options.width}`);
    return { ...records.finish(), entries, decodedBytes, raw };
  } finally {
    if (!done)
      await reader.cancel().catch(() => {
        // Keep the decoding failure instead of a second copy from cancellation.
      });
    reader.releaseLock();
  }
}
