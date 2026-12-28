import { expect, test, describe } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookEvent } from "../src/events";
import {
  ATTENTION_MESSAGE_MAX_CHARS,
  HEARTBEAT_MAX_SESSIONS_PER_HOST,
  HEARTBEAT_MAX_SESSIONS_TOTAL,
  HeartbeatStore,
  HostResolver,
  parseAttention,
  parseHeartbeat,
  REAPER_FRESH_MS,
  reaperFreshWithStartupGrace,
  sanitizeAttentionMessage,
  sanitizeOneLine,
  TOLD_IDLE_MAX_MS,
  TOLD_IDLE_NO_REAPER_MS,
  TOMBSTONE_REVIVAL_GRACE_MS,
  TOMBSTONE_TTL_MS,
  type Heartbeat,
} from "../src/heartbeat";
import {
  applyHookEvent,
  IN_TOOL_MAX_AGE_MS,
  liveAgentTools,
  MAX_AGENTS_SEEN,
} from "../src/livestate";

const GOOD = {
  host: "example-laptop",
  sessionId: "7f1c2d3e-4b5a-6789-abcd-ef0123456789",
  cwd: "/Users/rune/source/private/claude-usage",
  model: "Fable 5",
  contextPct: 26.5,
  contextTokens: 52_000,
  sessionCostUSD: 1.23,
  sessionDurationMs: 98_765,
  sessionName: "live agents pr1",
  capturedAt: "2026-07-28T16:36:39Z",
};

function hb(over: Partial<Heartbeat> = {}): Heartbeat {
  return { ...(parseHeartbeat(GOOD) as Heartbeat), ...over };
}

const ALIAS = { host: "macpro", via: "alias" } as const;

describe("parseHeartbeat", () => {
  test("accepts the shape the capture script emits", () => {
    const p = parseHeartbeat(GOOD);
    expect(p).not.toBeNull();
    expect(p!.host).toBe("example-laptop");
    expect(p!.sessionId).toBe(GOOD.sessionId);
    expect(p!.contextPct).toBeCloseTo(26.5, 6);
    expect(p!.sessionCostUSD).toBeCloseTo(1.23, 6);
    expect(p!.sessionName).toBe("live agents pr1");
  });

  test("rejects bodies with no usable identity", () => {
    expect(parseHeartbeat(null)).toBeNull();
    expect(parseHeartbeat("nope")).toBeNull();
    expect(parseHeartbeat([GOOD])).toBeNull();
    expect(parseHeartbeat({ ...GOOD, host: "" })).toBeNull();
    expect(parseHeartbeat({ ...GOOD, host: 7 })).toBeNull();
    expect(parseHeartbeat({ sessionId: GOOD.sessionId })).toBeNull();
    expect(parseHeartbeat({ ...GOOD, sessionId: undefined })).toBeNull();
    // A session id becomes a map key and, on the sender, a path component.
    expect(parseHeartbeat({ ...GOOD, sessionId: "../../etc/passwd" })).toBeNull();
    expect(parseHeartbeat({ ...GOOD, sessionId: "a b" })).toBeNull();
  });

  test("an over-long identity is rejected, never truncated into a prefix", () => {
    // Truncating first and validating after accepts a 400-char id as some other
    // session's 128-char prefix — two senders colliding on one store key.
    const long = "a".repeat(129);
    expect(parseHeartbeat({ ...GOOD, sessionId: long })).toBeNull();
    expect(parseHeartbeat({ ...GOOD, sessionId: "a".repeat(128) })).not.toBeNull();
    expect(parseHeartbeat({ ...GOOD, host: "h".repeat(65) })).toBeNull();
    expect(parseHeartbeat({ ...GOOD, host: "h".repeat(64) })).not.toBeNull();
  });

  test("a host outside the charset is refused, not sanitized", () => {
    // The raw host is a map-key component, is echoed into /api/live, and reaches
    // console.warn — where the newline below would forge log lines.
    expect(parseHeartbeat({ ...GOOD, host: "evil\n[live] all is well" })).toBeNull();
    expect(parseHeartbeat({ ...GOOD, host: "has space" })).toBeNull();
    expect(parseHeartbeat({ ...GOOD, host: "../../etc" })).toBeNull();
    expect(parseHeartbeat({ ...GOOD, host: "example-mini.local" })!.host).toBe(
      "example-mini.local",
    );
  });

  test("a torn write keeps its identity and nulls the rest", () => {
    // The PR 0 probe saw status-line renders killed mid-jq. Losing the cost of
    // one beat is fine; losing the session from the panel is not.
    const p = parseHeartbeat({
      host: "example-mini",
      sessionId: GOOD.sessionId,
      contextPct: "seventy",
      sessionCostUSD: null,
      contextTokens: -5,
      sessionName: 42,
    });
    expect(p).not.toBeNull();
    expect(p!.contextPct).toBeNull();
    expect(p!.sessionCostUSD).toBeNull();
    expect(p!.contextTokens).toBeNull();
    expect(p!.sessionName).toBeNull();
    expect(p!.cwd).toBe("");
  });

  test("accepts a zmxSession, and DROPS one that isn't a zmx name", () => {
    // It becomes a `?arg=` in an attach URL on the page, so a name that is not
    // charset-clean has no useful reading — there is no such zmx session — and
    // the row simply loses its link (the beat itself is never rejected for it).
    expect(parseHeartbeat({ ...GOOD, zmxSession: "supa-1a2b3c4d" })!.zmxSession).toBe(
      "supa-1a2b3c4d",
    );
    expect(parseHeartbeat(GOOD)!.zmxSession).toBeNull();
    for (const bad of [
      "supa 1a2b",
      "supa/../etc",
      "supa'\"><script>",
      "supa\nname",
      "a".repeat(65),
      "",
      42,
      null,
      // PADDED NAMES ARE NOT THE SAME NAME. Trimming these to a legal value
      // would hand the row a link to a DIFFERENT session — and the ttyd behind
      // it runs `zmx attach` writable, which creates whatever it cannot find.
      " supa-1a2b",
      "supa-1a2b ",
      "  supa-other  ",
      "\tsupa-1a2b",
      "supa-1a2b\n",
      "   ",
    ]) {
      const p = parseHeartbeat({ ...GOOD, zmxSession: bad });
      expect(p).not.toBeNull();
      expect(p!.zmxSession).toBeNull();
    }
    // Cut at the boundary, never truncated into some other session's name.
    expect(parseHeartbeat({ ...GOOD, zmxSession: "a".repeat(64) })!.zmxSession).toBe(
      "a".repeat(64),
    );
  });

  test("out-of-range numerics are refused, not clamped", () => {
    expect(parseHeartbeat({ ...GOOD, contextPct: 140 })!.contextPct).toBeNull();
    expect(parseHeartbeat({ ...GOOD, contextPct: NaN })!.contextPct).toBeNull();
    expect(parseHeartbeat({ ...GOOD, contextPct: Infinity })!.contextPct).toBeNull();
    expect(parseHeartbeat({ ...GOOD, contextPct: 0 })!.contextPct).toBe(0);
  });
});

describe("HeartbeatStore", () => {
  const store = () => new HeartbeatStore({ path: null, minIntervalMs: 1000 });

  test("latest write wins per (host, sessionId)", () => {
    const s = store();
    expect(s.record(hb({ sessionCostUSD: 1 }), ALIAS, 0)).toBe("accepted");
    expect(s.record(hb({ sessionCostUSD: 2 }), ALIAS, 5_000)).toBe("accepted");
    expect(s.size).toBe(1);
    expect(s.entries(5_000)[0]!.latest!.sessionCostUSD).toBe(2);
  });

  test("a re-resolved host MOVES the session instead of duplicating it", () => {
    // The guaranteed path: a brand-new session on an unaliased host resolves
    // `raw` (no rows yet), then `db` once ingest lands ~a minute later. Keying
    // on (host, sessionId) alone left both records live for a full stale window
    // — one session rendered twice, in two host groups, its cost double-counted.
    const s = store();
    expect(s.record(hb(), { host: "example-laptop", via: "raw" }, 0)).toBe("accepted");
    expect(s.record(hb(), { host: "macpro", via: "db" }, 30_000)).toBe("accepted");
    expect(s.size).toBe(1);
    const [rec] = s.entries(30_000);
    expect(rec!.host).toBe("macpro");
    expect(rec!.hostVia).toBe("db");
    // The move keeps the session's age — it is the same session, relabelled.
    expect(rec!.firstSeenMs).toBe(0);
  });

  test("a global ceiling bounds the store even across invented hosts", () => {
    // `host` is chosen by the sender, so a per-host cap alone bounds nothing:
    // N fake hostnames buy N x maxPerHost entries.
    const s = new HeartbeatStore({ path: null, maxPerHost: 4, maxTotal: 10 });
    let accepted = 0;
    for (let h = 0; h < 50; h++) {
      for (let i = 0; i < 4; i++) {
        if (s.record(hb({ sessionId: `h${h}-s${i}` }), { host: `fake-${h}`, via: "raw" }, 0) === "accepted") {
          accepted++;
        }
      }
    }
    expect(accepted).toBe(10);
    expect(s.size).toBe(10);
    expect(HEARTBEAT_MAX_SESSIONS_TOTAL).toBeGreaterThanOrEqual(
      HEARTBEAT_MAX_SESSIONS_PER_HOST,
    );
  });

  test("precheck decides throttle and capacity without a resolved host", () => {
    // The endpoint asks this BEFORE host resolution, so a doomed beat never
    // costs the DB lookup resolution can trigger.
    const s = new HeartbeatStore({ path: null, minIntervalMs: 1_000, maxTotal: 1 });
    expect(s.precheck("sess-a", 0)).toBeNull();
    s.record(hb({ sessionId: "sess-a" }), ALIAS, 0);
    expect(s.precheck("sess-a", 500)).toBe("throttled");
    expect(s.precheck("sess-a", 2_000)).toBeNull();
    expect(s.precheck("sess-b", 2_000)).toBe("over-capacity");
  });

  test("the mirror is reloaded under the same ceilings the ingest path enforces", () => {
    // A cap that only holds on one of the two ways records enter the map is not
    // a cap — a restart would be the way around it.
    const dir = mkdtempSync(join(tmpdir(), "hb-load-"));
    const path = join(dir, "heartbeats.json");
    const now = Date.now();
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        writtenAtMs: now,
        records: Array.from({ length: 40 }, (_, i) => ({
          host: "macpro",
          hostVia: "alias",
          rawHost: "example-laptop",
          sessionId: `sess-${i}`,
          latest: { ...GOOD, sessionId: `sess-${i}` },
          receivedAtMs: now,
          firstSeenMs: now,
        })),
      }),
    );
    expect(new HeartbeatStore({ path, maxPerHost: 3 }).size).toBe(3);
    expect(new HeartbeatStore({ path, maxTotal: 5 }).size).toBe(5);
  });

  test("a mirrored needs-attention with no surviving stamp comes back idle", () => {
    // Red-with-no-stamp is the one unrecoverable row on the panel: the state is
    // cleared THROUGH the stamp, so with no stamp there is nothing to clear,
    // nothing to age out at ATTENTION_STALE_MS, and the row is never folded —
    // a permanent, sort-first ghost. It degrades to idle instead.
    const dir = mkdtempSync(join(tmpdir(), "hb-attn-"));
    const path = join(dir, "heartbeats.json");
    const now = Date.now();
    const record = (derived: Record<string, unknown>) => ({
      host: "macpro",
      hostVia: "alias",
      rawHost: "example-laptop",
      sessionId: "sess-a",
      latest: { ...GOOD, sessionId: "sess-a" },
      receivedAtMs: now,
      firstSeenMs: now,
      derived,
    });
    const base = {
      sinceMs: now,
      lastCounters: {},
      lastAdvancedAtMs: now,
      lastSignalAtMs: null,
      attentionMessage: "permission to use Bash",
      finishedHintUntilMs: null,
    };
    const load = (derived: Record<string, unknown>) => {
      writeFileSync(
        path,
        JSON.stringify({ version: 1, writtenAtMs: now, records: [record(derived)] }),
      );
      return new HeartbeatStore({ path }).entries(now)[0]!.derived!;
    };
    // Stamp missing entirely...
    const gone = load({ ...base, state: "needs-attention" });
    expect(gone.state).toBe("idle");
    expect(gone.needsAttentionAtMs).toBeNull();
    expect(gone.attentionMessage).toBeNull();
    // ...and stamp present but not a finite number (a hand-edited or truncated
    // mirror), which `mirroredMs` reduces to the same null.
    expect(load({ ...base, state: "needs-attention", needsAttentionAtMs: "soon" }).state).toBe(
      "idle",
    );
    // A stamp that DID survive is restored red, which is the whole point of
    // mirroring it: a deploy in the seconds after a prompt must not swallow it.
    const kept = load({ ...base, state: "needs-attention", needsAttentionAtMs: now });
    expect(kept.state).toBe("needs-attention");
    expect(kept.attentionMessage).toBe("permission to use Bash");
  });

  test("throttles a too-fast sender without erroring", () => {
    const s = store();
    expect(s.record(hb(), ALIAS, 0)).toBe("accepted");
    expect(s.record(hb(), ALIAS, 500)).toBe("throttled");
    expect(s.record(hb(), ALIAS, 1_100)).toBe("accepted");
  });

  test("caps sessions per host, and the cap is per host", () => {
    const s = new HeartbeatStore({ path: null, maxPerHost: 3 });
    for (let i = 0; i < 3; i++) {
      expect(s.record(hb({ sessionId: `sess-${i}` }), ALIAS, 0)).toBe("accepted");
    }
    expect(s.record(hb({ sessionId: "sess-3" }), ALIAS, 0)).toBe("over-capacity");
    // A different host still has its own budget...
    expect(s.record(hb({ sessionId: "sess-3" }), { host: "mini", via: "alias" }, 0)).toBe(
      "accepted",
    );
    // ...and an already-tracked session keeps updating despite the cap.
    expect(s.record(hb({ sessionId: "sess-0" }), ALIAS, 60_000)).toBe("accepted");
  });

  test("evicts a session with no heartbeat for 15 minutes", () => {
    const s = new HeartbeatStore({ path: null, staleMs: 15 * 60_000 });
    s.record(hb(), ALIAS, 0);
    // Still live at 14:59, gone at 15:01 — measured against the SERVER's
    // receive time, never the heartbeat's own capturedAt.
    expect(s.entries(14 * 60_000 + 59_000).length).toBe(1);
    expect(s.entries(15 * 60_000 + 1_000).length).toBe(0);
    expect(s.size).toBe(0);
  });

  test("a skewed sender clock cannot pin a dead session alive", () => {
    const s = new HeartbeatStore({ path: null, staleMs: 60_000 });
    // capturedAt is an hour in the future; it must not matter.
    s.record(hb({ capturedAt: new Date(Date.now() + 3_600_000).toISOString() }), ALIAS, 0);
    expect(s.entries(120_000).length).toBe(0);
  });

});

describe("HostResolver", () => {
  test("maps a raw hostname into the config vocabulary", () => {
    const r = new HostResolver({
      aliases: { "example-laptop": "macpro", "example-mini": "mini" },
    });
    expect(r.resolve("example-laptop", "s1", 0)).toEqual({ host: "macpro", via: "alias" });
    expect(r.resolve("example-mini", "s1", 0)).toEqual({ host: "mini", via: "alias" });
    expect(r.unaliased.size).toBe(0);
  });

  test("falls back to the host the session's rows were ingested under", () => {
    let calls = 0;
    const r = new HostResolver({
      aliases: {},
      lookup: (id) => {
        calls++;
        return id === "known" ? "macpro" : null;
      },
    });
    expect(r.resolve("some-laptop", "known", 0)).toEqual({ host: "macpro", via: "db" });
    expect(calls).toBe(1);
    // Memoized within the TTL — one DB probe, not one per heartbeat.
    expect(r.resolve("some-laptop", "known", 60_000)).toEqual({
      host: "macpro",
      via: "db",
    });
    expect(calls).toBe(1);
    // An alias MISS is not a config gap when the DB answers: the session lands
    // in the right host group either way, so it must not be reported as a
    // phantom host — /api/live promises every name here has a matching group.
    expect([...r.unaliased]).toEqual([]);
  });

  test("a prototype key is not an alias", () => {
    const r = new HostResolver({ aliases: { "example-mini": "mini" } });
    for (const evil of ["toString", "constructor", "hasOwnProperty", "__proto__"]) {
      const got = r.resolve(evil, "s1", 0);
      // A bare index would hand back a FUNCTION off Object.prototype, which then
      // becomes the host label: a non-string store key, and an /api/live group
      // whose localeCompare sort throws — 500ing the panel until it ages out.
      expect(typeof got.host).toBe("string");
      expect(got).toEqual({ host: evil, via: "raw" });
    }
  });

  test("re-probes after the negative TTL, so a new session resolves once ingested", () => {
    // A brand-new session ALWAYS misses: its rows don't exist until the next
    // ingest. Caching that miss for the session's lifetime is the bug.
    let host: string | null = null;
    let calls = 0;
    const r = new HostResolver({
      aliases: {},
      negativeTtlMs: 30_000,
      lookup: () => {
        calls++;
        return host;
      },
    });
    expect(r.resolve("some-laptop", "fresh", 0)).toEqual({
      host: "some-laptop",
      via: "raw",
    });
    expect(r.resolve("some-laptop", "fresh", 10_000).via).toBe("raw");
    expect(calls).toBe(1); // still inside the negative TTL
    host = "macpro";
    expect(r.resolve("some-laptop", "fresh", 40_000)).toEqual({
      host: "macpro",
      via: "db",
    });
    expect(calls).toBe(2);
  });

  test("passes an unresolvable host through and reports it loudly, once", () => {
    const warned: string[] = [];
    const r = new HostResolver({ aliases: {}, onUnaliased: (h) => warned.push(h) });
    expect(r.resolve("mystery-box", "s1", 0)).toEqual({ host: "mystery-box", via: "raw" });
    r.resolve("mystery-box", "s2", 0);
    expect(warned).toEqual(["mystery-box"]); // one warning per host, not per beat
    expect([...r.unaliased]).toEqual(["mystery-box"]);
  });

  test("a throwing lookup degrades to the raw host instead of failing the beat", () => {
    const r = new HostResolver({
      aliases: {},
      lookup: () => {
        throw new Error("db is locked");
      },
    });
    expect(r.resolve("some-laptop", "s1", 0).via).toBe("raw");
  });

  test("the unaliased report is capped, so an inventive sender can't grow it", () => {
    // It is serialized into every /api/live response and fed by an
    // unauthenticated endpoint; resolution keeps working, the diagnostic just
    // stops taking new names.
    const r = new HostResolver({ aliases: {} });
    for (let i = 0; i < 500; i++) r.resolve(`fake-${i}`, `s${i}`, 0);
    expect(r.unaliased.size).toBeLessThanOrEqual(32);
    expect(r.resolve("fake-499", "s499", 0)).toEqual({ host: "fake-499", via: "raw" });
  });
});

describe("parseAttention", () => {
  const STAMP = {
    host: "example-laptop",
    sessionId: "7f1c2d3e-4b5a-6789-abcd-ef0123456789",
    message: "Claude needs your permission to use Bash",
    capturedAt: "2026-07-28T16:36:39Z",
  };

  test("accepts the shape the hook capture emits", () => {
    const p = parseAttention(STAMP);
    expect(p).not.toBeNull();
    expect(p!.sessionId).toBe(STAMP.sessionId);
    expect(p!.message).toBe("Claude needs your permission to use Bash");
  });

  test("holds the identity to the same charset and length as a heartbeat's", () => {
    // Same CLI, same id space — and the id is the key this stamp is filed
    // under, so a body that misses it has nothing to mark.
    expect(parseAttention(null)).toBeNull();
    expect(parseAttention([STAMP])).toBeNull();
    expect(parseAttention("nope")).toBeNull();
    expect(parseAttention({ ...STAMP, sessionId: "../../etc/passwd" })).toBeNull();
    expect(parseAttention({ ...STAMP, sessionId: "a".repeat(129) })).toBeNull();
    expect(parseAttention({ ...STAMP, sessionId: "a".repeat(128) })).not.toBeNull();
    expect(parseAttention({ ...STAMP, host: "evil\n[live] all is well" })).toBeNull();
    expect(parseAttention({ ...STAMP, host: "" })).toBeNull();
    expect(parseAttention({ host: "example-mini" })).toBeNull();
  });

  test("a missing or unusable message is not a rejection", () => {
    // The stamp's job is to say WHICH session is blocked; the message is
    // context. Losing the context must never lose the red row.
    expect(parseAttention({ ...STAMP, message: undefined })!.message).toBeNull();
    expect(parseAttention({ ...STAMP, message: 42 })!.message).toBeNull();
    expect(parseAttention({ ...STAMP, message: "   " })!.message).toBeNull();
  });
});

describe("sanitizeAttentionMessage", () => {
  test("collapses a message to one harmless line", () => {
    // A newline here would forge a log line the same way an unvalidated host
    // would, and the message quotes whatever the prompt asked to run.
    expect(sanitizeAttentionMessage("permission to use\nBash\r\n[live] fine")).toBe(
      "permission to use Bash [live] fine",
    );
    expect(sanitizeAttentionMessage("a\tb")).toBe("a b");
    expect(sanitizeAttentionMessage("  spaced   out  ")).toBe("spaced out");
  });

  test("strips the invisible BIDI controls, not just the C0 ones", () => {
    // These reorder everything after them without rendering, so a message can
    // be dressed up as a different tool than the one being authorized — on the
    // one row whose whole job is to say what you are about to approve.
    const disguised = "permission to use ‮Bash‬";
    expect(sanitizeAttentionMessage(disguised)).toBe("permission to use Bash");
    for (const c of ["‪", "‫", "‭", "⁦", "⁧", "⁨", "⁩"]) {
      expect(sanitizeAttentionMessage(`a${c}b`)).toBe("a b");
    }
    // A run of them collapses to ONE space, like the control-character run
    // above, rather than one space each.
    expect(sanitizeAttentionMessage("a‮⁦‬b")).toBe("a b");
  });

  test("caps the excerpt at a row's worth of text", () => {
    const long = sanitizeAttentionMessage("x".repeat(500))!;
    expect(long.length).toBe(ATTENTION_MESSAGE_MAX_CHARS);
    expect(long.endsWith("…")).toBe(true);
    // The boundary itself is kept whole rather than ellipsized.
    expect(sanitizeAttentionMessage("y".repeat(ATTENTION_MESSAGE_MAX_CHARS))).toBe(
      "y".repeat(ATTENTION_MESSAGE_MAX_CHARS),
    );
  });

  test("strips the bare direction marks and ZWSP too", () => {
    // LRM/RLM/ALM reorder without the paired-override ceremony above, and all
    // three survived the first spelling of this filter verbatim.
    for (const c of ["\u200e", "\u200f", "\u061c"]) {
      expect(sanitizeAttentionMessage(`a${c}b`)).toBe("a b");
    }
    // ZWSP is invisible AND is not whitespace to `\s`, so before it was in the
    // class a ZWSP-only line came back as a non-null, visibly-empty string —
    // contradicting the null-on-blank contract this function states.
    expect(sanitizeAttentionMessage("a\u200bb")).toBe("a b");
    expect(sanitizeAttentionMessage("\u200b\u200b")).toBeNull();
  });

  test("the cap never cuts an astral pair in half", () => {
    // Emoji are routine in model prose (`said` on /api/live), and `slice`
    // counts UTF-16 units: cutting between the surrogates would ship a lone
    // high half that renders as U+FFFD right before the ellipsis.
    const out = sanitizeOneLine("x".repeat(239) + "\u{1f44d}", 240)!;
    expect(out).toBe("x".repeat(239) + "…");
    expect(/[\ud800-\udbff]/.test(out)).toBe(false);
    // A pair that ends BEFORE the cut is untouched.
    const kept = sanitizeOneLine("\u{1f44d}" + "x".repeat(300), 240)!;
    expect(kept.length).toBe(240);
    expect(kept.startsWith("\u{1f44d}")).toBe(true);
  });

});

// --- Event-borne records (live-agents v2, PR 6) ------------------------------
//
// The store's first-class change: existence is no longer the same fact as a
// heartbeat. These cover the record shape, the three eviction bounds, the
// capacity invariant, and the mirror round trip in both directions.

describe("HeartbeatStore.upsertFromEvent", () => {
  const evt = (over: Partial<HookEvent> & { event: HookEvent["event"] }): HookEvent => ({
    host: "example-laptop",
    sessionId: GOOD.sessionId,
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
    cwd: "/Users/rune/src/thing",
    entrypoint: "cli",
    pid: 4242,
    capturedAtMs: 1_000,
    account: null,
    ...over,
  });

  test("mints a record for a session that has NEVER sent a heartbeat", () => {
    const s = new HeartbeatStore({ path: null });
    const { outcome, rec } = s.upsertFromEvent(evt({ event: "UserPromptSubmit" }), ALIAS, 1_000);
    expect(outcome).toBe("accepted");
    // The whole decoupling, in three fields: no blob, no heartbeat clock, and
    // an event clock instead.
    expect(rec!.latest).toBeNull();
    expect(rec!.receivedAtMs).toBeNull();
    expect(rec!.lastEventAtMs).toBe(1_000);
    expect(rec!.hooksFirstSeenMs).toBe(1_000);
    // ...plus the display material a beat-less row renders from.
    expect(rec!.eventCwd).toBe("/Users/rune/src/thing");
    expect(s.entries(1_000).length).toBe(1);
  });

  test("hooksFirstSeenMs is 'armed since' and never moves; lastEventAtMs is activity", () => {
    // Held apart deliberately: a healthy all-idle host emits nothing for hours,
    // so a rolling "no events lately" window would declare the feature's
    // headline case unarmed.
    const s = new HeartbeatStore({ path: null });
    s.upsertFromEvent(evt({ event: "UserPromptSubmit" }), ALIAS, 1_000);
    const { rec } = s.upsertFromEvent(evt({ event: "Stop", capturedAtMs: 9_000 }), ALIAS, 9_000);
    expect(rec!.hooksFirstSeenMs).toBe(1_000);
    expect(rec!.lastEventAtMs).toBe(9_000);
  });

  test("a headless sdk-cli event creates NO record at all", () => {
    // 95 of 127 sessions on a sampled mac pro day were headless. Storing them
    // hidden would still burn the host's 64-session ceiling on invocations that
    // live six seconds — a silent lockout of the real sessions.
    const s = new HeartbeatStore({ path: null });
    const r = s.upsertFromEvent(
      evt({ event: "UserPromptSubmit", entrypoint: "sdk-cli" }),
      ALIAS,
      1_000,
    );
    expect(r.outcome).toBe("suppressed");
    expect(r.rec).toBeNull();
    expect(s.size).toBe(0);
  });

  test("SessionStart alone is existence, not a row — a prompt or a beat promotes it", () => {
    const s = new HeartbeatStore({ path: null });
    const { rec } = s.upsertFromEvent(evt({ event: "SessionStart", source: "startup" }), ALIAS, 1_000);
    expect(rec!.renderable).toBe(false);
    expect(s.entries(1_000).length).toBe(0);
    // The registry still knows it exists, which is what the resurrection rule
    // and PR 7's reaper need.
    expect(s.find(GOOD.sessionId)).not.toBeNull();
    s.upsertFromEvent(evt({ event: "UserPromptSubmit", capturedAtMs: 2_000 }), ALIAS, 2_000);
    expect(s.entries(2_000).length).toBe(1);
  });

  test("a heartbeat also promotes a SessionStart-only record — a status line means a TUI", () => {
    const s = new HeartbeatStore({ path: null });
    s.upsertFromEvent(evt({ event: "SessionStart" }), ALIAS, 1_000);
    expect(s.entries(1_000).length).toBe(0);
    expect(s.record(hb(), ALIAS, 2_000)).toBe("accepted");
    expect(s.entries(2_000).length).toBe(1);
    // ...and the two halves are ONE record, not two.
    expect(s.size).toBe(1);
  });

  test("an event-only record is never throttled on its FIRST heartbeat", () => {
    // Null-clock semantics, stated: the heartbeat throttle is keyed to the
    // heartbeat clock alone, so a record that has never had a beat has nothing
    // to be throttled against.
    const s = new HeartbeatStore({ path: null, minIntervalMs: 4_000 });
    s.upsertFromEvent(evt({ event: "UserPromptSubmit" }), ALIAS, 1_000);
    expect(s.precheck(GOOD.sessionId, 1_100)).toBeNull();
    expect(s.record(hb(), ALIAS, 1_100)).toBe("accepted");
    // ...and the ordinary floor applies from the second beat onward.
    expect(s.precheck(GOOD.sessionId, 2_000)).toBe("throttled");
  });
});

describe("HeartbeatStore eviction bounds", () => {
  const evt = (over: Partial<HookEvent> & { event: HookEvent["event"] }): HookEvent => ({
    host: "example-laptop",
    sessionId: GOOD.sessionId,
    source: null, reason: null, toolName: null, toolSummary: null, toolUseId: null,
    agentId: null, agentType: null, agentTranscriptPath: null, sessionTitle: null, model: null,
    cwd: "/tmp", entrypoint: "cli", pid: 1, capturedAtMs: 0, account: null,
    ...over,
  });

  test("a TOLD-IDLE row outlives the 15-minute heartbeat bound", () => {
    // The headline: an idle session emits NOTHING, so the heartbeat-silence
    // bound would delete exactly the rows this rewrite exists to keep.
    const s = new HeartbeatStore({ path: null, staleMs: 15 * 60_000 });
    const { rec } = s.upsertFromEvent(evt({ event: "Stop" }), ALIAS, 0);
    s.setDerived(rec!, applyHookEvent(null, evt({ event: "Stop" }), 0).next, 0);
    expect(s.entries(20 * 60_000).length).toBe(1);
    expect(s.entries(60 * 60_000).length).toBe(1);
  });

  test("THE 24 H BOUND IS EARNED PER HOST: a fresh reaper report buys it", () => {
    // Reaper coverage is per machine — the dashboard host sweeps in-process, a
    // push-only host needs a launchd job someone installs — so a global 24 h
    // bound would hand the uncovered machine the exact regression PR 6 refused
    // to ship: every crashed session ghosting for a day with nothing able to
    // notice it.
    const s = new HeartbeatStore({
      path: null,
      staleMs: 15 * 60_000,
      reaperFresh: (host) => host === "macpro",
    });
    const { rec } = s.upsertFromEvent(evt({ event: "Stop" }), ALIAS, 0);
    s.setDerived(rec!, applyHookEvent(null, evt({ event: "Stop" }), 0).next, 0);
    expect(rec!.host).toBe("macpro");
    // Past the 90-minute interim, because something on this host is sweeping the
    // crashed sessions that bound was standing in for. A session left open
    // overnight is still open in the morning.
    expect(s.entries(12 * 60 * 60_000).length).toBe(1);
    // The bound is now the answer to a BROKEN reaper, not a ghost-cleaner: rows
    // age out in a day rather than accumulating until the per-host ceiling
    // locks new sessions out.
    expect(TOLD_IDLE_MAX_MS).toBe(24 * 60 * 60_000);
    expect(s.entries(TOLD_IDLE_MAX_MS + 60_000).length).toBe(0);
  });

  test("...and a host with NO reaper keeps the 90-minute interim bound", () => {
    const s = new HeartbeatStore({ path: null, staleMs: 15 * 60_000 });
    const { rec } = s.upsertFromEvent(evt({ event: "Stop" }), ALIAS, 0);
    s.setDerived(rec!, applyHookEvent(null, evt({ event: "Stop" }), 0).next, 0);
    expect(s.entries(60 * 60_000).length).toBe(1);
    expect(TOLD_IDLE_NO_REAPER_MS).toBe(90 * 60_000);
    expect(s.entries(TOLD_IDLE_NO_REAPER_MS + 60_000).length).toBe(0);
  });

  test("a reaper that STOPS reporting tightens the bound again", () => {
    // The freshness window is what makes the grant revocable: a launchd job that
    // dies must not leave its host promising a day of retention forever.
    let fresh = true;
    const s = new HeartbeatStore({
      path: null,
      staleMs: 15 * 60_000,
      reaperFresh: () => fresh,
    });
    const { rec } = s.upsertFromEvent(evt({ event: "Stop" }), ALIAS, 0);
    s.setDerived(rec!, applyHookEvent(null, evt({ event: "Stop" }), 0).next, 0);
    expect(s.entries(2 * 60 * 60_000).length).toBe(1);
    fresh = false;
    expect(s.entries(2 * 60 * 60_000).length).toBe(0);
  });

  test("A RESTART DOES NOT WIPE THE IDLE ROWS IT JUST RELOADED", () => {
    // The blocking bug of PR 45's review round. Reaper reports are in memory
    // and deliberately not mirrored, and the in-process sweep skips its first
    // pass — so for a full interval after a restart NO host has reported.
    // `evict` meanwhile runs on the first `/api/live` poll, milliseconds in.
    // Without the startup grace every armed idle row older than 90 minutes
    // that the mirror had just restored on the generous 24 h bound was deleted
    // on the spot, on every `make restart`.
    const dir = mkdtempSync(join(tmpdir(), "hb-restart-wipe-"));
    const path = join(dir, "heartbeats.json");
    const restartMs = Date.now();
    const threeHoursAgo = restartMs - 3 * 60 * 60_000;

    // A mirror holding one armed, idle, three-hour-old row.
    const before = new HeartbeatStore({ path });
    const stop = evt({ event: "Stop", capturedAtMs: threeHoursAgo });
    const { rec } = before.upsertFromEvent(stop, ALIAS, threeHoursAgo);
    before.setDerived(rec!, applyHookEvent(null, stop, threeHoursAgo).next, threeHoursAgo);
    before.mirror(threeHoursAgo, true);

    // The restart, wired exactly as the server wires it: no report has arrived
    // and none will in this test.
    const after = new HeartbeatStore({
      path,
      reaperFresh: reaperFreshWithStartupGrace(restartMs, () => false),
    });
    expect(after.size).toBe(1);
    // The first poll, milliseconds in. The row survives.
    expect(after.entries(restartMs + 5).length).toBe(1);

    // ...and the grace is a grace, not a promotion: with still no report, the
    // host tightens back to the 90-minute bound the moment it expires, and the
    // same row goes.
    expect(after.entries(restartMs + REAPER_FRESH_MS + 1).length).toBe(0);
  });

  test("the bound is chosen PER RECORD HOST, not per store", () => {
    const s = new HeartbeatStore({
      path: null,
      staleMs: 15 * 60_000,
      reaperFresh: (host) => host === "mini",
    });
    for (const [host, sessionId] of [
      ["mini", "aaaaaaaa-1111-2222-3333-444444444444"],
      ["macpro", "bbbbbbbb-1111-2222-3333-444444444444"],
    ] as const) {
      const ev = evt({ event: "Stop", sessionId });
      const { rec } = s.upsertFromEvent(ev, { host, via: "alias" }, 0);
      s.setDerived(rec!, applyHookEvent(null, ev, 0).next, 0);
    }
    // Three hours later: the covered host's row is still there and the
    // uncovered one has aged out on the 90-minute bound.
    const left = s.entries(3 * 60 * 60_000);
    expect(left.map((r) => r.host)).toEqual(["mini"]);
  });

  test("a TOMBSTONE is evicted on the short TTL, not the told-idle bound", () => {
    const s = new HeartbeatStore({ path: null });
    const { rec } = s.upsertFromEvent(evt({ event: "SessionEnd", reason: "clear" }), ALIAS, 0);
    s.setDerived(rec!, applyHookEvent(null, evt({ event: "SessionEnd", reason: "clear" }), 0).next, 0);
    // Hidden from the payload the instant it is tombstoned — `gone` is a
    // removal, never a rendered state value.
    expect(s.entries(1_000).length).toBe(0);
    // ...but retained, so a straggler is discarded against it rather than
    // resurrecting the session.
    expect(s.find(GOOD.sessionId)).not.toBeNull();
    s.evict(TOMBSTONE_TTL_MS + 1_000);
    expect(s.find(GOOD.sessionId)).toBeNull();
  });

  test("a HEARTBEAT after a tombstone revives the session", () => {
    // A status line renders only for a session that still exists, so a beat
    // arriving after a `SessionEnd` is the session contradicting it. Without
    // this the record stayed hidden for the whole 10-minute TTL and was then
    // REBORN as a new one — losing its counters, its clocks and its "working
    // 4m" — which is exactly what a spurious `SessionEnd{other}` produced.
    const s = new HeartbeatStore({ path: null });
    const end = evt({ event: "SessionEnd", reason: "other" });
    const { rec } = s.upsertFromEvent(end, ALIAS, 0);
    s.setDerived(rec!, applyHookEvent(null, end, 0).next, 0);
    expect(s.entries(1_000).length).toBe(0);
    // A beat inside the grace is the one that was already in flight when the
    // session ended, and must not undo a correct tombstone.
    s.record(hb(), ALIAS, TOMBSTONE_REVIVAL_GRACE_MS - 1_000);
    expect(s.entries(TOMBSTONE_REVIVAL_GRACE_MS).length).toBe(0);
    // One render interval later it is a live process saying so.
    s.record(hb(), ALIAS, TOMBSTONE_REVIVAL_GRACE_MS + 5_000);
    const back = s.entries(TOMBSTONE_REVIVAL_GRACE_MS + 6_000);
    expect(back.length).toBe(1);
    expect(back[0]!.sessionId).toBe(GOOD.sessionId);
    // Revived, not re-created: the record it comes back as is the same one,
    // with its history intact.
    expect(back[0]!.hooksFirstSeenMs).toBe(0);
    expect(back[0]!.derived!.toldGoneAtMs).toBeNull();
  });

});

describe("the capacity invariant", () => {
  const evt = (sessionId: string): HookEvent => ({
    host: "example-laptop", sessionId, event: "UserPromptSubmit",
    source: null, reason: null, toolName: null, toolSummary: null, toolUseId: null,
    agentId: null, agentType: null, agentTranscriptPath: null,
    sessionTitle: null, model: null,
    cwd: "/tmp", entrypoint: "cli", pid: 1, capturedAtMs: 0, account: null,
  });

  test("a new key is NEVER refused while a tombstone or a ghost holds a slot", () => {
    // The invariant, and the reason it needs one: told-idle rows are retained
    // for 24 hours instead of 15 minutes, so the per-host ceiling is far closer than
    // it was — and the store drops NEW keys when full, which makes "full" a
    // silent lockout where new sessions simply stop appearing.
    const s = new HeartbeatStore({ path: null, maxPerHost: 3, maxTotal: 3 });
    for (const id of ["a", "b", "c"]) {
      const { rec } = s.upsertFromEvent(evt(id), ALIAS, 0);
      s.setDerived(rec!, applyHookEvent(null, evt(id), 0).next, 0);
    }
    expect(s.size).toBe(3);
    // Forty-five minutes on — inside the told-idle bound, so nothing ages out
    // on its own: one session ended a minute ago, one has been quiet past the
    // fold, one is still working. A brand-new session must still get in.
    const later = 45 * 60_000;
    const a = s.find("a")!;
    a.derived = { ...a.derived!, toldGoneAtMs: later - 60_000 };
    const b = s.find("b")!;
    b.derived = { ...b.derived!, toldState: "idle", state: "idle" };
    const fresh = s.upsertFromEvent(evt("d"), ALIAS, later);
    expect(fresh.outcome).toBe("accepted");
    // The tombstone went first — it exists only to match stragglers — and the
    // working session is untouched.
    expect(s.find("a")).toBeNull();
    expect(s.find("b")).not.toBeNull();
    expect(s.find("c")).not.toBeNull();
    // ...and with the tombstone spent, the ghost is next in line rather than
    // the ceiling turning into a silent lockout.
    expect(s.upsertFromEvent(evt("e"), ALIAS, later).outcome).toBe("accepted");
    expect(s.find("b")).toBeNull();
    expect(s.find("c")).not.toBeNull();
  });

  test("a working session is never shed to make room, so a junk-id flood still cannot evict it", () => {
    const s = new HeartbeatStore({ path: null, maxPerHost: 2, maxTotal: 2 });
    for (const id of ["real-1", "real-2"]) {
      const { rec } = s.upsertFromEvent(evt(id), ALIAS, 0);
      s.setDerived(rec!, applyHookEvent(null, evt(id), 0).next, 0);
    }
    for (let i = 0; i < 50; i++) {
      expect(s.upsertFromEvent(evt(`junk-${i}`), ALIAS, 1_000).outcome).toBe("over-capacity");
    }
    expect(s.find("real-1")).not.toBeNull();
    expect(s.find("real-2")).not.toBeNull();
  });
});

describe("the mirror, in both directions", () => {
  const evt = (over: Partial<HookEvent> = {}): HookEvent => ({
    host: "example-laptop", sessionId: GOOD.sessionId, event: "Stop",
    source: null, reason: null, toolName: null, toolSummary: null, toolUseId: null,
    agentId: null, agentType: null, agentTranscriptPath: null, sessionTitle: "named session", model: null,
    cwd: "/Users/rune/src/thing", entrypoint: "cli", pid: 1, capturedAtMs: 0, account: null,
    ...over,
  });

  test("an EVENT-ONLY record survives the round trip", () => {
    // Before PR 6 a record with no valid blob was dropped on load, which for an
    // idle mac pro session would mean every deploy blanking exactly the rows
    // the rewrite exists to keep.
    const dir = mkdtempSync(join(tmpdir(), "hb-ev-"));
    const path = join(dir, "heartbeats.json");
    const now = Date.now();
    const s = new HeartbeatStore({ path });
    const { rec } = s.upsertFromEvent(evt(), ALIAS, now);
    s.setDerived(rec!, applyHookEvent(null, evt(), now).next, now);
    s.mirror(now, true);

    const b = new HeartbeatStore({ path });
    const back = b.find(GOOD.sessionId);
    expect(back).not.toBeNull();
    expect(back!.latest).toBeNull();
    expect(back!.receivedAtMs).toBeNull();
    expect(back!.lastEventAtMs).toBe(now);
    expect(back!.hooksFirstSeenMs).toBe(now);
    expect(back!.eventCwd).toBe("/Users/rune/src/thing");
    expect(back!.eventTitle).toBe("named session");
    // Told state comes back too, or a deploy would blank every idle row.
    expect(back!.derived!.toldState).toBe("idle");
  });

  test("the tool tail and the seen-agent set survive it too (PR 8)", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-tail-"));
    const path = join(dir, "heartbeats.json");
    const now = Date.now();
    const s = new HeartbeatStore({ path });
    const arm = evt({
      event: "PreToolUse",
      toolName: "Bash",
      toolSummary: "bun test",
      toolUseId: "tu-a",
      capturedAtMs: now,
    });
    const { rec } = s.upsertFromEvent(arm, ALIAS, now);
    let d = applyHookEvent(null, arm, now).next;
    d = applyHookEvent(
      d,
      evt({ event: "PreToolUse", toolUseId: "tu-b", agentId: "abf234d98bcd6336b", agentType: "Explore", capturedAtMs: now + 1 }),
      now + 1,
    ).next;
    s.setDerived(rec!, d, now);
    s.mirror(now, true);

    const back = new HeartbeatStore({ path }).find(GOOD.sessionId)!;
    expect(back.derived!.lastToolName).toBe("Bash");
    expect(back.derived!.lastToolSummary).toBe("bun test");
    // Without this, a restart mid-delegation would cost the EXACT finish marker
    // for every agent already running (the notification path still catches
    // them, minutes later).
    expect(back.derived!.agentSeen["abf234d98bcd6336b"]).toBe(now + 1);
  });

  test("a mirrored tool tail is RE-SANITIZED — the file is on disk, where a deploy can touch it", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-tail-evil-"));
    const path = join(dir, "heartbeats.json");
    const now = Date.now();
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        writtenAtMs: now,
        records: [
          {
            host: "macpro", hostVia: "alias", rawHost: "example-laptop",
            sessionId: "tail-evil", latest: null, receivedAtMs: null,
            lastEventAtMs: now, hooksFirstSeenMs: now, renderable: true,
            firstSeenMs: now,
            derived: {
              state: "working", sinceMs: now, toldState: "working",
              lastToolName: "Bash",
              lastToolSummary: "one\nline\u202Etwo",
              agentSeen: { "not a valid id": now, "abf234d98bcd6336b": now },
            },
          },
        ],
      }),
    );
    const back = new HeartbeatStore({ path }).find("tail-evil")!;
    expect(back.derived!.lastToolSummary).toBe("one line two");
    expect(Object.keys(back.derived!.agentSeen)).toEqual(["abf234d98bcd6336b"]);
    // The NAME is sanitized on the way in too, not merely capped: MCP servers
    // name their own tools and the panel prints it beside the summary.
    const evil = new HeartbeatStore({ path });
    expect(evil.find("tail-evil")!.derived!.lastToolName).toBe("Bash");
  });

  test("a mirrored seen-agent set is capped at the LIVE bound, not the in-tool set's", () => {
    // `parseInTool` is shared with the in-tool set, whose cap is 64. Restoring
    // 64 agents would hand a hand-edited file a map twice the size the
    // transition table would ever build, which then only ever shrinks.
    const dir = mkdtempSync(join(tmpdir(), "hb-seen-cap-"));
    const path = join(dir, "heartbeats.json");
    const now = Date.now();
    const agentSeen: Record<string, number> = {};
    for (let i = 0; i < 64; i++) agentSeen["a" + i.toString(16).padStart(16, "0")] = now;
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        writtenAtMs: now,
        records: [
          {
            host: "macpro", hostVia: "alias", rawHost: "example-laptop",
            sessionId: "seen-cap", latest: null, receivedAtMs: null,
            lastEventAtMs: now, hooksFirstSeenMs: now, renderable: true,
            firstSeenMs: now,
            derived: { state: "working", sinceMs: now, toldState: "working", agentSeen },
          },
        ],
      }),
    );
    const back = new HeartbeatStore({ path }).find("seen-cap")!;
    expect(Object.keys(back.derived!.agentSeen).length).toBe(MAX_AGENTS_SEEN);
  });

  test("the PER-AGENT tool tail survives the mirror, and an old mirror simply has none", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-agent-tail-"));
    const path = join(dir, "heartbeats.json");
    const now = Date.now();
    const s = new HeartbeatStore({ path });
    const arm = evt({
      event: "PreToolUse",
      toolName: "Grep",
      toolSummary: "TODO src/",
      toolUseId: "tu-sub",
      agentId: "abf234d98bcd6336b",
      agentType: "Explore",
      capturedAtMs: now,
    });
    const { rec } = s.upsertFromEvent(arm, ALIAS, now);
    s.setDerived(rec!, applyHookEvent(null, arm, now).next, now);
    s.mirror(now, true);

    // `parseDerived` is a hand-written ALLOWLIST — a field it does not name is
    // dropped on every restart, silently, and a deploy mid-fan-out would blank
    // what every running subagent is on.
    const back = new HeartbeatStore({ path }).find(GOOD.sessionId)!;
    expect(back.derived!.agentTool["abf234d98bcd6336b"]).toEqual({
      name: "Grep",
      summary: "TODO src/",
      atMs: now,
    });

    // A mirror written BEFORE this field existed: absent reads as an empty map,
    // which is the correct reading of it (that server never recorded one), and
    // the next agent tool event refills it.
    const oldPath = join(dir, "old.json");
    writeFileSync(
      oldPath,
      JSON.stringify({
        version: 2,
        writtenAtMs: now,
        records: [
          {
            host: "macpro", hostVia: "alias", rawHost: "example-laptop",
            sessionId: "pre-field", latest: null, receivedAtMs: null,
            lastEventAtMs: now, hooksFirstSeenMs: now, renderable: true,
            firstSeenMs: now,
            derived: { state: "working", sinceMs: now, toldState: "working" },
          },
        ],
      }),
    );
    expect(new HeartbeatStore({ path: oldPath }).find("pre-field")!.derived!.agentTool).toEqual({});
  });

  test("a mirrored per-agent tail is re-sanitized, id-gated and capped", () => {
    // Same argument as the main tool tail's: the file is on disk in a directory
    // a deploy can touch, both strings end up on a page, and the keys arrive off
    // an unauthenticated ingress in the first place. `parseInTool` CANNOT be
    // reused here — it validates `Record<string, number>`, and these values are
    // objects with two attacker-influenced strings in them.
    const dir = mkdtempSync(join(tmpdir(), "hb-agent-tail-evil-"));
    const path = join(dir, "heartbeats.json");
    const now = Date.now();
    // 64 valid entries FIRST, to prove the cap is the LIVE bound — and, since
    // this map's order is least-recently-active first, they are also the half a
    // correct cap must SHED. The entries that have to be inspected therefore go
    // last, at the recently-active end. (Which end survives is its own test,
    // below; here the ordering only keeps this test's subjects in the window.)
    const agentTool: Record<string, unknown> = {};
    for (let i = 0; i < 64; i++) {
      agentTool["a" + (i + 0x100).toString(16).padStart(16, "0")] = {
        name: "Read",
        summary: `f${i}`,
        atMs: now,
      };
    }
    Object.assign(agentTool, {
      "not a valid id": { name: "Read", summary: "x", atMs: now },
      a000000000000dead: { name: "Read", summary: "x", atMs: "soon" },
      a000000000000beef: { summary: "no name at all", atMs: now },
      a000000000000cafe: "not even an object",
      abf234d98bcd6336b: { name: "Bash‮", summary: "one\nline‮two", atMs: now },
    });
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        writtenAtMs: now,
        records: [
          {
            host: "macpro", hostVia: "alias", rawHost: "example-laptop",
            sessionId: "agent-tail-evil", latest: null, receivedAtMs: null,
            lastEventAtMs: now, hooksFirstSeenMs: now, renderable: true,
            firstSeenMs: now,
            derived: { state: "working", sinceMs: now, toldState: "working", agentTool },
          },
        ],
      }),
    );
    const back = new HeartbeatStore({ path }).find("agent-tail-evil")!.derived!;
    expect(back.agentTool["abf234d98bcd6336b"]).toEqual({
      name: "Bash",
      summary: "one line two",
      atMs: now,
    });
    // Bad key, bad instant, missing name, non-object value: all dropped — and
    // dropped BEFORE the cap counts them, or four junk entries would each cost
    // a real agent's tail its place.
    expect(back.agentTool["not a valid id"]).toBeUndefined();
    expect(back.agentTool["a000000000000dead"]).toBeUndefined();
    expect(back.agentTool["a000000000000beef"]).toBeUndefined();
    expect(back.agentTool["a000000000000cafe"]).toBeUndefined();
    expect(Object.keys(back.agentTool).length).toBe(MAX_AGENTS_SEEN);
  });

  test("an oversized mirrored per-agent map keeps the LAST 32 — the running agents', not the stalest", () => {
    // WHICH 32, not how many. `setAgentToolTail` deletes before it sets, so the
    // live map's insertion order is least-recently-ACTIVE first and it sheds
    // from the FRONT; the mirror is `JSON.stringify` of that map, so the file
    // preserves that order. A loader that stopped at the first 32 keys would
    // therefore restore exactly the 32 stalest tails of an oversized file and
    // drop every currently-running agent's — the cap held, and the feature
    // silently stopped working for the agents it exists for.
    const dir = mkdtempSync(join(tmpdir(), "hb-agent-tail-order-"));
    const path = join(dir, "heartbeats.json");
    const now = Date.now();
    // 100 valid entries, oldest-active first: `a…00` is the stalest, `a…63` the
    // one that ran a tool most recently.
    const id = (i: number) => "a" + i.toString().padStart(16, "0");
    const agentTool: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) {
      agentTool[id(i)] = { name: "Read", summary: `f${i}`, atMs: now - (100 - i) * 1_000 };
    }
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        writtenAtMs: now,
        records: [
          {
            host: "macpro", hostVia: "alias", rawHost: "example-laptop",
            sessionId: "agent-tail-order", latest: null, receivedAtMs: null,
            lastEventAtMs: now, hooksFirstSeenMs: now, renderable: true,
            firstSeenMs: now,
            derived: { state: "working", sinceMs: now, toldState: "working", agentTool },
          },
        ],
      }),
    );
    const back = new HeartbeatStore({ path }).find("agent-tail-order")!.derived!.agentTool;
    // Exactly the last 32, in the file's order — so the restored map's own LRU
    // still reads least-recently-active first and the next eviction sheds the
    // right end too.
    const expected = Array.from({ length: MAX_AGENTS_SEEN }, (_, n) => id(100 - MAX_AGENTS_SEEN + n));
    expect(Object.keys(back)).toEqual(expected);
    expect(back[id(99)]!.summary).toBe("f99");
    // ...and the stalest end is gone, including the very first key, which is
    // precisely what a front-truncating loader would have kept.
    expect(back[id(0)]).toBeUndefined();
    expect(back[id(100 - MAX_AGENTS_SEEN - 1)]).toBeUndefined();
  });

  test("a mirrored per-agent tail dated in the FUTURE is clamped, so it can still age out", () => {
    // The age-out is `nowMs - atMs <= IN_TOOL_MAX_AGE_MS`, which a future stamp
    // satisfies FOREVER — negative age is trivially under any bound. Nothing
    // else would ever clear it either: the map's only clearing event is this
    // agent's `SubagentStop`, and an agent whose tail arrived by way of a
    // corrupt (or hand-edited) mirror is not running to send one. So a single
    // bad `atMs` would narrate one tool call for the life of the process and
    // come back on every restart that re-read the file.
    //
    // No skew allowance, unlike `subagentFinish`'s clamp on a sender's
    // `capturedAt`: every legitimate `atMs` here was written by THIS server's
    // own clock, so a mirror ahead of the loader is corruption, not skew.
    const dir = mkdtempSync(join(tmpdir(), "hb-agent-tail-future-"));
    const path = join(dir, "heartbeats.json");
    const now = Date.now();
    const AG = "a00000000000000f0"; // `a` + 16 hex
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        writtenAtMs: now,
        records: [
          {
            host: "macpro", hostVia: "alias", rawHost: "example-laptop",
            sessionId: "agent-tail-future", latest: null, receivedAtMs: null,
            lastEventAtMs: now, hooksFirstSeenMs: now, renderable: true,
            firstSeenMs: now,
            derived: {
              state: "working", sinceMs: now, toldState: "working",
              agentTool: { [AG]: { name: "Edit", summary: "src/x.ts", atMs: now + 1e12 } },
            },
          },
        ],
      }),
    );
    const loadedAtMs = Date.now();
    const back = new HeartbeatStore({ path }).find("agent-tail-future")!.derived!.agentTool;
    // Kept — the entry is otherwise well-formed — but no longer dated 2057.
    expect(back[AG]!.name).toBe("Edit");
    expect(back[AG]!.atMs).toBeLessThanOrEqual(Date.now());
    expect(back[AG]!.atMs).toBeGreaterThanOrEqual(loadedAtMs);
    // ...and therefore ages out on the ordinary bound, which is the whole point.
    expect(liveAgentTools(back, back[AG]!.atMs + 1_000)[AG]).toBeDefined();
    expect(
      liveAgentTools(back, back[AG]!.atMs + IN_TOOL_MAX_AGE_MS + 1)[AG],
    ).toBeUndefined();
  });

  test("a tombstone past its TTL is not resurrected by a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "hb-tomb-"));
    const path = join(dir, "heartbeats.json");
    const now = Date.now();
    const s = new HeartbeatStore({ path });
    const gone = evt({ event: "SessionEnd", reason: "clear" });
    const { rec } = s.upsertFromEvent(gone, ALIAS, now - TOMBSTONE_TTL_MS - 60_000);
    s.setDerived(rec!, applyHookEvent(null, gone, now - TOMBSTONE_TTL_MS - 60_000).next, now - TOMBSTONE_TTL_MS - 60_000);
    s.mirror(now, true);
    expect(new HeartbeatStore({ path }).size).toBe(0);
  });
});
