// A per-week record of what the seven-day gauge read, and what we had spent
// when it read that.
//
// The weekly budget is back-extrapolated as `spend ÷ used%` (`estimateLimit`,
// limits.ts). Every past week's SPEND is in the DB; every past week's USED %
// was never written down — `data/ratelimits/<host>.json` is overwritten in
// place, so the moment a week rolls over its percentages are gone and its
// budget becomes unrecoverable (one equation, one unknown). That is why a
// multi-week view can only price old weeks with the CURRENT week's estimate,
// which drifts with the model mix.
//
// So: record the pairs as they happen. Same shape as `calibrate.ts`, which
// keeps per-week fitted budgets for the Fable gauge — past windows are kept and
// never rewritten, so a week-over-week change in the derived budget is visible
// rather than smoothed away.
//
// A FILE, not a table, deliberately. `data/usage.db` is DERIVED — the repo
// reconstructs it from the JSONL transcripts — and these percentages are the
// one datum in the dashboard that no rebuild can reproduce. They belong in
// storage that a re-ingest cannot take with it, next to the calibration history
// that is irrecoverable for the same reason.
//
// Nothing reads this yet. It is a recorder: the multi-week sawtooth it exists
// for needs two weeks of it on disk before there is anything honest to draw.

import { existsSync, readFileSync, renameSync } from "node:fs";
import { WINDOW_MATCH_TOLERANCE_SECONDS } from "./calibrate";
import { writeJsonAtomic } from "./jsonfile";
import {
  bestSnapshotFor,
  frozenByAnchorWindow,
  readSnapshotsFrom,
} from "./ratelimits";
import { PROJECTION_MIN_USED_PCT, weeklyWindowFor } from "./limits";
import { DEFAULT_PROVIDER, type ClaudeAccount, type QuotaProvider } from "./providers";
import type { SqliteStore } from "./store";

/** One reading: the gauge said `pct`%, and we had spent `spentUSD` by then. */
export interface WeeklyGaugePoint {
  /** The status-line capture this came from (ISO 8601). */
  at: string;
  /** The reported `seven_day.used_percentage` — whole percent, 0-100. */
  pct: number;
  /**
   * Our measured all-models spend from the run's `spendBasis` to `at`, in this
   * dashboard's list-price USD. Frozen at record time on purpose: it is half of
   * a pair, and re-deriving it later against a re-priced DB would silently
   * change what the pct was paired WITH.
   */
  spentUSD: number;
}

/**
 * One RUN of readings — normally a whole seven-day window, but a mid-window
 * counter reset ends one run and opens another (see `verdict`).
 */
export interface WeeklyGaugeWeek {
  /** The window's EFFECTIVE start (`weeklyWindowFor`), ISO 8601. */
  windowStart: string;
  /** The window's reset instant when known (ISO 8601). */
  resetsAt: string | null;
  /**
   * The instant every `spentUSD` in this run is measured FROM, so a point is
   * self-describing rather than implicitly keyed to `windowStart`.
   *
   * They are the same thing for an ordinary run. They differ for exactly one
   * reason, and it is the reason this field exists: after an out-of-band
   * counter reset Anthropic's percentage restarts while `resets_at` — and so
   * our derived `windowStart` — does not move, which makes spend-since-
   * `windowStart` measure a quantity the new percentages are no longer about.
   * (Recording it anyway is not a small error: on the production record it
   * implied a $71 403 weekly budget against a real ~$3 518.) A run opened by a
   * reset is therefore based at the PREVIOUS run's last capture — the reset
   * happened somewhere between that instant and this one, which the one-minute
   * tick bounds to about a minute of spend.
   *
   * So: `spendBasis !== windowStart` marks a run that began at a counter reset.
   */
  spendBasis: string;
  points: WeeklyGaugePoint[];
}

export interface WeeklyGaugeRecord {
  weeks: WeeklyGaugeWeek[];
}

/**
 * The record of a non-personal subscription, beside the personal one:
 * `data/weekly-gauge.json` → `data/weekly-gauge.work.json`. Separate files, since
 * two accounts' percentages in one run would read as counter resets.
 */
export function accountGaugePath(path: string, account: ClaudeAccount): string {
  return path.replace(/(\.json)?$/, (ext) => `.${account}${ext}`);
}

export function emptyGaugeRecord(): WeeklyGaugeRecord {
  return { weeks: [] };
}

/**
 * The run a new reading belongs to: among the entries whose window matches, the
 * one with the MOST RECENT reading. Several can match — a counter reset opens a
 * second run against the same window (see `verdict`), and the ±6h tolerance
 * admits a window start that has wobbled — and the one still being written to
 * is by definition the one whose last capture is newest.
 *
 * NOT "the last one in the array". `record.weeks` is sorted by `windowStart`,
 * which orders runs by the window they belong to and says nothing about when
 * each was written: a run opened after the window start moved BACKWARD (an
 * operator removing a `weeklyWindowStartISO` clamp) sorts before the run it
 * succeeds. Reading array order as recency there returned the stale run
 * forever, so every subsequent tick saw a drop and opened yet another run —
 * 1 440 a day at the deployed tick, in the one file nothing can rebuild.
 */
export function latestRun(
  weeks: readonly WeeklyGaugeWeek[],
  windowStartISO: string,
): WeeklyGaugeWeek | null {
  const target = Date.parse(windowStartISO) / 1000;
  let best: WeeklyGaugeWeek | null = null;
  let bestAt = "";
  for (const w of weeks) {
    const start = Date.parse(w.windowStart) / 1000;
    // A run opened by a counter drop is based at the drop, not at the window
    // start it nominally belongs to. Once that drop is DECLARED (weeklyreset.ts)
    // the window start moves to the reset instant — days from the run's own
    // key — so matching the key alone orphaned the run and opened a duplicate
    // beside it on the next tick (measured: three runs for one window, the
    // third with the orphan's spendBasis). The basis is the run's other name —
    // but only INSIDE the run's own window: a drop within six hours of the
    // rollover would otherwise answer to the NEXT window's start too, and that
    // window's first run would be based hours before it began (fix round 1 of
    // #190 shipped exactly that; caught by the verify pass).
    const basis = Date.parse(w.spendBasis) / 1000;
    // A hand-written run may carry no resetsAt (`recordGaugePoint` fills it
    // in on the next append); its window still ends a week after it starts.
    const resetsAt = w.resetsAt ? Date.parse(w.resetsAt) / 1000 : start + 7 * 86400;
    const byKey = Math.abs(start - target) <= WINDOW_MATCH_TOLERANCE_SECONDS;
    const byBasis =
      Math.abs(basis - target) <= WINDOW_MATCH_TOLERANCE_SECONDS &&
      target >= start &&
      target < resetsAt;
    if (!byKey && !byBasis) continue;
    // An empty run has no reading to be recent; it loses to any run that has
    // one, and to a later empty run only by position.
    const at = w.points.length ? w.points[w.points.length - 1]!.at : "";
    if (!best || at >= bestAt) {
      best = w;
      bestAt = at;
    }
  }
  return best;
}

/**
 * Whether a drop from `fromPct` to `toPct` is big enough to be a counter
 * reset rather than a stale reading: at least 10 points, or down to half or
 * less by at least 3. Measured 2026-10-19 on the production record: 26 stale
 * drops of 1–7 points, none by half; the real resets fell 57 (58→1) and 97
 * (100→3). The 3-point floor keeps a one-point dip at 2 % from being "half".
 * A real reset smaller than this is missed and must be declared by hand.
 */
export function isCounterReset(fromPct: number, toPct: number): boolean {
  const drop = fromPct - toPct;
  return drop >= 10 || (drop >= 3 && toPct <= fromPct / 2);
}

/** What `recordGaugePoint` would do with a reading — see `recordGaugePoint`. */
type Verdict = "append" | "open-run" | "skip";

function verdict(
  run: WeeklyGaugeWeek | null,
  pct: number,
  at: string,
): Verdict {
  if (!run || !run.points.length) return "open-run";
  const last = run.points[run.points.length - 1]!;
  // Against the run's HIGHEST reading, not merely its last: a hand-edited or
  // hand-merged file can hold points out of order, and a reading below a
  // percentage already recorded is not new information in either case.
  const top = run.points.reduce((m, p) => Math.max(m, p.pct), -1);
  if (pct === top) return "skip";
  // Its capture must move forward — checked BEFORE the drop below: a stale
  // reading under an older capture opened a run on every tick (139 runs on the
  // production record), since its run never became the latest and the next
  // tick saw the same drop again. The selector picks by advancement or newest API
  // turn, not by which file was written last, so with two hosts a higher percentage
  // can also arrive under an older capture ts — and recording that would pair
  // a bigger `pct` with a SMALLER `spentUSD`, since spend is measured to the
  // capture. Skipping costs one step and self-heals on the next fresher tick.
  if (at <= last.at) return "skip";
  // A DROP IS A COUNTER RESET, not a bad reading. Percentages only climb within
  // a window — that is the assumption the selector's advancement ordering
  // rests on — so the only thing that lowers one is Anthropic resetting the
  // account's counters mid-window, which leaves `resets_at` (and therefore our
  // derived window start) exactly where it was. Refusing the reading would
  // silently end the record for the rest of that week; opening a fresh run
  // keeps recording and shows the reset for what it is. See
  // `docs/rate-limits.md` on `weeklyWindowStartISO`, the operator's other half
  // of this event: once that clamp is set, the new run's spend is measured from
  // the reset instant and its pairs are sound again.
  // Only a reset-sized drop, though (`isCounterReset`): a small one is a
  // stale reading, and opening a run for it re-bases the week's spend.
  if (pct < top) return isCounterReset(top, pct) ? "open-run" : "skip";
  return "append";
}

/**
 * Append one reading to the run it belongs to, and return the point written —
 * or null when there was nothing new to write. A run is a stretch of
 * monotonically increasing readings against one spend basis: normally one per
 * weekly window, plus one more each time a counter reset splits a window.
 *
 * ONE POINT PER DISTINCT PERCENTAGE, not one per capture. The gauge reports
 * whole percent, so a week has at most 101 distinct readings while the tick
 * that feeds this runs every minute — ~10 000 captures a week, 99% of them
 * repeating the previous one. What the repeats would add is the spend at which
 * a step ENDED; the next step's entry already pins that to within one tick.
 *
 * Spend arrives as a CALLBACK rather than a number because the instant to
 * measure it from is part of what this function decides (`spendBasis`), and
 * because measuring it is the expensive half — a week-long `usageBetween` on
 * the production DB — which a reading that turns out to be a repeat should
 * never pay for.
 */
export function recordGaugePoint(
  record: WeeklyGaugeRecord,
  windowStartISO: string,
  resetsAtISO: string | null,
  reading: { at: string; pct: number },
  spendSince: (basisISO: string) => number,
): WeeklyGaugePoint | null {
  const run = latestRun(record.weeks, windowStartISO);
  const what = verdict(run, reading.pct, reading.at);
  if (what === "skip") return null;
  if (what === "open-run") {
    // A run opened by a DROP is based at the previous run's last capture, not
    // at the window start it nominally belongs to — see `spendBasis`. A run
    // opened because the window is new has no predecessor and starts there.
    const previous = run?.points[run.points.length - 1];
    const spendBasis = previous ? previous.at : windowStartISO;
    const point = { ...reading, spentUSD: spendSince(spendBasis) };
    record.weeks.push({
      windowStart: windowStartISO,
      resetsAt: resetsAtISO,
      spendBasis,
      points: [point],
    });
    // Sorted for a reader's benefit only. Nothing here may depend on the order:
    // `latestRun` picks by recency precisely because this key cannot express it.
    record.weeks.sort((a, b) => a.windowStart.localeCompare(b.windowStart));
    return point;
  }
  const point = { ...reading, spentUSD: spendSince(run!.spendBasis) };
  // Refreshed even when the run already existed: `resetsAt` is nullable for
  // hand-written files, and a run opened from one gains the real instant here.
  if (resetsAtISO) run!.resetsAt = resetsAtISO;
  run!.points.push(point);
  return point;
}

/**
 * How far past the reported integer an interpolation may run. A tick is only
 * recorded when a status line fires, so an idle machine (or a missed refresh)
 * can leave the record a step behind while spend keeps arriving; without a
 * ceiling the card would claim a percent the gauge has not reported crossing.
 * 0.9 is the largest value that still cannot round to the next integer.
 */
const FINE_PCT_MAX_OVERRUN = 0.9;

/**
 * How many steps below the reported integer the anchor may sit. 1, i.e. the
 * reported step itself or the one under it — the two states that occur in a
 * healthy system, since the record is written by the ingest tick and the
 * snapshot read per request, so either can be one step ahead of the other.
 *
 * THE RECORDER GAP is what this refuses. The anchor is the highest step at or
 * below the reported integer *however far below*, and `$/pp` is that step's
 * CUMULATIVE average — so a tick loop that is down from 2 % to 10 % (asleep,
 * launchd stopped, status line quiet) anchors on a cheap early point and
 * extrapolates wildly: against the open week's real `(1, $23.15)`, a reported 10
 * at $350 of spend computes 15.1. Clamping that is worse than refusing it,
 * because a clamped value still looks like a measurement: it prints a hard
 * `10.9`, and then `11.9`, `12.9`, … for every step until a fresh point lands —
 * a digit documented as worth a few tenths, emitted as a fabricated constant.
 *
 * NOT a threshold on how far the raw figure overshoots, which was the first
 * shape of this guard and was wrong. Overshoot is normal: `$/pp` is a weekly
 * average, so any step that burns faster than average overshoots by
 * construction, and the real record's 96 → 97 step ($58.30 against a $34.74
 * average) overshoots by 1.68 — the worst in that window. A magnitude threshold
 * tight enough to catch the gap also cuts the digit off partway through ordinary
 * expensive steps, which makes it flicker between `96.9%` and `96%`. Distance
 * separates the two cases cleanly; magnitude does not.
 */
const FINE_PCT_MAX_ANCHOR_LAG = 1;

/**
 * How far past the reported integer the RAW figure may land before the reading
 * is refused rather than clamped, GIVEN an adjacent anchor. This is the second
 * failure the clamp hides, and distance cannot see it: `anchor.spentUSD` is
 * frozen at record time while `spentNow` is measured live, so anything that
 * re-prices or back-fills rows inside the anchor's span moves one half of the
 * pair and not the other. A 5 % `pricing.ts` uplift is ~$150 across a full
 * week's anchor — about 4 pp of gauge — from an anchor that is perfectly
 * adjacent.
 *
 * 3 is chosen against what the real record actually contains, and the margin is
 * NOT uniform across the week. Measured on `data/weekly-gauge.json`:
 *
 *   * over the 2026-08-04 window's 81 → 99 band, the adjacent-anchor overshoot
 *     spans 0.39 - 1.68, and an anchor one step behind reaches at most 1.84;
 *   * near the floor it is much looser, because `$/pp` is a CUMULATIVE average
 *     and at 10 % that average rests on a handful of steps. The open week's
 *     `(1, $23.15) → (2, $94.43)` is an adjacent-anchor overshoot of 3.08 — over
 *     this threshold — and although those two points are themselves below the
 *     floor, the same instability lives just above it.
 *
 * So in the 10-25 % band a week that starts light and then opens a heavy
 * campaign can trip this and show the integer. That is the intended
 * degradation, not a defect: the reading it withholds would have been a clamped
 * `reported + 0.9`. Do not read "backstop against a mis-priced pair" as "never
 * fires in normal use" — high in the week it does not, low in the week it can.
 */
const FINE_PCT_MAX_DISAGREEMENT = 3;

/**
 * The weekly gauge to ONE DECIMAL, or null when there is nothing honest to
 * interpolate from.
 *
 * The digit is DERIVED. Anthropic publishes this gauge quantised to whole
 * percent, so there is no finer figure to un-round, and the card's own
 * "left of ~$5,103.75 (est.)" cannot supply one either — `estimateLimit`
 * defines that budget as `spent ÷ (usedPct/100)`, so dividing spend back into
 * it returns the reported integer at any precision. The extra digit therefore
 * comes from a `$ per percentage point` that does NOT move with the current
 * integer: the spend measured at the instant each 1% step was first reported,
 * which is what this file has been recording all along.
 *
 *   pct = anchor.pct + (spend_now − anchor.spentUSD) ÷ (anchor.spentUSD / anchor.pct)
 *
 * The derivation, the circularity it sidesteps, what the digit is worth and
 * where it saturates are measured in `docs/rate-limits.md` ("The one-decimal
 * weekly reading") rather than repeated here.
 *
 * Three rules keep it from contradicting the integer it refines, and they are
 * the part a reader of THIS function needs in front of them:
 *
 *   * clamped into `[reported, reported + FINE_PCT_MAX_OVERRUN]`, in both
 *     directions, since the record can lag the snapshot by up to a tick;
 *   * refused outright — never clamped, which would emit a fabricated constant
 *     — when the anchor is more than `FINE_PCT_MAX_ANCHOR_LAG` steps stale, or
 *     when the raw figure overshoots by more than `FINE_PCT_MAX_DISAGREEMENT`;
 *   * refused at a reported 100 outright, rather than capped there — see the
 *     guard for why a cap is the wrong shape.
 *
 * Spend arrives as a callback for the same reason as in `recordGaugePoint`: the
 * instant to measure from is the RUN's `spendBasis`, which after a mid-window
 * counter reset is not the window start, and only this function knows which run
 * it picked. It also lets the caller answer cheaply — `buildLimits` already
 * holds the spend for the ordinary basis and hands it back without a second
 * week-long query.
 */
export function interpolateGaugePct(
  record: WeeklyGaugeRecord | null,
  windowStartISO: string,
  reportedPct: number,
  spendSince: (basisISO: string) => number,
): number | null {
  // ROUNDED FIRST, and everything below works from `reported` rather than the
  // argument. `usedPercentage` is NOT an integer by type: `parseWindow`
  // (ratelimits.ts) accepts whatever number the status line put there and
  // neither rounds nor clamps it, and a real snapshot on disk carries
  // `"used_percentage": 7.000000000000001` — one ULP off, from the producer's
  // own `ratio * 100`. At magnitude 100 that same arithmetic gives
  // `99.99999999999999`, which is under 100 by less than a ULP and would sail
  // through a `>= 100` gate into a clamp whose ceiling is `reported + 0.9`,
  // printing "100.9% used" beside a bar pinned at 100. Rounding here closes that
  // whole class rather than the one instance of it, and it is the CORRECT round
  // regardless: `limitCard` colors and sizes from `Math.round(usedPct)`, so a
  // digit derived from any other integer could disagree with the card it sits on.
  const reported = Math.round(reportedPct);
  if (!record || !(reported >= PROJECTION_MIN_USED_PCT)) return null;
  // A FULL gauge has no next step to interpolate toward, so there is no digit to
  // add — `reported + anything` is a share of a bounded allowance larger than
  // the allowance, and clamping it to a flat 100 instead would print "100.0%"
  // as a constant for the rest of the week, which is the same fabricated-reading
  // failure `FINE_PCT_MAX_ANCHOR_LAG` exists to refuse. The card says "100%".
  if (reported >= 100) return null;
  const run = latestRun(record.weeks, windowStartISO);
  if (!run) return null;
  // The most advanced step AT OR BELOW what the gauge is reporting now. Not
  // simply the last point: the record is written by the ingest tick and the
  // snapshot is read per request, so either can be a step ahead of the other,
  // and anchoring above the reported integer would extrapolate from a step the
  // card is not showing.
  let anchor: WeeklyGaugePoint | null = null;
  for (const p of run.points) {
    if (p.pct > reported || !(p.pct > 0) || !(p.spentUSD > 0)) continue;
    if (!anchor || p.pct > anchor.pct) anchor = p;
  }
  if (!anchor) return null;
  // A stale anchor is refused before any spend is measured — the reading cannot
  // be rescued, so it must not cost a query either.
  if (reported - anchor.pct > FINE_PCT_MAX_ANCHOR_LAG) return null;
  const spentNow = spendSince(run.spendBasis);
  // Spend below the anchor's means the two are not measuring the same thing
  // (a re-priced DB, a re-ingest, an operator's window clamp landing between
  // the two reads). Refuse rather than print a decimal that runs backwards.
  if (!(spentNow >= anchor.spentUSD)) return null;
  const usdPerPct = anchor.spentUSD / anchor.pct;
  const fine = anchor.pct + (spentNow - anchor.spentUSD) / usdPerPct;
  // Refused BEFORE the clamp, never after it: clamping a raw figure that has run
  // far past the ceiling does not recover a reading, it prints `reported + 0.9`
  // and keeps printing it.
  if (fine > reported + FINE_PCT_MAX_DISAGREEMENT) return null;
  const clamped = Math.min(Math.max(fine, reported), reported + FINE_PCT_MAX_OVERRUN);
  // One decimal, fixed at the source, so every reader of the payload shows the
  // same digit and none of them has to know what the honest precision is.
  return Math.round(clamped * 10) / 10;
}

/**
 * Take this tick's reading, if there is one worth taking, and persist it.
 * Returns the point that was appended, or null when nothing was.
 *
 * The gates START from the ones `/api/limits` applies to the same snapshot, so
 * the record cannot contain a percentage the gauge would have refused to show:
 * no seven-day window, a window whose reset has passed (its percentage
 * describes the PREVIOUS window — `win()`'s "no ghost data" rule), or a payload
 * `frozenByAnchorWindow` judges dead.
 *
 * One gate is STRICTER here than on the display, because the record stores a
 * pair the display never forms — see `frozenByAnchorWindow` at the call below.
 *
 * Spend is measured to the CAPTURE instant rather than to now, so both halves
 * of the pair describe the same moment. Two sub-tick skews remain and neither
 * is worth chasing: the payload can lag its own capture by up to one API turn,
 * and a turn written to its transcript after this tick's ingest lands in the
 * next point instead. Both are single-turn errors against a weekly budget of
 * $3 518 (measured 2026-08-09 off `/api/limits`), i.e. far under the $35 that
 * one step of the gauge's own whole-percent quantisation is worth.
 *
 * `held` is a CACHE, not the authority. It is what makes the ~99% of ticks that
 * record nothing cost nothing, and it is re-read from disk before any write,
 * because the file is the authority and this process is not its only possible
 * writer: a hand-started `bun run` beside the launchd job (a standing gotcha in
 * this repo), an operator restoring a copy, a hand-edit. Serialising a stale
 * in-memory record over any of those would delete history that cannot be
 * rebuilt.
 *
 * `held` adopts the file only AFTER a successful save. On a failed write it
 * stays deliberately stale, still believing the point is unrecorded, so the
 * next tick tries again — adopting first meant a single EACCES dropped that
 * percentage step for good, and the gauge only passes each one once.
 */
export function sampleWeeklyGauge(
  store: SqliteStore,
  dirs: string[],
  now: Date,
  held: WeeklyGaugeRecord,
  path: string,
  weeklyWindowStartISO?: string,
  /** Whose spend is paired with the percentage; `dirs` and `path` must be its own. */
  provider: QuotaProvider = DEFAULT_PROVIDER,
): WeeklyGaugePoint | null {
  const nowSec = Math.floor(now.getTime() / 1000);
  // The WEEKLY-bearing selection, the same one `/api/limits` reads for that
  // card: the record and the gauge on screen must not disagree about the
  // account's percentage.
  const snap = bestSnapshotFor(readSnapshotsFrom(dirs), nowSec, "sevenDay", weeklyWindowStartISO);
  if (!snap?.sevenDay) return null;
  if (snap.sevenDay.resetsAt <= nowSec) return null;
  // ...and not a payload `frozenByAnchorWindow` refuses. That is the rule this
  // gate has always applied, unchanged from before selection went per-window,
  // and it is HELD HERE ON PURPOSE rather than improved.
  //
  // The record stores a pair the display never forms: a percentage against the
  // spend measured to the capture ts. Its gate therefore wants to know whether
  // those two halves describe one moment, which is a different and harder
  // question than "which payload should the card show". Three rules were tried
  // for it in one sitting and each was refuted by a boundary case rather than
  // by a design argument, so the question was split out to its own plan. Until
  // that lands, the record accepts exactly what it accepts today; what this
  // change gives it is a better-chosen snapshot to apply the rule to.
  if (frozenByAnchorWindow(snap, nowSec)) return null;

  const { weeklyStartIso, weeklyResetSec } = weeklyWindowFor(
    snap,
    nowSec,
    weeklyWindowStartISO,
  );
  const at = new Date(snap.ts * 1000).toISOString();
  const pct = snap.sevenDay.usedPercentage;
  // Cheap gate first, against the cache. All but ~100 ticks a week stop here,
  // and everything past it — a file read, a week-long spend query, a write — is
  // the expensive part: measured on the production DB, a recorded tick is 10 ms
  // and a rejected one 1 ms.
  if (verdict(latestRun(held.weeks, weeklyStartIso), pct, at) === "skip") return null;

  const onDisk = loadWeeklyGaugeRecord(path);
  const resetsAtISO = weeklyResetSec ? new Date(weeklyResetSec * 1000).toISOString() : null;
  const point = recordGaugePoint(onDisk, weeklyStartIso, resetsAtISO, { at, pct }, (basis) =>
    // Sub-cent precision is real here (a point can be minutes into a run), but
    // float tails are not: they only make the file unreadable.
    Math.round(store.usageBetween(basis, at, undefined, provider).costUSD * 1e6) / 1e6,
  );
  if (!point) {
    // The cache said "record this" and the file disagreed, so the file has
    // moved on under us — adopt it, and stop paying for this reading.
    held.weeks = onDisk.weeks;
    return null;
  }
  saveWeeklyGaugeRecord(path, onDisk);
  held.weeks = onDisk.weeks;
  return point;
}

function parsePoint(v: unknown): WeeklyGaugePoint | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (typeof o.at !== "string") return null;
  if (typeof o.pct !== "number" || !Number.isFinite(o.pct)) return null;
  if (typeof o.spentUSD !== "number" || !Number.isFinite(o.spentUSD)) return null;
  return { at: o.at, pct: o.pct, spentUSD: o.spentUSD };
}

/** Parse a record file's text. Throws on anything it cannot vouch for. */
export function parseWeeklyGaugeRecord(text: string): WeeklyGaugeRecord {
  const obj: unknown = JSON.parse(text);
  if (!obj || typeof obj !== "object" || !Array.isArray((obj as any).weeks)) {
    throw new Error("weekly-gauge file must be an object with a weeks array");
  }
  const weeks: WeeklyGaugeWeek[] = [];
  for (const w of (obj as any).weeks as unknown[]) {
    if (!w || typeof w !== "object") throw new Error("weekly-gauge week must be an object");
    const o = w as Record<string, unknown>;
    if (typeof o.windowStart !== "string") {
      throw new Error("weekly-gauge week needs a windowStart");
    }
    if (!Array.isArray(o.points)) throw new Error("weekly-gauge week needs a points array");
    const points: WeeklyGaugePoint[] = [];
    for (const p of o.points as unknown[]) {
      const point = parsePoint(p);
      if (!point) throw new Error("malformed weekly-gauge point");
      points.push(point);
    }
    weeks.push({
      windowStart: o.windowStart,
      resetsAt: typeof o.resetsAt === "string" ? o.resetsAt : null,
      // Absent in a file written before runs carried an explicit basis, and in
      // a hand-written one: those runs are keyed to their window start, which
      // is exactly what `spendBasis` defaulted to.
      spendBasis: typeof o.spendBasis === "string" ? o.spendBasis : o.windowStart,
      points,
    });
  }
  weeks.sort((a, b) => a.windowStart.localeCompare(b.windowStart));
  return { weeks };
}

/** `<path>.corrupt-<epoch>`, with a counter when that name is already taken. */
function asideName(path: string, at: number): string {
  const base = `${path}.corrupt-${at}`;
  if (!existsSync(base)) return base;
  // Two corruptions inside one millisecond, or two processes racing. `rename`
  // overwrites, and overwriting the previous aside would destroy the bytes this
  // whole dance exists to keep.
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!existsSync(candidate)) return candidate;
  }
}

/**
 * Load the record, or an empty one when the file doesn't exist yet.
 *
 * A FILE THAT DOES NOT PARSE IS MOVED ASIDE to `<path>.corrupt-<epoch>` and the
 * record starts over. Starting over cannot mean deleting: the next point would
 * otherwise put a one-point record where a quarter's history used to be, and no
 * re-ingest can rebuild it. The aside keeps the bytes for a hand-repair and
 * makes the loss visible in a directory listing rather than only in a log line
 * that has scrolled away.
 *
 * A FILE THAT CANNOT BE READ AT ALL THROWS INSTEAD. The distinction matters
 * because this now runs on every recording tick rather than once at startup: an
 * EACCES or EIO blip says nothing about the contents, and renaming an intact
 * record out from under its own filename would turn a transient failure into an
 * operator chore. The tick's own catch logs and skips; the next one retries and
 * finds the file exactly where it left it. (Boot handles this the same way —
 * see the call site in `server.ts`.)
 */
export function loadWeeklyGaugeRecord(path: string): WeeklyGaugeRecord {
  if (!existsSync(path)) return emptyGaugeRecord();
  const text = readFileSync(path, "utf8");
  try {
    return parseWeeklyGaugeRecord(text);
  } catch (e) {
    const aside = asideName(path, Date.now());
    try {
      renameSync(path, aside);
      console.error(`unparseable weekly-gauge file ${path} -> ${aside}:`, e);
    } catch (moveErr) {
      // Nothing else to try, and the caller must still get a record. Say so at
      // full volume: the next recorded point will overwrite the bad file.
      console.error(
        `unparseable weekly-gauge file ${path} AND it could not be moved aside ` +
          `— the next recorded point will overwrite it:`,
        e,
        moveErr,
      );
    }
    return emptyGaugeRecord();
  }
}

export function saveWeeklyGaugeRecord(path: string, record: WeeklyGaugeRecord): void {
  writeJsonAtomic(path, record);
}
