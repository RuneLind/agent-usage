// Markers v27 (round-13 R13-1, rulings C4 and C6): literal merge verbs, the
// queued state, and background merges resolved order-free by the view.

import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageScanner, makeScanner } from "../src/scan";
import { SqliteStore } from "../src/store";
import {
  mergeResultFails,
  mergeVerbsOf,
  newPipelineScanState,
  pipelineEventsFromEntry,
  type PipelineEvent,
} from "../src/pipeline-markers";
import { buildPipelineLedger, confirmFor, type LedgerConfirm } from "../src/pipeline-ledger";
import mergeVerbCases from "./fixtures/merge-verb-cases.json";
import mergeResultCases from "./fixtures/merge-result-cases.json";

const ctx = { sourceFile: "probe", isProjectRoot: (p: string) => p === "/src/mine", fallbackProject: "/src/mine", host: "h" };
const SID = "a1b2c3d4-0000-4000-8000-000000000027";
let n = 0;
const T0 = Date.parse("2026-10-03T15:00:00.000Z");
const at = (k: number) => new Date(T0 + k * 1000).toISOString();

const bash = (id: string, command: string, k = n) => ({
  type: "assistant",
  uuid: `a-${id}-${k}`,
  timestamp: at(k),
  sessionId: SID,
  cwd: "/src/mine",
  message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
});
const result = (id: string, content: string, k = n, extra: Record<string, unknown> = {}) => ({
  type: "user",
  uuid: `r-${id}-${k}`,
  timestamp: at(k),
  sessionId: SID,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...extra }] },
});
const notification = (task: string, toolUseId: string, status: string, code: number, k = n) => ({
  type: "attachment",
  uuid: `n-${task}-${k}`,
  timestamp: at(k),
  sessionId: SID,
  attachment: {
    type: "queued_command",
    commandMode: "task-notification",
    prompt:
      `<task-notification>\n<task-id>${task}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n` +
      `<status>${status}</status>\n<summary>Background command "x" ${status} (exit code ${code})</summary>\n</task-notification>`,
  },
});
const bgStarted = (task: string) =>
  `Command running in background with ID: ${task}. Output is being written to: /tmp/x/tasks/${task}.output. You will be notified when it completes.`;

/** Every event a list of entries yields through one scan state, in order. */
const run = (entries: unknown[]): PipelineEvent[] => {
  const state = newPipelineScanState();
  return entries.flatMap((e) => pipelineEventsFromEntry(e, ctx, state));
};
const kinds = (evs: PipelineEvent[]) => evs.filter((e) => e.kind.startsWith("merge")).map((e) => `${e.kind}:${e.toolUseId}`);

// The merge-gate hook reads the same table (merge-gate-deny.test.py): a merge
// whose result fails here does not count toward its split check.
describe("the shared result table (test/fixtures/merge-result-cases.json)", () => {
  for (const c of mergeResultCases as { text: string; api: boolean; fails: boolean; note: string }[]) {
    test(`${c.fails ? "fails" : "lands"}: ${c.note}`, () => {
      expect(mergeResultFails(c.text, c.api)).toBe(c.fails);
      const cmd = c.api ? "gh api -X PUT repos/o/r/pulls/5/merge 2>&1 | tail -3" : "gh pr merge 5 --squash 2>&1 | tail -3";
      const evs = run([bash("tu_r", cmd, 0), result("tu_r", c.text, 1)]);
      expect(kinds(evs).includes("merge-ok:tu_r")).toBe(!c.fails);
    });
  }
});

describe("the shared case table (test/fixtures/merge-verb-cases.json)", () => {
  for (const c of mergeVerbCases as { command: string; isMerge: boolean; repo: string | null; pr: number | null; note: string }[]) {
    test(`${c.isMerge ? "merge" : "no merge"}: ${c.note}`, () => {
      const m = run([bash("tu_t", c.command, 0)]).find((e) => e.kind === "merge-cmd");
      expect(!!m).toBe(c.isMerge);
      expect(mergeVerbsOf(c.command).length > 0).toBe(c.isMerge);
      if (!m) return;
      expect(m.prNumber).toBe(c.pr);
      if (c.repo !== null) expect(m.repo).toBe(c.repo);
    });
  }

  // #19: the copy-command test read each option's word two ways, ran into the
  // regex engine's step limit and answered "no copy" for the whole command.
  test.each(["env -a ", "xargs -n 1 ", "timeout -k 1 "])("a compose after 30 `%s` pairs is still read", (pair) => {
    const evs = run([bash("tu_c", `${pair.repeat(30)}gh pr view 5; pbcopy <<'EOF'\nFix the thing (#5)\nEOF`, 0)]);
    expect(evs.filter((e) => e.kind === "squash-composed").map((e) => e.prNumber)).toEqual([5]);
  });

  // Unguarded, the copy-command regex runs into that step limit here, for seconds.
  test("a long command with no copy word never reaches the copy-command regex", () => {
    const started = performance.now();
    expect(run([bash("tu_n", `${"env -a ;".repeat(4000)}\ntrue`, 0)]).filter((e) => e.kind === "squash-composed")).toEqual([]);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("queued merges mint merge-queued, not merge-ok", () => {
  test("gh's merge-queue notice (meadow-api #3543)", () => {
    const evs = run([
      bash("tu_q", "gh pr merge 3543 -R example-org/meadow-api --squash 2>&1 | tail -2", 1),
      result("tu_q", '! The merge strategy for master is set by the merge queue\n{"isInMergeQueue":true}', 2),
    ]);
    expect(kinds(evs)).toEqual(["merge-cmd:tu_q", "merge-queued:tu_q"]);
    expect(evs.find((e) => e.kind === "merge-queued")!.prNumber).toBe(3543);
  });

  test("--auto, and the enqueue mutation's own response (#365)", () => {
    expect(kinds(run([bash("tu_a", "gh pr merge 5 --auto --squash", 1), result("tu_a", "", 2)]))).toEqual([
      "merge-cmd:tu_a",
      "merge-queued:tu_a",
    ]);
    const enq =
      "PRID=$(gh pr view 365 -R example-org/meadow-e2e-tests --json id --jq .id); gh api graphql " +
      "-f query='mutation($id: ID!) { enqueuePullRequest(input: {pullRequestId: $id}) { mergeQueueEntry { position state } } }' -f id=\"$PRID\"";
    const evs = run([bash("tu_e", enq, 1), result("tu_e", '{"data":{"enqueuePullRequest":{"mergeQueueEntry":{"position":1,"state":"QUEUED"}}}}', 2)]);
    expect(kinds(evs)).toEqual(["merge-cmd:tu_e", "merge-queued:tu_e"]);
    expect(evs.filter((e) => e.kind.startsWith("merge")).map((e) => [e.prNumber, e.repo])).toEqual([
      [365, "example-org/meadow-e2e-tests"],
      [365, "example-org/meadow-e2e-tests"],
    ]);
  });

  test("a GraphQL error is no merge-ok; a mergePullRequest that answers is", () => {
    const q = "gh api graphql -f query='mutation { mergePullRequest(input:{pullRequestId:\"X\"}) { clientMutationId } }'";
    expect(kinds(run([bash("tu_f", q, 1), result("tu_f", '{"errors":[{"message":"no"}]}', 2)]))).toEqual(["merge-cmd:tu_f"]);
    expect(kinds(run([bash("tu_o", q, 1), result("tu_o", '{"data":{"mergePullRequest":{"clientMutationId":null}}}', 2)]))).toEqual([
      "merge-cmd:tu_o",
      "merge-ok:tu_o",
    ]);
  });

});

describe("help (C4): only the bare probe is no merge", () => {
  test("the 10-03 probe mints nothing; a value flag swallowing --help is a merge", () => {
    expect(kinds(run([bash("tu_p", 'gh pr merge --help 2>&1 | grep -i -A2 "queue" | head -20', 1)]))).toEqual([]);
    expect(kinds(run([bash("tu_b", "gh pr merge 5 --squash --body --help", 1)]))).toEqual(["merge-cmd:tu_b"]);
  });

  test("gh's usage text in a help form's result is no merge-ok", () => {
    const evs = run([bash("tu_u", "gh pr merge --help=true --help=false", 1), result("tu_u", "Usage:  gh pr merge [<number>] [flags]", 2)]);
    expect(kinds(evs)).toEqual(["merge-cmd:tu_u"]);
  });
});

describe("background merges (#3545, #281)", () => {
  const cmd = "gh pr merge 3545 -R example-org/meadow-api --squash 2>&1 | tail -1; echo e2e-run=1";

  test("the background result is merge-bg, not merge-ok", () => {
    const evs = run([bash("tu_bg", cmd, 1), result("tu_bg", bgStarted("bgx"), 2)]);
    expect(kinds(evs)).toEqual(["merge-cmd:tu_bg", "merge-bg:tu_bg"]);
  });

  test("#3545: the notification's exit 0 and the read's queue notice are both recorded", () => {
    const evs = run([
      bash("tu_bg", cmd, 1),
      result("tu_bg", bgStarted("bgx"), 2),
      notification("bgx", "tu_bg", "completed", 0, 3),
      bash("tu_cat", "cat /tmp/x/tasks/bgx.output", 4),
      result("tu_cat", "! The merge strategy for master is set by the merge queue\ne2e-run=1\n\n[exited with code 0]", 5),
    ]);
    expect(kinds(evs)).toEqual(["merge-cmd:tu_bg", "merge-bg:tu_bg", "merge-ok:tu_bg", "merge-queued:tu_bg"]);
  });

  test("#281: a notification alone ends it as merge-ok; a failed status or exit code does not", () => {
    const base = [bash("tu_bg", cmd, 1), result("tu_bg", bgStarted("bgx"), 2)];
    expect(kinds(run([...base, notification("bgx", "tu_bg", "completed", 0, 3)])).at(-1)).toBe("merge-ok:tu_bg");
    expect(kinds(run([...base, notification("bgx", "tu_bg", "failed", 1, 3)])).at(-1)).toBe("merge-bg:tu_bg");
    expect(kinds(run([...base, notification("bgx", "tu_bg", "completed", 1, 3)])).at(-1)).toBe("merge-bg:tu_bg");
  });

  test("only the harness's own entries count as a notification", () => {
    const typed = {
      type: "user",
      uuid: "typed",
      timestamp: at(3),
      sessionId: SID,
      promptSource: "typed",
      message: { role: "user", content: notification("bgx", "tu_bg", "completed", 0).attachment.prompt },
    };
    const evs = run([bash("tu_bg", cmd, 1), result("tu_bg", bgStarted("bgx"), 2), typed]);
    expect(kinds(evs).at(-1)).toBe("merge-bg:tu_bg");
    const system = { ...typed, uuid: "system", promptSource: "system" };
    expect(kinds(run([bash("tu_bg", cmd, 1), result("tu_bg", bgStarted("bgx"), 2), system])).at(-1)).toBe("merge-ok:tu_bg");
  });

  test("a read before the task finished records nothing; a failure read records merge-failed", () => {
    const base = [bash("tu_bg", cmd, 1), result("tu_bg", bgStarted("bgx"), 2), bash("tu_cat", "tail /tmp/x/tasks/bgx.output", 3)];
    expect(kinds(run([...base, result("tu_cat", "still waiting", 4)])).at(-1)).toBe("merge-bg:tu_bg");
    expect(kinds(run([...base, result("tu_cat", "GraphQL: Pull request is not mergeable", 4)])).at(-1)).toBe("merge-failed:tu_bg");
  });
});

/** The transcript below written whole, and one line per scan increment: the rows must agree. */
describe("rebuild equals incremental (SQLite sinks, the view's answer)", () => {
  const lines = [
    bash("tu_bg", "gh pr merge 3545 -R example-org/meadow-api --squash 2>&1 | tail -1; echo e2e-run=1", 1),
    result("tu_bg", bgStarted("bgx"), 2),
    bash("tu_cat", "cat /tmp/x/tasks/bgx.output", 3),
    notification("bgx", "tu_bg", "completed", 0, 4),
    result("tu_cat", "! The merge strategy for master is set by the merge queue\ne2e-run=1\n\n[exited with code 0]", 5),
    bash("tu_281", "gh pr merge 281 -R example-org/meadow-e2e-tests --squash", 6),
    result("tu_281", bgStarted("bgy"), 7),
    notification("bgy", "tu_281", "completed", 0, 8),
    bash("tu_q", "gh pr merge 3543 -R example-org/meadow-api --squash", 9),
    result("tu_q", "! The merge strategy for master is set by the merge queue", 10),
  ].map((e) => JSON.stringify(e));

  const states = (store: SqliteStore) =>
    store.db
      .query(
        "SELECT tool_use_id AS id, pr_number AS pr, merge_ok AS ok, merge_queued AS queued FROM pipeline_merge_event ORDER BY id",
      )
      .all();
  const rows = (store: SqliteStore) =>
    store.db.query("SELECT uuid, kind, tool_use_id AS id, seq FROM pipeline_event ORDER BY uuid, kind, id, seq").all();

  const scanArm = (cuts: number[]) => {
    const dir = mkdtempSync(join(tmpdir(), "cu-v27-"));
    const store = new SqliteStore(join(dir, "s.db"), { host: "h" });
    const proj = join(dir, "tree", "-src-mine");
    mkdirSync(proj, { recursive: true });
    const file = join(proj, `${SID}.jsonl`);
    const scanner = makeScanner(store, (p) => p === "/src/mine");
    let from = 0;
    let bump = 0;
    for (const cut of [...cuts, lines.length]) {
      const chunk = lines.slice(from, cut).map((l) => l + "\n").join("");
      if (from === 0) writeFileSync(file, chunk);
      else appendFileSync(file, chunk);
      const t = new Date(Date.now() + ++bump * 5_000);
      utimesSync(file, t, t);
      scanner.scan([{ dir: join(dir, "tree"), host: "h" }]);
      from = cut;
    }
    const out = { states: states(store), rows: rows(store) };
    store.close();
    rmSync(dir, { recursive: true, force: true });
    return out;
  };

  test("whole read: #3545 queued, #281 merged, #3543 queued", () => {
    expect(scanArm([]).states).toEqual([
      { id: "tu_281", pr: 281, ok: 1, queued: 0 },
      { id: "tu_bg", pr: 3545, ok: 0, queued: 1 },
      { id: "tu_q", pr: 3543, ok: 0, queued: 1 },
    ]);
  });

  test("a failure read outranks a queue read, in either order", () => {
    const base = [
      bash("tu_f", "gh pr merge 9 -R o/r --squash", 1),
      result("tu_f", bgStarted("bgf"), 2),
      bash("tu_r1", "cat /tmp/x/tasks/bgf.output", 3),
      bash("tu_r2", "cat /tmp/x/tasks/bgf.output", 4),
    ];
    const queue = "! The merge strategy for main is set by the merge queue";
    const fail = "GraphQL: Pull request is not mergeable (mergePullRequest)";
    for (const [a, b] of [[queue, fail], [fail, queue]]) {
      const dir = mkdtempSync(join(tmpdir(), "cu-v27f-"));
      const store = new SqliteStore(join(dir, "s.db"), { host: "h" });
      try {
        const proj = join(dir, "tree", "-src-mine");
        mkdirSync(proj, { recursive: true });
        const all = [...base, result("tu_r1", a!, 5), result("tu_r2", b!, 6)];
        writeFileSync(join(proj, `${SID}.jsonl`), all.map((e) => JSON.stringify(e) + "\n").join(""));
        makeScanner(store, (p) => p === "/src/mine").scan([{ dir: join(dir, "tree"), host: "h" }]);
        expect(store.db.query("SELECT merge_ok AS ok, merge_queued AS queued FROM pipeline_merge_event").all()).toEqual([
          { ok: 0, queued: 0 },
        ]);
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("the Map sink seeds a background merge like the SQLite statement", () => {
    const dir = mkdtempSync(join(tmpdir(), "cu-v27m-"));
    try {
      const proj = join(dir, "-src-mine");
      mkdirSync(proj, { recursive: true });
      const file = join(proj, `${SID}.jsonl`);
      // Cut AFTER the notification: its `merge-ok` is stored, and the
      // background merge must still be seeded for the output read's result.
      writeFileSync(file, lines.slice(0, 4).map((l) => l + "\n").join(""));
      const scanner = new UsageScanner({ isProjectRoot: (p) => p === "/src/mine" });
      scanner.scan([{ dir, host: "h" }]);
      appendFileSync(file, lines.slice(4).map((l) => l + "\n").join(""));
      const t = new Date(Date.now() + 5_000);
      utimesSync(file, t, t);
      scanner.scan([{ dir, host: "h" }]);
      const bg = [...scanner.pipelineEvents.values()].filter((e) => e.toolUseId === "tu_bg").map((e) => e.kind).sort();
      expect(bg).toEqual(["merge-bg", "merge-cmd", "merge-ok", "merge-queued", "verb-flags"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the ledger: queued rows, and what confirms them", () => {
  const ev = (over: Record<string, unknown>) => ({
    host: "h",
    sessionId: SID,
    uuid: `u-${++n}`,
    toolUseId: `tu-${n}`,
    seq: 0,
    timestamp: "2026-10-03T15:24:39.000Z",
    project: "/src/mine",
    kind: "merge-cmd",
    prNumber: 3543,
    repo: "example-org/meadow-api",
    quote: "gh pr merge 3543 -R example-org/meadow-api --squash",
    ...over,
  });
  const confirm = (over: Partial<LedgerConfirm>): LedgerConfirm => ({
    project: "example-org/meadow-api",
    prNumber: 3543,
    sha: "abc1234",
    subject: "TEK Scratch merge queue acceptance (#3543)",
    confirmedAt: "2026-10-03T16:00:00.000Z",
    source: "remote-gh",
    ...over,
  });
  const ledger = (events: object[], confirms: LedgerConfirm[] = []) =>
    buildPipelineLedger({
      merges: events as never,
      gates: [],
      reviewTyped: [],
      reviews: [],
      confirms,
      campaignSessions: new Set(),
    });
  const ledgerState = (events: object[], confirms: LedgerConfirm[] = []) =>
    ledger(events, confirms).merges.map((m) => m.state);

  test("a queued row reads queued, and the compliance counts it apart", () => {
    const l = ledger([ev({ mergeQueued: 1 })]);
    expect(l.merges.map((m) => m.state)).toEqual(["queued"]);
    expect([l.compliance.mergeQueued, l.compliance.mergeUnconfirmed, l.compliance.landed]).toEqual([1, 0, 0]);
  });

  test("a confirmation after the enqueue lands it; one filed before does not", () => {
    expect(ledgerState([ev({ mergeQueued: 1 })], [confirm({})])).toEqual(["merged"]);
    expect(ledgerState([ev({ mergeQueued: 1 })], [confirm({ confirmedAt: "2026-03-01T00:00:00.000Z" })])).toEqual(["queued"]);
  });

  test("the loose subject check holds a queued row with a subject", () => {
    const row = {
      repo: "example-org/meadow-api",
      prNumber: 3543,
      subject: "Add the widget exporter (#3543)",
      mergeQueued: true,
      queuedMs: Date.parse("2026-10-03T15:24:39.000Z"),
      subjects: ["Add the widget exporter (#3543)"],
    };
    const index = { byKey: new Map([["example-org/meadow-api\x1f3543", confirm({ subject: "Fix typo in README (#3543)" })]]), bySubject: new Map(), repos: new Set<string>() };
    expect(confirmFor(index as never, row, true)).toBeNull();
    index.byKey.set("example-org/meadow-api\x1f3543", confirm({ subject: "Add the widget exporter for real (#3543)" }));
    expect(confirmFor(index as never, row, true)).not.toBeNull();
  });

  test("another attempt that merged outright outranks the queue", () => {
    expect(ledgerState([ev({ mergeQueued: 1 }), ev({ mergeOk: 1, timestamp: "2026-10-03T15:30:00.000Z" })])).toEqual(["merged"]);
  });
});
