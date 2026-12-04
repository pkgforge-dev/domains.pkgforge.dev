// Unmounted lookup of one reversed domain key in a verified lifetime directory.
// Exact absence depends on the producer's coverage and pack geometry attestation.
// The index is held to its digest. A nonempty part range is held to the DPK1
// block checks, including the CRC in that index, without hashing the whole part.
import type { PackRead, ReadTier } from "@domains/core";
import { GhcrError, type GhcrReader } from "@domains/ghcr";
import { checkLabels, NameError } from "@domains/names";
import { type DomainRecord, PackError, PART_HEADER_BYTES, readPartHeader } from "@domains/pack";
import type { ApiCache } from "./cache.ts";
import { ImmutableError, keepImmutable, readImmutable } from "./ghcr.ts";
import { checkLifetimeShardIndex, type LifetimeDirectory, LifetimeDirectoryError } from "./lifetime-directory.ts";
import { openPack } from "./pack.ts";

export interface WorkBudget {
  // Each function reserves one slot from the caller's request-wide budget.
  takePack(): boolean;
  takeBlock(): boolean;
}

interface LifetimeReadOptions {
  readonly g: GhcrReader;
  readonly cache: ApiCache;
  readonly directory: LifetimeDirectory;
  // From trusted publication context. The directory cannot choose a repository.
  readonly repo: string;
  readonly budget: WorkBudget;
}

type LifetimeRead =
  | { readonly state: "found"; readonly record: DomainRecord; readonly tiers: readonly ReadTier[] }
  | { readonly state: "absent"; readonly tiers: readonly ReadTier[] }
  | { readonly state: "work-budget" }
  | { readonly state: "unavailable"; readonly cause: Error };

class BlockBudgetError extends Error {}

export async function readLifetime(key: string, { g, cache, directory, repo, budget }: LifetimeReadOptions): Promise<LifetimeRead> {
  const shard = directory.seek(key);
  if (!budget.takePack()) return { state: "work-budget" };
  const reads: PackRead[] = [];
  const tiers = (): ReadTier[] => [...new Set(reads.map(({ tier }) => tier))];
  try {
    const pack = { repo, tag: `lifetime-${shard.ordinal}`, idx: shard.idx, parts: [shard.part], sources: [] };
    const reader = await openPack(g, cache, pack, reads, {
      checkIndex(bytes) {
        checkLifetimeShardIndex(shard, bytes);
      },
      onBlock() {
        if (!budget.takeBlock()) throw new BlockBudgetError();
      },
    });
    const { header } = reader.index;
    if (header.records === 0) {
      // Both the receipt and index require exactly one header-only part.
      const whole = await readImmutable(g, cache, repo, shard.part.digest, 0, PART_HEADER_BYTES, { whole: shard.part.size });
      const part = readPartHeader(whole.bytes);
      if (part.part !== 0 || part.dataset !== header.dataset || part.codec !== header.codec || part.recordsPerBlock !== header.recordsPerBlock) {
        throw new LifetimeDirectoryError("the empty lifetime part header disagrees with its index");
      }
      keepImmutable(cache, whole);
      return { state: "absent", tiers: [...new Set([...tiers(), whole.tier])] };
    }

    // blockOf has no header-maximum shortcut. Above the claimed maximum it
    // selects the tail, which must be decoded before we can prove absence.
    const entry = (await reader.blockOf(key)) ?? (await reader.index.entry(0));
    const next = entry.index + 1 < header.blocks ? await reader.index.entry(entry.index + 1) : null;
    const record = await reader.checkedRecords(entry, (records) => {
      // The pack decoder checks the record count, strict order and the first
      // key against the entry. Check this block's far edge before using a row.
      const last = records[records.length - 1].key;
      if (next === null ? last !== shard.key_max : last >= next.key) {
        throw new PackError("order", next === null ? "the lifetime tail ends at a different key from its index maximum" : "the lifetime block reaches the start of the next block");
      }
      let match: DomainRecord | null = null;
      for (const row of records) {
        try {
          checkLabels(row.key);
        } catch (error) {
          if (error instanceof NameError) throw new PackError("record", "the lifetime block contains an invalid domains key");
          throw error;
        }
        if ((shard.lo !== null && row.key < shard.lo) || (shard.hi !== null && row.key >= shard.hi)) {
          throw new PackError("record", "the lifetime block contains a key outside its interval");
        }
        if (row.key === key) {
          if (!("evidence" in row)) throw new PackError("record", "the lifetime record is missing its domains fields");
          match = row;
        }
      }
      return match;
    });
    return record === null ? { state: "absent", tiers: tiers() } : { state: "found", record, tiers: tiers() };
  } catch (cause) {
    if (cause instanceof BlockBudgetError) return { state: "work-budget" };
    if (
      cause instanceof LifetimeDirectoryError ||
      cause instanceof ImmutableError ||
      (cause instanceof GhcrError && cause.code !== "usage") ||
      (cause instanceof PackError && cause.code !== "usage")
    ) {
      return { state: "unavailable", cause };
    }
    throw cause;
  }
}
