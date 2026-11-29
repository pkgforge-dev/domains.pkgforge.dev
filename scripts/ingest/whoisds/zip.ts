import { sha256Hex } from "@domains/adapter";
import { CODEC_DEFLATE_RAW, crc32, hex32, inflate } from "@domains/pack";
import { isDay, ListFault } from "./http.ts";

export const ZIP_LIMIT = 4 * 1024 ** 2;
const PAYLOAD_LIMIT = 8 * 1024 ** 2;
const ENTRY = new TextEncoder().encode("domain-names.txt");
const MIN_END_BYTES = 22;
const CENTRAL_BYTES = 46;
const LOCAL_BYTES = 30;
const DESCRIPTOR_BYTES = 12;
const DESCRIPTOR_FLAG = 8;

export interface ZipPayload {
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly crc32: string;
  readonly dosDate: number;
  readonly dosTime: number;
  readonly civilStamp: string | null;
}

const badZip = (message: string, cause?: unknown): ListFault => new ListFault("zip", `WhoisDS ZIP: ${message}`, { cause });

function civilStamp(date: number, time: number): string | null {
  const pad = (n: number) => String(n).padStart(2, "0");
  const day = `${1980 + (date >>> 9)}-${pad((date >>> 5) & 15)}-${pad(date & 31)}`;
  const hour = time >>> 11;
  const minute = (time >>> 5) & 63;
  const second = (time & 31) * 2;
  return isDay(day) && hour < 24 && minute < 60 && second < 60 ? `${day}T${pad(hour)}:${pad(minute)}:${pad(second)}` : null;
}

function findEnd(zip: Uint8Array, view: DataView): number {
  const oldest = Math.max(0, zip.length - MIN_END_BYTES - 0xffff);
  for (let at = zip.length - MIN_END_BYTES; at >= oldest; at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50 && at + MIN_END_BYTES + view.getUint16(at + 20, true) === zip.length) return at;
  }
  throw badZip("missing a complete end of central directory");
}

export async function parseZip(zip: Uint8Array): Promise<ZipPayload> {
  if (zip.length > ZIP_LIMIT) throw badZip("the archive exceeds its byte bound");
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  const isEntry = (offset: number, length: number) => length === ENTRY.length && ENTRY.every((byte, index) => zip[offset + index] === byte);
  const end = findEnd(zip, view);
  if (u16(end + 20) !== 0) throw badZip("an archive comment is outside the public feed profile");
  const central = u32(end + 16);
  const centralSize = u32(end + 12);
  if (u32(end + 4) !== 0 || u16(end + 8) !== 1 || u16(end + 10) !== 1 || centralSize < CENTRAL_BYTES || central + centralSize !== end || u32(central) !== 0x02014b50) {
    throw badZip("expected a single complete central entry in a classic, single-disk archive");
  }
  const nameLength = u16(central + 28);
  if (centralSize !== CENTRAL_BYTES + nameLength + u16(central + 30) + u16(central + 32) || u16(central + 34) !== 0 || !isEntry(central + CENTRAL_BYTES, nameLength)) {
    throw badZip("expected one domain-names.txt entry with bounded central fields");
  }
  const extraLength = u16(central + 30);
  const extra = central + CENTRAL_BYTES + nameLength;
  if (
    u16(central + 32) !== 0 ||
    (extraLength !== 0 && (extraLength !== 36 || u16(extra) !== 0x000a || u16(extra + 2) !== 32 || u32(extra + 4) !== 0 || u16(extra + 8) !== 1 || u16(extra + 10) !== 24))
  ) {
    throw badZip("member comments and unknown metadata are outside the public feed profile");
  }
  const flags = u16(central + 8);
  const method = u16(central + 10);
  const time = u16(central + 12);
  const date = u16(central + 14);
  const crc = u32(central + 16);
  const compressed = u32(central + 20);
  const size = u32(central + 24);
  const local = u32(central + 42);
  const allowedFlags = 0x800 | DESCRIPTOR_FLAG | (method === 8 ? 6 : 0);
  if ((flags & ~allowedFlags) !== 0 || (method !== 0 && method !== 8) || size < 1 || size > PAYLOAD_LIMIT || compressed < 1) {
    throw badZip("unsupported flags or compression, or invalid payload size");
  }
  if (local !== 0 || LOCAL_BYTES > central || u32(local) !== 0x04034b50 || u16(local + 6) !== flags || u16(local + 8) !== method || u16(local + 10) !== time || u16(local + 12) !== date) {
    throw badZip("the local entry does not match the central entry");
  }
  if (u16(local + 28) !== 0) throw badZip("local extra data is outside the public feed profile");
  const localNameLength = u16(local + 26);
  const start = local + LOCAL_BYTES + localNameLength + u16(local + 28);
  const dataEnd = start + compressed;
  if (dataEnd > central || !isEntry(local + LOCAL_BYTES, localNameLength)) throw badZip("the local entry's name or data falls outside its bounds");

  const observed = [crc, compressed, size];
  const matches = (at: number, values: readonly number[]) => values.every((value, index) => u32(at + index * 4) === value);
  if ((flags & DESCRIPTOR_FLAG) === 0) {
    if (dataEnd !== central || !matches(local + 14, observed)) throw badZip("the local lengths or CRC differ from the central entry");
  } else {
    const remaining = central - dataEnd;
    const hasSignature = remaining === DESCRIPTOR_BYTES + 4 && u32(dataEnd) === 0x08074b50;
    if ((!hasSignature && remaining !== DESCRIPTOR_BYTES) || !matches(dataEnd + (hasSignature ? 4 : 0), observed)) throw badZip("the data descriptor differs from the central entry");
    if (!matches(local + 14, [0, 0, 0]) && !matches(local + 14, observed)) throw badZip("the streamed local entry has contradictory lengths or CRC");
  }

  const stored = zip.subarray(start, dataEnd);
  let bytes: Uint8Array;
  try {
    bytes = method === 0 ? stored : await inflate(CODEC_DEFLATE_RAW, stored, size, "the WhoisDS entry");
  } catch (error) {
    throw badZip("the entry does not inflate to its declared size", error);
  }
  if (bytes.length !== size || crc32(bytes) !== crc) throw badZip("the entry bytes do not match their declared length and CRC-32");
  return { bytes, sha256: await sha256Hex(bytes), crc32: hex32(crc), dosDate: date, dosTime: time, civilStamp: civilStamp(date, time) };
}
