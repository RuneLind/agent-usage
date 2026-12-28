# agent-usage

**A fresh clone is `agent-usage`; the author's own checkouts are still
`claude-usage`, the project's earlier name, on purpose.** Claude Code derives a
project's slug from its directory, and four tables key on `project` —
`messages`, `message_text`, `pipeline_event` and `merge_confirm` — with
`message_text` backing an external-content FTS index whose row order is
load-bearing. Renaming an existing checkout would split this tool's own history
into two unrelated projects on its own dashboard. So on those machines the
dashboard's own row reads `claude-usage`, and the hardcoded hook paths keep
working; the paths and project names in the tests and docs spell it that way.

**Desktop panel:** Show Claude Code and Codex quotas in Ubuntu's top panel or
the macOS menu bar. [Install the desktop clients](desktop/README.md).

Track Claude Code and Codex CLI token usage by parsing the local transcripts
under `~/.claude/projects/**/*.jsonl` and rollouts under
`~/.codex/sessions/**/*.jsonl`. A dependency-free Bun +
TypeScript core library turns Claude JSONL into de-duplicated per-message usage
rows and Codex rollouts into native session/turn facts, over a SQLite store,
with an `ingest`/`report`/`serve` CLI and a web dashboard. It also collects
**across machines**: one dashboard host gathers the others' transcripts over
Tailscale (rsync-pull, or push from sources that can't run sshd) and attributes
every row to the machine it came from.

No runtime dependencies, no framework — just Bun and the standard library.

> [!WARNING]
> `data/usage.db` contains verbatim prompt text, model prose, tool inputs and
> tool results from your local Claude Code transcripts. The dashboard serves
> that material over HTTP with no authentication. `serve` binds `127.0.0.1` by
> default; keep it there unless you have deliberately secured access to it. It
> answers only under an IP address, a name with no dot, or a dotted name you
> list in `--host` or the config's `allowedHosts`, so a website cannot point its
> own dotted name at it and read it through your browser
> ([the host check](./docs/dashboard.md#the-host-check)).
>
> `make install-serve` renders `127.0.0.1` into the LaunchAgent (or the systemd
> unit) too, and reaching it from another machine takes saying so —
> `make install-serve SERVE_HOST=127.0.0.1,<this-host's-tailscale-ip>`, or once
> for every re-render in a gitignored `local.mk` next to the Makefile:
> `SERVE_HOST ?= <same list>`. Prefer
> that comma list to `0.0.0.0`: it binds one listener per address, so the
> machines you named reach the dashboard and the rest of your LAN does not.
> `make run` binds `$SERVE_HOST` too, and defaults to loopback the same way.
> `make preview` is the exception that cannot be talked out of loopback: it
> hardcodes `127.0.0.1` and takes only a port (`make preview PREVIEW_PORT=8799`),
> for looking at a page without restarting — or republishing — the installed
> service. `scripts/ensure-serve.sh` binds loopback too; set `CLAUDE_USAGE_HOST`
> there to widen it (`0.0.0.0`, or a comma list naming a Tailscale address).
> Both `make preview` and `make run` still open the checkout's database
> read-write and run the checkout's migrations on it: in the main checkout that
> is production `data/usage.db` (a worktree gets a fresh one). On a branch that
> adds a migration, run `make backup` first.

## Status and scope

This is a personal tool published as-is, not a supported product. The tested and
required runtime is **Bun 1.3.14**; other Bun versions are not supported. There
is no support or compatibility promise, and this project is not affiliated with
or endorsed by Anthropic.

**Platforms.** The core — ingest, report, the dashboard — is portable Bun and
runs anywhere Bun does. The *deployment* is not uniformly portable, so it is
worth being precise about what is covered:

| | macOS | Linux |
|---|---|---|
| `ingest` / `report` / `serve`, the dashboard | yes | yes |
| The dashboard as a managed service (`make install-serve`, `restart`, `start`, `stop`, `status`, `logs`, `uninstall`) | launchd | systemd `--user` |
| `make lint`'s `plutil` half | yes | skipped, with a note (`LINT_STRICT=1` refuses) |
| The `sync` CLI verb itself | yes | yes (portable — it shells out to `rsync`) |
| The **sync / push / push-work / push-opencode / reap / confirm-export jobs** (the six non-serve plists: `make install-confirm-export` installs confirm-export, the rest go in by hand) | yes | **no** — macOS-only by choice, no unit counterpart |
| CI | every push | shellcheck only |

Two caveats that matter more than the table. **CI runs the test suite on macOS
only**, so the systemd arm is not continuously tested — `reap-sessions.sh` uses
BSD `stat -f` and `ps -o lstart=`.
What stands in for CI is `test/deploy-units.test.ts`, and it is worth being
exact about what that does: it reads the unit **template** as text and compares
it to the plist, so it catches drift between the two spellings and a missing
flag — but nothing about the file `sed` actually writes, and nothing about how
systemd then parses it. The arm was exercised end to end once, by hand, on
Debian with a real `systemd --user` manager; that is a point-in-time check, not
a standing guarantee. And the multi-machine *jobs* remain
macOS-only deliberately: they are plists for this deployment's two Macs, and
inventing Linux spellings for jobs nobody runs there would be guessing. The `sync` verb they wrap is portable; only its scheduling is not.

A host with **neither** launchd nor systemd — a container, WSL1, a minimal
image — installs nothing and is still fine: run `make run`, or start the
dashboard from a Claude Code `SessionStart` hook with `scripts/ensure-serve.sh`.
The service targets say so rather than failing on a missing binary.

## Quick start

**Before installing anything on a second machine**, copy
`deploy/local.env.example` to `deploy/local.env` (gitignored) and fill in this
deployment's real addresses. The capture installer and the telemetry script
REFUSE to run without it rather than fall back to a default: a default address
that is wrong is a heartbeat aimed at a stranger's tailnet that reports success.
See [docs/cross-machine.md](./docs/cross-machine.md).

```bash
bun install                        # dev types only (no runtime deps)

bun run src/main.ts ingest         # scan every configured root into the configured DB
bun run src/main.ts report         # per-project and per-day totals
bun run src/main.ts serve          # dashboard on http://localhost:8787
```

All three fall back to `claude-usage.json` beside the checkout when `--config`
is absent, so in a **deployed** checkout `ingest` scans every root that file
names (local *and* each remote mirror) and writes to the `db` it names — not
`~/.claude/projects` into a cwd-relative `data/usage.db`. In a checkout with no
`claude-usage.json` (every fresh clone and worktree — the file is gitignored)
they are configless: `~/.claude/projects` into `data/usage.db`, rows labelled
with this machine's hostname. `--no-config` asks for that on purpose,
`CLAUDE_USAGE_CONFIG=<path>` points the fallback somewhere else, and `sync`
refuses to run without a config at all. See `docs/ingest.md`.

Day to day the Makefile is the interface:

```bash
make test        # typecheck (pinned tsc) + bun test  <- the real gate
make restart     # restart the dashboard service and smoke it
make lint        # shellcheck scripts/ + deploy/, plutil -lint
make logs        # tail the dashboard's logs (log files / journalctl)
make backup      # VACUUM INTO data/backups/, keeps the newest 3 — run before ANY migration
```

Every service verb dispatches on `uname -s`, so `make restart` is the answer to
"I pulled, put the new code in" on either platform and the difference stays
inside the Makefile.

`bun test` transpiles but does **not** type-check; `make test` is the gate.
Restart the dashboard with `make restart`, never `pkill` + `bun run` — it runs
as a managed job (`com.rune.agent-usage-serve` under launchd,
`agent-usage-serve` under systemd), and a hand-started process is not it.

## What it does

- **Recursive scan** of `~/.claude/projects` — ~78% of transcripts are subagent
  files nested under `<session>/subagents/…`, so a single-level scan massively
  undercounts.
- **Per-message extraction** with the `cache_creation` 5m/1h split, **dedup** on
  `(message.id, requestId)` (latest occurrence wins), and **cost** from a static
  pricing table with an explicit unknown-model bucket — unpriced tokens are
  surfaced, never silently $0. A model version the table does not list counts
  as unknown ([what to do then](docs/ingest.md#model-prices-and-new-versions)).
- **Project attribution by `cwd`**, normalized to the nearest repo root, not the
  lossy dash-encoded directory name.
- **Incremental** rescans via persisted per-file cursors (offset + size + mtime).
- **Codex-native cumulative accounting**: rollout `token_count` snapshots are
  differenced component by component, repeats add nothing, and a counter
  decrease opens a new non-negative epoch without rebilling components that
  remained monotonic. Native session/turn ancestry and
  input, cached-input, cache-write, output and reasoning-output facts remain
  separate in SQLite; no prompt or reasoning text is copied by this adapter.
  These native facts do not enter the Claude message aggregates yet. The
  `messages` rollup views are now split for it: `day_totals` / `project_totals`
  are Claude-scoped, with `day_totals_all` / `project_totals_all` beside them
  carrying `provider` as an extra grouping column.
- **Subagent, skill and MCP attribution**: every row carries the agent it ran
  as, the skill/slash-command span it was part of, and the MCP servers it hit.
- **A dashboard** over the same DB: projects tree, session drill-down and agent
  sheet, live sessions across machines, realtime 5h/weekly limit gauges, ⌘K
  full-text search over transcript text.
- **Local Codex five-hour and weekly gauges** sourced from the exact
  quota snapshots Codex CLI persists under `~/.codex/sessions`, with
  the latest session's token breakdown shown as context rather than cost — and
  a switch in the limits panel's head for readers who are not on Codex.

Reproduces `ccusage`'s per-day totals to the token on every settled day — see
[Validation against ccusage](./docs/ingest.md#validation-against-ccusage).

## Documentation

The detail lives under [`docs/`](./docs); this README is the map.

| Page | What's in it |
|---|---|
| [docs/ingest.md](./docs/ingest.md) | The pipeline: what the scanner extracts, `ingest`/`report`, backups, searchable transcript text (FTS5), shipping-pipeline markers (`pipeline_event` / `review_run`) and the ledger derived from them (`report --pipeline`), ccusage validation |
| [docs/dashboard.md](./docs/dashboard.md) | `serve`, the SessionStart auto-starter, views, project grouping, ⌘K search, project page, charts |
| [docs/session-drilldown.md](./docs/session-drilldown.md) | Session detail page, prompts panel (with per-prompt copy), the **Handoff prompt** panel, the waterfall, and the subagent **agent sheet** (Story / Log layouts, ribbon, effort reads) |
| [docs/live-sessions.md](./docs/live-sessions.md) | The LIVE panel: hook-event signal, working/idle state machine, money rail, subagent tree, needs-attention |
| [docs/live-hooks.md](./docs/live-hooks.md) | **Setting the live panel up** — the ordered per-machine checklist, the capture hooks, `notifyCommand` forwarding, **what the event carries** (the inbound field contract), the pid reaper |
| [docs/rate-limits.md](./docs/rate-limits.md) | 5-hour / weekly / Fable-5 gauges, estimated limits, pacing, burn-up chart, out-of-band resets |
| [docs/cross-machine.md](./docs/cross-machine.md) | Collecting from other machines: `claude-usage.json`, rsync pull and push mode, per-host attribution, launchd/systemd job layout |
| [docs/api.md](./docs/api.md) | The JSON API — every route, its envelope, and the privacy note |
| [docs/architecture.md](./docs/architecture.md) | File-by-file table: what each `src/`, `scripts/` and `deploy/` file is for |
| [docs/testing.md](./docs/testing.md) | `make test`, the suite's shape, CI, the gates around a restart, and **what `make test` cannot reach** — the rendered page, measured by `scripts/measure-live-row.ts` |
| [docs/pipeline-markers-changelog.md](./docs/pipeline-markers-changelog.md) | What each `PIPELINE_MARKERS_VERSION` bump changed (v2 onward) |
| [docs/wiki-stamp.md](./docs/wiki-stamp.md) | **Wiki-page provenance**: the `sessions` frontmatter contract, the Claude Code `PostToolUse` hook and the opencode plugin that write it, the shared CLI and its lock |
| [docs/otel-grafana.md](./docs/otel-grafana.md) | The companion live-metrics setup: Claude Code's own OpenTelemetry export → Grafana |
| [docs/frozen-ratelimit-blobs.md](./docs/frozen-ratelimit-blobs.md) | Incident note (2026-07-07): why the weekly gauge flapped, and the fix |

## Layout

- `src/` — flat modules, no framework. `store.ts` (SQLite + migrations),
  `server.ts` (HTTP + HTML), `styles.ts` (the dashboard stylesheet, one static
  template literal interpolated into `server.ts`'s `<style>` tag),
  `webclient.ts` (browser entry, bundled to `/app.js`),
  `parse.ts`/`scan.ts`/`transcripts.ts` (Claude ingest),
  `codex-ingest.ts` (Codex rollout ingest),
  `opencode-ingest.ts` (read-only reader for opencode's own SQLite store) and
  `opencode-scan.ts` (the pass that writes what it reads),
  `pricing.ts` (static price table — **edit prices here**).
- `test/` — `*.test.ts` suites: most `src/` modules have a namesake, but about
  60% of the suites are named for a feature, script or review round instead
  (`r20-p4-fix1b1`, `markers-v35`, `review5-p6`), so grep for a symbol
  rather than guessing a file name. `fixtures/` holds real transcript samples.
- `scripts/` — `*.sh` capture hooks (status line / hook events) + `*.ts` one-shot tools.
- `deploy/` — seven LaunchAgent plists + one systemd user unit, templates with
  `__BUN__`-style placeholders. The serve plist and the unit describe one
  service and must stay in step; `test/deploy-units.test.ts` enforces that.
  Per-host instructions: [`deploy/README.md`](./deploy/README.md).
- `data/` — **gitignored, live**: `usage.db` is the production database.

Full file-by-file table: [docs/architecture.md](./docs/architecture.md).
