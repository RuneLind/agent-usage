# The companion live-metrics setup (OpenTelemetry → Grafana)

> Part of the [agent-usage docs](../README.md#documentation). The stack
> described first is not built or deployed from this repo — it is the other half
> of the picture, recorded here because the two are read together. The last
> section *is* this repo: the `/metrics` endpoint the dashboard serves itself.

This repo reconstructs history by parsing transcripts, which is exact but always
a few minutes behind. Claude Code *also* exports **OpenTelemetry** metrics
natively, and pointing those at a Grafana/Prometheus stack gives the live
time-series view this dashboard deliberately does not try to be. That stack
lives in a separate repo (`netgate-monitoring` here); the setup, in short:

- **Receiver:** the stack's existing Grafana **Alloy** container takes OTLP/HTTP
  metrics on `:4318` and remote-writes them to Prometheus over the internal docker
  network. Prometheus is *not* exposed — it only gained `--web.enable-remote-write-receiver`
  and stays `127.0.0.1`-only. Alloy's `:4318` is reachable over Tailscale.
- **Producers:** each machine's `~/.claude/settings.json` `env` block enables
  telemetry pointed at `http://<your-tailscale-ip>:4318` (the mini's Tailscale IP),
  with `host.name` set per machine, **delta** temporality (Alloy converts it to
  cumulative via `otelcol.processor.deltatocumulative`; delta is additive so concurrent
  same-label processes sum correctly — raw cumulative streams collide and break `increase()`),
  and session/account-id labels disabled for cardinality.
- **Dashboard:** "Claude Code — Usage" in Grafana (provisioned from
  `netgate-monitoring/core/grafana/dashboards/claude-code/`), split by `host_name`.
- **Enabling the Mac Pro:** it can't run sshd (MDM), so it can't be configured
  remotely. Run [`deploy/enable-telemetry-macpro.sh`](../deploy/enable-telemetry-macpro.sh)
  **on the Mac Pro** — it merges the same env block (host.name=example-laptop-otel)
  and checks receiver reachability first.

The OTel side only counts from the moment it is enabled, and it carries no
`project` dimension; this repo remains the source of truth for history and
per-project detail. Expect the two daily totals to converge once both have
covered a full day.

## The dashboard's own `/metrics`

`GET /metrics` on the dashboard (`:8787`) is Prometheus text format v0.0.4,
rendered by `src/metrics.ts` from already-aggregated inputs — no OTel, no
collector, one producer. Usage first (`claudeusage_tokens_total` by
`(project, model, host, type)` and `claudeusage_cost_usd_total` by
`(project, model, host, price_rev)`, both counters), then the optional rate-limit
gauges (`claudeusage_ratelimit_used_ratio`, `…_resets_seconds`, `…_stale`), then the
**pipeline-health block** — the series that answer "is this thing still running,
and is what it serves current?":

| Series | Type | Labels | What it says |
| --- | --- | --- | --- |
| `claudeusage_ingest_last_success_timestamp_seconds` | gauge | — | When the last tick that **fully** succeeded finished — scan *and* the caller's `onIngest` callback, which is part of the tick and can throw on its own (on the dashboard it is `serveIngestLogger`, whose `COUNT(*)` can fail under a lock). A tick whose scan or callback threw leaves this alone and moves `ingest_errors_total` instead, so `time() - metric` ages through a persistent failure; the warm stages and the plan refreshes log-and-swallow their own errors and are outside this boundary — a rollup failing every tick moves neither gauge. Alert on `time() - metric`; absent until the first one |
| `claudeusage_ingest_duration_seconds` | gauge | — | The **scan only**, off the last **fully successful** tick. Stops when `runIngest` returns, ahead of the callback, the warm stages and the plan refresh, and a tick that threw leaves it where the last clean one put it — it is the duration of the pass `…_last_success_timestamp_seconds` names, and the two move together or not at all |
| `claudeusage_tick_duration_seconds` | gauge | `phase` | The **whole tick**, warm stages and plan refresh included. `phase="boot"` is the **first** tick of the process and only it; `phase="steady"` is every tick after that one, so it is **absent for the first interval** and the two are never the same tick. A 60 s tick and a 60 s scrape alias, so one unlabelled last-value gauge could not say which tick it held — and publishing the boot tick under both labels would put its cold pre-pass on the steady series for that whole first interval |
| `claudeusage_tick_stage_seconds` | gauge | `stage` | The last tick's breakdown: `prepass` (the remote cwd pre-pass, 0 unless a mirror moved), `scan` (the rest of the ingest — **all three providers**: the Claude scanner, the Codex rollout scanner and the opencode reader share this one number), `warm` (the `onIngest` callback + agent-finish flush + the hourly window warm), `plans` (both plan refreshes). Sums to slightly under the tick's own duration (`boot` on the first tick, `steady` after) — the `[plans]` log line and the weekly-gauge sample sit outside every stage, and on a SHED tick the `plans` term is not merely small but absent, so the three remaining stages fall short by whatever the rollup would have cost. On a tick that threw, `prepass + scan` is **this** tick while `ingest_duration_seconds` is the last clean one, so the two stop adding up exactly when `ingest_errors_total` moves. A throw in the callback is charged to `warm`, where it ran, and never re-charged to `scan`; a throw before the pre-pass seam (`runIngest`'s opening `store.count()`) leaves `prepass` at 0 for that tick rather than repeating the last one's. `plans` is **absent**, not 0, on a tick the `plansEveryNTicks` cadence skipped (four of every five at the default) and on one the overrun backoff shed — see `claudeusage_tick_stage_shed_total` below — and on a tick that threw out of the body altogether, where the reading would otherwise be the top-of-tick 0; `ingest_errors_total` is what says so there |
| `claudeusage_tick_stage_shed_total` | counter | `stage` | Ticks on which a stage was **skipped** to keep the loop inside its interval — today only `stage="plans"`. One increment is one tick that was DUE to run the plans stage under the `plansEveryNTicks` cadence and did not; a cadence-skipped tick never counts. A tick over its interval sheds the plan refresh on the next 1, 2, 4 … due ticks, capped at the fewest due-tick skips (never under one) that stretch the gap between refreshes to 17 ticks (default N = 5: 1, 2 then 3, a 20-tick gap), when **either** dropping the plan stage would have made it fit (`elapsed − plans ≤ interval`) **or** the plan stage is at least half of it (`plans ≥ elapsed / 2`) — doubling per consecutive overrun and resetting on the first tick that fits with the refresh included. The second arm is the deepening-swap case: a box slow enough to cost 80 s of rollup is slow enough to cost 70 s of scan too, and shedding a 150 s tick to 70 s is worth doing even though 70 s still misses a 60 s interval. An overrun that is neither — a small rollup behind a slow scan or a cold boot, where shedding buys under a second — sheds nothing and logs `[plans] overrun (… plan refresh is not the cause — not shed)` once per run instead; one `[plans] shed (…)` line is logged per decision, not per skipped tick. Counts skipped due TICKS, not decisions. Always present, 0 included — one closed label, and 0 is the reading an `increase() > 0` alert needs a baseline for |
| `claudeusage_ingest_errors_total` | counter | — | Throws on the tick, since process start — **two shapes**, and a tick that hits both moves it by two (a per-tick guard is a filed follow-up). The scan pass or its `onIngest` callback throwing is caught inside the tick, which then carries on to its warm stages and plan refreshes. A throw that escapes the tick body is caught by the loop instead (`startTickLoop`): the tick is lost from wherever it threw, the loop re-arms, and `tick_stage_seconds{stage="plans"}` goes **absent** rather than publishing the top-of-tick 0 as a rollup that ran for free. Both move this counter |
| `claudeusage_events_shed_total` | counter | `event` | Hook events dropped by the per-host rate ceiling, by kind. Counted at the shed return in `POST /api/event`, not in the token bucket — the bucket is keyed on host and cannot tell a shed event from an exempt one that overran it. Three names can ever appear (`PreToolUse`, `PreCompact`, `PostCompact`); the other eight the ingress accepts are exempt from shedding |
| `claudeusage_last_message_timestamp_seconds` | gauge | `host` | Newest ingested message row per host — end-to-end freshness |
| `claudeusage_remote_transport_timestamp_seconds` | gauge | `host` | Newest file in a remote host's synced tree, minus the merge-confirm export, which the laptop rewrites every 10 minutes whether or not it has a session — transport freshness alone. Fresh here + stale above means ingest is stuck |
| `claudeusage_account_transport_timestamp_seconds` | gauge | `account`, `host` | The same reading for another subscription's synced tree (`accountRoots`). A name of its own, so an alert on the series above does not fire when that profile is idle |
| `claudeusage_build_info` | gauge | `sha`, `dirty` | Always 1. The commit the serve process loaded at boot; `dirty` is `true`/`false`, or `unknown` when `git status` failed. No sample when the sha is unknown. A `sha` that differs from the checkout's HEAD means pulled but never restarted |
| `claudeusage_process_start_time_seconds` | gauge | — | Unixtime the serve process began booting, taken before database migrations |

The cost counter is re-derived from SQLite on every scrape, so a price change
re-prices its whole history. A cut lowers it, and Prometheus reads a fall as a
counter reset and counts the whole new value as fresh spend; a rise counts the
whole re-pricing delta as one scrape's spend. `price_rev` (`PRICE_REV` in
`src/metrics.ts`) is bumped on any price change that touches existing rows, so
the old series goes stale and a new one starts instead. `price_rev="2"` is the
Sonnet 5.5 cache-read cut (2026-11); series before it carry no `price_rev`
label. `price_rev="3"` is the cut that gave Opus 5.6 and Sonnet 5.6 their own
prices, and `price_rev="4"` the Fable 5.1 cache-read cut (both 2026-12). Take
`increase()`/`rate()` per series first, then aggregate
across the label: `sum without (price_rev) (increase(claudeusage_cost_usd_total[1d]))`.
Summing the raw counters first and then taking `increase()` of the sum (a
subquery or recording rule) sees the boundary again: a cut as a reset, a rise
as a one-scrape jump.

**Omitted, not zeroed** — but only where "no reading yet" is a state the series
can be in. `ingest_last_success_timestamp_seconds`, `ingest_duration_seconds`,
`tick_duration_seconds` (per phase), `last_message_timestamp_seconds` and
`remote_transport_timestamp_seconds` (per host) and
`account_transport_timestamp_seconds` (per account and host) emit nothing until they have
one, because an absent series makes `time() - metric > threshold` return no data
where a placeholder 0 reads as 1970 and alerts as if the pipeline were decades
stale. The other three are always present and truthfully 0: `ingest_errors_total`
is a counter and 0 errors is a reading; `tick_stage_shed_total` is a counter on
one closed label and 0 shed ticks is the baseline an `increase() > 0` alert
needs; and `tick_stage_seconds` carries its four stages — a stage that did not
run this tick took no time, which is a measurement rather than a missing one —
**with one exception, a SHED `plans` stage**, which did not run because the loop
was behind, so there is no duration to report and the sample is dropped rather
than sent as 0 (which would read as a rollup that ran and cost nothing);
`tick_stage_shed_total` is what moves instead. `events_shed_total` is the third
behaviour: a series per event kind, appearing the first time that kind is shed.
`_timestamp_seconds` marks an instant and bare `_seconds` a duration, which is
why `rate()` belongs on neither of the two tick gauges.

**A scrape is served on the same thread as the tick.** Bun's HTTP handlers and
the ingest tick share one event loop, and the tick is synchronous end to end, so
a scrape that lands on a long tick waits for it. Measured on a scratch server
against a copy of the production database with one mirror cursor removed (which
re-arms the cwd pre-pass): 19 scrapes two seconds apart, 18 of them 40-110
ms and **one of 12.15 s** — the one that landed on the tick; an independent run
measured 11.39 s the same way. That was past the default 10 s Prometheus scrape
timeout, so the tick gauges were censored on exactly the ticks they were most
wanted for.

**The pre-pass no longer produces such a steady tick.** Before the memo it cost
~10 s on every gate-open tick — 11.5-14.9 s (p95 12.9) on 13 of 51 ticks in one
live hour, every one of them past the scrape timeout. Memoising it per file (see
[cross-machine](./cross-machine.md#remote-project-attribution)) took the
gate-open pre-pass from 10.84 s to 0.12-0.14 s and the whole gate-open tick from
12.78 s to 3.17 s, measured back to back on the same database copy and mirror
(2026-09-05, before the scanner started handing its file list in). Warm, in the
two-argument form the scanner now calls, it is 60-70 ms in-process, and 0.068 s
as `stage="prepass"` on a scratch serve whose gate was re-opened the same way —
by removing one mirror cursor from a copy of the database.

The **boot** tick still pays the full 10–25 s read when it has no memo
sidecar (see [cross-machine](./cross-machine.md)) — 0.1–0.2 s when it has one —
so a scrape that lands on a cold boot is still censored, one tick per process start. That read is deliberately
pinned there: the serve tick asks for **priming**, so a remote root whose memo is
cold runs its pre-pass even when the cursor gate is shut, and a restart during an
idle mirror cannot defer the cold read onto a later `phase="steady"` tick. The
boot tick is also published under `phase="boot"` **alone** — it used to be
written to `steady` as well, which put the cold read on the steady series until
the second tick replaced it, i.e. exactly the pollution the paragraph above
claims is gone. `steady` therefore has no sample at all for the first interval
after a restart (and never appears under `--interval 0`, which has no second
tick). Check it with an anchored grep — `grep '^claudeusage_tick_duration_seconds{phase="steady"}'` — because
the series' HELP line also carries the literal `phase="steady"`. And the seam is still synchronous, so a future tick long enough
will censor a scrape again.

`tick_stage_seconds` is still a gauge holding the LAST tick's stages, so a scrape
can miss a stage reading between two ticks. What made that acute is gone: the
loop now re-arms one interval after a tick RETURNS, so an overrunning tick is no
longer chased by a catch-up tick that overwrites its stages within seconds
(observed 2026-09-05 — a long tick finished 20:33:04, the catch-up landed
20:33:10 and reset `prepass` to 0). A scrape still has to land in the right
interval to see a given tick's breakdown.

**A tick that overruns its interval can no longer chain back-to-back; a single
long tick still holds the loop for its duration** (measured: a 553 s cold-boot
tick, during which nothing is served). Measured
2026-09-06 with the box swapping 1.7-3.7 GB: `tick_duration_seconds{phase="steady"}`
93.842 s on the 60 s interval, of which `tick_stage_seconds{stage="plans"}` was
80.488 (quiet-box p50: 0.67 s for that stage, 2.07 s for the whole tick). Under
`setInterval` the next tick was already due when one returned, so ticks chained
back-to-back and `/api/summary` answered in 32 s. Two mechanisms answer it: the
loop re-arms from the tick's END, which bounds the loop's own busy fraction at
`tick / (tick + interval)`, and the plan refresh is shed on the ticks after an
overrun that shedding it would fix or at least halve (`tick_stage_shed_total`).

