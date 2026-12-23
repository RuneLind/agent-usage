import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, utimesSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageScanner } from "../src/scan";
import {
  grandTotals,
  totalsByProject,
  unknownModelTokens,
} from "../src/aggregate";

const FIXTURES = join(import.meta.dir, "fixtures", "projects");
const ROOTS = new Set([
  "/Users/rune/source/private/torrent-manager",
  "/Users/rune/source/private/aksje-trader",
]);
const opts = { isProjectRoot: (p: string) => ROOTS.has(p) };

describe("UsageScanner over fixtures", () => {
  test("dedupes, skips synthetic/non-usage, and attributes by cwd", () => {
    const s = new UsageScanner(opts);
    s.scan([FIXTURES]);

    // msg_1 (dup), msg_2, msg_3, msg_4, msg_5, msg_6 = 6 unique rows.
    // The duplicate msg_1 and the <synthetic> line are excluded.
    expect(s.rowCount).toBe(6);

    // Latest occurrence of msg_1 wins: the earlier partial write (input 40) is
    // dropped in favor of the final streamed usage (input 100) — matching
    // ccusage's dedup.
    const msg1 = s.rows.get("msg_1 req_1");
    expect(msg1?.input).toBe(100);

    const projects = new Map(totalsByProject([...s.rows.values()]).map((p) => [p.project, p]));

    // torrent-manager gets msg_1, msg_2, msg_3 (subagent), msg_5 (subdir).
    const tm = projects.get("/Users/rune/source/private/torrent-manager")!;
    expect(tm.messages).toBe(4);
    expect(tm.totalTokens).toBe(360 + 95 + 1200 + 40);

    // worktree cwd normalizes to aksje-trader.
    expect(projects.has("/Users/rune/source/private/aksje-trader")).toBe(true);
    // unknown-model cwd has no ancestor root -> its own path.
    expect(projects.has("/Users/rune/source/private/mystery")).toBe(true);
  });

  test("grand totals and cost", () => {
    const s = new UsageScanner(opts);
    s.scan([FIXTURES]);
    const g = grandTotals([...s.rows.values()]);
    expect(g.messages).toBe(6);
    expect(g.totalTokens).toBe(2505);
    // opus rows: 0.003005 + 0.000975 + 0.0007 + 0.0004; haiku: 0.002; zeta: 0
    expect(g.costUSD).toBeCloseTo(0.00708, 8);
  });

  test("unknown model is bucketed, never priced", () => {
    const s = new UsageScanner(opts);
    s.scan([FIXTURES]);
    const unknown = unknownModelTokens([...s.rows.values()]);
    expect(unknown.get("claude-zeta-9")).toBe(750);
  });

  test("collects merged agent links alongside usage rows", () => {
    const s = new UsageScanner(opts);
    s.scan([FIXTURES]);
    // The fixture's Agent launch (subagent_type Explore) and its tool_result
    // (agentId a1) merge into one link keyed by the tool_use id.
    expect(s.agentLinks.get("toolu_a1")).toEqual({
      toolUseId: "toolu_a1",
      agentType: "Explore",
      agentId: "a1",
    });
    // The subagent file's rows carry the agent id from their path.
    expect(s.rows.get("msg_3 req_3")?.agentId).toBe("a1");
  });

  test("re-scan is idempotent (no double counting)", () => {
    const s = new UsageScanner(opts);
    s.scan([FIXTURES]);
    const first = s.rowCount;
    s.scan([FIXTURES]);
    expect(s.rowCount).toBe(first);
  });
});

describe("self-declared agent types (attributionAgent)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-usage-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const assistant = (id: string, extra: Record<string, unknown>) =>
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-07-03T10:00:00.000Z",
      cwd: "/Users/rune/source/private/torrent-manager",
      sessionId: "s1",
      requestId: `req_${id}`,
      message: {
        id,
        model: "claude-opus-4-8",
        usage: { input_tokens: 10, output_tokens: 1 },
      },
      ...extra,
    }) + "\n";

  test("collects one type per agent, from a transcript that never finished", () => {
    const agentDir = join(dir, "s1", "subagents");
    mkdirSync(agentDir, { recursive: true });
    // No parent transcript at all: nothing has written the result half, so
    // agent_links could not possibly type this agent — the point of the field.
    writeFileSync(
      join(agentDir, "agent-a9.jsonl"),
      assistant("m1", { agentId: "a9", attributionAgent: "code-reviewer" }) +
        assistant("m2", { agentId: "a9", attributionAgent: "code-reviewer" }),
    );
    const s = new UsageScanner(opts);
    s.scan([dir]);
    expect(s.agentTypes.get("a9")?.agentType).toBe("code-reviewer");
    expect(s.agentTypes.get("a9")?.finishedAt).toBeUndefined();
    expect(s.agentLinks.size).toBe(0);
  });

  test("a parent's task-notification records when an ASYNC agent returned", () => {
    // The async launch line is NOT a finish: the CLI writes it (status
    // async_launched) the moment the agent starts. What ends the agent is the
    // task-notification, minutes later — so the two must not be confused.
    mkdirSync(join(dir, "p"), { recursive: true });
    // A real subagent id (`a` + 16 hex): the notification branch requires that
    // shape, so a backgrounded shell's short task id can't enter agent_types.
    const aid = "a0123456789abcdef";
    const launch =
      JSON.stringify({
        type: "user",
        timestamp: "2026-07-03T10:00:00.000Z",
        cwd: "/Users/rune/source/private/torrent-manager",
        sessionId: "s1",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1" }] },
        toolUseResult: { agentId: aid, isAsync: true, status: "async_launched" },
      }) + "\n";
    const notification = (id: string, at: string) =>
      JSON.stringify({
        type: "queue-operation",
        operation: "enqueue",
        timestamp: at,
        sessionId: "s1",
        content:
          `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n` +
          "<summary>Agent \"probe\" finished</summary>\n</task-notification>",
      }) + "\n";

    const launched = new UsageScanner(opts);
    writeFileSync(join(dir, "p", "main.jsonl"), launch);
    launched.scan([dir]);
    // The launch alone leaves the agent unfinished — the whole point.
    expect(launched.agentTypes.get(aid)).toBeUndefined();
    expect(launched.agentLinks.get("t1")).toEqual({
      toolUseId: "t1",
      agentType: undefined,
      agentId: aid,
      skill: undefined,
    });

    const done = new UsageScanner(opts);
    writeFileSync(
      join(dir, "p", "main.jsonl"),
      // ...plus a backgrounded Bash finishing in the same transcript, which is
      // a task notification but not an AGENT one and must not land anywhere.
      launch + notification(aid, "2026-07-03T10:05:00.000Z") + notification("b3fpu18dh", "2026-07-03T10:06:00.000Z"),
    );
    done.scan([dir]);
    expect(done.agentTypes.get(aid)?.finishedAt).toBe("2026-07-03T10:05:00.000Z");
    expect(done.agentTypes.get(aid)?.agentType).toBeNull();
    expect([...done.agentTypes.keys()]).toEqual([aid]);
  });

  test("the in-memory link merge keeps every field the SQLite one does", () => {
    // `MapLinkStore` — the DEFAULT link backend, used by every ingest that runs
    // without a DB — rebuilds the record field by field rather than spreading
    // it, so a column that lands on the row and not in that literal is dropped
    // there and nowhere else, invisible to every test that goes through
    // `SqliteStore`. The description was exactly that until this test.
    mkdirSync(join(dir, "p"), { recursive: true });
    const aid = "a0123456789abcdef";
    const launch =
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-07-03T10:00:00.000Z",
        cwd: "/Users/rune/source/private/torrent-manager",
        sessionId: "s1",
        message: {
          content: [
            {
              type: "tool_use",
              id: "t1",
              name: "Agent",
              input: { subagent_type: "opus-finder", description: "review:correctness" },
            },
          ],
        },
      }) + "\n";
    // The RESULT half, carrying nothing but the agent id — the half that must
    // not blank the launch half's fields on its way past. It arrives on a LATER
    // line, which for an async launch is the normal order.
    const result =
      JSON.stringify({
        type: "user",
        timestamp: "2026-07-03T10:00:01.000Z",
        cwd: "/Users/rune/source/private/torrent-manager",
        sessionId: "s1",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1" }] },
        toolUseResult: { agentId: aid, isAsync: true, status: "async_launched" },
      }) + "\n";

    const s = new UsageScanner(opts);
    writeFileSync(join(dir, "p", "main.jsonl"), launch + result);
    s.scan([dir]);
    expect(s.agentLinks.get("t1")).toEqual({
      toolUseId: "t1",
      agentType: "opus-finder",
      agentId: aid,
      skill: undefined,
      description: "review:correctness",
    });

    // ...and in the other order, which is what a launch split across two scan
    // increments looks like: the result half lands alone first, and the launch
    // half fills the rest in without being overwritten by the earlier nulls.
    const s2 = new UsageScanner(opts);
    writeFileSync(join(dir, "p", "main.jsonl"), result);
    s2.scan([dir]);
    writeFileSync(join(dir, "p", "main.jsonl"), result + launch);
    s2.scan([dir]);
    expect(s2.agentLinks.get("t1")?.description).toBe("review:correctness");
    expect(s2.agentLinks.get("t1")?.agentId).toBe(aid);
  });

  test("a RESUMED agent's finish moves forward, it does not stick at the first", () => {
    // 23 of 1043 real task ids carry two terminal notifications more than a
    // minute apart — genuine resumes. Sticking at the first one leaves the
    // recorded finish before the agent's own last row, so `agentLiveState`
    // reads a stopped agent as running for another window.
    mkdirSync(join(dir, "p"), { recursive: true });
    const aid = "a0123456789abcdef";
    const notification = (at: string) =>
      JSON.stringify({
        type: "queue-operation",
        timestamp: at,
        sessionId: "s1",
        content: `<task-notification>\n<task-id>${aid}</task-id>\n<status>completed</status>\n</task-notification>`,
      }) + "\n";
    writeFileSync(
      join(dir, "p", "main.jsonl"),
      notification("2026-07-03T10:05:00.000Z") + notification("2026-07-03T12:05:00.000Z"),
    );
    const s = new UsageScanner(opts);
    s.scan([dir]);
    expect(s.agentTypes.get(aid)?.finishedAt).toBe("2026-07-03T12:05:00.000Z");

    // ...and an OUT-OF-ORDER re-observation of the earlier one never rewinds it.
    writeFileSync(
      join(dir, "p", "main2.jsonl"),
      notification("2026-07-03T10:05:00.000Z"),
    );
    s.scan([dir]);
    expect(s.agentTypes.get(aid)?.finishedAt).toBe("2026-07-03T12:05:00.000Z");
  });

  test("the type and the finish merge without erasing each other", () => {
    const agentDir = join(dir, "s1", "subagents");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(dir, "p"), { recursive: true });
    writeFileSync(
      join(agentDir, "agent-a9.jsonl"),
      assistant("m1", { agentId: "a9", attributionAgent: "Explore" }),
    );
    writeFileSync(
      join(dir, "p", "main.jsonl"),
      JSON.stringify({
        type: "user",
        timestamp: "2026-07-03T10:05:00.000Z",
        sessionId: "s1",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1" }] },
        toolUseResult: { agentId: "a9", status: "completed", agentType: "Explore" },
      }) + "\n",
    );
    const s = new UsageScanner(opts);
    s.scan([dir]);
    expect(s.agentTypes.get("a9")).toEqual({
      agentId: "a9",
      agentType: "Explore",
      finishedAt: "2026-07-03T10:05:00.000Z",
    });
  });

});

describe("incremental offset tracking", () => {
  let dir: string;
  const line = (id: string, input: number) =>
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-07-03T10:00:00.000Z",
      cwd: "/Users/rune/source/private/torrent-manager",
      requestId: `req_${id}`,
      message: {
        id,
        model: "claude-opus-4-8",
        usage: { input_tokens: input, output_tokens: 0 },
      },
    }) + "\n";

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-usage-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("only new appended lines are read on re-scan", () => {
    const file = join(dir, "a.jsonl");
    writeFileSync(file, line("m1", 10));
    const s = new UsageScanner(opts);
    s.scan([dir]);
    expect(s.rowCount).toBe(1);

    // Append a new line; re-scan should pick it up.
    writeFileSync(file, line("m1", 10) + line("m2", 20));
    // Bump mtime forward so the change is detected.
    const later = Date.now() / 1000 + 5;
    // @ts-ignore Bun/node utimesSync
    require("node:fs").utimesSync(file, later, later);
    s.scan([dir]);
    expect(s.rowCount).toBe(2);
  });

  test("latest occurrence wins for a differing-usage duplicate", () => {
    const file = join(dir, "a.jsonl");
    const dup = (ts: string, input: number) =>
      JSON.stringify({
        type: "assistant",
        timestamp: ts,
        cwd: "/Users/rune/source/private/torrent-manager",
        requestId: "req_x",
        message: {
          id: "mx",
          model: "claude-opus-4-8",
          usage: { input_tokens: input, output_tokens: 0 },
        },
      }) + "\n";
    // Earlier partial write then later complete write, same (id, requestId).
    writeFileSync(
      file,
      dup("2026-07-03T10:00:00.000Z", 40) + dup("2026-07-03T10:00:01.000Z", 100),
    );
    const s = new UsageScanner(opts);
    s.scan([dir]);
    expect(s.rowCount).toBe(1);
    expect(s.rows.get("mx req_x")?.input).toBe(100);
  });

  test("file shrink/replace forces a full re-read from offset 0", () => {
    const file = join(dir, "a.jsonl");
    writeFileSync(file, line("m1", 10) + line("m2", 20) + line("m3", 30));
    const s = new UsageScanner(opts);
    s.scan([dir]);
    expect(s.rowCount).toBe(3);

    // Replace with a shorter file whose single line is a brand-new message.
    // Size < stored offset triggers a rescan from 0; dedup keeps it correct.
    writeFileSync(file, line("m4", 40));
    const fs = require("node:fs");
    const past = Date.now() / 1000 - 100; // regress mtime, as temp+rename can
    fs.utimesSync(file, past, past);
    s.scan([dir]);

    // m1..m3 rows remain (already collected), m4 is newly added.
    expect(s.rows.has("m4 req_m4")).toBe(true);
    expect(s.rowCount).toBe(4);
  });

  test("a half-written last line is read again once it is complete", () => {
    const file = join(dir, "a.jsonl");
    const half = line("m2", 20).slice(0, 60);
    writeFileSync(file, line("m1", 10) + half);
    const s = new UsageScanner(opts);
    s.scan([dir]);
    expect([...s.rows.keys()]).toEqual(["m1 req_m1"]);

    writeFileSync(file, line("m1", 10) + line("m2", 20));
    s.scan([dir]);
    expect([...s.rows.keys()]).toEqual(["m1 req_m1", "m2 req_m2"]);
  });

  test("a read that finds only half a line starts there again next time", () => {
    const file = join(dir, "a.jsonl");
    writeFileSync(file, line("m1", 10));
    const s = new UsageScanner(opts);
    s.scan([dir]);

    writeFileSync(file, line("m1", 10) + line("m2", 20).slice(0, 60));
    s.scan([dir]);
    expect([...s.rows.keys()]).toEqual(["m1 req_m1"]);

    writeFileSync(file, line("m1", 10) + line("m2", 20));
    s.scan([dir]);
    expect([...s.rows.keys()]).toEqual(["m1 req_m1", "m2 req_m2"]);
  });

  // The replacement holds other messages than the first file, so what a re-scan
  // collects shows where it started reading.
  test.each([
    ["a same-size file with an older time is read from the start", ["m3", "m4"], -100, ["m3", "m4"]],
    ["a larger file with an older time is read from the start", ["m3", "m4", "m5"], -100, ["m3", "m4", "m5"]],
    ["a larger file with a newer time is read from the old end", ["m3", "m4", "m5"], 100, ["m5"]],
  ])("%s", (_name, ids, mtimeShiftSec, collected) => {
    const file = join(dir, "a.jsonl");
    const write = (messages: string[], sec: number) => {
      writeFileSync(file, messages.map((id) => line(id, 10)).join(""));
      utimesSync(file, sec, sec);
    };
    const now = Math.floor(Date.now() / 1000);
    write(["m1", "m2"], now);
    const s = new UsageScanner(opts);
    s.scan([dir]);
    write(ids, now + mtimeShiftSec);
    s.scan([dir]);
    expect([...s.rows.keys()]).toEqual(["m1", "m2", ...collected].map((id) => `${id} req_${id}`));
  });
});

describe("the LIVE scan path excludes subagent transcripts from the search corpus", () => {
  // The file-level exclusion asserted where it actually runs. The backfill's
  // own suite covers the same rule on the standalone walker, and the two are
  // different code: `scanFile` decides once per file, before a line is read.
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-usage-scan-text-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const prose = (uuid: string, text: string) =>
    JSON.stringify({
      type: "assistant",
      uuid,
      sessionId: "s1",
      cwd: "/Users/rune/source/private/torrent-manager",
      timestamp: "2026-07-03T10:00:00.000Z",
      // Deliberately NOT isSidechain: the flag drop is the other half of the
      // belt-and-braces rule, so leaving it off means only the FILE rule can
      // keep these two out.
      message: {
        id: `im_${uuid}`,
        role: "assistant",
        model: "claude-opus-4-8",
        content: [
          { type: "text", text },
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/never/indexed.ts" } },
        ],
        usage: { input_tokens: 10, output_tokens: 1 },
      },
      requestId: `rq_${uuid}`,
    }) + "\n";

  test("neither layout's agent file contributes a messageText row — but both still bill", () => {
    const project = join(dir, "-Users-rune-source-private-torrent-manager");
    const nested = join(project, "s1", "subagents");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(project, "main.jsonl"), prose("u-main", "main loop prose"));
    // The FLAT macpro layout, and the nested one.
    writeFileSync(join(project, "agent-a01.jsonl"), prose("u-flat", "subagent prose"));
    writeFileSync(join(nested, "chain-1.jsonl"), prose("u-nested", "subagent prose"));

    const s = new UsageScanner(opts);
    s.scan([dir]);

    expect([...s.messageText.values()].map((t) => `${t.uuid}:${t.kind}`).sort()).toEqual([
      "u-main:assistant",
      "u-main:paths",
    ]);
    // ...and the exclusion is the SEARCH sink's alone: a subagent's tokens are
    // exactly as billable as anyone's, so every other sink still read the file.
    expect(s.rowCount).toBe(3);
  });
});
