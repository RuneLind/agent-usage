# `deploy/` — which service job goes on which host, and how it is updated

Six LaunchAgent plists and one systemd user unit live here. They are **not**
interchangeable and there is no target that installs all of them: four are
templates rendered from this checkout — two of those, the serve plist and the
serve unit, are the *same* job spelled for the two platforms, so exactly one of
them is ever rendered on a given host, and the confirm-export plist is rendered
on the laptop only. The other four (push, push-work, push-opencode, reap) are hand-installed
on a machine the dashboard's Makefile never runs on.

| file | Runs on | Placeholders | Needs a checkout there? | Installed by |
|---|---|---|---|---|
| `com.rune.agent-usage-serve.plist` | dashboard host (the mini) | `__BUN__`, `__REPO__`, `__LOGDIR__`, `__HOST__`, `__CONFIG_FLAG__`, `__CONFIG_PATH__` | yes (it runs `bun run src/main.ts`) | `make install-serve` **on macOS** |
| `agent-usage-serve.service` | a **Linux** dashboard host — the systemd counterpart of the plist above | `__BUN__`, `__REPO__`, `__HOST__`, `__CONFIG_ARGS__` | yes | `make install-serve` **on Linux** |
| `com.rune.agent-usage-sync.plist` | dashboard host — the **pull**, retired in this deployment | `__BUN__`, `__REPO__`, `__LOGDIR__` | yes | by hand (`sed` + `bootstrap`) |
| `com.rune.agent-usage-push.plist` | the **source** machine (Mac Pro) | `__DASHBOARD_IP__` — rendered on the mini by `make render-hand-plists`, then fetched | **no** — `/usr/bin/rsync` and the plist, nothing else | by hand, on that machine |
| `com.rune.agent-usage-push-work.plist` | the **source** machine (Mac Pro) — the work profile `~/.claude-work`, beside the transcript push | `__DASHBOARD_IP__` — rendered on the mini by `make render-hand-plists`, then fetched | **no** — `/usr/bin/rsync` and the plist | by hand, on that machine |
| `com.rune.agent-usage-push-opencode.plist` | the **source** machine (Mac Pro) — the opencode database, beside the transcript push | `__DASHBOARD_IP__` — rendered on the mini by `make render-hand-plists`, then fetched | **no** — `/usr/bin/sqlite3`, `/usr/bin/rsync` and the plist | by hand, on that machine |
| `com.rune.agent-usage-confirm-export.plist` | the **laptop** (EMPLOYER checkouts + an SSO-authorized `gh`) | `__BUN__`, `__REPO__`, `__LOGDIR__`, `__CONFIG_PATH__`, `__HOME__` | **yes** — it runs `bun run src/main.ts confirm-export` | `make install-confirm-export` **on the laptop** |
| `com.rune.agent-usage-reap.plist` | any non-dashboard host | `__DASHBOARD_IP__`, `__DASHBOARD_PORT__` — rendered in that checkout by `make render-hand-plists` | **yes** — it runs `scripts/reap-sessions.sh` out of the checkout | by hand, on that machine |

The serve job is **one job with two spellings**, not two jobs: `make
install-serve` picks by `uname -s`, and `test/deploy-units.test.ts` fails the
build if the plist and the unit stop describing the same command. A host with
neither service manager (a container, WSL1, a minimal image) installs nothing —
`scripts/ensure-serve.sh` starts the dashboard from a Claude Code `SessionStart`
hook instead, and the service targets say so rather than dying on a missing
`launchctl`.

The `__CONFIG_*__` placeholders exist because `serve` **exits 1** when handed a
`--config` that is not there: a single-machine host has no `claude-usage.json`,
so the installer renders the flag in when the file exists and drops it entirely
when it does not. Before that, `make install-serve` on such a host installed a
job that could only crash-loop.

Why the split: the Mac Pro is MDM-managed, cannot run sshd, and **pushes** over
ssh instead of being pulled from. Nothing that runs out of this checkout can
install or restart a job there — a `sed`-over-`deploy/*.plist` loop would be a
no-op for exactly the two jobs that need a human. The dashboard host runs the
reaper *in-process* inside `serve`, so it does **not** install the reap job
(`deploy/install-capture-scripts.sh` gates on the same fact).

**"No checkout on the Mac Pro" is true of the PUSH job only.** The push job
really does need nothing but `/usr/bin/rsync`. The **reap** job is the opposite:
its `ProgramArguments` invoke `scripts/reap-sessions.sh` by absolute path out of
a clone, and its own header says *the checkout must outlive the install*. A host
running reap needs the repo present (and the path inside the plist edited to
match); it still needs no bun.

**The confirm-export job feeds the push job; it does not replace it.** It writes
`~/.claude/projects/.claude-usage-confirm-export.json`, which the unchanged push
job carries to the mini like any other file in that tree. Install it after
merge, on the laptop only:

```bash
cd /Users/rune/source/private/claude-usage && git pull --ff-only
# the laptop's claude-usage.json must name every example-org repo the mini's ledger
# holds, in repoPaths, repoUrls or confirmExportRepos
bun run src/main.ts confirm-export --config claude-usage.json --out /tmp/confirm-export.json
make install-confirm-export
tail ~/Library/Logs/agent-usage/agent-usage-confirm-export.out.log
```

On the mini, `claude-usage.json` **must** carry `"ghConfirmOwners":
["RuneLind"]` — the owners its `gh` can reach, and nothing else. The export
stops covering `example-org` after 24 hours, which a closed laptop lid over a
weekend crosses; without the allowlist the mini then asks `gh` about example-org
PRs, a call that always fails on SAML. Restart the serve job after the edit
(`make restart`).

See [`docs/cross-machine.md`](../docs/cross-machine.md#employer-merge-confirmation-the-laptop-exports-the-mini-reads).

## Logs

Every job writes to **`~/Library/Logs/agent-usage/`**:

```
agent-usage-serve.{out,err}.log     agent-usage-push.{out,err}.log
agent-usage-push-work.{out,err}.log agent-usage-push-opencode.{out,err}.log
agent-usage-sync.{out,err}.log      agent-usage-reap.{out,err}.log
agent-usage-confirm-export.{out,err}.log   (laptop)
```

They were in `/tmp` until 2026-08, which lost them on every reboot and on
macOS's periodic purge — reliably including the log covering whatever you were
about to investigate. `~/Library/Logs/<app>` is the platform's per-user
location, survives reboots, and is where Console.app already looks.

> **launchd does create missing parent directories** for `StandardOutPath` /
> `StandardErrorPath` — verified on Darwin 25.5.0 by bootstrapping throwaway
> agents: it created one- and two-level missing parents recursively and wrote
> both streams. An earlier draft of these docs claimed the opposite and that
> claim was wrong. The `mkdir -p` in `make install-serve` and in each plist's
> install block is kept as belt-and-braces and because it gets you `0755`
> rather than the `0744` launchd creates, but a forgotten `mkdir` is **not** the
> explanation for a missing log — look at `make status` and the job's exit code
> instead.

`make logs` tails the dashboard's pair.

> **At rollout, the LIVE serve job is still writing to `/tmp`.** The log paths
> change only when the plist is re-bootstrapped, so until `make install-serve`
> has been rerun on the mini, `make logs` tails two freshly-`touch`ed empty
> files while the running job keeps appending to
> `/tmp/claude-usage-serve.{out,err}.log` (2.4 MB there as of 2026-08-03). If
> the logs look empty, check that first. Once the new job is up, move or delete
> the `/tmp` pair — nothing reads them again and they are the last thing that
> will ever be written there.

## Rollout: a plist change is bootout + bootstrap, per host

`make restart` **only kickstarts the already-loaded serve job** — it re-reads the
code, not the plist. A changed plist (log paths, `--interval`, arguments) is not
picked up until the job is re-bootstrapped from the rendered file:

**Dashboard host (the mini) — serve:**
```bash
cd /Users/rune/source/private/claude-usage
git pull --ff-only origin main
make install-serve SERVE_HOST=127.0.0.1,<your-tailscale-ip>   # mkdir logdir, re-render, bootout, bootstrap
make status             # a live PID, not a non-zero exit code
make logs               # startup line in the NEW location
```

`SERVE_HOST` is what keeps THIS host reachable over Tailscale from the mac pro.
It is not the default: `make install-serve` renders `127.0.0.1`, because the
database is unauthenticated and every other machine that installs this job
serves only itself. Drop the argument here and the mini answers `localhost`
alone — `make smoke` still passes, and the mac pro stops seeing it.

The value is a **comma list, not `0.0.0.0`**: one listener per address in the one
process. `127.0.0.1` keeps the smoke probe, `ensure-serve.sh` and the local
browser; `<your-tailscale-ip>` (this host's Tailscale address — `tailscale ip -4`)
keeps the mac pro and the phone. What it drops is the home LAN
(`<your-lan-ip>`), which `0.0.0.0` served an unauthenticated dashboard of
verbatim prompt text to. After re-rendering, check all four: loopback yes,
Tailscale yes, LAN **refused**, phone over Tailscale yes.

**Deploying the search corpus (`message_text`) is a two-step rollout**, and the
order is load-bearing:

```bash
make backup             # ~1.1 GiB snapshot; keeps the newest 3, see Backups below
make install-serve SERVE_HOST=127.0.0.1,<your-tailscale-ip>   # the new code creates the (empty) table
make backfill-search    # IMMEDIATELY after — see below
```

`SERVE_HOST` for the reason above, and it is here because THIS is the
recipe that catches people out: it is a data migration, nobody re-reads the bind
argument while running one, and dropping it re-renders the mini as loopback-only
in the middle of it. The rollout still looks like it worked.

The backfill writes ids in mtime order so they come out roughly chronological,
which is what the search UI's rowid-window sampling rests on. Rows the serve job
writes in the meantime take the LOW ids and 265k historical rows then sort above
them, so the window stops meaning anything. The script refuses to run against a
non-empty `message_text` rather than doing that quietly (`--force` overrides).
An overlap in the other direction — serve ingesting *while* the backfill runs —
is harmless: whichever path writes an entry first wins, and the other's write is
a no-op.

**Mac Pro — push (and reap, if installed there).** The plist has to travel to
that machine, and it has to travel **outward from the mini**: there is no sshd
on the Mac Pro (MDM forbids it — that is the entire reason this host pushes),
so `scp <plist> macpro:...` cannot work and never could. Pull it instead, from
the Mac Pro, over the same mini-ward ssh the push transport already uses:

```bash
# ON THE MINI first: render the hand-installed plists from deploy/local.env
# into deploy/rendered/ (gitignored):
#   make render-hand-plists
# ON THE MAC PRO — pull the RENDERED plist from the mini (macpro -> mini is the
# direction that works; the reverse has no sshd to talk to):
scp rune@<your-tailscale-ip>:/Users/rune/source/private/claude-usage/deploy/rendered/com.rune.agent-usage-push.plist \
    ~/Library/LaunchAgents/

# still on the Mac Pro:
mkdir -p ~/Library/Logs/agent-usage
launchctl bootout   gui/$(id -u)/com.rune.agent-usage-push
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.rune.agent-usage-push.plist
launchctl kickstart -k gui/$(id -u)/com.rune.agent-usage-push
tail -f ~/Library/Logs/agent-usage/agent-usage-push.err.log
```

If that key is not set up for interactive use, pasting the rendered file into an
editor works just as well — the plist is text and carries no secret. The copy
on GitHub does not: it is the template, and its `__DASHBOARD_IP__` does not
resolve. Nor does any instruction that ssh's *into* the Mac Pro.

**Verifying the push job after a log-path change:** the push is *silent when
idle by design* (it skips the ssh entirely when nothing changed), so an empty log
is not proof of anything. Check the dashboard's own metric instead:

```bash
curl -s localhost:8787/metrics | grep '^claudeusage_remote_transport_timestamp_seconds{'
curl -s localhost:8787/metrics | grep '^claudeusage_account_transport_timestamp_seconds{'   # the work push
```
That is the newest file mtime in `data/remote/<host>/` — it advances only when
the push actually lands bytes. Note the `^` and the `{`: these series are
**omitted entirely** when there is nothing to report, but their `# HELP` and
`# TYPE` lines are printed unconditionally, so a bare
`grep claudeusage_remote_transport_timestamp_seconds` matches the metadata and
goes green against an endpoint exposing no samples at all. Anchor on the sample
line.

## Pipeline health on `/metrics`

Alongside the usage counters, the serve process
exports its own health. All of it is additive — no pre-existing series changed.

| series | type | meaning |
|---|---|---|
| `claudeusage_ingest_last_success_timestamp_seconds` | gauge | unixtime the last **successful** ingest tick finished. Alert on `time() - metric`. A failed tick leaves it where the last good one put it. |
| `claudeusage_ingest_duration_seconds` | gauge | how long that tick took (a real duration) |
| `claudeusage_ingest_errors_total` | counter | ticks that threw, since process start |
| `claudeusage_last_message_timestamp_seconds{host}` | gauge | newest **ingested** message per host — end-to-end freshness |
| `claudeusage_remote_transport_timestamp_seconds{host}` | gauge | newest **landed file** in that remote's synced tree, minus the confirm export (rewritten every 10 min) — transport freshness, upstream of ingest |
| `claudeusage_account_transport_timestamp_seconds{account,host}` | gauge | the same for another subscription's tree (`accountRoots`), e.g. the work push |

`last_message` and `remote_transport` disagreeing is the diagnosis: transport fresh + messages stale means
ingest is stuck; both stale means the transport or the source machine is. The
`_timestamp_seconds` gauges are instants, not ages, so a scrape gap does
not corrupt them — write `time() - metric` in the query. (`_timestamp_seconds`
rather than a bare `_seconds` on purpose: the bare suffix is Prometheus's
convention for a *duration*, and a name like `..._transport_seconds` invites a
`rate()` that would be meaningless.)

Series are omitted rather than zeroed when there is nothing to report (no tick
yet, a remote that has never pushed): an absent series makes an age query return
no data, whereas a `0` reads as 1970 and pages someone. **This is why every
verification grep here anchors on `^name{` or `^name ` rather than the bare
name** — the `# HELP`/`# TYPE` metadata is emitted whether or not a sample is,
so an unanchored grep cannot tell "absent" from "present".

**Scrape cost.** The handler is synchronous. Typical scrape is **0.1–0.5 s**;
measured worst case **2.6 s** when a scrape lands on the same tick as an ingest
and waits behind it. The ~130 ms figure quoted for the transport-freshness tree
walk is one component of that, not the total — and the walk and the per-series
row totals are cached for 115 s (`METRICS_CACHE_MS`), so at Prometheus's 60 s
scrape interval every other scrape skips them. The per-host newest-message read
behind `claudeusage_last_message_timestamp_seconds` is NOT cached: it runs on
every scrape, off `idx_messages_host_timestamp`. Keep the Prometheus `scrape_timeout` comfortably above 3 s.

**Nothing consumes these yet.** No Grafana panel and no alert rule reads any of
the five series; the dashboards and alerting rules live in the
**netgate-monitoring** repo and adding them is a follow-up. Until then these are
exposed-but-unwatched, which is also why renaming them now was free.

## Backups

`make backup` takes a `VACUUM INTO` snapshot to `data/backups/usage-YYYY-MM-DD-HHMM.db`
and refuses to overwrite one. Run it **by hand before any migration that touches
ingest cursors or host labels** — the 2026-07-07 host-label incident is the
reason it exists. It is deliberately not wired into `make deploy`.

Two things to know about the guardrails:

- **It keeps the newest 3 snapshots** (`--keep N` via `bun run scripts/backup-db.ts`
  to change it). After a successful `VACUUM INTO`, older `usage-YYYY-MM-DD-HHMM.db`
  files are deleted; each is a full copy of the DB (~1.1 GiB as of 2026-11), and 41
  of them had filled 31 GB of the mini by 2026-10-26. Retention counts runs, not
  age: three `make backup && <migration>` retries evict the last good snapshot. To
  pin one, rename it out of the pattern first (`keep-usage-….db`). No local copy
  survives a prune (the restic repo on the mini holds the laptop's backups, not this
  dir);
  `data/backups/` is a Telia Sky (jotta-cli) backup root, so a pruned snapshot may
  still be found among its deleted files.
- **The overwrite refusal is minute-resolution.** It stops the realistic
  accident — running `make backup` twice in a row — but two runs either side of
  a minute boundary get different filenames and both succeed. It is a
  double-tap guard, not a rate limit.

## `/api/limits/calibrate` now requires a `Content-Length`

The calibrate POST was moved onto the same bounded-ingress reader the live POST
endpoints use (1 KiB cap; the body is `{"pct": 12.3}`). That reader refuses a
body with no declared length — **chunked transfer-encoding now gets a `411`**
where it previously worked, because a declared length is what lets the cap be
enforced before the body is buffered rather than after. The shipped client sets
`Content-Length`, so this is a behavior change only for a hand-rolled `curl
-H 'Transfer-Encoding: chunked'` or similar.

## Sync job: re-enabling means re-rendering

The pull job is retired here, booted out with its LaunchAgent renamed
`com.rune.claude-usage-sync.plist.disabled`. That file on disk is a **stale
`/tmp`-era rendering** — it predates the log-path change. Re-enabling the pull is
therefore *not* a rename: re-render it from `deploy/` (all three placeholders,
`__LOGDIR__` included) and bootstrap the fresh copy, or the revived job quietly
writes its logs back into `/tmp`.

## See also

- `ROLLOUT-metrics.md` — the `/metrics` endpoint's original rollout checklist.
  It predates this change and says a plist change is not involved; for **this**
  rollout follow the bootout + bootstrap steps on this page instead.
- `install-capture-scripts.sh` — the hooks/status-line side (per host, prints
  what to paste rather than editing `~/.claude/settings.json` for you).
