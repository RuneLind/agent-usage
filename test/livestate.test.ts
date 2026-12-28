import { expect, test, describe } from "bun:test";
import {
  AGENT_FINISH_TOLERANCE_MS,
  AGENT_LINGER_MS,
  agentLiveState,
  agentToolsSinceAnchor,
  type AgentToolCount,
  agentWindowMs,
  ATTENTION_CLEAR_GRACE_MS,
  ATTENTION_STALE_MS,
  FINISHED_HINT_MIN_WORK_MS,
  FINISHED_HINT_WINDOW_MS,
  hasFinishedHint,
  IDLE_FOLD_MS,
  IN_TOOL_MAX_AGE_MS,
  isFoldedIdle,
  lastActiveAtMs,
  liveAgentTools,
  liveState,
  LOCAL_SIGNAL_LAG_MS,
  MAX_SIGNAL_SKEW_MS,
  REMOTE_SIGNAL_LAG_MS,
  MAX_TOOL_RING,
  signalLagByHost,
  toolsSinceAnchor,
  WORKING_WINDOW_MS,
  type AgentToolTail,
  type LiveSessionState,
  type LiveSignals,
} from "../src/livestate";
import { HeartbeatStore, parseHeartbeat, type Heartbeat } from "../src/heartbeat";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const T0 = 1_700_000_000_000;

function hb(over: Partial<Heartbeat> = {}): Heartbeat {
  return {
    host: "example-laptop",
    sessionId: "s1",
    cwd: "/Users/rune/source/private/claude-usage",
    model: "Fable 5",
    contextPct: 20,
    contextTokens: 100_000,
    sessionCostUSD: 1.5,
    sessionDurationMs: 60_000,
    sessionName: "a session",
    zmxSession: null,
    account: null,
    capturedAt: new Date(T0).toISOString(),
    ...over,
  };
}

/**
 * The three PR 4 fields, at their "nothing is going on" values. Spread into the
 * hand-built `prev` states below so those tests keep saying what they are about
 * (counters, signals, skew) rather than restating the attention machinery.
 */
const NO_ATTENTION = {
  needsAttentionAtMs: null,
  attentionMessage: null,
  finishedHintUntilMs: null,
  // UNARMED (`toldState: null`): these cases are all about the inference layer,
  // which is exactly what a record with no hook event ever seen still runs on.
  toldState: null,
  toldAtMs: null,
  toldPulseAtMs: null,
  inTool: {},
  toldWatermarkMs: null,
  toldTerminalWmMs: null,
  toldGoneAtMs: null,
  inferred: false,
  compactionPending: false,
  lastToolName: null,
  lastToolSummary: null,
  agentSeen: {},
  agentTool: {},
  agentToolCount: {},
  // No main-loop tool call observed, and the ring has been watching since T0 —
  // these cases predate the counter and none of them asserts on it.
  toolRing: [],
  proseRingSinceMs: T0,
} satisfies Partial<LiveSessionState>;

/** No DB signals, local host — counters alone decide. */
const QUIET: LiveSignals = { transcriptMaxTsMs: null, runningAgentCount: 0, signalLagMs: 0 };

describe("liveState", () => {
  test("advancing counters read as working", () => {
    const first = liveState(null, hb(), QUIET, T0);
    // Nothing to compare the first beat against, so it can only start idle.
    expect(first.state).toBe("idle");
    expect(first.lastAdvancedAtMs).toBeNull();

    const second = liveState(first, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 10_000);
    expect(second.state).toBe("working");
    expect(second.sinceMs).toBe(T0 + 10_000);
    expect(second.lastAdvancedAtMs).toBe(T0 + 10_000);

    // contextTokens alone is enough too (a cache-read-only turn barely moves cost).
    const third = liveState(second, hb({ sessionCostUSD: 1.6, contextTokens: 101_000 }), QUIET, T0 + 20_000);
    expect(third.state).toBe("working");
    expect(third.lastAdvancedAtMs).toBe(T0 + 20_000);
  });

  test("flat counters past the working window read as idle", () => {
    const working = liveState(
      liveState(null, hb(), QUIET, T0),
      hb({ sessionCostUSD: 1.6 }),
      QUIET,
      T0 + 10_000,
    );
    expect(working.state).toBe("working");
    // Still inside the 90s window: a flat beat does NOT end the turn.
    const flat = liveState(working, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 60_000);
    expect(flat.state).toBe("working");
    // Past it, with nothing else saying otherwise.
    const gone = liveState(flat, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 10_000 + WORKING_WINDOW_MS + 1);
    expect(gone.state).toBe("idle");
  });

  test("a flat heartbeat preserves the state AND its sinceMs", () => {
    const a = liveState(null, hb(), QUIET, T0);
    const b = liveState(a, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 10_000);
    const c = liveState(b, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 30_000);
    const d = liveState(c, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 50_000);
    // "working 40s" must count from when work started, not from the last beat.
    expect(d.state).toBe("working");
    expect(d.sinceMs).toBe(T0 + 10_000);

    // ...and the same holds for a run of idle beats.
    const idle1 = liveState(d, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 200_000);
    const idle2 = liveState(idle1, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 260_000);
    expect(idle2.state).toBe("idle");
    expect(idle2.sinceMs).toBe(idle1.sinceMs);
  });

  test("transcript growth reads as working with the counters flat (the long-Bash case)", () => {
    // A single 30-minute Bash call freezes both counters; the transcript is the
    // only thing that still moves.
    const prev: LiveSessionState = {
      state: "idle",
      sinceMs: T0,
      turnStartMs: null,
      lastCounters: { sessionCostUSD: 1.5, contextTokens: 100_000 },
      lastAdvancedAtMs: T0 - 600_000,
      lastSignalAtMs: null,
      ...NO_ATTENTION,
    };
    const next = liveState(
      prev,
      hb(),
      { transcriptMaxTsMs: T0 - 30_000, runningAgentCount: 0, signalLagMs: 0 },
      T0,
    );
    expect(next.state).toBe("working");
    // The transcript did not move a COUNTER, so the advance clock is untouched.
    expect(next.lastAdvancedAtMs).toBe(T0 - 600_000);
  });

  test("a remote host's 2.5-minute-old transcript still reads as working", () => {
    // The whole point of signalLagMs: a mac pro's rows arrive after an rsync
    // push plus an ingest pass, so a hard-working remote session NEVER has a
    // transcript timestamp inside a bare 90s window.
    const prev: LiveSessionState = {
      state: "idle",
      sinceMs: T0,
      turnStartMs: null,
      lastCounters: { sessionCostUSD: 1.5, contextTokens: 100_000 },
      lastAdvancedAtMs: null,
      lastSignalAtMs: null,
      ...NO_ATTENTION,
    };
    const remote = liveState(
      prev,
      hb(),
      { transcriptMaxTsMs: T0 - 150_000, runningAgentCount: 0, signalLagMs: REMOTE_SIGNAL_LAG_MS },
      T0,
    );
    expect(remote.state).toBe("working");

    // The same signal on the LOCAL host (lag 0) is simply too old to count —
    // there is no push delay to forgive there.
    const local = liveState(
      prev,
      hb(),
      { transcriptMaxTsMs: T0 - 150_000, runningAgentCount: 0, signalLagMs: 0 },
      T0,
    );
    expect(local.state).toBe("idle");
  });

  test("remote transcript SILENCE never establishes idle on its own", () => {
    // Counters (from the machine itself, in the beat we just received) say the
    // session is working; the DB has nothing at all for it — a brand-new or
    // not-yet-synced session. A DB signal may only ever extend `working`.
    const first = liveState(null, hb(), { ...QUIET, signalLagMs: REMOTE_SIGNAL_LAG_MS }, T0);
    const second = liveState(
      first,
      hb({ sessionCostUSD: 2.0 }),
      { transcriptMaxTsMs: null, runningAgentCount: 0, signalLagMs: REMOTE_SIGNAL_LAG_MS },
      T0 + 10_000,
    );
    expect(second.state).toBe("working");

    // ...and an ANCIENT transcript timestamp is equally powerless against them.
    const third = liveState(
      second,
      hb({ sessionCostUSD: 2.0 }),
      {
        transcriptMaxTsMs: T0 - 86_400_000,
        runningAgentCount: 0,
        signalLagMs: REMOTE_SIGNAL_LAG_MS,
      },
      T0 + 20_000,
    );
    expect(third.state).toBe("working");
  });

  test("a running delegated agent reads as working even with everything else flat", () => {
    const prev: LiveSessionState = {
      state: "idle",
      sinceMs: T0,
      turnStartMs: null,
      lastCounters: { sessionCostUSD: 1.5, contextTokens: 100_000 },
      lastAdvancedAtMs: null,
      lastSignalAtMs: null,
      ...NO_ATTENTION,
    };
    expect(
      liveState(prev, hb(), { transcriptMaxTsMs: null, runningAgentCount: 2, signalLagMs: 0 }, T0)
        .state,
    ).toBe("working");
    // ...and with no running agent the same flat session is honestly idle: the
    // signal only ever turns `working` ON.
    expect(liveState(prev, hb(), QUIET, T0).state).toBe("idle");
  });

  test("the sender's own clock is never a time source", () => {
    // capturedAt an hour in the future (or a day in the past) changes nothing:
    // every instant in the decision comes from the server's receive clock.
    const base = liveState(null, hb(), QUIET, T0);
    const future = liveState(
      base,
      hb({ sessionCostUSD: 1.6, capturedAt: new Date(T0 + 3_600_000).toISOString() }),
      QUIET,
      T0 + 10_000,
    );
    const past = liveState(
      base,
      hb({ sessionCostUSD: 1.6, capturedAt: new Date(T0 - 86_400_000).toISOString() }),
      QUIET,
      T0 + 10_000,
    );
    expect(future).toEqual(past);
    expect(future.sinceMs).toBe(T0 + 10_000);
    expect(future.lastAdvancedAtMs).toBe(T0 + 10_000);

    // A missing capturedAt is likewise a non-event.
    expect(
      liveState(base, hb({ sessionCostUSD: 1.6, capturedAt: null }), QUIET, T0 + 10_000),
    ).toEqual(future);
  });

  test("a counter appearing or vanishing counts as movement", () => {
    // A torn status-line write (seen in the wild) drops a field; the next full
    // beat brings it back. Ignoring absent keys would let that mask real work.
    const base = liveState(null, hb(), QUIET, T0);
    const torn = liveState(base, hb({ sessionCostUSD: null }), QUIET, T0 + 10_000);
    expect(torn.state).toBe("working");
    expect(torn.lastCounters.sessionCostUSD).toBeUndefined();
    const whole = liveState(torn, hb(), QUIET, T0 + 20_000);
    expect(whole.lastAdvancedAtMs).toBe(T0 + 20_000);
  });

  test("a POLL preserves a populated agentTool instead of clearing it", () => {
    // THE trap this field's shape sets. `liveState`'s return is the WHOLE
    // record — no `...prev` spread — and `/api/live` calls it and PERSISTS the
    // result on every poll (~10 s). A forgotten line here does not fail: the
    // map is simply emptied every poll and every per-agent tail reads null,
    // which looks like "the feature does not work" rather than like a bug. The
    // sibling `agentSeen` has no test of this at all, which is why it is easy
    // to miss twice.
    const prev: LiveSessionState = {
      state: "working",
      sinceMs: T0,
      turnStartMs: null,
      lastCounters: { sessionCostUSD: 1.5, contextTokens: 100_000 },
      lastAdvancedAtMs: T0,
      lastSignalAtMs: null,
      ...NO_ATTENTION,
      toldState: "working",
      toldAtMs: T0,
      toldPulseAtMs: T0,
      agentSeen: { abf234d98bcd6336b: T0 },
      agentTool: { abf234d98bcd6336b: { name: "Grep", summary: "TODO src/", atMs: T0 } },
      // The COUNT sets the same trap and pays worse for it: a tail cleared by a
      // poll refills on the agent's next event, while a count cleared by a poll
      // restarts at 1 and draws a confident wrong number on the row.
      agentToolCount: { abf234d98bcd6336b: { n: 17, lastAtMs: T0, bornMs: T0, ring: [T0] } },
    };
    const polled = liveState(prev, hb(), QUIET, T0 + 10_000);
    expect(polled.agentTool).toEqual(prev.agentTool);
    expect(polled.agentToolCount).toEqual(prev.agentToolCount);
    // ...and a SECOND poll off the first's output, which is what actually runs:
    // the endpoint persists what it gets back and feeds that in next time.
    expect(liveState(polled, hb(), QUIET, T0 + 20_000).agentTool).toEqual(prev.agentTool);
    expect(liveState(polled, hb(), QUIET, T0 + 20_000).agentToolCount).toEqual(prev.agentToolCount);
    // The fold does NOT age entries out — that is `liveAgentTools` and
    // `liveAgentToolCounts`, on read.
    const late = liveState(polled, hb(), QUIET, T0 + IN_TOOL_MAX_AGE_MS + 60_000);
    expect(late.agentTool).toEqual(prev.agentTool);
    expect(late.agentToolCount).toEqual(prev.agentToolCount);
  });
});

describe("liveAgentTools", () => {
  const tail = (atMs: number): AgentToolTail => ({ name: "Read", summary: "src/x.ts", atMs });

  test("an entry older than IN_TOOL_MAX_AGE_MS is not returned", () => {
    // Aged out ON READ: the map's only clearing event is `SubagentStop`, and an
    // ESC interrupt mid-tool emits nothing at all, so an agent's last
    // `PreToolUse` can be the last thing this server ever hears about it. A row
    // narrating a half-hour-old `Read` as current is worse than a silent one.
    const map = {
      fresh: tail(T0 - 1_000),
      edge: tail(T0 - IN_TOOL_MAX_AGE_MS),
      stale: tail(T0 - IN_TOOL_MAX_AGE_MS - 1),
    };
    const live = liveAgentTools(map, T0);
    expect(Object.keys(live).sort()).toEqual(["edge", "fresh"]);
    expect(live.fresh).toEqual(map.fresh);
    // Non-destructive: the stored map is untouched, so the next poll re-reads
    // the same entries rather than the fold having rewritten them.
    expect(Object.keys(map).length).toBe(3);
    expect(liveAgentTools({}, T0)).toEqual({});
  });

  test("the returned map has NO PROTOTYPE — its caller reads it by index", () => {
    // `/api/live` does `agentTools[a.agentId]`, and that id comes from
    // `messages.agent_id`, which `parse.ts` takes VERBATIM off a transcript with
    // no `AGENT_ID_RE` gate anywhere on the scan side. On a plain `{}` the
    // lookup for an agent named `constructor` walks the prototype chain and
    // hands back `Object` — a truthy value with a `.name` — so the panel would
    // serve `toolName: "Object"` for an agent nothing was ever heard from.
    // This file's answer to the same trap where a map is only TESTED is
    // `hasKey`; here the VALUE is wanted, so the prototype is removed instead.
    const live = liveAgentTools({ a000000000000001: tail(T0) }, T0);
    expect(Object.getPrototypeOf(live)).toBeNull();
    for (const proto of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      expect(live[proto]).toBeUndefined();
    }
    // Empty is empty for the same names, which is the case a fan-out on an
    // unarmed host actually hits.
    expect(liveAgentTools({}, T0)["constructor"]).toBeUndefined();
  });
});

describe("signalLagByHost", () => {
  test("local roots get the local ingest lag, pushed remotes the push+ingest one", () => {
    const lag = signalLagByHost(
      [
        { dir: "/Users/rune/.claude/projects", host: "mini" },
        { dir: "data/remote/macpro", host: "macpro", remote: true },
      ],
      "mini",
    );
    // NOT 0: the dashboard's own ingest loop runs once a minute, so even a
    // local row is up to a minute old before it can be seen here.
    expect(lag.mini).toEqual({ lagMs: LOCAL_SIGNAL_LAG_MS, remote: false });
    expect(lag.macpro).toEqual({ lagMs: REMOTE_SIGNAL_LAG_MS, remote: true });
    expect(LOCAL_SIGNAL_LAG_MS).toBeGreaterThanOrEqual(60_000);
    // The allowance covers rsync push (60s) + ingest (60s) with margin.
    expect(REMOTE_SIGNAL_LAG_MS).toBeGreaterThanOrEqual(120_000);
  });

  test("bare STRING roots are this machine, not an empty map", () => {
    // `resolveRoots` hands back plain strings for positional roots and for the
    // no-config default — the common single-machine setup. Skipping them left
    // the map empty, so every host fell through to the REMOTE default and the
    // panel labelled the local machine a synced host.
    const lag = signalLagByHost(["/Users/rune/.claude/projects"], "mini");
    expect(lag.mini).toEqual({ lagMs: LOCAL_SIGNAL_LAG_MS, remote: false });
    // A RootConfig with no explicit host is local too, and lands on the same key.
    expect(signalLagByHost([{ dir: "/x" }], "mini").mini?.remote).toBe(false);
  });

  test("a host declared twice with conflicting settings warns (last write still wins)", () => {
    const dupes: string[] = [];
    const lag = signalLagByHost(
      [
        { dir: "/local", host: "macpro" },
        { dir: "data/remote/macpro", host: "macpro", remote: true },
      ],
      "mini",
      { onDuplicate: (h) => dupes.push(h) },
    );
    expect(dupes).toEqual(["macpro"]);
    expect(lag.macpro).toEqual({ lagMs: REMOTE_SIGNAL_LAG_MS, remote: true });
    // Declaring the same host twice IDENTICALLY is not a conflict.
    const quiet: string[] = [];
    signalLagByHost(
      [
        { dir: "/a", host: "mini" },
        { dir: "/b", host: "mini" },
      ],
      "mini",
      { onDuplicate: (h) => quiet.push(h) },
    );
    expect(quiet).toEqual([]);
  });
});

describe("folding at ingest time, not poll time", () => {
  // The bug this whole split exists for: with the fold happening only inside
  // GET /api/live, a session's clock froze whenever nobody was polling.
  test("no polls for 110s, then one poll: idle, and BACKDATED", () => {
    // Beats keep arriving every 10s while no browser is open. Each one folds
    // the counter signal on the ingest path.
    let st = liveState(null, hb(), null, T0);
    st = liveState(st, hb({ sessionCostUSD: 1.6 }), null, T0 + 10_000);
    expect(st.state).toBe("working");
    const stoppedAt = T0 + 10_000;
    for (let t = 20_000; t <= 110_000; t += 10_000) {
      st = liveState(st, hb({ sessionCostUSD: 1.6 }), null, T0 + t);
    }
    // 110s after the last move, the ingest path alone has it idle already...
    expect(st.state).toBe("idle");
    // ...and dated to when the 90s window EXPIRED, not to the beat that noticed.
    expect(st.sinceMs).toBe(stoppedAt + WORKING_WINDOW_MS);

    // The first poll after all that must not fabricate freshness.
    const polled = liveState(st, null, QUIET, T0 + 115_000);
    expect(polled.state).toBe("idle");
    expect(polled.sinceMs).toBe(stoppedAt + WORKING_WINDOW_MS);
    // 15s of idleness (105s since the last move, less the 90s window), not "idle 0s".
    expect(T0 + 115_000 - polled.sinceMs).toBe(15_000);
  });

  test("re-polling with no new evidence is idempotent", () => {
    let st = liveState(null, hb(), null, T0);
    st = liveState(st, hb({ sessionCostUSD: 1.6 }), null, T0 + 10_000);
    const a = liveState(st, null, QUIET, T0 + 20_000);
    const b = liveState(a, null, QUIET, T0 + 25_000);
    const c = liveState(b, null, QUIET, T0 + 30_000);
    expect(c.state).toBe("working");
    expect(c.sinceMs).toBe(a.sinceMs);
    expect(c.lastAdvancedAtMs).toBe(T0 + 10_000);
  });

  test("a transcript signal seen at one poll survives the ingest folds between polls", () => {
    // Counters frozen for 10 minutes; a poll sees fresh transcript rows.
    const prev: LiveSessionState = {
      state: "idle",
      sinceMs: T0,
      turnStartMs: null,
      lastCounters: { sessionCostUSD: 1.5, contextTokens: 100_000 },
      lastAdvancedAtMs: T0 - 600_000,
      lastSignalAtMs: null,
      ...NO_ATTENTION,
    };
    const polled = liveState(prev, null, { ...QUIET, transcriptMaxTsMs: T0 - 5_000 }, T0);
    expect(polled.state).toBe("working");
    // A beat arrives 10s later with the counters still flat and no DB access.
    const beat = liveState(polled, hb(), null, T0 + 10_000);
    expect(beat.state).toBe("working");
    expect(beat.sinceMs).toBe(polled.sinceMs);
    // ...and the evidence expires on its own window if no poll renews it.
    const later = liveState(beat, hb(), null, T0 + WORKING_WINDOW_MS + 1_000);
    expect(later.state).toBe("idle");
  });
});

describe("cold state — never observed moving", () => {
  test("a first observation claims no freshness and folds by session age", () => {
    const cold = liveState(null, hb(), QUIET, T0);
    expect(cold.state).toBe("idle");
    expect(cold.lastAdvancedAtMs).toBeNull();
    expect(cold.lastSignalAtMs).toBeNull();
    expect(lastActiveAtMs(cold)).toBeNull();

    // A 23-day-old ghost tab folds IMMEDIATELY on a cold server rather than
    // reading "idle 3s" and staying visible for 30 minutes.
    expect(isFoldedIdle(cold, 23 * 24 * 3_600_000, T0)).toBe(true);
    // A genuinely brand-new session does not.
    expect(isFoldedIdle(cold, 90_000, T0)).toBe(false);
    // ...and neither does anything that is working.
    expect(isFoldedIdle({ ...cold, state: "working" }, 23 * 24 * 3_600_000, T0)).toBe(false);
  });

  test("the first-observation instant never refreshes", () => {
    const a = liveState(null, hb(), QUIET, T0);
    const b = liveState(a, hb(), QUIET, T0 + 600_000);
    expect(b.sinceMs).toBe(a.sinceMs);
  });

  test("once a signal vouches, the fold switches to the real activity clock", () => {
    const cold = liveState(null, hb(), QUIET, T0);
    const seen = liveState(cold, null, { ...QUIET, transcriptMaxTsMs: T0 - 5_000 }, T0);
    expect(lastActiveAtMs(seen)).toBe(T0);
    const later = liveState(seen, null, QUIET, T0 + 31 * 60_000);
    expect(later.state).toBe("idle");
    expect(isFoldedIdle(later, 90_000, T0 + 31 * 60_000)).toBe(true);
  });
});

describe("transcript timestamps from a skewed clock", () => {
  test("rows dated far in the FUTURE are no evidence at all", () => {
    const prev: LiveSessionState = {
      state: "idle",
      sinceMs: T0,
      turnStartMs: null,
      lastCounters: { sessionCostUSD: 1.5, contextTokens: 100_000 },
      lastAdvancedAtMs: null,
      lastSignalAtMs: null,
      ...NO_ATTENTION,
    };
    // A host running 10 minutes ahead: without a lower bound this pinned every
    // one of its sessions `working` (ghosts included) for the whole skew.
    const skewed = liveState(
      prev,
      null,
      { ...QUIET, transcriptMaxTsMs: T0 + 600_000, signalLagMs: REMOTE_SIGNAL_LAG_MS },
      T0,
    );
    expect(skewed.state).toBe("idle");

    // Small negative ages are ordinary inter-host jitter and still count.
    const jitter = liveState(
      prev,
      null,
      { ...QUIET, transcriptMaxTsMs: T0 + 5_000, signalLagMs: REMOTE_SIGNAL_LAG_MS },
      T0,
    );
    expect(jitter.state).toBe("working");

    // The boundary itself.
    const edge = (aheadMs: number) =>
      liveState(prev, null, { ...QUIET, transcriptMaxTsMs: T0 + aheadMs }, T0).state;
    expect(edge(MAX_SIGNAL_SKEW_MS)).toBe("working");
    expect(edge(MAX_SIGNAL_SKEW_MS + 1)).toBe("idle");
  });
});

describe("liveState: needs-attention", () => {
  /** A session in the middle of a working spell — where a prompt actually lands. */
  const working = () =>
    liveState(liveState(null, hb(), QUIET, T0), hb({ sessionCostUSD: 1.6 }), QUIET, T0 + 10_000);

  const stamp = (atMs: number, message: string | null = "Claude needs your permission to use Bash") =>
    ({ atMs, message });

  test("a stamp outranks working, and carries the hook's message", () => {
    const w = working();
    expect(w.state).toBe("working");
    const red = liveState(w, null, null, T0 + 20_000, stamp(T0 + 20_000));
    // Precedence: a session blocked on a human beats a session that is busy —
    // and the two genuinely coincide (a subagent keeps writing while the main
    // loop waits at a prompt).
    expect(red.state).toBe("needs-attention");
    expect(red.needsAttentionAtMs).toBe(T0 + 20_000);
    expect(red.attentionMessage).toBe("Claude needs your permission to use Bash");
    // The row's age is the PROMPT's age — that is the number a human reacts to.
    expect(red.sinceMs).toBe(T0 + 20_000);
  });

  test("it outranks idle too, and survives quiet folds indefinitely", () => {
    const red = liveState(null, hb(), QUIET, T0, stamp(T0));
    expect(red.state).toBe("needs-attention");
    // Ten minutes of flat beats: exactly the silence a blocked session produces,
    // and none of it is evidence the prompt was answered.
    let s = red;
    for (let t = 60_000; t <= 600_000; t += 60_000) {
      s = liveState(s, hb(), QUIET, T0 + t);
      expect(s.state).toBe("needs-attention");
    }
    // ...and the age keeps counting from the stamp, not from the last fold.
    expect(s.sinceMs).toBe(T0);
  });

  test("a needs-attention session is NEVER folded away, however quiet", () => {
    // It is the most important row on the panel; the fold exists to hide ghosts.
    const red = liveState(null, hb(), QUIET, T0, stamp(T0));
    expect(isFoldedIdle(red, 30 * 86_400_000, T0 + IDLE_FOLD_MS + 60_000)).toBe(false);
  });

  test("a counter advance clears it — but not the beat that straddles the prompt", () => {
    // The tool call that RAISED the prompt cost tokens, so the first beat after
    // the stamp routinely carries an advance from work done BEFORE it.
    const red = liveState(working(), null, null, T0 + 20_000, stamp(T0 + 20_000));
    const straddle = liveState(red, hb({ sessionCostUSD: 1.7 }), QUIET, T0 + 25_000);
    expect(straddle.state).toBe("needs-attention");
    expect(straddle.needsAttentionAtMs).toBe(T0 + 20_000);

    // Past the grace, an advance is the session genuinely moving again.
    const cleared = liveState(
      straddle,
      hb({ sessionCostUSD: 1.8 }),
      QUIET,
      T0 + 20_000 + ATTENTION_CLEAR_GRACE_MS,
    );
    expect(cleared.state).toBe("working");
    expect(cleared.needsAttentionAtMs).toBeNull();
    expect(cleared.attentionMessage).toBeNull();
  });

  test("an advance INSIDE the grace is latched, not discarded — a fast approve clears", () => {
    // The regression this pins: the clear used to ask "did a counter move on
    // THIS fold, and is this fold a grace after the stamp", so an advance at
    // stamp+8s failed the test and was then never looked at again. Approve a
    // prompt quickly, let the session go quiet, and the row stayed red —
    // sort-first and unfoldable — until the 30-minute backstop.
    const red = liveState(working(), null, null, T0 + 20_000, stamp(T0 + 20_000));
    const approved = liveState(red, hb({ sessionCostUSD: 1.7 }), QUIET, T0 + 28_000);
    // Still inside the grace: the row is visible for at least one beat interval.
    expect(approved.state).toBe("needs-attention");
    expect(approved.lastAdvancedAtMs).toBe(T0 + 28_000);
    // ...and then NOTHING more moves. The next fold past the grace acts on the
    // advance it already has.
    const next = liveState(approved, hb({ sessionCostUSD: 1.7 }), QUIET, T0 + 36_000);
    expect(next.needsAttentionAtMs).toBeNull();
    expect(next.attentionMessage).toBeNull();
    expect(next.state).toBe("working");
  });

  test("an advance BEFORE the stamp is not a clear, however long the row waits", () => {
    // Only movement AFTER the prompt is evidence it was answered; the work that
    // led up to the prompt is not, however many folds go by.
    const w = working();
    expect(w.lastAdvancedAtMs).toBe(T0 + 10_000);
    const red = liveState(w, null, null, T0 + 20_000, stamp(T0 + 20_000));
    let s = red;
    for (let t = 40_000; t <= 600_000; t += 60_000) {
      s = liveState(s, hb({ sessionCostUSD: 1.6 }), QUIET, T0 + t);
      expect(s.state).toBe("needs-attention");
    }
  });

  test("main-transcript growth stamped after the prompt clears it", () => {
    const red = liveState(null, hb(), QUIET, T0, stamp(T0));
    // A row written a minute after the prompt: the session answered and moved.
    const cleared = liveState(
      red,
      null,
      { ...QUIET, transcriptMaxTsMs: T0 + 60_000 },
      T0 + 90_000,
    );
    expect(cleared.needsAttentionAtMs).toBeNull();
    expect(cleared.state).toBe("working");
  });

  test("the row that RAISED the prompt does not clear it, even off a fast clock", () => {
    // The transcript instant is the WRITING machine's clock and the stamp is the
    // server's, so a host running seconds ahead makes the prompt's own tool_use
    // row look like it landed after the prompt. `MAX_SIGNAL_SKEW_MS` of margin
    // is what stops that from answering the prompt on the user's behalf.
    const red = liveState(null, hb(), QUIET, T0, stamp(T0));
    const skewed = liveState(
      red,
      null,
      { ...QUIET, transcriptMaxTsMs: T0 + MAX_SIGNAL_SKEW_MS },
      T0 + 10_000,
    );
    expect(skewed.state).toBe("needs-attention");
    const genuine = liveState(
      red,
      null,
      { ...QUIET, transcriptMaxTsMs: T0 + MAX_SIGNAL_SKEW_MS + 1 },
      T0 + 10_000,
    );
    expect(genuine.needsAttentionAtMs).toBeNull();
  });

  test("a remote clear arrives minutes late and still lands", () => {
    // The Mac Pro's answer row reaches this DB after an rsync push plus an
    // ingest pass. The comparison is instant-vs-instant, so lateness only
    // delays the clear; it never loses it.
    const red = liveState(null, hb(), QUIET, T0, stamp(T0));
    const late = liveState(
      red,
      null,
      { transcriptMaxTsMs: T0 + 60_000, runningAgentCount: 0, signalLagMs: REMOTE_SIGNAL_LAG_MS },
      T0 + 60_000 + REMOTE_SIGNAL_LAG_MS,
    );
    expect(late.needsAttentionAtMs).toBeNull();
  });

  test("remote SILENCE never clears it — only the stale bound does", () => {
    const red = liveState(null, hb(), QUIET, T0, stamp(T0));
    // Nothing at all from the host for 29 minutes: still waiting.
    const quiet = liveState(red, null, { ...QUIET, signalLagMs: REMOTE_SIGNAL_LAG_MS }, T0 + ATTENTION_STALE_MS);
    expect(quiet.state).toBe("needs-attention");
    // Past the bound it decays to idle rather than staying red forever — a
    // prompt answered on a machine that then went away must not own the panel.
    const decayed = liveState(quiet, null, { ...QUIET, signalLagMs: REMOTE_SIGNAL_LAG_MS }, T0 + ATTENTION_STALE_MS + 1);
    expect(decayed.state).toBe("idle");
    expect(decayed.attentionMessage).toBeNull();
    // ...and it folds away immediately, because its activity clock is already
    // older than the fold. That pairing is why the two bounds are equal.
    expect(isFoldedIdle(decayed, 86_400_000, T0 + ATTENTION_STALE_MS + 1)).toBe(true);
  });

  test("a SECOND prompt re-dates the row even though the state is unchanged", () => {
    const first = liveState(null, hb(), QUIET, T0, stamp(T0, "permission to use Bash"));
    const second = liveState(first, null, null, T0 + 300_000, stamp(T0 + 300_000, "permission to use Write"));
    expect(second.sinceMs).toBe(T0 + 300_000);
    expect(second.attentionMessage).toBe("permission to use Write");
  });

  test("passing no stamp never clears the one already held", () => {
    // Every caller but the attention endpoint passes null, which means "no new
    // stamp" — not "forget the stamp you have".
    const red = liveState(null, hb(), QUIET, T0, stamp(T0));
    expect(liveState(red, hb(), QUIET, T0 + 5_000).needsAttentionAtMs).toBe(T0);
    expect(liveState(red, null, null, T0 + 5_000).needsAttentionAtMs).toBe(T0);
  });
});

describe("liveState: the probably-finished hint", () => {
  /** Work from T0 until `T0 + workedMs`, then go quiet and fold at `foldAtMs`. */
  const finish = (workedMs: number, foldAtMs = T0 + workedMs + WORKING_WINDOW_MS + 1) => {
    let s = liveState(null, hb(), QUIET, T0);
    s = liveState(s, hb({ sessionCostUSD: 2 }), QUIET, T0 + 1_000);
    expect(s.state).toBe("working");
    // One advancing beat at the end of the spell, then nothing.
    s = liveState(s, hb({ sessionCostUSD: 3 }), QUIET, T0 + workedMs);
    return liveState(s, hb({ sessionCostUSD: 3 }), QUIET, foldAtMs);
  };

  test("a long working spell going quiet earns the hint", () => {
    const s = finish(8 * 60_000);
    expect(s.state).toBe("idle");
    expect(s.finishedHintUntilMs).not.toBeNull();
    expect(hasFinishedHint(s, s.sinceMs)).toBe(true);
    // Measured from the BACKDATED instant the session went quiet, so it expires
    // on the clock rather than when something next looks.
    expect(s.finishedHintUntilMs).toBe(s.sinceMs + FINISHED_HINT_WINDOW_MS);
    expect(hasFinishedHint(s, s.sinceMs + FINISHED_HINT_WINDOW_MS - 1)).toBe(true);
    expect(hasFinishedHint(s, s.sinceMs + FINISHED_HINT_WINDOW_MS)).toBe(false);
  });

  test("an ordinary turn boundary does not", () => {
    // A session flips working/idle several times a minute in conversation;
    // hinting on each would make the marker mean nothing.
    // A one-minute spell — well under the five-minute floor, even counting the
    // 90s working window the spell is credited with on its way out.
    const s = finish(60_000);
    expect(s.state).toBe("idle");
    expect(s.sinceMs - (T0 + 1_000)).toBeLessThan(FINISHED_HINT_MIN_WORK_MS);
    expect(s.finishedHintUntilMs).toBeNull();
    expect(hasFinishedHint(s, s.sinceMs)).toBe(false);
  });

  test("the hint is never re-armed by later folds inside the same idle spell", () => {
    const s = finish(8 * 60_000);
    const later = liveState(s, hb({ sessionCostUSD: 3 }), QUIET, s.sinceMs + 4 * 60_000);
    expect(later.finishedHintUntilMs).toBe(s.finishedHintUntilMs);
    // ...and it is gone once the window passes, without anything firing.
    expect(hasFinishedHint(later, s.sinceMs + FINISHED_HINT_WINDOW_MS + 1)).toBe(false);
  });

  test("a session that finished while nothing was watching gets an already-expired hint", () => {
    // The fold happens twenty minutes late (no browser open, no beats folded).
    // Backdating means the hint window is measured from when it actually
    // stopped — so it does not announce itself as freshly finished.
    const s = finish(8 * 60_000, T0 + 8 * 60_000 + 20 * 60_000);
    expect(s.state).toBe("idle");
    expect(hasFinishedHint(s, T0 + 8 * 60_000 + 20 * 60_000)).toBe(false);
  });

  test("working again, or waiting for a human, clears the hint", () => {
    const s = finish(8 * 60_000);
    const back = liveState(s, hb({ sessionCostUSD: 4 }), QUIET, s.sinceMs + 30_000);
    expect(back.state).toBe("working");
    expect(back.finishedHintUntilMs).toBeNull();

    const red = liveState(s, null, null, s.sinceMs + 30_000, { atMs: s.sinceMs + 30_000, message: null });
    expect(red.state).toBe("needs-attention");
    expect(red.finishedHintUntilMs).toBeNull();
    // A session that was blocked on a human and then decayed is not one that
    // "probably finished" either.
    const decayed = liveState(red, null, QUIET, red.sinceMs + ATTENTION_STALE_MS + 1);
    expect(decayed.state).toBe("idle");
    expect(decayed.finishedHintUntilMs).toBeNull();
  });
});

describe("agentLiveState", () => {
  test("an unfinished agent writing rows inside the window is running", () => {
    expect(agentLiveState(T0 - 10_000, null, 0, T0)).toBe("running");
    expect(agentLiveState(T0 - WORKING_WINDOW_MS, null, 0, T0)).toBe("running");
  });

  test("a returned agent lingers briefly, then drops", () => {
    expect(agentLiveState(T0 - 10_000, T0 - 9_000, 0, T0)).toBe("just-finished");
    expect(agentLiveState(T0 - AGENT_LINGER_MS, T0 - AGENT_LINGER_MS, 0, T0)).toBe(
      "just-finished",
    );
    expect(
      agentLiveState(T0 - AGENT_LINGER_MS - 1_000, T0 - AGENT_LINGER_MS - 1_000, 0, T0),
    ).toBeNull();
  });

  test("a RESUMED agent reads running again, not finished forever", () => {
    // A task-notification fires every time an agent stops, and the same agent
    // can be sent another message. Rows written AFTER the recorded finish are
    // the agent plainly still working, so the flag alone never decides.
    expect(agentLiveState(T0 - 5_000, T0 - 60_000, 0, T0)).toBe("running");
  });

  test("the row-vs-finish comparison tolerates cross-file write ordering", () => {
    // The two instants come from different FILES written by different processes
    // (the agent's transcript and its parent's), so their ordering is only
    // approximate. Without tolerance a 1 ms inversion flipped a finished agent
    // back to `running` for a full window — a pulsing chip on a dead agent.
    const finish = T0 - 10_000;
    expect(agentLiveState(finish + 1, finish, 0, T0)).toBe("just-finished");
    expect(agentLiveState(finish + AGENT_FINISH_TOLERANCE_MS, finish, 0, T0)).toBe(
      "just-finished",
    );
    // ...and just past it is a real resume again, which must still read running.
    expect(agentLiveState(finish + AGENT_FINISH_TOLERANCE_MS + 1, finish, 0, T0)).toBe(
      "running",
    );
    // The tolerance is far too narrow to mask a genuine resume (measured in
    // tens of seconds at minimum).
    expect(agentLiveState(T0 - 5_000, T0 - 60_000, 0, T0)).toBe("running");
  });

  test("an agent that stopped writing without returning drops out too", () => {
    // Crashed, cancelled, or simply beyond the allowance: not evidence of
    // anything, so it neither renders nor vouches for the session.
    expect(agentLiveState(T0 - WORKING_WINDOW_MS - 1_000, null, 0, T0)).toBeNull();
    expect(agentLiveState(T0 - 3 * 86_400_000, null, 0, T0)).toBeNull();
    // ...which is what keeps a days-idle ghost session from being unfolded by a
    // stale agent: no verdict, so `runningAgentCount` stays 0.
    const old = T0 - 3 * 86_400_000;
    expect(agentLiveState(old, old, REMOTE_SIGNAL_LAG_MS, T0)).toBeNull();
  });

  test("recency is lag-compensated per host, like every other DB signal", () => {
    // A pushed remote's rows are minutes old even mid-burst. Without the
    // allowance its busiest session would show no running agents at all.
    const age = WORKING_WINDOW_MS + 60_000;
    expect(agentLiveState(T0 - age, null, 0, T0)).toBeNull();
    expect(agentLiveState(T0 - age, null, REMOTE_SIGNAL_LAG_MS, T0)).toBe("running");
    expect(agentLiveState(T0 - age, null, LOCAL_SIGNAL_LAG_MS, T0)).toBe("running");
  });

  test("a future-dated row past the skew bound is no evidence at all", () => {
    // Small negative ages are honest clock drift between machines; a host
    // running minutes ahead would otherwise pin every one of its agents running.
    expect(agentLiveState(T0 + 5_000, null, 0, T0)).toBe("running");
    expect(agentLiveState(T0 + MAX_SIGNAL_SKEW_MS + 1_000, null, 0, T0)).toBeNull();
    expect(agentLiveState(NaN, null, 0, T0)).toBeNull();
    // An unparseable finish instant is ignored, never read as "finished at NaN".
    expect(agentLiveState(T0 - 5_000, NaN, 0, T0)).toBe("running");
  });

  test("the query window covers the widest verdict either state can reach", () => {
    expect(agentWindowMs(0)).toBe(Math.max(WORKING_WINDOW_MS, AGENT_LINGER_MS));
    expect(agentWindowMs(REMOTE_SIGNAL_LAG_MS)).toBe(
      Math.max(WORKING_WINDOW_MS, AGENT_LINGER_MS) + REMOTE_SIGNAL_LAG_MS,
    );
    // Anything the window excludes could only ever have been dropped anyway.
    const oldest = T0 - agentWindowMs(REMOTE_SIGNAL_LAG_MS) - 1;
    expect(agentLiveState(oldest, null, REMOTE_SIGNAL_LAG_MS, T0)).toBeNull();
    expect(agentLiveState(oldest, oldest, REMOTE_SIGNAL_LAG_MS, T0)).toBeNull();
  });
});

describe("derived state across a mirror reload", () => {
  test("a restart resumes the state machine instead of resetting every clock", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-livestate-"));
    const path = join(dir, "heartbeats.json");
    try {
      const nowMs = Date.now();
      const a = new HeartbeatStore({ path, mirrorIntervalMs: 0 });
      const beat = parseHeartbeat(hb() as unknown)!;
      a.record(beat, { host: "macpro", via: "alias" }, nowMs);
      const rec = a.entries(nowMs)[0]!;
      const derived = liveState(null, beat, QUIET, nowMs);
      const working: LiveSessionState = { ...derived, state: "working", sinceMs: nowMs - 240_000 };
      a.setDerived(rec, working, nowMs);
      a.mirror(nowMs, true);

      // A deploy restarts the process; the store reloads from the mirror.
      const b = new HeartbeatStore({ path });
      const reloaded = b.entries(nowMs)[0]!;
      // Every field survives the round trip EXCEPT `proseRingSinceMs`, which is
      // re-dated to the load's own clock on purpose — it is a statement about
      // what THIS process has observed, and the ring it vouches for is not
      // restored at all. Asserted separately in the ring's own test below;
      // pinned to the mirrored value here so the rest can be compared whole.
      expect(reloaded.derived!.proseRingSinceMs).toBeGreaterThanOrEqual(nowMs);
      expect({ ...reloaded.derived!, proseRingSinceMs: working.proseRingSinceMs }).toEqual(working);
      // The whole-object comparison above is only a guard while the fields it
      // compares are non-empty at their defaults, so the two memory-only maps
      // are named: an `agentToolCount` that round-tripped would be a previous
      // process's observations drawn as this one's.
      expect(reloaded.derived!.agentToolCount).toEqual({});
      // ...so the very next beat is compared against real counters (rather than
      // reading idle for one beat) and "working 4m" keeps counting.
      const next = liveState(reloaded.derived, hb({ sessionCostUSD: 9 }) , QUIET, nowMs + 10_000);
      expect(next.state).toBe("working");
      expect(next.sinceMs).toBe(nowMs - 240_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the tool ring never reaches the FILE, and a reload re-dates its window", () => {
    // `mirror()` stringifies WHOLE records, so every field of LiveSessionState
    // is a field of heartbeats.json unless it is taken out on the way. This one
    // is: 64 numbers per session in a file rewritten on a timer and re-read by
    // every deploy, holding observations a new process cannot vouch for.
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-toolring-"));
    const path = join(dir, "heartbeats.json");
    try {
      const nowMs = Date.now();
      const a = new HeartbeatStore({ path, mirrorIntervalMs: 0 });
      const beat = parseHeartbeat(hb() as unknown)!;
      a.record(beat, { host: "macpro", via: "alias" }, nowMs);
      const rec = a.entries(nowMs)[0]!;
      // A FULL ring of distinctive instants, so a leak is findable in the bytes
      // rather than merely in a parsed field.
      const ring = Array.from({ length: 64 }, (_, i) => 1_777_000_000_000 + i);
      // ...and the PER-AGENT counter, stripped on the same trip and for a
      // stronger reason: an entry in that map IS the window it counts over, so a
      // restored one reports a previous process's observations as this one's.
      // Its count and its stamps are as distinctive as the ring's for the same
      // byte search.
      const AG = "a00000000000000ff";
      const agentToolCount = {
        [AG]: {
          n: 987_654,
          lastAtMs: 1_778_000_000_999,
          // The entry's own birth goes out with the rest of it — a restored
          // `bornMs` would vouch for a window this process never watched, which
          // is the same lie `proseRingSinceMs` is re-dated to avoid.
          bornMs: 1_778_000_000_111,
          ring: Array.from({ length: 8 }, (_, i) => 1_778_000_000_000 + i),
        },
      };
      a.setDerived(
        rec,
        {
          ...liveState(null, beat, QUIET, nowMs),
          toolRing: ring,
          agentToolCount,
          proseRingSinceMs: nowMs - 600_000,
        },
        nowMs,
      );
      a.mirror(nowMs, true);

      const bytes = readFileSync(path, "utf8");
      expect(bytes).not.toContain("toolRing");
      for (const at of ring) expect(bytes).not.toContain(String(at));
      expect(bytes).not.toContain("agentToolCount");
      expect(bytes).not.toContain("987654");
      expect(bytes).not.toContain("bornMs");
      expect(bytes).not.toContain(String(agentToolCount[AG]!.bornMs));
      expect(bytes).not.toContain(AG);
      for (const at of agentToolCount[AG]!.ring) expect(bytes).not.toContain(String(at));

      // On the way back: no ring, and the observation window re-dated to the
      // LOAD's clock. A restored `proseRingSinceMs` would vouch for a window
      // this process never watched, and the resulting `toolsSince: 0` on a busy
      // delegating session is the false idle-blocked reading the whole guard
      // exists to prevent.
      const b = new HeartbeatStore({ path });
      const reloaded = b.entries(Date.now())[0]!.derived!;
      expect(reloaded.toolRing).toEqual([]);
      // No entry means NO COUNT on the wire and no chip on the row — which is
      // the honesty rule the restart case exists to state. A restored 987654,
      // or a defaulted 0, would both be a number this process did not observe.
      expect(reloaded.agentToolCount).toEqual({});
      expect(reloaded.proseRingSinceMs).not.toBe(nowMs - 600_000);
      expect(reloaded.proseRingSinceMs).toBeGreaterThanOrEqual(nowMs);
      // ...so the sentence that predates the restart reads UNKNOWN, not zero —
      // and so does one written in the minutes right after it, since the window
      // only starts vouching a skew allowance in.
      expect(toolsSinceAnchor(reloaded, nowMs - 300_000, nowMs)).toBeNull();
      expect(toolsSinceAnchor(reloaded, nowMs + 10_000, nowMs + 10_000)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("agentToolsSinceAnchor", () => {
  // THE PER-AGENT HALF OF THE SENTENCE TOOLTIP (live-row v3 PR 4): how many of
  // ONE subagent's calls landed at or after the sentence it is drawn beside.
  // Same guards and the same null contract as the main loop's counter, over a
  // different ring — and the three properties below are the ones a caller
  // reading "12 calls since" is trusting.
  const nowMs = 1_800_000_000_000;
  const state = (over: Partial<LiveSessionState> = {}): LiveSessionState =>
    ({
      state: "working",
      sinceMs: nowMs,
      lastCounters: {},
      lastAdvancedAtMs: null,
      lastSignalAtMs: null,
      inTool: {},
      agentSeen: {},
      agentTool: {},
      agentToolCount: {},
      toolRing: [],
      turnStartMs: null,
      // Watching for an hour, which is what a dashboard that has not just been
      // restarted looks like.
      proseRingSinceMs: nowMs - 3_600_000,
      needsAttentionAtMs: null,
      attentionMessage: null,
      finishedHintUntilMs: null,
      ...over,
    }) as unknown as LiveSessionState;

  /**
   * One `agentToolCount` entry. `bornMs` defaults to an hour back — an entry
   * created while this process was already watching, which is the ordinary
   * case; the rebirth test below is the one that overrides it.
   */
  const entry = (ring: number[], bornMs = nowMs - 3_600_000): AgentToolCount => ({
    n: ring.length,
    lastAtMs: nowMs,
    bornMs,
    ring,
  });

  test("A FILTER, not an index: an out-of-order ring still counts correctly", () => {
    // THE RING IS APPEND-ORDERED BY ARRIVAL, NOT SORTED. Entries carry the
    // SENDER's `capturedAt` and the POSTs that deliver them are
    // fire-and-forget, so a straggler parks an OLD stamp at the END of the
    // array. Anything that assumed order — a binary search, or `findIndex` plus
    // `length - i` — would answer a confident wrong number on exactly the
    // delivery this dashboard sees every day.
    const anchor = nowMs - 60_000;
    // Two after, one long before, then a STRAGGLER from before the anchor
    // arriving last. Sorted-order arithmetic would say "3 since"; the truth is 2.
    const ring = [anchor + 1_000, anchor + 2_000, anchor - 100_000, anchor - 5_000];
    expect(agentToolsSinceAnchor(state(), entry(ring), anchor, nowMs)).toBe(2);
    // ...and the exact boundary is INCLUSIVE: a call stamped at the sentence's
    // own instant is a call made after it was written.
    expect(agentToolsSinceAnchor(state(), entry([anchor]), anchor, nowMs)).toBe(1);
  });

  test("NO ENTRY is unknown, and unknown is not zero", () => {
    // The commonest null on the panel: an unarmed host, an agent whose first
    // call has not landed, and every agent in the minutes after a restart — the
    // per-agent counter map is stripped from the disk mirror, so the ABSENCE of
    // an entry is what says "this process has not been watching".
    expect(agentToolsSinceAnchor(state(), undefined, nowMs - 60_000, nowMs)).toBeNull();
    // An entry that exists and is empty is a different statement, and it is a
    // real zero: the entry was created BY a call, so an empty ring means every
    // call it holds was evicted, not that none were seen.
    expect(agentToolsSinceAnchor(state(), entry([]), nowMs - 60_000, nowMs)).toBe(0);
  });

  test("COLD RING: a sentence older than the observation window is unknown", () => {
    // The restart case. `proseRingSinceMs` is re-dated on every mirror load, so
    // a sentence from before it cannot have had its aftermath watched — and a
    // `0` there is the false "idle-blocked" reading the guard exists to
    // prevent. The allowance is ADDED to the window's start, not subtracted:
    // these are two machines' clocks, so only a sentence a full skew INSIDE the
    // window is certainly covered.
    const cold = state({ proseRingSinceMs: nowMs - 1_000 });
    expect(agentToolsSinceAnchor(cold, entry([nowMs]), nowMs - 300_000, nowMs)).toBeNull();
    expect(agentToolsSinceAnchor(cold, entry([nowMs]), nowMs - 500, nowMs)).toBeNull();
    // Exactly a skew inside the window is the first anchor it will count.
    const warm = state({ proseRingSinceMs: nowMs - 600_000 });
    const anchor = nowMs - 600_000 + MAX_SIGNAL_SKEW_MS;
    expect(agentToolsSinceAnchor(warm, entry([anchor]), anchor, nowMs)).toBe(1);
  });

  test("FUTURE ANCHOR: a fast sender's sentence is unknown, never a permanent 0", () => {
    // Ring entries are clamped to `now + skew` on the way in and the sentence's
    // stamp is not clamped at all, so a machine running minutes ahead parks
    // every entry BELOW every sentence — a busy agent reading 0 forever. The
    // cold-ring test cannot catch it: a future sentence is trivially inside the
    // window.
    const ring = [nowMs, nowMs - 1_000, nowMs - 2_000];
    expect(agentToolsSinceAnchor(state(), entry(ring), nowMs + 300_000, nowMs)).toBeNull();
    // Inside the allowance it still counts — ordinary NTP drift must not cost a
    // reader the number.
    expect(agentToolsSinceAnchor(state(), entry(ring), nowMs - 5_000, nowMs)).toBe(3);
    // An unparseable stamp arrives here as NaN and is the same answer.
    expect(agentToolsSinceAnchor(state(), entry(ring), Number.NaN, nowMs)).toBeNull();
  });

  test("REBIRTH: an evicted-and-re-sighted agent is unknown, not a confident 1", () => {
    // THE UNDERCOUNT THE SESSION-LEVEL GUARD CANNOT SEE. `bumpAgentToolCount`
    // evicts at `MAX_AGENTS_SEEN`, so on a big fan-out an agent's entry can be
    // deleted and then RE-CREATED by its next call — with an empty ring, while
    // `proseRingSinceMs` still dates from process start an hour ago. The
    // sentence is trivially "inside the session's window", scores against the
    // one stamp the fresh ring holds, and the row reads "1 call since" for an
    // agent that made forty. A confident undercount is exactly the error this
    // counter exists not to make.
    const bornMs = nowMs - 5_000; // re-sighted five seconds ago
    const reborn = entry([nowMs - 4_000], bornMs);
    // The sentence is ten minutes old — from well before the eviction.
    expect(agentToolsSinceAnchor(state(), reborn, nowMs - 600_000, nowMs)).toBeNull();
    // And a sentence written INSIDE the reborn entry's own window still counts,
    // on the same skew allowance the session-level guard uses: the guard takes
    // the LATER of the two starts, it does not disable the counter.
    const old = entry([nowMs - 4_000], nowMs - 600_000);
    expect(agentToolsSinceAnchor(state(), old, nowMs - 300_000, nowMs)).toBe(1);
    // THE NORMAL PATH IS UNCHANGED: an entry born before the session's own
    // window start is governed by the session's, exactly as before.
    expect(agentToolsSinceAnchor(state(), entry([nowMs]), nowMs - 60_000, nowMs)).toBe(1);
  });

  test("SATURATION: a full ring of post-sentence calls returns the ring's own size", () => {
    // The ring holds `MAX_TOOL_RING` stamps and drops from the front, so an
    // agent that has made 200 calls since it last spoke returns exactly 64 —
    // every stamp is at or after the sentence. The number must therefore be
    // drawn as "64 or more" and never as an exact count; this pins the value the
    // renderer's cap test is made against.
    const anchor = nowMs - 60_000;
    const full = Array.from({ length: MAX_TOOL_RING }, (_, i) => anchor + i);
    expect(agentToolsSinceAnchor(state(), entry(full), anchor, nowMs)).toBe(MAX_TOOL_RING);
  });
});
