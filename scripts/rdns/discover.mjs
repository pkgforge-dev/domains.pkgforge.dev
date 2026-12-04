// One shot over the public THC monthly bucket tree. Archive planning pins
// the publisher's resolve and CDN metadata before it reads archive bytes.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { CHUNK_BYTES, isLoopback, MAX_CHUNKS, monthlyRequest, releaseMonth, RESOLVE_BASE } from './monthly.mjs';

export const TREE_URL = 'https://huggingface.co/api/buckets/IP-THC-ORG/Datasets/tree?recursive=true';
const LIST_LIMIT = 64 * 1024;
const DEADLINE_MS = 20_000;
const HEX64 = /^[0-9a-f]{64}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const CSV = /(?:^|[/\\])rdns-[^/\\]*\.csv\.gz$/i;

function isUtc(value) {
  if (typeof value !== 'string' || !TIMESTAMP.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

function releasesOf(bytes) {
  let files;
  try {
    files = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('bucket tree is not UTF-8 JSON');
  }
  if (!Array.isArray(files)) throw new Error('bucket tree is not a list');
  const releases = new Map();
  for (const [index, entry] of files.entries()) {
    if (typeof entry?.path !== 'string' || entry.path === '' || !['file', 'directory'].includes(entry.type)) throw new Error(`bucket tree entry ${index} has invalid type or path`);
    if (!CSV.test(entry.path)) continue;
    const { path, size, xetHash, mtime, uploadedAt } = entry;
    const month = releaseMonth(path);
    if (
      entry.type !== 'file' ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > CHUNK_BYTES * MAX_CHUNKS ||
      typeof xetHash !== 'string' ||
      !HEX64.test(xetHash) ||
      !isUtc(mtime) ||
      !isUtc(uploadedAt)
    )
      throw new Error(`bucket tree CSV entry ${index} has invalid release metadata`);
    if (releases.has(month)) throw new Error(`bucket tree has multiple CSV releases for ${month}`);
    const url = new URL(`${path}?download=true`, RESOLVE_BASE).href;
    releases.set(month, { month, path, url, bytes: size, xetHash, listingMtime: mtime, listingUploadedAt: uploadedAt });
  }
  return [...releases.keys()].sort().map((month) => releases.get(month));
}

export async function discoverMonthlyReleases({ listingUrl = TREE_URL } = {}) {
  const url = new URL(listingUrl);
  if (url.href !== TREE_URL && !isLoopback(url)) throw new Error('invalid monthly listing origin');
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const { response, closed } = await monthlyRequest(url, 'GET', { accept: 'application/json' }, signal, DEADLINE_MS);
  try {
    const { headers, statusCode } = response;
    if (statusCode !== 200 || headers['content-range'] !== undefined) throw new Error(`bucket tree expected a complete HTTP 200 response, received HTTP ${statusCode}`);
    if (headers.link !== undefined) throw new Error('bucket tree has a Link header and may have another page');
    const encoding = headers['content-encoding'];
    const media = headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if ((encoding !== undefined && encoding.toLowerCase() !== 'identity') || media !== 'application/json') throw new Error('bucket tree requires identity-encoded JSON');
    const declared = headers['content-length'];
    const length = declared === undefined ? null : Number(declared);
    if (length !== null && (!/^\d+$/.test(declared) || length > LIST_LIMIT)) throw new Error(`bucket tree exceeds the ${LIST_LIMIT} B listing limit`);
    const buffer = Buffer.alloc(LIST_LIMIT);
    let used = 0;
    for await (const chunk of response) {
      if (used + chunk.length > (length ?? LIST_LIMIT)) throw new Error(`bucket tree exceeds the declared length or ${LIST_LIMIT} B listing limit`);
      used += chunk.copy(buffer, used);
    }
    const error = await closed;
    if (error) throw error;
    if (!response.complete || (length !== null && used !== length)) throw new Error('bucket tree did not return its complete listing');
    if (response.trailers.link !== undefined || response.trailers['content-range'] !== undefined) throw new Error('bucket tree trailers indicate an incomplete listing');
    const bytes = buffer.subarray(0, used);
    return {
      schema: 'domains.thc-rdns-discovery.v1',
      listing: { url: url.href, bytes: used, sha256: createHash('sha256').update(bytes).digest('hex') },
      releases: releasesOf(bytes),
    };
  } finally {
    response.destroy();
  }
}

async function main(argv) {
  if (argv.length > 0) {
    console.error('usage: node scripts/rdns/discover.mjs');
    return 2;
  }
  try {
    console.log(JSON.stringify(await discoverMonthlyReleases()));
    return 0;
  } catch (error) {
    console.error(`rdns discovery: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
