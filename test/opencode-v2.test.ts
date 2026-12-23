import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  OPENCODE_UNATTRIBUTED_PROJECT,
  readOpencodeTouches,
  readOpencodeUsage,
} from "../src/opencode-ingest";
import { readOpencodePipeline } from "../src/opencode-pipeline";
import { ingestOpencode } from "../src/opencode-scan";
import { SqliteStore } from "../src/store";
import {
  opencodeHandoff,
  opencodeMainFeed,
  opencodePrompts,
  opencodeToolCounts,
  readOpencodeHandoffParts,
  readOpencodeSessionParts,
} from "../src/opencode-drilldown";
import { costForTokens } from "../src/pricing";
import type { IsProjectRoot } from "../src/project";
import { opencodeSchema, readV2OnlyParts } from "../src/opencode-v2";

/**
 * opencode 2.x's tables (`opencode-v2.ts`). SYNTHETIC databases built from the
 * column lists of opencode 2.4.2's real schema (probe 2026-11-27), never rows
 * copied out of a real one. Shapes: an assistant `session_message.data` holds
 * `model.id` and `tokens.{input,output,reasoning,cache}` with no `path`,
 * `modelID` or `total`; a tool part is `{type:"tool", name, state:{status,
 * input, content, metadata, error}, time:{created, ran, completed}}`.
 */

const REPO = "/repo/app";
const ROOTS: IsProjectRoot = (p) => p === REPO || p === "/repo/other";
const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);

const V1_DDL = `
  CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL,
    directory text NOT NULL, title text NOT NULL, version text NOT NULL, time_created integer NOT NULL,
    time_updated integer NOT NULL);
  CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL,
    time_updated integer NOT NULL, data text NOT NULL);
  CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL,
    time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);`;

const V2_DDL = `
  CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL,
    directory text NOT NULL, path text, title text, version text NOT NULL, cost real DEFAULT 0 NOT NULL,
    tokens_input integer DEFAULT 0 NOT NULL, tokens_output integer DEFAULT 0 NOT NULL,
    tokens_reasoning integer DEFAULT 0 NOT NULL, tokens_cache_read integer DEFAULT 0 NOT NULL,
    tokens_cache_write integer DEFAULT 0 NOT NULL, model text, time_created integer NOT NULL,
    time_updated integer NOT NULL);
  CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL,
    seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
  CREATE TABLE session_part (message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL,
    type text NOT NULL, call_id text, time_created integer NOT NULL, time_updated integer NOT NULL,
    data text NOT NULL, PRIMARY KEY (message_id, ordinal));`;

let dir: string;
let path: string;
let db: Database;
let seq = 0;

function open(tables: { v1: boolean; v2: boolean }) {
  db = new Database(path, { create: true });
  if (tables.v1) db.exec(V1_DDL);
  if (tables.v2) db.exec(V2_DDL);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-opencode-v2-"));
  path = join(dir, "opencode.db");
  seq = 0;
});
afterEach(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ v1 rows
function v1Session(id: string, directory: string, parent: string | null = null, created = T0 - 60_000) {
  db.query("INSERT INTO session VALUES (?, 'p', ?, 's', ?, ?, '1', ?, ?)").run(id, parent, directory, `v1 ${id}`, created, created);
}
function v1Assistant(id: string, sid: string, at: number, tokens: object, root = REPO) {
  db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
    id,
    sid,
    at,
    at + 500,
    JSON.stringify({ role: "assistant", modelID: "claude-opus-4.8", path: { root, cwd: root }, time: { created: at }, tokens }),
  );
}

// ------------------------------------------------------------------ v2 rows
function v2Session(id: string, directory: string, parent: string | null = null, created = T0 - 60_000) {
  db.query(
    "INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) VALUES (?, 'p', ?, 's', ?, ?, '2', ?, ?)",
  ).run(id, parent, directory, `v2 ${id}`, created, created);
}
function v2Message(id: string, sid: string, type: string, at: number, data: object) {
  db.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    id,
    sid,
    type,
    ++seq,
    at,
    at + 500,
    JSON.stringify({ time: { created: at, completed: at + 400 }, ...data }),
  );
}
function v2Assistant(id: string, sid: string, at: number, tokens: object, model = "claude-opus-4.8", content: object[] = []) {
  v2Message(id, sid, "assistant", at, { agent: "build", model: { id: model, providerID: "github-copilot" }, content, cost: 0.5, tokens });
}
function v2Part(messageId: string, sid: string, ordinal: number, at: number, data: Record<string, unknown>) {
  db.query("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    messageId,
    sid,
    ordinal,
    String(data.type),
    null,
    at,
    at + 100,
    JSON.stringify(data),
  );
}
function v2Tool(name: string, input: object, extra: { metadata?: object; status?: string; content?: string; error?: object; at?: number } = {}) {
  const at = extra.at ?? T0;
  return {
    type: "tool",
    id: `toolu_${name}_${at}`,
    name,
    state: {
      status: extra.status ?? "completed",
      input,
      ...(extra.content !== undefined ? { content: [{ type: "text", text: extra.content }] } : {}),
      ...(extra.metadata ? { metadata: extra.metadata } : {}),
      ...(extra.error ? { error: extra.error } : {}),
    },
    time: { created: at, ran: at + 10, completed: at + 2000 },
  };
}

const TOK = { input: 100, output: 40, reasoning: 7, cache: { read: 1000, write: 50 } };
const read = (since?: number) =>
  readOpencodeUsage(path, { host: "macpro", isProjectRoot: ROOTS, ...(since !== undefined ? { sinceTimeUpdated: since } : {}) });

describe("fork copies", () => {
  // Both generations hold one: the copy keeps `time.created` under a new id.
  describe.each([
    ["message", { v1: true, v2: false }, v1Session, v1Assistant],
    ["session_message", { v1: false, v2: true }, v2Session, v2Assistant],
  ] as const)("%s", (_table, tables, addSession, addAssistant) => {
    const ids = (rows: { messageId: string }[]) => rows.map((r) => r.messageId).sort();

    test("a message older than its session is a copy; the original and the fork's own turn stay", () => {
      open(tables);
      addSession("ses_a", REPO, null, T0 - 1);
      addAssistant("msg_a", "ses_a", T0, TOK);
      addSession("ses_fork", REPO, null, T0 + 1000);
      addAssistant("msg_copy", "ses_fork", T0, TOK);
      addAssistant("msg_own", "ses_fork", T0 + 2000, TOK);
      const r = read();
      expect(ids(r.rows)).toEqual(["msg_a", "msg_own"]);
      expect(ids(r.forkCopies)).toEqual(["msg_copy"]);
      expect(r.titles.map((t) => t.sessionId).sort()).toEqual(["ses_a", "ses_fork"]);
    });

    test("a message on its session's own millisecond is kept, one millisecond earlier is not", () => {
      open(tables);
      addSession("ses_a", REPO, null, T0);
      addAssistant("msg_equal", "ses_a", T0, TOK);
      addAssistant("msg_before", "ses_a", T0 - 1, TOK);
      expect(ids(read().rows)).toEqual(["msg_equal"]);
    });

    test("a fork of a fork: each model call is read once, from the session it ran in", () => {
      open(tables);
      addSession("ses_a", REPO, null, T0);
      addAssistant("msg_a", "ses_a", T0 + 1, TOK);
      addSession("ses_b", REPO, null, T0 + 10);
      addAssistant("msg_b_copies_a", "ses_b", T0 + 1, TOK);
      addAssistant("msg_b", "ses_b", T0 + 11, TOK);
      addSession("ses_c", REPO, null, T0 + 20);
      addAssistant("msg_c_copies_a", "ses_c", T0 + 1, TOK);
      addAssistant("msg_c_copies_b", "ses_c", T0 + 11, TOK);
      addAssistant("msg_c", "ses_c", T0 + 21, TOK);
      expect(ids(read().rows)).toEqual(["msg_a", "msg_b", "msg_c"]);
    });

    test("a subagent's message is dated against its own session, not its younger or older root", () => {
      open(tables);
      addSession("ses_root", REPO, null, T0 + 1000);
      addSession("ses_child", REPO, "ses_root", T0);
      addAssistant("msg_child", "ses_child", T0 + 1, TOK);
      addSession("ses_late", REPO, "ses_root", T0 + 5000);
      addAssistant("msg_late_copy", "ses_late", T0 + 2000, TOK);
      expect(ids(read().rows)).toEqual(["msg_child"]);
    });

    test("a session with no usable creation time keeps its messages", () => {
      open(tables);
      addSession("ses_a", REPO, null, 9e15);
      addAssistant("msg_a", "ses_a", T0, TOK);
      expect(ids(read().rows)).toEqual(["msg_a"]);
    });

    test("ingest stores no copy, lists no session of copies alone, and titles it at its first own turn", () => {
      open(tables);
      addSession("ses_a", REPO, null, T0);
      addAssistant("msg_a", "ses_a", T0 + 1, TOK);
      addSession("ses_fork", REPO, null, T0 + 10);
      addAssistant("msg_copy", "ses_fork", T0 + 1, TOK);
      const s = new SqliteStore(join(dir, "usage.db"), { host: "macpro", knownHosts: ["macpro"], pathBase: dir });
      const pass = () => ingestOpencode(s, path, { host: "macpro", isProjectRoot: ROOTS, warn: () => {} });
      const fork = () => s.db.query("SELECT created_at AS at FROM session_meta WHERE session_id = 'ses_fork'").get();
      try {
        expect(pass().added).toBe(1);
        expect(fork()).toBeNull();
        addAssistant("msg_own", "ses_fork", T0 + 20, TOK);
        expect(pass().added).toBe(1);
        expect(fork()).toEqual({ at: new Date(T0 + 20).toISOString() });
      } finally {
        s.close();
      }
    });
  });
});

describe("a fork's copied turns in the drill-down", () => {
  const FENCE = "```handoff\nresume here\n```";
  /** One message with a text part, and for an assistant a `bash` call; `column` parts the row's clock from the blob's. */
  const v1Turn = (id: string, sid: string, role: string, at: number, text: string, column = at) => {
    db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(id, sid, column, column, JSON.stringify({ role, time: { created: at } }));
    const parts: object[] = [{ type: "text", text }];
    if (role === "assistant") parts.push({ type: "tool", tool: "bash", state: { status: "completed", input: {}, output: "" } });
    parts.forEach((p, i) =>
      db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(`${id}/${i}`, id, sid, column, column, JSON.stringify(p)));
  };
  const v2Turn = (id: string, sid: string, role: string, at: number, text: string, column = at) => {
    v2Message(id, sid, role, column, { time: { created: at, completed: at + 1 }, ...(role === "user" ? { text } : {}) });
    if (role !== "assistant") return;
    v2Part(id, sid, 0, column, { type: "text", text });
    v2Part(id, sid, 1, column, v2Tool("shell", { command: "ls" }));
  };
  const prompts = (sid: string) => opencodePrompts(readOpencodeSessionParts(path, sid)).prompts.map((p) => [p.text, p.reply]);
  const handoff = (sid: string) => opencodeHandoff(readOpencodeHandoffParts(path, sid)).text;

  describe.each([
    ["message", { v1: true, v2: false }, v1Session, v1Turn],
    ["session_message", { v1: false, v2: true }, v2Session, v2Turn],
  ] as const)("%s", (_table, tables, addSession, turn) => {
    /** `ses_a` ran q1 and printed a handoff; `ses_fork` holds copies of both and one turn of its own. */
    const fork = () => {
      open(tables);
      addSession("ses_a", REPO, null, T0);
      turn("msg_u1", "ses_a", "user", T0 + 1, "q1");
      turn("msg_a1", "ses_a", "assistant", T0 + 2, FENCE);
      addSession("ses_fork", REPO, null, T0 + 1000);
      turn("msg_cu", "ses_fork", "user", T0 + 1, "q1");
      turn("msg_ca", "ses_fork", "assistant", T0 + 2, FENCE);
      turn("msg_u2", "ses_fork", "user", T0 + 2000, "q2");
      turn("msg_a2", "ses_fork", "assistant", T0 + 2001, "a2");
    };

    test("the fork shows its own turn only: prompts, tools, steps, handoff", () => {
      fork();
      const r = readOpencodeSessionParts(path, "ses_fork");
      expect(prompts("ses_fork")).toEqual([["q2", "a2"]]);
      expect(opencodeToolCounts(r)).toEqual({ bash: 1 });
      expect(opencodeMainFeed(r).steps.map((s) => s.kind)).toEqual(["say", "tool"]);
      expect(handoff("ses_fork")).toBeNull();
    });

    test("the session it was forked from keeps every turn", () => {
      fork();
      expect(prompts("ses_a")).toEqual([["q1", FENCE]]);
      expect(handoff("ses_a")).toBe("resume here");
    });

    test("the copies cost nothing against the byte budget", () => {
      fork();
      // Room for either half of the fork's parts, not for both.
      const r = readOpencodeSessionParts(path, "ses_fork", { byteBudget: 250 });
      expect([r.byBytes, r.parts.map((p) => p.messageId)]).toEqual([false, ["msg_u2", "msg_a2", "msg_a2"]]);
    });

    test("a turn on its session's own millisecond is its own, one millisecond earlier is not", () => {
      open(tables);
      addSession("ses_a", REPO, null, T0);
      turn("msg_before", "ses_a", "user", T0 - 1, "before");
      turn("msg_equal", "ses_a", "user", T0, "equal");
      expect(prompts("ses_a")).toEqual([["equal", null]]);
    });

    test("the message's own clock decides, as in the usage reader, not the row's", () => {
      open(tables);
      addSession("ses_a", REPO, null, T0);
      turn("msg_copy", "ses_a", "assistant", T0 - 1, FENCE, T0 + 5);
      turn("msg_own", "ses_a", "user", T0 + 1, "own", T0 - 5);
      expect(prompts("ses_a")).toEqual([["own", null]]);
      expect(handoff("ses_a")).toBeNull();
    });

    test("a subagent older than its root, and a session with no usable creation time, keep their turns", () => {
      open(tables);
      addSession("ses_root", REPO, null, T0 + 1000);
      addSession("ses_child", REPO, "ses_root", T0);
      turn("msg_child", "ses_child", "user", T0 + 1, "child");
      addSession("ses_undated", REPO, null, 9e15);
      turn("msg_u", "ses_undated", "user", T0, "undated");
      expect(prompts("ses_child")).toEqual([["child", null]]);
      expect(prompts("ses_undated")).toEqual([["undated", null]]);
    });
  });

  test("a message whose blob has no clock is dated by its row", () => {
    open({ v1: true, v2: false });
    v1Session("ses_a", REPO, null, T0);
    v1Turn("msg_copy", "ses_a", "user", T0 - 1, "copied");
    v1Turn("msg_own", "ses_a", "user", T0 + 1, "own");
    db.exec(`UPDATE message SET data = '{"role":"user"}'`);
    expect(prompts("ses_a").map((p) => p[0])).toEqual(["own"]);
  });

  test("a database whose `session` has no time_created keeps every turn", () => {
    open({ v1: true, v2: false });
    v1Session("ses_a", REPO, null, T0);
    v1Turn("msg_u", "ses_a", "user", T0 - 1, "q1");
    db.exec("ALTER TABLE session DROP COLUMN time_created");
    expect(prompts("ses_a").map((p) => p[0])).toEqual(["q1"]);
  });

  test("migrated: a session in both generations is dated by its v1 row, as in the usage reader", () => {
    open({ v1: true, v2: true });
    v1Session("ses_a", REPO, null, T0);
    v2Session("ses_a", REPO, null, T0 + 1000);
    v1Turn("msg_v1", "ses_a", "user", T0 + 1, "in v1");
    v2Turn("msg_v2", "ses_a", "user", T0 + 2, "in v2");
    v2Turn("msg_v2_copy", "ses_a", "user", T0 - 1, "copied");
    expect(prompts("ses_a").map((p) => p[0])).toEqual(["in v1", "in v2"]);
  });
});

describe("usage", () => {
  test("a pure v1 database reads as before (no v2 tables, nothing thrown)", () => {
    open({ v1: true, v2: false });
    v1Session("ses_a", REPO);
    v1Assistant("msg_a", "ses_a", T0, { input: 1, output: 2, reasoning: 3, total: 6, cache: { read: 0, write: 0 } });
    const r = read();
    expect(r.rows.map((x) => [x.messageId, x.output, x.project])).toEqual([["msg_a", 5, REPO]]);
    expect(r.watermark).toBe(T0 + 500);
    expect(readOpencodeTouches(path, { host: "macpro" })).toEqual({ files: [], jira: [] });
  });

  test("migrated: the imported copies are not double-counted, the v1 rows win, v2-native rows are added", () => {
    open({ v1: true, v2: true });
    v1Session("ses_old", REPO);
    v1Assistant("msg_old", "ses_old", T0, { input: 10, output: 20, cache: { read: 0, write: 0 } });
    // The import: the same ids in the v2 tables, with numbers that differ (the
    // probe saw 18 assistants turned into compactions and shifted totals).
    v2Session("ses_old", "/elsewhere");
    v2Assistant("msg_old", "ses_old", T0, { input: 999, output: 999, reasoning: 999, cache: { read: 0, write: 0 } }, "gpt-9");
    // v2-native: a new session, and a continuation of the imported one.
    v2Session("ses_new", `${REPO}/src`);
    v2Assistant("msg_new", "ses_new", T0 + 10_000, TOK);
    v2Assistant("msg_cont", "ses_old", T0 + 20_000, TOK);

    const r = read();
    expect(r.rows.map((x) => x.messageId).sort()).toEqual(["msg_cont", "msg_new", "msg_old"]);
    const old = r.rows.find((x) => x.messageId === "msg_old")!;
    expect([old.input, old.output, old.model, old.project]).toEqual([10, 20, "claude-opus-4-8", REPO]);
    // The continuation keys by session_v2.directory — not the v1 session's.
    expect(r.rows.find((x) => x.messageId === "msg_cont")!.project).toBe("/elsewhere");
    // Sessions: the union, v1 winning; the imported copy adds no second title.
    expect(r.titles.map((t) => [t.sessionId, t.title]).sort()).toEqual([
      ["ses_new", "v2 ses_new"],
      ["ses_old", "v1 ses_old"],
    ]);
    // The watermark reads both tables.
    expect(r.watermark).toBe(T0 + 20_500);
    expect(read(T0 + 20_500 + 60 * 60 * 1000 + 1).rows).toEqual([]);
  });

  test("a fresh v2 database with no v1 tables reads, and the watermark comes from session_message", () => {
    open({ v1: false, v2: true });
    v2Session("ses_n", REPO);
    v2Assistant("msg_n", "ses_n", T0, TOK);
    const r = read();
    expect(r.rows).toHaveLength(1);
    expect(r.watermark).toBe(T0 + 500);
    expect(r.titles).toEqual([{ sessionId: "ses_n", title: "v2 ses_n" }]);
  });

  test("v2 row: project from session_v2.directory, model from model.id, output + reasoning, cost from tokens", () => {
    open({ v1: false, v2: true });
    v2Session("ses_n", `${REPO}/deep/dir`);
    v2Assistant("msg_n", "ses_n", T0, TOK);
    const [row] = read().rows;
    expect(row).toMatchObject({
      messageId: "msg_n",
      sessionId: "ses_n",
      agentId: null,
      model: "claude-opus-4-8",
      project: REPO,
      input: 100,
      output: 47,
      cacheRead: 1000,
      cacheWrite5m: 50,
      cacheWrite1h: 0,
      provider: "opencode",
      timestamp: new Date(T0).toISOString(),
    });
    expect(costForTokens(row!.model, row!)).toBeGreaterThan(0);
  });

  test("v2 project key keeps opencodeProjectKey's guards", () => {
    open({ v1: false, v2: true });
    const dirs: Record<string, string> = { s_home: homedir(), s_root: "/", s_plain: "/scratch/not-a-repo", s_rel: "relative/dir" };
    let i = 0;
    for (const [sid, d] of Object.entries(dirs)) {
      v2Session(sid, d);
      v2Assistant(`msg_${sid}`, sid, T0 + i++, TOK);
    }
    const bySession = Object.fromEntries(read().rows.map((r) => [r.sessionId, r.project]));
    expect(bySession).toEqual({
      s_home: OPENCODE_UNATTRIBUTED_PROJECT,
      s_root: OPENCODE_UNATTRIBUTED_PROJECT,
      // Class A's natural fallback, as the Claude side keys a non-repo cwd.
      s_plain: "/scratch/not-a-repo",
      s_rel: OPENCODE_UNATTRIBUTED_PROJECT,
    });
  });

  test("a v2 subagent is filed under its root by session_v2.parent_id", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Session("ses_child", REPO, "ses_root");
    v2Assistant("msg_c", "ses_child", T0, TOK);
    expect(read().rows.map((r) => [r.sessionId, r.agentId])).toEqual([["ses_root", "ses_child"]]);
  });

  test("user, system, synthetic, idle and compaction messages are not usage", () => {
    open({ v1: false, v2: true });
    v2Session("ses_n", REPO);
    for (const t of ["user", "system", "synthetic", "idle", "compaction"]) v2Message(`msg_${t}`, "ses_n", t, T0, { text: "x" });
    expect(read().rows).toEqual([]);
  });
});

describe("touches", () => {
  test("v2 tools map back: input.path, relative metadata.files[].file, shell redirects; errors skipped", () => {
    open({ v1: false, v2: true });
    v2Session("ses_n", REPO);
    v2Message("msg_u", "ses_n", "user", T0 - 1000, { text: "please fix MEADOW-1234" });
    v2Assistant("msg_a", "ses_n", T0, TOK);
    v2Part("msg_a", "ses_n", 0, T0, v2Tool("write", { path: `${REPO}/a.txt`, content: "x" }));
    v2Part("msg_a", "ses_n", 1, T0, v2Tool("read", { path: `${REPO}/r.txt` }));
    v2Part("msg_a", "ses_n", 2, T0, v2Tool("patch", { patchText: "*** Begin Patch" }, { metadata: { files: [{ file: "src/p.ts", status: "modified" }] } }));
    v2Part("msg_a", "ses_n", 3, T0, v2Tool("shell", { command: "echo hi > out.log" }, { metadata: { exit: 0 } }));
    v2Part("msg_a", "ses_n", 4, T0, v2Tool("edit", { path: `${REPO}/denied.txt` }, { status: "error", error: { type: "permission.rejected", message: "no" } }));
    const t = readOpencodeTouches(path, { host: "macpro" });
    expect(t.files.map((f) => [f.path, f.op]).sort()).toEqual([
      [`${REPO}/a.txt`, "write"],
      [`${REPO}/out.log`, "bash"],
      [`${REPO}/r.txt`, "read"],
      [`${REPO}/src/p.ts`, "write"],
    ]);
    expect(t.files.every((f) => f.timestamp === new Date(T0 + 10).toISOString())).toBe(true);
    expect(t.jira).toEqual([{ sessionId: "ses_n", key: "MEADOW-1234" }]);
  });

  test("migrated: imported parts come from v1 only; inline content[] of a v2-only message is read", () => {
    open({ v1: true, v2: true });
    v1Session("ses_old", REPO);
    v1Assistant("msg_old", "ses_old", T0, { input: 1, output: 1, cache: { read: 0, write: 0 } });
    db.query("INSERT INTO part VALUES ('prt_1', 'msg_old', 'ses_old', ?, ?, ?)").run(
      T0,
      T0,
      JSON.stringify({ type: "tool", tool: "write", state: { status: "completed", input: { filePath: `${REPO}/v1.txt` }, time: { start: T0 } } }),
    );
    v2Session("ses_old", REPO);
    // The imported copy carries its parts inline — they must not be read twice.
    v2Assistant("msg_old", "ses_old", T0, TOK, "x", [
      { type: "tool", id: "toolu_1", name: "write", state: { status: "completed", input: { filePath: `${REPO}/v1.txt` } } },
    ]);
    v2Assistant("msg_v2", "ses_old", T0 + 5000, TOK, "x", [v2Tool("write", { path: `${REPO}/inline.txt` }, { at: T0 + 5000 })]);
    const t = readOpencodeTouches(path, { host: "macpro" });
    expect(t.files.map((f) => f.path).sort()).toEqual([`${REPO}/inline.txt`, `${REPO}/v1.txt`]);
  });

  test("J1: a relative input.path is resolved against session_v2.directory; an absolute one passes through", () => {
    open({ v1: false, v2: true });
    v2Session("ses_n", REPO);
    v2Assistant("msg_a", "ses_n", T0, TOK);
    v2Part("msg_a", "ses_n", 0, T0, v2Tool("write", { path: "pages/rel.md", content: "x" }));
    v2Part("msg_a", "ses_n", 1, T0, v2Tool("edit", { path: "notes.txt", oldString: "a", newString: "b" }, {
      metadata: { files: [{ file: "notes.txt", status: "modified" }] },
    }));
    v2Part("msg_a", "ses_n", 2, T0, v2Tool("write", { path: "/elsewhere/abs.md", content: "x" }));
    const t = readOpencodeTouches(path, { host: "macpro" });
    expect(t.files.map((f) => [f.path, f.op]).sort()).toEqual([
      ["/elsewhere/abs.md", "write"],
      [`${REPO}/notes.txt`, "write"],
      [`${REPO}/pages/rel.md`, "write"],
    ]);
  });

  test("J2: a patch's deleted file is no touch; added and modified are, a move under its new name", () => {
    open({ v1: false, v2: true });
    v2Session("ses_n", REPO);
    v2Assistant("msg_a", "ses_n", T0, TOK);
    v2Part("msg_a", "ses_n", 0, T0, v2Tool("patch", { patchText: "*** Begin Patch" }, {
      metadata: {
        files: [
          { file: "pages/del.md", status: "deleted" },
          { file: "pages/added.md", status: "added" },
          { file: "pages/kept.md", status: "modified" },
          { file: "pages/moved.md", status: "modified" },
        ],
      },
    }));
    const t = readOpencodeTouches(path, { host: "macpro" });
    expect(t.files.map((f) => f.path).sort()).toEqual([`${REPO}/pages/added.md`, `${REPO}/pages/kept.md`, `${REPO}/pages/moved.md`]);
  });

  test("J3: a write nested in an execute part is a touch, resolved like a top-level one; a failed one is not", () => {
    open({ v1: false, v2: true });
    v2Session("ses_n", REPO);
    v2Assistant("msg_a", "ses_n", T0, TOK);
    v2Part("msg_a", "ses_n", 0, T0, v2Tool("execute", { code: "await tools.write(...)" }, {
      content: "ok",
      metadata: {
        toolCalls: [
          { tool: "write", status: "completed", input: { path: "/tmp/wx.md", content: "x" } },
          { tool: "edit", status: "completed", input: { path: "src/e.ts", oldString: "a", newString: "b" } },
          { tool: "write", status: "error", input: { path: "denied.md", content: "x" } },
          { tool: "shell", status: "completed", input: { command: "echo hi > out.log" } },
        ],
        truncated: false,
      },
    }));
    const t = readOpencodeTouches(path, { host: "macpro" });
    expect(t.files.map((f) => [f.path, f.op]).sort()).toEqual([
      [`${REPO}/out.log`, "bash"],
      [`${REPO}/src/e.ts`, "write"],
      ["/tmp/wx.md", "write"],
    ]);
    expect(t.files.every((f) => f.timestamp === new Date(T0 + 10).toISOString())).toBe(true);
  });

  test("J3: an execute part held inline in a v2 message's content[] is unwrapped too", () => {
    open({ v1: false, v2: true });
    v2Session("ses_n", REPO);
    v2Assistant("msg_a", "ses_n", T0, TOK, "x", [
      v2Tool("execute", { code: "..." }, { metadata: { toolCalls: [{ tool: "write", status: "completed", input: { path: "in.md" } }] } }),
    ]);
    expect(readOpencodeTouches(path, { host: "macpro" }).files.map((f) => f.path)).toEqual([`${REPO}/in.md`]);
  });
});

describe("pipeline", () => {
  const GATED =
    "# gate: Review floor: reviewed by 1 code-reviewer, empirical; split check: 1 PR — continuing because it is the only one\n" +
    'gh pr merge 41 -R acme/app --squash --subject "Fix it (#41)"';
  const BRIEF = "You are an adversarial code reviewer. Review PR #41 in acme/app.";
  const REPORT = "## Findings\n1. a\n2. b\n\nVerdict: 2 findings — ran bun test";
  const readPipe = () => readOpencodePipeline(path, { host: "macpro", isProjectRoot: ROOTS });

  test("a fresh v2 db: a shell merge mints merge-cmd and merge-ok, through the Claude extractor", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, v2Tool("shell", { command: GATED }, { metadata: { exit: 0 }, content: "✓ Squashed and merged" }));
    const { events } = readPipe();
    expect(events.map((e) => e.kind).sort()).toEqual(["gate-review-floor", "gate-split-check", "merge-cmd", "merge-ok", "verb-flags"]);
    const cmd = events.find((e) => e.kind === "merge-cmd")!;
    expect([cmd.prNumber, cmd.repo, cmd.project, cmd.sessionId, cmd.timestamp]).toEqual([
      41,
      "acme/app",
      REPO,
      "ses_root",
      new Date(T0 + 10).toISOString(),
    ]);
  });

  test("a failed v2 merge (non-zero exit) mints no merge-ok", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, v2Tool("shell", { command: "gh pr merge 3 --squash" }, { metadata: { exit: 1 }, content: "x" }));
    const kinds = readPipe().events.map((e) => e.kind);
    expect(kinds).toContain("merge-cmd");
    expect(kinds).not.toContain("merge-ok");
  });

  test("a reviewer subagent: child from metadata.sessionID, report from the background-result message", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Session("ses_rev", REPO, "ses_root", T0);
    // A second child, so `parent_id` alone cannot name the launch's child.
    v2Session("ses_other", REPO, "ses_root", T0 + 1);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, v2Tool("subagent", { agent: "code-reviewer", prompt: BRIEF, description: "Review" }, {
      metadata: { sessionID: "ses_rev", status: "running" },
      content: "The subagent is working in the background",
    }));
    v2Assistant("msg_r", "ses_rev", T0 + 100, TOK);
    v2Part("msg_r", "ses_rev", 0, T0 + 100, v2Tool("shell", { command: "bun test" }, { metadata: { exit: 0 }, at: T0 + 100 }));
    v2Message("msg_syn", "ses_root", "synthetic", T0 + 60_000, {
      metadata: { source: "subagent", childID: "ses_rev", state: "completed" },
      text: `<background-result kind="subagent" sessionID="ses_rev" state="completed">\n${REPORT}\n</background-result>`,
    });
    const { events, links, runs } = readPipe();
    expect(events.map((e) => [e.kind, e.prNumber])).toEqual([["review-launch", 41]]);
    expect(links.map((l) => [l.agentId, l.agentType])).toEqual([["ses_rev", "code-reviewer"]]);
    expect(runs.map((r) => [r.agentId, r.sessionId, r.findingsCount, r.empirical])).toEqual([["ses_rev", "ses_root", 2, true]]);
  });

  test("with no metadata.sessionID the only child by parent_id is the link; no report yet means no run", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    // Created while the call ran (`time.ran` T0+10 .. `completed` T0+2000), as real children are.
    v2Session("ses_rev", REPO, "ses_root", T0 + 20);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, v2Tool("subagent", { agent: "code-reviewer", prompt: BRIEF, description: "Review" }, { content: "working" }));
    const { links, runs } = readPipe();
    expect(links.map((l) => l.agentId)).toEqual(["ses_rev"]);
    expect(runs).toEqual([]);
  });

  // A reviewer launched at T0 whose report arrives `reportAt` later (fix round 1).
  const lateReviewer = (reportAt: number) => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Session("ses_rev", REPO, "ses_root", T0 + 20);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, v2Tool("subagent", { agent: "code-reviewer", prompt: BRIEF, description: "Review" }, {
      metadata: { sessionID: "ses_rev", status: "running" },
      content: "The subagent is working in the background (sessionID: ses_rev).",
    }));
    v2Message("msg_syn", "ses_root", "synthetic", reportAt, {
      metadata: { source: "subagent", childID: "ses_rev", state: "completed" },
      text: `<background-result kind="subagent" sessionID="ses_rev" state="completed">\n${REPORT}\n</background-result>`,
    });
  };
  const pipeSince = (since: number) => readOpencodePipeline(path, { host: "macpro", isProjectRoot: ROOTS, sinceTimeUpdated: since });

  test("J4: a report landing more than the overlap after the launch mints its run on the tick that reads the report", () => {
    lateReviewer(T0 + 90 * 60_000);
    // The launch's message stopped updating at T0+500; this tick's window starts at T0+20 min.
    const late = pipeSince(T0 + 80 * 60_000);
    expect(late.runs.map((r) => [r.agentId, r.findingsCount])).toEqual([["ses_rev", 2]]);
    // A tick past the report sees nothing new.
    expect(pipeSince(T0 + 90 * 60_000 + 500 + 3_600_000).runs).toEqual([]);
    // A full read mints the same single run.
    expect(readPipe().runs.map((r) => r.agentId)).toEqual(["ses_rev"]);
  });

  test("J4: a follow-up call to the same child shares its one report, so the read offers one run", () => {
    lateReviewer(T0 + 60_000);
    v2Part("msg_a", "ses_root", 1, T0 + 5_000, v2Tool("subagent", { agent: "code-reviewer", prompt: BRIEF, sessionID: "ses_rev" }, {
      metadata: { sessionID: "ses_rev", status: "running" },
      content: "working",
      at: T0 + 5_000,
    }));
    const { links, runs } = readPipe();
    expect(links.map((l) => l.agentId)).toEqual(["ses_rev", "ses_rev"]);
    expect(runs.map((r) => r.agentId)).toEqual(["ses_rev"]);
  });

  test("J4: a late report in a child session mints nothing, as the main loop reads root sessions only", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Session("ses_mid", REPO, "ses_root", T0 - 1_000);
    v2Session("ses_rev", REPO, "ses_mid", T0 + 20);
    v2Assistant("msg_a", "ses_mid", T0, TOK);
    v2Part("msg_a", "ses_mid", 0, T0, v2Tool("subagent", { agent: "code-reviewer", prompt: BRIEF }, {
      metadata: { sessionID: "ses_rev", status: "running" },
      content: "working",
    }));
    v2Message("msg_syn", "ses_mid", "synthetic", T0 + 90 * 60_000, {
      metadata: { source: "subagent", childID: "ses_rev", state: "completed" },
      text: `<background-result kind="subagent" sessionID="ses_rev" state="completed">\n${REPORT}\n</background-result>`,
    });
    expect(pipeSince(T0 + 80 * 60_000).runs).toEqual([]);
  });

  test("J5: a v2 run is stamped at the report's time_created, not at the launch's return", () => {
    const at = T0 + 90 * 60_000;
    lateReviewer(at);
    expect(readPipe().runs.map((r) => r.timestamp)).toEqual([new Date(at).toISOString()]);
    expect(pipeSince(T0 + 80 * 60_000).runs.map((r) => r.timestamp)).toEqual([new Date(at).toISOString()]);
  });

  test("J7: the parent_id fallback skips a child another call's metadata.sessionID names", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Session("ses_explore", REPO, "ses_root", T0 + 20);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, v2Tool("subagent", { agent: "explore", prompt: "find the files" }, {
      metadata: { sessionID: "ses_explore", status: "running" },
      content: "working",
    }));
    v2Part("msg_a", "ses_root", 1, T0, v2Tool("subagent", { agent: "code-reviewer", prompt: BRIEF }, { content: "working" }));
    expect(readPipe().links.map((l) => [l.agentId, l.agentType])).toEqual([]);
  });

  test("J7: an errored call (permission rejected) takes no child by parent_id", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Session("ses_kid", REPO, "ses_root", T0 + 20);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, v2Tool("subagent", { agent: "code-reviewer", prompt: BRIEF }, {
      status: "error",
      error: { message: "permission rejected" },
    }));
    expect(readPipe().links).toEqual([]);
  });

  test("J7: a child created outside the call's run is not its child", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Session("ses_earlier", REPO, "ses_root", T0 - 30_000);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, v2Tool("subagent", { agent: "code-reviewer", prompt: BRIEF }, { content: "working" }));
    expect(readPipe().links).toEqual([]);
  });

  test("J7: a call that names no child is not linked to a sibling another call's result text names", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Session("ses_explore", REPO, "ses_root", T0 + 20);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    // The explore call's child is named only in its result text.
    v2Part("msg_a", "ses_root", 0, T0, v2Tool("subagent", { agent: "explore", prompt: "find the files" }, {
      content: "The subagent is working in the background (sessionID: ses_explore).",
    }));
    v2Part("msg_a", "ses_root", 1, T0, v2Tool("subagent", { agent: "code-reviewer", prompt: BRIEF }, { content: "working" }));
    expect(readPipe().links).toEqual([]);
  });

  test("J7: the child id in the result text links the launch when metadata.sessionID is absent", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Session("ses_rev", REPO, "ses_root", T0 - 5_000);
    v2Session("ses_old", REPO, "ses_root", T0 - 9_000);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, v2Tool("subagent", { agent: "code-reviewer", prompt: BRIEF }, {
      content: "The subagent is working in the background (sessionID: ses_rev).",
    }));
    expect(readPipe().links.map((l) => l.agentId)).toEqual(["ses_rev"]);
  });

  test("assistant prose in a v2 text part mints its gate lines; a compaction message mints nothing", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, { type: "text", text: "verify pass (P3 fix round 1, 2 items): 0 findings, 0 defects (0 injected) — red→green 2/2 — merged" });
    v2Message("msg_c", "ses_root", "compaction", T0 + 1000, { status: "completed", summary: "verify pass (P3 fix round 1, 2 items): 0 findings, 0 defects (0 injected) — red→green 2/2 — merged" });
    const kinds = readPipe().events.map((e) => e.kind);
    expect(kinds).toEqual(["gate-verify"]);
  });

  const execute = (calls: object[], content: string) =>
    v2Tool("execute", { code: "return await tools.shell({ command })" }, {
      content,
      metadata: { toolCalls: calls, truncated: false, ...(calls.some((c: any) => c.status === "error") ? { error: true } : {}) },
    });

  test("J3: a gated merge nested in an execute part mints merge-cmd and its gate lines (never merge-ok: K1)", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, execute([
      { tool: "search", status: "completed", input: { query: "gh" } },
      { tool: "shell", status: "completed", input: { command: GATED } },
    ], "✓ Squashed and merged"));
    const events = readPipe().events;
    expect(events.map((e) => e.kind).sort()).toEqual(["gate-review-floor", "gate-split-check", "merge-cmd", "verb-flags"]);
    const cmd = events.find((e) => e.kind === "merge-cmd")!;
    expect([cmd.prNumber, cmd.repo, cmd.sessionId, cmd.timestamp]).toEqual([41, "acme/app", "ses_root", new Date(T0 + 10).toISOString()]);
  });

  test("J3: a nested merge that failed (status error) mints merge-cmd but no merge-ok", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, execute([{ tool: "shell", status: "error", input: { command: "gh pr merge 3 --squash" } }], "Merge DENIED"));
    const kinds = readPipe().events.map((e) => e.kind);
    expect(kinds).toContain("merge-cmd");
    expect(kinds).not.toContain("merge-ok");
  });

  test("J3: the execute's output is the nested merge's result, so a failure text in it vetoes merge-ok", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, execute(
      [{ tool: "shell", status: "completed", input: { command: "gh pr merge 3 --squash" } }],
      "X Pull request acme/app#3 is not mergeable: the base branch policy prohibits the merge.",
    ));
    const kinds = readPipe().events.map((e) => e.kind);
    expect(kinds).toContain("merge-cmd");
    expect(kinds).not.toContain("merge-ok");
  });
});

describe("drill-down", () => {
  test("a v2 session opens: prompts, tools mapped back, file paths, a handoff; a missing one is not found", () => {
    open({ v1: false, v2: true });
    v2Session("ses_n", REPO);
    v2Message("msg_u", "ses_n", "user", T0 - 1000, { text: "do the thing" });
    v2Assistant("msg_a", "ses_n", T0, TOK);
    v2Part("msg_a", "ses_n", 0, T0, { type: "reasoning", text: "" });
    v2Part("msg_a", "ses_n", 1, T0, v2Tool("shell", { command: "ls", description: "list" }, { metadata: { exit: 0 }, content: "a\nb" }));
    v2Part("msg_a", "ses_n", 2, T0, v2Tool("edit", { path: `${REPO}/x.ts`, oldString: "a", newString: "b" }));
    v2Part("msg_a", "ses_n", 3, T0, v2Tool("subagent", { agent: "explore", description: "look around", prompt: "p" }));
    v2Part("msg_a", "ses_n", 4, T0, { type: "text", text: "done\n\n```handoff\nresume here\n```" });

    const r = readOpencodeSessionParts(path, "ses_n");
    expect(r.found).toBe(true);
    expect(opencodeToolCounts(r)).toEqual({ bash: 1, edit: 1, task: 1 });
    const feed = opencodeMainFeed(r);
    expect(feed.steps.map((s) => (s.kind === "tool" ? `${s.tool}:${s.summary}` : s.kind))).toEqual([
      "bash:list",
      "edit:x.ts",
      "task:look around",
      "say",
    ]);
    expect(feed.thinkTurns).toBe(1);
    expect(feed.files.map((f) => [f.edits])).toEqual([[1]]);
    expect(feed.steps[0]!.durMs).toBe(1990);
    const prompts = opencodePrompts(r).prompts;
    expect(prompts.map((p) => [p.text, p.reply?.slice(0, 4)])).toEqual([["do the thing", "done"]]);
    expect(opencodeHandoff(readOpencodeHandoffParts(path, "ses_n")).text).toBe("resume here");
    expect(readOpencodeSessionParts(path, "ses_missing").found).toBe(false);
  });

  test("migrated: a v1 session continued in v2 shows its v1 parts, then the v2-only ones; a compaction is no handoff", () => {
    open({ v1: true, v2: true });
    v1Session("ses_old", REPO);
    v1Assistant("msg_old", "ses_old", T0, { input: 1, output: 1, cache: { read: 0, write: 0 } });
    db.query("INSERT INTO part VALUES ('prt_1', 'msg_old', 'ses_old', ?, ?, ?)").run(
      T0,
      T0,
      JSON.stringify({ type: "text", text: "from v1", time: { start: T0, end: T0 + 1 } }),
    );
    v2Session("ses_old", REPO);
    v2Assistant("msg_old", "ses_old", T0, TOK, "x", [{ type: "text", text: "imported copy" }]);
    v2Message("msg_c", "ses_old", "compaction", T0 + 1000, { summary: "```handoff\nstale\n```" });
    v2Assistant("msg_v2", "ses_old", T0 + 2000, TOK);
    v2Part("msg_v2", "ses_old", 0, T0 + 2000, { type: "text", text: "from v2" });
    const r = readOpencodeSessionParts(path, "ses_old");
    expect(r.parts.filter((p) => p.type === "text").map((p) => p.data.text)).toEqual(["from v1", "from v2"]);
    expect(opencodeHandoff(readOpencodeHandoffParts(path, "ses_old")).text).toBeNull();
  });

  test("a compaction ends the reply window, as v1's compaction-only turn does", () => {
    open({ v1: false, v2: true });
    v2Session("ses_n", REPO);
    v2Message("msg_u", "ses_n", "user", T0, { text: "q1" });
    v2Assistant("msg_a", "ses_n", T0 + 100, TOK);
    v2Part("msg_a", "ses_n", 0, T0 + 100, { type: "text", text: "a1" });
    v2Message("msg_c", "ses_n", "compaction", T0 + 200, { summary: "the session so far" });
    v2Assistant("msg_b", "ses_n", T0 + 300, TOK);
    v2Part("msg_b", "ses_n", 0, T0 + 300, { type: "text", text: "after" });
    expect(opencodePrompts(readOpencodeSessionParts(path, "ses_n")).prompts.map((p) => [p.text, p.reply])).toEqual([["q1", "a1"]]);
  });

  test("J3: an execute step is followed by its nested calls as steps, and they count as tools", () => {
    open({ v1: false, v2: true });
    v2Session("ses_n", REPO);
    v2Message("msg_u", "ses_n", "user", T0 - 1000, { text: "go" });
    v2Assistant("msg_a", "ses_n", T0, TOK);
    v2Part("msg_a", "ses_n", 0, T0, v2Tool("execute", { code: "..." }, {
      content: "done",
      metadata: {
        toolCalls: [
          { tool: "shell", status: "completed", input: { command: "ls" } },
          { tool: "write", status: "completed", input: { path: "n.md", content: "x" } },
        ],
      },
    }));
    const r = readOpencodeSessionParts(path, "ses_n");
    expect(opencodeToolCounts(r)).toEqual({ execute: 1, bash: 1, write: 1 });
    const steps = opencodeMainFeed(r).steps.filter((s) => s.kind === "tool").map((s) => (s.kind === "tool" ? s.tool : ""));
    expect(steps).toEqual(["execute", "bash", "write"]);
  });

  test("a v2-only session in a migrated database is found (it is not in `session`)", () => {
    open({ v1: true, v2: true });
    v2Session("ses_new", REPO);
    v2Message("msg_u", "ses_new", "user", T0, { text: "hi" });
    expect(readOpencodeSessionParts(path, "ses_new").found).toBe(true);
  });
});

describe("fix round 1 batch 3, J8: a database without a complete opencode schema", () => {
  const readers = {
    usage: () => readOpencodeUsage(path, { host: "macpro", isProjectRoot: ROOTS }),
    touches: () => readOpencodeTouches(path, { host: "macpro" }),
    pipeline: () => readOpencodePipeline(path, { host: "macpro", isProjectRoot: ROOTS }),
    drilldown: () => readOpencodeSessionParts(path, "ses_x"),
  };
  const shapes: [string, string][] = [
    // `message` holds a row a half schema would emit as `opencode:unattributed`.
    [
      "message without session",
      `CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL,
         time_updated integer NOT NULL, data text NOT NULL);
       INSERT INTO message VALUES ('msg_a', 'ses_x', ${T0}, ${T0}, '{"role":"assistant","modelID":"m","time":{"created":${T0}},"tokens":{"input":1,"output":1}}');`,
    ],
    ["session_v2 + session_message without session_part", V2_DDL.replace(/CREATE TABLE session_part[\s\S]*$/, "")],
  ];
  for (const [name, ddl] of shapes) {
    test(`${name}: every reader throws, and the ingest pass skips without a watermark`, () => {
      db = new Database(path, { create: true });
      if (ddl) db.exec(ddl);
      for (const [reader, run] of Object.entries(readers)) {
        expect(run, reader).toThrow(/not an opencode database/);
      }
      const s = new SqliteStore(join(dir, "usage.db"), { host: "macpro", knownHosts: ["macpro"], pathBase: dir });
      try {
        const warned: string[] = [];
        const r = ingestOpencode(s, path, { host: "macpro", isProjectRoot: ROOTS, warn: (l) => warned.push(l) });
        expect(r.skipped).toMatch(/not an opencode database/);
        expect(warned).toEqual([expect.stringContaining("[opencode] skipping this pass")]);
        expect(s.opencodeWatermark(path)).toBeNull();
        expect(s.count()).toBe(0);
      } finally {
        s.close();
      }
    });
  }
});

describe("fix round 1 batch 3, J9: a watermark a v1-only reader stored", () => {
  const H = 60 * 60 * 1000;
  const GATED =
    "# gate: Review floor: reviewed by 1 code-reviewer, empirical; split check: 1 PR — continuing because it is the only one\n" +
    'gh pr merge 41 -R acme/app --squash --subject "Fix it (#41)"';
  /**
   * opencode migrated in place at T0; 2.x wrote a native message at T0 + 1 s
   * while 1.19 kept writing `message` until T0 + 5 h. The store's watermark is
   * that last 1.19 write, stored by a reader that never read `session_message`.
   */
  function migratedWithLateV1Writes(): number {
    open({ v1: true, v2: true });
    v1Session("ses_old", REPO);
    v1Assistant("msg_old", "ses_old", T0 - H, { input: 1, output: 1, total: 2, cache: { read: 0, write: 0 } });
    v2Session("ses_old", REPO);
    v2Assistant("msg_old", "ses_old", T0 - H, { input: 1, output: 1, cache: { read: 0, write: 0 } });
    v2Session("ses_new", REPO);
    v2Assistant("msg_v2native", "ses_new", T0 + 1000, TOK);
    v2Part("msg_v2native", "ses_new", 0, T0 + 1000, v2Tool("write", { path: `${REPO}/native.txt` }, { at: T0 + 1000 }));
    v2Part("msg_v2native", "ses_new", 1, T0 + 1000, v2Tool("shell", { command: GATED }, { at: T0 + 1000, metadata: { exit: 0 }, content: "ok" }));
    v1Assistant("msg_late", "ses_old", T0 + 5 * H, { input: 1, output: 1, total: 2, cache: { read: 0, write: 0 } });
    return T0 + 5 * H + 500;
  }
  const newStore = () => new SqliteStore(join(dir, "usage.db"), { host: "macpro", knownHosts: ["macpro"], pathBase: dir });
  const ingest = (s: SqliteStore) => ingestOpencode(s, path, { host: "macpro", isProjectRoot: ROOTS, warn: () => {} });

  test("the first pass reads the v2-native rows behind it — usage, touches and pipeline — and later passes do not", () => {
    const watermark = migratedWithLateV1Writes();
    const s = newStore();
    try {
      // The row as the v1-only reader wrote it (that reader named only these two columns).
      s.db.query("INSERT INTO opencode_ingest_state (db_path, watermark) VALUES (?, ?)").run(path, watermark);
      const first = ingest(s);
      expect(first.skipped).toBeNull();
      const ids = (s.db.query("SELECT message_id FROM messages ORDER BY message_id").all() as { message_id: string }[]).map((r) => r.message_id);
      expect(ids).toEqual(["msg_late", "msg_v2native"]);
      expect(s.db.query("SELECT path FROM session_files WHERE session_id = 'ses_new'").all()).toEqual([{ path: `${REPO}/native.txt` }]);
      expect(
        (s.db.query("SELECT kind FROM pipeline_event WHERE session_id = 'ses_new' ORDER BY kind").all() as { kind: string }[]).map((r) => r.kind),
      ).toContain("merge-cmd");
      expect(first.watermark).toBe(watermark);
      // Once: the stored row is now v2-aware, so the next pass reads only the overlap.
      expect(s.opencodeIngestState(path)).toEqual({ watermark, v2Aware: true });
      utimesSync(path, 1_700_000_000, 1_700_000_000); // an unchanged file is not read at all
      expect(ingest(s).read).toBe(1);
    } finally {
      s.close();
    }
  });

  test("migration 20 marks every existing watermark row as v1-only", () => {
    expect(SqliteStore.migrationNames()[19]).toBe("opencode-v2-aware");
    const s0 = newStore();
    s0.setOpencodeWatermark(path, 42);
    s0.db.exec("ALTER TABLE opencode_ingest_state DROP COLUMN v2_aware; PRAGMA user_version = 19");
    s0.close();
    const s = newStore();
    try {
      expect(s.opencodeIngestState(path)).toEqual({ watermark: 42, v2Aware: false });
      s.setOpencodeWatermark(path, 43);
      expect(s.opencodeIngestState(path)).toEqual({ watermark: 43, v2Aware: true });
    } finally {
      s.close();
    }
  });
});

describe("fix round 1 batch 4, J6: a text part of an unfinished v2 message", () => {
  const VERIFY = "verify pass (P3 fix round 1, 2 items): 0 findings, 0 defects (0 injected) — red→green 2/2 — merged";
  /** An assistant message with `time.completed` absent: still streaming (or abandoned). */
  function unfinished(id: string, sid: string, at: number) {
    db.query("INSERT INTO session_message VALUES (?, ?, 'assistant', ?, ?, ?, ?)").run(
      id,
      sid,
      ++seq,
      at,
      at + 3000,
      JSON.stringify({ agent: "build", model: { id: "claude-opus-4.8", providerID: "github-copilot" }, content: [], cost: 0, tokens: TOK, time: { created: at } }),
    );
  }
  const textOf = (msgId: string) =>
    [...readV2OnlyParts(db, opencodeSchema(db), {})].find((p) => p.messageId === msgId && p.data.type === "text")!.data;

  test("carries no time.end and mints no gate line; its finished twin keeps its end and mints", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    unfinished("msg_open", "ses_root", T0);
    v2Part("msg_open", "ses_root", 0, T0, { type: "text", text: VERIFY });
    expect(textOf("msg_open").time).toEqual({ start: T0 });
    expect(readOpencodePipeline(path, { host: "macpro", isProjectRoot: ROOTS }).events.map((e) => e.kind)).toEqual([]);

    v2Assistant("msg_done", "ses_root", T0 + 10_000, TOK);
    v2Part("msg_done", "ses_root", 0, T0 + 10_000, { type: "text", text: VERIFY });
    // v2Message writes `time.completed = at + 400`.
    expect(textOf("msg_done").time).toEqual({ start: T0 + 10_000, end: T0 + 10_400 });
    expect(readOpencodePipeline(path, { host: "macpro", isProjectRoot: ROOTS }).events.map((e) => e.kind)).toEqual(["gate-verify"]);
  });

  test("an inline text part of an unfinished message carries no time.end either", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    db.query("INSERT INTO session_message VALUES ('msg_i', 'ses_root', 'assistant', 1, ?, ?, ?)").run(
      T0,
      T0 + 3000,
      JSON.stringify({ model: { id: "x" }, tokens: TOK, content: [{ type: "text", text: VERIFY }], time: { created: T0 } }),
    );
    expect(textOf("msg_i").time).toEqual({ start: T0 });
    expect(readOpencodePipeline(path, { host: "macpro", isProjectRoot: ROOTS }).events).toEqual([]);
  });
});

describe("fix round 1 batch 4, J10: one directory keys alike through v1 and v2", () => {
  const PLAIN = "/scratch/not-a-repo";
  const PROJECT_DDL = `CREATE TABLE project (id text PRIMARY KEY, worktree text NOT NULL, vcs text, name text,
    time_created integer NOT NULL, time_updated integer NOT NULL, sandboxes text NOT NULL);`;
  function project(id: string, worktree: string, vcs: string | null) {
    db.query("INSERT INTO project VALUES (?, ?, ?, NULL, 0, 0, '[]')").run(id, worktree, vcs);
  }
  function v2SessionIn(id: string, projectId: string, directory: string) {
    db.query(
      "INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) VALUES (?, ?, NULL, 's', ?, ?, '2', ?, ?)",
    ).run(id, projectId, directory, `v2 ${id}`, T0 - 60_000, T0 - 60_000);
  }

  test("a vcs-NULL project keys through class B as v1's path.root '/' does; a git project through class A", () => {
    open({ v1: true, v2: true });
    db.exec(PROJECT_DDL);
    project("global", "/", null);
    project("p_plain", PLAIN, null);
    project("p_git", REPO, "git");
    project("p_under", `${REPO}/vendored`, null);
    // v1: opencode 1.x wrote `path.root = "/"` for a non-repo directory, the
    // repository root for one inside a repo.
    v1Session("v1_plain", PLAIN);
    v1Assistant("m_v1_plain", "v1_plain", T0, TOK, "/");
    v1Session("v1_sub", `${REPO}/src`);
    v1Assistant("m_v1_sub", "v1_sub", T0 + 1, TOK, REPO);
    v2SessionIn("v2_plain", "p_plain", PLAIN);
    v2Assistant("m_v2_plain", "v2_plain", T0 + 2, TOK);
    v2SessionIn("v2_sub", "p_git", `${REPO}/src`);
    v2Assistant("m_v2_sub", "v2_sub", T0 + 3, TOK);
    // A vcs-NULL directory under a repository: class B finds the ancestor root.
    v2SessionIn("v2_under", "p_under", `${REPO}/vendored`);
    v2Assistant("m_v2_under", "v2_under", T0 + 4, TOK);
    const byMsg = Object.fromEntries(read().rows.map((r) => [r.messageId, r.project]));
    expect(byMsg).toEqual({
      m_v1_plain: OPENCODE_UNATTRIBUTED_PROJECT,
      m_v2_plain: OPENCODE_UNATTRIBUTED_PROJECT,
      m_v1_sub: REPO,
      m_v2_sub: REPO,
      m_v2_under: REPO,
    });
  });

  test("the translated blob: root '/' for vcs NULL, the directory for git or an unknown project", () => {
    open({ v1: false, v2: true });
    db.exec(PROJECT_DDL);
    project("p_plain", PLAIN, null);
    project("p_git", REPO, "git");
    v2SessionIn("s_plain", "p_plain", PLAIN);
    v2SessionIn("s_git", "p_git", `${REPO}/src`);
    v2SessionIn("s_none", "p_missing", "/scratch/unknown");
    let i = 0;
    for (const sid of ["s_plain", "s_git", "s_none"]) {
      v2Assistant(`m_${sid}`, sid, T0 + i, TOK);
      v2Part(`m_${sid}`, sid, 0, T0 + i++, { type: "text", text: "x" });
    }
    const paths = Object.fromEntries(
      [...readV2OnlyParts(db, opencodeSchema(db), {})].map((p) => [p.sessionId, p.message.path]),
    );
    expect(paths).toEqual({
      s_plain: { root: "/", cwd: PLAIN },
      s_git: { root: `${REPO}/src`, cwd: `${REPO}/src` },
      s_none: { root: "/scratch/unknown", cwd: "/scratch/unknown" },
    });
  });
});

describe("fix round 2 batch 1: calls nested in an execute part", () => {
  const BRIEF = "You are an adversarial code reviewer. Review PR #41 in acme/app.";
  const readPipe = () => readOpencodePipeline(path, { host: "macpro", isProjectRoot: ROOTS });
  const execute = (code: string, calls: object[], content: string, at = T0) =>
    v2Tool("execute", { code }, { content, at, metadata: { toolCalls: calls, truncated: false } });
  const merge = (content: string) => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, execute(
      'await tools.shell({ command: "gh pr merge 41 -R acme/app --squash" })',
      [{ tool: "shell", status: "completed", input: { command: "gh pr merge 41 -R acme/app --squash" } }],
      content,
    ));
    return readPipe().events.map((e) => e.kind).sort();
  };

  // K1: 2.4.2's `tools.shell` does not throw on a non-zero exit, so a failed
  // nested merge is `completed`, and its text is the execute's.
  test("K1: a nested merge whose execute output is `done` mints merge-cmd but no merge-ok", () => {
    expect(merge("done")).toEqual(["merge-cmd", "verb-flags"]);
  });
  test("K1: a nested merge with a success text mints no merge-ok either", () => {
    expect(merge("✓ Squashed and merged pull request acme/app#41")).toEqual(["merge-cmd", "verb-flags"]);
  });

  // K2: the execute's code and each nested call's input name the same key.
  test("K2: a Jira key in an execute's code and its nested shell is one reference", () => {
    open({ v1: false, v2: true });
    v2Session("ses_n", REPO);
    v2Assistant("msg_a", "ses_n", T0, TOK);
    v2Part("msg_a", "ses_n", 0, T0, execute(
      'await tools.shell({ command: "git checkout -b MEADOW-1234" }); await tools.shell({ command: "git push -u origin MEADOW-1234 MEADOW-77" })',
      [
        { tool: "shell", status: "completed", input: { command: "git checkout -b MEADOW-1234" } },
        { tool: "shell", status: "completed", input: { command: "git push -u origin MEADOW-1234 MEADOW-77" } },
      ],
      "ok",
    ));
    // A separate call naming the key again is another reference, a later execute too.
    v2Part("msg_a", "ses_n", 1, T0, v2Tool("shell", { command: "git log MEADOW-1234" }, { metadata: { exit: 0 } }));
    v2Part("msg_a", "ses_n", 2, T0, execute(
      "await tools.shell({ command })",
      [{ tool: "shell", status: "completed", input: { command: "git show MEADOW-1234" } }],
      "ok",
    ));
    const keys = readOpencodeTouches(path, { host: "macpro" }).jira.map((j) => j.key).sort();
    expect(keys).toEqual(["MEADOW-1234", "MEADOW-1234", "MEADOW-1234", "MEADOW-77"]);
  });
  test("K2: a key only a nested call's input names (built in the code) still counts once", () => {
    open({ v1: false, v2: true });
    v2Session("ses_n", REPO);
    v2Assistant("msg_a", "ses_n", T0, TOK);
    v2Part("msg_a", "ses_n", 0, T0, execute(
      'const b = "MEADOW-" + n; await tools.shell({ command: `git checkout -b ${b}` })',
      [
        { tool: "shell", status: "completed", input: { command: "git checkout -b MEADOW-55" } },
        { tool: "shell", status: "completed", input: { command: "git push origin MEADOW-55" } },
      ],
      "ok",
    ));
    expect(readOpencodeTouches(path, { host: "macpro" }).jira.map((j) => j.key)).toEqual(["MEADOW-55"]);
  });

  // K3: a nested call's text is the WHOLE execute output.
  const nestedReviewer = (agent = "opus-finder") => ({
    tool: "subagent",
    status: "completed",
    input: { agent, prompt: BRIEF, description: "Review" },
  });
  test("K3: a nested reviewer after a top-level subagent links to its own child, not the first id in the text", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Session("ses_c1", REPO, "ses_root", T0 + 20);
    v2Session("ses_c2", REPO, "ses_root", T0 + 10_020);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, v2Tool("subagent", { agent: "explore", prompt: "find the files" }, {
      metadata: { sessionID: "ses_c1", status: "running" },
      content: "The subagent is working in the background (sessionID: ses_c1).",
    }));
    v2Part("msg_a", "ses_root", 1, T0 + 10_000, execute(
      "return await tools.subagent({ agent: 'opus-finder', prompt })",
      [nestedReviewer()],
      // The execute's output names the earlier child before its own.
      "Earlier: (sessionID: ses_c1). The subagent is working in the background (sessionID: ses_c2).",
      T0 + 10_000,
    ));
    const { events, links } = readPipe();
    expect(events.filter((e) => e.kind === "review-launch").length).toBe(1);
    expect(links.map((l) => [l.agentId, l.agentType])).toEqual([["ses_c2", "opus-finder"]]);
  });
  test("K3: two nested reviewers in one execute link to nothing rather than both to the first id", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Session("ses_c1", REPO, "ses_root", T0 + 20);
    v2Session("ses_c2", REPO, "ses_root", T0 + 30);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, execute(
      "await tools.subagent(a); await tools.subagent(b)",
      [nestedReviewer(), nestedReviewer("code-reviewer")],
      "working (sessionID: ses_c1)\nworking (sessionID: ses_c2)",
    ));
    const { events, links } = readPipe();
    expect(events.filter((e) => e.kind === "review-launch").length).toBe(2);
    expect(links).toEqual([]);
  });
});

describe("fix round 2 batch 2", () => {
  const BRIEF = "You are an adversarial code reviewer. Review PR #41 in acme/app.";
  const REPORT = "## Findings\n1. a\n2. b\n\nVerdict: 2 findings — ran bun test";
  const report = (sid: string, child: string, id: string, at: number, body: string) =>
    v2Message(id, sid, "synthetic", at, {
      metadata: { source: "subagent", childID: child, state: "completed" },
      text: `<background-result kind="subagent" sessionID="${child}" state="completed">\n${body}\n</background-result>`,
    });

  test("L1: an execute's nested calls are charged their bytes against the drill-down budget", () => {
    open({ v1: false, v2: true });
    v2Session("ses_n", REPO);
    v2Assistant("msg_a", "ses_n", T0, TOK);
    const output = "x".repeat(50_000);
    const part = v2Tool("execute", { code: "..." }, {
      content: output,
      metadata: {
        toolCalls: Array.from({ length: 8 }, (_, i) => ({ tool: "shell", status: "completed", input: { command: `ls ${i}` } })),
      },
    });
    v2Part("msg_a", "ses_n", 0, T0, part);
    // Room for the execute's stored blob and one more copy of its output, not eight.
    const budget = Buffer.byteLength(JSON.stringify(part)) + output.length + 10_000;
    const r = readOpencodeSessionParts(path, "ses_n", { byteBudget: budget });
    expect(r.byBytes).toBe(true);
    expect(opencodeToolCounts(r)).toEqual({ execute: 1, bash: 1 });
  });

  test("L2: a verdict-less follow-up report keeps the earlier report's verdict and its time", () => {
    open({ v1: false, v2: true });
    v2Session("ses_root", REPO);
    v2Session("ses_rev", REPO, "ses_root", T0 + 20);
    v2Assistant("msg_a", "ses_root", T0, TOK);
    v2Part("msg_a", "ses_root", 0, T0, v2Tool("subagent", { agent: "code-reviewer", prompt: BRIEF }, {
      metadata: { sessionID: "ses_rev", status: "running" },
      content: "working",
    }));
    const first = T0 + 90 * 60_000;
    report("ses_root", "ses_rev", "msg_syn1", first, REPORT);
    report("ses_root", "ses_rev", "msg_syn2", T0 + 120 * 60_000, "Done; nothing more to add.");
    const want = [["ses_rev", 2, new Date(first).toISOString()]];
    const shape = (runs: { agentId: string; findingsCount: number | null; timestamp: string }[]) =>
      runs.map((r) => [r.agentId, r.findingsCount, r.timestamp]);
    expect(shape(readOpencodePipeline(path, { host: "macpro", isProjectRoot: ROOTS }).runs)).toEqual(want);
    // The late path, triggered by the follow-up report alone.
    const late = readOpencodePipeline(path, { host: "macpro", isProjectRoot: ROOTS, sinceTimeUpdated: T0 + 110 * 60_000 });
    expect(shape(late.runs)).toEqual(want);
  });

});
