import assert from "node:assert/strict";
import { test } from "node:test";
import { artifactType, MANIFEST_MAX_BYTES, repoOf, TITLE } from "@domains/ghcr";
import { BloomFilter, HashDelta } from "@domains/ledger";
import { BASIS, DOMAINS_CODEC, FEED_CODEC, MemorySink } from "@domains/pack";
import { nodeCompress } from "@domains/pack/node";
import { buildRoot, canonical, checkSourcesLayer, layerBytes, type NewPack, rollbackRoot, type RootJson, sourcesLayer, validateRoot } from "@domains/root";
import { buildHour, hourOf, membershipOf } from "../../../packages/compact/src/hour.ts";
import { buildLifetimeShard } from "../../../packages/compact/src/lifetime.ts";
import { EMPTY_CONFIG, MANIFEST_MEDIA_TYPE } from "../../../packages/compact/src/manifest.ts";
import { blobOf, checkLeaf, checkReceipt, type LeafScope, receiptFor, receiptPin, registryPin } from "../../../packages/compact/src/verdict.ts";
import { domain, PSL, segment } from "../../../packages/compact/test/daily-helpers.ts";
import { checkedFeed, registry, verifyRetained, writtenFeed } from "../../../packages/compact/test/verdict-fixture.ts";
import {
  checkQueryEvidenceManifest,
  QUERY_EVIDENCE_FORMAT,
  QUERY_EVIDENCE_MAX_BYTES,
  QUERY_EVIDENCE_MEDIA_TYPE,
  QUERY_EVIDENCE_REPO,
  QUERY_EVIDENCE_TITLE,
  queryEvidenceReference,
} from "../../../packages/root/src/query-evidence.ts";
import { LIFETIME_DIRECTORY_FORMAT, LIFETIME_POLICY, LifetimeDirectory, lifetimeBasis } from "../src/lifetime-directory.ts";
import { headOf, LoadedRoot } from "../src/root.ts";

const encode = (value: unknown) => new TextEncoder().encode(canonical(value));
const fixtureFormat = "domains.query-evidence-fixture.v1";
const hour = hourOf("2026101905");
const span = { start: hour.start, end: hour.end };
const created = "2026-10-19T06:00:02Z";
const source = "oi-nrd-confirmed";
const newPsl = "7".repeat(64);

function rootOf(add: readonly NewPack[] = []) {
  return buildRoot({ live: null, now: created, psl: PSL, add });
}

function manifestOf(blob: ReturnType<typeof blobOf>) {
  return {
    schemaVersion: 2,
    mediaType: MANIFEST_MEDIA_TYPE,
    artifactType: artifactType("ref"),
    config: EMPTY_CONFIG,
    layers: [{ ...blob, mediaType: QUERY_EVIDENCE_MEDIA_TYPE, annotations: { [TITLE]: QUERY_EVIDENCE_TITLE } }],
    annotations: { "dev.pkgforge.domains.sha256": blob.digest.slice("sha256:".length) },
  };
}

function referenceFor(blob: ReturnType<typeof blobOf>, manifest: Uint8Array) {
  return { format: QUERY_EVIDENCE_FORMAT, manifest: blobOf(manifest).digest, blob };
}

test("query evidence reference requires exact versioned fields, lowercase digests and a bounded size", () => {
  const root = rootOf();
  const blob = blobOf(encode({ fixture: true }));
  const ref = referenceFor(blob, encode(manifestOf(blob)));
  assert.equal(queryEvidenceReference(root), null);
  for (const size of [1, QUERY_EVIDENCE_MAX_BYTES]) {
    const atBound = { ...ref, blob: { ...blob, size } };
    const additive = { ...root, query_evidence: atBound };
    const parsed = queryEvidenceReference(additive);
    assert.deepEqual(parsed, atBound);
    assert.ok(Object.isFrozen(parsed?.blob));
  }
  for (const query_evidence of [
    undefined,
    null,
    [],
    {},
    { format: ref.format, manifest: ref.manifest },
    { ...ref, format: "domains.query-evidence-ref.v2" },
    { ...ref, repo: QUERY_EVIDENCE_REPO },
    { ...ref, tag: "latest" },
    { ...ref, manifest: "latest" },
    { ...ref, manifest: `${ref.manifest}\n` },
    { ...ref, blob: { ...blob, digest: blob.digest.toUpperCase() } },
    { ...ref, blob: { ...blob, digest: `${blob.digest}\n` } },
    { ...ref, blob: { ...blob, mediaType: QUERY_EVIDENCE_MEDIA_TYPE } },
    ...[0, -1, 1.5, NaN, Infinity, "1", QUERY_EVIDENCE_MAX_BYTES + 1].map((size) => ({ ...ref, blob: { ...blob, size } })),
  ]) {
    const additive = { ...root, query_evidence };
    assert.equal(validateRoot(additive, { strict: false }), additive);
    assert.throws(() => queryEvidenceReference(additive), /query_evidence/);
  }
});

test("query evidence manifest requires the fixed repository, exact bytes and one pinned ref layer", async () => {
  const root = rootOf();
  const blob = blobOf(encode({ fixture: true }));
  const json = manifestOf(blob);
  const bytes = layerBytes({ ...json, annotations: { ...json.annotations, "org.opencontainers.image.source": "fixture" } });
  const check = async (candidate: Uint8Array) => {
    const reference = queryEvidenceReference(validateRoot({ ...root, query_evidence: referenceFor(blob, candidate) }, { strict: false }));
    assert.ok(reference);
    await checkQueryEvidenceManifest(reference, QUERY_EVIDENCE_REPO, candidate);
    return reference;
  };
  const parsed = await check(bytes);
  await assert.rejects(checkQueryEvidenceManifest(parsed, repoOf("root"), bytes), /come from ref/);
  await assert.rejects(checkQueryEvidenceManifest(parsed, QUERY_EVIDENCE_REPO, encode(json)), /manifest digest/);
  await assert.rejects(check(new Uint8Array(MANIFEST_MAX_BYTES + 1)), /manifest needs/);
  await assert.rejects(check(Uint8Array.of(255)), /UTF-8 JSON/);
  const [layer] = json.layers;
  for (const invalid of [
    { ...json, schemaVersion: 1 },
    { ...json, artifactType: artifactType("root") },
    { ...json, mediaType: "application/json" },
    { ...json, config: undefined },
    { ...json, manifests: [] },
    { ...json, layers: [] },
    { ...json, layers: [layer, layer] },
    { ...json, layers: [{ ...layer, mediaType: "text/plain" }] },
    { ...json, layers: [{ ...layer, annotations: { [TITLE]: "sources.json" } }] },
    { ...json, layers: [{ ...layer, digest: blobOf(Uint8Array.of(0)).digest }] },
    { ...json, layers: [{ ...layer, size: layer.size + 1 }] },
    { ...json, annotations: {} },
    { ...json, annotations: { "dev.pkgforge.domains.sha256": blob.digest } },
  ])
    await assert.rejects(check(layerBytes(invalid)), /query_evidence/);
});

test("query evidence manifest refuses duplicate decoded member names within each object", async () => {
  const root = rootOf();
  const blob = blobOf(encode({ fixture: true }));
  const { layers, ...manifest } = manifestOf(blob);
  const digest = `"digest": "${blob.digest}"`;
  const alternate = `"sha256:${"0".repeat(64)}"`;
  const standard = JSON.stringify({ layers, nested: [{ a: '{:"}' }, { a: 1, child: { a: 2 } }], ...manifest }, null, 2);
  const check = (text: string) => {
    const bytes = new TextEncoder().encode(text);
    const reference = queryEvidenceReference(validateRoot({ ...root, query_evidence: referenceFor(blob, bytes) }, { strict: false }));
    assert.ok(reference);
    return checkQueryEvidenceManifest(reference, QUERY_EVIDENCE_REPO, bytes);
  };
  await check(` \t\r\n${standard.replace(digest, `"\\u0064igest" : "${blob.digest}"`)}\r\n`);
  for (const ambiguous of [
    standard.replace(digest, `"digest": ${alternate}, ${digest}`),
    standard.replace(digest, `"\\u0064igest": ${alternate}, ${digest}`),
    standard.replace('"dev.pkgforge.domains.sha256":', `"dev.pkgforge.domains.sha256": "${"0".repeat(64)}", "dev.pkgforge.domains.sha256":`),
    standard.replace('"layers":', '"layers": [], "layers":'),
    standard.replace('"a": 2', '"a"\t: 1, "a": 2'),
  ]) {
    assert.notEqual(ambiguous, standard);
    await assert.rejects(check(ambiguous), /repeats an object member/);
  }
  await assert.rejects(check(standard.slice(0, -1)), /not UTF-8 JSON/);
});

function sourceBytesFor(root: RootJson, options: { rows?: Parameters<typeof sourcesLayer>[0]["registry"]; fetched?: Record<string, string> } = {}) {
  return layerBytes(sourcesLayer({ root, registry: options.rows ?? registry.sources.map((row) => ({ ...row })), fetched: options.fetched }));
}

function loaded(root: RootJson, sourceBytes: Uint8Array, queryEvidence?: ReturnType<typeof referenceFor>) {
  const json = queryEvidence === undefined ? { ...root } : { ...root, query_evidence: queryEvidence };
  const rootLayer = blobOf(layerBytes(json));
  const sources = blobOf(sourceBytes);
  return new LoadedRoot(blobOf(encode({ rootLayer, sources })).digest, rootLayer, headOf(json), { json, validated: null }, sources);
}

async function fixture() {
  const from = hour.t0 + 1;
  const row = { ...domain("com.query-evidence-fixture", source, from), evidence: [{ tier: 2, basis: BASIS["nrd-ct+rdap"], source: 3, at: from, confidence: 1 }] };
  const stored = await segment(source, span.start, span.end, [row]);
  const input = await verifyRetained(repoOf("obs"), stored.digest, stored, DOMAINS_CODEC);
  const filter = BloomFilter.forKeys(1, { asOf: hour.t0 });
  const delta = HashDelta.empty(filter).encode();
  const scope: LeafScope = {
    kind: "hour",
    span,
    psl: PSL,
    registry: registryPin(registry),
    producer: { revision: "83becfb", run: "fixture" },
    admitted: [input.pin],
    filter: blobOf(filter.encode()),
    delta: blobOf(delta),
  };
  const checked = checkLeaf(scope, registry);
  const key = new MemorySink();
  const time = new MemorySink();
  const built = await buildHour([input.reader], membershipOf(filter.encode(), delta, hour), {
    hour,
    registry: registry.sources,
    compress: nodeCompress,
    sink: key,
    time: { sink: time },
    checkEvent: checked.checkEvent,
  });
  const copies = writtenFeed(built, key, time, "h", span, [source]);
  const feed = await checkedFeed(copies, FEED_CODEC);
  assert.deepEqual(checked.checked(), { rows: 1, claims: 1 });
  const receipt = receiptFor(scope, feed.descriptor, copies.copies, checked.checked());
  const approved = receiptPin(receipt);
  const root = rootOf([input.descriptor, feed.descriptor]);
  const sourceBytes = sourceBytesFor(root);
  const anchor = loaded(root, sourceBytes);
  const basis = await lifetimeBasis(anchor);
  const { summary, parts } = await buildLifetimeShard({
    root: anchor.digest,
    inputs: [{ manifest: input.entry.manifest, reader: input.reader }],
    cuts: [],
    range: 0,
    limits: { inputs: 1, inputBytes: 16_000, inputRecords: 1, outputRecords: 1, outputRawBytes: 16_000, outputBytes: 16_000 },
    compress: nodeCompress,
  });
  const lifetime = encode({
    format: LIFETIME_DIRECTORY_FORMAT,
    policy: LIFETIME_POLICY,
    basis: basis.digest,
    inputs: basis.manifests,
    cuts: [],
    shards: [{ ordinal: 0, lo: null, hi: null, basis: basis.digest, count: summary.records, key_min: summary.keyMin, key_max: summary.keyMax, idx: blobOf(summary.idx), part: blobOf(parts[0]) }],
  });
  const envelope = { format: fixtureFormat, lifetime: blobOf(lifetime), verdict: approved };
  return { root, sourceBytes, input: input.descriptor, feed: feed.descriptor, scope, receipt, approved, lifetime, envelope };
}

// A test-only envelope commits to two independent metadata objects. Actual
// publication will need to settle where those bytes come from and how to carry them.
function attach(content: Uint8Array) {
  const digest = blobOf(content);
  const manifest = layerBytes(manifestOf(digest));
  return { content, manifest, reference: referenceFor(digest, manifest) };
}

async function verifyFixture(prospective: LoadedRoot, sources: Uint8Array, expected: Awaited<ReturnType<typeof fixture>>, attachment: ReturnType<typeof attach>) {
  const root = prospective.datasets();
  const reference = queryEvidenceReference(root);
  assert.ok(reference, "the prospective root has no evidence reference");
  await checkQueryEvidenceManifest(reference, QUERY_EVIDENCE_REPO, attachment.manifest);
  assert.equal(attachment.content.byteLength, reference.blob.size, "envelope length does not match the root reference");
  assert.deepEqual(blobOf(attachment.content), reference.blob, "envelope bytes do not match the root reference");
  assert.deepEqual(attachment.content, encode(expected.envelope), "envelope differs from the two approved descriptors");
  assert.deepEqual(blobOf(sources), prospective.sources, "source layer bytes do not match the prospective root");
  const checked = checkSourcesLayer(root, JSON.parse(new TextDecoder().decode(sources)));
  const staticRows = checked.sources.map(({ through: _through, fetched: _fetched, ...row }) => row);
  assert.equal(canonical(staticRows), canonical(registry.sources), "the source policy differs from the approved registry");
  const pack = root.datasets.feed?.find(({ manifest }) => manifest === expected.feed.pack.manifest);
  assert.ok(pack, "the approved feed manifest is absent from the prospective root");
  assert.equal(pack.psl, root.psl, "the feed and the prospective root have different PSLs");
  checkReceipt(expected.receipt, expected.approved, expected.scope, registry, { dataset: "feed", pack });
  return LifetimeDirectory.verify(prospective, expected.envelope.lifetime, expected.lifetime);
}

test("a fixture binds the approved verdict and directory to one prospective root", async () => {
  const f = await fixture();
  const a = attach(encode(f.envelope));
  const verify = (root: RootJson, sources = sourceBytesFor(root)) => verifyFixture(loaded(root, sources, a.reference), sources, f, a);
  assert.equal((await verify(f.root)).seek("com.query-evidence-fixture").count, 1);
  await assert.rejects(verifyFixture(loaded(f.root, f.sourceBytes), f.sourceBytes, f, a), /has no evidence reference/);
  await assert.rejects(verifyFixture(loaded(f.root, f.sourceBytes, a.reference), f.sourceBytes, f, { ...a, content: a.content.subarray(1) }), /envelope length/);
  const tampered = new Uint8Array(a.content);
  tampered[0] ^= 1;
  await assert.rejects(verifyFixture(loaded(f.root, f.sourceBytes, a.reference), f.sourceBytes, f, { ...a, content: tampered }), /envelope bytes/);
  await assert.rejects(verifyFixture(loaded(f.root, f.sourceBytes, a.reference), layerBytes({}), f, a), /source layer bytes/);
  await assert.rejects(verify(rootOf([f.input])), /approved feed manifest is absent/);

  assert.ok(f.feed.pack.time);
  const wrongTime = { ...f.feed.pack.time, idx: { ...f.feed.pack.time.idx, digest: blobOf(Uint8Array.of(1)).digest } };
  await assert.rejects(verify(rootOf([f.input, { ...f.feed, pack: { ...f.feed.pack, time: wrongTime } }])), /retained output differs/);
  const newDomainPack = { ...f.input.pack, manifest: blobOf(Uint8Array.of(1)).digest };
  await assert.rejects(verify(rootOf([{ ...f.input, pack: newDomainPack }, f.feed])), /different live input basis/);
  await assert.rejects(verify(rootOf([{ ...f.input, pack: { ...f.input.pack, psl: newPsl } }, f.feed])), /different PSL from the root/);
  await assert.rejects(verify(f.root, sourceBytesFor(f.root, { fetched: { [source]: created } })), /different live input basis/);
  const changed = registry.sources.map((row) => ({ ...row, ...(row.id === source ? { retention: "fixture-change" } : {}) }));
  await assert.rejects(verify(f.root, sourceBytesFor(f.root, { rows: changed })), /source policy differs/);

  const target = loaded(f.root, f.sourceBytes, a.reference);
  for (const psl of [PSL, newPsl]) {
    const live = buildRoot({ live: { root: target.datasets(), digest: target.digest }, now: "2026-10-19T06:00:03Z", psl });
    assert.equal(queryEvidenceReference(live), null);
    const rolledBack = rollbackRoot({ live: { root: live, digest: blobOf(encode(live)).digest }, target: target.datasets(), between: [], psl: live.psl, now: "2026-10-19T06:00:04Z" });
    assert.equal(queryEvidenceReference(rolledBack), null);
    if (psl === PSL) assert.equal((await verify(rolledBack)).seek("com.query-evidence-fixture").count, 1);
    else await assert.rejects(verify(rolledBack), /different PSLs/);
  }
});

test("the fixture envelope refuses duplicate members and unauthorised descriptors while existing roots stay readable", async () => {
  const f = await fixture();
  const text = canonical(f.envelope);
  for (const content of [
    new TextEncoder().encode(text.replace('"verdict":', `"verdict":${canonical(f.approved)},"verdict":`)),
    encode({ ...f.envelope, extra: true }),
    encode({ ...f.envelope, lifetime: f.approved }),
    encode({ ...f.envelope, verdict: f.envelope.lifetime }),
  ]) {
    const a = attach(content);
    const prospective = loaded(f.root, f.sourceBytes, a.reference);
    assert.equal(prospective.datasets().root_seq, f.root.root_seq);
    assert.throws(() => validateRoot(prospective.datasets()), /unknown field.*query_evidence/);
    await assert.rejects(verifyFixture(prospective, f.sourceBytes, f, a), /two approved descriptors/);
  }
});
