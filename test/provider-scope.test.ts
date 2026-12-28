import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LAST_MESSAGE_BY_HOST_SQL,
  MESSAGE_COUNT_BETWEEN_SQL,
  SqliteStore,
} from "../src/store";
import { CAMPAIGN_SKILL } from "../src/pipeline-ledger";
import { PLAN_IMPLEMENTER_AGENT_TYPES } from "../src/plans";
import type { UsageRow } from "../src/parse";

/**
 * PR 1's proof that `provider` is a real dimension of every read.
 *
 * The production database has ZERO non-Claude rows (the differential harness
 * `scripts/provider-differential.ts` asserts it), so none of the properties
 * below are measurable against it: a predicate that scopes nothing and a
 * predicate that scopes correctly produce identical output on a single-provider
 * corpus. They are therefore proved against a SYNTHETIC two-provider fixture —
 * Claude rows written through `upsert` exactly as ingest writes them, opencode
 * rows written by RAW SQL because `upsertStmt` hardcodes `'claude'` until PR 3
 * (the same shape `test/codex-ingest.test.ts` uses for its migration fixture).
 *
 * Every host label here is `mini`/`macpro` — the two the store's host guard
 * accepts and the two `messages.host` must stay (see CLAUDE.md). Every path is
 * synthetic (`/srv/example/...`).
 */

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-provider-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const CLAUDE_MODEL = "claude-opus-4-8";
const OPENCODE_MODEL = "gpt-5-codex";
const CLAUDE_PROJECT = "/srv/example/alpha";
const OPENCODE_PROJECT = "/srv/example/beta";
const CLAUDE_SESSION = "claude-session-1";
const OPENCODE_SESSION = "opencode-session-1";
/** A type `sessionsWithImplementerDispatch` actually matches on. */
const IMPLEMENTER = PLAN_IMPLEMENTER_AGENT_TYPES[0];

/** A Claude usage row, written the way ingest writes one. */
function claudeRow(over: Partial<UsageRow> = {}): UsageRow {
  const messageId = over.messageId ?? "claude-msg-1";
  return {
    dedupKey: `${messageId} `,
    messageId,
    requestId: null,
    timestamp: "2026-08-10T10:00:00.000Z",
    model: CLAUDE_MODEL,
    project: CLAUDE_PROJECT,
    host: "mini",
    sessionId: CLAUDE_SESSION,
    sourceFile: "/srv/example/transcripts/claude/main.jsonl",
    input: 100,
    output: 20,
    cacheRead: 5,
    cacheWrite5m: 2,
    cacheWrite1h: 1,
    agentId: null,
    ...over,
  };
}

interface RawRow {
  messageId: string;
  timestamp: string;
  localDate: string;
  model: string;
  provider: string;
  host: string;
  project: string;
  sessionId: string | null;
  sourceFile: string;
  input: number;
  output: number;
  agentId: string | null;
}

/** Insert a row of ANY provider by raw SQL — the only writer that can today. */
function rawInsert(store: SqliteStore, r: RawRow): void {
  store.db
    .query(
      `INSERT INTO messages
         (message_id, request_id, timestamp, local_date, model, provider, host,
          project, session_id, source_file,
          input, output, cache_read, cache_write_5m, cache_write_1h, agent_id, corpus)
       VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`,
    )
    .run(
      r.messageId,
      r.timestamp,
      r.localDate,
      r.model,
      r.provider,
      r.host,
      r.project,
      r.sessionId,
      r.sourceFile,
      r.input,
      r.output,
      r.agentId,
      r.provider,
    );
}

/**
 * The two-provider fixture.
 *
 * Claude: two main-loop rows on `mini`, 2026-08-10 10:00 and 10:30.
 * opencode: FOUR rows chosen so that an UNSCOPED read is visibly wrong —
 *   - 2026-08-09T08:00 on `mini`, which is OLDER than every Claude row, so an
 *     unscoped `firstMessageIso()` moves the calibration floor a day back;
 *   - 2026-08-10T23:00 on `mini`, which is NEWER than every Claude row, so an
 *     unscoped `lastMessageByHost()` keeps the freshness gauge green while the
 *     Claude push is broken;
 *   - 2026-08-10T12:00 under the CLAUDE project, running a PRICED model, so a
 *     leak in a per-project MONEY column is visible at all (see the row);
 *   - 2026-08-10T11:00 carrying an `agent_id` and an `agent-<id>.jsonl` path, so
 *     the file-returning methods have something to leak if they are not scoped.
 *
 * Six rows in total, and several tests below count them — a row added here
 * ripples into `count()`, `hostHistogram()`, `activityRows` and the per-method
 * message counts. Tests that need MORE rows extend their own store instead.
 */
function fixture(): SqliteStore {
  const store = new SqliteStore(join(dir, "usage.db"), {
    host: "mini",
    knownHosts: ["mini", "macpro"],
  });
  store.upsert(claudeRow({ messageId: "claude-msg-1" }));
  store.upsert(
    claudeRow({
      messageId: "claude-msg-2",
      timestamp: "2026-08-10T10:30:00.000Z",
      input: 200,
      output: 40,
    }),
  );
  rawInsert(store, {
    messageId: "oc-old",
    timestamp: "2026-08-09T08:00:00.000Z",
    localDate: "2026-08-09",
    model: OPENCODE_MODEL,
    provider: "opencode",
    host: "mini",
    project: OPENCODE_PROJECT,
    sessionId: OPENCODE_SESSION,
    sourceFile: "/srv/example/opencode/session.db",
    input: 1000,
    output: 500,
    agentId: null,
  });
  rawInsert(store, {
    messageId: "oc-new",
    timestamp: "2026-08-10T23:00:00.000Z",
    localDate: "2026-08-10",
    model: OPENCODE_MODEL,
    provider: "opencode",
    host: "mini",
    project: OPENCODE_PROJECT,
    sessionId: OPENCODE_SESSION,
    sourceFile: "/srv/example/opencode/session.db",
    input: 3000,
    output: 700,
    agentId: null,
  });
  // A FOURTH opencode row, under the CLAUDE project and inside the same week.
  // It exists so that a cross-provider leak in a PER-PROJECT read is visible at
  // all: with every opencode row in its own project, an unscoped per-project
  // fold produces the same number for the Claude project either way, and the
  // assertion cannot distinguish scoped from unscoped (measured — the
  // per-project cost mutant survived until this row existed).
  // ...and it runs a PRICED model, which is not a curiosity: opencode routes to
  // the same frontier models, so a cross-provider row can carry real cost. It
  // has to here — the per-project fold returns COST ONLY, so with an unpriced
  // model both the scoped and the unscoped answer are the Claude cost plus zero
  // (measured: the mutant survived that shape too).
  rawInsert(store, {
    messageId: "oc-shared-project",
    timestamp: "2026-08-10T12:00:00.000Z",
    localDate: "2026-08-10",
    model: CLAUDE_MODEL,
    provider: "opencode",
    host: "mini",
    project: CLAUDE_PROJECT,
    sessionId: "opencode-session-2",
    sourceFile: "/srv/example/opencode/session.db",
    input: 100_000,
    output: 0,
    agentId: null,
  });
  rawInsert(store, {
    messageId: "oc-agent",
    timestamp: "2026-08-10T11:00:00.000Z",
    localDate: "2026-08-10",
    model: OPENCODE_MODEL,
    provider: "opencode",
    host: "mini",
    project: OPENCODE_PROJECT,
    sessionId: OPENCODE_SESSION,
    sourceFile:
      "/srv/example/transcripts/opencode/subagents/workflows/wf_abc123/agent-oc1.jsonl",
    input: 10,
    output: 5,
    agentId: "oc1",
  });
  return store;
}

const CLAUDE_TOKENS = 300 + 60 + 10 + 4 + 2; // both Claude rows, all five columns
const OPENCODE_TOKENS = 1000 + 500 + 100_000 + 0 + 3000 + 700 + 10 + 5; // all four
const WIDE = { from: "2026-08-01T00:00:00.000Z", to: "2026-09-01T00:00:00.000Z" };

// --- the NINE load-bearing sites -------------------------------------------
//
// Nine methods in eight tests: `usageSince` and `usageBetween` share one, and
// `sessionUsageBetween` at the end of the section is the ninth (it calls itself
// a load-bearing site at its own definition, for the live panel's $/h chip).

test("usageSince / usageBetween are Claude-only by default and reachable per provider", () => {
  const s = fixture();
  expect(s.usageSince(WIDE.from).totalTokens).toBe(CLAUDE_TOKENS);
  expect(s.usageSince(WIDE.from).messages).toBe(2);
  expect(s.usageBetween(WIDE.from, WIDE.to).totalTokens).toBe(CLAUDE_TOKENS);
  expect(s.usageBetween(WIDE.from, WIDE.to).messages).toBe(2);

  // The opencode half is reachable, and it is the rows the default excluded.
  expect(s.usageSince(WIDE.from, undefined, "opencode").messages).toBe(4);
  expect(s.usageSince(WIDE.from, undefined, "opencode").totalTokens).toBe(OPENCODE_TOKENS);
  expect(s.usageBetween(WIDE.from, WIDE.to, undefined, "opencode").messages).toBe(4);
  s.close();
});

test("recentByModelBuckets — the burn-chain projection input — is Claude-only by default", () => {
  const s = fixture();
  const claude = s.recentByModelBuckets(WIDE.from, WIDE.to, 60);
  expect(claude.models.map((m) => m.model)).toEqual([CLAUDE_MODEL]);
  expect(
    claude.buckets.reduce((n, b) => n + b.messages, 0),
  ).toBe(2);

  const oc = s.recentByModelBuckets(WIDE.from, WIDE.to, 60, undefined, "opencode");
  expect(oc.models.map((m) => m.model).sort()).toEqual(
    [CLAUDE_MODEL, OPENCODE_MODEL].sort(),
  );
  expect(oc.buckets.reduce((n, b) => n + b.messages, 0)).toBe(4);
  s.close();
});

test("messageCountBetween — the hourly-cache comparator — counts Claude rows only", () => {
  const s = fixture();
  expect(s.messageCountBetween(WIDE.from, WIDE.to)).toBe(2);
  s.close();
});

test("firstMessageIso — the calibration floor — is not dragged back by an older opencode row", () => {
  const s = fixture();
  expect(s.firstMessageIso()).toBe("2026-08-10T10:00:00.000Z");
  s.close();
});

test("lastMessageByHost — the freshness gauge — is not refreshed by a newer opencode row", () => {
  const s = fixture();
  expect(s.lastMessageByHost()).toEqual([
    { host: "mini", iso: "2026-08-10T10:30:00.000Z" },
  ]);
  s.close();
});

test("metricsRows is Claude-only and FIXED, and still equals grandTotals()", () => {
  const s = fixture();
  const rows = s.metricsRows();
  expect(rows.map((r) => r.model)).toEqual([CLAUDE_MODEL]);

  // THE INVARIANT Grafana and :8787 share (store.ts's `metricsRows` header).
  // It only bites because the two get DIFFERENT rulings — metricsRows fixed,
  // grandTotals parameterised — over a fixture that carries both providers.
  const g = s.grandTotals();
  const sum = rows.reduce(
    (a, r) => ({
      tokens:
        a.tokens + r.input + r.output + r.cacheRead + r.cacheWrite5m + r.cacheWrite1h,
      costUSD: a.costUSD + r.costUSD,
    }),
    { tokens: 0, costUSD: 0 },
  );
  expect(sum.tokens).toBe(g.totalTokens);
  expect(sum.costUSD).toBeCloseTo(g.costUSD, 10);

  // ...and metricsRows has NO provider parameter to be re-pointed by, because a
  // Prometheus cumulative counter cannot be rolled back by a DB restore.
  //
  // Asserted by CALLING it with one, through a cast that describes the method
  // this must NOT become. `Function.length` cannot say this — it excludes
  // defaulted parameters, so `metricsRows(provider = DEFAULT_PROVIDER)` over
  // `WHERE provider = ?` reports 0 exactly like the fixed form (measured: with
  // that mutant in place the `.length` assertion passed).
  const repointed = (s as unknown as {
    metricsRows(provider?: string): typeof rows;
  }).metricsRows("opencode");
  expect(repointed.map((r) => r.model)).toEqual([CLAUDE_MODEL]);
  s.close();
});

test("grandTotals is provider-parameterised with a Claude default", () => {
  const s = fixture();
  expect(s.grandTotals().totalTokens).toBe(CLAUDE_TOKENS);
  expect(s.grandTotals("opencode").totalTokens).toBe(OPENCODE_TOKENS);
  expect(s.grandTotals("opencode").messages).toBe(4);
  s.close();
});

test("sessionUsageBetween is Claude-only by default", () => {
  const s = fixture();
  expect(s.sessionUsageBetween(OPENCODE_SESSION, WIDE.from, WIDE.to).messages).toBe(0);
  expect(
    s.sessionUsageBetween(OPENCODE_SESSION, WIDE.from, WIDE.to, "opencode").messages,
  ).toBe(3);
  expect(s.sessionUsageBetween(CLAUDE_SESSION, WIDE.from, WIDE.to).messages).toBe(2);
  s.close();
});

// --- the overview aggregates PR 4's switch re-points ------------------------

test("every overview aggregate defaults to Claude and takes an opencode provider", () => {
  const s = fixture();

  expect(s.dayTotals().map((d) => d.date)).toEqual(["2026-08-10"]);
  expect(s.dayTotals("opencode").map((d) => d.date)).toEqual([
    "2026-08-09",
    "2026-08-10",
  ]);

  expect(s.projectTotals().map((p) => p.project)).toEqual([CLAUDE_PROJECT]);
  expect(s.projectTotals("opencode").map((p) => p.project).sort()).toEqual(
    [CLAUDE_PROJECT, OPENCODE_PROJECT].sort(),
  );

  expect(s.modelSplit().map((m) => m.model)).toEqual([CLAUDE_MODEL]);
  expect(s.modelSplit(undefined, "opencode").map((m) => m.model).sort()).toEqual(
    [CLAUDE_MODEL, OPENCODE_MODEL].sort(),
  );

  expect(s.projectSummaries("2026-08-01").map((p) => p.project)).toEqual([
    CLAUDE_PROJECT,
  ]);
  expect(
    s.projectSummaries("2026-08-01", "opencode").map((p) => p.project).sort(),
  ).toEqual([CLAUDE_PROJECT, OPENCODE_PROJECT].sort());

  // THE per-project money column, and the reason the fourth opencode row exists:
  // it shares CLAUDE_PROJECT, so an unscoped per-project fold would fold its
  // spend into the Claude project's "cost this week".
  const claudeProj = s
    .projectSummaries("2026-08-01")
    .find((p) => p.project === CLAUDE_PROJECT)!;
  expect(claudeProj.costThisWeek).toBeGreaterThan(0);
  expect(claudeProj.costThisWeek).toBeCloseTo(s.projectTotals()[0]!.costUSD, 12);
  expect(claudeProj.messages).toBe(2);

  expect(s.dayTotalsFor({}).map((d) => d.date)).toEqual(["2026-08-10"]);
  expect(s.dayTotalsFor({ provider: "opencode" }).map((d) => d.date)).toEqual([
    "2026-08-09",
    "2026-08-10",
  ]);

  expect(
    s.hourTotalsByProject({ from: WIDE.from, to: WIDE.to }).map((h) => h.project),
  ).toEqual([CLAUDE_PROJECT]);
  expect(
    s
      .hourTotalsByProject({ from: WIDE.from, to: WIDE.to, provider: "opencode" })
      .map((h) => h.project)
      .sort(),
  ).toEqual(
    [CLAUDE_PROJECT, OPENCODE_PROJECT, OPENCODE_PROJECT, OPENCODE_PROJECT].sort(),
  );

  expect(s.recentByProjectModel(WIDE.from, WIDE.to).projects.map((p) => p.project)).toEqual([
    CLAUDE_PROJECT,
  ]);
  expect(
    s
      .recentByProjectModel(WIDE.from, WIDE.to, undefined, "opencode")
      .projects.map((p) => p.project)
      .sort(),
  ).toEqual([CLAUDE_PROJECT, OPENCODE_PROJECT].sort());

  expect(s.activityRows(WIDE.from, WIDE.to)).toHaveLength(2);
  expect(s.activityRows(WIDE.from, WIDE.to, "opencode")).toHaveLength(4);

  expect(s.delegationByModel(WIDE.from, WIDE.to).map((d) => d.childModel)).toEqual([
    CLAUDE_MODEL,
  ]);
  expect(
    [
      ...new Set(
        s.delegationByModel(WIDE.from, WIDE.to, "opencode").map((d) => d.childModel),
      ),
    ].sort(),
  ).toEqual([CLAUDE_MODEL, OPENCODE_MODEL].sort());

  expect(s.agentTypeTotals().reduce((n, a) => n + a.messages, 0)).toBe(2);
  expect(
    s.agentTypeTotals(undefined, undefined, "opencode").reduce((n, a) => n + a.messages, 0),
  ).toBe(4);

  expect([...s.unknownModelTokens().keys()]).toEqual([]);
  expect([...s.unknownModelTokens("opencode").keys()]).toEqual([OPENCODE_MODEL]);

  s.close();
});

test("tagTotals' OUTER provider predicate is what scopes it", () => {
  const s = fixture();
  // A tag on each provider's row. The Claude one must be visible by default and
  // the opencode one must not; the second assertion pins the parameterised
  // direction.
  //
  // ONE predicate is pinned here, and it is the outer one — measured, both
  // directions: dropping `m.provider` from the outer WHERE fails the very first
  // assertion below (an unscoped read returns `oc-skill` beside `commit`), while
  // dropping the CTE half's copy passes the whole test. That is not a hole. The
  // CTE emits only `(message_id, request_id, name)` and every row of it is
  // re-joined to `messages m` on `(message_id, request_id)`, the table's PRIMARY
  // KEY — so a CTE row sourced from a foreign message can match nothing but that
  // same foreign message, which the outer predicate rejects. The state space is
  // enumerated, not sampled: there is no CTE row whose join partner has a
  // different provider from its source. `store.ts` keeps the redundant copy as a
  // statement of intent and says so at the site.
  s.upsertTag({ messageId: "claude-msg-1", requestId: null, kind: "skill", name: "commit" });
  s.db
    .query("INSERT INTO message_tags (message_id, request_id, kind, name) VALUES (?, '', 'skill', ?)")
    .run("oc-old", "oc-skill");
  expect(s.tagTotals("skill").map((t) => t.name)).toEqual(["commit"]);
  expect(s.tagTotals("skill", undefined, undefined, "opencode").map((t) => t.name)).toEqual([
    "oc-skill",
  ]);

  // THE CTE HALF, which the tag rows above cannot reach: the UNION's second arm
  // takes rows that carry NO tag of their own and inherits a skill from their
  // agent's link. It needs an `agent_links` row with a skill, pointed at the
  // opencode subagent row — without one that arm returns nothing at all, and the
  // inheritance path goes untested in BOTH directions. It is there to exercise
  // that arm, not to kill a mutant: see the header above for why the arm's own
  // predicate cannot be killed by anything.
  s.upsertLink({ toolUseId: "tu-oc", agentId: "oc1", agentType: "claude", skill: "inherited" });
  expect(s.tagTotals("skill").map((t) => t.name).sort()).toEqual(["commit"]);
  expect(
    s.tagTotals("skill", undefined, undefined, "opencode").map((t) => t.name).sort(),
  ).toEqual(["inherited", "oc-skill"]);
  s.close();
});

// --- the session-route methods, one rule -----------------------------------

test("session methods that answer WHAT IT IS are provider-blind", () => {
  const s = fixture();

  // The membership probe: an opencode-only session EXISTS, and eight route
  // sites 404 on this answer.
  const files = s.sessionTranscriptFiles(OPENCODE_SESSION);
  expect(files.exists).toBe(true);
  // ...but its bytes-on-disk halves are Claude-only, so both are empty.
  expect(files.files).toEqual([]);
  expect(files.anySourceFile).toBeNull();

  expect(s.sessionDetail(OPENCODE_SESSION)).not.toBeNull();
  expect(s.sessionDetail(OPENCODE_SESSION)!.totals.messages).toBe(3);
  expect(s.sessionProject(OPENCODE_SESSION)).toBe(OPENCODE_PROJECT);
  expect(s.sessionOrigin(OPENCODE_SESSION)).toEqual({
    host: "mini",
    project: OPENCODE_PROJECT,
  });
  expect(s.sessionsWithUsage([OPENCODE_SESSION]).has(OPENCODE_SESSION)).toBe(true);
  expect(s.sessionMessageRows(OPENCODE_SESSION)).toHaveLength(3);
  expect(s.sessionActivitySpans([OPENCODE_SESSION]).get(OPENCODE_SESSION)).toEqual({
    firstIso: "2026-08-09T08:00:00.000Z",
    lastIso: "2026-08-10T23:00:00.000Z",
  });
  expect(s.sessions().map((x) => x.sessionId).sort()).toEqual(
    [CLAUDE_SESSION, OPENCODE_SESSION, "opencode-session-2"].sort(),
  );
  expect(
    s.liveSessionAgents([OPENCODE_SESSION], WIDE.from).get(OPENCODE_SESSION)?.length,
  ).toBe(1);

  const tl = s.sessionTimeline(OPENCODE_SESSION);
  expect(tl).not.toBeNull();
  expect(tl!.main).not.toBeNull();
  expect(tl!.agents).toHaveLength(1);
  s.close();
});

test("session methods that answer WHERE ITS BYTES ARE are Claude-only", () => {
  const s = fixture();

  expect(s.sessionTranscriptFilesByStart(OPENCODE_SESSION)).toEqual([]);
  expect(s.sessionAgentSourceFile(OPENCODE_SESSION, "oc1")).toBeNull();
  expect(s.sessionAgentFiles(OPENCODE_SESSION)).toEqual([]);
  expect(
    s.liveAgentFiles([{ sessionId: OPENCODE_SESSION, agentId: "oc1" }]),
  ).toEqual([]);

  // sessionTimeline is the SPLIT: its span survives (above), but the file half
  // it derives `workflowId` from does not — the opencode agent row's path is
  // workflow-shaped (`.../workflows/wf_abc123/agent-oc1.jsonl`) and would
  // otherwise publish `wf_abc123`.
  const tl = s.sessionTimeline(OPENCODE_SESSION)!;
  expect(tl.agents[0]!.workflowId).toBeNull();

  // The Claude side is unchanged: its own files still come back.
  expect(s.sessionTranscriptFiles(CLAUDE_SESSION).files).toEqual([
    "/srv/example/transcripts/claude/main.jsonl",
  ]);
  expect(s.sessionTranscriptFilesByStart(CLAUDE_SESSION)).toEqual([
    "/srv/example/transcripts/claude/main.jsonl",
  ]);
  s.close();
});

// --- the audit's one WRITE surface ------------------------------------------

test("upsert STORES a foreign provider, and keeps the write mark Claude-only", () => {
  const s = fixture();
  const before = s.count();
  s.takeMessagesWriteMark(); // arm

  // PR 2 REFUSED this row, because `upsertStmt` wrote the literal 'claude' and
  // it would have been stored — and counted — as Claude. PR 3 binds the column,
  // so the refusal is gone and what stands in its place is the scoped mark
  // below.
  s.upsert(
    claudeRow({
      messageId: "oc-via-upsert",
      timestamp: "2020-01-01T00:00:00.000Z",
      provider: "opencode",
    }),
  );
  expect(s.count()).toBe(before + 1);
  expect(
    s.db.query("SELECT provider FROM messages WHERE message_id = ?").get("oc-via-upsert"),
  ).toEqual({ provider: "opencode" });
  // ...and it is NOT counted as Claude by the claude-only reads.
  expect(s.countByProvider("claude")).toBe(2);
  expect(s.countByProvider("opencode")).toBe(5);

  // THE MARK IS THE HALF THAT DOES NOT FOLLOW FROM THE BIND. `oldestWriteMs`
  // drops cached hours of CLAUDE spend, and this row is dated 2020 — six years
  // behind anything cached. An unscoped mark would invalidate every cached hour
  // on the dashboard for spend no cached hour can contain.
  expect(s.takeMessagesWriteMark().oldestWriteMs).toBe(Number.POSITIVE_INFINITY);

  // The Claude path is untouched, and ITS write does move the mark — which is
  // what makes the assertion above about the provider rather than about a mark
  // that stopped working.
  s.upsert(claudeRow({ messageId: "claude-msg-3", timestamp: "2020-01-01T00:00:00.000Z" }));
  expect(s.count()).toBe(before + 2);
  expect(s.takeMessagesWriteMark().oldestWriteMs).toBe(Date.parse("2020-01-01T00:00:00.000Z"));

  // ...as does the path that names the default EXPLICITLY, which must not be a
  // different code path from omitting it.
  s.upsert(claudeRow({ messageId: "claude-msg-4", provider: "claude" }));
  expect(s.count()).toBe(before + 3);
  expect(s.countByProvider("claude")).toBe(4);
  s.close();
});

// --- the two ad-hoc SQL views ----------------------------------------------

test("day_totals / project_totals are Claude-only; the _all views are open", () => {
  const s = fixture();
  const rows = (sql: string) => s.db.query(sql).all() as Record<string, string | number>[];

  expect(rows("SELECT * FROM day_totals").map((r) => r.date)).toEqual(["2026-08-10"]);
  // The _all views group by the discriminator too, so one date can appear once
  // per provider — that IS the cross-provider surface.
  expect(
    rows("SELECT * FROM day_totals_all ORDER BY date, provider").map(
      (r) => `${r.date} ${r.provider}`,
    ),
  ).toEqual(["2026-08-09 opencode", "2026-08-10 claude", "2026-08-10 opencode"]);
  expect(
    rows("SELECT * FROM project_totals_all ORDER BY project, provider").map(
      (r) => `${r.project} ${r.provider}`,
    ),
  ).toEqual([
    `${CLAUDE_PROJECT} claude`,
    `${CLAUDE_PROJECT} opencode`,
    `${OPENCODE_PROJECT} opencode`,
  ]);
  expect(rows("SELECT * FROM project_totals").map((r) => r.project)).toEqual([
    CLAUDE_PROJECT,
  ]);
  s.close();
});

test("the views migration lands on a DB that ALREADY HAS the old definitions", () => {
  const path = join(dir, "old-views.db");
  const seed = new SqliteStore(path, { host: "mini" });
  seed.upsert(claudeRow());
  seed.close();

  // Put the database back into the pre-migration state: the UNSCOPED view
  // definitions and no `_all` pair, stamped at 7. `CREATE VIEW IF NOT EXISTS`
  // in SCHEMA is a no-op against these, which is exactly why the migration has
  // to exist — a fresh-DB test cannot see it.
  //
  // The 7 is a LITERAL, not `latestVersion() - 1`: "a database that predates
  // migration 8" is a fixed fact. Expressed relatively it stops being a
  // pre-migration-8 seed the moment a migration 9 is appended, and migration 8
  // then never runs at all — silently, since the DROP/CREATE it skips leaves the
  // views this test asserts on in place from SCHEMA.
  const raw = new Database(path);
  raw.exec(`
    DROP VIEW IF EXISTS day_totals;
    DROP VIEW IF EXISTS project_totals;
    DROP VIEW IF EXISTS day_totals_all;
    DROP VIEW IF EXISTS project_totals_all;
    CREATE VIEW day_totals AS
      SELECT local_date AS date, COUNT(*) AS messages FROM messages GROUP BY local_date;
    CREATE VIEW project_totals AS
      SELECT project, COUNT(*) AS messages FROM messages GROUP BY project;
    PRAGMA user_version = 7;
  `);
  raw.close();

  const s = new SqliteStore(path, { host: "mini", knownHosts: ["mini", "macpro"] });
  rawInsert(s, {
    messageId: "oc-1",
    timestamp: "2026-08-09T08:00:00.000Z",
    localDate: "2026-08-09",
    model: OPENCODE_MODEL,
    provider: "opencode",
    host: "mini",
    project: OPENCODE_PROJECT,
    sessionId: OPENCODE_SESSION,
    sourceFile: "/srv/example/opencode/session.db",
    input: 7,
    output: 3,
    agentId: null,
  });

  expect(
    (s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
  ).toBe(SqliteStore.latestVersion());
  // The stub is gone: the scoped definition carries the full token projection
  // AND excludes the opencode row.
  const day = s.db.query("SELECT * FROM day_totals").all() as Record<string, string | number>[];
  expect(day.map((r) => r.date)).toEqual(["2026-08-10"]);
  expect(day[0]!.total_tokens).toBe(128);
  expect(
    (s.db.query("SELECT * FROM day_totals_all").all() as Record<string, string | number>[]).map(
      (r) => r.date,
    ),
  ).toEqual(["2026-08-09", "2026-08-10"]);
  s.close();
});

// --- the pipeline / plan family --------------------------------------------

test("pipelineLedgerInput's campaign-skill tag join is Claude-only", () => {
  const s = fixture();
  // The join is reached only through the SESSION LIST, which comes from
  // `pipeline_merge_event` — so an opencode session with no merge event can
  // never exercise it, scoped or not. Seed one merge event for the opencode
  // session plus a CAMPAIGN_SKILL tag on one of its rows: unscoped, the join
  // reports that session as a campaign.
  s.upsertPipelineEvent({
    host: "mini",
    sessionId: OPENCODE_SESSION,
    uuid: "u-oc-merge",
    toolUseId: "tu-merge",
    seq: 0,
    timestamp: "2026-08-10T12:00:00.000Z",
    project: OPENCODE_PROJECT,
    kind: "merge-cmd",
    prNumber: 1,
    repo: "example/repo",
    quote: "gh pr merge 1",
    markersVersion: 1,
  });
  s.db
    .query("INSERT INTO message_tags (message_id, request_id, kind, name) VALUES (?, '', 'skill', ?)")
    .run("oc-old", CAMPAIGN_SKILL);

  const input = s.pipelineLedgerInput("2026-08-01T00:00:00.000Z");
  expect(input.merges.map((m) => m.sessionId)).toEqual([OPENCODE_SESSION]);
  expect([...input.campaignSessions]).toEqual([]);
  s.close();
});

test("the pipeline, campaign and plan methods are Claude-only", () => {
  const s = fixture();
  expect(s.planSessionAggregates([OPENCODE_SESSION]).size).toBe(0);
  expect(s.planSessionAggregates([CLAUDE_SESSION]).size).toBe(1);
  expect(s.campaignUsage([OPENCODE_SESSION]).size).toBe(0);
  expect(s.planDispatches([OPENCODE_SESSION])).toEqual([]);
  expect(s.planDispatchSpend([OPENCODE_SESSION])).toEqual([]);
  s.close();
});

test("campaignUsage's SECOND query and the implementer probe are Claude-only too", () => {
  const s = fixture();

  // Neither predicate is reachable from the fixture as it stands, which is why
  // this test extends it rather than asserting on `fixture()` alone (and extends
  // it HERE, not in `fixture()`: every other test in this file counts its rows).
  //
  //   * `campaignUsage` keys its result map off its FIRST query only — the
  //     dispatch census is folded in under keys that query already produced. So
  //     `campaignUsage([OPENCODE_SESSION]).size === 0` above passes with the
  //     census query's predicate deleted. To reach it, the CLAUDE session needs
  //     a subagent (so the census has a key at all) and an opencode subagent of
  //     the SAME resolved type in the SAME session (so an unscoped census
  //     inflates that key's count).
  //   * `sessionsWithImplementerDispatch` matches on the RESOLVED agent type, so
  //     an opencode row with no implementer-typed link can never match, scoped
  //     or not.
  s.upsert(
    claudeRow({
      messageId: "claude-agent",
      timestamp: "2026-08-10T10:15:00.000Z",
      agentId: "ca1",
      sourceFile: "/srv/example/transcripts/claude/agent-ca1.jsonl",
    }),
  );
  s.upsertLink({ toolUseId: "tu-ca1", agentId: "ca1", agentType: IMPLEMENTER });
  rawInsert(s, {
    messageId: "oc-in-claude-session",
    timestamp: "2026-08-10T10:20:00.000Z",
    localDate: "2026-08-10",
    model: OPENCODE_MODEL,
    provider: "opencode",
    host: "mini",
    project: CLAUDE_PROJECT,
    sessionId: CLAUDE_SESSION,
    sourceFile:
      "/srv/example/transcripts/opencode/subagents/agent-oc2.jsonl",
    input: 11,
    output: 7,
    agentId: "oc2",
  });
  s.upsertLink({ toolUseId: "tu-oc2", agentId: "oc2", agentType: IMPLEMENTER });
  s.upsertLink({ toolUseId: "tu-oc1", agentId: "oc1", agentType: IMPLEMENTER });

  const claude = s.campaignUsage([CLAUDE_SESSION]).get(CLAUDE_SESSION)!;
  // Query 1: two main rows plus the one Claude subagent, and NOT the opencode
  // row now sitting in the same session.
  expect(claude.totals.messages).toBe(3);
  // Query 2: ONE dispatch under that type. Unscoped it is two — the opencode
  // subagent resolves to the same type in the same session.
  expect(claude.census.map((c) => c.agentType)).toEqual([IMPLEMENTER]);
  expect(claude.census[0]!.dispatches).toBe(1);

  // The probe: only the Claude session dispatched an implementer, though BOTH
  // sessions now hold an implementer-typed subagent row.
  expect([...s.sessionsWithImplementerDispatch([OPENCODE_SESSION, CLAUDE_SESSION])]).toEqual(
    [CLAUDE_SESSION],
  );
  s.close();
});

// --- the index the provider predicate must not un-cover ---------------------

/**
 * The `EXPLAIN QUERY PLAN` detail lines for `sql`, joined into one string.
 *
 * This is the only kind of assertion that can see the regression migration 9
 * repairs: adding `provider` to a WHERE clause changes NO result, so every
 * output-comparing test in this file passes whether the index covers the query
 * or SQLite falls back to fetching the row. What changed was the plan, and the
 * cost that rides on it.
 */
function planFor(store: SqliteStore, sql: string, params: unknown[] = []): string {
  return (
    store.db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as Array<{
      detail: string;
    }>
  )
    .map((r) => r.detail)
    .join(" | ");
}

/** The `CREATE INDEX` text SQLite stored for the two hot indexes, by name. */
function hotIndexDefs(store: SqliteStore): Record<string, string> {
  const rows = store.db
    .query(
      `SELECT name, sql FROM sqlite_master WHERE type = 'index'
         AND name IN ('idx_messages_timestamp', 'idx_messages_host_timestamp')`,
    )
    .all() as Array<{ name: string; sql: string }>;
  return Object.fromEntries(rows.map((r) => [r.name, r.sql]));
}

test("migration 9 re-covers them on a DB carrying the two-column indexes", () => {
  const path = join(dir, "old-indexes.db");
  const seed = new SqliteStore(path, { host: "mini" });
  seed.upsert(claudeRow());
  seed.close();

  // Put the database back into the pre-migration-9 state: the two-column index
  // definitions, stamped at 8. `CREATE INDEX IF NOT EXISTS` in SCHEMA is a no-op
  // against an index that already exists under that name whatever its columns
  // are, which is exactly why the migration has to exist. The 8 is a literal
  // because "predates migration 9" is a fixed fact, not a function of how many
  // migrations this code has today.
  const raw = new Database(path);
  raw.exec(`
    DROP INDEX IF EXISTS idx_messages_timestamp;
    DROP INDEX IF EXISTS idx_messages_host_timestamp;
    CREATE INDEX idx_messages_timestamp ON messages(timestamp);
    CREATE INDEX idx_messages_host_timestamp ON messages(host, timestamp);
    PRAGMA user_version = 8;
  `);
  raw.close();

  const s = new SqliteStore(path, { host: "mini", knownHosts: ["mini", "macpro"] });
  expect(
    (s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
  ).toBe(SqliteStore.latestVersion());
  expect(planFor(s, LAST_MESSAGE_BY_HOST_SQL)).toContain(
    "COVERING INDEX idx_messages_host_timestamp",
  );
  expect(planFor(s, MESSAGE_COUNT_BETWEEN_SQL, ["claude", WIDE.from, WIDE.to])).toContain(
    "COVERING INDEX idx_messages_timestamp",
  );

  // The COLUMN LISTS, on the migrated database and on a fresh one, against the
  // same literal — which is how "fresh and migrated agree" is pinned here.
  // Comparing the two stores' `sqlite_master` rows to EACH OTHER would not be:
  // a fresh database opens at user_version 0, so migration 9 runs on it too and
  // both sides get whatever text the migration wrote, identical by construction
  // and unable to fail. (Note SQLite strips `IF NOT EXISTS` from what it stores,
  // so this text is the normalized definition, not the source spelling.)
  const fresh = fixture();
  for (const store of [s, fresh]) {
    const defs = hotIndexDefs(store);
    expect(defs["idx_messages_host_timestamp"]).toContain("(host, timestamp, corpus)");
    expect(defs["idx_messages_timestamp"]).toContain("(timestamp, corpus, provider)");
  }
  fresh.close();
  s.close();
});

// --- the deliberately open reads --------------------------------------------

test("count() and hostHistogram() see every provider", () => {
  const s = fixture();
  expect(s.count()).toBe(6);
  expect(s.hostHistogram()).toEqual([{ host: "mini", messages: 6 }]);
  s.close();
});
