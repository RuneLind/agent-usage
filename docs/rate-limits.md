# Realtime usage limits (5-hour / weekly / Fable 5)

> Part of the [agent-usage docs](../README.md#documentation).

The 5-hour and weekly (7-day) usage-limit percentages are **not** in the
transcripts — the only machine-readable source is the JSON blob Claude Code pipes
to the status-line command on each refresh (`rate_limits.five_hour` /
`rate_limits.seven_day`, each `{ used_percentage, resets_at }`). So the dashboard
captures them from the status line rather than the ingest pipeline:

1. **Capture.** `scripts/capture-ratelimits.sh` reads that status-line blob on
   stdin and writes a compact per-host snapshot to `data/ratelimits/<host>.json`
   (atomic; skips API-key sessions that have no `rate_limits`). Wire it into
   `~/.claude/statusline.sh` with one backgrounded line right after `input=$(cat)`
   (so it never adds prompt latency):

   ```bash
   printf '%s' "$input" | /ABS/PATH/claude-usage/scripts/capture-ratelimits.sh >/dev/null 2>&1 &
   ```

   `deploy/install-capture-scripts.sh` does this wiring for you (and the live
   heartbeat's) with the right per-host transport — see
   [Live sessions](./live-sessions.md).

2. **Serve.** `GET /api/limits` folds together the snapshots from the local dir
   (default `data/ratelimits`, override via `startServer({ rateLimitsDir })`)
   **plus** the `.claude-usage-ratelimits/` subdir of every configured remote
   root, selects one per window across all of them (see below), and returns
   the two gauges plus reset countdowns, the snapshot's age, and a `stale` flag.
   The overview page renders them above the tabs, flagging a snapshot older than
   15 min as stale.

**No opencode row touches any of this.** The gauges themselves come only from
the status-line blob, and every *derived* number on this page — the weekly
spend the Fable gauge divides, the burn-rate projection, the calibration floor,
the `/api/limits` hourly cache and both Prometheus series — reads `messages`
through a Claude-scoped query (`usageSince`/`usageBetween`,
`recentByModelBuckets`, `firstMessageIso`, `messageCountBetween`,
`lastMessageByHost`, `metricsRows`; pinned in `test/provider-scope.test.ts`
against a two-provider fixture). `SqliteStore.upsert` also declines to move the
hourly cache's invalidation mark for a non-Claude row — those cached hours hold
Claude spend, which an opencode row cannot be in. So ingesting opencode on a
machine changes no gauge, no projection and no calibration on it.

**A work-subscription row changes no personal figure either.** The same queries
scope on [`messages.corpus`](./architecture.md#the-subscription-dimension), and a
snapshot from an `accountRoots` tree goes into a pool of its own. A work row
does move the invalidation mark, which costs a rebuild and changes no number.

## The work subscription's own limits

`GET /api/limits?provider=claude-work` answers the same payload for the work
subscription: percentages and reset instants from the snapshots in its
`accountRoots` trees only, divided into `corpus = 'claude-work'` spend only. Its
hourly series is cached beside the personal one, and the serve tick records its
weekly gauge in `data/weekly-gauge.work.json`, never in the personal file.

What only the personal subscription has is null there: the Fable `estimate` and
`calibration`, `weeklyReset`, Codex and `opencodeBudget`. `weeklyWindowStartISO`
and a declared reset clamp the personal week and leave the work one alone, so a
mid-window counter reset on the work account cannot be declared yet; its weekly
spend keeps counting from the ordinary start until the next rollover.
`/metrics` and the desktop widget report the personal subscription only.

**A subscription shows no rhythm until a whole week before the window is
measured**, so for up to its first two weeks. The projection and the
quiet-hour shading learn from the four weeks before the window, and an unmeasured
hour would read as "never works then": the whole week shaded, and no further
spend projected. Both therefore wait until seven days before the window are
measured, and the card paces on the straight line until then.

**Most-advanced-wins, not freshest-wins.** Claude Code re-renders an *idle*
session's status line using the `rate_limits` from that session's last API turn,
so a lagging payload can land on disk with a brand-new capture timestamp. Picking
by capture time would let an idle session's 0% overwrite a live 41%. Since
percentages only grow within a window and windows are back-to-back, the fold
instead orders payloads by how far they reach, and capture time only breaks
exact ties.

**Per window, not per blob.** There is no single "best snapshot": the 5-hour
reading is chosen from the best 5h-bearing payload and the weekly reading from
the best weekly-bearing one, independently, and they may come from different
machines. This is not a refinement — one winner for both cards is not a
well-defined thing to ask for. Classify a payload by what its `five_hour`
proves — CURRENT (produced inside the current 5-hour window), UNKNOWN (carries
no `five_hour`, age unknowable), OLD (carries one that has reset) — and the
rule the two cards need has a cycle in it:

```
A(OLD, weekly 95%)     > B(UNKNOWN, weekly 82%)   advancement
B(UNKNOWN, weekly 82%) > C(CURRENT, weekly 40%)   advancement
C(CURRENT, weekly 40%) > A(OLD, weekly 95%)       provenance
```

`bestSnapshotFor` (`src/ratelimits.ts`) selects one window at a time in these
steps, and the shape is what makes the answer well-defined — every provenance
decision is a **filter** over a pool and the final choice is a **lexicographic
max**, neither of which can cycle:

1. **Bearing** — only payloads carrying this window compete. A 5h-only blob has
   no opinion about the weekly reading.
2. **Live** — drop payloads whose copy of *this* window reset more than 15 min
   ago, judged against **wall-clock now**. A window is dead on its own
   schedule; its neighbour's state is irrelevant. When that empties the pool the
   bearing set is used and the result is flagged `stale` (and an already-reset
   window is dropped rather than rendered as a ghost gauge).
3. **Provenance** — if any survivor was produced inside the current 5-hour
   window, drop those that provably predate it. Percentages do *not* only climb:
   a downward mid-window recalculation is a real event, after which the highest
   percentage on disk is the pre-reset number. With no CURRENT payload in the
   pool there is no such evidence and nothing is dropped.
   **Newest turn (3c), weekly only** — within the latest weekly window, the
   newest `turned_at` wins whatever its percentage. Ultra has no 5-hour limit,
   so nothing else dates a reading. A file with no clock stands the step aside
   only if it was written at or after that turn, because it may then hold the
   higher reading; written before it, it drops out.
4. **Advancement** — later `resets_at`, then higher `used_percentage`, on this
   window alone; capture ts breaks exact ties.

Wall-clock matters in step 2 — a blob that was live when it was written still
describes a dead window hours later. That fossil shape is real: a host whose
only interactive session ended long ago (headless work never renders a status
line, so nothing refreshes its snapshot) leaves a blob that would otherwise look
live forever and could out-advance a genuinely live remote one.

One predicate sits beside this and is not used for selection at all:
`frozenByAnchorWindow`, the pre-per-window rule — judge by `five_hour`, falling
back to `seven_day` — which the `stale` flag and the weekly-gauge record both
still use, deliberately unchanged. Selection lets a payload with a dead
`five_hour` still speak for its live weekly window; the badge over that card
must still say the reading is behind.

**The meta line when the two windows come from different machines.** One rule:
a top-level field must be a sound claim about *every* window shipped under
it — and about no window that is **not** shipped, so a source whose window
`win()` dropped does not colour the line above the cards.
So `stale` is the OR over contributors, `capturedAt`/`ageSeconds` name the
**oldest** contributor (never the freshest — that would render a 40-minute-old
weekly reading under an "as of 5 seconds ago" badge), `host` names every
contributing machine (`"macpro + mini"`), and `modelId`/`modelDisplay` are
blanked when the contributors disagree. All five collapse to exactly the
single-blob values in the ordinary case where one payload supplies both windows.

`/api/limits` and `/metrics` read `stale` from the same helper, so they cannot
disagree about the flag — but they differ deliberately on one point. When NO
window ships, the card still prints "as of … · host", flagged, over two blank
cards, because that is what it said before the per-window split and it beats
"no rate-limit snapshot yet". `/metrics` emits nothing at all: a `stale` sample
with no gauge beside it is a false alert that fires for as long as a fossil sits
on disk.

**Known residuals**, both present before this change and both deferred to the
provenance follow-up: an ancient payload carrying no `five_hour` is never
demoted, so it can outrank a live reading after a downward mid-window
recalculation; and in the ~15 minutes after a reset in which no host holds a
live `five_hour`, nothing is CURRENT, so nothing demotes an old fossil either.
The two shapes are observationally identical — a just-reset payload beside a
long-dead one — so no rule separates them from the evidence the selector has.

Because the limit is account-global, one fresh snapshot from **any** machine is
authoritative for the whole account. The catch: the gauge is only as current as
the *selected live snapshot the dashboard host can see*. A snapshot captured on the
dashboard host itself is served directly; a snapshot from a **push-only** machine
(one that rsyncs its transcripts in but can't be served from — e.g. a MDM
laptop) only arrives if its capture writes into the synced transcript tree. Point
that machine's capture at a dir inside `~/.claude/projects/` so it rides the
existing rsync:

   ```bash
   export CLAUDE_USAGE_RATELIMITS_DIR="$HOME/.claude/projects/.claude-usage-ratelimits"
   printf '%s' "$input" | /ABS/PATH/claude-usage/scripts/capture-ratelimits.sh >/dev/null 2>&1 &
   ```

   It lands on the dashboard host at
   `data/remote/<host>/.claude-usage-ratelimits/` (the transcript scanner ignores
   it — it only walks `*.jsonl`), where `/api/limits` folds it into the pool. Without
   this, the gauge only advances when a session runs on the dashboard host, so it
   lags the machine you're actually working on.

## Estimated limits ("how much is left")

The status line gives a **percentage**, not an absolute budget. So for each
window the panel back-extrapolates a budget from your own measured consumption:
if `used%` of the window equals `$X` of dashboard-measured (list-price) spend,
then `100% ≈ $X / (used%/100)`, and the remainder is the headroom. Shown as
`≈ $… left (est.)` under the 5-hour and weekly gauges. These are in **this
dashboard's units, not Anthropic's internal quota unit** — a self-consistent
projection of headroom, not a real dollar quota. It's roughest for the blended
all-models window (models are weighted differently) and cleanest for a single
model.

## Pacing ("will it last until the reset?")

A percentage and a countdown don't answer the question you actually have
mid-session: *at the rate I'm going, do I run dry before the reset?* So every
gauge (5-hour, weekly all-models, and the estimated Fable weekly) also carries a
`pace` block, computed in `src/pace.ts` and rendered under the bar. On **all
three** cards the first two bullets below are drawn into that card's burn-up
chart rather than onto a bar — same numbers, same colors, see
[When during the week did I spend it?](#when-during-the-week-did-i-spend-it) —
and each card falls back to the bar when its series or its window is missing:

* **A projection on the bar** — a ghost segment from the current fill to where
  the burn rate lands at the reset, colored by *that* number (so a bar heading
  past the cap goes red before the fill does) and capped with a wall marker
  when it reaches 100%.
* **A tick** at the fraction of the window that has *elapsed* — the on-track
  mark: where the fill would sit under a perfectly even burn (halfway through
  the week, it's at 50%). Fill behind it = you've banked a cushion; past it =
  you're ahead of the clock's budget.

  The tick is a **position**, the ghost is a **projection**, and they can point
  different ways: Fable can sit behind the tick (cushion banked) and still show
  a red ghost (the current rate spends that cushion and more before the reset).
  That's not a contradiction — it's "comfortable so far, too fast right now",
  which is the whole point of showing both. Being behind the tick means exactly
  one thing: continuing at your *average* pace lands under 100%. Hover the rate
  line for that average projection as a number.
* **`10%/h now · 36%/h to spare`** — your measured burn rate against the
  *allowance*: the remaining `%` spread over the remaining time, i.e. the
  fastest you can go from here and still land at exactly 100%. Both are in % of
  that window per hour, so they're directly comparable to the gauge; hover for
  the `$/h` and `tok/h` equivalents (measured and allowed).
* **A verdict** — `on pace` / `tight` / `running out`, then either where the
  current rate lands you at the reset (`lands ~45% at reset`) or how far you
  fall short (`empty in 2d 18h — ~1d 23h short of the reset`). "Tight" starts at
  a projected 85%: under the cap on a straight line, but one busy afternoon
  from being over it.

**Those last two bullets are what a card prints when it has no projection** —
the 5-hour card; any weekly window whose budget could not be back-extrapolated
yet (no reported percentage at all) **or that has not yet cleared the
quantisation gate** — under 10 % on a window less than 48 h old, see
[The first day](#the-first-day-why-a-young-weekly-curve-waits-for-10-); and Fable
whenever that weekly window is itself absent. The weekly all-models card and the
Fable card otherwise have one, and say both lines differently:
`≈ $12.40/h while running · $8.10/h to spare`, and a verdict in clock time
(`empty ~tomorrow 19:33 · 16h 12m before the reset`). Same two questions, two
better units — see
[Where the week is actually going](#where-the-week-is-actually-going).

The burn rate is measured from the dashboard's own ingested spend over the tail
of the window — **the last hour** for the 5-hour gauge (the question there is
"am I about to lose *this* session"), **the last 24 h** for the weekly ones (a
week-long projection off one hour of work swings absurdly; a full day correctly
averages in the hours you weren't working). That spend becomes a percentage via
the same back-extrapolated budget as above, so it inherits the same caveat: the
units are self-consistent projections, not Anthropic's quota unit. When too
little of the window has elapsed to measure a slice (under 15 min), the pacing
falls back to the whole-window average and the line says `avg` instead of `now`.

Fable paces the same way, on the **same weekly reset** as the all-models window
(the two windows roll over together) — but against its own estimated line, so
`budget − offset` is the `$` that maps 0→100%. It needs a snapshot for the reset
instant: with no snapshot at all there's nothing to pace against and the block
is omitted.

## Where the week is actually going

Everything above is a **rate**, and a rate is a straight line: it spreads the
last 24 hours evenly over every hour that is left, including the eight you spend
asleep. That is why a card **without a projection** — the 5-hour gauge — says
`empty in 22h` at 23:00 and means 03:00. The weekly all-models card and the
Fable card used to say it too; since the projection landed there, they name the
instant instead.

So the weekly all-models window also carries a second, hour-by-hour answer —
`snapshot.sevenDay.pace.projection`, computed in `src/projection.ts` — which
predicts *which hours burn* rather than smearing one average across all of them.
The model is a **two-state Markov chain over hours**: an hour is either burning
(≥ $1 of priced spend) or idle, and the thing the data actually knows is that a
burst in progress tends to continue. Over the checked-in backtest fixture
(`test/fixtures/projection-hourly.ts`, 1176 hours) `P(next hour burns | burning
now)` is **81 %** against **19 %** from idle — whether something is running right
now is a 4× stronger signal than what o'clock it is. The clock is still a hard
veto, though (from idle, between 00:00 and 06:00, the measured probability is
**0 %** across 285 observations), so the transitions are learned per local hour
of day: persistence makes the positive prediction, the clock vetoes it. Expected
spend for a future hour is then `P(active) × $ per RUNNING hour this window` — a
rate whose denominator is hours you were actually working, so it is not diluted
by the night.

**It wins the backtest.** `test/projection.test.ts` replays 81 past instants
through recorded weeks and scores the landing error (`|projected − actual|`, in
percentage points of the cap) against the shipped 24 h rate as the baseline:

| | median | P90 |
| --- | --- | --- |
| burst persistence (this model) | **8.6** | **25.0** |
| 24 h-rate baseline (the `pace` block) | 15.0 | 43.1 |

**And it is purely additive.** `pace.status`, `pace.projectedEndPercentage`,
`pace.exhaustsInSeconds` and `pace.averageProjectedEndPercentage` keep their
straight-line values whether or not a projection is present — the ghost segment
and its colour, the `lands ~45% at reset` verdict, the `empty in …` branch and
the average hover all still read those. The projection carries its **own**
`landing` / `emptyAt` / `status` (same 85 % "tight" threshold) plus
`ratePerRunningHour`, `sparePerRunningHour` and `dark` — and, on the weekly
window only, the `p10`/`p90` band — and a card adopts it by reading those
instead.

### What a card says with one

The branch is on `pace.projection`, not on which card is asking. The weekly
all-models card and the Fable card both carry one and print the lines below; the
5-hour card does not and keeps the straight-line lines above, unchanged.

One thing the two projection cards do **not** share is the band. `p10`/`p90` are
spliced onto the weekly projection alone, so the `likely X–Y%` clause and the
shaded polygon appear on the weekly card and nowhere else — see
[the band](#the-band) below. Two independent gates hold that in place: the server
withholds the fields from the Fable projection, and the Fable card does not pass
the chart's `band` option. Neither is redundant, but they are not the same gate —
the clause follows the fields, the polygon follows the option.

* **The rate line** becomes `≈ $12.40/h while running · $8.10/h to spare`.
  Today's pair has two different denominators — a 24 h average against a
  wall-clock allowance — so comparing them means dividing one horizon by
  another. Both of these are per hour you are actually *running*
  (`ratePerRunningHour` / `sparePerRunningHour`), which is why the "directly
  comparable to the gauge" justification above does not carry over: on this card
  the two numbers are comparable **to each other**, in dollars, and the gauge
  comparison is the chart underneath.
* **The verdict** becomes an instant rather than a duration, in one of four
  forms:
  * `lands ~N% at reset` from `landing`, when the curve never reaches the cap —
    and on the weekly card `lands ~N% at reset · likely X–Y%`, the band's own
    terminal interval. The clause rides on the **payload** carrying `p10`/`p90`,
    which today means the weekly card and nothing else. That is a *different*
    condition from the one the drawn polygon uses — the chart additionally
    requires its `band` option — so the two coincide because the server ships
    the fields to exactly one card, not because they share a test. The clause is
    **not** added to the `empty ~…` forms, which name an instant, and a
    percentage range is not a spread on a clock time. It is also dropped when the
    two ends round to the same number, since `likely 44–44%` reads as a bug
    rather than as certainty.
  * `empty ~today 15:38 · 3d 20h before the reset` / `empty ~tomorrow 09:12 ·
    2d 4h before the reset` — the dominant forms, since a weekly window that is
    going to empty usually empties soon. Two days out and beyond it is the
    weekday (`empty ~Sun 15:10 · 1d 20h before the reset`), and at the far edge
    `next Mon` — a window is exactly seven days wide, so its last day carries
    today's weekday name.
  * `empty since 15:38` once `usedPercentage` has reached 100: `project()` pins
    `emptyAt` to `now` there, and the future tense would be a prediction about
    the past. The trailing clause is dropped inside the last minute for the same
    reason — `formatCountdown` answers `now` under 30 seconds, and "· now before
    the reset" is not a sentence.

  The countdown clause is always `formatCountdown`'s two-part form (`16h 12m`,
  `3d 20h`, `45m`) — there is no bare `16h`.

  `landing` is **not clamped** in the payload (176 and 349 measured on real
  windows) and the chart caps only the drawing. The **verdict** does not print
  a figure above 100 in practice, and that is not a compromise: `project()` sets
  `emptyAt` as soon as any point crosses 100, and `lands ~N%` renders only when
  `emptyAt` is null — so a window heading for 349% says *when* it empties, which
  is the more useful half of the same fact. The unclamped number is on the API
  for a client that wants it.
* **The hover** on the rate line names the basis: *projected hour by hour from
  the last 4 weeks' rhythm*, plus what the straight line would have said. The
  card is stating a habit, not a measurement of the week ahead.

`dark` is the same four-week rhythm as **merged epoch ranges** `[startMs,
endMs)` across the window — `darkRanges(darkHours(hourProfile()))`, anchored at
the window start like both learners. It rides on the payload because only the
server can compute it (the profile behind it is four weeks of hourly spend,
which no route carries) and because it is what the chart shades: see below.

The **same ranges also ship top-level as `quietHours`**, and that is the field
the charts read. Nothing about which hours are dark depends on the gauge, so the
shading has no business waiting on the quantisation gate below — `quietHours` is
computed in `buildLimits` outside it, and `projection.dark` survives only as the
fallback for a payload written before the field existed.

**Ranges rather than the model's own 168 hour-of-week slot flags**, and that is
a correctness fix, not a size one. The flags are indexed in LOCAL time, so a
client re-deriving the index shades the same array positions rather than the
same instants: measured with a browser in `America/Los_Angeles` against a server
in `Europe/Oslo`, the set rotated by nine slots and landed on the curve's
steepest segments (0.536 %/h shaded against 0.310 %/h unshaded — the inversion
of what the shading claims) with nothing anywhere reporting an error, and a
half-hour zone drew every band 30 minutes off its own gridlines. An instant is
the same number everywhere. Merging is the size win that comes with it: 9 ranges
/ 288 bytes on the live payload, against one rect per dark hour — which also
removed the hairline seams abutting rects leave under `preserveAspectRatio:
none`.

Three windows, two of them wired: **weekly all-models and Fable.** Five hours is
too short a horizon for a chain over hours — that card keeps its 1-hour rate.
`projection` is also `null` whenever the window has no back-extrapolated budget,
since the model needs `$ per percentage point` = `costBudgetUSD / 100`: that is
every weekly window from its reset until the status line first reports 1 % (~$33
of spend), which is routine rather than an error, and the card falls back to the
straight line. On a **young** window that wait then runs to **10 %**, for the
reason below.

### The band

`p10`/`p90` are the weekly card's P10–P90 interval — `[epochMs, percent][]` on
the same instants as `points`, drawn as a shaded polygon with faint dashed
edges under the curve, and quoted at its terminal column as `· likely X–Y%`.
`band()` in `src/projection.ts` builds it; `test/projection.test.ts` gates it.

**It is two spreads, not one.** The resampler draws 500 futures by resampling
whole local days from the same weekday over the last four weeks, scaled by how
heavy this window is running against that same four-week shape, with its median
shifted onto the projection at every point (the two are different models, and
left alone they argue — on the prototype's Fable card the line landed at 29 %
inside a band of 16–27 %). That alone is **not an interval**: re-centred on the
projection it measured **0.593** coverage of a nominal 0.80 over the 81-instant
backtest, an interval that would be labelled `likely 51–78%` and be wrong two
times in five. What it is missing is the model's own error, measured over the
same 81 instants as signed landing errors (`model − actual`): mean −6.89 pp,
sd 15.20, **P10 −24.98, P90 +8.31** — a *biased* distribution, so the interval
is asymmetric about the curve.

Three construction rules, each pinned because a plausible alternative measures
worse:

* **Quadrature, per edge**, not linear addition: `hi = centre + √(resampler_hi²
  + 24.98²)`, `lo = centre − √(resampler_lo² + 8.31²)`. Adding linearly gives a
  53.6 pp median landing span for 0.963 coverage — over the 45 pp width bar the
  band is only worth drawing under.
* **The tails cross.** The model under-predicts, so the −24.98 P10 tail is "the
  week came in *higher* than the curve" and widens the **upper** edge. The
  reversed pairing measured pooled 0.691 with one week at 0.33.
* **The interior tapers.** The error quantiles are a *landing* spread; applied
  untapered they would claim ~25 pp of uncertainty at `now`, where the value is
  measured. Each instant's error term is scaled by the resampler's own growth
  fraction (this instant's half-width over the terminal one, per edge), so the
  band pinches to the measurement at `points[0]` and is full at the reset. With
  an empty or single-valued weekday pool the terminal half-width is 0 and the
  fraction falls back to elapsed time rather than 0/0.

Measured: **pooled 0.889**, per week 0.89 / 0.93 / 0.85, median landing span
39.6 pp. The pooled figure is *in sample* — the constants were fitted to these
same three weeks — so the evidence is the leave-one-week-out block beside it:
derive the two quantiles from two weeks, score the third, rotate, and the
holdouts come out **0.89 / 0.93 / 0.74**, all clear of the 0.50 floor. (With
three week-clusters the standard error on a pooled coverage figure is of order
0.19, which is why a pooled number alone proves little.) The gate is pooled
≥ 0.70, every week ≥ 0.50, every holdout ≥ 0.50, median span ≤ 45 pp; the
derivation ships as `deriveBandSpread()` so the folds are computed live rather
than pasted, and the shipped constants are asserted to equal it over all 81
errors.

**Emitted at the curve's own instants**, not at the ≤ 9 day boundaries the draws
are made on: the polygon's linear interior used to let the flat-nights /
steep-mornings curve escape its own band at 49 of the 81 runs, by up to 2.79 pp.
The draws stay **one per calendar day** — a sub-day instant takes that day's
single draw scaled by the profile fraction of the day elapsed. Drawing
independently per hour would collapse the resampler's variance by ~√24 and
silently invalidate every number above.

**Weekly only.** The Fable card is excluded deliberately, not by omission: every
figure here was measured on the all-models weekly window, while the Fable curve
runs the same model against a calibrated `(budget − offset) / 100` divisor whose
landing error has never been backtested. A Fable band needs its own backtest arm
first. The 5-hour card has no projection at all. The band is also clipped like
the bar is — a hot upper edge pins flat against the top of the box — and the
`likely X–Y%` clause carries the unclipped numbers.

### The first day: why a young weekly curve waits for 10 %

`sevenDay.usedPercentage` arrives from the status-line blob **quantised to whole
percent** — the live snapshot literally reads `"used_percentage": 41`. The
projection's `usdPerPct` is `costBudgetUSD / 100`, and `costBudgetUSD` is
`spentUSD / (usedPercentage / 100)`, so that integer is a **divisor**: its
rounding error scales everything derived from it and is bounded by `1 / usedPct`.
At a reported 1 % the derived budget can be twice the real one, and a week truly
heading for 60 % prints ~38 %.

Replaying the projection fixture (`test/fixtures/projection-hourly.ts`, three
recorded weeks, every hour, with the percentage re-quantised the way the status
line would report it) measures both halves of that:

| window age | $/pp error, median | max |
| --- | --- | --- |
| 0-24 h | **9.6 %** | **57.5 %** |
| 24-48 h | 3.0 % | 8.4 % |
| > 48 h | 1.0 % | 3.5 % |

The number that decides the rule is not that one, though — it is how much of the
printed **landing** is the rounding rather than the model, i.e. `|landing(what
the gauge reports) − landing(the true budget and the true percentage)|`:

| reported gauge | landing that is rounding, median | max |
| --- | --- | --- |
| 1 % | **14.3 pp** | **38.4 pp** |
| 3 % | 24.5 pp | 28.2 pp |
| 4-5 % | 4.0 pp | 15.7 pp |
| 6-9 % | 3.5 pp | 9.1 pp |
| **10-14 %** | **3.9 pp** | **5.3 pp** |
| 25 %+ | 0.8 pp | 3.1 pp |

Ten percent is where the worst case first drops below the model's own error, and
it is also where the `1 / usedPct` bound lands — the measurement and the
arithmetic agree, so `PROJECTION_MIN_USED_PCT` in `src/limits.ts` is not a fitted
number. It costs 9 of the fixture's 81 six-hourly instants: the first 10-30 h of
a week, depending on how fast it opens.

#### What the rule actually buys — and what it does not

**It does not make the card accurate below the floor.** An earlier version of
this page said "only the curve waits", which reads as though the numbers left on
screen were unaffected by the rounding. They are not. The fallback straight line
is scaled by the *same* divisor, through `src/pace.ts`:
`recentPctPerHour = recentUSDPerHour / budgetUSD`, `budgetUSD = spentUSD /
usedPct`, and `projectedEndPercentage = usedPct + rate × hours-left` — every term
moves with the reported integer, so the printed landing scales **linearly** with
it. Measured on a copy of the production corpus, one 30 h-old window, nothing
changed but the gauge:

| reported gauge | back-extrapolated budget | `recentPctPerHour` | `lands …% at reset` |
| --- | --- | --- | --- |
| 1 % | $80 083 | 0.040 %/h | **6.56 %** |
| 2 % | $40 041 | 0.081 %/h | **13.12 %** |
| 3 % | $26 694 | 0.121 %/h | 19.68 % |
| 5 % | $16 017 | 0.201 %/h | 32.80 % |

One rounding step doubles the verdict the card prints. So the honest claim is
narrower: the floor **removes the newly added high-confidence artifact** — a
detailed hour-by-hour curve plus a clock-time verdict (`empty ~tomorrow 09:12`),
which reads as precision — while the **pre-existing straight line keeps its
pre-existing error**, stated as such. It is a rule about not making the first day
*look* more certain than it is, not a rule that makes it certain.

**It used to cost the shading, and no longer does.** `dark` ships inside the
`projection` block, so a gated window lost the night bands too — on the weekly
chart and the overview's by-model series, the two that read *this* window's
projection, for the first two days of every quiet week. (The Fable chart was
never affected: its projection is gated on nothing but a live weekly window and
carries its own copy of the ranges.) That loss was quantisation-*independent*:
whether an hour is one you normally work is a fact about your calendar, not about
what the gauge rounded to, and it was paid only because the ranges travelled in
the same object.
They now ship **top-level as `quietHours`**, computed in `buildLimits` outside
this gate, and every chart reads that field first and falls back to
`projection.dark` only for version skew. So the gate costs the curve, the band
and the clock verdict — the three things it is actually arguing about. (The two
copies are computed by different call sites off the same hourly series, window
start and reset; `test/limits.test.ts` pins them identical so they cannot drift.)

**Why not carry the previous window's settled budget instead** (the other
candidate — a settled window's final `costUSD / used %` is a far better `$/pp`
than an early integer division)? Because the budget is not what is broken in the
first day. With the gauge taken out **entirely** — true budget, true unrounded
percentage — the model's own landing error over the same instants is still a
median **19.3 pp** (max 78.7) in the first 24 h. Carrying moves the median from
26.7 pp to 20.6 pp against that 19.3 pp floor: it buys ~6 pp of a ~20 pp error
and still prints a curve that is wrong by a fifth of the cap. Two further
reasons it was rejected: the fixture scores it near-oracle **by construction**
(it holds one `WEEKLY_BUDGET_USD` for all three weeks, so "last week's budget" is
handed this week's truth — the fixture header's METRIC HONESTY note says drift in
the cost-to-limit ratio is invisible to it), and nothing in this repo persists the
account's `used_percentage` history to carry (`data/ratelimits/<host>.json` is one
file per host, overwritten on every status-line refresh, and there is no
rate-limit table in SQLite), so it would need new state and weeks of accumulation
before its first carry.

The floor is on the **gauge**, not on the model: the window keeps its `estimate`,
its `pace` block and its bar the whole time, and `pace.projection === null` is
the same routine shape the card already draws before the first 1 %. It is also
**not** applied to the Fable gauge, whose `usdPerPct` is `(budgetUSD −
offsetUSD) / 100` from a configured or calibrated budget and never passes through
the status line — so a fresh week can show the Fable curve while the all-models
card is still waiting. The one place *that* budget divides by a whole-percent
reading is a single-point Desktop calibration, and it carries the matching floor
— see [The separate Fable weekly limit](#the-separate-fable-weekly-limit) and
`MIN_SINGLE_POINT_FIT_PCT` in `src/calibrate.ts`.

#### The age escape: 48 h, whatever the gauge reads

A floor on the percentage alone has a hole in it: a **quiet week never clears
it**. A week heading for 8 % would sit under 10 % for all seven days and draw no
curve on exactly the weeks where the answer is least alarming. So the gate is a
disjunction, not a floor:

```
usedPct >= PROJECTION_MIN_USED_PCT || elapsedHours >= PROJECTION_AGE_ESCAPE_HOURS
```

48 h comes off the **same** fixture replay as the floor — the first table above,
which buckets the `$/pp` error by window *age* rather than by gauge reading:
median 9.6 % (max 57.5 %) in the first 24 h, 3.0 % (8.4 %) at 24-48 h, then
**1.0 % (max 3.5 %) past 48 h**, whatever the gauge says. Past that age the
quantisation has stopped being the dominant term, which was the whole condition
the floor was standing in for — so age is a sufficient ticket on its own.

The escape was argued for twice over when it landed: a quiet week with no curve
*and* no shading. Only the first half survives — `quietHours` ships outside the
gate now, so the shading no longer waits on the **gauge** (it still needs a live
`snapshot.sevenDay`, which is what fixes the window it is computed across; with
an expired reset and no fresh capture it is `[]`, and the by-model series draws
no bands until the next status-line refresh) — and 48 h is kept rather than
retuned, because it is read off where the divisor's error settles and that
measurement has not moved.

Age is measured against the window start the curve is actually built over
(`windowStartMs`), not `resetsAt − 7 d`: an out-of-band `weeklyWindowStartISO`
clamp narrows the accounting window, and the spend the projection reads begins
there, so that is genuinely how old its evidence is.

### The Fable projection's two different inputs

Fable runs the same model on the **same** five-week series — one
`windowHourly()` read per request, shared by both projections — and exactly two
of its inputs differ from the weekly window's. Both are dollar figures; the
series itself is account-level throughout:

| input | weekly | Fable |
| --- | --- | --- |
| `usdPerPct` | `costBudgetUSD / 100` | **`(budgetUSD − offsetUSD) / 100`** |
| `spentUSD` (the rate's numerator) | the account's | **Fable's alone** |
| running hours (the rate's denominator) | the account's | the account's — unchanged |
| the chain, its seed, `dark` | the account's | the account's — unchanged |

* **`budget − offset`, not `budget`.** The calibrated line maps 0→100 % over
  `budget − offset` (see the two-point calibration below), which is exactly the
  `budgetUSD` `computePace` is already handed for Fable. The raw budget
  misscales the whole projection — with a $1217 budget and a $300 offset it
  understates the rise from `now` to the reset by a quarter.
* **Fable dollars per ACCOUNT running hour.** The numerator narrows to Fable;
  the denominator must not, because the future spend this rate is multiplied
  into is `P(the account is running this hour) × rate`, and the chain's
  `P(active)` is a probability over account hours. Fable runs in a strict subset
  of them, so a Fable-per-Fable-hour rate gets spent in every hour the account
  runs and the curve lands roughly twice as high as the truth. Measured on the
  fixture in `test/limits.test.ts` (12 account running hours, 4 of them with
  Fable in them, $12 of Fable spend, and the habit's own next two mornings
  worth $6 more): **$1/h lands at 26.0 % against a truth of 26.7 %; $3/h — the
  Fable-hours denominator — lands at 64.5 %.** On a production-size copy the
  same swap read $7.35/h and a 23 % landing against the correct $4.56/h and
  16 %.
* **`P(active)` stays account-level,** and so do the `dark` ranges: whether you
  are at the keyboard is a fact about you, not about which model you reached
  for, and Fable's own history is far too sparse to learn a chain from. The two
  cards therefore shade byte-identical nights.

Fable's projection is `null` on the weekly window's *budget* rule — no
back-extrapolated budget, no curve — but **not** on its quantisation gate: the
floor and the 48 h escape above are facts about a whole-percent status-line
divisor, and Fable's `usdPerPct` comes from a configured or calibrated budget
instead (the single-point calibration that *would* divide by a whole-percent
reading carries its own floor, above). So a fresh week routinely shows a Fable
curve while the all-models card is still waiting. Fable then adds one rule of its
own: **no live `sevenDay` window, no projection.** Fable borrows that
window's reset instant, and `currentResetAt` rolls an expired reset forward — so
`estimate.pace` survives a passed reset while `snapshot.sevenDay` goes `null`.
The card reads the same field to decide whether to draw a chart at all, and a
projection that outlived it would print running-hour lines under a flat bar.

**The five weeks behind it are cached, and that is part of the feature.** The
chain learns from the four local weeks *before* the window opened, and seeds
itself on the window so far — one hourly `GROUP BY` over that span is **493 ms**
measured on the 330 k-row production DB, against an `/api/limits` that rides in
the first paint's 12-request `Promise.all` and a 60 s refresh. So `limits.ts`
keeps an **append-only** hourly map (`windowHourly`), warm **~1-2 ms**:

* the **pre-window prefix** is built once and then only when something lands in
  it, and never on the request path: the build rides on the serve job's **ingest
  tick**, whose first run is synchronous between the listener binding and the
  first request being served. That placement is what keeps the 412 ms cold build
  out of the first paint — a `setTimeout(0)` warm-up loses that race, and the
  first `/api/limits` after a boot measured **~710 ms** against **~205 ms** here
  (three interleaved rounds against a copy of the production DB, full week
  in-window) — and it is also what absorbs the **weekly rollover**, which happens
  mid-process once a week and changes the cache key for all five weeks at once;
* the **in-window span** grows an hour at a time and is appended to, never
  re-scanned. An hour is frozen only once it ends before
  `now − REMOTE_SIGNAL_LAG_MS` — ingest ticks every minute and a pushed remote's
  last ~2.5 min are structurally absent from this DB — so the one or two hours
  inside that boundary are re-read live every request;
* the series is clamped to the corpus's **first row** (`MIN(timestamp)`:
  microseconds for the personal subscription, ~16 ms on a 450,000-row table for
  the work one, whose rows all sit at the new end).
  Hours before it are *unknown*, not idle. Read as idleness they are all
  (idle → idle) observations, they crush the chain's `ia` transition, and the
  model concludes you will not start again — measured on a 12-day corpus with a
  rigid daily habit, a landing of **20.5** with the clamp against **16.3**
  without it, on identical rows.

**Rows still arrive into hours the cache thinks are settled** — the Mac Pro is a
laptop, and a weekend away puts its backlog not just behind the freeze boundary
but inside the *prefix* of a window that is already open. Three checks catch
that, cheapest first, and the first of them is what keeps the cache from
thrashing on ordinary live ingest:

1. the store's **write mark** (`takeMessagesWriteMark`, 10-25 µs including the
   pragma below) — the oldest row timestamp *this process* has written since the
   last check. It says how far back the write reached, so a minute of live rows
   at `now` invalidates nothing while a late arrival drops exactly the spans that
   contain it. It is also exact for an upsert that rewrites an existing row's
   tokens in place, which a row `COUNT(*)` cannot see at all;
2. **`PRAGMA data_version`** (part of the same mark) — SQLite's flag for
   "another *connection* committed". The serve job is not the only writer: the
   `sync` LaunchAgent ingests into the same file every 600 s, and delivering that
   backlog is its whole purpose;
3. only when (2) fired, **`messageCountBetween`** over exactly the hours each
   span holds — because `data_version` says only *that* something committed,
   never where. Not free: 3-5 ms over the window and ~11 ms over the prefix's
   four weeks, which is precisely why it hides behind (2) instead of running on
   every request.

Any of them firing rebuilds the affected span on the next **ingest tick**, off
the request path.

The map is kept per **store**, not per module (`bun test` builds several servers
over different temp DBs in one process), holds the **last two** window keys so
that two hosts disagreeing about `resets_at` across an hour boundary cannot
alternate the key and pay a cold rebuild per flip, and keeps the per-model split
the `(hour, model)` grouping returns for free.

## When during the week did I spend it?

A flat bar answers *how much* and *am I on pace*, but it cannot answer *when*: a
week burned in two days and a week burned evenly draw the identical bar. So
**every card** renders its gauge as a **burn-up chart** instead of a bar — x is
time across the real reset-to-reset window, y is 0–100 % of the limit, and the
curve is cumulative spend. A flat stretch is a pause; a steep one is a burst.

The overview's **By model over time** chart now asks the same *question* over its
model columns, anchored to the same number — see
[the dashboard page](./dashboard.md) — but it is not the same curve, and the two
land on the gauge by different means. This card's cumulative series is scaled
**proportionally** (`(acc / total) * used`), so its head is the gauge by
construction. The overview's adds a fixed **offset** (`gauge% − in-window share`)
that is **clamped at 0**, so a window whose own in-window spend already exceeds
the gauge ends above it instead; `test/series.test.ts` pins exactly that case.
Neither ever re-derives the percentage from spend while the gauge is available.

Every function named in this section lives in **`src/limitspanel.ts`** — the
cards (`limitCard`, `windowCard`), the pacing prose (`paceNotes`, `formatWhen`),
the `whenChart` family with its axis and its key, `fiveSeriesMatches`, and the
two `?window=fivehour` URLs behind `fiveHourSeriesUrl`. What stayed in
`src/webclient.ts` is the panel's state-bound rim: `renderLimits`, `fableCard`,
`calibrateControl` and `submitCalibration`.

The weekly card is the full treatment; the other two differ only in the options
`whenChart()` is handed, never in card-specific drawing or text code:

| | weekly all-models | 5-hour session | Fable 5 weekly |
| --- | --- | --- | --- |
| series | `?window=weekly&bucket=60` | `?window=fivehour&bucket=15` | the weekly one, filtered |
| grid | `axis: "day"` — midnights, `WE` | `axis: "hour"` — hours, `14` | day |
| night shading | yes | no (`projection` is null) | yes |
| per-bucket underlay | yes | no | no |
| continuation past `now` | the model's path | the straight ghost | the model's path |

It reuses the existing series route, so **nothing new is collected**:
`GET /api/recent-series?window=weekly&bucket=60` returns ~169 hourly buckets
aligned to the actual reset (`resolveWindow` → `weeklyWindowFor`, not a
calendar week). `bucket=` is the client pinning the grid to this window rather
than to the overview's toggle; since the ladder's ≤7d rung became hourly it now
asks for the same 169 columns the ladder would give a week anyway — see the
bounds on that param in [the API page](./api.md). The chart carries
the same three readings the bar does, over time rather than at a point:

| bar | chart |
| --- | --- |
| the fill | the curve |
| the projection ghost | the dashed continuation past `now` |
| the on-track tick | the dashed 0→100 % diagonal (even burn to the reset) |
| — | the shaded P10–P90 band around the continuation (weekly card only) |

plus a faint per-bucket spend underlay (intensity, where the curve shows
effect), midnight gridlines with weekday ticks, and the remaining window shaded
rather than cropped — the empty space on the right *is* the headroom. The band
has no counterpart on the bar at all — a bar can show a point, not a range —
which is why it is the one row of that table with nothing on the left.

The 5-hour card asks the same route for `?window=fivehour&bucket=15` — ~20
columns, the readable count a full week gets from its own 169 over a card ten
times as wide — **except while the window is younger than the bucket**, where
that request is a guaranteed 400: `?window=fivehour` resolves to the *elapsed*
part of the window, and the route refuses a bucket wider than the span it
resolved. For the first quarter-hour after every 5-hour reset the client drops
the param and takes the route's own ladder, which for any five-hour span picks
2, 5 or 10 minutes — always finer than 15, so the early-window chart is if
anything better resolved (`fiveHourSeriesUrl`). It reads the elapsed time off
the *previous* `/api/limits` payload, which is stale in the safe direction, and
treats "no payload yet" as not-wide-enough.

Its grid is the **hour** one: a five-hour window drawn on midnight gridlines has
at most one line and one or two `WE` cells, which is not a grid. Hour boundaries
are aligned to the local clock but **stepped in epoch milliseconds**, unlike the
weekday ones (`setDate`): a local day is 23 or 25 hours across a DST transition,
but an hour is always an hour and what a fall-back changes is that one local
hour happens *twice* — `setHours(getHours() + 1)` walks straight past the repeat
and returns one double-width cell under a single label.

Axis cells are sized to their real share of the window exactly as the weekday
ones are, and a cell under **6.5 %** of the span keeps its width but drops its
label. `.when-axis span` is `overflow: hidden` with `text-align: center`, a
5-hour window resets on a 5/10-minute grid (live: `resets_at % 3600 = 600`), and
a two-digit hour in a box narrower than itself is clipped on *both* sides — the
middle of `14`. The threshold is a share because the axis has no measuring pass,
and it is set from the worst case: measured in Chromium, hour labels are
9.88–12.77 px at two digits, and the 5-hour card's axis is narrowest **not** at
the narrowest viewport but at 219 px, at a 570 px viewport where the limit row
reflows (422 px at 1920, 332 px at 390). 6.5 % of 219 px clears the widest label
by 1.5 px; the previous 4.5 % clipped it by 2.9 px. Only the two partial edge
cells can ever be under it — the span is always exactly five hours, so a whole
hour is always exactly 20 %. A cell that loses its label but holds `now` gets a
2 px rule (`.when-tick`) instead: `.when-today` is a text colour and draws
nothing at all on an empty cell, which is exactly the last minutes of every
window.

The card falls back to its flat bar on **two** window mismatches, not one.
`?window=fivehour` degrades to a rolling 300 minutes on a stale snapshot or a
passed reset and echoes `"300"` instead of `"fivehour"` — that span drawn
against this reset would put the curve on the wrong axis. And an *anchored*
series can still belong to the **previous** window: `/api/limits` and
`/api/recent-series` are separate requests and the window rolls over every five
hours, so the client also checks that the series starts at this window's reset
minus five hours, within one bucket (`fiveSeriesMatches`). Without it a
rollover between the two fetches draws a curve over a span of up to 10 h,
squashed into the left half of a chart whose axis claims otherwise.

The Fable card reuses the **same series object** the weekly card fetched — one
request, two curves — narrowed with `modelFilter: "claude-fable"`. A prefix, like
the server's `claude-fable%`: an exact-id compare misses dated variants, draws an
empty curve, and `whenChart()` returns null on the zero total, so the card
degrades to a flat bar with nothing anywhere saying why. Sharing the series is
also what rules out a coarser bucket, which is why this card passes
`underlay: false`: 169 hourly columns in the ~300 px half-slot are ~1.3 px each
with a 0.45 px gap — a smear, not texture.

It keeps the flat bar in one more case, where the chart would be **worse** than
the bar: while Fable's spend is still under the calibration offset, the gauge
clamps to 0 % (`Math.max(0, ...)`), so the curve would be scaled to end on the
floor — a flat zero line under a projection rising off it, on a card whose big
number reads `~0%`. Three marks disagreeing about one window; the bar says the
same `~0%` without drawing the contradiction (`fableChartSuppressed`).

A hand-entered calibration refetches **both** series alongside the new
`/api/limits`, not just the weekly one: a card draws its measured curve from its
series and its projection from `limits`, and replacing only one leaves the two
heads a visible gap apart at the head circle — on the one code path a user
triggers by hand and then stares at.

**The continuation past `now` is a path, not a segment.** With
`pace.projection` the chart strokes the model's own hour-by-hour `points` —
flat through the hours it does not expect you to work, steep through the ones it
does — and shades the `dark` ranges behind the whole window, so a plateau in
the curve reads as a night the model *knows about* rather than as a stalled
model. It stays dashed on **every** card, including the weekly one that now
has a band. Dashes and band say different things: the dashes mark *this half is
a prediction*, the band marks *how wide that prediction is*. The Fable card has
no band and would lose the first mark entirely with a solid stroke, and the key
tells the chart's dashed marks apart by pattern (`2 3` projection, `3 3` even
burn, `1 2` band edges) rather than by weight. `landing` is unbounded above, so the
path is clamped to the top of the box while the verdict names the instant it
crosses the cap. Without a projection — every other card — it is the straight
ghost line to `projectedEndPercentage`, exactly as before. (The same fallback
covers a projection whose `points` is the single anchor a passed reset returns,
but defensively only: `win()` in `src/limits.ts` returns null for a window whose
reset has passed, so that shape never reaches a browser.)

The night bands are **carved out of** the headroom shading rather than drawn
over it. Two translucent fills stack — 0.04 under 0.05 composites to 0.088,
which is not the weight the key shows, and the step where the stack began landed
exactly on the head of the curve. Every painted pixel now carries exactly one of
the two.

A **key** under the chart names the marks a reader cannot infer from the shape,
built from the `.recent-legend` / `.recent-swatch` classes the by-model legends
already use — and built from what `whenChart()` **reports having drawn**, not
from the flags it was passed. It returns its marks (`{ kind, label, color,
opacity, dash, edgeOpacity?, edgeDash? }`) for exactly that reason: a key
assembled beside the chart drew solid swatches for dashed lines, a `0.75` block
beside a `0.5` stroke, a "hours
you rarely work" row on a window with no dark hours in it, and left the second
dashed line (even burn) unnamed beside the first. A dashed mark gets a dashed
swatch carrying its own `stroke-dasharray`. The band is the one mark that is a
fill **and** a pair of edges, so it carries `edgeOpacity`/`edgeDash` too and its
swatch is a composite — a filled block with dashed top and bottom — in a single
row. Two rows would claim the chart drew two marks; a plain block would put a
solid swatch beside a dashed-edged area.

`whenChart()` takes its window **structurally** — `{ reset, usedPct, pace,
shading?, underlay?, band?, modelFilter?, axis? }` — rather than a `LimitWindow`,
and that is what lets the Fable card adopt it at all: its gauge is an `estimate`
block with no `resetsAt` and no `usedPercentage`, so it passes
`estimatedUsedPercentage` and borrows the weekly window's reset. Every
difference between the three cards is a value in that object; none of them is a
branch on which card is asking.

**The anchoring is what makes it honest.** There is no history of the limit
percentage to plot: the status line reports only the *current* value and
`data/ratelimits/<host>.json` is overwritten in place. What we do have is
per-message cost with timestamps. So the chart plots cumulative **cost, scaled
so its last point lands exactly on the measured `usedPercentage`**. It therefore
never claims dollars and the limit are the same currency (they are not — see the
Fable offset below for the same mismatch); it claims only the *shape* of the
week, and its head is by construction the number printed above it. A drifting
cost↔limit ratio bends the curve slightly — it cannot make the chart disagree
with the gauge. `test/webclient.test.ts` pins that invariant across three very
different week shapes.

When the shape isn't worth drawing — no series (the fetch is allowed to fail
independently), no spend in the window, or a reset instant that has already
passed — the card falls back to the plain bar.

## The separate Fable weekly limit

Fable 5 **does** have its own weekly cap — but Claude Code's status line does
**not** expose it (the `rate_limits` object only ever has `five_hour` and
`seven_day` / "all models"; the API headers are all
`anthropic-ratelimit-unified-*`). Only **Claude Desktop / claude.ai** shows the
Fable bar. So the dashboard estimates it: set `fableWeeklyBudgetUSD` in the
config, derived from a Desktop reading —
`fableWeeklyBudgetUSD = <Fable weekly $ spent> ÷ <Fable used %>` (e.g. `$621 /
0.70 ≈ 887`). When set, an **estimated Fable weekly gauge** appears; recalibrate
by re-reading Desktop as it drifts. Without it, the panel still shows Fable-5
consumption (tokens/cost this week and its share of weekly spend).

**Where you enter a reading.** In the Fable card's **corner**, and on the
estimate card the `estimated` / `calibrated` badge *is* the control — click it
and it becomes `[ 97 ] % Save Cancel` in place of the card's label, which
reappears on Cancel or on a save that lands. Its hover says so, and carries the
current line's provenance: `calibrated ×3 · last 2h ago (97%)`. The shape with
no estimate has no badge to hang it on and no room problem either, so it keeps a
plain **`enter Desktop %`** link there — that card is the bootstrap state, where
a fit alone supplies the budget, so its opener cannot be the hidden one. Both
replaced a note line under the pace verdict, which was the only thing making
this column taller than the two beside it; the pixel argument for why the badge
absorbs the click rather than sitting beside a link is in `calibrateControl`
(`src/webclient.ts`), which is the one place that measurement lives.

> **On a phone the estimate card's opener is invisible.** The badge looks
> exactly like the non-interactive pill it replaced, and `:hover`, `cursor` and
> the title are all pointer-only — so neither the affordance nor `last 9d ago`,
> the signal that the fit has drifted, reaches a touch reader. Deliberate, and
> the reason the bootstrap card's wording stays visible. **If you read this
> dashboard on a phone, recalibrate from a desktop browser** — or tap the badge
> blind; it is the control.

**Two-point calibration (`fableWeeklyOffsetUSD`).** A single budget forces the
gauge through the origin (`spent ÷ budget`), but Anthropic's weekly meter and
our list-price `$` don't share an origin — early-week cache-heavy spend costs
more in our model than their `%` counts — so the single-point gauge reads low
and drifts *further* low as the week progresses (each recalibration yields a
smaller budget). Fix it by fitting a line through **two** Desktop readings
`(frac₁,$₁)` and `(frac₂,$₂)`:

```
slope  = ($₂ − $₁) / (frac₂ − frac₁)      # $ per 100%
offset = $₁ − slope · frac₁               # $ our model shows at their 0%
budget = offset + slope                    # $ at their 100%
```

Set both `fableWeeklyBudgetUSD` (= `budget`) and `fableWeeklyOffsetUSD` (=
`offset`); the gauge then reads `(spent − offset) ÷ (budget − offset)` and tracks
Desktop without constant recalibration. `offset` must be `≥ 0` and `< budget`;
omit it (or `0`) for the origin model. Note the relationship is only
*approximately* linear — the marginal `$/%` still shifts with usage mix — so
prefer the two most **recent** readings, which pin the line near where you are
now.

**A lone reading must be at least 10 %** (`MIN_SINGLE_POINT_FIT_PCT` in
`src/calibrate.ts`). The single-point fit is
`budget = offset + (spent − offset) ÷ (pct / 100)` — it *divides* by the reading,
and Desktop reports whole percent, so a day-1 calibration at 1-3 % carries the
same `1 / pct` error as the weekly gauge's quantisation and can set the budget to
within a factor of two. That matters more here than it does there: the weekly
window's curve is gated on its gauge, Fable's deliberately is **not**, on the
grounds that a calibrated budget is not a quantised one — which is only true if
this floor holds. `POST /api/limits/calibrate` answers **409** with that reason
when the reading would be a window's *first* point; a low reading with an earlier
point to pair against is accepted as usual, since the least-squares path uses it
as a second anchor rather than as a divisor (it keeps its own `MIN_PCT_SPREAD`
gate instead).

## The Codex cards, and their switch

Up to two Codex columns follow the Claude cards: `Codex · 5-hour session`
(payload key `codexFiveHour`, the 300-minute window) and `Codex · weekly`
(payload key `codex`, the 10 080-minute window). Each appears when a **Codex
CLI** rollout under `codexRoot` (default `~/.codex/sessions`) carries that
window in its `rate_limits` snapshot — *and* the panel has a Claude status-line
snapshot to draw at all, since without one the whole panel is the "no snapshot
yet" sentence. They are the cards here not fed by that status line:
`readCodexUsage` (`src/codex-usage.ts`) walks the rollout tree on every
`/api/limits` hit — and on `POST /api/limits/calibrate` and
`POST /api/limits/reset`, which rebuild the same payload — newest mtime first, at most 100 files, tail-reading each.

**The both-windows stop rule.** Each window takes its reading from the newest
rollout that carries it, and the walk stops as soon as both windows have one. So
the two cards can come from different rollouts, captured at different times,
and a window that no rollout in the newest 100 carries has no card.

Nothing refreshes either reading but Codex itself, so days away from Codex leave
a stale one. **A window past its reset** says so: when `resetsAt × 1000` is at
or before the browser's clock, the corner reads `window reset`, the big number
turns grey as `N% last` over an empty track, and the first note reads
`window reset <when> · last reading N% before it`. The unit is `last`, not
`before reset`, because the phone strip's 88px number column does not fit
`100% before reset`. The stale note, `snapshot <age> · waiting for Codex
activity`, stays under it whenever the reading was already past its reset
when the server read it (`src/codex-usage.ts` marks those stale); a window
that resets between the fetch and a re-render shows the reset reading alone.
The check is the clock against `resetsAt`, not `resetsInSeconds === 0`. That
field is floored at 0 and as old as the last `/api/limits` fetch: returning
from a session page and flipping the Codex switch both re-render from the
cached payload, and the 60 s refresh is off while a `#/…` route is open or the
tab is hidden. So a reset it has not yet counted to would still draw as
current. The server does **not** drop the window, unlike a Claude window past
its reset (`src/limits.ts`): dropping it would hide the card and, with both
windows gone, the switch below with it.

**The switch** sits in the panel's `as of …` line and reads `codex on` /
`codex off`. It is one **client preference** for both Codex cards
(`localStorage`, key `codexCard` — `CODEX_CARD_PREF`, read by `codexCardShown()`
in `src/webclient.ts`) and it decides only whether the cards are *drawn*: the
server still reads the rollouts and still ships `codex` and `codexFiveHour` in
the payload, which is why the switch stays visible while the cards are hidden —
it is the only way back. With neither Codex window in the payload, neither the
cards nor the switch is drawn.

The flag is read **once per page load**, like every other preference here (see
`liveNarration` in `docs/live-sessions.md`): a second tab that was already open
keeps drawing what it was drawing until it is reloaded, and whichever tab is
clicked last is the value that survives.

To stop the **server-side** read as well, point `codexRoot` at a directory with
no rollouts — but note that this also disables the native Codex ingest
(`codex_sessions` / `codex_turns`, see `docs/ingest.md`); the two share one knob.

## The provider switch and the limits route

The overview's provider switch ([dashboard
docs](./dashboard.md#the-provider-switch)) re-points eleven endpoints.
`/api/limits` follows it only between the two Claude subscriptions
([above](#the-work-subscriptions-own-limits)), and `/api/limits/calibration` is
always the personal one. Every **quota** figure on this page comes from the
status line's own `rate_limits` blob, an account-wide **Claude** number, so
opencode has none: `?provider=opencode` answers the personal payload, and the
client draws the three cards' slots as `n/a`.

**One slot is not `n/a` where a monthly allowance is configured** — see
[The Copilot monthly card](#the-copilot-monthly-card). The 5-hour and weekly
slots stay `n/a` whatever you configure: that subscription has no such windows,
and a month's spend re-sliced into them would be arithmetic about a boundary
nothing resets on.

Two consequences follow, both already true elsewhere in this page's machinery and
worth stating together:

- **The weekly gauge's burn-up curve follows the card, not the switch.** It is
  fetched from `/api/recent-series?window=weekly&bucket=60&provider=…` with the
  subscription whose percentage the card shows (`claude` under opencode), and the
  5-hour card's from the `fivehour` equivalent. That curve is the measured input to the
  burn-chain projection, so a foreign row in it would move a Claude quota's
  forecast. The route's own default is Claude too; the explicit spelling is the
  second lock.
- **`?window=weekly` means something else on the four windowed routes under
  opencode** — month-to-date, resolved from the calendar with no snapshot read at
  all (see [the JSON API](./api.md)). That is the *activity window*, not a quota:
  it names the reset the reader is pacing against, and for that subscription the
  reset is the 1st of the month. Nothing on this page reads it.

## The Copilot monthly card

Where the config names `opencodeMonthlyBudgetUSD`, the opencode panel's
**middle slot** holds a real gauge instead of an `n/a`: `Copilot · monthly`,
measuring list-price spend since local midnight on the 1st against that
allowance. Without the key, or on a host that has never run opencode, the block
is `null` and the panel is the three placeholders described earlier on this
page.

**It takes the `Fable 5 weekly` slot**, and that choice carries information. The
panel keeps three cards under both providers, so one label has to give up its
place, and Fable's is the one with nothing to say here: it is an *estimated*
gauge of one Claude model's separate weekly cap, fitted from Desktop readings.
`5-hour session` and `Weekly · all models` are the account's two real quota
windows, and reporting those as absent under opencode is a fact worth drawing —
which is also what the sentence under the panel says.

```json
{ "opencodeMonthlyBudgetUSD": 400 }
```

### Why this is one unit and not two

An earlier ruling on this page refused any Copilot gauge, on the grounds that
the subscription meters **premium requests** while every dollar in this database
is list price folded from `src/pricing.ts`. Two units, and a bar mapping one onto
the other is a percentage of nothing.

The premise is what changed, not the standard. That subscription bills model
usage at the vendors' own published API rates against a monthly dollar
allowance — the same unit `src/pricing.ts` already folds every row into, so
`spentUSD / budgetUSD` is a real fraction rather than a conversion. The corpus
agrees: folded at list price, opencode's month totals came to **$389.04**
(2026-07) and **$382.62** (2026-08) against a $400 allowance, twice landing just
under the cap. Two unrelated units do not produce that shape.

**What that evidence rests on.** Both near-cap months are priced *entirely* from
the Anthropic block of `pricing.ts` — 2026-07 is opus-5 $239.35 plus opus-4-8
$149.69, and 2026-08 is opus-5 $382.62. The estimated-rate share of both is
**$0.00**. So the argument is "Copilot charges Anthropic's list price for Opus",
which those two months evidence directly; it says nothing about the confirmed or
estimated entries for other vendors' models.

**What is still estimated, and it is not nothing.** `src/pricing.ts` carries
three `// Estimated —` blocks covering four model entries GitHub does not list
directly (see the non-Anthropic block there). A month dominated by those reads
only as well as those guesses. The card's own wording is the honest claim: list
price is what the tokens *would* cost at published rates, not a receipt.

### What the card reads

| Field | Source |
|---|---|
| The percentage and fill | `spentUSD / budgetUSD`, **unclamped** — a month past its allowance reads over 100 and the fill pins at the track's end. A capped 100 cannot be told apart from landing exactly on the allowance. |
| `$50.00 of $400.00 · $350.00 left` | `spentUSD` and the configured budget. `spentUSD` is the measured fold, plus the gap to a seat reading when one is configured (see [Spend opencode cannot see](#spend-opencode-cannot-see)). Past the cap the wording flips to `$60.00 over`. |
| The even-burn tick | Top-level `elapsedFraction` — how much of the calendar month has passed. Deliberately *not* read off `pace`, so it survives the window in which `pace` is withheld. |
| The projection ghost and the verdict | `pace`, through the same `paceNotes` the Claude cards use. Absent for the first 48 h of the month — see [The first 48 hours](#the-first-48-hours-why-a-young-month-reports-no-pace). |
| The hover's "tokens since …" date | `windowStartDate`, the LOCAL calendar date. `windowStart` is a UTC rendering of a local midnight, so east of UTC its first ten characters name the last day of the previous month. |
| `resets …` in the corner | Countdown to local midnight on the 1st of the next month. |

The window is the calendar's, from `monthStartInstant` to `monthEndInstant`
(`src/format.ts`) — the same boundary the provider switch's *Since reset*
activity window resolves under opencode, spelled through the same two helpers so
the gauge and that window cannot drift. Month length follows the calendar, so
February and a 31-day month divide their ticks by their own lengths. Measured
over 2024-2030 in Europe/Oslo, real month lengths run from 48 h short of 30 days
to 25 h long.

The fold is **bounded on both ends** (`usageBetween`, not `usageSince`). An
open-ended *upper* bound would fold a row stamped after `windowEnd` into this
month's gauge while the burn slice — which ends at `now` — excluded it, so the
two would disagree without either looking wrong. One row dated three months out
raised a probed September gauge from 6% to 31%. No such row exists in the corpus;
a skewed clock on an ingest source is all it would take.

### Spend opencode cannot see

The seat also meters usage that never reaches opencode's database. Copilot code
review on a PR is one example. On 2026-09-24 the seat's own dashboard read $214
against opencode's measured $199.48. To close that gap, type the dashboard's
figure into the config, keyed by local month:

```json
{ "opencodeReportedUSD": { "2026-09": { "usd": 214, "at": "2026-09-24T14:00" } } }
```

The gauge adds `usd` minus what opencode had measured by `at`. It measures at
the reading rather than now, because opencode spend after `at` is not in the
dashboard's figure yet. That gap stays fixed, and later opencode spend adds on
top. The card shows it on its own line: `incl. +$14.52 outside opencode · seat
read $214.00 25m ago`. The gap is signed: a reading below the measured spend
pulls the gauge down, and the line reads `correction to the seat's figure`.

Only the current month's entry is read. `at` must be zoneless local time,
`YYYY-MM-DDTHH:MM`: a date-only string would parse as UTC midnight. `parseConfig`
refuses any other form, a clock time that did not happen (`T24:00`, `09-31`),
and an `at` outside its month key. The config is read when `serve` starts, so
restart it after a new reading: `make restart` on a service host, or a fresh
`make preview` on macpro.

The gap is whatever the two figures disagree by, not only code review. It also
absorbs list-price error in the estimated `src/pricing.ts` entries, and any
offset between the seat's month start and local midnight on the 1st. If the
seat's month starts at UTC midnight, then east of UTC the opencode fold holds
the first local hours of the month that the seat's figure leaves out, and the
gap absorbs them as a negative amount.

The pace verdict extrapolates opencode's own burn rate, so it under-forecasts
when spend outside opencode keeps growing after the reading. A fresh reading
corrects the gauge; the projection stays opencode-only. The overview's `MONTH`
total stays opencode's measured spend. The payload carries both figures:
`measuredUSD` and `reported.gapUSD`.

### The first 48 hours: why a young month reports no pace

`pace` is **null** for the first `PACE_MIN_ELAPSED_SECONDS` (48 h) of every
month, and that is a correctness gate rather than a stylistic one.

`computePace` projects a measured rate across the whole remaining window, and
this window runs to 744 hours. Early in a month the rate is measured over a
slice with no night in it, so the lever arm is enormous. Measured, on a $400
budget:

| When | Spend | Rendered verdict |
|---|---|---|
| 00:00:40 on the 1st | $10 | `running out · empty in 26m — ~31d 0h short of the reset` |
| 09:00 on the 1st | $30 | `running out · empty in 4d 15h — ~26d 1h short of the reset` |
| End of day 2 | $60 | `running out · empty in 11d 2h — ~17d 23h short of the reset` |

$30 on day 1 of a $400 month is 7.5% of the allowance on 3.2% of the month —
comfortably on pace — under a red `running out` pill. `MIN_RECENT_SECONDS`
(15 min) cannot carry this: it was calibrated against a 5-hour window, where it
is 5% of the span; against a month it is 0.03%. The whole-window average is no
safer, since it has the same lever arm and would otherwise stand in.

Two days is the shortest span that puts whole day/night cycles on both sides of
the ratio. It is the same 48 hours as `PROJECTION_AGE_ESCAPE_HOURS`, which
exists for the neighbouring problem.

**What is not withheld:** the gauge, the spend line and the even-burn tick.
Those are positions rather than forecasts and are exactly right on day one —
which is why `elapsedFraction` is a top-level field and not a member of `pace`.

### What the card deliberately does not carry

- **No hour-by-hour projection.** `project()`'s persistence chain and the band
  around it were fitted and backtested on Claude's weekly window
  (`test/projection.test.ts`). Nothing has measured their landing error over a
  month of another provider's spend, so `pace.projection` is always `null` here
  and `paceNotes` prints its straight-line rate lines. A clock-time
  `empty ~tomorrow 09:12` off an unbacktested model is precision this card must
  not claim.
- **No `estimated` badge.** That badge means "the budget was back-derived from a
  meter this dashboard cannot read", which is the Fable gauge's situation. Here
  the budget comes from an invoice and the *spend* is the modelled half.
- **No calibration.** Nothing fits `opencodeMonthlyBudgetUSD`. Set it to the
  allowance the seat carries, and do not bend it to make a gauge agree with
  something.

### The burn slice is a week, not a fraction of the window

The Claude windows measure their pacing rate over a *fraction* of the window
rather than the whole of it, but not one fixed ratio:
`RECENT_BURN_FIVE_HOUR_SECONDS` is 1 h of 5 (a fifth) and
`RECENT_BURN_WEEKLY_SECONDS` is 24 h of 7 d (a seventh), both in
`src/limits.ts`.

A fifth to a seventh of a month is four to six days, and that range is wrong
here: opencode use on this corpus is bursty at a weekly scale, not a daily one —
12 active days across the five weeks to 2026-09-08, with a seven-day gap inside
it. Measured on 2026-09-08, a four-day slice reaching back into that gap saw
**$9.92** of spend against the seven-day slice's **$36.87** — $0.103/h against
$0.219/h. It halves the measured rate by reaching into a week the reader did not
work, and a gap one day longer zeroes it outright.

`RECENT_BURN_MONTHLY_SECONDS` is therefore a full week
(`src/opencode-budget.ts`), the shortest slice that spans one of those cycles. At
7 d of a 30-day month that is between a quarter and a fifth of the window —
wider than either Claude ratio, which is the point rather than an oversight.

## Out-of-band resets (declared from the card, or `weeklyWindowStartISO`)

Anthropic sometimes resets the account's usage counters **mid-window** — the
percentages drop back toward 0 while `seven_day.resets_at` stays put. The weekly
window start is normally derived as `resets_at − 7d`, which now predates the
reset, so the dashboard keeps counting spend Anthropic has discarded and every
weekly figure (the all-models total, its estimate, and the Fable gauge) reads
high — potentially by a lot.

The tell is a percentage that went **down** under an unchanged `resets_at`, which
is otherwise impossible: within a window the meters only climb. The gauge record
(`src/weeklygauge.ts`) already treats that drop as a reset — it opens a fresh
run based at the last pre-drop capture — when the drop is reset-sized
(`isCounterReset`: at least 10 points, or down to half or less by at least 3).
Smaller drops, and drops under an older or equal capture, are skipped as stale
readings; a real reset smaller than that gets no suggestion and must be
declared by hand (`POST /api/limits/reset` with an explicit `at`). A run
that does open is read back by `src/weeklyreset.ts` as a **suggestion**: the *Weekly · all models* card shows `counter dropped
58% → 1% 2h ago — a mid-window reset?` with a **Mark reset** button. Confirm
against Desktop, click, and the reset is **declared**: appended to
`data/weekly-reset.json` (`{ "resets": [{ "at", "declaredAt", "resetsAt" }] }`)
and applied on the next request, no restart. `POST /api/limits/reset` is the
same action for scripts — an empty body declares the suggested instant, `{ "at":
"<ISO, with a zone>" }` an explicit one after the derived window start (see [the
JSON API](./api.md)). The button sends the instant it showed, not an empty
body, so a second drop landing between render and click cannot be confirmed
under the first one's wording. The most recently *declared* entry binds, so a
correction is simply a newer declaration of the right instant. The instant declared is the run's `spendBasis` — the last
capture before the drop — because that is what the record already measures the
post-reset spend from, so declaring it makes the record's pairs and the window's
spend agree on one origin.

The declared instant and the config's `weeklyWindowStartISO` are ONE clamp
(`effectiveWindowStartISO`: whichever is later binds), read by every weekly
figure — the all-models total and estimate, the Fable gauge, the calibration
window, the gauge record's tick, the hourly warm-up, the by-model series — so
nothing downstream learns a second mechanism. Two consequences of the key
moving: the gauge record's drop-run is found by its `spendBasis` as well as its
`windowStart` (`latestRun`), so the tick keeps appending to it rather than
opening a duplicate; and the window's **calibration points are not** — they are
keyed by window start alone (±6 h, `findWeek`), and their `spentUSD` was
measured from the old start, so a declaration more than six hours into the
window starts a fresh calibration window (`fable.calibration` null, estimate on
the config budget) until the first post-reset Desktop reading — while a reset
inside those six hours keeps matching the old points, old basis and all. The
config form is still there for a hand-set instant:

```json
{ "weeklyWindowStartISO": "2026-07-15T14:40:00Z" }
```

Either form only ever moves the start **later** (`max(derived, override)`), so
it can never widen the window and **self-expires**: once the next real rollover
carries `resets_at − 7d` past it, it's a no-op (the file entry is kept as
history; the config line can be deleted). `/api/limits` reports
`fable.windowStartOverridden` while it's actually clamping, and
`weeklyReset.declared` / `weeklyReset.suggested` say what is declared for this
window and what the record has seen that nobody has confirmed.

**The declared reset also steers the snapshot selector** (`bestSnapshotFor`
step 3b, `src/ratelimits.ts`). After a reset the advancement ordering — a higher
percentage within the same `resets_at` is the newer reading — is backwards for a
while: the highest weekly figure on disk is the *pre-reset* one, and the host
holding it is not necessarily OLD. Measured 2026-09-05: an idle macpro session
kept re-rendering the pre-reset 48% with a fresh `ts` and no `five_hour` for
eleven hours after the drop, and beat the mini's live 10% on advancement — so the
card read 48%, and the gauge record's post-reset run took a 48 as its ninth
point. With a reset in hand the selector applies the same filter shape as its
provenance step: if any candidate's five-hour window provably **opened after**
the reset (`resets_at − 5h − 15min ≥ reset`, the grace absorbing the 5/10-minute
grid `resets_at` is rounded onto), candidates that cannot prove it are dropped;
with no proof in the pool nothing is dropped. **A payload with no window to
read — no `five_hour`, and no carried `five_hour_last` (below) — can never
prove**, so while a peer proves it loses — for as long as the declared reset
sits inside the window, which is the rest of it. That cost is
taken on one measured fact and one inference. Measured: both fossils on record
(2026-09-01's 82 % — the blob is in `frozen-ratelimit-blobs.md` — and
2026-09-05's 48 %, read off the macpro's live file that morning: `ts`
1788592312, no `five_hour`, `seven_day` 48 % against the 09-08 reset) were idle
sessions re-rendering a cached reading with no `five_hour`. Inferred: that a
session which has not spoken since its five-hour window rolled has no
five-hour window to report, while an active one carries the window its last
request was made in — consistent with the macpro's file carrying one whenever
that machine is in use. The other half of that inference — an idle session
on the LIVE host reporting none — was measured on 2026-09-06: the mini's
5-hour window rolled at 05:49, and at 06:20 an idle session re-rendered with
`seven_day` 49 % and no `five_hour`. The mini's file still carried the expired
(post-reset, so proving) `five_hour` from its last real turn, but its `ts` was
past `capture-ratelimits.sh`'s 30-minute regression hatch, so the equal reading
replaced it with `five_hour: null`; step 3b then dropped the mini's 49 % for the
macpro's proven, day-old 30 %, and the card read 30 % for 80 minutes while
`/metrics`, selecting without the reset, kept graphing 0.49. Two changes. The
capture script now writes such a blob as it came and CARRIES the host's last
real window under **`five_hour_last`** when the weekly reading is the same
window at the same or a higher percentage (higher too: the limit is
account-wide, so another machine's spend moves this host's number without a
turn here); a lower reading (a possible counter-reset drop that window
predates) or a new window is written plain. Since 2026-11-01 a blob dated by
its last API turn inherits the window only when that turn provably came later:
over a file's `turned_at`, past the window's end, or from the holder itself. `producedAfter` reads
`five_hour ?? five_hour_last`, and it is the ONLY reader: the carried window
proves when this host last turned, which is not a currentness claim — step 3,
`frozenByAnchorWindow` and the five-hour card never see it (so the weekly
gauge record, gated on `frozenByAnchorWindow`, keeps ticking on the idle host's
reading, paired with a `ts` that refreshes each render — the pair that gate
was written to question, held as is), because an
expired window in `five_hour` is exactly the OLD class step 3 demotes, and
two review rounds measured both alternatives failing (refusing the blob froze
`ts` and swallowed a five_hour-less drop; carrying into `five_hour` made the
idle host lose to any peer with a running window, declared reset or not). And
`/metrics` selects under the same declared reset `/api/limits` reads. Still
open: a file that is five_hour-less already (a host's first capture, or one
written plain) loses step 3b for the rest of the window. On 2026-10-19, after a
mid-window counter reset, the live session carried a fresh five-hour window,
and the five_hour-less readings were other sessions' fossils, which the
capture script refuses. Since 2026-11-01, active sessions report no `five_hour`
at all: the newest API turn decides instead, and the 5-hour card says the
window is unreported (see `frozen-ratelimit-blobs.md`). A
24 h bound was tried instead and refuted by execution:
nothing reaps the fossil and its `ts` refreshes while idle, so at the bound the
card jumped back to the pre-reset percentage, the gauge tick ingested it and
the next live reading opened a second false drop-run. The reset instant the
selector reads is the *effective* clamp — the config `weeklyWindowStartISO` or
the declared reset, whichever is later. This is also why the reset is declared
rather than auto-applied from the drop: the selector, the record and the
window all move on it together, and a false drop (a selector flip onto a
fossil — the 2026-09-01 shape) would move all three.

> **Don't fix a post-reset gauge by bending the calibration.** Recalibrating
> `fableWeeklyBudgetUSD` off a post-reset Desktop reading absorbs a *windowing*
> artifact into a *constant* that outlives the window — it looks right today and
> is badly wrong from the next rollover on. Same for `fableWeeklyOffsetUSD`,
> which superficially appears to work: it models the origin of the `$`/`%` line,
> not a counter reset. If the budget was calibrated correctly before the reset,
> it is still correct after it — only the window moved. (Measured 2026-09-05:
> with no point yet in the window the calibration route refuses a reading under
> 10 %, so that path failed closed; with an earlier point in the same window a
> low post-reset reading IS accepted and bends the fit — declare the reset
> first.)

### Fable-only resets (`data/fable-reset.json`)

Anthropic can also restart the **Fable meter alone**. On 2026-11-16 it did:
Desktop's Fable bar went to 0 and the all-models counter fell 99 % → 61 % as
Fable's ~43 % share of the week left it. The record sees that fall as an
ordinary drop and the weekly card offers **Mark reset**, which is the wrong
reading: the all-models window did not restart, and declaring it would
re-base every all-models figure at the wrong instant.

The suggestion line therefore carries a second button, **Fable reset**. It
sends `POST /api/limits/reset` with `"scope": "fable"` and the same instant.
That appends to its own file, `data/fable-reset.json`, which has the same
schema as the weekly one but is never read as a weekly clamp. The reset then
narrows **only** the Fable gauge's window (`fableWindowFor`, `src/limits.ts`):
Fable spend, the share line (whose denominator narrows with it), the pace span
and recent burn, the projection's start, the calibration window (a new reading
is measured from, and keyed by, the Fable start), and the Fable card's curve
(`whenChart`'s `fromMs` zeroes the buckets that end before it and starts the
even-burn line there). The all-models window, the selector and the gauge
record do not move. The button appears only on a payload that
carries `weeklyReset.fableDeclared`: a cached `app.js` talking to an older
server, which ignores `scope`, would otherwise declare an all-models reset.

Three consequences match the weekly declaration's. The calibration window is
re-keyed, so a fit already recorded for the week stops applying, and the first
reading after the reset must be 10 % or more. The ±6 h `findWeek` tolerance
means a Fable reset within six hours of the weekly start keeps the weekly
points. And once a Fable reset retires the suggestion, reversing that choice
takes a hand `POST` with an explicit `at`. The offset still applies in the
narrowed window, since it models where our `$` starts against a fresh meter.
So never combine a Fable reset with a hand-raised `fableWeeklyOffsetUSD` used as
a stand-in for one: the offset is subtracted from post-reset spend, so the gauge
reads 0 % until that spend passes it and low after.

A Fable reset at or after the suggested drop also retires that suggestion,
because it explains the drop. That same test (the record's drop-opened run has
its `spendBasis` at or before the declared instant) is the one thing that
changes an all-models figure: the route passes it to `buildLimits` as
`fableResetConfirmed`, and the weekly card's estimate (`costBudgetUSD`, the
projection's `usdPerPct`, `tokenBudget`, `tokenRemaining`) is then
back-extrapolated from total spend minus Fable's `[weekly start, Fable reset)`
spend and tokens, which the counter no longer counts. Every figure computed
from that estimate's dollars or tokens moves with it: the remaining budget, the
`pace` block's dollar and token allowances and every percentage it derives from
measured spend (with the `status` that reads them), the projection, the desktop
panel's figures that read those, and the chart overlay below. Figures computed
from percentages and time alone, such as `allowancePctPerHour`, do not. The projection's rate
keeps total spend: it divides by running hours counted from the weekly start,
and the reduced figure there under-predicts the landing. Replayed on the
production DB for 11-16 18:00Z (63 %), the estimate moved $4,203 → $2,518
(`usdPerPct` 42.0 → 25.2, close to the following week's 25.8) and the landing
69.8 % → 74.4 %. A Fable reset with no recorded drop it explains leaves every
all-models figure on total spend, and so does one whose shown reading cannot be
proved newer than the declared Fable instant (`readingAfter`: its `turned_at`,
or its own five-hour window opening after it — not the `five_hour_last` the
capture script carries beside a higher re-render, which assumes a counter that
never drops within a window). An idle host's fossil that wins on
advancement still counts the Fable spend, and discounting it again counted that
spend out twice (replayed at 11-16 18:00Z with a 99 % fossil: $1,602 instead of
$2,675). A remainder that is not positive gives no estimate rather than a "~$0"
budget. The payload ships what it discounted as `sevenDay.fableDiscard`, and the
chart overlay drops its curve by that amount at the Fable instant so its end
still reads the gauge (see `weekSegments`). Like the weekly clamp it only narrows, so it
lapses once a rollover carries the weekly start past it, and nothing needs
reverting next week. A Fable instant at or before the effective weekly start
(say a later all-models reset already covers it) is refused with `409` rather
than recorded as a no-op. With no drop on offer, declare one by hand:
`curl -X POST localhost:8787/api/limits/reset -d '{"at":"<ISO>","scope":"fable"}'`.


## The per-week gauge record (`data/weekly-gauge.json`)

The weekly budget is back-extrapolated as `spend ÷ used%`. Every past week's
**spend** is in the DB; every past week's **used %** was never written down —
`data/ratelimits/<host>.json` is overwritten in place, so a week's percentages
vanish at its rollover and its budget becomes unrecoverable. One equation, one
unknown. That is why a multi-week view can only price old weeks with the
*current* week's estimate, which drifts with the model mix.

So the serve tick records the pairs as they happen (`src/weeklygauge.ts`),
appending to a per-week file that is only ever added to:

```json
{ "weeks": [ { "windowStart": "2026-08-04T10:00:00.000Z",
               "resetsAt":    "2026-08-11T10:00:00.000Z",
               "spendBasis":  "2026-08-04T10:00:00.000Z",
               "points": [ { "at": "2026-08-09T08:35:51.000Z",
                             "pct": 81, "spentUSD": 2854.063888 } ] } ] }
```

* **One point per distinct percentage, not per capture.** The gauge reports
  whole percent, so a week holds at most 101 readings against the ~10 000 ticks
  that see it. What the repeats would add is the spend at which a step *ended*,
  and the next step's entry already pins that to within a tick.
* **`spentUSD` is measured from the entry's `spendBasis` to the point's `at`** —
  the capture instant, not "now", so both halves of the pair describe the same
  moment. A reading whose capture is *older* than the last recorded one is
  skipped: the selector orders payloads by advancement and never by capture
  ts, so with two hosts a higher percentage can arrive stamped earlier, and
  recording it would pair a bigger `pct` with a smaller `spentUSD`. The next
  tick that is both higher and fresher lands normally.
* **The gauge's gates, plus one**: no seven-day window, an expired one, or a
  frozen blob records nothing, so the file cannot hold a percentage
  `/api/limits` would have refused to show. The gate is `frozenByAnchorWindow` —
  judge the payload by its `five_hour`, or by its `seven_day` when it carries
  none — which is the rule the record has always applied, **held deliberately
  unchanged** while selection moved to per window. The badge's `stale` flag is
  held at the same rule, for the same reason.

  Holding it is the point. The record stores a pair the display never forms — a
  percentage against the spend measured to the capture ts — so its gate wants to
  know whether those two halves describe one moment, which is a harder question
  than "which payload should the card show". Three rules were tried for it in
  one sitting and each was refuted by a boundary case rather than by a design
  argument, so the question was split out rather than patched a fourth time.

  What per-window selection still buys the record is a better-chosen snapshot to
  apply that rule to. In the 2026-09-01 shape the record is now handed the
  mini's true 95% and refuses it (its `five_hour` has expired), where before it
  was handed macpro's 82% fossil and **recorded** it — and the gauge reads a drop
  as a mid-window counter reset, which is where the six phantom resets in 24
  hours came from. A skipped reading costs one step; a recorded fossil costs the
  week. It does record **0% and 1%** points,
  which the gauge's own estimate refuses — they are real data, and the spend at
  which a week first crossed 1% bounds the budget from below. But a consumer
  deriving `spend ÷ pct` from one carries the same `1 / pct` error the
  [first-day rule](#the-first-day-why-a-young-weekly-curve-waits-for-10-) and
  `MIN_SINGLE_POINT_FIT_PCT` exist for, and needs the same floor.
* **A file, not a table.** `data/usage.db` is derived — the repo reconstructs it
  from the JSONL — and these percentages are the one datum no rebuild can
  reproduce, so they live next to `fable-calibration.json` rather than in
  storage a re-ingest takes with it. `make backup` copies both alongside the DB
  snapshot under the same timestamp (and exits non-zero if it could not).

### An entry is a run, not a calendar week

Readings within an entry increase monotonically. A percentage that *drops*
under an unchanged window start is not a bad reading — it is an
[out-of-band counter reset](#out-of-band-resets-declared-from-the-card-or-weeklywindowstartiso), the one
thing that can lower a live gauge — so it **opens a second entry** instead of
being refused. Refusing would end the record for the rest of that week,
silently, in exactly the situation worth recording.

That second entry is where `spendBasis` earns its place. The reset restarts
Anthropic's counter while `resets_at` — and so our derived `windowStart` — stays
put, which makes spend-since-`windowStart` measure a quantity the new
percentages are no longer about: on the production record, pairing them implied
a **$71 403** weekly budget against a real ~$3 518. So a run opened by a reset is
based at the **previous run's last capture** instead. The reset happened
somewhere between that instant and this one, which the one-minute tick bounds to
about a minute of spend.

**`spendBasis !== windowStart` therefore marks a run that began at a counter
reset**, and a consumer must always divide by the run's own basis rather than
assume the window start. It must also not assume one entry per week, nor a
unique `resetsAt`: the full workflow — reset, then the operator setting
`weeklyWindowStartISO` — leaves three entries, two of which share a `resetsAt`
and the first two of which share a `windowStart`.

### Durability

The record is loaded once at startup and kept in memory as a *cache* — enough to
answer "is this reading new?" without touching the disk on the ~99% of ticks
where it is not — but **the file is re-read before every append**, and the point
merged into what is actually on disk. This process is not necessarily the only
writer: a hand-started `bun run` beside the launchd job, an operator restoring a
copy, a hand-edit. Serialising a stale in-memory record over any of those would
delete history nothing can rebuild. The cache adopts the merged result only
*after* a successful write, so a failed one is retried on the next tick rather
than silently skipping a percentage step the gauge only ever passes once.

A file that **does not parse** (truncated write, bad hand-edit) is moved aside to
`weekly-gauge.json.corrupt-<epoch>` before the record starts over, so the bytes
survive for a hand-repair and the loss shows up in a directory listing. A file
that **cannot be read at all** — EACCES, EIO — is left exactly where it is and
the tick is skipped: an I/O blip says nothing about the contents, and renaming an
intact record out from under its own filename would turn it into an operator
chore.

The multi-week sawtooth it was built for still needs two weeks of it recorded
before there is anything honest to draw. It has one reader in the meantime.

### The one-decimal weekly reading (`usedPercentageFine`)

`Weekly · all models` prints its gauge to one decimal — `94.3% used` — where the
record can supply one. The digit is **derived, not reported**: Anthropic
publishes this percentage as a whole number and there is no finer figure to
un-round (see [The first day](#the-first-day-why-a-young-weekly-curve-waits-for-10-)).

**Why the card's own estimate cannot supply it.** The obvious source is the
`≈ $5,001.67 · 7.9B tok left of ~$5,103.75 (est.)` line, and it is circular:
`estimateLimit` *defines* that budget as `spent ÷ (usedPct/100)`, so dividing
spend back into it returns the reported integer at any precision you like.
Measured on the production payload of 2026-08-11, $102.08 spent against a
$5 103.75 estimated budget is **2.0000 %**, and the gauge read 2.

So the extra digit needs a `$ per percentage point` that does **not** move with
the current integer — which is exactly what this file records: the measured
spend at the instant each 1 % step was first reported. Anchored at the last such
step,

```
pct = anchor.pct + (spend_now − anchor.spentUSD) ÷ (anchor.spentUSD / anchor.pct)
```

reading exactly the reported integer at the tick and climbing with real spend
after it. Spend is measured from the run's own `spendBasis`, so a run opened by a
mid-window counter reset interpolates against post-reset spend like everything
else in that run.

**What it is worth.** Replaying the 2026-08-04 window's 19 real ticks (81 % →
99 %) through *this* estimator — not a fit, the shipped anchor rule — and
carrying each reading to the spend at which the next step was actually reported:
**mean |error| 0.200 pp, worst 0.600 pp**, and the reading is in the step's upper
half **17 times out of 18**. So the tenths digit carries signal — but it is an
estimate worth a few tenths, not ±0.05, and **two decimals would be fabricated**.
One is the ceiling.

(An earlier draft of this section quoted mean 0.31 / worst 0.88. Those came from
an OLS fit of pct on spend across all 19 points, which is a *different*
estimator from the one that ships — a distinction worth keeping, because the
numbers are the thing a future tuning pass will be defended against.)

**Where it saturates.** `$/pp` is the anchor's *cumulative* average, so inside a
step that burns faster than the week's average the reading reaches the ceiling
early and stays there. Measured over the same run: the card reads exactly
`reported + 0.9` for **18.3 % of the run's spend**, and in the largest step
(96 → 97, $58.30) for **half the step**. During those stretches the digit is
saying "near the next step" and nothing finer — correct, but not precise, and
that is the honest cost of the clamp.

Six properties keep it from ever contradicting the number it refines:

* **A floor of 10 %** — literally `PROJECTION_MIN_USED_PCT`, shared rather than
  copied, because it is the same fact: both quantities divide by the reported
  integer, and below 10 that rounding is worth more than the digit it would be
  spent on. Under the floor, and before the week's first recorded step, the card
  shows the integer exactly as it always has.
* **Clamped into `[reported, reported + 0.9]`.** The record is written by the
  ingest tick and the snapshot is read per request, so either can be a step ahead
  of the other; the clamp makes the decimal a refinement in both directions
  rather than a second opinion.
* **Withheld entirely at a reported 100.** A full gauge has no next step to
  interpolate toward. Clamping instead would print `100.0 %` as a constant for
  the rest of the week — the same fabricated reading the next bullet exists to
  refuse — and `reported + 0.9` would be `100.9 %`, a share of a bounded
  allowance larger than the allowance.
* **Refused rather than clamped when the anchor is more than one step stale**
  (`FINE_PCT_MAX_ANCHOR_LAG`). This is the **recorder gap**: the anchor is the
  highest step at or below the reported integer *however far below*, so a tick
  loop that is down from 2 % to 10 % anchors on a cheap early point — the open
  week really does hold `(1, $23.15)` — and extrapolates to ~15 against a
  reported 10. Clamped, that prints a hard `10.9`, and then `11.9`, `12.9`… for
  the whole gap. Refused before spend is even measured, since nothing can rescue
  it. Cheap in practice: the deployed recorder ticks every 60 s
  (`--interval 1`), neither recorded week is missing a step inside its recorded band, and the
  fastest real step took 19 minutes — so a lag of 2 needs ~40 minutes of
  recorder downtime and self-heals on the next tick.
* **Refused when the raw figure overshoots by more than 3 pp**
  (`FINE_PCT_MAX_DISAGREEMENT`) — the second failure, which distance cannot see:
  `anchor.spentUSD` is frozen at record time while `spentNow` is measured live,
  so a re-pricing or back-fill moves one half of the pair and not the other (a
  5 % `pricing.ts` uplift is ~$150 across a full week's anchor, ~4 pp of gauge).
  Note this one is **not** slack everywhere: `$/pp` is a cumulative average and
  is much less stable near the floor, so a week that starts light and then opens
  a heavy campaign can trip it in the 10–25 % band and fall back to the integer.
  That is the intended degradation — the withheld reading would have been a
  clamped `reported + 0.9` anyway.
* **The amber/red ramp still reads the integer**, so a card cannot change color a
  tenth of a percent before or after the gauge says so.

It rides on `snapshot.sevenDay.usedPercentageFine` (`null` on every other window
— the 5-hour gauge steps every ~15 minutes anyway, and the Fable gauge's budget
never passes through the status line). `src/limits.ts` cannot import the
interpolator, because `weeklygauge.ts` already imports `weeklyWindowFor` from it;
`buildLimits` takes it as an injected callback and `routes.ts` supplies it.
