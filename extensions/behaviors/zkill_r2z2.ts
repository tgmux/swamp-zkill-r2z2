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
 * Every request follows zKillboard's rules: a descriptive User-Agent, request
 * spacing (default 2/s), 6 s quiet after a 404 (kept across runs), and a hold
 * of at least an hour after a block (HTTP 403/420/429), recorded as an
 * `r2z2-hold` resource that every `zkill-r2z2` behavior in the repository
 * honours. zKillboard's limits are per IP: this behavior coordinates only with
 * other `zkill-r2z2` behaviors in the same repository, not with other software
 * behind the same IP.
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
  R2z2HoldError,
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
  minIntervalMs: z.number().int().min(MIN_INTERVAL_FLOOR_MS).default(500)
    .describe(
      "Minimum spacing between requests of one run in milliseconds (default 500 = 2/s; floor 100 = 10/s). zKillboard allows 15/s per IP, shared by everything behind it.",
    ),
  maxWaitSeconds: z.number().int().min(10).max(900).default(60).describe(
    "Longest pause a run waits out (e.g. the 6 s after a 404 left by an earlier run); a longer one fails the run.",
  ),
  headMinIntervalSeconds: z.number().int().min(300).default(600).describe(
    "Request sequence.json at most this often (failed attempts included); a newer stored copy is reused. zKillboard blocks IPs for excessive sequence.json requests.",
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
  zkb: z.looseObject({
    locationID: z.number().nullable().optional(),
    hash: z.string().nullable().optional(),
    fittedValue: z.number().nullable().optional(),
    droppedValue: z.number().nullable().optional(),
    destroyedValue: z.number().nullable().optional(),
    totalValue: z.number().nullable().optional(),
    points: z.number().nullable().optional(),
    npc: z.boolean().nullable().optional(),
    solo: z.boolean().nullable().optional(),
    awox: z.boolean().nullable().optional(),
    labels: z.array(z.string()).nullable().optional(),
  }).optional().describe(
    "zKillboard's metadata: ISK values, points, npc/solo/awox flags, labels",
  ),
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
  lastKillTimeBefore: z.string().nullable().default(null).describe(
    "killmail_time of the last kill stored before the gap. Sequence order is upload order, so the gap's kills were uploaded after lastUploadedAtBefore but may have happened earlier",
  ),
  lastUploadedAtBefore: z.string().nullable().default(null).describe(
    "When zKillboard published the last kill stored before the gap",
  ),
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
  stuckSince: z.string().nullable().default(null).describe(
    "Since when the cursor has returned 404 with no kill fetched; after 5 min follow checks whether it was skipped over",
  ),
  caughtUpAt: z.string().nullable().default(null).describe(
    "When a follow run last ended on a 404 (the head, or a missing id after unusable entries); the next run waits minRunIntervalSeconds after it",
  ),
  skippedDropped: z.number().int().default(0).describe(
    "Gap records dropped from skipped because only the last 50 are kept",
  ),
  skipped: z.array(Skip).describe(
    "Recent sequence ranges skipped (expired, never published, unusable, or over maxBacklog); fill them from the history files",
  ),
});

type Cursor = z.infer<typeof CursorRecord>;

const KillsRecord = z.object({
  fromSequence: z.number().int().describe("First sequence this run asked for"),
  nextSequence: z.number().int().describe("Next sequence after this batch"),
  count: z.number().int(),
  caughtUp: z.boolean().describe(
    "True when the run stopped at the head of the feed (HTTP 404), false when maxKills or an error stopped it",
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

type Head = z.infer<typeof HeadRecord>;

const HeadAttemptRecord = z.object({
  url: z.string(),
  attemptedAt: z.string(),
  error: z.string(),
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
    "quiet: the 6 s after a 404, or a long Retry-After; block: zKillboard refused us (403/420/429)",
  ),
  blocks: z.number().int().describe("Consecutive blocks, for doubling"),
  lastBlockUntil: z.string().nullable(),
  host: z.string().describe("Host the hold applies to"),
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
  minRunIntervalSeconds: z.number().int().min(60).max(3600).default(120)
    .describe(
      "After a run that reached the head, the next run sends nothing until this long has passed: each such run ends with a 404, and zKillboard blocks IPs for excessive 404s",
    ),
  start: z.union([
    z.string().regex(/^(head|[1-9]\d*)$/),
    z.number().int().positive(),
  ]).default("head").describe(
    "Where to start when no cursor is stored: 'head' (sequence.json) or a sequence id",
  ),
});

const EntryArgs = z.object({
  sequence: z.number().int().positive().describe("Sequence id"),
});

const HistoryArgs = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe(
    "UTC day (YYYY-MM-DD), 2007-12-05 to today; default yesterday",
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
  definition?: { name?: string };
  signal?: AbortSignal;
  logger: {
    debug(message: string, properties?: Record<string, unknown>): void;
    info(message: string, properties?: Record<string, unknown>): void;
    warning(message: string, properties?: Record<string, unknown>): void;
    error?(message: string, properties?: Record<string, unknown>): void;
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

/** A client plus the shared-hold plumbing of one method run. */
interface Run {
  client: R2z2Client;
  host: string;
  /** Take on a hold another behavior recorded since the run started. */
  refreshHold(): Promise<void>;
  /** Record the client's pause if it is newer than the last one recorded; never throws. */
  persistHold(): Promise<DataHandle | null>;
}

const TYPE = "@telecommuting/zkill-r2z2";
const HOLD_INSTANCE = "r2z2-hold";
const HEAD_INSTANCE = "head";
const HEAD_ATTEMPT_INSTANCE = "head-attempt";
const CURSOR_INSTANCE = "cursor";
const KILLS_INSTANCE = "kills";
const POINTER_EVERY = 51; // sequence.json moves every 51 kills
const HISTORY_REUSE_MS = 3_600_000;
const SKIPPED_KEPT = 50;
const STUCK_AFTER_MS = 5 * 60_000; // cursor 404ing this long (no kills) → check head
const BEHIND_AGE_MS = 15 * 60_000; // first kill older than this → check backlog
const UNSTICK_PROBES = 5;
const MAX_UNUSABLE = 3; // consecutive unusable entries → stop (fail closed)
const AHEAD_MARGIN = 2_000; // cursor this far past the head → it was set wrong
const REFRESH_HOLD_EVERY = 100; // requests between re-reads of the shared hold
const CACHE_LIFETIME = "30d"; // entry-<seq> and history-<day> instances
const FIRST_DAY = "2007-12-05"; // first day zKillboard has kills for

/**
 * This record and the same instance of every other `zkill-r2z2` behavior in
 * the repo. Fails closed: if other behaviors' records can't be read, the run
 * fails rather than ignore a hold they recorded.
 */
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
    let records: unknown[];
    try {
      records = await context.queryData(
        `modelType == "${TYPE}" && name == "${instance}"`,
      );
    } catch (err) {
      throw new Error(
        `could not read ${instance} of other zkill-r2z2 behaviors, so a hold they recorded can't be honoured; not contacting zKillboard: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    for (const r of records) {
      const a = (r as { attributes?: unknown }).attributes;
      if (a && typeof a === "object") out.push(a as Record<string, unknown>);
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

/** Host of a URL. */
function hostOf(url: string): string {
  return new URL(url).host;
}

/**
 * The hold to honour for `host`: zKillboard's limits are per IP, so every
 * behavior of this type shares it. Takes the latest pause, and the latest
 * block for doubling. Records without a host predate the field and count.
 */
async function storedHold(
  context: MethodContext,
  host: string,
): Promise<Hold | null> {
  let hold: Hold | null = null;
  for (const rec of await acrossBehaviors(context, HOLD_INSTANCE)) {
    if (typeof rec.host === "string" && rec.host !== host) continue;
    const until = ms(rec.until);
    if (until === 0) continue;
    const next: Hold = {
      until,
      reason: typeof rec.reason === "string" ? rec.reason : "unknown",
      kind: rec.kind === "block" ? "block" : "quiet",
      blocks: typeof rec.blocks === "number" ? rec.blocks : 0,
      lastBlockUntil: ms(rec.lastBlockUntil),
    };
    if (!hold) {
      hold = next;
      continue;
    }
    if (next.until > hold.until) {
      hold.until = next.until;
      hold.reason = next.reason;
      hold.kind = next.kind;
    }
    if (next.lastBlockUntil > hold.lastBlockUntil) {
      hold.lastBlockUntil = next.lastBlockUntil;
      hold.blocks = next.blocks;
    }
  }
  return hold;
}

/**
 * Build a client for this run, honouring the shared hold, and record any new
 * pause (the quiet after a 404, or a block) when the method ends, whether it
 * succeeded or not. The hold is recorded before anything else on failure.
 */
async function withClient<T extends MethodResult>(
  context: MethodContext,
  injected: Injected,
  fn: (run: Run) => Promise<T>,
): Promise<T> {
  const g = context.globalArgs;
  const method = context.methodName ?? "method";
  const host = hostOf(g.baseUrl);
  const started = await storedHold(context, host);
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
  let recordedUntil = started?.until ?? 0;
  context.logger.info("R2Z2 {method}: starting", { method });
  const run: Run = {
    client,
    host,
    refreshHold: async () => {
      const shared = await storedHold(context, host);
      client.adoptHold(shared);
      // Already recorded by whoever wrote it: don't record it again as ours.
      if (shared) recordedUntil = Math.max(recordedUntil, shared.until);
    },
    persistHold: async () => {
      const hold = client.hold;
      if (!hold || hold.until <= recordedUntil) return null;
      try {
        const handle = await context.writeResource("hold", HOLD_INSTANCE, {
          until: new Date(hold.until).toISOString(),
          reason: hold.reason,
          kind: hold.kind,
          blocks: hold.blocks,
          lastBlockUntil: hold.lastBlockUntil > 0
            ? new Date(hold.lastBlockUntil).toISOString()
            : null,
          host,
          recordedAt: new Date().toISOString(),
        });
        recordedUntil = hold.until;
        if (hold.kind === "block") {
          context.logger.warning(
            "zKillboard blocked us; recorded {instance} until {until}: every zkill-r2z2 behavior waits until then",
            {
              instance: HOLD_INSTANCE,
              until: new Date(hold.until).toISOString(),
            },
          );
        }
        return handle;
      } catch (err) {
        const log = hold.kind === "block" && context.logger.error
          ? context.logger.error.bind(context.logger)
          : context.logger.warning.bind(context.logger);
        log(
          "could NOT record the {kind} hold until {until}; other runs won't know about it: {error}",
          {
            kind: hold.kind,
            until: new Date(hold.until).toISOString(),
            error: err instanceof Error ? err.message : String(err),
          },
        );
        return null;
      }
    },
  };
  const summary = (outcome: string) =>
    context.logger.info(
      "R2Z2 {method}: {outcome} after {requests} request(s), {notFound} of them 404",
      {
        method,
        outcome,
        requests: client.requestCount,
        notFound: client.notFoundCount,
      },
    );
  let result: T;
  try {
    result = await fn(run);
  } catch (err) {
    await run.persistHold();
    summary("failed");
    throw err;
  }
  const holdHandle = await run.persistHold();
  if (holdHandle) result.dataHandles.push(holdHandle);
  summary("done");
  return result;
}

/** The newest stored head for this host (any behavior, any age), or null. */
async function storedHead(
  context: MethodContext,
  baseUrl: string,
): Promise<Head | null> {
  let best: Head | null = null;
  for (const rec of await acrossBehaviors(context, HEAD_INSTANCE)) {
    const parsed = HeadRecord.safeParse(rec);
    if (!parsed.success || !parsed.data.url.startsWith(baseUrl)) continue;
    if (!best || ms(parsed.data.fetchedAt) > ms(best.fetchedAt)) {
      best = parsed.data;
    }
  }
  return best;
}

/**
 * The feed head: a stored copy (from any behavior of this type) newer than
 * `headMinIntervalSeconds`, else `sequence.json`. A failed request is recorded
 * too, and not repeated within the interval.
 */
async function getHead(
  run: Run,
  context: MethodContext,
): Promise<{ head: Head; handle: DataHandle | null }> {
  const g = context.globalArgs;
  const minAge = g.headMinIntervalSeconds * 1000;
  const now = Date.now();
  const best = await storedHead(context, g.baseUrl);
  if (best && now - ms(best.fetchedAt) < minAge) {
    return { head: { ...best, source: "stored" }, handle: null };
  }
  let attempt: z.infer<typeof HeadAttemptRecord> | null = null;
  for (const rec of await acrossBehaviors(context, HEAD_ATTEMPT_INSTANCE)) {
    const parsed = HeadAttemptRecord.safeParse(rec);
    if (!parsed.success || !parsed.data.url.startsWith(g.baseUrl)) continue;
    if (!attempt || ms(parsed.data.attemptedAt) > ms(attempt.attemptedAt)) {
      attempt = parsed.data;
    }
  }
  if (
    attempt && now - ms(attempt.attemptedAt) < minAge &&
    (!best || ms(attempt.attemptedAt) > ms(best.fetchedAt))
  ) {
    throw new R2z2Error(
      `sequence.json failed at ${attempt.attemptedAt} (${attempt.error}); not retried before ${
        new Date(ms(attempt.attemptedAt) + minAge).toISOString()
      }`,
      0,
      attempt.url,
      "",
    );
  }
  let fetched: { sequence: number; url: string };
  try {
    fetched = await run.client.sequence();
  } catch (err) {
    if (!(err instanceof R2z2HoldError) && !context.signal?.aborted) {
      try {
        await context.writeResource("headAttempt", HEAD_ATTEMPT_INSTANCE, {
          url: `${run.client.baseUrl}/ephemeral/sequence.json`,
          attemptedAt: new Date().toISOString(),
          error: (err instanceof Error ? err.message : String(err)).slice(
            0,
            300,
          ),
        });
      } catch (writeErr) {
        context.logger.warning(
          "could not record the failed sequence.json request; the next run may repeat it: {error}",
          {
            error: writeErr instanceof Error
              ? writeErr.message
              : String(writeErr),
          },
        );
      }
    }
    throw err;
  }
  const fresh = {
    sequence: fetched.sequence,
    url: fetched.url,
    fetchedAt: new Date().toISOString(),
    source: "zkill" as const,
  };
  const handle = await context.writeResource("head", HEAD_INSTANCE, fresh);
  context.logger.info("feed head {sequence} (sequence.json)", {
    sequence: fresh.sequence,
  });
  return { head: fresh, handle };
}

/**
 * A UTC day between zKillboard's first day and today, as `YYYY-MM-DD` and
 * `YYYYMMDD`; default yesterday.
 */
export function historyDay(
  day: string | undefined,
  now = Date.now(),
): { iso: string; key: string } {
  const iso = day ?? new Date(now - 86_400_000).toISOString().slice(0, 10);
  const t = Date.parse(`${iso}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== iso) {
    throw new Error(`invalid day ${iso}`);
  }
  const today = new Date(now).toISOString().slice(0, 10);
  if (iso > today) throw new Error(`day ${iso} is in the future (UTC)`);
  if (iso < FIRST_DAY) {
    throw new Error(`day ${iso} is before zKillboard's first day ${FIRST_DAY}`);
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
        "The kills one follow run fetched, as R2Z2 entries (ESI killmail plus zKillboard metadata); each run that fetched any is a new version",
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
    headAttempt: {
      description:
        "The last failed sequence.json request, so it is not repeated within headMinIntervalSeconds",
      schema: HeadAttemptRecord,
      ...keep,
    },
    entry: {
      description:
        "One feed entry (GET /ephemeral/{sequence}.json); expires after 30 days",
      schema: EntryRecord,
      lifetime: CACHE_LIFETIME,
      garbageCollection: 5,
    },
    history: {
      description:
        "Killmail id to hash for one UTC day (GET /history/{YYYYMMDD}.json); expires after 30 days",
      schema: HistoryRecord,
      lifetime: CACHE_LIFETIME,
      garbageCollection: 5,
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
      kind: "action" as const,
      arguments: FollowArgs,
      execute: (
        args: z.infer<typeof FollowArgs> & Injected,
        context: MethodContext,
      ): Promise<MethodResult> =>
        withClient(context, args, (run) => follow(run, context, args)),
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
        withClient(context, args, async (run) => {
          const { head, handle } = await getHead(run, context);
          if (handle) return { dataHandles: [handle] };
          context.logger.info(
            "feed head {sequence} (stored copy from {fetchedAt}; sequence.json is requested at most every {interval} s)",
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
        withClient(context, args, async (run) => {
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
          const resp = await run.client.entry<unknown>(args.sequence);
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
      ): Promise<MethodResult> => {
        // Validate before contacting anything.
        let day: { iso: string; key: string };
        try {
          day = historyDay(args.day);
        } catch (err) {
          return Promise.reject(err);
        }
        return withClient(context, args, async (run) => {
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
          const resp = await run.client.historyDay<unknown>(day.key);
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
        });
      },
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
        withClient(context, args, async (run) => {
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
          const resp = await run.client.historyTotals<unknown>();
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

/** The stored cursor; null when none. Throws if one is stored but unreadable. */
async function readCursor(context: MethodContext): Promise<Cursor | null> {
  const raw = context.readResource
    ? await context.readResource(CURSOR_INSTANCE)
    : null;
  if (raw === null || raw === undefined) return null;
  const parsed = CursorRecord.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `the stored cursor does not parse, so follow won't guess where to continue (that would lose its place without a trace). Fix it, or delete it with \`swamp data delete ${
        context.definition?.name ?? "<behavior>"
      } cursor\`. ${parsed.error.message.slice(0, 300)}`,
    );
  }
  return { ...parsed.data, skipped: [...parsed.data.skipped] };
}

async function follow(
  run: Run,
  context: MethodContext,
  args: z.infer<typeof FollowArgs>,
): Promise<MethodResult> {
  const client = run.client;
  const maxKills = args.maxKills ?? 200;
  const maxBacklog = args.maxBacklog ?? 1000;
  const minRunMs = (args.minRunIntervalSeconds ?? 120) * 1000;
  const start = String(args.start ?? "head");

  const stored = await readCursor(context);
  const cursor: Cursor = stored ?? {
    next: 0,
    updatedAt: "",
    lastKillTime: null,
    lastUploadedAt: null,
    stuckSince: null,
    caughtUpAt: null,
    skippedDropped: 0,
    skipped: [],
  };
  const original = JSON.stringify({ ...cursor, updatedAt: "" });

  // A run that reached the head ended with a 404: don't poll again too soon.
  if (stored?.caughtUpAt) {
    const since = Date.now() - ms(stored.caughtUpAt);
    if (since >= 0 && since < minRunMs) {
      const hold = run.client.hold;
      if (hold && hold.until > Date.now()) {
        context.logger.warning(
          "a {kind} hold is in force until {until}: {reason}",
          {
            kind: hold.kind,
            until: new Date(hold.until).toISOString(),
            reason: hold.reason,
          },
        );
      }
      context.logger.info(
        "the last run ended on a 404 at {caughtUpAt}; not polling again before {after} (minRunIntervalSeconds)",
        {
          caughtUpAt: stored.caughtUpAt,
          after: new Date(ms(stored.caughtUpAt) + minRunMs).toISOString(),
        },
      );
      return { dataHandles: [] };
    }
  }
  if (stored && start !== "head") {
    context.logger.info(
      "start {start} ignored: a cursor is stored (next {next})",
      { start, next: stored.next },
    );
  }

  const skip = (to: number, reason: string) => {
    if (to <= cursor.next) return;
    const from = cursor.next;
    const last = cursor.skipped.at(-1);
    if (last && last.to === from - 1 && last.reason === reason) {
      last.to = to - 1; // merge adjacent gaps of the same kind
    } else {
      const all = [...cursor.skipped, {
        from,
        to: to - 1,
        reason,
        at: new Date().toISOString(),
        lastKillTimeBefore: cursor.lastKillTime,
        lastUploadedAtBefore: cursor.lastUploadedAt,
      }];
      cursor.skippedDropped += Math.max(0, all.length - SKIPPED_KEPT);
      cursor.skipped = all.slice(-SKIPPED_KEPT);
    }
    context.logger.warning(
      "SKIPPED sequences {from}..{to} ({reason}); fill them from the history files",
      { from, to: to - 1, reason },
    );
    cursor.next = to;
    cursor.stuckSince = null;
  };

  const kills: R2z2Entry[] = [];
  let stop: "head" | "maxKills" | "unusable" | "error" = "error";
  let firstSequence = 0;

  const save = async (): Promise<DataHandle[]> => {
    const handles: DataHandle[] = [];
    const now = new Date().toISOString();
    if (kills.length > 0) {
      handles.push(
        await context.writeResource("kills", KILLS_INSTANCE, {
          fromSequence: firstSequence,
          nextSequence: cursor.next,
          count: kills.length,
          caughtUp: stop === "head",
          fetchedAt: now,
          kills,
        }),
      );
    }
    if (
      cursor.next > 0 &&
      JSON.stringify({ ...cursor, updatedAt: "" }) !== original
    ) {
      cursor.updatedAt = now;
      handles.push(
        await context.writeResource("cursor", CURSOR_INSTANCE, cursor),
      );
    }
    return handles;
  };

  try {
    if (cursor.next === 0) {
      cursor.next = start === "head"
        ? (await getHead(run, context)).head.sequence
        : Number(start);
      context.logger.info("no cursor stored; starting at {sequence}", {
        sequence: cursor.next,
      });
    } else {
      // Never use the live feed for bulk catch-up. A stored head of any age
      // is a lower bound for the real one, so this needs no request.
      const known = await storedHead(context, context.globalArgs.baseUrl);
      if (known && known.sequence - cursor.next > maxBacklog) {
        skip(
          known.sequence - maxBacklog,
          `over maxBacklog ${maxBacklog} behind head ${known.sequence}`,
        );
      }
    }
    firstSequence = cursor.next;

    let unusable: string[] = []; // errors of consecutive unusable entries
    let behindChecked = false;
    let stuckChecked = false;
    let refreshedAt = 0; // request count at the last hold refresh
    stop = "maxKills";
    while (kills.length < maxKills) {
      if (client.requestCount - refreshedAt >= REFRESH_HOLD_EVERY) {
        refreshedAt = client.requestCount;
        await run.refreshHold();
      }
      const seq = cursor.next + unusable.length;
      const resp = await client.entry<unknown>(seq);
      if (resp.status === 404) {
        if (kills.length > 0 || stuckChecked) {
          if (kills.length > 0) cursor.stuckSince = null;
          stop = unusable.length > 0 ? "unusable" : "head";
          break;
        }
        // Nothing fetched this run: the cursor (or the id after unusable
        // entries) may be stuck. Note when it started; act after 5 min.
        stuckChecked = true;
        const moved = await whenStuck(
          run,
          context,
          cursor,
          maxBacklog,
          skip,
          unusable,
        );
        if (moved) {
          unusable = [];
          continue;
        }
        stop = unusable.length > 0 ? "unusable" : "head";
        break;
      }
      const entry = parseEntry(resp.data, seq);
      if (!entry.ok) {
        unusable.push(entry.error);
        context.logger.warning("sequence {seq}: unusable entry: {error}", {
          seq,
          error: entry.error,
        });
        if (unusable.length >= MAX_UNUSABLE) {
          throw new Error(
            `${unusable.length} consecutive unusable entries from sequence ${cursor.next} (first: ${
              unusable[0]
            }); stopped without skipping them. The feed format may have changed; the files last at least 24 h.`,
          );
        }
        continue;
      }
      if (unusable.length > 0) {
        skip(seq, `unusable entry: ${unusable[0]}`);
        unusable = [];
      }
      kills.push(entry.value);
      cursor.next = seq + 1;
      cursor.stuckSince = null;
      cursor.lastKillTime = entry.value.esi.killmail_time;
      if (typeof entry.value.uploaded_at === "number") {
        cursor.lastUploadedAt = new Date(entry.value.uploaded_at * 1000)
          .toISOString();
      }
      if (!behindChecked) {
        behindChecked = true;
        await checkBehind(run, context, cursor, entry.value, maxBacklog, skip);
      }
    }
  } catch (err) {
    // Record the hold first, then keep what was fetched, then fail the run.
    await run.persistHold();
    try {
      await save();
    } catch (saveErr) {
      context.logger.warning("could not store the partial batch: {error}", {
        error: saveErr instanceof Error ? saveErr.message : String(saveErr),
      });
    }
    throw err;
  }

  // Both end on a 404: the next run waits minRunIntervalSeconds.
  if (stop === "head" || stop === "unusable") {
    cursor.caughtUpAt = new Date().toISOString();
  }
  if (stop === "maxKills") {
    context.logger.warning(
      "stopped at maxKills {maxKills} before reaching the head; run follow more often or raise maxKills",
      { maxKills },
    );
  }
  if (stop === "unusable") {
    context.logger.warning(
      "NOT caught up: unusable entries at {next} are followed by a 404; they are skipped once that has lasted 5 min with the head past them",
      { next: cursor.next },
    );
  }
  context.logger.info("{count} kill(s); next sequence {next}", {
    count: kills.length,
    next: cursor.next,
  });
  if (stop === "head") context.logger.info("caught up with the feed", {});
  return { dataHandles: await save() };
}

/**
 * After the first kill of a run: if it was published long ago, the cursor may
 * be far behind; check the head (stored when recent) and skip over a backlog.
 */
async function checkBehind(
  run: Run,
  context: MethodContext,
  cursor: Cursor,
  first: R2z2Entry,
  maxBacklog: number,
  skip: (to: number, reason: string) => void,
): Promise<void> {
  if (
    typeof first.uploaded_at !== "number" ||
    Date.now() - first.uploaded_at * 1000 < BEHIND_AGE_MS
  ) return;
  let head: number;
  try {
    head = (await getHead(run, context)).head.sequence;
  } catch (err) {
    if (err instanceof R2z2HoldError) throw err;
    context.logger.warning(
      "could not check how far behind the cursor is: {error}",
      {
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return;
  }
  if (head - cursor.next > maxBacklog) {
    skip(
      head - maxBacklog,
      `over maxBacklog ${maxBacklog} behind head ${head}`,
    );
  }
}

/**
 * After a 404 with no kill fetched in this run, either at the cursor or right
 * after `unusable` entries at the cursor. The first time, only note when it
 * started. If it has gone on for 5 min and the head is well past the cursor,
 * the 404'd id was never published or has expired: skip over a backlog, or
 * skip the unusable entries and then to the next published sequence (a few
 * probes) or past the probed run of missing ones. Only unusable ids and ids
 * that returned 404 are skipped. Reports whether the cursor moved.
 */
async function whenStuck(
  run: Run,
  context: MethodContext,
  cursor: Cursor,
  maxBacklog: number,
  skip: (to: number, reason: string) => void,
  unusable: string[],
): Promise<boolean> {
  const now = Date.now();
  if (!cursor.stuckSince) {
    cursor.stuckSince = new Date(now).toISOString();
    return false;
  }
  if (now - ms(cursor.stuckSince) < STUCK_AFTER_MS) return false;

  let head: number;
  try {
    head = (await getHead(run, context)).head.sequence;
  } catch (err) {
    if (err instanceof R2z2HoldError) throw err;
    context.logger.warning("could not read the feed head: {error}", {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
  const missing = cursor.next + unusable.length; // the id that returned 404
  if (missing > head + AHEAD_MARGIN) {
    throw new Error(
      `the cursor (${missing}) is ${
        missing - head
      } past the feed head (${head}); it was probably started at a wrong sequence. Delete it with \`swamp data delete ${
        context.definition?.name ?? "<behavior>"
      } cursor\` and run follow again.`,
    );
  }
  if (head <= missing + 2 * POINTER_EVERY) return false; // a quiet feed

  context.logger.warning(
    "sequence {missing} has returned 404 since {since} while the head is {head}; looking for the next published one (each 404 waits {quietMs} ms)",
    { missing, since: cursor.stuckSince, head, quietMs: AFTER_404_MS },
  );
  await run.refreshHold();
  if (head - cursor.next > maxBacklog) {
    skip(
      head - maxBacklog,
      `cursor missing and over maxBacklog behind head ${head}`,
    );
    return true;
  }
  if (unusable.length > 0) skip(missing, `unusable entry: ${unusable[0]}`);
  for (let s = missing + 1; s <= missing + UNSTICK_PROBES; s++) {
    if ((await run.client.entry<unknown>(s)).status === 200) {
      skip(s, "sequence id(s) never published");
      return true;
    }
  }
  skip(missing + UNSTICK_PROBES + 1, "sequence id(s) never published");
  return true;
}
