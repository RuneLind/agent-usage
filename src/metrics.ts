// Prometheus text-format exporter for this store.
//
// Why this exists: Claude Code's native OTel export can't carry a `project`
// dimension and needs a fragile delta/deltatocumulative pipeline to produce
// correct totals. Here a SINGLE producer (the serve process) reads cumulative
// token/cost totals straight from SQLite, so the emitted counters are monotonic
// in practice (modulo rare row reattribution/rescan) and native
// `increase()`/`rate()` just work. The counter value at any instant equals the
// store's own aggregates, so Grafana and `:8787` can't disagree on totals.
//
// Token counters split by `type`; cost is folded per model into one series per
// `(project, model, host, price_rev)`. Rate-limit gauges (optional) are point-in-time %s —
// GAUGES, never counters — so `increase()`/`rate()` must never touch them.
//
// Pure and dependency-free: takes already-aggregated data and returns text, so
// it's tested directly against fixed inputs (see test/metrics.test.ts).

import type { MetricsRow } from "./store";
import type { ClaudeAccount } from "./providers";

/** The five token-type buckets, each mapped to its `MetricsRow` field. */
const TOKEN_TYPES: Array<{ type: string; field: keyof MetricsRow }> = [
  { type: "input", field: "input" },
  { type: "output", field: "output" },
  { type: "cacheRead", field: "cacheRead" },
  { type: "cacheWrite5m", field: "cacheWrite5m" },
  { type: "cacheWrite1h", field: "cacheWrite1h" },
];

/** One realtime usage-limit window, as a gauge (never a counter). */
export interface RateLimitGauge {
  /** Window label, e.g. "five_hour" | "seven_day". */
  window: string;
  /** Fraction (0-1) of this window's limit consumed. */
  usedRatio: number;
  /** Seconds until the window resets. */
  resetsInSeconds: number;
}

/** Optional rate-limit gauge block appended after the token/cost counters. */
export interface RateLimitGaugeInput {
  /** The freshest snapshot is older than the staleness threshold. */
  stale: boolean;
  windows: RateLimitGauge[];
}

/**
 * The pipeline's own health — the series that answer "is this thing still
 * running, and is what it is serving current?" rather than "how much did I
 * spend". Everything here is OPTIONAL and omitted when unknown: an absent series
 * makes `time() - metric > threshold` return no data, whereas a placeholder 0
 * reads as 1970 and would alert as if the pipeline were 56 years stale.
 */
export interface OpsMetricsInput {
  /** The ingest loop's last tick. */
  ingest: {
    /**
     * Unixtime (seconds) the last FULLY successful tick finished; null = none
     * yet. Fully, because the caller's `onIngest` callback is part of the tick
     * and can throw on its own: a tick whose scan succeeded and whose callback
     * did not leaves this where the last clean tick put it, and moves
     * `errorsTotal` instead. Moving it on a failed callback would disarm
     * `time() - this`, which is the only reason the field exists. The boundary
     * is the scan plus that callback: the warm stages and the plan refreshes
     * catch and log their own failures and do not touch this field either way.
     */
    lastSuccessSec: number | null;
    /**
     * Wall-clock seconds the SCAN of that tick took — `runIngest` alone, ahead
     * of the callback and the warm stages; null = none yet. Paired with
     * `lastSuccessSec` and moves only when it does.
     */
    lastDurationSec: number | null;
    /**
     * THROWS on the ingest tick, since this process started (monotonic — a
     * counter). Not ticks: a tick whose scan pass threw AND then escaped the
     * body moves it twice (pinned in `test/tickloop.test.ts`); a per-tick
     * guard is a filed follow-up.
     *
     * TWO SHAPES, and the second one is why the boundary above is not the whole
     * story. The scan pass and its `onIngest` callback throwing is caught
     * INSIDE the tick, which then carries on to its warm stages and its plan
     * refreshes. A throw that escapes the tick body is caught by the loop
     * (`startTickLoop`) instead: the tick is lost from wherever it threw, and
     * `tick_stage_seconds{stage="plans"}` goes absent rather than reporting the
     * top-of-tick 0 as a rollup that ran for free. Both move this counter — a
     * failed tick that moved nothing was the alerting hole.
     */
    errorsTotal: number;
  };
  /**
   * Per host, the unixtime of the newest message row IN THE DB. This is the
   * end-to-end freshness number: it only moves once bytes have landed AND been
   * ingested, so it is what an alert should be written against.
   */
  lastMessageByHost: Array<{ host: string; sec: number }>;
  /**
   * Per REMOTE host, the unixtime of the newest file under that host's synced
   * transcript tree — freshness of the push/pull transport alone, upstream of
   * ingest. Held apart from `lastMessageByHost` because the two disagreeing is
   * the diagnosis: transport fresh + messages stale means ingest is stuck, both
   * stale means the transport (or the source machine) is.
   *
   * An entry with an `account` is another subscription's tree and is emitted
   * under its own name: in the per-host series, an alert on that one would fire
   * whenever the work profile is idle.
   */
  remoteTransportByHost: Array<{ host: string; sec: number; account?: ClaudeAccount }>;
  /**
   * The WHOLE ingest tick, which `ingest.lastDurationSec` above is not — that
   * one stops when the scan returns, ahead of the warm stages and the two plan
   * refreshes, and read ~0.8 s while the tick took ~13 s.
   *
   * LABELLED BY PHASE because a last-value gauge cannot say which tick it is
   * holding: the deployed tick and a Prometheus scrape are both 60 s, so a
   * scrape that lands on the boot tick would report the cold build as the steady
   * state until the two drifted apart. `boot` is the FIRST tick of the process
   * and only it; `steady` is every tick after that one.
   *
   * DISJOINT, not one tick under two names. The first tick used to be published
   * under both, which put boot's ~10 s cold pre-pass on the `steady` series for
   * a whole interval — the very reading the phase split exists to prevent.
   *
   * Empty until the first tick has finished, and `steady` alone stays empty
   * until the second, on the same rule as the timestamps above: no sample beats
   * a placeholder that reads as a real measurement.
   */
  tickDurations: Array<{ phase: string; sec: number }>;
  /**
   * The LAST tick's stage breakdown — the attribution of the number above.
   *
   * Four stages: `prepass` (the remote cwd pre-pass), `scan` (the rest of
   * `runIngest`, and that is ALL THREE providers — the Claude scanner, the Codex
   * rollout scanner and the opencode reader run inside one call and share this
   * one number), `warm` (the caller's `onIngest` callback, the agent-finish
   * flush and the hourly-window warm) and `plans` (both plan refreshes).
   *
   * THREE ON A CADENCE-SKIPPED OR SHED TICK, AND ON A TICK THAT THREW. `plans`
   * is the one stage that can be ABSENT rather than 0, for three reasons. The
   * `plansEveryNTicks` cadence runs it only on every Nth tick (`PlanCadence`).
   * The overrun backoff skips it under load (`src/tickloop.ts`), and a tick
   * that did not run it has no duration for it — see `tickStageShed`, which is
   * what says so. And a
   * throw that escapes the tick body leaves the stage at whatever the tick had
   * reached, which before the plan block is the top-of-tick 0: a rollup that
   * ran for free. `errorsTotal` is what says so there. The other three are
   * written on every tick.
   *
   * Not a partition to the millisecond: two steps at the BOTTOM of the tick, the
   * `[plans]` log line and the weekly-gauge sample, are outside every stage, so
   * the stages sum to slightly under the `steady` duration. The first is
   * sub-millisecond and the second does nothing on all but ~100 ticks a week.
   * `prepass` is 0 on a tick that did not reach it, which is most of them — the
   * remote cwd pre-pass runs only when a mirror moved, and it is measured in
   * fractional milliseconds so that a 0 cannot also mean "ran, but quickly".
   */
  tickStages: Array<{ stage: string; sec: number }>;
  /**
   * Ticks on which a stage was SKIPPED to keep the loop inside its interval,
   * by stage, since this server started — today only `plans`.
   *
   * A counter beside the gauges rather than a 0 reading in `tickStages`: a
   * shed tick has no duration for the stage it dropped, so the gauge sample is
   * omitted and this is what says why. Published even at 0, unlike
   * `eventsShed` — the vocabulary is one closed label, and 0 here is a real
   * measurement ("nothing has been shed"), which is exactly what an
   * `increase() > 0` alert needs a baseline for.
   */
  tickStageShed: Array<{ stage: string; count: number }>;
  /**
   * Hook events dropped by the per-host rate ceiling, by EVENT KIND, since this
   * process started.
   *
   * Counted at the one place that has the event name — the shed return in
   * `POST /api/event` — and deliberately not inside the token bucket, which is
   * keyed on host and cannot distinguish a shed event from an exempt one that
   * overran the bucket and was let through anyway. Counting there would report
   * drops that never happened.
   *
   * The label is safe to key a series on because the vocabulary is CLOSED:
   * `parseHookEvent` rejects any name outside `HOOK_EVENTS` + `Reaped` before a
   * request can reach the shed site, so an unauthenticated ingress cannot mint
   * cardinality here.
   */
  eventsShed: Array<{ event: string; count: number }>;
  /** The commit this process runs; `build_info` is omitted when absent or sha-less. */
  build?: { sha: string | null; dirty: boolean | null };
  /** Unixtime `serve` began booting (before migrations); omitted in tests that do not set it. */
  processStartSec?: number;
}

/**
 * Escape a Prometheus label value per the exposition format: backslash,
 * double-quote and newline are the only characters that must be escaped.
 */
function escapeLabelValue(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/** Render `{k="v",…}`, or "" when there are no labels. */
function labelSet(pairs: Array<[string, string]>): string {
  if (!pairs.length) return "";
  return `{${pairs.map(([k, v]) => `${k}="${escapeLabelValue(v)}"`).join(",")}}`;
}

// The cost counter is re-derived from SQLite at every render, so any price
// change to existing rows moves its whole history: a cut makes it fall, which
// Prometheus reads as a counter reset and counts as new spend; a rise counts the
// whole re-pricing delta as one scrape's spend. Bump this on any price change
// that touches existing rows, either way; the old series then goes stale.
export const PRICE_REV = "4";

/**
 * Render the store's `(project, model, host)` rollup — plus optional rate-limit
 * gauges — as Prometheus text-format v0.0.4. No retained state; the emitted
 * values are exactly what the store held at read time.
 */
export function renderMetrics(
  rows: MetricsRow[],
  limits?: RateLimitGaugeInput,
  ops?: OpsMetricsInput,
): string {
  const out: string[] = [];

  out.push(
    "# HELP claudeusage_tokens_total Cumulative tokens ingested, by type (from SQLite).",
    "# TYPE claudeusage_tokens_total counter",
  );
  for (const r of rows) {
    for (const { type, field } of TOKEN_TYPES) {
      const labels = labelSet([
        ["project", r.project],
        ["model", r.model],
        ["host", r.host],
        ["type", type],
      ]);
      out.push(`claudeusage_tokens_total${labels} ${r[field] as number}`);
    }
  }

  out.push(
    "# HELP claudeusage_cost_usd_total Cumulative USD cost, pricing-folded (from SQLite).",
    "# TYPE claudeusage_cost_usd_total counter",
  );
  for (const r of rows) {
    const labels = labelSet([
      ["project", r.project],
      ["model", r.model],
      ["host", r.host],
      ["price_rev", PRICE_REV],
    ]);
    out.push(`claudeusage_cost_usd_total${labels} ${r.costUSD}`);
  }

  if (limits) {
    out.push(
      "# HELP claudeusage_ratelimit_used_ratio Fraction (0-1) of a usage-limit window consumed.",
      "# TYPE claudeusage_ratelimit_used_ratio gauge",
    );
    for (const w of limits.windows) {
      out.push(
        `claudeusage_ratelimit_used_ratio${labelSet([["window", w.window]])} ${w.usedRatio}`,
      );
    }
    out.push(
      "# HELP claudeusage_ratelimit_resets_seconds Seconds until the window resets.",
      "# TYPE claudeusage_ratelimit_resets_seconds gauge",
    );
    for (const w of limits.windows) {
      out.push(
        `claudeusage_ratelimit_resets_seconds${labelSet([["window", w.window]])} ${w.resetsInSeconds}`,
      );
    }
    // A separate stale flag so a dashboard can mask a lagging % instead of
    // charting it as current (the exact failure the cross-host merge fixed).
    out.push(
      "# HELP claudeusage_ratelimit_stale 1 when the freshest snapshot is stale (age over threshold).",
      "# TYPE claudeusage_ratelimit_stale gauge",
      `claudeusage_ratelimit_stale ${limits.stale ? 1 : 0}`,
    );
  }

  if (ops) {
    // Timestamp gauges, not counters: they are points in time, so `increase()`
    // over them is meaningless. The convention is Prometheus's own
    // (`process_start_time_seconds`) — expose the instant, let the query do
    // `time() - metric` for the age, so the value survives a scrape gap.
    //
    // Hence `…_timestamp_seconds` and not `…_seconds` on the three instants.
    // The bare `_seconds` suffix is the convention for a DURATION, so
    // `claudeusage_remote_transport_seconds` read as "the transport took N
    // seconds" — a name under which `rate()` looks reasonable and is nonsense.
    // The distinction is only free to make before something scrapes them: a
    // rename after a dashboard or alert exists is a breaking change.
    out.push(
      "# HELP claudeusage_ingest_last_success_timestamp_seconds Unixtime the last ingest tick that fully succeeded (scan AND the caller's callback) finished.",
      "# TYPE claudeusage_ingest_last_success_timestamp_seconds gauge",
    );
    if (ops.ingest.lastSuccessSec !== null) {
      out.push(
        `claudeusage_ingest_last_success_timestamp_seconds ${ops.ingest.lastSuccessSec}`,
      );
    }
    out.push(
      // THE SCAN, and the last one on a tick that FULLY succeeded: `runIngest`
      // alone, stopping before the callback, the warm stages and the plan
      // refresh, and left where the last clean tick put it by a tick that threw
      // — anywhere, the caller's `onIngest` included. It is the duration of the
      // pass `…_last_success_timestamp_seconds` names, and the two move
      // together or not at all. `claudeusage_tick_duration_seconds` below is the
      // whole tick, and the stage series attributes it.
      "# HELP claudeusage_ingest_duration_seconds Wall-clock seconds the SCAN of the last fully successful ingest tick took (not the whole tick — see claudeusage_tick_duration_seconds).",
      "# TYPE claudeusage_ingest_duration_seconds gauge",
    );
    if (ops.ingest.lastDurationSec !== null) {
      out.push(`claudeusage_ingest_duration_seconds ${ops.ingest.lastDurationSec}`);
    }
    // The whole tick, beside the scan-only number above rather than replacing
    // it: the two disagreeing by ~12 s is the finding, and a rename would have
    // silently re-pointed whatever already reads `ingest_duration_seconds`.
    out.push(
      '# HELP claudeusage_tick_duration_seconds Wall-clock seconds a whole ingest tick took, warm stages and plan refresh included. phase="boot" is the first tick of the process and only it; phase="steady" is every tick after it, and is absent until the second tick has run.',
      "# TYPE claudeusage_tick_duration_seconds gauge",
    );
    for (const d of ops.tickDurations) {
      out.push(
        `claudeusage_tick_duration_seconds${labelSet([["phase", d.phase]])} ${d.sec}`,
      );
    }
    out.push(
      "# HELP claudeusage_tick_stage_seconds Wall-clock seconds one stage of the last ingest tick took.",
      "# TYPE claudeusage_tick_stage_seconds gauge",
    );
    for (const s of ops.tickStages) {
      out.push(
        `claudeusage_tick_stage_seconds${labelSet([["stage", s.stage]])} ${s.sec}`,
      );
    }
    out.push(
      "# HELP claudeusage_tick_stage_shed_total Ingest-tick stages skipped to keep the loop inside its interval, by stage, since this server started.",
      "# TYPE claudeusage_tick_stage_shed_total counter",
    );
    for (const s of ops.tickStageShed) {
      out.push(
        `claudeusage_tick_stage_shed_total${labelSet([["stage", s.stage]])} ${s.count}`,
      );
    }
    // A real counter — it only ever goes up within a process, and resets to 0 on
    // restart, which is exactly what `rate()` expects.
    out.push(
      "# HELP claudeusage_ingest_errors_total Throws on the ingest tick, since this process started (up to two per tick): the scan pass or its onIngest callback, plus a throw that escaped the tick body altogether and cost the tick every stage after it.",
      "# TYPE claudeusage_ingest_errors_total counter",
      `claudeusage_ingest_errors_total ${ops.ingest.errorsTotal}`,
    );
    // A counter for the same reason: monotonic within a process, 0 at restart.
    // No sample for an event kind that has never been shed — a series that
    // appears the first time it has something to say beats three flat zeroes.
    // THREE is the whole vocabulary this label can carry: of the eleven names
    // the ingress accepts, eight are on `EVENT_SHED_EXEMPT` and are served
    // whatever the ceiling says, leaving `PreToolUse`, `PreCompact` and
    // `PostCompact` (pinned in `test/metrics.test.ts`).
    out.push(
      "# HELP claudeusage_events_shed_total Hook events dropped by the rate ceiling, by event kind, since this process started.",
      "# TYPE claudeusage_events_shed_total counter",
    );
    for (const e of ops.eventsShed) {
      out.push(
        `claudeusage_events_shed_total${labelSet([["event", e.event]])} ${e.count}`,
      );
    }
    out.push(
      "# HELP claudeusage_last_message_timestamp_seconds Unixtime of the newest ingested message row, per host.",
      "# TYPE claudeusage_last_message_timestamp_seconds gauge",
    );
    for (const h of ops.lastMessageByHost) {
      out.push(
        `claudeusage_last_message_timestamp_seconds${labelSet([["host", h.host]])} ${h.sec}`,
      );
    }
    out.push(
      "# HELP claudeusage_remote_transport_timestamp_seconds Unixtime of the newest file in a remote host's synced tree (transport freshness, upstream of ingest).",
      "# TYPE claudeusage_remote_transport_timestamp_seconds gauge",
    );
    for (const h of ops.remoteTransportByHost) {
      if (h.account) continue;
      out.push(
        `claudeusage_remote_transport_timestamp_seconds${labelSet([["host", h.host]])} ${h.sec}`,
      );
    }
    out.push(
      "# HELP claudeusage_account_transport_timestamp_seconds Unixtime of the newest file in another subscription's synced tree (accountRoots).",
      "# TYPE claudeusage_account_transport_timestamp_seconds gauge",
    );
    for (const h of ops.remoteTransportByHost) {
      if (!h.account) continue;
      out.push(
        `claudeusage_account_transport_timestamp_seconds${labelSet([["account", h.account], ["host", h.host]])} ${h.sec}`,
      );
    }
    // Headers always, sample only when known — the neighbours' convention.
    out.push(
      "# HELP claudeusage_build_info The commit this serve process loaded at boot; always 1.",
      "# TYPE claudeusage_build_info gauge",
    );
    if (ops.build?.sha) {
      const dirty = ops.build.dirty === null ? "unknown" : String(ops.build.dirty);
      out.push(
        `claudeusage_build_info${labelSet([["sha", ops.build.sha], ["dirty", dirty]])} 1`,
      );
    }
    out.push(
      "# HELP claudeusage_process_start_time_seconds Unixtime this serve process began booting, taken before database migrations.",
      "# TYPE claudeusage_process_start_time_seconds gauge",
    );
    if (ops.processStartSec !== undefined) {
      out.push(`claudeusage_process_start_time_seconds ${ops.processStartSec}`);
    }
  }

  return out.join("\n") + "\n";
}
