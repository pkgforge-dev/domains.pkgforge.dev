import { createHash } from 'node:crypto';
import { USER_AGENT } from '../lib/user-agent.mjs';

const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';
const METADATA_LIMIT = 64 * 1024;
const HEADER_LIMIT = 8 * 1024;
const LINE_LIMIT = 1024;
const ROW_LIMIT = 8_000_000;
const LATE_MS = 48 * 60 * 60 * 1000;
const DEADLINE_MS = 120_000;
const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const GIT_ID = /^[0-9a-f]{40}$/;
const COUNT = /^[1-9][0-9]*$/;
const RATE_VALUE = /^(?:0|[1-9][0-9]{0,11})$/;
const TEXT_CONTROL = /[\x00-\x1f\x7f-\x9f\ufeff]/u;
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export const RAW_LIMIT = 64 * 1024 * 1024;
export const SHA256 = /^[0-9a-f]{64}$/;
export const TARGETS = Object.freeze({
  'cenk-10': Object.freeze({
    source: 'cenk-nrd',
    repo: 'cenk/nrd',
    path: 'nrd-last-10-days.txt',
    window: 'last-10-days',
    label: 'Newly Registered Domains (Last 10 days)',
  }),
  'hagezi-7': Object.freeze({
    source: 'hagezi-nrd',
    repo: 'hagezi/nrd',
    path: 'domains/nrd7.txt',
    window: 'days-7-to-1',
    label: 'Domains from 7 days ago to yesterday (the last day)',
  }),
  'hagezi-14-8': Object.freeze({
    source: 'hagezi-nrd',
    repo: 'hagezi/nrd',
    path: 'domains/nrd14-8.txt',
    window: 'days-14-to-8',
    label: 'Domains from 14 days ago to 8 days ago',
  }),
});

export class RollingArchiveError extends Error {}
const fault = (message) => new RollingArchiveError(message);

export function coordinates(target, commit, blob, inputBytes) {
  if (!Object.hasOwn(TARGETS, target) || typeof commit !== 'string' || !GIT_ID.test(commit) || typeof blob !== 'string' || !GIT_ID.test(blob)) {
    throw fault('choose a closed source path and its full lowercase Git commit and blob IDs');
  }
  const bytes = Number(inputBytes);
  if (!COUNT.test(String(inputBytes)) || !Number.isSafeInteger(bytes) || bytes > RAW_LIMIT) throw fault('the pinned length must be 1 B to 64 MiB');
  const profile = TARGETS[target];
  return Object.freeze({ target, commit, blob, bytes, ...profile, url: `${RAW}/${profile.repo}/${commit}/${profile.path}` });
}

function utc(value) {
  const ms = Date.parse(value);
  if (typeof value !== 'string' || !Number.isFinite(ms) || new Date(ms).toISOString().replace('.000Z', 'Z') !== value) throw fault('archive timestamp is not canonical UTC');
  return ms;
}

function publisherStamp(value, seconds) {
  const match = /^(\d{1,2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2})(?::(\d{2}))? UTC$/.exec(value ?? '');
  if (match === null || (match[6] !== undefined) !== seconds) throw fault('invalid publisher UTC stamp');
  const [, day, mon, year, hour, minute, second = '00'] = match;
  const month = MONTHS.indexOf(mon) + 1;
  const stamp = `${year}-${String(month).padStart(2, '0')}-${day.padStart(2, '0')}T${hour}:${minute}:${second}Z`;
  utc(stamp);
  return stamp;
}

function publisherFacts(profile, fields) {
  const cenk = profile.target === 'cenk-10';
  if (fields.get('Description') !== profile.label) throw fault('the publisher header names a different rolling window');
  const count = fields.get(cenk ? 'Domains' : 'Number of entries');
  const countForm = cenk ? /^(?:[1-9][0-9]*|[1-9][0-9]{0,2}(?:,[0-9]{3})+)$/ : COUNT;
  if (!countForm.test(count ?? '')) throw fault('invalid publisher row count');
  const declaredRows = Number(count.replaceAll(',', ''));
  if (declaredRows > ROW_LIMIT) throw fault('publisher row count exceeds the archive limit');
  const publishedAt = publisherStamp(fields.get(cenk ? 'Last update' : 'Last modified'), cenk);
  if (cenk) return { publishedAt, declaredRows, version: null, lifetimeHours: null, expiresAt: null };
  const version = fields.get('Version');
  const lifetime = /^([1-9][0-9]?) hours?$/.exec(fields.get('Expires') ?? '');
  if (!/^\d{4}(?:\.\d{1,8}){3}$/.test(version ?? '') || lifetime === null) throw fault('invalid publisher version or lifetime');
  const lifetimeHours = Number(lifetime[1]);
  const expiresAt = new Date(utc(publishedAt) + lifetimeHours * 3_600_000).toISOString().replace('.000Z', 'Z');
  return { publishedAt, declaredRows, version, lifetimeHours, expiresAt };
}

function lineReader(profile) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const pending = Buffer.alloc(LINE_LIMIT);
  const fields = new Map();
  const cenk = profile.target === 'cenk-10';
  const relevant = new Set(cenk ? ['Last update', 'Domains'] : ['Description', 'Expires', 'Last modified', 'Version', 'Number of entries']);
  let held = 0;
  let headerLines = 0;
  let headerBytes = 0;
  let publisher;
  let rows = 0;

  function line(bytes, terminated) {
    const width = bytes.length + Number(terminated);
    if (terminated && bytes.at(-1) === 13) bytes = bytes.subarray(0, -1);
    if (headerLines === 0 && publisher === undefined && bytes.subarray(0, 3).equals(BOM)) bytes = bytes.subarray(3);
    let text;
    try {
      text = decoder.decode(bytes);
    } catch {
      throw fault('the raw file contains invalid UTF-8');
    }
    if (TEXT_CONTROL.test(text)) throw fault('the raw file contains a text control');
    if (publisher === undefined && (text === '' || text.startsWith('#'))) {
      headerBytes += width;
      if (++headerLines > 64 || headerBytes > HEADER_LIMIT) throw fault('the publisher header exceeds its limit');
      const label = text.slice(1).trim();
      const split = label.indexOf(':');
      const cenkTitle = cenk && label.startsWith('Newly Registered Domains');
      const key = cenkTitle ? 'Description' : label.slice(0, split).trim();
      if (cenkTitle || (split >= 0 && relevant.has(key))) {
        if (fields.has(key)) throw fault('a publisher field appears more than once');
        fields.set(key, cenkTitle ? label : label.slice(split + 1).trim());
      }
      return;
    }
    if (text === '') return;
    if (text.startsWith('#') || /\s/u.test(text)) throw fault('a raw data line must contain one unspaced row');
    publisher ??= publisherFacts(profile, fields);
    if (++rows > publisher.declaredRows) throw fault('raw row count exceeds the publisher declaration');
  }

  return {
    add(chunk) {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start);
        const bytes = chunk.subarray(start, end < 0 ? chunk.length : end);
        if (held + bytes.length > LINE_LIMIT) throw fault('a raw text line exceeds its byte limit');
        if (end >= 0 && held === 0) line(bytes, true);
        else {
          bytes.copy(pending, held);
          held += bytes.length;
          if (end >= 0) {
            line(pending.subarray(0, held), true);
            held = 0;
          }
        }
        if (end < 0) break;
        start = end + 1;
      }
    },
    finish() {
      if (held > 0) line(pending.subarray(0, held), false);
      if (publisher === undefined || rows !== publisher.declaredRows) throw fault('raw row count differs from the publisher declaration');
      return publisher;
    },
  };
}

export async function inspectRaw(input, pin, write = null) {
  const git = createHash('sha1').update(`blob ${pin.bytes}\0`);
  const raw = createHash('sha256');
  const lines = lineReader(pin);
  let bytes = 0;
  for await (const part of input) {
    const chunk = Buffer.from(part.buffer, part.byteOffset, part.byteLength);
    bytes += chunk.length;
    if (bytes > pin.bytes) throw fault('the raw body exceeds its pinned length');
    git.update(chunk);
    raw.update(chunk);
    lines.add(chunk);
    if (write !== null) await write(chunk);
  }
  if (bytes !== pin.bytes) throw fault('the raw body ended before its pinned length');
  if (git.digest('hex') !== pin.blob) throw fault('the exact raw bytes do not match the pinned Git blob');
  return { sha256: raw.digest('hex'), publisher: lines.finish() };
}

function boundedHeaders(response) {
  let bytes = 0;
  let fields = 0;
  for (const [key, value] of response.headers) {
    bytes += key.length + value.length;
    if (++fields > 96 || bytes > 16 * 1024) throw fault('an origin response exceeds the HTTP header limit');
  }
  const encoding = response.headers.get('content-encoding');
  if (encoding !== null && encoding !== 'identity') throw fault('the origin did not serve identity encoding');
}

function statusFault(stage, { headers, status }) {
  const message = `the pinned origin ${stage} returned HTTP ${status}`;
  if (status !== 403 && status !== 429) return fault(message);
  const githubApi = stage !== 'raw body';
  const names = githubApi ? ['x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'retry-after'] : ['retry-after'];
  const details = [];
  if (githubApi && headers.get('x-ratelimit-remaining') === '0') details.push('GitHub API primary rate limit exhausted');
  for (const name of names) {
    const value = headers.get(name);
    if (value !== null && RATE_VALUE.test(value)) details.push(`${name}=${value}`);
  }
  return fault(details.length === 0 ? message : `${message} (${details.join(', ')})`);
}

async function request(fetch, stage, url, signal, accept, consume) {
  const response = await fetch(url, { redirect: 'error', signal, headers: { accept, 'accept-encoding': 'identity', 'user-agent': USER_AGENT } });
  try {
    boundedHeaders(response);
    if (response.status !== 200) throw statusFault(stage, response);
    if (response.body === null || response.redirected || (response.url && response.url !== url)) throw fault('the pinned origin did not return a direct body');
    return await consume(response);
  } catch (error) {
    // Closing an already errored body can reject with the same transport fault.
    if (response.body !== null && !response.body.locked) await response.body.cancel().catch(() => {});
    throw error;
  }
}

async function metadata(fetch, stage, url, signal, accept) {
  return request(fetch, stage, url, signal, accept, async ({ body, headers }) => {
    const length = headers.get('content-length');
    if (length !== null && (!COUNT.test(length) || Number(length) > METADATA_LIMIT)) throw fault('origin metadata exceeds its byte limit');
    const bytes = Buffer.alloc(METADATA_LIMIT);
    let used = 0;
    for await (const chunk of body) {
      if (used + chunk.byteLength > bytes.length) throw fault('origin metadata exceeds its byte limit');
      bytes.set(chunk, used);
      used += chunk.byteLength;
    }
    if (length !== null && used !== Number(length)) throw fault('origin metadata length differs from its header');
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)));
    } catch {
      throw fault('origin metadata is not UTF-8 JSON');
    }
  });
}

function httpValue(value) {
  if (value !== null && (typeof value !== 'string' || !/^[\x20-\x7e]{1,512}$/.test(value))) throw fault('invalid raw HTTP validator or cache header');
  return value;
}

export function receiptOf(pin, inspection, commitAt, capturedAt, headers) {
  const elapsed = utc(capturedAt);
  const commitAgeMs = elapsed - utc(commitAt);
  const publisherAgeMs = elapsed - utc(inspection.publisher.publishedAt);
  if (commitAgeMs < 0 || publisherAgeMs < 0) throw fault('a publisher or path commit timestamp lies after transport completion');
  const expired = inspection.publisher.expiresAt === null ? null : elapsed >= utc(inspection.publisher.expiresAt);
  return {
    format: 'domains.rolling-nrd-capture.v1',
    target: pin.target,
    source: pin.source,
    repo: pin.repo,
    path: pin.path,
    window: pin.window,
    origin: { url: pin.url, commit: pin.commit, commitAt, blob: pin.blob },
    raw: { bytes: pin.bytes, sha256: inspection.sha256 },
    transport: { capturedAt, etag: httpValue(headers.etag), lastModified: httpValue(headers.lastModified), httpExpires: httpValue(headers.httpExpires) },
    publisher: { ...inspection.publisher, ageMs: publisherAgeMs, expired, olderThan48Hours: pin.target === 'cenk-10' ? null : publisherAgeMs > LATE_MS },
    pathCommit: { ageMs: commitAgeMs, olderThan48Hours: pin.target === 'cenk-10' ? commitAgeMs > LATE_MS : null },
  };
}

export async function captureOrigin(pin, write, { fetch = globalThis.fetch, now = Date.now, signal = AbortSignal.timeout(DEADLINE_MS) } = {}) {
  const repo = `${API}/repos/${pin.repo}`;
  const history = await metadata(fetch, 'commit path history', `${repo}/commits?sha=${pin.commit}&path=${encodeURIComponent(pin.path)}&per_page=1`, signal, 'application/vnd.github+json');
  if (!Array.isArray(history) || history.length !== 1 || history[0]?.sha !== pin.commit) throw fault('the supplied commit is not the latest path commit at that revision');
  const commitAt = history[0]?.commit?.committer?.date;
  utc(commitAt);
  const file = await metadata(fetch, 'exact Contents', `${repo}/contents/${pin.path}?ref=${pin.commit}`, signal, 'application/vnd.github.object+json');
  if (file?.type !== 'file' || file.path !== pin.path || file.sha !== pin.blob || file.size !== pin.bytes || file.download_url !== pin.url)
    throw fault('the pinned Contents path, commit, blob or length differs');
  return request(fetch, 'raw body', pin.url, signal, 'text/plain', async ({ body, headers }) => {
    if (headers.get('content-length') !== String(pin.bytes) || headers.has('content-range')) throw fault('the raw HTTP length does not match the full pinned object');
    const transport = { etag: httpValue(headers.get('etag')), lastModified: httpValue(headers.get('last-modified')), httpExpires: httpValue(headers.get('expires')) };
    const inspection = await inspectRaw(body, pin, write);
    const capturedAt = new Date(now()).toISOString().replace('.000Z', 'Z');
    signal.throwIfAborted();
    return receiptOf(pin, inspection, commitAt, capturedAt, transport);
  });
}
