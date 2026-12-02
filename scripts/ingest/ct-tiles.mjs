// Read one names tile under an explicit Chrome v3 list pin. This diagnostic
// has no state, writer, or publication capability.
import { createReadStream } from 'node:fs';
import { get as httpsGet } from 'node:https';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseRecording } from '@domains/adapter';
import { artifactType, ghcrReader, refTag, repoOf, SOURCE_URL } from '@domains/ghcr';
import { loadPsl } from '@domains/names';
import { LOG_LIST_MAX_BYTES, readPinnedTile, replayTileWire, TILE_WIRE_BYTES, tileHeaders, verifyLogList } from '../../adapters/ct-tiles/src/index.ts';
import { checkLogList, LOG_LIST_URL } from '../ghcr/ref-inputs.mjs';
import { USER_AGENT } from '../lib/user-agent.mjs';
import { MAX_BYTES as PSL_MAX_BYTES } from '../ref/fetch-psl.mjs';
import { readBlob } from '../root/lib.mjs';

const REQUEST_TIMEOUT_MS = 8000;
const MAX_RECORDING_BYTES = 2 * TILE_WIRE_BYTES;
const SHA256 = /^[0-9a-f]{64}$/;
const ANN = 'dev.pkgforge.domains.';
const USAGE = 'usage: node scripts/ingest/ct-tiles.mjs --ct-list FILE|ref --ct-list-sha256 HEX --psl FILE --log-id BASE64 --tile N --width N (--live | --recording FILE --wire-sha256 HEX)';
const REQUIRED_OPTIONS = ['ct-list', 'ct-list-sha256', 'psl', 'log-id', 'tile', 'width'];
const OPTIONS = {
  ...Object.fromEntries([...REQUIRED_OPTIONS, 'recording', 'wire-sha256'].map((name) => [name, { type: 'string' }])),
  live: { type: 'boolean' },
};

async function readBounded(input, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of input) {
    length += chunk.length;
    if (length > limit) throw new Error(`input exceeds ${limit} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

export const readBoundedFile = (path, limit) => readBounded(createReadStream(path, { end: limit }), limit);

// node:https consumes transfer framing and preserves Content-Encoding. The
// total deadline covers DNS, headers and the complete bounded body.
export async function getTileWire(url, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.username || target.password || target.hash || target.search) throw new Error('invalid names tile HTTPS request');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > REQUEST_TIMEOUT_MS) throw new Error('invalid names tile read timeout');
  const response = await new Promise((accept, reject) => {
    const request = httpsGet(target, { agent: false, headers: tileHeaders(USER_AGENT), maxHeaderSize: 8192, rejectUnauthorized: true, signal: AbortSignal.timeout(timeoutMs) }, accept);
    request.once('error', reject);
  });
  const status = response.statusCode;
  const headers = { get: (name) => response.headersDistinct[name.toLowerCase()]?.join(', ') ?? null };
  try {
    if (status !== 200) {
      response.destroy();
      return { status, headers, body: null };
    }
    const declared = headers.get('content-length');
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > TILE_WIRE_BYTES)) throw new Error('invalid or oversized names tile Content-Length');
    const bytes = await readBounded(response, TILE_WIRE_BYTES);
    if (!response.complete) throw new Error('names tile response ended before its HTTP message completed');
    return { status, headers, body: new Response(bytes).body };
  } finally {
    if (!response.complete) response.destroy();
  }
}

// The tag names only twelve hash characters. The manifest and the complete
// layer both have to bind the full user-supplied hash.
export async function readRefList(reader, pin) {
  if (!SHA256.test(pin)) throw new Error('CT list requires a full lowercase SHA-256 pin');
  const repo = repoOf('ref');
  const tag = refTag('ctlogs', pin);
  const { json, digest } = await reader.getManifest(repo, tag);
  const expectedLayer = `sha256:${pin}`;
  const layer = json.layers?.[0];
  const ann = json.annotations;
  if (
    json.artifactType !== artifactType('ref') ||
    json.layers?.length !== 1 ||
    layer?.annotations?.['org.opencontainers.image.title'] !== 'log_list.json' ||
    layer.mediaType !== 'application/json' ||
    layer.digest !== expectedLayer ||
    ann?.[`${ANN}sha256`] !== pin ||
    ann[`${ANN}url`] !== LOG_LIST_URL ||
    ann[`${ANN}bytes`] !== String(layer.size) ||
    ann['org.opencontainers.image.source'] !== SOURCE_URL
  ) {
    throw new Error(`ref:${tag} does not describe the pinned Chrome list`);
  }
  const bytes = await readBlob(reader, repo, layer, {}, LOG_LIST_MAX_BYTES);
  return { bytes, digest };
}

function options(argv) {
  const { values: args, tokens } = parseArgs({ args: argv, options: OPTIONS, tokens: true });
  const valid =
    tokens.every((token) => token.kind === 'option') &&
    new Set(tokens.map((token) => token.name)).size === tokens.length &&
    REQUIRED_OPTIONS.every((key) => typeof args[key] === 'string' && args[key] !== '') &&
    SHA256.test(args['ct-list-sha256']) &&
    /^\d+$/.test(args.tile) &&
    /^\d+$/.test(args.width);
  const live = args.live === true && args.recording === undefined && args['wire-sha256'] === undefined;
  const replay = args.live === undefined && typeof args.recording === 'string' && args.recording !== '' && args['ct-list'] !== 'ref' && SHA256.test(args['wire-sha256']);
  if (!valid || (!live && !replay)) throw new Error(USAGE);
  return args;
}

export async function main(argv, { out = console.log, err = console.error } = {}) {
  let args;
  try {
    args = options(argv);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (error.message !== USAGE) err(`ct-tiles: ${error.message}`);
    err(USAGE);
    return 2;
  }
  try {
    const pin = args['ct-list-sha256'];
    const input =
      args['ct-list'] === 'ref'
        ? await readRefList(ghcrReader({ userAgent: USER_AGENT, timeoutMs: REQUEST_TIMEOUT_MS }), pin)
        : { bytes: await readBoundedFile(args['ct-list'], LOG_LIST_MAX_BYTES), digest: null };
    const list = verifyLogList(input.bytes, pin);
    checkLogList(input.bytes);
    const psl = await loadPsl(await readBoundedFile(args.psl, PSL_MAX_BYTES));
    let wire = getTileWire;
    if (args.live !== true) {
      const recording = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readBoundedFile(args.recording, MAX_RECORDING_BYTES)));
      wire = replayTileWire(parseRecording(recording, args.recording), USER_AGENT);
    }
    const tile = await readPinnedTile(list, { logId: args['log-id'], tile: Number(args.tile), width: Number(args.width) }, psl, wire, args['wire-sha256']);
    out(
      JSON.stringify({
        transport: args.live === true ? 'https' : 'recording',
        ct_list_sha256: tile.ctListSha256,
        ct_list_manifest: input.digest,
        psl_sha256: psl.sha256,
        source: tile.log.source,
        log_id: tile.log.id,
        url: tile.url,
        entries: tile.entries,
        before_epoch: tile.beforeEpoch,
        names: tile.names.length,
        domains: tile.domains.length,
        refused: tile.refused,
        raw_bytes: tile.raw.length,
        raw_sha256: tile.raw.sha256,
        decoded_bytes: tile.decodedBytes,
      }),
    );
    return 0;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    err(`ct-tiles: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
