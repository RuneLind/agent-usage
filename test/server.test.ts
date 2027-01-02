import { expect, test, describe, beforeAll, afterAll, beforeEach, afterEach, spyOn } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
// Parsed, not string-matched: see the stylesheet test at the foot of this file.
import { Window } from "happy-dom";
import { SENTENCE_MAX_CHARS } from "../src/agent-prose";
import { UsageScanner } from "../src/scan";
import { SqliteStore } from "../src/store";
import {
  bucketPromptCosts,
  collectAgentDetail,
  collectAgentPromptPreview,
  collectAgentSteps,
  collectMainLoopFeed,
  collectSessionEfforts,
  collectSessionPrompts,
  collectSessionTools,
  drainAtMost,
  forwardFiredEvents,
  headScan,
  resolveSourceFile,
  newestFileMtimeMs,
  planTickLine,
  startServer,
  toolSummary,
  type RunningServer,
} from "../src/server";
import type { UsageRow } from "../src/parse";
import { costForTokens } from "../src/pricing";
import {
  applyHookEvent,
  emptyLiveState,
  FINISHED_HINT_WINDOW_MS,
  IN_TOOL_MAX_AGE_MS,
  TOLD_WORKING_TRUST_MS,
} from "../src/livestate";
import { HeartbeatStore, type HeartbeatRecord } from "../src/heartbeat";
import { parseHookEvent } from "../src/events";
// Attribute the fixture transcripts to real project roots, matching the other
// tests. The fixture data lives under test/fixtures/projects.
const ROOTS = new Set([
  "/Users/rune/source/private/torrent-manager",
  "/Users/rune/source/private/aksje-trader",
]);
const FIXTURES = join(import.meta.dir, "fixtures", "projects");

let dir: string;
let store: SqliteStore;
let running: RunningServer;
let base: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-server-"));
  store = new SqliteStore(join(dir, "srv.db"), { host: "test-host" });
  const scanner = new UsageScanner({
    isProjectRoot: (p) => ROOTS.has(p),
    cursors: store,
    rows: store,
    links: store,
    tags: store,
  });
  scanner.scan([FIXTURES]);
  expect(store.count()).toBeGreaterThan(0);

  // Bind an ephemeral port (0) and disable the ingest loop (roots: []). Point
  // rate-limit snapshots at an empty dir so tests don't read the repo's real
  // `data/ratelimits/` (would make the /metrics gauge assertions nondeterministic).
  running = await startServer({
    heartbeatPath: null,
    store,
    port: 0,
    host: "127.0.0.1",
    roots: [],
    rateLimitsDir: join(dir, "no-ratelimits"),
  });
  base = `http://127.0.0.1:${running.port}`;
});

afterAll(() => {
  running.stop();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const get = async (path: string) => {
  const r = await fetch(base + path);
  return { status: r.status, body: await r.json() };
};

describe("the route table's dispatch", () => {
  // The two answers the old if-chain could not tell apart. Every route used to
  // be `if (path === "…")`, so a KNOWN path asked with the wrong verb fell all
  // the way through to the not-found line at the bottom and answered 404 —
  // indistinguishable from a path that does not exist, on a server whose only
  // client is a browser that would then have no way to learn it used the wrong
  // method. The table keys methods, so the two are now different statuses.
  // `Allow` NAMES HEAD TOO. The header is built from the entry's methods plus
  // HEAD when the GET handler is HEAD-dispatchable, not from the entry's keys:
  // a route that answers HEAD but advertises `Allow: GET` is an RFC 9110 §10.2.1
  // violation, and a client that trusts it falls back to full GETs it did not
  // need. (`/api/live` is the one GET route that does NOT serve HEAD, and its
  // `Allow` says `GET` alone — see its own test.)
  test("a known path with the wrong method is 405, and says what it allows", async () => {
    const r = await fetch(base + "/api/summary", { method: "POST" });
    expect(r.status).toBe(405);
    expect(r.headers.get("allow")).toBe("GET, HEAD");
    expect((await r.json()).error).toBe("method not allowed");
  });

  // The table is a `Map` and not an object literal precisely for this: a plain
  // object would answer `routes["constructor"]` with a function, and the lookup
  // would then try to call `Object`'s constructor as a route entry.
  test("a path named after an Object.prototype key is a plain 404", async () => {
    for (const path of ["/constructor", "/__proto__", "/toString"]) {
      const r = await fetch(base + path);
      expect(r.status).toBe(404);
      expect((await r.json()).error).toBe("not found");
    }
  });

});

describe("GET /api/usage", () => {

  test("from/to date range filter is inclusive", async () => {
    const all = (await get("/api/usage")).body.days as any[];
    const mid = all[Math.floor(all.length / 2)].date;
    const { body } = await get(`/api/usage?from=${mid}&to=${mid}`);
    for (const d of body.days as any[]) expect(d.date).toBe(mid);
  });

  // The route caps `hours` at 90 days and the fixture rows are dated
  // 2026-07-03, so a trailing window ages out of them; `from` pins it to the
  // fixture instead of the clock.
  const HOUR_WINDOW = "from=2026-07-01T00:00:00Z";
  const hourMsgs = async (model?: string) => {
    const url =
      `/api/usage?bucket=hour&${HOUR_WINDOW}` +
      (model === undefined ? "" : `&model=${encodeURIComponent(model)}`);
    const rows = (await get(url)).body.hours as any[];
    return rows.reduce((n, r) => n + r.messages, 0);
  };

  test("a model family narrows the hourly totals (bare prefix and regex form)", async () => {
    const model = (await get("/api/models")).body.models[0].model as string;
    const prefix = model.split("-").slice(0, 2).join("-"); // e.g. "claude-opus"
    const all = await hourMsgs();
    // The $model dropdown sends the PromQL-regex form ("claude-opus.*"); a bare
    // prefix must keep working too (backward compatibility / direct callers).
    for (const v of [prefix, `${prefix}.*`]) {
      const filtered = await hourMsgs(v);
      expect(filtered).toBeGreaterThan(0);
      expect(filtered).toBeLessThanOrEqual(all);
    }
    expect(await hourMsgs(prefix)).toBe(await hourMsgs(`${prefix}.*`));
  });

  test("sentinel/malformed model values degrade to all-models", async () => {
    const all = await hourMsgs();
    // ".*" is the All sentinel (PromQL regex); "*"/"$__all" are legacy all-model
    // sentinels; "${model}" (unresolved Grafana variable) and "All :" (Grafana
    // mis-parsing an empty option value) must not silently zero the panels.
    for (const v of [".*", "*", "$__all", "${model}", "All :", ""]) {
      expect(await hourMsgs(v)).toBe(all);
    }
  });
});

describe("GET /api/agents", () => {
  test("splits totals by subagent type, summing to the grand total", async () => {
    const { status, body } = await get("/api/agents");
    expect(status).toBe(200);
    const agents = body.agents as any[];
    const byType = new Map(agents.map((a) => [a.agentType, a]));
    // The fixture links agent a1 (the subagent transcript) to type Explore.
    expect(byType.get("Explore").totalTokens).toBe(1200);
    expect(byType.has("(main session)")).toBe(true);
    const g = store.grandTotals();
    expect(agents.reduce((n, a) => n + a.totalTokens, 0)).toBe(g.totalTokens);
  });

});

describe("GET /api/recent-series", () => {

  test("window selects bucket size; vocabulary matches /api/recent", async () => {
    const day = (await get("/api/recent-series?window=1440")).body;
    expect(day.window).toBe("1440");
    expect(day.bucketMinutes).toBe(30); // 24h → 30-min buckets
    expect(day.buckets.length).toBeGreaterThanOrEqual(48);
    const week = (await get("/api/recent-series?window=10080")).body;
    expect(week.window).toBe("10080");
    expect(week.bucketMinutes).toBe(60); // 7d → 1h buckets
    // 10080/60 intervals + 1 (the grid is inclusive at both ends).
    expect(week.buckets.length).toBe(169);
    const month = (await get("/api/recent-series?window=43200")).body;
    expect(month.window).toBe("43200");
    expect(month.bucketMinutes).toBe(1440); // 30d → 1-day buckets
    expect(month.buckets.length).toBeGreaterThanOrEqual(30);
    const quarter = (await get("/api/recent-series?window=129600")).body;
    expect(quarter.window).toBe("129600");
    expect(quarter.bucketMinutes).toBe(1440); // 3m → still 1-day buckets (90 cols)
    expect(quarter.buckets.length).toBeGreaterThanOrEqual(90);
    const halfYear = (await get("/api/recent-series?window=259200")).body;
    expect(halfYear.window).toBe("259200");
    expect(halfYear.bucketMinutes).toBe(1440); // 6m → still 1-day buckets (180 cols)
    expect(halfYear.buckets.length).toBeGreaterThanOrEqual(180);
    const year = (await get("/api/recent-series?window=525600")).body;
    expect(year.window).toBe("525600");
    expect(year.bucketMinutes).toBe(10080); // 1y → 1-week buckets
    expect(year.buckets.length).toBeGreaterThanOrEqual(52);
    // `weekly` resolves like /api/recent: with no snapshot fixture it falls
    // back to a trailing 7 days, so it buckets like the 7d view.
    const weekly = (await get("/api/recent-series?window=weekly")).body;
    expect(weekly.window).toBe("weekly");
    expect(weekly.bucketMinutes).toBe(60);
    expect(weekly.windowMinutes).toBeGreaterThan(1440);
    // Out-of-range and garbage clamp/fall back exactly like /api/recent.
    expect((await get("/api/recent-series?window=99999999")).body.window).toBe("525600");
    expect((await get("/api/recent-series?window=1")).body.window).toBe("5");
    expect((await get("/api/recent-series?window=abc")).body.window).toBe("60");
  });

  test("an opt-in bucket overrides the ladder", async () => {
    // Same window as the ladder test above, which chose 30-min buckets.
    const { status, body } = await get("/api/recent-series?window=1440&bucket=5");
    expect(status).toBe(200);
    expect(body.bucketMinutes).toBe(5);
    expect(body.buckets.length).toBeGreaterThanOrEqual(288); // 1440 / 5
    // Omitting it changes nothing: the ladder is still what every existing
    // caller gets.
    expect((await get("/api/recent-series?window=1440")).body.bucketMinutes).toBe(30);
  });

  test("bucket is bounded by SPAN and by COLUMN COUNT, not just by value", async () => {
    // Why a value bound alone is not enough: see SERIES_BUCKET_MAX_SPAN_MINUTES.
    const wide = await get("/api/recent-series?window=525600&bucket=2");
    expect(wide.status).toBe(400);
    expect(wide.body.error).toContain("10080");
    expect(wide.body.buckets).toBeUndefined();
    // In-span but far too fine: a week of 1-minute columns is 10080 of them.
    const fine = await get("/api/recent-series?window=10080&bucket=1");
    expect(fine.status).toBe(400);
    expect(fine.body.error).toContain("1000");
    // 7d at 60-min buckets is 169 columns — the widest ask a caller has, and
    // comfortably inside both bounds.
    const ok = await get("/api/recent-series?window=10080&bucket=60");
    expect(ok.status).toBe(200);
    expect(ok.body.bucketMinutes).toBe(60);
    expect(ok.body.buckets.length).toBeGreaterThanOrEqual(168);
    // Not a positive integer => 400, rather than parseInt's best guess. `""` is
    // in that list on purpose: `bucket=` is an EXPLICIT param, so it is refused
    // rather than treated as absent the way `clampInt` treats an empty window.
    for (const bad of ["0", "abc", "-5", "1.5", "60px", ""]) {
      const r = await get(`/api/recent-series?window=1440&bucket=${bad}`);
      expect(r.status).toBe(400);
    }
  });

  test("the column bound counts the grid's real columns, not ceil(span/bucket)", async () => {
    // `recentByModelBuckets` floors BOTH ends onto the global grid and emits
    // the slots inclusively, so a span of exactly N buckets covers N+1 columns.
    // A `ceil(span / bucket)` guard was off by that one and passed 1001 columns
    // through a 1000 limit; at the boundary the answer must be a 400 or a grid
    // that really is within the cap — never a 1001-column 200.
    const edge = await get("/api/recent-series?window=10000&bucket=10");
    expect(edge.status).toBe(400);
    expect(edge.body.error).toContain("1000");
    // The widest request the bounds accept: a full 7 days at 11-minute columns.
    const widest = await get("/api/recent-series?window=10080&bucket=11");
    expect(widest.status).toBe(200);
    expect(widest.body.buckets.length).toBeLessThanOrEqual(1000);
    expect(widest.body.buckets.length).toBeGreaterThanOrEqual(900);
  });

  test("a huge bucket is a 400, not an Invalid Date", async () => {
    // `Number("9".repeat(307))` is ~1e307; multiplying that into bucket seconds
    // overflowed to Infinity, and `new Date(Infinity).toISOString()` threw —
    // a 500 with a stack trace on an unauthenticated endpoint.
    const huge = await get(`/api/recent-series?window=1440&bucket=${"9".repeat(307)}`);
    expect(huge.status).toBe(400);
    expect(huge.body.error).toContain("positive integer");
    // And a bucket merely WIDER than the window is refused too: it would be a
    // single column starting long before `sinceIso` (at the extreme, one
    // 1970-epoch column holding the entire corpus).
    const over = await get("/api/recent-series?window=10080&bucket=20000");
    expect(over.status).toBe(400);
    expect(over.body.error).toContain("span");
    // One bucket exactly as wide as the window is still a grid, and allowed.
    const exact = await get("/api/recent-series?window=60&bucket=60");
    expect(exact.status).toBe(200);
    expect(exact.body.bucketMinutes).toBe(60);
  });

});

describe("GET /api/recent-series?window=fivehour with a snapshot", () => {
  // Its own servers: these need a rate-limit snapshot on disk, and the shared
  // server deliberately has none. The contract under test is a single rule —
  // the token claims `fivehour` EXACTLY when the 5-hour card would render that
  // window. Anything else and the two halves of one page disagree: a series
  // anchored to a window `/api/limits` is serving as `null`, or one claiming a
  // precise alignment off a snapshot the card is flagging stale.
  const nowSec = Math.floor(Date.now() / 1000);
  const dirs: string[] = [];
  const stores: SqliteStore[] = [];
  const servers: RunningServer[] = [];

  /** A server whose rate-limit dir holds exactly one five-hour snapshot. */
  const serverWith = async (
    tag: string,
    resetsAt: number,
    capturedAgoSec: number,
  ): Promise<string> => {
    const dir = mkdtempSync(join(tmpdir(), `agent-usage-5h-${tag}-`));
    dirs.push(dir);
    const st = new SqliteStore(join(dir, "f.db"), { host: "test-host" });
    stores.push(st);
    const snapDir = join(dir, "ratelimits");
    mkdirSync(snapDir, { recursive: true });
    writeFileSync(
      join(snapDir, "mini.json"),
      JSON.stringify({
        ts: nowSec - capturedAgoSec,
        host: "mini",
        model_id: "claude-opus-5",
        model_display: "Opus 5",
        five_hour: { used_percentage: 12, resets_at: resetsAt },
      }),
    );
    const r = await startServer({
      heartbeatPath: null,
      store: st,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: snapDir,
    });
    servers.push(r);
    return `http://127.0.0.1:${r.port}`;
  };

  afterAll(() => {
    for (const s of servers) s.stop();
    for (const s of stores) s.close();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  test("a fresh snapshot with its reset still ahead anchors to the window", async () => {
    // 20 minutes into a live window (reset 4h40m out), captured 30 s ago.
    const base = await serverWith("live", nowSec + 4 * 3600 + 2400, 30);
    const r = await fetch(base + "/api/recent-series?window=fivehour");
    const body = await r.json();
    expect(r.status).toBe(200);
    expect(body.window).toBe("fivehour");
    expect(body.windowMinutes).toBeGreaterThanOrEqual(19);
    expect(body.windowMinutes).toBeLessThanOrEqual(22);
    const sinceSec = Date.parse(body.sinceIso) / 1000;
    expect(Math.abs(sinceSec - (nowSec - 1200))).toBeLessThan(120);
    // The card is drawing that same window, which is the point of the rule.
    const limits = await (await fetch(base + "/api/limits")).json();
    expect(limits.snapshot.fiveHour).not.toBeNull();
    expect(limits.snapshot.stale).toBe(false);
  });

  test("a reset that has already passed degrades to a rolling 300", async () => {
    // Captured just before a rollover: `resets_at` is 10 minutes in the past.
    // `buildLimits` refuses to publish that window at all ("no ghost data"), so
    // rolling it forward here would have anchored the series — and echoed
    // `fivehour` — beside a card showing nothing.
    const base = await serverWith("past", nowSec - 600, 30);
    const body = await (await fetch(base + "/api/recent-series?window=fivehour")).json();
    expect(body.window).toBe("300");
    expect(body.windowMinutes).toBe(300);
    const limits = await (await fetch(base + "/api/limits")).json();
    expect(limits.snapshot.fiveHour).toBeNull();
  });

  test("a stale snapshot degrades too, reset still ahead or not", async () => {
    // 40 minutes with no capture: past STALE_SNAPSHOT_SECONDS, so /api/limits
    // renders the window FLAGGED. A window label is one token with nowhere to
    // carry that flag, so it degrades instead of claiming the alignment.
    const base = await serverWith("stale", nowSec + 3600, 40 * 60);
    const body = await (await fetch(base + "/api/recent-series?window=fivehour")).json();
    expect(body.window).toBe("300");
    expect(body.windowMinutes).toBe(300);
    const limits = await (await fetch(base + "/api/limits")).json();
    expect(limits.snapshot.stale).toBe(true);
    // Same degraded label on both sibling routes — one resolver, one answer.
    for (const path of ["/api/concurrency", "/api/delegation"]) {
      const sib = await (await fetch(base + path + "?window=fivehour")).json();
      expect(sib.window).toBe("300");
    }
  });

  test("a bucket over a BACKWARDS resolved window is a 400", async () => {
    // A snapshot whose `resets_at` is far in the future (a clock skew, a
    // fabricated file) resolves a window START that is after `now`, so
    // `windowMinutes` is negative — and every bound on `bucket` is a no-op on a
    // negative span. Without this check the route served an empty series with a
    // negative `windowMinutes` and a grid running backwards.
    const base = await serverWith("future", nowSec + 30 * 86400, 30);
    const body = await (await fetch(base + "/api/recent-series?window=fivehour")).json();
    expect(body.windowMinutes).toBeLessThan(0);
    const r = await fetch(base + "/api/recent-series?window=fivehour&bucket=60");
    expect(r.status).toBe(400);
    expect((await r.json()).error).toContain("1 minute");
  });
});

describe("GET /api/concurrency", () => {
  // Own store + server: this endpoint windows from real wall-clock now, so its
  // rows are seeded RELATIVE to now (unlike the fixed-date fixtures) and must
  // not leak into the shared store's assertions.
  let cdir: string;
  let cstore: SqliteStore;
  let crunning: RunningServer;
  let cbase: string;
  const NOW = Date.now();
  const MIN = 60_000;

  /** A row `minutes` ago, for `session` (+ optional subagent). */
  const arow = (
    messageId: string,
    minutesAgo: number,
    session: string,
    agentId: string | null = null,
  ): UsageRow => ({
    dedupKey: `${messageId} req`,
    messageId,
    requestId: "req",
    timestamp: new Date(NOW - minutesAgo * MIN).toISOString(),
    model: "claude-opus-4-8",
    project: "/Users/rune/source/private/torrent-manager",
    sessionId: session,
    sourceFile: "/nowhere.jsonl",
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId,
  });

  const cget = async (path: string) => {
    const r = await fetch(cbase + path);
    return { status: r.status, body: await r.json() };
  };

  beforeAll(async () => {
    cdir = mkdtempSync(join(tmpdir(), "agent-usage-conc-"));
    cstore = new SqliteStore(join(cdir, "c.db"), { host: "test-host" });
    // Session A's main loop runs continuously from 50 to 20 minutes ago (rows
    // every 2 min, inside the 5-min gap), with two subagents overlapping it
    // around the 40-minute mark. Session B's main loop runs 10 to 8 minutes ago,
    // alone. So the peak is 3 (one main + two subagents), never 4.
    let n = 0;
    for (let m = 50; m >= 20; m -= 2) cstore.upsert(arow(`a${n++}`, m, "sessA"));
    for (const m of [41, 40, 39]) cstore.upsert(arow(`g1_${m}`, m, "sessA", "ag1"));
    for (const m of [40, 39, 38]) cstore.upsert(arow(`g2_${m}`, m, "sessA", "ag2"));
    for (const m of [10, 9, 8]) cstore.upsert(arow(`b${m}`, m, "sessB"));
    // A long-idle session: two rows six hours apart. A MIN/MAX fold would call
    // that one six-hour span and pad every bucket in between with a worker.
    cstore.upsert(arow("idle1", 400, "sessIdle"));
    cstore.upsert(arow("idle2", 40, "sessIdle"));

    crunning = await startServer({
      heartbeatPath: null,
      store: cstore,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(cdir, "no-ratelimits"),
    });
    cbase = `http://127.0.0.1:${crunning.port}`;
  });

  afterAll(() => {
    crunning.stop();
    cstore.close();
    rmSync(cdir, { recursive: true, force: true });
  });

  test("returns a dense grid with the window/bucket/gap envelope", async () => {
    const { status, body } = await cget("/api/concurrency?window=60");
    expect(status).toBe(200);
    expect(body.window).toBe("60");
    expect(body.windowMinutes).toBe(60);
    expect(body.bucketMinutes).toBe(2); // same ladder as /api/recent-series
    expect(body.gapMinutes).toBe(5); // ACTIVITY_GAP_MS
    expect(typeof body.sinceIso).toBe("string");
    expect(typeof body.generatedAt).toBe("string");
    expect(body.buckets.length).toBeGreaterThanOrEqual(30);
    for (const b of body.buckets) {
      expect(typeof b.start).toBe("string");
      expect(b.peakMain + b.peakAgents).toBe(b.peak); // the split is one snapshot
      expect(b.active).toBeGreaterThanOrEqual(b.peak);
      expect(b.activeMain + b.activeAgents).toBe(b.active);
    }
  });

  test("peak counts simultaneous workers, main loop and subagents split", async () => {
    const { body } = await cget("/api/concurrency?window=60");
    // One main loop + its two subagents around the 40-minute mark. The idle
    // session's lone row at minute 40 is a separate actor, so the true peak
    // there is 4 — but never 5, and never the 6 actors the window contains.
    expect(body.peak).toBe(4);
    expect(typeof body.peakAtIso).toBe("string");
    const top = body.buckets.find((b: any) => b.peak === body.peak);
    expect(top.peakAgents).toBe(2);
    expect(top.peakMain).toBe(2);
    // Only session B is working near the right edge, so those buckets are 1.
    const bBuckets = body.buckets.filter(
      (b: any) =>
        Date.parse(b.start) >= NOW - 10 * MIN && Date.parse(b.start) < NOW - 8 * MIN,
    );
    expect(bBuckets.length).toBeGreaterThan(0);
    expect(bBuckets.every((b: any) => b.peak === 1 && b.peakAgents === 0)).toBe(true);
  });

  test("a quiet gap closes a span: the idle session's dead hours count nobody", async () => {
    const { body } = await cget("/api/concurrency?window=1440");
    expect(body.bucketMinutes).toBe(30);
    // Between the idle session's two rows (400 and 40 minutes ago) there is a
    // stretch where NOTHING else is running either — 6h ago through ~1h ago is
    // covered by session A only from minute 50. Assert a bucket around 3h ago
    // (comfortably inside the idle session's MIN/MAX span, outside every real
    // working stretch) is empty.
    const threeHoursAgo = NOW - 180 * MIN;
    const b = body.buckets.find(
      (x: any) =>
        Date.parse(x.start) <= threeHoursAgo &&
        Date.parse(x.start) + 30 * MIN > threeHoursAgo,
    );
    expect(b).toBeDefined();
    expect(b.peak).toBe(0);
  });

  test("`spans` counts working stretches, not sessions or rows", async () => {
    const { body } = await cget("/api/concurrency?window=1440");
    // sessA main (one 30-min stretch), ag1, ag2, sessB, and the idle session's
    // TWO one-row stretches = 6.
    expect(body.spans).toBe(6);
  });

});

describe("GET /metrics", () => {
  // Sum the numeric samples of a metric, optionally filtered by a label match.
  const sumMetric = (text: string, name: string, labelMatch?: RegExp) =>
    text
      .split("\n")
      .filter((l) => l.startsWith(name) && !l.startsWith("#"))
      .filter((l) => (labelMatch ? labelMatch.test(l) : true))
      .reduce((n, l) => n + Number(l.slice(l.lastIndexOf(" ") + 1)), 0);

  test("summed token series equal grandTotals().totalTokens (exact)", async () => {
    const text = await (await fetch(base + "/metrics")).text();
    expect(sumMetric(text, "claudeusage_tokens_total")).toBe(
      store.grandTotals().totalTokens,
    );
  });

  test("summed cost series equals grandTotals().costUSD (float tolerance)", async () => {
    const text = await (await fetch(base + "/metrics")).text();
    expect(sumMetric(text, "claudeusage_cost_usd_total")).toBeCloseTo(
      store.grandTotals().costUSD,
      6,
    );
  });

});

describe("newestFileMtimeMs (transport freshness probe)", () => {
  test("finds the newest file at any depth, and null for an empty/absent tree", () => {
    const d = mkdtempSync(join(tmpdir(), "agent-usage-mtime-"));
    expect(newestFileMtimeMs(join(d, "does-not-exist"))).toBeNull();
    expect(newestFileMtimeMs(d)).toBeNull(); // exists, holds no file

    // Both mtimes are in the PAST, deliberately: the probe clamps to now, so a
    // fixture dated 2033 would be testing the clamp instead of the walk.
    mkdirSync(join(d, "a", "b", "c"), { recursive: true });
    writeFileSync(join(d, "a", "old.jsonl"), "x");
    utimesSync(join(d, "a", "old.jsonl"), new Date(1e12), new Date(1e12));
    writeFileSync(join(d, "a", "b", "c", "new.jsonl"), "y");
    utimesSync(join(d, "a", "b", "c", "new.jsonl"), new Date(1.5e12), new Date(1.5e12));

    // The DEEPEST file is the newest one — a one-level scan would miss it,
    // which is the whole reason the probe walks the tree.
    expect(newestFileMtimeMs(d)).toBe(1.5e12);
    rmSync(d, { recursive: true, force: true });
  });

  test("does not follow symlinks out of the tree (lstat, not stat)", () => {
    // The bug: `statSync` resolves the link and reports its TARGET's mtime, so
    // one symlink pointing anywhere outside the synced tree makes an unrelated
    // file's mtime read as transport freshness. Reproduced with a tree whose
    // only real file was from 2020 and a link to a 2026 file elsewhere: the
    // probe reported 2026, i.e. "the transport is current" about a transport
    // that had landed nothing in six years.
    const d = mkdtempSync(join(tmpdir(), "agent-usage-symlink-"));
    const outside = mkdtempSync(join(tmpdir(), "agent-usage-outside-"));

    const stale = join(d, "really-landed.jsonl");
    writeFileSync(stale, "x");
    utimesSync(stale, new Date(1e12), new Date(1e12));

    const fresh = join(outside, "not-part-of-the-transport.jsonl");
    writeFileSync(fresh, "y");
    utimesSync(fresh, new Date(1.5e12), new Date(1.5e12));
    symlinkSync(fresh, join(d, "link.jsonl"));

    // The link's OWN mtime (creation time, i.e. now) is not what we want either,
    // but it is bounded by now and cannot come from an unrelated file's clock.
    // What must NOT happen is the target's 1.5e12 being reported.
    expect(newestFileMtimeMs(d)).not.toBe(1.5e12);
    expect(newestFileMtimeMs(d)!).toBeLessThanOrEqual(Date.now());

    rmSync(d, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  test("clamps a future mtime to now, so `time() - metric` cannot go negative", () => {
    // rsync -a preserves source mtimes, so a clock-skewed source machine
    // exports its skew straight into this gauge. A timestamp in the future
    // makes `time() - metric` negative — permanently under any threshold, so
    // the staleness alert is not merely wrong, it is DISARMED, and stays
    // disarmed until someone finds and deletes the file.
    const d = mkdtempSync(join(tmpdir(), "agent-usage-future-"));
    const f = join(d, "skewed.jsonl");
    writeFileSync(f, "x");
    const year2096 = new Date("2096-01-01T00:00:00Z");
    utimesSync(f, year2096, year2096);
    expect(statSync(f).mtimeMs).toBe(year2096.getTime()); // the fs really holds it

    const got = newestFileMtimeMs(d)!;
    expect(got).toBeLessThanOrEqual(Date.now());
    expect(got).toBeLessThan(year2096.getTime());
    rmSync(d, { recursive: true, force: true });
  });

});

describe("static assets", () => {

  test("the inline stylesheet parses, and its rules survive to a real parser", async () => {
    // A GUARD FOR A FAILURE NOTHING ELSE HERE CAN SEE. The sheet is prose-heavy
    // (this repo's comments carry the design record) and it lives inside a
    // TEMPLATE LITERAL, so a comment that closes early — a paragraph left
    // sitting after a `*/` instead of inside it — is not a TypeScript error and
    // not a test failure. It is valid string content that the BROWSER then
    // drops on the floor: the prose is parsed as CSS, and every rule from the
    // break to the next recovery point stops applying. Measured when it
    // happened on this sheet: `.live-kid`'s padding resolved to 0 and
    // `.live-kdot` to zero width, with 1115 tests and `tsc` green.
    //
    // THE CHECK IS A STRUCTURAL INVARIANT, NOT A DELIMITER COUNT, and the
    // difference is the whole reason this test is worth having. Two earlier
    // shapes were tried and both were measured to be too weak:
    //
    //   * Walking `/*`/`*/` for a depth of -1 or 2 catches a STRAY `*/` and
    //     misses the BALANCED escape, where the prose runs to the next `/*` and
    //     the delimiters still pair up. Both delete rules; only one is
    //     unbalanced. It also fails the build on CORRECT css the day someone
    //     documents a rule with a literal `*/` in prose — a live hazard in a
    //     sheet that carries its design record in comments.
    //   * Probing named rules (`.live-kid` has `padding-left: 36px`) misses
    //     both shapes outright. Leaked prose is parsed as a SELECTOR and
    //     swallows exactly the one rule that follows it, so the probe has to
    //     name that rule to fire. Measured: both shapes lost `.live-kids` and
    //     nothing else, 315 rules -> 314, with every probed rule intact.
    //
    // So: strip the comments, count the blocks the source declares, and require
    // the parser to have produced exactly that many rules. Leaked prose absorbs
    // its follower and the counts diverge, wherever in the sheet it happens and
    // whichever shape it takes. Nothing to maintain as rules are added.
    const html = await (await fetch(base + "/")).text();
    const style = /<style[^>]*>([\s\S]*?)<\/style>/.exec(html);
    expect(style).not.toBeNull(); // never a silent slice of the wrong bytes
    const css = style![1]!;
    expect(css.length).toBeGreaterThan(1000);

    // Top-level blocks only: `@keyframes`/`@media` nest, and each is ONE rule
    // to the parser too, so depth-0 openings are the thing both sides agree on.
    let depth = 0;
    let blocks = 0;
    for (const ch of css.replace(/\/\*[\s\S]*?\*\//g, "")) {
      if (ch === "{") depth++ === 0 && blocks++;
      else if (ch === "}") depth--;
    }
    expect(blocks).toBeGreaterThan(300); // the sheet is real, not a stub

    const window = new Window();
    const el = window.document.createElement("style");
    el.textContent = css;
    window.document.head.appendChild(el);
    const sheet = (el as unknown as { sheet: CSSStyleSheet }).sheet;

    // THE INVARIANT: every block the source declares became a rule.
    expect(sheet.cssRules.length).toBe(blocks);

    // And the three geometry facts the panel's alignment rests on, asserted on
    // their PARSED values — the uniform left gutter, the child indent, and the
    // child dot. Belt to the invariant's braces: these also fail on a
    // truncation that happens to drop whole blocks evenly.
    const rules = new Map<string, CSSStyleDeclaration>();
    for (const rule of sheet.cssRules) {
      const r = rule as CSSStyleRule;
      if (r.selectorText) rules.set(r.selectorText, r.style);
    }
    expect(rules.get(".live-twisty.empty")?.getPropertyValue("pointer-events")).toBe("none");
    expect(rules.get(".live-kid")?.getPropertyValue("padding-left")).toBe("36px");
    expect(rules.get(".live-kdot")?.getPropertyValue("width")).toBe("6px");

    window.close();
  });

  test("nothing in the browser bundle reaches node:fs or node:path", async () => {
    // THE SIBLING OF THE TEST ABOVE, AND IT BUILDS ITS OWN BUNDLE ON PURPOSE.
    // The route serves a MINIFIED build, and minification is what decides which
    // of these readings survives. Measured on ca525b3's minified bundle, with
    // the modules still in it: `assertPath` 0, `HeartbeatStore` 0, and the stub
    // marker 0 as spelled below (minified, it emits `=(()=>({}))`, with no
    // spaces) — three of the six blind. `existsSync` 2 and `mkdirSync` 1 DO
    // survive, as destructuring keys. So the served bundle is not a place this
    // invariant can be asserted whole, and it was never asserted there at all:
    // `webclient.test.ts` only claimed it in prose while four `node:fs` stubs,
    // an inlined 10 KB `node:path` polyfill and the 647-line `HeartbeatStore`
    // shipped inside `/app.js`.
    //
    // So: an UNMINIFIED build of the same entrypoint, where the names survive.
    // Measured at ca525b3 before the fix — stubs 2, `existsSync` 4,
    // `mkdirSync` 2, `assertPath` 11, `HeartbeatStore` 5, one `// node:path`
    // module banner — and 0 for every one of them after.
    // No `outdir`, so this build stays in memory and writes nothing — the same
    // call `routes.ts` makes for `/app.js`, minus the minification. (`write` is
    // not passed: the pinned `bun-types` has no such field on `BuildConfig`, and
    // it would be a no-op here anyway.)
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "..", "src", "webclient.ts")],
      target: "browser",
      minify: false,
    });
    expect(built.success).toBe(true);
    const js = await built.outputs[0]!.text();
    const count = (re: RegExp): number => (js.match(re) ?? []).length;

    // ONE object, ONE assertion, on purpose: six separate `expect`s would let
    // the first non-zero reading hide the other five, and the point of listing
    // six is that they say WHICH module rode in. This way a regression prints
    // the whole picture.
    expect({
      // Bun does not FAIL a browser build that imports a node builtin it has no
      // polyfill for — it emits `var {existsSync} = (() => ({}));`, a stub whose
      // every call throws at runtime, and says nothing. That assignment shape is
      // the marker; the bare `(() => ({}))` is not, because `.catch(() => ({}))`
      // is ordinary app code and appears twice in this bundle.
      builtinStubs: count(/= \(\(\) => \(\{\}\)\)/g),
      // `node:path` DOES have a polyfill, which is worse than a stub: 10 KB of
      // POSIX path arithmetic silently inlined. Both its module banner and its
      // private `assertPath` name it.
      nodeBanners: js.match(/^\/\/ node:.*$/gm) ?? [],
      assertPath: count(/assertPath/g),
      // ...and the names that say WHICH server module reached in.
      existsSync: count(/existsSync/g),
      mkdirSync: count(/mkdirSync/g),
      heartbeatStore: count(/HeartbeatStore/g),
    }).toEqual({
      builtinStubs: 0,
      nodeBanners: [],
      assertPath: 0,
      existsSync: 0,
      mkdirSync: 0,
      heartbeatStore: 0,
    });
  });

  test("no browser-side module imports a server-only one", () => {
    // THE ONE-WAY RULE, checked on the import graph rather than on the bundle's
    // text — because the bundle only shows what a regression already cost,
    // while this names the edge that caused it.
    //
    // "Server-only" is not a list to keep in step with the code: a module is
    // server-only exactly when it VALUE-reaches `node:*`, `bun:sqlite` or
    // `bun:ffi`. Type-only imports are erased by the compiler and are not
    // edges — `plans.ts` takes `CampaignCensusRow` from `store.ts` that way on
    // purpose, and says so at the import.
    const SRC = join(import.meta.dir, "..", "src");
    const read = (m: string): string => readFileSync(join(SRC, m + ".ts"), "utf8");
    /**
     * Value-imports only, ASKED OF THE COMPILER rather than of a regex.
     *
     * `Bun.Transpiler` is the same parser that builds `/app.js`, so its answer
     * is the graph the bundler walks: it erases `import type {…}`, `export type
     * {…}` AND the inline `import { type X } from …` specifier this repo uses,
     * it keeps a value re-export (`export { E } from …`) and a bare
     * side-effect import, and it reports a dynamic `import()` under its own
     * kind — which this rule does not count, since the browser set is about
     * what the bundle pulls in statically.
     *
     * The regex this replaced got two of those wrong. It cut each statement at
     * the first "from", so any clause CONTAINING that substring — `fromEntries`,
     * an alias `existsSync as fromFs`, a comment saying "read from disk" —
     * dropped the whole import (demonstrated with a used `node:fs` import that
     * the guard did not see); and it only recognised a leading `type` keyword,
     * so `import { type CampaignCensusRow } from "./store"` counted as a value
     * edge and would have failed this test for an import that compiles to
     * nothing.
     */
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const valueDeps = (src: string): { local: string[]; builtin: string[] } => {
      const local: string[] = [];
      const builtin: string[] = [];
      for (const imp of transpiler.scanImports(src)) {
        if (imp.kind !== "import-statement") continue;
        const spec = imp.path;
        if (spec.startsWith("./")) local.push(spec.slice(2).replace(/\.ts$/, ""));
        else if (/^(node:|bun:)/.test(spec)) builtin.push(spec);
      }
      return { local, builtin };
    };

    // The browser set is DERIVED, not listed: whatever `webclient.ts` reaches
    // is what ships, so a new page view joins it without anyone remembering to.
    const browser = new Set<string>();
    const edges: string[] = [];
    const walk = (mod: string): void => {
      if (browser.has(mod)) return;
      browser.add(mod);
      const { local, builtin } = valueDeps(read(mod));
      for (const b of builtin) edges.push(`src/${mod}.ts imports ${b}`);
      for (const d of local) walk(d);
    };
    walk("webclient");

    // ONE object again, for the reason the bundle test above gives: the
    // violation list and the module set below must not mask each other.
    //
    // `edges` is every builtin edge found while walking, carrying the module
    // that reaches it. `bun:sqlite` is the expensive one — a value import of
    // `store.ts` anywhere in here drags the whole database layer into a page —
    // and `node:fs` is the one that actually shipped.
    //
    // THE SET IS PINNED WHOLE, not floored at a size. `browser.size > 25` was
    // both halves of a bad bargain: it passes with a walk that silently stopped
    // (26 of 31 modules reached is not distinguishable from 31), and it says
    // nothing about WHICH modules ship. The sorted list below fails on any move
    // in either direction — a new page view joining the bundle, or a module
    // dropping out because an import stopped being seen — and the fix for a
    // legitimate addition is one line here, which is the moment to ask whether
    // the newcomer belongs in a page.
    expect({ edges, browser: [...browser].sort() }).toEqual({
      edges: [],
      browser: [
        "agentsheet",
        "campaigncard",
        "chartpaint",
        "chartwidth",
        "concurrency",
        "events",
        "format",
        "former-repos",
        "group",
        "hbshared",
        "limitspanel",
        "live-format",
        "livestate",
        "liveview",
        "parse",
        "pipeline-ledger",
        "pipelineview",
        "plans",
        "plansview",
        "pref",
        "project",
        "providers",
        "rework",
        "ribbon",
        "rowheight",
        "searchpalette",
        "searchshared",
        "series",
        "split",
        "timeline-util",
        "webclient",
        "webshared",
      ],
    });
  });

});

describe("GET /api/session-prompts", () => {
  // Its own store + server: this suite points message rows at hand-written
  // transcripts (test/fixtures/prompts + temp files), which must never land in
  // fixtures/projects — that tree is scanned with exact-count assertions here
  // and in scan.test.ts.
  const PROMPT_FIXTURES = join(import.meta.dir, "fixtures", "prompts");
  /**
   * The `sourceBase` this suite's server runs with — the stand-in for a
   * deployment's `SyncConfig.baseDir`. Fixed to the test dir rather than taken
   * from the ambient cwd, which is the property under test.
   */
  const PROMPT_SOURCE_BASE = import.meta.dir;
  let pdir: string;
  let pstore: SqliteStore;
  let prunning: RunningServer;
  let pbase: string;

  /** A minimal message row — only session/source/agent are load-bearing here. */
  const prow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
    dedupKey: `${over.messageId} req`,
    requestId: "req",
    timestamp: "2026-07-20T10:00:00.000Z",
    model: "claude-opus-4-8",
    project: "/Users/rune/source/private/torrent-manager",
    sessionId: "sess-a",
    sourceFile: "/nowhere.jsonl",
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
    ...over,
  });

  const pget = async (path: string) => {
    const r = await fetch(pbase + path);
    return { status: r.status, body: await r.json() };
  };

  const line = (o: Record<string, unknown>) => JSON.stringify(o) + "\n";
  const userLine = (o: {
    sessionId: string;
    uuid: string;
    timestamp: string;
    content: unknown;
    extra?: Record<string, unknown>;
  }) =>
    line({
      type: "user",
      sessionId: o.sessionId,
      uuid: o.uuid,
      timestamp: o.timestamp,
      ...(o.extra ?? {}),
      message: { role: "user", content: o.content },
    });

  beforeAll(async () => {
    pdir = mkdtempSync(join(tmpdir(), "agent-usage-prompts-"));
    pstore = new SqliteStore(join(pdir, "p.db"), { host: "test-host" });

    // The shared multi-turn fixture, referenced by a RELATIVE path so the
    // endpoint's `sourceBase` resolution (remote roots are spelled
    // `data/remote/<host>` in the config, relative to the config file) is
    // exercised too. Both sessions live in the same file.
    //
    // Relative to PROMPT_SOURCE_BASE, which is handed to `startServer` below —
    // NOT to the process cwd, which is what this used to be and what
    // `resolveSourceFile` exists to remove: a stored key's meaning must not
    // depend on where the server was started.
    const relFixture = relative(
      PROMPT_SOURCE_BASE,
      join(PROMPT_FIXTURES, "multi-turn.jsonl"),
    );
    pstore.upsert(prow({ messageId: "a", sessionId: "sess-a", sourceFile: relFixture }));
    pstore.upsert(prow({ messageId: "b", sessionId: "sess-b", sourceFile: relFixture }));

    // A SECOND endpoint reading a relative key through `sourceBase`. One
    // endpoint's worth of coverage is not enough: `sourceBase` is threaded
    // through every transcript reader by hand, so a dropped argument at any
    // other call site compiles and passes with only the prompts test watching.
    pstore.upsert(
      prow({
        messageId: "reltools",
        sessionId: "sess-rel-tools",
        sourceFile: relative(
          PROMPT_SOURCE_BASE,
          join(PROMPT_FIXTURES, "relative-tools.jsonl"),
        ),
      }),
    );

    // Subagent rows only => no main-loop transcript at all.
    pstore.upsert(
      prow({ messageId: "sub", sessionId: "sess-subagent-only", sourceFile: join(pdir, "agent-a1.jsonl"), agentId: "a1" }),
    );

    // Subagent rows only, but the MAIN transcript is on disk one dir up: the
    // scanner read it and produced no `agent_id IS NULL` usage rows (123 such
    // sessions in the real corpus). The endpoint must find and read it.
    const fbDir = join(pdir, "fallback");
    mkdirSync(join(fbDir, "subagents"), { recursive: true });
    writeFileSync(
      join(fbDir, "sess-fallback.jsonl"),
      userLine({ sessionId: "sess-fallback", uuid: "fb1", timestamp: "2026-07-20T10:00:00.000Z", content: "found by walking up" }),
    );
    pstore.upsert(
      prow({ messageId: "fb", sessionId: "sess-fallback", sourceFile: join(fbDir, "subagents", "agent-a9.jsonl"), agentId: "a9" }),
    );

    // Indexed file that no longer exists on disk (aged out).
    pstore.upsert(
      prow({ messageId: "gone", sessionId: "sess-gone", sourceFile: join(pdir, "vanished.jsonl") }),
    );

    // A real file whose every user turn is injected noise.
    const noiseFile = join(pdir, "noise.jsonl");
    writeFileSync(
      noiseFile,
      userLine({ sessionId: "sess-noise", uuid: "n1", timestamp: "2026-07-20T10:00:00.000Z", content: "<conversation_history>bot context</conversation_history>" }) +
        userLine({ sessionId: "sess-noise", uuid: "n2", timestamp: "2026-07-20T10:01:00.000Z", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] }),
    );
    pstore.upsert(prow({ messageId: "noise", sessionId: "sess-noise", sourceFile: noiseFile }));

    // Partial read: one file readable but promptless, one file gone.
    pstore.upsert(prow({ messageId: "p1", sessionId: "sess-partial", sourceFile: noiseFile, timestamp: "2026-07-20T09:00:00.000Z" }));
    pstore.upsert(
      prow({ messageId: "p2", sessionId: "sess-partial", sourceFile: join(pdir, "also-vanished.jsonl"), timestamp: "2026-07-20T11:00:00.000Z" }),
    );

    // 600 prompts: only the newest 500 survive.
    const manyFile = join(pdir, "many.jsonl");
    let many = "";
    for (let i = 0; i < 600; i++) {
      many += userLine({
        sessionId: "sess-many",
        uuid: `m${i}`,
        // Minute-resolution timestamps, zero-padded so string order == time order.
        timestamp: `2026-07-20T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`,
        content: `prompt ${i}`,
      });
    }
    writeFileSync(manyFile, many);
    pstore.upsert(prow({ messageId: "many", sessionId: "sess-many", sourceFile: manyFile }));

    // One prompt past the 100k per-prompt cap.
    const hugeFile = join(pdir, "huge.jsonl");
    writeFileSync(
      hugeFile,
      userLine({ sessionId: "sess-huge", uuid: "h1", timestamp: "2026-07-20T10:00:00.000Z", content: "y".repeat(100_050) }),
    );
    pstore.upsert(prow({ messageId: "huge", sessionId: "sess-huge", sourceFile: hugeFile }));

    // Per-prompt cost fixture: two prompts (10:00, 10:10) with usage rows
    // deliberately placed BEFORE the first, BETWEEN the two, and AFTER the last
    // — the three cases the bucket walk has to get right — plus two distinct
    // subagents inside the first window only.
    const costFile = join(pdir, "cost.jsonl");
    writeFileSync(
      costFile,
      userLine({ sessionId: "sess-cost", uuid: "c1", timestamp: "2026-07-20T10:00:00.000Z", content: "first prompt" }) +
        userLine({ sessionId: "sess-cost", uuid: "c2", timestamp: "2026-07-20T10:10:00.000Z", content: "second prompt" }),
    );
    const crow = (messageId: string, timestamp: string, agentId: string | null) =>
      prow({ messageId, sessionId: "sess-cost", sourceFile: costFile, timestamp, agentId, input: 1000, output: 100 });
    pstore.upsert(crow("cpre", "2026-07-20T09:30:00.000Z", null)); // before prompt 1
    pstore.upsert(crow("cm1", "2026-07-20T10:01:00.000Z", null)); // window 1, main
    pstore.upsert(crow("cm2", "2026-07-20T10:02:00.000Z", "ag1")); // window 1, agent A
    pstore.upsert(crow("cm3", "2026-07-20T10:03:00.000Z", "ag1")); // same agent again
    pstore.upsert(crow("cm4", "2026-07-20T10:05:00.000Z", "ag2")); // window 1, agent B
    pstore.upsert(crow("cm5", "2026-07-20T10:10:00.000Z", null)); // exactly ON prompt 2
    pstore.upsert(crow("cm6", "2026-07-20T11:00:00.000Z", null)); // after the last prompt

    // Same shape, but one of the session's transcript files is gone: the list
    // may be missing prompts anywhere, so every cost must be withheld.
    const costMissingFile = join(pdir, "cost-missing.jsonl");
    writeFileSync(
      costMissingFile,
      userLine({ sessionId: "sess-cost-missing", uuid: "cm", timestamp: "2026-07-20T10:00:00.000Z", content: "only surviving prompt" }),
    );
    pstore.upsert(prow({ messageId: "cx1", sessionId: "sess-cost-missing", sourceFile: costMissingFile, timestamp: "2026-07-20T10:01:00.000Z" }));
    pstore.upsert(prow({ messageId: "cx2", sessionId: "sess-cost-missing", sourceFile: join(pdir, "cost-vanished.jsonl"), timestamp: "2026-07-20T11:00:00.000Z" }));

    // A user line with no `timestamp` at all — the collector emits "" for it,
    // and an undatable prompt cannot open a cost window.
    const costUndatedFile = join(pdir, "cost-undated.jsonl");
    writeFileSync(
      costUndatedFile,
      line({ type: "user", sessionId: "sess-cost-undated", uuid: "u1", message: { role: "user", content: "undated prompt" } }) +
        userLine({ sessionId: "sess-cost-undated", uuid: "u2", timestamp: "2026-07-20T10:00:00.000Z", content: "dated prompt" }),
    );
    pstore.upsert(prow({ messageId: "cu1", sessionId: "sess-cost-undated", sourceFile: costUndatedFile, timestamp: "2026-07-20T10:05:00.000Z" }));

    // Two sessions INGESTED by the real scanner, not hand-seeded: sess-peer was
    // launched by another session (two peer messages, a hand-back in the same
    // `origin.kind: "peer"` shape, then a typed prompt) and renamed twice;
    // sess-folder carries its project's folder name as its `/rename` name.
    const peerTree = join(pdir, "peer-tree", "-proj");
    mkdirSync(peerTree, { recursive: true });
    const crossMsg = (body: string) =>
      `Another Claude session sent a message:\n<cross-session-message from="uds:/tmp/x.sock" ` +
      `from-name="muninn-a6" from-mode="prompting">\n${body}\n</cross-session-message>\n\nThis came from another Claude session.`;
    const assistantLine = (sessionId: string, id: string, timestamp: string) =>
      line({
        type: "assistant",
        sessionId,
        uuid: `as-${id}`,
        timestamp,
        cwd: "/Users/rune/source/private/torrent-manager",
        requestId: `req-${id}`,
        message: {
          id: `msg-${id}`,
          role: "assistant",
          model: "claude-opus-4-8",
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      });
    const peerUser = (uuid: string, timestamp: string, content: string, origin: Record<string, unknown>) =>
      userLine({
        sessionId: "sess-peer",
        uuid,
        timestamp,
        content,
        extra: { isMeta: true, cwd: "/Users/rune/source/private/torrent-manager", origin: { kind: "peer", ...origin } },
      });
    writeFileSync(
      join(peerTree, "sess-peer.jsonl"),
      line({ type: "custom-title", customTitle: "first-name", sessionId: "sess-peer" }) +
        peerUser("pe1", "2026-07-20T10:00:00.000Z", crossMsg("Heads-up: a launch is coming"), {
          name: "muninn-a6",
          body: "Heads-up: a launch is coming",
        }) +
        assistantLine("sess-peer", "pa1", "2026-07-20T10:00:30.000Z") +
        peerUser(
          "pe2",
          "2026-07-20T10:05:00.000Z",
          'Another Claude session sent a message:\n<agent-message from="a1">\n[Subagent hand-back] PR open\n</agent-message>',
          { name: "opus-implementer", body: "[Subagent hand-back] PR open", handback: true },
        ) +
        peerUser("pe3", "2026-07-20T10:10:00.000Z", crossMsg("Launch: run /fable-orchestrate plans/x.mdx"), {
          name: "muninn-a6",
          body: "Launch: run /fable-orchestrate plans/x.mdx",
        }) +
        userLine({
          sessionId: "sess-peer",
          uuid: "pe4",
          timestamp: "2026-07-20T10:20:00.000Z",
          content: "a typed follow-up",
        }) +
        line({ type: "custom-title", customTitle: "build-thing", sessionId: "sess-peer" }),
    );
    writeFileSync(
      join(peerTree, "sess-folder.jsonl"),
      line({ type: "custom-title", customTitle: "torrent-manager", sessionId: "sess-folder" }) +
        userLine({
          sessionId: "sess-folder",
          uuid: "fo1",
          timestamp: "2026-07-20T10:00:00.000Z",
          content: "the descriptive prompt",
          extra: { cwd: "/Users/rune/source/private/torrent-manager" },
        }) +
        assistantLine("sess-folder", "fa1", "2026-07-20T10:00:30.000Z"),
    );
    new UsageScanner({
      isProjectRoot: (p: string) => p === "/Users/rune/source/private/torrent-manager",
      cursors: pstore,
      rows: pstore,
      sessionMeta: pstore,
      text: pstore,
    }).scan([join(pdir, "peer-tree")]);

    prunning = await startServer({
      heartbeatPath: null,
      store: pstore,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      sourceBase: PROMPT_SOURCE_BASE,
      rateLimitsDir: join(pdir, "no-ratelimits"),
    });
    pbase = `http://127.0.0.1:${prunning.port}`;
  });

  afterAll(() => {
    prunning.stop();
    pstore.close();
    rmSync(pdir, { recursive: true, force: true });
  });

  test("returns every typed prompt, in full, oldest first", async () => {
    const { status, body } = await pget("/api/session-prompts?id=sess-a");
    expect(status).toBe(200);
    expect(body.sessionId).toBe("sess-a");
    expect(typeof body.generatedAt).toBe("string");
    expect(body.available).toBe(true);
    expect(body.reason).toBeUndefined();
    expect(body.truncation).toEqual({ byBytes: false, byCount: false });
    expect(body.filesMissing).toBe(0);
    expect(body.prompts.map((p: any) => [p.kind, p.text])).toEqual([
      ["prompt", "Fix the parser\n\n  keep this indent"],
      ["command", "/commit and push"],
      ["command", "/review the endpoint"],
      ["prompt", "<!-- research:jira -->\nWhat blocks the release?"],
      ["prompt", "Ship it"],
    ]);
    // Newlines and internal indentation survive the round trip.
    expect(body.prompts[0].text).toContain("\n\n  keep");
    expect(body.prompts.every((p: any) => p.truncated === false)).toBe(true);
    expect(body.prompts.map((p: any) => p.timestamp)).toEqual([
      "2026-07-20T10:00:00.000Z",
      "2026-07-20T10:01:00.000Z",
      "2026-07-20T10:02:00.000Z",
      "2026-07-20T10:03:00.000Z",
      "2026-07-20T10:08:00.000Z",
    ]);
  });

  test("a peer-launched session: peer messages ship as kind peer with the sender, hand-backs do not", async () => {
    const { status, body } = await pget("/api/session-prompts?id=sess-peer");
    expect(status).toBe(200);
    expect(body.prompts.map((p: any) => [p.kind, p.from ?? null, p.text])).toEqual([
      ["peer", "muninn-a6", "Heads-up: a launch is coming"],
      ["peer", "muninn-a6", "Launch: run /fable-orchestrate plans/x.mdx"],
      ["prompt", null, "a typed follow-up"],
    ]);
  });

  test("/api/session meta shows the /rename name, and a folder name yields to the prompt title", async () => {
    const peer = await pget("/api/session?id=sess-peer");
    expect(peer.status).toBe(200);
    expect(peer.body.meta).toEqual({
      title: "build-thing",
      renamed: true,
      createdAt: "2026-07-20T10:00:00.000Z",
    });
    const folder = await pget("/api/session?id=sess-folder");
    expect(folder.body.meta).toEqual({
      title: "the descriptive prompt",
      renamed: false,
      createdAt: "2026-07-20T10:00:00.000Z",
    });
  });

  test("session-tools reads a relative key through sourceBase too", async () => {
    // The point is the RESOLUTION, not the counting: without `sourceBase`
    // reaching `collectSessionTools`, this file is unfindable and the endpoint
    // answers `filesMissing: 1` with an empty count — green under any assertion
    // that only checks the shape.
    const { status, body } = await pget("/api/session-tools?id=sess-rel-tools");
    expect(status).toBe(200);
    expect(body.available).toBe(true);
    expect(body.filesMissing).toBe(0);
    expect(body.mainToolCounts).toEqual({ Bash: 2, Read: 1 });
  });

  test("two sessions sharing one transcript file stay disjoint back-to-back", async () => {
    const a = await pget("/api/session-prompts?id=sess-a");
    const b = await pget("/api/session-prompts?id=sess-b");
    expect(b.body.available).toBe(true);
    expect(b.body.prompts.map((p: any) => p.text)).toEqual([
      "other session, first prompt",
      "other session, second prompt",
    ]);
    // Re-requesting the first session gives the same answer (no cache bleed).
    const a2 = await pget("/api/session-prompts?id=sess-a");
    expect(a2.body.prompts).toEqual(a.body.prompts);
    for (const p of a2.body.prompts) {
      expect(p.text).not.toContain("other session");
    }
  });

  test("no main-loop rows but the transcript IS on disk => read it anyway", async () => {
    const { status, body } = await pget("/api/session-prompts?id=sess-fallback");
    expect(status).toBe(200);
    expect(body.available).toBe(true);
    expect(body.reason).toBeUndefined();
    expect(body.prompts.map((p: any) => p.text)).toEqual(["found by walking up"]);
    expect(body.filesMissing).toBe(0);
  });

  test("aged-out transcript => file-missing, never a 500", async () => {
    const { status, body } = await pget("/api/session-prompts?id=sess-gone");
    expect(status).toBe(200);
    expect(body.available).toBe(false);
    expect(body.reason).toBe("file-missing");
    expect(body.filesMissing).toBe(1);
    expect(body.prompts).toEqual([]);
  });

  test("partial read ending empty => truncated, not no-prompts", async () => {
    const { body } = await pget("/api/session-prompts?id=sess-partial");
    expect(body.available).toBe(false);
    expect(body.reason).toBe("truncated");
    expect(body.filesMissing).toBe(1);
    expect(body.prompts).toEqual([]);
  });

  test("over 500 prompts: newest kept, oldest dropped, byCount set", async () => {
    const { body } = await pget("/api/session-prompts?id=sess-many");
    expect(body.available).toBe(true);
    expect(body.prompts.length).toBe(500);
    expect(body.truncation.byCount).toBe(true);
    expect(body.prompts[0].text).toBe("prompt 100");
    expect(body.prompts[499].text).toBe("prompt 599");
  });

  test("a prompt past the per-prompt cap is cut and flagged", async () => {
    const { body } = await pget("/api/session-prompts?id=sess-huge");
    expect(body.available).toBe(true);
    expect(body.prompts.length).toBe(1);
    expect(body.prompts[0].text.length).toBe(100_000);
    expect(body.prompts[0].truncated).toBe(true);
  });

  test("per-prompt cost buckets the work that followed each prompt", async () => {
    const { body } = await pget("/api/session-prompts?id=sess-cost");
    expect(body.costUnavailable).toBeUndefined();
    expect(body.prompts.map((p: any) => p.text)).toEqual(["first prompt", "second prompt"]);

    // Rows older than the first prompt are their own visible bucket.
    expect(body.preFirstPrompt.messages).toBe(1);
    expect(body.preFirstPrompt.agentRuns).toBe(0);
    expect(body.preFirstPrompt.totalUSD).toBeGreaterThan(0);
    expect(body.preFirstPrompt.agentsUSD).toBe(0);

    // Window 1 = [10:00, 10:10): one main row + three agent rows from two agents.
    const w1 = body.prompts[0].cost;
    expect(w1.messages).toBe(4);
    expect(w1.agentRuns).toBe(2);
    expect(w1.totalTokens).toBe(4 * 1100);
    expect(w1.mainUSD).toBeGreaterThan(0);
    expect(w1.agentsUSD).toBeCloseTo(3 * w1.mainUSD, 10);
    expect(w1.totalUSD).toBeCloseTo(w1.mainUSD + w1.agentsUSD, 10);

    // Window 2 = [10:10, ∞): the row exactly ON the boundary belongs here (the
    // bucket is half-open on the LEFT), plus everything after the last prompt.
    const w2 = body.prompts[1].cost;
    expect(w2.messages).toBe(2);
    expect(w2.agentRuns).toBe(0);
    expect(w2.agentsUSD).toBe(0);
  });

  test("prompt costs + preFirstPrompt conserve the session's total cost", async () => {
    const { body } = await pget("/api/session-prompts?id=sess-cost");
    const detail = pstore.sessionDetail("sess-cost")!;
    const sumUSD =
      body.preFirstPrompt.totalUSD +
      body.prompts.reduce((n: number, p: any) => n + p.cost.totalUSD, 0);
    const sumMsgs =
      body.preFirstPrompt.messages +
      body.prompts.reduce((n: number, p: any) => n + p.cost.messages, 0);
    const sumTokens =
      body.preFirstPrompt.totalTokens +
      body.prompts.reduce((n: number, p: any) => n + p.cost.totalTokens, 0);
    // Every row lands in exactly one bucket — an off-by-one at any boundary
    // either double-counts or drops a row, and this catches both.
    expect(sumUSD).toBeCloseTo(detail.totals.costUSD, 10);
    expect(sumMsgs).toBe(detail.totals.messages);
    expect(sumTokens).toBe(detail.totals.totalTokens);
  });

  test("a missing transcript file withholds every cost", async () => {
    const { body } = await pget("/api/session-prompts?id=sess-cost-missing");
    expect(body.available).toBe(true);
    expect(body.filesMissing).toBe(1);
    expect(body.costUnavailable).toBe("incomplete-prompt-list");
    expect(body.preFirstPrompt).toBeUndefined();
    expect(body.prompts.every((p: any) => p.cost === null)).toBe(true);
  });

  test("byCount alone does NOT withhold costs — the shed history is preFirstPrompt", async () => {
    const { body } = await pget("/api/session-prompts?id=sess-many");
    expect(body.truncation.byCount).toBe(true);
    expect(body.costUnavailable).toBeUndefined();
    expect(body.preFirstPrompt).toBeDefined();
    expect(body.prompts.every((p: any) => p.cost !== null)).toBe(true);
  });

  test("a prompt with no timestamp gets cost: null and opens no window", async () => {
    const { body } = await pget("/api/session-prompts?id=sess-cost-undated");
    // Stable sort puts the "" timestamp first.
    expect(body.prompts.map((p: any) => p.text)).toEqual(["undated prompt", "dated prompt"]);
    expect(body.prompts[0].cost).toBeNull();
    // The 10:05 row is after the DATED prompt, so it belongs to that window and
    // not to preFirstPrompt.
    expect(body.prompts[1].cost.messages).toBe(1);
    expect(body.preFirstPrompt.messages).toBe(0);
  });

  test("an undated prompt also nulls the PRECEDING prompt's bucket", () => {
    // Unit-level, because the collector's stable sort always puts the "" stamp
    // first — the "dated, then undated" order can't be produced over HTTP.
    const mrow = (timestamp: string, agentId: string | null = null) => ({
      timestamp,
      model: "claude-opus-4-8",
      agentId,
      input: 1000,
      output: 100,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
    });
    const { perPrompt, preFirstPrompt } = bucketPromptCosts(
      [
        { timestamp: "2026-07-20T10:00:00.000Z" }, // swallows the undated one's work
        { timestamp: "" }, // undated
        { timestamp: "2026-07-20T10:30:00.000Z" }, // unaffected
      ],
      [
        mrow("2026-07-20T09:00:00.000Z"), // preFirstPrompt
        mrow("2026-07-20T10:05:00.000Z"), // would have been bucket 0
        mrow("2026-07-20T10:15:00.000Z"), // ditto — actually the undated prompt's
        mrow("2026-07-20T10:45:00.000Z"), // bucket 2
      ],
    );
    // Bucket 0's window silently absorbed whatever followed the undated prompt,
    // so reporting a number would overstate it: null, not an inflated chip.
    expect(perPrompt[0]).toBeNull();
    expect(perPrompt[1]).toBeNull();
    expect(perPrompt[2]!.messages).toBe(1);
    expect(preFirstPrompt.messages).toBe(1);
  });

  test("the byte budget skips the OLDEST files and sets byBytes", async () => {
    const newest = join(pdir, "budget-new.jsonl");
    const oldest = join(pdir, "budget-old.jsonl");
    writeFileSync(newest, userLine({ sessionId: "sess-budget", uuid: "n", timestamp: "2026-07-20T12:00:00.000Z", content: "newest prompt" }));
    writeFileSync(oldest, userLine({ sessionId: "sess-budget", uuid: "o", timestamp: "2026-07-20T09:00:00.000Z", content: "oldest prompt" }));

    const newSize = statSync(newest).size;
    const oldSize = statSync(oldest).size;

    // Newest-first order, budget big enough for the first file only. Files are
    // read WHOLE or not at all — the second one is skipped entirely, so what is
    // lost is the oldest history, never the oldest prompts of a newer file.
    const read = await collectSessionPrompts([newest, oldest], "sess-budget", {
      byteBudget: newSize,
    });
    expect(read.byBytes).toBe(true);
    expect(read.filesRead).toBe(1);
    expect(read.filesMissing).toBe(0);
    expect(read.prompts.map((p) => p.text)).toEqual(["newest prompt"]);

    // Budget EXACTLY consumed with nothing skipped is not truncation.
    const exact = await collectSessionPrompts([newest, oldest], "sess-budget", {
      byteBudget: newSize + oldSize,
    });
    expect(exact.byBytes).toBe(false);
    expect(exact.filesRead).toBe(2);
    expect(exact.prompts.length).toBe(2);

    // A file too big to fit does not stop the walk: an older, smaller one still
    // gets read out of what is left.
    const big = join(pdir, "budget-big.jsonl");
    writeFileSync(
      big,
      userLine({ sessionId: "sess-budget", uuid: "b", timestamp: "2026-07-20T13:00:00.000Z", content: "x".repeat(4_000) }),
    );
    const skipped = await collectSessionPrompts([big, newest], "sess-budget", {
      byteBudget: newSize,
    });
    expect(skipped.byBytes).toBe(true);
    expect(skipped.filesRead).toBe(1);
    expect(skipped.prompts.map((p) => p.text)).toEqual(["newest prompt"]);

    // With budget to spare both files are read and merged oldest-first.
    const full = await collectSessionPrompts([newest, oldest], "sess-budget");
    expect(full.byBytes).toBe(false);
    expect(full.prompts.map((p) => p.text)).toEqual([
      "oldest prompt",
      "newest prompt",
    ]);
  });

  test("duplicate uuids across forked files are deduped", async () => {
    const forked = join(pdir, "forked.jsonl");
    const parent = join(pdir, "parent.jsonl");
    const shared = userLine({ sessionId: "sess-fork", uuid: "same", timestamp: "2026-07-20T10:00:00.000Z", content: "replayed prompt" });
    writeFileSync(parent, shared);
    writeFileSync(
      forked,
      shared + userLine({ sessionId: "sess-fork", uuid: "new", timestamp: "2026-07-20T10:05:00.000Z", content: "after the fork" }),
    );
    const read = await collectSessionPrompts([forked, parent], "sess-fork");
    expect(read.prompts.map((p) => p.text)).toEqual([
      "replayed prompt",
      "after the fork",
    ]);
  });

  describe("replies", () => {
    // An assistant entry as the CLI writes it: prose blocks plus, usually, the
    // tool calls that carry no prose at all.
    const asstLine = (o: {
      sessionId: string;
      uuid: string;
      timestamp: string;
      content: unknown;
      extra?: Record<string, unknown>;
    }) =>
      line({
        type: "assistant",
        sessionId: o.sessionId,
        uuid: o.uuid,
        timestamp: o.timestamp,
        ...(o.extra ?? {}),
        message: { role: "assistant", content: o.content },
      });
    const textBlock = (t: string) => [{ type: "text", text: t }];

    test("each prompt gets the turn's LAST prose, not its narration", async () => {
      const f = join(pdir, "replies.jsonl");
      writeFileSync(
        f,
        userLine({ sessionId: "sess-reply", uuid: "u1", timestamp: "2026-07-20T10:00:00.000Z", content: "first question" }) +
          asstLine({ sessionId: "sess-reply", uuid: "a1", timestamp: "2026-07-20T10:00:05.000Z", content: textBlock("Let me look.") }) +
          // A pure tool call in between: no prose, must not blank the reply.
          asstLine({ sessionId: "sess-reply", uuid: "a2", timestamp: "2026-07-20T10:00:06.000Z", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] }) +
          // The model's own tool loop — a user-role turn that is not a prompt,
          // so it must not open a new bucket and strand the answer below it.
          userLine({ sessionId: "sess-reply", uuid: "u2", timestamp: "2026-07-20T10:00:07.000Z", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] }) +
          asstLine({ sessionId: "sess-reply", uuid: "a3", timestamp: "2026-07-20T10:00:10.000Z", content: textBlock("Answer to the first.") }) +
          userLine({ sessionId: "sess-reply", uuid: "u3", timestamp: "2026-07-20T10:05:00.000Z", content: "second question" }) +
          asstLine({ sessionId: "sess-reply", uuid: "a4", timestamp: "2026-07-20T10:05:10.000Z", content: textBlock("Answer to the second.") }),
      );
      const read = await collectSessionPrompts([f], "sess-reply");
      expect(read.prompts.map((p) => p.reply)).toEqual([
        "Answer to the first.",
        "Answer to the second.",
      ]);
      expect(read.prompts.every((p) => p.replyTruncated === false)).toBe(true);
    });

    test("an auto-compact in the middle of a turn does not steal the reply", async () => {
      const f = join(pdir, "reply-compact.jsonl");
      writeFileSync(
        f,
        userLine({ sessionId: "sess-reply-compact", uuid: "u1", timestamp: "2026-07-20T10:00:00.000Z", content: "do the thing" }) +
          // The CLI's compaction boundary: a prose user turn nobody typed. It
          // must neither list as a prompt nor take the answer below it.
          userLine({
            sessionId: "sess-reply-compact",
            uuid: "c1",
            timestamp: "2026-07-20T10:02:00.000Z",
            content: "This session is being continued from a previous conversation that ran out of context.",
            extra: { isCompactSummary: true },
          }) +
          asstLine({ sessionId: "sess-reply-compact", uuid: "a1", timestamp: "2026-07-20T10:03:00.000Z", content: textBlock("Thing done.") }),
      );
      const read = await collectSessionPrompts([f], "sess-reply-compact");
      expect(read.prompts.map((p) => p.text)).toEqual(["do the thing"]);
      expect(read.prompts[0]!.reply).toBe("Thing done.");
    });

    test("a CLI API-error notice is not reported as the reply", async () => {
      const f = join(pdir, "reply-apierror.jsonl");
      writeFileSync(
        f,
        userLine({ sessionId: "sess-reply-err", uuid: "u1", timestamp: "2026-07-20T10:00:00.000Z", content: "run the review" }) +
          asstLine({ sessionId: "sess-reply-err", uuid: "a1", timestamp: "2026-07-20T10:00:05.000Z", content: textBlock("Kicking it off.") }) +
          asstLine({
            sessionId: "sess-reply-err",
            uuid: "a2",
            timestamp: "2026-07-20T10:00:09.000Z",
            content: textBlock("API Error: 529 Overloaded."),
            extra: { isApiErrorMessage: true, apiErrorStatus: 529 },
          }),
      );
      const read = await collectSessionPrompts([f], "sess-reply-err");
      expect(read.prompts[0]!.reply).toBe("Kicking it off.");
    });

    test("a quoted \"type\":\"user\" inside a tool call does not misroute prose", async () => {
      // The pre-filter is a substring test; the branch is on the parsed type.
      // An assistant line editing THIS function serialises the marker into its
      // tool_use input, and branching on the substring would drop its prose.
      const f = join(pdir, "reply-quoted-type.jsonl");
      writeFileSync(
        f,
        userLine({ sessionId: "sess-reply-quoted", uuid: "u1", timestamp: "2026-07-20T10:00:00.000Z", content: "edit the collector" }) +
          asstLine({
            sessionId: "sess-reply-quoted",
            uuid: "a1",
            timestamp: "2026-07-20T10:00:05.000Z",
            content: [
              { type: "text", text: "Edited." },
              { type: "tool_use", id: "t1", name: "Edit", input: { new_string: 'line.includes(\'"type":"user"\')' } },
            ],
          }),
      );
      const read = await collectSessionPrompts([f], "sess-reply-quoted");
      expect(read.prompts.length).toBe(1);
      expect(read.prompts[0]!.reply).toBe("Edited.");
    });

    test("a subagent's prose is not the main loop's answer", async () => {
      const f = join(pdir, "reply-sidechain.jsonl");
      writeFileSync(
        f,
        userLine({ sessionId: "sess-reply-side", uuid: "u1", timestamp: "2026-07-20T10:00:00.000Z", content: "delegate this" }) +
          asstLine({ sessionId: "sess-reply-side", uuid: "a1", timestamp: "2026-07-20T10:00:05.000Z", content: textBlock("Main loop closing."), }) +
          asstLine({ sessionId: "sess-reply-side", uuid: "a2", timestamp: "2026-07-20T10:00:09.000Z", content: textBlock("Subagent report."), extra: { isSidechain: true } }),
      );
      const read = await collectSessionPrompts([f], "sess-reply-side");
      expect(read.prompts[0]!.reply).toBe("Main loop closing.");
    });

    test("prose before the first prompt attaches to nothing", async () => {
      const f = join(pdir, "reply-orphan.jsonl");
      writeFileSync(
        f,
        asstLine({ sessionId: "sess-reply-orphan", uuid: "a0", timestamp: "2026-07-20T09:00:00.000Z", content: textBlock("Resumed-session leftovers.") }) +
          userLine({ sessionId: "sess-reply-orphan", uuid: "u1", timestamp: "2026-07-20T10:00:00.000Z", content: "the first prompt" }),
      );
      const read = await collectSessionPrompts([f], "sess-reply-orphan");
      expect(read.prompts.length).toBe(1);
      expect(read.prompts[0]!.reply).toBeNull();
    });
  });
});

describe("GET /api/session-tools", () => {
  // Own store + server, same reason as the two suites around it: these rows
  // point at hand-written transcripts under a temp dir.
  let tdir: string;
  let tstore: SqliteStore;
  let trunning: RunningServer;
  let tbase: string;

  const trow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
    dedupKey: `${over.messageId} req`,
    requestId: "req",
    timestamp: "2026-07-20T10:00:00.000Z",
    model: "claude-opus-4-8",
    project: "/Users/rune/source/private/torrent-manager",
    sessionId: "t-main",
    sourceFile: "/nowhere.jsonl",
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
    ...over,
  });

  const tget = async (path: string) => {
    const r = await fetch(tbase + path);
    return { status: r.status, body: await r.json() };
  };

  const jline = (o: Record<string, unknown>) => JSON.stringify(o) + "\n";
  const tuse = (name: string) => ({ type: "tool_use", id: "tu_" + name, name, input: {} });
  /** A main-loop assistant line: no sidechain flag, no agentId. */
  const asst = (
    sessionId: string,
    uuid: string,
    blocks: unknown[],
    extra: Record<string, unknown> = {},
  ) =>
    jline({
      type: "assistant",
      sessionId,
      uuid,
      timestamp: "2026-07-20T10:00:00.000Z",
      ...extra,
      message: { role: "assistant", content: blocks },
    });

  beforeAll(async () => {
    tdir = mkdtempSync(join(tmpdir(), "agent-usage-tools-"));
    tstore = new SqliteStore(join(tdir, "t.db"), { host: "test-host" });

    // Main session: multi-block lines, a repeated tool, a prototype-poisoning
    // tool name, an inline SIDECHAIN turn, an inline agentId turn, and a line
    // replayed from a DIFFERENT session — only the first three may be counted.
    const mainFile = join(tdir, "t-main.jsonl");
    writeFileSync(
      mainFile,
      asst("t-main", "m1", [tuse("Bash"), tuse("Read"), tuse("Bash")]) +
        asst("t-main", "m2", [tuse("Edit")]) +
        asst("t-main", "m3", [tuse("__proto__"), tuse("constructor")]) +
        // Text-only turn: no tool_use at all, must contribute nothing.
        asst("t-main", "m4", [{ type: "text", text: "done" }]) +
        // Inline sidechain agent turns living in the MAIN transcript.
        asst("t-main", "s1", [tuse("Grep")], { isSidechain: true }) +
        asst("t-main", "s2", [tuse("Glob")], { agentId: "ag1" }) +
        // A line replayed from another session (fork parent).
        asst("t-other", "o1", [tuse("WebFetch")]),
    );
    tstore.upsert(trow({ messageId: "t1", sessionId: "t-main", sourceFile: mainFile }));

    // Fork replay: the child file repeats the parent's lines verbatim, uuids
    // included, then adds one of its own. Both files are indexed for the same
    // session, so the counts must dedup across the file boundary.
    const parentFile = join(tdir, "t-fork-parent.jsonl");
    const forkFile = join(tdir, "t-fork-child.jsonl");
    const shared =
      asst("t-fork", "f1", [tuse("Read")]) + asst("t-fork", "f2", [tuse("Bash"), tuse("Bash")]);
    writeFileSync(parentFile, shared);
    writeFileSync(forkFile, shared + asst("t-fork", "f3", [tuse("Edit")]));
    tstore.upsert(
      trow({ messageId: "tf1", sessionId: "t-fork", sourceFile: parentFile, timestamp: "2026-07-20T10:00:00.000Z" }),
    );
    tstore.upsert(
      trow({ messageId: "tf2", sessionId: "t-fork", sourceFile: forkFile, timestamp: "2026-07-20T11:00:00.000Z" }),
    );

    // One readable file plus one that is gone: an incomplete read.
    tstore.upsert(
      trow({ messageId: "tp1", sessionId: "t-partial", sourceFile: mainFile, timestamp: "2026-07-20T09:00:00.000Z" }),
    );
    tstore.upsert(
      trow({ messageId: "tp2", sessionId: "t-partial", sourceFile: join(tdir, "vanished.jsonl"), timestamp: "2026-07-20T11:00:00.000Z" }),
    );

    // Every indexed file gone.
    tstore.upsert(trow({ messageId: "tg", sessionId: "t-gone", sourceFile: join(tdir, "also-gone.jsonl") }));

    // Subagent rows only, and no main transcript anywhere to walk up to.
    tstore.upsert(
      trow({ messageId: "ts", sessionId: "t-subagent-only", sourceFile: join(tdir, "agent-x1.jsonl"), agentId: "x1" }),
    );

    trunning = await startServer({
      heartbeatPath: null,
      store: tstore,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(tdir, "no-ratelimits"),
    });
    tbase = `http://127.0.0.1:${trunning.port}`;
  });

  afterAll(() => {
    trunning.stop();
    tstore.close();
    rmSync(tdir, { recursive: true, force: true });
  });

  test("counts main-loop tool_use blocks, several per line", async () => {
    const { status, body } = await tget("/api/session-tools?id=t-main");
    expect(status).toBe(200);
    expect(body.sessionId).toBe("t-main");
    expect(typeof body.generatedAt).toBe("string");
    expect(body.available).toBe(true);
    expect(body.reason).toBeUndefined();
    expect(body.toolCountsUnavailable).toBeUndefined();
    expect(body.truncation).toEqual({ byBytes: false });
    expect(body.filesMissing).toBe(0);
    // Built key by key: a `__proto__:` key in an object LITERAL is a prototype
    // assignment, not an own property, so the literal could never express this.
    // Grep is on an `isSidechain` line with NO agentId — main-loop work as far
    // as cost attribution is concerned, so it is counted here too (see below).
    const expected: Record<string, number> = {
      Bash: 2,
      Read: 1,
      Edit: 1,
      Grep: 1,
      constructor: 1,
    };
    Object.defineProperty(expected, "__proto__", {
      value: 1,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect(body.mainToolCounts).toEqual(expected);
  });

  test("a tool named __proto__ is an own key, not a prototype write", async () => {
    const read = await collectSessionTools([join(tdir, "t-main.jsonl")], "t-main");
    expect(Object.keys(read.mainToolCounts).sort()).toEqual([
      "Bash",
      "Edit",
      "Grep",
      "Read",
      "__proto__",
      "constructor",
    ]);
    expect(read.mainToolCounts["__proto__"]).toBe(1);
    expect(read.mainToolCounts["constructor"]).toBe(1);
    expect(JSON.parse(JSON.stringify(read.mainToolCounts)).__proto__).toBe(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("agentId turns and other sessions' lines are excluded", async () => {
    const { body } = await tget("/api/session-tools?id=t-main");
    // Glob is on a line carrying an agentId — it belongs to the per-agent panel.
    expect(body.mainToolCounts.Glob).toBeUndefined();
    // WebFetch came from a replayed `t-other` line in the same file.
    expect(body.mainToolCounts.WebFetch).toBeUndefined();
  });

  test("an isSidechain line WITHOUT an agentId counts as main loop", async () => {
    // The parser attributes such a line's usage row to the main loop (it falls
    // back to agentIdFromPath, null for a main transcript), so its tools must
    // land in the main count too — otherwise one line's cost and its tool calls
    // would be reported in two different panels.
    const { body } = await tget("/api/session-tools?id=t-main");
    expect(body.mainToolCounts.Grep).toBe(1);
  });

  test("a fork replaying its parent's lines is not double-counted", async () => {
    const { body } = await tget("/api/session-tools?id=t-fork");
    expect(body.available).toBe(true);
    expect(body.mainToolCounts).toEqual({ Read: 1, Bash: 2, Edit: 1 });
  });

  test("an incomplete read withholds the counts entirely", async () => {
    // A missing file: part of the history was never read.
    const missing = await tget("/api/session-tools?id=t-partial");
    expect(missing.body.available).toBe(true);
    expect(missing.body.filesMissing).toBe(1);
    expect(missing.body.mainToolCounts).toBeUndefined();
    expect(missing.body.toolCountsUnavailable).toBe("incomplete-transcript-read");

    // Same verdict from the byte budget: the file does not fit, so it is skipped
    // whole and `byBytes` is set.
    const budgeted = await collectSessionTools([join(tdir, "t-main.jsonl")], "t-main", {
      byteBudget: 10,
    });
    expect(budgeted.byBytes).toBe(true);
    expect(budgeted.filesRead).toBe(0);
    expect(budgeted.mainToolCounts).toEqual({});
  });

  test("unreadable / absent transcripts are fail-soft 200s with a reason", async () => {
    const gone = await tget("/api/session-tools?id=t-gone");
    expect(gone.status).toBe(200);
    expect(gone.body.available).toBe(false);
    expect(gone.body.reason).toBe("file-missing");
    expect(gone.body.filesMissing).toBe(1);
    expect(gone.body.mainToolCounts).toBeUndefined();
    expect(gone.body.toolCountsUnavailable).toBe("incomplete-transcript-read");

    const none = await tget("/api/session-tools?id=t-subagent-only");
    expect(none.status).toBe(200);
    expect(none.body.available).toBe(false);
    expect(none.body.reason).toBe("no-transcript");
    // Omitted, not `{}`: `{}` would claim the main loop called no tools.
    expect(none.body.mainToolCounts).toBeUndefined();
    expect(none.body.truncation).toEqual({ byBytes: false });
  });

});

describe("GET /api/session-extras", () => {
  // Own store + server, same reason as the suites around it: these rows point
  // at hand-written transcripts under a temp dir.
  let xdir: string;
  let xstore: SqliteStore;
  let xrunning: RunningServer;
  let xbase: string;

  const xrow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
    dedupKey: `${over.messageId} req`,
    requestId: "req",
    timestamp: "2026-07-22T10:00:00.000Z",
    model: "claude-opus-4-8",
    project: "/Users/rune/source/private/torrent-manager",
    sessionId: "x-main",
    sourceFile: "/nowhere.jsonl",
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
    ...over,
  });

  const xget = async (path: string) => {
    const r = await fetch(xbase + path);
    return { status: r.status, body: await r.json() };
  };

  const xline = (o: Record<string, unknown>) => JSON.stringify(o) + "\n";
  /** An assistant line, optionally carrying a top-level reasoning effort. */
  const easst = (sessionId: string, uuid: string, effort?: string) =>
    xline({
      type: "assistant",
      uuid,
      timestamp: "2026-07-22T10:00:00.000Z",
      ...(effort ? { effort } : {}),
      sessionId,
      message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
    });
  const etitle = (sessionId: string, aiTitle: string) =>
    xline({ type: "ai-title", aiTitle, sessionId });
  /**
   * An assistant line in the REAL on-disk key order — `message` serialised
   * BEFORE the entry's own `effort` — carrying a tool_use whose input has an
   * `effort` field of its own. This is the shape that made a
   * first-match-anywhere regex read the nested value: it comes first in the
   * line. `topEffort` omitted means the ONLY `effort` in the line is the
   * nested one.
   */
  const enested = (
    sessionId: string,
    uuid: string,
    nestedEffort: string,
    topEffort?: string,
  ) =>
    xline({
      parentUuid: null,
      isSidechain: false,
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tu_1",
            name: "StructuredOutput",
            input: { findings: [{ title: "a finding", effort: nestedEffort }] },
          },
        ],
      },
      type: "assistant",
      uuid,
      timestamp: "2026-07-22T10:00:00.000Z",
      sessionId,
      ...(topEffort ? { effort: topEffort } : {}),
    });

  beforeAll(async () => {
    xdir = mkdtempSync(join(tmpdir(), "agent-usage-extras-"));
    xstore = new SqliteStore(join(xdir, "x.db"), { host: "test-host" });

    // The main fixture: a mixed-effort session, two ai-title lines (the LAST
    // wins), a replayed line from a DIFFERENT session, and two non-assistant
    // lines that carry the effort literal — one as prose (which the JSONL
    // escaping already defuses) and one as real structure (which it does not).
    const mainFile = join(xdir, "x-main.jsonl");
    writeFileSync(
      mainFile,
      etitle("x-main", "First guess at the topic") +
        easst("x-main", "a1", "high") +
        easst("x-main", "a2", "high") +
        easst("x-main", "a3", "medium") +
        // No effort at all: transcripts predating the field, which must not
        // invent one.
        easst("x-main", "a4") +
        // Prose quoting the field — escaped by JSON.stringify, so it could not
        // match even without the pre-filter. Here to keep that true.
        xline({
          type: "user",
          sessionId: "x-main",
          message: { role: "user", content: 'scan for "effort":"low" in the transcripts' },
        }) +
        // The real hazard: the key as STRUCTURE on a non-assistant line.
        xline({ type: "user", sessionId: "x-main", toolUseResult: { effort: "low" } }) +
        // A fork replaying a parent session's line.
        easst("x-other", "o1", "low") +
        etitle("x-main", "What it turned out to be"),
    );
    xstore.upsert(xrow({ messageId: "x1", sessionId: "x-main", sourceFile: mainFile }));

    // Same session across two files, the second replaying the first verbatim:
    // the efforts must not double-count across the file boundary.
    const forkA = join(xdir, "x-fork-a.jsonl");
    const forkB = join(xdir, "x-fork-b.jsonl");
    const shared = easst("x-fork", "f1", "high") + easst("x-fork", "f2", "high");
    writeFileSync(forkA, shared);
    writeFileSync(forkB, shared + easst("x-fork", "f3", "medium"));
    xstore.upsert(
      xrow({ messageId: "xfa", sessionId: "x-fork", sourceFile: forkA, timestamp: "2026-07-22T10:00:00.000Z" }),
    );
    xstore.upsert(
      xrow({ messageId: "xfb", sessionId: "x-fork", sourceFile: forkB, timestamp: "2026-07-22T11:00:00.000Z" }),
    );

    // No ai-title line anywhere.
    const noTitleFile = join(xdir, "x-notitle.jsonl");
    writeFileSync(noTitleFile, easst("x-notitle", "n1", "high"));
    xstore.upsert(xrow({ messageId: "xn", sessionId: "x-notitle", sourceFile: noTitleFile }));

    // A title whose escape sequence is broken (`\uZZZZ`), written RAW so
    // JSON.stringify cannot fix it up. Preceded by a good one, which must
    // survive the failed parse.
    const badTitleFile = join(xdir, "x-badtitle.jsonl");
    writeFileSync(
      badTitleFile,
      etitle("x-badtitle", "A perfectly good title") +
        '{"type":"ai-title","aiTitle":"broken \\uZZZZ escape","sessionId":"x-badtitle"}\n' +
        easst("x-badtitle", "b1", "high"),
    );
    xstore.upsert(xrow({ messageId: "xb", sessionId: "x-badtitle", sourceFile: badTitleFile }));

    // Ten agents — more than the 8-wide read pool, so the pool has to come back
    // round for the last two.
    const manyMain = join(xdir, "x-many.jsonl");
    writeFileSync(manyMain, etitle("x-many", "Ten agents") + easst("x-many", "m1", "high"));
    xstore.upsert(xrow({ messageId: "xm", sessionId: "x-many", sourceFile: manyMain }));
    mkdirSync(join(xdir, "many-subagents"), { recursive: true });
    for (let i = 0; i < 10; i++) {
      const f = join(xdir, "many-subagents", `agent-g${i}.jsonl`);
      writeFileSync(f, easst("x-many", `g${i}-1`, i % 2 ? "medium" : "high"));
      xstore.upsert(
        xrow({ messageId: `xm${i}`, sessionId: "x-many", sourceFile: f, agentId: `g${i}` }),
      );
    }

    // Two agents, one of whose transcripts has aged off disk. `sessionAgentFiles`
    // returns a resolved PATH, not a proven-present file.
    const goneMain = join(xdir, "x-agentgone.jsonl");
    writeFileSync(goneMain, easst("x-agentgone", "ag1", "high"));
    xstore.upsert(xrow({ messageId: "xag", sessionId: "x-agentgone", sourceFile: goneMain }));
    const herePath = join(xdir, "agent-here.jsonl");
    writeFileSync(herePath, easst("x-agentgone", "h1", "medium"));
    xstore.upsert(
      xrow({ messageId: "xag1", sessionId: "x-agentgone", sourceFile: herePath, agentId: "here" }),
    );
    xstore.upsert(
      xrow({
        messageId: "xag2",
        sessionId: "x-agentgone",
        sourceFile: join(xdir, "agent-vanished.jsonl"),
        agentId: "vanished",
      }),
    );

    // An agent transcript over the per-agent byte budget (8 MB): skipped whole
    // by `streamTranscriptFiles`, which is exactly the case the pre-promotion
    // prototype route's discarded return value hid (deleted in #58).
    const bigMain = join(xdir, "x-bigagent.jsonl");
    writeFileSync(bigMain, easst("x-bigagent", "bg1", "high"));
    xstore.upsert(xrow({ messageId: "xbg", sessionId: "x-bigagent", sourceFile: bigMain }));
    const bigAgent = join(xdir, "agent-huge.jsonl");
    writeFileSync(bigAgent, easst("x-bigagent", "bg2", "medium").repeat(60_000));
    expect(statSync(bigAgent).size).toBeGreaterThan(8 * 1024 * 1024);
    xstore.upsert(
      xrow({ messageId: "xbg2", sessionId: "x-bigagent", sourceFile: bigAgent, agentId: "huge" }),
    );

    // An agent transcript over 8 MiB on disk only because of api-request-blob
    // lines: the budget charges kept bytes, so it reads.
    const apiMain = join(xdir, "x-apiagent.jsonl");
    writeFileSync(apiMain, easst("x-apiagent", "ap1", "high"));
    xstore.upsert(xrow({ messageId: "xap", sessionId: "x-apiagent", sourceFile: apiMain }));
    const apiAgent = join(xdir, "agent-apiheavy.jsonl");
    const blob = (i: number) =>
      JSON.stringify({ type: "api-request-blob", sessionId: "x-apiagent", hash: `h${i}`,
        message: { role: "user", content: [{ type: "text", text: "x".repeat(1024 * 1024) }] } }) + "\n";
    writeFileSync(
      apiAgent,
      easst("x-apiagent", "ap2", "medium") + Array.from({ length: 9 }, (_, i) => blob(i)).join("") +
        easst("x-apiagent", "ap3", "medium"),
    );
    expect(statSync(apiAgent).size).toBeGreaterThan(8 * 1024 * 1024);
    xstore.upsert(
      xrow({ messageId: "xap2", sessionId: "x-apiagent", sourceFile: apiAgent, agentId: "apiheavy" }),
    );

    // Every main-loop row is a SUBAGENT row, so `sessionTranscriptFiles` returns
    // no files — but `<sessionId>.jsonl` is on disk one directory up.
    mkdirSync(join(xdir, "fb", "subagents"), { recursive: true });
    writeFileSync(
      join(xdir, "fb", "x-fallback.jsonl"),
      etitle("x-fallback", "Found by walking up") + easst("x-fallback", "fb1", "high"),
    );
    const fbAgent = join(xdir, "fb", "subagents", "agent-fb.jsonl");
    writeFileSync(fbAgent, easst("x-fallback", "fb2", "low"));
    xstore.upsert(
      xrow({ messageId: "xfb1", sessionId: "x-fallback", sourceFile: fbAgent, agentId: "fb" }),
    );

    // Subagent rows only AND no main transcript to walk up to.
    xstore.upsert(
      xrow({
        messageId: "xso",
        sessionId: "x-subagent-only",
        sourceFile: join(xdir, "nowhere", "agent-z.jsonl"),
        agentId: "z",
      }),
    );

    // Every indexed main-loop file gone.
    xstore.upsert(
      xrow({ messageId: "xg", sessionId: "x-gone", sourceFile: join(xdir, "gone.jsonl") }),
    );

    // The nested-effort hazard: a tool_use input carrying its own `effort`,
    // serialised (as real transcripts do) BEFORE the entry's own top-level one.
    const nestedFile = join(xdir, "x-nested.jsonl");
    writeFileSync(
      nestedFile,
      enested("x-nested", "ne1", "minimal", "high") + enested("x-nested", "ne2", "small"),
    );
    xstore.upsert(xrow({ messageId: "xne", sessionId: "x-nested", sourceFile: nestedFile }));

    // An agent's turn inline in the MAIN transcript — the `agentId` case
    // `collectSessionTools` already excludes from the main map.
    const delegatedFile = join(xdir, "x-delegated.jsonl");
    writeFileSync(
      delegatedFile,
      easst("x-delegated", "d1", "high") +
        xline({
          type: "assistant",
          uuid: "d2",
          timestamp: "2026-07-22T10:00:00.000Z",
          effort: "low",
          sessionId: "x-delegated",
          agentId: "adelegated",
          message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
        }) +
        // An `isSidechain` line with NO agentId stays in the main map: the
        // parser attributes its usage row to the main loop, so its effort
        // belongs to the same row as its cost.
        xline({
          type: "assistant",
          uuid: "d3",
          isSidechain: true,
          timestamp: "2026-07-22T10:00:00.000Z",
          effort: "medium",
          sessionId: "x-delegated",
          message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
        }),
    );
    xstore.upsert(xrow({ messageId: "xd", sessionId: "x-delegated", sourceFile: delegatedFile }));

    // Two files of one session, the NEWER (by last activity) carrying a later
    // title than the older — the order `sessionTranscriptFiles` returns them in.
    const titleOld = join(xdir, "x-titles-old.jsonl");
    const titleNew = join(xdir, "x-titles-new.jsonl");
    writeFileSync(titleOld, etitle("x-titles", "What the older file thought"));
    writeFileSync(
      titleNew,
      etitle("x-titles", "A middle guess") + etitle("x-titles", "What it turned out to be"),
    );
    xstore.upsert(
      xrow({
        messageId: "xt1",
        sessionId: "x-titles",
        sourceFile: titleOld,
        timestamp: "2026-07-22T10:00:00.000Z",
      }),
    );
    xstore.upsert(
      xrow({
        messageId: "xt2",
        sessionId: "x-titles",
        sourceFile: titleNew,
        timestamp: "2026-07-22T11:00:00.000Z",
      }),
    );

    xrunning = await startServer({
      heartbeatPath: null,
      store: xstore,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(xdir, "no-ratelimits"),
    });
    xbase = `http://127.0.0.1:${xrunning.port}`;
  });

  afterAll(() => {
    xrunning.stop();
    xstore.close();
    rmSync(xdir, { recursive: true, force: true });
  });

  test("counts the main loop's effort mix and reports the read", async () => {
    const { status, body } = await xget("/api/session-extras?id=x-main");
    expect(status).toBe(200);
    expect(body.sessionId).toBe("x-main");
    expect(typeof body.generatedAt).toBe("string");
    expect(body.available).toBe(true);
    expect(body.reason).toBeUndefined();
    expect(body.effortUnavailable).toBeUndefined();
    // `low` appears twice in the file — once as escaped prose, once as
    // structure on a `type:"user"` line — and once on a replayed `x-other`
    // line. None of the three is this session's main loop.
    expect(body.main).toEqual({ high: 2, medium: 1 });
    expect(body.mainFilesRead).toBe(1);
    expect(body.mainByBytes).toBe(false);
    expect(body.truncation).toEqual({ byBytes: false });
    expect(body.filesMissing).toBe(0);
    expect(body.filesRead).toBe(1);
    expect(body.agents).toEqual({});
  });

  test("a malformed aiTitle escape falls back without throwing", async () => {
    const { status, body } = await xget("/api/session-extras?id=x-badtitle");
    expect(status).toBe(200);
    // The broken line is the LAST one, so "last wins" would hand it the title
    // if the failed parse were not swallowed — the good earlier title stands.
    expect(body.aiTitle).toBe("A perfectly good title");
    expect(body.main).toEqual({ high: 1 });
  });

  test("a session with more agents than the read pool returns all of them", async () => {
    const { body } = await xget("/api/session-extras?id=x-many");
    expect(Object.keys(body.agents).sort()).toEqual(
      ["g0", "g1", "g2", "g3", "g4", "g5", "g6", "g7", "g8", "g9"].sort(),
    );
    expect(body.agents.g0).toEqual({ high: 1 });
    expect(body.agents.g1).toEqual({ medium: 1 });
    expect(body.filesRead).toBe(11);
  });

  test("an agent whose file is missing is ABSENT from the map, not zeroed", async () => {
    const { body } = await xget("/api/session-extras?id=x-agentgone");
    expect(body.agents.here).toEqual({ medium: 1 });
    // Not `{}` — `{}` is the positive claim "this agent ran at no effort".
    expect(Object.hasOwn(body.agents, "vanished")).toBe(false);
    // And the one bad agent read must NOT suppress the main-loop map: that is
    // the whole point of scoping incompleteness per read.
    expect(body.main).toEqual({ high: 1 });
    expect(body.effortUnavailable).toBeUndefined();
    expect(body.mainFilesRead).toBe(1);
    // The summed counters still say what went wrong — diagnostics only.
    expect(body.filesMissing).toBe(1);
  });

  test("an agent over the per-agent byte budget sets the truncation flag", async () => {
    const { body } = await xget("/api/session-extras?id=x-bigagent");
    expect(body.truncation).toEqual({ byBytes: true });
    expect(Object.hasOwn(body.agents, "huge")).toBe(false);
    // Again scoped: the oversized agent file says nothing about the main read.
    expect(body.main).toEqual({ high: 1 });
    expect(body.mainByBytes).toBe(false);
  });

  test("an agent over 8 MiB on disk but not in kept bytes keeps its effort map", async () => {
    const { body } = await xget("/api/session-extras?id=x-apiagent");
    expect(body.agents.apiheavy).toEqual({ medium: 2 });
    expect(body.truncation).toEqual({ byBytes: false });
  });

  test("falls back to <sessionId>.jsonl when no main-loop rows are indexed", async () => {
    const { body } = await xget("/api/session-extras?id=x-fallback");
    expect(body.available).toBe(true);
    expect(body.reason).toBeUndefined();
    expect(body.aiTitle).toBe("Found by walking up");
    expect(body.main).toEqual({ high: 1 });
    expect(body.mainFilesRead).toBe(1);
    expect(body.agents.fb).toEqual({ low: 1 });
  });

  test("an incomplete MAIN read omits `main` entirely", async () => {
    const { status, body } = await xget("/api/session-extras?id=x-gone");
    expect(status).toBe(200);
    expect(body.available).toBe(false);
    expect(body.reason).toBe("file-missing");
    expect(body.main).toBeUndefined();
    expect(body.effortUnavailable).toBe("incomplete-transcript-read");
    expect(body.aiTitle).toBeNull();
    expect(body.mainFilesRead).toBe(0);
    expect(body.filesMissing).toBe(1);
  });

  test("only the TOP-LEVEL effort counts — a nested one is not an effort", async () => {
    const { body } = await xget("/api/session-extras?id=x-nested");
    // Line 1 has `input.effort: "minimal"` (first in the line) and its own
    // `effort: "high"` (last). Line 2 has ONLY the nested `"small"`, so it
    // contributes nothing at all — its true effort is none.
    expect(body.main).toEqual({ high: 1 });
    expect(body.mainFilesRead).toBe(1);
  });

  test("a delegated turn inline in the main transcript is not the main loop's", async () => {
    const { body } = await xget("/api/session-extras?id=x-delegated");
    // `high` from the plain main-loop line and `medium` from the agentId-less
    // sidechain line; the `low` line carries an `agentId` and belongs to that
    // agent's row instead. Same contract `collectSessionTools` documents.
    expect(body.main).toEqual({ high: 1, medium: 1 });
  });

  test("an agent file's own agentId does not empty its effort map", async () => {
    // Every assistant line of a real `agent-<id>.jsonl` carries an agentId (it
    // is that agent's own), so the exclusion above must be scoped to a
    // main-transcript read or every per-agent map would come back `{}`.
    const f = join(xdir, "x-agentid-agentfile.jsonl");
    writeFileSync(
      f,
      xline({
        type: "assistant",
        uuid: "af1",
        timestamp: "2026-07-22T10:00:00.000Z",
        effort: "high",
        sessionId: "x-parent",
        agentId: "aself",
        message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
      }),
    );
    const read = await collectSessionEfforts([f], null);
    expect(read.efforts).toEqual({ high: 1 });
  });

  test("the NEWEST file's last ai-title wins, not the oldest file's", async () => {
    const { body } = await xget("/api/session-extras?id=x-titles");
    // `sessionTranscriptFiles` returns newest-activity first, so a collector
    // that simply overwrote on every match would end on the OLDER file's title.
    expect(body.aiTitle).toBe("What it turned out to be");
  });

  test("an effort named __proto__ cannot reach Object.prototype", async () => {
    const f = join(xdir, "x-proto-effort.jsonl");
    // `[a-z]+` cannot spell `__proto__`, but it spells `constructor` fine, and
    // the map is built prototype-less so neither could ever shadow anything.
    writeFileSync(f, easst("x-pe", "p1", "constructor"));
    const read = await collectSessionEfforts([f], "x-pe");
    expect(read.efforts["constructor"]).toBe(1);
    expect(Object.getPrototypeOf(read.efforts)).toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("GET /api/session-agent", () => {
  // Own store + server, same reason as the session-prompts suite: these rows
  // point at hand-written transcripts under a temp dir.
  let adir: string;
  let astore: SqliteStore;
  let arunning: RunningServer;
  let abase: string;

  const arow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
    dedupKey: `${over.messageId} req`,
    requestId: "req",
    timestamp: "2026-07-20T10:00:00.000Z",
    model: "claude-opus-4-8",
    project: "/Users/rune/source/private/torrent-manager",
    sessionId: "s1",
    sourceFile: "/nowhere.jsonl",
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
    ...over,
  });

  const aget = async (path: string) => {
    const r = await fetch(abase + path);
    return { status: r.status, body: await r.json() };
  };

  const jline = (o: Record<string, unknown>) => JSON.stringify(o) + "\n";
  /** An agent-transcript user line: sidechain, plain STRING content by default. */
  const aUser = (sessionId: string, content: unknown) =>
    jline({ type: "user", isSidechain: true, sessionId, message: { role: "user", content } });
  const aAsst = (sessionId: string, blocks: unknown[]) =>
    jline({ type: "assistant", isSidechain: true, sessionId, message: { role: "assistant", content: blocks } });
  const txt = (text: string) => ({ type: "text", text });
  const tool = (name: string) => ({ type: "tool_use", id: "tu", name, input: {} });

  beforeAll(async () => {
    adir = mkdtempSync(join(tmpdir(), "agent-usage-agent-"));
    astore = new SqliteStore(join(adir, "a.db"), { host: "test-host" });

    // 1. Session-nested layout: …/<sessionId>/subagents/agent-<id>.jsonl.
    const nested = join(adir, "s1", "subagents");
    mkdirSync(nested, { recursive: true });
    const nestedFile = join(nested, "agent-a1.jsonl");
    writeFileSync(
      nestedFile,
      aUser("s1", "Review the plan and report blockers.") +
        aAsst("s1", [tool("Read"), tool("Bash")]) +
        aAsst("s1", [tool("Read")]) +
        aAsst("s1", [txt("## Verdict\nNEEDS_WORK")]) +
        // A trailing tool-only turn must NOT blank out the report above it.
        aAsst("s1", [tool("Bash")]),
    );
    astore.upsert(arow({ messageId: "n1", sessionId: "s1", agentId: "a1", sourceFile: nestedFile }));
    // The session's own main-transcript row: the agent-file-preferring
    // resolution must not pick it over the agent's own file.
    astore.upsert(arow({ messageId: "n0", sessionId: "s1", sourceFile: join(adir, "s1.jsonl") }));

    // 2. Workflow-nested layout: …/subagents/workflows/wf_<id>/agent-<id>.jsonl.
    const wfDir = join(adir, "s2", "subagents", "workflows", "wf_abc123");
    mkdirSync(wfDir, { recursive: true });
    const wfFile = join(wfDir, "agent-a2.jsonl");
    writeFileSync(wfFile, aUser("s2", "Workflow step two.") + aAsst("s2", [txt("step two done")]));
    astore.upsert(arow({ messageId: "w1", sessionId: "s2", agentId: "a2", sourceFile: wfFile }));

    // 3. Flat project-level layout: …/<project>/agent-<id>.jsonl (~8% of agents),
    //    with a BLOCK-ARRAY prompt rather than a plain string.
    const flatFile = join(adir, "agent-a3.jsonl");
    writeFileSync(
      flatFile,
      aUser("s3", [txt("Search the repo"), txt("for the parser.")]) +
        aAsst("s3", [txt("Found it at src/parse.ts")]),
    );
    astore.upsert(arow({ messageId: "f1", sessionId: "s3", agentId: "a3", sourceFile: flatFile }));

    // 4. Pre-warmed agent: a literal `Warmup` line and nothing else typed.
    const warmFile = join(adir, "agent-a4.jsonl");
    writeFileSync(
      warmFile,
      aUser("s4", "Warmup") +
        aUser("s4", [{ type: "tool_result", tool_use_id: "t", content: "ok" }]) +
        aUser("s4", "<system-reminder>noise</system-reminder>") +
        aAsst("s4", [txt("I'm ready to help.")]),
    );
    astore.upsert(arow({ messageId: "wm", sessionId: "s4", agentId: "a4", sourceFile: warmFile }));

    // 5. Async agent that never wrote a final report.
    const asyncFile = join(adir, "agent-a5.jsonl");
    writeFileSync(asyncFile, aUser("s5", "Go do the thing.") + aAsst("s5", [tool("Bash")]));
    astore.upsert(arow({ messageId: "as", sessionId: "s5", agentId: "a5", sourceFile: asyncFile }));

    // 6. Main-transcript fallback: the agent's own file lives under ANOTHER
    //    session, so its rows here resolve to the parent's main transcript.
    //    Lines are filtered by `agentId`, and the launching `toolUseResult`
    //    supplies the prompt when the agent's own user line is gone.
    const mainFile = join(adir, "s6.jsonl");
    writeFileSync(
      mainFile,
      jline({ type: "user", sessionId: "s6", message: { role: "user", content: "parent typed this" } }) +
        jline({
          type: "user",
          sessionId: "s6",
          toolUseResult: { agentId: "a6", agentType: "Explore", prompt: "delegated via toolUseResult" },
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "done" }] },
        }) +
        jline({ type: "assistant", sessionId: "s6", agentId: "a6", message: { role: "assistant", content: [txt("agent report in main file")] } }) +
        // Another session's line replayed into this file: the sessionId guard drops it.
        jline({ type: "assistant", sessionId: "other", agentId: "a6", message: { role: "assistant", content: [txt("NOT this session")] } }),
    );
    astore.upsert(arow({ messageId: "m6", sessionId: "s6", agentId: "a6", sourceFile: mainFile }));

    // 7. Indexed agent file that is gone from disk.
    astore.upsert(
      arow({ messageId: "g1", sessionId: "s7", agentId: "a7", sourceFile: join(adir, "agent-gone.jsonl") }),
    );

    // 8. Prompt AND result both past the 100k cap — the flags are independent.
    const hugeFile = join(adir, "agent-a8.jsonl");
    writeFileSync(
      hugeFile,
      aUser("s8", "p".repeat(100_050)) + aAsst("s8", [txt("r".repeat(100_020))]),
    );
    astore.upsert(arow({ messageId: "h8", sessionId: "s8", agentId: "a8", sourceFile: hugeFile }));

    // 9. Fallback file that no longer contains a single line of the agent (its
    //    history was rewritten/aged out). "Nothing of this agent is here" is a
    //    different story from "pre-warmed, never given a task".
    const goneFile = join(adir, "s9.jsonl");
    writeFileSync(
      goneFile,
      jline({ type: "user", sessionId: "s9", message: { role: "user", content: "parent typed this" } }) +
        jline({ type: "assistant", sessionId: "s9", message: { role: "assistant", content: [txt("parent reply")] } }),
    );
    astore.upsert(arow({ messageId: "z9", sessionId: "s9", agentId: "a9", sourceFile: goneFile }));

    arunning = await startServer({
      heartbeatPath: null,
      store: astore,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(adir, "no-ratelimits"),
    });
    abase = `http://127.0.0.1:${arunning.port}`;
  });

  afterAll(() => {
    arunning.stop();
    astore.close();
    rmSync(adir, { recursive: true, force: true });
  });

  test("session-nested agent file: prompt, final report and tool histogram", async () => {
    const { status, body } = await aget("/api/session-agent?id=s1&agent=a1");
    expect(status).toBe(200);
    expect(body.agentId).toBe("a1");
    expect(body.available).toBe(true);
    expect(body.reason).toBeUndefined();
    expect(body.prompt).toBe("Review the plan and report blockers.");
    expect(body.result).toBe("## Verdict\nNEEDS_WORK");
    expect(body.toolCounts).toEqual({ Read: 2, Bash: 2 });
    expect(body.promptTruncated).toBe(false);
    expect(body.resultTruncated).toBe(false);
  });

  test("workflow-nested agent file is read the same way", async () => {
    const { status, body } = await aget("/api/session-agent?id=s2&agent=a2");
    expect(status).toBe(200);
    expect(body.prompt).toBe("Workflow step two.");
    expect(body.result).toBe("step two done");
  });

  test("flat project-level agent file, block-array prompt", async () => {
    const { body } = await aget("/api/session-agent?id=s3&agent=a3");
    expect(body.available).toBe(true);
    expect(body.prompt).toBe("Search the repo\nfor the parser.");
    expect(body.result).toBe("Found it at src/parse.ts");
  });

  test("a pre-warmed agent is available with no prompt, not an error", async () => {
    const { status, body } = await aget("/api/session-agent?id=s4&agent=a4");
    expect(status).toBe(200);
    expect(body.available).toBe(true);
    expect(body.prompt).toBeNull();
    expect(body.reason).toBe("no-prompt-in-agent-file");
    // The warmup reply is still the last assistant text — it just isn't a task.
    expect(body.result).toBe("I'm ready to help.");
  });

  test("main-transcript fallback: agentId filter + toolUseResult prompt", async () => {
    const { body } = await aget("/api/session-agent?id=s6&agent=a6");
    expect(body.available).toBe(true);
    expect(body.prompt).toBe("delegated via toolUseResult");
    expect(body.result).toBe("agent report in main file");
  });

  test("prompt and result are capped independently", async () => {
    const { body } = await aget("/api/session-agent?id=s8&agent=a8");
    expect(body.prompt.length).toBe(100_000);
    expect(body.result.length).toBe(100_000);
    expect(body.promptTruncated).toBe(true);
    expect(body.resultTruncated).toBe(true);
  });

  test("fallback file with no lines of the agent gets its OWN reason", async () => {
    const { status, body } = await aget("/api/session-agent?id=s9&agent=a9");
    expect(status).toBe(200);
    expect(body.available).toBe(true);
    expect(body.prompt).toBeNull();
    // NOT "no-prompt-in-agent-file": that one means pre-warmed, which this
    // agent (potentially a long, expensive one) has no evidence of being.
    expect(body.reason).toBe("no-agent-lines-in-transcript");
    // The parent's own prose must not leak in as this agent's report.
    expect(body.result).toBeNull();
  });

  test("an oversized FALLBACK file is refused rather than streamed", async () => {
    const goneFile = join(adir, "s9.jsonl");
    const d = await collectAgentDetail(goneFile, "s9", "a9", { byteBudget: 10 });
    expect(d.available).toBe(false);
    expect(d.reason).toBe("file-too-large");
    expect(d.prompt).toBeNull();
    // An agent's OWN file is small by construction and always read, budget or not.
    const agentFile = join(adir, "s1", "subagents", "agent-a1.jsonl");
    const own = await collectAgentDetail(agentFile, "s1", "a1", { byteBudget: 10 });
    expect(own.available).toBe(true);
    expect(own.prompt).toBe("Review the plan and report blockers.");
  });

  test("previews: agents with nothing readable are simply absent", async () => {
    // Pre-warmed (no task in the file), missing file, and a session whose only
    // resolvable file is the parent's main transcript — none of them can supply
    // a label, and none of them is an error either.
    expect((await aget("/api/session-agent-previews?id=s4")).body.previews).toEqual({});
    expect((await aget("/api/session-agent-previews?id=s7")).body.previews).toEqual({});
    expect((await aget("/api/session-agent-previews?id=s6")).body.previews).toEqual({});
    // Unknown session: an empty map, not a 404 — the bars this labels are drawn
    // from a payload that already 404'd if the session was not real.
    expect((await aget("/api/session-agent-previews?id=nope")).body.previews).toEqual({});
    expect((await aget("/api/session-agent-previews")).status).toBe(400);
  });

  test("previews: capped in length and bounded in how far they scan", async () => {
    const hugeFile = join(adir, "agent-a8.jsonl");
    const long = await collectAgentPromptPreview(hugeFile, "s8", "a8");
    expect(long).not.toBeNull();
    expect(long!.length).toBe(200);
    expect(long!.endsWith("…")).toBe(true);

    // A prompt that only shows up deep in the file is given up on rather than
    // scanned to: this endpoint opens one file per agent, dozens per page load.
    const buriedDir = join(adir, "s12", "subagents");
    mkdirSync(buriedDir, { recursive: true });
    const buried = join(buriedDir, "agent-a12.jsonl");
    writeFileSync(
      buried,
      aAsst("s12", [txt("noise ".repeat(200))]) + aUser("s12", "The real task."),
    );
    expect(await collectAgentPromptPreview(buried, "s12", "a12")).toBe("The real task.");
    expect(await collectAgentPromptPreview(buried, "s12", "a12", { headChars: 50 })).toBeNull();
  });

});

describe("GET /api/session-agent?steps=1 and /api/session-agent-step", () => {
  // Own store + server for the same reason the suite above has one: these rows
  // point at hand-written transcripts under a temp dir.
  let sdir: string;
  let sstore: SqliteStore;
  let srunning: RunningServer;
  let sbase: string;

  const srow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
    dedupKey: `${over.messageId} req`,
    requestId: "req",
    timestamp: "2026-08-01T10:00:00.000Z",
    model: "claude-opus-4-8",
    project: "/Users/rune/source/private/torrent-manager",
    sessionId: "st1",
    sourceFile: "/nowhere.jsonl",
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
    ...over,
  });

  const sget = async (path: string) => {
    const r = await fetch(sbase + path);
    return { status: r.status, body: await r.json() };
  };

  const jline = (o: Record<string, unknown>) => JSON.stringify(o) + "\n";
  /** Base + n seconds, so `durMs` is a fact the fixture states rather than luck. */
  const at = (n: number) => new Date(Date.UTC(2026, 7, 1, 10, 0, 0) + n * 1000).toISOString();
  const txt = (text: string) => ({ type: "text", text });
  /**
   * A content-free thinking block — the shape all but 237 of the 39,193 real ones
   * on this box have (measured 2026-08-04), the rest carrying prose this route
   * does not serve. See `AgentSteps.thinkTurns` for what counting them means.
   */
  const think = () => ({ type: "thinking", thinking: "", signature: "sig" });
  const use = (id: string, name: string, input: Record<string, unknown> = {}) => ({
    type: "tool_use",
    id,
    name,
    input,
  });
  const res = (id: string, content: unknown, isError = false) => ({
    type: "tool_result",
    tool_use_id: id,
    content,
    ...(isError ? { is_error: true } : {}),
  });
  const sUser = (sessionId: string, content: unknown, ts: string, extra = {}) =>
    jline({
      type: "user",
      isSidechain: true,
      sessionId,
      timestamp: ts,
      message: { role: "user", content },
      ...extra,
    });
  /**
   * ONE assistant turn, written the way the real writer writes it: one JSONL
   * LINE PER CONTENT BLOCK, every line repeating the turn's `message.id` and its
   * identical input/cache usage, and `output_tokens` a STUB on all but the last
   * line, where the turn's real output count lands.
   *
   * This is the shape the fixtures have to be in, and the reason is that the
   * obvious alternative — one line holding the turn's blocks in an array — is
   * not what the corpus contains. Measured 2026-08-04 on the acceptance agent
   * (a90d49e22f80caafe, 475 lines): 272 assistant lines carry 180 distinct
   * `message.id`s, 77 of those turns span more than one line, and a turn's
   * non-final lines report `output_tokens: 1` or `5` against a real 306 or 318.
   * A fixture that puts a turn on one line therefore exercises neither the
   * grouping nor the stub, and the per-line cost bug this suite now pins was
   * invisible to it — it summed to 1.21× the truth on that agent, 1.81× across
   * all 8,442 agent feeds on this box, and 33× on the worst one.
   */
  let turnSeq = 0;
  const sAsst = (
    sessionId: string,
    blocks: unknown[],
    ts: string,
    extra: Record<string, unknown> = {},
    outTok = 100,
  ) => {
    const id = `msg_${++turnSeq}`;
    return blocks
      .map((b, i) =>
        jline({
          type: "assistant",
          isSidechain: true,
          sessionId,
          timestamp: ts,
          message: {
            id,
            role: "assistant",
            model: "claude-opus-4-8",
            content: [b],
            // The stub, then the truth: only the LAST line of a turn reports it.
            usage: {
              input_tokens: 10,
              output_tokens: i === blocks.length - 1 ? outTok : 1,
            },
          },
          ...extra,
        }),
      )
      .join("");
  };

  /**
   * The same turn on ONE line, blocks in an array.
   *
   * A real but vanishingly rare shape — 1 line of 29,086 in the corpus — kept as
   * a case because the collector must not depend on the split, not because it is
   * what fixtures should be written in.
   */
  const sAsstOneLine = (sessionId: string, blocks: unknown[], ts: string, extra = {}) =>
    jline({
      type: "assistant",
      isSidechain: true,
      sessionId,
      timestamp: ts,
      message: {
        id: `msg_${++turnSeq}`,
        role: "assistant",
        model: "claude-opus-4-8",
        content: blocks,
        usage: { input_tokens: 10, output_tokens: 100 },
      },
      ...extra,
    });

  /** The worktree root the real corpus puts an agent's private checkout under. */
  const WT = "/Users/rune/source/private/claude-usage/.claude/worktrees/agent-b1";

  beforeAll(async () => {
    sdir = mkdtempSync(join(tmpdir(), "agent-usage-steps-"));
    sstore = new SqliteStore(join(sdir, "s.db"), { host: "test-host" });

    // The numbering below is SHARED with the `/api/session-agent` suite above and
    // deliberately has gaps: fixture N here is fixture N there, so a claim about
    // both halves of the merged response can name one number. 4 (pre-warmed), 5
    // (no final report) and 8 (both texts past the 100k cap) are prompt/report
    // fixtures with nothing to say about a feed and are simply not rebuilt here;
    // 10 and 11 are this suite's own, and have no counterpart above.

    // 1. Session-nested layout, and the suite's main fixture: narration, tool
    //    calls with results, an error, a call whose result never comes back, a
    //    thinking-only turn, and file paths under a worktree.
    const nested = join(sdir, "st1", "subagents");
    mkdirSync(nested, { recursive: true });
    const nestedFile = join(nested, "agent-b1.jsonl");
    writeFileSync(
      nestedFile,
      sUser("st1", "Fix the server route.", at(0)) +
        sAsst("st1", [txt("I'll read the route first.")], at(1)) +
        sAsst("st1", [use("t1", "Read", { file_path: `${WT}/src/server.ts` })], at(2)) +
        sUser("st1", [res("t1", "export function startServer() {}")], at(3)) +
        // A thinking-only turn: no step at all, but it must still be counted.
        sAsst("st1", [think()], at(4)) +
        sAsst(
          "st1",
          [
            txt("Now the edit."),
            use("t2", "Edit", { file_path: `${WT}/src/server.ts` }),
            use("t3", "Bash", { description: "Run the tests", command: "bun test" }),
          ],
          at(5),
        ) +
        sUser("st1", [res("t2", "ok"), res("t3", "1 fail", true)], at(9)) +
        // A tool call whose result NEVER arrives (the agent was interrupted).
        sAsst("st1", [use("t4", "Grep", { pattern: "TODO", path: `${WT}/src` })], at(10)) +
        sAsst("st1", [txt("Done — one test still fails.")], at(11)),
    );
    sstore.upsert(srow({ messageId: "b1", sessionId: "st1", agentId: "b1", sourceFile: nestedFile }));
    sstore.upsert(srow({ messageId: "b0", sessionId: "st1", sourceFile: join(sdir, "st1.jsonl") }));

    // 2. Workflow-nested layout.
    const wfDir = join(sdir, "st2", "subagents", "workflows", "wf_abc123");
    mkdirSync(wfDir, { recursive: true });
    const wfFile = join(wfDir, "agent-b2.jsonl");
    writeFileSync(
      wfFile,
      sUser("st2", "Workflow step two.", at(0)) +
        sAsst("st2", [use("w1", "Glob", { pattern: "**/*.ts" })], at(1)) +
        sUser("st2", [res("w1", "src/a.ts")], at(2)) +
        sAsst("st2", [txt("step two done")], at(3)),
    );
    sstore.upsert(srow({ messageId: "b2", sessionId: "st2", agentId: "b2", sourceFile: wfFile }));

    // 3. Flat project-level layout.
    const flatFile = join(sdir, "agent-b3.jsonl");
    writeFileSync(
      flatFile,
      sUser("st3", "Search the repo", at(0)) +
        sAsst("st3", [use("f1", "Grep", { pattern: "parse", path: "/repo/src" })], at(1)) +
        sUser("st3", [res("f1", "src/parse.ts:1")], at(2)) +
        sAsst("st3", [txt("Found it at src/parse.ts")], at(3)),
    );
    sstore.upsert(srow({ messageId: "b3", sessionId: "st3", agentId: "b3", sourceFile: flatFile }));

    // 6. Main-transcript FALLBACK with the agent's lines still in it: filtered by
    //    `agentId`, and a replayed line of another session dropped by sessionId.
    const mainFile = join(sdir, "st6.jsonl");
    writeFileSync(
      mainFile,
      jline({
        type: "assistant",
        sessionId: "st6",
        timestamp: at(0),
        message: { role: "assistant", content: [txt("parent narration")] },
      }) +
        jline({
          type: "assistant",
          sessionId: "st6",
          agentId: "b6",
          timestamp: at(1),
          message: {
            role: "assistant",
            model: "claude-opus-4-8",
            content: [use("m1", "Read", { file_path: "/repo/src/store.ts" })],
            usage: { input_tokens: 5, output_tokens: 50 },
          },
        }) +
        jline({
          type: "user",
          sessionId: "st6",
          agentId: "b6",
          timestamp: at(3),
          message: { role: "user", content: [res("m1", "class SqliteStore {}")] },
        }) +
        jline({
          type: "assistant",
          sessionId: "st6",
          agentId: "b6",
          timestamp: at(4),
          message: { role: "assistant", content: [txt("agent report in main file")] },
        }) +
        jline({
          type: "assistant",
          sessionId: "other",
          agentId: "b6",
          timestamp: at(5),
          message: { role: "assistant", content: [txt("NOT this session")] },
        }),
    );
    sstore.upsert(srow({ messageId: "b6", sessionId: "st6", agentId: "b6", sourceFile: mainFile }));

    // 7. Indexed agent file that is gone from disk.
    sstore.upsert(
      srow({ messageId: "b7", sessionId: "st7", agentId: "b7", sourceFile: join(sdir, "agent-gone.jsonl") }),
    );

    // 9. The real, clickable fallback shape: a main transcript that no longer
    //    holds a single line of the agent (agent `aside_question-f369fdb0eea526ca`
    //    of session f9278761 resolves to a 6.3 MB transcript where 0 of 972 lines
    //    carry a defined agentId). Synthetic, because a fixture must not be 6 MB.
    const goneFile = join(sdir, "st9.jsonl");
    writeFileSync(
      goneFile,
      jline({
        type: "user",
        sessionId: "st9",
        timestamp: at(0),
        message: { role: "user", content: "parent typed this" },
      }) +
        jline({
          type: "assistant",
          sessionId: "st9",
          timestamp: at(1),
          message: { role: "assistant", content: [txt("parent reply"), use("p1", "Read", { file_path: "/repo/x.ts" })] },
        }),
    );
    sstore.upsert(srow({ messageId: "b9", sessionId: "st9", agentId: "b9", sourceFile: goneFile }));

    // 10. The merge collision, half one: a fallback transcript holding no line of
    //     the agent, but holding the parent's `toolUseResult` for the Task call
    //     that launched it — so the DETAIL half recovers a real prompt while the
    //     STEPS half has nothing and says `no-agent-lines-in-transcript`. Spread
    //     together, the steps half's reason landed next to a present prompt and
    //     read as "there is nothing here".
    const recoveredFile = join(sdir, "st10.jsonl");
    writeFileSync(
      recoveredFile,
      jline({
        type: "user",
        sessionId: "st10",
        timestamp: at(0),
        message: { role: "user", content: [res("L1", "launched")] },
        toolUseResult: { agentId: "b10", prompt: "Audit the pricing table." },
      }),
    );
    sstore.upsert(
      srow({ messageId: "b10", sessionId: "st10", agentId: "b10", sourceFile: recoveredFile }),
    );

    // 11. The merge collision, half two: an agent file with a full feed and NO
    //     substantive prompt line (a pre-warmed agent that was later given work
    //     through some other path). The detail half says
    //     `no-prompt-in-agent-file`; the steps half has 3 steps and no reason at
    //     all. Spread together, the detail reason survived next to a full feed.
    const noPromptFile = join(sdir, "st11", "subagents");
    mkdirSync(noPromptFile, { recursive: true });
    const npFile = join(noPromptFile, "agent-b11.jsonl");
    writeFileSync(
      npFile,
      sUser("st11", "Warmup", at(0)) +
        sAsst("st11", [txt("Working anyway.")], at(1)) +
        sAsst("st11", [use("n1", "Read", { file_path: "/repo/src/a.ts" })], at(2)) +
        sAsst("st11", [txt("Done.")], at(3)),
    );
    sstore.upsert(srow({ messageId: "b11", sessionId: "st11", agentId: "b11", sourceFile: npFile }));

    srunning = await startServer({
      heartbeatPath: null,
      store: sstore,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(sdir, "no-ratelimits"),
    });
    sbase = `http://127.0.0.1:${srunning.port}`;
  });

  afterAll(() => {
    srunning.stop();
    sstore.close();
    rmSync(sdir, { recursive: true, force: true });
  });

  test("?steps=1 merges the feed onto the detail response", async () => {
    const { status, body } = await sget("/api/session-agent?id=st1&agent=b1&steps=1");
    expect(status).toBe(200);
    expect(body.agentId).toBe("b1");
    expect(body.available).toBe(true);
    expect(body.reason).toBeUndefined();
    // Both halves are present: the detail half unchanged…
    expect(body.prompt).toBe("Fix the server route.");
    expect(body.result).toBe("Done — one test still fails.");
    expect(body.promptTruncated).toBe(false);
    // …and the feed half beside it.
    expect(body.steps.map((s: any) => [s.kind, s.tool ?? s.text])).toEqual([
      ["say", "I'll read the route first."],
      ["tool", "Read"],
      ["say", "Now the edit."],
      ["tool", "Edit"],
      ["tool", "Bash"],
      ["tool", "Grep"],
      ["say", "Done — one test still fails."],
    ]);
    expect(body.toolCounts).toEqual({ Read: 1, Edit: 1, Bash: 1, Grep: 1 });
    expect(body.errors).toBe(1);
    expect(body.thinkTurns).toBe(1);
    expect(body.textOmitted).toBeUndefined();
    // The client caches a response only when `available && result !== null`
    // (`cacheAgentDetail` in webclient.ts). A merged response that dropped
    // `result` would be cached as a permanent "no report" for that agent.
    expect(body.available && body.result !== null).toBe(true);
    // The merge is field by field, so the steps half contributes exactly these
    // and nothing else — no second opinion on `available`, `reason`, `prompt`,
    // `result` or `toolCounts`.
    expect(Object.keys(body).sort()).toEqual(
      [
        "agentId",
        "available",
        "errors",
        "files",
        "filesPrefix",
        "prompt",
        "promptTruncated",
        "result",
        "resultTruncated",
        "steps",
        "thinkTurns",
        "toolCounts",
      ].sort(),
    );
    // Both collectors count tools, and the DETAIL half's answer is the one
    // shipped. They agreed on 297 of 297 real agents, so this is a tie-break
    // rule rather than a correction — but it has to be a rule, not a spread
    // order nobody wrote down.
    expect(body.toolCounts).toEqual({ Read: 1, Edit: 1, Bash: 1, Grep: 1 });
    // No feed-level reason to give, so the key is absent entirely.
    expect("stepsReason" in body).toBe(false);
  });

  test("the two halves' reasons never overwrite each other", async () => {
    // Half one: the detail collector RECOVERED a prompt from the launching Task
    // call, while the steps collector found no line of the agent at all. Under
    // the old `{...detail, ...steps}` spread the steps half's reason landed on
    // `reason` next to that recovered prompt, so the response simultaneously
    // carried a real delegation prompt and said the transcript held no trace of
    // the agent.
    const rec = await sget("/api/session-agent?id=st10&agent=b10&steps=1");
    expect(rec.body.prompt).toBe("Audit the pricing table.");
    expect(rec.body.reason).toBeUndefined(); // the detail half had no complaint
    expect(rec.body.stepsReason).toBe("no-agent-lines-in-transcript");
    expect(rec.body.steps).toEqual([]);

    // Half two, the mirror image: a full 3-step feed whose agent file records no
    // prompt. The DETAIL half's `no-prompt-in-agent-file` is about the prompt and
    // must survive; the steps half has no complaint and adds no key.
    const np = await sget("/api/session-agent?id=st11&agent=b11&steps=1");
    expect(np.body.prompt).toBeNull();
    expect(np.body.reason).toBe("no-prompt-in-agent-file");
    expect(np.body.steps.length).toBe(3);
    expect("stepsReason" in np.body).toBe(false);
    // The two vocabularies are NOT the same set: `no-prompt-in-agent-file` is a
    // question about the prompt, and `stepsReason` can never say it.
    expect(np.body.stepsReason).toBeUndefined();

    // The client's "no steps to show" state keys on `stepsReason`, which is the
    // only field that answers "why is the feed empty" — `reason` cannot, since
    // it is answering a different question in both fixtures above.
    expect(rec.body.stepsReason !== undefined && rec.body.steps.length === 0).toBe(true);
  });

  test("main-transcript fallback: lines filtered by agentId, other sessions dropped", async () => {
    const { body } = await sget("/api/session-agent?id=st6&agent=b6&steps=1");
    expect(body.available).toBe(true);
    expect(body.steps.map((s: any) => s.kind)).toEqual(["tool", "say"]);
    expect(body.steps[0].tool).toBe("Read");
    expect(body.steps[0].durMs).toBe(2000);
    expect(body.steps[1].text).toBe("agent report in main file");
    // Neither the parent's own narration nor the replayed other-session line.
    expect(JSON.stringify(body.steps)).not.toContain("parent narration");
    expect(JSON.stringify(body.steps)).not.toContain("NOT this session");
  });

  test("a tool call whose result never arrives keeps its step", async () => {
    const { body } = await sget("/api/session-agent?id=st1&agent=b1&steps=1");
    const grep = body.steps.find((s: any) => s.tool === "Grep");
    // The step is the CALL; the result is a later, separate fact about it. An
    // agent killed mid-Grep still did the Grep, and dropping the step would
    // silently shorten the story it tells.
    expect(grep).toBeDefined();
    expect(grep.summary).toBe("/TODO/ src");
    expect(grep.out).toBeUndefined();
    expect(grep.outChars).toBeUndefined();
    expect(grep.durMs).toBeUndefined();
    expect(grep.err).toBeUndefined();
    // …while the calls that DID get a result carry all four.
    const read = body.steps.find((s: any) => s.tool === "Read");
    expect(read.out).toBe("export function startServer() {}");
    expect(read.outChars).toBe(32);
    expect(read.durMs).toBe(1000);
    const bash = body.steps.find((s: any) => s.tool === "Bash");
    expect(bash.err).toBe(true);
    expect(bash.durMs).toBe(4000);
  });

  test("a turn SPLIT across lines is billed once, at its final output count", async () => {
    // The regression this pins, and the shape 43% of a real agent's turns are
    // in: one `message.id`, one line per block, the SAME input/cache usage
    // repeated on every line, and `output_tokens` a stub until the last.
    //
    // Attributing per line — which is what `let first = true` inside the
    // line handler did — charged the turn's cached input once per block and took
    // the STUB as the output count. On the acceptance agent that summed to
    // $19.63 against a true $16.29 (1.21×), 1.81× across the whole corpus and
    // 33× on the worst agent in it. The turn is one billed response; it gets one charge.
    const f = join(sdir, "agent-b24.jsonl");
    const id = "msg_split";
    const line = (block: unknown, outTok: number) =>
      jline({
        type: "assistant",
        isSidechain: true,
        sessionId: "st24",
        timestamp: at(1),
        message: {
          id,
          role: "assistant",
          model: "claude-opus-4-8",
          content: [block],
          usage: {
            input_tokens: 7,
            output_tokens: outTok,
            cache_read_input_tokens: 50_000,
            cache_creation: { ephemeral_5m_input_tokens: 900 },
          },
        },
      });
    writeFileSync(
      f,
      sUser("st24", "Split turn.", at(0)) +
        line(txt("Reading it now."), 1) +
        line(use("s1", "Read", { file_path: "/r/a.ts" }), 412),
    );
    const d = await collectAgentSteps(f, "st24", "b24");
    expect(d.steps.map((s) => s.kind)).toEqual(["say", "tool"]);
    // Once, on the first step of the turn — not once per line.
    expect(d.steps[1]!.outTok).toBeUndefined();
    expect(d.steps[1]!.costUSD).toBeUndefined();
    // …and the count is the LAST line's 412, never the leading stub 1.
    expect(d.steps[0]!.outTok).toBe(412);
    // The whole turn's cost, computed from the usage the lines repeat, charged
    // exactly once. Anchored to `costForTokens` rather than to a literal so the
    // assertion is about attribution and does not move when prices do.
    const expected = costForTokens("claude-opus-4-8", {
      input: 7,
      output: 412,
      cacheRead: 50_000,
      cacheWrite5m: 900,
      cacheWrite1h: 0,
    });
    expect(d.steps[0]!.costUSD).toBeCloseTo(expected, 10);
    const total = d.steps.reduce((a, s) => a + (s.costUSD ?? 0), 0);
    expect(total).toBeCloseTo(expected, 10);
    // The pre-fix behaviour, stated so the regression is unmistakable: two lines
    // each charging the full 50k cached read came to nearly twice the truth.
    expect(total).toBeLessThan(expected * 1.5);
  });

  test("a whole turn on ONE line is billed once too", async () => {
    // The other real shape — 1 line of 29,086 in the corpus — where the blocks
    // sit in one array. The grouping key is `message.id` either way, so this
    // must come out the same as the split case above.
    const f = join(sdir, "agent-b25.jsonl");
    writeFileSync(
      f,
      sUser("st25", "One line.", at(0)) +
        sAsstOneLine(
          "st25",
          [txt("Doing it."), use("o1", "Read", { file_path: "/r/a.ts" })],
          at(1),
        ),
    );
    const d = await collectAgentSteps(f, "st25", "b25");
    expect(d.steps.map((s) => s.outTok)).toEqual([100, undefined]);
    expect(d.steps[1]!.costUSD).toBeUndefined();
    expect(d.steps[0]!.costUSD).toBeGreaterThan(0);
  });

  test("consecutive turns are separate charges; an id-less line is its own turn", async () => {
    // Two DIFFERENT message.ids must not merge, and a line with no id at all
    // (older writers, and every line of the main-transcript fallback fixture)
    // must not merge with the next id-less line either — `null === null` would
    // have folded a whole file into one turn and billed it once.
    const f = join(sdir, "agent-b26.jsonl");
    const idless = (block: unknown) =>
      jline({
        type: "assistant",
        isSidechain: true,
        sessionId: "st26",
        timestamp: at(1),
        message: {
          role: "assistant",
          model: "claude-opus-4-8",
          content: [block],
          usage: { input_tokens: 3, output_tokens: 9 },
        },
      });
    writeFileSync(
      f,
      sUser("st26", "Two turns.", at(0)) +
        sAsst("st26", [txt("first turn")], at(1), {}, 11) +
        sAsst("st26", [txt("second turn")], at(2), {}, 22) +
        idless(txt("no id A")) +
        idless(txt("no id B")),
    );
    const d = await collectAgentSteps(f, "st26", "b26");
    expect(d.steps.map((s) => s.outTok)).toEqual([11, 22, 9, 9]);
    expect(d.steps.every((s) => (s.costUSD ?? 0) > 0)).toBe(true);
  });

  test("thinking is a response-level COUNT, never a per-step flag", async () => {
    // Shaped like the acceptance agent (a90d49e22f80caafe of session 6ef8ee8e),
    // whose 46 is the number pinned here. What that 46 counts is defined once,
    // on `AgentSteps.thinkTurns` — thinking BLOCKS, one per transcript line —
    // and is deliberately not restated here or in the README.
    //
    // The design point this test holds is the other one: it is a response-level
    // count and never a per-step flag. The prototype ships a per-step `thought`
    // marker; nothing in this payload does.
    const f = join(sdir, "agent-b13.jsonl");
    let body = sUser("st13", "Think hard about this.", at(0));
    for (let i = 0; i < 46; i++) body += sAsst("st13", [think()], at(i + 1));
    body += sAsst("st13", [txt("Thought about it.")], at(60));
    writeFileSync(f, body);

    const d = await collectAgentSteps(f, "st13", "b13");
    expect(d.thinkTurns).toBe(46);
    expect(d.steps.length).toBe(1);
    expect(d.steps[0]!.kind).toBe("say");
    // Nothing anywhere in the payload carries a per-step thinking marker.
    expect(JSON.stringify(d)).not.toContain("thought");
    expect(JSON.stringify(d)).not.toContain("thinking");
  });

  test("previews are capped at 600 chars and the response budget is enforced", async () => {
    const f = join(sdir, "agent-b15.jsonl");
    writeFileSync(
      f,
      sUser("st15", "Read the big file.", at(0)) +
        sAsst("st15", [use("g1", "Bash", { description: "cat it", command: "c".repeat(5_000) })], at(1)) +
        sUser("st15", [res("g1", "o".repeat(9_000))], at(2)),
    );
    const d = await collectAgentSteps(f, "st15", "b15");
    const s = d.steps[0]!;
    expect(s.out!.startsWith("o".repeat(600))).toBe(true);
    expect(s.out).toContain("8,400 more chars");
    // `outChars` is the TRUE size, so the cap is a visible fact rather than a
    // silent one — the client can say "showing 600 of 9,000".
    expect(s.outChars).toBe(9_000);
    expect(s.input!.length).toBeLessThan(700);
    // The one-line summary is never capped: it is already one line.
    expect(s.summary).toBe("cat it");

    // Budget spent: later previews go, skeletons stay, and the response says so.
    // Sized off the input's own length so the test states WHERE the budget runs
    // out (between this step's input and its output) rather than guessing.
    const tight = await collectAgentSteps(f, "st15", "b15", { textBudget: s.input!.length + 1 });
    expect(tight.textOmitted).toBe(true);
    expect(tight.steps[0]!.input).toBeDefined(); // first preview fit
    expect(tight.steps[0]!.out).toBeUndefined(); // second did not
    expect(tight.steps[0]!.outChars).toBe(9_000); // …but the skeleton survives
    expect(tight.steps[0]!.summary).toBe("cat it");
    expect(tight.steps[0]!.durMs).toBe(1000);
  });

  test("the text budget LATCHES: previews never reappear further down the feed", async () => {
    // Tested per step, the budget is non-monotonic: a 4,000-char narration is
    // refused and the 12-char one right after it fits, so a feed that already
    // said it had run out starts showing previews again — and the reader cannot
    // tell a step that had nothing to say from one that could not afford to.
    const f = join(sdir, "agent-b27.jsonl");
    writeFileSync(
      f,
      sUser("st27", "Say things.", at(0)) +
        sAsst("st27", [txt("x".repeat(200))], at(1)) +
        sAsst("st27", [txt("y".repeat(4_000))], at(2)) +
        sAsst("st27", [txt("tiny")], at(3)),
    );
    // Room for the first narration and nothing after it.
    const d = await collectAgentSteps(f, "st27", "b27", { textBudget: 300 });
    expect(d.textOmitted).toBe(true);
    expect(d.steps.map((s) => s.text)).toEqual(["x".repeat(200), undefined, undefined]);
    // The short one WOULD have fit in what was left — that is the bug.
    expect("tiny".length).toBeLessThan(300 - 200);
  });

  test("a budget-starved say step keeps textChars, so the row still says something", async () => {
    // Without this the step degrades to a bare `{ kind, ts }`: a blank line in
    // the feed with nothing to render and nothing to explain itself with. The
    // narration counterpart of `outChars` — the client says "narration omitted
    // (4,000 chars)" instead of drawing an empty row.
    const f = join(sdir, "agent-b28.jsonl");
    writeFileSync(
      f,
      sUser("st28", "Say things.", at(0)) + sAsst("st28", [txt("z".repeat(4_000))], at(1)),
    );
    const d = await collectAgentSteps(f, "st28", "b28", { textBudget: 10 });
    const s = d.steps[0]!;
    expect(d.textOmitted).toBe(true);
    expect(s.text).toBeUndefined();
    expect(s.textChars).toBe(4_000);
    // And it is present when the text is too, so the client has one rule.
    const full = await collectAgentSteps(f, "st28", "b28");
    expect(full.steps[0]!.text).toBe("z".repeat(4_000));
    expect(full.steps[0]!.textChars).toBe(4_000);
  });

  test("the truncation banner counts what was actually cut, and reads the same everywhere", async () => {
    // Two bugs in one line of arithmetic. The banner used to report `s.length - n`
    // while `capPromptText` may keep only `n - 1` chars, because a cut landing
    // between the halves of a surrogate pair steps back one to avoid emitting a
    // lone high surrogate — so an emoji-heavy result under-reported by one.
    const f = join(sdir, "agent-b29.jsonl");
    // 601 chars: 599 filler + one astral emoji (2 UTF-16 units) straddling 600.
    const emoji = "a".repeat(599) + "😀" + "b".repeat(400);
    writeFileSync(
      f,
      sUser("st29", "Emoji.", at(0)) +
        sAsst("st29", [use("e1", "Bash", { description: "d" })], at(1)) +
        sUser("st29", [res("e1", emoji)], at(2)),
    );
    const d = await collectAgentSteps(f, "st29", "b29");
    const out = d.steps[0]!.out!;
    const [kept, banner] = [out.slice(0, out.indexOf("\n… [")), out.slice(out.indexOf("\n… ["))];
    // The cut stepped back off the surrogate, so 599 chars were kept, not 600…
    expect(kept.length).toBe(599);
    // …and the banner names the 402 that went, not the 401 a `length - n` would.
    expect(banner).toBe(`\n… [${emoji.length - kept.length} more chars]`);
    expect(banner).toContain("402 more chars");
    // Thousands grouping is fixed, not `toLocaleString()`: the same transcript
    // must not ship "8,400" here and "8.400" on a box started under a European
    // locale, since this string is inside a payload field clients parse.
    expect(d.steps[0]!.outChars).toBe(1_001);
  });

  // --- Path shortening --------------------------------------------------------

  const pathFixture = (name: string, session: string, agent: string, paths: string[]) => {
    const f = join(sdir, `agent-${name}.jsonl`);
    let body = sUser(session, "Touch some files.", at(0));
    paths.forEach((p, i) => {
      body += sAsst(session, [use(`p${i}`, "Read", { file_path: p })], at(i + 1));
    });
    writeFileSync(f, body);
    return collectAgentSteps(f, session, agent);
  };

  test("worktree roots are cut off every path, in files[] AND in a step", async () => {
    const d = await pathFixture("b16", "st16", "b16", [
      `${WT}/src/store.ts`,
      "/Users/rune/source/private/muninn/.claude/worktrees/agent-zz/README.md",
    ]);
    // Two different worktrees, so the common-directory pass finds nothing to cut
    // and what is left is exactly what the strip produced.
    expect(d.filesPrefix).toBeUndefined();
    expect(d.files.map((x) => x.path).sort()).toEqual(["README.md", "src/store.ts"]);
    expect(d.steps.map((s) => s.path).sort()).toEqual(["README.md", "src/store.ts"]);
    expect(JSON.stringify(d.files)).not.toContain(".claude/worktrees");
    expect(d.steps.every((s) => !s.path!.includes(".claude/worktrees"))).toBe(true);
  });

  test("the common cut is a DIRECTORY prefix, never a character prefix", async () => {
    const d = await pathFixture("b17", "st17", "b17", [
      "/repo/src/server.ts",
      "/repo/src/store.ts",
      "/repo/src/scan.ts",
    ]);
    expect(d.filesPrefix).toBe("/repo/src/");
    // The bug this pins: a character-wise longest common prefix is `/repo/src/s`,
    // which renders these three as `erver.ts`, `tore.ts` and `can.ts`.
    expect(d.files.map((x) => x.path).sort()).toEqual(["scan.ts", "server.ts", "store.ts"]);
    expect(d.steps.map((s) => s.path).sort()).toEqual(["scan.ts", "server.ts", "store.ts"]);
  });

  test("files at different depths cut only to their shared directory", async () => {
    const d = await pathFixture("b19", "st19", "b19", [
      "/repo/src/server.ts",
      "/repo/test/server.test.ts",
      "/repo/Makefile",
    ]);
    expect(d.filesPrefix).toBe("/repo/");
    expect(d.files.map((x) => x.path).sort()).toEqual([
      "Makefile",
      "src/server.ts",
      "test/server.test.ts",
    ]);
  });

  test("files[] rolls up reads/edits/writes and sorts by what CHANGED", async () => {
    const f = join(sdir, "agent-b21.jsonl");
    writeFileSync(
      f,
      sUser("st21", "Work.", at(0)) +
        sAsst("st21", [use("q1", "Read", { file_path: "/r/a.ts" }), use("q2", "Read", { file_path: "/r/a.ts" })], at(1)) +
        sAsst("st21", [use("q3", "Edit", { file_path: "/r/b.ts" }), use("q4", "Write", { file_path: "/r/b.ts" })], at(2)) +
        sAsst("st21", [use("q5", "Read", { file_path: "/r/c.ts" })], at(3)),
    );
    const d = await collectAgentSteps(f, "st21", "b21");
    expect(d.filesPrefix).toBe("/r/");
    expect(d.files).toEqual([
      { path: "b.ts", reads: 0, edits: 1, writes: 1 },
      { path: "a.ts", reads: 2, edits: 0, writes: 0 },
      { path: "c.ts", reads: 1, edits: 0, writes: 0 },
    ]);
  });

  test("absolute paths sharing no directory keep their leading slash", async () => {
    // 19% of the real agents on this box (measured 2026-08-04) touch absolute
    // paths under two unrelated roots. Splitting those on "/" gives a shared
    // leading EMPTY segment, which the prefix pass read as a common directory
    // and returned as `"/"` — cutting the leading slash off every path and
    // turning `/etc/hosts` into `etc/hosts`, a relative path naming a different
    // file. The root is not a directory anyone shares.
    const d = await pathFixture("b30", "st30", "b30", [
      "/Users/rune/source/private/claude-usage/src/store.ts",
      "/private/tmp/claude-501/scratchpad/walk.ts",
    ]);
    expect(d.filesPrefix).toBeUndefined();
    expect(d.files.map((x) => x.path).sort()).toEqual([
      "/Users/rune/source/private/claude-usage/src/store.ts",
      "/private/tmp/claude-501/scratchpad/walk.ts",
    ]);
    expect(d.files.every((x) => x.path.startsWith("/"))).toBe(true);
    expect(d.steps.every((s) => s.path!.startsWith("/"))).toBe(true);
  });

  test("only Read/Edit/Write make a files[] row; every tool keeps its step path", async () => {
    // A `NotebookEdit`, an MCP call or a Bash input carrying a `file_path` used
    // to create a `0/0/0` row — a file the agent is claimed to have touched in no
    // way at all. `files[]` answers "what did it do to this file"; a step's
    // `path` answers "which file was this call about", and those are different
    // questions.
    const f = join(sdir, "agent-b33.jsonl");
    writeFileSync(
      f,
      sUser("st33", "Mixed tools.", at(0)) +
        sAsst("st33", [use("m1", "Read", { file_path: "/r/a.ts" })], at(1)) +
        sAsst("st33", [use("m2", "NotebookEdit", { file_path: "/r/nb.ipynb" })], at(2)) +
        sAsst("st33", [use("m3", "mcp__fs__stat", { file_path: "/r/c.ts" })], at(3)),
    );
    const d = await collectAgentSteps(f, "st33", "b33");
    expect(d.files).toEqual([{ path: "a.ts", reads: 1, edits: 0, writes: 0 }]);
    expect(d.files.some((x) => x.reads + x.edits + x.writes === 0)).toBe(false);
    // All three steps still say which file they were about.
    expect(d.steps.map((s) => s.path)).toEqual(["a.ts", "nb.ipynb", "c.ts"]);
    // …and the prefix is common to every path SHIPPED, not only to files[] rows.
    expect(d.filesPrefix).toBe("/r/");
  });

  // --- The single-step route --------------------------------------------------

  test("/api/session-agent-step returns ONE step at full length", async () => {
    const f = join(sdir, "st22", "subagents");
    mkdirSync(f, { recursive: true });
    const file = join(f, "agent-b22.jsonl");
    writeFileSync(
      file,
      sUser("st22", "Read the big file.", at(0)) +
        sAsst("st22", [txt("Reading.")], at(1)) +
        sAsst("st22", [use("z1", "Bash", { description: "dump", command: "d".repeat(4_000) })], at(2)) +
        sUser("st22", [res("z1", "r".repeat(20_000))], at(3)),
    );
    sstore.upsert(srow({ messageId: "b22", sessionId: "st22", agentId: "b22", sourceFile: file }));

    const list = await sget("/api/session-agent?id=st22&agent=b22&steps=1");
    expect(list.body.steps[1].out!.length).toBeLessThan(700);

    const { status, body } = await sget("/api/session-agent-step?id=st22&agent=b22&step=1");
    expect(status).toBe(200);
    expect(body.agentId).toBe("b22");
    expect(body.index).toBe(1);
    expect(body.available).toBe(true);
    expect(body.step.tool).toBe("Bash");
    // Uncapped by the list's 600, capped by PROMPT_TEXT_MAX instead.
    expect(body.step.out).toBe("r".repeat(20_000));
    expect(body.step.outChars).toBe(20_000);
    expect(body.step.input).toContain("d".repeat(4_000));
    // The step's own index is what the list handed out — same feed, same order.
    expect(body.step.ts).toBe(list.body.steps[1].ts);
    // Its neighbours are NOT in the response.
    expect(body.steps).toBeUndefined();
    // …and neither are their previews: in single-step mode every other step is
    // still built, so the indexes line up, but capping and budgeting text the
    // route then throws away is work with no output.
    expect(body.step.input).toBeDefined();

    // An index past the end is an ordinary answer, not a 404: the file is still
    // being written and a snapshot can be shorter than the list a client holds.
    const past = await sget("/api/session-agent-step?id=st22&agent=b22&step=99");
    expect(past.status).toBe(200);
    expect(past.body.step).toBeNull();
    expect(past.body.available).toBe(true);
  });

  test("/api/session-agent-step: params, 400s and the membership check", async () => {
    expect((await sget("/api/session-agent-step?agent=b1&step=0")).status).toBe(400);
    expect((await sget("/api/session-agent-step?id=st1&step=0")).status).toBe(400);
    expect((await sget("/api/session-agent-step?id=st1&agent=b1")).status).toBe(400);
    expect((await sget("/api/session-agent-step?id=st1&agent=b1&step=")).status).toBe(400);
    // A non-integer index is a client bug, not step 0 or step 2. Matched on the
    // RAW STRING: `Number()` alone reads `0x10` as 16, `1e3` as 1000, `+5` and
    // `" 5 "` as 5 and `-0` as a valid non-negative integer, so every one of
    // these used to return SOME step instead of saying the request was wrong.
    for (const bad of [
      "abc",
      "2.5",
      "-1",
      "-0",
      "+5",
      "0x10",
      "1e3",
      " 5",
      "5 ",
      "1_0",
      "Infinity",
      "NaN",
      // Parses to a float, so `Number.isInteger` was happy with it.
      "99999999999999999999",
    ])
      expect(
        (await sget(`/api/session-agent-step?id=st1&agent=b1&step=${encodeURIComponent(bad)}`))
          .status,
      ).toBe(400);
    // …while plain digits, including a padded-looking but legal "007", are fine.
    for (const ok of ["0", "1", "007"])
      expect((await sget(`/api/session-agent-step?id=st1&agent=b1&step=${ok}`)).status).toBe(200);
    // Same membership check as /api/session-agent: agent ids recur across sessions.
    expect((await sget("/api/session-agent-step?id=st2&agent=b1&step=0")).status).toBe(404);
    expect((await sget("/api/session-agent-step?id=st1&agent=nope&step=0")).status).toBe(404);
    // Never cached: the point of the route is a fresh read of a live file.
    const r = await fetch(sbase + "/api/session-agent-step?id=st1&agent=b1&step=0");
    expect(r.headers.get("cache-control")).toBe("no-store");
    await r.json();
  });

  test("an unresolvable relative source key is available:false with NO reason", async () => {
    // The third `available: false` path, and the only one that carries no
    // `reason` at all — every consumer must tolerate `reason === undefined`.
    const d = await collectAgentSteps("some/relative/agent-b23.jsonl", "st23", "b23");
    expect(d.available).toBe(false);
    expect(d.reason).toBeUndefined();
    expect(d.steps).toEqual([]);
    expect(d.files).toEqual([]);
    expect(d.thinkTurns).toBe(0);
  });

  test("an oversized FALLBACK file is refused; an agent's own file never is", async () => {
    const goneFile = join(sdir, "st9.jsonl");
    const big = await collectAgentSteps(goneFile, "st9", "b9", { byteBudget: 10 });
    expect(big.available).toBe(false);
    expect(big.reason).toBe("file-too-large");
    const own = await collectAgentSteps(join(sdir, "st1", "subagents", "agent-b1.jsonl"), "st1", "b1", {
      byteBudget: 10,
    });
    expect(own.available).toBe(true);
    expect(own.steps.length).toBe(7);
  });

  test("toolSummary is the prototype's rule, tool by tool", async () => {
    // Ported verbatim from the campaign's prototype (since deleted) — these are
    // the lines the design was read against on real transcripts, so they are
    // pinned here rather than re-derived. This table is now the only record of
    // that rule, which is why it is asserted case by case.
    expect(toolSummary("Bash", { description: "Run tests", command: "bun test" })).toBe("Run tests");
    expect(toolSummary("Bash", { command: "ls -la\ncd /tmp" })).toBe("ls -la");
    expect(toolSummary("Read", { file_path: "/a/b/c.ts" })).toBe("c.ts");
    expect(toolSummary("Read", { file_path: "/a/b/c.ts", offset: 40 })).toBe("c.ts @40");
    expect(toolSummary("Edit", { file_path: "/a/b/c.ts" })).toBe("c.ts");
    expect(toolSummary("Grep", { pattern: "TODO" })).toBe("/TODO/");
    expect(toolSummary("Glob", { pattern: "**/*.ts" })).toBe("**/*.ts");
    expect(toolSummary("Skill", { skill: "commit" })).toBe("commit");
    expect(toolSummary("Task", { description: "Review PR" })).toBe("Review PR");
    expect(toolSummary("WebSearch", { query: "bun sqlite" })).toBe("bun sqlite");
    expect(toolSummary("TodoWrite", { todos: [1, 2, 3] })).toBe("3 items");
    // An unknown (MCP) tool falls back to its JSON, itself bounded.
    expect(toolSummary("mcp__x__y", { a: 1 })).toBe('{"a":1}');
    expect(toolSummary("mcp__x__y", { a: "z".repeat(200) }).length).toBe(91);
    expect(toolSummary("Bash", undefined)).toBe("");
  });
});

describe("GET /api/session-agent?agent=main", () => {
  // Own store + server, same reason as the two suites above: the rows point at
  // hand-written transcripts under a temp dir.
  let mdir: string;
  let mstore: SqliteStore;
  let mrunning: RunningServer;
  let mbase: string;
  // A second server over the SAME store with the byte cap lowered — the only
  // way to reach the truncated envelope, since no real session is both
  // multi-file and over 16 MiB.
  let tinyRunning: RunningServer;
  let tinyBase: string;

  const mrow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
    dedupKey: `${over.messageId} req`,
    requestId: "req",
    timestamp: "2026-07-20T10:00:00.000Z",
    model: "claude-opus-4-8",
    project: "/Users/rune/source/private/torrent-manager",
    sessionId: "k1",
    sourceFile: "/nowhere.jsonl",
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
    ...over,
  });

  const mget = async (path: string, base = mbase) => {
    const r = await fetch(base + path);
    return { status: r.status, body: await r.json() };
  };

  const jl = (o: Record<string, unknown>) => JSON.stringify(o) + "\n";
  /** A main-transcript assistant line: content blocks, an entry uuid, a stamp. */
  const asst = (
    sessionId: string,
    uuid: string,
    ts: string,
    blocks: unknown[],
    over: Record<string, unknown> = {},
  ) =>
    jl({
      type: "assistant",
      sessionId,
      uuid,
      timestamp: ts,
      message: { role: "assistant", id: `msg_${uuid}`, content: blocks },
      ...over,
    });
  const usr = (
    sessionId: string,
    uuid: string,
    ts: string,
    content: unknown,
    over: Record<string, unknown> = {},
  ) =>
    jl({ type: "user", sessionId, uuid, timestamp: ts, message: { role: "user", content }, ...over });
  const txt = (text: string) => ({ type: "text", text });
  const tool = (id: string, name: string, input: unknown = {}) => ({
    type: "tool_use",
    id,
    name,
    input,
  });
  const res = (id: string, content: string, isError = false) => [
    { type: "tool_result", tool_use_id: id, content, is_error: isError },
  ];

  beforeAll(async () => {
    mdir = mkdtempSync(join(tmpdir(), "agent-usage-mainloop-"));
    mstore = new SqliteStore(join(mdir, "m.db"), { host: "test-host" });

    // 1. `k1` — one file. Everything the main-loop filter has to decide is in
    //    it: an ordinary turn, an isSidechain line WITHOUT an agentId (the main
    //    loop's, same rule `collectSessionTools` counts by), a line WITH an
    //    agentId (a delegated agent's, not the main loop's), and a replayed
    //    line from another session.
    const k1 = join(mdir, "k1.jsonl");
    writeFileSync(
      k1,
      usr("k1", "u1", "2026-07-20T10:00:00.000Z", "do the thing") +
        asst("k1", "a1", "2026-07-20T10:00:01.000Z", [
          { type: "thinking", thinking: "hmm" },
          txt("Reading it."),
          tool("t1", "Read", { file_path: "/repo/src/store.ts" }),
        ]) +
        usr("k1", "u2", "2026-07-20T10:00:03.000Z", res("t1", "file body")) +
        // isSidechain, no agentId: the parser bills this to the main loop, so
        // the feed must keep it.
        asst("k1", "a2", "2026-07-20T10:00:04.000Z", [tool("t2", "Bash")], {
          isSidechain: true,
        }) +
        usr("k1", "u3", "2026-07-20T10:00:05.000Z", res("t2", "boom", true)) +
        // Carries an agentId: a delegated agent's turn, the per-agent panel's.
        asst("k1", "a3", "2026-07-20T10:00:06.000Z", [tool("t3", "Grep"), txt("agent prose")], {
          agentId: "deadbeef1234",
        }) +
        // Another session replayed into this file: the sessionId guard drops it.
        asst("other", "a4", "2026-07-20T10:00:07.000Z", [txt("NOT this session")]) +
        asst("k1", "a5", "2026-07-20T10:00:08.000Z", [txt("All done.")]),
    );
    mstore.upsert(mrow({ messageId: "k1a", sessionId: "k1", sourceFile: k1 }));
    // A subagent row of the same session: main mode must not read its file.
    mstore.upsert(
      mrow({
        messageId: "k1b",
        sessionId: "k1",
        agentId: "deadbeef1234",
        sourceFile: join(mdir, "agent-deadbeef1234.jsonl"),
      }),
    );

    // 2. `k2` — a FORK, reproducing the shape measured on sessions 77e08c31 and
    //    2d222481: the second file replays every line of the first verbatim
    //    (uuids included) and then continues from BEFORE where the first file
    //    stops, so file order is not time order and the boundary steps
    //    backwards.
    const k2a = join(mdir, "k2-parent.jsonl");
    const k2b = join(mdir, "k2.jsonl");
    const replayed =
      usr("k2", "p1", "2026-07-21T09:00:00.000Z", "start here") +
      asst("k2", "p2", "2026-07-21T09:00:01.000Z", [txt("one")]) +
      asst("k2", "p3", "2026-07-21T12:00:00.000Z", [tool("t9", "Write", { file_path: "/repo/a.ts" })]);
    writeFileSync(k2a, replayed);
    writeFileSync(
      k2b,
      replayed +
        // Earlier than the parent file's last line — the backwards jump.
        asst("k2", "n1", "2026-07-21T10:00:00.000Z", [txt("two")]) +
        // …and the parent's dangling tool_use answered in THIS file.
        usr("k2", "n2", "2026-07-21T12:00:05.000Z", res("t9", "written")) +
        asst("k2", "n3", "2026-07-21T13:00:00.000Z", [txt("three, the closing word")]),
    );
    // Ingested newest-first, deliberately: the route must order the files by
    // MIN(timestamp), not by how the rows arrived.
    mstore.upsert(
      mrow({ messageId: "k2b", sessionId: "k2", sourceFile: k2b, timestamp: "2026-07-21T09:00:01.000Z" }),
    );
    mstore.upsert(
      mrow({ messageId: "k2a", sessionId: "k2", sourceFile: k2a, timestamp: "2026-07-21T09:00:00.000Z" }),
    );

    // 3. `k3` — a real session with no main-loop rows AT ALL: every usage row
    //    in it belongs to a subagent, so `sessionTranscriptFilesByStart`
    //    (`agent_id IS NULL`) returns nothing. 123 real sessions look like this.
    //    Here the probe for `<id>.jsonl` comes up empty too, so there is
    //    genuinely nothing to read — and that is a 200, not a 404.
    const subDir = join(mdir, "k3", "subagents");
    mkdirSync(subDir, { recursive: true });
    const k3agent = join(subDir, "agent-c0ffee.jsonl");
    writeFileSync(k3agent, asst("k3", "s1", "2026-07-22T10:00:00.000Z", [txt("agent work")]));
    mstore.upsert(
      mrow({ messageId: "k3a", sessionId: "k3", agentId: "c0ffee", sourceFile: k3agent }),
    );

    // 3b. `k5` — the same shape, except `<id>.jsonl` IS still on disk. The probe
    //     finds it and the feed reads normally.
    const k5main = join(mdir, "k5.jsonl");
    writeFileSync(
      k5main,
      asst("k5", "q1", "2026-07-23T10:00:00.000Z", [txt("recovered by the probe")]),
    );
    mstore.upsert(
      mrow({
        messageId: "k5a",
        sessionId: "k5",
        agentId: "beadfeed",
        sourceFile: join(mdir, "agent-beadfeed.jsonl"),
      }),
    );

    // 4. `k4` — indexed main transcript that has aged off disk.
    mstore.upsert(
      mrow({ messageId: "k4a", sessionId: "k4", sourceFile: join(mdir, "k4-gone.jsonl") }),
    );

    // 5. `k6` — an `agentId: ""` line. Empty is NOT an agent id: `parse.ts`
    //    bills such a line's usage to the main loop and `/api/session-tools`
    //    counts its tools in the main histogram, so the feed has to agree.
    const k6 = join(mdir, "k6.jsonl");
    writeFileSync(
      k6,
      asst("k6", "e1", "2026-07-24T10:00:00.000Z", [tool("t6", "Bash", { description: "ls" })], {
        agentId: "",
        isSidechain: true,
      }) + asst("k6", "e2", "2026-07-24T10:00:01.000Z", [txt("empty-id prose")]),
    );
    mstore.upsert(mrow({ messageId: "k6a", sessionId: "k6", sourceFile: k6 }));

    // 6. `k7` — three files, small/BIG/small, for the byte-squeeze order rules.
    //    The lines are distinct (no replay), so anything missing from the feed
    //    was dropped by the budget and not by the dedup.
    writeFileSync(
      join(mdir, "k7-a.jsonl"),
      asst("k7", "g1", "2026-07-25T10:00:00.000Z", [txt("first file")]),
    );
    writeFileSync(
      join(mdir, "k7-big.jsonl"),
      asst("k7", "g2", "2026-07-25T11:00:00.000Z", [txt("x".repeat(4000))]),
    );
    writeFileSync(
      join(mdir, "k7-c.jsonl"),
      asst("k7", "g3", "2026-07-25T12:00:00.000Z", [txt("third file")]),
    );

    // 7. `k8` — a closing assistant line with NO timestamp at all.
    const k8 = join(mdir, "k8.jsonl");
    writeFileSync(
      k8,
      asst("k8", "h1", "2026-07-26T10:00:00.000Z", [txt("A1")]) +
        jl({
          type: "assistant",
          sessionId: "k8",
          uuid: "h2",
          message: { role: "assistant", id: "msg_h2", content: [txt("A2")] },
        }),
    );
    mstore.upsert(mrow({ messageId: "k8a", sessionId: "k8", sourceFile: k8 }));

    // 8. `k9` — a real, readable main transcript with no main-loop line in it:
    //    every line is a delegated agent's (`isSidechain` WITH an `agentId`),
    //    which is the shape of session 0080d3b9 on the live corpus.
    const k9 = join(mdir, "k9.jsonl");
    writeFileSync(
      k9,
      asst("k9", "i1", "2026-07-27T10:00:00.000Z", [txt("agent prose"), tool("t9b", "Read")], {
        isSidechain: true,
        agentId: "feedface99",
      }),
    );
    mstore.upsert(mrow({ messageId: "k9a", sessionId: "k9", sourceFile: k9 }));

    mrunning = await startServer({
      heartbeatPath: null,
      store: mstore,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(mdir, "no-ratelimits"),
    });
    mbase = `http://127.0.0.1:${mrunning.port}`;

    tinyRunning = await startServer({
      heartbeatPath: null,
      store: mstore,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(mdir, "no-ratelimits"),
      // Bigger than `k2`'s first file, smaller than the two together: the
      // budget is SHARED across the list and charged per kept line, so the
      // first file is read and the read stops in the second.
      mainLoopByteBudget: statSync(k2a).size + 1,
    });
    tinyBase = `http://127.0.0.1:${tinyRunning.port}`;
  });

  afterAll(() => {
    mrunning.stop();
    tinyRunning.stop();
    mstore.close();
    rmSync(mdir, { recursive: true, force: true });
  });

  test("the sentinel serves the main loop's own feed, prompt null", async () => {
    const { status, body } = await mget("/api/session-agent?id=k1&agent=main&steps=1");
    expect(status).toBe(200);
    expect(body.agentId).toBe("main");
    expect(body.available).toBe(true);
    expect(body.reason).toBeUndefined();
    expect(body.stepsReason).toBeUndefined();
    // The main loop was not delegated, so there is no delegation prompt — and
    // that is a fact about the loop, not a failure to read one.
    expect(body.prompt).toBeNull();
    expect(body.promptTruncated).toBe(false);
    expect(body.result).toBe("All done.");
    // `Grep` belongs to the delegated turn, so it is NOT in the main loop's
    // histogram; `Bash` came off an isSidechain line with no agentId, so it is.
    expect(body.toolCounts).toEqual({ Read: 1, Bash: 1 });
    expect(body.steps.map((s: { kind: string }) => s.kind)).toEqual([
      "say",
      "tool",
      "tool",
      "say",
    ]);
    expect(body.steps[0].text).toBe("Reading it.");
    expect(body.steps[3].text).toBe("All done.");
    expect(body.errors).toBe(1);
    expect(body.thinkTurns).toBe(1);
    expect(body.filesPrefix).toBe("/repo/src/");
    expect(body.files).toEqual([{ path: "store.ts", reads: 1, edits: 0, writes: 0 }]);
    expect(body.truncation).toEqual({ byBytes: false });
    expect(body.filesRead).toBe(1);
    expect(body.filesMissing).toBe(0);
  });

  test("an `agentId: \"\"` line is the MAIN loop's, in the feed and the counts", async () => {
    // Empty is not an id. The rest of the codebase reads it as "no agent" —
    // `parse.ts` falls back to the file path, so the usage row is the main
    // loop's — and a feed that dropped the line would show fewer steps than the
    // session's own tool panel counts tools.
    const { body } = await mget("/api/session-agent?id=k6&agent=main&steps=1");
    expect(body.available).toBe(true);
    expect(body.toolCounts).toEqual({ Bash: 1 });
    expect(body.steps.map((s: { summary?: string; text?: string }) => s.summary ?? s.text)).toEqual([
      "ls",
      "empty-id prose",
    ]);
    expect(body.result).toBe("empty-id prose");
    // …and that is exactly what /api/session-tools says about the same file.
    const tools = await mget("/api/session-tools?id=k6");
    expect(tools.body.mainToolCounts).toEqual({ Bash: 1 });
  });

  test("a closing message with NO timestamp still wins the result race", async () => {
    // The race is resolved on the timestamp so that a fork's older file cannot
    // claim the last word — but an undated line has no stamp to win with, and
    // comparing its "" against a real one made it lose to every predecessor.
    // Read order is the tiebreak, which is what last-read-wins would have said.
    const { body } = await mget("/api/session-agent?id=k8&agent=main&steps=1");
    expect(body.available).toBe(true);
    expect(body.result).toBe("A2");
  });

  test("a transcript with no main-loop line says so, rather than going quiet", async () => {
    // Read fine, nothing in it belongs to the main loop (every line is a
    // delegated agent's). `available: true` with an empty feed and no reason
    // would paint an unexplained blank panel.
    const { status, body } = await mget("/api/session-agent?id=k9&agent=main&steps=1");
    expect(status).toBe(200);
    expect(body.available).toBe(true);
    expect(body.filesRead).toBe(1);
    expect(body.steps).toEqual([]);
    expect(body.result).toBeNull();
    expect(body.reason).toBe("no-main-loop-lines-in-transcript");
    expect(body.stepsReason).toBe("no-main-loop-lines-in-transcript");
  });

  test("a fork is deduped by uuid and served in TIME order, not file order", async () => {
    const { body } = await mget("/api/session-agent?id=k2&agent=main&steps=1");
    expect(body.available).toBe(true);
    expect(body.filesRead).toBe(2);
    // Two steps in the parent file, both replayed verbatim into the second: an
    // undeduped read would ship six steps for the four that happened.
    expect(body.steps.length).toBe(4);
    const stamps = body.steps.map((s: { ts: string }) => s.ts);
    expect(stamps).toEqual([...stamps].sort());
    // …and the sort is doing real work: `n1` ("two") is READ after the parent
    // file's 12:00 Write and is served before it.
    expect(body.steps.map((s: { text?: string }) => s.text)).toEqual([
      "one",
      "two",
      undefined, // the Write tool step
      "three, the closing word",
    ]);
    // The closing word is the chronologically last prose, not the last read.
    expect(body.result).toBe("three, the closing word");
    // A `tool_use` in the first file answered by a `tool_result` in the second
    // still gets its result: per-file state must survive the boundary.
    const write = body.steps.find((s: { tool?: string }) => s.tool === "Write");
    expect(write.out).toBe("written");
    expect(write.durMs).toBe(5000);
  });

  test("the step expand resolves the same index the list showed", async () => {
    const list = await mget("/api/session-agent?id=k2&agent=main&steps=1");
    for (let i = 0; i < list.body.steps.length; i++) {
      const { status, body } = await mget(`/api/session-agent-step?id=k2&agent=main&step=${i}`);
      expect(status).toBe(200);
      expect(body.available).toBe(true);
      expect(body.step.ts).toBe(list.body.steps[i].ts);
      expect(body.step.kind).toBe(list.body.steps[i].kind);
      expect(body.step.tool ?? null).toBe(list.body.steps[i].tool ?? null);
    }
    // Past the end is `step: null`, not a 404 — the file is still being written.
    const off = await mget("/api/session-agent-step?id=k2&agent=main&step=99");
    expect(off.status).toBe(200);
    expect(off.body.step).toBeNull();
  });

  test("an unknown session is still a 404 — the sentinel does not skip it", async () => {
    expect((await mget("/api/session-agent?id=nope&agent=main&steps=1")).status).toBe(404);
    expect((await mget("/api/session-agent-step?id=nope&agent=main&step=0")).status).toBe(404);
    // Real session, real sentinel, no transcript to read: a fail-soft 200.
    const { status, body } = await mget("/api/session-agent?id=k3&agent=main&steps=1");
    expect(status).toBe(200);
    expect(body.available).toBe(false);
    expect(body.reason).toBe("no-transcript");
    expect(body.stepsReason).toBe("no-transcript");
    expect(body.steps).toEqual([]);
    expect(body.result).toBeNull();
    const step = await mget("/api/session-agent-step?id=k3&agent=main&step=0");
    expect(step.status).toBe(200);
    expect(step.body.reason).toBe("no-transcript");
    expect(step.body.step).toBeNull();
  });

  test("a session with no main-loop ROWS still reads its transcript off disk", async () => {
    // The store's file list is empty (every row is a subagent's), but the main
    // transcript is right there — the same probe `/api/session-prompts` does.
    const { status, body } = await mget("/api/session-agent?id=k5&agent=main&steps=1");
    expect(status).toBe(200);
    expect(body.available).toBe(true);
    expect(body.result).toBe("recovered by the probe");
    expect(body.steps.length).toBe(1);
  });

  test("SOME files over the cap: available, with the truncation flag", async () => {
    const { status, body } = await mget(
      "/api/session-agent?id=k2&agent=main&steps=1",
      tinyBase,
    );
    expect(status).toBe(200);
    // A partial read is REAL history, just not all of it — so it stays
    // available and says so with the flag, rather than throwing the feed away.
    expect(body.available).toBe(true);
    expect(body.truncation).toEqual({ byBytes: true });
    expect(body.filesRead).toBe(1);
    expect(body.filesMissing).toBe(0);
    // A partial read must NOT set `stepsReason`: the client reads that as "the
    // counts are unknowable" and would drop the steps it does have.
    expect(body.reason).toBeUndefined();
    expect(body.stepsReason).toBeUndefined();
    expect(body.steps.length).toBe(2);
    // Earliest-first means a squeeze drops the NEWEST history — the closing
    // word is what went missing, not the opening one.
    expect(body.steps[0].text).toBe("one");
    expect(body.result).not.toBe("three, the closing word");
    // The step route reports the same envelope over the same list.
    const step = await mget("/api/session-agent-step?id=k2&agent=main&step=0", tinyBase);
    expect(step.body.truncation).toEqual({ byBytes: true });
    expect(step.body.filesRead).toBe(1);
    expect(step.body.step.text).toBe("one");
  });

  test("EVERY file over the cap: file-too-large, not an empty success", async () => {
    // Directly on the collector, so the cap can be put below the smallest file
    // without a server per budget.
    const read = await collectMainLoopFeed([join(mdir, "k1.jsonl")], "k1", { byteBudget: 10 });
    expect(read.available).toBe(false);
    expect(read.reason).toBe("file-too-large");
    expect(read.truncation).toEqual({ byBytes: true });
    expect(read.filesRead).toBe(0);
    expect(read.filesMissing).toBe(0);
    expect(read.steps).toEqual([]);
    expect(read.result).toBeNull();
    // `filesRead === 0` with no `byBytes` is the OTHER story, and they must not
    // collapse into one reason.
    const gone = await collectMainLoopFeed([join(mdir, "k4-gone.jsonl")], "k4");
    expect(gone.reason).toBe("file-missing");
    expect(gone.truncation).toEqual({ byBytes: false });
  });

  test("a squeeze leaves a PREFIX: the read stops at the first file that won't fit", async () => {
    // Earliest-first order means the budget drops the newest history — but only
    // if the read STOPS. Stepping over the big file and reading the small one
    // behind it would ship a feed with a silent hole in the middle of it, and
    // say `available: true` with nothing to mark the gap. (`k7-big` is over
    // the raw ceiling, four budgets; the kept-bytes cut is in
    // test/transcripts-kept-bytes.test.ts.)
    const files = ["k7-a.jsonl", "k7-big.jsonl", "k7-c.jsonl"].map((f) => join(mdir, f));
    const budget = statSync(files[0]!).size + statSync(files[2]!).size;
    const read = await collectMainLoopFeed(files, "k7", { byteBudget: budget });
    expect(read.available).toBe(true);
    expect(read.filesRead).toBe(1);
    expect(read.truncation).toEqual({ byBytes: true });
    // The third file FITS in what is left, and is still not read.
    expect(read.steps.map((s) => s.text)).toEqual(["first file"]);
    expect(read.result).toBe("first file");
  });

});

describe("drainAtMost", () => {
  // The drain runs before a 411/413 is returned, so that the bytes a rejected
  // request already put on a keep-alive connection don't get parsed as the next
  // request. Both of its bounds matter, and only one of them is about size.
  const reqWith = (body: BodyInit) =>
    new Request("http://x/", {
      method: "POST",
      body,
      // @ts-expect-error — Bun/undici requires this for a streaming body.
      duplex: "half",
    });

  test("an oversized body stops at the byte bound", async () => {
    expect(await drainAtMost(reqWith("x".repeat(9000)), 1024)).toEqual({ drained: false });
  });

});

describe("POST /api/heartbeat + GET /api/live", () => {
  // The LIVE layer runs on its own server instance so the heartbeat store is
  // isolated from every other suite (and `heartbeatPath: null` keeps it off the
  // repo's real data/ dir), with hostAliases wired the way the mini's config is.
  let live: RunningServer;
  let lbase: string;

  beforeAll(async () => {
    live = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "no-ratelimits"),
      heartbeatPath: null,
      hostAliases: { "example-laptop": "macpro", "example-mini": "mini" },
      // One host has a ttyd and the other does not — both halves of the attach
      // link's "no base, no link" rule, in one payload.
      liveAttach: { mini: "http://example-mini:7681" },
    });
    lbase = `http://127.0.0.1:${live.port}`;
  });

  afterAll(() => live.stop());

  const beat = (body: unknown, init: RequestInit = {}) =>
    fetch(lbase + "/api/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...init,
    });

  const hbBody = (over: Record<string, unknown> = {}) => ({
    host: "example-laptop",
    sessionId: "s1",
    cwd: "/Users/rune/source/private/torrent-manager",
    model: "Fable 5",
    contextPct: 26.5,
    contextTokens: 52_000,
    sessionCostUSD: 1.23,
    sessionDurationMs: 98_765,
    sessionName: "seed the torrent manager",
    capturedAt: new Date().toISOString(),
    ...over,
  });

  test("accepts a well-formed beat and resolves the raw hostname to a host label", async () => {
    const res = await beat(hbBody());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.host).toBe("macpro"); // example-laptop -> macpro, via hostAliases
    expect(body.via).toBe("alias");
    expect(body.outcome).toBe("accepted");
  });

  test("rejects a malformed body with 400, never a 500", async () => {
    expect((await beat("not json at all")).status).toBe(400);
    expect((await beat({ sessionId: "s1" })).status).toBe(400); // no host
    expect((await beat({ host: "example-mini" })).status).toBe(400); // no session
    expect((await beat({ ...hbBody(), sessionId: "../../etc/passwd" })).status).toBe(400);
    expect((await beat([hbBody()])).status).toBe(400);
  });

  test("rejects an oversized body on Content-Length, before reading it", async () => {
    // >4 KB is refused outright even though it is valid JSON with a valid shape.
    const fat = await beat(hbBody({ cwd: "/x".repeat(4096) }));
    expect(fat.status).toBe(413);
    // ...and the connection survives it: the next beat behind a rejected one
    // must not inherit its unread bytes.
    expect((await beat(hbBody())).status).toBe(200);
  });

  test("rejects a body with no Content-Length at all", async () => {
    // Chunked (no Content-Length) is the hole a post-read size check leaves
    // open: without this branch an unbounded streamed body would be buffered in
    // full just to discover how big it was. Its own test because a streaming
    // request poisons connection reuse for whatever follows it in the same test.
    const chunked = await fetch(lbase + "/api/heartbeat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(JSON.stringify(hbBody())));
          c.close();
        },
      }),
      // @ts-expect-error — Bun/undici requires this for a streaming body.
      duplex: "half",
    });
    expect(chunked.status).toBe(411);
    expect((await beat(hbBody())).status).toBe(200);
  });

  // THE ONE READ ROUTE HEAD MUST NOT REACH. Every other read route answers HEAD
  // by running its GET handler and dropping the body, which is what the if-chain
  // did and what RFC 9110 wants. `/api/live` is different because its handler is
  // not pure: the poll folds derived live state through `applyDerived` (which
  // writes back via `heartbeats.setDerived`) and can fire a push notification.
  // A `curl -I` or an uptime monitor must not drive session state or ring a
  // phone, so the entry opts out with `headOk: false` — and, since it does not
  // serve HEAD, its `Allow` must not claim it.
  test("HEAD is refused on /api/live — 405, and Allow does not claim HEAD", async () => {
    const r = await fetch(lbase + "/api/live", { method: "HEAD" });
    expect(r.status).toBe(405);
    expect(r.headers.get("allow")).toBe("GET");
    // The route itself still works — the opt-out is HEAD-only.
    expect((await fetch(lbase + "/api/live")).status).toBe(200);
  });

  test("/api/live groups by resolved host and attributes project/title from the DB", async () => {
    // Second host, and a session with NO rows in the DB (brand new).
    expect((await beat(hbBody({ host: "example-mini", sessionId: "s2" }))).status).toBe(200);
    expect(
      (
        await beat(
          hbBody({
            host: "example-mini",
            sessionId: "brand-new-session",
            sessionName: null,
            cwd: "/Users/rune/source/private/never-ingested/",
          }),
        )
      ).status,
    ).toBe(200);

    const res = await fetch(lbase + "/api/live");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.generatedAt).toBe("string");
    expect(body.staleAfterSeconds).toBe(15 * 60);
    expect(body.unaliasedHosts).toEqual([]);
    expect(body.hosts.map((h: any) => h.host)).toEqual(["macpro", "mini"]);

    const macpro = body.hosts.find((h: any) => h.host === "macpro");
    expect(macpro.sessions.length).toBe(1);
    const s = macpro.sessions[0];
    expect(s.sessionId).toBe("s1");
    // Project comes from the session's OWN rows (already normalized), not from
    // re-resolving the heartbeat's cwd.
    expect(s.project).toBe("/Users/rune/source/private/torrent-manager");
    expect(s.projectPending).toBe(false);
    // Title precedence: the blob's live session_name beats anything in the DB.
    expect(s.title).toBe("seed the torrent manager");
    expect(s.model).toBe("Fable 5");
    expect(s.contextPct).toBeCloseTo(26.5, 6);
    expect(s.sessionCostUSD).toBeCloseTo(1.23, 6);
    expect(typeof s.lastHeartbeatIso).toBe("string");
    expect(s.lastHeartbeatAgeSeconds).toBeLessThan(30);
    // One beat, no counter movement to observe yet, and the fixture rows behind
    // this session are months old: nothing says "working", so it reads idle.
    expect(s.state).toBe("idle");
    expect(typeof s.stateSinceIso).toBe("string");
    expect(s.lastAdvancedAtMs).toBeNull();

    const mini = body.hosts.find((h: any) => h.host === "mini");
    expect(mini.sessions.map((x: any) => x.sessionId).sort()).toEqual([
      "brand-new-session",
      "s2",
    ]);
    // A session with no rows yet falls back to a display-only cwd basename.
    const fresh = mini.sessions.find((x: any) => x.sessionId === "brand-new-session");
    expect(fresh.project).toBe("never-ingested");
    expect(fresh.projectPending).toBe(true);
    expect(fresh.title).toBe("never-ingested");
  });

  test("/api/live: a folder-named session_name falls through to the stored DISPLAY name", async () => {
    // The beat carries the raw launch name — here the project's folder name —
    // and the store has a prompt title plus a descriptive `/rename` name.
    const seed = (id: string) =>
      store.upsert({
        dedupKey: `${id}-row req`,
        requestId: "req",
        messageId: `${id}-row`,
        timestamp: "2026-07-20T10:00:00.000Z",
        model: "claude-opus-4-8",
        project: "/Users/rune/source/private/torrent-manager",
        sessionId: id,
        sourceFile: "/nowhere.jsonl",
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        agentId: null,
      });
    seed("live-folder");
    store.upsertSessionMeta({ sessionId: "live-folder", title: "the raw prompt title", createdAt: "t" });
    store.upsertCustomTitle("live-folder", "the-stored-name");
    seed("live-named");
    expect(
      (await beat(hbBody({ sessionId: "live-folder", sessionName: "torrent-manager" }))).status,
    ).toBe(200);
    expect(
      (await beat(hbBody({ sessionId: "live-named", sessionName: "a-live-rename" }))).status,
    ).toBe(200);
    const body = await (await fetch(lbase + "/api/live")).json();
    const sessions = body.hosts.flatMap((h: any) => h.sessions);
    expect(sessions.find((s: any) => s.sessionId === "live-folder").title).toBe("the-stored-name");
    // A descriptive live name still beats the store: it shows before any ingest.
    expect(sessions.find((s: any) => s.sessionId === "live-named").title).toBe("a-live-rename");
  });

  test("/api/live serves zmxSession per session and attachBase per host", async () => {
    // The two halves of the attach link, from the two places they come from:
    // the beat (the zmx name) and the config (the host's ttyd).
    expect(
      (await beat(hbBody({ sessionId: "zmx-ok", zmxSession: "supa-1a2b3c4d" }))).status,
    ).toBe(200);
    // A malformed name is DROPPED and the beat is still accepted — the row
    // renders normally, it just has no link (see ZMX_SESSION_RE).
    expect(
      (await beat(hbBody({ sessionId: "zmx-bad", zmxSession: "supa 1a2b'\"><script>" })))
        .status,
    ).toBe(200);

    const body = await (await fetch(lbase + "/api/live")).json();
    const sessions = body.hosts.flatMap((h: any) => h.sessions);
    expect(sessions.find((s: any) => s.sessionId === "zmx-ok").zmxSession).toBe(
      "supa-1a2b3c4d",
    );
    expect(sessions.find((s: any) => s.sessionId === "zmx-bad").zmxSession).toBeNull();
    expect(sessions.find((s: any) => s.sessionId === "s1").zmxSession).toBeNull();

    expect(body.hosts.find((h: any) => h.host === "mini").attachBase).toBe(
      "http://example-mini:7681",
    );
    // A host the config says nothing about offers no link, however many of its
    // sessions are under zmx.
    expect(body.hosts.find((h: any) => h.host === "macpro").attachBase).toBeNull();
  });

  test("/api/live carries state, stateSinceIso and burnPerHour", async () => {
    // A session whose transcript grew a moment ago: the DB signal alone is
    // enough to read `working` even though the store has only ever seen one
    // beat from it (no counter movement to observe yet) — this is the long-Bash
    // case, where the status line's counters are frozen and the rows are not.
    const nowMs = Date.now();
    const lrow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
      dedupKey: `${over.messageId} req`,
      requestId: "req",
      timestamp: new Date(nowMs).toISOString(),
      model: "claude-opus-4-8",
      project: "/Users/rune/source/private/torrent-manager",
      sessionId: "live-busy",
      sourceFile: "/nowhere.jsonl",
      input: 1000,
      output: 500,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: null,
      ...over,
    });
    // Old enough for a full 15-minute burn slice, plus spend inside it. The
    // slice is SHIFTED BACK by the host's signal lag (these servers run with no
    // ingest roots, so every host gets the conservative remote allowance), so
    // the spend has to sit further back than the lag to be counted.
    store.upsert(lrow({ messageId: "lb-old", timestamp: new Date(nowMs - 30 * 60_000).toISOString() }));
    store.upsert(lrow({ messageId: "lb-mid", timestamp: new Date(nowMs - 5 * 60_000).toISOString() }));
    store.upsert(lrow({ messageId: "lb-new", timestamp: new Date(nowMs - 30_000).toISOString() }));
    expect((await beat(hbBody({ sessionId: "live-busy" }))).status).toBe(200);

    const body = await (await fetch(lbase + "/api/live")).json();
    const s = body.hosts
      .flatMap((h: any) => h.sessions)
      .find((x: any) => x.sessionId === "live-busy");
    expect(s.state).toBe("working");
    // The state's start instant is what the panel's "working 4m" counts from.
    expect(Date.parse(s.stateSinceIso)).toBeGreaterThan(nowMs - 5_000);
    // $/h over the clamped 15-minute slice: real spend, real rate.
    expect(s.burnPerHour).toBeGreaterThan(0);

    // A session too young for a full slice renders no rate at all rather than
    // a spend diluted over a window it did not live through.
    expect(
      (
        await beat(
          hbBody({ sessionId: "live-newborn", sessionDurationMs: 60_000, host: "example-mini" }),
        )
      ).status,
    ).toBe(200);
    const body2 = await (await fetch(lbase + "/api/live")).json();
    const fresh = body2.hosts
      .flatMap((h: any) => h.sessions)
      .find((x: any) => x.sessionId === "live-newborn");
    expect(fresh.burnPerHour).toBeNull();

    // Every host group states how late its DB-derived figures are. These test
    // servers run with no ingest roots, so no host is known to be local and
    // they all get the (conservative) remote allowance — and are labelled as
    // synced, which is what drives the panel's freshness caveat.
    for (const h of body2.hosts) {
      expect(h.signalLagSeconds).toBeGreaterThan(0);
      expect(h.synced).toBe(true);
    }
  });

  test("a session with NO ingested rows reports no burn rate, not $0.00/h", async () => {
    // The blob's own `total_duration_ms` clears the 15-minute floor on its own,
    // so an hour-old session whose transcript hasn't been ingested yet used to
    // divide zero spend by a full window and render a confident "$0.00/h" —
    // which the panel then multiplied into "0.0% by reset".
    expect(
      (
        await beat(
          hbBody({
            sessionId: "live-uningested",
            sessionDurationMs: 60 * 60_000,
            host: "example-mini",
          }),
        )
      ).status,
    ).toBe(200);
    const body = await (await fetch(lbase + "/api/live")).json();
    const s = body.hosts
      .flatMap((h: any) => h.sessions)
      .find((x: any) => x.sessionId === "live-uningested");
    expect(s.burnPerHour).toBeNull();
  });

  test("the burn slice is shifted back by the host's signal lag", async () => {
    // A synced host's last ~2.5 minutes are structurally absent from this DB
    // (rsync + ingest), so measuring [now-15min, now) divides 12.5 minutes of
    // ingested spend by a 15-minute denominator. Here ALL of this session's
    // spend sits inside that un-ingestable tail, so the (complete) shifted
    // window is genuinely empty and the rate is a measured 0 — not a number
    // inflated by pretending the tail was observed.
    const nowMs = Date.now();
    const row = (messageId: string, ago: number): UsageRow => ({
      dedupKey: `${messageId} req`,
      requestId: "req",
      messageId,
      timestamp: new Date(nowMs - ago).toISOString(),
      model: "claude-opus-4-8",
      project: "/Users/rune/source/private/torrent-manager",
      sessionId: "live-lagged",
      sourceFile: "/nowhere.jsonl",
      input: 1000,
      output: 500,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: null,
    });
    store.upsert(row("lag-anchor", 40 * 60_000));
    store.upsert(row("lag-tail", 20_000));
    expect((await beat(hbBody({ sessionId: "live-lagged" }))).status).toBe(200);
    const body = await (await fetch(lbase + "/api/live")).json();
    const s = body.hosts
      .flatMap((h: any) => h.sessions)
      .find((x: any) => x.sessionId === "live-lagged");
    // The anchor is far outside the slice and the tail is inside the lag, so
    // the measured window holds nothing.
    expect(s.burnPerHour).toBe(0);
  });

  test("/api/live carries running + just-finished agents, and a running one reads working", async () => {
    const nowMs = Date.now();
    const arow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
      dedupKey: `${over.messageId} req`,
      requestId: "req",
      timestamp: new Date(nowMs).toISOString(),
      model: "claude-opus-4-8",
      project: "/Users/rune/source/private/torrent-manager",
      sessionId: "live-delegating",
      sourceFile: "/nowhere/agent.jsonl",
      input: 1000,
      output: 500,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: null,
      ...over,
    });
    // A session whose MAIN loop wrote nothing recent — its only fresh rows are a
    // subagent's. Its counters never move (one beat, nothing to compare), and
    // without the running-agent signal it would read idle while working.
    store.upsert(
      arow({
        messageId: "del-main",
        agentId: null,
        timestamp: new Date(nowMs - 6 * 60 * 60_000).toISOString(),
      }),
    );
    store.upsert(arow({ messageId: "del-run", agentId: "ag-run" }));
    store.upsertAgentType({ agentId: "ag-run", agentType: "code-reviewer" });
    // The async LAUNCH half — present for a running agent, which is exactly why
    // it cannot be the finished signal.
    store.upsertLink({
      toolUseId: "tu-run",
      agentType: "code-reviewer",
      agentId: "ag-run",
      // The launch label (live-nesting PR 5). Asserted on the WIRE below because
      // this is the one site the compiler cannot check: the payload literal
      // lands in `Record<string, unknown>[]`, so a forgotten field there is
      // silently `undefined` rather than a type error.
      description: "review:correctness",
    });
    // ...plus one that returned a moment ago: still shown, briefly.
    store.upsert(
      arow({
        messageId: "del-done",
        agentId: "ag-done",
        timestamp: new Date(nowMs - 30_000).toISOString(),
      }),
    );
    store.upsertAgentType({
      agentId: "ag-done",
      agentType: "Explore",
      finishedAt: new Date(nowMs - 29_000).toISOString(),
    });
    store.upsertLink({ toolUseId: "tu-done", agentType: "Explore", agentId: "ag-done" });
    // ...and one that last wrote days ago: never in the payload at all, so it
    // can neither render nor keep a ghost session out of the idle fold.
    store.upsert(
      arow({
        messageId: "del-ghost",
        agentId: "ag-ghost",
        timestamp: new Date(nowMs - 3 * 86_400_000).toISOString(),
      }),
    );
    store.upsertAgentType({
      agentId: "ag-ghost",
      agentType: "stale-agent",
      finishedAt: new Date(nowMs - 3 * 86_400_000 + 1_000).toISOString(),
    });

    expect((await beat(hbBody({ sessionId: "live-delegating" }))).status).toBe(200);
    const body = await (await fetch(lbase + "/api/live")).json();
    const s = body.hosts
      .flatMap((h: any) => h.sessions)
      .find((x: any) => x.sessionId === "live-delegating");

    const byId = new Map(s.agents.map((a: any) => [a.agentId, a]));
    expect([...byId.keys()].sort()).toEqual(["ag-done", "ag-run"]);
    const run: any = byId.get("ag-run");
    expect(run.agentType).toBe("code-reviewer");
    expect(run.state).toBe("running");
    expect(run.model).toBe("claude-opus-4-8");
    expect(run.tokens).toBe(1500);
    expect(run.costUSD).toBeGreaterThan(0);
    expect(typeof run.startedAt).toBe("string");
    // The launch label rides the payload; an agent whose link carried none is
    // an explicit null, never a missing key or an empty string.
    expect(run.description).toBe("review:correctness");
    expect((byId.get("ag-done") as any).description).toBeNull();
    expect((byId.get("ag-done") as any).state).toBe("just-finished");
    // The point of the whole signal: flat counters, a stale main transcript, and
    // the session still reads working because a subagent is running.
    expect(s.state).toBe("working");
    expect(s.lastAdvancedAtMs).toBeNull();
  });

  test("/api/live carries `said` — the main loop's own last line, sanitized", async () => {
    const nowMs = Date.now();
    const arow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
      dedupKey: `${over.messageId} req`,
      requestId: "req",
      timestamp: new Date(nowMs).toISOString(),
      model: "claude-opus-4-8",
      project: "/Users/rune/source/private/torrent-manager",
      sessionId: "said-yes",
      sourceFile: "/nowhere/agent.jsonl",
      input: 1000,
      output: 500,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: null,
      ...over,
    });
    const prose = (sessionId: string, uuid: string, text: string, tsMs = nowMs - 20_000) => {
      store.upsertText({
        sessionId,
        uuid,
        kind: "assistant" as const,
        project: "/Users/rune/source/private/torrent-manager",
        host: "test-host",
        timestamp: new Date(tsMs).toISOString(),
        text,
      });
      return new Date(tsMs).toISOString();
    };

    // Six delegating sessions — each has a RUNNING agent, so each draws a
    // `main loop` row and is therefore in the query set. The folded-WITH-agents
    // case is not covered because it is unreachable through this route: folding
    // needs 30 min of quiet (`IDLE_FOLD_MS`) and an agent needs activity inside
    // `agentWindowMs` (~5.5 min), so the `folded ||` half of the emission gate
    // is defensive rather than load-bearing (see the gate's own comment).
    for (const sid of [
      "said-yes",
      "said-dirty",
      "said-long",
      "said-blank",
      "said-none",
      "said-nots",
    ]) {
      store.upsert(arow({ messageId: `${sid}-run`, sessionId: sid, agentId: `ag-${sid}` }));
      store.upsertAgentType({ agentId: `ag-${sid}`, agentType: "opus-finder" });
      expect((await beat(hbBody({ sessionId: sid }))).status).toBe(200);
    }
    // ...and one with NO agents at all, which has prose and must still send null.
    store.upsert(arow({ messageId: "said-solo-main", sessionId: "said-solo", agentId: null }));
    expect((await beat(hbBody({ sessionId: "said-solo" }))).status).toBe(200);

    // The newest assistant line wins; the older one is not the narration.
    prose("said-yes", "p-old", "An older thing I said.", nowMs - 60 * 60_000);
    const atIso = prose("said-yes", "p-new", "Rebuilt the index and re-ran the suite.");
    // Control characters and BIDI overrides are STRIPPED, not escaped: a text
    // node covers HTML, and neither of these has a rendering that is honest on
    // a row. Horizontal whitespace still collapses in the same pass and the
    // leading tab survives as the one space of INDENT it was; the newlines do not
    // collapse at all, which is what the prose payload changed.
    prose("said-dirty", "p-dirty", "Line one.\n\n\tLine two ‮reversed‬  after.");
    // The cap is 240 with the ellipsis INSIDE it, so a cut line is never longer
    // than the contract and never reads as a whole one.
    // SIZED OFF THE CAP, not off a number that was once bigger than it: this was
    // `repeat(900)` against a 240 cap and stopped testing truncation entirely
    // when PR 4 raised the cap to 1000.
    prose("said-long", "p-long", "x".repeat(SENTENCE_MAX_CHARS * 2));
    // Prose that sanitizes to NOTHING is the same null as no prose at all —
    // both mean "nothing was said", and the panel falls to the tool tail.
    prose("said-blank", "p-blank", "  \n\t‪  ");
    const soloIso = prose("said-solo", "p-solo", "This session has no subagents.");
    // `atIso` is the one field on the wire with no ingress validation: the
    // column is NOT NULL but ingest copies the JSONL stamp verbatim and
    // defaults it to "" (`parse.ts`). Unparseable drops the WHOLE field — a
    // consumer doing `Date.parse(said.atIso)` must never be handed a NaN.
    store.upsertText({
      sessionId: "said-nots",
      uuid: "p-nots",
      kind: "assistant" as const,
      project: "/Users/rune/source/private/torrent-manager",
      host: "test-host",
      timestamp: "",
      text: "Said at no time at all.",
    });

    const body = await (await fetch(lbase + "/api/live")).json();
    const byId = new Map<string, any>(
      body.hosts.flatMap((h: any) => h.sessions).map((s: any) => [s.sessionId, s]),
    );

    // THE DOCUMENTED SHAPE, in full, on a row that was not cut: four fields, and
    // `skipped` is `[]` since live-uniform PR 4 made the leading-fence skip live
    // — "the skip ran and found nothing to drop", which is deliberately a
    // different answer from the `null` this field shipped as for one PR ("the
    // skip did not run"). No row this server serves says `null` any more.
    expect(byId.get("said-yes").said).toEqual({
      text: "Rebuilt the index and re-ran the suite.",
      atIso,
      skipped: [],
      truncated: false,
    });
    // THE NEWLINE REACHES THE CLIENT. Before the prose payload this read
    // "Line one. Line two reversed after." — the server flattened it, so no
    // renderer could ever have drawn the structure. The BIDI override and the
    // double space are still gone; the leading TAB is now two spaces rather than
    // one, because the fix round took tab out of the control class — it is
    // indentation on a line, and collapsing it broke this sanitizer's own
    // "leading indentation is kept" promise for tab-indented prose.
    expect(byId.get("said-dirty").said.text).toBe("Line one.\n\n  Line two reversed after.");
    const long = byId.get("said-long").said;
    expect(long.text.length).toBe(SENTENCE_MAX_CHARS);
    expect(long.text.endsWith("…")).toBe(true);
    expect(long.truncated).toBe(true);
    expect(long.skipped).toEqual([]);
    // Explicit null, never a missing key or an empty string: a client reading
    // `said?.text` and one reading `said === null` must agree.
    expect(byId.get("said-blank").said).toBeNull();
    expect(byId.get("said-none").said).toBeNull();
    expect(byId.get("said-nots").said).toBeNull();
    expect(JSON.stringify(body)).not.toContain("Said at no time at all.");
    // THE GATE THAT LIFTED (live-row v3 PR 4). This session has prose in the DB
    // and NO subagents, and until PR 4 it was served `said: null` by two
    // independent gates — the batch's "delegating sessions only" filter and the
    // emission gate below it — because a block with no agents drew no `main
    // loop` row to put a sentence on. It has a sentence line of its own now, so
    // both gates went, in the merge that also renders it.
    expect(byId.get("said-solo").agents).toEqual([]);
    expect(byId.get("said-solo").said).toEqual({
      text: "This session has no subagents.",
      atIso: soloIso,
      skipped: [],
      truncated: false,
    });
    // The honesty counter rides the same gate: meaningless without a sentence
    // to count from, so every null `said` above carries a null `toolsSince`.
    // (Its own cases are the next test.)
    for (const sid of ["said-blank", "said-none", "said-nots"]) {
      expect(byId.get(sid).toolsSince).toBeNull();
    }
    // `said-yes` HAS a sentence and still reads null, which is the conservative
    // guard and not a bug: these records were created milliseconds ago, so
    // their rings have observed nothing, and a sentence from 20 s before that
    // birth is exactly the one a zero would misreport as idle-blocked.
    expect(byId.get("said-yes").toolsSince).toBeNull();
  });

  test("/api/live carries each SUBAGENT's own sentence, read off its own transcript", async () => {
    // LIVE-ROW V3 PR 4 wires `AgentProseReader` into the poll. This is the one
    // narration on the panel that cannot come from the database: `message_text`
    // holds MAIN-LOOP prose only (`messageTextsFromEntry` drops sidechain
    // entries by contract), so a subagent's own words exist nowhere but the
    // `agent-<id>.jsonl` the CLI is appending to.
    //
    // WHAT THIS PINS is the wiring and the two rules that make it safe to serve:
    // the file comes from `liveAgentFiles` and nowhere else, and a line that is
    // not `isSidechain` is not this agent's. Between them they are why the
    // parent's prose can never land on a child row — campaign acceptance #4.
    const sid = "agent-say";
    const nowMs = Date.now();
    // NOT NAMED "agent-…": `liveAgentFiles` matches `source_file LIKE
    // '%/agent-%.jsonl'`, so a temp DIRECTORY starting with "agent-" makes every
    // file under it look like an agent transcript — including the one this test
    // needs to be unresolvable.
    const tdir = mkdtempSync(join(tmpdir(), "sayfixture-"));
    try {
      const write = (file: string, lines: unknown[]) =>
        writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
      const line = (over: Record<string, unknown>) => ({
        type: "assistant",
        sessionId: sid,
        isSidechain: true,
        timestamp: new Date(nowMs - 30_000).toISOString(),
        message: { role: "assistant", content: [{ type: "text", text: "unset" }] },
        ...over,
      });
      const said = (text: string, over: Record<string, unknown> = {}) =>
        line({ message: { role: "assistant", content: [{ type: "text", text }] }, ...over });

      // AGENT ONE — an ordinary agent transcript: the newest prose line wins.
      const f1 = join(tdir, "agent-aa11.jsonl");
      write(f1, [
        said("An older thought.", { timestamp: new Date(nowMs - 300_000).toISOString() }),
        said("Reading livestate.ts before I judge the guard."),
      ]);
      // AGENT TWO — a file whose only assistant line is NOT a sidechain entry,
      // i.e. the main loop's. It must be refused: printing it here is the
      // misattribution the whole mechanism exists to prevent.
      const f2 = join(tdir, "agent-bb22.jsonl");
      write(f2, [said("THE PARENT LOOP SPEAKING.", { isSidechain: false })]);
      // AGENT THREE — no `agent-*.jsonl` at all in its rows, so `liveAgentFiles`
      // returns nothing for it and it is never even a read target.
      const f3 = join(tdir, "plain.jsonl");
      write(f3, [said("Should never be reachable.")]);

      const arow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
        dedupKey: `${over.messageId} req`,
        requestId: "req",
        timestamp: new Date(nowMs).toISOString(),
        model: "claude-opus-4-8",
        project: "/Users/rune/source/private/torrent-manager",
        sessionId: sid,
        sourceFile: f1,
        input: 1000,
        output: 500,
        cacheRead: 0,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        agentId: null,
        ...over,
      });
      store.upsert(arow({ messageId: `${sid}-main`, sourceFile: join(tdir, "main.jsonl") }));
      for (const [agentId, file] of [
        ["aa11aa11aa11aa11a", f1],
        ["bb22bb22bb22bb22b", f2],
        ["cc33cc33cc33cc33c", f3],
      ] as const) {
        store.upsert(arow({ messageId: `${sid}-${agentId}`, agentId, sourceFile: file }));
        store.upsertAgentType({ agentId, agentType: "opus-finder" });
      }
      expect((await beat(hbBody({ sessionId: sid }))).status).toBe(200);

      const body = await (await fetch(lbase + "/api/live")).json();
      const row = body.hosts
        .flatMap((h: any) => h.sessions)
        .find((x: any) => x.sessionId === sid);
      const byAgent = new Map<string, any>(row.agents.map((a: any) => [a.agentId, a]));
      expect(byAgent.get("aa11aa11aa11aa11a").said.text).toBe(
        "Reading livestate.ts before I judge the guard.",
      );
      // The stamp rides beside the text, exactly as the loop's `said` does — it
      // is the tooltip's clock and the anchor the per-agent ring is counted
      // against, and it is guaranteed `Date.parse`-able.
      expect(
        Number.isFinite(Date.parse(byAgent.get("aa11aa11aa11aa11a").said.atIso)),
      ).toBe(true);
      // NULL, not the parent's line and not a blank: the row keeps its count and
      // draws no sentence.
      expect(byAgent.get("bb22bb22bb22bb22b").said).toBeNull();
      expect(byAgent.get("cc33cc33cc33cc33c").said).toBeNull();
      // ...and neither refused string reaches the wire at all.
      const wire = JSON.stringify(body);
      expect(wire).not.toContain("THE PARENT LOOP SPEAKING.");
      expect(wire).not.toContain("Should never be reachable.");
      // No sentence means no count to hang on one — the same pairing the loop's
      // `said`/`toolsSince` have.
      expect(byAgent.get("bb22bb22bb22bb22b").toolsSince).toBeNull();
      // A warm agent's `toolsSince` is null here for the conservative reason its
      // sibling field is: this record was created milliseconds ago, so its ring
      // has observed nothing and a sentence from before that birth is exactly
      // the one a zero would misreport. `agentToolsSinceAnchor`'s own cases are
      // in test/livestate.test.ts.
      expect(byAgent.get("aa11aa11aa11aa11a").toolsSince).toBeNull();
    } finally {
      rmSync(tdir, { recursive: true, force: true });
    }
  });

  test("`said` is MEMOIZED per session, and the memo is keyed on the activity span", async () => {
    // THE MITIGATION FOR THE GATE LIFT (live-row v3 PR 4). Widening `said` from
    // "delegating sessions" to "every live session" multiplies a ~1 ms grouped
    // MAX over `message_text` by the row count, every 10 s, per open browser. So
    // the answer is memoized per session and only the sessions whose key MOVED
    // go into the batch's id list.
    //
    // THE KEY IS `sessionActivitySpans`' `lastIso` — MAX(timestamp) over
    // `messages` — and NOT the payload's `lastActiveAtMs`, whose clock FREEZES
    // outside WORKING_WINDOW_MS: keyed on that, an idle row would be served its
    // sentence from the memo forever, which is precisely the row this design
    // keeps sentences on. What this test pins is both halves: an unchanged key
    // does not re-read, and a moved key does.
    const sid = "memo-say";
    const nowMs = Date.now();
    const mrow = (messageId: string, tsMs: number): UsageRow => ({
      dedupKey: `${messageId} req`,
      requestId: "req",
      timestamp: new Date(tsMs).toISOString(),
      model: "claude-opus-4-8",
      project: "/Users/rune/source/private/torrent-manager",
      sessionId: sid,
      sourceFile: "/nowhere/main.jsonl",
      input: 1000,
      output: 500,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: null,
      messageId,
    });
    const say = (uuid: string, text: string, tsMs: number) =>
      store.upsertText({
        sessionId: sid,
        uuid,
        kind: "assistant" as const,
        project: "/Users/rune/source/private/torrent-manager",
        host: "test-host",
        timestamp: new Date(tsMs).toISOString(),
        text,
      });
    const sentence = async () => {
      const body = await (await fetch(lbase + "/api/live")).json();
      return body.hosts
        .flatMap((h: any) => h.sessions)
        .find((x: any) => x.sessionId === sid).said;
    };

    store.upsert(mrow(`${sid}-1`, nowMs));
    say("memo-p1", "The first thing it said.", nowMs);
    expect((await beat(hbBody({ sessionId: sid }))).status).toBe(200);
    expect((await sentence()).text).toBe("The first thing it said.");

    // THE ACCEPTED GAP, asserted rather than left implicit: a new sentence with
    // NO usage-bearing row behind it — a synthetic or interrupt assistant line —
    // does not move the key, so the memo keeps serving the old one until the
    // next ordinary row lands. Measured on the production DB, 0.09% of sessions
    // disagree this way; it is bounded by the next usage row and it is the price
    // of not re-running the query for every live session on every poll.
    say("memo-p2", "A synthetic line with no usage row.", nowMs + 1_000);
    expect((await sentence()).text).toBe("The first thing it said.");

    // ...and the moment a usage-bearing row moves `MAX(timestamp)`, the memo
    // refreshes and the newest sentence is served — including the one it was
    // holding back.
    store.upsert(mrow(`${sid}-2`, nowMs + 2_000));
    expect((await sentence()).text).toBe("A synthetic line with no usage row.");
  });

  test("/api/live carries `toolsThisTurn` for EVERY live session, with no prose join", async () => {
    // The field the tool tail draws instead of a shell command, and the two
    // properties that distinguish it from `toolsSince` beside it:
    //
    //  1. NO GATE. `said`/`toolsSince` are held to sessions with subagents —
    //     they cost a grouped MAX over `message_text` per poll. This one reads a
    //     memory ring against a memory stamp, so a plain solo session (the one
    //     from the screenshot that started this) gets a count where it gets no
    //     sentence at all.
    //  2. ANCHORED TO `stateSinceIso`, not to a transcript row. The row shows
    //     `working 4m` off the same instant, so the two are one statement and a
    //     drift between them is a bug this asserts against directly.
    const lonely = "turn-solo";
    const ev = (body: Record<string, unknown>) =>
      fetch(lbase + "/api/event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: "example-laptop",
          sessionId: lonely,
          cwd: "/Users/rune/source/private/torrent-manager",
          entrypoint: "cli",
          ...body,
        }),
      });

    // THE PROMPT THAT CREATES THE RECORD, which is the case the skew argument
    // turns on: this event both starts the ring and sets the anchor, so
    // `anchorMs === proseRingSinceMs` exactly. Under the cross-clock allowance
    // the count would be null here and stay null for the whole turn — every
    // session's first turn, drawing no count on the one row that motivated the
    // field. Same-clock anchors take no allowance, and this asserts it.
    const opened = Date.now();
    expect((await ev({ event: "UserPromptSubmit", capturedAt: opened })).status).toBe(200);
    for (let i = 0; i < 4; i++) {
      expect(
        (
          await ev({
            event: "PreToolUse",
            toolName: "Bash",
            toolUseId: `tu-solo-${i}`,
            capturedAt: opened + 10_000 + i * 1_000,
          })
        ).status,
      ).toBe(200);
    }

    const body = await (await fetch(lbase + "/api/live")).json();
    const row = body.hosts
      .flatMap((h: any) => h.sessions)
      .find((s: any) => s.sessionId === lonely);
    expect(row).toBeTruthy();
    // No subagents, so no sentence — and a count regardless. This pair IS the
    // feature: the row has something to say about its own busy-ness without the
    // database being asked anything.
    expect(row.said ?? null).toBeNull();
    expect(row.toolsSince).toBeNull();
    expect(row.toolsThisTurn).toBe(4);
    // NOT compared against `stateSinceIso` — the trap the first version of this
    // test fell into. That stamp is the SERVER's receive clock and `opened` is
    // this process's, so an equality between them passes only when the POST
    // round-trips inside a millisecond (measured: 5/5 failures in isolation,
    // 1-11 ms out; it passed only in the warm full-file run, which is exactly
    // the profile of a rare CI flake). The count's anchor is `turnStartMs`,
    // which is the SENDER's clock and is not on the payload at all — so what
    // this asserts is the count, and that the row's own age is merely SANE.
    expect(Date.parse(row.stateSinceIso)).toBeGreaterThanOrEqual(opened);
    expect(Date.parse(row.stateSinceIso)).toBeLessThan(opened + 60_000);

    // A tool call landing AFTER the fold is counted on the next poll, and the
    // anchor does not move: same turn, one more call.
    expect(
      (
        await ev({
          event: "PreToolUse",
          toolName: "Read",
          toolUseId: "tu-solo-4",
          capturedAt: opened + 20_000,
        })
      ).status,
    ).toBe(200);
    const again = await (await fetch(lbase + "/api/live")).json();
    const rowAgain = again.hosts
      .flatMap((h: any) => h.sessions)
      .find((s: any) => s.sessionId === lonely);
    expect(rowAgain.toolsThisTurn).toBe(5);

    // A PERMISSION PROMPT MUST NOT RE-ANCHOR THE TURN, and this is the case
    // that sent the first version of this feature back. It anchored to
    // `sinceMs`, a STATE-transition stamp — so `needs-attention` re-dated the
    // anchor past every ring entry and every blocked row read `0 tools` by
    // construction, on precisely the rows a reader is looking at to decide
    // whether to go and approve something.
    expect(
      (
        await fetch(lbase + "/api/attention", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            host: "example-laptop",
            sessionId: lonely,
            message: "Claude needs your permission to use Bash",
          }),
        })
      ).status,
    ).toBe(200);
    const blocked = (await (await fetch(lbase + "/api/live")).json()).hosts
      .flatMap((h: any) => h.sessions)
      .find((s: any) => s.sessionId === lonely);
    expect(blocked.state).toBe("needs-attention");
    expect(blocked.toolsThisTurn).toBe(5);
  });

  test("/api/live carries each agent's OWN tool tail, aged out on read", async () => {
    // The payload literal lands in a `Record<string, unknown>[]`, so nothing
    // type-checks these two fields — this test is the only thing that does.
    const nowMs = Date.now();
    const AG = "a1234567890abcdef"; // `a` + 16 hex: the only shape admitted
    const QUIET = "a00000000000000ff";
    const trow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
      dedupKey: `${over.messageId} req`,
      requestId: "req",
      timestamp: new Date(nowMs).toISOString(),
      model: "claude-opus-4-8",
      project: "/Users/rune/source/private/torrent-manager",
      sessionId: "live-agent-tail",
      sourceFile: "/nowhere/agent.jsonl",
      input: 1000,
      output: 500,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: null,
      ...over,
    });
    store.upsert(trow({ messageId: "tail-main", agentId: null }));
    store.upsert(trow({ messageId: "tail-run", agentId: AG }));
    store.upsertAgentType({ agentId: AG, agentType: "opus-finder" });
    store.upsert(trow({ messageId: "tail-quiet", agentId: QUIET }));
    store.upsertAgentType({ agentId: QUIET, agentType: "opus-implementer" });

    expect((await beat(hbBody({ sessionId: "live-agent-tail" }))).status).toBe(200);
    // The subagent's tool hook — carrying the PARENT's session_id, which is
    // exactly why the parent's own tail may not take it.
    const ev = (body: Record<string, unknown>) =>
      fetch(lbase + "/api/event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: "example-laptop",
          sessionId: "live-agent-tail",
          cwd: "/Users/rune/source/private/torrent-manager",
          entrypoint: "cli",
          ...body,
        }),
      });
    expect(
      (
        await ev({
          event: "PreToolUse",
          toolName: "Grep",
          toolSummary: "phase( src/ --type ts",
          toolUseId: "tu-tail",
          agentId: AG,
          agentType: "opus-finder",
          capturedAt: nowMs,
        })
      ).status,
    ).toBe(200);
    const s = (await (await fetch(lbase + "/api/live")).json()).hosts
      .flatMap((h: any) => h.sessions)
      .find((x: any) => x.sessionId === "live-agent-tail");
    const byId = new Map<string, any>(s.agents.map((a: any) => [a.agentId, a]));
    expect(byId.get(AG).toolName).toBe("Grep");
    expect(byId.get(AG).toolSummary).toBe("phase( src/ --type ts");
    // The PARENT's own tail is untouched by its subagent's call — the guard the
    // per-agent map exists beside rather than instead of.
    expect(s.toolName).toBeNull();
    expect(s.toolSummary).toBeNull();
    // A sibling agent no tool event has ever named carries the two fields as
    // nulls rather than omitting them — the same "not reported" discipline the
    // rest of the row's counters follow.
    expect(byId.get(QUIET).toolName).toBeNull();
    expect(byId.get(QUIET).toolSummary).toBeNull();
    expect(Object.hasOwn(byId.get(QUIET), "toolSummary")).toBe(true);

    // The agent's OWN SubagentStop takes the tail with it, and the next poll
    // says so.
    expect(
      (await ev({ event: "SubagentStop", agentId: AG, agentType: "opus-finder", capturedAt: nowMs + 1_000 }))
        .status,
    ).toBe(200);
    const after = (await (await fetch(lbase + "/api/live")).json()).hosts
      .flatMap((h: any) => h.sessions)
      .find((x: any) => x.sessionId === "live-agent-tail");
    expect(after.agents.find((a: any) => a.agentId === AG).toolName).toBeNull();
  });

  test("/api/live carries each agent's TOOL COUNT, from the real ingress", async () => {
    // THE WIRE FIELD, and nothing else checks it. `routes.ts` builds each agent
    // row into a `Record<string, unknown>`, and `LiveAgentRow.toolCount` is
    // OPTIONAL on the client side — so dropping the line, renaming the key, or
    // serving the whole entry instead of its `n` type-checks clean and leaves
    // the suite green. Everything else about this counter is tested against
    // `applyHookEvent` directly (test/events.test.ts); this is the only test
    // that walks the path a browser actually reads.
    //
    // POSTED AS A Pre/Post PAIR on purpose: the double-count guard is the one
    // property of this field that a unit test cannot prove is wired up, since
    // the ingress is what decides which branch runs.
    const nowMs = Date.now();
    const BUSY = "a1234567890abc111";
    const IDLE = "a1234567890abc222";
    const crow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
      dedupKey: `${over.messageId} req`,
      requestId: "req",
      timestamp: new Date(nowMs).toISOString(),
      model: "claude-opus-4-8",
      project: "/Users/rune/source/private/torrent-manager",
      sessionId: "live-agent-count",
      sourceFile: "/nowhere/agent.jsonl",
      input: 1000,
      output: 500,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: null,
      ...over,
    });
    store.upsert(crow({ messageId: "count-main", agentId: null }));
    for (const id of [BUSY, IDLE]) {
      store.upsert(crow({ messageId: `count-${id}`, agentId: id }));
      store.upsertAgentType({ agentId: id, agentType: "opus-finder" });
    }
    expect((await beat(hbBody({ sessionId: "live-agent-count" }))).status).toBe(200);
    const ev = (body: Record<string, unknown>) =>
      fetch(lbase + "/api/event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          host: "example-laptop",
          sessionId: "live-agent-count",
          cwd: "/Users/rune/source/private/torrent-manager",
          entrypoint: "cli",
          ...body,
        }),
      });
    for (const event of ["PreToolUse", "PostToolUse"]) {
      expect(
        (
          await ev({
            event,
            toolName: "Read",
            toolSummary: "src/livestate.ts",
            toolUseId: "tu-count-1",
            agentId: BUSY,
            agentType: "opus-finder",
            capturedAt: nowMs,
          })
        ).status,
      ).toBe(200);
    }
    const s = (await (await fetch(lbase + "/api/live")).json()).hosts
      .flatMap((h: any) => h.sessions)
      .find((x: any) => x.sessionId === "live-agent-count");
    const byId = new Map<string, any>(s.agents.map((a: any) => [a.agentId, a]));
    // ONE call, two events: the pair is worth one, on the wire and not just in
    // the state.
    expect(byId.get(BUSY).toolCount).toBe(1);
    // THE HONESTY RULE AT ROUTE LEVEL: an agent this server has observed no call
    // from carries `null`, never `0`. A zero would be a claim the counter has
    // no way to make — the entry behind the number is created BY a call — and
    // the panel draws nothing at all for the null. Present as a key, like every
    // other "not reported" field on the row.
    expect(byId.get(IDLE).toolCount).toBeNull();
    expect(Object.hasOwn(byId.get(IDLE), "toolCount")).toBe(true);
    // A second call moves it, and `SubagentStop` does NOT take it away — the
    // lifecycle split that lets a `just finished` row still say what it did.
    expect(
      (
        await ev({
          event: "PreToolUse",
          toolName: "Grep",
          toolUseId: "tu-count-2",
          agentId: BUSY,
          agentType: "opus-finder",
          capturedAt: nowMs + 500,
        })
      ).status,
    ).toBe(200);
    expect(
      (await ev({ event: "SubagentStop", agentId: BUSY, agentType: "opus-finder", capturedAt: nowMs + 1_000 }))
        .status,
    ).toBe(200);
    const after2 = (await (await fetch(lbase + "/api/live")).json()).hosts
      .flatMap((h: any) => h.sessions)
      .find((x: any) => x.sessionId === "live-agent-count");
    const stopped = after2.agents.find((a: any) => a.agentId === BUSY);
    expect(stopped.toolName).toBeNull(); // the tail went...
    expect(stopped.toolCount).toBe(2); // ...and the count stayed
  });

  test("/api/live serves NO tail for an agent named `constructor` — the map is indexed", async () => {
    // The prototype-chain fabrication, end to end. `messages.agent_id` is NOT
    // `AGENT_ID_RE`-gated on the scan side — `parse.ts` takes the transcript's
    // own `agentId` verbatim when it is non-empty — so an agents[] row keyed
    // `constructor` is reachable, and the payload builds each agent's tail by
    // INDEXING the per-agent map. On a prototype-bearing map that lookup answers
    // `Object`, whose `.name` is the string `"Object"`, and the row narrates a
    // tool call that never happened for an agent nothing was heard from.
    const nowMs = Date.now();
    const prow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
      dedupKey: `${over.messageId} req`,
      requestId: "req",
      timestamp: new Date(nowMs).toISOString(),
      model: "claude-opus-4-8",
      project: "/Users/rune/source/private/torrent-manager",
      sessionId: "live-proto-tail",
      sourceFile: "/nowhere/agent.jsonl",
      input: 1000,
      output: 500,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: null,
      ...over,
    });
    store.upsert(prow({ messageId: "pt-main", agentId: null }));
    for (const bad of ["constructor", "toString", "hasOwnProperty"]) {
      store.upsert(prow({ messageId: `pt-${bad}`, agentId: bad }));
    }
    expect((await beat(hbBody({ sessionId: "live-proto-tail" }))).status).toBe(200);
    const s = (await (await fetch(lbase + "/api/live")).json()).hosts
      .flatMap((h: any) => h.sessions)
      .find((x: any) => x.sessionId === "live-proto-tail");
    const byId = new Map<string, any>(s.agents.map((a: any) => [a.agentId, a]));
    for (const bad of ["constructor", "toString", "hasOwnProperty"]) {
      expect(byId.has(bad)).toBe(true); // the row really is served...
      expect(byId.get(bad).toolName).toBeNull(); // ...saying nothing about a tool
      expect(byId.get(bad).toolSummary).toBeNull();
    }
  });

  test("/api/live ages a stale per-agent tail out ON READ", async () => {
    // The read-side bound, exercised where it actually runs. It cannot be
    // reached through the event ingress: `atMs` is the SERVER's receive clock,
    // so a back-dated `capturedAt` produces a fresh entry (and an out-of-order
    // one at that). A mirror, though, is exactly how a half-hour-old entry
    // reaches a running process — a restart reloads one — so this starts a
    // server on a hand-written mirror and asks the endpoint what it will say.
    const nowMs = Date.now();
    const FRESH = "a00000000000000aa";
    const STALE = "a00000000000000bb";
    const mrow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
      dedupKey: `${over.messageId} req`,
      requestId: "req",
      timestamp: new Date(nowMs).toISOString(),
      model: "claude-opus-4-8",
      project: "/Users/rune/source/private/torrent-manager",
      sessionId: "live-mirror-tail",
      sourceFile: "/nowhere/agent.jsonl",
      input: 1000,
      output: 500,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: null,
      ...over,
    });
    store.upsert(mrow({ messageId: "mt-main", agentId: null }));
    for (const id of [FRESH, STALE]) {
      store.upsert(mrow({ messageId: `mt-${id}`, agentId: id }));
      store.upsertAgentType({ agentId: id, agentType: "opus-finder" });
    }

    const mdir = mkdtempSync(join(tmpdir(), "live-mirror-tail-"));
    const mpath = join(mdir, "heartbeats.json");
    writeFileSync(
      mpath,
      JSON.stringify({
        version: 2,
        writtenAtMs: nowMs,
        records: [
          {
            host: "macpro", hostVia: "alias", rawHost: "example-laptop",
            sessionId: "live-mirror-tail", latest: null, receivedAtMs: null,
            lastEventAtMs: nowMs, hooksFirstSeenMs: nowMs, renderable: true,
            firstSeenMs: nowMs,
            derived: {
              state: "working", sinceMs: nowMs, toldState: "working",
              toldAtMs: nowMs, toldPulseAtMs: nowMs,
              agentSeen: { [FRESH]: nowMs, [STALE]: nowMs },
              agentTool: {
                [FRESH]: { name: "Grep", summary: "recent", atMs: nowMs - 1_000 },
                [STALE]: { name: "Edit", summary: "ancient", atMs: nowMs - IN_TOOL_MAX_AGE_MS - 1 },
              },
            },
          },
        ],
      }),
    );
    const mserver = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "no-ratelimits"),
      heartbeatPath: mpath,
      hostAliases: { "example-laptop": "macpro" },
    });
    try {
      const s = (await (await fetch(`http://127.0.0.1:${mserver.port}/api/live`)).json()).hosts
        .flatMap((h: any) => h.sessions)
        .find((x: any) => x.sessionId === "live-mirror-tail");
      const byId = new Map<string, any>(s.agents.map((a: any) => [a.agentId, a]));
      // Both survived the mirror (that is `parseAgentTool`'s job)...
      expect(byId.get(FRESH).toolName).toBe("Grep");
      // ...and only one of them is still worth narrating. A row saying an agent
      // is on `Edit` when nothing has been heard from it for half an hour is
      // worse than a row saying nothing.
      expect(byId.get(STALE).toolName).toBeNull();
      expect(byId.get(STALE).toolSummary).toBeNull();
    } finally {
      await mserver.stop();
      rmSync(mdir, { recursive: true, force: true });
    }
  });

  test("an unaliased host is grouped on its own and reported, not silently merged", async () => {
    // No alias and no rows for the session => the raw name passes through as a
    // separate group, and /api/live says so.
    expect(
      (await beat(hbBody({ host: "mystery-box", sessionId: "no-such-session" }))).status,
    ).toBe(200);
    const body = await (await fetch(lbase + "/api/live")).json();
    expect(body.unaliasedHosts).toEqual(["mystery-box"]);
    expect(body.hosts.map((h: any) => h.host)).toContain("mystery-box");

    // ...but a session that HAS rows resolves through the DB instead, landing on
    // the same host label the retrospective panels use.
    expect((await beat(hbBody({ host: "mystery-box", sessionId: "s3" }))).status).toBe(200);
    const after = await (await fetch(lbase + "/api/live")).json();
    const testHost = after.hosts.find((h: any) => h.host === "test-host");
    expect(testHost.sessions.map((x: any) => x.sessionId)).toEqual(["s3"]);
  });

  test("a hostname that is an Object.prototype key resolves to itself, not a function", async () => {
    // A bare `aliases[rawHost]` hands back Object.prototype.toString here — the
    // host label becomes a function, and /api/live's localeCompare sort throws.
    const res = await beat(hbBody({ host: "toString", sessionId: "proto-session" }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.host).toBe("string");
    expect(body.host).toBe("toString");
    expect(body.via).toBe("raw");
    // The panel must still render.
    const live2 = await fetch(lbase + "/api/live");
    expect(live2.status).toBe(200);
    expect((await live2.json()).hosts.map((h: any) => h.host)).toContain("toString");
  });

  // --- POST /api/attention (live-agents PR 4) --------------------------------
  //
  // The second live ingress. Its own endpoint rather than a `kind` on
  // /api/heartbeat because an attention body has no COUNTERS, and the counter
  // fold reads a vanished counter as movement — a stamp routed through the beat
  // path would answer a permission prompt with a fabricated `working`.

  const attend = (body: unknown, init: RequestInit = {}) =>
    fetch(lbase + "/api/attention", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...init,
    });

  const attnBody = (over: Record<string, unknown> = {}) => ({
    host: "example-laptop",
    sessionId: "attn-1",
    message: "Claude needs your permission to use Bash",
    capturedAt: new Date().toISOString(),
    ...over,
  });

  const liveSession = async (sessionId: string) => {
    const body = await (await fetch(lbase + "/api/live")).json();
    return body.hosts.flatMap((h: any) => h.sessions).find((x: any) => x.sessionId === sessionId);
  };

  test("a stamp turns a live session red and carries the hook's message", async () => {
    expect((await beat(hbBody({ sessionId: "attn-1" }))).status).toBe(200);
    const res = await attend(attnBody());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, host: "macpro", outcome: "accepted" });

    const s = await liveSession("attn-1");
    expect(s.state).toBe("needs-attention");
    expect(s.attentionMessage).toBe("Claude needs your permission to use Bash");
    expect(s.finishedHint).toBe(false);
    // The red row outranks the state it interrupted and, unlike an idle one, is
    // never folded away — the panel's own fold test reads this same `state`.
    expect(s.lastHeartbeatAgeSeconds).toBeLessThan(30);
  });

  test("main-transcript growth stamped after the prompt clears it", async () => {
    expect((await beat(hbBody({ sessionId: "attn-clear" }))).status).toBe(200);
    expect((await attend(attnBody({ sessionId: "attn-clear" }))).status).toBe(200);
    expect((await liveSession("attn-clear")).state).toBe("needs-attention");

    // The clear compares two INSTANTS — the row's own timestamp against the
    // stamp — which is what makes a remote's answer land whenever it eventually
    // arrives. Writing a row stamped after the prompt is therefore how a test
    // that cannot sleep says "the session moved again"; the boundary itself
    // (and the counter half of the clear) is pinned in test/livestate.test.ts.
    const later = Date.now() + 60_000;
    store.upsert({
      dedupKey: "attn-clear-row req",
      requestId: "req",
      messageId: "attn-clear-row",
      timestamp: new Date(later).toISOString(),
      model: "claude-opus-4-8",
      project: "/Users/rune/source/private/torrent-manager",
      sessionId: "attn-clear",
      sourceFile: "/nowhere.jsonl",
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: null,
    });
    const s = await liveSession("attn-clear");
    expect(s.state).not.toBe("needs-attention");
    expect(s.attentionMessage).toBeNull();
  });

  test("a stamp for a session that is not beating answers 200, not an error", async () => {
    // The live layer only shows what beats, so there is no row to mark — and a
    // 4xx on an unauthenticated ingress would only teach senders to retry.
    const res = await attend(attnBody({ sessionId: "never-heard-of-it" }));
    expect(res.status).toBe(200);
    // `host` is on every answer, explicitly null when there is no accepted
    // stamp to hang a label on — the documented shape, and the same discipline
    // as the heartbeat's early-outcome reply.
    expect(await res.json()).toEqual({ ok: true, host: null, outcome: "unknown-session" });
  });

  test("a repeat stamp inside the floor is throttled, with a 200", async () => {
    expect((await beat(hbBody({ sessionId: "attn-throttle" }))).status).toBe(200);
    const first = await (await attend(attnBody({ sessionId: "attn-throttle" }))).json();
    expect(first.outcome).toBe("accepted");
    const second = await (await attend(attnBody({ sessionId: "attn-throttle" }))).json();
    expect(second.outcome).toBe("throttled");
    // Throttled or not, the row stays red — a duplicate stamp is not a clear.
    expect((await liveSession("attn-throttle")).state).toBe("needs-attention");
  });

  test("rejects a malformed stamp with 400, never a 500", async () => {
    expect((await attend("not json at all")).status).toBe(400);
    expect((await attend({ sessionId: "attn-1" })).status).toBe(400); // no host
    expect((await attend({ host: "example-mini" })).status).toBe(400); // no session
    expect((await attend(attnBody({ sessionId: "../../etc/passwd" }))).status).toBe(400);
    expect((await attend([attnBody()])).status).toBe(400);
  });

});

// --- POST /api/event (live-agents v2, PR 6) ----------------------------------
//
// The told-state ingress, end to end through the real HTTP surface: ingress
// discipline, the row-creation rule, the transitions, and the two places told
// state now outranks something that shipped earlier.

describe("POST /api/event", () => {
  let live: RunningServer;
  let lbase: string;

  beforeAll(async () => {
    live = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "no-ratelimits"),
      heartbeatPath: null,
      hostAliases: { "example-laptop": "macpro", "example-mini": "mini" },
    });
    lbase = `http://127.0.0.1:${live.port}`;
  });

  afterAll(() => live.stop());

  let wm = Date.now();
  const post = (path: string, body: unknown, init: RequestInit = {}) =>
    fetch(lbase + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
      ...init,
    });
  /** One event, with a monotonically advancing watermark so nothing races. */
  const evBody = (over: Record<string, unknown> = {}) => ({
    host: "example-laptop",
    sessionId: "ev-1",
    event: "UserPromptSubmit",
    cwd: "/Users/rune/source/private/torrent-manager",
    entrypoint: "cli",
    capturedAt: (wm += 1000),
    ...over,
  });
  const sessions = async () =>
    ((await (await fetch(lbase + "/api/live")).json()).hosts as any[]).flatMap(
      (h) => h.sessions,
    );
  const one = async (id: string) => (await sessions()).find((s: any) => s.sessionId === id);
  /** The `agent_types` row PR 8's finish-marking writes, straight from SQLite. */
  const agentTypeRow = (agentId: string) =>
    store.db
      .query("SELECT agent_type, finished_at FROM agent_types WHERE agent_id = ?")
      .get(agentId) as { agent_type: string | null; finished_at: string | null } | null;

  test("rejects a malformed body with 400, never a 500", async () => {
    expect((await post("/api/event", "not json")).status).toBe(400);
    expect((await post("/api/event", { host: "h", sessionId: "x" })).status).toBe(400);
    expect((await post("/api/event", { host: "h", sessionId: "a b", event: "Stop" })).status).toBe(400);
    // An unknown event name: this server would have no idea what it meant.
    expect((await post("/api/event", evBody({ event: "SessionSuspend" }))).status).toBe(400);
    // ...including the one the design expected and measurement proved does not
    // exist.
    expect((await post("/api/event", evBody({ event: "PermissionDenied" }))).status).toBe(400);
  });

  test("an EVENT-ONLY row renders: project from the event cwd, no cost or context", async () => {
    const sid = "ev-only";
    await post("/api/event", evBody({ sessionId: sid, event: "UserPromptSubmit" }));
    const s = await one(sid);
    expect(s).toBeDefined();
    // The DB knows nothing about this session, so the cwd basename is the label.
    expect(s.project).toBe("torrent-manager");
    expect(s.projectPending).toBe(true);
    // Cost and context live in the status-line blob, which has never rendered.
    // Null says "not reported"; 0 would say "free".
    expect(s.sessionCostUSD).toBeNull();
    expect(s.contextPct).toBeNull();
    expect(s.sessionDurationMs).toBeNull();
    // NULLABLE, and the client-type change this PR calls out.
    expect(s.lastHeartbeatIso).toBeNull();
    expect(s.lastHeartbeatAgeSeconds).toBeNull();
  });

  test("session_title and model from the events give a beat-less row a real name", async () => {
    const sid = "ev-titled";
    await post("/api/event", evBody({
      sessionId: sid,
      event: "SessionStart",
      source: "startup",
      sessionTitle: "PROBE TITLE ABC",
      model: "claude-opus-5[1m]",
    }));
    // SessionStart alone is existence, not a row.
    expect(await one(sid)).toBeUndefined();
    await post("/api/event", evBody({ sessionId: sid, event: "UserPromptSubmit" }));
    const s = await one(sid);
    expect(s.title).toBe("PROBE TITLE ABC");
    expect(s.model).toBe("claude-opus-5[1m]");
  });

  test("a headless sdk-cli session never gets a row", async () => {
    // 95 of 127 sessions on a sampled mac pro day were headless.
    const res = await post("/api/event", evBody({ sessionId: "ev-headless", entrypoint: "sdk-cli" }));
    expect(res.status).toBe(200);
    expect((await res.json()).outcome).toBe("suppressed");
    expect(await one("ev-headless")).toBeUndefined();
  });

  test("SessionEnd tombstones the session OUT OF THE PAYLOAD — `gone` is never a state value", async () => {
    const sid = "ev-gone";
    await post("/api/event", evBody({ sessionId: sid, event: "UserPromptSubmit" }));
    expect(await one(sid)).toBeDefined();
    await post("/api/event", evBody({ sessionId: sid, event: "SessionEnd", reason: "clear" }));
    expect(await one(sid)).toBeUndefined();
    for (const s of await sessions()) expect(s.state).not.toBe("gone");
    // A straggler from the finished turn is discarded against the tombstone
    // rather than resurrecting the session.
    const straggler = await post("/api/event", {
      ...evBody({ sessionId: sid, event: "PostToolUse", toolUseId: "tu-late" }),
      capturedAt: wm - 5_000,
    });
    expect((await straggler.json()).transition).toBe("stale");
    expect(await one(sid)).toBeUndefined();
    // ...but a newer UserPromptSubmit revives it: `claude --resume` reuses the id.
    await post("/api/event", evBody({ sessionId: sid, event: "UserPromptSubmit" }));
    expect((await one(sid)).state).toBe("working");
  });

  test("an UNARMED session keeps the timer — there it is the only signal", async () => {
    // No hook has ever reached this row, so there is no `Stop` to reason from
    // and nothing to outrank the CLI's word with. Suppressing here would delete
    // the feature on every host that is not armed.
    const sid = "attn-unarmed-1";
    await post("/api/heartbeat", {
      host: "example-mini",
      sessionId: sid,
      cwd: "/Users/rune/source/private/torrent-manager",
      model: "Fable 5",
      contextPct: 12,
      contextTokens: 40_000,
      sessionCostUSD: 0.5,
      sessionDurationMs: 60_000,
      capturedAt: new Date().toISOString(),
    });
    expect((await one(sid)).hooksFirstSeenIso).toBeNull();
    const timer = await post("/api/attention", {
      host: "example-mini",
      sessionId: sid,
      notificationType: "idle_prompt",
      message: "Claude is waiting for your input",
    });
    expect((await timer.json()).outcome).toBe("accepted");
    expect((await one(sid)).state).toBe("needs-attention");
  });

  test("an internal SubagentStop makes no row and touches nothing", async () => {
    // Amendment 6: ignored for ALL state and counting purposes. It used to be
    // filtered inside the transition table, which is one layer too late — the
    // store had already minted a record for it (an internal summariser trails
    // almost every `Stop`, so every session got a phantom sibling row) and had
    // already refreshed `lastEventAtMs` on the ones that existed.
    const sid = "ev-internal";
    const res = await post("/api/event", evBody({
      sessionId: sid,
      host: "example-mini",
      event: "SubagentStop",
      agentId: "abf234d98bcd6336b",
      agentType: "",
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.outcome).toBe("ignored");
    expect(body.transition).toBe("ignored");
    expect(await one(sid)).toBeUndefined();
    // ...and it does not refresh an EXISTING row's event clock either.
    const live = "ev-internal-host";
    await post("/api/event", evBody({ sessionId: live, host: "example-mini", event: "UserPromptSubmit" }));
    const before = (await one(live)).lastEventIso;
    await Bun.sleep(5);
    await post("/api/event", evBody({
      sessionId: live,
      host: "example-mini",
      event: "SubagentStop",
      agentId: "abf234d98bcd6336c",
      agentType: "",
    }));
    expect((await one(live)).lastEventIso).toBe(before);
  });

  test("a tombstoned session cannot be stamped at all", async () => {
    const sid = "ev-attn-gone";
    await post("/api/event", evBody({ sessionId: sid, host: "example-mini", event: "UserPromptSubmit" }));
    await post("/api/event", evBody({ sessionId: sid, host: "example-mini", event: "SessionEnd", reason: "clear" }));
    expect(await one(sid)).toBeUndefined();
    const stamp = await post("/api/attention", {
      host: "example-mini",
      sessionId: sid,
      notificationType: "permission_prompt",
      message: "Claude needs your permission to use Bash",
    });
    expect((await stamp.json()).outcome).toBe("gone");
    // No red state was written onto a record the payload has already dropped —
    // it stays gone rather than reappearing as a permanent sort-first ghost.
    expect(await one(sid)).toBeUndefined();
  });

  // --- PR 8: the free riders -----------------------------------------------

  test("the tool tail reaches /api/live, and the turn's end clears it", async () => {
    const sid = "ev-tail";
    const h = "example-mini";
    await post("/api/event", evBody({ sessionId: sid, host: h, event: "UserPromptSubmit" }));
    expect((await one(sid)).toolName).toBeNull();
    await post("/api/event", evBody({
      sessionId: sid, host: h, event: "PreToolUse",
      toolName: "Bash", toolSummary: "bun test", toolUseId: "tu-tail",
    }));
    const working = await one(sid);
    expect(working.toolName).toBe("Bash");
    expect(working.toolSummary).toBe("bun test");
    await post("/api/event", evBody({ sessionId: sid, host: h, event: "Stop" }));
    const done = await one(sid);
    expect(done.toolName).toBeNull();
    expect(done.toolSummary).toBeNull();
  });

  test("a `<script>` in a command survives as TEXT, and the client has no HTML sink to run it in", async () => {
    // The XSS story, end to end. The payload deliberately does NOT escape: the
    // panel appends the summary as a TEXT NODE, so pre-escaping would print
    // `&lt;script&gt;` on the row instead of the command. What makes it inert
    // is that nothing in the client ever parses a string as HTML — asserted
    // against the real bundle below, because that is the property, not a habit.
    const sid = "ev-xss";
    const h = "example-mini";
    await post("/api/event", evBody({
      sessionId: sid, host: h, event: "PreToolUse", toolName: "Bash",
      toolSummary: "echo '<script>alert(1)</script>' > /tmp/x",
      toolUseId: "tu-xss",
    }));
    expect((await one(sid)).toolSummary).toBe("echo '<script>alert(1)</script>' > /tmp/x");
    const js = await (await fetch(lbase + "/app.js")).text();
    expect(js).not.toContain("innerHTML");
    expect(js).not.toContain("insertAdjacentHTML");
    expect(js).not.toContain("outerHTML");
  });

  test("a BIDI override in the tool NAME is stripped before it reaches the panel", async () => {
    // Tool names are user-configurable — an MCP server names its own tools —
    // and the panel prints the name in bold immediately left of the summary. An
    // unsanitized U+202E here reverses the DISPLAY of the summary beside it, so
    // sanitizing only the summary sanitized nothing.
    const sid = "ev-bidi";
    const h = "example-mini";
    await post("/api/event", evBody({
      sessionId: sid, host: h, event: "PreToolUse", toolUseId: "tu-bidi",
      toolName: "mcp__x__‮gnihtemos",
      toolSummary: "rm -rf /",
    }));
    const row = await one(sid);
    expect(row.toolName).not.toContain("‮");
    expect(row.toolName).toBe("mcp__x__ gnihtemos");
    expect(row.toolSummary).toBe("rm -rf /");
  });

  test("PreCompact raises the compaction flag the chip renders, and three things lower it", async () => {
    const h = "example-mini";
    const cases: Array<[string, Record<string, unknown>]> = [
      ["ev-compact-post", { event: "PostCompact" }],
      ["ev-compact-start", { event: "SessionStart", source: "compact" }],
      ["ev-compact-stop", { event: "Stop" }],
    ];
    for (const [sid, closer] of cases) {
      await post("/api/event", evBody({ sessionId: sid, host: h, event: "UserPromptSubmit" }));
      expect((await one(sid)).compactionPending).toBe(false);
      await post("/api/event", evBody({ sessionId: sid, host: h, event: "PreCompact" }));
      expect((await one(sid)).compactionPending).toBe(true);
      await post("/api/event", evBody({ sessionId: sid, host: h, ...closer }));
      expect((await one(sid)).compactionPending).toBe(false);
    }
  });

  test("SubagentStop files an EXACT finish into agent_types", async () => {
    const sid = "ev-finish";
    const h = "example-mini";
    const agentId = "abf234d98bcd6336b";
    // A REAL instant, not a watermark: `finished_at` is clamped to
    // `now + MAX_SIGNAL_SKEW_MS` so a skewed sender cannot pin a greatest-wins
    // column, and the test's synthetic watermark runs minutes ahead of the
    // server clock by this point in the file.
    const finishedAt = Date.now() - 5_000;
    await post("/api/event", evBody({ sessionId: sid, host: h, event: "UserPromptSubmit" }));
    // The agent proves it exists by doing work under this session.
    await post("/api/event", evBody({
      sessionId: sid, host: h, event: "PreToolUse", toolName: "Read",
      toolUseId: "tu-agent", agentId, agentType: "Explore",
    }));
    await post("/api/event", evBody({
      sessionId: sid, host: h, event: "SubagentStop",
      agentId, agentType: "Explore", capturedAt: finishedAt,
      agentTranscriptPath: `/p/${sid}/subagents/agent-${agentId}.jsonl`,
    }));
    // NOT YET. `upsertAgentType` is the only DB write any handler ever wanted,
    // and this process opens the database behind `busy_timeout = 60000` — a
    // write landing while the sync job holds the lock would stall every route
    // for up to a minute over one agent chip. The ingest tick pays it instead.
    expect(agentTypeRow(agentId)).toBeNull();
    live.flushAgentFinishes();
    const row = agentTypeRow(agentId);
    expect(row!.agent_type).toBe("Explore");
    expect(row!.finished_at).toBe(new Date(finishedAt).toISOString());
  });

  test("the exact finish is GREATEST-wins against the shipped notification path", async () => {
    // Two writers, one column. An agent can be notified done and then RESUMED
    // (23 of 1043 real task ids carry two terminal notifications), so the
    // LATEST finish is the only one that can be compared against its last row.
    const sid = "ev-finish-greatest";
    const h = "example-mini";
    // `a` + 16 hex: the only shape `AGENT_ID_RE` admits, and the gate that
    // stops this unauthenticated ingress inventing `agent_types` vocabulary.
    const agentId = "acf234d98bcd6336b";
    // All three instants are in the PAST, because the finish clock is clamped
    // to `now + MAX_SIGNAL_SKEW_MS` — a future-dated capturedAt would be
    // testing the clamp rather than the greatest-wins column.
    const later = new Date(Date.now() - 60_000).toISOString();
    // The transcript path got there first, with a LATER finish.
    store.upsertAgentType({ agentId, agentType: "Explore", finishedAt: later });
    await post("/api/event", evBody({ sessionId: sid, host: h, event: "UserPromptSubmit" }));
    await post("/api/event", evBody({
      sessionId: sid, host: h, event: "PreToolUse", toolName: "Read",
      toolUseId: "tu-g", agentId, agentType: "Explore",
    }));
    await post("/api/event", evBody({
      sessionId: sid, host: h, event: "SubagentStop",
      agentId, agentType: "Explore", capturedAt: Date.now() - 600_000,
    }));
    live.flushAgentFinishes();
    expect(agentTypeRow(agentId)!.finished_at).toBe(later);

    // ...and the other way round: a hook finish NEWER than the recorded one wins.
    const newer = Date.now() - 5_000;
    await post("/api/event", evBody({
      sessionId: sid, host: h, event: "PreToolUse", toolName: "Read",
      toolUseId: "tu-g2", agentId, agentType: "Explore",
    }));
    await post("/api/event", evBody({
      sessionId: sid, host: h, event: "SubagentStop",
      agentId, agentType: "Explore", capturedAt: newer,
    }));
    live.flushAgentFinishes();
    expect(agentTypeRow(agentId)!.finished_at).toBe(new Date(newer).toISOString());
  });

  test("the three filters: an empty agent_type, an unknown id and a non-agent id write NOTHING", async () => {
    const sid = "ev-finish-filtered";
    const h = "example-mini";
    await post("/api/event", evBody({ sessionId: sid, host: h, event: "UserPromptSubmit" }));
    // The internal title/summary agent that trails almost every `Stop`.
    await post("/api/event", evBody({
      sessionId: sid, host: h, event: "SubagentStop",
      agentId: "ae000000000000001", agentType: "",
    }));
    // A typed agent this session was never seen running a tool for: an
    // `agent_types` row keyed on it would name an id no transcript will type.
    await post("/api/event", evBody({
      sessionId: sid, host: h, event: "SubagentStop",
      agentId: "ae000000000000002", agentType: "Explore",
    }));
    // ...and the shapes that are not agent ids at all. `constructor` and
    // `toString` pass the id CHARSET, which is how a prototype key reached a
    // membership test meant as a gate; `AGENT_ID_RE` is what actually bounds
    // the vocabulary this unauthenticated ingress can write into the table.
    for (const bad of ["constructor", "toString", "unseen000000000001", "b0000000000000001"]) {
      await post("/api/event", evBody({
        sessionId: sid, host: h, event: "PreToolUse", toolName: "Task",
        toolUseId: `tu-${bad}`, agentId: bad, agentType: "Explore",
      }));
      await post("/api/event", evBody({
        sessionId: sid, host: h, event: "SubagentStop", agentId: bad, agentType: "Explore",
      }));
    }
    live.flushAgentFinishes();
    for (const id of [
      "ae000000000000001", "ae000000000000002",
      "constructor", "toString", "unseen000000000001", "b0000000000000001",
    ]) {
      expect(agentTypeRow(id)).toBeNull();
    }
    // The prototype keys left no trace in the seen-set either — the panel's own
    // view of the session is the other place a phantom agent would show up.
    const row = await one(sid);
    expect(row.state).toBe("working");
  });

  // LAST in this block ON PURPOSE: it empties the host's token bucket, and a
  // test that ran after it would silently have its shed-able events dropped.
  test("the finish queue is BOUNDED, and drops the OLDEST past the bound", async () => {
    // Unbounded is not an option on an unauthenticated ingress, so the buffer
    // in front of the ingest tick has a ceiling. Oldest-first is the right end
    // to shed: `finished_at` is greatest-wins, so the newest finishes are the
    // ones that can still change a row, and every dropped one is still covered
    // by the transcript-notification path minutes later.
    const sid = "ev-finish-flood";
    const h = "example-mini";
    const ids = Array.from({ length: 300 }, (_, i) => "ad" + i.toString(16).padStart(15, "0"));
    await post("/api/event", evBody({ sessionId: sid, host: h, event: "UserPromptSubmit" }));
    for (const agentId of ids) {
      // `PostToolUse`, not `PreToolUse`: it notes the agent on exactly the same
      // footing AND is exempt from shedding, so this loop measures the QUEUE
      // bound rather than the rate ceiling in front of it.
      await post("/api/event", evBody({
        sessionId: sid, host: h, event: "PostToolUse", toolName: "Read",
        toolUseId: `tu-${agentId}`, agentId, agentType: "Explore",
      }));
      await post("/api/event", evBody({
        sessionId: sid, host: h, event: "SubagentStop", agentId, agentType: "Explore",
      }));
    }
    live.flushAgentFinishes();
    // The last 256 survived; the oldest 44 were dropped with a warning.
    expect(agentTypeRow(ids[299]!)!.agent_type).toBe("Explore");
    expect(agentTypeRow(ids[300 - 256]!)!.agent_type).toBe("Explore");
    expect(agentTypeRow(ids[300 - 257]!)).toBeNull();
    expect(agentTypeRow(ids[0]!)).toBeNull();
  });
});

// --- idle_prompt against a STALE told-working (the lost-Stop shape) ----------
//
// Its own server, because the record has to be OLDER than the trust window and
// the only honest way to age one across a real HTTP surface is to load it from
// a mirror. That is also the realistic path: this is exactly the state a
// restart finds a session in after its `Stop` went missing.

describe("POST /api/attention against a stale told-working", () => {
  let live: RunningServer;
  let lbase: string;
  let mirrorPath: string;
  const SID = "attn-stale-1";

  /**
   * A mirrored record: armed, told-working, last pulse `pulseAgoMs` ago.
   *
   * `derivedOver` exists for the INFERRED-idle case, which is the same shape
   * arriving from the other side and cannot be produced over HTTP either: only
   * the decay writes it, and the decay needs a record older than TOLD_DECAY_MS.
   */
  const writeMirror = (
    pulseAgoMs: number,
    inTool: Record<string, number>,
    derivedOver: Record<string, unknown> = {},
  ) => {
    const now = Date.now();
    const at = now - pulseAgoMs;
    writeFileSync(
      mirrorPath,
      JSON.stringify({
        version: 2,
        writtenAtMs: now,
        records: [
          {
            host: "mini",
            hostVia: "alias",
            rawHost: "example-mini",
            sessionId: SID,
            latest: null,
            receivedAtMs: null,
            lastEventAtMs: at,
            hooksFirstSeenMs: at,
            entrypoint: "cli",
            renderable: true,
            eventCwd: "/Users/rune/source/private/torrent-manager",
            eventTitle: null,
            eventModel: null,
            firstSeenMs: at,
            derived: {
              state: "working",
              sinceMs: at,
              lastCounters: {},
              lastAdvancedAtMs: null,
              lastSignalAtMs: null,
              needsAttentionAtMs: null,
              attentionMessage: null,
              finishedHintUntilMs: null,
              toldState: "working",
              toldAtMs: at,
              toldPulseAtMs: at,
              inTool,
              toldWatermarkMs: at,
              toldTerminalWmMs: null,
              toldGoneAtMs: null,
              inferred: false,
              compactionPending: false,
              ...derivedOver,
            },
          },
        ],
      }),
    );
  };

  const start = async () => {
    live = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "no-ratelimits"),
      heartbeatPath: mirrorPath,
      hostAliases: { "example-mini": "mini" },
    });
    lbase = `http://127.0.0.1:${live.port}`;
  };

  const timer = () =>
    fetch(lbase + "/api/attention", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        host: "example-mini",
        sessionId: SID,
        notificationType: "idle_prompt",
        message: "Claude is waiting for your input",
      }),
    });

  const state = async () => {
    const body = await (await fetch(lbase + "/api/live")).json();
    return (body.hosts as any[])
      .flatMap((h) => h.sessions)
      .find((s: any) => s.sessionId === SID);
  };

  beforeAll(() => {
    mirrorPath = join(mkdtempSync(join(tmpdir(), "attn-stale-")), "heartbeats.json");
  });
  afterAll(() => live?.stop());

  test("an UNCORROBORATED told-working accepts the stamp instead of swallowing it", async () => {
    // The lost-`Stop` shape: told-working, empty in-tool set, nothing since
    // before the turn ended. The record holds that claim for the full
    // ten-minute decay, and the CLI fires `idle_prompt` exactly ONCE at +60 s —
    // so dropping it against the raw flag meant the row never went red at all.
    writeMirror(TOLD_WORKING_TRUST_MS + 60_000, {});
    await start();
    expect((await timer().then((r) => r.json())).outcome).toBe("accepted");
    expect((await state()).state).toBe("needs-attention");
    live.stop();
  });

  test("a LIVE in-tool arm still outranks the timer, however old the pulse", async () => {
    // Hazard 2, and the reason the override exists: a tool call the CLI started
    // and has not ended is the strongest statement there is that the session is
    // mid-turn. A 20-minute Bash is exactly an old pulse with a live arm.
    writeMirror(TOLD_WORKING_TRUST_MS + 60_000, { "tu-long": Date.now() - 60_000 });
    await start();
    expect((await timer().then((r) => r.json())).outcome).toBe("told-working");
    expect((await state()).state).toBe("working");
    live.stop();
  });

  test("a FRESH told-working still drops it — the shipped behaviour is intact", async () => {
    writeMirror(5_000, {});
    await start();
    expect((await timer().then((r) => r.json())).outcome).toBe("told-working");
    expect((await state()).state).toBe("working");
    live.stop();
  });

  test("an INFERRED idle keeps the timer — told-idle only outranks the CLI's OWN word", async () => {
    // The decay produces `toldState: "idle"` for a record whose turn-ending
    // events were all lost, and that verdict is a guess — which is why it
    // carries `inferred` onto the panel. Suppressing the timer against it would
    // throw away the ONE notification that turn will ever produce, on exactly
    // the records where events are already going missing: the swallowed-timer
    // failure TOLD_WORKING_TRUST_MS exists to prevent, arriving from the other
    // side. Only an idle the CLI itself put there — and recently enough to be
    // the verdict this timer belongs to — earns the suppression.
    writeMirror(60_000, {}, { state: "idle", toldState: "idle", inferred: true });
    await start();
    expect((await timer().then((r) => r.json())).outcome).toBe("accepted");
    expect((await state()).state).toBe("needs-attention");
    live.stop();
  });

  test("...and a FRESH authoritative told-idle drops it", async () => {
    // The same record, one field different: this idle is the CLI's own word.
    // `writeMirror`'s age feeds `toldAtMs`, so 60 s is exactly the timing the
    // suppression is for — the timer that belongs to THIS `Stop`.
    writeMirror(60_000, {}, { state: "idle", toldState: "idle", inferred: false });
    await start();
    expect((await timer().then((r) => r.json())).outcome).toBe("told-idle");
    expect((await state()).state).toBe("idle");
    live.stop();
  });

  test("a STALE told-idle keeps the timer — `inferred` alone does not cover this", async () => {
    // The hole a review found in the first cut. The decay only ever fires FROM
    // told-working, so a record that is already authoritatively idle and then
    // loses an entire subsequent turn never decays and keeps `inferred: false`.
    // Its stale verdict would swallow the new turn's timer — the swallowed-timer
    // failure from a direction `inferred` cannot see. The timer arrives 60 s
    // after the `Stop` it belongs to, so a told-idle this old cannot be that
    // `Stop` and must not answer for it.
    writeMirror(TOLD_WORKING_TRUST_MS + 60_000, {}, {
      state: "idle",
      toldState: "idle",
      inferred: false,
    });
    await start();
    expect((await timer().then((r) => r.json())).outcome).toBe("accepted");
    expect((await state()).state).toBe("needs-attention");
  });
});

// --- the pid reaper: `gone` on the wire, and `lastReaperIso` (PR 7) ---------
//
// The reaper's whole output is "remove this row", so these cases are about the
// ways that could be wrong rather than the way it is right: a `gone` for a
// session nobody knows about, a `gone` that a resumed session must be able to
// undo, a straggler that must NOT undo it, and the distinction between a sweep
// that ran and saw nothing and a sweep that has not run at all.

describe("the reaper surface", () => {
  let live: RunningServer;
  let lbase: string;

  beforeAll(async () => {
    live = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "no-ratelimits"),
      heartbeatPath: null,
      hostAliases: { "example-laptop": "macpro" },
      // The in-process sweep is off here: it shells out to ps/sysctl/pgrep and
      // reads a directory under $HOME, which no unit test should do because it
      // constructed a server. Its own coverage is test/reaper.test.ts, and the
      // end-to-end path is the smoke in the PR description.
      //
      // And the startup grace is off, so these tests read the bound a host has
      // actually EARNED rather than the one every host is lent for the first
      // ten minutes of a process. The grace has its own test below.
      reaperFreshGraceMs: 0,
    });
    lbase = `http://127.0.0.1:${live.port}`;
  });

  afterAll(() => live.stop());

  let wm = Date.now();
  const post = (path: string, body: unknown) =>
    fetch(lbase + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const ev = (over: Record<string, unknown> = {}) =>
    post("/api/event", {
      host: "example-laptop",
      sessionId: "reap-1",
      event: "UserPromptSubmit",
      cwd: "/Users/rune/source/private/torrent-manager",
      entrypoint: "cli",
      capturedAt: (wm += 1000),
      ...over,
    });
  const live_ = async () => (await (await fetch(lbase + "/api/live")).json()) as any;
  const one = async (id: string) =>
    (await live_()).hosts.flatMap((h: any) => h.sessions).find((s: any) => s.sessionId === id);

  test("a dead session is GONE — tombstoned out of the payload, not a state value", async () => {
    await ev({ sessionId: "reap-dead" });
    expect(await one("reap-dead")).toBeDefined();
    const res = await ev({ sessionId: "reap-dead", event: "Reaped" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, outcome: "accepted", transition: "applied" });
    // `gone` is a REMOVAL. `state` keeps its three values.
    expect(await one("reap-dead")).toBeUndefined();
  });

  test("a `gone` for an UNKNOWN session is a 200 no-op, and mints nothing", async () => {
    // The ordinary case after a dashboard restart: the host's registry still
    // lists sessions whose records died with the old process. Minting a record
    // in order to immediately tombstone it would fill the store with rows whose
    // only content is that they are dead.
    const res = await ev({ sessionId: "reap-never-seen", event: "Reaped" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, host: null, outcome: "unknown" });
    expect(await one("reap-never-seen")).toBeUndefined();
    // ...and a later real event still creates the row normally, which proves
    // the no-op left no tombstone behind to block it.
    await ev({ sessionId: "reap-never-seen" });
    expect(await one("reap-never-seen")).toBeDefined();
  });

  test("a reaped session RESURRECTS on a newer UserPromptSubmit", async () => {
    // The reaper can be wrong (a transient probe failure), and Claude Code
    // reuses the session id on `--resume`. A tombstone that could not be undone
    // would brick that session for the whole TTL.
    await ev({ sessionId: "reap-resume" });
    await ev({ sessionId: "reap-resume", event: "Reaped" });
    expect(await one("reap-resume")).toBeUndefined();
    const res = await ev({ sessionId: "reap-resume", event: "UserPromptSubmit" });
    expect(await res.json()).toMatchObject({ transition: "applied" });
    const row = await one("reap-resume");
    expect(row).toBeDefined();
    expect(row.state).toBe("working");
  });

  test("a reap does NOT arm the record — armedness means the HOOKS told us", async () => {
    // `hooksFirstSeenIso` is what the panel labels a row's provenance with. A
    // sweep is this machine talking about a session, not the CLI, so a `Reaped`
    // must not relabel an inference-driven row as told on its way out.
    await post("/api/heartbeat", {
      host: "example-laptop",
      sessionId: "reap-unarmed",
      cwd: "/Users/rune/source/private/torrent-manager",
      capturedAt: new Date().toISOString(),
    });
    const before = await one("reap-unarmed");
    expect(before?.hooksFirstSeenIso ?? null).toBeNull();
    const res = await ev({ sessionId: "reap-unarmed", event: "Reaped" });
    expect(await res.json()).toMatchObject({ outcome: "accepted" });
    expect(await one("reap-unarmed")).toBeUndefined();
  });

  test("`lastReaperIso` tells `ran, saw zero` apart from `has not run`", async () => {
    // The field exists for exactly this: a healthy pass reaps nothing and
    // therefore sends no `Reaped` at all, so without its own report the two
    // would be the same observation.
    const beforeHost = (await live_()).hosts.find((h: any) => h.host === "macpro");
    expect(beforeHost.lastReaperIso).toBeNull();
    expect(beforeHost.reaperExamined).toBeNull();

    const res = await post("/api/reaper", {
      host: "example-laptop",
      examined: 7,
      reaped: 0,
      refused: false,
      exemption: null,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, host: "macpro" });

    const after = (await live_()).hosts.find((h: any) => h.host === "macpro");
    expect(typeof after.lastReaperIso).toBe("string");
    expect(after.reaperExamined).toBe(7);
    expect(after.reaperReaped).toBe(0);
    expect(after.reaperRefused).toBe(false);
    expect(after.reaperExemption).toBeNull();
  });

  test("a `Reaped` from ANOTHER HOST cannot tombstone this host's session", async () => {
    // Records are found by session id alone — they have to be, the id IS the
    // identity — so nothing about the lookup checks the claim's origin. Without
    // this, one machine's sweep (or anything at all that can reach the
    // unauthenticated ingress on the tailnet) could tombstone every session on
    // every other machine.
    await ev({ sessionId: "reap-hostcheck" });
    expect(await one("reap-hostcheck")).toBeDefined();
    const res = await ev({ sessionId: "reap-hostcheck", event: "Reaped", host: "some-other-box" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: "host-mismatch" });
    // Still on the panel, and still reapable by its OWN host.
    expect(await one("reap-hostcheck")).toBeDefined();
    await ev({ sessionId: "reap-hostcheck", event: "Reaped" });
    expect(await one("reap-hostcheck")).toBeUndefined();
  });

  test("a REPEAT `Reaped` is a no-op that does not re-stamp the tombstone", async () => {
    // Re-stamping `toldGoneAtMs` on every repeat pinned the tombstone's clock
    // forward: its 10-minute TTL never elapsed, and — worse — the 15 s
    // heartbeat-revival grace is measured from that stamp, so a LIVE session
    // that had been wrongly reaped could never accumulate the 15 seconds it
    // needs to revive itself. A sweep that keeps re-reporting the same session
    // (which is exactly what a sweep that misreads its POST outcome does) could
    // hold a live session dead indefinitely.
    await ev({ sessionId: "reap-repeat" });
    const first = await (await ev({ sessionId: "reap-repeat", event: "Reaped" })).json();
    expect(first).toMatchObject({ outcome: "accepted", transition: "applied" });
    for (let i = 0; i < 3; i++) {
      const again = await (await ev({ sessionId: "reap-repeat", event: "Reaped" })).json();
      // A distinct transition, so the sender can tell "I killed it" from "it was
      // already dead" — and both mean the registry entry can go.
      expect(again).toMatchObject({ outcome: "accepted", transition: "tombstoned" });
    }
  });

  test("THE SERVER'S OWN CAP: a wipe is refused row by row, and the sender keeps its entries", async () => {
    // The sweep's >50% valve runs on the SENDER, so it is advice: an older copy
    // of reap-sessions.sh, or anything else that can reach this ingress, gets
    // to skip it entirely. This is the bound that actually holds.
    const host = "wipe-box";
    const ids = Array.from({ length: 8 }, (_, i) => `wipe-${i}`);
    for (const sessionId of ids) await ev({ host, sessionId });
    const before = (await live_()).hosts.find((h: any) => h.host === host);
    expect(before.sessions.length).toBe(8);

    const outcomes: string[] = [];
    for (const sessionId of ids) {
      const r = await (await ev({ host, sessionId, event: "Reaped" })).json();
      outcomes.push(r.outcome === "accepted" ? r.transition : r.outcome);
    }
    // Some got through — a real dead session must still be reapable...
    expect(outcomes.filter((o) => o === "applied").length).toBeGreaterThan(0);
    // ...and the wipe was stopped with rows still standing.
    expect(outcomes.filter((o) => o === "refused").length).toBeGreaterThan(0);
    const after = (await live_()).hosts.find((h: any) => h.host === host);
    expect(after.sessions.length).toBeGreaterThan(0);
  });

  test("a host with a reaper but NO live sessions is still a host", async () => {
    // The groups are built from live records, so such a host vanished from the
    // payload entirely — taking `lastReaperIso` with it, which is the only field
    // that could have said its sweep is alive. "Quiet host" and "host whose
    // reaper died and whose rows were evicted" must not be the same picture.
    await post("/api/reaper", { host: "empty-box", examined: 0, reaped: 0, refused: false });
    const group = (await live_()).hosts.find((h: any) => h.host === "empty-box");
    expect(group).toBeDefined();
    expect(group.sessions).toEqual([]);
    expect(typeof group.lastReaperIso).toBe("string");
    // ...and it reports the told-idle bound its fresh report just earned.
    expect(group.toldIdleAfterSeconds).toBe(24 * 60 * 60);
  });

  test("a malformed reaper report is a 400, and garbage counts are clamped", async () => {
    expect((await post("/api/reaper", { host: "bad host" })).status).toBe(400);
    expect((await post("/api/reaper", {})).status).toBe(400);
    await post("/api/reaper", {
      host: "example-laptop",
      examined: -5,
      reaped: "lots",
      exemption: "made-up",
    });
    const after = (await live_()).hosts.find((h: any) => h.host === "macpro");
    expect(after.reaperExamined).toBe(0);
    expect(after.reaperReaped).toBe(0);
    expect(after.reaperExemption).toBeNull();
  });
});

describe("a restart does not wipe the rows it just reloaded", () => {
  /**
   * The blocking bug of PR 45's review round, at the level it bit: a whole
   * server process. Reaper reports are in memory and not mirrored, and the
   * in-process sweep skips its first pass — so for the first interval after
   * `make restart` no host has reported anything. The first `/api/live` poll
   * lands milliseconds later and runs `evict`, and without the startup grace
   * every armed idle row the mirror had just restored on the 24 h bound was
   * older than the 90-minute one and deleted on the spot.
   */
  const mirrorWithOldIdleRow = async () => {
    const mdir = mkdtempSync(join(tmpdir(), "srv-restart-"));
    const path = join(mdir, "heartbeats.json");
    // Written through the store directly rather than the ingress, because the
    // row has to be old on the SERVER's receive clock — which is what `evict`
    // measures — and no POST can be three hours late.
    const threeHoursAgo = Date.now() - 3 * 60 * 60_000;
    const seed = new HeartbeatStore({ path });
    const stop = parseHookEvent({
      host: "example-laptop",
      sessionId: "restart-survivor",
      event: "Stop",
      cwd: "/Users/rune/source/private/torrent-manager",
      entrypoint: "cli",
      capturedAt: threeHoursAgo,
    })!;
    // One armed session that went idle three hours ago and has said nothing
    // since — the exact row the 24 h bound exists for.
    const { rec } = seed.upsertFromEvent(stop, { host: "macpro", via: "alias" }, threeHoursAgo);
    seed.setDerived(rec!, applyHookEvent(null, stop, threeHoursAgo).next, threeHoursAgo);
    seed.mirror(threeHoursAgo, true); // as an orderly restart forces it out
    return path;
  };

  const rowsAfterRestart = async (reaperFreshGraceMs: number) => {
    const path = await mirrorWithOldIdleRow();
    const back = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(dir, "no-ratelimits"),
      heartbeatPath: path,
      hostAliases: { "example-laptop": "macpro" },
      reaperFreshGraceMs,
    });
    try {
      const payload = (await (await fetch(`http://127.0.0.1:${back.port}/api/live`)).json()) as any;
      const group = payload.hosts.find((h: any) => h.host === "macpro");
      return (group?.sessions ?? []).map((s: any) => s.sessionId);
    } finally {
      back.stop();
    }
  };

  test("the three-hour-old idle row is still there on the first poll", async () => {
    expect(await rowsAfterRestart(10 * 60_000)).toContain("restart-survivor");
  });

  test("...and the grace is the only thing holding it — once lapsed, it goes", async () => {
    // Same mirror, same first poll, grace disabled: this is what the panel did
    // on every restart before the fix, and what it will still do for a host
    // whose reaper really never reports.
    expect(await rowsAfterRestart(0)).not.toContain("restart-survivor");
  });
});

describe("headScan", () => {
  // The shared head-scanner behind both `collectAgentPromptPreview` and
  // `/api/session-titles`. Tested directly because the two callers used to be
  // hand-copies of each other that had already drifted apart.
  let hdir: string;
  const write = (name: string, text: string): string => {
    const p = join(hdir, name);
    writeFileSync(p, text);
    return p;
  };

  beforeAll(() => {
    hdir = mkdtempSync(join(tmpdir(), "agent-usage-headscan-"));
  });
  afterAll(() => rmSync(hdir, { recursive: true, force: true }));

  test("false when nothing matches, and for a file that is not there", async () => {
    expect(await headScan(write("none.txt", "a\nb\n"), () => false)).toBe(false);
    expect(await headScan(join(hdir, "absent.txt"), () => true)).toBe(false);
  });

  test("the budget stops the scan, counted over COMPLETE lines", async () => {
    const seen: string[] = [];
    // Four 10-char lines (9 + newline). A 25-char budget gets through three.
    const p = write("budget.txt", ["aaaaaaaaa", "bbbbbbbbb", "ccccccccc", "ddddddddd"].join("\n") + "\n");
    await headScan(p, (l) => (seen.push(l), false), { budgetChars: 25 });
    expect(seen.length).toBe(3);
  });

  test("ONE line may exceed the budget — it is completed, not abandoned", async () => {
    // The image-paste shape: the line carrying the prompt is itself bigger than
    // the whole head budget. Bailing out mid-line loses the only line that
    // mattered, so the line is allowed to finish.
    const big = "B".repeat(200 * 1024);
    const p = write("big.txt", `small\n${big}\nafter\n`);
    const seen: string[] = [];
    const found = await headScan(p, (l) => (seen.push(l), l.length > 1000), {
      budgetChars: 1024,
    });
    expect(found).toBe(true);
    expect(seen.length).toBe(2);
    expect(seen[1]!.length).toBe(big.length);
  });

  test("but the line cap is a real bound — a file with no newline gives up", async () => {
    const seen: string[] = [];
    const p = write("nonl-huge.txt", "C".repeat(200 * 1024));
    expect(await headScan(p, (l) => (seen.push(l), true), { lineCapChars: 4096 })).toBe(false);
    expect(seen).toEqual([]); // never buffered the whole thing to hand over
  });
});

describe("GET /api/session-titles", () => {
  // Its own store + server: this suite points message rows at hand-written
  // transcripts, which must never land in fixtures/projects (that tree is
  // scanned with exact-count assertions above and in scan.test.ts).
  let tdir: string;
  let tstore: SqliteStore;
  let trunning: RunningServer;
  let tbase: string;

  const trow = (over: Partial<UsageRow> & { messageId: string }): UsageRow => ({
    dedupKey: `${over.messageId} req`,
    requestId: "req",
    timestamp: "2026-07-20T10:00:00.000Z",
    model: "claude-opus-4-8",
    project: "/Users/rune/source/private/torrent-manager",
    sessionId: "t-a",
    sourceFile: "/nowhere.jsonl",
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
    ...over,
  });

  const tget = async (path: string) => {
    const r = await fetch(tbase + path);
    return { status: r.status, body: await r.json() };
  };
  const userLine = (o: { sessionId: string; uuid: string; content: unknown }) =>
    JSON.stringify({
      type: "user",
      sessionId: o.sessionId,
      uuid: o.uuid,
      timestamp: "2026-07-20T10:00:00.000Z",
      message: { role: "user", content: o.content },
    }) + "\n";

  // 250 chars of prose: past the stored 120-char title cap, inside the 300-char
  // default of this route — the exact gap the route exists to close.
  const LONG_PROMPT = "Refactor the session list ".repeat(10).trim().slice(0, 250);

  beforeAll(async () => {
    tdir = mkdtempSync(join(tmpdir(), "agent-usage-titles-"));
    tstore = new SqliteStore(join(tdir, "t.db"), { host: "test-host" });

    // A plain session with one long typed prompt.
    const plain = join(tdir, "plain.jsonl");
    writeFileSync(plain, userLine({ sessionId: "t-plain", uuid: "p1", content: LONG_PROMPT }));
    tstore.upsert(trow({ messageId: "p", sessionId: "t-plain", sourceFile: plain }));

    // A RESUMED session: two files. The resumed segment holds the newest
    // activity, the original file holds the prompt the session was opened with —
    // and the original is ALSO the longer-running file, so the MAX-ordered file
    // list has the resumed one first and the original NOT last.
    const orig = join(tdir, "resumed-original.jsonl");
    const resumed = join(tdir, "resumed-later.jsonl");
    const between = join(tdir, "resumed-middle.jsonl");
    writeFileSync(orig, userLine({ sessionId: "t-resumed", uuid: "o1", content: "the original first prompt" }));
    writeFileSync(between, userLine({ sessionId: "t-resumed", uuid: "b1", content: "a middle segment prompt" }));
    writeFileSync(resumed, userLine({ sessionId: "t-resumed", uuid: "r1", content: "the resumed segment prompt" }));
    // orig runs 09:00-15:00, between 10:00-11:00, resumed 16:00-17:00.
    tstore.upsert(trow({ messageId: "o1", sessionId: "t-resumed", sourceFile: orig, timestamp: "2026-07-20T09:00:00.000Z" }));
    tstore.upsert(trow({ messageId: "o2", sessionId: "t-resumed", sourceFile: orig, timestamp: "2026-07-20T15:00:00.000Z" }));
    tstore.upsert(trow({ messageId: "b1", sessionId: "t-resumed", sourceFile: between, timestamp: "2026-07-20T10:00:00.000Z" }));
    tstore.upsert(trow({ messageId: "b2", sessionId: "t-resumed", sourceFile: between, timestamp: "2026-07-20T11:00:00.000Z" }));
    tstore.upsert(trow({ messageId: "r1", sessionId: "t-resumed", sourceFile: resumed, timestamp: "2026-07-20T16:00:00.000Z" }));

    // A readable transcript with NOT ONE typed prose line: tool-result and
    // XML-ish noise only. Must be ABSENT from the map, never "".
    const noise = join(tdir, "noise.jsonl");
    writeFileSync(
      noise,
      userLine({ sessionId: "t-noise", uuid: "n1", content: "<local-command-stdout>Set model</local-command-stdout>" }) +
        userLine({ sessionId: "t-noise", uuid: "n2", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] }) +
        userLine({ sessionId: "t-noise", uuid: "n3", content: "[Request interrupted by user]" }),
    );
    tstore.upsert(trow({ messageId: "n", sessionId: "t-noise", sourceFile: noise }));

    // Indexed file that no longer exists on disk.
    tstore.upsert(trow({ messageId: "g", sessionId: "t-gone", sourceFile: join(tdir, "vanished.jsonl") }));

    // Subagent rows only: no main-loop file to scan at all.
    tstore.upsert(
      trow({ messageId: "s", sessionId: "t-sub", sourceFile: join(tdir, "agent-a1.jsonl"), agentId: "a1" }),
    );

    // A file whose only line has NO final newline. The route's hand-copied
    // scanner dropped `collectAgentPromptPreview`'s trailing-line branch, so
    // this yielded no title at all until both went through `headScan`.
    const noNl = join(tdir, "no-final-newline.jsonl");
    writeFileSync(
      noNl,
      userLine({ sessionId: "t-nonl", uuid: "w1", content: "a single line with no final newline" }).trimEnd(),
    );
    tstore.upsert(trow({ messageId: "w", sessionId: "t-nonl", sourceFile: noNl }));

    // A pasted image: the typed prompt shares its LINE with a base64 blob, so
    // the line is far larger than the head budget even though it sits at the
    // very front of the file. Measured shape (session e3f55c27): the first
    // typed line starts at byte offset 1452 and is 512 KB long — the old
    // scanner bailed out mid-line and the session got no title.
    const bigLine = join(tdir, "bigline.jsonl");
    writeFileSync(
      bigLine,
      userLine({
        sessionId: "t-big",
        uuid: "z0",
        content: [{ type: "tool_result", tool_use_id: "t", content: "x".repeat(1400) }],
      }) +
        userLine({
          sessionId: "t-big",
          uuid: "z1",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "B".repeat(400 * 1024) } },
            { type: "text", text: "the prompt that shared a line with a pasted image" },
          ],
        }),
    );
    tstore.upsert(trow({ messageId: "z", sessionId: "t-big", sourceFile: bigLine }));

    // Three sessions WITH a stored title, the way the ingest left them.
    // t-peerfirst: a peer ping sits ahead of the typed prompt the store titled
    // the session from before peers were a source (34e229d1's shape).
    const peerFirst = join(tdir, "peer-first.jsonl");
    writeFileSync(
      peerFirst,
      JSON.stringify({
        type: "user",
        isMeta: true,
        sessionId: "t-peerfirst",
        uuid: "pf0",
        timestamp: "2026-07-20T09:59:00.000Z",
        origin: { kind: "peer", name: "other", body: "a peer ping that came first" },
        message: {
          role: "user",
          content: '<cross-session-message from-name="other">\na peer ping that came first\n</cross-session-message>',
        },
      }) +
        "\n" +
        userLine({ sessionId: "t-peerfirst", uuid: "pf1", content: "the typed title" }),
    );
    tstore.upsert(trow({ messageId: "pf", sessionId: "t-peerfirst", sourceFile: peerFirst }));
    tstore.upsertSessionMeta({ sessionId: "t-peerfirst", title: "the typed title", createdAt: "t" });
    // t-cut: a stored title cut at 120 chars, which the head line extends.
    const cut = join(tdir, "cut.jsonl");
    writeFileSync(cut, userLine({ sessionId: "t-cut", uuid: "c1", content: LONG_PROMPT }));
    tstore.upsert(trow({ messageId: "c", sessionId: "t-cut", sourceFile: cut }));
    tstore.upsertSessionMeta({
      sessionId: "t-cut",
      title: LONG_PROMPT.slice(0, 119) + "…",
      createdAt: "t",
    });
    // t-renamed: listed by its `/rename` name, which no head line may replace.
    const renamed = join(tdir, "renamed.jsonl");
    writeFileSync(renamed, userLine({ sessionId: "t-renamed", uuid: "rn1", content: "short prompt, then more" }));
    tstore.upsert(trow({ messageId: "rn", sessionId: "t-renamed", sourceFile: renamed }));
    tstore.upsertSessionMeta({ sessionId: "t-renamed", title: "short prompt", createdAt: "t" });
    tstore.upsertCustomTitle("t-renamed", "a-chosen-name");
    // t-renamed-same: a `/rename` name that equals the prompt title is still
    // the name the list shows.
    const renamedSame = join(tdir, "renamed-same.jsonl");
    writeFileSync(renamedSame, userLine({ sessionId: "t-renamed-same", uuid: "rs1", content: "same words, then more" }));
    tstore.upsert(trow({ messageId: "rs", sessionId: "t-renamed-same", sourceFile: renamedSame }));
    tstore.upsertSessionMeta({ sessionId: "t-renamed-same", title: "same words", createdAt: "t" });
    tstore.upsertCustomTitle("t-renamed-same", "same words");
    // t-cmdhead: the head opens with a typed `/review` command, the store holds
    // a later typed line (#213's shape) — the upgrade #213 shipped.
    const cmdHead = join(tdir, "cmd-head.jsonl");
    writeFileSync(
      cmdHead,
      userLine({
        sessionId: "t-cmdhead",
        uuid: "ch1",
        content: "<command-name>/review</command-name>\n<command-args>PR 213 with care</command-args>",
      }) + userLine({ sessionId: "t-cmdhead", uuid: "ch2", content: "a later typed line" }),
    );
    tstore.upsert(trow({ messageId: "ch", sessionId: "t-cmdhead", sourceFile: cmdHead }));
    tstore.upsertSessionMeta({ sessionId: "t-cmdhead", title: "a later typed line", createdAt: "t" });
    // t-peertitled: titled FROM its peer head (cut), which the head extends.
    const peerTitled = join(tdir, "peer-titled.jsonl");
    writeFileSync(
      peerTitled,
      JSON.stringify({
        type: "user",
        isMeta: true,
        sessionId: "t-peertitled",
        uuid: "pt0",
        timestamp: "2026-07-20T09:59:00.000Z",
        origin: { kind: "peer", name: "other", body: LONG_PROMPT },
        message: {
          role: "user",
          content: `<cross-session-message from-name="other">\n${LONG_PROMPT}\n</cross-session-message>`,
        },
      }) + "\n",
    );
    tstore.upsert(trow({ messageId: "pt", sessionId: "t-peertitled", sourceFile: peerTitled }));
    tstore.upsertSessionMeta({
      sessionId: "t-peertitled",
      title: LONG_PROMPT.slice(0, 119) + "…",
      createdAt: "t",
    });

    // A session in ANOTHER project, to exercise ?project= scoping.
    const other = join(tdir, "other.jsonl");
    writeFileSync(other, userLine({ sessionId: "t-other", uuid: "x1", content: "a prompt in another project" }));
    tstore.upsert(
      trow({
        messageId: "x",
        sessionId: "t-other",
        sourceFile: other,
        project: "/Users/rune/source/private/aksje-trader",
      }),
    );

    trunning = await startServer({
      heartbeatPath: null,
      store: tstore,
      port: 0,
      host: "127.0.0.1",
      roots: [],
      rateLimitsDir: join(tdir, "no-ratelimits"),
    });
    tbase = `http://127.0.0.1:${trunning.port}`;
  });

  afterAll(() => {
    trunning.stop();
    tstore.close();
    rmSync(tdir, { recursive: true, force: true });
  });

  test("returns the first typed prompt per session, past the stored title cap", async () => {
    const { status, body } = await tget("/api/session-titles");
    expect(status).toBe(200);
    expect(body.project).toBeNull();
    expect(body.titles["t-plain"]).toBe(LONG_PROMPT);
    // The whole point: longer than what session_meta.title could have held.
    expect(body.titles["t-plain"].length).toBeGreaterThan(120);
  });

  test("scans the earliest-STARTING file, not the newest-activity one", async () => {
    const { body } = await tget("/api/session-titles");
    expect(body.titles["t-resumed"]).toBe("the original first prompt");
    // Not the resumed segment (files[0] of the MAX-ordered list)...
    expect(body.titles["t-resumed"]).not.toBe("the resumed segment prompt");
    // ...and not the file whose activity merely ENDED first, which is what
    // files[files.length - 1] would have handed over.
    expect(body.titles["t-resumed"]).not.toBe("a middle segment prompt");
  });

  test("a session with no typed prose line is ABSENT from the map, not empty", async () => {
    const { body } = await tget("/api/session-titles");
    expect("t-noise" in body.titles).toBe(false);
    expect(body.titles["t-noise"]).toBeUndefined();
    // Same for a vanished file and a session with no main-loop transcript: a row
    // keeps its stored title, which is the status quo, not an error.
    expect("t-gone" in body.titles).toBe(false);
    expect("t-sub" in body.titles).toBe(false);
    // Every value present is non-empty prose.
    for (const v of Object.values(body.titles)) {
      expect(typeof v).toBe("string");
      expect((v as string).length).toBeGreaterThan(0);
    }
  });

  test("#213's upgrade holds; a peer head never replaces a typed title; a renamed session is skipped", async () => {
    const { body } = await tget("/api/session-titles");
    // A cut title the head extends, and a `/command` head over a later typed
    // line: both upgrade, as on main.
    expect(body.titles["t-cut"]).toBe(LONG_PROMPT);
    expect(body.titles["t-cmdhead"]).toBe("/review PR 213 with care");
    // A peer head upgrades the title it produced...
    expect(body.titles["t-peertitled"]).toBe(LONG_PROMPT);
    // ...and never one the user typed: the row keeps it.
    expect("t-peerfirst" in body.titles).toBe(false);
    // The list shows these by name, equal to the prompt title or not.
    expect("t-renamed" in body.titles).toBe(false);
    expect("t-renamed-same" in body.titles).toBe(false);
  });

  test("a transcript whose only line has no final newline still yields a title", async () => {
    const { body } = await tget("/api/session-titles");
    expect(body.titles["t-nonl"]).toBe("a single line with no final newline");
  });

  test("a typed line bigger than the head budget is read to its end", async () => {
    const { body } = await tget("/api/session-titles");
    expect(body.titles["t-big"]).toBe("the prompt that shared a line with a pasted image");
  });

});

describe("resolveSourceFile", () => {

  test("a relative key resolves against the GIVEN base", () => {
    expect(resolveSourceFile("/base", "data/remote/macpro/x.jsonl")).toBe(
      "/base/data/remote/macpro/x.jsonl",
    );
  });

  test("a key that would escape the base is unresolvable", () => {
    // The same plain-path rule the migration applies before it rewrites a key
    // and the store applies before it writes one — all three have to agree on
    // what a stored key may say, or the read side reaches somewhere the write
    // side would have refused.
    expect(resolveSourceFile("/base", "../etc/passwd")).toBeNull();
    expect(resolveSourceFile("/base", "a/../../b.jsonl")).toBeNull();
    expect(resolveSourceFile("/base", "./x.jsonl")).toBeNull();
    expect(resolveSourceFile("/base", "")).toBeNull();
    // A `..` INSIDE a segment name is just a filename, not a traversal.
    expect(resolveSourceFile("/base", "a..b/x.jsonl")).toBe("/base/a..b/x.jsonl");
  });

  test("a relative key with no base is unresolvable — never a cwd guess", () => {
    expect(resolveSourceFile(undefined, "data/remote/macpro/x.jsonl")).toBeNull();
    // Specifically NOT the old behaviour, which would have produced this:
    expect(resolveSourceFile(undefined, "rel.jsonl")).not.toBe(
      join(process.cwd(), "rel.jsonl"),
    );
  });

  test("an unresolvable key is a missing file to the readers, not a throw", async () => {
    // headScan is the exported half of the four; the others share the helper.
    expect(await headScan("data/remote/macpro/nope.jsonl", () => true)).toBe(false);
    const d = await collectAgentDetail("data/remote/macpro/nope.jsonl", "s", "a");
    expect(d.available).toBe(false);
  });
});

describe("the [plans] tick line", () => {
  const state = {
    planCount: 178,
    attributedCount: 279,
    rowCount: 178,
    // Today's measured steady state on the deployed server, and inside the
    // 2026-09-05 budgets by construction: p50 221 / 670 ms over the last 1,440
    // `[plans]` ticks. These moved with the budgets — at 90 / 370 the "quiet"
    // case was a pair the server had stopped producing, so it could not have
    // caught a budget set below the steady state.
    indexMs: 221,
    rollupMs: 670,
    rollupError: null as string | null,
    boot: false,
  };
  const counts = "178 plans, 279 sessions attributed, 178 rows";

  test("a FAILED refresh always prints, however still the counts are", () => {
    // The failure mode this exists for: `refresh` swallows the throw (right —
    // the ingest loop must survive it), the counts do not move because the warm
    // payload is the last good one, and the deduped log therefore printed
    // nothing at all while the rollup failed every tick for an hour.
    const failed = planTickLine(
      { ...state, rollupMs: null, rollupError: "SqliteError: database is locked" },
      counts,
    )!;
    expect(failed.line).toContain("rollup FAILED: SqliteError: database is locked");
    expect(failed.line).toContain("rollup — ms");
  });
});

describe("GET /api/pipeline", () => {
  // The shipping-pipeline ledger over HTTP. The fixture scanner above does not
  // wire the pipeline sinks (they are opt-in, per `makeScanner`), so this seeds
  // the two events the route has to turn into one merge row — which also keeps
  // the assertion independent of whatever the transcript fixtures happen to say.
  const PIPE_SESSION = "s_pipeline_route";
  const at = (sec: number) =>
    new Date(Date.parse("2026-08-06T12:00:00.000Z") + sec * 1000).toISOString();

  // THE CLOCK IS PINNED a day after the fixture. The route clamps every window
  // to now − 90 days, so against the real clock this fixture fell below the
  // floor on 2026-11-04, and after 2026-10-27 no window the route can serve
  // opens before the rules were standardized. The server runs in-process, so
  // the route reads this `Date.now()`.
  const PIPE_NOW = Date.parse("2026-08-07T12:00:00.000Z");
  let pinned: { mockRestore(): void } | undefined;
  beforeEach(() => {
    pinned = spyOn(Date, "now").mockReturnValue(PIPE_NOW);
  });
  afterEach(() => pinned?.mockRestore());

  beforeAll(() => {
    const base = {
      host: "test-host",
      sessionId: PIPE_SESSION,
      seq: 0,
      project: "/repo",
      repo: "/repo",
      markersVersion: 2,
      prNumber: null as number | null,
    };
    store.upsertPipelineEvent({
      ...base,
      uuid: "route-m1",
      toolUseId: "route-tu1",
      timestamp: at(0),
      kind: "merge-cmd",
      prNumber: 77,
      quote: "gh pr merge 77 --squash",
    });
    store.upsertPipelineEvent({
      ...base,
      uuid: "route-m2",
      toolUseId: "route-tu1",
      timestamp: at(4),
      kind: "merge-ok",
      prNumber: 77,
      quote: "deadbee Something (#77)",
    });
    store.upsertPipelineEvent({
      ...base,
      uuid: "route-g1",
      toolUseId: "",
      timestamp: at(-30),
      kind: "gate-review-floor",
      quote: "Review floor: satisfied — code-reviewer",
    });
  });

  test("serves the ledger, the compliance counts and the confirmation caveat", async () => {
    const r = await get(`/api/pipeline?since=${at(-3600)}`);
    expect(r.status).toBe(200);
    const body = r.body as any;
    expect(body.since).toBe(at(-3600));
    expect(body.windowSec).toBe(1200);
    expect(body.afterPenalty).toBe(2);
    // Absence of a confirmation must never be readable as "not merged".
    expect(body.confirmCaveat).toMatch(/git fetch/);
    const merge = body.merges.find((m: any) => m.prNumber === 77);
    expect(merge.state).toBe("merged");
    expect(merge.gates["gate-review-floor"].deltaSec).toBe(-30);
    expect(merge.silentUnreviewed).toBe(false);
    expect(body.compliance.merges).toBeGreaterThanOrEqual(1);
  });

  test("?days= is clamped, and a pre-standardization window says so", async () => {
    // `?days=365` reported 666 "silently unreviewed" merges on the production
    // corpus, essentially all of them from before these gate phrases were
    // mandated. The clamp is the guard; the flag is the caveat for what is left.
    const r = await get("/api/pipeline?days=999");
    expect(r.status).toBe(200);
    const body = r.body as any;
    const days = (Date.now() - Date.parse(body.since)) / 86_400_000;
    expect(days).toBeLessThan(91);
    expect(days).toBeGreaterThan(89);
    // The boundary is an INSTANT — Europe/Oslo midnight, i.e. 22:00Z the day
    // before — beside the local date the client prints.
    expect(body.rulesStandardized).toBe("2026-07-29T22:00:00.000Z");
    expect(body.rulesStandardizedDate).toBe("2026-07-30");
    // ...and the campaign line's own, LATER boundary beside it, pinned the same
    // way and for the same reason: the bundle's window gate reads the constant
    // while an API consumer reads this field, so an unpinned one is a boundary
    // two readers can disagree about. LITERALS, not the imported constants —
    // asserting a served value against the very constant that fills it is a
    // tautology that survives any change to the boundary.
    expect(body.campaignPhraseStandardized).toBe("2026-08-06T22:00:00.000Z");
    expect(body.campaignPhraseStandardizedDate).toBe("2026-08-07");
    expect(typeof body.preStandardization).toBe("boolean");

    const old = await get("/api/pipeline?since=2026-01-01");
    expect((old.body as any).preStandardization).toBe(true);
    const recent = await get("/api/pipeline?since=2026-08-01");
    expect((recent.body as any).preStandardization).toBe(false);
    // The two hours the bare-date comparison used to get wrong: a window opening
    // at Oslo midnight on the 30th is NOT pre-standardization.
    const boundary = await get("/api/pipeline?since=2026-07-29T22:00:00Z");
    expect((boundary.body as any).preStandardization).toBe(false);
    const justBefore = await get("/api/pipeline?since=2026-07-29T21:59:00Z");
    expect((justBefore.body as any).preStandardization).toBe(true);
  });

  test("?since= is held to the SAME floor as ?days=, not a way around it", async () => {
    // `?since=` is authoritative over `?days=`, which had quietly made it a way
    // past the clamp `?days=` is held to: `?since=1970-01-01` returned 1012
    // merges in 802 KB (1.4 s) with an unbounded campaignUsage IN-query behind
    // it — and reported the pre-standardization numbers the clamp exists to keep
    // off the page. Clamped rather than 400'd: a very old `since` is also how a
    // reader asks for everything, and the floor is the honest answer.
    const r = await get("/api/pipeline?since=1970-01-01");
    expect(r.status).toBe(200);
    const days = (Date.now() - Date.parse((r.body as any).since)) / 86_400_000;
    expect(days).toBeLessThan(91);
    expect(days).toBeGreaterThan(89);
    // A `since` INSIDE the floor is still honoured to the second.
    const inside = await get(`/api/pipeline?since=${at(-3600)}`);
    expect((inside.body as any).since).toBe(at(-3600));
  });

  test("an EXPANDED-YEAR ?since= is compared as an instant, not as a string", async () => {
    // The clamp compared two ISO strings, and ISO 8601's expanded-year form
    // starts with `+`, which sorts BELOW every digit. So the largest instant
    // JavaScript can represent read as older than the floor, got clamped to it,
    // and the widest possible window answered with the whole 90 days — the exact
    // inverse of the clamp's job. `Date.parse` compares the instants.
    const r = await get("/api/pipeline?since=%2B275760-09-13");
    expect(r.status).toBe(200);
    expect(Date.parse((r.body as any).since)).toBeGreaterThan(Date.now());
    expect((r.body as any).merges).toEqual([]);
  });

  test("an unparseable ?since= is a 400, not a confident report", async () => {
    const r = await get("/api/pipeline?since=last%20tuesday");
    expect(r.status).toBe(400);
    // The message is the SHARED parser's, which is the point: the route and the
    // CLI reject the same strings with the same words.
    expect((r.body as any).error).toMatch(/is not a date/);
  });

  test("campaign cards carry the dispatch census the ledger cannot know", async () => {
    // The ledger is built from marker events and knows nothing about tokens or
    // subagents; the route joins them from the same attribution the Agents tab
    // reads. Seeded here as its own campaign session so the assertion does not
    // depend on what the transcript fixtures happen to contain.
    const CAMP = "s_pipeline_campaign";
    const base2 = {
      host: "test-host",
      sessionId: CAMP,
      seq: 0,
      project: "/repo",
      repo: "/repo",
      markersVersion: 2,
      prNumber: null as number | null,
    };
    store.upsertPipelineEvent({
      ...base2,
      uuid: "camp-m1",
      toolUseId: "camp-tu1",
      timestamp: at(10),
      kind: "merge-cmd",
      prNumber: 91,
      quote: "gh pr merge 91 --squash",
    });
    store.upsertPipelineEvent({
      ...base2,
      uuid: "camp-m2",
      toolUseId: "camp-tu1",
      timestamp: at(14),
      kind: "merge-ok",
      prNumber: 91,
      quote: "cafef00d Something else (#91)",
    });
    store.upsertPipelineEvent({
      ...base2,
      uuid: "camp-g1",
      toolUseId: "",
      timestamp: at(-20),
      kind: "gate-campaign",
      prNumber: 2,
      quote: "campaign gate PR 2/4: reviewed by code-reviewer, incl. empirical",
    });
    store.upsert({
      dedupKey: "camp-sub-1",
      messageId: "camp-sub-1",
      requestId: "req_camp",
      timestamp: at(5),
      model: "claude-opus-4-8",
      project: "/repo",
      sessionId: CAMP,
      sourceFile: "/tmp/camp.jsonl",
      input: 1000,
      output: 50,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      agentId: "camp-agent-1",
    });
    store.upsertLink({
      toolUseId: "camp-link-1",
      agentType: "opus-implementer",
      agentId: "camp-agent-1",
    });

    const r = await get(`/api/pipeline?since=${at(-3600)}`);
    const card = (r.body as any).campaigns.find((c: any) => c.sessionId === CAMP);
    expect(card.merges).toBe(1);
    expect(card.campaignIndex).toBe(2);
    expect(card.campaignTotal).toBe(4);
    expect(card.census).toEqual([
      {
        agentType: "opus-implementer",
        dispatches: 1,
        models: ["claude-opus-4-8"],
        // The per-model weights `models` is ordered by — see `CampaignCensusRow`.
        modelTokens: { "claude-opus-4-8": 1050 },
        totalTokens: 1050,
        costUSD: expect.any(Number),
      },
    ]);
    expect(card.totalTokens).toBe(1050);
    expect(typeof card.findings).toBe("number");
    // NO EFFORT anywhere in the payload: it is never persisted, and a card that
    // grew an effort column would be a column nothing can fill.
    expect(JSON.stringify(card)).not.toContain("effort");
  });

});

/**
 * THE SERVE PROCESS RUNS THE `merge_confirm` REFRESH (v15, round-11 R11-3).
 *
 * Only the CLI called the refresher until v15, and the mini's table was last
 * written on 2026-08-07. This drives the deployed path end to end: a stored
 * merge command, a real git checkout carrying its squash commit, and a server
 * start whose first tick writes the confirmation without anyone asking.
 */
describe("serve writes merge_confirm off its ingest tick (v15)", () => {
  test("a server start confirms a merge from the local checkout", async () => {
    const sdir = mkdtempSync(join(tmpdir(), "agent-usage-serveconfirm-"));
    const repo = join(sdir, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-C", repo, ...args], {
        env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
      });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "Ship the thing (#7)");
    const sstore = new SqliteStore(join(sdir, "s.db"), { host: "test-host" });
    sstore.upsertPipelineEvent({
      host: "test-host",
      sessionId: "s1",
      uuid: "u1",
      timestamp: new Date().toISOString(),
      project: repo,
      kind: "merge-cmd",
      seq: 0,
      toolUseId: "tu1",
      prNumber: 7,
      repo,
      quote: "gh pr merge 7 --squash",
      markersVersion: 15,
    });
    const srv = await startServer({
      store: sstore,
      port: 0,
      host: "127.0.0.1",
      rateLimitsDir: join(sdir, "no-ratelimits"),
      heartbeatPath: null,
      intervalMinutes: 0,
    });
    try {
      // The tick FIRED the refresh and returned; git runs on the event loop.
      const deadline = Date.now() + 10_000;
      let confirmed: { pr_number: number; subject: string }[] = [];
      while (Date.now() < deadline) {
        confirmed = sstore.db
          .query("SELECT pr_number, subject FROM merge_confirm")
          .all() as typeof confirmed;
        if (confirmed.length) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(confirmed).toEqual([{ pr_number: 7, subject: "Ship the thing (#7)" }]);
    } finally {
      srv.stop();
      sstore.close();
      rmSync(sdir, { recursive: true, force: true });
    }
  });
});

/**
 * ...and a tick that THROWS still fires it (v15 fix round 1). Every stage on
 * the tick guards itself, so the throw here is the one a guard cannot absorb:
 * the ingest catch's own `console.error` failing (EPIPE on a closed stderr).
 */
describe("a tick that throws still fires the merge_confirm refresh (v15 fix round 1)", () => {
  test("the refresh runs in the tick's finally", async () => {
    const sdir = mkdtempSync(join(tmpdir(), "agent-usage-throwconfirm-"));
    const repo = join(sdir, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-C", repo, ...args], {
        env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
      });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "Ship the thing (#8)");
    mkdirSync(join(sdir, "tree"));
    const sstore = new SqliteStore(join(sdir, "s.db"), { host: "test-host" });
    sstore.upsertPipelineEvent({
      host: "test-host",
      sessionId: "s1",
      uuid: "u1",
      timestamp: new Date().toISOString(),
      project: repo,
      kind: "merge-cmd",
      seq: 0,
      toolUseId: "tu1",
      prNumber: 8,
      repo,
      quote: "q",
      markersVersion: 15,
    });
    // Tick 1 is clean and its refresh finds the repo list locked, so the
    // refresher is still due on tick 2 — the tick that throws.
    const realKeys = sstore.pipelineRepoKeys.bind(sstore);
    let keyCalls = 0;
    sstore.pipelineRepoKeys = (...a: Parameters<typeof realKeys>) => {
      if (++keyCalls === 1) throw new Error("database is locked (fixture)");
      return realKeys(...a);
    };
    let ingests = 0;
    const realError = console.error;
    console.error = (...a: unknown[]) => {
      if (a[0] === "ingest failed:" && ingests >= 2) throw new Error("EPIPE (fixture)");
      realError(...a);
    };
    const srv = await startServer({
      store: sstore,
      port: 0,
      host: "127.0.0.1",
      roots: [{ dir: join(sdir, "tree"), host: "test-host" }],
      rateLimitsDir: join(sdir, "no-ratelimits"),
      heartbeatPath: null,
      intervalMinutes: 0.02,
      onIngest: () => {
        if (++ingests >= 2) throw new Error("ingest logger refused (fixture)");
      },
    });
    try {
      const deadline = Date.now() + 3_000;
      let confirmed: { pr_number: number }[] = [];
      while (Date.now() < deadline) {
        confirmed = sstore.db.query("SELECT pr_number FROM merge_confirm").all() as typeof confirmed;
        if (confirmed.length) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(ingests).toBeGreaterThanOrEqual(2);
      expect(confirmed).toEqual([{ pr_number: 8 }]);
    } finally {
      console.error = realError;
      srv.stop();
      sstore.close();
      rmSync(sdir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("session names on the live side: the notifier and the boot warm", () => {
  test("a fold that fires reads the folder set once, and not at all when the caller holds it", () => {
    const calls: string[] = [];
    const sent: { event: string; title: string | null; project: string | null }[] = [];
    const deps = {
      notifier: {
        enabled: true,
        forward: (p: { event: string; title: string | null; project: string | null }) => (
          sent.push({ event: p.event, title: p.title, project: p.project }), true
        ),
      },
      store: {
        sessionOrigin: () => (calls.push("origin"), { project: "/x/muninn", host: null }),
        folderNameTest: () => (calls.push("folders"), (n: string) => n === "muninn"),
      },
    };
    const T = 1_800_000_000_000;
    const rec = {
      host: "mini",
      sessionId: "s",
      latest: { sessionName: "muninn" },
      eventTitle: null,
    } as unknown as HeartbeatRecord;
    // Both events at once: a new attention stamp and an armed done hint.
    const next = {
      ...emptyLiveState(T),
      needsAttentionAtMs: T,
      attentionMessage: "needs you",
      finishedHintUntilMs: T + FINISHED_HINT_WINDOW_MS,
    };
    forwardFiredEvents(deps as never, rec, emptyLiveState(T - 1), next, T);
    expect(sent.map((s) => s.event)).toEqual(["needs-attention", "done-hint"]);
    expect(sent.map((s) => s.title)).toEqual([null, null]);
    expect(calls).toEqual(["origin", "folders"]);

    calls.length = 0;
    sent.length = 0;
    forwardFiredEvents(deps as never, rec, emptyLiveState(T - 1), next, T, {
      project: "/x/held",
      isFolderName: () => false,
    });
    expect(sent.map((s) => [s.project, s.title])).toEqual([
      ["/x/held", "muninn"],
      ["/x/held", "muninn"],
    ]);
    expect(calls).toEqual([]);

    // A fold that starts nothing touches nothing.
    forwardFiredEvents(deps as never, rec, next, next, T + 1);
    expect(calls).toEqual([]);
  });
});
