// The "Claude work" view: a second Claude subscription, whose percentages, reset
// instants, spend and gauge record never mix with the personal one's.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { warmWindowHourly, windowHourly } from "../src/limits";
import type { UsageRow } from "../src/parse";
import { providersOffered, type ClaudeAccount } from "../src/providers";
import { startServer } from "../src/server";
import { SqliteStore } from "../src/store";
import { accountGaugePath } from "../src/weeklygauge";

let dir: string;
let store: SqliteStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-work-view-"));
  store = new SqliteStore(join(dir, "usage.db"), { host: "mini", knownHosts: ["mini", "macpro"] });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const HOUR = 3600;
const now = () => Math.floor(Date.now() / 1000);
const iso = (sec: number) => new Date(sec * 1000).toISOString();

function row(id: string, sec: number, output: number, account?: ClaudeAccount): UsageRow {
  return {
    dedupKey: `${id} `, messageId: id, requestId: null, timestamp: iso(sec),
    model: "claude-opus-4-8", project: "/srv/example/alpha", host: "macpro",
    sessionId: `s-${account ?? "personal"}`, sourceFile: "/srv/example/t.jsonl",
    input: 0, output, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, agentId: null,
    ...(account ? { account } : {}),
  };
}

/** One transcript tree carrying a status-line capture. */
function tree(name: string, pct: number, fiveReset: number, weekReset: number): string {
  const d = join(dir, name, ".claude-usage-ratelimits");
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, "macpro.json"), JSON.stringify({
    ts: now(), host: "macpro", model_id: "m", model_display: "M",
    five_hour: { used_percentage: pct, resets_at: fiveReset },
    seven_day: { used_percentage: pct, resets_at: weekReset },
  }));
  return join(dir, name);
}

/** Personal: 20%, week began 6 d ago. Work: 40%, week began 2 d ago. */
async function served<T>(
  fn: (get: (p: string) => Promise<any>, post: (p: string) => Promise<Response>) => Promise<T>,
  opts: { weeklyWindowStartISO?: string; workRemote?: boolean; fableWeeklyBudgetUSD?: number } = {},
): Promise<T> {
  const t = now();
  const work = { host: "macpro", account: "work" as const };
  const srv = await startServer({
    store, port: 0, heartbeatPath: null, rateLimitsDir: join(dir, "none"),
    weeklyGaugePath: join(dir, "weekly-gauge.json"),
    weeklyResetPath: join(dir, "weekly-reset.json"),
    ...(opts.fableWeeklyBudgetUSD ? { fableWeeklyBudgetUSD: opts.fableWeeklyBudgetUSD } : {}),
    ...(opts.weeklyWindowStartISO ? { weeklyWindowStartISO: opts.weeklyWindowStartISO } : {}),
    roots: [
      { dir: tree("personal", 20, t + HOUR, t + 24 * HOUR), host: "macpro", remote: true },
      {
        dir: tree("work", 40, t + 3 * HOUR, t + 5 * 24 * HOUR), ...work,
        ...(opts.workRemote === false ? {} : { remote: true }),
      },
    ],
  });
  try {
    return await fn(
      async (p) => {
        const r = await fetch(new URL(p, srv.url));
        return p.startsWith("/") && r.ok ? r.json() : { status: r.status };
      },
      (p) => fetch(new URL(p, srv.url), { method: "POST", body: "{}" }),
    );
  } finally {
    srv.stop();
  }
}

function seed(): void {
  const t = now();
  store.upsert(row("p1", t - 1800, 1_000_000));
  store.upsert(row("p-old", t - 4 * 24 * HOUR, 1_000_000));
  store.upsert(row("w1", t - 1800, 2_000_000, "work"));
  store.upsert(row("w-old", t - 3 * 24 * HOUR, 2_000_000, "work"));
}

test("each view's cards divide its own spend by its own percentage", async () => {
  seed();
  const t = now();
  await served(async (get) => {
    const [mine, work, bare, oc] = await Promise.all(
      ["/api/limits?provider=claude", "/api/limits?provider=claude-work", "/api/limits", "/api/limits?provider=opencode"]
        .map(get),
    );
    const price = store.usageSince("2000-01-01", undefined, "claude").costUSD / 2; // per 1M output
    expect(mine.snapshot.sevenDay.usedPercentage).toBe(20);
    expect(work.snapshot.sevenDay.usedPercentage).toBe(40);
    expect(work.snapshot.fiveHour.usedPercentage).toBe(40);
    // The reset instants are each account's own.
    expect(Math.abs(mine.snapshot.sevenDay.resetsAt - (t + 24 * HOUR))).toBeLessThan(5);
    expect(Math.abs(work.snapshot.sevenDay.resetsAt - (t + 5 * 24 * HOUR))).toBeLessThan(5);
    expect(Math.abs(work.snapshot.fiveHour.resetsAt - (t + 3 * HOUR))).toBeLessThan(5);
    // Personal: both rows are in its week, 2 units at 20%. Work: only w1, 2 units
    // at 40% (w-old is before its reset).
    expect(mine.snapshot.sevenDay.estimate.costBudgetUSD).toBeCloseTo((2 * price) / 0.2, 4);
    expect(work.snapshot.sevenDay.estimate.costBudgetUSD).toBeCloseTo((2 * price) / 0.4, 4);
    expect(mine.snapshot.fiveHour.estimate.costBudgetUSD).toBeCloseTo(price / 0.2, 4);
    expect(work.snapshot.fiveHour.estimate.costBudgetUSD).toBeCloseTo((2 * price) / 0.4, 4);
    // The recent-burn slice under the pace verdict is the account's own too.
    expect(work.snapshot.fiveHour.pace.recentUSDPerHour)
      .toBeCloseTo(2 * mine.snapshot.fiveHour.pace.recentUSDPerHour, 4);
    expect(work.fable.totalCostUSD).toBeCloseTo(2 * price, 4);
    // What only the personal account has.
    expect([work.fable.estimate, work.weeklyReset, work.codex, work.opencodeBudget])
      .toEqual([null, null, null, null]);
    // No name, and opencode, still answer the personal quota.
    for (const other of [bare, oc]) expect(other.snapshot.sevenDay.usedPercentage).toBe(20);
    expect((await get("/api/limits?provider=nope")).status).toBe(400);
  });
});

test("`Since reset` starts at the view's own weekly and 5-hour reset", async () => {
  seed();
  const t = now();
  await served(async (get) => {
    for (const [provider, week, five] of [
      ["claude", 24 * HOUR, HOUR],
      ["claude-work", 5 * 24 * HOUR, 3 * HOUR],
    ] as const) {
      const start = (r: any) => Date.parse(r.sinceIso ?? r.window?.sinceIso) / 1000;
      const near = (r: any, want: number) => expect(Math.abs(start(r) - want)).toBeLessThan(5);
      const q = `window=weekly&provider=${provider}`;
      for (const route of ["recent-series", "concurrency", "recent"]) {
        near(await get(`/api/${route}?${q}`), t + week - 7 * 24 * HOUR);
      }
      // `/api/delegation` echoes no start, so its rows say it: both personal rows
      // are inside that week, and the older work row is before the work reset.
      const parents = (await get(`/api/delegation?${q}`)).parents as { totalTokens: number }[];
      expect(parents.reduce((n, p) => n + p.totalTokens, 0)).toBe(2_000_000);
      near(await get(`/api/recent-series?window=fivehour&provider=${provider}`), t + five - 5 * HOUR);
    }
  });
});

test("a window start set for the personal account does not clamp the work week", async () => {
  seed();
  const clamp = iso(now() - HOUR);
  await served(async (get) => {
    const [mine, work] = [await get("/api/limits"), await get("/api/limits?provider=claude-work")];
    expect(iso(mine.snapshot.sevenDay.windowStartSec)).toBe(clamp);
    expect(work.snapshot.sevenDay.windowStartSec).toBeLessThan(now() - 24 * HOUR);
    const series = await get("/api/recent-series?window=weekly&provider=claude-work");
    expect(Date.parse(series.sinceIso) / 1000).toBeLessThan(now() - 24 * HOUR);
  }, { weeklyWindowStartISO: clamp });
});

test("the tick keeps one gauge record per subscription, each against its own spend", async () => {
  seed();
  const path = join(dir, "weekly-gauge.json");
  await served(async () => {});
  const point = (p: string) => JSON.parse(readFileSync(p, "utf8")).weeks.map((w: any) => w.points)[0][0];
  const all = store.usageSince("2000-01-01", undefined, "claude").costUSD;
  expect(point(path)).toMatchObject({ pct: 20 });
  expect(point(path).spentUSD).toBeCloseTo(all, 4);
  expect(accountGaugePath(path, "work")).toBe(join(dir, "weekly-gauge.work.json"));
  expect(point(accountGaugePath(path, "work"))).toMatchObject({ pct: 40 });
  expect(point(accountGaugePath(path, "work")).spentUSD).toBeCloseTo(all, 4); // 2 of its 4 units
});

test("a work tree on the dashboard host itself is read the same way", async () => {
  seed();
  await served(async (get) => {
    expect((await get("/api/limits?provider=claude-work")).snapshot.sevenDay.usedPercentage).toBe(40);
    expect((await get("/api/limits")).snapshot.sevenDay.usedPercentage).toBe(20);
  }, { workRemote: false });
});

test("a host with no work tree writes no work record and answers an empty panel", async () => {
  const srv = await startServer({
    store, port: 0, heartbeatPath: null, rateLimitsDir: join(dir, "none"), roots: [],
    weeklyGaugePath: join(dir, "weekly-gauge.json"),
  });
  try {
    const r = await (await fetch(new URL("/api/limits?provider=claude-work", srv.url))).json();
    expect(r.snapshot).toBeNull();
    expect(existsSync(join(dir, "weekly-gauge.work.json"))).toBe(false);
  } finally {
    srv.stop();
  }
});

test("the hourly cache holds each subscription's hours apart, for one shared window", () => {
  const nowMs = Date.parse("2026-12-20T12:00:00.000Z");
  const start = Date.parse("2026-12-16T00:00:00.000Z");
  const hour = Date.parse("2026-12-18T09:00:00.000Z");
  const at = (h: number) => Date.parse("2026-12-18T09:10:00.000Z") / 1000 + h * HOUR;
  store.upsert(row("p-first", Date.parse("2026-11-01T00:00:00.000Z") / 1000, 1));
  store.upsert(row("p", at(0), 1_000_000));
  store.upsert(row("w", at(0), 3_000_000, "work"));
  const read = (p?: "claude" | "claude-work") => windowHourly(store, start, nowMs, p).hourly;
  const mine = read().byHour.get(hour)!;
  expect(read("claude-work").byHour.get(hour)).toBeCloseTo(3 * mine, 6);
  // The learners' floor is each account's own first row: the work account has
  // nothing to say about the weeks before it existed.
  expect(read("claude-work").startMs).toBe(hour);
  expect(read().startMs).toBeLessThan(hour);
  // A late work row, written by another connection, reaches the work hours only.
  const other = new SqliteStore(join(dir, "usage.db"), { host: "mini", knownHosts: ["mini", "macpro"] });
  other.upsert(row("w-late", at(0) + 60, 1_000_000, "work"));
  other.close();
  expect(read("claude-work").byHour.get(hour)).toBeCloseTo(4 * mine, 6);
  expect(read().byHour.get(hour)).toBeCloseTo(mine, 6);
  // ...and so does one in the weeks before the window, which are counted apart.
  const before = Date.parse("2026-12-10T09:00:00.000Z");
  store.upsert(row("w-begin", Date.parse("2026-12-01T00:00:00.000Z") / 1000, 1, "work"));
  read("claude-work");
  const later = new SqliteStore(join(dir, "usage.db"), { host: "mini", knownHosts: ["mini", "macpro"] });
  later.upsert(row("w-prefix", before / 1000 + 60, 1_000_000, "work"));
  later.close();
  expect(read("claude-work").byHour.get(before)).toBeCloseTo(mine, 6);
  expect(read().byHour.get(before) ?? 0).toBe(0);
  // Serving one view does not evict the other's settled hours.
  const orig = store.recentByModelBuckets.bind(store);
  let scans = 0;
  store.recentByModelBuckets = ((...a: Parameters<typeof orig>) => (scans++, orig(...a))) as typeof orig;
  for (const s of [start, start + 86_400_000]) windowHourly(store, s, nowMs, "claude-work");
  scans = 0;
  read();
  expect(scans).toBe(1); // the live tail only
  // A new row in the live hour makes the counts be compared again, and each
  // subscription's settled hours are still matched against its own rows.
  const live = new SqliteStore(join(dir, "usage.db"), { host: "mini", knownHosts: ["mini", "macpro"] });
  live.upsert(row("w-live", nowMs / 1000 - 60, 1, "work"));
  live.close();
  scans = 0;
  read("claude-work");
  expect(scans).toBe(1);
});

test("a young account claims no rhythm: straight-line pace, no quiet hours", async () => {
  // The work rows begin inside or just before this week. Nothing measured is not
  // "never works then": the week would shade whole and project no more spend.
  const t = now();
  for (let h = 1; h < 40; h++) store.upsert(row(`w${h}`, t - h * HOUR, 200_000, "work"));
  await served(async (get) => {
    const week = (await get("/api/limits?provider=claude-work"));
    expect(week.quietHours).toEqual([]);
    expect(week.snapshot.sevenDay.pace.projection).toBeNull();
    expect(week.snapshot.sevenDay.pace.projectedEndPercentage).toBeGreaterThan(40);
  });
  // Six days before the window's start is still short of one whole week.
  store.upsert(row("w-six", t - (2 + 6) * 24 * HOUR, 200_000, "work"));
  await served(async (get) => {
    const week = (await get("/api/limits?provider=claude-work"));
    expect(week.quietHours).toEqual([]);
    expect(week.snapshot.sevenDay.pace.projection).toBeNull();
  });
  // Seven days before the window's start, every hour of the week was seen once.
  store.upsert(row("w-week", t - (2 + 7) * 24 * HOUR - 2 * HOUR, 200_000, "work"));
  await served(async (get) => {
    const week = (await get("/api/limits?provider=claude-work"));
    expect(week.quietHours.length).toBeGreaterThan(0);
    expect(week.snapshot.sevenDay.pace.projection).not.toBeNull();
  });
});

test("the switch offers a view only where the database holds its rows", async () => {
  store.upsert(row("p1", now(), 1));
  expect(store.providersPresent()).toEqual(["claude"]);
  store.upsert(row("w1", now(), 1, "work"));
  expect(store.providersPresent()).toEqual(["claude", "claude-work"]);
  // The dashboard host hides opencode: the switch must still draw the other two.
  expect(providersOffered(["claude", "claude-work"])).toEqual(["claude", "claude-work"]);
  expect(providersOffered(["claude"])).toEqual(["claude"]);
  expect(providersOffered([])).toEqual(["claude"]);
  expect(providersOffered(undefined)).toEqual(["claude", "claude-work", "opencode"]);
});

test("the work gauge's decimal comes from the work record and work spend", async () => {
  seed();
  const t = now();
  const weekStart = iso(t + 5 * 24 * HOUR - 7 * 24 * HOUR);
  const price = store.usageSince("2000-01-01", undefined, "claude").costUSD / 2;
  // A run opened by a counter drop: its basis is not the window's start, so the
  // spend is asked of the database again. 40% was reached 1% of the spend ago.
  const record = (spentUSD: number) => JSON.stringify({
    weeks: [{
      windowStart: weekStart, resetsAt: iso(t + 5 * 24 * HOUR), spendBasis: iso(t - 24 * HOUR),
      points: [{ at: iso(t - HOUR), pct: 40, spentUSD }],
    }],
  });
  writeFileSync(join(dir, "weekly-gauge.work.json"), record((2 * price) / 1.01));
  writeFileSync(join(dir, "weekly-gauge.json"), record((2 * price) / 1.02));
  await served(async (get) => {
    const work = await get("/api/limits?provider=claude-work");
    expect(work.snapshot.sevenDay.usedPercentageFine).toBe(40.4);
  });
});

test("personal Fable spend is not on the work card", async () => {
  seed();
  store.upsert({ ...row("p-fable", now() - 1200, 1_000_000), model: "claude-fable-5-2" });
  await served(async (get) => {
    expect((await get("/api/limits")).fable.fableCostUSD).toBeGreaterThan(0);
    expect((await get("/api/limits?provider=claude-work")).fable.fableCostUSD).toBe(0);
  });
});

test("the Fable gauge claims no rhythm either before a week is measured", async () => {
  const t = now();
  for (let h = 1; h < 40; h++) {
    store.upsert({ ...row(`p${h}`, t - h * HOUR, 200_000), model: "claude-fable-5-2" });
  }
  const read = () => served(async (get) => (await get("/api/limits")).fable.estimate.pace, { fableWeeklyBudgetUSD: 5000 });
  expect(await read()).toMatchObject({ projection: null });
  store.upsert(row("p-week", t - (6 + 7) * 24 * HOUR - 2 * HOUR, 200_000));
  expect((await read()).projection).not.toBeNull();
});

test("the tick warms the work hours, so the first read scans the live tail only", async () => {
  seed();
  const orig = store.recentByModelBuckets.bind(store);
  const scans: unknown[] = [];
  store.recentByModelBuckets = ((...a: Parameters<typeof orig>) => (scans.push(a), orig(...a))) as typeof orig;
  await served(async (get) => {
    scans.length = 0;
    await get("/api/limits?provider=claude-work");
    expect(scans).toHaveLength(1);
  });
  // The function warms the subscription it is given.
  const other = new SqliteStore(join(dir, "usage.db"), { host: "mini", knownHosts: ["mini", "macpro"] });
  try {
    const asked: unknown[] = [];
    const real = other.recentByModelBuckets.bind(other);
    other.recentByModelBuckets = ((...a: Parameters<typeof real>) => (asked.push(...a), real(...a))) as typeof real;
    warmWindowHourly(other, [join(dir, "work", ".claude-usage-ratelimits")], new Date(), undefined, "claude-work");
    expect(asked).toContain("claude-work");
    expect(asked).not.toContain("claude");
  } finally {
    other.close();
  }
});

test("session titles are upgraded for work sessions too", async () => {
  const title = "a first prompt long enough to be worth upgrading, which is the point of the head scan";
  const file = join(dir, "t.jsonl");
  writeFileSync(file, `${JSON.stringify({ type: "user", sessionId: "s-work", message: { role: "user", content: title } })}\n`);
  store.upsert({ ...row("w-title", now() - 600, 1, "work"), sourceFile: file });
  store.db.query("INSERT INTO session_meta (session_id, title, created_at) VALUES (?, ?, ?)")
    .run("s-work", "a first prompt long enough", iso(now() - 600));
  await served(async (get) => {
    expect((await get("/api/session-titles?provider=claude-work")).titles).toEqual({ "s-work": title });
  });
});

test("a corpus is looked for newest row first, off the timestamp index", () => {
  // The work rows all sit at the new end: any other order walks every older
  // personal row before it finds one.
  const real = store.db.query.bind(store.db);
  const asked: string[] = [];
  store.db.query = ((sql: string) => (asked.push(sql), real(sql))) as typeof store.db.query;
  store.providersPresent();
  store.db.query = real as typeof store.db.query;
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain("ORDER BY timestamp DESC");
  const plan = (real(`EXPLAIN QUERY PLAN ${asked[0]}`).all("claude-work") as { detail: string }[]).map((r) => r.detail);
  expect(plan).toEqual(["SCAN messages USING COVERING INDEX idx_messages_timestamp"]);
});
