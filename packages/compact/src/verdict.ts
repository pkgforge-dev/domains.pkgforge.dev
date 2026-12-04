// Offline receipt prototype. The caller supplies verified input descriptors,
// the producer's checked result, and independently trusted publication pins.
import { canonicalJson, type Registry } from "@domains/adapter";
import type { BuildContext } from "@domains/feed";
import { DAY_SECONDS, EPOCH_MS } from "@domains/ledger";
import { BASIS, type FeedRecord, sha256Hex, strongerConfidence } from "@domains/pack";
import type { NewPack, PackEntry } from "@domains/root";

const ID = "oi-nrd-confirmed";
const BIT = 3;
const CLAIM = 1 << BASIS["nrd-ct+rdap"];
const DIRECT = (1 << BASIS.zone) | (1 << BASIS.rdap);
const KNOWN = (1 << (BASIS["ct-first"] + 1)) - 1;
const FORMAT = "domains.feed-verdict.singleton.v1";

type Blob = PackEntry["idx"];
type Span = PackEntry["span"];
type InputPin = Pick<PackEntry, "repo" | "manifest"> & { readonly facts?: Blob };
type CopyPins = Pick<PackEntry, "idx" | "parts"> & { readonly time: NonNullable<PackEntry["time"]> };
type FeedPin = CopyPins & Pick<PackEntry, "repo" | "manifest" | "tier" | "span" | "count" | "psl" | "sources"> & { readonly dataset: "feed" };

interface ScopeBase {
  readonly span: Span;
  readonly psl: string;
  readonly producer: { readonly revision: string; readonly run: string };
  readonly registry: Blob;
}

export type LeafScope = ScopeBase &
  (
    | { readonly kind: "hour"; readonly admitted: readonly InputPin[]; readonly filter: Blob; readonly delta: Blob }
    | {
        readonly kind: "day";
        readonly planningRoot: string;
        readonly admitted: readonly InputPin[];
        readonly excluded: readonly InputPin[];
        readonly base: readonly InputPin[];
        readonly carry: readonly InputPin[];
      }
  );

export type ReceiptScope =
  | LeafScope
  | (ScopeBase & {
      readonly kind: "merge";
      readonly children: readonly { readonly input: InputPin; readonly receipt: Blob }[];
    });

export interface Receipt {
  readonly format: typeof FORMAT;
  readonly scope: ReceiptScope;
  readonly output: FeedPin;
  readonly claims: number;
}

const fail = (reason: string): never => {
  throw new Error(`feed verdict: ${reason}`);
};

export const blobOf = (bytes: Uint8Array): Blob => ({ digest: `sha256:${sha256Hex(bytes)}`, size: bytes.length });
const jsonBlob = (value: unknown): Blob => blobOf(new TextEncoder().encode(canonicalJson(value)));
const equal = (left: unknown, right: unknown): boolean => canonicalJson(left) === canonicalJson(right);

export function registryPin(registry: Registry): Blob {
  const meanings = registry.sources.map(({ id, bit, family, precision, kind, datasets, basis, parser }) => ({
    id,
    bit,
    family,
    precision,
    kind,
    datasets: [...datasets].sort(),
    basis: [...basis].sort(),
    parser,
  }));
  const claims = meanings.filter((s) => s.datasets.includes("domains") && s.basis.some((b) => b === "zone" || b === "rdap" || b === "nrd-ct+rdap"));
  if (
    claims.length !== 1 ||
    claims[0].id !== ID ||
    claims[0].bit !== BIT ||
    claims[0].kind !== "registered_claim" ||
    claims[0].precision !== "second" ||
    !claims[0].basis.includes("nrd-ct+rdap") ||
    claims[0].basis.some((b) => b === "zone" || b === "rdap")
  )
    fail("registry is outside the singleton policy");
  return jsonBlob(meanings);
}

const level = (value: number): boolean => Number.isInteger(value) && value >= 1 && value <= 10;

// The caller supplies a row from the already bound key or time copy.
export function registrationOf(row: FeedRecord): { readonly basis: "nrd-ct+rdap"; readonly confidence: number; readonly sources: readonly [typeof ID] } | null {
  if (!Number.isInteger(row.basis) || row.basis < 0 || row.basis > KNOWN || (row.basis & DIRECT) !== 0) fail(`${row.key} has an unsupported stored basis`);
  if ((row.basis & CLAIM) === 0) {
    if (row.confidence !== 0) fail(`${row.key} has confidence without a registry claim`);
    return null;
  }
  if (!row.sources.includes(BIT) || !level(row.confidence)) fail(`${row.key} has an invalid singleton tuple`);
  return { basis: "nrd-ct+rdap", confidence: row.confidence, sources: [ID] };
}

const epochSecond = (iso: string): number => (Date.parse(iso) - EPOCH_MS) / 1000;

export function checkLeaf(scope: LeafScope, registry: Registry) {
  if (!equal(scope.registry, registryPin(registry))) fail("producer registry pin disagrees");
  const t0 = epochSecond(scope.span.start);
  const t1 = epochSecond(scope.span.end);
  const length = scope.kind === "hour" ? 3600 : DAY_SECONDS;
  if (!Number.isInteger(t0) || t0 < 0 || t0 % length !== 0 || t1 - t0 !== length) fail("invalid producer window");
  let rows = 0;
  let claims = 0;
  const checkEvent: NonNullable<BuildContext["checkEvent"]> = (event, row, window) => {
    if (window.t0 !== t0 || window.t1 !== t1 || row.firstSeen < t0 || row.firstSeen >= t1) fail("row outside the verified producer window");
    let strongest = 0;
    for (const evidence of event.evidence) {
      if (evidence.basis === BASIS.zone || evidence.basis === BASIS.rdap) fail(`${row.key} has unsupported zone or rdap evidence`);
      if (evidence.basis !== BASIS["nrd-ct+rdap"]) continue;
      if (evidence.source !== BIT || !event.sources.some((s) => s.bit === evidence.source) || !level(evidence.confidence)) fail(`${row.key} has unsupported OpenINTEL claim evidence`);
      strongest = strongerConfidence(strongest, evidence.confidence);
    }
    const registered = registrationOf(row);
    if ((registered?.confidence ?? 0) !== strongest) fail(`${row.key} differs from the qualifying input evidence`);
    rows += 1;
    if (registered !== null) claims += 1;
  };
  return { checkEvent, checked: () => ({ rows, claims }) };
}

function feedPin({ dataset, pack }: NewPack): FeedPin {
  if (dataset !== "feed" || pack.time === undefined) return fail("output needs both feed copies");
  const { repo, manifest, tier, span, count, psl, sources, idx, parts, time } = pack;
  return { dataset, repo, manifest, tier, span, count, psl, sources, idx, parts, time };
}

// Writer pins come from the actual completed build. The final retained pack
// has already passed byte and row verification under its manifest digest.
export function receiptFor(scope: ReceiptScope, output: NewPack, copies: CopyPins, checked: { readonly rows: number; readonly claims: number }): Receipt {
  const pin = feedPin(output);
  const tier = scope.kind === "hour" ? "h" : "d";
  if (
    (scope.kind === "merge" ? !["w", "m", "y"].includes(pin.tier) : pin.tier !== tier) ||
    !equal(scope.span, pin.span) ||
    scope.psl !== pin.psl ||
    checked.rows !== pin.count ||
    !Number.isInteger(checked.claims) ||
    checked.claims < 0 ||
    checked.claims > checked.rows ||
    (checked.claims > 0 && !pin.sources.includes(ID))
  )
    fail("output differs from the checked build");
  if (!equal(copies, { idx: pin.idx, parts: pin.parts, time: pin.time })) fail("retained copies differ from the checked build");
  return { format: FORMAT, scope, output: pin, claims: checked.claims };
}

export const receiptPin = (receipt: Receipt): Blob => jsonBlob(receipt);

// expectedScope and approvedReceipt are independently trusted by the caller.
// Rehashing an untrusted receipt alone cannot authenticate who made it.
export function checkReceipt(receipt: Receipt, approvedReceipt: Blob, expectedScope: ReceiptScope, registry: Registry, output: NewPack): void {
  if (receipt.format !== FORMAT || !equal(receiptPin(receipt), approvedReceipt)) fail("unapproved receipt bytes");
  if (!equal(receipt.scope, expectedScope)) fail("producer input scope differs");
  if (!equal(receipt.scope.registry, registryPin(registry))) fail("serving registry differs");
  if (!equal(receipt.output, feedPin(output))) fail("retained output differs");
}
