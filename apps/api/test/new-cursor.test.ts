import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { LivePack } from "@domains/feed";
import { EPOCH_MS, secondsOf } from "@domains/ledger";
import { loadPsl } from "@domains/names";
import { MAX_TIME_FIRST_SEEN } from "@domains/pack";
import { bindNewQuery } from "../src/cursor.ts";
import { NewQueryError } from "../src/routes/new-query.ts";

const psl = await loadPsl(readFileSync(new URL("../../../packages/names/test/fixtures/psl-2026-10-27.dat", import.meta.url), "utf8"));
const ROOT = `sha256:${"a".repeat(64)}`;
const NOW = Date.UTC(2026, 9, 27, 12, 30, 45, 500);
const ADVANCED = NOW + 1234;
const pair = { firstSeen: secondsOf("2026-10-27T12:24:32Z"), key: "com.np" };
const packs: readonly LivePack[] = [
  { tag: "feed-h-2026102711", tier: "h", span: { start: "2026-10-27T11:00:00Z", end: "2026-10-27T12:00:00Z" }, key_min: "com.aaa", key_max: "com.zzz" },
  { tag: "feed-h-2026102712", tier: "h", span: { start: "2026-10-27T12:00:00Z", end: "2026-10-27T13:00:00Z" }, key_min: "com.aaa", key_max: "com.zzz" },
];

function bind(search = "", cursor?: string, clock = NOW, digest = ROOT, live = packs) {
  const url = new URL("https://worker.test/v1/new");
  url.search = search;
  if (cursor !== undefined) url.searchParams.append("cursor", cursor);
  return bindNewQuery(new Request(url), psl, clock, digest, live);
}

async function refuses(search: string, cursor: string, clock = ADVANCED, digest = ROOT): Promise<void> {
  await assert.rejects(bind(search, cursor, clock, digest), (error) => error instanceof NewQueryError && error.reason === "bad-cursor" && error.status === 400);
}

test("new cursor preserves exact relative and default windows on the same root after the request clock advances", async () => {
  for (const search of ["", "since=1h", "since=2026-10-27T12:00:00.001Z"]) {
    const first = await bind(search);
    assert.equal(first.after, null);
    const token = first.nextCursor(pair);
    assert.ok(token);
    assert.match(token, /^[A-Za-z0-9_-]+$/);
    assert.equal(first.nextCursor(null), null);
    const second = await bind(search, token, ADVANCED);
    assert.deepEqual(second.query.windowMs, first.query.windowMs);
    assert.deepEqual(second.query.window, first.query.window);
    assert.deepEqual(second.after, pair);
  }
});

test("new cursor accepts equivalent UTC bounds, normalized names, a source set and defaults", async () => {
  const first = await bind("since=1h&suffix=.COM.&under=NP.COM.&source=thc-ct,oi-nrd&source=oi-nrd&limit=00100&basis=seen&until=2026-10-27T12:30:45.5Z");
  const token = first.nextCursor(pair);
  assert.ok(token);
  const second = await bind(
    "format=json&since=2026-10-27T11:30:45.500Z&suffix=com&under=np.com&source=oi-nrd&source=thc-ct&limit=100&basis=any&suspect=exclude&provisional=include&order=first_seen.desc&until=2026-10-27T12:30:45.500Z",
    token,
    ADVANCED,
  );
  assert.deepEqual(second.query.windowMs, first.query.windowMs);
  assert.deepEqual(second.after, pair);
  assert.equal(second.nextCursor(pair), token);
});

test("new cursor refuses another query or another full root digest even when the prefix matches", async () => {
  const first = await bind("since=1h");
  const token = first.nextCursor(pair);
  assert.ok(token);
  const differentRoot = `sha256:${"a".repeat(12)}${"b".repeat(52)}`;
  await refuses("since=1h", token, ADVANCED, differentRoot);
  await refuses("since=1h", token, ADVANCED, `sha256:${"b".repeat(64)}`);
  for (const search of [
    "since=6h",
    "since=1h&until=2026-10-27T12:30:45.501Z",
    "since=1h&suffix=com",
    "since=1h&under=np.com",
    "since=1h&basis=ct",
    "since=1h&source=oi-nrd",
    "since=1h&min_confidence=4",
    "since=1h&suspect=include",
    "since=1h&provisional=exclude",
    "since=1h&order=first_seen.asc",
    "since=1h&limit=1001",
    "since=1h&format=csv",
  ])
    await refuses(search, token);
});

const encode = (json: string): string => Buffer.from(json, "utf8").toString("base64url");

test("new cursor refuses malformed base64url, duplicate JSON names and position or anchor mismatches", async () => {
  const first = await bind("since=1h");
  const token = first.nextCursor(pair);
  assert.ok(token);
  const json = Buffer.from(token, "base64url").toString("utf8");
  const payload = JSON.parse(json) as Record<string, unknown>;
  assert.equal(payload.tier, 1);
  const mutations = [
    "",
    "a",
    "a+b",
    `${token}=`,
    `${token}\n`,
    "x".repeat(577),
    encode("{"),
    encode("[]"),
    encode(json.replace('"v":1', '"v":1,"v":1')),
    ...[
      { v: 2 },
      { root: "A".repeat(12) },
      { q: "a".repeat(63) },
      { extra: true },
      { untilMs: NOW - 1 },
      { untilMs: NOW + 0.5 },
      { untilMs: EPOCH_MS - 1 },
      { untilMs: EPOCH_MS + 1 },
      { untilMs: Number.MAX_SAFE_INTEGER },
      { tier: 0 },
      { tier: -1 },
      { tier: 1.5 },
      { tier: 2 },
      { after: [pair.firstSeen] },
      { after: [pair.firstSeen, pair.key, null] },
      { after: [pair.firstSeen + 0.5, pair.key] },
      { after: [MAX_TIME_FIRST_SEEN + 1, pair.key] },
      { after: [pair.firstSeen, "com.UPPER"] },
      { after: [pair.firstSeen, "com.a..b"] },
      { after: [pair.firstSeen, "com.ぁ"] },
      { after: [pair.firstSeen, "com.zzzz"] },
      { after: [secondsOf("2026-10-27T12:30:46Z"), pair.key] },
    ].map((edit) => encode(JSON.stringify({ ...payload, ...edit }))),
  ];
  for (const mutation of mutations) await refuses("since=1h", mutation);
  await refuses("since=1h&until=2026-10-27T12:30:45.500Z", encode(JSON.stringify({ ...payload, untilMs: NOW - 1 })));
});

test("new cursor bounds its URL size and rechecks an omitted future anchor", async () => {
  const key = ["com", "a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(57)].join(".");
  assert.equal(key.length, 253);
  const after = { ...pair, key };
  const live = [{ ...packs[1]!, key_min: key, key_max: key }];
  const search = "since=1h&until=2026-10-27T12:30:45.500Z";
  const first = await bind(search, undefined, NOW - 1, ROOT, live);
  const token = first.nextCursor(after);
  assert.ok(token);
  assert.ok(token.length < 576);
  assert.deepEqual((await bind(search, token, NOW - 1, ROOT, live)).after, after);
  await refuses("since=1h", token, NOW - 1);
  assert.deepEqual((await bind("since=1h", token, ADVANCED, ROOT, live)).after, after);
});

test("new cursor can resume a day-precision midnight row from an elapsed hour", async () => {
  const firstSeen = secondsOf("2026-10-27");
  const midnight = { ...packs[0]!, span: { start: "2026-10-27T00:00:00Z", end: "2026-10-27T01:00:00Z" } };
  const late = NOW + 10 * 3600_000;
  const before = await bind("since=1h", undefined, late, ROOT, [midnight]);
  assert.ok(before.query.window.t0 >= secondsOf(midnight.span.end));
  const token = before.nextCursor({ firstSeen, key: "com.aab" });
  assert.ok(token);
  assert.deepEqual((await bind("since=1h", token, late + 10, ROOT, [midnight])).after, { firstSeen, key: "com.aab" });
});
