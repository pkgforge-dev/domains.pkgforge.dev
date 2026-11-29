import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson, isIsoUtc, liveFetch } from '@domains/adapter';
import { USER_AGENT } from '@domains/core';
import { scan, toAscii } from '@domains/names';
import { writeRaw } from '../writer.mjs';
import { fetchExact, isDay } from './http.ts';
import { listLines } from './lines.ts';
import { parseZip, ZIP_LIMIT } from './zip.ts';

export const SOURCE = 'whoisds';
export const FIRST_DAY = '2026-09-01';
export const CAPTURE_FORMAT = 'domains.whoisds-zip-capture.v1';
export const PAYLOAD_FORMAT = 'domains.whoisds-payload-anchor.v1';
const PENDING_FORMAT = 'domains.whoisds-unavailable.v1';
export const ZIP_TITLE = 'raw.000';
export const CAPTURE_TITLE = 'capture.json';
export const ANCHOR_TITLE = 'payload.json';
export const JSON_LIMIT = 4096;
export const CAP = 70_000;
export const HEX = /^[0-9a-f]{64}$/;
export const SHA = /^sha256:[0-9a-f]{64}$/;
const BASE_URL = 'https://www.whoisds.com/whois-database/newly-registered-domains/';

export class ArchiveError extends Error {}
export const fail = (message) => new ArchiveError(message);
export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const encode = (obj) => Buffer.from(`${canonicalJson(obj)}\n`);
export const second = (instant) => instant.replace(/\.\d+Z$/, 'Z');

export function pathDay(day) {
  if (!isDay(day) || day < FIRST_DAY) throw fail(`the requested path day must be a real date on or after ${FIRST_DAY}`);
  return day;
}

export function zipUrl(day) {
  return `${BASE_URL}${btoa(`${pathDay(day)}.zip`)}/nrd`;
}

export function captureTag(day, sha256) {
  if (typeof sha256 !== 'string' || !HEX.test(sha256)) throw fail('a capture needs a full raw ZIP digest');
  return `whoisds-archive-capture-${pathDay(day).replaceAll('-', '')}-${sha256}`;
}

export function payloadTag(sha256) {
  if (typeof sha256 !== 'string' || !HEX.test(sha256)) throw fail('a payload needs a full decoded digest');
  return `whoisds-archive-payload-${sha256}`;
}

function validName(line) {
  const name = line.endsWith('.') ? line.slice(0, -1) : line;
  let labels = scan(name);
  if (labels.fault === 'high') {
    const ascii = toAscii(name);
    if (ascii === null) return false;
    labels = scan(ascii);
  }
  return labels.fault === null && labels.dots > 0 && !labels.numericTld;
}

export async function inspect(raw, day, capturedAt) {
  if (!isIsoUtc(capturedAt) || pathDay(day) > capturedAt.slice(0, 10)) throw fail('the capture needs a UTC transport completion time on or after its requested path day');
  let parsed;
  let rows = 0;
  try {
    parsed = await parseZip(raw);
    for (const line of listLines(parsed.bytes)) {
      rows += 1;
      if (rows > CAP || !validName(line)) throw fail('the ZIP payload is outside the public domain-list profile');
    }
  } catch (error) {
    if (error instanceof ArchiveError) throw error;
    throw fail('the exact ZIP or decoded domain list did not pass the public archive profile');
  }
  if (rows === 0) throw fail('the ZIP payload contains zero domain rows');
  return {
    format: CAPTURE_FORMAT,
    source: SOURCE,
    pathDay: day,
    url: zipUrl(day),
    capturedAt,
    zip: { bytes: raw.length, sha256: digest(raw) },
    payload: { member: 'domain-names.txt', bytes: parsed.bytes.length, sha256: parsed.sha256, crc32: parsed.crc32, civilStamp: parsed.civilStamp },
    sample: { cap: CAP, rows },
  };
}

export function parseCanonical(bytes) {
  try {
    const value = JSON.parse(bytes);
    if (value === null || typeof value !== 'object' || Array.isArray(value) || !bytes.equals(encode(value))) throw fail('invalid canonical archive metadata');
    return value;
  } catch {
    throw fail('invalid canonical archive metadata');
  }
}

export async function checkCapture(metadata, raw, requested) {
  const row = parseCanonical(metadata);
  if (row.format !== CAPTURE_FORMAT || row.pathDay !== requested) throw fail('the capture does not bind its expected request day');
  const exact = await inspect(raw, requested, row.capturedAt);
  if (!metadata.equals(encode(exact))) throw fail('the capture does not bind the exact ZIP, decoded payload and safe source facts');
  return exact;
}

function pending(day) {
  return { format: PENDING_FORMAT, source: SOURCE, pathDay: day };
}

function utc(now) {
  return new Date(now()).toISOString();
}

function sameFiles(names, expected) {
  return names.length === expected.length && expected.every((name) => names.includes(name));
}

async function readFileBounded(path, cap) {
  const stats = await lstat(path);
  if (!stats.isFile() || stats.size < 1 || stats.size > cap) throw fail('a stage file is outside its fixed type or size bound');
  const handle = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(stats.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const read = await handle.read(bytes, total, bytes.length - total, total);
      if (read.bytesRead === 0) break;
      total += read.bytesRead;
    }
    if (total !== stats.size) throw fail('a stage file changed while being opened');
    return bytes.subarray(0, total);
  } finally {
    await handle.close();
  }
}

export async function stage(day, out, { fetch = liveFetch, now = Date.now } = {}) {
  const beganAt = utc(now);
  if (pathDay(day) > beganAt.slice(0, 10)) throw fail('the requested path day lies after the run day');
  let file;
  try {
    file = await fetchExact({ fetch, now: beganAt, userAgent: USER_AGENT, capturedAt: () => utc(now) }, zipUrl(day), ZIP_LIMIT);
  } catch (error) {
    throw fail(`the source ZIP read failed (${['http', 'timeout', 'length', 'date'].includes(error?.code) ? error.code : 'transport'})`);
  }
  if (file === null || file.raw.length === 0) {
    await mkdir(out);
    await writeFile(join(out, CAPTURE_TITLE), encode(pending(day)), { flag: 'wx' });
    return null;
  }
  const capture = await inspect(file.raw, day, file.capturedAt);
  if (capture.zip.sha256 !== file.sha256) throw fail('the source bytes changed between transport and parsing');
  await mkdir(out);
  const written = await writeRaw(file.raw, out, { maxParts: 1, partBytes: ZIP_LIMIT, what: 'WhoisDS source ZIP' });
  if (written.sha256 !== capture.zip.sha256 || written.bytes !== capture.zip.bytes || written.files.length !== 1) throw fail('the raw writer did not keep the exact source ZIP');
  await writeFile(join(out, CAPTURE_TITLE), encode(capture), { flag: 'wx' });
  return capture;
}

export async function loadStage(dir, day) {
  pathDay(day);
  const names = await readdir(dir);
  if (!sameFiles(names, [CAPTURE_TITLE]) && !sameFiles(names, [ZIP_TITLE, CAPTURE_TITLE])) throw fail('the stage contains unexpected files');
  const metadata = await readFileBounded(join(dir, CAPTURE_TITLE), JSON_LIMIT);
  if (names.length === 1) {
    if (!metadata.equals(encode(pending(day)))) throw fail('the stage does not contain a verified pending result for the expected day');
    return null;
  }
  const raw = await readFileBounded(join(dir, ZIP_TITLE), ZIP_LIMIT);
  const capture = await checkCapture(metadata, raw, day);
  return { capture, metadata, raw };
}
