# Cross-machine collection

> Part of the [agent-usage docs](../README.md#documentation).

The dashboard runs on one host (the "dashboard host") and gathers every other
machine's transcripts with rsync over Tailscale. The default is a **pull** (the
dashboard host pulls, so only the *source* machines need Remote Login enabled);
for a source that can't run sshd, invert it to a **push** (see
["Push mode"](#push-mode-when-the-source-cant-run-sshd-eg-mdm) below). Either
way each transcript tree is ingested into the one DB and tagged with the machine
it came from (the `host` column); the projects overview shows a project's
`hosts[]` and the totals are combined, never double counted.

## Config

Copy the example and edit it (the real file is gitignored):

```bash
cp claude-usage.example.json claude-usage.json
```

```json
{
  "db": "data/usage.db",
  "localRoot": "/Users/rune/.claude/projects",
  "codexRoot": "/Users/rune/.codex/sessions",
  "localHost": "mac",
  "fableWeeklyBudgetUSD": 1434,
  "fableWeeklyOffsetUSD": 1098,
  "hostAliases": { "example-mini": "mini", "example-laptop": "macpro" },
  "liveAttach": { "mini": "http://example-mini:7681" },
  "ghConfirmOwners": ["RuneLind"],
  "remotes": [
    { "host": "macpro", "sshTarget": "macpro:.claude/projects/", "root": "data/remote/macpro" }
  ]
}
```

- `localRoot` / `localHost` — this machine's tree and its host label (default:
  `~/.claude/projects` and this machine's short hostname).
- `codexRoot` — this machine's Codex rollout tree (default:
  `~/.codex/sessions`). Codex rollouts are local-only in the current sync
  contract; `remotes[]` still mirrors Claude transcript trees.
- `opencodeDb` (optional, **no default**) — the opencode database this machine
  ingests. **Two spellings**, and the second one retracts what this key used to
  say:

  ```json
  "opencodeDb": "/Users/rune/.local/share/opencode/opencode.db"
  "opencodeDb": { "path": "data/opencode/macpro.db", "host": "macpro" }
  ```

  The **bare string** is unchanged in every respect. The database is read where
  it lives, its rows land in that machine's own `data/usage.db`, and the rows'
  `host` is the label of the machine running the ingest, resolved by
  `opencodeHostLabel` — *not* `localHost`, which on a producer host names the
  dashboard machine; see
  [ingest](./ingest.md#which-host-an-opencode-row-is-filed-under).

  The **object form** makes the host explicit, and it exists because the old
  ruling — "opencode usage is never synced, and the dashboard host must never
  grow a row with `provider <> 'claude'`" — no longer holds. A snapshot IS now
  pushed (see [Push mode](#push-mode-when-the-source-cant-run-sshd-eg-mdm)),
  and on the machine ingesting somebody else's snapshot the ingesting machine's
  label is precisely the wrong answer: every opencode session would be filed
  under the host that has never run opencode. `host` must be one of this config's
  own labels (`localHost` plus every `remotes[].host`) or the boot **refuses**,
  because the store would refuse the row anyway and failing at config resolution
  names the label.

  Omit the key entirely and no opencode row is ever written, which is still what
  every host but those two should do — and `claude-usage.example.json`
  deliberately does **not** ship the key, for the same reason it ships no
  `notifyCommand`: the documented setup is to copy the example, and a host that
  copied a path into it would start ingesting opencode the day such a file
  appeared. **Naming the path is the opt-in.**

  A consequence worth knowing on a producer host that ALSO sets this: its
  dashboard shows the **local** Claude rows only, so it is the opencode view
  while the dashboard host stays the Claude view — do not read its Claude totals
  as the account total.
- `accountRoots` (optional) — transcript trees billed to another Claude
  subscription, one object per tree: `{ "account": "work", "host": "macpro",
  "root": "data/remote/macpro-work" }`. `host` is the machine that produced it
  and must be `localHost` or a `remotes[].host`. Its rows count in plans, the
  pipeline ledger and the drill-down, but not in the personal totals or limit
  cards: the dashboard shows them, with that subscription's own limits, under
  [Claude work](./dashboard.md#the-provider-switch) in the header switch. The root may not overlap
  another root: the push job mirrors `data/remote/<host>` with `--delete`. Write
  it absolute or relative to the config file; `~` is not expanded. Two limits:
  `claudeusage_remote_transport_timestamp_seconds` watches the personal tree
  only (this one has `claudeusage_account_transport_timestamp_seconds`), and each remote tree derives its own project roots, so a directory can
  get a different project name in each when only one of them has a session that
  started there.
- `hiddenProviders` (optional, default `[]`) — providers this host's dashboard
  does not offer in the header's provider switch, though its database holds
  them: `["opencode"]` on a dashboard host that ingests another machine's
  opencode snapshot but has no use for the switch. It removes the provider from
  `/api/summary`'s `providersPresent` and nothing else: ingest, the opencode
  drill-down and a direct `?provider=opencode` request all still work. An
  unknown provider, a non-array or hiding `claude` is a config error, and
  every verb that reads the config refuses it, `ingest` and `push` included. See
  [the provider switch](./dashboard.md#the-provider-switch).
- `allowedHosts` (optional, default none) — dotted host names the dashboard
  answers under, e.g. `["example-mini.tailnet0000.ts.net"]` if you open it by
  its Tailscale name or through `tailscale serve`. IP addresses and names with
  no dot need no entry, and neither does a name in `--host`; any other name
  gets a 403, a producer's posts included. Exact names only: a scheme, a
  port or a wildcard is a config error. See
  [the host check](./dashboard.md#the-host-check).
- `fableWeeklyBudgetUSD` (optional) — calibration for the **estimated Fable
  weekly gauge** (see [rate limits](./rate-limits.md#the-separate-fable-weekly-limit)): `$` at Anthropic's 100%. Omit to hide that gauge.
- `fableWeeklyOffsetUSD` (optional) — two-point calibration offset: `$` our model
  shows at Anthropic's 0%. Requires `fableWeeklyBudgetUSD`; must be `< budget`.
  Omit (or `0`) for the single-point origin model.
- `hostAliases` (optional) — `hostname -s` → host label, for the **live**
  heartbeat layer only (see [Live sessions](./live-sessions.md)). Each machine's
  capture script can only report its real hostname (`example-mini`), while every
  panel groups by the labels above (`mini`), so without an entry a machine's live
  sessions appear as an *extra* host in the live panel instead of merging into
  the one they belong to. Set it **on the dashboard host** and list every machine
  that heartbeats, including the dashboard host itself.
- `liveAttach` (optional) — host label → that machine's `ttyd` base URL
  (`{ "mini": "http://example-mini:7681" }`), for the live panel's per-row
  **attach** link. A row gets one only when its host has a base here *and* its
  heartbeat carried a `zmxSession`; the link opens `<base>/?arg=<session>` in a
  new tab, served by `scripts/live-attach.sh` on that machine. Values must parse
  as `http(s)` URLs with **no query and no fragment** (the value becomes an
  `href` and the client appends `?arg=`, so a base that already has a `?` would
  produce a dead link on every row of that host); the scheme may be any case,
  and a trailing slash is trimmed. The **key** is a dashboard host label — the
  right-hand side of `hostAliases`, not a raw hostname — and it is the one half
  the config parser cannot check, so a key naming no known host is **warned
  about at startup** rather than silently rendering nothing. The dashboard never
  proxies the terminal: auth is ttyd's (`TTYD_CREDENTIAL`) and the tailnet is
  the boundary.
- `notifyCommand` (optional) — argv array, run with **no shell**, that the two
  attention-worthy live events are forwarded to (see
  [Forwarding the two events](./live-hooks.md#forwarding-the-two-events-notifycommand)). Absent
  means no forwarding at all, which is the default, and
  `claude-usage.example.json` deliberately does **not** ship the key: copying the
  example must never turn a monitoring tool into one that starts posting your
  project paths, session titles and permission-prompt text somewhere. If you add
  it, note that an `ntfy.sh` topic name *is* the credential — anyone who knows it
  is subscribed — so pick your own private one:

  ```json
  "notifyCommand": ["/usr/bin/curl", "-sS", "-X", "POST", "-d@-", "https://ntfy.sh/my-private-topic"]
  ```
- `repoPaths` (optional) — repo key → the checkout on **this** machine, for the
  shipping-pipeline ledger's `merge_confirm` refresh (`usage report --pipeline`
  and, since markers v15, the serve process's ingest tick;
  see [ingest](./ingest.md#the-ledger-pipeline_merge_event--pipeline_gate_event--merge_confirm)).
  A key is whatever a merge event recorded as its repo: a GitHub `owner/repo`
  coordinate when the command carried `-R`, and a normalized checkout path
  otherwise. Only two kinds of key need an entry — a coordinate (not a path at
  all) and a path that is right on the machine the transcript came from and
  wrong here, which is the cross-machine case this file is about. A key that is
  already an absolute path holding a `.git` resolves to itself.

  Since round-13 R13-2 the map is mostly DERIVED, and `repoPaths` is an
  override that wins on any conflict (`src/repo-derive.ts`). Each `serve`,
  `ingest`, `sync`, `report` and `confirm-export` run, and both backfill
  scripts (`backfill-search`, `backfill-pipeline`), reads the first `cwd` of one
  transcript per project directory in the local transcript tree, folds it to
  its checkout, and asks that checkout `git remote get-url origin`; a GitHub
  origin gives a `slug → checkout` pair, and every other checkout of the same
  repo (a `-claude` clone) becomes a path alias of the canonical one. The
  canonical checkout is, in order: not under `/tmp`, `/private/tmp`,
  `/var/folders` or a `scratchpad` directory and not a worktree (`-wt-`,
  `-worktrees/`, `/worktrees/`); named after the repo; the shortest path. A
  pushed confirm export carries every checkout the other host knows of each
  repo as `{slug, path}` pairs: for a slug this host has no checkout of, they
  fold onto one canonical; for a slug it has, onto this host's checkout. A
  configured entry wins, and a derived checkout of a configured repo folds onto
  the configured checkout. A repo first seen after `serve` started is derived at
  its next start. Configure an entry only to override what the remote says.

  ```json
  "repoPaths": { "acme-org/acme-platform-e2e": "/Users/rune/source/work/acme-platform-e2e" }
  ```

  **One repo, one key** (markers v19, round-12 R12-1): an entry is also the
  ALIAS between a checkout directory and its GitHub slug, and it is the only
  one the ledger has, because a host that reads another machine's transcripts
  cannot ask `git remote` about a checkout it does not have. Add one for every
  repo whose merges can be keyed both ways — a checkout whose directory name
  is not the repo name especially: `example-org/meadow-muninn` is checked out at
  `~/source/acme/muninn-cloud`, and without the entry its merges split into a
  directory key and a slug key. The same entry, read backwards, gives the
  `merge_confirm` refresh the slug it asks `gh pr view` under when the path
  is not a checkout on this host (see below). A value that names no checkout
  HERE is fine: the mini has no EMPLOYER checkouts and still needs these entries.

  The rule: **every repo whose merges appear in the ledger gets an entry,
  whether or not this host has its checkout.** Without one, a single repo
  splits into a slug key and a path key (`example-org/meadow-web` #3121 under the
  slug, #3108 and #3154 under the path). A second checkout of the same repo
  is a path key whose value is the first checkout, so both fold into one key.
  For the EMPLOYER repos in the ledger's last 60 days:

  ```json
  "repoPaths": {
    "example-org/meadow-api": "/Users/rune/source/acme/meadow-api",
    "/Users/rune/source/acme/meadow-api-claude": "/Users/rune/source/acme/meadow-api",
    "example-org/meadow-web": "/Users/rune/source/acme/meadow-web",
    "example-org/meadow-console": "/Users/rune/source/acme/meadow-console",
    "example-org/meadow-e2e-tests": "/Users/rune/source/acme/meadow-e2e-tests",
    "example-org/meadow-docker-compose": "/Users/rune/source/acme/meadow-docker-compose",
    "example-org/meadow-skattehendelser": "/Users/rune/source/acme/meadow-skattehendelser",
    "example-org/meadow-muninn": "/Users/rune/source/acme/muninn-cloud"
  }
  ```

  The `gh pr view` path needs a `gh` binary the serve job can find. The
  LaunchAgent template sets `PATH` to include `/opt/homebrew/bin` and
  `/usr/local/bin`, and the refresh also probes those two paths itself.

  Values must be **absolute** and are deliberately NOT resolved against the
  config's directory: a checkout is not a path relative to the config file, and
  quietly rebasing a typo'd one would point `git log` at some sibling directory.
  An unresolvable repo is not an error — its merges stay "composed, unconfirmed"
  and the refresh report names it, so that state is never mistaken for
  "we looked and it was not there". **Except where a slug is known** (v19): a
  repo key that is a slug, or a path with a `repoUrls` entry or a slug key in
  `repoPaths`, and that is not a checkout on this host, has its unconfirmed
  PRs asked of GitHub with `gh pr view` (the `gh` CLI, authenticated on this
  host), at most `MERGE_CONFIRM_GH_MAX_CALLS` per refresh.
  **Except where another machine exports it**: see
  [EMPLOYER merge confirmation](#employer-merge-confirmation-the-laptop-exports-the-mini-reads)
  — an owner a pushed export speaks for is never asked of `gh` here.
- `ghConfirmOwners` (optional; **required on a host whose `gh` cannot reach an
  owner in its ledger**) — the GitHub owners this host's `gh pr view` path may
  ask, case-insensitive (`["RuneLind"]`). Absent, any owner except one a FRESH
  pushed confirm export speaks for. A skipped repo reads `gh-not-allowed` in the
  refresh report, with the reason. An export stops speaking for its owners after
  24 hours, and a laptop with its lid closed over a weekend crosses that, so a
  host that never works in an owner's repos — the mini, for `example-org` — must
  list only its own owners here, or every weekend re-enables a `gh` call that
  always fails.
- `confirmExportOwners` (optional, **exporting machine only**) — the owners
  whose `repoPaths`/`repoUrls` repos `confirm-export` lists. Default
  `CONFIRM_EXPORT_DEFAULT_OWNERS` in `src/confirm-export.ts`; set it
  explicitly, so the live owner list lives in the config rather than in the
  code.
- `jiraKeyPrefixes` (optional, **every host whose serve or ingest extracts
  Jira keys** — today the mini, which ingests the laptop's pushed roots too) —
  the Jira project keys a session's `KEY-123` must carry to be stored, uppercase
  letters, digits and `_`. Default `JIRA_KEY_PREFIXES` in
  `src/session-files.ts`. Set it on each such host, and to the same list:
  `session_jira` holds what was extracted under the list in force at ingest
  time, so a prefix added later reads `tracked: true` with no sessions until
  `make backup && make backfill-session-files` re-reads the history, and a
  prefix removed keeps its old rows, reading `tracked: false`, until the same
  target runs with `ARGS=--replace`.
- `confirmExportRepos` (optional, **exporting machine only**) — extra
  `owner/repo` slugs `confirm-export` lists whatever their owner, for a repo the
  dashboard's ledger holds that this machine's `repoPaths`/`repoUrls` do not
  name (`["example-org/meadow-gizmo"]`).
- `formerRepos` (optional) — a checkout that moved to another GitHub repo, keyed
  by its path:

  ```json
  "formerRepos": {
    "/Users/rune/source/private/muninn": { "slug": "RuneLind/old-muninn", "until": "2026-12-18T17:20:04Z" }
  }
  ```

  The new repo numbers its PRs from 1 again, so its #13 and the old repo's #13
  are one ledger key: the new merge showed the old one's date. `until` is when
  the new repo was created, with an offset. To set it up:

  1. Point the checkout's `repoPaths` and `repoUrls` entries at the new repo, on
     every machine that exports confirmations too. A `repoPaths` key left for
     the old slug is refused at load. Give the old slug a `repoUrls` entry of its
     own (`"RuneLind/old-muninn": "RuneLind/old-muninn"`), so its PRs still link.
  2. `make rekey-former-repos` prints the plan.
  3. `make stop`, `make backup`, `make rekey-former-repos ARGS=--write`, then
     `make start`. Serve must be stopped: one still on the old config files the
     old commits under the checkout again, and one on the new config asks GitHub
     for new PRs with the old numbers, and never again once the answer is that
     there is none. From the start on, the confirmation refresh reads the
     checkout's `git log` from `until`, so an old `(#41)` commit cannot confirm
     the new #41.

     The stored rows from before `until` get the old slug as their key. A new PR
     that took an old PR's date gets its commit's date instead, until the
     refresh has asked GitHub for the exact one. `make backfill-pipeline` and
     `make rebuild-pipeline` run this step themselves, because they store the
     old rows they add under the checkout path. An old transcript that arrives
     late is stored that way too: run the step again after one.

  The old rows read `repoKeyUnresolved`, as every slug with no checkout does.
- `repoUrls` (optional) — repo key → the GitHub **`owner/repo`** its PRs live
  under, which is the ONLY source of PR links on the plan page (`GET /api/plans`).

  ```json
  "repoUrls": {
    "acme-org/acme-platform-e2e": "acme-org/acme-platform-e2e",
    "/Users/rune/source/private/muninn": "RuneLind/muninn"
  }
  ```

  A second map rather than a reuse of `repoPaths`, because that one answers a
  different question: it resolves a repo key to a **checkout path**, and a PR URL
  needs a coordinate. Measured 2026-08-14: 55 distinct merge repo keys, only 6 of
  them already coordinates — the other 49 are paths, 35 naming directories that
  no longer exist and 3 naming ones that exist without a `.git`. The alternative
  — asking `git remote get-url` — is a subprocess, which no request or ingest
  tick is allowed to spawn.

  The **key** is the merge's repo key, canonicalized exactly the way the ledger
  canonicalizes a merge's repo — `stripWorktree` first, then the `repoPaths`
  alias map — so all four of these are one key: a checkout path, that path with a
  trailing slash, a `/.claude/worktrees/<id>` copy of it, and the `owner/repo`
  coordinate of a repo `repoPaths` aliases. Where two keys name one canonical
  repo, the entry whose key **is** the canonical key wins (not whichever came
  first: that made the answer depend on the order the JSON happens to be typed
  in). The **value** must be `owner/repo` — a URL or a path is refused at load,
  because it would produce a dead `https://github.com/https://…` href on every PR
  of that repo.

  A repo with no entry renders an **unlinked PR number**, and that is the
  expected common case rather than a misconfiguration: the payload lists the
  repos it could not link (`unlinkedRepos`) so the gap is visible. That list
  counts only merges that **carry a PR number**, so adding the entries it names
  empties it; a bare `gh pr merge` with no number is unlinkable whatever the
  config says and is counted apart (`totals.numberlessMerges`). A guessed
  `RuneLind/<dirname>` URL is never emitted — a plausible link to somebody
  else's repository is worse than no link on a page that audits merges.

  **Filling it in on a new host** (done on the mini 2026-08-15, 0 → 382 of 395
  PRs linked):

  1. Ask the running dashboard which keys need an entry:
     `curl -s localhost:8787/api/plans | jq .unlinkedRepos` — that list is the
     to-do list, and nothing else is.
  2. For each key that is a checkout path, read the coordinate off the checkout
     itself — `git -C <path> remote get-url origin` — and for one that is
     already `owner/repo`, map it to itself. A key whose directory is gone can
     still be mapped if the GitHub repo exists (`gh repo view owner/repo`); the
     PR numbers the ledger recorded were minted there.
  3. Leave malformed keys alone. `/Users/rune/source/private`, `/private/tmp`
     and a key with a trailing `;` are ledger-extraction defects, not repos;
     mapping them in config would legitimize the defect (cleaning belongs to
     the ledger, per the plan). They stay in `unlinkedRepos` on purpose.
  4. `make restart`. The map is canonicalized once at boot
     (`PlanRollupIndex`'s constructor), not re-read on the tick, so an edited
     config does nothing until the server restarts.
- `plansEveryNTicks` (optional, default `5`) — run the plan refresh (index +
  rollup) on every Nth serve tick instead of every tick; `1` is every tick. A
  positive integer, anything else refuses the config. The boot tick always
  runs it, and plan data can lag by about N ticks — see
  [the live strip's refresh](./live-sessions.md#the-plan-strip-which-plan-which-round-which-leg).
- `planDir` (optional) — the mimir `plans/` directory on **this** machine, the
  source of plan files for the plan↔session join (`src/plandir.ts`).

  ```json
  "planDir": "/Users/rune/source/private/mimir/plans"
  ```

  A per-host fact, which is why it is config: mimir lives on the mini and macpro
  is producer-only, and the cross-machine sync above carries transcripts, not
  wikis. **Absent — or present and missing — turns every plan surface off** and
  the reader returns an empty list; it never throws and never guesses a path. A
  relative value resolves against the config file's directory like `db` and
  `localRoot`.

  Set, it also arms the live panel's
  [plan strip](./live-sessions.md#the-plan-strip-which-plan-which-round-which-leg):
  the dashboard warms the plan↔session join on its **ingest tick** (beside
  `warmWindowHourly`, outside the roots guard, so a pure remote receiver re-warms
  too) and `/api/live` gains a `plan` field per session. Unset, that field is
  emitted as `null` and the tick does no plan work at all.
- `muninnUrl` (optional) — base URL of the muninn wiki reader, so a plan row can
  link to its plan.

  ```json
  "muninnUrl": "https://example-mini.tailnet0000.ts.net"
  ```

  muninn binds `127.0.0.1` and is published by `tailscale serve`, which proxies
  the tailnet FQDN on 443 to that loopback port — so the FQDN *is* the address,
  and it carries no port. A `localhost:3010` link is one the dashboard's actual
  reader (a phone in another room) cannot follow. Validated like `liveAttach`'s
  values: http(s), no query or fragment, no control characters, because it ends
  up in an `href`. Absent means plan rows render without a link.
- `remotes[]` — each is `{ host, sshTarget, root? }`. `sshTarget` is a plain
  rsync/SSH source (`<sshHost>:<path>/`); `host` is the label its rows get;
  `root` is where the pulled copy lands (default `data/remote/<host>`).

**Every relative path in this file — `db`, `localRoot`, `codexRoot`, `opencodeDb`,
`planDir`, `remotes[].root`, and the
`data/remote/<host>` default — resolves against the config file's own directory,
never the process working directory.** The stored ingest cursors and
`messages.source_file` keys are derived from those roots, so their meaning has to
be a property of the deployment rather than of whichever shell last ran an
ingest: run the ingest from the wrong directory under the old cwd rule and every
cursor missed, the whole corpus was re-read, and that re-read rewrote
`messages.host` on historical rows (the 2026-07-07 incident). Three guards
enforce it now:

- the store refuses a row whose `host` is not `localHost` or a `remotes[].host`;
- a one-time migration (`PRAGMA user_version = 5`) rewrites the existing relative
  keys to absolute against that same base, declining rather than guessing if it
  is not given one — it runs at the first open of a store that has a base, and
  until it does the DB stays stamped at 4 and retries;
- and once it has run, the store refuses to *write* a relative key at all, so an
  `ingest --config X <relative-root>` cannot re-introduce what the migration just
  removed;
- and at every open the store names, through `onOpenLog` and with the row counts,
  any disagreement between the keys and the base about **which checkout is the
  deployed one** — keys under `…/claude-usage-pr2` opened against
  `…/claude-usage`, or the reverse, which is the worktree's own ingest warning
  about itself. It reads both `cursors` and `messages`, so a half-applied repair
  cannot silence it, and it relates a sibling to the base by a name prefix, so an
  unrelated directory beside the repo does not trip it. It relates every root to
  the base and never two roots to each other, so with three spellings in play it
  fires but under-enumerates. That one warns rather
  than refusing: renaming a checkout is legitimate, and the failure it catches is
  slow (below).

Consequences worth knowing before you run it:

- **An ingest run from a git worktree relabels history.** The worktree resolves
  the roots against its own directory and the upsert takes `source_file =
  excluded.source_file`, so one full re-read rewrites every row to that tree's
  spelling. Nothing looks wrong until the worktree is deleted — then the
  drill-down reports "transcript no longer on disk" for transcripts that never
  moved, and it does not heal, because the canonical cursors are already at full
  offset. On 2026-08-18 that was 281,211 rows and 16,883 of 18,921 sessions here;
  the repair is a prefix rewrite of `messages.source_file` plus deleting the
  duplicate-spelling cursors, whose canonical twins carry the same offsets. Run
  `ingest`/`serve` from the deployed checkout only.
- **Absolutizing pins the keys to this checkout's path.** Move or rename the repo
  and every stored cursor stops matching, so the next ingest re-reads the whole
  corpus (minutes, and — since a re-read re-applies `host`— it is the one moment
  a wrong `localHost` would be applied to all of history). Fix the config and
  re-run in place rather than moving the directory under a live DB.
- **The DB grows by about a quarter** — measured 173 MB → 216 MB on the
  2026-08-03 snapshot: the absolute prefix added to ~278k `source_file` values
  and ~26k cursor keys, plus ~19 MB for the two indexes `SCHEMA` adds in the same
  release (`idx_messages_local_date`, `idx_messages_host_timestamp`). `VACUUM`
  afterwards if that matters.
- If a remote root's directory has been retired while its rows are still in the
  DB, the migration will decline permanently (it checks each key prefix is on
  disk, which is how it tells the right base from a plausible wrong one). Restore
  the directory or delete those rows.

## Sync

```bash
bun run src/main.ts sync                       # uses ./claude-usage.json
bun run src/main.ts sync --config /path/to.json --db data/usage.db
```

`sync` runs `rsync -az --delete <sshTarget> data/remote/<host>/` for each remote
(a is archive so mtimes are preserved for the scanner's cursor; `--delete`
mirrors the source), then runs one multi-host ingest over the local + remote
trees. rsync replaces files via temp+rename, which the scanner's
offset-invalidation rule already tolerates (a file whose size/mtime regressed is
re-read from 0; dedup makes that idempotent). If a remote's rsync fails, sync
logs it and still ingests whatever is already on disk.

`ingest` and `serve` also accept `--config`, so the always-on dashboard can
ingest the already-synced trees itself:

```bash
bun run src/main.ts serve --config claude-usage.json   # local + remotes, per-host
```

## Push mode (when the source can't run sshd, e.g. MDM)

The pull above needs **Remote Login on the source machine**. Some machines can't
allow that — e.g. a MDM-managed laptop where compliance forbids an open SSH
server. In that case invert the transport: the source machine acts as an
*outbound-only* rsync/ssh **client** and pushes its tree into the dashboard
host's `data/remote/<host>/`, and the **dashboard host** runs sshd instead. No
code changes — the dashboard's `serve` job already ingests `data/remote/<host>/`
on its `--interval`, so once the pushed files land they're picked up
automatically. Retire the pull job (`com.rune.agent-usage-sync`) on the
dashboard host; its `sshTarget` in the config becomes unused (only the `root` is
read for ingest).

The push mirrors the pull — `rsync -az --delete
~/.claude/projects/ <dashUser>@<dashIP>:<repo>/data/remote/<host>/`, plus ssh
keepalives and `--timeout` so a dead link cannot hang the job — installed
as a LaunchAgent **on the source machine**:
`deploy/com.rune.agent-usage-push.plist` (its header has the full one-time key +
Remote-Login setup). This keeps the byte-for-byte mirror (deletions included) and
needs neither bun nor a repo checkout on the source — just `/usr/bin/rsync`.

**A twin of that job carries the work profile** —
`deploy/com.rune.agent-usage-push-work.plist` pushes `~/.claude-work/projects/`
to `data/remote/macpro-work/`, installed the same way with the same key. It is
the personal command with other folders, and `test/work-push.test.ts` fails if
the two differ in anything else. The dashboard host needs the matching
[`accountRoots`](#config) entry; without it the files land and
are ignored. Its freshness is
`claudeusage_account_transport_timestamp_seconds{account,host}`, which ages both
when the push is dead and when the work profile is idle.

The work profile's rate-limit capture is wired by hand, since
`install-capture-scripts.sh` only knows `~/.claude`. Give the profile a status
line of its own and add this after its `input=$(cat)`:

```bash
printf '%s' "$input" | CLAUDE_USAGE_RATELIMITS_DIR="$HOME/.claude-work/projects/.claude-usage-ratelimits" "/ABS/PATH/scripts/capture-ratelimits.sh" >/dev/null 2>&1 &
```

It must not share, copy or call the personal status line: that one writes to the
personal folder, and the personal limit cards would show the work account. Its live
sessions are wired the same way; see [A second
profile](./live-hooks.md#a-second-profile-the-work-subscription).

**A third push job carries the opencode database** —
`deploy/com.rune.agent-usage-push-opencode.plist`, installed the same way on the
same machine, reusing the same key and the same dead-link guards. It is separate
rather than bolted onto the transcript job because the two disagree on every
parameter that matters:

* It pushes a **`.backup` snapshot**, not the live file: a WAL database copied
  without its `-wal` arrives malformed. It then runs `PRAGMA journal_mode=DELETE`
  on that snapshot, which is not cosmetic — `.backup` inherits the source's
  journal mode, the dashboard host opens this file READ-ONLY, and a read-only
  open of a WAL database with no `-shm` beside it fails outright. Without the
  flip the mini reports a skipped opencode pass forever.
* Its mtime guard is over `opencode.db` **and `opencode.db-wal`**, and
  deliberately not `-shm`: the main file only changes at a checkpoint, while the
  job's own read-only snapshot bumps the `-shm` (measured), which would make
  every tick look like a change.
* **15 minutes**, not 60 seconds. The transcript job exits 0 when nothing
  changed, so chaining this behind it would skip every push on a day of
  opencode-only work; in front of it, a minutely tick would snapshot ~450 MB
  sixty times an hour.
* **No `--delete`**, and it lands in `data/opencode/` — a directory that is
  neither `data/` nor a `remotes[].root`, because those are mirrored with
  `--delete` and `data/` holds the production database.

Measured end to end on the source machine (2026-09-15) against the live 452 MB
database: `.backup` 0.54 s, the journal-mode flip 4 ms, first `rsync -az` 4.7 s
(81 MB on the wire), steady-state 3.9 s and 4.3 MB after a 4 MB append (delta
transfer, 103x speedup). A cold whole-file transfer fits the 900 s interval about
190 times over, so the row-filtered export is not needed **for the wire**.

**What it does cost is local writes.** Every tick that fires writes a full
~452 MB snapshot to the source machine's SSD before rsync reads a byte of it: 96
ticks in a day of continuous opencode use is **~43 GB/day of writes**, to a temp
file deleted seconds later. The mtime guard keeps that honest — a day with no
opencode work costs nothing — but on an active day it is the real price of the
whole-file design, and it is the argument for building the row-filtered export,
not the transfer time.

**Order matters, and getting it wrong is a KeepAlive loop.** The dashboard host
must already be running the code that understands `opencodeDb`'s object form: a
`{ path, host }` object against older code fails `parseConfig` with
`config.opencodeDb must be a string`, and under the serve LaunchAgent that is a
crash every few seconds. So:

1. On the **mini**: pull and `make restart` (this also runs migration 12).
2. On the **mini**: point the config at what will land —
   `"opencodeDb": { "path": "data/opencode/macpro.db", "host": "macpro" }` — and
   `make restart` again. The boot line names the path and the host label. **The
   file does not have to exist yet**, which is what keeps this step ahead of the
   next one instead of behind it: a path with nothing at it degrades to one line
   per tick, `opencode: SKIPPED — no opencode database at <path>`, and the
   Claude ingest is untouched (`ingestOpencode` never throws for a source-side
   problem). The line stops once the first snapshot lands.
3. On the **Mac Pro**: install the push LaunchAgent.

`host` may be a label from `localHost`/`remotes[]`, or a raw machine name that
`hostAliases` maps onto one. Anything else is refused at startup with one line
and exit 1, before any database is opened.

## Remote project attribution

Project attribution normally uses each entry's `cwd` mapped up to the nearest
`.git` project root (see [ingest](./ingest.md#what-it-does)). That **can't** work for a rsync'd remote tree: its
`cwd`s point at the *remote* machine's filesystem, which doesn't exist on the
dashboard host, so the `.git` check would answer "no root" for every path and
each subdirectory cwd would become a bogus separate project. For `remote: true`
roots we therefore derive project roots **from the data**: a pre-pass reads the
head of each transcript file and collects its session **start** `cwd`
(worktree-stripped) — the same identity Claude Code itself groups transcripts
by. Every start cwd is a project root; mid-session `cd` cwds fold up onto the
*nearest* enclosing start cwd. A stray session launched from a shallow
directory (say, the home dir) therefore claims only its own entries instead of
swallowing every project beneath it, and a session deliberately started in a
repo subdirectory stays its own bucket, mirroring Claude Code's transcript
layout.

That pre-pass is **not cheap the first time**. Its cost is per FILE, not per
byte — about 0.3 ms of open/read/close each, or **9.6–13.5 s** over the macpro
mirror's 30,286 files under quiet load (48–90 s when something else is hammering
the disk; walked and measured 2026-09-05). So it sits behind a cursor gate and
runs only on ticks where a mirror actually moved. On those ticks a module-level
memo in `src/scan.ts`, keyed `(path, size, mtimeMs)`, answers for every file
rsync left alone: a warm pre-pass over the same mirror is **60–70 ms** in the
two-argument form the scanner calls (5 runs; 0.068 s as `stage="prepass"` on a
scratch serve whose gate was re-opened by removing one mirror cursor), being a
stat per file plus a real read for the handful that
changed. Walking the tree costs *more* than stat'ing it (~90–120 ms), so the
scanner hands the pre-pass the file list it has already materialised and the
walk drops out of the warm cost entirely — the one-argument form that walks,
which only `scripts/backfill-search.ts` uses, is **0.17–0.18 s** warm.

The **boot** tick pays the full cold read, visible as
`claudeusage_tick_duration_seconds{phase="boot"}`. That is deliberate, and it is
forced rather than left to chance: the cursor gate is persisted in SQLite while
the memo is not, so a serve restart while the mirror is idle would otherwise
reach a tick with every cursor current and a cold memo, and defer the ~10 s onto
whichever later tick the mirror first moved on — a `phase="steady"` tick, whose
scrape it would then censor. So the serve tick asks for **priming**: for a
`remote: true` root it has not read yet in this process, the pre-pass runs
regardless of the gate. Per root, and once — every later tick is gated as before.

Since 2026-11-24 that boot read is **warm across restarts**: serve persists the
memo to a sidecar beside its database (`data/prepass-memo.json`) and seeds the
memo from it before the boot tick. The key is unchanged — exact size and
`mtimeMs`, so a mirror file rsync grew since the write misses and is re-read —
and the boot pass still runs (priming), now as a stat per file. Measured on a
copy of the production database over the real 47k-file mirror: the boot pre-pass
went from 10–25 s to 0.10–0.19 s, and `/api/version` answered 3.85–9.97 s after
process start over six warm boots (17–32 s cold). The plans stage, not the
pre-pass, sets that spread: the 9.97 s boot spent 8.2 s in it. The file holds,
per remote root, only the files that root's latest pass walked and only entries
with a cwd (7.7 MB for 47,123 entries; one write 21–27 ms, one load ~17 ms). It is written by tmp-and-rename after the first
tick, then at most every 10 min, and at shutdown — and only when something
changed. The file records a derivation key — a hash of the source of the code
that derives a start cwd (`firstCwd`, `isApiRequestLine`, `stripWorktree`,
`collectStartCwds`) — and a file written by different code is not used, so a
change to that derivation re-reads the mirror once instead of never. Only the
configured remote roots are loaded and written; a root removed from the config
drops out at the next write. A missing, truncated or malformed file seeds nothing and the boot pass
is the cold read. To reset it, stop serve first — `make stop`,
`rm data/prepass-memo.json`, `make start`: serve writes its in-memory memo at
shutdown, so a file deleted under a running serve comes back at the next
`make restart`. `ingest`, `sync` and the backfill neither read nor write it.

Priming is **opt-in, and only `serve` opts in** (`IngestSources.primeStartCwds`,
default false). It buys a long-lived process cheap later ticks; a one-shot
`usage ingest` / `usage sync` is a fresh process with no later tick to spend a
warm memo on, so priming there would be the full cold read on every invocation —
10.43–10.76 s a run against 0.86–0.87 s, measured end to end with every cursor
current over a copy of the production database (2026-09-05). Those verbs keep
the gated behaviour.

The memo holds one entry per distinct path the **process** has ever seen, at
~359 B each — **10.4 MB** at the mirror's 30,286 files (2026-09-05). Measured as
the RSS a process retains after building the map from the real path list and
releasing that list, against a **post-walk** baseline so the walk's own residue
is not charged to the memo: 10.36 / 10.38 / 10.41 MB over three runs, against a
control that built no map and moved 0.00–0.02 MB. Most of it is the key string,
which the memo is the only holder of once a
tick's file list goes out of scope. Small, but genuinely unbounded: the mirror is
`rsync --delete`d, so a file deleted upstream is simply never walked again and
its entry survives until the process restarts. And it accepts one staleness the
cursor path already accepts: a rewrite that preserves byte length within one
`mtimeMs` keeps the old start cwd. On the mirror that window is a whole
**second**, not a millisecond, because rsync stamps whole-second mtimes; `size`
still discriminates, since transcripts grow rather than being rewritten in
place.

## Same project on two machines / no double counting

A project you worked on from both machines appears as **one** project row
listing both hosts *iff its cwd path is identical on both* (same username and
layout, e.g. `/Users/rune/...`); otherwise the two machines' paths are honestly
distinct projects. Rows are keyed on `(message_id, request_id)`, and each
machine mints its own message ids, so the honest rsync case **never** collides —
the local tree and a remote copy hold disjoint ids. The only way the same key
lands under two hosts is if transcript files were *manually* copied between
machines; in that case the newer-timestamp row's host wins (ties resolve to the
last writer) and we don't merge hosts. Re-ingesting the same key from the same
host keeps that host.

## launchd (and systemd) — which jobs run where

> **On Linux, `make install-serve` installs a systemd user unit
> (`deploy/agent-usage-serve.service`) instead of a LaunchAgent, and every
> other verb — `restart`, `start`, `stop`, `status`, `logs`, `uninstall` —
> dispatches on `uname -s` the same way.** The rest of this section describes
> the macOS spelling of the **serve** job; the unit is its counterpart and
> `test/deploy-units.test.ts` fails the build if the two stop describing the
> same command. `SERVE_HOST` means the same thing on both and defaults to
> `127.0.0.1` on both. Logs go to journald there (`make logs` reads it), and a
> user unit needs `sudo loginctl enable-linger $USER` to survive logout and
> start at boot — `make install-serve` reports whether that is on rather than
> doing it. The **other** jobs below (sync, push, push-work, push-opencode, reap and
> confirm-export) remain macOS-only: they are this deployment's two Macs.
>
> A host with **neither** service manager (a container, WSL1, a minimal image)
> installs nothing — use [`scripts/ensure-serve.sh`](../scripts/ensure-serve.sh)
> and its `SessionStart` hook instead.

Seven LaunchAgent plists live in `deploy/`. Three (**serve**, **sync** and
**confirm-export**) are templates for the checkout they run out of: `make
install-serve` and `make install-confirm-export` render and load theirs, and
**sync** has no target, so you fill it in by hand. All three take `__BUN__` (from
`which bun`), `__REPO__` (this checkout's absolute path) and `__LOGDIR__`
(`~/Library/Logs/agent-usage`). The **serve** plist, the only one that listens,
adds `__HOST__` (the bind address) and the `__CONFIG_FLAG__` / `__CONFIG_PATH__`
pair, which becomes `--config` and the config path on a multi-machine host and is
**deleted outright** on one with no `claude-usage.json` (`serve` exits 1 on a
`--config` that is not there, so leaving those two in place installs a job that
only crash-loops). The **confirm-export** plist adds `__CONFIG_PATH__`, which it
always needs, and `__HOME__` (your home directory). The other four
(**push**, **push-work**, **push-opencode** and **reap**) hardcode their paths and take only the
dashboard's address, from `make render-hand-plists`, because they are installed by
hand on another machine. (Only the three **push** jobs need no checkout on that
machine — the **reap** job runs
`scripts/reap-sessions.sh` out of one and needs the repo present, just not bun.)
Which ones you install depends on the machine's role and whether the source can
run sshd — [`deploy/README.md`](../deploy/README.md) is the table.

**Dashboard host (always-on hub, e.g. the mini) — always:**

```bash
# Keep the dashboard up (loopback + this host's Tailscale address). It also
# ingests the local tree + every data/remote/<host>/ dir every --interval min,
# so pushed/pulled files are picked up with no separate job.
#
# SERVE_HOST IS NOT OPTIONAL ON THIS HOST. The default renders 127.0.0.1, which
# is right for a machine that serves only itself and wrong for this one: drop
# the argument and the mini answers loopback alone, every heartbeat, event and
# reap POST the mac pro sends to <your-tailscale-ip>:8787 is dropped in a backgrounded
# curl, and the phone stops loading the dashboard. Nothing says so — `make smoke`
# curls 127.0.0.1 and passes, `make status` shows a live PID.
#
# A COMMA LIST, NOT 0.0.0.0: serve binds one listener per address in the one
# process, so this reaches everything 0.0.0.0 did except the home LAN
# (<your-lan-ip>), which had an unauthenticated view of verbatim prompt text.
# Substitute this host's own Tailscale address (`tailscale ip -4`).
make install-serve SERVE_HOST=127.0.0.1,<your-tailscale-ip>   # renders every placeholder, mkdirs, bootstraps

# Better: say it once. A gitignored local.mk in the repo is read by every
# install/deploy/run, so a bare `make install` keeps the Tailscale bind:
echo 'SERVE_HOST ?= 127.0.0.1,<your-tailscale-ip>' > local.mk

# ...or the same thing by hand:
mkdir -p ~/Library/Logs/agent-usage
cp deploy/com.rune.agent-usage-serve.plist ~/Library/LaunchAgents/
#    edit __BUN__ / __REPO__ / __LOGDIR__ / __HOST__ in the copy
#    __HOST__ left unrendered is not a silent failure: the job dies at bind, and
#    serve names the address it could not bind, so the log says __HOST__ back.
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.rune.agent-usage-serve.plist
```

**Then pick a transport per source machine:**

- *Source can run sshd* → install the **pull** job on the dashboard host
  (`com.rune.agent-usage-sync.plist`) and enable Remote Login on the source.
  See ["Config"](#config) / ["Sync"](#sync) above.
- *Source can't run sshd* (e.g. a MDM-managed laptop) → install the **push**
  job on the *source* (`com.rune.agent-usage-push.plist`) and run sshd on the
  dashboard host instead. See ["Push mode"](#push-mode-when-the-source-cant-run-sshd-eg-mdm).

> **This deployment (2026-07):** the Mac Pro is MDM-managed and cannot run
> sshd, so it uses **push**. The pull job on the mini is retired (booted out,
> its LaunchAgent renamed `.plist.disabled`). The mini runs only `serve` + sshd;
> the Mac Pro runs `com.rune.agent-usage-push`.

Logs go to `~/Library/Logs/agent-usage/agent-usage-{serve,sync,push,reap}.{out,err}.log`
(`make logs` tails the dashboard's pair). launchd **does** create that directory
if it is missing (verified on Darwin 25.5.0), so a `mkdir -p` is belt-and-braces
— worth doing for the `0755` rather than launchd's `0744`, but never the reason
a log is missing. `make install-serve` does it for you. Remove a job with
`launchctl bootout gui/$(id -u)/<label>`.

A **changed plist** needs bootout + bootstrap, not `make restart` (which only
kickstarts the loaded job): `make install-serve SERVE_HOST=127.0.0.1,<your-tailscale-ip>` on the
dashboard host — the argument for the reason above, and every re-render needs it,
not just the first — and on the Mac Pro an `scp` **from** the mini (there is no
sshd there to copy *into*) plus three `launchctl` lines, run locally on it. See
[`deploy/README.md`](../deploy/README.md) for the per-host sheet.

## Mac Pro (source machine) setup, end to end — push transport

The Mac Pro is MDM-managed, so it **pushes** (it can't accept the pull). On
the **Mac Pro**:

1. **Stop history loss** — set `cleanupPeriodDays` in `~/.claude/settings.json`
   so transcripts aren't deleted after ~30 days (do this on every machine, before
   anything else — nothing here can recover a transcript Claude Code has removed):
   ```json
   { "cleanupPeriodDays": 3650 }
   ```
2. **Create a push key** (no passphrase, so launchd can use it unattended) and
   print its public half:
   ```bash
   ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519_claude_usage_push
   cat ~/.ssh/id_ed25519_claude_usage_push.pub
   ```
3. **On the dashboard host (mini):** enable Remote Login
   (`sudo systemsetup -setremotelogin on`) and append that public key to
   `~/.ssh/authorized_keys`. Confirm both machines are on the same tailnet.
4. **Back on the Mac Pro:** seed the mini's host key and prove auth works, then
   install + start the pusher:
   ```bash
   ssh -i ~/.ssh/id_ed25519_claude_usage_push rune@<your-tailscale-ip> true
   mkdir -p ~/Library/Logs/agent-usage       # belt-and-braces; launchd creates it too

   # Fetch the RENDERED plist FROM the mini, after `make render-hand-plists`
   # there has filled deploy/local.env's address into deploy/rendered/. There
   # is no checkout on this machine to `cp` from, and no sshd here for the
   # mini to push it into — macpro -> mini is the only direction that works,
   # and it is the one the transport uses.
   scp rune@<your-tailscale-ip>:/Users/rune/source/private/claude-usage/deploy/rendered/com.rune.agent-usage-push.plist \
       ~/Library/LaunchAgents/

   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.rune.agent-usage-push.plist
   launchctl kickstart -k gui/$(id -u)/com.rune.agent-usage-push   # run once now
   tail -f ~/Library/Logs/agent-usage/agent-usage-push.err.log    # watch it
   ```

The push job needs neither bun nor a repo checkout on the Mac Pro — just
`/usr/bin/rsync` and that one plist (which is why it has to be fetched rather
than copied out of a clone). The mini's Tailscale IP comes from deploy/local.env
through `make render-hand-plists`; if the username or home path differ from
`rune@…:/Users/rune/...`, edit the plist's paths.
The dashboard host still needs the same `cleanupPeriodDays` for its own local
tree and the `serve` job — that's it. Every 10 minutes the Mac Pro pushes into
`data/remote/macpro/` and the mini's `serve` ingests it within `--interval`.

## EMPLOYER merge confirmation: the laptop exports, the mini reads

The mini confirms a UI-merged PR from a local checkout (`git log`) or, with no
checkout, from `gh pr view`. Neither works for EMPLOYER repos there: the mini has no
example-org checkout and its `gh` is not authorized for example-org SAML SSO (ruled
2026-10-03: it never will be). The laptop has both, so it does the asking:

1. **Laptop** — `com.rune.agent-usage-confirm-export` (`make
   install-confirm-export`) runs every 10 minutes:
   ```bash
   bun run src/main.ts confirm-export --config claude-usage.json \
       --out ~/.claude/projects/.claude-usage-confirm-export.json
   ```
   Two `gh pr list` calls per repo, three when the list is asked again: a reachability probe
   (`--state open --json number,state,headRefName,author`, whose answer is also
   the repo's open PRs, round 15), then
   `gh pr list -R <slug> --state merged --json number,title,mergedAt,mergeCommit,mergedBy,author,headRefName,id --limit 300`,
   asked again at `--limit 1000` when the first answer ends inside the window,
   and cut to the window on this side. Neither call may use `--search`, or
   `--author`, which gh turns into a search: on 2026-11-04 search returned 0 of
   meadow-web's 96 merged PRs since Oct 5 and 2 of meadow-api's 58. gh lists by
   creation, newest first, so a repo past the limit reads as truncated only when
   its deepest entry is still inside the window. The call runs
   for every `repoPaths` key (configured or derived from a checkout's remote,
   see `repoPaths` above) or `repoUrls` value whose owner is in
   `confirmExportOwners` (default `example-org`), plus every `confirmExportRepos`
   slug, since the ledger's 90-day horizon (`--since` overrides). **Only PRs you
   authored or merged** (ruled 2026-10-03, widened by round-13 R13-3): one `gh
   api user --jq .login` per run names you, and the list is filtered on
   `author.login` or `mergedBy.login` before anything is written, so a
   colleague's own merge never leaves the laptop, while a Dependabot PR you
   merged is in the file (the `author:@me` search before R13-3 missed
   meadow-api #3535). A failed login lookup writes nothing. The file is
   `{generatedAt, host, owners, user, repos: {<slug>: [{pr, sha, subject, mergedAt, author, mergedBy, headRef, nodeId}]}, open: {<slug>: [{pr, headRef, author}]}, listedAt: {<slug>: <iso>}, paths: [{slug, path}]}`;
   `open` holds the OPEN PRs you authored (round 15), whose heads credit a
   branch target before its PR merges; a repo whose call failed keeps its
   previous `open` list while that list is at most 7 days old
   (`PIPELINE_OPEN_HEAD_MAX_AGE_DAYS`), and a PR in both lists is read as merged;
   `user`, `author`, `mergedBy` and `headRef` are absent in a file from an
   older build, and so is `nodeId` (GitHub's `PR_kw…` id, since markers v31,
   which resolves an enqueue that names its PR by node id alone); an older
   reader ignores them, and a newer one reads a file without them,
   written atomically. `paths` lists the laptop's checkout of every repo it
   knows one of, at any owner, so the mini learns slug ↔ path pairs without a
   `repoPaths` entry; a file without it (an older build) reads as no pairs. A successful call replaces that repo's list with the
   window, logging once any PR the previous file held inside the window and the
   answer lacks, since a silent replace is how two repos went to 0; the next
   complete answer restores them. A repo whose call fails keeps the previous file's list **and its
   `listedAt`**, so the mini can tell how old that list is; when every repo
   fails nothing is written. Each run logs one summary line with the per-repo
   counts, plus one line per failing repo. A repo the token cannot read, a
   nonexistent slug or a example-org repo once SSO lapses, fails the probe, so it
   counts as failed and keeps its previous list.
   A example-org repo the laptop has a checkout of, and has run a session in, is
   listed without config; one it has none of must be named in `repoUrls` or
   `confirmExportRepos`. The mini's refresh names a gap as `not in any export`.
2. **Transport** — the file sits inside `~/.claude/projects/`, the tree the
   existing push job already rsyncs, so it lands at
   `data/remote/<host>/.claude-usage-confirm-export.json` on the next push tick.
   The push job is unchanged. No transcript walker reads it (`.json`, not
   `.jsonl`). The transport-freshness walk behind
   `claudeusage_remote_transport_timestamp_seconds` reads every file's mtime,
   so it skips this file and its temp files by name: rewritten every 10
   minutes, it would otherwise keep that gauge fresh while the laptop is idle.
3. **Mini** — the merge-confirm refresh (serve tick and `report --pipeline`)
   reads that file under every `remotes[].root`. A repo with no checkout whose
   slug the file lists has its **unconfirmed** PRs confirmed from it
   (`merge_confirm.source = 'remote-gh'`, `confirmed_at` = that repo's
   `listedAt`), under the same key the ledger rows use, and held to the same
   provenance rule as a `gh` row. `generatedAt` is when the export run
   started, and each repo's `listedAt` is stamped after its own `gh` call, so a
   repo listed in that run reads at or after `generatedAt` and one whose call
   failed carries a previous run's stamp, before it. The report line names the
   repo's `listedAt`, and says its list keeps failing only when it is before
   `generatedAt`. An owner the file
   lists in `owners` is never asked of `gh`, even for a repo the file does not
   cover (`gh-not-allowed: <slug> is not in any export`) — **while the export is
   under 24 hours old** (`CONFIRM_EXPORT_COVERAGE_MAX_MS`). Past that, the
   owner counts as uncovered and `gh` may be asked unless `ghConfirmOwners`
   denies it — so the mini's config **must** set `"ghConfirmOwners":
   ["RuneLind"]`: a closed laptop lid over a weekend crosses 24 hours, and the
   lapse is only for a host whose `gh` can reach the owner. The serve log warns
   once when the export crosses the limit (naming what to check: the laptop
   asleep, or its confirm-export job failing) and once when it is fresh again,
   and `report --pipeline` prints a line for it. A stale file only delays
   confirmations; it never removes one.

   The export lists only PRs the exporter's `gh` user authored or merged, so a
   covered repo's PR nobody there authored or merged stays unconfirmed on the
   mini (`composed-unconfirmed` or `merge-unconfirmed`); the report line for a
   covered repo says so.

   Every exported PR whose `mergedBy` is the file's `user`, merged inside the
   ledger window, with no merge event of any session under its canonical
   (repo, PR), is a `landed-unledgered` ledger row (round-13 R13-3) on both
   `GET /api/pipeline` and `report --pipeline`: a UI merge from a shared
   compose, a merge script, a merge nobody stated. A PR you authored and
   someone else merged is not one. Each exported PR's `headRef` is also the
   GitHub head source for branch-target review credit (`Review target:
   owner/repo@branch`, ruling C3): its slug is re-keyed onto the canonical
   repo (the alias map, then `repoUrls` read backwards). Only repos the
   export lists get that credit — the example-org repos today; a RuneLind repo the
   export does not list gets none, and the mini never asks `gh` for it.

Check it on the mini: `bun run src/main.ts report --pipeline --config
claude-usage.json --no-refresh` reads the result, and the refresh lines in a
plain `report --pipeline` say `from macpro's export (generated …)`.

## Tailscale auth — stop the recurring "log in with web" prompts

The sync dies silently whenever Tailscale demands a browser re-authentication.
There are **two independent** timers that cause this, and both must be turned
off (fixed 2026-07-07):

1. **Node key expiry** — by default every device's node key expires after
   ~180 days; the machine drops off the tailnet until you re-auth in a browser.
   Fix: [admin console → Machines](https://login.tailscale.com/admin/machines)
   → **⋯** on each always-on machine → **Disable key expiry**. Verify with
   `tailscale status --json`: the `KeyExpiry` field disappears entirely when
   expiry is disabled.

2. **Tailscale SSH check mode** — the push transport is plain ssh, and if the
   tailnet ACL's `"ssh"` rule uses `"action": "check"`, every SSH session past
   the check period (default 12 h) demands a fresh browser auth, independent of
   node keys. The symptom in `~/Library/Logs/agent-usage/agent-usage-push.err.log`:
   ```
   # Tailscale SSH requires an additional check.
   # To authenticate, visit: https://login.tailscale.com/a/...
   ```
   Fix: [admin console → Access Controls](https://login.tailscale.com/admin/acls),
   change the ssh rule to `"action": "accept"`:
   ```json
   "ssh": [
       {
           "action": "accept",
           "src":    ["autogroup:member"],
           "dst":    ["autogroup:self"],
           "users":  ["autogroup:nonroot", "root"]
       }
   ]
   ```
   `accept` still requires the device to be authenticated on the tailnet; it
   only drops the per-session browser check, which is the right trade for
   unattended machine-to-machine jobs. Takes effect immediately, nothing to
   restart. Verify: `ssh rune@<your-tailscale-ip> 'echo ok'` prints just `ok` with
   no `# Authentication checked with Tailscale SSH` banner.

Disabling key expiry alone is **not** enough — the SSH check prompt comes back
on its own 12-hour cycle even with non-expiring keys.
