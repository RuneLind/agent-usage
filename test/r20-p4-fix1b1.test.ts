/**
 * Round-20 P4, third build (claude-usage #328), fix round 1 batch 1: one
 * `describe` per finding, each red against fbc67ae for the reason it names.
 * gh's failure shapes are real gh's, measured 2026-12-01: `GH_TOKEN=bad gh
 * api graphql …` exits 1 with the HTTP error body on STDOUT and
 * `gh: Bad credentials (HTTP 401)` on stderr.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backfillMergedAt, ghApiFailure } from "../scripts/backfill-merged-at";
import { CONFIRM_EXPORT_FILE } from "../src/confirm-export";
import { MergeConfirmRefresher, classifyGhFailure } from "../src/merge-confirm";
import { SqliteStore } from "../src/store";
import { realTool } from "./capture-env.ts";

const day = (d: number, hh = 12, mm = 0) => new Date(Date.UTC(2026, 10, d, hh, mm)).toISOString();
const COMMITTED = "2026-11-17T09:19:08Z";

/** A scratch DB, rows inserted raw with a merge event each (step 4 asks only merged PR numbers). */
function scene() {
  const dir = mkdtempSync(join(tmpdir(), "p4c-f1b1-"));
  const dbPath = join(dir, "u.db");
  new SqliteStore(dbPath).close();
  const db = new Database(dbPath);
  const row = (project: string, pr: number, sha: string) => {
    db.query(
      `INSERT INTO merge_confirm (project, pr_number, sha, subject, confirmed_at, source) VALUES (?, ?, ?, ?, ?, NULL)`,
    ).run(project, pr, sha, `S (#${pr})`, day(28));
    db.query(
      `INSERT INTO pipeline_event (host, session_id, uuid, tool_use_id, seq, timestamp, project, kind, pr_number, repo, quote, markers_version)
       VALUES ('h', 's', ?, ?, 0, ?, ?, 'squash-composed', ?, ?, 'q', 39)`,
    ).run(`u${project}${pr}`, `t${project}${pr}`, day(16), project, pr, project);
  };
  const rows = () =>
    db.query("SELECT pr_number AS pr, merged_at AS m, merged_at_approx AS a FROM merge_confirm ORDER BY pr_number").all();
  return { dir, db, row, rows, done: () => (db.close(), rmSync(dir, { recursive: true, force: true })) };
}

/**
 * FINDING 1: `spawnProc` called any run with stdout a success, and gh prints
 * the HTTP error body to stdout, so an expired token or a rate limit never
 * reached `classifyGhFailure` and every slug was asked.
 */
describe("finding 1: a gh api failure with its body on stdout stops the gh path", () => {
  let sc: ReturnType<typeof scene>;
  let bin: string;
  let path0: string | undefined;
  const repos: { path: string; sha: string }[] = [];
  const gitEnv = { ...process.env, GIT_AUTHOR_DATE: COMMITTED, GIT_COMMITTER_DATE: COMMITTED, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  /** A gh that logs each call and answers as real gh does on that HTTP failure. */
  const fakeGh = (stdout: string, stderr: string) => {
    writeFileSync(
      join(bin, "gh"),
      `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(join(sc.dir, "gh.log"))}, process.argv.slice(2).join(" ") + "\\n");
process.stdout.write(${JSON.stringify(stdout)});
process.stderr.write(${JSON.stringify(stderr)});
process.exit(1);
`,
    );
    chmodSync(join(bin, "gh"), 0o755);
  };
  const ghCalls = () => (existsSync(join(sc.dir, "gh.log")) ? readFileSync(join(sc.dir, "gh.log"), "utf8").trim().split("\n") : []);
  const cfg = () => ({ repoPaths: {}, repoUrls: Object.fromEntries(repos.map((r, i) => [r.path, `o/r${i}`])) }) as never;

  beforeEach(() => {
    sc = scene();
    bin = join(sc.dir, "bin");
    mkdirSync(bin);
    repos.length = 0;
    // Two repos: without the stop, the backfill asks gh once for each.
    for (const name of ["r0", "r1"]) {
      const path = join(sc.dir, name);
      mkdirSync(path);
      Bun.spawnSync(["git", "-C", path, "init", "-q"], { env: gitEnv });
      Bun.spawnSync(["git", "-C", path, "commit", "-q", "--allow-empty", "-m", "S"], { env: gitEnv });
      repos.push({ path, sha: new TextDecoder().decode(Bun.spawnSync(["git", "-C", path, "rev-parse", "HEAD"]).stdout).trim() });
    }
    repos.forEach((r, i) => sc.row(r.path, 10 + i, r.sha));
    symlinkSync(realTool("git")!, join(bin, "git"));
    path0 = process.env.PATH;
    process.env.PATH = bin;
  });
  afterEach(() => {
    process.env.PATH = path0;
    sc.done();
  });

  test("the HTTP body on stdout classifies the failure when stderr says nothing", () => {
    const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
    const kind = (o: unknown) => classifyGhFailure({ error: ghApiFailure("gh exited 1", enc(o)).text });
    expect(kind({ message: "Bad credentials", status: "401" })).toBe("auth");
    expect(kind({ message: "You have exceeded a secondary rate limit.", status: "403" })).toBe("rate-limit");
    expect(ghApiFailure("x", enc({ data: { repository: {} } })).partial).not.toBeNull();
  });

  test("a partial answer (one alias NOT_FOUND, exit 1) still dates the PRs it holds", async () => {
    // As real gh answers a batch naming a PR the repo does not have.
    const data = JSON.stringify({
      data: { repository: { p10: { mergedAt: "2026-11-17T09:38:06Z", mergeCommit: { oid: repos[0]!.sha } }, p99: null } },
      errors: [{ type: "NOT_FOUND", path: ["repository", "p99"], message: "Could not resolve to a PullRequest with the number of 99." }],
    });
    fakeGh(data, "gh: Could not resolve to a PullRequest with the number of 99.\n");
    const r = await backfillMergedAt(sc.db, cfg(), { dryRun: false, gh: true });
    expect(ghCalls()).toHaveLength(2);
    expect(r.dated.gh).toBe(1);
    expect(r.skipped).toEqual([]);
  });
});

/**
 * FINDING 2: step 4 asked gh for every slug, ignoring `ghConfirmOwners` and an
 * owner a fresh remote export covers — the rule the serve dating half keeps.
 */
describe("finding 2: the backfill asks gh only about owners this host may ask", () => {
  const recorder = () => {
    const asked: string[] = [];
    const run = async (argv: string[]) => {
      if (argv[0] === "git") return { ok: false as const, error: "no checkout" };
      const q = argv.find((a) => a.startsWith("query="))!;
      asked.push(/owner: "([^"]+)"/.exec(q)![1]!);
      return { ok: true as const, out: new TextEncoder().encode(JSON.stringify({ data: { repository: {} } })) };
    };
    return { asked, run };
  };

  test("an owner a fresh export covers, whose export lacks the PR, is not asked; an uncovered owner is", async () => {
    const sc = scene();
    try {
      const remote = join(sc.dir, "remote");
      mkdirSync(remote);
      writeFileSync(
        join(remote, CONFIRM_EXPORT_FILE),
        JSON.stringify({
          generatedAt: new Date().toISOString(),
          owners: ["example-org"],
          repos: { "example-org/other": [{ pr: 5, sha: "abcdef1", subject: "S (#5)", mergedAt: day(17) }] },
        }),
      );
      sc.row("/acme/api", 3625, "a1");
      sc.row("/mimir", 40, "b1");
      const { asked, run } = recorder();
      const cfg = {
        repoPaths: {},
        repoUrls: { "/acme/api": "example-org/meadow-api", "/mimir": "RuneLind/mimir" },
        remotes: [{ host: "laptop", root: remote }],
      } as never;
      await backfillMergedAt(sc.db, cfg, { dryRun: false, gh: true, run });
      expect(asked).toEqual(["RuneLind"]);
    } finally {
      sc.done();
    }
  });

  test("a slug a stale export lists is still the export's: not asked", async () => {
    const sc = scene();
    try {
      const remote = join(sc.dir, "remote");
      mkdirSync(remote);
      writeFileSync(
        join(remote, CONFIRM_EXPORT_FILE),
        JSON.stringify({
          generatedAt: day(1),
          owners: ["example-org"],
          repos: { "example-org/meadow-api": [{ pr: 5, sha: "abcdef1", subject: "S (#5)", mergedAt: day(1) }] },
        }),
      );
      sc.row("/acme/api", 3625, "a1");
      sc.row("/mimir", 40, "b1");
      const { asked, run } = recorder();
      const cfg = {
        repoPaths: {},
        repoUrls: { "/acme/api": "example-org/meadow-api", "/mimir": "RuneLind/mimir" },
        remotes: [{ host: "laptop", root: remote }],
      } as never;
      await backfillMergedAt(sc.db, cfg, { dryRun: false, gh: true, run });
      expect(asked).toEqual(["RuneLind"]);
    } finally {
      sc.done();
    }
  });

});

/**
 * FINDING 3: `hostHeld` read `dateHold["*"] ?? headHold["*"]`, and the
 * dating half's `*` is never deleted, so once expired it hid every later
 * host-wide head hold for the life of the process.
 */
describe("finding 3: an expired dating hold does not hide the head half's host hold", () => {
  test("rate-limited dating at T, head half rate-limited at T+2h: the dating half asks nothing at T+2h", async () => {
    const calls: string[] = [];
    const runGh = async (slug: string, pr: number) => {
      calls.push(`${slug}#${pr}`);
      return { ok: false, out: "", error: "gh: API rate limit exceeded for user ID 1. (HTTP 403)" };
    };
    const undated = [{ project: "/mimir", prNumber: 900, sha: "m0", approxAt: day(20) }];
    const opts = (nowMs: number, merged: { repo: string; prNumber: number }[]) => ({
      sink: { upsertMergeConfirm: () => true, upsertPrHeadRef: () => true, setMergedAt: () => true },
      repos: [],
      repoPaths: {},
      repoUrls: { "/mimir": "RuneLind/mimir", "/m": "RuneLind/muninn" },
      sinceIso: day(1),
      undated,
      merged,
      knownHeads: [],
      ghOwners: ["RuneLind"],
      runGh,
      now: () => nowMs,
    });
    const r = new MergeConfirmRefresher(0);
    const t0 = Date.parse(day(25));
    const first = await r.refresh(opts(t0, []) as never, true);
    expect(first.dated).toMatchObject({ asked: 1, stopped: "rate-limit" });
    calls.length = 0;
    const later = await r.refresh(opts(t0 + 2 * 3_600_000, [{ repo: "/m", prNumber: 77 }]) as never, true);
    expect(calls).toEqual(["RuneLind/muninn#77"]);
    expect(later.dated).toMatchObject({ asked: 0, deferred: 1 });
  });

  test("an expired dating hold is pruned: a later refresh past every hold asks again", async () => {
    const calls: string[] = [];
    let limited = true;
    const runGh = async (slug: string, pr: number) => {
      calls.push(`${slug}#${pr}`);
      return limited
        ? { ok: false, out: "", error: "gh: API rate limit exceeded for user ID 1. (HTTP 403)" }
        : { ok: true, out: JSON.stringify({ state: "MERGED", mergedAt: day(20, 12, 10), mergeCommit: { oid: "m0" } }) };
    };
    const opts = (nowMs: number) => ({
      sink: { upsertMergeConfirm: () => true, setMergedAt: () => true },
      repos: [],
      repoPaths: {},
      repoUrls: { "/mimir": "RuneLind/mimir" },
      sinceIso: day(1),
      undated: [{ project: "/mimir", prNumber: 900, sha: "m0", approxAt: day(20) }],
      knownHeads: [],
      ghOwners: ["RuneLind"],
      runGh,
      now: () => nowMs,
    });
    const r = new MergeConfirmRefresher(0);
    const t0 = Date.parse(day(25));
    await r.refresh(opts(t0) as never, true);
    limited = false;
    const later = await r.refresh(opts(t0 + 2 * 3_600_000) as never, true);
    expect(later.dated).toMatchObject({ asked: 1, dated: 1 });
    // The host hold, expired, is gone from the map rather than kept forever.
    expect((r as any).dateHold.has("*")).toBe(false);
  });
});
