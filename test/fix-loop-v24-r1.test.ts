/**
 * MARKERS v24, FIX ROUND 1 — the scope grammar, the scope key, the
 * class/rebuild grammar and the silence flags the three reviewers of #248
 * found open. Uses only APIs that exist at b142d4f, so every test that runs
 * red there runs red for the behaviour it names.
 */
import { describe, expect, test } from "bun:test";
import { newPipelineScanState, pipelineEventsFromEntry } from "../src/pipeline-markers";
import {
  buildPipelineLedger,
  normalizeVerifyScope,
  parseFixLoopStatement,
  parseVerifyStatements,
  silenceFlags,
  type LedgerEvent,
  type LedgerInput,
  type LedgerReview,
} from "../src/pipeline-ledger";

const T0 = Date.parse("2026-10-03T12:00:00.000Z");
const at = (sec: number) => new Date(T0 + sec * 1000).toISOString();

let seq = 0;
function ev(kind: string, sec: number, over: Partial<LedgerEvent> = {}): LedgerEvent {
  seq++;
  return {
    host: "mini",
    sessionId: "s1",
    uuid: `u${seq}`,
    toolUseId: kind === "merge-cmd" ? `tu${seq}` : "",
    seq: 0,
    timestamp: at(sec),
    project: "/repo",
    kind,
    prNumber: null,
    repo: "/repo",
    quote: `${kind} quote ${seq}`,
    ...over,
  };
}
const merged = (sec: number, pr: number) => ev("merge-cmd", sec, { prNumber: pr, mergeOk: 1 });
const ledger = (over: Partial<LedgerInput> = {}) =>
  buildPipelineLedger({ merges: [], gates: [], reviewTyped: [], reviews: [], confirms: [], campaignSessions: new Set(), ...over });
const sv = (quote: string, sec: number, sessionId = "s1") => ({ sessionId, quote, timestamp: at(sec) });
const rounds = (verifyEvents: ReturnType<typeof sv>[], merges: LedgerEvent[] = []) =>
  ledger({ merges, verifyEvents }).compliance.verifyRounds;

const mint = (text: string) =>
  pipelineEventsFromEntry(
    {
      type: "assistant",
      uuid: "probe",
      timestamp: "2026-10-03T00:00:00.000Z",
      sessionId: "probe",
      message: { role: "assistant", content: [{ type: "text", text }] },
    },
    { sourceFile: "probe", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
    newPipelineScanState(),
  );
const mintsVerify = (line: string) => mint(line).some((e) => e.kind === "gate-verify");
const minted = (kind: "class-check" | "rebuild-check", line: string) => {
  const row = mint(line).find((e) => e.kind === kind);
  return row ? parseFixLoopStatement(kind, row.quote) : null;
};
const TALLY = ": 2 findings, 1 defect (1 injected) — red→green 2/2 — fixing";

describe("item 1: the scope is a PR, a branch or ONE slice token", () => {
  test.each([
    ["verify pass (s1 fix round 1)", "s1"],
    ["verify pass (RuneLind/claude-usage@r13-fix-loop fix round 1)", "runelind/claude-usage@r13-fix-loop"],
  ])("mints and reads: %p", (head, scope) => {
    const line = head + TALLY;
    expect(mintsVerify(line)).toBe(true);
    expect(parseVerifyStatements(line)[0]?.scope).toBe(scope);
  });

  test.each([
    "verify pass (skipped-for-now fix round 2)",
    "verify pass (never-ran fix round 1)",
    "verify pass (plan card fix round 1, 2 items)",
  ])("mints nothing: %p", (head) => {
    expect(mintsVerify(head + TALLY)).toBe(false);
    expect(parseVerifyStatements(head + TALLY)).toEqual([]);
  });
});

describe("item 2: one PR keys as one scope", () => {
  test("six spellings of #250 in one session are one round", () => {
    const spellings = [
      "#250",
      "PR 250",
      "claude-usage #250",
      "claude-usage PR 250",
      "RuneLind/claude-usage#250",
      "https://github.com/RuneLind/claude-usage/pull/250",
    ];
    const ev = spellings.map((s, i) =>
      sv(`verify pass (${s} fix round 1): 3 findings, 1 defect (1 injected) — red→green 1/1 — fixing`, i * 10),
    );
    expect(rounds(ev)).toBe(1);
  });

  test("...but two repos with the same number are two", () => {
    expect(
      rounds([
        sv("verify pass (muninn #250 fix round 1): 3 findings, 1 defect — red→green 1/1 — fixing", 0),
        sv("verify pass (claude-usage #250 fix round 1): 3 findings, 1 defect — red→green 1/1 — fixing", 10),
      ]),
    ).toBe(2);
  });

  test.each([
    ["plan-card", "slice:plan-card"],
    ["p3", "slice:p3"],
  ])("slice %p keys as %p", (scope, key) => {
    expect(normalizeVerifyScope(scope)).toBe(key);
  });
});

describe("item 3: a scoped key splits at a merge like an unscoped one", () => {
  const a = "verify pass (P1 fix round 1, 2 items): 5 findings, 2 defects (1 injected) — red→green 2/2 — fixing";
  const b = "verify pass (P1 fix round 1, 3 items): 4 findings, 0 defects (0 injected) — red→green 3/3 — merging";
  test("restated after a merge with another tally: a new round", () => {
    expect(rounds([sv(a, 0), sv(b, 200)], [merged(100, 10)])).toBe(2);
  });
  test("restated after a merge with the same tally: a restatement", () => {
    expect(rounds([sv(a, 0), sv(a, 200)], [merged(100, 10)])).toBe(1);
  });
});

describe("item 4: the unscoped↔scoped fold works in both orders", () => {
  const u = "verify pass (fix round 1): 5 findings, 2 defects (1 injected) — red→green 2/2 — fixing";
  const s = "verify pass (plan-card fix round 1): 5 findings, 2 defects (1 injected) — red→green 2/2 — fixing";
  test("unscoped, then scoped: one round", () => {
    expect(rounds([sv(u, 0), sv(s, 60)])).toBe(1);
  });
  test("unscoped, a merge, then scoped: two rounds", () => {
    expect(rounds([sv(u, 0), sv(s, 200)], [merged(100, 10)])).toBe(2);
  });
});

describe("item 5: a trailing scope, and a scoped skip", () => {
  test("`(fix round 1, 3 items, claude-usage #250)`", () => {
    const [st] = parseVerifyStatements(
      "verify pass (fix round 1, 3 items, claude-usage #250): 2 findings, 0 defects (0 injected) — red→green 1/1 — merging",
    );
    expect(st).toMatchObject({ scope: "claude-usage #250", round: 1, items: 3 });
  });
  test("`verify pass skipped (plan-card fix round 2, 6 items): comments only`", () => {
    const line = "verify pass skipped (plan-card fix round 2, 6 items): comments only";
    expect(mintsVerify(line)).toBe(true);
    expect(parseVerifyStatements(line)[0]).toMatchObject({ skip: true, scope: "plan-card", round: 2, items: 6 });
  });
});

describe("item 6: a negated or conditional class check mints nothing", () => {
  test.each([
    "Class check is not due until round 3, so I'm deferring nothing yet.",
    "Klassesjekk: vi er på runde 2, jeg fjerner bare en kommentar.",
    "No class check needed at round 3, so I'm deferring the nits.",
  ])("%p", (line) => {
    expect(minted("class-check", line)).toBeNull();
    expect(parseFixLoopStatement("class-check", line)).toBeNull();
  });
});

describe("item 7: a statement inside quotation marks mints nothing", () => {
  test.each([
    ['He wrote "Done. Class check: round 3 on the lexer — enumerating the state space." in the plan.', "class-check"],
    ["Class check: round 3 on the lexer — the rule says “I'm deferring” here.", "class-check"],
  ] as const)("%p", (line, kind) => {
    expect(mint(line).map((e) => e.kind)).not.toContain(kind);
  });
});

describe("item 8: the stored quote re-reads as the line's own statement", () => {
  const filler = Array.from({ length: 40 }, (_, i) => `lorem ipsum dolor${i}, sit amet`).join(", ");
  test.each([
    ["class-check", `Class check, round 3 on the lexer seam: ${filler}. So I'm enumerating the state space.`],
    ["rebuild-check", `Rebuild check: PR 3 (#649), ${filler} — 4 decisions, 0 slice-changing — patching.`],
  ] as const)("%s", (kind, line) => {
    expect(line.length).toBeGreaterThan(700);
    const want = parseFixLoopStatement(kind, line);
    expect(want).not.toBeNull();
    const rows = mint(line).filter((e) => e.kind === kind);
    expect(rows).toHaveLength(1);
    expect(Buffer.byteLength(rows[0]!.quote)).toBeLessThanOrEqual(512);
    expect(parseFixLoopStatement(kind, rows[0]!.quote)).toEqual(want);
  });
});

describe("item 9: replacing or removing is a rebuild only for a surface, approach, design, PR or slice", () => {
  test.each([
    ["Class check, round 3 on #518's seeding-helper surface — removing the powerless assertion, no further patching.", "patch"],
    ["Class check: round 3 on the lexer — replacing the approach with a table-driven one.", "rebuild"],
  ] as const)("%p is %p", (line, decision) => {
    expect(parseFixLoopStatement("class-check", line)?.decision).toBe(decision);
  });
});

describe("item 10: rebuild-check recall and target", () => {
  test.each([
    ["Rebuild check: PR 4 — 3 decisions, 0 slice-changing. The slice holds as planned, so I'm patching rather than rebuilding.", "patch"],
    ["Rebuild check: PR 4 — 3 decisions, 1 slice-changing. I'm not patching it, I'm rebuilding the slice.", "rebuild"],
  ] as const)("%p reads %p", (line, decision) => {
    expect(minted("rebuild-check", line)?.decision).toBe(decision);
  });

  test("`Not patching yet` still states nothing", () => {
    expect(parseFixLoopStatement("rebuild-check", "Rebuild check: PR 4 — 3 decisions, 0 slice-changing. Not patching yet.")).toBeNull();
  });

  test.each([
    "Rebuild check: PR 3 (https://github.com/RuneLind/claude-usage/pull/649) — 4 decisions, 0 slice-changing — patching.",
  ])("the PR beats the campaign index: %p", (line) => {
    expect(parseFixLoopStatement("rebuild-check", line)?.target).toBe("#649");
  });
});

describe("item 11: verify-unstated", () => {
  const URL_A = "https://github.com/RuneLind/x/pull/12";
  const brief = (target: string, open = "Adversarial verify of fix round 1 on #12.") =>
    `Review target: ${target}\n\n${open} Scope: ONLY the fix diff.`;
  const review = (id: string, sec: number, quote: string, over: Partial<LedgerReview> = {}): LedgerReview => ({
    toolUseId: id,
    sessionId: "s1",
    timestamp: at(sec),
    prNumber: 12,
    agentId: null,
    findingsCount: null,
    empirical: false,
    verdictQuote: "",
    hasVerdict: false,
    quote,
    ...over,
  });
  const line = (scope: string) =>
    `verify pass (${scope}fix round 1): 1 finding, 0 defects (0 injected) — red→green 1/1 — ok`;
  const flags = (reviews: LedgerReview[], verify: ReturnType<typeof sv>[]) =>
    silenceFlags([], reviews, verify, []).filter((f) => f.kind === "verify-unstated").map((f) => f.timestamp);

  test.each([
    "Adversarial verify of acme #12 fix round 2",
    "Adversarial scoped verify of acme #12 fix round 2 batch 1",
  ])("a missing answer raises verify-unstated for %s", (open) => {
    expect(flags([review("a", 0, brief(URL_A, open))], [])).toEqual([at(0)]);
  });
  test("two launches on one target within 120 s are one", () => {
    expect(flags([review("a", 0, brief(URL_A)), review("b", 60, brief(URL_A))], [])).toEqual([at(0)]);
    expect(flags([review("a", 0, brief(URL_A)), review("b", 60, brief(URL_A))], [sv(line(""), 300)])).toEqual([]);
  });
  test("a line scoped to another PR does not answer the launch", () => {
    expect(flags([review("a", 0, brief(URL_A))], [sv(line("x #13 "), 100)])).toEqual([at(0)]);
    expect(flags([review("a", 0, brief(URL_A))], [sv(line("x #12 "), 100)])).toEqual([]);
    expect(flags([review("a", 0, brief(URL_A))], [sv(line(""), 100)])).toEqual([]);
  });
  test("a branch target is answered by its own branch only", () => {
    const b = "RuneLind/x@feat-a";
    expect(flags([review("a", 0, brief(b))], [sv(line("RuneLind/x@feat-b "), 100)])).toEqual([at(0)]);
    expect(flags([review("a", 0, brief(b))], [sv(line("RuneLind/x@feat-a "), 100)])).toEqual([]);
  });
  test("a slice-scoped line answers the launch whose opening names the slice", () => {
    const open = "Scoped verify pass for plan-card fix round 1.";
    expect(flags([review("a", 0, brief(URL_A, open))], [sv(line("plan-card "), 100)])).toEqual([]);
    // Fix round 2: a weak slice answers any launch; a strong one only its own.
    expect(flags([review("a", 0, brief(URL_A, open))], [sv(line("orientation-cost "), 100)])).toEqual([]);
    expect(flags([review("a", 0, brief(URL_A, open))], [sv(line("P4 "), 100)])).toEqual([at(0)]);
  });
  test.each(["Scoped verify pass on #12."])(
    "the opener %p is a verify launch",
    (open) => {
      expect(flags([review("a", 0, brief(URL_A, open))], [])).toEqual([at(0)]);
    },
  );
});

describe("item 12: rebuild-check-missing", () => {
  const campaignMerge = (iso: string, pr: number, idx: number) => [
    ev("merge-cmd", 0, { prNumber: pr, mergeOk: 1, timestamp: iso }),
    ev("gate-campaign", 0, { prNumber: idx, quote: `campaign gate PR ${idx}/3: reviewed`, timestamp: iso.replace(/\d\d\.000Z$/, "00.000Z") }),
  ];
  const missing = (iso: string, verify: ReturnType<typeof sv>[]) => {
    const [m, g] = campaignMerge(iso, 40, 1);
    return ledger({ merges: [m!], gates: [g!], verifyEvents: verify }).merges.filter((x) => x.rebuildCheckMissing).length;
  };
  // Scoped to the merge's campaign index (v30: an unscoped line is unmatched).
  const vl = sv("verify pass (P1 fix round 1): 1 finding, 0 defects (0 injected) — red→green 1/1 — ok", -600);
  test("a PR with a fix round and no rebuild check is", () => {
    expect(missing(at(5), [vl])).toBe(1);
  });
});
