// Read a digest-pinned PSL anonymously before opening the Kafka probe.
import { parseArgs } from 'node:util';
import { artifactType, ghcrReader, MANIFEST_MAX_BYTES, parseManifest, repoOf, SOURCE_URL } from '@domains/ghcr';
import { loadPsl } from '@domains/names';
import { USER_AGENT } from '../lib/user-agent.mjs';
import { DEFAULT_URL, MAX_BYTES } from '../ref/fetch-psl.mjs';
import { isMain, run, UsageError } from './kafka-cli.mjs';
import { cutTimes, DRAIN_SCHEMA, measure, SCHEMA, sha256 } from './oi-cs-skew.mjs';
import { reserveReceipt } from './oi-cs-skew-output.mjs';

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const HASH = /^[a-f0-9]{64}$/;
const ANN = 'dev.pkgforge.domains.';
const REQUIRED = ['anchor', 'psl-manifest', 'psl-sha256', 'out'];
const OPTIONS = Object.fromEntries([...REQUIRED, 'mode'].map((key) => [key, { type: 'string' }]));
const USAGE = 'usage: node scripts/measure/oi-cs-skew-cli.mjs --anchor UTC --psl-manifest sha256:HEX --psl-sha256 HEX --out FILE [--mode boundary|drain]';

export async function loadPinnedPsl(reader, manifest, sha) {
  if (!DIGEST.test(manifest) || !HASH.test(sha)) throw new Error('require the full manifest digest and PSL SHA-256');
  const repo = repoOf('ref');
  const response = await reader.getManifest(repo, manifest);
  if (response.bytes.byteLength > MANIFEST_MAX_BYTES || response.digest !== manifest || `sha256:${sha256(response.bytes)}` !== manifest) {
    throw new Error('PSL manifest bytes differ from the digest pin or exceed the manifest limit');
  }
  const json = parseManifest(response.bytes, manifest);
  const layer = json.layers?.[0];
  const ann = json.annotations;
  if (
    json.artifactType !== artifactType('ref') ||
    json.layers?.length !== 1 ||
    json.manifests !== undefined ||
    layer?.annotations?.['org.opencontainers.image.title'] !== 'public_suffix_list.dat' ||
    layer.mediaType !== 'text/plain' ||
    layer.digest !== `sha256:${sha}` ||
    ann?.[`${ANN}sha256`] !== sha ||
    ann[`${ANN}url`] !== DEFAULT_URL ||
    ann[`${ANN}bytes`] !== String(layer.size) ||
    ann['org.opencontainers.image.source'] !== SOURCE_URL
  ) {
    throw new Error('the ref manifest does not describe the pinned Public Suffix List');
  }
  if (layer.size < 1 || layer.size > MAX_BYTES) throw new Error('pinned PSL layer exceeds the file limit or is empty');
  const { bytes } = await reader.readRange(repo, layer.digest, 0, layer.size, { signal: AbortSignal.timeout(15_000) });
  if (bytes.byteLength !== layer.size || sha256(bytes) !== sha) throw new Error('PSL layer differs from the byte pin');
  const psl = await loadPsl(bytes);
  return { psl, manifest };
}

function options(argv) {
  let args;
  try {
    const { values, tokens } = parseArgs({ args: argv, options: OPTIONS, tokens: true });
    if (REQUIRED.some((key) => values[key] === undefined) || new Set(tokens.map((token) => token.name)).size !== tokens.length) throw new Error('one value per input required');
    args = values;
    if (args.mode !== undefined && args.mode !== 'boundary' && args.mode !== 'drain') throw new Error('mode must be boundary or drain');
    cutTimes(args.anchor);
  } catch (error) {
    throw new UsageError(`${error.message}\n${USAGE}`);
  }
  if (!DIGEST.test(args['psl-manifest']) || !HASH.test(args['psl-sha256']) || !args.out || args.out.includes('\0') || Date.parse(args.anchor) > Date.now()) throw new UsageError(USAGE);
  return args;
}

export async function main(argv, { reader, measureProbe = measure, out = console.log } = {}) {
  const args = options(argv);
  const drain = args.mode === 'drain';
  const receipt = reserveReceipt(args.out);
  let result;
  try {
    try {
      const pin = await loadPinnedPsl(reader ?? ghcrReader({ userAgent: USER_AGENT, timeoutMs: 8000 }), args['psl-manifest'], args['psl-sha256']);
      result = drain ? await measureProbe(args.anchor, pin, { mode: 'drain' }) : await measureProbe(args.anchor, pin);
    } catch (error) {
      const missing = {
        schema: drain ? DRAIN_SCHEMA : SCHEMA,
        anchor: args.anchor,
        psl: { manifest: args['psl-manifest'], sha256: args['psl-sha256'] },
        complete: false,
        error: { code: error.code ?? 'preflight', message: error.message },
      };
      result = { ...missing, receipt_sha256: sha256(JSON.stringify(missing)) };
    }
    receipt.write(result);
  } finally {
    receipt.close();
  }
  out(`oi-cs-skew: wrote ${receipt.file}; ${result.complete ? 'complete' : 'incomplete'}; receipt sha256:${result.receipt_sha256}`);
  return result.complete ? 0 : 1;
}

if (isMain(import.meta.url)) await run('oi-cs-skew', main);
