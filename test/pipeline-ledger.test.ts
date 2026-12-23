// The shipping-pipeline LEDGER: the association rule, the merge dedup, the
// review join and the compliance counts (src/pipeline-ledger.ts), plus the two
// SQL views and the git-log confirmation helper that feed it.
//
// The association cases are not invented shapes. Each one names the real
// session it was reduced from, because the constants in `pipeline-ledger.ts`
// were calibrated against those sessions and a test built from a guess would
// pin the wrong behaviour with the same confidence.

import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store";
import { makeScanner, UsageScanner, type PipelineEventStore } from "../src/scan";
import {
  newPipelineScanState,
  pipelineEventsFromEntry,
  PIPELINE_MARKERS_VERSION,
  type PipelineEvent,
} from "../src/pipeline-markers";
import {
  buildPipelineLedger,
  coverageCount,
  coverageWindowGates,
  dedupVerifyStatements,
  parseFixLoopStatement,
  type LedgerConfirm,
  type LedgerEvent,
  type LedgerInput,
  type LedgerReview,
  markersVersionCaveat,
  parsePipelineSince,
  parseVerifyStatements,
  PIPELINE_AFTER_PENALTY,
  PIPELINE_ASSOC_WINDOW_SEC,
  PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED,
  PIPELINE_RULES_STANDARDIZED,
  renderPipelineMarkdown,
  canonRepoKey,
  mergeSubjectArg,
  normalizeVerifyScope,
  repoAliasMap,
  repoFoldRoots,
  soleNamedPr,
} from "../src/pipeline-ledger";
import {
  confirmationFromGh,
  confirmationsFrom,
  formatConfirmLine,
  ghSlugFor,
  MERGE_CONFIRM_GH_MAX_CALLS,
  MergeConfirmRefresher,
  parseGitLog,
  refreshFromServe,
  spawnGhPrView,
  resolveRepoPath,
} from "../src/merge-confirm";
import { resolveGhBinary } from "../src/gh";

const T0 = Date.parse("2026-08-06T12:00:00.000Z");
/** An instant `sec` seconds after the fixture epoch. */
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

/** A merge command that got its `merge-ok` — the ordinary landed merge. */
const merged = (sec: number, pr: number, over: Partial<LedgerEvent> = {}) =>
  ev("merge-cmd", sec, { prNumber: pr, mergeOk: 1, ...over });

function ledger(over: Partial<LedgerInput> = {}) {
  return buildPipelineLedger({
    merges: [],
    gates: [],
    reviewTyped: [],
    reviews: [],
    confirms: [],
    campaignSessions: new Set(),
    ...over,
  });
}

describe("gate association", () => {
  test("a gate stated just before the merge attaches to it", () => {
    // The dominant real shape: 81% of gate events precede their merge, median
    // 27 s (the closing summary right before `gh pr merge`).
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-review-floor", -27)],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.gates["gate-review-floor"]?.deltaSec).toBe(-27);
    expect(l.merges[0]!.silentUnreviewed).toBe(false);
  });

  test("a gate stated AFTER the merge still attaches — the closing summary", () => {
    // Session 655c512a: muninn #409's review floor and split check are both
    // stated 157 s after the merge tool call. A preceding-only rule would call
    // this merge ungated, and 21 of the window's gate events are this shape.
    const l = ledger({
      merges: [merged(0, 409)],
      gates: [ev("gate-review-floor", 157), ev("gate-split-check", 157)],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]?.deltaSec).toBe(157);
    expect(l.merges[0]!.gates["gate-split-check"]?.deltaSec).toBe(157);
  });

  test("the direction weight settles the f04e659e contest correctly", () => {
    // The decisive real case. One session merged muninn#408 and mimir#1 53 s
    // apart with each merge's own gate stated in the gap:
    //   t+0    merge #408
    //   t+22   "Split check: this is the session's 2nd PR"  <- belongs to mimir#1
    //   t+53   merge mimir#1
    // Unweighted |Δ| gives that line to #408 (22 s) over mimir#1 (31 s) and the
    // two merges end up holding each other's gates. The ×2 after-the-merge
    // penalty scores it 44 s vs 31 s, so the earlier merge keeps the earlier
    // gate and the later merge keeps the later one.
    const l = ledger({
      merges: [merged(0, 408), merged(53, 1, { repo: "/mimir", project: "/mimir" })],
      gates: [
        ev("gate-split-check", -40, { quote: "0 PRs landed this session" }),
        ev("gate-split-check", 22, { quote: "this is the session's 2nd PR" }),
      ],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(408)!.gates["gate-split-check"]?.quote).toBe("0 PRs landed this session");
    expect(byPr.get(1)!.gates["gate-split-check"]?.quote).toBe("this is the session's 2nd PR");
  });

  test("...but the weight is bounded: a close after-gate beats a distant before-gate", () => {
    // The other side of the bound, from session efb4704d: #405's closing review
    // floor is stated 53 s after that merge and 649 s before the next one. A
    // strict "before wins" preference would hand it to the wrong merge; ×2
    // scores it 106 s against 649 s.
    const l = ledger({
      merges: [merged(0, 405), merged(702, 406)],
      gates: [ev("gate-review-floor", 53, { quote: "closing floor for 405" })],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(405)!.gates["gate-review-floor"]?.quote).toBe("closing floor for 405");
    expect(byPr.get(406)!.gates["gate-review-floor"]).toBeUndefined();
  });

  test("a gate is CONSUMED by one merge — the session's first merge keeps nothing", () => {
    // Session 549de584: merge #51 lands, then 28 minutes later a gate is stated
    // and #52 is merged 24 s after it. A per-merge "nearest gate" without
    // consumption gives that one gate to BOTH merges; the real answer is that
    // #51 was merged without one.
    const l = ledger({
      merges: [merged(0, 51), merged(1728, 52)],
      gates: [ev("gate-review-floor", 1704)],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(52)!.gates["gate-review-floor"]).toBeDefined();
    expect(byPr.get(51)!.gates["gate-review-floor"]).toBeUndefined();
    expect(byPr.get(51)!.silentUnreviewed).toBe(true);
  });

  test("a merge takes at most ONE gate of each kind, and different kinds coexist", () => {
    const l = ledger({
      merges: [merged(0, 1)],
      gates: [
        ev("gate-review-floor", -10, { quote: "floor A" }),
        ev("gate-review-floor", -20, { quote: "floor B" }),
        ev("gate-split-check", -10),
      ],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]?.quote).toBe("floor A");
    expect(l.merges[0]!.gates["gate-split-check"]).toBeDefined();
  });

  test("the window is asymmetric: W before, W/penalty after", () => {
    const before = PIPELINE_ASSOC_WINDOW_SEC;
    const after = PIPELINE_ASSOC_WINDOW_SEC / PIPELINE_AFTER_PENALTY;
    expect(
      ledger({ merges: [merged(0, 1)], gates: [ev("gate-review-floor", -(before - 1))] })
        .merges[0]!.gates["gate-review-floor"],
    ).toBeDefined();
    expect(
      ledger({ merges: [merged(0, 1)], gates: [ev("gate-review-floor", -(before + 1))] })
        .merges[0]!.gates["gate-review-floor"],
    ).toBeUndefined();
    expect(
      ledger({ merges: [merged(0, 1)], gates: [ev("gate-review-floor", after - 1)] })
        .merges[0]!.gates["gate-review-floor"],
    ).toBeDefined();
    expect(
      ledger({ merges: [merged(0, 1)], gates: [ev("gate-review-floor", after + 1)] })
        .merges[0]!.gates["gate-review-floor"],
    ).toBeUndefined();
  });

  test("an 18-merge session assigns each gate to its own merge, with no crosstalk", () => {
    // The stress shape the plan names. The busiest real session in the corpus
    // carries 16 merge-shaped events (12 `gh pr merge`s); this one is denser
    // than anything measured, on purpose — every merge is 200 s apart, well
    // inside the 1200 s window, so every gate is contested by its neighbours.
    const merges: LedgerEvent[] = [];
    const gates: LedgerEvent[] = [];
    for (let i = 0; i < 18; i++) {
      merges.push(merged(i * 200, 500 + i));
      gates.push(ev("gate-review-floor", i * 200 - 12, { quote: `floor for ${500 + i}` }));
      gates.push(ev("gate-split-check", i * 200 - 12, { quote: `split for ${500 + i}` }));
    }
    const l = ledger({ merges, gates });
    expect(l.merges).toHaveLength(18);
    for (const m of l.merges) {
      expect(m.gates["gate-review-floor"]?.quote).toBe(`floor for ${m.prNumber}`);
      expect(m.gates["gate-split-check"]?.quote).toBe(`split for ${m.prNumber}`);
      expect(m.gates["gate-review-floor"]?.deltaSec).toBe(-12);
    }
    // ...and the session index is by time, 1-based, over the whole session.
    expect(l.merges.at(-1)!.indexInSession).toBe(1);
    expect(l.merges[0]!.indexInSession).toBe(18);
  });

  test("a gate never crosses a session boundary", () => {
    const l = ledger({
      merges: [merged(0, 1)],
      gates: [ev("gate-review-floor", -5, { sessionId: "other" })],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]).toBeUndefined();
  });

  test("ci-paused is a SESSION fact, not an associated one", () => {
    // "The repo's CI is paused" is stated once and true for every merge in the
    // session; associating it would hand it to the nearest merge and report the
    // others as running under CI.
    const l = ledger({
      merges: [merged(0, 1), merged(6000, 2)],
      gates: [ev("ci-paused", -5)],
    });
    expect(l.merges.every((m) => m.ciPaused)).toBe(true);
  });
});

describe("merge dedup and state", () => {
  test("merge-cmd and squash-composed for one PR collapse to one row", () => {
    // The normal flow fires both: the message is composed onto the clipboard and
    // the `gh pr merge` that follows carries it as --subject.
    const l = ledger({
      merges: [ev("squash-composed", -20, { prNumber: 42 }), merged(0, 42)],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.via).toBe("merge-cmd");
    expect(l.merges[0]!.state).toBe("merged");
  });

  test("a composition with no merge command is 'composed, unconfirmed' — never merged", () => {
    // Real case: claude-usage #91 was composed on 2026-08-05 and is still an
    // OPEN pull request. Rendering it as a merge would invent a landing.
    const l = ledger({ merges: [ev("squash-composed", 0, { prNumber: 91 })] });
    expect(l.merges[0]!.state).toBe("composed-unconfirmed");
    expect(l.merges[0]!.via).toBe("squash-composed");
    // ...and it is not counted as an unreviewed MERGE, because it never landed.
    expect(l.merges[0]!.unreviewed).toBe(false);
    expect(l.compliance.composedUnconfirmed).toBe(1);
  });

  test("git confirmation promotes a composition to merged", () => {
    const composed = ev("squash-composed", 0, {
      prNumber: 91,
      quote: "Something (#91)",
    });
    const confirms: LedgerConfirm[] = [
      {
        project: "/repo",
        prNumber: 91,
        sha: "c0ffee1",
        // The SAME subject, differently spaced: the comparison collapses
        // whitespace and folds case, and nothing else.
        subject: "something   (#91)",
        confirmedAt: at(0),
      },
    ];
    const l = ledger({ merges: [composed], confirms });
    expect(l.merges[0]!.state).toBe("merged");
    expect(l.merges[0]!.confirm?.sha).toBe("c0ffee1");
  });

  test("a confirmation with a DIFFERENT subject does not confirm anything", () => {
    // The real fabrication, twice over: a mimir wiki commit titled "muninn:
    // source-drafter attempt ledger + per-doc retry (#416)" confirmed mimir#416,
    // and a 2026-03 commit confirmed a muninn#3 that the session never merged.
    // `(#N)` is minted per repo and reused forever; the subject is the identity.
    const composed = ev("squash-composed", 0, {
      prNumber: 416,
      quote: "Explain why a captured doc has no wiki page, and retry it (#416)",
    });
    const confirms: LedgerConfirm[] = [
      {
        project: "/repo",
        prNumber: 416,
        sha: "cb14882",
        subject: "muninn: source-drafter attempt ledger + per-doc retry (#416)",
        confirmedAt: at(0),
      },
    ];
    const l = ledger({ merges: [composed], confirms });
    expect(l.merges[0]!.state).toBe("composed-unconfirmed");
    expect(l.merges[0]!.confirm).toBeNull();
  });

  test("a merge command with no result and no confirmation is merge-unconfirmed", () => {
    const l = ledger({ merges: [ev("merge-cmd", 0, { prNumber: 7, mergeOk: 0 })] });
    expect(l.merges[0]!.state).toBe("merge-unconfirmed");
    // ...and it does NOT fire the alarm. The command ran and its result was lost
    // across a scan increment, so the ledger does not know anything landed —
    // the same reason a composition that was never confirmed is excluded.
    expect(l.merges[0]!.unreviewed).toBe(false);
    expect(l.merges[0]!.silentUnreviewed).toBe(false);
    expect(l.compliance.mergeUnconfirmed).toBe(1);
  });

  test("two bare `gh pr merge`s do not collapse into one row", () => {
    const l = ledger({
      merges: [ev("merge-cmd", 0, { mergeOk: 1 }), ev("merge-cmd", 60, { mergeOk: 1 })],
    });
    expect(l.merges).toHaveLength(2);
    expect(l.merges.every((m) => m.prNumber === null)).toBe(true);
  });

  test("the same PR number in two repos is two merges", () => {
    const l = ledger({
      merges: [merged(0, 1), merged(53, 1, { repo: "/mimir", project: "/mimir" })],
    });
    expect(l.merges).toHaveLength(2);
    expect(new Set(l.merges.map((m) => m.repo))).toEqual(new Set(["/repo", "/mimir"]));
  });

  // The COMMAND side of the subject comparison, which had no test at all: with
  // `mergeSubjectArg` neutered at its call site in `dedupeMerges`, every one of
  // these still passed, because every other case in this file states its subject
  // through a `squash-composed` quote. What the ledger reads off a `merge-cmd`
  // is the command's own `--subject`, parsed out of the stored quote.
  describe("a merge command's own --subject reaches the confirmation", () => {
    /** A commit that reused the number — the class the subject comparison catches. */
    const reused = (subject: string): LedgerConfirm[] => [
      { project: "/repo", prNumber: 150, sha: "cb14882", subject, confirmedAt: at(0) },
    ];
    const cmdQuote = (quote: string) => ev("merge-cmd", 0, { prNumber: 150, mergeOk: 1, quote });

    test("a git commit with a DIFFERENT subject does not confirm the command", () => {
      const l = ledger({
        merges: [cmdQuote('gh pr merge --squash --subject "Land the ledger (#150)"')],
        confirms: reused("Some older commit that minted the same number (#150)"),
      });
      expect(l.merges[0]!.confirm).toBeNull();
    });

    test("...including when the stored quote's lead is PROSE naming the verb", () => {
      // The stored quote is a 512-byte window centred on the verb, so its ~64
      // leading bytes are whatever ran before — and a session that discusses the
      // pipeline writes the verb in prose. Taking the FIRST literal `gh pr
      // merge` in that window made the real verb look like a second merge, the
      // walk stopped short, the subject was lost, and the confirmation was
      // accepted on `(repo, prNumber)` alone.
      const l = ledger({
        merges: [
          cmdQuote(
            'echo "…the row a gh pr merge writes" && gh pr merge --squash --subject "Land the ledger (#150)"',
          ),
        ],
        confirms: reused("Some older commit that minted the same number (#150)"),
      });
      expect(l.merges[0]!.confirm).toBeNull();
    });

    test("...and the matching commit still confirms it, prose lead or not", () => {
      // The other direction, so that "reads no subject at all" cannot pass the
      // two tests above by refusing everything.
      for (const quote of [
        'gh pr merge --squash --subject "Land the ledger (#150)"',
        'echo "…the row a gh pr merge writes" && gh pr merge --squash --subject "Land the ledger (#150)"',
      ]) {
        const l = ledger({
          merges: [cmdQuote(quote)],
          confirms: reused("Land the ledger   (#150)"),
        });
        expect(l.merges[0]!.confirm?.sha).toBe("cb14882");
      }
    });
  });
});

describe("one Bash block is one merge", () => {
  test("a block whose two events disagree about the repo is ONE row", () => {
    // Session 05c4a046, mimir#3. The command and the composition are the same
    // `tool_use_id` and derived `repo` by two different rules, so the ledger
    // split one merge into muninn#3 (one verdict) and mimir#3 (none, ALARM).
    // 27 (session, PR) groups in the production corpus disagreed this way.
    const cmd = ev("merge-cmd", 0, {
      prNumber: 3,
      mergeOk: 1,
      toolUseId: "tu_block",
      repo: "/muninn",
      project: "/muninn",
    });
    const comp = ev("squash-composed", 0, {
      prNumber: 3,
      toolUseId: "tu_block",
      repo: "/mimir",
      project: "/muninn",
      quote: "Document the plan_status contract (#3)",
    });
    const l = ledger({ merges: [cmd, comp], reviews: [] });
    expect(l.merges).toHaveLength(1);
    // The EXPLICIT repo wins: `/muninn` equals the entry's own project, i.e. a
    // fallback, while `/mimir` was read off a `cd` or a `-R`.
    expect(l.merges[0]!.repo).toBe("/mimir");
    expect(l.merges[0]!.state).toBe("merged");
    // ...and the block's facts are unioned: the command's result AND the
    // composition's subject are both on the one row.
    expect(l.merges[0]!.via).toBe("merge-cmd");
  });

  test("the verdicts land on the surviving row, not on a phantom", () => {
    const cmd = ev("merge-cmd", 0, {
      prNumber: 3,
      mergeOk: 1,
      toolUseId: "tu_block",
      repo: "/muninn",
      project: "/muninn",
    });
    const comp = ev("squash-composed", 0, {
      prNumber: 3,
      toolUseId: "tu_block",
      repo: "/mimir",
      project: "/muninn",
    });
    const l = ledger({
      merges: [cmd, comp],
      reviews: [
        {
          toolUseId: "tu_r",
          sessionId: "s1",
          timestamp: at(-600),
          prNumber: 3,
          project: "/repo",
          agentId: "ag1",
          findingsCount: 2,
          empirical: true,
          verdictQuote: "Verdict: 2 findings",
          hasVerdict: true,
        },
      ],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.review.verdicts).toBe(1);
    expect(l.compliance.silentUnreviewed).toBe(0);
  });

  test("`owner/repo` and its checkout path are one repo, via repoPaths", () => {
    // Session 0773d604, acme-platform-e2e#313: the message was composed in the checkout
    // and the merge ran with `--repo acme-org/acme-platform-e2e`, in two separate
    // Bash blocks. Two keys, two rows, and the gates on only one of them.
    const comp = ev("squash-composed", 0, {
      prNumber: 313,
      toolUseId: "tu_a",
      repo: "/Users/rune/source/work/acme-platform-e2e",
      project: "/Users/rune/source/work/acme-platform-e2e",
      quote: "NOJIRA Fiks flaky annullering-test (#313)",
    });
    const cmd = ev("merge-cmd", 6000, {
      prNumber: 313,
      mergeOk: 1,
      toolUseId: "tu_b",
      repo: "acme-org/acme-platform-e2e",
      project: "/Users/rune/source/work/acme-platform-e2e",
    });
    const aliases = repoAliasMap({
      "acme-org/acme-platform-e2e": "/Users/rune/source/work/acme-platform-e2e",
    });
    expect(ledger({ merges: [comp, cmd] }).merges).toHaveLength(2);
    const l = ledger({ merges: [comp, cmd], repoAliases: aliases });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.repo).toBe("/Users/rune/source/work/acme-platform-e2e");
    expect(l.merges[0]!.state).toBe("merged");
  });

  test("two BLOCKS seconds apart that disagree about the repo are one merge", () => {
    // Session 05c4a046, mimir#2 — the shape the same-block fix could not reach.
    // The squash message was composed standing in muninn (no `cd`, so the repo
    // falls back to the session's own project) and the merge ran in the next
    // block as `cd /mimir && gh pr merge 2`. Two `tool_use_id`s, two keys, and
    // the ledger reported a mimir merge as muninn#2. `gh` confirms mimir#2
    // landed at 10:31:43Z, 4 s after the command.
    const comp = ev("squash-composed", 0, {
      prNumber: 2,
      toolUseId: "tu_c",
      repo: "/muninn",
      project: "/muninn",
      quote: "Plan status D — fold, backfill 145 plans (#2)",
    });
    const cmd = ev("merge-cmd", 15, {
      prNumber: 2,
      mergeOk: 1,
      toolUseId: "tu_m",
      repo: "/mimir",
      project: "/muninn",
    });
    const l = ledger({ merges: [comp, cmd] });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.repo).toBe("/mimir");
    expect(l.merges[0]!.state).toBe("merged");
    // The composition's subject rides along, so a confirmation can still match
    // it by subject rather than by the reused `(#N)` alone.
    expect(l.merges[0]!.via).toBe("merge-cmd");
  });

  test("...but two COMMANDS, or two blocks an hour apart, are two merges", () => {
    // Repos mint `#N` independently, so the same number in two repos is two
    // merges whenever both blocks actually ran a merge...
    const two = ledger({
      merges: [
        ev("merge-cmd", 0, { prNumber: 2, mergeOk: 1, toolUseId: "tu_1", repo: "/mimir", project: "/muninn" }),
        ev("merge-cmd", 20, { prNumber: 2, mergeOk: 1, toolUseId: "tu_2", repo: "/huginn", project: "/muninn" }),
      ],
    });
    expect(two.merges.map((m) => m.repo).sort()).toEqual(["/huginn", "/mimir"]);
    // ...and a composition and a command far enough apart are not one merge
    // either: acme-platform-e2e#313's two blocks are 98 minutes apart and are reconciled
    // by the repo ALIASES instead (the test above), never by proximity.
    const far = ledger({
      merges: [
        ev("squash-composed", 0, { prNumber: 2, toolUseId: "tu_c", repo: "/muninn", project: "/muninn" }),
        ev("merge-cmd", PIPELINE_ASSOC_WINDOW_SEC + 60, {
          prNumber: 2,
          mergeOk: 1,
          toolUseId: "tu_m",
          repo: "/mimir",
          project: "/muninn",
        }),
      ],
    });
    expect(far.merges).toHaveLength(2);
  });

  test("two bare merges in one block are still one merge", () => {
    // The dedup key is the BLOCK, so a command that merges and then composes
    // cannot become two rows even with no PR number to key on.
    const l = ledger({
      merges: [
        ev("merge-cmd", 0, { toolUseId: "tu_x", mergeOk: 1 }),
        ev("squash-composed", 0, { toolUseId: "tu_x" }),
      ],
    });
    expect(l.merges).toHaveLength(1);
  });

  test("a merge run out of a scratch worktree is a merge in the REPO", () => {
    // claude-usage #88, session 25505094: the squash message was composed
    // standing in the checkout and the merge ran as
    // `cd /private/tmp/claude-501/…/scratchpad/ci-lint-fix && gh pr merge 88`.
    // The `cd` is explicit and the command is the one that got a `merge-ok`, so
    // both of the old precedence steps picked it — and the ledger reported a
    // repo called `ci-lint-fix`, which `merge_confirm` then could not resolve.
    const scratch =
      "/private/tmp/claude-501/-Users-rune-source-private-claude-usage/" +
      "25505094-1434-4f3c-8110-5741f16d231a/scratchpad/ci-lint-fix";
    const comp = ev("squash-composed", 0, {
      prNumber: 88,
      toolUseId: "tu_c",
      repo: "/Users/rune/source/private/claude-usage",
      project: "/Users/rune/source/private/claude-usage",
      quote: "Install shellcheck authenticated in CI, not anonymously (#88)",
    });
    const cmd = ev("merge-cmd", 19, {
      prNumber: 88,
      mergeOk: 1,
      toolUseId: "tu_m",
      repo: scratch,
      project: "/Users/rune/source/private/claude-usage",
    });
    const l = ledger({ merges: [comp, cmd] });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.repo).toBe("/Users/rune/source/private/claude-usage");
    expect(l.merges[0]!.state).toBe("merged");
    // ...and the same on its own, with no composition to reconcile against: the
    // block falls back to the entry's project rather than keeping the scratch
    // path, which is what makes the row confirmable at all.
    const alone = ledger({ merges: [cmd] });
    expect(alone.merges[0]!.repo).toBe("/Users/rune/source/private/claude-usage");
  });

  test("a `.claude/worktrees` copy folds onto its checkout, both sides", () => {
    const l = ledger({
      merges: [
        ev("squash-composed", 0, {
          prNumber: 9,
          toolUseId: "tu_c",
          repo: "/repo/.claude/worktrees/agent-abc",
          project: "/repo/.claude/worktrees/agent-abc",
          quote: "Do the thing (#9)",
        }),
        ev("merge-cmd", 10, {
          prNumber: 9,
          mergeOk: 1,
          toolUseId: "tu_m",
          repo: "/repo",
          project: "/repo/.claude/worktrees/agent-abc",
        }),
      ],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.repo).toBe("/repo");
  });

  test("an EXPLICIT repo beats a merge-ok whose repo merely fell back", () => {
    // The precedence inversion: `merge-ok` was asked first, so the step that
    // prefers an explicitly-named repo could never be reached when the confirmed
    // command's own repo had fallen back to the session's project. A `merge-ok`
    // says where the command RAN, not which repo it was aimed at.
    const comp = ev("squash-composed", 0, {
      prNumber: 2,
      toolUseId: "tu_c",
      repo: "/repoB",
      project: "/repoA",
      quote: "Composed in the repo it names (#2)",
    });
    const cmd = ev("merge-cmd", 30, {
      prNumber: 2,
      mergeOk: 1,
      toolUseId: "tu_m",
      repo: "/repoA",
      project: "/repoA",
    });
    const l = ledger({ merges: [comp, cmd] });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.repo).toBe("/repoB");
    expect(l.merges[0]!.state).toBe("merged");
  });

  test("two blocks that each NAME a repo are two merges, not one", () => {
    // Repos mint `#N` independently, so a merge of #118 in one repo and a
    // composition of #118's message in another — both explicit, both inside the
    // association window — are two merges. Folding them reported one row in the
    // wrong repo and put the other's gates and verdicts on it.
    const cmd = ev("merge-cmd", 0, {
      prNumber: 118,
      mergeOk: 1,
      toolUseId: "tu_m",
      repo: "/repoA",
      project: "/repoC",
    });
    const comp = ev("squash-composed", 120, {
      prNumber: 118,
      toolUseId: "tu_c",
      repo: "/repoB",
      project: "/repoC",
      quote: "The other repo's own #118 (#118)",
    });
    const l = ledger({ merges: [cmd, comp] });
    expect(l.merges).toHaveLength(2);
    expect(l.merges.map((m) => m.repo).sort()).toEqual(["/repoA", "/repoB"]);
    // ...and they are still ONE merge when the two names are two spellings of
    // one checkout, which is what the aliases are for (acme-platform-e2e#313).
    const one = ledger({
      merges: [cmd, comp],
      repoAliases: repoAliasMap({ "/repoB": "/repoA" }),
    });
    expect(one.merges).toHaveLength(1);
    expect(one.merges[0]!.repo).toBe("/repoA");
  });
});

describe("review association", () => {
  const review = (over: Partial<LedgerReview> = {}): LedgerReview => ({
    toolUseId: "tu_r",
    sessionId: "s1",
    timestamp: at(-1500),
    prNumber: null,
    project: "/repo",
    agentId: "ag1",
    findingsCount: 3,
    empirical: true,
    verdictQuote: "Verdict: 3 findings",
    hasVerdict: true,
    ...over,
  });

  test("a launch with a verdict counts as reviewed, matched by PR number", () => {
    const l = ledger({
      merges: [merged(0, 10), merged(600, 11)],
      reviews: [review({ prNumber: 11 })],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(11)!.reviewed).toBe(true);
    expect(byPr.get(11)!.review.findings).toBe(3);
    expect(byPr.get(11)!.review.empirical).toBe(true);
    expect(byPr.get(10)!.reviewed).toBe(false);
  });

  test("a launch with NO verdict is NOT reviewed and does not suppress the alarm", () => {
    // The crashed / 529'd reviewer. Twelve of the window's 216 launches are
    // this, and treating a launch as evidence would silence exactly the merges
    // whose review never finished.
    const l = ledger({
      merges: [merged(0, 10)],
      reviews: [review({ prNumber: 10, hasVerdict: false, findingsCount: null, agentId: null })],
    });
    expect(l.merges[0]!.reviewed).toBe(false);
    expect(l.merges[0]!.review.launchedNoVerdict).toBe(1);
    expect(l.merges[0]!.silentUnreviewed).toBe(true);
    expect(l.compliance.silentUnreviewed).toBe(1);
  });

  test("an ORPHAN verdict (no linkable launch) still counts as a review", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      reviews: [review({ toolUseId: "", prNumber: null })],
    });
    expect(l.merges[0]!.reviewed).toBe(true);
  });

  test("an unnumbered review falls back to the session's nearest merge", () => {
    const l = ledger({
      merges: [merged(0, 10), merged(6000, 11)],
      reviews: [review({ prNumber: null, timestamp: at(5900) })],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(11)!.reviewed).toBe(true);
    expect(byPr.get(10)!.reviewed).toBe(false);
  });

  test("a typed /code-review counts as reviewed for the merge it precedes", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      reviewTyped: [ev("review-typed", -900, { quote: "/code-review medium" })],
    });
    expect(l.merges[0]!.reviewed).toBe(true);
    expect(l.merges[0]!.review.typed).toBe(true);
    expect(l.merges[0]!.review.typedDeltaSec).toBe(-900);
    expect(l.merges[0]!.silentUnreviewed).toBe(false);
  });

  test("...and only for that merge — one typed review does not clear a session", () => {
    // The P0-5 shape. A session that typed /code-review once and then merged
    // twice has ONE reviewed merge; the second is the silence the floor exists
    // to catch. The session-level fallback marked both reviewed.
    const l = ledger({
      merges: [merged(0, 10), merged(20_000, 11)],
      reviewTyped: [ev("review-typed", -900)],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(10)!.review.typed).toBe(true);
    expect(byPr.get(11)!.review.typed).toBe(false);
    expect(byPr.get(11)!.silentUnreviewed).toBe(true);
  });

  test("a /code-review typed AFTER a merge did not review it", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      reviewTyped: [ev("review-typed", 60)],
    });
    expect(l.merges[0]!.review.typed).toBe(false);
    expect(l.merges[0]!.silentUnreviewed).toBe(true);
  });

  test("the typed window reaches further than a gate's — #50 and #49", () => {
    // Measured: the user typed /code-review at 09:24:18 and merged #50 at
    // 09:45:30 (1272 s later); session 9a2c75e4's last typed review and its #49
    // are 2291 s apart. A typed review is an agent RUN whose findings then get
    // applied, so the gate window (1200 s, sized for a one-line statement next
    // to the merge) drops two merges that were really reviewed.
    for (const delta of [-1272, -2291]) {
      const l = ledger({ merges: [merged(0, 50)], reviewTyped: [ev("review-typed", delta)] });
      expect(l.merges[0]!.review.typed).toBe(true);
      expect(l.merges[0]!.silentUnreviewed).toBe(false);
    }
    // ...and it still ends: a review typed one day and merged the next is not
    // that merge's review.
    const far = ledger({ merges: [merged(0, 50)], reviewTyped: [ev("review-typed", -5483)] });
    expect(far.merges[0]!.review.typed).toBe(false);
    expect(far.merges[0]!.silentUnreviewed).toBe(true);
  });

  test("a model-started /code-review counts as reviewed for the merge it precedes", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      reviewSkill: [ev("review-skill", -600, { quote: "Launching skill: code-review" })],
    });
    expect(l.merges[0]!.reviewed).toBe(true);
    expect(l.merges[0]!.review.modelRun).toBe(true);
    expect(l.merges[0]!.review.modelRunDeltaSec).toBe(-600);
    // ...and it is not the TYPED form: `typed` keeps meaning the user typed it.
    expect(l.merges[0]!.review.typed).toBe(false);
    expect(l.merges[0]!.silentUnreviewed).toBe(false);
  });

  test("a model-run reviews one merge, before it, inside the typed window", () => {
    // Consumed like a typed review: the second merge stays the silence.
    const two = ledger({
      merges: [merged(0, 10), merged(20_000, 11)],
      reviewSkill: [ev("review-skill", -900)],
    });
    const byPr = new Map(two.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(10)!.review.modelRun).toBe(true);
    expect(byPr.get(11)!.review.modelRun).toBe(false);
    expect(byPr.get(11)!.silentUnreviewed).toBe(true);
    // ...and when both merges are inside its window, it still reviews only one.
    const close = ledger({
      merges: [merged(0, 10), merged(600, 11)],
      reviewSkill: [ev("review-skill", -100)],
    });
    expect(close.merges.filter((m) => m.review.modelRun).map((m) => m.prNumber)).toEqual([10]);
    // AFTER the merge did not review it.
    const after = ledger({ merges: [merged(0, 10)], reviewSkill: [ev("review-skill", 60)] });
    expect(after.merges[0]!.review.modelRun).toBe(false);
    expect(after.merges[0]!.reviewed).toBe(false);
    // The typed window's reach, and its end.
    const near = ledger({ merges: [merged(0, 10)], reviewSkill: [ev("review-skill", -2291)] });
    expect(near.merges[0]!.review.modelRun).toBe(true);
    const far = ledger({ merges: [merged(0, 10)], reviewSkill: [ev("review-skill", -5483)] });
    expect(far.merges[0]!.review.modelRun).toBe(false);
    expect(far.merges[0]!.silentUnreviewed).toBe(true);
  });

  test("a typed and a model-run before one merge are both credited to it, independently", () => {
    // Two pools, each consumed on its own: neither form steals the other's
    // merge. (Within ONE pool a second run can still spill onto the next
    // merge — the inherited residual stated on `modelRunFor`.)
    const l = ledger({
      merges: [merged(0, 10), merged(20_000, 11)],
      reviewTyped: [ev("review-typed", -300)],
      reviewSkill: [ev("review-skill", -120)],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(10)!.review).toMatchObject({
      typed: true,
      typedDeltaSec: -300,
      modelRun: true,
      modelRunDeltaSec: -120,
    });
    expect(byPr.get(11)!.review.typed).toBe(false);
    expect(byPr.get(11)!.review.modelRun).toBe(false);
  });

  test("a stated triviality exempts the merge; a stated floor makes it loud, not silent", () => {
    const exempt = ledger({
      merges: [merged(0, 10)],
      gates: [ev("triviality", -5)],
    });
    expect(exempt.merges[0]!.unreviewed).toBe(false);

    // Unreviewed but STATED: the review floor was spoken and not satisfied. That
    // is a decision, not a silence, and only the silence is the alarm.
    const stated = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-review-floor", -5, { quote: "Review floor: not satisfied" })],
    });
    expect(stated.merges[0]!.unreviewed).toBe(true);
    expect(stated.merges[0]!.silentUnreviewed).toBe(false);
  });
});

describe("mode, campaigns and compliance", () => {
  test("an associated campaign gate makes the merge a campaign merge", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-campaign", -5, { prNumber: 3, quote: "campaign gate PR 3/6: reviewed" })],
    });
    expect(l.merges[0]!.mode).toBe("campaign");
    // The campaign gate's pr_number is an INDEX, never a PR number.
    expect(l.merges[0]!.campaignIndex).toBe(3);
    expect(l.merges[0]!.prNumber).toBe(10);
    expect(l.campaigns[0]!.campaignIndex).toBe(3);
    expect(l.campaigns[0]!.campaignTotal).toBe(6);
  });

  test("a fable-orchestrate span makes it a campaign when no gate was stated", () => {
    const l = ledger({ merges: [merged(0, 10)], campaignSessions: new Set(["s1"]) });
    expect(l.merges[0]!.mode).toBe("campaign");
    expect(l.merges[0]!.campaignIndex).toBeNull();
    expect(l.campaigns).toHaveLength(1);
    expect(l.campaigns[0]!.merges).toBe(1);
  });

  test("a campaign older than the phrase reports NO DATA, not a violation", () => {
    // The compressed campaign line was standardized on 2026-08-07 (claude-skills
    // b1f080f); before it, campaigns wrote "**Pre-merge gate**" and "Landing
    // gate:", so the anchor scores 1 row EVER and the closing gate 0. That is
    // missing data, and a card that renders it as 0-of-N is asserting compliance
    // it cannot know. The fixture epoch is 2026-08-06, i.e. the day before.
    const before = ledger({ merges: [merged(0, 10)], campaignSessions: new Set(["s1"]) });
    expect(before.campaigns[0]!.preStandardPhrase).toBe(true);
    // The boundary is an INSTANT in Europe/Oslo, not a bare UTC date: a campaign
    // that ended at 00:30 Oslo on the 7th (22:30Z on the 6th) HAD the phrase.
    const evening = ledger({
      merges: [merged(0, 10, { timestamp: "2026-08-06T22:30:00.000Z" })],
      campaignSessions: new Set(["s1"]),
    });
    expect(evening.campaigns[0]!.preStandardPhrase).toBe(false);
    // ...and a campaign that ran after the boundary is scored normally: it had
    // the rule, so a missing line is a missing line.
    const after = ledger({
      merges: [merged(0, 10, { timestamp: "2026-08-07T09:00:00.000Z" })],
      campaignSessions: new Set(["s1"]),
    });
    expect(after.campaigns[0]!.preStandardPhrase).toBe(false);
  });

  test("the split check is counted per SESSION at the 2nd PR, not per merge", () => {
    // A three-merge session that stated the check once, at the 2nd merge, is
    // compliant. Counting per merge would score it 1/3 forever.
    const l = ledger({
      merges: [merged(0, 1), merged(600, 2), merged(1800, 3)],
      gates: [ev("gate-split-check", 590)],
    });
    expect(l.compliance.sessionsPast2ndPR).toBe(1);
    expect(l.compliance.sessionsWithSplitCheck).toBe(1);
    expect(l.compliance.splitCheckStated).toBe(1);
  });

  test("a session that never reached a 2nd PR is not in the split-check denominator", () => {
    const l = ledger({ merges: [merged(0, 1)] });
    expect(l.compliance.sessionsPast2ndPR).toBe(0);
    expect(l.compliance.sessionsWithSplitCheck).toBe(0);
  });

  test("the campaign gate line is counted over CAMPAIGN merges only", () => {
    // The Pipeline page's coverage tile. A merge in a session that never
    // declared a campaign at all is compliant without a compressed line, so it
    // sits outside this denominator entirely — putting it in would score every
    // ad-hoc week as a campaign violation.
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-campaign", -5, { prNumber: 3, quote: "campaign gate PR 3/6: reviewed" })],
    });
    const adhoc = ledger({ merges: [merged(0, 11)] });
    expect(l.compliance.campaignLanded).toBe(1);
    expect(l.compliance.campaignGateStated).toBe(1);
    expect(adhoc.compliance.campaignLanded).toBe(0);
    expect(adhoc.merges[0]!.mode).toBe("ad-hoc");
  });

  test("a campaign merge with no campaign line is in the denominator only", () => {
    // Campaign by the fable-orchestrate span, silent per merge — exactly the
    // shape the round-6 target is about.
    const l = ledger({ merges: [merged(0, 10)], campaignSessions: new Set(["s1"]) });
    expect(l.compliance.campaignLanded).toBe(1);
    expect(l.compliance.campaignGateStated).toBe(0);
  });

  test("a campaign card sums the findings of its merges' verdicts", () => {
    const l = ledger({
      merges: [merged(0, 10), merged(3600, 11)],
      campaignSessions: new Set(["s1"]),
      reviews: [
        {
          toolUseId: "tu_a",
          sessionId: "s1",
          timestamp: at(-60),
          prNumber: 10,
          project: "/repo",
          agentId: "ag1",
          findingsCount: 3,
          empirical: true,
          verdictQuote: "Verdict: 3 findings",
          hasVerdict: true,
        },
        // A verdict that reported NO count contributes 0 rather than dropping
        // the card's total — "the reviewers did not say" is not "no findings".
        {
          toolUseId: "tu_b",
          sessionId: "s1",
          timestamp: at(3540),
          prNumber: 11,
          project: "/repo",
          agentId: "ag2",
          findingsCount: null,
          empirical: false,
          verdictQuote: "Verdict: looks fine",
          hasVerdict: true,
        },
      ],
    });
    expect(l.campaigns[0]!.merges).toBe(2);
    expect(l.campaigns[0]!.findings).toBe(3);
    expect(l.campaigns[0]!.reviewed).toBe(2);
    expect(l.campaigns[0]!.verdictMissing).toBe(1);
  });

  test("`since` reports only the newer merges but keeps the older ones' indices", () => {
    const l = buildPipelineLedger({
      merges: [merged(0, 1), merged(600, 2)],
      gates: [],
      reviewTyped: [],
      reviews: [],
      confirms: [],
      campaignSessions: new Set(),
      sinceIso: at(300),
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.prNumber).toBe(2);
    // The 2nd-PR rule still knows this was the session's second merge.
    expect(l.merges[0]!.indexInSession).toBe(2);
    expect(l.compliance.sessionsPast2ndPR).toBe(1);
  });
});

describe("the exact assignment, the alarm, and the window guards", () => {
  test("a gate is not STRANDED by a greedy pick — the rescue case", () => {
    // Greedy nearest-first takes the globally cheapest pair first. Here the
    // early gate is 10 s from merge 1 and 40 s from merge 2, and the distant one
    // (1190 s before merge 1) is INSIDE merge 1's window and outside merge 2's.
    // Greedy hands the early gate to merge 1 and merge 2 — whose only candidate
    // that was — is reported as having stated nothing: a false
    // silentUnreviewed. The exact assignment prefers covering both merges over
    // the cheaper single pair.
    const l = ledger({
      merges: [merged(0, 1), merged(30, 2)],
      gates: [ev("gate-review-floor", -10), ev("gate-review-floor", -1190)],
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(1)!.gates["gate-review-floor"]).toBeDefined();
    expect(byPr.get(2)!.gates["gate-review-floor"]).toBeDefined();
    expect(l.compliance.silentUnreviewed).toBe(0);
  });

  test("the compressed campaign line satisfies the review floor", () => {
    // The MANDATED shape for a campaign merge states the mechanism inside
    // itself. Keying the floor only on the long form scored every compliant
    // campaign merge a violation, and fired the alarm on any whose reviewer
    // crashed.
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [
        ev("gate-campaign", -20, {
          prNumber: 2,
          quote: "campaign gate PR 2/4: reviewed by three opus-finders, incl. empirical",
        }),
      ],
    });
    expect(l.merges[0]!.floorStatedBy).toBe("campaign");
    expect(l.merges[0]!.unreviewed).toBe(true);
    expect(l.merges[0]!.silentUnreviewed).toBe(false);
    expect(l.compliance.reviewFloorStated).toBe(1);
    expect(
      renderPipelineMarkdown(l, { generatedAt: "x", sinceIso: "y" }),
    ).toContain("| campaign |");
  });

  test("a ledger whose rows are all current carries no extractor caveat", () => {
    // The stale case, rows an older extractor wrote, is called out in the
    // review_run markers_version test further down.
    const current = ledger({
      merges: [merged(0, 10)],
      markersVersion: { events: 4, runs: 4, current: 4 },
    });
    expect(markersVersionCaveat(current.markersVersion)).toBeNull();
    // An empty table is not a stale one.
    expect(markersVersionCaveat({ events: null, runs: null, current: 4 })).toBeNull();
    expect(markersVersionCaveat(null)).toBeNull();
  });

  test("a malformed timestamp does not pass the window check", () => {
    // `Date.parse` returns NaN and every comparison against it is false —
    // including the rejection — so a bad gate used to associate and render
    // `NaN s`.
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-review-floor", 0, { timestamp: "not-a-time" })],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]).toBeUndefined();
    expect(renderPipelineMarkdown(l, { generatedAt: "x", sinceIso: "y" })).not.toContain("NaN");
  });

  test("a review that names a PR this session never merged attaches to nothing", () => {
    // The cross-repo #51 collision: a review of #51 used to fall back to the
    // nearest merge and clear the alarm on #52.
    const l = ledger({
      merges: [merged(0, 52)],
      reviews: [
        {
          toolUseId: "tu_r",
          sessionId: "s1",
          timestamp: at(-60),
          prNumber: 51,
          project: "/repo",
          agentId: "ag1",
          findingsCount: 0,
          empirical: true,
          verdictQuote: "Verdict: clean",
          hasVerdict: true,
        },
      ],
    });
    expect(l.merges[0]!.reviewed).toBe(false);
    expect(l.merges[0]!.silentUnreviewed).toBe(true);
  });

  test("indexInSession counts the session, not the window", () => {
    // Measured: the same merge came out as the session's 6th under one --since
    // and its 4th under another, and the split check was scored against both.
    const full = {
      merges: [merged(0, 1), merged(600, 2), merged(1200, 3)],
      gates: [],
      reviewTyped: [],
      reviews: [],
      confirms: [],
      campaignSessions: new Set<string>(),
    };
    const wide = buildPipelineLedger(full);
    const narrow = buildPipelineLedger({ ...full, sinceIso: at(900) });
    expect(wide.merges.map((m) => m.indexInSession).sort()).toEqual([1, 2, 3]);
    expect(narrow.merges).toHaveLength(1);
    expect(narrow.merges[0]!.indexInSession).toBe(3);
  });

  test("the split check is scored from the raw gate list, not from associations", () => {
    // A compliant three-merge session states the check once, near its 2nd merge.
    // Scored through the association it can be consumed by the 1st merge (which
    // was nearer) and the session then reads as a violation.
    const l = ledger({
      merges: [merged(0, 1), merged(60, 2), merged(1800, 3)],
      gates: [ev("gate-split-check", 30)],
    });
    expect(l.compliance.sessionsPast2ndPR).toBe(1);
    expect(l.compliance.sessionsWithSplitCheck).toBe(1);
  });

  test("a campaign session's UNGATED merges are campaign merges too (R9-3)", () => {
    // This test asserted the opposite until round 9, and the reason it did is
    // worth keeping: the marker was read PER MERGE so that a session which ran a
    // campaign in the morning could not stamp the afternoon's unrelated merge.
    //
    // What that missed is which side of the fraction `mode` sits on.
    // `campaignLanded` is the DENOMINATOR the campaign-gate rate is divided by,
    // so reading the marker per merge moved exactly the campaign merges that
    // skipped their line out of the population the rule is about — measured over
    // the round-9 window, seven merges, and the reported campaign rate rose from
    // 10/34 to 10/27 by excluding its own failures. The afternoon merge now
    // lands in the denominator as a MISS, which is the strict direction rather
    // than the flattering one.
    const l = ledger({
      merges: [merged(0, 1), merged(20_000, 2)],
      gates: [ev("gate-campaign", -20, { prNumber: 1, quote: "campaign gate PR 1/2: reviewed" })],
      campaignSessions: new Set(["s1"]),
    });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(1)!.mode).toBe("campaign");
    expect(byPr.get(2)!.mode).toBe("campaign");
    // ...and the second merge is a miss INSIDE that denominator, not a
    // compliant ad-hoc merge outside it.
    expect(byPr.get(2)!.gates["gate-campaign"]).toBeUndefined();
    expect(l.compliance.campaignLanded).toBe(2);
    expect(l.compliance.campaignGateStated).toBe(1);
  });

  test("`PR 3 of 6` states a campaign total too", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-campaign", -5, { prNumber: 3, quote: "Campaign gate PR 3 of 6: reviewed" })],
    });
    expect(l.campaigns[0]!.campaignTotal).toBe(6);
  });
});

describe("the shared since parser", () => {
  test("a bare YYYY-MM-DD is the start of that local day", () => {
    const iso = parsePipelineSince("2026-08-05", 0);
    expect(new Date(iso).getFullYear()).toBe(2026);
    expect(new Date(iso).getHours()).toBe(0);
  });

  test("a rolled-over date is rejected rather than moved", () => {
    // `new Date(2026, 98, 99)` lands in 2034 without complaining.
    expect(() => parsePipelineSince("2026-99-99", 0)).toThrow(/not a real date/);
    expect(() => parsePipelineSince("2026-02-30", 0)).toThrow(/not a real date/);
  });

  test("an empty or unparseable value is rejected", () => {
    expect(() => parsePipelineSince("", 0)).toThrow(/empty/);
    expect(() => parsePipelineSince("last tuesday", 0)).toThrow(/not a date/);
  });

  test("undefined means the default window", () => {
    const iso = parsePipelineSince(undefined, Date.parse("2026-08-07T00:00:00Z"));
    expect(iso).toBe("2026-07-24T00:00:00.000Z");
  });

  test("an expanded-year instant comes back STRING-SORTABLE", () => {
    // Everything downstream of this parser compares the value it returns as a
    // STRING against 4-digit-year timestamps: SQLite's `timestamp >= ?` in
    // `pipelineLedgerInput`, the rollup's plan filter, the route's own floor. ISO
    // 8601's expanded-year form starts with `+`, which sorts BELOW every digit,
    // so `+275760-09-13` — the largest instant JavaScript has — read as OLDER
    // than every row in the database and the narrowest window there is returned
    // the whole corpus at all three layers.
    const iso = parsePipelineSince("+275760-09-13", 0);
    expect(iso).toBe("9999-12-31T23:59:59.999Z");
    expect(iso > "2026-08-14T00:00:00.000Z").toBe(true);
    // The clamp is a CEILING on the representation, not on the window: an
    // ordinary instant is untouched, to the millisecond.
    expect(parsePipelineSince("2026-08-14T09:41:02.123Z", 0)).toBe("2026-08-14T09:41:02.123Z");
    // The other end needs nothing: a negative year sorts below every row, which
    // is what "older than everything" should do, and both routes clamp it to
    // their floor anyway.
    expect(parsePipelineSince("-000900-01-01T00:00:00Z", 0)).toBe("-000900-01-01T00:00:00.000Z");
  });
});

describe("the SQL half: views and pipelineLedgerInput", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-usage-ledger-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A bare store at `path` — the view-rebuild test needs its own file. */
  const seed0 = (path: string) => new SqliteStore(path, { host: "mini" });

  /** A store seeded with two sessions: one that merged, one that only talked. */
  function seed(): SqliteStore {
    const store = new SqliteStore(join(dir, "t.db"), { host: "mini" });
    const base = {
      host: "mini",
      seq: 0,
      project: "/repo",
      prNumber: null as number | null,
      repo: "/repo",
      markersVersion: 2,
    };
    // The session that merged.
    store.upsertPipelineEvent({
      ...base,
      sessionId: "s_merge",
      uuid: "m1",
      toolUseId: "tu1",
      timestamp: at(0),
      kind: "merge-cmd",
      prNumber: 42,
      quote: "gh pr merge 42",
    });
    store.upsertPipelineEvent({
      ...base,
      sessionId: "s_merge",
      uuid: "m2",
      toolUseId: "tu1",
      timestamp: at(5),
      kind: "merge-ok",
      prNumber: 42,
      quote: "c0ffee (#42)",
    });
    store.upsertPipelineEvent({
      ...base,
      sessionId: "s_merge",
      uuid: "g1",
      toolUseId: "",
      timestamp: at(-20),
      kind: "gate-review-floor",
      quote: "Review floor: satisfied",
    });
    // The session that only TALKED about the rules — noise defense 1.
    store.upsertPipelineEvent({
      ...base,
      sessionId: "s_talk",
      uuid: "g2",
      toolUseId: "",
      timestamp: at(10),
      kind: "gate-review-floor",
      quote: "Review floor: this is a paragraph about the rule",
    });
    return store;
  }

  test("a launch in a session that merged nothing is read when it names a merged PR (v16)", () => {
    // The handoff shape: the review session merged nothing, so the session
    // membership read never saw its launches. It reaches #42 by (repo, PR);
    // a launch naming another PR, or one past the reach, is not read at all.
    const store = seed();
    const launch = (uuid: string, pr: number, sec: number, sessionId = "s_review") => {
      store.upsertPipelineEvent({
        host: "mini",
        sessionId,
        uuid,
        toolUseId: `tu_${uuid}`,
        seq: 0,
        timestamp: at(sec),
        project: "/repo",
        kind: "review-launch",
        prNumber: pr,
        repo: "acme/repo",
        quote: `Review PR https://github.com/acme/repo/pull/${pr}`,
        markersVersion: PIPELINE_MARKERS_VERSION,
      });
      store.upsertLink({ toolUseId: `tu_${uuid}`, agentId: `ag_${uuid}` });
      store.upsertReviewRun({
        agentId: `ag_${uuid}`,
        sessionId,
        timestamp: at(sec + 60),
        findingsCount: 1,
        empirical: true,
        verdictQuote: "Verdict: 1 finding",
        source: "handback",
        markersVersion: PIPELINE_MARKERS_VERSION,
      });
    };
    launch("near", 42, -3600);
    launch("other", 41, -3600);
    launch("far", 42, -16 * 86_400);
    // ...and the merging session's own launch is read ONCE, not again as a
    // cross-session one.
    launch("own", 42, -600, "s_merge");
    const input = store.pipelineLedgerInput(at(-60));
    expect(input.reviews.map((r) => [r.toolUseId, r.repo, r.project]).sort()).toEqual([
      ["tu_near", "acme/repo", "/repo"],
      ["tu_own", "acme/repo", "/repo"],
    ]);
    const l = buildPipelineLedger(input);
    expect(l.merges[0]!.review.verdicts).toBe(2);
    store.close();
  });

  test("a merge's review verdict does not depend on which sessions the route loaded (fix round 1)", () => {
    // sA merges muninn #5 and launches reviews of netgate #8 and huginn #5.
    // sB's attempt at netgate #8 FAILED and sC's retry landed; sH merged
    // huginn #5. Every route must place each launch on the same row: the
    // landed #8 in sC, huginn #5 in sH — never sA's own muninn #5.
    const store = new SqliteStore(join(dir, "route.db"), { host: "mini" });
    const ev = (sessionId: string, uuid: string, sec: number, over: Record<string, unknown>) =>
      store.upsertPipelineEvent({
        host: "mini",
        sessionId,
        uuid,
        toolUseId: `tu_${uuid}`,
        seq: 0,
        timestamp: at(sec),
        project: "/repo",
        kind: "merge-cmd",
        prNumber: null,
        repo: "/repo",
        quote: "q",
        markersVersion: PIPELINE_MARKERS_VERSION,
        ...over,
      } as never);
    const NET = "/src/netgate-monitoring";
    const MUN = "/src/muninn";
    const HUG = "/src/huginn";
    ev("sB", "mB", 0, { prNumber: 8, repo: NET, project: NET, quote: "gh pr merge 8" });
    ev("sC", "mC", 3600, { prNumber: 8, repo: NET, project: NET, quote: "gh pr merge 8" });
    ev("sC", "okC", 3605, { kind: "merge-ok", toolUseId: "tu_mC", prNumber: 8, repo: NET, project: NET });
    ev("sA", "mA", 600, { prNumber: 5, repo: MUN, project: MUN, quote: "gh pr merge 5" });
    ev("sA", "okA", 605, { kind: "merge-ok", toolUseId: "tu_mA", prNumber: 5, repo: MUN, project: MUN });
    ev("sH", "mH", 7200, { prNumber: 5, repo: HUG, project: HUG, quote: "gh pr merge 5" });
    ev("sH", "okH", 7205, { kind: "merge-ok", toolUseId: "tu_mH", prNumber: 5, repo: HUG, project: HUG });
    const launch = (uuid: string, sec: number, pr: number, repo: string) => {
      ev("sA", uuid, sec, { kind: "review-launch", prNumber: pr, repo, project: MUN, quote: "Review" });
      store.upsertLink({ toolUseId: `tu_${uuid}`, agentId: `ag_${uuid}` });
      store.upsertReviewRun({
        agentId: `ag_${uuid}`,
        sessionId: "sA",
        timestamp: at(sec + 60),
        findingsCount: 1,
        empirical: true,
        verdictQuote: "Verdict: 1 finding",
        source: "handback",
        markersVersion: PIPELINE_MARKERS_VERSION,
      });
    };
    launch("l8", -600, 8, "RuneLind/netgate-monitoring");
    launch("l5", -300, 5, "huginn");
    // ...and sA's muninn #6, with a launch naming RuneLind/yggdrasil #6, never
    // merged. yggdrasil merged only #9, in sY, which no route loads for
    // association — but the store reads the repos WHOLE, so the slug resolves
    // on every route, and with no yggdrasil #6 in reach the mis-keyed
    // fallback takes sA's own #6. Unresolved, a slug reaches nothing.
    ev("sA", "mA6", 900, { prNumber: 6, repo: MUN, project: MUN, quote: "gh pr merge 6" });
    ev("sA", "okA6", 905, { kind: "merge-ok", toolUseId: "tu_mA6", prNumber: 6, repo: MUN, project: MUN });
    ev("sY", "mY", 100, { prNumber: 9, repo: "/src/yggdrasil", project: "/src/yggdrasil", quote: "gh pr merge 9" });
    launch("l6", -200, 6, "RuneLind/yggdrasil");

    const reviewed = (input: LedgerInput) =>
      buildPipelineLedger(input)
        .merges.filter((m) => m.reviewed)
        .map((m) => `${m.sessionId}:${m.prNumber}`)
        .sort();
    // The whole ledger...
    expect(reviewed(store.pipelineLedgerInput(at(-3600)))).toEqual(["sA:6", "sC:8", "sH:5"]);
    // ...and every one-session route agrees with it about its own rows.
    const routes: [string, string[]][] = [["sA", ["sA:6"]], ["sB", []], ["sC", ["sC:8"]], ["sH", ["sH:5"]], ["sY", []]];
    for (const [sid, want] of routes) {
      expect([sid, reviewed(store.ledgerInputForSessions([sid]))]).toEqual([sid, want]);
    }
    store.close();
  });

  test("pipeline_gate_event hides gates from sessions that merged nothing", () => {
    const store = seed();
    const rows = store.db
      .query("SELECT session_id FROM pipeline_gate_event ORDER BY session_id")
      .all() as { session_id: string }[];
    expect(rows.map((r) => r.session_id)).toEqual(["s_merge"]);
    store.close();
  });

  test("pipeline_merge_event carries the tool_use_id-matched merge-ok", () => {
    const store = seed();
    const rows = store.db
      .query("SELECT pr_number, merge_ok FROM pipeline_merge_event")
      .all() as { pr_number: number; merge_ok: number }[];
    expect(rows).toEqual([{ pr_number: 42, merge_ok: 1 }]);
    store.close();
  });

  test("an empty tool_use_id never matches another prose event's empty one", () => {
    // Both prose kinds store "" for tool_use_id, so an unqualified join on that
    // column would confirm every composition that shared a session with a gate.
    const store = seed();
    store.upsertPipelineEvent({
      host: "mini",
      sessionId: "s_merge",
      uuid: "sq",
      toolUseId: "",
      seq: 0,
      timestamp: at(30),
      project: "/repo",
      kind: "squash-composed",
      prNumber: 43,
      repo: "/repo",
      quote: "Something (#43)",
      markersVersion: 2,
    });
    const row = store.db
      .query("SELECT merge_ok FROM pipeline_merge_event WHERE pr_number = 43")
      .get() as { merge_ok: number };
    expect(row.merge_ok).toBe(0);
    store.close();
  });

  test("the verify query's tie-break is `seq`, not the row order (fix round 2)", () => {
    // LAST-WINS settles a collision in the verify dedup, so which statement is
    // last is this ORDER BY. A recap restates several rounds inside ONE
    // assistant turn, so the duplicate and the statement it supersedes share a
    // timestamp to the second and are separated only by `seq`.
    //
    // THE TWO ROWS COLLIDE ON PURPOSE: same round, same findings, same D (the
    // contract folds the inert count INTO D, so `1 defect, 1 inert fix` and `2
    // defects` are both D = 2). What they differ in is `inertFixes`, which the
    // key leaves out — so exactly one survives, and which one is the question.
    //
    // ...AND THE HIGHER `seq` IS INSERTED FIRST, so it holds the LOWER rowid. A
    // clause that tie-breaks on rowid alone therefore answers differently from
    // one that reads `seq` first, which is what makes this a killing test
    // rather than a restatement of the insertion order.
    const store = new SqliteStore(join(dir, "t.db"), { host: "mini" });
    const base = {
      host: "mini",
      project: "/repo",
      prNumber: null as number | null,
      repo: "/repo",
      kind: "gate-verify" as const,
      toolUseId: "",
      timestamp: at(0),
      sessionId: "s_verify",
      markersVersion: 2,
    };
    store.upsertPipelineEvent({
      ...base,
      uuid: "v-late",
      seq: 1,
      quote: "verify pass (fix round 1): 3 findings, 1 defect, 1 inert fix — merged.",
    });
    store.upsertPipelineEvent({
      ...base,
      uuid: "v-early",
      seq: 0,
      quote: "verify pass (fix round 1): 3 findings, 2 defects — merged.",
    });
    const c = buildPipelineLedger(store.pipelineLedgerInput(at(-3600))).compliance;
    // Both rows reached the parser (the precondition), and they collided.
    expect(c.verifyStatements).toBe(2);
    expect(c.verifyRounds).toBe(1);
    // The seq-1 statement is the one that stands, and it is the one that folded
    // an inert fix into its D.
    expect(c.verifyInertFolded).toBe(1);
    store.close();
  });

  test("pipelineLedgerInput feeds a ledger that sees the merge and its gate", () => {
    const store = seed();
    const l = buildPipelineLedger(store.pipelineLedgerInput(at(-3600)));
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.prNumber).toBe(42);
    expect(l.merges[0]!.state).toBe("merged");
    expect(l.merges[0]!.gates["gate-review-floor"]?.deltaSec).toBe(-20);
    expect(l.compliance.silentUnreviewed).toBe(0);
    store.close();
  });

  test("both sinks stamp their extractor version, and the ledger reads it", () => {
    // The stamp was write-only on `pipeline_event` and absent from `review_run`,
    // so a database half-extracted by an older rule set could not be told from a
    // rebuilt one on either table. The seed writes v2 events.
    const store = seed();
    store.upsertReviewRun({
      agentId: "ag1",
      host: "mini",
      sessionId: "s_merge",
      timestamp: at(-30),
      findingsCount: 0,
      empirical: true,
      verdictQuote: "Verdict: no findings",
      source: "text",
      markersVersion: 3,
    });
    expect(
      store.db.query("SELECT markers_version FROM review_run WHERE agent_id = 'ag1'").get(),
    ).toEqual({ markers_version: 3 });

    const input = store.pipelineLedgerInput(at(-3600));
    expect(buildPipelineLedger(input).markersVersion).toEqual({
      events: 2,
      runs: 3,
      current: PIPELINE_MARKERS_VERSION,
    });
    const caveat = markersVersionCaveat(buildPipelineLedger(input).markersVersion);
    expect(caveat).toContain("pipeline_event at v2");
    expect(caveat).toContain("review_run at v3");
    store.close();
  });

  test("a campaign-skill event makes the session a campaign, with no skill tag", () => {
    // The half the `message_tags` query cannot see: a TYPED `/fable-orchestrate`
    // tags nothing (its user entry has no usage row to tag), so 6 of the audit
    // window's 21 campaign sessions — 55a78b33 among them, three muninn PRs —
    // reported as ad-hoc. This seeded store has no `message_tags` row at all.
    const store = seed();
    expect(buildPipelineLedger(store.pipelineLedgerInput(at(-3600))).merges[0]!.mode).toBe(
      "ad-hoc",
    );
    store.upsertPipelineEvent({
      host: "mini",
      sessionId: "s_merge",
      uuid: "cs1",
      toolUseId: "",
      seq: 0,
      timestamp: at(-1800),
      project: "/repo",
      kind: "campaign-skill",
      prNumber: null,
      repo: null,
      quote: "<command-name>/fable-orchestrate</command-name>",
      markersVersion: 4,
    });
    const l = buildPipelineLedger(store.pipelineLedgerInput(at(-3600)));
    expect(l.merges[0]!.mode).toBe("campaign");
    expect(l.campaigns).toHaveLength(1);
    store.close();
  });

  test("pipelineRepoKeys names the repos a confirm refresh would scrape", () => {
    const store = seed();
    expect(store.pipelineRepoKeys(at(-3600))).toEqual(["/repo"]);
    store.close();
  });

  test("the two pipeline views are REBUILT on open, not left as they were", () => {
    // `CREATE VIEW IF NOT EXISTS` never updates an existing database: probed on
    // a stubbed view, the stub survived a close and re-open. These two are
    // derived and still being calibrated, so a shipped change to their SQL has
    // to reach deployed databases without a migration number per revision.
    const path = join(dir, "views.db");
    const first = seed0(path);
    first.db.exec("DROP VIEW pipeline_merge_event");
    first.db.exec("CREATE VIEW pipeline_merge_event AS SELECT 1 AS host");
    first.close();
    const again = new SqliteStore(path, { host: "mini" });
    const cols = (again.db.query("PRAGMA table_info(pipeline_merge_event)").all() as {
      name: string;
    }[]).map((c) => c.name);
    expect(cols).toContain("merge_ok");
    expect(cols).toContain("pr_number");
    again.close();
  });

  test("a review-typed event reaches the ledger through the session read", () => {
    const store = seed();
    store.upsertPipelineEvent({
      host: "mini",
      sessionId: "s_merge",
      uuid: "rt",
      toolUseId: "",
      seq: 0,
      timestamp: at(-900),
      project: "/repo",
      kind: "review-typed",
      prNumber: null,
      repo: "/repo",
      quote: "/code-review medium",
      markersVersion: 3,
    });
    const l = buildPipelineLedger(store.pipelineLedgerInput(at(-3600)));
    expect(l.merges[0]!.review.typed).toBe(true);
    expect(l.merges[0]!.reviewed).toBe(true);
    store.close();
  });

  test("a review-skill event reaches the ledger through the session read", () => {
    const store = seed();
    store.upsertPipelineEvent({
      host: "mini",
      sessionId: "s_merge",
      uuid: "rs",
      toolUseId: "tu-skill",
      seq: 0,
      timestamp: at(-900),
      project: "/repo",
      kind: "review-skill",
      prNumber: null,
      repo: "/repo",
      quote: "Launching skill: code-review",
      markersVersion: 18,
    });
    const l = buildPipelineLedger(store.pipelineLedgerInput(at(-3600)));
    expect(l.merges[0]!.review.modelRun).toBe(true);
    expect(l.merges[0]!.review.typed).toBe(false);
    expect(l.merges[0]!.reviewed).toBe(true);
    store.close();
  });

  // v22: a `/code-review` run placed by its arguments, through the store.
  const pipe = (store: SqliteStore, over: Partial<PipelineEvent> & { uuid: string; kind: PipelineEvent["kind"] }) =>
    store.upsertPipelineEvent({
      host: "mini",
      sessionId: "s_merge",
      toolUseId: "",
      seq: 0,
      timestamp: at(-900),
      project: "/repo",
      prNumber: null,
      repo: null,
      quote: "q",
      markersVersion: PIPELINE_MARKERS_VERSION,
      ...over,
    });

  test("v22: a typed run naming a PR reaches it by number; one naming none keeps the clock", () => {
    const store = seed();
    pipe(store, { uuid: "rt", kind: "review-typed", timestamp: at(-7200), prNumber: 42, repo: "=", quote: "/code-review medium 42" });
    const l = buildPipelineLedger(store.pipelineLedgerInput(at(-3600)));
    // -7200 s is outside the clock window: only the PR reached it.
    expect(l.merges[0]!.review).toMatchObject({ typed: true, typedDeltaSec: -7200 });
    store.close();
    // A stale pre-fix-round "names none" row (`=`, no PR) reads as the clock.
    const stale = seed();
    pipe(stale, { uuid: "rt0", kind: "review-typed", timestamp: at(-60), repo: "=", quote: "/code-review medium the bench" });
    expect(buildPipelineLedger(stale.pipelineLedgerInput(at(-3600))).merges[0]!.review).toMatchObject({
      typed: true,
      typedDeltaSec: -60,
    });
    stale.close();
  });

  test("v22: a model-run's call target joins by tool_use_id; one naming no PR keeps the clock", () => {
    const store = seed();
    pipe(store, { uuid: "rs", kind: "review-skill", toolUseId: "tu-skill", timestamp: at(-7200), quote: "Launching skill: code-review" });
    expect(buildPipelineLedger(store.pipelineLedgerInput(at(-3600))).merges[0]!.review.modelRun).toBe(false);
    pipe(store, { uuid: "rs-call", kind: "review-skill-target", toolUseId: "tu-skill", seq: 10_000, timestamp: at(-7201), prNumber: 42, repo: "=" });
    expect(buildPipelineLedger(store.pipelineLedgerInput(at(-3600))).merges[0]!.review.modelRun).toBe(true);
    store.close();
  });

  test("v22: a forked run's finder verdict takes the run's placement through parent_agent_id", () => {
    const store = seed();
    pipe(store, { uuid: "rs", kind: "review-skill", toolUseId: "tu-skill", timestamp: at(-7200), quote: "Skill \"code-review\" launched (forked" });
    store.upsertLink({ toolUseId: "tu-skill", agentId: "afork" });
    store.upsertReviewRun({
      agentId: "afinder",
      sessionId: "s_merge",
      timestamp: at(-300),
      findingsCount: 554,
      empirical: true,
      verdictQuote: "Verdict: 554 findings",
      source: "handback",
      markersVersion: PIPELINE_MARKERS_VERSION,
      parentAgentId: "afork",
    });
    expect(store.db.query("SELECT parent_agent_id AS p FROM review_run").all()).toEqual([{ p: "afork" }]);
    // The run named nothing and the clock gave it no row (-7200 s), so its
    // finder is placed by the orphan clock FROM THE RUN'S LAUNCH: the merge.
    expect(buildPipelineLedger(store.pipelineLedgerInput(at(-3600))).merges[0]!.review.verdicts).toBe(1);
    // ...and had it named #42, the finder lands there by number.
    pipe(store, { uuid: "rs-call", kind: "review-skill-target", toolUseId: "tu-skill", seq: 10_000, timestamp: at(-7201), prNumber: 42, repo: "=" });
    const l = buildPipelineLedger(store.pipelineLedgerInput(at(-3600)));
    expect(l.merges[0]!.review).toMatchObject({ verdicts: 1, findings: 554, modelRun: true });
    store.close();
  });

  test("v22: a /code-review run in ANOTHER session reaches the merge its arguments name", () => {
    const store = seed();
    pipe(store, { uuid: "x-rt", kind: "review-typed", sessionId: "s_other", timestamp: at(-86_400), prNumber: 42, repo: "=" });
    pipe(store, { uuid: "x-rs", kind: "review-skill", sessionId: "s_other", toolUseId: "tu-x", timestamp: at(-86_300) });
    pipe(store, { uuid: "x-call", kind: "review-skill-target", sessionId: "s_other", toolUseId: "tu-x", timestamp: at(-86_301), prNumber: 42, repo: "=/repo" });
    // A clock run in the other session reaches nothing here.
    pipe(store, { uuid: "x-rt0", kind: "review-typed", sessionId: "s_other", timestamp: at(-60) });
    const l = buildPipelineLedger(store.pipelineLedgerInput(at(-3600)));
    expect(l.merges[0]!.review).toMatchObject({ typed: true, typedDeltaSec: -86_400, modelRun: true });
    store.close();
  });

  test("merge_confirm upserts and the newest scrape wins", () => {
    const store = seed();
    store.upsertMergeConfirm({
      project: "/repo",
      prNumber: 42,
      sha: "old",
      subject: "s (#42)",
      confirmedAt: at(0),
    });
    store.upsertMergeConfirm({
      project: "/repo",
      prNumber: 42,
      sha: "new",
      subject: "s2 (#42)",
      confirmedAt: at(60),
    });
    expect(store.db.query("SELECT sha FROM merge_confirm").all()).toEqual([{ sha: "new" }]);
    store.close();
  });
});

describe("merge confirmation from git", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-usage-confirm-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a repo key that is an absolute checkout resolves to itself", () => {
    mkdirSync(join(dir, ".git"), { recursive: true });
    expect(resolveRepoPath(dir, undefined)).toBe(dir);
    // A worktree's `.git` is a FILE, and this repo's campaigns run out of them.
    const wt = join(dir, "wt");
    mkdirSync(wt);
    writeFileSync(join(wt, ".git"), "gitdir: /elsewhere\n");
    expect(resolveRepoPath(wt, undefined)).toBe(wt);
  });

  test("a prototype key is not a path", () => {
    // The config builds this map with a null prototype, but the function is
    // exported and takes a plain Record: on an object literal, `constructor`
    // resolves through Object.prototype to a function that then becomes a path.
    expect(resolveRepoPath("constructor", {})).toBeNull();
    expect(resolveRepoPath("toString", {})).toBeNull();
  });

  test("an owner/repo coordinate resolves only through the config", () => {
    expect(resolveRepoPath("acme-org/acme-platform-e2e", undefined)).toBeNull();
    expect(resolveRepoPath("acme-org/acme-platform-e2e", { "acme-org/acme-platform-e2e": "/x" })).toBe(
      "/x",
    );
    // A relative configured path is refused rather than resolved against a cwd
    // this process does not control.
    expect(resolveRepoPath("a/b", { "a/b": "relative/path" })).toBeNull();
  });

  test("a directory with no .git does not resolve", () => {
    expect(resolveRepoPath(dir, undefined)).toBeNull();
  });

  test("the git-log framing survives subjects with newlines and pipes", () => {
    const out = "sha1\x1fFirst (#1)\x1e\nsha2\x1fSecond | thing (#2)\x1e\n";
    expect(parseGitLog(out)).toEqual([
      { sha: "sha1", subject: "First (#1)" },
      { sha: "sha2", subject: "Second | thing (#2)" },
    ]);
  });

  test("only subjects ENDING in (#N) confirm, newest wins per PR", () => {
    const confirms = confirmationsFrom(
      "/repo",
      [
        { sha: "new", subject: "Newest (#7)" },
        { sha: "mid", subject: "a handoff quoting (#7) in the middle of a line" },
        { sha: "old", subject: "Older (#7)" },
        { sha: "x", subject: "no pr number here" },
      ],
      "2026-08-06T12:00:00.000Z",
    );
    expect(confirms).toEqual([
      {
        project: "/repo",
        prNumber: 7,
        sha: "new",
        subject: "Newest (#7)",
        confirmedAt: "2026-08-06T12:00:00.000Z",
      },
    ]);
  });

  test("an unresolvable repo is REPORTED, never silently skipped", async () => {
    const written: LedgerConfirm[] = [];
    const report = await new MergeConfirmRefresher(0).refresh({
      sink: { upsertMergeConfirm: (c) => void written.push(c) },
      repos: ["acme-org/nope", join(dir, "not-a-checkout")],
      repoPaths: undefined,
      sinceIso: at(0),
      runGit: async () => ({ ok: true, out: "" }),
    });
    expect(report.repos.map((r) => r.skipped)).toEqual(["unresolved", "unresolved"]);
    expect(written).toEqual([]);
    expect(report.caveat).toMatch(/git fetch/);
  });

  test("a failing git log is a line in the report, not a thrown refresh", async () => {
    mkdirSync(join(dir, ".git"), { recursive: true });
    const report = await new MergeConfirmRefresher(0).refresh({
      sink: { upsertMergeConfirm: () => {} },
      repos: [dir],
      repoPaths: undefined,
      sinceIso: at(0),
      runGit: async () => ({ ok: false, out: "", error: "not a git repository" }),
    });
    expect(report.repos[0]!.skipped).toBe("git-failed");
    expect(report.repos[0]!.error).toBe("not a git repository");
  });

  test("a failing SINK is its own state, and keeps the rows that landed", async () => {
    // `refresh` promises a page load that it never throws, so a locked database
    // on the tenth row must keep the nine that landed and say how far it got.
    mkdirSync(join(dir, ".git"), { recursive: true });
    const written: LedgerConfirm[] = [];
    const report = await new MergeConfirmRefresher(0).refresh({
      sink: {
        upsertMergeConfirm: (c) => {
          if (written.length >= 1) throw new Error("database is locked");
          written.push(c);
        },
      },
      repos: [dir],
      repoPaths: undefined,
      sinceIso: at(0),
      runGit: async () => ({ ok: true, out: "a\x1fOne (#1)\x1e\nb\x1fTwo (#2)\x1e" }),
    });
    expect(report.repos[0]!.skipped).toBe("sink-failed");
    expect(report.repos[0]!.confirmed).toBe(1);
    expect(report.repos[0]!.error).toBe("database is locked");
    expect(written).toHaveLength(1);
  });

  test("a wholly failed run does not stamp the rate limit", async () => {
    // Nothing was scraped, so the next call must be allowed to try; stamping it
    // would leave the page with no confirmations for ten minutes because of a
    // transient error.
    mkdirSync(join(dir, ".git"), { recursive: true });
    const refresher = new MergeConfirmRefresher(60_000);
    let runs = 0;
    const base = {
      sink: { upsertMergeConfirm: () => {} },
      repoPaths: undefined,
      sinceIso: at(0),
      runGit: async () => {
        runs++;
        return { ok: true, out: "" };
      },
    };
    // A repo list that throws when iterated is the "outside a repo's own
    // scrape" failure the method-level catch exists for.
    const exploding = {
      [Symbol.iterator]() {
        throw new Error("repo list unavailable");
      },
    } as unknown as string[];
    const failed = await refresher.refresh({ ...base, repos: exploding });
    expect(failed.failed).toBe("repo list unavailable");
    expect(failed.throttled).toBeNull();
    // ...and the very next call still runs.
    expect((await refresher.refresh({ ...base, repos: [dir] })).throttled).toBeNull();
    expect(runs).toBe(1);
  });

  test("the refresher rate-limits, and `force` bypasses the interval", async () => {
    mkdirSync(join(dir, ".git"), { recursive: true });
    let runs = 0;
    const refresher = new MergeConfirmRefresher(60_000);
    const opts = {
      sink: { upsertMergeConfirm: () => {} },
      repos: [dir],
      repoPaths: undefined,
      sinceIso: at(0),
      runGit: async () => {
        runs++;
        return { ok: true, out: "sha\x1fThing (#3)\x1e" };
      },
    };
    expect((await refresher.refresh(opts)).throttled).toBeNull();
    expect(runs).toBe(1);
    // A page load moments later must not shell out again.
    expect((await refresher.refresh(opts)).throttled).toBe("too-soon");
    expect(runs).toBe(1);
    expect((await refresher.refresh(opts, true)).throttled).toBeNull();
    expect(runs).toBe(2);
  });

  test("two concurrent refreshes do not both scrape", async () => {
    mkdirSync(join(dir, ".git"), { recursive: true });
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const refresher = new MergeConfirmRefresher(0);
    const opts = {
      sink: { upsertMergeConfirm: () => {} },
      repos: [dir],
      repoPaths: undefined,
      sinceIso: at(0),
      runGit: async () => {
        runs++;
        await gate;
        return { ok: true, out: "" };
      },
    };
    const first = refresher.refresh(opts);
    const second = await refresher.refresh(opts);
    expect(second.throttled).toBe("in-flight");
    release();
    expect((await first).throttled).toBeNull();
    expect(runs).toBe(1);
  });
});

/**
 * THE SERVE PROCESS'S TRIGGER (v15, round-11 R11-3). The mini's `merge_confirm`
 * table was last written on 2026-08-07 because only the CLI ever called the
 * refresher; the ingest tick now fires it through `refreshFromServe`.
 */
describe("the serve tick fires the merge_confirm refresh (v15)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-usage-serveconfirm-"));
    mkdirSync(join(dir, ".git"), { recursive: true });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const storeFor = (written: LedgerConfirm[], repos: string[], seen: string[] = []) => ({
    upsertMergeConfirm: (c: LedgerConfirm) => void written.push(c),
    pipelineRepoKeys: (sinceIso: string) => {
      seen.push(sinceIso);
      return repos;
    },
  });

  test("a due tick scrapes the store's repos and writes what it finds", async () => {
    const written: LedgerConfirm[] = [];
    const logs: string[] = [];
    const run = refreshFromServe(new MergeConfirmRefresher(60_000), {
      store: storeFor(written, [dir]),
      repoPaths: undefined,
      runGit: async () => ({ ok: true, out: "abc\x1fShip it (#571)\x1e" }),
      log: (l) => logs.push(l),
    });
    expect(run).not.toBeNull();
    const report = await run!;
    expect(report.throttled).toBeNull();
    expect(written.map((c) => c.prNumber)).toEqual([571]);
    expect(logs).toEqual(["[merge-confirm] 1 new or changed confirmation from 1 of 1 repos"]);
  });

  test("it RETURNS before git runs, so the tick never waits on it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let gitDone = false;
    const run = refreshFromServe(new MergeConfirmRefresher(0), {
      store: storeFor([], [dir]),
      repoPaths: undefined,
      runGit: async () => {
        await gate;
        gitDone = true;
        return { ok: true, out: "" };
      },
      log: () => {},
    });
    // Back on the caller's stack with git still blocked: nothing awaited it.
    expect(run).not.toBeNull();
    expect(gitDone).toBe(false);
    release();
    await run;
    expect(gitDone).toBe(true);
  });

  test("a tick inside the interval asks the store NOTHING", async () => {
    const refresher = new MergeConfirmRefresher(60_000);
    const seen: string[] = [];
    const opts = {
      store: storeFor([], [dir], seen),
      repoPaths: undefined,
      runGit: async () => ({ ok: true, out: "" }),
      log: () => {},
    };
    await refreshFromServe(refresher, opts);
    expect(seen).toHaveLength(1);
    // The second tick is inside the ten-minute limit: no query, no run.
    expect(refreshFromServe(refresher, opts)).toBeNull();
    expect(seen).toHaveLength(1);
  });

  test("a store that throws is a log line, never a thrown tick", () => {
    const logs: string[] = [];
    const run = refreshFromServe(new MergeConfirmRefresher(0), {
      store: {
        upsertMergeConfirm: () => {},
        pipelineRepoKeys: () => {
          throw new Error("database is locked");
        },
      },
      repoPaths: undefined,
      log: (l) => logs.push(l),
    });
    expect(run).toBeNull();
    expect(logs).toEqual(["[merge-confirm] repo list failed: database is locked"]);
  });

  test("the window is the pipeline page's widest, read back from now", async () => {
    const seen: string[] = [];
    const nowMs = Date.parse("2026-09-28T12:00:00.000Z");
    await refreshFromServe(new MergeConfirmRefresher(0), {
      store: storeFor([], [], seen),
      repoPaths: undefined,
      nowMs,
      log: () => {},
    });
    expect(seen).toEqual([new Date(nowMs - 90 * 86_400_000).toISOString()]);
  });
});

describe("PR-scoped gate association", () => {
  test("the name RESCUES a merge the clock left uncovered", () => {
    // The rule, in one case: two merges, one gate, and the gate is inside the
    // window of neither. Without scoping both merges state nothing; with it the
    // one the gate NAMES gets it, at 4,000 s.
    const l = ledger({
      merges: [merged(0, 10), merged(60, 11)],
      gates: [
        ev("gate-review-floor", -4000, {
          quote: "**Review floor:** #11 reviewed by code-reviewer, incl. empirical",
        }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(11).gates["gate-review-floor"]!.deltaSec).toBe(-4060);
    expect(by(10).gates["gate-review-floor"]).toBeUndefined();
  });

  test("...and never OVERRIDES what the clock already placed", () => {
    // The order is the whole design and it was the other way round first. Here a
    // session states the floor NOT met while naming its PR, then corrects itself
    // 492 s later WITHOUT repeating the number — which is the corpus habit, and
    // why name-before-clock moved 5 real rows onto superseded text (huginn#106,
    // meadow#157 twice, huginn#120, claude-usage#153). The clock takes the
    // nearer, later statement and the named one does not displace it.
    const l = ledger({
      merges: [merged(1500, 106)],
      gates: [
        ev("gate-review-floor", 41, { quote: "**Review floor: NOT met.** #106 has had no real review" }),
        ev("gate-review-floor", 533, { quote: "**Review floor: NOW MET** — reviewed by the code-reviewer agent" }),
      ],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]!.quote).toContain("NOW MET");
    expect(l.merges[0]!.gates["gate-review-floor"]!.deltaSec).toBe(-967);
  });

  test("...so the rescue cannot strand a neighbour, even when it fires", () => {
    // Name-first removed the row it claimed from the clock's assignment, and an
    // unnamed gate that was the only candidate for a NEIGHBOURING merge could
    // then fall out of that merge's window. The order is what retires that, and
    // this case only demonstrates it if the rescue actually RUNS: the named gate
    // is out of window for both merges, so the clock places the unnamed one on
    // #11 and only then does the rescue fill #10. Both gated, one event each.
    const l = ledger({
      merges: [merged(0, 10), merged(1500, 11)],
      gates: [
        ev("gate-review-floor", 1450, { quote: "**Review floor:** reviewed by code-reviewer" }),
        ev("gate-review-floor", -4000, { quote: "**Review floor:** #10 reviewed, incl. empirical" }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(11).gates["gate-review-floor"]!.quote).not.toContain("#10");
    expect(by(10).gates["gate-review-floor"]!.deltaSec).toBe(-4000);
    expect(l.merges.every((m) => !m.silentUnreviewed)).toBe(true);
  });

  test("the rescue weighs distance the way the clock does, and is replay-stable", () => {
    // Three claims the comments make and nothing pinned: the after-penalty
    // applies inside the rescue too, an untimed candidate sorts LAST, and the
    // tie-break is a total order so a replayed scan cannot pick differently.
    //
    // AFTER-PENALTY: the +1,500 s candidate is 1,500 s away and the -2,000 s one
    // is 2,000 s away, so plain distance would take the later one — weighted, it
    // costs 3,000 against 2,000 and the EARLIER one wins.
    const weighted = ledger({
      merges: [merged(0, 10)],
      gates: [
        ev("gate-review-floor", -2000, { quote: "**Review floor:** #10 reviewed before" }),
        ev("gate-review-floor", 1500, { quote: "**Review floor:** #10 reviewed after" }),
      ],
    });
    expect(weighted.merges[0]!.gates["gate-review-floor"]!.deltaSec).toBe(-2000);

    // UNTIMED SORTS LAST: a candidate whose timestamp will not parse cannot be
    // shown to be nearer, so a real one at 4,000 s beats it — and it is reported
    // as a 0 distance rather than as `NaN s` when it is the only candidate.
    const untimed = ledger({
      merges: [merged(0, 10)],
      gates: [
        ev("gate-review-floor", 0, { timestamp: "not-a-date", quote: "**Review floor:** #10 reviewed, no clock" }),
        ev("gate-review-floor", -4000, { quote: "**Review floor:** #10 reviewed, timed" }),
      ],
    });
    expect(untimed.merges[0]!.gates["gate-review-floor"]!.quote).toContain("timed");
    const alone = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-review-floor", 0, { timestamp: "not-a-date", quote: "**Review floor:** #10 reviewed, no clock" })],
    });
    expect(alone.merges[0]!.gates["gate-review-floor"]!.deltaSec).toBe(0);

    // REPLAY-STABLE: two candidates at the same instant and the same cost, so
    // only the uuid/seq chain can separate them. Built in both input orders —
    // the answer must not depend on which the store handed over first.
    const tied = (flip: boolean) => {
      const a = ev("gate-review-floor", -4000, { uuid: "u-aaa", quote: "**Review floor:** #10 reviewed — A" });
      const b = ev("gate-review-floor", -4000, { uuid: "u-bbb", quote: "**Review floor:** #10 reviewed — B" });
      return ledger({ merges: [merged(0, 10)], gates: flip ? [b, a] : [a, b] }).merges[0]!.gates[
        "gate-review-floor"
      ]!.quote;
    };
    expect(tied(false)).toBe(tied(true));
    expect(tied(false)).toContain("— A");
  });

  test("the NEAREST of two NAMED gates wins the rescue", () => {
    // Inside the rescue the clock still breaks ties, for the same reason: a
    // session that names the same PR twice has superseded the first statement.
    // Both are outside the window here, so only the rescue can place one.
    const l = ledger({
      merges: [merged(5000, 106)],
      gates: [
        ev("gate-review-floor", 41, { quote: "**Review floor: NOT met.** #106 has had no real review" }),
        ev("gate-review-floor", 533, { quote: "**Review floor: NOW MET** — #106 reviewed by the agent" }),
      ],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]!.quote).toContain("NOW MET");
    expect(l.merges[0]!.gates["gate-review-floor"]!.deltaSec).toBe(-4467);
  });

  test("a quote at the byte cap cannot claim a sole name", () => {
    // The stored quote is a head-capped PREFIX with no marker, so a long line
    // whose second `#N` fell past the cut reads as naming one PR. Declining is
    // free: the event still goes to pass 2, where it was before this rule.
    const long = `**Review floor:** #10 reviewed. ${"filler ".repeat(80)}`.slice(0, 512);
    expect(Buffer.byteLength(long, "utf8")).toBe(512);
    expect(soleNamedPr(long)).toBeNull();
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-review-floor", -4000, { quote: long })],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]).toBeUndefined();
  });

  test("an ORDINAL `#N` is not a PR number", () => {
    // `applies round 3's own finding #1 verbatim` (muninn#434's floor line) read
    // as naming muninn#1 — harmless only because that session merged nothing
    // numbered 1. In a repo whose PRs are #1 and #2 it hands #2's floor line to
    // #1 at any distance. 1 of the corpus's 88 sole-named quotes; the other 87
    // survive the guard.
    expect(soleNamedPr("(13199c1) applies round 3's own finding #1 verbatim")).toBeNull();
    expect(soleNamedPr("fixed in review round #2 and re-run")).toBeNull();
    expect(soleNamedPr("**Review floor:** #435 has had four rounds")).toBe(435);
    expect(soleNamedPr("- **Review floor:** PR #313's own body says so")).toBe(313);
  });

  test("a gate naming TWO PRs scopes to neither — it falls back to the clock", () => {
    // The fail-OPEN guard: a line that names several PRs is the gate for none of
    // them in particular, and handing it to one arbitrarily would clear the
    // alarm on a merge nobody stated a gate for. So several-means-null and the
    // clock — which is window-bounded — decides. Here the nearest merge takes it.
    //
    // ON `gate-review-floor`, WHERE THIS CASE USED TO BE SPELLED ON
    // `gate-closing`: since R9-3 a CLOSING gate that names a mechanism for each
    // of several PRs reaches all of them through pass 3, deliberately (see "the
    // enumerating closing gate" below). `soleNamedPr` is unchanged and is still
    // the only name rule the other five associable kinds have, which is what
    // this pins.
    const l = ledger({
      merges: [merged(0, 10), merged(60, 11)],
      gates: [
        ev("gate-review-floor", 30, {
          quote: "**Review floor:** #10 and #11 both reviewed by opus-finder fan-outs.",
        }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(!!by(10).gates["gate-review-floor"]).not.toBe(!!by(11).gates["gate-review-floor"]);
    expect(
      by(10).gates["gate-review-floor"]?.deltaSec ?? by(11).gates["gate-review-floor"]!.deltaSec,
    ).toBe(-30);
  });

  test("a gate naming a PR this session never merged scopes to nothing", () => {
    // The other half of the same rule, and the same one the REVIEW join makes:
    // a name that matches no merge is not a licence to take the nearest one.
    // Here the number is unknown, so only the clock can place it — and it is
    // outside the window, so nothing does.
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [
        ev("gate-review-floor", -4000, {
          quote: "**Review floor:** #99 reviewed by code-reviewer, incl. empirical",
        }),
      ],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]).toBeUndefined();
    expect(l.merges[0]!.silentUnreviewed).toBe(true);
  });

  test("TWO REPOS, one PR number, one session: the rescue refuses", () => {
    // `soleNamedPr` finding one number is not enough — the number has to identify
    // one MERGE, and `(#N)` is minted per repo and reused forever. A real shape
    // here: session f04e659e merged muninn#408 and mimir#1. The gate is placed
    // OUT of the window on purpose, so the clock cannot cover either merge and
    // the rescue is the only rule that could — and it declines, leaving both
    // merges stating nothing rather than clearing one alarm by array order.
    const l = ledger({
      merges: [
        merged(0, 1, { repo: "/repo", project: "/repo" }),
        merged(60, 1, { repo: "/mimir", project: "/mimir", uuid: "u-mimir" }),
      ],
      gates: [
        ev("gate-review-floor", -4000, {
          quote: "**Review floor:** #1 reviewed, incl. empirical",
        }),
      ],
    });
    expect(l.merges.filter((m) => m.gates["gate-review-floor"])).toHaveLength(0);
    expect(l.merges.every((m) => m.silentUnreviewed)).toBe(true);
  });

  test("one gate event is taken by AT MOST ONE merge", () => {
    // The invariant this module's header and `docs/api.md` both state, and the
    // rescue has its own way of breaking it: without the `takenEvent` check an
    // event the clock already placed is a candidate again, and the SAME quote
    // lands on two rows with two different distances — clearing an alarm on a
    // merge nobody stated a gate for. Two merges, one gate naming the further:
    // the clock gives it to #10, and #11 must not also receive it.
    const l = ledger({
      merges: [merged(0, 10), merged(1500, 11)],
      gates: [
        ev("gate-review-floor", 30, {
          quote: "**Review floor:** #11 reviewed by code-reviewer, incl. empirical",
        }),
      ],
    });
    expect(l.merges.filter((m) => m.gates["gate-review-floor"])).toHaveLength(1);
    expect(l.merges.find((m) => m.prNumber === 10)!.gates["gate-review-floor"]).toBeTruthy();
    expect(l.merges.find((m) => m.prNumber === 11)!.gates["gate-review-floor"]).toBeUndefined();
  });

  test("`soleNamedPr` reads a `#N` and refuses everything shaped like one", () => {
    expect(soleNamedPr("**Review floor:** review skipped — #438 is config-only")).toBe(438);
    expect(soleNamedPr("Closing gate: PR 2/4 — muninn #468 reviewed by 3 finders")).toBe(468);
    expect(soleNamedPr("Closing gate: #10, #11 and #12 all landed")).toBeNull();
    expect(soleNamedPr("**Review floor:** reviewed by code-reviewer")).toBeNull();
    // Not a PR number: a colour, a heading marker, and an id too long to be one.
    expect(soleNamedPr("the accent is #438abc")).toBeNull();
    expect(soleNamedPr("## 438 findings")).toBeNull();
    expect(soleNamedPr("run #123456789")).toBeNull();
  });
});

describe("the gated verdict (R7-4)", () => {
  const campaign = { campaignSessions: new Set(["s1"]) };

  test("(a) an associated per-merge gate line gates the merge", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("gate-review-floor", -30, { quote: "**Review floor:** reviewed by code-reviewer, incl. empirical" })],
    });
    expect(l.merges[0]!.gatedBy).toBe("gate");
    expect(l.compliance.gatedMerges).toBe(1);
  });

  test("(b) a single-PR campaign session's CLOSING gate gates its one merge", () => {
    // The PR-per-session form, and the shape `fdbdcf30` (muninn #468) invented:
    // one session, one merge, all three gates said once as a closing gate. The
    // per-merge phrase is absent and the merge is nonetheless gated — that is the
    // whole of R7-4, and why `campaignGateStated` scored 6 of 43 while
    // adjudication found the content present.
    const l = ledger({
      ...campaign,
      merges: [merged(0, 468)],
      gates: [
        ev("gate-closing", -20, {
          quote:
            "Closing gate (campaign session): PR 2/4 — muninn #468 — reviewed by 3-angle " +
            "opus-finder fan-out, empirical pass on each; CI paused — review was the only gate.",
        }),
      ],
    });
    expect(l.merges[0]!.mode).toBe("campaign");
    expect(l.merges[0]!.gatedBy).toBe("closing-single");
    expect(l.compliance.gatedMerges).toBe(1);
    // ...and it SUPPRESSES THE ALARM, which is the half that makes this a fix
    // rather than a metric. The sanctioned line states the mechanism inside
    // itself; without this the mandated PR-per-session shape reads `gated: true`
    // and `silentUnreviewed: true` at once, and the page prints "Gated 1/1"
    // beside "Silently unreviewed 1" while painting that row `--danger`. That is
    // the R7-3b defect class over again — a compliant statement scored as
    // silence — on the shape claude-skills now mandates.
    expect(l.merges[0]!.floorStatedBy).toBe("closing");
    expect(l.merges[0]!.silentUnreviewed).toBe(false);
    expect(l.compliance.silentUnreviewed).toBe(0);
    expect(l.compliance.reviewFloorStated).toBe(1);
    // Still UNREVIEWED, and it must be: no verdict landed and no /code-review was
    // typed. A stated mechanism is a decision, never the evidence of a review.
    expect(l.merges[0]!.unreviewed).toBe(true);
    expect(l.merges[0]!.reviewed).toBe(false);
    // ...and the per-merge counter is UNMOVED. It is the historical series the
    // round-5..7 audits are compared on, so R7-4 is a fourth number beside it.
    expect(l.compliance.campaignGateStated).toBe(0);
  });

  test("...but NOT when the session merged twice", () => {
    // One closing gate cannot say which of two merges it is for, so it counts
    // for neither. The gate still ASSOCIATES to one of them by the clock — that
    // is pass 2 doing its job — and neither merge is `closing-single`.
    const l = ledger({
      ...campaign,
      merges: [merged(0, 468), merged(60, 469)],
      gates: [ev("gate-closing", 30, { quote: "Closing gate: both PRs reviewed by fan-outs." })],
    });
    expect(l.merges.map((m) => m.gatedBy)).toEqual([null, null]);
    expect(l.compliance.gatedMerges).toBe(0);
    // ...and neither one's alarm is suppressed either: the narrow conditions
    // guard `floorStatedBy` and `gatedBy` together, so widening one cannot
    // quietly widen the other.
    expect(l.merges.map((m) => m.floorStatedBy)).toEqual([null, null]);
    expect(l.compliance.silentUnreviewed).toBe(2);
  });

  test("...and NOT on the strength of the closing gate alone (the R9-3 circle)", () => {
    // `closing-single` is a rule about the CAMPAIGN form, and since R9-3 a
    // closing gate is itself enough to put a session's merges in the campaign
    // COLUMN. Those two together would be a circle: the closing gate proving the
    // campaign that qualifies that same closing gate to suppress the alarm. So
    // `closingCovers` keys on `campaignDeclared` — a `gate-campaign` line or a
    // fable-orchestrate span — and never on `mode`.
    const l = ledger({
      merges: [merged(0, 468)],
      gates: [ev("gate-closing", -20, { quote: "Closing gate: done for the day." })],
    });
    expect(l.merges[0]!.mode).toBe("campaign");
    expect(l.merges[0]!.gatedBy).toBeNull();
    expect(l.merges[0]!.floorStatedBy).toBeNull();
    expect(l.merges[0]!.silentUnreviewed).toBe(true);
  });

  test("(c) a stated triviality gates the merge", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      gates: [ev("triviality", -30, { quote: "review skipped: docs-only" })],
    });
    expect(l.merges[0]!.gatedBy).toBe("triviality");
    expect(l.merges[0]!.gated).toBe(true);
  });

  test("a ceremony check is NOT a gate, and a bare merge is not gated", () => {
    // `ceremony-check` is a CHANGE-SIZE decision and says nothing about whether
    // this merge was gated — the same reason it is a separate marker kind.
    const l = ledger({
      merges: [merged(0, 10), merged(600, 11)],
      gates: [ev("ceremony-check", -30, { quote: "ceremony check: 11 lines of behavior — short path" })],
    });
    expect(l.merges.every((m) => m.gatedBy === null)).toBe(true);
    expect(l.compliance.gatedMerges).toBe(0);
  });

  test("gatedMerges is counted over LANDED merges only", () => {
    // Like every other review-side number in `complianceOf`: a composition
    // nobody confirmed is not an ungated merge, it is a merge the ledger cannot
    // say happened.
    const l = ledger({
      merges: [ev("merge-cmd", 0, { prNumber: 10 })],
      gates: [ev("gate-review-floor", -30, { quote: "**Review floor:** reviewed by code-reviewer" })],
    });
    expect(l.merges[0]!.state).toBe("merge-unconfirmed");
    expect(l.merges[0]!.gated).toBe(true);
    expect(l.compliance.landed).toBe(0);
    expect(l.compliance.gatedMerges).toBe(0);
  });
});

/**
 * THE R7-3b CASE, END TO END: the real bytes of session 7f6f07b1 (muninn #438,
 * 2026-08-14) through the live scanner, and out as the row the round-7 audit
 * found misreported. `pr438.jsonl` is three entries copied verbatim — the
 * assistant turn stating the floor and its exemption, the `gh pr merge 438` an
 * hour later, its tool_result — and, first, the 13:54:10 interim-status turn,
 * which is the one production actually associated and the reason this fixture
 * has four entries rather than three. That turn's full text is 1,894 bytes and
 * names SIX PR references (#437, #435, #431, #436 twice, #438); STORED it is
 * head-capped at 512 and only the `#438` survives the cut, so a sole-name rule
 * reading the stored quote calls a three-PR status line a statement about #438.
 * Both guards refuse it — the cap check outright, and the clock because the real
 * statement 18 s later is nearer — and a fixture without it would have pinned a
 * path production does not take.
 *
 * (`message` and `timestamp` are the transcript's own bytes; the CLI metadata
 * keys — `parentUuid`, `requestId`, `version`, `gitBranch`, `slug` and the rest
 * — are stripped, as in every fixture here.)
 *
 * The ledger reported this merge `silentUnreviewed`, the window's only one, and
 * it was a FALSE ALARM. Two suspects were named and only one of them is real:
 *
 * - NOT the phrase. `review skipped — …` uses an em dash where the corpus norm is
 *   a colon, and the em dash is `PHRASE_TAIL`'s own second alternative: the line
 *   mints `gate-review-floor` AND `triviality` under markers v7 unchanged, which
 *   the marker suite now pins beside this one.
 * - THE DISTANCE. The statement is 3,655 s before the merge, against a 1,200 s
 *   association window. Both events existed in the production table the whole
 *   time; nothing associated them, so the row had no gate and no exemption.
 *
 * Fixed by SCOPING and not by widening — see the two-pass comment in
 * `buildPipelineLedger`. The line names `#438` and nothing else, so it is that
 * merge's gate at any distance inside the session.
 */
describe("the #438 incident, scanned", () => {
  const muninn = "/Users/rune/source/private/muninn";
  const scan438 = <T>(use: (l: ReturnType<typeof buildPipelineLedger>) => T): T => {
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-pr438-"));
    try {
      const store = new SqliteStore(join(dir, "p.db"), { host: "mini" });
      makeScanner(store, (p) => p === muninn).scan([
        { dir: join(import.meta.dir, "fixtures", "pipeline"), host: "mini" },
      ]);
      const out = use(buildPipelineLedger(store.pipelineLedgerInput("2026-08-14T00:00:00.000Z")));
      store.close();
      return out;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("the gate the session named #438 in reaches #438, an hour away", () => {
    const row = scan438((l) => l.merges.find((m) => m.prNumber === 438))!;
    expect(row).toBeTruthy();
    expect(row.repo).toBe(muninn);
    expect(row.state).toBe("merged");
    // THE FIX, in the direction the ledger must not be wrong in.
    expect(row.silentUnreviewed).toBe(false);
    expect(row.floorStatedBy).toBe("skip");
    // ...and BOTH kinds the line states are on the row, each carrying the real
    // distance rather than a fabricated one — the association was made on the
    // NAME, and the delta is reported so a reader can see it is outside the
    // window and disagree.
    for (const kind of ["gate-review-floor", "triviality"] as const) {
      expect(row.gates[kind]!.quote).toContain("review skipped — #438 is config-only");
      expect(row.gates[kind]!.deltaSec).toBe(-3655);
      expect(Math.abs(row.gates[kind]!.deltaSec)).toBeGreaterThan(PIPELINE_ASSOC_WINDOW_SEC);
    }
    // The split check in the same turn names NO PR ("1st PR of the session, ~2h
    // in"), so it has nothing to scope on and stays where pass 2 leaves it:
    // unassociated, 3,655 s out. Scoping adds a rule, it does not widen the
    // clock for lines that never named anything.
    expect(row.gates["gate-split-check"]).toBeUndefined();
  });

  test("...and the TRUNCATED three-PR turn beside it does not take the row", () => {
    const row = scan438((l) => l.merges.find((m) => m.prNumber === 438))!;
    // TWO honest statements about #438, 18 s apart, and the nearer one wins.
    // The 13:54:10 turn is an interim status whose #438 LINE is 603 bytes and
    // names that PR and no other — its five other references are on three other
    // lines a per-line quote could never reach. So what keeps it off the row is
    // the CLOCK, not the byte-cap guard, and an earlier version of this comment
    // said otherwise ("a three-PR line") by measuring the TURN instead of the
    // line. The cap guard refuses it too — its stored quote is 512 bytes — but
    // belt and braces is not the same claim as either brace being the reason.
    for (const kind of ["gate-review-floor", "triviality"] as const) {
      expect(row.gates[kind]!.quote).not.toContain("jarvis calendar creds");
      expect(row.gates[kind]!.deltaSec).toBe(-3655);
    }
    expect(soleNamedPr(row.gates["triviality"]!.quote)).toBe(438);
  });

  test("...and the merge counts as GATED, by its per-merge line", () => {
    // R7-4 over the same row: the floor line is an associated per-merge gate, so
    // this reads `gate` — the triviality shape is the fallback for a merge whose
    // only statement is the exemption.
    const l = scan438((x) => x);
    const row = l.merges.find((m) => m.prNumber === 438)!;
    expect(row.gated).toBe(true);
    expect(row.gatedBy).toBe("gate");
    expect(l.compliance.gatedMerges).toBe(1);
    expect(l.compliance.landed).toBe(1);
  });
});

/**
 * THE R6-3 CASE, END TO END: the real bytes of session ca087aa2 through the live
 * scanner into a real store, and out the other side as the ledger row the round-6
 * audit misread. Nothing here is constructed — `pr119.jsonl` is the compound
 * `gh pr create … && gh pr merge --squash --subject "… (#119)"`, its tool_result,
 * and the assistant turn 106 s later that states the exemption mid-sentence.
 *
 * Both halves had to land for the row to come out right: markers v6 gave the
 * merge its NUMBER (#148), and markers v7 gives the session its TRIVIALITY event
 * — without which this docs-only merge reported as `silentUnreviewed`, the one
 * direction this ledger must not be wrong in.
 */
describe("the #119 incident, scanned", () => {
  test("the merge row is exempt (floorStatedBy 'skip'), not silently unreviewed", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-pr119-"));
    try {
      const store = new SqliteStore(join(dir, "p.db"), { host: "mini" });
      makeScanner(store, (p) => p === "/Users/rune/source/private/claude-usage").scan([
        { dir: join(import.meta.dir, "fixtures", "pipeline"), host: "mini" },
      ]);
      const l = buildPipelineLedger(store.pipelineLedgerInput("2026-08-08T00:00:00.000Z"));
      // ONE row for the merge, wearing its own number — the fold that markers v6
      // bought (unnumbered, this merge rendered as two rows, the second a
      // phantom `composed-unconfirmed`).
      const rows = l.merges.filter((m) => m.prNumber === 119);
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.state).toBe("merged");
      expect(row.repo).toBe("/Users/rune/source/private/claude-usage");
      // THE FIX: the exemption is associated, so the row is a stated decision.
      expect(row.floorStatedBy).toBe("skip");
      expect(row.gates["triviality"]).toBeTruthy();
      expect(row.silentUnreviewed).toBe(false);
      // Counted over THIS session's rows, not over the window. The fixture tree
      // holds a second scanned incident (`pr438.jsonl`, the R7-3b case) whose
      // merge lands in this same walk, and a window-global count here would go
      // red for the other incident's reasons.
      expect(
        l.merges.filter((m) => m.sessionId === row.sessionId && m.silentUnreviewed),
      ).toEqual([]);
      // ...and the gate is the one the session really stated, 106 s after the
      // merge — inside the asymmetric after-window, which is why it associates.
      expect(row.gates["triviality"]!.quote).toContain("Gate: review skipped: docs-only");
      expect(row.gates["triviality"]!.deltaSec).toBe(106);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("one predicate for the floor, one gate for the percentages", () => {
  /**
   * A campaign session per `floorStatedBy` value, so the two counters that
   * answer "was the floor stated for this merge" are exercised on all five.
   *
   * WHAT THE AGREEMENT BELOW PINS IS THE NUMERATOR PREDICATE, not the population.
   * Every session here is a campaign session and every merge landed, so the two
   * surfaces are handed one identical population by construction and cannot
   * disagree about it — that half is true of the fixture, not of the code. On the
   * real corpus they do NOT share a population: `campaignCardsOf` counts every
   * merge of a campaign session including `merge-unconfirmed`, `complianceOf`
   * counts landed rows only, and on 2026-09-05 the 90-day window summed 37 across
   * the cards against 36 landed (8 of 124 cards hold a non-landed merge). That
   * split is pre-existing card semantics and out of this slice; what this fixture
   * isolates is the question both surfaces ask of a merge they DO share.
   */
  const everyFloorForm = () =>
    ledger({
      campaignSessions: new Set(["sFloor", "sCampaign", "sClosing", "sSkip", "sNull", "sPair"]),
      merges: [
        merged(0, 1, { sessionId: "sFloor" }),
        merged(100, 2, { sessionId: "sCampaign" }),
        merged(200, 3, { sessionId: "sClosing" }),
        merged(300, 4, { sessionId: "sSkip" }),
        merged(400, 5, { sessionId: "sNull" }),
        // TWO merges, so this session cannot reach `closing` (one closing gate
        // cannot say which merge it covers) and its card is not n/n either —
        // the shape the multi-merge campaign cards on the live dashboard have.
        merged(500, 6, { sessionId: "sPair" }),
        merged(600, 7, { sessionId: "sPair" }),
      ],
      gates: [
        ev("gate-review-floor", -30, { sessionId: "sFloor", quote: "Review floor: reviewed" }),
        ev("gate-campaign", 70, {
          sessionId: "sCampaign",
          prNumber: 2,
          quote: "campaign gate PR 2/5: reviewed by an opus-finder fan-out",
        }),
        ev("gate-closing", 170, {
          sessionId: "sClosing",
          quote:
            "Closing gate (campaign session): PR 2/4 — muninn #468 — reviewed by a fan-out.",
        }),
        ev("triviality", 270, { sessionId: "sSkip", quote: "review skipped: docs-only" }),
        ev("gate-review-floor", 470, { sessionId: "sPair", quote: "Review floor: reviewed" }),
      ],
    });

  test("the campaign card and the compliance count read the SAME floor predicate", () => {
    // THE DEFECT: the card counted `floor` and `campaign` and dropped `closing`,
    // while the window's numerator counted all three. A PR-per-session campaign —
    // the shape claude-skills now mandates — therefore read "Floor stated 0/1" on
    // its own card while the same merge sat inside the window's numerator. Two
    // numbers, one question. Measured 2026-09-05 on the default 14-day window: of
    // the 9 cards with a closing gate, 5 moved 0/1 -> 1/1, one is a stated
    // triviality (still 0/1, correctly) and three are multi-merge sessions that
    // stay 0/N because one closing gate cannot say which merge it covers.
    const l = everyFloorForm();
    // The fixture really does exercise every form; without this the agreement
    // below could hold over three values and nobody would know.
    expect([...l.merges].sort((a, b) => a.prNumber! - b.prNumber!).map((m) => m.floorStatedBy)).toEqual([
      "floor",
      "campaign",
      "closing",
      "skip",
      null,
      "floor",
      null,
    ]);
    const byId = new Map(l.campaigns.map((c) => [c.sessionId, c]));
    expect(byId.get("sFloor")!.reviewFloorStated).toBe(1);
    expect(byId.get("sCampaign")!.reviewFloorStated).toBe(1);
    // The one the copies disagreed about.
    expect(byId.get("sClosing")!.reviewFloorStated).toBe(1);
    // ...and `skip` is still its OWN bucket on both surfaces: a stated triviality
    // is the floor's exemption, not the floor being met, so folding it in would
    // make "floor stated" unable to tell a reviewed merge from one somebody
    // decided not to review.
    expect(byId.get("sSkip")!.reviewFloorStated).toBe(0);
    expect(byId.get("sNull")!.reviewFloorStated).toBe(0);
    expect(byId.get("sPair")!.reviewFloorStated).toBe(1);
    expect(byId.get("sPair")!.merges).toBe(2);
    // The absolute number, not only the agreement: two copies that BOTH dropped
    // `closing` would agree at 3 and this test would pass on a ledger that had
    // stopped counting the mandated PR-per-session form.
    expect(l.compliance.landed).toBe(7);
    expect(l.compliance.reviewFloorStated).toBe(4);
    expect(l.compliance.reviewFloorSkipped).toBe(1);
    // ...and THE AGREEMENT, over the same population.
    expect(l.campaigns.reduce((n, c) => n + c.reviewFloorStated, 0)).toBe(
      l.compliance.reviewFloorStated,
    );
    expect(l.campaigns.reduce((n, c) => n + c.merges, 0)).toBe(l.compliance.landed);
  });

  test("an EMPTY population prints n/a on every count row, never 0/0", () => {
    // `0/0` is not a small number, it is a division nobody may make — and the
    // branch had no test at all: `coverageCount`'s `of > 0` could be widened to
    // `of >= 0` and the whole suite stayed green.
    expect(coverageCount(0, 0)).toBe("n/a");
    expect(coverageCount(0, 3)).toBe("0/3");
    expect(coverageCount(2, 7)).toBe("2/7");
  });

  test("the two window boundaries open at their own instant, and separately", () => {
    // The report grew a private copy of the tiles' two booleans, and one of them
    // was UNOBSERVABLE through either surface: `campaignLineMeasurable` only ever
    // reaches `coverageBig` for `gate-campaign`, a kind no percentage is allowed
    // for anyway, so dropping the term or inverting the `>=` changed no rendered
    // byte. One shared helper, pinned directly, kills both mutations.
    const oneMsBefore = (iso: string) => new Date(Date.parse(iso) - 1).toISOString();

    // At the instant, not the day: Oslo midnight is 22:00Z the day before, and a
    // bare-date comparison drew this line two hours late once already (#118).
    expect(coverageWindowGates(PIPELINE_RULES_STANDARDIZED).rules).toBe(true);
    expect(coverageWindowGates(oneMsBefore(PIPELINE_RULES_STANDARDIZED)).rules).toBe(false);
    expect(coverageWindowGates(PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED).campaignPhrase).toBe(true);
    expect(
      coverageWindowGates(oneMsBefore(PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED)).campaignPhrase,
    ).toBe(false);

    // TWO boundaries a week apart, each read by its own rows — the whole object,
    // so a copy that answered one question twice cannot pass.
    expect(coverageWindowGates(PIPELINE_RULES_STANDARDIZED)).toEqual({
      rules: true,
      campaignPhrase: false,
    });
    expect(coverageWindowGates(oneMsBefore(PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED))).toEqual({
      rules: true,
      campaignPhrase: false,
    });
    expect(coverageWindowGates(PIPELINE_CAMPAIGN_PHRASE_STANDARDIZED)).toEqual({
      rules: true,
      campaignPhrase: true,
    });
    expect(coverageWindowGates(oneMsBefore(PIPELINE_RULES_STANDARDIZED))).toEqual({
      rules: false,
      campaignPhrase: false,
    });
  });
});

/**
 * ROUND 9 — THE FIX-ROUND VERIFY COUNTS (R9-2).
 *
 * The verify gate went live in markers v9 and the round-9 audit found it could
 * not answer the one question it was built for: the injection rate. The line's
 * first number is *findings*, and a verify pass returns findings essentially
 * always (217 of 218 parsed lines), so the mandate grew a DEFECT SLOT and the
 * ledger grew the four counts that read it.
 *
 * Fixtures are invented: this repo is public and a ledger test may not carry
 * transcript lines.
 */
describe("the fix-round verify counts (R9-2)", () => {
  const verify = (quote: string, sessionId: string | null = "s1") => ({ sessionId, quote });

  test("passes and skips are counted apart", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        verify("verify pass (fix round 1): 3 findings — red→green 2/2 — merged."),
        verify("verify pass (fix round 2): 1 finding — red→green 1/1 — merged."),
        verify("verify pass skipped: comments only"),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(2);
    expect(l.compliance.verifySkips).toBe(1);
    // A skip is a stated decision about a round that had nothing to verify, so
    // it is not in the population an injection rate is a rate over.
    expect(l.compliance.verifyWithDefectSlot).toBe(0);
    expect(l.compliance.verifyDefectRounds).toBe(0);
  });

  test("the injection rate is the slot's numerator over the slot's own population", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        verify("verify pass (fix round 1): 5 findings, 2 defects — red→green 3/3 — fixed."),
        verify("verify pass (fix round 2): 4 findings, 0 defects — red→green 2/2 — merged."),
        // ...and one line in the OLD slotless form, which the corpus has ~300
        // of. It counts as a round and NOT as a denominator: the rate is
        // undefined over a line that did not state the number.
        verify("verify pass (fix round 3): 6 findings — red→green 4/4 — merged."),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(3);
    expect(l.compliance.verifyWithDefectSlot).toBe(2);
    expect(l.compliance.verifyDefectRounds).toBe(1);
  });

  /**
   * A SESSION RECAP RESTATES ITS VERIFY LINES, and each restatement is its own
   * `pipeline_event` row — 13 of them in the round-9 window, ~6% over-statement.
   * The key is (session, first 60 characters once the leading markdown is off),
   * so a bullet-formatted repeat of the same line folds and a genuinely
   * different round does not.
   */
  test("a restated verify line is one round, not two", () => {
    const line = "verify pass (fix round 1): 3 findings, 1 defect — red→green 2/2 — fixed.";
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        verify(line),
        verify(`- **${line}**`),
        verify("verify pass (fix round 2): 3 findings, 1 defect — red→green 2/2 — fixed."),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(2);
    expect(l.compliance.verifyWithDefectSlot).toBe(2);
    expect(l.compliance.verifyDefectRounds).toBe(2);
  });

  test("...but the same line in two SESSIONS is two rounds", () => {
    const line = "verify pass (fix round 1): 3 findings, 0 defects — red→green 2/2 — merged.";
    const l = ledger({
      merges: [merged(0, 10), merged(60, 11, { sessionId: "s2", toolUseId: "tu-s2" })],
      verifyEvents: [verify(line, "s1"), verify(line, "s2")],
    });
    expect(l.compliance.verifyRounds).toBe(2);
    expect(l.compliance.verifyWithDefectSlot).toBe(2);
  });

  test("a window with no verify rows reports zeros, never a division", () => {
    const l = ledger({ merges: [merged(0, 10)] });
    expect(l.compliance.verifyRounds).toBe(0);
    expect(l.compliance.verifySkips).toBe(0);
    expect(l.compliance.verifyWithDefectSlot).toBe(0);
    expect(l.compliance.verifyDefectRounds).toBe(0);
  });
});

/**
 * THE INJECTED COUNT (v15, round-11 R11-5). D counts every production defect or
 * inert fix a verify pass found, pre-existing ones included, so the D-rate
 * overstated injection by an amount the line could not express. The line now
 * carries `D defects (I injected)`, and I > 0 over the I-bearing rounds is the
 * injection rate.
 */
describe("the injected slot (R11-5)", () => {
  const verify = (quote: string, sessionId: string | null = "s1") => ({ sessionId, quote });
  const one = (q: string) => parseVerifyStatements(q)[0]!;

  test("I is read off the token after D, and D keeps its meaning", () => {
    const st = one("verify pass (fix round 3): 6 findings, 2 defects (1 injected) — red→green 4/4 — fixed.");
    expect(st).toMatchObject({ findings: 6, defects: 2, injected: 1 });
    // The slot is consumed, so the disposition starts where it did before v15.
    expect(st.disposition).toBe("— red→green 4/4 — fixed.");
  });

  test("the Norwegian slot mirrors D's", () => {
    expect(one("verify pass (fix round 1): 4 funn, 1 defekt (0 innført) — rød→grønn 2/2 — fikset.")).toMatchObject({
      defects: 1,
      injected: 0,
    });
  });

  test("I > D is refused as unreadable, not stored", () => {
    const st = one("verify pass (fix round 2): 4 findings, 1 defect (3 injected) — red→green 3/3 — merged.");
    expect(st.defects).toBe(1);
    expect(st.injected).toBeNull();
  });

  test("an I with no D beside it is no slot", () => {
    // `(1 injected)` after the FINDINGS count names nothing I can be a subset of.
    expect(one("verify pass (fix round 2): 4 findings (1 injected) — red→green 3/3 — merged.").injected).toBeNull();
  });

  test("I is compared with D AFTER the inert fold", () => {
    // The contract counts inert fixes inside D, so `0 defects (1 injected), 2
    // inert fixes` states D = 2 and I = 1 — a subset, not a contradiction.
    expect(one("verify pass (fix round 1): 3 findings, 0 defects (1 injected), 2 inert fixes — merged.")).toMatchObject({
      defects: 2,
      inertFixes: 2,
      injected: 1,
    });
  });

  test("the compliance counts: I-bearing rounds and I > 0 beside the D numbers", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        verify("verify pass (fix round 1): 5 findings, 2 defects (1 injected) — red→green 3/3 — fixed."),
        // Found a defect that was already on main: D > 0 and I = 0.
        verify("verify pass (fix round 2): 4 findings, 1 defect (0 injected) — red→green 2/2 — merged."),
        verify("verify pass (fix round 3): 2 findings, 1 defect — red→green 1/1 — merged."),
      ],
    });
    expect(l.compliance.verifyWithDefectSlot).toBe(3);
    expect(l.compliance.verifyDefectRounds).toBe(3);
    expect(l.compliance.verifyWithInjectedSlot).toBe(2);
    expect(l.compliance.verifyInjectedRounds).toBe(1);
  });

  test("a restatement that ADDS the slot is the same round, and the later one wins", () => {
    // Fix round 1: with I in the key the two became two rounds, and every
    // verify count doubled for a round stated once and recapped once.
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        verify("verify pass (fix round 1): 3 findings, 1 defect — red→green 2/2 — fixed."),
        verify("verify pass (fix round 1): 3 findings, 1 defect (1 injected) — red→green 2/2 — fixed."),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(1);
    expect(l.compliance.verifyWithDefectSlot).toBe(1);
    expect(l.compliance.verifyDefectRounds).toBe(1);
    expect(l.compliance.verifyWithInjectedSlot).toBe(1);
    expect(l.compliance.verifyInjectedRounds).toBe(1);
  });

  test("a slotless restatement AFTER the slotted one keeps the I (fix round 2)", () => {
    // Last-wins with I out of the key dropped the I when the recap came second,
    // and kept it when it came first: the count depended on statement order.
    const orders = [
      ["verify pass (fix round 1): 3 findings, 1 defect (1 injected) — red→green 2/2 — fixed.",
        "verify pass (fix round 1): 3 findings, 1 defect — red→green 2/2 — fixed."],
      ["verify pass (fix round 1): 3 findings, 1 defect — red→green 2/2 — fixed.",
        "verify pass (fix round 1): 3 findings, 1 defect (1 injected) — red→green 2/2 — fixed."],
    ];
    for (const lines of orders) {
      const l = ledger({ merges: [merged(0, 10)], verifyEvents: lines.map((q) => verify(q)) });
      expect(l.compliance.verifyRounds).toBe(1);
      expect(l.compliance.verifyWithInjectedSlot).toBe(1);
      expect(l.compliance.verifyInjectedRounds).toBe(1);
    }
  });

  test("two restatements with different I: the last slotted one wins (fix round 2)", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        verify("verify pass (fix round 1): 3 findings, 2 defects (1 injected) — red→green 2/2 — fixed."),
        verify("verify pass (fix round 1): 3 findings, 2 defects (0 injected) — red→green 2/2 — fixed."),
        verify("verify pass (fix round 1): 3 findings, 2 defects — red→green 2/2 — fixed."),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(1);
    expect(l.compliance.verifyWithInjectedSlot).toBe(1);
    expect(l.compliance.verifyInjectedRounds).toBe(0);
  });

  test("the slot must sit right after D", () => {
    // Anywhere later in the line it is prose, not the slot.
    expect(
      one("verify pass (fix round 1): 3 findings, 2 defects — red→green 2/2 — fixed; see (1 injected) above.").injected,
    ).toBeNull();
  });
});

/**
 * ...and the statement parser itself. `parseVerifyStatements` is pure and
 * TOTAL — `[]` for a quote that states none — because the population is three
 * revisions of one mandate and a parser that read an unparseable line as a zero
 * would report a clean injection rate over lines that said nothing.
 */
describe("parseVerifyStatements", () => {
  test("the mandated line, in full", () => {
    expect(
      parseVerifyStatements(
        "verify pass (fix round 2): 5 findings, 1 defect — red→green 7/7 (2 existence) — fixed.",
      ),
    ).toEqual([
      {
        skip: false,
        round: 2,
        scope: null,
        batch: null,
        items: null,
        findings: 5,
        defects: 1,
        // The mandated line states D whole, so nothing is folded into it.
        inertFixes: null,
        // ...and predates the v15 injected slot, so it states no I.
        injected: null,
        injectedStated: null,
        disposition: "— red→green 7/7 (2 existence) — fixed.".slice(0, 60).toLowerCase(),
        head: [],
        words: ["red", "green", "7", "7", "2", "existence", "fixed"],
        opensLine: true,
        opensSentence: true,
      },
    ]);
  });

  test("the Norwegian and mixed spellings", () => {
    expect(
      parseVerifyStatements("verify pass (fix round 2): 5 funn, 2 defekter — fikset."),
    ).toMatchObject([{ findings: 5, defects: 2, round: 2 }]);
    expect(
      parseVerifyStatements("verify pass (fix round 3): 1 funn, 1 defekt — fikset."),
    ).toMatchObject([{ findings: 1, defects: 1, round: 3 }]);
  });

  test("the old slotless line parses its findings and states no defect count", () => {
    // Null is not zero, and the difference is the whole instrument: `defects:
    // null` keeps the statement OUT of the injection rate's denominator instead
    // of reporting it clean.
    expect(
      parseVerifyStatements("verify pass (fix round 3): 6 findings — red→green 4/4 — merged."),
    ).toMatchObject([{ findings: 6, defects: null }]);
  });

  /**
   * FIX ROUND 1 — the count is the STATEMENT'S own, not the line's.
   *
   * A stored quote is the whole matched LINE, and the first parser read the
   * findings count from anywhere in it. 2 of the 276 corpus quotes state a
   * number before the phrase, and a host line that does reads as the verify
   * statement's tally: `{4, 2}` for a statement that says `0 findings, 0
   * defects`. Both directions are asserted — the host line's numbers are
   * ignored, and the statement's own are read.
   */
  test("a count in the HOST line is not the statement's count", () => {
    const line =
      "review floor: found 4 findings, 2 defects in the diff — " +
      "verify pass (fix round 2): 0 findings, 0 defects — merged.";
    expect(parseVerifyStatements(line)).toMatchObject([{ findings: 0, defects: 0, round: 2 }]);
  });

  /**
   * ...and the pass/skip split is the STATEMENT'S, not a free search. Four
   * corpus rows state a pass and mention a skip later in the same line; the
   * shipped rule counted them as skips (212/46 against 221/37 anchored).
   */
  test("a pass that MENTIONS a skip is a pass", () => {
    expect(
      parseVerifyStatements(
        "verify pass (fix round 2): 3 findings, 0 defects — merged; round 3 will be a " +
          "verify pass skipped: comments only.",
      ).map((v) => v.skip),
    ).toEqual([false, true]);
  });

  /**
   * ...and a RECAP is as many rounds as it restates. 7 of the 276 corpus quotes
   * name several rounds on one line; the shipped rule counted one, wearing the
   * first statement's numbers.
   */
  test("every statement in a recap is its own round", () => {
    const recap =
      "Rounds so far — verify pass (fix round 1): 9 findings, 2 defects — fixed; " +
      "verify pass (fix round 2): 6 findings, 0 defects — merged.";
    expect(parseVerifyStatements(recap)).toMatchObject([
      { round: 1, findings: 9, defects: 2 },
      { round: 2, findings: 6, defects: 0 },
    ]);
  });

  test("the defect slot is read by ADJACENCY, not by search", () => {
    // The mandated form is `X findings, D defects`. A count that turns up
    // somewhere in the disposition is prose about defects, not the slot, and
    // taking it would fold the author's narration into the instrument.
    expect(
      parseVerifyStatements(
        "verify pass (fix round 2): 4 findings — merged, and 2 defects were already fixed.",
      ),
    ).toMatchObject([{ findings: 4, defects: null }]);
  });

  /**
   * ...but the SEPARATOR is not only a comma (fix round 1). The mandate writes
   * one, and a drift to a dash would have zeroed `verifyWithDefectSlot` with
   * nothing going red — an instrument that reports "no data" when the corpus
   * changed punctuation is worse than one that reports a wrong number, because
   * nobody looks for the cause.
   */
  test.each([",", "—"])("the two counts may be joined by %p", (sep) => {
    expect(
      parseVerifyStatements(`verify pass (fix round 2): 4 findings${sep} 1 defect — merged.`),
    ).toMatchObject([{ findings: 4, defects: 1 }]);
  });

  test("a promise is not a statement, on either branch", () => {
    // The same rule the extractor mints by, so anything that minted yields at
    // least one statement here and anything refused there yields none.
    expect(parseVerifyStatements("verify pass (fix round 4): pending — dispatching")).toEqual([]);
    expect(parseVerifyStatements("verify pass (fix round 4) — still pending")).toEqual([]);
    expect(parseVerifyStatements("verify pass skipped — pending — comments only")).toEqual([]);
    expect(parseVerifyStatements("verify pass skipped: comments only")).toMatchObject([
      { skip: true, findings: null, defects: null },
    ]);
  });

  test("...and the count may carry an adjective before its noun", () => {
    // `0 new findings` is a corpus line. The slot still has to OPEN with a
    // digit, which is what keeps the rule a property rather than a vocabulary.
    expect(
      parseVerifyStatements("verify pass (#482 fix round 3): 0 new findings; 1 pre-existing."),
    ).toMatchObject([{ skip: false, findings: 0 }]);
    expect(
      parseVerifyStatements("verify pass (fix round 3): running the suite surfaced 1 finding"),
    ).toEqual([]);
  });

  test("the bracket's scope is carried, for the dedup key", () => {
    expect(parseVerifyStatements("verify pass (muninn #470 fix round 1): 0 findings")).toMatchObject(
      [{ scope: "muninn #470", round: 1 }],
    );
  });

  test("a quote that states nothing yields nothing, and does not throw", () => {
    expect(parseVerifyStatements("Review floor: reviewed by code-reviewer.")).toEqual([]);
    expect(parseVerifyStatements("")).toEqual([]);
  });
});

/**
 * ROUND 9 — THE ENUMERATING CLOSING GATE (R9-3).
 *
 * A closing gate that names several PRs and a MECHANISM for each is the
 * strongest per-merge statement the practice makes, and both existing passes
 * threw it away: the clock hands it to whichever merge is nearest, and
 * `soleNamedPr` refuses it outright for naming more than one `#N`. Six merges
 * in the round-9 window read as ungated behind exactly that — counted across
 * BOTH hosts; this laptop's corpus holds two of them.
 */
describe("the enumerating closing gate (R9-3)", () => {
  const campaign = { campaignSessions: new Set(["s1"]) };
  // Far outside `PIPELINE_ASSOC_WINDOW_SEC`, so nothing here can be the clock
  // doing the work: pass 1 reaches neither merge.
  const FAR = 9000;
  // The session merges in the repo its closing gate NAMES. Since fix round 2 an
  // item carrying a repo-shaped token resolves through the session's own repos
  // or through nothing at all, so a fixture whose token names no merge of this
  // session would be asserting the refusal rather than the rescue.
  const WIDGET = "/src/widget";
  const w = (sec: number, pr: number) => merged(sec, pr, { repo: WIDGET, project: WIDGET });
  const closing = (quote: string, sec = FAR) =>
    ev("gate-closing", sec, { quote, project: WIDGET, repo: WIDGET });

  test("it gates EVERY merge it names with a mechanism", () => {
    const l = ledger({
      ...campaign,
      merges: [w(0, 31), w(120, 32)],
      gates: [
        closing(
          "Closing gate (widget slate): widget #31 reviewed by code-reviewer, empirical; " +
            "widget #32 reviewed by a 3-angle opus-finder fan-out, empirical.",
        ),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(31).gatedBy).toBe("closing-enumerated");
    expect(by(32).gatedBy).toBe("closing-enumerated");
    expect(by(31).floorStatedBy).toBe("closing");
    expect(by(32).floorStatedBy).toBe("closing");
    expect(l.compliance.gatedMerges).toBe(2);
    // ONE event on BOTH rows — the one association in this ledger that is not
    // one-to-one, because the line says so.
    expect(by(31).gates["gate-closing"]!.quote).toBe(by(32).gates["gate-closing"]!.quote);
    // ...and it suppresses the alarm without claiming a review happened.
    expect(l.compliance.silentUnreviewed).toBe(0);
    expect(by(31).reviewed).toBe(false);
    expect(by(31).unreviewed).toBe(true);
  });

  test("a PR the line merely LISTS takes the quote and not the verdict", () => {
    // The mechanism requirement is per PR, not per line. #33 is named without
    // one, so the row carries the gate — an auditor can read what the session
    // said — and is not counted as gated.
    const l = ledger({
      ...campaign,
      merges: [w(0, 31), w(120, 32), w(240, 33)],
      gates: [
        closing(
          "Closing gate (widget slate): widget #31 reviewed by code-reviewer; " +
            "widget #32 reviewed by opus-finder fan-out; widget #33 landed too.",
        ),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(33).gates["gate-closing"]).toBeDefined();
    expect(by(33).gatedBy).toBeNull();
    expect(by(33).floorStatedBy).toBeNull();
    expect(by(33).silentUnreviewed).toBe(true);
    expect(l.compliance.gatedMerges).toBe(2);
  });

  /**
   * WHAT MAKES A LINE AN ENUMERATION — two NAMED merges and at least ONE stated
   * mechanism — asserted from both sides in one test so neither half can be
   * satisfied vacuously.
   *
   * Fix round 2 lowered the mechanism half from two to one, because demanding
   * two made a single negated item cost the whole line (see "one negated item
   * does not cost the line its enumeration" below). It is safe because the gate
   * is decided PER PR: a listed PR with no mechanism takes the quote and not the
   * verdict either way. What the threshold still separates is an enumeration
   * from a handoff list or a slate recap — several PRs and NO mechanism at all.
   */
  test("two named PRs and no mechanism is not an enumeration; one mechanism is", () => {
    const none = ledger({
      ...campaign,
      merges: [w(0, 31), w(120, 32)],
      gates: [closing("Closing gate (widget slate): widget #31 landed; widget #32 landed.")],
    });
    expect(none.merges.map((m) => m.gatedBy)).toEqual([null, null]);
    expect(none.compliance.gatedMerges).toBe(0);

    const one = ledger({
      ...campaign,
      merges: [w(0, 31), w(120, 32)],
      gates: [
        closing("Closing gate (widget slate): widget #31 reviewed by code-reviewer; #32 landed."),
      ],
    });
    const by = (pr: number) => one.merges.find((m) => m.prNumber === pr)!;
    expect(by(31).gatedBy).toBe("closing-enumerated");
    expect(by(32).gatedBy).toBeNull();
    expect(one.compliance.gatedMerges).toBe(1);
  });

  test("...and ONE named PR is never an enumeration, whatever it states", () => {
    // That is the `closing-single` shape, which has session conditions of its
    // own — a two-merge session must not have them waived by a line naming one.
    const l = ledger({
      ...campaign,
      merges: [w(0, 31), w(120, 32)],
      gates: [
        closing("Closing gate: widget #31 reviewed by code-reviewer, empirical, two verify passes."),
      ],
    });
    expect(l.merges.map((m) => m.gatedBy)).toEqual([null, null]);
  });

  test("a mechanism named in ANOTHER item does not reach across the list", () => {
    // The segment is the list item or sentence. `#31` is in a bullet with no
    // mechanism and `#32`'s bullet has one, so only #32 is gated — which is what
    // stops a single "reviewed by" at the end of a long line from covering
    // every PR above it.
    const l = ledger({
      ...campaign,
      merges: [w(0, 31), w(120, 32)],
      gates: [
        closing(
          "Closing gate (widget slate):\n- widget #31 landed\n" +
            "- widget #32 reviewed by code-reviewer\n- widget #40 reviewed by opus-finder angles.",
        ),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(32).gatedBy).toBe("closing-enumerated");
    expect(by(31).gatedBy).toBeNull();
  });

  test("it never MOVES an association the clock already made", () => {
    // Strictly additive, like pass 2. The nearer closing gate keeps #31; the
    // enumeration fills #32's hole and still supplies #31's verdict, because the
    // mechanism it names is a fact about the session's statement whichever quote
    // sits on the row.
    const near = closing("Closing gate: widget #31, done.", -20);
    const l = ledger({
      ...campaign,
      merges: [w(0, 31), w(120, 32)],
      gates: [
        near,
        closing(
          "Closing gate (widget slate): widget #31 reviewed by code-reviewer; " +
            "widget #32 reviewed by opus-finder fan-out.",
        ),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(31).gates["gate-closing"]!.quote).toBe(near.quote);
    expect(by(32).gates["gate-closing"]!.quote).toContain("opus-finder");
    expect(l.compliance.gatedMerges).toBe(2);
  });

});

/**
 * ROUND 9 — THE TWO REPO-KEY RESIDUALS (R9-5).
 *
 * The cross-repo attribution class round 8 closed left two rows behind: a merge
 * recorded under a `-R owner/repo` slug whose casing differs from the configured
 * key, and a merge keyed to the DIRECTORY ABOVE a repository.
 */
describe("the repo-key residuals (R9-5)", () => {
  test("a slug and its checkout path are one row across a CASE difference", () => {
    // GitHub coordinates are case-insensitive, so `gh -R Acme/Widget pr merge`
    // and `gh -R acme/widget pr merge` name one repository — and keying on the
    // raw string split them into two ledger rows, one holding the gates and the
    // other the alarm. That is the same split `repoPaths` exists to close, one
    // casing away.
    //
    // BOTH DIRECTIONS, because they are held by two different pieces of code and
    // each one alone leaves the other case broken: the configured key spelled
    // one way and the merge the other is `repoAliasMap`'s folded ENTRY, and the
    // merge spelled a third way is `canonRepoKey`'s folded LOOKUP.
    const rows = (slug: string) => [
      ev("squash-composed", 0, {
        prNumber: 41,
        toolUseId: `tu_a_${slug}`,
        repo: "/src/widget",
        project: "/src/widget",
        quote: "Add the widget picker (#41)",
      }),
      ev("merge-cmd", 6000, {
        prNumber: 41,
        mergeOk: 1,
        toolUseId: `tu_b_${slug}`,
        repo: slug,
        project: "/src/widget",
      }),
    ];
    // ...and it really is the alias map doing it: with no config the two keys
    // are two rows in either direction.
    expect(ledger({ merges: rows("Acme/Widget") }).merges).toHaveLength(2);
    expect(ledger({ merges: rows("acme/widget") }).merges).toHaveLength(2);

    const lowerKey = ledger({
      merges: rows("Acme/Widget"),
      repoAliases: repoAliasMap({ "acme/widget": "/src/widget" }),
    });
    expect(lowerKey.merges).toHaveLength(1);
    expect(lowerKey.merges[0]!.repo).toBe("/src/widget");
    expect(lowerKey.merges[0]!.state).toBe("merged");

    const mixedKey = ledger({
      merges: rows("acme/widget"),
      repoAliases: repoAliasMap({ "Acme/Widget": "/src/widget" }),
    });
    expect(mixedKey.merges).toHaveLength(1);
    expect(mixedKey.merges[0]!.repo).toBe("/src/widget");
    expect(mixedKey.merges[0]!.state).toBe("merged");
  });

  test("...and an AMBIGUOUS case fold is dropped rather than guessed", () => {
    // Two configured keys differing only by case, pointing at different
    // checkouts, make the folded spelling ambiguous — and an ambiguous alias
    // resolves a merge into whichever entry came last. Both EXACT spellings go
    // on resolving; only the tolerance is lost.
    //
    // ASKED THROUGH `canonRepoKey`, which is the seam every repo key goes
    // through: fix round 1 moved the folded entries into a namespace of their
    // own so a fold can never masquerade as an exact configured key, and a test
    // reading the raw map would be testing the storage rather than the rule.
    const mixed = repoAliasMap({ "Acme/Widget": "/src/one", "ACME/WIDGET": "/src/two" });
    expect(canonRepoKey("Acme/Widget", mixed)).toBe("/src/one");
    expect(canonRepoKey("ACME/WIDGET", mixed)).toBe("/src/two");
    expect(canonRepoKey("acme/widget", mixed)).toBe("acme/widget");

    // ...AND THE COLLISION THE FIRST GUARD COULD NOT SEE: when one of the two
    // spellings is ALREADY lowercase, the first cut returned early before
    // registering it, so the pair never collided and the lowercase entry won.
    // The lowercase key still resolves as itself — it is an exact key — while
    // the FOLD of the other spelling resolves to nothing.
    const lower = repoAliasMap({ "acme/widget": "/src/one", "Acme/Widget": "/src/two" });
    expect(canonRepoKey("acme/widget", lower)).toBe("/src/one");
    expect(canonRepoKey("Acme/Widget", lower)).toBe("/src/two");
    expect(canonRepoKey("ACME/WIDGET", lower)).toBe("ACME/WIDGET");

    // ...while an unambiguous one resolves, which is what makes the lines above
    // a decision rather than a missing feature.
    expect(canonRepoKey("acme/widget", repoAliasMap({ "Acme/Widget": "/src/one" }))).toBe(
      "/src/one",
    );
  });

  test("a key ABOVE a configured checkout is reported, never rewritten", () => {
    // The half the extractor cannot resolve: the merge ran in a directory that
    // holds two checkouts and the session was working in neither, so both
    // candidate answers are guesses. The row keeps the key it was recorded under
    // and says the key is unusable.
    const l = ledger({
      merges: [merged(0, 51, { repo: "/src", project: "/elsewhere/tool" })],
      repoAliases: repoAliasMap({ "acme/widget": "/src/widget" }),
    });
    expect(l.merges[0]!.repo).toBe("/src");
    expect(l.merges[0]!.repoKeyUnresolved).toBe(true);
  });

  test("...and a key that IS a checkout, or a coordinate, is not flagged", () => {
    // `/src/widget` is the checkout, not the directory above it; `acme/widget`
    // is not a path at all and is never "above" anything, which is what keeps a
    // coordinate whose text is a prefix of another from reading as a mis-key.
    const aliases = repoAliasMap({ "acme/widget": "/src/widget" });
    const path = ledger({
      merges: [merged(0, 52, { repo: "/src/widget", project: "/src/widget" })],
      repoAliases: aliases,
    });
    expect(path.merges[0]!.repoKeyUnresolved).toBe(false);
    const slug = ledger({
      merges: [merged(0, 53, { repo: "acme/widget", project: "/elsewhere/tool" })],
      repoAliases: aliases,
    });
    expect(slug.merges[0]!.repoKeyUnresolved).toBe(false);
  });

  test("a key above the SESSION'S OWN project is flagged on a stored row", () => {
    // Markers v12 resolves this at extraction, so what reaches the ledger is a
    // row a PREVIOUS extractor wrote — every stored row keeps its old key until
    // `make rebuild-pipeline`. The flag is what makes
    // those visible in the meantime, with no `repoPaths` entry needed.
    const l = ledger({
      merges: [merged(0, 54, { repo: "/src", project: "/src/widget" })],
    });
    expect(l.merges[0]!.repo).toBe("/src");
    expect(l.merges[0]!.repoKeyUnresolved).toBe(true);
  });
});

/**
 * FIX ROUND 1 — the findings three independent finders returned on this PR's
 * first cut, as executable cases. Fixtures are invented: this repo is public.
 */
describe("fix round 1 — the verify counts read the statement, not the line", () => {
  const verify = (quote: string, sessionId: string | null = "s1") => ({ sessionId, quote });

  /**
   * THE DEDUP KEY IS THE STATEMENT'S CONTENT, not its line's first 60
   * characters. Two rounds of one campaign session whose lines agree for 60
   * characters and diverge after are two rounds — folding them SHRINKS the
   * denominator and INFLATES the injection rate, the opposite of the under-count
   * the first docstring claimed.
   */
  test("two UNSCOPED statements of round 1 are ONE round from v13, and say so", () => {
    // THE TRADE R10-5 MAKES, pinned in the direction it now runs. Until v13 the
    // dedup key was the statement's whole content, so these two — a campaign
    // session's round 1 on two different PRs, distinguished only by their
    // disposition — counted as two rounds. From v13 a NUMBERED round is keyed on
    // (session, PR scope, round) and the last statement wins, because the round-10
    // window's 36 duplicate (session, round) statements were recaps RE-TALLYING
    // the round they restated, which a content key cannot fold.
    //
    // The cost is exactly this shape: two rounds numbered the same in one
    // session with NO PR scope to tell them apart. The scope slot is what keeps
    // them apart (the test below), and the raw count stays on the payload.
    const head = "**verify pass (fix round 1): 5 findings, 0 defects — merged, ";
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        verify(`${head}the slides route is live on the scratch server.**`),
        verify(`${head}the picker route is live on the scratch server.**`),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(1);
    expect(l.compliance.verifyWithDefectSlot).toBe(1);
    // ...and the fold is visible rather than silent.
    expect(l.compliance.verifyStatements).toBe(2);
  });

  test("...while the same two rounds SCOPED to their own PRs stay two", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        verify("**verify pass (#10 fix round 1): 5 findings, 0 defects — merged.**"),
        verify("**verify pass (#11 fix round 1): 5 findings, 0 defects — merged.**"),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(2);
  });

});

/**
 * FIX ROUND 1 — the enumerating rescue resolves a `#N` to a MERGE, not to a
 * number. The BLOCKER of the round: pass 3 matched `prNumber` with no repo
 * comparison, so a gate naming one repo's PR cleared another repo's alarm.
 */
describe("fix round 1 — the enumeration is keyed on (repo, PR)", () => {
  const campaign = { campaignSessions: new Set(["s1"]) };
  const FAR = 9000;
  const WIDGET = "/src/widget";
  const GADGET = "/src/gadget";
  const w = (sec: number, pr: number) =>
    merged(sec, pr, { repo: WIDGET, project: WIDGET });
  const g = (sec: number, pr: number) =>
    merged(sec, pr, { repo: GADGET, project: GADGET });
  const closing = (quote: string, project = WIDGET) =>
    ev("gate-closing", FAR, { quote, project, repo: project });
  const by = (l: ReturnType<typeof ledger>, repo: string, pr: number) =>
    l.merges.find((m) => m.repo === repo && m.prNumber === pr)!;

  test("a gate naming one repo's PR does not gate another repo's same number", () => {
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), g(60, 21), w(120, 22)],
      gates: [
        closing(
          "Closing gate (widget slate): widget #21 reviewed by code-reviewer, empirical; " +
            "#22 reviewed by a 3-angle opus-finder fan-out.",
        ),
      ],
    });
    // The qualified `widget #21` reaches widget and nothing else...
    expect(by(l, WIDGET, 21).gatedBy).toBe("closing-enumerated");
    // ...and the bare `#22` reaches the session's own project.
    expect(by(l, WIDGET, 22).gatedBy).toBe("closing-enumerated");
    // THE BLOCKER: gadget #21 is a different merge in a different repository and
    // the line says nothing about it. It must keep its alarm.
    expect(by(l, GADGET, 21).gatedBy).toBeNull();
    expect(by(l, GADGET, 21).floorStatedBy).toBeNull();
    expect(by(l, GADGET, 21).gates["gate-closing"]).toBeUndefined();
    expect(by(l, GADGET, 21).silentUnreviewed).toBe(true);
    expect(l.compliance.gatedMerges).toBe(2);
  });

  test("a bare `#N` two repos answer to associates to NOTHING", () => {
    // The session's own project is what a bare number resolves to, so a gate
    // stated from a third checkout names no merge at all — which is the promise
    // `docs/api.md` makes about a multi-PR line: it scopes to nothing.
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), g(60, 21)],
      gates: [
        closing(
          "Closing gate: #21 reviewed by code-reviewer; #99 reviewed by opus-finder fan-out.",
          "/src/other",
        ),
      ],
    });
    expect(l.merges.map((m) => m.gatedBy)).toEqual([null, null]);
    expect(l.compliance.gatedMerges).toBe(0);
  });

  test("the item's repo TOKEN is what resolves it, not the session's project", () => {
    // Stated from a third checkout, so the session's project settles nothing and
    // only the token can: `widget #21` reaches widget, `gadget #21` reaches
    // gadget, and neither reaches the other.
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), g(60, 21)],
      gates: [
        closing(
          "Closing gate: widget #21 reviewed by code-reviewer; " +
            "gadget #21 reviewed by a 3-angle opus-finder fan-out.",
          "/src/other",
        ),
      ],
    });
    expect(by(l, WIDGET, 21).gatedBy).toBe("closing-enumerated");
    expect(by(l, GADGET, 21).gatedBy).toBe("closing-enumerated");
    expect(by(l, WIDGET, 21).gates["gate-closing"]).toBeDefined();
  });

  test("a middle dot separates items, as the corpus's own closing gate does", () => {
    // The live four-PR gate (session 8287ebe1) joins its items with `·` and
    // nothing else — no newline, no semicolon, no sentence end.
    //
    // THE LAST ITEM IS WHERE IT MATTERS: every other `#N` is bounded by the next
    // one, but the last has nothing after it, so without the separator its
    // window runs to the end of the line and swallows a clause that states a
    // mechanism for the slate rather than for that PR.
    const l = ledger({
      ...campaign,
      merges: [w(0, 71), w(60, 72), w(120, 73)],
      gates: [
        closing(
          "Closing gate: widget #71 reviewed by code-reviewer; " +
            "widget #72 reviewed by code-reviewer; widget #73 landed · " +
            "a full opus-finder fan-out ran on everything else",
        ),
      ],
    });
    expect(by(l, WIDGET, 71).gatedBy).toBe("closing-enumerated");
    expect(by(l, WIDGET, 72).gatedBy).toBe("closing-enumerated");
    expect(by(l, WIDGET, 73).gatedBy).toBeNull();
  });

  /**
   * THE MECHANISM WINDOW ENDS AT THE NEXT `#N`. It used to run to the end of the
   * segment, so a mechanism BLED BACKWARDS across a comma-joined list and gated
   * a PR the line says was not reviewed. The docstring claimed commas do not
   * bleed and the test that covered it used newline bullets, so nothing was red.
   */
  test("a mechanism does not bleed backwards across a comma-joined list", () => {
    const l = ledger({
      ...campaign,
      merges: [w(0, 31), w(60, 32), w(120, 33)],
      gates: [
        closing(
          "Closing gate: landed widget #33, widget #31 reviewed by opus-finder, " +
            "widget #32 reviewed by code-reviewer.",
        ),
      ],
    });
    expect(by(l, WIDGET, 31).gatedBy).toBe("closing-enumerated");
    expect(by(l, WIDGET, 32).gatedBy).toBe("closing-enumerated");
    expect(by(l, WIDGET, 33).gatedBy).toBeNull();
    expect(by(l, WIDGET, 33).silentUnreviewed).toBe(true);
  });

  /**
   * A MECHANISM NAMED AFTER A DENIAL IS A DENIAL. Naming a mechanism and stating
   * that it ran are different sentences, and `gatedBy` reads the second.
   */
  const NEGATED: [string, string][] = [
    ["an explicit NOT", "widget #40 was NOT reviewed by anyone"],
    ["a future need", "still open — widget #40 needs a code-reviewer pass"],
    ["a Norwegian denial", "widget #40 ikke reviewed by anyone"],
  ];
  test.each(NEGATED)("a denied mechanism does not gate: %s", (_name, item) => {
    const l = ledger({
      ...campaign,
      merges: [w(0, 40), w(60, 41), w(120, 42)],
      gates: [
        closing(
          `Closing gate: ${item}; widget #41 reviewed by code-reviewer; ` +
            "widget #42 reviewed by code-reviewer.",
        ),
      ],
    });
    expect(by(l, WIDGET, 41).gatedBy).toBe("closing-enumerated");
    expect(by(l, WIDGET, 42).gatedBy).toBe("closing-enumerated");
    expect(by(l, WIDGET, 40).gatedBy).toBeNull();
    expect(by(l, WIDGET, 40).silentUnreviewed).toBe(true);
  });

  test("an abbreviation inside an item does not cut the item in half", () => {
    // `incl.` is how the corpus's own four-PR closing gate is written (session
    // 343da598), and a bare sentence-end split fired inside it — cutting every
    // item in half, stranding three of the four mechanisms and leaving the line
    // reading as a non-enumeration.
    //
    // THE FIXTURE PUTS THE MECHANISM AFTER THE ABBREVIATION, which is what makes
    // it an assertion about the split rather than about the vocabulary: with the
    // bare split, `two verify passes` lands in a segment of its own and neither
    // `#N` reaches it.
    const l = ledger({
      ...campaign,
      merges: [w(0, 51), w(60, 52)],
      gates: [
        closing(
          "Closing gate: widget #51 — a full sweep incl. empirical, two verify passes; " +
            "widget #52 — a full sweep incl. empirical, two verify passes.",
        ),
      ],
    });
    expect(by(l, WIDGET, 51).gatedBy).toBe("closing-enumerated");
    expect(by(l, WIDGET, 52).gatedBy).toBe("closing-enumerated");
  });
});

/**
 * FIX ROUND 1 — `repoKeyUnresolved` says a key names no repository, and a
 * configured checkout is a repository whatever is nested inside it.
 */
describe("fix round 1 — the mis-key flag", () => {
  test("a configured checkout that CONTAINS another is not a mis-key", () => {
    // `acme/api` -> `/src/api` with `acme/e2e` -> `/src/api/e2e` beside it: a
    // nested checkout is ordinary, and the operator naming the path settles it.
    //
    // The merge is keyed to `/src/api` from a session standing SOMEWHERE ELSE,
    // so `repo === project` cannot carry this assertion and the configured
    // checkout is the only thing that answers it.
    const aliases = repoAliasMap({ "acme/api": "/src/api", "acme/e2e": "/src/api/e2e" });
    const l = ledger({
      merges: [merged(0, 61, { repo: "/src/api", project: "/src/other" })],
      repoAliases: aliases,
    });
    expect(l.merges[0]!.repoKeyUnresolved).toBe(false);
  });

  test("...and the ROOT is the widest mis-key there is, not the one exception", () => {
    // `/` + "/" is `//`, which nothing starts with, so the first spelling never
    // flagged the one directory that is above every repository on the machine.
    const l = ledger({
      merges: [merged(0, 62, { repo: "/", project: "/src/widget" })],
    });
    expect(l.merges[0]!.repoKeyUnresolved).toBe(true);
  });
});

/**
 * FIX ROUND 2 — the scoped verify pass on `74ab5aa`. Four production defects,
 * three of them in the widenings fix round 1 added beyond its brief.
 */
describe("fix round 2 — a promised skip is a promise, whichever slot states it", () => {
  const PROMISED_SKIPS = [
    "verify pass (fix round 2) skipped: pending a decision",
    "verify pass (fix round 2) hoppet over: pending",
  ];
  test.each(PROMISED_SKIPS)("a promised skip states nothing: %p", (line) => {
    // The sibling spelling (`verify pass skipped: pending …`) was pinned as
    // refused from the start; these four minted, which is two rules for one
    // kind. The refusal is asked immediately after the skip word now, across
    // whatever punctuation joins it to its reason.
    expect(parseVerifyStatements(line)).toEqual([]);
  });

  const REAL_SKIPS = [
    "verify pass (fix round 2) skipped: test-only pin, mutation-checked in-session.",
    "verify pass (fix round 6): skipped — docs-only, no behaviour change.",
    "verify pass (fix round 3): hoppet over — R6 fjernet i sin helhet.",
  ];
  test.each(REAL_SKIPS)("...while a stated reason is still a skip: %p", (line) => {
    expect(parseVerifyStatements(line)).toMatchObject([{ skip: true }]);
  });

  /**
   * THE SKIP WORD IS THE VALUE, not a word in the bracket. Matching it anywhere
   * in the run before the terminator read a round SCOPED to skipped tests, and
   * a round stated ON a skipped PR, as skips whose reason was `pending`.
   */
  const SKIP_NEAR_MISSES = [
    "verify pass (fix round 3, skipped tests): pending",
    "verify pass (fix round 3) on the skipped PR: pending",
  ];
  test.each(SKIP_NEAR_MISSES)("a skip word outside the value slot states nothing: %p", (line) => {
    expect(parseVerifyStatements(line)).toEqual([]);
  });

  test("a near-miss skip word is not a skip even when the value is a real tally", () => {
    // The two lines above are refused twice over — by the slot anchor and by the
    // promise refusal — so neither of them can tell the anchor from the refusal.
    // This one states a COUNT, so only the anchor decides: a round scoped to
    // `skipped tests` is a PASS that found four things, not a skipped round.
    expect(
      parseVerifyStatements("verify pass (fix round 3, skipped tests): 4 findings, 0 defects"),
    ).toMatchObject([{ skip: false, findings: 4, defects: 0 }]);
  });
});

describe("fix round 2 — an unrecognised repo token associates to nothing", () => {
  const campaign = { campaignSessions: new Set(["s1"]) };
  const FAR = 9000;
  const WIDGET = "/src/widget";
  const w = (sec: number, pr: number) => merged(sec, pr, { repo: WIDGET, project: WIDGET });
  const closing = (quote: string) =>
    ev("gate-closing", FAR, { quote, project: WIDGET, repo: WIDGET });

  /**
   * THE BLOCKER, HALF-CLOSED. Fix round 1 resolved `token ?? sessionRepo`, so a
   * repo-shaped token the session does not know was indistinguishable from an
   * item that names no repo — and fell back to the session's own project. A
   * gate about `gadget` then gated `widget`, which is the shape the whole
   * (repo, PR) keying exists to refuse.
   */
  test("a gate naming another repo's PR does not gate this session's same number", () => {
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), w(120, 22)],
      gates: [
        closing(
          "Closing gate: gadget #21 reviewed by code-reviewer; gadget #22 reviewed by opus-finder angles.",
        ),
      ],
    });
    expect(l.merges.map((m) => m.gatedBy)).toEqual([null, null]);
    expect(l.merges.every((m) => m.gates["gate-closing"] === undefined)).toBe(true);
    expect(l.compliance.gatedMerges).toBe(0);
  });

  test("an item with NO token is the only one that may use the session's project", () => {
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), w(120, 22)],
      gates: [
        closing("Closing gate: #21 reviewed by code-reviewer; #22 reviewed by code-reviewer."),
      ],
    });
    expect(l.merges.every((m) => m.gatedBy === "closing-enumerated")).toBe(true);
  });
});

describe("fix round 2 — the positive form covers all three mechanism alternatives", () => {
  const campaign = { campaignSessions: new Set(["s1"]) };
  const FAR = 9000;
  const WIDGET = "/src/widget";
  const w = (sec: number, pr: number) => merged(sec, pr, { repo: WIDGET, project: WIDGET });
  const closing = (quote: string) =>
    ev("gate-closing", FAR, { quote, project: WIDGET, repo: WIDGET });
  const by = (l: ReturnType<typeof ledger>, pr: number) =>
    l.merges.find((m) => m.prNumber === pr)!;

  /**
   * Fix round 1 required a positive form of `reviewed by` and left the other two
   * alternatives as bare vocabulary, so a mechanism NAMED but not stated gated
   * its merge through the back — and the negation guard could not see it,
   * because the denial follows the mechanism token rather than preceding it.
   */
  const NAMED_NOT_STATED = [
    ["a promised verify pass", "widget #21 — verify pass pending"],
    ["a refused verify pass", "widget #21 — verify pass not run"],
    // ...and two with NO negation anywhere, so the positive form is the only
    // thing that can refuse them. Without these the negation guard masks the
    // completion rule and its mutation survives.
    ["scheduled finder angles", "widget #21 — opus-finder angles were scheduled"],
  ];
  test.each(NAMED_NOT_STATED)("a mechanism named but not stated does not gate: %s", (_n, item) => {
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), w(120, 22)],
      gates: [closing(`Closing gate: ${item}; widget #22 reviewed by code-reviewer.`)],
    });
    expect(by(l, 21).gatedBy).toBeNull();
    expect(by(l, 21).silentUnreviewed).toBe(true);
    // ...and the line is still an enumeration, so #22 keeps the gate its own
    // item states.
    expect(by(l, 22).gatedBy).toBe("closing-enumerated");
  });

  const STATED = [
    ["a counted verify pass", "widget #21 — two verify passes"],
    ["finder angles that ran", "widget #21 — three opus-finder angles incl. empirical"],
  ];
  test.each(STATED)("...while a mechanism that ran does gate: %s", (_n, item) => {
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), w(120, 22)],
      gates: [closing(`Closing gate: ${item}; widget #22 reviewed by code-reviewer.`)],
    });
    expect(by(l, 21).gatedBy).toBe("closing-enumerated");
  });

  /**
   * ONE NEGATED ITEM DOES NOT COST THE LINE ITS ENUMERATION (finding 7). With
   * two mechanisms required, a negation in one item's parenthetical dropped the
   * count below the threshold and returned null — so the OTHER PR lost a gate
   * its own item states plainly, which is the fail-to-NULL direction on the one
   * verdict this rescue exists to produce.
   */
  test("a negation in one item does not strip the gate from the next", () => {
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), w(120, 22)],
      gates: [
        closing(
          "Closing gate: widget #21 — no CI — reviewed by code-reviewer; " +
            "widget #22 — reviewed by opus-finder angles.",
        ),
      ],
    });
    expect(by(l, 22).gatedBy).toBe("closing-enumerated");
    expect(by(l, 21).gatedBy).toBeNull();
  });
});

/**
 * FIX ROUND 3 — the CLASS, from the parser's end. Every shape rounds 1, 2 and 3
 * found is pinned on BOTH ends; these are the parser's copies.
 */
describe("fix round 3 — one value-slot grammar, both ends", () => {
  const PROMISE_JOINS = [
    "verify pass (fix round 2): skipped, pending a decision",
    "verify pass (fix round 2): skipped … pending",
    "verify pass skipped, pending",
  ];
  test.each(PROMISE_JOINS)("a promise behind ANY join states nothing: %p", (line) => {
    expect(parseVerifyStatements(line)).toEqual([]);
  });

  test("the join run is six characters, at the boundary", () => {
    // A bound and not a guard: a promise reaches the value across a run of
    // joiners, and six is where the corpus's longest (`skipped ... pending`,
    // five) sits inside and a paragraph of punctuation does not.
    const line = (n: number) => `verify pass (fix round 2): skipped${".".repeat(n)}pending`;
    expect(parseVerifyStatements(line(6))).toEqual([]);
    expect(parseVerifyStatements(line(7))).toMatchObject([{ skip: true }]);
  });

  /**
   * THE TWO WIDTHS. The extractor bounded the pre-terminator run at 20 and the
   * parser at 40, so this line minted as a PASS and parsed as a SKIP with its
   * tally on the floor — a row the ledger counted in one population and
   * reported in another.
   */
  test("a skip word deep in the prose does not eat the statement's tally", () => {
    expect(
      parseVerifyStatements(
        "verify pass (fix round 3) on the PR whose CI everyone skipped: 4 findings, 0 defects",
      ),
    ).toMatchObject([{ skip: false, round: 3, findings: 4, defects: 0 }]);
  });

  test("...and a skip word that IS the value keeps its disposition", () => {
    expect(parseVerifyStatements("verify pass (fix round 2): skipped: 3 findings")).toMatchObject([
      { skip: true, findings: null, defects: null, disposition: ": 3 findings" },
    ]);
  });

});

/**
 * FIX ROUND 3 — the negation guard reads the WHOLE item, with one enumerated
 * exemption. Reading only the text before the mechanism token let four measured
 * shapes gate merges off sentences saying they had not been reviewed.
 */
describe("fix round 3 — a denial anywhere in the item is a denial", () => {
  const campaign = { campaignSessions: new Set(["s1"]) };
  const FAR = 9000;
  const WIDGET = "/src/widget";
  const w = (sec: number, pr: number) => merged(sec, pr, { repo: WIDGET, project: WIDGET });
  const closing = (quote: string) =>
    ev("gate-closing", FAR, { quote, project: WIDGET, repo: WIDGET });
  const by = (l: ReturnType<typeof ledger>, pr: number) =>
    l.merges.find((m) => m.prNumber === pr)!;

  const DENIED: [string, string][] = [
    ["a mechanism that never ran", "widget #21 — a code-reviewer pass, never ran"],
    ["a Norwegian denial after the noun", "widget #21 — three opus-finder angles, ikke empirisk"],
  ];
  test.each(DENIED)("a denial after the mechanism does not gate: %s", (_n, item) => {
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), w(120, 22)],
      gates: [closing(`Closing gate: ${item}; widget #22 reviewed by code-reviewer.`)],
    });
    expect(by(l, 21).gatedBy).toBeNull();
    expect(by(l, 21).silentUnreviewed).toBe(true);
    expect(by(l, 22).gatedBy).toBe("closing-enumerated");
  });

  test("a NON-verb denial after the mechanism is a denial too", () => {
    // The verb rule catches the four shapes above; this one is what the
    // after-span read is for on its own — a negation that is neither a verb
    // phrase nor the exempted `no`/`none`.
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), w(120, 22)],
      gates: [
        closing(
          "Closing gate: widget #21 — reviewed by code-reviewer, unreviewed as of now; " +
            "widget #22 reviewed by code-reviewer.",
        ),
      ],
    });
    expect(by(l, 21).gatedBy).toBeNull();
    expect(by(l, 22).gatedBy).toBe("closing-enumerated");
  });

  /**
   * ...AND THE ONE EXEMPTION, which is why the guard was not widened in round
   * 2: `no findings` is how a clean review ends, and refusing it would cost more
   * than the guard buys. The exemption is `no`/`none` heading a NOUN phrase
   * immediately after the mechanism run — `none ran` is a verb and is refused
   * above.
   */
  const EXEMPT = [
    ["a clean fan-out", "widget #21 — reviewed by an opus-finder fan-out, no findings"],
    ["nothing blocking", "widget #21 — three opus-finder angles incl. empirical, none blocking"],
  ];
  test.each(EXEMPT)("a clean result after the mechanism still gates: %s", (_n, item) => {
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), w(120, 22)],
      gates: [closing(`Closing gate: ${item}; widget #22 reviewed by code-reviewer.`)],
    });
    expect(by(l, 21).gatedBy).toBe("closing-enumerated");
  });

  /**
   * THE ORDINAL GUARD IS LOAD-BEARING after all, and this is the fixture that
   * shows it. The round-2 PR body claimed the token rule subsumes it; the
   * verifier replayed both mutations and the test survived them, because in
   * every earlier fixture the ordinal WORD was also an unrecognised repo token.
   * Here the session's repo IS named `finding`, so the token resolves and only
   * the ordinal guard refuses — the residual the round-2 enumeration named and
   * then failed to test.
   */
  test("an ordinal `#N` is refused even where its word IS a repo name", () => {
    const FINDING = "/src/finding";
    const f = (sec: number, pr: number) => merged(sec, pr, { repo: FINDING, project: FINDING });
    const l = ledger({
      ...campaign,
      merges: [f(0, 1), f(120, 2)],
      gates: [
        ev("gate-closing", FAR, {
          quote:
            "Closing gate: round 3's own finding #1 reviewed by code-reviewer; " +
            "finding #2 reviewed by code-reviewer.",
          project: FINDING,
          repo: FINDING,
        }),
      ],
    });
    expect(l.merges.map((m) => m.gatedBy)).toEqual([null, null]);
  });

  test("...and the name gap is ONE allowance, so the two guards agree", () => {
    // `finding   #1` — three spaces. The token reader allowed two and the
    // ordinal guard allowed any number, which is the gap that made the round-2
    // subsumption claim false.
    const FINDING = "/src/finding";
    const f = (sec: number, pr: number) => merged(sec, pr, { repo: FINDING, project: FINDING });
    const l = ledger({
      ...campaign,
      merges: [f(0, 1), f(120, 2)],
      gates: [
        ev("gate-closing", FAR, {
          quote:
            "Closing gate: finding   #1 reviewed by code-reviewer; " +
            "finding   #2 reviewed by code-reviewer.",
          project: FINDING,
          repo: FINDING,
        }),
      ],
    });
    expect(l.merges.map((m) => m.gatedBy)).toEqual([null, null]);
  });
});

/**
 * FIX ROUND 4 — the class COMPLETED. Round 3 composed the bracketed spelling
 * and two of the pieces; the `verify pass skipped:` branch and three more
 * pieces were still outside it.
 */
describe("fix round 4 — the skipped branch joins the class", () => {
  /**
   * SEVEN PAIRS, each a promise spelling that minted on the `verify pass
   * skipped:` branch while its bracketed sibling refused it. Both members of
   * every pair are asserted, which is what makes this a class assertion rather
   * than seven more shapes: the two branches must answer alike.
   */
  const PAIRS: [string, string][] = [
    ["verify pass skipped: (pending a decision)", "verify pass (fix round 2): skipped: (pending a decision)"],
    ["verify pass skipped: ... pending", "verify pass (fix round 2): skipped: ... pending"],
    ["verify pass skipped: /pending", "verify pass (fix round 2): skipped: /pending"],
  ];
  test.each(PAIRS)("both branches refuse a promise behind a join: %p / %p", (bare, bracketed) => {
    expect(parseVerifyStatements(bare)).toEqual([]);
    expect(parseVerifyStatements(bracketed)).toEqual([]);
  });

  test("...and both branches still take a stated reason", () => {
    expect(parseVerifyStatements("verify pass skipped: comments only")).toMatchObject([
      { skip: true },
    ]);
    expect(parseVerifyStatements("verify pass (fix round 2): skipped: comments only")).toMatchObject(
      [{ skip: true }],
    );
  });

  /**
   * FIX ROUND 5 — the same two bound corrections, from the parser's end. Both
   * ends carry both lists; that is what the class is for.
   */
  test.each([
    ["NBSP", "verify pass (fix round 2): skipped,\u00a0pending"],
    ["seven spaces", "verify pass skipped:       pending"],
    ["emphasis inside the lead", "verify pass skipped:    **  pending"],
  ])("a promise behind %s states nothing", (_n, line) => {
    expect(parseVerifyStatements(line)).toEqual([]);
  });

  test("`VERIFY_LEAD`'s width, at the boundary", () => {
    const line = (a: number, e: number, b: number) =>
      `verify pass (fix round 2):${" ".repeat(a)}${"*".repeat(e)}${" ".repeat(b)}3 findings`;
    expect(parseVerifyStatements(line(4, 3, 4))).toMatchObject([{ findings: 3 }]);
    expect(parseVerifyStatements(line(5, 3, 4))).toEqual([]);
    expect(parseVerifyStatements(line(4, 4, 4))).toEqual([]);
  });

  test("`VERIFY_EMPH`'s width, at the boundary", () => {
    const line = (n: number) => `verify pass (fix round 2) skipped${"*".repeat(n)}: comments only`;
    expect(parseVerifyStatements(line(4))).toMatchObject([{ skip: true }]);
    expect(parseVerifyStatements(line(5))).toEqual([]);
  });

  /**
   * THE TERMINATOR RULE, pinned separately and labelled as such. `verify pass
   * skipped, pending` refuses because it states no TERMINATOR at all — not
   * because of the join class — so it was a vacuous control for the join
   * (fix round 4: no mutation of the join, its width or the promise words made
   * it fail). It is a real pin of a different rule, kept under its own name.
   */
  test("a statement with no terminator states nothing, whatever follows", () => {
    expect(parseVerifyStatements("verify pass skipped, pending")).toEqual([]);
    expect(parseVerifyStatements("verify pass skipped, comments only")).toEqual([]);
    expect(parseVerifyStatements("verify pass (fix round 2) 4 findings")).toEqual([]);
  });

  /**
   * A NEWLINE IS NOT A JOIN (fix round 4). `VERIFY_JOIN` carried `\\s`, which
   * carries the newline, so a refusal crossed into the next paragraph and read
   * its first word as this statement's disposition. A stored quote is a LINE;
   * a newline ends the statement.
   */
  test("a promise on the NEXT line does not refuse this statement", () => {
    expect(
      parseVerifyStatements("verify pass (fix round 6): skipped — comments only\n\nStill to come: the rerun"),
    ).toMatchObject([{ skip: true }]);
    // ...nor does the next line supply a reason (fix round 1 batch 2).
    expect(parseVerifyStatements("verify pass (fix round 6): skipped\n\ncomments only")).toEqual([]);
  });
});

describe("fix round 4 — every denial in the item is read", () => {
  const campaign = { campaignSessions: new Set(["s1"]) };
  const FAR = 9000;
  const WIDGET = "/src/widget";
  const w = (sec: number, pr: number) => merged(sec, pr, { repo: WIDGET, project: WIDGET });
  const closing = (quote: string) =>
    ev("gate-closing", FAR, { quote, project: WIDGET, repo: WIDGET });
  const by = (l: ReturnType<typeof ledger>, pr: number) =>
    l.merges.find((m) => m.prNumber === pr)!;
  const gatedBy = (item: string) => {
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), w(120, 22)],
      gates: [closing(`Closing gate: ${item}; widget #22 reviewed by code-reviewer.`)],
    });
    return by(l, 21).gatedBy;
  };

  /**
   * AN EXEMPT `no` IN FRONT OF A REAL DENIAL. The guard read the FIRST negation
   * token after the mechanism, found the exempted `no`, and stopped — so a
   * denial two words later gated the merge.
   */
  test.each([
    ["a later denial", "widget #21 — reviewed by code-reviewer, no findings, unreviewed empirically"],
    ["a later need", "widget #21 — reviewed by code-reviewer, no findings, needs a real review"],
  ])("an exempt word does not shelter a later denial: %s", (_n, item) => {
    expect(gatedBy(item)).toBeNull();
  });

  /**
   * ...AND THE CLARIFICATION EXEMPTION IS GONE (fix round 5). Round 4 exempted a
   * negation inside a parenthetical, or one opening `not a`/`not the`/`ikke
   * en`, on the argument that it says WHICH mechanism ran rather than that none
   * did. It was fail-OPEN in six measured ways — every shape below was gated by
   * it — and an UNBALANCED `(` exempted everything after it in the item.
   *
   * THE COST IS THE FIRST TWO ROWS, and it is declared rather than hidden: a
   * genuine clarification now DENIES its own item. That is the fail-closed
   * direction — a merge reads as ungated rather than gated off a sentence
   * nobody checked — and the corpus measurement is zero: no stored closing gate
   * carries a bracketed negation.
   */
  test.each([
    ["a bracketed clarification (the declared cost)", "widget #21 — reviewed by code-reviewer (not the fan-out)"],
    ["a bracketed nobody", "widget #21 — reviewed by code-reviewer (nobody read the fix)"],
    ["an UNBALANCED bracket", "widget #21 — reviewed by code-reviewer (empirical, unreviewed docs"],
  ])("nothing but `no`/`none` exempts a denial: %s", (_n, item) => {
    expect(gatedBy(item)).toBeNull();
  });

  /**
   * THE TOKEN SIDE of `NAME_GAP`, which was pinned on the ordinal side only:
   * reverting `REPO_TOKEN_BEFORE_RE` to `[ \\t]{0,2}` survived the whole suite.
   * Three spaces between a repo name and its `#N` must still resolve as a
   * token — otherwise the item silently falls back to the session's project.
   */
  test("a repo token three spaces from its `#N` still resolves", () => {
    const GADGET = "/src/gadget";
    const l = ledger({
      ...campaign,
      merges: [
        merged(0, 21, { repo: WIDGET, project: WIDGET }),
        merged(120, 21, { repo: GADGET, project: GADGET, toolUseId: "tu-g" }),
      ],
      gates: [
        ev("gate-closing", FAR, {
          quote:
            "Closing gate: gadget   #21 reviewed by code-reviewer; " +
            "widget   #21 reviewed by opus-finder angles.",
          project: WIDGET,
          repo: WIDGET,
        }),
      ],
    });
    // Both resolve through their OWN token, three spaces and all. With a
    // two-space allowance neither has a token and both fall to the session's
    // project, which would gate widget twice and gadget never.
    expect(by(l, 21).gatedBy).toBe("closing-enumerated");
    expect(l.merges.filter((m) => m.gatedBy === "closing-enumerated")).toHaveLength(2);
  });
});

/**
 * THE GATE CARRIED ON THE MERGE COMMAND (round-10 R10-1).
 *
 * A gate minted off the merge's own `# gate:` comment carries that merge's
 * `tool_use_id`, which is the strongest association this ledger can have: no
 * window, no ordering, no heuristic. The prose channel stays its own measure —
 * the round-10 audit found 43 of 43 merge commands carrying the comment while
 * the ledger's prose-only reading scored 24 of 36 merges gated.
 */
describe("the command channel", () => {
  /** A gate event minted off a merge command, carrying that command's id. */
  const onCommand = (kind: string, sec: number, toolUseId: string, quote: string) =>
    ev(kind, sec, { toolUseId, quote });

  test("a gate on the merge's own tool_use associates with no window at all", () => {
    const m = merged(0, 41, { toolUseId: "tu-41" });
    const l = ledger({
      merges: [m],
      // 9000 s away: pass 1's window reaches nothing, and the quote names no
      // `#N`, so pass 2 cannot rescue it either. Only the id can.
      gates: [onCommand("gate-review-floor", 9000, "tu-41", "# gate: Review floor: reviewed by code-reviewer, incl. empirical")],
    });
    expect(l.merges[0]!.gatedBy).toBe("gate");
    expect(l.merges[0]!.gateChannel).toBe("command");
    expect(l.merges[0]!.gates["gate-review-floor"]!.channel).toBe("command");
    expect(l.compliance.gatedMerges).toBe(1);
    expect(l.compliance.gatedByCommand).toBe(1);
    expect(l.compliance.gatedByProse).toBe(0);
  });

  test("a prose gate is still a prose gate, counted apart", () => {
    const l = ledger({
      merges: [merged(0, 41, { toolUseId: "tu-41" })],
      gates: [ev("gate-review-floor", -30, { quote: "**Review floor:** reviewed by code-reviewer" })],
    });
    expect(l.merges[0]!.gateChannel).toBe("prose");
    expect(l.compliance.gatedByCommand).toBe(0);
    expect(l.compliance.gatedByProse).toBe(1);
  });

  test("both channels on one merge report BOTH and are never summed away", () => {
    const l = ledger({
      merges: [merged(0, 41, { toolUseId: "tu-41" })],
      gates: [
        onCommand("gate-campaign", 0, "tu-41", "# gate: campaign gate PR 2/4: reviewed by three opus-finder angles"),
        ev("gate-split-check", -20, { quote: "**Split check:** 2 PRs / ~3h — continuing because the slate is short" }),
      ],
      campaignSessions: new Set(["s1"]),
    });
    expect(l.merges[0]!.gateChannel).toBe("both");
    // Both counts see it: the prose share is the number the round-10 audit
    // needs to keep reading, and a sum would hide it.
    expect(l.compliance.gatedByCommand).toBe(1);
    expect(l.compliance.gatedByProse).toBe(1);
    expect(l.compliance.gatedMerges).toBe(1);
  });

  test("a command gate belongs to ITS OWN merge, not to the nearer one", () => {
    // Two merges 30 s apart, the gate on the LATER one's command. The clock
    // would hand it to whichever is nearest; the id says which merge it is for.
    const l = ledger({
      merges: [merged(0, 41, { toolUseId: "tu-41" }), merged(30, 42, { toolUseId: "tu-42" })],
      gates: [onCommand("gate-review-floor", 30, "tu-42", "# gate: Review floor: reviewed by code-reviewer")],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(42).gatedBy).toBe("gate");
    expect(by(41).gatedBy).toBeNull();
  });
});

/**
 * THE URL FORM OF A PR REFERENCE (round-10 R10-3).
 *
 * The 2026-09-16 clickable-link rule made every PR reference in prose a full
 * URL. The enumerating closing gate's grammar keyed on `<repo> #N` and
 * associated 1 of 4 enumerated merges in the round-10 window for that reason.
 */
describe("PR references by URL", () => {
  const WIDGET = "/src/widget";
  const GADGET = "/src/gadget";
  const FAR = 9000;
  const aliases = repoAliasMap({ "acme/widget": WIDGET, "acme/gadget": GADGET });

  test("an enumerating closing gate naming its PRs by URL gates both merges", () => {
    const l = ledger({
      campaignSessions: new Set(["s1"]),
      repoAliases: aliases,
      merges: [
        merged(0, 31, { repo: WIDGET, project: WIDGET, toolUseId: "tu-w" }),
        merged(120, 32, { repo: GADGET, project: GADGET, toolUseId: "tu-g" }),
      ],
      gates: [
        ev("gate-closing", FAR, {
          project: WIDGET,
          repo: WIDGET,
          quote:
            "Closing gate (campaign session): PR 1/2 — acme/widget " +
            "https://github.com/acme/widget/pull/31 (`abc1234`) — reviewed by a 3-angle " +
            "opus-finder fan-out incl. empirical; PR 2/2 — acme/gadget " +
            "https://github.com/acme/gadget/pull/32 (`def5678`) — reviewed by code-reviewer, incl. empirical",
        }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(31).gatedBy).toBe("closing-enumerated");
    expect(by(32).gatedBy).toBe("closing-enumerated");
  });

  test("a URL naming another repository reaches none of this session's merges", () => {
    const l = ledger({
      campaignSessions: new Set(["s1"]),
      repoAliases: aliases,
      // TWO merges, so the PR-per-session `closing-single` shape cannot cover
      // them and the enumeration is the only thing that could.
      merges: [
        merged(0, 31, { repo: WIDGET, project: WIDGET }),
        merged(120, 32, { repo: WIDGET, project: WIDGET, toolUseId: "tu-b" }),
      ],
      gates: [
        ev("gate-closing", FAR, {
          project: WIDGET,
          repo: WIDGET,
          quote:
            "Closing gate: PR 1/2 — https://github.com/acme/doohickey/pull/31 — reviewed by " +
            "code-reviewer; PR 2/2 — https://github.com/acme/doohickey/pull/32 — reviewed by opus-finder angles",
        }),
      ],
    });
    expect(l.merges.map((m) => m.gatedBy)).toEqual([null, null]);
  });

  test("the sole-named rescue reads a URL too", () => {
    const l = ledger({
      merges: [merged(0, 31, { repo: WIDGET, project: WIDGET })],
      gates: [
        ev("gate-review-floor", -4000, {
          project: WIDGET,
          repo: WIDGET,
          quote: "**Review floor:** https://github.com/acme/widget/pull/31 — reviewed by code-reviewer",
        }),
      ],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]?.deltaSec).toBe(-4000);
  });
});

/**
 * SIBLING WORKTREES AND UNALIASED SLUGS (round-10 R10-4).
 *
 * The practice merges from hand-made sibling worktrees (`<checkout>-wt-<name>`)
 * beside the checkout, which the `.claude/worktrees/<id>` fold never saw: two
 * claude-usage merges in the round-10 window were keyed to muninn for it.
 */
describe("repo keys: sibling worktrees and slugs", () => {
  const CU = "/src/widget";
  const aliases = repoAliasMap({ "acme-org/widget": CU });
  const roots = new Set([CU]);

  test("a `<checkout>-wt-<name>` sibling folds onto the checkout", () => {
    expect(canonRepoKey(`${CU}-wt-facts`, aliases, roots)).toBe(CU);
    expect(canonRepoKey(`${CU}-wt-session-files`, aliases, roots)).toBe(CU);
  });

  test("...and an unknown base is never folded blindly", () => {
    expect(canonRepoKey("/src/foo-wt-bar", aliases, roots)).toBe("/src/foo-wt-bar");
  });

  test("the CONFIGURED checkout is a fold root even when no session worked in it", () => {
    // The two halves of `repoFoldRoots` are OR'd, so a fixture whose project IS
    // the checkout cannot say which half supplied it. Here the session worked
    // somewhere else entirely — the R10-4 shape, an agent-usage worktree merged
    // from a muninn session — and only `repoPaths` names the base.
    const l = ledger({
      repoAliases: aliases,
      merges: [merged(0, 208, { repo: `${CU}-wt-facts`, project: "/src/elsewhere" })],
    });
    expect(l.merges[0]!.repo).toBe(CU);
  });

  test("a merge from the sibling worktree lands on the checkout's row", () => {
    const l = ledger({
      repoAliases: aliases,
      merges: [
        merged(0, 208, { repo: `${CU}-wt-facts`, project: CU, toolUseId: "tu-a" }),
        merged(60, 208, { repo: CU, project: CU, toolUseId: "tu-b" }),
      ],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.repo).toBe(CU);
    expect(l.merges[0]!.repoKeyUnresolved).toBe(false);
  });

  test("...and a worktree beside a checkout NOBODY configured folds onto the session's project", () => {
    // The second half of "a configured checkout or the session's project": a
    // real `repoPaths` names a handful of repositories and the practice works
    // in more, so the fold has to reach a checkout the config never mentions.
    const OTHER = "/src/doohickey";
    const l = ledger({
      merges: [
        merged(0, 3, { repo: `${OTHER}-wt-remote`, project: OTHER }),
        merged(60, 3, { repo: OTHER, project: OTHER, toolUseId: "tu-b" }),
      ],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.repo).toBe(OTHER);
  });

  test("a slug key configured as its own canonical spelling is resolved", () => {
    // `repoPaths` maps a key to a PATH in every real config, but the shape
    // permits a coordinate on both sides — and then the canonical key is a slug
    // that the alias map does know. The flag has to ask the map, not the leading
    // slash, or such a row reads as a residual forever.
    const l = ledger({
      repoAliases: repoAliasMap({ "acme/widget": "acme-org/widget" }),
      merges: [merged(0, 9, { repo: "acme/widget", project: "/src/widget" })],
    });
    expect(l.merges[0]!.repo).toBe("acme-org/widget");
    expect(l.merges[0]!.repoKeyUnresolved).toBe(false);
  });

  test("a slug key in no alias map is reported unresolved", () => {
    const l = ledger({
      repoAliases: aliases,
      merges: [
        merged(0, 3, { repo: "acme-org/gadget", project: CU }),
        merged(60, 4, { repo: "acme-org/widget", project: CU, toolUseId: "tu-c" }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(3).repoKeyUnresolved).toBe(true);
    // ...and a slug the map DOES resolve is a repository, not a residual.
    expect(by(4).repoKeyUnresolved).toBe(false);
  });
});

/**
 * VERIFY-LINE HYGIENE (round-10 R10-5).
 *
 * The contract counts an inert fix inside D, and three lines in the round-10
 * window state it beside D instead — those rounds read as clean. Duplicate
 * statements of one round inflated the same population by about a quarter.
 */
describe("the verify statement's defect slot", () => {
  test("an inert-fix count stated beside D folds INTO D", () => {
    const [st] = parseVerifyStatements("verify pass (fix round 2): 4 findings, 0 defects, 2 inert fixes — merged");
    expect(st!.defects).toBe(2);
    expect(st!.inertFixes).toBe(2);
  });

  test("...and the `production defects` spelling reaches the slot at all", () => {
    const [st] = parseVerifyStatements(
      "verify pass (fix round 3): 5 findings, 0 production defects, 2 inert fixes — landing",
    );
    expect(st!.defects).toBe(2);
  });

  test("a line with no inert clause is unchanged", () => {
    const [st] = parseVerifyStatements("verify pass (fix round 1): 3 findings, 1 defect — fixed");
    expect(st!.defects).toBe(1);
    expect(st!.inertFixes).toBeNull();
  });

  test("duplicate statements of one round collapse to the LAST", () => {
    // A recap that restates the round VERBATIM is one round, and the last
    // statement is the one that stands.
    //
    // v13 folded a RE-TALLIED restatement here too, and fix round 1 took that
    // back: a key of (session, scope, round) alone also folded two different
    // PRs' round 1 in one session, which erased 20 real rounds — 15 of them
    // carrying D > 0 — from the round-10 window. The residual is now the other
    // way round and is declared on `verifyStatementKey`: a round whose tally
    // was corrected counts twice, which over-states a denominator instead of
    // deleting injections from a numerator.
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        { sessionId: "s1", quote: "verify pass (#41 fix round 1): 3 findings, 1 defect — merged" },
        { sessionId: "s1", quote: "verify pass (#41 fix round 1): 3 findings, 1 defect — merged, re-stated in the recap" },
      ],
    });
    expect(l.compliance.verifyRounds).toBe(1);
    expect(l.compliance.verifyWithDefectSlot).toBe(1);
    expect(l.compliance.verifyDefectRounds).toBe(1);
    // ...and the over-statement stays visible.
    expect(l.compliance.verifyStatements).toBe(2);
  });

  test("two different rounds of one session are two rounds", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        { sessionId: "s1", quote: "verify pass (#41 fix round 1): 3 findings, 0 defects — merged" },
        { sessionId: "s1", quote: "verify pass (#41 fix round 2): 3 findings, 0 defects — merged" },
      ],
    });
    expect(l.compliance.verifyRounds).toBe(2);
    expect(l.compliance.verifyStatements).toBe(2);
  });
});

/**
 * FIX ROUND 1 — THE COMMAND CHANNEL LEAKED PAST ITS OWN MERGE.
 *
 * Pass 0 placed a command gate and then LEFT THE EVENT for the clock, and
 * `place` overwrote whatever a merge already held. Three consequences, each
 * reproduced below: a duplicate command gate reaching a neighbour, a prose gate
 * displacing a merge's own command gate, and a channel read off "belongs to
 * SOME merge" rather than "belongs to THIS merge".
 */
describe("fix round 1 — the command channel is consumed by its own merge", () => {
  const onCmd = (kind: string, sec: number, toolUseId: string, quote: string) =>
    ev(kind, sec, { toolUseId, quote });

  test("a retried merge's second gate comment never reaches the next merge", () => {
    // PR 100's `gh pr merge` was run twice — the first attempt failed, the
    // second landed — so the session holds two `# gate:` comments for ONE
    // merge. PR 200 follows 60 s later with no comment of its own. The spare
    // comment is PR 100's, and a merge that stated nothing must read as
    // stating nothing.
    const l = ledger({
      merges: [
        ev("merge-cmd", 0, { prNumber: 100, toolUseId: "tu-100a", mergeOk: 0 }),
        merged(10, 100, { toolUseId: "tu-100b" }),
        merged(70, 200, { toolUseId: "tu-200" }),
      ],
      gates: [
        onCmd("gate-review-floor", 0, "tu-100a", "# gate: Review floor: reviewed by code-reviewer"),
        onCmd("gate-review-floor", 10, "tu-100b", "# gate: Review floor: reviewed by code-reviewer"),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(100).gatedBy).toBe("gate");
    expect(by(100).gateChannel).toBe("command");
    expect(by(200).gatedBy).toBeNull();
    expect(by(200).gateChannel).toBeNull();
    expect(l.compliance.gatedMerges).toBe(1);
  });

  test("a duplicate command comment is not RESCUED onto the merge it names", () => {
    // The other half of "consumed whether or not it is placed", and the one
    // the clock cannot reach: the PR-scoped rescue. PR 101 landed with no gate
    // of its own; PR 100's merge was retried, and its `# gate:` comment carries
    // the previous merge's exemption verbatim — the copy-paste class the
    // round-9 audit already found (muninn #456's triviality names #455). Pass 0
    // places the first comment on PR 100; the second is a duplicate, and if it
    // is left in the pool the rescue hands it to the PR it NAMES, clearing PR
    // 101's alarm off a sentence written on another invocation.
    const quote = "# gate: Review floor: review skipped — #101 is docs-only";
    const l = ledger({
      merges: [
        merged(0, 101, { toolUseId: "tu-101" }),
        ev("merge-cmd", 60, { prNumber: 100, toolUseId: "tu-100a", mergeOk: 0 }),
        merged(70, 100, { toolUseId: "tu-100b" }),
      ],
      gates: [
        ev("triviality", 60, { toolUseId: "tu-100a", quote }),
        ev("triviality", 70, { toolUseId: "tu-100b", quote }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(100).gatedBy).toBe("triviality");
    expect(by(101).gatedBy).toBeNull();
    expect(by(101).silentUnreviewed).toBe(true);
  });

  test("a prose gate of the same kind does not displace a merge's command gate", () => {
    // The competing shape: PR 100 states its floor ON the command, PR 200
    // states one in prose 30 s later. The clock's window covers both merges,
    // and before this round it handed the prose line to PR 100 — overwriting
    // an association made on an identity with one made on a heuristic.
    const l = ledger({
      merges: [merged(0, 100, { toolUseId: "tu-100" }), merged(60, 200, { toolUseId: "tu-200" })],
      gates: [
        onCmd("gate-review-floor", 0, "tu-100", "# gate: Review floor: reviewed by code-reviewer"),
        ev("gate-review-floor", 30, { quote: "**Review floor:** reviewed by opus-finder angles" }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(100).gates["gate-review-floor"]!.quote).toContain("# gate:");
    expect(by(100).gateChannel).toBe("command");
    expect(by(200).gates["gate-review-floor"]!.quote).toContain("opus-finder");
  });

  test("a command gate belongs to ITS OWN merge, and the clock disagrees", () => {
    // PR 200's merge command was retried: the first attempt (with the `# gate:`
    // comment) ran at t+0 and failed, the second landed at t+600. PR 100 merged
    // at t+30 with nothing of its own. The CLOCK scores the comment 30 s from
    // PR 100 and 600 s from PR 200, so it gives PR 100 a gate nobody stated for
    // it; the `tool_use_id` says whose it is. Disabling pass 0 fails both
    // assertions, which is what the previous spelling of this test could not do.
    const l = ledger({
      merges: [
        ev("merge-cmd", 0, { prNumber: 200, toolUseId: "tu-200a", mergeOk: 0 }),
        merged(30, 100, { toolUseId: "tu-100" }),
        merged(600, 200, { toolUseId: "tu-200b" }),
      ],
      gates: [
        onCmd("gate-review-floor", 0, "tu-200a", "# gate: Review floor: reviewed by code-reviewer"),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(200).gatedBy).toBe("gate");
    expect(by(200).gateChannel).toBe("command");
    expect(by(100).gatedBy).toBeNull();
    // ...and PR 100 does not report the neighbour's channel either, which is
    // what the "belongs to SOME merge" channel test used to say.
    expect(by(100).gateChannel).toBeNull();
  });

  test("a gate whose tool_use belongs to no merge command is read as prose", () => {
    // WHAT LEAVES THE PROSE POOL IS THE EVIDENCE AND NOTHING ELSE (fix round 3).
    // An id that names no merge command of this session is not command evidence
    // — and it is also not a reason to drop the event, because at v12 nothing
    // looked at the column at all and the clock placed it. Stored rows carry
    // ids for reasons of their own; subtracting them would move an association
    // the older numbers were read from.
    const l = ledger({
      merges: [merged(0, 100, { toolUseId: "tu-100" })],
      gates: [
        onCmd("gate-review-floor", -30, "tu-elsewhere", "**Review floor:** reviewed by code-reviewer"),
      ],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]!.channel).toBe("prose");
    expect(l.merges[0]!.gateChannel).toBe("prose");
  });
});

/**
 * FIX ROUND 3 — COMMAND EVIDENCE IS THE MERGE COMMAND'S, AND NOTHING ELSE'S
 * (finding F4).
 *
 * A merge routinely spans two Bash blocks: one composes the squash message and
 * the next runs `gh pr merge`. Rounds 1 and 2 matched a `# gate:` comment
 * against every id the row folded in, so a comment on the `pbcopy` block — a
 * command that merges nothing, and one the deny hook never sees — became the
 * merge's own command evidence. The row's MERGE commands are the only ids the
 * channel is read through now, and the union across them is still load-bearing
 * for the retried merge.
 */
describe("fix round 3 — command evidence comes off the merge command", () => {
  const compose = (sec: number, pr: number, over: Partial<LedgerEvent> = {}) =>
    ev("squash-composed", sec, { prNumber: pr, quote: `Fold it (#${pr})`, ...over });
  // Far outside the window and naming no `#N`, so nothing but a merge-command
  // id can place it: as a prose candidate it reaches nothing.
  const comment = (sec: number, toolUseId: string) =>
    ev("gate-review-floor", sec, {
      toolUseId,
      quote: "# gate: Review floor: reviewed by code-reviewer",
    });

  test("a gate on the COMPOSITION's block is not this merge's command evidence", () => {
    const l = ledger({
      merges: [compose(0, 300, { toolUseId: "tu-compose" }), merged(40, 300, { toolUseId: "tu-merge" })],
      gates: [comment(9000, "tu-compose")],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.gates["gate-review-floor"]).toBeUndefined();
    expect(l.merges[0]!.gateChannel).toBeNull();
    expect(l.compliance.gatedByCommand).toBe(0);
  });

  test("...while the MERGE command's block, folded with the composition, is", () => {
    const l = ledger({
      merges: [compose(0, 300, { toolUseId: "tu-compose" }), merged(40, 300, { toolUseId: "tu-merge" })],
      gates: [comment(9000, "tu-merge")],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.gateChannel).toBe("command");
  });

  test("...and the KEPT row's merge-command ids survive the repo reconcile", () => {
    // `reconcileRepos` folds a composition keyed to one repo into the command
    // keyed to another. The kept row's own merge-command ids come through the
    // fold; the composition's block contributes NONE, which is what fix round 4
    // made the code say literally (it used to spell a union across the group,
    // and that union provably equals this — see `reconcileRepos`).
    const two = (over: Partial<LedgerEvent> = {}) => [
      compose(0, 301, { toolUseId: "tu-compose", repo: "/src/widget", project: "/src/widget" }),
      merged(40, 301, { toolUseId: "tu-merge", repo: "acme/widget", project: "/src/widget" }),
    ];
    const onMerge = ledger({ merges: two(), gates: [comment(9000, "tu-merge")] });
    expect(onMerge.merges).toHaveLength(1);
    expect(onMerge.merges[0]!.gateChannel).toBe("command");
    const onCompose = ledger({ merges: two(), gates: [comment(9000, "tu-compose")] });
    expect(onCompose.merges).toHaveLength(1);
    expect(onCompose.merges[0]!.gateChannel).toBeNull();
  });

  test("a retried merge shows the comment of the attempt that LANDED", () => {
    // Two attempts, two comments, one row. The last one rode on the attempt
    // that merged, and the events arrive in timestamp order, so it is the
    // statement the row shows — the rule the verify dedup and the reviewer's
    // handback already settle on.
    const l = ledger({
      merges: [
        ev("merge-cmd", 0, { prNumber: 500, toolUseId: "tu-a", mergeOk: 0 }),
        merged(30, 500, { toolUseId: "tu-b" }),
      ],
      gates: [
        ev("gate-review-floor", 0, {
          toolUseId: "tu-a",
          quote: "# gate: Review floor: reviewed by code-reviewer",
        }),
        ev("gate-review-floor", 30, {
          toolUseId: "tu-b",
          quote: "# gate: Review floor: reviewed by a 3-angle opus-finder fan-out",
        }),
      ],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.gates["gate-review-floor"]!.quote).toContain("opus-finder");
    expect(l.merges[0]!.gateChannel).toBe("command");
  });

  test("v19: a composition git CONFIRMS takes the gate its compose command states", () => {
    // Until v19 this was the other side of the fix-round-3 rule: a composition
    // with no merge command is promoted to `merged` by `merge_confirm`, and its
    // compose block's `# gate:` comment was refused. Skills `16b2888` made that
    // comment the statement for a UI merge (round-12 R12-1), so a CONFIRMED
    // composed row with no merge command now takes it, in the command channel.
    const l = ledger({
      merges: [compose(0, 400, { toolUseId: "tu-compose", quote: "Land it (#400)" })],
      gates: [comment(0, "tu-compose")],
      confirms: [
        {
          project: "/repo",
          prNumber: 400,
          subject: "Land it (#400)",
          sha: "abc1234",
          confirmedAt: at(200),
        },
      ],
    });
    expect(l.merges[0]!.state).toBe("merged");
    expect(l.merges[0]!.via).toBe("squash-composed");
    expect(l.merges[0]!.gated).toBe(true);
    expect(l.merges[0]!.gateChannel).toBe("command");
    expect(l.compliance.gatedByCommand).toBe(1);
  });

  test("v19: an UNCONFIRMED composition's compose gate is not credited", () => {
    // `state === "merged"` still gates the credit: a composed-unconfirmed row
    // may be an abandoned PR, and a gate for a merge that did not happen is
    // not coverage.
    const l = ledger({
      merges: [compose(0, 400, { toolUseId: "tu-compose", quote: "Land it (#400)" })],
      gates: [comment(0, "tu-compose")],
    });
    expect(l.merges[0]!.state).toBe("composed-unconfirmed");
    expect(l.merges[0]!.gated).toBe(false);
    expect(l.compliance.gatedByCommand).toBe(0);
  });

  test("v19: a merge command's row never takes its compose block's gate", () => {
    // Composed in one block with a `# gate:` comment, merged by `gh pr merge` in
    // the next with none: the merge command is the invocation the hook reads,
    // so the compose comment stays what fix round 3 made it — out of the prose
    // pool and no command evidence.
    const l = ledger({
      merges: [
        compose(0, 400, { toolUseId: "tu-compose", quote: "Land it (#400)" }),
        merged(30, 400, { toolUseId: "tu-merge" }),
      ],
      gates: [comment(0, "tu-compose")],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.via).toBe("merge-cmd");
    expect(l.merges[0]!.gated).toBe(false);
  });
});

/**
 * FIX ROUND 4 — THE ATTEMPT THAT LANDED CARRIES THE EVIDENCE.
 *
 * Round 3 spelled the retried merge's rule as plain last-wins, on the reasoning
 * that "the last one rode on the attempt that landed". That is true of the
 * order it was written against and false of the other one: land on the first
 * attempt, retry, get DENIED, and the row showed a comment written for an
 * invocation that merged nothing — while the statement the merge was actually
 * made under sat one event earlier and was thrown away. The rule is the LANDING
 * attempt, and last-wins only among attempts that are equal on that question.
 */
describe("fix round 4 — command evidence prefers the LANDING attempt", () => {
  const comment = (sec: number, toolUseId: string, tag: string) =>
    ev("gate-review-floor", sec, {
      toolUseId,
      quote: `# gate: Review floor: reviewed by code-reviewer — ${tag}`,
    });

  test("landed first, DENIED on the retry: the landed attempt's comment stands", () => {
    // The reproduction. Two attempts 30 s apart on one PR, one row; the second
    // attempt merged nothing, so its comment is a gate for a merge that did not
    // happen. Plain last-wins shows it.
    const l = ledger({
      merges: [
        merged(0, 500, { toolUseId: "tu-a" }),
        ev("merge-cmd", 30, { prNumber: 500, toolUseId: "tu-b", mergeOk: 0 }),
      ],
      gates: [comment(0, "tu-a", "FIRST-ATTEMPT-LANDED"), comment(30, "tu-b", "LAST-ATTEMPT-DENIED")],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.state).toBe("merged");
    expect(l.merges[0]!.gates["gate-review-floor"]!.quote).toContain("FIRST-ATTEMPT-LANDED");
    expect(l.merges[0]!.gateChannel).toBe("command");
    expect(l.compliance.gatedByCommand).toBe(1);
  });

  test("...and DENIED first, landed on the retry: still the landed attempt's", () => {
    // The order round 3 was written against, and the one plain last-wins gets
    // right. Both orders are pinned because the rule is not "last" — it is
    // "landed", and only one of the two orders can tell them apart.
    const l = ledger({
      merges: [
        ev("merge-cmd", 0, { prNumber: 501, toolUseId: "tu-c", mergeOk: 0 }),
        merged(30, 501, { toolUseId: "tu-d" }),
      ],
      gates: [comment(0, "tu-c", "FIRST-ATTEMPT-DENIED"), comment(30, "tu-d", "LAST-ATTEMPT-LANDED")],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.gates["gate-review-floor"]!.quote).toContain("LAST-ATTEMPT-LANDED");
    expect(l.merges[0]!.gateChannel).toBe("command");
  });

  test("...and with NO attempt reporting merge-ok, the LAST comment stands", () => {
    // The git-confirmed truncation class: neither invocation's `merge-ok` was
    // paired with it — the result landed in a later scan increment — and
    // `merge_confirm` promotes the row to `merged`. No attempt is the landing
    // one, so there is nothing to prefer and the house rule answers: the last
    // statement is the complete one.
    const l = ledger({
      merges: [
        ev("merge-cmd", 0, { prNumber: 502, toolUseId: "tu-e" }),
        ev("merge-cmd", 30, { prNumber: 502, toolUseId: "tu-f" }),
      ],
      gates: [comment(0, "tu-e", "FIRST-COMMENT"), comment(30, "tu-f", "LAST-COMMENT")],
      confirms: [
        {
          project: "/repo",
          prNumber: 502,
          subject: "Land it (#502)",
          sha: "abc1234",
          confirmedAt: at(200),
        },
      ],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.state).toBe("merged");
    expect(l.merges[0]!.gates["gate-review-floor"]!.quote).toContain("LAST-COMMENT");
    expect(l.compliance.gatedByCommand).toBe(1);
  });

  test("...and with TWO landing attempts, the LAST landed one stands", () => {
    // Among equals the house rule applies: a merge that landed, was re-run and
    // landed again (an admin retry with a corrected comment) shows the later
    // comment. Pins the "last" half of "last landed"; the reproduction above
    // pins only the "landed" half.
    const l = ledger({
      merges: [merged(0, 503, { toolUseId: "tu-g" }), merged(30, 503, { toolUseId: "tu-h" })],
      gates: [comment(0, "tu-g", "FIRST-LANDED"), comment(30, "tu-h", "SECOND-LANDED")],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]!.gates["gate-review-floor"]!.quote).toContain("SECOND-LANDED");
  });
});

describe("fix round 4 — a stated triviality is a channel statement", () => {
  test("a landed merge whose only gate is a prose triviality counts in BOTH readings", () => {
    // `triviality` is in the gating kinds: it exempts the merge from the review
    // floor and so is a gate statement the channel counts must see, unlike a
    // ceremony check. Dropping it from the tuple would re-open the
    // verdict-vs-channel disagreement in the other direction.
    const l = ledger({
      merges: [merged(0, 504)],
      gates: [ev("triviality", -30, { quote: "review skipped: docs-only" })],
    });
    expect(l.compliance.gatedMerges).toBe(1);
    expect(l.compliance.gatedByProse).toBe(1);
  });
});

/**
 * FIX ROUND 4 — WHAT THE CHANNEL COUNTS COUNT.
 *
 * `gatedByCommand` / `gatedByProse` measure the CHANNEL'S ADOPTION and
 * `gatedMerges` the VERDICT, so the three are allowed to disagree — on exactly
 * one shape, which the type documents. These two cases pin both halves of that:
 * the shape that IS the declared disagreement, and the shape that was a second,
 * undeclared one until the counts were taken over the verdict's own gate kinds.
 */
describe("fix round 4 — channel adoption against the verdict", () => {
  test("a closing gate covering no merge is adoption without a verdict", () => {
    // THE DECLARED DISAGREEMENT (muninn #466). Two merges in the session and one
    // closing gate, which cannot say which merge it is for — so it gates
    // neither, and the merge it associates to still STATED a gate in prose.
    // Pinned because two readings would collapse it: counting `gateChannel`
    // (null wherever the verdict is null) and counting `gated && hasChannel`.
    const l = ledger({
      merges: [merged(0, 466), merged(60, 467)],
      gates: [ev("gate-closing", 30, { quote: "Closing gate: both PRs reviewed by fan-outs." })],
    });
    expect(l.merges.map((m) => m.gatedBy)).toEqual([null, null]);
    expect(l.merges.map((m) => m.gateChannel)).toEqual([null, null]);
    expect(l.merges.filter((m) => m.gates["gate-closing"])).toHaveLength(1);
    expect(l.compliance.gatedMerges).toBe(0);
    expect(l.compliance.gatedByProse).toBe(1);
    expect(l.compliance.gatedByCommand).toBe(0);
  });

  test("a ceremony check is not a channel statement — in prose", () => {
    // NOT a second disagreement shape. "ceremony check: 11 lines of behavior" is
    // a change-SIZE decision and is not one of `gatedBy`'s four shapes, so the
    // channel counts must not read it either: counted over every key of `gates`
    // this row scored 1 in `gatedByProse` against 0 in `gatedMerges`, for a
    // reason that has nothing to do with review.
    const l = ledger({
      merges: [merged(0, 600)],
      gates: [
        ev("ceremony-check", -30, {
          quote: "ceremony check: 11 lines of behavior, ~90 of prose — dropping the plan doc",
        }),
      ],
    });
    expect(l.merges[0]!.gates["ceremony-check"]!.channel).toBe("prose");
    expect(l.merges[0]!.gated).toBe(false);
    expect(l.compliance.gatedMerges).toBe(0);
    expect(l.compliance.gatedByProse).toBe(0);
  });

  test("...and not in the command channel either", () => {
    const l = ledger({
      merges: [merged(0, 601, { toolUseId: "tu-601" })],
      gates: [
        ev("ceremony-check", 0, {
          toolUseId: "tu-601",
          quote: "# gate: ceremony check: 11 lines of behavior, ~90 of prose",
        }),
      ],
    });
    expect(l.merges[0]!.gates["ceremony-check"]!.channel).toBe("command");
    expect(l.merges[0]!.gated).toBe(false);
    expect(l.compliance.gatedMerges).toBe(0);
    expect(l.compliance.gatedByCommand).toBe(0);
  });
});

/**
 * FIX ROUND 1 — BOTH CHANNELS, ON ONE KIND (finding B).
 *
 * The mandate says write the gate line on the command AND in the reply prose,
 * so the ordinary compliant merge states the SAME kind twice. The channel was
 * read off the one surviving association, so the prose statement vanished:
 * measured on this laptop's round-10 window, 25 of 40 landed merges were
 * prose-gated under v12 and the branch reported 3.
 */
describe("fix round 1 — one kind stated in both channels", () => {
  test("the same kind on the command and in prose reads BOTH", () => {
    const l = ledger({
      merges: [merged(0, 100, { toolUseId: "tu-100" })],
      gates: [
        ev("gate-review-floor", 0, {
          toolUseId: "tu-100",
          quote: "# gate: Review floor: reviewed by code-reviewer, incl. empirical",
        }),
        ev("gate-review-floor", -20, {
          quote: "**Review floor:** reviewed by code-reviewer, incl. empirical",
        }),
      ],
    });
    expect(l.merges[0]!.gateChannel).toBe("both");
    // THE PROSE QUOTE IS THE ROW'S EVIDENCE (fix round 3, rewritten from round
    // 1's opposite expectation). Both statements are facts about this merge and
    // the channel says so; what the row shows a reader is the HUMAN one — the
    // mandate's line as the session states it, which is what every audit round
    // before v13 read. The command's `deltaSec` is 0 by construction, so it
    // carries no distance a reader could weigh either.
    expect(l.merges[0]!.gates["gate-review-floor"]!.quote).toBe(
      "**Review floor:** reviewed by code-reviewer, incl. empirical",
    );
    expect(l.merges[0]!.gates["gate-review-floor"]!.deltaSec).toBe(-20);
    expect(l.compliance.gatedByCommand).toBe(1);
    expect(l.compliance.gatedByProse).toBe(1);
    expect(l.compliance.gatedMerges).toBe(1);
  });
});

/**
 * FIX ROUND 1 — A COMMAND GATE ON A COMMAND THAT DID NOT MERGE (finding F).
 */
describe("fix round 1 — the command gate needs its command to have landed", () => {
  const confirmFor = (pr: number, repo = "/repo"): LedgerConfirm => ({
    project: repo,
    prNumber: pr,
    subject: `Something (#${pr})`,
    sha: "abc1234",
    confirmedAt: at(200),
  });

  // FIX ROUND 2 REVERSED THE FIXTURE THESE TWO USED TO CARRY. Round 1 spelled
  // the rule `mergeOk` alone and asserted it over a row that `merge_confirm`
  // confirms — which is the SCAN-INCREMENT TRUNCATION class, not the denial
  // class: a merge whose `merge-ok` result landed in the next increment, which
  // `PipelineScanState` promises renders as unconfirmed and never as wrong. The
  // rule is `state === "merged"` now, so the row below is the one the rule was
  // always about: no merge-ok AND no git confirmation.
  test("a gate on a command whose merge is not known to have landed does not gate it", () => {
    const l = ledger({
      merges: [ev("merge-cmd", 0, { prNumber: 100, toolUseId: "tu-100", mergeOk: 0 })],
      gates: [
        ev("gate-review-floor", 0, {
          toolUseId: "tu-100",
          quote: "# gate: Review floor: reviewed by code-reviewer",
        }),
      ],
    });
    expect(l.merges[0]!.state).toBe("merge-unconfirmed");
    expect(l.merges[0]!.gated).toBe(false);
    expect(l.merges[0]!.gateChannel).toBeNull();
    expect(l.merges[0]!.floorStatedBy).toBeNull();
    // ...and the evidence is still on the row, which is what makes the
    // judgement auditable rather than invisible.
    expect(l.merges[0]!.gates["gate-review-floor"]).toBeDefined();
  });

  test("...and the same rule holds for a TRIVIALITY stated on that command", () => {
    // The exemption is the one gate shape that suppresses the alarm outright,
    // so it is the one this rule most has to reach.
    const l = ledger({
      merges: [ev("merge-cmd", 0, { prNumber: 100, toolUseId: "tu-100", mergeOk: 0 })],
      gates: [
        ev("triviality", 0, {
          toolUseId: "tu-100",
          quote: "# gate: review skipped: docs-only",
        }),
      ],
    });
    expect(l.merges[0]!.state).toBe("merge-unconfirmed");
    expect(l.merges[0]!.gated).toBe(false);
    expect(l.merges[0]!.floorStatedBy).toBeNull();
  });

  test("...while the same command with a merge-ok gates it", () => {
    const l = ledger({
      merges: [merged(0, 100, { toolUseId: "tu-100" })],
      gates: [
        ev("gate-review-floor", 0, {
          toolUseId: "tu-100",
          quote: "# gate: Review floor: reviewed by code-reviewer",
        }),
      ],
    });
    expect(l.merges[0]!.gated).toBe(true);
    expect(l.merges[0]!.gateChannel).toBe("command");
  });

  test("...and a PROSE gate on that same unmergeable command still counts", () => {
    // The restriction is about the channel, not about the row: a prose
    // statement is a statement about the PR whatever the command did.
    const l = ledger({
      merges: [ev("merge-cmd", 0, { prNumber: 100, toolUseId: "tu-100", mergeOk: 0 })],
      gates: [ev("gate-review-floor", -20, { quote: "**Review floor:** reviewed by code-reviewer" })],
      confirms: [confirmFor(100)],
    });
    expect(l.merges[0]!.gated).toBe(true);
    expect(l.merges[0]!.gateChannel).toBe("prose");
  });
});

/**
 * FIX ROUND 1 — THE CLOSING GATE ON A COMMAND (finding N).
 *
 * The `closing-single` branch reads the channel off the session's own closing
 * gates when none is associated with the row. Nothing pinned it.
 */
describe("fix round 1 — a closing gate carried on the merge command", () => {
  test("the PR-per-session closing gate on the command reads `command`", () => {
    const l = ledger({
      campaignSessions: new Set(["s1"]),
      merges: [merged(0, 100, { toolUseId: "tu-100" })],
      gates: [
        // Far outside the association window, so nothing associates it: only
        // the id can say this session's closing gate rode on this command.
        ev("gate-closing", 9000, {
          toolUseId: "tu-100",
          quote: "# gate: closing gate (campaign session): PR 1/1 — reviewed by code-reviewer",
        }),
      ],
    });
    expect(l.merges[0]!.gatedBy).toBe("closing-single");
    expect(l.merges[0]!.gateChannel).toBe("command");
  });

  test("...and the same gate stated in prose reads `prose`", () => {
    const l = ledger({
      campaignSessions: new Set(["s1"]),
      merges: [merged(0, 100, { toolUseId: "tu-100" })],
      gates: [
        ev("gate-closing", 9000, {
          quote: "Closing gate (campaign session): PR 1/1 — reviewed by code-reviewer",
        }),
      ],
    });
    expect(l.merges[0]!.gatedBy).toBe("closing-single");
    expect(l.merges[0]!.gateChannel).toBe("prose");
  });
});

/**
 * FIX ROUND 1 — THE VERIFY DEDUP KEY OVER-FOLDED (finding C).
 *
 * Classified over this laptop's round-10 window: of 38 folded groups, 22 were
 * verbatim recaps and 3 were reworded re-tallies of one round — both
 * legitimate — and 13 mixed DIFFERENT PRs or surfaces that a session numbered
 * alike, erasing 20 real rounds of which 15 carried D > 0. The numerator
 * shrinks faster than the denominator, so the injection rate moves the wrong
 * way. The key is the statement's TALLY again, with the round and the scope,
 * and only the disposition dropped.
 */
describe("fix round 1 — the verify dedup key", () => {
  const v = (quote: string) => ({ sessionId: "s1", quote });

  test("two unscoped rounds numbered alike with DIFFERENT tallies stay two", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        v("verify pass (fix round 1): 6 findings, 0 defects — merged, the rail folds"),
        v("verify pass (fix round 1): 11 findings, 7 defects — the drafter lost its fence"),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(2);
    expect(l.compliance.verifyWithDefectSlot).toBe(2);
    expect(l.compliance.verifyDefectRounds).toBe(1);
  });

  test("...while a verbatim recap of one round is still one round", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        v("verify pass (fix round 1): 6 findings, 0 defects — merged, the rail folds"),
        v("- **verify pass (fix round 1): 6 findings, 0 defects — merged, the rail folds**"),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(1);
    expect(l.compliance.verifyStatements).toBe(2);
  });

  test("...and a reworded restatement of the same tally folds too", () => {
    // The disposition is dropped from the key precisely so a recap that rewords
    // its closing clause is still the round it restates.
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        v("verify pass (fix round 2): 4 findings, 0 defects — merged"),
        v("verify pass (fix round 2): 4 findings, 0 defects — landed, nothing injected"),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(1);
  });

  test("a numbered SKIP never erases a numbered pass of the same round", () => {
    // `skip` was not in the key, so the two collided and last-wins kept one.
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        v("verify pass (fix round 1): 3 findings, 0 defects — merged"),
        v("verify pass (fix round 1): skipped — comments only"),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(1);
    expect(l.compliance.verifySkips).toBe(1);
  });

  test("a scope stated as a URL folds with the same scope stated as `repo #N`", () => {
    // The clickable-link rule rewrote the scope slot mid-window, so one round
    // is stated both ways. Keyed on the raw text they are two rounds; keyed on
    // the (repo, PR) pair they are the one round they are.
    const l = ledger({
      merges: [merged(0, 470)],
      verifyEvents: [
        v("verify pass (widget #470 fix round 1): 3 findings, 0 defects — merged"),
        v(
          "verify pass (https://github.com/acme-org/widget/pull/470 fix round 1): " +
            "3 findings, 0 defects — merged",
        ),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(1);
  });

  test("...and two DIFFERENT PRs' round 1 are still two rounds", () => {
    const l = ledger({
      merges: [merged(0, 470)],
      verifyEvents: [
        v("verify pass (widget #470 fix round 1): 3 findings, 0 defects — merged"),
        v("verify pass (https://github.com/acme-org/widget/pull/471 fix round 1): 3 findings, 0 defects — merged"),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(2);
  });
});

/**
 * FIX ROUND 1 — THE INERT-FIX FOLD (finding I).
 */
describe("fix round 1 — inert fixes stated beside D", () => {
  test("`and` with no comma in front of it is a separator too", () => {
    // The alternative was unreachable: a separator was required BEFORE it, so
    // `0 defects and 2 inert fixes` never folded and the round read clean.
    const [st] = parseVerifyStatements(
      "verify pass (fix round 2): 4 findings, 0 defects and 2 inert fixes — merged",
    );
    expect(st!.defects).toBe(2);
    expect(st!.inertFixes).toBe(2);
  });

  test("the Norwegian singular `inert fiks` is read", () => {
    const [st] = parseVerifyStatements(
      "verify pass (fix round 2): 4 funn, 0 defekter, 1 inert fiks — merget",
    );
    expect(st!.defects).toBe(1);
    expect(st!.inertFixes).toBe(1);
  });

  test("an inert count with NO defect slot states its own number and invents no D", () => {
    // The guard that skipped this clause claimed it stopped a D being invented.
    // It did not — the D is null either way — and all it bought was an inert
    // count the payload could not show.
    const [st] = parseVerifyStatements("verify pass (fix round 2): 4 findings, 2 inert fixes — merged");
    expect(st!.defects).toBeNull();
    expect(st!.inertFixes).toBe(2);
  });

  test("the fold is a compliance count, not just a parse field", () => {
    // THREE rounds, ONE of them folded, so the count cannot be right by
    // accident: a fixture where every round folds (or none does) reads the same
    // whichever way round the predicate is written.
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        { sessionId: "s1", quote: "verify pass (#10 fix round 1): 4 findings, 0 defects, 2 inert fixes — merged" },
        { sessionId: "s1", quote: "verify pass (#10 fix round 2): 4 findings, 1 defect — merged" },
        { sessionId: "s1", quote: "verify pass (#10 fix round 3): 2 findings, 1 defect — merged" },
      ],
    });
    expect(l.compliance.verifyInertFolded).toBe(1);
    expect(l.compliance.verifyDefectRounds).toBe(3);
  });
});

/**
 * FIX ROUND 1 — URL REFERENCES IN AN ENUMERATED CLOSING GATE (finding G).
 */
describe("fix round 1 — an enumerated item that names its PR twice", () => {
  const WIDGET = "/src/widget";
  const aliases = repoAliasMap({ "acme/widget": WIDGET });

  test("`widget #31 (url)` is ONE reference, and the mechanism after it counts", () => {
    // The clickable-link rule writes the name AND the link, so an item names
    // its PR twice. Read as two references the first one's window is ` (` — no
    // mechanism — and the item flipped to ungated.
    const l = ledger({
      campaignSessions: new Set(["s1"]),
      repoAliases: aliases,
      merges: [
        merged(0, 31, { repo: WIDGET, project: WIDGET }),
        merged(120, 32, { repo: WIDGET, project: WIDGET, toolUseId: "tu-b" }),
      ],
      gates: [
        ev("gate-closing", 9000, {
          project: WIDGET,
          repo: WIDGET,
          quote:
            "Closing gate (campaign session): PR 1/2 — acme/widget #31 " +
            "(https://github.com/acme/widget/pull/31) — reviewed by code-reviewer, incl. empirical; " +
            "PR 2/2 — acme/widget #32 (https://github.com/acme/widget/pull/32) — reviewed by " +
            "three opus-finder angles incl. empirical",
        }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(31).gatedBy).toBe("closing-enumerated");
    expect(by(32).gatedBy).toBe("closing-enumerated");
  });

  test("...and the item resolves through the PROSE name when the URL's slug is unknown", () => {
    // The shape the clickable-link rule actually produces, in a session whose
    // config names the checkout by PATH alone: `widget #31` resolves through
    // the session's own repo keys and `acme-org/widget` resolves through
    // nothing. Read as two references the first has no mechanism (its window is
    // ` (`) and the second cannot be resolved, so the item is ungated — off a
    // line that states its mechanism plainly.
    const l = ledger({
      campaignSessions: new Set(["s1"]),
      merges: [
        merged(0, 31, { repo: WIDGET, project: WIDGET }),
        merged(120, 32, { repo: WIDGET, project: WIDGET, toolUseId: "tu-b" }),
      ],
      gates: [
        ev("gate-closing", 9000, {
          project: WIDGET,
          repo: WIDGET,
          quote:
            "Closing gate (campaign session): PR 1/2 — widget #31 " +
            "(https://github.com/acme-org/widget/pull/31) — reviewed by code-reviewer, incl. " +
            "empirical; PR 2/2 — widget #32 (https://github.com/acme-org/widget/pull/32) — " +
            "reviewed by three opus-finder angles incl. empirical",
        }),
      ],
    });
    expect(l.merges.map((m) => m.gatedBy)).toEqual([
      "closing-enumerated",
      "closing-enumerated",
    ]);
  });

  test("...and two tokens naming DIFFERENT repositories associate to nothing", () => {
    // The fail-CLOSED half: a prose name and a URL slug that resolve to two
    // repositories contradict each other, and an item nobody can place must
    // not be placed on the one that happens to be first.
    const GADGET = "/src/gadget";
    const l = ledger({
      campaignSessions: new Set(["s1"]),
      repoAliases: repoAliasMap({ "acme/gadget": GADGET }),
      // The session merges BOTH repositories AND the same numbers in each,
      // which is the round-9 BLOCKER's own shape: picking either token's
      // resolution would gate a real merge of the OTHER repository off a line
      // that names this one.
      merges: [
        merged(0, 31, { repo: WIDGET, project: WIDGET }),
        merged(120, 32, { repo: WIDGET, project: WIDGET, toolUseId: "tu-b" }),
        merged(240, 31, { repo: GADGET, project: GADGET, toolUseId: "tu-c" }),
        merged(300, 32, { repo: GADGET, project: GADGET, toolUseId: "tu-d" }),
      ],
      gates: [
        ev("gate-closing", 9000, {
          project: WIDGET,
          repo: WIDGET,
          quote:
            "Closing gate: PR 1/2 — widget #31 (https://github.com/acme/gadget/pull/31) — " +
            "reviewed by code-reviewer; PR 2/2 — widget #32 " +
            "(https://github.com/acme/gadget/pull/32) — reviewed by opus-finder angles ran",
        }),
      ],
    });
    expect(l.merges.map((m) => m.gatedBy)).toEqual([null, null, null, null]);
  });

  test("a URL's owner/repo resolves through the reverse of `repoUrls`", () => {
    // `repoPaths` is how a `-R owner/repo` slug resolves today; `repoUrls` is
    // the same coordinate written the other way round, and a URL carries
    // exactly that coordinate. Without the reverse read, a checkout named in
    // `repoUrls` and not in `repoPaths` makes every URL item unresolvable.
    const l = ledger({
      campaignSessions: new Set(["s1"]),
      repoUrls: { [WIDGET]: "Acme-Org/Widget" },
      merges: [
        merged(0, 31, { repo: WIDGET, project: WIDGET }),
        merged(120, 32, { repo: WIDGET, project: WIDGET, toolUseId: "tu-b" }),
      ],
      gates: [
        ev("gate-closing", 9000, {
          project: WIDGET,
          repo: WIDGET,
          quote:
            "Closing gate: PR 1/2 — https://github.com/acme-org/widget/pull/31 — reviewed by " +
            "code-reviewer, incl. empirical; PR 2/2 — https://github.com/acme-org/widget/pull/32 " +
            "— reviewed by three opus-finder angles incl. empirical",
        }),
      ],
    });
    expect(l.merges.every((m) => m.gatedBy === "closing-enumerated")).toBe(true);
  });
});

/**
 * FIX ROUND 1 — THE SIBLING-WORKTREE PATTERN (finding J).
 */
describe("fix round 1 — the sibling worktree regex", () => {
  const CHECKOUT = "/src/widget";
  const roots = new Set([CHECKOUT]);

  test("a nested checkout under a sibling worktree keeps its own key", () => {
    // `/src/widget-wt-a/e2e` is a repository inside a worktree, not the
    // worktree: the greedy pattern folded it onto `/src/widget` and merged two
    // repositories' rows.
    expect(canonRepoKey(`${CHECKOUT}-wt-a/e2e`, undefined, roots)).toBe(`${CHECKOUT}-wt-a/e2e`);
  });

  test("a worktree of a worktree folds to the checkout, not to the middle", () => {
    expect(canonRepoKey(`${CHECKOUT}-wt-a-wt-b`, undefined, roots)).toBe(CHECKOUT);
  });

  test("...and the plain sibling still folds", () => {
    expect(canonRepoKey(`${CHECKOUT}-wt-facts`, undefined, roots)).toBe(CHECKOUT);
  });
});

/**
 * FIX ROUND 1 — THE STORE SHARES THE LEDGER'S CANONICALIZATION (finding J).
 *
 * `mergesForSessions` claims parity with the ledger's confirmation lookup and
 * `pipelineRepoKeys` feeds the confirmation scrape. Neither folded a sibling
 * worktree, so one merge was two rows on `/api/merges` and the refresher
 * scraped a path that is not a checkout.
 */
describe("fix round 1 — store-side repo keys", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-usage-repokey-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const CHECKOUT = "/src/widget";
  const base = {
    host: "mini" as const,
    seq: 0,
    prNumber: null as number | null,
    markersVersion: 13,
  };

  const seeded = () => {
    const store = new SqliteStore(join(dir, "k.db"), { host: "mini" });
    store.upsertPipelineEvent({
      ...base,
      sessionId: "s_wt",
      uuid: "w1",
      toolUseId: "tu-w1",
      timestamp: at(0),
      project: CHECKOUT,
      repo: `${CHECKOUT}-wt-facts`,
      kind: "merge-cmd",
      prNumber: 207,
      quote: "gh pr merge 207",
    });
    store.upsertPipelineEvent({
      ...base,
      sessionId: "s_wt",
      uuid: "w2",
      toolUseId: "tu-w2",
      timestamp: at(60),
      project: CHECKOUT,
      repo: CHECKOUT,
      kind: "merge-cmd",
      prNumber: 207,
      quote: "gh pr merge 207",
    });
    return store;
  };

  test("mergesForSessions folds the sibling worktree onto the checkout", () => {
    const store = seeded();
    const rows = store.mergesForSessions(["s_wt"], repoAliasMap({ "acme/widget": CHECKOUT }));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.repo).toBe(CHECKOUT);
    store.close();
  });

  test("pipelineRepoKeys names the checkout once, not the worktree beside it", () => {
    const store = seeded();
    expect(store.pipelineRepoKeys(at(-3600), repoAliasMap({ "acme/widget": CHECKOUT }))).toEqual([
      CHECKOUT,
    ]);
    store.close();
  });
});

/**
 * FIX ROUND 1 — THE TWO NEW REPORT ROWS AND THE STATEMENT LINE (findings M, N).
 */
describe("fix round 1 — `report --pipeline` rows", () => {
  // EVERY COUNT IN THIS FIXTURE IS DISTINCT — 2 command, 1 prose, 2 rounds, 1
  // skip, 4 statements — so no row can render the right number off the wrong
  // field. A fixture whose counts coincide reads identically however the
  // template is mis-wired, which is how two of these rows first shipped
  // unkillable.
  const rendered = () =>
    renderPipelineMarkdown(
      ledger({
        merges: [
          merged(0, 100, { toolUseId: "tu-100" }),
          merged(600, 200, { toolUseId: "tu-200" }),
          merged(4000, 300, { toolUseId: "tu-300" }),
        ],
        gates: [
          ev("gate-review-floor", 0, {
            toolUseId: "tu-100",
            quote: "# gate: Review floor: reviewed by code-reviewer",
          }),
          ev("gate-review-floor", 4000, {
            toolUseId: "tu-300",
            quote: "# gate: Review floor: reviewed by code-reviewer",
          }),
          ev("gate-review-floor", 590, { quote: "**Review floor:** reviewed by code-reviewer" }),
        ],
        verifyEvents: [
          { sessionId: "s1", quote: "verify pass (#100 fix round 1): 3 findings, 0 defects — merged" },
          { sessionId: "s1", quote: "verify pass (#100 fix round 1): 3 findings, 0 defects — merged" },
          { sessionId: "s1", quote: "verify pass (#100 fix round 2): 1 finding, 0 defects — merged" },
          { sessionId: "s1", quote: "verify pass skipped: comments only" },
        ],
      }),
      { generatedAt: at(4500), sinceIso: at(-3600) },
    );

  test("the channel split is rendered", () => {
    const md = rendered();
    expect(md).toContain("| ...stated on the merge COMMAND (# gate:) | 2 | | |");
    expect(md).toContain("| ...stated in PROSE | 1 | | |");
  });

  test("the raw statement count is compared against rounds AND skips", () => {
    // 4 statements fold to 2 rounds and 1 skip. Comparing 4 against the ROUNDS
    // alone reads as two statements over-stated when one was.
    const md = rendered();
    expect(md).toContain("| Verify passes stated (fix rounds) | 2 | | 4 statements for 2 rounds + 1 skip |");
  });

  test("the inert-fold row is rendered", () => {
    expect(rendered()).toContain("| ...D folded in a stated inert-fix count | 0 | | |");
  });
});

/**
 * FIX ROUND 3 — THE PROSE ASSOCIATION IS v12's, COMMAND EVIDENCE OR NOT.
 *
 * This is the class check. Round 1 made the command channel a PASS of the
 * association and it leaked to a neighbour; round 2 answered by taking a
 * command-gated merge out of the prose matrix and adding a non-consuming mark,
 * and the verify pass found a defect in each addition. The rebuild's rule is
 * that the two channels are INDEPENDENT FACTS: prose association runs exactly
 * as it did at v12 — every merge competing for every prose event — and command
 * evidence is read off the `tool_use_id` before any of it and never enters it.
 *
 * What that buys is the one property a channel added to an audited number must
 * have: `gatedByProse` over any window equals the count v12 would have read.
 * The corpus differential in the PR body is the measurement; these are its
 * unit-scale shapes.
 */
describe("fix round 3 — a held kind still competes for the prose event", () => {
  const CMD = "# gate: Review floor: reviewed by code-reviewer, incl. empirical";

  test("the clock sends the prose line where v12 sent it — to the nearer merge", () => {
    // #100 states its floor on its own `gh pr merge`; #200 lands 600 s later
    // stating nothing of its own. The session's single prose floor line sits
    // 10 s after #100 — 20 s of weighted cost from #100, 590 s from #200 — so
    // the clock prefers #100, and it preferred #100 at v12 too, when the
    // command channel did not exist and #100 held nothing. Round 2 moved the
    // line to #200 to spare #100 a redundant mark; that is a NEW association
    // the older numbers were never read against, and it was bought with two
    // defects. #200 reads as it has always read.
    const l = ledger({
      merges: [merged(0, 100, { toolUseId: "tu-100" }), merged(600, 200, { toolUseId: "tu-200" })],
      gates: [
        ev("gate-review-floor", 0, { toolUseId: "tu-100", quote: CMD }),
        ev("gate-review-floor", 10, { quote: "**Review floor:** reviewed by code-reviewer" }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(100).gateChannel).toBe("both");
    expect(by(100).gates["gate-review-floor"]!.quote).toContain("**Review floor:**");
    expect(by(200).gatedBy).toBeNull();
    expect(l.compliance.gatedByCommand).toBe(1);
    expect(l.compliance.gatedByProse).toBe(1);
  });

  test("...and the R7-3b name rescue still reaches the merge the line NAMES", () => {
    // The rescue runs over what the clock left, exactly as at v12: here the
    // clock takes the line for #100 and #200 stays uncovered, and a SECOND line
    // naming #200 is what reaches it. A command-gated neighbour changes neither
    // half.
    const l = ledger({
      merges: [merged(0, 100, { toolUseId: "tu-100" }), merged(600, 200, { toolUseId: "tu-200" })],
      gates: [
        ev("gate-review-floor", 0, { toolUseId: "tu-100", quote: CMD }),
        ev("gate-review-floor", 10, { quote: "**Review floor:** reviewed by code-reviewer" }),
        ev("gate-review-floor", 9000, {
          quote: "**Review floor:** #200 reviewed by a 3-angle opus-finder fan-out",
        }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(200).gatedBy).toBe("gate");
    expect(by(200).gates["gate-review-floor"]!.quote).toContain("#200");
    expect(by(200).silentUnreviewed).toBe(false);
    expect(by(100).gateChannel).toBe("both");
  });

  test("an unclaimed prose line that NAMES the merge is the kind's second fact", () => {
    // No mark, no pass, no consumption: the rescue places the line as the prose
    // fact it is, the command comment is the command fact, and `both` falls out
    // of the two being present. The row's evidence is the prose line.
    const l = ledger({
      merges: [merged(0, 100, { toolUseId: "tu-100" })],
      gates: [
        ev("gate-review-floor", 0, { toolUseId: "tu-100", quote: CMD }),
        ev("gate-review-floor", 9000, {
          quote: "**Review floor:** #100 reviewed by code-reviewer, incl. empirical",
        }),
      ],
    });
    expect(l.merges[0]!.gateChannel).toBe("both");
    expect(l.merges[0]!.gates["gate-review-floor"]!.quote).toContain("#100");
    expect(l.merges[0]!.gates["gate-review-floor"]!.deltaSec).toBe(9000);
  });

  test("...and a prose line that names ANOTHER merge reaches neither channel", () => {
    // 9,000 s out of the window and naming #999, which this session never
    // merged: no clock reading and no rescue. The row keeps its command fact
    // alone — which is what round 2's non-consuming mark got wrong in the other
    // direction, marking an unconfirmed merge `both` off a line about a
    // different PR.
    const l = ledger({
      merges: [merged(0, 100, { toolUseId: "tu-100" })],
      gates: [
        ev("gate-review-floor", 0, { toolUseId: "tu-100", quote: CMD }),
        ev("gate-review-floor", 9000, {
          quote: "**Review floor:** #999 reviewed by code-reviewer, incl. empirical",
        }),
      ],
    });
    expect(l.merges[0]!.gateChannel).toBe("command");
    expect(l.merges[0]!.gates["gate-review-floor"]!.quote).toBe(CMD);
    expect(l.compliance.gatedByProse).toBe(0);
  });
});

/**
 * FIX ROUND 3 — THE CHANNEL IS DERIVED FROM THE TWO FACTS.
 */
describe("fix round 3 — the derived channel", () => {
  const PROSE = "**Review floor:** reviewed by code-reviewer, incl. empirical";
  const CMD = "# gate: Review floor: reviewed by code-reviewer, incl. empirical";

  test("command evidence alone reports `command`, with a zero distance", () => {
    const l = ledger({
      merges: [merged(0, 100, { toolUseId: "tu-100" })],
      gates: [ev("gate-review-floor", 9000, { toolUseId: "tu-100", quote: CMD })],
    });
    const g = l.merges[0]!.gates["gate-review-floor"]!;
    expect(g.channel).toBe("command");
    expect(g.quote).toBe(CMD);
    // The comment and the merge are the same Bash block, whatever the event's
    // own timestamp says, so the distance is not a distance.
    expect(g.deltaSec).toBe(0);
  });

  test("a prose association alone reports `prose`", () => {
    const l = ledger({
      merges: [merged(0, 100, { toolUseId: "tu-100" })],
      gates: [ev("gate-review-floor", -20, { quote: PROSE })],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]!.channel).toBe("prose");
    expect(l.merges[0]!.gates["gate-review-floor"]!.deltaSec).toBe(-20);
  });

  test("the campaign INDEX survives a command-only statement", () => {
    // `gate-campaign` carries "PR 2/4"'s index in the event's `prNumber`
    // column, on the comment exactly as in prose, and the row reports it.
    const l = ledger({
      campaignSessions: new Set(["s1"]),
      merges: [merged(0, 100, { toolUseId: "tu-100" })],
      gates: [
        ev("gate-campaign", 9000, {
          toolUseId: "tu-100",
          prNumber: 2,
          quote: "# gate: campaign gate PR 2/4: reviewed by three opus-finder angles",
        }),
      ],
    });
    expect(l.merges[0]!.campaignIndex).toBe(2);
    expect(l.merges[0]!.gates["gate-campaign"]!.channel).toBe("command");
  });

  test("the two channel counts measure ADOPTION, not the verdict", () => {
    // A landed merge in a TWO-merge session whose only gate is a closing gate
    // on its own command: `closing-single` needs a sole merge, so the row is
    // not gated — and the command channel was still used, which is what
    // `gatedByCommand` is asked. The two readings disagree here and nowhere
    // else, and `gateChannel` follows the verdict.
    const l = ledger({
      campaignSessions: new Set(["s1"]),
      merges: [merged(0, 100, { toolUseId: "tu-100" }), merged(60, 200, { toolUseId: "tu-200" })],
      gates: [
        ev("gate-closing", 9000, {
          toolUseId: "tu-100",
          quote: "# gate: closing gate (campaign session): PR 1/2 — reviewed by code-reviewer",
        }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(100).gated).toBe(false);
    expect(by(100).gateChannel).toBeNull();
    expect(l.compliance.gatedMerges).toBe(0);
    expect(l.compliance.gatedByCommand).toBe(1);
  });
});

/**
 * FIX ROUND 2 — THE COMMAND GATE COUNTS WHERE THE ROW LANDED.
 *
 * Round 1 keyed it on `mergeOk` alone, which fires on the scan-increment
 * truncation class as well as on the denial class. `PipelineScanState`'s header
 * promises the truncation class renders as unconfirmed, never as wrong.
 */
describe("fix round 2 — a command gate on a truncated scan increment", () => {
  const confirmFor = (pr: number, repo = "/repo"): LedgerConfirm => ({
    project: repo,
    prNumber: pr,
    subject: `Something (#${pr})`,
    sha: "abc1234",
    confirmedAt: at(200),
  });

  test("a merge-ok lost across an increment still carries its own command gate", () => {
    // The row reports `merged` because git confirms it; the only thing missing
    // is the `merge-ok` event, which the next increment holds. Round 1 read
    // that as "the command merged nothing" and raised the alarm on a merge
    // whose own command states the gate.
    const l = ledger({
      merges: [ev("merge-cmd", 0, { prNumber: 100, toolUseId: "tu-100", mergeOk: 0 })],
      gates: [
        ev("gate-review-floor", 0, {
          toolUseId: "tu-100",
          quote: "# gate: Review floor: reviewed by code-reviewer",
        }),
      ],
      confirms: [confirmFor(100)],
    });
    expect(l.merges[0]!.state).toBe("merged");
    expect(l.merges[0]!.gated).toBe(true);
    expect(l.merges[0]!.gateChannel).toBe("command");
    expect(l.merges[0]!.floorStatedBy).toBe("floor");
    expect(l.merges[0]!.silentUnreviewed).toBe(false);
  });

  test("...and a triviality on that same command exempts it", () => {
    const l = ledger({
      merges: [ev("merge-cmd", 0, { prNumber: 100, toolUseId: "tu-100", mergeOk: 0 })],
      gates: [
        ev("triviality", 0, { toolUseId: "tu-100", quote: "# gate: review skipped: docs-only" }),
      ],
      confirms: [confirmFor(100)],
    });
    expect(l.merges[0]!.state).toBe("merged");
    expect(l.merges[0]!.gatedBy).toBe("triviality");
    expect(l.merges[0]!.silentUnreviewed).toBe(false);
  });
});

/**
 * FIX ROUND 2 — THE CHANNEL COUNTS RUN THROUGH THE CREDIT PREDICATE.
 *
 * Round 1 asked `counts()` whether a gate may be credited and then read the
 * channel off the RAW association, so a `both` on a row whose command is not
 * known to have merged counted for its prose half and reported `command` as
 * well — the meadow-console #250 shape.
 */
describe("fix round 2 — a `both` gate on a command that did not land", () => {
  test("the row is credited with the prose half only", () => {
    const l = ledger({
      merges: [ev("merge-cmd", 0, { prNumber: 250, toolUseId: "tu-250", mergeOk: 0 })],
      gates: [
        ev("gate-review-floor", 0, {
          toolUseId: "tu-250",
          quote: "# gate: Review floor: reviewed by code-reviewer",
        }),
        ev("gate-review-floor", -20, {
          quote: "**Review floor:** reviewed by code-reviewer, incl. empirical",
        }),
      ],
    });
    expect(l.merges[0]!.state).toBe("merge-unconfirmed");
    // The association records both channels — the session did state it twice...
    expect(l.merges[0]!.gates["gate-review-floor"]!.channel).toBe("both");
    // ...and the row is credited with the half that survives the predicate.
    expect(l.merges[0]!.gatedBy).toBe("gate");
    expect(l.merges[0]!.gateChannel).toBe("prose");
  });
});

/**
 * FIX ROUND 2 — THE MERGE-OK REQUIREMENT ON THE CLOSING GATE (unpinned
 * survivor). Both halves of `(closingChannel !== "command" || commandGateCounts)`
 * survived a single-point mutation.
 */
describe("fix round 2 — the closing gate's own credit predicate", () => {
  const campaign = { campaignSessions: new Set(["s1"]) };
  const CLOSING = "closing gate (campaign session): PR 1/1 — reviewed by code-reviewer";

  test("a closing gate on a command that did not land does not cover the merge", () => {
    const l = ledger({
      ...campaign,
      merges: [ev("merge-cmd", 0, { prNumber: 100, toolUseId: "tu-100", mergeOk: 0 })],
      gates: [ev("gate-closing", 9000, { toolUseId: "tu-100", quote: `# gate: ${CLOSING}` })],
    });
    expect(l.merges[0]!.gatedBy).toBeNull();
    expect(l.merges[0]!.floorStatedBy).toBeNull();
  });

  test("...while the same gate on a landed command does", () => {
    const l = ledger({
      ...campaign,
      merges: [merged(0, 100, { toolUseId: "tu-100" })],
      gates: [ev("gate-closing", 9000, { toolUseId: "tu-100", quote: `# gate: ${CLOSING}` })],
    });
    expect(l.merges[0]!.gatedBy).toBe("closing-single");
    expect(l.merges[0]!.gateChannel).toBe("command");
  });

  test("...and a PROSE closing gate covers whatever the command did", () => {
    const l = ledger({
      ...campaign,
      merges: [ev("merge-cmd", 0, { prNumber: 100, toolUseId: "tu-100", mergeOk: 0 })],
      gates: [ev("gate-closing", 9000, { quote: `Closing gate: ${CLOSING}` })],
    });
    expect(l.merges[0]!.gatedBy).toBe("closing-single");
    expect(l.merges[0]!.gateChannel).toBe("prose");
  });

  const WIDGET = "/src/widget";
  // The id is the fixture's point here: a command gate is matched on it.
  const w = (sec: number, pr: number) =>
    merged(sec, pr, { repo: WIDGET, project: WIDGET, toolUseId: `tu-${pr}` });
  const ENUM =
    "Closing gate: widget #21 reviewed by code-reviewer; widget #22 reviewed by code-reviewer.";

  test("the ENUMERATED closing gate answers to the same predicate", () => {
    const unlanded = (pr: number) =>
      ev("merge-cmd", pr, { prNumber: pr, toolUseId: `tu-${pr}`, mergeOk: 0, repo: WIDGET, project: WIDGET });
    const l = ledger({
      ...campaign,
      merges: [unlanded(21), unlanded(22)],
      // The enumeration rides on #21's command, which is not known to have
      // merged, so the predicate refuses it there.
      gates: [
        ev("gate-closing", 9000, {
          toolUseId: "tu-21",
          quote: `# gate: ${ENUM}`,
          project: WIDGET,
          repo: WIDGET,
        }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(21).gatedBy).toBeNull();
    // ...and #22 never sees it at all (fix round 3, rewritten from round 2's
    // `closing-enumerated`): a `# gate:` comment is a statement made ON one
    // invocation, and crediting a second merge with it is the leak this rebuild
    // removed from the association passes. The enumeration the mandate asks for
    // is stated in PROSE, which the case below reads.
    expect(by(22).gatedBy).toBeNull();
  });

  test("...and covers the LANDED command it rides on, and no other merge", () => {
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), w(60, 22)],
      gates: [
        ev("gate-closing", 9000, {
          toolUseId: "tu-21",
          quote: `# gate: ${ENUM}`,
          project: WIDGET,
          repo: WIDGET,
        }),
      ],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(21).gatedBy).toBe("closing-enumerated");
    expect(by(21).gateChannel).toBe("command");
    expect(by(22).gatedBy).toBeNull();
  });

  test("...while the same enumeration in PROSE covers both, exactly as at v12", () => {
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), w(60, 22)],
      gates: [ev("gate-closing", 9000, { quote: ENUM, project: WIDGET, repo: WIDGET })],
    });
    const by = (pr: number) => l.merges.find((m) => m.prNumber === pr)!;
    expect(by(21).gatedBy).toBe("closing-enumerated");
    expect(by(22).gatedBy).toBe("closing-enumerated");
    expect(by(22).gateChannel).toBe("prose");
  });
});

/**
 * FIX ROUND 2 — UNPINNED SURVIVORS OF THE VERIFY DEDUP KEY.
 *
 * The round-1 key added the tally back; nothing killed a mutation that drops
 * either count from it on its own.
 */
describe("fix round 2 — the verify key's two counts", () => {
  const verify = (quote: string) => ({ sessionId: "s1", quote });

  test("two rounds differing only in FINDINGS stay two rounds", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        verify("verify pass (fix round 1): 3 findings, 0 defects — fixed."),
        verify("verify pass (fix round 1): 5 findings, 0 defects — fixed."),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(2);
    expect(l.compliance.verifyWithDefectSlot).toBe(2);
  });

  test("two rounds differing only in DEFECTS stay two rounds", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        verify("verify pass (fix round 1): 3 findings, 0 defects — fixed."),
        verify("verify pass (fix round 1): 3 findings, 2 defects — fixed."),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(2);
    // ...and the injection numerator sees the one that carries D > 0. Folding
    // these two is the exact direction that understates the rate.
    expect(l.compliance.verifyDefectRounds).toBe(1);
  });
});

/**
 * FIX ROUND 2 — MORE UNPINNED SURVIVORS: the repo-name index and the two
 * reference readers around it.
 */
describe("fix round 2 — the name index and the reference readers", () => {
  const campaign = { campaignSessions: new Set(["s1"]) };
  const WIDGET = "/src/widget";

  test("a `repoUrls` slug's LAST SEGMENT names the checkout it points at", () => {
    // The checkout is called `checkout` on disk and `RuneLind/claude-usage` on
    // GitHub, and the closing gate uses the GitHub name — which reaches the
    // index through the slug's last segment and through nothing else.
    const m = (sec: number, pr: number) =>
      merged(sec, pr, { repo: "/src/checkout", project: "/src/checkout" });
    const l = ledger({
      ...campaign,
      merges: [m(0, 208), m(60, 209)],
      repoUrls: { "/src/checkout": "RuneLind/claude-usage" },
      gates: [
        ev("gate-closing", 9000, {
          project: "/src/checkout",
          repo: "/src/checkout",
          quote:
            "Closing gate: claude-usage #208 reviewed by code-reviewer; " +
            "claude-usage #209 reviewed by code-reviewer.",
        }),
      ],
    });
    expect(l.merges.map((x) => x.gatedBy)).toEqual(["closing-enumerated", "closing-enumerated"]);
  });

  test("...and a `repoUrls` entry for a checkout this session never merged is ignored", () => {
    // Without the row-existence guard the slug's leaf `widget` is learned for a
    // SECOND repo key, the name goes AMBIGUOUS, and the gate that names it
    // resolves to nothing — a lost gate bought by a configuration line about a
    // repository the session never touched.
    const w = (sec: number, pr: number) => merged(sec, pr, { repo: WIDGET, project: WIDGET });
    const l = ledger({
      ...campaign,
      merges: [w(0, 21), w(60, 22)],
      repoUrls: { "/src/elsewhere": "acme/widget" },
      gates: [
        ev("gate-closing", 9000, {
          project: WIDGET,
          repo: WIDGET,
          quote:
            "Closing gate: widget #21 reviewed by code-reviewer; " +
            "widget #22 reviewed by code-reviewer.",
        }),
      ],
    });
    expect(l.merges.map((x) => x.gatedBy)).toEqual(["closing-enumerated", "closing-enumerated"]);
  });

  test("one number under TWO repositories is two references, not one", () => {
    // `collapseAdjacentRefs` folds the clickable-link rule's name-and-URL pair —
    // `claude-usage #208 (https://…/claude-usage/pull/208)` is one reference
    // said twice. Its COMPATIBILITY test is what keeps it from folding two
    // repositories' same number, which the round-10 window states for real:
    // muninn #208 and claude-usage #208 landed in one session.
    //
    // BOTH REFERENCES CARRY THEIR REPO, because that is the half the
    // compatibility test compares — a bare `#208` carries none, reads as
    // compatible with anything, and folds by design. Collapsed, the line names
    // ONE merge, falls below the two-named-merges threshold, and BOTH merges
    // lose the gate their own line states.
    const MUNINN = "RuneLind/muninn";
    const USAGE = "RuneLind/claude-usage";
    const l = ledger({
      ...campaign,
      merges: [
        merged(0, 208, { repo: MUNINN, project: "/src/work" }),
        merged(60, 208, { repo: USAGE, project: "/src/work" }),
      ],
      gates: [
        ev("gate-closing", 9000, {
          project: "/src/work",
          repo: "/src/work",
          quote:
            "Closing gate: https://github.com/RuneLind/muninn/pull/208 reviewed by code-reviewer, " +
            "https://github.com/RuneLind/claude-usage/pull/208 reviewed by code-reviewer.",
        }),
      ],
    });
    const by = (repo: string) => l.merges.find((x) => x.repo === repo)!;
    expect(by(MUNINN).gatedBy).toBe("closing-enumerated");
    expect(by(USAGE).gatedBy).toBe("closing-enumerated");
  });

  test("`PR` in a verify scope is not a repository name", () => {
    // The mandate's own `verify pass (PR #16, fix round 2)` puts that word
    // exactly where a repo token sits, so reading it as one keeps `PR #16` and
    // `#16` apart and splits one round into two.
    expect(normalizeVerifyScope("PR #16")).toBe("#16");
    expect(normalizeVerifyScope("#16")).toBe("#16");
    // ...and a real repo name is still carried.
    expect(normalizeVerifyScope("muninn #470")).toBe("muninn#470");
  });
});

/**
 * FIX ROUND 2 — THE MERGE SUBJECT OF A MERGE INSIDE A COMPOUND (latent defect).
 *
 * `MERGE_VERB_AT_CMD_RE` grew `then`/`do`/`else`/`{` in round 1, so the ledger's
 * own confirm side now finds a merge verb inside an `if`, a loop and a group.
 * The scan that reads its `--subject` then aborted on every one of them: the
 * token in value position carries the `;` that closes the compound, and the
 * stage test ran before the value was consumed.
 */
describe("fix round 2 — the subject of a merge inside a compound", () => {
  const SUBJ = 'gh pr merge 551 --squash --subject "K (#551)"';

  test("the widened anchor finds a merge verb after then/do/else and `{`", () => {
    // Reverting the anchor to the old class makes all four null: the old one
    // required the verb to sit at a line start or immediately after `;` `&&`
    // `||` `|` `(` `` ` ``, and a keyword or a brace intervenes in each.
    expect(mergeSubjectArg(`if [ -n "$x" ]; then ${SUBJ}; fi`)).toBe("K (#551)");
    expect(mergeSubjectArg(`for r in a b; do ${SUBJ}; done`)).toBe("K (#551)");
    expect(mergeSubjectArg(`if false; then :; else ${SUBJ}; fi`)).toBe("K (#551)");
    expect(mergeSubjectArg(`{ ${SUBJ}; }`)).toBe("K (#551)");
  });

  test("...and the plain, uncompounded merge is unmoved", () => {
    expect(mergeSubjectArg(SUBJ)).toBe("K (#551)");
    expect(mergeSubjectArg(`cd /repo && ${SUBJ} --delete-branch`)).toBe("K (#551)");
  });

  test("a BARE token in value position is still bounded by the stage", () => {
    // The swap is scoped to a token that OPENS with a quote. `--subject` with a
    // stage break for its value has no value, and inventing `;` as the subject
    // would number the merge off punctuation.
    expect(mergeSubjectArg("gh pr merge 551 --squash --subject ; echo done")).toBeNull();
  });

  test("...and a later stage's --subject is still not this merge's", () => {
    expect(
      mergeSubjectArg('gh pr merge 551 --squash && echo --subject "Fake (#42)"'),
    ).toBeNull();
  });
});

/**
 * FIX ROUND 3 — THE `=` SPELLING AND THE SINGLE QUOTE REACH THE SAME SHORTCUT
 * (findings F3 and F7).
 *
 * Round 2 read a quoted value before the stage test, which is what lets
 * `--subject "K (#551)";` survive the `;` that closes a compound. It asked the
 * question of the token in VALUE position only, so `--subject="K (#551)";` —
 * where flag and value are one token — kept reading NULL, and the single-quote
 * half of the shape it did fix was asserted nowhere at all.
 */
describe("fix round 3 — every subject spelling inside a compound", () => {
  const V = ["gh", "pr", "merge"].join(" ");
  /** The four spellings, each carrying the compound's own terminator. */
  const spellings = [
    `${V} 551 --squash --subject "K (#551)"`,
    `${V} 551 --squash --subject 'K (#551)'`,
    `${V} 551 --squash --subject="K (#551)"`,
    `${V} 551 --squash --subject='K (#551)'`,
  ];

  test("all four read the subject inside an `if`/`then`", () => {
    for (const m of spellings) {
      expect(mergeSubjectArg(`if [ -n "$x" ]; then ${m}; fi`)).toBe("K (#551)");
    }
  });

  test("...and inside a brace group", () => {
    for (const m of spellings) expect(mergeSubjectArg(`{ ${m}; }`)).toBe("K (#551)");
  });

  test("...and uncompounded, where the `=` spellings always worked", () => {
    for (const m of spellings) expect(mergeSubjectArg(m)).toBe("K (#551)");
  });

  test("a BARE `=` value is still read, and a stage break is still a stage break", () => {
    // The shortcut is scoped to a value that OPENS with a quote; an unquoted
    // one goes on taking the stage test first, so a `;` glued to it ends the
    // scan rather than becoming a subject.
    expect(mergeSubjectArg(`${V} 551 --squash --subject=Plain`)).toBe("Plain");
    expect(mergeSubjectArg(`${V} 551 --squash --subject=Plain; echo done`)).toBeNull();
  });
});

/**
 * v15 FIX ROUND 1 — the serve refresh's log and `merge_confirm`'s first-seen
 * time. The tick fires every few minutes, so a log line and a `confirmed_at`
 * that restated every existing row every ten minutes said nothing new.
 */
describe("merge_confirm writes only what changed (v15 fix round 1)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-usage-fr1-"));
    mkdirSync(join(dir, ".git"), { recursive: true });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("an identical row keeps its first confirmation time; a changed one is rewritten", () => {
    const store = new SqliteStore(join(dir, "c.db"), { host: "h" });
    try {
      const row = { project: "/repo", prNumber: 42, sha: "abc", subject: "s (#42)", confirmedAt: at(0) };
      expect(store.upsertMergeConfirm(row)).toBe(true);
      expect(store.upsertMergeConfirm({ ...row, confirmedAt: at(600) })).toBe(false);
      expect(store.db.query("SELECT confirmed_at AS t FROM merge_confirm").all()).toEqual([{ t: at(0) }]);
      expect(store.upsertMergeConfirm({ ...row, sha: "def", confirmedAt: at(1200) })).toBe(true);
      expect(store.db.query("SELECT sha, confirmed_at AS t FROM merge_confirm").all()).toEqual([
        { sha: "def", t: at(1200) },
      ]);
    } finally {
      store.close();
    }
  });

  test("a run that fails as a whole says so", async () => {
    const logs: string[] = [];
    await refreshFromServe(new MergeConfirmRefresher(0), {
      store: { upsertMergeConfirm: () => true, pipelineRepoKeys: () => [dir] },
      repoPaths: undefined,
      // An `out` that is not a string fails outside any per-repo guard.
      runGit: async () => ({ ok: true, out: undefined as unknown as string }),
      log: (l) => logs.push(l),
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toStartWith("[merge-confirm] refresh failed: ");
  });

  test("the repo list is asked through the configured aliases", async () => {
    const seen: (ReadonlyMap<string, string> | undefined)[] = [];
    await refreshFromServe(new MergeConfirmRefresher(0), {
      store: {
        upsertMergeConfirm: () => true,
        pipelineRepoKeys: (_since: string, aliases?: ReadonlyMap<string, string>) => {
          seen.push(aliases);
          return [];
        },
      },
      repoPaths: { "acme/widget": dir },
      log: () => {},
    });
    expect(seen[0]?.get("acme/widget")).toBe(dir);
  });
});

/**
 * ...and the pending-merge SEED, both sinks: only this session's merge
 * commands, and only those with no `merge-ok` yet.
 */
describe("the pending-merge seed (v15 fix round 1)", () => {
  const ev = (over: Partial<PipelineEvent>): PipelineEvent => ({
    host: "h",
    sessionId: "s1",
    uuid: `u-${over.kind}-${over.toolUseId}-${over.sessionId ?? "s1"}`,
    timestamp: at(0),
    project: "/repo",
    kind: "merge-cmd",
    seq: 0,
    toolUseId: "tu1",
    prNumber: 1,
    repo: "/repo",
    quote: "q",
    markersVersion: PIPELINE_MARKERS_VERSION,
    ...over,
  });
  const rows = [
    ev({ toolUseId: "tu1", prNumber: 1 }),
    ev({ toolUseId: "tu2", prNumber: 2 }),
    ev({ kind: "merge-ok", toolUseId: "tu2", prNumber: 2 }),
    ev({ sessionId: "s2", toolUseId: "tu3", prNumber: 3 }),
    // A non-null flags row both sinks must hand the seed (#255 fix round 2, mutant M7).
    ev({ kind: "verb-flags", toolUseId: "tu1", prNumber: 1, quote: "api enqueue" }),
  ];

  test("in SQLite", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-seed-"));
    const store = new SqliteStore(join(dir, "s.db"), { host: "h" });
    try {
      for (const r of rows) store.upsertPipelineEvent(r);
      expect(store.pendingMergeCommands("s1")).toEqual([
        { toolUseId: "tu1", prNumber: 1, repo: "/repo", quote: "q", bgQuote: null, flags: "api enqueue", markersVersion: PIPELINE_MARKERS_VERSION },
      ]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("in memory", () => {
    // The in-memory sink is private to the scanner; reached as the scanner does.
    const scanner = new UsageScanner({ isProjectRoot: () => false });
    const sink = (scanner as unknown as { pipelineEventStore: PipelineEventStore }).pipelineEventStore;
    for (const r of rows) sink.upsertPipelineEvent(r);
    expect(sink.pendingMergeCommands!("s1")).toEqual([
      { toolUseId: "tu1", prNumber: 1, repo: "/repo", quote: "q", bgQuote: null, flags: "api enqueue", markersVersion: PIPELINE_MARKERS_VERSION },
    ]);
  });
});

/**
 * THE REVIEW JOIN, LEDGER HALF (markers v16, round-11 R11-2): a launch goes to
 * the merge of the PR it NAMES, in its own session or — the handoff shape — in
 * a later one; the clock is the fallback only for a launch that names none.
 */
describe("v16: reviews keyed by the PR they name", () => {
  const MUNINN = "/Users/rune/source/private/muninn";
  const MIMIR = "/Users/rune/source/private/mimir";
  const NETGATE = "/Users/rune/source/private/netgate-monitoring";
  const review = (over: Partial<LedgerReview> = {}): LedgerReview => ({
    toolUseId: `tu_r${++seq}`,
    sessionId: "s1",
    timestamp: at(0),
    prNumber: null,
    repo: null,
    project: MUNINN,
    agentId: `ag${seq}`,
    findingsCount: 2,
    empirical: true,
    verdictQuote: "Verdict: 2 findings",
    hasVerdict: true,
    ...over,
  });
  const onRepo = (repo: string) => ({ repo, project: repo });
  const by = (l: ReturnType<typeof ledger>, pr: number) => l.merges.find((m) => m.prNumber === pr)!;

  test("overlapping reviews in one session land on the PR each names (a3239870)", () => {
    // #591's launch at 13:05, #592's at 14:01; the merges run 588 → 591 → 592.
    // v13 read the URL as no PR and gave each launch the next merge in time.
    const l = ledger({
      merges: [merged(0, 585, onRepo(MUNINN)), merged(120, 591, onRepo(MUNINN)), merged(1100, 588, onRepo(MUNINN)), merged(1160, 592, onRepo(MUNINN))],
      reviews: [
        review({ timestamp: at(-2700), prNumber: 591, repo: "RuneLind/muninn" }),
        review({ timestamp: at(660), prNumber: 592, repo: "RuneLind/muninn" }),
      ],
      repoAliases: repoAliasMap({ "RuneLind/muninn": MUNINN }),
    });
    expect([585, 591, 588, 592].map((pr) => by(l, pr).reviewed)).toEqual([false, true, false, true]);
  });

  test("a review in one session reaches its merge in a later one (netgate-monitoring #8)", () => {
    // Launched from a mimir-cwd session naming the PR by URL; merged 42 min
    // later from the next session. No `repoPaths` entry names netgate.
    const l = ledger({
      merges: [merged(0, 8, { sessionId: "s-merge", repo: NETGATE, project: MIMIR })],
      reviews: [
        review({ sessionId: "s-review", timestamp: at(-2500), prNumber: 8, repo: "RuneLind/netgate-monitoring", project: MIMIR }),
      ],
    });
    expect(l.merges[0]!.reviewed).toBe(true);
    expect(l.merges[0]!.review.empirical).toBe(true);
  });

  test("...and with no repo named, the launching session's project is the repo", () => {
    const l = ledger({
      merges: [merged(0, 3508, { sessionId: "s-ui", repo: "/acme/meadow-api", project: "/acme/meadow-api" })],
      reviews: [review({ sessionId: "s-rev", timestamp: at(-2 * 86_400), prNumber: 3508, project: "/acme/meadow-api" })],
    });
    expect(l.merges[0]!.reviewed).toBe(true);
  });

  test("a launch naming PR N never reaches a different PR, another repo, a later day or an earlier merge", () => {
    const base = { sessionId: "s-merge", ...onRepo(NETGATE) };
    const cases: [string, Partial<LedgerReview>][] = [
      ["another PR", { prNumber: 9, repo: "RuneLind/netgate-monitoring" }],
      ["another repo", { prNumber: 8, repo: "RuneLind/huginn" }],
      ["another repo by project", { prNumber: 8, project: MUNINN }],
      ["past the reach", { prNumber: 8, repo: "RuneLind/netgate-monitoring", timestamp: at(-15 * 86_400) }],
      ["after the merge", { prNumber: 8, repo: "RuneLind/netgate-monitoring", timestamp: at(60) }],
    ];
    for (const [name, over] of cases) {
      const l = ledger({
        merges: [merged(0, 8, base), merged(30, 9, { ...base, sessionId: "s-other" })],
        reviews: [review({ sessionId: "s-review", timestamp: at(-600), ...over })],
      });
      const reviewedPrs = l.merges.filter((m) => m.reviewed).map((m) => m.prNumber);
      expect([name, reviewedPrs]).toEqual([name, name === "another PR" ? [9] : []]);
    }
  });

  test("in one session, a named repo picks between two repos' PR #5", () => {
    const HUGINN = "/Users/rune/source/private/huginn";
    const aliases = repoAliasMap({ "RuneLind/muninn": MUNINN, "RuneLind/huginn": HUGINN });
    const named = ledger({
      merges: [merged(0, 5, onRepo(HUGINN)), merged(30, 5, onRepo(MUNINN))],
      repoAliases: aliases,
      // Nearer to muninn's merge in time; the URL names huginn's.
      reviews: [review({ timestamp: at(-600), prNumber: 5, repo: "RuneLind/huginn" })],
    });
    expect(named.merges.filter((m) => m.reviewed).map((m) => m.repo)).toEqual([HUGINN]);
  });

  test("the mis-keyed row: a resolved repo with no row of its own in reach reaches the session's same-numbered row", () => {
    // claude-usage #209, merged from `cd …/claude-usage-wt-r10` and keyed muninn
    // (R10-4). The URL names claude-usage, which has rows elsewhere, so it
    // RESOLVES — and no claude-usage #209 row exists within reach.
    const CU = "/Users/rune/source/private/claude-usage";
    const aliases = repoAliasMap({ "RuneLind/muninn": MUNINN, "RuneLind/claude-usage": CU });
    const build = (extra: LedgerEvent[] = []) =>
      ledger({
        merges: [
          merged(0, 209, { ...onRepo(MUNINN), quote: "cd /Users/rune/source/private/claude-usage-wt-r10 && gh pr merge 209" }),
          merged(-9000, 7, { ...onRepo(CU), sessionId: "s-cu" }),
          ...extra,
        ],
        repoAliases: aliases,
        reviews: [review({ timestamp: at(-600), prNumber: 209, repo: "RuneLind/claude-usage" })],
      });
    expect(build().merges.find((m) => m.prNumber === 209)!.reviewed).toBe(true);
    // ...and a claude-usage #209 row anywhere in reach takes it instead.
    const real = build([merged(3600, 209, { ...onRepo(CU), sessionId: "s-cu2" })]);
    expect(real.merges.filter((m) => m.reviewed).map((m) => m.sessionId)).toEqual(["s-cu2"]);
  });

  test("a slug nothing resolves reaches nothing — not even the session's own #5", () => {
    const aliases = repoAliasMap({ "RuneLind/muninn": MUNINN });
    for (const repo of ["anthropics/claude-code", "RuneLind/gadget", "someone/muninn"]) {
      const l = ledger({
        merges: [merged(0, 5, onRepo(MUNINN))],
        repoAliases: aliases,
        reviews: [review({ timestamp: at(-600), prNumber: 5, repo })],
      });
      expect([repo, l.merges[0]!.reviewed]).toEqual([repo, false]);
    }
  });

  test("a launch naming huginn #5 in a session that merged muninn #5 reaches huginn's later merge elsewhere", () => {
    const HUGINN = "/Users/rune/source/private/huginn";
    const aliases = repoAliasMap({ "RuneLind/muninn": MUNINN, "RuneLind/huginn": HUGINN });
    for (const repo of ["RuneLind/huginn", "huginn"]) {
      const l = ledger({
        merges: [merged(0, 5, onRepo(MUNINN)), merged(7200, 5, { ...onRepo(HUGINN), sessionId: "s-h" })],
        repoAliases: aliases,
        reviews: [review({ timestamp: at(-600), prNumber: 5, repo })],
      });
      expect([repo, l.merges.filter((m) => m.reviewed).map((m) => m.repo)]).toEqual([repo, [HUGINN]]);
    }
  });

  test("a bare word that resolves to nothing is no repo: the launching session's project", () => {
    for (const word of ["Code-review", "then", "round"]) {
      const l = ledger({
        merges: [merged(0, 5, onRepo(MUNINN)), merged(30, 6, onRepo(MUNINN))],
        reviews: [review({ timestamp: at(-600), prNumber: 5, repo: word })],
      });
      expect([word, l.merges.filter((m) => m.reviewed).map((m) => m.prNumber)]).toEqual([word, [5]]);
    }
  });

  test("an earlier landed row beats a later failed attempt (a re-run of a merged PR)", () => {
    const reviews = [review({ sessionId: "s-rev", timestamp: at(-600), prNumber: 8, repo: "RuneLind/netgate-monitoring", project: MIMIR })];
    const landed = merged(0, 8, { sessionId: "s-a", ...onRepo(NETGATE) });
    const rerun = merged(3600, 8, { sessionId: "s-b", ...onRepo(NETGATE), mergeOk: 0 });
    for (const merges of [[landed, rerun], [rerun, landed]]) {
      const l = ledger({ merges, reviews });
      expect(l.merges.filter((m) => m.reviewed).map((m) => m.sessionId)).toEqual(["s-a"]);
    }
  });

  test("the landed row wins over a failed attempt, in any session and any input order; with none landed, the last attempt", () => {
    const reviews = [review({ sessionId: "s-rev", timestamp: at(-600), prNumber: 8, repo: "RuneLind/netgate-monitoring", project: MIMIR })];
    const failed = merged(0, 8, { sessionId: "s-a", ...onRepo(NETGATE), mergeOk: 0 });
    const landed = merged(3600, 8, { sessionId: "s-b", ...onRepo(NETGATE) });
    for (const merges of [[failed, landed], [landed, failed]]) {
      const l = ledger({ merges, reviews });
      expect(l.merges.filter((m) => m.reviewed).map((m) => m.sessionId)).toEqual(["s-b"]);
    }
    const retry = merged(3600, 8, { sessionId: "s-b", ...onRepo(NETGATE), mergeOk: 0 });
    for (const merges of [[failed, retry], [retry, failed]]) {
      const l = ledger({ merges, reviews });
      expect(l.merges.filter((m) => m.reviewed).map((m) => m.sessionId)).toEqual(["s-b"]);
    }
  });

  test("a launch reaches only FORWARD, in its own session too", () => {
    const l = ledger({
      merges: [merged(0, 5, onRepo(MUNINN))],
      reviews: [review({ timestamp: at(60), prNumber: 5, repo: "muninn" })],
    });
    expect(l.merges[0]!.reviewed).toBe(false);
  });

  test("one launch naming two PRs as a list credits both; else only the target (fix round 2)", () => {
    const HUGINN = "/Users/rune/source/private/huginn";
    const aliases = repoAliasMap({ "RuneLind/muninn": MUNINN, "RuneLind/huginn": HUGINN });
    const merges = [merged(0, 130, onRepo(HUGINN)), merged(30, 591, onRepo(MUNINN)), merged(60, 217, onRepo(MUNINN))];
    const launch = (refs: [number, string | null][]) =>
      refs.map(([pr, repo], k) => review({ toolUseId: "tu_multi", agentId: "ag_multi", seq: 1 + k * 10_000, timestamp: at(-600), prNumber: pr, repo }));
    // "huginn #130 and muninn #591": the second ref is joined (`+`).
    const both = ledger({ merges, repoAliases: aliases, reviews: launch([[130, "huginn"], [591, "+muninn"]]) });
    expect(both.merges.filter((m) => m.reviewed).map((m) => m.prNumber).sort()).toEqual([130, 591]);
    // "Follow-up to #217 … round #3 of muninn #591": `to` and `round` resolve
    // to nothing, so only muninn #591 counts.
    const resolved = ledger({ merges, repoAliases: aliases, reviews: launch([[217, "to"], [591, "muninn"]]) });
    expect(resolved.merges.filter((m) => m.reviewed).map((m) => m.prNumber)).toEqual([591]);
    // A ref the brief MARKS as a PR qualifies whatever its word: "Review PR
    // #217 … the sender PR muninn #591" is the target #217 and a context ref.
    const marked = ledger({ merges, repoAliases: aliases, reviews: launch([[217, "Review PR"], [591, "muninn"]]) });
    expect(marked.merges.filter((m) => m.reviewed).map((m) => m.prNumber)).toEqual([217]);
    // No word resolves: the LEFTMOST ref, whatever order the events arrive in.
    const leftmost = ledger({ merges, repoAliases: aliases, reviews: launch([[217, null], [591, "Review"]]).reverse() });
    expect(leftmost.merges.filter((m) => m.reviewed).map((m) => m.prNumber)).toEqual([217]);
  });

  test("a named PR the session did not merge still does not fall back to the clock", () => {
    const l = ledger({
      merges: [merged(0, 52, onRepo(MUNINN))],
      reviews: [review({ timestamp: at(-300), prNumber: 51, repo: "RuneLind/muninn" })],
    });
    expect(l.merges[0]!.reviewed).toBe(false);
  });
});

describe("v16 fix round 2: a launch reaches the merge from where it LANDED", () => {
  const MUNINN = "/Users/rune/source/private/muninn";
  const onRepo = { repo: MUNINN, project: MUNINN };
  const aliases = repoAliasMap({ "RuneLind/muninn": MUNINN });
  const launch = (sec: number, sessionId = "s1"): LedgerReview => ({
    toolUseId: `tu_l${sec}`,
    sessionId,
    timestamp: at(sec),
    seq: 1,
    prNumber: 3475,
    repo: "muninn",
    project: MUNINN,
    agentId: `ag_l${sec}`,
    findingsCount: 2,
    empirical: true,
    verdictQuote: "Verdict: 2 findings",
    hasVerdict: true,
  });
  const reviewed = (merges: LedgerEvent[], reviews: LedgerReview[]) =>
    ledger({ merges, reviews, repoAliases: aliases }).merges.map((m) => [m.prNumber, m.reviewed]);

  test("composed, reviewed, composed again: the review is before the row's last composition", () => {
    // meadow-api #3475: compositions 08:09 → 08:43:40 → 09:28 → 09:48, the
    // round-5 verify launched 08:43:26. The row's time is its FIRST event.
    const merges = [
      ev("squash-composed", 0, { prNumber: 3475, ...onRepo }),
      ev("squash-composed", 1200, { prNumber: 3475, ...onRepo }),
    ];
    expect(reviewed(merges, [launch(600)])).toEqual([[3475, true]]);
  });

  test("a failed merge, a review, then a retry that git confirms landed", () => {
    // Neither command's result reached the transcript; `git log` confirms the
    // PR. The row is the first attempt's, and the retry is its landing.
    const merges = [
      ev("merge-cmd", 0, { prNumber: 3475, mergeOk: 0, toolUseId: "tu_m1", ...onRepo }),
      ev("merge-cmd", 1200, { prNumber: 3475, mergeOk: 0, toolUseId: "tu_m2", ...onRepo }),
    ];
    const confirms = [{ project: MUNINN, prNumber: 3475, sha: "abc", subject: "x (#3475)", confirmedAt: at(1300) }];
    const l = ledger({ merges, reviews: [launch(600)], repoAliases: aliases, confirms });
    expect(l.merges.map((m) => [m.prNumber, m.state, m.reviewed])).toEqual([[3475, "merged", true]]);
  });

  // PINS: a launch after the landing still reaches nothing, and the earliest
  // landing is the one that counts when a row landed twice.
  test("pin: a launch after the landed merge reaches nothing, whatever is composed later", () => {
    const merges = [
      ev("squash-composed", 0, { prNumber: 3475, ...onRepo }),
      ev("merge-cmd", 600, { prNumber: 3475, mergeOk: 1, toolUseId: "tu_m", ...onRepo }),
      ev("squash-composed", 1500, { prNumber: 3475, ...onRepo }),
    ];
    expect(reviewed(merges, [launch(900)])).toEqual([[3475, false]]);
  });
});

describe("v16 fix round 2: a launch reviews its target list, not the PRs it mentions", () => {
  const MUNINN = "/Users/rune/source/private/muninn";
  const HUGINN = "/Users/rune/source/private/huginn";
  const CONSOLE = "/Users/rune/source/acme/meadow-console";
  const E2E = "/Users/rune/source/acme/meadow-e2e-tests";
  const aliases = repoAliasMap({
    "RuneLind/muninn": MUNINN,
    "RuneLind/huginn": HUGINN,
    "example-org/meadow-console": CONSOLE,
    "example-org/meadow-e2e-tests": E2E,
  });
  /** The launch events the extractor stores for `prompt`, as the store reads them back. */
  const launched = (prompt: string, project: string): LedgerReview[] =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "u-l",
        sessionId: "s-rev",
        timestamp: at(-600),
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-l", name: "Agent", input: { subagent_type: "opus-finder", prompt } }],
        },
      },
      { sourceFile: "main", isProjectRoot: () => false, fallbackProject: project, host: "h" },
      newPipelineScanState(),
    )
      .filter((e) => e.kind === "review-launch")
      .map((e) => ({
        toolUseId: e.toolUseId,
        sessionId: e.sessionId,
        timestamp: e.timestamp,
        seq: e.seq,
        prNumber: e.prNumber,
        repo: e.repo,
        project,
        agentId: "ag-l",
        findingsCount: 1,
        empirical: true,
        verdictQuote: "Verdict: 1 finding",
        hasVerdict: true,
      }));
  const credited = (prompt: string, project: string, merges: LedgerEvent[]) =>
    ledger({ merges, reviews: launched(prompt, project), repoAliases: aliases })
      .merges.filter((m) => m.reviewed)
      .map((m) => m.prNumber)
      .sort((a, b) => a! - b!);

  test.each<[string, string, string, number[]]>([
    [
      "meadow-console #243's brief names the e2e PR that writes it",
      "Adversarial verify of the UNREVIEWED delta on meadow-console PR #243, branch `x`. " +
        "meadow-e2e-tests #326 (which writes it) is still open.",
      CONSOLE,
      [243],
    ],
    [
      "muninn #514's brief says what is running on huginn",
      "Repo /Users/rune/source/private/muninn, PR #514 (`gh pr view 514`). Huginn is live " +
        "(huginn PR #125 code is what is RUNNING there — do NOT restart it).",
      MUNINN,
      [514],
    ],
    [
      "a URL the target depends on",
      "Review https://github.com/RuneLind/muninn/pull/600 — it depends on https://github.com/RuneLind/huginn/pull/131.",
      MUNINN,
      [600],
    ],
    [
      "an unresolvable slug falls through to the next form",
      // ...past a bare ref that is not the target either: `step #2` is no PR.
      "Context: see anthropics/claude-code#1234 upstream (its step #2 fails); review muninn #5.",
      MUNINN,
      [5],
    ],
  ])("%s", (_name, prompt, project, want) => {
    const merges = [
      merged(0, 243, { repo: CONSOLE, project: CONSOLE, sessionId: "s-a" }),
      merged(0, 326, { repo: E2E, project: E2E, sessionId: "s-b" }),
      merged(0, 514, { repo: MUNINN, project: MUNINN, sessionId: "s-c" }),
      merged(0, 125, { repo: HUGINN, project: HUGINN, sessionId: "s-d" }),
      merged(0, 600, { repo: MUNINN, project: MUNINN, sessionId: "s-e" }),
      merged(0, 131, { repo: HUGINN, project: HUGINN, sessionId: "s-f" }),
      merged(0, 5, { repo: MUNINN, project: MUNINN, sessionId: "s-g" }),
    ];
    expect(credited(prompt, project, merges)).toEqual(want);
  });

  test("a ref later on the target's own list item is context", () => {
    const merges = [3, 5].map((pr) => merged(0, pr, { repo: MUNINN, project: MUNINN, sessionId: `s-${pr}` }));
    expect(credited("Targets:\n- Review muninn #5 (it reverts muninn #3)", MUNINN, merges)).toEqual([5]);
  });

  test("a context list after the target credits the target only", () => {
    const merges = [3, 4, 5].map((pr) => merged(0, pr, { repo: MUNINN, project: MUNINN, sessionId: `s-${pr}` }));
    expect(credited("Review muninn #5.\nContext:\n- muninn #3 added the cache\n- muninn #4 added the flag", MUNINN, merges)).toEqual([5]);
  });

  // PIN (green at 490d537): a list of bare numbers with no repo word credits
  // its first number only — yggdrasil's "follow-up ranks 7-12" are no PRs.
  test("pin: a list of bare numbers credits the first alone", () => {
    const merges = [7, 8].map((pr) => merged(0, pr, { repo: MUNINN, project: MUNINN, sessionId: `s-${pr}` }));
    expect(credited("The diff fixes ranks 7-12:\n- #7 src/a.ts: depth\n- #8 src/b.ts: parser", MUNINN, merges)).toEqual([7]);
  });

  // PIN (green at 490d537): a markdown list of the PRs under review credits
  // each (huginn #104 + muninn #378, huginn-jarvis #8 + huginn #96).
  test("pin: a list whose items each lead with a PR credits every item", () => {
    const merges = [merged(0, 104, { repo: HUGINN, project: HUGINN, sessionId: "s-a" }), merged(0, 378, { repo: MUNINN, project: MUNINN, sessionId: "s-b" })];
    const brief = "Two related PRs:\n- huginn #104, branch `x-include-scores`, repo /r/huginn\n- muninn #378, branch `x-score-ordered`";
    expect(credited(brief, MUNINN, merges)).toEqual([104, 378]);
  });

  // PINS (green at 490d537): the URL outranks a slug of prior art, and a
  // direct list credits every PR in it.
  test("pin: a URL target, with a slug as prior art, credits the URL only", () => {
    const merges = [merged(0, 591, { repo: MUNINN, project: MUNINN, sessionId: "s-a" }), merged(0, 130, { repo: HUGINN, project: HUGINN, sessionId: "s-b" })];
    expect(credited("Review https://github.com/RuneLind/muninn/pull/591 (prior art RuneLind/huginn#130)", MUNINN, merges)).toEqual([591]);
  });

});

/**
 * THE CLOSING GATE ON THE LAST MERGE COMMAND (markers v16). The ruled shape
 * appends it after the campaign gate on the campaign's last `# gate:` line.
 */
describe("v16: a closing gate on the last merge command enumerates the slate", () => {
  const MUNINN = "/Users/rune/source/private/muninn";
  const line = (ref: (pr: number) => string) =>
    "# gate: campaign gate PR 3/3: reviewed by 3 opus-finders incl. empirical; split check: 3 PRs / ~4h — " +
    `continuing because it is the last PR; closing gate: PR 1/3 — ${ref(601)} — reviewed by code-reviewer incl. empirical; ` +
    `PR 2/3 — ${ref(602)} — reviewed by 3 opus-finders incl. empirical; PR 3/3 — ${ref(603)} — reviewed by 3 opus-finders incl. empirical`;
  const build = (quote: string, lastLanded = 1) =>
    ledger({
      campaignSessions: new Set(["s1"]),
      repoAliases: repoAliasMap({ "RuneLind/muninn": MUNINN }),
      merges: [601, 602, 603].map((pr, i) =>
        merged(i * 3600, pr, { toolUseId: `tu-${pr}`, repo: MUNINN, project: MUNINN, mergeOk: pr === 603 ? lastLanded : 1 }),
      ),
      gates: [
        ev("gate-campaign", 7200, { toolUseId: "tu-603", quote, prNumber: 3, repo: MUNINN, project: MUNINN }),
        ev("gate-closing", 7200, { toolUseId: "tu-603", quote, repo: MUNINN, project: MUNINN }),
      ],
    });
  const by = (l: ReturnType<typeof ledger>, pr: number) => l.merges.find((m) => m.prNumber === pr)!;

  for (const [form, ref] of [
    ["bare", (pr: number) => `muninn #${pr}`],
    ["URL", (pr: number) => `https://github.com/RuneLind/muninn/pull/${pr}`],
  ] as const) {
    test(`${form} form: the campaign's closing gate is stated and every PR is covered`, () => {
      const l = build(line(ref));
      expect(l.campaigns[0]!.closingGate).toBe(true);
      expect(by(l, 603).gatedBy).toBe("gate");
      expect(by(l, 601).gatedBy).toBe("closing-enumerated");
      expect(by(l, 602).gatedBy).toBe("closing-enumerated");
      expect(by(l, 601).gateChannel).toBe("command");
    });
  }

  test("a closing gate on an EARLIER merge's command does not reach the merges after it", () => {
    const quote = line((pr) => `muninn #${pr}`);
    const l = ledger({
      campaignSessions: new Set(["s1"]),
      repoAliases: repoAliasMap({ "RuneLind/muninn": MUNINN }),
      merges: [601, 602, 603].map((pr, i) => merged(i * 3600, pr, { toolUseId: `tu-${pr}`, repo: MUNINN, project: MUNINN })),
      gates: [ev("gate-closing", 0, { toolUseId: "tu-601", quote, repo: MUNINN, project: MUNINN })],
    });
    expect(by(l, 602).gatedBy).toBeNull();
    expect(by(l, 603).gatedBy).toBeNull();
  });

  test("a last command that did not land reaches none of the earlier merges", () => {
    const l = build(line((pr) => `muninn #${pr}`), 0);
    expect(by(l, 601).gatedBy).toBeNull();
    expect(by(l, 602).gatedBy).toBeNull();
  });
});

describe("v16 fix round 2: pins for rules the round-1 verify found unguarded", () => {
  const MUNINN = "/Users/rune/source/private/muninn";
  // PIN (green at 490d537): one launch whose two refs reach one row counts once.
  test("pin: a launch naming one PR twice is one verdict on its row", () => {
    const base = {
      toolUseId: "tu_twice",
      sessionId: "s1",
      timestamp: at(-600),
      project: MUNINN,
      agentId: "ag_twice",
      findingsCount: 2,
      empirical: true,
      verdictQuote: "Verdict: 2 findings",
      hasVerdict: true,
    };
    const l = ledger({
      merges: [merged(0, 5, { repo: MUNINN, project: MUNINN })],
      repoAliases: repoAliasMap({ "RuneLind/muninn": MUNINN }),
      reviews: [
        { ...base, seq: 1, prNumber: 5, repo: "muninn" },
        { ...base, seq: 10_001, prNumber: 5, repo: "+PR" },
      ],
    });
    expect([l.merges[0]!.review.verdicts, l.merges[0]!.review.findings]).toEqual([1, 2]);
  });
});

/**
 * REVIEW-4 PR 6 — a merge keyed on a directory that is not a repository is
 * confirmed by its SUBJECT in the repo git holds it in, and never moved there.
 * PR #227 re-keyed such rows instead; the regressions below are its reviewers'
 * probes, each of which that re-key broke.
 */
describe("review-4 PR 6: the subject fallback confirms a non-repo key without moving it", () => {
  const AKSJE = "/Users/rune/source/private/aksje-trader";
  // Was `aksje-trader-burnin`, which folds onto aksje-trader since round 15
  // (ruling E6): a key with no known prefix keeps the fallback under test.
  const BURNIN = "/Users/rune/source/private/trader-burnin";
  const HUGINN = "/Users/rune/source/private/huginn";
  const SUBJECT = "feat(burn-in): weekly execution canary + Stage-1 progress tracker (#92)";
  const confirm = (project: string, prNumber: number, subject: string): LedgerConfirm => ({
    project,
    prNumber,
    sha: `sha-${project.slice(project.lastIndexOf("/") + 1)}-${prNumber}`,
    subject,
    confirmedAt: at(0),
  });
  // The corpus row, session 2c962367: the session worked in aksje-trader and
  // `cd`-ed into the burn-in worktree to merge; its `merge-ok` was lost.
  const cmd = (pr: number, repo: string, subject: string | null, over: Partial<LedgerEvent> = {}) =>
    ev("merge-cmd", 0, {
      prNumber: pr,
      repo,
      project: AKSJE,
      quote: `cd ${repo} && gh pr merge ${pr} --squash${subject ? ` --subject "${subject}"` : ""}`,
      ...over,
    });

  test("a unique (PR, subject) confirmation in another repo confirms the row, which keeps its key", () => {
    const l = ledger({
      merges: [cmd(92, BURNIN, SUBJECT)],
      // huginn #92 shares the number, not the subject: not a candidate.
      confirms: [confirm(AKSJE, 92, SUBJECT), confirm(HUGINN, 92, "Order ledger phases (#92)")],
    });
    const m = l.merges[0]!;
    expect(m.state).toBe("merged");
    expect(m.repo).toBe(BURNIN);
    expect(m.confirm?.project).toBe(AKSJE);
    expect(m.confirm?.sha).toBe("sha-aksje-trader-92");
  });

  test("normalization: case and whitespace differences between --subject and git still match", () => {
    const typed = "FEAT(burn-in):  weekly execution canary +\tStage-1 progress TRACKER (#92)";
    const l = ledger({ merges: [cmd(92, BURNIN, typed)], confirms: [confirm(AKSJE, 92, SUBJECT)] });
    expect(l.merges[0]!.state).toBe("merged");
    expect(l.merges[0]!.confirm?.project).toBe(AKSJE);
  });

  test("a row with no subject is never cross-joined: a bare number is an index", () => {
    const l = ledger({ merges: [cmd(92, BURNIN, null)], confirms: [confirm(AKSJE, 92, SUBJECT)] });
    expect(l.merges[0]!.state).toBe("merge-unconfirmed");
    expect(l.merges[0]!.confirm).toBeNull();
  });

  test("two repos with the same PR number and subject confirm nothing", () => {
    const l = ledger({
      merges: [cmd(92, BURNIN, SUBJECT)],
      confirms: [confirm(AKSJE, 92, SUBJECT), confirm(HUGINN, 92, SUBJECT)],
    });
    expect(l.merges[0]!.state).toBe("merge-unconfirmed");
    expect(l.merges[0]!.confirm).toBeNull();
  });

  test("a row keyed on a known repository is never cross-joined", () => {
    // Four ways a key is a repository with nothing scraped under it: a project
    // a loaded merge event was recorded in, one the store read from the whole
    // table, a configured checkout, and an `owner/repo` coordinate.
    const MEADOW = "/Users/rune/source/acme/meadow-api";
    const asProject = ledger({
      merges: [
        cmd(92, MEADOW, SUBJECT),
        merged(600, 5, { repo: MEADOW, project: MEADOW, sessionId: "s2" }),
      ],
      confirms: [confirm(AKSJE, 92, SUBJECT)],
    });
    expect(asProject.merges.find((m) => m.prNumber === 92)!.state).toBe("merge-unconfirmed");
    const asStoredProject = ledger({
      merges: [cmd(92, MEADOW, SUBJECT)],
      confirms: [confirm(AKSJE, 92, SUBJECT)],
      repoProjects: [MEADOW],
    });
    expect(asStoredProject.merges[0]!.state).toBe("merge-unconfirmed");
    const asConfigured = ledger({
      merges: [cmd(92, MEADOW, SUBJECT)],
      confirms: [confirm(AKSJE, 92, SUBJECT)],
      repoAliases: repoAliasMap({ "example-org/meadow-api": MEADOW }),
    });
    expect(asConfigured.merges[0]!.state).toBe("merge-unconfirmed");
    const asSlug = ledger({
      merges: [cmd(92, "RuneLind/trader-burnin", SUBJECT)],
      confirms: [confirm(AKSJE, 92, SUBJECT)],
    });
    expect(asSlug.merges[0]!.state).toBe("merge-unconfirmed");
    // ...and the control: the same row under a key that is none of those.
    const control = ledger({
      merges: [cmd(92, BURNIN, SUBJECT)],
      confirms: [confirm(AKSJE, 92, SUBJECT)],
    });
    expect(control.merges[0]!.state).toBe("merged");
  });

  test("a row keyed on a repo that confirms other PRs is never cross-joined", () => {
    const l = ledger({
      merges: [cmd(92, HUGINN, SUBJECT)],
      confirms: [confirm(AKSJE, 92, SUBJECT), confirm(HUGINN, 7, "Other (#7)")],
    });
    expect(l.merges[0]!.state).toBe("merge-unconfirmed");
  });

  test("a failed attempt from a non-repo dir beside a landed retry: one landed row, one unconfirmed", () => {
    // #227's first probe: the re-key turned this pair into TWO landed rows.
    const PARENT = "/Users/rune/source/private";
    const l = ledger({
      merges: [
        cmd(92, PARENT, SUBJECT),
        merged(60, 92, {
          repo: AKSJE,
          project: AKSJE,
          quote: `gh pr merge 92 --squash --subject "${SUBJECT}"`,
        }),
      ],
      confirms: [confirm(AKSJE, 92, SUBJECT)],
    });
    expect(l.merges).toHaveLength(2);
    const failed = l.merges.find((m) => m.repo === PARENT)!;
    const landed = l.merges.find((m) => m.repo === AKSJE)!;
    expect(failed.state).toBe("merge-unconfirmed");
    expect(failed.confirm).toBeNull();
    expect(landed.state).toBe("merged");
    expect(l.compliance.landed).toBe(1);
    expect(l.compliance.mergeUnconfirmed).toBe(1);
  });

  test("a review naming the directory the merge ran in still attaches to the confirmed row", () => {
    // #227's third probe: the row moved to aksje-trader, and a review naming
    // `trader-burnin #92` no longer reached it.
    const l = ledger({
      merges: [cmd(92, BURNIN, SUBJECT)],
      reviews: [
        {
          toolUseId: "tu_r92",
          sessionId: "s-review",
          timestamp: at(-600),
          prNumber: 92,
          repo: "trader-burnin",
          project: AKSJE,
          agentId: "ag92",
          findingsCount: 1,
          empirical: true,
          verdictQuote: "Verdict: 1 finding",
          hasVerdict: true,
        },
      ],
      confirms: [confirm(AKSJE, 92, SUBJECT)],
    });
    expect(l.merges[0]!.state).toBe("merged");
    expect(l.merges[0]!.repo).toBe(BURNIN);
    expect(l.merges[0]!.reviewed).toBe(true);
  });

  test("an enumerating closing gate still gates a row it names", () => {
    const campaign = { campaignSessions: new Set(["s1"]) };
    const closing = (quote: string, project: string) =>
      ev("gate-closing", 9000, { quote, project, repo: project });
    // #227's second probe: the session WORKED in the burn-in directory, so a
    // bare `#92` item falls back to it. A project never borrows a
    // confirmation, and the item still reaches the row.
    const own = ledger({
      ...campaign,
      merges: [
        cmd(92, BURNIN, SUBJECT, { project: BURNIN }),
        merged(120, 93, { repo: BURNIN, project: BURNIN }),
      ],
      gates: [
        closing(
          "Closing gate (burn-in slate): #92 reviewed by code-reviewer, empirical; " +
            "#93 reviewed by a 3-angle opus-finder fan-out, empirical.",
          BURNIN,
        ),
      ],
      confirms: [confirm(AKSJE, 92, SUBJECT)],
    });
    const own92 = own.merges.find((m) => m.prNumber === 92)!;
    expect(own92.repo).toBe(BURNIN);
    expect(own92.gatedBy).toBe("closing-enumerated");
    // ...and a row the fallback DID confirm is still gated by the item naming it.
    const named = ledger({
      ...campaign,
      merges: [cmd(92, BURNIN, SUBJECT), merged(120, 93, { repo: AKSJE, project: AKSJE })],
      gates: [
        closing(
          "Closing gate (burn-in slate): trader-burnin #92 reviewed by code-reviewer, " +
            "empirical; #93 reviewed by a 3-angle opus-finder fan-out, empirical.",
          AKSJE,
        ),
      ],
      confirms: [confirm(AKSJE, 92, SUBJECT)],
    });
    const named92 = named.merges.find((m) => m.prNumber === 92)!;
    expect(named92.state).toBe("merged");
    expect(named92.repo).toBe(BURNIN);
    expect(named92.gatedBy).toBe("closing-enumerated");
  });

  test("repoKeyUnresolved reads the recorded key, not the confirming repo", () => {
    // #227's fourth probe: huginn-jarvis/data/wiki #7 moved to its parent and
    // picked up a false `repoKeyUnresolved`.
    const JARVIS = `${HUGINN}/huginn-jarvis`;
    const WIKI = `${JARVIS}/data/wiki`;
    const l = ledger({
      merges: [cmd(7, WIKI, "Wiki: add the index (#7)", { project: HUGINN })],
      confirms: [confirm(JARVIS, 7, "Wiki: add the index (#7)")],
    });
    expect(l.merges[0]!.state).toBe("merged");
    expect(l.merges[0]!.repo).toBe(WIKI);
    expect(l.merges[0]!.repoKeyUnresolved).toBe(false);
  });
});

describe("review-4 PR 6: /api/merges and the ledger agree on a fallback confirmation", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-usage-fallback-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const AKSJE = "/Users/rune/source/private/aksje-trader";
  // Was `aksje-trader-burnin`, which folds onto aksje-trader since round 15
  // (ruling E6): a key with no known prefix keeps the fallback under test.
  const BURNIN = "/Users/rune/source/private/trader-burnin";
  const PARENT = "/Users/rune/source/private";
  const MEADOW = "/Users/rune/source/acme/meadow-api";
  const HUGINN = "/Users/rune/source/private/huginn";
  const SUBJECT = "feat(burn-in): weekly execution canary + Stage-1 progress tracker (#92)";

  const put = (
    store: SqliteStore,
    sessionId: string,
    uuid: string,
    repo: string,
    quote: string,
    sec: number,
    project = AKSJE,
    prNumber = 92,
  ) =>
    store.upsertPipelineEvent({
      host: "mini",
      sessionId,
      uuid,
      toolUseId: `tu-${uuid}`,
      seq: 0,
      timestamp: at(sec),
      project,
      repo,
      kind: "merge-cmd",
      prNumber,
      quote,
      markersVersion: 13,
    });

  const seeded = () => {
    const store = new SqliteStore(join(dir, "f.db"), { host: "mini" });
    // The burn-in merge, and another session's failed attempt beside its retry.
    put(store, "s_burn", "b1", BURNIN, `cd ${BURNIN} && gh pr merge 92 --squash --subject "${SUBJECT}"`, 0);
    put(store, "s_pair", "p1", PARENT, `gh pr merge 92 --squash --subject "${SUBJECT}"`, 600);
    put(store, "s_pair", "p2", AKSJE, `gh pr merge 92 --squash --subject "${SUBJECT}"`, 660);
    // Two keys that are repositories though nothing confirms #92 under them:
    // MEADOW is the project of a session NOT asked for, and HUGINN holds a
    // confirmation of another PR only.
    put(store, "s_nav", "n1", MEADOW, "gh pr merge 5 --squash", 1200, MEADOW, 5);
    put(store, "s_x", "x1", MEADOW, `cd ${MEADOW} && gh pr merge 92 --squash --subject "${SUBJECT}"`, 1800);
    put(store, "s_y", "y1", HUGINN, `cd ${HUGINN} && gh pr merge 92 --squash --subject "${SUBJECT}"`, 3600);
    store.upsertMergeConfirm({
      project: AKSJE,
      prNumber: 92,
      sha: "c0ffee",
      subject: SUBJECT,
      confirmedAt: at(0),
    });
    store.upsertMergeConfirm({
      project: HUGINN,
      prNumber: 7,
      sha: "beef",
      subject: "Other (#7)",
      confirmedAt: at(0),
    });
    return store;
  };

  test("under its own key /api/merges answers by PR number, as on main; the ledger compares the subject", () => {
    // The mimir#416 class: `(#N)` is reused, so the ledger refuses a different
    // subject. `/api/merges` keeps main's by-number answer under the row's own
    // key — muninn's wiki graph labels PR nodes from it — and so does a
    // `--subject` that is an unexpanded shell substitution.
    const store = seeded();
    put(store, "s_reuse", "r1", AKSJE, `gh pr merge 7 --squash --subject "Unrelated work (#7)"`, 7200, AKSJE, 7);
    put(store, "s_subst", "t1", AKSJE, `gh pr merge 8 --squash --subject "$(head -1 /tmp/msg)"`, 7300, AKSJE, 8);
    for (const [pr, subject] of [
      [7, "Old commit that reused the number (#7)"],
      [8, "Land the real change (#8)"],
    ] as const) {
      store.upsertMergeConfirm({ project: AKSJE, prNumber: pr, sha: `s${pr}`, subject, confirmedAt: at(0) });
    }
    expect(store.mergesForSessions(["s_reuse"])[0]!.subject).toBe("Old commit that reused the number (#7)");
    expect(store.mergesForSessions(["s_subst"])[0]!.subject).toBe("Land the real change (#8)");
    expect(buildPipelineLedger(store.ledgerInputForSessions(["s_reuse"])).merges[0]!.confirm).toBeNull();
    store.close();
  });

  test("the fallback reads a block's composition before its command's --subject, as dedupeMerges does", () => {
    // One Bash block, both spellings: the composed line names a subject git
    // holds nowhere, the command's `--subject` the one aksje-trader holds.
    const store = seeded();
    for (const [kind, seq, quote] of [
      ["squash-composed", 0, "Some other title (#92)"],
      ["merge-cmd", 1, `cd ${BURNIN} && gh pr merge 92 --squash --subject "${SUBJECT}"`],
    ] as const) {
      store.upsertPipelineEvent({
        host: "mini",
        sessionId: "s_order",
        uuid: "o1",
        toolUseId: "tu-o1",
        seq,
        timestamp: at(9000),
        project: AKSJE,
        repo: BURNIN,
        kind,
        prNumber: 92,
        quote,
        markersVersion: 13,
      });
    }
    const [row] = store.mergesForSessions(["s_order"]);
    expect([row!.repo, row!.subject]).toEqual([BURNIN, null]);
    // ...and the ledger reads the same subject, so it refuses too.
    expect(buildPipelineLedger(store.ledgerInputForSessions(["s_order"])).merges[0]!.confirm).toBeNull();
    store.close();
  });

  test("the fallback takes the first block that HAS a subject, not the first block", () => {
    // One bare merge block and one naming the subject aksje-trader holds, in
    // both orders, so whichever block the store reads first, one session puts
    // the bare block there.
    const store = seeded();
    for (const [sessionId, uuid, seq, quote] of [
      ["s_blocks", "blk-a1", 0, `cd ${BURNIN} && gh pr merge 92 --squash`],
      ["s_blocks", "blk-a2", 1, `cd ${BURNIN} && gh pr merge 92 --squash --subject "${SUBJECT}"`],
      ["s_blocks2", "blk-b1", 0, `cd ${BURNIN} && gh pr merge 92 --squash --subject "${SUBJECT}"`],
      ["s_blocks2", "blk-b2", 1, `cd ${BURNIN} && gh pr merge 92 --squash`],
    ] as const) {
      store.upsertPipelineEvent({
        host: "mini",
        sessionId,
        uuid,
        toolUseId: `tu-${uuid}`,
        seq,
        timestamp: at(9100 + seq),
        project: AKSJE,
        repo: BURNIN,
        kind: "merge-cmd",
        prNumber: 92,
        quote,
        markersVersion: 13,
      });
    }
    for (const id of ["s_blocks", "s_blocks2"]) {
      const [row] = store.mergesForSessions([id]);
      expect([id, row!.repo, row!.subject]).toEqual([id, BURNIN, SUBJECT]);
      const led = buildPipelineLedger(store.ledgerInputForSessions([id])).merges[0]!;
      // ...and the ledger confirms the same row, so the two surfaces agree.
      expect([id, led.confirm?.sha]).toEqual([id, "c0ffee"]);
    }
    store.close();
  });

  test("a key that is a repository only in the WHOLE table borrows nothing on either surface", () => {
    const store = seeded();
    // Two sessions, so each row is its session's only key for #92.
    const rows = store.mergesForSessions(["s_x", "s_y"]);
    const l = buildPipelineLedger(store.ledgerInputForSessions(["s_x", "s_y"]));
    for (const repo of [MEADOW, HUGINN]) {
      expect(rows.find((r) => r.repo === repo)!.subject).toBeNull();
      expect(l.merges.find((m) => m.repo === repo)!.confirm).toBeNull();
    }
    store.close();
  });

  test("both surfaces confirm the burn-in row and refuse the failed attempt", () => {
    const store = seeded();
    const ids = ["s_burn", "s_pair"];
    const rows = store.mergesForSessions(ids);
    const l = buildPipelineLedger(store.ledgerInputForSessions(ids));
    const api = (s: string, repo: string) =>
      rows.find((r) => r.sessionId === s && r.repo === repo)!;
    const led = (s: string, repo: string) =>
      l.merges.find((m) => m.sessionId === s && m.repo === repo)!;
    expect(api("s_burn", BURNIN).subject).toBe(SUBJECT);
    expect(led("s_burn", BURNIN).confirm?.sha).toBe("c0ffee");
    expect(api("s_pair", PARENT).subject).toBeNull();
    expect(led("s_pair", PARENT).confirm).toBeNull();
    expect(api("s_pair", AKSJE).subject).toBe(SUBJECT);
    expect(led("s_pair", AKSJE).confirm?.sha).toBe("c0ffee");
    store.close();
  });
});

describe("v22: placement by the declared target (round-12 R12-4)", () => {
  const review = (over: Partial<LedgerReview> = {}): LedgerReview => ({
    toolUseId: "tu_r",
    sessionId: "s1",
    timestamp: at(-1500),
    prNumber: null,
    project: "/repo",
    agentId: "ag1",
    findingsCount: 3,
    empirical: true,
    verdictQuote: "Verdict: 3 findings",
    hasVerdict: true,
    ...over,
  });
  const typedAt = (sec: number, pr: number | null, repo: string | null) =>
    ev("review-typed", sec, { prNumber: pr, repo, quote: "/code-review medium" });
  const skillAt = (sec: number, id: string, agentId: string | null = null) =>
    ev("review-skill", sec, { toolUseId: id, agentId, quote: "Launching skill: code-review" });
  const skillTarget = (sec: number, id: string, pr: number | null, k = 0) =>
    ev("review-skill-target", sec, { toolUseId: id, prNumber: pr, repo: "=", seq: k * 10_000 });

  test("a typed run naming a PR is placed on that PR, not on the clock's merge", () => {
    const l = ledger({ merges: [merged(0, 10), merged(20_000, 11)], reviewTyped: [typedAt(-900, 11, "=")] });
    const byPr = new Map(l.merges.map((m) => [m.prNumber, m]));
    expect(byPr.get(10)!.review.typed).toBe(false);
    expect(byPr.get(10)!.silentUnreviewed).toBe(true);
    expect(byPr.get(11)!.review).toMatchObject({ typed: true, typedDeltaSec: -20_900 });
  });

  test("a typed run naming no PR keeps the clock; a stale `=` row with no PR reads the same", () => {
    const stale = ledger({ merges: [merged(0, 10)], reviewTyped: [typedAt(-60, null, "=")] });
    expect(stale.merges[0]!.review).toMatchObject({ typed: true, typedDeltaSec: -60 });
    const clock = ledger({ merges: [merged(0, 10)], reviewTyped: [typedAt(-60, null, null)] });
    expect(clock.merges[0]!.review).toMatchObject({ typed: true, typedDeltaSec: -60 });
  });

  test("a model-run is placed by its call: a PR, or the clock", () => {
    const named = ledger({
      merges: [merged(0, 236), merged(600, 237)],
      reviewSkill: [skillAt(-600, "tu_s")],
      reviewSkillTargets: [skillTarget(-601, "tu_s", 237)],
    });
    expect(named.merges.slice().sort((a, b) => a.prNumber! - b.prNumber!).map((m) => [m.prNumber, m.review.modelRun])).toEqual([
      [236, false],
      [237, true],
    ]);
    // A stale "names none" call row (`=`, no PR) is the clock, as ruled FINAL.
    const stale = ledger({
      merges: [merged(0, 237)],
      reviewSkill: [skillAt(-1200, "tu_b")],
      reviewSkillTargets: [skillTarget(-1201, "tu_b", null)],
    });
    expect(stale.merges[0]!.review.modelRun).toBe(true);
    // No call event at all: the pre-v22 clock.
    const clock = ledger({ merges: [merged(0, 237)], reviewSkill: [skillAt(-1200, "tu_c")] });
    expect(clock.merges[0]!.review.modelRun).toBe(true);
    // ...and another run's target does not leak onto it.
    const other = ledger({
      merges: [merged(0, 237), merged(600, 238)],
      reviewSkill: [skillAt(-1200, "tu_b")],
      reviewSkillTargets: [skillTarget(-4000, "tu_a", 236), skillTarget(-1201, "tu_b", 238)],
    });
    expect(other.merges.slice().sort((a, b) => a.prNumber! - b.prNumber!).map((m) => [m.prNumber, m.review.modelRun])).toEqual([
      [237, false],
      [238, true],
    ]);
  });

  test("a forked run's finders, and the run's own verdict, inherit its placement", () => {
    // The orphan verdicts of a6b59e85 / a2f25d4d: launched inside the forked
    // run, so no `review-launch`; their meta names the run's agent as parent.
    const finder = review({ toolUseId: "", agentId: "afinder", parentAgentId: "afork", timestamp: at(-300) });
    const own = review({ toolUseId: "", agentId: "afork", timestamp: at(-200) });
    const named = ledger({
      merges: [merged(0, 237), merged(600, 238)],
      reviewSkill: [skillAt(-1200, "tu_s", "afork")],
      reviewSkillTargets: [skillTarget(-1201, "tu_s", 238)],
      reviews: [finder, own],
    });
    expect(named.merges.slice().sort((a, b) => a.prNumber! - b.prNumber!).map((m) => [m.prNumber, m.review.verdicts])).toEqual([
      [237, 0],
      [238, 2],
    ]);
    // A run placed by the clock hands its finders the row it took; an orphan
    // whose parent is no /code-review run keeps the orphan clock rule.
    const clock = ledger({ merges: [merged(0, 237)], reviewSkill: [skillAt(-1200, "tu_s", "afork")], reviews: [finder, own] });
    expect(clock.merges[0]!.review).toMatchObject({ verdicts: 2, modelRun: true });
    const plain = ledger({ merges: [merged(0, 237)], reviews: [review({ toolUseId: "", parentAgentId: "astranger" })] });
    expect(plain.merges[0]!.review.verdicts).toBe(1);
  });

  test("a declared target credits that PR alone; context PRs in the brief credit nothing", () => {
    // The acceptance's synthetic launch, through the real extractor: one
    // `Review target:` line, three other PRs in prose, all four merged here.
    const prompt =
      "Review target: https://github.com/RuneLind/muninn/pull/12\n" +
      "Context: muninn #10 landed, https://github.com/RuneLind/muninn/pull/11 is related, and see PR #13.";
    const events = pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "u-l",
        sessionId: "s1",
        timestamp: at(-1500),
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_l", name: "Agent", input: { subagent_type: "code-reviewer", prompt } }],
        },
      },
      { sourceFile: "main", isProjectRoot: () => false, fallbackProject: "/repo", host: "h" },
      newPipelineScanState(),
    ).filter((e) => e.kind === "review-launch");
    const reviews = events.map((e) => review({ toolUseId: e.toolUseId, seq: e.seq, prNumber: e.prNumber, repo: e.repo }));
    const merges = [10, 11, 12, 13].map((pr, k) =>
      merged(k * 60, pr, { repo: "/Users/x/muninn", project: "/Users/x/muninn" }),
    );
    const repoUrls = { "/Users/x/muninn": "RuneLind/muninn" };
    expect(ledger({ merges, reviews, repoUrls }).merges.filter((m) => m.reviewed).map((m) => m.prNumber)).toEqual([12]);
    // Without the line, the prose rules take the URL #11 as the target.
    const bare = ledger({ merges, repoUrls, reviews: [review({ toolUseId: "tu_p", prNumber: 11, repo: "RuneLind/muninn" })] });
    expect(bare.merges.filter((m) => m.reviewed).map((m) => m.prNumber)).toEqual([11]);
  });

  test("a declaration naming no PR credits nothing — the clock does not run for it", () => {
    const branch = ledger({
      merges: [merged(0, 10)],
      reviews: [review({ prNumber: null, repo: "=RuneLind/muninn@wiki-ref-links", timestamp: at(-60) })],
    });
    expect(branch.merges[0]!.reviewed).toBe(false);
    const unknown = ledger({ merges: [merged(0, 10)], reviews: [review({ prNumber: 10, repo: "=acme/elsewhere" })] });
    expect(unknown.merges[0]!.reviewed).toBe(false);
    // A bare declared number is a PR of the repo the launch works in.
    const own = ledger({ merges: [merged(0, 10)], reviews: [review({ prNumber: 10, repo: "=" })] });
    expect(own.merges[0]!.reviewed).toBe(true);
  });

  test("a weak guess that reached no row falls back to the clock only onto a checkout the brief names", () => {
    // meadow-e2e-tests #358: "console #271" was a meadow-console PR the
    // reviewer was told about; the brief opened on the e2e checkout's path.
    const repo = "/Users/rune/source/acme/meadow-e2e-tests";
    const weak = (quote: string) => review({ prNumber: 271, repo: "console", quote, timestamp: at(-3000) });
    const named = ledger({
      merges: [merged(0, 358, { repo, project: repo })],
      reviews: [weak(`Review commit 8c067bb on branch \`shard-matrise\` in ${repo} (diff: …)`)],
    });
    expect(named.merges[0]!.review.verdicts).toBe(1);
    const silent = ledger({
      merges: [merged(0, 358, { repo, project: repo })],
      reviews: [weak("Review the console change in /Users/rune/source/acme/meadow-console; see console #271.")],
    });
    expect(silent.merges[0]!.review.verdicts).toBe(0);
    // ...and a weak guess that DID reach a row stays there.
    const reached = ledger({
      merges: [merged(0, 358, { repo, project: repo }), merged(60, 271, { repo, project: repo })],
      reviews: [weak(`Review it in ${repo}.`)],
    });
    expect(reached.merges.slice().sort((a, b) => a.prNumber! - b.prNumber!).map((m) => [m.prNumber, m.review.verdicts])).toEqual([
      [271, 1],
      [358, 0],
    ]);
  });
});

describe("round-12 C fix round 1 — forks, anchors, route independence, the path gate", () => {
  const review = (over: Partial<LedgerReview> = {}): LedgerReview => ({
    toolUseId: "",
    sessionId: "s1",
    timestamp: at(-1500),
    prNumber: null,
    project: null,
    agentId: "ag1",
    findingsCount: 3,
    empirical: true,
    verdictQuote: "Verdict: 3 findings",
    hasVerdict: true,
    ...over,
  });
  const verdictsByPr = (l: ReturnType<typeof ledger>) =>
    l.merges
      .slice()
      .sort((a, b) => a.prNumber! - b.prNumber!)
      .map((m) => [m.prNumber, m.review.verdicts]);

  test("a forked TYPED /code-review hands its PR to its own verdict and its finders' (finding 2)", () => {
    // meadow-web 30e3ee02: `/code-review medium #3206 …` ran as fork ad40aab8.
    const typed = ev("review-typed", -60, { uuid: "u-typed", prNumber: 3206, repo: "=", quote: "/code-review medium #3206" });
    const fork = ev("review-fork", -59.996, { toolUseId: "afork", quote: "/code-review medium #3206" });
    const l = ledger({
      merges: [merged(0, 3205), merged(7200, 3206)],
      reviewTyped: [typed],
      reviewForks: [fork],
      reviews: [
        review({ agentId: "afork", timestamp: at(-30) }),
        review({ agentId: "afinder", parentAgentId: "afork", timestamp: at(-20) }),
      ],
    } as Partial<LedgerInput>);
    expect(verdictsByPr(l)).toEqual([
      [3205, 0],
      [3206, 2],
    ]);
  });

  test("a forked typed run placed by the clock hands its finders the row it took (finding 2)", () => {
    const typed = ev("review-typed", -60, { uuid: "u-typed", quote: "/code-review medium" });
    const fork = ev("review-fork", -59.996, { toolUseId: "afork" });
    const l = ledger({
      merges: [merged(0, 10), merged(7200, 11)],
      reviewTyped: [typed],
      reviewForks: [fork],
      // Reported after merge #10: the orphan clock alone would take #11.
      reviews: [review({ agentId: "afinder", parentAgentId: "afork", timestamp: at(100) })],
    } as Partial<LedgerInput>);
    expect(verdictsByPr(l)).toEqual([
      [10, 1],
      [11, 0],
    ]);
  });

  test("a fork event follows only its own typed run, within the link window", () => {
    const typed = ev("review-typed", -600, { uuid: "u-typed", prNumber: 11, repo: "=" });
    const late = ev("review-fork", -300, { toolUseId: "afork" });
    const l = ledger({
      merges: [merged(0, 10), merged(7200, 11)],
      reviewTyped: [typed],
      reviewForks: [late],
      reviews: [review({ agentId: "afinder", parentAgentId: "afork", timestamp: at(-20) })],
    } as Partial<LedgerInput>);
    // 300 s after the command is no fork of it: the finder keeps the orphan clock.
    expect(verdictsByPr(l)).toEqual([
      [10, 1],
      [11, 0],
    ]);
  });

  test("inherited verdicts are anchored at the run's launch, not the finder's report (finding 4)", () => {
    const skill = ev("review-skill", -600, { toolUseId: "tu_s", agentId: "afork" });
    const target = ev("review-skill-target", -601, { toolUseId: "tu_s", prNumber: 42, repo: "=" });
    const l = ledger({
      merges: [merged(0, 42)],
      reviewSkill: [skill],
      reviewSkillTargets: [target],
      // A background fork launched before the merge whose finder reported after it.
      reviews: [review({ agentId: "afinder", parentAgentId: "afork", timestamp: at(300) })],
    });
    expect(l.merges[0]!.review).toMatchObject({ verdicts: 1, modelRun: true });
  });

  test("a bare-number target reaches another session's merge for the run's finders too (finding 3)", () => {
    // `/code-review high 42` in session s_run (project /repo); #42 merged in s1.
    const skill = ev("review-skill", -86_400, { sessionId: "s_run", toolUseId: "tu_s", agentId: "afork" });
    const target = ev("review-skill-target", -86_401, { sessionId: "s_run", toolUseId: "tu_s", prNumber: 42, repo: "=" });
    const l = ledger({
      merges: [merged(0, 42)],
      reviewSkill: [skill],
      reviewSkillTargets: [target],
      reviews: [review({ sessionId: "s_run", agentId: "afinder", parentAgentId: "afork", timestamp: at(-86_000) })],
    });
    // The run's flag and its finder's verdict agree.
    expect(l.merges[0]!.review).toMatchObject({ modelRun: true, verdicts: 1 });
  });

  test("a fork agent's orphan verdict credits nothing (finding 7)", () => {
    // a718cf59 (isFork, parent a265ae7e, the #221 verify agent) — and a main-loop
    // fork that inherited a target line from the session's first message.
    const l = ledger({
      merges: [merged(0, 221)],
      reviews: [
        review({ toolUseId: "tu_v", prNumber: 221, project: "/repo", agentId: "a265ae7e", timestamp: at(-900) }),
        review({ agentId: "a718cf59", parentAgentId: "a265ae7e", isFork: true, timestamp: at(-600), findingsCount: 9 }),
        review({ agentId: "amainfork", isFork: true, timestamp: at(-500), findingsCount: 4 }),
      ],
    } as Partial<LedgerInput>);
    expect(l.merges[0]!.review).toMatchObject({ verdicts: 1, findings: 3 });
  });

  test("a model-run placed by the clock hands its finders the row it took (finding 2's model-started twin)", () => {
    const skill = ev("review-skill", -60, { toolUseId: "tu_s", agentId: "afork" });
    const l = ledger({
      merges: [merged(0, 10), merged(7200, 11)],
      reviewSkill: [skill],
      reviews: [review({ agentId: "afinder", parentAgentId: "afork", timestamp: at(100) })],
    });
    expect(verdictsByPr(l)).toEqual([
      [10, 1],
      [11, 0],
    ]);
  });

  test("a run the clock gave no row places its finders by the orphan clock from its LAUNCH (finding 4)", () => {
    // The run at -7200 is past the clock window of both merges; its finder
    // reports at -300, so the finder's own time would pick #11.
    const skill = ev("review-skill", -7200, { toolUseId: "tu_s", agentId: "afork" });
    const l = ledger({
      merges: [merged(-3000, 10), merged(0, 11)],
      reviewSkill: [skill],
      reviews: [review({ agentId: "afinder", parentAgentId: "afork", timestamp: at(-300) })],
    });
    expect(verdictsByPr(l)).toEqual([
      [10, 1],
      [11, 0],
    ]);
  });

  test("a hint word that resolves to no repo reads as no repo (finding 6)", () => {
    // `/code-review low the diff for #632`: `for` is no repo.
    const l = ledger({
      merges: [merged(0, 631), merged(60, 632)],
      reviewTyped: [ev("review-typed", -7200, { prNumber: 632, repo: "=~for" })],
    });
    expect(l.merges.find((m) => m.prNumber === 632)!.review.typed).toBe(true);
    // ...while a hint that resolves picks its repo.
    const other = "/Users/x/other";
    const named = ledger({
      merges: [merged(0, 632), merged(60, 632, { sessionId: "s2", repo: other, project: other })],
      reviewTyped: [ev("review-typed", -7200, { prNumber: 632, repo: "=~other" })],
    });
    expect(Object.fromEntries(named.merges.map((m) => [m.repo, m.review.typed]))).toEqual({
      "/repo": false,
      [other]: true,
    });
  });

  test("the weak-target path gate needs the checkout itself, not a segment spelling it (finding 5)", () => {
    const repo = "/Users/rune/source/private/muninn";
    const mimir = "/Users/rune/source/private/mimir";
    const weak = (quote: string) =>
      review({ toolUseId: "tu_w", prNumber: 271, repo: "console", project: repo, quote, timestamp: at(-3000) });
    const base = { merges: [merged(0, 632, { repo, project: repo })], knownRepos: [repo, mimir] };
    const spelled = ledger({ ...base, reviews: [weak(`Read ${mimir}/projects/muninn/wiki.md; see console #271.`)] });
    expect(spelled.merges[0]!.review.verdicts).toBe(0);
    const inside = ledger({ ...base, reviews: [weak(`Review ${repo}/src/wiki/x.ts; see console #271.`)] });
    expect(inside.merges[0]!.review.verdicts).toBe(1);
  });
});

describe("round-12 C fix round 2 — pins for rules round 1 left unguarded", () => {
  const review = (over: Partial<LedgerReview> = {}): LedgerReview => ({
    toolUseId: "",
    sessionId: "s1",
    timestamp: at(-1500),
    prNumber: null,
    project: null,
    agentId: "ag1",
    findingsCount: 3,
    empirical: true,
    verdictQuote: "Verdict: 3 findings",
    hasVerdict: true,
    ...over,
  });
  const verdictsByPr = (l: ReturnType<typeof ledger>) =>
    l.merges
      .slice()
      .sort((a, b) => a.prNumber! - b.prNumber!)
      .map((m) => [m.prNumber, m.review.verdicts]);

  test("a fork pairs with the LATEST typed run before it, not the earliest (M18)", () => {
    const first = ev("review-typed", -60, { uuid: "u-a", prNumber: 3205, repo: "=" });
    const second = ev("review-typed", -50, { uuid: "u-b", prNumber: 3206, repo: "=" });
    const fork = ev("review-fork", -49.996, { toolUseId: "afork" });
    const l = ledger({
      merges: [merged(0, 3205), merged(7200, 3206)],
      reviewTyped: [first, second],
      reviewForks: [fork],
      reviews: [review({ agentId: "afinder", parentAgentId: "afork", timestamp: at(-20) })],
    } as Partial<LedgerInput>);
    expect(verdictsByPr(l)).toEqual([
      [3205, 0],
      [3206, 1],
    ]);
  });

  test("the path gate takes the LONGEST known checkout a path lies in (M23)", () => {
    // huginn-jarvis is its own checkout inside the huginn checkout.
    const huginn = "/Users/rune/source/private/huginn";
    const jarvis = `${huginn}/huginn-jarvis`;
    const weak = (quote: string) =>
      review({ toolUseId: "tu_w", prNumber: 271, repo: "console", project: jarvis, quote, timestamp: at(-3000) });
    const known = { knownRepos: [huginn, jarvis] };
    const inJarvis = ledger({
      ...known,
      merges: [merged(0, 40, { repo: jarvis, project: jarvis })],
      reviews: [weak(`Review ${jarvis}/src/x.py; see console #271.`)],
    });
    expect(inJarvis.merges[0]!.review.verdicts).toBe(1);
    const inHuginn = ledger({
      ...known,
      merges: [merged(0, 40, { repo: huginn, project: huginn })],
      reviews: [weak(`Review ${jarvis}/src/x.py; see console #271.`)],
    });
    expect(inHuginn.merges[0]!.review.verdicts).toBe(0);
  });

  test("a fork launched from a linked Agent call keeps its launch's credit; only an orphan fork folds (M29)", () => {
    const l = ledger({
      merges: [merged(0, 221)],
      reviews: [review({ toolUseId: "tu_v", prNumber: 221, project: "/repo", agentId: "alinked", isFork: true, timestamp: at(-900) })],
    } as Partial<LedgerInput>);
    expect(l.merges[0]!.review.verdicts).toBe(1);
  });

  test("a clock-placed run's fork inherits ITS run's row, not another run's (M30)", () => {
    // Two clock-placed typed runs in one session, each taking the merge after it.
    const a = ev("review-typed", -60, { uuid: "u-a" });
    const b = ev("review-typed", 7140, { uuid: "u-b" });
    const fork = ev("review-fork", -59.996, { toolUseId: "afork" });
    const l = ledger({
      merges: [merged(0, 10), merged(7200, 11)],
      reviewTyped: [a, b],
      reviewForks: [fork],
      reviews: [review({ agentId: "afinder", parentAgentId: "afork", timestamp: at(7150) })],
    } as Partial<LedgerInput>);
    expect(verdictsByPr(l)).toEqual([
      [10, 1],
      [11, 0],
    ]);
  });
});

describe("round-12 C fix round 1 — the store reads runs, forks and orphans route-independently", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-usage-c2f1-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** #42 merged in s_merge at 0; nothing else. */
  function seed(): SqliteStore {
    const store = new SqliteStore(join(dir, "t.db"), { host: "mini" });
    const base = { host: "mini", seq: 0, project: "/repo", repo: "/repo", markersVersion: PIPELINE_MARKERS_VERSION };
    store.upsertPipelineEvent({ ...base, sessionId: "s_merge", uuid: "m1", toolUseId: "tu1", timestamp: at(0), kind: "merge-cmd", prNumber: 42, quote: "gh pr merge 42" });
    store.upsertPipelineEvent({ ...base, sessionId: "s_merge", uuid: "m2", toolUseId: "tu1", timestamp: at(5), kind: "merge-ok", prNumber: 42, quote: "c0ffee (#42)" });
    return store;
  }
  const pipe = (store: SqliteStore, over: Partial<PipelineEvent> & { uuid: string; kind: PipelineEvent["kind"] }) =>
    store.upsertPipelineEvent({
      host: "mini",
      sessionId: "s_run",
      toolUseId: "",
      seq: 0,
      timestamp: at(-86_400),
      project: "/repo",
      prNumber: null,
      repo: null,
      quote: "q",
      markersVersion: PIPELINE_MARKERS_VERSION,
      ...over,
    });
  const run = (store: SqliteStore, agentId: string, sec: number, over: Record<string, unknown> = {}) =>
    store.upsertReviewRun({
      agentId,
      sessionId: "s_run",
      timestamp: at(sec),
      findingsCount: 2,
      empirical: true,
      verdictQuote: "Verdict: 2 findings",
      source: "handback",
      markersVersion: PIPELINE_MARKERS_VERSION,
      ...over,
    } as Parameters<SqliteStore["upsertReviewRun"]>[0]);

  test("a model-run's forked verdicts in a session the window did not load still reach the merge (finding 3)", () => {
    const store = seed();
    pipe(store, { uuid: "rs", kind: "review-skill", toolUseId: "tu-x" });
    pipe(store, { uuid: "rs-call", kind: "review-skill-target", toolUseId: "tu-x", timestamp: at(-86_401), prNumber: 42, repo: "=" });
    store.upsertLink({ toolUseId: "tu-x", agentId: "afork" });
    run(store, "afork", -86_000);
    run(store, "afinder", -86_100, { parentAgentId: "afork" });
    // The window loads s_merge alone (s_run merged nothing)...
    const windowed = buildPipelineLedger(store.pipelineLedgerInput(at(-3600))).merges[0]!.review;
    // ...and an explicit read of both sessions answers the same.
    const both = buildPipelineLedger(store.ledgerInputForSessions(["s_merge", "s_run"])).merges.find((m) => m.prNumber === 42)!
      .review;
    expect(windowed).toMatchObject({ modelRun: true, verdicts: 2 });
    expect(both).toMatchObject({ modelRun: true, verdicts: 2 });
    store.close();
  });

  test("a forked typed run in another session brings its fork's verdict to the PR it named (findings 2, 3)", () => {
    const store = seed();
    pipe(store, { uuid: "rt", kind: "review-typed", prNumber: 42, repo: "=", quote: "/code-review medium 42" });
    pipe(store, { uuid: "rf", kind: "review-fork", toolUseId: "afork2", timestamp: new Date(Date.parse(at(-86_400)) + 4).toISOString() });
    run(store, "afork2", -86_000);
    const l = buildPipelineLedger(store.pipelineLedgerInput(at(-3600)));
    expect(l.merges[0]!.review).toMatchObject({ typed: true, verdicts: 1 });
    store.close();
  });

  test("another session's clock-placed run's fork does not pair with a declared run before it (fix round 2, finding 4)", () => {
    const store = seed();
    const t0 = Date.parse(at(-86_400));
    const ms = (d: number) => new Date(t0 + d).toISOString();
    // `/code-review medium 42`, then a bare `/code-review` 10 s later that forked.
    pipe(store, { uuid: "rt", kind: "review-typed", prNumber: 42, repo: "=" });
    pipe(store, { uuid: "rt2", kind: "review-typed", timestamp: ms(10_000), quote: "/code-review medium" });
    pipe(store, { uuid: "rf2", kind: "review-fork", toolUseId: "afork9", timestamp: ms(10_004) });
    run(store, "afork9", -86_000);
    expect(buildPipelineLedger(store.pipelineLedgerInput(at(-3600))).merges[0]!.review).toMatchObject({
      typed: true,
      verdicts: 0,
    });
    // ...while the declared run's own fork still reaches #42.
    pipe(store, { uuid: "rf", kind: "review-fork", toolUseId: "afork8", timestamp: ms(4) });
    run(store, "afork8", -86_100);
    expect(buildPipelineLedger(store.pipelineLedgerInput(at(-3600))).merges[0]!.review.verdicts).toBe(1);
    store.close();
  });

  test("a forked typed run in the merge's own session is read too (finding 2)", () => {
    const store = seed();
    pipe(store, { uuid: "rt", kind: "review-typed", sessionId: "s_merge", timestamp: at(-60), prNumber: 42, repo: "=" });
    pipe(store, { uuid: "rf", kind: "review-fork", sessionId: "s_merge", toolUseId: "afork3", timestamp: at(-59) });
    // Reported long after the merge, past the orphan clock's reach back.
    run(store, "afork3", 5000, { sessionId: "s_merge" });
    expect(buildPipelineLedger(store.pipelineLedgerInput(at(-3600))).merges[0]!.review.verdicts).toBe(1);
    store.close();
  });

  test("a fork agent's orphan verdict credits nothing, read through the store (finding 7)", () => {
    const store = seed();
    store.upsertReviewRun({
      agentId: "a718cf59",
      sessionId: "s_merge",
      timestamp: at(-600),
      findingsCount: 9,
      empirical: true,
      verdictQuote: "Verdict: 9 findings",
      source: "handback",
      markersVersion: PIPELINE_MARKERS_VERSION,
      parentAgentId: "a265ae7e",
      isFork: true,
    } as Parameters<SqliteStore["upsertReviewRun"]>[0]);
    expect(buildPipelineLedger(store.pipelineLedgerInput(at(-3600))).merges[0]!.review.verdicts).toBe(0);
    store.close();
  });

  test("a run first written without its meta gets parent and fork flag on a later read (finding 8)", () => {
    const store = seed();
    const verdict = {
      agentId: "afinder",
      sessionId: "s_run",
      timestamp: at(-100),
      findingsCount: 2,
      empirical: true,
      verdictQuote: "Verdict: 2 findings",
      source: "handback" as const,
      markersVersion: PIPELINE_MARKERS_VERSION,
    };
    store.upsertReviewRun(verdict);
    // The same entry re-offered once the meta file is there: no newer verdict.
    store.upsertReviewRun({ ...verdict, parentAgentId: "afork", isFork: false } as typeof verdict);
    expect(store.db.query("SELECT parent_agent_id AS p FROM review_run").all()).toEqual([{ p: "afork" }]);
    store.close();
  });
});

/**
 * MARKERS v21 — THE FIX LOOP'S STATEMENTS, READ WHOLE (round-12 R12-5).
 * Fixtures are invented shapes of the five audited cases, not transcript lines.
 */
describe("v21: scoped rounds, template skips and the merge-split dedup", () => {
  test("a campaign slice scopes a round and survives into the key", () => {
    const [st] = parseVerifyStatements(
      "verify pass (P8 fix round 2): 4 findings, 0 defects (0 injected) — red→green n/a — P8 lands.",
    );
    expect(st).toMatchObject({ skip: false, round: 2, scope: "p8", findings: 4, defects: 0, injected: 0 });
    expect(normalizeVerifyScope("p8")).toBe("slice:p8");
    expect(normalizeVerifyScope("pr d")).toBe("slice:prd");
    // v24 fix round 1: the PR wins over the slice.
    expect(normalizeVerifyScope("p8 #629")).toBe("#629");
    // `P8` is a slice; `PR 8` is the PR `#8` (fix round 1).
    expect(normalizeVerifyScope("pr 8")).toBe(normalizeVerifyScope("#8"));
    expect(normalizeVerifyScope("p8")).not.toBe(normalizeVerifyScope("#8"));
  });

  test("two slices' round 2 with the same tally are two rounds", () => {
    const v = (q: string) => ({ sessionId: "s1", quote: q });
    const l = ledger({
      merges: [merged(0, 10)],
      verifyEvents: [
        v("verify pass (P7 fix round 2): 4 findings, 0 defects — merged"),
        v("verify pass (P8 fix round 2): 4 findings, 0 defects — merged"),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(2);
  });

  test("the full template written around a skip is one skip carrying the round", () => {
    const sts = parseVerifyStatements(
      "verify pass (fix round 3): 0 findings, 0 defects (0 injected) — red→green 0/0 — verify pass skipped: the change was reverted, so the tree equals the verified one.",
    );
    expect(sts).toHaveLength(1);
    expect(sts[0]).toMatchObject({ skip: true, round: 3, findings: null });
    expect(sts[0]!.disposition).toStartWith("the change was reverted");
  });

  test("...but a pass with a disposition of its own, then a skip, is a pass and a skip", () => {
    const sts = parseVerifyStatements(
      "verify pass (fix round 1): 0 findings, 0 defects (0 injected) — red→green 0/0 — all four fixed. verify pass skipped (fix round 2): wording only.",
    );
    expect(sts.map((s) => s.skip)).toEqual([false, true]);
  });

  test("...and a non-zero tally before a skip is never read as the template", () => {
    const sts = parseVerifyStatements(
      "verify pass (fix round 2): 2 findings, 0 defects (0 injected) — red→green 1/1 — verify pass skipped: comments only",
    );
    expect(sts.map((s) => s.skip)).toEqual([false, true]);
    expect(sts[0]!.findings).toBe(2);
  });

  test("a promised skip after a zero tally leaves the pass standing", () => {
    const sts = parseVerifyStatements(
      "verify pass (fix round 3): 0 findings, 0 defects — red→green 0/0 — verify pass skipped: pending a decision",
    );
    expect(sts).toHaveLength(1);
    expect(sts[0]).toMatchObject({ skip: false, findings: 0 });
  });

  test("a note inside the injected slot still states I", () => {
    const [st] = parseVerifyStatements(
      "verify pass (fix round 2): 9 findings, 2 defects (0 injected, ikke påvist at runden selv innførte dem) — red→green 0/0 — videre.",
    );
    expect(st).toMatchObject({ defects: 2, injected: 0 });
    expect(st!.disposition).toStartWith("— red→green 0/0");
  });

  const sv = (quote: string, sec: number, sessionId = "s1") => ({ sessionId, quote, timestamp: at(sec) });
  const line = "verify pass (fix round 1): 8 findings, 1 defect (1 injected) — red→green 4/4 — fix round 2.";

  test("one key either side of a LANDED merge is two rounds", () => {
    const l = ledger({ merges: [merged(100, 10)], verifyEvents: [sv(line, 0), sv(line, 200)] });
    expect(l.compliance.verifyStatements).toBe(2);
    expect(l.compliance.verifyRounds).toBe(2);
    expect(l.compliance.verifyInjectedRounds).toBe(2);
  });

  test("...with no merge between, it is one round restated", () => {
    const l = ledger({ merges: [merged(300, 10)], verifyEvents: [sv(line, 0), sv(line, 200)] });
    expect(l.compliance.verifyRounds).toBe(1);
  });

  test("...a merge command that was never confirmed splits nothing (a refused merge is restated after)", () => {
    const l = ledger({
      merges: [ev("merge-cmd", 100, { prNumber: 10 })],
      verifyEvents: [sv(line, 0), sv(line, 200)],
    });
    expect(l.compliance.verifyRounds).toBe(1);
  });

  test("...another session's merge splits nothing", () => {
    const l = ledger({
      merges: [merged(100, 10, { sessionId: "s2", toolUseId: "tu-s2" })],
      verifyEvents: [sv(line, 0), sv(line, 200)],
    });
    expect(l.compliance.verifyRounds).toBe(1);
  });

  test("...and a BULLETED restatement after the merge is the recap, not a round", () => {
    const l = ledger({
      merges: [merged(100, 10)],
      verifyEvents: [sv(line, 0), sv(`- **${line}**`, 200), sv(`Review floor: code-reviewer; ${line}`, 250)],
    });
    expect(l.compliance.verifyRounds).toBe(1);
    expect(l.compliance.verifyStatements).toBe(3);
  });

  test("a round-less skip restated in other words is one skip; a merge between makes two", () => {
    const a = "verify pass skipped: comment-only fix, no behaviour change.";
    const b = "verify pass skipped: comments only — the fix adds only comment lines.";
    expect(ledger({ merges: [merged(500, 10)], verifyEvents: [sv(a, 0), sv(b, 20)] }).compliance.verifySkips).toBe(1);
    expect(
      ledger({ merges: [merged(10, 10)], verifyEvents: [sv(a, 0), sv(b, 20)] }).compliance.verifySkips,
    ).toBe(2);
  });
});

describe("v21: class and rebuild checks in the compliance block", () => {
  const fx = (kind: "class-check" | "rebuild-check", quote: string, sessionId = "s1") => ({ sessionId, kind, quote });
  const line = "verify pass (fix round 1): 8 findings, 1 defect (1 injected) — red→green 4/4 — fix round 2.";

  test("each kind is counted, a verbatim restatement once", () => {
    const l = ledger({
      merges: [merged(0, 10)],
      fixLoopEvents: [
        fx("class-check", "class check: round 3 on the lexer — deferring to follow-up, merging."),
        fx("class-check", "class check:  round 3 on the lexer — deferring to follow-up, merging."),
        fx("class-check", "class check: round 3 on the lexer — deferring to follow-up, merging.", "s2"),
        fx("rebuild-check", "rebuild check: PR 2 — 7 decisions, 0 slice-changing — patching because S = 0."),
        fx("rebuild-check", "rebuild check: PR 3 — 4 decisions, 0 slice-changing — patching because S = 0."),
        fx("rebuild-check", "rebuild check: PR 4 — 3 decisions, 1 slice-changing — rebuilding because …"),
      ],
    });
    expect(l.compliance.classChecks).toBe(2);
    expect(l.compliance.rebuildChecks).toBe(3);
    const md = renderPipelineMarkdown(l, { generatedAt: at(10), sinceIso: at(-3600) });
    expect(md).toContain("| Class checks stated (round 3 on one surface) | 2 | | |");
    expect(md).toContain("| Rebuild checks stated (before a campaign fix round) | 3 | | |");
  });

  test("the store feeds both kinds and the verify timestamp", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-v21-"));
    try {
      const store = new SqliteStore(join(dir, "t.db"), { host: "mini" });
      const base = { host: "mini", seq: 0, project: "/repo", prNumber: null as number | null, repo: "/repo", markersVersion: 21, sessionId: "s1", toolUseId: "" };
      store.upsertPipelineEvent({ ...base, uuid: "m1", toolUseId: "tu1", timestamp: at(100), kind: "merge-cmd", prNumber: 10, quote: "gh pr merge 10" });
      store.upsertPipelineEvent({ ...base, uuid: "m2", toolUseId: "tu1", timestamp: at(105), kind: "merge-ok", prNumber: 10, quote: "c0ffee (#10)" });
      store.upsertPipelineEvent({ ...base, uuid: "v1", timestamp: at(0), kind: "gate-verify", quote: line });
      store.upsertPipelineEvent({ ...base, uuid: "v2", timestamp: at(200), kind: "gate-verify", quote: line });
      store.upsertPipelineEvent({ ...base, uuid: "c1", timestamp: at(50), kind: "class-check", quote: "class check: round 3 on x — enumerating the state space" });
      store.upsertPipelineEvent({ ...base, uuid: "r1", timestamp: at(60), kind: "rebuild-check", quote: "rebuild check: PR 1 — 2 decisions, 0 slice-changing — patching because S = 0." });
      const c = buildPipelineLedger(store.pipelineLedgerInput(at(-3600))).compliance;
      expect(c.verifyRounds).toBe(2);
      expect(c.classChecks).toBe(1);
      expect(c.rebuildChecks).toBe(1);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * MARKERS v21 FIX ROUND 1 — the fold rules re-measured on the 60-day corpus.
 * Each `describe` names the finding it pins; fixtures are invented shapes of
 * the corpus cases the PR body names, not transcript lines.
 */
describe("v21 fix round 1: the merge boundary and the recap block (finding 3)", () => {
  const sv = (quote: string, sec: number, sessionId = "s1") => ({ sessionId, quote, timestamp: at(sec) });
  const r1 = "**verify pass (fix round 1): 6 findings — red→green 4/4 — 1 defect fixed.**";
  const r2 = "**verify pass (fix round 2): 6 findings — red→green 4/4 — resolved at class level.**";

  test("a landing summary re-emitting two rounds after the merge is a recap, not two new rounds", () => {
    const l = ledger({
      merges: [merged(100, 511)],
      verifyEvents: [sv(r1, 0), sv(r2, 50), sv(r1, 117), sv(r2, 117)],
    });
    expect(l.compliance.verifyStatements).toBe(4);
    expect(l.compliance.verifyRounds).toBe(2);
  });

  test("one restated round beside a round restated with no merge between is a recap too", () => {
    const a = "verify pass (fix round 1): 13 findings, 4 defects — red→green 36/44 — fix round 2 dispatching.";
    const b = "verify pass (fix round 2): 9 findings, 2 defects — red→green 10/10 — no third code round.";
    const l = ledger({
      merges: [merged(100, 206)],
      verifyEvents: [
        sv(a, 0),
        sv(b, 200),
        sv("verify pass (fix round 1): 13 findings, 4 defects — red→green 36/44 — fix round 2 dispatched.", 230),
        sv("verify pass (fix round 2): 9 findings, 2 defects — red→green 10/10 — deferred.", 230),
        sv("verify pass skipped: comments only (fix round 3).", 230),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(2);
    expect(l.compliance.verifySkips).toBe(1);
  });

  test("a UI merge (a composed squash message) splits one key like a landed one", () => {
    const line = "verify pass (fix round 1): 8 findings, 1 defect — red→green 4/4 — fix round 2.";
    const l = ledger({
      merges: [ev("squash-composed", 100, { prNumber: 10 })],
      verifyEvents: [sv(line, 0), sv(line, 200)],
    });
    expect(l.compliance.verifyRounds).toBe(2);
  });
});

describe("v21 fix round 1: round-less skips placed by merges and time (finding 4)", () => {
  const sv = (quote: string, sec: number, sessionId = "s1") => ({ sessionId, quote, timestamp: at(sec) });

  test("a skip reads the round it names, before the colon or in a bracket after it", () => {
    expect(parseVerifyStatements("verify pass skipped (fix round 4): comments only")[0]).toMatchObject({ skip: true, round: 4 });
    expect(parseVerifyStatements("verify pass skipped: comments only (fix round 3).")[0]).toMatchObject({ skip: true, round: 3 });
    expect(parseVerifyStatements("verify pass skipped: comments only (fix round 2, PR 2) — checked")[0]).toMatchObject({ round: 2 });
    expect(parseVerifyStatements("verify pass skipped: comments only — round 2 changed a test")[0]).toMatchObject({ round: null });
  });

  test("two skips of one session an hour apart with no merge the ledger can see are two", () => {
    const l = ledger({
      verifyEvents: [sv("verify pass skipped: comments only — the last commit changes comments.", 0), sv("verify pass skipped: comments only — the diff is comments.", 3300)],
    });
    expect(l.compliance.verifySkips).toBe(2);
  });

  test("a skip opening the second sentence of a landing note, after a merge, is a new skip", () => {
    const l = ledger({
      merges: [merged(100, 194)],
      verifyEvents: [
        sv("PR5 docs fix committed. verify pass skipped: docs only (mechanical).", 0),
        sv("PR6 round 3 landed. verify pass skipped: docs and fixture data only.", 200),
      ],
    });
    expect(l.compliance.verifySkips).toBe(2);
  });

  test("...a skip quoted mid-sentence after a merge is a mention of the last one", () => {
    const l = ledger({
      merges: [merged(100, 194)],
      verifyEvents: [
        sv("verify pass skipped: comments only — mechanical check.", 0),
        sv('Round 7 closed with "verify pass skipped: comments only".', 200),
      ],
    });
    expect(l.compliance.verifySkips).toBe(1);
  });

  // Fix round 1 batch 1: the same reason restated with its round is one skip.
  test("a skip restated with its round is one skip; another reason is a second", () => {
    const l = ledger({
      verifyEvents: [sv("verify pass skipped: comments only", 0), sv("- verify pass skipped: comments only (round 2: tests/doc only)", 960)],
    });
    expect(l.compliance.verifySkips).toBe(1);
    const other = ledger({
      verifyEvents: [sv("verify pass skipped: comments only", 0), sv("- verify pass skipped: docs only (round 2)", 960)],
    });
    expect(other.compliance.verifySkips).toBe(2);
  });

  test("...and two named rounds' skips stay two", () => {
    const l = ledger({
      verifyEvents: [sv("verify pass skipped (fix round 3): comments only", 0), sv("verify pass skipped (fix round 4): tests only", 60)],
    });
    expect(l.compliance.verifySkips).toBe(2);
  });
});

describe("v21 fix round 1: the template skip and the PR-number scope (findings 5, 6)", () => {
  test("a clean pass whose red→green ran, then the next PR's skip, is a pass and a skip", () => {
    const sts = parseVerifyStatements(
      "verify pass (fix round 2): 0 findings, 0 defects — red→green 2/2. verify pass skipped: PR B is docs-only",
    );
    expect(sts.map((s) => s.skip)).toEqual([false, true]);
  });

  test("...and a full stop after red→green 0/0 ends the template too", () => {
    const sts = parseVerifyStatements(
      "verify pass (fix round 2): 0 findings, 0 defects — red→green 0/0. verify pass skipped: PR B is docs-only",
    );
    expect(sts.map((s) => s.skip)).toEqual([false, true]);
  });

  test("the template's own 0/0 with a note in brackets is still one skip", () => {
    const sts = parseVerifyStatements(
      "verify pass (fix round 4): 0 findings — red→green 0/0 (no new red; the test was green) — verify pass skipped: comments only",
    );
    expect(sts).toHaveLength(1);
    expect(sts[0]).toMatchObject({ skip: true, round: 4 });
  });

  test("`PR 626` scopes a round as the PR #626, not as a slice", () => {
    const [st] = parseVerifyStatements("verify pass (PR 626 fix round 1): 3 findings, 0 defects — merged.");
    expect(st).toMatchObject({ round: 1, findings: 3 });
    expect(normalizeVerifyScope(st!.scope)).toBe("#626");
    expect(normalizeVerifyScope("#626")).toBe("#626");
    const [big] = parseVerifyStatements("verify pass (PR 1234 fix round 1): 2 findings, 0 defects — merged.");
    expect(normalizeVerifyScope(big!.scope)).toBe("#1234");
  });

  test("a lowercase `pr a` is not a slice", () => {
    expect(parseVerifyStatements("verify pass (pr a fix round 2): 0 findings, 0 defects — merged.")).toEqual([]);
  });
});

describe("v21 fix round 1: class and rebuild checks counted as decisions (finding 2)", () => {
  const fx = (kind: "class-check" | "rebuild-check", quote: string, sec = 0, sessionId = "s1") => ({
    sessionId,
    kind,
    quote,
    timestamp: at(sec),
  });

  test("a class check restated in other words is one decision; another surface is another", () => {
    const l = ledger({
      fixLoopEvents: [
        fx("class-check", "**class check: round 3 on the mark-span safety guard — enumerating the state space.**", 0),
        fx("class-check", "**class check: round 3 on the mark-span guard — enumerated the state space** rather than patching.", 360),
        fx("class-check", "- **Fix-round verify:** … class check: round 3 on this surface — enumerated and closed.", 400),
        fx("class-check", "class check: round 3 on the DeltaTable decimal-comma context — enumerating the state space", 500),
      ],
    });
    expect(l.compliance.classChecks).toBe(2);
  });

  test("...and one surface either side of a merge is two decisions", () => {
    const l = ledger({
      merges: [merged(100, 7)],
      fixLoopEvents: [
        fx("class-check", "class check: round 3 on the rail row layout — enumerating the state space", 0),
        fx("class-check", "class check: round 3 on the rail filter — deferring to follow-up, merging", 200),
      ],
    });
    expect(l.compliance.classChecks).toBe(2);
  });

  test("a rebuild check is one decision per PR, round, D and S", () => {
    const l = ledger({
      fixLoopEvents: [
        fx("rebuild-check", "Rebuild check: PR 2 (#616) has 7 decisions, 0 slice-changing, so I'm patching rather than rebuilding.", 0),
        fx("rebuild-check", "All four #616 finders are in. Rebuild check: PR 2 — 7 decisions, 0 slice-changing — patching, because S = 0.", 1100),
        fx("rebuild-check", "Rebuild check: PR 6 — 3 decisions, S = 0. Patching because S = 0.", 1200),
        fx("rebuild-check", "Rebuild check: PR 6 — 3 decisions, S = 1 slice-changing. Rebuilding because the slice is wrong.", 1300),
        fx("rebuild-check", "Rebuild check: PR 6 — 5 decisions, S = 0. Patching because S = 0.", 1400),
        fx("rebuild-check", "rebuild check (fix round 1): 5 new decisions, 0 slice-changing — patching because S = 0.", 1500),
        fx("rebuild-check", "rebuild check (fix round 3): 5 decisions, 0 slice-changing — patching because S = 0.", 1600),
      ],
    });
    expect(l.compliance.rebuildChecks).toBe(6);
  });
});

/**
 * MARKERS v21 FIX ROUND 2 — the round-1 verify pass's three defects and one
 * risk, plus pins for the mutants that survived round 1. Fixtures are invented
 * shapes of the corpus cases named, not transcript lines.
 */
/**
 * The v21 recap round-order rule is deleted in v24 (issue #243, ruling C1): an
 * unscoped recap folds every round it restates, and the f6647009 shape keeps
 * its two PRs apart only when the lines state their scope.
 */
describe("v24: a recap folds what it restates; a stated scope keeps PRs apart (#243)", () => {
  const sv = (quote: string, sec: number) => ({ sessionId: "s1", quote, timestamp: at(sec) });
  const r1 = "**verify pass (fix round 1): 6 findings, 0 defects — red→green 1/1 — accepted.**";
  const s2a = "**verify pass (fix round 2): skipped — comments only.** Checked mechanically.";
  const s2b = "**verify pass skipped (fix round 2): comments only** — the commit touches one doc.";

  test("unscoped, the f6647009 recap folds the new skip into the merged PR's (v23 split it)", () => {
    const l = ledger({
      merges: [merged(40, 329)],
      verifyEvents: [sv(r1, 0), sv(s2a, 0), sv(r1, 14400), sv(r1, 14447), sv(s2b, 14447)],
    });
    expect(l.compliance.verifyRounds).toBe(2);
    expect(l.compliance.verifySkips).toBe(1);
  });

  test("scoped, the same session keeps both PRs' skips", () => {
    const l = ledger({
      merges: [merged(40, 329)],
      verifyEvents: [
        sv("**verify pass (#329 fix round 1): 6 findings, 0 defects — red→green 1/1 — accepted.**", 0),
        sv("**verify pass (#329 fix round 2): skipped — comments only.**", 0),
        sv("**verify pass (#331 fix round 1): 6 findings, 0 defects — red→green 1/1 — accepted.**", 14400),
        sv("**verify pass (#331 fix round 1): 6 findings, 0 defects — red→green 1/1 — accepted.**", 14447),
        sv("**verify pass (#331 fix round 2): skipped — comments only.**", 14447),
      ],
    });
    expect(l.compliance.verifyRounds).toBe(2);
    expect(l.compliance.verifySkips).toBe(2);
  });

  test("a recap of three folds all three, the out-of-order skip included", () => {
    const p1 = "verify pass (fix round 1): 4 findings, 1 defect — red→green 2/2 — fix round 2.";
    const p2 = "verify pass (fix round 2): 2 findings, 0 defects — red→green 1/1 — merging.";
    const s3 = "verify pass skipped (fix round 3): comments only";
    const l = ledger({
      merges: [merged(30, 10)],
      verifyEvents: [sv(p1, 0), sv(p2, 10), sv(s3, 20), sv(p1, 100), sv(p2, 110), sv(p1, 120), sv(p2, 120), sv(s3, 120)],
    });
    expect(l.compliance.verifyRounds).toBe(4);
    expect(l.compliance.verifySkips).toBe(1);
  });
});

describe("v21 fix round 2: the decision is the verb in the mandate's slot (finding 2)", () => {
  test.each([
    ["class-check", "class check: round 2 only, no enumeration needed."],
    ["rebuild-check", "rebuild check: PR 3 — 4 decisions, 0 slice-changing. Not patching yet: waiting for the fan-out."],
    // ...and a verb behind a LATER separator is not in the slot either.
    ["class-check", "class check: round 3 on the lexer — not yet; enumerating only if round 4 comes."],
  ] as const)("a negation or a promise states no decision: %p %p", (kind, line) => {
    expect(parseFixLoopStatement(kind, line)).toBeNull();
  });

  test.each([
    ["class check: runde 3 på samme flate — utsetter resten til egen sak", "defer"],
    ["class check: runde 3 på blokkeringstilstanden — enumererte tilstandsrommet", "enumerate"],
    ["class check: round 3 on the lexer — deferred to a follow-up, merging", "defer"],
  ] as const)("a stated class decision reads: %p", (line, decision) => {
    expect(parseFixLoopStatement("class-check", line)?.decision).toBe(decision);
  });

  test.each([
    ["Rebuild check: PR 4 — 3 decisions, S = 0, all in-slice. Patching because S = 0.", "patch", 0],
    ["Rebuild check: PR 6 — 3 decisions, S = 1 slice-changing, found by review: the rewrite is the defect. Rebuilding because the slice is wrong.", "rebuild", 1],
    ["Rebuild check: PR B — 9 decisions, 0 slice-changing (the cut replaces a refuted premise; the rest are choices the brief delegated) — patching.", "patch", 0],
  ] as const)("a stated rebuild decision reads: %p", (line, decision, s) => {
    expect(parseFixLoopStatement("rebuild-check", line)).toMatchObject({ decision, sliceChanging: s });
  });

  test("a surface keeps every content word it names", () => {
    const st = parseFixLoopStatement(
      "class-check",
      "class check: round 3 on the mark-span safety guard for the rail row layout and parser — enumerating",
    );
    expect(st?.surface).toEqual(["mark", "span", "safety", "guard", "rail", "row", "layout", "parser"]);
  });
});

describe("v21 fix round 2: fold rules and their windows, pinned (findings 4, 5)", () => {
  const fx = (kind: "class-check" | "rebuild-check", quote: string, sec = 0) => ({ sessionId: "s1", kind, quote, timestamp: at(sec) });
  const sv = (quote: string, sec: number) => ({ sessionId: "s1", quote, timestamp: at(sec) });

  test("two surfaces sharing one word are two class checks, with no merge between", () => {
    const l = ledger({
      fixLoopEvents: [
        fx("class-check", "class check: round 3 on the rail row layout — enumerating the state space", 0),
        fx("class-check", "class check: round 3 on the rail filter — deferring to follow-up, merging", 200),
      ],
    });
    expect(l.compliance.classChecks).toBe(2);
  });

  test("a line naming no surface folds into the round's surfaced check, either way round", () => {
    const named = "class check: round 3 on the lexer — enumerating the state space";
    const bare = "class check: round 3 — deferring to follow-up, merging";
    expect(ledger({ fixLoopEvents: [fx("class-check", named, 0), fx("class-check", bare, 60)] }).compliance.classChecks).toBe(1);
    expect(ledger({ fixLoopEvents: [fx("class-check", bare, 0), fx("class-check", named, 60)] }).compliance.classChecks).toBe(1);
  });

  test("an unconfirmed merge between two class checks of one surface does not split them", () => {
    const line = "class check: round 3 on the lexer — enumerating the state space";
    const l = ledger({
      merges: [ev("merge-cmd", 100, { prNumber: 7, mergeOk: 0 })],
      fixLoopEvents: [fx("class-check", line, 0), fx("class-check", line, 200)],
    });
    expect(l.merges[0]!.state).toBe("merge-unconfirmed");
    expect(l.compliance.classChecks).toBe(1);
  });

  test("a rebuild check's key carries its PR", () => {
    const l = ledger({
      fixLoopEvents: [
        fx("rebuild-check", "rebuild check: PR 2 — 4 decisions, 0 slice-changing — patching because S = 0.", 0),
        fx("rebuild-check", "rebuild check: PR 3 — 4 decisions, 0 slice-changing — patching because S = 0.", 60),
      ],
    });
    expect(l.compliance.rebuildChecks).toBe(2);
  });

  const a = "verify pass skipped: comments only — the last commit changes comments.";
  const b = "verify pass skipped: comments only — the diff is comments.";

  test("two sentence-opening round-less skips are one at 5 min apart and two one second later", () => {
    expect(ledger({ verifyEvents: [sv(a, 0), sv(b, 300)] }).compliance.verifySkips).toBe(1);
    expect(ledger({ verifyEvents: [sv(a, 0), sv(b, 301)] }).compliance.verifySkips).toBe(2);
  });

  // Fix round 1 batch 1: no window — the same reason, no merge between, is one skip.
  test("a round-naming skip with the round-less one's reason restates it at any distance", () => {
    const named = "verify pass skipped (fix round 2): comments only";
    expect(ledger({ verifyEvents: [sv(a, 0), sv(named, 1)] }).compliance.verifySkips).toBe(1);
    expect(ledger({ verifyEvents: [sv(a, 0), sv(named, 1201)] }).compliance.verifySkips).toBe(1);
    expect(ledger({ verifyEvents: [sv(a, 0), sv(named, 86_400)] }).compliance.verifySkips).toBe(1);
  });

  test("...and inside a recap block, which still folds its restated rounds", () => {
    const p1 = "verify pass (fix round 1): 4 findings, 1 defect — red→green 2/2 — fix round 2.";
    const p2 = "verify pass (fix round 2): 2 findings, 0 defects — red→green 1/1 — fix round 3.";
    const l = ledger({
      verifyEvents: [
        sv(p1, -600),
        sv(p2, -300),
        sv(a, 0),
        sv(p1, 2880),
        sv(p2, 2880),
        sv("verify pass skipped (fix round 3): comments only", 2880),
      ],
    });
    expect(l.compliance.verifySkips).toBe(1);
    expect(l.compliance.verifyRounds).toBe(2);
  });

  test("a restated round-less skip takes the restatement's words", () => {
    const r = dedupVerifyStatements([sv(a, 0), sv(b, 20)], []);
    expect(r.rounds).toHaveLength(1);
    expect(r.rounds[0]!.disposition).toBe(parseVerifyStatements(b)[0]!.disposition);
  });

  test.each([
    "Round 7 closed; verify pass skipped: comments only.",
    "Round 7 closed, verify pass skipped: comments only.",
  ])("a skip after a semicolon or a comma does not open a sentence: %p", (line) => {
    const l = ledger({ merges: [merged(100, 194)], verifyEvents: [sv(a, 0), sv(line, 200)] });
    expect(l.compliance.verifySkips).toBe(1);
  });
});

/**
 * ROUND-12 R12-1/R12-2 (markers v19): one repo, one key; a composition folds
 * into its merge at any delay; and a repo with no checkout here is confirmed
 * through `gh pr view`.
 */
describe("v19: keys, the composed fold, and the gh confirmation", () => {
  test("canonRepoKey folds <X>-worktrees/<name> onto a known <X>", () => {
    const known = new Set(["/src/huginn"]);
    expect(canonRepoKey("/src/huginn-worktrees/youtube-ingest", undefined, known)).toBe("/src/huginn");
    expect(canonRepoKey("/src/huginn-worktrees/youtube-ingest/", undefined, known)).toBe("/src/huginn");
    // Only the last segment: a directory inside the worktree is not the shape.
    expect(canonRepoKey("/src/huginn-worktrees/a/e2e", undefined, known)).toBe("/src/huginn-worktrees/a/e2e");
    // ...and the fold happens before the aliases, so a configured slug follows it.
    const aliases = repoAliasMap({ "RuneLind/huginn": "/src/huginn" });
    expect(canonRepoKey("/src/huginn-worktrees/x", aliases, repoFoldRoots(aliases, []))).toBe("/src/huginn");
  });

  test("a checkout dir and its slug are one key through repoPaths (meadow-muninn #3–#6)", () => {
    const aliases = repoAliasMap({ "example-org/meadow-muninn": "/acme/muninn-cloud" });
    const l = ledger({
      merges: [
        merged(0, 4, { repo: "/acme/muninn-cloud", project: "/muninn", sessionId: "a" }),
        merged(100, 5, { repo: "example-org/meadow-muninn", project: "/muninn", sessionId: "a" }),
      ],
      repoAliases: aliases,
    });
    expect(l.merges.map((m) => [m.repo, m.prNumber, m.repoKeyUnresolved])).toEqual([
      ["/acme/muninn-cloud", 5, false],
      ["/acme/muninn-cloud", 4, false],
    ]);
  });

  test("a composition whose merge ran in ANOTHER session folds into it, hours later", () => {
    const comp = ev("squash-composed", 0, {
      sessionId: "composer",
      prNumber: 6,
      toolUseId: "tu-c",
      repo: "/acme/muninn-cloud",
      project: "/muninn",
      quote: "Si fra om utløpt innlogging (#6)",
    });
    const cmd = merged(13 * 3600, 6, {
      sessionId: "merger",
      repo: "/acme/muninn-cloud",
      project: "/muninn",
      quote: `gh pr merge 6 --squash --subject "Si fra om utløpt innlogging (#6)"`,
    });
    const l = ledger({ merges: [comp, cmd] });
    expect(l.merges.map((m) => [m.sessionId, m.via, m.state])).toEqual([["merger", "merge-cmd", "merged"]]);
    // A composition with no merge command anywhere — a UI merge — stays its own row…
    expect(ledger({ merges: [comp] }).merges.map((m) => m.state)).toEqual(["composed-unconfirmed"]);
    // …and one keyed to ANOTHER repo is another PR.
    const other = merged(60, 6, { sessionId: "merger", repo: "/src/muninn", project: "/muninn" });
    expect(ledger({ merges: [comp, other] }).merges).toHaveLength(2);
  });

  test("a gh confirmation confirms a reworded subject loosely, on an explicit key too (v25, #244)", () => {
    const comp = (quote: string) =>
      ev("squash-composed", 0, { prNumber: 3523, toolUseId: "tu-c", repo: "example-org/meadow-api", quote });
    const confirm = (source?: "gh") => ({
      project: "example-org/meadow-api",
      prNumber: 3523,
      sha: "de3fc61",
      subject: "8307 Avvist vedtaksfatting (#3523)",
      confirmedAt: at(100),
      ...(source ? { source } : {}),
    });
    const reworded = comp("8307 Avvist vedtaksfatting i saken (#3523)");
    expect(ledger({ merges: [reworded], confirms: [confirm("gh")] }).merges[0]!.state).toBe("merged");
    // The `-R` key is no pass: an unrelated subject is another PR.
    const unrelated = comp("8307 Hand-edited squash subject (#3523)");
    expect(ledger({ merges: [unrelated], confirms: [confirm("gh")] }).merges[0]!.state).toBe("composed-unconfirmed");
    // A git row is still held to its subject exactly: a reused number in history.
    expect(ledger({ merges: [reworded], confirms: [confirm()] }).merges[0]!.state).toBe("composed-unconfirmed");
  });
});

describe("v19: merge confirmation through gh, for a repo with no checkout", () => {
  const slugOk = (oid = "de3fc6153d", title = "8307 Avvist vedtaksfatting") =>
    JSON.stringify({ state: "MERGED", mergedAt: "2026-10-01T13:53:11Z", mergeCommit: { oid }, title });

  test("ghSlugFor: a slug key, a repoUrls entry, then repoPaths read backwards", () => {
    const repoPaths = { "example-org/meadow-muninn": "/acme/muninn-cloud" };
    const repoUrls = { "/acme/meadow-api": "example-org/meadow-api" };
    expect(ghSlugFor("example-org/meadow-e2e-tests", repoPaths, repoUrls)).toBe("example-org/meadow-e2e-tests");
    expect(ghSlugFor("/acme/meadow-api", repoPaths, repoUrls)).toBe("example-org/meadow-api");
    expect(ghSlugFor("/acme/muninn-cloud", repoPaths, repoUrls)).toBe("example-org/meadow-muninn");
    expect(ghSlugFor("/acme/unknown", repoPaths, repoUrls)).toBeNull();
    // A null-prototype-free object must not answer `constructor`.
    expect(ghSlugFor("constructor", undefined, {})).toBeNull();
  });

  test("confirmationFromGh: MERGED with a merge commit, and nothing else", () => {
    const c = confirmationFromGh("example-org/meadow-api", 3523, slugOk(), "now");
    expect(c).toEqual({
      project: "example-org/meadow-api",
      prNumber: 3523,
      sha: "de3fc6153d",
      subject: "8307 Avvist vedtaksfatting (#3523)",
      confirmedAt: "now",
      source: "gh",
      mergedAt: "2026-10-01T13:53:11.000Z",
    });
    const open = JSON.stringify({ state: "OPEN", mergedAt: null, mergeCommit: null, title: "x" });
    expect(confirmationFromGh("a/b", 1, open, "now")).toBeNull();
    expect(confirmationFromGh("a/b", 1, "not json", "now")).toBeNull();
  });

  test("no checkout: the unconfirmed PRs of that repo are asked of gh, and only those", async () => {
    const written: LedgerConfirm[] = [];
    const asked: string[] = [];
    const report = await new MergeConfirmRefresher(0).refresh({
      sink: { upsertMergeConfirm: (c) => void written.push(c) },
      repos: ["/acme/meadow-e2e-tests"],
      repoPaths: { "example-org/meadow-e2e-tests": "/acme/meadow-e2e-tests" },
      unconfirmed: [
        { repo: "/acme/meadow-e2e-tests", prNumber: 358 },
        { repo: "/src/muninn", prNumber: 9 },
      ],
      sinceIso: at(0),
      isCheckout: () => false,
      runGit: async () => {
        throw new Error("git must not run for a repo with no checkout");
      },
      runGh: async (slug, pr) => {
        asked.push(`${slug}#${pr}`);
        return { ok: true, out: slugOk("b7c86028") };
      },
    });
    expect(asked).toEqual(["example-org/meadow-e2e-tests#358"]);
    expect(written.map((c) => [c.project, c.prNumber, c.sha, c.source])).toEqual([
      ["/acme/meadow-e2e-tests", 358, "b7c86028", "gh"],
    ]);
    expect(report.repos).toEqual([
      expect.objectContaining({ repo: "/acme/meadow-e2e-tests", via: "gh", slug: "example-org/meadow-e2e-tests", scanned: 1, confirmed: 1, skipped: null }),
    ]);
  });

  test("a repo WITH a checkout keeps the git path; one with no slug keeps its skip", async () => {
    let ghCalls = 0;
    const report = await new MergeConfirmRefresher(0).refresh({
      sink: { upsertMergeConfirm: () => {} },
      repos: ["/src/muninn", "/acme/nope"],
      repoPaths: { "/src/muninn": "/src/muninn" },
      unconfirmed: [
        { repo: "/src/muninn", prNumber: 9 },
        { repo: "/acme/nope", prNumber: 2 },
      ],
      sinceIso: at(0),
      isCheckout: (p) => p === "/src/muninn",
      runGit: async () => ({ ok: true, out: "a\x1fNine (#9)\x1e" }),
      runGh: async () => {
        ghCalls++;
        return { ok: true, out: slugOk() };
      },
    });
    expect(ghCalls).toBe(0);
    expect(report.repos.map((r) => [r.repo, r.skipped, r.via ?? "git"])).toEqual([
      ["/src/muninn", null, "git"],
      ["/acme/nope", "unresolved", "git"],
    ]);
  });

  test("gh calls are capped per refresh, and a not-merged PR waits before it is asked again", async () => {
    const asked: number[] = [];
    const prs = Array.from({ length: MERGE_CONFIRM_GH_MAX_CALLS + 3 }, (_, i) => i + 1);
    const refresher = new MergeConfirmRefresher(0);
    let now = Date.parse("2026-10-02T00:00:00Z");
    const opts = {
      sink: { upsertMergeConfirm: () => {} },
      repos: ["acme/x"],
      repoPaths: undefined,
      unconfirmed: prs.map((prNumber) => ({ repo: "acme/x", prNumber })),
      sinceIso: at(0),
      now: () => now,
      runGh: async (_slug: string, pr: number) => {
        asked.push(pr);
        return { ok: true, out: JSON.stringify({ state: "OPEN", mergedAt: null, mergeCommit: null }) };
      },
    };
    await refresher.refresh(opts);
    expect(asked).toEqual(prs.slice(0, MERGE_CONFIRM_GH_MAX_CALLS));
    // Ten minutes on: the open ones wait out their hour, the rest are asked.
    asked.length = 0;
    now += 10 * 60_000;
    await refresher.refresh(opts);
    expect(asked).toEqual(prs.slice(MERGE_CONFIRM_GH_MAX_CALLS));
    asked.length = 0;
    now += 61 * 60_000;
    await refresher.refresh(opts);
    expect(asked).toEqual(prs.slice(0, MERGE_CONFIRM_GH_MAX_CALLS));
  });

  test("a failing gh call is reported, and the confirmations before it are kept", async () => {
    const written: LedgerConfirm[] = [];
    const report = await new MergeConfirmRefresher(0).refresh({
      sink: { upsertMergeConfirm: (c) => void written.push(c) },
      repos: ["acme/x"],
      repoPaths: undefined,
      unconfirmed: [
        { repo: "acme/x", prNumber: 1 },
        { repo: "acme/x", prNumber: 2 },
      ],
      sinceIso: at(0),
      runGh: async (_s, pr) =>
        pr === 1 ? { ok: true, out: slugOk() } : { ok: false, out: "", error: "HTTP 502" },
    });
    expect(written.map((c) => c.prNumber)).toEqual([1]);
    expect(report.repos[0]).toMatchObject({ skipped: "gh-failed", confirmed: 1, error: "HTTP 502" });
  });

  test("the store lists unconfirmed merges by canonical key, and the gh row joins the ledger", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-ghconfirm-"));
    const store = new SqliteStore(join(dir, "gh.db"), { host: "mini" });
    try {
      const pe = (over: Partial<PipelineEvent>): PipelineEvent => ({
        host: "mini",
        sessionId: "s",
        uuid: `u-${over.toolUseId}`,
        toolUseId: "",
        seq: 0,
        timestamp: "2026-10-01T13:52:05.000Z",
        project: "/acme/meadow-e2e-tests",
        kind: "squash-composed",
        prNumber: null,
        repo: null,
        quote: "q",
        markersVersion: PIPELINE_MARKERS_VERSION,
        ...over,
      });
      store.upsertPipelineEvent(
        pe({ toolUseId: "tu1", prNumber: 3523, repo: "example-org/meadow-api", quote: "8307 Avvist (#3523)" }),
      );
      store.upsertPipelineEvent(pe({ toolUseId: "tu2", prNumber: 358, repo: "/acme/meadow-e2e-tests" }));
      store.upsertPipelineEvent(
        pe({ toolUseId: "tu3", kind: "merge-cmd", prNumber: 12, repo: "/acme/meadow-e2e-tests" }),
      );
      store.upsertPipelineEvent(pe({ toolUseId: "tu3", kind: "merge-ok", prNumber: 12 }));
      const aliases = repoAliasMap({ "example-org/meadow-e2e-tests": "/acme/meadow-e2e-tests" });
      expect(store.pipelineUnconfirmedPrs("2026-09-01T00:00:00Z", aliases)).toEqual([
        { repo: "/acme/meadow-e2e-tests", prNumber: 358 },
        { repo: "example-org/meadow-api", prNumber: 3523 },
      ]);
      store.upsertMergeConfirm({
        project: "example-org/meadow-api",
        prNumber: 3523,
        sha: "de3fc61",
        subject: "8307 Avvist vedtaksfatting (#3523)",
        confirmedAt: "2026-10-02T00:00:00Z",
        source: "gh",
      });
      expect(store.pipelineUnconfirmedPrs("2026-09-01T00:00:00Z", aliases)).toEqual([
        { repo: "/acme/meadow-e2e-tests", prNumber: 358 },
      ]);
      const l = buildPipelineLedger(store.pipelineLedgerInput("2026-09-01T00:00:00Z", {}));
      const row = l.merges.find((m) => m.prNumber === 3523)!;
      expect(row.state).toBe("merged");
      expect(row.confirm).toMatchObject({ sha: "de3fc61", source: "gh" });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * ROUND-12 PR A, FIX ROUND 1 — the cross-session fold and the gh subject rule.
 */
describe("v19 fix round 1: one canonical (repo, PR) is one merge", () => {
  const comp = (sec: number, over: Partial<LedgerEvent> = {}) =>
    ev("squash-composed", sec, {
      sessionId: "composer",
      prNumber: 6,
      toolUseId: "tu-c",
      repo: "/acme/x",
      project: "/acme/x",
      quote: "Ship it (#6)",
      ...over,
    });
  const gate = (sec: number, toolUseId: string, sessionId: string) =>
    ev("gate-review-floor", sec, {
      sessionId,
      toolUseId,
      quote: "# gate: Review floor: reviewed by code-reviewer",
    });
  const confirmed = { project: "/acme/x", prNumber: 6, sha: "abc", subject: "Ship it (#6)", confirmedAt: at(500) };

  test("a composition AFTER another session's landed merge folds into it too", () => {
    const l = ledger({
      merges: [
        merged(0, 6, { sessionId: "merger", repo: "/acme/x", project: "/acme/x" }),
        comp(60),
      ],
      confirms: [confirmed],
    });
    expect(l.merges.map((m) => [m.sessionId, m.via, m.state])).toEqual([["merger", "merge-cmd", "merged"]]);
  });

  test("a merge command that FAILED absorbs nothing: the UI merge keeps its row and gate", () => {
    // The failed attempt runs AFTER the composition, the order the first cut
    // dropped on.
    const failed = ev("merge-cmd", 120, { sessionId: "merger", prNumber: 6, repo: "/acme/x", project: "/acme/x" });
    const l = ledger({
      merges: [comp(0), failed],
      gates: [gate(0, "tu-c", "composer")],
      confirms: [confirmed],
    });
    const composed = l.merges.find((m) => m.via === "squash-composed");
    expect(composed).toMatchObject({ sessionId: "composer", state: "merged", gated: true, gateChannel: "command" });
  });

  test("an absorbed composition's gate is credited to an UNGATED merge row, command channel", () => {
    const l = ledger({
      merges: [merged(0, 6, { sessionId: "merger", toolUseId: "tu-m", repo: "/acme/x", project: "/acme/x" }), comp(60)],
      gates: [gate(60, "tu-c", "composer")],
      confirms: [confirmed],
    });
    expect(l.merges).toHaveLength(1);
    expect(l.merges[0]).toMatchObject({ sessionId: "merger", via: "merge-cmd", gated: true, gateChannel: "command" });
    expect(l.compliance.gatedByCommand).toBe(1);
  });

  test("...and never replaces the merge command's own gate of that kind", () => {
    const own = ev("gate-review-floor", 0, {
      sessionId: "merger",
      toolUseId: "tu-m",
      quote: "# gate: Review floor: own merge command",
    });
    const l = ledger({
      merges: [merged(0, 6, { sessionId: "merger", toolUseId: "tu-m", repo: "/acme/x", project: "/acme/x" }), comp(60)],
      gates: [own, gate(60, "tu-c", "composer")],
      confirms: [confirmed],
    });
    expect(l.merges[0]!.gates["gate-review-floor"]!.quote).toBe("# gate: Review floor: own merge command");
  });

  test("a moved compose gate does not stay in the composing session's prose pool", () => {
    // The composing session merges another PR with no gate of its own. The
    // absorbed composition's comment must not reach it by the clock.
    const l = ledger({
      merges: [
        comp(0),
        merged(30, 7, { sessionId: "composer", toolUseId: "tu-7", repo: "/acme/x", project: "/acme/x" }),
        merged(120, 6, { sessionId: "merger", toolUseId: "tu-m", repo: "/acme/x", project: "/acme/x" }),
      ],
      gates: [gate(0, "tu-c", "composer")],
    });
    const seven = l.merges.find((m) => m.prNumber === 7)!;
    expect(seven.gated).toBe(false);
  });

  // Fix round 2, F7: the key match alone is not one merge.
  const landedB = (sec: number, subject: string) =>
    merged(sec, 256, {
      sessionId: "merger",
      toolUseId: "tu-m",
      repo: "/src/muninn",
      project: "/src/muninn",
      quote: `gh pr merge 256 --squash --subject "${subject}"`,
    });
  const composedA = (sec: number, subject: string) =>
    ev("squash-composed", sec, {
      sessionId: "composer",
      prNumber: 256,
      toolUseId: "tu-c",
      repo: "/src/muninn",
      project: "/src/muninn",
      quote: subject,
    });

  test("a composition of ANOTHER PR under the same key is not absorbed, and its gate stays", () => {
    // Session B lands muninn #256 ungated; session A composes a different PR's
    // message under the same key 5 days later, gated.
    const l = ledger({
      merges: [landedB(0, "Add the thing (#256)"), composedA(5 * 86400, "Fix the console grid (#256)")],
      gates: [gate(5 * 86400, "tu-c", "composer")],
    });
    expect(l.merges.map((m) => [m.sessionId, m.via]).sort()).toEqual([
      ["composer", "squash-composed"],
      ["merger", "merge-cmd"],
    ]);
    expect(l.merges.find((m) => m.sessionId === "merger")!.gated).toBe(false);
  });

  test("the same subject absorbs within 14 days of the merge, either side, and not beyond", () => {
    const one = (compSec: number) =>
      ledger({ merges: [landedB(0, "Ship it (#256)"), composedA(compSec, "Ship it (#256)")] }).merges.length;
    expect(one(11 * 86400)).toBe(1);
    expect(one(-11 * 86400)).toBe(1);
    expect(one(13.9 * 86400)).toBe(1);
    expect(one(14.1 * 86400)).toBe(2);
    expect(one(-14.1 * 86400)).toBe(2);
  });

  test("a merge with no subject of its own absorbs on its confirmation loosely, git or gh (v25, #244)", () => {
    const bare = merged(0, 256, { sessionId: "merger", repo: "/src/muninn", project: "/src/muninn" });
    const conf = (subject: string, source?: "gh") => ({
      project: "/src/muninn",
      prNumber: 256,
      sha: "abc",
      subject,
      confirmedAt: at(10),
      ...(source ? { source } : {}),
    });
    const rows = (c: ReturnType<typeof conf>[]) =>
      ledger({ merges: [bare, composedA(600, "Ship the console grid (#256)")], confirms: c }).merges.length;
    expect(rows([])).toBe(2);
    expect(rows([conf("Ship the console grid (#256)")])).toBe(1);
    expect(rows([conf("Ship the console grid fix (#256)")])).toBe(1);
    expect(rows([conf("Ship the console grid fix (#256)", "gh")])).toBe(1);
    expect(rows([conf("Unrelated title (#256)")])).toBe(2);
    expect(rows([conf("Unrelated title (#256)", "gh")])).toBe(2);
  });

  // Fix round 2: the rule turns on where the KEY came from, not on its shape.
  // With the documented `repoPaths` aliases every EMPLOYER key is a path.
  const gh = (project: string, pr: number, title: string) => ({
    project,
    prNumber: pr,
    sha: "de3fc61",
    subject: `${title} (#${pr})`,
    confirmedAt: at(100),
    source: "gh" as const,
  });
  const navAliases = repoAliasMap({
    "example-org/meadow-api": "/acme/meadow-api",
    "example-org/meadow-docker-compose": "/acme/meadow-docker-compose",
  });

  test("gh confirms a FALLBACK-keyed composition whose subject is a shortened title (meadow-api #3508)", () => {
    // Session 34b78955: composed in meadow-api with no `cd`, no `-R`, no URL
    // — the key IS the session's project — and the title was cut to fit 72.
    const c = ev("squash-composed", 0, {
      prNumber: 3508,
      toolUseId: "tu-c",
      repo: "/acme/meadow-api",
      project: "/acme/meadow-api",
      quote: "8045 Start årsavregningskjøringen med år fra skattehendelser (#3508)",
    });
    const conf = gh("/acme/meadow-api", 3508, "8045 Start årsavregningskjøringen med år fra meadow-skattehendelser");
    const row = ledger({ merges: [c], confirms: [conf], repoAliases: navAliases }).merges[0]!;
    expect(row.state).toBe("merged");
  });

  test("gh holds an EVIDENCE-keyed composition to the loose check too (meadow-docker-compose #156, v25)", () => {
    // Session 12e8440b stood in meadow-e2e-tests and named docker-compose.
    const c = ev("squash-composed", 0, {
      prNumber: 156,
      toolUseId: "tu-c",
      repo: "/acme/meadow-docker-compose",
      project: "/acme/meadow-e2e-tests",
      quote: "NOJIRA Fjern Kotlin-default på tilordnetRessurs i oppgave-søk (#156)",
    });
    const state = (title: string) =>
      ledger({ merges: [c], confirms: [gh("/acme/meadow-docker-compose", 156, title)], repoAliases: navAliases })
        .merges[0]!.state;
    // The real title scores 0.947 against the composition.
    expect(state("NOJIRA Fjern Kotlin-default på tilordnetRessurs i mockens oppgave-søk")).toBe("merged");
    // A wrong explicit key (a stray `cd`, a view hint) is checked, not taken with another PR's sha.
    expect(state("Something else entirely")).toBe("composed-unconfirmed");
  });

  test("gh does NOT confirm a fallback-keyed composition with another repo's same-numbered PR", () => {
    // The F8 probe: the composition fell back to the session's project, and gh
    // answered for that repo's #3523, a different PR.
    const c = ev("squash-composed", 0, {
      prNumber: 3523,
      toolUseId: "tu-c",
      repo: "/acme/meadow-api",
      project: "/acme/meadow-api",
      quote: "8307 Avvist vedtaksfatting etterlater ikke resultattypen (#3523)",
    });
    const conf = gh("/acme/meadow-api", 3523, "Fikser mottak av SEDer som ikke behandles automatisk");
    const row = ledger({ merges: [c], confirms: [conf], repoAliases: navAliases }).merges[0]!;
    expect(row.state).toBe("composed-unconfirmed");
  });

  test("canonRepoKey folds <X>-worktrees/<name> only onto a KNOWN <X>", () => {
    expect(canonRepoKey("/src/muninn-bench-worktrees/a", undefined, new Set(["/src/muninn"]))).toBe(
      "/src/muninn-bench-worktrees/a",
    );
    expect(canonRepoKey("/src/huginn-worktrees/a", undefined, new Set(["/src/huginn"]))).toBe("/src/huginn");
  });

  test("canonRepoKey folds <X>-<suffix> onto the LONGEST known <X>", () => {
    const known = new Set(["/src/nm-ai", "/src/nm-ai-grocerybot"]);
    expect(canonRepoKey("/src/nm-ai-grocerybot-a-b", undefined, known)).toBe("/src/nm-ai-grocerybot");
    expect(canonRepoKey("/src/nm-ai-pr14", undefined, known)).toBe("/src/nm-ai");
  });

  // Sessions run in scratch directories, so every <X> here is a known project.
  const scratchAliases = repoAliasMap({ "example-org/app": "/tmp/app" });
  test.each([
    ["does not fold onto a scratch directory", "/private/tmp-x", undefined, "/private/tmp-x"],
    ["does not fold onto a project in /tmp", "/tmp/app-fix", undefined, "/tmp/app-fix"],
    ["does not fold onto a project in /var/folders", "/var/folders/ab/app-fix", undefined, "/var/folders/ab/app-fix"],
    ["folds onto a project in /tmp that is a configured checkout", "/tmp/app-fix", scratchAliases, "/tmp/app"],
    ["folds onto a project outside the scratch directories", "/src/app-fix", undefined, "/src/app"],
  ])("canonRepoKey: <X>-<suffix> %s", (_rule, key, aliases, expected) => {
    const known = new Set(["/private/tmp", "/tmp/app", "/var/folders/ab/app", "/src/app"]);
    expect(canonRepoKey(key, aliases, known)).toBe(expected);
  });
});

describe("v19 fix round 1: the gh path", () => {
  const open = JSON.stringify({ state: "OPEN", mergedAt: null, mergeCommit: null, title: "x" });

  test("no gh binary is its own skip, and the PR is asked again on the next refresh", async () => {
    let calls = 0;
    const asked: number[] = [];
    let now = Date.parse("2026-10-03T00:00:00Z");
    const refresher = new MergeConfirmRefresher(0);
    const opts = {
      sink: { upsertMergeConfirm: () => {} },
      repos: ["acme/x"],
      repoPaths: undefined,
      unconfirmed: [
        { repo: "acme/x", prNumber: 1 },
        { repo: "acme/x", prNumber: 2 },
      ],
      sinceIso: at(0),
      now: () => now,
      runGh: async (_slug: string, pr: number) => {
        calls++;
        asked.push(pr);
        return { ok: false, out: "", notFound: true, error: "gh not found" };
      },
    };
    const first = await refresher.refresh(opts);
    expect(first.repos[0]).toMatchObject({ skipped: "gh-not-found", scanned: 0, error: "gh not found" });
    // One probe, not one per PR.
    expect(calls).toBe(1);
    now += 10 * 60_000;
    await refresher.refresh(opts);
    expect(calls).toBe(2);
    // ...and the probe is the SAME PR again, well inside the retry window:
    // "no binary" held nothing back (fix round 2).
    expect(asked).toEqual([1, 1]);
  });

  test("spawnGhPrView with no gh binary answers notFound, without spawning", async () => {
    const res = await spawnGhPrView("acme/x", 1, null);
    expect(res).toMatchObject({ ok: false, notFound: true });
    expect(res.error).toContain("/opt/homebrew/bin/gh");
  });

  test("resolveGhBinary: PATH first, then the Homebrew paths", () => {
    expect(resolveGhBinary(() => "/x/gh", () => true)).toBe("/x/gh");
    expect(resolveGhBinary(() => null, (p) => p === "/usr/local/bin/gh")).toBe("/usr/local/bin/gh");
    expect(resolveGhBinary(() => null, (p) => p === "/opt/homebrew/bin/gh")).toBe("/opt/homebrew/bin/gh");
    expect(resolveGhBinary(() => null, () => false)).toBeNull();
    // Both Homebrew paths present: Apple silicon's first (fix round 2).
    expect(resolveGhBinary(() => null, () => true)).toBe("/opt/homebrew/bin/gh");
  });

  test("the budget goes to the newest PRs across repos, and the rest are reported deferred", async () => {
    const asked: string[] = [];
    // Newest first, as the store hands them over; `acme/a` sorts first by key
    // and holds only OLD PRs.
    const unconfirmed = [
      ...Array.from({ length: MERGE_CONFIRM_GH_MAX_CALLS }, (_, i) => ({ repo: "acme/z", prNumber: 100 + i })),
      ...Array.from({ length: 3 }, (_, i) => ({ repo: "acme/a", prNumber: i + 1 })),
    ];
    const report = await new MergeConfirmRefresher(0).refresh({
      sink: { upsertMergeConfirm: () => {} },
      repos: ["acme/a", "acme/z"],
      repoPaths: undefined,
      unconfirmed,
      sinceIso: at(0),
      runGh: async (slug, pr) => {
        asked.push(`${slug}#${pr}`);
        return { ok: true, out: open };
      },
    });
    expect(asked).toEqual(unconfirmed.slice(0, MERGE_CONFIRM_GH_MAX_CALLS).map((u) => `${u.repo}#${u.prNumber}`));
    const a = report.repos.find((r) => r.repo === "acme/a")!;
    expect(a).toMatchObject({ scanned: 0, deferred: 3 });
    expect(formatConfirmLine(a)).toBe("`acme/a` — 3 PRs deferred (budget) on acme/a (no checkout here)");
  });
});

describe("a composed subject against the PR that landed", () => {
  const API = "/acme/meadow-api";
  const compose = (quote: string) =>
    ev("squash-composed", 0, { prNumber: 7, toolUseId: "tu-c", repo: API, project: API, quote });

  test.each([
    // 3 shared words of 8 and 8: 6/16 = 0.375.
    ["at 0.375 confirms", "Fix grid layout on narrow screens right now (#7)", "Fix grid overflow on small phones and tablets", "merged"],
    // 1 shared word of 3 and 3: 2/6 = 0.33. The (#7) is not a word.
    ["at 0.33 does not confirm", "Add retry logic (#7)", "Add cache layer (#7)", "composed-unconfirmed"],
  ])("the limit is a word overlap of 0.37: a gh title %s", (_rule, quote, title, state) => {
    const l = ledger({
      merges: [compose(quote)],
      confirms: [{ project: API, prNumber: 7, sha: "de3fc61", subject: title, confirmedAt: at(100), source: "gh" }],
    });
    expect(l.merges.map((m) => m.state)).toEqual([state as (typeof l.merges)[number]["state"]]);
  });

  const HOUR = 3600;
  test.each([
    ["24 h after the compose moves the row to its repo", 24 * HOUR, "/acme/meadow-web"],
    ["over 24 h after the compose leaves the row's repo", 24 * HOUR + 1, API],
    ["1 h before the compose moves the row to its repo", -HOUR, "/acme/meadow-web"],
    ["over 1 h before the compose leaves the row's repo", -HOUR - 1, API],
  ])("a PR that landed %s", (_when, landedSec, repo) => {
    const subject = "8358 Fiks logging (#7)";
    const l = ledger({
      merges: [compose(subject)],
      repoAliases: repoAliasMap({ "example-org/meadow-api": API, "example-org/meadow-web": "/acme/meadow-web" }),
      exportedMerges: [
        {
          slug: "example-org/meadow-web",
          prNumber: 7,
          mergedAt: at(landedSec),
          sha: "abc125",
          subject,
          host: "macpro",
          listedAt: at(landedSec + 600),
        },
      ],
    });
    expect(l.merges.find((m) => m.via === "squash-composed")!.repo).toBe(repo);
  });
});
