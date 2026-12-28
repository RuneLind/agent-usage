// The rate-limit and calibration layer: everything the dashboard knows about
// Anthropic's 5-hour and weekly windows, the Fable-5 gauge fitted against them,
// and the window vocabulary (`?window=…`) the recent/series/concurrency routes
// share with them.
//
// Lifted out of `server.ts` whole. Nothing here touches a `Request` or a
// `Response` — the routes in `routes.ts` are the only callers, and they hand in
// the store, the snapshot dirs and the clock. Keeping the arithmetic on this
// side of that line is what lets a limits question be answered (and tested)
// without a socket.

import {
  bestSnapshotFor,
  bestSnapshots,
  frozenByAnchorWindow,
  readingAfter,
  readSnapshotsFrom,
  type RateWindow,
  type RateLimitSnapshot,
  type WindowSnapshots,
} from "./ratelimits";
import type { SqliteStore } from "./store";
import type { RateLimitGaugeInput } from "./metrics";
import { computePace, MIN_RECENT_SECONDS, type RecentUsageSlice } from "./pace";
import {
  band,
  darkHours,
  darkRanges,
  hourProfile,
  localDaysBefore,
  PROFILE_DAYS,
  project,
  type HourlyCost,
  type ProjectionContext,
  type Projection,
} from "./projection";
import { REMOTE_SIGNAL_LAG_MS } from "./livestate";
import { findWeek, type CalibrationHistory } from "./calibrate";
import { clampInt } from "./http";
import { monthStartInstant } from "./format";
import { DEFAULT_PROVIDER, hasClaudeQuota, type QuotaProvider } from "./providers";

/** Where `capture-ratelimits.sh` drops per-host snapshot files, by default. */
export const DEFAULT_RATELIMITS_DIR = "data/ratelimits";
/** Where GUI Fable calibrations persist, by default (see `calibrate.ts`). */
export const DEFAULT_CALIBRATION_PATH = "data/fable-calibration.json";
/** Where the seven-day gauge record accumulates (see `weeklygauge.ts`). */
export const DEFAULT_WEEKLY_GAUGE_PATH = "data/weekly-gauge.json";
/**
 * Subdir of a synced remote tree where that machine's rate-limit snapshot lands.
 * Push-only machines (e.g. the MDM-managed Mac Pro) can't be served from, so
 * they point `capture-ratelimits.sh` at `~/.claude/projects/<this subdir>`; the
 * existing transcript rsync carries it into `data/remote/<host>/<this subdir>`,
 * and the dashboard folds it into the per-window selection pool. See the wiring notes
 * in `scripts/capture-ratelimits.sh`.
 */
export const SYNCED_RATELIMITS_SUBDIR = ".claude-usage-ratelimits";
/**
 * The prefix every Fable model id carries, dated variants included. Spelled
 * once and used two ways — the SQL LIKE below and (as its own string literal,
 * pinned against this one by `test/webclient.test.ts`) the Fable card's
 * `modelFilter` — so an exact-id compare can never creep into one of them and
 * silently miss `claude-fable-5-20260812`.
 */
export const FABLE_MODEL_PREFIX = "claude-fable";
/** SQL LIKE pattern matching every Fable model id (dated variants included). */
export const FABLE_MODEL_LIKE = `${FABLE_MODEL_PREFIX}%`;
export const SEVEN_DAY_SECONDS = 7 * 24 * 3600;
export const FIVE_HOUR_SECONDS = 5 * 3600;
/**
 * The reported `sevenDay.usedPercentage` at or above which the weekly window
 * carries an hour-by-hour projection. A gate on the GAUGE, not on the model —
 * and only half the gate: `PROJECTION_AGE_ESCAPE_HOURS` below is the other way
 * in, and either one on its own is enough.
 *
 * WHY A GATE AT ALL. `usedPercentage` arrives from the status line quantised to
 * whole percent, and the projection's `usdPerPct` is `costBudgetUSD / 100` =
 * `spentUSD / usedPct` — so the reported integer is a DIVISOR, and its rounding
 * scales everything derived from it, bounded by `1 / usedPct`. Replaying the
 * checked-in fixture (`test/fixtures/projection-hourly.ts`, three weeks, every
 * hour, the percentage re-quantised the way the status line would report it)
 * puts numbers on both halves:
 *
 *   * the $/pp error is median 9.6% and up to 57.5% in the first 24 h, 3.0% at
 *     24-48 h, 1.0% after 48 h;
 *   * the part of the projected LANDING that is that rounding rather than the
 *     model — |landing(quantised) − landing(true budget and true percentage)| —
 *     is a median 14.3 pp and up to 38.4 pp at a reported 1%, and falls to
 *     3.9 pp median / 5.3 pp max only once the gauge reads 10%. That is also
 *     where the `1 / usedPct` bound lands, so the constant is the measurement
 *     and the arithmetic agreeing rather than a fitted number.
 *
 * WHAT THE GATE BUYS — and it is LESS than "the printed numbers stay right",
 * which is what an earlier draft of this comment claimed. The straight line the
 * card falls back to is scaled by the SAME divisor: `pace.recentPctPerHour` is
 * `recentUSDPerHour / budgetUSD` and `budgetUSD` is `spentUSD / usedPct`, so
 * `projectedEndPercentage = usedPct + rate × hours-left` scales LINEARLY with
 * the reported integer — one rounding step doubles it. Measured on a copy of the
 * production corpus at a 30 h-old window, everything but the gauge held fixed:
 * a reported 1% lands the straight line at 6.56%, a reported 2% at 13.12%, a
 * reported 3% at 19.68% (and the whole-window-average line moves with it,
 * 5.60 → 11.20%). Below this gate the card is therefore NOT accurate; it is
 * merely no more wrong than it has been since long before the projection
 * existed. What the gate removes is the NEW artifact: a detailed hour-by-hour
 * curve carrying a clock-time verdict ("empty ~tomorrow 09:12"), which reads as
 * high-confidence precisely where the divisor behind it is least trustworthy.
 * The pre-existing straight line keeps its pre-existing error, stated as such.
 *
 * WHAT IT COSTS — and this used to be more. The weekly chart's night shading
 * rides in the same block (`Projection.dark`), so a gated window lost the
 * shading too, on the two charts that read THIS window's projection: the weekly
 * burn-up and the overview's by-model series. (Not the Fable card, whose own
 * projection is ungated and carries its own copy — measured on `main` in the
 * gated state, it kept every night.) Quantisation-INDEPENDENT collateral either
 * way — an instant is dark or not regardless of what the gauge rounded to —
 * paid only because it shipped inside the projection. `buildLimits` now serves
 * the same ranges top-level as `quietHours`, outside this gate entirely, and
 * the charts prefer that field — so what the gate costs today is the curve, the
 * band and the clock verdict, which is what it was always arguing about.
 *
 * NOT applied to the Fable gauge, whose `usdPerPct` is `(budgetUSD −
 * offsetUSD) / 100` from a configured or calibrated budget and never passes
 * through the status line — so a fresh week can show the Fable curve while this
 * one waits. `calibrate.ts` carries `MIN_SINGLE_POINT_FIT_PCT`, the matching
 * floor for the one place THAT budget divides by a whole-percent reading.
 *
 * Why not carry the previous window's settled budget through the gap instead —
 * the rejected alternative — is argued in `docs/rate-limits.md`; the short of it
 * is that the budget is not what is broken in the first day (with the gauge
 * taken out entirely the model's own landing error is still a median 19.3 pp
 * over the same instants).
 */
export const PROJECTION_MIN_USED_PCT = 10;
/**
 * The window age at or past which the weekly projection is drawn WHATEVER the
 * gauge reads — the escape hatch out of `PROJECTION_MIN_USED_PCT`.
 *
 * Without it the gate is a percent test and nothing else, so a genuinely quiet
 * week — one heading for 8% — would never clear it at all: no curve for its
 * entire seven days, on the weeks where the answer is least alarming and the
 * model is under no strain to produce it.
 *
 * That case is now HALF the argument it was written with. The other half — "and,
 * worse, no night shading for the whole week" — went away when `quietHours` left
 * this block (see above), and the escape is kept on the curve alone rather than
 * retuned: 48 h is where the fixture says quantisation stops dominating, which
 * is a fact about the divisor and not about what the payload happens to bundle.
 *
 * 48 h is read off the SAME fixture replay as the floor, whose $/pp error table
 * is bucketed by window AGE rather than by gauge reading: median 9.6% / max
 * 57.5% in the first 24 h, 3.0% / 8.4% at 24-48 h, then 1.0% / 3.5% past 48 h.
 * Past that age the quantisation has stopped being the dominant term regardless
 * of what the gauge says, which is exactly the condition the floor was standing
 * in for — so age alone is a sufficient ticket, and the two conditions are OR'd.
 *
 * Measured against the window start the curve is actually built over
 * (`windowStartMs`), not against `resetsAt − 7d`: an out-of-band
 * `weeklyWindowStartISO` clamp narrows the accounting window, and the spend the
 * projection reads starts there, so that is how old its evidence really is.
 */
export const PROJECTION_AGE_ESCAPE_HOURS = 48;
/** A snapshot older than this has no active session refreshing it (=> stale). */
export const STALE_SNAPSHOT_SECONDS = 15 * 60;
/**
 * How far back the pacing burn rate is measured, per window (see `pace.ts`).
 * The 5-hour gauge answers "am I about to run out of THIS session", so it reads
 * the last hour; a week-long window projected from one hour of work would swing
 * absurdly, so the weekly gauges read a full day — which correctly averages in
 * the hours you weren't working.
 */
const RECENT_BURN_FIVE_HOUR_SECONDS = 3600;
const RECENT_BURN_WEEKLY_SECONDS = 24 * 3600;
// Upper bound for the `window` query param (minutes): 365 days. Used by
// `resolveWindow` so a bogus/huge value clamps to the same ceiling the
// overview's "1y" toggle actually requests.
const WINDOW_MAX_MINUTES = 525_600;

/** The `fivehour` token's fallback span, in minutes — a rolling 5 hours. */
const FIVE_HOUR_MINUTES = FIVE_HOUR_SECONDS / 60;

/** A plain rolling window of `minutes`, labelled with its own minutes count. */
function rollingWindow(now: Date, minutes: number): ResolvedWindow {
  return {
    sinceIso: new Date(now.getTime() - minutes * 60_000).toISOString(),
    label: String(minutes),
  };
}

/** A resolved `?window=` — the span's start, and the label to echo back. */
export interface ResolvedWindow {
  sinceIso: string;
  label: string;
  /**
   * WHERE THE BUCKET GRID'S COLUMN ZERO SITS, for the two routes that draw one
   * (`/api/recent-series`, `/api/concurrency`) — absent means "the unix epoch",
   * which is what both grids have always floored from.
   *
   * ABSENT ON EVERY WINDOW BUT ONE, and that is deliberate rather than
   * incremental: a rolling span starts at `now − minutes` and a Claude reset
   * starts wherever the status line says, so neither has a meaningful origin of
   * its own, and floors from the epoch instead — which is what keeps a saved URL
   * and a Grafana panel answering with the columns they had. Only a window read
   * off the CALENDAR does: opencode's `weekly` is local midnight on the 1st, its
   * span passes 7 days and therefore lands on the 1440-minute rung, and 1440
   * minutes floored from the epoch is UTC midnight — up to 23 hours before the
   * window in a zone that is not UTC. Measured on this machine (CEST):
   * `sinceIso` 2026-07-31T22:00Z, first column 2026-07-31T00:00Z, under a
   * caption reading "Since the 1st of the month". Not merely a label: replaying
   * the grid over real May rows put 36 messages stamped local 2026-05-01 in a
   * column labelled 2026-04-30.
   *
   * AN ORIGIN AND NOT A CLAMP OF THE FIRST COLUMN, which was the other candidate
   * seam. Clamping fixes the first column's label and leaves every column after
   * it two hours out — the day boundaries would still be the epoch's, so the
   * "1st of the month" column would run from 02:00 local to 02:00 local. An
   * origin moves the whole grid onto the calendar the window came from.
   */
  bucketOriginIso?: string;
}

/**
 * Whether the `fivehour` token may anchor to the snapshot's real window rather
 * than degrade to a rolling five hours. Two conditions, and both exist so the
 * series cannot claim an alignment the 5-hour card is not showing:
 *
 *   * the RAW `resets_at` is still in the future. `buildLimits`' `win()` drops
 *     a window whose reset has passed ("no ghost data"), so anchoring through
 *     `currentResetAt` here would answer `window: "fivehour"` on a request
 *     whose `/api/limits` sibling is serving `fiveHour: null`.
 *   * the snapshot is fresher than `STALE_SNAPSHOT_SECONDS` — the same
 *     threshold `/api/limits` reports as `stale`. The card renders a stale
 *     snapshot but renders it FLAGGED; a window label is a single token with
 *     nowhere to carry that flag, so it degrades instead. `currentResetAt`'s
 *     back-to-back assumption is only credible a hop or so out anyway: a
 *     five-hour window starts at the first message after the previous one
 *     expired, not on a fixed grid.
 */
function fiveHourIsLive(snap: RateLimitSnapshot | null, nowSec: number): boolean {
  if (!snap?.fiveHour) return false;
  return (
    snap.fiveHour.resetsAt > nowSec && nowSec - snap.ts <= STALE_SNAPSHOT_SECONDS
  );
}

/**
 * Resolve a `window` query param to BOTH the window start and the label to echo
 * back, shared by `/api/recent`, `/api/delegation`, `/api/recent-series` and
 * `/api/concurrency` so they speak the exact same vocabulary: a minutes count
 * (default 60, clamped to [5, 525600]) OR one of two limit tokens — `weekly`
 * (usage since the last weekly limit reset, resolved from the same snapshot the
 * "Weekly · all models" gauge uses) and `fivehour` (the same for the 5-hour
 * window). Both fall back to a rolling span of the window's own length when no
 * snapshot carries that window, and the label then says so: `fivehour` echoes
 * `"300"`, which is also exactly the minutes value a client could re-request to
 * get the same data.
 *
 * ONE function returning both, rather than a since-resolver and a
 * label-resolver: the label is a claim ABOUT the span, and two resolvers each
 * doing their own snapshot read — with the route's DB work between them — could
 * read two different snapshots and echo a label describing a window the data
 * does not come from. It also halves the snapshot reads, and it removes an
 * optional-argument trap: the label resolver's `rateLimitsDirs` was optional,
 * and omitting it silently returned `"300"` for a perfectly anchored window.
 * `now` is passed in so every endpoint shares one clock.
 */
export function resolveWindow(
  windowParam: string | null,
  now: Date,
  rateLimitsDirs: string[],
  weeklyWindowStartISO?: string,
  /**
   * WHOSE RESET `weekly` MEANS. The token is the name of a CONTROL — the
   * header's "Since reset" segment — not of a span, and the two providers do
   * not share a span: Claude's quota resets on the weekly boundary the
   * status-line snapshot reports, and the subscription behind opencode's rows
   * resets on the 1st of the month.
   *
   * `rateLimitsDirs` and `weeklyWindowStartISO` must be the SAME subscription's:
   * the caller picks both by provider (`quotaFor` in routes.ts).
   *
   * Under a provider with no Claude quota this resolves to local midnight on the 1st and
   * READS NO SNAPSHOT AT ALL. That is the point rather than an optimisation:
   * `rate_limits.seven_day` is an account-wide Claude figure, and anchoring
   * another provider's window to it would silently date a month-to-date column
   * to a Monday it has nothing to do with.
   *
   * The LABEL stays `"weekly"` either way, because it is the token a caller
   * re-requests to get the same span back and the client compares it verbatim
   * (`fiveHourSeries?.window === "fivehour"` is the same contract one window
   * over). Which reset it was is named in words on the chart caption, where
   * there is room — see `PROVIDER_RESET_PHRASE`.
   */
  provider: string = DEFAULT_PROVIDER,
): ResolvedWindow {
  const nowSec = Math.floor(now.getTime() / 1000);
  if (windowParam === "weekly") {
    if (!hasClaudeQuota(provider)) {
      // The one window with a calendar origin — see `bucketOriginIso`.
      const sinceIso = monthStartInstant(now).toISOString();
      return { sinceIso, label: "weekly", bucketOriginIso: sinceIso };
    }
    const snap = bestSnapshotFor(
      readSnapshotsFrom(rateLimitsDirs),
      nowSec,
      "sevenDay",
      weeklyWindowStartISO,
    );
    return {
      sinceIso: weeklyWindowFor(snap, nowSec, weeklyWindowStartISO).weeklyStartIso,
      label: "weekly",
    };
  }
  if (windowParam === "fivehour") {
    const snap = bestSnapshotFor(readSnapshotsFrom(rateLimitsDirs), nowSec, "fiveHour");
    return fiveHourIsLive(snap, nowSec)
      ? { sinceIso: fiveHourWindowFor(snap, nowSec).startIso, label: "fivehour" }
      : rollingWindow(now, FIVE_HOUR_MINUTES);
  }
  return rollingWindow(now, clampInt(windowParam, 60, 5, WINDOW_MAX_MINUTES));
}
/**
 * Linear back-extrapolation of a limit from measured consumption and the
 * reported "% used": if `usedPct`% of the window equals `costUsed`/`tokensUsed`
 * of our own list-price measure, then 100% ~= that divided by the fraction.
 * Returns null when the percentage is 0 (no signal to extrapolate from).
 *
 * The result is in THIS dashboard's units (list-price $ / raw tokens), NOT
 * Anthropic's internal quota unit — a self-consistent projection of headroom,
 * not a real dollar quota. Most reliable for a single model (no model-mix
 * weighting drift); blended windows like all-models are rougher.
 */
function estimateLimit(costUsed: number, tokensUsed: number, usedPct: number) {
  if (!(usedPct > 0)) return null;
  const f = usedPct / 100;
  const costBudgetUSD = costUsed / f;
  const tokenBudget = tokensUsed / f;
  return {
    costBudgetUSD,
    costRemainingUSD: Math.max(0, costBudgetUSD - costUsed),
    tokenBudget: Math.round(tokenBudget),
    tokenRemaining: Math.max(0, Math.round(tokenBudget - tokensUsed)),
  };
}

// --- The hourly cost series behind the weekly projection ---------------------
//
// `project()` (projection.ts) needs an `HourlyCost` covering FIVE weeks: the
// four local weeks before the window opened, which is what `learnTransitions`
// learns the burst chain from, plus the window itself, which seeds the chain and
// sets `ratePerRunningHour`. Measured on the 330k-row production DB, one hourly
// `GROUP BY` over that span is **493 ms** — against a `/api/limits` that is
// 16 ms today and rides in the first paint's 12-request `Promise.all` AND a 60 s
// refresh. Recomputing it per request is not an option, so the cache below is
// part of the feature rather than a tuning pass on it.
//
// It is APPEND-ONLY, because the five weeks are not one thing but two with very
// different stability:
//
//   * the PRE-WINDOW PREFIX ([windowStart − 28 local days, windowStart)) does
//     not change while the window is open UNLESS a row lands in it late (below).
//     359 ms to build, so it is built off the request path.
//   * the IN-WINDOW SPAN grows an hour at a time. A full week of it is 96-132 ms
//     of `GROUP BY`, so it is read once per hour and kept, not re-scanned.
//
// AN HOUR IS NOT SAFE TO FREEZE THE MOMENT IT ENDS. Ingest ticks every minute
// and a pushed remote's last ~2.5 min are structurally absent from this DB
// (`REMOTE_SIGNAL_LAG_MS`, and see `sessionBurnPerHour` for the same allowance
// applied to a different figure), so an hour is frozen only once it ends before
// `now − REMOTE_SIGNAL_LAG_MS`. The one or two hours inside that boundary are
// re-read live on every request — 0.8 ms, and the only way the current hour is
// ever right.
//
// AND ROWS STILL ARRIVE BEHIND THAT, INTO BOTH SPANS. The Mac Pro is a laptop:
// asleep or off the tailnet, its rows land an hour — or, over a weekend away, a
// week — after the fact, inside hours this cache believes are settled, and a
// stretch of leave is exactly how a row lands in the PREFIX of a window that is
// already open. So a span is only as good as the answer to "did `messages` move
// under it", and this cache asks that question THREE ways, cheapest first:
//
//   1. `store.takeMessagesWriteMark().oldestWriteMs` — the oldest row timestamp
//      THIS PROCESS has written since the last check. Free, exact, and it covers
//      the cases a row COUNT cannot: an upsert that rewrites an existing row's
//      tokens in place, and any future delete. Crucially it also says HOW FAR
//      BACK the write reached, which is what keeps the cache from thrashing —
//      live ingest writes rows at `now` every minute and invalidates nothing,
//      while a re-ingest or a late arrival names an old hour and drops exactly
//      the spans that contain it.
//   2. `PRAGMA data_version` (same mark) — SQLite's own flag for "another
//      CONNECTION committed". The serve job is NOT the only writer to this file:
//      `deploy/com.rune.agent-usage-sync.plist` runs `main.ts sync` in its own
//      process every 600 s, and delivering the sleeping Mac Pro's backlog is its
//      entire purpose. The whole mark costs 10-25 µs, and in the steady state
//      this number never moves.
//   3. only when (2) fired, `store.messageCountBetween` over exactly the hours
//      each span holds — because `data_version` says only THAT something
//      committed, never where. A changed count drops that span alone. THIS one
//      is not free: 3-5 ms over the window, ~11 ms over the prefix's four weeks,
//      ~14 ms for both against an endpoint that is 16 ms in production. Gating
//      it behind (2) is what keeps it off the steady-state request path, and is
//      why (2) is worth having at all.
//
// The residual gap is an OUT-OF-PROCESS in-place rewrite of a row inside an
// already-frozen hour, which (3) cannot see. That needs a transcript line for a
// message to change more than `REMOTE_SIGNAL_LAG_MS` after it was written, which
// is not a thing the ingest does: streaming rewrites land within seconds of the
// row, and everything the sync job brings from another host is an INSERT here.
// The same rewrite from THIS process is caught exactly, by (1).
//
// The counts in (3) are taken from `messageCountBetween` at build time and
// compared against `messageCountBetween` later — never against a row count
// folded out of the bucket query. Those two count over the same range but not
// necessarily the same rows: the buckets group on `unixepoch(timestamp)` and
// drop anything that expression cannot parse, while the COUNT compares the
// column lexically and keeps it. On today's corpus the two agree exactly
// (probed: 19 188 vs 19 188 over five days, and 0 of 330 428 rows have a
// timestamp `unixepoch` cannot read), but a key that can disagree with itself
// wedges the cache into rebuilding on EVERY request, silently — so it is built
// so that it cannot.
//
// Per STORE, not per module. `buildLimits` takes its store as an argument and
// `bun test` builds several servers over different temp DBs in one process; a
// module-level `Map` would serve one test's history to another whenever the two
// shared a window start. A `WeakMap` keyed on the store also means a closed
// store's series is collectable with it.

const HOUR_MS = 3_600_000;
const floorHour = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;
const isoAt = (ms: number) => new Date(ms).toISOString();

/**
 * One contiguous stretch of the hourly series: priced $ per hour, and the same
 * hours split by model.
 *
 * The per-model split rides along because `recentByModelBuckets` returns it for
 * free — the query is grouped `(hour, model)` either way — and PR 5 needs a
 * Fable-filtered rate off this exact cache rather than a second five-week scan.
 */
interface HourSpan {
  total: Map<number, number>;
  byModel: Map<number, Map<string, number>>;
}

const emptySpan = (): HourSpan => ({ total: new Map(), byModel: new Map() });

interface HourlyCacheEntry {
  /** Whose spend these spans hold — part of the entry's identity. */
  provider: QuotaProvider;
  prefixStartMs: number;
  /** `floorHour(windowStart)` — the boundary between the two spans. */
  windowHourMs: number;
  /** [prefixStartMs, windowHourMs). */
  prefix: HourSpan;
  /** `messageCountBetween` over the prefix when it was read; −1 = never built. */
  prefixCount: number;
  /** [windowHourMs, frozenThroughMs). Appended to; dropped on a late arrival. */
  inWindow: HourSpan;
  frozenThroughMs: number;
  /** `messageCountBetween` over [windowHourMs, frozenThroughMs) when last read. */
  inWindowCount: number;
  /** `PRAGMA data_version` when the two counts above were taken; −1 = never. */
  dataVersion: number;
  /**
   * The oldest instant an in-process write has reached since this entry's spans
   * were last rebuilt (`+Infinity` for none). Accumulated per ENTRY rather than
   * acted on immediately because the write mark is drained once per call and
   * shared by every window being held — the entry not being served still has to
   * remember that it was dirtied.
   */
  dirtyFromMs: number;
}

/**
 * How many windows one store keeps series for, per subscription.
 *
 * TWO, not one, and the second is pure jitter damping. The cache key floors
 * `weeklyStart` to the hour, and `weeklyStart` comes from whichever host's
 * snapshot the per-window selection currently likes best; two hosts reporting `resets_at`
 * a few minutes apart across an hour boundary make that floor alternate, and
 * with a single entry every flip is a full 412 ms cold rebuild — repeatedly,
 * for as long as the disagreement lasts. Holding the loser costs one more
 * five-week map (~840 hours) and makes a flip free. Three would buy nothing:
 * the alternation is between two adjacent hours, not a walk.
 */
const CACHED_WINDOWS = 2;

interface StoreCache {
  /** Most recently served first. */
  entries: HourlyCacheEntry[];
}

const hourlyCaches = new WeakMap<SqliteStore, StoreCache>();

/**
 * Hourly buckets over `[fromMs, untilMs]`, keeping only whole hours starting
 * below `keepBelowMs`.
 *
 * The upper bound of `recentByModelBuckets` is INCLUSIVE, so the caller names
 * the half-open boundary it actually wants separately: at a frozen edge that
 * drops the bucket exactly at `untilMs` (whose rows belong to the live tail, and
 * which would otherwise be counted twice), and for the live tail itself
 * `keepBelowMs` is infinite so a row landing exactly on `now` is kept.
 */
function readHourSpan(
  store: SqliteStore,
  provider: QuotaProvider,
  fromMs: number,
  untilMs: number,
  keepBelowMs: number,
): HourSpan {
  const span = emptySpan();
  if (!(untilMs > fromMs)) return span;
  const series = store.recentByModelBuckets(isoAt(fromMs), isoAt(untilMs), 60, undefined, provider);
  for (const b of series.buckets) {
    const startMs = Date.parse(b.start);
    if (startMs < fromMs || startMs >= keepBelowMs) continue;
    const models = new Map<string, number>();
    let total = 0;
    for (const [model, u] of Object.entries(b.models)) {
      models.set(model, u.costUSD);
      total += u.costUSD;
    }
    // Left OUT rather than stored as zero: `HourlyCost` documents a missing key
    // as "an hour that cost nothing", and a sparse map is what the learners walk.
    if (models.size === 0) continue;
    span.total.set(startMs, total);
    span.byModel.set(startMs, models);
  }
  return span;
}

function mergeSpan(into: HourSpan, from: HourSpan): void {
  for (const [k, v] of from.total) into.total.set(k, v);
  for (const [k, v] of from.byModel) into.byModel.set(k, v);
}

/** The hourly series for one window, plus the per-model split of the same hours. */
export interface WindowHourly {
  hourly: HourlyCost;
  /**
   * A COPY per call, not the cache's own maps. `ReadonlyMap` is a compile-time
   * claim and nothing else — it erases entirely at runtime, so a consumer (PR 5
   * is the first) that reached in and `set` one of these would silently rewrite
   * the cached five weeks for every later request in the process. The copy is
   * ~840 hours of 1-3 entry maps, and it disappears into the warm read it
   * protects, which measures 0.9-2.3 ms with the copying in place.
   * `Object.freeze` is not an option: it does not touch `Map.set`.
   */
  byModel: ReadonlyMap<number, ReadonlyMap<string, number>>;
}

/**
 * The five-week hourly series `project()` reads, served from the append-only
 * cache described above. Pure with respect to the numbers it returns — the same
 * `(store, windowStartMs, nowMs)` gives the same answer cached or cold; all the
 * cache changes is how much of it was just read from SQLite.
 */
export function windowHourly(
  store: SqliteStore,
  windowStartMs: number,
  nowMs: number,
  provider: QuotaProvider = DEFAULT_PROVIDER,
): WindowHourly {
  const windowHourMs = floorHour(windowStartMs);
  // EXACTLY the span the learners clamp to — `PROFILE_DAYS` local days, stepped
  // as local days rather than 672 h so a DST weekend does not shorten it.
  const prefixStartMs = floorHour(localDaysBefore(windowStartMs, PROFILE_DAYS));
  const frozenThroughMs = Math.max(
    windowHourMs,
    floorHour(nowMs - REMOTE_SIGNAL_LAG_MS),
  );

  let cache = hourlyCaches.get(store);
  if (!cache) hourlyCaches.set(store, (cache = { entries: [] }));

  // Drain this process's write log ONCE per call — it is read-and-arm (see
  // `takeMessagesWriteMark`), so it must be taken exactly once and spread over
  // every window being held, not consumed by whichever entry is being served.
  const mark = store.takeMessagesWriteMark();
  for (const e of cache.entries) {
    if (mark.oldestWriteMs < e.dirtyFromMs) e.dirtyFromMs = mark.oldestWriteMs;
  }

  let entry = cache.entries.find(
    (e) =>
      e.provider === provider &&
      e.windowHourMs === windowHourMs &&
      e.prefixStartMs === prefixStartMs,
  );
  if (!entry) {
    entry = {
      provider,
      prefixStartMs,
      windowHourMs,
      prefix: emptySpan(),
      prefixCount: -1,
      inWindow: emptySpan(),
      frozenThroughMs: windowHourMs,
      inWindowCount: 0,
      dataVersion: -1,
      dirtyFromMs: Number.POSITIVE_INFINITY,
    };
  }
  // Most-recently-served first, bounded — see `CACHED_WINDOWS`.
  // Bounded per subscription, so a tab open on one view cannot evict the other's.
  const held = [entry, ...cache.entries.filter((e) => e !== entry)];
  cache.entries = held.filter(
    (e, i) => held.slice(0, i).filter((x) => x.provider === e.provider).length < CACHED_WINDOWS,
  );

  // Another CONNECTION committed since we last looked (the `sync` job, a manual
  // `ingest`). It says nothing about where, so ask each span whether its own
  // hours still hold the same number of rows.
  if (mark.dataVersion !== entry.dataVersion) {
    if (
      entry.prefixCount >= 0 &&
      store.messageCountBetween(isoAt(prefixStartMs), isoAt(windowHourMs), provider) !==
        entry.prefixCount
    ) {
      entry.dirtyFromMs = Math.min(entry.dirtyFromMs, prefixStartMs);
    }
    if (
      entry.frozenThroughMs > windowHourMs &&
      store.messageCountBetween(isoAt(windowHourMs), isoAt(entry.frozenThroughMs), provider) !==
        entry.inWindowCount
    ) {
      entry.dirtyFromMs = Math.min(entry.dirtyFromMs, windowHourMs);
    }
    entry.dataVersion = mark.dataVersion;
  }

  if (entry.prefixCount < 0 || entry.dirtyFromMs < windowHourMs) {
    entry.prefix = readHourSpan(store, provider, prefixStartMs, windowHourMs, windowHourMs);
    // Taken from the same function the check above uses, deliberately — see the
    // header note on why the key may not be folded out of the bucket query.
    entry.prefixCount = store.messageCountBetween(isoAt(prefixStartMs), isoAt(windowHourMs), provider);
  }
  // Something landed inside the frozen hours (or the clock moved backwards past
  // them): drop the in-window span and let the append below rebuild it.
  if (entry.dirtyFromMs < entry.frozenThroughMs || entry.frozenThroughMs > frozenThroughMs) {
    entry.inWindow = emptySpan();
    entry.frozenThroughMs = windowHourMs;
    entry.inWindowCount = 0;
  }
  entry.dirtyFromMs = Number.POSITIVE_INFINITY;

  if (frozenThroughMs > entry.frozenThroughMs) {
    mergeSpan(
      entry.inWindow,
      readHourSpan(store, provider, entry.frozenThroughMs, frozenThroughMs, frozenThroughMs),
    );
    entry.frozenThroughMs = frozenThroughMs;
    entry.inWindowCount = store.messageCountBetween(
      isoAt(windowHourMs),
      isoAt(frozenThroughMs),
      provider,
    );
  }

  // The tail inside the lag boundary — never cached, always this request's.
  const live = readHourSpan(store, provider, frozenThroughMs, nowMs, Number.POSITIVE_INFINITY);

  const byHour = new Map<number, number>();
  const byModel = new Map<number, ReadonlyMap<string, number>>();
  for (const span of [entry.prefix, entry.inWindow, live]) {
    for (const [k, v] of span.total) byHour.set(k, v);
    for (const [k, v] of span.byModel) byModel.set(k, new Map(v));
  }
  return { hourly: { byHour, startMs: seriesStartMs(store, provider, prefixStartMs, nowMs) }, byModel };
}

/**
 * `HourlyCost.startMs` — the boundary before which this series has NOTHING TO
 * SAY, which is not the same claim as "these hours cost nothing" and is why the
 * learners clamp their lookback to it instead of averaging in phantom zeros.
 *
 * So it is the later of the span we asked for and the corpus's own first row.
 * Returning `prefixStartMs` unconditionally made the clamp a no-op and handed
 * `learnTransitions` every hour before the first ingested row as MEASURED IDLE
 * — which is the majority of the four weeks on a young database. Those phantom
 * hours are all (idle -> idle), so they crush the `ia` transition and the model
 * concludes you will not start again. Measured on a 12-day corpus with a rigid
 * daily habit, window five days in, seeded from an idle hour: landing 20.5 with
 * the clamp against 16.3 without it, on identical rows.
 *
 * Asked per call rather than cached (`firstMessageIso` has the cost, which is
 * milliseconds for the work subscription) — it can only ever move EARLIER, when an
 * older transcript is ingested, and a cached copy would then be wrong in the
 * direction that suppresses history.
 */
function seriesStartMs(
  store: SqliteStore,
  provider: QuotaProvider,
  prefixStartMs: number,
  nowMs: number,
): number {
  const firstIso = store.firstMessageIso(provider);
  // No rows at all: the series has nothing to say about ANY hour, so it starts
  // at the present and every learner's lookback collapses to empty.
  if (firstIso === null) return floorHour(nowMs);
  const firstMs = Date.parse(firstIso);
  if (!Number.isFinite(firstMs)) return prefixStartMs;
  return Math.max(prefixStartMs, floorHour(firstMs));
}

/**
 * Build the hourly series for the current weekly window OFF THE REQUEST PATH.
 *
 * Called from the serve job's ingest tick (`startServer`), which runs once
 * synchronously between the listener binding and the first request being
 * served, and then every `--interval` minutes. That placement does three jobs
 * at once:
 *
 *   * the cold five-week build (412 ms) is paid before any request can see it,
 *     rather than by whichever request loses the race with a `setTimeout(0)`
 *     warm-up. Measured end to end against a copy of the production DB, three
 *     interleaved rounds: the first `/api/limits` after a boot costs ~710 ms on
 *     the timer and ~205 ms here, and the SessionStart auto-starter arrives in
 *     exactly that window. This works because `tick()` is called synchronously
 *     from `startServer`, so no request can be handled until it returns;
 *   * THE WEEKLY ROLLOVER is picked up by a tick rather than by a request. The
 *     reset happens in-process, mid-life, once a week: the cache key changes and
 *     the whole five weeks has to be rebuilt, and without this the first request
 *     after every reset pays that inside the first paint;
 *   * an invalidation from a late arrival (see the header) is likewise absorbed
 *     by the tick that ingested it.
 *
 * It runs AFTER the ingest in that tick, so the rows just written are in the
 * series it builds. Swallows its own errors — a failed warm-up costs the next
 * request the cold path, which is exactly what happens today, and is no reason
 * to fail a boot or an ingest.
 *
 * Under `--interval 0` there is only the startup tick, and that is consistent:
 * that mode ingests once and never again, so the one thing left that can go
 * stale is the weekly rollover, once a week, paid by one request.
 */
export function warmWindowHourly(
  store: SqliteStore,
  dirs: string[],
  now: Date,
  weeklyWindowStartISO?: string,
  provider: QuotaProvider = DEFAULT_PROVIDER,
): void {
  try {
    const nowSec = Math.floor(now.getTime() / 1000);
    const snap = bestSnapshotFor(readSnapshotsFrom(dirs), nowSec, "sevenDay", weeklyWindowStartISO);
    // NO SNAPSHOT, NO WARM-UP. Without `seven_day` there is no reported reset,
    // so `weeklyWindowFor` falls back to a TRAILING seven days — a window start
    // that moves with the clock, whose floored hour is therefore a different
    // cache key every hour. Warming that builds five weeks nothing will ever ask
    // for again, and `buildLimits` cannot serve a projection in that state
    // anyway (no snapshot, no `sevenDay`, no `pace`). It is also every test server
    // in the suite, each of which would otherwise scan five weeks of its temp DB
    // on the startup tick.
    if (!snap?.sevenDay) return;
    const { weeklyStartSec } = weeklyWindowFor(snap, nowSec, weeklyWindowStartISO);
    windowHourly(store, weeklyStartSec * 1000, now.getTime(), provider);
  } catch (err) {
    console.error("limits hourly warm-up failed:", err);
  }
}

/**
 * Assemble the `/api/limits` payload: the best realtime 5h/weekly snapshot
 * (with reset countdowns and estimated remaining), plus Fable-5 consumption over
 * the weekly window. Claude Code's status line exposes only the shared 5h and
 * "all models" weekly windows — the separate Fable weekly cap is Desktop-only,
 * so its gauge is *estimated* from a calibrated `fableWeeklyBudgetUSD`.
 */
/**
 * The end of the window that contains `nowSec`, given a reported reset and the
 * window span. Windows are back-to-back, so a reset that has already passed
 * (snapshot captured just before a rollover) still pins the current window's
 * boundaries exactly — advance it by whole spans until it's in the future.
 */
function currentResetAt(resetsAt: number, spanSeconds: number, nowSec: number): number {
  if (resetsAt > nowSec) return resetsAt;
  const missed = Math.floor((nowSec - resetsAt) / spanSeconds) + 1;
  return resetsAt + missed * spanSeconds;
}

interface WeeklyWindow {
  weeklyResetSec: number | null;
  derivedStartSec: number;
  overrideStartSec: number | null;
  weeklyStartSec: number;
  weeklyStartIso: string;
}

/**
 * The weekly cost window: aligned to the real 7-day reset when the snapshot
 * carries one (rolled forward if the snapshot predates a rollover), else
 * trailing 7 days; optionally clamped forward by `weeklyWindowStartISO`.
 * Shared by `buildLimits` and the calibrate endpoint so a recorded calibration
 * point lands in exactly the window the gauge reads.
 */
export function weeklyWindowFor(
  snap: RateLimitSnapshot | null,
  nowSec: number,
  weeklyWindowStartISO?: string,
): WeeklyWindow {
  const weeklyResetSec = snap?.sevenDay
    ? currentResetAt(snap.sevenDay.resetsAt, SEVEN_DAY_SECONDS, nowSec)
    : null;
  const derivedStartSec = weeklyResetSec
    ? weeklyResetSec - SEVEN_DAY_SECONDS
    : nowSec - SEVEN_DAY_SECONDS;
  // An out-of-band reset restarts Anthropic's counters mid-window without
  // moving resets_at, leaving the derived start before the reset — so we'd
  // count spend they've discarded. The override clamps the start forward to
  // the reset instant. max(): it may only NARROW the window, so it lapses into
  // a no-op once a real rollover carries the derived start past it.
  const overrideStartSec = weeklyWindowStartISO
    ? Math.floor(Date.parse(weeklyWindowStartISO) / 1000)
    : null;
  const weeklyStartSec =
    overrideStartSec !== null
      ? Math.max(derivedStartSec, overrideStartSec)
      : derivedStartSec;
  return {
    weeklyResetSec,
    derivedStartSec,
    overrideStartSec,
    weeklyStartSec,
    weeklyStartIso: new Date(weeklyStartSec * 1000).toISOString(),
  };
}

/**
 * The Fable gauge's window: the weekly one, narrowed further by a declared
 * FABLE-ONLY reset (`data/fable-reset.json`) when that instant falls after the
 * weekly start. Anthropic can restart the Fable meter alone (2026-11-16: Fable
 * to 0, all-models 99% → 61% as Fable's share left it), and the all-models
 * window must not move for that. Like the weekly clamp it only narrows, so it
 * lapses once a rollover carries the weekly start past it. Shared by
 * `buildLimits` and the calibrate endpoint so a calibration point is measured
 * over, and keyed by, the start the gauge reads.
 */
export function fableWindowFor(
  weeklyStartSec: number,
  fableResetISO: string | undefined,
): { startSec: number; startIso: string; narrowed: boolean } {
  const resetSec = fableResetISO ? Math.floor(Date.parse(fableResetISO) / 1000) : NaN;
  const narrowed = resetSec > weeklyStartSec;
  const startSec = narrowed ? resetSec : weeklyStartSec;
  return { startSec, startIso: new Date(startSec * 1000).toISOString(), narrowed };
}

interface FiveHourWindow {
  /** Symmetry: `weeklyWindowFor` returns its start both ways too. */
  startSec: number;
  startIso: string;
}

/**
 * The 5-hour cost window: `resets_at − 5h` when the snapshot carries a
 * five-hour window, else a trailing 5 hours. The sibling of `weeklyWindowFor`,
 * and rolled forward through `currentResetAt` for the same reason — a snapshot
 * captured just before a rollover reports a `resets_at` that has already
 * passed, and subtracting five hours from THAT names the PREVIOUS window.
 *
 * Whether a window is worth anchoring to at all is NOT decided here: that is
 * `fiveHourIsLive`, which both the `fivehour` token and (through `win()`'s own
 * "no ghost data" rule) the 5-hour card gate on. In the paths that survive that
 * gate the roll-forward is a no-op, and it stays for the one caller that runs
 * without it — `buildLimits` computes this window's usage before `win()` has
 * decided whether to publish it.
 *
 * There is no `weeklyWindowStartISO`-style override here: that clamp exists for
 * out-of-band weekly resets, which are a weekly-quota event.
 */
export function fiveHourWindowFor(
  snap: RateLimitSnapshot | null,
  nowSec: number,
): FiveHourWindow {
  const startSec = snap?.fiveHour
    ? currentResetAt(snap.fiveHour.resetsAt, FIVE_HOUR_SECONDS, nowSec) -
      FIVE_HOUR_SECONDS
    : nowSec - FIVE_HOUR_SECONDS;
  return { startSec, startIso: new Date(startSec * 1000).toISOString() };
}

/**
 * Measured consumption over the tail of a window, for the pacing burn rate.
 * The slice is capped by how much of the window has actually elapsed (a window
 * that reset 20 min ago can't report an hour of burn) and dropped entirely when
 * that leaves too little to measure — see `MIN_RECENT_SECONDS`.
 *
 * EXPORTED, and with a trailing `provider`, for the opencode monthly gauge
 * (`opencode-budget.ts`), which needs exactly this arithmetic over exactly this
 * shape of slice. The parameter adds no hazard that was not already here: the
 * `usageBetween` call below has carried its own trailing `provider` since the
 * provider switch landed, and THAT is the load-bearing default
 * (`test/provider-scope.test.ts` names it).
 *
 * Both Claude callers pass the subscription they are building for. An omitted
 * or `undefined` argument resolves to `DEFAULT_PROVIDER`.
 */
export function recentBurn(
  store: SqliteStore,
  nowSec: number,
  nowIso: string,
  elapsedSeconds: number,
  lookbackSeconds: number,
  modelLike?: string,
  provider?: string,
): RecentUsageSlice | null {
  const seconds = Math.min(lookbackSeconds, Math.max(0, elapsedSeconds));
  if (seconds < MIN_RECENT_SECONDS) return null;
  const fromIso = new Date((nowSec - seconds) * 1000).toISOString();
  const u = store.usageBetween(fromIso, nowIso, modelLike, provider);
  return { costUSD: u.costUSD, totalTokens: u.totalTokens, seconds };
}

/** Lookback for a live session's $/h chip — one `MIN_RECENT_SECONDS` slice. */
const LIVE_BURN_LOOKBACK_MS = MIN_RECENT_SECONDS * 1000;

/**
 * Measured $/h for ONE live session over the last 15 minutes, or null.
 *
 * Deliberately not a `computePace` call: that function is about a RESET WINDOW
 * (it bails without one), its per-hour helper is module-private, and its recent
 * slice has no session filter. What carries over is the arithmetic and, more
 * importantly, the `MIN_RECENT_SECONDS` floor — a slice shorter than that is
 * dominated by a single cache-heavy turn and swings wildly.
 *
 * What the floor actually does here is gate on AGE, not shorten the slice. The
 * `min(LOOKBACK, age)` below reads like a clamp, but anything it clamps is
 * below the floor and returns null, so a measured slice is always exactly
 * `LOOKBACK` long. The effect is the one that matters: a two-minute-old session
 * would divide two minutes of spend over a fifteen-minute denominator and
 * render a $/h several times too low, so it renders no $/h at all until it is
 * old enough for the full window. Blank is the right answer — a wrong rate on a
 * live panel is read as fact.
 *
 * The session's start is the EARLIEST of what the two sources claim: its first
 * ingested row, and `now - total_duration_ms` from the blob (wall clock since
 * the session opened — that counter is useless as a work signal but is exactly
 * the session's age). A resumed session's rows can predate the current process,
 * and a not-yet-ingested session has no rows at all, so neither source alone is
 * complete.
 *
 * A session with NO ingested rows at all returns null outright rather than a
 * measured zero. The blob's own age is enough to clear the 15-minute floor, so
 * without this an hour-old session whose transcript ingest hasn't landed yet
 * rendered a confident "$0.00/h" — and, through `liveProjectedPct`, a
 * "0.0% by reset" — as fact. Blank says "not measurable"; $0.00 says "free".
 *
 * The slice is also SHIFTED BACK by the host's signal lag. A pushed remote's
 * last ~2.5 minutes are structurally absent from this DB (rsync + ingest), so
 * measuring `[now-15min, now)` divides 12.5 minutes of ingested spend by a
 * 15-minute denominator — ~17% low, every time, and multiplied again into the
 * projection. `[now-lag-15min, now-lag)` measures a window that is actually
 * complete, at the cost of being that far behind, which the panel says out loud.
 */
export function sessionBurnPerHour(
  store: SqliteStore,
  sessionId: string,
  /**
   * The session's wall-clock age from the blob's `total_duration_ms`, or null
   * when no blob has ever arrived. Passed as a SCALAR since PR 6 rather than
   * reached out of `rec.latest`: that field is now nullable, and a structural
   * parameter naming a nested shape is exactly the kind of coupling that
   * turns a nullable field into a crash at the one site nobody re-read.
   */
  sessionDurationMs: number | null,
  firstRowIso: string | null,
  lagMs: number,
  nowMs: number,
): number | null {
  if (!firstRowIso) return null;
  const starts: number[] = [];
  const rowStart = Date.parse(firstRowIso);
  if (Number.isFinite(rowStart)) starts.push(rowStart);
  const dur = sessionDurationMs;
  if (typeof dur === "number" && dur > 0) starts.push(nowMs - dur);
  if (!starts.length) return null;
  const toMs = nowMs - Math.max(0, lagMs);
  const sliceMs = Math.min(LIVE_BURN_LOOKBACK_MS, toMs - Math.min(...starts));
  if (sliceMs < LIVE_BURN_LOOKBACK_MS) return null;
  const seconds = sliceMs / 1000;
  const fromIso = new Date(toMs - sliceMs).toISOString();
  const usage = store.sessionUsageBetween(sessionId, fromIso, new Date(toMs).toISOString());
  return usage.costUSD / (seconds / 3600);
}

/**
 * A snapshot's own staleness, HELD AT MAIN'S RULE: nothing has refreshed it in
 * a while, or `frozenByAnchorWindow` judges the payload dead.
 *
 * Deliberately NOT the per-window rule selection uses. Selection judges each
 * window on its own schedule, so a payload with a dead five_hour beside a live
 * weekly still speaks for the weekly — but the BADGE over that card must say
 * the reading is behind, or a lagging percentage renders as current. The two
 * questions differ: selection asks "which payload should supply this window",
 * the badge asks "is what we are showing behind". A sharper answer to the
 * second is part of the provenance follow-up.
 */
function sourceIsStale(s: RateLimitSnapshot, nowSec: number): boolean {
  return nowSec - s.ts > STALE_SNAPSHOT_SECONDS || frozenByAnchorWindow(s, nowSec);
}

/**
 * The card's meta line — `as of <capturedAt> · <host> · <model>`, with the
 * stale badge — when the 5-hour and weekly readings may come from DIFFERENT
 * machines and different moments.
 *
 * ONE RULE decides all six fields: a top-level field must be a sound claim
 * about EVERY window shipped under it — and, in the direction that is easy to
 * miss, about NO window that is not shipped. So:
 *
 *   * `stale` is the OR. One lagging card has to flag the badge that sits above
 *     both, since there is only one badge;
 *   * `capturedAt`/`ageSeconds` name the OLDEST contributor. Taking the fresher
 *     would render a 40-minute-old weekly reading under a "5 seconds ago" badge
 *     — a provenance claim that is false, which is the class of bug this whole
 *     change exists to end;
 *   * `host` names every contributing machine. No single one is a true answer
 *     when the windows are split;
 *   * `modelId`/`modelDisplay` are blanked when the contributors disagree.
 *     "Active model when captured" is diagnostic colour rather than a claim
 *     about a window, and there is no honest way to pick one of two; the client
 *     already drops the segment on an empty string.
 *
 * All six collapse to exactly what the single-snapshot payload reported when
 * one blob supplies both windows, which is the ordinary case.
 *
 * A SOURCE ONLY CONTRIBUTES IF ITS WINDOW ACTUALLY SHIPS. `bestSnapshotFor`
 * hands back the best payload BEARING a window even when every copy of it has
 * expired, and `win()` then independently drops a window whose reset has
 * passed. Those two rules disagree, and in the gap sits a source that supplies
 * NOTHING to the payload yet would still set `host`, `capturedAt`, `stale` and
 * the model agreement. That is not hypothetical: it is the fifteen-minute grace
 * band after every five-hour reset, with two ordinary hosts whose `resets_at`
 * differ by minutes. Measured — a 20-second-old mini supplying a live weekly
 * 90%, beside a two-hour-old macpro whose only offering is an expired
 * five-hour window — the badge read "as of 2 hours ago · macpro + mini",
 * flagged stale, with the model blanked, over one number that came entirely
 * from the 20-second-old blob. `/metrics` emitted
 * `claudeusage_ratelimit_stale 1` with no gauge from any stale source, which
 * would false-alert for as long as the fossil sat on disk.
 *
 * `shipped` therefore names the windows `win()` actually published, and only
 * their sources describe the card.
 *
 * Null when no snapshot carries either window — there is nothing to describe.
 */
function snapshotMeta(
  sources: WindowSnapshots,
  nowSec: number,
  /**
   * Which windows the caller actually published. A source whose window was
   * dropped describes nothing and must not colour the line above it.
   */
  shipped: { fiveHour: boolean; sevenDay: boolean },
  /**
   * What to do when NOTHING shipped. The card wants a line anyway — "as of 3h
   * ago · mini, stale" over two blank cards is what it said before the
   * per-window split, and it beats "no rate-limit snapshot yet". `/metrics`
   * wants the opposite: a `stale` sample with no gauge beside it is a false
   * alert that fires for as long as a fossil sits on disk, which is the exact
   * thing the `shipped` gate was added to stop.
   */
  whenNothingShipped: "describe-the-sources" | "nothing",
) {
  // In card order, deduped by identity: one blob supplying both windows is one
  // contributor. (Two files with equal contents give two objects; every field
  // below is idempotent under that, so the answer is the same either way.)
  const pick = (gate: boolean): RateLimitSnapshot[] => {
    const out: RateLimitSnapshot[] = [];
    for (const [s, ships] of [
      [sources.fiveHour, !gate || shipped.fiveHour],
      [sources.sevenDay, !gate || shipped.sevenDay],
    ] as const) {
      if (s && ships && !out.includes(s)) out.push(s);
    }
    return out;
  };
  const gated = pick(true);
  const contributors =
    gated.length || whenNothingShipped === "nothing" ? gated : pick(false);
  const first = contributors[0];
  if (!first) return null;
  const agreed = (pick: (s: RateLimitSnapshot) => string): string =>
    contributors.every((s) => pick(s) === pick(first)) ? pick(first) : "";
  const oldest = contributors.reduce((a, b) => (a.ts <= b.ts ? a : b));
  return {
    host: [...new Set(contributors.map((s) => s.host))].join(" + "),
    capturedAt: new Date(oldest.ts * 1000).toISOString(),
    ageSeconds: Math.max(0, nowSec - oldest.ts),
    stale: contributors.some((s) => sourceIsStale(s, nowSec)),
    modelId: agreed((s) => s.modelId),
    modelDisplay: agreed((s) => s.modelDisplay),
  };
}

export function buildLimits(
  store: SqliteStore,
  dirs: string[],
  now: Date,
  fableWeeklyBudgetUSD?: number,
  fableWeeklyOffsetUSD?: number,
  weeklyWindowStartISO?: string,
  calibration?: CalibrationHistory | null,
  /**
   * The weekly gauge refined to one decimal (`interpolateGaugePct`,
   * weeklygauge.ts), or omitted to leave `usedPercentageFine` null and every
   * card on the reported integer it shows today.
   *
   * INJECTED rather than imported because `weeklygauge.ts` imports
   * `weeklyWindowFor` from this module, and reaching back for its interpolator
   * would be this repo's first import cycle. The callback keeps the record — a
   * file, re-read per hit by the route — on the caller's side of that line;
   * this module supplies only what it alone knows: the window's effective
   * start, the reported integer, and how to measure spend from an arbitrary
   * basis (which after a mid-window counter reset is not the window start).
   */
  weeklyFinePct?: (
    windowStartISO: string,
    reportedPct: number,
    spendSince: (basisISO: string) => number,
  ) => number | null,
  /** The newest declared Fable-only reset's instant, if any (`fableWindowFor`). */
  fableResetISO?: string,
  /**
   * True when the gauge record saw the all-models counter drop at or before
   * `fableResetISO` (the caller's `detectCounterReset` run, whose `spendBasis`
   * is at or before the declared instant). Only then did Fable's pre-reset
   * spend leave the all-models percentage, so only then is the all-models
   * estimate back-extrapolated from total − that spend. Injected for the same
   * import-cycle reason as `weeklyFinePct`: the record lives in `weeklygauge.ts`.
   */
  fableResetConfirmed = false,
  /**
   * WHOSE quota this is. `dirs`, `weeklyWindowStartISO` and `weeklyFinePct` must
   * belong to the same subscription; the spend each percentage is divided into
   * is read under this name. A percentage of one account over the other's spend
   * is a wrong budget that looks like an ordinary one.
   */
  provider: QuotaProvider = DEFAULT_PROVIDER,
) {
  // Fold every host's snapshots into one pool PER WINDOW: the limit is
  // account-wide, so whichever machine `bestSnapshotFor` selects is
  // authoritative for it — idle sessions' lagging blobs
  // lose even when written later, and a payload whose copy of THAT window has
  // expired loses to any live one regardless of how advanced it looks. The two
  // windows are chosen independently and may come from different machines; see
  // `bestSnapshotFor` for why one winner for both is not well-defined, and
  // `snapshotMeta` for what the card's meta line then says.
  const nowSec = Math.floor(now.getTime() / 1000);
  const sources = bestSnapshots(readSnapshotsFrom(dirs), nowSec, weeklyWindowStartISO);
  const fiveSrc = sources.fiveHour;
  const weekSrc = sources.sevenDay;

  const {
    weeklyResetSec,
    derivedStartSec,
    overrideStartSec,
    weeklyStartSec,
    weeklyStartIso,
  } = weeklyWindowFor(weekSrc, nowSec, weeklyWindowStartISO);

  const total = store.usageSince(weeklyStartIso, undefined, provider);
  const fableWin = fableWindowFor(weeklyStartSec, fableResetISO);
  const fableStartSec = fableWin.startSec;
  const fable = store.usageSince(fableWin.startIso, FABLE_MODEL_LIKE, provider);
  // The share line compares like with like: over a narrowed Fable window the
  // denominator narrows with it.
  const fableTotal = fableWin.narrowed ? store.usageSince(fableWin.startIso, undefined, provider) : total;
  // What the all-models counter still counts. A confirmed Fable-only reset
  // took Fable's `[weeklyStart, fableReset)` spend out of it (11-16: 99% →
  // 61%), so the estimate divides the remainder by the reported percentage.
  // Only the estimate reads this; the projection's rate keeps `total`.
  //
  // Only for a reading taken after that instant: one the selector shows from
  // before the drop (an idle host's fossil winning on advancement) still
  // counts the discarded spend, and dividing the remainder by it counts it out
  // twice. The declared instant, not the drop's `spendBasis`: the basis is the
  // last capture BEFORE the drop, so a turn just after it may predate it.
  const discarded =
    fableWin.narrowed && fableResetConfirmed && weekSrc && readingAfter(weekSrc, fableWin.startSec)
      ? store.usageBetween(weeklyStartIso, fableWin.startIso, FABLE_MODEL_LIKE, provider)
      : null;
  // A remainder that is not positive has no budget to back-extrapolate: null
  // usage gives the window no estimate, as at 0 %, rather than a "~$0" card.
  const counted = discarded
    ? total.costUSD - discarded.costUSD > 0 && total.totalTokens - discarded.totalTokens > 0
      ? {
          costUSD: total.costUSD - discarded.costUSD,
          totalTokens: total.totalTokens - discarded.totalTokens,
        }
      : null
    : total;

  // The 5-hour window's own consumption (a different, shorter span than
  // weekly). Through `fiveHourWindowFor` so this figure and the `?window=
  // fivehour` series are anchored by one piece of arithmetic, not two.
  const fiveHourWindow = fiveHourWindowFor(fiveSrc, nowSec);
  const fiveHourUsage = fiveSrc?.fiveHour ? store.usageSince(fiveHourWindow.startIso, undefined, provider) : null;

  // A window whose reset has passed describes the PREVIOUS window — its
  // percentage is meaningless now, so drop it rather than show ghost data
  // (an active session repopulates it on its next API turn, within seconds).
  //
  // `pace` rides along on each live window: the burn rate measured over the tail
  // of that window vs the allowance left until its reset (see `pace.ts`). It
  // needs the back-extrapolated budget to express spend as a percentage, so a
  // window with no estimate gets pacing off the whole-window average only.
  const nowIso = now.toISOString();
  const win = (
    w: RateWindow | null,
    usage: { costUSD: number; totalTokens: number } | null,
    windowSeconds: number,
    burnLookbackSeconds: number,
    // The window's EFFECTIVE start — `fiveHourWindowFor`/`weeklyWindowFor`'s,
    // i.e. the weekly one already clamped by any `weeklyWindowStartISO`
    // override. It does two jobs, and both want the clamped figure:
    //   * it caps the burn slice, which can't reach before it — after an
    //     out-of-band reset `usage`/`used_percentage` count only post-reset
    //     spend, so a slice reaching back into the discarded pre-reset spend
    //     would read hotter than the gauge it's pacing (the Fable path caps the
    //     same way);
    //   * it ships on the payload, so a client drawing over this window uses
    //     the start the percentage was measured over instead of re-deriving one.
    windowStartSec: number,
    /**
     * The hour-by-hour model for this window, given the back-extrapolated
     * budget. Only `sevenDay` passes one (see the call site); a window without
     * it gets `pace.projection === null` and renders exactly as it does today.
     *
     * It takes the BUDGET rather than being computed at the call site because
     * the model's `$ per percentage point` is `costBudgetUSD / 100` and
     * `estimate` is born here — which also puts the null rule in one place:
     * `estimateLimit` returns null whenever `usedPercentage` is 0, so every
     * weekly window from its reset until the status line first reports 1%
     * (~$33 of spend) has no budget, and therefore no projection.
     *
     * That is the only rule THIS helper enforces. Any further gate belongs to
     * the callback rather than to `win()`: the quantisation gate is a fact
     * about a divisor read off the status line, and `win()` is shared with
     * windows that do not have one. See the `sevenDay` call site.
     */
    projectionFor?: (w: RateWindow, costBudgetUSD: number) => Projection | null,
    /**
     * This window's reported percentage refined to one decimal, or null to ship
     * the integer alone. Only `sevenDay` passes one: the tick record it is
     * interpolated from exists for the weekly gauge and nothing else, and the
     * 5-hour window steps roughly every 15 minutes anyway — a decimal there
     * would be refining a number that is about to move on its own.
     */
    finePct?: number | null,
  ) => {
    if (!w || w.resetsAt <= nowSec) return null;
    const estimate = usage
      ? estimateLimit(usage.costUSD, usage.totalTokens, w.usedPercentage)
      : null;
    const resetsInSeconds = Math.max(0, w.resetsAt - nowSec);
    // The two terms are equal for an UN-narrowed window: its start is
    // `resetsAt − span`, and the guard above has already dropped a reset that
    // has passed. So the `min` only ever bites on a clamped weekly window.
    const elapsedForBurn = Math.min(windowSeconds - resetsInSeconds, nowSec - windowStartSec);
    return {
      usedPercentage: w.usedPercentage,
      usedPercentageFine: finePct ?? null,
      resetsAt: w.resetsAt,
      resetsInSeconds,
      windowStartSec,
      estimate,
      pace: computePace({
        usedPercentage: w.usedPercentage,
        windowSeconds,
        remainingSeconds: resetsInSeconds,
        budgetUSD: estimate?.costBudgetUSD ?? null,
        tokenBudget: estimate?.tokenBudget ?? null,
        recent: recentBurn(
          store, nowSec, nowIso, elapsedForBurn, burnLookbackSeconds, undefined, provider,
        ),
        projection:
          projectionFor && estimate ? projectionFor(w, estimate.costBudgetUSD) : null,
      }),
    };
  };

  /**
   * The account's five-week hourly series, read at most ONCE per request and
   * shared by the two projections that want it (the weekly window's and the
   * Fable gauge's).
   *
   * Memoised rather than called twice because `windowHourly` COPIES its cached
   * five weeks on every call — ~840 hours of per-model maps — and a second copy
   * is pure cost: both callers pass the same `(weeklyStartSec, now)`, so both
   * get the same numbers. Measured on a production-size copy, calling it twice
   * cost +26.4 ms at the paired median on requests where a Fable budget is
   * configured (and nothing at all where one is not, which is why this was
   * invisible until the Fable card asked for a projection).
   *
   * Lazy because the whole thing is conditional: no snapshot, no budget, no
   * live weekly window ⇒ no projection ⇒ no read.
   */
  let weeklyHourlyMemo: HourlyCost | null = null;
  const weeklyHourly = (): HourlyCost =>
    (weeklyHourlyMemo ??= windowHourly(store, weeklyStartSec * 1000, now.getTime(), provider).hourly);

  /**
   * Whether the learners have seen every hour of the week once: seven measured
   * days before this window. Without them an unmeasured hour reads as "never
   * works then", so a new account's first weeks would shade whole and project
   * no further spend. Until then the straight-line pace stands alone.
   */
  const rhythmKnown = (): boolean =>
    weeklyHourly().startMs <= localDaysBefore(weeklyStartSec * 1000, 7);

  /**
   * What the weekly window's counter no longer counts, for the chart overlay:
   * its cumulative leaves this out from `atSec` on, so it still ends on the
   * gauge. Null whenever the estimate is on total spend.
   */
  const fableDiscard =
    discarded && counted
      ? { atSec: fableStartSec, costUSD: discarded.costUSD, totalTokens: discarded.totalTokens }
      : null;
  const withDiscard = <T extends object>(w: T | null) => (w ? { ...w, fableDiscard } : null);

  // `win()`'s publish rule, hoisted so `snapshotMeta` can be told which windows
  // actually shipped rather than re-deriving the test and drifting from it.
  const ships = (w: RateWindow | null | undefined): boolean => !!w && w.resetsAt > nowSec;
  const meta = snapshotMeta(
    sources,
    nowSec,
    { fiveHour: ships(fiveSrc?.fiveHour), sevenDay: ships(weekSrc?.sevenDay) },
    "describe-the-sources",
  );
  const snapshot = meta
    ? {
        ...meta,
        /**
         * False when no snapshot carries a five_hour at all (measured
         * 2026-11-01), which `fiveHour: null` alone cannot say: a reported
         * window that has merely expired ships null too.
         */
        fiveHourReported: !!fiveSrc?.fiveHour,
        fiveHour: win(
          fiveSrc?.fiveHour ?? null,
          fiveHourUsage,
          FIVE_HOUR_SECONDS,
          RECENT_BURN_FIVE_HOUR_SECONDS,
          fiveHourWindow.startSec,
        ),
        /**
         * The only MEASURED window carrying an hour-by-hour projection (the
         * Fable gauge below carries one too, on its own estimated budget). The
         * 5-hour window is left out on purpose rather than by omission: it is
         * too short for a persistence chain — the model predicts which HOURS
         * burn, and five of them is not a shape — so that card keeps pacing
         * off its own 1-hour rate.
         */
        sevenDay: withDiscard(win(
          weekSrc?.sevenDay ?? null,
          counted,
          SEVEN_DAY_SECONDS,
          RECENT_BURN_WEEKLY_SECONDS,
          weeklyStartSec,
          (w, costBudgetUSD) => {
            /**
             * THE QUANTISATION GATE, and it lives here rather than in `win()`
             * or inside `project()` because this is the only place the divisor
             * is a whole-percent number read off the status line. `win()` is
             * shared with the 5-hour window and `project()` with the Fable
             * gauge, whose `usdPerPct` comes from a configured or calibrated
             * budget; neither must inherit a floor derived from THIS window's
             * fixture. See `PROJECTION_MIN_USED_PCT` /
             * `PROJECTION_AGE_ESCAPE_HOURS` for both halves and their cost.
             *
             * Age is measured over the window the curve is built across — the
             * same `windowStartMs` passed below — so a narrowed accounting
             * window is correctly treated as young.
             */
            const elapsedHours = (now.getTime() - weeklyStartSec * 1000) / 3_600_000;
            if (
              w.usedPercentage < PROJECTION_MIN_USED_PCT &&
              elapsedHours < PROJECTION_AGE_ESCAPE_HOURS
            ) {
              return null;
            }
            if (!rhythmKnown()) return null;
            const ctx: ProjectionContext = {
              hourly: weeklyHourly(),
              nowMs: now.getTime(),
              windowStartMs: weeklyStartSec * 1000,
              resetMs: w.resetsAt * 1000,
              usdPerPct: costBudgetUSD / 100,
              // Passed separately because `project` needs them for different
              // things: the percentage is the offset the whole curve is pinned
              // onto, the dollars are the numerator of `ratePerRunningHour`.
              // `spentUSD` is ALL spend since the window start, because the
              // running hours it is divided by are counted from there too.
              // `usdPerPct` comes from `counted`, so after a confirmed
              // Fable-only reset `spentUSD / usdPerPct` exceeds
              // `usedPercentage` by the discarded share — on purpose: passing
              // `counted` as `spentUSD` under-predicts the landing (11-16).
              // Without such a reset `counted` is `total` and the two agree.
              usedPercentage: w.usedPercentage,
              spentUSD: total.costUSD,
            };
            const projection = project(ctx);
            if (!projection) return null;
            /**
             * THE ONLY SITE THAT SPLICES THE BAND ON, and the Fable site below
             * deliberately does not. `band()`'s width is the resampler's
             * week-to-week spread convolved with the model's measured landing
             * error, and that error was measured on THIS window — the all-models
             * weekly one — over three completed weeks. The Fable curve runs the
             * same model against a calibrated `(budget − offset)/100` divisor
             * whose landing error has never been backtested, so it gets no band
             * until it has its own arm. `test/limits.test.ts` pins both halves.
             *
             * Spliced rather than returned from `project()` because the band is
             * a second model with a second gate (`test/projection.test.ts`), and
             * the landing/horizon backtests must be able to move independently
             * of it.
             *
             * The empty-band shapes (`resetsAt` already past, an unusable
             * context) are dropped rather than serialised as `[]`: the fields
             * are optional, and "absent" is the one state every renderer already
             * has to handle.
             */
            const b = band(ctx, projection);
            return b.lo.length > 0 ? { ...projection, p10: b.lo, p90: b.hi } : projection;
          },
          /**
           * Guarded on the SAME condition `win()` drops a window for. Arguments
           * are evaluated before the call, so without this a stale snapshot
           * whose reset has passed would pay for the interpolation — including
           * the week-long query below — and then have the result thrown away.
           *
           * The spend callback answers the ordinary basis from `total`, which
           * is `store.usageSince(weeklyStartIso)` a few lines up: the two are
           * the same string in every run not opened by a counter reset, and
           * re-asking cost a measured 8-38 ms of GROUP BY on a 16 ms endpoint,
           * twice per request. Only a reset run's basis reaches the DB.
           */
          weeklyFinePct && weekSrc?.sevenDay && weekSrc.sevenDay.resetsAt > nowSec
            ? weeklyFinePct(
                weeklyStartIso,
                weekSrc.sevenDay.usedPercentage,
                (basisISO) =>
                  basisISO === weeklyStartIso
                    ? total.costUSD
                    : store.usageSince(basisISO, undefined, provider).costUSD,
              )
            : null,
        )),
      }
    : null;

  // Estimated Fable weekly limit from the calibrated budget (Desktop-derived).
  // A GUI calibration fitted for THIS window (see calibrate.ts) beats the
  // static config values; the config keys remain the pre-calibration seed.
  const week = calibration ? findWeek(calibration, fableWin.startIso) : null;
  const fit = week?.fit ?? null;
  const budget = fit?.budgetUSD ?? fableWeeklyBudgetUSD;
  // Two-point model: the gauge maps spend onto Anthropic's % along the line
  // through (offset, 0%) and (budget, 100%), i.e. (spent-offset)/(budget-offset).
  // offset=0 collapses to the single-point origin model (spent/budget). Guard on
  // budget>offset so the denominator is always positive (config validates this).
  const rawOffset = fit ? fit.offsetUSD : fableWeeklyOffsetUSD;
  const offset = rawOffset && rawOffset > 0 ? rawOffset : 0;
  const lastPoint = week?.points.length
    ? week.points[week.points.length - 1]!
    : null;
  const fableUsedPct =
    budget && budget > offset
      ? Math.max(0, ((fable.costUSD - offset) / (budget - offset)) * 100)
      : null;
  const fableEstimate =
    budget && budget > offset && fableUsedPct !== null
      ? {
          budgetUSD: budget,
          offsetUSD: offset,
          /** Whether the line comes from GUI calibration points or the config. */
          source: fit ? ("calibrated" as const) : ("config" as const),
          estimatedUsedPercentage: fableUsedPct,
          estimatedRemainingUSD: Math.max(0, budget - fable.costUSD),
          /**
           * Fable resets on the SAME weekly boundary as the all-models window,
           * so it paces against `weeklyResetSec` too. Two differences from the
           * measured windows: the span is the accounting window (narrowed by an
           * out-of-band `weeklyWindowStartISO`, hence reset−start rather than a
           * flat 7 days), and `budget − offset` — not `budget` — is the $ that
           * maps 0→100% on the calibrated line. Null without a snapshot: no
           * reset instant means nothing to pace against.
           */
          pace: weeklyResetSec
            ? computePace({
                usedPercentage: fableUsedPct,
                windowSeconds: weeklyResetSec - fableStartSec,
                remainingSeconds: Math.max(0, weeklyResetSec - nowSec),
                budgetUSD: budget - offset,
                recent: recentBurn(
                  store,
                  nowSec,
                  nowIso,
                  nowSec - fableStartSec,
                  RECENT_BURN_WEEKLY_SECONDS,
                  FABLE_MODEL_LIKE,
                  provider,
                ),
                /**
                 * The same hour-by-hour model as the weekly window, off the
                 * SAME five-week series (`weeklyHourly`, read once per
                 * request). Exactly TWO of its inputs differ from that
                 * window's, and both of them are dollar figures:
                 *
                 *   * `usdPerPct` is `(budget − offset) / 100`, NOT
                 *     `budget / 100`. The calibrated line maps 0→100% over
                 *     `budget − offset` (see `fableUsedPct` above), which is
                 *     exactly the `budgetUSD` `computePace` is handed here.
                 *     The raw budget would misscale the whole curve.
                 *   * `spentUSD` is Fable's spend, not the account's, so
                 *     `ratePerRunningHour` reads "Fable dollars per hour the
                 *     ACCOUNT was running" — the population the chain's
                 *     `P(active)` is a probability over. Narrowing the
                 *     denominator to Fable's own hours as well is the one
                 *     wrong wiring that looks most right, and it lands the
                 *     curve ~2x hot; see `ProjectionContext.hourly`.
                 *
                 * The series itself — the chain, its seed, the `dark` ranges,
                 * the running hours — is account-level throughout.
                 *
                 * Gated on the LIVE weekly window rather than on
                 * `weeklyResetSec`, which `currentResetAt` rolls forward past
                 * an expired reset. `snapshot.sevenDay` is null in that state,
                 * and the card reads the same field to decide whether to draw
                 * a chart at all — so a projection here would print
                 * running-hour lines under a flat bar. `project()` itself
                 * returns null on an unusable context (a non-positive
                 * `usdPerPct`), and there is no projection at all without an
                 * estimate to be inside.
                 */
                projection: snapshot?.sevenDay && rhythmKnown()
                  ? project({
                      hourly: weeklyHourly(),
                      nowMs: now.getTime(),
                      windowStartMs: fableStartSec * 1000,
                      resetMs: weeklyResetSec * 1000,
                      usdPerPct: (budget - offset) / 100,
                      usedPercentage: fableUsedPct,
                      spentUSD: fable.costUSD,
                    })
                  : null,
              })
            : null,
        }
      : null;

  /**
   * The hours you normally do not work, over this weekly window — SHIPPED
   * OUTSIDE THE PROJECTION, which is the whole point of the field.
   *
   * `Projection.dark` carries the same ranges, but a projection is withheld for
   * the first 48 h of a week whose gauge reads under 10% (see
   * `PROJECTION_MIN_USED_PCT`), and the shading went with it — so every Monday
   * and Tuesday the two charts reading THIS window's projection lost their
   * nights: the weekly burn-up and the overview's by-model series. (The Fable
   * card kept its own: its projection is gated on nothing but a live weekly
   * window.) That loss was never what the gate is FOR. The gate is about a
   * whole-percent divisor read off the status line; an instant is dark or not
   * regardless of what the gauge rounded to, and this computation never touches
   * `usedPercentage` at all.
   *
   * TOP-LEVEL rather than on `snapshot.sevenDay`, because that is what it is:
   * one account-level rhythm over the accounting window, read by three charts
   * and owned by no gauge. Renderers prefer it and fall back to
   * `projection.dark` — a cached `app.js` against a rolled-back server.
   *
   * Recomputed rather than lifted out of `project()`, which still fills its own
   * `dark` from the same three calls on the same inputs: 0.05 ms against a 16 ms
   * endpoint, and it keeps `project()` self-contained. `test/limits.test.ts`
   * pins the two to be identical so they cannot drift.
   *
   * Guarded on a LIVE weekly window, exactly like `warmWindowHourly` and the
   * Fable projection: without a weekly window the start is a trailing
   * seven days that moves every hour, so `weeklyHourly()` would build five weeks
   * against a cache key nothing asks for twice. Empty, not absent, in that state
   * — "no shading" is already every renderer's empty-array path.
   */
  const quietHours: Array<[number, number]> =
    snapshot?.sevenDay && weeklyResetSec && rhythmKnown()
      ? darkRanges(
          darkHours(hourProfile(weeklyHourly(), weeklyStartSec * 1000)),
          weeklyStartSec * 1000,
          weeklyResetSec * 1000,
        )
      : [];

  return {
    snapshot,
    quietHours,
    fable: {
      windowStart: fableWin.startIso,
      /** True when a declared Fable-only reset narrowed this window past the weekly one. */
      fableReset: fableWin.narrowed,
      /** True when the window is pinned to the real limit reset, not a guess. */
      alignedToLimit: !!weekSrc?.sevenDay,
      /**
       * True when `weeklyWindowStartISO` clamped the start forward past the
       * derived `resets_at - 7d` — i.e. these figures cover an out-of-band
       * reset's partial window, not the full 7 days.
       */
      windowStartOverridden:
        overrideStartSec !== null && overrideStartSec > derivedStartSec,
      totalTokens: fableTotal.totalTokens,
      totalCostUSD: fableTotal.costUSD,
      fableTokens: fable.totalTokens,
      fableCostUSD: fable.costUSD,
      tokenShare: fableTotal.totalTokens > 0 ? fable.totalTokens / fableTotal.totalTokens : 0,
      costShare: fableTotal.costUSD > 0 ? fable.costUSD / fableTotal.costUSD : 0,
      estimate: fableEstimate,
      /** GUI calibration state for this window (null before the first point). */
      calibration: week
        ? {
            points: week.points.length,
            lastAt: lastPoint?.at ?? null,
            lastPct: lastPoint?.pct ?? null,
          }
        : null,
    },
  };
}

/**
 * Adapt the per-window snapshot selection into the Prometheus gauge shape:
 * percentages become 0-1 ratios, each present window's reset countdown and the
 * account-wide `stale` flag are derived against `nowSec`. Returns undefined
 * when no snapshot carries either window (no gauges to emit).
 *
 * `stale` comes from `snapshotMeta`, the same helper `/api/limits` uses, so the
 * two cannot drift apart on what "stale" means — it is the OR over whichever
 * blobs supplied the two windows.
 *
 * They DO differ on one point, deliberately: when no window shipped at all,
 * the card still prints its "as of … · host" line over two blank cards, while
 * this path emits nothing. A `stale` sample with no gauge beside it says
 * nothing a scrape can act on, and reads as an alert for as long as a fossil
 * sits on disk.
 *
 * Note that "nothing shipped" does NOT imply `stale`: `win()` drops a window at
 * its reset, while `frozenByAnchorWindow` waits out the grace, so a blob
 * captured seconds ago whose windows both rolled minutes ago prints an
 * UNFLAGGED line over two blank cards. That is honest — the capture really is
 * seconds old — but it is why the card wants the line at all. See
 * `whenNothingShipped`. Derived straight from the snapshot — NOT
 * from `buildLimits`, whose per-model cost folds the gauges don't need — so the
 * `/metrics` path can recompute it cheaply on every scrape (see the route).
 */
export function limitsGauges(
  sources: WindowSnapshots,
  nowSec: number,
): RateLimitGaugeInput | undefined {
  // The same "already reset -> no gauge" rule the filter below applies, so the
  // `stale` flag cannot describe a source whose window emits nothing. Without
  // this, `claudeusage_ratelimit_stale` went to 1 off a fossil five-hour blob
  // that contributed no gauge at all — a false alert for as long as the file
  // sat on disk.
  const emits = (w: RateWindow | null | undefined): boolean => !!w && w.resetsAt > nowSec;
  const meta = snapshotMeta(
    sources,
    nowSec,
    {
      fiveHour: emits(sources.fiveHour?.fiveHour),
      sevenDay: emits(sources.sevenDay?.sevenDay),
    },
    // No gauge, no `stale` sample. See `whenNothingShipped`.
    "nothing",
  );
  if (!meta) return undefined;
  const windows = ([
    ["five_hour", sources.fiveHour?.fiveHour ?? null],
    ["seven_day", sources.sevenDay?.sevenDay ?? null],
  ] as const)
    // An already-reset window describes the previous window — no gauge for it.
    .filter(([, w]) => w && w.resetsAt > nowSec)
    .map(([window, w]) => ({
      window,
      usedRatio: w!.usedPercentage / 100,
      resetsInSeconds: Math.max(0, w!.resetsAt - nowSec),
    }));
  return { stale: meta.stale, windows };
}
