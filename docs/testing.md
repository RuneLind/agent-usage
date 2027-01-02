# Tests and CI

> Part of the [agent-usage docs](../README.md#documentation).

`test/codex-ingest.test.ts` uses a sanitized structurally realistic golden
rollout. It covers repeat/increase and component-specific reset accounting,
the explicit subagent-history ownership boundary, distinct native token facts,
relocation/remapping, truncated-tail recovery, forced full-rescan idempotence,
NULL/unpriced unknown models, native-only CLI and `startServer` ingest, and a
query-for-query migration 6→7 comparison over the existing Claude fixture
corpus. Structural sanitation rejects private/home path shapes and requires any
retained prose to be an explicit sanitized placeholder.

```bash
make test      # type-check, then run the suite
bun test       # the suite alone
make lint      # shellcheck scripts/ + deploy/, plutil -lint deploy/
```

`test/preload.ts` runs before every test file (`bunfig.toml`). It points
`CLAUDE_USAGE_CONFIG` at a path that does not exist and turns off git's global
and system config, so a test does not read this machine's setup. A child process
sees that only when the test passes it `env: { ...process.env }`.

`make test` depends on `make typecheck`, which runs `bun install
--frozen-lockfile` and then the **pinned** `tsc --noEmit` from `node_modules`
over `src/` and `test/`. `bun test` transpiles without checking types, so
without that step a missing interface field or a wrong type only ever showed up
at runtime. The binary is called from `node_modules/.bin` (named off the
Makefile's own `$(REPO)`, not a bare `./`) rather than through `bunx`, so
neither `make test` nor `make deploy` type-checks with whatever major version
`tsc` resolves to that day — `bunx` re-resolves the package on every run, and
TypeScript is 7 today. What that buys is **pinning, not offline**: the target's
own `bun install --frozen-lockfile` installs the exact version in `bun.lock`,
and on a host with a cold bun cache that first install still reaches the
registry. Pinned means it is always the same `tsc`, not that nothing is
fetched.

## What earns a test here

The suite was cut from 8,884 tests to about 5,150 on 2026-12-07–08: it took
198 s and 4 tests failed on every run or some runs. After the cut it runs in
about 57 s with 0 failures. Most of the deleted tests were regression files
named for a review round. Each pinned one more spelling of a phrase the main
suites already covered. A new test has to catch a bug that nothing else
catches. These kinds are not added:

- **Slow and real-world:** a test that spawns processes, runs real `git`, binds
  ports or waits on timers. Keep the ones that guard data loss or a safety
  refusal. The four hook suites (`capture-hook-event`,
  `capture-needs-attention`, `capture-session-heartbeat`, `wiki-stamp-hook`)
  stay whole: those scripts run inside every Claude Code session, and picking
  their tests one by one kept dropping a guard. `reap-sessions` and
  `ensure-serve` keep their core refusals.
- **Timers and wall-clock limits:** sleeps, polling loops and `< N ms` asserts.
  These fail on a busy machine.
- **Basic DOM:** an element exists, a class is set, a click toggles, focus
  moves. One smoke render per page is enough to catch a crash, such as
  `plansview` or `campaigncard`. Sorting, ranking and totals are logic: test
  them.
- **Facts the types already prove:** an export exists, an object has a shape,
  a constant equals its own literal.
- **Pinned text:** exact prose, log lines, doc sentences or a single CSS rule.
  The stylesheet's structural guards stay; see the CLAUDE.md gotcha.
- **The local machine:** the production `data/usage.db`, `~/.claude`, or the
  installed `git` or `bun` version.
- **Too many rows of one shape:** a `test.each` with dozens of variants of one
  case. Keep 2–3 representative rows.

Check a deletion with coverage, not by eye. Compare `bun test --coverage
--coverage-reporter=lcov` before and after, and ask whether each `src/` line
that lost its last test still deserves one. Coverage cannot see two kinds of
code, and the 2026-12 cut lost guards in both until review found them: code a
test reaches through a child process (`src/main.ts` run as a CLI, every
`scripts/*.sh`), and files a test reads as text (`deploy/` templates,
`test/fixtures/gate-shapes.json`). For those, break the code on purpose and
check that a remaining test fails.

## CI, and the gates around a restart

> **CI RUNS. It runs real steps again, and has since 2026-09-01.** The pause
> this note used to announce is over on both counts, and they moved separately.
> The `push`/`pull_request` triggers came back in **`376cdcb`** (#140,
> 2026-08-10), which is the commit that cut the pause paragraph out of
> `ci.yml`. That alone did not make the jobs run: private-repo Actions minutes
> are billed and the account's billing was still rejected, so every scheduled
> run through 2026-08-31 failed **at scheduling** — 4-5 s wall, **zero steps**,
> a red X that said nothing about the diff. The first run that executed a step
> is `33454389460`, **2026-09-01T00:20:52Z**, and every run since has been a
> real one.
>
> Read any `ci-paused` claim older than that date as history. This page's own
> stale copy of it is the reason to say so: the mandated "CI paused — review is
> the only gate" clause went on being stated into the ledger off this text long
> after the jobs came back. Measured on 2026-09-05 over `pipeline_event`,
> **26 `ci-paused` markers across 7 sessions have been minted since that first
> real run — 18 of them, in 3 sessions, in this repo**, the most recent on
> 2026-09-05. Running `make test` and `make lint` locally on the commit being
> merged is still worth doing — it is what the jobs run, bar the desktop
> build and tests — but it is no longer
> the *only* gate, and saying it is puts a false compliance fact in the ledger.

`.github/workflows/ci.yml` runs on every push to `main` and every pull request,
as two jobs. `typecheck + test` and `shellcheck + plutil` (shellcheck alone; the
name is kept) run on **`ubuntu-latest`**, and `main` requires both by name. The `macOS`
job has a workflow of its own, `.github/workflows/macos.yml`, runs on
**`macos-latest`** and is **not required**: GitHub sometimes has no such runner for 15
minutes and then gives up, and that must not turn the `ci` run red. It runs the whole
suite again plus `plutil -lint` and the Swift app's build, so read a red one: its
annotation says "not acquired by Runner" when no runner came. When `typecheck + test`
still ran on macOS, its `bun test` step read
**63-88 s** on the runner on 2026-09-06. (A range, a DATE and the command that produced it, rather
than samples: the five individual values this sentence used to name were one
afternoon's five most recent runs, and they do not reproduce. Reading taken
**2026-09-06** over the CI runs *created* on 2026-09-05 — **34 runs, 31
success and 3 failure** — with `gh run list --workflow ci --limit 400 --json
databaseId,conclusion,createdAt` and then `gh api
repos/<owner>/<repo>/actions/runs/<id>/jobs` per run, reading the `Run bun
test` step of the `typecheck + test` job over the 31 green ones: the step is
63-88 s, **median 74**; that whole job 73-105 s; the workflow's own wall clock
(`createdAt` → `updatedAt`) 81-224 s, **median 95**, where the 224 s run spent
most of the difference queued — which is why wall time is the number least
worth quoting. The same suite on the mini read **91.4-95.7 s** over three green
`make test` runs on 2026-09-06 — 95.7, 91.8, 91.4 — for **3,806 passing tests
and one skip across 78 files on 2026-09-06** (`make test`, re-counted the same
day after the two repo-wide bundle guards, `test/walk.test.ts` and
`test/webclient-fresh.test.ts` (deleted since), landed; it read 84.9-86.6 s for
3,741 tests across 74 files earlier that day); that spread is
what else the machine was doing, not the suite, which is the other reason to
quote a range. Every number here counts a live population and moves with it — the
test count with every PR that adds one, the run counts with every day — so the
date and the command are the claim, and the numbers are only what they read on
that date.) All jobs
carry a 15-minute timeout (the default is 360) and each workflow cancels its own
superseded runs on the same ref. `typecheck + test` is `bun install
--frozen-lockfile` → a `jq` assertion → `lsof` if the image lacks it →
`tsc --noEmit` → the desktop Python tests → `bun test`; the assertion is there because the
capture-script suites spawn the real scripts, which exit 0 *in silence* without
jq, so their happy paths would pass on a bodyless POST. `shellcheck + plutil` is a single
**`make lint-shell LINT_STRICT=1`**.

`scripts/live-attach.sh` is the one file excluded from shellcheck: it is
`#!/bin/zsh`, which shellcheck refuses outright with SC1071 (an error, not a
finding) rather than checking. That exclusion, and the file set it applies to
(`scripts/*.sh` plus `deploy/*.sh`), are spelled **once** — in the Makefile's
`SHELL_SRC`, which CI calls rather than re-globbing. Every path in it is
anchored on `$(REPO)`, so `make -f /path/to/Makefile lint` from another
directory checks the same files instead of silently checking none.

`make lint` runs both halves locally. shellcheck is not installed on
either host, so `lint-shell` fetches it through `bunx` — pinned to
`shellcheck@4.1.0` (binary 0.11.0), so local and CI agree on what a finding is.
That fetch is retried once, and when even the retry fails (offline) the target
warns and carries on: right on a laptop, wrong in CI, where `LINT_STRICT=1`
turns that skip into an error — printing what the fetch actually said — and the
workflow sets it.

**CI does not take that path.** The `bunx` fetch pulls the binary
*anonymously* from GitHub releases, over a runner's shared egress
IP, routinely rate-limited there: 11 of this repo's 13 CI
failures in the four days to 2026-08-04 were that one `403 rate limit
exceeded`, on diffs that were fine, and the lint has never yet been red for an
actual finding ([#83](https://github.com/RuneLind/claude-usage/issues/83)). So
the workflow installs the pinned binary itself first, with an authenticated
`gh release download` — the limit that bites is the anonymous one — and
`make lint-shell` then finds it via `command -v shellcheck` and never reaches `bunx`.
The `bunx` branch remains the *local* path, for laptops, which have no token.

The version the workflow installs is read out of the Makefile
(`make -s print-shellcheck-bin`) rather than spelled again in the workflow.
That still leaves two numbers that have to agree — the npm package and the
binary it fetches are versioned separately upstream, so no single value can
express both — and `make lint-shell` therefore **asserts** it: whichever shellcheck
it ended up with must report `SHELLCHECK_BIN`, or it says so and, under
`LINT_STRICT=1`, refuses. That is what catches a `SHELLCHECK_PKG` bump that
forgot to bump `SHELLCHECK_BIN`, and a `brew install shellcheck` on a laptop
quietly disagreeing with CI about what a finding is.

Two targets guard the running service:

```bash
make restart   # type-check, relaunch the launchd job, then smoke it
make smoke     # curl http://127.0.0.1:8787/api/summary until it answers
```

`restart` depends on **`typecheck-only`** — the same `tsc --noEmit` as
`typecheck`, minus the `bun install`. `bun test` transpiles and launchd's job
does too, so before this existed the fastest way to put a type error into the
running service was `make restart`: the job came back up and failed at whichever
request first touched the bad code. Refusing costs a few seconds and leaves the
old, working process serving. The install is dropped because a restart **must
never reach the network** — it is what you run when the dashboard is already
misbehaving, and a cold bun cache would turn "put the service back" into a hang.
That costs the version pin here, which is why `typecheck` and CI keep the frozen
install: they remain the two enforcing sites for it. A missing `node_modules`
answers with a directed message rather than a raw exec failure:

```
No pinned tsc at <repo>/node_modules/.bin/tsc — run `make typecheck` once to install it.
```

`smoke` **polls for 60 seconds** — bounded on the wall clock (`$SECONDS`), not
on an attempt count, so the label is true whether each attempt fails fast
(connection refused, ~0 s) or slowly (`--max-time 2`). `launchctl kickstart -k`
returns once the job is *spawned*, not once its listener is *bound*, so a single
curl fails intermittently on a perfectly healthy deploy; measured on the
reference host, the first attempt is refused and the second answers, and a total
failure takes ~57 s to report. The budget was 30 s until 2026-11-16, when
serve's boot measured ~33 s on a 762k-row database and healthy restarts
false-failed. Serve **binds before** its boot tick (`Bun.serve` in
`startServer`, then the synchronous first `tick()`: first ingest, plans
rollup), so a probe during that tick is accepted and **times out** at
`--max-time 2` rather than being refused. Since the prepass memo sidecar
(`data/prepass-memo.json`, see [cross-machine](./cross-machine.md)) a restart
answered in 3.85–9.97 s over six boots, the spread set by the plans stage
rather than the pre-pass; a boot without one — first deploy, file deleted or unreadable
— still took 17–32 s, which is why the budget stays at 60 s. Every attempt but the last is `-fs` (an expected
refusal on the way to a green restart is not worth printing); the last is
`-fsS`, so the one failure you do see says *why* — refused, timed out, or a 500.
`restart` and `deploy` both end in it.

Fixtures under `test/fixtures/` cover duplicate `(message.id, requestId)` with
differing usage, missing `requestId`, subagent nested paths, worktree cwd
normalization, subdir→root mapping, the unknown-model bucket, 5m vs 1h cache
pricing, and offset invalidation on file shrink/replace. `test/store.test.ts`
covers the SQLite store: upsert conflict with older/newer timestamps, cursor
persistence across scanner instances, aged-out file rows surviving re-ingest,
the `host` column default, and local-time day bucketing across a UTC/local day
boundary. `test/format.test.ts` covers the shared formatting/date/chart-scaling
helpers (including the limit reset `formatCountdown`), and `test/server.test.ts`
starts the dashboard on an ephemeral port against a fixture-populated temp DB and
exercises every JSON route plus the HTML/`app.js` static assets.
`test/ratelimits.test.ts` covers snapshot parsing (malformed, window-less,
freshest-wins) and `test/limits.test.ts` starts a server over a seeded store +
temp snapshots dir to check `/api/limits` gauges, reset countdowns,
window-scoped Fable-5 consumption, and the per-window pacing block.
`test/pace.test.ts` covers the pacing math directly: allowance vs. measured
rate, the recent-vs-average basis switch (including the too-short-slice and
no-budget fallbacks), the ok/tight/over verdict boundaries, and the degenerate
windows (idle, already full, freshly reset, skewed reset). For cross-machine collection,
`test/config.test.ts` covers
sync-config parsing (valid/invalid, duplicate hosts, root resolution, rsync argv),
`test/project.test.ts` covers the remote data-derived project-root heuristic,
and `test/sync.test.ts` covers multi-root ingest with distinct host labels
(same project from two hosts → both hosts, no double count), remote project-root
derivation end to end, and cross-host upsert precedence. `test/group.test.ts`
covers the dashboard grouping: folder/repo classification (including
`~/private` vs `~/source/private`, group dirs used as a cwd, and the `other`
fallback), the jarvis name bucket and its single-repo unwrap, recursive sorting,
and the invariant that every project lands in exactly one leaf with group totals
summing to the flat total. For the live layer, `test/heartbeat.test.ts` covers
heartbeat shape validation (accepting a torn write that still has an identity,
rejecting one that doesn't), the bounded store (latest-wins, per-session
throttle, per-host ceiling, 15-minute eviction judged on the server clock so a
skewed sender can't pin a dead session alive) and host-alias resolution
(alias → DB fallback → raw passthrough, with the negative-lookup TTL that lets a
brand-new session resolve once its rows are ingested); `test/livestate.test.ts`
covers the working/idle state machine — counter advance and its 90 s window, the
extend-only DB signals with their per-host lag, the ingest-time fold (110 s of
beats with no poll leaves the session idle with a **backdated** `sinceMs`, and
the first poll after that adds no freshness), cold "never observed moving" state
and the fold it drives, future-dated transcript rows rejected as clock skew, the
`signalLagByHost` mapping (bare string roots are local, duplicate host
declarations warn) and a mirror reload resuming the machine rather than
restarting every clock, plus the **needs-attention** half — precedence over
working and idle, the clearing rules (a counter advance after its grace, a
transcript row stamped past the skew margin, a remote clear landing minutes
late, and *neither* time alone nor remote silence until the 30-minute stale
bound), the guarantee that a waiting session is never folded, and the
probably-finished hint's arming floor, backdated window and expiry;
`test/notify.test.ts` covers the optional forwarder against a mocked spawn
(disabled unless configured, argv verbatim with JSON on stdin, the per-session
per-event rate limit, and a spawn that throws being logged rather than raised);
`test/live-format.test.ts` pins the panel's own
arithmetic (duration formatting, the quiet/never-observed distinction, the fold
predicate, the reset projection and the context-chip rounding boundary);
`test/webclient.test.ts` drives the panel's **DOM** against a happy-dom
registered inside that one file (never a repo-wide preload — registration
replaces `globalThis.fetch`, and four test files here drive real Bun servers
over it): parent- and child-row routing across a swap, the grow-from-flat case
the single-handler rule exists for, stable child order over shuffled input, and
the `+N more` cap's expansion surviving a swap and being pruned against the
payload (including while the block is collapsed and its rows unreachable), and
the per-session twisty's tri-state (a hand-collapsed block with a running agent
surviving two poll swaps, both defaults, a toggle that never navigates, the
collapsed chip's count, a pruned id not resurrecting, an exact undo restoring
*untouched* while a toggle against the default is kept, the default being read
off the current render rather than the block's birth payload, and an
agentless interval resetting the choice at the wave boundary), and the
twisty's column being on every parent row (both row kinds carrying it in the
same position, the slot holding no `data-twisty`/glyph/title so it cannot pass
for a control, a click in it routing to the row and toggling nothing, folded
ghosts and between-waves sessions keeping it, and slot↔control swapping both
ways across a poll with exactly one element either way). `test/server.test.ts`
separately guards the inline stylesheet itself: it strips the comments, counts
the blocks the source declares and requires the parser to have produced exactly
that many rules — the sheet lives in a template literal, so a comment that
closes early leaks prose into the CSS, and the prose is then parsed as a
selector that swallows the rule after it. That failure is invisible to `tsc` and
to every other test here, and it has shipped once. `test/styles.test.ts` guards
the same sheet from the other end, against the module (`src/styles.ts`) rather
than the served page: it counts braces outside strings and comments, asserts the
sheet stays flat (no nesting, no `&`), requires each block's indentation to
agree with its brace depth, and round-trips it through `Bun.build` to require
every selector the source declares — keyed by its enclosing at-rule chain, so
`.x` inside an `@media` is not the same thing as `.x` outside one — to survive
as a selector in the output. Identity, not the count. Measured on this sheet
(Bun 1.3.14), the three brace mutations fail in three different places, which is
why there are three checks: deleting a **style rule's** `}` mid-sheet makes the
build fail outright (`Unknown at-rule @keyframes`) and loses all 616 selectors;
deleting the **very last** `}` is auto-closed at EOF and produces byte-identical
output, visible only to the brace count; and **moving** an at-rule's `}` down
past the rules that follow it leaves the count balanced, the sheet flat and
every selector present — those rules have quietly become phone-only, and before
the indentation check the whole suite stayed green (2347 pass, 0 fail) on it.
The indentation check is the only one that does not read the braces, which is
exactly why it is the one that sees a brace in the wrong place: the round-trip
compares a source side walked out of the same broken sheet, so any damage both
sides agree about — a deleted rule, a moved brace — is invisible to it. It
catches loss introduced by the parse, not loss already committed in the source.
Most of that file reaches for
`src/liveview.ts` rather than `webclient.ts`, because that is where the panel
lives — but the entry point is importable now too, and its last describe says
so: importing `webclient.ts` used to paint a route and install two polling
timers (the test process would never exit), and that work moved into `mount()`.
What the block pins is the import being inert (nothing painted, no timer
installed, and a warning saying the dashboard did not boot), `mount()` being
idempotent, and `mount()` booting the whole dashboard on an origin where
`localStorage` throws on every touch — the overview and a session route, the
live panel with its repaint wired through `mount()`, the preferences that could
not be read falling back to their defaults, and the two preference WRITES
(the calibration fold, the timeline's effort toggle) not aborting the handlers
they sit in. And
`test/server.test.ts` adds the routes end to end — `example-laptop` → `macpro`,
the 411/413 size caps checked before the body is read, `/api/live`'s grouping and
DB attribution, the burn chip's three null cases plus its lag-shifted slice, and
`POST /api/attention` end to end (a stamp turning a live row red with its message
excerpt, transcript growth clearing it, and the `unknown-session` / throttled /
411 / 413 / 400 outcomes).

`test/agent-prose.test.ts` covers the per-agent sentence reader
(`src/agent-prose.ts`) and the `tailScan` primitive under it, against a real
reviewer subagent's transcript (`test/fixtures/agent-tail.jsonl`, payloads
truncated). The tail read: walking backwards and stopping at the first hit, the
half-line drop and the **boundary that lands exactly on a line start** (where
dropping it would delete a whole record — 3 of 2,477 real agent transcripts at
the 128 KB rung), no trailing newline, CRLF, and a read that FAILED being told
apart from one that found nothing. The reader: the **three-rung** ladder
(32 KB → 128 KB → 512 KB — the third rung landed in live-row v3 PR 4, with a
fixture whose sentence is reachable on it and only on it), how the ladder is
FOLDED (a rung at or below the last one *kept* is dropped, folded against the
kept value rather than against the input neighbour, so a descending input cannot
produce a ladder whose second pass reads fewer bytes than its first — and the
sharp edge that collapsing the ladder takes all three knobs, since `finalBytes`
keeps its own default), sanitization and the one-line cap, the ownership guards
(another session's line, another agent's, and the main loop's — which is the
misattribution the whole mechanism must never produce), an unparseable timestamp
and whitespace-only prose being skipped in favour of an older line, and a prose
line wider than every rung as a documented quiet miss. The cache: hit, re-read on growth, a
remembered genuine miss, LRU eviction, never answering for a different agent,
and — the one a reviewer found — an **errored read never being remembered**,
since the memo key is (mtime, size) and nothing about an `EACCES` moves it, so a
blip would otherwise cost that agent its sentence for the life of the process
(driven with `chmod 000`). And the cap: the stated shed order, invariance under
reordered input, and the same rows keeping their sentence across two
consecutive polls. `test/store.test.ts` holds the `liveAgentFiles` half — the
own-file-or-no-row rule, the pair staying intact, and the chunked bind list
merging to the same answer the single statement gives.

`test/pipeline-markers.test.ts` covers the marker CONTRACT against a fixture
tree written for it (`test/fixtures/pipeline/`), and asserts the exhaustive set
of events one merge-shaped session yields — so a new kind, or a phrase that
starts matching one line more, fails a test rather than moving a compliance
number quietly. Most of it is **refusals**: a merge verb inside a quoted
`--body` or a heredoc body, a clipboard HANDOFF prompt quoting `(#N)` in prose,
marker text inside `Edit`/`Write` payloads, a non-reviewer subagent stating a
findings count, and the sentence "you type `/code-review`" as against the user
actually typing it. `test/pipeline-ledger.test.ts` covers the half that is
relational: every association case names the real session it was reduced from,
because the window and the direction weight were calibrated against those
sessions. It pins the shapes a guess would get wrong — one Bash block being one
merge however its two events spell the repo, a confirmation that matches the
`(#N)` but not the subject, a gate that greedy nearest-first would STRAND, a
typed `/code-review` clearing exactly one merge and not the session, and a
malformed timestamp that used to pass the window check and render `NaN`.

**The capture scripts are tested by spawning them**, end to end, against a
one-shot `Bun.serve` on an ephemeral port: `test/capture-ratelimits.test.ts`,
`test/capture-needs-attention.test.ts` and `test/capture-session-heartbeat.test.ts`
share the rig in `test/capture-env.ts` (not a `*.test.ts`, so importing it from
three files does not re-register anyone's tests); `test/capture-hook-event.test.ts`
covers the same ground for the hook-event script — the always-exit-0 invariant
and the host-local registry — but predates the rig and stands alone. What they
mostly assert is **refusals**, since that is where these scripts earn their
keep: a frozen or regressing rate-limit blob that would clobber a live snapshot,
an *informational* `Notification` (`agent_completed`, `auth_success`) that would
paint a working session red, a hostile session id about to become a path
component, a numeric field that is missing rather than zero, and an oversize
`$ZMX_SESSION` dropped whole so one runaway env var costs the attach link
instead of the row. The two POSTing scripts also pin the **verb and content
type** (`POST` + `application/json`, both of which the server gates on, and
neither of which this rig's permissive server would otherwise notice) and their
`--max-time` bound, against a server that accepts the connection and never
answers.

Every one of them is **hermetic**: the URL and stamp/snapshot-dir env seams are
overridden on every spawn. For the two that POST, `run()` seeds the URL with a
refused loopback address *before* spreading the caller's overrides, because
their defaults point at the loopback dashboard
(`http://127.0.0.1:8787/api/…`) — on the dashboard host that is the live one,
where a test that forgot to override one would not fail, it would quietly write
to production. Elsewhere nothing usually listens there, and the capture
scripts drop a refused post silently. `capture-ratelimits.sh` makes no
network call at all; its hazard is the snapshot *directory*, whose default is
`<repo>/data/ratelimits` — the very dir the running server reads — so `run()`
there always points it at a fresh temp dir instead.

The installer is not unit-tested — there is no harness
for a script that rewrites `~/.claude/statusline.sh`, and its idempotence is per
wire-line `grep` guards exercised by re-running it on a real machine.

## Two repo-wide guards on what ships in `/app.js`

`src/webclient.ts` is bundled to `/app.js` for a browser, and a named import is
not a tree-shaking hint: a bundler that has to evaluate a module for its side
effects pulls in the whole module. Four such imports put a stubbed `node:fs`, a
10 KB inlined `node:path` polyfill and the 647-line `HeartbeatStore` into the
page. Two tests in `test/server.test.ts` stand where the old prose claim stood:

* **Bundle purity** — `nothing in the browser bundle reaches node:fs or
  node:path` builds its OWN **unminified** `Bun.build` of the same entrypoint
  and counts six markers (builtin stubs, `// node:` banners, `assertPath`,
  `existsSync`, `mkdirSync`, `HeartbeatStore`) in one object assertion. It
  cannot be asserted against the served bundle: minification renames three of
  the six away, so half the readings are 0 whether or not the module is there.
* **The one-way import graph** — `no browser-side module imports a server-only
  one` walks `webclient.ts`'s value imports with `Bun.Transpiler.scanImports`
  (the parser the bundler uses, so `import type`, `export type` and the inline
  `import { type X }` specifier are erased and a dynamic `import()` is not a
  static edge), and asserts two things: no module in the browser set reaches
  `node:*`, `bun:sqlite` or `bun:ffi`, and the set itself is exactly the 31
  modules listed in the test. A pinned set rather than a size floor, so a module
  joining or leaving the bundle is a failing diff and not a silent one.

The bundle test says what a regression cost; the graph test names the edge that
caused it. Adding a page view is one line in the pinned list — which is the
moment to ask whether the newcomer belongs in a browser.

## Two suites that are not about a module's output

* **`test/walk.test.ts`** pins `jsonlEntryTest`, the one "is this a transcript"
  rule the three JSONL walkers share — a factory, because the root's realpath is
  resolved once per walk and closed over — and drives each of the three over a
  tree whose only transcript is a symlink. One case repoints a root that is
  ITSELF a symlink between two walks and asserts the second walk refuses (and
  warns about) a link that now leaves the root. Its last case is a host-relabel
  A/B: two
  roots with two host labels and an `rsync -a`-style link in the mirror that
  resolves back onto this machine, scanned twice in both orders, asserting the
  per-host row counts do not move. That is the 2026-07-07 corruption class in
  the shape that reaches it today, so it is a *store* assertion and not a
  predicate one.

## What `make test` cannot reach: the rendered page

`bun test` never renders the stylesheet, so no suite here can tell you that a
row clips or that it grew two lines taller. **`scripts/measure-live-row.ts`** is
where that is measured: headless Chrome over CDP against the *running*
dashboard, a fixed eight-session corpus shimmed into `/api/live`, and per-cell clip
verdicts plus per-block heights across five arms (three panel widths, a 560px
viewport, and a 393x852 phone — the last two are also the only ones that count
rows per phone screen, since only there is the viewport the scroll box). It is a
manual acceptance pass, not part of `make test` — it needs a browser and a live
server — and the live-row and phone layout work is expected to run it and paste
its table. `docs/dashboard.md`
("Working on this sheet") documents what each arm measures and why.
