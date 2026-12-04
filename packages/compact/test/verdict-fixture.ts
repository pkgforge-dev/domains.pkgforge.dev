import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FACTS_TITLE, jsonEqual, parseFacts, validateBits, validateRegistry } from "@domains/adapter";
import type { FeedPack } from "@domains/feed";
import { repoOf, tierTag } from "@domains/ghcr";
import { loadPsl } from "@domains/names";
import {
  type DatasetCodec,
  expectFromAnnotations,
  type FeedRecord,
  IDX_TITLE,
  type MemorySink,
  PackReader,
  parseHead,
  partsSource,
  partTitle,
  TIME_IDX_TITLE,
  timeCodecOf,
  timePartTitle,
  verifyPack,
} from "@domains/pack";
import { writerId } from "@domains/pack/node";
import { type NewPack, type PackEntry, packFromManifest } from "@domains/root";
import { packManifest, QUARANTINED_INPUTS_ANNOTATION } from "../src/manifest.ts";
import { blobOf } from "../src/verdict.ts";
import { type MemPack, PSL } from "./daily-helpers.ts";

export const REPO = new URL("../../../", import.meta.url);
export const rawRegistry = () => JSON.parse(readFileSync(new URL("config/sources.json", REPO), "utf8"));
export const bits = validateBits(JSON.parse(readFileSync(new URL("config/source-bits.json", REPO), "utf8")));
export const registry = validateRegistry(rawRegistry(), bits);
const psl = await loadPsl(readFileSync(new URL("packages/names/test/fixtures/psl-2026-10-27.dat", REPO)));
assert.equal(psl.sha256, PSL);

export type Retained = Pick<MemPack<unknown>, "text" | "tag" | "idx" | "parts" | "time" | "extra">;

export interface Verified<R> {
  readonly entry: PackEntry;
  readonly descriptor: NewPack;
  readonly json: MemPack<unknown>["json"];
  readonly idx: Uint8Array;
  readonly reader: PackReader<R>;
  readonly facts: ReturnType<typeof parseFacts> | null;
  readonly pin: { readonly repo: string; readonly manifest: string; readonly facts?: PackEntry["idx"] };
}

const title = (layer: MemPack<unknown>["json"]["layers"][number]) => layer.annotations["org.opencontainers.image.title"];
const encoded = (s: string) => new TextEncoder().encode(s);
const sizes = (parts: readonly Uint8Array[]) => parts.map((p) => p.length);
const source = (parts: readonly Uint8Array[]) => ({ ...partsSource(parts), sizes: sizes(parts) });
const head = (idx: Uint8Array) => {
  const h = parseHead(idx, idx.length);
  return { dataset: h.header.dataset, records: h.header.records, keyMin: h.keyMin, keyMax: h.keyMax, parts: h.parts.map((p) => p.bytes) };
};

export async function verifyRetained<R>(repo: string, manifest: string, got: Retained, codec: DatasetCodec<R>): Promise<Verified<R>> {
  assert.equal(blobOf(encoded(got.text)).digest, manifest, "manifest digest");
  const json = JSON.parse(got.text) as MemPack<unknown>["json"];
  const idx = Uint8Array.from(got.idx);
  const parts = got.parts.map((part) => Uint8Array.from(part));
  const time = got.time === null ? null : { idx: Uint8Array.from(got.time.idx), parts: got.time.parts.map((part) => Uint8Array.from(part)) };
  const extra = got.extra.map((x) => ({ title: x.title, bytes: Uint8Array.from(x.bytes) }));
  const layers = new Map(json.layers.map((layer) => [title(layer), layer]));
  assert.equal(layers.size, json.layers.length, "unique layer titles");
  const check = (name: string, bytes: Uint8Array) => {
    const layer = layers.get(name);
    assert.ok(layer, `missing ${name}`);
    assert.deepEqual(blobOf(bytes), { digest: layer.digest, size: layer.size }, `${name} bytes`);
    layers.delete(name);
  };
  check(IDX_TITLE, idx);
  parts.forEach((part, n) => {
    check(partTitle(n), part);
  });
  if (time !== null) {
    check(TIME_IDX_TITLE, time.idx);
    time.parts.forEach((part, n) => {
      check(timePartTitle(n), part);
    });
  }
  extra.forEach((x) => {
    check(x.title, x.bytes);
  });
  assert.equal(layers.size, 0, "all manifest layers accounted for");
  const descriptor = packFromManifest({ repo, tag: got.tag, digest: manifest, json, head: head(idx), timeHead: time === null ? null : head(time.idx) });
  const entry = descriptor.pack;
  const expect = expectFromAnnotations(json.annotations);
  const result = await verifyPack(idx, source(parts), expect, {
    psl,
    registry: registry.sources,
    require: ["idx", "dataset", "length", "header", "count", "sha256", "psl", "sources", "precision", ...(time === null ? [] : ["time" as const])],
    ...(time === null ? {} : { time: { idx: time.idx, parts: source(time.parts) } }),
  });
  assert.ok(result.ok, JSON.stringify(result.errors));
  const reader = await PackReader.open(idx, source(parts), codec, { partSizes: sizes(parts) });
  if (time !== null) {
    const timeCodec = timeCodecOf(codec.id);
    assert.ok(timeCodec);
    const ordered = await PackReader.open(time.idx, source(time.parts), timeCodec, { partSizes: sizes(time.parts) });
    // The fixture checks all fields directly, in addition to the verifier's RowSum.
    for await (const row of ordered.scan()) assert.ok(jsonEqual(row, (await reader.get(row.key)) ?? null), `copies disagree at ${row.key}`);
  }
  const factsBytes = extra.find((layer) => layer.title === FACTS_TITLE)?.bytes;
  const facts = factsBytes === undefined ? null : parseFacts(factsBytes);
  if (facts !== null) {
    const allowed = registry.sources.filter((r) => entry.sources.includes(r.id)).map((r) => r.bit);
    for (const [key, byBit] of facts) {
      const row = await reader.get(key);
      assert.ok(row && "evidence" in (row as object), `facts key absent from domains: ${key}`);
      const record = row as unknown as { sources: { bit: number }[] };
      for (const bit of byBit.keys()) assert.ok(allowed.includes(bit) && record.sources.some((entry) => entry.bit === bit), `facts bit absent from domains: ${bit}`);
    }
  }
  const pin = { repo, manifest, ...(factsBytes === undefined ? {} : { facts: blobOf(factsBytes) }) };
  return { entry, descriptor, json, idx, reader, facts, pin };
}

export function checkDayDomainInputs(packs: readonly Verified<unknown>[], from: string, to: string): void {
  for (const { entry, json } of packs) {
    assert.ok(entry.span.start >= from && entry.span.end <= to, "input outside day");
    assert.ok(entry.tier === "seg" || (entry.tier === "d" && entry.span.start === from && entry.span.end === to), "unqualified day input");
    if (entry.tier === "d") assert.equal(json.annotations[QUARANTINED_INPUTS_ANNOTATION], undefined, "absorbed day requires original inputs");
  }
}

export function writtenFeed(built: FeedPack, sink: MemorySink, timeSink: MemorySink, tier: "h" | "d" | "w", span: PackEntry["span"], sources: readonly string[]) {
  assert.ok(built.time);
  const idx = built.summary.idx;
  const parts = sink.parts();
  const time = { idx: built.time.idx, parts: timeSink.parts() };
  const copies = { idx: blobOf(idx), parts: parts.map(blobOf), time: { idx: blobOf(time.idx), parts: time.parts.map(blobOf) } };
  const tag = tierTag("feed", tier, span.start);
  const precision = sources.length === 1 ? registry.sources.find((s) => s.id === sources[0])?.precision : undefined;
  const manifest = packManifest({
    dataset: "feed",
    tier,
    span,
    tag,
    sources,
    psl: PSL,
    run: "1",
    summary: built.summary,
    writer: writerId(),
    ...(precision === undefined ? {} : { precision }),
    idx: copies.idx,
    parts: copies.parts,
    time: { ...copies.time, idxBytes: time.idx },
  });
  // A registry may serialize the final manifest differently from assembly.
  // The fixture uses distinct final bytes with the same verified objects.
  const text = JSON.stringify(manifest.json, null, 2);
  const retained = { text, tag, idx, parts, time, extra: [] };
  const digest = blobOf(encoded(text)).digest;
  assert.notEqual(digest, manifest.digest);
  return { repo: repoOf("feed"), digest, copies, retained };
}

export async function checkedFeed<R extends FeedRecord>(result: ReturnType<typeof writtenFeed>, codec: DatasetCodec<R>) {
  return verifyRetained(result.repo, result.digest, result.retained, codec);
}
