/**
 * A checkout that moved to another GitHub repo (`config.formerRepos`): the new
 * repo numbers its PRs from 1 again, so its #13 and the old repo's #13 met in
 * one ledger key, and the new one took the old one's July date. Fixtures are
 * agent-usage #13 and claude-usage #13, with their real times.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as rekeyMain } from "../scripts/rekey-former-repos";
import { parseConfig } from "../src/config";
import { CONFIRM_EXPORT_FILE } from "../src/confirm-export";
import { closedPort } from "./closed-port";
import { rekeyFormerRepo } from "../src/former-repos";
import { MergeConfirmRefresher } from "../src/merge-confirm";
import { buildPipelineLedger, repoAliasMap } from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";
import { withDerivedRepoPaths } from "../src/repo-derive";
import { SqliteStore } from "../src/store";

const DIR = "/w/meter";
const OLD = "acme/old-meter";
const NEW = "acme/meter";
const UNTIL = "2026-12-18T17:20:04.000Z";
const FORMER = { slug: OLD, until: UNTIL };
const repoPaths = { [NEW]: DIR };
const repoUrls = { [DIR]: NEW, [OLD]: OLD };
const JUL = "2026-07-17T09:58:28.919Z";
const JUL_MERGED = "2026-07-17T09:58:30.000Z";
const DEC = "2026-12-23T20:55:50.922Z";
const DEC_MERGED = "2026-12-23T20:55:54.000Z";

let dir: string;
let path: string;
let s: SqliteStore;
let n = 0;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "former-repos-"));
  path = join(dir, "u.db");
  s = new SqliteStore(path);
});
afterEach(() => {
  s.close();
  rmSync(dir, { recursive: true, force: true });
});
const put = (kind: string, sessionId: string, timestamp: string, over: Record<string, unknown> = {}) =>
  s.upsertPipelineEvent({
    host: "macpro", sessionId, uuid: `u${++n}`, toolUseId: `t${n}`, seq: 0, timestamp, project: DIR, kind,
    prNumber: null, repo: DIR, quote: kind, markersVersion: PIPELINE_MARKERS_VERSION, ...over,
  } as Parameters<SqliteStore["upsertPipelineEvent"]>[0]);
const merge = (sessionId: string, at: string, pr: number, over: Record<string, unknown> = {}) => {
  const call = { prNumber: pr, toolUseId: `m-${sessionId}-${pr}`, ...over };
  put("merge-cmd", sessionId, at, { quote: `gh pr merge ${pr} --squash`, ...call });
  put("merge-ok", sessionId, at, { quote: "MERGED", ...call });
};
const confirm = (prNumber: number, sha: string, mergedAt: string | undefined, over: Record<string, unknown> = {}) =>
  s.upsertMergeConfirm({ project: DIR, prNumber, sha, subject: `${sha} (#${prNumber})`, confirmedAt: DEC_MERGED, mergedAt, ...over });
/** A git repository with these commits on `main`, as [subject, committer date]. */
const gitRepo = (commits: [string, string][]) => {
  const repo = join(dir, "meter");
  mkdirSync(repo);
  const git = (args: string[], date?: string) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-C", repo, ...args], {
      env: { ...process.env, ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}) },
    });
    if (!r.success) throw new Error(r.stderr.toString());
  };
  git(["init", "-q", "-b", "main"]);
  for (const [subject, date] of commits) git(["commit", "-q", "--allow-empty", "-m", subject], date);
  return repo;
};
/** A connection of its own, as the script has. */
const withDb = <T>(f: (db: Database) => T): T => {
  const db = new Database(path);
  try {
    return f(db);
  } finally {
    db.close();
  }
};
const rekey = () => withDb((db) => rekeyFormerRepo(db, DIR, FORMER));
const confirms = () => withDb((db) => db.query("SELECT project, pr_number, sha FROM merge_confirm ORDER BY pr_number, project").values());
const ledger = (sinceIso: string, untilIso: string) =>
  buildPipelineLedger({ ...s.pipelineLedgerInput(sinceIso, { repoPaths, repoUrls, untilIso }), sinceIso, untilIso })
    .merges.map((m) => [m.repo, m.prNumber, m.sessionId, m.windowAt, m.gatedBy]);

describe("the rekey", () => {
  test("gives each repo's #13 a row, a date and a gate of its own", () => {
    merge("july", JUL, 13);
    merge("july", "2026-07-17T10:00:00.000Z", 14);
    put("gate-closing", "july", "2026-07-17T14:00:00.000Z", {
      toolUseId: "", // stated in prose
      quote: "Closing gate: #13 reviewed by code-reviewer, empirical; #14 reviewed by code-reviewer, empirical.",
    });
    confirm(14, "old14", "2026-07-17T10:00:05.000Z");
    merge("dec", DEC, 13, { repo: NEW });
    confirm(13, "new13", DEC_MERGED);
    // Before: the December confirmation dates the July merge too.
    expect(ledger("2026-07-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z").map((r) => r[1])).toEqual([14]);

    expect(rekey()).toEqual({ eventRepo: 5, eventProject: 5, confirmations: 1, dropped: 0, redated: [] });
    expect(ledger("2026-07-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z")).toEqual([
      [OLD, 14, "july", "2026-07-17T10:00:05.000Z", "closing-enumerated"],
      [OLD, 13, "july", JUL, "closing-enumerated"],
    ]);
    expect(ledger("2026-12-22T00:00:00.000Z", "2027-01-01T00:00:00.000Z")).toEqual([[DIR, 13, "dec", DEC_MERGED, null]]);
    const got = s.mergesForSessions(["july", "dec"], repoAliasMap(repoPaths)).map((r) => [r.repo, r.prNumber, r.subject]);
    expect(got).toEqual([[OLD, 13, null], [OLD, 14, "old14 (#14)"], [DIR, 13, "new13 (#13)"]]);
  });

  test("splits at the move, to the millisecond, and a second run changes nothing", () => {
    put("merge-cmd", "a", "2026-12-18T17:20:03.999Z", { prNumber: 1 });
    put("merge-cmd", "b", "2026-12-18T17:20:04.000Z", { prNumber: 2 });
    confirm(1, "c1", "2026-12-18T17:20:03.999Z");
    confirm(2, "c2", "2026-12-18T17:20:04.000Z");
    expect(rekey()).toEqual({ eventRepo: 1, eventProject: 1, confirmations: 1, dropped: 0, redated: [] });
    expect(confirms()).toEqual([[OLD, 1, "c1"], [DIR, 2, "c2"]]);
    expect(rekey()).toEqual({ eventRepo: 0, eventProject: 0, confirmations: 0, dropped: 0, redated: [] });
  });

  test("reads an offset in `until`", () => {
    put("merge-cmd", "a", "2026-12-18T17:20:03.000Z", { prNumber: 1 });
    put("merge-cmd", "b", "2026-12-18T17:20:05.000Z", { prNumber: 2 });
    expect(withDb((db) => rekeyFormerRepo(db, DIR, { slug: OLD, until: "2026-12-18T18:20:04+01:00" })).eventRepo).toBe(1);
  });

  test("moves a worktree's rows with the checkout's, and leaves a sibling checkout's", () => {
    merge("wt", JUL, 318, { repo: `${DIR}-wt-fix` });
    merge("bench", JUL, 5, { project: "/w/meter-bench", repo: "/w/meter-bench" });
    rekey();
    expect(ledger("2026-07-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z").map((r) => `${r[0]}#${r[1]}`).sort()).toEqual(["/w/meter-bench#5", `${OLD}#318`]);
  });
  test("knows the checkout's worktree when no merge ran in the checkout itself", () => {
    merge("wt", JUL, 318, { project: "/w/wiki", repo: `${DIR}-wt-fix` });
    expect(rekey().eventRepo).toBe(2);
  });

  test("moves a row whose only key of the checkout is a worktree project, and a suffixed checkout's", () => {
    put("merge-cmd", "wt", JUL, { prNumber: 3, project: `${DIR}-wt-fix`, repo: "/w/notes" });
    put("gate-campaign", "gate", JUL, { project: `${DIR}/.claude/worktrees/x`, repo: "/w/notes" });
    merge("pr", JUL, 9, { project: "/w/wiki", repo: `${DIR}-pr9` });
    expect(rekey()).toEqual({ eventRepo: 2, eventProject: 2, confirmations: 0, dropped: 0, redated: [] });
  });
  test("leaves other checkouts, a repo the command named, and a confirmation with no merge time", () => {
    merge("july", JUL, 2, { repo: "/w/notes" });
    merge("bench", JUL, 5, { project: "/w/meter-bench", repo: "/w/meter-bench" });
    confirm(7, "undated", undefined);
    expect(rekey()).toEqual({ eventRepo: 0, eventProject: 2, confirmations: 0, dropped: 0, redated: [] });
    expect(confirms()).toEqual([[DIR, 7, "undated"]]);
  });

  test("keeps the better dated of two confirmations, the old repo's on a tie, and counts the one it drops", () => {
    const approx = { mergedAtApprox: true };
    const at = (pr: number, git: Record<string, unknown>, old: Record<string, unknown>) => {
      confirm(pr, `git${pr}`, JUL_MERGED, git);
      confirm(pr, `old${pr}`, JUL_MERGED, { project: OLD, ...old });
    };
    at(1, {}, {});
    at(2, approx, {});
    at(3, {}, approx);
    at(4, approx, { mergedAt: undefined });
    // The old repo's own rows with no rival stay: no other row for the PR, or the new repo's.
    confirm(5, "old5", undefined, { project: OLD });
    confirm(6, "old6", undefined, { project: OLD });
    confirm(6, "new6", DEC_MERGED);
    // ...or another repo's.
    confirm(8, "old8", JUL_MERGED, { project: OLD, ...approx });
    confirm(8, "notes8", JUL_MERGED, { project: "/w/notes" });
    expect(rekey()).toEqual({ eventRepo: 0, eventProject: 0, confirmations: 2, dropped: 4, redated: [] });
    expect(confirms()).toEqual([[OLD, 1, "old1"], [OLD, 2, "old2"], [OLD, 3, "git3"], [OLD, 4, "git4"], [OLD, 5, "old5"], [DIR, 6, "new6"], [OLD, 6, "old6"], ["/w/notes", 8, "notes8"], [OLD, 8, "old8"]]);
  });
});

describe("the script", () => {
  const run = async (cfg: object, ...args: string[]) => {
    writeFileSync(join(dir, "c.json"), JSON.stringify({ remotes: [], localRoot: join(dir, "trees"), ...cfg }));
    const out: string[] = [];
    return { code: await rekeyMain(["--config", join(dir, "c.json"), ...args], (l) => out.push(l)), out };
  };
  test("prints the plan, and changes rows only with --write", async () => {
    const repo = gitRepo([["Old stats (#14)", JUL_MERGED]]);
    confirm(14, "old14", JUL_MERGED, { project: repo });
    const cfg = { db: path, formerRepos: { [repo]: FORMER } };
    const line = `${repo} → ${OLD}, before ${UNTIL}: 0 event repos, 0 event projects, 1 confirmations; 0 redated from its commit`;
    expect(await run(cfg)).toEqual({ code: 0, out: [line, "plan only: pass --write to apply"] });
    expect(confirms()).toEqual([[repo, 14, "old14"]]);
    expect(await run(cfg, "--write")).toEqual({ code: 0, out: [line, "written"] });
    expect(confirms()).toEqual([[OLD, 14, "old14"]]);
  });
  test("gives a new PR that holds an old date its commit's date, and keeps it with the checkout", async () => {
    const repo = gitRepo([["New gate (#13)", "2026-12-23T20:55:54Z"]]);
    const sha = Bun.spawnSync(["git", "-C", repo, "rev-parse", "HEAD"]).stdout.toString().trim();
    confirm(13, sha, JUL_MERGED, { project: repo });
    confirm(14, "old14", JUL_MERGED, { project: repo });
    // A second path of the checkout (`repoPaths`) moves too.
    merge("home", JUL, 7, { project: "/home/v/meter", repo: "/home/v/meter" });
    const cfg = { db: path, repoPaths: { "/home/v/meter": repo }, formerRepos: { [repo]: FORMER } };
    const got = await run(cfg, "--write");
    expect(got.out[0]).toContain(": 2 event repos, 2 event projects, ");
    expect(got.out[0]).toContain("1 confirmations; 1 redated from its commit (#13)");
    expect(withDb((db) => db.query("SELECT project, pr_number, merged_at, merged_at_approx FROM merge_confirm ORDER BY pr_number").values())).toEqual([
      [repo, 13, "2026-12-23T20:55:54.000Z", 1], [OLD, 14, JUL_MERGED, 0],
    ]);
    // ...and a date GitHub gave it is left alone.
    withDb((db) => db.exec("UPDATE merge_confirm SET merged_at = '2026-12-23T20:55:55.000Z', merged_at_approx = 0 WHERE pr_number = 13"));
    expect((await run(cfg, "--write")).out[0]).toContain("; 0 redated");
  });
  test("leaves an old commit's exact date, and lists the corrected PRs in order", async () => {
    const repo = gitRepo([["Old stats (#14)", "2026-07-17T09:00:00Z"], ["New (#12)", "2026-12-22T10:00:00Z"], ["New gate (#13)", "2026-12-23T20:55:54Z"]]);
    const shas = Bun.spawnSync(["git", "-C", repo, "log", "--reverse", "--format=%H"]).stdout.toString().trim().split("\n");
    [14, 12, 13].forEach((pr, i) => confirm(pr, shas[i]!, JUL_MERGED, { project: repo }));
    const got = await run({ db: path, formerRepos: { [repo]: FORMER } }, "--write");
    expect(got.out[0]).toContain(" 1 confirmations; 2 redated from its commit (#12, #13)");
    expect(withDb((db) => db.query("SELECT project, merged_at, merged_at_approx FROM merge_confirm WHERE pr_number = 14").values())).toEqual([[OLD, JUL_MERGED, 0]]);
  });
  test("folds as the ledger does, with the checkouts an export names", async () => {
    const repo = gitRepo([["Old stats (#14)", JUL_MERGED]]);
    merge("alias", JUL, 7, { project: "/Users/v/meter", repo: "/Users/v/meter" });
    merge("bench", JUL, 5, { project: "/w/wiki", repo: `${repo}-bench` });
    const host = join(dir, "remote");
    mkdirSync(host);
    writeFileSync(join(host, CONFIRM_EXPORT_FILE), JSON.stringify({
      generatedAt: DEC, repos: {}, paths: [{ slug: NEW, path: "/Users/v/meter" }, { slug: "acme/bench", path: `${repo}-bench` }],
    }));
    const cfg = { db: path, remotes: [{ host: "macpro", sshTarget: "none", root: host }], repoPaths: { [NEW]: repo }, formerRepos: { [repo]: FORMER } };
    await run(cfg, "--write");
    expect(withDb((db) => db.query("SELECT DISTINCT pr_number, repo FROM pipeline_event ORDER BY 1").values())).toEqual([[5, `${repo}-bench`], [7, OLD]]);
  });
  test("corrects a new PR's old date under a second path of the checkout too", async () => {
    const repo = gitRepo([["New gate (#13)", "2026-12-23T20:55:54Z"]]);
    const sha = Bun.spawnSync(["git", "-C", repo, "rev-parse", "HEAD"]).stdout.toString().trim();
    confirm(13, sha, JUL_MERGED, { project: "/home/v/meter" });
    const got = await run({ db: path, repoPaths: { "/home/v/meter": repo }, formerRepos: { [repo]: FORMER } }, "--write");
    expect(got.out[0]).toContain(": 0 event repos, 0 event projects, 0 confirmations; 1 redated from its commit (#13)");
    expect(confirms()).toEqual([["/home/v/meter", 13, sha]]);
  });
  test("says in the plan how many confirmations it will drop", async () => {
    const repo = gitRepo([["Old stats (#14)", JUL_MERGED]]);
    confirm(14, "old14", JUL_MERGED, { project: repo });
    confirm(14, "from-github", JUL_MERGED, { project: OLD });
    expect((await run({ db: path, formerRepos: { [repo]: FORMER } })).out[0]).toContain(" 0 confirmations (1 dropped: both keys had one); ");
  });
  describe("in a pipeline backfill", () => {
    let repo: string;
    const backfill = (...args: string[]) => {
      const p = Bun.spawnSync(["bun", "run", join(import.meta.dir, "../scripts/backfill-pipeline.ts"), "--config", join(dir, "c.json"), "--db", path, "--force", ...args], {
        env: { ...process.env, HOME: dir, XDG_STATE_HOME: dir },
      });
      return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
    };
    const repos = () => withDb((db) => db.query("SELECT DISTINCT repo FROM pipeline_event").values());
    beforeEach(() => {
      repo = gitRepo([["Old stats (#14)", JUL_MERGED]]);
      const tree = join(dir, "trees", "-w-meter");
      mkdirSync(tree, { recursive: true });
      const line = (o: object) => JSON.stringify({ sessionId: "july", cwd: repo, timestamp: JUL, ...o });
      writeFileSync(join(tree, "july.jsonl"), [
        line({ type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "gh pr merge 14 --squash" } }] } }),
        line({ type: "user", uuid: "a2", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "✓ Squashed and merged pull request #14" }] } }),
      ].join("\n") + "\n");
      // `db` is another file: the backfill rekeys the one it writes, `--db`.
      writeFileSync(join(dir, "c.json"), JSON.stringify({
        remotes: [], db: join(dir, "other.db"), localRoot: join(dir, "trees"), localHost: "macpro", formerRepos: { [repo]: FORMER },
      }));
    });
    test("gives the rows the walk stores the old repo's key, and prints what it moved", () => {
      const got = backfill();
      expect([got.code, got.err]).toEqual([0, ""]);
      expect(got.out).toContain(`${repo} → ${OLD}, before ${UNTIL}: `);
      expect(repos()).toEqual([[OLD]]);
    });
    test("reports no row of a rebuild as moved that the rekey gives its key back", () => {
      backfill();
      const got = backfill("--rebuild", "--port", String(closedPort()));
      expect(got.err).toBe("");
      expect(got.out).toMatch(/\b0 of \d+ rows changed repo/);
      expect(repos()).toEqual([[OLD]]);
    });
    test("says what to run when the rekey fails after the walk, and still reports the cursors", () => {
      withDb((db) => db.exec("CREATE TRIGGER no BEFORE UPDATE OF repo ON pipeline_event BEGIN SELECT RAISE(ABORT, 'boom'); END"));
      const got = backfill();
      expect(got.code).toBe(1);
      expect(got.err).toMatch(/^Cursors: .*\n.*not rekeyed, run `make rekey-former-repos ARGS=--write`: boom/);
      expect(repos()).toEqual([[repo]]);
    });
    test("is refused before a rebuild deletes anything when the checkout's git log cannot be read", () => {
      backfill();
      rmSync(repo, { recursive: true });
      const got = backfill("--rebuild", "--port", String(closedPort()));
      expect(got.code).toBe(1);
      expect(got.err).toContain(`${repo}: git log failed, nothing changed: `);
      expect(repos()).toEqual([[OLD]]);
    });
  });
  test("opens the --db database, not the config's", async () => {
    const repo = gitRepo([["Old stats (#14)", JUL_MERGED]]);
    merge("july", JUL, 14, { project: repo, repo });
    const other = join(dir, "other.db");
    new SqliteStore(other).close();
    const got = await run({ db: other, formerRepos: { [repo]: FORMER } }, "--db", path);
    expect(got.out[0]).toContain(": 2 event repos, ");
  });
  test("waits for a write that is under way, and reads what it wrote", async () => {
    const repo = gitRepo([["Old stats (#14)", JUL_MERGED]]);
    merge("july", JUL, 14, { project: repo, repo });
    const held = Bun.spawn(["bun", "-e", `
      const db = new (require("bun:sqlite").Database)(${JSON.stringify(path)});
      db.exec("BEGIN IMMEDIATE; UPDATE pipeline_event SET quote = quote || '.'");
      console.log("held");
      await Bun.sleep(1500);
      db.exec("COMMIT");`], { stdout: "pipe" });
    await held.stdout.getReader().read();
    const got = await run({ db: path, formerRepos: { [repo]: FORMER } }, "--write");
    await held.exited;
    expect(got.out[0]).toContain(": 2 event repos, ");
  });
  test("refuses when the checkout's git log cannot be read", async () => {
    confirm(14, "old14", JUL_MERGED);
    const got = await run({ db: path, formerRepos: { [DIR]: FORMER } }, "--write");
    expect(got.code).toBe(1);
    expect(confirms()).toEqual([[DIR, 14, "old14"]]);
  });
  test("does nothing with no entry, and refuses an unknown argument or a missing database", async () => {
    for (const cfg of [{}, { formerRepos: {} }]) {
      expect(await run({ db: path, ...cfg }, "--write")).toEqual({ code: 0, out: ["no formerRepos in the config: nothing to rekey"] });
    }
    expect((await run({ db: path }, "--wirte")).code).toBe(2);
    expect(await rekeyMain(["--write"], () => {})).toBe(2);
    expect((await run({ formerRepos: { [DIR]: FORMER } }, "--db", join(dir, "none.db"))).code).toBe(2);
  });
});

describe("the confirmation refresh of a moved checkout reads only the new repo's commits", () => {
  const at = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().replace(/\.\d+Z/, "Z");
  let repo: string;
  let config: Record<string, unknown>;
  beforeEach(() => {
    repo = gitRepo([["Old window (#41)", at(20)], ["New gate (#2)", at(5)]]);
    merge("now", at(1), 41, { project: repo, repo });
    config = { formerRepos: { [repo]: { slug: OLD, until: at(10) } }, repoPaths: { [NEW]: repo } };
  });

  /** The CLI, so the config's way to the refresher is covered too. HOME is the temp dir: no real state is read. */
  const cli = (...args: string[]) => {
    s.close();
    writeFileSync(join(dir, "c.json"), JSON.stringify({ remotes: [], db: path, localRoot: dir, ...config }));
    return Bun.spawn(["bun", "run", join(import.meta.dir, "../src/main.ts"), ...args, "--config", join(dir, "c.json")], {
      env: { ...process.env, HOME: dir, XDG_STATE_HOME: dir }, stdout: "ignore", stderr: "pipe",
    });
  };
  const confirmed = () => confirms().map((c) => c[1]);

  test("and no further back than the refresh's own window", async () => {
    const asked: string[] = [];
    const refresh = (until: string, sinceIso: string) => new MergeConfirmRefresher().refresh({
      sink: s, repos: [repo], repoPaths: {}, sinceIso, formerRepos: { [repo]: { slug: OLD, until } },
      runGit: async (_, since) => (asked.push(since), { ok: true, out: "" }),
    }, true);
    await refresh(UNTIL, "2026-10-01T00:00:00.000Z");
    await refresh(UNTIL, "2027-03-01T00:00:00.000Z");
    expect(asked).toEqual([UNTIL, "2027-03-01T00:00:00.000Z"]);
  });

  test("in `report`", async () => {
    const p = cli("report", "--pipeline", "--since", at(60));
    expect(await p.exited).toBe(0);
    s = new SqliteStore(path);
    expect(confirmed()).toEqual([2]);
  });

  test("in `serve`", async () => {
    const p = cli("serve", "--host", "127.0.0.1", "--port", "0", "--interval", "0");
    for (let i = 0; i < 80 && !confirmed().length && p.exitCode === null; i++) await Bun.sleep(50);
    p.kill();
    await p.exited;
    s = new SqliteStore(path);
    expect(confirmed()).toEqual([2]);
  });
});

describe("the config", () => {
  const cfg = (over: object) => parseConfig(JSON.stringify({ remotes: [], ...over }));
  test("is read, and a trailing slash on the path is dropped", () => {
    expect({ ...cfg({ formerRepos: { [`${DIR}/`]: FORMER } }).formerRepos }).toEqual({ [DIR]: FORMER });
    expect(cfg({}).formerRepos).toBeUndefined();
  });
  test("writes the time in UTC, which SQLite reads whatever the offset was", () => {
    for (const until of ["2026-12-18T17:20:04Z", "2026-12-18T18:20:04+01:00", "2026-12-19T08:20:04+15:00"]) {
      expect(cfg({ formerRepos: { [DIR]: { slug: OLD, until } } }).formerRepos![DIR]!.until).toBe(UNTIL);
    }
  });
  test.each([
    ["a time that is not ISO", { [DIR]: { slug: OLD, until: "Dec 18 2026 17:20 GMT+01:00" } }, /with an offset/],
    ["a day that does not exist", { [DIR]: { slug: OLD, until: "2026-02-31T00:00:00Z" } }, /with an offset/],
    ["a time past year 9999 in UTC", { [DIR]: { slug: OLD, until: "9999-12-31T23:59:59-01:00" } }, /with an offset/],
    ["an ISO time that does not exist", { [DIR]: { slug: OLD, until: "2026-13-18T17:20:04Z" } }, /with an offset/],
    ["a list", [FORMER], /must be an object/],
    ["a relative key", { meter: FORMER }, /absolute checkout path/],
    ["a URL for a slug", { [DIR]: { slug: "https://github.com/a/b", until: UNTIL } }, /owner\/repo/],
    ["a time with no offset", { [DIR]: { slug: OLD, until: "2026-12-18T17:20:04" } }, /with an offset/],
    ["no time", { [DIR]: { slug: OLD } }, /with an offset/],
    ["null", { [DIR]: null }, /owner\/repo/],
  ])("refuses %s", (_, formerRepos, message) => {
    expect(() => cfg({ formerRepos })).toThrow(message);
  });
  test("refuses a slug repoPaths folds back onto the checkout, in any casing", () => {
    expect(() => cfg({ repoPaths: { "Acme/Old-Meter": DIR }, formerRepos: { [DIR]: FORMER } })).toThrow(/also a config\.repoPaths key/);
  });
  test("drops a derived alias for the former slug", () => {
    for (const [slug, derived] of [[OLD, "Acme/Old-Meter"], ["Acme/Old-Meter", OLD]] as const) {
      const base = { ...cfg({ formerRepos: { [DIR]: { slug, until: UNTIL } } }), localRoot: dir };
      const got = withDerivedRepoPaths(base, { cwds: [], exported: [{ slug: derived, path: DIR }, { slug: "acme/other", path: "/w/other" }] });
      expect({ ...got.repoPaths }).toEqual({ "acme/other": "/w/other" });
    }
  });
});
