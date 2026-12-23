// Round-13 R13-3, fix round 1: what holds an exported merge as ledgered, the
// truncation check, and the export's head refs feeding branch-target credit.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIRM_EXPORT_FILE, runConfirmExport } from "../src/confirm-export";
import {
  buildPipelineLedger,
  repoAliasMap,
  type LedgerExportedMerge,
  type LedgerInput,
  type PrHeadRef,
} from "../src/pipeline-ledger";
import { PIPELINE_MARKERS_VERSION, type PipelineEvent } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";
import { startServer } from "../src/server";

const scratch = () => mkdtempSync(join(tmpdir(), "agent-usage-r13-3-fix1-"));
const E2E = "/acme/meadow-e2e-tests";
const FAKT = "/acme/billing-component";
const API = "/acme/meadow-api";
const REPO_PATHS = {
  "example-org/meadow-e2e-tests": E2E,
  "example-org/billing-component": FAKT,
  "example-org/meadow-api": API,
};

const x = (slug: string, prNumber: number, mergedAt: string): LedgerExportedMerge => ({
  slug,
  prNumber,
  mergedAt,
  sha: `abcdef${prNumber}`,
  subject: `t (#${prNumber})`,
  host: "macpro",
  listedAt: "2026-10-06T06:00:00.000Z",
});
const unledgered = (l: ReturnType<typeof buildPipelineLedger>) =>
  l.merges.filter((m) => m.state === "landed-unledgered").map((m) => `${m.repo}#${m.prNumber}`);

const pipe = (store: SqliteStore, over: Partial<PipelineEvent> & { uuid: string; kind: PipelineEvent["kind"] }) =>
  store.upsertPipelineEvent({
    host: "example-laptop",
    sessionId: "s_merge",
    toolUseId: "",
    seq: 0,
    timestamp: "2026-10-04T08:00:00.000Z",
    project: API,
    prNumber: null,
    repo: API,
    quote: "q",
    markersVersion: PIPELINE_MARKERS_VERSION,
    ...over,
  });

describe("item 1: an event is held under its project only when its repo is null", () => {
  test("gh pr merge 355 -R billing-component from the e2e checkout is no row for e2e #355", () => {
    const dir = scratch();
    try {
      const store = new SqliteStore(join(dir, "s.db"), { host: "example-laptop" });
      // 2026-10-06T08:15: merged billing-component #355 from the e2e checkout.
      pipe(store, {
        uuid: "m-fakt",
        kind: "merge-cmd",
        toolUseId: "tu-fakt",
        timestamp: "2026-10-06T08:15:00.000Z",
        project: E2E,
        repo: "example-org/billing-component",
        prNumber: 355,
        quote: "gh pr merge 355 -R example-org/billing-component --squash",
      });
      // A composition with no repo, keyed by its project: still held.
      pipe(store, {
        uuid: "c-e2e",
        kind: "squash-composed",
        sessionId: "s_old",
        timestamp: "2026-09-20T08:00:00.000Z",
        project: E2E,
        repo: null,
        prNumber: 340,
        quote: "Old (#340)",
      });
      const ledger = buildPipelineLedger(
        store.pipelineLedgerInput("2026-09-25T00:00:00.000Z", {
          repoPaths: REPO_PATHS,
          exportedMerges: [
            x("example-org/meadow-e2e-tests", 355, "2026-10-01T11:59:13Z"),
            x("example-org/billing-component", 355, "2026-10-06T08:15:20Z"),
            x("example-org/meadow-e2e-tests", 340, "2026-09-26T08:00:00Z"),
          ],
        }),
      );
      expect(unledgered(ledger)).toEqual([`${E2E}#355`]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("item 4: a numberless merge command holds its repo's exported merge nearby", () => {
  const SINCE = "2026-09-10T00:00:00.000Z";
  const input = (over: Partial<LedgerInput>): LedgerInput => ({
    merges: [],
    gates: [],
    reviewTyped: [],
    reviews: [],
    confirms: [],
    campaignSessions: new Set(),
    repoAliases: repoAliasMap(REPO_PATHS),
    sinceIso: SINCE,
    ...over,
  });
  // meadow-e2e-tests #335: the loop ran 09:24:49, GitHub merged at 09:30:56.
  const MERGED = "2026-09-15T09:30:56Z";

  test("from 15 minutes before mergedAt to 60 s after, same canonical repo only", () => {
    const at = (offsetSec: number) => new Date(Date.parse(MERGED) + offsetSec * 1000).toISOString();
    const held = (offsetSec: number, repo = "example-org/meadow-e2e-tests") =>
      unledgered(
        buildPipelineLedger(
          input({
            exportedMerges: [x("example-org/meadow-e2e-tests", 335, MERGED)],
            merges: [
              {
                host: "example-laptop",
                sessionId: "s1",
                uuid: "u1",
                toolUseId: "tu1",
                seq: 0,
                timestamp: at(offsetSec),
                project: E2E,
                kind: "merge-cmd",
                prNumber: null,
                repo,
                quote: "for n in 335 334; do gh pr merge $n; done",
                mergeOk: 0,
              },
            ],
          }),
        ),
      ).length === 0;
    expect([held(-367), held(-900), held(60), held(-367, E2E)]).toEqual([true, true, true, true]);
    expect([held(-901), held(61), held(-367, "example-org/meadow-api")]).toEqual([false, false, false]);
  });

  test("through the store: a refused loop in its own session, and a --squash on the branch", () => {
    const dir = scratch();
    try {
      const store = new SqliteStore(join(dir, "s.db"), { host: "example-laptop" });
      pipe(store, {
        uuid: "loop",
        kind: "merge-cmd",
        sessionId: "s_loop",
        toolUseId: "tu-loop",
        timestamp: "2026-09-15T09:24:49.736Z",
        project: E2E,
        repo: "example-org/meadow-e2e-tests",
        quote: 'for n in 335 334; do gh pr merge $n --repo example-org/meadow-e2e-tests --squash; done',
      });
      pipe(store, {
        uuid: "branch",
        kind: "merge-cmd",
        toolUseId: "tu-branch",
        timestamp: "2026-10-04T08:00:00.000Z",
        quote: "gh pr merge --squash",
      });
      const ledger = buildPipelineLedger(
        store.pipelineLedgerInput(SINCE, {
          repoPaths: REPO_PATHS,
          exportedMerges: [
            x("example-org/meadow-e2e-tests", 335, MERGED),
            x("example-org/meadow-api", 3550, "2026-10-04T08:00:09Z"),
            // The control: an hour later, no command near it.
            x("example-org/meadow-api", 3551, "2026-10-04T09:00:00Z"),
          ],
        }),
      );
      expect(unledgered(ledger)).toEqual([`${API}#3551`]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("item 3: truncation compares gh's raw list to --limit", () => {
  const raw = (n: number, mine: number) =>
    JSON.stringify(
      Array.from({ length: n }, (_, i) => ({
        number: i + 1,
        title: `PR ${i + 1}`,
        mergedAt: "2026-10-03T17:14:47Z",
        mergeCommit: { oid: `abcdef${i + 1}` },
        author: { login: i < mine ? "RuneLind" : "colleague" },
        mergedBy: { login: "colleague" },
        headRefName: `b${i + 1}`,
      })),
    );
  test.each([
    [1000, true],
    [999, false],
  ])("%i PRs listed, 5 of them the user's: truncated %p", async (n, truncated) => {
    const dir = scratch();
    try {
      const res = await runConfirmExport({
        out: join(dir, CONFIRM_EXPORT_FILE),
        slugs: ["example-org/meadow-api"],
        owners: ["example-org"],
        host: "macpro",
        sinceIso: "2026-07-05T00:00:00Z",
        limit: 1000,
        whoami: async () => ({ ok: true, login: "RuneLind" }),
        runGh: async () => ({ ok: true, out: raw(n, 5) }),
      });
      expect(res.repos[0]).toMatchObject({ slug: "example-org/meadow-api", ok: true, prs: 5 });
      expect(res.repos[0]!.truncated === true).toBe(truncated);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("item 6: the export's head refs credit a branch-target review from another session", () => {
  // Derived from today: /api/pipeline moves `since` up to now - PIPELINE_MAX_DAYS,
  // so a fixed merge date falls out of its window. Same spacing as the real case:
  // merged at T, exported 46 h later.
  const T_MS = Date.now() - 3 * 86_400_000;
  /** T plus `min` minutes. */
  const at = (min: number) => new Date(T_MS + min * 60_000).toISOString();
  const T = at(0);
  const LISTED_AT = at(46 * 60);
  const SINCE = at(-32 * 60);
  const exportFile = (heads: [number, string][]) =>
    JSON.stringify({
      generatedAt: LISTED_AT,
      host: "example-laptop",
      owners: ["example-org"],
      user: "RuneLind",
      repos: {
        "example-org/Meadow-Api": heads.map(([pr, headRef]) => ({
          pr,
          sha: `abcdef${pr}`,
          subject: `t (#${pr})`,
          mergedAt: new Date(Date.parse(T) + 5_000 + pr).toISOString(),
          author: "RuneLind",
          mergedBy: "colleague",
          headRef,
        })),
      },
      listedAt: { "example-org/Meadow-Api": LISTED_AT },
    });
  /** Session s_merge merges `prs`; session s_review declared `owner/repo@feat-x` two hours before. */
  const seed = (store: SqliteStore, prs: number[]) => {
    prs.forEach((pr, k) => {
      pipe(store, { uuid: `m${pr}`, kind: "merge-cmd", toolUseId: `tm${pr}`, prNumber: pr, timestamp: T, seq: k, quote: `gh pr merge ${pr}` });
      pipe(store, { uuid: `ok${pr}`, kind: "merge-ok", toolUseId: `tm${pr}`, prNumber: pr, timestamp: T, seq: k });
    });
    pipe(store, {
      uuid: "launch",
      kind: "review-launch",
      sessionId: "s_review",
      toolUseId: "tu_l",
      timestamp: at(-120),
      repo: "=example-org/meadow-api@feat-x",
    });
    store.upsertLink({ toolUseId: "tu_l", agentId: "ag_l" });
    store.upsertReviewRun({
      agentId: "ag_l",
      sessionId: "s_review",
      timestamp: at(-100),
      findingsCount: 2,
      empirical: true,
      verdictQuote: "Verdict: 2 findings",
      source: "handback",
      markersVersion: PIPELINE_MARKERS_VERSION,
    });
  };
  const verdicts = (store: SqliteStore, heads: PrHeadRef[]) =>
    Object.fromEntries(
      buildPipelineLedger(
        store.pipelineLedgerInput(SINCE, { repoPaths: REPO_PATHS, headRefs: heads }),
      ).merges.map((m) => [m.prNumber, m.review.verdicts]),
    );

  test("one PR with that head is credited; a second PR with the same head credits neither", () => {
    const dir = scratch();
    const head = (pr: number, headRef: string): PrHeadRef => ({
      repo: "example-org/Meadow-Api",
      prNumber: pr,
      headRef,
      mergedAt: new Date(T_MS + 5_000).toISOString(),
    });
    try {
      const store = new SqliteStore(join(dir, "s.db"), { host: "example-laptop" });
      seed(store, [3546, 3547]);
      expect(verdicts(store, [head(3546, "feat-x"), head(3547, "other")])).toEqual({ 3546: 1, 3547: 0 });
      expect(verdicts(store, [head(3546, "feat-x"), head(3547, "feat-x")])).toEqual({ 3546: 0, 3547: 0 });
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a slug whose name is not its checkout's (meadow-muninn → muninn-cloud) is re-keyed through repoUrls", () => {
    const dir = scratch();
    const CLOUD = "/acme/muninn-cloud";
    try {
      const store = new SqliteStore(join(dir, "s.db"), { host: "example-laptop" });
      pipe(store, { uuid: "m9", kind: "merge-cmd", toolUseId: "tm9", prNumber: 9, project: CLOUD, repo: CLOUD, timestamp: T, quote: "gh pr merge 9" });
      pipe(store, { uuid: "ok9", kind: "merge-ok", toolUseId: "tm9", prNumber: 9, project: CLOUD, repo: CLOUD, timestamp: T });
      pipe(store, {
        uuid: "launch9",
        kind: "review-launch",
        sessionId: "s_review",
        toolUseId: "tu_l9",
        timestamp: at(-120),
        project: CLOUD,
        repo: "=example-org/meadow-muninn@cloud-x",
      });
      store.upsertLink({ toolUseId: "tu_l9", agentId: "ag_l9" });
      store.upsertReviewRun({
        agentId: "ag_l9",
        sessionId: "s_review",
        timestamp: at(-100),
        findingsCount: 1,
        empirical: true,
        verdictQuote: "Verdict: 1 finding",
        source: "handback",
        markersVersion: PIPELINE_MARKERS_VERSION,
      });
      const ledger = buildPipelineLedger(
        store.pipelineLedgerInput(SINCE, {
          // `repoUrls` alone: the ledger's own `canon` reads only aliases.
          repoUrls: { [CLOUD]: "example-org/meadow-muninn" },
          headRefs: [{ repo: "example-org/meadow-muninn", prNumber: 9, headRef: "cloud-x", mergedAt: new Date(T_MS + 5_000).toISOString() }],
        }),
      );
      expect(ledger.merges.map((m) => [m.repo, m.prNumber, m.review.verdicts])).toEqual([[CLOUD, 9, 1]]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("GET /api/pipeline reads the heads from a remote root's export", async () => {
    const dir = scratch();
    const store = new SqliteStore(join(dir, "s.db"), { host: "mini" });
    seed(store, [3546]);
    const remoteRoot = join(dir, "remote");
    mkdirSync(remoteRoot, { recursive: true });
    writeFileSync(join(remoteRoot, CONFIRM_EXPORT_FILE), exportFile([[3546, "feat-x"]]));
    const srv = await startServer({
      store,
      port: 0,
      host: "127.0.0.1",
      roots: [{ dir: remoteRoot, host: "macpro", remote: true }],
      rateLimitsDir: join(dir, "no-ratelimits"),
      heartbeatPath: null,
      repoPaths: REPO_PATHS,
      intervalMinutes: 600,
    });
    try {
      const r = await fetch(`http://127.0.0.1:${srv.port}/api/pipeline?since=${SINCE}`);
      const body = (await r.json()) as any;
      expect(body.merges.map((m: any) => [m.prNumber, m.review.verdicts])).toEqual([[3546, 1]]);
    } finally {
      srv.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
