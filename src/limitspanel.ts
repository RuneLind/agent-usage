// The USAGE-LIMITS panel: the three gauge cards (5-hour session, Fable weekly,
// weekly all-models), the pacing prose under them, and the burn-up chart that
// replaces a card's flat bar.
//
// Lifted out of `webclient.ts` on the same one-way terms as `liveview.ts`,
// `agentsheet.ts`, `searchpalette.ts` and `pipelineview.ts`: this module imports
// NOTHING from the entry point, so the dependency runs one way and the panel is
// importable (and DOM-testable) without booting the page. What stayed behind in
// `webclient.ts` is `renderLimits`, `fableCard`, `calibrateControl` and
// `submitCalibration` — and only ONE of the four is pinned there by the
// language. `submitCalibration` ASSIGNS the `limits` / `weeklySeries` /
// `fiveHourSeries` / `calHistory` bindings the overview fetch owns and then
// calls `renderRoute`, and an ES module cannot assign to an imported binding.
// The other three are kept with it as its call chain (`renderLimits` builds the
// card row, `fableCard` mounts the control, `calibrateControl` builds the form
// that calls it); the first two only READ those bindings and the third touches
// none of them. All four call in here for every card, chart and note line.
//
// `svgEl`, the `RecentModelSeries` envelope and `EVEN_BURN_LABEL` live in
// `webshared.ts` for the reason that file's header gives: every one of them has
// callers on the parts of the page that stay put. For `svgEl` and the envelope,
// living anywhere later in the import chain would cycle; `EVEN_BURN_LABEL` sits
// with them as co-location judgement, not necessity.

import { formatCountdown, formatRelative, formatTokens, formatUsd, localHm } from "./format";
import { el, type LimitWindow, type Limits, type Pace, type Projection } from "./liveview";
import { readPref, writePref } from "./pref";
import { DEFAULT_PROVIDER, PROVIDER_LABELS, type Provider, type QuotaProvider } from "./providers";
import { EVEN_BURN_LABEL, svgEl, type RecentModelSeries } from "./webshared";

/** One weekly window from /api/limits/calibration (newest first). */
export interface CalWeek {
  windowStart: string;
  resetsAt: string | null;
  points: { at: string; spentUSD: number; pct: number }[];
  fit: { budgetUSD: number; offsetUSD: number } | null;
  fableCostUSD: number;
  fableTokens: number;
  totalCostUSD: number;
  current: boolean;
}

// --- Realtime usage limits (5h / weekly gauges + Fable consumption) ----------

/**
 * Gauge ramp thresholds (%): shared by the bar fill color AND the big card
 * number, so the two can never disagree about where amber/red begins.
 */
const GAUGE_WARN_PCT = 50;
const GAUGE_DANGER_PCT = 80;

/** Gauge fill color ramps green -> orange -> red as the window fills. */
function gaugeColor(usedPct: number): string {
  if (usedPct >= GAUGE_DANGER_PCT) return "var(--danger)";
  if (usedPct >= GAUGE_WARN_PCT) return "var(--warn)";
  return "var(--accent2)";
}

/**
 * One limit card: label + reset/badge on top, a big value, and muted note
 * lines underneath. The body is a percentage + thin bar (`usedPct`), a plain
 * value with no bar (`value` — e.g. a dollar amount), or a "n/a" placeholder
 * (`usedPct: null`, window missing from the snapshot) so the card keeps its
 * grid slot. Every card in the limits row goes through this one builder.
 */
export function limitCard(opts: {
  label: string;
  corner?: Node | string;
  usedPct?: number | null;
  /**
   * `usedPct` refined to one decimal (`LimitWindow.usedPercentageFine`). When
   * present it REPLACES the integer in the big number — and only there: the
   * amber/red ramp still reads the integer, so a card cannot change color a
   * tenth of a percent before or after the gauge it is drawn from says so.
   *
   * Null on every card whose window ships no refinement, which is all of them
   * but the weekly one.
   */
  usedPctFine?: number | null;
  approx?: boolean; // "~48%" — estimated, not measured
  value?: string; // plain value body instead of percentage + bar
  /** Where the current burn rate lands at the reset, drawn as a ghost segment. */
  projectedPct?: number | null;
  /** 0–1 of the window elapsed: the on-track mark (even burn to the reset). */
  tickFraction?: number | null;
  /**
   * Drawn INSTEAD of the flat bar when present (a card's burn-up chart — see
   * `whenChart`; all three cards pass one when their series and window allow
   * it). It carries the same three readings the bar does, over time rather than
   * at a point: the fill becomes the curve, the projection ghost becomes the
   * dashed continuation, the on-track tick becomes the even-burn diagonal.
   * Passing both would say the same thing twice.
   */
  chart?: Node | null;
  /**
   * The window this `usedPct` was read in has already reset: the number is
   * drawn grey as "N% last" over an empty track, so it cannot pass for the
   * current reading. "last", not "before reset": the phone strip's 88px
   * number column does not fit "100% before reset" (109.6px).
   */
  lapsed?: boolean;
  notes?: (string | Node)[];
  title?: string; // hover detail for the whole card
}): HTMLElement {
  const card = el("div", { class: "limit-card" });
  const top = el("div", { class: "limit-top" });
  top.append(el("div", { class: "limit-label" }, opts.label));
  if (opts.corner !== undefined) top.append(el("div", { class: "limit-reset" }, opts.corner));
  card.append(top);

  if (opts.value !== undefined) {
    card.append(el("div", { class: "limit-pct small" }, opts.value));
  } else if (opts.lapsed && opts.usedPct !== null && opts.usedPct !== undefined) {
    card.append(
      el(
        "div",
        { class: "limit-pct muted" },
        String(Math.round(opts.usedPct)),
        el("span", { class: "unit" }, "% last"),
      ),
      el("div", { class: "limit-track" }),
    );
  } else if (opts.usedPct === null || opts.usedPct === undefined) {
    card.append(
      el("div", { class: "limit-pct muted" }, "n/a"),
      el("div", { class: "limit-track" }),
    );
  } else {
    const used = Math.round(opts.usedPct);
    // One decimal where the window carried one, the integer everywhere else.
    // `toFixed(1)` rather than the raw number so a refinement that lands on a
    // whole value still reads "94.0" — a big number that drops and regrows a
    // digit as spend arrives is a worse gauge than either form on its own.
    const fine = opts.usedPctFine;
    const shown =
      fine === null || fine === undefined ? String(used) : fine.toFixed(1);
    const pct = el(
      "div",
      { class: "limit-pct" },
      `${opts.approx ? "~" : ""}${shown}`,
      el("span", { class: "unit" }, "% used"),
    );
    // The number itself turns amber/red past the shared thresholds (the bar
    // always carries the ramp color); below the warn mark it stays default.
    if (used >= GAUGE_WARN_PCT) pct.style.color = gaugeColor(used);
    // The chart is the bar's replacement, not its companion — see `chart`.
    if (opts.chart) {
      card.append(pct, opts.chart);
      return finish(card, opts);
    }
    const track = el("div", { class: "limit-track" });
    const fill = el("div", { class: "limit-fill" });
    fill.style.width = `${Math.max(0, Math.min(100, used))}%`;
    fill.style.background = gaugeColor(used);
    track.append(fill);
    // Where the current rate lands at the reset, as a ghost segment growing out
    // of the fill. Without it the bar tells the AVERAGE story ("28% used, 32%
    // of the week gone — comfortable") while the verdict underneath tells the
    // recent-rate one ("empty 8h early"), and the two read as contradicting
    // each other. Colored by the projection, so a bar heading past the cap goes
    // red before the fill does; a projection at or past 100% also caps the far
    // end of the track — that's the wall it hits.
    const proj = opts.projectedPct;
    if (proj !== null && proj !== undefined && proj > used) {
      const ghost = el("div", { class: "limit-proj" });
      ghost.style.left = `${Math.max(0, Math.min(100, used))}%`;
      ghost.style.width = `${Math.max(0, Math.min(100, proj) - Math.max(0, used))}%`;
      ghost.style.background = gaugeColor(proj);
      track.append(ghost);
      if (proj >= 100) track.append(el("div", { class: "limit-wall" }));
    }
    // The ON-TRACK mark: how much of the window has elapsed, i.e. where the
    // fill would be if you burned the cap evenly from reset to reset. It's a
    // position, not a projection — fill behind it means you have banked a
    // cushion, and the ghost above says whether the current rate spends it.
    // (An earlier build made this a second landing point instead, which put it
    // at ~95% two days into the week and read as nonsense — a marker at this
    // spot has to mean "where should I be right now".)
    const tick = opts.tickFraction;
    if (tick !== null && tick !== undefined) {
      const mark = el("div", { class: "limit-tick" });
      const tickPct = Math.max(0, Math.min(100, tick * 100));
      mark.style.left = `${tickPct}%`;
      mark.title =
        `on track: ${Math.round(tickPct)}% of the window has elapsed, ` +
        `${used}% of the limit is used`;
      track.append(mark);
    }
    card.append(pct, track);
  }
  return finish(card, opts);
}

/** The tail every `limitCard` body shares: the note lines, then the hover. */
function finish(card: HTMLElement, opts: { notes?: (string | Node)[]; title?: string }): HTMLElement {
  for (const note of opts.notes ?? []) {
    card.append(typeof note === "string" ? el("div", { class: "limit-note" }, note) : note);
  }
  if (opts.title) card.title = opts.title;
  return card;
}

/** A rate in %/h: one decimal while small, whole numbers once it's coarse. */
function formatPctRate(pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0) return "0%";
  return pct < 10 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
}

const PACE_PILL_TEXT: Record<Pace["status"], string> = {
  ok: "on pace",
  tight: "tight",
  over: "running out",
};

/**
 * The pacing lines under a gauge — the "will this last?" half of the card.
 * Line one compares the two rates that matter (what you're burning vs what you
 * may burn to reach the reset at exactly 100%); line two turns that into the
 * verdict: where you land at the reset, or how long before you hit the wall.
 *
 * TWO SHAPES, selected by `p.projection` and NOT by which card is asking. The
 * hour-by-hour model answers both questions in better units — dollars per hour
 * you are actually running, and an instant rather than a duration — so a window
 * that carries one says it that way. The weekly all-models window and the Fable
 * gauge both do. Every window that does not keeps the straight-line rate lines
 * below, unchanged: the 5-hour card; a weekly window with no back-extrapolated
 * budget yet (from the reset until the status line first reports 1%) or one that
 * has not cleared the quantisation gate (under 10% AND under 48 h old — see
 * `PROJECTION_MIN_USED_PCT` in `limits.ts`); and Fable whenever that weekly
 * window is itself absent.
 *
 * Worth being precise about what the gated case means here, since this is the
 * function that prints the alternative: the straight-line lines are NOT the
 * accurate fallback the gate protects. They scale with the same rounded gauge
 * (`recentPctPerHour` divides by a budget that is `spentUSD / usedPct`), so one
 * rounding step moves them as much as it moves the curve. What the gate spares
 * the reader is the *appearance* of precision — an hour-by-hour path and a
 * clock-time verdict — not the error underneath it.
 *
 * Exported for `test/webclient.test.ts` only — three cards share it and the
 * branch is the whole point, so which shape each one gets is worth pinning.
 */
export function paceNotes(p: Pace): HTMLElement[] {
  // The projection also has to HAVE a path before the lines below can speak:
  // they name an instant relative to `points[0]`, and an empty array there is
  // not a blank card, it is a throw inside `renderLimits` that takes the entire
  // overview down with it. `project()` always returns at least the anchor, so
  // this covers version skew (a cached `app.js` against a rolled-back server)
  // rather than a shape the current server can produce.
  const proj = p.projection;
  return proj && proj.points.length > 0 ? projectionNotes(p, proj) : rateNotes(p);
}

/**
 * The projection's verdict text: an INSTANT you can sanity-check against your
 * own evening, not a duration you have to add to the clock in your head. "empty
 * in 22h" at 23:00 means 03:00, which is the hour the model is most confident
 * you will not be working.
 *
 * `remainingSeconds` comes from the same `Pace` block, so the "before the reset"
 * clause is the gap between two server-side instants rather than anything read
 * off the browser clock.
 *
 * THREE SENTENCES, not one with holes in it:
 *
 *   * `lands ~N% at reset · likely 44–78%` when the curve never reaches the
 *     cap. The `likely` clause is the P10–P90 band's terminal interval. It
 *     rides on the PAYLOAD carrying `p10`/`p90` — which today means the weekly
 *     card and nothing else, because `src/limits.ts` splices the band onto that
 *     projection alone. Note that this is a different gate from the one the
 *     drawn polygon uses: the chart additionally requires `WhenChartOptions.band`,
 *     so a future card handed the fields would print the clause without drawing
 *     the area. The two are kept in step by the server, not by a shared test.
 *     It is deliberately NOT added to the `empty ~…` branches: those name an
 *     instant, and a percentage range is not a spread on a clock time (the
 *     band's own uncertainty about WHEN would be a different derivation, off a
 *     different measurement).
 *   * `empty since 15:38` when it already has — `project()` pins `emptyAt` to
 *     `now` the moment the gauge reads 100%, and the future tense ("empty
 *     ~today 15:38", printed at 15:38) is a prediction about the past.
 *   * `empty ~tomorrow 09:12 · 1d 4h before the reset` otherwise, with the
 *     trailing clause dropped inside the last minute: `formatCountdown` answers
 *     "now" at or under 30 seconds, and "· now before the reset" is not a
 *     sentence.
 */
export function formatWhen(p: Projection, remainingSeconds: number): string {
  const nowMs = p.points[0]?.[0];
  // The `nowMs` half is defensive only — `paceNotes` never routes an empty path
  // here. Without an anchor there is no "now" to name an instant against, so
  // fall back to the one figure that needs none.
  if (p.emptyAt === null || nowMs === undefined) {
    return `lands ~${Math.round(p.landing)}% at reset${likelyClause(p)}`;
  }
  const resetMs = nowMs + remainingSeconds * 1000;
  const gapSec = Math.max(0, (resetMs - p.emptyAt) / 1000);
  const before = gapSec > 60 ? ` · ${formatCountdown(gapSec)} before the reset` : "";
  if (p.emptyAt <= nowMs) return `empty since ${localHm(new Date(p.emptyAt))}${before}`;
  return `empty ~${clockAt(p.emptyAt, nowMs)}${before}`;
}

/**
 * ` · likely 44–78%` — the band's landing interval, or nothing at all when the
 * projection carries no band (every card but the weekly one, and any payload
 * from a server older than the band).
 *
 * The TERMINAL pair, because the verdict beside it is about the reset: the band
 * is emitted along the whole curve and the last column is the only one that
 * answers the same question `lands ~N%` does. Rounded like the landing it sits
 * next to — the interval is 40 points wide on a median week, so a decimal place
 * would be precision the measurement does not have.
 *
 * Gated on the FIELDS, not on the chart's `band` option — so the clause and the
 * drawn polygon are two decisions kept in step by the server shipping the pair
 * to exactly one card, not by one shared condition.
 */
function likelyClause(p: Projection): string {
  const rawLo = p.p10?.[p.p10.length - 1]?.[1];
  const rawHi = p.p90?.[p.p90.length - 1]?.[1];
  if (rawLo === undefined || rawHi === undefined) return "";
  // Ordered here rather than trusted from the payload: it costs nothing, and
  // `likely 78–44%` would be a worse failure than a slightly wrong bound.
  const lo = Math.round(Math.min(rawLo, rawHi));
  const hi = Math.round(Math.max(rawLo, rawHi));
  // A zero-WIDTH interval after rounding — reachable on a degenerate pool, where
  // the resampler has no spread to contribute and the taper can leave the two
  // edges within half a point of each other. `likely 44–44%` reads as a bug
  // rather than as certainty, so the clause is dropped and `lands ~44% at reset`
  // stands alone, which is what a zero-width band actually says.
  if (lo === hi) return "";
  return ` · likely ${lo}–${hi}%`;
}

/**
 * A future instant as a weekday and a time — "Mon 19:33". Named relatively for
 * the two days a reader would otherwise have to count to ("today"/"tomorrow"),
 * since a weekly window is at most seven days wide and a bare "Fri 19:33" three
 * hours from now reads as a week away.
 *
 * And "next" at the far end, for the same reason from the other side: a weekly
 * window is exactly seven days wide, so the day it can least afford to be vague
 * about is the one that carries TODAY'S weekday name. A window that opened this
 * morning and empties a week out says "Mon" on a Monday, which reads as five
 * minutes ago. Seven days is the only collision the span allows.
 */
function clockAt(ms: number, nowMs: number): string {
  const d = new Date(ms);
  const hm = localHm(d);
  const days = Math.round(
    (new Date(ms).setHours(0, 0, 0, 0) - new Date(nowMs).setHours(0, 0, 0, 0)) / 86_400_000,
  );
  if (days === 0) return `today ${hm}`;
  if (days === 1) return `tomorrow ${hm}`;
  const weekday = d.toLocaleDateString(undefined, { weekday: "short" });
  return days >= 7 ? `next ${weekday} ${hm}` : `${weekday} ${hm}`;
}

/**
 * The hour-by-hour model's two lines. Both numbers on line one share a
 * denominator — hours you were actually RUNNING — so "what I burn" and "what I
 * may burn" are finally the same kind of number; the straight-line pair below
 * compares a 24 h average against a wall-clock allowance, which is why they had
 * to be read as a ratio rather than a difference.
 *
 * The pill takes the PROJECTION's status, not the pace's: it sits immediately in
 * front of the projection's verdict, and a pill disagreeing with the sentence it
 * introduces is worse than either verdict alone.
 */
function projectionNotes(p: Pace, proj: Projection): HTMLElement[] {
  const rates = el(
    "div",
    { class: "limit-note" },
    `≈ ${formatUsd(proj.ratePerRunningHour)}/h while running · ` +
      `${formatUsd(proj.sparePerRunningHour)}/h to spare`,
  );
  // Both lines say what the number IS rather than what it would be in the happy
  // case, because both denominators have a floor and a young window sits on it:
  // the rate divides by `max(1, running hours so far)` and the allowance by
  // `max(0.5, running hours the model still expects`. Naming the floor is the
  // difference between an odd-looking figure and an unexplained one — "over the
  // hours that actually burned" is simply false on a window forty minutes old.
  rates.title = [
    `${formatUsd(proj.ratePerRunningHour)}/h — everything spent this window over the hours ` +
      `that burned, counting at least one (a window younger than that is not extrapolated)`,
    `${formatUsd(proj.sparePerRunningHour)}/h — what is left of the budget over the running ` +
      `hours the model still expects, counting at least half an hour (so a week that ends in ` +
      `hours you never work reports a large but finite allowance, not an infinite one)`,
    // What the model is entitled to claim, said on the card's own hover: it
    // predicts which HOURS burn from four weeks of your rhythm, so it is a
    // statement about your habits and not a measurement of the week ahead.
    "projected hour by hour from the last 4 weeks' rhythm",
    `at the straight-line rate instead: ~${Math.round(p.projectedEndPercentage)}% at reset`,
  ].join("\n");

  const verdict = el("div", { class: "limit-note" });
  verdict.append(el("span", { class: `pace-pill ${proj.status}` }, PACE_PILL_TEXT[proj.status]));
  verdict.append(document.createTextNode(" " + formatWhen(proj, p.remainingSeconds)));
  return [rates, verdict];
}

/**
 * The straight-line rate lines — what every card printed before the projection
 * existed, and what every card without one still prints. Rates are in % of the
 * window per hour so they're directly comparable to the gauge above; the $ and
 * token equivalents ride in the hover title.
 */
function rateNotes(p: Pace): HTMLElement[] {
  const rate = p.recentPctPerHour ?? p.avgPctPerHour;
  // The $/h sits inline rather than in the title: "0.7%/h" is the number that
  // compares to the gauge, but "≈$8/h" is the one that means something on its
  // own, and a hover-only figure is invisible on a phone. Two guards on showing
  // it: only when the pct is `recent`-based (so the $ and the % describe the
  // SAME measurement — otherwise a 0%-used window with live spend would print
  // "0%/h avg (≈ $20/h)", two numbers that contradict each other), and only
  // when it rounds to at least a cent (a 24h-averaged weekly rate on a light
  // week is sub-cent, and "≈ $0.00/h" says nothing).
  const inlineUSD =
    p.basis === "recent" && p.recentUSDPerHour !== null && p.recentUSDPerHour >= 0.005
      ? ` (≈ ${formatUsd(p.recentUSDPerHour)}/h)`
      : "";
  const rates = el(
    "div",
    { class: "limit-note" },
    `${formatPctRate(rate)}/h ${p.basis === "recent" ? "now" : "avg"}` +
      inlineUSD +
      ` · ${formatPctRate(p.allowancePctPerHour)}/h to spare`,
  );
  const detail: string[] = [];
  if (p.recentUSDPerHour !== null) {
    // Lead with tok/h when the $ rate is sub-cent, so the hover never reduces
    // to a bare "≈ $0.00/h".
    const usd = p.recentUSDPerHour >= 0.005 ? `≈ ${formatUsd(p.recentUSDPerHour)}/h` : null;
    const tok =
      p.recentTokensPerHour !== null
        ? `${formatTokens(Math.round(p.recentTokensPerHour))} tok/h`
        : null;
    if (usd || tok) {
      detail.push(`burning ${usd ? usd + (tok ? ` (${tok})` : "") : tok}`);
    }
  }
  if (p.allowanceUSDPerHour !== null) {
    detail.push(
      `budget ≈ ${formatUsd(p.allowanceUSDPerHour)}/h` +
        (p.allowanceTokensPerHour !== null
          ? ` (${formatTokens(Math.round(p.allowanceTokensPerHour))} tok/h)`
          : ""),
    );
  }
  detail.push(
    p.basis === "recent"
      ? "rate measured over this window's most recent activity"
      : "rate averaged over the whole window so far (too little elapsed to measure a recent one)",
  );
  // The tick on the bar is the even-burn reference, so when the recent rate
  // disagrees with the window average, say what the average alone would mean —
  // otherwise a fill sitting comfortably left of the tick and a "running out"
  // verdict look like a bug rather than two different horizons.
  if (p.basis === "recent") {
    detail.push(
      `at the whole-window average instead: ~${Math.round(p.averageProjectedEndPercentage)}% at reset`,
    );
  }
  rates.title = detail.join("\n");

  const verdict = el("div", { class: "limit-note" });
  verdict.append(el("span", { class: `pace-pill ${p.status}` }, PACE_PILL_TEXT[p.status]));
  verdict.append(
    document.createTextNode(
      " " +
        // How far you fall short is the number you can act on — "empty in 4d
        // 11h" against a 4d 18h countdown is a nudge; the same line against 2d
        // is an emergency, and the raw countdown alone doesn't distinguish them.
        (p.status === "over" && p.exhaustsInSeconds !== null
          ? // ALREADY EMPTY reads as its own sentence rather than as a
            // zero-length countdown. `computePace` pins `exhaustsInSeconds` to
            // 0 the moment the gauge reaches 100, and `formatCountdown(0)` is
            // the word "now", so the general branch composed "empty in now".
            // SHARED, so this changes the Claude cards too: a gauge the status
            // line reports at a full 100 now renders `already empty — 4d 2h
            // still to go` where it rendered `empty in now`. Rare there and an
            // improvement, but a cross-provider change rather than a local one.
            // Routine on the opencode budget card, whose percentage is
            // deliberately unclamped, so any month over its allowance sits here.
            p.exhaustsInSeconds === 0
            ? `already empty — ${formatCountdown(p.remainingSeconds)} still to go`
            : `empty in ${formatCountdown(p.exhaustsInSeconds)} — ` +
              `~${formatCountdown(Math.max(0, p.remainingSeconds - p.exhaustsInSeconds))} ` +
              `short of the reset`
          : `lands ~${Math.round(p.projectedEndPercentage)}% at reset`),
    ),
  );
  return [rates, verdict];
}

/**
 * Plot-area height of the weekly burn-up chart, in px (== viewBox units). The
 * card is ~700px wide at full span, so this is a ~10:1 box — enough to read a
 * plateau against a climb without the card growing taller than the two it sits
 * under.
 */
export const WHEN_H = 72;
/**
 * Headroom above the 100% line, in the same units. The cap line needs its whole
 * stroke inside the box, and a projection that overruns the cap has to have
 * somewhere to be drawn — pinning 100% to y=0 put both half outside it.
 */
export const WHEN_TOP_PAD = 4;
/**
 * viewBox width. The SVG stretches to whatever width the card has
 * (`preserveAspectRatio: none`), so this is an ASPECT, not a size — which is
 * why this chart needs none of the `chartWidth()` measuring machinery the
 * series/concurrency panels use. Strokes carry `vector-effect` so the
 * stretching cannot thicken them; every label is HTML, not SVG text, so no
 * glyph is ever scaled.
 */
const WHEN_W = 400;
/**
 * Opacity of the night bands, named because the key has to render the SAME
 * weight — a key whose swatch is darker than the band is a key to a different
 * chart, and 0.05 is faint enough that a literal repeated three lines apart
 * drifts without anyone seeing it.
 *
 * ONE MORE COPY LIVES OUTSIDE THIS FILE and cannot be interpolated into it: the
 * by-model chart shades its quiet hours from the stylesheet instead
 * (`.series-dark { opacity: .05 }`, the `<style>` literal in styles.ts), which
 * has no compiler and no import. Changing this value means changing that rule in
 * the same sitting, or the same night is two different greys on one page.
 */
const DARK_OPACITY = 0.05;
/** Opacity of the per-bucket spend columns, shared with the key for that reason. */
const UNDERLAY_OPACITY = 0.16;
/**
 * The P10–P90 band: a polygon at `BAND_FILL_OPACITY` with both edges stroked at
 * `BAND_EDGE_OPACITY` in `BAND_EDGE_DASH`. Three constants for one mark because
 * the key has to reproduce all three — the swatch is a filled block WITH dashed
 * top and bottom edges, which is the only shape that says "this area, bounded
 * like that" (see `whenSwatch`).
 *
 * The edges are not decoration: the fill alone loses its boundary against the
 * night shading, and the P90 edge is the number `likely X–Y%` quotes.
 */
const BAND_FILL_OPACITY = 0.22;
const BAND_EDGE_OPACITY = 0.45;
const BAND_EDGE_DASH = "1 2";

/**
 * What one card's burn-up chart draws, beyond the series itself.
 *
 * STRUCTURAL rather than a `LimitWindow`, deliberately and while there is still
 * one caller: the Fable card's gauge is an `estimate` block, not a window, and
 * the 5-hour card wants the same chart with a different grid. Passing the three
 * readings the chart actually uses — the reset instant, the measured
 * percentage, the pacing block — is what lets those two adopt it without either
 * of them inventing a `LimitWindow` to satisfy a parameter.
 */
export interface WhenChartOptions {
  /** The window's reset instant, epoch MS (`LimitWindow.resetsAt` is seconds). */
  reset: number;
  /** The measured percentage the curve is scaled to end on. */
  usedPct: number;
  /** Drives the projection: the curve when it carries one, else the ghost line. */
  pace: Pace | null;
  /**
   * Restrict the curve to the models whose id STARTS WITH this string; omitted,
   * every model in the bucket counts.
   *
   * A prefix, not an id, mirroring the server's `FABLE_MODEL_LIKE`
   * (`claude-fable%`): the ids carry dates, so `=== "claude-fable-5"` misses
   * `claude-fable-5-20260812` and every other dated variant. That failure is
   * SILENT in the worst way — a zero total takes the `!(total > 0)` bail below,
   * `whenChart` returns null, and the card degrades to its flat bar with
   * nothing anywhere saying why.
   *
   * Client-side because `/api/recent-series` has no model parameter and does
   * not need one: every bucket already carries its per-model split, and the
   * Fable card reads the SAME `weeklySeries` object the weekly card fetched.
   * One request, two curves.
   */
  modelFilter?: string;
  /**
   * Epoch ms before which the curve counts no spend: a window narrowed past the
   * series' own start (a declared Fable-only reset) must not draw discarded
   * spend scaled up to the gauge. Omitted, every bucket counts.
   */
  fromMs?: number;
  /** Shade the hours you normally do not work (needs ranges — `dark` below). */
  shading?: boolean;
  /**
   * The quiet-hour ranges to shade, `[startMs, endMs)` epochs — the payload's
   * top-level `quietHours`, which is present whether or not the window cleared
   * the projection's quantisation gate. Falls back to `pace.projection.dark`
   * when absent (an older server, a cached `app.js`), which carries the same
   * ranges but only in the states that gate lets a curve through.
   */
  dark?: Array<[number, number]>;
  /**
   * Draw the P10–P90 uncertainty band under the projection (needs
   * `pace.projection.p10` / `.p90`, which only the WEEKLY payload carries).
   *
   * A flag rather than "draw it whenever the fields are there", because the
   * decision is the card's: the width was measured on the all-models weekly
   * window and nothing else has a backtest arm. Both gates have to pass — the
   * server withholds the fields from the Fable projection AND no other card
   * asks for them.
   */
  band?: boolean;
  /** Draw the per-bucket spend columns under the curve. */
  underlay?: boolean;
  /**
   * The time grid: local midnights (the default, and what a week wants) or
   * local hours. "hour" is the five-hour card's — a five-hour window drawn on
   * midnight gridlines has ONE gridline at best and an axis of one or two
   * `WE` cells, which is not a grid; its axis wants `14`/`15`.
   *
   * Gridlines and axis cells come off the same boundaries either way, which is
   * the property the proportional cell sizing exists to protect (see
   * `whenAxis`).
   */
  axis?: "day" | "hour";
}

/**
 * One mark the chart ACTUALLY DREW, returned so the key beside it can be built
 * from the drawing rather than from a second reading of the same payload.
 *
 * The legend used to be assembled from the caller's own flags, and every way
 * those two can disagree, they did: a solid swatch for a dashed line, a `0.5`
 * ghost against a `0.75` block, a "hours you rarely work" row on a chart with
 * no dark hours in its window, a colour expression re-derived from `landing`
 * beside a stroke that took its colour from somewhere else. Returning the marks
 * makes the key a RENDERING of the chart instead of a claim about it.
 */
export interface WhenMark {
  /** What was drawn. Stable identifier for tests; the label is the prose. */
  kind: "projection" | "band" | "evenburn" | "shading" | "underlay";
  label: string;
  /** The exact `stroke`/`fill` the mark carries. */
  color: string;
  /** The exact opacity the mark carries, so the swatch is the same weight. */
  opacity: string;
  /**
   * The mark's `stroke-dasharray`, or null for a filled area. A dashed line
   * gets a dashed swatch drawn with THIS array — a solid block cannot say
   * "dashed", and the chart's three dashed patterns ("2 3" the projection,
   * "3 3" the even-burn line, "1 2" the band's two edges) are told apart by
   * their pattern as much as by their hue. The band's is carried on `edgeDash`
   * below rather than here, because there the dashes bound a fill.
   */
  dash: string | null;
  /**
   * A mark that is a FILL WITH ITS OWN EDGES carries them here — the band is
   * one shape drawn twice (a 0.22 polygon inside 0.45 dashed boundaries), and
   * the two-field `color`/`opacity`/`dash` triple above cannot express that: it
   * would have to become two legend rows for one mark, which is exactly the
   * key-does-not-match-the-drawing failure the marks design exists to stop.
   *
   * Present together or not at all; `whenSwatch` dispatches on them.
   */
  edgeOpacity?: string;
  edgeDash?: string;
}

/** A drawn chart and the key to it. */
export interface WhenChart {
  node: Node;
  marks: WhenMark[];
}

/**
 * A card's burn-up chart, which REPLACES that card's flat bar. x is time across
 * the real reset-to-reset window; y is 0–100% of the limit; the curve is
 * cumulative spend.
 *
 * The flat bar can only ever answer "how much" and "on pace?" — a week burned
 * in two days and a week burned evenly draw the IDENTICAL bar. This answers
 * "when", which is the one question the pacing notes underneath keep implying
 * ("0.4%/h now" — since when?) without ever showing.
 *
 * The anchoring is the load-bearing trick. We do NOT have a sampled history of
 * the limit percentage: the status line only ever reports the CURRENT value and
 * `data/ratelimits/<host>.json` is overwritten in place, so there is no curve to
 * read back. What we do have is per-message cost with timestamps. So we plot
 * cumulative cost SCALED so that its last point lands exactly on the measured
 * `usedPercentage`. That way the chart never asserts that dollars and the
 * limit are the same currency (they are not — cache reads and the weekly cap
 * price differently); it asserts only the SHAPE of the week, and its endpoint
 * is the same ground-truth number the card prints above it. A drifting
 * cost↔limit ratio bends the curve slightly, it can never make the chart
 * disagree with the gauge.
 *
 * Returns null when the shape cannot be trusted — no window, no spend, or a
 * degenerate span — and the card falls back to the plain bar. Otherwise the
 * node AND the marks it drew, so the key can be built from the drawing (see
 * `WhenMark`).
 */
export function whenChart(
  series: RecentModelSeries | null,
  opts: WhenChartOptions,
): WhenChart | null {
  if (!series || series.buckets.length === 0) return null;
  const startMs = Date.parse(series.sinceIso);
  const nowMs = Date.parse(series.generatedAt);
  const resetMs = opts.reset;
  const spanMs = resetMs - startMs;
  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs) || !(spanMs > 0)) return null;

  const bucketMs = series.bucketMinutes * 60_000;
  const filter = opts.modelFilter;
  const fromMs = opts.fromMs;
  const costs = series.buckets.map((b) =>
    fromMs !== undefined && Date.parse(b.start) + bucketMs <= fromMs
      ? 0
      : Object.entries(b.models).reduce(
          (a, [model, m]) => (filter === undefined || model.startsWith(filter) ? a + m.costUSD : a),
          0,
        ),
  );
  const total = costs.reduce((a, c) => a + c, 0);
  const maxCost = Math.max(...costs);
  // A window with no recorded spend has no shape to draw; the bar says "0%"
  // perfectly well on its own.
  if (!(total > 0) || !(maxCost > 0)) return null;

  const used = opts.usedPct;
  const proj = opts.pace?.projection ?? null;
  const color = gaugeColor(used);
  const x = (ms: number) => ((ms - startMs) / spanMs) * WHEN_W;
  const plotH = WHEN_H - WHEN_TOP_PAD;
  // The clamp is the TOP OF THE BOX, computed from the geometry rather than
  // guessed: `.when` sets overflow:visible (so the cap's stroke and a modest
  // overrun both stay drawn), which means a y above 0 is not clipped — it is
  // painted over the "% used" number above the card. A projection of 260% is
  // routine on a burst (the bar path clamps it to 100), and a hard-coded 118
  // here put it 8px into that text.
  const maxPct = (WHEN_H / plotH) * 100;
  const y = (pct: number) => WHEN_H - (Math.max(0, Math.min(maxPct, pct)) / 100) * plotH;
  const nowX = Math.max(0, Math.min(WHEN_W, x(nowMs)));

  const svg = svgEl("svg", {
    class: "when",
    viewBox: `0 0 ${WHEN_W} ${WHEN_H}`,
    preserveAspectRatio: "none",
    height: String(WHEN_H),
  });

  const marks: WhenMark[] = [];

  // The hours you normally do not work, from the four-week profile. This is what
  // stops the flat stretches in the curve reading as a stalled model: they are
  // nights, and the shading says the model KNOWS they are nights. Drawn under
  // the gridlines and everything else — it is a background, and the curve stays
  // the reading.
  //
  // Whole window, not just the future: the same rhythm explains last Tuesday's
  // plateau in the measured curve as explains next Tuesday's in the projection.
  //
  // The ranges arrive as EPOCHS (`[startMs, endMs)`), already merged by the
  // server. They used to arrive as 168 hour-of-week slot flags for this function
  // to re-index in the BROWSER's zone, which shaded the wrong instants whenever
  // the two zones differed — see `Projection.dark`.
  //
  // `opts.dark` FIRST and the projection's copy only as a fallback: the two
  // carry identical ranges, but the payload's top-level `quietHours` survives
  // the projection's quantisation gate and `proj.dark` does not, so preferring
  // the projection would keep the first 48 h of a quiet week unshaded for no
  // reason. `?? []` at the end rather than a subscript, because a cached
  // `app.js` against a rolled-back server would otherwise throw here and take
  // the whole overview render with it.
  //
  // LENGTH, not nullishness, decides whether the first source won. `??` would
  // let an EMPTY `quietHours` beat a projection that has real ranges — which is
  // harmless only for as long as the one state producing `[]` (no live
  // `sevenDay`) is also a state with no projection at all. That is a
  // coincidence, not a design, and the failure it hides is silent.
  const darkPx: Array<[number, number]> = [];
  if (opts.shading) {
    for (const [from, to] of opts.dark?.length ? opts.dark : (proj?.dark ?? [])) {
      const left = Math.max(0, x(from));
      const right = Math.min(WHEN_W, x(to));
      if (right <= left) continue;
      darkPx.push([left, right]);
      svg.append(
        svgEl("rect", {
          x: String(left),
          y: "0",
          width: String(right - left),
          height: String(WHEN_H),
          fill: "var(--fg)",
          opacity: String(DARK_OPACITY),
        }),
      );
    }
    if (darkPx.length > 0) {
      marks.push({
        kind: "shading",
        label: "hours you rarely work",
        color: "var(--fg)",
        opacity: String(DARK_OPACITY),
        dash: null,
      });
    }
  }

  // Everything right of "now" is the part of the window still to come. Shaded,
  // not cropped: the empty space IS the headroom, and cropping it would make a
  // week that is nearly over look like a week that is nearly full.
  //
  // Drawn as the headroom MINUS the night bands rather than as one rect over
  // them. Two translucent rects stack — 0.04 under 0.05 composites to 0.088,
  // which is not the 0.05 the key shows, and the step where the stack begins
  // lands exactly on the head of the curve, so the chart grew a density edge at
  // "now" that means nothing. Carved, every painted pixel carries exactly one of
  // the two weights.
  if (nowX < WHEN_W) {
    let cursor = nowX;
    const gaps: Array<[number, number]> = [];
    for (const [left, right] of darkPx) {
      if (right <= cursor) continue;
      if (left > cursor) gaps.push([cursor, Math.min(left, WHEN_W)]);
      cursor = Math.max(cursor, right);
      if (cursor >= WHEN_W) break;
    }
    if (cursor < WHEN_W) gaps.push([cursor, WHEN_W]);
    for (const [left, right] of gaps) {
      if (right <= left) continue;
      svg.append(
        svgEl("rect", {
          x: String(left),
          y: "0",
          width: String(right - left),
          height: String(WHEN_H),
          fill: "var(--fg)",
          opacity: "0.04",
        }),
      );
    }
  }
  for (const ms of gridBoundaries(startMs, resetMs, opts.axis)) {
    const dx = x(ms);
    svg.append(
      svgEl("line", {
        x1: String(dx), x2: String(dx), y1: "0", y2: String(WHEN_H),
        stroke: "var(--border)", "stroke-width": "1", "vector-effect": "non-scaling-stroke",
      }),
    );
  }
  // Per-bucket spend as a faint underlay: the curve shows the EFFECT of a
  // burst on the total, these show its intensity. Deliberately low-contrast —
  // they are texture, and the curve is the reading.
  const colW = Math.max(1, (bucketMs / spanMs) * WHEN_W - 0.6);
  let columns = 0;
  if (opts.underlay) {
    series.buckets.forEach((b, i) => {
      if (costs[i]! <= 0) return;
      const h = Math.max(0.75, (costs[i]! / maxCost) * (WHEN_H * 0.55));
      // Clipped to the left edge, because the first bucket can START BEFORE the
      // window does: `recentByModelBuckets` floors bucket starts onto the global
      // bucket grid, so `buckets[0].start` precedes `sinceIso` by up to one
      // bucket — a live overhang, not a theoretical one: `weeklyWindowStartISO`
      // narrows the start to an arbitrary instant, and the five-hour card this
      // chart is being generalised toward resets on a 5/10-minute grid (live
      // snapshot: `resets_at % 3600 = 600`). Unclipped that column lands at a
      // negative x and — again, overflow:visible — paints outside the chart.
      const cx = x(Date.parse(b.start));
      const left = Math.max(0, cx);
      const w = colW - (left - cx);
      if (w <= 0) return;
      columns += 1;
      svg.append(
        svgEl("rect", {
          x: String(left),
          y: String(WHEN_H - h),
          width: String(w),
          height: String(h),
          fill: "var(--fg)",
          opacity: String(UNDERLAY_OPACITY),
        }),
      );
    });
  }
  if (columns > 0) {
    marks.push({
      kind: "underlay",
      label: "spend per hour",
      color: "var(--fg)",
      opacity: String(UNDERLAY_OPACITY),
      dash: null,
    });
  }

  // The P10–P90 band, drawn UNDER the curve and the projection so those stay
  // the reading. It is where the week is likely to finish, not where it will:
  // measured 0.889 coverage of a nominal 0.80 over 81 backtest instants, with
  // every leave-one-week-out holdout clear of the 0.50 floor — see `band()` in
  // `src/projection.ts` and the gate in `test/projection.test.ts`.
  //
  // ONE ENTITY, ONE HUE. The prototype draws band and curve in a fixed
  // `--proj` violet; the shipped chart strokes the projection with
  // `gaugeColor(landing)`, so the band takes the same colour rather than
  // introducing a token the stylesheet would have to learn (and this file
  // ships no CSS — the sheet is a template literal with no compiler).
  //
  // Gated on the projection PATH being drawable too, not just on the fields
  // being present: a band around a curve the chart did not draw is an area with
  // nothing in it.
  //
  // THE TWO EDGES MUST PAIR UP, and the check is on the lengths rather than on
  // trust. The polygon walks `p90` forward and `p10` back, so a payload whose
  // edges disagree in length does not fail — it draws a silent triangle between
  // two paths that were never meant to be joined (probed: a 2-point edge against
  // a 100-point one). A single-vertex band is excluded for the mirror-image
  // reason: it draws nothing at all, but would still claim a legend row.
  const rawLo = proj?.p10;
  const rawHi = proj?.p90;
  const pair =
    rawLo && rawHi && rawLo.length === rawHi.length && rawLo.length > 1
      ? { lo: rawLo, hi: rawHi }
      : null;
  // FULLY CLIPPED: the whole band sits above the chart's ceiling, so `y()` flattens
  // every vertex onto y = 0. The polygon is then zero-area and the two dashed
  // edges land on top of each other, painting what looks like a border along the
  // top of the card — and `.when` is `overflow: visible`, so half that stroke
  // bleeds above the chart entirely. There is no area to show, so the mark is
  // dropped whole (no polygon, no edges, NO LEGEND ROW: a key entry for an
  // invisible mark is the same lie in the other direction). The verdict line
  // still carries the numbers, unclipped, via `likelyClause`.
  const clippedOut =
    !!pair &&
    pair.lo.every(([, pct]) => pct >= maxPct) &&
    pair.hi.every(([, pct]) => pct >= maxPct);
  if (opts.band && proj && proj.points.length > 1 && pair && !clippedOut) {
    const bandColor = gaugeColor(proj.landing);
    const edge = (side: Array<[number, number]>) =>
      side.map(([t, pct], i) => `${i ? "L" : "M"}${x(t).toFixed(2)} ${y(pct).toFixed(2)}`).join(" ");
    // Up the P90 edge and back down the P10 one: one closed polygon, so the
    // fill composites once. Two stacked half-areas would double the weight
    // wherever they overlapped.
    const back = [...pair.lo]
      .reverse()
      .map(([t, pct]) => `L${x(t).toFixed(2)} ${y(pct).toFixed(2)}`)
      .join(" ");
    svg.append(
      svgEl("path", {
        d: `${edge(pair.hi)} ${back} Z`,
        fill: bandColor,
        opacity: String(BAND_FILL_OPACITY),
      }),
    );
    for (const side of [pair.hi, pair.lo]) {
      svg.append(
        svgEl("path", {
          d: edge(side),
          fill: "none",
          stroke: bandColor,
          opacity: String(BAND_EDGE_OPACITY),
          "stroke-width": "1",
          "stroke-dasharray": BAND_EDGE_DASH,
          "vector-effect": "non-scaling-stroke",
        }),
      );
    }
    marks.push({
      kind: "band",
      // "likely range", not "likely range at the reset": the swatch stands for
      // the whole shaded AREA, which is drawn along the entire curve. Only the
      // verdict's `likely X–Y%` is about the reset, and it says so where it sits.
      label: "likely range",
      color: bandColor,
      opacity: String(BAND_FILL_OPACITY),
      dash: null,
      edgeOpacity: String(BAND_EDGE_OPACITY),
      edgeDash: BAND_EDGE_DASH,
    });
  }

  // The cap. The curve running into it is what "empty before the reset" looks
  // like before the words underneath say it.
  //
  // PAINTED AFTER THE BAND, and that ordering is load-bearing. The band fill
  // takes `gaugeColor(landing)`, which for a hot landing is the same
  // `var(--danger)` as this line — so drawing the cap first let a 0.22 fill of
  // the identical hue wash it out exactly when the week is heading over it,
  // which is the only time the reader needs it. Still under the curve, the
  // projection and the even-burn line: it is a reference, not a reading.
  svg.append(
    svgEl("line", {
      x1: "0", x2: String(WHEN_W), y1: String(y(100)), y2: String(y(100)),
      stroke: "var(--danger)", opacity: "0.5", "stroke-width": "1",
      "vector-effect": "non-scaling-stroke",
    }),
  );

  // The even-burn budget: where the curve would run if the cap were spent at a
  // constant rate from reset to reset. Above the line is ahead of budget. This
  // is the same reference the flat bar drew as a single tick — as a line it
  // reads for the whole week instead of only for right now.
  //
  // In the key, and it has to be: it is the SECOND dashed line on the chart, all
  // but parallel to the projection, and hue was the only thing telling them
  // apart.
  //
  // Drawn OVER the band, where the prototype draws it under: it is the one fixed
  // reference on the chart, and a 0.22 fill crossing it is exactly the moment a
  // reader needs to see which side of budget the band sits on.
  // From `fromMs` when the window was narrowed past the series' start: the
  // pace notes measure against that window, so the reference does too.
  const evenX0 = fromMs !== undefined ? Math.max(0, Math.min(WHEN_W, x(fromMs))) : 0;
  svg.append(
    svgEl("line", {
      x1: String(evenX0), x2: String(WHEN_W), y1: String(y(0)), y2: String(y(100)),
      stroke: "var(--fg)", opacity: "0.3", "stroke-width": "1",
      "stroke-dasharray": "3 3", "vector-effect": "non-scaling-stroke",
    }),
  );
  marks.push({
    kind: "evenburn",
    label: EVEN_BURN_LABEL,
    color: "var(--fg)",
    opacity: "0.3",
    dash: "3 3",
  });

  // The curve itself, sampled at bucket ENDS (a bucket's spend has landed by
  // the time it closes, not when it opens) with the last point pulled back to
  // `now` so the head of the curve sits under the "now" edge rather than at
  // the end of a bucket that has not finished.
  let acc = 0;
  const pts: [number, number][] = [[0, y(0)]];
  series.buckets.forEach((b, i) => {
    acc += costs[i]!;
    pts.push([x(Date.parse(b.start) + bucketMs), y((acc / total) * used)]);
  });
  pts[pts.length - 1]![0] = nowX;
  const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(" ");
  svg.append(
    svgEl("path", { d: `${d} L ${nowX} ${WHEN_H} L 0 ${WHEN_H} Z`, fill: color, opacity: "0.16" }),
  );
  svg.append(
    svgEl("path", {
      d, fill: "none", stroke: color, "stroke-width": "1.75",
      "stroke-linejoin": "round", "vector-effect": "non-scaling-stroke",
    }),
  );

  // Where the window is heading, as the continuation of the curve it actually
  // continues. Two drawings of the same claim:
  //
  //   * with a projection, the model's own hour-by-hour PATH — flat through the
  //     hours it does not expect you to work, steep through the ones it does.
  //     `y()` already clamps to the top of the box, which is the renderer's half
  //     of the payload's "landing is unbounded, cap the bar and keep the number"
  //     contract: the verdict underneath prints the real figure.
  //   * without one, the straight line to `projectedEndPercentage` — the ghost
  //     the bar drew, unchanged. That is the live path for every card that has
  //     no projection. It ALSO covers a projection whose `points` is the single
  //     anchor a passed reset returns — defensively: `limits.ts`'s `win()` drops
  //     a window whose `resetsAt` has passed before it is serialised, so that
  //     shape cannot reach a browser from today's payload.
  //
  // Still dashed, and that is not an oversight — the band shipping did not
  // retire the dashes, it split the job. The DASHES mark prediction, the BAND
  // marks width, and the two are not interchangeable: the band rides on the
  // weekly card only, so on the Fable card the dashes are still the sole thing
  // on the chart saying this half has not happened yet. Which is exactly why the
  // mark goes into the key with its dasharray and its own colour rather than as
  // a solid block in a colour re-derived from the payload.
  const landing = opts.pace?.projectedEndPercentage;
  const heading = (color: string, opacity: string) =>
    marks.push({
      kind: "projection",
      label: "where it is heading",
      color,
      opacity,
      dash: "2 3",
    });
  if (proj && proj.points.length > 1) {
    const pd = proj.points
      .map(([t, pct], i) => `${i ? "L" : "M"}${x(t).toFixed(2)} ${y(pct).toFixed(2)}`)
      .join(" ");
    const stroke = gaugeColor(proj.landing);
    svg.append(
      svgEl("path", {
        d: pd, fill: "none", stroke, opacity: "0.75",
        "stroke-width": "1.5", "stroke-dasharray": "2 3", "stroke-linejoin": "round",
        "vector-effect": "non-scaling-stroke",
      }),
    );
    heading(stroke, "0.75");
  } else if (landing !== null && landing !== undefined && nowX < WHEN_W) {
    const stroke = gaugeColor(landing);
    svg.append(
      svgEl("line", {
        x1: String(nowX), x2: String(WHEN_W), y1: String(y(used)), y2: String(y(landing)),
        stroke, opacity: "0.5", "stroke-width": "1.5",
        "stroke-dasharray": "2 3", "vector-effect": "non-scaling-stroke",
      }),
    );
    heading(stroke, "0.5");
  }
  // The head of the curve == the number printed above the chart.
  svg.append(
    svgEl("circle", { cx: String(nowX), cy: String(y(used)), r: "2.6", fill: color }),
  );

  const wrap = el("div", { class: "when-wrap" });
  // The even-burn diagonal used to be named here and nowhere else; it is a key
  // row now, so the hover is back to the two things a key cannot carry.
  // "the gauge's", not "the measured": on the Fable card `usedPct` is
  // `estimatedUsedPercentage` off a calibrated line, and the card's own badge
  // already says estimated. One neutral phrasing beats a per-card branch in a
  // tooltip.
  wrap.title =
    `${formatUsd(total)} spent across this window, oldest to newest; ` +
    `the curve is scaled to end on the gauge's ${Math.round(used)}%.`;
  wrap.append(svg, whenAxis(startMs, resetMs, nowMs, opts.axis));
  return { node: wrap, marks };
}

/**
 * Local-midnight instants strictly inside `(startMs, endMs)` — the gridlines.
 *
 * Steps with `setDate`, NOT by adding 86_400_000: across a DST transition a
 * local day is 23 or 25 hours, and the fixed step walks off midnight and stays
 * off. On a window spanning Europe/Oslo's autumn fall-back that produced a
 * duplicate Sunday cell and labelled every following day one weekday early —
 * exactly the label/gridline drift the proportional sizing in `dayAxis` exists
 * to prevent, reintroduced one function down.
 */
function dayBoundaries(startMs: number, endMs: number): number[] {
  const out: number[] = [];
  const d = new Date(startMs);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 1);
  for (; d.getTime() < endMs; d.setDate(d.getDate() + 1)) out.push(d.getTime());
  return out;
}

const HOUR_MS = 3_600_000;

/**
 * The same thing an hour at a time, for the five-hour card's grid.
 *
 * ALIGNED locally (`setMinutes(0, 0, 0)`, so a window opening at 13:47 starts
 * its grid at 14:00 rather than at 13:47 — Asia/Kolkata runs at UTC+05:30 and
 * an epoch-aligned grid would sit half past every local hour there) but STEPPED
 * in epoch milliseconds, which is the opposite of what `dayBoundaries` does and
 * deliberately so.
 *
 * A local day is 23 or 25 hours across a DST transition, so `setDate` is the
 * only way to stay on midnight. An hour is not like that: every hour is 3600
 * seconds, and what a fall-back changes is that one local hour number happens
 * TWICE. `setHours(getHours() + 1)` walks straight past the repeat — at
 * Europe/Oslo's fall-back it steps 01:00 CEST → 02:00 CEST → 03:00 CET, and the
 * 02:00 CET hour never gets a boundary, so one cell covers two real hours under
 * a single "2". Stepping by 3_600_000 emits both, as two adjacent cells both
 * labelled "2" — which is what the clock did, and each cell's own hover carries
 * the range that tells them apart.
 *
 * The labels are still local (`getHours()` in `whenAxis`); only the walk is
 * epoch-based.
 */
function hourBoundaries(startMs: number, endMs: number): number[] {
  const out: number[] = [];
  const d = new Date(startMs);
  d.setMinutes(0, 0, 0);
  for (let t = d.getTime() + HOUR_MS; t < endMs; t += HOUR_MS) out.push(t);
  return out;
}

/** The gridline/axis boundaries for a chart's grid — see `WhenChartOptions.axis`. */
function gridBoundaries(startMs: number, endMs: number, axis?: "day" | "hour"): number[] {
  return axis === "hour" ? hourBoundaries(startMs, endMs) : dayBoundaries(startMs, endMs);
}

/**
 * A cell narrower than this fraction of the span gets no LABEL (it keeps its
 * cell, so the widths still sum to the span and the gridlines stay put).
 *
 * `.when-axis span` is `overflow: hidden` with `text-align: center`, and the
 * hour axis is the grid where that bites: a 5-hour window resets on a 5- or
 * 10-minute grid (live snapshot: `resets_at % 3600 = 600`), so its first and
 * last cells are routinely a few minutes wide. A two-digit hour in a box
 * narrower than itself is clipped on BOTH sides — the middle of `14`, which is
 * not a legible hour and not obviously a truncation either. Blank says "too
 * narrow to label", which is true, and the cell's own hover still names it.
 *
 * Hour grids only. A clipped weekday (`MO` → the middle of `MO`) still reads as
 * a truncated two-letter day among six labelled neighbours, so the weekly axis
 * keeps labelling its partial edge days exactly as it does today.
 *
 * The threshold is a share because the axis has no measuring pass, and it is
 * set from the WORST case rather than from the live page's own width. Measured
 * in Chromium at the sheet's 9.5px/.04em `.when-axis`, sweeping the viewport
 * from 390 to 1950 px:
 *
 *   * hour labels are 4.94-6.64 px at one digit and 9.88-12.77 px at two;
 *   * the 5-hour card's axis is NOT widest at the widest viewport — the limit
 *     row reflows, and the narrowest it ever gets is 219 px, at a 570 px
 *     viewport (422 px at 1920, 332 px at 390);
 *   * 6.5% of 219 px is 14.2 px, which clears the widest label by 1.5 px. At
 *     4.5% it was 9.9 px and clipped it by 2.9 px.
 *
 * 6.5% of a 5-hour span is 19.5 minutes, and only the two partial EDGE cells
 * can ever be under it: the span is always exactly five hours, so a whole hour
 * is always exactly 20% and clears this by a factor of three. The cost of the
 * worst-case sizing is therefore that an edge cell of 13.5-19.5 minutes goes
 * unlabelled on a wide viewport where it would have fitted — against a legible
 * axis at every width, which is the trade this is making.
 */
const AXIS_LABEL_MIN_SHARE = 0.065;

/**
 * The ticks under the chart: one cell per local day (the weekly grid) or per
 * local hour (the five-hour grid) the window touches, each sized to that
 * period's ACTUAL share of the window.
 *
 * The share is the whole point: a limit window runs reset-to-reset, not
 * midnight-to-midnight, so the first and last cells are partial (the weekly
 * window opens at noon local). Equal-width cells drift visibly out of step with
 * the gridlines in the SVG beside them — measured on the live page before this
 * was proportional, "WE" sat a full half-cell left of Wednesday's line.
 * Flex-grow off the real durations keeps label and gridline locked together at
 * any card width, which absolutely-positioned labels would also do but only
 * while the viewBox stretch factor stayed put.
 *
 * Both grids take their cell edges from `gridBoundaries`, the same function the
 * gridlines are drawn from, so the two cannot be locked together by one grid and
 * drift on the other.
 */
function whenAxis(
  startMs: number,
  endMs: number,
  nowMs: number,
  axis?: "day" | "hour",
): HTMLElement {
  const ax = el("div", { class: "when-axis" });
  const hourly = axis === "hour";
  const edges = [startMs, ...gridBoundaries(startMs, endMs, axis), endMs];
  const span = endMs - startMs;
  /**
   * Which cell reads as "the one you are in": the cell CONTAINING `nowMs`,
   * which is the only rule the hour grid can use and the right one for the day
   * grid too.
   *
   * With a fallback the day grid keeps from before it had a second grid to
   * share this function with. `nowMs` is the series' `generatedAt`, and it is
   * not guaranteed to land inside [start, reset): a series fetched either side
   * of a rollover, or simply a stale one, puts it outside, and containment
   * alone would then bold NOTHING on a weekly axis that has always bolded
   * today. Matching on the local day restores exactly that cell. The hour grid
   * gets no fallback — "the same hour number, some other day" is not a cell a
   * reader would accept as now — and simply bolds nothing, which is honest for
   * a five-hour window that does not contain the instant.
   */
  const cells = edges.slice(0, -1);
  let currentIdx = cells.findIndex((from, i) => from <= nowMs && nowMs < edges[i + 1]!);
  if (currentIdx < 0 && !hourly) {
    const today = new Date(nowMs).toDateString();
    currentIdx = cells.findIndex((from) => new Date(from).toDateString() === today);
  }
  for (let i = 0; i < cells.length; i++) {
    const from = cells[i]!;
    const to = edges[i + 1]!;
    const share = (to - from) / span;
    const d = new Date(from);
    const label = hourly
      ? String(d.getHours())
      : d.toLocaleDateString(undefined, { weekday: "short" }).slice(0, 2).toUpperCase();
    const current = i === currentIdx;
    // A cell too narrow to hold its label without clipping it into a different
    // hour keeps its width and loses its text — see `AXIS_LABEL_MIN_SHARE`.
    const blank = hourly && share < AXIS_LABEL_MIN_SHARE;
    // `.when-today` is a text colour, so on a blank cell it draws nothing at
    // all: the current-hour highlight would vanish exactly when the current
    // hour is the sliver at the right-hand edge, which is where it is for the
    // last minutes of every window. `.when-tick` gives that cell a non-text
    // marker instead (see the sheet) rather than a label it has no room for.
    const cls = current ? (blank ? "when-today when-tick" : "when-today") : "";
    const cell = el("span", cls ? { class: cls } : {}, blank ? "" : label);
    cell.style.flexGrow = String(share);
    cell.title = hourly
      ? `${localHm(d)}–${localHm(new Date(to))}`
      : d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
    ax.append(cell);
  }
  return ax;
}

/**
 * Reading order for the key, independent of the order the chart happens to paint
 * in (backgrounds first, curve last). The prediction is the row a reader is
 * looking for; the reference line it is easiest to confuse with comes next; the
 * two textures are last because they are texture.
 */
const WHEN_MARK_ORDER: WhenMark["kind"][] = [
  "projection",
  // Immediately under the prediction it is the width of, and above the
  // even-burn line it is easiest to mistake for a second prediction.
  "band",
  "evenburn",
  "shading",
  "underlay",
];

/**
 * The key to the chart, built from the marks the chart REPORTED DRAWING rather
 * than from the flags the caller passed it. That is the whole design of it: the
 * previous version re-derived every row from the payload and was wrong four
 * separate ways at once — a solid block for a dashed line, `0.75` beside a
 * stroke drawn at `0.5`, a "hours you rarely work" row on a window with no dark
 * hours in it, and a "where it is heading" row on a card whose chart never drew
 * one. A key that cannot be built without the drawing cannot describe a
 * different drawing.
 *
 * Built from the existing `.recent-legend` / `.recent-legend-row` /
 * `.recent-swatch` trio the by-model legends use, so it ships no CSS at all —
 * the stylesheet has no compiler and this PR adds nothing to it. Two inline
 * departures, both per-card rather than per-class: the swatches are widened so
 * that a 0.05 fill has enough area to be seen at all, and the block's own 14px
 * bottom margin is dropped (it sits above `.limit-note`, whose 8px top margin
 * would stack with it into a 22px hole under the chart).
 *
 * Returns null when nothing was drawn worth naming, so an empty `.recent-legend`
 * never takes up a row of the card.
 *
 * Exported for `test/webclient.test.ts` only — the band's row is the first one
 * that is not a single shape, so what the swatch actually renders is worth
 * pinning rather than inferring from the mark.
 */
export function whenLegend(marks: WhenMark[]): HTMLElement | null {
  if (marks.length === 0) return null;
  const legend = el("div", { class: "recent-legend" });
  legend.style.margin = "8px 0 0";
  const ordered = [...marks].sort(
    (a, b) => WHEN_MARK_ORDER.indexOf(a.kind) - WHEN_MARK_ORDER.indexOf(b.kind),
  );
  for (const m of ordered) {
    legend.append(el("div", { class: "recent-legend-row" }, whenSwatch(m), m.label));
  }
  return legend;
}

/**
 * One key swatch: a composite (a filled block inside its own dashed edges), a
 * plain filled block, or a short line carrying the mark's own dashes.
 *
 * The composite exists for the band, which is a single mark drawn as two things
 * — a 0.22 polygon bounded by 0.45 dashed edges. Rendering it as a plain block
 * would put a solid swatch beside a dashed-edged area, and splitting it into two
 * rows would claim the chart drew two marks. Both are the key-describes-a-
 * different-drawing failure this whole mechanism exists to prevent.
 */
function whenSwatch(m: WhenMark): HTMLElement | SVGElement {
  if (m.edgeOpacity !== undefined && m.edgeDash !== undefined) {
    const area = svgEl("svg", {
      class: "recent-swatch",
      viewBox: "0 0 20 10",
      preserveAspectRatio: "none",
    });
    (area as unknown as HTMLElement).style.width = "20px";
    // Inset by the edge strokes' own half-width, so the dashes sit ON the
    // boundary of the fill rather than half outside the viewBox.
    area.append(
      svgEl("rect", {
        x: "0", y: "1", width: "20", height: "8",
        fill: m.color, opacity: m.opacity,
      }),
    );
    for (const edgeY of ["1", "9"]) {
      area.append(
        svgEl("line", {
          x1: "0", x2: "20", y1: edgeY, y2: edgeY,
          stroke: m.color, opacity: m.edgeOpacity,
          "stroke-width": "1", "stroke-dasharray": m.edgeDash,
        }),
      );
    }
    return area;
  }
  if (m.dash === null) {
    const block = el("div", { class: "recent-swatch" });
    block.style.background = m.color;
    block.style.opacity = m.opacity;
    block.style.width = "20px";
    return block;
  }
  const line = svgEl("svg", {
    class: "recent-swatch",
    viewBox: "0 0 20 10",
    preserveAspectRatio: "none",
  });
  // `.recent-swatch` is a 10px square; a dash pattern needs the length.
  (line as unknown as HTMLElement).style.width = "20px";
  line.append(
    svgEl("line", {
      x1: "0",
      x2: "20",
      y1: "5",
      y2: "5",
      stroke: m.color,
      opacity: m.opacity,
      "stroke-width": "2",
      "stroke-dasharray": m.dash,
    }),
  );
  return line;
}

/**
 * The opencode panel's first-slot label.
 *
 * A const rather than a literal because it is a card IDENTITY: `cardLabel`
 * reads it back off the DOM to carry the phone strip's open state across a
 * rebuild, so a second spelling collapses that card on every 60s refresh. It is
 * exported for `test/webclient.test.ts`, which asserts the rendered label — the
 * `FABLE_MODEL_PREFIX` precedent, where a test pinning a string against the
 * const is what stops the two drifting.
 *
 * "Copilot", not "opencode": the switch's segment already names the tool, and
 * what this card measures is the SUBSCRIPTION's allowance. Someone running
 * opencode against a different provider would be reading a bar labelled for a
 * seat they do not have.
 */
export const OPENCODE_BUDGET_LABEL = "Copilot · monthly";

/**
 * THE ONE CARD THE PROVIDER SWITCH'S OTHER SIDE CAN FILL, or null when no
 * monthly allowance is configured (and on a payload from a server older than
 * the field, where `l.opencodeBudget` is simply absent).
 *
 * It reads as the Claude cards do — a percentage, a fill, the even-burn tick,
 * the projection ghost and `paceNotes`' verdict — because it is the same
 * arithmetic over the same units, and a reader who has learned that vocabulary
 * on the weekly card should not have to learn a second one here. What it does
 * NOT borrow is the "estimated" badge: that badge means "we back-derived the
 * budget from a meter we cannot read" (the Fable gauge), and this budget is
 * configured from an invoice. The number that is modelled here is the SPEND,
 * and the note line says so in the two words that carry it — "list price".
 *
 * `usedPercentage` is unclamped by the payload, so a month past its allowance
 * draws a full red bar and a big number over 100. That is the correct reading
 * and the one the reader needs: a capped 100 would be indistinguishable from
 * landing exactly on it.
 */
export function opencodeBudgetCard(b: Limits["opencodeBudget"]): HTMLElement | null {
  if (!b) return null;
  const spend =
    `${formatUsd(b.spentUSD)} of ${formatUsd(b.budgetUSD)} · ` +
    // Negative once the cap is passed, and `formatUsd` prints the minus sign —
    // so the wording flips rather than printing "-$18.02 left".
    (b.remainingUSD >= 0
      ? `${formatUsd(b.remainingUSD)} left`
      : `${formatUsd(-b.remainingUSD)} over`);
  const notes: (string | Node)[] = [spend];
  if (b.reported) {
    const gap = b.reported.gapUSD;
    // Under the fold the gap is not spend elsewhere: it corrects opencode's
    // list-price estimate down to what the seat metered.
    notes.push(
      (gap >= 0
        ? `incl. +${formatUsd(gap)} outside opencode`
        : `incl. −${formatUsd(-gap)} correction to the seat's figure`) +
        ` · seat read ${formatUsd(b.reported.usd)} ${formatRelative(b.reported.at)}`,
    );
  }
  if (b.pace) notes.push(...paceNotes(b.pace));
  return limitCard({
    label: OPENCODE_BUDGET_LABEL,
    corner: `resets ${formatCountdown(b.resetsInSeconds)}`,
    usedPct: b.usedPercentage,
    // FROM THE PAYLOAD, not from `pace` — the tick is a position and survives
    // the first 48 h in which the projection beside it is deliberately withheld.
    tickFraction: b.elapsedFraction,
    projectedPct: b.pace ? b.pace.projectedEndPercentage : null,
    notes,
    title:
      `${formatTokens(b.totalTokens)} tokens since ${b.windowStartDate}, ` +
      `costed at published API list prices — the unit this subscription's ` +
      `monthly allowance is metered in. Four model entries are priced by ` +
      `estimate (see the non-Anthropic block in src/pricing.ts).` +
      (b.reported
        ? ` The gauge adds the gap to the seat's own reading, which is not ` +
          `costed from tokens.`
        : ""),
  });
}


/** Card for a measured status-line window (5h session / weekly all-models). */
export function windowCard(
  label: string,
  w: LimitWindow | null,
  when?: Node | null,
  legend?: Node | null,
  emptyNote?: string,
): HTMLElement {
  const notes: (string | Node)[] = [];
  if (!w && emptyNote) notes.push(emptyNote);
  if (when && legend) notes.push(legend);
  if (w?.estimate) {
    notes.push(
      `≈ ${formatUsd(w.estimate.costRemainingUSD)} · ` +
        `${formatTokens(w.estimate.tokenRemaining)} tok left of ` +
        `~${formatUsd(w.estimate.costBudgetUSD)} (est.)`,
    );
  }
  if (w?.pace) notes.push(...paceNotes(w.pace));
  return limitCard({
    label,
    corner: w ? `resets ${formatCountdown(w.resetsInSeconds)}` : undefined,
    usedPct: w ? w.usedPercentage : null,
    usedPctFine: w?.usedPercentageFine ?? null,
    projectedPct: w?.pace?.projectedEndPercentage ?? null,
    tickFraction: w?.pace?.elapsedFraction ?? null,
    chart: when ?? null,
    notes: notes.length ? notes : undefined,
  });
}

/**
 * Whether the Fable card must keep its flat bar even with a series and a
 * reset in hand — the ONE case where the chart is worse than the thing it
 * replaces.
 *
 * While Fable's spend is still under the calibration offset, `fableUsedPct`
 * clamps the gauge to 0 (`Math.max(0, ...)` in limits.ts). `whenChart` scales
 * its curve to end on that number, so it draws a flat line along the floor —
 * under a projection that rises off it, on a card whose big number reads
 * "~0%". Three marks disagreeing about the same window. The bar says the same
 * "~0%" without drawing the contradiction, so early in a calibrated window
 * that is what the card keeps.
 *
 * Only with an offset: at `offsetUSD` 0 the gauge is `spent / budget`, which
 * is 0 only when nothing was spent at all — and `whenChart` already returns
 * null on a window with no spend.
 *
 * Exported for `test/webclient.test.ts`.
 */
export function fableChartSuppressed(f: Limits["fable"]): boolean {
  const est = f.estimate;
  const offset = est?.offsetUSD ?? 0;
  return !!est && offset > 0 && f.fableCostUSD <= offset;
}

// Persisted open/closed state for the calibration-history <details> — the
// overview re-renders every refresh tick, which would otherwise snap it shut.
const CAL_HIST_OPEN_KEY = "calHistOpen";

/**
 * Per-week calibration record: what our list-price $ mapped to 100% of the
 * Fable cap each window, alongside that window's spend. A fitted budget moving
 * week over week = Anthropic changed the cap (or our pricing drifted); the
 * spend columns show whether our own usage changed too. Reference material, so
 * it renders as a <details> collapsed by default, with the current week's
 * headline number in the summary line.
 *
 * `provider` IS THE OVERVIEW SWITCH'S, and this panel gets the limit cards'
 * treatment rather than the live panel's: it KEEPS ITS SLOT and empties its
 * body. The record is a fit of *Claude's* Fable weekly cap against our
 * list-price dollars — `/api/limits/calibration` takes no provider and there is
 * no second cap to fit — so under another provider every row of it would be a
 * Claude number sitting under a heading the reader has just pointed elsewhere.
 * The panel set is the switch's own rule (what a panel COUNTS may change, which
 * panels exist may not), so the `!weeks.length` guard above still decides
 * whether the panel exists at all, under both providers alike.
 */
export function renderFableHistory(
  weeks: CalWeek[],
  provider: Provider = DEFAULT_PROVIDER,
): HTMLElement | null {
  if (!weeks.length) return null;
  const panel = el("details", { class: "panel" });
  if (readPref(CAL_HIST_OPEN_KEY) === "1") panel.open = true;
  panel.addEventListener("toggle", () => {
    writePref(CAL_HIST_OPEN_KEY, panel.open ? "1" : "0");
  });
  if (provider !== DEFAULT_PROVIDER) {
    panel.append(
      el(
        "summary",
        {},
        el("h2", {}, "Fable weekly calibration history"),
        el("span", { class: "muted" }, "n/a"),
      ),
      el(
        "div",
        { class: "muted" },
        provider === "claude-work"
          ? "The readings here calibrate the personal subscription's Fable cap, " +
              "so they are not shown for the work one."
          : `The Fable weekly cap is Claude Code's own quota, calibrated against the ` +
              `status line's percentage. There is no equivalent cap for ` +
              `${PROVIDER_LABELS[provider]}, so nothing is reported rather than ` +
              `something estimated.`,
      ),
    );
    return panel;
  }
  const cur = weeks.find((w) => w.current) ?? weeks[0]!;
  const curLabel = new Date(cur.windowStart).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
  const hint =
    `${curLabel}: ` +
    (cur.fit ? `~${formatUsd(cur.fit.budgetUSD)} at 100%` : "no fit yet") +
    ` · ${cur.points.length} reading${cur.points.length === 1 ? "" : "s"}`;
  panel.append(
    el(
      "summary",
      {},
      el("h2", {}, "Fable weekly calibration history"),
      el("span", { class: "muted" }, hint),
    ),
  );
  const table = el("table");
  table.append(
    el(
      "thead",
      {},
      el(
        "tr",
        {},
        el("th", {}, "Week"),
        el("th", { class: "num" }, "~$ at 100%"),
        el("th", { class: "num" }, "Offset"),
        el("th", { class: "num" }, "Readings"),
        el("th", { class: "num" }, "Fable spend"),
        el("th", { class: "num" }, "All models"),
      ),
    ),
  );
  const tbody = el("tbody");
  for (const w of weeks) {
    const start = new Date(w.windowStart);
    const label = start.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
    const tr = el(
      "tr",
      { style: "cursor: default" },
      el(
        "td",
        {},
        label + " ",
        ...(w.current ? [el("span", { class: "pill" }, "current")] : []),
      ),
      el("td", { class: "num" }, w.fit ? `~${formatUsd(w.fit.budgetUSD)}` : "—"),
      el(
        "td",
        { class: "num" },
        w.fit && w.fit.offsetUSD > 0 ? formatUsd(w.fit.offsetUSD) : "—",
      ),
      el("td", { class: "num" }, String(w.points.length)),
      el("td", { class: "num" }, formatUsd(w.fableCostUSD)),
      el("td", { class: "num" }, formatUsd(w.totalCostUSD)),
    );
    tr.title = w.points
      .map((p) => `${formatRelative(p.at)}: ${formatUsd(p.spentUSD)} @ ${p.pct}%`)
      .join("\n");
    tbody.append(tr);
  }
  table.append(tbody);
  panel.append(table);
  return panel;
}

/** A 5-hour window in ms — the span `?window=fivehour` resolves to. */
const FIVE_HOUR_MS = 5 * HOUR_MS;

/**
 * Whether an anchored `?window=fivehour` series describes the SAME window the
 * card is drawing — i.e. whether its start is this window's reset minus five
 * hours, the identity `fiveHourWindowFor` in `limits.ts` builds it on.
 *
 * The label alone cannot say this. `"fivehour"` means "anchored to a real
 * 5-hour window", not "anchored to yours": `/api/limits` and
 * `/api/recent-series` are two requests, the window rolls over every five
 * hours, and either of them can be the one that crossed it. Tolerance is one
 * bucket, which is both the resolution the chart draws at and far below the
 * five-hour error a real rollover produces.
 *
 * Exported for `test/webclient.test.ts`.
 */
export function fiveSeriesMatches(
  series: RecentModelSeries,
  five: { resetsAt: number },
): boolean {
  const startMs = Date.parse(series.sinceIso);
  if (!Number.isFinite(startMs)) return false;
  return Math.abs(five.resetsAt * 1000 - FIVE_HOUR_MS - startMs) < series.bucketMinutes * 60_000;
}

/**
 * The request that fills the 5-hour card's series, and the reason it is a
 * SEPARATE fetch rather than a slice of the weekly one: the weekly series is
 * bucketed at 60 minutes, and five of those columns is not a curve. `bucket=15`
 * gives the window ~20 columns — the same column count a week gets from its own
 * 169 over a card ten times as wide.
 *
 * Null when the fetch failed, exactly like `webclient.ts`'s `weeklySeries`: the
 * card falls back to its flat bar. It is ALSO ignored when the server could not
 * anchor the window (`series.window === "300"` rather than `"fivehour"`) or
 * anchored it to a DIFFERENT one — see `fiveSeriesMatches` above, and the gate
 * that calls it in `webclient.ts`'s `renderLimits`.
 */
/** The `bucket=` the 5-hour card asks for, in minutes. */
const FIVE_HOUR_BUCKET_MINUTES = 15;

/**
 * Which of the two to ask for, and the reason there are two: **a window younger
 * than the bucket is a 400.** `/api/recent-series` refuses a bucket wider than
 * the span it resolved (one column starting before the window — see
 * `SERIES_BUCKET_MAX_SPAN_MINUTES` in routes.ts), and `?window=fivehour`
 * resolves to the elapsed part of the window, which is under 15 minutes for the
 * first quarter-hour after EVERY 5-hour reset. Left alone that is a guaranteed
 * 400 a minute, swallowed by `getJSON`, with the card silently on its flat bar
 * exactly when a fresh window is most interesting.
 *
 * The ladder is the right fallback rather than a smaller hand-picked bucket:
 * for any five-hour span it picks 2, 5 or 10 minutes (`seriesBucketMinutes`),
 * always FINER than 15, so the early-window chart is if anything better
 * resolved. Nothing about the curve changes visibly when a later poll switches
 * back — the 5-hour card draws no per-bucket underlay, so the bucket size is
 * only the sampling grid under a line.
 *
 * Elapsed comes from the LAST payload, which is at worst one poll stale — and
 * stale in the safe direction, since it under-reports elapsed. `null` (the very
 * first load) takes the ladder for the same reason: unknown is not "wide
 * enough".
 *
 * HERE rather than in `webclient.ts` with the fetch that issues it: it reads
 * nothing but its argument, which is what lets the test call it with hand-built
 * payloads and with `null`. Keeping it beside the fetch was what forced
 * `FIVE_HOUR_MS` to be imported back out of this module for one use.
 *
 * Exported for `test/webclient.test.ts`.
 *
 * `provider` is the quota the CARD reads, never the overview switch as is: under
 * opencode that is still the personal subscription.
 */
export function fiveHourSeriesUrl(
  l: Limits | null,
  provider: QuotaProvider = DEFAULT_PROVIDER,
): string {
  // `bucket=` omitted is the route's own ladder.
  const ladder = `/api/recent-series?window=fivehour&provider=${provider}`;
  const five = l?.snapshot?.fiveHour;
  if (!five) return ladder;
  const elapsedMin = (FIVE_HOUR_MS / 60_000) - five.resetsInSeconds / 60;
  return elapsedMin >= FIVE_HOUR_BUCKET_MINUTES
    ? `/api/recent-series?window=fivehour&bucket=${FIVE_HOUR_BUCKET_MINUTES}&provider=${provider}`
    : ladder;
}
