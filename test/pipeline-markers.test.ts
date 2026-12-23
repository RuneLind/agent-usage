// The marker contract: what the two pipeline sinks extract, and — mostly — what
// they must NOT.
//
// The fixture tree under `test/fixtures/pipeline/` is written for this suite and
// carries one of every marker kind plus the false-positive classes the design is
// built around:
//
//   * `handoff.jsonl` — the clipboard HANDOFF prompt this same pipeline mandates
//     copying, quoting PR numbers in its prose, and a pbcopy that PIPES rather
//     than composes with the subject quoted beside it. Neither is a squash.
//   * `docs.jsonl` — a mimir-editing session: marker text inside `Edit`/`Write`
//     payloads (zero events, ever) and marker prose in an assistant turn (rows,
//     but no merge in the session, so the ledger views will not count them).
//   * `ship.jsonl`'s `s-quoted` — a merge verb inside a quoted `--body` argument
//     and another inside a heredoc body. Neither is a command.
//   * `ship.jsonl`'s `s-fail` — a merge whose piped result states a failure the
//     exit status lost. The command stands, unconfirmed.
//   * a non-reviewer subagent whose report states a findings count, which is not
//     a review run.
//
// One file is the exception to "written for this suite": `pr119.jsonl` is two
// entries of session ca087aa2 copied VERBATIM out of the corpus — the compound
// `gh pr create … && gh pr merge --squash --subject "… (#119)"` that the round-6
// audit found reported as silently unreviewed, with its real tool_result beside
// it. A hand-written approximation of that command is exactly what the bug got
// past; the real bytes cannot be wrong about the shape.
//
// Every number in the phrase-shape comments came from the local transcript
// corpus (see `PIPELINE_CORPUS_MEASURED`); the ones that are cheap to re-take
// are listed in the PR body rather than asserted here, because this suite has to
// pass on a machine with no corpus at all.

import { expect, test, describe } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UsageScanner, knownRepoTest, makeScanner, type RootConfig } from "../src/scan";
import { rootsFromConfig, type SyncConfig } from "../src/config";
import { SqliteStore } from "../src/store";
import {
  CAMPAIGN_SKILL_TYPED_RE,
  CI_PAUSED_RE,
  mergeVerbsOf,
  isCampaignSkill,
  PIPELINE_MARKERS_VERSION,
  PROSE_GATE_MARKERS,
  SQUASH_SUBJECT_RE,
  newPipelineScanState,
  pipelineEventsFromEntry,
  isReviewLaunchPrompt,
  isReviewLaunch,
  isReviewerTranscriptHead,
  legacyReviewLaunchPrompt,
  CLAUDE_REVIEWER_TYPE_CUTOFF,
  addReviewerActivity,
  bashExecutes,
  launchPrRef,
  launchPrRefs,
  LAUNCH_REF_SEQ_STRIDE,
  reviewerActivityOf,
  parseVerdict,
  reportShowsExecution,
  reviewRunFromEntry,
  reviewRunSupersedes,
  subjectPrNumber,
  reviewTargetLines,
  codeReviewArgsTarget,
  typedReviewArgs,
  subagentMeta,
  type PipelineEvent,
  type PipelineEventKind,
} from "../src/pipeline-markers";
import {
  parseFixLoopStatement,
  parseVerifyStatements,
} from "../src/pipeline-ledger";
import gateShapes from "./fixtures/gate-shapes.json";

const CU = "/Users/rune/source/private/claude-usage";
/** A minute before the v35 reviewer-type cut-off: the frozen v34 classifier's side, pinned to the constant. */
const BEFORE_TYPE_CUTOFF = new Date(Date.parse(CLAUDE_REVIEWER_TYPE_CUTOFF) - 60_000).toISOString();
const MIMIR = "/Users/rune/source/private/mimir";
const root = join(import.meta.dir, "fixtures", "pipeline");
const isProjectRoot = (p: string) => p === CU || p === MIMIR;
const hosted: RootConfig = { dir: root, host: "h" };

// ONE scan for the whole suite: the fixture tree is read-only and the scanner is
// pure over it, so re-scanning per test bought nothing but wall time.
const scanned = new UsageScanner({ isProjectRoot });
scanned.scan([hosted]);
const events = [...scanned.pipelineEvents.values()];
const inSession = (id: string) => events.filter((e) => e.sessionId === id);

/** Every event, as `uuid:kind`, in a stable order. */
const keysOf = (evs: Iterable<PipelineEvent>) =>
  [...evs].map((e) => `${e.uuid}:${e.kind}`).sort();

describe("pipeline marker events", () => {
  test("a merge-shaped session yields one row per marker, tool ids and all", () => {
    const ship = inSession("p_ship");
    expect(keysOf(ship)).toEqual([
            "s-block:merge-cmd",
      "s-block:squash-composed",
      "s-block:verb-flags",
      "s-blockok:merge-ok",
      "s-body:ci-paused",
      "s-cd:merge-cmd",
      "s-cd:verb-flags",
      "s-close:gate-closing",
      "s-close:triviality",
      "s-closingdash:gate-closing",
      "s-closingdash:gate-split-check",
      "s-closingdash:gate-verify",
      "s-compressed:ci-paused",
      "s-compressed:gate-campaign",
      "s-compressed:gate-split-check",
      "s-curly:gate-campaign",
      "s-curly:gate-split-check",
      "s-curlyspace:gate-campaign",
      "s-curlyspace:gate-split-check",
      "s-elision:gate-review-floor",
      "s-elision:triviality",
      "s-enum:gate-closing",
      "s-enum:gate-review-floor",
      "s-fail:merge-cmd",
      "s-fail:verb-flags",
      "s-floordash:gate-review-floor",
      "s-floordash:gate-verify",
      "s-gate:ceremony-check",
      "s-gate:gate-campaign",
      "s-gate:gate-split-check",
      "s-gplaunch:review-launch",
      "s-launch:review-launch",
      "s-maskgate:merge-cmd",
      "s-maskgate:verb-flags",
      "s-maskverb:merge-cmd",
      "s-maskverb:verb-flags",
      "s-merge:merge-cmd",
      "s-merge:verb-flags",
      "s-mergeok:merge-ok",
      "s-possessive:gate-review-floor",
      "s-possessive:triviality",
      "s-semi:merge-cmd",
      "s-semi:verb-flags",
      "s-skill:campaign-skill",
      "s-skilltyped:campaign-skill",
      "s-squash:squash-composed",
      "s-tilde:merge-cmd",
      "s-tilde:verb-flags",
      "s-tildebare:merge-cmd",
      "s-tildebare:verb-flags",
      "s-tildequoted:merge-cmd",
      "s-tildequoted:verb-flags",
      "s-tildequotedafter:merge-cmd",
      "s-tildequotedafter:verb-flags",
      "s-tildequotedrest:merge-cmd",
      "s-tildequotedrest:verb-flags",
      "s-tildeuser:merge-cmd",
      "s-tildeuser:verb-flags",
      "s-typed:review-typed",
      "s-typedtag:review-typed",
      "s-verbwins:merge-cmd",
      "s-verbwins:verb-flags",
      "s-verifydash:gate-campaign",
      "s-verifydash:gate-split-check",
      "s-verifydash:gate-verify",
    ]);
    const one = (uuid: string, kind: string) =>
      ship.find((e) => e.uuid === uuid && e.kind === kind)!;

    // A BARE `gh pr merge` names no PR, and this one is out of the ONE scope
    // that may read a number elsewhere in the command: there is no `gh pr create`
    // beside it, so it is not the create&&merge shape and its number stays null
    // for the view to resolve. (Inside that shape the merge's own `--subject`
    // supplies it — `s-verbwins` below and `subjectPrNumber`. Nowhere else does
    // the extractor take a number out of the rest of the command.)
    expect(one("s-merge", "merge-cmd")).toMatchObject({
      prNumber: null,
      toolUseId: "tu_bare",
      repo: CU,
      host: "h",
      markersVersion: PIPELINE_MARKERS_VERSION,
    });
    // ...and where BOTH sources exist, the VERB wins — the subject is a fallback
    // for a verb that named nothing, never a correction of one that did. Asserted
    // on the EVENT and not just the regex: the precedence is a ternary in
    // `pipelineEventsFromEntry`, and a swapped one reads `(#999)` here.
    expect(one("s-verbwins", "merge-cmd")).toMatchObject({
      prNumber: 113,
      toolUseId: "tu_verbwins",
    });
    // The result half is a DIFFERENT entry, joined on tool_use_id. Its own text
    // says nothing ("(Bash completed with no output)" is 50 of 211 real merge
    // results), which is exactly why the pairing is by id.
    expect(one("s-mergeok", "merge-ok")).toMatchObject({
      toolUseId: "tu_bare",
      prNumber: null,
    });
    // `PR N/M` in a campaign gate is the campaign INDEX, not a GitHub number.
    expect(one("s-gate", "gate-campaign").prNumber).toBe(3);

    // THE TYPED /code-review, in both of the CLI's envelope shapes — the one
    // marker read out of a user entry, and the reason 5 real merges scored
    // unreviewed once the CLI stopped emitting `<command-name>`.
    expect(one("s-typed", "review-typed").quote).toBe("/code-review medium");
    expect(one("s-typedtag", "review-typed").quote).toContain("<command-name>/code-review");
    // ...and a sentence that merely names it is not the user typing it. The
    // injected CLAUDE.md text says "You type `/code-review`" verbatim.
    expect(ship.some((e) => e.uuid === "s-typedprose")).toBe(false);

    // ONE Bash block that composes the subject and then merges IN ANOTHER REPO.
    // Both events must name mimir: the merge command used to be handed the
    // offset of the `&` the regex consumed, which cut the `cd`'s terminating
    // `&&` in half and left the row pointing at the session's own project. The
    // ledger then read one merge as two, one holding the verdicts and the other
    // holding the alarm (session 05c4a046, mimir#3).
    expect(one("s-block", "merge-cmd")).toMatchObject({
      prNumber: 3,
      repo: MIMIR,
      toolUseId: "tu_block",
    });
    expect(one("s-block", "squash-composed")).toMatchObject({
      prNumber: 3,
      repo: MIMIR,
      toolUseId: "tu_block",
    });
    // ...and the SEMICOLON spelling of that same `cd` keys to the SAME repo,
    // which is the whole of R7-3a: `cd <repo>; gh pr merge …` used to key the
    // row to `…/mimir;`, a repo distinct from `…/mimir` in every group-by the
    // ledger does (5 such keys, 25 rows, production 2026-08-25). The `&&` twin
    // above never showed it because the space in front of `&&` stops the
    // unquoted path one character early — see `LEADING_CD_RE`. Asserted as
    // EQUALITY with `MIMIR` rather than as "no trailing `;`": the failure is two
    // keys for one repo, so the fixture that proves it fixed is the one that
    // shows both spellings landing on the same string.
    expect(one("s-semi", "merge-cmd")).toMatchObject({
      prNumber: 4,
      repo: MIMIR,
      toolUseId: "tu_semi",
    });
    expect(one("s-semi", "merge-cmd").repo).toBe(one("s-block", "merge-cmd").repo);
    // ...and the TILDE spelling of the same `cd` keys to the same repo too
    // (R8-5): `cd ~/source/private/claude-usage && gh pr merge 179 …` from a
    // muninn session filed claude-usage #179 as a muninn merge in the round-8
    // window — `LEADING_CD_RE` was absolute-paths-only, so the `~` form fell
    // through to the session's own project. `~` IS normalizable here: the home
    // prefix is read off the entry's own project path (the fallback), not
    // guessed — see `mergeRepo`.
    expect(one("s-tilde", "merge-cmd")).toMatchObject({
      prNumber: 7,
      repo: MIMIR,
      toolUseId: "tu_tilde",
    });
    // A BARE `cd ~` is the same principle with an empty rest: the shell went
    // home, so the row does NOT key to the absolute `cd` before it — that
    // directory was left, and reporting it would be affirmatively wrong.
    // Fix-round 1: the first cut matched only `~/…`, so bare `~` silently
    // survived an earlier `cd` the shell had already left.
    //
    // WHERE IT LANDS INSTEAD MOVED IN v12, from `/Users/rune` to the entry's own
    // project. Home is the mis-key R9-5 is about: a directory holding a dozen
    // checkouts, which names no repository, confirms against no git history and
    // folds with nothing — and it is a strict PARENT of the session's project,
    // so `mergeRepo` resolves it to the project the same way it resolves
    // `cd /Users/rune/source/private` for muninn #513. The v10 property this
    // fixture was written for is untouched: the answer is still not MIMIR.
    expect(one("s-tildebare", "merge-cmd")).toMatchObject({
      prNumber: 4,
      repo: CU,
      toolUseId: "tu_tildebare",
    });
    expect(one("s-tildebare", "merge-cmd").repo).not.toBe(MIMIR);
    // A QUOTED tilde is NOT expanded by bash — `cd "~/x"` fails and the merge
    // really runs wherever the session already was — so the extractor must NOT
    // read it as a repo. Fix-round 1: the first cut modeled the quoted
    // spellings as expandable, keying a row to a directory no shell entered.
    expect(one("s-tildequoted", "merge-cmd")).toMatchObject({
      prNumber: 8,
      repo: CU,
      toolUseId: "tu_tildequoted",
    });
    // ...and a quoted tilde AFTER an absolute `cd` keeps the absolute one:
    // the quoted `cd` fails, so the shell is still standing in the first
    // directory. This is the case that separates "quoted tilde matches no
    // alternative" (correct) from "quoted tilde matches and clears" — a
    // mutant that re-adds the quoted group without wiring it survives the
    // fallback-only fixture above but dies here.
    expect(one("s-tildequotedafter", "merge-cmd")).toMatchObject({
      prNumber: 9,
      repo: MIMIR,
      toolUseId: "tu_tildequotedafter",
    });
    // `cd ~user/…` is a tilde word this extractor can NEVER expand (whether
    // the user exists is unknowable from a transcript), so it takes the
    // unexpandable-tilde rule: it CLEARS the earlier absolute `cd` and the
    // row lands on the fallback — never on a fabricated `/Users/<u><user>`
    // splice, and never on the directory the shell already left. Fix-round 2:
    // the first cut matched no alternative here, silently keeping the
    // earlier `cd`, and the tilde/tilde-user boundary was a surviving mutant.
    expect(one("s-tildeuser", "merge-cmd")).toMatchObject({
      prNumber: 23,
      repo: CU,
      toolUseId: "tu_tildeuser",
    });
    // An expandable tilde remainder must be QUOTE-FREE (fix-round 3's class
    // rule): `cd ~/'source'/private/mimir` really enters the clean directory,
    // but splicing the raw remainder minted the quote-polluted key
    // `/Users/rune/'source'/private/mimir` — a distinct twin of the clean
    // repo in every ledger group-by, the exact class the separator rule
    // exists for. Stripping bash quoting is not this extractor's job, so the
    // quoted-remainder forms take the unexpandable clear instead.
    expect(one("s-tildequotedrest", "merge-cmd")).toMatchObject({
      prNumber: 31,
      repo: CU,
      toolUseId: "tu_tildequotedrest",
    });
    // The PR under review lives in the launch PROMPT and nowhere else — the
    // description `agent_links` stores is capped at 80 chars and says
    // "review:correctness".
    expect(one("s-launch", "review-launch")).toMatchObject({
      prNumber: 77,
      toolUseId: "tu_rev",
    });
    // ...and the `Read` of CLAUDE.md in that same entry contributes nothing,
    // though the file it reads contains every phrase in the contract.
    expect(ship.filter((e) => e.toolUseId === "tu_read")).toEqual([]);
    // A gate sentence composed into a PR BODY is still the session stating it,
    // and carries the Bash block's id — unlike the same sentence written into a
    // docs page, which is the editing-the-rules class (see `docs.jsonl`).
    expect(one("s-body", "ci-paused")).toMatchObject({ toolUseId: "tu_body" });
    // A subject that OPENS a heredoc body is the composed message; the same
    // number quoted inside the body's prose is not.
    expect(one("s-squash", "squash-composed")).toMatchObject({
      prNumber: 114,
      quote: "Record what the shipping pipeline did (#114)",
    });
  });

  test("tilde expansion reads its home off the entry's own project", () => {
    // The two edges of HOME_PREFIX_RE, each in its own fixture session
    // (fix-round 1 of the v10 change; both pins came from the review's
    // surviving mutations M2 and M3).
    //
    // A SHALLOW home project: the session's project is exactly `/Users/rune`
    // (396 real transcript files sit in that bucket). The first cut's
    // lookahead demanded a component after the username, so exactly this
    // fallback yielded no home and the misattribution v10 exists to fix
    // stayed unfixed.
    const shallow = inSession("p_shallow");
    expect(keysOf(shallow)).toEqual(["s-shallowhome:merge-cmd", "s-shallowhome:verb-flags"]);
    expect(shallow[0]!).toMatchObject({
      prNumber: 10,
      repo: MIMIR,
      toolUseId: "tu_shallowhome",
    });
    // A NON-HOME project root: `/opt/work/repo` carries no `/Users|/home`
    // prefix, so the `cd ~/…` is unexpandable — and it CLEARS the absolute
    // `cd` before it (the shell really did leave that directory), landing the
    // row on the fallback rather than on a repo the merge never ran in.
    const optwork = inSession("p_optwork");
    expect(keysOf(optwork)).toEqual(["s-noclearhome:merge-cmd", "s-noclearhome:verb-flags"]);
    expect(optwork[0]!).toMatchObject({
      prNumber: 5,
      repo: "/opt/work/repo",
      toolUseId: "tu_noclearhome",
    });
  });

  test("a quoted string cannot open the create scope, escapes and all", () => {
    // `maskQuoted` desynced on a BACKSLASH-ESCAPED quote: it closed the span
    // at the `\"` and re-opened at the next one, so the ` ; gh pr create --fill `
    // that is TEXT inside one double-quoted argument came out unmasked, satisfied
    // the create&&merge scope gate, and numbered this merge 118 off a
    // reference-shaped subject. 69 of the corpus's 771 merge-bearing commands
    // contain a real `\"`, so this is the fail-OPEN direction on a live shape.
    expect(inSession("p_ship").find((e) => e.uuid === "s-maskgate")).toMatchObject({
      kind: "merge-cmd",
      toolUseId: "tu_maskgate",
      prNumber: null,
    });
  });

  test("the merge VERB is located on the masked view, not on the raw command", () => {
    // `GH_PR_MERGE_RE.exec(outside)` ran on the RAW command, so the first match
    // could be a merge verb inside a quoted string — command position is a
    // character class and an embedded newline is in it. The row was then written
    // for the fake verb, took the fake `--subject`'s number (42), and the real
    // `gh pr merge --squash` at the end of the command was never seen at all.
    const masked = inSession("p_ship").find((e) => e.uuid === "s-maskverb")!;
    expect(masked).toMatchObject({ kind: "merge-cmd", prNumber: null });
    // ...and the quote is centred on the REAL verb: the last stage, not the echo.
    expect(masked.quote.endsWith("gh pr merge --squash")).toBe(true);
  });

  test("a reviewer is one by AGENT TYPE or by the shape of its brief", () => {
    const ship = inSession("p_ship");
    // `general-purpose` with a brief opening as the verify template: after
    // `CLAUDE_REVIEWER_TYPE_CUTOFF` (ruling D6) the template's opener is the
    // only shape that makes a review.
    expect(ship.find((e) => e.uuid === "s-gplaunch")).toMatchObject({
      kind: "review-launch",
      toolUseId: "tu_gprev",
      prNumber: 78,
    });
    // ...and the two neighbouring classes that must NOT be reviews: a
    // `/plan-review-loop` dispatch (99 of them in the same window) reviews a
    // PLAN, and an implementer APPLYING a review's findings is the thing being
    // reviewed. Both name "review" in their opening sentence.
    expect(ship.filter((e) => e.uuid === "s-planreview")).toEqual([]);
  });

  test("a fable-orchestrate invocation is recorded in BOTH shapes", () => {
    const ship = inSession("p_ship");
    // The skill TAG sees only the first of these — a span closes one line after
    // it opens, and a typed slash command's user entry carries no usage row to
    // tag at all. 6 of the 21 campaign sessions in the audit window are typed.
    expect(ship.find((e) => e.uuid === "s-skill")).toMatchObject({
      kind: "campaign-skill",
      toolUseId: "tu_skill",
    });
    expect(ship.find((e) => e.uuid === "s-skilltyped")?.kind).toBe("campaign-skill");
    // A different skill is not a campaign, and a sentence NAMING the campaign
    // skill is a plan to run one — the same distinction `review-typed` draws.
    expect(ship.some((e) => e.toolUseId === "tu_skill2")).toBe(false);
    expect(ship.some((e) => e.uuid === "s-skillprose")).toBe(false);
  });

  test("...whatever prefix the install gives the skill's invocation name", () => {
    // A skill's NAME is not its identity: the same skill arrives as
    // `/fable-orchestrate`, `/plugin:fable-orchestrate` or a directory-scoped
    // `apps/web:fable-orchestrate` depending on how it is installed, and an
    // exact-string match turns every campaign run through a re-install into an
    // ad-hoc session. 33 of 33 in the corpus are the bare spelling today.
    expect(CAMPAIGN_SKILL_TYPED_RE.test("<command-name>/fable-orchestrate</command-name>")).toBe(true);
    expect(
      CAMPAIGN_SKILL_TYPED_RE.test("<command-name>/plugin:fable-orchestrate</command-name>"),
    ).toBe(true);
    expect(
      CAMPAIGN_SKILL_TYPED_RE.test("<command-name>/Fable-Orchestrate</command-name>"),
    ).toBe(true);
    expect(CAMPAIGN_SKILL_TYPED_RE.test("<command-name>/fable-orchestrator</command-name>")).toBe(
      false,
    );
    expect(isCampaignSkill("fable-orchestrate")).toBe(true);
    expect(isCampaignSkill("plugin:fable-orchestrate")).toBe(true);
    expect(isCampaignSkill("fable-orchestrate-lite")).toBe(false);
    expect(isCampaignSkill(undefined)).toBe(false);
  });

  test("the mandated compressed campaign line states three gates on one line", () => {
    // The R5-1 form puts the split check and the CI-paused clause MID-line, so
    // the line-opening anchor sees only the campaign gate. Without the mid-line
    // re-scan a fully compliant campaign scores a 100% split-check violation.
    const line = inSession("p_ship").filter((e) => e.uuid === "s-compressed");
    expect(line.map((e) => e.kind).sort()).toEqual([
      "ci-paused",
      "gate-campaign",
      "gate-split-check",
    ]);
    // All three sit at the same seq — `kind` is what keeps them apart in the
    // key, and a replay lands them at the same seq again, which is what makes
    // insert-if-absent idempotent.
    expect(new Set(line.map((e) => e.seq)).size).toBe(1);
    expect(line.find((e) => e.kind === "gate-campaign")!.prNumber).toBe(4);
  });

  test("the closing gate carries the same clauses — the PR-per-session form", () => {
    // The dominant campaign shape since 2026-08 is ONE combined line at the
    // merge, and it joins its clauses with em dashes as often as semicolons.
    // Before CLOSING_INLINE_CLAUSES the em-dash form of a fully compliant
    // closing gate recorded neither its split check nor its verify.
    const line = inSession("p_ship").filter((e) => e.uuid === "s-closingdash");
    expect(line.map((e) => e.kind).sort()).toEqual([
      "gate-closing",
      "gate-split-check",
      "gate-verify",
    ]);
  });

  test("the review floor carries the verify clause — the ad-hoc one-line form", () => {
    const line = inSession("p_ship").filter((e) => e.uuid === "s-floordash");
    expect(line.map((e) => e.kind).sort()).toEqual([
      "gate-review-floor",
      "gate-verify",
    ]);
  });

  test("a curly-quoted rule paste inside a campaign line mints no verify", () => {
    // `quoteOpenBefore` counted only straight quotes, and the clause fallback
    // is what exposed it: “verify pass (fix round N): X findings” inside a real
    // campaign gate line minted a verify row for a rule being QUOTED. The
    // split check AFTER the closing ” still mints — the depth is balanced.
    const line = inSession("p_ship").filter((e) => e.uuid === "s-curly");
    expect(line.map((e) => e.kind).sort()).toEqual([
      "gate-campaign",
      "gate-split-check",
    ]);
    // ...and the SPACE-inside-quotes form (`“ verify pass … ”`) is the one
    // path only `quoteOpenBefore`'s curly-depth counter can refuse — the
    // prefix class sees a space there, not the quote. This row is what makes
    // that counter a pinned guard: mutate it away and this fails.
    const spaced = inSession("p_ship").filter((e) => e.uuid === "s-curlyspace");
    expect(spaced.map((e) => e.kind).sort()).toEqual([
      "gate-campaign",
      "gate-split-check",
    ]);
  });

  test("the verify clause survives the em-dash campaign separators", () => {
    // `LINE_OPEN`'s `[.;!?]` branch reaches a mid-line verify only after a `;`
    // or a sentence end; real campaign lines also join their clauses with em
    // dashes and commas, which is what the split check's clause fallback exists
    // for — and `gate-verify` rides the same list, or the em-dash form of a
    // fully compliant line records the verify as never run.
    const line = inSession("p_ship").filter((e) => e.uuid === "s-verifydash");
    expect(line.map((e) => e.kind).sort()).toEqual([
      "gate-campaign",
      "gate-split-check",
      "gate-verify",
    ]);
  });

  test("a numbered enumeration is a gate line — the closing gate is one by spec", () => {
    const enumerated = inSession("p_ship").filter((e) => e.uuid === "s-enum");
    expect(enumerated.map((e) => `${e.kind}:${e.seq}`).sort()).toEqual([
      "gate-closing:1",
      "gate-review-floor:2",
    ]);
  });

  test("a create&&merge compound takes its PR number from the squash subject", () => {
    // THE REAL INCIDENT, verbatim: `pr119.jsonl` is the two transcript entries
    // of session ca087aa2 (2026-08-08), which opened and squash-merged
    // claude-usage #119 in ONE Bash call — `gh pr create … && gh pr merge
    // --squash --delete-branch --subject "… (#119)"`. The bare merge verb
    // numbered the row NULL, which is the merge's identity downstream: the
    // round-6 audit reported this docs-only merge as silently unreviewed, and an
    // unnumbered merge cannot be git-confirmed, cannot fold with the composition
    // of its own squash message, and cannot take a review that names its PR.
    const inc = inSession("ca087aa2-acc7-46eb-bb25-5320c6e0aa0c");
    const merge = inc.find((e) => e.kind === "merge-cmd")!;
    expect(merge).toMatchObject({
      prNumber: 119,
      toolUseId: "toolu_011TRkuSZxcRbc48mzW9UWMy",
      repo: CU,
      markersVersion: PIPELINE_MARKERS_VERSION,
    });
    // ...and the confirmation carries it too: `merge-ok` copies the command's
    // resolved number through `PipelineScanState`, so the pair agrees. (The
    // result is where the canonical `…/pull/119` URL is, and it arrives an entry
    // too late to number the command — see `subjectPrNumber`.)
    const ok = inc.find((e) => e.kind === "merge-ok")!;
    expect(ok).toMatchObject({
      prNumber: 119,
      toolUseId: "toolu_011TRkuSZxcRbc48mzW9UWMy",
    });
    expect(ok.quote).toContain("/pull/119");
    // The whole session, so a future rule cannot quietly add a row here: the PR
    // body composed into the merge command states the CI-paused clause, which is
    // the session stating it (a `--body` argument publishes, a docs write does
    // not), and the "Review skipped: docs-only" inside that same argument is
    // NOT a triviality event — prose kinds come from assistant text only. The
    // 1b9c27f9 entry is where this session really states it, 106 s later.
    expect(keysOf(inc)).toEqual([
      "1b9c27f9-b7d9-4578-864c-0714995763ac:ci-paused",
      "1b9c27f9-b7d9-4578-864c-0714995763ac:triviality",
      "7f15bc68-0cd0-4e42-9848-e5e83b62baa1:ci-paused",
      "7f15bc68-0cd0-4e42-9848-e5e83b62baa1:merge-cmd",
      // A bare merge on its PR branch mints no head: transcripts name none
      // for certain (v26 fix round 2).
      "7f15bc68-0cd0-4e42-9848-e5e83b62baa1:verb-flags",
      "d5170d72-232e-40d1-8c26-01cb2fb8e375:merge-ok",
    ]);
  });

  test("a gate phrase introduced by a LABEL mid-line is a stated gate", () => {
    // THE REAL R6-3 STATEMENT, verbatim: the third entry of `pr119.jsonl` is the
    // assistant turn 106 s after the merge above, and it states the exemption in
    // the middle of a bulleted landing summary — `… squash-merged. Gate: review
    // skipped: docs-only; CI paused — review is the only gate.`
    //
    // The line-opening anchor reached a phrase that opened a LINE or a SENTENCE
    // and no further, so this compliant session minted NO triviality event and
    // the round-6 audit reported claude-usage #119 as silently unreviewed. A
    // labelled clause boundary (`. Gate: `) is the shape it was missing.
    const triv = inSession("ca087aa2-acc7-46eb-bb25-5320c6e0aa0c").filter(
      (e) => e.kind === "triviality",
    );
    expect(triv).toHaveLength(1);
    expect(triv[0]!.quote).toContain("Gate: review skipped: docs-only");
    expect(triv[0]!.markersVersion).toBe(PIPELINE_MARKERS_VERSION);
  });

  test("...but QUOTING the rule is not stating it", () => {
    // The other direction, and the whole risk of widening an anchor: the ledger
    // is a compliance record, so a session that PASTES the rule it is about to
    // widen must not thereby certify itself. `rulequote.jsonl` is the exact
    // `global/CLAUDE.md` sentence, the skill-text restatement and the docs-page
    // phrasing, all in assistant prose in a session that merged nothing.
    const quoting = inSession("p_rulequote");
    expect(quoting.filter((e) => e.kind === "triviality")).toEqual([]);
    // The review-floor row that the FIRST of those lines mints is pre-existing
    // and deliberately untouched here (the phrase opens the line, bolded, after
    // a bullet — a shape no anchor can tell from a statement). It is inert: the
    // session has no merge, so no ledger row counts it. The `q-clause` line is
    // the same shape and mints the same one row — what it must NOT mint is the
    // triviality row its quoted exemption asks for (see the clause-guard test).
    expect(keysOf(quoting)).toEqual([
      "q-clause:gate-review-floor",
      "q-rule:gate-review-floor",
      "q-single:gate-review-floor",
    ]);
  });

  test("the EM DASH tail is a statement, not a quotation (the #438 shape)", () => {
    // R7-3b named two suspects for muninn #438's false `silentUnreviewed`, and
    // this is the one that is NOT real: `review skipped — …` where the corpus
    // norm is `review skipped: …`. `PHRASE_TAIL`'s second alternative IS an em
    // dash, so v7 mints both kinds off this line unchanged, and the round-7 fix
    // is entirely in the ledger's association. Pinned here so a future tightening
    // of the tail cannot quietly re-open the miss the ledger fix closed.
    //
    // `pr438.jsonl` is the real turn of session 7f6f07b1, copied verbatim.
    const gate = inSession("7f6f07b1-638f-4072-92b1-f241dcbc8fd0").filter(
      (e) => e.uuid === "0ca61736-0a41-4cbe-b065-be3950315ca2",
    );
    expect(gate.map((e) => e.kind).sort()).toEqual([
      "gate-review-floor",
      "gate-split-check",
      "triviality",
    ]);
    for (const kind of ["gate-review-floor", "triviality"] as const) {
      expect(gate.find((e) => e.kind === kind)!.quote).toContain(
        "review skipped — #438 is config-only",
      );
    }
  });

  test("a gate phrase inside a CODE SPAN is pasted, not stated", () => {
    // The backtick-parity guard, which had no test of its own: neutering
    // `insideCode` to `false` left the whole suite green while it was suppressing
    // three real corpus false positives. `q-span` is that corpus shape — a
    // session pasting another session's R6-3 statement into its report, inside an
    // inline span whose OPENING backtick is on the line before. Parity is counted
    // across the whole prose for exactly this reason.
    expect(inSession("p_rulequote").filter((e) => e.uuid === "q-span")).toEqual([]);
  });

  test("...and inside a FENCE, whatever the fence's width", () => {
    // Parity alone reads a THREE-backtick fence correctly by accident (3 is odd)
    // and a FOUR-backtick one not at all: the opener and the closer cancel, so
    // every line between them counts as ordinary prose and the same paste minted.
    // A fence line is now a fence line by its own shape, not by its parity.
    expect(inSession("p_rulequote").filter((e) => e.uuid === "q-fence")).toEqual([]);
  });

  test("the inline clause guard reads the whole prefix, not one character", () => {
    // The review floor's exemption is re-scanned MID-line inside a line that has
    // already matched as a review-floor gate, and its opener excluded a quotation
    // mark ONE character back. `the rule says " review skipped: docs-only"` —
    // a space inside the quotes — walked straight past it and minted the
    // triviality row the quotation is a record OF, on a session that reviewed
    // nothing. The guard now asks whether an unbalanced quote is open at all.
    const clause = inSession("p_rulequote").filter((e) => e.uuid === "q-clause");
    expect(clause.map((e) => e.kind)).toEqual(["gate-review-floor"]);
  });

  test("a merge on a line the shell rejects is no merge (v15 fix round 2)", () => {
    // Through v14 a raw-text fallback, and in fix round 1 a contraction
    // recovery, minted these three. The shell mints nothing: `don't` leaves a
    // quote open, the line is a syntax error, and `bash -c "echo don't && echo
    // RAN"` prints only the error (zsh too). The three fixture commands are
    // invented; strict lexing leaves a quote open in 0 of the corpus's
    // merge-bearing commands (1,311 laptop, 396 mini).
    const ship = inSession("p_ship");
    for (const id of ["tu_apostrophe", "tu_apostrophecd", "tu_apostrophecreate"]) {
      expect(ship.filter((e) => e.toolUseId === id && e.kind === "merge-cmd")).toEqual([]);
    }
  });

  test("...but a quoted merge is still not a merge, mask or no mask", () => {
    // THE REGRESSION THE FALLBACK SHIPPED WITH: it fired whenever the mask found
    // NOTHING, and a command whose only command-position verb sits inside a
    // quoted string is exactly that case — the mask blanks it correctly, the
    // masked exec is null, and the raw exec then re-read the very text the mask
    // had just removed. Three proven shapes, each minting a PHANTOM merge of a
    // PR that was never merged (999, one aimed at mimir by a quoted `cd`, and a
    // plan line appended to a file). The fallback now asks whether the mask
    // DESYNCED — an unterminated quote — not whether it found anything.
    const ship = inSession("p_ship");
    expect(ship.filter((e) => e.toolUseId === "tu_quotedverb")).toEqual([]);
    expect(ship.filter((e) => e.toolUseId === "tu_quotedcd")).toEqual([]);
    expect(ship.filter((e) => e.toolUseId === "tu_quotedplan")).toEqual([]);
  });

  test("a possessive or an elision does not open a quote either", () => {
    // `quoteOpenBefore`'s apostrophe exemption read `\w'\w` only, so a plural
    // possessive (`sessions'`) and an elision (`'90s`) counted as an OPEN quote
    // and KILLED the exemption stated behind them — fail-to-NULL, which is the
    // missing-triviality-row-reads-as-silently-unreviewed class this whole round
    // exists to remove. Both lines are real statements and both must mint.
    const kinds = (uuid: string) =>
      inSession("p_ship")
        .filter((e) => e.uuid === uuid)
        .map((e) => e.kind)
        .sort();
    expect(kinds("s-possessive")).toEqual(["gate-review-floor", "triviality"]);
    expect(kinds("s-elision")).toEqual(["gate-review-floor", "triviality"]);
  });

  test("...while a real single-quoted quotation still guards", () => {
    // The other direction of the same widening: a `'` that OPENS a quotation is
    // preceded by a space and followed by a word, and the exemption must not
    // reach it. `- **Review floor:** the rule says 'review skipped: docs-only'`
    // is the single-quoted twin of `q-clause` and mints the floor row only.
    const single = inSession("p_rulequote").filter((e) => e.uuid === "q-single");
    expect(single.map((e) => e.kind)).toEqual(["gate-review-floor"]);
  });

  test("a merge verb that is not a command yields nothing", () => {
    // Both classes this repo produces itself: a `gh pr merge` quoted inside a
    // `--body` argument, and one inside a heredoc body being written to a file.
    // The heredoc write SUCCEEDS, so `is_error` cannot save us here.
    expect(inSession("p_ship").filter((e) => e.uuid === "s-quoted")).toEqual([]);
  });

  test("a failed merge leaves its command unconfirmed", () => {
    const failed = inSession("p_ship").filter((e) => e.uuid.startsWith("s-fail"));
    // The command row stands — it happened. What is absent is the confirmation:
    // merges run piped, so the exit status is the pipeline's and `is_error`
    // stays false while the text says "GraphQL: … not mergeable".
    expect(failed.map((e) => e.kind)).toEqual(["merge-cmd", "verb-flags"]);
    expect(failed[0]).toMatchObject({ prNumber: 62 });
  });

  test("a merge's repo comes from its leading cd, and its quote holds the verb", () => {
    const cd = inSession("p_ship").find((e) => e.uuid === "s-cd")!;
    // Real merges run as `cd <repo> && gh pr merge …` from a session whose own
    // cwd is a worktree or another repo; the entry's project is the wrong answer.
    expect(cd.repo).toBe(MIMIR);
    expect(cd.prNumber).toBe(91);
    // ...and the 512-byte quote is CENTRED on the match. Cut from byte 0, this
    // command's quote would be padding — 42 of 211 real ones were.
    expect(cd.quote.length).toBeLessThanOrEqual(512);
    expect(cd.quote).toContain("gh pr merge 91");
    // ...and it is a WINDOW, not a prefix — the command is longer than the
    // budget, so a quote that still started at byte 0 would end before the verb.
    expect(cd.quote.startsWith("cd ")).toBe(false);
  });

  test("the clipboard-handoff class is not a composed squash message", () => {
    // The handoff prompt names two PRs — mere `(#N)` CONTAINMENT would certify
    // it as a merge, and 150 of 676 measured pbcopy blocks are of this class.
    // The end-anchored subject shape rejects it; the piped one is rejected
    // because its subject-shaped line is not inside a heredoc body at all.
    expect(inSession("p_hand")).toEqual([]);
  });

  test("marker text inside Edit/Write payloads yields nothing at all", () => {
    const docs = inSession("p_docs");
    // The whole editing-the-rules class: `mimir/log.md`, the audit blogs and the
    // skill files carry these phrases and are edited during merge sessions.
    expect(
      docs.filter((e) => e.toolUseId === "tu_edit" || e.toolUseId === "tu_write"),
    ).toEqual([]);
    // The assistant's own prose about the rule DOES land — defense 1 is a view:
    // this session contains no merge-shaped event, so no ledger tile counts it.
    expect(keysOf(docs)).toEqual(["d-prose:gate-review-floor"]);
    expect(
      docs.some((e) => e.kind === "merge-cmd" || e.kind === "squash-composed"),
    ).toBe(false);
    // ...and the USER turn quoting CLAUDE.md verbatim never reaches the sink,
    // which is what the assistant-entries-only gate is for: injected rule text
    // is the largest raw phrase-hit source in the corpus.
    expect(docs.some((e) => e.uuid === "d-user")).toBe(false);
  });

  test("only reviewer-typed subagents write a review run", () => {
    expect([...scanned.reviewRuns.keys()].sort()).toEqual([
      "a1111111111111111",
      "a3333333333333333",
      "a4444444444444444",
      "a5555555555555555",
      "a6666666666666666",
    ]);
    // The count is the closing `Verdict: N findings` line (v29).
    expect(scanned.reviewRuns.get("a1111111111111111")).toMatchObject({
      findingsCount: 3,
      empirical: true,
      sessionId: "p_ship",
      host: "h",
    });
    // A report with no closing line is still a review — a row, its count null
    // (`verdict-missing`, v29 ruling E3): "## Verdict: clean …" and heading-
    // numbered findings are no longer read as counts.
    expect(scanned.reviewRuns.get("a3333333333333333")).toMatchObject({
      findingsCount: null,
      empirical: true,
    });
    expect(scanned.reviewRuns.get("a4444444444444444")!.findingsCount).toBeNull();
    // A clean closing line is 0, not null.
    expect(scanned.reviewRuns.get("a5555555555555555")!.findingsCount).toBe(0);
    // The implementer states a count in the same shape and is not a review.
    expect(scanned.reviewRuns.has("a2222222222222222")).toBe(false);
    // A `general-purpose` agent whose TRANSCRIPT OPENS with the verify
    // template's opener is a reviewer — the verdict side asks the same question
    // of the launch prompt that the launch side does, off the file's own first line.
    expect(scanned.reviewRuns.get("a6666666666666666")).toMatchObject({
      findingsCount: 2,
      empirical: true,
    });
    // ...and the same agent type with a SCOUTING brief is not, though its report
    // is numbered exactly like a findings list.
    expect(scanned.reviewRuns.has("a7777777777777777")).toBe(false);
  });

  test("a re-scan from byte 0 writes no second row", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-usage-pipeline-"));
    try {
      const store = new SqliteStore(join(dir, "p.db"), { host: "h" });
      makeScanner(store, isProjectRoot).scan([hosted]);
      const after = () =>
        (store.db.query("SELECT COUNT(*) AS n FROM pipeline_event").get() as { n: number })
          .n;
      const first = after();
      expect(first).toBeGreaterThan(0);
      // Every sink here has to survive a whole-file re-read: rsync writes
      // temp+rename, so an mtime regression re-offers every marker in the file.
      store.db.exec("DELETE FROM cursors");
      makeScanner(store, isProjectRoot).scan([hosted]);
      expect(after()).toBe(first);
      const runs = store.db.query("SELECT COUNT(*) AS n FROM review_run").all() as {
        n: number;
      }[];
      expect(runs[0]!.n).toBe(5);
      // The version stamp rides on every row, so a phrase-shape change is
      // visible per row rather than only in the source.
      const versions = store.db
        .query("SELECT DISTINCT markers_version AS v FROM pipeline_event")
        .all() as { v: number }[];
      expect(versions).toEqual([{ v: PIPELINE_MARKERS_VERSION }]);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the phrase shapes themselves", () => {
  test("a squash subject ENDS with its PR number and is no longer than a GitHub title", () => {
    expect(
      SQUASH_SUBJECT_RE.test("Hold the week's curve until the gauge can carry it (#109)"),
    ).toBe(true);
    // A handoff paragraph quoting the same number: containment, not a subject.
    expect(
      SQUASH_SUBJECT_RE.test("PRs (#109) and (#110) are landed and deployed; PR A is next."),
    ).toBe(false);
    // Over-long "subjects" are prose that happens to end in a number: past
    // GitHub's 256-character title limit since v38 (the bound was 90).
    expect(SQUASH_SUBJECT_RE.test("x".repeat(257) + " (#1)")).toBe(false);
    expect(SQUASH_SUBJECT_RE.test("x".repeat(120) + " (#1)")).toBe(true);
    // A leading space means it is a body line, not the subject.
    expect(SQUASH_SUBJECT_RE.test("  indented recap of the change (#42)")).toBe(false);
  });

  test("the PR number must follow the merge verb, at command position", () => {
    const pr = (cmd: string) => mergeVerbsOf(cmd)[0]?.pr;
    expect(pr('gh pr merge 113 --squash --subject "x (#999)"')).toBe(113);
    // The number in a `--subject` is NOT the argument: a bare merge stays null
    // rather than picking up whatever digits the command carries.
    expect(pr('gh pr merge --squash --subject "x (#999)"')).toBe(null);
    expect(pr("gh pr merge https://github.com/o/r/pull/416 --squash")).toBe(416);
    expect(mergeVerbsOf("gh pr view 113")).toEqual([]);
    // Command position: after `&&`, `;`, a pipe or a subshell — never inside a
    // quoted argument, which is how this repo composes its own PR bodies.
    expect(pr("cd /repo && gh pr merge 73 --squash")).toBe(73);
    expect(mergeVerbsOf('gh pr create --body "Land with: gh pr merge 999"')).toEqual([]);
  });

  test("...and when it does not, a create&&merge compound reads its own --subject", () => {
    // `verbAt` is the offset of the VERB, exactly as the extractor computes it.
    const at = (cmd: string) => cmd.indexOf("gh pr merge");
    const pr = (cmd: string) => subjectPrNumber(cmd, at(cmd));
    // THE SCOPE, spelled once: a `gh pr create` at command position earlier in
    // the same compound command. Only there is a subject-borne `(#N)` the number
    // of the PR being merged rather than something the subject merely mentions.
    const created = (merge: string) => pr(`gh pr create --title "T" --body "B" && ${merge}`);

    // The incident shape: the PR is created and merged in one command, so the
    // merge verb has no number and the subject is the only thing that does.
    expect(created('gh pr merge --squash --subject "T (#119)"')).toBe(119);
    // OUT OF SCOPE — an unnumbered merge with no `gh pr create` beside it stays
    // NULL however its subject reads. A trailing `(#N)` is routinely a REFERENCE
    // (a revert, a follow-up, an issue), and a merge row wearing another PR's
    // number is worse than one wearing none: it folds with that PR's events and
    // `confirmMerge` scrapes git history for the wrong commit.
    expect(pr('gh pr merge --squash --subject "Follow up on the ledger (#118)"')).toBeNull();
    expect(pr("gh pr merge --squash --subject='Land the ledger (#118)'")).toBeNull();
    // ...and the create must PRECEDE the merge and be a command, not prose in an
    // argument beside it.
    expect(pr('gh pr merge --squash --subject "T (#119)" && gh pr create --title "T"')).toBeNull();
    expect(
      pr('gh pr merge --squash --body "then run gh pr create" --subject "T (#119)"'),
    ).toBeNull();

    // IN SCOPE, and still only the merge's OWN `--subject` — never a `--subject`
    // that is merely TEXT INSIDE another argument's quoted value. Both orders,
    // because the flag scan is positional: the body-then-subject order is the
    // one a regex for the first `--subject` in the stage gets wrong (it answered
    // 42 here), and the subject-then-body order is the one that hid it.
    expect(
      created(
        'gh pr merge --squash --body "docs mention --subject \'Land the thing (#42)\' here" --subject "Real subject (#150)"',
      ),
    ).toBe(150);
    expect(
      created(
        'gh pr merge --squash --body "we now read --subject=Foo(#42) off the stage" --subject "Real subject (#150)"',
      ),
    ).toBe(150);
    expect(
      created('gh pr merge --squash --subject "T (#119)" --body "closes #98, follows (#97)"'),
    ).toBe(119);
    // An earlier stage's `--title` and a LATER merge's subject are both outside
    // this merge's own stage.
    expect(pr('gh pr create --title "Earlier (#5)" && gh pr merge --squash')).toBeNull();
    expect(
      created('gh pr merge --squash && gh pr merge 7 --squash --subject "Second (#7)"'),
    ).toBeNull();
    // ...and the subject must be a SUBJECT: `SQUASH_SUBJECT_RE`'s shape, so a
    // shell substitution, a body-shaped paragraph and a numberless title are all
    // null rather than a guess.
    expect(created('gh pr merge --squash --subject "$SUBJ"')).toBeNull();
    expect(created('gh pr merge --squash --subject "No number at all"')).toBeNull();
    // Past GitHub's 256-character title limit it is no subject (v38: the bound was 90).
    expect(created(`gh pr merge --squash --subject "${"x".repeat(257)} (#3)"`)).toBeNull();
    expect(created("gh pr merge --squash --delete-branch")).toBeNull();
    // An ESCAPED inner quote ends the value early (the scan reads the same
    // quoting model the ledger's confirm side reads, which knows no escapes), so
    // the truncated value is not subject-shaped and the merge stays NULL. Pinned
    // because that is the SAFE direction and the alternative — unescaping — would
    // start numbering merges from a value the two sides disagree about.
    expect(created('gh pr merge --squash --subject "Fix the \\"quote\\" bug (#77)"')).toBeNull();
    // Single quotes and `--subject=` are the same argument, in scope.
    expect(created("gh pr merge --squash --subject='Land the ledger (#118)'")).toBe(118);
    // The four real unnumbered merges in the corpus, unchanged: no subject at all.
    expect(created('gh pr merge --squash --body "$(pbpaste)"')).toBeNull();
  });

  test("...and a create&&merge wrapped in an `if` is numbered from its subject", () => {
    // FIX ROUND 2. `MERGE_VERB_AT_CMD_RE` grew `then`/`do`/`else`/`{` in round
    // 1, so the merge inside a compound became findable — and `mergeSubjectArg`
    // then read NULL on every one of them, because the token in value position
    // carries the `;` that closes the compound and the stage test ran before
    // the value was consumed. The number is the merge's IDENTITY downstream, so
    // a null here is a row that cannot be confirmed, folded or reviewed.
    const at = (cmd: string) => cmd.indexOf("gh pr merge");
    const pr = (cmd: string) => subjectPrNumber(cmd, at(cmd));
    expect(
      pr('gh pr create --fill && if [ -n "$b" ]; then gh pr merge --squash --subject "T (#551)"; fi'),
    ).toBe(551);
    expect(
      pr('gh pr create --fill && { gh pr merge --squash --subject "T (#551)"; }'),
    ).toBe(551);
  });

  test("...in every spelling of the flag, single quotes and `=` included", () => {
    // FIX ROUND 3 (findings F3 and F7). Round 2's shortcut reached the token in
    // VALUE position, so the `=` spelling — where flag and value are one token —
    // went on reading NULL inside a compound, and the single-quote half of the
    // shape it did fix was pinned nowhere. The number is the merge's IDENTITY
    // downstream: a null here is a row that cannot be confirmed or folded.
    const at = (cmd: string) => cmd.indexOf("gh pr merge");
    const pr = (cmd: string) => subjectPrNumber(cmd, at(cmd));
    const merges = [
      'gh pr merge --squash --subject "T (#551)"',
      "gh pr merge --squash --subject 'T (#551)'",
      'gh pr merge --squash --subject="T (#551)"',
      "gh pr merge --squash --subject='T (#551)'",
    ];
    for (const m of merges) {
      expect(pr(`gh pr create --fill && if [ -n "$b" ]; then ${m}; fi`)).toBe(551);
      expect(pr(`gh pr create --fill && { ${m}; }`)).toBe(551);
    }
  });

  test("the scope gate reads command position through QUOTES, not through text", () => {
    const at = (cmd: string) => cmd.indexOf("gh pr merge");
    const pr = (cmd: string) => subjectPrNumber(cmd, at(cmd));

    // Command position is a CHARACTER CLASS, and a quoted argument can contain
    // every character in it. Both shapes below satisfied the gate on a `gh pr
    // create` that is TEXT — an embedded newline and an embedded `;` — and each
    // numbered the merge from a reference-shaped subject, which is the exact
    // outcome the scope exists to refuse.
    expect(
      pr(
        'echo "checklist:\ngh pr create --fill\n" && gh pr merge --squash --subject "Revert the ledger change (#118)"',
      ),
    ).toBeNull();
    expect(
      pr(
        `echo 'run this; gh pr create later' && gh pr merge --squash --subject "Revert the ledger change (#118)"`,
      ),
    ).toBeNull();
    // The space-preceded prose case, which the character class already rejected.
    expect(
      pr('gh pr merge --squash --body "then run gh pr create" --subject "T (#119)"'),
    ).toBeNull();
    // ...and the ESCAPED inner quote, which desynced the mask itself: the span
    // closed at the `\"` and re-opened at the next one, so the middle of ONE
    // double-quoted argument came out unmasked and its `; gh pr create --fill`
    // read as a command. Shell has no escapes inside SINGLE quotes, so the
    // single-quoted twin stays one span for the opposite reason.
    expect(
      pr(
        'echo "a \\" ; gh pr create --fill \\" b" && gh pr merge --squash ' +
          '--subject "Revert the ledger change (#118)"',
      ),
    ).toBeNull();
    // ...and only inside DOUBLE quotes. A backslash is an ordinary character
    // inside single quotes, so `'it\'` closes at its own quote and everything
    // after it is command again — taught escapes here, the span would run to the
    // end of the string and mask the real `gh pr create` out of existence.
    expect(
      pr(
        `echo 'it\\' && gh pr create --fill && gh pr merge --squash ` +
          `--subject "T (#119)"`,
      ),
    ).toBe(119);
    // ...and a create that really is at command position still opens the scope,
    // quoted arguments of its own included.
    expect(
      pr('gh pr create --title "T; and more" && gh pr merge --squash --subject "T (#119)"'),
    ).toBe(119);
    expect(
      pr('echo "starting" ;gh pr create --fill && gh pr merge --squash --subject "T (#119)"'),
    ).toBe(119);
  });

  test("the subject is bounded by the merge's own STAGE, separator glued or not", () => {
    const at = (cmd: string) => cmd.indexOf("gh pr merge");
    const pr = (cmd: string) => subjectPrNumber(cmd, at(cmd));
    const created = (merge: string) => pr(`gh pr create -t T && ${merge}`);

    // A second merge GLUED to its separator was invisible to the old
    // token-equality bound, so this merge took the second one's subject and
    // answered 7 — a strict regression against the regex the scan replaced,
    // which consumed the separator characters.
    expect(
      created('gh pr merge --squash&&gh pr merge 7 --squash --subject "Second (#7)"'),
    ).toBeNull();
    expect(
      created('gh pr merge --squash;gh pr merge 7 --squash --subject "Second (#7)"'),
    ).toBeNull();
    // ...and glued on the OTHER side, where the second verb's `gh` rode inside
    // the token the old scan spent its opening skip on.
    expect(created('gh pr merge&&gh pr merge 7 --squash --subject "Second (#7)"')).toBeNull();
    // The spaced form, which already worked, stays working.
    expect(
      created('gh pr merge --squash && gh pr merge 7 --squash --subject "Second (#7)"'),
    ).toBeNull();
    // A later NON-merge stage is out of reach for the same reason — the bound is
    // the stage, not the next merge verb.
    expect(created('gh pr merge --squash && echo --subject "Fake (#42)"')).toBeNull();
    expect(created('gh pr merge --squash\necho --subject "Fake (#42)"')).toBeNull();
    expect(created('gh pr merge --squash | tee log --subject "Fake (#42)"')).toBeNull();
    // ...but a CONTINUED line is one stage, which is how a long merge command is
    // written, and an unquoted `$(…)` does not end one either.
    expect(created('gh pr merge --squash \\\n  --subject "T (#119)"')).toBe(119);
    expect(created('gh pr merge --squash --body $(pbpaste) --subject "T (#119)"')).toBe(119);
    // ...INCLUDING a substitution that runs a pipeline of its own. `$(…)` is one
    // WORD to the shell however many stage characters it contains, and reading
    // the `|` inside `$(git log | head -1)` as the end of the merge's arguments
    // dropped a subject that is plainly there — the fail-to-NULL direction.
    expect(
      created('gh pr merge --squash --body $(git log | head -1) --subject "Real (#9)"'),
    ).toBe(9);
    expect(
      created('gh pr merge --squash --body `git log | head -1` --subject "Real (#9)"'),
    ).toBe(9);
    expect(
      created('gh pr merge --squash --body $(printf "%s" "$(git log | head -1)") --subject "Real (#9)"'),
    ).toBe(9);
    // A REDIRECTION is not a stage break either — `2>&1` is one token whose `&`
    // is part of the redirect operator, and merges are routinely run piped with
    // one attached.
    expect(created('gh pr merge --squash 2>&1 --subject "Real (#9)"')).toBe(9);
    expect(created('gh pr merge --squash >/dev/null --subject "Real (#9)"')).toBe(9);
    expect(created('gh pr merge --squash 2>/dev/null --subject "Real (#9)"')).toBe(9);
    expect(created('gh pr merge --squash <in.txt --subject "Real (#9)"')).toBe(9);
    // ...but a redirect does not smuggle a real break past the bound: the pipe
    // after it still ends the stage.
    expect(created('gh pr merge --squash 2>&1 | tee log --subject "Fake (#42)"')).toBeNull();
    expect(created('gh pr merge --squash $(echo x) && echo --subject "Fake (#42)"')).toBeNull();
    // A `&&` inside the subject's own quoted value is text, not a break.
    expect(created('gh pr merge --squash --subject "Fold A && B into one (#119)"')).toBe(119);
    // An UNTERMINATED substitution runs to the end of the text and ENDS the
    // scan, which is intentional and is the fail-to-NULL direction: the rest of
    // the command is inside a word the shell never closed, so nothing after it
    // is an argument of this merge. All three openers, pinned so a later
    // widening of `substitutionEnd` cannot quietly start reading them.
    expect(created('gh pr merge --squash --body $(git log --subject "Real (#9)"')).toBeNull();
    expect(created('gh pr merge --squash --body `git log --subject "Real (#9)"')).toBeNull();
    expect(created(`gh pr merge --squash --body $(echo it's) --subject "Real (#9)"`)).toBeNull();
  });

  /**
   * The cross-repo contract, as an executable spec: these are the shapes
   * claude-skills' `global/CLAUDE.md` mandates, and the three worked examples
   * the anchor's own comment cites. A phrase change on that side that is not
   * mirrored here turns compliant sessions into ledger violations silently, and
   * this table is what makes that a red test instead.
   */
  const GATE_CASES: [PipelineEventKind, string, boolean][] = [
    ["gate-review-floor", "- **Review floor:** reviewed by the code-reviewer agent.", true],
    ["gate-review-floor", "**Review floor**: PASSED — empirical pass executed.", true],
    ["gate-review-floor", "Review floor satisfied — you typed `/code-review`.", true],
    ["gate-review-floor", "**Review floor not satisfied.** Say the word and I'll run it.", true],
    ["gate-review-floor", "**Merge gate:** review floor satisfied (4 rounds, empirical).", true],
    ["gate-review-floor", "1. **Review floor:** reviewed by three opus-finders.", true],
    // ...and the discussion-of-the-rule class, which is most of what the corpus
    // contains and none of what the ledger may count.
    ["gate-review-floor", "The review floor gets satisfied by the agent at PR time.", false],
    ["gate-review-floor", "- **Repo rules** — `make backup`, the review floor, no amend.", false],
    ["gate-split-check", "- **Split check: 3 PRs this session / ~2h** — continuing.", true],
    ["gate-split-check", "Post-land split check: 1 PR landed, ~1¼ hours in — no handoff.", true],
    ["gate-split-check", "Left untouched: two protos. Split check closed at 3 PRs — done.", true],
    ["gate-campaign", "campaign gate PR 3/6: reviewed by code-reviewer, empirical.", true],
    ["gate-campaign", "2) Campaign gate PR 2/6: reviewed by the code-reviewer agent.", true],
    ["gate-closing", "1. **Closing gate:** PR #77 — code-reviewer, empirical pass.", true],
    ["triviality", "- **Review floor:** review skipped: docs-only — one log line.", true],
    ["triviality", "Review skipped: docs-only wiki page.", true],
    // ...and the R6-3 shape: a LABELLED clause, mid-line, after a long bulleted
    // prose run. This is the real claude-usage #119 statement (`pr119.jsonl`),
    // and it is what a false silentUnreviewed alarm was raised on.
    [
      "triviality",
      "- **PR #119 landed** (pre-campaign): the dangling docs/live-hooks.md " +
        "payload-contract section, own branch, squash-merged. Gate: review skipped: " +
        "docs-only; CI paused — review is the only gate. Main clean.",
      true,
    ],
    ["triviality", "Landed on main. Merge gate: review skipped: docs-only.", true],
    ["gate-review-floor", "Squashed and merged. Gate: review floor satisfied — three finders.", true],
    // ...without opening the self-certification hole. A label introduces the
    // phrase; it does not introduce a QUOTE of the phrase, and the rule text this
    // ledger is a record of is the most-pasted string in the corpus.
    [
      "triviality",
      "…gets a real review before merge, or one stated triviality line " +
        '("review skipped: docs-only").',
      false,
    ],
    [
      "triviality",
      'The skill text says the same thing another way: Gate: "review skipped: ' +
        'docs-only" is what a compliant session writes.',
      false,
    ],
    // A label is SHORT and it is a label: a running sentence that happens to end
    // in a colon does not introduce a gate statement.
    [
      "triviality",
      "The paragraph in the skill that mandates the exemption reads as follows: " +
        "review skipped: docs-only.",
      false,
    ],
    // ...and SHORT is not enough either. The label is an ALLOWLIST of gate words,
    // because "at most two short words and a colon" is every label anyone writes:
    // each line below minted an event off the first draft of it, on all six
    // kinds, and a `Note:`/`Example:`/`TODO:` in front of the rule text is what a
    // session pasting the rule writes — the self-certification direction this
    // whole widening ships a guard for.
    ["triviality", "Note: review skipped: docs-only", false],
    ["triviality", "Example: review skipped: docs-only", false],
    ["triviality", "TODO: review skipped: docs-only", false],
    ["triviality", "Wrong: review skipped: docs-only", false],
    ["triviality", "Skill text: review skipped: docs-only", false],
    ["triviality", "The old rule read. Note: review skipped: docs-only.", false],
    ["gate-split-check", "Note: split check: 2 PRs this session / ~3h — continuing.", false],
    ["gate-review-floor", "Note: review floor satisfied — three finders.", false],
    ["gate-campaign", "Example: campaign gate PR 2/6: reviewed by three opus-finders.", false],
    ["gate-closing", "Fixture: closing gate: PR #77 — code-reviewer, empirical pass.", false],
    ["ceremony-check", "TODO: ceremony check: 11 lines of behavior, ~90 of prose.", false],
    // ...while a label made of gate words still opens one, including the single
    // event the widening was measured to GAIN over the corpus (`Pipeline:`) and
    // a two-word label whose second word carries the allowlisted one.
    ["gate-split-check", "Pipeline: split check — 1st PR this session, continuing.", true],
    ["gate-review-floor", "**Floor:** review floor satisfied — three finders.", true],
    ["gate-review-floor", "Merge gate: review floor satisfied (4 rounds, empirical).", true],
    ["triviality", "Campaign gate: review skipped: docs-only.", true],
    ["triviality", "Gate: review skipped: docs-only.", true],
    ["triviality", "Gate check: review skipped: docs-only.", true],
    ["gate-split-check", "Status check: split check: 2 PRs / ~3h — continuing.", true],
    // ...and ONE allowlisted word of two is not enough, which is what "at least
    // one" bought back for free: a paste-intro label needs only to park a gate
    // word beside its own (`Example merge:`, `Wrong gate:`, `Quoted gate:`,
    // `Fixture check:`), and each of these mints off the beside-rule. EVERY word
    // of the label must be one the mandated statements use.
    ["triviality", "Example merge: review skipped: docs-only", false],
    ["triviality", "Wrong gate: review skipped: docs-only", false],
    ["triviality", "Quoted gate: review skipped: docs-only", false],
    ["triviality", "Fixture check: review skipped: docs-only", false],
    // The BOLDED label branch is the same rule or it is the same hole: `**Note:**`
    // minted where the bare `Note:` no longer did, which is one asterisk pair away
    // from the shape the allowlist refuses.
    ["triviality", "**Note:** review skipped: docs-only", false],
    ["triviality", "- **Example:** review skipped: docs-only", false],
    ["gate-review-floor", "**Merge gate:** review floor satisfied (4 rounds).", true],
    ["gate-review-floor", "- **Gate:** review floor satisfied — three finders.", true],
    // A BLOCKQUOTE is a quotation in markdown's own syntax, and it costs 0 of the
    // corpus's gate events (measured 2026-08-13, all six kinds, 117 events: none
    // opens with `>`). The label made the blockquoted shape newly mintable, which
    // is what forced the decision rather than the other way round.
    ["triviality", "> Gate: review skipped: docs-only", false],
    ["triviality", "> review skipped: docs-only", false],
    // A ceremony check is about CHANGE SIZE and says nothing about review; it
    // must not land as a triviality statement, which is the review floor's
    // stated exemption.
    ["ceremony-check", "Ceremony check: 11 lines of behavior, ~90 of prose.", true],
    ["triviality", "Ceremony check: 11 lines of behavior, ~90 of prose.", false],
    // The v9 fix-round verify line (skills commit 1feba65): the mandated shape,
    // its bulleted/bolded/labelled variants, and the stated exemption.
    ["gate-verify", "verify pass (fix round 2): 3 findings — 2 fixed, 1 landed as-is.", true],
    // The 0034145 extension: the red→green tally rides INSIDE the line, in the
    // quote — the anchor and tail are untouched, which is what "no markers bump
    // needed" rested on, and this row is what pins that claim.
    ["gate-verify", "verify pass (fix round 1): 0 findings — red→green 2/2 — clean.", true],
    ["gate-verify", "- **Verify pass (fix round 1): 0 findings** — clean.", true],
    ["gate-verify", "Gate: verify pass (fix round 1): 1 finding — fixed, re-verified.", true],
    ["gate-verify", "Verify pass skipped: pure revert, no new code.", true],
    // The compressed campaign line carries it MID-line, after the `;` — the
    // `[.;!?]` branch of LINE_OPEN, the only shape a campaign session writes.
    [
      "gate-verify",
      "campaign gate PR 2/6: reviewed by three opus-finders (empirical); " +
        "verify pass (fix round 1): 0 findings; split check: 2 PRs / ~3h.",
      true,
    ],
    // ...and the same refusals as every other kind: the paste of the rule text,
    // the paste-intro label, the blockquote, and prose that merely discusses it.
    [
      "gate-verify",
      'stated in assistant prose as a ledger-parsed line: "verify pass ' +
        '(fix round N): X findings — <disposition>".',
      false,
    ],
    ["gate-verify", "Note: verify pass (fix round 2): 3 findings", false],
    ["gate-verify", "> verify pass (fix round 1): 0 findings", false],
    ["gate-verify", "The verify pass caught three defects in the remedies this round.", false],
    // The phrase is anchored to the mandate's TOKENS (`(fix round` / `skipped`
    // after the two words — see `VERIFY_PASS_PHRASE`), and these rows are the
    // classes that rule exists to refuse. First, `pass` as a PREFIX: each of
    // these minted off the bare-phrase draft, the password one writing a secret
    // into the ledger's quote column.
    ["gate-verify", "Verify password: hunter2-is-the-staging-secret", false],
    ["gate-verify", "verify passes: all 5 e2e specs green — nothing else to do.", false],
    ["gate-verify", "Verify passing tests: 412 green.", false],
    ["gate-verify", "To verify pass/fail: run bun test.", false],
    ["gate-verify", "We verify pass-through: the proxy forwards the header.", false],
    // ...an ANNOUNCEMENT is a verify STARTING, not the mandated result line —
    // 5 of the bare draft's 20 pre-mandate mints, and one verify would write
    // two rows when its result is stated later. The second draft's literal
    // `running` lookahead took the four observed strings and nothing else;
    // the adverb/synonym variants below all minted through it, which is why
    // the rule is the tokens and not a stoplist.
    ["gate-verify", "Verify pass running. Status while it works:", false],
    ["gate-verify", "Fix round pushed; verify pass running on e89eecd — 13 items.", false],
    ["gate-verify", "Final verify pass is running on the round-2 diff — targeted.", false],
    ["gate-verify", "Both verify passes running. Status while they work:", false],
    ["gate-verify", "Verify pass rerunning on the round-2 diff — targeted.", false],
    ["gate-verify", "Verify pass still running — status while it works:", false],
    ["gate-verify", "Verify pass kicked off — status:", false],
    ["gate-verify", "Verify pass, running tally: 3", false],
    // ...NARRATIVE prose about a verify, dash and all — 5 of the bare draft's
    // surviving mints were this shape, and a 40-char-budget accident is not a
    // rule (the earlier "caught three defects" row passed only because its
    // sentence ran past the budget).
    ["gate-verify", "The verify pass earned its keep — 3 findings, all real.", false],
    ["gate-verify", "The verify pass caught the pattern again — brilliant.", false],
    // ...and the two deliberate fail-to-NULL costs, pinned so they are a
    // decision and not a surprise: loose result forms without the tokens, and
    // the pre-mandate combined plural verdict.
    ["gate-verify", "Verify pass: PASSED — clean.", false],
    ["gate-verify", "verify pass ran clean — 0 findings.", false],
    ["gate-verify", "Both verify passes in. Each found new defects — fixing #482.", false],
    // ...including the comma/bare skip: `skipped` inside the PHRASE means
    // `PHRASE_TAIL`'s verdict-word alternative can no longer fire for this
    // kind, so the tail is the mandated colon (or em dash). Stated punctuation
    // is part of the contract.
    ["gate-verify", "Verify pass skipped, pure revert.", false],
    ["gate-verify", "Verify pass skipped.", false],
    ["gate-verify", "Verify pass skipped — pure revert, no new code.", true],
    // ONE OF THE TWO KNOWN RESIDUALS IS NOW CLOSED, by the v12 count rule and
    // not by a stoplist: an ANNOUNCEMENT that carries the round tokens states no
    // count in its value slot, so it no longer mints. (Fix round 1 flipped this
    // pin from `true`; the line is the same, the rule is what moved.)
    ["gate-verify", "Verify pass (fix round 2) running — status:", false],
    // The residual that REMAINS is an UNQUOTED restatement of the rule inside a
    // gate line — "Review floor: the mandate is verify pass (fix round N): X
    // findings for every fix round." — which states a count because the rule it
    // paraphrases does. The quote guards refuse every QUOTED spelling, and no
    // shape rule can tell an unquoted paraphrase from a statement. Zero corpus
    // instances; revisit only if a real false row appears.
    // The OTHER skill files' rule-text pastes, verbatim at 1feba65 — only
    // global/CLAUDE.md's wording was pinned above, and each file quotes the
    // mandated line its own way.
    [
      "gate-verify",
      '   line: *"verify pass (fix round N): X findings — <disposition>"* — or',
      false,
    ],
    [
      "gate-verify",
      '  assistant prose as a ledger-parsed line** — *"verify pass (fix round N):',
      false,
    ],
  ];

  test.each(GATE_CASES)("gate %s matches %p = %p", (kind, line, expected) => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === kind)!;
    expect(marker.re.test(line)).toBe(expected);
  });

  test("ci-paused wants the whole mandated clause, not the two words", () => {
    expect(CI_PAUSED_RE.test("CI paused — review is the only gate.")).toBe(true);
    expect(
      CI_PAUSED_RE.test("- CI is paused (billing): merge gate is local make test."),
    ).toBe(true);
    expect(
      CI_PAUSED_RE.test(
        "**CI paused on this repo since 2026-08-06 — review + local gates are the only gates**.",
      ),
    ).toBe(true);
    // The phrase without what it implies is prose about the pause, and roughly
    // 5 of 13 rows were exactly that.
    expect(CI_PAUSED_RE.test("CI paused since 2026-08-06, both jobs failing.")).toBe(false);
    // The word "review" NEAR the phrase used to be enough, and these two are why
    // it is not: a sentence listing the repo's rules, and a narrative naming the
    // gate in passing. Together they were 2 of the 18 in-window rows.
    expect(
      CI_PAUSED_RE.test(
        "- **Repo rules** — `make backup`, append-never-renumber, CI paused, and the " +
          "3-finder + mandatory-empirical review floor.",
      ),
    ).toBe(false);
    expect(
      CI_PAUSED_RE.test("Both briefs carry the plan slice and the CI-paused merge gate (make test)."),
    ).toBe(false);
  });

  // Round-21 D3: a gate line names the CI run; only jobs that never started are "paused".
  // Each carries the "only gate" tail a session writes (#342), so a widening
  // of "paused" to any one of these status words turns that word's case red.
  test.each([
    "Review floor: code-reviewer, 0 findings; CI green, merged because review is the only gate",
    "Review floor: code-reviewer; CI red: F2 rename test, merged because review is the only gate",
    "Review floor: code-reviewer; CI queued: 48397605659, merged because review is the only gate",
    "review skipped: docs-only; no CI, merged because review is the only gate",
  ])("the CI-run forms are not ci-paused: %p", (line) => {
    expect(CI_PAUSED_RE.test(line)).toBe(false);
  });

  /**
   * The reviewer-brief shape, as an executable spec. The false cases are the
   * classes that cost the ledger its first round: a PLAN review is not a code
   * review, and an implementer acting on a review's findings is not one either.
   * All ten lines are corpus wordings.
   */
  const LAUNCH_CASES: [string, boolean][] = [
    ["Adversarial code review, single angle: LINE-BY-LINE CORRECTNESS. Repo /r, PR #43.", true],
    ["You are a code-review finder. Repo: /r. Review scope is `git diff main...HEAD`.", true],
    ["Code-review verifier. Worktree: /tmp/m6-review (M6 branch). Candidate: service.py.", true],
    ["You are a bug-finding code reviewer. Review ONLY the changes to deploy/x.ts.", true],
    ["Review PR #27 i dette repoet.\n\na) Hent diffen:\n   gh pr diff 27", true],
    ["Review the diff at `/tmp/simplify-diff.txt` (524 lines) for code quality issues.", true],
    ["You are reviewing the diff for PR #73 on the Muninn project (Phase 1).", true],
    [
      "You are an independent, skeptical reviewer. You have NO prior context on this work — " +
        "your job is to find real problems before anyone executes the plan.",
      false,
    ],
    ["You are applying code-review fixes to an open PR in /r. Branch `pr1` (PR #61).", false],
    ["Read-only scouting task in /r — do not modify any files. Return a file:line map.", false],
    // The anti-review clause EVERY finder brief carries, in its instructions
    // rather than as its subject. As an unconditional veto over the whole head
    // these three scored 0 reviews for fan-outs that ran.
    [
      "Adversarial code review, single angle: correctness. Do NOT apply code-review " +
        "fixes yourself — report only.",
      true,
    ],
    [
      "You are one finder angle in a code review of PR #118. Do not implement the " +
        "code-review findings; the orchestrator applies them.",
      true,
    ],
    [
      "Code-review verifier. Worktree: /tmp/wt. Do NOT land or ship anything, and do " +
        "not apply code-review fixes.",
      true,
    ],
    // ...and the tightenings: a brief ABOUT reviews opens with a verb, and a
    // commit's history is a document rather than the code.
    ["Explain how the code review skill works, and where its prompt lives.", false],
    ["Review the commit history and write a changelog for the 2.3 release.", false],
    ["Draft a code-review checklist for the team to use on future PRs.", false],
    ["Review the branch naming convention in docs/ and tell me if we follow it.", false],
    // ...without touching the openings that are roles: an adjective run, and the
    // hyphenated one that a word-boundary stoplist would have eaten.
    ["Read-only code review (do NOT edit any files). In /r, run `git diff main...HEAD`.", true],
    ["Adversarial verifier for one code-review candidate in /r (branch x).", true],
    ["Review this commit for code quality issues. Path: /r. Commit 7f94f47 on `x`.", true],
  ];

  // The frozen v34 classifier since v35: read for a Claude launch before
  // `CLAUDE_REVIEWER_TYPE_CUTOFF` only. After it (D6) none of these is a
  // review by shape: none opens with the verify template.
  test.each(LAUNCH_CASES)("review brief %p = %p (frozen v34)", (prompt, expected) => {
    expect(legacyReviewLaunchPrompt(prompt)).toBe(expected);
    expect(isReviewLaunch("general-purpose", prompt, { at: BEFORE_TYPE_CUTOFF })).toBe(expected);
    expect(isReviewLaunchPrompt(prompt)).toBe(false);
    expect(isReviewLaunch("general-purpose", prompt, { at: CLAUDE_REVIEWER_TYPE_CUTOFF })).toBe(false);
  });

  test("a reviewer's transcript head is read WHOLE, not to a byte cap", () => {
    // The launch prompt is the first line's JSON, and a line cut at any byte
    // does not parse — so a cap silently dropped the reviewer whose brief pasted
    // a diff. The largest real first line in the corpus is 239,790 bytes against
    // what was a 256 KB cap: 9% of headroom, not the "far past every one" the
    // comment claimed.
    const prompt =
      "Adversarial code review, single angle: EMPIRICAL. Repo /r, PR #118.\n\n```diff\n" +
      "+".repeat(400_000) +
      "\n```";
    const line = JSON.stringify({
      type: "user",
      timestamp: BEFORE_TYPE_CUTOFF,
      message: { role: "user", content: prompt },
    });
    expect(line.length).toBeGreaterThan(256 * 1024);
    expect(isReviewerTranscriptHead(line)).toBe(true);
    // A head that really is not JSON is still a `false`, not a throw.
    expect(isReviewerTranscriptHead('{"type":"user","message":{"role":"us')).toBe(false);
    expect(isReviewerTranscriptHead("")).toBe(false);
  });

  test("verdict parsing reads the closing Verdict line, and nothing else (v29)", () => {
    expect(
      parseVerdict("**Verdict: 13 findings, 6 of them in the follow-up.**"),
    ).toMatchObject({ findingsCount: 13, verdictMissing: false });
    // Shapes the free-text layers used to count are verdict-missing now.
    for (const prose of [
      "## Verified clean (no defect)\nTraced the seams.\n\n**1. a real one.**\n**2. another.**",
      "## Verdict: clean — no findings confirmed.",
      "## Verdict: all 12 brief items pass.\n1. item one\n2. item two\n3. item three",
      "Ran 3 findings-free checks.\n\n## 1. a real one\n## 2. another",
      "Reading the store, then I will report back.",
    ]) {
      expect(parseVerdict(prose)).toMatchObject({ findingsCount: null, verdictMissing: true });
    }
    // Empty prose is no report at all.
    expect(parseVerdict("  \n\n")).toBeNull();
  });
});

/**
 * THE CONTRACT, run as an executable checklist rather than described.
 *
 * `PIPELINE_MARKERS_SOURCE` is one end of a versioned contract and this file is
 * the other; a widening here is only safe if EVERY shape the mandate spells is
 * still minted by it. That checklist is `test/fixtures/gate-shapes.json` — the
 * ONE checked-in transcription of `global/CLAUDE.md`'s "Ad-hoc session
 * checkpoints and review floor" section and the `review-floor/SKILL.md` it
 * points to (plus the change-size tier's ceremony check), read from here rather than re-typed, so this suite and
 * `scripts/check-markers-source.ts` cannot disagree about what the mandate says.
 * It is what makes "parser-only, no phrase moved" a checked claim.
 *
 * The fixture carries `ci-paused` like any other kind, because the assertion
 * runs through the real extractor rather than through `PROSE_GATE_MARKERS`,
 * where `ci-paused` has no entry: it is the one marker not anchored to a line
 * opening, since the mandate writes it as a clause inside another gate line.
 * (Which is why its fixture line mints `gate-review-floor` beside it — the host
 * line is a review-floor statement, and both facts are true of it.)
 */
describe("the mandated statements still mint (markers v12)", () => {
  // The prose-channel shapes; a `brief` shape (v22) is read in its own channel below.
  const MANDATED = gateShapes.shapes
    .filter((s) => s.channels.includes("prose"))
    .map((s) => [s.name, s.line, [...s.kinds].sort()] as [string, string, string[]]);

  /**
   * THROUGH THE REAL EXTRACTOR, because a regex is not the pipeline.
   * `pipelineEventsFromEntry` is what production runs, and it puts two gates in
   * front of every one of these regexes that a bare `marker.re.test` does not
   * have: the entry must be an ASSISTANT turn, and the line must not sit inside
   * a fenced code span. The gap is measurable rather than theoretical — over the
   * corpus, `gate-closing` reads 45 raw regex hits and 42 extracted events, so
   * three lines that "match" mint nothing at all. A shape asserted only against
   * `marker.re` is asserted against a component the ledger never reads alone.
   */
  const kindsMintedFor = (line: string): PipelineEventKind[] =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "shape-probe",
        timestamp: "2026-09-05T00:00:00.000Z",
        sessionId: "shape-probe",
        message: { role: "assistant", content: [{ type: "text", text: line }] },
      },
      { sourceFile: "shapes", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
      newPipelineScanState(),
    ).map((e) => e.kind);

  /**
   * EXACT SET, not `toContain`: the mandated shapes are the ledger's whole
   * vocabulary, so a widening that mints an EXTRA kind on one of them is as
   * wrong as one that drops a kind — a closing gate that also scored a campaign
   * gate would double-count the same statement. The `[]` entry is the same
   * assertion doing the other job: the class check is mandated prose that this
   * parser deliberately does not read, and an accidental widening onto it would
   * mint a compliance fact nobody stated.
   */
  test.each(MANDATED)("mandated %s mints exactly %p", (_name, line, kinds) => {
    // Compared as plain strings, so a kind MISSPELLED in the fixture fails the
    // assertion loudly instead of being cast into `PipelineEventKind` and
    // silently never matching anything.
    expect(kindsMintedFor(line).map(String).sort()).toEqual(kinds);
  });

  /**
   * EVERY CHANNEL THE MANDATE NAMES FOR THE LINE (v17). Since skills `b5d0d24`
   * the merge command's first line, `# gate: <line>`, is the statement for
   * every line a merge carries, with no prose duplicate. `channels` says which
   * lines those are: `prose` for all of them, `command` for the merge-carried
   * ones. The command case is the same line on a real merge command, and it
   * must mint exactly the fixture's kinds beside the `merge-cmd`.
   */
  const V = "gh pr " + "merge";
  const kindsMintedOnCommand = (line: string): string[] =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "shape-probe",
        timestamp: "2026-09-05T00:00:00.000Z",
        sessionId: "shape-probe",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu_shape", name: "Bash", input: { command: `# gate: ${line}\n${V} 7 --squash` } },
          ],
        },
      },
      { sourceFile: "shapes", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
      newPipelineScanState(),
    )
      // The merge's own rows, `verb-flags` its sidecar (v27 fix round 2).
      .filter((e) => e.kind !== "merge-cmd" && e.kind !== "verb-flags")
      .map((e) => String(e.kind))
      .sort();
  const CHANNELED = gateShapes.shapes.flatMap((s) =>
    s.channels.map((c) => [s.name, c, s.line, [...s.kinds].sort()] as [string, string, string, string[]]),
  );
  /**
   * THE `brief` CHANNEL (v22): the mandated `Review target:` line as the first
   * line of a reviewer launch prompt, followed by prose naming other PRs that
   * must not count.
   */
  const briefEvents = (line: string, type = "code-reviewer") =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "shape-probe",
        timestamp: "2026-09-05T00:00:00.000Z",
        sessionId: "shape-probe",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_brief",
              name: "Agent",
              input: {
                subagent_type: type,
                prompt: `${line}\nContext: muninn #5 and https://github.com/RuneLind/huginn/pull/9 are open.`,
              },
            },
          ],
        },
      },
      { sourceFile: "shapes", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
      newPipelineScanState(),
    );
  test.each(CHANNELED)("mandated %s mints its kinds in the %s channel", (_name, channel, line, kinds) => {
    const minted =
      channel === "command"
        ? kindsMintedOnCommand(line)
        : channel === "brief"
          ? briefEvents(line).map((e) => String(e.kind)).sort()
          : kindsMintedFor(line).map(String).sort();
    expect(minted).toEqual(kinds);
  });
  test.each(gateShapes.shapes.filter((s) => s.channels.includes("brief")).map((s) => [s.name, s] as const))(
    "mandated %s stores its declared ref and nothing else, for a reviewer type (v29)",
    (_name, s) => {
      const x = s as { line: string; pr?: number | null; repo?: string };
      for (const type of ["code-reviewer", "opus-finder"]) {
        expect(briefEvents(x.line, type).map((e) => [e.prNumber, e.repo])).toEqual([[x.pr ?? null, x.repo ?? null]]);
      }
      // The line alone launches no review for any other type (#254).
      for (const type of ["general-purpose", "opus-implementer"]) expect(briefEvents(x.line, type)).toEqual([]);
    },
  );

  /**
   * The verify line's `(I injected)` slot is a VALUE the ledger reads, not
   * only text beside the kind: the fixture's line states 2 defects and 1
   * injected, and the ledger's parser must read both numbers off it.
   */
  test("the mandated verify line's (I injected) value is read, not only its kind", () => {
    const line = gateShapes.shapes.find((s) => s.name === "verify pass (stated)")!.line;
    const [st] = parseVerifyStatements(line);
    expect(st).toMatchObject({ defects: 2, injected: 1 });
  });

  /**
   * THE v17 CLAUSES OPEN A CLAUSE. The first cut read the split check anywhere
   * in a triviality or review-floor line, and the corpus replay minted one off
   * a line saying there was none: "Review skipped: plan page only, no code
   * change. No merge this session, so no split check. Docs: …". A clause starts
   * after a `;`, a dash or a sentence end, never mid-sentence.
   */
  test.each([
    ["triviality", "Review skipped: plan page only. No merge this session, so no split check. Docs: none."],
    ["review floor", "Review floor: code-reviewer (empirical). There was no split check: one PR only."],
    ["campaign", "campaign gate PR 2/6: reviewed by finders (empirical) — the closing gate: comes at PR 6."],
  ])("a %s line that only MENTIONS a v17 clause mints no clause", (_name, line) => {
    const minted = kindsMintedFor(line).map(String);
    expect(minted).not.toContain("gate-split-check");
    expect(minted).not.toContain("gate-closing");
  });

  test("...while a clause after a sentence end still mints", () => {
    expect(kindsMintedFor("**Review floor: code-reviewer, empirical.** split check: 1 PR / ~1h — continuing")).toContain(
      "gate-split-check",
    );
  });

  /**
   * #221's `review floor met …` (v16) OPENS a line these v17 joins then extend:
   * the `met` verdict word must still mint the review floor, and the joined
   * split-check and CI-paused clauses must mint beside it, in both channels.
   * Each line puts its first dash past the 40-character budget, so only `met`
   * can mint the review floor.
   */
  test.each<[string, string[]]>([
    ["Review floor met by the code-reviewer agent with a mandatory empirical pass — split check: 1 PR / ~1h — continuing", ["gate-review-floor", "gate-split-check"]],
    ["review floor met on netgate #8 by 4 opus-finders incl. empirical ; CI paused — review is the only gate", ["ci-paused", "gate-review-floor"]],
    [
      "Review floor met by the code-reviewer agent with a mandatory empirical pass — split check: 1 PR / ~1h — continuing; CI paused — review is the only gate",
      ["ci-paused", "gate-review-floor", "gate-split-check"],
    ],
  ])("v16 `met` with v17 joins: %p mints %p in both channels", (line, kinds) => {
    expect(kindsMintedFor(line).map(String).sort()).toEqual(kinds);
    expect(kindsMintedOnCommand(line)).toEqual(kinds);
  });

  /**
   * ...AND THE FIXTURE'S TWO HALVES ARE TIED TOGETHER, because nothing else ties
   * them. `line` is read only here and `phrase` only by
   * `scripts/check-markers-source.ts`, so editing `phrase` alone greens both
   * consumers at once — which is the exact repair that script's error text
   * forbids ("do not fix this by editing the fixture to match a phrase the
   * parser cannot read").
   *
   * CONTAINMENT IS THE WEAKER HALF OF THAT TIE, and says so rather than being
   * read as the whole of it: this assertion and its `anchor` twin below catch a
   * phrase replaced by an UNRELATED one, and nothing else. Shortening `"review
   * floor"` to `"floor"` keeps it inside both `line` and `anchor` and stays
   * green here — the extractor probe two tests down is what refuses that.
   *
   * `N` and `M` are the number placeholders the MANDATE writes into its
   * templates — "fix round N", "PR N/M" — where a stated line carries a digit.
   * Nothing else in a phrase is a metacharacter, so translating those two words
   * is the whole of the translation.
   */
  test.each(gateShapes.shapes.map((s) => [s.name, s.phrase, s.line] as const))(
    "fixture %s: its line states its phrase",
    (_name, phrase, line) => {
      // v24: `<scope>` is a repo-and-number or a slice name, `K` a count; v28: `B` a batch.
      const pattern = phrase
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        .replace("<scope>", "[\\w.-]+(?: #\\d+)?")
        .replace(/\bN\b/g, "\\d+")
        .replace(/\bM\b/g, "\\d+")
        .replace(/\bK\b/g, "\\d+")
        .replace(/\bB\b/g, "\\d+");
      expect(new RegExp(pattern, "i").test(line)).toBe(true);
    },
  );

  /**
   * The MANDATE side of the same entry, tied to the phrase for the same reason
   * and with one extra job: `scripts/check-markers-source.ts` asks
   * `includes(anchor.text)`, and an empty or unrelated anchor passes that
   * vacuously on every mandate there will ever be. `make check-markers` is
   * deliberately outside `make test` (it reads a file this repo does not own),
   * so nothing else in CI would ever look at these strings.
   */
  test.each(gateShapes.shapes.map((s) => [s.name, s.phrase, s.anchors] as const))(
    "fixture %s: each anchor is a mandate sentence that defines its phrase",
    (_name, phrase, anchors) => {
      expect(anchors.length).toBeGreaterThan(0);
      for (const a of anchors) expect(a.text.toLowerCase()).toContain(phrase.toLowerCase());
    },
  );

  /**
   * ...AND THE `phrase` IS ONE THE PARSER ACTUALLY READS, which containment
   * cannot ask. The phrase is put through the REAL extractor as the whole of a
   * stated line — `"review floor"` becomes `review floor: why` — and the kinds
   * that mints must be kinds this entry claims, with `kinds: []` minting
   * nothing. A shortened phrase mints nothing at all, so it is red here:
   * measured, `"floor:"`, `"gate:"`, `"check:"`, `"skipped:"` and
   * `"pass skipped:"` all mint `[]`.
   *
   * Kinds are a SUBSET, not an equality: the two joint lines (`campaign gate`,
   * `closing gate (campaign session):`) state a second gate in a clause the
   * phrase alone does not carry, so the probe mints one of the two kinds
   * `MANDATED` asserts for the full line above.
   */
  test.each(
    gateShapes.shapes.filter((s) => s.channels.includes("prose")).map((s) => [s.name, s.phrase, s.kinds as string[]] as const),
  )(
    "fixture %s: its phrase is one the extractor reads",
    (_name, phrase, kinds) => {
      // `0 findings` and not `why`: since v12 a `verify pass (fix round N):`
      // mints only when its value slot opens with a COUNT, and a probe whose
      // value is a bare word would report the mandate's own phrase as one this
      // parser cannot read. Every other kind takes a count as happily as a word.
      // A fix-loop kind mints only off a stated DECISION (v21 fix round 1), so
      // its probe carries one — still with the fixture's phrase as its head.
      // v28 fix round 1: a batch token needs digits on both sides of `batch`
      // (`fix round batch 2` and `batch B` refuse), so the batch shape's
      // placeholders are filled; every other phrase keeps its letters. v40 fix
      // round 1 batch 2: an unfilled verify template slot (`K items`) mints
      // nothing, so the probe fills it too.
      const head = phrase
        .replace("<scope>", "plan-card")
        .replace("fix round N batch B", "fix round 2 batch 1")
        .replace("K items", "2 items");
      const probe = kinds.includes("class-check")
        ? `${phrase}: round 3 on the probe — enumerating the state space`
        : kinds.includes("rebuild-check")
          ? `${phrase}: PR 2 — 3 decisions, 0 slice-changing — patching`
          : kinds.includes("fix-recheck")
            ? `${phrase}P3 fix round 1 batch 2): 3 remaining, 2 still apply, 1 dropped, 1 rewritten`
            : head.endsWith(":")
            ? `${head} 0 findings`
            : `${head}: 0 findings`;
      const minted = kindsMintedFor(probe).map(String);
      expect(minted.filter((k) => !kinds.includes(k))).toEqual([]);
      expect(minted.length > 0).toBe(kinds.length > 0);
    },
  );

  // ...and a `brief` entry's phrase is read in its channel: the label before a
  // PR URL is a declared target, and the label before free text is no
  // declaration, so the brief's prose refs are read as before v22 — and since
  // v26 the unreadable line is stated as `review-target-malformed`.
  test.each(gateShapes.shapes.filter((s) => s.channels.includes("brief")).map((s) => [s.name, s.phrase] as const))(
    "fixture %s: its phrase is one the extractor reads in a brief",
    (_name, phrase) => {
      expect(briefEvents(`${phrase} https://github.com/o/r/pull/1`).map((e) => [e.kind, e.prNumber, e.repo])).toEqual([
        ["review-launch", 1, "=o/r"],
      ]);
      expect(briefEvents(`${phrase} the local branch`).map((e) => [e.kind, e.prNumber, e.repo])).toEqual([
        ["review-launch", null, "="],
        ["review-target-malformed", null, null],
      ]);
    },
  );

  /**
   * ...and the five shapes v11 exists for, each RED at v10 (`origin/main`
   * 3d838e7) and each a real corpus line. Three are `gate-closing`: two whose
   * PARENTHETICAL exhausts `PHRASE_TAIL`'s 40-character free-text budget on its
   * own — both measure 50 characters between the brackets, 52 counting the
   * brackets, the ruler being the content the class has to span (the corpus's
   * other two overrunning parentheticals are 47 and 73) — and a campaign closing
   * gate written as a heading, whose three-word emphasised label fits neither the
   * bolded-LABEL branch (two words at most) nor the bare-adjective branch (which
   * cannot start on a `*`). That heading is a corpus shape, not a mandated one:
   * the mandate is `closing gate (campaign session): PR N/M — …`, which is in
   * `MANDATED` above. Two are `gate-verify`, whose bracket had to hold the
   * round's TARGET — a session landing two PRs states two of these lines and the
   * bare `(fix round N)` cannot tell them apart.
   */
  const V11_TARGETS: [PipelineEventKind, string][] = [
    [
      "gate-closing",
      "**Closing gate (jira-chat-first, all landed PRs + review mechanism):** three PRs landed.",
    ],
    [
      "gate-closing",
      "**Closing gate (campaign-adjacent work this session, both machines):** claude-usage #148.",
    ],
    ["gate-closing", "**Campaign closing gate:** PR 3/3 — all reviewed by a 3-finder fan-out."],
    ["gate-verify", "verify pass (#481 fix round 5): 3 findings — 1 low, 1 nit, 1 not-a-defect."],
    [
      "gate-verify",
      "**verify pass (PR #16, fix round 2): 4 findings — red→green 2/2 — nothing blocked.**",
    ],
  ];
  test.each(V11_TARGETS)("v11 target %s MINTS through the extractor: %p", (kind, line) => {
    expect(kindsMintedFor(line)).toContain(kind);
  });

  /**
   * THE TARGET GRAMMAR IS CLOSED, AND ITS CLOSURE IS ONE PROPERTY: every target
   * carries `#\d`. `VERIFY_ROUND_TARGET` is `(?:<repo>[ \t]{0,2})?#\d{1,6}` —
   * an issue or PR number, optionally qualified by a repo. There is no
   * alphabetic-only alternative, so the state space of "what alphabetic token
   * could open a narrative here" is EMPTY rather than enumerated: no spelling of
   * any word reaches `fix round` without a `#` and a digit behind it.
   *
   * The repo qualifier is `[A-Za-z][\w./-]{0,30}` — 31 characters, which holds
   * every repo coordinate the corpus and the mandate use (`muninn`,
   * `agent-usage`, `acme/meadow-api`) and is bounded so the qualifier cannot
   * itself become the free-text slot the grammar just closed. It is also not
   * load-bearing on its own: whatever it admits still has to be followed by
   * `#\d`.
   */
  const VERIFY_TARGET_POSITIVES: string[] = [
    "verify pass (#481 fix round 5): 3 findings — 1 low, 1 nit, 1 not-a-defect.",
    "verify pass (PR #16, fix round 2): 4 findings — red→green 2/2.",
    "verify pass (#481, #482 fix round 3): 0 findings across both.",
  ];
  test.each(VERIFY_TARGET_POSITIVES)("a digit-bearing verify target mints: %p", (line) => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    expect(marker.re.test(line)).toBe(true);
    expect(kindsMintedFor(line)).toContain("gate-verify");
  });

  /**
   * ...AND THE PRICE OF THE CLOSURE, ASSERTED AS A LOSS RATHER THAN NARRATED.
   * A bare repo name is no longer a target, so all THREE removed corpus lines —
   * `huginn` ×2 and `muninn` ×1 — refuse where the first spelling of the target
   * grammar minted them. That is a DELIBERATE −3 on `gate-verify` recall
   * (246 → 243 over the pinned corpus), taken because `gate-verify` is read by
   * the ledger as a compliance FACT and its enumerated stoplist was a sample,
   * not a state space: 46 single alphabetic tokens walked straight past it.
   * Restoring the three lines means restoring the word alternative, which is why
   * they are pinned as refusals here — so re-admitting them is a decision
   * someone makes on purpose. Fix round 2 claimed all three were pinned while
   * pinning two; `(huginn fix round 1)` is the one it missed, spelled here from
   * the sweep's own removed-line list.
   */
  const VERIFY_BARE_REPO_REFUSED: string[] = [
    "Verify pass (huginn fix round 1): 7 findings — red→green 24/24 (6 existence).",
    "verify pass (huginn fix round 2): 3 findings — 2 fixed.",
    "verify pass (muninn fix round 1): 0 findings — clean.",
  ];
  test.each(VERIFY_BARE_REPO_REFUSED)("a bare repo name is deliberately NOT a target: %p", (line) => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    expect(marker.re.test(line)).toBe(false);
    expect(kindsMintedFor(line)).not.toContain("gate-verify");
  });

  /**
   * THE STOPLIST'S STATE SPACE, AS NEGATIVES. Each of these is one alphabetic
   * token in front of `fix round` — the exact shape the deleted
   * `VERIFY_ROUND_STOPWORD` had to enumerate, and every one of them minted an
   * atomic "a verify pass ran" fact against a line saying it did not. None is on
   * the deleted list; that is the point. Under the digit-bearing grammar they
   * are refused not because they are listed but because they carry no `#\d`,
   * which no rewording changes.
   */
  const VERIFY_BAREWORD_TOKENS = ["omitted", "TODO", "quoted", "pretend"];
  test.each(VERIFY_BAREWORD_TOKENS)("a bare word is not a verify target: %p", (word) => {
    const line = `verify pass (${word} fix round 2): 0 findings`;
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    expect(marker.re.test(line)).toBe(false);
    expect(kindsMintedFor(line)).not.toContain("gate-verify");
  });

  /**
   * ...and the same hole through the COMMA-JOINED slot, which the stoplist could
   * not see at all: two off-list tokens joined by a comma read as "two targets"
   * and carried a whole clause of narrative into a compliance fact.
   */
  const VERIFY_COMMA_NARRATIVE = [
    "verify pass (rerun, later fix round 3): 0 findings",
  ];
  test.each(VERIFY_COMMA_NARRATIVE)("two comma-joined words are not targets: %p", (line) => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    expect(marker.re.test(line)).toBe(false);
    expect(kindsMintedFor(line)).not.toContain("gate-verify");
  });

  test("the parenthetical class excludes a colon, a quote and an apostrophe", () => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-closing")!;
    // 42 colon-free characters: long enough that the trailing colon sits at
    // offset 44, past alternative 1, whichever extra character is spliced in.
    const body = "all landed PRs plus every review mechanism";
    expect(marker.re.test(`closing gate (${body}): x`)).toBe(true);
    for (const bad of [":", '"', "'", "`"]) {
      expect(marker.re.test(`closing gate (${body}${bad} x): x`)).toBe(false);
      expect(kindsMintedFor(`closing gate (${body}${bad} x): x`)).not.toContain("gate-closing");
    }
  });

  /**
   * The emphasis run may lead the bare adjective ONLY when the adjective is
   * itself a `GATE_LABEL_WORD`, and the allowlist is ONE word deep. Widen it
   * either way and the leg stops being a leg: to any short word it is the
   * paste-intro hole one asterisk pair away (`**Example closing gate:`, how a
   * session pasting the rule writes it), and to `GATE_LABEL_WORDS` it admits a
   * word of free text inside the heading (`**Campaign merge closing gate:`).
   *
   * The parenthetical tail alternative is ONE BALANCED GROUP *for the traffic
   * that reaches it*: a parenthetical which has already overrun the 40-character
   * budget cannot then reach a colon by crossing a second bracket pair, and one
   * carrying a quotation is a quotation. It does not make the tail non-nesting —
   * see the budget tests above.
   *
   * `VERIFY_PASS_PHRASE`'s bracket holds a TARGET, not free text. Everything
   * below states the opposite of a verify pass having run — eleven negations,
   * narratives and citations, every one of which minted an atomic compliance
   * fact under the 40-character budget that shipped first.
   */
  const V11_NEGATIVES: [PipelineEventKind, string][] = [
    ["gate-closing", "**Example closing gate: three PRs landed, all reviewed."],
    // The two-word mutant: `GATE_LABEL_WORD` → `GATE_LABEL_WORDS` mints this.
    ["gate-closing", "**Campaign merge closing gate: three PRs landed, all reviewed."],
    // Both bracket rows OPEN where a gate may open and run past alternative 1's
    // 40-character budget, so the only thing that can refuse them is the
    // parenthetical alternative's own class. Widen that class to `[^\n]` and
    // both mint — which is what makes them assertions rather than decoration.
    ["gate-closing", "closing gate (see the note (b) below, all landed PRs enumerated): a paste."],
    // THESE THREE PIN v10, NOT THIS PR. Each is refused by the PRE-EXISTING
    // tokens rule — the announcement carries no `(fix round` the target grammar
    // could even be reached through — so all three refuse identically at
    // `origin/main` 3d838e7 and here, and their extractor twins below are
    // likewise v10 assertions. Kept because the announcement class is what the
    // tokens rule exists for; counted as pinning existing behaviour rather than
    // as evidence for the widening.
    ["gate-verify", "Verify pass (still running on the round-2 diff): status while it works:"],
    // The eleven that the 40-character budget admitted and the target grammar
    // refuses. Each states that no verify pass ran, or quotes a rule about one.
    ["gate-verify", "verify pass (skipped fix round 2): x"],
    ["gate-verify", "verify pass (I skipped the fix round entirely): …"],
  ];
  test.each(V11_NEGATIVES)("v11 negative %s MINTS NOTHING through the extractor: %p", (kind, line) => {
    expect(kindsMintedFor(line)).not.toContain(kind);
  });

  /**
   * A PROMISE IS NOT A FACT (v12, round-9 R9-2) — the kind's first NARROWING.
   *
   * `verify pass (fix round 4): pending — dispatching now` states a round and a
   * colon, so every v9/v11 guard passes it: those are fail-closed against
   * NEGATIONS inside the bracket, and this line negates nothing. The ledger
   * reads `gate-verify` as an atomic "a verify pass ran" FACT, so the four such
   * rows the round-9 audit counted are claims their own transcripts do not make.
   *
   * Through the EXTRACTOR as well as the regex, because a regex is not the
   * pipeline — and on the `skipped` branch too, since a skip is exactly as much
   * a stated decision as a pass.
   */
  const VERIFY_PROMISES = [
    "verify pass (fix round 4): pending — dispatching now",
    // FIX ROUND 1 — the five spellings the first, stoplist-shaped fix let
    // through. None of them is on any list; all of them state no count, which
    // is why the count rule refuses them without knowing the words.
    "verify pass (fix round 4): not yet run",
    // ...and the BYPASS: with an em-dash tail, `PHRASE_TAIL`'s
    // `[^\n:"'`]{0,40}?[—–]` alternative backtracked past the promise word, so
    // a lookahead placed after the tail never ran. Both dashes, both branches.
    "verify pass (fix round 4) — pending — will report back",
    "verify pass skipped — pending — comments only",
    // ...and the two DECLARED recall losses: a real result stated without
    // opening on its count. The mandate puts the count first, and refusing
    // these is what makes the rule a property instead of a judgment call.
    "verify pass (fix round 4): **pending** — dispatching now",
  ];
  test.each(VERIFY_PROMISES)("a promised verify pass mints nothing: %p", (line) => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    expect(marker.re.test(line)).toBe(false);
    expect(kindsMintedFor(line)).not.toContain("gate-verify");
  });

  /**
   * ...AND THE NARROWING STOPS AT THE VALUE SLOT, which is what keeps it from
   * eating the statements it is meant to keep. Each line below states a real
   * count first and only then mentions something still running — the residual
   * this refusal declares rather than closes, since no shape rule can tell a
   * provisional count from a final one.
   */
  const VERIFY_PROMISE_NEGATIVES = [
    "verify pass (fix round 4): 0 findings — the follow-up is pending",
    // The em-dash TAIL is a mandated spelling too, so the count rule has to
    // read the slot after a dash exactly as it reads the slot after a colon —
    // the same alternative the bypass above rode in on.
    "verify pass (fix round 2) — 3 findings, 1 defect — merged",
    "verify pass (fix round 4): 2 findings — red→green 2/2 — dispatching the merge",
  ];
  test.each(VERIFY_PROMISE_NEGATIVES)("a stated tally still mints: %p", (line) => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    expect(marker.re.test(line)).toBe(true);
    expect(kindsMintedFor(line)).toContain("gate-verify");
  });

  /**
   * ...AND A STATED SKIP WEARING THE PASS BRANCH'S BRACKET, which a count rule
   * alone would have thrown away. Measured over the local corpus while this fix
   * was being written: TEN such lines against six real promises, every one of
   * them a compliant decision. The skip word sits on either side of the
   * terminator, and both spellings are corpus shapes.
   */
  const VERIFY_BRACKETED_SKIPS = [
    "verify pass (fix round 6): skipped — docs-only, no behaviour change.",
    "- verify pass (fix round 2): skipped: comments only.",
  ];
  test.each(VERIFY_BRACKETED_SKIPS)(
    "a stated skip in the bracket is still a skip, and mints: %p",
    (line) => {
      const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
      expect(marker.re.test(line)).toBe(true);
      expect(kindsMintedFor(line)).toContain("gate-verify");
    },
  );

  /**
   * The narrowing rides BOTH anchorings. The compressed campaign line and the
   * ad-hoc review-floor line carry the verify as a mid-line CLAUSE
   * (`clauseRe`), and a refusal applied to the line-opening anchor alone would
   * leave the clause as a way around it — the campaign form being the one the
   * ledger reads most.
   */
  test("a promise inside a compressed campaign line mints the campaign, not the verify", () => {
    const line =
      "campaign gate PR 2/6: reviewed by code-reviewer (empirical) — verify pass " +
      "(fix round 1): pending — split check: 2 PRs / ~3h — continuing.";
    const kinds = kindsMintedFor(line);
    expect(kinds).toContain("gate-campaign");
    expect(kinds).toContain("gate-split-check");
    expect(kinds).not.toContain("gate-verify");
  });

  test("...and a stated one inside the same line still mints all three", () => {
    const line =
      "campaign gate PR 2/6: reviewed by code-reviewer (empirical) — verify pass " +
      "(fix round 1): 0 findings — red→green 2/2 — split check: 2 PRs / ~3h — continuing.";
    const kinds = kindsMintedFor(line);
    expect(kinds).toContain("gate-campaign");
    expect(kinds).toContain("gate-split-check");
    expect(kinds).toContain("gate-verify");
  });

  test("a promise inside a review-floor line mints the floor, not the verify", () => {
    const line = "Review floor: code-reviewer (empirical) — verify pass (fix round 1): dispatching.";
    const kinds = kindsMintedFor(line);
    expect(kinds).toContain("gate-review-floor");
    expect(kinds).not.toContain("gate-verify");
  });

  /**
   * FIX ROUND 2 — the EXTRACTOR half of the promised-skip finding. The parser
   * has its own mirror of these assertions; both ends need pinning, because a
   * row that mints and then parses as nothing is a row nobody can audit.
   */
  const PROMISED_SKIPS = [
    "verify pass (fix round 2) skipped: pending a decision",
    "verify pass (fix round 4): sløyfet — pending",
  ];
  test.each(PROMISED_SKIPS)("a promised skip mints nothing: %p", (line) => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    expect(marker.re.test(line)).toBe(false);
    expect(kindsMintedFor(line)).not.toContain("gate-verify");
  });

  /**
   * ...and the skip word has to BE the value, not a word near it. Matching it
   * anywhere in the run before the terminator read a round SCOPED to skipped
   * tests, and a round stated ON a skipped PR, as stated skips.
   */
  const SKIP_NEAR_MISSES = [
    "verify pass (fix round 3, skipped tests): pending",
    "verify pass (fix round 3) on the skipped PR: pending",
  ];
  test.each(SKIP_NEAR_MISSES)("a skip word outside the value slot mints nothing: %p", (line) => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    expect(marker.re.test(line)).toBe(false);
    expect(kindsMintedFor(line)).not.toContain("gate-verify");
  });

  /**
   * FIX ROUND 4 — the `verify pass skipped:` branch joins the class. Round 3
   * composed the bracketed spelling and left this one on `VERIFY_LEAD`, so
   * seven promise spellings minted here and refused on the sibling. Both
   * members of every pair are asserted on the EXTRACTOR, as the parser asserts
   * them on its own end.
   */
  const VERIFY_BRANCH_PAIRS: [string, string][] = [
    ["verify pass skipped: (pending a decision)", "verify pass (fix round 2): skipped: (pending a decision)"],
    ["verify pass skipped: ; pending", "verify pass (fix round 2): skipped: ; pending"],
  ];
  test.each(VERIFY_BRANCH_PAIRS)("both branches refuse: %p / %p", (bare, bracketed) => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    for (const line of [bare, bracketed]) {
      expect(marker.re.test(line)).toBe(false);
      expect(kindsMintedFor(line)).not.toContain("gate-verify");
    }
  });

  test("...and both branches still mint a stated reason", () => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    for (const line of [
      "verify pass skipped: comments only",
      "verify pass (fix round 2): skipped: comments only",
    ]) {
      expect(marker.re.test(line)).toBe(true);
      expect(kindsMintedFor(line)).toContain("gate-verify");
    }
  });

  /**
   * FIX ROUND 5 — the two bound corrections, on the extractor.
   *
   * (a) THE JOIN'S WHITESPACE. Round 4 wrote the class as `[ \t]` plus
   * punctuation, which dropped NBSP, CR, the vertical tab and every Unicode
   * space — so `skipped,<NBSP>pending` minted where `skipped, pending` refused.
   * `[^\S\n]` is exactly "whitespace but not a newline".
   *
   * (b) THE PROMISE GAP. Composing the join run alone on the `skipped:` branch
   * narrowed it from the lead's eleven characters to six, so seven spaces
   * before a promise walked past the refusal. The gap is the union of both.
   */
  const VERIFY_GAP_SHAPES = [
    ["NBSP", "verify pass (fix round 2): skipped,\u00a0pending"],
    ["seven spaces", "verify pass skipped:       pending"],
    ["emphasis inside the lead", "verify pass skipped:    **  pending"],
  ];
  test.each(VERIFY_GAP_SHAPES)("a promise behind %s mints nothing", (_n, line) => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    expect(marker.re.test(line)).toBe(false);
    expect(kindsMintedFor(line)).not.toContain("gate-verify");
  });

  test("...and a NEWLINE is still not a join", () => {
    // The other half of the same class: `\s` carried the newline, and a quote
    // is a LINE — the next paragraph's first word is not this statement's
    // disposition. Since fix round 1 batch 2 a skip with nothing after it on
    // its line states no reason, so the next line neither refuses it nor
    // supplies one: both mint nothing, for the empty reason.
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    expect(marker.re.test("verify pass (fix round 6): skipped\n\npending on the rerun")).toBe(false);
    expect(marker.re.test("verify pass (fix round 6): skipped\n\ncomments only")).toBe(false);
    expect(marker.re.test("verify pass (fix round 6): skipped — comments only\n\npending on the rerun")).toBe(true);
  });

  /**
   * THE TWO WIDTHS THE STRUCTURAL TEST CANNOT PIN. It derives its expectation
   * FROM the constant, so a widened constant passes it — the same hole `H2`
   * covers for `VERIFY_RUN`. One boundary value-test per constant, per end.
   */
  test("`VERIFY_LEAD` is four spaces, three emphasis characters, four spaces", () => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    const line = (a: number, e: number, b: number) =>
      `verify pass (fix round 2):${" ".repeat(a)}${"*".repeat(e)}${" ".repeat(b)}3 findings`;
    expect(marker.re.test(line(4, 3, 4))).toBe(true);
    expect(marker.re.test(line(5, 3, 4))).toBe(false);
    expect(marker.re.test(line(4, 4, 4))).toBe(false);
    expect(marker.re.test(line(4, 3, 5))).toBe(false);
  });

  test("`VERIFY_EMPH` is four characters of space and emphasis", () => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    const line = (n: number) => `verify pass (fix round 2) skipped${"*".repeat(n)}: comments only`;
    expect(marker.re.test(line(4))).toBe(true);
    expect(marker.re.test(line(5))).toBe(false);
  });

  /**
   * FIX ROUND 3 — THE CLASS. The value slot was spelled twice, once per end,
   * and every round re-opened a gap in one copy: the em-dash tail, then the
   * 20-character run, then the JOIN class three characters short of English.
   * These are the round-3 spellings, pinned on the EXTRACTOR; the parser has
   * the same list, and a structural test asserts the two ends compose the same
   * constants rather than agreeing by inspection.
   */
  const VERIFY_PROMISE_JOINS = [
    "verify pass (fix round 2): skipped, pending a decision",
    "verify pass (fix round 2): skipped … pending",
    "verify pass (fix round 2): skipped; pending",
  ];
  test.each(VERIFY_PROMISE_JOINS)("a promise behind ANY join mints nothing: %p", (line) => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    expect(marker.re.test(line)).toBe(false);
    expect(kindsMintedFor(line)).not.toContain("gate-verify");
  });

  /**
   * THE TERMINATOR RULE, pinned separately and labelled as such (fix round 4).
   * `verify pass skipped, pending` refuses because it states no TERMINATOR —
   * not because of the join class — so it was a vacuous control for the join:
   * no mutation of the join, its width or the promise words made it fail.
   */
  test("a statement with no terminator mints nothing, whatever follows", () => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    for (const line of ["verify pass skipped, pending", "verify pass skipped, comments only"]) {
      expect(marker.re.test(line)).toBe(false);
      expect(kindsMintedFor(line)).not.toContain("gate-verify");
    }
  });

  test("a skip word 21-40 characters into the run still mints, as a PASS", () => {
    // The two ends bounded that run at 20 and at 40, so this line minted as a
    // pass and parsed as a skip with its tally dropped. One width now.
    const line =
      "verify pass (fix round 3) on the PR whose CI everyone skipped: 4 findings, 0 defects";
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    expect(marker.re.test(line)).toBe(true);
    expect(kindsMintedFor(line)).toContain("gate-verify");
  });

  /**
   * THE DEFECT SLOT NEEDS NO PHRASE CHANGE, and this is the assertion that says
   * so. The mandated line grew a `, D defects` token after its findings count
   * (round-9 R9-2); the marker's tail ends at the mandated colon, so everything
   * the slot adds sits in free text this extractor never reads. Both spellings
   * mint, in both languages, and the OLD slotless form goes on minting — the
   * corpus has ~300 rows in it.
   */
  const VERIFY_SLOT_LINES = [
    "verify pass (fix round 2): 4 findings, 1 defect — red→green 3/3 — merged.",
    // v15: the injected slot rides after D and is free text to the marker too.
    "verify pass (fix round 2): 4 funn, 2 defekter (1 innført) — rød→grønn 3/3 — fikset.",
  ];
  test.each(VERIFY_SLOT_LINES)("the defect slot is free text to the marker: %p", (line) => {
    const marker = PROSE_GATE_MARKERS.find((m) => m.kind === "gate-verify")!;
    expect(marker.re.test(line)).toBe(true);
    expect(kindsMintedFor(line)).toContain("gate-verify");
  });
});

/**
 * A `cd` TO A DIRECTORY ABOVE THE PROJECT IS A MIS-KEY, NOT A REPO (v12,
 * round-9 R9-5).
 *
 * `cd /Users/rune/source/private && gh pr merge 513 …` from a muninn session
 * keyed that merge to `/Users/rune/source/private` — a directory holding a dozen
 * checkouts, which names no repository, confirms against no git history and
 * folds with none of muninn's other rows. The session's own project is the
 * answer BECAUSE it is under that directory.
 */
describe("a parent-directory cd keys to the session's project (v12)", () => {
  const parent = inSession("p_parent");
  const one = (uuid: string) => parent.find((e) => e.uuid === uuid && e.kind === "merge-cmd")!;

  test("a cd to a strict PARENT of the project keys to the project", () => {
    expect(one("s-parent")).toMatchObject({ prNumber: 21, repo: CU });
    // Stated as an inequality too: the failure being fixed is a key that names a
    // directory rather than a repository, so the row that proves it fixed is the
    // one that shows the directory gone.
    expect(one("s-parent").repo).not.toBe("/Users/rune/source/private");
  });

  test("...and a SIBLING whose path is a string prefix is not a parent", () => {
    // `/Users/rune/source/priv` is a prefix of `/Users/rune/source/private/…`
    // and is not above it. The separator lives inside the comparison for exactly
    // this: a prefix test without it rewrites a merge run in one directory into
    // a repo it never touched.
    expect(one("s-parentsibling")).toMatchObject({
      prNumber: 22,
      repo: "/Users/rune/source/priv",
    });
  });
});

/**
 * MARKERS v13 — THE GATE ON THE MERGE COMMAND (round-10 R10-1).
 *
 * The R9-1 deny hook made the gate line ride on the merge command as a leading
 * `# gate:` comment, and the round-10 audit measured what that cost the ledger:
 * 43 of 43 merge invocations carried the comment and 14 landed merges stated
 * the gate nowhere else, while two merges (muninn #550, #555) lost their
 * `merge-cmd` row outright — the comment's apostrophe opened a quoted span the
 * `--body`'s own apostrophe closed, and the real verb sat inside it.
 */
describe("the merge command's leading `# gate:` comment (v13)", () => {
  const eventsFor = (command: string) =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "cmd-probe",
        timestamp: "2026-09-18T00:00:00.000Z",
        sessionId: "cmd-probe",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_gate", name: "Bash", input: { command } }],
        },
      },
      { sourceFile: "probe", isProjectRoot: (p: string) => p === "/repo", fallbackProject: "/repo", host: "h" },
      newPipelineScanState(),
    ).filter((e) => e.kind !== "verb-flags");

  // THE MEASURED SHAPE, rebuilt with invented prose (muninn #550, replayed
  // 2026-09-18): the comment's apostrophe opens a span that CLOSES on the
  // `--body`'s own apostrophe, so the mask never desyncs and the fallback that
  // rescues `echo don't && gh pr merge` never fires — the verb is simply gone.
  // The body's escaped quotes are load-bearing, not decoration: after the
  // apostrophe span closes mid-body, the next `\"` opens a double-quoted span
  // whose escapes carry it to the body's real closing quote, which is what
  // swallows the third apostrophe and leaves the whole command balanced.
  const GATE_LINE =
    "# gate: closing gate (campaign session): PR 4/4 — acme #41 — reviewed by a four-angle " +
    "fan-out incl. empirical; split check: 1 PR this session / ~2h — continuing because " +
    "this is the slate's last PR";
  const MERGE_LINE =
    'cd /repo && gh pr merge 41 --squash --subject "Fold the rail into one row (#41)" ' +
    '--body "Render the page\'s rail. The chip spells \\"unset\\" and \\"missing\\" so the ' +
    'row\'s state is legible." && git checkout -q main';

  test("a comment's apostrophes no longer blank the merge verb", () => {
    const evs = eventsFor(`${GATE_LINE}\n${MERGE_LINE}`);
    expect(evs.find((e) => e.kind === "merge-cmd")).toMatchObject({
      prNumber: 41,
      toolUseId: "tu_gate",
    });
  });

  test("...and the gate kinds in that comment mint on the merge's own tool_use", () => {
    const evs = eventsFor(`${GATE_LINE}\n${MERGE_LINE}`);
    const closing = evs.find((e) => e.kind === "gate-closing");
    expect(closing).toBeDefined();
    // The merge's OWN id: an association with no window and no heuristic.
    expect(closing!.toolUseId).toBe("tu_gate");
    expect(closing!.quote).toContain("closing gate (campaign session)");
  });

  test("the compressed campaign comment mints its three clauses", () => {
    const evs = eventsFor(
      "# gate: campaign gate PR 2/4: reviewed by a 3-angle opus-finder fan-out, " +
        "incl. empirical; split check: 2 PRs / ~3h — continuing because the slate is short; " +
        "CI paused — review is the only gate\ngh pr merge 12 --squash",
    );
    const kinds = evs.map((e) => e.kind).sort();
    expect(kinds).toContain("gate-campaign");
    expect(kinds).toContain("gate-split-check");
    expect(evs.find((e) => e.kind === "gate-campaign")!.prNumber).toBe(2);
    expect(evs.every((e) => e.toolUseId === "tu_gate")).toBe(true);
  });

  test("TEMPLATE text mints no gate, exactly as the hook denies it", () => {
    const evs = eventsFor(
      "# gate: closing gate (campaign session): PR N/M — <repo> #X — reviewed by " +
        "<mechanism, incl. empirical>\ngh pr merge 41 --squash",
    );
    expect(evs.map((e) => e.kind)).toEqual(["merge-cmd"]);
  });

  // #342: fable-orchestrate's campaign templates end in a `<ci run>` slot. The
  // literal templates, and a line filled in all but that slot, mint no gate.
  test.each([
    "campaign gate PR N/M: reviewed by <mechanism, incl. empirical>; split check: N PRs / ~Xh — continuing because …; <ci run>",
    "closing gate (campaign session): PR N/M — <repo> #X — reviewed by <mechanism, incl. empirical>; split check: 1 PR this session / ~Xh; <ci run>",
    "campaign gate PR 2/3: reviewed by code-reviewer (incl. empirical); split check: 2 PRs / ~3h — continuing because on plan; <ci run>",
  ])("a campaign template with its <ci run> slot mints no gate: %p", (line) => {
    expect(eventsFor(`# gate: ${line}\ngh pr merge 41 --squash`).map((e) => e.kind)).toEqual(["merge-cmd"]);
  });

  test("a leading comment that states no gate mints only the merge", () => {
    const evs = eventsFor("# merging the docs branch\ngh pr merge 41 --squash");
    expect(evs.map((e) => e.kind)).toEqual(["merge-cmd"]);
  });

  test("a gate comment on a command that merges NOTHING mints nothing", () => {
    // The comment is a copy for the hook, and the hook only ever sees a merge.
    // A gate minted off a `git status` would be a compliance fact about no merge.
    const evs = eventsFor("# gate: Review floor: reviewed by code-reviewer\ngit status");
    expect(evs).toEqual([]);
  });
});

/**
 * VERDICTS FROM `SubagentHandback` (round-10 R10-2).
 *
 * Since Claude Code 2.1.272 a subagent delivers its report as a tool call and
 * its final assistant text reads "Report delivered." The extractor read that
 * text, and verdict rows fell to 0 of 19 launches on 2026-09-16.
 */
describe("a reviewer's handback carries the verdict (v13)", () => {
  const ctx = { sourceFile: "sub", isProjectRoot: () => false, fallbackProject: "/repo", host: "h" };
  const REPORT =
    "Verdict: 6 findings, 1 defect — the fix round injected one inert change.\n" +
    "Empirical pass: ran the suite against the real store.";
  const entry = (blocks: unknown[]) => ({
    type: "assistant",
    uuid: "hb-1",
    sessionId: "s-hb",
    isSidechain: true,
    agentId: "a9999999999999999",
    attributionAgent: "opus-finder",
    timestamp: "2026-09-18T01:00:00.000Z",
    message: { role: "assistant", content: blocks },
  });

  test("the handback's message is the verdict, not the closing text", () => {
    const run = reviewRunFromEntry(
      entry([
        { type: "text", text: "Report delivered." },
        { type: "tool_use", id: "tu_hb", name: "SubagentHandback", input: { message: REPORT } },
      ]),
      ctx,
      "agent-a9999999999999999.jsonl",
    );
    expect(run).not.toBeNull();
    expect(run!.findingsCount).toBe(6);
    expect(run!.empirical).toBe(true);
    expect(run!.markersVersion).toBe(PIPELINE_MARKERS_VERSION);
  });

  test("a handback-only entry (no text block at all) still yields the verdict", () => {
    const run = reviewRunFromEntry(
      entry([{ type: "tool_use", id: "tu_hb", name: "SubagentHandback", input: { message: REPORT } }]),
      ctx,
      "agent-a9999999999999999.jsonl",
    );
    expect(run?.findingsCount).toBe(6);
  });

  test("...and the OLD path: the transcript's final text is the report, an earlier one is not (v29)", () => {
    // Pinned so the path for pre-2.1.272 transcripts cannot be dropped silently.
    const final = (text: string, isFinal: boolean) =>
      reviewRunFromEntry(
        entry([{ type: "text", text }]),
        ctx,
        "agent-a9999999999999999.jsonl",
        false,
        undefined,
        undefined,
        isFinal,
      );
    const old = final(REPORT, true);
    expect(old?.findingsCount).toBe(6);
    expect(old?.empirical).toBe(true);
    expect(old?.source).toBe("text");
    // The same report on an entry that is not the last is interim prose.
    expect(final(REPORT, false)).toBeNull();
    // "Report delivered." as the last entry is a report with no closing line:
    // a row, count null; the handback before it outranks it in the store.
    expect(final("Report delivered.", true)).toMatchObject({ findingsCount: null, verdictQuote: "Report delivered." });
  });

  test("an implementer's handback is never a review run, whatever its brief (v29, E4)", () => {
    const run = reviewRunFromEntry(
      { ...entry([{ type: "tool_use", id: "tu_hb", name: "SubagentHandback", input: { message: REPORT } }]), attributionAgent: "opus-implementer" },
      ctx,
      "agent-a9999999999999999.jsonl",
      true,
    );
    expect(run).toBeNull();
  });

  test("a handback with no closing line is still a review, count null; a text with one in the same entry wins", () => {
    const hb = (text?: string) =>
      reviewRunFromEntry(
        entry([
          ...(text ? [{ type: "text", text }] : []),
          { type: "tool_use", id: "tu_hb", name: "SubagentHandback", input: { message: "## Findings\n1. a race\n2. a leak" } },
        ]),
        ctx,
        "agent-a9999999999999999.jsonl",
        false,
        undefined,
        undefined,
        false,
      );
    expect(hb()).toMatchObject({ findingsCount: null, source: "handback", verdictQuote: "2. a leak" });
    expect(hb("Verdict: 2 findings — ran the suite")).toMatchObject({ findingsCount: 2, source: "text" });
  });
});

/**
 * THE URL FORM OF A PR REFERENCE (round-10 R10-3).
 *
 * The 2026-09-16 clickable-link rule makes every PR reference in prose a full
 * URL, so a scoped verify line now reads `verify pass
 * (https://github.com/RuneLind/muninn/pull/470 fix round 1): …`. The v11 scope
 * grammar demands a `#N` and refused it, which drops the statement entirely.
 */
describe("a verify round scoped by URL still mints (v13)", () => {
  const mint = (line: string) =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "url-probe",
        timestamp: "2026-09-18T02:00:00.000Z",
        sessionId: "url-probe",
        message: { role: "assistant", content: [{ type: "text", text: line }] },
      },
      { sourceFile: "probe", isProjectRoot: () => false, fallbackProject: "/repo", host: "h" },
      newPipelineScanState(),
    ).map((e) => e.kind);

  test("the URL scope mints a gate-verify", () => {
    expect(
      mint("**verify pass (https://github.com/RuneLind/muninn/pull/470 fix round 1)**: 3 findings, 0 defects — merged"),
    ).toContain("gate-verify");
  });

  test("...and a line the extractor mints is a line the PARSER reads", () => {
    // MINT-THEN-PARSE, over the scope shape that broke the pair: two
    // comma-joined URL targets are 96 characters and the parser's own bracket
    // was a free-text `[^()\n]{0,60}?`, so v13 minted a `gate-verify` row whose
    // statement no verify number could ever count. Both ends compose
    // `VERIFY_ROUND_SCOPE` now; this is the end-to-end proof that they agree.
    const line =
      "verify pass (https://github.com/acme-org/widget/pull/31, " +
      "https://github.com/acme-org/gadget/pull/32 fix round 2): 4 findings, 1 defect — merged";
    expect(mint(line)).toContain("gate-verify");
    const [st] = parseVerifyStatements(line);
    expect(st?.round).toBe(2);
    expect(st?.findings).toBe(4);
    expect(st?.defects).toBe(1);
  });

  test("...and the bare `owner/repo#N` scope does too", () => {
    expect(mint("verify pass (RuneLind/muninn#470 fix round 2): 1 finding, 0 defects — merged")).toContain(
      "gate-verify",
    );
  });
});

/**
 * FIX ROUND 1 — THE COMMAND CHANNEL'S OWN GAPS.
 *
 * Four finders read the v13 command channel. What they found is here: a merge
 * verb the matcher cannot see at all, a comment the blanker skips, a comment
 * the hook would DENY minting a gate anyway, and the kind allowlist that no
 * test could kill.
 */
describe("fix round 1 — the command channel", () => {
  const eventsFor = (command: string, id = "tu_fx") =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: `fx-${id}`,
        timestamp: "2026-09-18T00:00:00.000Z",
        sessionId: "fx-probe",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id, name: "Bash", input: { command } }],
        },
      },
      {
        sourceFile: "probe",
        isProjectRoot: (p: string) => p === "/repo",
        fallbackProject: "/repo",
        host: "h",
      },
      newPipelineScanState(),
    ).filter((e) => e.kind !== "verb-flags");

  /**
   * A MERGE INSIDE `if …; then … fi` IS A MERGE (finding D).
   *
   * muninn #551 landed from `if gh pr view …; then gh pr merge … ; fi` with a
   * `# gate:` comment and seven review launches behind it, and minted no
   * `merge-cmd` row at all: `then` is a command position and the anchor class
   * did not carry it. An invisible merge takes its whole gate story with it, and
   * it takes the DENOMINATOR too — "40 of 40 landed merges gated" is a share of
   * a population this gap edits.
   */
  test("`then` is a command position", () => {
    const evs = eventsFor("if gh pr checks 551; then gh pr merge 551 --squash; fi");
    expect(evs.find((e) => e.kind === "merge-cmd")?.prNumber).toBe(551);
  });

  test("...and so are `do`, `else` and `{`", () => {
    expect(eventsFor("for r in a b; do gh pr merge 7 --squash; done").map((e) => e.kind)).toEqual([
      "merge-cmd",
    ]);
    expect(
      eventsFor("if false; then true; else gh pr merge 8 --squash; fi").find(
        (e) => e.kind === "merge-cmd",
      )?.prNumber,
    ).toBe(8);
    expect(
      eventsFor("{ gh pr merge 9 --squash; }").find((e) => e.kind === "merge-cmd")?.prNumber,
    ).toBe(9);
  });

  /**
   * THE BLANKER'S OWN GUARD SKIPPED A COMMAND THAT OPENS WITH A BLANK LINE
   * (finding E). The loop tolerates blank lines before the comment; the guard
   * in front of it did not, so a command written with a leading newline lost
   * its gate — and, in the apostrophe shape, its merge.
   */
  test("a blank first line does not hide the gate comment", () => {
    const evs = eventsFor("\n# gate: Review floor: reviewed by code-reviewer\ngh pr merge 5 --squash");
    expect(evs.find((e) => e.kind === "gate-review-floor")?.toolUseId).toBe("tu_fx");
  });

  test("...and does not hide the merge behind the comment's apostrophe", () => {
    // The blanker's own reason for existing, one blank line further in: the
    // comment's apostrophe opens a span the `--body`'s closes, so the mask
    // stays balanced, the desync fallback never fires, and the verb is gone.
    // A guard blind to a leading newline made the repair blind to it too.
    const evs = eventsFor(
      "\n# gate: closing gate (campaign session): PR 4/4 — acme #41 — reviewed by a " +
        "four-angle fan-out incl. empirical; split check: 1 PR this session / ~2h — " +
        "continuing because this is the slate's last PR\n" +
        'cd /repo && gh pr merge 41 --squash --subject "Fold the rail into one row (#41)" ' +
        '--body "Render the page\'s rail. The chip spells \\"unset\\" and \\"missing\\" so the ' +
        'row\'s state is legible." && git checkout -q main',
    );
    expect(evs.find((e) => e.kind === "merge-cmd")?.prNumber).toBe(41);
  });

  /**
   * THE HOOK'S PHRASE TEST, MIRRORED (finding F).
   *
   * `merge-gate-deny.sh` allows a merge only when the `# gate:` comment states
   * one of four phrases. A comment carrying a split check ALONE is denied by the
   * hook, so a merge that ran carried something else — and minting a gate off
   * the denied text credits the merge with a statement the mechanism rejected.
   */
  test("a comment stating only a split check mints no gate", () => {
    const evs = eventsFor(
      "# gate: split check: 2 PRs / ~3h — continuing because the slate is short\ngh pr merge 5 --squash",
    );
    expect(evs.map((e) => e.kind)).toEqual(["merge-cmd"]);
  });

  test("...while the same clause BESIDE a review floor mints both", () => {
    const evs = eventsFor(
      "# gate: Review floor: reviewed by code-reviewer, incl. empirical; split check: " +
        "2 PRs / ~3h — continuing because the slate is short\ngh pr merge 5 --squash",
    );
    expect(evs.map((e) => e.kind).sort()).toEqual([
      "gate-review-floor",
      "gate-split-check",
      "merge-cmd",
    ]);
  });

  /**
   * THE KIND ALLOWLIST, KILLABLE (finding N). `COMMAND_GATE_KINDS` excludes
   * `gate-verify`: a fix round's tally is a statement about a round, not a gate
   * for the merge the comment rides on. Nothing failed if the exclusion was
   * dropped, so the rule was a comment rather than a rule.
   */
  test("a verify tally inside the gate comment mints no gate-verify", () => {
    const evs = eventsFor(
      "# gate: Review floor: reviewed by code-reviewer — verify pass (fix round 1): " +
        "3 findings, 0 defects — merged\ngh pr merge 5 --squash",
    );
    expect(evs.map((e) => e.kind).sort()).toEqual(["gate-review-floor", "merge-cmd"]);
  });
});

/**
 * FIX ROUND 1 — THE HANDBACK (finding K).
 *
 * Last-wins across several handbacks, the final text as the fallback when the
 * handback states no verdict, and the tool NAME as a load-bearing guard.
 */
describe("fix round 1 — reading the handback", () => {
  const ctx = {
    sourceFile: "sub",
    isProjectRoot: () => false,
    fallbackProject: "/repo",
    host: "h",
  };
  const entry = (blocks: unknown[]) => ({
    type: "assistant",
    uuid: "hb-fx",
    sessionId: "s-hb-fx",
    isSidechain: true,
    agentId: "a8888888888888888",
    attributionAgent: "opus-finder",
    timestamp: "2026-09-18T01:00:00.000Z",
    message: { role: "assistant", content: blocks },
  });
  const run = (blocks: unknown[]) =>
    reviewRunFromEntry(entry(blocks), ctx, "agent-a8888888888888888.jsonl");
  const handback = (message: string) => ({
    type: "tool_use",
    id: "tu_hb",
    name: "SubagentHandback",
    input: { message },
  });

  test("the LAST handback of an entry wins", () => {
    // A first call that was cut short and a second that carries the report is a
    // real shape, and the same rule the verdict itself settles on: the closing
    // statement is the complete one.
    const r = run([
      handback("Verdict: 2 findings, 0 defects — partial, re-running the empirical pass."),
      handback("Verdict: 7 findings, 1 defect — empirical pass ran against the real store."),
    ]);
    expect(r?.findingsCount).toBe(7);
  });

  test("the handback WINS over a final text that also states a verdict", () => {
    // The order matters and the fixture has to say so: with "Report delivered."
    // in the text block, reading the text FIRST reaches no verdict and falls
    // through to the handback anyway, so only two competing verdicts can
    // distinguish the two orders.
    const r = run([
      handback("Verdict: 7 findings, 1 defect — empirical pass ran against the real store."),
      { type: "text", text: "Verdict: 4 findings, 0 defects — empirical pass ran." },
    ]);
    expect(r?.findingsCount).toBe(7);
  });

  test("a handback with no verdict falls back to the final text", () => {
    const r = run([
      handback("Handing back."),
      { type: "text", text: "Verdict: 4 findings, 0 defects — empirical pass ran." },
    ]);
    expect(r?.findingsCount).toBe(4);
  });

  test("the tool NAME guard is load-bearing: SendMessage carries a `message` too", () => {
    // `SendMessage`'s input is a string `message` as well, and it is a note to
    // another agent rather than a report. Reading it would stamp a verdict on a
    // launch that has not closed.
    const r = run([
      {
        type: "tool_use",
        id: "tu_sm",
        name: "SendMessage",
        input: { message: "Verdict: 99 findings, 9 defects — ignore me, I am a peer note." },
      },
      { type: "text", text: "Verdict: 4 findings, 0 defects — empirical pass ran." },
    ]);
    expect(r?.findingsCount).toBe(4);
  });

  test("the handback is capped like the prose it replaces", () => {
    // 64 KiB (`MAX_MARKER_TEXT_LEN`). A report is a report either way, and the
    // cap is what keeps a megabyte out of a regex — so a verdict stated past it
    // is not read, exactly as it is not read in a text block.
    const r = run([
      handback(`${"filler line\n".repeat(7000)}Verdict: 5 findings, 0 defects — empirical pass ran.`),
    ]);
    // A review still (v29, E3), with the count past the cap unread.
    expect(r?.findingsCount).toBeNull();
    // ...and the same report inside the cap IS read, so the null above is the
    // cap and not the shape.
    expect(run([handback("Verdict: 5 findings, 0 defects — empirical pass ran.")])?.findingsCount).toBe(5);
  });
});

/**
 * MARKERS v15 — MERGE STATE (round-11 R11-3).
 *
 * Three instrument defects, each measured in the round-11 window: a hook-test
 * payload minted a "skills #551" merge, two landed merges lost their result
 * half at a scan increment, and the mini keyed laptop merges from a sibling
 * worktree to muninn (claude-usage #210).
 */
describe("merge state (v15)", () => {
  const eventsFor = (
    command: string,
    isProjectRoot: (p: string) => boolean = (p) => p === "/repo",
    fallbackProject = "/repo",
  ) =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "v15-probe",
        timestamp: "2026-09-28T00:00:00.000Z",
        sessionId: "v15-probe",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_v15", name: "Bash", input: { command } }],
        },
      },
      { sourceFile: "probe", isProjectRoot, fallbackProject, host: "h" },
      newPipelineScanState(),
    );
  const merges = (command: string) =>
    eventsFor(command)
      .filter((e) => e.kind === "merge-cmd")
      .map((e) => e.prNumber);

  test("a heredoc opener inside a quoted string opens no body (the 499cc4fe phantom)", () => {
    // The shape session 499cc4fe ran against the deny hook, reduced: the last
    // string holds `<<'EOF'`, whose "body" never meets a bare EOF line and so
    // swallowed the closing quote; the desynced mask then fell back to the raw
    // text and read the first string's `then gh pr merge 551` as a merge.
    const cmd =
      'for c in "if true; then gh pr merge 551 --squash; fi" "python3 - <<\'EOF\'\n' +
      'gh pr merge 9\nEOF"; do echo "$c"; done';
    expect(merges(cmd)).toEqual([]);
  });

  test("...nor does one in a single-quoted JSON test payload", () => {
    const cmd =
      "printf '{\"tool_input\":{\"command\":\"if true; then gh pr merge 551 --squash; fi\"}," +
      "\"transcript_path\":\"/nonexistent\"}' | bash hooks/merge-gate-deny.sh";
    expect(merges(cmd)).toEqual([]);
  });

  test("a desynced mask no longer re-reads BALANCED quotes", () => {
    // `don't` runs the mask off the end; the raw fallback then read the
    // double-quoted test string as a merge. The v15 view steps over the stray
    // apostrophe and keeps the balanced string blanked.
    expect(merges('echo don\'t; printf "if true; then gh pr merge 5; fi"')).toEqual([]);
    // ...and the merge on the same line never ran either (fix round 2): the
    // shell rejects the line, so this is no merge, not a rescued one.
    expect(merges("echo don't && gh pr merge 3 --squash")).toEqual([]);
  });

  test("a heredoc inside `\"$(cat <<'EOF'` is still a heredoc", () => {
    // The dominant squash shape: the opener sits inside a double-quoted
    // argument, in a `$(…)` that is a fresh quoting context.
    const cmd =
      'gh pr merge 216 --squash --subject "Ship it (#216)" --body "$(cat <<\'EOF\'\n' +
      "The body mentions gh pr merge 999 and it's fine.\nEOF\n)\"";
    expect(merges(cmd)).toEqual([216]);
    // ...and the body is still a BODY, which is where a composed subject is
    // read: lose the `$(` context and this composition mints nothing.
    const composed = eventsFor(
      'MSG="$(cat <<\'EOF\'\nShip it (#216)\n\nIt\'s the body.\nEOF\n)" && printf \'%s\' "$MSG" | pbcopy',
    );
    expect(composed.filter((e) => e.kind === "squash-composed").map((e) => e.prNumber)).toEqual([216]);
  });

  test("an apostrophe in a mid-command comment does not un-strip a body", () => {
    // Read as a quote, the comment's apostrophe would pair with the body's and
    // leave the body's merge line at command position, balanced.
    const cmd = "cd /repo # don't worry\ncat <<EOF > plan.md\nit's the plan\ngh pr merge 5 --squash\nEOF";
    expect(merges(cmd)).toEqual([]);
  });

  test("a result that prints the merge's own squash commit is merge-ok beside a failure line", () => {
    // Seeded as a resumed read is: the stored command window is what says the
    // result's last line is this merge's own `git log -1` (fix round 1).
    const quote = ["gh", "pr", "merge"].join(" ") + " 5 --squash && git pull && git log --oneline -1";
    const state = newPipelineScanState([{ toolUseId: "tu_ok", prNumber: 5, repo: "/repo", quote }]);
    const result = (text: string, id = "tu_ok") =>
      pipelineEventsFromEntry(
        {
          type: "user",
          uuid: `r-${text.length}`,
          timestamp: "2026-09-28T00:00:01.000Z",
          sessionId: "v15-probe",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: id, content: text }],
          },
        },
        { sourceFile: "probe", isProjectRoot: () => false, fallbackProject: "/repo", host: "h" },
        state,
      ).map((e) => `${e.kind}:${e.prNumber}`);
    // A compound command: this PR landed, a later one was refused.
    expect(result("GraphQL: Pull request #6 is not mergeable\nab3d6c7f Ship five (#5)")).toEqual([
      "merge-ok:5",
    ]);
    // Another PR's commit is not this merge's evidence.
    expect(result("GraphQL: Pull request #6 is not mergeable\nab3d6c7f Ship six (#6)")).toEqual([]);
  });

  test("a sibling worktree this host cannot see keys to its checkout (#210)", () => {
    const cu = "/src/claude-usage";
    const cmd = "cd /src/claude-usage-wt-r10 && gh pr merge 209 --squash";
    // The mini: neither the worktree nor anything above it is a root, and the
    // session's project is muninn.
    const mini = eventsFor(cmd, (p) => p === cu || p === "/src", "/src/muninn");
    expect(mini.find((e) => e.kind === "merge-cmd")).toMatchObject({ prNumber: 209, repo: cu });
    // The laptop, while the worktree exists: the key stays the worktree and the
    // ledger folds it (`canonRepoKey`), as through v14.
    const laptop = eventsFor(cmd, (p) => p === cu || p === "/src/claude-usage-wt-r10", "/src/muninn");
    expect(laptop.find((e) => e.kind === "merge-cmd")!.repo).toBe("/src/claude-usage-wt-r10");
  });
});

/**
 * ...and the pairing across a SCAN INCREMENT, through the real scanner and both
 * sinks: the command in one read, its result in the next. Through v14 the
 * pending map died with the first read, and muninn #571 and claude-usage #217
 * read `merge-unconfirmed` on the mini for it.
 */
describe("merge-ok pairs across a scan increment (v15)", () => {
  const SID = "a1b2c3d4-0000-4000-8000-000000000571";
  const cmdLine = JSON.stringify({
    type: "assistant",
    uuid: "inc-cmd",
    timestamp: "2026-09-23T06:48:14.484Z",
    sessionId: SID,
    cwd: "/repo",
    message: {
      role: "assistant",
      content: [
        { type: "tool_use", id: "tu_inc", name: "Bash", input: { command: "gh pr merge 571 --squash" } },
      ],
    },
  });
  const resultLine = JSON.stringify({
    type: "user",
    uuid: "inc-res",
    timestamp: "2026-09-23T06:48:20.647Z",
    sessionId: SID,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tu_inc", content: "ab3d6c7f Date a page (#571)" }],
    },
  });

  const runIncrements = (scanner: UsageScanner, dir: string) => {
    const proj = join(dir, "-repo");
    mkdirSync(proj, { recursive: true });
    const file = join(proj, `${SID}.jsonl`);
    writeFileSync(file, cmdLine + "\n");
    scanner.scan([{ dir, host: "h" }]);
    // The result lands after the first read: an append, so the second read
    // resumes at the stored offset rather than re-reading from 0.
    appendFileSync(file, resultLine + "\n");
    const later = new Date(Date.now() + 5_000);
    utimesSync(file, later, later);
    scanner.scan([{ dir, host: "h" }]);
  };

  test("in memory", () => {
    const dir = mkdtempSync(join(tmpdir(), "cu-inc-"));
    try {
      const scanner = new UsageScanner({ isProjectRoot: (p) => p === "/repo" });
      runIncrements(scanner, dir);
      const ok = [...scanner.pipelineEvents.values()].filter((e) => e.kind === "merge-ok");
      expect(ok.map((e) => [e.toolUseId, e.prNumber])).toEqual([["tu_inc", 571]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("in SQLite, where the seed is a query", () => {
    const dir = mkdtempSync(join(tmpdir(), "cu-inc-"));
    const store = new SqliteStore(join(dir, "inc.db"), { host: "h" });
    try {
      const scanner = makeScanner(store, (p) => p === "/repo");
      runIncrements(scanner, join(dir, "tree"));
      const rows = store.db
        .query("SELECT kind, tool_use_id AS id, merge_ok AS ok FROM pipeline_merge_event")
        .all();
      expect(rows).toEqual([{ kind: "merge-cmd", id: "tu_inc", ok: 1 }]);
      // ...and the seed is only what is still waiting: once paired, nothing.
      expect(store.pendingMergeCommands(SID)).toEqual([]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * MARKERS v15, FIX ROUND 1 — ONE LEXER, and the merge-ok evidence narrowed.
 *
 * The verb search read a second quote mask that knew no comments, escapes or
 * `$'…'` quotes, so an apostrophe in any of them paired with the `'` of the
 * standard `--body "$(cat <<'EOF'` and blanked a real merge (aksje-trader #23
 * on the mini). The verb view now comes from the same walk that splits heredocs.
 */
describe("v15 fix round 1: one lexer", () => {
  // Built by concatenation: the verb is what a deny hook greps commands for.
  const V = ["gh", "pr", "merge"].join(" ");
  const heredocMerge = (n: number) => `${V} ${n} --squash --body "$(cat <<'EOF'\nbody, it's done\nEOF\n)"`;
  const run = (
    command: string,
    isRoot: (p: string) => boolean = (p) => p === "/repo",
    fallbackProject = "/repo",
    state = newPipelineScanState(),
    id = "tu_fr1",
  ) =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: `fr1-${id}`,
        timestamp: "2026-09-28T00:00:00.000Z",
        sessionId: "fr1",
        message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] },
      },
      { sourceFile: "probe", isProjectRoot: isRoot, fallbackProject, host: "h" },
      state,
    );
  const merges = (command: string) =>
    run(command)
      .filter((e) => e.kind === "merge-cmd")
      .map((e) => e.prNumber);

  test.each<[string, string, number[]]>([
    ["an apostrophe in a mid-command comment line", `git pull\n# it's green\n${heredocMerge(12)}`, [12]],
    ["...and in a trailing comment", `cd /x/muninn # Rune's checkout\n${heredocMerge(13)}`, [13]],
    ["a backslash-escaped apostrophe", `echo don\\'t && ${heredocMerge(19)}`, [19]],
    ["an escaped quote inside $'…'", `printf $'it\\'s\\n' && ${heredocMerge(22)}`, [22]],
    // Fix round 2: an unclosed quote is a syntax error, and the shell runs
    // nothing from the line that opened it (`bash -c "echo don't && echo RAN"`
    // prints only the error).
    ["a bare contraction the shell would reject", `echo it's ok && ${heredocMerge(40)}`, []],
    [
      "aksje-trader #23, as the mini stored it",
      "cd /Users/rune/source/private/aksje-trader\n# Strip the (#N) suffix so gh doesn't duplicate it\n" +
        `gh pr edit 23 --title "Fix launchd"\n${V} 23 --squash --body "$(cat <<'EOF'\n` +
        "the generator's bare \"uv run\" never resolved\nEOF\n)\" 2>&1 | tail -8",
      [23],
    ],
  ])("%s mints its number", (_name, command, expected) => {
    expect(merges(command)).toEqual(expected);
  });

  test("a heredoc opener inside a string opens no body, so the next line runs", () => {
    // The lexer-unique effect: a quote-blind split reads `<<EOF` in the string
    // as an opener and swallows the merge on the next line as its body.
    expect(merges(`"use <<EOF to start"\n${V} 5`)).toEqual([5]);
  });

  test("`<<\\EOF` opens a heredoc", () => {
    expect(merges(`cat <<\\EOF > plan.md\n${V} 6 --squash\nEOF`)).toEqual([]);
  });

  test("the #210 fold needs its checkout to be a project root", () => {
    // Only `/x` is a root: folding `tools-wt-old` onto `/x/tools` would name a
    // repository this host has never seen.
    const cmd = `cd /x/tools-wt-old && ${V} 9 --squash`;
    const e = run(cmd, (p) => p === "/x", "/elsewhere").find((x) => x.kind === "merge-cmd")!;
    expect(e.repo).not.toBe("/x/tools");
    expect(e.repo).toBe("/x");
  });

  test("the #210 fold strips a harness worktree first", () => {
    const cu = "/src/claude-usage";
    const cmd = `cd /src/claude-usage-wt-r10/.claude/worktrees/abc && ${V} 209 --squash`;
    const e = run(cmd, (p) => p === cu || p === "/src", "/src/muninn").find((x) => x.kind === "merge-cmd")!;
    expect(e.repo).toBe(cu);
  });

  describe("merge-ok beside a failure phrase", () => {
    const resultFor = (command: string, text: string) => {
      const state = newPipelineScanState();
      run(command, undefined, undefined, state, "tu_ok");
      return pipelineEventsFromEntry(
        {
          type: "user",
          uuid: "fr1-result",
          timestamp: "2026-09-28T00:00:01.000Z",
          sessionId: "fr1",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_ok", content: text }] },
        },
        { sourceFile: "probe", isProjectRoot: () => false, fallbackProject: "/repo", host: "h" },
        state,
      ).map((e) => `${e.kind}:${e.prNumber}`);
    };
    const refused = "GraphQL: Pull request #6 is not mergeable";

    test("with --subject, only that exact subject line is evidence", () => {
      const cmd = `${V} 5 --squash --subject "Ship five (#5)" && git log --oneline -20`;
      expect(resultFor(cmd, `${refused}\nab3d6c7f Ship five (#5)`)).toEqual(["merge-ok:5"]);
      // Another commit that happens to carry (#5) is not this merge's.
      expect(resultFor(cmd, `${refused}\nab3d6c7f An older five (#5)`)).toEqual([]);
    });

    test("without --subject, only a `git log -1` that ends the command, on its last line", () => {
      const ok = `${V} 5 --squash && git pull && git log --oneline -1`;
      expect(resultFor(ok, `${refused}\nUpdating 1..2\nab3d6c7f Ship five (#5)`)).toEqual(["merge-ok:5"]);
      // The sha anchor is the evidence: a bare subject line is not a commit.
      expect(resultFor(ok, `${refused}\nShip five (#5)`)).toEqual([]);
      // A wider log, or one read in another repo, may print an old (#5) of its own.
      expect(resultFor(`${V} 5 --squash && git log --oneline -20`, `${refused}\nab3d6c7f Old (#5)`)).toEqual([]);
      expect(
        resultFor(`${V} 5 --squash && cd /other && git log --oneline -1`, `${refused}\nab3d6c7f Old (#5)`),
      ).toEqual([]);
    });

    test("the Projects (classic) deprecation warning is not a failure", () => {
      const warn =
        "GraphQL: Projects (classic) is being deprecated in favor of the new Projects experience, see: " +
        "https://github.blog/changelog/2024-05-23-sunset-notice-projects-classic/. (repository.pullRequest.projectCards)";
      expect(resultFor(`${V} 5 --squash`, warn)).toEqual(["merge-ok:5"]);
      // ...while a real GraphQL refusal beside it still vetoes.
      expect(resultFor(`${V} 5 --squash`, `${warn}\n${refused}`)).toEqual([]);
    });
  });
});

/**
 * MARKERS v15, FIX ROUND 2 — the seed window reads the ledger's truncation
 * rule, the lexer reads an unclosed quote as the shell does, and heredoc
 * terminators match as bash matches them.
 */
describe("v15 fix round 2", () => {
  // Built by concatenation: the verb is what a deny hook greps commands for.
  const V = ["gh", "pr", "merge"].join(" ");
  const heredocMerge = (n: number) => `${V} ${n} --squash --body "$(cat <<'EOF'\nbody, it's done\nEOF\n)"`;
  const ctx = (isRoot: (p: string) => boolean = (p) => p === "/repo") => ({
    sourceFile: "probe",
    isProjectRoot: isRoot,
    fallbackProject: "/repo",
    host: "h",
  });
  const run = (command: string, state = newPipelineScanState(), isRoot?: (p: string) => boolean) =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "fr2-cmd",
        timestamp: "2026-09-28T00:00:00.000Z",
        sessionId: "fr2",
        message: { role: "assistant", content: [{ type: "tool_use", id: "tu_fr2", name: "Bash", input: { command } }] },
      },
      ctx(isRoot),
      state,
    );
  const merges = (command: string) =>
    run(command)
      .filter((e) => e.kind === "merge-cmd")
      .map((e) => e.prNumber);
  const result = (state: ReturnType<typeof newPipelineScanState>, text: string) =>
    pipelineEventsFromEntry(
      {
        type: "user",
        uuid: "fr2-result",
        timestamp: "2026-09-28T00:00:01.000Z",
        sessionId: "fr2",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_fr2", content: text }] },
      },
      ctx(),
      state,
    ).map((e) => `${e.kind}:${e.prNumber}`);
  /** The merge-ok a resumed read mints, seeded from the command's STORED quote. */
  const seededResult = (command: string, text: string) => {
    const stored = run(command).find((e) => e.kind === "merge-cmd")!;
    const state = newPipelineScanState([{ toolUseId: "tu_fr2", prNumber: stored.prNumber, repo: "/repo", quote: stored.quote }]);
    return { bytes: Buffer.byteLength(stored.quote, "utf8"), ok: result(state, text) };
  };
  const refused = "GraphQL: Pull request #6 is not mergeable";

  describe("finding 1: a window cut through a multi-byte character is a cut window", () => {
    // `truncateMessageText` backs off to a character boundary, so a window cut
    // through `æ` is 511 bytes, and `>= 512` read it as whole: the window then
    // ENDED in the first `git log -1`, whose repo is not the one the last log
    // printed from.
    const head = `${V} 5 --squash --body "`;
    const tail = `" && git log --oneline -1 -- docs/`;
    const pad = "x".repeat(511 - Buffer.byteLength(head + tail, "utf8"));
    const cmd = `${head}${pad}${tail}æøå.md; cd ../other && git log --oneline -1`;

    test("the cut window keeps no git-log evidence", () => {
      const { bytes, ok } = seededResult(cmd, `${refused}\nabc1234 An old commit in the other repo (#5)`);
      expect(bytes).toBe(511);
      expect(ok).toEqual([]);
    });

    test("an ASCII window at the cap is cut too", () => {
      const ascii = `${V} 5 --squash --body "${"x".repeat(520)}" && git pull && git log --oneline -1`;
      const { bytes, ok } = seededResult(ascii, `${refused}\nabc1234 Ship five (#5)`);
      expect(bytes).toBe(512);
      expect(ok).toEqual([]);
    });

    test("...while a cut window keeps its --subject evidence", () => {
      // The cut leaves `--body "` open: that quote is the cap's, not a line the
      // shell rejected, so the verb before it is still read.
      const subj = `${V} 5 --squash --subject "Ship five (#5)" --body "${"x".repeat(520)}" && git log --oneline -1`;
      const { bytes, ok } = seededResult(subj, `${refused}\nabc1234 Ship five (#5)`);
      expect(bytes).toBeGreaterThanOrEqual(509);
      expect(ok).toEqual(["merge-ok:5"]);
    });

    test("an uncut window keeps its git-log evidence", () => {
      const short = `${V} 5 --squash && git pull && git log --oneline -1`;
      expect(seededResult(short, `${refused}\nabc1234 Ship five (#5)`).ok).toEqual(["merge-ok:5"]);
    });
  });

  describe("finding 3: an unclosed quote runs nothing from its line on", () => {
    test.each<[string, string, number[]]>([
      ["a merge after an unclosed quote on its own line", `echo a; ${V} 6 && echo don't`, []],
      ["a merge on a line before the unclosed quote", `${V} 8 --squash\necho don't`, [8]],
      ["a verb on the line after one that opens an unclosed quote", `echo ok\nprintf %s "\n${V} 9`, []],
      ["an unclosed quote on the verb's line", `echo "it is\n${V} 7`, []],
    ])("%s", (_name, command, expected) => {
      expect(merges(command)).toEqual(expected);
    });

    test("the cut starts at the OUTERMOST open quote, so a rejected line names no repo", () => {
      // `-R` is read off the whole `cd` view; the lines from `echo "$(` on
      // never run, including the `gh pr view -R` nested inside it.
      const e = run(`${V} 5 --squash\necho "$(\ngh pr view -R acme/other\necho 'x`).find(
        (x) => x.kind === "merge-cmd",
      )!;
      expect(e.repo).toBe("/repo");
    });
  });

  describe("finding 5: surviving mutants", () => {
    test("M12: the landed line must be the LAST line of a `git log -1` result", () => {
      const state = newPipelineScanState();
      run(`${V} 5 --squash && git pull && git log --oneline -1`, state);
      expect(result(state, `${refused}\nabc1234 Ship five (#5)\nAlready up to date.`)).toEqual([]);
    });

    test("M09b: --subject evidence is the exact subject, not a line containing it", () => {
      const state = newPipelineScanState();
      run(`${V} 5 --squash --subject "Ship five (#5)" && git log --oneline -3`, state);
      expect(result(state, `${refused}\nabc1234 Revert "Ship five (#5)" (#9)`)).toEqual([]);
    });

    test("M24: the repo key reads the comment-blanked view", () => {
      const e = run(`cd /x/muninn # Rune's checkout\n${heredocMerge(13)}`, undefined, (p) => p === "/x/muninn").find(
        (x) => x.kind === "merge-cmd",
      )!;
      expect(e.repo).toBe("/x/muninn");
    });
  });

});

/**
 * THE REVIEW JOIN, EXTRACTION HALF (markers v16, round-11 R11-1 and R11-2).
 */
describe("v16: the handback row survives the closer", () => {
  const ctx = { sourceFile: "sub", isProjectRoot: () => false, fallbackProject: "/repo", host: "h" };
  const at = (min: number) => `2026-09-26T13:${String(min).padStart(2, "0")}:00.000Z`;
  const entry = (min: number, blocks: unknown[]) => ({
    type: "assistant",
    uuid: `u-${min}`,
    sessionId: "s-hb",
    isSidechain: true,
    agentId: "abbd2e209f51bfb8b",
    attributionAgent: "opus-finder",
    timestamp: at(min),
    message: { role: "assistant", content: blocks },
  });
  const file = "agent-abbd2e209f51bfb8b.jsonl";
  // The measured shape: the handback carries the report (and its empirical
  // evidence), the closer after it restates the count and nothing else.
  const handback = entry(10, [
    {
      type: "tool_use",
      id: "tu_hb",
      name: "SubagentHandback",
      input: { message: "**Verdict: 11 findings, 7 of them production defects.**\n\n## What I executed\n- `bun test` on the branch." },
    },
  ]);
  const closer = entry(11, [
    { type: "text", text: "Report delivered to the orchestrator: 11 findings, 7 production defects." },
  ]);

  test("both entries parse, and the sources say which is which", () => {
    const hb = reviewRunFromEntry(handback, ctx, file)!;
    const tx = reviewRunFromEntry(closer, ctx, file)!;
    expect([hb.source, hb.empirical]).toEqual(["handback", true]);
    expect([tx.source, tx.empirical]).toEqual(["text", false]);
  });

  test("the later line-less text row does NOT replace the handback row — Map and SQLite agree", () => {
    const hb = reviewRunFromEntry(handback, ctx, file)!;
    const tx = reviewRunFromEntry(closer, ctx, file)!;
    expect(reviewRunSupersedes(hb, tx)).toBe(false);
    // ...while a later report with a closing line still replaces an earlier
    // one, one with the line replaces one without whatever the order, and
    // between two without, the later wins (v29 fix round 1).
    expect(reviewRunSupersedes(hb, { ...hb, timestamp: at(20) })).toBe(true);
    expect(reviewRunSupersedes(tx, hb)).toBe(true);
    expect(reviewRunSupersedes(tx, { ...tx, timestamp: at(30) })).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "cu-r11-"));
    try {
      const store = new SqliteStore(join(dir, "u.db"), { host: "h" });
      store.upsertReviewRun(hb);
      store.upsertReviewRun(tx);
      const row = () =>
        store.db.query("SELECT source, empirical, verdict_quote AS q FROM review_run").get() as {
          source: string;
          empirical: number;
          q: string;
        };
      expect(row().source).toBe("handback");
      expect(row().empirical).toBe(1);
      expect(row().q.startsWith("**Verdict: 11 findings")).toBe(true);
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the R10-2 fall-through is kept: a verdict-less handback lets the text parse", () => {
    const run = reviewRunFromEntry(
      entry(12, [
        { type: "tool_use", id: "tu_hb", name: "SubagentHandback", input: { message: "Handing back." } },
        { type: "text", text: "Verdict: 3 findings." },
      ]),
      ctx,
      file,
    );
    expect(run?.source).toBe("text");
    expect(run?.findingsCount).toBe(3);
  });
});

describe("v16: empirical is what the reviewer RAN (fix round 1)", () => {
  // The prose rules survive as the fallback for a transcript with no tool
  // calls at all (a legacy or foreign one).
  test.each([
    "## What I executed\n- the red tree",
    "Tally: 4 findings, 1 defect. Red→green 18/18.",
  ])("the prose fallback counts %p", (report) => {
    expect(reportShowsExecution(report)).toBe(true);
  });

  test.each([
    "Perf not measured. Verdict: 2 findings.",
    "I did not run anything.",
  ])("the prose fallback does not count %p", (report) => {
    expect(reportShowsExecution(report)).toBe(false);
  });

  test.each<[string, boolean]>([
    ["cd /r && bun test test/a.test.ts", true],
    ["ssh example-mini 'cd ~/x && bun test'", true],
    // Reading, searching and moving files runs no code.
    ["git diff origin/main...HEAD -- src/a.ts", false],
    // A heredoc's body is data, and a quoted `|` separates nothing.
    ["cat > /tmp/notes.md <<'EOF'\nbun test\nEOF", false],
    ['echo "run bun test later"', false],
  ])("bashExecutes(%p) is %p", (command, want) => {
    expect(bashExecutes(command)).toBe(want);
  });

  const ctx = { sourceFile: "sub", isProjectRoot: () => false, fallbackProject: "/repo", host: "h" };
  const f = "agent-a1234567890abcdef.jsonl";
  const entry = (content: unknown[]) => ({
    type: "assistant",
    uuid: "u",
    sessionId: "s",
    isSidechain: true,
    agentId: "a1234567890abcdef",
    attributionAgent: "opus-finder",
    timestamp: "2026-09-26T13:00:00.000Z",
    message: { role: "assistant", content },
  });
  const said = (text: string) => entry([{ type: "text", text }]);
  const ran = (command: string) => entry([{ type: "tool_use", id: "tu", name: "Bash", input: { command } }]);
  const read = entry([{ type: "tool_use", id: "tu_r", name: "Read", input: { file_path: "/r/a.ts" } }]);
  const activity = (...entries: unknown[]) => reviewerActivityOf(entries.map((e) => JSON.stringify(e)).join("\n"));

  test.each([
    // The round-11 false positives: the word, a quoted tally, a code
    // discussion, a declined angle, an empty execution section.
    "Verdict: 2 findings. No empirical pass possible on a docs-only diff.",
    "Verdict: 2 findings. The hook exits with `exit 0` on a skip.",
  ])("a reviewer that only READ is not empirical, whatever it wrote: %p", (report) => {
    const run = reviewRunFromEntry(said(report), ctx, f, false, activity(read, ran("git diff main")));
    expect(run?.empirical).toBe(false);
  });

  test.each([
    ["Jeg kjørte testene. Verdict: 2 findings.", "cd /r && bun test"],
    ["Verdict: 2 findings.", "npx tsc -b"],
    ["Verdict: 2 findings.", "pwsh -File probe.ps1"],
  ])("a reviewer that RAN code is empirical, whatever it wrote: %p", (report, command) => {
    const run = reviewRunFromEntry(said(report), ctx, f, false, activity(read, ran(command)));
    expect(run?.empirical).toBe(true);
  });

  test("the handback is not an action, and the lazy form is read the same", () => {
    const handback = entry([
      { type: "tool_use", id: "tu_hb", name: "SubagentHandback", input: { message: "Verdict: 1 finding. I ran bun test." } },
    ]);
    const acc = { toolUses: 0, executing: 0 };
    addReviewerActivity(acc, handback);
    expect(acc).toEqual({ toolUses: 0, executing: 0 });
    // No tool call at all: the prose decides ("I ran …").
    expect(reviewRunFromEntry(handback, ctx, f, false, acc)?.empirical).toBe(true);
    expect(reviewRunFromEntry(said("Verdict: 1 finding."), ctx, f, false, () => activity(ran("bun test")))?.empirical).toBe(true);
  });
});

describe("v16: the launch names its PR by URL, and its repo", () => {
  // Every candidate ref, strongest form first; which one is the TARGET is the
  // ledger's call (fix round 2), see "v16 fix round 2" below.
  const refs = (prompt: string) => launchPrRefs(prompt).map((r) => [r.pr, r.repo, r.form, ...(r.joined ? ["joined"] : [])]);
  test.each<[string, (string | number | null)[][]]>([
    ["Review muninn PR https://github.com/RuneLind/muninn/pull/591 (branch x)", [[591, "RuneLind/muninn", "url"]]],
    // The measured mis-number: the brief reviews …/pull/588 and names #586 later.
    [
      "Review muninn PR https://github.com/RuneLind/muninn/pull/588 (rebuilds #586)",
      [[588, "RuneLind/muninn", "url"], [586, "rebuilds", "bare"]],
    ],
    // A URL outranks a bare reference, even one to its LEFT.
    ["Follow-up to #217. Review https://github.com/RuneLind/muninn/pull/590", [[590, "RuneLind/muninn", "url"], [217, "to", "bare"]]],
    ["Review muninn #591 before merge", [[591, "muninn", "bare"]]],
    // A number the brief MARKS as a PR carries the mark, with or without a word.
    ["Review muninn PR #591 before merge", [[591, "muninn PR", "bare"]]],
    [
      "Review PR #331 in /r/meadow-e2e-tests with the sender PR meadow-web #3108",
      [[331, "Review PR", "bare"], [3108, "meadow-web", "bare"]],
    ],
    ["Adversarial review (PR #562) of /Users/rune/x", [[562, "PR", "bare"]]],
    ["Verify RuneLind/netgate-monitoring#8 fix round 1", [[8, "RuneLind/netgate-monitoring", "slug"]]],
    ["Review the branch hardening-pr1 (PR 3/6)", []],
    // A path anchor is not a PR, and a word glued to a path is not a repo.
    ["Read src/foo.ts#12 and docs/api.md#3 first", []],
    // Every PR a launch names in its strongest form is its own ref.
    ["Review huginn #130 and muninn #591", [[130, "huginn", "bare"], [591, "muninn", "bare", "joined"]]],
    [
      "Review https://github.com/RuneLind/huginn/pull/130 and https://github.com/RuneLind/muninn/pull/591",
      [[130, "RuneLind/huginn", "url"], [591, "RuneLind/muninn", "url", "joined"]],
    ],
    // A bare word before `#N` is only a CANDIDATE repo; the ledger keeps it
    // when it resolves (`Code-review`, `then`, `round` do not).
    ["Code-review #5", [[5, "Code-review", "bare"]]],
    // ...and an item word (`round`, fix round 1) makes no ref at all.
    ["Verify fix round #3 of muninn #5", [[5, "muninn", "bare"]]],
  ])("%p", (prompt, want) => {
    expect(refs(prompt)).toEqual(want);
  });

  test("launchPrRef is the first ref, form included", () => {
    expect(launchPrRef("Review muninn #591")).toEqual({ pr: 591, repo: "muninn", form: "bare", joined: false });
    expect(launchPrRef("Review pull request #9")).toEqual({ pr: 9, repo: "Review PR", form: "bare", joined: false });
    expect(launchPrRef("Review the branch")).toBeNull();
  });

  const launch = (prompt: string) => ({
    type: "assistant",
    uuid: "u-l",
    sessionId: "s",
    timestamp: "2026-09-26T13:00:00.000Z",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "x" },
        { type: "tool_use", id: "tu-l", name: "Agent", input: { subagent_type: "opus-finder", prompt } },
      ],
    },
  });
  const mainCtx = { sourceFile: "main", isProjectRoot: () => false, fallbackProject: "/repo", host: "h" };

  test("the review-launch event carries both", () => {
    const evs = pipelineEventsFromEntry(
      launch("Review angle: LINE-BY-LINE. Repo: /r, PR https://github.com/RuneLind/netgate-monitoring/pull/8"),
      mainCtx,
      newPipelineScanState(),
    );
    const l = evs.filter((e) => e.kind === "review-launch");
    expect(l.map((e) => [e.seq, e.prNumber, e.repo])).toEqual([[1, 8, "RuneLind/netgate-monitoring"]]);
  });

  test("a launch naming two PRs is two events under one tool_use_id, a stride apart", () => {
    const evs = pipelineEventsFromEntry(launch("Review huginn #130 and muninn #591"), mainCtx, newPipelineScanState());
    const l = evs.filter((e) => e.kind === "review-launch");
    expect(l.map((e) => [e.toolUseId, e.seq, e.prNumber, e.repo])).toEqual([
      ["tu-l", 1, 130, "huginn"],
      // Joined to the ref before it: stored with a `+` (fix round 2).
      ["tu-l", 1 + LAUNCH_REF_SEQ_STRIDE, 591, "+muninn"],
    ]);
    // ...and one naming none is one event with no PR.
    const none = pipelineEventsFromEntry(launch("Review the working tree"), mainCtx, newPipelineScanState());
    expect(none.filter((e) => e.kind === "review-launch").map((e) => [e.seq, e.prNumber])).toEqual([[1, null]]);
  });
});

describe("v16: `review floor met …` states the gate", () => {
  const ctx = { sourceFile: "main", isProjectRoot: () => false, fallbackProject: "/repo", host: "h" };
  test("on the merge command, as netgate-monitoring #8 wrote it", () => {
    const command =
      "# gate: review floor met on netgate-monitoring #8 by 4 opus-finder angles incl. empirical, " +
      "verify passes for fix rounds 1 and 2 — CI paused, review is the only gate; split check: 1 PR / ~0.5h — continuing\n" +
      'cd ~/source/private/netgate-monitoring && gh pr merge 8 --squash --subject "Add Backrest (#8)" --body "b"';
    const evs = pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "u-m",
        sessionId: "s",
        timestamp: "2026-09-25T08:01:26.930Z",
        message: { role: "assistant", content: [{ type: "tool_use", id: "tu-m", name: "Bash", input: { command } }] },
      },
      ctx,
      newPipelineScanState(),
    );
    const floor = evs.find((e) => e.kind === "gate-review-floor");
    expect(floor?.toolUseId).toBe("tu-m");
  });

  const kinds = (line: string) => PROSE_GATE_MARKERS.filter((m) => m.re.test(line)).map((m) => m.kind);
  test.each<[string, PipelineEventKind[]]>([
    ["Review floor met — 3 opus-finders incl. empirical.", ["gate-review-floor"]],
    ["Review floor met.", ["gate-review-floor"]],
    // Pinned like v13's "Review floor not satisfied": a stated negative verdict
    // is a statement about the floor, and mints.
    ["Review floor not met.", ["gate-review-floor"]],
    // `met` is the review floor's word only, and only in a statement's shape.
    ["Split check met.", []],
    ["The review floor met resistance.", []],
    ["We merge once the review floor is met by the reviewers.", []],
  ])("%p mints %p", (line, want) => {
    expect(kinds(line)).toEqual(want);
  });
});

describe("v16 fix round 2: what counts as running code", () => {
  test.each<[string, boolean]>([
    // A version or help probe, and a one-liner used as a `jq`, run none of the
    // changed code (a3e82e0d, a8b5dd7b, a60f309d, a1b07500).
    ["python3 --version", false],
    // `sqlite3` reads data (a37c9ac2).
    ["sqlite3 data/usage.db 'select count(*) from review_run'", false],
    // `env -u NAME` takes an argument; the program is what follows.
    ["env -u TZ bun test test/a.test.ts", true],
    // A substitution inside double quotes is still a command.
    [`printf '%s\\n' "$(curl -s http://127.0.0.1:3010/api/live)"`, true],
    // A server start that blanks a dozen variables first.
    ['A="" B="" C="" D="" E="" F="" G="" H="" bun run src/index.ts', true],
    // A script under a variable directory.
    ["$S/mutate.sh m1 src/a.ts", true],
  ])("bashExecutes(%p) is %p", (command, want) => {
    expect(bashExecutes(command)).toBe(want);
  });

  // PINS (green at 490d537 by design): what still counts.
  test.each([
    "python3 scripts/probe.py",
    "bun test",
    "curl -s localhost:3010/api/live",
    "./scripts/probe.py --x",
    "cd /r && \\\n  bun test",
  ])("pin: bashExecutes(%p) is true", (command) => {
    expect(bashExecutes(command)).toBe(true);
  });
});

describe("v16 fix round 2: a launch's refs, and which list is joined", () => {
  const refs = (prompt: string) => launchPrRefs(prompt).map((r) => [r.pr, r.repo, r.joined]);
  test.each<[string, (string | number | boolean | null)[][]]>([
    ["Review muninn #5, #6 and #7", [[5, "muninn", false], [6, null, true], [7, "and", true]]],
    ["Review huginn #130 + muninn #591 & mimir #3", [[130, "huginn", false], [591, "muninn", true], [3, "mimir", true]]],
    // A markdown list whose items each lead with a PR is a list too.
    ["Two related PRs:\n- huginn #104, branch x\n- muninn #378, branch y", [[104, "huginn", false], [378, "muninn", true]]],
    // Not a list: a clause, a parenthesis or a sentence between the refs.
    [
      "Verify meadow-console PR #243. meadow-e2e-tests #326 (which writes it) is still open",
      [[243, "meadow-console PR", false], [326, "meadow-e2e-tests", false]],
    ],
  ])("%p", (prompt, want) => {
    expect(refs(prompt)).toEqual(want);
  });

  test("one PR named again and again takes one of the eight slots", () => {
    const prompt =
      "Review #5. Check #5, then #5; see #5, per #5, re #5, via #5, the #5, " +
      "and also muninn #7 and muninn #8";
    expect(launchPrRefs(prompt).map((r) => r.pr)).toEqual([5, 7, 8]);
  });
});

describe("v16 fix round 2: pins for rules the round-1 verify found unguarded", () => {

  test("pin: `met` followed by a word glued to its full stop states nothing", () => {
    const kinds = (line: string) => PROSE_GATE_MARKERS.filter((m) => m.re.test(line)).map((m) => m.kind);
    expect(kinds("The review floor met.md page is stale.")).toEqual([]);
    expect(kinds("Review floor met.")).toEqual(["gate-review-floor"]);
  });
});

describe("v18: the model-started /code-review (`review-skill`)", () => {
  const ctx = { sourceFile: "main", isProjectRoot: () => false, fallbackProject: "/repo", host: "h" };
  /** A tool_result user entry, the shape the CLI writes for a `Skill` result. */
  const result = (content: unknown, over: Record<string, unknown> = {}, block: Record<string, unknown> = {}) => ({
    type: "user",
    uuid: "u-r",
    sessionId: "s",
    timestamp: "2026-10-01T10:00:00.000Z",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-skill", content, ...block }] },
    // What the CLI writes beside a `Skill` result (95 of 95 corpus mints).
    toolUseResult: { success: true, commandName: "code-review" },
    ...over,
  });
  const skillEvents = (entry: unknown) =>
    pipelineEventsFromEntry(entry, ctx, newPipelineScanState()).filter((e) => e.kind === "review-skill");
  const FORKED =
    'Skill "code-review" launched (forked execution, running in the background).\n\nRunning in the background as @code-review';

  test("the inline-era result mints, keyed on the block's tool_use_id", () => {
    const evs = skillEvents(result("Launching skill: code-review"));
    expect(evs.map((e) => [e.toolUseId, e.quote, e.seq])).toEqual([
      ["tu-skill", "Launching skill: code-review", 0],
    ]);
    expect(evs[0]!.markersVersion).toBe(PIPELINE_MARKERS_VERSION);
  });

  test("the forked result mints, with the whole result text as its quote", () => {
    const evs = skillEvents(result(FORKED));
    expect(evs.map((e) => [e.toolUseId, e.quote])).toEqual([["tu-skill", FORKED]]);
  });

  test("a result in text-block form mints too", () => {
    expect(skillEvents(result([{ type: "text", text: "Launching skill: code-review" }]))).toHaveLength(1);
  });

  test.each<[string, unknown, Record<string, unknown>, Record<string, unknown>]>([
    ["an is_error result", "Launching skill: code-review", {}, { is_error: true }],
    [
      "a <tool_use_error> refusal",
      "<tool_use_error>Skill code-review cannot be used with Skill tool due to disable-model-invocation</tool_use_error>",
      {},
      {},
    ],
    ["a cancelled parallel call", "<tool_use_error>Cancelled: parallel tool call Bash(cd /x) errored</tool_use_error>", {}, {}],
    ["/simplify, which is quality-only", "Launching skill: simplify", {}, {}],
    ["the old `review` alias", "Launching skill: review", {}, {}],
    ["the plugin skill", "Launching skill: code-review:code-review", {}, {}],
    ["a sidechain entry", "Launching skill: code-review", { isSidechain: true }, {}],
    ["a meta entry", "Launching skill: code-review", { isMeta: true }, {}],
    ["a Bash result that merely contains the text", "  99 Launching skill: code-review", {}, {}],
  ])("%s mints nothing", (_label, content, over, block) => {
    expect(skillEvents(result(content, over, block))).toEqual([]);
  });

  test.each<[string, unknown, Record<string, unknown>]>([
    // F1: a Bash call whose output is exactly the line is not a Skill result.
    [
      "a Bash result whose whole output is the inline line",
      "Launching skill: code-review\n",
      { toolUseResult: { stdout: "Launching skill: code-review", stderr: "", interrupted: false } },
    ],
    [
      "a Bash result opening with the forked line",
      FORKED,
      { toolUseResult: { stdout: FORKED, stderr: "", interrupted: false } },
    ],
    ["a result with no toolUseResult at all", "Launching skill: code-review", { toolUseResult: undefined }],
    [
      "a Skill result for another skill",
      "Launching skill: code-review",
      { toolUseResult: { success: true, commandName: "simplify" } },
    ],
    [
      "a Skill result whose commandName only contains code-review",
      "Launching skill: code-review",
      { toolUseResult: { success: true, commandName: "code-review:code-review" } },
    ],
  ])("%s mints nothing (the entry must be the code-review Skill call's)", (_label, content, over) => {
    expect(skillEvents(result(content, over))).toEqual([]);
  });

  test("an entry holding two tool_results cannot attribute its toolUseResult, so mints nothing", () => {
    const entry = result("Launching skill: code-review");
    (entry.message.content as unknown[]).push({
      type: "tool_result",
      tool_use_id: "tu-bash",
      content: "Launching skill: code-review",
    });
    expect(skillEvents(entry)).toEqual([]);
  });

  test("a text block beside the one tool_result does not hide it", () => {
    // CLI 2.1.2–2.1.47 wrote `[Launching skill…, text body]` (see session-files.ts).
    const entry = result("Launching skill: code-review");
    (entry.message.content as unknown[]).push({ type: "text", text: "the skill's body" });
    expect(skillEvents(entry)).toHaveLength(1);
  });

  test("the forked shape needs its `(forked execution` clause", () => {
    expect(skillEvents(result('Skill "code-review" launched successfully.'))).toEqual([]);
  });

  test("an assistant turn quoting the forked shape is not a run", () => {
    const evs = pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "u-a",
        sessionId: "s",
        timestamp: "2026-10-01T10:00:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: FORKED }] },
      },
      ctx,
      newPipelineScanState(),
    );
    expect(evs.filter((e) => e.kind === "review-skill")).toEqual([]);
  });

  test("a typed /code-review is still review-typed, never review-skill", () => {
    const evs = pipelineEventsFromEntry(
      {
        type: "user",
        uuid: "u-t",
        sessionId: "s",
        timestamp: "2026-10-01T10:00:00.000Z",
        message: { role: "user", content: "/code-review medium" },
      },
      ctx,
      newPipelineScanState(),
    );
    expect(evs.map((e) => e.kind)).toEqual(["review-typed"]);
  });
});

describe("v22: the declared review target (round-12 R12-4)", () => {
  const ctx = { sourceFile: "main", isProjectRoot: () => false, fallbackProject: "/repo", host: "h" };
  const launch = (prompt: string, type = "code-reviewer") =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "u-l",
        sessionId: "s",
        timestamp: "2026-10-02T10:00:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-l", name: "Agent", input: { subagent_type: type, prompt } }],
        },
      },
      ctx,
      newPipelineScanState(),
    ).filter((e) => e.kind === "review-launch");
  const refsOf = (prompt: string, type?: string) => launch(prompt, type).map((e) => [e.prNumber, e.repo]);

  test("a brief with no target line keeps the prose rules", () => {
    expect(reviewTargetLines("Review muninn #5 for the reader.")).toBeNull();
    expect(refsOf("Review muninn #5 for the reader.")).toEqual([[5, "muninn"]]);
  });

  test("the target line's ref is stored alone, declared, whatever else the brief names", () => {
    const prompt =
      "Review target: https://github.com/RuneLind/muninn/pull/632\n" +
      "Context: huginn #139, https://github.com/RuneLind/claude-usage/pull/237 and RuneLind/mimir#4 are related.";
    expect(refsOf(prompt)).toEqual([[632, "=RuneLind/muninn"]]);
  });

  test("one line per PR declares each; a slug counts; emphasis and repeats fold", () => {
    const prompt =
      "Review target: https://github.com/RuneLind/muninn/pull/5\nReview target: RuneLind/huginn#9\n" +
      "**Review target:** `https://github.com/RuneLind/muninn/pull/5`\nbody";
    expect(refsOf(prompt)).toEqual([
      [5, "=RuneLind/muninn"],
      [9, "=RuneLind/huginn"],
    ]);
  });

  test("a branch target declares no PR; a line whose ref does not parse is no declaration", () => {
    expect(reviewTargetLines("Review target: RuneLind/muninn@wiki-ref-links\n")).toEqual({
      prs: [],
      branches: ["RuneLind/muninn@wiki-ref-links"],
    });
    expect(refsOf("Review target: RuneLind/muninn@wiki-ref-links\nAlso see muninn #631.")).toEqual([
      [null, "=RuneLind/muninn@wiki-ref-links"],
    ]);
    // The template's placeholder, or free text after the label, declares no
    // ref, and since v37 the brief does not fall back to the prose rules.
    expect(reviewTargetLines("Review target: <PR URL>\n")).toBeNull();
    expect(refsOf("Review target: the local branch\nReview muninn #5.")).toEqual([[null, "="]]);
  });

  test("the scoped verify opener counts after the reviewer cut-off and preserves the v34 rules", () => {
    const open = "Adversarial scoped verify of acme #12 fix round 2 batch 1";
    const prompt = `Review target: https://github.com/o/acme/pull/12\n\n${open}`;
    expect(refsOf(prompt, "general-purpose")).toEqual([[12, "=o/acme"]]);
    expect(refsOf(prompt, "opus-implementer")).toEqual([]);
    expect(isReviewLaunchPrompt(`> ${open}`)).toBe(false);
    expect(isReviewLaunchPrompt("Adversarial scoped verify of unrelated text")).toBe(false);
    expect(legacyReviewLaunchPrompt(prompt)).toBe(false);
    expect(legacyReviewLaunchPrompt(prompt.replace(" scoped", ""))).toBe(true);
  });

  test("the verify template's opening makes a review launch; a role opener no longer does (v35, D6)", () => {
    // The synthetic acceptance launch: a general-purpose brief that opens with
    // the template, with no target line.
    const verify = "Adversarial verify of fix round 1 on https://github.com/RuneLind/muninn/pull/632. Scope: ONLY …";
    expect(isReviewLaunchPrompt(verify)).toBe(true);
    expect(refsOf(verify, "general-purpose")).toEqual([[632, "RuneLind/muninn"]]);
    expect(isReviewLaunchPrompt(`Review target: https://github.com/o/r/pull/3\n\n**${verify}`)).toBe(true);
    // The target line ALONE no longer makes a review (#254)...
    expect(refsOf("Review target: https://github.com/o/r/pull/3\nCheck the store.", "Explore")).toEqual([]);
    // ...nor, after the reviewer-type cut-off (ruling D6), a role opener after it.
    expect(
      refsOf("Review target: https://github.com/o/r/pull/3\n\nAdversarial code review: check the store.", "Explore"),
    ).toEqual([]);
    // An implementer type never launches a review, whatever its brief (E4).
    expect(refsOf(`Review target: https://github.com/o/r/pull/3\n\n${verify}`, "opus-implementer")).toEqual([]);
    expect(isReviewLaunch("opus-implementer", "Adversarial code review, single angle.")).toBe(false);
    expect(isReviewLaunch("opus-finder", "Implement slice S1.")).toBe(true);
    // Free-form openers are not added, and the placeholder line is no target.
    expect(isReviewLaunchPrompt("You are a fresh verify reviewer for the store change.")).toBe(false);
    expect(isReviewLaunchPrompt("Research/review task — compare the two parsers.")).toBe(false);
    expect(isReviewLaunchPrompt("Write the brief. Its first line is\nReview target: <PR URL>\n")).toBe(false);
    expect(refsOf("Implement the target parser for #12.", "general-purpose")).toEqual([]);
  });

  test("a numbered list's own item numbers are finding references, not PRs", () => {
    const prompt =
      "Findings:\n1. Store pairing\n2. Roll-up\n3. Chip\n\nCheck each (e.g. #1: ordering; #2: lost facts; #3: ages).";
    expect(launchPrRefs(prompt)).toEqual([]);
    // ...but a ref with a word, a PR mark, or a number no item has still counts.
    expect(launchPrRefs(`${prompt} Then muninn #2. PR #3. (#7)`).map((r) => [r.pr, r.repo])).toEqual([
      [2, "muninn"],
      [3, "PR"],
      [7, null],
    ]);
  });

  test("an `#N/M` ordinal is not a PR", () => {
    expect(launchPrRefs("Campaign PR #6/10 of the plan; see muninn #12.").map((r) => r.pr)).toEqual([12]);
    expect(launchPrRefs("Campaign PR 6/10 of the plan.")).toEqual([]);
  });

  test.each<[string, string]>([
    ["", "clock"],
    ["medium", "clock"],
    ["--fix", "clock"],
    ["high --comment", "clock"],
    ["high --max-findings 5", "clock"],
    ["medium https://github.com/RuneLind/claude-usage/pull/237", "237 RuneLind/claude-usage"],
    ["high 237", "237 -"],
    ["--comment #12", "12 -"],
    ["--max-findings all 41", "41 -"],
    ["--effort high 218", "218 -"],
    ["218 --effort high", "218 -"],
    ["max RuneLind/muninn#5 focus on the store", "5 RuneLind/muninn"],
    ["medium\nReview target: RuneLind/muninn#4\nalso RuneLind/muninn#5", "4 RuneLind/muninn"],
    ["medium the local branch `review-bench` (one commit 7dc19295 on top of b23792b5), line 42", "clock"],
    ["and fix what you recomend then /squash-pr-message", "clock"],
    ["high RuneLind/muninn@wiki-ref-links", "clock"],
    ["medium\nReview target: RuneLind/muninn@wiki-ref-links", "none"],
  ])("codeReviewArgsTarget(%p) → %s", (args, want) => {
    const t = codeReviewArgsTarget(args);
    expect(t.kind === "prs" ? t.prs.map((p) => `${p.pr} ${p.repo ?? "-"}`).join(", ") : t.kind).toBe(want);
  });

  test("typedReviewArgs reads both typed shapes", () => {
    expect(typedReviewArgs("/code-review medium #3487")).toBe(" medium #3487");
    expect(
      typedReviewArgs(
        "<command-message>code-review</command-message>\n<command-name>/code-review</command-name>\n<command-args>high 12</command-args>",
      ),
    ).toBe("high 12");
    expect(typedReviewArgs("<command-name>/code-review</command-name>")).toBe("");
  });

  const typed = (content: string) =>
    pipelineEventsFromEntry(
      { type: "user", uuid: "u-t", sessionId: "s", timestamp: "2026-10-02T10:00:00.000Z", message: { role: "user", content } },
      ctx,
      newPipelineScanState(),
    ).filter((e) => e.kind === "review-typed");

  test("a typed /code-review stores what its arguments name: a PR, or nothing (the clock)", () => {
    expect(typed("/code-review medium #3487").map((e) => [e.prNumber, e.repo, e.seq])).toEqual([[3487, "=", 0]]);
    expect(typed("/code-review medium the bench branch").map((e) => [e.prNumber, e.repo])).toEqual([[null, null]]);
    expect(typed("/code-review medium").map((e) => [e.prNumber, e.repo])).toEqual([[null, null]]);
  });

  const skillCall = (input: Record<string, unknown>) =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "u-s",
        sessionId: "s",
        timestamp: "2026-10-02T10:00:00.000Z",
        message: { role: "assistant", content: [{ type: "tool_use", id: "tu-s", name: "Skill", input }] },
      },
      ctx,
      newPipelineScanState(),
    ).map((e) => [e.kind, e.toolUseId, e.prNumber, e.repo]);

  test("a model-started /code-review's call mints what its args name as review-skill-target", () => {
    expect(skillCall({ skill: "code-review", args: "medium https://github.com/RuneLind/claude-usage/pull/237" })).toEqual([
      ["review-skill-target", "tu-s", 237, "=RuneLind/claude-usage"],
    ]);
    // Args naming no PR mint nothing: the ledger keeps the clock.
    expect(skillCall({ skill: "code-review", args: "medium the local branch `review-bench`" })).toEqual([]);
    expect(skillCall({ skill: "code-review" })).toEqual([]);
    expect(skillCall({ skill: "code-review", args: "high" })).toEqual([]);
    expect(skillCall({ skill: "simplify", args: "medium 5" })).toEqual([]);
  });

  test("a subagent's parent and fork flag are read off its meta file; none, a bad file or no meta is empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "r12c-meta-"));
    try {
      writeFileSync(join(dir, "agent-a1.jsonl"), "");
      writeFileSync(join(dir, "agent-a1.meta.json"), JSON.stringify({ agentType: "opus-finder", parentAgentId: "afork" }));
      writeFileSync(join(dir, "agent-a2.jsonl"), "");
      writeFileSync(join(dir, "agent-a2.meta.json"), JSON.stringify({ agentType: "code-reviewer" }));
      writeFileSync(join(dir, "agent-a3.jsonl"), "");
      writeFileSync(join(dir, "agent-a3.meta.json"), "{not json");
      writeFileSync(join(dir, "agent-a5.jsonl"), "");
      writeFileSync(
        join(dir, "agent-a5.meta.json"),
        JSON.stringify({ agentType: "fork", isFork: true, parentAgentId: "a265ae7e8de8ecab9" }),
      );
      expect(subagentMeta(join(dir, "agent-a1.jsonl"))).toEqual({
        agentType: "opus-finder",
        parentAgentId: "afork",
        isFork: false,
      });
      expect(subagentMeta(join(dir, "agent-a2.jsonl"))).toEqual({
        agentType: "code-reviewer",
        parentAgentId: null,
        isFork: false,
      });
      // No readable meta: unknown, not "not a fork" — a later read fills it.
      expect(subagentMeta(join(dir, "agent-a3.jsonl"))).toEqual({ parentAgentId: null, isFork: null });
      expect(subagentMeta(join(dir, "agent-a4.jsonl"))).toEqual({ parentAgentId: null, isFork: null });
      expect(subagentMeta(join(dir, "agent-a5.jsonl"))).toEqual({
        agentType: "fork",
        parentAgentId: "a265ae7e8de8ecab9",
        isFork: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a review run carries the parent it is given", () => {
    const entry = {
      type: "assistant",
      uuid: "u-r",
      sessionId: "s",
      isSidechain: true,
      agentId: "a6b59e8532012fef2",
      attributionAgent: "opus-finder",
      timestamp: "2026-10-01T14:15:34.819Z",
      message: { role: "assistant", content: [{ type: "text", text: "Verdict: 2 findings." }] },
    };
    expect(
      reviewRunFromEntry(entry, ctx, "agent-a6b59e8532012fef2.jsonl", false, undefined, {
        parentAgentId: "afork",
        isFork: false,
      })?.parentAgentId,
    ).toBe("afork");
    expect(reviewRunFromEntry(entry, ctx, "agent-a6b59e8532012fef2.jsonl")?.parentAgentId).toBeNull();
  });
});

describe("round-12 C fix round 1 — the target line leads, the args name PRs, ordinals are not PRs", () => {
  const ctx = { sourceFile: "main", isProjectRoot: () => false, fallbackProject: "/repo", host: "h" };
  const url = "https://github.com/RuneLind/muninn/pull/632";
  // The implementer brief that pastes the verify template it will dispatch.
  const fixerBrief =
    `Fix round 1 for ${url} (wiki rail marks). Fix the two findings, add red tests.\n\n` +
    `After you push, I dispatch this verify brief:\n\nReview target: ${url}\n` +
    `Adversarial verify of fix round 1 for ${url}. Read only the fix diff.`;

  test("a target line or template pasted after other text is no declaration (finding 1)", () => {
    expect(reviewTargetLines(fixerBrief)).toBeNull();
    expect(isReviewLaunchPrompt(fixerBrief)).toBe(false);
    // A quoted earlier brief's line adds no second declared PR.
    const quoted = `Review target: ${url}\n\n> Review target: https://github.com/RuneLind/muninn/pull/629\n> old brief`;
    expect(reviewTargetLines(quoted)?.prs.map((p) => p.pr)).toEqual([632]);
    expect(reviewTargetLines(`> Review target: ${url}\nReview it.`)).toBeNull();
    expect(reviewTargetLines(`- Review target: ${url}`)).toBeNull();
    expect(reviewTargetLines("```\nReview target: " + url + "\n```")).toBeNull();
    // The opener only as this brief's own first line: a quoted one is not.
    expect(isReviewLaunchPrompt("> Adversarial verify of fix round 2 for the store change.")).toBe(false);
  });

  test("the leading block still declares, with emphasis and blank lines (finding 1)", () => {
    const brief = `\n**Review target:** ${url}\n\nReview target: RuneLind/muninn#633\nAdversarial verify of fix round 1 for both.`;
    expect(reviewTargetLines(brief)?.prs.map((p) => p.pr)).toEqual([632, 633]);
    expect(isReviewLaunchPrompt(brief)).toBe(true);
    expect(isReviewLaunchPrompt(`Review target: <PR URL>\n\nAdversarial verify of fix round 3 for x`)).toBe(true);
  });

  test("an implementer brief quoting the template is stored by the prose rules, not as declared (finding 1)", () => {
    const events = pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "u-f",
        sessionId: "s",
        timestamp: "2026-10-02T10:00:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu_f", name: "Agent", input: { subagent_type: "general-purpose", prompt: fixerBrief } }],
        },
      },
      ctx,
      newPipelineScanState(),
    ).filter((e) => e.kind === "review-launch");
    expect(events).toEqual([]);
  });

  test.each<[string, string]>([
    ["medium PR #237", "237 -"],
    ["medium pr 237", "237 -"],
    ["low the diff for #632", "632 for"],
    ["medium review muninn #632", "632 muninn"],
    ["high pull request 41 please", "41 -"],
    ["medium #3206 og så /github-pr-review", "3206 -"],
    ["123456", "clock"],
    ["high 12345", "12345 -"],
    ["medium PR #6 of 10", "clock"],
    ["medium\nReview target: RuneLind/muninn#4\nalso RuneLind/muninn#5", "4 RuneLind/muninn"],
  ])("codeReviewArgsTarget(%p) → %s (finding 6)", (args, want) => {
    const t = codeReviewArgsTarget(args);
    expect(t.kind === "prs" ? t.prs.map((p) => `${p.pr} ${p.repo ?? "-"}`).join(", ") : t.kind).toBe(want);
  });

  test("a typed /code-review's hint word is stored as a hint, a slug as declared (finding 6)", () => {
    const typed = (content: string) =>
      pipelineEventsFromEntry(
        { type: "user", uuid: "u-t", sessionId: "s", timestamp: "2026-10-02T10:00:00.000Z", message: { role: "user", content } },
        ctx,
        newPipelineScanState(),
      )
        .filter((e) => e.kind === "review-typed")
        .map((e) => [e.prNumber, e.repo]);
    expect(typed("/code-review medium review muninn #632")).toEqual([[632, "=~muninn"]]);
    expect(typed("/code-review medium RuneLind/muninn#632")).toEqual([[632, "=RuneLind/muninn"]]);
    expect(typed("/code-review high and fix what you recomend")).toEqual([[null, null]]);
  });

  test.each<[string]>([["PR #6 of 10"], ["PR #6 / 10"], ["PR #6–10"], ["PR #6 av 10"], ["see finding #2"], ["Check #1 first"]])(
    "%p names no PR (finding 10)",
    (text) => {
      expect(launchPrRefs(text)).toEqual([]);
    },
  );

  test("a typed run's fork is minted from the CLI's forked-skill-launch entry (finding 2)", () => {
    const entry = (content: string) => ({
      type: "system",
      subtype: "local_command",
      uuid: "u-sys",
      sessionId: "30e3ee02",
      timestamp: "2026-09-30T07:36:50.643Z",
      content,
    });
    const launch = (skill: string) =>
      `<local-command-stdout>Running in the background as @${skill}</local-command-stdout>\n<forked-skill-launch>` +
      JSON.stringify({ agentId: "ad40aab8afc58fd49", skillName: skill, description: `/${skill} medium #3206` }) +
      "</forked-skill-launch>";
    expect(
      pipelineEventsFromEntry(entry(launch("code-review")), ctx, newPipelineScanState()).map((e) => [e.kind, e.toolUseId]),
    ).toEqual([["review-fork", "ad40aab8afc58fd49"]]);
    expect(pipelineEventsFromEntry(entry(launch("recall")), ctx, newPipelineScanState())).toEqual([]);
    expect(pipelineEventsFromEntry(entry("<forked-skill-launch>{bad</forked-skill-launch>"), ctx, newPipelineScanState())).toEqual([]);
  });
});

describe("round-12 C fix round 2 — a range continues its count; a long fork record still mints", () => {
  const ctx = { sourceFile: "main", isProjectRoot: () => false, fallbackProject: "/repo", host: "h" };
  test.each<[string, number[]]>([
    ["Review muninn PR #632 - 3 findings fixed", [632]],
    ["Review muninn #632-3 first", [632]],
    // Still not PRs: ranges and slate positions that continue the count, and
    // small item numbers after a verb-shaped item word.
    ["PR #6 - 10 of the plan", []],
    ["PR #6 of 6", []],
    ["see line #120 and issue #1234", []],
  ])("launchPrRefs(%p) → %p (finding 2)", (text, want) => {
    expect(launchPrRefs(text).map((r) => r.pr)).toEqual(want);
  });

  test.each<[string, string]>([
    ["medium PR 632 - 3 findings", "632 -"],
    ["medium PR 6 of 10", "clock"],
  ])("codeReviewArgsTarget(%p) → %s (finding 2)", (args, want) => {
    const t = codeReviewArgsTarget(args);
    expect(t.kind === "prs" ? t.prs.map((p) => `${p.pr} ${p.repo ?? "-"}`).join(", ") : t.kind).toBe(want);
  });

  test("a typed run's fork record with ~5 KB of arguments still mints its review-fork (finding 5)", () => {
    const description = `/code-review medium ${"Review the change to the ledger join. ".repeat(140)}`;
    expect(description.length).toBeGreaterThan(4096);
    const content =
      `<local-command-stdout>Running in the background as @code-review</local-command-stdout>\n<forked-skill-launch>` +
      JSON.stringify({ agentId: "ad40aab8afc58fd49", skillName: "code-review", description }) +
      "</forked-skill-launch>";
    const events = pipelineEventsFromEntry(
      { type: "system", subtype: "local_command", uuid: "u-sys", sessionId: "s", timestamp: "2026-09-30T07:36:50.643Z", content },
      ctx,
      newPipelineScanState(),
    );
    expect(events.map((e) => [e.kind, e.toolUseId])).toEqual([["review-fork", "ad40aab8afc58fd49"]]);
  });
});

/**
 * MARKERS v21 (round-12 R12-5): the campaign-slice verify scope, and the two
 * fix-loop decisions minted as kinds of their own.
 */
describe("v21: slice-scoped verify lines, class checks and rebuild checks", () => {
  const minted = (text: string): string[] =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "v21-probe",
        timestamp: "2026-10-02T00:00:00.000Z",
        sessionId: "v21-probe",
        message: { role: "assistant", content: [{ type: "text", text }] },
      },
      { sourceFile: "v21", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
      newPipelineScanState(),
    ).map((e) => String(e.kind));

  test.each([
    "verify pass (P8 fix round 2): 4 findings, 0 defects (0 injected) — red→green n/a — P8 lands.",
    "verify pass (PR D fix round 1): 3 findings, 0 defects — merged.",
    "verify pass (PR 3 fix round 2): 1 finding, 0 defects — merged.",
    "verify pass (slice 4b fix round 1): 2 findings, 1 defect (1 injected) — fixed.",
    "verify pass (P8 #629 fix round 2): 0 findings, 0 defects — merged.",
  ])("a slice-scoped verify line mints: %p", (line) => {
    expect(minted(line)).toEqual(["gate-verify"]);
  });

  test.each([
    "verify pass (P fix round 2): 0 findings",
    "verify pass (PR fix round 2): 0 findings",
    "verify pass (slice fix round 2): 0 findings",
    "verify pass (PR Do fix round 2): 0 findings",
  ])("a slice word with no coordinate does not: %p", (line) => {
    expect(minted(line)).toEqual([]);
  });

  test.each([
    ["class check: round 3 on the lexer — enumerating the state space", "class-check"],
    ["class check: round 4 on the rail's hiding — deferring to follow-up, merging", "class-check"],
    ["Class check (runde 3 på samme flate): enumererer klassen, ikke funnet.", "class-check"],
    ["Rebuild check: PR B — 10 decisions, 0 slice-changing — patching because S = 0.", "rebuild-check"],
    ["Rebuild check, PR #619: 8 decisions, 0 slice-changing. Patching.", "rebuild-check"],
    ["PR 2 is open as #616. Rebuild check: PR 2 — 7 decisions, S = 0 — patching because S = 0.", "rebuild-check"],
  ])("a stated fix-loop decision mints: %p", (line, kind) => {
    expect(minted(line)).toEqual([kind]);
  });

  test.each([
    "class check: round 3 on <surface> — enumerating the state space",
    "class check: round N on the lexer — deferring to follow-up, merging",
    "rebuild check: PR N — D decisions, S slice-changing — rebuilding because … / patching because S = 0",
    "rebuild check: PR 2 — D decisions, S slice-changing — patching",
  ])("the mandate's template mints nothing: %p", (line) => {
    expect(minted(line)).toEqual([]);
  });

  test("neither decision rides a merge command's `# gate:` line", () => {
    const V = "gh pr " + "merge";
    const evs = pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "v21-cmd",
        timestamp: "2026-10-02T00:00:00.000Z",
        sessionId: "v21-cmd",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu_v21",
              name: "Bash",
              input: { command: `# gate: rebuild check: PR 2 — 3 decisions, 0 slice-changing — patching\n${V} 7 --squash` },
            },
          ],
        },
      },
      { sourceFile: "v21", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
      newPipelineScanState(),
    ).map((e) => String(e.kind));
    expect(evs).toEqual(["merge-cmd", "verb-flags"]);
  });
});

/**
 * MARKERS v21 FIX ROUND 1: a fix-loop row mints only for a line that states
 * the decision (finding 2), the template refusal reads only the mandate's own
 * placeholders outside code spans (finding 1), and `PR <digits>` is a PR while
 * `PR <capital>` is a slice, case-sensitively (finding 6).
 */
describe("v21 fix round 1: fix-loop statements and the slice grammar", () => {
  const minted = (text: string): string[] =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "v21r1-probe",
        timestamp: "2026-10-03T00:00:00.000Z",
        sessionId: "v21r1-probe",
        message: { role: "assistant", content: [{ type: "text", text }] },
      },
      { sourceFile: "v21r1", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
      newPipelineScanState(),
    ).map((e) => String(e.kind));

  test.each([
    [
      "Rebuild check: PR 626 has 8 decisions, 1 slice-changing (S = 1) — rebuilding because the executor's `Cases: <file>` is the only behaviour that works.",
      "rebuild-check",
    ],
    ["class check: round 3 on the <NextMoves> lane parser — enumerating the state space", "class-check"],
    ["**class check: runde 3 på rapportflaten — enumererer den komplett nå.**", "class-check"],
  ])("a real statement carrying a non-placeholder `<…>` or an ordinal mints: %p", (line, kind) => {
    expect(minted(line)).toEqual([kind]);
  });

  test.each([
    "- **Class check at round 3:** at the third fix round touching the SAME surface, stop patching findings and state one line — enumerate the state space or defer to follow-up — then do that, not a fourth per-finding patch.",
    "No class check needed: only round 2.",
    "Class check already fired: finding 2 is a design residual, deferring to a follow-up.",
    "PR A is open as #561. Rebuild check first: reading its Decisions section.",
    "Rebuild check: PR 2 — 7 decisions, 0 slice-changing. Launching the fan-out.",
  ])("a mention, a promise, an intent or a line without the decision mints nothing: %p", (line) => {
    expect(minted(line)).toEqual([]);
  });

  test("the quote of a fix-loop row starts AT its match, so a long host line keeps it", () => {
    const head = "campaign gate PR 1/4 (muninn #541): reviewed by four finders " + "x".repeat(600);
    const evs = pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "v21r1-quote",
        timestamp: "2026-10-03T00:00:00.000Z",
        sessionId: "v21r1-quote",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `${head}; class check: round 3 on the snapshot-write seam — enumerating the state space.` }],
        },
      },
      { sourceFile: "v21r1", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
      newPipelineScanState(),
    );
    const row = evs.find((e) => e.kind === "class-check");
    expect(row?.quote).toContain("snapshot-write seam — enumerating");
  });

  test.each([
    "verify pass (PR 1234 fix round 1): 2 findings, 0 defects — merged.",
    "verify pass (PR 626 fix round 2): 1 finding, 0 defects — merged.",
  ])("a PR number after `PR` scopes a verify line: %p", (line) => {
    expect(minted(line)).toEqual(["gate-verify"]);
  });

  test.each(["verify pass (pr a fix round 2): 0 findings"])("a lowercase `PR <letter>` slice does not: %p", (line) => {
    expect(minted(line)).toEqual([]);
  });

  // v24 fix round 1: a slice token is case-insensitive (`s1`, `v24`, `p8`).
  test("a lowercase `p8` is the slice token `p8`", () => {
    expect(minted("verify pass (p8 fix round 2): 0 findings")).toEqual(["gate-verify"]);
  });
});

/**
 * MARKERS v21 FIX ROUND 2: the decision is bound to the mandate's slot
 * (finding 2), and a fix-loop row's quote is the text its mint was decided on
 * (finding 3).
 */
describe("v21 fix round 2: fix-loop decisions and their quotes", () => {
  const rows = (text: string) =>
    pipelineEventsFromEntry(
      {
        type: "assistant",
        uuid: "v21r2-probe",
        timestamp: "2026-10-03T00:00:00.000Z",
        sessionId: "v21r2-probe",
        message: { role: "assistant", content: [{ type: "text", text }] },
      },
      { sourceFile: "v21r2", isProjectRoot: () => false, fallbackProject: "p", host: "h" },
      newPipelineScanState(),
    );

  test.each([
    "class check: round 2 only, no enumeration needed.",
    "rebuild check: PR 3 — 4 decisions, 0 slice-changing. Not patching yet: waiting for the fan-out.",
    "Rebuild check: 6 decisions, 0 slice-changing — no rebuild needed",
  ])("a negation or a promise mints nothing: %p", (line) => {
    expect(rows(line).map((e) => String(e.kind))).toEqual([]);
  });

  // dd351879: a 674-byte line whose phrase sits 64 bytes past an inline code
  // span's opening backtick. The quote cut before the match started inside the
  // span, and its orphan backtick paired with the next one and blanked the phrase.
  const LONG =
    "verify pass (fix round 2, huginn #128): 7 findings — red→green 11/11 (0 existence) — 6/6 mutations killed — one high: the hand-rolled host split raises `IndexError` on an http(s) scheme with no authority, which would abort a whole collection update. Class check: round 3 on the image-keep rule — enumerating the state space: parse with `urlsplit` (catching `ValueError`), then scheme ∈ {none, http(s), other} × authority ∈ {present, absent} × AWS host × signed query. Kept: no scheme with no authority; protocol-relative or http(s) with an authority that is not AWS (trailing dot stripped); and in every kept case an unsigned query. Everything else dropped.";
  test.each([
    ["a long line with a code span before the phrase (dd351879)", LONG],
    ["a short line with the template's placeholder before the phrase", "The rule reads round N on <surface>. Class check: round 3 on the lexer — enumerating the state space."],
  ])("a fix-loop row's stored quote parses as the statement it was minted on: %s", (_label, line) => {
    const row = rows(line).find((e) => e.kind === "class-check");
    expect(row).toBeDefined();
    expect(parseFixLoopStatement("class-check", row!.quote)).toMatchObject({ decision: "enumerate", round: 3 });
  });
});

/**
 * MARKERS v19 — THE REPO KEY COMES FROM WHAT THE COMMAND NAMES (round-12
 * R12-1). Each case is a row the round-12 audit adjudicated mis-keyed, reduced.
 */
describe("v19: repo key from the command", () => {
  const V = ["gh", "pr", "merge"].join(" ");
  const SID = "v19-session";
  const ctx = (isProjectRoot: (p: string) => boolean = () => false, fallbackProject = "/src/muninn") => ({
    sourceFile: "probe",
    isProjectRoot,
    fallbackProject,
    host: "h",
  });
  const at = (sec: number) => new Date(Date.parse("2026-10-01T13:00:00.000Z") + sec * 1000).toISOString();
  const bash = (id: string, command: string) => ({ type: "tool_use", id, name: "Bash", input: { command } });
  const skill = (id: string, args: string, name = "squash-pr-message") => ({
    type: "tool_use",
    id,
    name: "Skill",
    input: { skill: name, args },
  });
  const entry = (sec: number, block: unknown, sessionId = SID) => ({
    type: "assistant",
    uuid: `v19-${sec}-${(block as { id: string }).id}`,
    timestamp: at(sec),
    sessionId,
    message: { role: "assistant", content: [block] },
  });
  /** Feed entries in order through one state; return every event. */
  const run = (
    entries: unknown[],
    c = ctx(),
    state = newPipelineScanState(),
  ): PipelineEvent[] => entries.flatMap((e) => pipelineEventsFromEntry(e, c, state));
  const compose = (n: number, title = "Ship it") => `pbcopy <<'EOF'\n${title} (#${n})\n\nThe body.\nEOF`;
  const repoOf = (evs: PipelineEvent[], kind: PipelineEventKind) => evs.find((e) => e.kind === kind)?.repo;

  test("-R is read from the merge's own segment, not a later command (meadow-muninn #5)", () => {
    const cmd =
      `cd /Users/rune/source/acme/muninn-cloud && ${V} 5 --squash --delete-branch && ` +
      "gh workflow run deploy.yml -R example-org/meadow-muninn";
    const evs = run([entry(0, bash("tu1", cmd))]);
    expect(repoOf(evs, "merge-cmd")).toBe("/Users/rune/source/acme/muninn-cloud");
    // ...while the merge's OWN flag still wins over the `cd`.
    const own = run([entry(0, bash("tu2", `cd /src/x && ${V} 5 -R acme/widget --squash && echo done`))]);
    expect(repoOf(own, "merge-cmd")).toBe("acme/widget");
  });

  test("a PR URL argument keys the merge to its owner/repo", () => {
    const evs = run([entry(0, bash("tu1", `${V} https://github.com/example-org/meadow-api/pull/3523 --squash`))]);
    expect(evs.find((e) => e.kind === "merge-cmd")).toMatchObject({
      prNumber: 3523,
      repo: "example-org/meadow-api",
    });
  });

  test("cd <X>-worktrees/<name> keys to <X> when <X> is a project root here (huginn #139)", () => {
    const cmd = `cd /Users/rune/source/private/huginn-worktrees/youtube-ingest-capture-fields && ${V} 139 --squash`;
    const huginnRoot = (p: string) => p === "/Users/rune/source/private/huginn";
    const evs = run([entry(0, bash("tu1", cmd))], ctx(huginnRoot, "/Users/rune/source/private/muninn"));
    expect(repoOf(evs, "merge-cmd")).toBe("/Users/rune/source/private/huginn");
    // An <X> no host has is not folded onto (fix round 1): `muninn-bench` is
    // no repository, and the path falls to the ordinary rules.
    const bench = `cd /Users/rune/source/private/muninn-bench-worktrees/a && ${V} 4 --squash`;
    const benchEvs = run([entry(0, bash("tu3", bench))], ctx(huginnRoot, "/Users/rune/source/private/muninn"));
    expect(repoOf(benchEvs, "merge-cmd")).not.toBe("/Users/rune/source/private/muninn-bench");
    // A nested directory inside the worktree is not the shape: no fold.
    const nested = run(
      [entry(0, bash("tu2", `cd /a/huginn-worktrees/b/sub && ${V} 9 --squash`))],
      ctx((p) => p === "/a/huginn-worktrees/b/sub", "/a/muninn"),
    );
    expect(repoOf(nested, "merge-cmd")).toBe("/a/huginn-worktrees/b/sub");
  });

  test("a composition takes its repo from the /squash-pr-message URL argument (meadow-api #3523)", () => {
    const evs = run(
      [
        entry(0, skill("tu1", "https://github.com/example-org/meadow-api/pull/3523")),
        entry(40, bash("tu2", compose(3523))),
      ],
      ctx(() => false, "/Users/rune/source/acme/meadow-e2e-tests"),
    );
    expect(repoOf(evs, "squash-composed")).toBe("example-org/meadow-api");
  });

  test("...from a checkout path beside the number in the args (meadow-muninn #3)", () => {
    const evs = run([
      entry(0, skill("tu1", "--auto 3 (repo /Users/rune/source/acme/muninn-cloud, example-org/meadow-muninn)")),
      entry(20, bash("tu2", compose(3))),
    ]);
    expect(repoOf(evs, "squash-composed")).toBe("/Users/rune/source/acme/muninn-cloud");
  });

  test("...and from `owner/repo#N` in the args", () => {
    const evs = run([
      entry(0, skill("tu1", "example-org/meadow-muninn#4 (repo at /Users/rune/source/acme/muninn-cloud)")),
      entry(15, bash("tu2", compose(4))),
    ]);
    expect(repoOf(evs, "squash-composed")).toBe("example-org/meadow-muninn");
  });

  test("a skill hint must name THIS PR, in THIS session, shortly before", () => {
    const fallback = "/src/muninn";
    const cases: [string, unknown[]][] = [
      ["another PR", [entry(0, skill("tu1", "https://github.com/acme/x/pull/8")), entry(10, bash("tu2", compose(9)))]],
      [
        "another session",
        [entry(0, skill("tu1", "https://github.com/acme/x/pull/9"), "other"), entry(10, bash("tu2", compose(9)))],
      ],
      [
        "too long before",
        [entry(0, skill("tu1", "https://github.com/acme/x/pull/9")), entry(1201, bash("tu2", compose(9)))],
      ],
      ["another skill", [entry(0, skill("tu1", "https://github.com/acme/x/pull/9", "create-pr")), entry(10, bash("tu2", compose(9)))]],
      // `PR 4/5` is a campaign ordinal, not PR 4.
      ["an N/M ordinal", [entry(0, skill("tu1", "--auto 615 (repo /src/huginn). Campaign gate PR 4/5")), entry(10, bash("tu2", compose(4)))]],
    ];
    for (const [, entries] of cases) {
      expect(repoOf(run(entries, ctx(() => false, fallback)), "squash-composed")).toBe(fallback);
    }
  });

  test("a gh pr view naming the repo earlier in the session keys a composition (meadow-muninn #6)", () => {
    const evs = run([
      entry(0, bash("tu1", "cd /Users/rune/source/acme/muninn-cloud && gh pr view 6 --json body -q .body > /tmp/b.md")),
      entry(600, bash("tu2", compose(6))),
    ]);
    expect(repoOf(evs, "squash-composed")).toBe("/Users/rune/source/acme/muninn-cloud");
    // ...within the skill hint's window (fix round 1): hours later it is no hint.
    const late = run([
      entry(0, bash("tu1", "cd /Users/rune/source/acme/muninn-cloud && gh pr view 6 --json body -q .body > /tmp/b.md")),
      entry(1201, bash("tu2", compose(6))),
    ]);
    expect(repoOf(late, "squash-composed")).toBe("/src/muninn");
    // `-R` on the view, and a view of ANOTHER PR is no hint.
    const flagged = run([
      entry(0, bash("tu1", "gh pr view 7 -R acme/other --json title; gh pr view 6 -R acme/widget --json title")),
      entry(60, bash("tu2", compose(6))),
    ]);
    expect(repoOf(flagged, "squash-composed")).toBe("acme/widget");
  });

  test("the skill hint outranks the composition's own cd, which outranks a view hint", () => {
    const evs = run([
      entry(0, bash("tu1", "gh pr view 6 -R acme/viewed --json title")),
      entry(10, skill("tu2", "https://github.com/acme/skilled/pull/6")),
      entry(20, bash("tu3", `cd /src/elsewhere && ${compose(6)}`)),
    ]);
    expect(repoOf(evs, "squash-composed")).toBe("acme/skilled");
    // Fix round 1: the block's own explicit `cd` beats a view of another
    // repo's same-numbered PR…
    const cdOverView = run(
      [
        entry(0, bash("tu1", "gh pr view 6 -R acme/viewed --json title")),
        entry(20, bash("tu3", `cd /src/elsewhere && ${compose(6)}`)),
      ],
      ctx((p) => p === "/src/elsewhere"),
    );
    expect(repoOf(cdOverView, "squash-composed")).toBe("/src/elsewhere");
    // …and the view hint still beats the bare project when there is no cd.
    const viewOverProject = run([
      entry(0, bash("tu1", "gh pr view 6 -R acme/viewed --json title")),
      entry(20, bash("tu3", compose(6))),
    ]);
    expect(repoOf(viewOverProject, "squash-composed")).toBe("acme/viewed");
    // ...and the composing command's own URL for this PR beats every hint.
    const own = run([
      entry(10, skill("tu2", "https://github.com/acme/skilled/pull/6")),
      entry(20, bash("tu3", `gh pr view https://github.com/acme/own/pull/6 --json title && ${compose(6)}`)),
    ]);
    expect(repoOf(own, "squash-composed")).toBe("acme/own");
  });

  test("an append-resume read finds the hint in the file's head", () => {
    const head = JSON.stringify(entry(0, skill("tu1", "https://github.com/example-org/meadow-api/pull/3523")));
    let reads = 0;
    const state = newPipelineScanState([], () => {
      reads++;
      return head + "\n";
    });
    const evs = run([entry(40, bash("tu2", compose(3523)))], ctx(), state);
    expect(repoOf(evs, "squash-composed")).toBe("example-org/meadow-api");
    // Read once, however many compositions follow.
    run([entry(50, bash("tu3", compose(77)))], ctx(), state);
    expect(reads).toBe(1);
  });

  test("a `# gate:` line on a pbcopy compose command mints its gates on that block", () => {
    const gate =
      "# gate: review skipped: pin-only — one hash changed; split check: 1 PR / ~20m — continuing because the deploy is the task";
    const evs = run([entry(0, bash("tu-c", `${gate}\n${compose(4)}`))]);
    const gates = evs.filter((e) => e.kind !== "squash-composed").map((e) => [e.kind, e.toolUseId]);
    expect(gates).toEqual([
      ["gate-split-check", "tu-c"],
      ["triviality", "tu-c"],
    ]);
    // The phrase rule is the merge comment's own: no contract phrase, no gate…
    const bare = run([entry(0, bash("tu-d", `# gate: reviewed by code-reviewer\n${compose(4)}`))]);
    expect(bare.map((e) => e.kind)).toEqual(["squash-composed"]);
    // …template text, no gate…
    const tmpl = run([entry(0, bash("tu-e", `# gate: Review floor: reviewed by <mechanism>\n${compose(4)}`))]);
    expect(tmpl.map((e) => e.kind)).toEqual(["squash-composed"]);
    // …and a pbcopy that composes no squash message states a gate for nothing.
    const none = run([entry(0, bash("tu-f", `${gate}\necho notes | pbcopy`))]);
    expect(none).toEqual([]);
  });

  // --- fix round 1 ----------------------------------------------------------

  test("a PR URL inside the merge's own --subject does not key it (fix round 1)", () => {
    const cmd = `cd /src/mine && ${V} 12 --squash --subject "Revert https://github.com/acme/other/pull/2 (#12)"`;
    const evs = run([entry(0, bash("tu1", cmd))], ctx((p) => p === "/src/mine"));
    expect(repoOf(evs, "merge-cmd")).toBe("/src/mine");
    // Quoted text is never read for the repo, even a URL with this PR's number.
    const same = run(
      [entry(0, bash("tu4", `cd /src/mine && ${V} 12 --squash --body "Ports https://github.com/acme/other/pull/12"`))],
      ctx((p) => p === "/src/mine"),
    );
    expect(repoOf(same, "merge-cmd")).toBe("/src/mine");
  });

  test("a positional URL for ANOTHER PR does not key the merge (fix round 1)", () => {
    const other = run([entry(0, bash("tu2", `cd /src/mine && ${V} 12 --squash https://github.com/acme/other/pull/2`))], ctx((p) => p === "/src/mine"));
    expect(repoOf(other, "merge-cmd")).toBe("/src/mine");
    // ...and a quoted -R value still counts: the flag is found on the view.
    const quoted = run([entry(0, bash("tu3", `cd /src/mine && ${V} 12 -R "acme/widget" --squash`))], ctx((p) => p === "/src/mine"));
    expect(repoOf(quoted, "merge-cmd")).toBe("acme/widget");
  });

  test("a QUOTED PR URL that is the positional argument still names the repo (fix round 2)", () => {
    const merge = run([entry(0, bash("tu1", `cd /src/mine && ${V} "https://github.com/acme/widget/pull/5" --squash`))], ctx((p) => p === "/src/mine"));
    expect(repoOf(merge, "merge-cmd")).toBe("acme/widget");
    // ...a `gh pr view '<url>'` is a hint for that PR and repo…
    const view = run([
      entry(0, bash("tu2", `gh pr view 'https://github.com/acme/widget/pull/6' --json title`)),
      entry(30, bash("tu3", compose(6))),
    ]);
    expect(repoOf(view, "squash-composed")).toBe("acme/widget");
    // …and a quoted URL in a later --body is still no key, positional or not.
    const body = run(
      [entry(0, bash("tu4", `cd /src/mine && ${V} 12 --squash --body "https://github.com/acme/other/pull/12"`))],
      ctx((p) => p === "/src/mine"),
    );
    expect(repoOf(body, "merge-cmd")).toBe("/src/mine");
    // A positional URL IS the PR merged (v25, #244): its number beats a
    // `(#N)` in the merge's own `--subject`, and its repo keys the row.
    const other = run(
      [entry(0, bash("tu5", `cd /src/mine && gh pr create --fill && ${V} "https://github.com/acme/other/pull/2" --squash --subject "Ship it (#12)"`))],
      ctx((p) => p === "/src/mine"),
    );
    expect(other.filter((e) => e.kind === "merge-cmd").map((e) => [e.prNumber, e.repo])).toEqual([[2, "acme/other"]]);
  });

  test("a backslash-continued -R stays in the merge's segment (fix round 1)", () => {
    const evs = run([entry(0, bash("tu1", `cd /src/mine && ${V} 5 \\\n  -R acme/x --squash`))], ctx((p) => p === "/src/mine"));
    expect(repoOf(evs, "merge-cmd")).toBe("acme/x");
    // A plain newline still ends it: the next line is another command.
    const two = run([entry(0, bash("tu2", `cd /src/mine && ${V} 5 --squash\ngh workflow run d.yml -R acme/x`))], ctx((p) => p === "/src/mine"));
    expect(repoOf(two, "merge-cmd")).toBe("/src/mine");
    // An EVEN run of backslashes is escaped backslashes, and the newline after
    // it still ends the command (fix round 2).
    const even = run([entry(0, bash("tu5", `cd /src/mine && ${V} 5 --squash --body x\\\\\ngh workflow run d.yml -R acme/x`))], ctx((p) => p === "/src/mine"));
    expect(repoOf(even, "merge-cmd")).toBe("/src/mine");
  });

  test("a -R inside a quoted --body is no flag: it is found on the view (fix round 2)", () => {
    const evs = run([entry(0, bash("tu1", `cd /src/mine && ${V} 5 --squash --body "rerun with -R acme/other"`))], ctx((p) => p === "/src/mine"));
    expect(repoOf(evs, "merge-cmd")).toBe("/src/mine");
  });

  test("the composing block's own cd outranks an earlier view of another repo's same PR (fix round 1)", () => {
    const evs = run(
      [
        entry(0, bash("tu1", "gh pr view 6 -R acme/other --json title")),
        entry(60, bash("tu2", `cd /src/mine && ${compose(6)}`)),
      ],
      ctx((p) => p === "/src/mine"),
    );
    expect(repoOf(evs, "squash-composed")).toBe("/src/mine");
  });

  test("an increment and a whole-file read key a composition the same (fix round 1, f8bed36a)", () => {
    // The head holds a skill hint naming the slug; the tail a view hint
    // naming a path for the same PR, then the composition.
    const head = [entry(0, skill("tu1", "https://github.com/acme/api/pull/3523"))];
    const tail = [
      entry(20, bash("tu2", "cd /src/api && gh pr view 3523 --json title")),
      entry(40, bash("tu3", compose(3523))),
    ];
    const whole = repoOf(run([...head, ...tail]), "squash-composed");
    const state = newPipelineScanState([], () => head.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const split = repoOf(run(tail, ctx(), state), "squash-composed");
    expect(whole).toBe("acme/api");
    expect(split).toBe(whole);
  });

  test("a re-composition of the same PR keeps the earlier composition's key, past the window (fix round 1, bb58c2da #3469)", () => {
    const view = entry(0, bash("tu1", "cd /src/api && gh pr view 3469 --json title"));
    const first = entry(50, bash("tu2", compose(3469)));
    const again = entry(50 + 34 * 60, bash("tu3", compose(3469)));
    const c = ctx((p) => p === "/src/api");
    const evs = run([view, first, again], c);
    expect(evs.filter((e) => e.kind === "squash-composed").map((e) => e.repo)).toEqual(["/src/api", "/src/api"]);
    // ...the same when the increment splits between the two compositions.
    const state = newPipelineScanState([], () => [view, first].map((e) => JSON.stringify(e)).join("\n") + "\n");
    expect(repoOf(run([again], c, state), "squash-composed")).toBe("/src/api");
    // A composition keyed by the fallback chains nothing: another PR's
    // compositions are untouched — in the SAME state as the chained ones (fix
    // round 2) — and so is a lone one.
    const shared = run([view, first, again, entry(60 * 60, bash("tu4", compose(77)))], c);
    expect(shared.filter((e) => e.kind === "squash-composed").map((e) => [e.prNumber, e.repo])).toEqual([
      [3469, "/src/api"],
      [3469, "/src/api"],
      [77, "/src/muninn"],
    ]);
    expect(repoOf(run([entry(0, bash("tu4", compose(77)))], c), "squash-composed")).toBe("/src/muninn");
    const at = (sec: number, cwd: string, id: string) => ({ ...entry(sec, bash(id, compose(78))), cwd });
    const moved = run([at(0, "/src/a", "tu5"), at(60, "/src/b", "tu6")], ctx((p) => p === "/src/a" || p === "/src/b"));
    expect(moved.map((e) => e.repo)).toEqual(["/src/a", "/src/b"]);
  });

  test("the compose chain takes only an earlier, same-session, same-PR, latest evidence key (fix round 2)", () => {
    const c = ctx((p) => p === "/src/x" || p === "/src/y");
    const keyed = (sec: number, dir: string, id: string, sid = SID) =>
      entry(sec, bash(id, `cd ${dir} && ${compose(5)}`), sid);
    const bare = (sec: number, id: string, sid = SID) => entry(sec, bash(id, compose(5)), sid);
    const last = (evs: PipelineEvent[]) => evs.filter((e) => e.kind === "squash-composed").at(-1)!.repo;
    // The LATEST of two keyed compositions, not the first.
    expect(last(run([keyed(0, "/src/x", "t1"), keyed(10, "/src/y", "t2"), bare(7200, "t3")], c))).toBe("/src/y");
    // A hint stamped AFTER the composition is no hint (a file's entries out of
    // timestamp order).
    expect(last(run([keyed(100, "/src/x", "t1"), bare(50, "t2")], c))).toBe("/src/muninn");
    // Another session's composition is no hint.
    expect(last(run([keyed(0, "/src/x", "t1", "other"), bare(7200, "t2")], c))).toBe("/src/muninn");
    // Another PR's composition is no hint.
    expect(last(run([entry(0, bash("t1", `cd /src/x && ${compose(6)}`)), bare(7200, "t2")], c))).toBe("/src/muninn");
  });

  test("a parent-dir cd that resolves to the fallback enters no chain (fix round 2)", () => {
    // `cd /src && pbcopy …` from /src/a is /src/a by `pathRepo`'s parent rule:
    // the fallback. A re-composition 2 h later from /src/b is /src/b's.
    const c = ctx((p) => p === "/src/a" || p === "/src/b");
    const a = { ...entry(0, bash("t1", `cd /src && ${compose(78)}`)), cwd: "/src/a" };
    const b = { ...entry(7200, bash("t2", compose(78))), cwd: "/src/b" };
    expect(run([a, b], c).map((e) => e.repo)).toEqual(["/src/a", "/src/b"]);
  });

  test("a cd into the repo from a subdirectory session keys the repo (fix round 1, f22614a7 #256)", () => {
    const repo = "/Users/rune/source/acme/meadow-console";
    const sub = `${repo}/frontend`;
    // Both are project roots here, as on a remote tree whose start cwds hold both.
    const c = ctx((p) => p === repo || p === sub, sub);
    const subEntry = (sec: number, block: unknown) => ({ ...entry(sec, block), cwd: sub });
    const evs = run(
      [
        subEntry(0, bash("tu1", `cd ${repo} && gh pr view 256 --json title`)),
        subEntry(30, bash("tu2", compose(256))),
        subEntry(60, bash("tu3", `cd ${repo} && ${V} 256 --squash`)),
      ],
      c,
    );
    expect(repoOf(evs, "squash-composed")).toBe(repo);
    expect(repoOf(evs, "merge-cmd")).toBe(repo);
    // The v12 rule still holds for a container under home, root or not.
    const parent = run(
      [subEntry(0, bash("tu4", `cd /Users/rune/source/acme && ${V} 9 --squash`))],
      ctx((p) => p === "/Users/rune/source/acme" || p === repo, repo),
    );
    expect(repoOf(parent, "merge-cmd")).toBe(repo);
  });

  test("a KNOWN repository within two segments of home keys the repo; the depth rule decides the rest (fix round 2)", () => {
    const home = "/Users/rune";
    const dot = `${home}/dotfiles`;
    const sub = `${dot}/nvim`;
    // A remote tree: both are start cwds, so both are "project roots".
    const roots = (p: string) => p === dot || p === sub || p === `${home}/source`;
    const known = (isKnownRepo?: (p: string) => boolean) => ({ ...ctx(roots, sub), ...(isKnownRepo ? { isKnownRepo } : {}) });
    const merge = (dir: string, c: ReturnType<typeof known>) =>
      repoOf(run([{ ...entry(0, bash("tu1", `cd ${dir} && ${V} 5 --squash`)), cwd: sub }], c), "merge-cmd");
    // Known (repoPaths, a confirmation key, a local .git): the repo.
    expect(merge(dot, known((p) => p === dot))).toBe(dot);
    // Nothing known: the depth rule, which reads `~/dotfiles` as a container.
    expect(merge(dot, known())).toBe(sub);
    expect(merge(dot, known((p) => p === "/elsewhere"))).toBe(sub);
  });

  test("rootsFromConfig: every root knows the repoPaths checkouts, keys and values", () => {
    const roots = rootsFromConfig({
      localRoot: "/l",
      localHost: "lap",
      remotes: [{ host: "mini", root: "/r" }],
      repoPaths: { "example-org/meadow-api": "/acme/meadow-api", "/acme/meadow-api-claude": "/acme/meadow-api" },
    } as unknown as SyncConfig);
    expect(roots.map((r) => [r.dir, [...(r.knownRepos ?? [])].sort()])).toEqual([
      ["/l", ["/acme/meadow-api", "/acme/meadow-api-claude"]],
      ["/r", ["/acme/meadow-api", "/acme/meadow-api-claude"]],
    ]);
  });

  test("knownRepoTest: configured repos and ledger keys on every root, project roots on a local one only", () => {
    const isRoot = (p: string) => p === "/src/git";
    const local = knownRepoTest({ dir: "/l", knownRepos: new Set(["/cfg"]) }, isRoot, ["/ledger"]);
    const remote = knownRepoTest({ dir: "/r", remote: true, knownRepos: new Set(["/cfg"]) }, isRoot, ["/ledger"]);
    expect(["/cfg", "/ledger", "/src/git", "/none"].map(local)).toEqual([true, true, true, false]);
    expect(["/cfg", "/ledger", "/src/git", "/none"].map(remote)).toEqual([true, true, false, false]);
  });

  test("skill args: only PR-shaped numbers name the PR (fix round 1)", () => {
    const fallback = "/src/muninn";
    const c = ctx((p) => p === "/src/huginn", fallback);
    // An incidental number is no PR.
    const incidental = run([entry(0, skill("tu1", "--auto (repo /src/huginn) wait 20 min")), entry(10, bash("tu2", compose(20)))], c);
    expect(repoOf(incidental, "squash-composed")).toBe(fallback);
    // The argument itself, after flags, and a `#N` anywhere, are.
    const arg = run([entry(0, skill("tu1", "--auto 615 (repo /src/huginn)")), entry(10, bash("tu2", compose(615)))], c);
    expect(repoOf(arg, "squash-composed")).toBe("/src/huginn");
    const hash = run([entry(0, skill("tu1", "land #77 from /src/huginn")), entry(10, bash("tu2", compose(77)))], c);
    expect(repoOf(hash, "squash-composed")).toBe("/src/huginn");
     // `PR N` in prose is PR-shaped (corpus: `--auto huginn PR 139 (repo …)`)…
    const word = run([entry(0, skill("tu1", "--auto huginn PR 139 (repo /src/huginn)")), entry(10, bash("tu2", compose(139)))], c);
    expect(repoOf(word, "squash-composed")).toBe("/src/huginn");
    // …and a one-segment "path" is prose, not a checkout (`under /ship-pr`).
    const prose = run([entry(0, skill("tu1", "PR 632, non-interactive under /ship-pr")), entry(10, bash("tu2", compose(632)))], c);
    expect(repoOf(prose, "squash-composed")).toBe(fallback);
  });

  const kinds = (command: string) => run([entry(0, bash("tu1", command))]).map((e) => e.kind);

  test("a `pbcopy` mentioned in a quoted string composes nothing (fix round 1, the hook's COPY_RE)", () => {
    expect(kinds(`cat > /tmp/m.txt <<'EOF'\nShip it (#4)\nEOF\necho "then pbcopy it"`)).toEqual([]);
  });

  test("the clipboard skill's clip.sh at command position composes (fix round 1)", () => {
    expect(kinds(`cat <<'EOF' | ~/.claude/skills/clipboard/clip.sh\nShip it (#4)\n\nBody.\nEOF`)).toEqual([
      "squash-composed",
    ]);
  });

  test("clip.sh in any case composes; pbcopy only in lower case (#266, the hook's COPY_AT)", () => {
    expect(kinds(`cat <<'EOF' | ~/.claude/skills/clipboard/clip.SH\nShip it (#4)\nEOF`)).toEqual(["squash-composed"]);
    expect(kinds(`CLIP.SH <<'EOF'\nShip it (#4)\nEOF`)).toEqual(["squash-composed"]);
    // pbcopy's binary picks its mode off argv[0]: `PbCopy` pastes.
    expect(kinds(`PbCopy <<'EOF'\nShip it (#4)\nEOF`)).toEqual([]);
  });

  test("`<<-` strips the subject's leading tabs (fix round 1)", () => {
    expect(kinds(`pbcopy <<-'EOF'\n\tShip it (#4)\n\tBody.\n\tEOF`)).toEqual(["squash-composed"]);
  });

  test("a `# gate:` line inside the heredoc is a copy: still a compose, and no gate (fix round 1)", () => {
    const gate =
      "# gate: review skipped: pin-only — one hash changed; split check: 1 PR / ~20m — continuing because the deploy is the task";
    const evs = run([entry(0, bash("tu1", `pbcopy <<'EOF'\n${gate}\nShip it (#4)\n\nBody.\nEOF`))]);
    expect(evs.map((e) => [e.kind, e.prNumber])).toEqual([["squash-composed", 4]]);
  });
});

describe("v19: a repo hint survives a scan increment, through the real scanner", () => {
  const SID = "a1b2c3d4-0000-4000-8000-000000003523";
  const line = (uuid: string, ts: string, block: unknown) =>
    JSON.stringify({
      type: "assistant",
      uuid,
      timestamp: ts,
      sessionId: SID,
      cwd: "/acme/e2e",
      message: { role: "assistant", content: [block] },
    });
  const skillLine = line("inc-skill", "2026-10-01T13:51:23.055Z", {
    type: "tool_use",
    id: "tu_skill",
    name: "Skill",
    input: { skill: "squash-pr-message", args: "https://github.com/example-org/meadow-api/pull/3523" },
  });
  const composeLine = line("inc-compose", "2026-10-01T13:52:05.126Z", {
    type: "tool_use",
    id: "tu_compose",
    name: "Bash",
    input: { command: "pbcopy <<'EOF'\n8307 Avvist vedtaksfatting (#3523)\n\nBody.\nEOF" },
  });

  test("the scanner hands a root's known repos and the store's confirmation keys to the extractor (fix round 2)", () => {
    const dot = "/Users/rune/dotfiles";
    const sub = `${dot}/nvim`;
    const mergeLine = JSON.stringify({
      type: "assistant",
      uuid: "known-merge",
      timestamp: "2026-10-01T13:00:00.000Z",
      sessionId: "known-s",
      cwd: sub,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_km", name: "Bash", input: { command: `cd ${dot} && gh pr merge 5 --squash` } }],
      },
    });
    const keyed = (root: Partial<RootConfig>, ledgerKeys?: string[]) => {
      const dir = mkdtempSync(join(tmpdir(), "cu-known-"));
      try {
        const events: PipelineEvent[] = [];
        const scanner = new UsageScanner({
          pipelineEvents: {
            upsertPipelineEvent: (e) => void events.push(e),
            ...(ledgerKeys ? { knownRepoKeys: () => ledgerKeys } : {}),
          },
        });
        const proj = join(dir, "-Users-rune-dotfiles-nvim");
        mkdirSync(proj, { recursive: true });
        writeFileSync(join(proj, "known-s.jsonl"), mergeLine + "\n");
        scanner.scan([{ dir, host: "h", remote: true, ...root }]);
        return events.find((e) => e.kind === "merge-cmd")?.repo;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    expect(keyed({})).toBe(sub);
    expect(keyed({ knownRepos: new Set([dot]) })).toBe(dot);
    expect(keyed({}, [dot])).toBe(dot);
  });

  test("the Skill call in one read keys the composition in the next", () => {
    const dir = mkdtempSync(join(tmpdir(), "cu-hint-"));
    try {
      const scanner = new UsageScanner({ isProjectRoot: (p) => p === "/acme/e2e" });
      const proj = join(dir, "-acme-e2e");
      mkdirSync(proj, { recursive: true });
      const file = join(proj, `${SID}.jsonl`);
      writeFileSync(file, skillLine + "\n");
      scanner.scan([{ dir, host: "h" }]);
      appendFileSync(file, composeLine + "\n");
      const later = new Date(Date.now() + 5_000);
      utimesSync(file, later, later);
      scanner.scan([{ dir, host: "h" }]);
      const comp = [...scanner.pipelineEvents.values()].filter((e) => e.kind === "squash-composed");
      expect(comp.map((e) => [e.prNumber, e.repo])).toEqual([[3523, "example-org/meadow-api"]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
