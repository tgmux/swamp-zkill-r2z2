/**
 * A small HTTP client for zKillboard's R2Z2 service
 * (https://r2z2.zkillboard.com): the live killmail feed (`/ephemeral/`) and the
 * per-day history files (`/history/`). It follows zKillboard's published rules
 * (https://zkillboard.com/api/docs/) and what zKillboard has been seen to
 * enforce:
 *
 * - every request carries a descriptive `User-Agent` (a blank one is blocked);
 * - requests are spaced by a minimum interval (default 500 ms, never below
 *   100 ms = 10/s; the documented limit is 15/s per IP, shared by everything
 *   behind that IP), the first request of a client included;
 * - after a 404 nothing is sent to the host for at least 6 s, counted from
 *   the response's arrival;
 * - HTTP 403, 420 and 429 mean the IP is blocked. zKillboard answers a block
 *   with 429 `{"error": "temporarily_blocked", ...}` and `Retry-After: 0` for
 *   "excessive 404 responses or sequence.json requests", and asks for an hour's
 *   pause (seen 2026-12-11). The client sends nothing more and raises
 *   {@link R2z2HoldError} for at least an hour (`Retry-After`, in seconds or as
 *   an HTTP date, if longer),
 *   doubling on repeated blocks up to 24 h. It never retries into a block;
 * - 5xx responses and network errors are retried a few times with backoff; a
 *   5xx's `Retry-After` is honoured, and one longer than the caller will wait
 *   becomes a hold.
 *
 * @module
 */

/** R2Z2's host. */
export const DEFAULT_BASE_URL = "https://r2z2.zkillboard.com";

/** Hard floor for the spacing between two requests (10 requests/s). */
export const MIN_INTERVAL_FLOOR_MS = 100;

/** Quiet period after a 404 (zKillboard: "wait at least six seconds"). */
export const AFTER_404_MS = 6_000;

/** Margin added to the 404 quiet period, counted from the response's arrival. */
export const QUIET_MARGIN_MS = 250;

/** Shortest hold after a block (403, 420, 429). */
export const MIN_BLOCK_MS = 3_600_000;

/** Longest hold after repeated blocks. */
export const MAX_BLOCK_MS = 24 * 3_600_000;

/** Severity levels the client logs at. */
export type R2z2LogLevel = "debug" | "info" | "warning";

/** Receives the client's log lines; properties are structured fields. */
export type R2z2LogFn = (
  level: R2z2LogLevel,
  message: string,
  properties: Record<string, unknown>,
) => void;

/** Why requests are paused: a short quiet period, or a block by zKillboard. */
export type HoldKind = "quiet" | "block";

/** A pause carried between runs. */
export interface Hold {
  /** Epoch ms when requests may resume. */
  until: number;
  /** Why. */
  reason: string;
  /** `quiet` (after a 404) or `block` (zKillboard refused us). */
  kind: HoldKind;
  /** Consecutive blocks, for doubling the next one. */
  blocks: number;
  /** Epoch ms when the last block ended (0 if never blocked). */
  lastBlockUntil: number;
}

/** Options for {@link R2z2Client}. Only `userAgent` is required. */
export interface R2z2ClientOptions {
  /** User-Agent sent on every request; include an email or project URL. */
  userAgent: string;
  /** Base URL. Defaults to {@link DEFAULT_BASE_URL}. */
  baseUrl?: string;
  /** Minimum spacing between requests in ms; clamped to {@link MIN_INTERVAL_FLOOR_MS}. Default 500. */
  minIntervalMs?: number;
  /** Longest pause the client sleeps through before giving up with {@link R2z2HoldError}. Default 60 s. */
  maxWaitSeconds?: number;
  /** Retries for 5xx responses and network errors. Default 2. */
  maxRetries?: number;
  /** Time limit for one request, response body included; a timeout is retried like a network error. Default 30 s. */
  requestTimeoutMs?: number;
  /** A pause carried over from an earlier run, honoured before the first request. */
  hold?: Hold | null;
  /** Cancels sleeps and requests. */
  signal?: AbortSignal;
  /** Log sink. Defaults to no logging. */
  log?: R2z2LogFn;
  /** Injected for tests. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Injected for tests. Defaults to an abortable `setTimeout`. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injected for tests. Defaults to `Date.now`. */
  now?: () => number;
}

/** A 200 or 404 response. 404 means "not published yet, or expired". */
export interface R2z2Response<T> {
  /** 200 or 404. */
  status: 200 | 404;
  /** Parsed JSON body; undefined on 404. */
  data: T | undefined;
  /** The full request URL. */
  url: string;
  /** `Last-Modified` as ISO-8601. */
  lastModified: string | null;
}

/** R2Z2 answered with an error status that the client does not retry. */
export class R2z2Error extends Error {
  /** HTTP status. */
  readonly status: number;
  /** Request URL. */
  readonly url: string;
  /** Response body (truncated). */
  readonly body: string;

  /** Create an error for an R2Z2 response. */
  constructor(message: string, status: number, url: string, body: string) {
    super(message);
    this.name = "R2z2Error";
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

/**
 * Requests are paused (zKillboard blocked us, or a quiet period outlasts what
 * the caller will wait). Nothing more was sent.
 */
export class R2z2HoldError extends Error {
  /** The pause, to record so later runs honour it. */
  readonly hold: Hold;

  /** Create a hold error. */
  constructor(hold: Hold) {
    super(
      `zKillboard R2Z2 paused until ${
        new Date(hold.until).toISOString()
      } (${hold.kind}: ${hold.reason}); request not sent`,
    );
    this.name = "R2z2HoldError";
    this.hold = hold;
  }
}

/** Sleep that rejects when the signal aborts. */
function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Parse `Retry-After` in seconds, from either form (delay-seconds or an HTTP
 * date); null when absent or malformed.
 */
export function retryAfterSeconds(
  headers: Headers,
  now: number,
): number | null {
  const raw = headers.get("Retry-After");
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  if (Number.isFinite(n)) return n >= 0 ? Math.trunc(n) : null;
  const t = Date.parse(raw);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.ceil((t - now) / 1000));
}

/** Parse an HTTP date header into ISO-8601; null when absent or malformed. */
function dateHeader(headers: Headers, name: string): string | null {
  const raw = headers.get(name);
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** Shorten a body for logs and errors. */
function short(body: string, n = 300): string {
  return body.length > n ? `${body.slice(0, n)}…` : body;
}

/**
 * Length of the next block: 1 h, doubled for each block that started within
 * 24 h of the previous one ending, capped at 24 h; `Retry-After` if longer.
 */
export function nextBlock(
  previous: Hold | null,
  now: number,
  retryAfter: number | null,
): { blocks: number; ms: number } {
  const recent = previous !== null && previous.lastBlockUntil > 0 &&
    now - previous.lastBlockUntil < MAX_BLOCK_MS;
  const blocks = recent ? previous.blocks + 1 : 1;
  const doubled = MIN_BLOCK_MS * 2 ** Math.min(blocks - 1, 5);
  return {
    blocks,
    ms: Math.max(Math.min(doubled, MAX_BLOCK_MS), (retryAfter ?? 0) * 1000),
  };
}

/**
 * Polite client for R2Z2. One instance per run: it keeps the request spacing
 * and any pause in memory; the caller records {@link R2z2Client.hold} so later
 * runs honour it.
 */
export class R2z2Client {
  /** Base URL requests resolve against. */
  readonly baseUrl: string;
  readonly #userAgent: string;
  readonly #minIntervalMs: number;
  readonly #maxWaitMs: number;
  readonly #maxRetries: number;
  readonly #timeoutMs: number;
  readonly #signal?: AbortSignal;
  readonly #log: R2z2LogFn;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #now: () => number;
  #lastRequestAt: number;
  #hold: Hold | null;
  #requests = 0;
  #notFound = 0;

  /** Create a client; throws if the User-Agent is blank. */
  constructor(options: R2z2ClientOptions) {
    if (!options.userAgent || options.userAgent.trim() === "") {
      throw new Error(
        "zKillboard needs a descriptive User-Agent with contact details (email or project URL); a blank one is blocked",
      );
    }
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#userAgent = options.userAgent.trim();
    this.#minIntervalMs = Math.max(
      options.minIntervalMs ?? 500,
      MIN_INTERVAL_FLOOR_MS,
    );
    this.#maxWaitMs = (options.maxWaitSeconds ?? 60) * 1000;
    this.#maxRetries = options.maxRetries ?? 2;
    this.#timeoutMs = options.requestTimeoutMs ?? 30_000;
    this.#signal = options.signal;
    this.#log = options.log ?? (() => {});
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#sleep = options.sleep ?? defaultSleep;
    this.#now = options.now ?? Date.now;
    this.#hold = options.hold ?? null;
    // An earlier run may have sent a request just now: space the first one too.
    this.#lastRequestAt = this.#now();
  }

  /** The current pause, including an expired one (it carries the block count). */
  get hold(): Hold | null {
    return this.#hold;
  }

  /**
   * Take on a pause recorded elsewhere (another behavior, during a long run) if
   * it ends later than the current one; keeps the higher block count.
   */
  adoptHold(other: Hold | null): void {
    if (!other) return;
    const h = this.#hold;
    if (!h) {
      this.#hold = { ...other };
      return;
    }
    const later = other.until > h.until ? other : h;
    const blockSrc = other.lastBlockUntil > h.lastBlockUntil ? other : h;
    this.#hold = {
      until: later.until,
      reason: later.reason,
      kind: later.kind,
      blocks: blockSrc.blocks,
      lastBlockUntil: blockSrc.lastBlockUntil,
    };
  }

  /** Requests sent so far, retries included. */
  get requestCount(): number {
    return this.#requests;
  }

  /** 404 responses received so far. */
  get notFoundCount(): number {
    return this.#notFound;
  }

  /** `GET /ephemeral/sequence.json`: a recent sequence id (moves every 51 kills). */
  async sequence(): Promise<{ sequence: number; url: string }> {
    const resp = await this.getJson<{ sequence?: unknown }>(
      "/ephemeral/sequence.json",
    );
    const seq = resp.data?.sequence;
    if (resp.status !== 200 || typeof seq !== "number" || seq <= 0) {
      throw new R2z2Error(
        `R2Z2 sequence.json: no sequence (HTTP ${resp.status})`,
        resp.status,
        resp.url,
        JSON.stringify(resp.data ?? null).slice(0, 300),
      );
    }
    return { sequence: seq, url: resp.url };
  }

  /** `GET /ephemeral/{sequence}.json`; 404 = not published yet, or expired. */
  entry<T>(sequence: number): Promise<R2z2Response<T>> {
    if (!Number.isSafeInteger(sequence) || sequence <= 0) {
      throw new Error(`invalid sequence ${sequence}`);
    }
    return this.getJson<T>(`/ephemeral/${sequence}.json`);
  }

  /** `GET /history/{YYYYMMDD}.json`: killmail id → hash for one UTC day. */
  historyDay<T>(day: string): Promise<R2z2Response<T>> {
    if (!/^\d{8}$/.test(day)) throw new Error(`invalid day ${day}`);
    return this.getJson<T>(`/history/${day}.json`);
  }

  /** `GET /history/totals.json`: kills per UTC day. */
  historyTotals<T>(): Promise<R2z2Response<T>> {
    return this.getJson<T>("/history/totals.json");
  }

  /** Send one GET with spacing, the 404 quiet period, block handling and retries. */
  async getJson<T>(path: string): Promise<R2z2Response<T>> {
    if (!/^\/[a-z]+\/[A-Za-z0-9._-]+$/.test(path)) {
      throw new Error(`invalid R2Z2 path ${JSON.stringify(path)}`);
    }
    const url = this.baseUrl + path;
    const headers = {
      "Accept": "application/json",
      "User-Agent": this.#userAgent,
    };

    for (let attempt = 0;; attempt++) {
      await this.#waitTurn();
      let resp: { status: number; headers: Headers; text: string };
      try {
        this.#requests++;
        this.#lastRequestAt = this.#now();
        resp = await this.#send(url, headers);
      } catch (err) {
        if (this.#signal?.aborted || attempt >= this.#maxRetries) throw err;
        const backoff = 2000 * 2 ** attempt;
        this.#log(
          "warning",
          "R2Z2 request failed; retrying in {backoffMs} ms",
          {
            url,
            error: err instanceof Error ? err.message : String(err),
            backoffMs: backoff,
          },
        );
        await this.#sleep(backoff, this.#signal);
        continue;
      }

      const text = resp.text;
      if (resp.status === 200) {
        let data: T;
        try {
          data = JSON.parse(text) as T;
        } catch {
          throw new R2z2Error(
            `R2Z2 GET ${path}: HTTP 200 with a body that is not JSON`,
            200,
            url,
            short(text),
          );
        }
        this.#log("debug", "R2Z2 GET {path}: HTTP 200", { path });
        return {
          status: 200,
          data,
          url,
          lastModified: dateHeader(resp.headers, "Last-Modified"),
        };
      }

      if (resp.status === 404) {
        this.#notFound++;
        // Counted from the response's arrival, so a slow 404 still gets 6 s.
        this.#quiet(
          this.#now() + AFTER_404_MS + QUIET_MARGIN_MS,
          `6 s quiet after HTTP 404 from ${path} (zKillboard rule)`,
        );
        this.#log("debug", "R2Z2 GET {path}: HTTP 404", { path });
        return {
          status: 404,
          data: undefined,
          url,
          lastModified: null,
        };
      }

      const retryAfter = retryAfterSeconds(resp.headers, this.#now());
      if (resp.status === 403 || resp.status === 420 || resp.status === 429) {
        const now = this.#now();
        const { blocks, ms } = nextBlock(this.#hold, now, retryAfter);
        const until = now + ms;
        this.#hold = {
          until,
          reason: `HTTP ${resp.status} from GET ${path}: ${short(text, 200)}`,
          kind: "block",
          blocks,
          lastBlockUntil: until,
        };
        this.#log(
          "warning",
          "zKillboard BLOCKED us (HTTP {status}); no requests until {until}",
          {
            status: resp.status,
            path,
            until: new Date(until).toISOString(),
            retryAfter,
            blocks,
            body: short(text),
            hint:
              "check the User-Agent and how often 404s and sequence.json are requested; if it persists ask in zKillboard's Discord R2Z2 channel",
          },
        );
        throw new R2z2HoldError(this.#hold);
      }

      this.#log("warning", "R2Z2 GET {path}: HTTP {status}", {
        path,
        status: resp.status,
        body: short(text),
      });
      if (resp.status >= 500 && retryAfter !== null && retryAfter > 0) {
        // The server named a wait: honour it, and keep it for later runs if it
        // is longer than this run will wait.
        const waitMs = retryAfter * 1000;
        if (waitMs > this.#maxWaitMs || attempt >= this.#maxRetries) {
          this.#quiet(
            this.#now() + waitMs,
            `HTTP ${resp.status} from GET ${path} with Retry-After ${retryAfter} s`,
          );
          throw new R2z2HoldError(this.#hold!);
        }
        await this.#sleep(Math.max(waitMs, 2000 * 2 ** attempt), this.#signal);
        continue;
      }
      if (resp.status >= 500 && attempt < this.#maxRetries) {
        await this.#sleep(2000 * 2 ** attempt, this.#signal);
        continue;
      }
      throw new R2z2Error(
        `R2Z2 GET ${path}: HTTP ${resp.status}: ${short(text, 200)}`,
        resp.status,
        url,
        short(text, 2000),
      );
    }
  }

  /**
   * One request with a time limit covering the response body too, so a
   * stalled connection can't hang the run (and the behavior's lock).
   */
  async #send(
    url: string,
    headers: Record<string, string>,
  ): Promise<{ status: number; headers: Headers; text: string }> {
    const timeout = new AbortController();
    const timer = setTimeout(
      () =>
        timeout.abort(
          new DOMException(
            `request timed out after ${this.#timeoutMs} ms`,
            "TimeoutError",
          ),
        ),
      this.#timeoutMs,
    );
    const signal = this.#signal
      ? AbortSignal.any([this.#signal, timeout.signal])
      : timeout.signal;
    try {
      const resp = await this.#fetch(url, { headers, signal });
      let text: string;
      try {
        text = await resp.text();
      } catch (err) {
        // Only a 200 or a 5xx needs its body; for any other status (404, and
        // above all a block) the status decides, so a failed read must not
        // turn it into a retried network error.
        if (resp.status === 200 || resp.status >= 500) throw err;
        text = "";
      }
      return { status: resp.status, headers: resp.headers, text };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Start or extend a quiet period; never shortens a pause or replaces a block. */
  #quiet(until: number, reason: string): void {
    const h = this.#hold;
    if (h && h.until >= until) return;
    if (h && h.kind === "block" && h.until > this.#now()) return;
    this.#hold = {
      until,
      reason,
      kind: "quiet",
      blocks: h?.blocks ?? 0,
      lastBlockUntil: h?.lastBlockUntil ?? 0,
    };
  }

  /** Wait out a pause (or give up), then keep the minimum spacing. */
  async #waitTurn(): Promise<void> {
    const h = this.#hold;
    const now = this.#now();
    if (h && h.until > now) {
      const wait = h.until - now;
      if (h.kind === "block" || wait > this.#maxWaitMs) {
        throw new R2z2HoldError(h);
      }
      if (wait > AFTER_404_MS + 1000) {
        this.#log("info", "R2Z2 paused; waiting {waitMs} ms ({reason})", {
          waitMs: wait,
          reason: h.reason,
        });
      }
      await this.#sleep(wait, this.#signal);
    }
    const since = this.#now() - this.#lastRequestAt;
    if (since < this.#minIntervalMs) {
      await this.#sleep(this.#minIntervalMs - since, this.#signal);
    }
  }
}
