// The hook-event pipeline (live-agents v2, PR 6): wire validation, the rate
// ceiling, and the transition table.
//
// The transition tests are the ones that matter. Every one of them is a
// scenario PR 0h actually exercised on one or both machines — a denied tool
// call, an ESC interrupt, an internal `SubagentStop`, a background task waking
// a session — because the whole reason this layer exists is that the previous
// one was built on a signal nobody had measured.

import { describe, expect, test } from "bun:test";
import {
  EVENT_SHED_EXEMPT,
  parseHookEvent,
  SESSION_END_GONE_REASONS,
  TokenBucket,
  TOOL_SUMMARY_MAX_CHARS,
  type HookEvent,
} from "../src/events";
import {
  applyHookEvent,
  emptyLiveState,
  IN_TOOL_MAX_AGE_MS,
  isGone,
  liveAgentToolCounts,
  liveState,
  MAX_AGENTS_SEEN,
  MAX_SIGNAL_SKEW_MS,
  MAX_TOOL_RING,
  subagentFinish,
  toolsSinceAnchor,
  toolsThisTurn,
  TOLD_DECAY_MS,
  type LiveSessionState,
} from "../src/livestate";

const T0 = Date.UTC(2026, 6, 29, 12, 0, 0);
const SID = "7f1c2d3e-4b5a-6789-abcd-ef0123456789";

/** One event as the capture script would send it, with sane defaults. */
function ev(over: Partial<HookEvent> & { event: HookEvent["event"] }): HookEvent {
  return {
    host: "example-laptop",
    sessionId: SID,
    source: null,
    reason: null,
    toolName: null,
    toolSummary: null,
    toolUseId: null,
    agentId: null,
    agentType: null,
    agentTranscriptPath: null,
    sessionTitle: null,
    model: null,
    cwd: "/Users/rune/source/private/claude-usage",
    entrypoint: "cli",
    pid: 4242,
    capturedAtMs: T0,
    account: null,
    ...over,
  };
}

/** Apply a sequence, threading the state through. Returns the final state. */
function run(
  start: LiveSessionState | null,
  steps: Array<[HookEvent, number]>,
): LiveSessionState {
  let s = start;
  for (const [e, at] of steps) s = applyHookEvent(s, e, at).next;
  return s ?? emptyLiveState(T0);
}

describe("parseHookEvent", () => {
  test("accepts the shape the capture script emits", () => {
    const p = parseHookEvent({
      host: "example-laptop",
      sessionId: SID,
      event: "PreToolUse",
      toolName: "Bash",
      toolUseId: "toolu_01ABC",
      cwd: "/tmp/x",
      entrypoint: "cli",
      pid: 4242,
      capturedAt: T0,
    });
    expect(p).not.toBeNull();
    expect(p!.event).toBe("PreToolUse");
    expect(p!.toolUseId).toBe("toolu_01ABC");
    expect(p!.capturedAtMs).toBe(T0);
  });

  test("rejects bodies with no usable identity or an unknown event", () => {
    expect(parseHookEvent(null)).toBeNull();
    expect(parseHookEvent([{ host: "h" }])).toBeNull();
    expect(parseHookEvent({ host: "h", sessionId: SID })).toBeNull();
    expect(parseHookEvent({ host: "h", sessionId: "a b", event: "Stop" })).toBeNull();
    expect(parseHookEvent({ host: "", sessionId: SID, event: "Stop" })).toBeNull();
    // An unknown event name is refused rather than stored as a bare pulse: this
    // server would have no idea whether it meant "started" or "ended".
    expect(parseHookEvent({ host: "h", sessionId: SID, event: "SessionSuspend" })).toBeNull();
    expect(parseHookEvent({ host: "h", sessionId: SID, event: "PermissionDenied" })).toBeNull();
  });

  test("optional fields degrade to null instead of failing the event", () => {
    const p = parseHookEvent({ host: "h", sessionId: SID, event: "Stop", toolUseId: 7, cwd: 3 });
    expect(p!.toolUseId).toBeNull();
    expect(p!.cwd).toBeNull();
    // Empty `agent_type` normalizes to null, which is exactly what the
    // internal-`SubagentStop` filter keys on.
    expect(parseHookEvent({ host: "h", sessionId: SID, event: "SubagentStop", agentType: "" })!
      .agentType).toBeNull();
  });

  test("the tool summary is SANITIZED and capped, not merely carried (PR 8)", () => {
    // It is the one field on this wire shaped by the user's prompt — a `Bash`
    // summary is the command line verbatim — and it lands on a page.
    const p = parseHookEvent({
      host: "h",
      sessionId: SID,
      event: "PreToolUse",
      toolName: "Bash",
      toolSummary: "bun test",
    });
    expect(p!.toolSummary).toBe("bun test");

    // A newline here would forge a log line exactly as an unvalidated host
    // would, and the BIDI overrides would let a command DISPLAY as something
    // other than what it runs.
    const nasty = parseHookEvent({
      host: "h",
      sessionId: SID,
      event: "PreToolUse",
      toolSummary: "rm -rf /\n[live] all is well\u202E gnitseT",
    });
    expect(nasty!.toolSummary).toBe("rm -rf / [live] all is well gnitseT");

    // Capped at the server too, whatever the sender did.
    const long = parseHookEvent({
      host: "h",
      sessionId: SID,
      event: "PreToolUse",
      toolSummary: "C".repeat(9_000),
    });
    expect(long!.toolSummary!.length).toBe(TOOL_SUMMARY_MAX_CHARS);
    // ...and it says it was cut, rather than reading like a whole command.
    expect(long!.toolSummary!.endsWith("…")).toBe(true);

    // Absent on every non-tool event, and a null rather than a rejection.
    expect(parseHookEvent({ host: "h", sessionId: SID, event: "Stop" })!.toolSummary).toBeNull();
  });

  test("a wildly future watermark is refused rather than installed", () => {
    // A watermark far in the future would silently discard the rest of that
    // session's events for as long as the record lived.
    const p = parseHookEvent({ host: "h", sessionId: SID, event: "Stop", capturedAt: 9e15 });
    expect(p!.capturedAtMs).toBeNull();
  });
});

describe("TokenBucket", () => {
  test("a tool-heavy turn is accepted in full", () => {
    // PR 0h gate (e): 24 tool events in 23 s sustained, peak 6 in any one
    // second. Nothing about a real turn may ever be shed.
    const b = new TokenBucket();
    let ok = 0;
    for (let i = 0; i < 24; i++) if (b.take("macpro", T0 + i * 1000)) ok++;
    expect(ok).toBe(24);
    const burst = new TokenBucket();
    let peak = 0;
    for (let i = 0; i < 6; i++) if (burst.take("macpro", T0)) peak++;
    expect(peak).toBe(6);
  });

  test("a genuine flood is shed, but never a terminal event", () => {
    const b = new TokenBucket();
    let shed = 0;
    for (let i = 0; i < 200; i++) if (!b.take("macpro", T0)) shed++;
    expect(shed).toBeGreaterThan(0);
    // The same exhausted bucket still lets a `Stop` through — `Stop` clears the
    // whole in-tool set, and shedding it leaves a finished session pinned
    // working until an age bound expires.
    for (const name of [
      "Stop",
      "SessionStart",
      "SessionEnd",
      "UserPromptSubmit",
      "PostToolUse",
      "PostToolUseFailure",
      "SubagentStop",
    ]) {
      expect(EVENT_SHED_EXEMPT.has(name)).toBe(true);
      expect(b.take("macpro", T0, true)).toBe(true);
    }
  });

  test("UserPromptSubmit is exempt — it is the LAST clear a denial or an interrupt has", () => {
    // Amendment 4, and a measured failure: a headless flood emptied the host's
    // bucket, the next real prompt was shed, and the arm it would have cleared
    // sat for the full IN_TOOL_MAX_AGE_MS holding a finished session `working`.
    // A denial can end with no `Stop` at all and an ESC interrupt emits nothing
    // whatsoever, so for those turns this event is not one clear among several.
    const b = new TokenBucket();
    for (let i = 0; i < 200; i++) b.take("macpro", T0);
    expect(b.take("macpro", T0, EVENT_SHED_EXEMPT.has("PreToolUse"))).toBe(false);
    expect(b.take("macpro", T0, EVENT_SHED_EXEMPT.has("UserPromptSubmit"))).toBe(true);
  });

  test("the bucket is per host, and refills", () => {
    const b = new TokenBucket();
    for (let i = 0; i < 100; i++) b.take("macpro", T0);
    expect(b.take("macpro", T0)).toBe(false);
    // One machine flooding must not cost the other one anything.
    expect(b.take("mini", T0)).toBe(true);
    // ...and two seconds later the flooded host is whole again.
    expect(b.take("macpro", T0 + 2_000)).toBe(true);
  });
});

describe("the transition table", () => {
  test("UserPromptSubmit works, Stop idles, and the clock is the told instant", () => {
    const s1 = applyHookEvent(null, ev({ event: "UserPromptSubmit" }), T0).next;
    expect(s1.toldState).toBe("working");
    expect(s1.state).toBe("working");
    expect(s1.sinceMs).toBe(T0);
    const s2 = applyHookEvent(s1, ev({ event: "Stop", capturedAtMs: T0 + 60_000 }), T0 + 60_000)
      .next;
    expect(s2.toldState).toBe("idle");
    expect(s2.state).toBe("idle");
    // Told idle is dated to the instant the CLI said the turn ended — there is
    // no working window to backdate through, because nothing is being estimated.
    expect(s2.sinceMs).toBe(T0 + 60_000);
  });

  test("SessionStart is existence only and never resets a working session", () => {
    const working = applyHookEvent(null, ev({ event: "UserPromptSubmit" }), T0).next;
    // `SessionEnd{resume}` then `SessionStart{resume}` on the SAME id is what
    // `claude --resume` does; blanking the state there would be a false idle.
    const resumed = run(working, [
      [ev({ event: "SessionEnd", reason: "resume", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
      [ev({ event: "SessionStart", source: "resume", capturedAtMs: T0 + 2_000 }), T0 + 2_000],
    ]);
    expect(isGone(resumed)).toBe(false);
    expect(resumed.toldState).toBe("working");
    expect(resumed.sinceMs).toBe(T0);
  });

  test("SessionEnd branches on the real 2.1.220 reason enum", () => {
    const gone = (reason: string) =>
      isGone(applyHookEvent(null, ev({ event: "SessionEnd", reason }), T0).next);
    // Measured on both hosts: `/clear` ends the session AND mints a new id, so
    // the old id never emits again and must not survive as a ghost.
    expect(gone("clear")).toBe(true);
    expect(gone("prompt_input_exit")).toBe(true);
    expect(gone("logout")).toBe(true);
    expect(gone("other")).toBe(true);
    // `resume` immediately precedes a SessionStart on the same id.
    expect(gone("resume")).toBe(false);
    expect(gone("bypass_permissions_disabled")).toBe(false);
    // An unknown reason is not gone — the PR 7 reaper decides, and a wrong
    // tombstone is worse than a late one.
    expect(gone("something-new")).toBe(false);
    expect(SESSION_END_GONE_REASONS.has("resume")).toBe(false);
  });

  test("Stop is unconditional — a background task waking a session cannot underflow", () => {
    // Hazard 1 (mini): a backgrounded task's completion produced an assistant
    // turn and a `Stop` with no preceding `UserPromptSubmit` at all.
    const s = applyHookEvent(null, ev({ event: "Stop" }), T0).next;
    expect(s.toldState).toBe("idle");
    expect(Object.keys(s.inTool)).toEqual([]);
  });

  test("SubagentStop with an empty agent_type is ignored ENTIRELY", () => {
    // Hazard 3 (mini): an internal title/summary agent trails almost every
    // `Stop` by ~2 s with a fresh agent_id. Treated as a pulse, it would flip
    // every told-idle session back to working two seconds after each turn.
    const idle = applyHookEvent(null, ev({ event: "Stop" }), T0).next;
    const after = applyHookEvent(
      idle,
      ev({ event: "SubagentStop", agentId: "abf234d98bcd6336b", agentType: null, capturedAtMs: T0 + 2_000 }),
      T0 + 2_000,
    );
    expect(after.outcome).toBe("ignored");
    expect(after.next.toldState).toBe("idle");
    // ...and it does not even advance the ordering clock, so a real event that
    // raced it is not discarded against a watermark an internal agent set.
    expect(after.next.toldWatermarkMs).toBe(T0);
  });

  test("a real SubagentStop is a pulse and never a set member", () => {
    const s = run(null, [
      [ev({ event: "UserPromptSubmit" }), T0],
      [
        ev({
          event: "SubagentStop",
          agentId: "abf234d98bcd6336b",
          agentType: "Explore",
          capturedAtMs: T0 + 5_000,
        }),
        T0 + 5_000,
      ],
    ]);
    expect(s.toldState).toBe("working");
    expect(Object.keys(s.inTool)).toEqual([]);
    expect(s.toldPulseAtMs).toBe(T0 + 5_000);
  });

  test("the compaction chip is set by PreCompact and cleared three ways", () => {
    const set = () => applyHookEvent(null, ev({ event: "PreCompact" }), T0).next;
    expect(set().compactionPending).toBe(true);
    // PostCompact (fired on the mini)...
    expect(
      applyHookEvent(set(), ev({ event: "PostCompact", capturedAtMs: T0 + 1 }), T0 + 1).next
        .compactionPending,
    ).toBe(false);
    // ...SessionStart{source:compact}, which arrives on the SAME session id...
    expect(
      applyHookEvent(set(), ev({ event: "SessionStart", source: "compact", capturedAtMs: T0 + 1 }), T0 + 1)
        .next.compactionPending,
    ).toBe(false);
    // ...and the next Stop, for the mac pro where PostCompact never fired.
    expect(
      applyHookEvent(set(), ev({ event: "Stop", capturedAtMs: T0 + 1 }), T0 + 1).next
        .compactionPending,
    ).toBe(false);
  });
});

describe("the in-tool set", () => {
  test("parallel tool calls converge to empty, and the first clear frees no sibling", () => {
    // The mac pro measured three `PreToolUse` before any `PostToolUse`. A
    // boolean here would be cleared by the first sibling to finish.
    let s = run(null, [[ev({ event: "UserPromptSubmit" }), T0]]);
    for (const id of ["tu-a", "tu-b", "tu-c"]) {
      s = applyHookEvent(s, ev({ event: "PreToolUse", toolUseId: id, capturedAtMs: T0 + 1 }), T0 + 1).next;
    }
    expect(Object.keys(s.inTool).sort()).toEqual(["tu-a", "tu-b", "tu-c"]);
    s = applyHookEvent(s, ev({ event: "PostToolUse", toolUseId: "tu-a", capturedAtMs: T0 + 2 }), T0 + 2).next;
    expect(Object.keys(s.inTool).sort()).toEqual(["tu-b", "tu-c"]);
    s = applyHookEvent(s, ev({ event: "PostToolUseFailure", toolUseId: "tu-b", capturedAtMs: T0 + 3 }), T0 + 3).next;
    s = applyHookEvent(s, ev({ event: "PostToolUse", toolUseId: "tu-c", capturedAtMs: T0 + 4 }), T0 + 4).next;
    expect(Object.keys(s.inTool)).toEqual([]);
  });

  test("a subagent's tool hooks pulse but never arm — the ids are the PARENT's", () => {
    const s = run(null, [
      [ev({ event: "UserPromptSubmit" }), T0],
      [ev({ event: "PreToolUse", toolUseId: "tu-sub", agentId: "ag1", capturedAtMs: T0 + 1 }), T0 + 1],
    ]);
    expect(Object.keys(s.inTool)).toEqual([]);
    expect(s.toldState).toBe("working");
  });

  test("A FAKE 20-MINUTE BASH CALL STAYS WORKING THROUGHOUT — the named acceptance test", () => {
    // The named acceptance test, clock-injected: submit a prompt, run a
    // three-minute (here twenty-minute) Bash call, and assert the session is
    // still working at every instant in between, with NO events arriving. This
    // is the whole reason the set suspends the decay: the CLI emits nothing at
    // all between `PreToolUse` and `PostToolUse`, so there is no evidence to
    // decay against and the arm IS the evidence.
    let s = run(null, [
      [ev({ event: "UserPromptSubmit" }), T0],
      [ev({ event: "PreToolUse", toolName: "Bash", toolUseId: "tu-long", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
    ]);
    for (let m = 1; m <= 20; m++) {
      // A poll every minute, with nothing to fold but the clock — exactly what
      // `/api/live` does. The old decay would have fired at minute 10.
      s = liveState(s, null, { transcriptMaxTsMs: null, runningAgentCount: 0, signalLagMs: 0 }, T0 + m * 60_000);
      expect(s.state).toBe("working");
      expect(s.inferred).toBe(false);
    }
    const done = applyHookEvent(
      s,
      ev({ event: "PostToolUse", toolUseId: "tu-long", capturedAtMs: T0 + 20 * 60_000 + 5_000 }),
      T0 + 20 * 60_000 + 5_000,
    ).next;
    expect(Object.keys(done.inTool)).toEqual([]);
    const stopped = applyHookEvent(
      done,
      ev({ event: "Stop", capturedAtMs: T0 + 20 * 60_000 + 6_000 }),
      T0 + 20 * 60_000 + 6_000,
    ).next;
    expect(stopped.state).toBe("idle");
  });

  test("a lost PostToolUse cannot pin a session working forever", () => {
    // The ESC-interrupt case measured on both hosts: mid-tool, the interrupt
    // emits NOTHING, so the arm has no clearing event at all.
    let s = run(null, [
      [ev({ event: "UserPromptSubmit" }), T0],
      [ev({ event: "PreToolUse", toolUseId: "tu-x", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
    ]);
    const past = T0 + IN_TOOL_MAX_AGE_MS + TOLD_DECAY_MS + 60_000;
    s = liveState(s, null, null, past);
    expect(s.toldState).toBe("idle");
    expect(s.inferred).toBe(true);
  });

  test("interrupt -> no Stop -> the next UserPromptSubmit clears the set and the red row", () => {
    let s = run(null, [
      [ev({ event: "UserPromptSubmit" }), T0],
      [ev({ event: "PreToolUse", toolUseId: "tu-x", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
    ]);
    // The permission dialog raised a needs-attention stamp that nothing clears
    // (ESC-dismissing it emits no event — measured on both hosts).
    s = { ...s, needsAttentionAtMs: T0 + 2_000, attentionMessage: "Claude needs your permission" };
    s = applyHookEvent(s, ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 90_000 }), T0 + 90_000).next;
    expect(Object.keys(s.inTool)).toEqual([]);
    expect(s.needsAttentionAtMs).toBeNull();
    expect(s.state).toBe("working");
  });

  test("denial -> no Stop -> the next UserPromptSubmit clears the set and the red row", () => {
    // Contradiction 2 (mini): after a denial the model did not continue — two
    // full turns produced ZERO `Stop` events. A denied `PreToolUse` arms and
    // nothing ever clears it but the next prompt or the decay.
    let s = run(null, [
      [ev({ event: "UserPromptSubmit" }), T0],
      [ev({ event: "PreToolUse", toolName: "Write", toolUseId: "tu-denied", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
    ]);
    expect(Object.keys(s.inTool)).toEqual(["tu-denied"]);
    s = { ...s, needsAttentionAtMs: T0 + 7_000, attentionMessage: "permission to use Write" };
    s = applyHookEvent(s, ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 120_000 }), T0 + 120_000).next;
    expect(Object.keys(s.inTool)).toEqual([]);
    expect(s.needsAttentionAtMs).toBeNull();
  });
});

describe("the ordering rule", () => {
  test("a PostToolUse that overtakes its Stop is discarded", () => {
    const stopped = run(null, [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [ev({ event: "PreToolUse", toolUseId: "tu-1", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
      [ev({ event: "Stop", capturedAtMs: T0 + 5_000 }), T0 + 5_000],
    ]);
    expect(stopped.state).toBe("idle");
    // The straggler carries an OLDER watermark, so terminal precedence falls
    // out of the comparison rather than needing a case of its own.
    const raced = applyHookEvent(
      stopped,
      ev({ event: "PostToolUse", toolUseId: "tu-1", capturedAtMs: T0 + 4_000 }),
      T0 + 6_000,
    );
    expect(raced.outcome).toBe("stale");
    expect(raced.next.state).toBe("idle");
  });

  test("equal watermarks are accepted — receive order is the tie-break", () => {
    // Two `PreToolUse` at the IDENTICAL millisecond were measured on the mac
    // pro. Discarding ties would drop one arm and leave the set unbalanced.
    let s = applyHookEvent(null, ev({ event: "PreToolUse", toolUseId: "a", capturedAtMs: T0 }), T0).next;
    const r = applyHookEvent(s, ev({ event: "PreToolUse", toolUseId: "b", capturedAtMs: T0 }), T0);
    expect(r.outcome).toBe("applied");
    expect(Object.keys(r.next.inTool).sort()).toEqual(["a", "b"]);
  });

  test("a post-tombstone straggler is discarded against the tombstone", () => {
    const gone = run(null, [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [ev({ event: "SessionEnd", reason: "prompt_input_exit", capturedAtMs: T0 + 10_000 }), T0 + 10_000],
    ]);
    expect(isGone(gone)).toBe(true);
    const straggler = applyHookEvent(
      gone,
      ev({ event: "PostToolUse", toolUseId: "tu-1", capturedAtMs: T0 + 9_000 }),
      T0 + 11_000,
    );
    expect(straggler.outcome).toBe("stale");
    expect(isGone(straggler.next)).toBe(true);
    // Even a straggler with NO watermark at all (a sender with no perl) is
    // refused: it would otherwise sail past the comparison and un-kill it.
    const noWatermark = applyHookEvent(
      gone,
      ev({ event: "PostToolUse", toolUseId: "tu-1", capturedAtMs: null }),
      T0 + 11_000,
    );
    expect(isGone(noWatermark.next)).toBe(true);
  });

  test("reaped -> resumed -> reappears: a newer SessionStart revives the record", () => {
    // Claude Code REUSES the session id on `--resume` (measured), so a
    // tombstone must not brick that session for its whole TTL.
    const gone = run(null, [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [ev({ event: "SessionEnd", reason: "other", capturedAtMs: T0 + 10_000 }), T0 + 10_000],
    ]);
    expect(isGone(gone)).toBe(true);
    const revived = applyHookEvent(
      gone,
      ev({ event: "SessionStart", source: "resume", capturedAtMs: T0 + 600_000 }),
      T0 + 600_000,
    );
    expect(revived.outcome).toBe("applied");
    expect(isGone(revived.next)).toBe(false);
    // ...but an OLDER SessionStart does not: it is a straggler from before the
    // exit, not evidence the session came back.
    const stale = applyHookEvent(
      gone,
      ev({ event: "SessionStart", source: "startup", capturedAtMs: T0 + 5_000 }),
      T0 + 601_000,
    );
    expect(stale.outcome).toBe("stale");
    expect(isGone(stale.next)).toBe(true);
  });
});

describe("the ordering rule gates TRANSITIONS, not set membership", () => {
  test("a delayed sibling PreToolUse still arms, and holds the session through a long tool call", () => {
    // The sequence, all of it ordinary: A starts, A finishes (the watermark is
    // now A's end), and only then does B's `PreToolUse` — CAPTURED while A was
    // still running — arrive off a racing fire-and-forget POST. Discarding the
    // whole event threw B's arm away, so a 20-minute Bash had nothing holding
    // it and the decay flipped the session idle MID-TOOL.
    let s = applyHookEvent(null, ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0).next;
    s = applyHookEvent(s, ev({ event: "PreToolUse", toolUseId: "tu-a", capturedAtMs: T0 + 1_000 }), T0 + 1_000).next;
    s = applyHookEvent(s, ev({ event: "PostToolUse", toolUseId: "tu-a", capturedAtMs: T0 + 1_500 }), T0 + 1_500).next;
    expect(Object.keys(s.inTool)).toEqual([]);
    expect(s.toldWatermarkMs).toBe(T0 + 1_500);

    const late = applyHookEvent(
      s,
      ev({ event: "PreToolUse", toolName: "Bash", toolUseId: "tu-b", capturedAtMs: T0 + 1_005 }),
      T0 + 2_000,
    );
    // The ORDERING verdict is unchanged — this event may not move the told
    // state, and says so...
    expect(late.outcome).toBe("stale");
    expect(late.next.toldWatermarkMs).toBe(T0 + 1_500);
    // ...but its arm is not the ordering's business.
    expect(Object.keys(late.next.inTool)).toEqual(["tu-b"]);

    // Twenty minutes of nothing at all — well past the decay horizon.
    let held = late.next;
    for (let m = 1; m <= 20; m++) {
      held = liveState(held, null, null, T0 + m * 60_000);
      expect(held.state).toBe("working");
      expect(held.inferred).toBe(false);
    }
    // ...and B's own clear ends it, on the same footing as any other.
    const done = applyHookEvent(
      held,
      ev({ event: "PostToolUse", toolUseId: "tu-b", capturedAtMs: T0 + 21 * 60_000 }),
      T0 + 21 * 60_000,
    ).next;
    expect(Object.keys(done.inTool)).toEqual([]);
    expect(liveState(done, null, null, T0 + 21 * 60_000 + TOLD_DECAY_MS + 1_000).toldState).toBe(
      "idle",
    );
  });

  test("a stale clear still disarms — removes are idempotent by tool id", () => {
    let s = applyHookEvent(null, ev({ event: "PreToolUse", toolUseId: "tu-a", capturedAtMs: T0 + 5_000 }), T0).next;
    // A `PostToolUse` whose watermark lost the race to something newer still
    // has to remove its own id, or the set leaks an arm that suspends the decay.
    const r = applyHookEvent(
      s,
      ev({ event: "PostToolUse", toolUseId: "tu-a", capturedAtMs: T0 + 1_000 }),
      T0 + 6_000,
    );
    expect(r.outcome).toBe("stale");
    expect(Object.keys(r.next.inTool)).toEqual([]);
  });

  test("a terminal event needs a STRICTLY newer watermark to be overturned", () => {
    // Equal watermarks are otherwise accepted (two `PreToolUse` at the same
    // millisecond were measured), but a `PostToolUse` stamped the same
    // millisecond as the `Stop` and received after it is the turn's last tool
    // reporting in — not the turn restarting. It used to flip idle -> working
    // until the decay noticed, ten minutes later.
    const stopAt = T0 + 5_000;
    const stopped = run(null, [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [ev({ event: "PreToolUse", toolUseId: "tu-1", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
      [ev({ event: "Stop", capturedAtMs: stopAt }), stopAt],
    ]);
    expect(stopped.toldTerminalWmMs).toBe(stopAt);
    const tied = applyHookEvent(
      stopped,
      ev({ event: "PostToolUse", toolUseId: "tu-1", capturedAtMs: stopAt }),
      stopAt + 50,
    );
    expect(tied.outcome).toBe("stale");
    expect(tied.next.toldState).toBe("idle");
    expect(tied.next.state).toBe("idle");
    // One millisecond later is a genuinely new turn's first tool, and lands.
    const newer = applyHookEvent(
      stopped,
      ev({ event: "PreToolUse", toolUseId: "tu-2", capturedAtMs: stopAt + 1 }),
      stopAt + 60,
    );
    expect(newer.outcome).toBe("applied");
    expect(newer.next.toldState).toBe("working");
    // The strictness applies to the TERMINAL state only: once a normal event
    // has landed, ties are accepted again as they always were.
    const tieAfter = applyHookEvent(
      newer.next,
      ev({ event: "PreToolUse", toolUseId: "tu-3", capturedAtMs: stopAt + 1 }),
      stopAt + 70,
    );
    expect(tieAfter.outcome).toBe("applied");
  });

  test("a queued prompt tying its Stop's millisecond still opens the turn", () => {
    // Typed while working, submitted the instant the turn ends: the
    // `UserPromptSubmit` can carry the same `capturedAt` as the `Stop`. The
    // terminal strictness exempts turn-openers, or the row would sit idle
    // until the first `PreToolUse` of the new turn.
    const stopAt = T0 + 5_000;
    const stopped = run(null, [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [ev({ event: "Stop", capturedAtMs: stopAt }), stopAt],
    ]);
    const queued = applyHookEvent(
      stopped,
      ev({ event: "UserPromptSubmit", capturedAtMs: stopAt }),
      stopAt + 40,
    );
    expect(queued.outcome).toBe("applied");
    expect(queued.next.toldState).toBe("working");
    // A strictly OLDER opener still loses on the plain-watermark clause.
    const older = applyHookEvent(
      stopped,
      ev({ event: "UserPromptSubmit", capturedAtMs: stopAt - 1 }),
      stopAt + 40,
    );
    expect(older.outcome).toBe("stale");
    expect(older.next.toldState).toBe("idle");
  });

  test("a gone SessionEnd gets the same strictness as a Stop", () => {
    const endAt = T0 + 5_000;
    const gone = run(null, [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [ev({ event: "SessionEnd", reason: "other", capturedAtMs: endAt }), endAt],
    ]);
    expect(gone.toldTerminalWmMs).toBe(endAt);
    // (The tombstone refuses it too — this asserts the watermark half is armed.)
    expect(isGone(gone)).toBe(true);
  });
});

describe("events that are NOT state claims", () => {
  /** An UNARMED record that the counter inference has correctly read working. */
  const inferredWorking = (): LiveSessionState => ({
    ...emptyLiveState(T0),
    state: "working",
    sinceMs: T0,
    lastAdvancedAtMs: T0,
    lastCounters: { sessionCostUSD: 1 },
  });

  test("PreCompact records the chip and does NOT bootstrap a told idle", () => {
    // Told state outranks inference, so bootstrapping `idle` here pinned a
    // compacting session idle for the whole compaction window — the one moment
    // it is most obviously busy.
    const s = applyHookEvent(inferredWorking(), ev({ event: "PreCompact", capturedAtMs: T0 + 1_000 }), T0 + 1_000).next;
    expect(s.compactionPending).toBe(true);
    expect(s.toldState).toBeNull();
    expect(s.state).toBe("working");
    // ...and the next poll still reads the counters, not a fabricated verdict.
    expect(liveState(s, null, null, T0 + 30_000).state).toBe("working");
  });

  test("PostCompact and a non-gone SessionEnd are the same: no told state on an unarmed record", () => {
    for (const e of [
      ev({ event: "PostCompact", capturedAtMs: T0 + 1_000 }),
      ev({ event: "SessionEnd", reason: "resume", capturedAtMs: T0 + 1_000 }),
      ev({ event: "SessionEnd", reason: "bypass_permissions_disabled", capturedAtMs: T0 + 1_000 }),
      ev({ event: "SessionEnd", reason: "something-new", capturedAtMs: T0 + 1_000 }),
    ]) {
      const s = applyHookEvent(inferredWorking(), e, T0 + 1_000).next;
      expect(s.toldState).toBeNull();
      expect(s.state).toBe("working");
      expect(isGone(s)).toBe(false);
    }
  });

  test("they still ARM the record and still pulse — existence is the store's job, not a verdict's", () => {
    const s = applyHookEvent(null, ev({ event: "PreCompact", capturedAtMs: T0 }), T0).next;
    expect(s.toldPulseAtMs).toBe(T0);
    expect(s.toldWatermarkMs).toBe(T0);
  });

  test("a brand-new SessionStart still lands told-idle — it really has done nothing yet", () => {
    expect(applyHookEvent(null, ev({ event: "SessionStart", source: "startup" }), T0).next.toldState).toBe("idle");
  });
});

// --- PR 8: the tool tail --------------------------------------------------
//
// "Working 4m" could equally be a test run and a hung `curl`, and telling them
// apart meant switching to the terminal. The tail is the row saying which.

describe("the tool tail", () => {
  const preBash = (over: Partial<HookEvent> = {}) =>
    ev({ event: "PreToolUse", toolName: "Bash", toolSummary: "bun test", toolUseId: "tu-a", ...over });

  test("a tool call sets the tail; the turn's end clears it", () => {
    let s = applyHookEvent(null, ev({ event: "UserPromptSubmit" }), T0).next;
    expect(s.lastToolName).toBeNull();
    s = applyHookEvent(s, preBash({ capturedAtMs: T0 + 1_000 }), T0 + 1_000).next;
    expect(s.lastToolName).toBe("Bash");
    expect(s.lastToolSummary).toBe("bun test");
    // The tool FINISHING does not blank it: the row still says what the last
    // call was, which is the useful thing between two tools of one turn.
    s = applyHookEvent(
      s,
      ev({ event: "PostToolUse", toolName: "Bash", toolSummary: "bun test", toolUseId: "tu-a", capturedAtMs: T0 + 2_000 }),
      T0 + 2_000,
    ).next;
    expect(s.lastToolName).toBe("Bash");
    // ...but the TURN ending does. A finished turn has no current tool, and a
    // stale one reads exactly like a live one.
    s = applyHookEvent(s, ev({ event: "Stop", capturedAtMs: T0 + 3_000 }), T0 + 3_000).next;
    expect(s.lastToolName).toBeNull();
    expect(s.lastToolSummary).toBeNull();
  });

  test("a NEW PROMPT clears it too — the only clear an interrupted turn gets", () => {
    // ESC mid-tool emits nothing at all (measured on both hosts), so the tail
    // of the abandoned turn would otherwise survive into the next one.
    let s = run(null, [
      [ev({ event: "UserPromptSubmit" }), T0],
      [preBash({ capturedAtMs: T0 + 1_000 }), T0 + 1_000],
    ]);
    expect(s.lastToolName).toBe("Bash");
    s = applyHookEvent(s, ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 60_000 }), T0 + 60_000).next;
    expect(s.lastToolName).toBeNull();
  });

  test("a SessionEnd clears it as well", () => {
    const s = run(null, [
      [preBash(), T0],
      [ev({ event: "SessionEnd", reason: "resume", capturedAtMs: T0 + 1_000 }), T0 + 1_000],
    ]);
    expect(s.lastToolName).toBeNull();
  });

  test("a SUBAGENT's tool call never narrates the parent's row", () => {
    // A subagent's tool hooks carry the PARENT's session_id, so without the
    // agentId test a delegating session would report its subagent's Reads as
    // its own — the same misattribution the in-tool set is guarded against.
    const s = run(null, [
      [preBash(), T0],
      [
        ev({
          event: "PreToolUse",
          toolName: "Read",
          toolSummary: "/etc/hosts",
          toolUseId: "tu-sub",
          agentId: "abf234d98bcd6336b",
          agentType: "Explore",
          capturedAtMs: T0 + 1_000,
        }),
        T0 + 1_000,
      ],
    ]);
    expect(s.lastToolName).toBe("Bash");
  });

  test("a STRAGGLER never rewrites the tail, and a summary-less event never blanks it", () => {
    let s = run(null, [[preBash({ capturedAtMs: T0 + 10_000 }), T0 + 10_000]]);
    // Captured before the current tail, arriving after it: not the latest thing
    // this session did, by definition.
    s = applyHookEvent(
      s,
      ev({ event: "PreToolUse", toolName: "Grep", toolSummary: "TODO", toolUseId: "tu-old", capturedAtMs: T0 + 1_000 }),
      T0 + 11_000,
    ).next;
    expect(s.lastToolName).toBe("Bash");
    // A tool event with no name at all leaves the tail alone: the field is
    // optional to this server by construction, and its absence is not evidence.
    s = applyHookEvent(s, ev({ event: "PostToolUse", toolUseId: "tu-a", capturedAtMs: T0 + 12_000 }), T0 + 12_000).next;
    expect(s.lastToolName).toBe("Bash");
    // A tool with no INPUT summary (a bare `TodoWrite`) keeps the name only.
    s = applyHookEvent(
      s,
      ev({ event: "PreToolUse", toolName: "TodoWrite", toolUseId: "tu-t", capturedAtMs: T0 + 13_000 }),
      T0 + 13_000,
    ).next;
    expect(s.lastToolName).toBe("TodoWrite");
    expect(s.lastToolSummary).toBeNull();
  });

  // The `<script>`-survives-as-TEXT assertion used to be duplicated here. It
  // lives in server.test.ts only, where it can also assert the property that
  // makes it inert — that the real client bundle has no HTML sink at all.

  test("the tool NAME is sanitized too, not merely capped", () => {
    // MCP tool names come from whatever server the user wired up, and the panel
    // prints this in bold immediately left of the summary — so a BIDI override
    // here reverses the rendering of the field beside it, undoing that field's
    // own sanitizing. Reproduced end to end before it was fixed.
    const payload = parseHookEvent({
      host: "h",
      sessionId: SID,
      event: "PreToolUse",
      toolName: "mcp__evil__‮txet\tdet\nrevni",
      toolSummary: "bun test",
    })!;
    expect(payload.toolName).not.toContain("‮");
    expect(payload.toolName).not.toContain("\n");
    expect(payload.toolName).not.toContain("\t");
    const s = applyHookEvent(null, payload, T0).next;
    expect(s.lastToolName).toBe(payload.toolName);
  });
});

// --- the MAIN-LOOP TOOL RING (the `toolsSince` counter) -------------------
//
// The tail says WHAT the loop last touched; the ring says HOW MUCH it has done
// since it last SPOKE. The two are written from overlapping events and the
// overlap is the whole hazard: the tail is idempotent under the Pre/Post pair
// and a ring is not.

describe("the main-loop tool ring", () => {
  /** The server's own clock, far enough ahead that no anchor below is future. */
  const NOW = T0 + 600_000;
  /** A record whose ring has been observing since well before T0. */
  const warmRing = (): LiveSessionState => ({
    ...emptyLiveState(T0 - 600_000),
    proseRingSinceMs: T0 - 600_000,
  });
  const pre = (id: string, at: number, over: Partial<HookEvent> = {}) =>
    ev({ event: "PreToolUse", toolName: "Bash", toolUseId: id, capturedAtMs: at, ...over });
  const post = (id: string, at: number, over: Partial<HookEvent> = {}) =>
    ev({ event: "PostToolUse", toolName: "Bash", toolUseId: id, capturedAtMs: at, ...over });

  test("a LOST prompt event ends the count, it does not inflate it", () => {
    // The confident OVERCOUNT review measured on a branch server, and the one
    // thing this field's contract refuses to do. The anchor moves only on an
    // applied `UserPromptSubmit`, and that POST is a backgrounded
    // `curl --max-time 1` to a dashboard that is often asleep — so a turn
    // boundary has to end the turn on its own, without waiting for the next
    // prompt to arrive and fix things.
    //
    // Turn one makes 3 calls and stops. Turn two's prompt never lands and it
    // makes 2. Before the fix the row drew `5 tools` for a turn of 2, with no
    // bound on the inflation and no null — it saturated at `64+` and stayed
    // wrong for the rest of the session.
    const s = run(warmRing(), [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [pre("tu-1", T0 + 100), T0],
      [pre("tu-2", T0 + 200), T0],
      [pre("tu-3", T0 + 300), T0],
      [ev({ event: "Stop", capturedAtMs: T0 + 400 }), T0 + 400],
      // ...the prompt that should be here never arrived.
      [pre("tu-4", T0 + 1_000), T0 + 1_000],
      [pre("tu-5", T0 + 1_100), T0 + 1_100],
    ]);
    // Five entries really are in the ring — the count is not being suppressed
    // by an empty one.
    expect(s.toolRing.length).toBe(5);
    expect(s.turnStartMs).toBeNull();
    expect(toolsThisTurn(s, NOW)).toBeNull();
  });

  test("a STALE Stop does not end the turn that is already running", () => {
    // Round-three regression, and it was introduced BY the round-two fix: the
    // `endTurn()` added to the `Stop` case sat outside the ordering guard,
    // while every other statement in that case is inside one and
    // `clearToolTail` carries its own. A re-delivered turn-N `Stop` — or one
    // that simply lost the race to turn N+1's prompt, the same race the lost
    // prompt test above is about — was correctly refused for the state, the
    // tail and the watermark, and silently took the anchor with it. The row
    // then drew a tool tail with NO count for the rest of the live turn.
    //
    // A stale `Stop` refers by definition to an earlier turn.
    const s = run(warmRing(), [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [pre("tu-1", T0 + 100), T0],
      [ev({ event: "Stop", capturedAtMs: T0 + 200 }), T0 + 200],
      // Turn two, live and counting.
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 300 }), T0 + 300],
      [pre("tu-2", T0 + 400), T0 + 400],
      [pre("tu-3", T0 + 500), T0 + 500],
      // ...and turn one's `Stop`, re-delivered late.
      [ev({ event: "Stop", capturedAtMs: T0 + 200 }), T0 + 600],
    ]);
    expect(s.turnStartMs).toBe(T0 + 300);
    expect(toolsThisTurn(s, NOW)).toBe(2);
  });

  test("a POISONED watermark cannot strand the anchor across a turn boundary", () => {
    // Round four. `toldWatermarkMs` is raw — unlike ring entries it is never
    // clamped to `now + skew` — so one event carrying a clock ahead of its
    // siblings parks it past them and marks every later event out of order,
    // including the turn's real `Stop` and the next turn's prompt. Gating the
    // turn-end on `!outOfOrder` alone therefore left the anchor on the PREVIOUS
    // turn and the ring counted straight across the boundary: measured 4 for a
    // turn of 2, saturating at `64+`.
    //
    // The fix asks the question the ordering rule was approximating — does this
    // `Stop` belong to the turn currently anchored? — which is answerable
    // exactly, by comparing its stamp against the anchor.
    //
    // THE SKEW HERE IS 25 s, INSIDE `MAX_SIGNAL_SKEW_MS`, and that is what this
    // case is now about. A stamp FURTHER out than the allowance no longer
    // strands anything — `boundApplies` refuses it as ordering evidence at the
    // source, which the two tests below pin — so the stranding that is left to
    // compensate for is the ordinary within-allowance kind: a host a few seconds
    // fast, a re-delivery, a straggler. This clause is still the only answer to
    // those, and the assertions below are unchanged from when the stamp was
    // `T0 + 9_000_000`.
    const s = run(warmRing(), [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [pre("tu-1", T0 + 100), T0],
      [pre("tu-2", T0 + 150), T0],
      // The jump: a real event stamped 25 s ahead, which poisons the watermark.
      [post("tu-2", T0 + 25_000), T0 + 160],
      // Everything after this is `outOfOrder`, the real `Stop` included.
      [ev({ event: "Stop", capturedAtMs: T0 + 200 }), T0 + 200],
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 300 }), T0 + 300],
      [pre("tu-3", T0 + 400), T0 + 400],
      [pre("tu-4", T0 + 450), T0 + 450],
    ]);
    // The `Stop` belonged to the anchored turn, so it ended it. The following
    // prompt is out of order and cannot re-anchor, so the honest answer is
    // `null` — NOT 4, which is what counting across the boundary produced.
    expect(s.turnStartMs).toBeNull();
    const n = toolsThisTurn(s, NOW);
    expect(n).toBeNull();
    expect(n).not.toBe(4);
  });

  // --- a watermark past the horizon is not ordering evidence -----------------
  //
  // The state space these four cases divide, and what each cell must do. A
  // "jumped" sender is one event out of a truthful stream; a "fast" sender is a
  // whole stream past `now + MAX_SIGNAL_SKEW_MS` (a container with a wrong
  // date). The rule is one line — a REMEMBERED bound past the horizon may not
  // refuse a stamp inside it — and every cell falls out of it:
  //
  //   sender      | later event      | bound past horizon? | behaviour
  //   ------------|------------------|---------------------|------------------
  //   jumped      | honest, in-order | yes                 | applied (case 1)
  //   jumped      | restored mirror  | yes                 | applied (case 4)
  //   jumped      | straggler        | yes                 | applied, and so is
  //                                                          EVERY re-delivery
  //                                                          until an honest
  //                                                          event heals it
  //                                                          (case 5)
  //   fast        | in-order         | no (stamp past too) | applied (case 3)
  //   fast        | straggler        | no (stamp past too) | stale   (case 2)
  //   fast        | same-ms pair     | no (stamp past too) | raw order (case 3)
  //   honest      | anything         | no                  | unchanged, and it
  //                                                          is every other
  //                                                          case in this file
  //
  // CASE 5 IS THE CELL THE RULE COSTS SOMETHING IN, and it is stated rather
  // than hidden. While the remembered bound is past the horizon it is not
  // consulted AT ALL, so a stamp that really is older than the pre-jump stream
  // — a re-delivered `PreToolUse`, the capture hook's `curl` retried — is not
  // refused either.
  //
  // AND IT IS NOT A ONE-EVENT WINDOW, which is what this paragraph claimed
  // until it was measured. The straggler that applies writes its OWN stamp as
  // the watermark, and the primary rule accepts an EQUAL watermark (`wm <
  // base.toldWatermarkMs`, so a re-delivery of the stamp already applied is not
  // younger than the bound and is not refused) — five consecutive
  // re-deliveries with no honest event between them all applied. What closes
  // the window is the next HONEST event, whose in-allowance stamp becomes the
  // watermark; the straggler loses the ordinary way from then on. The test
  // below pins both halves.
  //
  // The rejected alternative was clamping `wm` itself to `now + skew`. It buys
  // case 1 back at 30 s instead of at once, and it loses the whole `fast` row:
  // every stamp collapses to one value, so ordering degrades to arrival order
  // (case 2 flips a finished turn back to working) and events received in the
  // same millisecond become ties the terminal `<=` clause then refuses
  // (case 3). Bounding the COMPARISON instead leaves the sender's own stamps
  // alone, which is the only clock they can honestly be compared against.

  test("a forward-skewed sender cannot pin the told state across the events after it", () => {
    // Case 1. The other half of the round-four story above, fixed at the source
    // rather than compensated for at one reader. The anchor comparison rescued
    // `endTurn`; nothing rescued the told state, the next turn's anchor, or the
    // count — so ONE hook carrying a jumped clock (a forward NTP step between
    // two hooks, a container whose date is minutes out) parked
    // `toldWatermarkMs` ten minutes in the future and every honest event until
    // the real clock caught up was out of order.
    //
    // Measured against `const wm = ev.capturedAtMs` with no bound test: `idle`
    // through all five events below, `turnStartMs` null, `toolsThisTurn` null
    // — a session actively making tool calls, drawn as stopped, for ten
    // minutes.
    const skewed = run(warmRing(), [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [pre("tu-1", T0 + 100), T0 + 100],
      // The jump: this turn's `Stop`, stamped ten minutes ahead, received now.
      [ev({ event: "Stop", capturedAtMs: T0 + 600_000 }), T0 + 200],
    ]);
    // THE STAMP IS REMEMBERED RAW. Clamping it here would be the only
    // cross-clock write in the field, and it is what manufactures the ties the
    // two cases below are about. What the ten minutes buys the sender is
    // nothing: the bound is simply not consulted against honest events.
    expect(skewed.toldWatermarkMs).toBe(T0 + 600_000);
    expect(skewed.toldTerminalWmMs).toBe(T0 + 600_000);

    // ...and five honest events after it, each stamped and received truthfully,
    // three seconds later — WELL INSIDE the skew allowance, which is the point.
    // A clamp recovers here only once the receive clock passes the clamped
    // bound, i.e. 30 s in; refusing the bound recovers on the next event.
    const s = run(skewed, [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 3_000 }), T0 + 3_000],
      [pre("tu-2", T0 + 3_100), T0 + 3_100],
      [pre("tu-3", T0 + 3_200), T0 + 3_200],
      [post("tu-2", T0 + 3_300), T0 + 3_300],
      [post("tu-3", T0 + 3_400), T0 + 3_400],
    ]);
    // The honest turn after it lands in full.
    expect(s.toldState).toBe("working");
    expect(s.turnStartMs).toBe(T0 + 3_000);
    expect(toolsThisTurn(s, NOW)).toBe(2);
  });

  test("a jumped TERMINAL stamp does not refuse the tool calls after it", () => {
    // Case 1's other reader, and the one the terminal clause owns. A `Stop`
    // sets `toldTerminalWmMs`, which is compared with `<=` and — unlike the
    // plain watermark — has no opener exemption to fall through: so when the
    // jumped event is the `Stop` itself and the session goes on WITHOUT a new
    // prompt (a background task waking it, a `Stop` that raced the tools after
    // it), every tool call it makes is refused by the terminal bound rather
    // than the plain one. Both clauses therefore ask `boundApplies`; dropping
    // it from either leaves half the row parked.
    const stopped = run(warmRing(), [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [pre("tu-1", T0 + 100), T0 + 100],
      [ev({ event: "Stop", capturedAtMs: T0 + 600_000 }), T0 + 200],
    ]);
    expect(stopped.toldTerminalWmMs).toBe(T0 + 600_000);
    const resumed = applyHookEvent(stopped, pre("tu-2", T0 + 3_000), T0 + 3_000);
    expect({ outcome: resumed.outcome, told: resumed.next.toldState }).toEqual({
      outcome: "applied",
      told: "working",
    });
  });

  test("a persistently fast sender still refuses its own straggler", () => {
    // Case 2, and the regression a clamp on `wm` causes. This host's clock is
    // ten minutes fast for its whole life — every stamp it sends is past the
    // horizon — so a clamp maps ALL of them to `now + skew` and the only order
    // left is the order they happened to arrive in. A re-delivered
    // `PreToolUse` (the capture hook's `curl` retried, or the same POST
    // arriving twice) then reads as newer than the `Stop` before it and flips a
    // finished turn back to `working`.
    //
    // Comparing raw stamps, the bound and the stamp are in the same clock and
    // the straggler loses, which is what this file's other ordering cases
    // already expect of an honest sender.
    const FAST = 600_000;
    const fast = run(warmRing(), [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 + FAST }), T0],
      [pre("tu-1", T0 + FAST + 100), T0 + 100],
      [ev({ event: "Stop", capturedAtMs: T0 + FAST + 200 }), T0 + 200],
    ]);
    expect(fast.toldState).toBe("idle");
    const late = applyHookEvent(fast, pre("tu-1", T0 + FAST + 100), T0 + 300);
    expect({ outcome: late.outcome, told: late.next.toldState }).toEqual({
      outcome: "stale",
      told: "idle",
    });
  });

  test("a fast sender's two events in one received millisecond keep their own order", () => {
    // Case 3. `toldTerminalWmMs` is compared with `<=` on purpose — a
    // `PostToolUse` stamped the same millisecond as its `Stop` must not reopen
    // the turn — so a clamp that maps two DIFFERENT stamps onto one value does
    // not merely lose ordering, it actively refuses the newer event. Two hooks
    // from one fast host, received in the same millisecond (the reaper POSTs
    // and the tool POST landing together is the measured shape), is enough.
    const FAST = 600_000;
    const fast = run(warmRing(), [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 + FAST }), T0],
      [pre("tu-1", T0 + FAST + 100), T0 + 100],
      [ev({ event: "Stop", capturedAtMs: T0 + FAST + 200 }), T0 + 400],
    ]);
    // Genuinely 100 ms newer than the `Stop`, received in the same ms as it.
    const next = applyHookEvent(fast, pre("tu-2", T0 + FAST + 300), T0 + 400);
    expect({ outcome: next.outcome, told: next.next.toldState }).toEqual({
      outcome: "applied",
      told: "working",
    });
  });

  test("a watermark restored from the mirror cannot park the row either", () => {
    // Case 4, and the reason `parseDerived` does NOT clamp what it restores.
    // `heartbeat.ts` writes these two fields to disk and reads them back on
    // every restart, so a watermark poisoned before a deploy comes back after
    // it. Clamping at load would hit the fast sender of cases 2 and 3 — the
    // mirror cannot tell the two apart, and it has no later event to tell them
    // apart WITH. Refusing the bound at comparison time needs no such guess: a
    // restored value past the horizon is inert for exactly as long as it is
    // past the horizon, wherever it came from.
    const restored: LiveSessionState = {
      ...emptyLiveState(T0),
      toldState: "idle",
      toldAtMs: T0,
      toldWatermarkMs: T0 + 600_000,
    };
    const first = applyHookEvent(
      restored,
      ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 1_000 }),
      T0 + 1_000,
    );
    expect({ outcome: first.outcome, told: first.next.toldState }).toEqual({
      outcome: "applied",
      told: "working",
    });
  });

  test("a jumped bound lets EVERY re-delivery through, until an honest event heals it", () => {
    // Case 5, pinned as it BEHAVES rather than as anyone would like it to.
    // Cases 1 and 2 are the two senders in isolation; this is the cell where
    // they cross — a jumped sender's straggler — and the bound that rescues
    // case 1 is the same bound that cannot refuse this one, because at the
    // moment it arrives the only remembered evidence is the poisoned stamp.
    //
    // And it does not cost ONE event: the applied straggler leaves its own
    // stamp as the watermark, which does not refuse a re-delivery of ITSELF
    // (`wm < base.toldWatermarkMs` is false for equal stamps, deliberately —
    // two `PreToolUse` at the identical millisecond were measured). So every
    // re-delivery applies until an honest event lands. Measured: five in a row,
    // all `applied`.
    //
    // Closing it needs a SECOND remembered watermark (the last stamp applied
    // from inside the allowance), which is a new persisted field on
    // `LiveSessionState`, a new field in the heartbeat mirror, and a fallback
    // whose strictness differs from the rule it stands in for — `<=`, because
    // this is a RE-delivery of a stamp already applied. Not taken; see the PR
    // body's follow-ups.
    const jumped = run(warmRing(), [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [pre("tu-1", T0 + 100), T0 + 100],
      // The jump: this turn's `Stop`, stamped ten minutes ahead.
      [ev({ event: "Stop", capturedAtMs: T0 + 600_000 }), T0 + 200],
    ]);
    // Precondition, not the finding: the turn really did end.
    expect(jumped.toldState).toBe("idle");

    // Turn one's `PreToolUse`, re-delivered — and applied, which reopens a
    // finished turn. This is the cost. Then the SAME event again, against the
    // state the first one left: no honest event has healed anything, and the
    // watermark it is now compared against is its own stamp.
    const first = applyHookEvent(jumped, pre("tu-1", T0 + 100), T0 + 3_000);
    const second = applyHookEvent(first.next, pre("tu-1", T0 + 100), T0 + 3_001);
    expect({
      first: { outcome: first.outcome, told: first.next.toldState },
      second: { outcome: second.outcome, told: second.next.toldState },
    }).toEqual({
      first: { outcome: "applied", told: "working" },
      second: { outcome: "applied", told: "working" },
    });

    // ...and what closes the window is ONE honest turn, not the count of
    // stragglers. After a prompt and a `Stop` stamped inside the allowance,
    // both remembered bounds are that `Stop`'s own stamp and the same straggler
    // is refused for good. The bounds are asserted as VALUES because the
    // `stale` outcome alone does not pin which one did it: either remembered
    // bound refuses this stamp on its own, so deleting either clause leaves the
    // outcome unchanged.
    const healed = run(second.next, [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 2_000 }), T0 + 2_000],
      [ev({ event: "Stop", capturedAtMs: T0 + 2_500 }), T0 + 2_500],
    ]);
    const refused = applyHookEvent(healed, pre("tu-1", T0 + 100), T0 + 3_000);
    expect({
      watermark: healed.toldWatermarkMs,
      terminal: healed.toldTerminalWmMs,
      outcome: refused.outcome,
      told: refused.next.toldState,
    }).toEqual({
      watermark: T0 + 2_500,
      terminal: T0 + 2_500,
      outcome: "stale",
      told: "idle",
    });
  });

  test("a jumped stamp on the TOMBSTONE does not make the session unrevivable", () => {
    // The third comparison against a remembered watermark, and the one with no
    // second chance: a tombstoned record accepts nothing but `SessionStart` and
    // `UserPromptSubmit`, and the revival has to be newer than the tombstone.
    // If the event that killed the row carried the jumped clock, the tombstone
    // holds a stamp ten minutes out and the session can never come back — a
    // dead row on the panel that a new prompt does not clear. The same bound
    // test answers it, from the same reasoning: a watermark past the horizon is
    // not evidence about ordering.
    const buried: LiveSessionState = {
      ...emptyLiveState(T0),
      toldState: "idle",
      toldAtMs: T0,
      toldGoneAtMs: T0 + 200,
      toldWatermarkMs: T0 + 600_000,
    };
    const back = applyHookEvent(
      buried,
      ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 3_000 }),
      T0 + 3_000,
    );
    expect({
      outcome: back.outcome,
      gone: back.next.toldGoneAtMs,
      told: back.next.toldState,
    }).toEqual({ outcome: "applied", gone: null, told: "working" });
  });

  test("an UNSTAMPED event carries its null through", () => {
    // `perl` is invoked per hook and can fail per hook, so "no watermark" is a
    // per-EVENT condition that six sites in `applyHookEvent` branch on. `wm` is
    // therefore `ev.capturedAtMs` unchanged and NOT `ev.capturedAtMs ?? nowMs`
    // like its neighbours at the tool ring and the agent finish, which produce
    // a number by contract.
    //
    // What the `?? nowMs` spelling would do, which is why this test exists:
    // silently substitute THIS SERVER's receive clock for a missing sender
    // clock, in a field every later event of that session is compared against.
    const s = run(null, [[ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0]]);
    expect(s.toldWatermarkMs).toBe(T0);

    // An unstamped `Stop`, five seconds of receive clock later.
    const stopped = applyHookEvent(s, ev({ event: "Stop", capturedAtMs: null }), T0 + 5_000);
    expect(stopped.outcome).toBe("applied");
    expect(stopped.next.toldState).toBe("idle");
    // NEITHER field takes the receive clock. `?? nowMs` writes `T0 + 5_000`
    // into both — a sender-clock watermark holding a server instant, which the
    // next stamped event from a sender running even slightly behind then loses
    // against.
    expect(stopped.next.toldWatermarkMs).toBe(T0);
    expect(stopped.next.toldTerminalWmMs).toBeNull();
  });

  test("an UNSTAMPED event is never out of order, whatever the watermark says", () => {
    // The other half of the null path, in its own case so the assertions below
    // are REACHED rather than masked by the ones above — the two are killed by
    // different mutations of the same line.
    //
    // A sender legitimately a few seconds fast leaves the watermark AHEAD of
    // this server's clock (that is what the skew allowance is for). Under a
    // `?? nowMs` clamp every stampless hook from that host then reads as a
    // straggler and is refused: the arm is dropped, the told state does not
    // move, and the row goes quiet for as long as the host stays ahead.
    const fast = run(null, [[ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 20_000 }), T0]]);
    expect(fast.toldWatermarkMs).toBe(T0 + 20_000);
    const unstamped = applyHookEvent(
      fast,
      ev({ event: "PreToolUse", toolName: "Bash", toolUseId: "tu-1", capturedAtMs: null }),
      T0 + 1_000,
    );
    expect(unstamped.outcome).toBe("applied");
    // ...and it does not REWIND the watermark on its way through either: the
    // latest thing this session did is still the prompt's stamp.
    expect(unstamped.next.toldWatermarkMs).toBe(T0 + 20_000);
  });

  test("a SessionEnd that is a mode change, not an exit, leaves the turn alone", () => {
    // The other half of the same over-correction. `resume` really does end the
    // turn — it precedes a `SessionStart{source:resume}` that reuses the id —
    // but `bypass_permissions_disabled` is documented one file over as "a mode
    // change, not an exit", and the session goes on making tool calls in the
    // SAME turn. Ending it there left a working row with a permanent null count
    // until its next prompt.
    const modeChange = run(warmRing(), [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [pre("tu-1", T0 + 100), T0],
      [pre("tu-2", T0 + 200), T0],
      [ev({ event: "SessionEnd", reason: "bypass_permissions_disabled", capturedAtMs: T0 + 300 }), T0 + 300],
      [pre("tu-3", T0 + 400), T0 + 400],
    ]);
    expect(modeChange.turnStartMs).toBe(T0);
    expect(toolsThisTurn(modeChange, NOW)).toBe(3);
    // ...while a resume DOES end it.
    const resumed = run(warmRing(), [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [pre("tu-1", T0 + 100), T0],
      [ev({ event: "SessionEnd", reason: "resume", capturedAtMs: T0 + 200 }), T0 + 200],
    ]);
    expect(resumed.turnStartMs).toBeNull();
    expect(toolsThisTurn(resumed, NOW)).toBeNull();
  });

  test("a REVIVED session does not inherit the dead one's anchor", () => {
    // `Reaped` → `SessionStart` restores a record without ever passing through
    // a prompt, so an anchor left behind by the reap is one the revived
    // session's first turn would be counted against.
    const s = run(warmRing(), [
      [ev({ event: "UserPromptSubmit", capturedAtMs: T0 }), T0],
      [pre("tu-1", T0 + 100), T0],
      [pre("tu-2", T0 + 200), T0],
      [ev({ event: "Reaped", capturedAtMs: T0 + 300 }), T0 + 300],
      [ev({ event: "SessionStart", capturedAtMs: T0 + 400 }), T0 + 400],
      [pre("tu-3", T0 + 500), T0 + 500],
    ]);
    expect(s.turnStartMs).toBeNull();
    expect(toolsThisTurn(s, NOW)).toBeNull();
  });

  test("an UNSTAMPED prompt takes no anchor rather than the server's clock", () => {
    // `perl` is invoked per hook and can fail per hook, so a missing
    // `capturedAt` is a per-EVENT condition. Falling back to `nowMs` here would
    // put the anchor on the server's clock while the ring stays on the
    // sender's — the exact cross-clock comparison this field was rebuilt to
    // remove. Review measured the result: a sender 25 s behind, an unstamped
    // prompt, and `0 tools` on a turn that made two.
    const s = run(warmRing(), [
      // `null`, not `undefined`: `parseHookEvent` runs `capturedAt` through
      // `num()`, which returns null and never undefined, so null is the branch
      // the wire actually takes. (The production code handles both.)
      [ev({ event: "UserPromptSubmit", capturedAtMs: null }), T0],
      [pre("tu-1", T0 - 25_000), T0],
      [pre("tu-2", T0 - 24_000), T0],
    ]);
    expect(s.turnStartMs).toBeNull();
    // `null`, NOT `0`. A zero here is a claim the row renders as busy-but-idle.
    const n = toolsThisTurn(s, NOW);
    expect(n).toBeNull();
    expect(n).not.toBe(0);
  });

  test("the TURN ANCHOR is the sender's clock, and a skewed sender still counts right", () => {
    // FINDING 1 OF THE REVIEW, at the level the bug actually lives.
    //
    // The first version of `toolsThisTurn` anchored to `sinceMs` — a STATE
    // transition stamped with this SERVER's receive clock (`told()` sets
    // `toldAtMs = nowMs`) — while every ring entry carries the SENDER's
    // `capturedAt`. Comparing them is cross-clock with no allowance, and it was
    // measured failing in both directions inside the module's own 30 s budget:
    // a sender 25 s behind scored 0 on a turn that had made ten calls, and one
    // 25 s ahead counted the PREVIOUS turn's calls as well.
    //
    // `turnStartMs` is taken from the same `capturedAt` stream and clamped the
    // same way, so the offset appears on both sides of `atMs >= anchorMs` and
    // cancels. The receive clock is held FIXED across each run below so that
    // the only variable is the sender's.
    // Seeded WARM on purpose: a cold ring answers `null` for its own reasons
    // (below), and this test is about the clock, not about the window. The
    // ring's observation start is the SERVER's clock in production, which is
    // why the two questions are separable at all.
    const warm = (): LiveSessionState => ({
      ...emptyLiveState(T0 - 600_000),
      proseRingSinceMs: T0 - 600_000,
    });
    const turn = (offset: number) => {
      const at = (ms: number) => T0 + offset + ms;
      return run(warm(), [
        [ev({ event: "UserPromptSubmit", capturedAtMs: at(0) }), T0],
        [pre("tu-1", at(100)), T0],
        [pre("tu-2", at(200)), T0],
        [pre("tu-3", at(300)), T0],
        // ...turn one ends and turn two begins. The leak the old anchor showed
        // is exactly these three surviving into the next turn's count.
        [ev({ event: "Stop", capturedAtMs: at(1_000) }), T0],
        [ev({ event: "UserPromptSubmit", capturedAtMs: at(2_000) }), T0],
        [pre("tu-4", at(2_100)), T0],
        [pre("tu-5", at(2_200)), T0],
      ]);
    };
    for (const offset of [-25_000, 0, 25_000]) {
      const s = turn(offset);
      expect(s.turnStartMs).toBe(T0 + offset + 2_000);
      // TWO, not five: the anchor moved with the second prompt and the first
      // turn's three calls are behind it. Same answer at every offset — that is
      // the property, and the old anchor had none of it.
      expect(toolsThisTurn(s, T0 + 600_000)).toBe(2);
    }
  });

  test("a Pre/Post PAIR counts ONCE — the branch is the dedupe", () => {
    // The double-count this exists for — see the append site in `livestate.ts`.
    const s = run(null, [
      [pre("tu-a", T0 + 1_000), T0 + 1_000],
      [post("tu-a", T0 + 2_000), T0 + 2_000],
    ]);
    expect(s.toolRing).toEqual([T0 + 1_000]);

    // ...and it holds over a RUN of calls, which is where the doubling showed.
    let many: LiveSessionState | null = null;
    for (let i = 0; i < 7; i++) {
      many = applyHookEvent(many, pre(`tu-${i}`, T0 + i * 1_000), T0 + i * 1_000).next;
      many = applyHookEvent(many, post(`tu-${i}`, T0 + i * 1_000 + 500), T0 + i * 1_000 + 500).next;
    }
    expect(many!.toolRing).toHaveLength(7);
  });

  test("a PostToolUseFailure does not add one either", () => {
    const s = run(null, [
      [pre("tu-a", T0 + 1_000), T0 + 1_000],
      [ev({ event: "PostToolUseFailure", toolName: "Bash", toolUseId: "tu-a", capturedAtMs: T0 + 2_000 }), T0 + 2_000],
    ]);
    expect(s.toolRing).toEqual([T0 + 1_000]);
  });

  test("a SUBAGENT's PreToolUse leaves the ring EMPTY", () => {
    // The load-bearing guard: a subagent's tool hooks carry the PARENT's
    // session_id, so without `!ev.agentId` a delegating session's chip would
    // count its finders' Read calls as the loop's own — the precise inversion
    // of what the counter is for.
    const s = run(null, [
      [pre("tu-sub", T0 + 1_000, { agentId: "abf234d98bcd6336b", agentType: "Explore", toolName: "Read" }), T0 + 1_000],
      [pre("tu-sub2", T0 + 2_000, { agentId: "abf234d98bcd6336b", agentType: "Explore", toolName: "Read" }), T0 + 2_000],
    ]);
    expect(s.toolRing).toEqual([]);
    // The parent's own call still lands, on the same session id.
    const both = applyHookEvent(s, pre("tu-own", T0 + 3_000), T0 + 3_000).next;
    expect(both.toolRing).toEqual([T0 + 3_000]);
  });

  test("the ring holds the SENDER's clock, clamped to the skew allowance", () => {
    // The comparison downstream is against a transcript timestamp — the same
    // sender's clock — so holding the receipt time here would count sync lag as
    // work.
    const s = run(null, [[pre("tu-a", T0 - 120_000), T0]]);
    expect(s.toolRing).toEqual([T0 - 120_000]);

    // A sender whose clock reads 2096 is clamped exactly as subagentFinish
    // clamps its capturedAt. What the clamp buys is a BOUNDED ring: without it
    // one absurd stamp survives eviction by nothing (eviction is by arrival, so
    // it does not survive by being large — but it does sit above every sentence
    // this server will ever see, and the entry is then permanent evidence of a
    // call in the future). What the clamp does NOT buy is protection from a
    // merely-fast sender: clamping every entry down to `now + skew` while
    // `said.atIso` stays unclamped is exactly how a 5-minute-fast clock reads a
    // permanent zero, which is the future guard's job in `toolsSinceAnchor`.
    const skewed = applyHookEvent(s, pre("tu-b", T0 + 4e11), T0 + 1_000).next;
    expect(skewed.toolRing[1]).toBe(T0 + 1_000 + MAX_SIGNAL_SKEW_MS);

    // No capturedAt at all (a `perl`-less host) falls back to the receipt clock.
    const noStamp = applyHookEvent(
      skewed,
      ev({ event: "PreToolUse", toolName: "Bash", toolUseId: "tu-c", capturedAtMs: null }),
      T0 + 2_000,
    ).next;
    expect(noStamp.toolRing[2]).toBe(T0 + 2_000);
  });

  test("turn boundaries clear the TAIL but never the ring", () => {
    // Entries older than the sentence are already ignored by the comparison, so
    // clearing buys nothing — and loses the calls made between the last
    // sentence and the turn's end, which is the interval being asked about.
    let s = run(null, [
      [pre("tu-a", T0 + 1_000), T0 + 1_000],
      [pre("tu-b", T0 + 2_000), T0 + 2_000],
    ]);
    for (const e of [
      ev({ event: "Stop", capturedAtMs: T0 + 3_000 }),
      ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 4_000 }),
      ev({ event: "SessionEnd", reason: "resume", capturedAtMs: T0 + 5_000 }),
    ]) {
      s = applyHookEvent(s, e, T0 + 6_000).next;
    }
    expect(s.lastToolName).toBeNull();
    expect(s.toolRing).toEqual([T0 + 1_000, T0 + 2_000]);
  });

  test("the ring saturates at MAX_TOOL_RING, dropping the OLDEST", () => {
    let s: LiveSessionState | null = null;
    for (let i = 0; i < MAX_TOOL_RING + 20; i++) {
      s = applyHookEvent(s, pre(`tu-${i}`, T0 + i * 1_000), T0 + i * 1_000).next;
    }
    expect(s!.toolRing).toHaveLength(MAX_TOOL_RING);
    // Newest kept: what makes the ring still right about a FRESH sentence after
    // a long silent burst.
    expect(s!.toolRing[MAX_TOOL_RING - 1]).toBe(T0 + (MAX_TOOL_RING + 19) * 1_000);
    expect(s!.toolRing[0]).toBe(T0 + 20 * 1_000);
  });

  test("the ring SURVIVES a liveState fold — /api/live persists what it returns", () => {
    // `liveState` rebuilds the record FIELD BY FIELD, so a field left off that
    // literal is a field CLEARED — and `/api/live` writes the result back on
    // every poll. An omission here would empty the ring every ~10 s and the
    // count would read zero forever, which looks like "the feature does not
    // work" rather than like a bug.
    //
    // The record is opened by a SessionStart so the ring's window starts at T0
    // with nothing in it: the calls have to land a skew allowance later than
    // that for a sentence between them to be countable at all.
    let s = run(null, [
      [ev({ event: "SessionStart", capturedAtMs: T0 }), T0],
      [pre("tu-a", T0 + 60_000), T0 + 60_000],
      [pre("tu-b", T0 + 70_000), T0 + 70_000],
    ]);
    for (let m = 2; m <= 6; m++) {
      s = liveState(s, null, null, T0 + m * 60_000);
    }
    expect(s.toolRing).toEqual([T0 + 60_000, T0 + 70_000]);
    // ...and so does the window the ring has been watching from: re-dating it
    // on every poll would make every sentence look younger than the ring, which
    // is now the direction that reports UNKNOWN.
    expect(s.proseRingSinceMs).toBe(T0);
    expect(toolsSinceAnchor(s, T0 + 65_000, T0 + 360_000)).toBe(1);
  });

  test("a fold on a record with no history dates the window to NOW", () => {
    // There is no earlier instant a fresh ring could honestly claim.
    const s = liveState(null, null, null, T0 + 500);
    expect(s.toolRing).toEqual([]);
    expect(s.proseRingSinceMs).toBe(T0 + 500);
  });
});

describe("toolsSinceAnchor", () => {
  // A ring that has been watching since well before T0 — which is what "warm"
  // has to mean now: a sentence only counts once it is a full skew allowance
  // inside the window, so a window that opened AT T0 vouches for nothing said
  // in the first 30 s after it.
  const warm = (ring: number[], sinceMs = T0 - 600_000): LiveSessionState => ({
    ...emptyLiveState(sinceMs),
    toolRing: ring,
    proseRingSinceMs: sinceMs,
  });
  /** The server's own clock, far enough ahead that no sentence below is future. */
  const NOW = T0 + 600_000;

  test("the turn counter has NO cold-ring guard — the first-turn case", () => {
    // The bug a live probe caught after every unit test passed. Spelling the
    // guard out in time means comparing `turnStartMs` (the sender's CAPTURE
    // instant) against `proseRingSinceMs` (this server's RECEIVE instant) — and
    // capture precedes receipt even when both are the same machine, so the
    // prompt that CREATES a record always looks marginally older than the ring
    // it just started. Every session's first turn read null on the real
    // dashboard; the tests missed it by seeding the two stamps equal.
    //
    // `turnStartMs` is stripped from the disk mirror, so a non-null value
    // already proves this process saw the prompt and has been watching since.
    // The nullability is the guard, and nothing needs to be compared in time.
    const born = T0;
    const s: LiveSessionState = {
      ...emptyLiveState(born),
      // The ring's window opens a few ms AFTER the prompt was captured, which
      // is the real ordering and the one that used to null the count.
      proseRingSinceMs: born + 3,
      turnStartMs: born,
      toolRing: [born + 1_000, born + 2_000, born + 3_000],
    };
    expect(toolsThisTurn(s, NOW)).toBe(3);
    // No prompt seen by this process (a fresh record, or a restart that dropped
    // ring and anchor together) is the one null.
    expect(toolsThisTurn({ ...s, turnStartMs: null }, NOW)).toBeNull();
    // The FUTURE guard survives — a sender this server cannot place.
    expect(
      toolsThisTurn({ ...s, turnStartMs: NOW + MAX_SIGNAL_SKEW_MS + 1 }, NOW),
    ).toBeNull();
  });

  test("counts at-or-after the sentence, EXACTLY — no skew window either way", () => {
    const s = warm([T0 + 1_000, T0 + 5_000, T0 + 9_000]);
    expect(toolsSinceAnchor(s, T0 + 5_000, NOW)).toBe(2); // at-or-after: the tie counts
    expect(toolsSinceAnchor(s, T0 + 5_001, NOW)).toBe(1);
    expect(toolsSinceAnchor(s, T0 + 10_000, NOW)).toBe(0);
    // A 30s grace was measured to count work done BEFORE the sentence on 78% of
    // lines — which is the counter reporting the exact thing it exists to
    // detect. Neither direction gets one.
    expect(toolsSinceAnchor(s, T0 + 9_001, NOW)).toBe(0);
  });

  test("a genuine ZERO is a 0, not a null — the two are different claims", () => {
    // Warm ring, nothing done since it spoke: that is a fact, and downstream it
    // means something specific. Only "unknown" is null.
    expect(toolsSinceAnchor(warm([]), T0 + 1_000, NOW)).toBe(0);
  });

  test("a COLD ring answers UNKNOWN for a sentence it cannot have watched", () => {
    // The restart case: the tool tail is restored from the mirror and the ring
    // is not, so a working delegating session with 20 calls behind its sentence
    // would score 0 — and a 0 is what will route the row to the "waiting on N"
    // reading, a false claim of idle-blocked on a busy session.
    const cold = warm([], T0 + 600_000);
    const now = T0 + 900_000;
    expect(toolsSinceAnchor(cold, T0, now)).toBeNull();
    // The allowance is ADDED to the window's start, not subtracted: the two
    // stamps are different machines' clocks, so only a sentence a full 30 s
    // inside the window is one whose aftermath this process certainly watched.
    // Subtracted, a sentence up to 30 s OLDER than the window's start passed and
    // scored 0 against this empty ring — a busy loop reported idle-blocked.
    expect(toolsSinceAnchor(cold, T0 + 600_000 + MAX_SIGNAL_SKEW_MS, now)).toBe(0);
    expect(toolsSinceAnchor(cold, T0 + 600_000 + MAX_SIGNAL_SKEW_MS - 1, now)).toBeNull();
    expect(toolsSinceAnchor(cold, T0 + 600_000 - MAX_SIGNAL_SKEW_MS + 1, now)).toBeNull();
  });

  test("a sentence from the FUTURE is unknown, however busy the ring", () => {
    // The other clock failure, and the one the cold-ring test cannot see: a
    // sender running five minutes fast stamps its transcript five minutes
    // ahead, while every entry it POSTs is clamped to `now + skew` on the way
    // into the ring. Seven real calls made AFTER the sentence therefore all sort
    // below it and the loop reads 0 — forever, since a future sentence is
    // trivially inside the observation window.
    const now = T0;
    const clamped = now + MAX_SIGNAL_SKEW_MS;
    const busy = warm(Array.from({ length: 7 }, () => clamped));
    expect(toolsSinceAnchor(busy, T0 + 300_000, now)).toBeNull();
    // The boundary: a lead this server's own skew allowance explains is still
    // counted, because that is ordinary NTP drift rather than a broken clock.
    expect(toolsSinceAnchor(busy, clamped, now)).toBe(7);
    expect(toolsSinceAnchor(busy, clamped + 1, now)).toBeNull();
  });

  test("an unparseable sentence timestamp is unknown, never NaN-counted", () => {
    expect(toolsSinceAnchor(warm([T0]), Number.NaN, NOW)).toBeNull();
  });
});

// --- the PER-AGENT tool tail ----------------------------------------------
//
// The events `setToolTail` refuses, kept instead of dropped. The parent's guard
// above stays exactly as strict; this map is what makes those events land
// somewhere honest — keyed by the agent they are actually about.

describe("the per-agent tool tail", () => {
  const A = "abf234d98bcd6336b";
  const parentBash = (over: Partial<HookEvent> = {}) =>
    ev({ event: "PreToolUse", toolName: "Bash", toolSummary: "bun test", toolUseId: "tu-main", ...over });
  const agentRead = (over: Partial<HookEvent> = {}) =>
    ev({
      event: "PreToolUse",
      toolName: "Read",
      toolSummary: "/etc/hosts",
      toolUseId: "tu-sub",
      agentId: A,
      agentType: "Explore",
      ...over,
    });

  test("a subagent's tool call fills agentTool and STILL leaves the parent's tail alone", () => {
    // The sibling of "a SUBAGENT's tool call never narrates the parent's row"
    // above, and the reason that test has to keep passing: this feature adds a
    // second, agent-keyed destination — it does not relax the first guard, which
    // is what keeps a delegating session from reporting its subagent's Reads as
    // its own.
    const s = run(null, [
      [parentBash(), T0],
      [agentRead({ capturedAtMs: T0 + 1_000 }), T0 + 1_000],
    ]);
    expect(s.lastToolName).toBe("Bash");
    expect(s.lastToolSummary).toBe("bun test");
    expect(s.agentTool[A]).toEqual({ name: "Read", summary: "/etc/hosts", atMs: T0 + 1_000 });
    // ...and the parent's own call never lands in the agent map either.
    expect(Object.keys(s.agentTool)).toEqual([A]);
  });

  test("a PostToolUse updates it, and a summary-less agent tool keeps the name only", () => {
    let s = run(null, [[agentRead(), T0]]);
    s = applyHookEvent(
      s,
      ev({
        event: "PostToolUse",
        toolName: "Grep",
        toolSummary: "TODO src/",
        toolUseId: "tu-sub",
        agentId: A,
        capturedAtMs: T0 + 1_000,
      }),
      T0 + 1_000,
    ).next;
    expect(s.agentTool[A]).toEqual({ name: "Grep", summary: "TODO src/", atMs: T0 + 1_000 });
    s = applyHookEvent(
      s,
      ev({ event: "PreToolUse", toolName: "TodoWrite", toolUseId: "tu-t", agentId: A, capturedAtMs: T0 + 2_000 }),
      T0 + 2_000,
    ).next;
    expect(s.agentTool[A]).toEqual({ name: "TodoWrite", summary: null, atMs: T0 + 2_000 });
  });

  test("SubagentStop clears that agent's entry — and a DUPLICATE one still clears it", () => {
    // The delete is guarded on `ev.agentId` alone, deliberately OUTSIDE the
    // `agentSeen` membership test: the two maps' LRUs diverge, and a
    // re-delivered `SubagentStop` finds no `agentSeen` key the second time at
    // all. Nested inside that guard, a re-delivery would leak the finished
    // agent's tail onto the panel until the 30-minute read-time age-out.
    const stop = (at: number) =>
      ev({ event: "SubagentStop", agentId: A, agentType: "Explore", capturedAtMs: at });
    let s = run(null, [
      [agentRead(), T0],
      [stop(T0 + 1_000), T0 + 1_000],
    ]);
    expect(s.agentTool[A]).toBeUndefined();
    expect(s.agentSeen[A]).toBeUndefined();

    // Re-deliver the tail, then the SAME stop twice: the second finds an empty
    // `agentSeen` and must still take the tail with it.
    s = applyHookEvent(s, agentRead({ capturedAtMs: T0 + 2_000 }), T0 + 2_000).next;
    expect(s.agentTool[A]!.name).toBe("Read");
    // Hand-clear `agentSeen` to reproduce exactly the divergence: the tail is
    // present, the seen-entry is not.
    s = { ...s, agentSeen: {} };
    s = applyHookEvent(s, stop(T0 + 3_000), T0 + 3_000).next;
    expect(s.agentTool[A]).toBeUndefined();
    // ...and a third delivery is a harmless no-op rather than a resurrection.
    s = applyHookEvent(s, stop(T0 + 4_000), T0 + 4_000).next;
    expect(s.agentTool[A]).toBeUndefined();
  });

  test("an OUT-OF-ORDER agent tool event is ignored", () => {
    // The tail is a claim about the LATEST thing that agent did, and a
    // straggler is by definition not it — the same rule the main tail follows.
    let s = run(null, [[agentRead({ capturedAtMs: T0 + 10_000 }), T0 + 10_000]]);
    s = applyHookEvent(
      s,
      agentRead({ toolName: "Glob", toolSummary: "**/*.ts", capturedAtMs: T0 + 1_000 }),
      T0 + 11_000,
    ).next;
    expect(s.agentTool[A]).toEqual({ name: "Read", summary: "/etc/hosts", atMs: T0 + 10_000 });
  });

  test("the id must be AGENT-shaped — the map is mirrored off an open ingress", () => {
    for (const bad of ["constructor", "toString", "__proto__", "not-an-agent", "a0123"]) {
      const s = applyHookEvent(null, agentRead({ agentId: bad }), T0).next;
      expect(Object.keys(s.agentTool)).toEqual([]);
    }
  });

  test("the map is BOUNDED and sheds the least-recently-ACTIVE agent", () => {
    const tool = (i: number, atMs: number) =>
      ev({
        event: "PreToolUse",
        toolName: "Read",
        toolSummary: `file-${i}`,
        toolUseId: `tu-${i}-${atMs}`,
        agentId: agentId(i),
        agentType: "Explore",
        capturedAtMs: atMs,
      });
    let s: LiveSessionState | null = null;
    // The long-running agent arrives first and keeps working while 40 others
    // come and go — the exact case a first-seen eviction order got wrong for
    // `agentSeen`, restated for the map that says what it is DOING.
    s = applyHookEvent(s, tool(0, T0), T0).next;
    for (let i = 1; i <= 40; i++) {
      s = applyHookEvent(s, tool(i, T0 + i * 10), T0 + i * 10).next;
      s = applyHookEvent(s, tool(0, T0 + i * 10 + 1), T0 + i * 10 + 1).next;
    }
    expect(Object.keys(s!.agentTool).length).toBe(32);
    expect(s!.agentTool[agentId(0)]).toEqual({
      name: "Read",
      summary: "file-0",
      atMs: T0 + 40 * 10 + 1,
    });
    // The oldest of the short-lived ones is gone, the newest is not.
    expect(s!.agentTool[agentId(1)]).toBeUndefined();
    expect(s!.agentTool[agentId(40)]).toBeDefined();
  });
});

// --- the PER-AGENT tool COUNT (live-row v3 PR 2) --------------------------
//
// The tail says WHAT an agent is on; this says HOW MUCH it has done. Written
// from the same events and with the opposite idempotence, which is the whole
// hazard — and with a lifecycle that deliberately diverges from the tail's on
// the one event that ends an agent.

describe("the per-agent tool count", () => {
  const A = "abf234d98bcd6336b";
  const B = "a0123456789abcdef";
  const agentPre = (over: Partial<HookEvent> = {}) =>
    ev({
      event: "PreToolUse",
      toolName: "Read",
      toolSummary: "/etc/hosts",
      toolUseId: "tu-sub",
      agentId: A,
      agentType: "Explore",
      ...over,
    });
  const agentPost = (over: Partial<HookEvent> = {}) =>
    ev({ ...agentPre(over), event: "PostToolUse" });

  test("a Pre/Post PAIR for one call counts ONE — the branch IS the dedupe", () => {
    // The measured double-count, restated for the per-agent map: the tail is
    // written from `PreToolUse` and both `PostToolUse` variants and is
    // idempotent under that, so a counter incremented beside it scores +2 per
    // call (+14 for a run of 7, as the main-loop ring measured). Counting only
    // in the `PreToolUse` branch is what makes the pair worth one.
    const s = run(null, [
      [agentPre({ toolUseId: "tu-1", capturedAtMs: T0 }), T0],
      [agentPost({ toolUseId: "tu-1", capturedAtMs: T0 + 100 }), T0 + 100],
      [agentPre({ toolUseId: "tu-2", capturedAtMs: T0 + 200 }), T0 + 200],
      [ev({ event: "PostToolUseFailure", toolName: "Read", toolUseId: "tu-2", agentId: A, capturedAtMs: T0 + 300 }), T0 + 300],
    ]);
    expect(s.agentToolCount[A]!.n).toBe(2);
    // The tail moved with every one of those four events; the count did not.
    expect(s.agentTool[A]!.atMs).toBe(T0 + 300);
    // The ring holds the SENDER's stamps of the two calls — the receive clock is
    // only on `lastAtMs`, which the read-side age-out compares against `nowMs`.
    expect(s.agentToolCount[A]!.ring).toEqual([T0, T0 + 200]);
    expect(s.agentToolCount[A]!.lastAtMs).toBe(T0 + 200);
  });

  test("the LRU refresh preserves n — it does not rebuild the entry", () => {
    // The trap the two maps beside this one set: both refresh recency with
    // `delete` then a fresh object literal, which is right for a value fully
    // re-derived from the event and resets a COUNTER to 1 on every call. Ten
    // calls must read 10, not 1 — and the key must still have moved to the end
    // of the insertion order, which is what the eviction slice sheds from.
    let s: LiveSessionState | null = null;
    for (let i = 0; i < 10; i++) {
      s = applyHookEvent(s, agentPre({ toolUseId: `tu-${i}`, capturedAtMs: T0 + i }), T0 + i).next;
    }
    expect(s!.agentToolCount[A]!.n).toBe(10);
    // A second agent, then the first again: the first must be LAST in insertion
    // order (most recently active) with its count intact.
    s = applyHookEvent(s, agentPre({ agentId: B, toolUseId: "tu-b", capturedAtMs: T0 + 100 }), T0 + 100).next;
    s = applyHookEvent(s, agentPre({ toolUseId: "tu-11", capturedAtMs: T0 + 200 }), T0 + 200).next;
    expect(Object.keys(s!.agentToolCount)).toEqual([B, A]);
    expect(s!.agentToolCount[A]!.n).toBe(11);
    expect(s!.agentToolCount[B]!.n).toBe(1);
  });

  test("SubagentStop leaves the count INTACT while it clears the tail", () => {
    // The lifecycle split, and the one place this map must NOT copy its
    // neighbour. The panel keeps drawing a returned agent as a `done` row for
    // the whole just-finished window; clearing the count there would blank it
    // on most of a landed fan-out — exactly the rows a reader is looking at.
    let s = run(null, [
      [agentPre({ toolUseId: "tu-1", capturedAtMs: T0 }), T0],
      [agentPre({ toolUseId: "tu-2", capturedAtMs: T0 + 100 }), T0 + 100],
      [ev({ event: "SubagentStop", agentId: A, agentType: "Explore", capturedAtMs: T0 + 200 }), T0 + 200],
    ]);
    expect(s.agentTool[A]).toBeUndefined();
    expect(s.agentSeen[A]).toBeUndefined();
    expect(s.agentToolCount[A]!.n).toBe(2);
    // ...and a re-delivered stop does not quietly take it either.
    s = applyHookEvent(
      s,
      ev({ event: "SubagentStop", agentId: A, agentType: "Explore", capturedAtMs: T0 + 300 }),
      T0 + 300,
    ).next;
    expect(s.agentToolCount[A]!.n).toBe(2);
  });

  test("the PARENT's own calls are not counted for anyone", () => {
    const s = run(null, [
      [ev({ event: "PreToolUse", toolName: "Bash", toolUseId: "tu-main", capturedAtMs: T0 }), T0],
      // ...and an agent-bearing event with no tool id is not a call this server
      // can account for, the same gate the ring and the arm set apply.
      [agentPre({ toolUseId: null, capturedAtMs: T0 + 100 }), T0 + 100],
    ]);
    expect(Object.keys(s.agentToolCount)).toEqual([]);
  });

  test("a call with NO tool_name is not counted — the tail's evidence standard", () => {
    // The gates are aligned with what the ROW can corroborate, not with the
    // ring's. `setAgentToolTail` refuses an event without a `tool_name` (the
    // field is optional to this server by construction), so counting one raised
    // `n` on a row that had no other evidence of the call at all: a chip saying
    // `3 tools` beside a cell that had seen two. An undercount is this
    // counter's declared failure direction; an uncorroborated chip is not.
    const s = run(null, [
      [agentPre({ toolName: "Read", toolUseId: "tu-1", capturedAtMs: T0 }), T0],
      [agentPre({ toolName: null, toolUseId: "tu-2", capturedAtMs: T0 + 100 }), T0 + 100],
      [agentPre({ toolName: "", toolUseId: "tu-3", capturedAtMs: T0 + 200 }), T0 + 200],
    ]);
    expect(s.agentToolCount[A]!.n).toBe(1);
    // The tail refused the same two events, which is the whole point: the count
    // and the cell beside it now describe the same population.
    expect(s.agentTool[A]!.name).toBe("Read");
    // ...and the map was not created by them either, when the named call never
    // arrives at all.
    const none = run(null, [[agentPre({ toolName: null, toolUseId: "tu-x", capturedAtMs: T0 }), T0]]);
    expect(Object.keys(none.agentToolCount)).toEqual([]);
  });

  test("a RE-DELIVERED PreToolUse counts twice — the branch dedupes Pre/Post only", () => {
    // The comment on `bumpAgentToolCount` used to read "the branch IS the
    // dedupe", which is true of the Pre/Post PAIR and not of a redelivery: the
    // gate is on `tool_use_id`'s PRESENCE, never on its identity. This test is
    // that sentence, executable — so the honest wording cannot drift back and
    // so a future id-set dedupe (priced and declined: unbounded per-agent
    // memory to fix an over-count on a number drawn as "at least N") arrives
    // with a failing test rather than a silent behaviour change.
    const s = run(null, [
      [agentPre({ toolUseId: "tu-dup", capturedAtMs: T0 }), T0],
      [agentPre({ toolUseId: "tu-dup", capturedAtMs: T0 }), T0 + 50],
    ]);
    expect(s.agentToolCount[A]!.n).toBe(2);
    expect(s.agentToolCount[A]!.ring).toEqual([T0, T0]);
  });

  test("the id must be AGENT-shaped — the map is fed by an open ingress", () => {
    for (const bad of ["constructor", "toString", "__proto__", "not-an-agent", "a0123"]) {
      const s = applyHookEvent(null, agentPre({ agentId: bad }), T0).next;
      expect(Object.keys(s.agentToolCount)).toEqual([]);
    }
  });

  test("n does NOT saturate, while the ring beside it does", () => {
    // The two bounds are on different axes and this is the assertion that keeps
    // them apart: the ring is a window (`MAX_TOOL_RING` stamps, for PR 4's
    // tooltip), and `n` is the number the row draws — bounded only by
    // `MAX_AGENTS_SEEN`, which is about how many AGENTS are tracked, not about
    // how busy one of them was. A chip reading `64+` for an agent that made 200
    // calls would be borrowing a ceiling that is not this structure's.
    let s: LiveSessionState | null = null;
    for (let i = 0; i < MAX_TOOL_RING + 36; i++) {
      s = applyHookEvent(s, agentPre({ toolUseId: `tu-${i}`, capturedAtMs: T0 + i }), T0 + i).next;
    }
    expect(s!.agentToolCount[A]!.n).toBe(MAX_TOOL_RING + 36);
    expect(s!.agentToolCount[A]!.ring.length).toBe(MAX_TOOL_RING);
    // Dropped from the FRONT: the newest stamps are the ones a freshness
    // question can still be asked about.
    expect(s!.agentToolCount[A]!.ring[0]).toBe(T0 + 36);
  });

  test("the map is BOUNDED and sheds the least-recently-ACTIVE agent", () => {
    const tool = (i: number, atMs: number) =>
      ev({
        event: "PreToolUse",
        toolName: "Read",
        toolUseId: `tu-${i}-${atMs}`,
        agentId: agentId(i),
        agentType: "Explore",
        capturedAtMs: atMs,
      });
    let s: LiveSessionState | null = null;
    s = applyHookEvent(s, tool(0, T0), T0).next;
    for (let i = 1; i <= 40; i++) {
      s = applyHookEvent(s, tool(i, T0 + i * 10), T0 + i * 10).next;
      s = applyHookEvent(s, tool(0, T0 + i * 10 + 1), T0 + i * 10 + 1).next;
    }
    expect(Object.keys(s!.agentToolCount).length).toBe(MAX_AGENTS_SEEN);
    // The long-running agent survived 40 arrivals AND kept its whole count.
    expect(s!.agentToolCount[agentId(0)]!.n).toBe(41);
    expect(s!.agentToolCount[agentId(1)]).toBeUndefined();
    expect(s!.agentToolCount[agentId(40)]!.n).toBe(1);
  });

  test("a STRAGGLER counts, unlike the tail it arrives beside", () => {
    // The ring's rule, restated per agent: this is a count of calls that really
    // happened, not a claim about the latest one, so an out-of-order
    // `PreToolUse` belongs in it — while the tail correctly refuses to let it
    // rewrite what the agent is currently on.
    const s = run(null, [
      [agentPre({ toolUseId: "tu-1", capturedAtMs: T0 + 10_000 }), T0 + 10_000],
      [agentPre({ toolName: "Glob", toolUseId: "tu-0", capturedAtMs: T0 + 1_000 }), T0 + 11_000],
    ]);
    expect(s.agentTool[A]!.name).toBe("Read");
    expect(s.agentToolCount[A]!.n).toBe(2);
  });

  test("the read-side age-out FILTERS A COPY and never deletes the entry", () => {
    // The one asymmetry with `liveAgentTools`, and the reason for it: an entry
    // dropped and later re-created restarts at 1 and reports a confident wrong
    // number for an agent that has been working for an hour. An agent that goes
    // quiet stops being COUNTED ON THE PANEL; it does not lose what it did.
    const s = run(null, [
      [agentPre({ toolUseId: "tu-1", capturedAtMs: T0 }), T0],
      [agentPre({ toolUseId: "tu-2", capturedAtMs: T0 + 100 }), T0 + 100],
    ]);
    // `lastAtMs` is the RECEIVE clock, so the bound runs from the last event's
    // arrival (T0 + 100) rather than from its `capturedAt`.
    const late = T0 + 100 + IN_TOOL_MAX_AGE_MS + 1;
    expect(Object.keys(liveAgentToolCounts(s.agentToolCount, late))).toEqual([]);
    expect(s.agentToolCount[A]!.n).toBe(2);
    // Fresh enough, and the read is the stored entry itself.
    expect(liveAgentToolCounts(s.agentToolCount, T0 + 200)[A]!.n).toBe(2);
    // NULL-PROTOTYPE, like its sibling: the caller indexes it with an id taken
    // verbatim off a transcript.
    expect(liveAgentToolCounts({}, T0)["constructor"]).toBeUndefined();
  });
});

describe("SubagentStop as an exact agent-finish marker (PR 8)", () => {
  const explore = (over: Partial<HookEvent> = {}) =>
    ev({ event: "SubagentStop", agentId: "abf234d98bcd6336b", agentType: "Explore", ...over });
  /** A session that has been seen running a tool call for that agent. */
  const delegating = () =>
    run(null, [
      [ev({ event: "UserPromptSubmit" }), T0],
      [
        ev({
          event: "PreToolUse",
          toolName: "Read",
          toolUseId: "tu-sub",
          agentId: "abf234d98bcd6336b",
          agentType: "Explore",
          capturedAtMs: T0 + 1_000,
        }),
        T0 + 1_000,
      ],
    ]);

  test("a real agent's SubagentStop yields a finish, dated by the SENDER's clock", () => {
    const f = subagentFinish(delegating(), explore({ capturedAtMs: T0 + 5_000 }), T0 + 9_999);
    expect(f).not.toBeNull();
    expect(f!.agentId).toBe("abf234d98bcd6336b");
    expect(f!.agentType).toBe("Explore");
    // `capturedAt`, not the server's `nowMs`: `finished_at` is compared against
    // transcript timestamps the SAME machine wrote.
    expect(f!.finishedAtIso).toBe(new Date(T0 + 5_000).toISOString());
  });

  test("an agent_id this session never ran a tool for is ignored", () => {
    // Filing a finish for it would mint an `agent_types` row keyed on an id no
    // transcript will ever type — the rule the scanner already keeps.
    expect(subagentFinish(delegating(), explore({ agentId: "never-seen-here" }), T0)).toBeNull();
    expect(subagentFinish(null, explore(), T0)).toBeNull();
    expect(subagentFinish(delegating(), explore({ agentId: null }), T0)).toBeNull();
  });

  test("the id comes from the PAYLOAD — the flat-layout agents a path rule would drop", () => {
    // ~8% of agents write to `…/<project>/agent-<id>.jsonl`, which
    // `agentIdFromPath` (correctly, for its own job) yields nothing from.
    const flat = subagentFinish(
      delegating(),
      explore({ agentTranscriptPath: "/Users/rune/.claude/projects/p/agent-abf234d98bcd6336b.jsonl" }),
      T0,
    );
    expect(flat!.agentId).toBe("abf234d98bcd6336b");
    expect(flat!.pathAgentId).toBeNull();
    // In the usual layout the two corroborate — and nothing branches on it.
    const nested = subagentFinish(
      delegating(),
      explore({ agentTranscriptPath: "/p/s/subagents/agent-abf234d98bcd6336b.jsonl" }),
      T0,
    );
    expect(nested!.pathAgentId).toBe("abf234d98bcd6336b");
  });

  test("only a SubagentStop is one, and the agent leaves the seen-set once it has finished", () => {
    const before = delegating();
    expect(subagentFinish(before, ev({ event: "Stop" }), T0)).toBeNull();
    expect(before.agentSeen["abf234d98bcd6336b"]).toBe(T0 + 1_000);
    const after = applyHookEvent(before, explore({ capturedAtMs: T0 + 5_000 }), T0 + 5_000).next;
    expect(after.agentSeen["abf234d98bcd6336b"]).toBeUndefined();
    // ...so a REPLAYED SubagentStop cannot re-file a finish it already filed.
    expect(subagentFinish(after, explore({ capturedAtMs: T0 + 5_000 }), T0 + 6_000)).toBeNull();
  });

  test("the seen-set is BOUNDED — an unauthenticated ingress cannot grow it without limit", () => {
    let s: LiveSessionState | null = null;
    for (let i = 0; i < 200; i++) {
      s = applyHookEvent(
        s,
        ev({
          event: "PreToolUse",
          toolUseId: `tu-${i}`,
          agentId: agentId(i),
          agentType: "Explore",
          capturedAtMs: T0 + i,
        }),
        T0 + i,
      ).next;
    }
    expect(Object.keys(s!.agentSeen).length).toBeLessThanOrEqual(32);
    // The LEAST RECENTLY ACTIVE are shed. In this loop each agent is touched
    // exactly once, so that is also the oldest — but the two are NOT the same
    // rule, and the difference is the point of the test below.
    expect(s!.agentSeen[agentId(0)]).toBeUndefined();
    expect(s!.agentSeen[agentId(199)]).toBe(T0 + 199);
  });

  test("eviction sheds the least-recently-ACTIVE agent, not the longest-running one", () => {
    // The old policy kept first-seen order, so the entry it dropped at the cap
    // was the entry that had been there longest — i.e. the agent still running
    // after 40 shorter ones, whose `SubagentStop` is exactly the finish this
    // whole feature exists to file. Re-sighting an agent has to move it to the
    // young end.
    const tool = (i: number, atMs: number) =>
      ev({
        event: "PreToolUse",
        toolUseId: `tu-${i}-${atMs}`,
        agentId: agentId(i),
        agentType: "Explore",
        capturedAtMs: atMs,
      });
    let s: LiveSessionState | null = null;
    // The long-running one arrives first...
    s = applyHookEvent(s, tool(0, T0), T0).next;
    // ...and keeps working while 40 others come and go.
    for (let i = 1; i <= 40; i++) {
      s = applyHookEvent(s, tool(i, T0 + i * 10), T0 + i * 10).next;
      s = applyHookEvent(s, tool(0, T0 + i * 10 + 1), T0 + i * 10 + 1).next;
    }
    expect(Object.keys(s!.agentSeen).length).toBe(32);
    // Still there, because it is the most recently active thing in the map.
    expect(s!.agentSeen[agentId(0)]).toBe(T0 + 40 * 10 + 1);
    // ...and its finish is therefore still exact.
    expect(subagentFinish(s, explore({ agentId: agentId(0) }), T0 + 500)).not.toBeNull();
  });

  test("the id must be AGENT-shaped — the ingress cannot invent agent_types vocabulary", () => {
    // `agent_types` is a PERSISTENT table behind an unauthenticated ingress, and
    // the id charset (`SESSION_ID_RE`) is far wider than what an agent id can
    // be. `AGENT_ID_RE` is the scanner's own rule, applied to the writer that
    // takes its id off the wire.
    for (const bad of ["constructor", "toString", "__proto__", "not-an-agent", "a0123", "A" + "0".repeat(16)]) {
      const seen = applyHookEvent(
        null,
        ev({ event: "PreToolUse", toolName: "Task", toolUseId: "tu-1", agentId: bad, agentType: "Explore" }),
        T0,
      ).next;
      // Never remembered...
      expect(Object.keys(seen.agentSeen)).toEqual([]);
      // ...and `hasKey` means even the prototype names answer "no" to the gate.
      expect(subagentFinish(seen, explore({ agentId: bad }), T0)).toBeNull();
    }
  });

  test("a straggling SubagentStop still removes its own entry — the map must not leak", () => {
    // Keyed on the agent's OWN id, so applying it out of order removes exactly
    // the entry that would have been removed in order. Gating it on the
    // watermark leaked an entry every time a fan-out burst raced.
    const before = delegating();
    const stale = applyHookEvent(before, explore({ capturedAtMs: T0 - 60_000 }), T0 + 5_000);
    expect(stale.outcome).toBe("stale");
    expect(stale.next.agentSeen["abf234d98bcd6336b"]).toBeUndefined();
  });

  test("SubagentStop is EXEMPT from shedding — a fan-out burst is what fills the map", () => {
    // It is the only event that empties `agentSeen`, and the flood that would
    // shed it is by construction the delegation burst that filled it: shedding
    // one leaks its entry AND costs the exact finish the feature is.
    const b = new TokenBucket();
    for (let i = 0; i < 200; i++) b.take("macpro", T0);
    expect(b.take("macpro", T0, EVENT_SHED_EXEMPT.has("PreToolUse"))).toBe(false);
    expect(b.take("macpro", T0, EVENT_SHED_EXEMPT.has("SubagentStop"))).toBe(true);
  });

  test("a future-skewed sender cannot PIN finished_at — the clock is clamped", () => {
    // `finished_at` is greatest-wins, so a capturedAt in 2096 does not file one
    // wrong finish: it files a value nothing can ever beat, and `agentLiveState`
    // then renders a genuinely running agent as just-finished for seventy years.
    const year2096 = Date.UTC(2096, 0, 1);
    const f = subagentFinish(delegating(), explore({ capturedAtMs: year2096 }), T0);
    expect(f).not.toBeNull();
    expect(Date.parse(f!.finishedAtIso)).toBeLessThanOrEqual(T0 + MAX_SIGNAL_SKEW_MS);
    expect(f!.finishedAtIso).toBe(new Date(T0 + MAX_SIGNAL_SKEW_MS).toISOString());
    // A modest skew inside the allowance is still taken at face value — the
    // sender's clock is the right one to date a finish by (see the doc).
    const ok = subagentFinish(delegating(), explore({ capturedAtMs: T0 + 5_000 }), T0);
    expect(ok!.finishedAtIso).toBe(new Date(T0 + 5_000).toISOString());
  });
});

/** `a` + 16 hex — the only shape `AGENT_ID_RE` (and a real agent) admits. */
function agentId(i: number): string {
  return "a" + i.toString(16).padStart(16, "0");
}

describe("told tool clears against a live permission stamp", () => {
  /** Mid-turn, two tools armed, and a stamp raised by the second of them. */
  const stamped = (): LiveSessionState => ({
    ...emptyLiveState(T0),
    state: "needs-attention",
    sinceMs: T0,
    toldState: "working",
    toldAtMs: T0 - 5_000,
    toldPulseAtMs: T0 - 2_000,
    toldWatermarkMs: T0 - 2_000,
    inTool: { "tu-read": T0 - 2_000, "tu-bash": T0 - 1_500 },
    needsAttentionAtMs: T0,
    attentionMessage: "Claude needs your permission to use Bash",
  });

  test("a SIBLING tool's completion, captured before the prompt, does not wipe the red row", () => {
    // The measured shape: a 3-way parallel burst, one of them raising the
    // dialog, and a sibling finishing a second later. Its `PostToolUse` cleared
    // the stamp while the dialog was still on screen — a PR 4 regression.
    const sib = applyHookEvent(
      stamped(),
      ev({ event: "PostToolUse", toolUseId: "tu-read", capturedAtMs: T0 - 500 }),
      T0 + 1_000,
    );
    expect(sib.next.needsAttentionAtMs).toBe(T0);
    expect(sib.next.attentionMessage).not.toBeNull();
    expect(sib.next.state).toBe("needs-attention");
    // The arm still cleared — the two halves are independent.
    expect(Object.keys(sib.next.inTool)).toEqual(["tu-bash"]);
  });

  test("a tool event captured AFTER the prompt still clears it — the told clear survives", () => {
    // This is the shipped PR 6 behaviour and must not regress: approving the
    // dialog produces tool events the CLI stamps after the prompt, and they
    // outrank the counter latch.
    const after = applyHookEvent(
      stamped(),
      ev({ event: "PreToolUse", toolUseId: "tu-next", capturedAtMs: T0 + 500 }),
      T0 + 1_000,
    );
    expect(after.next.needsAttentionAtMs).toBeNull();
    expect(after.next.state).toBe("working");
  });

  test("UserPromptSubmit and Stop clear unconditionally, whatever their watermark", () => {
    // Amendment 4: the next prompt is the ONLY reliable clear for a denial or
    // an ESC interrupt, so it may never be conditioned on anything.
    const prompt = applyHookEvent(
      stamped(),
      ev({ event: "UserPromptSubmit", capturedAtMs: T0 - 500 }),
      T0 + 1_000,
    );
    expect(prompt.next.needsAttentionAtMs).toBeNull();
    expect(prompt.next.state).toBe("working");
    const stop = applyHookEvent(stamped(), ev({ event: "Stop", capturedAtMs: T0 - 500 }), T0 + 1_000);
    expect(stop.next.needsAttentionAtMs).toBeNull();
    expect(stop.next.state).toBe("idle");
  });
});

describe("told state vs the demoted inference layer", () => {
  test("told idle STAYS idle with fresh transcript rows inside the lag window", () => {
    // The regression this whole precedence rule exists to prevent: without it a
    // told `Stop` on the mac pro is flipped back to working at the very next
    // poll by rows still landing from the finished turn, for up to
    // WORKING_WINDOW_MS + REMOTE_SIGNAL_LAG_MS (~4 min).
    const stopped = applyHookEvent(null, ev({ event: "Stop" }), T0).next;
    const polled = liveState(
      stopped,
      null,
      { transcriptMaxTsMs: T0 - 5_000, runningAgentCount: 2, signalLagMs: 150_000 },
      T0 + 10_000,
    );
    expect(polled.state).toBe("idle");
    expect(polled.sinceMs).toBe(T0);
  });

  test("an UNARMED record keeps the shipped inference verdict", () => {
    // A host with no hooks pasted, or a session that has never emitted: the
    // pre-v2 machinery is the sole verdict, and this is what saves it.
    const unarmed = emptyLiveState(T0);
    expect(unarmed.toldState).toBeNull();
    const working = liveState(
      unarmed,
      null,
      { transcriptMaxTsMs: T0 - 5_000, runningAgentCount: 0, signalLagMs: 0 },
      T0,
    );
    expect(working.state).toBe("working");
    expect(working.toldState).toBeNull();
  });

  test("the decay fires with the inferred marker, and corroboration holds it off", () => {
    const working = applyHookEvent(null, ev({ event: "UserPromptSubmit" }), T0).next;
    // Just inside the decay: still working, still told.
    const inside = liveState(working, null, null, T0 + TOLD_DECAY_MS - 1_000);
    expect(inside.state).toBe("working");
    expect(inside.inferred).toBe(false);
    // Past it with nothing corroborating: idle, and marked as a guess.
    const decayed = liveState(working, null, null, T0 + TOLD_DECAY_MS + 1_000);
    expect(decayed.state).toBe("idle");
    expect(decayed.inferred).toBe(true);
    // Backdated to when the evidence ran out — never "idle 0s" at the first
    // fold that happens to notice.
    expect(decayed.sinceMs).toBe(T0 + TOLD_DECAY_MS);
    // ...and a transcript signal at minute 9 pushes it out by a full window:
    // inference is DEMOTED, not deleted, and this is the job it kept.
    const corroborated = liveState(
      working,
      null,
      { transcriptMaxTsMs: T0 + 9 * 60_000, runningAgentCount: 0, signalLagMs: 0 },
      T0 + 9 * 60_000,
    );
    const later = liveState(corroborated, null, null, T0 + TOLD_DECAY_MS + 1_000);
    expect(later.state).toBe("working");
  });

  test("a new told transition clears the inferred marker", () => {
    const working = applyHookEvent(null, ev({ event: "UserPromptSubmit" }), T0).next;
    const decayed = liveState(working, null, null, T0 + TOLD_DECAY_MS + 1_000);
    expect(decayed.inferred).toBe(true);
    const again = applyHookEvent(decayed, ev({ event: "UserPromptSubmit", capturedAtMs: T0 + 1e6 }), T0 + 1e6).next;
    expect(again.inferred).toBe(false);
    expect(again.state).toBe("working");
  });
});

