// The LIVE panel's rendering, lifted out of `webclient.ts` (live-nesting PR 2).
//
// WHY IT IS ITS OWN MODULE. `webclient.ts` is the browser ENTRY point, and it
// used to boot at module scope: importing it ran a route render and installed
// two polling timers, so a test that imported it painted a page, started
// fetching `/api/live` every 10s and never let the process exit. That is why
// the panel had no DOM test at all until this split, and why the nesting tree —
// the first part of this panel with real state (an expansion set, a click
// handler that routes four ways across a node the poll keeps) — could not be
// landed without pulling it out first. (The boot has since moved behind
// `mount()`, so the entry point is importable too — but this module stays the
// panel's home, and the one-way rule below is what keeps it testable.)
//
// The rule this module lives by: it imports NOTHING from `webclient.ts`. One
// import back would drag the entry point's module scope into every test that
// touches a row. Everything it needs is either here, in the pure helpers of
// `live-format.ts` / `format.ts`, or passed in as an argument.
//
// The one exception to "no state": the two module-scope Sets below, which are
// the panel's own UI state and survive the 10s re-render on purpose. `liveNode`
// — the panel element currently on screen — is NOT here: it is poll-loop state
// and stays with the poll loop in `webclient.ts`, which reaches back in through
// `setLiveRepaint`.

import { formatUsd, MD_TABLE, modelLabel, parseTableText, usdCentsDrawn } from "./format";
import type { MdTableText } from "./format";
import { readPref, writePref } from "./pref";
import {
  liveContextLeftPct,
  liveDuration,
  liveFolds,
  liveProjectedPct,
  liveQuietMs,
  liveStateLabel,
  reaperNote,
} from "./live-format";
import {
  IDLE_FOLD_MS as LIVE_IDLE_FOLD_MS,
  MAX_AGENTS_SEEN,
  MAX_SIGNAL_SKEW_MS,
  MAX_TOOL_RING,
} from "./livestate";
// The one width question this module asks, and it asks it in the CLICK HANDLER
// rather than at render time — see `liveRow`'s twisty branch. It comes from
// `webshared.ts` and not from `webclient.ts` because of the one-way rule above.
import { DEFAULT_PROVIDER, type Provider } from "./providers";
import { phoneViewport } from "./webshared";
// TYPE ONLY, and the rule is structural rather than stylistic: `plans.ts` is the
// browser-safe half of the plan join (its fs half lives in `plandir.ts`
// precisely so this import can exist), and taking the TYPE keeps even that out
// of the bundle. The strip's rendering rules live here, in the renderer.
import type { LivePlanStrip } from "./plans";

// --- Payload types (mirrors of the server's JSON) ----------------------------

interface LimitEstimate {
  costBudgetUSD: number;
  costRemainingUSD: number;
  tokenBudget: number;
  tokenRemaining: number;
}
/**
 * The hour-by-hour model's answer for one window (mirror of `Projection` in
 * `projection.ts`), or null on `Pace.projection` when none was run.
 *
 * A FAITHFUL mirror, `p10`/`p90` included — and both are optional because the
 * band is WEEKLY-CARD ONLY. `band()` in `projection.ts` is a separate function
 * from `project()`, and only the weekly call site in `limits.ts` splices its
 * result onto the projection it returns. The Fable gauge deliberately ships
 * without one: every coverage figure behind the band's width was measured on the
 * all-models weekly window, while the Fable curve runs against a calibrated
 * `(budget − offset)/100` divisor whose landing error has never been backtested.
 * So a renderer must treat the pair as present-or-absent, never as guaranteed.
 *
 * TWO SHAPES A RENDERER MUST HANDLE, both documented on the server type and
 * neither one an error case:
 *
 *   * `landing` is UNBOUNDED ABOVE — measured at 176 and 349 against the real
 *     corpus on a window two hours old, and rising without bound as the budget
 *     `usdPerPct` was back-extrapolated from shrinks. Cap the BAR, print the
 *     NUMBER; the payload is deliberately not clamped.
 *   * `points` has a SINGLE entry when the window's reset has already passed —
 *     the anchor at `now` and nothing to draw a segment with.
 */
export interface Projection {
  /** Cumulative percent by instant, `[epochMs, percent]`. `[0]` is `now`. */
  points: Array<[number, number]>;
  /** Cumulative percent at the reset. Not clamped — may exceed 100 by a lot. */
  landing: number;
  /** Whole epoch ms the curve crosses 100%, or null if it never does. */
  emptyAt: number | null;
  status: "ok" | "tight" | "over";
  /** $/h over the hours that actually burned this window. */
  ratePerRunningHour: number;
  /** $/h you may spend per RUNNING hour for the rest of the window. */
  sparePerRunningHour: number;
  /**
   * The hours that normally cost nothing, as merged `[startMs, endMs)` epoch
   * ranges across the window. The chart shades them so a flat stretch in the
   * projection reads as a night rather than as a stalled model. Only the server
   * can compute it — the profile behind it is four weeks of hourly spend.
   *
   * NOT the field to read: `Limits.quietHours` carries the same ranges outside
   * this block, so it survives the quantisation gate that withholds the whole
   * projection for the first 48 h of a quiet week — where this copy is simply
   * not there. This one is the FALLBACK, for a payload written before that field
   * existed.
   *
   * EPOCHS rather than the model's own 168 hour-of-week SLOT flags, so that a
   * browser in a different zone from the server shades the same instants
   * instead of the same array indices (a Los Angeles browser against an Oslo
   * server rotated the slot array by nine and shaded the curve's steepest
   * segments). May be **absent** on a payload written by an older server: treat
   * missing or empty as "no shading", never as a reason not to render.
   */
  dark?: Array<[number, number]>;
  /**
   * The P10 edge of the landing band, `[epochMs, percent]` on the SAME instants
   * as `points`. Present on the weekly card's projection and nowhere else (see
   * the type's header); absent, too, on a payload written by an older server.
   *
   * A measured 0.89 interval labelled 0.80 — the width is the resampler's
   * week-to-week spread convolved with the model's own landing error, and
   * `test/projection.test.ts` gates it (pooled ≥ 0.70, every week and every
   * leave-one-week-out holdout ≥ 0.50, median landing span ≤ 45 pp).
   */
  p10?: Array<[number, number]>;
  /** The P90 edge — see `p10`; the two are always present or absent together. */
  p90?: Array<[number, number]>;
}
/** Burn-rate pacing for one window (see `pace.ts`); null when it can't be projected. */
export interface Pace {
  elapsedSeconds: number;
  elapsedFraction: number;
  remainingSeconds: number;
  avgPctPerHour: number;
  allowancePctPerHour: number;
  recentPctPerHour: number | null;
  /** "recent" = measured over the window's tail; "average" = whole-window mean. */
  basis: "recent" | "average";
  projectedEndPercentage: number;
  /** Same projection off the whole-window average (what the bar's tick implies). */
  averageProjectedEndPercentage: number;
  exhaustsInSeconds: number | null;
  status: "ok" | "tight" | "over";
  allowanceUSDPerHour: number | null;
  recentUSDPerHour: number | null;
  allowanceTokensPerHour: number | null;
  recentTokensPerHour: number | null;
  /**
   * The hour-by-hour model for this window — the weekly all-models window and
   * the Fable gauge (which shares its reset), and null on the 5-hour window,
   * on a weekly window whose budget could not be back-extrapolated yet, and on
   * the Fable gauge whenever the weekly window it borrows its reset from is
   * itself absent.
   *
   * ADDITIVE. Every field above keeps its straight-line-rate value whether or
   * not this is populated, so a card reads it to adopt the model and ignores it
   * to keep drawing what it draws today.
   */
  projection: Projection | null;
}
export interface LimitWindow {
  usedPercentage: number;
  /**
   * `usedPercentage` refined to one decimal — DERIVED (spend-interpolated
   * between two of the whole-percent steps the status line reports), never
   * reported. Clamped into `[round(usedPercentage), round(usedPercentage) + 0.9]`
   * — rounded because `usedPercentage` is not integral by type (the status line
   * has produced `7.000000000000001`) and because `round` is what a card prints
   * and colors from, so a reader may use this in place of the integer without
   * the two contradicting each other.
   *
   * `null` whenever there was nothing honest to refine with: below the
   * low-gauge floor, at a full 100, before this window's first recorded step, on
   * a reading the record disagrees with, and on every window but `sevenDay`. See
   * `interpolateGaugePct` (weeklygauge.ts) and `docs/rate-limits.md`.
   */
  usedPercentageFine: number | null;
  resetsAt: number;
  resetsInSeconds: number;
  /**
   * Epoch-SECONDS start of the window `usedPercentage` was measured over —
   * `fiveHourWindowFor` / `weeklyWindowFor`'s EFFECTIVE start, which on the
   * weekly window is `max(resetsAt − 7 d, weeklyWindowStartISO)`.
   *
   * A client that needs the window's start must read this and never re-derive
   * `resetsAt − span`: an out-of-band reset clamps the weekly start forward
   * without moving `resetsAt`, and the spend before the clamp is not in
   * `usedPercentage` either. Re-deriving puts a chart's own arithmetic on a
   * wider window than the gauge it is drawn beside.
   */
  windowStartSec: number;
  estimate: LimitEstimate | null;
  pace: Pace | null;
  /**
   * Weekly window only: Fable spend a confirmed Fable-only reset took out of
   * the all-models counter (`[windowStartSec, atSec)`), which `estimate`
   * already leaves out. Null or absent when nothing was discounted.
   */
  fableDiscard?: { atSec: number; costUSD: number; totalTokens: number } | null;
}
/**
 * THE OPENCODE MONTHLY BUDGET BLOCK — the one quota figure the dashboard can
 * report under the provider switch's other side.
 *
 * It exists because the subscription behind opencode's rows meters model usage
 * at the vendors' own API LIST PRICE against a monthly dollar allowance, which
 * is the unit `src/pricing.ts` already folds every row into. That is what makes
 * this a gauge and not a decoration: `spentUSD` and `budgetUSD` are the same
 * currency, measured the same way, so `usedPercentage` is a real fraction.
 *
 * It is NOT the Claude quota's shape and deliberately does not borrow its
 * vocabulary. There is no snapshot behind it (nothing external reports it — it
 * is folded from this database), no 5-hour sibling, and no back-extrapolated
 * budget: the budget is CONFIGURED (`config.opencodeMonthlyBudgetUSD`) and the
 * spend is measured, where every Claude window has it the other way round.
 *
 * Null — or absent, on a payload from an older server — whenever there is no
 * budget configured. Missing and null both mean "draw the `n/a` cards", never
 * an error.
 */
export interface OpencodeBudget {
  /** The configured allowance, in list-price dollars per calendar month. */
  budgetUSD: number;
  /**
   * Spend since local midnight on the 1st: `measuredUSD`, plus `reported.gapUSD`
   * when the seat's own figure was typed in.
   */
  spentUSD: number;
  /** Measured opencode spend since local midnight on the 1st, list price. */
  measuredUSD: number;
  /**
   * The seat's own reading for this month (`config.opencodeReportedUSD`), or
   * null when none was given. `gapUSD` is that reading minus what opencode had
   * measured by `at`: spend the seat metered that opencode never saw (Copilot
   * code review, for one). Signed, so a reading under the fold pulls the gauge
   * down. Optional: absent on a payload from an older server.
   */
  reported?: { usd: number; at: string; gapUSD: number } | null;
  /** Raw tokens behind `spentUSD` — the hover figure, not a second gauge. */
  totalTokens: number;
  /** `spentUSD / budgetUSD * 100`, UNCLAMPED: past the cap it reads past 100. */
  usedPercentage: number;
  /** `budgetUSD - spentUSD`, which goes negative once the cap is passed. */
  remainingUSD: number;
  /**
   * Local midnight on the 1st, as an ISO instant — the window's lower bound.
   *
   * NOT a date to print. It is a UTC rendering of a LOCAL midnight, so east of
   * UTC its first ten characters name the last day of the previous month. Use
   * `windowStartDate` for anything a reader sees.
   */
  windowStart: string;
  /** Local midnight on the 1st of NEXT month, ISO — the window's upper bound. */
  windowEnd: string;
  /**
   * `windowStart` as the LOCAL calendar date (`YYYY-MM-DD`) — the form to show
   * a reader, resolved server-side for the reason `windowStart` cannot be
   * sliced into one.
   */
  windowStartDate: string;
  /** Seconds until `windowEnd`, for the card's corner countdown. */
  resetsInSeconds: number;
  /**
   * How much of the calendar month has elapsed, 0-1 — the even-burn tick.
   *
   * Top-level rather than read off `pace`, because it outlives it: this is a
   * POSITION ("where should I be right now"), correct from the first second of
   * the month, and it stays present through the window in which `pace` is
   * deliberately withheld.
   */
  elapsedFraction: number;
  /**
   * Burn-rate pacing over the month (`pace.ts`), or **null** for the first
   * `PACE_MIN_ELAPSED_SECONDS` (48 h) of the month.
   *
   * That null is the common case on the 1st and 2nd, not an error state: a rate
   * measured over a slice with no night in it, projected across up to 744
   * remaining hours, rendered `running out` on an ordinary morning's spend. See
   * `PACE_MIN_ELAPSED_SECONDS` in `opencode-budget.ts` for the measurements. A
   * client draws the gauge, the spend line and the tick regardless, and only
   * the projection ghost and the verdict wait.
   *
   * Its `projection` is always null: the hour-by-hour model was backtested on
   * Claude's weekly window and has no arm for a month of another provider's
   * spend.
   */
  pace: Pace | null;
}
/**
 * The /api/limits envelope.
 *
 * It travels with the live types rather than staying in `webclient.ts` because
 * a live row reads it — the "% by reset" chip projects this session's burn
 * against the account's 5-hour window — and the extraction rule above forbids
 * reaching back for it. `LimitWindow` / `Pace` / `LimitEstimate` come along as
 * its parts; `webclient.ts` imports all four back for the limits panel.
 */
export interface Limits {
  codexFiveHour?: Limits["codex"];
  codex?: {
    capturedAt: string;
    ageSeconds: number;
    stale: boolean;
    usedPercentage: number;
    resetsAt: number;
    resetsInSeconds: number;
    windowMinutes: number;
    planType: string | null;
    model: string | null;
    tokens: {
      input: number;
      cachedInput: number;
      output: number;
      reasoningOutput: number;
      total: number;
    } | null;
  } | null;
  /**
   * The opencode provider's monthly budget gauge (`OpencodeBudget`), or null
   * when none is configured. **Optional**: absent on a payload from an older
   * server, and absent and null are the same instruction — draw the `n/a`
   * cards the switch drew before this field existed.
   *
   * TOP-LEVEL, beside `codex`, rather than inside `snapshot`: `snapshot` is the
   * Claude status line's own capture and everything under it describes that
   * blob's freshness. This block is folded from the database on the request, so
   * it has no capture time and no staleness to report.
   */
  opencodeBudget?: OpencodeBudget | null;
  /**
   * The hours this account normally does not work, as merged `[startMs, endMs)`
   * EPOCH ranges across the weekly window — the same ranges as
   * `Projection.dark`, and the same reading (a flat stretch is a night, not a
   * stalled model), but shipped outside the projection so the quantisation gate
   * cannot take them: they do not depend on the gauge.
   *
   * Prefer this over `snapshot.sevenDay.pace.projection?.dark`, which is only
   * present in the states the gate lets a curve through. **Optional**: absent on
   * a payload written by an older server, and `[]` on any window without a live
   * `sevenDay`. Missing and empty both mean "no shading", never an error.
   */
  quietHours?: Array<[number, number]>;
  snapshot: {
    host: string;
    capturedAt: string;
    ageSeconds: number;
    /** Server-side judgment: old capture OR a frozen idle-session blob. */
    stale: boolean;
    modelId: string;
    modelDisplay: string;
    /** Absent on a payload from an older server. */
    fiveHourReported?: boolean;
    fiveHour: LimitWindow | null;
    sevenDay: LimitWindow | null;
  } | null;
  /**
   * Out-of-band weekly counter resets (`weeklyreset.ts`): the one declared for
   * this window, and a drop the gauge record has seen that nobody has
   * confirmed. Absent on a payload from an older server.
   */
  weeklyReset?: {
    declared: { at: string; declaredAt: string } | null;
    suggested: { at: string; seenAt: string; fromPct: number | null; toPct: number } | null;
    /** A declared Fable-only reset that narrows this window. Absent on an older server. */
    fableDeclared?: { at: string; declaredAt: string } | null;
  };
  fable: {
    windowStart: string;
    alignedToLimit: boolean;
    /** True when the window start is clamped past `resetsAt - 7d` by a declared reset. */
    windowStartOverridden?: boolean;
    /** True when a declared Fable-only reset narrowed `windowStart` past the weekly start. */
    fableReset?: boolean;
    totalTokens: number;
    totalCostUSD: number;
    fableTokens: number;
    fableCostUSD: number;
    tokenShare: number;
    costShare: number;
    estimate: {
      budgetUSD: number;
      offsetUSD?: number;
      /** "calibrated" = fitted from GUI points; "config" = static seed values. */
      source?: "calibrated" | "config";
      estimatedUsedPercentage: number;
      estimatedRemainingUSD: number;
      pace: Pace | null;
    } | null;
    /** GUI calibration state for the current window (null before any point). */
    calibration: { points: number; lastAt: string | null; lastPct: number | null } | null;
  };
}
/**
 * ONE SENTENCE ON THE PANEL, whoever said it: the session's own `said` and each
 * subagent's are this shape, and one function draws both (`liveSentence`).
 *
 * `text` CAN NOW CONTAIN NEWLINES (the prose payload). The server stopped
 * flattening them — `sanitizeProse` in `agent-prose.ts` — because 88.3% of the
 * loop's newest lines and 99.6% of a subagent's carry one and the collapse was
 * destroying the structure before this end ever saw it. THIS IS THE PR THAT
 * RENDERS IT: `.live-say` is no longer a text node under a two-line clamp — it
 * holds a `.live-say-clip` of real block elements built by `liveProseFragment`,
 * clamped to the reader's chosen depth. The line's `title` still carries the
 * SOURCE text, where newlines are not collapsed because an attribute does not
 * collapse them, so the hover box remains the place the raw line survives
 * whatever the renderer decided.
 *
 * `skipped` AND `truncated` ARE REQUIRED SINCE live-uniform PR 4, which is the
 * diff that gave them meaning — they shipped OPTIONAL for one PR precisely so
 * this file's "required and `| null`" rule would not put `skipped: null,
 * truncated: false` into 33 fixtures describing fields no code path touched.
 *
 * WHAT EACH IS ACTUALLY READ FOR, stated exactly, because an earlier draft of
 * this paragraph claimed the renderer "closes an open fence on `truncated`" and
 * it does not — `liveProseFragment` infers an unterminated fence from the TEXT,
 * which is strictly better information (a sentence can be truncated by the line
 * cap with every fence closed, and the flag cannot tell those apart):
 *
 *   * `skipped` draws the blob chips, and its emptiness decides whether an empty
 *     `text` is a sentence at all (`liveSaid`).
 *   * `truncated` is the TOOLTIP's, and only the tooltip's: it is what lets the
 *     hover box say the server cut this text rather than leaving the reader to
 *     parse an ellipsis that the model may well have typed itself. That is a
 *     small consumer, and it is a real one — the field was write-only until this
 *     was noticed in review.
 *
 * `text` MAY BE EMPTY, AND ONLY WHEN `skipped` IS NOT. A turn that was a code
 * block and nothing else — 18.0% of what this panel draws — arrives as
 * `{ text: "", skipped: [{lang: "json", bytes: 230}] }` and renders as one chip.
 * `liveSaid` is the single place that judgement is made; nothing else may test
 * `said.text` for emptiness and conclude there is no sentence.
 */
export interface LiveSaid {
  text: string;
  atIso: string;
  /**
   * Fenced blocks the server dropped ahead of the text, in the order they
   * appeared. `[]` means the skip ran and found nothing; `null` means the skip
   * did not run at all, which is only true of a server older than PR 4 and is
   * why the field is nullable rather than merely possibly-empty.
   */
  skipped: { lang: string; bytes: number }[] | null;
  /** The server cut this text short — a cap fired, or a markup walk-back did. */
  truncated: boolean;
}
// Mirrors the /api/live envelope (server.ts + livestate.ts). The LIVE layer is
// the only panel that isn't retrospective: it is fed by status-line heartbeats
// from every machine, ~10s apart, and says what is running RIGHT NOW.
export interface LiveSession {
  sessionId: string;
  /**
   * The view of the provider switch this row belongs to (`claude` or
   * `claude-work`). Absent from an older server, which reads as `claude`.
   */
  corpus?: string;
  /** Normalized project path from the session's own rows, or a cwd basename. */
  project: string | null;
  /** The project is the provisional cwd fallback (no ingested rows yet). */
  projectPending: boolean;
  title: string | null;
  model: string | null;
  cwd: string | null;
  /**
   * The zmx/supacode session this row runs inside (live-attach Tier 1), or null
   * for a session that is not under one — and for every row of a payload that
   * predates the field. Half of the attach link; the host's `attachBase` is the
   * other half, and without BOTH the row renders no link at all.
   */
  zmxSession?: string | null;
  /** Percent of the context window CONSUMED (so remaining is 100 - this). */
  contextPct: number | null;
  contextTokens: number | null;
  sessionCostUSD: number | null;
  sessionDurationMs: number | null;
  /**
   * NULLABLE since live-agents v2 PR 6 — a deliberate client-type change, not
   * an additive one. An EVENT-ONLY row is a session the hooks told us about
   * that has never rendered a status line (the normal state of an idle mac pro
   * session), so it has no heartbeat clock at all. Null means "this pipe has
   * never delivered", never "long ago".
   */
  lastHeartbeatIso: string | null;
  lastHeartbeatAgeSeconds: number | null;
  /**
   * When the hooks first told us about this session ("armed since"), or null.
   *
   * NOT optional: the server emits it on every row, and the `· no hooks` marker
   * is rendered on `=== null`. Typed with a `?` it would have compared
   * `undefined === null` — false — on any payload that ever dropped the field,
   * and the marker would have vanished silently rather than failed loudly.
   */
  hooksFirstSeenIso: string | null;
  /** When they last did. Held apart from the above: a quiet armed host emits nothing. */
  lastEventIso: string | null;
  /**
   * This row's `idle` was DECAYED rather than told — every event that would have
   * ended the turn was lost, so the verdict is this dashboard's guess again.
   */
  inferred?: boolean;
  /**
   * `PreCompact` fired and nothing has closed it out yet — the compaction chip.
   *
   * Told, not guessed. It replaced a chip that fired on "context ≤ 15%
   * remaining", which was a guess at a threshold this dashboard does not know,
   * built on a number an event-only row does not report at all.
   */
  compactionPending?: boolean;
  /**
   * The tool this session's main loop is on, and a one-line summary of its
   * input (`Bash` / `bun test`) — PR 8's tool tail. Null between turns.
   */
  toolName?: string | null;
  toolSummary?: string | null;
  /**
   * The last thing this session's main loop SAID — the model's own words,
   * server-sanitized and capped at `SENTENCE_MAX_CHARS` (1000), its newlines preserved and
   * RENDERED since live-uniform PR 4 (see
   * `LiveSaid`) — with the instant it wrote them.
   *
   * Served for EVERY live session the server does not judge FOLDED (live-row v3
   * PR 4 lifted the old "delegating sessions only" gate, along with the query
   * filter behind it). A folded ghost is one line by definition, and prose over
   * an unauthenticated route is not shipped to rows that cannot render it. The
   * fold is the same RULE as the client's, not the same verdict — the two
   * `folded`s run on different clocks and can disagree at the boundary.
   *
   * NULL is the honest and ordinary answer, not an error: a session with no
   * ingested prose yet, one whose last line survived sanitizing as nothing at
   * all, one whose stored timestamp is unparseable, and every folded row. A null
   * draws NO sentence line — never a blank one.
   *
   * REQUIRED AND `| null`, not optional (live-row v3 PR 4 fix round). This is
   * one of the six fields the campaign made load-bearing, and the harness's
   * type guard is only real for the ones the type insists on: an optional field
   * that `routes.ts` stopped emitting would still typecheck everywhere. The
   * server always emits it, null or value, so the type says so.
   */
  said: LiveSaid | null;
  /**
   * WHICH PLAN this session is executing, and where in it — the strip under the
   * row (`plan-overview · PR 2 of 6 · round 2 · leg 3 of 3`).
   *
   * OPTIONAL FOR THE CLIENT, NOT FOR THE SERVER, and the asymmetry is the point.
   * `routes.ts` always emits the key — `plan: null` on a host with no `planDir`,
   * which `docs/api.md` states and `test/routes.test.ts` pins with an `in` check
   * — so the optionality is here for the OTHER readers of this type: a fixture, a
   * replayed payload, an older server on the far end of a cross-machine sync.
   * Both spellings mean the same thing to the renderer, which is what lets it
   * have one branch instead of two.
   *
   * NULL IS THE COMMON ANSWER even where it is configured: the strip is gated on
   * the session having dispatched an implementation-class subagent, so an ad-hoc
   * session that implements directly shows nothing, and a session that merely
   * read a plan file shows nothing by design.
   */
  plan?: LivePlanStrip | null;
  /**
   * How many MAIN-LOOP tool calls the server has seen at or after `said.atIso`
   * — the honesty counter beside the narration, since a sentence said a second
   * ago and one said twenty tool calls ago read identically.
   *
   * NULL is UNKNOWN and nothing else: no sentence to count from (`said` null,
   * same gate), a ring that cannot vouch for the sentence's aftermath (the
   * minutes after a restart — the ring is memory-only, the tail beside it is
   * restored from disk), or a sender clock too far from the server's to
   * compare. **A null is not a zero**: `0` is a claim — the ring was watching
   * and the loop did nothing — and it is the reading that would justify calling
   * the row blocked. Render the two differently or the field is pointless.
   *
   * A LOWER BOUND by construction (hook POSTs are fire-and-forget) and capped
   * at 64, the size of the ring behind it — draw a 64 as `64+`.
   *
   * REQUIRED AND `| null` — see `said` above for why these six fields are not
   * optional.
   */
  toolsSince: number | null;
  /**
   * How many tool calls this session's main loop has made SINCE ITS CURRENT
   * PROMPT — the count the tool tail draws INSTEAD of the input summary.
   *
   * Anchored server-side to the session's last `UserPromptSubmit`, in the
   * sender's own clock. NOT to `stateSinceIso` beside it, which is what the
   * first version used and is a state-transition stamp on the server's clock:
   * a permission prompt or a decay to idle re-anchored it, so blocked and
   * decayed rows read `0 tools` by construction, and a clock-skewed sender read
   * a wrong number rather than none. The row's `working 4m` and this count are
   * therefore near-siblings rather than the same span — close enough to read
   * together, and not claimed to be identical.
   *
   * Unlike `toolsSince` it costs no database read (a memory ring against a
   * memory stamp), which is why it is present on every live session rather than
   * only the delegating ones.
   *
   * NULL is UNKNOWN, never zero — a dashboard restarted mid-turn (ring and
   * anchor are both dropped on restart), a session that has not yet been seen
   * to take a prompt, or a sender whose clock puts its turn before this
   * server's record of it. The row falls back to the input summary rather than
   * drawing a count it cannot stand behind. Saturates at 64.
   *
   * REQUIRED AND `| null` — see `said` above for why these six fields are not
   * optional.
   */
  toolsThisTurn: number | null;
  state: "needs-attention" | "working" | "idle";
  /** When the CURRENT state began — what "working 4m" counts from. */
  stateSinceIso: string;
  /**
   * The CLI hook's own message, sanitized and capped, while the session is
   * waiting for a human ("Claude needs your permission to use Bash"). Null in
   * every other state, and absent from a payload that predates PR 4.
   */
  attentionMessage?: string | null;
  /**
   * This session was working for a while and then stopped — a hint shown for
   * the first few minutes of the idle spell, never a claim that it finished.
   */
  finishedHint?: boolean;
  /** Server-clock ms of the last counter movement; null if never observed. */
  lastAdvancedAtMs: number | null;
  /**
   * Server-clock ms when ANY signal last vouched for this session; null when
   * this server process has never observed it move. Null is the ghost profile,
   * not a fresh age — see `liveQuietMs`.
   */
  lastActiveAtMs: number | null;
  /**
   * Measured $/h over the last 15 min; null when the session is younger, has no
   * ingested rows at all, or is a folded-away ghost the server didn't measure.
   */
  burnPerHour: number | null;
  /**
   * Subagents this session is running right now, plus the ones that returned in
   * the last few minutes (live-agents PR 3). Transcript-derived, so it lags the
   * host's ingest like every other DB-derived figure on this panel — the host
   * group's "synced host" note already covers that for the whole group.
   * Optional: a payload from a server that predates PR 3 has no field at all.
   */
  agents?: LiveAgentRow[];
}
/** One delegated subagent of a live session, as a row in its parent's tree. */
export interface LiveAgentRow {
  agentId: string;
  /** Null only pre-ingest, or for a legacy transcript with no link yet. */
  agentType: string | null;
  skill: string | null;
  /**
   * What the launching call asked this agent to do ("review:correctness") —
   * the one thing that tells three simultaneous `opus-finder` rows apart.
   * Null is ordinary, not an error: the column is forward-only, and a
   * SYNCHRONOUS agent is not linked to its launch line until it returns. A
   * missing label renders as NOTHING — never a placeholder, never an empty
   * quoted string; the row is complete without it. Absent entirely from a
   * payload that predates live-nesting PR 5.
   */
  description?: string | null;
  model: string | null;
  state: "running" | "just-finished";
  tokens: number;
  costUSD: number;
  startedAt: string;
  /**
   * This agent's OWN tool tail (live-nesting PR 1), from the hook events its
   * parent's session id delivered. Null for an agent on an unarmed host, for
   * one whose `SubagentStop` has landed, and for one nothing has been heard
   * from in half an hour (the read-side age-out) — never "stale but shown".
   */
  toolName: string | null;
  toolSummary: string | null;
  /**
   * How many tool calls this agent has been observed making since this server
   * first heard from it (live-row v3 PR 2) — the count `liveCountChip` draws.
   *
   * NULL IS UNKNOWN AND DRAWS NOTHING: an agent on an unarmed host, one whose
   * first call has not arrived, one nothing has been heard from in half an hour,
   * and every agent in the minutes after a dashboard restart (the counter is
   * memory-only and stripped from the disk mirror). Never `0` — the entry
   * behind the number is created BY a call — and never an em dash: a row with
   * no count says nothing rather than saying "unknown" in the space where a
   * number goes.
   *
   * REQUIRED AND `| null`, not optional (live-row v3 PR 4 fix round): the
   * server always emits it, and an optional field the server stopped emitting
   * would still typecheck in the geometry harness that exists to catch exactly
   * that drift.
   */
  toolCount: number | null;
  /**
   * The last thing THIS SUBAGENT said, as the model wrote it —
   * server-sanitized and capped at `SENTENCE_MAX_CHARS` (1000), its newlines rendered since the
   * prose payload (see `LiveSaid`), with the instant it wrote it (live-row v3
   * PR 4).
   *
   * READ OFF THE AGENT'S OWN `agent-<id>.jsonl`, not out of the database: the
   * `message_text` table holds MAIN-LOOP prose only, so this is the one narration
   * on the panel that costs the server a file read (`AgentProseReader` — bounded,
   * cached and capped, see its header). Same field name and same shape as the
   * session's `said`, because they are the same statement about different actors
   * and the panel draws them through one node.
   *
   * NULL IS ORDINARY, roughly half the time, and is NOT an error: 18% of live
   * instants have no agent prose at all yet, the reader's window can miss the
   * newest line on a fast writer, and an agent whose own transcript could not be
   * resolved has no sentence by construction. The row draws NO line — never a
   * blank one, and never the parent's words.
   *
   * REQUIRED AND `| null` — see `toolCount` above for why these six campaign
   * fields are not optional.
   */
  said: LiveSaid | null;
  /**
   * How many of THIS AGENT's tool calls the server has seen at or after
   * `said.atIso` — the honesty clause in the sentence's tooltip, and the
   * per-agent twin of the session's `toolsSince`.
   *
   * NULL IS UNKNOWN AND RENDERS AS NO CLAUSE: no sentence to count from, no
   * counter entry (an unarmed host, or the minutes after a restart — the map is
   * dropped from the disk mirror), a sentence older than the window this server
   * has been watching, or a sender clock too far ahead to compare. **A null is
   * not a zero**: `0` is the claim "it has done nothing since it spoke".
   *
   * A LOWER BOUND (hook POSTs are fire-and-forget) that SATURATES at 64, the size
   * of the ring behind it — draw a 64 as "64 or more", never as an exact count.
   *
   * REQUIRED AND `| null` — see `toolCount` above for why these six campaign
   * fields are not optional.
   */
  toolsSince: number | null;
}
export interface LiveHost {
  host: string;
  sessions: LiveSession[];
  /** How late this host's DB-derived figures are (never 0 — local ingest lags too). */
  signalLagSeconds: number;
  /** True only for an rsync'd remote: the case worth a caveat in the panel. */
  synced: boolean;
  /**
   * This machine's ttyd base URL (`config.liveAttach`), or null when the
   * dashboard knows of none — in which case no row in this group gets an attach
   * link, however many of them are under zmx. Absent on a payload that predates
   * live-attach.
   */
  attachBase?: string | null;
  /**
   * The PR 7 pid sweep's last pass on this host — null on every field until one
   * reports, and absent entirely from a payload that predates the reaper. The
   * panel's only witness to a sweep that has stopped running, a refused >50%
   * valve, or an exempted mass reap; see `reaperNote`.
   */
  lastReaperIso?: string | null;
  reaperExamined?: number | null;
  reaperReaped?: number | null;
  reaperRefused?: boolean | null;
  reaperExemption?: string | null;
  /** This host's own told-idle retention (24 h covered, ~90 min uncovered). */
  toldIdleAfterSeconds?: number | null;
}
export interface Live {
  generatedAt: string;
  /** How long an UNARMED (no hook events ever) row survives heartbeat silence. */
  staleAfterSeconds: number;
  /** The sibling bound: how long a row the HOOKS told us about survives silence. */
  toldIdleAfterSeconds?: number;
  /**
   * The shorter told-idle bound the server applies on a host with NO reaper
   * covering it (routes.ts). Nothing on this panel reads it — it is here
   * because `/api/live` sends it and this interface is the client's statement
   * of the wire shape; a fixture typed against it (scripts/measure-live-row.ts)
   * would otherwise have to drop a field the real payload carries.
   */
  toldIdleNoReaperSeconds?: number;
  unaliasedHosts: string[];
  hosts: LiveHost[];
}

// --- DOM + label helpers -----------------------------------------------------

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) node.append(c);
  return node;
}

/** Short project label: last path segment (keep it readable in the table). */
export function projectLabel(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1]! : p;
}

/**
 * How long this session has been quiet, or null when nothing has ever seen it
 * move. Sorting, folding and the fold header all read this ONE clock, so the
 * "quiet up to 3h" summary and the rows underneath it cannot contradict each
 * other the way they did when the header counted from `lastAdvancedAtMs` and
 * the rows from `stateSinceIso`.
 */
export function quietMs(s: LiveSession, nowMs: number): number | null {
  return liveQuietMs(s.lastActiveAtMs, nowMs);
}

/** Projection wrapper: pulls the four numbers `liveProjectedPct` needs off the limits payload. */
export function projectedPct(s: LiveSession, lim: Limits | null): number | null {
  const w = lim?.snapshot?.fiveHour;
  return liveProjectedPct(
    s.burnPerHour,
    w?.pace?.basis ?? null,
    w?.resetsInSeconds ?? null,
    w?.estimate?.costBudgetUSD ?? null,
  );
}

/**
 * A projected percentage as this panel prints it: one decimal under 1 %, whole
 * numbers above.
 *
 * Two places render this figure — the row's cost tooltip and the panel head's
 * summed chip — and they were formatting it with the same inline ternary twice.
 * The row's copy then had to `replace(" by reset", "")` its own suffix back off
 * a string it had just built, which is a good sign the FORMAT and the LABEL had
 * been welded together. They are separate here: this returns the number.
 */
function livePctText(p: number): string {
  return p < 1 ? p.toFixed(1) : String(Math.round(p));
}

/**
 * This row's attach URL — the host's ttyd, opened straight onto the session's
 * own zmx window — or null when the row cannot have one.
 *
 * BOTH halves are required and neither is guessable: the base is the host's
 * `config.liveAttach` entry, the name is what that session's heartbeat carried.
 * Missing either renders NOTHING — no placeholder and no dead link, because a
 * link to a ttyd that isn't running is worse than no link.
 *
 * `encodeURIComponent` even though the server already holds the name to
 * `[A-Za-z0-9._-]`: this is the one string on this panel that becomes part of a
 * URL rather than a text node, and the escaping belongs where the URL is built
 * rather than one validator away in another process.
 *
 * The SCHEME is checked here for the same reason, and the check is deliberately
 * the crude one. `parseConfig` already refuses anything that is not an http(s)
 * URL — but that is a rule in another process, enforced at a different time,
 * and this function is what actually produces an `href`. A client that is safe
 * only while a server-side validator stays exactly as strict as it is today is
 * not safe; `javascript:`, `data:` and `vbscript:` all fail `startsWith("http")`
 * whatever the config ever comes to allow.
 *
 * CASE-FOLDED FIRST, and that is not decoration: URL schemes are
 * case-insensitive, and `parseConfig` now parses with `new URL` instead of a
 * lowercase-only regex, so `HTTP://host:7681` is a base this function will
 * really be handed. A bare `startsWith("http")` would drop the link for it and
 * the row would render nothing, with a correct config, for no stated reason.
 */
export function liveAttachUrl(
  base: string | null | undefined,
  zmxSession: string | null | undefined,
): string | null {
  if (!base || !zmxSession || !base.toLowerCase().startsWith("http")) return null;
  return `${base.replace(/\/+$/, "")}/?arg=${encodeURIComponent(zmxSession)}`;
}

/** Row order within a host: waiting for a human, then working, then idle. */
export function liveStateRank(state: LiveSession["state"]): number {
  return state === "needs-attention" ? 0 : state === "working" ? 1 : 2;
}

// --- Panel state that survives the 10s swap ----------------------------------

/** Which host groups have their idle fold open (per host, survives re-renders). */
export const liveFoldOpen = new Set<string>();

/**
 * Which host groups have their REAPER REPORT tapped open — phone width only,
 * where a healthy report is collapsed to a one-word chip and its prose (a
 * `title`, which a touch screen cannot hover) is revealed as a line under the
 * host header. Keyed by host name, pruned against every payload
 * (`pruneLiveExpansion`), and a Set rather than a Map because the default here
 * IS uniform: every report starts closed, so absent and closed mean the same
 * thing — the same reasoning `liveFoldOpen` above rests on, and the reason
 * `liveTreeOpen` below could not use it.
 */
export const liveReaperOpen = new Set<string>();

/**
 * Which sessions have their subagent list expanded past the cap — the `+N more`
 * row's state, keyed by session id and pruned against every payload (see
 * `pruneLiveExpansion`).
 */
export const liveAgentsExpanded = new Set<string>();

/**
 * Which sessions the reader has TOUCHED the twisty on, and what they chose
 * (live-nesting PR 4). Pruned against every payload, like the set above.
 *
 * A MAP, and the value is the whole point — this state has THREE values, not
 * two:
 *
 *   * absent  — untouched, so the block follows the default below;
 *   * `true`  — the reader opened it;
 *   * `false` — the reader closed it.
 *
 * A membership Set cannot tell "absent because nobody has touched it" from
 * "absent because the reader closed it", so a collapsed block whose session
 * still has a running agent would re-open on the next 10s render — the reader's
 * click undone by the poll, four times a minute. (`liveFoldOpen` gets away with
 * a Set because its default is uniformly closed, so absent and closed mean the
 * same thing there. This default is not uniform.)
 *
 * THREE THINGS RETURN AN ENTRY TO "untouched", and between them they are why a
 * choice cannot outlive the thing it was made about:
 *
 *   * the session leaves the payload (`pruneLiveExpansion`);
 *   * the session reports NO agents at all — the wave boundary, in `liveRow`:
 *     the choice was made about a fan-out that has since been torn down, and
 *     the next one, hours later, must not start silently folded;
 *   * the reader toggles back to what the default would have given anyway (the
 *     block handler) — an exact undo is an undo, not a new standing order.
 *
 * KEYED BY SESSION ID, so the corrupt-mirror case where two hosts report the
 * SAME session id draws two blocks that share one entry: collapsing either
 * collapses both. Left as is — a duplicated id is a broken payload the panel
 * already renders twice, and the alternative (keying by host+id) would make the
 * duplicate look like two independent sessions, which is worse.
 */
export const liveTreeOpen = new Map<string, boolean>();

/**
 * THE NARRATION PREFERENCE (live-row v3 PR 4): whether rows draw their sentence
 * line at all.
 *
 * DEFAULT ON, and stored only when the reader turns it OFF — `readPref` answers
 * `null` both for "nothing stored" and for "storage is blocked" (a private
 * window, a locked-down profile), and defaulting ON makes those two the same
 * harmless answer. The stored value is the two-state `"0"`/`"1"` the rest of
 * this app uses rather than a word, for the same reason.
 *
 * WHAT OFF MEANS, exactly, because it is a layout promise and not just a hidden
 * string: every row is ONE LINE, and every COUNT is still there. The preference
 * turns off narration, not measurement — a reader who finds the model's prose
 * distracting still gets `12 tools`, which is the number the panel is scanned
 * for. It is read through `liveSaid`, the single place the payload's `said`
 * becomes a rendered line, so nothing can draw one behind its back. (One line
 * is SUPPRESSED behind its back, and only in CSS: at <= 560px the phone block
 * hides a `main loop` sentence on a row that draws an attention message, so the
 * message can have the line. The line is still rendered; it is not displayed.)
 *
 * THE WAIT CHIP IS THE ONE THING THAT DOES GO, and the honest statement of this
 * promise names it. The chip is gated on the sentence in `liveMainRow` — the
 * quiet cell it would sit beside already says `waiting on 2 subagents` in words,
 * and two accounts of one wait on one line is what the gate prevents. So with
 * narration off the CHIP disappears and the CELL carries the wait instead: the
 * fact survives at the same x, in a different voice. "Every count still drawn"
 * is true of counts; it was never true of the wait chip, and a doc that said
 * "still gets 12 tools and waiting on 4" was wrong about the second half.
 *
 * A MODULE-SCOPE LET, refreshed only by the toggle: the panel repaints every
 * 10 s and re-reading `localStorage` per row per repaint is a synchronous
 * storage hit on the hot path for a value that changes when a human clicks.
 */
export const LIVE_NARRATION_PREF = "liveNarration";
let narrationOn: boolean = readPref(LIVE_NARRATION_PREF) !== "0";

/** Is the sentence line drawn? See `LIVE_NARRATION_PREF`. */
export function liveNarrationOn(): boolean {
  return narrationOn;
}

/**
 * Flip the preference and persist it. Exported for the panel head's toggle and
 * for the tests, which are the only two callers there should ever be — a row
 * that set this while rendering would be a paint with a side effect.
 */
export function setLiveNarration(on: boolean): void {
  narrationOn = on;
  writePref(LIVE_NARRATION_PREF, on ? "1" : "0");
}

/**
 * Is this session's tree drawn open?
 *
 * THE DEFAULT IS THE STATE OF ITS AGENTS, not a constant: a session with
 * something still running is the thing this panel exists to show, and a fan-out
 * that has entirely returned is history — it collapses to one line and says how
 * many it was. The reader's own choice overrides it from the first click and
 * for as long as the session lives.
 *
 * The default costs nothing to be generous with because expansion does no work:
 * every agent row is already in the payload and already rendered by
 * `renderLivePanel`, so an open block fetches nothing an open block would not.
 *
 * `narrow` IS FORWARDED, NOT RE-DERIVED. This function's whole default half is
 * `liveTreeDefaultOpen` below, and the width has to reach it: a widened
 * `liveTreeExpanded` that called the one-argument form would answer "open" at
 * phone width and undo the change it is part of.
 */
export function liveTreeExpanded(
  sessionId: string,
  agents: LiveAgentRow[],
  narrow = false,
): boolean {
  const chosen = liveTreeOpen.get(sessionId);
  if (chosen !== undefined) return chosen;
  return liveTreeDefaultOpen(agents, narrow);
}

/**
 * The default half of `liveTreeExpanded`, on its own — what an UNTOUCHED block
 * of these agents draws as.
 *
 * Split out because the toggle needs it too: a click that lands back on the
 * default deletes the entry instead of writing it, so an exact undo restores
 * "untouched" rather than pinning the block for the life of the session. Its
 * WIDE arm is carried to the handler through the twisty's own
 * `data-twisty-default-wide` (this render's desktop answer), never recomputed
 * from the closure's stale payload; its NARROW arm is not carried at all,
 * because the handler re-derives the width itself at tap time and the narrow
 * answer is the constant `false`. See `toggleTwisty` in `liveRow`.
 *
 * A PHONE DEFAULTS CLOSED, WHATEVER IS RUNNING (the phone campaign's PR 4), and
 * the argument is height rather than taste. Measured at 393x852 against
 * `scripts/measure-live-row.ts --phone`: the corpus's two open fan-outs were
 * 302px and 362px of a 752px screen, so ONE of them was most of the screen and
 * the six-row panel summed to 1180px. A phone reader opens this panel to see
 * WHICH sessions are alive, not what each one's third finder is running — and
 * the collapsed chip beside the title says how many are behind it, which is the
 * scan a thumb actually does. The reader's own tap still overrides it (see the
 * persistence note in `liveRow`'s handler).
 *
 * `narrow` IS AN ARGUMENT, NOT A `matchMedia` CALL IN HERE, and that is the
 * whole reason this function stays testable: one boolean is derived per render
 * at the two `renderLivePanel` call sites in `webclient.ts` and threaded down,
 * so a test pins the RENDER's width by passing it rather than by emulating a
 * viewport. IT DEFAULTS TO TODAY'S ANSWER — every existing caller keeps the
 * desktop behaviour it had, and a desktop render's answer is unchanged by
 * construction.
 *
 * EXACTLY ONE CALLER IN `liveRow` PASSES IT: the tree decision, through
 * `liveTreeExpanded`. `liveTwisty` makes a second, independent call and passes
 * NOTHING, on purpose — what it writes into the DOM is the width-independent
 * answer, and the handler recombines it with a fresh `phoneViewport()`. That
 * asymmetry replaced a "both callers must pass the same value" rule, which was
 * true of the render and silently false of a reader who rotated the phone
 * between the render and the tap.
 */
export function liveTreeDefaultOpen(agents: LiveAgentRow[], narrow = false): boolean {
  if (narrow) return false;
  return agents.some((a) => a.state === "running");
}

/**
 * How many subagent rows a block shows before the rest collapse behind `+N more`.
 *
 * Six, not the four the old chip row fit: these are full-width rows now, and an
 * orchestrator's fan-out of six is the exact shape this panel exists to show in
 * one piece.
 */
export const LIVE_AGENT_ROW_MAX = 6;

/**
 * The ceiling on the EXPANDED list — "show me all of them" still has a floor
 * under the page.
 *
 * `+N more` used to expand to `agents` with no bound at all, on the assumption
 * that the server's own per-session cap (32) was the limit. It isn't this
 * panel's limit: the payload is another machine's, the cap there has been raised
 * once already, and one pathological session must not be able to push every
 * other host off the screen. Above this the `+N more` row says how many it is
 * not drawing rather than quietly stopping.
 */
export const LIVE_AGENT_EXPANDED_MAX = 40;

/**
 * Repaint the panel from the payload already in hand.
 *
 * Registered by `webclient.ts`, which owns `liveNode` (the element on screen)
 * and therefore owns the swap. The `+N more` toggle needs a repaint and cannot
 * do it itself: rebuilding the block with a hand-rolled `replaceWith` would
 * detach the node the poll loop holds, and the poll's `.live-panel` guard would
 * then never adopt a new one — the panel freezes for the life of the page.
 */
let liveRepaint: () => void = () => {};
export function setLiveRepaint(fn: () => void): void {
  liveRepaint = fn;
}

/**
 * Drop expansion state for sessions the payload no longer carries — BOTH kinds:
 * the `+N more` set and the per-session twisty's map.
 *
 * Called at the TOP of `renderLivePanel`, before its `return null` guard: a
 * pruning pass inside the per-session loop never runs on a quiet night (the
 * guard returns first), so the set would grow for the life of the tab and — the
 * part that shows — a recycled session id would inherit a stranger's expansion.
 *
 * A stale entry in the MAP is the worse of the two, which is why it is pruned
 * on the same pass rather than left to age out: a `false` there is a standing
 * instruction to keep a block closed, so a recycled id would inherit a stranger's
 * collapse and the reader would have to open a fan-out they never closed.
 */
export function pruneLiveExpansion(l: Live): void {
  const present = new Set<string>();
  for (const h of l.hosts) for (const s of h.sessions) present.add(s.sessionId);
  for (const id of liveAgentsExpanded) if (!present.has(id)) liveAgentsExpanded.delete(id);
  for (const id of [...liveTreeOpen.keys()]) if (!present.has(id)) liveTreeOpen.delete(id);
  // The third set, on the same pass and for the same reason (phone campaign
  // PR 5): a host whose group has left the payload can never draw its report
  // again, so an entry for it is a leak — small, but the set is keyed on a name
  // an unauthenticated `POST /api/reaper` can invent, which is exactly the
  // shape of key that should not accumulate for the life of a tab.
  const hosts = new Set(l.hosts.map((h) => h.host));
  for (const host of liveReaperOpen) if (!hosts.has(host)) liveReaperOpen.delete(host);
  // THE FOURTH SET (live-uniform PR 4), and it is keyed by BOTH kinds of id: a
  // sentence's fold key is its session's id on a `main loop` row and its agent's
  // on a subagent row, so the present-set it is swept against has to hold both
  // or every expanded agent sentence would be forgotten on the next poll.
  const sayKeys = new Set(present);
  for (const h of l.hosts) {
    for (const s of h.sessions) for (const a of s.agents ?? []) sayKeys.add(a.agentId);
  }
  for (const key of liveSayOpen) if (!sayKeys.has(key)) liveSayOpen.delete(key);
  // THE NARRATION LOG'S STATE USED TO BE PRUNED HERE TOO — five containers, a
  // fetch guard and a re-fetch marker. All of it went with the log itself
  // (live-row v3 PR 4): the sentence is on every row now, so the twisty that
  // opened a session's history had nothing left to add that the panel does not
  // already show, and its route was serving 50 lines of verbatim model prose
  // over an unauthenticated endpoint to one caller.
}

// --- Rows --------------------------------------------------------------------

/**
 * Running agents first, then by start time, then by id.
 *
 * The id tiebreak is not decoration: the whole panel is re-rendered every 10s,
 * and without a TOTAL order two agents with the same state and timestamp can
 * trade places between renders — so a click that straddles the swap lands on a
 * different agent's drill-down.
 *
 * `startedAt` is compared as a TIMESTAMP, not as a string. The server spells it
 * as an ISO instant today, where the two orders happen to agree, but any offset
 * form (`+02:00`) or a differing fractional precision sorts wrong lexically —
 * and `agentAge` right below already reads the same field through `Date.parse`.
 * An unparseable stamp contributes 0 rather than NaN (which sorts as "equal" in
 * every direction and would break the total order), so the id tiebreak decides.
 */
export function sortLiveAgents(agents: LiveAgentRow[]): LiveAgentRow[] {
  const started = (a: LiveAgentRow): number => {
    const t = Date.parse(a.startedAt);
    return Number.isFinite(t) ? t : 0;
  };
  return [...agents].sort(
    (a, b) =>
      (a.state === b.state ? 0 : a.state === "running" ? -1 : 1) ||
      started(a) - started(b) ||
      a.agentId.localeCompare(b.agentId),
  );
}

/** "running 4m" / "just finished" — an agent's own age line. */
function agentAge(a: LiveAgentRow, nowMs: number): string {
  if (a.state !== "running") return "just finished";
  const started = Date.parse(a.startedAt);
  return Number.isFinite(started) ? `running ${liveDuration(nowMs - started)}` : "running";
}

/*
 * THE TOOL TAIL IS GONE FROM EVERY ROW (live-row v3 PR 4). `toolTail(...)` drew
 * `Bash bun test` as a cell on the row; its last two callers — the `main loop`
 * row and the subagent row — both lost it to the uniform sentence line, which
 * carries the tool name in a tooltip instead of spending the row's one elastic
 * cell on it. What survives of the class is `.live-tool.idle`, the quiet cell a
 * sentence-less `main loop` row draws (see `liveMainRow`); `.live-tool-name` and
 * `.live-tool-arg` went with the function, out of `server.ts` too.
 */

/**
 * The per-session twisty (live-nesting PR 4): the one control that opens and
 * closes a block's tree.
 *
 * IT CARRIES ITS OWN STATE IN THE DOM (`data-twisty="open" | "closed"`), and
 * that is not decoration either. The block's click handler is a closure over
 * the payload the block was BORN with — `swapLivePanel` keeps the node and
 * replaces its contents, so a block created ten minutes ago is still routing
 * clicks with a ten-minute-old `LiveSession` in scope. A handler that recomputed
 * "am I open?" from that stale object would toggle against a default derived
 * from agents that have long since finished. This element is rebuilt on every
 * render, so what it says is always this render's answer.
 *
 * It carries THE DEFAULT alongside the current state, for the same staleness
 * reason: the handler deletes the reader's entry when a toggle lands back on
 * what an untouched block would have drawn, and that comparison has to be made
 * against THIS render's agents rather than the ones the closure was born with.
 *
 * BUT THE ATTRIBUTE IS `data-twisty-default-wide`, AND THE WIDTH IS NOT IN IT.
 * It shipped as `data-twisty-default` — this render's EFFECTIVE default, phone
 * answer included — and that made the attribute stale in a second dimension the
 * agents' staleness argument does not cover: a rotation between the render and
 * the tap writes exactly the pin the exact-undo rule exists to prevent. Both
 * directions were executed. Rendered on a phone (default closed) and rotated to
 * a desktop, a tap to open compares against "closed", is recorded as `true`,
 * and pins forever-open a block whose default was open anyway. Rendered on a
 * desktop (default open) and rotated to a phone, a tap to close compares
 * against "open", and writes the `false` pin the phone is documented as being
 * unable to write.
 *
 * So this element carries only the WIDTH-INDEPENDENT half — the desktop
 * answer, `liveTreeDefaultOpen(agents)` — and the handler puts the width back
 * on at TAP TIME (`phoneViewport()`), where the narrow default is
 * unconditionally closed. What is stale-prone (the agents) is in the DOM; what
 * is cheap and must be current (the viewport) is read at the click. Neither
 * half is a render-time snapshot of the other's dimension.
 *
 * IT IS A BUTTON TO THE KEYBOARD AND TO AT, and since the phone campaign's PR 4
 * that is not a nicety: at <= 560px a fan-out defaults CLOSED, so this control
 * is the ONLY route to a session's agent rows — a bare `<span>` with a click
 * handler would have made them unreachable without a pointer. `role="button"`,
 * `tabindex="0"`, `aria-expanded` and the Enter/Space handler in `liveRow` are
 * the four halves of one control. Same move `renderLimits` makes on the limits
 * cards at the same width, for the same reason.
 *
 * The glyph matches the idle fold's summary marker (▸ / ▾) — the same gesture
 * one level down, so it should not look like a different one.
 *
 * The titles say SUBAGENTS, not "subagent rows". A 12-agent session expands to
 * six rows and a `+6 more`, so promising twelve rows would be a promise the
 * block does not keep.
 */
function liveTwisty(expanded: boolean, agentCount: number, defaultOpenWide: boolean): HTMLElement {
  const tw = el("span", { class: "live-twisty" }, expanded ? "▾" : "▸");
  tw.dataset.twisty = expanded ? "open" : "closed";
  tw.dataset.twistyDefaultWide = defaultOpenWide ? "open" : "closed";
  tw.setAttribute("role", "button");
  tw.setAttribute("tabindex", "0");
  tw.setAttribute("aria-expanded", expanded ? "true" : "false");
  const subs = `${agentCount} subagent${agentCount === 1 ? "" : "s"}`;
  tw.title = expanded
    ? `collapse this session — its ${subs} become a count on this line`
    : `expand this session's ${subs}`;
  // The tooltip is also the ACCESSIBLE NAME here. A `role="button"` whose only
  // content is "▸" announces as "▸ button" — the glyph is the whole of its
  // visible label, and it is not a word. `aria-label` rather than a visually
  // hidden span: the title says the same thing to a pointer, so two spellings
  // of one sentence would be the drift this file argues against everywhere else.
  tw.setAttribute("aria-label", tw.title);
  return tw;
}

/**
 * The twisty's EMPTY SLOT: the same column on a session that has no tree — 12px
 * on a desktop, and 28px at phone width, where PR 4 widened the control into a
 * tap target and this slot inherits the widening (`.live-twisty.empty`
 * overrides only `pointer-events`). "The same column" is the invariant; the
 * number is the sheet's, and it is two numbers.
 *
 * Every parent line in this panel gets one of these two elements, and that is
 * the whole point. The twisty was appended CONDITIONALLY when it shipped, so a
 * session with subagents started 20px (12 of column, 8 of `.live-main`'s gap)
 * right of a session without them — and a reader does not measure an indent
 * against an absent baseline, they measure it against the row above. Two
 * unrelated projects on one host read as parent and child: `muninn` appeared to
 * be a subagent of `acme-platform-e2e`, and the panel's own children sat 4px
 * further right than the "parent" it had invented.
 *
 * The indent was deliberate — an indented line was meant to say "something is
 * folded here". The glyph already says that. What the indent added was the one
 * ambiguity this panel cannot carry, on the one axis that means containment.
 *
 * TWO PLACES ALREADY SETTLED THIS ARGUMENT. The projects tree does exactly this
 * (`renderTree` in `webclient.ts`: `n.children.length ? "twisty" : "twisty
 * empty"`, "so labels line up whether or not a row can expand") — same idea,
 * same class suffix, and the closer precedent of the two. And `.live-rail` puts
 * puts the cost in a fixed column on every row of THIS panel precisely so a
 * row's x cannot depend on that row's own contents; an `auto` track there was
 * rejected in the same words. (It was four such columns — cost, burn, % by
 * reset, ctx — until live-row v3 cut it to one; the argument is about the track
 * being FIXED, not about how many there are.) This is that rule applied to the left edge.
 *
 * NO `data-twisty`, and that is load-bearing rather than tidy: the block's click
 * handler routes on the control's presence, and the DOM tests read a block's
 * twisty as `[data-twisty]` and assert NULL on a treeless one. A slot that
 * carried the attribute would be a control that toggles nothing. Via `.empty` in
 * the stylesheet it is also `pointer-events: none` — a click in this column
 * belongs to the row, which is a link.
 *
 * `aria-hidden` is belt-and-braces rather than load-bearing: the slot has no
 * text and no role, so there is nothing to announce either way. It is here so
 * the intent survives someone later giving the slot content.
 */
function liveTwistySlot(): HTMLElement {
  const slot = el("span", { class: "live-twisty empty" });
  slot.setAttribute("aria-hidden", "true");
  return slot;
}

/**
 * The collapsed block's one chip: `●●○ 3 agents · 2 running · $16.81`.
 *
 * A STATUS INDICATOR, not a second control. The twisty toggles; this says what
 * is behind it, and a click on it navigates to the session like a click on the
 * title beside it — which is what the handler's positive routing does with any
 * target that is neither a control nor a child row, since it sits inside
 * `[data-parent-row]`. Two adjacent things that toggle, one of which also looks
 * like a label, is how a reader learns not to trust either. THE PHONE CAMPAIGN
 * DID NOT REVERSE THAT: PR 4 makes this chip the ordinary sight on a phone (a
 * fan-out defaults closed there — see `liveTreeDefaultOpen`), which is a reason
 * to make it say MORE, not a reason to make it a second control.
 *
 * TWO VOICES, and the split is the running count. While anything is still
 * running the chip is drawn in the accent the working dot uses — it is standing
 * in for rows that are doing something, and it should read as live. Once
 * nothing is, it drops to the muted/border pair: collapsed is the DEFAULT for a
 * fan-out that has entirely returned, so most of these chips are history, and
 * history in the panel's live colour would make every collapsed block look busy.
 *
 * THE PIPS ARE THE RUNNING SPLIT AS A SHAPE (phone PR 4): one dot per agent,
 * accent for running and border for returned, ahead of the words. `2 running`
 * of `3 agents` is two numbers a reader has to subtract; `●●○` is the same fact
 * at a glance, in 21px for a three-agent fan-out (three 5px dots and two 3px
 * gaps — 27px with the wrapper's own right margin), which is what a folded row
 * has to spend. They are drawn only up to `LIVE_AGENT_ROW_MAX`, which is the
 * number of agent rows an open block draws BEFORE its `+N more` — an expanded
 * block goes to `LIVE_AGENT_EXPANDED_MAX` — because above the cap the dots stop
 * being countable and a capped run of them would be the chip claiming a fan-out
 * is smaller than it is. The words carry it from there, unchanged.
 *
 * THE COST IS THE HIDDEN ROWS' OWN, SUMMED (phone PR 4), and it is FOLDING
 * rather than new vocabulary: every agent row already draws its `costUSD` in
 * `.live-rail`, and closing the block takes those figures off the screen. Read
 * it as "the rows behind this twisty cost this much, added up" and nothing
 * else. Omitted entirely at zero: an unpriced fan-out (a host between ingests,
 * an agent that has cost nothing yet) must not read `$0.00`, which is a claim
 * rather than a blank.
 *
 * IT IS NOT A SHARE OF THE PARENT'S NUMBER, and the tooltip must never say it
 * is. The chip once ended "$1.00 of this session's cost is theirs", and those
 * two figures come from DIFFERENT SOURCES that are not in a part/whole
 * relation: the parent rail's `sessionCostUSD` is the STATUS LINE's, delivered
 * by the heartbeat, while this sum is INGESTED per-agent cost out of the
 * transcripts. Measured on the real panel, the part exceeded the whole ($4.38
 * of agents against a $1.00 session), and a session whose heartbeat carries no
 * cost at all showed a delegated figure over a blank parent. Two lags, two
 * pipelines, one arithmetic claim that holds only by luck.
 *
 * ROUNDED PER AGENT, THEN SUMMED — in whole cents, which is the unit the rows
 * are read in. Summing first and rounding once made the chip disagree with the
 * rows it folds: three agents drawn as `$0.01` each summed to `$0.02` on the
 * chip, and a reader who opens the block to check finds three ones. Rounding
 * each row the way `formatUsd` will draw it and adding the cents makes the chip
 * EQUAL to the column it stands in for, by construction. It also fixes the
 * `$0.00` the note above forbids: a fan-out of three tenth-of-a-cent agents
 * used to be `> 0` and render as `$0.00`; in cents it is 0 and renders as
 * nothing.
 *
 * AND "THE WAY `formatUsd` WILL DRAW IT" IS ITS OUTPUT, NOT AN ARITHMETIC COPY
 * OF IT (fix round). This was `Math.round(a.costUSD * 100)`, which is a
 * DIFFERENT rounding: three agents at 0.145 drew `$0.15` each on their rails and
 * $0.42 on the chip, because `0.145 * 100` is 14.499999999999998 while
 * `toLocaleString` rounds the shortest round-tripping decimal. `usdCentsDrawn`
 * reads the cents back off the drawn string, so the equality this docblock
 * claims is the one the reader can check by eye. See its note in `format.ts` for
 * why `toFixed(2)` is not the fix either.
 *
 * NON-FINITE COSTS ARE SKIPPED, NOT SUMMED. One `NaN` in a payload poisons a
 * `reduce` and the whole `> 0` gate goes false, so a single bad agent silently
 * ERASED a $0.42 figure rather than mis-stating it — measured. The rest of the
 * fan-out is still true, so the rest of the fan-out is what is drawn. (The wire
 * type is `number` and the server derives it from `costForTokens`, so this is a
 * guard against a payload gone wrong, not a second reading of the field. The
 * agent row's own rail takes the same view: see `liveAgentRow`.)
 */
function liveAgentsSummary(agents: LiveAgentRow[]): HTMLElement {
  const running = agents.filter((a) => a.state === "running").length;
  const many = agents.length !== 1;
  const chip = el("span", { class: running ? "live-agents-sum" : "live-agents-sum idle" });
  if (agents.length <= LIVE_AGENT_ROW_MAX) {
    // ONE WRAPPER, not N loose spans: the chip's own box is nowrap and its text
    // is a sibling, so the pips need a single flex item of their own for the
    // gap between them to be theirs rather than the chip's letter-spacing.
    const pips = el("span", { class: "live-agents-pips" });
    for (const a of agents) {
      pips.append(el("span", { class: a.state === "running" ? "live-pip" : "live-pip done" }));
    }
    // `aria-hidden`: the words right beside it say the same thing, and a run of
    // six unlabelled dots announced one by one is noise, not information.
    pips.setAttribute("aria-hidden", "true");
    chip.append(pips);
  }
  chip.append(`${agents.length} agent${many ? "s" : ""} · ${running} running`);
  // Summed over EVERY agent, running and returned alike: what the closed block
  // is hiding is all of them, and a returned agent's cost is the part of the
  // total that is already final. In CENTS, per agent, for the reasons in the
  // docblock — the chip has to equal the column of rows it folds.
  const cents = agents.reduce(
    (sum, a) => (Number.isFinite(a.costUSD) ? sum + usdCentsDrawn(a.costUSD) : sum),
    0,
  );
  const delegated = cents / 100;
  if (cents > 0) {
    chip.append(el("span", { class: "live-agents-cost" }, ` · ${formatUsd(delegated)}`));
  }
  const see = many ? "see them as rows" : "see it as a row";
  chip.title =
    (running > 0
      ? `this session has ${running} of ${agents.length} subagent${many ? "s" : ""} ` +
        `still running — open the twisty to ${see}`
      : `this session's ${agents.length} subagent${many ? "s" : ""} ` +
        `${many ? "have all returned" : "has returned"} — open the twisty to ${see}`) +
    // WHAT THE FIGURE IS, NOT WHAT FRACTION OF ANYTHING IT IS. See the
    // docblock: the parent's cost comes off the heartbeat and this comes out of
    // the transcripts, so "of this session's cost" was a part/whole claim about
    // two unrelated numbers — and the part was measured exceeding the whole.
    (cents > 0 ? `. the ${many ? "rows" : "row"} behind it cost ${formatUsd(delegated)} in all` : "");
  return chip;
}

/**
 * THE SENTENCE LINE — ONE NODE, THREE ACTORS (live-row v3 PR 4).
 *
 * The session's own line, the `main loop` row and every subagent row draw their
 * narration through this one function, because the three are the same statement
 * about different actors and a reader should not have to learn three shapes for
 * it. What differs between them is carried in `owner`: the routing attribute,
 * the words the tooltip uses for whose sentence it is, and which counter the
 * "N calls since" clause comes from.
 *
 * IT IS A LINE OF ITS OWN, not a cell in the row above it. That is the whole
 * change from the shipped `.live-tool.said`, which was a modifier on the tool
 * tail and therefore shared a flex line with the chips, the model and the rail:
 * a sentence is the one thing on this panel worth reading in full, and in a
 * shared line it was the cell that gave way. NOTHING ELSE GOES ON THIS LINE —
 * no chip, no clock, no marker — so its left edge is the only x a reader has to
 * find. The indents are the stylesheet's (26px under a parent row's state dot,
 * 14px inside a child's own 36px column); see `.live-say` in `server.ts`.
 *
 * THE ROUTING ATTRIBUTE IS NOT COSMETIC. The block's click handler tests
 * `[data-agent]` BEFORE `[data-parent-row]` and returns on the first match, so
 * an agent's sentence carrying `data-parent-row` would navigate to the SESSION
 * — a misroute, which is worse than a dead click — and one carrying neither
 * would do nothing at all. Each sentence therefore carries its OWN owner's
 * attribute, written here rather than by the caller.
 *
 * EVERY LEAF IS A TEXT NODE: it is model-authored prose arriving over an
 * unauthenticated route from another machine. The server sanitizes it and caps
 * it at `SENTENCE_MAX_CHARS` (1000 since live-uniform PR 4); this end turns a
 * small markdown subset into real ELEMENTS and never assigns it as markup — see
 * `liveProseFragment`, which is where that contract lives.
 *
 * ITS NEWLINES ARE STRUCTURE NOW, not whitespace: the renderer splits on them to
 * find paragraphs, bullets and fences. The `title` below carries the SOURCE
 * text, which is the one place the raw line survives whatever the renderer
 * decided — and it is multi-line because an attribute does not collapse
 * whitespace. That is the reason the field became a shape (`LiveSaid`) rather
 * than staying two strings.
 *
 * THE TOOLTIP IS THE LINE'S OTHER HALF, carrying what the line itself cannot:
 * the sentence's own CLOCK (a quotation with no timestamp is a claim about now,
 * and this one can be twenty tool calls old), the full text an ellipsis took,
 * the count of calls made since it was written, and — on the two loop rows —
 * THE LIVE TOOL NAME the sentence displaced.
 *
 * NEITHER THE CLOCK NOR THE COUNT GUESSES. A stamp this server cannot verify —
 * unparseable, or further ahead of its clock than `MAX_SIGNAL_SKEW_MS` explains
 * — is DROPPED rather than clamped, because `liveDuration` floors at zero and a
 * fast-clocked sender would otherwise read a permanent "0s ago". A NULL count
 * renders as NO CLAUSE AT ALL, never as "0 calls since": null is unknown (a cold
 * ring after a restart, an unarmed host, a sentence older than the window the
 * ring can vouch for) and zero is a claim.
 */
interface SentenceOwner {
  /** `data-agent="<id>"`, or `data-parent-row` for the session and its loop. */
  agentId?: string;
  /**
   * This sentence's own fold key — the id `liveSayOpen` remembers it under.
   *
   * SUPPLIED BY THE CALLER because this function cannot derive it: an agent row
   * has an `agentId` and a `main loop` row has nothing but its session, so the
   * one identity both rows can offer comes from where they are built.
   */
  foldKey: string;
  /** "this session's own loop" / "this subagent" — the tooltip's subject. */
  who: string;
  /** Calls at or after the sentence: `toolsSince` on either payload, or null. */
  since: number | null | undefined;
  /** Trailing clauses the caller composes (the live tool, or a wait). */
  tail?: string[];
}

function liveSentence(
  said: LiveSaid,
  owner: SentenceOwner,
  nowMs: number,
): HTMLElement {
  const line = el("div", { class: "live-say" });
  // The fold key on the LINE as well as on the control, because the control does
  // not exist yet on a clamped row — `measureLiveClamps` builds it, and this is
  // where it reads which row it is building for.
  line.dataset.sayKey = owner.foldKey;
  // THE CLIP IS A SEPARATE ELEMENT FROM THE LINE, and it has to be: the fold
  // control sits inside `.live-say` (so it inherits the row's indent and the
  // hover) but OUTSIDE the clipped box (so it does not get clipped along with
  // the text it exists to reveal).
  const clip = el("div", { class: "live-say-clip" });
  const skipped = said.skipped ?? [];
  // ONE EXPRESSION FOR "NO TEXT", shared with `liveSaid` — which declares itself
  // the single place that judgement is made, and then disagreed with this line:
  // it admitted a sentence on `text.trim()` while this tested `!text`, so a
  // `"   "` beside a non-empty `skipped` passed the gate and took the PROSE
  // branch, rendering a blank paragraph with a chip and no "no prose" label. The
  // server's `rtrimEdge` makes it unreachable today; the wire type admits an
  // older server, and two spellings of one rule is how it becomes reachable.
  if (!saidHasText(said)) {
    // THE BLOB ROW: this turn was a payload and nothing else. One chip and a
    // plain statement, deliberately NOT eight lines of JSON — 18.0% of what this
    // panel draws lands here, and rendering the payload would spend most of the
    // panel on the rows with the least to say.
    const p = el("p", {});
    for (const b of skipped) p.appendChild(liveSayBlob(b, true));
    p.appendChild(el("span", { class: "live-tool" }, " no prose in this turn"));
    clip.appendChild(p);
  } else {
    const md = liveProseFragment(said.text);
    if (skipped.length) {
      // THE SKIPPED PAYLOAD, STATED IN FRONT OF THE SENTENCE IT WAS HIDING.
      // "What was skipped is stated as a chip, never silently dropped" is the
      // rule.
      //
      // IT GOES INSIDE THE FIRST BLOCK WHEN THAT BLOCK TAKES INLINE CONTENT — a
      // paragraph or a heading — so it shares their line instead of costing one
      // of the depth. When the sentence opens with a LIST, a CODE BLOCK or a
      // RULE it cannot: prepending to a `<ul>` would put a bare span outside any
      // `<li>`, so the chips get their own leading line and that is stated
      // rather than pretended. A first draft used `nodeName === "P"` alone and
      // silently took the bare-sibling path for headings too, which is the
      // common case rather than the edge — measured on what the panel draws,
      // bullets lead 40.9% of messages and headings 34.8%.
      //
      // A TABLE JOINS THE LIST THAT CANNOT HOST THEM, and that is a change to
      // rows that already existed: a sentence opening with a pipe run used to
      // be a `<p>` and shared its line with the chips. It is now a
      // `.say-tablewrap` (or a `pre.say-pipes`), so the chips take their own
      // leading line — one line of the depth — for the same reason a `<ul>`
      // cannot host them.
      const chips = el("div", { class: "say-blobs" });
      for (const b of skipped) chips.appendChild(liveSayBlob(b, false));
      const first = md.firstChild as HTMLElement | null;
      const inlineHost =
        first && (first.nodeName === "P" || (first as HTMLElement).className === "say-h");
      if (inlineHost) {
        // Against a FIXED anchor, not against `firstChild`: re-reading the first
        // child each time inserts every chip ahead of the previous one and
        // reverses the run.
        const anchor = first!.firstChild;
        while (chips.firstChild) first!.insertBefore(chips.firstChild, anchor);
      } else {
        md.insertBefore(chips, first);
      }
    }
    clip.appendChild(md);
  }
  line.appendChild(clip);
  // THE DEPTH AS A CUSTOM PROPERTY, not as a computed px height: the sheet
  // multiplies it by the line height, so the clamp and the fade that has to line
  // up with it agree by construction. (It IS an inline style — an earlier
  // version of this comment said "an attribute rather than an inline style",
  // which is the opposite of the line under it.)
  //
  // THE ARITHMETIC IS NOT STATED ONLY ONCE, and pretending otherwise would be
  // the comment lying: `measureLiveClamps` has to decide whether an OPEN row
  // would overflow, and an open row has no clamped box to read, so it recomputes
  // `depth * 1.45 * fontSize` in JS. Those two constants are a second copy of
  // the sheet's. They are load-bearing in both places and there is no cheap way
  // to ask CSS for "the height this box would have had" — so the duplication is
  // accepted and named here, rather than left for the next reader to discover
  // by changing one of them.
  const depth = liveSayLines();
  const open = liveSayOpen.has(owner.foldKey);
  if (depth !== Infinity) {
    clip.style.setProperty("--say-lines", String(depth));
    // AN OPEN ROW IS MARKED, NOT CLAMPED, so `measureLiveClamps` can check it
    // too. The fold key outlives the sentence — it is pruned by the session
    // leaving the payload, while the text is replaced every 10s poll — so a row
    // expanded when it ran to thirty lines would otherwise keep its "▴ fewer
    // lines" control after the loop's next line is two words: a control that
    // folds nothing, which is exactly what the fade's own rule forbids.
    clip.classList.add(open ? "was-open" : "clamped");
  }
  // THE FOLD CONTROL IS BUILT ONLY WHERE IT MEANS SOMETHING, which is here for
  // an already-open row and in `measureLiveClamps` for one that turns out to
  // overflow. The rejected alternative was to build it always and hide it,
  // which is cheaper to measure and WRONG in a way that does not show on
  // screen: `hidden` keeps an element in `textContent`, so every reader of
  // `.live-say`'s text — this repo's own tests included — would silently get
  // "…the sentence.▾ more". A control that is not offered should not be in the
  // document.
  if (open) {
    const less = el("button", { type: "button", class: "live-say-more" }, "▴ fewer lines");
    less.dataset.sayMore = owner.foldKey;
    line.appendChild(less);
  }
  if (owner.agentId !== undefined) line.dataset.agent = owner.agentId;
  else line.dataset.parentRow = "";
  const clauses: string[] = [];
  const atMs = Date.parse(said.atIso);
  const datable = Number.isFinite(atMs) && atMs <= nowMs + MAX_SIGNAL_SKEW_MS;
  clauses.push(
    datable
      ? `the last thing ${owner.who} said, ${liveDuration(nowMs - atMs)} ago`
      : `the last thing ${owner.who} said`,
  );
  // THE SENTENCE'S OWN COUNTER — calls made at or after THIS SENTENCE, which is
  // a different denominator from the `N tools` chip on the row above (that one
  // counts the loop's current TURN, or an agent's whole life). The two can
  // legitimately read 3 and 12 at the same moment, which is why the clause is
  // spelled out in words rather than left as a bare number beside the other.
  //
  // SATURATION IS DRAWN AS SATURATION. Both rings hold `MAX_TOOL_RING` stamps,
  // so a count that has reached it is "64 or more" and never an exact 64 — the
  // label and the number come from one constant so they cannot disagree.
  const n = owner.since;
  if (n !== null && n !== undefined) {
    clauses.push(
      n === 0
        ? "no call since"
        : `${n >= MAX_TOOL_RING ? `${MAX_TOOL_RING} or more` : n} call${n === 1 ? "" : "s"} since`,
    );
  }
  for (const t of owner.tail ?? []) clauses.push(t);
  // THE TOOLTIP QUOTES WHAT THERE IS TO QUOTE. On a blob row there is no
  // sentence, so quoting `said.text` would hover an empty pair of quotation
  // marks over the one row whose whole content is "there were no words here";
  // it says what the payload was instead.
  const quoted = said.text
    ? `: “${said.text}”${said.truncated ? " (cut short by the server)" : ""}`
    : skipped.length
      ? `: ${skipped.map((b) => `${b.lang || "data"}, ${liveSayBytes(b.bytes)}`).join(" + ")}, no prose`
      : "";
  line.title = `${clauses.join(" — ")}${quoted}`;
  return line;
}

/** `230 B` / `1.4 KB` — the chip's own size label. */
function liveSayBytes(n: number): string {
  return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;
}

/**
 * ONE DROPPED CODE BLOCK, as a chip: `⟨json 230 B⟩`.
 *
 * `standalone` is whether this chip IS the row (a payload-only turn) or merely
 * precedes a sentence, and it changes only the tooltip — the two cases are the
 * same fact about the same block, and giving them two shapes would make the
 * reader learn the difference twice.
 */
function liveSayBlob(b: { lang: string; bytes: number }, standalone: boolean): HTMLElement {
  const chip = el(
    "span",
    { class: "say-blob" },
    `⟨${b.lang ? `${b.lang} ` : ""}${liveSayBytes(b.bytes)}⟩`,
  );
  chip.title = standalone
    ? "this turn was a data payload and no prose — open the session to read it"
    : "a data payload came before this sentence and is not shown here";
  return chip;
}

/**
 * DECIDE WHICH SENTENCES ACTUALLY OVERFLOW, in ONE forced layout for the panel.
 *
 * WHY THIS IS NOT PER ROW. The obvious spelling is a `requestAnimationFrame` per
 * sentence that reads its own `scrollHeight` and adds a class — which is what the
 * prototype did, and it interleaves a READ and a WRITE per row on a panel that
 * repaints every 10 seconds. Reading a geometry property after a style write
 * forces layout, so N sentences cost N layouts. Here every read happens first
 * and every write second, so the whole panel costs one.
 *
 * CLAMP ONLY WHAT OVERFLOWS. A two-line sentence under an eight-line depth must
 * not grow a fade and a "▾ more" for nothing, and the only moment `scrollHeight`
 * is the real unclamped height is before the class goes on — which is why the
 * clamp is applied in `liveSentence` and REMOVED here when it turns out to be
 * unnecessary, rather than added here. That ordering also means a browser that
 * never runs this pass (or a test DOM with no layout) shows the clamped-but-
 * unfaded shape, which is the safe failure: text hidden with a control to
 * reveal it, never text silently cut with no control at all.
 *
 * A 2px TOLERANCE, because a clamped box whose content is exactly the clamp
 * height differs from it by sub-pixel rounding on fractional line heights
 * (11.5px x 1.45 is 16.675px) and would otherwise grow a permanent "▾ more" that
 * reveals nothing.
 *
 * THE WRITE PASS BUILDS THE CONTROL, and that is deliberate rather than a
 * shortcut: creating an element does not force layout, only READING geometry
 * does, so building here costs nothing the batching was protecting. What it buys
 * is that a row which does not overflow has no control in its DOM at all — see
 * `liveSentence` for why a hidden one was the wrong answer.
 */
export function measureLiveClamps(root: ParentNode): void {
  const clips = [...root.querySelectorAll<HTMLElement>(".live-say-clip.clamped, .live-say-clip.was-open")];
  if (!clips.length) return;
  // READ PASS, ALL OF IT BEFORE ANY WRITE. `scrollHeight` is 0 in a DOM with no
  // layout engine (happy-dom, in this repo's tests); those rows are left exactly
  // as rendered rather than being told they do not overflow, which would strip
  // the clamp in a real browser that merely had not laid out yet.
  //
  // AN OPEN ROW HAS NO CLAMPED BOX TO COMPARE AGAINST — it is rendered full
  // height on purpose — so its limit is computed from the same two numbers the
  // sheet uses: the depth it would have been clamped to, times a 1.45 line.
  const measured = clips.map((c) => {
    const open = c.classList.contains("was-open");
    const depth = Number(c.style.getPropertyValue("--say-lines")) || 8;
    const fontPx = parseFloat(getComputedStyle(c).fontSize) || 11.5;
    return {
      clip: c,
      open,
      full: c.scrollHeight,
      box: open ? depth * 1.45 * fontPx : c.clientHeight,
    };
  });
  // WRITE PASS. Building an element does not force layout — only reading
  // geometry does — so creating the control here costs nothing the batching was
  // protecting, and it buys a DOM with no control on a row that does not need one.
  for (const m of measured) {
    if (!m.full || !m.box) continue;
    const line = m.clip.parentElement as HTMLElement | null;
    if (!line) continue;
    const fits = m.full <= m.box + 2;
    if (fits) {
      // Nothing behind the control: drop the clamp, drop any control, and — for
      // a row the reader had opened — forget the override, since the sentence it
      // was made about is gone and a stale entry would re-open the next long one
      // by itself.
      m.clip.classList.remove("clamped");
      if (m.open) {
        line.querySelector(".live-say-more")?.remove();
        if (line.dataset.sayKey) liveSayOpen.delete(line.dataset.sayKey);
      }
      continue;
    }
    if (m.open || line.querySelector(".live-say-more")) continue;
    const key = line.dataset.sayKey;
    if (!key) continue;
    const more = el("button", { type: "button", class: "live-say-more" }, "▾ more");
    more.dataset.sayMore = key;
    line.appendChild(more);
  }
}

/**
 * Does this sentence have prose in it? The one spelling of "not blank", shared
 * by `liveSaid` below and by `liveSentence`'s blob branch — see that branch for
 * the divergence this exists to prevent.
 */
function saidHasText(said: LiveSaid): boolean {
  return said.text.trim().length > 0;
}

/**
 * A sentence worth drawing, or null — the ONE place the payload's `said` is
 * trusted, and the one place the narration preference is applied.
 *
 * A BLANK SENTENCE IS NOT A SENTENCE, and the guard trims because a truthiness
 * test does not: `"   "` is truthy, and it would draw a bright empty line under
 * a row. The server's `sanitizeProse` nulls whitespace-only text today (and a
 * newline-only one, which is the case the prose payload added), so this is a
 * latent coupling rather than a live bug; the panel should not depend on a
 * sanitizer two modules away to know what it is rendering. `trim()` covers the
 * new shape unchanged — `"\n\n"` is falsy after it, exactly as `"   "` is.
 *
 * THE FOLD IS NOT THIS FUNCTION'S BUSINESS ANY MORE, and the parameter that made
 * it so is gone (live-uniform PR 2 fix round). It took a `folded` flag and
 * returned null for a ghost, on the argument that the client's clock and the
 * server's can disagree at the `IDLE_FOLD_MS` boundary. Both call sites passed
 * `false` even before this PR, and the suppression is STRUCTURAL now: `liveRow`
 * returns at `if (folded) return block` before any `.live-kids` is built, so a
 * ghost reaches neither the `main loop` row nor an agent row and there is no
 * sentence to suppress. A guard that cannot fire, documented as if it does, is
 * the comment lying about the code — so it is deleted rather than explained.
 */
function liveSaid(said: LiveSaid | null | undefined): LiveSaid | null {
  if (!liveNarrationOn()) return null;
  if (!said) return null;
  // A PAYLOAD-ONLY TURN IS A SENTENCE (live-uniform PR 4), and this is the one
  // place that judgement is made. `text` is empty and `skipped` is not: the row
  // draws `⟨json 230 B⟩ no prose in this turn` rather than nothing at all, which
  // is 18.0% of what this panel draws. The trim test above still governs
  // everything else, so a genuinely blank sentence is still no sentence.
  if (saidHasText(said)) return said;
  return said.skipped && said.skipped.length ? said : null;
}

// --- The narration block (live-uniform PR 4) ---------------------------------

/**
 * HOW MANY LINES OF A SENTENCE ARE DRAWN before it folds — a preference, stored
 * beside `liveNarration` and read the same way.
 *
 * THE LITERAL TOKEN IS STORED, not a number, so `"all"` round-trips without a
 * sentinel: a `99` in storage would have to be decoded back into "no clamp" on
 * the way out, and the first reader to forget would clamp at 99 lines.
 *
 * DEFAULT 8, WHICH IS THE PRODUCT CALL, AND THE CORPUS SAYS IT FOLDS THE
 * MAJORITY. Measured as RENDERED lines — which is what this clamps, and a
 * different quantity from the server's line cap — over 200 real drawn sentences
 * through the shipped renderer at a 1006px panel: p50 9.5 lines, p90 12.7, and
 * **54.5%** run past eight. So on most rows the reader sees eight lines and a
 * "▾ more", not the whole sentence.
 *
 * THAT IS THE CHOICE, NOT A MISS. The alternative to folding the majority is a
 * panel whose ordinary state is one session per screen: the same corpus puts the
 * median sentence at ~159px, so a depth generous enough to show p90 whole is
 * ~212px of row before the identity line. Eight lines is where a sentence still
 * reads as a paragraph and four sessions still fit on a laptop; everything past
 * it is one click away per row, or one switch away for every row.
 *
 * IT IS NOT THE SERVER'S LINE CAP, and the two count different things: that one
 * is 16 SOURCE lines (`SENTENCE_MAX_LINES`), this one is 8 RENDERED lines, and a
 * hard-wrapped paragraph is many of the first and few of the second.
 *
 * A MODULE-SCOPE LET refreshed only by the control, for `liveNarrationOn`'s
 * reason: the panel repaints every 10 s and this is read once per sentence.
 */
export const LIVE_SAY_LINES_PREF = "liveSayLines";
const SAY_LINE_STEPS = ["2", "4", "8", "all"] as const;
const SAY_LINES_DEFAULT = "8";
let sayLinesToken: string = readSayLinesPref();

function readSayLinesPref(): string {
  const stored = readPref(LIVE_SAY_LINES_PREF);
  // An unknown token is the default rather than a thrown error or a NaN clamp:
  // storage is shared with other tabs and other versions of this app, and the
  // honest answer to "8x" is the default, not a panel that draws nothing.
  return stored !== null && (SAY_LINE_STEPS as readonly string[]).includes(stored)
    ? stored
    : SAY_LINES_DEFAULT;
}

/** The clamp depth in lines, or `Infinity` for "all". */
export function liveSayLines(): number {
  return sayLinesToken === "all" ? Infinity : Number(sayLinesToken);
}

/** The stored token, for the head control's label. */
export function liveSayLinesToken(): string {
  return sayLinesToken;
}

/** Advance to the next depth, wrapping — the head control's one gesture. */
export function cycleLiveSayLines(): void {
  const i = SAY_LINE_STEPS.indexOf(sayLinesToken as (typeof SAY_LINE_STEPS)[number]);
  sayLinesToken = SAY_LINE_STEPS[(i + 1) % SAY_LINE_STEPS.length]!;
  writePref(LIVE_SAY_LINES_PREF, sayLinesToken);
}

/**
 * Re-read the stored depth into the module's own copy.
 *
 * FOR THE TESTS, and it exists because the alternative bit: this value is a
 * module-scope `let` read once at import (`liveNarrationOn`'s pattern), so a
 * suite that clicks the head control leaves every LATER test in the file running
 * at whatever depth it landed on — clearing `localStorage` does not undo it,
 * because nothing re-reads. That is a silent cross-test dependency: it passes
 * until someone adds an assertion about clamping below the offending test.
 */
export function resetLiveSayLines(): void {
  sayLinesToken = readSayLinesPref();
}

/**
 * Which individual sentences the reader has expanded past the global depth.
 *
 * PER ROW, AND IT OVERRIDES THE HEAD RATHER THAN REPLACING IT: the head switch
 * sets the DEFAULT depth for every row, and this set is the rows that have been
 * opened out of it one at a time. A Set and not a Map because the default here
 * IS uniform — every sentence starts at the global depth, so absent and folded
 * mean the same thing (the distinction `liveTreeOpen` needs a Map for does not
 * arise).
 *
 * Pruned in `pruneLiveExpansion` with the rest of the per-session state, for the
 * same reason: `swapLivePanel` replaces every child on every poll, so state that
 * is not pruned against the payload outlives the row it was about.
 */
export const liveSayOpen = new Set<string>();

/**
 * A `[label](url)`, a `**bold**` run, a `` `code` `` span or an `*em*` run,
 * appended to `parent` as ELEMENTS AND TEXT NODES — never as HTML.
 *
 * RECURSIVE INTO bold/em, NOT INTO CODE. ``**`routes.ts:188`**`` is a real and
 * common shape (the model bolds a file reference it has already backticked), and
 * a flat pass renders it as bold text with the backticks still in it — which
 * looks exactly like the leak this whole change removes. A code span's content
 * is literal by definition, so it stays a leaf.
 *
 * `[label](url)` IS FIRST IN THE ALTERNATION so a bolded link resolves as a link
 * rather than leaving its bracket text in the output.
 */
function liveProseInline(parent: Node, text: string): void {
  const re = /(\[[^\]\n]+\]\([^)\s]+\)|\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    let node: HTMLElement;
    if (tok.startsWith("[")) {
      // THE LABEL, NEVER A LINK. 13.6% of drawn messages carry `[text](url)`, so
      // leaving the syntax raw is debris — but a panel polling every 10 seconds
      // is not a place for model-authored click targets, and this is an
      // unauthenticated route carrying another machine's model output. The label
      // renders, the URL goes to the tooltip, and nothing navigates.
      const split = tok.indexOf("](");
      node = el("span", { class: "say-link" });
      node.title = tok.slice(split + 2, -1);
      liveProseInline(node, tok.slice(1, split));
    } else if (tok.startsWith("**")) {
      node = el("strong", {});
      liveProseInline(node, tok.slice(2, -2));
    } else if (tok.startsWith("`")) {
      node = el("code", {});
      node.textContent = tok.slice(1, -1);
    } else {
      node = el("em", {});
      liveProseInline(node, tok.slice(1, -1));
    }
    parent.appendChild(node);
    last = m.index + tok.length;
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}

/**
 * THE MARKDOWN SUBSET THE CORPUS ASKED FOR, as a fragment of real elements.
 *
 * THE VOCABULARY IS DELIBERATELY SMALL and every item in it was measured on the
 * text this function actually RECEIVES — after the leading-fence skip, which is
 * not the same corpus as the raw message and matters for exactly one item:
 *
 *     construct        in the raw drawn message   in the served sentence
 *     `**bold**`                 42.5%                    33.8%
 *     `- bullet`                 40.9%                    39.7%
 *     `# heading`                36.2%                    36.2%
 *     `` `code` ``               25.4%                    24.6%
 *     ``` fence                  21.1%                     1.3%
 *     `[link](url)`              14.6%                    14.5%
 *     `---`                      13.4%                    13.4%
 *
 * THE FENCE ROW IS THE INTERESTING ONE and it is why this table is here rather
 * than the raw column alone: the skip takes the LEADING block, which is where
 * almost all of them were, so fenced rendering serves 1.3% of sentences and not
 * 21.1%. It stays in the vocabulary anyway — a fence that survives the skip is
 * one the model put UNDER its prose, which is the case where the block is the
 * point, and `` ``` `` is debris rather than harmless text if left unrendered.
 *
 * TABLES WERE IN THE CARVE-OUT AND ARE NOT ANY MORE, and the correction is
 * worth stating because the measurement that put them there was right about the
 * frequency and wrong about the consequence. "Rare AND harmless as plain text"
 * is the pair that decides an omission; a pipe table is rare (1.4%) and NOT
 * harmless, because the paragraph path joins soft line breaks with a SPACE — so
 * every row of the table lands on one line and a five-column grid arrives as an
 * unreadable run of pipes. That is debris of exactly the kind `` ``` `` and
 * `---` are in the vocabulary to prevent, and the sheet's own renderer draws the
 * same table properly two clicks away (`renderMarkdown`, agentsheet.ts).
 *
 * THE GRID IS PARSED BY `parseTableText` (format.ts) AND RENDERED HERE. The
 * shared half is where the corpus-measured edge cases live — escaped pipes, the
 * code-span over-split that must NOT drop text, the cell budget — and none of
 * them are about how a cell looks. The inline half stays local, so a cell's
 * `[label](url)` renders as a label here and as a label-plus-tooltip nowhere
 * else: this renderer's no-anchors rule reaches into table cells for free.
 *
 * EXPLICITLY NOT BUILT: numbered lists (1.4%), blockquotes (0.3%), nested lists
 * (0.0%) — all rare AND harmless as plain text, which is the pair above.
 *
 * A PIPE RUN THAT IS NOT A GRID (no delimiter row — an ASCII diagram, a pasted
 * shell pipeline, a wrapped query plan) is not a table and not a paragraph
 * either: it keeps its line breaks in a `pre`, which is what the sheet has
 * always done with one (`md-pipes`). A one-column table would be strictly worse
 * than the text as written; so, for a run of more than one line, is the
 * paragraph path's space-join. A run of ONE line stays prose — see the branch.
 *
 * MODEL TEXT IS NEVER ASSIGNED AS HTML. Every leaf here is a text node, the same
 * contract `el()` holds, and it is the reason this renders markdown rather than
 * accepting any. The server sanitizes controls and BIDI on the way out; this end
 * is what makes `<script>` render as five characters.
 *
 * AN UNTERMINATED FENCE IS A TRUNCATED ONE (`truncated` says so, and the text's
 * ellipsis is not a parsing surface). It renders as code with the cut marked
 * rather than being mashed into a paragraph — a cut can only ever be at the end,
 * so there is nothing after it to swallow.
 */
export function liveProseFragment(text: string): DocumentFragment {
  const out = document.createDocumentFragment();
  const lines = text.split("\n");
  let i = 0;
  let para: HTMLElement | null = null;
  let list: HTMLElement | null = null;
  const flush = (): void => {
    para = null;
    list = null;
  };
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^[ ]*(?:`{3,}|~{3,})/.test(line)) {
      flush();
      const open = /^[ ]*(`{3,}|~{3,})/.exec(line)![1]!;
      const char = open[0]!;
      const width = open.length;
      i++;
      const buf: string[] = [];
      let closed = false;
      while (i < lines.length) {
        const m = /^[ ]*(`{3,}|~{3,})[ ]*$/.exec(lines[i]!);
        if (m && m[1]![0] === char && m[1]!.length >= width) {
          i++;
          closed = true;
          break;
        }
        buf.push(lines[i]!);
        i++;
      }
      const pre = el("pre", closed ? {} : { class: "cut" });
      pre.textContent = buf.join("\n").replace(/\s+$/, "");
      out.appendChild(pre);
      continue;
    }
    if (/^[ ]*-{3,}[ ]*$/.test(line)) {
      flush();
      out.appendChild(el("hr", {}));
      i++;
      continue;
    }
    // A PIPE RUN, TRIED ONCE — because the run is CONSUMED either way, which is
    // what makes the scan linear. A 40-line pipe block that is not a grid is
    // collected here, drawn below, and `i` lands past it, so no later line in it
    // can start a second scan; the only run that is not consumed is a run of ONE
    // line, and a single line has no second line to be rescanned from. (A
    // `lines[i - 1]` predecessor test did this job first. It was correct and,
    // once the fallback below started consuming, provably unreachable: deleting
    // it changed neither the output nor the number of line tests on a 400-line
    // block, which is what `test/webclient.test.ts` counts.)
    //
    // A RUN THAT IS NOT A GRID KEEPS ITS LINE BREAKS, which is the half of this
    // branch that is not about tables at all. The paragraph path joins soft
    // breaks with a space — the same collapse that made an unrendered table
    // unreadable — and the things that reach here are the things it hurts most:
    // an ASCII box, a wrapped `EXPLAIN QUERY PLAN` dump, a pasted shell
    // pipeline, and the code-span over-split that `parseTableText` refuses
    // rather than delete text from. The sheet's renderer has always given those
    // a preformatted block (`md-pipes`); this is the same answer.
    //
    // MULTI-LINE ONLY. A single pipe line is ordinary prose far more often than
    // it is a diagram (`| separator`, a sentence about a `|` character), it has
    // no line breaks to protect, and boxing it would be a visible change to
    // rows this branch has no business touching.
    if (MD_TABLE.test(line)) {
      let j = i;
      const run: string[] = [];
      while (j < lines.length && MD_TABLE.test(lines[j]!)) run.push(lines[j++]!);
      const grid = parseTableText(run);
      if (grid || run.length > 1) {
        flush();
        out.appendChild(
          grid ? liveProseTable(grid) : el("pre", { class: "say-pipes" }, run.join("\n")),
        );
        i = j;
        continue;
      }
    }
    if (!line.trim()) {
      flush();
      i++;
      continue;
    }
    const h = /^#{1,6}[ ]+(.*)$/.exec(line);
    if (h) {
      // ONE WEIGHT FOR EVERY HEADING LEVEL. This is a sentence on a panel row,
      // not a document: six sizes of heading inside eight lines of text is the
      // markdown pretending the row is a page. The level is dropped and what
      // survives is "this line is a heading", which is what it was for.
      flush();
      const head = el("div", { class: "say-h" });
      liveProseInline(head, h[1]!);
      out.appendChild(head);
      i++;
      continue;
    }
    const li = /^[ ]*[-*][ ]+(.*)$/.exec(line);
    if (li) {
      para = null;
      if (!list) {
        list = el("ul", {});
        out.appendChild(list);
      }
      const item = el("li", {});
      liveProseInline(item, li[1]!);
      list.appendChild(item);
      i++;
      continue;
    }
    list = null;
    if (!para) {
      para = el("p", {});
      out.appendChild(para);
    } else {
      // A soft line break inside one paragraph is a SPACE, which is what
      // CommonMark says and what the model meant by wrapping its own prose.
      para.appendChild(document.createTextNode(" "));
    }
    liveProseInline(para, line);
    i++;
  }
  return out;
}

/** A column's alignment as a CLASS — this sheet takes no inline styles. */
const SAY_ALIGN_CLASS = { left: "", center: " say-al-c", right: " say-al-r" } as const;

/**
 * A parsed grid as a real `<table>`, inside its own horizontal scroller.
 *
 * THE WRAPPER IS LOAD-BEARING HERE FOR A SECOND REASON beyond the sheet's (a
 * table's min-content width can exceed its column with no long word in it): a
 * live row is the narrowest place this app draws prose, and on a phone it is
 * narrower still. `.live-say-clip` clips on BOTH axes on purpose — a clamped
 * sentence must not grow its own scrollbars — so a wide table with no wrapper
 * would be silently cut at the row's edge with no way to reach the rest. The
 * wrapper is the same exception `pre` already takes there.
 *
 * CELLS GO THROUGH `liveProseInline`, this renderer's own inline half, so the
 * text-nodes-only contract and the no-anchors rule hold inside a cell exactly as
 * they do in a paragraph.
 */
function liveProseTable(grid: MdTableText): HTMLElement {
  const table = el("table", { class: "say-table" });
  const headRow = el("tr", {});
  for (const [i, cell] of grid.head.entries()) {
    const th = el("th", { class: `say-th${SAY_ALIGN_CLASS[grid.align[i] ?? "left"]}` });
    liveProseInline(th, cell);
    headRow.appendChild(th);
  }
  table.appendChild(el("thead", {}, headRow));
  const body = el("tbody", {});
  for (const cells of grid.rows) {
    const tr = el("tr", {});
    for (const [i, cell] of cells.entries()) {
      const td = el("td", { class: `say-td${SAY_ALIGN_CLASS[grid.align[i] ?? "left"]}` });
      liveProseInline(td, cell);
      tr.appendChild(td);
    }
    body.appendChild(tr);
  }
  table.appendChild(body);
  return el("div", { class: "say-tablewrap" }, table);
}

/**
 * HOW MUCH THIS ACTOR HAS DONE, as a chip: `12 tools`.
 *
 * ONE SHAPE FOR EVERY ACTOR ON THE PANEL (live-row v3), and the denominator is
 * always "this actor's current stretch of work" — which is a different clause
 * for each of them and the same sentence to a reader:
 *  - `"loop"` — the session's own loop, counted over its CURRENT PROMPT
 *    (`toolsThisTurn`). A LOWER BOUND that SATURATES at the ring's own size and
 *    is drawn `64+` there: hook POSTs are fire-and-forget, and a flat "64" would
 *    be the only number on this panel pretending to be exact.
 *  - `"agent"` — one subagent, counted from THIS SERVER'S FIRST SIGHTING of it.
 *    A lower bound that does NOT saturate: it is fed by a per-agent counter
 *    whose bound is on how many agents are tracked, not on how busy one was.
 *    Two different structures behind one chip shape, which is why the tooltips
 *    say which is which rather than leaving `64+` to imply a shared ceiling.
 *
 * NULL DRAWS NOTHING AT ALL — no chip, no em dash, no `0 tools`. Null is
 * UNKNOWN: the minutes after a restart (both counters are memory-only and
 * stripped from the disk mirror while the tails beside them are restored), an
 * agent whose first call has not landed, a turn whose prompt event was lost. The
 * prototype drew an italic `— tools` for this and it was declined: a placeholder
 * in the space where a number goes is read as a number that is somehow zero, and
 * this counter's whole value is that it never claims idleness it did not watch.
 *
 * `Number.isInteger` and `>= 0`, and the guard is not a formality: the value
 * crosses a network boundary as a plain JSON number, and neither `-1 tools` nor
 * `12.5 tools` is a thing a counter can report.
 */
function liveCountChip(n: number | null | undefined, who: "loop" | "agent"): HTMLElement | null {
  if (!Number.isInteger(n) || (n as number) < 0) return null;
  const count = n as number;
  // Only the loop's count can saturate — see above.
  const capped = who === "loop" && count >= MAX_TOOL_RING;
  const chip = el(
    "span",
    { class: "live-since" },
    capped ? `${MAX_TOOL_RING}+ tools` : `${count} tool${count === 1 ? "" : "s"}`,
  );
  if (who === "loop") {
    chip.title = capped
      ? `this session's own loop has made at least ${MAX_TOOL_RING} tool calls this turn — ` +
        `the ring behind this counter holds ${MAX_TOOL_RING}`
      : `this session's own loop has made ${count} tool call${count === 1 ? "" : "s"} this ` +
        "turn — at least, since a hook POST can be lost";
  } else {
    // THE RE-SIGHT CAVEAT, said on the row rather than left in a comment. The
    // counter's map evicts the least-recently-active agent past
    // `MAX_AGENTS_SEEN`, and an evicted agent that is then sighted again starts
    // over at 1 — a confident wrong number rather than a null. It is rare (32
    // tracked agents per session) and it is not detectable from the entry, so
    // the honest place for it is the tooltip of the number it can be wrong in.
    chip.title =
      `this subagent has made at least ${count} tool call${count === 1 ? "" : "s"} since this ` +
      `dashboard first saw it — at least, since a hook POST can be lost, and since the ` +
      `dashboard tracks ${MAX_AGENTS_SEEN} agents per session and this one may have been ` +
      "re-sighted after being dropped";
  }
  return chip;
}

/**
 * THE WAIT, as the count chip's neighbour: `waiting on 4`.
 *
 * ITS OWN RULE SINCE live-row v3 PR 2, and it needs one. It used to be the other
 * branch of a single chip that `toolsSince` picked between: `> 0` drew the
 * count, `=== 0` with agents running drew the wait, and the two were exclusive
 * because a loop that had made no call since it last spoke was exactly the loop
 * worth describing as blocked. The count beside it is `toolsThisTurn` now, and
 * that exclusivity silently became unreachability — a `Task` dispatch is itself
 * a counted `PreToolUse`, so a delegating turn has `>= 1` by construction and
 * the zero the wait branch tested for can no longer happen on the only kind of
 * row that could show it.
 *
 * So the wait is drawn on its own terms: agents of this session are running,
 * therefore the row says so, whatever the count beside it reads. Both chips on
 * one row is the ordinary shape of delegation ("12 tools · waiting on 4"), and
 * the pair is more informative than either was alone.
 *
 * AND THAT IS NOT THE NULL-AS-ZERO HAZARD THE OLD CHIP DOCUMENTED, which was
 * the one reason to fear an independent wait. The old worry was that a `null`
 * count read as a zero would draw a confident `waiting on 4` on every delegating
 * session seconds after a deploy — but the wait was being INFERRED FROM THE
 * COUNT there. Here it is read off `agents`, which comes from the transcripts
 * rather than from a memory-only ring and survives a restart intact. A wait
 * drawn beside an unknown count is two honest statements, not one guess.
 *
 * `waiting` is already gated on the session being `working` by its one caller —
 * a blocked or idle row does not claim a wait, since its parent line has
 * already said it is stopped.
 *
 * THE "WHERE THEY ARE" CLAUSE IS PASSED IN rather than written here — see
 * `liveKidsClause`, which is the one place the three cases are decided for both
 * of this row's tooltips. This one used to end "the rows below are what is
 * working" unconditionally, and live-uniform PR 2 made that a claim about rows
 * that may not exist: a COLLAPSED block draws this chip (the main-loop row
 * survives the twisty now) with no agent row under it at all.
 */
function liveWaitChip(waiting: number, kids: string): HTMLElement | null {
  if (!Number.isInteger(waiting) || waiting <= 0) return null;
  const chip = el("span", { class: "live-since wait" }, `waiting on ${waiting}`);
  // A wait implies agents, so `kids` is never the empty string here.
  chip.title =
    `${waiting} of this session's subagents ${waiting === 1 ? "is" : "are"} still running` +
    (kids ? ` — ${kids}` : "");
  return chip;
}

/**
 * WHERE THE SUBAGENTS ARE, as the trailing clause of a `main loop` tooltip — or
 * nothing at all, which is the state this function exists for.
 *
 * BOTH TOOLTIPS ON THIS ROW USED TO ASSERT ROWS THAT ARE NOT ON THE PAGE. They
 * were written when a `main loop` row implied a rendered fan-out beneath it:
 * the row only existed on a session that had agents, and `!tree` returned before
 * the block was built, so "the rows below" was always true by construction.
 * live-uniform PR 2 deleted both premises at once — every non-folded session
 * draws this row now, and the twisty governs the agent rows WITHOUT taking the
 * main-loop row with them — and the strings did not move. A solo session's `—`
 * cell was telling the reader to look at subagents it does not have.
 *
 * THREE STATES, from what the row actually knows:
 *  - NO AGENTS — no clause. There is nothing below and nothing hidden, and any
 *    sentence about subagents here is an invention.
 *  - COLLAPSED — say where they went. The rows exist and the reader closed
 *    them; pointing at the control that brings them back is the honest form of
 *    "below".
 *  - OPEN — the original wording, which is true exactly here.
 */
function liveKidsClause(agentCount: number, tree: boolean): string {
  if (agentCount <= 0) return "";
  return tree
    ? "the rows below are what is working"
    : `the block is collapsed — open the twisty to see ${agentCount === 1 ? "it" : "them"}`;
}

/**
 * The session's own main loop, as the first child row of its block.
 *
 * It carries `data-parent-row`, not `data-agent`: clicking "what the session
 * itself is doing" is clicking the session.
 *
 * ALWAYS RENDERED once the tree renders, tail or no tail — it is a FIXED row,
 * not a tail-shaped one. Gating it on `toolName` made the row blink in and out
 * on the parent's own turn boundary: the tail is null between tool calls, so
 * every ~10s poll that caught the gap dropped the first child row and shifted
 * every agent under it up one line. A click aimed at row N then landed on row
 * N−1 — the exact misroute the whole swap machinery exists to prevent. A quiet
 * main loop says so, in the same muted voice the parent row uses for idle.
 *
 * `tree` IS A PARAMETER, not something this row re-derives. It is the caller's
 * "are the agent rows on the page right now", and both of this row's tooltips
 * depend on the answer (`liveKidsClause`). A second expression for it here would
 * be a second place to get the twisty's state wrong — which is exactly how the
 * two strings this fix round replaced came to assert rows that are not there.
 */
function liveMainRow(
  s: LiveSession,
  agents: LiveAgentRow[],
  tree: boolean,
  nowMs: number,
): HTMLElement {
  const kid = el("div", { class: "live-kid" });
  const row = el("div", { class: "live-krow main" });
  row.dataset.parentRow = "";
  row.append(el("span", { class: "live-kdot main" }));
  row.append(el("span", { class: "live-ktype" }, "main loop"));
  // THE MODEL, so the tier split of a delegating session (a Fable main loop
  // over four Opus finders) is legible inside the block rather than off the
  // pill at the far right of the row above. It is NOT a column and must not be
  // described as one: these rows are flex, with no shared track, so this label
  // sits at whatever x `main loop` leaves it and a child's sits after a type
  // and an optional launch label. Near its children's, not aligned with them.
  //
  // TWO VOCABULARIES meet here and neither is wrong. This value is
  // the status line's display name ("Fable 5", "Opus 5 (1M context)"), the only
  // form a heartbeat carries; a child's is a raw model id with `claude-`
  // stripped ("opus-5"), the only form its usage rows carry. Normalizing either
  // way would mean inventing a name for a model this dashboard was told about
  // rather than one it read.
  if (s.model) {
    const model = el("span", { class: "live-kmodel" }, s.model);
    model.title = `this session's main loop is running ${s.model}`;
    row.append(model);
  }
  // THE WAIT, computed once for all three rungs below and for the tooltip.
  //
  // ONLY while the session is working, and the two other states are why. A
  // `needs-attention` row is stopped at a permission prompt: its parent line
  // says "waiting for you", and this row claiming a wait on the fan-out one
  // line below it would be two contradictory accounts of the same blocked
  // loop. An `idle` row is not waiting on anything either — a background
  // agent may still be running under a session whose turn has ended. Neither
  // gets a wait, in the tail or in a chip.
  //
  // THE GATE IS ON THE WAIT, NOT ON THE SENTENCE. A blocked session that has
  // said something still says it: the sentence is a quotation carrying its own
  // clock, and an idle loop showing what it signed off with is right rather
  // than stale. Only the claim "it is waiting on these agents" needs the loop
  // to actually be running.
  //
  // Counted over EVERY agent the payload carries, not over the ones this
  // block happens to draw: the `+N more` cap is a rendering limit, and a main
  // loop waiting on 9 agents with 6 rows shown is still waiting on 9.
  const waiting = s.state === "working" ? agents.filter((a) => a.state === "running").length : 0;
  // WHAT THIS ROW SAYS, since the tool tail left it (live-row v3 PR 4):
  //
  //   line 1   `main loop`, the model, the count chip, and then EITHER the wait
  //            chip (when there is a sentence) or one quiet cell saying why
  //            there is not
  //   line 2   the sentence, when there is one
  //
  // THE COUNT SITS AHEAD OF BOTH OF THOSE and the order is load-bearing — see
  // the comment on its `append` below.
  //
  // RUNG 2 IS GONE, AND THAT IS THE DELIBERATE LOSS. The ladder used to fall
  // from the sentence to `toolTail(...)` — a live tool name plus the turn's
  // count — because `said` comes from ingested rows on a ~1-minute tick while a
  // tool call is live. The count survives that fall (it is a chip now, drawn on
  // every rung), and the tool NAME moves into this row's tooltip, one hover
  // away. It is further than #113 went and it is the price of the sentence
  // having a line of its own: the name was the cell that shared it.
  //
  // WHAT IS NOT REMOVED is the `.live-tool idle` cell below — the old rungs 3
  // and 4. `waiting on N subagents` is the only thing a sentence-less delegating
  // loop says about itself, and the `—` keeps a FIXED row from blinking empty
  // (this row is drawn whether or not it has anything to report; an appearing
  // and disappearing first child shifted every agent row under it, which is the
  // misroute the whole swap machinery exists to prevent).
  const said = liveSaid(s.said);
  // WHERE THE SUBAGENTS ARE, decided ONCE for both tooltips below. The two of
  // them are mutually exclusive (the quiet cell is drawn on `!said`, the wait
  // chip on `said`), so this costs one string either way.
  const kidsClause = liveKidsClause(agents.length, tree);
  // THE COUNT, ON EVERY RUNG — drawn wherever `toolsThisTurn` is non-null,
  // beside a sentence, beside the quiet cell, or alone. It used to be suppressed
  // whenever the tool tail drew, because the tail printed the same number itself.
  //
  // AND APPENDED BEFORE THE QUIET CELL, which is the whole point of this row
  // rather than a detail of it. MEASURED on the real page (1600px window, 698px
  // panel): the quiet cell is the row's one ELASTIC member (`flex: 1 1000 auto`,
  // and the leading `1` is GROW). Appended ahead of the chip it takes the row's
  // free width and pushes `12 tools` out to x=619, while the sentence-bearing
  // row one line below keeps it at x=208.5 — the same chip at two x, decided by
  // whether the loop had said anything yet. That is the exact non-uniformity
  // this PR exists to delete, reintroduced on the narration-off half of the
  // panel; the PR's measurement fixtures all carried a sentence, so it could not
  // see it. With the chip first: 208.5 in both shapes, at both widths measured.
  // The with-sentence order is unchanged (type, model, count, wait) — that shape
  // has no quiet cell at all — and the ≤560px block already rendered it this way
  // (`.live-krow .live-tool` is `order: 3`, the chips are order 0; measured
  // x=176.5 either way at 393px), so this is the desktop catching up to it.
  const count = liveCountChip(s.toolsThisTurn, "loop");
  if (count) row.append(count);
  if (!said) {
    // NO SENTENCE, so the row says WHY rather than going blank. A null tail on a
    // WORKING session that has fanned out is the ordinary shape of delegation —
    // the loop dispatched its agents and is waiting on them, which is a fact
    // worth reading, not an absence.
    //
    // IT IS THE ROW'S ONE ELASTIC CELL (`.live-krow .live-tool` is
    // `flex: 1 1000 auto`), which is the second reason it stays: without it a
    // sentence-less row is three nowrap cells and a fixed rail, with nothing to
    // absorb a narrow panel.
    //
    // AND IT IS WHY THE WAIT CHIP BELOW IS GATED ON THE SENTENCE. This cell
    // already says the wait; drawing `waiting on 2` beside it would be the same
    // claim twice on one line, in two voices. That gating is also why this cell
    // must keep saying the wait even when it has a tool to name — with narration
    // off there is no sentence anywhere, so this cell is the ONLY place the wait
    // survives on the row.
    //
    // "BETWEEN TOOL CALLS" IS ONLY SAID OF A LOOP THAT IS BETWEEN THEM. It was
    // said unconditionally, at opacity .5, on rows whose own `title` two lines
    // down said `now on Bash` — two accounts of one loop contradicting each
    // other, which is the exact failure the `main loop` row exists to prevent.
    // A loop mid-call names its tool and is NOT dimmed (`.busy`): a working loop
    // whispering "—" is the one thing this cell must never do.
    const many = waiting !== 1;
    const busy = s.state === "working" && !!s.toolName;
    const idle = el(
      "span",
      { class: busy ? "live-tool idle busy" : "live-tool idle" },
      busy
        ? waiting > 0
          ? `on ${s.toolName} · waiting on ${waiting}`
          : `on ${s.toolName}`
        : waiting > 0
          ? `waiting on ${waiting} subagent${many ? "s" : ""}`
          : "—",
    );
    const doing = busy
      ? `is on ${s.toolName}${s.toolSummary ? " " + s.toolSummary : ""}`
      : "is between tool calls";
    // AND THE TRAILING CLAUSE IS `liveKidsClause`'s, NOT A CONSTANT. This
    // tooltip shipped ending "its subagents below are what is running" on every
    // sentence-less row — including, after live-uniform PR 2, an AGENTLESS one,
    // where the visible cell says `—` and the hover claimed a fan-out. Captured
    // from the real DOM in the fix round's review.
    idle.title =
      (waiting > 0
        ? `this session's own loop ${doing} while ${waiting} of its ` +
          `subagents ${many ? "run" : "runs"}`
        : `this session's own loop ${doing}`) + (kidsClause ? ` — ${kidsClause}` : "");
    row.append(idle);
  }
  // THE WAIT, only alongside a sentence — see the quiet cell above, which is the
  // OTHER way this row says the same thing and the one that gets to say it when
  // there is no sentence competing for the line.
  if (said) {
    const wait = liveWaitChip(waiting, kidsClause);
    if (wait) row.append(wait);
  }
  // THE ROW'S OWN TOOLTIP, which this row did not have before: the tool name the
  // sentence displaced, plus the model. Composed from independent clauses rather
  // than branched, the way `liveAgentRow`'s has always been — a ternary over one
  // field is how the clause that matters most goes missing on the row that has
  // least else to say.
  const rowParts: string[] = ["this session's own main loop"];
  if (s.model) rowParts.push(`running ${s.model}`);
  if (s.toolName) {
    rowParts.push(
      s.state === "working"
        ? `now on ${s.toolName}${s.toolSummary ? " " + s.toolSummary : ""}`
        : `last tool call ${s.toolName}${s.toolSummary ? " " + s.toolSummary : ""}`,
    );
  }
  row.title = rowParts.join(" · ");
  // AN EMPTY RAIL, and it is not decoration. `liveRail`'s invariant is that
  // every row of this panel draws the same track list; this was the one row
  // that drew none, so its tool tail — `flex: 1 1 auto` — ran straight through
  // the money column and out to the panel's right edge, crossing under the
  // costs of every row above and below it. An empty cell gives the tail the
  // same right boundary its siblings have. It carries no figures of its own
  // (the session's cost is on the parent line above it, and this row is a part
  // of that session rather than a second one), so every cell stays empty.
  row.append(liveRail());
  kid.append(row);
  // THE SENTENCE, under the row and INSIDE the same `.live-kid` — so it inherits
  // the child column's indent (36px at EVERY width since the phone campaign's
  // PR 4, which re-derived the phone's own indent from the widened twisty and
  // landed on the desktop's number; it was 20px there before) and adds its own
  // 14px on top of it. On a desktop the tree's own elbow at `left: 13px` runs
  // down past it to the agent rows below rather than stopping at a gap; at
  // phone width there is no elbow to run — PR 4 dropped the rail in that block
  // (`content: none` on both pseudo-elements), leaving the indent step and the
  // child's own dot colour to say the same thing.
  //
  // ITS OWN `data-parent-row`, not the row's: the sentence is a SIBLING of the
  // row, so `closest()` from a click on it finds nothing the row carries. See
  // `liveSentence` — an attribute-less sentence is a dead click.
  if (said) {
    kid.append(
      liveSentence(
        said,
        {
          // The loop's sentence folds under the SESSION's id: it is the one row
          // on the block that has no id of its own, and `pruneLiveExpansion`
          // already prunes session keys against the payload.
          foldKey: s.sessionId,
          who: "this session's own loop",
          since: s.toolsSince,
          // THE LIVE TOOL, and the wait, as trailing clauses — the two things the
          // row itself no longer says beside the sentence. "between tool calls"
          // is only said OF a loop that is between them: a blocked or idle row
          // gets no such clause, since its parent line has already said it is
          // stopped at a prompt.
          tail: s.toolName
            ? [s.state === "working" ? `now on ${s.toolName}` : `last tool call ${s.toolName}`]
            : waiting > 0
              ? [
                  `between tool calls, ${waiting} subagent${waiting === 1 ? "" : "s"} ` +
                    "still running",
                ]
              : s.state === "working"
                ? ["between tool calls"]
                : [],
        },
        nowMs,
      ),
    );
  }
  return kid;
}

/**
 * THE RAIL (live-nesting PR 3, cut to one track by live-row v3): the fixed money
 * column every row on this panel ends with.
 *
 * A GRID, not the tail of a flex row, and every row — a parent's line, the `main
 * loop` row and each subagent's — draws the same track list. That is what lets
 * the money be read straight down the panel instead of hunted for at a different
 * x on every line.
 *
 * THE INVARIANT IS "A CHILD ROW FILLS EXACTLY THE COST CELL", NOT "FOUR CELLS",
 * and the distinction is what this function's padding loop is for. It shipped as
 * four (cost, burn, % by reset, ctx) and the padding was `< 4`; v3 moved burn and
 * % by reset into the cost cell's tooltip and `ctx` out to `.live-main`, so the
 * list is one — but the rule is unchanged: a rail is padded to the FULL track
 * list, empty cells included, because a rail that emitted only the cells it had
 * figures for would slide the next figure one column left. Grow the track list
 * again and this loop's bound grows with it; it is `RAIL_CELLS` rather than a
 * literal so the two cannot drift.
 *
 * EVERY row means every row, including the `main loop` row, whose one cell is
 * empty. It has no figure to show — but a row with no rail has no right boundary
 * either, and its `flex: 1 1 auto` tool tail ran the full width of the panel,
 * straight through the money column the rest of the block lines up in. An empty
 * rail is a reserved column, which is exactly what the alignment invariant is
 * made of.
 */
const RAIL_CELLS = 1;

function liveRail(...cells: HTMLElement[]): HTMLElement {
  // BOTH BOUNDS, and the upper one is the half that was missing. The padding
  // loop below makes a SHORT rail correct; nothing made a long one fail. The
  // grid declares exactly `RAIL_CELLS` tracks, so an extra cell does not widen
  // the rail — it wraps onto an implicit second grid ROW, which makes that one
  // row of the panel taller than every other and puts a figure under the money
  // column instead of in it. A caller passing more cells than the track list has
  // is a change to the LAYOUT that forgot the stylesheet, which is exactly the
  // kind of drift this constant exists to catch.
  if (cells.length > RAIL_CELLS) {
    throw new Error(`liveRail: ${cells.length} cells for ${RAIL_CELLS} tracks`);
  }
  const rail = el("div", { class: "live-rail" });
  for (const c of cells) rail.append(c);
  while (rail.childElementCount < RAIL_CELLS) rail.append(el("span", {}));
  return rail;
}

/**
 * One rail cell: its text and its tooltip, or an em dash standing in for a
 * figure this row does not have.
 *
 * THE TOOLTIP IS NOT PART OF THE TEXT, and this function used to treat it as if
 * it were: a `null` text returned early, BEFORE the title was assigned. That was
 * harmless while the only tooltip on the rail described the figure printed in
 * the cell — and stopped being harmless the moment live-row v3 moved burn and
 * "% by reset" INTO the cost cell's tooltip. An event-only session (hook-born,
 * no status line yet — `sessionCostUSD` is `rec.latest?.sessionCostUSD ?? null`
 * in routes.ts) has no cost and can perfectly well have a DB-derived burn, so
 * the row rendered an empty cell and silently dropped both figures the panel had
 * for it.
 *
 * THE EM DASH IS THE OTHER HALF OF THE FIX, and it is required rather than
 * decorative. ".live-rail" is a grid with "align-items: baseline": an empty span
 * has no line box, so it is a zero-height item and a tooltip on it can never be
 * hovered. A cell carrying a tooltip therefore has to paint something. It says
 * "—" rather than "$0.00", which would be a figure this row does not have.
 *
 * A cell with NO tooltip and no text stays genuinely empty — that is the
 * `main loop` row's reserved column (see `liveRail`), which must draw nothing.
 */
function railCell(cls: string, text: string | null, title?: string): HTMLElement {
  const cell = el("span", { class: cls });
  if (text !== null) cell.append(text);
  else if (title) cell.append("—");
  if (title) cell.title = title;
  return cell;
}

/**
 * One delegated subagent as a row: dot, type, model, age, tool tail, cost.
 *
 * A FINISHED agent does not narrate a live tool. Its tail is only ever cleared
 * by `SubagentStop` plus a 30-minute read-side age-out, so a `just-finished`
 * row showing "Grep …" would be claiming an agent that returned two minutes ago
 * is still grepping. The tail moves into the row's tooltip as what it is — the
 * last thing that agent was seen doing.
 *
 * A typeless row is not an error state: for a few seconds after an agent starts
 * its transcript hasn't been ingested, so nothing on this machine knows its type
 * yet. It says so in the tooltip rather than rendering an alarming label.
 */
function liveAgentRow(a: LiveAgentRow, nowMs: number): HTMLElement {
  const running = a.state === "running";
  const kid = el("div", { class: "live-kid" });
  const row = el("div", { class: running ? "live-krow" : "live-krow done" });
  // The click target's identity: never `data-session`, which would collide with
  // its own parent in `swapLivePanel`'s keep map and delete rows.
  row.dataset.agent = a.agentId;
  row.append(el("span", { class: running ? "live-kdot" : "live-kdot done" }));
  const type = el("span", { class: a.agentType ? "live-ktype" : "live-ktype untyped" },
    a.agentType ?? "agent");
  row.append(type);
  // THE LAUNCH LABEL, and the reason this row is worth reading at all when six
  // of them say `opus-finder · Opus 5`. Absent means ABSENT: no placeholder, no
  // empty quotes, no "(no description)" — the row already says everything else
  // it knows, and a synchronous agent simply has no link to its launch line
  // yet. Appending it as a text node, like every other untrusted string on this
  // panel (it is prompt-authored; it is sanitized and capped on the way into
  // the DB, not escaped, because escaping here would print `&amp;` on the row).
  //
  // RECOVERABLE WHEN CLIPPED, on this panel's standing rule: anything that can
  // ellipsise carries its untruncated value in a tooltip (the model pill, the
  // project name, every rail cell). A clipped label is otherwise unreadable,
  // and this is the one cell on the row whose whole job is to be read. It is
  // tooltipped BOTH on the span (hovering the label itself) and in the row
  // tooltip below (hovering anywhere else on the row) — the span's own title
  // wins over the row's inside its box, which is the behaviour wanted.
  if (a.description) {
    row.append(el("span", { class: "live-kdesc", title: a.description }, a.description));
  }
  if (a.model) row.append(el("span", { class: "live-kmodel" }, modelLabel(a.model)));
  row.append(el("span", { class: "live-kage" }, agentAge(a, nowMs)));
  // NO TOOL TAIL ON THIS ROW EITHER (live-row v3 PR 4 fix round). It was left
  // here on the argument that a subagent row "has no second account of itself" —
  // and this PR falsified that in two places at once: the agent's own sentence
  // line carries `now on <tool>` in its tooltip, and the row's `title` below
  // carries the same name a third time. THREE ACTORS EACH NAMING A TOOL IS THE
  // REPETITION the uniform line exists to remove, and the tail was the copy that
  // cost layout: measured on the acceptance corpus, taking it off moved 780px
  // from 4 counted defects to 2 and 560px from 9 to 4 — the two defects deleted
  // at each width were this cell giving way, exactly as its `flex: 1 1000 auto`
  // shrink order promised. The name survives in the row tooltip (below) at every
  // state, which is one hover, the same price the `main loop` row already pays.
  // HOW MUCH THIS AGENT HAS DONE — the row's half of the uniform answer, and the
  // first thing on a subagent row that is about the agent's WORK rather than
  // about its identity or its cost.
  //
  // NOT GATED ON `running`, unlike the tail above it. A finished agent is not on
  // a tool, so narrating one would be a false claim about the present; a
  // finished agent HAS made its calls, and a `done` row — which this panel keeps
  // drawing for the whole just-finished window — is exactly where the total is
  // worth reading. (The counter's own lifecycle is what makes this possible:
  // `SubagentStop` clears the tail and deliberately leaves the count.)
  //
  // Null draws nothing, which is most agents most of the time: unarmed hosts,
  // the seconds before a first call, and every row for a few minutes after a
  // dashboard restart.
  const count = liveCountChip(a.toolCount, "agent");
  if (count) row.append(count);
  // The child's own rail: its cost, in the same column as its parent's. It fills
  // the whole track list now that the list is one cell long — which is what
  // #62's invariant always asked for, stated the other way round: the child
  // fills EXACTLY the cost cell, and the cell it fills is the parent's.
  //
  // MUTED AT ZERO on the same rule as the parent's, and for the reason the
  // shared column exists: an agent that has cost nothing yet is the same figure
  // as a session that has, one line up and one size down. Muting only the
  // parent gave two `$0.00`s in one column two different emphases, which reads
  // as a difference in the numbers rather than a difference in the rows.
  //
  // AND A NON-FINITE COST IS A ZERO HERE, which is the fix round making one
  // story out of two. `formatUsd` already draws a `NaN` or a `null` as `$0.00`
  // — it guards `Number.isFinite` on the way in — but `=== 0` was false for
  // exactly those values, so the one row in the column with no real figure was
  // the one drawn at full emphasis. The chip above skips them for the same
  // reason, one level up (see `liveAgentsSummary`): the wire type is `number`,
  // this is what both readers do when a payload disagrees.
  const priced = Number.isFinite(a.costUSD) && a.costUSD !== 0;
  row.append(
    liveRail(
      railCell(
        priced ? "live-cost live-kcost" : "live-cost live-kcost zero",
        formatUsd(a.costUSD),
        "this subagent's cost so far",
      ),
    ),
  );
  // Composed from independent clauses rather than branched on `agentType`: a
  // ternary over the type dropped the "last tool call" line for an UNTYPED
  // finished agent, which is the row that needs it most — its type is the one
  // thing the tooltip cannot say, so the tool it was last on is all the reader
  // has to recognise it by.
  const parts: string[] = [
    a.agentType
      ? `${running ? "running" : "just finished"} subagent`
      : "subagent type not known yet — its transcript hasn't been ingested " +
        "(or it predates the type field)",
  ];
  // The label again, in full. It is on the span too, but the span is exactly
  // the box that gets narrow: at the widths where the row is worth hovering the
  // label may be a few characters and an ellipsis, and hitting it is a smaller
  // target than the row it sits in.
  if (a.description) parts.push(`asked to: ${a.description}`);
  if (a.skill) parts.push(`launched inside /${a.skill}`);
  // THE TOOL, AT EVERY STATE — this row's only account of it since the tail came
  // off (above). A running agent says `now on`, a finished one `last tool call`:
  // the tail was gated on `running` precisely because a `just-finished` row
  // claiming "Grep …" would be narrating an agent that returned two minutes ago,
  // and a tooltip can say WHICH of the two it means where a bare cell could not.
  // The summary rides along because the field is already on the wire and this is
  // now the only place it is legible at all.
  if (a.toolName) {
    const what = `${a.toolName}${a.toolSummary ? " " + a.toolSummary : ""}`;
    parts.push(running ? `now on: ${what}` : `last tool call: ${what}`);
  }
  parts.push(`started ${a.startedAt}`);
  row.title = parts.join(" · ");
  kid.append(row);
  // THIS AGENT'S OWN SENTENCE, on the same second line the session and its main
  // loop draw theirs on (live-row v3 PR 4), at the same indent as the main-loop
  // row's — one x per nesting level, so the tree still reads as a tree.
  //
  // NULL IS ORDINARY AND DRAWS NOTHING: roughly half of live agent rows have no
  // sentence at any instant (18% of instants have no agent prose at all yet —
  // a subagent's opening move is usually a tool call), plus every agent whose
  // own transcript this server could not resolve, and every one whose newest
  // line fell outside the reader's window. THE ROW STILL CARRIES ITS COUNT. What
  // it must never carry is somebody else's words: the server resolves the file
  // through `liveAgentFiles` and the reader requires `isSidechain` on the line,
  // so the parent's prose cannot arrive here.
  //
  // `data-agent` ON THE SENTENCE ITSELF. The row above it carries one, but the
  // sentence is a SIBLING of the row inside `.live-kid` — `closest()` walks
  // ancestors, not siblings — so without its own attribute a click on the agent's
  // own words would fall through every branch of the block handler and do
  // nothing at all.
  const agentSaid = liveSaid(a.said);
  if (agentSaid) {
    kid.append(
      liveSentence(
        agentSaid,
        {
          agentId: a.agentId,
          // An agent's own id, which is what `pruneLiveExpansion` sweeps it by.
          foldKey: a.agentId,
          who: "this subagent",
          since: a.toolsSince,
          tail: running && a.toolName ? [`now on ${a.toolName}`] : [],
        },
        nowMs,
      ),
    );
  }
  return kid;
}

/**
 * One session as a BLOCK: its own line, then an indented row per subagent.
 *
 * THE CLICK CONTRACT, which is the whole reason this is one node and one
 * handler. `swapLivePanel` keeps the block whose `data-session` matches across
 * the 10s re-render and copies the fresh children into it — so the handler a
 * block was BORN with is the handler it dies with, while its contents are
 * replaced wholesale every poll. A session rendered flat that later fans out
 * therefore cannot be given a "flat" handler now and a "tree" handler later: it
 * would keep the flat one and send every child click to the session. Hence one
 * handler shape for every block on this panel, agents or none, and no handler
 * at all on the rows inside it.
 *
 * The routing is POSITIVE — each branch matches a target it recognises, and an
 * unmatched target is DROPPED. The tempting inverse ("navigate unless this is a
 * child") is wrong for the case the swap exists to handle: a press that
 * straddles a swap releases on the block itself, matches no child selector, and
 * would navigate somewhere nobody clicked. A dropped click, never a wrong one.
 */
/**
 * THE STEP FRAGMENT, and its three cases are specified rather than improvised
 * (Blocker 3): `PR 2 of 6` with both numbers, `PR 2` with a step alone, and
 * NOTHING with neither — which is the majority, since only 51 of 177 plan files
 * carry a slate at all and only about half the qualifying sessions ever dispatch
 * a PR-numbered label. `round` and the leg pair render independently of this
 * fragment for exactly that reason: gating them on a step would blank the strip
 * for most of the sessions it exists for.
 *
 * A STEP PAST ITS TOTAL DROPS THE DENOMINATOR, and the argument is the READING
 * rather than the frequency: a plan slate is what was foreseen, not a contract,
 * so `PR 8 of 6` reads as a bug in the dashboard rather than as a plan that
 * grew, while the bare `PR 8` is true in both worlds.
 *
 * IT IS RARE, AND UNDER THIS STRIP'S OWN GATE IT HAS NEVER FIRED — two different
 * populations, both re-measured 2026-08-14, and they are stated apart because
 * both happen to count 34 of something:
 *
 *   * Over the whole corpus attribution (278 sessions, no gate): 45 PLANS carry
 *     a PR-numbered dispatch label, 34 of those PLANS are slated, and 1 —
 *     `claude-hivemind-tier1-envelope-trust-execution` — has a label past its
 *     slate's greatest ordinal.
 *   * Over the sessions this strip can actually render (the 34 SESSIONS that
 *     ever dispatched an implementer): 13 slated PLANS carry a PR-numbered
 *     label and 0 overstep. The rule has never once changed what the live panel
 *     drew.
 *
 * So it is kept for the READING and not for the frequency, which is why the
 * fixture seeds an overstepping session (`OVERSTEP`) the corpus does not
 * currently supply. (An earlier "16 of 53" recorded here does not reproduce by
 * any of these methods.)
 */
function livePlanStepText(step: number | null, total: number | null): string | null {
  if (step === null) return null;
  return total !== null && step <= total ? `PR ${step} of ${total}` : `PR ${step}`;
}

/**
 * THE PLAN STRIP: one compact line per session saying which plan it is
 * executing, which review round it is in, and which leg of how many.
 *
 * PER SESSION, NOT ONE STRIP AT THE TOP OF THE PANEL — two machines can run
 * campaigns at once, and a panel-level strip would have to pick one of them.
 *
 * THE SLUG IS THE VISIBLE NAME AND THE TITLE IS THE TOOLTIP. Plan titles are
 * sentences ("Plan overview — one row per plan, and a live strip that says which
 * step you are on"), which is right for a wiki page and wrong for a line that has
 * to survive a 360px phone beside three coordinates. The slug is the name the
 * reader typed into `/fable-orchestrate` anyway.
 */
function livePlanLine(plan: LivePlanStrip): HTMLElement {
  const strip = el("div", { class: "live-plan" });
  const coords = [
    livePlanStepText(plan.step, plan.total),
    plan.round === null ? null : `round ${plan.round}`,
    plan.leg === null ? null : `leg ${plan.leg} of ${plan.legs}`,
  ].filter((p): p is string => p !== null);
  // WHAT THE STRIP IS DERIVED FROM, said in the tooltip rather than on the line.
  // Every number here is an attribution — the plan's own stop trigger is that a
  // wrong one is worse than none — so the reader gets the plan's real title, how
  // the session was identified, and the handover count that the leg pair alone
  // does not say.
  strip.title =
    plan.title +
    (plan.leg === null ? "" : ` — this session is leg ${plan.leg} of ${plan.legs}`) +
    (plan.handovers ? `, ${plan.handovers} of them after a handover` : "") +
    `. Identified by this session's own opening prompt and the plan files it read, ` +
    `one ingest tick behind (a minute).`;
  // The reader link, when muninn's base URL is configured. Without one the strip
  // still renders — a plan you cannot click is far more use than no plan — so
  // this is two spellings of one cell rather than a feature gate.
  const name = plan.url
    ? el(
        "a",
        { class: "live-plan-name", href: plan.url, target: "_blank", rel: "noopener noreferrer" },
        plan.slug,
      )
    : el("span", { class: "live-plan-name" }, plan.slug);
  strip.append(name);
  if (coords.length) strip.append(el("span", { class: "live-plan-coord" }, coords.join(" · ")));
  return strip;
}

export function liveRow(
  s: LiveSession,
  nowMs: number,
  lim: Limits | null,
  folded = false,
  /** This host's ttyd base, or null — see `liveAttachUrl`. */
  attachBase: string | null = null,
  /**
   * The project label of the row DIRECTLY ABOVE this one inside the same host
   * group, or null when this row starts a group. Only ever compared for
   * equality — see the project-once rule below, which is scoped to CONSECUTIVE
   * rows and to nothing else.
   */
  prevProject: string | null = null,
  /**
   * Is this render a PHONE render (<= 560px, the sheet's own breakpoint)?
   * Derived once per render by `webclient.ts` and threaded down — see
   * `liveTreeDefaultOpen`, which is the only thing on this row that reads it.
   *
   * EXACTLY ONE CALL SITE BELOW TAKES IT: the tree decision. `liveTwisty`'s
   * `liveTreeDefaultOpen` call deliberately does not, because what it writes
   * into the DOM has to survive a rotation — the handler recombines it with a
   * live `phoneViewport()` at the tap. See `toggleTwisty`.
   */
  narrow = false,
): HTMLElement {
  const block = el("div", { class: "live-row" });
  block.dataset.session = s.sessionId;
  const sessionHash = "#/session/" + encodeURIComponent(s.sessionId);
  /**
   * THE TWISTY'S ONE TOGGLE PATH, shared by the pointer and the keyboard.
   *
   * A FUNCTION rather than two copies because the exact-undo rule below is the
   * subtle part of this row and a second transcription of it is a second thing
   * to keep true. Enter and Space reach it through `block.onkeydown`.
   *
   * IT READS THE STATE OFF THE ELEMENT rather than recomputing it from `s`:
   * this closure holds the payload the block was born with, which the 10s swap
   * does not refresh, so a default recomputed here would be derived from agents
   * that may have finished several polls ago. The twisty is rebuilt every
   * render, so what it says is always the current one.
   *
   * AN EXACT UNDO IS AN UNDO. Writing the new state unconditionally made the
   * state one-way: collapse then re-open turned "untouched" into a standing
   * `true`, and there was no gesture left that returned the block to following
   * the default — so a block the reader opened once kept drawing its finished
   * fan-out for days. When the new state equals what an untouched block would
   * draw RIGHT NOW, the entry is DELETED instead.
   *
   * AND "RIGHT NOW" IS TWO READS, NOT ONE, which is the fix round's correction.
   * The agents' half is `data-twisty-default-wide`, written by `liveTwisty` at
   * the last render (see its note for why it cannot be recomputed here); the
   * WIDTH's half is `phoneViewport()`, read at this instant, because a viewport
   * can change between a render and a tap and a stale copy of it writes exactly
   * the pins this rule exists to prevent. At phone width the default is closed
   * whatever the agents are doing — that is `liveTreeDefaultOpen`'s narrow arm,
   * restated here as the constant it is.
   *
   * ON A PHONE THE UNDO RULE IS THEREFORE ONE-SIDED, and it is a property of
   * the default rather than of this function: an untouched fan-out is CLOSED at
   * <= 560px, so a tap to OPEN is against the default and is recorded, while a
   * tap to close IS the default and deletes the entry. THE ONLY PIN A PHONE CAN
   * WRITE IS `true` — "I opened this one" — and with the width read at tap time
   * that is now true of a rotated reader too. It is cleared by the same two
   * things every other entry is: the session leaving the payload
   * (`pruneLiveExpansion`) and the wave boundary below, which fires the first
   * interval the fan-out reports no agents at all. Until then it FOLLOWS THE
   * READER TO A DESKTOP, where it is invisible while anything is still running
   * (open is the default there too) and visible once everything has returned.
   */
  const toggleTwisty = (twisty: HTMLElement): void => {
    const want = twisty.dataset.twisty !== "open";
    const def = phoneViewport() ? false : twisty.dataset.twistyDefaultWide === "open";
    if (want === def) liveTreeOpen.delete(s.sessionId);
    else liveTreeOpen.set(s.sessionId, want);
    liveRepaint();
  };
  /**
   * ENTER AND SPACE, on the one control this panel has.
   *
   * `role="button"` is a promise (`liveTwisty` makes it), and the promise
   * includes the keys: a native `<button>` fires `click` on both, a `<span>`
   * fires it on neither. Without this the twisty is pointer-only — and since
   * PR 4 folded a phone's fan-outs by default it is the only route to a
   * session's agent rows, so pointer-only would mean unreachable.
   *
   * ON THE BLOCK, not on the twisty: the twisty is rebuilt every render and the
   * block is not (`swapLivePanel` keeps the node and replaces its contents), so
   * a per-element listener would have to be re-attached four times a minute.
   * That is the same reason `onclick` sits here.
   *
   * `preventDefault` ON SPACE is what stops the panel — a scroll container
   * since the 460px cap — from paging down under the reader as they open a
   * block.
   */
  block.onkeydown = (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    const t = ev.target as HTMLElement | null;
    if (!t || typeof t.closest !== "function") return;
    const twisty = t.closest<HTMLElement>("[data-twisty]");
    if (!twisty) return;
    ev.preventDefault();
    // HELD KEYS DO NOT FIRE A CONTROL. A native `<button>` activates Space on
    // KEYUP, so holding it never repeats; this handler is on keydown (which is
    // where Enter's own activation is), so an autorepeating Space would toggle
    // the block at the OS repeat rate — tens of full panel repaints, ending on
    // whichever parity the reader let go on. `ev.repeat` is the one-line
    // equivalent of the native keyup rule.
    //
    // AFTER `preventDefault`, not before: a held Space that returned early
    // without it would page the panel — a scroll container since the 460px cap —
    // down under the reader on every repeat but the first, which is the exact
    // default this handler exists to suppress.
    if (ev.repeat) return;
    toggleTwisty(twisty);
  };
  block.onclick = (ev) => {
    const t = ev.target as HTMLElement | null;
    if (!t || typeof t.closest !== "function") return;
    // CONTROLS FIRST, then links, and the order is load-bearing rather than
    // stylistic. Every branch uses `closest`, so a control drawn INSIDE a row —
    // which is exactly what live-nesting PR 4's per-row twisty is — matches both
    // its own selector and the row's. Whichever branch is tested first wins, so
    // testing `[data-agent]` first would navigate away from a button whose only
    // job is to toggle. A control must never be a link, at any nesting depth.
    //
    // THE PER-SESSION TWISTY (PR 4), whose whole rule lives in `toggleTwisty`
    // above — the keyboard reaches the same function, and the exact-undo rule
    // is stated once there.
    const twisty = t.closest<HTMLElement>("[data-twisty]");
    if (twisty) {
      toggleTwisty(twisty);
      return;
    }
    // THE FOLD CONTROL, AND IT MUST BE TESTED BEFORE `[data-parent-row]` BELOW.
    // The control is drawn INSIDE `.live-say`, which carries its owner's routing
    // attribute — so `closest` matches both, and whichever branch runs first
    // wins. Tested after the twisty and before the routing branches, exactly
    // where this handler's stated rule puts it: "CONTROLS FIRST, then links. A
    // control must never be a link, at any nesting depth."
    const sayMore = t.closest<HTMLElement>("[data-say-more]");
    if (sayMore?.dataset.sayMore) {
      const key = sayMore.dataset.sayMore;
      if (liveSayOpen.has(key)) liveSayOpen.delete(key);
      else liveSayOpen.add(key);
      liveRepaint();
      return;
    }
    if (t.closest("[data-more]")) {
      if (liveAgentsExpanded.has(s.sessionId)) liveAgentsExpanded.delete(s.sessionId);
      else liveAgentsExpanded.add(s.sessionId);
      liveRepaint();
      return;
    }
    // THE ATTACH LINK, and this branch exists only to get OUT of the way. It is
    // a real `<a target="_blank">`, so the browser's default action is what
    // opens the terminal; without the early return the same click would also
    // route the page behind it to the session's drill-down, and the reader would
    // come back from the terminal to a page they never navigated.
    if (t.closest("[data-attach]")) return;
    // A DRAG THAT SELECTED TEXT IS NOT A CLICK — and it goes HERE, below every
    // control and above every navigation branch, which is the whole subtlety.
    // This row became worth selecting in live-uniform PR 4: the sentence used to
    // be a two-line clamp and is now an eight-line block of `<code>` spans and a
    // scrollable `<pre>` — paths, commands and error strings a reader copies.
    // Without it, mousedown in the prose, drag, mouseup fires a click on
    // `.live-say[data-parent-row]` and navigates the panel away mid-copy.
    //
    // ABOVE THE CONTROLS IS WHERE IT DOES NOT GO, and a first version put it
    // there. Chrome does NOT collapse a selection on mousedown over a button, so
    // the exact sequence this guard exists for — select a path out of the
    // sentence, then reach for the twisty or "▾ more" — had its first click
    // eaten. Verified with real `Input.dispatchMouseEvent`, not synthetic
    // `.click()`, which collapses nothing and cannot see the bug.
    // (`pipelineview.ts` gets away with the guard at the top because its handler
    // is navigation-only. This one is not, and the ordering rule stated at the
    // head of this handler — CONTROLS FIRST, then links — governs it too.)
    if (globalThis.getSelection?.()?.isCollapsed === false) return;
    const agent = t.closest<HTMLElement>("[data-agent]");
    if (agent?.dataset.agent) {
      location.hash = sessionHash + "/agent/" + encodeURIComponent(agent.dataset.agent);
      return;
    }
    if (t.closest("[data-parent-row]")) location.hash = sessionHash;
  };

  // THE MAIN-LOOP ROW IS UNIFORM (live-uniform PR 2): EVERY non-folded session
  // draws a `.live-kids` block whose first child is its `main loop` row, whether
  // it delegated or not. The session's own line is IDENTITY, STATE AND MONEY;
  // what the loop is running, how many calls it has made and what it last said
  // are one line down, at one x, on every row of the panel.
  //
  // WHAT THIS REPLACES is a shape that depended on whether the session happened
  // to delegate: with agents, model/count/sentence moved to a child row; without
  // them, all three stayed on the session line, ~36px left of where the
  // delegating session put them. Two rows about the same three facts, at two
  // different x, decided by something the reader is not looking for.
  //
  // `tree` NO LONGER GOVERNS THE MAIN-LOOP ROW — it governs only the AGENT rows
  // beneath it. A COLLAPSED block therefore keeps model, count and sentence on
  // its main-loop row and hides exactly what the twisty says it hides; the
  // collapsed chip (`3 agents · 2 running`) still says what that is.
  //
  // THE FOLD STILL WINS, and it is now the ONLY thing that does: a folded ghost
  // gets no `.live-kids` at all, so the model pill, the tool tooltip and the
  // parent line remain the whole of it. One line per dead-looking session is the
  // fold's entire job, and a child row inside it would defeat it.
  const agents = sortLiveAgents(s.agents ?? []);
  const nests = !folded && agents.length > 0;
  const tree = nests && liveTreeExpanded(s.sessionId, agents, narrow);

  // THE WAVE BOUNDARY, and both kinds of expansion state are reset on it.
  //
  // An interval in which the session reports NO agents is the end of the
  // fan-out every choice on this block was made about. `pruneLiveExpansion`
  // does not cover it — the SESSION is still here, it is merely between waves —
  // so without this a block collapsed at 09:00 was still collapsed when a
  // brand-new fan-out arrived at 14:00, silently folded away with no twisty
  // ever drawn in between to say why. Same argument the `+N more` state has
  // made since it shipped: state whose subject is gone is a state the reader
  // never asked for and cannot see the cause of.
  //
  // THE NARRATION LOG'S CACHE USED TO BE DROPPED HERE TOO, on the same boundary:
  // its twisty lived only on the `main loop` row, so between waves an open log
  // had no control on screen and would spring back hours later showing what the
  // loop was saying before the last fan-out ended. The log is gone (live-row v3
  // PR 4) and so is that hazard — the sentence a row draws now is the one the
  // current payload carries, and there is no client-side cache of prose at all.
  if (agents.length === 0) liveTreeOpen.delete(s.sessionId);
  // STICKY EXPANSION, dropped here — at the TREE DECISION and not inside the
  // `if (tree)` branch that renders the agent rows, which is where it sat when
  // the twisty landed. A session expanded at 8 agents that shrinks back under
  // the cap has no `+N more` row left to collapse it, so its id would sit in the
  // set for the life of the tab and a later fan-out would re-expand by itself;
  // a COLLAPSED block draws no agent rows at all, so gating the cleanup on the
  // tree meant exactly the sessions whose rows nobody can see never got cleaned.
  // (The justification used to cite a `!tree` early return, which live-uniform
  // PR 2 deleted — a collapsed block now renders on past this line for its
  // `main loop` row. The delete is unaffected: what matters is that it runs
  // whatever the twisty says, and here it does.) Under the cap there is nothing
  // to expand, so the state has no meaning: forget it.
  // (Folded ghosts are left alone: their rows are unreachable either way, and
  // this is the shape the state had before the fold existed.)
  if (!folded && agents.length <= LIVE_AGENT_ROW_MAX) liveAgentsExpanded.delete(s.sessionId);

  const row = el("div", { class: "live-parent" });
  row.dataset.parentRow = "";
  // THREE CELLS, in this order and no other (live-nesting PR 3): who this row
  // is (`.live-main`, and the only cell that grows), what qualifies it
  // (`.live-marks`), and the money (`.live-rail`, one fixed column since
  // live-row v3 — it shipped as four). The
  // split is what gives the TITLE the elastic width — before it, the title
  // shared one flex row with the chips and lost, so a 60-character title was
  // cut to 30 while a `$0.00` sat at full width beside it.
  const main = el("span", { class: "live-main" });
  // The twisty column leads the line — the ONLY thing before the state dot, and
  // present on EVERY parent row: the control on a block that has a tree, an
  // inert slot of the same width on one that doesn't (`liveTwistySlot`, which
  // carries the argument). One left edge for every session, whatever it happens
  // to be running; only real children indent past it. It lives inside
  // `.live-main` rather than as a fourth cell of the parent row so the
  // three-cell structure PR 3 established (who / what qualifies / the numbers)
  // is not widened by a control.
  // `narrow` DELIBERATELY DOES NOT GO INTO THIS CALL, and that is the fix
  // round's correction rather than an oversight. What the twisty writes into
  // the DOM is the WIDTH-INDEPENDENT half of the default — the desktop answer —
  // because the handler puts the width back on at tap time, where a rotation
  // cannot have gone stale under it. See `liveTwisty` for the two pins the
  // render-time version wrote, and `toggleTwisty` for the read that replaces it.
  main.append(
    nests ? liveTwisty(tree, agents.length, liveTreeDefaultOpen(agents)) : liveTwistySlot(),
  );
  main.append(el("span", { class: `live-dot ${s.state}` }));

  const proj = s.project ? projectLabel(s.project) : "—";
  // THE TITLE IS DECIDED BEFORE THE PROJECT IS DRAWN, because the project's own
  // rule depends on the answer. See the two comments below, which are one rule
  // read in two halves.
  const title = s.title ?? s.sessionId.slice(0, 8);
  const titleText = title === proj ? "" : title;
  // THE PROJECT, ONCE PER RUN OF CONSECUTIVE ROWS THAT SHARE IT (live-row v3,
  // cheap win 2). Under `mini` three rows in a row read `claude-usage`, at up to
  // 20ch each, in the cell the whole row is starved of — it is the GROUP's
  // label, repeated per row. #99 did this for one case (an untitled session
  // whose title IS the project name) and the rule generalises.
  //
  // CONSECUTIVE, never "seen anywhere on the panel": the panel is ordered by
  // state and recency, not grouped by project, so hiding a project's second
  // appearance three rows below its first would read as a different session
  // rather than as the same one. `prevProject` is the row directly above inside
  // this host group, and the caller resets it per group and per list.
  //
  // AND ONLY WHILE THE ROW STILL HAS A TITLE. The two suppressions compose: an
  // untitled session already renders an EMPTY title cell (#99, just above), so
  // suppressing its project too would leave a row identified by nothing at all —
  // a dot, a model pill and an age, on a panel whose job is to say which session
  // is which. The blank-title rule wins; this one stands down for that row, and
  // the row after it compares against the project that row still shows.
  const repeatProj = prevProject !== null && prevProject === proj && titleText !== "";
  // SUPPRESSED IN CSS, NOT BY BLANKING THE TEXT, and the phone is why. The
  // prototype emitted the cell empty; on a 393px screen that leaves a row whose
  // first line is a dot and a chip, because the phone layout makes the PROJECT
  // the identity (it gives the title a line of its own and hides the model
  // outright — see "THE PHONE LAYOUT" in server.ts). A row is not the same
  // shape at both widths, so the decision cannot be baked into the text.
  // The class carries it instead: ".live-proj.repeat" is capped to zero width on
  // the desktop sheet and the phone block's own ".live-main .live-proj" rule —
  // same specificity, later in source — hands the name straight back.
  const projEl = el("span", { class: repeatProj ? "live-proj repeat" : "live-proj" }, proj);
  // The FULL label in the tooltip, because the cell is capped in CSS now
  // (`acme-billing-reconciliation-v2`, a stand-in for a real 30-character
  // project name, is 205px of nowrap, unshrinkable width and
  // it took that width out of the title) and an ellipsised project name must
  // still be identifiable. Set unconditionally, then overwritten below for a
  // pending one — that row's tooltip has something more important to say, and
  // it names the directory the label came from anyway.
  projEl.title = s.project ?? proj;
  if (s.projectPending) {
    // Provisional: derived from the heartbeat's cwd because the session has no
    // ingested rows yet. Marked, never silently presented as the real thing.
    projEl.classList.add("muted");
    projEl.title = `${s.project ?? proj} — project not ingested yet, showing the session's working dir`;
  }
  main.append(projEl);
  // THE TITLE, unless it would print the project name a second time.
  //
  // `/api/live`'s title precedence ends in the basename of the session's cwd
  // (routes.ts), which is the string `projectLabel` just rendered one cell to
  // the left — so an UNTITLED session drew `agent-usage  agent-usage` and
  // told the reader nothing twice. Untitled is rarer than it was — a command
  // WITH arguments and a leading `<pasted_content …>` envelope are both titles
  // now (`firstUserTextFromEntry`), which is 113 sessions' worth of the corpus
  // recovered on 2026-09-22 — but it is still a state: an argless `/clear`
  // opening, a bot-driven session, a transcript of nothing but injected turns.
  //
  // Blanked rather than substituted: this panel has no second name for a
  // session, and the row is still identified by the project — which is why the
  // project-once rule stands down on exactly this row (see `repeatProj` above).
  // The list used to read "the project, the model and the attach chip"; neither
  // of the other two is a guarantee. Live-row v3 hides the model pill while the
  // tree is open, and the attach glyph is drawn only for a zmx session on a host
  // with a ttyd. On a blank-titled row with an open tree and no attach, the
  // project name is the whole of the row's identity.
  //
  // But the CELL STAYS, empty, and that is the part worth stating. `.live-title`
  // is the only growing child of `.live-main`, so removing it entirely let the
  // model pill and the age slide left against the project name — untitled rows
  // then carried their `working 2m` at a different x than every titled row
  // above and below them, on a panel whose whole layout argument is that a
  // reader scans one column. An empty elastic cell holds the column.
  // (On a phone that cell is a LINE of its own — `.live-main .live-title` is
  // `flex: 1 1 100%` there — so the stylesheet hides it at `:empty`, where an
  // empty line would be pure scroll.)
  main.append(el("span", { class: "live-title" }, titleText));
  // THE ATTACH LINK (live-attach Tier 1): this session's terminal, one click
  // away, served by the host's own ttyd. Drawn only when the host has a ttyd
  // base AND the session reported a zmx name; neither half is guessable, so a
  // row missing either shows nothing — no placeholder, no dead link.
  //
  // WHERE IT SITS is the whole of what this comment has to say, and the first
  // version of it claimed a guarantee it did not have. It said the chip was put
  // in `.live-main` rather than `.live-marks` because the marks cell clips from
  // the right — true, and useless, because `.live-main` CLIPS FROM THE RIGHT
  // TOO. Appended last it was simply the first thing main dropped, and
  // `flex-shrink: 0` cannot help with that: the loss is the cell's clip, not
  // the chip's sizing.
  //
  // So it goes HERE, between the title and the trailing info (the model pill and
  // the age). DOM order is what a clipping cell drops in, so order IS the
  // priority: everything after this point is a fact the reader can get from the
  // drill-down, while this is the one thing on the row that DOES something.
  // Narrowing now eats the age, then the model, and the chip survives both.
  //
  // Measured rather than asserted — headless Chrome, this module's real output
  // under the real stylesheet, on the widest row this panel draws (a 20ch
  // project label, `Opus 5 (1M context)`, a 65-character title):
  //
  //   appended last:  whole at >= 860px of window, partial 850-810, GONE <= 800
  //   here:           whole at >= 690px,           partial 680-640, gone <= 630
  //
  // i.e. it now survives 170px further down, and stays whole through 800 and 760
  // where it used to be invisible. Below ~630px nothing survives in this cell
  // but the twisty, the dot and the title's own 12ch floor, which already
  // overruns main's box — that is far under the 1100px this panel supports (see
  // the `.live-main` note in server.ts) and is not a width the chip can be
  // rescued at without taking the title's place.
  const attachUrl = liveAttachUrl(attachBase, s.zmxSession);
  if (attachUrl) {
    // A GLYPH, NOT THE WORD (live-row v3, cheap win 3). This chip is a CONTROL,
    // not information — the only thing on the row that does something — and the
    // word cost ~60px of `.live-main` on every zmx session, in the cell every
    // other change in this PR is feeding. A terminal prompt says the same thing
    // in ~26px, and it is a shape a reader recognises without reading.
    //
    // NOTHING IS LOST TO THE CUT, which is the condition for making it: the
    // sentence the word used to imply is now the ACCESSIBLE NAME (`aria-label`,
    // which wins over the glyph's own text for a screen reader) and the tooltip
    // still names the zmx session. A glyph with no accessible name would be a
    // link announced as "❯_".
    const attach = el(
      "a",
      { class: "live-attach", href: attachUrl, target: "_blank", rel: "noopener noreferrer" },
      "❯_",
    );
    attach.dataset.attach = "";
    attach.title = `open this session's terminal (zmx ${s.zmxSession}) in a new tab`;
    // THE ACCESSIBLE NAME CARRIES THE SESSION NAME TOO, and it did not when the
    // glyph landed. A row of identical "attach to this session's terminal" links
    // is exactly the ambiguity the tooltip already avoids for a sighted reader —
    // a screen reader listing the page's links needs the same discriminator, and
    // "this session" resolves to nothing out of the row's context.
    attach.setAttribute("aria-label", `attach to this session's terminal (zmx ${s.zmxSession})`);
    main.append(attach);
  }
  // THE MODEL PILL IS THE FOLDED GHOST'S ALONE (live-uniform PR 2). It was
  // `!tree` — "no `main loop` row is drawn, so this line has to carry the
  // model" — and that test is now true of exactly one shape: a folded ghost,
  // which gets no `.live-kids` at all. Every other row reads its model off the
  // `.live-kmodel` on the main-loop row one line down, and printing both would
  // be the same model for the same actor twice, 26px apart (it is also the
  // largest fixed item in this cell after the title's floor — 124.6px at its
  // 20ch ceiling, measured; see the stylesheet's `.live-model`).
  //
  // RE-GATED RATHER THAN DELETED, deliberately. A ghost has no second row to
  // read the model off, so dropping the branch outright would delete the fact
  // for every idle session behind the fold rather than de-duplicate it.
  if (s.model && folded) {
    // Its own column, and it may not wrap: `Opus 5 (1M context)` breaking over
    // two lines is what made the shipped row twice as tall as it needed to be.
    // Ellipsised past its ceiling rather than allowed to grow, with the full
    // label in the tooltip so nothing is lost by the cut.
    const model = el("span", { class: "pill live-model" }, s.model);
    model.title = s.model;
    main.append(model);
  }

  const age = el(
    "span",
    { class: `live-age ${s.state}` },
    liveStateLabel(s.state, Date.parse(s.stateSinceIso), s.lastActiveAtMs !== null, nowMs),
  );
  // HONESTY MARKERS (live-agents v2, PR 6). Three provenances now reach this
  // row and they are not equally trustworthy, so the panel says which one it is
  // rather than presenting all three as the same dot:
  //
  //   * TOLD — the CLI's hook events said so. The default, and unmarked: an
  //     unmarked row is the exact case, which is what the rewrite bought.
  //   * INFERRED — this row was told `working` and then every event that would
  //     have ended the turn was lost, so the dashboard decayed it to idle on a
  //     10-minute timer. Marked, because "we guessed" and "the CLI said" must
  //     not look identical.
  //   * UNARMED — no hook event has EVER reached this session, so it is running
  //     on the pre-v2 counter/transcript inference entirely. Marked per ROW and
  //     not per host, deliberately: the hooks arm a machine going forward, so a
  //     host can legitimately have both kinds of row at once, and a host-level
  //     label would be wrong about half of them.
  //
  // They live in `.live-marks` — the SECOND of the parent line's three cells,
  // between the age (the last thing in `.live-main`) and the rail — along with
  // the "probably finished" hint, the waiting session's message and the
  // `compacting` chip. Everything in it qualifies the state to its left. Before
  // the rail these were loose children of one flex row and the markers rendered
  // on the WRONG SIDE of the age they qualify ("· inferred idle 4m").
  //
  // THE COUNT HAS LEFT THIS CELL (live-uniform PR 2). It arrived in PR 4 as the
  // tool tail's replacement on the rows that had no `main loop` row to carry it;
  // every non-folded row has one now, so the chip is drawn there and nowhere
  // else. Nothing took its slot — this cell simply has one fewer member, which
  // is width back for the attention message that used to lose first.
  //
  // THE CELL CLIPS FROM THE RIGHT, so the append order below is a PRIORITY
  // ORDER and it is a documented contract, most important first:
  //
  //   1. the `compacting` chip      — why a row has been sitting still
  //   2. the honesty markers        — `· inferred` / `· no hooks`
  //   3. the agents summary         — `3 agents · 2 running`
  //   4. the attention message      — or the "probably finished" hint
  //
  // AND THE ATTENTION MESSAGE STILL LOSES FIRST, unchanged: it is last here and
  // it is the longest thing in the cell, which is right — it wraps to its own
  // line under the phone block, where it is the reason to read this panel at
  // all.
  const marks = el("span", { class: "live-marks" });

  // THE COMPACTING CHIP, and it is FIRST in this cell rather than last.
  //
  // TOLD, not guessed: `PreCompact` fired and neither `PostCompact`, a
  // `SessionStart{source:compact}` nor the turn's `Stop` has closed it. It sits
  // in `.live-marks` and not in the rail because it is not a figure — it is the
  // one chip that explains a session about to spend a minute doing nothing the
  // user asked for, and the rail's column is reserved for the one number that
  // must line up down the panel.
  //
  // Its POSITION is the second half of the same argument. This cell clips from
  // the right (`overflow: hidden`), so the last child in it is the first thing
  // to disappear on a narrow window — and appended last, the chip was fully
  // invisible by ~460px of row width. The one element that explains why a row
  // has been sitting still cannot be the one the row drops first: it goes ahead
  // of the honesty markers, which qualify a state the reader can already see.
  // (It read "the honesty markers and the tool tail" until PR 4; the tail is not
  // in this cell — or on any row — any more. The priority list above is the
  // cell's actual membership.)
  if (s.compactionPending) {
    marks.append(
      el(
        "span",
        {
          class: "pill warn-pill",
          title:
            "the CLI raised PreCompact for this session — it is compacting its " +
            "context now, and clears when the compaction finishes or the turn ends",
        },
        "compacting",
      ),
    );
  }
  if (s.inferred) {
    const mark = el("span", { class: "live-infer" }, "· inferred");
    mark.title =
      "no hook event ended this turn — the dashboard decayed it to idle after " +
      "10 minutes without corroboration, rather than the CLI telling it";
    marks.append(mark);
  } else if (s.hooksFirstSeenIso === null) {
    const mark = el("span", { class: "live-infer" }, "· no hooks");
    mark.title =
      "this session has never sent a hook event, so its state is inferred from " +
      "counter movement and transcript growth (the pre-v2 behaviour). Paste the " +
      "hooks block from deploy/install-capture-scripts.sh on this machine.";
    marks.append(mark);
  }
  if (s.lastActiveAtMs === null && s.state !== "needs-attention") {
    // Not "idle 3s": this server has never seen this session move, so it has no
    // idea how long it has been quiet — most often a tab left open for days
    // that only outlived the last restart. Excluded for a waiting session,
    // whose age is the prompt's, and is known exactly.
    age.title = "no activity observed since the dashboard started";
  }
  if (s.state === "needs-attention") {
    age.title =
      "this session is waiting for you — it clears when the session moves " +
      "again (or after 30 minutes)";
  }
  // AGE AND `ctx` ARE ONE GROUP, NOT TWO SIBLINGS (`.live-when`), and the phone
  // is the whole reason. On the desktop this wrapper is invisible: it is a flex
  // box with the same 8px gap `.live-main` uses, holding two nowrap children
  // that neither grow nor shrink, so the row measures and clips exactly as it
  // did when both were direct children — the floor arithmetic in server.ts is
  // unchanged.
  //
  // Down in the phone block `.live-main` WRAPS. Line 1 carries the twisty, the
  // dot, the project and this trailing pair, and a long project
  // (`acme-billing-reconciliation-v2`, a stand-in for a real 30-character
  // project name, 205px) makes that line overflow 393px.
  // Flex breaks lines by item, so the two figures were split: the age stayed on
  // line 1 and `% ctx` wrapped alone onto a line of its own, between the project
  // and the title — an orphan figure with nothing beside it to say what it
  // qualifies, and a whole extra line per row on the panel with the least
  // vertical room there is. As one item the pair breaks together and stays
  // readable as "working 10m · 75% ctx".
  const when = el("span", { class: "live-when" });
  when.append(age);
  // `ctx` BESIDE THE AGE IT QUALIFIES (live-row v3, cheap win 4), out of the
  // money rail. It is the one rail figure that is not money: "how much room this
  // turn has left" is a fact about the session's STATE, which is exactly what
  // `working 10m` says one gap to its left, and in the rail it was being read
  // down a column against three costs it has nothing to do with.
  //
  // IT COSTS `.live-main` ~55px AND GIVES THE RAIL BACK 8ch + a gap, which is
  // close to a wash in pixels and a clear win in meaning — but it does RAISE
  // main's hard floor, so the stylesheet's arithmetic block counts it (see the
  // `.live-main` note in server.ts). It goes AFTER the age rather than before
  // it: main clips from the right, and between the two the age is the one a
  // reader scans down the panel.
  if (s.contextPct !== null) {
    const ctx = el("span", { class: "live-ctx" }, `${liveContextLeftPct(s.contextPct)}% ctx`);
    ctx.title = "context window remaining";
    when.append(ctx);
  }
  main.append(when);
  // THE COLLAPSED BLOCK'S CHIP, and its place in this cell is the same priority
  // argument as everything else here. It goes AFTER the honesty markers, which
  // are glued to the age they qualify one cell to the left, and BEFORE the
  // attention message — it is the only thing on a collapsed
  // line that says what the line is hiding, so it must outlive the prose beside
  // it when the cell clips from the right. It is short (`3 agents · 2 running`,
  // nowrap, ~90px) and it is drawn only while the block is collapsed, so the
  // expanded case pays nothing for it.
  //
  // IT IS THE LAST OF THE THREE `!tree` BRANCHES STILL ALIVE ON THIS LINE, and
  // it is alive because `nests && !tree` means COLLAPSED-WITH-AGENTS, which
  // live-uniform PR 2 preserves exactly: the twisty still hides the agent rows,
  // and this chip is still the only thing on the line that says what it hid.
  // (Its two neighbours went: the count moved to the main-loop row, which every
  // non-folded session now has, and the sentence with it.)
  if (nests && !tree) marks.append(liveAgentsSummary(agents));
  if (s.state === "needs-attention" && s.attentionMessage) {
    // The hook's own words. Appended as a TEXT node by `el`, never as HTML: it
    // is CLI-authored but quotes whatever the prompt asked to run.
    marks.append(el("span", { class: "live-attn-msg" }, s.attentionMessage));
  } else if (s.finishedHint) {
    marks.append(
      el(
        "span",
        {
          class: "live-finished",
          title:
            "was working for a while and then went quiet — a guess from the " +
            "shape of the activity, not something the transcript states",
        },
        "· probably finished",
      ),
    );
  }

  // THE PARENT ROW'S OWN TOOLTIP, which this row did not have before live-row v3
  // PR 4: the tool name and its input summary, which used to be a cell in
  // `.live-marks` and are now one hover away.
  //
  // A FOLDED GHOST'S ONLY, since live-uniform PR 2 — the same re-gate the model
  // pill above took, for the same reason. This was `!tree`: "no `main loop` row
  // carries the tool name, so this row's tooltip must". A folded ghost is now
  // the only row with no main-loop row, and on every other row two tooltips for
  // one loop would be the duplication this shape exists to remove.
  //
  // SET ONLY WHEN THERE IS SOMETHING TO SAY. An empty `title` on every row of
  // the panel is a hover target that flashes an empty box, and the cells inside
  // this row (the project, the age, the cost) all carry their own titles, which
  // win inside their own boxes either way.
  if (folded && s.toolName) {
    row.title =
      (s.state === "working"
        ? `this session's loop is on ${s.toolName}`
        : `this session's last tool call was ${s.toolName}`) +
      (s.toolSummary ? ` ${s.toolSummary}` : "");
  }
  row.append(main, marks);

  // THE RAIL, and as of live-row v3 it is ONE COLUMN: the session's cost.
  //
  // Burn, % by reset and ctx were `.pill`s in a flex tail until live-nesting
  // PR 3, which made all four right-aligned cells of a fixed grid so each is
  // read as a column rather than as a chip whose x depends on what else the row
  // happened to carry. That argument still holds for the money; what changed is
  // the WIDTH the argument is spending. The rail measured 329px of a row that,
  // since the split landed (#111/#112), is 722px of content at a 1600px window
  // — 46% of the row, against 30% in the panel's original full-width life — and
  // it is what pushed `.live-main` to render the project name as `clau…`.
  // (722 = P − 46 at the 768px panel a 1600px window's default split gives; this
  // comment said "~754px" and "44%", which was half the window with neither the
  // page's padding nor the split handle taken off it.)
  //
  // WHAT LEFT, AND WHERE EACH WENT (nothing is deleted):
  //   * `ctx`  — beside the age, in `.live-main`, which is what it qualifies.
  //   * burn and `% by reset` — into this cell's TOOLTIP, and summed once in the
  //     panel head (`renderLivePanel`). "$52.88/h" on one row answers nothing a
  //     reader acts on: four sessions each show their own share of ONE shared
  //     5-hour bucket, so the four figures had to be added mentally before they
  //     meant anything — in the panel's widest track (13ch).
  //
  // STILL A GRID, with one track, and that is deliberate rather than left over.
  // A child row fills exactly the cost cell (#62's alignment invariant), which
  // is a statement about the FIRST cell of every rail on the panel; a flex child
  // here would size to its own row's content and the costs would stop sharing an
  // x, which is the one thing this structure exists to prevent.
  const pct = s.burnPerHour !== null ? projectedPct(s, lim) : null;
  const burn = s.burnPerHour !== null ? `${formatUsd(s.burnPerHour)}/h` : null;
  row.append(
    liveRail(
      railCell(
        // Muted at zero AND at null, on one argument: neither is a figure worth
        // shouting. Zero is the mockup's rule (a session that has cost nothing
        // yet should not be the loudest number in its own column); null is the
        // em-dash placeholder below, which must not be drawn at 13px/650 in --fg
        // as if it were money.
        s.sessionCostUSD === 0 || s.sessionCostUSD === null ? "live-cost zero" : "live-cost",
        s.sessionCostUSD !== null ? formatUsd(s.sessionCostUSD) : null,
        // The two figures that left the rail, on the cell they were beside.
        // Composed from clauses rather than a template with holes in it: a row
        // with no burn yet (the first minute of a session, and every remote row
        // between syncs) must say what it knows, not "— /h · — by reset".
        //
        // THE FIRST CLAUSE IS CONDITIONAL TOO. An event-only row has no cost at
        // all, and "session cost (subagents included)" over an em dash would be
        // labelling a figure that is not there instead of saying why.
        [
          s.sessionCostUSD !== null
            ? "session cost (subagents included)"
            : "no cost yet — this session has never rendered a status line",
          burn ? `${burn} measured over the last 15 minutes of this session` : null,
          // The percentage is formatted ONCE, here, and the " by reset" suffix
          // belongs to the head's chip rather than to this sentence. This used
          // to build the chip's string and then `replace(" by reset", "")` its
          // own suffix back off.
          pct !== null ? `${livePctText(pct)}% of the 5-hour limit by the reset` : null,
        ]
          .filter((p) => p !== null)
          .join(" · "),
      ),
    ),
  );
  block.append(row);

  // THE FOLD IS THE ONLY EARLY RETURN LEFT (live-uniform PR 2). It used to be
  // `if (!tree)` — a treeless session and a collapsed one both stopped here with
  // their narration back on the parent line. Everything below is now drawn for
  // every session the fold did not take, and the session's own sentence branch
  // that stood here is GONE: `liveMainRow` draws it, once, for every one of them.
  if (folded) return block;

  // THE PLAN STRIP, between the session's own line and its loop's. It is a fact
  // about the SESSION — which plan, which round, which leg — so it sits above
  // `.live-kids`, whose rows are all about actors (the main loop, then each
  // subagent). A folded ghost never reaches this line, and the server sends it
  // null for one anyway: the two agree by rule, not by luck.
  //
  // ABSENT IS THE COMMON CASE and draws nothing at all — no placeholder, no
  // empty line — the same contract every optional cell on this panel keeps.
  if (s.plan) block.append(livePlanLine(s.plan));

  // ONE `.live-kids` PER LIVE SESSION, always holding the main-loop row first.
  //
  // `.solo` MARKS A BLOCK WITH NO AGENTS, and it is a marker for the stylesheet
  // rather than a style in itself. `.live-kid`'s connector (`::before`/`::after`
  // at left:13px) is drawn as descending FROM THE TWISTY, and a session with no
  // agents has no twisty — only `liveTwistySlot`'s inert column, 12px wide on a
  // desktop and 28px at phone width since PR 4 — so on that block the rule
  // would hang off nothing. (At phone width there is no connector to hang at
  // all: PR 4 sets `content: none` on both pseudo-elements there, which makes
  // this class redundant AT THAT WIDTH ONLY.) The class is what the sheet keys on because
  // CHILD COUNT CANNOT TELL THE TWO APART: a collapsed block with agents also
  // renders exactly one `.live-kid`, and there the connector is right. The 36px
  // indent stays either way — it is what puts a solo session's model, count and
  // sentence at the same x as a delegating session's.
  //
  // KEYED ON `nests`, THE SAME BOOLEAN THE TWISTY IS DRAWN FROM, and not on a
  // second `agents.length === 0` written out here. The class means "there is no
  // twisty for the connector to descend from", which is the twisty's own
  // condition restated — two expressions for it agreed only by the ordering luck
  // that `folded` has already returned by this line.
  const kids = el("div", { class: nests ? "live-kids" : "live-kids solo" });
  kids.append(liveMainRow(s, agents, tree, nowMs));
  // THE TWISTY GOVERNS THE AGENT ROWS AND NOTHING ELSE. A collapsed block keeps
  // everything above this line and draws none of what is below it, which is
  // exactly what its `3 agents · 2 running` chip promises.
  if (tree) {
    // Sticky expansion was already dropped up by the tree decision, where it runs
    // for a collapsed block too (`pruneLiveExpansion` only covers sessions that
    // left the payload entirely; that one is the same session, merely smaller).
    const expanded = liveAgentsExpanded.has(s.sessionId);
    // The expanded path is CAPPED too. The server sends every agent in the window
    // and the map is bounded at 32 per session there — but "the server currently
    // bounds it" is not a bound this panel has, and one runaway session must not
    // be able to render an unbounded column of rows over the rest of the page.
    const shown = expanded
      ? agents.slice(0, LIVE_AGENT_EXPANDED_MAX)
      : agents.slice(0, LIVE_AGENT_ROW_MAX);
    for (const a of shown) kids.append(liveAgentRow(a, nowMs));
    if (agents.length > LIVE_AGENT_ROW_MAX) {
      const kid = el("div", { class: "live-kid" });
      // When even the expanded list is capped the row says so rather than
      // implying "show fewer" is the whole story — a silent truncation would be
      // this panel claiming a fan-out is smaller than it is.
      const hidden = agents.length - shown.length;
      const label = expanded
        ? hidden > 0
          ? `show fewer · ${hidden} not shown`
          : "show fewer"
        : `+${agents.length - LIVE_AGENT_ROW_MAX} more`;
      const more = el(
        "div",
        {
          class: "live-krow live-kmore",
          title: expanded
            ? hidden > 0
              ? `collapse back to the first ${LIVE_AGENT_ROW_MAX} subagents — this session has ` +
                `${agents.length}, more than the ${LIVE_AGENT_EXPANDED_MAX} rows this panel will draw`
              : `collapse back to the first ${LIVE_AGENT_ROW_MAX} subagents`
            : "show every subagent this session has running",
        },
        label,
      );
      more.dataset.more = "";
      kid.append(more);
      kids.append(kid);
    }
  }
  block.append(kids);
  return block;
}

/**
 * The payload as one view of the provider switch draws it: only that view's
 * rows. A host whose rows all belong to another view is left out, because the
 * empty group says "no live sessions" about the machine. A host the server sent
 * empty stays: its reaper report is about the machine, not a subscription.
 */
export function liveForView(l: Live, view: Provider): Live {
  return {
    ...l,
    hosts: l.hosts.flatMap((h) => {
      const sessions = h.sessions.filter((s) => (s.corpus ?? DEFAULT_PROVIDER) === view);
      return h.sessions.length && !sessions.length ? [] : [{ ...h, sessions }];
    }),
  };
}

/**
 * The LIVE panel: one block per beating session, grouped by host, hidden when
 * nothing is beating.
 *
 * The idle fold is the load-bearing bit. In the real corpus most beating
 * sessions are ghosts — terminal tabs left open for days, whose status line
 * still renders every 10s forever. Listing them flat buries the two sessions
 * that are actually doing something, so anything idle longer than 30 minutes
 * collapses into one expandable line per host.
 *
 * `narrow` IS THE PANEL'S ONE WIDTH-AWARE DECISION, and it is a PARAMETER
 * rather than a `matchMedia` call in here (phone campaign PR 4). Everything
 * else this panel does at phone width is CSS; the fan-out's default state
 * cannot be, because a `display: none` on the agent rows would leave the twisty
 * saying "open" and the reader with no gesture that changes anything. So the
 * one boolean is derived at the two call sites in `webclient.ts` — the same
 * `(max-width: 560px)` query `renderLimits` already reads, once per render, for
 * the same reason it gives — and threaded through `liveRow` to
 * `liveTreeDefaultOpen`. It DEFAULTS FALSE so every existing caller, the tests
 * included, keeps the desktop answer it had.
 */
export function renderLivePanel(
  l: Live | null,
  lim: Limits | null,
  narrow = false,
  view: Provider = DEFAULT_PROVIDER,
): HTMLElement | null {
  // Pruning happens HERE, above the guard, and against the whole payload: the
  // guard below is the normal overnight outcome, so anything pruned inside the
  // per-host loop is pruned only on the nights it doesn't matter.
  // It also runs before the view filter, so switching views keeps what the
  // reader had opened in the other one.
  if (l) pruneLiveExpansion(l);
  l = l && liveForView(l, view);
  // Still gated on a session existing SOMEWHERE, even though a reaper-only host
  // now renders as an empty group below. A house with nothing running is the
  // common overnight state, and turning the panel into a permanent "no live
  // sessions · reaper 30s ago" fixture would cost the one thing its absence
  // says clearly. The empty group earns its place beside a host that IS busy —
  // which is when "that machine went quiet" is a claim worth doubting.
  if (!l || !l.hosts.length || !l.hosts.some((h) => h.sessions.length)) return null;
  // One reference instant for the render, taken from the SERVER's clock: every
  // age in this panel is server-relative, and the browser's clock may not agree.
  const nowMs = Date.parse(l.generatedAt) || Date.now();

  // `data-focus-owner`: THIS PANEL CARRIES ITS OWN FOCUS, and nothing else may
  // try. `swapLivePanel` re-focuses by `data-session` and by reaper host, which
  // is the only identity that survives a panel re-sorting itself six times a
  // minute; the page-wide key in `webshared.ts` reads tag + class + label +
  // position, and every row here draws the same `▸`, the same `❯_` and the same
  // `▾ more`. So that key can only answer with a neighbour, and a neighbour
  // here is a DIFFERENT SESSION — Enter on it opens that session's tree or
  // attaches to its terminal. The attribute is read by `captureFocus`, which
  // declines the whole subtree; see `FOCUS_OWNER` for why it is declined there
  // rather than in each of the callers that rebuild this panel (there are two,
  // on two different timers, and skipping it in one of them was a fix that
  // measured as fixed and was not).
  const panel = el("div", { class: "panel live-panel", "data-focus-owner": "" });
  const head = el("div", { class: "panel-head" });
  // ONE PASS over the payload for everything in the head. It was five reduces
  // (working, total, waiting, the burn sum and the projected sum), each walking
  // every session of every host, on a panel that repaints every 10 seconds — and
  // the projection was recomputed per row inside its own.
  //
  // THE COUNTS SPAN EVERY ROW, THE MONEY SPANS THE VISIBLE ONES, and that split
  // is the point rather than an accident of where the code sits. "5 open" is a
  // census: a ghost idle for six hours is still an open session and still shows
  // in the fold's own summary line. The two figures beside it are not a census —
  // they are what the reader can see burning right now, and a folded ghost's
  // burn added into a total whose rows are behind a closed `<details>` is a
  // number with no visible source. Near the 30-minute boundary that difference
  // is live: a row folds itself out of the list on one repaint and its burn
  // would have kept counting in the sum on the next.
  //
  // The fold test is the SAME call the per-host loop below makes (`liveFolds`
  // over the same `nowMs`), not a second rule that happens to agree today.
  let working = 0;
  let total = 0;
  let waiting = 0;
  // NULL IS "NOT MEASURED", NOT ZERO — the distinction the comment below has
  // always claimed and `> 0` did not keep. A house whose sessions have all
  // genuinely measured $0.00/h is not the same as a house nothing has a burn
  // for yet, and the second is the normal state for the first minute after a
  // restart. Only a real figure moves these off null.
  let burnSum: number | null = null;
  let pctSum: number | null = null;
  for (const h of l.hosts) {
    for (const s of h.sessions) {
      total++;
      if (s.state === "working") working++;
      else if (s.state === "needs-attention") waiting++;
      if (liveFolds(s.state, quietMs(s, nowMs), s.sessionDurationMs)) continue;
      if (s.burnPerHour !== null) burnSum = (burnSum ?? 0) + s.burnPerHour;
      const p = projectedPct(s, lim);
      if (p !== null) pctSum = (pctSum ?? 0) + p;
    }
  }
  const counts = el(
    "span",
    {
      class: "muted",
      style: "font-size:12px",
      // Says what the dot means NOW that hooks are the signal: the CLI's own
      // events, with the counter/transcript inference behind them only for
      // rows the hooks have never reached (marked "no hooks") and for turns
      // whose end events were lost (marked "inferred").
      title:
        "working / idle is what the CLI's hook events said — working from " +
        "the prompt or an outstanding tool call, idle from the turn's Stop; " +
        "waiting = the CLI asked for a human and nothing has moved since. " +
        'Rows marked "no hooks" or "inferred" fall back to counter and ' +
        "transcript movement instead.",
    },
    // The waiting count leads when there is one: it is the only number here
    // that is a request rather than a report.
    `${waiting ? `${waiting} waiting · ` : ""}${working} working · ${total} open`,
  );
  // THE TWO FIGURES THAT LEFT THE RAIL, SUMMED ONCE WHERE THE SUM MEANS
  // SOMETHING (live-row v3).
  //
  // `$52.88/h` on one row answers nothing a reader acts on. What matters is the
  // house's burn against ONE shared 5-hour limit — the bucket is account-wide
  // (see docs/rate-limits.md: there is no per-model bucket), so a session's
  // share of it is only readable added to every other session's. Four rows each
  // shouting their own share, in the panel's widest track, was four numbers that
  // had to be added mentally before they meant anything.
  //
  // ADDED ACROSS HOSTS ON PURPOSE, for the same reason: both machines spend the
  // same account's limit. `null` is "not measured yet" and contributes nothing —
  // it is not zero, and the row-level tooltips still say which rows had a figure
  // at all. When NO row has a figure the chip is not drawn at all, which is a
  // different statement from "$0.00/h" and the one that is true.
  //
  // ADDED OVER THE ROWS THE PANEL DRAWS UNFOLDED, though — see the pass above.
  // The counts beside it are a census and the money is not.
  //
  // The per-row values are NOT deleted: each one is in its own cost cell's
  // tooltip (`liveRow`). One number stops being shouted four times; no number
  // stops being available.
  //
  // INSIDE the counts span, not beside it: `.panel-head` is
  // `justify-content: space-between`, which with two children pins the title
  // left and the summary right and with four would spread all four evenly
  // across the head. Each figure keeps its OWN `title` — a nested span's
  // tooltip wins over its parent's inside its own box, which is the same trick
  // the subagent row's launch label already uses.
  if (burnSum !== null) {
    counts.append(" · ");
    counts.append(
      el(
        "span",
        {
          class: "live-head-burn",
          title:
            "every unfolded session's measured burn, added — the 5-hour limit " +
            "is account-wide, so one session's share only reads against the rest",
        },
        `${formatUsd(burnSum)}/h`,
      ),
    );
  }
  if (pctSum !== null) {
    counts.append(" · ");
    counts.append(
      el(
        "span",
        {
          class: "live-head-reset",
          title:
            "share of the 5-hour limit these sessions eat by the reset, at their " +
            "measured burn — the projection is uncapped, so it can exceed 100%",
        },
        `${livePctText(pctSum)}% by reset`,
      ),
    );
  }
  // THE NARRATION TOGGLE, in the head's trailing group rather than beside the
  // title (live-row v3 PR 4). `.panel-head` is `space-between`, so a third
  // top-level child would spread all three across the head; it goes INSIDE the
  // counts span, like the two figures above it, and keeps its own tooltip — a
  // nested span's title wins over its parent's inside its own box.
  //
  // A CONTROL, IN THE ONE PLACE ON THIS PANEL THAT IS NOT A ROW. The precedent
  // is the agent sheet's layout toggle (`agentsheet.ts`): a small text switch
  // that says what it will do rather than what is on, so a reader who has never
  // seen it can predict the click. It is a `<button>` and not a styled span,
  // because it does something and a keyboard has to be able to reach it.
  //
  // IT REPAINTS RATHER THAN RE-FETCHING. The sentence is already in the payload
  // the panel is holding — turning it off is a rendering decision and costs no
  // request, which is also why it takes effect on the same frame as the click.
  counts.append(" · ");
  const narration = el(
    "button",
    {
      type: "button",
      class: "live-narr-toggle",
      title: liveNarrationOn()
        ? "hide the sentence line under each row — counts and states stay"
        : "show what each session, loop and subagent last said, under its row",
    },
    liveNarrationOn() ? "narration on" : "narration off",
  );
  narration.onclick = (ev) => {
    // The head is not inside a block, so nothing here would route the click
    // anywhere — but this control sits in a panel whose every other clickable
    // thing navigates, and stopping the bubble is what keeps that true if the
    // head ever gains a handler of its own.
    ev.stopPropagation();
    setLiveNarration(!liveNarrationOn());
    liveRepaint();
  };
  counts.append(narration);
  // THE DEPTH SWITCH, beside the toggle it depends on and hidden with it: a
  // control that sets how many lines of narration are drawn says nothing at all
  // while narration is off, and leaving it there would be the panel offering a
  // setting with no visible effect. It CYCLES rather than offering four buttons
  // — the head is the one place on this panel that is not a row and it has ~40px
  // to spend — and its label says the CURRENT depth while its tooltip says what
  // the click will do, which is the opposite of the narration toggle beside it
  // for a reason: that one is binary, so "what it will do" and "what is on" are
  // the same word; this one has four states and needs to show which it is in.
  if (liveNarrationOn()) {
    counts.append(" · ");
    const token = liveSayLinesToken();
    const next = SAY_LINE_STEPS[(SAY_LINE_STEPS.indexOf(token as never) + 1) % SAY_LINE_STEPS.length]!;
    const depth = el(
      "button",
      {
        type: "button",
        class: "live-narr-toggle",
        title:
          `each sentence is clamped to ${token === "all" ? "no limit" : `${token} lines`} — ` +
          `click for ${next === "all" ? "all of it" : `${next} lines`}. A row that overflows ` +
          "draws its own control to open just that one",
      },
      token === "all" ? "all lines" : `${token} lines`,
    );
    depth.onclick = (ev) => {
      ev.stopPropagation();
      cycleLiveSayLines();
      // THE PER-ROW OVERRIDES GO WITH IT. They are exceptions to a default, and
      // when the reader moves the default the exceptions are answers to a
      // question that is no longer being asked — leaving them means switching to
      // "all lines" and finding rows that are still individually expanded, with
      // a "▴ fewer lines" control that folds them BELOW everything around them.
      liveSayOpen.clear();
      liveRepaint();
    };
    counts.append(depth);
  }
  head.append(
    el("h2", {}, view === "claude-work" ? "Live sessions · Claude work" : "Live sessions"),
    counts,
  );
  panel.append(head);

  // A COPY, because `l` is the payload `webclient.ts` retains between polls and
  // hands back to every repaint: `Array.prototype.sort` mutates in place, so
  // rendering was reordering the caller's own state as a side effect. Harmless
  // while the only consumer sorts it the same way every time, and precisely the
  // kind of harmless that stops being true when a second reader appears.
  for (const h of [...l.hosts].sort((a, b) => a.host.localeCompare(b.host))) {
    // A host with no sessions used to be skipped outright. It can't be: the
    // server seeds an EMPTY GROUP for every host that has a reaper report
    // precisely so a machine whose rows were all wiped still says something,
    // and skipping it collapsed "reaper ran away with this host" back into
    // "this host is quiet" — the ambiguity the report exists to remove.
    const note = reaperNote(
      h,
      nowMs,
      h.sessions.some((s) => s.hooksFirstSeenIso !== null),
      l.toldIdleAfterSeconds,
    );
    if (!h.sessions.length && !note) continue;
    const hostHead = el("div", { class: "live-host" });
    hostHead.append(el("span", { class: "pill" }, h.host));
    if (h.synced) {
      // Same note pattern as the retrospective panels' freshness caveats: this
      // machine pushes its transcripts, so anything DB-derived for it (the $/h
      // chip, and the transcript signal behind the dot) lags by about this much.
      // Gated on `synced`, not on a non-zero lag — the local host has one too
      // (its own ingest runs once a minute), and calling this machine a "synced
      // host" was exactly the mislabel a missing lag map used to produce.
      hostHead.append(
        el(
          "span",
          { class: "muted", style: "font-size:11px" },
          `synced host — costs up to ~${Math.round(h.signalLagSeconds / 60)} min behind`,
        ),
      );
    }
    // THE REAPER REPORT IS A TAP ON A PHONE, AND A LINE EVERYWHERE ELSE.
    //
    // Measured at 393x852: pill + synced caveat + this note wrapped the host
    // header onto a SECOND line (35px against 21), twice — once per host — and
    // the header is chrome above the first live row, which is the one budget
    // the phone campaign is spending. The note is also the part of the header a
    // reader almost never needs: a healthy sweep says so every ten seconds and
    // has said nothing new since the panel was built.
    //
    // A WARN NOTE STILL SPEAKS FOR ITSELF, and that is the split. "no reaper" /
    // "reaper stale" / a refused valve is exactly the state this note exists to
    // surface — hiding it behind a tap would be hiding the one report worth the
    // line — so the collapse is gated on `!note.warn`.
    //
    // AND THE `title` IS NOT REACHABLE ON A PHONE AT ALL. It is a hover
    // affordance; a touch screen has no hover, so on this arm the prose behind
    // it was simply unread. Tapping the chip reveals BOTH halves as a line
    // under the header — the counts (`text`) and the explanation (`title`) —
    // which is more than a phone reader had before, not less.
    let reaperFull: HTMLElement | null = null;
    if (note) {
      if (narrow && !note.warn) {
        const open = liveReaperOpen.has(h.host);
        const chip = el(
          "button",
          {
            type: "button",
            class: "live-reaper live-reaper-tap",
            "aria-expanded": open ? "true" : "false",
            // The accessible name a one-word label cannot carry on its own.
            "aria-label": "reaper report for this host",
            // WHICH HOST THIS CHIP BELONGS TO, for `swapLivePanel`'s refocus
            // pass. The host header is NOT one of the nodes that keeps its
            // identity across the 10s swap (only `.live-row[data-session]`
            // blocks are), so the focused chip is destroyed and focus drops to
            // `<body>` every ten seconds — the same defect the twisty had, on
            // the panel's only other control. Keyed by host for the same reason
            // the twisty is keyed by session: the element is gone by the time
            // its replacement exists, and this is what the two have in common.
            "data-reaper-host": h.host,
          },
          "reaper",
        );
        reaperFull = el(
          "div",
          { class: open ? "live-reaper-full open" : "live-reaper-full" },
          `${note.text} — ${note.title}`,
        );
        const host = h.host;
        chip.onclick = (ev) => {
          // The head is not a row, so nothing routes this click anywhere today
          // — the same belt the narration toggle in the panel head wears, for
          // the same reason.
          ev.stopPropagation();
          const nowOpen = !liveReaperOpen.has(host);
          if (nowOpen) liveReaperOpen.add(host);
          else liveReaperOpen.delete(host);
          chip.setAttribute("aria-expanded", nowOpen ? "true" : "false");
          reaperFull!.classList.toggle("open", nowOpen);
        };
        hostHead.append(chip);
      } else {
        hostHead.append(
          el(
            "span",
            {
              class: `live-reaper${note.warn ? " alarm" : ""}`,
              title: note.title,
            },
            note.text,
          ),
        );
      }
    }
    panel.append(hostHead);
    // MODULE STATE, NOT DOM STATE, is what makes the open report survive: this
    // panel is rebuilt and swapped every 10 seconds, so a report held open by a
    // `hidden` flag on the node would close itself under the reader within one
    // poll. Same resolution the per-session twisty's map already has.
    if (reaperFull) panel.append(reaperFull);

    if (!h.sessions.length) {
      // The empty group's body, and it names WHY the group is here. A group with
      // no rows exists for exactly one reason — a sweep reported under this
      // name — and `POST /api/reaper` resolves that name through alias-or-raw
      // without feeding the `unaliasedHosts` diagnostic (deliberately: that set
      // is bounded, and an unauthenticated ingress must not be able to crowd out
      // a real config gap with invented names). So a typo'd or unmapped sender
      // can put a host on this panel that nothing else explains — unless the
      // group explains itself, which is what this line is for.
      panel.append(
        el(
          "div",
          {
            class: "muted",
            style: "font-size:12px; padding: 2px 6px 4px",
            title:
              "This host group has no live sessions at all — it is here because " +
              "a reaper sweep reported under this name. Either the machine is " +
              "genuinely empty, or its rows were wiped; if the name itself is " +
              "unfamiliar, some sender is posting reports under it.",
          },
          "no live sessions — group shown because its reaper reported",
        ),
      );
      continue;
    }

    const live: LiveSession[] = [];
    const folded: LiveSession[] = [];
    for (const s of h.sessions) {
      (liveFolds(s.state, quietMs(s, nowMs), s.sessionDurationMs) ? folded : live).push(s);
    }
    // Waiting-for-a-human first, then working, then the freshly-idle, newest
    // activity first within each — and `sessionId` last, always. Every key
    // above it changes on its own schedule while the whole panel is swapped
    // every 10s, so without a total order two rows can trade places between
    // renders; a click that straddles the swap then lands on a DIFFERENT
    // session's drill-down. (A rank function, not the two-way ternary this
    // used to be: with three states that comparator ordered `idle` ahead of
    // `working` whenever it met a red row.)
    live.sort(
      (a, b) =>
        liveStateRank(a.state) - liveStateRank(b.state) ||
        Date.parse(b.stateSinceIso) - Date.parse(a.stateSinceIso) ||
        a.sessionId.localeCompare(b.sessionId),
    );
    const attachBase = h.attachBase ?? null;
    // THE PROJECT-ONCE RULE'S SCOPE, and it is spelled here rather than inside
    // the row because only this loop knows what "the row above" is. It resets at
    // the top of every host group — a group is a heading, so its first row is
    // never a repeat of the row above the heading — the folded list below starts
    // its own run (the ghosts are behind a `<details>` that is closed by
    // default, so the row above the first ghost is often not on screen at all),
    // and it resets again after any row that drew an open tree (see below: a
    // tree puts child lines between the two labels).
    let prevProject: string | null = null;
    for (const s of live) {
      const block = liveRow(s, nowMs, lim, false, attachBase, prevProject, narrow);
      panel.append(block);
      // A BLOCK WITH CHILD ROWS BREAKS THE RUN — and since live-uniform PR 2
      // every live block has them, so ON THIS ARM THE SUPPRESSION HAS STOOD
      // DOWN ENTIRELY. That is the correct outcome rather than a rule quietly
      // failing: the test is "consecutive sessions" against what a reader
      // actually sees, which is "consecutive LINES", and the premise the
      // suppression is sold on is that the name is still on screen DIRECTLY
      // ABOVE. A main-loop row between two session lines falsifies that premise
      // on every row, exactly as a fan-out's six rows did before.
      //
      // THE RULE ITSELF IS NOT REMOVED, because the OTHER arm still uses it: the
      // fold's ghosts (`prevFoldedProject`, below) draw no `.live-kids` at all,
      // so consecutive ghosts really are consecutive lines and the second one is
      // still suppressed. `repeatProj` and `.live-proj.repeat` stay for them.
      //
      // Read off the rendered block rather than recomputed from `s`: what
      // matters is whether child rows were actually drawn, which is exactly what
      // `.live-kids` being present means. A second copy of `liveRow`'s decision
      // here could drift from the one that did the drawing.
      prevProject = block.querySelector(".live-kids")
        ? null
        : s.project
          ? projectLabel(s.project)
          : "—";
    }

    if (folded.length) {
      const fold = el("details", { class: "live-fold" });
      if (liveFoldOpen.has(h.host)) fold.open = true;
      fold.addEventListener("toggle", () => {
        if (fold.open) liveFoldOpen.add(h.host);
        else liveFoldOpen.delete(h.host);
      });
      // The header counts from the SAME clock as the rows it hides, so the two
      // can't disagree. A session nothing has ever seen move has no age at all,
      // so the summary drops to a floor ("30m+") rather than inventing one.
      const ages = folded.map((s) => quietMs(s, nowMs));
      const known = ages.filter((v): v is number => v !== null);
      const oldest =
        known.length === ages.length
          ? `quiet up to ${liveDuration(Math.max(...known))}`
          : `quiet ${liveDuration(LIVE_IDLE_FOLD_MS)}+`;
      fold.append(
        el(
          "summary",
          {},
          `${folded.length} idle session${folded.length > 1 ? "s" : ""} · ${oldest}`,
        ),
      );
      // Freshest first; never-observed (null) sorts last, then session id to
      // keep the order total.
      folded.sort((a, b) => {
        const qa = quietMs(a, nowMs);
        const qb = quietMs(b, nowMs);
        if (qa === null || qb === null) {
          if (qa !== qb) return qa === null ? 1 : -1;
        } else if (qa !== qb) return qa - qb;
        return a.sessionId.localeCompare(b.sessionId);
      });
      let prevFoldedProject: string | null = null;
      for (const s of folded) {
        // Passed for uniformity rather than for effect: a folded ghost has
        // `nests === false`, so it draws no twisty and never reaches the
        // default. One call shape for both arms is cheaper to keep true than a
        // second one that is right only while the fold stays flat.
        fold.append(liveRow(s, nowMs, lim, true, attachBase, prevFoldedProject, narrow));
        prevFoldedProject = s.project ? projectLabel(s.project) : "—";
      }
      panel.append(fold);
    }
  }

  if (l.unaliasedHosts.length) {
    panel.append(
      el(
        "div",
        { class: "muted", style: "font-size:11px;margin-top:8px" },
        `unmapped sender${l.unaliasedHosts.length > 1 ? "s" : ""}: ${l.unaliasedHosts.join(", ")} — add config.hostAliases`,
      ),
    );
  }
  // THE CLAMP MEASUREMENT, SCHEDULED HERE RATHER THAN AT THE CALL SITES. This
  // panel is built in one place and inserted in two (`webclient.ts`'s route
  // render and its 10s repaint), and both append synchronously — so a frame
  // later the tree is in the document and `scrollHeight` means something, which
  // it does not at this line. Scheduling it here is what keeps the two call
  // sites from having to know the sentence has a measured state at all.
  //
  // `isConnected` IS THE GUARD, not an optimization: `renderLivePanel`'s result
  // is dropped on the floor by some callers (a panel built for a payload that
  // was replaced before the frame ran), and measuring a detached tree reads
  // zeroes and would strip every clamp on the page it never joined.
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      if (panel.isConnected) measureLiveClamps(panel);
    });
  }
  return panel;
}

/**
 * Put a freshly rendered live panel on screen, KEEPING the element identity of
 * every block whose session is still there.
 *
 * The whole panel is re-rendered every 10s, and a plain `replaceWith` destroys
 * every node in it. A pointer press that straddles that swap then releases over
 * a brand-new element: the click either resolves to whatever row now occupies
 * that spot — a different session's drill-down — or is dropped on the common
 * ancestor. Transplanting the original block nodes into the new tree and
 * refreshing their contents in place means the element under the pointer is the
 * same object before and after, and its handler is a closure over its OWN
 * session id, so the worst case is a dropped click rather than a wrong one.
 *
 * Only `.live-row[data-session]` — the BLOCKS — take part. Nothing inside a
 * block may carry `data-session`: a second match per session would collide in
 * the keep map here, and the loser would be dropped from the document.
 *
 * AMBIGUOUS IDS LOSE IDENTITY, NEVER A ROW. The rule above is a rule about this
 * module's own markup, and it holds — but the id itself comes from a payload
 * this dashboard does not author. A corrupt disk mirror can restore the same
 * session under two host groups (`heartbeat.ts` restores without deduping), and
 * a last-wins map plus `replaceWith` — which MOVES a node rather than copying
 * it — would then transplant the one kept block into the first slot, leave the
 * second slot's fresh node replaced by a node that has since moved away, and
 * delete a row from the page. So a duplicated id is dropped from the keep map
 * entirely: both rows render fresh, both are clickable, and the only thing lost
 * is the element identity of a session the payload is already lying about.
 *
 * AND THE KEYBOARD'S PLACE SURVIVES IT TOO (phone PR 4 fix round). The BLOCK
 * keeps its identity here; the twisty inside it does NOT — `replaceChildren`
 * destroys the focused element, and a destroyed element takes focus to `<body>`.
 * Measured on the real panel: after toggling a twisty with Enter, and again on
 * EVERY 10s poll while merely sitting on one, `document.activeElement` was
 * `BODY` — so a keyboard reader lost the panel four times a minute, and the one
 * gesture that proves the control works (open it, then close it again) had to be
 * re-Tabbed to. The twisty is the only control this panel has and since PR 4 the
 * only route to a phone's agent rows, so this is the difference between "keyboard
 * reachable" and "keyboard usable". Noted by SESSION rather than by element, for
 * the same reason everything else here is: the element is gone by the time the
 * new one exists, and the session id is what the two have in common. A session
 * that left the payload gets no focus back — there is nothing to focus, and
 * moving it to a neighbouring row would be a worse lie than dropping it.
 */
export function swapLivePanel(oldPanel: HTMLElement, next: HTMLElement): void {
  // Read BEFORE anything is detached: `activeElement` is `body` the moment the
  // focused node leaves the document. `[data-twisty]` rather than `.live-twisty`
  // is the same selector the block's click and key handlers route on — the empty
  // slot carries the class but no attribute, no role and no tabindex, so it can
  // never be the active element anyway.
  const active = oldPanel.ownerDocument?.activeElement as HTMLElement | null;
  const inPanel = active && typeof active.closest === "function" && oldPanel.contains(active);
  const refocus = inPanel
    ? (active.closest<HTMLElement>("[data-twisty]")?.closest<HTMLElement>("[data-session]")
        ?.dataset.session ?? null)
    : null;
  // AND THE PANEL'S OTHER CONTROL, keyed by host (phone campaign PR 5 fix
  // round). The reaper chip lives in a `.live-host` header, and no host header
  // survives this swap — the keep map is `.live-row[data-session]` only — so a
  // reader who tapped a report open and left focus on the chip lost it on the
  // next poll, four times a minute, exactly as the twisty did before PR 4's fix
  // round. A host that left the payload gets nothing back, for the same reason:
  // there is no chip to focus and a neighbouring host's would be a lie.
  const refocusHost = inPanel
    ? (active.closest<HTMLElement>("[data-reaper-host]")?.dataset.reaperHost ?? null)
    : null;
  const keep = new Map<string, HTMLElement>();
  const seen = new Set<string>();
  for (const r of oldPanel.querySelectorAll<HTMLElement>(".live-row[data-session]")) {
    const id = r.dataset.session;
    if (!id) continue;
    if (seen.has(id)) {
      keep.delete(id); // ambiguous: keep neither, so neither can be moved
      continue;
    }
    seen.add(id);
    keep.set(id, r);
  }
  // `delete` after the first use, for the same reason from the other side: two
  // FRESH nodes sharing an id must not both claim the one kept block.
  for (const fresh of [...next.querySelectorAll<HTMLElement>(".live-row[data-session]")]) {
    const id = fresh.dataset.session;
    if (!id) continue;
    const existing = keep.get(id);
    if (!existing) continue;
    keep.delete(id);
    existing.replaceChildren(...fresh.childNodes);
    existing.className = fresh.className;
    fresh.replaceWith(existing);
  }
  oldPanel.replaceWith(next);
  // AFTER the new panel is in the document: focusing a detached element is a
  // no-op in every browser, and the kept blocks only rejoin the page on the line
  // above. `preventScroll` because the caller restores `scrollTop` immediately
  // after this returns (see `repaintLive`) — a focus that scrolled the panel
  // would be undone one statement later anyway, and would fight the reader.
  if (refocus !== null) {
    for (const r of next.querySelectorAll<HTMLElement>(".live-row[data-session]")) {
      if (r.dataset.session !== refocus) continue;
      r.querySelector<HTMLElement>("[data-twisty]")?.focus({ preventScroll: true });
      break;
    }
  }
  // WALKED, NOT SELECTED, and that is the same rule `agentsheet.ts` states at
  // `focusOriginatingBar`: a host name is payload-supplied text, and building
  // `[data-reaper-host="…"]` out of one is how a quote in the data becomes a
  // thrown SyntaxError. There are at most a handful of hosts.
  if (refocusHost !== null) {
    for (const b of next.querySelectorAll<HTMLElement>("[data-reaper-host]")) {
      if (b.dataset.reaperHost !== refocusHost) continue;
      b.focus({ preventScroll: true });
      break;
    }
  }
}
