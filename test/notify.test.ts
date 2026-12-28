import { expect, test, describe } from "bun:test";
import {
  NOTIFY_MIN_INTERVAL_MS,
  Notifier,
  startedEvents,
  type NotifyPayload,
} from "../src/notify";
import {
  applyHookEvent,
  FINISHED_HINT_WINDOW_MS,
  hasFinishedHint,
  liveState,
  TOLD_DECAY_MS,
  type LiveSessionState,
} from "../src/livestate";
import type { HookEvent } from "../src/events";

const T0 = 1_700_000_000_000;

/** A spawner that records instead of spawning — nothing here starts a process. */
function recorder() {
  const calls: { cmd: string[]; stdin: string }[] = [];
  return {
    calls,
    spawn: (cmd: string[], stdin: Uint8Array) =>
      calls.push({ cmd, stdin: new TextDecoder().decode(stdin) }),
  };
}

function payload(over: Partial<NotifyPayload> = {}): NotifyPayload {
  return {
    event: "needs-attention",
    host: "macpro",
    sessionId: "s1",
    project: "/Users/rune/source/private/claude-usage",
    title: "live agents pr4",
    message: "Claude needs your permission to use Bash",
    at: new Date(T0).toISOString(),
    ...over,
  };
}

describe("Notifier", () => {
  test("forwarding is off unless a command is configured", () => {
    // The default for every existing deployment. A monitoring tool that starts
    // making noise the moment you upgrade it is a bad neighbour.
    const r = recorder();
    const n = new Notifier({ spawn: r.spawn });
    expect(n.enabled).toBe(false);
    expect(n.forward(payload(), T0)).toBe(false);
    expect(r.calls).toEqual([]);
    // An empty array is "not configured" too, not "run the empty command".
    expect(new Notifier({ command: [], spawn: r.spawn }).enabled).toBe(false);
  });

  test("runs the argv verbatim with the payload as JSON on stdin", () => {
    // No shell anywhere: the command is an array, the data goes in on stdin, so
    // there is no string for a session title to be interpolated into.
    const r = recorder();
    const n = new Notifier({ command: ["/usr/bin/curl", "-d@-", "https://ntfy.sh/x"], spawn: r.spawn });
    expect(n.forward(payload({ title: "; rm -rf ~" }), T0)).toBe(true);
    expect(r.calls.length).toBe(1);
    expect(r.calls[0]!.cmd).toEqual(["/usr/bin/curl", "-d@-", "https://ntfy.sh/x"]);
    const sent = JSON.parse(r.calls[0]!.stdin);
    expect(sent.event).toBe("needs-attention");
    expect(sent.sessionId).toBe("s1");
    expect(sent.host).toBe("macpro");
    // The title travels as DATA, never as a token in a command line.
    expect(sent.title).toBe("; rm -rf ~");
    // Newline-terminated, so `while read line` and a `jq` stream both work.
    expect(r.calls[0]!.stdin.endsWith("\n")).toBe(true);
  });

  test("rate-limits per session PER EVENT", () => {
    const r = recorder();
    const n = new Notifier({ command: ["notify"], spawn: r.spawn });
    expect(n.forward(payload(), T0)).toBe(true);
    // A second prompt on the same session, seconds later: suppressed. This is
    // the difference between a useful notification and one you turn off.
    expect(n.forward(payload(), T0 + 1_000)).toBe(false);
    expect(n.forward(payload(), T0 + NOTIFY_MIN_INTERVAL_MS - 1)).toBe(false);
    expect(n.forward(payload(), T0 + NOTIFY_MIN_INTERVAL_MS)).toBe(true);

    // The OTHER event is on its own budget — a session that needed permission
    // and then finished is two different things worth hearing about.
    expect(n.forward(payload({ event: "done-hint" }), T0 + NOTIFY_MIN_INTERVAL_MS)).toBe(true);
    // ...and so is another session.
    expect(n.forward(payload({ sessionId: "s2" }), T0 + NOTIFY_MIN_INTERVAL_MS)).toBe(true);
    expect(r.calls.map((c) => JSON.parse(c.stdin).sessionId)).toEqual(["s1", "s1", "s1", "s2"]);
  });

  test("a spawn that throws is logged and swallowed, never raised", () => {
    // A missing binary must not be able to fail the request that triggered the
    // event — the live layer would go down to deliver a push about itself.
    const logged: string[] = [];
    const n = new Notifier({
      command: ["/nope/missing-binary"],
      spawn: () => {
        throw new Error("ENOENT");
      },
      onError: (m) => logged.push(m),
    });
    expect(n.forward(payload(), T0)).toBe(false);
    expect(logged.length).toBe(1);
    expect(logged[0]).toContain("/nope/missing-binary");
    // ...and it costs no rate-limit slot: a child that was never spawned must
    // not suppress the next three minutes of that event for that session. A
    // notifier binary being replaced mid-upgrade would otherwise swallow the
    // failed event AND the one after it.
    expect(logged.length).toBe(1);
    n.forward(payload(), T0 + 1_000);
    expect(logged.length).toBe(2);
    // Not disabled by the failure: the command may come back (a notifier daemon
    // restarting), and silently giving up is worse than a repeated log line.
    expect(n.enabled).toBe(true);
  });

});

describe("startedEvents", () => {
  const state = (over: Partial<LiveSessionState> = {}): LiveSessionState => ({
    state: "idle",
    sinceMs: T0,
    lastCounters: {},
    lastAdvancedAtMs: null,
    lastSignalAtMs: null,
    needsAttentionAtMs: null,
    attentionMessage: null,
    finishedHintUntilMs: null,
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
    toolRing: [],
    turnStartMs: null,
    proseRingSinceMs: T0,
    ...over,
  });

  test("a stamp fires once, and a SECOND prompt fires again", () => {
    const red = state({ state: "needs-attention", needsAttentionAtMs: T0 });
    expect(startedEvents(null, red, T0)).toEqual(["needs-attention"]);
    // The poll path re-folds every 10s per open browser; an unchanged stamp is
    // not a new event.
    expect(startedEvents(red, red, T0 + 10_000)).toEqual([]);
    const second = state({ state: "needs-attention", needsAttentionAtMs: T0 + 300_000 });
    expect(startedEvents(red, second, T0 + 300_000)).toEqual(["needs-attention"]);
  });

  test("a done-hint fires only while the hint is actually SHOWING", () => {
    const armed = state({ finishedHintUntilMs: T0 + FINISHED_HINT_WINDOW_MS });
    expect(startedEvents(null, armed, T0)).toEqual(["done-hint"]);
    expect(startedEvents(armed, armed, T0 + 1_000)).toEqual([]);
  });

  test("an ALREADY EXPIRED hint never fires — the restart case", () => {
    // `finishedHintUntilMs` comes off a BACKDATED sinceMs, so the first fold
    // after a restart (or after a gap with no browser open) arms a hint for a
    // session that went quiet fifteen minutes ago. The row correctly renders
    // nothing; without the window test the push said "probably finished" about
    // it anyway — firing on the schedule of the DASHBOARD's downtime rather
    // than the session's.
    const quietLongAgo = T0 - 15 * 60_000;
    const stale = state({
      sinceMs: quietLongAgo,
      finishedHintUntilMs: quietLongAgo + FINISHED_HINT_WINDOW_MS,
    });
    expect(hasFinishedHint(stale, T0)).toBe(false);
    expect(startedEvents(null, stale, T0)).toEqual([]);
    // The boundary: still showing one ms before the window closes.
    expect(startedEvents(null, stale, quietLongAgo + FINISHED_HINT_WINDOW_MS - 1)).toEqual([
      "done-hint",
    ]);
    expect(startedEvents(null, stale, quietLongAgo + FINISHED_HINT_WINDOW_MS)).toEqual([]);
  });

  test("a hint on a session that is no longer idle does not fire", () => {
    // `hasFinishedHint` requires the idle state too: a session that started
    // working again, or is now waiting on a human, did not just finish.
    const working = state({
      state: "working",
      finishedHintUntilMs: T0 + FINISHED_HINT_WINDOW_MS,
    });
    expect(startedEvents(null, working, T0)).toEqual([]);
  });

});

describe("the done-hint against TOLD state (live-agents v2, PR 6)", () => {
  // A told `Stop` dates the idle flip to the instant the CLI said the turn
  // ended, with no working window to backdate through — so both the floor and
  // the window this hint is calibrated against shift, and "one hint per finish"
  // has to be re-established rather than assumed.
  const ev = (event: string, capturedAtMs: number): HookEvent => ({
    host: "example-laptop",
    sessionId: "hint-1",
    event: event as HookEvent["event"],
    source: null, reason: null, toolName: null, toolSummary: null, toolUseId: null,
    agentId: null, agentType: null, agentTranscriptPath: null, sessionTitle: null, model: null,
    cwd: "/tmp", entrypoint: "cli", pid: 1, capturedAtMs, account: null,
  });

  test("a six-minute told turn fires exactly ONE done-hint, however often it is re-folded", () => {
    const working = applyHookEvent(null, ev("UserPromptSubmit", T0), T0).next;
    const stopAt = T0 + 6 * 60_000;
    const idle = applyHookEvent(working, ev("Stop", stopAt), stopAt).next;
    // The floor is a TRUE five minutes on a told record: the flip is dated to
    // the Stop, not to `last evidence + WORKING_WINDOW_MS`.
    expect(idle.sinceMs).toBe(stopAt);
    expect(startedEvents(working, idle, stopAt)).toEqual(["done-hint"]);
    // The poll path re-folds every 10s per open browser; none of those may
    // re-fire it, because the hint is carried unchanged through every fold that
    // does not change the state.
    let s = idle;
    for (let i = 1; i <= 10; i++) {
      const at = stopAt + i * 10_000;
      const next = liveState(s, null, null, at);
      expect(startedEvents(s, next, at)).toEqual([]);
      s = next;
    }
  });

  test("a short told turn is a turn boundary, not a finish", () => {
    const working = applyHookEvent(null, ev("UserPromptSubmit", T0), T0).next;
    const stopAt = T0 + 40_000;
    const idle = applyHookEvent(working, ev("Stop", stopAt), stopAt).next;
    expect(startedEvents(working, idle, stopAt)).toEqual([]);
  });

  test("a DECAYED idle does NOT hint — the dashboard lost the events, it did not see a finish", () => {
    // Recalibrated deliberately: this used to assert the opposite. The decay
    // fires ten minutes after the last corroboration and says nothing about
    // WHAT happened — the turn may have finished, the machine may have slept,
    // the session may have been killed — so "probably finished" off it is a
    // push that is both a guess and ten minutes late. The row still goes idle
    // and still carries the visible `inferred` marker, which is the honest
    // statement; a notification is not.
    const working = applyHookEvent(null, ev("UserPromptSubmit", T0), T0).next;
    const at = T0 + TOLD_DECAY_MS + 1_000;
    const decayed = liveState(working, null, null, at);
    expect(decayed.state).toBe("idle");
    expect(decayed.inferred).toBe(true);
    expect(decayed.finishedHintUntilMs).toBeNull();
    expect(startedEvents(working, decayed, at)).toEqual([]);
  });

  test("a KILLED session does not hint either — SessionEnd is an exit, not a finish", () => {
    // A gone `SessionEnd` routes through the same told `idle` as a `Stop`, so
    // without the suppression a SIGHUP'd terminal (or a `/clear`, or a logout)
    // after a long turn pushed "probably finished" about a session whose row
    // left the payload in the very same fold — a notification pointing at
    // nothing.
    const working = applyHookEvent(null, ev("UserPromptSubmit", T0), T0).next;
    const endAt = T0 + 6 * 60_000;
    const end = { ...ev("SessionEnd", endAt), reason: "other" };
    const gone = applyHookEvent(working, end, endAt).next;
    expect(gone.toldGoneAtMs).toBe(endAt);
    expect(gone.finishedHintUntilMs).toBeNull();
    expect(startedEvents(working, gone, endAt)).toEqual([]);
    // ...and a later fold of the tombstone cannot arm one retroactively.
    const later = liveState(gone, null, null, endAt + 30_000);
    expect(startedEvents(gone, later, endAt + 30_000)).toEqual([]);
  });
});
