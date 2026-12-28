import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import { startServer, type RunningServer } from "../src/server";
import { FOLD_CACHE_MAX, setFoldClockForTest } from "../src/routes";
import type { UsageRow } from "../src/parse";

/**
 * THE 60-SECOND FOLD CACHE on the overview's whole-corpus reads
 * (architecture-hardening-2 PR3, #197).
 *
 * The properties, and the suite could see none of them before this file existed.
 *
 * THE KEY IS THE RAW REQUEST PARAM, with one stated exception. `/api/sessions`
 * answers provider-BLIND when no `provider` is given and Claude-scoped when
 * `provider=claude` is — two different queries that a key built from the
 * RESOLVED provider collapses into one, at which point whichever of the two
 * asked first decides what the other one gets. That is invisible on a
 * single-provider corpus, so the fixtures here carry an opencode row written by
 * raw SQL (the shape `test/provider-scope.test.ts` uses, and for the same
 * reason: `upsert` writes Claude). The exception is `limit`, which is CLAMPED at
 * the ingress and keyed resolved — every spelling of fifty asks for the same
 * fifty rows.
 *
 * THE FOLD IS CACHED, THE POINT-IN-TIME HALF IS NOT. Both directions are
 * measured against a row written BEHIND the server: the cached half must not see
 * it inside the TTL, and `/api/summary`'s `today` — which shares the payload —
 * must.
 *
 * EVERY TEST BUILDS ITS OWN STORE AND SERVER. The cache is per-server and its
 * entries are the state under test, so a shared fixture makes each test's
 * expectation depend on which tests ran before it — this file's first draft had
 * one that summed rows earlier tests had written, and `-t` filtering failed it.
 */

const CLAUDE_MODEL = "claude-opus-4-8";
const CLAUDE_SESSION = "c-sess";
const OPENCODE_SESSION = "o-sess";
const PROJECT = "/srv/example/alpha";

const dirs: string[] = [];
const servers: RunningServer[] = [];
const stores: SqliteStore[] = [];

afterEach(() => {
  setFoldClockForTest(null);
  while (servers.length) servers.pop()!.stop();
  while (stores.length) stores.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function claudeRow(over: Partial<UsageRow> & { messageId: string }): UsageRow {
  return {
    dedupKey: `${over.messageId} `,
    requestId: null,
    timestamp: "2026-08-10T10:00:00.000Z",
    model: CLAUDE_MODEL,
    project: PROJECT,
    host: "mini",
    sessionId: CLAUDE_SESSION,
    sourceFile: "/srv/example/transcripts/main.jsonl",
    input: 100,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    agentId: null,
    ...over,
  };
}

interface Fixture {
  store: SqliteStore;
  get: (path: string) => Promise<{ status: number; body: Record<string, unknown> }>;
  /**
   * Count calls to one store method for the duration of `fn`. The routes call
   * the store once per fold BUILD, so this counts builds — which is how a cache
   * ENTRY is observed from outside the server: N requests and one build is one
   * shared entry.
   */
  countCalls: (
    name: "sessions" | "tagTotals" | "agentTypeTotals" | "modelSplit",
    fn: () => Promise<void>,
  ) => Promise<number>;
}

/** An opencode row — the one provider `upsert` cannot write. */
function opencodeRow(store: SqliteStore, messageId: string): void {
  store.db
    .query(
      `INSERT INTO messages
         (message_id, request_id, timestamp, local_date, model, provider, host,
          project, session_id, source_file,
          input, output, cache_read, cache_write_5m, cache_write_1h, agent_id, corpus)
       VALUES (?, '', '2026-08-10T11:00:00.000Z', '2026-08-10', 'gpt-5-codex',
               'opencode', 'mini', '/srv/example/beta', ?, '/srv/example/oc.db',
               50, 0, 0, 0, 0, NULL, 'opencode')`,
    )
    .run(messageId, OPENCODE_SESSION);
}

/** N extra sessions, by raw insert: this is about the read, the rows only have to exist. */
function manySessions(store: SqliteStore, n: number): void {
  const ins = store.db.query(
    `INSERT INTO messages
       (message_id, request_id, timestamp, local_date, model, provider, host,
        project, session_id, source_file,
        input, output, cache_read, cache_write_5m, cache_write_1h, agent_id)
     VALUES (?, '', '2026-08-09T10:00:00.000Z', '2026-08-09', 'claude-opus-4-8',
             'claude', 'mini', '/srv/example/many', ?, '/srv/example/m.jsonl',
             1, 0, 0, 0, 0, NULL)`,
  );
  store.db.exec("BEGIN");
  for (let i = 0; i < n; i++) ins.run(`many-m${i}`, `many-s${String(i).padStart(6, "0")}`);
  store.db.exec("COMMIT");
}

async function fixture(seed?: (store: SqliteStore) => void): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), "agent-usage-foldcache-"));
  dirs.push(dir);
  const store = new SqliteStore(join(dir, "fold.db"), { host: "mini" });
  stores.push(store);
  store.upsert(claudeRow({ messageId: "c1" }));
  store.upsert(claudeRow({ messageId: "c2", input: 200 }));
  store.upsertTag({ messageId: "c1", requestId: null, kind: "skill", name: "commit" });
  opencodeRow(store, "o1");
  seed?.(store);
  const running = await startServer({
    heartbeatPath: null,
    store,
    port: 0,
    host: "127.0.0.1",
    roots: [],
    rateLimitsDir: join(dir, "no-ratelimits"),
  });
  servers.push(running);
  const base = `http://127.0.0.1:${running.port}`;
  return {
    store,
    get: async (path: string) => {
      const r = await fetch(base + path);
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    },
    countCalls: async (name, fn) => {
      let calls = 0;
      const real = (store[name] as (...a: never[]) => unknown).bind(store);
      (store as unknown as Record<string, unknown>)[name] = (...a: never[]) => {
        calls++;
        return real(...a);
      };
      try {
        await fn();
      } finally {
        delete (store as unknown as Record<string, unknown>)[name];
      }
      return calls;
    },
  };
}

const sessionIds = (body: Record<string, unknown>): string[] =>
  (body.sessions as Array<{ sessionId: string }>).map((s) => s.sessionId);

describe("the all-time fold cache", () => {
  test("/api/sessions keys on the RAW provider: absent, claude and opencode are three entries", async () => {
    const { get } = await fixture();
    // CLAUDE FIRST, deliberately. A key built from the resolved provider would
    // store this fold under "claude" and then hand it to the blind request
    // below, whose correct answer includes the opencode session.
    const claude = await get("/api/sessions?provider=claude");
    expect(sessionIds(claude.body)).toEqual([CLAUDE_SESSION]);
    const blind = await get("/api/sessions");
    expect(sessionIds(blind.body).sort()).toEqual([CLAUDE_SESSION, OPENCODE_SESSION]);
    const opencode = await get("/api/sessions?provider=opencode");
    expect(sessionIds(opencode.body)).toEqual([OPENCODE_SESSION]);
    // ...and back the other way, so the assertion cannot pass on an ordering
    // accident: the two scoped reads still answer their own corpus after the
    // blind one has been through the same cache.
    expect(sessionIds((await get("/api/sessions?provider=claude")).body)).toEqual([
      CLAUDE_SESSION,
    ]);
    expect(sessionIds((await get("/api/sessions?provider=opencode")).body)).toEqual([
      OPENCODE_SESSION,
    ]);
  });

  /**
   * `?limit=` IS CLAMPED AT THE INGRESS AND KEYED RESOLVED, the one documented
   * exception to the raw-key rule above.
   *
   * Raw keying was two defects at once. A non-integer reached a `LIMIT ?` bind
   * and SQLite answered `datatype mismatch` — a 500 on a request main answered
   * 200, because main sliced in JS. And every spelling of the same number minted
   * its OWN entry holding its OWN fold, so the 64-key cap bounded the number of
   * entries while the caller chose their size.
   */
  test("/api/sessions clamps ?limit= and keys the resolved integer", async () => {
    const { get, countCalls } = await fixture((s) => manySessions(s, 1_100));

    // SIX SPELLINGS OF FIFTY, ONE ENTRY, counted as builds — and FIRST in this
    // test, so the count starts from an empty cache. (`50.4` rounds to 50 and
    // `abc` falls back to the route default 50, so both belong in the list.)
    const spellings = ["50", "050", "50.0", "%2050%20", "50.4", "abc"];
    const builds = await countCalls("sessions", async () => {
      for (const s of spellings) {
        const r = await get(`/api/sessions?limit=${s}`);
        expect([s, r.status]).toEqual([s, 200]);
        expect(sessionIds(r.body)).toHaveLength(50);
      }
      // A SEVENTH, RESOLVING TO A DIFFERENT INTEGER: this one must build, which
      // is what makes the six above evidence of a shared entry rather than of a
      // spy that counts nothing.
      expect(sessionIds((await get("/api/sessions?limit=77")).body)).toHaveLength(77);
    });
    expect(builds).toBe(2);

    // A FLOAT IS AN ANSWER, NOT A 500 — the regression the clamp fixes. It
    // ROUNDS, because that is what `clampInt` does everywhere else in this file
    // of routes; 50.4 and 50.5 land either side of the half, which is what makes
    // this an assertion about rounding and not about truncation.
    const half = await get("/api/sessions?limit=50.5");
    expect(half.status).toBe(200);
    expect(sessionIds(half.body)).toHaveLength(51);

    // A LIMIT PAST THE CEILING IS THE CEILING, not a fold of the whole corpus.
    const huge = await get("/api/sessions?limit=99999");
    expect(huge.status).toBe(200);
    expect(sessionIds(huge.body)).toHaveLength(1_000);

    // ...and a zero clamps to the floor rather than meaning "no limit".
    expect(sessionIds((await get("/api/sessions?limit=0")).body)).toHaveLength(1);
  });

  test("/api/summary caches the all-time fold and leaves `today` live", async () => {
    const { get, store } = await fixture();
    const before = (await get("/api/summary")).body;
    // Written BEHIND the server, into today's local date so both halves of the
    // payload could see it.
    store.upsert(
      claudeRow({
        messageId: "c-today",
        timestamp: new Date().toISOString(),
        sessionId: "today-sess",
        input: 4242,
      }),
    );
    const after = (await get("/api/summary")).body;
    expect((after.allTime as { totalTokens: number }).totalTokens).toBe(
      (before.allTime as { totalTokens: number }).totalTokens,
    );
    expect((after.today as { totalTokens: number }).totalTokens).toBe(
      (before.today as { totalTokens: number }).totalTokens + 4242,
    );
  });

  test("/api/sessions serves the cached list after a new session lands", async () => {
    const { get, store } = await fixture();
    const before = sessionIds((await get("/api/sessions")).body);
    store.upsert(
      claudeRow({
        messageId: "c-late",
        timestamp: new Date().toISOString(),
        sessionId: "late-sess",
      }),
    );
    expect(sessionIds((await get("/api/sessions")).body)).toEqual(before);
  });

  /**
   * THE TTL EXPIRES, which nothing could see before the clock became injectable:
   * `FOLD_CACHE_MS = Number.MAX_SAFE_INTEGER` passed every test in the repo. A
   * test cannot wait sixty seconds, so the seam is the clock.
   */
  test("an entry older than the TTL is rebuilt", async () => {
    const { get, store, countCalls } = await fixture();
    let now = 1_000;
    setFoldClockForTest(() => now);
    await get("/api/sessions");
    store.upsert(
      claudeRow({
        messageId: "c-ttl",
        timestamp: new Date().toISOString(),
        sessionId: "ttl-sess",
      }),
    );
    // Inside the TTL: still the cached answer, and no second build.
    now += 59_999;
    const inside = await countCalls("sessions", async () => {
      expect(sessionIds((await get("/api/sessions")).body)).not.toContain("ttl-sess");
    });
    expect(inside).toBe(0);
    // Past it: rebuilt, and the new session appears.
    now += 2;
    const outside = await countCalls("sessions", async () => {
      expect(sessionIds((await get("/api/sessions")).body)).toContain("ttl-sess");
    });
    expect(outside).toBe(1);
  });

  test("/api/tags caches the all-time read and does NOT cache a windowed one", async () => {
    const { get, store, countCalls } = await fixture();
    const before = (await get("/api/tags?kind=skill")).body;
    store.upsert(
      claudeRow({
        messageId: "c-tagged",
        timestamp: new Date().toISOString(),
        input: 777,
        sessionId: "tag-sess",
      }),
    );
    store.upsertTag({ messageId: "c-tagged", requestId: null, kind: "skill", name: "commit" });
    expect((await get("/api/tags?kind=skill")).body).toEqual(before);
    // The windowed read computes its window from the clock at every call, so it
    // is deliberately outside the cache — and sees the row the cached one holds
    // back. THE DECISION IS "NOT CACHED AT ALL", not "cached under a key that
    // carries the window": the rejected alternative answers 777 here too, so
    // what pins the decision is the BUILD COUNT — three requests, three builds
    // — against the all-time read next to it, which builds once.
    const windowedBuilds = await countCalls("tagTotals", async () => {
      for (let i = 0; i < 3; i++) {
        const windowed = (await get("/api/tags?kind=skill&hours=24")).body;
        const commit = (windowed.tags as Array<{ name: string; totalTokens: number }>).find(
          (t) => t.name === "commit",
        );
        expect(commit!.totalTokens).toBe(777);
      }
    });
    expect(windowedBuilds).toBe(3);
    const allTimeBuilds = await countCalls("tagTotals", async () => {
      for (let i = 0; i < 3; i++) await get("/api/tags?kind=mcp");
    });
    expect(allTimeBuilds).toBe(1);
  });

  test("the cache holds FOLD_CACHE_MAX keys, and one more evicts the oldest", async () => {
    setFoldClockForTest(() => 0); // nothing expires: only the cap can evict
    const { get, countCalls } = await fixture();
    const watched = () => countCalls("sessions", async () => void (await get("/api/sessions")));
    expect(await watched()).toBe(1);
    for (let n = 1; n < FOLD_CACHE_MAX; n++) await get(`/api/models?project=/a/${n}`);
    expect(await watched()).toBe(0); // the cache is exactly full
    for (let n = 0; n < FOLD_CACHE_MAX; n++) await get(`/api/models?project=/b/${n}`);
    expect(await watched()).toBe(1);
  });

  test("a hit makes a key the youngest, so eviction takes the least recently used", async () => {
    setFoldClockForTest(() => 0);
    const { get, countCalls } = await fixture();
    const watched = () => countCalls("sessions", async () => void (await get("/api/sessions")));
    expect(await watched()).toBe(1);
    for (let n = 1; n < FOLD_CACHE_MAX; n++) await get(`/api/models?project=/a/${n}`);
    expect(await watched()).toBe(0); // the hit: first built, now last read
    await get("/api/models?project=/b/0"); // evicts one key
    expect(await watched()).toBe(0);
  });

  test("a miss sweeps expired entries before evicting a live one", async () => {
    let now = 0;
    setFoldClockForTest(() => now);
    const { get, countCalls } = await fixture();
    await get("/api/sessions");
    now = 59_000;
    for (let n = 1; n < FOLD_CACHE_MAX; n++) await get(`/api/models?project=/live/${n}`);
    now = 59_500;
    // A hit: the youngest entry, and still the first to expire (at 60 s).
    await get("/api/sessions");
    now = 61_000;
    await get("/api/models?project=/new");
    const oldestLive = () => countCalls("modelSplit", async () => void (await get("/api/models?project=/live/1")));
    expect(await oldestLive()).toBe(0);
    now = 59_000 + 60_000; // expired: the same request now builds
    expect(await oldestLive()).toBe(1);
  });
});
