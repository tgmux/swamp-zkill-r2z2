/**
 * zKillboard R2Z2 behavior for swamp: follow zKillboard's live killmail feed
 * (https://r2z2.zkillboard.com/ephemeral/) and read its per-day history files
 * into versioned swamp data that workflows and CEL expressions can use.
 *
 * - `follow` fetches new kills from a stored cursor until the feed has no more
 *   (the first 404) or `maxKills` is reached, and stores them as one batch.
 *   Run it on a schedule; each run picks up where the last one stopped.
 * - `head` reads the feed's head pointer (`sequence.json`), at most once per
 *   `headMinIntervalSeconds`.
 * - `entry` fetches one sequence.
 * - `history` and `historyTotals` read the per-day history files (killmail id
 *   to hash for a UTC day, and kills per day).
 *
 * Every request follows zKillboard's rules: a descriptive User-Agent, at most
 * 10 requests/s, 6 s quiet after a 404 (kept across runs), and a hold of at
 * least an hour after a block (HTTP 403/420/429), recorded as an `r2z2-hold`
 * resource that every `zkill-r2z2` behavior in the repository honours.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  AFTER_404_MS,
  DEFAULT_BASE_URL,
  type Hold,
  MIN_INTERVAL_FLOOR_MS,
  R2z2Client,
  R2z2Error,
  type R2z2LogLevel,
} from "./_lib/r2z2_client.ts";

// ---------------------------------------------------------------------------
// Global arguments
// ---------------------------------------------------------------------------

/** Global arguments shared by every method of a `zkill-r2z2` behavior. */
export const GlobalArgsSchema = z.object({
  userAgent: z.string().trim().min(8).describe(
    "User-Agent sent on every request. zKillboard requires a descriptive one with contact details (email or project URL); a blank one is blocked.",
  ),
  baseUrl: z.url({ protocol: /^https$/ }).default(DEFAULT_BASE_URL).describe(
    "R2Z2 base URL.",
  ),
  minIntervalMs: z.number().int().min(MIN_INTERVAL_FLOOR_MS).default(200)
    .describe(
      "Minimum spacing between requests in milliseconds (floor 100 = 10/s; zKillboard allows 15/s per IP, shared by everything behind it).",
    ),
  maxWaitSeconds: z.number().int().min(0).max(900).default(60).describe(
    "Longest pause a run waits out (e.g. the 6 s after a 404 left by an earlier run); a longer one fails the run.",
  ),
  headMinIntervalSeconds: z.number().int().min(60).default(600).describe(
    "Fetch sequence.json at most this often; a newer stored copy is reused. zKillboard blocks IPs for excessive sequence.json requests.",
  ),
});

/** Validated global arguments. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

/** The ESI killmail inside an R2Z2 entry (only the fields checked; the rest is kept). */
const EsiKillmail = z.looseObject({
  killmail_id: z.number().int(),
  killmail_time: z.string(),
  solar_system_id: z.number().int(),
  victim: z.looseObject({ ship_type_id: z.number().int() }),
  attackers: z.array(z.looseObject({})),
});

/** One R2Z2 entry: `/ephemeral/{sequence}.json`. */
const Entry = z.looseObject({
  killmail_id: z.number().int().positive(),
  hash: z.string().regex(/^[0-9a-f]{40}$/),
  esi: EsiKillmail,
  zkb: z.looseObject({}).optional(),
  uploaded_at: z.number().optional(),
  sequence_id: z.number().int().positive(),
  sequence_updated: z.number().optional(),
});

/** A parsed R2Z2 entry. */
export type R2z2Entry = z.infer<typeof Entry>;

const Skip = z.object({
  from: z.number().int(),
  to: z.number().int(),
  reason: z.string(),
  at: z.string(),
});

const CursorRecord = z.object({
  next: z.number().int().positive().describe("Next sequence to fetch"),
  updatedAt: z.string(),
  lastKillTime: z.string().nullable().describe(
    "killmail_time of the newest kill stored",
  ),
  lastUploadedAt: z.string().nullable().describe(
    "When zKillboard published the newest kill stored",
  ),
  skipped: z.array(Skip).describe(
    "Recent sequence ranges skipped (expired, never published, unusable, or over maxBacklog); fill them from the history files",
  ),
});

const KillsRecord = z.object({
  fromSequence: z.number().int().describe("First sequence this run asked for"),
  nextSequence: z.number().int().describe("Next sequence after this batch"),
  count: z.number().int(),
  caughtUp: z.boolean().describe(
    "True when the run stopped at the head of the feed (HTTP 404), false when maxKills stopped it",
  ),
  fetchedAt: z.string(),
  kills: z.array(Entry),
});

const HeadRecord = z.object({
  sequence: z.number().int().positive().describe(
    "A recent sequence id; the pointer moves every 51 kills and is cached, so it lags the real head",
  ),
  url: z.string(),
  fetchedAt: z.string(),
  source: z.enum(["zkill", "stored"]).describe(
    "zkill: fetched now; stored: a copy newer than headMinIntervalSeconds was reused",
  ),
});

const EntryRecord = z.object({
  sequence: z.number().int(),
  url: z.string(),
  fetchedAt: z.string(),
  entry: Entry,
});

const HistoryRecord = z.object({
  day: z.string().describe("UTC day, YYYY-MM-DD"),
  url: z.string(),
  fetchedAt: z.string(),
  lastModified: z.string().nullable(),
  count: z.number().int(),
  hashes: z.record(z.string(), z.string()).describe(
    "killmail id (as a string) to killmail hash",
  ),
  source: z.enum(["zkill", "stored"]),
});

const HistoryTotalsRecord = z.object({
  url: z.string(),
  fetchedAt: z.string(),
  lastModified: z.string().nullable(),
  days: z.record(z.string(), z.number()).describe(
    "Kills per UTC day, keyed YYYYMMDD",
  ),
  dayCount: z.number().int(),
  totalKills: z.number(),
  source: z.enum(["zkill", "stored"]),
});

const HoldRecord = z.object({
  until: z.string().describe("Requests resume after this (ISO-8601)"),
  reason: z.string(),
  kind: z.enum(["quiet", "block"]).describe(
    "quiet: the 6 s after a 404; block: zKillboard refused us (403/420/429)",
  ),
  blocks: z.number().int().describe("Consecutive blocks, for doubling"),
  lastBlockUntil: z.string().nullable(),
  recordedAt: z.string(),
});

// ---------------------------------------------------------------------------
// Method arguments
// ---------------------------------------------------------------------------

const FollowArgs = z.object({
  maxKills: z.number().int().min(1).max(2000).default(200).describe(
    "Stop after this many kills; the next run continues from the cursor",
  ),
  maxBacklog: z.number().int().min(51).max(10_000).default(1000).describe(
    "If the cursor is further behind the head than this, skip ahead and record the gap: bulk catch-up belongs to the history files, not the live feed",
  ),
  start: z.union([z.literal("head"), z.number().int().positive()]).default(
    "head",
  ).describe(
    "Where to start when no cursor is stored: 'head' (sequence.json) or a sequence id",
  ),
});

const EntryArgs = z.object({
  sequence: z.number().int().positive().describe("Sequence id"),
});

const HistoryArgs = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe(
    "UTC day (YYYY-MM-DD); default yesterday",
  ),
});

// ---------------------------------------------------------------------------
// Context and helpers
// ---------------------------------------------------------------------------

/** Handle returned by `writeResource`. */
type DataHandle = { name: string };

/** The parts of swamp's method context these methods use. */
interface MethodContext {
  globalArgs: GlobalArgs;
  methodName?: string;
  signal?: AbortSignal;
  logger: {
    debug(message: string, properties?: Record<string, unknown>): void;
    info(message: string, properties?: Record<string, unknown>): void;
    warning(message: string, properties?: Record<string, unknown>): void;
  };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<DataHandle>;
  readResource?: (
    name: string,
    version?: number,
  ) => Promise<Record<string, unknown> | null>;
  queryData?: (predicate: string) => Promise<unknown[]>;
}

/** Test hooks (stripped by swamp's argument parsing). */
type Injected = {
  _fetch?: typeof fetch;
  _sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

/** Method result. */
type MethodResult = { dataHandles: DataHandle[] };

const TYPE = "@telecommuting/zkill-r2z2";
const HOLD_INSTANCE = "r2z2-hold";
const HEAD_INSTANCE = "head";
const CURSOR_INSTANCE = "cursor";
const KILLS_INSTANCE = "kills";
const POINTER_EVERY = 51; // sequence.json moves every 51 kills
const HISTORY_REUSE_MS = 3_600_000;
const SKIPPED_KEPT = 50;

/** This record and the same instance of every other `zkill-r2z2` behavior in the repo. */
async function acrossBehaviors(
  context: MethodContext,
  instance: string,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  if (context.readResource) {
    const own = await context.readResource(instance);
    if (own) out.push(own);
  }
  if (context.queryData) {
    try {
      const records = await context.queryData(
        `modelType == "${TYPE}" && name == "${instance}"`,
      );
      for (const r of records) {
        const a = (r as { attributes?: unknown }).attributes;
        if (a && typeof a === "object") out.push(a as Record<string, unknown>);
      }
    } catch (err) {
      context.logger.warning(
        "could not read {instance} of other zkill-r2z2 behaviors: {error}",
        {
          instance,
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }
  return out;
}

/** Parse an ISO time; 0 when absent or malformed. */
function ms(value: unknown): number {
  if (typeof value !== "string") return 0;
  const t = Date.parse(value);
  return Number.isNaN(t) ? 0 : t;
}

/**
 * The hold to honour: zKillboard's limits are per IP, so every behavior of this
 * type shares it. Takes the latest pause, and the latest block for doubling.
 */
async function storedHold(context: MethodContext): Promise<Hold | null> {
  let hold: Hold | null = null;
  for (const rec of await acrossBehaviors(context, HOLD_INSTANCE)) {
    const until = ms(rec.until);
    if (until === 0) continue;
    const lastBlockUntil = ms(rec.lastBlockUntil);
    const blocks = typeof rec.blocks === "number" ? rec.blocks : 0;
    if (!hold) {
      hold = {
        until,
        reason: typeof rec.reason === "string" ? rec.reason : "unknown",
        kind: rec.kind === "block" ? "block" : "quiet",
        blocks,
        lastBlockUntil,
      };
      continue;
    }
    if (until > hold.until) {
      hold.until = until;
      hold.reason = typeof rec.reason === "string" ? rec.reason : "unknown";
      hold.kind = rec.kind === "block" ? "block" : "quiet";
    }
    if (lastBlockUntil > hold.lastBlockUntil) {
      hold.lastBlockUntil = lastBlockUntil;
      hold.blocks = blocks;
    }
  }
  return hold;
}

/** Store the client's pause when it is newer than the one the run started with. */
async function recordHold(
  context: MethodContext,
  started: Hold | null,
  hold: Hold | null,
): Promise<DataHandle | null> {
  if (!hold || hold.until <= (started?.until ?? 0)) return null;
  const handle = await context.writeResource("hold", HOLD_INSTANCE, {
    until: new Date(hold.until).toISOString(),
    reason: hold.reason,
    kind: hold.kind,
    blocks: hold.blocks,
    lastBlockUntil: hold.lastBlockUntil > 0
      ? new Date(hold.lastBlockUntil).toISOString()
      : null,
    recordedAt: new Date().toISOString(),
  });
  if (hold.kind === "block") {
    context.logger.warning(
      "zKillboard blocked us; recorded {instance} until {until}: every zkill-r2z2 behavior waits until then",
      { instance: HOLD_INSTANCE, until: new Date(hold.until).toISOString() },
    );
  }
  return handle;
}

/**
 * Build a client for this run, honouring the shared hold, and record any new
 * pause (the quiet after a 404, or a block) when the method ends, whether it
 * succeeded or not.
 */
async function withClient<T extends MethodResult>(
  context: MethodContext,
  injected: Injected,
  fn: (client: R2z2Client) => Promise<T>,
): Promise<T> {
  const g = context.globalArgs;
  const method = context.methodName ?? "method";
  const started = await storedHold(context);
  const log = (
    level: R2z2LogLevel,
    message: string,
    properties: Record<string, unknown>,
  ) => context.logger[level](message, properties);
  const client = new R2z2Client({
    userAgent: g.userAgent,
    baseUrl: g.baseUrl,
    minIntervalMs: g.minIntervalMs,
    maxWaitSeconds: g.maxWaitSeconds,
    hold: started,
    signal: context.signal,
    fetch: injected._fetch,
    sleep: injected._sleep,
    log,
  });
  let result: T;
  try {
    result = await fn(client);
  } catch (err) {
    await recordHold(context, started, client.hold);
    throw err;
  }
  const holdHandle = await recordHold(context, started, client.hold);
  if (holdHandle) result.dataHandles.push(holdHandle);
  context.logger.info(
    "R2Z2 {method}: {requests} request(s), {notFound} of them 404",
    {
      method,
      requests: client.requestCount,
      notFound: client.notFoundCount,
    },
  );
  return result;
}

/**
 * The feed head: a stored copy (from any behavior of this type) newer than
 * `headMinIntervalSeconds`, else `sequence.json`.
 */
async function getHead(
  client: R2z2Client,
  context: MethodContext,
): Promise<{ head: z.infer<typeof HeadRecord>; handle: DataHandle | null }> {
  const minAge = context.globalArgs.headMinIntervalSeconds * 1000;
  let best: z.infer<typeof HeadRecord> | null = null;
  for (const rec of await acrossBehaviors(context, HEAD_INSTANCE)) {
    const parsed = HeadRecord.safeParse(rec);
    if (!parsed.success) continue;
    if (!best || ms(parsed.data.fetchedAt) > ms(best.fetchedAt)) {
      best = parsed.data;
    }
  }
  if (best && Date.now() - ms(best.fetchedAt) < minAge) {
    return { head: { ...best, source: "stored" }, handle: null };
  }
  const { sequence, url } = await client.sequence();
  const fresh = {
    sequence,
    url,
    fetchedAt: new Date().toISOString(),
    source: "zkill" as const,
  };
  const handle = await context.writeResource("head", HEAD_INSTANCE, fresh);
  context.logger.info("feed head {sequence} (sequence.json)", { sequence });
  return { head: fresh, handle };
}

/** `YYYY-MM-DD` → `YYYYMMDD`; default yesterday (UTC). */
function historyDay(day: string | undefined): { iso: string; key: string } {
  const iso = day ??
    new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  if (Number.isNaN(Date.parse(`${iso}T00:00:00Z`))) {
    throw new Error(`invalid day ${iso}`);
  }
  return { iso, key: iso.replaceAll("-", "") };
}

/** A stored record younger than `maxAgeMs`, or null. */
async function recent<T>(
  context: MethodContext,
  instance: string,
  schema: z.ZodType<T>,
  maxAgeMs: number,
): Promise<T | null> {
  if (!context.readResource) return null;
  const parsed = schema.safeParse(await context.readResource(instance));
  if (!parsed.success) return null;
  const fetchedAt = ms((parsed.data as { fetchedAt?: unknown }).fetchedAt);
  return Date.now() - fetchedAt < maxAgeMs ? parsed.data : null;
}

/** Resource lifetime and retention. */
const keep = { lifetime: "infinite" as const, garbageCollection: 5 };

// ---------------------------------------------------------------------------
// Behavior
// ---------------------------------------------------------------------------

/** The `@telecommuting/zkill-r2z2` behavior type. */
export const behavior = {
  type: "@telecommuting/zkill-r2z2",
  version: "2026.12.11.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    kills: {
      description:
        "The kills one follow run fetched, as R2Z2 entries (ESI killmail plus zKillboard metadata); each run is a new version",
      schema: KillsRecord,
      lifetime: "infinite" as const,
      garbageCollection: 100,
    },
    cursor: {
      description: "Where follow continues, and recently skipped ranges",
      schema: CursorRecord,
      ...keep,
    },
    head: {
      description: "The feed's head pointer (GET /ephemeral/sequence.json)",
      schema: HeadRecord,
      ...keep,
    },
    entry: {
      description: "One feed entry (GET /ephemeral/{sequence}.json)",
      schema: EntryRecord,
      ...keep,
    },
    history: {
      description:
        "Killmail id to hash for one UTC day (GET /history/{YYYYMMDD}.json)",
      schema: HistoryRecord,
      ...keep,
    },
    historyTotals: {
      description: "Kills per UTC day (GET /history/totals.json)",
      schema: HistoryTotalsRecord,
      ...keep,
    },
    hold: {
      description:
        "Pause shared by every zkill-r2z2 behavior: the 6 s after a 404, or a block by zKillboard (at least 1 h)",
      schema: HoldRecord,
      ...keep,
    },
  },
  methods: {
    follow: {
      description:
        "Fetch new kills from the live feed, from the stored cursor up to the head or maxKills (stored as kills; cursor in cursor)",
      kind: "read" as const,
      arguments: FollowArgs,
      execute: (
        args: z.infer<typeof FollowArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, (client) => follow(client, context, args)),
    },

    head: {
      description:
        "Read the feed's head pointer (sequence.json), at most once per headMinIntervalSeconds (stored as head)",
      kind: "read" as const,
      arguments: z.object({}),
      execute: (
        args: Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const { head, handle } = await getHead(client, context);
          if (handle) return { dataHandles: [handle] };
          context.logger.info(
            "feed head {sequence} (stored copy from {fetchedAt}; sequence.json is fetched at most every {interval} s)",
            {
              sequence: head.sequence,
              fetchedAt: head.fetchedAt,
              interval: context.globalArgs.headMinIntervalSeconds,
            },
          );
          return {
            dataHandles: [
              await context.writeResource("head", HEAD_INSTANCE, head),
            ],
          };
        }),
    },

    entry: {
      description:
        "Fetch one feed entry by sequence id (stored as entry-<sequence>; a stored copy is reused)",
      kind: "read" as const,
      arguments: EntryArgs,
      execute: (
        args: z.infer<typeof EntryArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const instance = `entry-${args.sequence}`;
          const stored = await recent(
            context,
            instance,
            EntryRecord,
            Number.POSITIVE_INFINITY,
          );
          if (stored) {
            context.logger.info("{instance}: stored copy reused", {
              instance,
            });
            return {
              dataHandles: [
                await context.writeResource("entry", instance, stored),
              ],
            };
          }
          const resp = await client.entry<unknown>(args.sequence);
          if (resp.status === 404) {
            throw new R2z2Error(
              `sequence ${args.sequence} is not published yet or has expired (files last at least 24 h)`,
              404,
              resp.url,
              "",
            );
          }
          const entry = parseEntry(resp.data, args.sequence);
          if (!entry.ok) {
            throw new Error(
              `sequence ${args.sequence}: unusable entry: ${entry.error}`,
            );
          }
          const handle = await context.writeResource("entry", instance, {
            sequence: args.sequence,
            url: resp.url,
            fetchedAt: new Date().toISOString(),
            entry: entry.value,
          });
          return { dataHandles: [handle] };
        }),
    },

    history: {
      description:
        "Killmail ids and hashes zKillboard has for one UTC day (stored as history-<YYYYMMDD>; reused for an hour)",
      kind: "read" as const,
      arguments: HistoryArgs,
      execute: (
        args: z.infer<typeof HistoryArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const day = historyDay(args.day);
          const instance = `history-${day.key}`;
          const stored = await recent(
            context,
            instance,
            HistoryRecord,
            HISTORY_REUSE_MS,
          );
          if (stored) {
            return {
              dataHandles: [
                await context.writeResource("history", instance, {
                  ...stored,
                  source: "stored",
                }),
              ],
            };
          }
          const resp = await client.historyDay<unknown>(day.key);
          if (resp.status === 404) {
            throw new R2z2Error(
              `no history file for ${day.iso} yet`,
              404,
              resp.url,
              "",
            );
          }
          const hashes = z.record(z.string().regex(/^\d+$/), z.string())
            .safeParse(resp.data);
          if (!hashes.success) {
            throw new Error(
              `history ${day.iso}: unexpected shape: ${hashes.error.message}`,
            );
          }
          const count = Object.keys(hashes.data).length;
          context.logger.info("{day}: {count} kills", { day: day.iso, count });
          const handle = await context.writeResource("history", instance, {
            day: day.iso,
            url: resp.url,
            fetchedAt: new Date().toISOString(),
            lastModified: resp.lastModified,
            count,
            hashes: hashes.data,
            source: "zkill",
          });
          return { dataHandles: [handle] };
        }),
    },

    historyTotals: {
      description:
        "Kills per UTC day for every day zKillboard has (stored as history-totals; reused for an hour)",
      kind: "read" as const,
      arguments: z.object({}),
      execute: (
        args: Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, async (client) => {
          const instance = "history-totals";
          const stored = await recent(
            context,
            instance,
            HistoryTotalsRecord,
            HISTORY_REUSE_MS,
          );
          if (stored) {
            return {
              dataHandles: [
                await context.writeResource("historyTotals", instance, {
                  ...stored,
                  source: "stored",
                }),
              ],
            };
          }
          const resp = await client.historyTotals<unknown>();
          const days = z.record(z.string().regex(/^\d{8}$/), z.number())
            .safeParse(resp.data);
          if (resp.status === 404 || !days.success) {
            throw new R2z2Error(
              `history totals: ${
                resp.status === 404 ? "not found" : "unexpected shape"
              }`,
              resp.status,
              resp.url,
              "",
            );
          }
          const values = Object.values(days.data);
          const handle = await context.writeResource(
            "historyTotals",
            instance,
            {
              url: resp.url,
              fetchedAt: new Date().toISOString(),
              lastModified: resp.lastModified,
              days: days.data,
              dayCount: values.length,
              totalKills: values.reduce((a, b) => a + b, 0),
              source: "zkill",
            },
          );
          return { dataHandles: [handle] };
        }),
    },
  },
};

// ---------------------------------------------------------------------------
// follow
// ---------------------------------------------------------------------------

/** Validate an entry and check it is the sequence asked for. */
function parseEntry(
  data: unknown,
  sequence: number,
): { ok: true; value: R2z2Entry } | { ok: false; error: string } {
  const parsed = Entry.safeParse(data);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.message.slice(0, 300) };
  }
  if (parsed.data.sequence_id !== sequence) {
    return {
      ok: false,
      error: `file ${sequence} has sequence_id ${parsed.data.sequence_id}`,
    };
  }
  return { ok: true, value: parsed.data };
}

async function follow(
  client: R2z2Client,
  context: MethodContext,
  args: z.infer<typeof FollowArgs>,
): Promise<MethodResult> {
  const maxKills = args.maxKills ?? 200;
  const maxBacklog = args.maxBacklog ?? 1000;
  const start = args.start ?? "head";
  const stored = CursorRecord.safeParse(
    context.readResource ? await context.readResource(CURSOR_INSTANCE) : null,
  );
  const cursor: z.infer<typeof CursorRecord> = stored.success
    ? { ...stored.data, skipped: [...stored.data.skipped] }
    : {
      next: 0,
      updatedAt: "",
      lastKillTime: null,
      lastUploadedAt: null,
      skipped: [],
    };

  let moved = false; // cursor changed this run
  const skip = (to: number, reason: string) => {
    if (to <= cursor.next) return;
    moved = true;
    const gap = {
      from: cursor.next,
      to: to - 1,
      reason,
      at: new Date().toISOString(),
    };
    cursor.skipped = [...cursor.skipped, gap].slice(-SKIPPED_KEPT);
    context.logger.warning(
      "SKIPPED sequences {from}..{to} ({reason}); fill them from the history files",
      gap,
    );
    cursor.next = to;
  };

  const kills: R2z2Entry[] = [];
  let caughtUp = false;
  let firstSequence = 0;

  const save = async (): Promise<DataHandle[]> => {
    const now = new Date().toISOString();
    const last = kills.at(-1);
    if (last) {
      cursor.lastKillTime = last.esi.killmail_time;
      cursor.lastUploadedAt = typeof last.uploaded_at === "number"
        ? new Date(last.uploaded_at * 1000).toISOString()
        : cursor.lastUploadedAt;
    }
    cursor.updatedAt = now;
    const handles = [
      await context.writeResource("kills", KILLS_INSTANCE, {
        fromSequence: firstSequence,
        nextSequence: cursor.next,
        count: kills.length,
        caughtUp,
        fetchedAt: now,
        kills,
      }),
      await context.writeResource("cursor", CURSOR_INSTANCE, cursor),
    ];
    return handles;
  };

  try {
    // Where to start, and never use the live feed for bulk catch-up.
    const { head } = await getHead(client, context);
    if (cursor.next === 0) {
      cursor.next = start === "head" ? head.sequence : start;
      context.logger.info("no cursor stored; starting at {sequence}", {
        sequence: cursor.next,
      });
    }
    if (head.sequence - cursor.next > maxBacklog) {
      skip(
        head.sequence - maxBacklog,
        `${
          head.sequence - cursor.next
        } behind head ${head.sequence}, over maxBacklog ${maxBacklog}`,
      );
    }
    firstSequence = cursor.next;

    let headChecked = false;
    while (kills.length < maxKills) {
      const resp = await client.entry<unknown>(cursor.next);
      if (resp.status === 404) {
        if (!headChecked) {
          headChecked = true;
          if (await unstick(client, context, cursor.next, maxBacklog, skip)) {
            continue;
          }
        }
        caughtUp = true;
        break;
      }
      const entry = parseEntry(resp.data, cursor.next);
      if (!entry.ok) {
        skip(cursor.next + 1, `unusable entry: ${entry.error}`);
        continue;
      }
      kills.push(entry.value);
      cursor.next++;
      moved = true;
    }
  } catch (err) {
    // Keep what was fetched before a block or failure, then fail the run.
    if (moved) {
      await save();
    }
    throw err;
  }

  if (!caughtUp) {
    context.logger.warning(
      "stopped at maxKills {maxKills} before reaching the head; run follow more often or raise maxKills",
      { maxKills },
    );
  }
  context.logger.info(
    "{count} kill(s), next sequence {next}{state}",
    {
      count: kills.length,
      next: cursor.next,
      state: caughtUp ? ", caught up" : "",
    },
  );
  return { dataHandles: await save() };
}

/**
 * After a 404 at the cursor: if the head is well past it, the cursor's file was
 * never published or has expired. Find the first sequence after it that exists
 * (a few probes, then a binary search; each 404 costs 6 s) and skip to it.
 * Reports whether the cursor moved. Uses a stored head when it is recent, so
 * this costs no sequence.json request most of the time.
 */
async function unstick(
  client: R2z2Client,
  context: MethodContext,
  next: number,
  maxBacklog: number,
  skip: (to: number, reason: string) => void,
): Promise<boolean> {
  const head = (await getHead(client, context)).head.sequence;
  if (head <= next + 2 * POINTER_EVERY) return false; // normal: at the head
  context.logger.warning(
    "sequence {next} is missing but the head is {head}; looking for the next published one (each 404 waits {quietMs} ms)",
    { next, head, quietMs: AFTER_404_MS },
  );
  if (head - next > maxBacklog) {
    skip(head - maxBacklog, `cursor missing and over maxBacklog behind head`);
    return true;
  }
  const exists = async (s: number) =>
    (await client.entry<unknown>(s)).status === 200;
  for (let s = next + 1; s <= next + 5; s++) {
    if (await exists(s)) {
      skip(s, "sequence id(s) never published");
      return true;
    }
  }
  if (!await exists(head)) {
    context.logger.warning(
      "sequence.json says {head} but that file is missing",
      {
        head,
      },
    );
    return false;
  }
  let lo = next + 5; // missing
  let hi = head; // present
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (await exists(mid)) hi = mid;
    else lo = mid;
  }
  skip(hi, "run of missing sequence ids");
  return true;
}
