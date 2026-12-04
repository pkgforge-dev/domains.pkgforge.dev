// Offline materialization of one key range of held domains observations.
import { type BlockEntry, checkKey, type Compress, DOMAINS_CODEC, type DomainRecord, MemorySink, mergeRecords, PackReader, type PackSummary, writePack } from "@domains/pack";
import { CompactError } from "./errors.ts";
import { MAX_RANGES, rangeBounds } from "./range.ts";

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const isDigest = (value: string): boolean => typeof value === "string" && value.length === 71 && DIGEST.test(value);
const RAW_BLOCK_BYTES = 1024 * 1024;
const INDEX_BYTES = 1024 * 1024;
const RECORDS_PER_BLOCK = 8192;

interface VerifiedDomains {
  readonly manifest: string;
  readonly reader: PackReader<DomainRecord>;
}

interface LifetimeShardLimits {
  // Read and cache budgets for opening the verified inputs are the caller's.
  // The merge retains one decoded block and one head per participating input.
  readonly inputs: number;
  // Charge all rows and both packed and raw bytes of each touched block,
  // including rows outside the shard at the edges of the range.
  readonly inputRecords: number;
  readonly inputBytes: number;
  readonly outputRecords: number;
  readonly outputRawBytes: number;
  // Part headers, packed blocks and index together. The in-memory sink
  // briefly holds both individual writes and the assembled result.
  readonly outputBytes: number;
}

interface LifetimeShardOptions {
  // The caller verifies the root manifest and its source layer, selects the
  // held domains inputs, and verifies each manifest, index and part against
  // its digest before supplying the reader. A PackReader verifies its block
  // format and CRC, which alone do not verify a manifest or a part digest.
  // The caller is responsible for proving completeness and compatible key
  // and source meanings for the range under this root and its pinned PSL and
  // registry. The returned basis describes precisely the supplied inputs.
  readonly root: string;
  readonly inputs: readonly VerifiedDomains[];
  // A shared list of strictly increasing cuts gives each numbered range
  // disjoint ownership: lower inclusive, upper exclusive, either end open.
  readonly cuts: readonly string[];
  readonly range: number;
  readonly limits: LifetimeShardLimits;
  readonly compress: Compress;
  readonly recordsPerBlock?: number;
}

interface LifetimeShard {
  readonly root: string;
  readonly manifests: readonly string[];
  readonly range: number;
  readonly lo?: string;
  readonly hi?: string;
  readonly summary: PackSummary;
  readonly parts: readonly Uint8Array[];
}

function bounded(n: number, limit: number, label: string): void {
  if (n > limit) throw new CompactError("range", `lifetime shard exceeds its ${label} limit of ${limit}`);
}

class BudgetedReader extends PackReader<DomainRecord> {
  readonly #input: PackReader<DomainRecord>;
  readonly #charge: (entry: BlockEntry) => void;

  constructor(input: PackReader<DomainRecord>, charge: (entry: BlockEntry) => void) {
    super(input.index, input.source, input.codec, input.maxRawBlockBytes);
    this.#input = input;
    this.#charge = charge;
  }

  override records(entry: BlockEntry): Promise<DomainRecord[]> {
    this.#charge(entry);
    return this.#input.records(entry);
  }
}

// Rebuild a range from its current inputs. Extrema and strongest confidence
// cannot be subtracted from an earlier shard when one input is replaced.
export async function buildLifetimeShard(options: LifetimeShardOptions): Promise<LifetimeShard> {
  const { root, range, cuts, recordsPerBlock, compress } = options;
  if (!isDigest(root)) throw new CompactError("usage", "lifetime shard requires a root manifest digest");
  if (typeof compress !== "function") throw new CompactError("usage", "lifetime shard requires a compressor");
  const limits = { ...options.limits };
  for (const field of ["inputs", "inputRecords", "inputBytes", "outputRecords", "outputRawBytes", "outputBytes"] as const) {
    const limit = limits[field];
    if (!Number.isSafeInteger(limit) || limit < 1) throw new CompactError("usage", `lifetime shard ${field} limit must be a positive safe integer`);
  }
  if (recordsPerBlock !== undefined && (!Number.isSafeInteger(recordsPerBlock) || recordsPerBlock < 1 || recordsPerBlock > RECORDS_PER_BLOCK))
    throw new CompactError("usage", `lifetime shard recordsPerBlock must be 1 to ${RECORDS_PER_BLOCK}`);
  if (cuts.length >= MAX_RANGES) throw new CompactError("usage", `lifetime shard takes fewer than ${MAX_RANGES} cuts`);
  for (const [i, cut] of cuts.entries()) {
    checkKey(cut, `lifetime shard cut ${i}`);
    bounded(cut.length, DOMAINS_CODEC.maxKeyBytes, "cut length");
    if (i > 0 && cut <= cuts[i - 1]) throw new CompactError("usage", `lifetime shard cut ${i} must be above its predecessor`);
  }
  const { lo, hi } = rangeBounds(cuts, range);

  bounded(options.inputs.length, limits.inputs, "inputs");
  const inputs = options.inputs.map(({ manifest, reader }) => ({ manifest, reader })).sort((a, b) => (a.manifest < b.manifest ? -1 : a.manifest > b.manifest ? 1 : 0));
  for (const [i, { manifest, reader }] of inputs.entries()) {
    if (!isDigest(manifest)) throw new CompactError("usage", `lifetime shard input ${i} requires a manifest digest`);
    if (i > 0 && manifest === inputs[i - 1].manifest) throw new CompactError("usage", `lifetime shard repeats input manifest ${manifest}`);
    if (reader.codec !== DOMAINS_CODEC) throw new CompactError("usage", `lifetime shard input ${manifest} must use the domains codec`);
  }

  let inputRecords = 0;
  let inputBytes = 0;
  const charge = (entry: BlockEntry): void => {
    bounded(entry.records, RECORDS_PER_BLOCK, "input block records");
    bounded(entry.raw, RAW_BLOCK_BYTES, "input block raw bytes");
    bounded(entry.records, limits.inputRecords - inputRecords, "input records remaining");
    bounded(entry.raw + entry.packed, limits.inputBytes - inputBytes, "input bytes remaining");
    inputRecords += entry.records;
    inputBytes += entry.raw + entry.packed;
  };
  const merged = mergeRecords(
    inputs.map(({ reader }) => new BudgetedReader(reader, charge).scan(lo, hi)),
    DOMAINS_CODEC,
  );
  async function* rows(): AsyncGenerator<DomainRecord> {
    let count = 0;
    for await (const row of merged) {
      bounded(++count, limits.outputRecords, "output records");
      yield row;
    }
  }

  let outputRawBytes = 0;
  const sink = new MemorySink();
  const summary = await writePack(rows(), {
    codec: DOMAINS_CODEC,
    recordsPerBlock,
    maxIndexBytes: INDEX_BYTES,
    maxBytes: limits.outputBytes,
    compress: (codec, raw) => {
      bounded(raw.length, RAW_BLOCK_BYTES, "output block raw bytes");
      bounded(raw.length, limits.outputRawBytes - outputRawBytes, "output raw bytes remaining");
      outputRawBytes += raw.length;
      return compress(codec, raw);
    },
    sink,
  });
  // Keep staging private until the complete pack passes all limits.
  return { root, manifests: inputs.map(({ manifest }) => manifest), range, lo, hi, summary, parts: sink.parts() };
}
