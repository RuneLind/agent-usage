// scripts/capture-session-heartbeat.sh — WHAT MAKES THE LIVE PANEL POSSIBLE.
//
// Claude Code pipes a JSON blob to the status-line command on every render,
// ~every 10 seconds per open session. That is the only signal on the machine
// that says "this session exists right now" — the transcripts the rest of the
// pipeline reads only describe what a session already finished, minutes later.
// This script condenses each blob to ~300 bytes and POSTs it, and every row on
// the LIVE panel is downstream of that.
//
// The subtle half is the CONDENSING, not the posting: every numeric field is
// type-guarded to null rather than defaulted to 0, because the dashboard renders
// "unknown" differently from "zero" and a blob with no `cost` (API-key auth)
// genuinely has no spend to report — not $0.00 of it.
//
// HERMETIC: `CLAUDE_USAGE_HEARTBEAT_URL` defaults to the LIVE dashboard, so
// `run()` seeds it with a refused loopback address and every test that wants a
// real POST goes through oneShotServer(). See test/capture-env.ts.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cleanupTempDirs,
  DEAD_URL,
  HOST,
  oneShotServer,
  posixBinWithout,
  tempDir,
} from "./capture-env.ts";

const SCRIPT = join(import.meta.dir, "..", "scripts", "capture-session-heartbeat.sh");

const SID = "7f1c2d3e-4b5a-6789-abcd-ef0123456789";

const freshStampDir = () => tempDir("cu-hb-");

// One mkdtemp per spawn, ~70 per run in this file alone — deleted here rather
// than left in $TMPDIR for a suite that runs on every commit.
afterAll(cleanupTempDirs);

async function run(
  stdin: string,
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn({
    cmd: ["/bin/bash", SCRIPT],
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      // Seeded before the spread, so a test that forgets to override it is
      // refused by loopback rather than posting at the live dashboard.
      CLAUDE_USAGE_HEARTBEAT_URL: DEAD_URL,
      // Every beat is throttled against the PREVIOUS one for the same session
      // id, and these tests reuse one id; a fresh stamp dir per run is the
      // reason that works, and 0 makes it explicit for the ones that share a
      // dir on purpose.
      CLAUDE_USAGE_HEARTBEAT_MIN_SECONDS: "0",
      ...env,
      // AFTER the spread, and lazily: as a seed before it, `freshStampDir()`
      // ran on every call and its dir was then thrown away by the caller's
      // override — one leaked mkdtemp per spawn for nothing.
      CLAUDE_USAGE_HEARTBEAT_STAMP_DIR:
        env.CLAUDE_USAGE_HEARTBEAT_STAMP_DIR ?? freshStampDir(),
    },
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, stdout, stderr };
}

/**
 * Run against a one-shot server and report what (if anything) it POSTed.
 *
 * `waitMs` is only spent when NOTHING arrives — the race short-circuits on the
 * first request — and this script's curl is synchronous, so by the time `run()`
 * resolves any POST has been served. The refusal tests pass a small margin so a
 * loop of them stays inside bun's 5s per-test budget.
 */
function capture(payload: unknown, env: Record<string, string> = {}, waitMs = 2000) {
  return oneShotServer(async (url) => {
    // No stamp dir seeded here: `run()` already defaults to a fresh one when
    // the caller supplies none, and seeding it here made a second dir per
    // capture that the spread immediately discarded.
    const r = await run(JSON.stringify(payload), {
      ...env,
      CLAUDE_USAGE_HEARTBEAT_URL: url,
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  }, waitMs);
}

/** capture() tuned for the assertion "it posted nothing". */
const captureNoPost = (payload: unknown, env: Record<string, string> = {}) =>
  capture(payload, env, 400);

/** A status-line blob shaped like the real one. */
const beat = (over: Record<string, unknown> = {}) => ({
  session_id: SID,
  session_name: "ci-gates",
  model: { id: "claude-opus-5", display_name: "Opus 5" },
  workspace: { current_dir: "/Users/rune/source/private/claude-usage" },
  context_window: { remaining_percentage: 73.5, total_input_tokens: 120_000 },
  cost: { total_cost_usd: 4.25, total_duration_ms: 900_000 },
  ...over,
});

describe("capture-session-heartbeat.sh condenses a status-line blob", () => {
  test("a full blob reaches /api/heartbeat with every field the row needs", async () => {
    const { body, path, method, contentType } = await capture(beat());
    expect(path).toBe("/api/probe");
    // `/api/heartbeat` on the live server only matches `req.method === "POST"`
    // (src/server.ts), and this rig's server answers anything — so without
    // these two a `-X PUT` or a `text/plain` edit passes the whole suite while
    // every heartbeat in production falls through to a 404.
    expect(method).toBe("POST");
    expect(contentType).toBe("application/json");
    expect(body).not.toBeNull();
    expect(body!.host).toBe(HOST);
    expect(body!.sessionId).toBe(SID);
    expect(body!.cwd).toBe("/Users/rune/source/private/claude-usage");
    expect(body!.model).toBe("Opus 5");
    expect(body!.sessionName).toBe("ci-gates");
    expect(body!.sessionCostUSD).toBe(4.25);
    // Wall clock, so it is an AGE and never a work signal — the server treats
    // it as such, and it advances on every render even while idle.
    expect(body!.sessionDurationMs).toBe(900_000);
    expect(body!.capturedAt as string).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    // ~300 bytes, as designed: this is sent every ~10s per open session.
    expect(JSON.stringify(body).length).toBeLessThan(600);
  });

  test("contextPct is CONSUMED percent, derived from remaining_percentage", async () => {
    // `remaining_percentage` is the field Claude Code actually populates; the
    // dashboard shows consumed, so the flip happens here rather than in three
    // places downstream.
    const { body } = await capture(beat());
    expect(body!.contextPct).toBeCloseTo(26.5, 5);
  });

  test("...falling back to used_percentage when remaining is absent", async () => {
    const { body } = await capture(
      beat({ context_window: { used_percentage: 31, total_input_tokens: 5 } }),
    );
    expect(body!.contextPct).toBe(31);
  });

  test("contextTokens comes from total_input_tokens, the field holding a NUMBER", async () => {
    // `current_usage` is an OBJECT (a per-category breakdown), so reading it
    // nulled this on every real beat — and summing that breakdown would
    // double-count output tokens rather than fix it.
    const { body } = await capture(beat());
    expect(body!.contextTokens).toBe(120_000);
  });

  test("model falls back to the id when there is no display name", async () => {
    const { body } = await capture(beat({ model: { id: "claude-opus-5" } }));
    expect(body!.model).toBe("claude-opus-5");
  });

  test("cwd falls back to the top-level cwd when workspace is absent", async () => {
    const { body } = await capture(beat({ workspace: undefined, cwd: "/tmp/elsewhere" }));
    expect(body!.cwd).toBe("/tmp/elsewhere");
  });

  test("a MISSING number is null, never 0 — 'unknown' is not 'zero'", async () => {
    // API-key auth sends no `cost` at all. Reporting $0.00 of spend for those
    // sessions would be a wrong number on the panel rather than a blank one.
    const { body } = await capture(
      beat({ cost: undefined, context_window: undefined }),
    );
    expect(body).not.toBeNull();
    expect(body!.sessionCostUSD).toBeNull();
    expect(body!.sessionDurationMs).toBeNull();
    expect(body!.contextPct).toBeNull();
    expect(body!.contextTokens).toBeNull();
  });

  test("a NON-number in a numeric field is nulled rather than forwarded", async () => {
    const { body } = await capture(
      beat({
        cost: { total_cost_usd: "4.25", total_duration_ms: null },
        context_window: { remaining_percentage: "73", total_input_tokens: [] },
      }),
    );
    expect(body!.sessionCostUSD).toBeNull();
    expect(body!.sessionDurationMs).toBeNull();
    expect(body!.contextPct).toBeNull();
    expect(body!.contextTokens).toBeNull();
  });
});

describe("the zmx session name, which comes from the environment", () => {
  test("it is OMITTED — not sent as null — when there is none", async () => {
    // This is the payload every open session sends every ~10s. Absent already
    // means "not under zmx", so a null would be bytes on the wire per beat for
    // no added meaning.
    const { body } = await capture(beat());
    expect("zmxSession" in body!).toBe(false);
  });

  test("it is carried when $ZMX_SESSION is set — this is the attach link", async () => {
    const { body } = await capture(beat(), { ZMX_SESSION: "campaign-pr1" });
    expect(body!.zmxSession).toBe("campaign-pr1");
  });

  test("an OVERSIZE one is DROPPED, and costs the beat nothing", async () => {
    // The only value in the payload not bounded by something the CLI controls,
    // and the beat is read behind a byte cap that answers 413 for the ENTIRE
    // body — so without this guard one runaway env var does not cost the attach
    // link, it costs the row: cost, context and state all stop arriving and the
    // session vanishes from the panel. Dropped rather than truncated, because a
    // cut zmx name names some other session.
    const { body } = await capture(beat(), { ZMX_SESSION: "z".repeat(65) });
    expect(body).not.toBeNull();
    expect("zmxSession" in body!).toBe(false);
    expect(body!.sessionId).toBe(SID);
    // ...and the boundary itself is inclusive.
    const ok = await capture(beat(), { ZMX_SESSION: "z".repeat(64) });
    expect((ok.body!.zmxSession as string).length).toBe(64);
  });
});

describe("the subscription, which the wiring names", () => {
  test("it is carried when set, and OMITTED when not, so an old wiring stays personal", async () => {
    expect((await capture(beat(), { CLAUDE_USAGE_ACCOUNT: "work" })).body!.account).toBe("work");
    expect("account" in (await capture(beat())).body!).toBe(false);
  });

  test("an oversize value is cut, and costs the beat nothing", async () => {
    const { body } = await capture(beat(), { CLAUDE_USAGE_ACCOUNT: "w".repeat(5000) });
    expect(body!.sessionId).toBe(SID);
    expect((body!.account as string).length).toBe(16);
  });
});

describe("it refuses what it cannot trust, and throttles the rest", () => {
  test("no session_id posts nothing", async () => {
    const { body } = await captureNoPost(beat({ session_id: undefined }));
    expect(body).toBeNull();
  });

  test("a hostile session id is refused rather than sanitised", async () => {
    // It is about to become a path component (the stamp file), so a torn or
    // hostile blob is refused outright.
    for (const session_id of ["../../etc/passwd", "a/b", "with space"]) {
      const { body } = await captureNoPost(beat({ session_id }));
      expect(body).toBeNull();
    }
  });

  test("a second beat inside the window is dropped", async () => {
    // Claude Code's render cadence is ~10s, so this trims a burst (a resize, a
    // tab switch, several panes) down to roughly one POST. It is a stamp file,
    // not a lock — the server's own per-session throttle is the real floor.
    const dir = freshStampDir();
    const env = {
      CLAUDE_USAGE_HEARTBEAT_STAMP_DIR: dir,
      CLAUDE_USAGE_HEARTBEAT_MIN_SECONDS: "600",
    };
    const first = await capture(beat(), env);
    expect(first.body).not.toBeNull();
    expect(existsSync(join(dir, SID))).toBe(true);
    const second = await captureNoPost(beat(), env);
    expect(second.body).toBeNull();
  });

  test("a GARBAGE stamp is read as 'never', not as an error", async () => {
    const dir = freshStampDir();
    writeFileSync(join(dir, SID), "corrupt");
    const { body } = await capture(beat(), {
      CLAUDE_USAGE_HEARTBEAT_STAMP_DIR: dir,
      CLAUDE_USAGE_HEARTBEAT_MIN_SECONDS: "600",
    });
    expect(body).not.toBeNull();
    expect(readFileSync(join(dir, SID), "utf8")).toMatch(/^\d+$/);
  });
});

describe("it fails quietly, always", () => {
  test("an UNREACHABLE dashboard is a silent exit 0", async () => {
    // The dashboard is often asleep. Backgrounded off the status line with
    // `--max-time 1`, a refused POST must cost the prompt nothing and say
    // nothing — the heartbeat is only meaningful for ~10 seconds, so it is
    // dropped rather than spooled.
    const r = await run(JSON.stringify(beat()));
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  test("malformed, empty and binary stdin all exit 0 silently", async () => {
    for (const bad of ["", "{", "not json", "null", "[]", '{"session_id": 7}', " ÿ x"]) {
      const r = await run(bad);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
    }
  });

  test("NO JQ and NO CURL are each a silent no-op", async () => {
    for (const missing of [["jq"], ["curl"], ["jq", "curl"]]) {
      const r = await run(JSON.stringify(beat()), { PATH: posixBinWithout(...missing) });
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
    }
  });

  test("a stamp dir it cannot create costs nothing", async () => {
    const r = await run(JSON.stringify(beat()), {
      CLAUDE_USAGE_HEARTBEAT_STAMP_DIR: "/dev/null/not-a-dir",
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  test("a dashboard that ACCEPTS and never answers is bounded by --max-time", async () => {
    // The case a refused connection cannot exercise: the handshake completes
    // and nothing comes back (a swapping or half-deployed host). This runs off
    // the status line every ~10s per open session, so an unbounded curl is not
    // one hang — it is a curl per render accumulating until the machine runs
    // out, which is exactly what the script's header says `--max-time 1` is
    // there to prevent.
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Promise<Response>(() => {}), // accepted, never answered
    });
    try {
      const t0 = Date.now();
      const r = await run(JSON.stringify(beat()), {
        CLAUDE_USAGE_HEARTBEAT_URL: `http://127.0.0.1:${srv.port}/api/heartbeat`,
      });
      const elapsedMs = Date.now() - t0;
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
      // `--max-time 1` plus spawn overhead, kept well inside bun's 5s per-test
      // budget so an unbounded curl fails HERE rather than timing the test out.
      expect(elapsedMs).toBeLessThan(3000);
    } finally {
      srv.stop(true);
    }
    // Explicit budget rather than bun's 5s default: measured ~1.1s here, and an
    // unbounded curl never returns at all, so the cap is what turns that into a
    // named failure instead of a suite that sits there.
  }, 4000);

  test("a dashboard that answers 500 is still a silent exit 0", async () => {
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("boom", { status: 500 }),
    });
    try {
      const r = await run(JSON.stringify(beat()), {
        CLAUDE_USAGE_HEARTBEAT_URL: `http://127.0.0.1:${srv.port}/api/heartbeat`,
      });
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
    } finally {
      srv.stop(true);
    }
  });
});
