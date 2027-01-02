# agent-usage

Bun + TypeScript, **zero runtime dependencies**. Parses `~/.claude/projects/**/*.jsonl`
into per-message usage rows in SQLite, and serves a dashboard as a per-user service
job — a launchd LaunchAgent on macOS, a systemd user unit on Linux.

Full spec: `docs/` — one page per area (`ingest`, `dashboard`, `session-drilldown`,
`live-sessions`, `live-hooks`, `rate-limits`, `cross-machine`, `api`, `architecture`,
`testing`, `otel-grafana`), indexed by `README.md`. Several are 200-600 lines: **grep
`docs/*.md`, don't read a page whole**. The design documents this was built from were
retired to a private wiki outside this repo on 2026-08-05; nothing here depends
on them.

## Commands

```bash
make test        # typecheck (pinned tsc) + bun test  <- the real gate
make restart     # typecheck-only, restart the dashboard, smoke it
make lint        # shellcheck scripts/+deploy/ and plutil -lint (as CI does)
make logs        # tail the dashboard's logs (log files / journalctl)
make run         # foreground, Ctrl-C to stop
make backup      # VACUUM INTO data/backups/, keeps the newest 3 — run before ANY migration
bun test test/search.test.ts   # single suite
```

`bun test` **transpiles; it does not type-check.** Never treat a green `bun test`
as a green build — use `make test` or `./node_modules/.bin/tsc --noEmit`.

Restart the dashboard with `make restart`, never `pkill` + `bun run` — it runs as a
service job (launchd `com.rune.agent-usage-serve` on macOS, systemd user unit
`agent-usage-serve` on Linux), and a hand-started process is not it. Every service
verb — `install`, `restart`, `start`, `stop`, `status`, `logs` — dispatches on
`uname -s`; a host with neither manager uses `scripts/ensure-serve.sh` instead.

## Layout

- `src/` — flat modules, no framework. `store.ts` (SQLite + migrations), `server.ts`
  (HTTP + HTML), `styles.ts` (the dashboard stylesheet, one static template
  literal), `webclient.ts` (browser entry, bundled to `/app.js`),
  `parse.ts`/`scan.ts`/`transcripts.ts` (ingest), `pricing.ts` (static price table).
- `test/` — `*.test.ts` suites: most `src/` modules have a namesake, but about
  60% of the suites are named for a feature, script or review round instead
  (`r20-p4-fix1b1`, `markers-v35`, `review5-p6`), so grep for a symbol
  rather than guessing a file name. `fixtures/` holds real transcript samples.
- `scripts/` — `*.sh` capture hooks (status line / hooks) + `*.ts` one-shot tools.
- `deploy/` — seven LaunchAgent plists + one systemd user unit, templates with
  `__BUN__`-style placeholders. The serve plist and the unit must stay in step;
  `test/deploy-units.test.ts` enforces it.
- `data/` — **gitignored, live**: `usage.db` is the production database.

This repo reconstructs history from JSONL. The live OTel → Grafana view is a
separate deployment (`netgate-monitoring`); don't add OTel plumbing here.

## Gotchas

- **The stylesheet has no compiler.** The whole sheet is one static template
  literal in `src/styles.ts`, interpolated into `server.ts`'s `<style>` tag.
  `tsc` sees a string, so it cannot see a broken rule. Three guards do what it
  cannot — `test/styles.test.ts` (braces, flat-sheet, indentation-vs-brace-depth,
  selector survival through Bun's CSS parser), `test/stylesheet.test.ts`
  (comment and brace balance), and `test/server.test.ts`'s rule-count
  invariant. **Indent two spaces per nesting level**: that is a load-bearing
  convention, not a style preference — it is the only evidence in the file that
  a `}` sits in the wrong place, since every other check reads the braces
  themselves and a moved brace balances. None of them replace loading the page:
  a dropped semicolon and a misspelled property still pass all three. After
  touching it, load the page and look.
- **`data/usage.db` is production.** `make backup` first; migrations are an ordered,
  gapless `user_version` list in `store.ts` (`pre-schema` phase exists for
  table-absence triggers) — append, never renumber.
- **`messages.host` must stay `mini` / `macpro`.** Migrations that rewrite paths have
  rewritten host labels too and corrupted the per-host counters (2026-07-07).
  Migration 11 (`relabel-mini-host`) is the one MIGRATION allowed to rewrite
  `host`: it relabels the ten `example-mini` rows a configless `ingest` left
  behind, declines past 50 rows (or an un-backfilled FTS index) rather than
  erasing evidence or crashing the serve job, and is the only such migration —
  do not rewrite `host` from a migration anywhere else. Ingest's own upserts
  write `host` on every row and must keep doing so; the rule is about
  RE-writing history, not about the column being read-only. `ingest`/`serve`
  now fall back to `claude-usage.json` when `--config` is absent (`--no-config`
  opts out, `CLAUDE_USAGE_CONFIG` moves the default path), which is what stops
  the next one; the per-host histogram prints at every store open, not only
  when a migration is pending.
- **`make backfill-search` order matters:** `make backup && make backfill-search`,
  immediately after deploying the code that creates the table. Rows written by the
  serve job first take the low rowids and the backfill refuses rather than misorder.
- **CI's required checks run on Ubuntu; the `macOS` job is not required.** It has its own
  workflow (`macos.yml`), reruns the suite and adds `plutil` and the Swift app. A merge
  does not wait for it and a green `ci` run does not include it, so read it as well. When
  no runner came, its annotation says "not acquired by Runner"; for any other red, read
  the annotation and the failing step, if it has one. **The Linux service arm still has
  no CI**: no job starts systemd. What stands in for it is `test/deploy-units.test.ts`,
  which reads the unit **template** as text and compares it to the plist — so it sees
  drift between the two spellings, and nothing about the file `sed` writes or how
  systemd parses it. Anything only a real systemd would catch (that it keeps an empty
  quoted argument, say) is asserted, not measured. When a
  change rests on such a premise, defend it somewhere testable instead: `require-host`
  in the Makefile refuses an empty `SERVE_HOST` before either template renders, which
  is why the bind guarantee does not depend on systemd's parser.
- **Six overview routes answer from a 60 s cache, so a latency you measure twice
  is not the query.** `/api/summary`, `/api/projects`, `/api/sessions`,
  `/api/models`, `/api/agents` and `/api/tags` serve their whole-corpus fold out
  of a per-process TTL cache (`FOLD_CACHE_MS`, `src/routes.ts`); a `?hours=` read
  is deliberately outside it. Measure the STORE method, not the route, or restart
  between arms. Same shape for memory: `serve` alone opens SQLite with a 64 MiB
  page-cache BUDGET (`SERVE_PAGE_CACHE_KIB`, `src/main.ts`) — a ceiling the cache
  grows into, not RSS; the whole process measured ~271 MB RSS (2026-09-06) after an overview
  paint (115 MB with SQLite's default cache) — see `docs/api.md#cached-folds` and
  `docs/architecture.md`.
- `scripts/live-attach.sh` is zsh and is excluded from shellcheck (SC1071). The file
  set is spelled once, in the Makefile's `SHELL_SRC`.
- Rate-limit percentages come **only** from the status-line JSON blob
  (`rate_limits.five_hour` / `.seven_day`), never from transcripts. Account-wide;
  there is no separate Fable-5 bucket. One exception, and it is derived rather
  than reported: `sevenDay.usedPercentageFine` refines that whole-percent integer
  to one decimal by interpolating transcript-derived spend between two of its
  steps (`interpolateGaugePct`, see `docs/rate-limits.md`).
- **The opencode budget card is the one gauge NOT fed by that blob.** `Copilot ·
  monthly` divides list-price spend since the 1st (`usageBetween` over the
  calendar month, scoped to `provider = 'opencode'`) by the configured
  `opencodeMonthlyBudgetUSD` — legal because that subscription meters at the
  same published API rates `src/pricing.ts` folds every row into. It takes the
  **Fable 5 weekly** slot, never the 5-hour or weekly ones: those are the
  account's two real quota windows and reporting them absent is informative,
  where an estimated Claude-model gauge is not. It carries no `projection` (the
  hour-by-hour model is backtested on Claude's weekly window only) and no `pace`
  at all for the first 48 h of a month — a rate measured over a slice with no
  night in it, projected across up to 744 hours, reads `running out` on an
  ordinary morning. See `docs/rate-limits.md#the-copilot-monthly-card`.
- `claude-usage.json` is the real (gitignored) sync config; commit changes to
  `claude-usage.example.json` instead.
- `deploy/local.env` holds this deployment's real addresses (gitignored;
  `deploy/local.env.example` is tracked). The capture installer, the telemetry
  script and `make render-hand-plists` all load it through `deploy/local-env.sh`
  and REFUSE rather than default — there is no address default anywhere else in
  the tree.
- The author's checkouts keep the directory name `claude-usage` (README says
  why), so the paths and rendered project names in tests and docs spell it that
  way: one spelled `agent-usage`, or another repo's artifact renamed, is wrong.
  `test/local-env.test.ts`'s rename guard catches the path shapes and a list of
  known phrases (`BAD_IDIOMS`), not every spelling.
