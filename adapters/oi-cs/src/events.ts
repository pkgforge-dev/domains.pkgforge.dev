import type { SegmentRecord } from "@domains/adapter";
import { key, normalise, type Psl, split } from "@domains/names";
import { BASIS, FLAG_EXACT, FLAG_WILDCARD } from "@domains/pack";

export const SOURCE = "oi-cs";
export const BIT = 4;
export const EPOCH_S = Date.UTC(2026, 0, 1) / 1000;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const MAX_LOG_LABELS = 32;

type Event = {
  readonly seen: number;
  readonly names: ReadonlyMap<string, number>;
  readonly domains: ReadonlySet<string>;
};

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

// Compare provider spelling after normalization, before applying our ICANN
// registrable-domain cut. A provider's private-suffix site can be a valid
// name that differs from our registrable domain.
function providerDomains(value: unknown, psl: Psl): Set<string> | null {
  if (!Array.isArray(value)) return null;
  const keys = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") return null;
    const normalized = normalise(item, psl);
    if ("refused" in normalized || normalized.wild) return null;
    keys.add(key(normalized.name));
  }
  return keys;
}

interface Observation {
  first: number;
  last: number;
  flags: number;
}

function observe(byKey: Map<string, Observation>, key: string, seen: number, flags: number): void {
  const existing = byKey.get(key);
  if (existing === undefined) {
    byKey.set(key, { first: seen, last: seen, flags });
    return;
  }
  existing.first = Math.min(existing.first, seen);
  existing.last = Math.max(existing.last, seen);
  existing.flags |= flags;
}

function* recordsOf(byKey: ReadonlyMap<string, Observation>, withEvidence: boolean): Iterable<SegmentRecord> {
  for (const key of [...byKey.keys()].sort()) {
    const row = byKey.get(key)!;
    const first = row.first - EPOCH_S;
    const sources = [{ bit: BIT, first, last: row.last - EPOCH_S }];
    const record = { key, flags: row.flags, sources };
    yield withEvidence ? { ...record, evidence: [{ tier: 3, basis: BASIS["ct-first"], source: BIT, at: first, confidence: 0 }] } : record;
  }
}

export class Observations {
  private readonly psl: Psl;
  private readonly names = new Map<string, Observation>();
  private readonly domains = new Map<string, Observation>();
  private readonly logs = new Map<string, number>();
  private readonly stats = {
    messages: 0,
    malformed: 0,
    refused_names: 0,
    malformed_names: 0,
    sld_compared: 0,
    sld_unusable: 0,
    sld_disagreed: 0,
    log_unusable: 0,
    log_overflow: 0,
  };

  constructor(psl: Psl) {
    this.psl = psl;
  }

  parse(value: Uint8Array | null): Event | null {
    this.stats.messages += 1;
    let json: unknown;
    try {
      json = value === null ? null : JSON.parse(utf8.decode(value));
    } catch {
      json = null;
    }
    if (!isObject(json) || typeof json.seen !== "number" || !Number.isSafeInteger(json.seen) || !Array.isArray(json.domain_list)) {
      this.stats.malformed += 1;
      return null;
    }

    this.countLog(json.source);
    const names = new Map<string, number>();
    const domains = new Set<string>();
    for (const item of json.domain_list) {
      if (typeof item !== "string") {
        this.stats.malformed_names += 1;
        continue;
      }
      const normalized = normalise(item, this.psl);
      if ("refused" in normalized) {
        this.stats.refused_names += 1;
        continue;
      }
      const nameKey = key(normalized.name);
      const flag = normalized.wild ? FLAG_WILDCARD : FLAG_EXACT;
      names.set(nameKey, (names.get(nameKey) ?? 0) | flag);
      const reg = split(normalized.name, this.psl).reg;
      if (reg !== null) domains.add(key(reg));
    }

    const supplied = providerDomains(json.sld_list, this.psl);
    if (supplied === null) this.stats.sld_unusable += 1;
    else {
      this.stats.sld_compared += 1;
      if (supplied.size !== domains.size || [...supplied].some((candidate) => !domains.has(candidate))) this.stats.sld_disagreed += 1;
    }
    return { seen: json.seen, names, domains };
  }

  private countLog(value: unknown): void {
    if (typeof value !== "string" || !/^[\x20-\x7e]{1,120}$/.test(value)) {
      this.stats.log_unusable += 1;
      return;
    }
    const count = this.logs.get(value);
    if (count !== undefined) this.logs.set(value, count + 1);
    else if (this.logs.size < MAX_LOG_LABELS) this.logs.set(value, 1);
    else this.stats.log_overflow += 1;
  }

  add(event: Event, maxKeys = Infinity): boolean {
    let remaining = maxKeys - this.keys;
    if (event.names.size + event.domains.size > remaining) {
      for (const name of event.names.keys()) if (!this.names.has(name)) remaining -= 1;
      for (const domain of event.domains) if (!this.domains.has(domain)) remaining -= 1;
      if (remaining < 0) return false;
    }
    for (const [name, flags] of event.names) observe(this.names, name, event.seen, flags);
    for (const domain of event.domains) observe(this.domains, domain, event.seen, 0);
    return true;
  }

  get keys(): number {
    return this.names.size + this.domains.size;
  }

  records(dataset: "names" | "domains"): Iterable<SegmentRecord> {
    return dataset === "names" ? recordsOf(this.names, false) : recordsOf(this.domains, true);
  }

  counts(): Readonly<Record<string, number>> {
    const { sld_compared, sld_disagreed } = this.stats;
    return {
      ...this.stats,
      ...Object.fromEntries([...this.logs].map(([label, count]) => [`log.${label}`, count])),
      names: this.names.size,
      domains: this.domains.size,
      ...(sld_compared === 0 ? {} : { sld_disagreement_rate: sld_disagreed / sld_compared }),
    };
  }
}
