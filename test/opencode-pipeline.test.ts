import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closedPort } from "./closed-port";
import { backfillOpencode, clearPipelineMarkers, readOpencodeBackfill, rebuildHosts } from "../scripts/backfill-pipeline";
import { readOpencodePipeline } from "../src/opencode-pipeline";
import { ingestOpencode } from "../src/opencode-scan";
import { buildPipelineLedger, renderPipelineMarkdown } from "../src/pipeline-ledger";
import { OPENCODE_GENERAL_REVIEW_CUTOFF, PIPELINE_MARKERS_VERSION } from "../src/pipeline-markers";
import type { IsProjectRoot } from "../src/project";
import { SqliteStore } from "../src/store";

/**
 * Markers v23 (round-12 R12-2): opencode `gh pr merge` calls, their `# gate:`
 * lines and results, and reviewer dispatches, through the Claude extractor.
 *
 * SYNTHETIC opencode database, built per test in the shapes the laptop's real
 * one carries (read 2026-10-02): a `bash` part holds the command, its output
 * and `metadata.exit` in one blob; a `task` part holds the child session in
 * `metadata.sessionId` and the child's report wrapped in `<task_result>`.
 */

const ROOTS: IsProjectRoot = (p) => p === "/repo/app" || p === "/repo/other";
const T0 = Date.UTC(2026, 8, 28, 17, 0, 0);

let dir: string;
let ocPath: string;
let db: Database;
let n = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-usage-opencode-pipeline-"));
  ocPath = join(dir, "opencode.db");
  db = new Database(ocPath, { create: true });
  db.exec(`CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text, title text,
                                 time_created int);
           CREATE TABLE message (id text PRIMARY KEY, session_id text, time_created int,
                                 time_updated int, data text);
           CREATE TABLE part (id text PRIMARY KEY, message_id text, session_id text,
                              time_created int, time_updated int, data text);`);
  session("ses_root", null, "/repo/app");
  n = 0;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function session(id: string, parent: string | null, directory: string, created = 0) {
  db.query("INSERT INTO session VALUES (?, ?, ?, ?, ?)").run(id, parent, directory, `title ${id}`, created);
}

/** One assistant message holding one tool part; returns the part id. */
function tool(
  sessionId: string,
  at: number,
  data: Record<string, unknown>,
  cwd = "/repo/app",
): string {
  n++;
  const msg = `msg_${String(n).padStart(4, "0")}`;
  const part = `prt_${String(n).padStart(4, "0")}`;
  db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
    msg,
    sessionId,
    at,
    at + 1000,
    JSON.stringify({ role: "assistant", path: { cwd, root: cwd }, time: { created: at } }),
  );
  db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(
    part,
    msg,
    sessionId,
    at,
    at + 1000,
    JSON.stringify({ type: "tool", ...data }),
  );
  return part;
}

function bash(
  sessionId: string,
  at: number,
  command: string,
  opts: { output?: string; exit?: number | null; status?: string; cwd?: string; workdir?: string } = {},
): string {
  return tool(
    sessionId,
    at,
    {
      tool: "bash",
      callID: `toolu_${at}`,
      state: {
        status: opts.status ?? "completed",
        input: { command, description: "x", ...(opts.workdir === undefined ? {} : { workdir: opts.workdir }) },
        output: opts.output ?? "",
        metadata: { exit: opts.exit === undefined ? 0 : opts.exit },
        time: { start: at, end: at + 4000 },
      },
    },
    opts.cwd,
  );
}

function task(
  sessionId: string,
  at: number,
  child: string,
  prompt: string,
  report: string,
  subagentType = "code-reviewer",
): string {
  return tool(sessionId, at, {
    tool: "task",
    callID: `toolu_task_${at}`,
    state: {
      status: "completed",
      input: { subagent_type: subagentType, prompt, description: "Review" },
      output: `<task id="${child}" state="completed">\n<task_result>\n${report}\n</task_result>\n</task>`,
      metadata: { sessionId: child, parentSessionId: sessionId },
      time: { start: at, end: at + 60_000 },
    },
  });
}

/**
 * What an opencode fork does to one part (read off the real `ses_f27ed79c…`
 * fork of `ses_f2c43ecf…`): the same blob — `callID` and `state.time` included
 * — under new `msg_`/`prt_` ids in the fork session, with `time_updated`
 * bumped to the fork's instant, so a windowed read sees the copy.
 */
function forkCopy(partId: string, forkSession: string, at: number): string {
  const row = db
    .query("SELECT p.data, m.data AS mdata FROM part p JOIN message m ON m.id = p.message_id WHERE p.id = ?")
    .get(partId) as { data: string; mdata: string };
  n++;
  const msg = `msg_${String(n).padStart(4, "0")}`;
  const part = `prt_${String(n).padStart(4, "0")}`;
  db.query("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(msg, forkSession, at, at, row.mdata);
  db.query("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(part, msg, forkSession, at, at, row.data);
  return part;
}

const GATED_MERGE =
  "# gate: Review floor: reviewed by 1 code-reviewer, empirical; split check: 1 PR — continuing because it is the only one\n" +
  'gh pr merge 41 -R acme/app --squash --subject "Fix it (#41)"';

const read = () => readOpencodePipeline(ocPath, { host: "macpro", isProjectRoot: ROOTS });
const kinds = (events: { kind: string }[]) => events.map((e) => e.kind).sort();

describe("readOpencodePipeline: merges", () => {
  test("a gated merge mints merge-cmd, its command gates and merge-ok, as opencode", () => {
    const id = bash("ses_root", T0, GATED_MERGE, { output: "✓ Squashed and merged" });
    const { events } = read();
    expect(kinds(events)).toEqual(["gate-review-floor", "gate-split-check", "merge-cmd", "merge-ok", "verb-flags"]);
    for (const e of events) {
      expect(e.provider).toBe("opencode");
      expect(e.sessionId).toBe("ses_root");
      expect(e.host).toBe("macpro");
      expect(e.toolUseId).toBe(id);
      expect(e.markersVersion).toBe(PIPELINE_MARKERS_VERSION);
    }
    const cmd = events.find((e) => e.kind === "merge-cmd")!;
    expect([cmd.prNumber, cmd.repo, cmd.project, cmd.timestamp]).toEqual([
      41,
      "acme/app",
      "/repo/app",
      new Date(T0).toISOString(),
    ]);
    // The result half is its own entry: a distinct uuid, stamped at the call's end.
    const ok = events.find((e) => e.kind === "merge-ok")!;
    expect([ok.uuid, ok.timestamp, ok.prNumber]).toEqual([
      `${id}/result`,
      new Date(T0 + 4000).toISOString(),
      41,
    ]);
  });

  test("a failed call keeps its command and mints no merge-ok", () => {
    bash("ses_root", T0, "gh pr merge 1 --squash", { exit: 1, output: "x" });
    bash("ses_root", T0 + 10, "gh pr merge 2 --squash", { status: "error", exit: 0 });
    // The shared failure-text veto, through the same extractor.
    bash("ses_root", T0 + 20, "gh pr merge 3 --squash", {
      output: "GraphQL: Pull request is not mergeable (mergePullRequest)",
    });
    // Still running: the command is known and its result is not.
    bash("ses_root", T0 + 30, "gh pr merge 4 --squash", { status: "running" });
    const { events } = read();
    expect(events.filter((e) => e.kind === "merge-cmd").map((e) => e.prNumber)).toEqual([1, 2, 3, 4]);
    expect(events.filter((e) => e.kind === "merge-ok")).toEqual([]);
  });

  test("a timed-out or user-aborted merge is no merge-ok (opencode says `completed`)", () => {
    // The three trailers the real database carries, each with `exit: null`.
    bash("ses_root", T0, "gh pr merge 5 --squash", {
      exit: null,
      output: "\n\n<bash_metadata>\nbash tool terminated command after exceeding timeout 120000 ms\n</bash_metadata>",
    });
    bash("ses_root", T0 + 10, "gh pr merge 6 --squash", {
      exit: null,
      output: "(no output)\n\n<shell_metadata>\nUser aborted the command\n</shell_metadata>",
    });
    bash("ses_root", T0 + 20, "gh pr merge 7 --squash", {
      exit: null,
      output:
        "(no output)\n\n<shell_metadata>\nshell tool terminated command after exceeding timeout 400000 ms. " +
        "If this command is expected to take longer and is not waiting for interactive input, retry with a " +
        "larger timeout value in milliseconds.\n</shell_metadata>",
    });
    const { events } = read();
    expect(events.filter((e) => e.kind === "merge-cmd").map((e) => e.prNumber)).toEqual([5, 6, 7]);
    expect(events.filter((e) => e.kind === "merge-ok")).toEqual([]);
  });

  test("each kill signal vetoes on its own: a null exit, or the trailer", () => {
    // A null exit with a clean-looking output: the process was killed.
    bash("ses_root", T0, "gh pr merge 8 --squash", { exit: null, output: "✓ Squashed and merged" });
    // No exit recorded at all, but the tool's own termination trailer.
    tool("ses_root", T0 + 10, {
      tool: "bash",
      callID: "toolu_noexit",
      state: {
        status: "completed",
        input: { command: "gh pr merge 9 --squash" },
        output: "\n<shell_metadata>\nUser aborted the command\n</shell_metadata>\n",
        metadata: {},
        time: { start: T0 + 10, end: T0 + 20 },
      },
    });
    const { events } = read();
    expect(events.filter((e) => e.kind === "merge-cmd").map((e) => e.prNumber)).toEqual([8, 9]);
    expect(events.filter((e) => e.kind === "merge-ok")).toEqual([]);
  });

  test("an absent exit, or a quoted trailer mid-output, still reads as merged", () => {
    tool("ses_root", T0, {
      tool: "bash",
      callID: "toolu_old",
      state: {
        status: "completed",
        input: { command: "gh pr merge 10 --squash" },
        output: "✓ Squashed and merged",
        time: { start: T0, end: T0 + 10 },
      },
    });
    bash("ses_root", T0 + 10, "gh pr merge 11 --squash", {
      output: "<shell_metadata>\nUser aborted the command\n</shell_metadata>\n✓ Squashed and merged",
    });
    expect(read().events.filter((e) => e.kind === "merge-ok").map((e) => e.prNumber)).toEqual([10, 11]);
  });

  test("a timeout trailer vetoes on its own, with a recorded zero exit", () => {
    // `exit: 0` leaves the trailer as the only kill signal, for both spellings.
    bash("ses_root", T0, "gh pr merge 12 --squash", {
      exit: 0,
      output: "\n<bash_metadata>\nbash tool terminated command after exceeding timeout 120000 ms\n</bash_metadata>",
    });
    bash("ses_root", T0 + 10, "gh pr merge 13 --squash", {
      exit: 0,
      output: "x\n<shell_metadata>\nshell tool terminated command after exceeding timeout 400000 ms.\n</shell_metadata>\n",
    });
    const { events } = read();
    expect(events.filter((e) => e.kind === "merge-cmd").map((e) => e.prNumber)).toEqual([12, 13]);
    expect(events.filter((e) => e.kind === "merge-ok")).toEqual([]);
  });

  test("a quoted kill block mid-output is no kill when a later block of the same spelling ends it", () => {
    bash("ses_root", T0, "gh pr merge 14 --squash", {
      output:
        "<shell_metadata>\nUser aborted the command\n</shell_metadata>\n✓ Squashed and merged\n" +
        "<shell_metadata>\noutput truncated\n</shell_metadata>",
    });
    // ...or a stray closing tag of the same spelling.
    bash("ses_root", T0 + 10, "gh pr merge 15 --squash", {
      output: "<bash_metadata>\nUser aborted the command\n</bash_metadata>\n✓ Squashed and merged\n</bash_metadata>",
    });
    expect(read().events.filter((e) => e.kind === "merge-ok").map((e) => e.prNumber)).toEqual([14, 15]);
  });

  test("the repo is the command's own cd, else the message's cwd", () => {
    bash("ses_root", T0, "cd /repo/other && gh pr merge 7 --squash");
    bash("ses_root", T0 + 10, "gh pr merge 8 --squash", { cwd: "/repo/other" });
    const merges = read().events.filter((e) => e.kind === "merge-cmd");
    expect(merges.map((e) => [e.prNumber, e.repo, e.project])).toEqual([
      [7, "/repo/other", "/repo/app"],
      [8, "/repo/other", "/repo/other"],
    ]);
  });

  test("a child session's merge mints nothing — main sessions only", () => {
    session("ses_child", "ses_root", "/repo/app");
    bash("ses_child", T0, GATED_MERGE);
    expect(read().events).toEqual([]);
  });

  test("a gate comment the hook would refuse is no gate, here as on the Claude side", () => {
    // `review-floor` is not one of the hook's four phrases.
    bash("ses_root", T0, "# gate: review-floor: reviewed by 2 finders\ngh pr merge 9 --squash");
    expect(kinds(read().events)).toEqual(["merge-cmd", "merge-ok", "verb-flags"]);
  });

  test("a leading `# verify:` line on a shell call is a statement, completed or errored; under `# gate:` a copy (v43)", () => {
    const line = "verify pass (acme/app#9 fix round 1, 1 items): 0 findings, 0 defects (0 injected) — red→green 1/1 — merging";
    const ran = bash("ses_root", T0, `# verify: ${line}\ntrue`);
    const failed = bash("ses_root", T0 + 1, `# verify: ${line}\nfalse`, { status: "error", exit: null });
    bash("ses_root", T0 + 2, `# gate: review floor: 2 finders\n# verify: ${line}\ngh pr merge 9 --squash`);
    const verify = read().events.filter((e) => e.kind === "gate-verify");
    expect(verify.map((e) => [e.toolUseId, e.quote, e.provider])).toEqual([
      [ran, line, "opencode"],
      [failed, line, "opencode"],
    ]);
  });

  test("the watermark windows the read, with the shared overlap", () => {
    bash("ses_root", T0, "gh pr merge 1 --squash");
    // Message time_updated is T0 + 1000: inside the hour's overlap, then past it.
    expect(readOpencodePipeline(ocPath, { host: "macpro", sinceTimeUpdated: T0 + 1000 }).events.length).toBe(3);
    expect(
      readOpencodePipeline(ocPath, { host: "macpro", sinceTimeUpdated: T0 + 1000 + 3_600_000 }).events,
    ).toEqual([]);
  });
});

describe("readOpencodePipeline: reviews", () => {
  const BRIEF = "You are an adversarial code reviewer. Review PR #41 in acme/app.";
  const REPORT = "## Findings\n1. a\n2. b\n\nVerdict: 2 findings — ran bun test";

  test("a reviewer task mints review-launch, links its child and reads its report", () => {
    session("ses_rev", "ses_root", "/repo/app");
    bash("ses_rev", T0 + 5, "bun test test/x.test.ts");
    const id = task("ses_root", T0, "ses_rev", BRIEF, REPORT);
    const { events, links, runs } = read();
    expect(events.map((e) => [e.kind, e.toolUseId, e.prNumber])).toEqual([["review-launch", id, 41]]);
    expect(links).toEqual([{ toolUseId: id, agentId: "ses_rev", agentType: "code-reviewer", description: "Review" }]);
    expect(runs.map((r) => [r.agentId, r.sessionId, r.findingsCount, r.empirical])).toEqual([
      ["ses_rev", "ses_root", 2, true],
    ]);
  });

  test("a child that ran nothing is not empirical", () => {
    session("ses_rev", "ses_root", "/repo/app");
    tool("ses_rev", T0 + 5, { tool: "read", state: { status: "completed", input: { filePath: "/repo/app/a" } } });
    task("ses_root", T0, "ses_rev", BRIEF, REPORT);
    expect(read().runs.map((r) => r.empirical)).toEqual([false]);
  });

  test("a verify-template brief launches for any agent type; its run is no fork and has no parent agent", () => {
    session("ses_rev", "ses_root", "/repo/app");
    const brief =
      "Review target: https://github.com/acme/app/pull/41\n\nAdversarial verify of P3 fix round 1 on acme/app #41.";
    const id = task("ses_root", T0, "ses_rev", brief, REPORT, "explore");
    const { events, runs } = read();
    expect(events.map((e) => [e.kind, e.toolUseId, e.prNumber, e.repo])).toEqual([
      ["review-launch", id, 41, "=acme/app"],
    ]);
    expect(runs.map((r) => [r.agentId, r.parentAgentId, r.isFork])).toEqual([["ses_rev", null, false]]);
  });

  test("D6: a review-role opener to a non-reviewer type launches nothing (v35)", () => {
    // `explore` at any time; `general` without a target line. No opencode
    // launch reads the frozen v34 classifier, however early.
    session("ses_rev", "ses_root", "/repo/app");
    task("ses_root", T0, "ses_rev", "You are an adversarial code reviewer. Review PR #41 in acme/app.", REPORT, "explore");
    task("ses_root", T0 + 1, "ses_rev2", BRIEF, REPORT, "general");
    expect(read()).toEqual({ events: [], runs: [], links: [] });
  });

  // D8: before `OPENCODE_GENERAL_REVIEW_CUTOFF`, a `general` launch whose
  // brief opens with a REAL target line is a review; after it, it is not.
  const D8_CUT = Date.parse(OPENCODE_GENERAL_REVIEW_CUTOFF);
  test.each<[string, string]>([
    ["a PR URL", "https://github.com/acme/app/pull/41"],
    ["owner/repo#N", "acme/app#41"],
    ["owner/repo@branch", "acme/app@fix-x"],
  ])("D8: a general launch with a %s target counts before the cut-off, not after", (_shape, ref) => {
    const brief = `Review target: ${ref}\n\nMap the diff and report.`;
    session("ses_rev", "ses_root", "/repo/app");
    const id = task("ses_root", D8_CUT - 60_000, "ses_rev", brief, REPORT, "general");
    // `<repo> #N` also keeps its `review-target-malformed` flag: D8 credits
    // the launch, it does not widen what the ledger associates.
    const launched = read().events.filter((e) => e.kind === "review-launch");
    expect(launched.map((e) => [e.kind, e.toolUseId])).toEqual([["review-launch", id]]);
    db.exec("DELETE FROM part; DELETE FROM message; DELETE FROM session WHERE id = 'ses_rev'");
    session("ses_rev", "ses_root", "/repo/app");
    task("ses_root", D8_CUT, "ses_rev", brief, REPORT, "general");
    expect(read()).toEqual({ events: [], runs: [], links: [] });
  });

  test.each(["none", "", "<PR URL>"])(
    "D8: a target line naming no target (%p) is no review, even before the cut-off",
    (ref) => {
      session("ses_rev", "ses_root", "/repo/app");
      task("ses_root", D8_CUT - 60_000, "ses_rev", `Review target: ${ref}\n\nMap the diff.`, REPORT, "general");
      expect(read()).toEqual({ events: [], runs: [], links: [] });
    },
  );

  test("D8 is for `general` only: an `explore` launch with a real target is no review", () => {
    session("ses_rev", "ses_root", "/repo/app");
    task("ses_root", D8_CUT - 60_000, "ses_rev", "Review target: acme/app#41\n\nMap the diff.", REPORT, "explore");
    expect(read()).toEqual({ events: [], runs: [], links: [] });
  });

  test("a report with no closing Verdict line is a review with no count (v29, E3)", () => {
    session("ses_rev", "ses_root", "/repo/app");
    task("ses_root", T0, "ses_rev", BRIEF, "## Findings\n1. a\n2. b\n3. c");
    expect(read().runs.map((r) => [r.findingsCount, r.verdictQuote])).toEqual([[null, "3. c"]]);
  });

  test("a non-review task launches nothing and links nothing", () => {
    task("ses_root", T0, "ses_x", "Map the gate-counting logic in this repo.", REPORT, "explore");
    expect(read()).toEqual({ events: [], runs: [], links: [] });
  });
});

describe("readOpencodePipeline: forks", () => {
  // A fork is a new ROOT session holding a copy of every part; the copy's call
  // started before the fork session existed.
  const FORK_AT = T0 + 86_400_000;
  const REPORT = "## Findings\n1. a\n\n## Verdict\n1 finding, 0 defects.";

  test("a forked merge reads once, under the session that ran it", () => {
    const id = bash("ses_root", T0, GATED_MERGE, { output: "merged" });
    session("ses_fork", null, "/repo/app", FORK_AT);
    forkCopy(id, "ses_fork", FORK_AT);
    const { events } = read();
    expect(kinds(events)).toEqual(["gate-review-floor", "gate-split-check", "merge-cmd", "merge-ok", "verb-flags"]);
    expect([...new Set(events.map((e) => `${e.sessionId} ${e.toolUseId}`))]).toEqual([`ses_root ${id}`]);
  });

  test("a forked reviewer launch launches, links and runs once", () => {
    session("ses_rev", "ses_root", "/repo/app");
    bash("ses_rev", T0 + 5, "bun test");
    const id = task("ses_root", T0, "ses_rev", "You are an adversarial code reviewer. Review PR #41.", REPORT);
    session("ses_fork", null, "/repo/app", FORK_AT);
    forkCopy(id, "ses_fork", FORK_AT);
    const { events, links, runs } = read();
    expect(events.map((e) => [e.kind, e.sessionId, e.toolUseId])).toEqual([["review-launch", "ses_root", id]]);
    expect(links.map((l) => [l.toolUseId, l.agentId])).toEqual([[id, "ses_rev"]]);
    expect(runs.map((r) => [r.agentId, r.sessionId])).toEqual([["ses_rev", "ses_root"]]);
  });

  test("a call the fork made itself still reads, under the fork", () => {
    session("ses_fork", null, "/repo/app", FORK_AT);
    bash("ses_fork", FORK_AT + 10, "gh pr merge 12 --squash", { output: "merged" });
    expect(read().events.map((e) => [e.kind, e.sessionId])).toEqual([
      ["merge-cmd", "ses_fork"],
      ["verb-flags", "ses_fork"],
      ["merge-ok", "ses_fork"],
    ]);
  });
});

describe("the store, the tick and the backfill", () => {
  function store(): SqliteStore {
    return new SqliteStore(join(dir, "usage.db"), {
      host: "macpro",
      knownHosts: ["mini", "macpro"],
      pathBase: dir,
    });
  }

  test("an ingest tick lands a merged, gated, reviewed opencode ledger row", () => {
    session("ses_rev", "ses_root", "/repo/app");
    bash("ses_rev", T0 + 5, "bun test");
    task("ses_root", T0, "ses_rev", "You are an adversarial code reviewer. Review PR #41.", "## Verdict\n0 findings.");
    bash("ses_root", T0 + 600_000, GATED_MERGE, { output: "merged" });
    const s = store();
    try {
      const first = ingestOpencode(s, ocPath, { host: "macpro", isProjectRoot: ROOTS });
      expect(first.skipped).toBeNull();
      expect(first.pipeline).toBe(5 + 1 + 1 + 1); // 5 merge events (verb-flags among them) + launch, link, run
      // A caught-up tick re-offers the overlap and writes nothing new.
      const count = () => (s.db.query("SELECT COUNT(*) AS n FROM pipeline_event").get() as { n: number }).n;
      const before = count();
      utimesSync(ocPath, 1_700_000_000, 1_700_000_000); // an unchanged file is not read at all
      expect(ingestOpencode(s, ocPath, { host: "macpro", isProjectRoot: ROOTS }).pipeline).toBe(first.pipeline);
      expect(count()).toBe(before);

      const ledger = buildPipelineLedger(s.pipelineLedgerInput(new Date(T0 - 3_600_000).toISOString()));
      expect(ledger.merges.map((m) => ({
        provider: m.provider,
        sessionId: m.sessionId,
        repo: m.repo,
        pr: m.prNumber,
        state: m.state,
        gatedBy: m.gatedBy,
        channel: m.gateChannel,
        verdicts: m.review.verdicts,
        silent: m.silentUnreviewed,
      }))).toEqual([
        {
          provider: "opencode",
          sessionId: "ses_root",
          repo: "acme/app",
          pr: 41,
          state: "merged",
          gatedBy: "gate",
          channel: "command",
          verdicts: 1,
          silent: false,
        },
      ]);
      // ...and the report's session cell names the provider.
      expect(renderPipelineMarkdown(ledger, { generatedAt: new Date(T0).toISOString(), sinceIso: new Date(T0 - 3_600_000).toISOString() })).toContain(
        "ses_root #1 · opencode |",
      );
    } finally {
      s.close();
    }
  });

  test("a fork later in the tick stream adds no row, and the backfill agrees", () => {
    const FORK_AT = T0 + 86_400_000;
    session("ses_rev", "ses_root", "/repo/app");
    bash("ses_rev", T0 + 5, "bun test");
    const launch = task("ses_root", T0, "ses_rev", "You are an adversarial code reviewer. Review PR #41.", "## Verdict\n0 findings.");
    const merge = bash("ses_root", T0 + 600_000, GATED_MERGE, { output: "merged" });
    const snapshot = (st: SqliteStore) => ({
      events: st.db.query("SELECT * FROM pipeline_event ORDER BY uuid, kind, seq").all(),
      links: st.db.query("SELECT * FROM agent_links ORDER BY tool_use_id").all(),
      runs: st.db.query("SELECT * FROM review_run ORDER BY agent_id").all(),
    });
    const tick = store();
    const fresh = new SqliteStore(join(dir, "fresh.db"), { host: "macpro", knownHosts: ["mini", "macpro"], pathBase: dir });
    try {
      ingestOpencode(tick, ocPath, { host: "macpro", isProjectRoot: ROOTS });
      const beforeFork = snapshot(tick);
      // The fork happens a day later and bumps time_updated on every copy.
      session("ses_fork", null, "/repo/app", FORK_AT);
      forkCopy(launch, "ses_fork", FORK_AT);
      forkCopy(merge, "ses_fork", FORK_AT);
      ingestOpencode(tick, ocPath, { host: "macpro", isProjectRoot: ROOTS });
      expect(snapshot(tick)).toEqual(beforeFork);
      // A whole-database backfill (a --rebuild's re-derivation) lands the same rows.
      backfillOpencode(fresh, readOpencodeBackfill({ path: ocPath, host: "macpro" }, ROOTS));
      expect(snapshot(fresh)).toEqual(beforeFork);
      expect(beforeFork.events.length).toBe(6);
    } finally {
      tick.close();
      fresh.close();
    }
  });

  test("a store failure is loud: the pipeline write is outside the soft-failure catch", () => {
    bash("ses_root", T0, GATED_MERGE, { output: "merged" });
    const s = store();
    const warned: string[] = [];
    try {
      s.upsertPipelineEvent = () => {
        throw new Error("store refused the row");
      };
      expect(() =>
        ingestOpencode(s, ocPath, { host: "macpro", isProjectRoot: ROOTS, warn: (l) => warned.push(l) }),
      ).toThrow(/store refused the row/);
      expect(warned).toEqual([]);
    } finally {
      s.close();
    }
  });

  test("the backfill re-derives the opencode rows a rebuild deleted, identically", () => {
    bash("ses_root", T0, GATED_MERGE, { output: "merged" });
    const s = store();
    try {
      const rows = () =>
        s.db.query("SELECT * FROM pipeline_event ORDER BY uuid, kind").all();
      const src = { path: ocPath, host: "macpro" };
      expect(backfillOpencode(s, readOpencodeBackfill(src))).toEqual({ events: 5, inserted: 5, runs: 0 });
      const first = rows();
      expect(clearPipelineMarkers(s, ["macpro"]).events).toBe(5);
      expect(backfillOpencode(s, readOpencodeBackfill(src))!.inserted).toBe(5);
      expect(rows()).toEqual(first);
      const absent = readOpencodeBackfill({ path: join(dir, "absent.db"), host: "macpro" });
      expect(absent).toMatchObject({ skipped: expect.stringContaining("no opencode database") });
      expect(backfillOpencode(s, absent)).toBeNull();
      expect(readOpencodeBackfill(null)).toBeNull();
      expect(backfillOpencode(s, null)).toBeNull();
    } finally {
      s.close();
    }
  });
});

describe("--rebuild and an opencode database it cannot read", () => {
  /**
   * Seed a usage DB with this opencode database's rows, then run the real CLI's
   * `--force --rebuild` with `opencodeDb` pointing at `ocSource`. Returns the
   * process and the opencode row count before and after.
   */
  function rebuildAgainst(ocSource: string) {
    bash("ses_root", T0, GATED_MERGE, { output: "merged" });
    const dbPath = join(dir, "usage.db");
    const projects = join(dir, "projects");
    mkdirSync(projects);
    const seed = new SqliteStore(dbPath, { host: "macpro" });
    backfillOpencode(seed, readOpencodeBackfill({ path: ocPath, host: "macpro" }));
    const count = (st: SqliteStore) =>
      (st.db.query("SELECT COUNT(*) AS n FROM pipeline_event WHERE provider = 'opencode'").get() as { n: number }).n;
    const before = count(seed);
    seed.close();
    const cfgPath = join(dir, "cfg.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({ db: dbPath, localRoot: projects, localHost: "macpro", opencodeDb: ocSource }),
    );
    const proc = Bun.spawnSync({
      cmd: [
        process.execPath,
        "run",
        join(import.meta.dir, "..", "scripts", "backfill-pipeline.ts"),
        "--config",
        cfgPath,
        "--force",
        "--rebuild",
        "--port",
        String(closedPort()),
      ],
    });
    const after = new SqliteStore(dbPath, { host: "macpro" });
    try {
      return { proc, before, after: count(after) };
    } finally {
      after.close();
    }
  }

  test("the delete set carries the opencode host, even when no root carries it", () => {
    const read = { events: [], runs: [], links: [] };
    expect(rebuildHosts(["laptop"], { source: { path: ocPath, host: "macpro" }, read })).toEqual(["laptop", "macpro"]);
    expect(rebuildHosts(["macpro"], { source: { path: ocPath, host: "macpro" }, read })).toEqual(["macpro"]);
    expect(rebuildHosts(["laptop"], null)).toEqual(["laptop"]);
  });

  test("a configured database that is absent refuses the rebuild before the delete", () => {
    const r = rebuildAgainst(join(dir, "gone.db"));
    expect(r.before).toBe(5);
    expect(r.proc.exitCode).toBe(1);
    expect(r.proc.stderr.toString()).toMatch(/--rebuild refused.*no opencode database/s);
    expect(r.after).toBe(r.before);
  });

  test("a WAL-mode copy without its sidecars refuses the rebuild before the delete", () => {
    // A cleanly-closed WAL database: the header says WAL, the -shm is gone, and
    // a read-only open cannot recover it.
    const walPath = join(dir, "wal.db");
    const w = new Database(walPath, { create: true });
    w.exec("PRAGMA journal_mode = WAL");
    w.exec("CREATE TABLE session (id text, parent_id text, directory text, title text, time_created int)");
    w.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    w.close();
    for (const sidecar of [`${walPath}-wal`, `${walPath}-shm`]) rmSync(sidecar, { force: true });
    // Linux opens this state fine, so make the file unreadable there.
    if (process.platform !== "darwin") chmodSync(walPath, 0);
    expect(() => readOpencodePipeline(walPath, { host: "macpro" })).toThrow(/-wal\/-shm sidecars/);
    const r = rebuildAgainst(walPath);
    expect(r.proc.exitCode).toBe(1);
    expect(r.proc.stderr.toString()).toMatch(/--rebuild refused.*-wal\/-shm sidecars/s);
    expect(r.after).toBe(r.before);
  });
});

describe("migration 17 (pipeline-event-provider, markers v23)", () => {
  test("a v16 database gains the column, keeps its rows as claude, and the views carry it", () => {
    const p = join(dir, "v16.db");
    const s0 = new SqliteStore(p, { host: "h" });
    s0.upsertPipelineEvent({
      sessionId: "s",
      uuid: "u",
      toolUseId: "t",
      seq: 0,
      timestamp: "2026-09-20T10:00:00.000Z",
      project: "/repo/app",
      kind: "merge-cmd",
      prNumber: 5,
      repo: "/repo/app",
      quote: "gh pr merge 5",
      markersVersion: 18,
    });
    // Rewind to the v16 schema: views first, since they name the column.
    s0.db.exec("DROP VIEW pipeline_merge_event; DROP VIEW pipeline_gate_event");
    s0.db.exec("ALTER TABLE pipeline_event DROP COLUMN provider");
    s0.db.exec("PRAGMA user_version = 16");
    s0.close();

    const s = new SqliteStore(p, { host: "h" });
    try {
      expect(
        (s.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
      ).toBe(SqliteStore.latestVersion());
      expect(SqliteStore.migrationNames()[16]).toBe("pipeline-event-provider");
      expect(s.db.query("SELECT provider FROM pipeline_merge_event").all()).toEqual([{ provider: "claude" }]);
      expect(s.pipelineLedgerInput("2026-09-20T00:00:00.000Z").merges.map((m) => m.provider)).toEqual(["claude"]);
    } finally {
      s.close();
    }
  });
});
