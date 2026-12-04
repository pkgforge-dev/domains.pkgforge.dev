// packages/ghcr/src/reader.ts: the time a request has, on node:test's mock
// clock. A head that never comes ends at exactly the dial's time, a body that
// never comes ends at exactly that time after the head, and the head's timer
// ends with the head, so a head and a body each have the whole time. The
// fetchers and bodies are synthetic; no test reaches the network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { dialer, GhcrError, ghcrReader, memoryCache, readCapped, send } from "../src/reader.ts";

const UA = "domains.pkgforge.dev/test (synthetic)";
const URL_ = "https://ghcr.io/v2/pkgforge-dev/domains.pkgforge.dev/ref/manifests/a";
const T = 10_000;
const REPO = "pkgforge-dev/domains.pkgforge.dev/ref";

// setImmediate is not mocked: it lets every promise that can settle, settle.
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
// Two turns: a read that ends at the time has settled by then. A test reads the
// state before it awaits, so a timer that never fires fails it at once.
const settle = async (): Promise<void> => {
  await flush();
  await flush();
};

// A fetcher whose answer never comes; it fails when its signal aborts, as fetch does.
const hang = (_url: string, init: RequestInit): Promise<Response> =>
  new Promise((_, fail) => {
    init.signal?.addEventListener("abort", () => fail(Object.assign(new Error("aborted"), { name: "AbortError" })));
  });

// A body that sends its bytes `afterMs` after it is first read, and breaks off
// when `signal` aborts, as a fetch body does.
function slowBody(signal: AbortSignal | null | undefined, afterMs: number): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      start(c) {
        signal?.addEventListener("abort", () => {
          try {
            c.error(new Error("aborted"));
          } catch {
            // Closed already.
          }
        });
      },
      pull(c) {
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            try {
              c.enqueue(new Uint8Array([1, 2, 3]));
              c.close();
            } catch {
              // Broken off already.
            }
            resolve();
          }, afterMs);
        });
      },
    },
    { highWaterMark: 0 },
  );
}

// Whether a promise has settled, read without awaiting it.
function track(p: Promise<unknown>): { settled: () => boolean } {
  let done = false;
  p.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  return { settled: () => done };
}

test("timer: a head that never comes ends at exactly the dial's time, not before and not later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const d = dialer({ userAgent: UA, fetcher: hang, timeoutMs: T });
  const p = send(d, URL_, null);
  const state = track(p);
  await flush();
  t.mock.timers.tick(T - 1);
  await flush();
  assert.equal(state.settled(), false, "still waiting 1 ms before the time");
  t.mock.timers.tick(1);
  await settle();
  assert.equal(state.settled(), true, "ended at the time");
  await assert.rejects(p, (e: unknown) => e instanceof GhcrError && e.code === "timeout" && /did not answer within 10 s/.test(e.message));
});

test("timer: a body that never comes ends at exactly the time after it is read, not before and not later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const res = new Response(slowBody(null, 10 * T));
  const p = readCapped(res, 64, T);
  const state = track(p);
  await flush();
  t.mock.timers.tick(T - 1);
  await flush();
  assert.equal(state.settled(), false, "still waiting 1 ms before the time");
  t.mock.timers.tick(1);
  await settle();
  assert.equal(state.settled(), true, "ended at the time");
  await assert.rejects(p, (e: unknown) => e instanceof GhcrError && e.code === "timeout" && /a body did not arrive within 10 s/.test(e.message));
});

test("timer: a head and a body each have the whole time: a head at 0.9 of it and a body 0.9 of it later are read", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const late = 0.9 * T;
  const fetcher = (_url: string, init: RequestInit): Promise<Response> =>
    new Promise((resolve) => {
      setTimeout(() => resolve(new Response(slowBody(init.signal, late))), late);
    });
  const d = dialer({ userAgent: UA, fetcher, timeoutMs: T });
  const head = send(d, URL_, null);
  await flush();
  t.mock.timers.tick(late);
  const res = await head;
  assert.equal(res.status, 200);
  const bytes = readCapped(res, 64, T);
  await flush();
  // The head's timer, had it outlived the head, would abort the body here.
  t.mock.timers.tick(late);
  const state = track(bytes);
  await settle();
  assert.equal(state.settled(), true, "the body arrived");
  assert.deepEqual(await bytes, new Uint8Array([1, 2, 3]));
});

test("timer: a reader's manifest body and range body that never come end at the reader's own time, not the 30 s default", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stalled =
    (status: number, headers: Record<string, string>) =>
    (_url: string, init: RequestInit): Promise<Response> =>
      Promise.resolve(new Response(slowBody(init.signal, 10 * T), { status, headers }));
  const reads: [string, (g: ReturnType<typeof ghcrReader>) => Promise<unknown>, ReturnType<typeof stalled>][] = [
    ["manifest", (g) => g.getManifest(REPO, "a"), stalled(200, { "content-type": "application/vnd.oci.image.manifest.v1+json" })],
    ["range", (g) => g.readRange(REPO, `sha256:${"1".repeat(64)}`, 0, 3), stalled(206, { "content-range": "bytes 0-2/3", "content-length": "3" })],
  ];
  for (const [label, read, fetcher] of reads) {
    const g = ghcrReader({ userAgent: UA, fetcher, timeoutMs: T });
    const p = read(g);
    const state = track(p);
    await flush();
    t.mock.timers.tick(T - 1);
    await flush();
    assert.equal(state.settled(), false, `${label}: still waiting 1 ms before the time`);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(state.settled(), true, `${label}: ended at the time`);
    await assert.rejects(p, (e: unknown) => e instanceof GhcrError && e.code === "timeout" && /within 10 s/.test(e.message), label);
  }
});

test("timer: a range body timeout discards partial bytes and re-reads the same range through a fresh signed URL", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const digest = `sha256:${"1".repeat(64)}`;
  const registry = `https://ghcr.io/v2/${REPO}/blobs/${digest}`;
  const cached = "https://pkg-containers.githubusercontent.com/old";
  const fresh = "https://pkg-containers.githubusercontent.com/new";
  const rangeHeaders = { "content-range": "bytes 1-3/5", "content-length": "3" };
  const calls: { url: string; range: string | null }[] = [];
  let cancelled = false;
  const cache = memoryCache();
  await cache.put(`ghcr:u:${REPO}@${digest}`, JSON.stringify({ url: cached, se: null }), 600);
  const g = ghcrReader({
    userAgent: UA,
    cache,
    timeoutMs: T,
    retryRangeBody: true,
    async fetcher(url, init) {
      const headers = new Headers(init.headers);
      calls.push({ url, range: headers.get("range") });
      if (url === registry) {
        assert.equal(cancelled, true);
        return new Response(null, { status: 307, headers: { location: fresh } });
      }
      assert.equal(headers.has("authorization"), false);
      if (url === cached) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([99]));
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, { status: 206, headers: rangeHeaders });
      }
      assert.equal(url, fresh);
      return new Response(new Uint8Array([1, 2, 3]), { status: 206, headers: rangeHeaders });
    },
  });
  const p = g.readRange(REPO, digest, 1, 4);
  const state = track(p);
  await flush();
  t.mock.timers.tick(T);
  await settle();
  assert.equal(state.settled(), true);
  const result = await p;
  assert.deepEqual(result.bytes, new Uint8Array([1, 2, 3]));
  assert.equal(result.signed, "registry");
  assert.deepEqual(
    calls,
    [cached, registry, fresh].map((url) => ({ url, range: "bytes=1-3" })),
  );
});

test("timer: two stalled range bodies end with a typed timeout and no third request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const digest = `sha256:${"2".repeat(64)}`;
  let cancelled = 0;
  const g = ghcrReader({
    userAgent: UA,
    timeoutMs: T,
    retryRangeBody: true,
    async fetcher() {
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled += 1;
        },
      });
      return new Response(body, { status: 206, headers: { "content-range": "bytes 0-2/3", "content-length": "3" } });
    },
  });
  const p = g.readRange(REPO, digest, 0, 3);
  const state = track(p);
  await flush();
  t.mock.timers.tick(T);
  await settle();
  assert.equal(state.settled(), false);
  assert.equal(g.dial.count, 2);
  t.mock.timers.tick(T);
  await settle();
  assert.equal(state.settled(), true);
  await assert.rejects(p, (e: unknown) => e instanceof GhcrError && e.code === "timeout" && e.message.includes(digest));
  assert.equal(cancelled, 2);
  assert.equal(g.dial.count, 2);
});

test("a broken buffered response retries once, preserving the exact immutable range and transport error", async () => {
  const digest = `sha256:${"3".repeat(64)}`;
  const headers = { "content-range": "bytes 1-3/5" };
  for (const [optIn, recovers, expectedReads] of [
    [true, true, 2],
    [true, false, 2],
    [false, false, 1],
  ] as const) {
    const calls: { url: string; range: string | null }[] = [];
    const g = ghcrReader({
      userAgent: UA,
      retryRangeBody: optIn,
      async fetcher(url, init) {
        calls.push({ url, range: new Headers(init.headers).get("range") });
        const body = recovers && calls.length === 2 ? new Uint8Array([1, 2, 3]) : interruptedRangeBody();
        return new Response(body, { status: 206, headers });
      },
    });
    const pending = g.readRange(REPO, digest, 1, 4);
    if (recovers) {
      const result = await pending;
      assert.deepEqual(result.bytes, new Uint8Array([1, 2, 3]));
      assert.equal(result.size, 5);
    } else {
      await assert.rejects(
        pending,
        (e: unknown) => e instanceof GhcrError && e.code === "unreachable" && /a body broke off after 1 bytes: terminated/.test(e.message) && (!optIn || e.message.includes(digest)),
      );
    }
    assert.deepEqual(
      calls,
      Array.from({ length: expectedReads }, () => ({ url: `https://ghcr.io/v2/${REPO}/blobs/${digest}`, range: "bytes=1-3" })),
    );
  }
});

function interruptedRangeBody(signal?: AbortController): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new Uint8Array([99]));
          return;
        }
        signal?.abort();
        controller.error(new TypeError("terminated"));
      },
    },
    { highWaterMark: 0 },
  );
}

test("buffered body replay excludes caller cancellation, HTTP errors and clean range mismatches", async () => {
  const digest = `sha256:${"4".repeat(64)}`;
  const headers = { "content-range": "bytes 1-3/5" };
  for (const [fetcher, code] of [
    [async () => new Response(interruptedRangeBody(), { status: 503 }), "upstream"],
    [async () => new Response(interruptedRangeBody(), { status: 206, headers: { "content-range": "bytes 1-2/5" } }), "integrity"],
    [async () => new Response(new Uint8Array([1, 2]), { status: 206, headers }), "integrity"],
    [async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 206, headers }), "integrity"],
  ] as const) {
    const g = ghcrReader({ userAgent: UA, retryRangeBody: true, fetcher });
    await assert.rejects(g.readRange(REPO, digest, 1, 4), (e: unknown) => e instanceof GhcrError && e.code === code);
    assert.equal(g.dial.count, 1, code);
  }
  const stop = new AbortController();
  const g = ghcrReader({
    userAgent: UA,
    retryRangeBody: true,
    fetcher: async () => new Response(interruptedRangeBody(stop), { status: 206, headers }),
  });
  await assert.rejects(g.readRange(REPO, digest, 1, 4, { signal: stop.signal }), (e: unknown) => e instanceof GhcrError && e.code === "timeout" && /canceled/.test(e.message));
  assert.equal(g.dial.count, 1);
});

test("timer: an opted-in buffered range times out on its first response head without replay", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const digest = `sha256:${"5".repeat(64)}`;
  const g = ghcrReader({ userAgent: UA, retryRangeBody: true, fetcher: hang, timeoutMs: T });
  const pending = g.readRange(REPO, digest, 1, 4);
  const state = track(pending);
  await flush();
  t.mock.timers.tick(T);
  await settle();
  assert.equal(state.settled(), true);
  await assert.rejects(pending, (e: unknown) => e instanceof GhcrError && e.code === "timeout" && /did not answer within 10 s/.test(e.message));
  assert.equal(g.dial.count, 1);
});

test("a replayed buffered range checks the new response before returning bytes", async () => {
  const digest = `sha256:${"6".repeat(64)}`;
  const headers = { "content-range": "bytes 1-3/5" };
  for (const [replyHeaders, bytes] of [
    [{ "content-range": "bytes 2-4/5" }, new Uint8Array([1, 2, 3])],
    [headers, new Uint8Array([1, 2])],
  ] as const) {
    let attempt = 0;
    const g = ghcrReader({
      userAgent: UA,
      retryRangeBody: true,
      async fetcher() {
        attempt += 1;
        return attempt === 1 ? new Response(interruptedRangeBody(), { status: 206, headers }) : new Response(bytes, { status: 206, headers: replyHeaders });
      },
    });
    await assert.rejects(g.readRange(REPO, digest, 1, 4), (e: unknown) => e instanceof GhcrError && e.code === "integrity");
    assert.equal(g.dial.count, 2);
  }
});
