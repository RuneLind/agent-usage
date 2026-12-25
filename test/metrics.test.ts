import { expect, test, describe } from "bun:test";
import { renderMetrics, type OpsMetricsInput } from "../src/metrics";
import type { MetricsRow } from "../src/store";

function mrow(over: Partial<MetricsRow> = {}): MetricsRow {
  return {
    project: "/Users/rune/source/private/claude-usage",
    model: "claude-opus-4-8",
    host: "mini",
    input: 100,
    output: 10,
    cacheRead: 5,
    cacheWrite5m: 2,
    cacheWrite1h: 1,
    costUSD: 1.23,
    ...over,
  };
}

/** Collect the numeric samples for a metric name as [labelString, value]. */
function samples(text: string, name: string): Array<[string, number]> {
  return text
    .split("\n")
    .filter((l) => l.startsWith(name) && !l.startsWith("#"))
    .map((l) => {
      const sp = l.lastIndexOf(" ");
      return [l.slice(name.length, sp), Number(l.slice(sp + 1))] as [string, number];
    });
}

describe("renderMetrics token/cost counters", () => {
  test("emits five typed token series per row plus one cost series", () => {
    const text = renderMetrics([mrow()]);
    const tokens = samples(text, "claudeusage_tokens_total");
    expect(tokens).toHaveLength(5);
    // Each token type present with its row value.
    const byType = Object.fromEntries(
      tokens.map(([lbl, v]) => [lbl.match(/type="(\w+)"/)![1], v]),
    );
    expect(byType).toEqual({
      input: 100,
      output: 10,
      cacheRead: 5,
      cacheWrite5m: 2,
      cacheWrite1h: 1,
    });
    const cost = samples(text, "claudeusage_cost_usd_total");
    expect(cost).toHaveLength(1);
    expect(cost[0]![1]).toBe(1.23);
    // A price cut must open a new series, not read as a counter reset.
    expect(cost[0]![0]).toContain('price_rev="4"');
  });

  test("summed token series equal the summed row token fields (the invariant)", () => {
    const rows = [
      mrow(),
      mrow({ project: "/p/b", model: "claude-sonnet-5", input: 7, output: 3, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, costUSD: 0.02 }),
      mrow({ host: "macpro", input: 1, output: 1, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1 }),
    ];
    const text = renderMetrics(rows);
    const tokenSum = samples(text, "claudeusage_tokens_total").reduce((n, [, v]) => n + v, 0);
    const expectTokens = rows.reduce(
      (n, r) => n + r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h,
      0,
    );
    expect(tokenSum).toBe(expectTokens);
    const costSum = samples(text, "claudeusage_cost_usd_total").reduce((n, [, v]) => n + v, 0);
    expect(costSum).toBeCloseTo(rows.reduce((n, r) => n + r.costUSD, 0), 10);
  });

});

describe("renderMetrics label escaping", () => {
  test("escapes backslash, double-quote and newline in label values", () => {
    const text = renderMetrics([
      mrow({ project: 'a\\b"c\nd' }),
    ]);
    // Backslash -> \\, quote -> \", newline -> \n (literal two chars).
    expect(text).toContain('project="a\\\\b\\"c\\nd"');
    // The raw newline must not leak into the exposition (would break parsing).
    const line = text.split("\n").find((l) => l.startsWith("claudeusage_tokens_total"))!;
    expect(line).toContain("claudeusage_tokens_total{project=");
  });
});

describe("renderMetrics rate-limit gauges", () => {
  test("emits gauges only when limits are supplied", () => {
    expect(renderMetrics([mrow()])).not.toContain("claudeusage_ratelimit_used_ratio");
    const text = renderMetrics([mrow()], {
      stale: false,
      windows: [
        { window: "five_hour", usedRatio: 0.07, resetsInSeconds: 1200 },
        { window: "seven_day", usedRatio: 0.7, resetsInSeconds: 300000 },
      ],
    });
    expect(text).toContain('claudeusage_ratelimit_used_ratio{window="five_hour"} 0.07');
    expect(text).toContain('claudeusage_ratelimit_used_ratio{window="seven_day"} 0.7');
    expect(text).toContain('claudeusage_ratelimit_resets_seconds{window="five_hour"} 1200');
    // Gauge TYPE, never counter — increase()/rate() must not apply.
    expect(text).toContain("# TYPE claudeusage_ratelimit_used_ratio gauge");
    // Line-anchored for symmetry with the `stale 1` case below, which a bare
    // `toContain` CANNOT fail: the HELP line reads "# HELP
    // claudeusage_ratelimit_stale 1 when the freshest snapshot is stale…", so
    // it already contains that sample's text. This `stale 0` assertion was
    // never vacuous — only its sibling was.
    expect(text).toMatch(/^claudeusage_ratelimit_stale 0$/m);
  });

  test("stale flag flips to 1 when the snapshot is stale", () => {
    const text = renderMetrics([mrow()], { stale: true, windows: [] });
    expect(text).toMatch(/^claudeusage_ratelimit_stale 1$/m);
  });
});

describe("renderMetrics pipeline-health series", () => {
  const ops = (over: Partial<OpsMetricsInput> = {}): OpsMetricsInput => ({
    ingest: { lastSuccessSec: 1_800_000_000, lastDurationSec: 0.42, errorsTotal: 3 },
    lastMessageByHost: [
      { host: "mini", sec: 1_800_000_100 },
      { host: "macpro", sec: 1_799_999_000 },
    ],
    remoteTransportByHost: [{ host: "macpro", sec: 1_799_999_500 }],
    tickDurations: [
      { phase: "boot", sec: 3.5 },
      { phase: "steady", sec: 1.75 },
    ],
    tickStages: [
      { stage: "prepass", sec: 0 },
      { stage: "scan", sec: 0.42 },
      { stage: "warm", sec: 0.3 },
      { stage: "plans", sec: 0.9 },
    ],
    tickStageShed: [{ stage: "plans", count: 0 }],
    eventsShed: [{ event: "PreToolUse", count: 15 }],
    ...over,
  });

  test("omitted entirely when no ops input is supplied (existing callers unchanged)", () => {
    const text = renderMetrics([mrow()], { stale: false, windows: [] });
    expect(text).not.toContain("claudeusage_ingest_");
    expect(text).not.toContain("claudeusage_last_message_timestamp_seconds");
    expect(text).not.toContain("claudeusage_remote_transport_timestamp_seconds");
  });

  test("emits every series with its value and the right TYPE", () => {
    const text = renderMetrics([mrow()], undefined, ops());
    expect(text).toContain("claudeusage_ingest_last_success_timestamp_seconds 1800000000");
    expect(text).toContain("claudeusage_ingest_duration_seconds 0.42");
    expect(text).toContain("claudeusage_ingest_errors_total 3");
    expect(text).toContain('claudeusage_last_message_timestamp_seconds{host="mini"} 1800000100');
    expect(text).toContain('claudeusage_last_message_timestamp_seconds{host="macpro"} 1799999000');
    expect(text).toContain('claudeusage_remote_transport_timestamp_seconds{host="macpro"} 1799999500');
    // Timestamps are instants -> gauges; only the error count is a counter.
    expect(text).toContain("# TYPE claudeusage_ingest_last_success_timestamp_seconds gauge");
    expect(text).toContain("# TYPE claudeusage_ingest_duration_seconds gauge");
    expect(text).toContain("# TYPE claudeusage_last_message_timestamp_seconds gauge");
    expect(text).toContain("# TYPE claudeusage_remote_transport_timestamp_seconds gauge");
    expect(text).toContain("# TYPE claudeusage_ingest_errors_total counter");
  });

  test("a tick that has never run OMITS its sample rather than reporting 0 (=1970)", () => {
    const text = renderMetrics([mrow()], undefined, {
      ingest: { lastSuccessSec: null, lastDurationSec: null, errorsTotal: 0 },
      lastMessageByHost: [],
      remoteTransportByHost: [],
      tickDurations: [],
      tickStages: [],
      tickStageShed: [],
      eventsShed: [],
    });
    // Headers declared, no sample lines under them.
    expect(text).toContain("# TYPE claudeusage_ingest_last_success_timestamp_seconds gauge");
    expect(samples(text, "claudeusage_ingest_last_success_timestamp_seconds")).toHaveLength(0);
    expect(samples(text, "claudeusage_ingest_duration_seconds")).toHaveLength(0);
    // A counter at 0 IS meaningful — "no errors yet" — so it is always emitted.
    expect(samples(text, "claudeusage_ingest_errors_total")).toEqual([["", 0]]);
  });

  test("host labels go through the same escaping as the usage series", () => {
    const text = renderMetrics([mrow()], undefined, {
      ...ops(),
      lastMessageByHost: [{ host: 'we"ird', sec: 1 }],
    });
    expect(text).toContain('claudeusage_last_message_timestamp_seconds{host="we\\"ird"} 1');
  });
});

// The three series PR2a adds. What is worth pinning here is not that the names
// appear — it is that each VALUE lands under the right LABEL, because every one
// of the three is a labelled series and a label swap is invisible in a scrape
// until someone reads a boot cost as a steady state.
describe("renderMetrics whole-tick and stage series", () => {
  const ops = (over: Partial<OpsMetricsInput> = {}): OpsMetricsInput => ({
    ingest: { lastSuccessSec: 1_800_000_000, lastDurationSec: 0.42, errorsTotal: 0 },
    lastMessageByHost: [],
    remoteTransportByHost: [],
    tickDurations: [
      { phase: "boot", sec: 3.5 },
      { phase: "steady", sec: 1.75 },
    ],
    tickStages: [
      { stage: "prepass", sec: 0 },
      { stage: "scan", sec: 0.42 },
      { stage: "warm", sec: 0.3 },
      { stage: "plans", sec: 0.9 },
    ],
    tickStageShed: [{ stage: "plans", count: 0 }],
    eventsShed: [],
    ...over,
  });

  test("each phase carries ITS OWN duration, under its own label", () => {
    const text = renderMetrics([mrow()], undefined, ops());
    // Written as an exact set rather than two `toContain`s: a render that
    // emitted the steady value twice, or under both labels, passes containment
    // checks and is exactly the confusion the `phase` label exists to remove.
    expect(samples(text, "claudeusage_tick_duration_seconds")).toEqual([
      ['{phase="boot"}', 3.5],
      ['{phase="steady"}', 1.75],
    ]);
    expect(text).toContain("# TYPE claudeusage_tick_duration_seconds gauge");
  });

  test("all four stages are emitted, each with its own value — a 0 included", () => {
    const text = renderMetrics([mrow()], undefined, ops());
    expect(samples(text, "claudeusage_tick_stage_seconds")).toEqual([
      ['{stage="prepass"}', 0],
      ['{stage="scan"}', 0.42],
      ['{stage="warm"}', 0.3],
      ['{stage="plans"}', 0.9],
    ]);
    expect(text).toContain("# TYPE claudeusage_tick_stage_seconds gauge");
  });

  test("the shed counter's value rides its stage label", () => {
    // The emission loop, not just the headers: a count published under the wrong
    // label — or the whole loop deleted, leaving the two header lines — is what
    // this separates from a working counter. Two labels because one closed
    // vocabulary today is not a reason the writer may collapse them.
    const text = renderMetrics([mrow()], undefined, {
      ...ops(),
      tickStageShed: [
        { stage: "plans", count: 7 },
        { stage: "scan", count: 2 },
      ],
    });
    expect(samples(text, "claudeusage_tick_stage_shed_total")).toEqual([
      ['{stage="plans"}', 7],
      ['{stage="scan"}', 2],
    ]);
  });

});

describe("renderMetrics shed-event counter", () => {
  const base = (eventsShed: OpsMetricsInput["eventsShed"]): OpsMetricsInput => ({
    ingest: { lastSuccessSec: null, lastDurationSec: null, errorsTotal: 0 },
    lastMessageByHost: [],
    remoteTransportByHost: [],
    tickDurations: [],
    tickStages: [],
    tickStageShed: [],
    eventsShed,
  });

  test("one counter per event kind, each carrying its own count", () => {
    const text = renderMetrics([mrow()], undefined, base([
      { event: "PreToolUse", count: 15 },
      { event: "PreCompact", count: 2 },
    ]));
    expect(samples(text, "claudeusage_events_shed_total")).toEqual([
      ['{event="PreToolUse"}', 15],
      ['{event="PreCompact"}', 2],
    ]);
    // A COUNTER, unlike the two gauges above: it only rises within a process and
    // resets to 0 on restart, which is what `rate()` expects.
    expect(text).toContain("# TYPE claudeusage_events_shed_total counter");
  });

});

describe("renderMetrics build series", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const base = (over: Partial<OpsMetricsInput> = {}): OpsMetricsInput => ({
    ingest: { lastSuccessSec: null, lastDurationSec: null, errorsTotal: 0 },
    lastMessageByHost: [],
    remoteTransportByHost: [],
    tickDurations: [],
    tickStages: [],
    tickStageShed: [],
    eventsShed: [],
    ...over,
  });

  test("build_info carries sha and dirty as labels, value 1", () => {
    const clean = renderMetrics([mrow()], undefined, base({ build: { sha: SHA, dirty: false } }));
    expect(samples(clean, "claudeusage_build_info")).toEqual([
      [`{sha="${SHA}",dirty="false"}`, 1],
    ]);
    expect(clean).toContain("# TYPE claudeusage_build_info gauge");
    const unknown = renderMetrics([mrow()], undefined, base({ build: { sha: SHA, dirty: null } }));
    expect(samples(unknown, "claudeusage_build_info")).toEqual([
      [`{sha="${SHA}",dirty="unknown"}`, 1],
    ]);
  });

  test("no sample when the sha is unknown or no build was passed", () => {
    const nullSha = renderMetrics([mrow()], undefined, base({ build: { sha: null, dirty: null } }));
    expect(samples(nullSha, "claudeusage_build_info")).toHaveLength(0);
    const none = renderMetrics([mrow()], undefined, base());
    expect(samples(none, "claudeusage_build_info")).toHaveLength(0);
  });

});
