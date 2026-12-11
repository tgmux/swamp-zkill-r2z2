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

| Method          | R2Z2 file(s)                                             | Stored as                  |
| --------------- | -------------------------------------------------------- | -------------------------- |
| `follow`        | `/ephemeral/{sequence}.json` from the cursor until a 404 | `latest` (kills), `cursor` |
| `head`          | `/ephemeral/sequence.json`, at most every 10 min         | `head`                     |
| `entry`         | `/ephemeral/{sequence}.json`                             | `entry-<sequence>`         |
| `history`       | `/history/{YYYYMMDD}.json` (killmail id → hash)          | `history-<YYYYMMDD>`       |
| `historyTotals` | `/history/totals.json` (kills per day)                   | `history-totals`           |

Every version of `kills` is one `follow` run's batch; swamp keeps the last 100.

## How it works

zKillboard's rules are at https://zkillboard.com/api/docs/. Breaking them gets
your IP blocked, and the limits are per IP: everything behind it shares them.

- **Rate.** Requests are at least `minIntervalMs` apart (default 200 ms, floor
  100 ms = 10/s; zKillboard allows 15/s per IP).
- **After a 404, 6 s of quiet.** `follow` stops at the first 404 (the head of
  the feed) rather than polling, and records the quiet period so a run started
  within 6 s waits it out. Schedule `follow` every minute or a few minutes, not
  in a tight loop: zKillboard also blocks IPs for "excessive 404 responses".
- **sequence.json at most every 10 min** (`headMinIntervalSeconds`). zKillboard
  blocks IPs for excessive sequence.json requests too. A newer stored head, from
  any `zkill-r2z2` behavior in the repository, is reused.
- **Blocks.** HTTP 403, 420 and 429 mean zKillboard has blocked the IP.
  zKillboard answers with 429 `{"error": "temporarily_blocked", ...}` and
  `Retry-After: 0` but asks for an hour's pause, so the behavior sends nothing
  for at least an hour (`Retry-After` if longer), doubling for repeated blocks
  up to 24 h. The hold is stored as `r2z2-hold` and every `zkill-r2z2` behavior
  in the repository honours it. If blocks persist, ask in zKillboard's Discord
  R2Z2 channel.
- **No bulk catch-up from the live feed.** If the cursor is more than
  `maxBacklog` (default 1000) sequences behind the head, `follow` skips ahead
  and records the skipped range in the cursor's `skipped` list. Fill such gaps
  from the history files. Feed files last at least 24 h.
- **Stuck cursors.** If the cursor 404s while the head is well past it (a
  sequence that was never published, or one that expired), `follow` finds the
  next published sequence with a few probes and a binary search, and records the
  skipped range.
- **Partial runs.** If a run is blocked or fails partway, the kills fetched
  before that are stored and the cursor moves past them.
- 5xx responses and network errors are retried twice with backoff.

Global arguments: `userAgent` (required), `baseUrl`, `minIntervalMs`,
`maxWaitSeconds` (default 60), `headMinIntervalSeconds` (default 600).

## License

MIT; see LICENSE.
