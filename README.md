# @telecommuting/zkill-r2z2

A swamp behavior for zKillboard's R2Z2 service (`https://r2z2.zkillboard.com`):
the live killmail feed and the per-day history files. Each method stores its
result as versioned swamp data, so workflows and CEL expressions can use it.

- `follow` fetches the kills published since its last run, from a stored cursor,
  and stores them as one batch: ESI killmails with zKillboard's metadata (ISK
  value, points, solo/npc/awox flags, labels).
- `history` lists the killmail ids and hashes zKillboard has for a UTC day;
  `historyTotals` gives the kill count of every day.
- `head` and `entry` read the feed's head pointer and single entries.

No login is needed.

## Installation

```sh
swamp extension pull @telecommuting/zkill-r2z2
```

## Usage

Create a behavior. zKillboard requires a User-Agent that names the app and gives
contact details (an email address or project URL); a blank one is blocked:

```sh
swamp behavior create @telecommuting/zkill-r2z2 r2z2 \
  --global-arg 'userAgent=my-app/1.0 (you@example.com; +https://example.com/my-app)'
```

Then run methods:

```sh
swamp behavior run r2z2 follow                         # new kills since the last run
swamp behavior run r2z2 follow --input maxKills=500
swamp behavior run r2z2 history --input day=2026-12-10
swamp behavior run r2z2 historyTotals
swamp behavior run r2z2 head
swamp behavior run r2z2 entry --input sequence=100961465
```

Read results with CEL, for example in a workflow step:

```yaml
kills: ${{ data.latest("r2z2", "kills").attributes.kills }}
next: ${{ data.latest("r2z2", "cursor").attributes.next }}
```

| Method          | R2Z2 file(s)                                             | Stored as            |
| --------------- | -------------------------------------------------------- | -------------------- |
| `follow`        | `/ephemeral/{sequence}.json` from the cursor until a 404 | `kills`, `cursor`    |
| `head`          | `/ephemeral/sequence.json`, at most every 10 min         | `head`               |
| `entry`         | `/ephemeral/{sequence}.json`                             | `entry-<sequence>`   |
| `history`       | `/history/{YYYYMMDD}.json` (killmail id → hash)          | `history-<YYYYMMDD>` |
| `historyTotals` | `/history/totals.json` (kills per day)                   | `history-totals`     |

`follow` options: `maxKills` (default 200), `maxBacklog` (default 1000),
`minRunIntervalSeconds` (default 120, 60 to 3600) and `start`, where to begin
when no cursor is stored: `head` (default) or a sequence id
(`--input start=100961465`; ignored, with a log line, once a cursor is stored).
It is declared as an `action`, since it moves the cursor; the other methods are
`read`s.

**Consuming batches.** Each `follow` run that fetched kills writes a new version
of `kills`; runs that found nothing write none. swamp keeps 100 versions once
`swamp data gc` runs, so read every version you need before then, not only
`data.latest`. zKillboard can publish a reprocessed kill again under a new
sequence id: deduplicate by `killmail_id`. `entry-<sequence>` and
`history-<YYYYMMDD>` are caches: they expire after 30 days.

## How it works

zKillboard's rules are at https://zkillboard.com/api/docs/. Breaking them gets
your IP blocked, and **the limits are per IP**: everything behind it shares
them. This behavior coordinates only with other `zkill-r2z2` behaviors in the
same swamp repository. Don't run `follow` from an IP where another R2Z2 follower
already runs, and keep the combined request rate well under 15/s.

- **Rate.** Requests of one run are at least `minIntervalMs` apart (default 500
  ms = 2/s, floor 100 ms = 10/s), the first one included. Parallel runs of
  different behaviors add up.
- **After a 404, 6 s of quiet**, counted from when the 404 arrived. `follow`
  stops at the first 404 (the head of the feed) rather than polling, and records
  the quiet period so a run started within 6 s waits it out. Each run that
  reaches the head (or a missing id after an unusable entry) ends with a 404,
  and zKillboard blocks IPs for "excessive 404 responses", so after such a run
  `follow` sends nothing for `minRunIntervalSeconds` (default 120): a run
  started sooner returns at once. Schedule it every few minutes (5 or more).
- **sequence.json rarely.** zKillboard blocks IPs for excessive sequence.json
  requests too. It is requested at most every `headMinIntervalSeconds` (default
  600, minimum 300), failed attempts included, and a newer stored head from any
  `zkill-r2z2` behavior in the repository is reused. `follow` needs it only when
  it starts without a cursor, when the first kill of a run was published more
  than 15 min ago (to check for a backlog), or when the cursor has returned 404
  for 5 min.
- **Blocks.** HTTP 403, 420 and 429 mean zKillboard has blocked the IP.
  zKillboard answers with 429 `{"error": "temporarily_blocked", ...}` and
  `Retry-After: 0` but asks for an hour's pause, so the behavior sends nothing
  for at least an hour (`Retry-After`, in seconds or as a date, if longer),
  doubling for repeated blocks up to 24 h. The hold is stored as `r2z2-hold`,
  recorded before anything else when a run fails, and honoured by every
  `zkill-r2z2` behavior in the repository for the same host; long runs re-read
  it every 100 requests. If other behaviors' holds can't be read, the run fails
  rather than risk ignoring one. If blocks persist, ask in zKillboard's Discord
  R2Z2 channel.
- **No bulk catch-up from the live feed.** If the cursor is more than
  `maxBacklog` sequences behind the head, `follow` skips ahead and records the
  skipped range in the cursor's `skipped` list, with the time of the last kill
  stored before it and when that kill was published (sequence order is upload
  order, so a gap can hold kills older than that one). Only the last 50 gap
  records are kept; `skippedDropped` counts the rest. Fill such gaps from the
  history files. Feed files last at least 24 h.
- **Stuck cursors.** A 404 at the cursor, or right after an unusable entry at
  the cursor, can be transient, so `follow` only notes when it started and
  reports the run as not caught up. If it has lasted 5 minutes while the head is
  well past it (a sequence that was never published), `follow` skips the
  unusable entries, probes the next five ids and skips to the first one that
  exists, or past all six that returned 404; only unusable ids and ids that
  returned 404 are skipped. A cursor far past the head (a wrong `start`) fails
  the run with a message instead.
- **Fail closed on bad data.** An unusable entry is logged, then skipped and
  recorded once a later entry is usable; three in a row stop the run without
  skipping them, since the feed format may have changed. A stored cursor that
  does not parse fails the run instead of starting over at the head.
- **No back-off for repeated failures.** Three unusable entries in a row, a 4xx
  other than 403/404/420/429, or a 200 that is not JSON fail every run at the
  same sequence, one or a few requests a run, until the feed changes or the
  cursor is moved by hand.
- **Partial runs.** If a run is blocked or fails partway, the kills fetched
  before that are stored and the cursor moves past them.
- Each request, response body included, times out after 30 s. 5xx responses,
  network errors and timeouts are retried twice with backoff; a 5xx with a
  `Retry-After` longer than `maxWaitSeconds` becomes a hold instead.
- `history` accepts days from 2007-12-05 to today (UTC) and checks the date
  before sending anything.

Global arguments: `userAgent` (required), `baseUrl`, `minIntervalMs` (default
500), `maxWaitSeconds` (default 60, minimum 10), `headMinIntervalSeconds`
(default 600, minimum 300).

## License

MIT; see LICENSE.
