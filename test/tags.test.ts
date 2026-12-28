import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, utimesSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageScanner } from "../src/scan";
import { AGENT_LINK_LATEST, SqliteStore } from "../src/store";

const FIXTURES = join(import.meta.dir, "fixtures", "skills");
const ROOTS = new Set(["/Users/rune/source/private/torrent-manager"]);
const scanOpts = { isProjectRoot: (p: string) => ROOTS.has(p) };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-tags-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("skill spans and MCP tags over the fixture", () => {
  test("tags rows inside the span; a tool-result user line does not close it", () => {
    const s = new UsageScanner(scanOpts);
    s.scan([FIXTURES]);

    const tags = [...s.messageTags.values()].map(
      (t) => `${t.messageId}:${t.kind}:${t.name}`,
    );
    // sk_a: inside /commit's turn, and it called an MCP tool itself.
    expect(tags).toContain("sk_a:skill:commit");
    expect(tags).toContain("sk_a:mcp:github");
    // sk_b: after the Skill invocation and the (non-boundary) tool_result
    // line — carries BOTH open spans.
    expect(tags).toContain("sk_b:skill:commit");
    expect(tags).toContain("sk_b:skill:code-review");
    // sk_c: after the real user turn — untagged.
    expect(tags.filter((t) => t.startsWith("sk_c"))).toEqual([]);
  });

  test("an agent launched inside a span inherits the innermost skill", () => {
    const s = new UsageScanner(scanOpts);
    s.scan([FIXTURES]);
    expect(s.agentLinks.get("toolu_x")).toEqual({
      toolUseId: "toolu_x",
      agentType: "general-purpose",
      agentId: "a9",
      skill: "code-review",
    });
  });
});

describe("SqliteStore.tagTotals", () => {
  test("skill totals fold direct tags plus inherited subagent rows", () => {
    const store = new SqliteStore(join(dir, "t.db"), { host: "h" });
    const s = new UsageScanner({ ...scanOpts, cursors: store, rows: store, links: store, tags: store });
    s.scan([FIXTURES]);

    const skills = new Map(store.tagTotals("skill").map((t) => [t.name, t]));
    // commit: sk_a (120) + sk_b (240).
    expect(skills.get("commit")!.totalTokens).toBe(120 + 240);
    // code-review: sk_b (240) + the subagent's sk_d (1100), inherited via the
    // launch link's skill.
    expect(skills.get("code-review")!.totalTokens).toBe(240 + 1100);
    expect(skills.get("code-review")!.messages).toBe(2);

    const mcp = store.tagTotals("mcp");
    expect(mcp).toHaveLength(1);
    expect(mcp[0]!.name).toBe("github");
    expect(mcp[0]!.totalTokens).toBe(120);

    // sinceIso filters.
    expect(store.tagTotals("skill", "2026-07-03T10:00:15.000Z").find((t) => t.name === "commit")!.totalTokens).toBe(240);
    store.close();
  });

  /**
   * THE SESSION SCOPE, which nothing pinned until PR 3: deleting the whole
   * `if (sessionId !== undefined)` block left the suite green, so the drill-down
   * could have started folding the WHOLE corpus into one session's card without
   * a single failing test.
   *
   * Two sessions, and each carries a tag on BOTH of the UNION's arms — a direct
   * `message_tags` row and a row that inherits its skill from `agent_links` —
   * because the scoped query filters the two arms separately and an assertion
   * that only reached the direct arm would leave the inherited one unpinned.
   */
  test("tagTotals scoped to a session sees only that session's rows", () => {
    const store = new SqliteStore(join(dir, "scoped.db"), { host: "mini" });
    const row = (
      messageId: string,
      sessionId: string,
      input: number,
      agentId: string | null,
    ) =>
      store.upsert({
        dedupKey: `${messageId} `,
        messageId,
        requestId: null,
        timestamp: "2026-09-01T10:00:00.000Z",
        model: "claude-opus-4-8",
        project: "/srv/example/alpha",
        host: "mini",
        sessionId,
        sourceFile: "/srv/example/transcripts/main.jsonl",
        input,
        output: 0,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        agentId,
      });
    row("m1", "s-one", 100, null);
    row("m2", "s-one", 10, "ag1");
    row("m3", "s-two", 700, null);
    row("m4", "s-two", 900, "ag2");
    // Direct tags: one per session, same NAME, so a leaked row shows up as a
    // wrong number rather than as an extra entry.
    store.upsertTag({ messageId: "m1", requestId: null, kind: "skill", name: "commit" });
    store.upsertTag({ messageId: "m3", requestId: null, kind: "skill", name: "commit" });
    store.upsertTag({ messageId: "m1", requestId: null, kind: "mcp", name: "github" });
    store.upsertTag({ messageId: "m3", requestId: null, kind: "mcp", name: "github" });
    // Inherited tags: the UNION's second arm, one subagent per session.
    store.upsertLink({ toolUseId: "tu1", agentId: "ag1", agentType: "claude", skill: "review" });
    store.upsertLink({ toolUseId: "tu2", agentId: "ag2", agentType: "claude", skill: "review" });
    // AN OPENCODE ROW UNDER THE SAME SESSION ID, by raw SQL because `upsert`
    // writes Claude. Session ids are minted per provider and a collision is not
    // a shape this corpus has, which is exactly why the scoped query's provider
    // predicate is otherwise unpinned: without this row, dropping it from the
    // `scoped` CTE changes nothing anywhere in the suite.
    store.db
      .query(
        `INSERT INTO messages
           (message_id, request_id, timestamp, local_date, model, provider, host,
            project, session_id, source_file,
            input, output, cache_read, cache_write_5m, cache_write_1h, agent_id, corpus)
         VALUES ('m5', '', '2026-09-01T10:00:00.000Z', '2026-09-01', 'gpt-5-codex',
                 'opencode', 'mini', '/srv/example/beta', 's-one',
                 '/srv/example/oc.db', 6000, 0, 0, 0, 0, NULL, 'opencode')`,
      )
      .run();
    store.upsertTag({ messageId: "m5", requestId: null, kind: "skill", name: "commit" });

    const one = new Map(store.tagTotals("skill", undefined, "s-one").map((t) => [t.name, t]));
    expect(one.get("commit")!.totalTokens).toBe(100);
    expect(one.get("review")!.totalTokens).toBe(10);
    const two = new Map(store.tagTotals("skill", undefined, "s-two").map((t) => [t.name, t]));
    expect(two.get("commit")!.totalTokens).toBe(700);
    expect(two.get("review")!.totalTokens).toBe(900);
    expect(store.tagTotals("mcp", undefined, "s-one")).toEqual([
      expect.objectContaining({ name: "github", totalTokens: 100, messages: 1 }),
    ]);
    // The unscoped read still folds both, so the assertions above measure the
    // SCOPE and not an emptier corpus.
    const all = new Map(store.tagTotals("skill").map((t) => [t.name, t]));
    expect(all.get("commit")!.totalTokens).toBe(800);
    expect(all.get("review")!.totalTokens).toBe(910);
    // `sinceIso` and the session scope compose: a bound after every row empties
    // the scoped read rather than falling back to the unscoped one.
    expect(store.tagTotals("skill", "2026-09-02T00:00:00.000Z", "s-one")).toEqual([]);
    // ...and so do the session scope and the PROVIDER one: `s-one` under
    // opencode is a different session's rows, and asking for either must not
    // fold in the other.
    expect(
      new Map(store.tagTotals("skill", undefined, "s-one", "opencode").map((t) => [t.name, t]))
        .get("commit")!.totalTokens,
    ).toBe(6000);
    store.close();
  });

  /**
   * THE REWRITE ITSELF, pinned by the QUERY PLAN — because the answers do not
   * distinguish it. Reverting `tagTotals` to its pre-PR shape leaves every
   * assertion above green: both shapes compute the same numbers, and the whole
   * point of the change is WHICH ROWS SQLITE BUILDS on the way there.
   *
   * The discriminating line is an AUTOMATIC index over `messages`. The pre-PR
   * shape joins the whole table against `agent_links` for the inheritance arm,
   * and SQLite answers that by building a transient index over all of it on
   * every call — `SEARCH m USING AUTOMATIC PARTIAL COVERING INDEX (provider=?
   * AND agent_id=?)` in the plan, with `m` bound to `messages`. On the deployed
   * corpus that is 454,189 rows, per drill-down.
   *
   * NOT A STRING MATCH ON `SCAN m`, which was the gate first written and is not
   * discriminating: neither shape has one. And not a match on "AUTOMATIC"
   * either — the scoped shape has two, over the `scoped` CTE (one session's
   * rows), which is fine. What is asserted is the join of the two: an AUTOMATIC
   * index whose subject is a NAME THE SQL BOUND TO `messages`.
   *
   * The pre-PR SQL is carried here as a copy and run through the same procedure,
   * so the assertion cannot pass by the procedure finding nothing anywhere.
   */
  test("the session-scoped plan builds no automatic index over `messages`", () => {
    const store = new SqliteStore(join(dir, "eqp.db"), { host: "mini" });
    const ins = store.db.query(
      `INSERT INTO messages
         (message_id, request_id, timestamp, local_date, model, provider, host,
          project, session_id, source_file,
          input, output, cache_read, cache_write_5m, cache_write_1h, agent_id)
       VALUES (?, '', '2026-09-01T10:00:00.000Z', '2026-09-01', 'claude-opus-4-8',
               'claude', 'mini', '/p', ?, '/t.jsonl', 1, 0, 0, 0, 0, ?)`,
    );
    // Four sessions, and enough rows that both arms of the UNION have work: the
    // plan is a property of the SQL, but a table SQLite can hold in one page is
    // a fixture where it might decline to build anything at all.
    for (let i = 0; i < 40; i++) {
      ins.run(`m${i}`, `s${i % 4}`, i % 3 === 0 ? `ag${i}` : null);
      if (i % 3 === 0) {
        store.upsertLink({
          toolUseId: `tu${i}`,
          agentId: `ag${i}`,
          agentType: "claude",
          skill: "review",
        });
      }
      if (i % 2 === 0) {
        store.upsertTag({ messageId: `m${i}`, requestId: null, kind: "skill", name: "commit" });
      }
    }

    /** Every name the SQL binds to the `messages` table — its aliases, or the
     *  bare table name where it has none. */
    const messagesNames = (sql: string): Set<string> => {
      const names = new Set<string>();
      const kw = new Set(["where", "group", "order", "join", "on", "left", "inner", "union", "limit"]);
      for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+messages\b(?:\s+(?:AS\s+)?([A-Za-z_]\w*))?/gi)) {
        const alias = m[1];
        names.add(alias && !kw.has(alias.toLowerCase()) ? alias : "messages");
      }
      return names;
    };
    /** Plan lines that build an AUTOMATIC index over one of those names. */
    const autoOverMessages = (sql: string): string[] => {
      const names = messagesNames(sql);
      const plan = store.db
        .query(`EXPLAIN QUERY PLAN ${sql}`)
        .all("skill", "skill", "claude", "s0") as { detail: string }[];
      return plan
        .map((r) => r.detail)
        .filter((d) => {
          if (!d.includes("AUTOMATIC")) return false;
          const subject = /^(?:SEARCH|SCAN)\s+(\S+)/.exec(d)?.[1];
          return subject !== undefined && names.has(subject);
        });
    };

    // THE SQL THE SHIPPED CODE RUNS, captured rather than re-typed.
    const seen: string[] = [];
    const real = store.db.query.bind(store.db);
    (store.db as unknown as { query: unknown }).query = (sql: string) => {
      seen.push(sql);
      return real(sql);
    };
    store.tagTotals("skill", undefined, "s0");
    delete (store.db as unknown as { query?: unknown }).query;
    expect(seen).toHaveLength(1);
    const scopedSql = seen[0]!;
    expect(autoOverMessages(scopedSql)).toEqual([]);
    // ...and the capture really is the scoped shape: `messages` appears once,
    // unaliased, inside the `scoped` CTE. (The pre-PR shape names it `m`, twice.)
    expect(messagesNames(scopedSql)).toEqual(new Set(["messages"]));

    // NON-VACUITY: the same procedure, over the pre-PR SQL, on this fixture.
    const OLD_SQL = `WITH tagged (message_id, request_id, name) AS (
         SELECT message_id, request_id, name FROM message_tags WHERE kind = ?1
         UNION
         SELECT m.message_id, m.request_id, l.skill
         FROM messages m
         JOIN ${AGENT_LINK_LATEST} l
           ON l.agent_id = m.agent_id AND l.skill IS NOT NULL
         WHERE ?2 = 'skill' AND m.provider = ?3
       )
       SELECT t.name AS k, m.model, SUM(m.input) AS input
       FROM messages m
       JOIN tagged t
         ON t.message_id = m.message_id AND t.request_id = m.request_id
       WHERE m.provider = ?3 AND m.session_id = ?4
       GROUP BY t.name, m.model`;
    expect(messagesNames(OLD_SQL)).toEqual(new Set(["m"]));
    expect(autoOverMessages(OLD_SQL)).toEqual([
      "SEARCH m USING AUTOMATIC PARTIAL COVERING INDEX (provider=? AND agent_id=?)",
    ]);
    store.close();
  });
});

describe("open spans survive incremental scans", () => {
  const line = (obj: object) => JSON.stringify(obj) + "\n";
  const usage = (id: string, ts: string) =>
    line({
      type: "assistant",
      timestamp: ts,
      cwd: "/Users/rune/source/private/torrent-manager",
      sessionId: "s1",
      requestId: `rq_${id}`,
      message: { id, model: "claude-opus-4-8", usage: { input_tokens: 10, output_tokens: 1 } },
    });
  const cmd = line({
    type: "user",
    timestamp: "2026-07-03T10:00:00.000Z",
    cwd: "/Users/rune/source/private/torrent-manager",
    sessionId: "s1",
    message: { role: "user", content: "<command-name>/commit</command-name>" },
  });
  const close = line({
    type: "user",
    timestamp: "2026-07-03T10:02:00.000Z",
    cwd: "/Users/rune/source/private/torrent-manager",
    sessionId: "s1",
    message: { role: "user", content: "done" },
  });

  test("a row appended after the first scan still gets the span tag (SQLite cursors)", () => {
    const proj = join(dir, "projects", "p");
    mkdirSync(proj, { recursive: true });
    const file = join(proj, "a.jsonl");
    const store = new SqliteStore(join(dir, "s.db"), { host: "h" });

    writeFileSync(file, cmd + usage("m1", "2026-07-03T10:00:10.000Z"));
    const s1 = new UsageScanner({ ...scanOpts, cursors: store, rows: store, links: store, tags: store });
    s1.scan([join(dir, "projects")]);

    // The turn continues in a later scan — with a FRESH scanner instance, so
    // the open span must round-trip through the persisted cursor.
    appendFileSync(file, usage("m2", "2026-07-03T10:01:00.000Z") + close + usage("m3", "2026-07-03T10:03:00.000Z"));
    const later = Date.now() / 1000 + 5;
    utimesSync(file, later, later);
    const s2 = new UsageScanner({ ...scanOpts, cursors: store, rows: store, links: store, tags: store });
    s2.scan([join(dir, "projects")]);

    const tagged = (
      store.db.query("SELECT message_id FROM message_tags WHERE kind = 'skill' AND name = 'commit' ORDER BY message_id").all() as { message_id: string }[]
    ).map((r) => r.message_id);
    expect(tagged).toEqual(["m1", "m2"]); // m3 is after the closing user turn
    store.close();
  });
});

describe("tag-attribution DB migration", () => {
  test("adds open_skills + agent_links.skill and clears all cursors", () => {
    const dbPath = join(dir, "old.db");
    // Hand-build the agent-attribution-era schema (PR #8): agent_id exists,
    // agent_links has no skill column, cursors has no open_skills.
    const { Database } = require("bun:sqlite");
    const raw = new Database(dbPath, { create: true });
    raw.exec(`CREATE TABLE messages (
      message_id TEXT NOT NULL, request_id TEXT NOT NULL DEFAULT '',
      timestamp TEXT NOT NULL, local_date TEXT NOT NULL, model TEXT NOT NULL,
      host TEXT NOT NULL, project TEXT NOT NULL, session_id TEXT,
      source_file TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL,
      cache_write_1h INTEGER NOT NULL, agent_id TEXT,
      PRIMARY KEY (message_id, request_id));
      CREATE TABLE cursors (file TEXT PRIMARY KEY, offset INTEGER NOT NULL,
        size INTEGER NOT NULL, mtime_ms REAL NOT NULL);
      CREATE TABLE agent_links (tool_use_id TEXT PRIMARY KEY, agent_id TEXT, agent_type TEXT);
      INSERT INTO agent_links VALUES ('t1', 'a1', 'Explore');`);
    raw.query("INSERT INTO cursors VALUES (?, 10, 10, 1)").run("/tree/p/main.jsonl");
    raw.query("INSERT INTO cursors VALUES (?, 10, 10, 1)").run("/tree/p/s/subagents/agent-a1.jsonl");
    raw.close();

    const store = new SqliteStore(dbPath, { host: "h" });
    // ALL cursors cleared (subagents call MCP tools too).
    expect(store.db.query("SELECT COUNT(*) AS n FROM cursors").get()).toEqual({ n: 0 });
    // Existing link survives with a NULL skill; new columns are writable.
    store.upsertLink({ toolUseId: "t1", skill: "commit" });
    const l = store.db.query("SELECT agent_type, skill FROM agent_links WHERE tool_use_id = 't1'").get();
    expect(l).toEqual({ agent_type: "Explore", skill: "commit" });
    store.set("/f.jsonl", { offset: 1, size: 1, mtimeMs: 1, openSkills: ["commit"] });
    expect(store.get("/f.jsonl")!.openSkills).toEqual(["commit"]);
    // Idempotent on reopen.
    store.close();
    const again = new SqliteStore(dbPath, { host: "h" });
    expect(again.get("/f.jsonl")!.openSkills).toEqual(["commit"]);
    again.close();
  });
});
