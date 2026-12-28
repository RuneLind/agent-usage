import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, parseConfig, rootsFromConfig } from "../src/config";
import type { UsageRow } from "../src/parse";
import { corpusOf, type ClaudeAccount } from "../src/providers";
import { withDerivedRepoPaths } from "../src/repo-derive";
import { UsageScanner } from "../src/scan";
import { startServer } from "../src/server";
import { SqliteStore } from "../src/store";

let dir: string;
const open: SqliteStore[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-corpus-"));
});
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  rmSync(dir, { recursive: true, force: true });
});

function newStore(path = join(dir, "usage.db")): SqliteStore {
  const s = new SqliteStore(path, { host: "mini", knownHosts: ["mini", "macpro"] });
  open.push(s);
  return s;
}

function row(messageId: string, account?: ClaudeAccount, over: Partial<UsageRow> = {}): UsageRow {
  return {
    dedupKey: `${messageId} `,
    messageId,
    requestId: null,
    timestamp: "2026-12-28T10:00:00.000Z",
    model: "claude-opus-4-8",
    project: "/srv/example/alpha",
    host: "macpro",
    sessionId: account ? `s-${account}` : "s-personal",
    sourceFile: "/srv/example/t.jsonl",
    input: 100,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
    ...(account ? { account } : {}),
    ...over,
  };
}

const FROM = "2026-12-28T00:00:00.000Z";
const TO = "2026-12-29T00:00:00.000Z";

/** One personal row of 100 tokens; one OLDER and one NEWER work row, 7 in all. */
function seeded(): SqliteStore {
  const s = newStore();
  s.upsert(row("p1"));
  s.upsert(row("w1", "work", { input: 3, timestamp: "2026-12-28T08:00:00.000Z" }));
  s.upsert(row("w2", "work", { input: 4, timestamp: "2026-12-28T12:00:00.000Z", agentId: "ag" }));
  s.upsertTag({ messageId: "w1", requestId: null, kind: "skill", name: "commit" });
  return s;
}

test("corpusOf leaves every pre-account row's value equal to its provider", () => {
  expect(corpusOf("claude")).toBe("claude");
  expect(corpusOf("claude", "personal")).toBe("claude");
  expect(corpusOf("opencode")).toBe("opencode");
  expect(corpusOf("claude", "work")).toBe("claude-work");
});

describe("which reads split by subscription", () => {
  test("overview and quota reads: personal by default, work when asked", () => {
    const s = seeded();
    const both: Array<[string, (c?: string) => number]> = [
      ["grandTotals", (c) => s.grandTotals(c).totalTokens],
      ["dayTotals", (c) => s.dayTotals(c)[0]!.totalTokens],
      ["projectTotals", (c) => s.projectTotals(c)[0]!.totalTokens],
      ["projectSummaries", (c) => s.projectSummaries("2026-12-28", c)[0]!.totalTokens],
      ["totalsForDate", (c) => s.totalsForDate("2026-12-28", c).totalTokens],
      ["usageBetween", (c) => s.usageBetween(FROM, TO, undefined, c).totalTokens],
      ["modelSplit", (c) => s.modelSplit(undefined, c)[0]!.totalTokens],
      ["recentByProjectModel", (c) => s.recentByProjectModel(FROM, TO, undefined, c).projects[0]!.tokens],
      ["agentTypeTotals", (c) => s.agentTypeTotals(undefined, undefined, c).reduce((n, a) => n + a.totalTokens, 0)],
      ["recentByModelBuckets", (c) =>
        s.recentByModelBuckets(FROM, TO, 60, undefined, c).buckets.reduce(
          (n, b) => n + Object.values(b.models).reduce((m, u) => m + u.tokens, 0), 0)],
      ["hourTotalsByProject", (c) =>
        s.hourTotalsByProject({ from: FROM, provider: c }).reduce((n, h) => n + h.totalTokens, 0)],
    ];
    for (const [name, read] of both) {
      expect([name, read(), read("claude-work")]).toEqual([name, 100, 7]);
    }
    expect(s.activityRows(FROM, TO)).toHaveLength(1);
    expect(s.activityRows(FROM, TO, "claude-work")).toHaveLength(2);
    expect(s.delegationByModel(FROM, TO).reduce((n, d) => n + d.messages, 0)).toBe(1);
    expect(s.delegationByModel(FROM, TO, "claude-work").reduce((n, d) => n + d.messages, 0)).toBe(2);
    expect(s.tagTotals("skill")).toEqual([]);
    expect(s.tagTotals("skill", undefined, undefined, "claude-work")[0]!.totalTokens).toBe(3);
  });

  test("the fixed personal reads never see a work row", () => {
    const s = seeded();
    expect(s.messageCountBetween(FROM, TO)).toBe(1);
    expect(s.firstMessageIso()).toBe("2026-12-28T10:00:00.000Z");
    expect(s.lastMessageByHost()).toEqual([{ host: "macpro", iso: "2026-12-28T10:00:00.000Z" }]);
    expect(s.metricsRows().reduce((n, r) => n + r.input, 0)).toBe(100);
  });

  test("plans and the drill-down see a work session whole", () => {
    const s = seeded();
    const agg = s.planSessionAggregates(["s-personal", "s-work"]);
    expect([...agg.keys()].sort()).toEqual(["s-personal", "s-work"]);
    expect(agg.get("s-work")!.totalTokens).toBe(7);
    expect(s.sessionUsageBetween("s-work", FROM, TO).totalTokens).toBe(7);
    expect(s.agentTypeTotals(undefined, "s-work").reduce((n, a) => n + a.totalTokens, 0)).toBe(7);
    expect(s.tagTotals("skill", undefined, "s-work")[0]!.totalTokens).toBe(3);
    expect(s.sessionProviders("s-work")).toEqual(["claude"]);
  });

  test("the session list is both without a filter and one corpus with it", () => {
    const s = seeded();
    const ids = (provider?: string) => s.sessions({ limit: 10, provider }).map((x) => x.sessionId).sort();
    expect(ids()).toEqual(["s-personal", "s-work"]);
    expect(ids("claude")).toEqual(["s-personal"]);
    expect(ids("claude-work")).toEqual(["s-work"]);
  });
});

test("a message whose provider changes takes the new provider's corpus", () => {
  const s = newStore();
  s.upsert(row("m1", "work"));
  s.upsert(row("m1", undefined, { provider: "opencode" }));
  expect(s.db.query("SELECT provider AS p, corpus AS c FROM messages").get()).toEqual({ p: "opencode", c: "opencode" });
});

test("a work row still invalidates cached personal hours: it can rewrite a personal row's tokens", () => {
  const s = newStore();
  s.upsert(row("m1"));
  s.takeMessagesWriteMark();
  s.upsert(row("m1", "work", { input: 200 }));
  expect(s.takeMessagesWriteMark().oldestWriteMs).toBe(Date.parse("2026-12-28T10:00:00.000Z"));
});

test("a message stays with the subscription it was first stored under", () => {
  const s = newStore();
  s.upsert(row("m1"));
  s.upsert(row("m1", "work", { input: 200 }));
  expect(s.grandTotals().totalTokens).toBe(200);
  expect(s.grandTotals("claude-work").totalTokens).toBe(0);
});

test("migration 22 files old rows under their provider and re-covers the indexes", () => {
  const path = join(dir, "old.db");
  const seed = new SqliteStore(path, { host: "mini" });
  seed.upsert(row("c1", undefined, { host: "mini" }));
  seed.upsert(row("o1", undefined, { host: "mini", provider: "opencode", sessionId: "oc" }));
  seed.close();
  const raw = new Database(path);
  raw.exec(`
    DROP INDEX idx_messages_timestamp;
    DROP INDEX idx_messages_host_timestamp;
    ALTER TABLE messages DROP COLUMN corpus;
    CREATE INDEX idx_messages_timestamp ON messages(timestamp, provider);
    CREATE INDEX idx_messages_host_timestamp ON messages(host, timestamp, provider);
    PRAGMA user_version = 21;
  `);
  raw.close();

  const s = newStore(path);
  expect(SqliteStore.migrationNames()[21]).toBe("message-corpus");
  expect(s.db.query("SELECT message_id AS m, corpus AS c FROM messages ORDER BY m").all()).toEqual([
    { m: "c1", c: "claude" },
    { m: "o1", c: "opencode" },
  ]);
  const plan = (sql: string) =>
    (s.db.query(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join();
  expect(plan("SELECT COUNT(*) FROM messages WHERE provider = 'claude'")).toContain("COVERING INDEX");
  expect(plan("SELECT MIN(timestamp) FROM messages WHERE corpus = 'claude'")).toContain("COVERING INDEX");
});

describe("config.accountRoots", () => {
  const base = {
    localHost: "mini",
    localRoot: "/srv/example/projects",
    remotes: [{ host: "macpro", sshTarget: "x:", root: "data/remote/macpro" }],
  };
  const work = { account: "work", host: "macpro", root: "data/remote/macpro-work" };
  const load = (accountRoots: unknown) => {
    const p = join(dir, "c.json");
    writeFileSync(p, JSON.stringify({ ...base, accountRoots }));
    return loadConfig(p)!;
  };

  test("becomes a remote root with the host's own label, beside the personal one", () => {
    const roots = rootsFromConfig(load([work]));
    expect(roots.map((r) => [r.dir, r.host, !!r.remote, r.account])).toEqual([
      ["/srv/example/projects", "mini", false, undefined],
      [join(dir, "data/remote/macpro"), "macpro", true, undefined],
      [join(dir, "data/remote/macpro-work"), "macpro", true, "work"],
    ]);
  });

  test("on the machine that produced it, the root is local", () => {
    const roots = rootsFromConfig(load([{ ...work, host: "mini", root: "/srv/example/work" }]));
    expect(roots.at(-1)).toMatchObject({ host: "mini", account: "work" });
    expect(roots.at(-1)!.remote).toBeUndefined();
  });

  test("refuses a bad account, an unknown host and a missing root", () => {
    const parse = (r: unknown) => () => parseConfig(JSON.stringify({ ...base, accountRoots: [r] }));
    expect(parse({ ...work, account: "wrok" })).toThrow("must be one of: work");
    expect(parse({ ...work, account: "personal" })).toThrow("must be one of: work");
    expect(parse({ ...work, host: "laptop" })).toThrow("neither localHost nor");
    expect(parse({ ...work, root: "" })).toThrow("root is required");
  });

  test("refuses a root inside, around or equal to another root", () => {
    for (const root of ["data/remote/macpro/work", "data/remote/macpro", "data/remote", "/srv/example/projects/x"]) {
      expect(() => load([{ ...work, root }])).toThrow("overlaps the root");
    }
    expect(() => load([work, { ...work }])).toThrow("overlaps the root");
  });
});

test("the scanner stamps a root's account on its rows", () => {
  const line = (id: string) =>
    JSON.stringify({
      type: "assistant",
      sessionId: `s-${id}`,
      timestamp: "2026-12-28T10:00:00.000Z",
      cwd: "/srv/example/alpha",
      requestId: `r-${id}`,
      message: { id, model: "claude-opus-4-8", usage: { input_tokens: 5, output_tokens: 1 } },
    }) + "\n";
  for (const d of ["personal", "work"]) {
    mkdirSync(join(dir, d, "p"), { recursive: true });
    writeFileSync(join(dir, d, "p", `${d}.jsonl`), line(d));
  }
  const s = newStore();
  new UsageScanner({ rows: s }).scan([
    { dir: join(dir, "personal"), host: "macpro", remote: true },
    { dir: join(dir, "work"), host: "macpro", remote: true, account: "work" },
  ]);
  expect(s.db.query("SELECT message_id AS m, host, corpus FROM messages ORDER BY m").all()).toEqual([
    { m: "personal", host: "macpro", corpus: "claude" },
    { m: "work", host: "macpro", corpus: "claude-work" },
  ]);
});

test("a work tree reaches neither the personal limit cards nor the transport gauge", async () => {
  const now = Math.floor(Date.now() / 1000);
  const snap = (used: number, resetsAt: number) => ({
    ts: now,
    host: "macpro",
    model_id: "m",
    model_display: "M",
    five_hour: { used_percentage: used, resets_at: now + 3600 },
    seven_day: { used_percentage: used, resets_at: resetsAt },
  });
  const tree = (name: string, used: number, resetsAt: number) => {
    const d = join(dir, name, ".claude-usage-ratelimits");
    mkdirSync(d, { recursive: true });
    const file = join(d, "macpro.json");
    writeFileSync(file, JSON.stringify(snap(used, resetsAt)));
    if (name === "personal") utimesSync(file, now - 500, now - 500);
    return join(dir, name);
  };
  const roots = [
    { dir: tree("personal", 20, now + 86400), host: "macpro", remote: true },
    { dir: tree("work", 90, now + 3 * 86400), host: "macpro", remote: true, account: "work" as const },
  ];
  const srv = await startServer({
    store: newStore(),
    roots,
    port: 0,
    rateLimitsDir: join(dir, "none"),
    heartbeatPath: null,
  });
  try {
    const body = await (await fetch(new URL("/api/limits", srv.url))).json();
    expect(body.snapshot.sevenDay.usedPercentage).toBe(20);
    expect(body.snapshot.fiveHour.usedPercentage).toBe(20);
    const metrics = await (await fetch(new URL("/metrics", srv.url))).text();
    const transport = metrics.split("\n").filter((l) => l.startsWith("claudeusage_remote_transport_timestamp_seconds{"));
    expect(transport).toEqual([`claudeusage_remote_transport_timestamp_seconds{host="macpro"} ${now - 500}`]);
  } finally {
    srv.stop();
  }
});

test("an opencode row from a writer that predates `corpus` is not filed as Claude", () => {
  const s = newStore();
  s.upsert(row("c1"));
  s.db.exec(`INSERT INTO messages
      (message_id, request_id, timestamp, local_date, model, provider, host, project, session_id,
       source_file, input, output, cache_read, cache_write_5m, cache_write_1h, agent_id)
    VALUES ('old', '', '2026-12-28T10:00:00.000Z', '2026-12-28', 'gpt-5-codex', 'opencode', 'mini',
            '/p', 'oc', '/oc.db', 300, 0, 0, 0, 0, NULL)`);
  expect(s.grandTotals().totalTokens).toBe(100);
  expect(s.grandTotals("opencode").totalTokens).toBe(300);
});

/** One transcript whose session starts in `cwds[0]` and then moves through the rest. */
function transcript(root: string, id: string, cwds: string[]): void {
  mkdirSync(join(root, "p"), { recursive: true });
  const lines = cwds.map((cwd, i) =>
    JSON.stringify({
      type: "assistant",
      sessionId: id,
      timestamp: `2026-12-28T10:0${i}:00.000Z`,
      cwd,
      requestId: `r-${id}-${i}`,
      message: { id: `${id}-${i}`, model: "claude-opus-4-8", usage: { input_tokens: 5, output_tokens: 1 } },
    }),
  );
  writeFileSync(join(root, "p", `${id}.jsonl`), lines.join("\n") + "\n");
}

test("a repo used only from a local work tree still gets its repoPaths entry", () => {
  const work = join(dir, "work");
  const [mine, laptops] = [join(dir, "wrepo"), join(dir, "laptop-repo")];
  for (const r of [mine, laptops]) mkdirSync(join(r, ".git"), { recursive: true });
  transcript(work, "w", [mine]);
  transcript(join(dir, "laptop"), "l", [laptops]);
  mkdirSync(join(dir, "projects"));
  const cfg = parseConfig(
    JSON.stringify({
      localHost: "mini",
      localRoot: join(dir, "projects"),
      remotes: [{ host: "macpro", sshTarget: "x:", root: join(dir, "none") }],
      accountRoots: [
        { account: "work", host: "mini", root: work },
        { account: "work", host: "macpro", root: join(dir, "laptop") },
      ],
    }),
  );
  const asked: string[] = [];
  withDerivedRepoPaths(cfg, {
    readOrigin: (d) => {
      asked.push(d);
      return null;
    },
    exported: [],
  });
  expect(asked).toEqual([mine]);
});
