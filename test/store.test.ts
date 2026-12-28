import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { UsageScanner } from "../src/scan";
import {
  AGENT_DESCRIPTION_MAX_CHARS,
  SESSIONS_LIMIT_MAX,
  SqliteStore,
  UNATTRIBUTED_PARENT,
  liveSessionTitle,
  type DelegationRow,
} from "../src/store";
import { costForTokens, priceForModel } from "../src/pricing";
import { PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";
import type { MessageTextRecord, UsageRow } from "../src/parse";
import { ftsIntegrityCheck } from "./fts-integrity";

const ROOTS = new Set([
  "/Users/rune/source/private/torrent-manager",
  "/Users/rune/source/private/aksje-trader",
]);
const scanOpts = { isProjectRoot: (p: string) => ROOTS.has(p) };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-store-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function row(over: Partial<UsageRow> = {}): UsageRow {
  return {
    dedupKey: `${over.messageId ?? "m1"} ${over.requestId ?? ""}`,
    messageId: "m1",
    requestId: "req_1",
    timestamp: "2026-07-03T10:00:00.000Z",
    model: "claude-opus-4-8",
    project: "/Users/rune/source/private/torrent-manager",
    sessionId: "s1",
    sourceFile: "/tmp/a.jsonl",
    input: 100,
    output: 10,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
    ...over,
  };
}

/**
 * A zeroed `Totals`, spelled out in the test rather than imported from
 * `store.ts` — this is the accumulator of an INDEPENDENT derivation, so it must
 * not share a helper with the code it is the oracle for.
 */
function emptyOracleTotals() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    totalTokens: 0,
    costUSD: 0,
    messages: 0,
  };
}

describe("SqliteStore.close", () => {
  test("checkpoints the WAL, so the main file alone carries the data", () => {
    // A LANDMINE WITH A REMOTE SYMPTOM, and this is the pin for it. bun's
    // `db.query()` cache holds 20 statements and `db.close()` finalizes what is
    // still in it; a statement evicted past 20 is finalized by nothing, and
    // closing over a live statement is a DEFERRED close — the connection stays
    // open and the WAL is never checkpointed. What that looks like from outside
    // is a `usage.db` missing whatever the last pass wrote: a bare copy
    // (`cp usage.db /tmp/x.db`, which is how anyone rehearses `make backup`)
    // OPENS at production scale and is quietly short of rows — measured during
    // review, 11,700 of 11,766. Only on a database too young for `wal_autocheckpoint`
    // to have fired does it degenerate into the 4 KB file with no tables in it,
    // which is the shape this test builds because it is the one an assertion can
    // state in a line.
    //
    // Re-measured at the boundary on bun 1.3.10: 20 cached statements close
    // cleanly, 21 do not.
    //
    // THE SHAPE HERE IS THE SHIPPED SHAPE, and that is the point of this test
    // rather than an incidental detail. An earlier version built the store with
    // `{ host }` alone and only upserted, which stays UNDER the cache and so
    // passed against a close that never checkpointed anything. Every real
    // caller goes through `openStore` — `pathBase` and `knownHosts` from the
    // config, which add open-time probes (the `sqlite_master` table check, the
    // host histogram, the foreign-checkout key probes) — and every real caller
    // also READS before it closes. Both are reproduced below, because both are
    // what pushes the process past 20.
    const db = join(dir, "wal.db");
    const store = new SqliteStore(db, {
      host: "mini",
      knownHosts: ["mini", "macpro"],
      pathBase: dir,
    });
    store.upsert(row({ messageId: "m1" }));
    store.upsert(row({ messageId: "m2" }));
    // The reads `ingest` and the serve tick do between the writes and the close.
    expect(store.countByProvider("claude")).toBe(2);
    expect(store.grandTotals().input).toBe(200);
    store.close();

    // The -wal is empty (checkpointed and reset), not merely present.
    expect(statSync(`${db}-wal`).size).toBe(0);

    // ...and the proof that matters, which is a property of the FILE and not of
    // any statement count: the main file, copied alone, is a complete database.
    // Opened read-write, because a WAL-headered file needs to create its -shm
    // and a readonly handle cannot (the same fact PR 2's opencode reader
    // documents).
    const bare = join(dir, "bare.db");
    copyFileSync(db, bare);
    const copy = new Database(bare);
    expect(
      (copy.query("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n,
    ).toBe(2);
    copy.close();
  });

});

describe("SqliteStore.upsert conflict resolution", () => {

  test("older timestamp never clobbers a newer row", () => {
    const store = new SqliteStore(join(dir, "u.db"), { host: "h" });
    // Newer first, then an out-of-order older streaming write arrives.
    store.upsert(row({ timestamp: "2026-07-03T10:00:01.000Z", input: 100 }));
    store.upsert(row({ timestamp: "2026-07-03T10:00:00.000Z", input: 40 }));
    expect(store.count()).toBe(1);
    expect(store.grandTotals().input).toBe(100);
    store.close();
  });

  test("re-upserting identical rows adds 0 new rows (idempotent)", () => {
    const store = new SqliteStore(join(dir, "u.db"), { host: "h" });
    store.upsert(row());
    const before = store.count();
    store.upsert(row());
    store.upsert(row());
    expect(store.count()).toBe(before);
    store.close();
  });

  test("missing requestId dedups via empty-string key (no NULL split)", () => {
    const store = new SqliteStore(join(dir, "u.db"), { host: "h" });
    store.upsert(row({ requestId: null, timestamp: "2026-07-03T10:00:00.000Z", input: 5 }));
    store.upsert(row({ requestId: null, timestamp: "2026-07-03T10:00:01.000Z", input: 7 }));
    expect(store.count()).toBe(1);
    expect(store.grandTotals().input).toBe(7);
    store.close();
  });
});

describe("host column default", () => {
  test("explicit host is stored", () => {
    const store = new SqliteStore(join(dir, "u.db"), { host: "mac-pro" });
    store.upsert(row());
    const r = store.db.query("SELECT host FROM messages").get() as { host: string };
    expect(r.host).toBe("mac-pro");
    store.close();
  });

});

describe("SqliteStore.lastMessageByHost", () => {
  test("reports the NEWEST timestamp per host, and nothing for an empty DB", () => {
    const store = new SqliteStore(join(dir, "u.db"), { host: "mini" });
    expect(store.lastMessageByHost()).toEqual([]);

    store.upsert(row({ messageId: "a", host: "mini", timestamp: "2026-07-03T10:00:00.000Z" }));
    store.upsert(row({ messageId: "b", host: "mini", timestamp: "2026-07-03T12:00:00.000Z" }));
    store.upsert(row({ messageId: "c", host: "macpro", timestamp: "2026-07-02T09:00:00.000Z" }));

    // MAX, not last-written: the newer mini row must win regardless of order,
    // because this is the freshness number an alert is written against.
    expect(
      store.lastMessageByHost().sort((x, y) => x.host.localeCompare(y.host)),
    ).toEqual([
      { host: "macpro", iso: "2026-07-02T09:00:00.000Z" },
      { host: "mini", iso: "2026-07-03T12:00:00.000Z" },
    ]);
    store.close();
  });
});

describe("local-time day bucketing", () => {
  test("a UTC timestamp falling on a different local day buckets locally", () => {
    // Compute a UTC instant that is a different calendar day locally, whatever
    // the test machine's tz. 12:00 local on 2026-07-03 -> take the UTC iso of a
    // moment guaranteed to cross midnight in some direction.
    const localMidday = new Date(2026, 6, 3, 12, 0, 0); // local 2026-07-03
    const iso = localMidday.toISOString(); // may be 07-03 or a neighbor in UTC
    const store = new SqliteStore(join(dir, "d.db"), { host: "h" });
    store.upsert(row({ timestamp: iso, input: 1 }));
    const days = store.dayTotals();
    expect(days).toHaveLength(1);
    // Bucketed by LOCAL date, which is 2026-07-03 by construction.
    expect(days[0]!.date).toBe("2026-07-03");
    store.close();
  });

});

describe("cursor persistence across scanner instances", () => {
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

  test("a fresh scanner reuses persisted cursors and skips unchanged files", () => {
    const proj = join(dir, "projects");
    const sub = join(proj, "p");
    require("node:fs").mkdirSync(sub, { recursive: true });
    const file = join(sub, "a.jsonl");
    writeFileSync(file, line("m1", 10) + line("m2", 20));

    const dbPath = join(dir, "c.db");
    const store1 = new SqliteStore(dbPath, { host: "h" });
    const s1 = new UsageScanner({ ...scanOpts, cursors: store1, rows: store1 });
    s1.scan([proj]);
    expect(store1.count()).toBe(2);
    store1.close();

    // New store + scanner instance over the SAME db: the cursor for the
    // unchanged file is loaded from SQLite, so nothing is re-read and no rows
    // are re-inserted.
    const store2 = new SqliteStore(dbPath, { host: "h" });
    const before = store2.count();
    const s2 = new UsageScanner({ ...scanOpts, cursors: store2, rows: store2 });
    s2.scan([proj]);
    expect(store2.count()).toBe(before); // 0 new rows
    expect(store2.count()).toBe(2);

    // Appending is still picked up by the fresh instance from the saved offset.
    writeFileSync(file, line("m1", 10) + line("m2", 20) + line("m3", 30));
    const later = Date.now() / 1000 + 5;
    utimesSync(file, later, later);
    s2.scan([proj]);
    expect(store2.count()).toBe(3);
    store2.close();
  });
});

describe("aged-out file rows survive re-ingest", () => {
  const line = (id: string) =>
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-07-03T10:00:00.000Z",
      cwd: "/Users/rune/source/private/torrent-manager",
      requestId: `req_${id}`,
      message: {
        id,
        model: "claude-opus-4-8",
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    }) + "\n";

  test("rows from a deleted source file are never removed on re-scan", () => {
    const proj = join(dir, "projects");
    const sub = join(proj, "p");
    require("node:fs").mkdirSync(sub, { recursive: true });
    const aged = join(sub, "old.jsonl");
    const fresh = join(sub, "new.jsonl");
    writeFileSync(aged, line("old1"));
    writeFileSync(fresh, line("new1"));

    const dbPath = join(dir, "a.db");
    const store1 = new SqliteStore(dbPath, { host: "h" });
    const s1 = new UsageScanner({ ...scanOpts, cursors: store1, rows: store1 });
    s1.scan([proj]);
    expect(store1.count()).toBe(2);
    store1.close();

    // Simulate cleanupPeriodDays aging out the old transcript.
    rmSync(aged);

    const store2 = new SqliteStore(dbPath, { host: "h" });
    const s2 = new UsageScanner({ ...scanOpts, cursors: store2, rows: store2 });
    s2.scan([proj]);
    // The aged-out row is still present — rows are never deleted.
    expect(store2.count()).toBe(2);
    const ids = (
      store2.db.query("SELECT message_id FROM messages ORDER BY message_id").all() as {
        message_id: string;
      }[]
    ).map((r) => r.message_id);
    expect(ids).toEqual(["new1", "old1"]);
    store2.close();
  });
});

describe("SqliteStore.recentByProjectModel", () => {
  const SINCE = "2026-07-03T10:00:00.000Z";
  const NOW = "2026-07-03T11:00:00.000Z"; // 60-min window
  const PA = "/Users/rune/source/private/torrent-manager";
  const PB = "/Users/rune/source/private/aksje-trader";

  test("groups by project then model, sorted cost-desc", () => {
    const store = new SqliteStore(join(dir, "r.db"), { host: "h" });
    // Project A: a big Opus spend + a little Sonnet. Project B: only Sonnet.
    store.upsert(row({ messageId: "a", timestamp: "2026-07-03T10:10:00.000Z", project: PA, model: "claude-opus-4-8", input: 100000, output: 20000 }));
    store.upsert(row({ messageId: "b", timestamp: "2026-07-03T10:20:00.000Z", project: PA, model: "claude-sonnet-5", input: 1000, output: 100 }));
    store.upsert(row({ messageId: "c", timestamp: "2026-07-03T10:30:00.000Z", project: PB, model: "claude-sonnet-5", input: 2000, output: 200 }));

    const r = store.recentByProjectModel(SINCE, NOW);
    expect(r.window).toEqual({ sinceIso: SINCE, nowIso: NOW, windowMinutes: 60 });
    // Project A (bigger cost) comes first.
    expect(r.projects.map((p) => p.project)).toEqual([PA, PB]);
    // Within A, Opus (bigger) before Sonnet.
    expect(r.projects[0]!.byModel.map((m) => m.model)).toEqual([
      "claude-opus-4-8",
      "claude-sonnet-5",
    ]);
    // Project totals fold both models.
    expect(r.projects[0]!.tokens).toBe(100000 + 20000 + 1000 + 100);
    store.close();
  });

  test("folds cost per (project, model) via costForTokens; window models total", () => {
    const store = new SqliteStore(join(dir, "r.db"), { host: "h" });
    const t = { input: 5000, output: 800, cacheRead: 3000, cacheWrite5m: 200, cacheWrite1h: 10 };
    store.upsert(row({ messageId: "a", timestamp: "2026-07-03T10:10:00.000Z", project: PA, model: "claude-opus-4-8", ...t }));
    store.upsert(row({ messageId: "b", timestamp: "2026-07-03T10:20:00.000Z", project: PB, model: "claude-opus-4-8", ...t }));

    const r = store.recentByProjectModel(SINCE, NOW);
    const per = costForTokens("claude-opus-4-8", t);
    expect(r.projects[0]!.byModel[0]!.costUSD).toBeCloseTo(per, 10);
    // The window model totals aggregate across projects.
    expect(r.models).toHaveLength(1);
    expect(r.models[0]!.model).toBe("claude-opus-4-8");
    expect(r.models[0]!.costUSD).toBeCloseTo(per * 2, 10);
    store.close();
  });

  test("filter is inclusive on both ends; out-of-window rows are excluded", () => {
    const store = new SqliteStore(join(dir, "r.db"), { host: "h" });
    store.upsert(row({ messageId: "before", timestamp: "2026-07-03T09:59:00.000Z", project: PA }));
    store.upsert(row({ messageId: "atSince", timestamp: SINCE, project: PA }));
    store.upsert(row({ messageId: "atNow", timestamp: NOW, project: PA }));
    store.upsert(row({ messageId: "after", timestamp: "2026-07-03T11:01:00.000Z", project: PA }));

    const r = store.recentByProjectModel(SINCE, NOW);
    // Only the two boundary rows count (110 tokens each = 220).
    expect(r.projects).toHaveLength(1);
    expect(r.projects[0]!.tokens).toBe(220);
    const modelSum = r.models.reduce((n, m) => n + m.tokens, 0);
    expect(modelSum).toBe(220);
    store.close();
  });

  test("an unpriced model contributes tokens but $0 cost (activity != priced)", () => {
    // The client distinguishes "no activity" from "nothing priced" using this:
    // a project can have real tokens while its cost is 0 (unknown/unpriced model).
    const store = new SqliteStore(join(dir, "r.db"), { host: "h" });
    store.upsert(row({ messageId: "u", timestamp: "2026-07-03T10:10:00.000Z", project: PA, model: "made-up-model-x", input: 1000, output: 100 }));
    const r = store.recentByProjectModel(SINCE, NOW);
    expect(r.projects).toHaveLength(1);
    expect(r.projects[0]!.tokens).toBe(1100);
    expect(r.projects[0]!.costUSD).toBe(0); // unpriced → $0
    expect(r.models[0]!.tokens).toBe(1100);
    expect(r.models[0]!.costUSD).toBe(0);
    store.close();
  });

  test("empty window yields no projects or models", () => {
    const store = new SqliteStore(join(dir, "r.db"), { host: "h" });
    store.upsert(row({ messageId: "old", timestamp: "2026-07-03T09:00:00.000Z", project: PA }));
    const r = store.recentByProjectModel(SINCE, NOW);
    expect(r.projects).toEqual([]);
    expect(r.models).toEqual([]);
    store.close();
  });

  test("project filter restricts the fold to one project", () => {
    const store = new SqliteStore(join(dir, "r.db"), { host: "h" });
    // Two projects, mixed models; plus an out-of-window PA row that must not count.
    store.upsert(row({ messageId: "a1", timestamp: "2026-07-03T10:10:00.000Z", project: PA, model: "claude-opus-4-8", input: 100000, output: 20000 }));
    store.upsert(row({ messageId: "a2", timestamp: "2026-07-03T10:20:00.000Z", project: PA, model: "claude-sonnet-5", input: 1000, output: 100 }));
    store.upsert(row({ messageId: "b1", timestamp: "2026-07-03T10:30:00.000Z", project: PB, model: "claude-sonnet-5", input: 2000, output: 200 }));
    store.upsert(row({ messageId: "aOld", timestamp: "2026-07-03T09:00:00.000Z", project: PA, model: "claude-opus-4-8", input: 500, output: 50 }));

    const r = store.recentByProjectModel(SINCE, NOW, PA);
    // Only PA appears — PB is filtered out even though it has in-window activity.
    expect(r.projects.map((p) => p.project)).toEqual([PA]);
    // Both PA models are grouped; the out-of-window PA row is excluded.
    expect(r.projects[0]!.byModel.map((m) => m.model)).toEqual([
      "claude-opus-4-8",
      "claude-sonnet-5",
    ]);
    expect(r.projects[0]!.tokens).toBe(100000 + 20000 + 1000 + 100);
    // Cost fold matches costForTokens over each PA (project, model) group.
    const opusCost = costForTokens("claude-opus-4-8", { input: 100000, output: 20000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 });
    const sonnetCost = costForTokens("claude-sonnet-5", { input: 1000, output: 100, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 });
    expect(r.projects[0]!.costUSD).toBeCloseTo(opusCost + sonnetCost, 10);
    // Window model totals only reflect the filtered project.
    expect(r.models.map((m) => m.model).sort()).toEqual([
      "claude-opus-4-8",
      "claude-sonnet-5",
    ]);
    store.close();
  });

});

describe("SqliteStore.recentByModelBuckets", () => {
  // A 30-min-bucketed hour: epoch is aligned to 30-min boundaries, so [10:00,
  // 11:00] yields exactly 3 dense buckets — 10:00, 10:30, and the 11:00 slot
  // that contains the inclusive upper bound.
  const SINCE = "2026-07-03T10:00:00.000Z";
  const UNTIL = "2026-07-03T11:00:00.000Z";
  const PA = "/Users/rune/source/private/torrent-manager";
  const PB = "/Users/rune/source/private/aksje-trader";

  test("dense series: bucket boundaries, model split, empty buckets emitted", () => {
    const store = new SqliteStore(join(dir, "b.db"), { host: "h" });
    store.upsert(row({ messageId: "a", timestamp: "2026-07-03T10:05:00.000Z", project: PA, model: "claude-opus-4-8", input: 100, output: 10 }));
    store.upsert(row({ messageId: "b", timestamp: "2026-07-03T10:35:00.000Z", project: PA, model: "claude-sonnet-5", input: 200, output: 20 }));
    store.upsert(row({ messageId: "c", timestamp: "2026-07-03T10:37:00.000Z", project: PA, model: "claude-opus-4-8", input: 300, output: 30 }));

    const r = store.recentByModelBuckets(SINCE, UNTIL, 30);
    expect(r.bucketMinutes).toBe(30);
    // Dense: 3 uniform columns on 30-min boundaries, oldest → newest.
    expect(r.buckets.map((b) => b.start)).toEqual([
      "2026-07-03T10:00:00.000Z",
      "2026-07-03T10:30:00.000Z",
      "2026-07-03T11:00:00.000Z",
    ]);
    // Bucket 0: only Opus. Bucket 1: Opus + Sonnet. Bucket 2: idle (still emitted).
    expect(Object.keys(r.buckets[0]!.models)).toEqual(["claude-opus-4-8"]);
    expect(Object.keys(r.buckets[1]!.models).sort()).toEqual([
      "claude-opus-4-8",
      "claude-sonnet-5",
    ]);
    expect(r.buckets[2]!.models).toEqual({});
    // Tokens fold within a (bucket, model): 300+30 for Opus in bucket 1.
    expect(r.buckets[1]!.models["claude-opus-4-8"]!.tokens).toBe(330);
    expect(r.buckets[0]!.models["claude-opus-4-8"]!.tokens).toBe(110);
    // Window model totals, cost-desc — the server owns model ordering so the
    // client legend/stacking never re-folds the buckets. Opus (440 tok, pricier)
    // outranks Sonnet (220 tok).
    expect(r.models.map((m) => m.model)).toEqual([
      "claude-opus-4-8",
      "claude-sonnet-5",
    ]);
    expect(r.models[0]!.tokens).toBe(440);
    expect(r.models[1]!.tokens).toBe(220);
    // Bucket-level component sums for the PR 2 stat row: message count and the
    // input/output/cacheRead totals across all models in the bucket.
    expect(r.buckets[0]!.messages).toBe(1); // just row a
    expect(r.buckets[0]!.input).toBe(100);
    expect(r.buckets[0]!.output).toBe(10);
    expect(r.buckets[0]!.cacheRead).toBe(0);
    expect(r.buckets[1]!.messages).toBe(2); // rows b + c
    expect(r.buckets[1]!.input).toBe(500); // 200 + 300
    expect(r.buckets[1]!.output).toBe(50); // 20 + 30
    // Idle buckets carry explicit zeroes (never undefined) so the stat-row
    // reducer can sum them unconditionally.
    expect(r.buckets[2]!.messages).toBe(0);
    expect(r.buckets[2]!.input).toBe(0);
    expect(r.buckets[2]!.output).toBe(0);
    expect(r.buckets[2]!.cacheRead).toBe(0);
    store.close();
  });

  test("an explicit bucket origin puts column zero on the window, not on the epoch", () => {
    // THE MONTH GRID, at the seam. A calendar window starts at LOCAL midnight,
    // which in any zone east or west of UTC is not on the epoch's day grid — so
    // a 1440-minute grid floored from the epoch labelled its first column up to
    // 23 hours before the window it was a window of, and a row from the small
    // hours of the 1st landed in a column named the 30th.
    //
    // Rebuilt as ARITHMETIC rather than as a zone (`bun test` runs at UTC, where
    // the whole defect is invisible): `ORIGIN` is local midnight on 2026-05-01
    // as CEST spells it, and the two rows are real instants inside that local
    // day — 00:30 and 08:00 by that clock.
    const ORIGIN = "2026-04-30T22:00:00.000Z"; // = 2026-05-01T00:00 +02:00
    const END = "2026-05-03T21:59:59.000Z";
    const store = new SqliteStore(join(dir, "origin.db"), { host: "h" });
    store.upsert(row({ messageId: "may1-0030", timestamp: "2026-04-30T22:30:00.000Z", project: PA, model: "claude-opus-4-8", input: 10, output: 1 }));
    store.upsert(row({ messageId: "may1-0800", timestamp: "2026-05-01T06:00:00.000Z", project: PA, model: "claude-opus-4-8", input: 20, output: 2 }));

    const aligned = store.recentByModelBuckets(ORIGIN, END, 1440, undefined, "claude", ORIGIN);
    // Column zero IS the window, and every column after it is a calendar day
    // from it — 00:00 to 00:00 on the clock the window was built from.
    expect(aligned.buckets.map((b) => b.start)).toEqual([
      "2026-04-30T22:00:00.000Z",
      "2026-05-01T22:00:00.000Z",
      "2026-05-02T22:00:00.000Z",
    ]);
    // BOTH rows of the 1st in the column that IS the 1st — the grouping the
    // label is only a symptom of. 33 tokens in one column, not 11 and 22 in two.
    expect(aligned.buckets[0]!.messages).toBe(2);
    expect(aligned.buckets[0]!.models["claude-opus-4-8"]!.tokens).toBe(33);
    expect(aligned.buckets[1]!.messages).toBe(0);

    // ...AND WITHOUT THE ORIGIN, the old grid, unchanged: floored from the
    // epoch, so the first column predates the window by 22 hours and the 00:30
    // row — a row of the 1st — is counted in a column labelled the 30th, split
    // from the 08:00 row it shares its local day with. This is the arm every
    // existing caller is on, asserted here so a future edit cannot quietly move
    // it.
    const epoch = store.recentByModelBuckets(ORIGIN, END, 1440);
    expect(epoch.buckets.map((b) => b.start)).toEqual([
      "2026-04-30T00:00:00.000Z",
      "2026-05-01T00:00:00.000Z",
      "2026-05-02T00:00:00.000Z",
      "2026-05-03T00:00:00.000Z",
    ]);
    expect(epoch.buckets[0]!.messages).toBe(1);
    expect(epoch.buckets[0]!.models["claude-opus-4-8"]!.tokens).toBe(11);
    expect(epoch.buckets[1]!.messages).toBe(1);
    store.close();
  });

  test("providersPresent names only the corpora the database holds", () => {
    // THE MINI'S CASE, which is the one that matters: opencode lives on macpro by
    // ruling and nothing rsyncs a non-Claude row, so the dashboard host's answer
    // here is permanently `["claude"]` — and that is what stops it offering a
    // switch to an all-zero page.
    const store = new SqliteStore(join(dir, "present.db"), { host: "h" });
    expect(store.providersPresent()).toEqual([]);
    store.upsert(row({ messageId: "c1", project: PA, model: "claude-opus-4-8" }));
    expect(store.providersPresent()).toEqual(["claude"]);
    // A raw insert, because `upsert` pins `claude` — the same reason
    // `test/provider-switch.test.ts` has one.
    store.db
      .query(
        `INSERT INTO messages
           (message_id, request_id, timestamp, local_date, model, provider, host,
            project, session_id, source_file,
            input, output, cache_read, cache_write_5m, cache_write_1h, agent_id)
         VALUES ('o1', '', '2026-07-03T10:05:00.000Z', '2026-07-03', 'gpt-5-codex',
                 'opencode', 'h', ?, 's', '/x.jsonl', 1, 1, 0, 0, 0, NULL)`,
      )
      .run(PA);
    // VOCABULARY ORDER, not insertion order and not alphabetical by accident:
    // the client reads it as a set, but a caller that ever indexes it should get
    // `PROVIDERS`' own order.
    expect(store.providersPresent()).toEqual(["claude", "opencode"]);
    store.close();
  });

  test("cost per (bucket, model) folds via costForTokens", () => {
    const store = new SqliteStore(join(dir, "b.db"), { host: "h" });
    const t = { input: 5000, output: 800, cacheRead: 3000, cacheWrite5m: 200, cacheWrite1h: 10 };
    store.upsert(row({ messageId: "a", timestamp: "2026-07-03T10:05:00.000Z", project: PA, model: "claude-opus-4-8", ...t }));
    const r = store.recentByModelBuckets(SINCE, UNTIL, 30);
    const m = r.buckets[0]!.models["claude-opus-4-8"]!;
    expect(m.costUSD).toBeCloseTo(costForTokens("claude-opus-4-8", t), 10);
    expect(m.tokens).toBe(t.input + t.output + t.cacheRead + t.cacheWrite5m + t.cacheWrite1h);
    // The bucket carries the raw components the cache-hit / output-share stats
    // need, matching TokenCounts field names (cacheRead, not cache_read).
    expect(r.buckets[0]!.messages).toBe(1);
    expect(r.buckets[0]!.input).toBe(5000);
    expect(r.buckets[0]!.output).toBe(800);
    expect(r.buckets[0]!.cacheRead).toBe(3000);
    store.close();
  });

  test("boundary rows land in the right slot; the inclusive UNTIL row is kept", () => {
    const store = new SqliteStore(join(dir, "b.db"), { host: "h" });
    store.upsert(row({ messageId: "onBoundary", timestamp: "2026-07-03T10:30:00.000Z", project: PA, model: "claude-opus-4-8", input: 10, output: 1 }));
    store.upsert(row({ messageId: "atUntil", timestamp: UNTIL, project: PA, model: "claude-sonnet-5", input: 20, output: 2 }));
    store.upsert(row({ messageId: "before", timestamp: "2026-07-03T09:59:00.000Z", project: PA }));
    store.upsert(row({ messageId: "after", timestamp: "2026-07-03T11:01:00.000Z", project: PA }));

    const r = store.recentByModelBuckets(SINCE, UNTIL, 30);
    // A row exactly on the 10:30 boundary belongs to the 10:30 bucket.
    expect(r.buckets[1]!.models["claude-opus-4-8"]!.tokens).toBe(11);
    // The row at exactly UNTIL is kept, in the 11:00 slot (upper bound inclusive).
    expect(r.buckets[2]!.models["claude-sonnet-5"]!.tokens).toBe(22);
    // Out-of-window rows on either side are excluded — bucket 0 is idle.
    expect(r.buckets[0]!.models).toEqual({});
    store.close();
  });

  test("empty window still emits the full dense grid of idle buckets", () => {
    const store = new SqliteStore(join(dir, "b.db"), { host: "h" });
    store.upsert(row({ messageId: "old", timestamp: "2026-07-03T09:00:00.000Z", project: PA }));
    const r = store.recentByModelBuckets(SINCE, UNTIL, 30);
    expect(r.buckets).toHaveLength(3);
    expect(r.buckets.every((b) => Object.keys(b.models).length === 0)).toBe(true);
    // An all-idle window: every bucket's stat components are zero, so the stat
    // row's reducers divide-guard to "—" rather than NaN.
    expect(r.buckets.every((b) => b.messages === 0 && b.input === 0 && b.output === 0 && b.cacheRead === 0)).toBe(true);
    // No in-window rows → no model totals either.
    expect(r.models).toEqual([]);
    store.close();
  });

  test("project filter scopes the series, and it sums to that project's recent total", () => {
    // The project page's Stats tab draws BOTH panels from the same window: the
    // Activity totals come from recentByProjectModel(project) and the chart from
    // recentByModelBuckets(project). If those two disagreed, one panel would
    // contradict the one directly above it — so the reconciliation is the test.
    const store = new SqliteStore(join(dir, "b.db"), { host: "h" });
    store.upsert(row({ messageId: "a1", timestamp: "2026-07-03T10:05:00.000Z", project: PA, model: "claude-opus-4-8", input: 100, output: 10 }));
    store.upsert(row({ messageId: "a2", timestamp: "2026-07-03T10:35:00.000Z", project: PA, model: "claude-sonnet-5", input: 200, output: 20 }));
    store.upsert(row({ messageId: "a3", timestamp: "2026-07-03T10:40:00.000Z", project: PA, model: "claude-opus-4-8", input: 300, output: 30 }));
    // Same window, other project — must not appear in a PA-scoped series.
    store.upsert(row({ messageId: "b1", timestamp: "2026-07-03T10:36:00.000Z", project: PB, model: "claude-opus-4-8", input: 9000, output: 900 }));
    // Same project, outside the window — must not appear either.
    store.upsert(row({ messageId: "aOld", timestamp: "2026-07-03T09:00:00.000Z", project: PA, model: "claude-opus-4-8", input: 500, output: 50 }));

    const s = store.recentByModelBuckets(SINCE, UNTIL, 30, PA);
    const r = store.recentByProjectModel(SINCE, UNTIL, PA);

    // Every bucket, every model, summed → the project's window total.
    const bucketTokens = s.buckets.reduce(
      (n, b) => n + Object.values(b.models).reduce((m, u) => m + u.tokens, 0),
      0,
    );
    const bucketCost = s.buckets.reduce(
      (n, b) => n + Object.values(b.models).reduce((m, u) => m + u.costUSD, 0),
      0,
    );
    expect(bucketTokens).toBe(r.projects[0]!.tokens);
    expect(bucketCost).toBeCloseTo(r.projects[0]!.costUSD, 10);
    // …which is PA's in-window rows only — PB's much bigger row is absent.
    expect(bucketTokens).toBe(100 + 10 + 200 + 20 + 300 + 30);
    // Same models in the SAME ORDER, which is the contract and not an accident:
    // both folds sort cost-desc (tokens-desc as the tiebreak) over the same
    // project-scoped rows. The Stats tab reads the order as meaning — the
    // series' stacking and legend come from `s.models`, the Activity legend
    // right above it from `byModel` — so a divergence would put the same models
    // in two different rankings on one screen.
    expect(s.models.map((m) => m.model)).toEqual(r.projects[0]!.byModel.map((m) => m.model));
    for (const m of s.models) {
      const same = r.projects[0]!.byModel.find((x) => x.model === m.model)!;
      expect(m.tokens).toBe(same.tokens);
      expect(m.costUSD).toBeCloseTo(same.costUSD, 10);
    }
    store.close();
  });

});

describe("SqliteStore.activityRows", () => {
  const PA = "/Users/rune/source/private/torrent-manager";

  test("one row per message, keyed by session|agent, oldest first per actor", () => {
    const store = new SqliteStore(join(dir, "ar.db"), { host: "h" });
    store.upsert(row({ messageId: "m1", sessionId: "s1", agentId: null, timestamp: "2026-07-03T10:00:00.000Z", project: PA }));
    store.upsert(row({ messageId: "m2", sessionId: "s1", agentId: "ag1", timestamp: "2026-07-03T10:01:00.000Z", project: PA }));
    store.upsert(row({ messageId: "m3", sessionId: "s1", agentId: null, timestamp: "2026-07-03T10:02:00.000Z", project: PA }));

    const rows = store.activityRows("2026-07-03T00:00:00.000Z", "2026-07-04T00:00:00.000Z");
    expect(rows.length).toBe(3);
    // Main loop and subagent are DIFFERENT actors of the same session — that
    // separation is what makes them countable as concurrent workers.
    const main = rows.filter((r) => r.actor === "s1|");
    const agent = rows.filter((r) => r.actor === "s1|ag1");
    expect(main.map((r) => r.timestamp)).toEqual([
      "2026-07-03T10:00:00.000Z",
      "2026-07-03T10:02:00.000Z",
    ]);
    expect(main.every((r) => r.isAgent === 0)).toBe(true);
    expect(agent.map((r) => r.timestamp)).toEqual(["2026-07-03T10:01:00.000Z"]);
    expect(agent[0]!.isAgent).toBe(1);
    store.close();
  });

  test("the same agent id in two sessions stays two actors", () => {
    // 4 agent ids in the real corpus recur across sessions; keyed on the agent
    // id alone they would fuse into one actor with self-overlapping spans.
    const store = new SqliteStore(join(dir, "ar.db"), { host: "h" });
    store.upsert(row({ messageId: "m1", sessionId: "s1", agentId: "shared", timestamp: "2026-07-03T10:00:00.000Z", project: PA }));
    store.upsert(row({ messageId: "m2", sessionId: "s2", agentId: "shared", timestamp: "2026-07-03T10:00:30.000Z", project: PA }));
    const actors = new Set(
      store.activityRows("2026-07-03T00:00:00.000Z", "2026-07-04T00:00:00.000Z").map((r) => r.actor),
    );
    expect([...actors].sort()).toEqual(["s1|shared", "s2|shared"]);
    store.close();
  });

  test("the window is inclusive on both ends and excludes everything else", () => {
    const store = new SqliteStore(join(dir, "ar.db"), { host: "h" });
    store.upsert(row({ messageId: "before", sessionId: "s1", timestamp: "2026-07-03T09:59:59.999Z", project: PA }));
    store.upsert(row({ messageId: "lo", sessionId: "s1", timestamp: "2026-07-03T10:00:00.000Z", project: PA }));
    store.upsert(row({ messageId: "hi", sessionId: "s1", timestamp: "2026-07-03T11:00:00.000Z", project: PA }));
    store.upsert(row({ messageId: "after", sessionId: "s1", timestamp: "2026-07-03T11:00:00.001Z", project: PA }));
    const rows = store.activityRows("2026-07-03T10:00:00.000Z", "2026-07-03T11:00:00.000Z");
    expect(rows.map((r) => r.timestamp)).toEqual([
      "2026-07-03T10:00:00.000Z",
      "2026-07-03T11:00:00.000Z",
    ]);
    store.close();
  });

});

describe("agent-type attribution", () => {
  test("upsertLink merges launch and result halves in either order", () => {
    const store = new SqliteStore(join(dir, "l.db"), { host: "h" });
    // Launch first, result second.
    store.upsertLink({ toolUseId: "t1", agentType: "Explore" });
    store.upsertLink({ toolUseId: "t1", agentId: "a1" });
    // Result first, launch second (split across scan increments).
    store.upsertLink({ toolUseId: "t2", agentId: "a2" });
    store.upsertLink({ toolUseId: "t2", agentType: "code-review" });
    const links = store.db
      .query("SELECT tool_use_id, agent_id, agent_type FROM agent_links ORDER BY tool_use_id")
      .all();
    expect(links).toEqual([
      { tool_use_id: "t1", agent_id: "a1", agent_type: "Explore" },
      { tool_use_id: "t2", agent_id: "a2", agent_type: "code-review" },
    ]);
    store.close();
  });

  test("agentTypeTotals buckets main, linked, and unlinked rows; sums to grand total", () => {
    const store = new SqliteStore(join(dir, "a.db"), { host: "h" });
    store.upsert(row({ messageId: "main1", input: 100 }));
    store.upsert(row({ messageId: "sub1", agentId: "a1", input: 1000 }));
    store.upsert(row({ messageId: "sub2", agentId: "a1", input: 500 }));
    store.upsert(row({ messageId: "orphan", agentId: "a9", input: 30 }));
    store.upsertLink({ toolUseId: "t1", agentType: "Explore", agentId: "a1" });

    const totals = store.agentTypeTotals();
    const byType = new Map(totals.map((t) => [t.agentType, t]));
    expect(byType.get("Explore")!.input).toBe(1500);
    expect(byType.get("Explore")!.messages).toBe(2);
    expect(byType.get("(main session)")!.input).toBe(100);
    expect(byType.get("(unknown agent)")!.input).toBe(30);
    // The slices sum to the grand total (a partition, not overlapping slices).
    const g = store.grandTotals();
    expect(totals.reduce((n, t) => n + t.totalTokens, 0)).toBe(g.totalTokens);
    expect(totals.reduce((n, t) => n + t.costUSD, 0)).toBeCloseTo(g.costUSD, 10);
    store.close();
  });

  test("campaignUsage counts DISPATCHES per type, not one per model", () => {
    // The Pipeline page's campaign card. An agent that ran on two models is one
    // dispatch: folding the count into the per-model grouping counted it twice,
    // which is why `dispatches` is its own query.
    const store = new SqliteStore(join(dir, "cu.db"), { host: "h" });
    store.upsert(row({ messageId: "main1", input: 100 }));
    store.upsert(row({ messageId: "s1a", agentId: "a1", input: 1000 }));
    store.upsert(row({ messageId: "s1b", agentId: "a1", input: 500, model: "claude-haiku-4-5" }));
    store.upsert(row({ messageId: "s2a", agentId: "a2", input: 700 }));
    store.upsert(row({ messageId: "orph", agentId: "a9", input: 30 }));
    // A second session, to pin that one call answers for a SET without leaking
    // rows across the cards.
    store.upsert(row({ messageId: "o1", sessionId: "s2", agentId: "b1", input: 42 }));
    store.upsertLink({ toolUseId: "t1", agentType: "opus-implementer", agentId: "a1" });
    store.upsertLink({ toolUseId: "t2", agentType: "opus-implementer", agentId: "a2" });
    store.upsertLink({ toolUseId: "t3", agentType: "Explore", agentId: "b1" });

    const usage = store.campaignUsage(["s1", "s2"]);
    const s1 = usage.get("s1")!;
    const byType = new Map(s1.census.map((c) => [c.agentType, c]));
    expect(byType.get("opus-implementer")!.dispatches).toBe(2);
    expect(byType.get("opus-implementer")!.models).toEqual([
      "claude-opus-4-8",
      "claude-haiku-4-5",
    ]);
    // The unlinked subagent is still a dispatch — losing it would understate
    // the census exactly where attribution is weakest.
    expect(byType.get("(unknown agent)")!.dispatches).toBe(1);
    // The main loop is NOT a dispatch, but its tokens are in the session total.
    expect(byType.has("(main session)")).toBe(false);
    expect(s1.totals.totalTokens).toBe(
      store.agentTypeTotals(undefined, "s1").reduce((n, t) => n + t.totalTokens, 0),
    );
    expect(usage.get("s2")!.census.map((c) => c.agentType)).toEqual(["Explore"]);
    expect(store.campaignUsage([]).size).toBe(0);
    store.close();
  });

  test("an equal-timestamp duplicate without agentId never nulls attribution", () => {
    // A re-ingested copy of a subagent message may lack the agentId (e.g. a
    // copied transcript outside subagents/); the newer-or-equal timestamp lets
    // the update through, but COALESCE must keep the existing attribution.
    const store = new SqliteStore(join(dir, "c.db"), { host: "h" });
    store.upsert(row({ messageId: "sub1", agentId: "a1", input: 1000 }));
    store.upsert(row({ messageId: "sub1", agentId: null, input: 1000 }));
    const r = store.db
      .query("SELECT agent_id FROM messages WHERE message_id = 'sub1'")
      .get() as { agent_id: string | null };
    expect(r.agent_id).toBe("a1");
    store.close();
  });

  test("resetNonSubagentCursors clears exactly the non-subagent cursors", () => {
    const store = new SqliteStore(join(dir, "rc.db"), { host: "h" });
    store.set("/tree/p/main.jsonl", { offset: 5, size: 5, mtimeMs: 1 });
    store.set("/tree/p/s1/subagents/agent-a1.jsonl", { offset: 5, size: 5, mtimeMs: 1 });
    expect(store.resetNonSubagentCursors()).toBe(1);
    expect(store.get("/tree/p/main.jsonl")).toBeUndefined();
    expect(store.get("/tree/p/s1/subagents/agent-a1.jsonl")).toBeDefined();
    store.close();
  });

  test("a second tool_use for the same agent (SendMessage) never double-counts", () => {
    const store = new SqliteStore(join(dir, "a2.db"), { host: "h" });
    store.upsert(row({ messageId: "sub1", agentId: "a1", input: 1000 }));
    store.upsertLink({ toolUseId: "t1", agentType: "Explore", agentId: "a1" });
    store.upsertLink({ toolUseId: "t2", agentType: "Explore", agentId: "a1" });
    const totals = store.agentTypeTotals();
    expect(totals).toHaveLength(1);
    expect(totals[0]!.input).toBe(1000);
    expect(totals[0]!.messages).toBe(1);
    store.close();
  });

});

describe("self-declared agent types (agent_types)", () => {
  test("a RUNNING agent resolves its type before any link half exists", () => {
    // The case agent_links structurally cannot serve: the result half is only
    // written when the agent RETURNS, so an in-flight agent has no link at all.
    const store = new SqliteStore(join(dir, "at.db"), { host: "h" });
    store.upsert(row({ messageId: "sub1", agentId: "a1", input: 1000 }));
    store.upsertAgentType({ agentId: "a1", agentType: "code-reviewer" });
    expect(
      store.db.query("SELECT COUNT(*) AS n FROM agent_links").get(),
    ).toEqual({ n: 0 });

    const byType = new Map(store.agentTypeTotals().map((t) => [t.agentType, t]));
    expect(byType.get("code-reviewer")!.input).toBe(1000);
    expect(byType.has("(unknown agent)")).toBe(false);
    // ...and the same resolution reaches the waterfall.
    const tl = store.sessionTimeline("s1")!;
    expect(tl.agents.map((a) => a.agentType)).toEqual(["code-reviewer"]);
    store.close();
  });

  test("a legacy agent with no declared type still falls back to the link", () => {
    const store = new SqliteStore(join(dir, "at2.db"), { host: "h" });
    store.upsert(row({ messageId: "sub1", agentId: "old", input: 1000 }));
    store.upsert(row({ messageId: "sub2", agentId: "never", input: 20 }));
    // No upsertAgentType at all — a transcript that predates the field.
    store.upsertLink({ toolUseId: "t1", agentType: "Explore", agentId: "old" });

    const byType = new Map(store.agentTypeTotals().map((t) => [t.agentType, t]));
    expect(byType.get("Explore")!.input).toBe(1000);
    // ...and one with neither source is still the honest unknown bucket.
    expect(byType.get("(unknown agent)")!.input).toBe(20);
    store.close();
  });

  test("the type is first-write-wins, the finish is greatest-wins", () => {
    const store = new SqliteStore(join(dir, "at4.db"), { host: "h" });
    // The type arrives from the agent's own transcript, and an agent is one
    // type for its whole life: the first answer stands.
    store.upsertAgentType({ agentId: "a1", agentType: "Explore" });
    store.upsertAgentType({ agentId: "a1", agentType: "something-else" });
    // ...and the finish, later, from the parent's — which carries no type. It
    // is NOT a constant: an agent can be notified and then RESUMED, so the
    // LATEST terminal instant is the one worth comparing against its last row.
    store.upsertAgentType({ agentId: "a1", agentType: null, finishedAt: "2026-07-03T10:05:00.000Z" });
    store.upsertAgentType({ agentId: "a1", agentType: null, finishedAt: "2026-07-03T11:00:00.000Z" });
    expect(store.db.query("SELECT * FROM agent_types WHERE agent_id='a1'").get()).toEqual({
      agent_id: "a1",
      agent_type: "Explore",
      finished_at: "2026-07-03T11:00:00.000Z",
    });
    // An out-of-order re-observation of an EARLIER finish never rewinds it —
    // every rescan from 0 re-emits all of them, in file order.
    store.upsertAgentType({ agentId: "a1", agentType: null, finishedAt: "2026-07-03T10:05:00.000Z" });
    expect(
      (store.db.query("SELECT finished_at AS f FROM agent_types WHERE agent_id='a1'").get() as any).f,
    ).toBe("2026-07-03T11:00:00.000Z");
    // ...and a type-only observation never clears the finish.
    store.upsertAgentType({ agentId: "a1", agentType: "Explore" });
    expect(
      (store.db.query("SELECT finished_at AS f FROM agent_types WHERE agent_id='a1'").get() as any).f,
    ).toBe("2026-07-03T11:00:00.000Z");

    // ...and in the other order (the parent read first), the type still lands.
    store.upsertAgentType({ agentId: "a2", agentType: null, finishedAt: "2026-07-03T10:05:00.000Z" });
    store.upsertAgentType({ agentId: "a2", agentType: "Explore" });
    expect(store.db.query("SELECT * FROM agent_types WHERE agent_id='a2'").get()).toEqual({
      agent_id: "a2",
      agent_type: "Explore",
      finished_at: "2026-07-03T10:05:00.000Z",
    });
    store.close();
  });

  test("the table is created on a fresh DB and added to an existing one without a migration", () => {
    const dbPath = join(dir, "existing.db");
    // A DB from before this PR: full current schema minus agent_types, plus a
    // cursor and rows that must survive untouched (the 2026-07-07 incident —
    // a cursor reset here rewrites host labels and corrupts the per-host counters).
    const store = new SqliteStore(dbPath, { host: "h" });
    store.upsert(row({ messageId: "m1" }));
    store.set("/tree/p/main.jsonl", { offset: 10, size: 10, mtimeMs: 1 });
    store.db.exec("DROP TABLE agent_types");
    store.close();

    const reopened = new SqliteStore(dbPath, { host: "h" });
    // SCHEMA re-runs on every open; IF NOT EXISTS is the entire mechanism.
    expect(
      reopened.db
        .query("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_types'")
        .all(),
    ).toEqual([{ name: "agent_types" }]);
    // Nothing else moved: same rows, same cursor, no re-read triggered.
    expect(reopened.count()).toBe(1);
    expect(reopened.get("/tree/p/main.jsonl")).toEqual({ offset: 10, size: 10, mtimeMs: 1 });
    reopened.close();

    // ...and a fresh DB gets it from the same statement.
    const fresh = new SqliteStore(join(dir, "fresh.db"), { host: "h" });
    expect(
      fresh.db.query("SELECT COUNT(*) AS n FROM agent_types").get(),
    ).toEqual({ n: 0 });
    fresh.close();
  });

  test("the scanner feeds the store's table end to end", () => {
    const tree = join(dir, "tree");
    const agentDir = join(tree, "p", "s1", "subagents");
    require("node:fs").mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "agent-a1.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-07-03T10:00:00.000Z",
        cwd: "/Users/rune/source/private/torrent-manager",
        sessionId: "s1",
        agentId: "a1",
        attributionAgent: "code-reviewer",
        requestId: "r1",
        message: {
          id: "m1",
          model: "claude-opus-4-8",
          usage: { input_tokens: 100, output_tokens: 10 },
        },
      }) + "\n",
    );
    const store = new SqliteStore(join(dir, "e2e.db"), { host: "h" });
    new UsageScanner({ ...scanOpts, cursors: store, rows: store, agentTypes: store }).scan([tree]);
    expect(store.agentTypeTotals().map((t) => t.agentType)).toEqual(["code-reviewer"]);
    store.close();
  });
});

describe("liveSessionAgents", () => {
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

  test("one query returns every live session's recent agents, typed and flagged", () => {
    const store = new SqliteStore(join(dir, "la.db"), { host: "h" });
    // s1: one running agent (typed by its own transcript) and one that returned
    // (its parent recorded a finish). BOTH have an agent_links result half —
    // that half is the async LAUNCH, which is why it cannot be the
    // running/finished discriminator.
    store.upsert(row({ messageId: "r1", sessionId: "s1", agentId: "run", input: 1000, timestamp: iso(20_000) }));
    store.upsert(row({ messageId: "r2", sessionId: "s1", agentId: "run", input: 500, timestamp: iso(5_000) }));
    store.upsertAgentType({ agentId: "run", agentType: "code-reviewer" });
    store.upsertLink({ toolUseId: "t0", agentType: "code-reviewer", agentId: "run" });
    store.upsert(row({ messageId: "f1", sessionId: "s1", agentId: "done", input: 200, timestamp: iso(60_000) }));
    store.upsertAgentType({ agentId: "done", agentType: "Explore", finishedAt: iso(55_000) });
    store.upsertLink({ toolUseId: "t1", agentType: "Explore", agentId: "done", skill: "review" });
    // s2: its own agent, and a main-loop row that must never show up as one.
    store.upsert(row({ messageId: "o1", sessionId: "s2", agentId: "other", input: 10, timestamp: iso(5_000) }));
    store.upsert(row({ messageId: "mn", sessionId: "s2", agentId: null, input: 10, timestamp: iso(5_000) }));

    const map = store.liveSessionAgents(["s1", "s2"], iso(10 * 60_000));
    const s1 = map.get("s1")!;
    expect(s1.map((a) => a.agentId)).toEqual(["done", "run"]); // oldest first
    const run = s1.find((a) => a.agentId === "run")!;
    expect(run.agentType).toBe("code-reviewer");
    expect(run.finishedAt).toBeNull();
    expect(run.totalTokens).toBe(1000 + 500 + 20); // both rows folded together
    expect(run.costUSD).toBeGreaterThan(0);
    expect(run.model).toBe("claude-opus-4-8");
    expect(Date.parse(run.startedAt)).toBeLessThan(Date.parse(run.lastActivityIso));
    const done = s1.find((a) => a.agentId === "done")!;
    expect(done.finishedAt).not.toBeNull();
    expect(done.skill).toBe("review");
    // Sessions are kept apart, and the main loop is not an agent.
    expect(map.get("s2")!.map((a) => a.agentId)).toEqual(["other"]);
    store.close();
  });

  test("a launch description written on the link comes back on the live agent", () => {
    // THE ROUND TRIP, end to end through every site the column has to land in:
    // schema, upsert statement, upsert parameters, the sub-select, the outer
    // SELECT and the accumulator. Without it a forgotten site is indistinguish-
    // able from "the CLI never sent a description" — both are a null on a row.
    const store = new SqliteStore(join(dir, "la6.db"), { host: "h" });
    store.upsert(row({ messageId: "d1", sessionId: "s1", agentId: "lab", timestamp: iso(5_000) }));
    store.upsertLink({
      toolUseId: "t1",
      agentType: "opus-finder",
      agentId: "lab",
      description: "review:correctness",
    });
    // An agent with a link but no description on it, and one with no link at
    // all: both are a plain null, never a placeholder.
    store.upsert(row({ messageId: "d2", sessionId: "s1", agentId: "plain", timestamp: iso(5_000) }));
    store.upsertLink({ toolUseId: "t2", agentType: "Explore", agentId: "plain" });
    store.upsert(row({ messageId: "d3", sessionId: "s1", agentId: "sync", timestamp: iso(5_000) }));

    const by = new Map(
      store.liveSessionAgents(["s1"], iso(60_000)).get("s1")!.map((a) => [a.agentId, a]),
    );
    expect(by.get("lab")!.description).toBe("review:correctness");
    expect(by.get("plain")!.description).toBeNull();
    expect(by.get("sync")!.description).toBeNull();

    // The two halves merge on the tool_use id exactly like the type does: a
    // description that arrives on a LATER line still reaches the agent.
    store.upsertLink({ toolUseId: "t2", description: "verify:src/store.ts" });
    expect(
      store.liveSessionAgents(["s1"], iso(60_000)).get("s1")!.find((a) => a.agentId === "plain")!
        .description,
    ).toBe("verify:src/store.ts");

    // ...and the merge keeps it in the direction the ASYNC ORDERING needs,
    // which is the half nothing else here would catch. The launch half writes
    // the type and the description with no agent id; the RESULT half lands
    // seconds later carrying an agent id and NOTHING ELSE. That second write
    // really does fire the UPDATE — the agent id differs, which is the whole
    // point of it — so the description's SET expression is evaluated for real,
    // and a `description = excluded.description` blanks the label at the exact
    // moment the row becomes renderable. Both halves are needed to see it: an
    // update that changes nothing is skipped by the statement's own WHERE, so
    // a result half on an already-linked row proves nothing.
    store.upsert(row({ messageId: "d4", sessionId: "s1", agentId: "async", timestamp: iso(5_000) }));
    store.upsertLink({
      toolUseId: "t4",
      agentType: "opus-finder",
      description: "review:the async half",
    });
    store.upsertLink({ toolUseId: "t4", agentId: "async" });
    expect(
      store.liveSessionAgents(["s1"], iso(60_000)).get("s1")!.find((a) => a.agentId === "async")!
        .description,
    ).toBe("review:the async half");
    store.close();
  });

  test("two links on one agent: the LATEST wins, and its columns stay together", () => {
    // An agent id CAN carry two link rows — two tool_use ids resolving to the
    // same agent (a resume, a re-delivered result half). A per-column MAX()
    // over that group answers each column on its own: it pairs one launch's
    // type with the OTHER launch's description, describing the agent as
    // something it never was, and picks the LEXICOGRAPHICALLY largest label
    // rather than the newest ("verify:…" beats "review:…" whichever came
    // first). Both are asserted here, because the fix — one whole row, chosen
    // by MAX(rowid) — is the same fix for both.
    const store = new SqliteStore(join(dir, "la8.db"), { host: "h" });
    store.upsert(row({ messageId: "x1", sessionId: "s1", agentId: "twice", timestamp: iso(5_000) }));
    // The EARLIER link sorts higher on both text columns, so a lexicographic
    // MAX() would return this row's values and a mixing one would return one
    // of each.
    store.upsertLink({
      toolUseId: "t-old",
      agentId: "twice",
      agentType: "zzz-old-type",
      skill: "zzz-old-skill",
      description: "zzz-old-description",
    });
    store.upsertLink({
      toolUseId: "t-new",
      agentId: "twice",
      agentType: "opus-finder",
      skill: "ship-pr",
      description: "review:correctness",
    });
    const a = store.liveSessionAgents(["s1"], iso(60_000)).get("s1")!.find((x) => x.agentId === "twice")!;
    expect(a.agentType).toBe("opus-finder");
    expect(a.skill).toBe("ship-pr");
    expect(a.description).toBe("review:correctness");
    store.close();
  });

  test("a stored description is one sanitized, capped line", () => {
    // Prompt-authored text on a row and in a JSON payload: newlines (which
    // would forge a line), the BIDI EMBEDDING AND ISOLATE controls (U+202A-202E
    // and U+2066-2069, which disguise one) and unbounded length are all cut at
    // the single write point into the DB. Not every bidi-adjacent codepoint is:
    // the plain marks (U+200E/200F, U+061C) and the zero-width joiner pass
    // through, as they do on every other field `sanitizeOneLine` guards. That
    // char class is shared by the attention message and both tool tails, so
    // widening it is a decision about all of them and not one this column gets
    // to make on its own.
    const store = new SqliteStore(join(dir, "la7.db"), { host: "h" });
    store.upsert(row({ messageId: "s1m", sessionId: "s1", agentId: "a", timestamp: iso(5_000) }));
    store.upsertLink({
      toolUseId: "t1",
      agentId: "a",
      description: "review:\n‮correctness   over " + "x".repeat(200),
    });
    const d = store.liveSessionAgents(["s1"], iso(60_000)).get("s1")![0]!.description!;
    expect(d).not.toContain("\n");
    expect(d).not.toContain("‮");
    expect(d.length).toBeLessThanOrEqual(AGENT_DESCRIPTION_MAX_CHARS);
    expect(d.startsWith("review: correctness over ")).toBe(true);
    expect(d.endsWith("…")).toBe(true);
    store.close();
  });

  test("the since bound excludes stale agents entirely", () => {
    // The ghost guard: an agent of a long-idle session never reaches the caller,
    // so it can neither render a chip nor vouch for the session's state.
    const store = new SqliteStore(join(dir, "la2.db"), { host: "h" });
    store.upsert(row({ messageId: "g1", sessionId: "s1", agentId: "ghost", timestamp: iso(3 * 86_400_000) }));
    expect(store.liveSessionAgents(["s1"], iso(10 * 60_000)).size).toBe(0);
    expect(store.liveSessionAgents(["s1"], iso(4 * 86_400_000)).get("s1")!).toHaveLength(1);
    store.close();
  });

  test("an untyped agent comes back typeless rather than not at all", () => {
    const store = new SqliteStore(join(dir, "la3.db"), { host: "h" });
    store.upsert(row({ messageId: "n1", sessionId: "s1", agentId: "new", timestamp: iso(2_000) }));
    const a = store.liveSessionAgents(["s1"], iso(60_000)).get("s1")![0]!;
    expect(a.agentType).toBeNull();
    expect(a.finishedAt).toBeNull();
    store.close();
  });

  test("totals and startedAt cover the agent's FULL history, not the window", () => {
    // The window selects WHICH agents are live; it must not measure them. With
    // the bound folded into the aggregate, a long-running agent's chip cost went
    // DOWN between polls as its early rows fell out the back, and its startedAt
    // (the chip sort key) walked forward every 10s while its real first row
    // never moved.
    const store = new SqliteStore(join(dir, "la5.db"), { host: "h" });
    const oldIso = iso(60 * 60_000);
    store.upsert(row({ messageId: "h1", sessionId: "s1", agentId: "long", input: 4000, timestamp: oldIso }));
    store.upsert(row({ messageId: "h2", sessionId: "s1", agentId: "long", input: 3000, timestamp: iso(30 * 60_000) }));
    store.upsert(row({ messageId: "h3", sessionId: "s1", agentId: "long", input: 1000, timestamp: iso(5_000) }));

    const wide = store.liveSessionAgents(["s1"], iso(2 * 60 * 60_000)).get("s1")![0]!;
    const narrow = store.liveSessionAgents(["s1"], iso(60_000)).get("s1")![0]!;
    // Same agent, same numbers, whatever the window: it is still live either way.
    expect(narrow.totalTokens).toBe(wide.totalTokens);
    expect(narrow.costUSD).toBeCloseTo(wide.costUSD, 10);
    expect(narrow.startedAt).toBe(oldIso);
    expect(wide.startedAt).toBe(oldIso);
    // ...and the window still decides membership: no row inside it, no agent.
    expect(store.liveSessionAgents(["s1"], iso(1_000)).size).toBe(0);
    store.close();
  });
});

describe("liveAgentFiles", () => {
  test("the agent's OWN transcript or no row at all — never the parent's", () => {
    const store = new SqliteStore(join(dir, "laf.db"), { host: "h" });
    // `own` wrote its own agent file, and ALSO has a row inside the parent's
    // transcript (an inline sidechain line, which really does carry the
    // agent id). The own file must win: tail-reading the parent would print the
    // MAIN LOOP's newest sentence as this agent's own words.
    store.upsert(
      row({ messageId: "o1", sessionId: "s1", agentId: "own", sourceFile: "/t/main-s1.jsonl" }),
    );
    store.upsert(
      row({ messageId: "o2", sessionId: "s1", agentId: "own", sourceFile: "/t/subagents/agent-own.jsonl" }),
    );
    // `inline` wrote ONLY into the parent's transcript, and into a flat
    // project-level file. Both are the wrong file, so it gets no row — the
    // panel gives it its count and no sentence.
    store.upsert(
      row({ messageId: "i1", sessionId: "s1", agentId: "inline", sourceFile: "/t/main-s1.jsonl" }),
    );
    store.upsert(
      row({ messageId: "i2", sessionId: "s1", agentId: "inline", sourceFile: "/t/flat.jsonl" }),
    );
    // A second session with an agent id that repeats: the pair is the key, so
    // one session's file can never answer for the other's.
    store.upsert(
      row({ messageId: "x1", sessionId: "s2", agentId: "own", sourceFile: "/t/other/agent-own.jsonl" }),
    );

    const rows = store.liveAgentFiles([
      { sessionId: "s1", agentId: "own" },
      { sessionId: "s1", agentId: "inline" },
      { sessionId: "s2", agentId: "own" },
    ]);
    expect(rows.sort((a, b) => (a.sessionId + a.agentId).localeCompare(b.sessionId + b.agentId))).toEqual([
      { sessionId: "s1", agentId: "own", file: "/t/subagents/agent-own.jsonl" },
      { sessionId: "s2", agentId: "own", file: "/t/other/agent-own.jsonl" },
    ]);

    // Pairs that were never asked for are never returned, and asking for
    // nothing runs no query at all.
    expect(store.liveAgentFiles([{ sessionId: "s1", agentId: "nobody" }])).toEqual([]);
    expect(store.liveAgentFiles([])).toEqual([]);
    // The (session, agent) pair is intact: the right agent id under the wrong
    // session matches nothing.
    expect(store.liveAgentFiles([{ sessionId: "s2", agentId: "inline" }])).toEqual([]);
    store.close();
  });

  test("agrees with the per-session form it batches", () => {
    const store = new SqliteStore(join(dir, "laf2.db"), { host: "h" });
    store.upsert(
      row({ messageId: "a1", sessionId: "s1", agentId: "a", sourceFile: "/t/subagents/agent-a.jsonl" }),
    );
    store.upsert(
      row({ messageId: "b1", sessionId: "s1", agentId: "b", sourceFile: "/t/subagents/agent-b.jsonl" }),
    );
    store.upsert(row({ messageId: "c1", sessionId: "s1", agentId: "c", sourceFile: "/t/main.jsonl" }));
    const perSession = store.sessionAgentFiles("s1");
    const batched = store.liveAgentFiles(
      perSession.map((e) => ({ sessionId: "s1", agentId: e.agentId })).concat({
        sessionId: "s1",
        agentId: "c",
      }),
    );
    expect(batched.map((r) => ({ agentId: r.agentId, file: r.file })).sort((x, y) =>
      x.agentId.localeCompare(y.agentId),
    )).toEqual(perSession.slice().sort((x, y) => x.agentId.localeCompare(y.agentId)));
    store.close();
  });

  test("a pair list past the chunk size is several statements with one merged answer", () => {
    // This query is the mechanism's only path that cannot fail soft — a throw
    // lands inside `/api/live` and takes every session's row with it — and the
    // pair list is not self-limiting, because the reader's 32-agent cap sheds
    // AFTER it. So the statement is bounded. Driven here through the `chunkPairs`
    // seam rather than by fabricating 4,000 live agents; what matters is that
    // splitting changes nothing about the answer.
    const store = new SqliteStore(join(dir, "laf3.db"), { host: "h" });
    const pairs: { sessionId: string; agentId: string }[] = [];
    for (let s = 0; s < 5; s++) {
      for (let a = 0; a < 5; a++) {
        const sessionId = `s${s}`;
        const agentId = `a${s}-${a}`;
        // Every third agent gets only a parent-transcript row, so the chunked
        // run has to reproduce the `HAVING file IS NOT NULL` drops too, not just
        // the hits.
        const own = (s * 5 + a) % 3 !== 0;
        store.upsert(
          row({
            messageId: `m${s}-${a}`,
            sessionId,
            agentId,
            sourceFile: own ? `/t/subagents/agent-${agentId}.jsonl` : `/t/main-${sessionId}.jsonl`,
          }),
        );
        pairs.push({ sessionId, agentId });
      }
    }
    const key = (r: { sessionId: string; agentId: string }) => `${r.sessionId}/${r.agentId}`;
    const sorted = (rows: { sessionId: string; agentId: string; file: string }[]) =>
      rows.slice().sort((x, y) => key(x).localeCompare(key(y)));

    const whole = store.liveAgentFiles(pairs);
    expect(whole.length).toBe(pairs.length - pairs.filter((_, i) => i % 3 === 0).length);

    // A chunk that packs whole sessions (5 pairs each), and one that has to cut
    // a session in half — the case where a session is walked twice and the
    // GROUP BY runs on partial pair sets.
    for (const chunkPairs of [1, 3, 5, 7, 25, 1000]) {
      expect(sorted(store.liveAgentFiles(pairs, { chunkPairs }))).toEqual(sorted(whole));
    }
    // Shuffled input, chunked: the pairing must survive being repacked.
    const shuffled = pairs.slice().reverse();
    expect(sorted(store.liveAgentFiles(shuffled, { chunkPairs: 4 }))).toEqual(sorted(whole));
    store.close();
  });
});

describe("sessionActivitySpans", () => {
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

  test("lastIso is the MAIN loop's newest row; firstIso spans all of them", () => {
    // A subagent writes under its PARENT's session_id, so an unrestricted MAX
    // made the "transcript grew" signal fire on subagent rows — which is signal
    // 3's job, on the same rows at the same lag. Restricted, each signal means
    // what its name says.
    const store = new SqliteStore(join(dir, "spans.db"), { host: "h" });
    const firstIso = iso(60 * 60_000);
    const mainIso = iso(30 * 60_000);
    const freshIso = iso(5_000);
    store.upsert(row({ messageId: "s0", sessionId: "s1", agentId: "ag", timestamp: firstIso }));
    store.upsert(row({ messageId: "s1m", sessionId: "s1", agentId: null, timestamp: mainIso }));
    store.upsert(row({ messageId: "s2a", sessionId: "s1", agentId: "ag", timestamp: freshIso }));

    const span = store.sessionActivitySpans(["s1"]).get("s1")!;
    expect(span.lastIso).toBe(mainIso);
    // The burn anchor is still the session's genuine first row, agent or not.
    expect(span.firstIso).toBe(firstIso);

    // A session whose ONLY rows are its subagents' has no transcript signal at
    // all — it reaches `working` through the running-agent signal or not at all.
    store.upsert(row({ messageId: "d1", sessionId: "s2", agentId: "ag2", timestamp: freshIso }));
    const del = store.sessionActivitySpans(["s2"]).get("s2")!;
    expect(del.lastIso).toBeNull();
    expect(del.firstIso).toBe(freshIso);
    store.close();
  });
});

describe("sessionsLastProse", () => {
  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
  const text = (
    over: Partial<MessageTextRecord> & Pick<MessageTextRecord, "uuid" | "text">,
  ): MessageTextRecord => ({
    sessionId: "s1",
    kind: "assistant",
    project: "/Users/rune/source/private/torrent-manager",
    host: "h",
    timestamp: iso(0),
    ...over,
  });

  test("ONE query returns each session's newest assistant line, raw", () => {
    const store = new SqliteStore(join(dir, "prose.db"), { host: "h" });
    const oldIso = iso(60 * 60_000);
    const newIso = iso(30_000);
    store.upsertText(text({ uuid: "u1", timestamp: oldIso, text: "First thing I said." }));
    store.upsertText(text({ uuid: "u2", timestamp: newIso, text: "Last thing I said." }));
    // A typed prompt and the paths sink are NOT the main loop talking, even
    // when they are the session's newest rows.
    store.upsertText(text({ uuid: "u3", kind: "user", timestamp: iso(1_000), text: "do the thing" }));
    store.upsertText(text({ uuid: "u4", kind: "paths", timestamp: iso(1_000), text: "src/store.ts" }));
    store.upsertText(text({ uuid: "u5", sessionId: "s2", timestamp: iso(10_000), text: "Other session." }));

    const map = store.sessionsLastProse(["s1", "s2"]);
    expect(map.get("s1")).toEqual({ text: "Last thing I said.", atIso: newIso });
    expect(map.get("s2")!.text).toBe("Other session.");
    // Returned RAW: capping and one-lining are the panel's contract, not this
    // method's — `/api/live` is where `sanitizeOneLine` runs.
    store.upsertText(text({ uuid: "u6", sessionId: "s3", timestamp: iso(1), text: "  a\nb  " }));
    expect(store.sessionsLastProse(["s3"]).get("s3")!.text).toBe("  a\nb  ");
    store.close();
  });

  test("a session with no prose is ABSENT, and an empty batch queries nothing", () => {
    const store = new SqliteStore(join(dir, "prose-none.db"), { host: "h" });
    // Rows of every OTHER kind — the "no ingested prose yet" case the panel
    // renders as null, which must not be confused with an empty string.
    store.upsertText(text({ uuid: "u1", kind: "user", text: "hello" }));
    store.upsertText(text({ uuid: "u2", kind: "paths", text: "src/a.ts" }));
    expect(store.sessionsLastProse(["s1"]).has("s1")).toBe(false);
    expect(store.sessionsLastProse(["never-seen"]).size).toBe(0);
    expect(store.sessionsLastProse([]).size).toBe(0);
    store.close();
  });

  test("ties on timestamp break on id DESC — insertion order, not text order", () => {
    // `id` is only NEAR-chronological, so neither column alone is a total
    // order. Same-instant rows are the case where the tiebreak is the whole
    // answer: without it SQLite may return either row, and the panel would
    // flip its narration between two 10s polls.
    const store = new SqliteStore(join(dir, "prose-tie.db"), { host: "h" });
    const at = iso(5_000);
    store.upsertText(text({ uuid: "t1", timestamp: at, text: "written first" }));
    store.upsertText(text({ uuid: "t2", timestamp: at, text: "written second" }));
    store.upsertText(text({ uuid: "t3", timestamp: at, text: "written third" }));
    for (let i = 0; i < 5; i++) {
      expect(store.sessionsLastProse(["s1"]).get("s1")!.text).toBe("written third");
    }
    store.close();
  });

  test("a strict-prefix timestamp does not out-sort the longer, later one", () => {
    // The sort key is `timestamp <sep> id` compared as TEXT, so the separator
    // has to rank BELOW every character an ISO stamp can hold (`+`, 0x2B) —
    // otherwise `…T10:00:00` beats `…T10:00:00.500Z` on the separator alone.
    // Ingest writes the stamp verbatim from the JSONL, so mixed widths are a
    // corpus property, not an impossibility.
    const store = new SqliteStore(join(dir, "prose-prefix.db"), { host: "h" });
    store.upsertText(text({ uuid: "p1", timestamp: "2026-08-06T10:00:00", text: "earlier, shorter" }));
    store.upsertText(text({ uuid: "p2", timestamp: "2026-08-06T10:00:00.500Z", text: "later, longer" }));
    expect(store.sessionsLastProse(["s1"]).get("s1")!.text).toBe("later, longer");
    store.close();
  });

  test("the winner's text is clipped in SQLite, well past the caller's cap", () => {
    // Only the caller's 240 chars survive, so carrying a full 8 KB row per
    // session through the join was 470 KB-1.17 MB of text per request at panel
    // scale. The clip is 4096 BYTES = at least 1024 chars, four caps deep.
    const store = new SqliteStore(join(dir, "prose-clip.db"), { host: "h" });
    store.upsertText(text({ uuid: "c1", text: "z".repeat(6000) }));
    expect(store.sessionsLastProse(["s1"]).get("s1")!.text.length).toBe(4096);
    // Clipped through BLOB on purpose: SQLite's TEXT string functions stop at
    // the first NUL, so a plain `substr(text, …)` would cut the line there
    // instead of leaving the NUL for the caller's sanitizer to turn into a
    // space — which is the contract /api/live's dirty-prose case asserts.
    const nul = String.fromCharCode(0);
    store.upsertText(text({ uuid: "c2", sessionId: "s2", text: `head${nul}tail` }));
    expect(store.sessionsLastProse(["s2"]).get("s2")!.text).toBe(`head${nul}tail`);
    store.close();
  });

  test("session ids go in as PARAMETERS, and a null session_id never matches", () => {
    const store = new SqliteStore(join(dir, "prose-inj.db"), { host: "h" });
    store.upsertText(text({ uuid: "u1", text: "mine" }));
    // `session_id` is nullable in the schema; `IN (?…)` matches no null.
    store.upsertText(text({ uuid: "u2", sessionId: null, text: "orphan" }));
    expect(store.sessionsLastProse([null as unknown as string]).size).toBe(0);
    // An id shaped like SQL is an id, not syntax — it simply matches nothing.
    const hostile = "s1' OR '1'='1";
    expect(store.sessionsLastProse([hostile]).size).toBe(0);
    expect(store.sessionsLastProse([hostile, "s1"]).get("s1")!.text).toBe("mine");
    store.close();
  });

});

describe("pre-agent-attribution DB migration", () => {
  test("adds agent_id, backfills from subagent paths, resets main cursors", () => {
    const dbPath = join(dir, "old.db");
    // Hand-build the pre-migration schema (no agent_id column, no agent_links).
    const { Database } = require("bun:sqlite");
    const raw = new Database(dbPath, { create: true });
    raw.exec(`CREATE TABLE messages (
      message_id TEXT NOT NULL, request_id TEXT NOT NULL DEFAULT '',
      timestamp TEXT NOT NULL, local_date TEXT NOT NULL, model TEXT NOT NULL,
      host TEXT NOT NULL, project TEXT NOT NULL, session_id TEXT,
      source_file TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL,
      cache_write_1h INTEGER NOT NULL, PRIMARY KEY (message_id, request_id));
      CREATE TABLE cursors (file TEXT PRIMARY KEY, offset INTEGER NOT NULL,
        size INTEGER NOT NULL, mtime_ms REAL NOT NULL);`);
    const ins = raw.query(
      `INSERT INTO messages VALUES (?, '', '2026-07-03T10:00:00.000Z', '2026-07-03',
       'claude-opus-4-8', 'h', '/p', 's1', ?, 1, 0, 0, 0, 0)`,
    );
    ins.run("m1", "/tree/p/main.jsonl");
    ins.run("m2", "/tree/p/s1/subagents/agent-a7.jsonl");
    const cur = raw.query("INSERT INTO cursors VALUES (?, 10, 10, 1)");
    cur.run("/tree/p/main.jsonl");
    cur.run("/tree/p/s1/subagents/agent-a7.jsonl");
    raw.close();

    const store = new SqliteStore(dbPath, { host: "h" });
    const rows = store.db
      .query("SELECT message_id, agent_id FROM messages ORDER BY message_id")
      .all();
    expect(rows).toEqual([
      { message_id: "m1", agent_id: null },
      { message_id: "m2", agent_id: "a7" },
    ]);
    // Every cursor is cleared: the agent migration resets main transcripts
    // for link extraction, and the tag migration that follows drops the rest
    // (subagents call MCP tools too, so their history needs a re-read).
    expect(store.get("/tree/p/main.jsonl")).toBeUndefined();
    expect(store.get("/tree/p/s1/subagents/agent-a7.jsonl")).toBeUndefined();
    // Idempotent: reopening migrates nothing further.
    store.close();
    const again = new SqliteStore(dbPath, { host: "h" });
    expect(again.count()).toBe(2);
    again.close();
  });
});

describe("SqliteStore session titles and drill-down", () => {
  test("sessions() carries the harvested title via LEFT JOIN", () => {
    const store = new SqliteStore(join(dir, "st.db"), { host: "h" });
    store.upsert(row({ messageId: "m1", sessionId: "s1" }));
    store.upsert(row({ messageId: "m2", sessionId: "s2" }));
    store.upsertSessionMeta({
      sessionId: "s1",
      title: "Titled session",
      createdAt: "2026-07-03T09:00:00.000Z",
    });
    const byId = new Map(store.sessions().map((s) => [s.sessionId, s]));
    expect(byId.get("s1")!.title).toBe("Titled session");
    // s2 has no meta row → title is absent, not empty-string.
    expect(byId.get("s2")!.title).toBeUndefined();
    store.close();
  });

  test("upsertSessionMeta is first-write-wins (INSERT OR IGNORE)", () => {
    const store = new SqliteStore(join(dir, "sm.db"), { host: "h" });
    store.upsertSessionMeta({ sessionId: "s1", title: "first", createdAt: "t1" });
    store.upsertSessionMeta({ sessionId: "s1", title: "second", createdAt: "t2" });
    const r = store.db
      .query("SELECT title, created_at FROM session_meta WHERE session_id = 's1'")
      .get() as { title: string; created_at: string };
    expect(r).toEqual({ title: "first", created_at: "t1" });
    store.close();
  });

  const metaOf = (store: SqliteStore, id: string) =>
    store.db
      .query("SELECT title, created_at, custom_title FROM session_meta WHERE session_id = ?")
      .get(id);

  test("custom_title is latest-wins; a blank name clears it", () => {
    const store = new SqliteStore(join(dir, "ct.db"), { host: "h" });
    store.upsertSessionMeta({ sessionId: "s1", title: "first prompt", createdAt: "t1" });
    store.upsertCustomTitle("s1", "old-name");
    store.upsertCustomTitle("s1", "new-name");
    expect(metaOf(store, "s1")).toEqual({ title: "first prompt", created_at: "t1", custom_title: "new-name" });
    expect(store.sessionPromptTitle("s1")).toBe("first prompt");
    expect(store.sessionPromptTitles(["s1"]).get("s1")).toBe("first prompt");
    expect(store.sessionDisplayNames(["s1"]).get("s1") ?? null).toBe("new-name");
    store.upsertCustomTitle("s1", "  ");
    expect(metaOf(store, "s1")).toEqual({ title: "first prompt", created_at: "t1", custom_title: null });
    expect(store.sessionDisplayNames(["s1"]).get("s1") ?? null).toBe("first prompt");
    store.close();
  });

  test("a blank name on a session the store has never seen creates no row", () => {
    const store = new SqliteStore(join(dir, "ct0.db"), { host: "h" });
    store.upsertCustomTitle("s9", "");
    expect(store.db.query("SELECT COUNT(*) AS n FROM session_meta").get()).toEqual({ n: 0 });
    store.close();
  });

  test("a name BEFORE the first prompt does not lock the title at NULL (either order lands the same row)", () => {
    const nameFirst = new SqliteStore(join(dir, "ct1.db"), { host: "h" });
    nameFirst.upsertCustomTitle("s1", "renamed");
    expect(nameFirst.sessionPromptTitle("s1")).toBeNull();
    expect(nameFirst.sessionPromptTitles(["s1"]).size).toBe(0);
    nameFirst.upsertSessionMeta({ sessionId: "s1", title: "first prompt", createdAt: "t1" });
    nameFirst.upsertSessionMeta({ sessionId: "s1", title: "second prompt", createdAt: "t2" });

    const titleFirst = new SqliteStore(join(dir, "ct2.db"), { host: "h" });
    titleFirst.upsertSessionMeta({ sessionId: "s1", title: "first prompt", createdAt: "t1" });
    titleFirst.upsertCustomTitle("s1", "renamed");
    titleFirst.upsertSessionMeta({ sessionId: "s1", title: "second prompt", createdAt: "t2" });

    const want = { title: "first prompt", created_at: "t1", custom_title: "renamed" };
    expect(metaOf(nameFirst, "s1")).toEqual(want);
    expect(metaOf(titleFirst, "s1")).toEqual(want);
    nameFirst.close();
    titleFirst.close();
  });

  test("the scanner keeps the LAST custom-title line per session, and a blank one clears", () => {
    const proj = join(dir, "ct-proj", "p");
    mkdirSync(proj, { recursive: true });
    const ct = (name: string, sid = "s1") =>
      JSON.stringify({ type: "custom-title", customTitle: name, sessionId: sid }) + "\n";
    const file = join(proj, "s1.jsonl");
    writeFileSync(
      file,
      ct("first-name") +
        JSON.stringify({
          type: "user",
          sessionId: "s1",
          uuid: "u1",
          timestamp: "2026-07-03T10:00:00.000Z",
          message: { role: "user", content: "the opening prompt" },
        }) +
        "\n" +
        ct("last-name") +
        // A blank name for a session with no row: no row appears.
        ct("", "s-none"),
    );
    const store = new SqliteStore(join(dir, "ct3.db"), { host: "h" });
    const scan = () =>
      new UsageScanner({ ...scanOpts, cursors: store, rows: store, sessionMeta: store }).scan([
        join(dir, "ct-proj"),
      ]);
    scan();
    expect(metaOf(store, "s1")).toMatchObject({ title: "the opening prompt", custom_title: "last-name" });
    expect(metaOf(store, "s-none")).toBeNull();
    // An append-resume read that sees only a clear.
    writeFileSync(file, readFileSync(file, "utf8") + ct(""));
    scan();
    expect(metaOf(store, "s1")).toMatchObject({ title: "the opening prompt", custom_title: null });
    store.close();
  });

  describe("the display-name rule", () => {
    const named = (store: SqliteStore, id: string, project: string, title: string | null, name: string) => {
      store.upsert(row({ messageId: `m-${id}`, sessionId: id, project }));
      if (title !== null) store.upsertSessionMeta({ sessionId: id, title, createdAt: "t" });
      store.upsertCustomTitle(id, name);
    };
    const E2E = "/Users/rune/source/acme/meadow-e2e-tests";

    test("a descriptive name wins; a folder name (own project, another project, a repo key) does not", () => {
      const store = new SqliteStore(join(dir, "dn.db"), {
        host: "h",
        repoPaths: { "example-org/meadow-console": "/elsewhere/console-checkout" },
      });
      named(store, "own", E2E, "fix the flaky e2e test", "meadow-e2e-tests");
      named(store, "case", E2E, "case and spaces", "  Meadow-E2E-Tests ");
      named(store, "other", E2E, "work on the api from e2e", "meadow-api");
      store.upsert(row({ messageId: "m-api", sessionId: "api", project: "/Users/rune/source/acme/meadow-api" }));
      named(store, "repo", E2E, "a console change", "meadow-console");
      named(store, "repo-path", E2E, "a checkout name", "console-checkout");
      named(store, "good", E2E, "the prompt title", "build-work-thread-grouping");
      named(store, "untitled", E2E, null, "meadow-e2e-tests");

      const ids = ["own", "case", "other", "repo", "repo-path", "good", "untitled"];
      const want = {
        own: "fix the flaky e2e test",
        case: "case and spaces",
        other: "work on the api from e2e",
        repo: "a console change",
        "repo-path": "a checkout name",
        good: "build-work-thread-grouping",
        // A folder name never shows, not even with no prompt title to show instead.
        untitled: null,
      };
      const wanted = (id: string) => want[id as keyof typeof want];
      expect(Object.fromEntries(store.sessionDisplayNames(ids)) as Record<string, string | null>).toEqual(
        Object.fromEntries(Object.entries(want).filter(([, v]) => v !== null)),
      );
      for (const id of ids) {
        expect(store.sessionDisplayNames([id]).get(id) ?? null).toBe(wanted(id));
        expect(store.sessionFacts([id]).get(id)!.title).toBe(wanted(id));
      }
      const listed = new Map(store.sessions().map((s) => [s.sessionId, s.title ?? null]));
      for (const id of ids) expect(listed.get(id)).toBe(wanted(id));
      expect(store.sessionDetail("untitled")!.meta).toBeNull();
      expect(store.sessionDetail("good")!.meta).toEqual({
        title: "build-work-thread-grouping",
        renamed: true,
        createdAt: "t",
      });
      expect(store.sessionDetail("own")!.meta).toEqual({
        title: "fix the flaky e2e test",
        renamed: false,
        createdAt: "t",
      });
      // The plan join's reader never sees a name.
      expect(store.sessionPromptTitles(["good"]).get("good")).toBe("the prompt title");
      store.close();
    });

    test("`renamed` holds when the name equals the prompt title; a name-only row has no createdAt", () => {
      const store = new SqliteStore(join(dir, "dn-eq.db"), { host: "h" });
      named(store, "same", E2E, "same-words", "same-words");
      expect(store.sessionDetail("same")!.meta).toEqual({
        title: "same-words",
        renamed: true,
        createdAt: "t",
      });
      expect(store.sessionNames(["same"]).get("same")).toEqual({
        name: "same-words",
        renamed: true,
        promptTitle: "same-words",
      });
      // A `/rename` line before any prompt creates the row with created_at ''.
      named(store, "name-only", E2E, null, "named-before-prompting");
      expect(store.sessionDetail("name-only")!.meta).toEqual({
        title: "named-before-prompting",
        renamed: true,
        createdAt: null,
      });
      store.close();
    });

    test("liveSessionTitle: a folder name in the live sources falls through", () => {
      const isFolder = (n: string) => n.toLowerCase() === "muninn";
      expect(liveSessionTitle({ sessionName: "muninn", eventTitle: "launch-name" }, isFolder, "stored")).toBe(
        "launch-name",
      );
      expect(liveSessionTitle({ sessionName: " Muninn ", eventTitle: "muninn" }, isFolder, "stored")).toBe(
        "stored",
      );
      expect(liveSessionTitle({ sessionName: "a-real-name", eventTitle: "x" }, isFolder, "stored")).toBe(
        "a-real-name",
      );
      expect(liveSessionTitle({ sessionName: "muninn" }, isFolder)).toBeNull();
    });

    test("a project first ingested after the folder set was read still counts", () => {
      const store = new SqliteStore(join(dir, "dn2.db"), { host: "h" });
      named(store, "a", "/x/alpha", "alpha work", "beta");
      expect(store.sessionDisplayNames(["a"]).get("a") ?? null).toBe("beta");
      store.upsert(row({ messageId: "m-b", sessionId: "b", project: "/x/beta" }));
      expect(store.sessionDisplayNames(["a"]).get("a") ?? null).toBe("alpha work");
      store.close();
    });

    test("the read-only store applies the same rule", () => {
      const path = join(dir, "dn3.db");
      const store = new SqliteStore(path, { host: "h" });
      named(store, "own", E2E, "fix the flaky e2e test", "meadow-e2e-tests");
      named(store, "good", E2E, "the prompt title", "a real name");
      store.close();
      const ro = SqliteStore.openReadOnly(path);
      expect(ro.sessionDisplayNames(["own"]).get("own") ?? null).toBe("fix the flaky e2e test");
      expect(ro.sessionDisplayNames(["good"]).get("good") ?? null).toBe("a real name");
      ro.close();
    });
  });

  test("sessionDetail folds models, hours, totals, tags and agents", () => {
    const store = new SqliteStore(join(dir, "sd.db"), { host: "h" });
    // Two models across two hours, plus a subagent row + a skill/mcp tag.
    store.upsert(row({ messageId: "a", sessionId: "s1", model: "claude-opus-4-8", timestamp: "2026-07-03T10:10:00.000Z", input: 1000, output: 100 }));
    store.upsert(row({ messageId: "b", sessionId: "s1", model: "claude-sonnet-5", timestamp: "2026-07-03T11:20:00.000Z", input: 500, output: 50 }));
    store.upsert(row({ messageId: "sub", sessionId: "s1", agentId: "a1", timestamp: "2026-07-03T10:30:00.000Z", input: 200, output: 20 }));
    store.upsertLink({ toolUseId: "t1", agentType: "Explore", agentId: "a1" });
    store.upsertTag({ messageId: "a", requestId: "req_1", kind: "skill", name: "commit" });
    store.upsertTag({ messageId: "b", requestId: "req_1", kind: "mcp", name: "Gmail" });
    store.upsertSessionMeta({ sessionId: "s1", title: "Drill", createdAt: "2026-07-03T10:00:00.000Z" });

    const d = store.sessionDetail("s1")!;
    expect(d).not.toBeNull();
    expect(d.meta).toEqual({ title: "Drill", renamed: false, createdAt: "2026-07-03T10:00:00.000Z" });
    expect(d.project).toBe("/Users/rune/source/private/torrent-manager");
    expect(d.hosts).toEqual(["h"]);
    expect(d.firstActivity).toBe("2026-07-03T10:10:00.000Z");
    expect(d.lastActivity).toBe("2026-07-03T11:20:00.000Z");
    // Totals fold every row of the session.
    expect(d.totals.messages).toBe(3);
    expect(d.totals.totalTokens).toBe(1100 + 550 + 220);
    // Models: three rows across two model ids (opus appears in main + subagent).
    expect(new Set(d.models.map((m) => m.model))).toEqual(
      new Set(["claude-opus-4-8", "claude-sonnet-5"]),
    );
    // Hours: two distinct UTC hours (10:00 and 11:00), ascending.
    expect(d.hours.map((h) => h.hour)).toEqual([
      "2026-07-03T10:00:00Z",
      "2026-07-03T11:00:00Z",
    ]);
    expect(d.hours[0]!.messages).toBe(2); // the two 10:xx rows
    // Agent split includes the Explore subagent and the main session.
    const agentTypes = new Set(d.agents.map((a) => a.agentType));
    expect(agentTypes.has("Explore")).toBe(true);
    expect(agentTypes.has("(main session)")).toBe(true);
    // Tags scoped to the session.
    expect(d.skills.map((s) => s.name)).toContain("commit");
    expect(d.mcp.map((m) => m.name)).toContain("Gmail");
    store.close();
  });

  test("sessionDetail scopes agents/tags to one session (no cross-session bleed)", () => {
    const store = new SqliteStore(join(dir, "sd3.db"), { host: "h" });
    store.upsert(row({ messageId: "x", sessionId: "s1", input: 100 }));
    store.upsert(row({ messageId: "y", sessionId: "s2", agentId: "a2", input: 999 }));
    store.upsertLink({ toolUseId: "t2", agentType: "code-review", agentId: "a2" });
    const d = store.sessionDetail("s1")!;
    // s2's code-review subagent must not appear in s1's agent split.
    expect(d.agents.map((a) => a.agentType)).not.toContain("code-review");
    store.close();
  });
});

describe("SqliteStore.sessionTranscriptFiles", () => {
  test("unknown session: exists false, no files", () => {
    const store = new SqliteStore(join(dir, "stf0.db"), { host: "h" });
    store.upsert(row({ sessionId: "s1" }));
    expect(store.sessionTranscriptFiles("nope")).toEqual({
      exists: false,
      files: [],
      anySourceFile: null,
    });
    store.close();
  });

  test("distinct main-loop files, newest activity first", () => {
    const store = new SqliteStore(join(dir, "stf1.db"), { host: "h" });
    // Two files, each with two rows: the ORDER must follow MAX(timestamp), not
    // MIN — /b.jsonl starts earlier but its activity extends latest.
    store.upsert(row({ messageId: "a1", sessionId: "s1", sourceFile: "/a.jsonl", timestamp: "2026-07-03T10:00:00.000Z" }));
    store.upsert(row({ messageId: "a2", sessionId: "s1", sourceFile: "/a.jsonl", timestamp: "2026-07-03T11:00:00.000Z" }));
    store.upsert(row({ messageId: "b1", sessionId: "s1", sourceFile: "/b.jsonl", timestamp: "2026-07-03T09:00:00.000Z" }));
    store.upsert(row({ messageId: "b2", sessionId: "s1", sourceFile: "/b.jsonl", timestamp: "2026-07-03T12:00:00.000Z" }));
    expect(store.sessionTranscriptFiles("s1")).toEqual({
      exists: true,
      files: ["/b.jsonl", "/a.jsonl"],
      anySourceFile: expect.any(String),
    });
    store.close();
  });

  test("equal last-activity ties break on source_file DESC", () => {
    const store = new SqliteStore(join(dir, "stf2.db"), { host: "h" });
    const ts = "2026-07-03T10:00:00.000Z";
    store.upsert(row({ messageId: "a", sessionId: "s1", sourceFile: "/a.jsonl", timestamp: ts }));
    store.upsert(row({ messageId: "b", sessionId: "s1", sourceFile: "/b.jsonl", timestamp: ts }));
    expect(store.sessionTranscriptFiles("s1").files).toEqual([
      "/b.jsonl",
      "/a.jsonl",
    ]);
    store.close();
  });

  test("subagent files are excluded (agent_id IS NULL is the discriminator)", () => {
    const store = new SqliteStore(join(dir, "stf3.db"), { host: "h" });
    store.upsert(row({ messageId: "m", sessionId: "s1", sourceFile: "/main.jsonl", agentId: null }));
    // A legacy flat agent file sits NEXT to the main transcript — path shape
    // could not tell these apart, agent_id can.
    store.upsert(row({ messageId: "s", sessionId: "s1", sourceFile: "/agent-a1.jsonl", agentId: "a1" }));
    expect(store.sessionTranscriptFiles("s1").files).toEqual(["/main.jsonl"]);
    store.close();
  });

  test("subagent-only session exists but has no main-loop files", () => {
    const store = new SqliteStore(join(dir, "stf4.db"), { host: "h" });
    store.upsert(row({ messageId: "s", sessionId: "s1", sourceFile: "/sub.jsonl", agentId: "a1" }));
    expect(store.sessionTranscriptFiles("s1")).toEqual({
      exists: true,
      files: [],
      // Anchor for the server's on-disk probe: the subagent file is all we have.
      anySourceFile: "/sub.jsonl",
    });
    store.close();
  });

  test("files of other sessions in the same DB are not returned", () => {
    const store = new SqliteStore(join(dir, "stf5.db"), { host: "h" });
    store.upsert(row({ messageId: "a", sessionId: "s1", sourceFile: "/one.jsonl" }));
    store.upsert(row({ messageId: "b", sessionId: "s2", sourceFile: "/two.jsonl" }));
    expect(store.sessionTranscriptFiles("s1").files).toEqual(["/one.jsonl"]);
    expect(store.sessionTranscriptFiles("s2").files).toEqual(["/two.jsonl"]);
    store.close();
  });
});

describe("SqliteStore.sessionTranscriptFilesByStart", () => {
  test("earliest-STARTING file first — not the tail of the MAX-ordered list", () => {
    const store = new SqliteStore(join(dir, "stfs1.db"), { host: "h" });
    // A long file (09:00–15:00) and a short one that ran inside it (10:00–11:00).
    // Ordered by MAX(timestamp) the long one still sorts FIRST, so the sibling
    // accessor's LAST element is the short file — which is not where the session
    // started. This accessor must answer /long.jsonl from the front.
    store.upsert(row({ messageId: "l1", sessionId: "s1", sourceFile: "/long.jsonl", timestamp: "2026-07-03T09:00:00.000Z" }));
    store.upsert(row({ messageId: "l2", sessionId: "s1", sourceFile: "/long.jsonl", timestamp: "2026-07-03T15:00:00.000Z" }));
    store.upsert(row({ messageId: "s1a", sessionId: "s1", sourceFile: "/short.jsonl", timestamp: "2026-07-03T10:00:00.000Z" }));
    store.upsert(row({ messageId: "s1b", sessionId: "s1", sourceFile: "/short.jsonl", timestamp: "2026-07-03T11:00:00.000Z" }));

    const byMax = store.sessionTranscriptFiles("s1").files;
    expect(byMax).toEqual(["/long.jsonl", "/short.jsonl"]);
    expect(byMax[byMax.length - 1]).toBe("/short.jsonl"); // the trap this replaces
    expect(store.sessionTranscriptFilesByStart("s1")).toEqual([
      "/long.jsonl",
      "/short.jsonl",
    ]);
    store.close();
  });

  test("a resumed segment does not win the front", () => {
    const store = new SqliteStore(join(dir, "stfs2.db"), { host: "h" });
    // The newest-activity file is the RESUMED one; the original session opened in
    // /first.jsonl, which is the prompt session_meta.title holds.
    store.upsert(row({ messageId: "f", sessionId: "s1", sourceFile: "/first.jsonl", timestamp: "2026-07-01T08:00:00.000Z" }));
    store.upsert(row({ messageId: "r", sessionId: "s1", sourceFile: "/resumed.jsonl", timestamp: "2026-07-05T08:00:00.000Z" }));
    expect(store.sessionTranscriptFiles("s1").files[0]).toBe("/resumed.jsonl");
    expect(store.sessionTranscriptFilesByStart("s1")[0]).toBe("/first.jsonl");
    store.close();
  });

  test("equal first-activity ties break on source_file ASC", () => {
    const store = new SqliteStore(join(dir, "stfs3.db"), { host: "h" });
    const ts = "2026-07-03T10:00:00.000Z";
    store.upsert(row({ messageId: "b", sessionId: "s1", sourceFile: "/b.jsonl", timestamp: ts }));
    store.upsert(row({ messageId: "a", sessionId: "s1", sourceFile: "/a.jsonl", timestamp: ts }));
    expect(store.sessionTranscriptFilesByStart("s1")).toEqual([
      "/a.jsonl",
      "/b.jsonl",
    ]);
    store.close();
  });

  test("subagent files are excluded, and an unknown session is empty", () => {
    const store = new SqliteStore(join(dir, "stfs4.db"), { host: "h" });
    store.upsert(row({ messageId: "m", sessionId: "s1", sourceFile: "/main.jsonl", agentId: null }));
    store.upsert(row({ messageId: "s", sessionId: "s1", sourceFile: "/agent-a1.jsonl", agentId: "a1" }));
    expect(store.sessionTranscriptFilesByStart("s1")).toEqual(["/main.jsonl"]);
    expect(store.sessionTranscriptFilesByStart("nope")).toEqual([]);
    store.close();
  });
});

describe("SqliteStore.sessionTimeline", () => {

  test("main-only session: one main span, no agents", () => {
    const store = new SqliteStore(join(dir, "tl1.db"), { host: "h" });
    store.upsert(row({ messageId: "a", sessionId: "s1", timestamp: "2026-07-03T10:00:00.000Z" }));
    store.upsert(row({ messageId: "b", sessionId: "s1", timestamp: "2026-07-03T10:30:00.000Z" }));
    const t = store.sessionTimeline("s1")!;
    expect(t.main).not.toBeNull();
    expect(t.main!.agentId).toBeNull();
    expect(t.main!.agentType).toBeNull();
    expect(t.main!.startIso).toBe("2026-07-03T10:00:00.000Z");
    expect(t.main!.endIso).toBe("2026-07-03T10:30:00.000Z");
    expect(t.main!.messages).toBe(2);
    expect(t.agents).toEqual([]);
    store.close();
  });

  test("100%-subagent session: main is null, agents present", () => {
    const store = new SqliteStore(join(dir, "tl2.db"), { host: "h" });
    store.upsert(row({ messageId: "a", sessionId: "s1", agentId: "a1", timestamp: "2026-07-03T10:00:00.000Z" }));
    store.upsertLink({ toolUseId: "t1", agentType: "Explore", agentId: "a1" });
    const t = store.sessionTimeline("s1")!;
    expect(t.main).toBeNull();
    expect(t.agents.length).toBe(1);
    expect(t.agents[0]!.agentType).toBe("Explore");
    store.close();
  });

  test("unlinked agent id resolves agentType to null (render as unknown)", () => {
    const store = new SqliteStore(join(dir, "tl3.db"), { host: "h" });
    store.upsert(row({ messageId: "m", sessionId: "s1" }));
    store.upsert(row({ messageId: "sub", sessionId: "s1", agentId: "orphan" }));
    // No upsertLink for "orphan".
    const t = store.sessionTimeline("s1")!;
    const a = t.agents.find((x) => x.agentId === "orphan")!;
    expect(a).toBeDefined();
    expect(a.agentType).toBeNull();
    store.close();
  });

  test("zero-duration span: single-message agent has startIso === endIso", () => {
    const store = new SqliteStore(join(dir, "tl4.db"), { host: "h" });
    store.upsert(row({ messageId: "m", sessionId: "s1", timestamp: "2026-07-03T10:00:00.000Z" }));
    store.upsert(row({ messageId: "sub", sessionId: "s1", agentId: "a1", timestamp: "2026-07-03T10:05:00.000Z" }));
    store.upsertLink({ toolUseId: "t1", agentType: "Explore", agentId: "a1" });
    const t = store.sessionTimeline("s1")!;
    const a = t.agents[0]!;
    expect(a.startIso).toBe("2026-07-03T10:05:00.000Z");
    expect(a.endIso).toBe(a.startIso); // one message → no visible width (client adds a minimum)
    store.close();
  });

  test("multi-model span keeps the DOMINANT (max-cost) model", () => {
    const store = new SqliteStore(join(dir, "tl5.db"), { host: "h" });
    // One agent, two models: opus (few tokens) vs sonnet-with-a-huge-input.
    // Cost, not row count, decides the span's model.
    store.upsert(row({ messageId: "x", sessionId: "s1", agentId: "a1", model: "claude-opus-4-8", input: 10, output: 1, timestamp: "2026-07-03T10:00:00.000Z" }));
    store.upsert(row({ messageId: "y", sessionId: "s1", agentId: "a1", model: "claude-sonnet-5", input: 5_000_000, output: 0, timestamp: "2026-07-03T10:10:00.000Z" }));
    store.upsertLink({ toolUseId: "t1", agentType: "general-purpose", agentId: "a1" });
    const a = store.sessionTimeline("s1")!.agents[0]!;
    const opusCost = costForTokens("claude-opus-4-8", { input: 10, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 });
    const sonnetCost = costForTokens("claude-sonnet-5", { input: 5_000_000, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 });
    expect(sonnetCost).toBeGreaterThan(opusCost); // sanity for the fixture
    expect(a.model).toBe("claude-sonnet-5");
    // The span folds BOTH models: cost and tokens sum across them.
    expect(a.costUSD).toBeCloseTo(opusCost + sonnetCost, 6);
    expect(a.totalTokens).toBe(11 + 5_000_000);
    expect(a.startIso).toBe("2026-07-03T10:00:00.000Z");
    expect(a.endIso).toBe("2026-07-03T10:10:00.000Z");
    store.close();
  });

  test("agents are sorted by startIso, and a re-linked agent isn't double-counted", () => {
    const store = new SqliteStore(join(dir, "tl6.db"), { host: "h" });
    store.upsert(row({ messageId: "m", sessionId: "s1", timestamp: "2026-07-03T10:00:00.000Z" }));
    store.upsert(row({ messageId: "late", sessionId: "s1", agentId: "late", timestamp: "2026-07-03T10:40:00.000Z" }));
    store.upsert(row({ messageId: "early", sessionId: "s1", agentId: "early", timestamp: "2026-07-03T10:10:00.000Z" }));
    store.upsertLink({ toolUseId: "t1", agentType: "Explore", agentId: "early" });
    // Two links for the same agent (continued via SendMessage) must not double
    // its folded token/message totals.
    store.upsertLink({ toolUseId: "t2", agentType: "code-review", agentId: "late" });
    store.upsertLink({ toolUseId: "t3", agentType: "code-review", agentId: "late" });
    const t = store.sessionTimeline("s1")!;
    expect(t.agents.map((a) => a.agentId)).toEqual(["early", "late"]);
    expect(t.agents.find((a) => a.agentId === "late")!.messages).toBe(1);
    store.close();
  });

  test("workflowId is derived from a workflow-nested transcript path only", () => {
    const store = new SqliteStore(join(dir, "tl7.db"), { host: "h" });
    store.upsert(row({ messageId: "m", sessionId: "s1", sourceFile: "/p/s1.jsonl" }));
    store.upsert(row({
      messageId: "nested", sessionId: "s1", agentId: "nested",
      sourceFile: "/p/s1/subagents/agent-nested.jsonl",
    }));
    store.upsert(row({
      messageId: "wf", sessionId: "s1", agentId: "wf",
      sourceFile: "/p/s1/subagents/workflows/wf_2d86fa35-9ac/agent-wf.jsonl",
    }));
    store.upsert(row({
      messageId: "flat", sessionId: "s1", agentId: "flat",
      sourceFile: "/p/agent-flat.jsonl",
    }));
    const t = store.sessionTimeline("s1")!;
    const by = new Map(t.agents.map((a) => [a.agentId, a.workflowId]));
    expect(t.main!.workflowId).toBeNull();
    expect(by.get("nested")).toBeNull();
    expect(by.get("wf")).toBe("wf_2d86fa35-9ac");
    expect(by.get("flat")).toBeNull();
    // No filesystem path is published over the wire — workflowId is the only
    // thing derived from the resolved source file.
    expect(JSON.stringify(t)).not.toContain(".jsonl");
    store.close();
  });

  test("workflowId survives an agent whose rows also came from the main transcript", () => {
    const store = new SqliteStore(join(dir, "tl8.db"), { host: "h" });
    // Same agent, two models, two files: the agent-file path must win the fold
    // regardless of which row sorts higher as a plain string.
    store.upsert(row({
      messageId: "x", sessionId: "s1", agentId: "a1", model: "claude-opus-4-8",
      sourceFile: "/p/zzz-main.jsonl",
    }));
    store.upsert(row({
      messageId: "y", sessionId: "s1", agentId: "a1", model: "claude-sonnet-5",
      sourceFile: "/p/s1/subagents/workflows/wf_x1/agent-a1.jsonl",
    }));
    expect(store.sessionTimeline("s1")!.agents[0]!.workflowId).toBe("wf_x1");
    store.close();
  });
});

describe("SqliteStore.sessionMessageRows", () => {
  test("ascending by timestamp regardless of insert order", () => {
    const store = new SqliteStore(join(dir, "smr1.db"), { host: "h" });
    store.upsert(row({ messageId: "c", sessionId: "s1", timestamp: "2026-07-03T12:00:00.000Z" }));
    store.upsert(row({ messageId: "a", sessionId: "s1", timestamp: "2026-07-03T10:00:00.000Z" }));
    store.upsert(row({ messageId: "b", sessionId: "s1", timestamp: "2026-07-03T11:00:00.000Z" }));
    const rows = store.sessionMessageRows("s1");
    expect(rows.map((r) => r.timestamp)).toEqual([
      "2026-07-03T10:00:00.000Z",
      "2026-07-03T11:00:00.000Z",
      "2026-07-03T12:00:00.000Z",
    ]);
    store.close();
  });

  test("scoped to the session — other sessions' rows never leak in", () => {
    const store = new SqliteStore(join(dir, "smr2.db"), { host: "h" });
    store.upsert(row({ messageId: "a", sessionId: "s1" }));
    store.upsert(row({ messageId: "b", sessionId: "s2" }));
    store.upsert(row({ messageId: "c", sessionId: null }));
    expect(store.sessionMessageRows("s1").length).toBe(1);
    expect(store.sessionMessageRows("s2").length).toBe(1);
    expect(store.sessionMessageRows("nope")).toEqual([]);
    store.close();
  });

});

describe("SqliteStore.sessionAgentSourceFile", () => {
  test("prefers the agent's OWN transcript over any other file its rows came from", () => {
    const store = new SqliteStore(join(dir, "asf1.db"), { host: "h" });
    store.upsert(row({
      messageId: "x", sessionId: "s1", agentId: "a1",
      sourceFile: "/p/zzz-main.jsonl",
    }));
    store.upsert(row({
      messageId: "y", sessionId: "s1", agentId: "a1", model: "claude-sonnet-5",
      sourceFile: "/p/s1/subagents/agent-a1.jsonl",
    }));
    expect(store.sessionAgentSourceFile("s1", "a1")).toBe("/p/s1/subagents/agent-a1.jsonl");
    store.close();
  });

  test("resolves all three agent-file layouts", () => {
    const store = new SqliteStore(join(dir, "asf2.db"), { host: "h" });
    const files: Record<string, string> = {
      nested: "/p/s1/subagents/agent-nested.jsonl",
      wf: "/p/s1/subagents/workflows/wf_a/agent-wf.jsonl",
      flat: "/p/agent-flat.jsonl",
    };
    for (const [id, f] of Object.entries(files))
      store.upsert(row({ messageId: id, sessionId: "s1", agentId: id, sourceFile: f }));
    for (const [id, f] of Object.entries(files))
      expect(store.sessionAgentSourceFile("s1", id)).toBe(f);
    store.close();
  });

  test("falls back to the main transcript when the agent has no file of its own", () => {
    const store = new SqliteStore(join(dir, "asf3.db"), { host: "h" });
    store.upsert(row({
      messageId: "m", sessionId: "s1", agentId: "a1", sourceFile: "/p/s1.jsonl",
    }));
    expect(store.sessionAgentSourceFile("s1", "a1")).toBe("/p/s1.jsonl");
    store.close();
  });

  test("a project dir named after an agent worktree is NOT mistaken for an agent file", () => {
    // The `/` anchor in the LIKE: unanchored, `%agent-%.jsonl` also matches 37
    // real MAIN transcripts sitting in a project dir named `…-agent-worktree`.
    const store = new SqliteStore(join(dir, "asf4.db"), { host: "h" });
    const main = "/p/-Users-rune-source-agent-worktree/s1.jsonl";
    const own = "/p/-Users-rune-source-agent-worktree/s1/subagents/agent-a1.jsonl";
    store.upsert(row({ messageId: "m", sessionId: "s1", agentId: "a1", sourceFile: main }));
    store.upsert(row({
      messageId: "o", sessionId: "s1", agentId: "a1", model: "claude-sonnet-5", sourceFile: own,
    }));
    expect(store.sessionAgentSourceFile("s1", "a1")).toBe(own);
    store.close();
  });

  test("null for an agent that isn't in the session (the membership check)", () => {
    const store = new SqliteStore(join(dir, "asf5.db"), { host: "h" });
    store.upsert(row({
      messageId: "a", sessionId: "s1", agentId: "a1",
      sourceFile: "/p/s1/subagents/agent-a1.jsonl",
    }));
    expect(store.sessionAgentSourceFile("s2", "a1")).toBeNull();
    expect(store.sessionAgentSourceFile("s1", "nope")).toBeNull();
    store.close();
  });
});

describe("session_meta migration (cursor reset only on existing DBs)", () => {
  test("existing populated DB without session_meta drops cursors and gains the table", () => {
    const dbPath = join(dir, "up.db");
    const { Database } = require("bun:sqlite");
    const raw = new Database(dbPath, { create: true });
    // A "current" DB (has agent_id + cursors.open_skills so the other two
    // migrations no-op) but missing session_meta.
    raw.exec(`CREATE TABLE messages (
      message_id TEXT NOT NULL, request_id TEXT NOT NULL DEFAULT '',
      timestamp TEXT NOT NULL, local_date TEXT NOT NULL, model TEXT NOT NULL,
      host TEXT NOT NULL, project TEXT NOT NULL, session_id TEXT,
      source_file TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL,
      cache_write_1h INTEGER NOT NULL, agent_id TEXT,
      PRIMARY KEY (message_id, request_id));
      CREATE TABLE cursors (file TEXT PRIMARY KEY, offset INTEGER NOT NULL,
        size INTEGER NOT NULL, mtime_ms REAL NOT NULL, open_skills TEXT);`);
    raw.query(
      `INSERT INTO messages VALUES ('m1', '', '2026-07-03T10:00:00.000Z',
       '2026-07-03', 'claude-opus-4-8', 'h', '/p', 's1', '/tree/p/main.jsonl',
       1, 0, 0, 0, 0, NULL)`,
    ).run();
    raw.query("INSERT INTO cursors VALUES ('/tree/p/main.jsonl', 10, 10, 1, NULL)").run();
    raw.close();

    const store = new SqliteStore(dbPath, { host: "h" });
    // The cursor was dropped so the next scan re-harvests titles.
    expect(store.get("/tree/p/main.jsonl")).toBeUndefined();
    // session_meta now exists (empty until the re-scan runs).
    const n = (store.db
      .query("SELECT COUNT(*) AS n FROM session_meta")
      .get() as { n: number }).n;
    expect(n).toBe(0);
    // Messages untouched.
    expect(store.count()).toBe(1);
    store.close();
  });

  test("fresh/current DB reopen does NOT drop cursors", () => {
    const dbPath = join(dir, "fresh.db");
    const proj = join(dir, "projects");
    const sub = join(proj, "p");
    require("node:fs").mkdirSync(sub, { recursive: true });
    writeFileSync(
      join(sub, "a.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-07-03T10:00:00.000Z",
        cwd: "/Users/rune/source/private/torrent-manager",
        sessionId: "s1",
        requestId: "req_1",
        message: { id: "m1", model: "claude-opus-4-8", usage: { input_tokens: 10, output_tokens: 0 } },
      }) + "\n",
    );

    const store1 = new SqliteStore(dbPath, { host: "h" });
    const s1 = new UsageScanner({ ...scanOpts, cursors: store1, rows: store1, sessionMeta: store1 });
    s1.scan([proj]);
    const cursorCount = () =>
      (store1.db.query("SELECT COUNT(*) AS n FROM cursors").get() as { n: number }).n;
    expect(cursorCount()).toBeGreaterThan(0);
    store1.close();

    // Reopen the SAME db (session_meta already present → migration no-ops).
    const store2 = new SqliteStore(dbPath, { host: "h" });
    const c2 = (store2.db.query("SELECT COUNT(*) AS n FROM cursors").get() as { n: number }).n;
    expect(c2).toBeGreaterThan(0); // cursors survived the reopen
    store2.close();
  });
});

describe("session-custom-title migration (19)", () => {
  /** A database at user_version 18: `session_meta` with title NOT NULL, no custom_title. */
  function v18(dbPath: string): void {
    const s0 = new SqliteStore(dbPath, { host: "h" });
    s0.upsert(row({ messageId: "m1", sessionId: "s1" }));
    s0.set("/tree/p/main.jsonl", { offset: 10, size: 10, mtimeMs: 1 });
    s0.db.exec(`DROP TABLE session_meta;
      CREATE TABLE session_meta (session_id TEXT PRIMARY KEY, title TEXT NOT NULL,
        created_at TEXT NOT NULL);
      INSERT INTO session_meta VALUES ('s1', 'kept title', '2026-07-03T10:00:00.000Z');
      PRAGMA user_version = 18;`);
    s0.close();
  }

  test("rebuilds session_meta with a nullable title, keeping rows and cursors", () => {
    const dbPath = join(dir, "v18.db");
    v18(dbPath);
    const s = new SqliteStore(dbPath, { host: "h" });
    try {
      expect(SqliteStore.migrationNames()[18]).toBe("session-custom-title");
      expect(
        (s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
      ).toBe(SqliteStore.latestVersion());
      const cols = s.db.query("PRAGMA table_info(session_meta)").all() as {
        name: string;
        notnull: number;
      }[];
      expect(cols.map((c) => [c.name, c.notnull])).toEqual([
        ["session_id", 0],
        ["title", 0],
        ["created_at", 1],
        ["custom_title", 0],
      ]);
      expect(s.sessionPromptTitle("s1")).toBe("kept title");
      expect(s.get("/tree/p/main.jsonl")).toBeDefined();
      s.upsertCustomTitle("s2", "only a name");
      expect(s.sessionDisplayNames(["s2"]).get("s2") ?? null).toBe("only a name");
    } finally {
      s.close();
    }
  });

  test("a second opener that checked before the first committed keeps the first's names", async () => {
    // The race: B finds no `custom_title`, then waits for the write lock while
    // A rebuilds the table and its ingest writes a name. B must re-check under
    // the lock and do nothing; rebuilding again would copy no `custom_title`.
    const dbPath = join(dir, "race.db");
    v18(dbPath);
    const a = new Database(dbPath);
    a.exec("PRAGMA busy_timeout = 60000");
    a.exec("BEGIN IMMEDIATE");
    const storeTs = join(import.meta.dir, "..", "src", "store.ts");
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { Database } from "bun:sqlite";
         import { SqliteStore } from ${JSON.stringify(storeTs)};
         const db = new Database(${JSON.stringify(dbPath)});
         db.exec("PRAGMA busy_timeout = 60000");
         const b = Object.create(SqliteStore.prototype);
         b.db = db;
         console.log("checking");
         b.migrateSessionCustomTitle();
         console.log("done");`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const reader = child.stdout.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("checking");
    // Long enough for B to pass its first check and block on the lock.
    await Bun.sleep(500);
    a.exec(`CREATE TABLE session_meta_v19 (session_id TEXT PRIMARY KEY, title TEXT,
        created_at TEXT NOT NULL, custom_title TEXT);
      INSERT INTO session_meta_v19 (session_id, title, created_at)
        SELECT session_id, title, created_at FROM session_meta;
      DROP TABLE session_meta;
      ALTER TABLE session_meta_v19 RENAME TO session_meta;
      UPDATE session_meta SET custom_title = 'a-name' WHERE session_id = 's1';
      COMMIT;`);
    expect(await child.exited).toBe(0);
    expect(a.query("SELECT title, custom_title FROM session_meta").all()).toEqual([
      { title: "kept title", custom_title: "a-name" },
    ]);
    a.close();
  });
});

describe("agent_links.description migration (an ALTER, and nothing else)", () => {
  test("an existing DB gains the column and KEEPS every cursor", () => {
    const dbPath = join(dir, "desc.db");
    const { Database } = require("bun:sqlite");
    const raw = new Database(dbPath, { create: true });
    // A DB that is current in every other respect — agent_id, open_skills and
    // session_meta all present, so the three older migrations no-op — but whose
    // agent_links predates the description column. This is the shape of the
    // live DB on both machines.
    raw.exec(`CREATE TABLE messages (
      message_id TEXT NOT NULL, request_id TEXT NOT NULL DEFAULT '',
      timestamp TEXT NOT NULL, local_date TEXT NOT NULL, model TEXT NOT NULL,
      host TEXT NOT NULL, project TEXT NOT NULL, session_id TEXT,
      source_file TEXT NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL,
      cache_write_1h INTEGER NOT NULL, agent_id TEXT,
      PRIMARY KEY (message_id, request_id));
      CREATE TABLE cursors (file TEXT PRIMARY KEY, offset INTEGER NOT NULL,
        size INTEGER NOT NULL, mtime_ms REAL NOT NULL, open_skills TEXT);
      CREATE TABLE session_meta (session_id TEXT PRIMARY KEY, title TEXT NOT NULL,
        created_at TEXT NOT NULL);
      CREATE TABLE agent_links (tool_use_id TEXT PRIMARY KEY, agent_id TEXT,
        agent_type TEXT, skill TEXT);`);
    raw.query(
      `INSERT INTO messages VALUES ('m1', '', '2026-07-03T10:00:00.000Z',
       '2026-07-03', 'claude-opus-4-8', 'h', '/p', 's1', '/tree/p/main.jsonl',
       1, 0, 0, 0, 0, NULL)`,
    ).run();
    raw.query("INSERT INTO cursors VALUES ('/tree/p/main.jsonl', 10, 10, 1, NULL)").run();
    raw.query("INSERT INTO agent_links VALUES ('t1', 'a1', 'Explore', NULL)").run();
    raw.close();

    const store = new SqliteStore(dbPath, { host: "h" });
    // The column is there and the pre-existing link kept its NULL — forward-only
    // by design, never backfilled.
    expect(
      (store.db.query("PRAGMA table_info(agent_links)").all() as { name: string }[]).map(
        (c) => c.name,
      ),
    ).toContain("description");
    expect(
      (store.db.query("SELECT description FROM agent_links WHERE tool_use_id = 't1'").get() as {
        description: string | null;
      }).description,
    ).toBeNull();
    // NO CURSOR RESET. A re-read of every transcript re-runs `host =
    // excluded.host` over all history, which is the exact mechanism that
    // corrupted the per-host counters on 2026-07-07.
    expect(store.get("/tree/p/main.jsonl")).toBeDefined();
    expect(store.count()).toBe(1);
    store.close();

    // Idempotent: reopening no-ops rather than re-running the ALTER.
    const again = new SqliteStore(dbPath, { host: "h" });
    expect(again.get("/tree/p/main.jsonl")).toBeDefined();
    again.upsertLink({ toolUseId: "t1", description: "review:correctness" });
    expect(
      (again.db.query("SELECT description FROM agent_links WHERE tool_use_id = 't1'").get() as {
        description: string | null;
      }).description,
    ).toBe("review:correctness");
    again.close();
  });
});

describe("full ingest via scanner matches in-memory aggregates", () => {
  const FIXTURES = join(import.meta.dir, "fixtures", "projects");

  test("SqliteStore day/project totals equal the in-memory scan", async () => {
    const { grandTotals, totalsByDay, totalsByProject } = await import("../src/aggregate");

    const mem = new UsageScanner(scanOpts);
    mem.scan([FIXTURES]);
    const memRows = [...mem.rows.values()];

    const store = new SqliteStore(join(dir, "f.db"), { host: "h" });
    const scanner = new UsageScanner({ ...scanOpts, cursors: store, rows: store });
    scanner.scan([FIXTURES]);

    expect(store.count()).toBe(mem.rowCount);
    expect(store.grandTotals()).toEqual(grandTotals(memRows));
    expect(store.dayTotals()).toEqual(totalsByDay(memRows));
    expect(store.projectTotals()).toEqual(totalsByProject(memRows));
    store.close();
  });
});

describe("SqliteStore.hourTotalsByProject", () => {
  test("buckets by hour+project and folds cost", () => {
    const store = new SqliteStore(join(dir, "h.db"), { host: "h" });
    store.upsert(
      row({ messageId: "a", timestamp: "2026-07-03T10:00:00.000Z", input: 100 }),
    );
    store.upsert(
      row({ messageId: "b", timestamp: "2026-07-03T10:59:00.000Z", input: 50 }),
    );
    const rows = store.hourTotalsByProject({
      from: "2026-07-03T00:00:00Z",
      to: "2026-07-03T23:59:59Z",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.hour).toBe("2026-07-03T10:00:00Z");
    expect(rows[0]!.messages).toBe(2);
    expect(rows[0]!.costUSD).toBeGreaterThan(0);
    store.close();
  });

  test("modelLike restricts the aggregate to matching models", () => {
    const store = new SqliteStore(join(dir, "h2.db"), { host: "h" });
    store.upsert(
      row({
        messageId: "op",
        timestamp: "2026-07-03T10:00:00.000Z",
        model: "claude-opus-4-8",
      }),
    );
    store.upsert(
      row({
        messageId: "fa",
        timestamp: "2026-07-03T10:10:00.000Z",
        model: "claude-fable-5",
      }),
    );
    const window = { from: "2026-07-03T00:00:00Z", to: "2026-07-03T23:59:59Z" };
    expect(store.hourTotalsByProject(window)).toHaveLength(1);
    expect(store.hourTotalsByProject(window)[0]!.messages).toBe(2);

    const fableOnly = store.hourTotalsByProject({
      ...window,
      modelLike: "claude-fable%",
    });
    expect(fableOnly).toHaveLength(1);
    expect(fableOnly[0]!.messages).toBe(1);

    const opusOnly = store.hourTotalsByProject({
      ...window,
      modelLike: "claude-opus%",
    });
    expect(opusOnly[0]!.messages).toBe(1);
    // The two model subsets partition the unfiltered bucket exactly.
    const all = store.hourTotalsByProject(window)[0]!;
    expect(fableOnly[0]!.costUSD + opusOnly[0]!.costUSD).toBeCloseTo(all.costUSD);
    expect(fableOnly[0]!.totalTokens + opusOnly[0]!.totalTokens).toBe(
      all.totalTokens,
    );
    store.close();
  });
});

describe("SqliteStore.delegationByModel", () => {
  const SINCE = "2026-07-03T10:00:00.000Z";
  const NOW = "2026-07-03T11:00:00.000Z"; // 60-min window
  const at = (m: number) =>
    `2026-07-03T10:${String(m).padStart(2, "0")}:00.000Z`;

  // Index rows by "parent→child" so assertions read declaratively.
  const index = (rows: DelegationRow[]) => {
    const m = new Map<string, DelegationRow>();
    for (const r of rows) m.set(`${r.parentModel}=>${r.childModel}`, r);
    return m;
  };

  test("main loop → itself, subagents → their model, under the parent model", () => {
    const store = new SqliteStore(join(dir, "d.db"), { host: "h" });
    // Session s1: Fable main loop, delegating to an Opus subagent and a Sonnet
    // subagent. Parent has only one main model, so it is trivially the parent.
    store.upsert(row({ messageId: "m1", timestamp: at(5), sessionId: "s1", agentId: null, model: "claude-fable-5", input: 2000, output: 400 }));
    store.upsert(row({ messageId: "s1a", timestamp: at(6), sessionId: "s1", agentId: "a1", model: "claude-opus-4-8", input: 5000, output: 900 }));
    store.upsert(row({ messageId: "s1b", timestamp: at(7), sessionId: "s1", agentId: "a2", model: "claude-sonnet-5", input: 1000, output: 100 }));

    const rows = store.delegationByModel(SINCE, NOW);
    // Every row is under the Fable parent (no unattributed here).
    expect(rows.every((r) => r.parentModel === "claude-fable-5")).toBe(true);
    const ix = index(rows);
    // Kept-for-itself slice = the main-loop row.
    const own = ix.get("claude-fable-5=>claude-fable-5")!;
    expect(own.messages).toBe(1);
    expect(own.totalTokens).toBe(2400);
    expect(own.costUSD).toBeCloseTo(
      costForTokens("claude-fable-5", { input: 2000, output: 400, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }),
      10,
    );
    // Delegated slices carry the child's own model.
    expect(ix.get("claude-fable-5=>claude-opus-4-8")!.totalTokens).toBe(5900);
    expect(ix.get("claude-fable-5=>claude-sonnet-5")!.totalTokens).toBe(1100);
    store.close();
  });

  test("same-model subagent is delegation, NOT folded into the parent's own slice", () => {
    const store = new SqliteStore(join(dir, "d.db"), { host: "h" });
    // The default fable-orchestrate shape: an opus main loop spawning opus
    // subagents (subagents inherit the session model). Both share the opus model,
    // so the naive (parentModel, childModel) key would merge them and report
    // "nothing delegated". They must stay two distinct opus→opus rows.
    store.upsert(row({ messageId: "m1", timestamp: at(5), sessionId: "s1", agentId: null, model: "claude-opus-4-8", input: 2000, output: 400 }));
    store.upsert(row({ messageId: "s1a", timestamp: at(6), sessionId: "s1", agentId: "a1", model: "claude-opus-4-8", input: 5000, output: 900 }));
    store.upsert(row({ messageId: "s1b", timestamp: at(7), sessionId: "s1", agentId: "a2", model: "claude-opus-4-8", input: 1000, output: 100 }));

    const rows = store.delegationByModel(SINCE, NOW);
    // Two opus→opus rows: one self (the main loop), one delegated (the subagents).
    const opusRows = rows.filter(
      (r) => r.parentModel === "claude-opus-4-8" && r.childModel === "claude-opus-4-8",
    );
    expect(opusRows).toHaveLength(2);
    const self = opusRows.find((r) => r.isSelf)!;
    const deleg = opusRows.find((r) => !r.isSelf)!;
    // Own = the main-loop cost only.
    expect(self.messages).toBe(1);
    expect(self.totalTokens).toBe(2400);
    expect(self.costUSD).toBeCloseTo(
      costForTokens("claude-opus-4-8", { input: 2000, output: 400, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }),
      10,
    );
    // Delegated = the two same-model subagents, summed, flagged NOT self.
    expect(deleg.messages).toBe(2);
    expect(deleg.totalTokens).toBe(7000);
    // Reconciliation still holds despite the split key.
    const recent = store.recentByProjectModel(SINCE, NOW);
    expect(rows.reduce((n, r) => n + r.totalTokens, 0)).toBe(
      recent.models.reduce((n, m) => n + m.tokens, 0),
    );
    expect(rows.reduce((n, r) => n + r.costUSD, 0)).toBeCloseTo(
      recent.models.reduce((n, m) => n + m.costUSD, 0),
      10,
    );
    store.close();
  });

  test("model switch mid-session: parent = the max-COST main model, not row count", () => {
    const store = new SqliteStore(join(dir, "d.db"), { host: "h" });
    // s1 main loop switches Sonnet → Opus. Sonnet has MORE main rows/tokens, but
    // Opus costs more per token, so Opus must win the parent — the exact edge the
    // plan calls out (cost, not count / not last-model-wins).
    store.upsert(row({ messageId: "sonA", timestamp: at(1), sessionId: "s1", agentId: null, model: "claude-sonnet-5", input: 10000, output: 0 }));
    store.upsert(row({ messageId: "sonB", timestamp: at(2), sessionId: "s1", agentId: null, model: "claude-sonnet-5", input: 4000, output: 0 }));
    store.upsert(row({ messageId: "opA", timestamp: at(3), sessionId: "s1", agentId: null, model: "claude-opus-4-8", input: 10000, output: 0 }));
    // A subagent so the parent has something to delegate to.
    store.upsert(row({ messageId: "sub", timestamp: at(4), sessionId: "s1", agentId: "a1", model: "claude-haiku-4-5", input: 1000, output: 0 }));

    // Sonnet main cost = 14000/1e6*3 = 0.042; Opus main cost = 10000/1e6*5 = 0.05.
    const rows = store.delegationByModel(SINCE, NOW);
    // Parent resolves to Opus for the whole session.
    expect(new Set(rows.map((r) => r.parentModel))).toEqual(new Set(["claude-opus-4-8"]));
    const ix = index(rows);
    // BOTH main models fold into the "kept for itself" (opus→opus) slice — the
    // switched-away Sonnet spend still counts toward the max-cost parent.
    const own = ix.get("claude-opus-4-8=>claude-opus-4-8")!;
    expect(own.messages).toBe(3);
    expect(own.totalTokens).toBe(24000);
    // The haiku subagent is delegated under the opus parent.
    expect(ix.get("claude-opus-4-8=>claude-haiku-4-5")!.totalTokens).toBe(1000);
    store.close();
  });

  test("a session that is 100% subagent rows is unattributed (no parent to derive)", () => {
    const store = new SqliteStore(join(dir, "d.db"), { host: "h" });
    // No main-loop (agent_id IS NULL) row in the window → no parent model.
    store.upsert(row({ messageId: "o1", timestamp: at(5), sessionId: "orphan", agentId: "a1", model: "claude-opus-4-8", input: 3000, output: 0 }));
    store.upsert(row({ messageId: "o2", timestamp: at(6), sessionId: "orphan", agentId: "a1", model: "claude-opus-4-8", input: 2000, output: 0 }));

    const rows = store.delegationByModel(SINCE, NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.parentModel).toBe(UNATTRIBUTED_PARENT);
    expect(rows[0]!.childModel).toBe("claude-opus-4-8");
    expect(rows[0]!.totalTokens).toBe(5000);
    store.close();
  });

  test("NULL session_id rows are unattributed, never misassigned to a real parent", () => {
    const store = new SqliteStore(join(dir, "d.db"), { host: "h" });
    // A real attributed session…
    store.upsert(row({ messageId: "m1", timestamp: at(5), sessionId: "s1", agentId: null, model: "claude-fable-5", input: 2000, output: 0 }));
    // …plus a NULL-session main-loop row (older data / no session id).
    store.upsert(row({ messageId: "n1", timestamp: at(6), sessionId: null, agentId: null, model: "claude-opus-4-8", input: 1000, output: 0 }));
    // …and a NULL-session subagent row.
    store.upsert(row({ messageId: "n2", timestamp: at(7), sessionId: null, agentId: "a9", model: "claude-sonnet-5", input: 500, output: 0 }));

    const ix = index(store.delegationByModel(SINCE, NOW));
    // The Fable session stays attributed.
    expect(ix.get("claude-fable-5=>claude-fable-5")!.totalTokens).toBe(2000);
    // Both NULL-session rows land in the unattributed bucket, keyed by their own
    // model — none of them became a Fable child.
    expect(ix.get(`${UNATTRIBUTED_PARENT}=>claude-opus-4-8`)!.totalTokens).toBe(1000);
    expect(ix.get(`${UNATTRIBUTED_PARENT}=>claude-sonnet-5`)!.totalTokens).toBe(500);
    store.close();
  });

  test("reconciliation: delegation rows sum to the same window total as recentByProjectModel", () => {
    const store = new SqliteStore(join(dir, "d.db"), { host: "h" });
    // A mix: an attributed session with a subagent, an orphaned subagent session,
    // and a NULL-session row — every attribution path present at once.
    store.upsert(row({ messageId: "m1", timestamp: at(5), sessionId: "s1", agentId: null, model: "claude-fable-5", input: 2000, output: 400, cacheRead: 8000 }));
    store.upsert(row({ messageId: "s1a", timestamp: at(6), sessionId: "s1", agentId: "a1", model: "claude-opus-4-8", input: 5000, output: 900 }));
    store.upsert(row({ messageId: "o1", timestamp: at(7), sessionId: "orphan", agentId: "a2", model: "claude-sonnet-5", input: 1000, output: 100 }));
    store.upsert(row({ messageId: "n1", timestamp: at(8), sessionId: null, agentId: null, model: "claude-haiku-4-5", input: 700, output: 50 }));

    const del = store.delegationByModel(SINCE, NOW);
    const delCost = del.reduce((n, r) => n + r.costUSD, 0);
    const delTokens = del.reduce((n, r) => n + r.totalTokens, 0);
    const delMsgs = del.reduce((n, r) => n + r.messages, 0);

    const recent = store.recentByProjectModel(SINCE, NOW);
    const recentCost = recent.models.reduce((n, m) => n + m.costUSD, 0);
    const recentTokens = recent.models.reduce((n, m) => n + m.tokens, 0);

    // Same rows, different grouping — the totals must match exactly (within float
    // tolerance for cost). This is the API gate-3 invariant at the store level.
    expect(delCost).toBeCloseTo(recentCost, 10);
    expect(delTokens).toBe(recentTokens);
    expect(delMsgs).toBe(4);
    store.close();
  });
});

describe("schema versioning and migrations", () => {
  test("a fresh store stamps the head version and re-opens as a no-op", () => {
    const p = join(dir, "v.db");
    const logs: string[] = [];
    const a = new SqliteStore(p, { host: "h", onOpenLog: (l) => logs.push(l) });
    const v = (a.db.query("PRAGMA user_version").get() as { user_version: number })
      .user_version;
    expect(v).toBeGreaterThan(0);
    // A brand-new DB has nothing stored, so `absolutize-paths` is satisfied
    // without a base and the head version is reached on the first open.
    a.close();

    const logs2: string[] = [];
    const b = new SqliteStore(p, { host: "h", onOpenLog: (l) => logs2.push(l) });
    expect(
      (b.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(v);
    // Nothing pending => the histogram STILL speaks, and says so as a
    // version-and-hosts line rather than an "attempting migration" one. That is
    // the point of the change: the ten `example-mini` rows migration 11 cleans
    // up drifted in while this database sat at head, where a pending-only
    // pre-flight had nothing to attach itself to.
    expect(logs2).toEqual([`[store] at user_version ${v}; hosts: (empty)`]);
    b.close();
  });

  test("the open-time histogram names every host before a migration runs", () => {
    const p = join(dir, "h.db");
    const a = new SqliteStore(p, { host: "h" });
    a.upsert(row({ messageId: "x1", host: "mini" }));
    a.upsert(row({ messageId: "x2", host: "macpro" }));
    a.upsert(row({ messageId: "x3", host: "macpro" }));
    expect(a.hostHistogram()).toEqual([
      { host: "macpro", messages: 2 },
      { host: "mini", messages: 1 },
    ]);
    a.close();

    // Force the list to be pending again so the pre-flight fires.
    const raw = new SqliteStore(p, { host: "h" });
    raw.db.exec("PRAGMA user_version = 0");
    raw.close();
    const logs: string[] = [];
    new SqliteStore(p, { host: "h", onOpenLog: (l) => logs.push(l) }).close();
    expect(logs.length).toBe(2);
    expect(logs[0]).toContain("attempting migration 0 -> ");
    expect(logs[0]).toContain("macpro=2");
    expect(logs[0]).toContain("mini=1");
    // The second line is the ACHIEVED version. The first names the target it is
    // trying for, which a declining step can leave unreached — a log that only
    // pre-announced would have claimed a migration that did not happen.
    expect(logs[1]).toMatch(/^\[store\] migration finished at user_version \d+$/);
  });

  test("a declined migration says so, and only through onOpenLog", () => {
    const p = join(dir, "declined.db");
    const s0 = new SqliteStore(p, { host: "h" });
    s0.upsert(row({ messageId: "d1", sourceFile: "data/remote/macpro/p/s.jsonl" }));
    s0.db.exec("PRAGMA user_version = 0");
    s0.close();

    const logs: string[] = [];
    // No base => absolutize-paths declines. Without a sink NOTHING is printed:
    // this is library code, and the three `console.warn`s this replaced landed
    // in the output of every test that opened such a store.
    const s = new SqliteStore(p, { host: "h", onOpenLog: (l) => logs.push(l) });
    expect(
      (s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(4);
    expect(logs.some((l) => l.includes("no absolute pathBase was supplied"))).toBe(true);
    expect(logs.at(-1)).toContain("migration finished at user_version 4");
    expect(logs.at(-1)).toContain("declined");
    s.close();
  });

  /**
   * A DB holding `n` `example-mini` rows in each host-bearing table, rewound to
   * user_version 10 so migration 11 is the only pending step.
   */
  const staleHostDb = (
    name: string,
    n: number,
    opts: { texts?: number; unindexed?: number } = {},
  ): string => {
    const texts = opts.texts ?? n;
    const p = join(dir, name);
    const s = new SqliteStore(p, { host: "h" });
    const text = (i: number, body = `stale row ${i} about hardening`) =>
      s.upsertText({
        sessionId: "s1",
        uuid: `u${i}`,
        kind: "user",
        project: "/p",
        host: "example-mini",
        timestamp: "2026-07-03T10:00:00.000Z",
        text: body,
      });
    for (let i = 0; i < n; i++) s.upsert(row({ messageId: `s${i}`, host: "example-mini" }));
    for (let i = 0; i < texts; i++) text(i);
    // Rows the FTS index never saw — the shape of an install whose
    // `make backfill-search` never ran. Dropping the mirroring trigger is how
    // `planPathRows`' pre-backfill test builds the same state.
    //
    // LONGER THAN EVERYTHING THE INDEX HOLDS, and that is load-bearing. Measured
    // on this schema: fts5 raises SQLITE_CORRUPT on the retraction exactly when
    // it would take the index's running token total below zero — 1 indexed token
    // and a 21-token retraction throws, 25 indexed tokens and the same
    // retraction does not, it just leaves the index wrong. Both states are what
    // the coverage check refuses; this is the one that reproduces the crash, so
    // it is the one the fixture builds.
    if (opts.unindexed) {
      s.db.exec("DROP TRIGGER message_text_ai");
      for (let i = 0; i < opts.unindexed; i++) {
        text(1000 + i, `zzunindexed${i} aa bb cc dd ee ff gg hh ii jj kk ll mm nn oo pp qq rr ss tt`);
      }
      s.db.exec(
        `CREATE TRIGGER message_text_ai AFTER INSERT ON message_text BEGIN
           INSERT INTO message_text_fts(rowid, text) VALUES (new.id, new.text);
         END`,
      );
    }
    // Plus a row that must NOT move: the relabel is scoped to one literal label.
    s.upsert(row({ messageId: "keep", host: "macpro" }));
    s.db.exec("PRAGMA user_version = 10");
    s.close();
    return p;
  };

  const hostCount = (s: SqliteStore, table: string, host: string): number =>
    (
      s.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE host = ?`).get(host) as {
        n: number;
      }
    ).n;

  test("migration 11 relabels example-mini to mini in both host-bearing tables", () => {
    const p = staleHostDb("relabel.db", 10);
    const logs: string[] = [];
    const s = new SqliteStore(p, { host: "h", onOpenLog: (l) => logs.push(l) });
    expect(
      (s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(SqliteStore.latestVersion());
    expect(hostCount(s, "messages", "example-mini")).toBe(0);
    expect(hostCount(s, "message_text", "example-mini")).toBe(0);
    expect(hostCount(s, "messages", "mini")).toBe(10);
    expect(hostCount(s, "message_text", "mini")).toBe(10);
    // Scoped: the macpro row is untouched.
    expect(hostCount(s, "messages", "macpro")).toBe(1);
    expect(logs.some((l) => l.includes("relabelled host example-mini -> mini"))).toBe(true);
    // The FTS triggers fired on those UPDATEs — a delete+insert of the same text
    // at the same rowid — so the index still answers over a relabelled row.
    const hits = s.db
      .query(
        `SELECT t.uuid AS uuid FROM message_text_fts f
           JOIN message_text t ON t.id = f.rowid
         WHERE message_text_fts MATCH 'hardening' ORDER BY t.id`,
      )
      .all() as { uuid: string }[];
    expect(hits.length).toBe(10);
    s.close();
  });

  test("…and a second run relabels nothing, saying nothing", () => {
    const p = staleHostDb("relabel-idem.db", 3);
    new SqliteStore(p, { host: "h" }).close();
    const logs: string[] = [];
    const s = new SqliteStore(p, { host: "h", onOpenLog: (l) => logs.push(l) });
    expect(hostCount(s, "messages", "mini")).toBe(3);
    expect(logs.some((l) => l.includes("relabelled host"))).toBe(false);
    s.close();
    // Rewinding the stamp re-runs the migration over an already-clean DB: it
    // finds zero rows and returns satisfied, rather than declining forever.
    const t0 = new SqliteStore(p, { host: "h" });
    t0.db.exec("PRAGMA user_version = 10");
    t0.close();
    const logs2: string[] = [];
    const t = new SqliteStore(p, { host: "h", onOpenLog: (l) => logs2.push(l) });
    expect(
      (t.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(SqliteStore.latestVersion());
    expect(logs2.some((l) => l.includes("relabelled host"))).toBe(false);
    t.close();
  });

  test("migration 11 DECLINES past the ceiling instead of throwing", () => {
    // 51 > the ceiling of 50. A throw here would be a launchd KeepAlive crash
    // loop, because migrations run in the constructor of `serve`'s own store —
    // so the signal is a decline, which pins user_version at 10 and blocks every
    // later migration until a human looks. The rows are left ALONE: relabelling
    // and then declining would destroy the evidence the decline exists to
    // preserve, and the retry at the next open would find nothing.
    const p = staleHostDb("relabel-ceiling.db", 51);
    const logs: string[] = [];
    let s!: SqliteStore;
    expect(() => {
      s = new SqliteStore(p, { host: "h", onOpenLog: (l) => logs.push(l) });
    }).not.toThrow();
    expect(
      (s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(10);
    expect(hostCount(s, "messages", "example-mini")).toBe(51);
    expect(hostCount(s, "message_text", "example-mini")).toBe(51);
    expect(hostCount(s, "messages", "mini")).toBe(0);
    expect(
      logs.some((l) => l.includes("declining to relabel host example-mini -> mini")),
    ).toBe(true);
    expect(logs.at(-1)).toContain("migration finished at user_version 10");
    expect(logs.at(-1)).toContain("declined");
    s.close();
  });

  test("…and 50 exactly is still relabelled — the ceiling is a ceiling", () => {
    const p = staleHostDb("relabel-at-ceiling.db", 50);
    const s = new SqliteStore(p, { host: "h" });
    expect(hostCount(s, "messages", "mini")).toBe(50);
    expect(
      (s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(SqliteStore.latestVersion());
    s.close();
  });

  test("…and message_text ALONE over the ceiling declines, with messages under it", () => {
    // The `texts > CEILING` half of the clause, which the two tests above cannot
    // see: they move both tables together, so either half alone would pass them.
    // The tables are not written in lockstep — `message_text` holds only user
    // and assistant prose, so a corpus can be far past the ceiling in one and
    // under it in the other.
    const p = staleHostDb("relabel-texts-only.db", 1, { texts: 51 });
    const logs: string[] = [];
    const s = new SqliteStore(p, { host: "h", onOpenLog: (l) => logs.push(l) });
    expect(
      (s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(10);
    expect(hostCount(s, "messages", "example-mini")).toBe(1);
    expect(hostCount(s, "message_text", "example-mini")).toBe(51);
    expect(hostCount(s, "messages", "mini")).toBe(0);
    expect(logs.some((l) => l.includes("1 messages and 51 message_text rows"))).toBe(true);
    s.close();
  });

  test("migration 11 DECLINES on an un-backfilled search index instead of corrupting", () => {
    // THE CRASH LOOP THIS AVOIDS. `message_text_au` asks fts5 to delete
    // `old.id` from the index, and an external-content index that never got its
    // `make backfill-search` does not hold that rowid — fts5 answers with
    // SQLITE_CORRUPT ("database disk image is malformed"), thrown out of the
    // SqliteStore constructor, which under the serve LaunchAgent is a KeepAlive
    // restart loop with no dashboard. The deployed database is fully indexed;
    // an install that never ran the backfill is exactly the one meeting this
    // migration for the first time.
    //
    // WHETHER IT THROWS DEPENDS ON THE ROW, measured (see `staleHostDb`): a
    // retraction big enough to take the index's token total negative throws, a
    // smaller one relabels, stamps user_version 11 and leaves the index quietly
    // holding a retraction for a row it never had. So the check is "is every row
    // this is about to UPDATE in the index", not "did the UPDATE throw" — the
    // silent shape is the worse of the two, and neither is acceptable.
    const p = staleHostDb("relabel-unindexed.db", 2, { texts: 1, unindexed: 1 });
    const logs: string[] = [];
    let s!: SqliteStore;
    expect(() => {
      s = new SqliteStore(p, { host: "h", onOpenLog: (l) => logs.push(l) });
    }).not.toThrow();
    expect(
      (s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(10);
    // Nothing was relabelled: a decline that had already written would have
    // erased what the retry at the next open is supposed to find.
    expect(hostCount(s, "messages", "example-mini")).toBe(2);
    expect(hostCount(s, "message_text", "example-mini")).toBe(2);
    expect(hostCount(s, "messages", "mini")).toBe(0);
    const declined = logs.find((l) => l.includes("declining to relabel host"));
    expect(declined).toContain(
      "1 of the 2 message_text rows carrying it are not in the search index",
    );
    // The message names the fix, because the operator's next move is a command.
    expect(declined).toContain("backfill-search");
    s.close();

    // ...and once the index covers them, the same database migrates.
    const t0 = new SqliteStore(p, { host: "h" });
    t0.db.exec(
      `INSERT INTO message_text_fts(rowid, text)
         SELECT id, text FROM message_text
          WHERE id NOT IN (SELECT id FROM message_text_fts_docsize)`,
    );
    t0.db.exec("PRAGMA user_version = 10");
    t0.close();
    const t = new SqliteStore(p, { host: "h" });
    expect(
      (t.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(SqliteStore.latestVersion());
    expect(hostCount(t, "message_text", "mini")).toBe(2);
    t.close();
  });

  test("the relabel line reports what the UPDATEs wrote, not a pre-count", () => {
    // WHY THE DIFFERENCE MATTERS: the counts and the writes used to sit either
    // side of `BEGIN IMMEDIATE`, so a second opener that lost the race logged
    // "relabelled 10 messages" for rows the winner had already moved — a false
    // entry in the only record this migration leaves. Both halves are now inside
    // the write lock and the line is built from `changes()`.
    //
    // A concurrent opener is not something a single process can stage
    // deterministically (the race window is between two autocommit statements),
    // so the two numbers are forced apart another way: a BEFORE UPDATE trigger
    // that RAISE(IGNORE)s some rows makes the UPDATE skip them, which is the one
    // shape where `changes()` and a count of matching rows disagree.
    const p = staleHostDb("relabel-changes.db", 10);
    // A RAW connection, not a `SqliteStore`: opening one runs the migrations,
    // and this fixture has to still be at user_version 10 afterwards.
    const seed = new Database(p);
    seed.exec(
      `UPDATE messages SET session_id = 'skip'
        WHERE message_id IN ('s0', 's1', 's2', 's3')`,
    );
    seed.exec(
      `CREATE TRIGGER skip_four BEFORE UPDATE ON messages WHEN old.session_id = 'skip'
       BEGIN SELECT RAISE(IGNORE); END`,
    );
    seed.close();

    const logs: string[] = [];
    const s = new SqliteStore(p, { host: "h", onOpenLog: (l) => logs.push(l) });
    expect(hostCount(s, "messages", "example-mini")).toBe(4);
    expect(hostCount(s, "messages", "mini")).toBe(6);
    expect(
      logs.some((l) =>
        l.includes("relabelled host example-mini -> mini: 6 messages, 10 message_text rows"),
      ),
    ).toBe(true);
    s.close();
  });

  test("MIGRATIONS is rejected if a future append breaks the dispatch order", () => {
    // The dispatch is two passes around SCHEMA, so array order is only the real
    // order WITHIN a phase. Both halves of the assertion, exercised directly —
    // the list itself is correct, so there is nothing else to check them on.
    const check = (
      ms: { version: number; name: string; phase: "pre-schema" | "post-schema" }[],
    ) => {
      const orig = (SqliteStore as unknown as { MIGRATIONS: unknown }).MIGRATIONS;
      (SqliteStore as unknown as { MIGRATIONS: unknown }).MIGRATIONS = ms;
      try {
        (SqliteStore as unknown as { assertMigrationOrder(): void }).assertMigrationOrder();
      } finally {
        (SqliteStore as unknown as { MIGRATIONS: unknown }).MIGRATIONS = orig;
      }
    };
    expect(() =>
      check([
        { version: 1, name: "a", phase: "pre-schema" },
        { version: 1, name: "b", phase: "pre-schema" },
      ]),
    ).toThrow(/strictly ascending/);
    expect(() =>
      check([
        { version: 1, name: "a", phase: "pre-schema" },
        { version: 3, name: "gap", phase: "pre-schema" },
      ]),
    ).toThrow(/gapless/);
    expect(() =>
      check([
        { version: 1, name: "a", phase: "post-schema" },
        { version: 2, name: "b", phase: "pre-schema" },
      ]),
    ).toThrow(/pre-schema but follows a post-schema one/);
    // And the real list passes, on every open — this is the assertion firing in
    // anger if anyone appends wrongly.
    expect(() =>
      new SqliteStore(join(dir, "order-ok.db"), { host: "h" }).close(),
    ).not.toThrow();
  });
});

describe("path absolutization migration", () => {
  /** A store seeded with one relative source_file + its cursor, at version 0. */
  const seedRelative = (p: string, rel: string) => {
    const s = new SqliteStore(p, { host: "h" });
    s.upsert(row({ messageId: "r1", sourceFile: rel }));
    s.set(rel, { offset: 42, size: 42, mtimeMs: 1 });
    s.db.exec("PRAGMA user_version = 0");
    s.close();
  };

  test("rewrites relative keys against the given base and keeps cursors intact", () => {
    const p = join(dir, "abs.db");
    // The base has to contain the key's three-segment prefix on disk, which is
    // the guard that the base is the RIGHT one.
    const rel = "data/remote/macpro/proj/s.jsonl";
    mkdirSync(join(dir, "data/remote/macpro/proj"), { recursive: true });
    seedRelative(p, rel);

    const s = new SqliteStore(p, { host: "h", pathBase: dir });
    expect(
      (s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBeGreaterThanOrEqual(5);
    expect(
      (s.db.query("SELECT source_file f FROM messages").get() as { f: string }).f,
    ).toBe(join(dir, rel));
    // The cursor moved with it, at its offset — that is the whole point: no
    // re-read, so no re-upsert of history under a new host label.
    expect(s.get(join(dir, rel))).toEqual({ offset: 42, size: 42, mtimeMs: 1 });
    expect(s.get(rel)).toBeUndefined();
    expect(s.hostHistogram()).toEqual([{ host: "h", messages: 1 }]);
    s.close();
  });

  test("declines (and stays retryable) with no base — never falls back to a cwd", () => {
    const p = join(dir, "nobase.db");
    const rel = "data/remote/macpro/proj/s.jsonl";
    mkdirSync(join(dir, "data/remote/macpro/proj"), { recursive: true });
    seedRelative(p, rel);

    const s = new SqliteStore(p, { host: "h" });
    expect(
      (s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(4);
    expect(
      (s.db.query("SELECT source_file f FROM messages").get() as { f: string }).f,
    ).toBe(rel);
    s.close();

    // Retried, and satisfied, once the base shows up.
    const t = new SqliteStore(p, { host: "h", pathBase: dir });
    expect(
      (t.db.query("SELECT source_file f FROM messages").get() as { f: string }).f,
    ).toBe(join(dir, rel));
    t.close();
  });

  test("declines when the base does not have the keys' prefix on disk", () => {
    const p = join(dir, "wrongbase.db");
    seedRelative(p, "data/remote/macpro/proj/s.jsonl"); // prefix NOT created
    const s = new SqliteStore(p, { host: "h", pathBase: dir });
    expect(
      (s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(4);
    expect(
      (s.db.query("SELECT source_file f FROM messages").get() as { f: string }).f,
    ).toBe("data/remote/macpro/proj/s.jsonl");
    s.close();
  });

  test("is idempotent: a second open changes nothing", () => {
    const p = join(dir, "idem.db");
    const rel = "data/remote/macpro/proj/s.jsonl";
    mkdirSync(join(dir, "data/remote/macpro/proj"), { recursive: true });
    seedRelative(p, rel);
    const a = new SqliteStore(p, { host: "h", pathBase: dir });
    const snap = a.db.query("SELECT source_file f FROM messages").all();
    const cur = a.db.query("SELECT file, offset FROM cursors").all();
    a.close();
    const b = new SqliteStore(p, { host: "h", pathBase: dir });
    expect(b.db.query("SELECT source_file f FROM messages").all()).toEqual(snap);
    expect(b.db.query("SELECT file, offset FROM cursors").all()).toEqual(cur);
    b.close();
  });
});

describe("foreign-checkout key warning", () => {
  /** Seed one message + its cursor at `file`, with no log sink listening. */
  const seed = (p: string, file: string) => {
    const s = new SqliteStore(p, { host: "h", pathBase: dir });
    s.upsert(row({ messageId: "m1", sourceFile: file }));
    s.set(file, { offset: 1, size: 1, mtimeMs: 1 });
    s.close();
  };

  /** The warning line from one open, or undefined if it stayed silent. */
  const openFor = (p: string, pathBase: string): string | undefined => {
    const logs: string[] = [];
    new SqliteStore(p, { host: "h", pathBase, onOpenLog: (l) => logs.push(l) }).close();
    return logs.find((l) => l.includes("another checkout"));
  };

  test("counts the two tables separately, and excludes the base's own rows", () => {
    const p = join(dir, "fc-counts.db");
    const s0 = new SqliteStore(p, { host: "h", pathBase: dir });
    // ASYMMETRIC on purpose: 3 stranded rows behind 1 stranded cursor, plus a
    // row and a cursor under the base itself. Equal counts would let the two
    // numbers be swapped, or the base's own subtree be folded into the stranded
    // total, with every assertion still passing.
    const foreign = `${dir}-pr2/data/remote/macpro/proj/s.jsonl`;
    for (const i of [0, 1, 2]) {
      s0.upsert(row({ messageId: `f${i}`, sourceFile: foreign }));
    }
    s0.set(foreign, { offset: 1, size: 1, mtimeMs: 1 });
    const mine = join(dir, "data/remote/macpro/proj/s.jsonl");
    s0.upsert(row({ messageId: "mine", sourceFile: mine }));
    s0.set(mine, { offset: 1, size: 1, mtimeMs: 1 });
    s0.close();
    expect(openFor(p, dir)).toContain("3 messages.source_file and 1 cursor keys");
  });

  test("sees a checkout that has rows but no cursor left", () => {
    const p = join(dir, "fc-nocursor.db");
    const s0 = new SqliteStore(p, { host: "h", pathBase: dir });
    // Cursors are deleted on purpose — by two migrations, by `ingest --relink`,
    // and by the remedy this warning itself recommends. A probe that read only
    // `cursors` went silent here while the rows stayed stranded.
    s0.upsert(row({ sourceFile: `${dir}-pr2/data/remote/macpro/proj/s.jsonl` }));
    s0.close();
    const line = openFor(p, dir);
    expect(line).toContain(`${dir}-pr2`);
    expect(line).toContain("1 messages.source_file and 0 cursor keys");
  });

  test("fires INSIDE the worktree too — the open that causes the damage", () => {
    const p = join(dir, "fc-reverse.db");
    seed(p, join(dir, "data/remote/macpro/proj/s.jsonl"));
    // The base is the worktree and the keys are the deployed checkout's: the
    // ingest that is about to relabel all of history, warned at the moment it
    // runs rather than after the worktree is deleted.
    const line = openFor(p, `${dir}-pr2`);
    expect(line).toBeDefined();
    expect(line).toContain(dir);
  });

  test("fires for a base sitting directly in the filesystem root", () => {
    const p = join(dir, "fc-root.db");
    // The parent is `/`, where a naive `parent + "/"` prefix is `//` and matches
    // no key at all — the guard would be silent everywhere, not just here.
    seed(p, "/claude-usage-pr2/data/remote/macpro/proj/s.jsonl");
    expect(openFor(p, "/claude-usage")).toContain("/claude-usage-pr2");
  });

  test("silent for keys under the base, and for keys nowhere near it", () => {
    const p = join(dir, "fc-ok.db");
    seed(p, join(dir, "data/remote/macpro/proj/s.jsonl"));
    const s0 = new SqliteStore(p, { host: "h", pathBase: dir });
    // A local transcript root is not under the base and never was — the whole
    // reason this is a sibling test rather than a "not under the base" one.
    const local = "/Users/rune/.claude/projects/p/s.jsonl";
    s0.upsert(row({ messageId: "m2", sourceFile: local }));
    s0.set(local, { offset: 1, size: 1, mtimeMs: 1 });
    s0.close();
    expect(openFor(p, dir)).toBeUndefined();
  });

  test("silent for an unrelated sibling — the relation is a name prefix", () => {
    const p = join(dir, "fc-unrelated.db");
    seed(p, join(dirname(dir), "muninn/data/remote/macpro/proj/s.jsonl"));
    expect(openFor(p, dir)).toBeUndefined();
  });

});

describe("known-host guard", () => {
  test("refuses a row whose host is not a configured label", () => {
    const store = new SqliteStore(join(dir, "kh.db"), {
      host: "mini",
      knownHosts: ["mini", "macpro"],
    });
    store.upsert(row({ messageId: "ok1", host: "macpro" }));
    expect(() => store.upsert(row({ messageId: "bad", host: "example-laptop" }))).toThrow(
      /example-laptop/,
    );
    // The refusal is a refusal: nothing landed, and the rows already stored keep
    // their labels.
    expect(store.count()).toBe(1);
    expect(store.hostHistogram()).toEqual([{ host: "macpro", messages: 1 }]);
    store.close();
  });

  test("the store's own default host is checked too, not just a stamped one", () => {
    const store = new SqliteStore(join(dir, "kh2.db"), {
      host: "some-raw-hostname",
      knownHosts: ["mini", "macpro"],
    });
    expect(() => store.upsert(row({ messageId: "d", host: undefined }))).toThrow(
      /some-raw-hostname/,
    );
    store.close();
  });

});

describe("one session-project rule", () => {
  /** A session split across two projects, with the cost weighted onto `big`. */
  const seed = (store: SqliteStore) => {
    // `zzz-small` sorts LAST, so MAX(project) — the old detail rule — picks it.
    store.upsert(
      row({ messageId: "b1", sessionId: "s", project: "/a/big", input: 1_000_000 }),
    );
    store.upsert(
      row({ messageId: "s1", sessionId: "s", project: "/zzz-small", input: 10 }),
    );
  };

  test("list and detail agree, on the max-cost project", () => {
    const store = new SqliteStore(join(dir, "sp.db"), { host: "h" });
    seed(store);
    expect(store.sessionProject("s")).toBe("/a/big");
    expect(store.sessionDetail("s")!.project).toBe("/a/big");
    expect(store.sessions().find((x) => x.sessionId === "s")!.project).toBe("/a/big");
    store.close();
  });

  test("a project-scoped list still labels its sessions with that project", () => {
    const store = new SqliteStore(join(dir, "sp2.db"), { host: "h" });
    seed(store);
    const scoped = store.sessions({ project: "/zzz-small" });
    expect(scoped.map((x) => x.project)).toEqual(["/zzz-small"]);
    store.close();
  });

  /**
   * PR 3 picks the top N sessions in SQL and folds only those, instead of
   * folding all ~20,800 and slicing in JS. The two paths must return the same
   * rows, and the case where they can differ is a TIE on the ordering key: the
   * JS sort is stable over insertion order (the grouped query's, i.e.
   * `session_id` ascending), so the SQL order has to carry the same tie-break.
   */
  test("the top-N list is the fold-all list, ties included", () => {
    const store = new SqliteStore(join(dir, "topn.db"), { host: "h" });
    // `b` and `a` share their newest timestamp; `c` is older, `d` newer.
    const at = (id: string, ts: string, tokens: number) =>
      store.upsert(row({ messageId: `${id}-1`, sessionId: id, timestamp: ts, input: tokens }));
    at("d", "2026-07-04T10:00:00.000Z", 10);
    at("b", "2026-07-03T10:00:00.000Z", 20);
    at("a", "2026-07-03T10:00:00.000Z", 30);
    at("c", "2026-07-02T10:00:00.000Z", 40);
    const all = store.sessions().map((s) => s.sessionId);
    expect(all).toEqual(["d", "a", "b", "c"]);
    // Every prefix, because the tie sits at positions 2 and 3 and a limit that
    // stops between them is the only one that can see a wrong tie-break.
    for (let n = 1; n <= 4; n++) {
      expect(store.sessions({ limit: n }).map((s) => s.sessionId)).toEqual(all.slice(0, n));
    }
    // The whole row, not just the id: the fold under the top-N reads the same
    // group rows, so nothing a session carries may move either.
    expect(store.sessions({ limit: 2 })).toEqual(store.sessions().slice(0, 2));
    store.close();
  });

  /**
   * A PAGE SIZE OUT OF RANGE IS A THROW, not a fold of everything.
   *
   * `limit` reaches a `LIMIT ?` bind, so a non-integer is a `datatype mismatch`
   * from SQLite (a 500 on the route) and a five-digit value is a whole-corpus
   * fold the caller can then park in the route's cache. `/api/sessions` clamps
   * before it gets here; this is the store's own refusal, so a future caller
   * that forgets to clamp fails loudly at the boundary instead of quietly.
   */
  test("sessions() refuses a limit that is not an integer in [1, SESSIONS_LIMIT_MAX]", () => {
    const store = new SqliteStore(join(dir, "limitguard.db"), { host: "h" });
    store.upsert(row({ messageId: "g1", sessionId: "g" }));
    for (const bad of [50.5, 0, -1, NaN, Infinity, SESSIONS_LIMIT_MAX + 1]) {
      expect(() => store.sessions({ limit: bad })).toThrow(RangeError);
    }
    // The edges of the accepted range are accepted, so the guard cannot be
    // passing by refusing everything.
    expect(store.sessions({ limit: 1 })).toHaveLength(1);
    expect(store.sessions({ limit: SESSIONS_LIMIT_MAX })).toHaveLength(1);
    // ...and ABSENT is still absent: no limit asks for every session.
    expect(store.sessions()).toHaveLength(1);
    store.close();
  });

  /**
   * `pageCacheKiB` is opt-in and negative-valued — `PRAGMA cache_size = -N`
   * sizes the cache in KiB, a POSITIVE N would size it in PAGES and mean a
   * 65,536-page (256 MiB) cache instead. Both halves are pinned because the sign
   * is the whole difference between the measured setting and four times it.
   *
   * THE REJECTIONS ARE THE OTHER HALF, and they are here because SQLite accepts
   * every one of them silently: measured on SQLite 3.51.0, `cache_size = -0.5`,
   * `= -1000000000000000` and `= -2147484000` all leave the pragma at 0, which
   * reads back as the compiled default. A guard that floors instead of refusing
   * turns a typo into a successful no-op.
   */
  test("pageCacheKiB sets a KiB-sized page cache, is off by default, and refuses junk", () => {
    const dflt = new SqliteStore(join(dir, "cache-default.db"), { host: "h" });
    const sqliteDefault = (
      dflt.db.query("PRAGMA cache_size").get() as { cache_size: number }
    ).cache_size;
    dflt.close();
    // The build's own default: macOS's system SQLite says 2,000 (POSITIVE, PAGES),
    // bun's bundled Linux one -2,000 (NEGATIVE, KiB). The option always writes a
    // NEGATIVE value, which is KiB.
    expect(sqliteDefault).toBe(process.platform === "darwin" ? 2000 : -2000);
    const big = new SqliteStore(join(dir, "cache-big.db"), {
      host: "h",
      pageCacheKiB: 65_536,
    });
    expect((big.db.query("PRAGMA cache_size").get() as { cache_size: number }).cache_size).toBe(
      -65_536,
    );
    big.close();
    for (const bad of [0.5, 0, -1, 1e15, NaN, Infinity]) {
      expect(
        () => new SqliteStore(join(dir, `cache-bad-${bad}.db`), { host: "h", pageCacheKiB: bad }),
      ).toThrow(RangeError);
    }
  });

  /**
   * `/api/summary` reads its two all-time folds from one scan.
   *
   * THE ORACLE IS THE PRE-PR SQL, run raw against the same fixture, rather than
   * `grandTotals()`/`unknownModelTokens()` — those two now READ THE SAME SCAN
   * this fold does, so comparing them to it compares the fold with itself and a
   * dropped column moves both sides together. What the pre-PR spellings were:
   * `GROUP BY local_date, model` folded per date (grandTotals) and a
   * `SUM(input + output + ...)` per model (unknownModelTokens).
   *
   * ...AND THAT ORACLE IS WHY `costUSD` IS COMPARED TO THE CENT AND NOT TO THE
   * BIT. The two spellings add the same costs in a different order, and this
   * four-row fixture is already enough to split the double: $0.00129 the new
   * way, $0.0012900000000000003 the old. Every INTEGER column is compared
   * exactly, because those cannot drift; the cost is compared at 1e-10 and
   * through `toFixed(2)`, which is the unit the dashboard renders.
   */
  test("allTimeSummary equals the pre-PR two-query derivation", () => {
    const store = new SqliteStore(join(dir, "alltime.db"), { host: "h" });
    store.upsert(row({ messageId: "p1", input: 100, output: 7 }));
    store.upsert(row({ messageId: "p2", model: "claude-sonnet-4-5", input: 20 }));
    // Two dates, so the pre-PR grouping really has more groups than the new one
    // and the two summation orders are actually different orders.
    store.upsert(
      row({ messageId: "p3", input: 31, timestamp: "2026-07-04T10:00:00.000Z" }),
    );
    // An unpriced model, so the unknown half is non-empty — and all FIVE token
    // columns carry a distinct value, because the merged fold adds them in JS
    // where the single read added them in SQL, and a dropped column is exactly
    // how those two spellings can disagree.
    store.upsert(
      row({
        messageId: "u1",
        model: "not-a-real-model",
        input: 5,
        output: 3,
        cacheRead: 11,
        cacheWrite5m: 13,
        cacheWrite1h: 17,
      }),
    );

    // --- the pre-PR `grandTotals`: GROUP BY local_date, model, folded per date.
    const dateRows = store.db
      .query(
        `SELECT local_date AS k, model,
                SUM(input) AS input, SUM(output) AS output,
                SUM(cache_read) AS cacheRead, SUM(cache_write_5m) AS cacheWrite5m,
                SUM(cache_write_1h) AS cacheWrite1h, COUNT(*) AS messages
         FROM messages WHERE provider = 'claude'
         GROUP BY local_date, model`,
      )
      .all() as Array<{
      k: string;
      model: string;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite5m: number;
      cacheWrite1h: number;
      messages: number;
    }>;
    const perDate = new Map<string, ReturnType<typeof emptyOracleTotals>>();
    for (const r of dateRows) {
      let t = perDate.get(r.k);
      if (!t) perDate.set(r.k, (t = emptyOracleTotals()));
      t.input += r.input;
      t.output += r.output;
      t.cacheRead += r.cacheRead;
      t.cacheWrite5m += r.cacheWrite5m;
      t.cacheWrite1h += r.cacheWrite1h;
      t.totalTokens +=
        r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h;
      t.costUSD += costForTokens(r.model, r);
      t.messages += r.messages;
    }
    const oldTotals = emptyOracleTotals();
    for (const t of perDate.values()) {
      oldTotals.input += t.input;
      oldTotals.output += t.output;
      oldTotals.cacheRead += t.cacheRead;
      oldTotals.cacheWrite5m += t.cacheWrite5m;
      oldTotals.cacheWrite1h += t.cacheWrite1h;
      oldTotals.totalTokens += t.totalTokens;
      oldTotals.costUSD += t.costUSD;
      oldTotals.messages += t.messages;
    }

    // --- the pre-PR `unknownModelTokens`: one SUM(...) per model in SQL.
    const oldUnknown = new Map<string, number>();
    for (const r of store.db
      .query(
        `SELECT model,
                SUM(input + output + cache_read + cache_write_5m + cache_write_1h)
                  AS tokens
         FROM messages WHERE provider = 'claude' GROUP BY model`,
      )
      .all() as Array<{ model: string; tokens: number }>) {
      if (priceForModel(r.model)) continue;
      oldUnknown.set(r.model, r.tokens);
    }

    const merged = store.allTimeSummary();
    const { costUSD: newCost, ...newInts } = merged.totals;
    const { costUSD: oldCost, ...oldInts } = oldTotals;
    expect(newInts).toEqual(oldInts);
    expect(newCost).toBeCloseTo(oldCost, 10);
    expect(newCost.toFixed(2)).toBe(oldCost.toFixed(2));
    expect(merged.unknownTokens).toEqual(oldUnknown);
    // The oracle is not vacuous: it saw the unpriced row, over all five columns.
    expect(oldUnknown).toEqual(new Map([["not-a-real-model", 5 + 3 + 11 + 13 + 17]]));
    // p1 100+7, p2 20+10, p3 31+10 (`row()`'s default output is 10), u1 5+3+11+13+17.
    expect(oldTotals.totalTokens).toBe(107 + 30 + 41 + 49);
    expect(oldTotals.messages).toBe(4);
    expect(oldCost).toBeGreaterThan(0);
    // The two single-read entry points still answer, and still agree — they are
    // what the CLI report and the provider differential call. Both now read the
    // SAME scan this fold does, so these two are an equality, not an oracle.
    expect(store.grandTotals()).toEqual(merged.totals);
    expect(store.unknownModelTokens()).toEqual(merged.unknownTokens);
    store.close();
  });

  test("two unpriced halves are decided on tokens, not on insertion order", () => {
    // Both models are unknown to the pricing table — every new model id is, for
    // the days between its launch and a pricing update — so both project costs
    // are 0. Under exact float equality the tokens tie-break was reachable, but
    // only by accident; here it is the rule, and `/a/tiny` is inserted FIRST so
    // an order-dependent answer would name it.
    const store = new SqliteStore(join(dir, "sp4.db"), { host: "h" });
    expect(costForTokens("claude-unpriced-tomorrow", { input: 1, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 })).toBe(0);
    store.upsert(
      row({
        messageId: "u1",
        sessionId: "u",
        project: "/a/tiny",
        model: "claude-unpriced-tomorrow",
        input: 10,
      }),
    );
    store.upsert(
      row({
        messageId: "u2",
        sessionId: "u",
        project: "/z/huge",
        model: "claude-unpriced-tomorrow",
        input: 5_000_000,
      }),
    );
    expect(store.sessionProject("u")).toBe("/z/huge");
    expect(store.sessions()[0]!.project).toBe("/z/huge");
    store.close();
  });
});

describe("session list hosts", () => {
  test("merges hosts across every (project, model) group of a session", () => {
    // The list groups by `(session, project, model)` now, so one session that
    // moved machine AND project has its hosts split over two group rows.
    // Reading the first row's GROUP_CONCAT would show one host.
    const store = new SqliteStore(join(dir, "hosts.db"), { host: "h" });
    store.upsert(
      row({ messageId: "h1", sessionId: "s", project: "/p/one", host: "mini" }),
    );
    store.upsert(
      row({ messageId: "h2", sessionId: "s", project: "/p/two", host: "macpro" }),
    );
    const s = store.sessions().find((x) => x.sessionId === "s")!;
    expect(s.hosts).toEqual(["macpro", "mini"]);
    store.close();
  });
});

describe("the agent_links latest-row join", () => {
  /**
   * The plan shape is the assertion, not a wall-clock budget: the equivalent
   * `WHERE rowid IN (SELECT MAX(rowid) … GROUP BY agent_id)` spelling plans as a
   * per-outer-row `LIST SUBQUERY`, which cost 84 s on `/api/agents` over the
   * deployed DB against 0.3 s here. On a 3-row fixture both spellings are
   * instant, so a timing test would pass either way; the planner's answer is the
   * thing that differs, and it differs on any table size.
   */
  test("plans as a MATERIALIZE, never a per-row LIST SUBQUERY", async () => {
    const { AGENT_LINK_LATEST } = await import("../src/store");
    const store = new SqliteStore(join(dir, "plan.db"), { host: "h" });
    store.upsertLink({ toolUseId: "t1", agentId: "a1", agentType: "x" });
    store.upsert(row({ messageId: "p1", agentId: "a1" }));
    const plan = (
      store.db
        .query(
          `EXPLAIN QUERY PLAN
           SELECT COALESCE(t.agent_type, l.agent_type) AS ty, COUNT(*) AS n
           FROM messages m
           LEFT JOIN agent_types t ON t.agent_id = m.agent_id
           LEFT JOIN ${AGENT_LINK_LATEST} l ON l.agent_id = m.agent_id
           GROUP BY ty`,
        )
        .all() as { detail: string }[]
    ).map((r) => r.detail);
    expect(plan.some((d) => d.includes("MATERIALIZE"))).toBe(true);
    expect(plan.some((d) => d.includes("LIST SUBQUERY"))).toBe(false);
    store.close();
  });

  test("an empty later link row cannot blank out an agent's type or skill", () => {
    // `upsertLink` writes an all-null payload when a result half arrives without
    // its launch half — the resumed-agent case. A plain latest-row rule would
    // let that row win and drop the agent to "(unknown agent)" plus out of the
    // skill totals; the rule skips rows that say nothing.
    const store = new SqliteStore(join(dir, "nulls.db"), { host: "h" });
    store.upsertLink({
      toolUseId: "launch",
      agentId: "a1",
      agentType: "code-reviewer",
      skill: "ship-pr",
    });
    store.upsertLink({ toolUseId: "later-result", agentId: "a1" });
    store.upsert(row({ messageId: "n1", agentId: "a1", input: 1000 }));

    expect(store.agentTypeTotals().map((t) => t.agentType)).toEqual(["code-reviewer"]);
    expect(store.tagTotals("skill").map((t) => t.name)).toEqual(["ship-pr"]);
    store.close();
  });

  test("a genuinely newer launch still wins the whole row", () => {
    const store = new SqliteStore(join(dir, "latest.db"), { host: "h" });
    // `zzz` sorts after `aaa`, so the old per-column MAX() would pick it whatever
    // the order; inserting it FIRST is what separates "newest" from "greatest".
    store.upsertLink({ toolUseId: "old", agentId: "a1", agentType: "zzz-old" });
    store.upsertLink({ toolUseId: "new", agentId: "a1", agentType: "aaa-new" });
    store.upsert(row({ messageId: "l1", agentId: "a1" }));
    expect(store.agentTypeTotals().map((t) => t.agentType)).toEqual(["aaa-new"]);
    store.close();
  });
});

describe("write-time path guard", () => {
  test("a store with a path base refuses a relative source_file", () => {
    const store = new SqliteStore(join(dir, "pg.db"), { host: "h", pathBase: dir });
    expect(() =>
      store.upsert(row({ messageId: "rel", sourceFile: "data/remote/macpro/s.jsonl" })),
    ).toThrow(/messages\.source_file/);
    // A refusal is a refusal: nothing landed.
    expect(store.count()).toBe(0);
    store.upsert(row({ messageId: "abs", sourceFile: "/abs/s.jsonl" }));
    expect(store.count()).toBe(1);
    store.close();
  });

  test("…and a relative cursor key, which is the one that costs a re-read", () => {
    const store = new SqliteStore(join(dir, "pg2.db"), { host: "h", pathBase: dir });
    expect(() => store.set("data/remote/macpro/s.jsonl", { offset: 1, size: 1, mtimeMs: 1 })).toThrow(
      /cursors\.file/,
    );
    store.set("/abs/s.jsonl", { offset: 1, size: 1, mtimeMs: 1 });
    expect(store.get("/abs/s.jsonl")).toEqual({ offset: 1, size: 1, mtimeMs: 1 });
    store.close();
  });

  test("an absolute key OUTSIDE every scanned root is refused", () => {
    // The gap absoluteness alone cannot see: an ingest run from a SECOND
    // checkout writes `…/claude-usage-pr1/data/remote/macpro/…`, which is
    // absolute, passes the base check, and rewrites history to a spelling that
    // stops resolving the day that worktree is deleted.
    const store = new SqliteStore(join(dir, "pg5.db"), {
      host: "h",
      pathBase: "/Users/rune/source/private/claude-usage",
      roots: ["/Users/rune/source/private/claude-usage/data/remote/macpro"],
    });
    expect(() =>
      store.upsert(
        row({
          messageId: "foreign",
          sourceFile:
            "/Users/rune/source/private/claude-usage-pr1/data/remote/macpro/p/s.jsonl",
        }),
      ),
    ).toThrow(/not under any root this run is reading/);
    expect(store.count()).toBe(0);
    // Cursors go through the same guard — the half that costs a re-read.
    expect(() =>
      store.set("/Users/rune/source/private/claude-usage-pr1/p/s.jsonl", {
        offset: 1,
        size: 1,
        mtimeMs: 1,
      }),
    ).toThrow(/cursors\.file/);
    // And the sibling-prefix case, which a bare `startsWith` would wave through:
    // `…/macpro-old` is not under `…/macpro`.
    expect(() =>
      store.upsert(
        row({
          messageId: "sibling",
          sourceFile:
            "/Users/rune/source/private/claude-usage/data/remote/macpro-old/p/s.jsonl",
        }),
      ),
    ).toThrow(/not under any root this run is reading/);
    expect(store.count()).toBe(0);
    store.close();
  });

  test("a root spelled with a trailing slash still matches its own keys", () => {
    // BOTH sides are normalized, and this is why: the root arrives from a config
    // as `/root/` and `walkJsonl` concatenates it into `/root//p/s.jsonl`. A
    // literal comparison would refuse an ingest over two cosmetic characters.
    const store = new SqliteStore(join(dir, "pg6.db"), {
      host: "h",
      pathBase: dir,
      roots: ["/root/", "/other//tree/"],
    });
    // Each row isolates one side of the normalization:
    //   slash — trailing-slash root, doubled separator in the key (the shape a
    //           config root of `/root/` actually produces);
    //   tidy  — trailing-slash root, tidy key (only the ROOT needs cleaning);
    //   inner — a root whose own spelling carries `//`, with a key that carries
    //           it too, which is the only row the KEY-side normalization saves;
    //   other — the same root against a tidy key.
    store.upsert(row({ messageId: "slash", sourceFile: "/root//p/s.jsonl" }));
    store.upsert(row({ messageId: "tidy", sourceFile: "/root/p/s2.jsonl" }));
    store.upsert(row({ messageId: "inner", sourceFile: "/other//tree/p/s3.jsonl" }));
    store.upsert(row({ messageId: "other", sourceFile: "/other/tree/p/s4.jsonl" }));
    store.set("/root//p/s.jsonl", { offset: 1, size: 1, mtimeMs: 1 });
    expect(store.count()).toBe(4);
    store.close();
  });

  test("a root that contains everything is refused rather than obeyed", () => {
    // `""` and `/` are not narrow roots, they are the absence of one: the
    // containment test asks whether a key starts with `<root>/`, which is `/`
    // for either, so a single such entry accepts every absolute key on the
    // machine while the rest of the set goes on looking meaningful. `""` arrives
    // by accident (a `dirname` of a bare filename, an empty positional
    // argument); `/` arrives on purpose, and scanning the whole filesystem is
    // not a thing this tool does.
    //
    // REFUSED, not filtered: dropping them would empty the set on a store whose
    // only root was one of these, and an empty set turns the guard OFF — the
    // same failure wearing a different hat.
    for (const bad of ["", "/", "//", "/tmp/../"]) {
      expect(
        () => new SqliteStore(join(dir, "pg8.db"), { host: "h", roots: [bad, "/real/tree"] }),
      ).toThrow(/storable root/);
    }
    // ...and the set that survives is the one the guard is running with, which
    // is otherwise unobservable: no scanner ever produces a key outside the
    // roots it was handed.
    const store = new SqliteStore(join(dir, "pg8b.db"), {
      host: "h",
      roots: ["/real/tree/", "/real/tree", "/other//tree"],
    });
    expect(store.storableRootDirs).toEqual(["/real/tree", "/other/tree"]);
    store.close();
  });

  test("a root spelled with .. matches the keys BOTH walkers build", () => {
    // The two scanners do not agree on spelling: Codex's `walkJsonl` assembles
    // keys with `join()`, which resolves `..`, and Claude's concatenates, which
    // does not. So the same configured root produces `/a/b/../c/x.jsonl` under
    // one and `/a/c/x.jsonl` under the other, and a guard that normalized
    // neither would refuse whichever half it did not happen to be written for.
    const store = new SqliteStore(join(dir, "pg9.db"), {
      host: "h",
      pathBase: dir,
      roots: ["/a/b/../c"],
    });
    store.upsert(row({ messageId: "joined", sourceFile: "/a/c/x.jsonl" }));
    store.upsert(row({ messageId: "concat", sourceFile: "/a/b/../c/y.jsonl" }));
    store.set("/a/c/x.jsonl", { offset: 1, size: 1, mtimeMs: 1 });
    expect(store.count()).toBe(2);
    // Still a root and not a prefix: `/a/cd` is not under `/a/c`.
    expect(() =>
      store.upsert(row({ messageId: "sibling", sourceFile: "/a/cd/x.jsonl" })),
    ).toThrow(/not under any root/);
    store.close();
  });

  test("the cwd root takes the keys a cwd walk builds", () => {
    // `.` and `./` — the two spellings of "here" — both normalize to `.`, while
    // `normalize` strips the `./` the walker put on the front of every key it
    // built. There is therefore no prefix left for a `startsWith` to match, and
    // round 1's containment half refused every key `ingest --no-config .`
    // produced: an unhandled throw out of the scan with a `-wal` left behind.
    const store = new SqliteStore(join(dir, "pg12.db"), { host: "h", roots: ["."] });
    store.upsert(row({ messageId: "dot", sourceFile: "./p/s.jsonl" }));
    // The `./` root's own spelling, doubled separator and all.
    store.upsert(row({ messageId: "slash", sourceFile: ".//p/s2.jsonl" }));
    // A bare relative key (no `./` at all) is under the cwd too.
    store.upsert(row({ messageId: "bare", sourceFile: "p/s3.jsonl" }));
    store.set("./p/s.jsonl", { offset: 1, size: 1, mtimeMs: 1 });
    expect(store.count()).toBe(3);
    // "Under the cwd" is still a containment test, not an off switch: a key
    // that climbs out of it is refused…
    expect(() =>
      store.upsert(row({ messageId: "up", sourceFile: "../elsewhere/s.jsonl" })),
    ).toThrow(/it is relative, and none of the roots/);
    // …and so is an absolute key, which no cwd-relative walk could have built.
    expect(() =>
      store.upsert(row({ messageId: "abs", sourceFile: "/elsewhere/s.jsonl" })),
    ).toThrow(/not under any root this run is reading/);
    expect(store.count()).toBe(3);
    store.close();
  });
});

describe("message_text and its FTS index", () => {
  const rec = (over: Partial<MessageTextRecord> = {}): MessageTextRecord => ({
    sessionId: "s1",
    uuid: "u1",
    kind: "user",
    project: "/Users/rune/source/private/torrent-manager",
    host: "mini",
    timestamp: "2026-08-01T10:00:00.000Z",
    text: "hardening the ingest scanner",
    ...over,
  });
  const match = (store: SqliteStore, q: string) =>
    (
      store.db
        .query(
          `SELECT t.uuid AS uuid FROM message_text_fts f
             JOIN message_text t ON t.id = f.rowid
           WHERE message_text_fts MATCH ? ORDER BY t.id`,
        )
        .all(q) as { uuid: string }[]
    ).map((r) => r.uuid);

  test("an inserted row is searchable, including by prefix", () => {
    const store = new SqliteStore(join(dir, "t.db"));
    store.upsertText(rec());
    expect(match(store, "ingest")).toEqual(["u1"]);
    // The reason the tokenizer is unicode61 and not porter: a porter index
    // stems at write time, so this partial word matches nothing until it is
    // finished — which is exactly the type-ahead the index exists for.
    expect(match(store, "hardeni*")).toEqual(["u1"]);
    ftsIntegrityCheck(store);
    store.close();
  });

  test("first-seen wins per (uuid, kind), and an ignored write costs the index nothing", () => {
    const store = new SqliteStore(join(dir, "t.db"));
    store.upsertText(rec());
    store.upsertText(rec({ text: "replayed under a resumed session", sessionId: "s2" }));
    const rows = store.db.query("SELECT session_id, text FROM message_text").all() as {
      session_id: string;
      text: string;
    }[];
    expect(rows).toEqual([{ session_id: "s1", text: "hardening the ingest scanner" }]);
    // The replay's words never entered the index either — a DO NOTHING conflict
    // fires no trigger at all, which is what makes a whole-file re-read free.
    expect(match(store, "replayed")).toEqual([]);
    ftsIntegrityCheck(store);
    store.close();
  });

  test("only the (uuid, kind) duplicate is quiet — a NOT NULL violation throws", () => {
    // Why the insert names its conflict target instead of being `INSERT OR
    // IGNORE`: the blanket form suppresses EVERY constraint class. Probed on
    // this schema, a record with a null `project` inserted zero rows and was
    // counted by the caller as "already present", so an extractor bug would
    // have shown up as a slightly smaller corpus and nothing else.
    const store = new SqliteStore(join(dir, "t.db"));
    expect(() => store.upsertText(rec({ project: null as unknown as string }))).toThrow(
      /NOT NULL constraint failed: message_text.project/,
    );
    expect(store.db.query("SELECT COUNT(*) n FROM message_text").get()).toEqual({ n: 0 });
    store.close();
  });

  test("the same uuid under two KINDS is two rows", () => {
    // One assistant entry carries prose and tool calls both.
    const store = new SqliteStore(join(dir, "t.db"));
    store.upsertText(rec({ kind: "assistant", text: "On it." }));
    store.upsertText(rec({ kind: "paths", text: "src store ts" }));
    expect(store.db.query("SELECT COUNT(*) n FROM message_text").get()).toEqual({ n: 2 });
    expect(match(store, "store")).toEqual(["u1"]);
    ftsIntegrityCheck(store);
    store.close();
  });

  test("the triggers keep the index in lockstep through update and delete", () => {
    // message_text is append-only in practice; these two triggers exist so that
    // stays a property of the callers rather than a load-bearing assumption of
    // the index. Without them the content-comparing check below is what fails.
    const store = new SqliteStore(join(dir, "t.db"));
    store.upsertText(rec());
    store.db.exec("UPDATE message_text SET text = 'rewritten entirely' WHERE uuid = 'u1'");
    expect(match(store, "hardening")).toEqual([]);
    expect(match(store, "rewritten")).toEqual(["u1"]);
    ftsIntegrityCheck(store);

    store.db.exec("DELETE FROM message_text WHERE uuid = 'u1'");
    expect(match(store, "rewritten")).toEqual([]);
    ftsIntegrityCheck(store);
    store.close();
  });

  test("ids ascend with insertion order — what rowid-window sampling rests on", () => {
    const store = new SqliteStore(join(dir, "t.db"));
    for (const [i, ts] of ["10:00", "10:01", "10:02"].entries()) {
      store.upsertText(rec({ uuid: `u${i}`, timestamp: `2026-08-01T${ts}:00.000Z` }));
    }
    expect(
      store.db.query("SELECT uuid FROM message_text ORDER BY id").all(),
    ).toEqual([{ uuid: "u0" }, { uuid: "u1" }, { uuid: "u2" }]);
    store.close();
  });

  test("the table survives a re-open (schema is IF NOT EXISTS, no migration)", () => {
    const path = join(dir, "t.db");
    const first = new SqliteStore(path);
    first.upsertText(rec());
    first.close();
    const second = new SqliteStore(path);
    expect(match(second, "ingest")).toEqual(["u1"]);
    second.upsertText(rec({ uuid: "u2", text: "a second session's prompt" }));
    expect(match(second, "second")).toEqual(["u2"]);
    ftsIntegrityCheck(second);
    second.close();
  });
});

describe("the plan join's six queries", () => {
  const PATHS = "Users rune source private mimir plans claude usage plan overview mdx";

  function seeded(name: string) {
    const store = new SqliteStore(join(dir, name), { host: "mini" });
    // Two sessions of usage, one of them with a subagent.
    store.upsert(row({ messageId: "m1", sessionId: "s1", timestamp: "2026-08-14T08:00:00.000Z" }));
    store.upsert(
      row({
        messageId: "m2",
        sessionId: "s1",
        timestamp: "2026-08-14T09:00:00.000Z",
        agentId: "a1",
        input: 500,
      }),
    );
    store.upsert(row({ messageId: "m3", sessionId: "s2", timestamp: "2026-08-14T10:00:00.000Z" }));
    store.upsertSessionMeta({
      sessionId: "s1",
      title: "/fable-orchestrate plans/claude-usage-plan-overview.mdx — PR 1",
      createdAt: "2026-08-14T08:00:00.000Z",
    });
    // A `paths` row that names a plan, and one that does not name any.
    store.upsertText({
      sessionId: "s1",
      uuid: "u1",
      kind: "paths",
      project: "/p",
      timestamp: "2026-08-14T08:10:00.000Z",
      text: PATHS,
    });
    store.upsertText({
      sessionId: "s2",
      uuid: "u2",
      kind: "paths",
      project: "/p",
      timestamp: "2026-08-14T10:10:00.000Z",
      text: "Users rune source private claude usage src store ts",
    });
    // Prose that MENTIONS a plan path: `kind='paths'` is the join's contract, so
    // this must not reach it however well it matches.
    store.upsertText({
      sessionId: "s2",
      uuid: "u3",
      kind: "assistant",
      project: "/p",
      timestamp: "2026-08-14T10:20:00.000Z",
      text: PATHS,
    });
    return store;
  }

  test("planPathRows: narrowed and unnarrowed return the same `paths` rows that mention plans", () => {
    const store = seeded("pj1.db");
    const narrowed = store.planPathRows();
    expect(narrowed.map((r) => r.sessionId)).toEqual(["s1"]);
    expect(narrowed[0]!.text).toBe(PATHS);
    // The unnarrowed arm is the superset the equality property is asserted
    // against — it is why the escape hatch exists, and nothing on a request path
    // should pass it.
    const full = store.planPathRows({ narrow: false });
    expect(full.map((r) => r.sessionId).sort()).toEqual(["s1", "s2"]);
    // Neither arm returns the prose row, whatever it says.
    expect(full.some((r) => r.sessionId === "s2" && r.text === PATHS)).toBe(false);
    store.close();
  });

  test("planPathRows: upToId leaves out the rows above it, narrowed or not", () => {
    const store = seeded("pj1c.db");
    const cap = (store.db.query("SELECT MAX(id) AS m FROM message_text").get() as { m: number }).m;
    store.upsertText({
      sessionId: "s4",
      uuid: "u5",
      kind: "paths",
      project: "/p",
      timestamp: "2026-08-14T12:00:00.000Z",
      text: PATHS,
    });
    expect(store.planPathRows().map((r) => r.sessionId).sort()).toEqual(["s1", "s4"]);
    expect(store.planPathRows({ upToId: cap }).map((r) => r.sessionId)).toEqual(["s1"]);
    expect(store.planPathRows({ narrow: false, upToId: cap }).map((r) => r.sessionId).sort())
      .toEqual(["s1", "s2"]);
    store.close();
  });

  test("planPathRows: a FTS index that never got its backfill falls back to the full scan", () => {
    // `message_text_fts` is only a superset of the join's rows when every
    // `message_text` row is indexed. On a database whose search backfill never ran
    // it is a strict SUBSET, and the narrowed join then loses attributions in
    // silence — which is exactly what the narrowing was allowed on the promise of
    // never doing. Detected by row count, not by hope.
    const store = seeded("pj1b.db");
    const before = store.planPathRows();
    expect(before.map((r) => r.sessionId)).toEqual(["s1"]);
    // Drop the mirroring trigger and write a row the index therefore never sees —
    // the shape a pre-backfill database is in.
    store.db.exec("DROP TRIGGER message_text_ai");
    store.upsertText({
      sessionId: "s3",
      uuid: "u4",
      kind: "paths",
      project: "/p",
      timestamp: "2026-08-14T11:00:00.000Z",
      text: PATHS,
    });
    expect(
      (store.db.query("SELECT COUNT(*) c FROM message_text_fts_docsize").get() as { c: number }).c,
    ).toBeLessThan(
      (store.db.query("SELECT COUNT(*) c FROM message_text").get() as { c: number }).c,
    );
    expect(store.planPathRows().map((r) => r.sessionId).sort()).toEqual(["s1", "s2", "s3"]);
    store.close();
  });

  test("planSessionAggregates: span and spend per session", () => {
    const store = seeded("pj2.db");
    const agg = store.planSessionAggregates(["s1", "s2", "missing"]);
    expect(agg.get("s1")!.startedAt).toBe("2026-08-14T08:00:00.000Z");
    expect(agg.get("s1")!.endedAt).toBe("2026-08-14T09:00:00.000Z");
    expect(agg.get("s1")!.host).toBe("mini");
    expect(agg.get("s1")!.totalTokens).toBe(620);
    expect(agg.get("s1")!.costUSD).toBeGreaterThan(0);
    expect(agg.has("missing")).toBe(false);
    expect(store.planSessionAggregates([]).size).toBe(0);
    store.close();
  });

  test("planSessionAggregates: one session spanning two hosts and two projects folds to the dominant one", () => {
    // The fold both `dominantProject` and the host rule exist for — a `cd`
    // mid-session, and rows that arrived from two machines. Without a case that
    // actually spans them, the two loops were untested and a session could claim a
    // different project than its own drill-down shows.
    const store = new SqliteStore(join(dir, "pj2b.db"), { host: "mini" });
    const at = (n: number) => `2026-08-14T1${n}:00:00.000Z`;
    // The cheap project/host: many small rows.
    store.upsert(row({ messageId: "c1", sessionId: "s9", timestamp: at(0), project: "/cheap", host: "macpro", input: 10 }));
    store.upsert(row({ messageId: "c2", sessionId: "s9", timestamp: at(1), project: "/cheap", host: "macpro", input: 10 }));
    // The expensive one: one big row, and it must win on MONEY, not row count.
    store.upsert(row({ messageId: "e1", sessionId: "s9", timestamp: at(2), project: "/dear", host: "mini", input: 500_000 }));
    const agg = store.planSessionAggregates(["s9"])!.get("s9")!;
    expect(agg.project).toBe("/dear");
    expect(agg.host).toBe("mini");
    expect(agg.startedAt).toBe(at(0));
    expect(agg.endedAt).toBe(at(2));
    expect(agg.totalTokens).toBe(500_050);
    store.close();
  });

  test("planDispatches: the type is agent_types COALESCEd over the link, not the link alone", () => {
    const store = seeded("pj4.db");
    // The state 1,629 corpus rows are in: a declared type with no typed link row.
    store.upsertAgentType({ agentId: "a1", agentType: "opus-implementer" });
    store.upsertLink({ toolUseId: "t1", agentId: "a1", description: "Implement PR 2 uniform row" });
    const [d] = store.planDispatches(["s1", "s2"]);
    expect(d).toMatchObject({
      sessionId: "s1",
      agentType: "opus-implementer",
      description: "Implement PR 2 uniform row",
      at: "2026-08-14T09:00:00.000Z",
    });
    expect(store.planDispatches([])).toEqual([]);
    store.close();
  });

  test("planDispatches: the description survives a later link row that has none", () => {
    // `AGENT_LINK_LATEST` is the newest link row carrying ANY of type/skill/
    // description, so a later type-only row hides an earlier row's label. Zero
    // corpus rows are in that state today; the coalesce makes it structural rather
    // than lucky, since the label is the whole point of the query.
    const store = seeded("pj4b.db");
    store.upsertLink({ toolUseId: "t1", agentId: "a1", description: "Implement PR 2 uniform row" });
    store.upsertLink({ toolUseId: "t2", agentId: "a1", agentType: "opus-implementer" });
    const [d] = store.planDispatches(["s1"]);
    expect(d).toMatchObject({
      agentType: "opus-implementer",
      description: "Implement PR 2 uniform row",
    });
    store.close();
  });

  test("planDispatches: the description fallback takes the LATEST label, not the greatest string", () => {
    // `COALESCE(MAX(l.description), MAX(al.description))` reads the fallback with
    // SQLite's MAX over TEXT, which is lexicographic: "Round 2 fix wave" beats
    // "Implement PR 2 uniform row" on `R` > `I` however much later the second was
    // written. The label is a property of a dispatch in time, so the newest row
    // carrying one is the answer. Latent — no corpus agent has two labelled link
    // rows today — and structural now.
    const store = seeded("pj4c.db");
    store.upsertLink({ toolUseId: "t1", agentId: "a1", description: "Round 2 fix wave" });
    store.upsertLink({ toolUseId: "t2", agentId: "a1", description: "Implement PR 2 uniform row" });
    // A later type-only row, so `AGENT_LINK_LATEST` carries no description at all
    // and the fallback is the branch under test.
    store.upsertLink({ toolUseId: "t3", agentId: "a1", agentType: "opus-implementer" });
    const [d] = store.planDispatches(["s1"]);
    expect(d).toMatchObject({
      agentType: "opus-implementer",
      description: "Implement PR 2 uniform row",
    });
    store.close();
  });

  test("planDispatchSpend: the same rows IN THE SAME ORDER as planDispatches, plus the money", () => {
    // The rollup swapped one for the other, so the round reading's three fields
    // AND their order must survive the swap byte for byte — anything else moves
    // `PlanLeg.dispatches` and, through its thresholds, `legRole`.
    //
    // The order is the load-bearing half and it is NOT free: `planDispatches`
    // gets `ORDER BY at, m.agent_id` from SQLite, while the wide query cannot
    // (its rows are per-model and get folded in JS afterwards) and re-sorts by
    // hand. So this fixture is built to make the two rules disagree if the JS
    // sort is dropped or its tiebreak lost: FOUR dispatches across BOTH
    // sessions, of which `a9` (in s1) and `a2` (in s2) launched in the same
    // millisecond, so only `agentId` can separate them. The map that collapses
    // the rows is filled in SQLite's `(session, agent, model)` order, which puts
    // `a9` ahead of `a2` whatever their times say — so BOTH the sort and its
    // `agentId` tiebreak have to fire to reach `planDispatches`'s answer.
    const store = seeded("pj4d.db");
    store.upsertAgentType({ agentId: "a1", agentType: "opus-implementer" });
    store.upsertLink({ toolUseId: "t1", agentId: "a1", description: "Implement PR 2 uniform row" });
    const tie = "2026-08-14T09:30:00.000Z";
    store.upsert(row({ messageId: "m9", sessionId: "s1", timestamp: tie, agentId: "a9", input: 100 }));
    store.upsert(row({ messageId: "m2a", sessionId: "s2", timestamp: tie, agentId: "a2", input: 100 }));
    // ...and one in the other session earlier than everything, so a
    // session-major order cannot pass for a time-major one.
    store.upsert(
      row({ messageId: "m0", sessionId: "s2", timestamp: "2026-08-14T07:00:00.000Z", agentId: "a0", input: 100 }),
    );
    const narrow = store.planDispatches(["s1", "s2"]);
    const wide = store.planDispatchSpend(["s1", "s2"]);
    // FULL ARRAYS, not `[0]`: a fixture with one dispatch cannot see an order.
    expect(wide.map((d) => ({ sessionId: d.sessionId, agentType: d.agentType, description: d.description, at: d.at }))).toEqual(
      narrow,
    );
    expect(wide.map((d) => d.agentId)).toEqual(["a0", "a1", "a2", "a9"]);
    for (const d of wide) expect(d.costUSD).toBeGreaterThan(0);
    expect(store.planDispatchSpend([])).toEqual([]);
    // A session id with no dispatches is absent, not an empty row.
    expect(store.planDispatchSpend(["missing"])).toEqual([]);
    store.close();
  });

  test("planDispatchSpend: a dispatch that ran on TWO MODELS is ONE row, its costs summed", () => {
    // Pricing is per model, so the money forces `m.model` into the GROUP BY and
    // the query returns a dispatch once per model it ran on. Un-collapsed, the
    // round reading counts it twice: the corpus has a low-tens count of these
    // and each one would inflate its leg's dispatch census.
    const store = seeded("pj4e.db");
    store.upsertAgentType({ agentId: "a1", agentType: "opus-implementer" });
    store.upsertLink({ toolUseId: "t1", agentId: "a1", description: "Implement PR 2 uniform row" });
    // `at` IS THE MINIMUM ACROSS THE WHOLE DISPATCH, and this fixture is shaped
    // so that neither half of that can be dropped in silence. The per-model
    // groups reach JS in `(session, agent, model)` order, so the LATER model
    // arrives FIRST — `claude-haiku-4-5` at 10:00 before `claude-opus-4-8` — and
    // the collapse's own `MIN` has to fire to move `at` back. The opus group
    // then holds TWO messages at different times, so SQL's `MIN(m.timestamp)`
    // has to be a MIN and not a MAX to reach the true earliest, 08:30.
    store.upsert(
      row({
        messageId: "m2c",
        sessionId: "s1",
        timestamp: "2026-08-14T08:30:00.000Z",
        agentId: "a1",
        input: 300,
      }),
    );
    store.upsert(
      row({
        messageId: "m2b",
        sessionId: "s1",
        timestamp: "2026-08-14T10:00:00.000Z",
        agentId: "a1",
        model: "claude-haiku-4-5",
        input: 700,
      }),
    );
    const wide = store.planDispatchSpend(["s1"]);
    expect(wide.length).toBe(1);
    expect(wide[0]!.at).toBe("2026-08-14T08:30:00.000Z");
    expect(wide[0]!.description).toBe("Implement PR 2 uniform row");
    // ...and the money is BOTH models' EXACTLY — priced per model over that
    // model's own summed tokens, which is the only reason the group key carries
    // `m.model` at all. Seeded opus rows: 500 + 300 in, 10 + 10 out; the haiku
    // row: 700 in, 10 out.
    const zero = { cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
    expect(wide[0]!.costUSD).toBeCloseTo(
      costForTokens("claude-opus-4-8", { input: 800, output: 20, ...zero }) +
        costForTokens("claude-haiku-4-5", { input: 700, output: 10, ...zero }),
      12,
    );
    store.close();
  });

  test("planDispatchSpend: the collapse key is (session, agent), not the agent alone", () => {
    // An `agent_id` is unique per dispatch in practice and not by schema. Keyed
    // on the agent alone, two sessions' rows fold together and a dispatch's
    // money lands on the wrong leg. CORPUS-WIDE four agent_ids do span two
    // sessions (of 9,179); NONE of them is attributed to a plan, so the pair
    // key changes no number on this page today and is a contract rather than a
    // correction — which is why it needs a fixture of its own.
    const store = seeded("pj4f.db");
    store.upsert(row({ messageId: "m4", sessionId: "s2", timestamp: "2026-08-14T11:00:00.000Z", agentId: "a1", input: 500 }));
    const wide = store.planDispatchSpend(["s1", "s2"]);
    expect(wide.map((d) => d.sessionId).sort()).toEqual(["s1", "s2"]);
    expect(new Set(wide.map((d) => d.agentId))).toEqual(new Set(["a1"]));
    store.close();
  });

  test("openReadOnly refuses a missing path instead of CREATING a database there", () => {
    // The read-write fallback (there for a WAL-headered copy without its sidecars)
    // caught bun's "cannot open a file that is not there" too, and
    // `new Database(path)` creates it. An acceptance script pointed at a typo'd
    // `--db` therefore got a brand-new empty database and passed every corpus
    // assertion against 0 rows.
    const missing = join(dir, "not-here.db");
    expect(() => SqliteStore.openReadOnly(missing)).toThrow(/no database/i);
    expect(existsSync(missing)).toBe(false);
    // The fallback itself still opens a file that DOES exist.
    const real = join(dir, "ro.db");
    new SqliteStore(real, { host: "mini" }).close();
    const ro = SqliteStore.openReadOnly(real);
    expect(ro.sessionPromptTitles([]).size).toBe(0);
    ro.close();
  });

  test("openReadOnly refuses writes on a WAL database with its sidecars", () => {
    const path = join(dir, "live.db");
    const writer = new SqliteStore(path, { host: "mini" });
    expect(existsSync(`${path}-wal`)).toBe(true);
    const ro = SqliteStore.openReadOnly(path);
    const db = (ro as unknown as { db: Database }).db;
    expect(() => db.exec("PRAGMA user_version = 999")).toThrow(/attempt to write a readonly database/);
    ro.close();
    writer.close();
  });

  test("the pipeline ledger names its sessions by the DISPLAY rule, never the raw prompt title", () => {
    const store = seeded("pj6.db");
    store.upsertPipelineEvent({
      sessionId: "s1",
      uuid: "pe1",
      toolUseId: "tu1",
      seq: 0,
      timestamp: "2026-08-14T09:30:00.000Z",
      project: "/p",
      kind: "merge-cmd",
      prNumber: 156,
      repo: "owner/repo",
      quote: "gh pr merge 156 --squash",
      markersVersion: PIPELINE_MARKERS_VERSION,
    });
    const before = store.pipelineLedgerInput("2026-01-01T00:00:00.000Z", {}).sessionTitles!;
    expect(before.get("s1")).toBe(
      "/fable-orchestrate plans/claude-usage-plan-overview.mdx — PR 1",
    );
    // A `/rename` moves the ledger's name and nothing else: the merge row, the
    // campaign card and `/api/merges` read this map.
    store.upsertCustomTitle("s1", "plan-overview-pr1");
    const input = store.pipelineLedgerInput("2026-01-01T00:00:00.000Z", {});
    const titles = input.sessionTitles!;
    expect(titles.get("s1")).toBe("plan-overview-pr1");
    expect(titles).toEqual(store.sessionDisplayNames([...titles.keys()]));
    expect(store.ledgerInputForSessions(["s1"], {}).sessionTitles!.get("s1")).toBe(
      "plan-overview-pr1",
    );
    // ...while the plan join's reader keeps the prompt title.
    expect(store.sessionPromptTitles(["s1"]).get("s1")).toBe(
      "/fable-orchestrate plans/claude-usage-plan-overview.mdx — PR 1",
    );
    store.close();
  });

  test("planVerdictTimes: verdicts per session, in order", () => {
    const store = seeded("pj5.db");
    for (const [agentId, timestamp] of [
      ["a1", "2026-08-14T09:30:00.000Z"],
      ["a2", "2026-08-14T09:10:00.000Z"],
    ] as const) {
      store.upsertReviewRun({
        agentId,
        sessionId: "s1",
        timestamp,
        findingsCount: 0,
        empirical: true,
        verdictQuote: "clean",
        source: "text",
        markersVersion: PIPELINE_MARKERS_VERSION,
      });
    }
    expect(store.planVerdictTimes(["s1", "s2"])).toEqual(
      new Map([["s1", ["2026-08-14T09:10:00.000Z", "2026-08-14T09:30:00.000Z"]]]),
    );
    expect(store.planVerdictTimes([]).size).toBe(0);
    store.close();
  });
});

describe("migration 13 (review-run-source, markers v16)", () => {
  test("a v12 database gains review_run.source, keeps its rows, and ranks them as text", () => {
    const p = join(dir, "v12.db");
    const s0 = new SqliteStore(p, { host: "h" });
    s0.upsertReviewRun({
      agentId: "a_old",
      sessionId: "s",
      timestamp: "2026-09-20T10:00:00.000Z",
      findingsCount: 3,
      empirical: false,
      verdictQuote: "Verdict: 3 findings",
      source: "text",
      markersVersion: 13,
    });
    // Rewind to the v12 schema: the table as it stood before the column.
    s0.db.exec("ALTER TABLE review_run DROP COLUMN source");
    s0.db.exec("PRAGMA user_version = 12");
    s0.close();

    const s = new SqliteStore(p, { host: "h" });
    expect(
      (s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(SqliteStore.latestVersion());
    const row = () =>
      s.db.query("SELECT source, verdict_quote AS q FROM review_run WHERE agent_id = 'a_old'").get() as {
        source: string | null;
        q: string;
      };
    expect(row()).toEqual({ source: null, q: "Verdict: 3 findings" });
    // The source no longer ranks (v29 fix round 1): an EARLIER handback with a
    // count does not replace a later row with one.
    s.upsertReviewRun({
      agentId: "a_old",
      sessionId: "s",
      timestamp: "2026-09-20T09:00:00.000Z",
      findingsCount: 11,
      empirical: true,
      verdictQuote: "Verdict: 11 findings",
      source: "handback",
      markersVersion: PIPELINE_MARKERS_VERSION,
    });
    expect(row()).toEqual({ source: null, q: "Verdict: 3 findings" });
    s.close();
  });
});

describe("migration 16 (review-run-parent-agent, markers v22)", () => {
  test("a v15 database gains review_run.parent_agent_id and is_fork, keeps its rows as NULL, and stores them from then on", () => {
    const p = join(dir, "v15.db");
    const s0 = new SqliteStore(p, { host: "h" });
    const run = (agentId: string, parentAgentId?: string | null) => ({
      agentId,
      sessionId: "s",
      timestamp: "2026-10-01T10:00:00.000Z",
      findingsCount: 3,
      empirical: false,
      verdictQuote: "Verdict: 3 findings",
      source: "handback" as const,
      markersVersion: PIPELINE_MARKERS_VERSION,
      parentAgentId,
      ...(parentAgentId ? { isFork: true } : {}),
    });
    s0.upsertReviewRun(run("a_old"));
    // Rewind to the v15 schema: the table as it stood before the columns.
    s0.db.exec("ALTER TABLE review_run DROP COLUMN parent_agent_id");
    s0.db.exec("ALTER TABLE review_run DROP COLUMN is_fork");
    s0.db.exec("PRAGMA user_version = 15");
    s0.close();

    const s = new SqliteStore(p, { host: "h" });
    expect((s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(
      SqliteStore.latestVersion(),
    );
    s.upsertReviewRun(run("a_finder", "afork"));
    expect(s.db.query("SELECT agent_id AS a, parent_agent_id AS p, is_fork AS f FROM review_run ORDER BY a").all()).toEqual([
      { a: "a_finder", p: "afork", f: 1 },
      { a: "a_old", p: null, f: null },
    ]);
    s.close();
  });
});
