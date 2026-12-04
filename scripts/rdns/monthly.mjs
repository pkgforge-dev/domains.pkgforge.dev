// The read-only first pass for the monthly THC reverse DNS mirror (DOM-042).
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Duplex, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createGunzip } from 'node:zlib';
import { USER_AGENT } from '../lib/user-agent.mjs';

export const CHUNK_BYTES = 4 * 1024 ** 3;
export const MAX_CHUNKS = 100; // The chunk tag suffix is .c00 through .c99.
export const MAX_DECODED_BYTES = 1024 ** 4;
export const PASS_DEADLINE_MS = 330 * 60 * 1000;
export const RESOLVE_BASE = 'https://huggingface.co/buckets/IP-THC-ORG/Datasets/resolve/';
// The primary route measured by DOM-042. Other regional origins are unmeasured.
export const CONTENT_ORIGIN = 'https://us.aws.cdn.hf.co';
export const MONTHLY_PLAN_SCHEMA = 'domains.thc-rdns-mirror-plan.v1';
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const TRANSIENT = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_STREAM_PREMATURE_CLOSE']);
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const SHA = /^[0-9a-f]{64}$/;

class MonthlyError extends Error {
  constructor(message, retryMs = null) {
    super(message);
    this.name = 'MonthlyError';
    this.retryMs = retryMs;
  }
}

function integer(value, label, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new MonthlyError(`invalid ${label}`);
  return value;
}

function deadline(signal, ms) {
  const timer = AbortSignal.timeout(ms);
  return signal === undefined ? timer : AbortSignal.any([signal, timer]);
}

export function releaseMonth(path) {
  const parts = /^(\d{4})\/([1-9]|1[0-2])\/rdns-([a-z]{3,4})\.csv\.gz$/.exec(path);
  if (!parts) throw new MonthlyError('invalid monthly release path');
  const [, year, dirMonth, name] = parts;
  const dataMonth = MONTHS.indexOf(name === 'sept' ? 'sep' : name) + 1;
  const dataYear = Number(year) - Number(dirMonth === '1' && dataMonth === 12);
  if (dataMonth === 0 || dataYear < 0) throw new MonthlyError('path does not describe the requested data month');
  return `${String(dataYear).padStart(4, '0')}-${String(dataMonth).padStart(2, '0')}`;
}

export function releasePath(month, path) {
  if (releaseMonth(path) !== month) throw new MonthlyError('path does not describe the requested data month');
  return path;
}

export const isLoopback = (url) => url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) && !url.username && !url.password;

const asIso = (value) => new Date(value).toISOString().replace('.000Z', 'Z');

function modified(value) {
  const time = new Date(value);
  if (!Number.isFinite(time.getTime()) || time.toUTCString() !== value) throw new MonthlyError('missing or invalid resolve Last-Modified');
  return asIso(time);
}

function expectedIdentity({ xetHash, lastModified }) {
  if (xetHash !== undefined && (typeof xetHash !== 'string' || !SHA.test(xetHash))) throw new MonthlyError('invalid supplied Xet hash');
  if (lastModified !== undefined) {
    const time = Date.parse(lastModified);
    if (!Number.isFinite(time) || asIso(time) !== lastModified) throw new MonthlyError('invalid supplied resolve Last-Modified');
  }
  return (identity) => {
    if (xetHash !== undefined && identity.xetHash !== xetHash) throw new MonthlyError('resolve Xet hash differs from the supplied release identity');
    if (lastModified !== undefined && identity.lastModified !== lastModified) throw new MonthlyError('resolve Last-Modified differs from the supplied release identity');
    return identity;
  };
}

function byteCount(value, expected, label) {
  if (value !== String(expected)) throw new MonthlyError(`${label} differs from the pinned byte count`);
}

function retryDelay(error) {
  if (error instanceof MonthlyError) return error.retryMs;
  return TRANSIENT.has(error?.code) ? 1000 : null;
}

function status(response, expected, label) {
  if (response.statusCode === expected) return;
  const code = response.statusCode;
  const maybe = response.headers['retry-after'];
  const parsed = /^\d+$/.test(maybe) ? Number(maybe) * 1000 : Date.parse(maybe) - Date.now();
  const retryMs = code === 429 || (code >= 500 && code <= 599) ? Math.min(120_000, Math.max(1000, parsed || 1000)) : null;
  throw new MonthlyError(`${label} HTTP ${code}; expected ${expected}`, retryMs);
}

function checkBytes(response, bytes, etag) {
  const headers = response.headers;
  byteCount(headers['content-length'], bytes, 'Content-Length');
  if (headers.etag !== etag) throw new MonthlyError('content ETag differs from the pinned strong ETag');
  if (headers['content-encoding'] !== undefined && headers['content-encoding'].toLowerCase() !== 'identity') {
    throw new MonthlyError('content has an unexpected Content-Encoding');
  }
  if (headers['content-type'] !== 'application/gzip') throw new MonthlyError('content is missing the gzip media type');
}

export function monthlyRequest(url, method, headers, signal, idleMs) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = transport(url, {
      agent: false,
      method,
      headers: { ...headers, 'accept-encoding': 'identity', 'user-agent': USER_AGENT },
      signal,
      joinDuplicateHeaders: true,
      maxHeaderSize: 32 * 1024,
    });
    let response;
    let error = null;
    const closed = new Promise((finish) => req.once('close', () => finish(error)));
    req.once('response', (incoming) => {
      response = incoming;
      // Keep any early stream error available to its async iterator.
      incoming.on('error', () => {});
      resolve({ response, closed });
    });
    req.on('error', (fault) => {
      // Node's HTTP parser can attach the raw response packet, including the
      // signed Location. Retain only the transport error's code and message.
      error = Object.assign(new Error(fault.message), { code: fault.code });
      reject(error);
      response?.destroy(error);
    });
    req.setTimeout(idleMs, () => req.destroy(Object.assign(new Error('monthly response stalled'), { code: 'ETIMEDOUT' })));
    req.end();
  });
}

// A signed CDN URL never leaves this function. Only its closed origin can
// appear in a pin. Every retry starts at the stable resolve URL.
async function resolveResponse(url, method, { contentOrigin, headers, signal, idleMs, identify }) {
  const first = await monthlyRequest(url, method, headers, signal, idleMs);
  let location;
  let identity;
  try {
    if (!REDIRECT.has(first.response.statusCode)) status(first.response, 302, 'resolve');
    const upstream = first.response.headers;
    if (!upstream.location) throw new MonthlyError('resolve has no usable redirect');
    try {
      location = new URL(upstream.location, url);
    } catch {
      throw new MonthlyError('resolve has no usable redirect');
    }
    if (location.origin !== contentOrigin || location.username || location.password || location.hash) throw new MonthlyError('resolve redirect leaves the pinned content origin');
    identity = identify(upstream);
  } finally {
    first.response.destroy();
  }
  const final = await monthlyRequest(location, method, headers, signal, idleMs);
  return { ...final, identity };
}

function resolveIdentity(headers, bytes) {
  byteCount(headers['x-linked-size'], bytes, 'X-Linked-Size');
  const etag = headers['x-linked-etag'];
  const xetHash = headers['x-xet-hash'];
  if (!SHA.test(xetHash) || etag !== `"${xetHash}"`) throw new MonthlyError('resolve lacks the strong Xet validators');
  return { etag, xetHash, lastModified: modified(headers['last-modified']) };
}

/**
 * Open the upstream reader. The alternate origins are for loopback fixtures.
 * Callers may serialize the pin and use it in a later bounded range read.
 */
export function monthlySource({ resolveBase = RESOLVE_BASE, contentOrigin = CONTENT_ORIGIN, idleMs = 300_000, maxHeadRetries = 2, maxResumes = 5 } = {}) {
  const base = new URL(resolveBase);
  const origin = new URL(contentOrigin);
  const production = base.href === RESOLVE_BASE && origin.href === `${CONTENT_ORIGIN}/`;
  if (!production && !(isLoopback(base) && isLoopback(origin) && base.pathname.endsWith('/') && !base.search && !base.hash)) throw new MonthlyError('invalid monthly source origins');
  integer(idleMs, 'HTTP idle limit', 1, 300_000);
  integer(maxHeadRetries, 'HEAD retry limit', 0, 2);
  integer(maxResumes, 'transport resume limit', 0, 5);
  const urlFor = (month, path) => new URL(`${releasePath(month, path)}?download=true`, base);

  async function pin(release, { signal: cancellation } = {}) {
    const { month, path, bytes } = release;
    integer(bytes, 'expected archive byte length', 1, MAX_CHUNKS * CHUNK_BYTES);
    const url = urlFor(month, path);
    const signal = deadline(cancellation, idleMs);
    const checkExpected = expectedIdentity(release);
    const identify = (headers) => checkExpected(resolveIdentity(headers, bytes));
    for (let retries = 0; ; retries++) {
      let response;
      let retryMs;
      try {
        const opening = await resolveResponse(url, 'HEAD', { contentOrigin: origin.origin, signal, idleMs, identify });
        ({ response } = opening);
        status(response, 200, 'content HEAD');
        checkBytes(response, bytes, opening.identity.etag);
        if (response.headers['accept-ranges']?.toLowerCase() !== 'bytes' || response.headers['content-range'] !== undefined) {
          throw new MonthlyError('content HEAD does not advertise a whole byte-range resource');
        }
        for await (const _chunk of response) throw new MonthlyError('content HEAD returned a body');
        const error = await opening.closed;
        if (error) throw error;
        return { month, path, url: url.href, contentOrigin: origin.origin, bytes, ...opening.identity };
      } catch (error) {
        retryMs = retryDelay(error);
        if (retryMs === null || retries === maxHeadRetries || signal.aborted) throw error;
      } finally {
        response?.destroy();
      }
      await delay(retryMs, undefined, { signal });
    }
  }

  async function* read(pin, { start = 0, end = pin.bytes - 1, signal: cancellation } = {}) {
    const signal = deadline(cancellation, PASS_DEADLINE_MS);
    const url = urlFor(pin.month, pin.path);
    integer(pin.bytes, 'pinned archive byte length', 1, MAX_CHUNKS * CHUNK_BYTES);
    integer(end, 'range end', 0, pin.bytes - 1);
    integer(start, 'range start', 0, end);
    if (pin.url !== url.href || pin.contentOrigin !== origin.origin || !SHA.test(pin.xetHash) || pin.etag !== `"${pin.xetHash}"`) {
      throw new MonthlyError('invalid monthly source pin');
    }
    const identify = (headers) => {
      const identity = resolveIdentity(headers, pin.bytes);
      if (identity.etag !== pin.etag || identity.xetHash !== pin.xetHash) throw new MonthlyError('resolve Xet validators differ from the pin');
      if (identity.lastModified !== pin.lastModified) throw new MonthlyError('resolve Last-Modified differs from the pinned value');
      return identity;
    };
    let next = start;
    for (let resumes = 0; ; resumes++) {
      signal.throwIfAborted();
      const whole = next === 0 && end === pin.bytes - 1;
      const headers = whole ? {} : { range: `bytes=${next}-${end}` };
      let response;
      let retryMs;
      try {
        const opening = await resolveResponse(url, 'GET', { contentOrigin: origin.origin, headers, signal, idleMs, identify });
        ({ response } = opening);
        status(response, whole ? 200 : 206, 'content GET');
        checkBytes(response, end - next + 1, pin.etag);
        const expected = whole ? undefined : `bytes ${next}-${end}/${pin.bytes}`;
        if (response.headers['content-range'] !== expected) throw new MonthlyError('Content-Range differs from the pinned range');
        for await (const chunk of response) {
          if (chunk.length > end - next + 1) throw new MonthlyError('content body exceeds its pinned range');
          next += chunk.length;
          yield chunk;
        }
        const error = await opening.closed;
        if (error) throw error;
        if (next !== end + 1 || !response.complete) throw new MonthlyError('content body ended before its pinned range', 1000);
        return;
      } catch (error) {
        retryMs = retryDelay(error);
        if (retryMs === null || resumes === maxResumes || next > end || signal.aborted) throw error;
      } finally {
        response?.destroy();
      }
      await delay(retryMs, undefined, { signal });
    }
  }
  return { pin, read };
}

function csvProfile(limit) {
  // Match DOM-010's lexical address, comma and ASCII name field profile.
  // A record spanning buffers carries only its parser state.
  const row = /(?:[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+|[0-9A-Fa-f.]*:[0-9A-Fa-f:.]*),[-A-Za-z0-9._*]*\r?\n/gy;
  const name = /[-A-Za-z0-9._*]*/y;
  let decodedBytes = 0;
  let records = 0;
  let partial = false;
  let field = 'address';
  let ipv4 = true;
  let dots = 0;
  let digits = false;
  let colon = false;

  function badRow() {
    throw new MonthlyError(`decoded row ${records + 1} violates the two-column IP,name profile`);
  }

  function finishRow() {
    records++;
    partial = false;
    field = 'address';
    ipv4 = true;
    dots = 0;
    digits = false;
    colon = false;
  }

  function partialRow(text, offset) {
    partial = true;
    while (offset < text.length) {
      if (field === 'name') {
        name.lastIndex = offset;
        name.test(text);
        offset = name.lastIndex;
        if (offset === text.length) break;
      }
      const char = text[offset++];
      if (field === 'address') {
        if (char === ',') {
          if (!colon && !(ipv4 && dots === 3 && digits)) badRow();
          field = 'name';
        } else if (char === '.') {
          ipv4 &&= digits && dots < 3;
          dots += Number(ipv4);
          digits = false;
        } else if (char >= '0' && char <= '9') {
          digits = true;
        } else if (char === ':') {
          colon = true;
          ipv4 = false;
        } else if (/[A-Fa-f]/.test(char)) {
          ipv4 = false;
        } else {
          badRow();
        }
      } else {
        if (char === '\n') {
          finishRow();
          break;
        }
        if (char !== '\r' || field === 'lf') badRow();
        field = 'lf';
      }
    }
    return offset;
  }

  const sink = new Writable({
    write(bytes, _encoding, done) {
      try {
        decodedBytes += bytes.length;
        if (decodedBytes > limit) throw new MonthlyError('decoded byte budget exceeded');
        const text = bytes.toString('latin1');
        let offset = partial ? partialRow(text, 0) : 0;
        row.lastIndex = offset;
        while (row.test(text)) {
          offset = row.lastIndex;
          records++;
        }
        if (offset < text.length) partialRow(text, offset);
        done();
      } catch (error) {
        done(error);
      }
    },
    final(done) {
      try {
        // A syntactically complete last row can carry no terminal LF.
        if (partial) {
          if (field === 'lf') throw new MonthlyError(`decoded row ${records + 1} ends with a bare CR`);
          if (field !== 'name') badRow();
          finishRow();
        }
        if (records === 0) throw new MonthlyError('decoded archive has no records');
        done();
      } catch (error) {
        done(error);
      }
    },
  });
  return { sink, summary: () => ({ records, decodedBytes }) };
}

function compressedProfile(chunkBytes, expectedBytes) {
  const whole = createHash('sha256');
  let part = createHash('sha256');
  const chunks = [];
  let bytes = 0;
  let size = 0;
  function finishPart() {
    chunks.push({ offset: bytes - size, size, sha256: part.digest('hex') });
    part = createHash('sha256');
    size = 0;
  }
  async function* stream(source) {
    for await (const input of source) {
      if (!(input instanceof Uint8Array)) throw new MonthlyError('monthly source yielded a non-byte input');
      if (input.length > expectedBytes - bytes) throw new MonthlyError('compressed stream exceeds the pinned archive length');
      if (input.length === 0) continue;
      whole.update(input);
      for (let offset = 0; offset < input.length; ) {
        const length = Math.min(chunkBytes - size, input.length - offset);
        part.update(input.subarray(offset, offset + length));
        size += length;
        bytes += length;
        offset += length;
        if (size === chunkBytes) finishPart();
      }
      yield input;
    }
    if (bytes !== expectedBytes) throw new MonthlyError('compressed stream ended before the pinned archive length');
  }
  return {
    stream,
    summary() {
      if (size) finishPart();
      return { bytes, sha256: whole.digest('hex'), chunks };
    },
  };
}

function gzipMembers() {
  const gunzip = createGunzip();
  let paddingBytes = 0;
  // Once zlib stops consuming input, the rest of the wire must be zero
  // padding. Check each write so a later member cannot restart the decoder.
  function checkPadding(input, start, done) {
    if (!input.subarray(start).every((byte) => byte === 0)) {
      done(new MonthlyError('gzip has nonzero data after its terminal zero padding'));
      return;
    }
    paddingBytes += input.length - start;
    done();
  }
  const writable = new Writable({
    write(input, _encoding, done) {
      if (paddingBytes > 0) {
        checkPadding(input, 0, done);
        return;
      }
      const before = gunzip.bytesWritten;
      gunzip.write(input, (error) => {
        if (error) {
          done(error);
          return;
        }
        const consumed = gunzip.bytesWritten - before;
        if (consumed === input.length) done();
        else checkPadding(input, consumed, done);
      });
    },
    final(done) {
      gunzip.end(done);
    },
  });
  return { stream: Duplex.from({ readable: gunzip, writable }), summary: () => ({ paddingBytes }) };
}

/**
 * Validate the archive in one streaming pass. Return a stable plan and a
 * separate completion time only after the transport, gzip and CSV all close.
 * Optional release xetHash and lastModified are exact identity constraints.
 * lastModified is the resolve timestamp in UTC seconds. Listing uploadedAt
 * describes discovery and does not supply the resolve timestamp.
 */
export async function inspectMonthlyRelease(release, { source = monthlySource(), chunkBytes = CHUNK_BYTES, maxDecodedBytes = MAX_DECODED_BYTES, signal: cancellation } = {}) {
  const signal = deadline(cancellation, PASS_DEADLINE_MS);
  const { expectedSha256, expectedRecords } = release;
  integer(chunkBytes, 'chunk byte limit', 1, CHUNK_BYTES);
  integer(release.bytes, 'archive byte length', 1, chunkBytes * MAX_CHUNKS);
  integer(maxDecodedBytes, 'decoded byte limit', 1, MAX_DECODED_BYTES);
  if (expectedSha256 !== undefined && (typeof expectedSha256 !== 'string' || !SHA.test(expectedSha256))) throw new MonthlyError('invalid expected compressed SHA-256');
  if (expectedRecords !== undefined) integer(expectedRecords, 'expected record count', 1, maxDecodedBytes);

  const checkExpected = expectedIdentity(release);
  const pin = checkExpected(await source.pin(release, { signal }));
  if (pin.bytes !== release.bytes) throw new MonthlyError('source pin differs from the expected byte count');
  const compressed = compressedProfile(chunkBytes, pin.bytes);
  const gzip = gzipMembers();
  const csv = csvProfile(maxDecodedBytes);
  await pipeline(({ signal: transferSignal }) => source.read(pin, { signal: transferSignal }), compressed.stream, gzip.stream, csv.sink, { signal });

  const { chunks, ...archive } = compressed.summary();
  const profile = csv.summary();
  if (expectedSha256 !== undefined && archive.sha256 !== expectedSha256) throw new MonthlyError('compressed SHA-256 differs from its independent pin');
  if (expectedRecords !== undefined && profile.records !== expectedRecords) throw new MonthlyError('decoded record count differs from its independent pin');
  return {
    plan: { schema: MONTHLY_PLAN_SCHEMA, source: pin, archive, gzip: gzip.summary(), csv: profile, chunkBytes, chunks },
    fetchedAt: asIso(Date.now()),
  };
}
