/**
 * v45: a rebuild or class check stated as a leading comment on a Bash command.
 * Claude Code can store prose between tool calls only as a paraphrase, which
 * lost 24 rebuild checks in one audit window; a call is stored word for word.
 * What the lines do to a `# verify:` line beside them is in the table the hook
 * shares, `fixtures/verify-answer-cases.json`.
 */
import { describe, expect, test } from "bun:test";
import { MAX_NOTIFICATION_LEN } from "../src/parse";
import { buildPipelineLedger } from "../src/pipeline-ledger";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import { SqliteStore } from "../src/store";

const ctx = { sourceFile: "probe", isProjectRoot: (p: string) => p === "/src/mine", fallbackProject: "/src/mine", host: "h" };
const at = (sec: number) => new Date(Date.parse("2027-01-02T09:00:00.000Z") + sec * 1000).toISOString();
const entry = (content: unknown[], sec = 0) => ({
  type: "assistant", uuid: `u-${sec}`, timestamp: at(sec), sessionId: "s-1", cwd: "/src/mine", message: { role: "assistant", content },
});
const bash = (command: string, id = "t1") => [{ type: "tool_use", id, name: "Bash", input: { command } }];
const prose = (text: string) => [{ type: "text", text }];
const events = (content: unknown[]) => pipelineEventsFromEntry(entry(content), ctx, newPipelineScanState());
const minted = (content: unknown[]) =>
  events(content).filter((e) => e.kind === "rebuild-check" || e.kind === "class-check").map((e) => [e.kind, e.quote]);

const REBUILD = "rebuild check: PR 3 — 6 decisions, 0 slice-changing — patching because S = 0";
const CLASS = "class check: round 3 on the lexer — enumerating the state space";
const VERIFY = "verify pass (P3 fix round 1, 2 items): 0 findings, 0 defects (0 injected) — red→green 2/2 — merging";
const GATE = "# gate: review floor: code-reviewer agent (empirical: bun test) — CI green";

describe("a rebuild or class check on a command", () => {
  test.each([
    ["a rebuild check", `# ${REBUILD}\ntrue`, [["rebuild-check", REBUILD]]],
    ["a class check, capitalised", `#Class check: round 3 on the lexer — deferring to follow-up, merging\ntrue`, [["class-check", "Class check: round 3 on the lexer — deferring to follow-up, merging"]]],
    ["a Norwegian one", "# klassesjekk: runde 3 på lekseren — enumererer tilstandene\ntrue", [["class-check", "klassesjekk: runde 3 på lekseren — enumererer tilstandene"]]],
    ["a Norwegian one, definite form", "# klassesjekken: runde 3 på lekseren — enumererer tilstandene\ntrue", [["class-check", "klassesjekken: runde 3 på lekseren — enumererer tilstandene"]]],
    ["one spaced with tabs and blanks", `\t#\t${REBUILD.replace("rebuild check", "rebuild \tcheck")}\ntrue`, [["rebuild-check", REBUILD.replace("rebuild check", "rebuild \tcheck")]]],
    ["the comment alone", `# ${REBUILD}`, [["rebuild-check", REBUILD]]],
    ["a doubled label", `# rebuild check: ${REBUILD}\ntrue`, [["rebuild-check", `rebuild check: ${REBUILD}`]]],
    ["both, among verify lines and a blank line", `\n# ${CLASS}\n# verify: ${VERIFY}\n\n# ${REBUILD}\ntrue`, [["class-check", CLASS], ["rebuild-check", REBUILD]]],
    ["two of one kind", `# ${REBUILD}\n# ${REBUILD.replace("PR 3", "PR 4")}\ntrue`, [["rebuild-check", REBUILD], ["rebuild-check", REBUILD.replace("PR 3", "PR 4")]]],
    ["above a gate line", `# ${REBUILD}\n${GATE}\ngh pr merge 5 --squash`, [["rebuild-check", REBUILD]]],
  ])("mints %s", (_, command, want) => {
    expect(minted(bash(command))).toEqual(want);
  });

  test.each([
    ["under a gate line", `${GATE}\n# ${REBUILD}\ngh pr merge 5 --squash`],
    ["inside a gate line", `${GATE}; ${REBUILD}\ngh pr merge 5 --squash`],
    ["under another comment", `# run the suite\n# ${REBUILD}\nbun test`],
    ["after a command", `true\n# ${REBUILD}`],
    ["on the command's own line", `true # ${REBUILD}`],
    ["in a heredoc", `cat <<'EOF'\n# ${REBUILD}\nEOF`],
    ["in bold", `# **${REBUILD}**\ntrue`],
    ["with a bold label", `# **rebuild check:**${REBUILD.slice(14)}\ntrue`],
    ["in backticks", `# \`${REBUILD}\`\ntrue`],
    ["behind a bullet", `# - ${REBUILD}\ntrue`],
    ["with two hashes", `## ${REBUILD}\ntrue`],
    ["wrapped before its decision", `# ${REBUILD.replace(", 0", ",\n# 0")}\ntrue`],
    ["the rebuild template", "# rebuild check: PR N — D decisions, S slice-changing — rebuilding because …\ntrue"],
    ["the class template", "# class check: round 3 on <surface> — enumerating the state space\ntrue"],
    ["no S", "# rebuild check: PR 3 — 6 decisions — patching\ntrue"],
    ["no decision", "# class check: round 3 on the lexer\ntrue"],
    ["past the part of a long command that is read", `${"\n".repeat(MAX_NOTIFICATION_LEN)}# ${REBUILD}\ntrue`],
    ["inside a verify line", `# verify: ${VERIFY}; ${REBUILD}\ntrue`],
  ])("mints nothing %s", (_, command) => {
    expect(minted(bash(command))).toEqual([]);
  });

  test.each([VERIFY, CLASS, GATE.slice(8), "split check: 2 PRs — continuing because small", "review skipped: docs-only", "re-check (P3 fix round 1 batch 2): 4 remaining, 3 still apply, 1 dropped, 0 rewritten"])(
    "another statement inside a rebuild check, as in %p, mints only a check", (clause) => {
      const kinds = events(bash(`# ${REBUILD}; ${clause}\ntrue`)).map((e) => e.kind).sort();
      expect(kinds).toEqual(clause === CLASS ? ["class-check", "rebuild-check"] : ["rebuild-check"]);
    });

  test("an agent prompt states none, an implementer's included", () => {
    for (const subagent_type of ["opus-implementer", "code-reviewer"]) {
      expect(minted([{ type: "tool_use", id: "t1", name: "Agent", input: { subagent_type, description: "d", prompt: `# ${REBUILD}\n\nImplement.` } }])).toEqual([]);
    }
  });

  test("the gate line and the merge below it are read as before", () => {
    const kinds = events(bash(`# ${REBUILD}\n# ${CLASS}\n${GATE}\ngh pr merge 5 --squash`)).map((e) => e.kind);
    expect(kinds).toContain("gate-review-floor");
    expect(kinds).toContain("merge-cmd");
  });
});

/** The ledger of one session's entries, a command's result included. */
const ledgerOf = (entries: ReturnType<typeof entry>[]) => {
  const store = new SqliteStore(":memory:", { host: "h" });
  try {
    const state = newPipelineScanState();
    for (const e of entries) for (const ev of pipelineEventsFromEntry(e, ctx, state)) store.upsertPipelineEvent(ev);
    return buildPipelineLedger(store.pipelineLedgerInput("2027-01-01T00:00:00.000Z", {}));
  } finally {
    store.close();
  }
};

test("two commands of one message keep a row each", () => {
  const content = [...bash(`# ${CLASS}\ntrue`, "t1"), ...bash(`# ${REBUILD}\ntrue`, "t2")];
  expect(events(content).map((e) => [e.kind, e.toolUseId])).toEqual([["class-check", "t1"], ["rebuild-check", "t2"]]);
});

test("a rebuild check answers its PR's merge from an earlier command, not from the merge command", () => {
  const merge = `# gate: campaign gate PR 3/4: reviewed by code-reviewer agent (empirical: bun test) — CI green; split check: 1 PRs / ~1h — continuing because small\ngh pr merge 40 --squash`;
  const missing = (earlier: string, onMerge: string) =>
    ledgerOf([
      entry(bash(`# verify: ${VERIFY}\n${earlier}true`, "t1"), 0),
      entry(bash(onMerge + merge, "t2"), 60),
      { ...entry([{ type: "tool_result", tool_use_id: "t2", content: "✓ Squashed and merged pull request #40" }], 65), type: "user" },
    ]).merges.map((m) => [m.prNumber, m.rebuildCheckMissing]);
  expect(missing(`# ${REBUILD}\n`, "")).toEqual([[40, false]]);
  expect(missing("", `# ${REBUILD}\n`)).toEqual([[40, true]]);
});

test("the store keeps each row, and the ledger counts a line in prose and on two commands once", () => {
  const store = new SqliteStore(":memory:", { host: "h" });
  try {
    const state = newPipelineScanState();
    const say = [
      entry(bash(`# ${REBUILD}\n# ${REBUILD.replace("PR 3", "PR 4")}\n# ${CLASS}\nfalse`, "t1"), 0),
      entry(bash(`# ${REBUILD}\ntrue`, "t2"), 5),
      entry(prose(`${REBUILD}\n\n${CLASS}.`), 9),
    ];
    for (const e of say) for (const ev of pipelineEventsFromEntry(e, ctx, state)) store.upsertPipelineEvent(ev);
    const input = store.pipelineLedgerInput("2027-01-01T00:00:00.000Z", {});
    expect(input.fixLoopEvents).toHaveLength(6);
    const { compliance } = buildPipelineLedger(input);
    expect([compliance.rebuildChecks, compliance.classChecks]).toEqual([2, 1]);
  } finally {
    store.close();
  }
});
