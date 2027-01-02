# Ingest: transcripts → SQLite

> Part of the [agent-usage docs](../README.md#documentation). What reads the
> result: [dashboard](./dashboard.md), [JSON API](./api.md).

## What it does

- **Recursive scan** of `~/.claude/projects` (`**/*.jsonl`). ~78% of transcripts
  are subagent files nested under `<session>/subagents/…` — a single-level scan
  massively undercounts.
- **Per-message extraction**: timestamp, model, and the `usage` block, with
  `cache_creation` split into its `ephemeral_5m_input_tokens` /
  `ephemeral_1h_input_tokens` sub-fields (priced differently).
- **Project attribution by `cwd`**, not the lossy dash-encoded directory name.
  `cwd` is normalized before grouping: `/.claude/worktrees/<agent-id>` suffixes
  are stripped and subdirectory cwds are mapped to the nearest ancestor project
  root (a directory containing `.git`, by default). Falls back to the directory
  name only when `cwd` is absent.
- **`api-request*` lines are skipped unparsed** (`parseEntry` returns null for
  them). Claude Code 2.1.300+ writes `api-request`, `api-request-blob` and
  `api-request-shape` lines; a blob replays whole request messages, and before
  the skip the Jira-key and skill-span extractors read those as new turns.
  `make backup && make rederive-api-request ARGS=--dry-run` (then without
  `ARGS`) removes the rows that read left behind.
- **Dedup** of the repeated streaming writes of the same `(message.id,
  requestId)` pair. **Policy: latest occurrence wins** (see the deviation note
  below).
- **Cost** from a static, single-file pricing table (`src/pricing.ts`) keyed to
  the model ids in the data, with prefix matching ([the
  rule](#model-prices-and-new-versions)), an explicit
  **unknown-model bucket** (unpriced tokens are surfaced, never silently $0),
  `<synthetic>` entries skipped, 5m cache writes at 1.25× and 1h at 2× base
  input, cache reads at 0.1× unless the entry sets its own `cacheRead` rate
  (opus 5.5 and 5.6: $0.20, sonnet 5.5 and 5.6: $0.10, both 0.05×; fable 5.1:
  $0.25, 0.025×).
  Fable 5.2 (`claude-fable-5-2`) is priced at a
  **quota-equivalent** Fable 5 rate ($10 / $50), not its list price: the quota
  meters it at about Fable 5 rates, so the Fable gauge's `fableWeeklyBudgetUSD`
  stays in one unit, and dollar views overstate Fable 5.2 against list by about
  2.2× (2.19× on the review's 6,853 rows; the ratio drifts with the cache mix).
  `claude-mythos-5-2` is priced the same for consistency with `claude-mythos-5`;
  no Mythos 5.2 row has been seen, so its metering is unmeasured.
  Fable 5.1 (`claude-fable-5-1`) is at its list price: Fable 5's rates, with
  cache reads at $0.25 (0.025×). So the Fable calibration history shows its
  weeks (September 2026) with the new spend beside a budget and readings in the
  old price, and if it were used again the Fable gauge would read about half of
  the true figure.
- **Incremental** rescans: per-file offset + size + mtime. If a file shrank
  below its stored offset or its mtime regressed (rsync writes via temp+rename),
  it is re-read from 0 — dedup makes that idempotent.
- **Subagent-type attribution**: every subagent transcript row carries its
  `agent_id` (from the `subagents/agent-<id>.jsonl` path or the line's own
  `agentId`), and the scanner separately collects `agentId → subagent_type`
  links from the parent transcripts (the Agent/Task `tool_use` carries the
  type, its tool_result's `toolUseResult.agentId` the id; merged on the
  tool_use id). The join happens at query time, so a link that is ingested
  after its subagent rows still attributes them. Rows with no resolvable link
  land in an explicit `(unknown agent)` bucket (mostly Workflow-spawned
  agents, which are launched by a script rather than an Agent tool call).
  Upgrading an existing DB auto-migrates: subagent rows are backfilled from
  their paths, and main-transcript cursors are reset once so the next ingest
  re-reads them to extract the links (idempotent, but that first ingest takes
  a minute or two — run it before restarting `serve`). If an old-code ingest
  runs in between and burns the reset cursors without collecting links,
  recover with `ingest --relink`, which clears the main-transcript cursors
  again and re-reads. `--relink` needs a config (see "The config floor" below):
  the re-read rewrites `messages.host` on every row it touches, so it will not
  run without the `knownHosts` allow-list a config supplies.
- **Skill & MCP tagging**: every usage row is tagged with the **skill turns**
  it was part of (a `Skill` tool_use or a typed `<command-name>` slash command
  opens a span; the next real user turn closes it — tool-result lines don't)
  and the **MCP servers** its own `mcp__<server>__<tool>` calls hit. Open
  spans are persisted with the file cursor, so a turn that stretches across
  the 1-minute incremental ingests keeps tagging. Subagents launched inside a
  span inherit its skill via the agent link, so `/code-review`'s reviewer
  agents count toward `/code-review`. These are **overlapping slices** — a
  row can carry several tags — so unlike agent types they do not sum to the
  grand total. Attribution is a turn-shaped heuristic, the same one the
  built-in `/usage` insights use, not an exact meter.

### Codex rollout accounting

The same `ingest`, `serve`, and `sync` paths also scan
`~/.codex/sessions/**/*.jsonl` (override the local path with `codexRoot` in
`claude-usage.json`). A rollout is identified by the **first**
`session_meta.payload.id`; observed subagent rollouts may later embed a second
parent/CLI `session_meta`, which does not replace the file owner.

Codex `event_msg.payload.type = token_count` rows are cumulative snapshots.
They are never summed. While a `task_started` event makes its explicit
`payload.turn_id` active, each accepted snapshot is compared with the preceding
cumulative baseline. An identical snapshot contributes nothing. If any
component decreases, a session-level epoch begins: each decreased component
contributes its new value as the first value of that component's new epoch,
while unchanged/increasing components contribute `max(0, current - previous)`.
The baseline then advances to the whole new snapshot, so no component is
negative and monotonic components are not billed again. A snapshot without an
active explicit turn still advances that baseline but is not attributed to a
turn. `last_token_usage` is not used: the cumulative delta path is deterministic
for completed, aborted, and incomplete turns and does not infer lifecycle safety.

Observed subagent rollouts declare `payload.subagent_history_start_ordinal` on
their owning `session_meta`. Entries before that explicit ordinal are embedded
parent CLI history and do not create child lifecycle/accounting rows or advance
the child's baseline. Parsing starts at the boundary; rollouts without the
field conservatively retain ordinary whole-file behavior. Ancestry is never
inferred from file paths.

`codex_sessions` stores timestamp/cwd/git/provider metadata plus native
ancestry (`parent_thread_id`, depth, agent path and nickname) directly from the
rollout—there is no filename/path parent heuristic. `codex_turns` stores the
turn lifecycle, raw model id, context window, reasoning effort, reset epoch and
five separate counters: input, cached input, cache-write input, output, and
reasoning output. Cached input is a subset of input and reasoning output a
subset of output in observed rollouts. PR1 keeps every Codex fact native-only:
it does not project turns into `messages`, so existing unfiltered store, API,
report, and dashboard aggregates remain Claude-only and unchanged. PR2 will
add provider-aware shared aggregates without double-counting subset counters.

Pricing is deliberately absent until a versioned Codex price source is added:
`cost_usd` and `pricing_version` are NULL and unknown raw model ids are retained.
They are unpriced, not assigned a zero-dollar price.

### Model prices and new versions

A model id gets the price of the longest key in `src/pricing.ts` that it equals
or that it starts with, up to a `-` or `[`. A release date, `[1m]` or `-fast`
after the key is ignored, so `claude-opus-5-6-20261220[1m]` uses
`claude-opus-5-6`. If a further version number (`-` and one or two digits)
follows the key, the id is a version the table does not list. It does **not**
get the older model's price: with no `claude-opus-5-7` key, `claude-opus-5-7`
is unknown even though `claude-opus-5` is listed. The rule is the same for every
vendor's ids.

**When a new version turns up**, the overview shows a warning above the tabs:
`⚠ Unknown-model bucket: … unpriced tokens (claude-opus-5-7). These are counted
at $0 — add pricing to include them.` Model lists mark it `(unpriced)`, and
`bun run src/main.ts report` prints it under "Unknown-model buckets". The report
covers Claude models only, and the warning only the provider the overview is
showing, so a new opencode model is seen with opencode selected there. The tokens of an unknown model are counted in
full, but every dollar figure that includes it is too low until it has a price:
sessions, projects, plans, the week and month totals, the Fable gauge and the
opencode budget. Those figures carry no mark of their own, so the warning on the
overview is the one to watch for. To add the model:

1. Look the model up on [Anthropic's pricing
   page](https://platform.claude.com/docs/en/about-claude/pricing), footnotes
   included. A new Fable version is the exception: the Fable gauge's budget is in
   Fable 5 dollars, so price it by what the quota charges, as the comment on
   `claude-fable-5-2` in `src/pricing.ts` does, not at list price.
2. Add a key to `PRICING` in `src/pricing.ts` with the dashes the id uses. Set
   `cacheRead` when the page's cache-hit price is not 0.1× the input price.
3. Raise `PRICE_REV` in `src/metrics.ts`: the new price changes rows already
   ingested ([why](./otel-grafana.md#the-dashboards-own-metrics)). Change the
   revision `test/metrics.test.ts` expects too, and run `make test`.
4. `make restart`. Costs are computed when read, so past rows are re-priced and
   no re-ingest is needed.

The [weekly gauge](./rate-limits.md) records what had been spent at each
percentage, in the prices of that moment, so any price change to rows of the
current week puts its decimal off until the next whole percent is recorded.
After a cut, the gauge shows a whole percent. After a rise, which is what
pricing an unknown model is, it shows a decimal that is up to 0.9 too high. To
avoid both, deploy the change just after a weekly reset. That is not enough for
a change to a Fable price: the Fable budget is in dollars too and carries over
from week to week, so check its calibration as well.

### opencode reader

`src/opencode-ingest.ts` reads opencode's own SQLite store and returns
`UsageRow[]` with `provider: "opencode"`; `src/opencode-scan.ts` writes them.
The **third ingest source**, alongside the Claude transcript roots and the Codex
rollout root, and the only one that is off by default: it runs only where
`claude-usage.json` names an `opencodeDb`. There is deliberately **no default
path** — an absent key means this machine ingests no opencode usage at all.

The database lives on the machine that ran opencode, so `host` is a parameter
rather than something derived from a remote root, and the `.git` project-root
predicate is the real filesystem.

It used to be **machine-local by ruling** — never synced, and the dashboard
host never growing a row with `provider <> 'claude'`. RULING RETRACTED (PR:
session provenance, 2026-09-15): a `.backup` snapshot of the opencode database
IS now pushed to the dashboard host by `deploy/com.rune.agent-usage-push-opencode.plist`, and `config.opencodeDb`'s object form `{ path, host }` is
what files its rows under the machine that RAN opencode rather than the one
ingesting them. The label therefore comes from `opencodeSource(cfg)`, which
answers `opencodeHostLabel` for the bare-string spelling and the config's own
`host` for the object one; see `docs/cross-machine.md`.

#### opencode 2.x databases

opencode 2.x migrates `opencode.db` in place: it imports the history into
`session_v2` / `session_message` / `session_part` once (keeping the v1 message
ids) and never writes `session` / `message` / `part` again; a database 2.x
creates has no v1 tables at all. `src/opencode-v2.ts` detects which tables
exist and every opencode reader (usage, touches, pipeline, drill-down) reads
both: **the frozen v1 tables stay the source for every id they hold**, so a
migrated database yields the rows it yielded before, and the v2 tables add
only the sessions and messages v1 lacks. Each v2 message and part is
translated into the v1 blob it stands in for — `model.id` → `modelID`,
`tokens` given the `total` that marks reasoning as outside `output`, the
session's `directory` as `path.cwd` and as `path.root` when the session's
`project` is a git one (class A of `opencodeProjectKey`), or `path.root = "/"`
when its `project.vcs` is NULL (class B — 2.x files a non-repository directory
as a vcs-NULL project where 1.x wrote `/`, so one directory keys alike on both
paths), a text part's `time.end` from its message's `time.completed` and
none while that is absent (an unfinished message's prose mints no gate line), `shell`/`subagent`/`patch` →
`bash`/`task`/`apply_patch`, `input.path` and `metadata.files[].file`
resolved against the session directory into `filePath`, and
`metadata.files[].status` (`added`/`modified`/`deleted`) as v1's `type`, so a
deleted file is no touch. A code-mode `execute` part is followed by one part
per call in its `metadata.toolCalls` (`{tool, status, input}`, no output of
their own: each takes the `execute`'s time and combined output), so a merge,
gate line or file write made inside `execute` is read like a top-level call,
and the drill-down shows the `execute` step followed by its calls. The watermark
is the larger `MAX(time_updated)` of `message` and `session_message`. A
database with neither complete table set (`session` + `message`, or
`session_v2` + `session_message` + `session_part`) is refused with `not an
opencode database`, so a wrong `opencodeDb` path skips the pass with a warning instead of reading 0 rows
and advancing the watermark. A v2
subagent runs in the background, so a review run's report is the
`<background-result>` synthetic message the launching session received.


#### Which host an opencode row is filed under

`main.ts`'s **`opencodeHostLabel(cfg)`**, and it is deliberately *not*
`cfg.localHost`:

1. this machine's `shortHostname()` resolved through **`hostAliases`**
   (`example-laptop` -> `macpro`), when that label is one the config knows;
2. otherwise the raw `shortHostname()`, when *it* is one the config knows;
3. otherwise `cfg.localHost` — a single-machine deployment, where `localHost`
   *is* this machine.

Configless, the raw hostname stands. `localHost` is the label of the machine
that **serves** the dashboard, and on a producer host that is a different
machine: filing opencode rows under it puts every one of them on a host that has
never run opencode — the `messages.host` corruption class the 2026-07-07
incident is named for, invisible in every total. The label is storable because
the store's guard accepts `[localHost, ...remotes[].host]`, so a remote's own
label passes.

**The two providers can differ on one host, and on this checkout they do.**
Claude rows take their label from the *root* they were scanned under
(`localHost` for the local root), while opencode rows take the label above. On a
producer host running with the deployed config that is `mini` for Claude and
`macpro` for opencode — and `hostAliases` does **not** merge them anywhere but
the live panel (`/api/heartbeat`, `/api/live`), so every per-host counter shows
them apart. The local Claude rows already in this checkout's database carry the
raw `example-laptop` from configless runs, a third label again. None of that is
ambiguity about *which machine* — all three name this one — and the host guard
still admits only the configured labels on any run that carries a config.

- **Access.** Opened read-only through `openOpencodeDb`, which passes a
  plain path with `readonly: true`. A `file:…?mode=ro` URI is not an option:
  bun's Linux SQLite does not read a filename as a URI. Both queries run in one deferred
  transaction so the rows and the watermark share a snapshot, and the transaction
  is closed with `ROLLBACK` (equivalent for a read, and it cannot mask an error
  raised inside).
  On macOS a read-only open of a WAL database **needs its `-wal`/`-shm` sidecars**: without
  them SQLite fails with a bare `unable to open database file`, so the helper
  rethrows with the path and that reason. Deciding what an ingest should *do*
  about it — retry, skip the tick, fall back to `immutable=1` — is the wiring
  PR's, along with the read cadence.
- **Rows.** A message becomes a row when it is `role: "assistant"` **and** its
  `data` blob is valid JSON **and** it carries a top-level `modelID`. The three
  dropped classes, measured 2026-08-31 over 6191 messages:
  - **468 `role: "user"` rows.** Prompts, not billable events: none carries a
    `modelID` or a `tokens` block, and `messages.model` is NOT NULL. (10 of the
    468 *do* carry a `path`, so "user rows have no `path`" would be wrong — the
    role filter is what excludes them, not an absent field.)
  - **Malformed blobs.** `json_extract` **raises** "malformed JSON" rather than
    returning NULL, so the role filter is written as
    `json_extract(CASE WHEN json_valid(data) THEN data ELSE '{}' END, '$.role')`.
    Without that, a single truncated blob aborts every read, forever. None exist
    today (0 of 6191), which is exactly why the guard needs a fixture row.
  - **Assistant rows with no `modelID`.** None today; skipped rather than stored
    under a placeholder model.
  A row is also skipped when neither `data.time.created` nor the `time_created`
  column is a finite millisecond inside 2000–2100. `new Date(1e21).toISOString()`
  throws, so an unguarded out-of-range value would abort the read.
- **Cursor.** `MAX(message.time_updated)`, passed in and returned by the reader;
  persisting it is the wiring PR's job. It is applied with a **one-hour backwards
  overlap** (`OPENCODE_WATERMARK_OVERLAP_MS`), because `time_updated` is a
  *content* timestamp and not a commit clock: for 5532 of 5723 assistant rows it
  equals the blob's `time.completed` within 1 ms, and 189 of the remaining 191
  carry one bulk migration stamp shared by 257 rows (the last two are on no shared
  stamp at all; they sit 2 ms past their own `time.completed`). So a row can
  arrive already at or behind the watermark — on a tie, or committed after a
  snapshot another session's row had already advanced past. Re-emission is free
  (the upsert dedups on `(message_id, request_id)`) and cheap: a caught-up read
  re-emits 10 of 5723 rows. The subtraction is **not clamped at 0**: clamped, a
  full read asks `time_updated > 0` and permanently drops any row stamped 0 — a
  value the NOT NULL integer column permits — while a negative cursor compares
  exactly as a positive one does.
- **Model ids** are dot-normalized (`claude-opus-4.8` → `claude-opus-4-8`)
  because `PRICING` is keyed dash-only and `priceForModel` matches by prefix —
  unnormalized, 1200 real Opus messages price as `<unknown>`. Applied to every
  id; non-Claude ids stay unpriced either way.
- **Session id is the ROOT session** (walk `session.parent_id`), with the child's
  own id as `agent_id`: an opencode subagent is a separate `session` row where a
  Claude subagent shares its parent's session id. Consequence: the session list
  shows one row per root, not per opencode session.
- **A fork's copies are skipped** (`isForkCopy`). opencode forks a session by
  copying its messages under new ids with `time.created` kept, so a message
  created strictly before its own session is a copy whose tokens the original
  already counted. The rule is the pipeline's (see
  [opencode merges](#opencode-merges-markers-v23)) and holds for `message` and
  `session_message`. The reader returns the copies as `forkCopies`; the ingest
  ignores them. **It does not look for the original**: if opencode deleted the
  original session before any ingest read it, the copy is the only record of
  that spend and it is not counted (0 such cases on 2026-12-23). Rows stored before the rule are removed by the script under
  [Fork copies](#fork-copies).
- **`source_file` is the absolute opencode.db path.** `assertStorableKey` demands
  an absolute key on any store carrying a path base, and — since the config
  floor — a key that sits under one of the directories the run is actually
  reading. The opencode database contributes its own directory to that set, for
  exactly this reason. A relative marker would make the wiring PR's upsert throw.
  The db path is both storable and true — it is the file the row came from. It is not a JSONL transcript and nothing can re-read
  it as one; that is correct, because opencode has no per-session transcript file
  to point at.
- **Project.** Two classes, split on `path.root === "/"` (opencode's "no project
  detected" spelling), never on whether a directory looks like a repository:
  - `path.root` absolute and not `/` → `normalizeProject` **with its natural
    fallback**, exactly as a Claude `cwd` is keyed. A session in a genuine
    non-repository directory therefore keys as that directory, the same key
    production already uses for it. Being stricter here would diverge: production's
    Claude rows carry 61 project keys that are not git roots, over 6095 rows.
  - `path.root === "/"` → the session's own `directory`, but only when a real
    project root is found at or above it; otherwise the sentinel
    `opencode:unattributed` (`OPENCODE_UNATTRIBUTED_PROJECT`). The natural fallback
    is withheld *here* because it is how the home directory would manufacture a
    project for a session opencode itself could not attribute. 69 such rows today
    → 66 sentinel, 3 a real repository.

  Both classes then pass through one guard, which is what actually keeps the
  promise that no row is keyed `/`, `""` or the ingesting user's home directory
  (`os.homedir()`): class A's natural fallback reaches `$HOME` too, whenever
  `path.root` *is* the home directory. A **sub**directory of `$HOME` still keys as
  itself — that is production parity, not a hole.
- **Token mapping.** `input`, `cache.read` and `cache.write` (as 5-minute
  writes) map one to one. `output` is `tokens.output + tokens.reasoning` when
  the blob carries a numeric `tokens.total` (that shape reports reasoning
  apart from output, and the vendor bills it as output); a blob without `total`
  is the older AI-SDK shape whose output already includes reasoning, so it maps
  as is.
- **Cost parity.** `costForTokens` reproduces opencode's own per-message cost
  for every model it has a price for: for 2026-09, opus-5 and opus-5.5 match to
  the cent, and gpt-6-astra reads $99.34 against opencode's $99.33. opencode
  takes `cost` from Copilot's metered `totalNanoAiu` when Copilot reports it and
  from its model catalog otherwise, and the stored message does not say which.
  The Anthropic models match the catalog exactly. gpt-6-astra does not: it
  matches Copilot's published $12.50 cache-write rate on uncached input, which
  `src/pricing.ts` folds into `input`. Messages opencode reports as free (a
  zero-cost provider) still price at list rate here.
- **Titles.** Root-session titles are written through
  `upsertOpencodeSessionMeta`, an `ON CONFLICT(session_id) DO UPDATE` variant —
  **latest wins**, where the Claude path's `upsertSessionMeta` fills a NULL
  title only and first-seen wins. Two separate statements, because the
  rules genuinely differ: a Claude title comes from a session's first prompt
  (typed or peer) and never changes, while opencode's is model-written and rewritten as
  the conversation develops. Only **root** sessions get a row — a child session's
  spend is filed under its root, so it is not a session on this dashboard.
  `created_at` is written once and never rewritten.

  **Read whole on every pass that opens the database, decoupled from the row
  watermark** (an [unchanged database](#the-opencode-write-pass) is not opened). A
  title edit does not bump `message.time_updated`, so the cursor cannot see one:
  titles scoped to the rows a pass emitted would make "latest wins" mean "latest
  wins inside the one-hour overlap window", and a session retitled after its
  last message would stay frozen forever. The reader therefore returns *every*
  root session's title from the `session` table (200 rows, 78 of them roots on
  the live database, measured 2026-08-31 — and the table is already loaded for
  the parent walk, so the cost is nil).

  The writer splits on whether the pass has a `created_at` to offer: a session
  with rows in this pass gets the upsert, a session without gets an `UPDATE`
  that touches nothing if this dashboard holds no message for it. Inventing a
  `created_at` would put an undated session on the list. Both writes carry a
  `WHERE title IS NOT` guard, so the pass's reported title count is titles that
  **moved**, and an unchanged corpus writes none.

  `session_meta` is shared with the Claude side and carries no provider column;
  what keeps a `ses_…` write off a Claude row is the **id spaces**, enumerated
  in `upsertOpencodeSessionMeta`: measured 2026-08-31, all 200 opencode session
  ids are `ses_` + 26 mixed-case alphanumerics (30 chars) and all 19,705 Claude
  session ids are 36-char lower-case UUIDs, with an empty intersection.

### The opencode write pass

`ingestOpencode(store, dbPath, { host })` is the whole wiring:

1. read the stored cursor (`store.opencodeWatermark(dbPath)`), pass it as
   `sinceTimeUpdated`;
2. `store.upsert` every returned row — `provider` is now a bind rather than a
   hardcoded `'claude'`;
3. write the root-session titles;
4. store the returned watermark, **last**.

- **The watermark lives in its own table**, `opencode_ingest_state(db_path
  PRIMARY KEY, watermark, v2_aware)`, added by migration 10 — one row per source
  database, keyed by its absolute path. Migration 20 added `v2_aware` (0 on every
  existing row): a watermark a v1-only reader stored was advanced by `message`
  writes while nothing read `session_message`, so a row with `v2_aware = 0` has
  the v2 tables read from 0 once, and every watermark written since sets it to 1. Not a `cursors` row: two migrations
  `DELETE FROM cursors` wholesale and `resetNonSubagentCursors` (reachable any
  time through `ingest --relink`) would take it with them without mentioning it.
  Losing the row is safe — it means a full re-read, and the upsert dedups on
  `(message_id, request_id)` — so the cost is time, not correctness. That is also
  what makes a bulk history rewrite upstream survivable: 189 rows in the live
  database carry a single migration stamp, and no finite overlap window covers
  that; a full re-read absorbs it.
- **Written after the rows, never before.** A crash in between leaves the old
  watermark and re-reads a window already stored; the reverse order would skip
  what the crash interrupted, permanently.
- **A source-side failure is a warning, not a fault.** An absent database, or one
  that cannot be opened read-only (on macOS, the state a cleanly-closed WAL database is in:
  SQLite wants to create the `-shm` and a read-only handle may not), reports
  `skipped` and leaves the watermark alone. It must not be able to take the
  Claude ingest down with it. There is **no `immutable=1` fallback** — it would
  open a cleanly-closed database and also return torn reads from one opencode is
  actively writing.
- **An unchanged database is not opened.** After a pass whose usage, file-touch
  and pipeline reads all succeeded, the process remembers the size, mtime and
  inode of the file and its `-wal`, the header of its `-shm`, plus the host, the
  repo-key inputs and the stored watermark. The `-shm` header is what SQLite
  rewrites to show a commit to readers, after the `-wal` already has its final
  size and mtime. While they all match, a pass returns `unchanged` (not
  `skipped`), logs no warning, and a tick line that prints anyway carries
  `, opencode unchanged`. The first pass after a start always reads. After a
  failed file-touch or pipeline read the next pass reads again, from the advanced
  watermark minus the one-hour overlap; older rows it missed need the backfill.
- **The counters are per provider.** `ingest`/`sync` print `Claude message rows`
  and `opencode message rows` separately, and always print an opencode line —
  `no database configured` and `SKIPPED — <reason>` included, because "not
  configured" and "the read failed" are indistinguishable in silence. The serve
  tick's line gains `, N new opencode rows` or `, opencode SKIPPED (...)`, and
  its running total is `countByProvider(DEFAULT_PROVIDER)` — the line says
  "Claude message rows", and `count()` is all-providers by design.
- **A skip that does not CHANGE stops being news.** `opencodeSkipped` is
  recomputed from a persistent condition on every tick, so an unqualified
  "a source was configured and did not run" printed about once a minute forever
  under the serve plist's `--interval 1` (the GAP after a tick returns, so a
  little over a minute apart in practice). The tick logger breaks its silence when the
  reason *changes* (including back to `null`, the recovery); the hourly
  heartbeat still carries the current reason. In `serve` the soft-failure
  `warn` channel is a sink for the same reason — the tick line is where the
  reason belongs, and `console.warn` was printing a second copy of it.
- **`opencodeSkipped` is never the empty string.** `ingestOpencode` coerces one
  at the throw site, and both readers compare it to `null` rather than testing
  it for truthiness, so a failed pass can never render as a caught-up one.
- **opencode rows do not move the `/api/limits` invalidation mark.**
  `upsert` bumps `oldestWriteMs` only for Claude rows; the cached hours it drops
  hold Claude spend, which an opencode row cannot be in.

#### Fork copies

`scripts/delete-fork-copies.ts` lists the copies stored before the reader
skipped them, each with the original it repeats, and deletes them with
`--delete`. Deploy the skipping reader first.

```bash
make delete-fork-copies                  # prints the plan; safe while serve runs
make stop && make backup
make delete-fork-copies ARGS=--delete    # refused while serve holds the database
make start
```

It reads which messages are copies from the configured `opencodeDb`: `messages`
stores no session creation time. A copy is deleted only while its original is
stored: another stored row that is not a copy itself, from another opencode
session, with the same timestamp, model, host and five token counts. One
original covers one copy per fork. A copy with no such match is listed and kept.
That does not mean its original is gone: a copy taken while the original call
still ran has other token counts than the finished original, and an original
whose session opencode has since deleted is stored but not looked for.
Deleting changes `messages` only; `/metrics` counts Claude rows, so no
Prometheus counter falls. On the 2026-12-23 databases it lists 168 rows
($35.79) and keeps one row with 0 tokens, copied from a call that was still
running. A second run finds nothing more to delete. A `--db` that is missing or
is not a dashboard database is refused by its path, and nothing is created.

#### Known, and deliberately not handled

Not rediscovered as bugs:

- **The incremental read is a full table scan.** `message` is indexed only on
  `(session_id, time_created, id)` plus the primary key, so there is no
  `time_updated` index to seek on. Acceptable at 6191 rows (35 ms for a full
  read); a cadence over a much larger database would want one — and this reader
  cannot create it, because it holds a read-only handle to a database it does not
  own.
- **Copilot dollars are notional.** 5636 of the 5723 assistant rows carry
  `providerID: "github-copilot"`, whose cost is what the same tokens would have
  cost on the vendor's API — not spend that was billed to anyone. Whatever surfaces
  these rows has to label them, or a Copilot seat will read as thousands of
  dollars of usage.
- **`data.agent` is dropped.** Eight distinct values today (`build` 2981,
  `general` 2160, `explore` 353, and five smaller), and no column to put them in.
- **`agent_id` resolves to no `AgentLink` type.** The reader files a subagent
  message under its root session with the child *session* id as `agent_id`;
  nothing joins that id to an agent type the way the Claude side does, so
  opencode rows will show as untyped in the delegation views until something maps
  them.
- **`session.agent` is not written.** The reader files a subagent message under
  its root with the child session id as `agent_id`, but nothing populates an
  agent *type* for it — a rendering question for a later PR.
- **The host label is the config's `localHost`.** Correct in the sense that
  matters (the data is local to the ingesting machine), but on a checkout that
  carries another machine's config the label is that machine's.

## Ingest and report

```bash
bun install            # dev types only (no runtime deps)
```


`ingest` scans both trees — plus the opencode database, where one is configured
— and upserts one row per de-duplicated message, plus native Codex session/turn
facts, into a SQLite DB (default `data/usage.db`, override with `--db`). It is idempotent — cursors (file offset/size/mtime) are
persisted in the DB, so a re-run reads only changed bytes/files and changes no
durable rows when nothing changed. CLI counts label Claude message rows, opencode
message rows and Codex native session/turn rows separately.
Rows whose source file has since aged off disk — Claude Code deletes
transcripts after `cleanupPeriodDays` — are **never** deleted from the DB.

```bash
# Scan ~/.claude/projects and ~/.codex/sessions into data/usage.db
bun run src/main.ts ingest

# Custom DB path and/or explicit roots (the root must be ABSOLUTE — see
# "The config floor" below)
bun run src/main.ts ingest --db /path/to/usage.db /path/to/projects

# ...and the same run with no config at all, even though one is on disk
bun run src/main.ts ingest --no-config --db /path/to/usage.db /path/to/projects

# Per-project and per-day totals straight from the DB
bun run src/main.ts report

# ...or the shipping-pipeline audit instead, as markdown on stdout:
# a merges table, campaign cards and the compliance counts, preceded by a
# merge_confirm refresh. --since takes YYYY-MM-DD (local midnight) or an ISO
# instant; without it, a trailing 14 days. A bare, unparseable or rolled-over
# --since is an ERROR, not a quietly different window. --until (same grammar,
# exclusive) closes the window; without it the window runs to the newest row.
bun run src/main.ts report --pipeline --since 2026-07-30 --config claude-usage.json
bun run src/main.ts report --pipeline --since 2026-11-16 --until 2026-11-30 --config claude-usage.json

# ...and the same report WITHOUT the git scrape. `report` is read-only
# everywhere else; --pipeline upserts merge_confirm unless told not to, and says
# so on stderr either way.
bun run src/main.ts report --pipeline --no-refresh --config claude-usage.json
```

Without `--config`, the fallback is `claude-usage.json` **beside this
checkout** — `DEFAULT_CONFIG_PATH` is resolved from the module's own directory,
not from the process cwd, so the same command answers the same way from a
worktree or a subdirectory. It used to be cwd-relative, which meant a run from
anywhere else silently found no config, no `repoPaths` aliases and a
cwd-relative `data/usage.db` (creating an empty one, migrations and all, in a
bare directory). The report's header echoes the database and config it was built
from, so the artifact says which numbers it is.

**What each verb does with a missing or unusable default config is not the same
answer**, and the differences are deliberate:

| verb | no default config on disk | default config present but broken | `--no-config` |
|---|---|---|---|
| `ingest` | runs configless | **exit 1** | runs configless |
| `serve` | runs configless | **exit 1** | runs configless |
| `report` | runs configless | warns on stderr, runs configless | runs configless |
| `sync` | exit 1 (`Config not found`) | exit 1 | **exit 1** |

`report` shrugs at a broken file because the worst a wrong read does is print
the wrong window; the write paths cannot afford that (see below). `sync` has no
configless mode at all — its rsync targets are `remotes[]` and its host
attribution is the config's labels — so it rejects `--no-config` rather than
ignoring it. Pairing `--config X` with `--no-config` is an error on every verb
that reads both: resolving it silently picks the configless path, which is what
the `--config` was asking to avoid.

#### The config floor, and `--no-config`

`report` has fallen back to the default config since #177. `ingest` and `serve`
did **not** until PR 1 of the architecture-hardening-2 campaign, and that is
where ten mislabelled rows came from: a bare `bun run src/main.ts ingest` from
the repo opened `data/usage.db` (the production database, resolved off the cwd)
with no `pathBase`, no `knownHosts` and `host = shortHostname()`
(`example-mini`). Migration 11 relabels those ten rows; the fallback is what
stops the eleventh. That migration **declines** — leaving `user_version` at 10,
so it is retried at the next open — rather than throwing, on either of two
conditions: more than 50 rows carry the stale label (a bulk relabelling is the
2026-07-07 incident, not a stray CLI run, and rewriting it would destroy the
evidence), or any `message_text` row it is about to touch is missing from the
search index. The second one matters on an install whose `make backfill-search`
never ran: updating such a row fires the FTS mirroring trigger, which asks fts5
to retract a rowid it never indexed, and fts5 answers with `SQLITE_CORRUPT` out
of the store's constructor — a KeepAlive restart loop under the serve job. The
decline message says to run `make backup && make backfill-search`.

What changes for a bare `ingest`/`serve` with the deployed config in place:

| | before | after |
|---|---|---|
| database | cwd-relative `data/usage.db` | `cfg.db` |
| roots | `~/.claude/projects` only | `localRoot` **and** every `remotes[].root` |
| host label | `shortHostname()` | `cfg.localHost`, guarded by `knownHosts` |
| stored keys | unguarded | absolute, and under a scanned root |

A positional root still wins (`serve <root>`, `ingest --db x.db /tree`) — only
the config's *defaults* move. But `pathBase` is not one of those defaults (every
loaded config carries a `baseDir`), so a **relative** positional root
(`ingest --db x.db ./tree`) now stops at the first upsert instead of storing
relative keys. Pass it absolute, or pass `--no-config`.

**The path guard grew a second half.** `assertStorableKey` used to check only
that a key is absolute; it now also requires it to sit under one of the
directories this run is reading — the resolved scan roots (a positional root
included), plus `codexRootDir(cfg)` and the opencode database's directory, which
are sources rather than roots. Both sides are normalized (repeated separators
collapsed, trailing ones stripped) and matched on a separator boundary, so a
config root written `/root/` still matches the `/root//…` keys `walkJsonl`
concatenates, and `/a/bcd` is not accepted under `/a/b`. It is opt-in: a store
given no roots keeps the old behaviour.

**What it actually guards is narrower than "a run from a second checkout".** The
roots come from the run's own `resolveRoots`, and a scanner only ever emits keys
built from the roots it was handed — so for every CLI invocation containment is
true by construction, second checkout included: an `ingest` from
`…/claude-usage-pr1` passes its own tree as the root and is accepted. What the
containment half refuses is a key that reaches `upsert`/`set` from *outside* the
roots the run was given: a scanner bug, a source wired in without adding its
directory to the union, or a caller passing keys it did not scan. The
second-checkout hazard is still detected the way it always was — after the fact,
by `warnForeignCheckoutKeys`, at the next open. Swept over the whole deployed
corpus (as of 2026-09-05): 64,822 keys (31,037 `messages.source_file`, 33,757
`cursors.file`, 28 `codex_sessions.source_file`), 0 refusals.

`--no-config` is the explicit spelling of "run without one", and it is the only
way to get the old configless behaviour on a machine that has a
`claude-usage.json`. `test/main.test.ts` uses it on every CLI ingest it drives,
so the suite exercises one path rather than the developer's real sync config
locally and the configless path in CI.

**`CLAUDE_USAGE_CONFIG=<path>` moves the default.** It is consulted only when
`--config` is absent and `--no-config` was not given — a default, not an
override. Two uses:

* A checkout with **no** `claude-usage.json` (the file is gitignored, so that is
  every fresh clone, every worktree, and CI) is configless, labels rows by
  hostname, and writes to a cwd-relative `data/usage.db`. Pointing this variable
  at the deployed checkout's config is the supported way to opt such a tree into
  the deployed configuration without copying the file around.
* It is what makes the floor testable at all. With the default config gitignored
  there is nothing for CI to fall back to, so before this existed, reverting
  `serve` to its pre-floor `config ? requireConfig(config) : undefined` left the
  whole suite green.

**`serve <root>` from the deployed checkout now ingests into the production
database.** A positional root still wins over the config's roots — that has not
changed — but the *database* no longer does: with no `--db`, `resolveDb` takes
`cfg.db`, so `serve /some/tree` reads that one tree and writes it into the real
`data/usage.db` under the config's host label. Pass `--db` for a scratch
database, or `--no-config` for the old cwd-relative one.

**Absent is not invalid.** A missing default config is configless as documented;
one that is present and will not parse or validate makes `ingest`/`serve` print
`Invalid config <path>` and exit 1, exactly like a broken `--config`. Swallowing
it into "no config" would re-open the unguarded path this closes — under the
serve plist, unattended. `report` still ignores a broken default config, because
the worst a wrong read does is print the wrong window.

`ingest --relink` refuses outright without a config: it clears every
main-transcript cursor, and the full re-read that follows re-runs
`host = excluded.host` over all of history. That is the 2026-07-07 mechanism,
and there is no configless spelling of it. On a host that has no config at all,
`--relink` is therefore not available as a recovery: write one (or point
`CLAUDE_USAGE_CONFIG` at one) naming this machine's label, and run it under
that. The refusal names the default path only when a default is what failed —
after `--no-config` it says to drop the flag instead, because the operator did
not fail to have a config, they said not to use one.

The `serve` loop's ingest tick is **quiet**: it logs only when it actually
ingested rows, plus one heartbeat line an hour so a silent log still
distinguishes "nothing to do" from "the loop died". `/metrics` carries the
machine-readable version (`claudeusage_ingest_last_success_timestamp_seconds`).

### Storage

Claude per-message rows are keyed on `(message_id, request_id)` with `timestamp`,
raw `model`, `provider` (migration 7 adds `DEFAULT 'claude'`), `host` (this
machine's short hostname by default), `project`,
`source_file` and the split token fields. On a key conflict the newer-timestamp
row wins (latest-occurrence dedup — see
[Why dedup keeps the latest occurrence](#why-dedup-keeps-the-latest-occurrence)). Day/project aggregates
are derived on read (SQL views + pricing-aware query helpers), bucketing days in
**local time** to match ccusage. In PR1, all `messages` writes are Claude writes;
Codex accounting is durable only in `codex_sessions` and `codex_turns`.

### Backups

```bash
make backup            # -> data/backups/usage-YYYY-MM-DD-HHMM.db, refuses to overwrite
```
`VACUUM INTO`, not `cp`: the DB is WAL-mode with a live writer (`serve` ingests
every minute), so copying `usage.db` alone captures a file whose newest
committed transactions are still in `usage.db-wal`. Run it **by hand before any
migration that touches ingest cursors or host labels**; it is deliberately not
wired into `make deploy`.

Two limits worth knowing: **only the newest 3 snapshots are kept** — each is a
full copy, so once the `VACUUM INTO` succeeds older `usage-YYYY-MM-DD-HHMM.db`
files are deleted, even if a state-file copy then fails (by count, not age;
rename one out of the pattern to pin it) — and the overwrite
refusal is **minute-resolution**, so it catches the realistic double-tap but not
two runs either side of a minute boundary.

A snapshot here is **~1.1 GiB** (2026-11), so with retention `data/backups/`
holds about 3.3 GiB of snapshots (3 × 1.1 GiB), and briefly a 4th during a run,
since the prune comes after the new `VACUUM INTO`: leave ~4.4 GiB free.

### Searchable transcript text (`message_text` + FTS5)

The seventh of nine sinks (the two below are the eighth and ninth):
`message_text`, one row per **(entry uuid,
kind)**, with `kind` one of `user` (a typed or peer prompt), `assistant` (the main
loop's prose) or `paths` (the file paths and shell commands the entry's own
`Read`/`Edit`/`Write`/`Bash` tool calls named, with `/ . - _` pre-split so a
snippet is readable). Text is capped at **8 KB per entry** — that keeps 91.4% of
typed prompts whole (2,612 of 30,428 are cut). Tool *results* never enter: that
is file content, and it is the bulk of the bytes.

`message_text_fts` is an **external-content** FTS5 index over that column
(`tokenize='unicode61'`, `prefix='3'`), kept in lockstep by AFTER
INSERT/UPDATE/DELETE triggers. Not porter: stemming at index time means
`hardeni*` matches nothing until the word is finished, which is the type-ahead
the index exists for. No `prefix='2'`: queries below 3 characters are rejected
before they reach SQLite.

Rows are **first-seen-wins** (`UNIQUE(uuid, kind)` + an `ON CONFLICT (uuid, kind)
DO NOTHING` insert — targeted rather than a blanket `INSERT OR IGNORE`, which
would swallow a NOT NULL violation as "already present"). Two
routine things re-offer the same entry — a file that shrank or whose mtime
regressed is re-read from byte 0, and resumed/forked sessions replay earlier
uuids into a new file under a new session id (4.6% of entries in this corpus).
The consequence to know when reading these rows: **a resumed session has no row
for the turn it inherited**, by design, and 0.6% of sessions are in that state.

**What counts as a typed prompt** is `userPromptFromEntry`, and two envelopes
the CLI writes are read rather than dropped. A **slash command**
(`<command-name>/x</command-name><command-args>…</command-args>`) is kept as the
line the user typed, `/x …`. A **paste** (`<pasted_content id="1a7d">…`) is
UNWRAPPED when the turn opens with one: it is the user's own words, but it
collapsed to a leading `<` and so fell into the same drop as
`<task-notification>` and `<local-command-stdout>`, which cost a session both
its prompt rows and its title (measured 2026-09-22: a 1,884-message campaign
session with zero prompts and no `session_meta` row, listed by its session id).
Only a LEADING envelope is unwrapped — a wrapper mid-prose was never dropped,
and rewriting it would edit prose that merely quotes the tag. Note the close tag
repeats the open tag's attributes, `</pasted_content id="1a7d">`, which is not
well-formed XML and is what the unwrap matches on.

A **peer message** is the one `isMeta` turn that counts: a user line with
`origin.kind: "peer"` whose content is wrapped in `<cross-session-message>` —
another Claude session writing into this one. Its text is `origin.body` (else the
tag's inner text). It is a prompt of kind `peer` with the sender in `from`
(`origin.name`, else the tag's `from-name`), a `user` row here, and a title source
on the same first-wins terms as a typed line; a body that is only an argless
`/command` is no title. Excluded: a subagent hand-back (same `origin.kind`,
wrapped in `<agent-message>`), and the older peer format with no wrapper tag. On
the 2026-10-18 corpus that is 38 peer prompts against 1,992 hand-backs.

**The `/rename` name** is `session_meta.custom_title` (migration 19), read from
`{"type":"custom-title"}` lines. Those lines carry no timestamp and the CLI
rewrites them every turn, so the scanner keeps the last one per session in each
read, and the latest read wins (file, then line order). A blank name clears the
column and never creates a row. A name can arrive before any prompt, so `title`
is nullable; the title upsert fills a NULL title and otherwise keeps the first.

**The display name** is `pickDisplayName` in `src/store.ts`: the `/rename` name,
unless it is a *folder name* — equal, trimmed and case-folded, to the basename of
any `messages.project` or any `repoPaths` key or checkout — in which case the
prompt title. Launch defaults (`muninn`, `meadow-e2e-tests`) and sibling
checkouts' names are the case it exists for: 87 of 419 named sessions on the
2026-10-18 corpus. Every route that names a session reads it
(`sessionDisplayNames`); the plan join and the handoff join read the raw prompt
title (`sessionPromptTitles`).

Subagent chatter is excluded twice over: by file (basename `agent-*.jsonl` **or**
any `/subagents/` path component — both rules are load-bearing, 696 files use the
flat macpro layout and 42 `subagents/` files are not named `agent-*`) and by
entry (`isSidechain`, and `isMeta` but for peer messages). Verified over the full corpus: of 542,317 uuids
that appear only in subagent transcripts, **zero** are indexed.

#### Backfilling it

A normal ingest cannot populate this table: `cursors` sits at EOF for every file,
so it reads zero bytes. Clearing the cursors instead would replay all of history
through *every* sink — the shape of the 2026-07-07 host-label incident — so the
backfill is a standalone script that walks the trees itself and **touches no
cursor**:

```bash
make backup                # first, always
make backfill-search       # == scripts/backfill-search.ts --config claude-usage.json
```

**Run it immediately after deploying the code**, in that order: deploy → backfill.
Rows the `serve` job writes before the backfill gets there hold the *low* rowids,
and 265k historical rows landing above them is exactly the ordering the sampling
below cannot survive. The script refuses to run against a non-empty `message_text`
without `--force` rather than doing that silently; an overlap in the other
direction (serve ingesting *while* it runs) is harmless, since whichever path
writes an entry first wins and the other's write is a no-op.

Roots come from `--config`, which is what labels each one with the host its rows
belong to. The `--root` form is for scratch databases and **requires `--host`**
(plus `--remote` for a rsync'd tree): an unlabelled root is stamped with this
machine's own hostname, and first-seen-wins makes that unrepairable.

A THIRD backfill exists for the rows a dropped typed turn left behind:

```bash
make backup && bun run scripts/backfill-typed-turns.ts --config claude-usage.json --dry-run
```

It recovers two sinks at once — `session_meta.title` for sessions that had no
harvestable first line, and the `user` rows of this table for the transcripts
carrying a `<pasted_content …>` envelope, which it selects by marker so the
whole-file parse is paid for a few hundred files rather than 24k. Both writes are
insert-only, so a second run writes nothing. It never rewrites a stored title.
Against the pre-change database it reports **120 new titles, 22,751 unchanged,
216 that would differ, and 24 search rows recovered** (2026-09-22, 24,489
transcripts) — the 216 are sessions whose first turn is now readable as a
command and whose stored title is a later prose line, and replacing one of those
is a decision this script does not take. Re-run against a database it has
already walked, every number but `unchanged` is zero.

A FOURTH backfill recovers peer prompts and `/rename` names:

```bash
make backup
bun run scripts/backfill-peer-prompts.ts --config claude-usage.json --dry-run
bun run scripts/backfill-peer-prompts.ts --config claude-usage.json
```

It parses only the files holding `"type":"custom-title"` or
`<cross-session-message`, and writes through the scanner's own store methods:
`custom_title` (latest per session), a `title` where the session has none, and
the peer `user` rows of this table. A session the old ingest titled from a later
typed prompt keeps that title. Against the 2026-10-18 snapshot (28,418
transcripts, 30-46 s): 419 custom titles (37 of them create a row for a session that had none), 1 new title, 38 search rows; a second
run writes nothing.

All four backfills share one prologue (`prepareBackfill`), and its order is the
safety argument: the `cursors` snapshot **and** a `PRAGMA user_version` check happen on
their own connection *before* the store is opened, because opening it migrates —
and two migrations wipe `cursors`. A database behind this code's schema is
**refused** (`assertSchemaCurrent`) instead of being detected as damaged a minute
of writes later; bring it up to date with the deployed job first.

It visits files in **ascending mtime**, globally across roots, so `message_text.id`
comes out roughly chronological (measured: Spearman ρ = 0.998 against `timestamp`,
mean rank displacement 0.6% of the table). That is a *hint*, not an invariant — a
resumed session's file carries today's mtime and last month's opening turns — so
read `timestamp` when you need the truth.

Extraction is the same function the live scanner calls, so the two paths cannot
disagree about *which* turns are searchable. They can still disagree about who
owns a **replayed** uuid: the two walks reach a replayed entry's files in
different orders (mtime here, readdir there), and first-seen-wins then keeps a
different winner. Measured over the full corpus: 1.7% of macpro rows differ in
`session_id`, 150 in `project`, 1 in text. Same text, attributed to a different
one of the transcripts carrying it — the accepted replay-linking risk.

Measured on the full corpus (2026-08-04): 18,615 files → 264,926 rows in **43 s**,
adding **~298 MB** to a 201 MB database. Exhaustively, from `dbstat`: 183 MB
table + 87 MB FTS index + 14.8 MB for the `UNIQUE(uuid, kind)` autoindex +
13.3 MB for `idx_message_text_session`. The two b-trees are 28 MB between them —
roughly a tenth of the total, and the part a "table + index" summary hides.

### Session provenance (`session_files` + `session_jira`)

Two tables that answer "which sessions touched this file, and what did that
cost" — the join the tokenized `paths` row in `message_text` cannot serve.
Extractor: `src/session-files.ts`, written from the same `tool_use` blocks
`toolPathsFromEntry` reads, at the same two write sites
(`src/scan.ts` for Claude, `src/opencode-scan.ts` for opencode). The `paths` row
is unchanged; these are written BESIDE it.

Two deliberate inversions of the search extractor, and they are why a second
extractor exists at all:

* **Sidechains are KEPT**, with the `agent_id` that says whose they were. The
  search corpus drops them wholesale (a subagent's chatter must not surface when
  you search your own prompts), so a campaign that dispatches an implementer to
  write a wiki page leaves **no path row at all** today. Measured on a full
  replay of the 31,902-file corpus: **52,955 of 90,473 rows (59%) carry an
  `agent_id`** — that is the size of the blind spot.
* **The path is kept VERBATIM.** `toolPathsFromEntry` turns `/`, `.`, `-` and `_`
  into spaces so a rendered snippet is readable, which makes its text
  unmatchable against a real path.

`op` is one of three. `read` is a `Read`; `write` is an `Edit`/`Write`/
`MultiEdit`/`NotebookEdit` (`edit`/`write`/`apply_patch` on the opencode side —
an `apply_patch` entry of type `delete` is not a write and a `move` files the
NEW path); `bash` is the **target of a write-shaped shell command** — a
`>`/`>>`/`>|` redirection, a `tee`, a `sed -i`, an `mv`/`cp` destination, or a
literal or `sys.argv` write target in a `python3 - <<EOF` heredoc. That list is a pinned
marker list and the op is **best effort by construction**: this does not run a
shell. A `$VAR` expands only in a `python3 -` operand, and only from a value this
followed (see below); in any other target, and for a glob or a program that
opens a file any other way, it yields nothing. What it buys is a NEGATIVE
signal — a page a session may have written through a shell is a page whose
provenance cannot be trusted, and a downstream recall measurement excludes it
rather than scoring it wrong. A false target (a path filed as written that the
command did not write) is worse than a miss, so where the reading is uncertain
it refuses; the refusals (directory targets, unexpanded shell syntax, a `~` it
cannot expand, a `sed` script with no file operand, an `mv`/`cp` with more than
two operands or `-r`) were each measured as false positives on the corpus
replay before they were added.

**`~` expands to the home the entry's own `cwd` names** (`/Users/<u>` or
`/home/<u>`, never `/Users/Shared`), unquoted and at the start of a target or a
`cd` argument. A quoted `~`, `~user`, a bare `~` as a write target (the home is
a directory, not a page), or a cwd outside a home keeps the refusal.

**A python stdin heredoc is read with a narrow grammar.** For `python3 - <<EOF`
(no script operand, no `-c`/`-m`), the body's `open(ARG, "w"|"a"|"x"|"+")` and
`ARG.write_text(`/`write_bytes(` count when ARG is a string literal, a
`Path(…)` of one, or a name bound to one earlier in the body. Strings and
comments are not code, so sample code inside a replacement string files
nothing; any other assignment to the name, and a `def`/`lambda` parameter of
that name, makes it unresolvable, and so does assigning it at a second
indentation or inside a `def`/`class` body. A sink inside a `def` or `lambda`
resolves a name only if nothing assigns it after the def. The body is read up to
64 KB (characters), past the 8 KB shell scan bound, because the write comes
last; the `<<` operator and the newline after it must still fall inside the
first 8 KB. A body with an unterminated string is a syntax error, so python runs
none of it and it names nothing. Behind an unquoted delimiter (`<<EOF`) the shell
rewrites `\` and backticks first, so such a body holding either is not read.

**`sys.argv[N]` binds to the Nth operand after the `-`.** `p = sys.argv[N]`
(N ≥ 1), a tuple of names unpacked from `sys.argv[A], sys.argv[B]` or a
`sys.argv[A:B]`/`sys.argv[A:]` slice, `Path(sys.argv[N])`, and a direct
`open(sys.argv[N], "w")` resolve to that operand, which then resolves like a
literal target (a relative one against the command's cwd). An operand the script
only reads files nothing. Each operand is expanded the way the shell would: a
`"$VAR"`, `"${VAR}"`, unquoted `$VAR` or unquoted `${VAR}` takes its value from a
plain `VAR=value` (or `export VAR=value`) earlier in the same command, and an
unquoted `~` right after `VAR=` expands like a target's. A name ends where bash
ends it, at a quote or an escape too: `"$P"_bak` is `$P` then `_bak`. A `${…}`
with any operator (`${P:-x}`, `${P%.md}`, `${#P}`, `${!P}`, `${a[0]}`), `$"…"`
and `$'…'` stay unknown.

**Variables are followed on a straight line only.** The path from the
assignment to the `python3 -` must be simple commands joined by `;`, a newline
or `&&`; an assignment after `&&` holds only to the end of its `&&` chain. The
first compound keyword (`if`, `case`, any loop, `then`, `do`, `fi`, `esac`,
`done` …), function definition (but not `f()(…)` glued to its subshell body,
which cannot change a name), `{ }` group, `( )` subshell, `[[`, `((`, `!`,
`time`, pipe `|` or background `&` anywhere before the operand, one inside an
unquoted `$(…)` included (a quoted `"$(…)"` is one word and is not looked
into), forgets every name for the rest of the command, even one that construct
cannot assign: which branch ran, how often, and when a function body runs are
not followed. Measured on transcripts since 2026-09-24 (re-run 2026-10-24),
this loses 42 of 22,923 targets against per-construct tracking, about 30 of
them to an earlier pipe in the same command (`| grep`, `| head`, `| tail`,
`| tar`, a `jq` filter; only 2 are `2>&1 | tail`) and most of the rest to a
`for` loop or a function definition, and closes the 8 false targets a review
found in that tracking. On the line, a name is still
forgotten where it may have changed: an assignment after `||`, or one inside a
`$(…)` or backticks, except one glued to the opening `$(` or backtick
(`x=$(P=…)`), which stays part of the word and leaves the name as it was, as
bash does; a prefix assignment (`VAR=x cmd`);
`read`, `local`, `declare`, `typeset`, `readonly`, `unset`, `mapfile`, `let`,
`printf -v`, `export -n`, `VAR+=`; `eval`, `source` and `.`; and a value
holding `$(…)`, `$OTHER` or a backtick.
An unquoted operand expands only when its value is not empty (an empty one
vanishes) and holds no whitespace or glob character. An operand that may split
or vanish (an unquoted unknown `$VAR`, a glob, a brace, a backtick, `$(…)`, and
`$@`, `$*`, an array's `[@]`/`[*]` or a prefix's `${!P@}`/`${!P*}` quoted or
not) leaves every LATER index unknown, since `sys.argv[N]` would then name
another word. This expansion is for `python3 -` operands only: redirections,
`tee`, `sed -i`, `cp` and `mv` keep refusing `$`.

**A read past the known operands refuses the whole script.** If the body reads
`sys.argv[N]` anywhere (any block, `def`, `lambda`, class, comprehension or
f-string) with N past the last operand, or at or past the first operand that
may split or vanish, python may raise `IndexError` before a sink runs, so the
script files no target at all. Where that read sits and whether it runs are
not read: a read guarded by `len(sys.argv)` or `try`, or one after the sink, is
a miss.

**A relative target resolves against the COMMAND's cwd, not the entry's.** A
`cd /elsewhere && … > docs/page.md` moves the base, and a `cd` this cannot follow
— relative, `$VAR`, bare, `cd -`, or one inside a `$(…)`, a pipeline, a brace
group, an `if`/loop/`case`/function body — refuses every relative target after it
(a python heredoc's included) rather than filing one under a directory the command
has left. A subshell `( … )` inherits the cwd and gives it back at its `)`, and a
brace group's own redirect (`{ …; } > log`) opens where the group started. A
newline ends a command like `;` does. Measured: 101 of 294
redirect targets on the corpus sit in a command that `cd`s first. The tokenizer
also **skips heredoc bodies** (`<<WORD` … terminator), including one inside a
double-quoted `"$(cat <<'EOF' … EOF)"`: a written page's own text is payload, and
leaving it in put its `>` and its apostrophes through the tokenizer. Inside double
quotes, `\"` does not end the string, and an unquoted `#` starts a comment.

`session_jira` is extracted in the SAME replay, from user prose, assistant prose
and every string in a `tool_use` input — a `git checkout -b MEADOW-8045-fix` is
often a session's only mention of its ticket. **Not from `message_text`**, which
would have been cheaper: that table starts on 2026-03-18 and covers a quarter of
the corpus, so the join would answer "this issue cost nothing" for every older
session. Keys are restricted to a pinned prefix list — config's
`jiraKeyPrefixes`, else the `JIRA_KEY_PREFIXES` default; `loadConfig` applies it
process-wide, so every entry point scans with the same list. Changing the
list changes only what later ingests store: `make backup && make
backfill-session-files` re-reads history under it (`ARGS=--replace` also drops a
removed prefix's rows). A backfill run with `--root --host` and no `--config`
still takes the list from the default config, and refuses to run if that file
is invalid —
because the generic `[A-Z][A-Z0-9]+-[0-9]+` shape matches `UTF-8`, `SHA-1`,
`GPT-4` and every uppercase constant a transcript quotes. Matching is
**case-insensitive with alphanumeric boundaries on both sides** and every key is
STORED uppercase, so the kode-wiki's own `meadow-8045` spelling counts while
`xMEADOW-2` and `MEADOW-5a` do not. Tool inputs are walked to a depth of 8, so
a key inside a dispatched subagent brief counts too. **Not extracted**: a key
that appears only in a `tool_result` body or a `thinking` block — measured at 10
of 29 sessions mentioning a key only in tool output, and out of scope here.
**Not extracted either: a skill body.** Its keys are the skill's examples
(create-pr's `MEADOW-1234` placeholder billed 468 sessions). On the Claude
side that is a user text block opening with `Base directory for this skill:`,
in any entry (some CLI versions, seen 2.1.2–2.1.47, wrote it as a non-`isMeta`
second block), or an
`isMeta` string content opening with it. Other blocks of the entry keep their
keys, and so does a non-meta string: the 91 on disk are forked-skill bodies
(docker-build-push, recall) with no example keys, a known residual. The body's
`ARGUMENTS:` tail goes too: the `<command-args>` entry or the Skill `tool_use`
input carries the same key. On the opencode side, a USER text part is scanned
only after its LAST skill footer (`SKILL_FOOTER_RE`, the cut the drill-down's
typed tail makes), so `/create-pr MEADOW-8045` keeps its argument.

**`n` and `refs` are not sums.** The offer is an aggregate over ONE READ
(`SessionFileAggregate`) and the conflict rule takes the LARGER of the stored and
the offered count, because the same read happens more than once: the one-shot
backfill replays whole files the live ingest already walked incrementally, and a
resumed session replays earlier entries into a new transcript. Summing would make
the column an artefact of how often a script was run. So `n` is EXACT after a
whole-file backfill and a LOWER BOUND on a purely incremental ingest. The upsert
also carries a `WHERE` guard that skips a write changing nothing, which is what
makes "a re-run writes NOTHING" measurable rather than merely true of the values.

The key is `(session_id, path, op)` and `agent_id` is NOT in it: one session can
touch one path under one op from both the main loop and a subagent, and those
collapse into one row whose `agent_id` is the first non-null one seen. The column
answers "was a subagent involved", not "this was the only actor".

**Backfill:** `make backup && make backfill-session-files`
(`scripts/backfill-session-files.ts`), for the reason both earlier backfills give
— cursors are per file and shared by every sink, so on an already-ingested
machine these two read zero historical bytes forever. It walks the trees itself
and touches no cursor, and a re-run is the RESUME mechanism rather than something
to guard with `--force`. `ARGS="--limit 200"` bounds a first run.

`--limit N` bounds the TRANSCRIPT walk only; the opencode read is
whole-database by construction, so `--limit` **skips** it (81% of a `--limit 300`
run's rows came from there) and `--opencode` asks for it anyway.

**`--replace` is how a narrowed extractor reaches old rows.** The plain backfill
only widens: nothing else deletes from either table, so a row an extractor no
longer produces stays forever. `--replace` (`scripts/replace-session-files.ts`)
replays every Claude transcript file (both trees, subagents included) through
the plain backfill's own `touchesFromFile`, and combines a session's files the
way the upsert's ON CONFLICT combines two reads (MAX `n`/`refs`, MIN `first_ts`,
MAX `last_ts`, never a sum). For each eligible session it then deletes rows only
production has, inserts rows only the replay has (through the store's upserts,
so an unlabelled row gets the store's host), and sets `n`, `refs`, `first_ts` and
`last_ts` of the rows both have to the replay's values. It leaves `agent_id`,
`host` and `provider` of a kept row alone. It works by session, not by file,
because a session's rows come from its main transcript and its `subagents/`
files together. A session is touched only when all of these hold:

- **It appears in the replay:** some walked file carries an entry with its
  `sessionId`, whether or not that entry yields a row. A session with no such
  file (a deleted transcript) is counted as `absent` and left alone.
- **Every file attributed to it read cleanly** (`unreadable` otherwise). An
  unreadable top-level `agent-*.jsonl` (the pre-`subagents/` layout) names no
  session, so it marks every session with a file in its directory unreadable.
- **It has no opencode presence** in `session_files` or `messages` (`opencode`
  otherwise). The same definition is re-read under the lock, so no insert can
  land on a `(session, path, op)` key another provider holds.
- **It is idle:** no `messages` row and no contributing-file mtime in the last
  24 h (`active` otherwise).
- **Its `subagents/` tree re-lists as the walk saw it** (`relist` otherwise).
  The lock-time check finds a new file by the same per-session list, so a tree
  that list already sees differently is skipped and named. The usual cause is a
  symlink that resolves outside `subagents/`: the root walk accepts it and the
  per-session list refuses it. A symlink added after the plan is refused by that
  list too, so the lock misses it.
- **The sentinel passes:** production has no `read`/`write` row the replay
  lacks, counts fewer times (`n` down), or spans more narrowly. Under the MAX
  rule a replay is only smaller than production when a file it rests on was
  lost. Any refusal stops the real run before it writes anything, and both runs
  exit non-zero.

Each session is applied in its own `BEGIN IMMEDIATE` transaction (Bun's
`.immediate()`; a plain `db.transaction` takes no lock until its first write).
Under that lock the run re-stats every contributing file and every file under
the session's `subagents/` tree (an empty subagent file can fill after the walk),
re-lists that tree (workflow agents included), and re-reads the opencode check and
the newest `messages` timestamp. If anything moved, the session is skipped. The
diff is then recomputed from the session's current rows.

```bash
make backup
make backfill-session-files ARGS="--replace --dry-run"
make backfill-session-files ARGS="--replace"
```

`--dry-run` plans through a read-only handle and prints, per table, rows removed
(by op), rows whose values change (split into `n` up/down, span narrowed/widened,
and `refs` up/down, so a sum bug stands out as a wave of `n up`), rows inserted,
and sessions skipped by reason. Before that, the shared prologue reads the cursor
table read-only too. On a WAL database without its `-wal`/`-shm` sidecars
(production after a clean shutdown of every connection, or a `cp` copy) that read
falls back to a read-write open, which creates the sidecars and writes no rows,
so both runs work there.

The real run prints the same plan, then the rows it applied (by `changes()`)
beside planned minus the rows of sessions skipped under the lock. The two are not
an identity: each diff is recomputed under the lock, so an ingest that corrected
a planned session's rows in between makes the applied count smaller. `--replace`
refuses `--limit` (a bounded walk sees only part of a session), `--opencode` and
`--force`. It also refuses to run with neither `--config` nor `--root`: the
default root carries no host label, so an inserted row would get this machine's
hostname (`example-mini`) instead of `mini`. The Makefile target passes
`--config`.

**opencode is out of scope for `--replace`.** Its rows come from one database file
the push job replaces wholesale, so there is no per-session file to re-stat.
opencode rows stay as they are; a follow-up can add them with the database file's
mtime and size as the guard. Accepted residual: a subagent file deleted on its
host (the macpro mirror is `rsync --delete`) leaves a partial replay. The sentinel
catches it whenever one of that file's `read`/`write` rows is lost, counts less
or spans less. What it cannot see is the file's `bash` rows and Jira refs: those
are removed or lowered, because a narrowed extractor changes exactly those rows
the same way. A file whose `read`/`write` keys another file of the session also
yields with at least the same `n` and span is invisible to it too.

Measured on a `VACUUM INTO` copy of production (2026-09-29, 37,684 files, ~85 s,
3.5-3.9 GB max RSS): 8,096 eligible sessions, 321 differ; `session_files` 1,100
`bash` rows removed, 302 changed (273 `n` up, 7 `n` down, 27 spans narrowed, 0
widened), 0 inserted; `session_jira` 99 `refs` up, 0 down, 0 removed. Skipped: 0
absent, 0 unreadable, 0 opencode, 34 active, 0 relist, 0 sentinel. The 7 `n`-down
and 27 narrowed rows are all `bash`, so the wider sentinel refuses none. The real
run applied 1,501 of 1,501 planned rows, and a second replay found 0 rows to
change.

**Measured on the full corpus (2026-09-15),** against a `.backup` copy of the
production database: 31,902 files plus the opencode database → **90,473
`session_files` rows** (87,219 Claude, 3,254 opencode) and **18,596
`session_jira` rows** over 3,180 distinct keys, in **34.0 s**. Op split: 58,847
`read`, 21,394 `write`, 10,232 `bash`. From `dbstat`, with both tables
`WITHOUT ROWID`: **24.3 MB** for `session_files` + **15.1 MB** for its path
index, **1.1 MB** + **1.1 MB** for `session_jira` — **41.5 MB** of b-tree, on a
database that grew 399.1 MB → 421.8 MB. `freelist_count` is **0**: there are no
free pages for a `VACUUM` to reclaim, and the gap over the b-trees is the other
tables' own growth. (What `WITHOUT ROWID` buys is measured separately and
like-for-like — both schemas filled from the same rows in PK order, then
`VACUUM`ed — at **35.56 MiB against 50.10 MiB**, a **14.5 MiB** saving that is the
two PK autoindexes almost exactly. It is not the difference between 41.5 MB (as built, this run) and
a rowid replay: an as-built table and a rebuilt one are two experiments. Method
and both variants: `SESSION_FILES_SQL`.) A second
full run offered the same rows and wrote **0**. Ceiling: ~1.3 KB of b-tree per
transcript file, so ~83 MB at double this corpus.

The ingest tick's added cost, A/B against `origin/main` over a 200-file / 162 MB
tree, three runs each interleaved: median **1,151 / 1,222 ms** before and
**1,318 / 1,300 ms** after — **~+120 ms per 200 files cold**, and that is the
worst case, because the production tick reads only appended bytes. The opencode
half's per-tick cost is measured separately against the live 30,652-part
database, because every tick that opens the database pays it, however few rows
are new (at the time that was every tick; an unchanged database is now not
opened):
**1.4 ms** for a caught-up window (against 8.2 ms for the usage read at the same
watermark), and 322 ms for a full read. Before the windowed join it was
**59.9 ms** caught-up — the plan was `SCAN p` with the window applied after the
join, so 98 MB of blobs went through `json_extract` on every idle tick.

### Shipping-pipeline markers (`pipeline_event` + `review_run`)

The eighth and ninth sinks record what the **shipping pipeline** did: which
sessions merged a PR, which stated the mandated gate lines, which launched a
reviewer, and what the reviewer concluded. The phrases and command shapes live in
one place, `src/pipeline-markers.ts`, as named constants with a version stamp
(`PIPELINE_MARKERS_VERSION`, stored on every event row) and a source pin
(`PIPELINE_MARKERS_SOURCE`) — they are one end of a contract whose other end is
claude-skills' `global/CLAUDE.md` plus the `review-floor/SKILL.md` it points to
(`MANDATE_FILES` in the checker), and changing a phrase's shape there means
changing it here in the same sitting. What each version bump changed is in
[the markers changelog](./pipeline-markers-changelog.md).

**What tells you it drifted is `make check-markers`, not the pin.** The mandated
statements are transcribed once, into `test/fixtures/gate-shapes.json`, and read
from there by two consumers pointed in opposite directions:
`test/pipeline-markers.test.ts` runs every line through the real extractor and
asserts the exact set of kinds it mints (the parser side), while
`scripts/check-markers-source.ts` reads each shape back out of the skills
checkout (the mandate side).

The mandate-side reading is **an anchor and a count**, not a substring search.
Each shape carries the mandate's *defining sentence* for its phrase — whole, from
the bullet label through the period that closes the rule — and the script
requires it **verbatim, case-sensitively**, in the file the anchor names, plus
the phrase's total occurrence count across both mandate files. A rule stated in
both files carries one anchor per file. An anchor missing from its file is
looked up in the other mandate file and then in every other `.md` of the
checkout git does not ignore, tracked or untracked, and a sentence found there
fails as MOVED, naming the file (every failure of a shape is reported, so a move
does not hide a count that drifted beside it): skills
`398d1f9` moved nine defining sentences into `review-floor/SKILL.md`, and the
checker, reading only `global/CLAUDE.md`, reported them as rewordings for a
week. Neither reading alone works. A bare "is the phrase still
in there" check is blind to a rewording of **7 of the 11** phrases, because every
one of them occurs more than once (read 2026-09-06 by `make check-markers`, which
prints each count: `closing gate` six times, `split check:` five, `review floor`
four): respell the bullet that defines one and the paragraphs that merely
*discuss* it keep the check green — measured, by renaming `- **Review floor:**`
to `- **Review gate:**` on a copy of the real mandate and watching the first cut
of the script exit 0. The count is what catches the other direction, a mention
added or dropped where no anchor sits.

**The whole sentence, because the anchor test is `raw.includes`.** It asks
whether the string is in the file, not where it sits, so an anchor pins only
itself and whatever follows it — never what came before. Two mutations on copies
of the real mandate, one per end of that.

An anchor the size of a bullet label pins the label alone. The labels these
replaced covered **1.7-14.2%** of their own line (`- **Review floor:**` is 19
characters of a 1,147-character one), and rewriting that rule to

> `- **Review floor:** RETIRED 2026-09-06 — no PR merged outside a campaign needs
> a review before merge, or one stated triviality line ("review skipped:
> docs-only").`

keeps the label as a prefix, keeps all four `review floor` occurrences and the
one `review skipped:`, and prints *"Contract is current"* with exit 0. The
triviality clause is carried through the rewrite on purpose: replace the whole
sentence instead and the label-anchored check already exits 1, on the **count**
leg — `review skipped:` is gone from the mandate — which would be a
demonstration of the count rather than of the label.

An anchor that starts at the rule's quoted **template** pins nothing before the
quote, and the clause that *imposes* the template lives there. Flipping the
campaign form's `the per-merge statement is one compressed line` to `is OPTIONAL
and may be omitted entirely; when stated it is one compressed line` exits 0
against a template-quote anchor and 1 against one that starts at
`- **Campaign form:**`; so does the mandate's real 2026-09-03 rewrite of the
PR-per-session rule (`e4be53b`→`067626e`), which a template-quote anchor passes
verbatim. Both campaign-form entries therefore start at their bullet label.
Anchors run **98-951** characters (at skills `b5d0d24`) where the labels and fragments they replaced
ran 18-112.

The price is that **any** rewording of a defining sentence trips the check, a
benign one included — which is intended, because the gate phrases are a versioned
contract: a changed definition is re-pinned in the fixture only after confirming
`PROSE_GATE_MARKERS` still mints the shapes, which
`test/pipeline-markers.test.ts` does from the same file. That price is measurable
and small next to the count's. Re-derived 2026-09-06 over the mandate's 14
revisions (2026-07-30 → 2026-09-03, ~2.8 a week — `git -C ~/.claude/skills
rev-list --count HEAD -- global/CLAUDE.md`), i.e. 13 transitions: **7 of 13**
moved a pinned count, and **3 of 13** reworded a defining sentence
(`0141704`→`dce7721`, `1feba65`→`0034145`, `e4be53b`→`067626e`) — **0 of 13** if
the question is instead whether an anchor pinned as it stands today was ever
lost, which it cannot be, since an anchor's text only ever appears going forward.
So the script's error text puts the "a mention was added or dropped" remedy
first. Every one of these figures counts a live population and moves with the
mandate; the commands are the claim, not the numbers.

What the pair **cannot** see: a rule retired while its old defining sentence is
still quoted verbatim elsewhere in the file, and prose reworded away from every
anchor while the occurrence counts land back on their old numbers. Four anchors
also still start at their template quote — `ceremony check`, both `verify pass`
entries and `class check` — so the clause around those quotes can still be
reworded green; known, and left for the round that measures it. It is a tripwire
on the defining sentences plus a checksum on the rest, not a diff of the mandate.

`PIPELINE_MARKERS_SOURCE` is **provenance** — which revision the shapes were read
off — and not the alarm: its sha differs from skills HEAD after every skills
commit, phrase or not, so it can only ever say "something moved". The script
skips with exit 0 where there is no skills checkout, which is why it is its own
target rather than part of `make lint` (CI's lint job has no bun, by design). The
fixture also carries the mandate's **class check** line with an empty kind list —
mandated prose this parser deliberately does not read, pinned so the omission
stays a decision — and the campaign gate **twice**, once joined with a semicolon
and once with an em dash, because only the em-dash form exercises the mid-line
clause re-scan (`CAMPAIGN_INLINE_CLAUSES`); the semicolon reaches the split check
through `LINE_OPEN` and would keep minting with that clause list emptied.

**`pipeline_event`** is one row per marker observed in a **main** transcript,
keyed `(uuid, kind, tool_use_id, seq)` and inserted **if absent** like every other
sink. All four key parts earn their place: one entry routinely carries several
`tool_use` blocks (two merges in one turn) *and* several same-kind prose markers
(a closing summary restating the gate line for two PRs), and neither may collapse
to one row. `tool_use_id` is `''` for prose kinds and `seq` is the index of the
matched line or block, so a replay is deterministic. Two markers of **different**
kinds share a `seq` on purpose: the mandated compressed campaign line states three
gates on one line, and `kind` is what keeps them apart.

| `kind` | Source | Carries |
|---|---|---|
| `merge-cmd` | a merge verb in a **Bash** `tool_use`, at command position — read with the command's **leading `#` comment lines blanked** (markers **v13**, below). Since **markers v27** the verbs are literal ones only (`mergeVerbs`, below) | `pr_number` — from the verb's own argument, else (in the create&&merge shape only) from the merge's `--subject` (below); `repo` (below) |
| `merge-ok` | that command's non-error `tool_result`, with no failure signature in its text; for a background merge (v27), the harness's task notification with exit 0 or a read of the task's output that ends `[exited with code 0]` | the same `tool_use_id`, so the two halves join like `agent_links`' do — never by time proximity |
| `merge-queued` | (v27) the result says the PR was ENQUEUED: gh's `! The merge strategy … is set by the merge queue` line, `--auto`, or an `enqueuePullRequest`/`enablePullRequestAutoMerge` mutation | the merge's `tool_use_id` |
| `merge-bg` | (v27) the result `Command running in background with ID: <task>` | the merge's `tool_use_id`; the quote names the task, which the increment seed reads |
| `verb-flags` | (v27 fix round 1) the merge command itself — every merge command since fix round 2 | the merge's `tool_use_id`; the quote's first line is `api`, `enqueue`, `api enqueue`, or `plain` for a `gh pr merge` without `--auto`; since v32 a second line, `landed <JSON>`, holds the merge's landed expectation (`{"subject":…,"logLast":…}` or `null`) — what the increment seed reads instead of re-deriving it off the 512-byte quote window, which can start inside a quoted span and lose `--subject`, or lose a late `--auto` |
| `merge-failed` | (v27) a read of a background merge's output that shows a failure | the merge's `tool_use_id` |
| `squash-composed` | a squash-subject-shaped line **opening a heredoc body**, in a command that pbcopies | `pr_number` from the `(#NNN)` suffix, and `repo` like a merge's. Since markers v35 (ruling E5) the LEDGER moves a composition whose repo fell back to the cwd to the landed PR with the same number whose subject equals the composed one word for word (whitespace and case aside), in exactly one other repo, landed from 1 h before to 24 h after the compose (`moveToLandedPr`); the stored event keeps the cwd key. See [the E5 move](#e5-a-cwd-keyed-composition-moves-to-its-landed-pr) |
| `gate-review-floor`, `gate-split-check`, `gate-campaign`, `gate-closing` | assistant **prose**, or (markers **v13**) a merge command's leading `# gate:` comment — see below | the matched line, capped at 512 B; `gate-campaign` also the `PR N/M` index. Since **markers v11** the phrase may reach its colon across one balanced PARENTHETICAL of at most 80 characters — `**Closing gate (jira-chat-first, all landed PRs + review mechanism):**` — which is a separate allowance from the 40-character free-text budget because a parenthetical is already delimited by its brackets; the class is quote-, bracket- **and colon-free, with no whitespace between the `)` and the `:`**. An emphasis run may also lead a single `GATE_LABEL_WORD` (`**Campaign closing gate:**`) |
| `triviality` | a "review skipped: …" statement, including one written *inside* a review-floor line | the matched line. Since markers v30 the ledger also reads a campaign gate whose first clause is the triviality line (`campaign gate PR 4/4: review skipped: config-only; split check: …`) as the exemption |
| `ceremony-check` | a "ceremony check: …" statement | the matched line. A **change-size** decision, not a review decision — deliberately not the same kind as `triviality` |
| `class-check` | a "class check: round N on <surface> — enumerating the state space / deferring to follow-up, merging" statement (markers v21), in prose or as a leading `# class check: …` comment on a Bash command (v45) — minted only when the line STATES the decision (`parseFixLoopStatement`): the round opening the clause and, directly after the separator that follows the round and surface, `enumerating`/`enumerated`/`deferring`/`deferred` (Norwegian `enumererer`/`enumererte`/`enumerert`, `utsetter`/`utsatte`/`utsatt`). A pasted rule, a negation (`— not enumerating yet`), a noun (`no enumeration needed`), narration ("class check held") or a promise ("I'll enumerate") mints nothing; nor does the mandate's own template (`<surface>`, `<mechanism…>`, `round N`) outside a code span | up to 512 bytes FROM the match: the text the mint was decided on, which the ledger re-reads. A fix-LOOP decision: never associated with a merge, queried off `pipeline_event` like `gate-verify`, and counted as `compliance.classChecks`, one per (session, scope, round, surface), where two surfaces are one when one's content words contain the other's; two strong scopes stated before the round (`class check (muninn #702 round 3)`, `(P3 fix round 3)`) keep two checks apart whatever their surfaces, and a weak or missing scope folds as before (markers v34). Since **markers v24** both checks parse one normalized text (each code span becomes one token of its word characters, a bracket over 60 characters becomes `(…)`), mint on the whole line, and, when the 512-byte quote would cut the verb, store that text cut clause by clause from its middle, minting nothing when no cut re-reads as the line's own statement; `klassesjekk` joins, a round may sit away from the phrase (`a 4th behavior patch`, `a fourth time`) when the verb comes with its subject (`So I'm removing that surface`), and replacing or removing reads as `rebuild` when its object is the surface, approach, design, PR or slice, `enumerate` when it replaces the patches with a map, list or enumeration, and `patch` otherwise. On that subject path the round is 3 or later and no negation or condition (`not`, `never`, `until`, `if`, `would`, `means`, …) sits between the phrase and the verb; text inside quotation marks never mints. Since **markers v30** the round may also be a count of rounds that states the surface's own consecutive rounds — `three rounds in a row`, `three rounds running`, `tre runder på rad`, or `three rounds on <surface>` with a definite surface — opening the clause (`Class check: three rounds on the lexer — enumerating`) or in the phrase's own sentence (`Class check (D6 has needed a fix in three rounds in a row): … I'm replacing that patch with a narrower rule`); a total, a remainder or a limit (`allows three rounds`, `seven rounds left`, `three rounds on the lexer remaining`, `three rounds on one surface`) is not a round, on either path, and neither is a count whose `on` surface is a number, a plural `surfaces`/`files`, `other`/`unrelated` or only a pronoun (`on 1 surface`, `on unrelated files`, `in a row on this`). Replacing the patch (`erstatter lappen`) with a non-patch object is a rebuild; replacing it with another patch or nothing named, and removing it, are `patch`. A hedge's sentence does not end at `e.g.`, `i.e.`, `vs.` or `etc.` |
| `rebuild-check` | a "rebuild check: PR N — D decisions, S slice-changing — rebuilding because … / patching because S = 0" statement (markers v21, `fable-orchestrate/SKILL.md`), in prose or as a leading `# rebuild check: …` comment on a Bash command (v45) — minted only when the line states D, S (`0 slice-changing`, `S = 0`) and, directly after the separator that follows the counts, `patching`/`rebuilding` (Norwegian `lapper`/`bygger om`); `— no rebuild needed` and `. Not patching yet` mint nothing | up to 512 bytes from the match, counted as `compliance.rebuildChecks`, one per (session, PR or slice as spelled, stated round, D, S). Same template refusal (`PR N`, `D decisions`, `S slice-changing`). Since markers v24 D is the number directly before `decisions` (`PR #594 has 4 decisions` is 4, not 594), and `, so any fix rounds patch it` reads as patching; the verb may also sit anywhere after the counts (the first with no negation before it; a promise such as `waiting` or `after` refuses it), and a PR named by `#N` or URL before the counts beats a campaign index (`PR 3 (#649)` is #649). Since markers v30 S also reads as `0 of them change what the slice asked for` (or the singular `1 of them changes …`) |
| `fix-recheck` | a "re-check (<scope> fix round N batch B): M remaining, A still apply, X dropped, W rewritten" statement (markers v33, skills 55c2889) — stated before batch 2 or later of a fix round, at a line or sentence opening, optionally after a gate label (`Gate:`, `**Status:**`, the `GATE_LABEL` set) or a self-label (`Re-check:`, `Re-check stated:`, `Re-check now —`); a free word (`Now`, `Next`), a negation (`No`, `Never`, `If`) or an abbreviation (`e.g.`, `i.e.`, `cf.`, `vs.`) before it mints nothing. Minted only when `parseRecheckStatement` reads it: a batch is stated, A + X = M and W ≤ A. The scope and batch are the verify line's grammar (`VERIFY_ROUND_SCOPE`, `VERIFY_BATCH`). Never associated with a merge; the ledger counts it (the line is optional since v39, which retired the `recheck-unstated` flag). |
| `gate-verify` | a "verify pass (fix round N): …" / "verify pass skipped: …" statement — the fix-round verify mandate (2026-08-27, markers v9). It is read off assistant prose and off a leading `# verify: <line>` comment on two tool calls: an `opus-implementer` launch's prompt (**markers v40**, round-20 E8) and any Bash command, whatever its result (**markers v43**). Only the leading comment lines count (blank lines and, since **markers v45**, `# rebuild check:` and `# class check:` lines allowed, the first other line ends them), the text after `verify:` is read by the prose grammar (`gatesInLine`), and each one mints its own row keyed on the call's `tool_use_id` (`leadingVerifyComments`, `verifyCommentStatements`); on any other agent type the comment mints nothing, and under a command's `# gate:` line it is a copy. Since **markers v24** the mandated shape is `verify pass (<scope> fix round N, K items): …`; since **markers v28** a finding set of more than 3 findings runs as batches and the line names one, `verify pass (<scope> fix round N batch B, K items): …` (B 1–99; `fix round N` counts finding sets) — a batch keys apart from the other batches of its round, the class check and the stop rule read N only (the `verify-unstated` flag reads B to keep a fan-out's launches apart), a line without `batch` reads exactly as at v27, and a batch token joined by whitespace (NBSP included) or a comma, or bracketed as `(batch B)`, may carry a total (`B/T`, `B of T`); any other `batch` in the bracket after the round (`batch 0`, `batch-2`, `1batch`, `batches`, `batch 2.5`, one after the items, a second one, one with no N, one after or inside a nested bracket at any depth such as `(fix round 1 (P3), batch 2)` or `(fix round 1 ((P3 batch 2)))`, one past a dash inside the bracket) refuses the line on both ends, on the `verify pass skipped` forms too — one bracket scanner, `verifyBatchRefused`, that the extractor and `parseVerifyStatements` both call; since **markers v34** (D7, issue #260) a verify round keys on (session, scope, round, batch) — a strong scope as written and normalized, a weak or absent one by v27's unscoped key — and nothing folds one key into another: a batchless line and a batched line of one round are two rounds, and so are a scoped line and its unscoped restatement (v28–v33 absorbed both into one finding set). A scoped line of an agreeing tally restates its round, except since **markers v43** when it answers another verify pass: see [equal tallies](#equal-tallies-on-one-target); the scope is a PR (every spelling of one PR keys alike — URL, `#250`, `PR 250`, `PR#250`, `claude-usage #250`, `claude-usage#250`, `claude-usage PR 250`, `RuneLind/claude-usage#250` — except that a bare `#250` keeps apart from `<repo> #250` when the session names #250 in two repos), a branch (`<owner>/<repo>@<branch>`), a commit (`<repo>@<sha>`, 7–40 hex, markers v30, keyed `rev:`), or ONE slice token of letters, digits and hyphens in any case (`plan-card`, `S1`, `p3`), a letters-only token only when the bracket states `K items`, and never a negation (`skipped`, `no`, `not`, `never`, `no-op`, `not-run`, `non-blocking`, `never-ran`). A PR, a branch, a commit or a slice token with a digit (`P3`, `S1`, `v24`) is a STRONG scope; any other slice (`plan-card`, `closing`, `follow-up`, `PR A`) is WEAK (fix round 2): it is shown, but the dedup keys it as unscoped (it folds with an unscoped or weak statement of its round and tally, never into a strongly scoped round, and a re-tally is a second round) and since markers v30 it pairs with a `verify-unstated` launch only as `verify-unmatched`; a scope may also follow the items (`(fix round 1, 3 items, claude-usage #250)`) or a skip's bracket (a skip reads its scope from the bracket's head only), and the text from the round's number to the terminator may run 120 characters on both ends (`VERIFY_RUN`, v28 fix round 2; `://` in a URL is not a terminator, and a quotation mark ends the run; since markers v30 the `verify pass skipped` branch mints only when that terminator follows, as the parser requires), and `(<name> class-check sweep, …)` / `(class-check sweep, P1)` is round 3. Since **markers v11** the round may be SCOPED inside the bracket — `verify pass (#481 fix round 5): …`, `**verify pass (PR #16, fix round 2)**: …`, `verify pass (muninn #470 fix round 1): …` — because a session landing two PRs states two of these lines and the bare form cannot tell them apart (18 corpus statements were lost to that bracket alone). What may sit there is a TARGET, not free text, and every target CARRIES A NUMBER: one or two comma-joined tokens shaped `#481`, `PR #16`, `PR#16` or a repo-qualified `muninn #470` / `acme/meadow-api #12` (repo token at most 31 characters). Because a target must contain `#` and a digit, no alphabetic token can pass **unless it is immediately followed by `#` and a digit**, so a bare negation or narrative (`verify pass (skipped fix round 2): …`, `verify pass (omitted fix round 2): …`, `verify pass (there was no fix round here): …`) cannot mint the compliance fact it denies — this kind is read as a FACT rather than as evidence, so it is fail-CLOSED against those rather than behind an enumerated stoplist. The **residual is declared, not closed**: a negation word used as a repo NAME beside an issue number still mints (`verify pass (not #1 fix round 2): …`, `(never #1 …)`, `(deferred #193 …)`), which is a narrower surface than the stoplist's because it needs a fabricated `#N`. Pinned as minting in `VERIFY_RESIDUAL_ADMITTED`. The price is a deliberate −3 on recall: three corpus lines scope their round with a BARE repo name (`verify pass (huginn fix round 1)` and two more) and no longer mint. **Markers v12 adds the kind's first NARROWING**, and it is the mandate's own grammar rather than a list of ways to say "later": a PASS statement mints only when its **value slot opens with a count** — `\d+ findings` / `\d+ funn`, past an emphasis run and up to four spaces on either side — because the mandated line puts the count first and a promise has none. `verify pass (fix round 4): pending — dispatching now` is a promise, not a negation, so every v9/v11 guard passed it and the round-9 audit counted four such rows claiming a pass that had not run. The lookahead is asked over a run that EXCLUDES the terminators, so it reads the statement's own slot and cannot backtrack to a later colon. The `skipped` branch states a reason rather than a tally, so it keeps a promise STOPLIST — asked the same terminator-bounded way, which is what closes the em-dash spelling there. The value slot may also open with a stated SKIP (`verify pass (fix round 6): skipped — docs-only`, and the `(fix round 2) skipped:` spelling where the word sits before the terminator) — a decision rather than a tally, ten such lines in the local corpus. **A COUNT WINS over a skip word in the statement's prose**, so `(fix round 3) on the PR whose CI everyone skipped: 4 findings` keeps its tally. Since **markers v12 / fix round 3** the whole value slot — its terminator, its two value alternatives, the join class a reason follows it across and the width of the run before it — is ONE set of exported source strings in `pipeline-ledger.ts` that the extractor and `parseVerifyStatements` both compose from, so a promise refused on one end cannot mint on the other; a structural test asserts both compiled sources still contain the shared pieces. The count may carry up to two short words before its noun (`0 new findings`), which keeps the slot opening on a digit. Two residuals are declared: a promise stated PAST the count (`verify pass (fix round 2): 3 findings pending`) mints, because no shape rule tells a provisional count from a final one — pinned as admitted in `VERIFY_COUNT_RESIDUAL_ADMITTED`; and two corpus lines that state a real result without opening on the count (`running the suite surfaced 1 finding`) stop minting — a deliberate recall loss, taken because the alternative is a judgment call about which prose openings are results. **The DEFECT SLOT needs no phrase change** — the mandated line grew `X findings, D defects` (round-9 R9-2) and the marker's tail ends at the colon, so the slot is free text here and is read on the query side by `parseVerifyStatements`. **Markers v13** adds one target spelling and two query-side rules (round-10 R10-3 and R10-5). The scope bracket now also accepts a PR named as a full URL — `verify pass (https://github.com/owner/repo/pull/470 fix round 1): …` — which is the form the 2026-09-16 clickable-link rule mandates; the bare `owner/repo#470` spelling already passed the v11 grammar. On the query side, a line stating an INERT-FIX count beside D (`0 defects, 2 inert fixes`, `0 defects and 2 inert fixes`, `0 defekter, 1 inert fiks`) folds that count INTO D, because the contract defines D as the defects *and* inert fixes the remedy introduced; the separator may be a comma or the bare conjunction, the clause is read off the token that follows D exactly as D is read off the token that follows the findings count, and the defect noun may now carry up to two short words (`0 production defects`) the way the findings noun already could. How many rounds reached their D that way is reported as `compliance.verifyInertFolded`, because a correct fold is otherwise indistinguishable from a round that stated the summed number itself. A line stating inert fixes with NO defect slot states no D: the count is parsed and `defects` stays null, since inventing a D would put a statement into the injection rate's denominator that its author did not put there. And duplicate statements of ONE round collapse for the compliance counts, keyed on (session, normalized PR scope, round, pass-or-skip, findings, defects) with the LAST statement winning and the raw count reported beside them (`compliance.verifyStatements`) so the fold is visible. The scope is normalized to the (repo, PR) pairs it names, so `verify pass (widget #470 fix round 1)` and the same round written as a URL are one round. The DISPOSITION is the only field left out of the key, because it is the only field a restatement may reword: v13 keyed a numbered round on its number alone, which also folded two DIFFERENT PRs' round 1 in one session — classified over this laptop's window that erased 20 real rounds, 15 of them carrying D > 0, and it removes them from the injection numerator faster than from its denominator. The residual is declared in both directions: a round whose tally a recap CORRECTS counts twice (nothing in a stored quote says which statement is the correction, and over-stating a denominator is the safe direction), and two genuinely distinct rounds a session numbers the same, states with no PR scope AND tallies identically still fold. Measured over this laptop's window after the re-key: 176 statements fold to 98 rounds and 34 skips, all 98 rounds carry the defect slot, and the injection rate is 58 of 98 (59.2%) against 75 of 136 (55.1%) on the `origin/main` rebuild of the same copy — the rate RISES because the rounds the old key erased were disproportionately the ones carrying D > 0. Two rounds reached their D by folding a stated inert-fix count. **Markers v15** adds the INJECTED slot, read on the query side only: `X findings, D defects (I injected)` (Norwegian `(I innført)`), where I counts the defects the fix round itself introduced and D keeps counting every production defect or inert fix the pass found, pre-existing ones included (round-11 R11-5 — D had been scoring a defect already on `origin/main` as an injection). The slot must follow D directly, a line without it parses exactly as before, and I > D (compared after the inert fold) is refused as unreadable rather than stored. I joins the dedup key, and the rounds that state it are `compliance.verifyWithInjectedSlot`, those with I > 0 `compliance.verifyInjectedRounds`. **Markers v21** (round-12 R12-5) admits a campaign SLICE as the scope — `verify pass (P8 fix round 2): …`, `PR D`, `slice 4b` (`VERIFY_SLICE_TARGET`; `P<n>` and `PR <capital>` case-sensitive) — keyed as `slice:p8`, and reads `PR 626` as the PR `#626`; reads `(0 injected, <note>)` as I; reads the full template written around a skip (`0 findings, 0 defects (0 injected) — red→green 0/0 — verify pass skipped: …`, nothing but `— red→green 0/0 —` or `n/a` between) as one skip carrying the round; reads the round a skip names (`verify pass skipped (fix round 4):`, `… (fix round 3)`); and reworks the dedup (`dedupVerifyStatements`): a key splits into two rounds where a landed or UI-composed merge of the session lies between two line-opening statements, unless the later one sits in a RECAP block (two or more restated rounds in one message), and a round-less skip is placed by merges and time — a new skip after a merge or more than 5 min after the last one, the same skip restated inside that, or the skip a later round-naming line restates within 20 min. **Markers v34** (round-15 P2) drops that 20-min window: a round-naming skip restates the round-less one only when both state the same reason (`comments only`, cut at the first dash, bracket or punctuation) with no merge between, at any distance (D7 keeps identical restatements deduped; 7 sessions in the 90 days before round 15), and widens the grammar by literal shapes only: a named slice and one slice token are one scope (`meadow-kode-wiki M fix round 1`; a capital letter or a `P`-token, weak without a digit; the first token is repo-shaped — a letter first, a `-`, `.` or `_` in it, and no `round-2`, `batch-2` or `fix-round` shape — so `the P3`, `muninn P3` and `round-2 P3` mint nothing; whitespace inside the scope collapses to one space in its key); `D defects (I injected) of X findings` is a second value order, the injected bracket required; `class check` spells `class-check sweep` in the round slot (round 3, unless the bracket states the round: `class check round 4`, `class check fix round 2`, `class check of fix round 2`; a bare number, `class check 2`, refuses rather than guess); and a skip with no reason — after emphasis, quotes, brackets and punctuation, a first word `none`, `n/a` or `nothing` whatever follows it (`skipped: none — docs only`), or nothing but an optional `no` up to the line's end (`skipped:`, `skipped: -`, `skipped: no.`) — or a promise right after `skipped`, mints no skip on either end, while any word after a `no` is a reason (`skipped: no production code` mints; orchestrator ruling, Rune to confirm); a refused skip after the full template leaves its zero pass standing. | the matched line. Not associable and not in `pipeline_gate_event` — an atomic fact queried straight off `pipeline_event`, window-bounded, which is what `LedgerInput.verifyEvents` does |
| `ci-paused` | assistant prose, a Bash command, a reviewer's launch prompt, or a **publishing** heredoc body (`gh …`/`pbcopy`, never `cat > file`) | 512 B *around* the match — the phrase is a clause deep inside a long line, and a quote cut from the front showed everything except it |
| `review-launch` | an **Agent** `tool_use` whose `subagent_type` is a reviewer **or** whose launch prompt opens with the verify template (`isReviewLaunchPrompt`); before `CLAUDE_REVIEWER_TYPE_CUTOFF` a Claude launch reads the frozen v34 rules instead (`legacyReviewLaunchPrompt`), and before `OPENCODE_GENERAL_REVIEW_CUTOFF` an opencode `general` launch with a real `Review target:` line counts too — see [who counts as a reviewer](#who-counts-as-a-reviewer) | the launch prompt and any `#N` in it — the prompt exists nowhere else (`agent_links.description` is 80 chars). Since markers v29 (#254) a `Review target:` line alone makes no review: a brief counts when the type is a reviewer, or when its first line after the leading target block (skills `037117a`; the leading block only, so a template pasted after other text, quoted with `>` or fenced is no declaration) opens the verify template (`VERIFY_TEMPLATE_OPEN_RE`: `Adversarial verify of fix round`, the same with a scope or one word before `fix round` (`Adversarial verify of P3 fix round`), either with `scoped` before `verify` (v44), `Scoped verify pass` or `Closing verify pass`) or a review role; the two E4 openers `Fresh verifier` and `You are a fresh verifier` count for silence flags only (`VERIFY_LAUNCH_OPEN_RE`, ruling N7), never for review credit, so a brief whose only review signal is one of them is no review launch; an implementer type (`opus-implementer`) never counts (`isReviewLaunch`). A brief with target lines stores those refs ONLY, their repo token marked declared (`=owner/repo`; a `owner/repo@branch` target stores no PR and is credited through the PR whose head it was, or became by a `branch-rename`; since v41 a block naming PRs and branches stores both, PRs first). A bare `#N` numbering an item of the brief's own list, an ordinal whose second number continues the count (`#6/10`, `#6 of 10`, `#6–10`; `#632 - 3 findings` stays a PR) or one after an item word (`finding #2`, `Check #1`; a verb-shaped word before a number past 99, `check #633`, stays a PR) is not read as a PR |
| `campaign-skill` | a `/fable-orchestrate` invocation, in **both** shapes: a `Skill` `tool_use` block and the typed slash command's `<command-name>` envelope | the skill name, or the typed line. The session declaring itself a campaign |
| `review-typed` | the user TYPED `/code-review`, in a **user** entry — the one exception to noise defense 2 | the typed line. Both CLI envelope shapes: the `<command-name>/code-review</command-name>` wrapper (28 of 43 corpus invocations, all ≤ 2026-07-24) and the bare `/code-review medium` line (the only shape since 2026-07-29). Since v22 the arguments place it (`codeReviewArgsTarget`): one event per PR they name (repo token `=owner/repo`, `=~word` for the word before a bare `#N` — used when it resolves to a repo — or `=`), the old event with no token for arguments naming no PR (the clock window, as ruled 2026-10-03), and one event with token `=!` for a leading `Review target:` block naming no PR (markers v37), which credits no merge and shows on no ledger row or count. The PR forms: leading `Review target:` lines, PR URLs and `owner/repo#N` anywhere unless a target line parsed (a parsed line says what was reviewed, so a branch or commit on it credits nothing, and a later URL does not override it), `#N` and `PR N` anywhere when no target block leads, or a leading number of at most 5 digits |
| `review-skill` | the MODEL started `/code-review` — the `Skill` tool_**result** in a **user** entry (markers v18), non-meta, non-sidechain, not `is_error`, with `toolUseResult.commandName === "code-review"` and exactly one tool_result block (the field is per entry; a Bash result printing the same line has no `commandName`) | the result text. Two CLI shapes: `Launching skill: code-review` as the whole content (90 corpus results, inline era 2026-05 → 07) and `Skill "code-review" launched (forked execution, …` (5, 2026-10-01). Read from the result so no tool_use pairing is needed across a read boundary. Only `code-review` counts: not the plugin `code-review:code-review`, not `review` (every corpus result predates its 2.1.223 alias), not `simplify`. Associated with a merge like `review-typed` (`ReviewState.modelRun`), through its `review-skill-target` events |
| `review-skill-target` | the `Skill` **tool_use** of a model-started `/code-review` (markers v22), keyed on the call's id | its `args`. One event per PR they name; args naming no PR mint none and the run keeps the clock window, and a leading `Review target:` block naming no PR mints one with token `=!`, which credits no merge (v37). Minted from the call because the result carries no arguments; the ledger joins it to `review-skill` by `tool_use_id`. A forked run's finders (`review_run.parent_agent_id`, read off `agent-<id>.meta.json`) and the run's own verdict take the run's placement — its PRs from the run's launch time, or the clock row the run took |
| `review-fork` | the `<forked-skill-launch>` **system** entry the CLI writes after a typed `/code-review` that ran forked (fix round 1) | the launch's description; `tool_use_id` holds the FORK's agent id. The ledger ties it to the `review-typed` it follows (within `REVIEW_FORK_LINK_SEC`), so the fork's verdict and its finders' take that typed run's placement. A fork agent's own orphan verdict (`review_run.is_fork`, `isFork` in its meta; NULL until a meta file is read) credits nothing |
| `hook-refused` | (markers v39) an `is_error` tool_result whose text OPENS with a gate hook's refusal (`hookRefusal`): the merge gate's `DENIAL_RE`, or the verify gate's `Launch DENIED`, in Claude Code's `PreToolUse:<tool> hook error:` wrapper; in opencode a part in `error` whose `state.error` opens with the merge-gate or verify plugin's bare refusal | the refused call's `tool_use_id` (an opencode part id) and the refusal. The call's own rows stay; the store reads a refused `review-launch` as no review and no verify launch, and a refused command's `# gate:` line as no gate (`notHookRefused`). Cases: `test/fixtures/hook-refusal-cases.json` |
| `review-target-malformed` | a `Review target:` line in a review launch's leading block whose ref does not parse (markers v26) — `Review target: claude-skills branch r12-hook, uncommitted…` | the line; `tool_use_id` is the launch's. A compliance fact queried off `pipeline_event`, never associated. Since v37 a block with no parsed line stores its launch as a declaration of nothing (`=`), which reaches neither the clock nor the prose rules |
| `branch-rename` | (markers v41) a Bash block running `git [-C <dir>] branch -m\|-M\|--move <old> <new>` at command position, both names literal (`branchRenames`), its options read as git 2.54's parse-options reads `git branch`'s (`branchMoveArgs`, fix round 2 batch 3: unique long prefixes, `--no-` forms that clear what they negate, `-r`/`-a` beside a move, `--` and `--end-of-options`, values validated; a spelling table is checked against real git); the one-name form names no old branch and mints nothing | `repo` = `<old>:<new> <repo key>` (the repo it ran in: `-C <dir>` applied from where the shell stood, else the shell's directory, a literal relative `cd` resolved against it; `<old>:<new>` alone when that cannot be read: `pushd`, `popd`, `cd -`, `cd $VAR`, a bare or nested `cd`, `builtin cd`, `eval`; an opencode workdir in no known repo keys as its own path), no PR. Followed only once its result mints **`branch-rename-ok`** (same `tool_use_id`: the command ran by rule C, `renameResultRan` — no denial, kill, interrupt or background start, and either git did not complain (stderr visible, the result not truncated, no `fatal:` line but git's own config-file one, and unguarded or with a clean exit that is the rename's own) or the output shows `On branch <new>`, `* <new>` or `## <new>`; the open cases are claude-usage #333) and no `hook-refused`; a denied or failed rename renamed nothing. The ledger follows a branch target through the renames of its launch's own session made in the target's repo (the key canonicalises to exactly the target's repo: `repoPaths` aliases and the worktree folds, no last-segment match) at or after the launch (`targetRenameChain`, the store's walk too; at most 8 hops) and credits a merged PR only when its head is the name the branch carried at that PR's merge time (its `mergedAt`: GitHub's head does not move when the local branch is renamed later, so a rename after the merge leaves the credit alone), an open PR by the name it carries now, the chain's end: a name renamed away before the merge no longer credits. The store loads them per launch session and lets the branch reaches find a launch whose old name renames into a merged PR's head |

#### Equal tallies on one target

Several verify passes on one target and round, one per page or file, often tie
at 0 findings and 0 defects. Since **markers v43** `separateVerifyLines` decides
which tied lines are rounds of their own; its doc comment has the full
rule, and `test/fixtures/verify-statement-cases.json` pins it.

A PASS is a verify launch (a `Review target:` block, then the verify template's
opening or a `fix round N` within 300 characters), or several with one target,
round and batch: a launch joins the pass while it is within 120 s of the first
and no member has handed back yet. It is answerable from the earliest
`review_run.timestamp` of any member. A session's strongly scoped lines, skips
included unless they state no round, are walked in time order:

- A line whose tally agrees with no round of its key opens a round.
- A line that ties with one opens a new round only when an unanswered pass that
  matches it (scope, repo, round and batch) came back before it and after the
  latest earlier row holding a statement it repeats. Otherwise it folds.
- A line that opens a round answers one such pass: first one whose brief states
  the line's batch, then the earliest back.
- A scoped skip that restates a round-less one adds no round and answers nothing.

A line REPEATS an earlier statement of its key when their counts agree and it only
leaves words out: any before the end of the counts (`2 items`, a page named in the
bracket), or the last ones after them. A word the earlier line lacks there makes it
new. No spelling of the scope, round or batch is such a word, nor are the form's own
(`verify pass`, `fix round`, `skipped`).

A bare `#N` takes its repo from the lines up to and including it. Weakly scoped,
unscoped and round-less lines fold as before.

Residuals:

- While a pass waits, a line restated with words added after it counts as new, as
  does its copy in a recap with a joining word before the next statement, one that
  drops words earlier in its ending, and one the 512-byte quote cuts inside a word
  or later than the first. Lines that differ only after the cut read as one.
- A brief naming several PRs is answered once.
- A reviewer relaunched after dying with interim prose, or a fan-out in two waves
  with a report between them, is two passes; with one line, the other is unstated.
- `review_run` holds an agent's latest report (with a `Verdict:` line, if any), so
  a resumed agent can count as back later than it was.
- Per-page passes launched together on one target are one pass.
- A brief is read from its first 512 bytes; one with no stored `review-launch` row
  (no reviewer type, no template opening) is no pass.
- Two owners' repos of one name compare equal, and a line on a repo called `pr`
  reads as a bare number.
- A session that states one round by slice and by PR can open a round too many.
- The round key of a bare `#N` reads the whole session, so a later line on another
  repo can split it.

Two columns to read carefully:

- **`repo`** is either a GitHub `owner/repo` coordinate, when the command names
  one with `-R`/`--repo`, or a normalized project **path** — taken from a leading
  `cd /abs/path &&` when there is one, and otherwise the entry's own project.
  Real merges run as `cd <repo> && gh pr merge …` from a session whose cwd is a
  worktree or another repo, so the entry's project alone is often the wrong answer.
  **A `cd` to a strict PARENT of the entry's own project keys to the project**
  (markers v12, round-9 R9-5): `cd /Users/rune/source/private && gh pr merge 513 …`
  from a muninn session filed that merge under a directory holding a dozen
  checkouts, which names no repository, confirms against no git history and folds
  with nothing. The project is the answer because it sits UNDER the directory the
  shell stood in; where it does not, the key stands and the ledger reports it as
  `repoKeyUnresolved` instead — two checkouts under one parent are two candidate
  answers and a transcript cannot pick between them. The comparison carries the
  separator, so `/a/b` is above `/a/b/c` and not above `/a/bc`, and a `cd ~` that
  lands on the home directory takes the same route.
  **The ledger folds two spellings of one checkout** before it keys anything
  (`canonRepoKey`): a `.claude/worktrees/<id>` copy as before, and — since
  round-10 R10-4 — a HAND-MADE SIBLING worktree, `<checkout>-wt-<name>` beside
  the checkout, which is what the practice's own worktree convention produces
  (`claude-usage-wt-facts`, `muninn-wt-stamp`). It folds only onto a base this
  ledger already knows — a `repoPaths` checkout (configured or derived), or the project of a
  session in the window — so `foo-wt-bar` with no known `foo` keeps its key. Two
  claude-usage merges in the round-10 window (#207, #208) were keyed to muninn
  for want of it; on a rebuilt copy of the production database the window's four
  `-wt-` keys fold away and both rows key to claude-usage. The same round widened
  `repoKeyUnresolved` to the other kind of key that resolves to nothing: an
  `owner/repo` SLUG absent from the alias map (see `docs/api.md`).
  **A `<known>-<suffix>` checkout folds too** (round-15 R15-5, ruling E6):
  `nm-ai-grocerybot-pr14`, `nm-ai-grocerybot-gate` and `meadow-api-8359`
  fold onto `nm-ai-grocerybot` and `meadow-api`. `<known>` is the longest
  prefix that is a known checkout — a `repoPaths` checkout or the project of
  a session — and the fold happens only when the key itself is neither known
  nor a configured key, so `meadow-api-claude` (configured) and
  `meadow-e2e-tests-claude` (a project) keep theirs. A key a `cd` merely
  named does not make itself known. On the mini's 90 days this folds four
  rows: the three above and mimir-pr3's mimir #4. Only a directory folds (a
  last segment with a dot, such as `claude-usage-backup.json`, never does), and
  never onto a home container (`~`, `~/source/acme`) or a scratch directory,
  which are session projects too, unless that directory is itself a configured
  checkout: `~/dotfiles-old` folds onto a configured `~/dotfiles`. The
  extractor's `repoKeyOf` does not apply the rule, so markers output is
  unchanged. The ledger and the store's merge surfaces do, through
  `canonRepoKey`: the ledger and `mergesForSessions` (`/api/merges`) know the
  configured checkouts plus every project the merge table ever named;
  `pipelineRepoKeys` and `pipelineUnconfirmedPrs`/`pipelineMergedPrs` know the
  configured checkouts plus the window's projects. So a key that is a project
  only outside the window folds in those two and not in the ledger:
  `meadow-e2e-tests-claude` (events only in February) keys as
  `meadow-e2e-tests` there, with no row in the 90-day window to show it.
  The folds run to a fixed point, so `meadow-api-8359-wt-fix` keys as
  `meadow-api`, the same as `meadow-api-8359`.
  **The extractor folds the sibling too** (markers v15, claude-usage #210), for
  the one case the ledger cannot recover: a host where the worktree does not
  exist, so `normalizeProject` walked up past it and the row was keyed to the
  session's project (the mini filed claude-usage #209 and #212 under muninn).
  `cd <checkout>-wt-<name>` keys to `<checkout>` when the worktree is not a
  project root on the ingesting host and `<checkout>` is one; otherwise the key
  stands and the ledger fold above applies.
  **The key comes from what the command names** (markers v19, round-12 R12-1).
  `-R`/`--repo` and a PR URL argument are read from the `gh pr merge` SEGMENT
  only — up to the next unquoted `&&`, `||`, `;`, `|` or newline — so a later
  `gh workflow run -R …` in the same chain no longer keys the merge.
  Both are read on the lexer's view, so a URL inside a quoted `--subject` or
  `--body` is never the repo, and a URL counts only when it names the merged
  PR; the one quoted URL that counts is the segment's first argument (`gh pr
  merge "<url>"`, `gh pr view '<url>'`). A PR URL argument outranks `-R`, as
  it does for `gh` (#247): `gh pr merge -R other/repo <url>` keys the URL's
  repo. A backslash-continued line stays in the segment.
  **A directory key is corrected by the repo gh named for that PR in the
  session** (markers v38, round-19 D3). Two things name it: the PR URL in the
  result of a Bash call that ran `gh pr create` at a command position, when
  that result names one PR; and a `pr-link` line, which Claude Code writes
  into the main transcript for a PR the session's tools printed, a subagent's
  included (a PR a subagent created leaves no other trace there). The latest
  one at or before the row wins, with no time window. It applies after every
  rule below, to a merge that names its number and to a composition alike,
  and only where the key those rules gave is a directory that does not name
  that repo. A directory names a repo when `repoPaths` give the two one key,
  or when the directory's own name is the repo's name, whatever `repoPaths`
  say. A key that is a repo slug stands, and so does a directory that names
  the repo, so a session that creates and merges a PR in its own checkout
  stores the key it stored before v38. A `pr-link` line corrects a merge's
  key unless the command stood in a checkout, because gh resolves a merge's
  repo from the directory it runs in. The command stood in the key's
  directory when no directory change precedes the merge in the command, or
  when the last one is a `cd` the rules below read that went to that
  directory, into it, or into a worktree those rules fold onto it. A
  directory change they do not read leaves the shell's directory unknown, and
  the line corrects: `cd ~user`, a relative `cd` outside a call that has a
  `workdir`, `cd $VAR`, `cd -`, a bare `cd`, a `cd` followed by a redirect,
  `pushd` and `popd`. A directory change behind `{`, `then`, `do`, `!`, an
  assignment, `builtin`, `command` or `eval` is not seen and reads as none.
  The key is a checkout when it is a repository the reading host knows and,
  if it has a worktree's shape (`<X>-wt-<n>`, `<X>-worktrees/<n>`),
  `repoPaths` name it or `<X>` is such a repository too: `at-wt-c` is a
  project root while it exists, and the ledger folds it to `at`, which is no
  checkout. A create result corrects the key in every one of these cases, and
  both correct a composition's key from any directory.
  `cd …/at-wt-c && gh pr merge 99` (a worktree named after no checkout)
  and `cd …/claude-skills-wt-o10 && gh pr merge 25` (a worktree whose
  checkout lives elsewhere, its PR created by a subagent) key to
  `RuneLind/aksje-trader` and `RuneLind/claude-skills`. The match is by PR
  number. A session that created `S#N` and then merges or composes another
  repo's `#N` from a directory not named like `S` is keyed to `S`. A
  `pr-link` line also names PRs the session only viewed, edited or merged:
  after one for `S#N`, a composition of another repo's `#N` is keyed to `S`
  the same way, and a merge of it wherever the line corrects a merge's key.
  opencode writes no such line, so there only a create result counts. A PR
  the session has neither line for is keyed by the rules below, as before
  v38, and so is a merge that stood in a checkout when the session has only a
  `pr-link` line for its PR: a checkout under another folder name keeps that
  folder's key, which `repoPaths` resolve. A create whose command and result fall on either side of a
  scan increment pairs when the file's head is read.
  `cd <parent>/<X>-worktrees/<name>` keys to `<parent>/<X>` when `<X>` is a
  project root on the reading host (the extractor) or a repo the ledger
  already knows (`canonRepoKey`), never by shape alone. A `cd` into a strict
  parent of the entry's project keys to that parent when it is a KNOWN
  repository — a `repoPaths` checkout (key or value), a key a `merge_confirm`
  row is filed under, or, on a local root, any `.git` project root — at any
  depth (`~/dotfiles`). When nothing knows it, the parent is a repository only
  when it is a project root more than two levels below a home directory;
  otherwise (`~`, `~/source/private`) the key stays the project. A
  `squash-composed` row reads its
  repo, in order, from: a PR URL or `-R` for the same PR in the composing
  command; the `/squash-pr-message` Skill invocation's args (a PR URL, an
  `owner/repo#N`, or an absolute path of two or more segments beside a
  PR-shaped number: `#N`, `PR N`, or the bare argument after any `--flags`);
  the composing command's `cd`; a `gh pr view <N>` that named its repo by
  `-R`, URL or a preceding `cd`; an earlier composition of the same PR in the
  session that one of those keyed (the compose chain); and only then the
  entry's project; a directory key any of them gave is then corrected as
  above (v38). Every hint must be for the same PR number and from the same
  session; every hint but the chain and the v38 correction must also be within
  1,200 s before the composition. The chain has no window: it holds only keys that differ from
  the composing entry's own project, so a `cd` that resolved to the project
  (`cd /src` from `/src/a`) adds nothing to it, and the latest earlier link
  wins. An append-resume read reads the head of the file
  before it weighs any hint, so the answer does not depend on where the scan
  increment split the file. A composition is `pbcopy` or the clipboard skill's
  `clip.sh` (in any case; `pbcopy` in lower case only, since `PbCopy` pastes)
  at command position with a heredoc whose first line — after a
  leading `# gate:` line, and with `<<-` tabs stripped — is a squash subject:
  the merge-gate hook's own rule. A squash subject is one line that ends in
  `(#N)` after a title of at most 256 characters, GitHub's title limit
  (markers v38, round-19 D3; the bound was 90, and muninn #865's 92-character
  subject minted no compose event). Since markers v36 (round-16 R16-2) a literal
  `printf` or `echo` piped into the copy is read the same way, on what it
  prints: the command right before the `|`, or the first command of a
  `{ …; }` or `( … )` group there (`{ printf '<subject (#N)>\n\n'; cat body;
  } | pbcopy`, `printf '%s' '<subject (#N)>' | clip.sh`). printf's `%s`, `%d`,
  `%b` and `%%` are read and its format is reused while arguments remain; any
  other conversion, or a word with an expansion, reads as no composition.
- **`pr_number` on a `merge-cmd` row has two sources, both in the command
  itself, and the second one is SCOPED.** The verb's own argument first
  (`gh pr merge 113 …`), and it always wins. When there is none — `gh pr merge
  --squash` merges the *current branch* — the merge's own `--subject`, which the
  squash convention ends in `(#N)`, is read **only if the same compound command
  ran `gh pr create` before it** (`subjectPrNumber`, markers v6): that is the
  create&&merge shape, where the subject was composed for a PR the command itself
  just opened. A bare unnumbered merge stays **NULL**, because a subject's
  trailing `(#N)` is just as often a *reference* (a revert, a follow-up, an
  issue) and a row wearing another PR's number folds with that PR's events and
  sends `confirmMerge` after the wrong commit — the honest state, not a guess.
  Inside the scope the `--subject` is taken as a whole argument **token** of the
  merge's own **stage** (`mergeSubjectArg`, shared with the ledger's confirm
  side), so a `--subject` that is text inside a `--body`, an earlier
  `gh pr create --title`, or anything after the next `&&`/`;`/`|`/uncontinued
  newline — a later merge included — cannot supply it, and the value must still
  be subject-*shaped*. Two things are **not** stage breaks (markers v7, both
  fail-to-NULL before it): a `;`/`&`/`|` inside a command **substitution**
  (`--body $(git log | head -1)`) and one inside a **redirection** token
  (`gh pr merge --squash 2>&1 --subject "…"`) — each is one word to the shell.
  The scope gate looks for `gh pr create` at command
  position on a **quote-masked** view of the text, since `\n` and `;` are both
  command position and both legal inside a quoted argument; it does not ask which
  *repository* that create was for. **The verb itself is located on that same
  masked view** (v7): on the raw command the first match could be a `gh pr merge`
  *inside* a quoted string, which took the row, took the fake `--subject`'s
  number, and hid the real merge beside it. And the mask understands
  backslash-escaped quotes inside double quotes (v7) — without that it desynced
  at a `\"` and exposed the middle of one quoted argument as command position,
  which satisfied this scope gate on a `gh pr create` that never ran. Masking
  only ever removes text and preserves length, so the *scope* reading fails
  toward NULL and every offset still indexes the original. **Since markers v15
  the view is one lexer's** (`lexCommand`): the same walk that cuts heredoc
  bodies blanks quoted spans (`'…'`, `"…"`, `$'…'`), word-start `#` comments
  and backslash-escaped characters, and opens a heredoc (`<<EOF`, `<<-'EOF'`,
  `<<\EOF`) only outside quotes, with `$(…)` inside double quotes a fresh
  context. A second mask used to decide the verb and disagreed with the lexer:
  an apostrophe in a comment paired with the `'` of `--body "$(cat <<'EOF'`
  and blanked a real merge (aksje-trader #23). A command the shell would reject,
  because a quote never closes, is read as the shell reads it: the verb is
  searched for only in the lines BEFORE the line that opens the unclosed quote,
  since `bash -c "echo don't && echo RAN"` runs nothing and prints only the
  error (v15 fix round 2; round 1 read `don't` as a literal and minted merges
  that never ran). A seeded 512-byte window is the one exception: its open
  quote is the cap's cut, so the seed reads it without the cut; a window whose
  64-byte lead starts inside a quoted span is re-read from just past each quote
  character until a verb is found (v27 fix round 1) — only for a row extracted
  before v27, with no `verb-flags` sidecar (fix round 2: on a v27 row the
  re-read found a verb inside a `--body` text). A row with the sidecar takes its
  flags from there, and since v32 its landed expectation too, so a v32 seed
  never reads the quote (#256: huginn #96 and muninn #565 lost their own
  `--subject` on a resumed read); a v27–v31 sidecar has no landed line, and
  the seed reads that row's quote for it once, without the re-read. Raw text is the
  phantom class — `echo "\ngh pr merge 999 --squash"`, and a hook-test payload
  that minted a "skills #551" merge (v15).
  **Three populations, re-measured whole 2026-08-13** over the local corpus,
  because they were quoted against each other at five values while v6 and v7
  landed: **26,938 files** walked (19,104 main transcripts, 7,834 subagent);
  **771 merge-bearing Bash blocks** under the extractor's own predicate — the
  command truncated to the marker cap with heredoc *bodies stripped* — of which
  762 are in a main transcript (811 with the bodies left in, which is what the
  "799" counted); and **751 stored `merge-cmd` rows**, fewer than the 762 because
  a uuid replayed by a resumed transcript is one row. Of the 751: 7 are
  unnumbered, 3 of them create&&merge, **0** state a `--subject` at all — so the
  subject rule changes no row in this tree and its evidence is the checked-in
  `pr119` fixture. The shapes the v7 command fixes repair are *common* — over
  the 751 stored quotes, 448 carry a redirect token, 36 a `$(… | …)` and 42 a
  `\"` (69 of the 771 whole commands do) — and the readings are nonetheless
  **identical**: 751 of 751 agreeing on the same 187 subjects and 0
  rows changing `pr_number`, `repo` or `quote`, while 39 of the 751 masks now
  differ. What the fixes close is therefore reachable rather than realised: the
  proven commands are in `test/pipeline-markers.test.ts`. Where both sources exist they agree on 171 of 171 corpus merges. The
  canonical `…/pull/N` URL that `gh pr create` prints is deliberately **not** a
  third source: it arrives in the tool_*result*, one entry after the `merge-cmd`
  row is written, so it could only ever land on `merge-ok` — whose `pr_number`
  the ledger reads for nothing.
- **`pr_number` on a `gate-campaign` row is the campaign INDEX** from `PR 3/6` —
  the third PR of *this campaign*, not GitHub's #3. Never join it against a
  merge's `pr_number`.

**The gate on the merge COMMAND (markers v13, round-10 R10-1).** Since the R9-1
deny hook (`~/.claude/skills/hooks/merge-gate-deny.sh`) the mandated gate line
also rides on the merge command itself, as a leading `# gate: <line>` comment —
prose written in the same turn as a merge is not in the transcript when the hook
runs, so a transcript-only check denied every autonomous merge. The round-10
audit measured the adoption across both hosts as 43 of 43 merge invocations
carrying the comment, with the hook denying none of them and 14 landed merges
stating the gate in no other channel, while this ledger — reading prose only —
scored gated coverage at 24 of 36. (Read on this laptop's transcripts alone,
where the numbers below were re-measured, the same window holds 39 `# gate:`
comments over 52 `merge-cmd` rows: the audit's population is the two hosts
together, and a single-host rebuild will not reproduce its share.)

Two things follow, and the first one is a bug fix rather than a widening:

- **The leading `#` comment lines are BLANKED before the heredoc split and the
  quote mask.** A shell comment is never a quoted span and the mask read one as
  if it were: an apostrophe in the gate line opened a single-quoted span that the
  `--body`'s own apostrophe CLOSED, so the mask did not desync, the raw-text
  fallback (retired in v15) never fired, and the real
  verb sat inside the blanked span. Two landed merges (muninn #550, #555) minted
  no row at all — no merge, no gates, and for #550 no campaign row for its
  session. Blanked and not removed, so every offset downstream still indexes the
  same string. Leading only: a full-line `#` further down may be inside a quoted
  argument or a heredoc body, and both are real shapes here.
- **The gate kinds in that comment mint, on the merge's own `tool_use_id`.** The
  comment is read with the SAME line grammar prose is read with — the marker
  anchors, the mid-line clause rescan and its quotation guard, one function
  (`gatesInLine`) for both — and only the five kinds the hook's shapes cover
  (`gate-review-floor`, `gate-split-check`, `gate-campaign`, `gate-closing`,
  `triviality`); `gate-verify` and `ceremony-check` are statements about a fix
  round and a change size and are not on the hook's list. A `# gate:` line
  never mints `gate-verify`; its tool-call channel is a leading
  `# verify:` comment on an `opus-implementer` launch (v40) or on any Bash
  command (v43), the merge command included when the comment comes before the
  `# gate:` line (the `gate-verify` row above). BOTH of the hook's own
  tests are mirrored: the comment must state one of its four PHRASES
  (`campaign gate PR`, `closing gate`, `review floor`, `review skipped:`, case
  insensitive), and TEMPLATE text is refused — a comment carrying `<mechanism`,
  `#X`, `#N`, `N/M` or (v32) a `<lowercase>` placeholder such as `<hours>` is
  the shape being quoted, not stated. The phrase test is
  not decoration: the hook DENIES a merge whose comment states only a split
  check, so such a comment can only sit beside a merge that ran on other
  evidence, and minting a gate off it credits the merge with the statement the
  mechanism rejected. A `# gate:` comment on a command that merges nothing mints
  nothing, because the comment only ever claims a gate for the merge it rides
  on.
- **Markers v17: every merge-carried line mints in this channel, with `;` or
  ` — ` joins.** Since skills `b5d0d24` the comment is THE statement for the
  lines a merge carries, with no prose duplicate required. Three mandated shapes
  did not mint there: a `CI paused — review is the only gate` clause (the
  comment is blanked out of the text the command-wide ci-paused scan reads, so
  it is now scanned on its own), a split check joined to a review floor or a
  triviality line with ` — `, and the enumerating closing gate on a campaign's
  last merge (`campaign gate PR M/M: …; split check: …; closing gate: PR 1/M —
  …`) joined with ` — `. The last two minted in neither channel; both are now
  mid-line clauses of the line they ride on, read only where they OPEN a clause
  (after a `;`, a dash or a sentence end): read anywhere, the replay minted a
  split check off "…so no split check. Docs: …". `test/fixtures/gate-shapes.json`
  names each entry's `channels`, and the suite mints every line in each.
- **Markers v32: a split check that states none mints nothing, in either
  channel.** A hit is refused when it sits in a double quotation, a negator
  sits in the three words before the phrase (`no split check — first PR`), its
  tail says `skipped` or `not satisfied`, its value opens with `n/a`, `none` or
  `not needed`, or its own segment (to the next `;`) holds a template (`N PRs`,
  `~Xh`, `<hours>`) outside a code span or quotation. The deny hook accepts a
  split check by the same rule; `test/fixtures/split-check-cases.json` is the
  case table both suites read. On the mini at 3b08dbb this un-mints 2 of 796
  stored `gate-split-check` rows (a quoted rule and `not stated at …`).

**Downstream the two channels are INDEPENDENT FACTS per (merge, gate kind), and
the command channel never enters the association.** Command evidence is read
straight off the `tool_use_id` before anything is associated: a gate carrying one
of a merge's own **merge-command** ids is that merge's, by identity — no window,
no ordering, no name rescue — and every gate riding on a block of one of the
session's merges leaves the prose pool, placed or not. Prose association is then
exactly what it was at v12: the clock's exact assignment, then the PR-scoped
rescue, over every merge, whether or not it already holds command evidence. A
kind stated in both channels reads `both`, and the row shows the PROSE quote,
which is the human channel and the one every earlier audit round was read from.

Three rules make the channel a fact about the merge it claims:

- **The evidence is the MERGE command's**, never the `pbcopy` block that composed
  the squash message beside it. A merge routinely spans two Bash blocks and the
  row folds both; only the blocks that ran `gh pr merge` carry evidence, because
  a comment on a command that merges nothing is not something the deny hook ever
  saw. The credit predicate says the same thing from the other side — `via` is a
  `merge-cmd` row AND it landed — so a composition promoted to `merged` by a git
  confirmation takes no command gate.
- **It counts only on a row that landed.** A comment on an invocation that merged
  nothing states a gate for a merge that did not happen, and a later UI merge
  confirmed in git is not that command's doing. The residual is declared: a merge
  the hook DENIED, landed in the UI and confirmed by git is credited with the
  comment that rode on the refused invocation. `state === "merged"` rather than
  the raw `merge-ok`, so the scan-increment truncation class — the common one —
  does not pay for the denial class, which is rare.
- **It reaches its own merge and no other**, including the enumerating closing
  gate: a line that names several PRs gates every merge it names when it is
  stated in prose, and only the merge whose command it rode on when it is a
  comment.

The ledger reports which channel stated it (`PipelineMerge.gateChannel`,
`compliance.gatedByCommand` / `gatedByProse` — see `docs/api.md`); the prose
statement stays mandatory and is still counted on its own, the two numbers
overlap, and they are never summed.

Replayed over this laptop's own transcripts (2026-09-19, a `VACUUM INTO` copy of
the production database opened once to migrate and then rebuilt twice — with the
`origin/main` extractor and with this branch). Over the window the round-10 audit
reads (2026-09-10 12:45Z → now): **47 → 50 merges**, the three recovered being
muninn #550 and #555 (the apostrophe mask) and muninn #551 (the `if …; then`
command position), with no row lost; **gated 25 of 39 landed → 41 of 42**,
`reviewed` 28 → 41 and `silentUnreviewed` 6 → 0. The channel split is **38
command and 29 prose**, which decomposes as 26 landed merges stating the gate in
BOTH channels, 12 the command alone, 3 prose alone and 1 in neither. (Read off
`gateChannel` — the channel of the gates each row's VERDICT rests on, a
different question — the same 42 landed rows are 23 `both`, 15 `command`, 3
`prose` and 1 `null`; the two readings agree on the total and not on the split,
which is why the adoption counts are not taken from `gateChannel`.)

Over the WHOLE corpus (993 → 996 rows) the prose side is unchanged, which is the
acceptance test of the round-3 rebuild: on the 989 rows both revisions hold,
**309 prose associations, 0 moved, 0 lost, 0 gained**, and every one of the 18
verdicts that changed changed because the row gained command evidence or a
reviewer's handback verdict (R10-2). The seven rows only the new revision has are
the four recovered merges above plus claude-usage #207/#208, whose keys moved from
a `-wt-` sibling worktree onto the checkout; the four only the old one has are
those same three re-keyed rows and one phantom merge, minted from a `gh pr merge`
string inside a probe command, that the comment mask now drops.

Nothing here associates a gate with a merge. It cannot: the scanner reads the
**appended tail** of each file every few minutes, so a gate line and the
`gh pr merge` two minutes later routinely land in different increments and the
gate's bytes are gone by then. Association, absence, campaign-vs-ad-hoc and
`via` are all **queries** over these rows.

Three noise defenses, because the marker phrases appear in the very documents
that define them:

1. **Tool-side events come only from `Bash` and `Agent` blocks.** `Read`/`Edit`/
   `Write` produce **no** event of any kind, which closes the whole
   editing-the-rules class — writing "Review floor: …" into `mimir/log.md`, an
   audit blog or a skill file can never register. Granularity is per *block*: an
   entry that both reads CLAUDE.md and runs `gh pr merge` keeps its merge. On the
   Bash side the rule extends **inside** the command: a merge verb only counts at
   command position (line start, after `;` `&&` `||` `|` `(` `` ` `` `{`, or after
   a `then`/`do`/`else` keyword — the deny hook's own class), and never inside
   a quoted argument or a heredoc body — `gh pr create --body "… gh pr merge 999"`
   and `cat > plan.md <<'EOF' … gh pr merge 113 … EOF` are both real shapes here.
2. **Prose kinds come from assistant entries only.** User/attachment/queue
   entries carry the injected CLAUDE.md text and are the largest raw phrase-hit
   source in the corpus. `review-typed` is the **one exception**, and has to be:
   the review floor's first named mechanism is the built-in typed slash command,
   which is `disable-model-invocation` and therefore only ever appears as
   something the user typed, runs inside the CLI, and writes no `review_run` row.
   It is guarded instead by demanding a plain **string** `content` on a real,
   non-meta, non-sidechain user turn — which every one of the 43 corpus
   invocations is and no injected attachment, tool result or queue operation is —
   and by anchoring the bare shape to the start of the trimmed content, because
   "you type `/code-review`" is a sentence in the injected CLAUDE.md itself.
3. **Prose gates are shape-anchored**: the phrase must *open* a line, a
   sentence, or a short **label** (`… squash-merged. Gate: review skipped:
   docs-only`, markers **v7**), markdown tolerantly — optional
   bullet/**numbered-list**/heading marker, an optional short bolded
   label, an optional single short word, optional `**` runs — and then end in a
   colon, an em dash, or an immediate `satisfied`/`not satisfied`/`closed` — and,
   for the review floor only, `met`/`not met` followed by `on`, `by`, a dash, a
   colon or a full stop (markers v16: `review floor met on netgate-monitoring #8
   by …`; "Split check met." and "The review floor met resistance." mint nothing). So
   `- **Review floor:** …`, `**Review floor**: PASSED — …`,
   `- **Split check: 3 PRs / ~2h** —`, `1. **Closing gate:** …`,
   `**Merge gate:** review floor satisfied (…)` and
   `Post-land split check: 1 PR landed — …` all count, while a paragraph that
   merely discusses the rule does not. A literal `^review floor:` matcher scores
   **0%**. The label opener was the R6-3 miss: a compliant docs-only merge
   (claude-usage #119, session `ca087aa2`, checked in verbatim as
   `test/fixtures/pipeline/…/pr119.jsonl`) stated its exemption as the last
   clause of a bulleted landing summary, minted no `triviality` event, and the
   round-6 audit reported it **silently unreviewed**.
   **The label is an allowlist**, not a shape: one or two words, **every one of
   them** `gate`, `floor`, `check`, `merge`, `pipeline`, `campaign`, `closing`,
   `status` or `review`. "At most two short words and a colon" is every label
   anyone writes — `Note:`, `Example:`, `TODO:`, `Wrong:`, `Rule:`, `Fixture:`,
   `Skill text:` — and each of those minted a gate event on all six kinds off the
   first draft of it, which is precisely how a session *introduces a paste* of
   the rule. *Every* word, because "at least one of two" is the same hole with an
   extra word in it: `Example merge:`, `Wrong gate:`, `Quoted gate:` and `Fixture
   check:` all minted through the beside-rule. For the same reason the single
   short bare word the opener allows (`Post-land split check: …`) may no longer
   stand in *front* of a label — a line opens with a label or with one bare
   adjective, never both — and the **bolded**-label branch (`**Merge gate:**`)
   takes the same allowlist, which is what stops `**Note:** review skipped:
   docs-only` from minting where the bare `Note:` no longer does. `review` is in
   the list because one gate's name labels another's statement: `- **Review
   floor:** review skipped: docs-only` is the exemption's own worked example.
   Measured over the local corpus, every one of these narrowings costs **0**
   events. The boundary is deliberate and it fails toward NULL: a compliant
   session that invents a label outside this vocabulary mints nothing, and the
   fix is a word added to the list rather than a widening of the shape.
   **Four quotation guards keep the widening from certifying a paste** (all
   v7), because these phrases' most-pasted source is the rule this table is a
   record of: the tail budget may not cross a `"`, `'` or backtick (so
   `… or one stated triviality line ("review skipped: docs-only")` — the
   `global/CLAUDE.md` sentence verbatim — is not a statement); the mid-line
   clause rescan is refused whenever a `"` or `'` is still **open** anywhere
   earlier on the line (one character of lookbehind missed `the rule says
   " review skipped: docs-only"`) — where an apostrophe is *English* and not a
   quote in three shapes, the in-word possessive (`the ledger's`), the word-final
   plural (`both sessions' review skipped: docs-only`) and the elision
   (`since the '90s, review skipped: docs-only`), the last two only while no
   quotation is open, so `the rule says 'review skipped: docs-only'` still
   guards; a match
   whose **backtick parity** over the preceding prose is odd sits inside a code
   span and is skipped; and a **fence** line — three or more backticks — toggles
   fenced state by its own shape, since a four-backtick fence's opener and closer
   cancel and leave the parity of everything between them untouched. A
   **blockquote** marker was dropped from the opener in the same round for the
   same reason: `>` is markdown's own "someone else's words", and of the local
   corpus's 117 gate events not one opens with it.
   Measured over the local corpus, the widening plus the guards is **+1 event**
   (one real `gate-split-check` — `Pipeline: split check — 1st PR this session`)
   and **−1** (a `triviality` false positive: a review-floor line mentioning "the
   triviality-extraction follow-up" from behind an unbalanced `"`), and the
   session that pasted the #119 line into a report three times mints nothing
   from it. `ci-paused` is the one exception to the line-opening rule — the
   mandated form is a clause inside another gate line ("… CI paused — review is
   the only gate") — and it demands that clause's **consequence** within 60
   characters (*is/are the only gate*, *the merge gate is*), not merely the word
   "review", which took a sentence listing the repo's rules as a stated gate. It
   is also the one gate kind kept **out** of every precision measurement and of
   any percentage tile (`PRECISION_BEARING_GATE_KINDS` in
   `src/pipeline-ledger.ts`): it is a session fact, true of every merge in the
   session, not a per-merge gate. Measured over the audit window, the four prose
   gate kinds score 100% and this one 83% → 94% after the tightening (18 rows
   with 15 real statements, then 16 with 15), and pooling it in was the whole of
   a ≥95% precision-bar miss. **Which population that 94% is over matters**: it
   is the rows the ledger can see — `ci-paused` rows in sessions that also
   *merged* something, i.e. what `pipeline_gate_event` selects (16 rows in the
   window, 15 real). The raw `pipeline_event` table holds more, because a session
   that only *talked* is in it too: re-counted 2026-08-07 on a production copy,
   the same window is **18 rows through the view against 24 in the table**, and
   the six the view drops are one session quoting the R5-7 rule at itself while
   merging nothing. Over the raw table the share was **75%** at the same
   measurement. Neither number is wrong; the ledger's is the one a tile can be
   built on, because a gate in a session that shipped nothing never reaches a
   merge row at all.

A fourth defense is view-side and lands with the ledger queries: only gate events
in sessions that **also** contain a merge-shaped event are ever counted.

**`review_run`** is one row per reviewer subagent, keyed on **`agent_id`**.
Since **markers v29** the report is read off the transcript, never off the
prose's shape: a `SubagentHandback` message, or the text of an assistant entry
that ENDS A TURN — one followed by a user entry that is not a tool result (a
prompt, a resume, a notification) before the next assistant entry, or by the
end of the file. Mid-turn prose ("Let me read the diff") writes no row. An
API-error entry (`isApiErrorMessage`, model `<synthetic>`) carries text but no
`attributionAgent`, so it is never a report, and the text before it is mid-turn:
a crashed reviewer has no report. The row is a function of the WHOLE file
(`reviewRunFromTranscript`, v29 fix round 1): of the agent's reports, one with a
closing `Verdict:` line beats one without and the latest such wins; with no
line anywhere, the latest report is the row, verdict missing. The backfill
reads it once per file; the scanner re-reads the file after every increment
that holds a reviewer's entry or an assistant entry with no `attributionAgent`
(`mayChangeReviewRow`, fix round 2), and replaces the row — or deletes it, when
the increment shows the last "report" was interim prose followed by a tool call
or an API error. A reviewer whose last entry is interim prose reads as a
verdict-missing review until a later assistant entry, on both sinks alike; a
reviewer killed at that point keeps the row. An implementer type never writes a row, and neither does a
forked `/code-review`'s own finder or verifier: a subagent whose parent's
`agent-<parent>.forked-skill.json` names `code-review` (the run's own result is
the review). It is fed by the **subagent** transcripts — the exact inverse of the
searchable-text corpus's file-level exclusion, and the only sink here that reads
their prose.

<a id="who-counts-as-a-reviewer"></a>
**Who counts as a reviewer** is the same rule on both sides of the ledger, and
it has to be (up to the timestamp gap at a cut-off, below). Since markers v35 (ruling D6, #262) a dispatch is a review when
its `subagent_type` is a reviewer type (`REVIEWER_AGENT_TYPES`: `code-reviewer`,
`opus-finder`, and opencode's agents of the same names, skills
`opencode/agents/`) **or** its launch prompt opens with the verify template,
after any leading `Review target:` block (`isReviewLaunchPrompt`). An
implementer type never is. The prose role families that read a
`general-purpose` brief's opening sentence ("Adversarial code review, …", "You
are a code-review finder…", "Review PR #56 …") no longer decide anything new:
every round-14 fix round that patched them injected defects, so a review is
launched to a reviewer type.

**D6 is dated** (ruling N4 revised), on two cut-offs in `src/pipeline-markers.ts`:

| Constant | Value | What it dates |
|---|---|---|
| `CLAUDE_REVIEWER_TYPE_CUTOFF` | `2026-07-30T13:20:17.623Z` | The first reviewer-typed launch in the corpus (a `code-reviewer`, laptop session `efb4704d`, measured on the mini snapshot 2026-10-20). A Claude launch before it reads the frozen v34 classifier (`legacyReviewLaunchPrompt`: the role families, the not-a-review veto, the acts-on-findings veto and the targeted forms), because before it a review could only be launched to a general type. |
| `OPENCODE_GENERAL_REVIEW_CUTOFF` | `2026-10-20T06:00:00.000Z` | The day opencode got its reviewer agents. Before it, an opencode `general` launch whose brief opens with a real `Review target:` line counts (ruling D8, `hasRealTargetLine`): a PR URL, `owner/repo#N`, `<repo> #N` or `owner/repo@branch`, never `none`, a placeholder or an empty ref. No opencode launch reads the v34 classifier. |

A launch with no or an unparseable timestamp reads as after both. Moving either
constant changes stored rows: it needs a markers bump, or a stated
`backfill-pipeline --force --rebuild`.

The two sides date a launch by different entries: the launch side by the
parent's `Agent` entry, the run side by the subagent head, which comes later
(laptop, within 3 days of the Claude cut-off: median 60 ms, 3 of 145 gaps over
20 s). A launch inside that gap before a cut-off reads the older rules on the
launch side and the newer ones on the run side. Measured 2026-10-20 on the mini
snapshot and laptop transcripts: no launch straddles `CLAUDE_REVIEWER_TYPE_CUTOFF`
(the last launch before it, mini 13:19:57.048Z, has its first subagent message
at 13:20:01.337Z, before the cut-off).

The verdict side asks the same question of the subagent transcript's **own
first line**, which is the launch prompt verbatim (6,240 of 6,311 transcripts
open with it), with the head's `timestamp` as the launch time and, since v35,
the type from `agent-<id>.meta.json` (`SubagentMeta.agentType`, read once per
transcript with the fork fields); reading the file head rather than per-read
state is what makes the answer survive an incremental re-read. **Both sinks
read the RAW first line** — the backfill used the first *parsed entry*, which
is the second line on a file whose head is truncated, and two sinks that can
disagree about who is a reviewer is a ledger that disagrees with itself. The
line is parsed whole: it was cut at 256 KB for a while, and a cut JSON object
does not parse at all, so the reviewer was silently dropped — on 9% of
headroom, the largest real first line being 239,790 bytes.

The frozen classifier's own measurements, kept for the launches it still
reads: over the 2026-08 audit window, 25 of 25 code-review fan-outs matched
and 0 of 247 non-review dispatches did — including the 99 `/plan-review-loop`
dispatches, which review a **plan document**, and the "applying code-review
fixes" implementer briefs. Its three refinements (2026-08-07, 5,891 dispatches
and a 29-brief near-miss set): the "not a review" veto reads the brief's
**first sentence** only; the role opening may not lead with a task word
(`explain`, `draft`, `rename`, `how`, …); and the reviewed object excludes a
commit's `history`/`log`/`messages` and a branch's `naming`/`convention`. Net:
1,698 → 1,699 matched non-canonical dispatches, near-miss false positives 11 of
29 → 1.

**WHICH PROSE THE VERDICT IS READ FROM moved under the extractor (markers v13,
round-10 R10-2).** Since Claude Code 2.1.272 a subagent delivers its report as a
`SubagentHandback` `tool_use` whose `input.message` is the whole report, and the
assistant text that follows reads *"Report delivered."* — which is not a verdict
and parses as none. The extractor read that text, so verdict rows per launch
collapsed: measured on the mini, 59 launches with 21 verdicts on 09-15, **19
launches with 0** on 09-16, and `empirical` false on every row since 09-17. The
LAST handback's message now wins where it states a verdict (capped at the same
marker cap), and the final-text path is the fallback — both for transcripts
written before the release and for a handback that states no verdict of its own.
The entry carrying a handback typically has no text block at all, which is why
this is the one sink that reads a tool input for its prose; the tool NAME is
load-bearing rather than tidy, because `SendMessage`'s input is a string
`message` too and is a note to a peer, not a report. Re-measured on this
laptop's transcripts by rebuilding a copy of the production database at v12 and
at v13 (2026-09-19): `review_run` rows per day **09-15 21 → 57, 09-16 0 → 19,
09-17 12 → 23, 09-18 10 → 21**, over an unchanged 217 `review-launch` events.

**THE HANDBACK KEEPS ITS ROW, AND `empirical` READS THE ACT (markers v16,
round-11 R11-1).** After the handback the subagent writes one more line —
*"Report delivered to the orchestrator: 11 findings, 7 production defects …"* —
which parses as a verdict too, and at v13 its later timestamp replaced the
handback's row with the report and its `empirical` bit (62 stored quotes on the
mini were such closers). `review_run.source` (migration 13) records which text a
row came from, and the upsert ranked `handback` above `text` before it compared
timestamps — until v29 fix round 1, which ranks the closing `Verdict:` line
instead (`reviewRunSupersedes`). **`empirical` is what the reviewer DID** (fix round 1): true when its
own transcript holds a Bash call that executes code (`bashExecutes`: a runtime,
test runner, build tool or client at COMMAND position — `bun test`, `bun run`,
`npx`, `node`, `python3 <script>`, `python3 -m pytest`, `uv run`, `mvn`,
`gradle`, `go`, `cargo`, `make`, `curl`, `playwright`, `pwsh`, `docker`, `psql`
and the rest of `EXECUTING_PROGRAMS` — or a path-invoked script with no
extension or a `.sh`/`.ts`/`.js`/`.py`/`.mjs` one, `bash <file>`, and whatever
`bash -c`, `ssh host` or `$( … )` carries, inside double quotes too). Never
`grep`, `git`, `cat`, `sed`, `ls`, `find`, `sqlite3`, a heredoc body, `bash
-n`, a `--version`/`-V`/`--help` probe, a `python -c`/`node -e`/`bun -e`
one-liner (reviewers use them as a `jq`), or a path at command position whose
extension is not a script's (`.md`, `.json` — any path, not only one a
backslash continuation split off; fix round 2). Wrappers are peeled first, including
`env -u NAME` and any number of `NAME=value` assignments. Only a transcript with
**no tool call at all** falls back to the prose (the word, an execution section
or claim, vetoed by "I ran nothing"). The launch brief's angle is not read.
Measured per reviewer transcript against an independent classifier that
requires the program at command position and applies the same rules:
99.64% of 2,194 transcripts on the laptop (1,102 both
execute, 1,084 neither, 8 the classifier alone) and 99.73% of 742 on the mini
(1 each way). Of the 10 disagreements the code is wrong on one, `pip3 show`
(2026-09-28). The round-2 verify's own independent classifier measured
99.95% and 99.96% on the laptop (populations of 2,101 and 2,817 transcripts)
and 100% on the mini (828 and 972). The populations differ from the ones
above, so the two measurements are stated side by side, not reconciled. The one-liner rule has a known cost: a `python3 -c` or `bun -e`
that imports the repo's own module runs changed code and does not count (3
reviewers on the two hosts).

`findings_count` is the count on the report's closing `Verdict: N findings`
line (markers v29, ruling E3; skills `96f4dbf` mandates it for `code-reviewer`
and `opus-finder`): `Verdict: N findings — <what ran>`, or on a verify pass
`Verdict: N findings, D defects (I injected) — …`. Emphasis, a bullet or a
quote mark may wrap the label (`**Verdict:** 3 findings`); the count is digits;
the last such line wins. A report without the line is still a review — its row
exists, so `reviewed` and `empirical` read as before — with `findings_count`
NULL, which the ledger reports as `verdict-missing`; its quote is the report's
last non-empty line. Nothing else is counted: the free-text layers (counts on
other lines, labelled and bare clean statements, findings sections, numbered,
bold and severity items) mis-read 8 of the round-14 window's reports and are
gone. Read `0` and `NULL` as different things: 0 is a review that said it found
nothing, NULL is a review that did not say. A row written before v29 keeps its
guessed count until `--force --rebuild`.

The launch side is a `review-launch` event; the two join at query time through
`agent_links` (`tool_use_id ↔ agent_id`). **Since markers v16 (R11-2)** the event
records the PRs the brief names, with the repo in `repo`: every GitHub PR URL,
then every `owner/repo#N`, then every bare `#N` with the word before it
(`src/foo.ts#12` and `&#123;` are no PR), at most eight, each named once however often it
recurs: a URL or slug keys on (repo, PR), a bare ref on its number alone, so
`huginn #5` and `muninn #5` in one brief store only the first. A brief naming several PRs writes one event per PR
under its `tool_use_id`, the k-th at `seq + k × LAUNCH_REF_SEQ_STRIDE`, and a ref
joined to the one before it as a direct list — `A and B`, `A, B`, `A + B`,
`A & B`, or the next item of the markdown list the ref before it sits on — is
stored with a leading `+`. **A launch reviews ONE list, its target** (fix round
2): the first list, in that order, whose head qualifies — a URL or slug whose
repo resolves to a known repo, a bare ref whose word resolves or that is marked
`PR #N` — else the first bare ref alone, with no repo. An unresolvable head falls
through to the next list. Every other ref is context and credits nothing:
"meadow-e2e-tests #326 (which writes it) is still open" in a meadow-console
#243 brief credits #243 only, and "(prior art RuneLind/huginn#130)" after a
URL target credits the URL only. The ledger places each ref of the target on
**THE merge row of that (repo, PR) that LANDED within `[launch, launch + 14
days]`** (`PIPELINE_REVIEW_CROSS_SESSION_DAYS`) — landed means the row's first
`merge-ok`, else its latest attempt or composition, since a row's own time is
its first event — in whichever session: the earliest landed row, else the last
attempt. Inside the target a slug that does not resolve reaches nothing and a
bare word that does not resolve (`Code-review #5`) means no repo, which is the
launching session's project or that number's merge in its own session. One
number-only fallback remains: a resolved repo with no row of its (repo, PR) in
reach reaches a same-numbered row of the launch's own session (the mis-keyed
claude-usage #209). The store
reads, for every route, the other sessions' launches that name a loaded merge's
PR, every merge of every PR a loaded launch names, and every repo the merge
table knows, so a row's verdict does not depend on which sessions a route
loaded. Only a launch naming no PR falls back to the clock. Both orphan directions are real
states — a verdict with no launch still counts as a review, a launch with no
verdict counts as **not** reviewed. And there is a third state with no row on
either side: **a `/code-review` the user typed leaves no subagent transcript at
all** — it runs inside the CLI. That is what the `review-typed` event records,
and a ledger counting reviews from the two tables alone scores those merges
unreviewed.

**Skill spans are not a substitute for either.** A span closes at the next real
user turn, and the CLI injects one — the "Base directory for this skill: …"
entry — one line after the span opens, so a `Skill` tool_use tags exactly the
message that made it (55 sessions, 55 tag rows) and a typed slash command tags
**nothing**, because its user entry carries no usage row. That is why
`/fable-orchestrate` gets its own `campaign-skill` event: 33 of the corpus's 91
invocations are typed, 6 of the 21 in the audit window, and every one of those
sessions reported as ad-hoc.

Two bounds worth knowing when reading these tables, both measured — the numbers
themselves live in one place, `PIPELINE_CORPUS_MEASURED` in
`src/pipeline-markers.ts`:

- **`merge-ok` needs the command's id.** A `tool_result` carries no reference
  to the command that produced it, and gh's own success line never reaches the
  transcript because the merge is issued inside a compound command whose last
  stage writes the output. So the scanner holds the ids of merge commands seen
  earlier in the read, and **since markers v15 an append-resume read seeds them
  from the store** — the session's `merge-cmd` rows with no `merge-ok` yet — so
  a live increment that lands between the command and its result no longer
  loses the pairing (through v14 it did: muninn #571 and claude-usage #217 read
  *unconfirmed* on the mini for it). A result whose text carries a failure
  signature (`GraphQL: …` except gh's Projects-classic deprecation warning,
  `not mergeable`, `was already merged`) is left unconfirmed unless it also
  prints the merge's own landed commit (v15): the line `<sha> <subject>` for the
  merge's own `--subject`, or, with no `--subject`, a `<sha> … (#N)` LAST line
  from a `git log … -1` that ends the command with no `cd` after the merge.
  Merges run piped, so the exit status is
  the pipeline's and `is_error` stays false. The signature list is short and
  derived rather than a `/failed|error/` sweep, because the most common text
  here is "failed to delete local branch …" — a successful merge whose cleanup
  lost a race with a worktree. The deprecation-warning exclusion reaches only
  the results that are not errors: 18 of the 46 laptop merge results that
  print the warning. The other 28 carry `is_error: true` / `Exit code 1` and
  are vetoed before the text is read. An `is_error` result is not evidence
  either way; the serve-side `merge_confirm` refresh, which reads the repo's
  git history, is what confirms those merges.
- **A composed squash message is recognised by shape + heredoc position**, not by
  an open `/squash-pr-message` skill span. The span rule was measured inoperable:
  it is open at **0 of 126** real squash compositions, because the CLI injects a
  "Base directory for this skill" user turn that closes every span one line after
  the skill opens it. The subject must be a line *ending* in `(#NNN)` (≤ ~90
  chars) that **opens a heredoc body** — which rejects both the clipboard-handoff
  prompts this pipeline mandates copying and the `git log … | pbcopy` class. It
  finds 125 of the 126; the one it misses puts its subject in a shell variable
  outside the heredoc, and an unconfirmed `squash-composed` never renders as a
  merge on its own. Since markers v36 the printed text of a literal `printf` or
  `echo` piped into the copy counts as a body (see the composition rule above):
  example-org meadow-e2e-tests #393, #397 and #398 were composed that way, and the
  merge-gate hook let them through ungated.

#### opencode merges (markers v23)

EMPLOYER merges run in opencode, so `src/opencode-pipeline.ts` reads them out of
opencode's database. It reshapes each ROOT session's `bash` and `task` parts
into the entries a Claude Code transcript would hold, and hands them to
`pipelineEventsFromEntry` and `reviewRunFromEntry`. The lexer, `mergeRepo`'s
`cd`/`-R` keying, the `# gate:` grammar and the reviewer-launch rule are
therefore the Claude ones, unchanged.

- A `bash` part carries the command, its output and `metadata.exit` in one
  blob, so `merge-ok` pairs inside the part. A non-zero exit, an `error`
  status, or a killed command is the `is_error` result; a `running` part mints
  the command only. opencode records a timed-out or user-aborted command as
  `completed` with `metadata.exit: null` and a trailing `<bash_metadata>` or
  `<shell_metadata>` block, and either signal vetoes `merge-ok`.
- Only a fork's copied parts are skipped; the calls the fork makes itself are
  read, under the fork. An opencode fork copies every part into a new root
  session with the same `callID` and `state.time`, so a part whose call started
  before its session was created is a fork's copy, and only the original
  session's part mints rows. A copied `bash` part still feeds the fork's repo
  hints (below), as a Claude fork's copied lines do.
- The repo key is the command's own `cd`/`-R`, else the message's `path.cwd`.
  A composition also reads the session's repo hints (since v31): one scan
  state per session, whose head is the session's bash calls before the read's
  window, so `gh pr view 372 -R example-org/meadow-e2e-tests` keys a later
  `pbcopy` of `… (#372)` from another checkout. On both providers a hint is
  any `gh pr <verb> <N>` that names its repo by `-R` or a URL, or a `gh pr
  view <N>` after a `cd` that is not into a temp directory (`/tmp`,
  `/var/tmp`, `/var/folders`, each also under `/private`). Only a `view` hint
  moves a composition made in a checkout to another repo: a `merge`,
  `checks`, `comment`, `diff`, `checkout` or `edit` hint applies when the cwd
  is no repository, or when the cwd is in the slug's repo: its directory name
  after the worktree folds (`<repo>-wt-x`, `<repo>-worktrees/<name>`,
  `.claude/worktrees/…`), its checkout under the derived `repoPaths` (a
  renamed clone such as `~/.claude/skills`), or a parent directory up to the
  first known repository (a remote session that started in a subdirectory).
- Since v35 the reader's `ParseContext` has `isKnownRepo`: the config's
  checkouts (`configKnownRepos`: the `repoPaths` keys and values that are
  paths) and the store's confirmation keys (`opencodeKnownRepoTest`), wired in
  `ingestOpencode` (the serve tick and the one-shot `ingest`/`sync`) and
  `backfill-pipeline`. A nested checkout either names
  (`huginn/huginn-jarvis`) is its own repository, and a hint naming the
  parent repo does not override it (#267). The project-root test is not part
  of it: on the mini the opencode database is a copy of the laptop's, whose
  paths that host cannot test.
- A bash part's absolute `workdir` (`state.input.workdir`) is where the
  call's shell starts (v35, `ShellReading.workdir`), compared by REPO, not by
  string: the first repository `isKnownRepo` names at or above it
  (`workdirRepo`), never the project-root test, so the laptop and the mini
  key it alike. A sibling worktree (`<X>-wt-<name>`) or a `<X>-worktrees/<name>`
  directory of a known `<X>` keys `<X>`, the key the ledger folds such a
  worktree to. (A `cd` to an absolute path still reads the project-root
  test, as before v35, and so does a relative `cd` after it.) A
  workdir in the cwd's own repo (a trailing slash, a subdirectory, a path the
  `repoPaths` map to the cwd's key) is no `cd`; one in another checkout keys
  a merge, a composition and a `gh pr view` hint there, as `cd <dir> && …`
  would; a workdir in no known repository keys nothing, so the directory
  itself is never a key. A relative `cd` (`cd ../other`) resolves against the
  shell's directory and keeps that directory's provenance: against the
  workdir it goes through `workdirRepo`, after an absolute `cd` through the
  project-root test. Without a workdir, or after an unexpandable `~`, a
  relative `cd` is not read.
- A `task` part launching a reviewer — a reviewer type (`code-reviewer`,
  `opus-finder`, the names opencode records for skills' `opencode/agents/`),
  or any type but an implementer whose brief opens with the verify template;
  before `OPENCODE_GENERAL_REVIEW_CUTOFF` also a `general` launch whose brief
  opens with a real `Review target:` line (v35, rulings D6 and D8) — mints `review-launch`, writes an `agent_links` row to its child session,
  and reads the child's report in `state.output` as that launch's `review_run`
  (`empirical` from the child's own bash calls). The run stores
  `parent_agent_id` NULL and `is_fork` 0: the main session launched it, and an
  opencode child session is never a Claude fork.
- Rows carry `provider = 'opencode'` (store migration 17), opencode's own
  `ses_…` session id and the opencode database's host label.
- Prose is read since v31: a main session's finished assistant `text` part
  (`time.end` set, not `synthetic`) is the assistant entry holding that reply,
  keyed on the part id, so gate, verify, class-check, rebuild-check and
  ceremony lines mint from opencode. Reasoning parts, user text, a fork's
  copied parts and a compaction summary (a message with `summary: true` or
  `mode: "compaction"`) are not read.
- In the ledger (v31): verify launches are read from every session in the
  window, so `verify-unstated` sees a fix loop whose PRs merged elsewhere; and
  a numberless enqueue that names its PR by node id
  (`enqueuePullRequest(input:{pullRequestId:"PR_kw…"})`) takes that PR's
  number and repo from the confirm export, which lists `id` since v31. The
  ids are read from the whole command, not only the 512-byte quote: the
  `verb-flags` row of an API verb carries every `PR_…` id the command names.
  `/api/merges` (the session drill-down) and the plan rollup resolve them
  too. The confirm refresh never asks about such a row (its stored event has
  no number), so the export's own merge of that PR, no earlier than a minute
  before the enqueue, confirms it on all three surfaces; one it cannot confirm leaves the PR's
  `landed-unledgered` row standing. An export without ids still reads; such a row then stays
  numberless.
- Enforcement is the skills repo's opencode plugin
  (`hooks/opencode-merge-gate.js`): it pipes each `bash` call that mentions
  `gh`, `pbcopy` or `clip.sh` through `merge-gate-deny.sh` with no transcript,
  so only a leading `# gate:` line passes, and it denies when the hook fails.

`ingestOpencode` reads them on the usage watermark and overlap, and
`scripts/backfill-pipeline.ts` reads the whole configured `opencodeDb`. The
backfill reads it before anything else, so `--rebuild` can clear that
database's host label too, and refuses, deleting nothing, when the database is
configured but missing or unreadable.

#### Merge state and verbs (markers v27)

A merge is LITERAL evidence of one (rulings C4 and C6, round-13 R13-1): `gh pr
merge` behind prefixes walked as words (`env`, `command`, `timeout`, `xargs`,
assignments; an option followed by a word is walked both ways, since which
option takes a value is not known, so `env -i echo gh pr merge 5` is an
accepted false positive), the command word read as the shell reads it (`\gh`,
`'gh'`) and in any case (#266: APFS runs `GH`; gh's `pr` and `merge` are
case-sensitive), and with any flag between `gh`, `pr` and `merge` (`--disable-auto`
included: gh's `Auto-merge disabled` output lands nothing); `gh api` with a
literal `PUT` on a literal `repos/<o>/<r>/pulls/<n>/merge`; `gh api graphql`
whose literal `query` names `enqueuePullRequest`, `mergePullRequest` or
`enablePullRequestAutoMerge`. A variable, file or stdin form is no merge. Only
the bare `gh pr merge --help|-h` is no merge. The deny hook reads the same rule,
pinned by one case table, `test/fixtures/merge-verb-cases.json`. A walk can
start inside a word (`echo 'x'{` x4000 takes about 1 s); #256 item 2 is open,
and the table pins the shapes a word-start walk read as no merge
(`f(){ gh pr merge 5; }; f`, `then\⏎ gh pr merge 5`).

A background merge stays pending for the whole session: every later read of its
output and the harness's notification records evidence on the merge's
`tool_use_id`, and `pipeline_merge_event` resolves it order-free — a failure
outranks a queue, a queue outranks an ok. So a rebuild and an incremental scan
agree wherever an increment falls. Needs `--force --rebuild`.

#### Review parsing (markers v26)

Round-13 R13-4 and the class fix for #245 (rulings C1 and C3, 2026-10-06):

- **Running code.** A `bash|sh|zsh -c` string the outer shell builds (a
  substitution, or a script whose first word is an expansion: `"$CMD
  --verbose"`) runs a script the read cannot see; `eval` runs whatever it is
  handed; and `actionlint` and `shellcheck` check a workflow or script as
  `tsc` checks TypeScript. All four count toward `empirical`.
  meadow-e2e-tests #365's reviewer ran the gate's snippet as `bash -c "$(cat
  val.sh)"` and read non-empirical. A `$` or backtick inside single quotes, or
  escaped, builds nothing, and neither does an expansion after the script's
  first word: `sh -c 'git show "$1"' _ f` and `bash -c "cat ${FILE}"` are read
  for the command they carry.
- **Bold severity paragraphs** (removed in v29, see below). With no findings section, `parseVerdict`
  counted top-level `**HIGH: …**` / `**MED — …**` / `**High** src/a.ts:84 …`
  paragraphs outside a method section, after every list shape and before a
  bare clean statement. A paragraph whose body is empty, `none`, `—`, `n/a`
  or a tally (`**Critical:** 0`, `**High: 0, Medium: 0, Low: 0**`) counts
  nothing, and neither does one inside a fenced code block (CommonMark fence
  matching). 2 of muninn #644's 7 finders had no verdict. Two shapes still
  count, with no corpus instance: a severity legend (`**High:** blocks
  merge`) above a clean statement, and `**Info**` / `**Nit**` lines.
- **Target lines.** An unreadable leading `Review target:` line mints
  `review-target-malformed`; a brief whose first line after the target block
  is `Scoped verify pass` is a review launch for any agent type but an
  implementer (v29).
- **Branch targets.** Every declared `owner/repo@branch` is stored, and the
  ledger credits it to the one PR of that repo whose head the branch was
  (`PrHeadRef`). The source is GitHub's `headRefName` in the laptop's confirm
  export (R13-3), re-keyed onto the canonical repo, and since v29 the heads
  the merge-confirm `gh` path records (`pr_head_ref`). Since round 15 an OPEN
  PR's head counts too (`mergedAt` null), from both sources, so a branch
  target on a PR not yet merged credits it by head. Fix round 1 bounds it: an
  open head counts only when no merged head is in reach, obeys the same reach
  with the ledger's generation time as its merge time, and is ignored once
  last seen open (`recorded_at`, the export's `listedAt`) more than
  `PIPELINE_OPEN_HEAD_MAX_AGE_DAYS` (7) ago. Since v37 a head match is the only
  credit: a ref no head names credits nothing, so a commit, `@uncommitted` or a
  base branch no head names takes no merge, and a head that lags its merge leaves the review
  uncredited until a refresh records it. A transcript does not name a merge's head for certain,
  so none is minted from one (it fired on 0 of 19 branch-target launches
  anyway), and `merge-head` rows an earlier v26 build stored are never read.
  A launch in another session is loaded when its branch was the head of a PR
  the loaded sessions merged. A brief with no target line keeps the clock
  placement, which is how the three uncommitted #635 reviews still reach
  #635.
- **Ordinals.** A dash tail (`#N–M`) is a slate position only when N < 100:
  `#240 — 350 lines changed` and the PR range `#354-356` keep their PR.
- **Late fork meta.** Each scan re-reads the meta file of every stored run
  whose `is_fork` is NULL, before the cursor gate, so a meta file born after
  the transcript's last verdict still fills the row.

Needs `make rebuild-pipeline`.

#### Review credit (markers v29)

Round-14 R14-3, issues #253 and #254 (rulings E3, E4 and E6, 2026-10-13):

- **Launches.** A `Review target:` line places a launch; it no longer makes
  one. Two `opus-implementer` briefs carried it in the round-14 window and
  were credited as reviews (muninn #662, #679).
- **Verdicts.** The closing `Verdict: N findings` line is the only count (see
  `findings_count` above).
- **Heads.** For an owner in `ghConfirmOwners`, the merge-confirm refresh asks
  `gh pr view --json …,headRefName` once per landed PR in the window (a
  `merge-ok` or a `merge_confirm` row), git-confirmed PRs included, newest
  first, one ask per slug and PR, with whatever of `MERGE_CONFIRM_GH_MAX_CALLS`
  the confirm calls left; a confirm call's own answer records its head at no
  extra call, for a `ghConfirmOwners` owner only. GitHub's answer is stored in
  `pr_head_ref` (store migration 18, keyed by slug, insert-if-absent): the
  head with `state = 'MERGED'`, or a definitive no (`CLOSED`,
  `NOT_FOUND`) with no head. Either way the PR is never asked again. `OPEN`
  (round 15) stores the head with a NULL `merged_at` and is no answer: the PR
  is asked again after each hold, a `MERGED` answer replaces the row and a
  `CLOSED` or `NOT_FOUND` one, from either `gh` half, clears its head. The
  head half also asks each UNCONFIRMED PR of a repo the confirm half did not
  ask, after the landed ones, so an open RuneLind PR with a checkout on the
  mini gets its head, and then every stored `OPEN` row (`openHeadAsks`),
  whatever the 90-day lists hold. An `OPEN` answer counts in `open`, a
  definitive no in `notMerged`, on both halves. A
  transient failure backs off from `MERGE_CONFIRM_GH_RETRY_MS`, doubling per
  consecutive failure up to `HEAD_ASK_BACKOFF_MAX_MS` (24 h): `gh` missing,
  auth, rate limit and network failures hold every head ask, anything else
  holds that PR. `report.heads` counts `notMerged` and `failed` by kind, and
  serve logs one line when an ask failed. An owner a fresh export covers is
  never asked. `pipelineLedgerInput` feeds the `MERGED` and `OPEN` heads to the ledger
  beside the export's; a read-only open of a pre-18 database reads no heads.
  The clock never places a branch target (v37), and `local/<repo>@…` credits no
  merge on any ref.
- **Placement.** Every credit on a row states how it was placed:
  `review.placedBy` counts `url` (a declared PR, or a `/code-review` argument
  naming one), `head` (a declared branch, through its PR's head), `clock`
  (the order fallback: a launch with no target line, and a typed or model-run
  `/code-review` with no PR argument and no target block), `ref` (a PR the prose named) and `inherited` (a forked
  `/code-review`'s clock row).
- **Rebuild.** `--force --rebuild` deletes and re-derives `pipeline_event` and
  `review_run` only. It keeps `merge_confirm` and `pr_head_ref` whole: both
  come from git and GitHub, not from transcripts.

#### Review credit (markers v41)

Round-20 P5:

- **Mixed target blocks.** A block naming PRs and branches stores one event
  per PR line, then one per branch line, under the launch's `tool_use_id`.
  Before, the branch lines were dropped: example-org/meadow-e2e-tests #417's
  reviewer named meadow-docker-compose #170 first and #417's head second, and
  credited only #170.
- **Renamed branches.** A branch target is followed through the
  `branch-rename` events that ran (`branch-rename-ok`) in its launch's
  session, in the target's repo (its key canonicalises to exactly that repo;
  a rename whose directory cannot be read has no key and is not followed), at
  or after the launch, and credits a merged PR whose head is the name the
  branch carried at that PR's merge time (an open PR: the name it carries
  now), by the same head-match-or-nothing rule (example-org/meadow-api #3626,
  example-org/meadow-web #3339). Renamed away before the merge, the old name
  credits nothing; a rename after the merge leaves the credit alone. A branch copied onto a new one (`git switch -c <new> origin/master`
  plus `git checkout <commit> -- <files>`, example-org/meadow-gizmo #951) is no
  rename; the review rule says to rename before the review instead.

Needs `make rebuild-pipeline` (a `branch-rename` row stored before fix round 1
has no repo key and is never followed; `--force` alone does not rewrite it).

Needs `make rebuild-pipeline`.

#### Backfilling them

Same problem as the search corpus, same shape of answer. Cursors are **per file
and shared by every sink**, so on an already-ingested machine both tables read
zero bytes forever; clearing the cursors would replay all of history through
*every* sink, which is the 2026-07-07 host-label incident. So the backfill is a
second standalone script that walks the trees itself and **touches no cursor**
(checked, not intended — it snapshots the `cursors` rows before opening the store
and compares them after):

```bash
make backup                            # first, always
make backfill-pipeline ARGS=--force    # == backfill-pipeline.ts --config claude-usage.json --force
```

**`--force` is part of the happy path on a deployed machine, not an override.**
The serve job has been writing both tables since the extractors shipped — the
mini's live DB held 6 `pipeline_event` and 3 `review_run` rows the day this
landed — so the tables are never empty when the backfill is first run and the
no-`--force` refusal always fires. What `--force` means is *re-walk every
transcript against the live database*; it does **not** mean re-extract. Writes
are insert-if-absent, so rows already there keep whatever the extractor that
wrote them produced, `markers_version` included, and a re-run after a version
bump leaves a mixed table on purpose (`src/store.ts`, `upsertPipelineEvent`).

**A new event KIND needs a `--force` re-walk to reach history**, and that is the
one thing insert-if-absent does give you: a kind that did not exist has no rows
to be absent from, so the re-walk adds them everywhere without rewriting a
single existing row. `review-typed` (markers version 3) and `campaign-skill`
(version 4) are the examples — until the re-walk runs, no historical merge shows
a typed `/code-review` and no typed `/fable-orchestrate` session reads as a
campaign.

What a re-walk does **not** do is correct a row whose columns the extractor now
derives differently: the version-3 bump fixed the `repo` of a `cd <path> && gh pr
merge` command (24 of the 25 stored merges with that shape named the session's
own project) and those rows kept their old `repo`, because their key already
exists. On the production corpus that was 3,033 of 4,859 offers stepped over.

```bash
make rebuild-pipeline   # after a marker RULE changed: stop serve, backup, rebuild, start serve
```

**`--rebuild` refuses while a serve may be writing the database** (review 5
D5), before anything is opened or deleted, and names which condition fired:

- **pidfile** — a live serve registered on that database. Every `serve`
  (the installed job, `make run`, `make preview`, one `scripts/ensure-serve.sh`
  started) writes `<db>.serve-<pid>.pid` beside its DB before it opens it and
  removes it at exit (`src/serve-registry.ts`), creating the DB's directory
  first; a serve that still cannot write it refuses to start. A pidfile whose
  pid is dead or started after the file was written (a reused pid) is stale
  and ignored; the command line (`main.ts serve`) is checked only when either
  start time is unknown. The next serve on that database removes the files
  whose pid is gone (`sweepDeadPidfiles`), never another host's or another
  database's. This is not ensure-serve.sh's own `ensure-serve.pid`,
  which is that script's spawn lock.
- **port** — the target is the DB a serve under the same config opens, and
  `127.0.0.1:<port>` accepts a connection or the probe does not refuse within
  2 s. `<port>` is serve's own `--port` flag with serve's default, 8787.
- **job loaded** — the service job runs or may start on its own, and its own
  `--db`/`--config` arguments open the target (or cannot be read and the
  target is the config's DB). launchd: `launchctl print` finds
  `com.rune.agent-usage-serve` (bootstrapped, so KeepAlive restarts it).
  systemd: `systemctl --user show agent-usage-serve` reads an `ActiveState`
  other than `inactive`/`failed`, or a `SubState` of `auto-restart` — a unit
  waiting out `RestartSec` is not `active` but restarts by itself. `failed` outside `auto-restart` will not start again on
  its own (stopped with a failing exit status, or past its start limit, which
  `Restart=always` does not restart beyond). `make stop` clears both arms.

A rebuild aimed at a `VACUUM INTO` copy that no serve registered on passes.

**The guard is backed by a lock for the length of the rebuild.** `--rebuild`
writes `<db>.rebuild.lock` (exclusive create; a live one refuses a second
rebuild; a stale one is replaced only by the holder of
`<db>.rebuild.lock.replace`, so two rebuilds cannot both replace it — a
leftover `.replace` refuses until removed) BEFORE the guard reads the registry,
and holds it until the process exits, which removes it only while it still
names that process. A `serve` writes its pidfile, then reads the lock, and
refuses with `serve refused: a rebuild (pid N) holds …` and exit 1 before it
opens the DB. Each side writes before it reads, so a serve started between the
guard and the delete is caught by one side or the other. A signal-killed
rebuild leaves the file behind; its dead (or reused) pid makes it stale.

`make rebuild-pipeline` stops the job, runs `make backup` on `$(DB)`, rebuilds
that same file (`--db $(DB)`; a `--db` in `ARGS` is refused, set `DB=`), then
starts the job and runs `make smoke` on every way out — a refused or failed
rebuild, Ctrl-C, SIGHUP, SIGTERM. make itself exits 2 on any failure (128+N
when the signal reaches make too); its `[rebuild-pipeline] Error <n>` line
carries the recipe's status — the rebuild's, 2 when `make backup` failed (the
rebuild is then skipped), 1 when start or smoke fails after a good rebuild, or
130/143/129 for the signal. After the walk it prints a
report-only **repo-key drift** line (review 5 B2): how many of the rows it
deleted came back under a different `repo`, were not re-derived, or are new,
with up to ten samples. The report never re-keys or pins `row.repo`. With
`formerRepos` in the config, the run has by then given a moved checkout's old
rows their old key again ([cross-machine](cross-machine.md)).

**`--rebuild` deletes this walk's hosts' rows from both tables first**, so the
walk re-derives them at the current `PIPELINE_MARKERS_VERSION`. It is the
invocation to use after any version bump, and it requires `--force` as well.
Both tables are DERIVED and every row is re-derivable from the transcripts
**still on disk**: a marker whose transcript has since been deleted (or dropped
from the rsync'd remote tree) does not come back, which is the whole reason
`make backup` comes first.

**`--rebuild` is `--config`-only and refuses a positional `--root`.** The delete
is scoped by HOST — the finest scope these rows carry — while the walk is scoped
by the roots it was given, so a one-tree walk would delete far more than it
re-derives. Measured before the refusal existed: `--root <one project dir>
--host mini --force --rebuild` deleted all **1,103** of mini's events and **291**
review runs, re-derived 11 files' worth, printed "Cursors … unchanged, as
required" and exited **0**. To rebuild from one tree, point `--db` at a fresh
scratch file instead of clearing an existing one.

The version stamp is now **read**, not only written: `report --pipeline` and
`GET /api/pipeline` carry `MIN(markers_version)` over the window for both tables
and say so in one line when it is behind the code's own version. `review_run`
carries the stamp too (schema `user_version` 6) — the reviewer rules change on
both sides at once, so a stamp on `pipeline_event` alone answered half the
question.

Expect that run to **insert rows for days that were already ingested**, rather
than the ~0 an idempotent walk suggests: through markers v14 `PipelineScanState`
was per read, so a `gh pr merge` whose `tool_result` landed in the next tick
never got a `merge-ok` row at all. The whole-file read sees both halves. New
rows are the point.

Use `--config` and not `--root` for anything real: `--root` walks the one tree it
is handed (the local root alone is 807 of 2,915 events on this machine) and
produces output indistinguishable from a full run. It exists for scratch
databases and fixtures, and the script prints a note saying so when it is used —
and refuses outright when it is combined with `--rebuild`.

It shares the walk, the argument rules and the cursor guard with
`scripts/backfill-search.ts` — including that `--root` **requires `--host`** —
with **one inversion**: this walk *includes* subagent transcripts
(`collectFiles(roots, { includeSubagents: true })`) and routes each file through
the same file-level predicate `src/scan.ts` uses, because `review_run` rows exist
only inside a reviewer's own transcript. Copied without that inversion it would
backfill zero of them. Extraction is `pipelineEventsFromEntry` /
`reviewRunFromEntry` and the writes go through the same `SqliteStore` methods the
live sinks call, so the conflict policies are identical by construction.

**Order is less fragile here than for the search backfill**, and it is worth
saying plainly rather than copying that warning across: nothing reads these
tables by rowid, so a backfill landing above or below the serve job's rows makes
no difference. Deploy the code first (the tables have to exist), then back up,
then run it; an overlap with a live ingest in either direction is a no-op,
because events insert only if absent on `(uuid, kind, tool_use_id, seq)` and a
review run only ever moves forward in time.

What the two walks can still disagree about is who owns a **replayed** uuid: this
one visits files in ascending mtime, the scanner's in readdir order, and
insert-if-absent then keeps a different winner. Measured over the **full** corpus
— both roots, 27,790 files, both walks into scratch databases — the two produce
identical key sets and byte-identical `review_run` rows, and differ on
`session_id` for **1.03% of rows** (concentrated on macpro, whose rsync'd tree
carries more resumed transcripts). The numbers themselves live in one place, the
same way the extractor's do: `BACKFILL_PARITY_MEASURED` in
`scripts/backfill-pipeline.ts`.

That 1% was a design input, and the answer turned out to be "nothing to absorb":
`session_id` is how the ledger associates a gate with the merge in the same
session, and the fallback held in reserve — resolving the session from the
transcript-text rows by uuid instead of trusting the column — was measured
unnecessary and is **not** shipped. Over the 2026-07-30 → 2026-08-07 window, 0 of
the 623 pipeline events with a `message_text` row for the same uuid carry a
divergent session id, and of the 53 merges with no in-session review floor
exactly 1 has a same-host gate in another session within the association window
— a different project 989 s away, i.e. a coincidence the fallback would have
turned into a false "covered". (`messages` itself is not a candidate: it is keyed
by `(message_id, request_id)` and carries no entry uuid at all.)

These tables carry **events**. Confirming that a squash-composed message really
merged is a separate step that needs the audited repos fetched on the dashboard
host, and it never writes here.

### The ledger (`pipeline_merge_event` + `pipeline_gate_event` + `merge_confirm`)

What the events MEAN together is derived, not stored — see
`src/pipeline-ledger.ts` for the rules and every measurement behind them, and
`docs/api.md` for `GET /api/pipeline`. Three pieces live in the database:

- **`pipeline_merge_event`** (view) — every merge-shaped event with the facts
  that are a join and not an association: `merge_ok` (the merge command's own
  `tool_use_id` got a `merge-ok` and no `merge-queued` or `merge-failed`) and
  `merge_queued` (a `merge-queued` and no `merge-failed`), since markers v27.
- **`pipeline_gate_event`** (view) — the gate events, restricted to sessions that
  also merged something. This is **noise defense 1**: a free-floating "review
  floor" line in a session that shipped nothing is a sentence, not a compliance
  signal, and must never reach a number.
- **`merge_confirm`** (table) — the one materialized piece, because a SQLite view
  cannot shell out to `git log`. One row per `(project, pr_number)` confirming
  that a commit with that squash subject is in the repo's history. Its ABSENCE
  means *composed, unconfirmed* and never *merged*. `merged_at` (migration 21,
  round-20 P4) is when the PR merged: GitHub's `mergedAt` wherever it was
  had (a `gh` or `remote-gh` row, the refresh's dating half, the backfill),
  else the confirming commit's committer date with `merged_at_approx = 1`.
  The committer date is a fallback only: in a merge-queue repo it is when the
  queue built the commit, −67 to +61 min off the merge (measured). A refresh
  dates the approximate rows of PRs a session merged (`RefreshOptions.undated`)
  after the head-ref half, on its own budget (`MERGE_CONFIRM_GH_DATE_MAX_CALLS`):
  from the pushed export when it lists the slug, else from `gh`, taking
  GitHub's time when its merge commit is the row's sha or corroborates the
  committer date within 2 h (`ghDateTakes`). A row GitHub answered but cannot
  date is held a week; a rate limit, auth or network failure stops the half
  at once. No re-read, of any sha, replaces GitHub's time with a committer
  date or NULL.
  `confirmed_at` is when the scrape ran. Rows stored before the migration
  are dated by `make backfill-merged-at` (`scripts/backfill-merged-at.ts`:
  the export, the committer date, stored head asks that corroborate it, then
  `gh api graphql` batched per repo; idempotent; a missing `gh` or `git`
  skips that path, and a rate limit stops the gh path). Run it AFTER
  `make rebuild-pipeline`: it asks `gh` only for PR numbers already in
  `pipeline_merge_event`, and the serve refresh's dating half catches up any
  row a later rebuild adds.

**A window has two ends, and a confirmed row sits in its merge's** (round-20
P4). `GET /api/pipeline?since=&until=` and `report --pipeline --since --until`
report a row when its `windowAt` is in `[since, until)`: its confirmation's
`merged_at` when it has one, else its own `timestamp`. A PR composed on the
16th and merged on the 21st is in the window holding the 21st; the row's
`timestamp` still orders its session (review reach, split counts, rebuild
checks), and every display surface still reads it: the newest-first sort of
`merges`, the CLI table's date column, the `/pipeline` When column, campaign
cards' `startedAt`/`endedAt` and plans' `PlanPr.mergedAt`, so a row moved to
its merge's window shows its compose time there. The CLI's `--until
YYYY-MM-DD` is exclusive at LOCAL midnight of that day, while claude-skills'
`review-findings.ts` and `escape-rate.ts` read `--until D` as including UTC
day D: same flag name, different end. A closed window reports what the open-ended run reports for the
rows and flags inside it: `SqliteStore.pipelineLedgerInput` loads the
sessions with a merge event in the window (both ends padded), the sessions
holding any merge event of a PR number confirmed in it (any repo key: E5's
move, the subject fallback and the export confirm under another key), the
numberless merge commands that may be its merges, the sessions with a verify
line or a verify launch in the window (a day of margin; whether a line opens a
round depends on its session's older passes, lines and merges), and every other
session holding a PR number one of all those names (the cross-session absorb).
The evidence (verify lines, fix-loop checks, verify launches) is read whole
for every evidence session, and the ledger computes the silences over all of
it before keeping the window's, so a row moved to a later window keeps its
`rebuild-check-missing` flag in exactly one window. The markers floor reads
only the sessions holding a reported row, each read whole: a session loaded
as context builds no row the report shows. Window comparisons are on parsed
times, and an `until` at the sortable ceiling (year 9999) is no upper bound.

Two more P4 rules. E11 (`e11Refuses`): when EVERY merge command of a PR
number in a session, under any repo key, was refused by a gate hook
(`hook-refused`), its rows are not confirmed by a merge older than that PR's
earliest merge event in the session, compositions included (one made before
the merge explains a UI merge). Any command that ran (merged, enqueued,
"already merged", another failure) disarms it. The phantom it exists for is
session eaab8321's refused stub `gh pr merge 1` against claude-usage #1,
merged in July. The margin is 60 s on GitHub's time and 2 h on a committer
date (`E11_APPROX_MARGIN_MS`), and `/api/merges` applies the same function on
the same (session, PR) basis (`e11Bases`); the state table is at
`e11Refuses`. And a git confirmation matches ANY subject a row
carries, so a re-composition that fixed the subject confirms (meadow-api
#3626). One PR composed in several sessions still has one row per session:
the cross-session fold is claude-usage #327.

The two **views are dropped and re-created on every open**, unlike
`day_totals`/`project_totals`: `CREATE VIEW IF NOT EXISTS` never updates an
existing database (probed — a stubbed view survived a re-open), and these two are
derived, cheap, and still being calibrated, so a change to their SQL has to reach
deployed databases without a migration number per revision. `day_totals` and
`project_totals` get a numbered migration instead — see
[The ad-hoc SQL views](./architecture.md#the-ad-hoc-sql-views), which also
records that they are now **Claude-scoped**, with `day_totals_all` /
`project_totals_all` beside them as the cross-provider pair.

Everything else is computed in TypeScript, because the association rule is not
expressible in SQL: it is an **exact assignment** per (session, gate kind) —
each merge takes at most one gate of a kind, each gate is taken by at most one
merge, and coverage is maximized before distance is minimized. Consumption alone
is what a correlated subquery cannot do; greedy nearest-first can additionally
STRAND a gate (a merge with alternatives takes the only candidate its neighbour
had) and report a compliant merge as silently unreviewed. Sessions are tiny — 16
merges and 4 gates of a kind at the corpus maximum — so the assignment is an
exhaustive DP rather than a heuristic.

The window is **1200 s**, two-directional, with a gate stated *after* the merge
counting **twice** its distance (so 600 s after, 1200 s before) — both calibrated
against the production corpus, with the two real sessions that pin the weight
written out in `PIPELINE_ASSOC_WINDOW_SEC`. A typed `/code-review` has its own,
**before-the-merge-only, 3600 s** window (`PIPELINE_REVIEW_TYPED_WINDOW_SEC`): it
is an agent RUN whose findings then get applied, not a line stated next to the
merge, and the count of merges it covers is flat from 2400 s to 5400 s. Since
markers v22 that window holds only a run whose arguments named no PR: a run
naming a PR is placed on that PR's row, in any session within the 14-day reach
(round-12 R12-4). A FORKED run passes its placement, PRs or clock row, to its
own verdict and its finders' (fix round 1).

**One Bash block is one merge.** The dedup key is the `tool_use_id` FIRST and
`(repo, PR)` second, because the two events a block can produce (the composed
subject and the `gh pr merge`) derived their `repo` by different rules and 27
`(session, PR)` groups in the production corpus disagreed — splitting one merge
into a row holding the verdicts and a row holding the alarm. Repo keys are then
canonicalized through `config.repoPaths`, so `acme-org/acme-platform-e2e` and the
checkout it names are one repo and not two.

**A confirmation must match the SUBJECT, not just the `(#N)`.** `(#N)` is minted
per repo and reused forever: a mimir wiki commit titled `muninn: source-drafter
attempt ledger … (#416)` confirmed mimir#416, and a 2026-03 commit confirmed a
muninn#3 that the session never merged. The comparison collapses whitespace and
folds case, and applies whenever the merge carries a subject (always for a
composition; for a command when its `--subject` survived into the quote).

**A merge keyed on a directory that is not a repository is confirmed by its
subject, and keeps its key.** `cd …/aksje-trader-burnin && gh pr merge 92
--subject "…"` ran in a since-removed worktree, so nothing is ever scraped under
that key. When nothing confirms a row under its own key, `confirmFor` accepts a
`merge_confirm` row filed under another repo only if all of these hold: the row
carries a subject; its key is not a repository (an `owner/repo` coordinate, a key
some confirmation is filed under, a `repoPaths` checkout (configured or derived), or a
`project` any merge event was recorded in — the last covers macpro's checkouts
and repos whose merges left the refresh window); its session recorded that PR
number under one repo key, so a failed attempt beside a landed retry stays
unconfirmed; and exactly one confirmation has that PR number and normalized
subject. The row's `repo` never changes, so review association, gate
enumeration and `repoKeyUnresolved` read the recorded key. `/api/merges`
(`store.mergesForSessions`) takes the same fallback through the same function
for a row with nothing under its own key; under its own key it keeps answering by
PR number. Reach: the fallback reads every stored `merge_confirm` row, and rows
are never pruned; new rows come only from repos `pipelineRepoKeys` names, for
commits inside the refresh window (`PIPELINE_MAX_DAYS` for the serve process,
the report's `--since` for the CLI) and among the newest
`MERGE_CONFIRM_MAX_COMMITS` (2,000) commits `git log` returns per repo. The
subject a row brings is its composition's quote, or its command's `--subject`
as `mergeSubjectArg` reads it from the stored quote — a 512-byte window
(`PIPELINE_QUOTE_MAX_BYTES`, taken over the heredoc-stripped command) that
keeps at least 64 bytes before the merge verb and ends at most 448 bytes after
it, so a `--subject` that runs past the window reads as no subject. A merge whose verb
carries no number and takes its PR number from its `--subject` is numbered only
when that subject matches `SQUASH_SUBJECT_RE`.

Refreshing `merge_confirm` is a step of `usage report --pipeline` — the one
`report` invocation that **writes**, which it says on stderr and which
`--no-refresh` skips. It resolves each repo key through `config.repoPaths` (or
through the key itself when it is already an absolute checkout) and reads
`git log` over the **default branch** (`origin/HEAD`, `origin/main`,
`origin/master`, `main`, `master`, tried together with `--ignore-missing`)
rather than `--all`, because "merged" means "reachable from the branch the PR
targeted" — but *reachable*, not `--first-parent`: a squash commit that landed
on a side branch which was merged later is an ancestor of the default branch and
not on its first-parent chain, which is exactly how mimir#3 (`3ff0461`) landed. It **never fetches**: a PR merged in the GitHub UI stays
unconfirmed here until an operator runs `git fetch` in that repo, and every
report carries that caveat.

A repo with **no checkout on this host** (markers v19, round-12 R12-2) is
confirmed through GitHub instead, because no fetch could ever reach it: the mini
checks out no EMPLOYER repo, so a UI merge there stayed `composed-unconfirmed` for
good. When the key resolves to no checkout and a slug is known for it (the key
itself, its `repoUrls` value, or a `repoPaths` slug key whose value is this
path), each of its unconfirmed PRs is asked with `gh pr view <N> -R
<owner/repo> --json state,mergedAt,mergeCommit,title`, spawned as an argv
array with a 15 s timeout. A `MERGED` answer is written to `merge_confirm`
with the merge commit's sha, the PR title in squash-subject shape and
`source = 'gh'`. The ledger accepts it on the canonical (repo, PR) and one
LOOSE subject check, whatever the key's provenance (v25, #244): the PR title
and the row's subject must reach a Dice coefficient of 0.37 over their words,
the trailing `(#N)` dropped. Measured 2026-10-06: a EMPLOYER composition against its
own PR's title scores 0.522–0.952 (8 of 9 reworded; skattehendelser #100 scores
0.222 because its merge kept the PR title), and against the same number's
squash subject in another EMPLOYER repo at most 0.286. A row with no subject takes
the answer as is. Through v24 a key the command named (`-R`, a URL, a `cd`, a
view hint) skipped the check, which accepted a wrong explicit key with another
PR's sha. The refresh
asks at most 10 PRs per run (`MERGE_CONFIRM_GH_MAX_CALLS`), newest first
across every repo, reports the PRs it did not reach as `N PRs deferred
(budget)`, and waits an hour before asking again about a PR `gh` reported not
merged. `gh` is looked up on `PATH`, then at `/opt/homebrew/bin/gh` and
`/usr/local/bin/gh` (launchd's default `PATH` holds neither); when there is no
binary at all the repo reports `gh-not-found` and nothing is held back. A repo
with a checkout keeps the git path above and its no-fetch rule.

A merge no session recorded still reaches the ledger (round-13 R13-3). The
laptop's confirm export ([cross-machine](./cross-machine.md)) lists every PR
its `gh` user authored or merged; each one that user MERGED inside the window
with no `pipeline_merge_event` under its canonical (repo, PR) — any session,
any time, under the event's `repo` (its `project` only when `repo` is null),
and no numberless merge row of that repo from 15 minutes before to 60 s after
GitHub's `mergedAt` — becomes a
`landed-unledgered` row with no session. These are the UI merges from a
shared compose, the merges inside a script, and the ones nobody stated. They
are counted in `landedUnledgered` only, beside `merges` and never in it, in
`landed` or in a review share. No marker or rebuild is involved: the ledger reads the export at
report time.

Since round-16 R16-2 such a row carries the reviews of its PR. A review launch
whose declared target or named ref reached no ledger row is placed on the
`landed-unledgered` row of that (repo, PR) by the rule a named ref follows: the
merge inside `[launch, launch + 14 days]`, the repo compared by name or last
segment, so a declared slug that no ledger row names (`example-org/meadow-api`)
still reaches its row. A weak bare `#N` is not placed there. The store loads
the launches that name an exported merge of the window, by number or by its
head branch, from any session, so a session that merged nothing still brings
its reviews (meadow-api #3556). Round 16 credited 20 launches on 5 example-org UI
merges nowhere. `compliance.reviewLaunchesUncredited` counts the launches of
the window that still reach no row although a PR they target is in the export:
a review launched after its merge, or past the reach. No count over `merges`
moves.

A `# gate:` first line on the `pbcopy` command that composes a squash message
for a UI merge (skills `16b2888`) mints its gate kinds on that block, read with
the merge command's phrase rule. The ledger credits it, channel `command`, to a
composed row with no merge command once that row reads `merged`; a row that ran
`gh pr merge` in the same session takes its gate from the merge command only. A
composed-only row whose merge ran in another loaded session under the same
canonical repo and PR, and landed (its own `merge-ok`), is dropped in favour of
that merge's row, before or after it, when it is the same PR: its subject
loosely matches (the Dice check above) the merge row's own subject (the merging session's composition, else its `--subject`) or its
confirmation's subject, git or `gh`, and the two are at most 14 days apart (the corpus's
three real cases span 20.6 h after to 11.0 days before). The dropped composition's gate events
move with it and are credited to that row in the `command` channel, per kind,
only where its own merge command stated none of that kind. A merge command that
failed absorbs nothing.

<a id="e5-a-cwd-keyed-composition-moves-to-its-landed-pr"></a>
**A cwd-keyed composition moves to the PR that landed with its subject**
(markers v35, ruling E5). An opencode session standing in `meadow-api-claude`
composed the squash messages of example-org meadow-skattehendelser #125–#127; with
no `cd`, `-R` or hint before them, each keyed to the cwd's repo, stayed
`composed-unconfirmed` there, and the PR it landed showed again as
`landed-unledgered`. When nothing confirms a composed row under its own key
(`confirmFor` and the export both miss) and its repo fell back to the cwd
(`repoExplicit` false), `moveToLandedPr` moves it to the landed PR with:

* the same number, and a subject equal to the composed one word for word
  (`normalizeSubject`: whitespace runs and case only, no Dice score);
* a repo other than the row's own, and exactly one such repo, counted
  canonically: an export slug that neither the aliases nor `repoUrls` resolve
  takes the path of the `merge_confirm` row holding the same PR with the same
  sha (one merge commit is one repo), so one repo seen as a path and a slug is
  one candidate;
* a path key. A slug still unresolved is never a target: the move declines,
  and the row stays `composed-unconfirmed` under the cwd beside the export's
  `landed-unledgered` row. No checkout, `repoPaths` entry or confirmation names
  that repo, so the move would only trade one unassociated key for another;
* a landing from `LANDED_MOVE_REACH_BEFORE_MS` (1 h) before the compose to
  `LANDED_MOVE_REACH_AFTER_MS` (24 h) after it, read from GitHub's `mergedAt`
  wherever the export lists that canonical repo and PR — for an exported merge
  and for a `merge_confirm` row alike. A `merge_confirm` row the export does
  not list has only its `confirmedAt`, which is an UPPER bound on the landing:
  a refresh sees a merge at or after it, a git-log scan stamps every commit in
  its `--since` window with the scan's own time, and the store's upsert
  rewrites `confirmed_at` whenever the sha, subject or source change
  (`docs/api.md`: "the last refresh that wrote it"). That stamp places the
  landing in no window — a PR that landed weeks before the compose can carry
  a stamp just after it — so such a row never moves a composition (fix round
  2). Time can undo a move: the export lists only its `--since` window (90
  days by default, `defaultExportSince`), so once a refresh drops the PR at
  most its `upperBoundOnly` `merge_confirm` row is left, and a composition made
  more than ~90 days before the last export, which a ledger window can still
  reach (`parsePipelineSince` has no 90-day floor), reverts to its cwd key. A
  re-confirmation that rewrites a sha can undo one too, because the
  slug-to-path join reads the sha. Measured on the mini snapshot 2026-10-20:
  the four corpus moves, all export-backed, landed 1 min 7 s, 9 min 1 s,
  6 h 0 min 3 s and 1 min 52 s after their compose.

The moved row takes that repo's key and that PR as its confirmation, so it
reads `merged`, the export row it matched is no longer `landed-unledgered`, and
its gates and reviews associate under the new key. A merge command never
moves, and neither does a composition whose command named its repo (`-R`, a
URL, a `cd` or workdir in another checkout, a hint). When the composing session
already holds a row under the new key (a `gh pr merge 125 -R …` more than
20 minutes from the compose, which `reconcileRepos` does not fold), the moved
composition folds into that row the way `dedupeMerges` folds two blocks of one
key: the command wins, the facts and tool-use ids union, and the landed PR
confirms the folded row.

Two limits, both deliberate. The move is **ledger-only**: the stored event keeps
the cwd key, and `/api/merges` (`store.mergesForSessions`) answers by the stored
key, so the session drill-down still shows such a row under the cwd's repo,
unconfirmed. And a composition a `cd` or workdir pointed AT THE CWD's own repo
is indistinguishable from a fallback: the event stores the same key
(`blockRepo` reads explicitness as `repo !== project`), so it moves on the same
evidence. None of the four corpus moves had a `cd` or workdir, and the move
still needs a word-for-word subject in exactly one other repo inside the
window; telling the two apart would take a new event field.

## Validation against ccusage

`scripts/verify-ccusage.ts` ingests the real `~/.claude/projects`, checks that a
second ingest inserts 0 new rows, then compares per-day grand token totals
against `bun x ccusage claude daily --json`, excluding the current (unsettled)
local day:

```bash
bun run scripts/verify-ccusage.ts
```

On the reference machine this reproduces ccusage **to the token** on every
settled day (35/35 at time of writing; only the live current day drifts, since
the two tools snapshot at different moments). Per-project splits differ from
ccusage `--instances` where cwd correction reattributes worktree/subdir
sessions — which is the intended difference, not a defect.

### Why dedup keeps the latest occurrence

The intuitive dedup policy is **first-occurrence-wins**: keep the first line
that carried a given `(message.id, requestId)`, ignore the rest, and assume that
is what ccusage does. On the real data it is not. The repeated streaming writes
are consecutive lines where the *later* line carries the complete (larger)
usage, and ccusage keeps that one. First-wins mismatches 22/36 days (systematic
undercount); **latest-occurrence-wins matches ccusage on 36/36 days to the
token**. This library therefore keeps the latest occurrence (by timestamp),
which is also idempotent across incremental rescans-from-0.
