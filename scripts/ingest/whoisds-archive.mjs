// One explicit WhoisDS archive capture per run. Stage reads the source.
// Publish accepts a locally verified stage. Resume completes an existing
// public capture. Both use the workflow's token for writes.
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { GhcrError, WORKFLOW_RUN_ID } from '@domains/ghcr';
import { anonymousReader } from '../ghcr/check-public.mjs';
import { ArchiveError, HEX, pathDay, stage } from './whoisds/model.mjs';
import { publish, resume, verify } from './whoisds/registry.mjs';

export const EXIT = Object.freeze({ ok: 0, fault: 1, usage: 2, private: 4 });
const MODES = Object.freeze({ stage: ['day', 'out'], publish: ['day', 'stage'], resume: ['day', 'zip-sha256'], verify: ['day', 'zip-sha256'] });
const OPTIONS = Object.fromEntries([...new Set(Object.values(MODES).flat())].map((key) => [key, { type: 'string' }]));

function parse(argv) {
  const args = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS, tokens: true });
  const [mode] = args.positionals;
  const used = args.tokens.filter((token) => token.kind === 'option').map((token) => token.name);
  if (args.positionals.length !== 1 || !Object.hasOwn(MODES, mode) || used.length !== MODES[mode].length || MODES[mode].some((key) => !used.includes(key))) {
    throw new ArchiveError('use stage --day --out, publish --day --stage, resume --day --zip-sha256, or verify --day --zip-sha256');
  }
  const values = args.values;
  pathDay(values.day);
  if (MODES[mode].includes('zip-sha256') && !HEX.test(values['zip-sha256'])) throw new ArchiveError('resume and verify need the ZIP SHA-256 in full lowercase hex');
  return { mode, ...values };
}

export async function main(argv, deps = {}) {
  const { now, fetch, out = console.log, err = console.error } = deps;
  let args;
  try {
    args = parse(argv);
  } catch (error) {
    err(error instanceof ArchiveError ? error.message : 'invalid archive command arguments');
    return EXIT.usage;
  }
  try {
    if (args.mode === 'stage') {
      const captured = await stage(args.day, args.out, { fetch, now });
      out(JSON.stringify(captured === null ? { action: 'pending', pathDay: args.day } : { action: 'staged', pathDay: args.day, rawSha256: captured.zip.sha256 }));
      return EXIT.ok;
    }

    if (args.mode === 'verify') {
      const reader = deps.reader ?? anonymousReader();
      const result = await verify(args.day, args['zip-sha256'], { ...deps, reader, log: () => {} });
      out(JSON.stringify(result));
      return EXIT.ok;
    }

    const env = deps.env ?? { ...process.env };
    if (deps.env === undefined) delete process.env.REGISTRY_TOKEN;
    if (!env.REGISTRY_TOKEN || !env.GITHUB_ACTOR || !WORKFLOW_RUN_ID.test(env.GITHUB_RUN_ID ?? '')) {
      err('archive publication requires the workflow actor, run id and its own token');
      return EXIT.usage;
    }
    if (args.mode === 'resume' && args.day > new Date((now ?? Date.now)()).toISOString().slice(0, 10)) {
      err('the requested path day lies after the run day');
      return EXIT.usage;
    }
    const reader = deps.reader ?? anonymousReader();
    const writer = { ...deps, env, reader, log: () => {} };
    const result = args.mode === 'resume' ? await resume(args.day, args['zip-sha256'], writer) : await publish(args.day, args.stage, writer);
    out(JSON.stringify(result));
    return EXIT.ok;
  } catch (error) {
    if (error instanceof GhcrError && (error.code === 'refused' || error.code === 'missing')) {
      err('the requested archive evidence did not read anonymously');
      return EXIT.private;
    }
    err(error instanceof ArchiveError ? error.message : 'the archive operation failed');
    return EXIT.fault;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
