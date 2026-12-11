import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.19";
import {
  AFTER_404_MS,
  type Hold,
  MIN_BLOCK_MS,
  MIN_INTERVAL_FLOOR_MS,
  nextBlock,
  R2z2Client,
  R2z2Error,
  R2z2HoldError,
  retryAfterSeconds,
} from "./r2z2_client.ts";

/** A fake clock: sleeping advances it instantly. */
function clock(start = 1_800_000_000_000) {
  let t = start;
  const slept: number[] = [];
  return {
    now: () => t,
    sleep: (ms: number) => {
      slept.push(ms);
      t += ms;
      return Promise.resolve();
    },
    slept,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

interface Seen {
  url: string;
  at: number;
  headers: Headers;
}

function fakeR2z2(
  c: ReturnType<typeof clock>,
  ...responses: Array<() => Response>
) {
  const seen: Seen[] = [];
  const fetchFn = (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({
      url: String(input),
      at: c.now(),
      headers: new Headers(init?.headers),
    });
    const r = responses[seen.length - 1];
    if (!r) throw new Error(`unexpected request ${seen.length}: ${input}`);
    return Promise.resolve(r());
  };
  return { fetch: fetchFn as typeof fetch, seen };
}

const json = (body: unknown, status = 200, headers = {}) => () =>
  new Response(JSON.stringify(body), { status, headers });
const notFound = () => new Response("{}", { status: 404 });

const UA = "r2z2-test/1.0 (+https://example.org/test)";

function client(
  c: ReturnType<typeof clock>,
  fetchFn: typeof fetch,
  extra: Partial<ConstructorParameters<typeof R2z2Client>[0]> = {},
) {
  return new R2z2Client({
    userAgent: UA,
    fetch: fetchFn,
    sleep: c.sleep,
    now: c.now,
    ...extra,
  });
}

Deno.test("a blank User-Agent is refused", () => {
  assertThrows(() => new R2z2Client({ userAgent: " " }), Error, "User-Agent");
});

Deno.test("every request carries the User-Agent", async () => {
  const c = clock();
  const r = fakeR2z2(c, json({ sequence: 42 }));
  const got = await client(c, r.fetch).sequence();
  assertEquals(got.sequence, 42);
  assertEquals(r.seen[0].headers.get("User-Agent"), UA);
  assertEquals(
    r.seen[0].url,
    "https://r2z2.zkillboard.com/ephemeral/sequence.json",
  );
});

Deno.test("after a 404 nothing is sent for 6 s", async () => {
  const c = clock();
  const r = fakeR2z2(c, notFound, json({ ok: true }));
  const cl = client(c, r.fetch);
  assertEquals((await cl.entry(100)).status, 404);
  assertEquals((await cl.entry(100)).status, 200);
  assert(r.seen[1].at - r.seen[0].at >= AFTER_404_MS);
  assertEquals(cl.notFoundCount, 1);
  assertEquals(cl.hold?.kind, "quiet");
});

Deno.test("spacing never goes below the 100 ms floor", async () => {
  const c = clock();
  const r = fakeR2z2(c, json({}), json({}), json({}));
  const cl = client(c, r.fetch, { minIntervalMs: 1 });
  for (let i = 1; i <= 3; i++) await cl.entry(i);
  assert(r.seen[1].at - r.seen[0].at >= MIN_INTERVAL_FLOOR_MS);
  assert(r.seen[2].at - r.seen[1].at >= MIN_INTERVAL_FLOOR_MS);
});

Deno.test("a 429 temporarily_blocked is a 1 h block and nothing more is sent", async () => {
  const c = clock();
  const r = fakeR2z2(
    c,
    json(
      {
        error: "temporarily_blocked",
        message: "Your IP has been temporarily blocked ...",
      },
      429,
      { "Retry-After": "0" },
    ),
  );
  const cl = client(c, r.fetch);
  const err = await assertRejects(() => cl.entry(7), R2z2HoldError);
  assertEquals(err.hold.kind, "block");
  assertEquals(err.hold.until - c.now(), MIN_BLOCK_MS);
  assert(err.hold.reason.includes("temporarily_blocked"));
  // Even with a generous wait, a block is never slept through or retried.
  await assertRejects(() => cl.entry(8), R2z2HoldError);
  assertEquals(r.seen.length, 1);
});

Deno.test("a 403 with a longer Retry-After holds that long", async () => {
  const c = clock();
  const r = fakeR2z2(c, json({}, 403, { "Retry-After": "7200" }));
  const err = await assertRejects(
    () => client(c, r.fetch).entry(7),
    R2z2HoldError,
  );
  assertEquals(err.hold.until - c.now(), 7_200_000);
});

Deno.test("blocks within a day of the last one double, up to 24 h", () => {
  const now = 1_800_000_000_000;
  const prev: Hold = {
    until: now - 1000,
    reason: "x",
    kind: "block",
    blocks: 1,
    lastBlockUntil: now - 1000,
  };
  assertEquals(nextBlock(prev, now, null), { blocks: 2, ms: 2 * MIN_BLOCK_MS });
  assertEquals(
    nextBlock({ ...prev, blocks: 9 }, now, null).ms,
    24 * MIN_BLOCK_MS,
  );
  const old = { ...prev, lastBlockUntil: now - 25 * MIN_BLOCK_MS };
  assertEquals(nextBlock(old, now, null), { blocks: 1, ms: MIN_BLOCK_MS });
  assertEquals(nextBlock(null, now, null), { blocks: 1, ms: MIN_BLOCK_MS });
});

Deno.test("a carried-over block refuses before any request", async () => {
  const c = clock();
  const r = fakeR2z2(c);
  const cl = client(c, r.fetch, {
    hold: {
      until: c.now() + 1000,
      reason: "earlier",
      kind: "block",
      blocks: 1,
      lastBlockUntil: c.now() + 1000,
    },
  });
  await assertRejects(() => cl.entry(1), R2z2HoldError, "earlier");
  assertEquals(r.seen.length, 0);
});

Deno.test("a carried-over quiet period is waited out", async () => {
  const c = clock();
  const r = fakeR2z2(c, json({}));
  const start = c.now();
  const cl = client(c, r.fetch, {
    hold: {
      until: start + 4000,
      reason: "404",
      kind: "quiet",
      blocks: 0,
      lastBlockUntil: 0,
    },
  });
  await cl.entry(1);
  assert(r.seen[0].at >= start + 4000);
});

Deno.test("a quiet period longer than maxWaitSeconds fails without a request", async () => {
  const c = clock();
  const r = fakeR2z2(c);
  const cl = client(c, r.fetch, {
    maxWaitSeconds: 1,
    hold: {
      until: c.now() + 5000,
      reason: "404",
      kind: "quiet",
      blocks: 0,
      lastBlockUntil: 0,
    },
  });
  await assertRejects(() => cl.entry(1), R2z2HoldError);
  assertEquals(r.seen.length, 0);
});

Deno.test("5xx is retried, then succeeds", async () => {
  const c = clock();
  const r = fakeR2z2(c, json({}, 502), json({}, 503), json({ ok: 1 }));
  const got = await client(c, r.fetch).entry(5);
  assertEquals(got.status, 200);
  assertEquals(r.seen.length, 3);
});

Deno.test("other errors are not retried", async () => {
  const c = clock();
  const r = fakeR2z2(c, json({ error: "bad" }, 400));
  await assertRejects(() => client(c, r.fetch).entry(5), R2z2Error, "400");
  assertEquals(r.seen.length, 1);
});

Deno.test("paths are checked", () => {
  const c = clock();
  const cl = client(c, fakeR2z2(c).fetch);
  assertThrows(() => cl.entry(-1));
  assertThrows(() => cl.historyDay("2026-12-10"));
});

Deno.test("the 404 quiet period counts from the response's arrival", async () => {
  const c = clock();
  const seen: number[] = [];
  let n = 0;
  const slow404 = ((_: RequestInfo | URL) => {
    seen.push(c.now());
    n++;
    if (n === 1) {
      c.advance(3000); // the 404 takes 3 s to arrive
      return Promise.resolve(new Response("{}", { status: 404 }));
    }
    return Promise.resolve(new Response("{}", { status: 200 }));
  }) as typeof fetch;
  const cl = client(c, slow404);
  await cl.entry(1);
  await cl.entry(1);
  assert(seen[1] - (seen[0] + 3000) >= AFTER_404_MS);
});

Deno.test("the first request of a run is spaced too", async () => {
  const c = clock();
  const start = c.now();
  const r = fakeR2z2(c, json({}));
  await client(c, r.fetch, { minIntervalMs: 500 }).entry(1);
  assert(r.seen[0].at - start >= 500);
});

Deno.test("Retry-After as an HTTP date sets the block length", async () => {
  const c = clock();
  const sixHours = new Date(c.now() + 6 * 3_600_000).toUTCString();
  const r = fakeR2z2(c, json({}, 429, { "Retry-After": sixHours }));
  const err = await assertRejects(
    () => client(c, r.fetch).entry(1),
    R2z2HoldError,
  );
  assert(err.hold.until - c.now() >= 6 * 3_600_000 - 1000);
  assertEquals(
    retryAfterSeconds(new Headers({ "Retry-After": "120" }), 0),
    120,
  );
  assertEquals(
    retryAfterSeconds(new Headers({ "Retry-After": "soon" }), 0),
    null,
  );
});

Deno.test("a 5xx with a long Retry-After becomes a hold, not a retry", async () => {
  const c = clock();
  const r = fakeR2z2(c, json({}, 503, { "Retry-After": "3600" }));
  const err = await assertRejects(
    () => client(c, r.fetch).entry(1),
    R2z2HoldError,
  );
  assertEquals(err.hold.kind, "quiet");
  assert(err.hold.until - c.now() >= 3_599_000);
  assertEquals(r.seen.length, 1);
});

Deno.test("a 5xx with a short Retry-After waits that long before retrying", async () => {
  const c = clock();
  const r = fakeR2z2(c, json({}, 503, { "Retry-After": "20" }), json({}));
  await client(c, r.fetch).entry(1);
  assert(r.seen[1].at - r.seen[0].at >= 20_000);
});

Deno.test("adoptHold takes a later hold and keeps the block count", () => {
  const c = clock();
  const cl = client(c, fakeR2z2(c).fetch);
  cl.adoptHold({
    until: c.now() + 10_000,
    reason: "quiet",
    kind: "quiet",
    blocks: 0,
    lastBlockUntil: 0,
  });
  cl.adoptHold({
    until: c.now() + 3_600_000,
    reason: "other behavior blocked",
    kind: "block",
    blocks: 2,
    lastBlockUntil: c.now() + 3_600_000,
  });
  cl.adoptHold({
    until: c.now() + 5_000,
    reason: "older",
    kind: "quiet",
    blocks: 0,
    lastBlockUntil: 0,
  });
  assertEquals(cl.hold?.kind, "block");
  assertEquals(cl.hold?.blocks, 2);
});

Deno.test("a stalled request times out and is retried like a network error", async () => {
  const c = clock();
  let calls = 0;
  const fetchFn = ((_input: RequestInfo | URL, init?: RequestInit) => {
    calls++;
    if (calls === 1) {
      // Never answers; only the time limit ends it.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal!.reason),
        );
      });
    }
    return Promise.resolve(Response.json({ sequence: 42 }));
  }) as typeof fetch;
  const client = new R2z2Client({
    userAgent: UA,
    fetch: fetchFn,
    sleep: c.sleep,
    now: c.now,
    requestTimeoutMs: 20,
  });
  const resp = await client.sequence();
  assertEquals(resp.sequence, 42);
  assertEquals(calls, 2);
});

/** A response whose body fails while it is read. */
const brokenBody = (status: number) => () =>
  new Response(
    new ReadableStream({
      pull(controller) {
        controller.error(new Error("connection reset"));
      },
    }),
    { status },
  );

Deno.test("a 404 whose body can't be read is still a 404, not a retried error", async () => {
  const c = clock();
  const r = fakeR2z2(c, brokenBody(404), json({ sequence: 1 }));
  const cl = client(c, r.fetch);
  const resp = await cl.entry(7);
  assertEquals(resp.status, 404);
  assertEquals(r.seen.length, 1);
  await cl.sequence();
  assert(r.seen[1].at - r.seen[0].at >= AFTER_404_MS);
});

Deno.test("a 429 whose body can't be read is still a block: no retry, a hold", async () => {
  const c = clock();
  const r = fakeR2z2(c, brokenBody(429));
  const cl = client(c, r.fetch);
  await assertRejects(() => cl.sequence(), R2z2HoldError);
  assertEquals(r.seen.length, 1);
  assertEquals(cl.hold?.kind, "block");
});
