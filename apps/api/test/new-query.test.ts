import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { HOUR_SECONDS, inRange, inWindow, keyRangeOf } from "@domains/feed";
import { DAY_SECONDS } from "@domains/ledger";
import { key, loadPsl, split } from "@domains/names";
import { withWorker } from "@domains/testkit";
import { NewQueryError, parseNewQuery } from "../src/routes/new-query.ts";

const PSL = readFileSync(new URL("../../../packages/names/test/fixtures/psl-2026-10-27.dat", import.meta.url), "utf8");
const psl = await loadPsl(PSL);
const NOW = Date.UTC(2026, 9, 27, 12, 30, 45, 500);
const NOW_SECONDS = 299 * DAY_SECONDS + 12 * 3600 + 30 * 60 + 45;
const parse = (query = "") => parseNewQuery(new Request(`https://worker.test/v1/new${query}`), psl, NOW);

function refuses(query: string, reason: NewQueryError["reason"], status = 400): void {
  assert.throws(
    () => parse(query),
    (error) => error instanceof NewQueryError && error.status === status && error.reason === reason,
    query,
  );
}

test("new query defaults use the UTC request clock and the feed page limits", () => {
  assert.deepEqual(parse(), {
    window: { t0: NOW_SECONDS - DAY_SECONDS, t1: NOW_SECONDS + 1, kind: "registrable", suffix: null, under: null },
    windowMs: { sinceMs: NOW - DAY_SECONDS * 1000, untilMs: NOW },
    filter: { basis: "any", suspect: "exclude", provisional: "include", minConfidence: undefined },
    sourceIds: [],
    order: "first_seen.desc",
    limit: 1000,
    format: "json",
    cursor: null,
  });
});

test("new query resolves each relative window against until and enforces 31 UTC days", () => {
  const until = "2026-10-27T00:00:00Z";
  const t1 = 299 * DAY_SECONDS;
  const durations = { "1h": HOUR_SECONDS, "6h": 6 * HOUR_SECONDS, "12h": 12 * HOUR_SECONDS, "1d": DAY_SECONDS, "7d": 7 * DAY_SECONDS, "31d": 31 * DAY_SECONDS };
  for (const [since, duration] of Object.entries(durations)) {
    const window = parse(`?since=${since}&until=${until}`).window;
    assert.deepEqual([window.t0, window.t1], [t1 - duration, t1], since);
  }
  assert.deepEqual(parse(`?since=2026-09-26&until=${until}`).window.t0, t1 - 31 * DAY_SECONDS);
  assert.equal(parse("?since=2026-09-26T00:00:00.001Z&until=2026-10-27T00:00:00.001Z").window.t1, t1 + 1);
  refuses("?since=40d", "window-too-large");
  refuses(`?since=2026-09-25T23:59:59Z&until=${until}`, "window-too-large");
  refuses("?since=2026-09-26T00:00:00Z&until=2026-10-27T00:00:00.001Z", "window-too-large");
  refuses(`?since=${until}&until=${until}`, "bad-window");
  refuses(`?since=2026-10-28T00:00:00Z&until=${until}`, "bad-window");
  refuses("?since=0d", "bad-window");
  refuses("?since=2h", "bad-window");
  refuses("?since=2025-12-31T23:59:59Z", "bad-window");
  refuses("?since=2025-12-31T23:59:59.999Z&until=2026-01-01T00:00:00.001Z", "bad-window");
  refuses("?until=2026-02-30T00:00:00Z", "bad-window");
  refuses("?until=2026-10-27T00:00:00%2B01:00", "bad-window");
});

test("new query fractional bounds retain both UTC days across midnight", () => {
  const nextDay = 299 * DAY_SECONDS;
  const start = "2026-10-26T23:59:59.999Z";
  const end = "2026-10-27T00:00:00.001Z";
  const { window, windowMs } = parse(`?since=${start}&until=${end}`);
  const midnightMs = Date.UTC(2026, 9, 27);
  assert.deepEqual(windowMs, { sinceMs: midnightMs - 1, untilMs: midnightMs + 1 });
  assert.deepEqual([window.t0, window.t1], [nextDay - 1, nextDay + 1]);
  const row = { key: "com.example", firstSeen: nextDay, sources: [0] };
  assert.equal(
    inWindow(row, window, () => "day"),
    true,
  );
  assert.equal(
    inWindow({ ...row, firstSeen: nextDay - DAY_SECONDS }, window, () => "day"),
    true,
  );
  assert.equal(
    inWindow(row, parse(`?since=${start}&until=2026-10-27T00:00:00Z`).window, () => "day"),
    false,
  );
});

test("new query fractional bounds can share one stored second", () => {
  const start = "2026-10-27T12:30:45.001Z";
  const end = "2026-10-27T12:30:45.002Z";
  const { window, windowMs } = parse(`?since=${start}&until=${end}`);
  assert.deepEqual(windowMs, { sinceMs: NOW - 499, untilMs: NOW - 498 });
  assert.deepEqual([window.t0, window.t1], [NOW_SECONDS, NOW_SECONDS + 1]);
  const row = { key: "com.example", firstSeen: NOW_SECONDS, sources: [0] };
  assert.equal(
    inWindow(row, window, () => "second"),
    true,
  );
  assert.equal(
    inWindow({ ...row, firstSeen: NOW_SECONDS + 1 }, window, () => "second"),
    false,
  );
  refuses(`?since=${end}&until=${start}`, "bad-window");
  refuses(`?since=${start}&until=${start}`, "bad-window");
});

test("new query recognizes listed ICANN suffixes and keeps the exact suffix and parent intersection", () => {
  assert.equal(parse("?suffix=.NP.").window.suffix, "np");
  assert.equal(parse("?suffix=Co.UK").window.suffix, "co.uk");
  assert.equal(parse(`?suffix=${encodeURIComponent("公司.cn")}`).window.suffix, "xn--55qx5d.cn");
  assert.equal(parse("?suffix=x.kawasaki.jp").window.suffix, "x.kawasaki.jp");
  assert.equal(split("city.kawasaki.jp", psl).suffix, "kawasaki.jp");
  const exceptionParent = keyRangeOf(parse("?suffix=kawasaki.jp").window);
  assert.equal(inRange(exceptionParent, key("city.kawasaki.jp")), true);
  assert.equal(inRange(exceptionParent, key("row.x.kawasaki.jp")), false);
  refuses("?suffix=city.kawasaki.jp", "unknown-suffix");
  refuses("?suffix=zz", "unknown-suffix");
  refuses("?suffix=github.io", "unknown-suffix");
  refuses("?suffix=*.np", "unknown-suffix");
  refuses("?under=192.0.2.1", "bad-parameter");
  refuses("?under=some%40example.com", "bad-parameter");
  assert.equal(parse("?under=com").window.under, "com");
  assert.equal(parse("?under=github.io").window.under, "github.io");

  assert.equal(split("example.com", psl).reg, "example.com");
  const com = keyRangeOf(parse("?suffix=com").window);
  assert.equal(inRange(com, key("example.com")), true);
  assert.equal(inRange(com, key("example.co.uk")), false);

  const ownSuffix = keyRangeOf(parse("?suffix=.COM.NP.").window);
  assert.equal(inRange(ownSuffix, key("x.com.np")), true);
  assert.equal(inRange(ownSuffix, key("com.np")), false);
  assert.equal(inRange(ownSuffix, key("np.org")), false);
  assert.equal(inRange(keyRangeOf(parse("?suffix=np").window), key("x.com.np")), false);
  const parent = keyRangeOf(parse(`?suffix=com.np&under=${encodeURIComponent("BÜCHER.com.np.")}`).window);
  assert.equal(parent.underKey, key("xn--bcher-kva.com.np"));
  assert.equal(inRange(parent, key("xn--bcher-kva.com.np")), true);
  assert.equal(inRange(parent, key("xn--bcher-kva-x.com.np")), false);
  assert.equal(inRange(keyRangeOf(parse("?suffix=com.np&under=co.uk").window), key("x.com.np")), false);
});

test("new query validates options and canonicalizes a repeated or comma-separated source set", () => {
  const q = parse("?basis=registered&source=thc-ct,oi-nrd&source=thc-ct&min_confidence=10&suspect=only&provisional=exclude&limit=10000&order=first_seen.asc&cursor=opaque&format=csv");
  assert.deepEqual(q.filter, { basis: "registered", minConfidence: 10, suspect: "only", provisional: "exclude" });
  assert.deepEqual(q.sourceIds, ["oi-nrd", "thc-ct"]);
  assert.deepEqual([q.order, q.limit, q.cursor, q.format], ["first_seen.asc", 10_000, "opaque", "csv"]);
  for (const format of ["json", "ndjson", "csv", "txt"]) assert.equal(parse(`?format=${format}`).format, format);
  for (const invalid of [
    "basis=observed",
    "suspect=false",
    "provisional=true",
    "min_confidence=0",
    "min_confidence=11",
    "source=oi-nrd,",
    "source=OI-NRD",
    "limit=1e3",
    "limit=10001",
    "order=desc",
    "format=yaml",
    "kind=hostname",
    "typo=1",
    "limit=1&limit=2",
  ]) {
    refuses(`?${invalid}`, "bad-parameter");
  }
  refuses("?kind=fqdn", "not-implemented", 501);
  refuses("?cursor=", "bad-cursor");
});

test("new query workerd parses a real Request and returns the Worker problem shape", async () => {
  await withWorker({ scriptPath: join(import.meta.dirname, "new-query-worker.ts"), bindings: { PSL, NOW } }, async (worker) => {
    const r = await worker.fetch("/v1/new?since=1h&suffix=.COM.NP.&under=bücher.com.np&format=csv");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await r.json(), {
      window: { t0: NOW_SECONDS - HOUR_SECONDS, t1: NOW_SECONDS + 1, kind: "registrable", suffix: "com.np", under: "xn--bcher-kva.com.np" },
      windowMs: { sinceMs: NOW - HOUR_SECONDS * 1000, untilMs: NOW },
      filter: { basis: "any", suspect: "exclude", provisional: "include" },
      sourceIds: [],
      order: "first_seen.desc",
      limit: 1000,
      format: "csv",
      cursor: null,
    });
    for (const [query, status, reason] of [
      ["suffix=zz", 400, "unknown-suffix"],
      ["since=40d", 400, "window-too-large"],
      ["kind=fqdn", 501, "not-implemented"],
    ] as const) {
      const error = await worker.fetch(`/v1/new?${query}`);
      assert.equal(error.status, status);
      assert.match(error.headers.get("content-type") ?? "", /^application\/problem\+json/);
      assert.partialDeepStrictEqual(await error.json(), { status, reason, see: `/llms-full.txt#reason-${reason}` });
    }
    assert.deepEqual(worker.outbound, []);
  });
});
