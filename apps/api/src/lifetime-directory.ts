// Unmounted DOM-032/033 fixture seam. The root and directory blob pins come
// from an already verified publication. Coverage is a producer attestation:
// matching the live input set cannot prove what a publisher actually merged.
import { DIGEST, sha256Digest } from "@domains/ghcr";
import { checkLabels, NameError } from "@domains/names";
import { checkPartSizes, DEFAULT_PART_LIMIT, DOMAINS_CODEC, type Idx, IDX_HEADER_BYTES, PART_HEADER_BYTES, readIdx } from "@domains/pack";
import { canonical, type PackEntry } from "@domains/root";
import { type BlobRef, MAX_IDX_BYTES, MAX_PAGE_ENTRIES, MAX_RAW_BLOCK_BYTES, MAX_RECORDS_PER_BLOCK } from "./pack.ts";
import type { LoadedRoot } from "./root.ts";

export const LIFETIME_DIRECTORY_FORMAT = "domains.lifetime-directory.v1";
export const LIFETIME_POLICY = "domains.lifetime-observations.v1";
export const MAX_LIFETIME_DIRECTORY_BYTES = 1024 * 1024;
// Matches the offline builder's limit on ranges, including the two open ends.
const MAX_INTERVALS = 256;
// Same sources.json read envelope as the verdict-input join.
const MAX_SOURCE_LAYER_BYTES = 1024 * 1024;

export class LifetimeDirectoryError extends Error {
  override name = "LifetimeDirectoryError";
}

interface LifetimeBasis {
  readonly digest: string;
  // Ordered by repository and manifest, like the tuple list in the digest.
  readonly manifests: readonly string[];
}

interface LifetimeShard {
  readonly ordinal: number;
  readonly lo: string | null;
  readonly hi: string | null;
  readonly count: number;
  readonly key_min: string | null;
  readonly key_max: string | null;
  readonly idx: BlobRef;
  readonly part: BlobRef;
}

function refuse(message: string): never {
  throw new LifetimeDirectoryError(message);
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && value.length === 71 && DIGEST.test(value);
}

function whole(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function fields(value: unknown, keys: readonly string[], at: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) refuse(`${at} is not an object`);
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) refuse(`${at} has missing or unknown fields`);
  return value as Record<string, unknown>;
}

function domainKey(value: unknown, at: string): string {
  if (typeof value !== "string") refuse(`${at} is not a domains key`);
  try {
    checkLabels(value);
  } catch (error) {
    if (error instanceof NameError) refuse(`${at} is not a domains key`);
    throw error;
  }
  return value;
}

function blob(value: unknown, min: number, max: number, at: string): BlobRef {
  const { digest, size } = fields(value, ["digest", "size"], at);
  if (!isDigest(digest) || !whole(size, min, max)) refuse(`${at} needs a digest and a size of ${min} to ${max} B`);
  return Object.freeze({ digest, size });
}

function inputTuple(pack: PackEntry) {
  return [
    pack.repo,
    pack.manifest,
    [pack.idx.digest, pack.idx.size],
    pack.parts.map(({ digest, size }) => [digest, size]),
    pack.count,
    pack.key_min,
    pack.key_max,
    pack.sources,
    pack.psl,
    pack.tier,
    [pack.span.start, pack.span.end],
    pack.quarantine === true,
  ];
}

function compareInputs(a: PackEntry, b: PackEntry): number {
  if (a.repo !== b.repo) return a.repo < b.repo ? -1 : 1;
  return a.manifest < b.manifest ? -1 : a.manifest > b.manifest ? 1 : 0;
}

export async function lifetimeBasis(loaded: LoadedRoot): Promise<LifetimeBasis> {
  const root = loaded.datasets();
  const sources = loaded.sources;
  if (sources === null || !isDigest(sources.digest) || !whole(sources.size, 1, MAX_SOURCE_LAYER_BYTES)) refuse("the root has no valid sources.json pin");
  const packs = [...(root.datasets.domains ?? [])].sort(compareInputs);
  const manifests = new Set<string>();
  for (const pack of packs) {
    if (manifests.has(pack.manifest)) refuse(`the input basis repeats manifest ${pack.manifest}`);
    if (pack.psl !== root.psl) refuse(`the input ${pack.manifest} has a different PSL from the root`);
    manifests.add(pack.manifest);
  }
  // Exclude the enclosing root digest and mutable promotion facts so that
  // rollback can restore the same semantic basis under a new root manifest.
  const encoded = canonical(["domains.lifetime-input-basis.v1", "domains", LIFETIME_POLICY, root.psl, sources.digest, packs.map(inputTuple)]);
  return { digest: await sha256Digest(new TextEncoder().encode(encoded)), manifests: Object.freeze([...manifests]) };
}

function within(key: string, lo: string | null, hi: string | null): boolean {
  return (lo === null || key >= lo) && (hi === null || key < hi);
}

function parseShard(value: unknown, basis: string, ordinal: number, lo: string | null, hi: string | null): LifetimeShard {
  const at = `lifetime interval ${ordinal}`;
  const receipt = fields(value, ["ordinal", "lo", "hi", "basis", "count", "key_min", "key_max", "idx", "part"], at);
  if (receipt.basis !== basis || receipt.ordinal !== ordinal || receipt.lo !== lo || receipt.hi !== hi) refuse(`${at} has a different basis or interval`);
  const { count } = receipt;
  if (!whole(count, 0, Number.MAX_SAFE_INTEGER)) refuse(`${at} has an invalid count`);
  let keyMin: string | null = null;
  let keyMax: string | null = null;
  if (count === 0) {
    if (receipt.key_min !== null || receipt.key_max !== null) refuse(`${at} has bounds for an empty pack`);
  } else {
    keyMin = domainKey(receipt.key_min, `${at} key_min`);
    keyMax = domainKey(receipt.key_max, `${at} key_max`);
    if (!within(keyMin, lo, hi) || !within(keyMax, lo, hi) || (count === 1 ? keyMin !== keyMax : keyMin >= keyMax)) refuse(`${at} has inconsistent key bounds`);
  }
  const idx = blob(receipt.idx, IDX_HEADER_BYTES, MAX_IDX_BYTES, `${at} index`);
  // At the trial geometry every shard is one part. Empty DPK1 packs still
  // have a part header and a real index, supplied in the receipt.
  const part = blob(receipt.part, count === 0 ? PART_HEADER_BYTES : PART_HEADER_BYTES + 1, count === 0 ? PART_HEADER_BYTES : DEFAULT_PART_LIMIT, `${at} part`);
  return Object.freeze({ ordinal, lo, hi, count, key_min: keyMin, key_max: keyMax, idx, part });
}

export class LifetimeDirectory {
  readonly #cuts: readonly string[];
  readonly #shards: readonly LifetimeShard[];

  private constructor(cuts: readonly string[], shards: readonly LifetimeShard[]) {
    this.#cuts = cuts;
    this.#shards = shards;
  }

  static async verify(root: LoadedRoot, pin: BlobRef, bytes: Uint8Array): Promise<LifetimeDirectory> {
    const { digest, size } = blob(pin, 1, MAX_LIFETIME_DIRECTORY_BYTES, "lifetime directory layer");
    if (bytes.byteLength !== size) refuse("the lifetime directory layer has a different size from its pin");
    // Use one snapshot for the async digest and all subsequent parsing.
    const held = new Uint8Array(bytes);
    if ((await sha256Digest(held)) !== digest) refuse("the lifetime directory layer has a different digest from its pin");
    let value: unknown;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(held);
      value = JSON.parse(text);
    } catch {
      refuse("the lifetime directory layer is not UTF-8 JSON");
    }
    const doc = fields(value, ["format", "policy", "basis", "inputs", "cuts", "shards"], "lifetime directory");
    if (doc.format !== LIFETIME_DIRECTORY_FORMAT || doc.policy !== LIFETIME_POLICY) refuse("the lifetime directory format or policy is unsupported");

    const expected = await lifetimeBasis(root);
    if (doc.basis !== expected.digest) refuse("the lifetime directory names a different live input basis");
    // Every slot attests to the same whole-basis scope. Store the exact
    // expected list just once so that the directory grows linearly.
    if (!Array.isArray(doc.inputs) || doc.inputs.length !== expected.manifests.length || doc.inputs.some((id, i) => id !== expected.manifests[i])) {
      refuse("the lifetime directory does not cover the exact live inputs");
    }
    if (!Array.isArray(doc.cuts) || doc.cuts.length >= MAX_INTERVALS) refuse(`the lifetime directory needs fewer than ${MAX_INTERVALS} cuts`);
    const cuts = doc.cuts.map((cut, i) => domainKey(cut, `lifetime cut ${i}`));
    if (cuts.some((cut, i) => i > 0 && cuts[i - 1] >= cut)) refuse("lifetime cuts must be strictly ascending");
    if (!Array.isArray(doc.shards) || doc.shards.length !== cuts.length + 1) refuse("the lifetime directory needs one receipt for each interval");
    const shards = doc.shards.map((receipt, i) => parseShard(receipt, expected.digest, i, cuts[i - 1] ?? null, cuts[i] ?? null));
    // Requiring the canonical representation also rejects duplicate JSON
    // members, which JSON.parse alone would silently take the last of.
    if (canonical(value) !== text) refuse("the lifetime directory must use canonical JSON");
    return new LifetimeDirectory(cuts, shards);
  }

  seek(key: string): LifetimeShard {
    domainKey(key, "lookup key");
    let lo = 0;
    let hi = this.#cuts.length;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (key < this.#cuts[mid]) hi = mid;
      else lo = mid + 1;
    }
    return this.#shards[lo];
  }
}

// Checks the selected shard's actual index pin, geometry and receipt before
// a reader can trust its empty marker or address a part range.
export async function verifyLifetimeShardIndex(shard: LifetimeShard, bytes: Uint8Array): Promise<Idx> {
  if (!whole(shard.idx.size, IDX_HEADER_BYTES, MAX_IDX_BYTES) || bytes.byteLength !== shard.idx.size) refuse("the lifetime shard index has an invalid size or disagrees with its receipt");
  const held = new Uint8Array(bytes);
  if ((await sha256Digest(held)) !== shard.idx.digest) refuse("the lifetime shard index has a different digest from its receipt");
  return checkLifetimeShardIndex(shard, held);
}

// openPack has already verified these same bytes against the shard's blob pin.
export function checkLifetimeShardIndex(shard: LifetimeShard, verifiedBytes: Uint8Array): Idx {
  const index = readIdx(verifiedBytes);
  const { header, keyMin, keyMax } = index.head;
  if (header.dataset !== DOMAINS_CODEC.id || header.records !== shard.count || keyMin !== shard.key_min || keyMax !== shard.key_max) {
    refuse("the lifetime shard index dataset, count or bounds disagree with its receipt");
  }
  checkPartSizes(index.head, [shard.part.size]);
  if (header.recordsPerBlock > MAX_RECORDS_PER_BLOCK || header.pageEntries > MAX_PAGE_ENTRIES || index.entries.some(({ raw }) => raw > MAX_RAW_BLOCK_BYTES)) {
    refuse("the lifetime shard index exceeds the reader's block or page limits");
  }
  const { entries } = index;
  if (entries.length > 0) {
    const first = entries[0];
    const last = entries[entries.length - 1];
    if (first.key !== keyMin) refuse("the lifetime shard index minimum disagrees with the first block");
    // A singleton tail exposes its maximum. A multi-record tail needs a
    // larger key, whose exact identity can only be checked from the records.
    if (keyMax === null || (last.records === 1 ? last.key !== keyMax : last.key >= keyMax)) {
      refuse("the lifetime shard index maximum disagrees with the final block");
    }
  }
  let previous: string | undefined;
  for (const { key } of entries) {
    if (!within(domainKey(key, "lifetime block key"), shard.lo, shard.hi)) refuse("the lifetime shard index has a block outside its interval");
    if (previous !== undefined && key <= previous) refuse("lifetime domains block starts must be strictly ascending");
    previous = key;
  }
  return index;
}
