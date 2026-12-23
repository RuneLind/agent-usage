// Markers v40 (round-20 P1, E3 and E8): what answers a verify hand-back. The
// verify-gate hook (claude-skills `hooks/verify-gate-deny.sh`) accepts exactly
// the lines the ledger mints `gate-verify` for, and its suite reads this same
// table (CLAUDE_USAGE_DIR), so the two ports cannot drift. Channels: `prose` an
// assistant text block; `gate` the merge command's `# gate:` line (a copy, never
// a statement); `implementer` a `# verify:` line atop an opus-implementer launch
// prompt (E8); `reviewer` the same line atop a code-reviewer launch; `command`
// (v43) a Bash command, whose `text` is the FULL command;
// `implementer-refused` the implementer's line on a launch the verify gate
// refused, read through the store (fix round 1 batch 1: its row is kept, and
// the hook counts it, unless the ledger's dedup folds it with a later line).

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LAUNCH_REF_SEQ_STRIDE,
  PIPELINE_MARKERS_VERSION,
  leadingVerifyComments,
  newPipelineScanState,
  pipelineEventsFromEntry,
} from "../src/pipeline-markers";
import { buildPipelineLedger, dedupVerifyStatements, parseVerifyStatements, silenceFlags } from "../src/pipeline-ledger";
import { SqliteStore } from "../src/store";
import cases from "./fixtures/verify-answer-cases.json";
import fanout from "./fixtures/verify-fanout-cases.json";
import statementCases from "./fixtures/verify-statement-cases.json";

const ctx = { sourceFile: "probe", isProjectRoot: (p: string) => p === "/src/mine", fallbackProject: "/src/mine", host: "h" };

const entry = (content: unknown[]) => ({
  type: "assistant",
  uuid: "u-1",
  timestamp: "2026-12-01T09:00:00.000Z",
  sessionId: "s-1",
  cwd: "/src/mine",
  message: { role: "assistant", content },
});

const launch = (type: string, prompt: string) => [
  { type: "tool_use", id: "t1", name: "Agent", input: { subagent_type: type, description: "d", prompt } },
];

const contentFor = (c: { channel: string; text: string }) =>
  c.channel === "gate"
    ? [{ type: "tool_use", id: "t1", name: "Bash", input: { command: `# gate: ${c.text}\ngh pr merge 5 --squash` } }]
    : c.channel === "command"
      ? [{ type: "tool_use", id: "t1", name: "Bash", input: { command: c.text } }]
      : c.channel === "implementer"
        ? launch("opus-implementer", `# verify: ${c.text}\n\nImplement fix round 2 of P3.`)
        : c.channel === "reviewer"
          ? launch("code-reviewer", `# verify: ${c.text}\nReview target: https://github.com/RuneLind/muninn/pull/912\nAdversarial verify of P3 fix round 2 on the PR.`)
          : [{ type: "text", text: c.text }];

const verifyRows = (c: { channel: string; text: string }) =>
  pipelineEventsFromEntry(entry(contentFor(c)), ctx, newPipelineScanState()).filter((e) => e.kind === "gate-verify");

const dir = mkdtempSync(join(tmpdir(), "agent-usage-v40-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const REFUSAL =
  "PreToolUse:Agent hook error: [bash ~/.claude/skills/hooks/verify-gate-deny.sh]: Launch DENIED — a verify pass handed back with no verify line stated since: P3 fix round 1.";
const implLaunch = (id: string, prompt: string, sec: number) => ({
  ...entry([{ type: "tool_use", id, name: "Agent", input: { subagent_type: "opus-implementer", description: "d", prompt } }]),
  uuid: `u-${id}`,
  timestamp: new Date(Date.parse("2026-12-01T09:00:00.000Z") + sec * 1000).toISOString(),
});
const resultOf = (id: string, content: string, isError: boolean, sec: number) => ({
  type: "user",
  uuid: `r-${id}`,
  timestamp: new Date(Date.parse("2026-12-01T09:00:00.000Z") + sec * 1000).toISOString(),
  sessionId: "s-1",
  cwd: "/src/mine",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] },
});
/** Ingest entries into a fresh store and read the ledger's input and ledger back. */
const ledgerOf = (entries: object[], handBacks: { id: string; at: string | null }[] = [], sinceIso = "2026-12-01T08:00:00.000Z", untilIso?: string) => {
  const state = newPipelineScanState();
  const store = new SqliteStore(join(dir, `v40-${Math.random()}.db`), { host: "h" });
  try {
    for (const e of entries) for (const ev of pipelineEventsFromEntry(e, ctx, state)) store.upsertPipelineEvent(ev);
    for (const { id, at } of handBacks) {
      store.upsertLink({ toolUseId: id, agentId: `agent-${id}`, agentType: "code-reviewer" });
      if (at === null) continue;
      store.upsertReviewRun({
        agentId: `agent-${id}`, host: "h", sessionId: "s-1", timestamp: at, findingsCount: 0, empirical: true,
        verdictQuote: "Verdict: 0 findings", source: "handback", markersVersion: PIPELINE_MARKERS_VERSION, parentAgentId: null, isFork: false,
      });
    }
    const input = store.pipelineLedgerInput(sinceIso, { untilIso });
    return { input, ledger: buildPipelineLedger(input) };
  } finally {
    store.close();
  }
};
const refusedRows = (text: string) =>
  ledgerOf([implLaunch("t1", `# verify: ${text}\n\nImplement fix round 2 of P3.`, 0), resultOf("t1", REFUSAL, true, 1)]).input.verifyEvents ?? [];

describe("verify-answer case table (v40)", () => {

  for (const c of cases) {
    test(`${c.channel}: ${c.note}`, () => {
      const n = c.channel === "implementer-refused" ? refusedRows(c.text).length : verifyRows(c).length;
      expect(n > 0).toBe(c.answers);
    });
  }

  test("a minted `# verify:` row is keyed on the launch and parses as a statement", () => {
    const rows = verifyRows(cases.find((c) => c.channel === "implementer" && c.answers)!);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.toolUseId).toBe("t1");
    expect(parseVerifyStatements(rows[0]!.quote)).toHaveLength(1);
  });

  test("two leading `# verify:` lines mint two rows; a line after the prompt starts is not read", () => {
    const line = "verify pass (P3 fix round 1, 1 items): 0 findings, 0 defects (0 injected) — red→green 1/1 — patching";
    const two = launch("opus-implementer", `# verify: ${line}\n\n# verify: ${line.replace("P3", "P4")}\nImplement.`);
    expect(pipelineEventsFromEntry(entry(two), ctx, newPipelineScanState()).filter((e) => e.kind === "gate-verify")).toHaveLength(2);
    const late = launch("opus-implementer", `Implement.\n# verify: ${line}`);
    expect(pipelineEventsFromEntry(entry(late), ctx, newPipelineScanState()).filter((e) => e.kind === "gate-verify")).toHaveLength(0);
  });

  test("a refused launch mints hook-refused, and its `# verify:` row still reaches verifyEvents", () => {
    const line = cases.find((c) => c.channel === "implementer-refused" && c.answers)!.text;
    const state = newPipelineScanState();
    const evs = [implLaunch("t1", `# verify: ${line}\n\nImplement.`, 0), resultOf("t1", REFUSAL, true, 1)].flatMap((e) =>
      pipelineEventsFromEntry(e, ctx, state),
    );
    expect(evs.filter((e) => e.kind === "hook-refused").map((e) => e.toolUseId)).toEqual(["t1"]);
    expect(refusedRows(line)).toHaveLength(1);
  });

  test("a refused launch's `# verify:` and its retry's identical one are two statements and one round, as the hook counts them", () => {
    const line = cases.find((c) => c.channel === "implementer-refused" && c.answers)!.text;
    const prompt = `# verify: ${line}\n\nImplement.`;
    const { input, ledger } = ledgerOf([
      implLaunch("t1", prompt, 0),
      resultOf("t1", REFUSAL, true, 1),
      implLaunch("t2", prompt, 5),
      resultOf("t2", "Async agent launched successfully.\nagentId: a2", false, 6),
    ]);
    expect(input.verifyEvents).toHaveLength(2);
    expect(ledger.compliance.verifyStatements).toBe(2);
    expect(ledger.compliance.verifyRounds + ledger.compliance.verifySkips).toBe(1);
  });

  test("the anchor is case-sensitive and leading only", () => {
    expect(leadingVerifyComments("\n  # verify: a\n#verify:b\nx\n# verify: c")).toEqual(["a", "b"]);
    expect(leadingVerifyComments("# Verify: a")).toEqual([]);
  });
});

// Fix round 1 batch 2: the 120 s fan-out fold, at the millisecond. The hook's
// suite runs the same rows (CLAUDE_USAGE_DIR), each pair as two verify finders
// on one target and round followed by one line: folded, the line answers both;
// split, one finder is unstated.
describe("verify fan-out timing table (v40, fix round 1 batch 2)", () => {
  const brief = "Review target: https://github.com/RuneLind/muninn/pull/912\n\nAdversarial verify of P3 fix round 1 on the PR.";
  const review = (id: string, timestamp: string) => ({
    toolUseId: id, sessionId: "s1", timestamp, prNumber: 912, agentId: null, findingsCount: null,
    empirical: false, verdictQuote: "", hasVerdict: false, quote: brief,
  });
  for (const c of fanout) {
    test(c.note, () => {
      const line = {
        sessionId: "s1",
        timestamp: new Date(Date.parse(c.second) + 60_000).toISOString(),
        quote: "verify pass (https://github.com/RuneLind/muninn/pull/912 fix round 1, 2 items): 1 findings, 0 defects (0 injected) — red→green 2/2 — patching",
      };
      const flags = silenceFlags([], [review("a", c.first), review("b", c.second)], [line], []).filter(
        (f) => f.kind === "verify-unstated",
      );
      expect(flags.length).toBe(c.folds ? 0 : 1);
    });
  }
});

// Fix round 1 batch 2: a stored quote re-read by the ledger drops a template
// statement too, beside a real one on the next line (rows minted before the
// guard keep their quotes: insert-if-absent).
describe("parseVerifyStatements drops an unfilled template statement (v40, fix round 1 batch 2)", () => {
  const real = "verify pass (P3 fix round 1, 1 items): 0 findings, 0 defects (0 injected) — red→green 1/1 — merging";
  test.each([
    ["the plain skip template", "verify pass skipped: <why>", 1],
    ["the bracketed skip template", "verify pass skipped (<scope> fix round N, K items): <why>", 1],
    ["a real skip naming an HTML tag", "verify pass skipped: the fix only edits the favicon <link> in a template", 2],
    ["a slot name inside a code span", "verify pass skipped: the fix only rewords the `<why>` slot", 2],
    // Fix round 2 batch 3: only a slot POSITION refuses, and a code span is a
    // CommonMark run of N backticks closed by a run of N.
    ["a filled line whose disposition names round N", "verify pass (P4 fix round 1, 1 items): 0 findings, 0 defects (0 injected) — red→green 1/1 — merging (see fix round N's rule)", 2],
    ["a skip reason naming round N–M", "verify pass skipped: it touches round N–M logic only", 2],
    ["a placeholder reason in a double-backtick span", "verify pass skipped: ``<why>``", 2],
    ["round N in the scope bracket", "verify pass (P4 fix round N, 1 items): 0 findings, 0 defects (0 injected) — red→green 1/1 — merging", 1],
    ["Y/Y in the red→green slot", "verify pass (P4 fix round 1, 1 items): 0 findings, 0 defects (0 injected) — red→green Y/Y — merging", 1],
    ["a template statement after a real one on its line", "verify pass (P4 fix round 1, 1 items): 0 findings, 0 defects (0 injected) — red→green 1/1 — merging; verify pass skipped: <why>", 2],
  ])("%s on the line after a real statement", (_, second, n) => {
    expect(parseVerifyStatements(`${real}\n${second}`)).toHaveLength(n);
  });
});

// Fix round 2 batch 1: which stated lines are ONE statement is
// `dedupVerifyStatements`' answer, and the hook ports it. The hook's suite runs
// the same rows (CLAUDE_USAGE_DIR): each row's lines, through the store, give
// this many rounds; the hook allows a launch with that many passes owed and
// refuses one with a pass more. Channels: `prose` an assistant text block,
// `implementer` a `# verify:` line on an accepted opus-implementer launch,
// `implementer-refused` the same on a launch the verify gate refused, `merge` a
// landed `gh pr merge` (its text is the command), `command` (v43) a Bash command
// (its text is the full command) and `pass` (v43) a code-reviewer launch at `sec`
// whose text is the full brief and whose agent handed back at `back` (absent: no
// hand-back recorded).
describe("verify statement count table (v40, fix round 2 batch 1)", () => {
  const at = (sec: number) => new Date(Date.parse("2026-12-01T09:00:00.000Z") + sec * 1000).toISOString();
  const entriesOf = (lines: { channel: string; sec: number; text: string; back?: number }[]) =>
    lines.flatMap((l, k) => {
      const id = `t${k}`;
      if (l.channel === "prose") return [{ ...entry([{ type: "text", text: l.text }]), uuid: `u-${id}`, timestamp: at(l.sec) }];
      if (l.channel === "merge")
        return [
          { ...entry([{ type: "tool_use", id, name: "Bash", input: { command: l.text } }]), uuid: `u-${id}`, timestamp: at(l.sec) },
          resultOf(id, "✓ Squashed and merged pull request #5", false, l.sec + 1),
        ];
      if (l.channel === "command")
        return [{ ...entry([{ type: "tool_use", id, name: "Bash", input: { command: l.text } }]), uuid: `u-${id}`, timestamp: at(l.sec) }];
      if (l.channel === "pass") return [{ ...entry(launch("code-reviewer", l.text).map((b) => ({ ...b, id }))), uuid: `u-${id}`, timestamp: at(l.sec) }];
      const prompt = `# verify: ${l.text}\n\nImplement.`;
      return [
        implLaunch(id, prompt, l.sec),
        l.channel === "implementer-refused"
          ? resultOf(id, REFUSAL, true, l.sec + 1)
          : resultOf(id, `Async agent launched successfully.\nagentId: a${k}`, false, l.sec + 1),
      ];
    });
  for (const c of statementCases) {
    test(c.note, () => {
      const lines: { channel: string; sec: number; text: string; back?: number }[] = c.lines;
      const { input, ledger } = ledgerOf(
        entriesOf(lines),
        lines.flatMap((l, k) => (l.channel === "pass" ? [{ id: `t${k}`, at: l.back === undefined ? null : at(l.back) }] : [])),
      );
      const stated = lines.filter((l) => l.channel !== "merge" && l.channel !== "pass");
      expect(input.verifyEvents).toHaveLength(stated.flatMap((l) => l.text.split("\n").filter((t) => /verify pass/i.test(t))).length);
      expect(ledger.compliance.verifyRounds + ledger.compliance.verifySkips).toBe(c.rounds);
    });
  }

  // v43: `silenceFlags` reads the dedup's own decision, so two passes answered
  // by two equal lines leave neither unstated.
  test("no verify-unstated for two passes answered by two equal lines", () => {
    const c = statementCases.find((c) => c.note.startsWith("v43: two passes over 120 s apart"))!;
    const lines: { channel: string; sec: number; text: string; back?: number }[] = c.lines;
    const { ledger } = ledgerOf(
      entriesOf(lines),
      lines.flatMap((l, k) => (l.channel === "pass" ? [{ id: `t${k}`, at: at(l.back!) }] : [])),
    );
    expect(ledger.silences).toEqual([]);
  });
});

describe("the Bash channel and separate lines (v43)", () => {
  const URL = "https://github.com/RuneLind/muninn/pull/912";
  const LINE = `verify pass (${URL} fix round 1, 2 items): 0 findings, 0 defects (0 injected) — red→green 2/2 — merging`;
  const GATE = "# gate: review floor: code-reviewer agent (empirical: bun test) — CI green";
  const T0 = Date.parse("2026-12-01T09:00:00.000Z");
  const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();
  const bash = (id: string, command: string, sec: number) => ({
    ...entry([{ type: "tool_use", id, name: "Bash", input: { command } }]),
    uuid: `u-${id}`,
    timestamp: at(sec),
  });
  const brief = `Review target: ${URL}\n\nAdversarial verify of fix round 1 on the PR.`;
  const pass = (id: string, sec: number) => ({ ...entry(launch("code-reviewer", brief).map((b) => ({ ...b, id }))), uuid: `u-${id}`, timestamp: at(sec) });
  const row = (id: string, sec: number, back: number | null) => ({
    toolUseId: id, sessionId: "s-1", timestamp: at(sec), quote: brief, handedBackAt: back === null ? null : at(back),
  });
  const line = (sec: number, quote = LINE) => ({ sessionId: "s-1", timestamp: at(sec), quote });
  const kindsOf = (command: string) =>
    pipelineEventsFromEntry(entry([{ type: "text", text: "ok" }, { type: "tool_use", id: "b1", name: "Bash", input: { command } }]), ctx, newPipelineScanState());

  test("each line is keyed on the block's id, one stride apart, and quotes the text after `verify:`", () => {
    const rows = kindsOf(`# verify: ${LINE}\n\n# verify: verify pass skipped: comments only\ntrue`);
    expect(rows.map((e) => [e.kind, e.toolUseId, e.seq, e.quote])).toEqual([
      ["gate-verify", "b1", 1, LINE],
      ["gate-verify", "b1", 1 + LAUNCH_REF_SEQ_STRIDE, "verify pass skipped: comments only"],
    ]);
  });

  test("under a merge's or a compose's `# gate:` it is a copy, and the gate stands", () => {
    const compose = "pbcopy <<'EOF'\nAdd the thing (#5)\n\nBody.\nEOF";
    for (const [cmd, kind] of [["gh pr merge 5 --squash", "merge-cmd"], [compose, "squash-composed"]] as const) {
      const kinds = kindsOf(`${GATE}\n# verify: ${LINE}\n${cmd}`).map((e) => e.kind);
      expect(kinds).toContain(kind);
      expect(kinds).toContain("gate-review-floor");
      expect(kinds).not.toContain("gate-verify");
    }
  });

  test("above a merge's `# gate:` it is a statement, and the merge still carries its gate", () => {
    const rows = kindsOf(`# verify: ${LINE}\n${GATE}\ngh pr merge 5 --squash`);
    for (const kind of ["gate-verify", "gate-review-floor", "merge-cmd"])
      expect(rows.filter((e) => e.kind === kind).map((e) => e.toolUseId)).toEqual(["b1"]);
  });

  test("a failed or hook-refused command's line still counts", () => {
    const refusal = "PreToolUse:Bash hook error: [bash ~/.claude/skills/hooks/merge-gate-deny.sh]: Merge DENIED — no gate line.";
    for (const [cmd, out] of [["false", "Exit code 1"], ["gh pr merge 5 --squash", refusal]] as const) {
      const { input, ledger } = ledgerOf([bash("b1", `# verify: ${LINE}\n${cmd}`, 0), resultOf("b1", out, true, 1)]);
      expect(input.verifyEvents).toHaveLength(1);
      expect(ledger.compliance.verifyRounds).toBe(1);
    }
  });

  const reworded = LINE.replace("merging", "next page");
  const roundsWith = (verifyLaunches: ReturnType<typeof row>[]) =>
    buildPipelineLedger({ ...ledgerOf([]).input, verifyLaunches, verifyEvents: [line(110), line(410, reworded)] }).compliance.verifyRounds;

  test("without launches the dedup folds equal tallies, as before v43", () => {
    expect(dedupVerifyStatements([line(110), line(410, reworded)], []).rounds).toHaveLength(1);
    expect(roundsWith([])).toBe(1);
    expect(roundsWith([row("a", 0, 100), row("b", 300, 400)])).toBe(2);
  });

  test("a pass of another session answers nothing here", () => {
    expect(roundsWith([row("a", 0, 100), { ...row("b", 300, 400), sessionId: "s-2" }])).toBe(1);
  });

  test("the hand-back time also comes through a session that merged (the reviews read)", () => {
    const { input, ledger } = ledgerOf(
      [pass("a", 0), bash("v1", `# verify: ${LINE}\ntrue`, 110), pass("b", 300), bash("v2", `# verify: ${LINE}\ntrue`, 410),
        bash("m", `${GATE}\ngh pr merge 912 --squash`, 500), resultOf("m", "✓ Squashed and merged pull request #912", false, 501)],
      [{ id: "a", at: at(100) }, { id: "b", at: at(400) }],
    );
    expect(input.reviews.map((r) => r.handedBackAt)).toEqual([at(100), at(400)]);
    expect(ledger.compliance.verifyRounds).toBe(2);
    expect(ledger.silences.filter((f) => f.kind === "verify-unstated")).toEqual([]);
  });

  test("a pass a line before the window answered is not answered again inside it", () => {
    const base = ledgerOf([]).input;
    const recap = `${LINE.replace("merging", "both merged")}`;
    const rounds = (sinceIso: string) =>
      buildPipelineLedger({
        ...base,
        sinceIso,
        verifyLaunches: [row("a", 0, 100), row("b", 300, 400)],
        verifyEvents: [line(110), line(410), line(700, recap), line(720, LINE.replace("merging", "all done"))],
      }).compliance.verifyRounds;
    expect(rounds(at(-10))).toBe(2);
    expect(rounds(at(600))).toBe(1);
  });

  test("a session whose briefs never say `verify` is read whole for a window too", () => {
    const DAY = 86_400;
    const check = (id: string, sec: number) => ({
      ...entry(launch("code-reviewer", `Review target: ${URL}\n\nRe-check the fix diff of fix round 1 on this PR.`).map((b) => ({ ...b, id }))),
      uuid: `u-${id}`,
      timestamp: at(sec),
    });
    const entries = [
      check("a", 0), check("b", 300), check("c", 2 * DAY + 100),
      bash("v1", `# verify: ${LINE}\ntrue`, 2 * DAY + 200), bash("v2", `# verify: ${reworded}\ntrue`, 2 * DAY + 210),
    ];
    const backs = [{ id: "a", at: at(100) }, { id: "b", at: at(400) }, { id: "c", at: at(2 * DAY + 4000) }];
    const rounds = (sinceIso: string) => ledgerOf(entries, backs, sinceIso).ledger.compliance.verifyRounds;
    expect(rounds(at(-10))).toBe(2);
    expect(rounds(at(2 * DAY))).toBe(2);
  });

  const DAY = 86_400;
  const said = (id: string, sec: number, text: string) => bash(id, `# verify: ${text}\ntrue`, sec);
  const asked = (id: string, sec: number, opening: string) => ({
    ...entry(launch("code-reviewer", `Review target: ${URL}\n\n${opening}`).map((b) => ({ ...b, id }))),
    uuid: `u-${id}`,
    timestamp: at(sec),
  });

  // Fix round 2 batch 2: a session with no launch and no merge near the window.
  test("a verify line in the window reads its session's older launches", () => {
    const entries = [pass("a", 0), pass("b", 300), said("v1", 2 * DAY + 200, LINE), said("v2", 2 * DAY + 260, reworded)];
    const backs = [{ id: "a", at: at(100) }, { id: "b", at: at(400) }];
    const rounds = (sinceIso: string) => ledgerOf(entries, backs, sinceIso).ledger.compliance.verifyRounds;
    expect(rounds(at(-10))).toBe(2);
    expect(rounds(at(2 * DAY))).toBe(2);
  });

  test("...and its rounds, skips and silences outside the window stay out of the counts", () => {
    const other = LINE.replace("round 1", "round 2");
    const skip = `verify pass skipped (${URL} fix round 3, 1 items): comments only`;
    const entries = [
      asked("z", -600, "Adversarial verify of fix round 9 on the PR."),
      pass("a", 0), pass("b", 300), said("v0", 500, other), said("s0", 510, skip),
      said("v1", 3 * DAY + 200, LINE), said("v2", 3 * DAY + 260, reworded),
      said("v3", 6 * DAY, other.replace("round 2", "round 4")), said("s1", 6 * DAY + 10, skip.replace("round 3", "round 5")),
      asked("y", 6 * DAY + 20, "Adversarial verify of fix round 8 on the PR."),
    ];
    const backs = [{ id: "a", at: at(100) }, { id: "b", at: at(400) }];
    const counts = (sinceIso: string, untilIso?: string) => {
      const { compliance, silences } = ledgerOf(entries, backs, sinceIso, untilIso).ledger;
      return [compliance.verifyRounds, compliance.verifySkips, silences.map((f) => f.kind)];
    };
    expect(counts(at(-DAY))).toEqual([4, 2, ["verify-unstated", "verify-unstated"]]);
    expect(counts(at(3 * DAY), at(4 * DAY))).toEqual([2, 0, []]);
  });

  test("...and the merges that say which older skip restates which", () => {
    const entries = [
      pass("a", 0), pass("b", 150), said("s0", 280, "verify pass skipped: comments only"),
      bash("m", `${GATE}\ngh pr merge 5 --squash`, 300), resultOf("m", "✓ Squashed and merged pull request #5", false, 301),
      said("s1", 400, `verify pass skipped (${URL} fix round 1, 1 items): comments only`),
      said("v1", 3 * DAY, LINE), said("v2", 3 * DAY + 60, reworded),
    ];
    const backs = [{ id: "a", at: at(100) }, { id: "b", at: at(250) }];
    const open = ledgerOf(entries, backs, at(-10)).input;
    const since = at(3 * DAY - 60);
    expect(buildPipelineLedger({ ...open, sinceIso: since }).compliance.verifyRounds).toBe(1);
    expect(ledgerOf(entries, backs, since).ledger.compliance.verifyRounds).toBe(1);
  });

  test("the launch read takes review launches only, and no refused one", () => {
    const { input, ledger } = ledgerOf([
      pass("a", 0), said("v1", 110, LINE),
      pass("t9", 3 * DAY), resultOf("t9", REFUSAL, true, 3 * DAY + 1),
    ]);
    expect(input.verifyEvents!.map((e) => e.quote)).toEqual([LINE]);
    expect(input.verifyLaunches!.map((l) => l.toolUseId)).toEqual(["a"]);
    expect(ledger.silences).toEqual([]);
  });

  test.each([["Fresh verifier for the PR."], ["Scoped verify pass on the PR."], ["Re-check the diff of fix round 1."]])(
    "a session whose only launch in the window opens with `%s` is read whole",
    (opening) => {
      const { input, ledger } = ledgerOf(
        [asked("a", 0, opening), said("v1", 3 * DAY, LINE)], [{ id: "a", at: at(100) }], at(-10), at(1000),
      );
      expect(input.verifyLaunches!.map((l) => l.toolUseId)).toEqual(["a"]);
      expect(input.verifyEvents!.map((e) => e.quote)).toEqual([LINE]);
      expect(ledger.silences).toEqual([]);
    },
  );
});
