/**
 * A checkout that moved to another GitHub repo (`config.formerRepos`): the new
 * repo numbers its PRs from 1 again, so its #13 and the old repo's #13 met in
 * one ledger key, and the new one took the old one's July date. Fixtures are
 * agent-usage #13 and claude-usage #13, with their real times.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/config";
import { formerRepoKeyer, type FormerRepos } from "../src/former-repos";
import { buildPipelineLedger, repoAliasMap } from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";
import { withDerivedRepoPaths } from "../src/repo-derive";
import { SqliteStore } from "../src/store";

const DIR = "/w/meter";
const OLD = "acme/old-meter";
const NEW = "acme/meter";
const UNTIL = "2026-12-18T17:20:04Z";
const former: FormerRepos = { [DIR]: { slug: OLD, until: UNTIL } };
const repoPaths = { [NEW]: DIR };
const repoUrls = { [DIR]: NEW };
const aliases = repoAliasMap(repoPaths);
const JUL = "2026-07-17T09:58:28.919Z";
const JUL_MERGED = "2026-07-17T09:58:30.000Z";
const DEC = "2026-12-23T20:55:50.922Z";
const DEC_MERGED = "2026-12-23T20:55:54.000Z";

let dir: string;
let s: SqliteStore;
let n = 0;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "former-repos-"));
  s = new SqliteStore(join(dir, "u.db"), { formerRepos: former });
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
const confirm = (sha: string, subject: string, mergedAt: string, over: Record<string, unknown> = {}) =>
  s.upsertMergeConfirm({ project: DIR, prNumber: 13, sha, subject, confirmedAt: DEC_MERGED, mergedAt, ...over });
const rows = (sinceIso: string, untilIso?: string) =>
  buildPipelineLedger({
    ...s.pipelineLedgerInput(sinceIso, { repoPaths, repoUrls, ...(untilIso ? { untilIso } : {}) }),
    sinceIso, ...(untilIso ? { untilIso } : {}),
  }).merges.map((m) => ({ repo: m.repo, pr: m.prNumber, at: m.windowAt, sid: m.sessionId, state: m.state, unresolved: m.repoKeyUnresolved }));

describe("the keyer", () => {
  const key = formerRepoKeyer(former, (k) => (k === "/w/alias" ? DIR : k));
  test("a key in the checkout is the old repo before the move and itself from it on", () => {
    expect(key(DIR, "2026-12-18T17:20:03.999Z")).toBe(OLD);
    expect(key(DIR, "2026-12-18T17:20:04.000Z")).toBe(DIR);
    expect(key("/w/alias", JUL)).toBe(OLD);
    expect(formerRepoKeyer({ "/w/alias": former[DIR]! }, (k) => (k === "/w/alias" ? DIR : k))(DIR, JUL)).toBe(OLD);
  });
  test("another checkout, a slug, and a key with no time are never re-read", () => {
    for (const k of ["/w/other", "/x/meter", NEW, OLD]) expect(key(k, JUL)).toBe(k);
    expect(formerRepoKeyer(former, () => DIR)(NEW, JUL)).toBe(NEW);
    expect(key(DIR, null)).toBe(DIR);
  });
});

describe("one number in both repos", () => {
  beforeEach(() => {
    merge("july", JUL, 13);
    merge("dec", DEC, 13, { repo: NEW });
    confirm("new13", "Scoped briefs (#13)", DEC_MERGED);
  });

  test("each window holds its own merge, under its own repo", () => {
    expect(rows("2026-12-22T00:00:00.000Z")).toEqual([{ repo: DIR, pr: 13, at: DEC_MERGED, sid: "dec", state: "merged", unresolved: false }]);
    expect(rows("2026-07-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z").map((r) => [r.repo, r.sid, r.at])).toEqual([[OLD, "july", JUL]]);
  });

  test("an old confirmation stays with the old repo's merge", () => {
    merge("july", "2026-07-17T10:00:00.000Z", 14);
    s.upsertMergeConfirm({ project: DIR, prNumber: 14, sha: "old14", subject: "Stats (#14)", confirmedAt: DEC, mergedAt: "2026-07-17T10:00:05.000Z" });
    expect(s.mergesForSessions(["july"], aliases).find((r) => r.prNumber === 14)?.subject).toBe("Stats (#14)");
    expect(rows("2026-07-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z")).toContainEqual({
      repo: OLD, pr: 14, at: "2026-07-17T10:00:05.000Z", sid: "july", state: "merged", unresolved: false,
    });
  });

  test("/api/merges' rows, and the refresher's lists, split the same way", () => {
    const got = s.mergesForSessions(["july", "dec"], aliases).map((r) => [r.sessionId, r.repo, r.subject]);
    expect(got).toEqual([["july", OLD, null], ["dec", DIR, "Scoped briefs (#13)"]]);
    expect(s.pipelineRepoKeys("2026-01-01T00:00:00.000Z", aliases)).toEqual([DIR, OLD]);
    expect(s.pipelineMergedPrs("2026-01-01T00:00:00.000Z", aliases)).toEqual([{ repo: DIR, prNumber: 13 }, { repo: OLD, prNumber: 13 }]);
    // A composed message of the old repo is asked about there, though the new #13 is confirmed.
    put("squash-composed", "aug", "2026-08-01T00:00:00.000Z", { prNumber: 30, quote: "Pace (#30)" });
    s.upsertMergeConfirm({ project: DIR, prNumber: 30, sha: "n30", subject: "New (#30)", confirmedAt: DEC, mergedAt: DEC_MERGED });
    // ...and one the old repo's own confirmation answers is not.
    put("squash-composed", "aug", "2026-08-01T00:00:00.000Z", { prNumber: 31, quote: "Hosts (#31)" });
    s.upsertMergeConfirm({ project: DIR, prNumber: 31, sha: "o31", subject: "Hosts (#31)", confirmedAt: DEC, mergedAt: "2026-08-01T00:01:00.000Z" });
    expect(s.pipelineUnconfirmedPrs("2026-01-01T00:00:00.000Z", aliases)).toEqual([{ repo: OLD, prNumber: 30 }]);
  });

  test("a closing gate that names no repo still reaches the old session's merges", () => {
    merge("july", "2026-07-17T10:00:00.000Z", 14);
    put("campaign-skill", "july", "2026-07-17T09:00:00.000Z");
    put("gate-closing", "july", "2026-07-17T14:00:00.000Z", {
      toolUseId: "", // stated in prose
      quote: "Closing gate: #13 reviewed by code-reviewer, empirical; #14 reviewed by code-reviewer, empirical.",
    });
    const sinceIso = "2026-07-01T00:00:00.000Z";
    const led = buildPipelineLedger({ ...s.pipelineLedgerInput(sinceIso, { repoPaths, repoUrls }), sinceIso });
    expect(led.merges.filter((m) => m.sessionId === "july").map((m) => m.gatedBy)).toEqual(["closing-enumerated", "closing-enumerated"]);
  });
});

describe("the stored confirmations", () => {
  const all = (pr = 13) =>
    s.db.query("SELECT project, sha, merged_at AS at, merged_at_approx AS approx FROM merge_confirm WHERE pr_number = ? ORDER BY project").all(pr);
  /** The old PR's row as it was stored before the move was configured: under the checkout. */
  const seedOld = (sha = "old13", subject = "Weekly window (#13)") =>
    s.db.run("INSERT INTO merge_confirm (project, pr_number, sha, subject, confirmed_at, source, merged_at, merged_at_approx) VALUES (?, 13, ?, ?, ?, 'gh', ?, 0)", [DIR, sha, subject, JUL, JUL_MERGED]);
  test("the new repo's squash gets its own row, and the old PR keeps its confirmation and GitHub time", () => {
    seedOld();
    put("squash-composed", "july", JUL, { prNumber: 13, quote: "Weekly window (#13)" });
    for (let tick = 0; tick < 2; tick++) confirm("new13", "Scoped briefs (#13)", DEC_MERGED, { mergedAtApprox: true });
    expect(all()).toEqual([
      { project: DIR, sha: "new13", at: DEC_MERGED, approx: 1 },
      { project: OLD, sha: "old13", at: JUL_MERGED, approx: 0 },
    ]);
    expect(rows("2026-07-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z")).toEqual([
      { repo: OLD, pr: 13, at: JUL_MERGED, sid: "july", state: "merged", unresolved: false },
    ]);
  });
  test("an old commit read again is filed once, under the old repo, with the time it had", () => {
    seedOld();
    for (let tick = 0; tick < 2; tick++) confirm("old13", "Weekly window (#13)", "2026-07-17T09:57:00.000Z", { mergedAtApprox: true });
    expect(all()).toEqual([{ project: OLD, sha: "old13", at: JUL_MERGED, approx: 0 }]);
  });
  test("a row that holds the new commit under the old date is replaced by the right one", () => {
    seedOld("new13", "Scoped briefs (#13)");
    confirm("new13", "Scoped briefs (#13)", DEC_MERGED, { mergedAtApprox: true });
    expect(all()).toEqual([{ project: DIR, sha: "new13", at: DEC_MERGED, approx: 1 }]);
  });
  test("a scrape with no time moves nothing", () => {
    confirm("new13", "Scoped briefs (#13)", DEC_MERGED);
    confirm("new13b", "Scoped briefs (#13)", null as unknown as string);
    expect(all()).toEqual([{ project: DIR, sha: "new13b", at: DEC_MERGED, approx: 0 }]);
  });
  test("...not even an old row stored under the checkout", () => {
    seedOld();
    confirm("old13", "Weekly window (#13)", null as unknown as string);
    expect(all()).toEqual([{ project: DIR, sha: "old13", at: JUL_MERGED, approx: 0 }]);
  });
  test("an old commit read after the new one leaves the new one's row", () => {
    confirm("new13", "Scoped briefs (#13)", DEC_MERGED);
    confirm("old13", "Weekly window (#13)", JUL_MERGED);
    expect(all().map((r: any) => [r.project, r.sha])).toEqual([[DIR, "new13"], [OLD, "old13"]]);
  });
  test("in a repo that never moved, a later commit quoting the number leaves GitHub's time", () => {
    const c = { project: "/w/other", prNumber: 13, confirmedAt: DEC };
    s.upsertMergeConfirm({ ...c, sha: "a", subject: "Fix it (#13)", mergedAt: "2026-10-01T08:00:00.000Z", source: "gh" });
    s.upsertMergeConfirm({ ...c, sha: "b", subject: "Follow-up for the flaky case (#13)", mergedAt: "2026-10-22T08:00:00.000Z", mergedAtApprox: true });
    expect(all()).toMatchObject([{ at: "2026-10-01T08:00:00.000Z", approx: 0 }]);
  });
});

describe("which keys are the moved checkout's", () => {
  const JULY = ["2026-07-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z"] as const;
  const keys = (paths: Record<string, string>) =>
    buildPipelineLedger({
      ...s.pipelineLedgerInput(JULY[0], { repoPaths: paths, repoUrls, untilIso: JULY[1] }), sinceIso: JULY[0], untilIso: JULY[1],
    }).merges.map((m) => `${m.repo}#${m.prNumber}`).sort();

  test("a sibling checkout named `<checkout>-<suffix>` is a repo of its own, configured or only worked in", () => {
    const bench = { project: "/w/meter-bench", repo: "/w/meter-bench" };
    merge("july", JUL, 13);
    merge("bench", JUL, 5, bench);
    s.upsertMergeConfirm({ project: "/w/meter-bench", prNumber: 5, sha: "b5", subject: "Bench (#5)", confirmedAt: DEC, mergedAt: JUL_MERGED });
    for (const paths of [repoPaths, { ...repoPaths, "acme/meter-bench": "/w/meter-bench" }]) {
      expect(keys(paths)).toEqual(["/w/meter-bench#5", `${OLD}#13`]);
      const map = repoAliasMap(paths);
      expect(s.mergesForSessions(["bench"], map).map((r) => [r.repo, r.subject])).toEqual([["/w/meter-bench", "Bench (#5)"]]);
      expect(s.pipelineRepoKeys(JULY[0], map)).toEqual(["/w/meter-bench", OLD]);
      expect(s.pipelineMergedPrs(JULY[0], map)).toContainEqual({ repo: "/w/meter-bench", prNumber: 5 });
    }
  });

  test("a worktree beside the checkout, and a second path repoPaths maps onto it, are the checkout", () => {
    merge("wt", JUL, 6, { project: `${DIR}-wt-fix`, repo: `${DIR}-wt-fix` });
    merge("home", JUL, 7, { project: "/home/v/meter", repo: "/home/v/meter" });
    const paths = { ...repoPaths, "/home/v/meter": DIR };
    merge("july", JUL, 13, { repo: null });
    expect(keys(paths)).toEqual([`${OLD}#13`, `${OLD}#6`, `${OLD}#7`]);
    expect(s.pipelineRepoKeys(JULY[0], repoAliasMap(paths))).toEqual([OLD]);
  });

  test("a message composed in the checkout for another repo's PR still joins the merge that names that repo", () => {
    put("squash-composed", "july", JUL, { prNumber: 2, quote: "Notes page (#2)" });
    merge("july", "2026-07-17T09:58:40.000Z", 2, { repo: "/w/notes" });
    expect(keys({ ...repoPaths, "acme/notes": "/w/notes" })).toEqual(["/w/notes#2"]);
  });

  test("...and a message composed in a named worktree stays apart from another repo's merge", () => {
    put("squash-composed", "july", JUL, { prNumber: 2, quote: "Weekly window (#2)", repo: `${DIR}-wt-fix` });
    merge("july", "2026-07-17T09:58:40.000Z", 2, { repo: "/w/notes", toolUseId: "m-notes" });
    expect(keys({ ...repoPaths, "acme/notes": "/w/notes" })).toEqual(["/w/notes#2", `${OLD}#2`]);
  });
});

test("an old PR does not stand in for the new repo's exported merge of the same number", () => {
  merge("july", JUL, 38);
  const ledgered = () =>
    s.pipelineLedgerInput("2026-12-22T00:00:00.000Z", {
    repoPaths, repoUrls,
    exportedMerges: [{ user: "u", repo: NEW, prNumber: 38, mergedAt: "2026-12-28T10:00:00.000Z", sha: "x", title: "UI merge" }] as never,
  }).ledgeredPrs;
  expect(ledgered()).toEqual([{ repo: OLD, prNumber: 38 }]);
  merge("dec", DEC, 38);
  expect(ledgered()).toEqual([{ repo: OLD, prNumber: 38 }, { repo: DIR, prNumber: 38 }]);
});

describe("the config", () => {
  const cfg = (over: object) => parseConfig(JSON.stringify({ remotes: [], ...over }));
  test("is read, and a trailing slash on the path is dropped", () => {
    expect(cfg({ formerRepos: { [`${DIR}/`]: { slug: OLD, until: UNTIL } } }).formerRepos).toEqual({ [DIR]: { slug: OLD, until: UNTIL } });
    expect(cfg({}).formerRepos).toBeUndefined();
  });
  test.each([
    ["a relative key", { meter: { slug: OLD, until: UNTIL } }, /absolute checkout path/],
    ["a URL for a slug", { [DIR]: { slug: "https://github.com/a/b", until: UNTIL } }, /owner\/repo/],
    ["a time with no offset", { [DIR]: { slug: OLD, until: "2026-12-18T17:20:04" } }, /with an offset/],
    ["no time", { [DIR]: { slug: OLD } }, /with an offset/],
    ["null", { [DIR]: null }, /owner\/repo/],
  ])("refuses %s", (_, formerRepos, message) => {
    expect(() => cfg({ formerRepos })).toThrow(message);
  });
  test("refuses a slug repoPaths folds back onto the checkout, in any casing", () => {
    expect(() => cfg({ repoPaths: { "Acme/Old-Meter": DIR }, formerRepos: former })).toThrow(/also a config\.repoPaths key/);
  });
  test("drops a derived alias for the former slug", () => {
    const base = { ...cfg({ formerRepos: former }), localRoot: dir };
    const got = withDerivedRepoPaths(base, { cwds: [], exported: [{ slug: OLD, path: DIR }, { slug: "acme/other", path: "/w/other" }] });
    expect(Object.keys(got.repoPaths!)).not.toContain(OLD);
    expect(got.repoPaths!["acme/other"]).toBe("/w/other");
  });
});
