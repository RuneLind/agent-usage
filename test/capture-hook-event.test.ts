// scripts/capture-hook-event.sh — THE EXIT-CODE INVARIANT.
//
// This file exists because of an incident, not a hypothesis. During PR 0h a
// hook that exited non-zero BLOCKED EVERY TOOL IN EVERY SESSION on the machine
// — settings.json is host-global and the matcher is `*` — including the tool
// call needed to remove it. Recovery required a shell outside the agent. A
// `PreToolUse` hook that exits 2 blocks the user's tool call by documented
// design, and other non-zero exits surface as errors.
//
// So the contract this script has to keep is not "usually works": it is ALWAYS
// EXIT 0, and NEVER WRITE A BYTE to stdout or stderr (a hook that prints on
// `PreToolUse` is a hook that talks to the model). These tests drive the three
// failure modes that matter — a malformed payload, a missing `jq`, an
// unreachable server — plus the empty and binary-garbage cases, and assert both
// halves of the contract each time.

import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "scripts", "capture-hook-event.sh");

/** An address nothing listens on: port 1 on loopback, refused immediately. */
const DEAD_URL = "http://127.0.0.1:1/api/event";

const GOOD = JSON.stringify({
  session_id: "7f1c2d3e-4b5a-6789-abcd-ef0123456789",
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_use_id: "toolu_01ABC",
  cwd: "/Users/rune/source/private/claude-usage",
});

async function run(
  stdin: string,
  env: Record<string, string> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn({
    cmd: ["/bin/bash", SCRIPT],
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", CLAUDE_USAGE_EVENT_URL: DEAD_URL, ...env },
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, stdout, stderr };
}


// ---------------------------------------------------------------------------
// A fake `ps`/`sysctl` on PATH, so the pid resolution and the registry can be
// driven deterministically. Without one these tests would depend on what the
// machine running them happens to have in its process tree — and since the
// suite is usually run BY a Claude Code session, the ancestor walk really does
// find a live `claude`, which is correct behaviour and a useless assertion.
// ---------------------------------------------------------------------------
const BOOT_SEC = 1783110258;
const LSTART = "Fri Jul  3 22:26:02 2026";
/** ...as it is recorded: whitespace-collapsed, so the two `ps` readings match. */
const LSTART_COLLAPSED = "Fri Jul 3 22:26:02 2026";

/** A bin dir whose `ps` calls `pid` a claude and knows nothing about any other. */
function fakeBin(claudePid: string | null): string {
  const bin = mkdtempSync(join(tmpdir(), "cu-fakebin-"));
  const ps = join(bin, "ps");
  writeFileSync(
    ps,
    `#!/bin/bash
# -o lstart=,comm= -p PID  ->  the facts, when this is the claude we know about.
# -o ppid= -p PID          ->  nothing: the ancestor walk stops immediately.
pid="\${@: -1}"
case "$*" in
  *lstart*)
    if [ -n "${claudePid ?? ""}" ] && [ "$pid" = "${claudePid ?? "-"}" ]; then
      echo "${LSTART}     claude"
      exit 0
    fi
    exit 1 ;;
esac
exit 1
`,
  );
  chmodSync(ps, 0o755);
  const sysctl = join(bin, "sysctl");
  writeFileSync(
    sysctl,
    `#!/bin/bash\necho "{ sec = ${BOOT_SEC}, usec = 673437 } Fri Jul  3 22:24:18 2026"\n`,
  );
  chmodSync(sysctl, 0o755);
  return bin;
}

/** PATH with the fake bin in front of the real one. */
const withFake = (bin: string) => `${bin}:${process.env.PATH ?? ""}`;

describe("capture-hook-event.sh always exits 0 and says nothing", () => {
  test("a well-formed payload against an UNREACHABLE server", async () => {
    // The normal state of this deployment: the mini sleeps, and the mac pro's
    // POSTs are refused. `--max-time 1` plus backgrounding is the whole budget.
    const r = await run(GOOD);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  test("a MALFORMED payload", async () => {
    for (const bad of ["not json at all", "{", "", "null", "[]", '{"session_id": 7}']) {
      const r = await run(bad);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
    }
  });

  test("a payload with a hostile session id, which is refused rather than sent", async () => {
    // It becomes a map key on the server and a path component in PR 7's local
    // registry, so it is charset-checked here as well as there.
    const r = await run(
      JSON.stringify({ session_id: "../../etc/passwd", hook_event_name: "Stop" }),
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("an unknown hook event is dropped without a POST", async () => {
    const r = await run(
      JSON.stringify({ session_id: "abc-123", hook_event_name: "SessionSuspend" }),
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("NO JQ on PATH", async () => {
    // A PATH with a shell and nothing else is the strongest realistic form of
    // the missing-jq case: no jq, no curl, no perl. The script still has to be
    // a no-op rather than an error the CLI surfaces on every tool call.
    const bin = mkdtempSync(join(tmpdir(), "no-jq-"));
    symlinkSync("/bin/bash", join(bin, "bash"));
    const r = await run(GOOD, { PATH: bin });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  test("binary garbage on stdin", async () => {
    const r = await run(" not a payload ÿ");
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });
});

/**
 * Run the script against a one-shot server and return the body it POSTed.
 *
 * Module-scoped since PR 45's review round: the registry tests need it too. A
 * test that asserts something is "not on the wire" has to look at the wire.
 */
async function capture(stdin: string, env: Record<string, string> = {}) {
  let received: unknown = null;
  let resolveGot: () => void;
  const got = new Promise<void>((r) => {
    resolveGot = r;
  });
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      received = await req.json();
      resolveGot();
      return new Response("{}", { headers: { "content-type": "application/json" } });
    },
  });
  try {
    const r = await run(stdin, {
      CLAUDE_USAGE_EVENT_URL: `http://127.0.0.1:${srv.port}/api/event`,
      ...env,
    });
    expect(r.code).toBe(0);
    // The curl is BACKGROUNDED (hooks are synchronous on the tool path), so
    // the POST can land after the script has already exited.
    await Promise.race([got, Bun.sleep(3000)]);
    return received as Record<string, unknown> | null;
  } finally {
    srv.stop(true);
  }
}

describe("the payload it builds", () => {
  test("carries identity, the tool ids, the entrypoint and a millisecond watermark", async () => {
    const before = Date.now();
    const body = await capture(GOOD, {
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_PID: "4242",
      PATH: withFake(fakeBin("4242")),
      CLAUDE_USAGE_REGISTRY_DIR: mkdtempSync(join(tmpdir(), "cu-reg-")),
    });
    expect(body).not.toBeNull();
    expect(body!.sessionId).toBe("7f1c2d3e-4b5a-6789-abcd-ef0123456789");
    expect(body!.event).toBe("PreToolUse");
    // `tool_use_id` is what makes arms pair with their own clears — a set keyed
    // by anything else is corrupted by parallel tool calls.
    expect(body!.toolUseId).toBe("toolu_01ABC");
    expect(body!.toolName).toBe("Bash");
    expect(body!.cwd).toBe("/Users/rune/source/private/claude-usage");
    // The honest headless discriminator: nothing in any hook PAYLOAD
    // distinguishes `claude -p` from a TUI.
    expect(body!.entrypoint).toBe("cli");
    // COMM-VERIFIED (PR 7): `$CLAUDE_PID` is forwarded only once `ps` agrees the
    // process is actually `claude`. See the registry describe below for the
    // case where it is not.
    expect(body!.pid).toBe(4242);
    // MILLISECONDS, from perl — BSD `date` has no %N, and a whole-second
    // watermark cannot order two PreToolUse measured at the same millisecond.
    expect(typeof body!.capturedAt).toBe("number");
    expect(body!.capturedAt as number).toBeGreaterThanOrEqual(before - 1000);
    expect(String(body!.capturedAt).length).toBeGreaterThanOrEqual(13);
    // ~350 bytes, as designed.
    expect(JSON.stringify(body).length).toBeLessThan(600);
  });

  test("carries the subscription the wiring names, and omits it when there is none", async () => {
    expect((await capture(GOOD, { CLAUDE_USAGE_ACCOUNT: "work" }))!.account).toBe("work");
    expect("account" in (await capture(GOOD))!).toBe(false);
    // Kept by the byte guard's last round, which drops every free-text field.
    const big = await capture(JSON.stringify(stuffed("SessionStart", "𝄞")), {
      CLAUDE_USAGE_ACCOUNT: "work",
    });
    expect(big!.account).toBe("work");
    expect(new TextEncoder().encode(JSON.stringify(big)).length).toBeLessThan(4096);
  });

  test("a tool event carries ONE scalar out of tool_input, as the tool tail", async () => {
    // PR 8's tool tail: `Bash: bun test` on the row. It is the one thing taken
    // out of `tool_input`, and it is a SCALAR — the object itself (a whole file
    // on a Write, a patch on an Edit) still never leaves the machine.
    const body = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: "toolu_01ABC",
        tool_input: { command: "bun test", timeout: 120000, description: "run the suite" },
      }),
    );
    expect(body!.toolName).toBe("Bash");
    // `description` beats `command`, REVERSED from the original contract and
    // this is the test that recorded it. The row was more useful saying what
    // RAN — until a real one spent its whole cell on `curl -s
    // "http://127.0.0.1:8787/api/live" -o /tmp/live.json -w "http %{ht`, cut
    // mid-format-string. The model's own one-line summary is what a reader
    // glancing at the panel wanted, and the command is still one hover away
    // (the tail puts the summary in its `title`) and still whole in the agent
    // sheet.
    expect(body!.toolSummary).toBe("run the suite");
    // Still ONE scalar: taking the description must not smuggle the command out
    // alongside it. The object itself never leaves the machine.
    expect(JSON.stringify(body)).not.toContain("bun test");
  });

  test("a Bash call with NO description falls back to the command", async () => {
    // 157 of 157 Bash calls across the four most recent transcripts carried a
    // description when this was measured, but nothing in the CLI's contract
    // promises one — and a tail that vanished on the exception would be worse
    // than the raw command it replaced. The fallback is the rest of the
    // precedence list doing its original job.
    const body = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "bun test", timeout: 120000 },
      }),
    );
    expect(body!.toolSummary).toBe("bun test");
  });

  test("moving description to the front leaves every OTHER tool where it was", async () => {
    // The reorder was justified as "changes Bash and nothing else", and that
    // claim is only true while these tools keep having no `description` in
    // their input. If the CLI ever adds one to Read or Grep, the tail silently
    // changes meaning on those rows and this test is where that shows up.
    const paths = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "PreToolUse",
        tool_name: "Read",
        tool_input: { file_path: "/src/server.ts" },
      }),
    );
    expect(paths!.toolSummary).toBe("/src/server.ts");
    const grep = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "PreToolUse",
        tool_name: "Grep",
        tool_input: { pattern: "toolsThisTurn", path: "src" },
      }),
    );
    expect(grep!.toolSummary).toBe("toolsThisTurn");
    // Task carried `description` before this change too — it has none of the
    // other fields, so it reached the end of the list. Unmoved, now first.
    const task = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "PreToolUse",
        tool_name: "Task",
        tool_input: { description: "review the diff", prompt: "a very long delegation prompt" },
      }),
    );
    expect(task!.toolSummary).toBe("review the diff");
    expect(JSON.stringify(task)).not.toContain("delegation prompt");
  });

  test("the tool summary reads the right field per tool, and is CAPPED at 120", async () => {
    const read = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "PostToolUse",
        tool_name: "Read",
        tool_input: { file_path: "/Users/rune/source/private/claude-usage/src/server.ts" },
      }),
    );
    expect(read!.toolSummary).toBe(
      "/Users/rune/source/private/claude-usage/src/server.ts",
    );

    // A heredoc pasted into a Bash call is thousands of characters. Capping in
    // the SENDER means it costs a few characters of a label rather than the
    // 4 KB ingress refusing the whole event.
    const huge = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "C".repeat(9_000) },
      }),
    );
    expect((huge!.toolSummary as string).length).toBe(120);
    expect(JSON.stringify(huge).length).toBeLessThan(4096);
  });

  test("NEVER forwards prompt, tool_input, tool_response, last_assistant_message or compact_summary", async () => {
    // `compact_summary` was measured at 9,758 bytes on the mini. The payload is
    // BUILT from a dozen scalar fields, so none of this can leak by accident.
    // The tool-tail summary is gated on the three tool hooks, so a `tool_input`
    // riding a `PostCompact` — as it does below — yields nothing at all.
    const fat = JSON.stringify({
      session_id: "abc-123",
      hook_event_name: "PostCompact",
      trigger: "manual",
      compact_summary: "S".repeat(9758),
      prompt: "the user's private prompt",
      tool_input: { command: "cat ~/.ssh/id_ed25519" },
      tool_response: "secret output",
      last_assistant_message: "the model's reply",
      cwd: "/tmp",
    });
    const body = await capture(fat, { CLAUDE_CODE_ENTRYPOINT: "cli" });
    expect(body).not.toBeNull();
    const wire = JSON.stringify(body);
    expect(wire).not.toContain("SSSS");
    expect(wire).not.toContain("private prompt");
    expect(wire).not.toContain("id_ed25519");
    expect(wire).not.toContain("secret output");
    expect(wire).not.toContain("model's reply");
    expect(wire.length).toBeLessThan(400);
  });

  /**
   * Every capped field at once, so one payload can be filled to the brim.
   *
   * `fill` is the character each field is padded with: ASCII for the cap
   * lengths, a two-byte one for the wire-size worst case.
   */
  const stuffed = (event: string, fill: string) => ({
    session_id: "abc-123",
    hook_event_name: event,
    source: fill.repeat(500),
    reason: fill.repeat(500),
    session_title: fill.repeat(5_000),
    cwd: "/very/deep/" + fill.repeat(4_000),
    tool_name: fill.repeat(500),
    tool_use_id: "toolu_" + "A".repeat(500),
    tool_input: { command: fill.repeat(9_000) },
    agent_id: "a" + "b".repeat(500),
    agent_type: fill.repeat(500),
    agent_transcript_path: "/" + fill.repeat(4_000) + "/agent-x.jsonl",
    model: fill.repeat(500),
  });

  test("every free-text field is CAPPED, so an oversize one cannot cost the event", async () => {
    // Measured: a session named with a pasted paragraph produced a 5,000-char
    // `session_title` and a 5.3 KB body, which the 4 KB ingress refused — and
    // the event it refused was the `SessionStart`, so that session got no
    // title, no model and no row until its next prompt. Selecting scalar fields
    // is not by itself a size bound; capping them is.
    //
    // Table-driven over the EVENT, because two fields are gated on it: the tool
    // tail rides the three tool hooks, and the agent transcript path rides
    // `SubagentStop` alone. A cap that only holds on the event that cannot
    // carry the field is not a cap.
    const cases: Array<[string, Record<string, number | null>]> = [
      ["SessionStart", { sessionTitle: 200, cwd: 512, toolName: 64, model: 128,
        source: 32, toolSummary: null, agentTranscriptPath: null }],
      ["PreToolUse", { toolSummary: 120, toolUseId: 128, agentId: 128, agentType: 64,
        agentTranscriptPath: null }],
      // CORROBORATION ONLY (PR 8): the id a finish is filed under is `agent_id`.
      // The path exists so the two can be compared and a disagreement logged —
      // a path-shape rule alone would drop the ~8% of agents whose transcripts
      // sit outside a `/subagents/` layout — and a console.warn cross-check does
      // not get 512 of a 4 KB budget.
      ["SubagentStop", { agentTranscriptPath: 256, agentId: 128, agentType: 64,
        reason: 32, toolSummary: null }],
    ];
    for (const [event, caps] of cases) {
      const body = await capture(JSON.stringify(stuffed(event, "T")), {
        CLAUDE_CODE_ENTRYPOINT: "cli",
      });
      expect(body).not.toBeNull();
      // Comfortably inside EVENT_MAX_BYTES (4096) — the cap the server enforces
      // on Content-Length before it reads a byte.
      expect(JSON.stringify(body).length).toBeLessThan(4096);
      for (const [field, cap] of Object.entries(caps)) {
        if (cap === null) expect(body![field]).toBeNull();
        // ...at exactly the lengths the server's own parser caps to.
        else expect((body![field] as string).length).toBe(cap);
      }
    }
  });

  test("the WORST-CASE body is still under the 4 KB ingress with two-byte characters", async () => {
    // Every cap in this script is a CHARACTER count, and the server's limit is a
    // BYTE count on Content-Length. A Norwegian path plus a Norwegian session
    // title is not exotic on these machines, and it doubles the lot — so the sum
    // of the caps has to clear 4096 with two bytes per character, not one.
    for (const event of ["PreToolUse", "SubagentStop", "SessionStart"]) {
      const body = await capture(JSON.stringify(stuffed(event, "ø")), {
        CLAUDE_CODE_ENTRYPOINT: "cli",
      });
      expect(body).not.toBeNull();
      const bytes = new TextEncoder().encode(JSON.stringify(body)).length;
      expect(bytes).toBeLessThan(4096);
    }
  });

  test("...and with THREE-byte characters, where the caps alone are not enough", async () => {
    // The gap PR 45's review round measured: the caps are codepoints and
    // `EVENT_MAX_BYTES` is bytes, so an all-CJK payload that respects every cap
    // assembled to 4,976 bytes — a 413, which is not a truncated label but the
    // whole event lost, and on a `PreToolUse` that is a tool arm with no clear.
    // The byte guard in the script is what closes it.
    for (const event of ["PreToolUse", "SubagentStop", "SessionStart"]) {
      const body = await capture(JSON.stringify(stuffed(event, "漢")), {
        CLAUDE_CODE_ENTRYPOINT: "cli",
      });
      expect(body).not.toBeNull();
      const bytes = new TextEncoder().encode(JSON.stringify(body)).length;
      expect(bytes).toBeLessThan(4096);
      // Shortened, never sacrificed: the event still says who and what, which
      // is what the state machine reads it for.
      expect(body!.sessionId).toBe("abc-123");
      expect(body!.event).toBe(event);
    }
  });

  test("...and a four-byte payload still converges, having spent the free text", async () => {
    // The worst case UTF-8 has. Round two of the guard drops the free text
    // outright, and what is left — host, session, event, ids, model — cannot
    // reach the limit at any bytes-per-character, so the guard always
    // terminates rather than posting something the ingress will refuse.
    const body = await capture(JSON.stringify(stuffed("SessionStart", "𝄞")), {
      CLAUDE_CODE_ENTRYPOINT: "cli",
    });
    expect(body).not.toBeNull();
    expect(new TextEncoder().encode(JSON.stringify(body)).length).toBeLessThan(4096);
    expect(body!.event).toBe("SessionStart");
  });

  test("a non-object tool_input costs the TAIL and never the event", async () => {
    // `.tool_input.command` is a hard jq ERROR on a string, an array or a
    // number: jq exits 5, the program yields nothing, the body comes back empty
    // and the script posts NOTHING AT ALL. A lost `PreToolUse`/`PostToolUse` is
    // not a missing label, it is a corrupted in-tool set — an arm with no clear
    // pins a finished session `working` for the full age bound.
    for (const toolInput of ['"just a string"', "[1,2]", "42", "true", "null"]) {
      const body = await capture(
        `{"session_id":"abc-123","hook_event_name":"PreToolUse",` +
          `"tool_name":"Bash","tool_use_id":"toolu_01ABC","tool_input":${toolInput}}`,
      );
      expect(body).not.toBeNull();
      expect(body!.event).toBe("PreToolUse");
      // The pairing half of the payload is intact, which is the whole point.
      expect(body!.toolUseId).toBe("toolu_01ABC");
      expect(body!.toolName).toBe("Bash");
      expect(body!.toolSummary).toBeNull();
    }
  });

  test("carries the SubagentStop discriminators, empty agent_type included", async () => {
    // The server ignores `SubagentStop` with an empty `agent_type` entirely (an
    // internal title agent trails almost every Stop with a fresh agent_id), so
    // the field has to arrive for it to be judged on.
    const body = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "SubagentStop",
        agent_id: "abf234d98bcd6336b",
        agent_type: "",
        cwd: "/tmp",
      }),
    );
    expect(body!.agentId).toBe("abf234d98bcd6336b");
    expect(body!.agentType).toBe("");
  });

  test("the agent transcript path rides SubagentStop and NOTHING else", async () => {
    // The comment beside it always claimed "`SubagentStop` only"; now the jq
    // says so too. Its one consumer is a console.warn cross-check on a finish,
    // so a `PreToolUse` paying 256 characters of a 4 KB budget for it would be
    // the field most likely to push a legitimate event over the ingress.
    const path = "/Users/rune/.claude/projects/p/s/subagents/agent-abf234d98bcd6336b.jsonl";
    const stop = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "SubagentStop",
        agent_id: "abf234d98bcd6336b",
        agent_type: "Explore",
        agent_transcript_path: path,
      }),
    );
    expect(stop!.agentTranscriptPath).toBe(path);
    const pre = await capture(
      JSON.stringify({
        session_id: "abc-123",
        hook_event_name: "PreToolUse",
        tool_name: "Task",
        agent_id: "abf234d98bcd6336b",
        agent_transcript_path: path,
      }),
    );
    expect(pre!.agentTranscriptPath).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// THE HOST-LOCAL SESSION REGISTRY (PR 7) — the reaper's only input.
//
// One file per session naming the claude pid that owns it. If the write is
// wrong the reaper is wrong in the worst direction available to it: an entry
// with a pid that was never claude's would reap a live session off the panel,
// and a missing entry means a crashed session is invisible forever.
// ---------------------------------------------------------------------------
describe("the session registry it writes", () => {
  const SID = "7f1c2d3e-4b5a-6789-abcd-ef0123456789";

  /** Run the script against a dead URL with a fresh registry dir, and return it. */
  async function withRegistry(
    payload: unknown,
    claudePid: string | null = "4242",
    env: Record<string, string> = {},
  ): Promise<string> {
    const reg = mkdtempSync(join(tmpdir(), "cu-reg-"));
    const r = await run(JSON.stringify(payload), {
      CLAUDE_PID: "4242",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      PATH: withFake(fakeBin(claudePid)),
      CLAUDE_USAGE_REGISTRY_DIR: reg,
      ...env,
    });
    // The exit-code invariant holds through all of this, always.
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
    return reg;
  }

  const entry = (reg: string, sid = SID) =>
    existsSync(join(reg, sid)) ? readFileSync(join(reg, sid), "utf8") : null;

  test("EVERY event writes the entry — pid, start time and boot generation", async () => {
    // Every event, not just SessionStart: a session already open when the hooks
    // were pasted has to register on its NEXT event, and Claude Code hot-reloads
    // settings.json into running sessions (measured in PR 0h).
    const reg = await withRegistry({
      session_id: SID,
      hook_event_name: "PreToolUse",
      tool_use_id: "toolu_1",
      cwd: "/tmp",
    });
    const text = entry(reg);
    expect(text).not.toBeNull();
    expect(text).toContain("pid=4242");
    // The pid-reuse guard: a live pid alone is not proof, so the start time
    // rides along and the sweep compares it.
    expect(text).toContain(`start=${LSTART_COLLAPSED}`);
    // The reboot guard, from kern.boottime's `sec` — `usec` is deliberately not
    // recorded, because it jitters across sleep/wake.
    // The `sec` field, NOT `usec` — a pattern loose enough to match inside
    // `usec` would record the microseconds as the boot generation, which changes
    // on every boot and on nothing else: every entry would look pre-reboot and
    // every pass would be exempt from the >50% safety valve.
    expect(text).toContain(`boot=${BOOT_SEC}`);
    expect(text).not.toContain("673437");
  });

  test("it is keyed by SESSION ID, never by pid", async () => {
    // `/clear` mints a new session id on the SAME claude process (both ids
    // measured on pid 43437), so pid is many-to-one over sessions and could not
    // name an entry.
    const reg = mkdtempSync(join(tmpdir(), "cu-reg-"));
    const bin = withFake(fakeBin("4242"));
    for (const sid of ["session-one", "session-two"]) {
      await run(JSON.stringify({ session_id: sid, hook_event_name: "Stop" }), {
        CLAUDE_PID: "4242",
        PATH: bin,
        CLAUDE_USAGE_REGISTRY_DIR: reg,
      });
    }
    expect(readdirSync(reg).sort()).toEqual(["session-one", "session-two"]);
  });

  test("a NON-GONE SessionEnd reason KEEPS the entry", async () => {
    // `SessionEnd` is not one event. PR 6 tombstones the record for `clear`,
    // `logout`, `prompt_input_exit` and `other` — and deliberately not for
    // `resume` or `bypass_permissions_disabled`, where the session is still
    // running and its process is still there. Deleting on those un-registered a
    // LIVE session from the reaper's only input, which is the one way to make a
    // later crash permanently invisible.
    const reg = mkdtempSync(join(tmpdir(), "cu-reg-"));
    const bin = withFake(fakeBin("4242"));
    const common = { CLAUDE_PID: "4242", PATH: bin, CLAUDE_USAGE_REGISTRY_DIR: reg };
    await run(JSON.stringify({ session_id: SID, hook_event_name: "Stop" }), common);
    expect(entry(reg)).not.toBeNull();
    for (const reason of ["resume", "bypass_permissions_disabled"]) {
      await run(
        JSON.stringify({ session_id: SID, hook_event_name: "SessionEnd", reason }),
        common,
      );
      expect(entry(reg)).not.toBeNull();
    }
    // ...and a gone reason still does delete it.
    await run(
      JSON.stringify({ session_id: SID, hook_event_name: "SessionEnd", reason: "clear" }),
      common,
    );
    expect(entry(reg)).toBeNull();
  });

  test("SessionEnd DELETES the entry — the session said goodbye", async () => {
    const reg = mkdtempSync(join(tmpdir(), "cu-reg-"));
    const bin = withFake(fakeBin("4242"));
    const common = { CLAUDE_PID: "4242", PATH: bin, CLAUDE_USAGE_REGISTRY_DIR: reg };
    await run(JSON.stringify({ session_id: SID, hook_event_name: "Stop" }), common);
    expect(entry(reg)).not.toBeNull();
    await run(
      JSON.stringify({ session_id: SID, hook_event_name: "SessionEnd", reason: "prompt_input_exit" }),
      common,
    );
    // Nothing left for the reaper to notice. The other deleter is a successful
    // reap; the age sweep backstops both.
    expect(entry(reg)).toBeNull();
    expect(readdirSync(reg)).toEqual([]);
  });

  test("an UNVERIFIED pid is recorded nowhere — not in the entry, not on the wire", async () => {
    // `$CLAUDE_PID` set to something that is not a claude process (a stale
    // export, a future CLI that reuses the name). Recording it anyway would give
    // the reaper a pid whose liveness says nothing about this session — and a
    // pid that HAPPENS to be alive would make the session immortal, while a dead
    // one would reap a live session off the panel.
    const reg = await withRegistry(
      { session_id: SID, hook_event_name: "Stop" },
      // The fake `ps` knows about no pid at all, and its `-o ppid=` returns
      // nothing, so the ancestor walk terminates immediately too.
      null,
    );
    expect(entry(reg)).toBeNull();
    // ...and the second half of the title, actually asserted against the POSTed
    // body rather than assumed: the wire field is null, not the unverified
    // `$CLAUDE_PID`.
    const body = await capture(JSON.stringify({ session_id: SID, hook_event_name: "Stop" }), {
      CLAUDE_PID: "4242",
      PATH: withFake(fakeBin(null)),
      CLAUDE_USAGE_REGISTRY_DIR: mkdtempSync(join(tmpdir(), "cu-reg-")),
    });
    expect(body).not.toBeNull();
    expect(body!.pid).toBeNull();
  });

  test("THE STEADY-STATE FAST PATH: a second event re-verifies nothing", async () => {
    // Hooks are synchronous on the tool path, so every fork here is latency on
    // every tool call. Once the entry names this pid there is nothing left to
    // discover: no `ps`, no `sysctl`, no temp-file dance — just the age sweep's
    // clock.
    const reg = mkdtempSync(join(tmpdir(), "cu-reg-"));
    const payload = JSON.stringify({ session_id: SID, hook_event_name: "PreToolUse" });
    const first = await run(payload, {
      CLAUDE_PID: "4242",
      PATH: withFake(fakeBin("4242")),
      CLAUDE_USAGE_REGISTRY_DIR: reg,
    });
    expect(first.code).toBe(0);
    const written = entry(reg);
    expect(written).toContain("pid=4242");
    const mtimeBefore = statSync(join(reg, SID)).mtimeMs;
    await Bun.sleep(1100);

    // A PATH whose `ps` and `sysctl` REFUSE to answer. On the slow path that
    // means no pid at all (the entry would be left alone and the wire pid would
    // be null); on the fast path neither is consulted, so both still work.
    const hostile = mkdtempSync(join(tmpdir(), "cu-hostile-"));
    for (const name of ["ps", "sysctl"]) {
      writeFileSync(join(hostile, name), `#!/bin/bash
echo "$*" >>"${hostile}/CALLED"
exit 1
`);
      chmodSync(join(hostile, name), 0o755);
    }
    const body = await capture(payload, {
      CLAUDE_PID: "4242",
      PATH: withFake(hostile),
      CLAUDE_USAGE_REGISTRY_DIR: reg,
    });

    // The cached facts carried the wire field...
    expect(body!.pid).toBe(4242);
    // ...the entry is byte-identical, and only its mtime moved.
    expect(entry(reg)).toBe(written);
    expect(statSync(join(reg, SID)).mtimeMs).toBeGreaterThan(mtimeBefore);
    // ...and neither `ps` nor `sysctl` was forked at all.
    expect(existsSync(join(hostile, "CALLED"))).toBe(false);
  });

  test("a pid CHANGE falls back to full verification", async () => {
    // `/clear` keeps the session id on the same process, but a `--resume` in a
    // new terminal is the same id on a NEW pid. The cache is keyed on the pid
    // matching, so that case re-verifies and rewrites rather than pinning the
    // registry to a process that is gone.
    const reg = mkdtempSync(join(tmpdir(), "cu-reg-"));
    const payload = JSON.stringify({ session_id: SID, hook_event_name: "Stop" });
    await run(payload, {
      CLAUDE_PID: "4242",
      PATH: withFake(fakeBin("4242")),
      CLAUDE_USAGE_REGISTRY_DIR: reg,
    });
    expect(entry(reg)).toContain("pid=4242");
    await run(payload, {
      CLAUDE_PID: "5353",
      PATH: withFake(fakeBin("5353")),
      CLAUDE_USAGE_REGISTRY_DIR: reg,
    });
    expect(entry(reg)).toContain("pid=5353");
  });

  test("a registry dir it cannot create costs the POST nothing", async () => {
    // The exit-code invariant again, on the newest failure path: a read-only
    // HOME must not turn a hook into a blocked tool call.
    const r = await run(JSON.stringify({ session_id: SID, hook_event_name: "Stop" }), {
      CLAUDE_PID: "4242",
      PATH: withFake(fakeBin("4242")),
      CLAUDE_USAGE_REGISTRY_DIR: "/dev/null/not-a-dir",
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  test("the entry is moved into place, so a concurrent sweep never reads half of one", async () => {
    // The sweep reads this directory on its own 60 s timer. A half-written entry
    // is one whose `pid` line may be missing, which the reader treats as
    // malformed and skips — silently un-registering a live session until its
    // next event.
    const reg = await withRegistry({ session_id: SID, hook_event_name: "Stop" });
    // No temp files left behind, and the only thing in the dir is the entry.
    expect(readdirSync(reg)).toEqual([SID]);
  });
});
