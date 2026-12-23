/**
 * Round-20 P4, rebuilt: merge rows. `merge_confirm.merged_at` (migration 21)
 * as GitHub's `mergedAt` wherever it can be had (E10 corrected), a window with
 * two ends where a confirmed row sits in its merge's window, E11 against the
 * row's earliest block. The cross-session fold is out (claude-usage #327). One
 * `describe` per finding of the review that closed the first build (claude-
 * usage #324): each is red against that build's code where the finding
 * applies. Fixtures are the real rows' shapes (laptop `usage.db`,
 * 2026-12-01), renamed.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backfillMergedAt, parseCatFileBatch } from "../scripts/backfill-merged-at";
import { MergeConfirmRefresher, confirmationsFrom, parseGitLog } from "../src/merge-confirm";
import {
  buildPipelineLedger,
  parsePipelineUntil,
  type LedgerConfirm,
  type LedgerEvent,
  type LedgerInput,
} from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";
import { realTool } from "./capture-env.ts";

const day = (d: number, hh = 12, mm = 0, ss = 0) => new Date(Date.UTC(2026, 10, d, hh, mm, ss)).toISOString();

let n = 0;
function ev(kind: string, at: string, over: Partial<LedgerEvent> = {}): LedgerEvent {
  n++;
  return {
    host: "macpro",
    sessionId: "s1",
    uuid: `u${n}`,
    toolUseId: `tu${n}`,
    seq: 0,
    timestamp: at,
    project: "/acme/skatt",
    kind,
    prNumber: null,
    repo: "/acme/skatt",
    quote: `${kind} ${n}`,
    ...over,
  };
}
const confirm = (pr: number, subject: string, mergedAt: string | null, over: Partial<LedgerConfirm> = {}): LedgerConfirm => ({
  project: "/acme/skatt",
  prNumber: pr,
  sha: `sha${pr}`,
  subject,
  confirmedAt: day(28),
  mergedAt,
  ...over,
});
const ledger = (over: Partial<LedgerInput>) =>
  buildPipelineLedger({ merges: [], gates: [], reviewTyped: [], reviews: [], confirms: [], campaignSessions: new Set(), ...over });

/** A store in a scratch directory, and its events written the way ingest writes them. */
function scratchStore() {
  const dir = mkdtempSync(join(tmpdir(), "p4b-"));
  const s = new SqliteStore(join(dir, "u.db"));
  let k = 0;
  const put = (kind: string, sessionId: string, timestamp: string, over: Record<string, unknown> = {}) => {
    k++;
    s.upsertPipelineEvent({
      host: "macpro",
      provider: "claude",
      sessionId,
      uuid: `e${k}`,
      toolUseId: `t${k}`,
      seq: 0,
      timestamp,
      project: "/acme/skatt",
      kind: kind as never,
      prNumber: null,
      repo: "/acme/skatt",
      quote: `${kind} ${k}`,
      markersVersion: PIPELINE_MARKERS_VERSION,
      ...over,
    });
    return `t${k}`;
  };
  return { s, put, done: () => (s.close(), rmSync(dir, { recursive: true, force: true })) };
}
const win = (s: SqliteStore, since: string, until?: string, opts: Record<string, unknown> = {}) =>
  buildPipelineLedger(s.pipelineLedgerInput(since, { ...opts, ...(until ? { untilIso: until } : {}) }));

describe("migration 21 and the merge_confirm upsert", () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "p4b-store-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("migration 21 adds merged_at and merged_at_approx to a database at 20, and is the last entry", () => {
    const path = join(dir, "u.db");
    new SqliteStore(path).close();
    const raw = new Database(path);
    raw.exec("ALTER TABLE merge_confirm DROP COLUMN merged_at");
    raw.exec("ALTER TABLE merge_confirm DROP COLUMN merged_at_approx");
    raw.exec("PRAGMA user_version = 20");
    raw.close();
    new SqliteStore(path).close();
    const db = new Database(path);
    const cols = (db.query("PRAGMA table_info(merge_confirm)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["merged_at", "merged_at_approx"]));
    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(21);
    db.close();
    expect(SqliteStore.migrationNames()[20]).toBe("merge-confirm-merged-at");
    expect(SqliteStore.latestVersion()).toBe(21);
  });
});

/**
 * FINDING 1 (slice-changing): GitHub's `mergedAt`, never the committer date,
 * wherever it can be had. meadow-api #3625: committer date 1138 s before gh.
 */
describe("finding 1: GitHub's mergedAt over the committer date (merge-queue repos)", () => {
  const GH_3625 = "2026-11-17T09:38:06Z";
  const COMMITTED_3625 = "2026-11-17T09:19:08Z"; // 1138 s earlier, as measured

  test("a git confirmation's committer date is stored as approximate; GitHub's time replaces it; a git re-read never re-dates it", () => {
    const [c] = confirmationsFrom("/acme/api", parseGitLog(`abc\x1f2026-11-17T10:19:08+01:00\x1fShip it (#3625)\x1e`), day(28));
    expect(c).toMatchObject({ mergedAt: "2026-11-17T09:19:08.000Z", mergedAtApprox: true });
    const { s, done } = scratchStore();
    try {
      const row = () => s.db.query("SELECT merged_at AS m, merged_at_approx AS a, confirmed_at AS c FROM merge_confirm").get() as any;
      expect(s.upsertMergeConfirm(c!)).toBe(true);
      expect(row()).toMatchObject({ m: "2026-11-17T09:19:08.000Z", a: 1 });
      expect(s.setMergedAt({ project: "/acme/api", prNumber: 3625, sha: "abc", mergedAt: "2026-11-17T09:38:06.000Z" })).toBe(true);
      expect(row()).toMatchObject({ m: "2026-11-17T09:38:06.000Z", a: 0 });
      // The next refresh reads the same commit again: GitHub's time stays.
      expect(s.upsertMergeConfirm({ ...c!, confirmedAt: day(29) })).toBe(false);
      expect(row()).toMatchObject({ m: "2026-11-17T09:38:06.000Z", a: 0, c: day(28) });
      // ...and a scrape with no time never blanks it.
      s.upsertMergeConfirm({ ...c!, mergedAt: null, mergedAtApprox: undefined, confirmedAt: day(29) });
      expect(row()).toMatchObject({ m: "2026-11-17T09:38:06.000Z", a: 0 });
    } finally {
      done();
    }
  });

  test("finding f: a re-read with ANOTHER sha never replaces GitHub's time with a committer date or NULL", () => {
    const { s, done } = scratchStore();
    try {
      const row = () => s.db.query("SELECT sha, merged_at AS m, merged_at_approx AS a FROM merge_confirm").get() as any;
      s.upsertMergeConfirm({ project: "/acme/console", prNumber: 9, sha: "gh1", subject: "X (#9)", confirmedAt: day(20), source: "gh", mergedAt: "2026-11-17T09:38:06.000Z" });
      // meadow-console's rewritten history: git names another sha, with its committer date.
      s.upsertMergeConfirm({ project: "/acme/console", prNumber: 9, sha: "git2", subject: "X (#9)", confirmedAt: day(21), source: "git", mergedAt: "2026-11-17T09:19:08.000Z", mergedAtApprox: true });
      expect(row()).toEqual({ sha: "git2", m: "2026-11-17T09:38:06.000Z", a: 0 });
      // ...and a re-read with a third sha and no time at all.
      s.upsertMergeConfirm({ project: "/acme/console", prNumber: 9, sha: "git3", subject: "X (#9)", confirmedAt: day(22), source: "git", mergedAt: null });
      expect(row()).toEqual({ sha: "git3", m: "2026-11-17T09:38:06.000Z", a: 0 });
      // Another sha still replaces a committer date with its own.
      s.upsertMergeConfirm({ project: "/acme/console", prNumber: 10, sha: "a", subject: "Y (#10)", confirmedAt: day(20), source: "git", mergedAt: day(17, 9), mergedAtApprox: true });
      s.upsertMergeConfirm({ project: "/acme/console", prNumber: 10, sha: "b", subject: "Y (#10)", confirmedAt: day(21), source: "git", mergedAt: day(17, 10), mergedAtApprox: true });
      expect(s.db.query("SELECT merged_at AS m FROM merge_confirm WHERE pr_number = 10").get()).toEqual({ m: day(17, 10) });
    } finally {
      done();
    }
  });

  test("the refresh's dating half asks gh for an approximate row and stores its mergedAt", async () => {
    const { s, put, done } = scratchStore();
    try {
      put("squash-composed", "s", day(16), { prNumber: 3625, quote: "Ship it (#3625)" });
      s.upsertMergeConfirm({ project: "/acme/api", prNumber: 3625, sha: "abc", subject: "Ship it (#3625)", confirmedAt: day(17), mergedAt: "2026-11-17T09:19:08.000Z", mergedAtApprox: true });
      const undated = s.undatedMergeConfirms(day(1));
      expect(undated).toEqual([{ project: "/acme/api", prNumber: 3625, sha: "abc", approxAt: "2026-11-17T09:19:08.000Z", confirmedAt: day(17) }]);
      const report = await new MergeConfirmRefresher(0).refresh({
        sink: s,
        repos: [],
        repoPaths: {},
        repoUrls: { "/acme/api": "example-org/meadow-api" },
        sinceIso: day(1),
        undated,
        runGh: async () => ({ ok: true, out: JSON.stringify({ state: "MERGED", mergedAt: GH_3625, mergeCommit: { oid: "abc" }, title: "Ship it", headRefName: "h" }) }),
      } as never);
      expect(report.dated).toEqual({ asked: 1, dated: 1 });
      expect(s.db.query("SELECT merged_at AS m, merged_at_approx AS a FROM merge_confirm").get()).toEqual({ m: "2026-11-17T09:38:06.000Z", a: 0 });
    } finally {
      done();
    }
  });

  /**
   * FINDING b (review of #326): the dating half ran first on the shared
   * budget, so undatable rows starved the head half and were re-asked hourly.
   */
  describe("finding b: the dating half never starves the head half, holds an undatable row, stops on a rate limit", () => {
    const undatable = Array.from({ length: 30 }, (_, i) => ({ project: "/mimir", prNumber: 900 + i, sha: `m${i}`, approxAt: day(20) }));
    const base = (sink: any, runGh: any, over: Record<string, unknown> = {}) => ({
      sink,
      repos: [],
      repoPaths: {},
      repoUrls: { "/mimir": "RuneLind/mimir", "/m": "RuneLind/muninn" },
      sinceIso: day(1),
      undated: undatable,
      merged: [{ repo: "/m", prNumber: 77 }],
      knownHeads: [],
      ghOwners: ["RuneLind"],
      runGh,
      ...over,
    });
    const answers = (rateLimitDating = false) => {
      const calls: string[] = [];
      const runGh = async (slug: string, pr: number) => {
        calls.push(`${slug}#${pr}`);
        if (slug === "RuneLind/muninn") {
          return { ok: true, out: JSON.stringify({ state: "MERGED", mergedAt: day(21), mergeCommit: { oid: "x" }, headRefName: "feat" }) };
        }
        if (rateLimitDating) return { ok: false, out: "", error: "API rate limit exceeded for user" };
        return { ok: false, out: "", error: "GraphQL: Could not resolve to a PullRequest with the number of 900. (repository.pullRequest)" };
      };
      return { calls, runGh };
    };
    const sink = () => {
      const heads: unknown[] = [];
      return { heads, upsertMergeConfirm: () => true, upsertPrHeadRef: (h: unknown) => (heads.push(h), true), setMergedAt: () => true };
    };

    test("30 undatable rows and one merged head ask: the head is asked and recorded", async () => {
      const { calls, runGh } = answers();
      const k = sink();
      const report = await new MergeConfirmRefresher(0).refresh(base(k, runGh) as never, true);
      expect(report.heads).toMatchObject({ asked: 1, recorded: 1, deferred: 0 });
      expect(k.heads).toHaveLength(1);
      expect(report.dated).toMatchObject({ asked: 5, dated: 0, deferred: 25 });
      expect(calls[0]).toBe("RuneLind/muninn#77");
    });

    test("an answer that cannot date the row holds it for days, not an hour", async () => {
      const { calls, runGh } = answers();
      const r = new MergeConfirmRefresher(0);
      const t0 = Date.parse(day(25));
      const at = (ms: number) => ({ now: () => ms, knownHeads: [{ repo: "RuneLind/muninn", prNumber: 77 }] });
      // Six refreshes ask every undatable row once (5 a refresh)...
      for (let i = 0; i < 6; i++) await r.refresh(base(sink(), runGh, at(t0 + i * 60_000)) as never, true);
      expect(new Set(calls).size).toBe(30);
      const asked = calls.length;
      // ...and two hours later none is asked again.
      const later = await r.refresh(base(sink(), runGh, at(t0 + 2 * 3_600_000)) as never, true);
      expect(calls.length).toBe(asked);
      expect(later.dated).toBeUndefined();
      // A MERGED answer gh's sha and time refuse (`ghDateTakes`) is held the same way.
      const merged = async () => ({ ok: true, out: JSON.stringify({ state: "MERGED", mergedAt: day(1), mergeCommit: { oid: "other" } }) });
      const r2 = new MergeConfirmRefresher(0);
      const one = { undated: [undatable[0]!], merged: [], runGh: merged };
      expect((await r2.refresh(base(sink(), merged, { ...one, now: () => t0 }) as never, true)).dated).toMatchObject({ asked: 1, dated: 0 });
      expect((await r2.refresh(base(sink(), merged, { ...one, now: () => t0 + 3 * 3_600_000 }) as never, true)).dated).toBeUndefined();
    });

    test("a rate limit stops the dating half at its first answer", async () => {
      const { calls, runGh } = answers(true);
      const report = await new MergeConfirmRefresher(0).refresh(base(sink(), runGh) as never, true);
      expect(report.dated).toMatchObject({ asked: 1, dated: 0, deferred: 29, stopped: "rate-limit" });
      expect(calls.filter((c) => c.startsWith("RuneLind/mimir"))).toHaveLength(1);
    });
  });

  /** FINDING e (review of #326): an owner a pushed export covers is dated from the export. */
  test("finding e: a slug the pushed export lists is dated from the export's mergedAt, with no gh call", async () => {
    const { s, put, done } = scratchStore();
    try {
      put("squash-composed", "s", day(16), { prNumber: 3625, quote: "Ship it (#3625)" });
      s.upsertMergeConfirm({ project: "/acme/api", prNumber: 3625, sha: "abc", subject: "Ship it (#3625)", confirmedAt: day(17), mergedAt: "2026-11-17T09:19:08.000Z", mergedAtApprox: true });
      const prs = new Map([[3625, { sha: "abc", subject: "Ship it (#3625)", mergedAt: GH_3625 }]]);
      const remoteExports = {
        bySlug: new Map([["example-org/meadow-api", { host: "laptop", generatedAt: day(30), listedAt: day(30), prs }]]),
        exports: [{ host: "laptop", generatedAt: day(30), owners: ["example-org"] }],
        errors: [],
      };
      let ghCalls = 0;
      const report = await new MergeConfirmRefresher(0).refresh({
        sink: s,
        repos: [],
        repoPaths: {},
        repoUrls: { "/acme/api": "example-org/meadow-api" },
        sinceIso: day(1),
        undated: s.undatedMergeConfirms(day(1)),
        remoteExports,
        now: () => Date.parse(day(30)),
        runGh: async () => (ghCalls++, { ok: false, out: "", error: "should not be asked" }),
      } as never, true);
      expect(ghCalls).toBe(0);
      expect(report.dated).toMatchObject({ asked: 0, dated: 1 });
      expect(s.db.query("SELECT merged_at AS m, merged_at_approx AS a FROM merge_confirm").get()).toEqual({ m: "2026-11-17T09:38:06.000Z", a: 0 });
    } finally {
      done();
    }
  });

  describe("scripts/backfill-merged-at.ts, through fake gh and real git on PATH", () => {
    let dir: string;
    let repo: string;
    let bin: string;
    let path0: string | undefined;
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-C", repo, ...args], {
        env: { ...process.env, GIT_AUTHOR_DATE: "2026-11-17T09:19:08Z", GIT_COMMITTER_DATE: "2026-11-17T09:19:08Z", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
      });
    const fakeGh = (answers: Record<string, { mergedAt: string; oid: string }>) => {
      // Answers both the first build's `gh pr view` and this build's batched
      // `gh api graphql`, from one table: `slug#N` → GitHub's merge.
      writeFileSync(
        join(bin, "gh"),
        `#!${process.execPath}
const a = process.argv.slice(2); const data = ${JSON.stringify(answers)};
if (a[0] === "pr" && a[1] === "view") {
  const d = data[a[a.indexOf("-R") + 1] + "#" + a[2]];
  if (!d) process.exit(1);
  console.log(JSON.stringify({ state: "MERGED", mergedAt: d.mergedAt, mergeCommit: { oid: d.oid } }));
} else if (a[0] === "api" && a[1] === "graphql") {
  const q = a[a.indexOf("-f") + 1].slice(6);
  const slug = /owner: "([^"]+)"/.exec(q)[1] + "/" + /name: "([^"]+)"/.exec(q)[1];
  const repository = {};
  for (const m of q.matchAll(/p(\\d+): pullRequest/g)) {
    const d = data[slug + "#" + m[1]];
    repository["p" + m[1]] = d ? { mergedAt: d.mergedAt, mergeCommit: { oid: d.oid } } : null;
  }
  console.log(JSON.stringify({ data: { repository } }));
} else process.exit(2);
`,
      );
      chmodSync(join(bin, "gh"), 0o755);
    };
    let sha = "";
    let dbPath = "";
    const cfg = () => ({ repoPaths: { "example-org/meadow-api": repo }, repoUrls: { [repo]: "example-org/meadow-api" } }) as never;
    const insert = (pr: number, rowSha: string, source: string | null) => {
      const db = new Database(dbPath);
      db.query(
        `INSERT INTO merge_confirm (project, pr_number, sha, subject, confirmed_at, source) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(repo, pr, rowSha, `Ship it (#${pr})`, day(28), source);
      db.query(
        `INSERT INTO pipeline_event (host, session_id, uuid, tool_use_id, seq, timestamp, project, kind, pr_number, repo, quote, markers_version)
         VALUES ('h', 's', ?, ?, 0, ?, ?, 'squash-composed', ?, ?, 'q', 39)`,
      ).run(`u${pr}`, `t${pr}`, day(16), repo, pr, repo);
      db.close();
    };
    const merged = () => {
      const db = new Database(dbPath);
      const rows = db.query("SELECT pr_number AS pr, merged_at AS m, merged_at_approx AS a FROM merge_confirm ORDER BY pr_number").all();
      db.close();
      return rows;
    };
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "p4b-bf-"));
      repo = join(dir, "meadow-api");
      bin = join(dir, "bin");
      mkdirSync(repo);
      mkdirSync(bin);
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "Ship it (#3625)");
      sha = new TextDecoder().decode(git("rev-parse", "HEAD").stdout).trim();
      symlinkSync(realTool("git")!, join(bin, "git"));
      dbPath = join(dir, "u.db");
      new SqliteStore(dbPath).close();
      path0 = process.env.PATH;
      process.env.PATH = bin;
    });
    afterEach(() => {
      process.env.PATH = path0;
      rmSync(dir, { recursive: true, force: true });
    });

    test("parity on a merge-queue repo: a git row takes GitHub's mergedAt, not the committer date 1138 s earlier (#3625)", async () => {
      fakeGh({ "example-org/meadow-api#3625": { mergedAt: GH_3625, oid: sha } });
      insert(3625, sha, null);
      await backfillMergedAt(new Database(dbPath), cfg(), { dryRun: false, gh: true });
      expect(merged()).toEqual([{ pr: 3625, m: "2026-11-17T09:38:06.000Z", a: 0 }]);
      expect(Date.parse(GH_3625) - Date.parse(COMMITTED_3625)).toBe(1138_000);
    });

  });
});

/**
 * FINDING 13: a missing `gh` skips that path per row and the rest is written;
 * the message names `--no-gh`.
 */
describe("finding 13: the backfill survives a missing gh", () => {
  test("git dates what it can, the gh-only row stays undated, the run resolves and says --no-gh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p4b-bf13-"));
    const repo = join(dir, "meadow-api");
    const bin = join(dir, "bin");
    mkdirSync(repo);
    mkdirSync(bin);
    const env = { ...process.env, GIT_COMMITTER_DATE: "2026-11-17T09:19:08Z", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
    Bun.spawnSync(["git", "-C", repo, "init", "-q"], { env });
    Bun.spawnSync(["git", "-C", repo, "commit", "-q", "--allow-empty", "-m", "Ship it (#3625)"], { env });
    const sha = new TextDecoder().decode(Bun.spawnSync(["git", "-C", repo, "rev-parse", "HEAD"]).stdout).trim();
    symlinkSync(realTool("git")!, join(bin, "git"));
    const dbPath = join(dir, "u.db");
    new SqliteStore(dbPath).close();
    const db = new Database(dbPath);
    const ins = db.query(`INSERT INTO merge_confirm (project, pr_number, sha, subject, confirmed_at, source) VALUES (?, ?, ?, ?, ?, NULL)`);
    ins.run(repo, 3625, sha, "Ship it (#3625)", day(28));
    // A sha no checkout holds: only gh could date it.
    ins.run(repo, 3626, "f".repeat(40), "Ship it (#3626)", day(28));
    // GitHub's own row: git could date its sha, and must not (finding 1).
    db.query(`INSERT INTO merge_confirm (project, pr_number, sha, subject, confirmed_at, source) VALUES (?, ?, ?, ?, ?, 'gh')`).run(
      repo,
      3627,
      sha,
      "Ship it (#3627)",
      day(28),
    );
    for (const pr of [3625, 3626, 3627]) {
      db.query(
        `INSERT INTO pipeline_event (host, session_id, uuid, tool_use_id, seq, timestamp, project, kind, pr_number, repo, quote, markers_version)
         VALUES ('h', 's', ?, ?, 0, ?, ?, 'squash-composed', ?, ?, 'q', 39)`,
      ).run(`u${pr}`, `t${pr}`, day(16), repo, pr, repo);
    }
    const path0 = process.env.PATH;
    process.env.PATH = bin;
    try {
      const r = await backfillMergedAt(db, { repoPaths: { "example-org/meadow-api": repo }, repoUrls: { [repo]: "example-org/meadow-api" } } as never, {
        dryRun: false,
        gh: true,
      });
      expect(r.skipped.join("\n")).toContain("--no-gh");
      expect(db.query("SELECT pr_number AS pr, merged_at AS m, merged_at_approx AS a FROM merge_confirm ORDER BY pr_number").all()).toEqual([
        { pr: 3625, m: "2026-11-17T09:19:08.000Z", a: 1 },
        { pr: 3626, m: null, a: null },
        { pr: 3627, m: null, a: null },
      ]);
    } finally {
      process.env.PATH = path0;
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** A scratch DB with two repos' checkouts, rows inserted raw, and an injected process runner. */
  const backfillScene = () => {
    const dir = mkdtempSync(join(tmpdir(), "p4c-bf-"));
    const a = join(dir, "a");
    const b = join(dir, "b");
    mkdirSync(a);
    mkdirSync(b);
    const dbPath = join(dir, "u.db");
    new SqliteStore(dbPath).close();
    const db = new Database(dbPath);
    const row = (project: string, pr: number, sha: string, mergedAt: string | null, approx: number | null) => {
      db.query(
        `INSERT INTO merge_confirm (project, pr_number, sha, subject, confirmed_at, source, merged_at, merged_at_approx) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      ).run(project, pr, sha, `S (#${pr})`, day(28), mergedAt, approx);
      db.query(
        `INSERT INTO pipeline_event (host, session_id, uuid, tool_use_id, seq, timestamp, project, kind, pr_number, repo, quote, markers_version)
         VALUES ('h', 's', ?, ?, 0, ?, ?, 'squash-composed', ?, ?, 'q', 39)`,
      ).run(`u${project}${pr}`, `t${project}${pr}`, day(16), project, pr, project);
    };
    const rows = () => db.query("SELECT project, pr_number AS pr, merged_at AS m, merged_at_approx AS a FROM merge_confirm ORDER BY project, pr_number").all() as any[];
    const cfg = { repoPaths: {}, repoUrls: { [a]: "o/a", [b]: "o/b" } } as never;
    return { dir, a, b, db, row, rows, cfg, done: () => (db.close(), rmSync(dir, { recursive: true, force: true })) };
  };
  /** `git cat-file --batch` answering every sha with one committer instant. */
  const catFile = (stdin: string, unix: number) => {
    const parts = stdin.trim().split("\n").map((sha) => {
      const body = `tree t\ncommitter A <a@b> ${unix} +0000\n\nS\n`;
      return `${sha} commit ${new TextEncoder().encode(body).length}\n${body}\n`;
    });
    return new TextEncoder().encode(parts.join(""));
  };

  test("finding g: a stored head ask's mergedAt, which names no sha, dates a row only when it corroborates the committer date", async () => {
    const sc = backfillScene();
    try {
      sc.row(sc.a, 1, "x1", day(17, 9, 19), 1); // head 19 min later: corroborates
      sc.row(sc.a, 2, "x2", day(17, 9, 19), 1); // head three days later: another PR's merge
      sc.row(sc.a, 3, "x3", null, null); // no time at all: needs the sha, which a head ask lacks
      const ins = sc.db.query(`INSERT INTO pr_head_ref (slug, pr_number, head_ref, merged_at, recorded_at) VALUES ('o/a', ?, 'h', ?, ?)`);
      ins.run(1, day(17, 9, 38), day(28));
      ins.run(2, day(20, 9, 38), day(28));
      ins.run(3, day(17, 9, 38), day(28));
      const run = async () => ({ ok: false as const, error: "not here", missing: true });
      await backfillMergedAt(sc.db, sc.cfg, { dryRun: false, gh: false, run });
      expect(sc.rows().map((r) => [r.pr, r.m, r.a])).toEqual([
        [1, day(17, 9, 38), 0],
        [2, day(17, 9, 19), 1],
        [3, null, null],
      ]);
    } finally {
      sc.done();
    }
  });

  test("finding b (backfill): a rate limit stops the gh path at once, and the git dates are still written", async () => {
    const sc = backfillScene();
    try {
      sc.row(sc.a, 1, "y1", null, null);
      sc.row(sc.b, 2, "y2", day(17, 9, 19), 1);
      const ghCalls: string[] = [];
      const run = async (argv: string[], stdin?: string) => {
        if (argv[0] === "git") return { ok: true as const, out: catFile(stdin ?? "", Date.parse(day(17, 8)) / 1000) };
        ghCalls.push(argv.join(" "));
        return { ok: false as const, error: "gh: API rate limit exceeded for user ID 1." };
      };
      const r = await backfillMergedAt(sc.db, sc.cfg, { dryRun: false, gh: true, run });
      expect(ghCalls).toHaveLength(1);
      expect(r.skipped.join("\n")).toContain("rate-limit");
      expect(sc.rows().map((x) => [x.pr, x.m, x.a])).toEqual([
        [1, day(17, 8), 1],
        [2, day(17, 9, 19), 1],
      ]);
    } finally {
      sc.done();
    }
  });

  test("parseCatFileBatch reads committer instants, skips missing objects, and counts bytes", () => {
    const body = "tree t\ncommitter A <a@b> 1763371148 +0100\n\nÆ (#1)\n";
    const bytes = new TextEncoder().encode(body);
    const out = new TextEncoder().encode(`aaa commit ${bytes.length}\n${body}\nbbb missing\n`);
    expect(parseCatFileBatch(out)).toEqual(new Map([["aaa", "2025-11-17T09:19:08.000Z"]]));
  });
});

/** FINDING 2: a re-windowed row keeps its rebuild flag, in exactly one window. */
describe("finding 2: a row moved to its merge's window keeps rebuild-check-missing", () => {
  test("a campaign compose on the 16th with a fix round on the 15th, merged on the 21st: flagged in the merge's window, nowhere else", () => {
    const { s, put, done } = scratchStore();
    try {
      put("gate-verify", "s1", day(15), { quote: "verify pass (P1 fix round 1): 1 finding, 0 defects (0 injected) — red→green 1/1 — ok" });
      const tu = put("squash-composed", "s1", day(16), { prNumber: 40, quote: "Ship it (#40)" });
      put("gate-campaign", "s1", day(16), { toolUseId: tu, prNumber: 1, quote: "campaign gate PR 1/3: reviewed by code-reviewer" });
      s.upsertMergeConfirm({ project: "/acme/skatt", prNumber: 40, sha: "s40", subject: "Ship it (#40)", confirmedAt: day(28), mergedAt: day(21) });
      const flag = (l: ReturnType<typeof win>) => l.silences.filter((f) => f.kind === "rebuild-check-missing").map((f) => f.target);
      const open = win(s, day(1));
      expect(open.merges.map((m) => [m.prNumber, m.rebuildCheckMissing])).toEqual([[40, true]]);
      const merge = win(s, day(18), day(30));
      expect(merge.merges.map((m) => [m.prNumber, m.rebuildCheckMissing])).toEqual([[40, true]]);
      expect(flag(merge)).toEqual(["#40"]);
      const compose = win(s, day(14), day(18));
      expect(compose.merges).toEqual([]);
      expect(flag(compose)).toEqual([]);
    } finally {
      done();
    }
  });
});

/** FINDING 3: a session whose row is confirmed under another key is loaded in the merge's window. */
describe("finding 3: the merge's window loads every session holding its row", () => {
  test("an E5 cwd-keyed opencode compose, confirmed under the landed repo by the export (skattehendelser #125's shape)", () => {
    const { s, put, done } = scratchStore();
    try {
      const S = "8197 Legg til X (#125)";
      put("squash-composed", "ses_x", day(16, 23), { prNumber: 125, project: "/acme/api-claude", repo: "/acme/api-claude", quote: S, provider: "opencode" });
      s.upsertMergeConfirm({ project: "/acme/skatt", prNumber: 125, sha: "s125", subject: S, confirmedAt: day(18), source: "remote-gh", mergedAt: day(17, 10) });
      const exportedMerges = [{ slug: "example-org/skatt", prNumber: 125, mergedAt: "2026-11-17T10:00:00Z", sha: "s125", subject: S, host: "mini", listedAt: day(18) }];
      const repoPaths = { "example-org/skatt": "/acme/skatt", "example-org/api": "/acme/api" };
      const late = win(s, day(17, 5), day(30), { repoPaths, exportedMerges });
      expect(late.merges.map((m) => [m.sessionId, m.state])).toEqual([["ses_x", "merged"]]);
      expect(win(s, day(10), day(17, 5), { repoPaths, exportedMerges }).merges).toEqual([]);
    } finally {
      done();
    }
  });

  test("a numberless enqueue the export resolves by node id, merged the next day", () => {
    const { s, put, done } = scratchStore();
    try {
      put("merge-cmd", "ses_q", day(16, 22), { quote: 'gh api graphql -f query=\'mutation { enqueuePullRequest(input: {pullRequestId: "PR_kwDOabcdef12"}) }\'' });
      const exportedMerges = [{ slug: "example-org/skatt", prNumber: 77, mergedAt: day(17, 10), sha: "s77", subject: "Do Y (#77)", host: "mini", listedAt: day(18) }];
      const prNodeIds = [{ nodeId: "PR_kwDOabcdef12", repo: "example-org/skatt", prNumber: 77 }];
      const repoPaths = { "example-org/skatt": "/acme/skatt" };
      const late = win(s, day(17, 5), day(30), { repoPaths, exportedMerges, prNodeIds });
      expect(late.merges.map((m) => [m.sessionId, m.prNumber, m.state])).toEqual([["ses_q", 77, "merged"]]);
    } finally {
      done();
    }
  });
});

/**
 * FINDING 4: a closed window's silences are the open-ended run's restricted
 * to it — the oracle, over daily windows of a corpus with the shapes the
 * real one had at the boundaries.
 */
describe("finding 4: closed windows equal the open-ended run (oracle)", () => {
  test("a verify launch 83 s before until whose line comes after it is not a silence (2efb31e8's shape)", () => {
    const { s, put, done } = scratchStore();
    try {
      put("review-launch", "s9", day(16, 18, 4, 6), { quote: "Review target: https://github.com/RuneLind/x/pull/29\n\nAdversarial verify of fix round 1 on #29. Scope: ONLY the fix diff.", prNumber: 29 });
      put("gate-verify", "s9", day(16, 18, 20), { quote: "verify pass (#29 fix round 1): 1 finding, 0 defects (0 injected) — red→green 1/1 — ok" });
      const unstated = (l: ReturnType<typeof win>) => l.silences.filter((f) => f.kind === "verify-unstated");
      expect(unstated(win(s, day(11), day(16, 18, 5, 29)))).toEqual([]);
      expect(unstated(win(s, day(1)))).toEqual([]);
    } finally {
      done();
    }
  });

  test("every daily window over a boundary-straddling corpus reports the open-ended rows, flags and credit restricted to it", () => {
    const { s, put, done } = scratchStore();
    try {
      // A launch just before midnight answered just after it.
      put("review-launch", "a", day(19, 23, 54), { quote: "Review target: https://github.com/RuneLind/m/pull/714\n\nAdversarial verify of fix round 1 on #714. Scope.", prNumber: 714 });
      put("gate-verify", "a", day(20, 0, 10), { quote: "verify pass (#714 fix round 1): 0 findings, 0 defects (0 injected) — red→green 0/0 — ok" });
      // A compose on one day merged two days later, with its review before it.
      put("squash-composed", "b", day(21, 22), { prNumber: 50, quote: "Do Z (#50)" });
      s.upsertMergeConfirm({ project: "/acme/skatt", prNumber: 50, sha: "s50", subject: "Do Z (#50)", confirmedAt: day(28), mergedAt: day(23, 9) });
      put("review-launch", "b", day(21, 20), { quote: "Review target: https://github.com/x/skatt/pull/50\n\nReview #50.", prNumber: 50, repo: "=/acme/skatt" });
      // A campaign merge whose fix round is the day before.
      put("gate-verify", "c", day(24, 23), { quote: "verify pass (P2 fix round 1): 1 finding, 0 defects (0 injected) — red→green 1/1 — ok" });
      const tu = put("merge-cmd", "c", day(25, 0, 30), { prNumber: 60, quote: "gh pr merge 60 --squash" });
      put("gate-campaign", "c", day(25, 0, 30), { toolUseId: tu, prNumber: 2, quote: "campaign gate PR 2/3: reviewed" });
      s.upsertMergeConfirm({ project: "/acme/skatt", prNumber: 60, sha: "s60", subject: "Do W (#60)", confirmedAt: day(28), mergedAt: day(25, 0, 30, 5) });
      const pick = (m: any) =>
        JSON.stringify([m.sessionId, m.prNumber, m.timestamp, m.state, m.reviewed, m.review.verdicts, m.review.launchedNoVerdict, Object.keys(m.gates).sort(), m.rebuildCheckMissing]);
      const flag = (f: any) => [f.kind, f.sessionId, f.timestamp, f.target].join("|");
      const open = win(s, day(1));
      let compared = 0;
      for (let d = 18; d < 27; d++) {
        const a = day(d, 0);
        const b = day(d + 1, 0);
        const inW = (t: string) => Date.parse(t) >= Date.parse(a) && Date.parse(t) < Date.parse(b);
        const l = win(s, a, b);
        expect(l.merges.map(pick).sort()).toEqual(open.merges.filter((m) => inW(m.windowAt)).map(pick).sort());
        expect(l.silences.map(flag).sort()).toEqual(open.silences.filter((f) => inW(f.windowAt ?? f.timestamp)).map(flag).sort());
        compared += l.merges.length + l.silences.length;
      }
      expect(compared).toBeGreaterThan(2);
      expect(open.merges.map((m) => m.prNumber).sort()).toEqual([50, 60]);
    } finally {
      done();
    }
  });
});

/** FINDING 5: the markers floor covers every loaded session. */
describe("finding 5: a session loaded by its confirmed merge counts in the markers floor", () => {
  test("a compose extracted at v30 before the window, merged inside it, raises the floor", () => {
    const { s, put, done } = scratchStore();
    try {
      put("squash-composed", "old", day(16), { prNumber: 41, quote: "Old (#41)", markersVersion: 30 });
      s.upsertMergeConfirm({ project: "/acme/skatt", prNumber: 41, sha: "s41", subject: "Old (#41)", confirmedAt: day(28), mergedAt: day(21) });
      const l = buildPipelineLedger(s.pipelineLedgerInput(day(20), { untilIso: day(30) }));
      expect(l.merges.map((m) => m.prNumber)).toEqual([41]);
      expect(l.markersVersion?.events).toBe(30);
    } finally {
      done();
    }
  });
});

/**
 * FINDING a (review of #326): the floor counts only the sessions holding a
 * REPORTED row. #326 read every loaded and evidence session whole, so round
 * 20's caveat fell from main's v37 to v26 on October rows of sessions the
 * report does not show, and since 2026-11-23 it read v17 from two
 * evidence-only sessions (aad4e93d, aba6c5ed).
 */
describe("finding a: the markers floor reads only sessions holding a reported row", () => {
  test("an evidence-only session and a same-PR closure session with old rows leave the floor alone", () => {
    const { s, put, done } = scratchStore();
    try {
      put("merge-cmd", "rep", day(25), { prNumber: 41, quote: "gh pr merge 41 --squash", mergeOk: 1 } as never);
      s.upsertMergeConfirm({ project: "/acme/skatt", prNumber: 41, sha: "s41", subject: "Ship (#41)", confirmedAt: day(28), mergedAt: day(25) });
      // A verify launch in the window (evidence), in a session whose October row is at v17.
      put("review-launch", "ctx", day(24), { quote: "Review target: https://github.com/x/skatt/pull/41\n\nScoped verify pass, fix round 1.", prNumber: 41, repo: "=/acme/skatt" });
      put("gate-verify", "ctx", "2026-10-02T12:00:00.000Z", { quote: "verify pass (P1 fix round 1): 0 findings, 0 defects (0 injected) — red→green 0/0 — ok", markersVersion: 17 });
      // The same PR number in another repo, composed in October at v20: the closure loads it.
      put("squash-composed", "clos", "2026-10-05T12:00:00.000Z", { prNumber: 41, project: "/other", repo: "/other", quote: "Other (#41)", markersVersion: 20 });
      const input = s.pipelineLedgerInput(day(20), { untilIso: day(30) });
      const l = buildPipelineLedger(input);
      expect(l.merges.map((m) => [m.sessionId, m.prNumber])).toEqual([["rep", 41]]);
      expect(l.markersVersion).toEqual({ events: PIPELINE_MARKERS_VERSION, runs: null, current: PIPELINE_MARKERS_VERSION });
    } finally {
      done();
    }
  });

  test("a window with no reported row has no floor, so no caveat", () => {
    const { s, put, done } = scratchStore();
    try {
      put("gate-verify", "ctx", day(24), { quote: "verify pass (P1 fix round 1): 0 findings, 0 defects (0 injected) — red→green 0/0 — ok", markersVersion: 17 });
      const l = buildPipelineLedger(s.pipelineLedgerInput(day(20), { untilIso: day(30) }));
      expect(l.merges).toEqual([]);
      expect(l.markersVersion).toEqual({ events: null, runs: null, current: PIPELINE_MARKERS_VERSION });
    } finally {
      done();
    }
  });
});

/** FINDING 6: times compare parsed, never as strings. */
describe("finding 6: an export's `…Z` against a window end's `….500Z`", () => {
  test("a merge at 09:59:59Z is inside a window ending 09:59:59.500Z, and its review launch is loaded", () => {
    const { s, put, done } = scratchStore();
    try {
      put("review-launch", "rev", day(17, 8), { prNumber: 88, repo: "=example-org/skatt", quote: "Review target: https://github.com/example-org/skatt/pull/88\n\nReview it." });
      const exportedMerges = [{ slug: "example-org/skatt", prNumber: 88, mergedAt: "2026-11-17T09:59:59Z", sha: "s88", subject: "Q (#88)", host: "mini", listedAt: day(18) }];
      const input = s.pipelineLedgerInput(day(10), { untilIso: "2026-11-17T09:59:59.500Z", exportedMerges, repoPaths: { "example-org/skatt": "/acme/skatt" } });
      expect(input.reviews.map((r) => r.prNumber)).toContain(88);
      const l = buildPipelineLedger(input);
      expect(l.merges.map((m) => [m.prNumber, m.state])).toEqual([[88, "landed-unledgered"]]);
    } finally {
      done();
    }
  });
});

const S146 = "8425 G4P Legg til personoppslag (#146)";
const C146 = (mergedAt: string | null) => confirm(146, S146, mergedAt);

/**
 * THE FOLD IS OUT (claude-usage #327): main's cross-session absorb stands —
 * only a landed or queued merge command absorbs a composition, within
 * `ABSORB_MAX_GAP_MS` (14 days). These pin that behaviour.
 */
describe("no fold: main's absorb, unchanged (claude-usage #327)", () => {
  test("skattehendelser #146's shape: three sessions' compositions, a UI merge, three rows", () => {
    const merges = [
      ev("squash-composed", day(19, 11, 0), { sessionId: "a", prNumber: 146, quote: S146 }),
      ev("squash-composed", day(19, 11, 20), { sessionId: "b", prNumber: 146, quote: S146 }),
      ev("squash-composed", day(19, 11, 35), { sessionId: "c", prNumber: 146, quote: S146 }),
    ];
    const l = ledger({ merges, confirms: [C146(day(19, 11, 41))] });
    expect(l.merges.map((m) => [m.sessionId, m.state]).sort()).toEqual([
      ["a", "merged"],
      ["b", "merged"],
      ["c", "merged"],
    ]);
  });

  test("a composition 19 days before another session's landed merge command is NOT absorbed (14-day gap)", () => {
    const merges = [
      ev("squash-composed", day(1, 12), { sessionId: "a", prNumber: 146, quote: S146 }),
      ev("merge-cmd", day(20, 13), { sessionId: "m", prNumber: 146, quote: "gh pr merge 146 --squash", mergeOk: 1 } as never),
    ];
    const l = ledger({ merges, confirms: [C146(day(20, 13))] });
    expect(l.merges.map((m) => [m.sessionId, m.via]).sort()).toEqual([
      ["a", "squash-composed"],
      ["m", "merge-cmd"],
    ]);
  });

  test("a composition 2 days before another session's landed merge command is absorbed, its gate moved", () => {
    const merges = [
      ev("squash-composed", day(18, 12), { sessionId: "a", prNumber: 146, quote: S146, toolUseId: "tu_a" }),
      ev("merge-cmd", day(20, 13), { sessionId: "m", prNumber: 146, quote: "gh pr merge 146 --squash", mergeOk: 1 } as never),
    ];
    const gates = [ev("gate-review-floor", day(18, 12), { sessionId: "a", toolUseId: "tu_a", quote: "# gate: Review floor: code-reviewer" })];
    const l = ledger({ merges, gates, confirms: [C146(day(20, 13))] });
    expect(l.merges.map((m) => [m.sessionId, m.via, m.gatedBy])).toEqual([["m", "merge-cmd", "gate"]]);
  });
});

/** FINDING 10: E11 compares with the row's earliest block. */
describe("finding 10: E11 against the earliest block, compositions included", () => {
  const subj = "Ship it (#11)";
  const c11 = confirm(11, subj, day(19, 12, 0));
  test("compose 11:50, UI merge 12:00, re-compose 12:45, a no-op gh pr merge 12:46: merged", () => {
    const l = ledger({
      merges: [
        ev("squash-composed", day(19, 11, 50), { prNumber: 11, quote: subj }),
        ev("squash-composed", day(19, 12, 45), { prNumber: 11, quote: subj }),
        ev("merge-cmd", day(19, 12, 46), { prNumber: 11, quote: `gh pr merge 11 --squash --subject "${subj}"` }),
      ],
      confirms: [c11],
    });
    expect(l.merges.map((m) => [m.via, m.state])).toEqual([["merge-cmd", "merged"]]);
  });

});

/**
 * FINDING c (review of #326): E11 refused on a committer date, which is −67
 * to +61 min off in a merge-queue repo. An approximate time refuses only past
 * `E11_APPROX_MARGIN_MS` (2 h); GitHub's time keeps the 60 s margin.
 */
describe("finding c: E11 on an approximate merge time", () => {
  const subj = "Ship it (#12)";
  // A hook-refused command: E11's only rows since fix round 2 batch 1.
  const cmd = () => [ev("merge-cmd", day(19, 12, 30), { prNumber: 12, quote: `gh pr merge 12 --squash --subject "${subj}"`, hookRefused: 1 })];
  test("a committer date 40 min before a non-landed gh pr merge does not refuse it", () => {
    const l = ledger({ merges: cmd(), confirms: [confirm(12, subj, day(19, 11, 50), { mergedAtApprox: true })] });
    expect(l.merges.map((m) => m.state)).toEqual(["merged"]);
  });
  test("GitHub's time 40 min before it still refuses it", () => {
    const l = ledger({ merges: cmd(), confirms: [confirm(12, subj, day(19, 11, 50))] });
    expect(l.merges.map((m) => m.state)).toEqual(["merge-unconfirmed"]);
  });
  test("/api/merges agrees: an approximate time 40 min early confirms the command row", () => {
    const { s, put, done } = scratchStore();
    try {
      put("merge-cmd", "q", day(19, 12, 30), { prNumber: 12, quote: `gh pr merge 12 --squash --subject "${subj}"` });
      s.upsertMergeConfirm({ project: "/acme/skatt", prNumber: 12, sha: "s12", subject: subj, confirmedAt: day(20), mergedAt: day(19, 11, 50), mergedAtApprox: true });
      expect(s.mergesForSessions(["q"]).map((r) => r.subject)).toEqual([subj]);
      expect(buildPipelineLedger(s.ledgerInputForSessions(["q"])).merges.map((m) => m.state)).toEqual(["merged"]);
    } finally {
      done();
    }
  });
});

/**
 * FINDING d (review of #326): `/api/merges` compared with its `canon(repo)`
 * group's earliest event, the ledger with the reconciled row's, which also
 * joins keys `canon` keeps apart. Both now read `e11Bases` (fix round 3).
 */
describe("finding d: /api/merges and the ledger give E11 the same verdict", () => {
  test("a cwd-keyed compose, a UI merge, then `gh pr merge -R owner/repo`: merged on both", () => {
    const { s, put, done } = scratchStore();
    try {
      const S = "8197 Legg til X (#125)";
      // Within the association window, so `reconcileRepos` joins the two keys.
      put("squash-composed", "ses", day(19, 11, 58), { prNumber: 125, project: "/acme/api-claude", repo: "/acme/api-claude", quote: S });
      put("merge-cmd", "ses", day(19, 12, 5), { prNumber: 125, project: "/acme/api-claude", repo: "example-org/api", quote: `gh pr merge 125 -R example-org/api --squash --subject "${S}"` });
      s.upsertMergeConfirm({ project: "example-org/api", prNumber: 125, sha: "s125", subject: S, confirmedAt: day(20), source: "gh", mergedAt: day(19, 12) });
      const ledgerRows = buildPipelineLedger(s.ledgerInputForSessions(["ses"])).merges.filter((m) => m.prNumber === 125);
      const apiRows = s.mergesForSessions(["ses"]).filter((r) => r.prNumber === 125);
      expect(ledgerRows.map((m) => [m.via, m.state])).toEqual([["merge-cmd", "merged"]]);
      expect(apiRows.filter((r) => r.via === "merge-cmd").map((r) => r.subject)).toEqual([S]);
    } finally {
      done();
    }
  });
});

/** FINDING 11: a queued row is not refused. */
describe("finding 11: E11 does not apply to a merge-queued row", () => {
  test("`gh pr merge --auto` enqueued at 12:05, a committer date of 12:00, confirmed at 13:00: merged", () => {
    const l = ledger({
      merges: [ev("merge-cmd", day(19, 12, 5), { prNumber: 11, quote: "gh pr merge 11 --squash --auto", mergeQueued: 1 } as never)],
      confirms: [confirm(11, "Ship it (#11)", day(19, 12, 0), { confirmedAt: day(19, 13), mergedAtApprox: true })],
    });
    expect(l.merges.map((m) => m.state)).toEqual(["merged"]);
  });
});

/** FINDING 12: /api/merges applies the ledger's refusal. */
describe("finding 12: mergesForSessions refuses the phantom too", () => {
  test("the stub-gh command row reads unconfirmed on /api/merges as on the ledger", () => {
    const { s, put, done } = scratchStore();
    try {
      const id = put("merge-cmd", "eaab", day(27, 21, 57), { prNumber: 1, project: "/cu", repo: "/cu", quote: "gh pr merge 1 --squash" });
      put("hook-refused", "eaab", day(27, 21, 57), { toolUseId: id, quote: "PreToolUse:Bash hook error" });
      s.upsertMergeConfirm({ project: "/cu", prNumber: 1, sha: "abc", subject: "Add JSONL parser core library (#1)", confirmedAt: day(28), mergedAt: "2026-07-05T16:41:51.000Z" });
      expect(s.mergesForSessions(["eaab"]).map((r) => [r.prNumber, r.subject])).toEqual([[1, null]]);
      expect(buildPipelineLedger(s.ledgerInputForSessions(["eaab"])).merges.map((m) => m.state)).toEqual(["merge-unconfirmed"]);
    } finally {
      done();
    }
  });
});

/** FINDING h (review of #326): an `until` near year 9999 padded into `+010000-…`. */
describe("finding h: an until at the sortable ceiling keeps the window", () => {
  test("?until=+275760-… (clamped) and an until an hour before year 10000 report the merge", () => {
    const { s, put, done } = scratchStore();
    try {
      put("merge-cmd", "s", day(25), { prNumber: 41, quote: "gh pr merge 41 --squash", mergeOk: 1 } as never);
      s.upsertMergeConfirm({ project: "/acme/skatt", prNumber: 41, sha: "s41", subject: "Ship (#41)", confirmedAt: day(28), mergedAt: day(25) });
      const clamped = parsePipelineUntil("+275760-09-13T00:00:00.000Z", 0)!;
      expect(clamped).toBe("9999-12-31T23:59:59.999Z");
      for (const until of [clamped, "9999-12-31T23:00:00.000Z"]) {
        expect(win(s, day(20), until).merges.map((m) => m.prNumber)).toEqual([41]);
      }
    } finally {
      done();
    }
  });
});

describe("the two window ends", () => {
  test("parsePipelineUntil: undefined when absent, the since grammar, its own error word", () => {
    expect(parsePipelineUntil(undefined, 0)).toBeUndefined();
    expect(parsePipelineUntil("2026-11-30T13:04:45Z", 0)).toBe("2026-11-30T13:04:45.000Z");
    expect(() => parsePipelineUntil("nope", 0)).toThrow(/^until /);
  });
});
