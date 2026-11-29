// scripts/lib/args.mjs — `--flag`, `--key value`, `--key=value` and positionals.
// A key given twice keeps its last value, and repeatedFlag names it, so a
// script that takes one value a flag can refuse the repeat instead of
// dropping the first without a word. The list sits under a symbol that is
// not enumerable: no flag can be it, and a listing of the keys never shows it.
const REPEATED = Symbol('repeated');

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

export class ArgsSyntaxError extends UsageError {}

export function parseArgs(argv, UsageErrorType = ArgsSyntaxError) {
  const out = { _: [] };
  const repeated = [];
  Object.defineProperty(out, REPEATED, { value: repeated, enumerable: false });
  const set = (k, v) => {
    if (k === '_' || k === '__proto__') throw new UsageErrorType(`reserved flag --${k}`);
    if (Object.hasOwn(out, k) && !repeated.includes(k)) repeated.push(k);
    Object.defineProperty(out, k, { value: v, writable: true, enumerable: true, configurable: true });
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    if (eq !== -1) {
      set(a.slice(2, eq), a.slice(eq + 1));
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      set(a.slice(2), argv[++i]);
    } else {
      set(a.slice(2), true);
    }
  }
  return out;
}

// Report syntax errors at CLI entry points that return their own exit status.
export function parseCliArgs(argv, command, report = console.error) {
  try {
    return parseArgs(argv);
  } catch (error) {
    if (!(error instanceof ArgsSyntaxError)) throw error;
    report(`${command}: ${error.message}`);
    return null;
  }
}

// The first flag of parseArgs's result given twice, or null.
export const repeatedFlag = (args) => args[REPEATED]?.[0] ?? null;
