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
