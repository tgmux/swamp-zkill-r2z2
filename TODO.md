# To do

- `historyRaw`: `/history/raw/{YYYYMMDD}.json` holds every ESI killmail of a UTC
  day (~40 MB decoded, no zkb block). Too large for one swamp data record; it
  would need streaming into a datastore or splitting, and it is the right way to
  fill gaps recorded in the cursor's `skipped` list.
- A workflow that runs `follow` on a schedule and `history` for gap repair.
- A report summarising kills by system, ship type or alliance across stored
  `kills` versions.
- Coordinate with other software behind the same IP (e.g. read an external
  hold), or a "stop at the stored head" mode that never requests past it and so
  causes no 404s, at the cost of up to 10 min latency.
- A 4xx other than 403/404/420/429, or a 200 that is not JSON, fails every run
  at the same sequence with no back-off (one request a run).
- If zKillboard publishes its 404 / sequence.json thresholds, put them in the
  defaults and the README.
