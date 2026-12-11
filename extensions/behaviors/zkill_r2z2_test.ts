import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261209.87";
import { behavior, GlobalArgsSchema } from "./zkill_r2z2.ts";
import { R2z2HoldError } from "./_lib/r2z2_client.ts";

const globalArgs = GlobalArgsSchema.parse({
  userAgent: "zkill-r2z2-test/1.0 (+https://example.org/test)",
  minIntervalMs: 100,
});

const BASE = "https://r2z2.zkillboard.com";

/** Answers by URL; unknown URLs fail the test. Counts every request. */
function fakeR2z2(routes: Record<string, () => Response>) {
  const seen: string[] = [];
  const fetchFn = (input: RequestInfo | URL) => {
    const url = String(input);
    seen.push(url);
    const r = routes[url.replace(BASE, "")];
    if (!r) throw new Error(`unexpected request ${url}`);
    return Promise.resolve(r());
  };
  return { fetch: fetchFn as typeof fetch, seen };
}

const json = (body: unknown, status = 200, headers = {}) => () =>
  new Response(JSON.stringify(body), { status, headers });
const notFound = () => new Response("{}", { status: 404 });
const noSleep = () => Promise.resolve();

function entry(sequence: number, killmailId = sequence + 140_000_000) {
  return {
    killmail_id: killmailId,
    hash: "0123456789abcdef0123456789abcdef01234567",
    esi: {
      killmail_id: killmailId,
      killmail_time: "2026-12-11T06:00:00Z",
      solar_system_id: 30000142,
      victim: { ship_type_id: 670, damage_taken: 100 },
      attackers: [{ damage_done: 100, final_blow: true, security_status: 0 }],
    },
    zkb: { totalValue: 10000, npc: false },
    uploaded_at: 1_797_000_000,
    sequence_id: sequence,
  };
}

const seq = (n: number) => `/ephemeral/${n}.json`;
const freshHead = (sequence: number) => ({
  sequence,
  url: `${BASE}/ephemeral/sequence.json`,
  fetchedAt: new Date().toISOString(),
  source: "zkill",
});
const cursorAt = (next: number) => ({
  next,
  updatedAt: new Date().toISOString(),
  lastKillTime: null,
  lastUploadedAt: null,
  skipped: [],
});

function written(ctx: ReturnType<typeof createModelTestContext>) {
  const out: Record<string, Record<string, unknown>> = {};
  for (const w of ctx.getWrittenResources()) out[w.name] = w.data;
  return out;
}

const followArgs = { maxKills: 200, maxBacklog: 1000, start: "head" as const };

Deno.test("follow without a cursor starts at the head and stops at the first 404", async () => {
  const r = fakeR2z2({
    "/ephemeral/sequence.json": json({ sequence: 100 }),
    [seq(100)]: json(entry(100)),
    [seq(101)]: json(entry(101)),
    [seq(102)]: notFound,
  });
  const ctx = createModelTestContext({ globalArgs });
  await behavior.methods.follow.execute(
    { ...followArgs, _fetch: r.fetch, _sleep: noSleep },
    ctx.context,
  );
  const w = written(ctx);
  assertEquals((w.kills.kills as unknown[]).length, 2);
  assertEquals(w.kills.caughtUp, true);
  assertEquals(w.kills.fromSequence, 100);
  assertEquals(w.cursor.next, 102);
  assertEquals(w.head.sequence, 100);
  // The 404's quiet period is kept for the next run.
  assertEquals(w["r2z2-hold"].kind, "quiet");
  assertEquals(r.seen.length, 4);
});

Deno.test("follow reuses a recent head and never asks for sequence.json", async () => {
  const r = fakeR2z2({ [seq(500)]: json(entry(500)), [seq(501)]: notFound });
  const ctx = createModelTestContext({
    globalArgs,
    storedResources: { cursor: cursorAt(500), head: freshHead(480) },
  });
  await behavior.methods.follow.execute(
    { ...followArgs, _fetch: r.fetch, _sleep: noSleep },
    ctx.context,
  );
  assertEquals(written(ctx).cursor.next, 501);
  assert(!r.seen.some((u) => u.endsWith("sequence.json")));
});

Deno.test("follow skips ahead when the cursor is over maxBacklog behind", async () => {
  const r = fakeR2z2({ [seq(4000)]: json(entry(4000)) });
  const ctx = createModelTestContext({
    globalArgs,
    storedResources: { cursor: cursorAt(10), head: freshHead(5000) },
  });
  await behavior.methods.follow.execute(
    { ...followArgs, maxKills: 1, _fetch: r.fetch, _sleep: noSleep },
    ctx.context,
  );
  const cursor = written(ctx).cursor;
  assertEquals(cursor.next, 4001);
  const [gap] = cursor.skipped as Array<{ from: number; to: number }>;
  assertEquals([gap.from, gap.to], [10, 3999]);
});

Deno.test("follow stops at maxKills and says it is not caught up", async () => {
  const r = fakeR2z2({ [seq(1)]: json(entry(1)), [seq(2)]: json(entry(2)) });
  const ctx = createModelTestContext({
    globalArgs,
    storedResources: { cursor: cursorAt(1), head: freshHead(1) },
  });
  await behavior.methods.follow.execute(
    { ...followArgs, maxKills: 2, _fetch: r.fetch, _sleep: noSleep },
    ctx.context,
  );
  const w = written(ctx);
  assertEquals(w.kills.caughtUp, false);
  assertEquals(w.cursor.next, 3);
});

Deno.test("an unusable entry is skipped and recorded", async () => {
  const r = fakeR2z2({
    [seq(7)]: json({ nonsense: true }),
    [seq(8)]: json(entry(8)),
    [seq(9)]: notFound,
  });
  const ctx = createModelTestContext({
    globalArgs,
    storedResources: { cursor: cursorAt(7), head: freshHead(8) },
  });
  await behavior.methods.follow.execute(
    { ...followArgs, _fetch: r.fetch, _sleep: noSleep },
    ctx.context,
  );
  const cursor = written(ctx).cursor;
  assertEquals(cursor.next, 9);
  const [gap] = cursor.skipped as Array<{ from: number; reason: string }>;
  assertEquals(gap.from, 7);
  assert(gap.reason.startsWith("unusable entry"));
});

Deno.test("a cursor on a never-published sequence moves to the next one", async () => {
  const r = fakeR2z2({
    [seq(100)]: notFound,
    [seq(101)]: notFound,
    [seq(102)]: json(entry(102)),
    [seq(103)]: notFound,
  });
  const ctx = createModelTestContext({
    globalArgs,
    storedResources: { cursor: cursorAt(100), head: freshHead(400) },
  });
  await behavior.methods.follow.execute(
    { ...followArgs, _fetch: r.fetch, _sleep: noSleep },
    ctx.context,
  );
  const w = written(ctx);
  assertEquals(w.cursor.next, 103);
  assertEquals((w.kills.kills as unknown[]).length, 1);
  // 102 was probed, then fetched again as the next entry.
  assertEquals(r.seen.filter((u) => u.endsWith("/102.json")).length, 2);
});

Deno.test("a block mid-run keeps what was fetched and records a 1 h hold", async () => {
  const r = fakeR2z2({
    [seq(10)]: json(entry(10)),
    [seq(11)]: json(
      { error: "temporarily_blocked", message: "Please retry in one hour" },
      429,
      { "Retry-After": "0" },
    ),
  });
  const ctx = createModelTestContext({
    globalArgs,
    storedResources: { cursor: cursorAt(10), head: freshHead(10) },
  });
  await assertRejects(
    () =>
      behavior.methods.follow.execute(
        { ...followArgs, _fetch: r.fetch, _sleep: noSleep },
        ctx.context,
      ),
    R2z2HoldError,
  );
  const w = written(ctx);
  assertEquals(w.cursor.next, 11);
  assertEquals((w.kills.kills as unknown[]).length, 1);
  assertEquals(w["r2z2-hold"].kind, "block");
  assert(Date.parse(w["r2z2-hold"].until as string) > Date.now() + 3_500_000);
});

Deno.test("a block recorded by another zkill-r2z2 behavior is honoured", async () => {
  const r = fakeR2z2({});
  const ctx = createModelTestContext({ globalArgs });
  const withQuery = {
    ...ctx.context,
    queryData: () =>
      Promise.resolve([{
        attributes: {
          until: new Date(Date.now() + 3_600_000).toISOString(),
          reason: "HTTP 429 from GET /ephemeral/1.json",
          kind: "block",
          blocks: 1,
          lastBlockUntil: new Date(Date.now() + 3_600_000).toISOString(),
          recordedAt: new Date().toISOString(),
        },
      }]),
  };
  await assertRejects(
    () =>
      behavior.methods.follow.execute(
        { ...followArgs, _fetch: r.fetch, _sleep: noSleep },
        withQuery,
      ),
    R2z2HoldError,
    "HTTP 429",
  );
  assertEquals(r.seen.length, 0);
});

Deno.test("head reuses a copy newer than headMinIntervalSeconds", async () => {
  const r = fakeR2z2({});
  const ctx = createModelTestContext({
    globalArgs,
    storedResources: { head: freshHead(77) },
  });
  await behavior.methods.head.execute({ _fetch: r.fetch }, ctx.context);
  const w = written(ctx);
  assertEquals(w.head.sequence, 77);
  assertEquals(w.head.source, "stored");
  assertEquals(r.seen.length, 0);
});

Deno.test("head fetches sequence.json once the stored copy is old", async () => {
  const r = fakeR2z2({ "/ephemeral/sequence.json": json({ sequence: 900 }) });
  const old = {
    ...freshHead(77),
    fetchedAt: new Date(Date.now() - 3_600_000).toISOString(),
  };
  const ctx = createModelTestContext({
    globalArgs,
    storedResources: { head: old },
  });
  await behavior.methods.head.execute({ _fetch: r.fetch }, ctx.context);
  assertEquals(written(ctx).head.sequence, 900);
  assertEquals(r.seen.length, 1);
});

Deno.test("history stores the day's hashes", async () => {
  const r = fakeR2z2({
    "/history/20261210.json": json({
      "140000001": "0123456789abcdef0123456789abcdef01234567",
      "140000002": "89abcdef0123456789abcdef0123456789abcdef",
    }),
  });
  const ctx = createModelTestContext({ globalArgs });
  await behavior.methods.history.execute(
    { day: "2026-12-10", _fetch: r.fetch },
    ctx.context,
  );
  const h = written(ctx)["history-20261210"];
  assertEquals(h.count, 2);
  assertEquals(h.day, "2026-12-10");
});

Deno.test("historyTotals sums the days", async () => {
  const r = fakeR2z2({
    "/history/totals.json": json({ "20261209": 15000, "20261210": 16000 }),
  });
  const ctx = createModelTestContext({ globalArgs });
  await behavior.methods.historyTotals.execute(
    { _fetch: r.fetch },
    ctx.context,
  );
  const t = written(ctx)["history-totals"];
  assertEquals(t.totalKills, 31000);
  assertEquals(t.dayCount, 2);
});

Deno.test("entry fails clearly on a 404", async () => {
  const r = fakeR2z2({ [seq(5)]: notFound });
  const ctx = createModelTestContext({ globalArgs });
  await assertRejects(
    () =>
      behavior.methods.entry.execute(
        { sequence: 5, _fetch: r.fetch },
        ctx.context,
      ),
    Error,
    "not published yet",
  );
  assertEquals(written(ctx)["r2z2-hold"].kind, "quiet");
});
