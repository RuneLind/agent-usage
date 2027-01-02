// The shipping-pipeline marker contract: the phrases and command shapes that
// say a session merged something, stated a gate, or ran a review — plus the two
// extractors the scanner feeds its two pipeline sinks from.
//
// WHY A CONTRACT MODULE. The phrases live in claude-skills (`global/CLAUDE.md`
// and the ship/squash skills) and here, and the two ends have to move together:
// a gate phrase whose shape changes there and not here turns compliant sessions
// into ledger violations, silently. So every phrase is a NAMED constant with a
// version stamp (`PIPELINE_MARKERS_VERSION`) and a source pin
// (`PIPELINE_MARKERS_SOURCE`), matched case-insensitively and
// whitespace-tolerantly, and nothing anywhere else in the codebase spells one.
//
// WHAT THIS MODULE MAY DECIDE, and what it may not. The scanner is a
// forward-only, per-line pass over the appended TAIL of each transcript, ticking
// every few minutes: a gate line stated at 10:00 and the `gh pr merge` at 10:02
// routinely land in different scan increments, and by the time the merge arrives
// the gate's bytes are long gone. So this module only ever records ATOMIC,
// ORDER-INDEPENDENT facts — "this entry contains this marker" — one row per
// observation. Everything relational (which gate belongs to which merge, whether
// a gate is ABSENT, campaign vs ad-hoc, pbcopy-vs-CLI) is a QUERY over those
// rows, and lives in later PRs. The one piece of sequential state used here is
// per-file and already carried by the scanner (`PipelineScanState`), for the two
// cases documented on it.
//
// WHERE THE NUMBERS LIVE. Every measured figure that justifies a rule in here is
// stated ONCE, in `PIPELINE_CORPUS_MEASURED` below. Call sites cite the symbol.
// (They used to be restated in three places — here, `scan.ts` and
// `docs/ingest.md` — and a re-measurement then had three copies to find.)

import {
  MAX_NOTIFICATION_LEN,
  agentIdFromPath,
  assistantTextFromEntry,
  isApiRequestLine,
  isAssistantProseEntry,
  messageContentText,
  projectOf,
  truncateMessageText,
  type ParseContext,
} from "./parse";
// Shared spellings, from the ledger: the campaign skill's NAME, the quote
// masker, the `--subject` argument reader, the QUOTE CAP and the PR node-id
// read (`prNodeIdsIn`, v31) — one spelling for
// the marker that records an invocation and for the query that reads the skill
// tags, one rule for which token of a merge command is its subject, and one
// number for the cap this file APPLIES and `soleNamedPr` has to read a stored
// quote against. The dependency runs this way round on purpose: the ledger's only
// import is `stripWorktree` from `./project`, which imports nothing of this
// pipeline, so nothing here can close a cycle — and a second spelling of either
// rule is exactly the kind of drift the version stamp at the top of this file
// exists to prevent.
import {
  CAMPAIGN_SKILL,
  mergeSubjectArg,
  PIPELINE_QUOTE_MAX_BYTES,
  prNodeIdsIn,
  quoteMayBeTruncated,
  SIBLING_WORKTREE_RE,
  WORKTREES_DIR_RE,
  isHomeContainer,
  SCRATCH_DIR_RE,
  VERIFY_NOT_PROMISED,
  VERIFY_SKIP_TERMINATED,
  VERIFY_ROUND_SCOPE,
  VERIFY_ROUND_PHRASE,
  VERIFY_TERMINATED_BY_COUNT,
  verifyBatchRefused,
  verifyTemplateRefused,
  VERIFY_RUN,
  parseFixLoopStatement,
  parseRecheckStatement,
  RECHECK_STATEMENT_RE,
  normalizeFixLoopText,
  leadingTargetBlock,
  TARGET_DECLARES_NOTHING,
  LEGACY_VERIFY_TEMPLATE_OPEN_RE,
  VERIFY_TEMPLATE_OPEN_RE,
  type FixLoopStatement,
} from "./pipeline-ledger";
import { fenceCloses, fenceOpener } from "./fence";
import { normalizeProject, stripWorktree } from "./project";
import { PLAN_IMPLEMENTER_AGENT_TYPES } from "./plans";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Bumped whenever a phrase's SHAPE changes (not when a comment does), and
 * STORED on every `pipeline_event` row (`markers_version`) so a row can be told
 * apart from one the previous extractor wrote. Insert-if-absent means a rescan
 * after a bump does NOT rewrite old rows — which is the honest record: the row
 * says what the extractor that produced it was.
 *
 * The per-version history — what each bump changed and why, v2 to the
 * current one — is in `docs/pipeline-markers-changelog.md`. A bump adds its
 * entry there.
 */
export const PIPELINE_MARKERS_VERSION = 45;

/**
 * The other end of the contract, pinned to a commit — PROVENANCE, not the alarm.
 *
 * It says WHICH revision of the mandate files the phrases below were
 * transcribed from, and that is all it can say. As a STALENESS signal it never
 * worked: the sha differs from skills HEAD after every skills commit, gate
 * phrase or not, so reading it means diffing two revisions by hand to decide
 * whether anything relevant moved — which is what the v11 bump did, to conclude
 * that none of the three changed lines was a phrase.
 *
 * THE STALENESS SIGNAL IS NOW `scripts/check-markers-source.ts` (`make
 * check-markers`), which asks the question directly, in two readings per shape
 * transcribed into `test/fixtures/gate-shapes.json`: is the mandate's DEFINING
 * SENTENCE for that phrase (`anchor`) still there VERBATIM, and does the phrase
 * still occur `expectCount` times across the whole mandate? Both, because
 * neither alone is enough — a bare "is the phrase in there" reading is blind to
 * a rewording of 7 of the 11 phrases, which all occur in the mandate more than
 * once, so respelling the bullet that defines one leaves the paragraphs
 * DISCUSSING it standing and the check green.
 *
 * The anchor is the whole SENTENCE — from the bullet LABEL through the period
 * that closes the rule — because the reading is `raw.includes(anchor)` over the
 * whole file, so an anchor pins only itself and what follows it. Both ends of
 * that were measured on copies of the real mandate. A label-sized anchor pins
 * the label and nothing else (the labels this replaced covered 1.7-14.2% of
 * their own line): rewriting the rule to `- **Review floor:** RETIRED 2026-09-06
 * — no PR merged outside a campaign needs a review before merge, or one stated
 * triviality line ("review skipped: docs-only").` keeps that label as a prefix,
 * all four `review floor` occurrences and the one `review skipped:`, and the
 * label-anchored check exited 0. (The triviality clause is kept in that mutant
 * deliberately — drop it and the count leg alone already fails, which would
 * demonstrate the count rather than the label.) An anchor that starts at the
 * rule's quoted TEMPLATE pins nothing before the quote, which is where the
 * clause imposing the template lives: flipping `the per-merge statement is one
 * compressed line` to `is OPTIONAL and may be omitted entirely; when stated it
 * is one compressed line` exited 0 against the template-quote anchors and 1
 * against the label-anchored ones. The price is that any rewording of a defining
 * sentence trips the check, benign ones included, and it is meant to: these
 * phrases are a versioned contract, so the fixture is re-pinned only once
 * `PROSE_GATE_MARKERS` is confirmed to still mint the shapes. Re-derived
 * 2026-09-06 over the 13 transitions between the mandate's 14 revisions
 * (2026-07-30 → 2026-09-03): 7 moved a pinned count; an anchor would have
 * tripped on 3 of them, or on 0 if the anchors are pinned as they stand today,
 * since no anchor's text is ever LOST going forward. Both figures move with the
 * mandate — see `test/fixtures/gate-shapes.json` for the two definitions.
 *
 * What the pair still cannot see is a retired rule whose old defining sentence
 * is still quoted verbatim somewhere in the file, and prose reworded away from
 * every anchor while the counts land back on their old numbers. It skips with
 * exit 0 where the skills checkout is absent (CI, any other machine), so it is
 * safe to run anywhere. Run it when a gate phrase changes, and re-pin this
 * constant in the same sitting.
 *
 * f1379d8 → 0ffe6c8 was a re-pin with NO phrase movement, and the diff was the
 * evidence rather than a claim: `git diff f1379d8 0ffe6c8 -- global/CLAUDE.md`
 * is EMPTY (the two commits differ only in `kommentar-standard/` and
 * `spraak-standard/`), and `make check-markers` found all 12 mandated shapes at
 * 0ffe6c8. No version bump then, because nothing the extractor reads had moved.
 *
 * 0ffe6c8 → 8f80caf DOES move one: the verify line's defining sentence grows the
 * defect slot, which is what v12 is for. The fixture's anchor moves with it and
 * `make check-markers` exits 0 at 8f80caf — 12 shapes, every anchor present,
 * every count as pinned.
 *
 * 8f80caf → a495918 IS THE v13 RE-PIN, and leaving it behind under a version
 * bump is the drift this constant exists to catch (the rule two paragraphs up).
 * TWO commits in that range touch `global/CLAUDE.md` (`git log 8f80caf..a495918
 * -- global/CLAUDE.md`), and v13 reads both: `37e5634` puts the `# gate:`
 * comment on the merge command (the R10-1 channel) and `07c31d1` makes every PR
 * named in a reply a full URL (R10-3, and the reason a verify scope now carries
 * one). The tip itself touches no mandate file — `git show --stat a495918` is
 * `fable-orchestrate/SKILL.md` and `ship-pr/SKILL.md`, where it states the D
 * slot on the campaign skill's own verify line and the fix-round stop rule; the
 * pin moves to it because the pin names a COMMIT of the skills checkout, not the
 * last commit that edited the file. `make check-markers` exits 0 at a495918 —
 * every mandated shape found, every count as pinned.
 *
 * a495918 → b5d0d24 names TWO files. Skills `398d1f9` moved the defining
 * sentences of the campaign gate (both joins), split check, closing gate (both
 * forms), CI-paused clause, verify pass (both) and class check verbatim into
 * `review-floor/SKILL.md`, which the checker did not read, so it was red from
 * 2026-09-21. The review floor and triviality line stayed in `global/CLAUDE.md`
 * verbatim (with a copy in the skill), the ceremony check stayed there alone,
 * and the file got new, shorter statements of the split check, CI-paused
 * clause and skipped verify pass. `b5d0d24`
 * then reworded the channel rule so the merge command's `# gate:` line IS the
 * statement for every line a merge carries, and grew the verify line's
 * `(I injected)` slot (read since v15). v13 read that line for five kinds and
 * only some joins, which is what v17 closes (see entry 17 in
 * `docs/pipeline-markers-changelog.md`).
 * `make check-markers` exits 0 at b5d0d24 over both files.
 *
 * b5d0d24 → 16b2888 (v21) re-pins the verify line's defining sentence, which
 * now counts an inert or partial remedy for an older defect in I, the channel
 * rule (the `pbcopy` channel for a UI merge) and the review-floor count; the
 * class check's global sentence gained the documentation stop rule. And it adds
 * `fable-orchestrate/SKILL.md` to the mandate files, because the rebuild check
 * v21 mints is defined there and nowhere else.
 *
 * 16b2888 → 037117a (v21 fix round 1): the clauses 16b2888 inserted into the
 * channel rule and the verify line moved into sentences of their own, so both
 * anchors read as they did at b5d0d24 again. The class check's global anchor
 * is now its first sentence alone, and the rebuild check's ends at "is not a
 * rebuild check.": the sentences after each changed again on the branch tip
 * 9ac09b8 (a pointer to the documentation stop rule; "Not ledger-parsed yet"
 * became "The ledger counts the line"), and neither is the rule's definition.
 * `make check-markers` exits 0 at 037117a and at 9ac09b8. The checker reads
 * whitespace runs as one space since this round, so the hard-wrapped
 * `fable-orchestrate/SKILL.md` counts every mention: six counts rose by its
 * wrapped ones (split check 11, closing gate 18, CI paused 5, verify pass 3,
 * verify pass skipped 4, rebuild check 6); `review floor` is 11 = 4 + 5 + 2.
 *
 * 037117a also adds the `Review target:` line to `global/CLAUDE.md` and
 * `review-floor/SKILL.md`, which v22 reads (two fixture shapes in a `brief`
 * channel). It occurs 9 times over the three files: 7 in those two, 2 in
 * `fable-orchestrate/SKILL.md`'s hard-wrapped brief rule.
 *
 * 037117a → 293a496: the skills merge that lands the round-12 phrase text on
 * skills `main`; its three mandate files are byte-identical to 9ac09b8.
 *
 * 293a496 → ba4ba90 (v24, branch `r13-phrases`): the verify line gains its
 * `<scope>` and `K items`, the verify brief asks for one D and one I, and an
 * uncommitted review declares a branch target (parsed later).
 *
 * ba4ba90 → 43781c4 (v24 fix round 1): `<scope>` is defined as the PR or one
 * slice token, the PR placeholder is `#<n>`, and the Review target bullet
 * states the branch form once.
 *
 * 43781c4 → 311819f (v24 fix round 2): `<scope>` names the branch form too,
 * and the I clause carries no nested parenthetical.
 *
 * 311819f → 9595b71 (v28, branch `r14-cap`): the verify line carries `batch
 * B`, a fix round takes at most 3 findings, and the slice example is `P3`.
 * `class check` 11 → 14 and `rebuild check` 6 → 9: the batch-cap text names
 * both once per mandate file.
 *
 * 9595b71 → 11eface (v28 fix round 1 batch 2): the verify-brief template
 * opens `Adversarial verify of <scope> fix round N[ batch B] on …`, anchored
 * as a clause. No pinned count moves.
 *
 * 11eface → c14e7c2 (v28 fix round 1 batch 3): one stop-rule default that
 * batches only a set over 3 findings, the batched skip form, a round-2 verify
 * pass in each batch, and the mid-round rebuild check, each anchored as a
 * clause. `verify pass skipped:` 4 → 5, `class check` 14 → 17.
 *
 * c14e7c2 → 99cf75a (v28 fix round 2 batch 3): K glossed as this round, or
 * this batch when the set runs in batches, and `batch B` only over 3 findings,
 * in every verify-line statement; the checker reads `RULE_FILES` (ship-pr,
 * squash-pr-message, three agents) for clauses. No pinned count moves.
 *
 * 99cf75a → be4ad04: the same four commits rebased onto skills main e9f0ba5
 * (an mdx-explainer change); no mandate or rule file differs.
 *
 * be4ad04 → c0c8890 (v29 fix round 1 batch 5, branch `r14-credit`): the
 * verify-brief template ends on the agents' closing `Verdict: N findings, D
 * defects (I injected) — …` line, the agents read a report without it as
 * verdict-missing, and the target-line rule gives the v29 reason. The three
 * verdict clauses are re-pinned; no pinned count moves.
 *
 * c0c8890 → 5fd81a3: the target-line reason says the line widens the review
 * opener; the verify-brief closing line uses X and names the reviewer as the
 * one who fills it; code-reviewer puts the tally above the closing line.
 *
 * 5fd81a3 → 55c2889 (v33): the batch cap gains the re-check line, defined in
 * `global/CLAUDE.md` and `review-floor/SKILL.md` and restated in
 * `fable-orchestrate/SKILL.md`. The same commit adds three rules the ledger
 * does not parse: a batch skip stated as its own prose line, a branch target
 * naming the head branch, and the welded compose on «fine to merge?». Skills
 * HEAD b8d9f38 touches only
 * `pr-brief/SKILL.md` after it.
 *
 * 55c2889 → d9eb332 (v34, branch `r15-p2-rebuild-verbs` on b8d9f38): one
 * sentence after review-floor's rebuild-check clause — the disposition is
 * `rebuilding` or `patching`, and any other word reads as no rebuild-check
 * line (E3). No grammar change and no pinned count moves.
 *
 * d9eb332 → 0a3da78 (v34, fix round 1 batch 4): that sentence names every
 * verb form `parseFixLoopStatement` reads — `rebuilt`, `bygger om`, `bygget
 * om`, `fix rounds rebuild`; `patched`, `patcher`, `lapper`, `lappet`, `fix
 * rounds patch`. No grammar change and no pinned count moves.
 *
 * 0a3da78 → b8a7ba8 (v34, fix round 2 batch 4): it also names the singular
 * `fix round rebuild`/`patch` and the `any`/`all`/`the` lead `REBUILD_VERB_RE`
 * reads. No grammar change and no pinned count moves.
 *
 * b8a7ba8 → 1c6dd58 (v35, branch `r15-p3-opencode-v2` on b8a7ba8): adds
 * opencode's reviewer agents and `opencode/review-floor.md`, which join
 * `RULE_FILES` with seven verbatim clauses. The mandate files are unchanged,
 * so no pinned count moves; the checker needs `SKILLS_DIR` at that branch
 * until it lands.
 *
 * 1c6dd58 → 5478864 (v35, the branch rebased onto skills main 69d6989 and
 * landed): fix rounds on the opencode files only. No mandate file, anchor or
 * pinned count moves.
 *
 * 5478864 → bce607a (v36, round-16 R16-2): `15e9878` appended ", never a
 * count guessed from the prose." to the opencode code-reviewer's verdict
 * clause, so that anchor is re-pinned on the same terms; `bea1b1b` added the
 * round-16 rule text and `bce607a` the hook's printed compose. No grammar
 * change from the mandate, and no pinned count moves.
 *
 * d764b7f → 2aee800 (v38, round-19 D3): `2aee800` raised the merge-gate hook's
 * squash-subject bound from 90 to 256 characters, which `SQUASH_SUBJECT_RE`
 * follows. Seven commits in between changed the mandate files (the round-18
 * rulings `5e9890d` and the round-19 shape line `5614b90` among them); every
 * anchor is still present and no pinned count moves.
 *
 * 2aee800 → 1c01ecd (v39, round-20 D1, P3; claude-skills #49's squash
 * commit): the re-check line is optional, so its two mandate anchors, the
 * fable-orchestrate clause and the opencode clause are re-pinned; the
 * `re-check (` count stays 2.
 *
 * 1c01ecd → cf06045 (v40, round-20 P1, claude-skills #50's squash commit): the
 * channel rule's defining sentence gains the `# verify:` channel in both
 * mandate files (four anchors re-pinned), the verify gate's bullet in
 * `review-floor/SKILL.md` names `verify pass skipped:` once more (5 → 6) and
 * `Review target:` three times more with the global sentence (9 → 12), and
 * three clauses pin the new channel and what answers the gate. Fix round 2
 * batch 3 re-pins two review-floor anchors (the template sentence names the
 * slot positions; "what answers it" names the skip's item count); no count
 * moves.
 *
 * cf06045 → 865e354 (v41, round-20 P5, branch `r20-p5-rename-rule` on
 * cf06045): one sentence after the target rule in both mandate files and in
 * `opencode/review-floor.md` (rename a branch before its review; the ledger
 * follows only a same-session `git branch -m`), pinned by three clauses. No
 * anchor or pinned count moves. Re-pin to the squash commit when it lands.
 *
 * 865e354 → eedd687 (v41 fix round 1 batch 2 F3, same branch): the rename
 * sentence says what the follow reads (ran and succeeded, same session and
 * repo, `-m`/`-M`/`--move`), three clauses re-pinned; the v37 "what a target
 * credits" sentence adds "or one a rename in the same session gave it", two
 * anchors re-pinned. No count moves.
 *
 * eedd687 → b38b1b5 (v41): claude-skills #52's squash commit; no text change.
 *
 * b38b1b5 → fc51275 (still v41): round-21 D1/D2 (100d4d7: a fix checker opens
 * as a verify pass; reviews stay on Agent) and D3, which rewords the CI-paused
 * clause — same phrase, same regex. The three CI-paused shapes get one anchor
 * per file from "The review-floor statement names the CI run:", plus
 * fable-orchestrate's "The line stating the review floor"; "closing gate"
 * 18 → 19.
 *
 * fc51275 → 4a3b3bd (still v41): #342. The CI-run sentence lists its four
 * forms in one list in global/CLAUDE.md, review-floor and squash-pr-message;
 * the six CI-paused anchors are re-pinned to it, and fable-orchestrate's three
 * to its "as it does for a repo with no CI". Four clauses pin the campaign
 * templates' `<ci run>` slot and the "All three campaign lines" sentence, one
 * squash-pr-message's four-form list, and three the "no CI" reviewer cue
 * (both code-reviewer agents, squash-pr-message). No phrase, regex or count
 * moves.
 *
 * 4a3b3bd → d6f47c3 (v43): claude-skills #68. A leading `# verify:` line on any
 * Bash command states a verify line, the rules name that channel first, and the
 * `# gate:` line is the first line after any `# verify:` lines. Eleven anchors
 * and clauses re-pinned; three clauses added (the scope and the new word two
 * tied lines need, and the gate line's place in both mandate files). No count
 * moves.
 *
 * d6f47c3 → 7e0fcd0 (v45): claude-skills #78. A rebuild check or a class check
 * may stand at the top of a Bash command, and the rules say in what form and
 * where. The channel rule's anchors are re-pinned and its new clauses added;
 * the mentions of both checks count higher.
 */
export const PIPELINE_MARKERS_SOURCE =
  "claude-skills global/CLAUDE.md + review-floor/SKILL.md + fable-orchestrate/SKILL.md @ 7e0fcd0";

/**
 * THE MEASUREMENTS, all taken 2026-08-07 over the local transcript corpus
 * (331 main + 1,087 subagent transcripts under `~/.claude/projects`), re-taken
 * after this fix round. Cited by symbol from the rules they justify, and from
 * `scan.ts` and `docs/ingest.md`, so there is one copy to re-take.
 *
 * MERGES — 211 `gh pr merge` command blocks; 206 paired with a result before
 * this round's failure inspection, 203 after.
 * - gh's own success line never reaches the transcript: the merge is issued
 *   inside a compound command whose LAST stage writes the output. Only 74 of
 *   211 results (35%) contain a `(#N)` at all; 50 are literally
 *   "(Bash completed with no output)". Hence the id-pairing in
 *   `PipelineScanState` rather than any text rule.
 * - 5 results are `is_error` — the CLI refusing worktree-unsafe commands, and a
 *   merge whose branch cleanup failed. Of the NON-error results, 3 state a
 *   failure the exit status lost (`GraphQL: … not mergeable`, `was already
 *   merged`), while 5 say only "failed to delete local branch …" — a SUCCESSFUL
 *   merge with a failed cleanup. That asymmetry is why `MERGE_FAILURE_RE` is a
 *   short derived list and not a `/failed|error/` sweep.
 * - 42 of the 211 quotes taken from byte 0 did not contain the merge verb, which
 *   is what `quoteAround` fixes; 61 of the commands lead with a `cd /abs/path`
 *   that names a repo other than the session's own.
 *
 * MERGE NUMBERS — RE-SWEPT WHOLE on 2026-08-13 over the local tree alone
 * (`~/.claude/projects`; the other host's rsync'd tree is not on the machine
 * that took this). THREE POPULATIONS, and the reconciliation is the point: the
 * v6 round quoted them at five different values (19,698 / 18,997 main; 757 /
 * 775 / 799 blocks; 746 / 751 rows) with the predicate stated for none, so every
 * number below names the population it is OF.
 * - FILES: 26,938 walked, 19,104 of them MAIN transcripts (7,834 subagent). A
 *   main transcript is one the backfill's own file-level predicate does not call
 *   a subagent transcript.
 * - MERGE-BEARING BLOCKS — 771. A `Bash` tool_use whose command, truncated to
 *   `MAX_MARKER_TEXT_LEN` and with heredoc BODIES STRIPPED exactly as the
 *   extractor sees it, matches `GH_PR_MERGE_RE`. Leaving the bodies in gives
 *   811, which is what the "799" counted — a plan document quoting `gh pr merge`
 *   inside `cat > plan.md <<'EOF'` is a file write, not a merge. 762 of the 771
 *   are in a main transcript, which is the only half that can become a row.
 * - STORED `merge-cmd` ROWS — 751 (the v6 sweep's 746, plus a week of merges).
 *   Fewer than the 762 because a uuid REPLAYED by a resumed or forked transcript
 *   is one row, not two.
 * - THE SHAPES THE v7 COMMAND FIXES READ, counted over the 751 stored quotes
 *   (the 512-byte window, which is what a reader of this table can re-count):
 *   42 carry a `\"`, 448 a redirect token, 36 a `$(… | …)`. Over the 771 blocks
 *   whole rather than their windows: 69, 517 and 36. They are COMMON, and the
 *   readings are nonetheless identical — see the agreement line below.
 * - 7 of the 751 carry NO PR number, and 3 of those 7 are `gh pr create … && gh
 *   pr merge …` compounds — the shape `subjectPrNumber` is SCOPED to. The other
 *   4 are `gh pr merge --squash --body "$(pbpaste)"`.
 * - 0 of the 7 state a `--subject` at all, so the rule changes 0 rows in this
 *   tree whatever its scope: re-scanned into scratch databases, the rows and
 *   their 7 nulls come out identical on main, on this rule's first cut and on
 *   the scoped one. Its live evidence is the incident it was written for,
 *   session ca087aa2's claude-usage #119, which is on the other machine and is
 *   checked in as a verbatim fixture.
 * - 3 of the 7 could be numbered only from the paired result's `…/pull/N`, and
 *   deliberately are not — see `subjectPrNumber` for why that number could never
 *   reach the `merge-cmd` row.
 * - 171 of the NUMBERED commands also carry a subject-borne `(#N)`. It agrees
 *   with the verb's own number 171 times out of 171, which is the whole safety
 *   argument for reading it when the verb is silent.
 * - The `--subject` READER changed with the rule — a positional argument scan
 *   (`mergeSubjectArg`) in place of a first-match regex, then a scan bounded by
 *   the merge's own command STAGE rather than by the next merge verb — and the
 *   ledger's own use of it is unmoved by any of it: over the 751 stored quotes
 *   every reading finds the same 187 subjects and agrees on 751 of 751, while 39
 *   of the 751 MASKS differ between v6 and v7.
 *
 * SQUASH COMPOSITIONS — 126 of 126 real ones write the message into a HEREDOC
 * (`pbcopy <<'EOF'`, or `cat > file <<'EOF'` in the same command). The
 * open-skill-span rule the plan specified is open at 0 of those 126: a `Skill`
 * tool_use opens the span and the CLI's injected "Base directory for this
 * skill: …" user entry closes it one line later. Of the 18 clipboard-HANDOFF
 * pbcopy blocks in the same corpus, 1 contains `(#N)` at all and 0 are
 * subject-shaped. `squashSubjectIn`'s rule finds 125 of the 126.
 *
 * GATE PROSE — 139 assistant-prose lines contain a gate phrase at all. The
 * anchors here match 95 of them, against 80 before this fix round: +15 gained,
 * 0 lost, and all 15 read as real statements. The 44 rejected are paragraphs
 * that discuss the rule rather than state it. A literal `^phrase:` matcher
 * scores 0.
 *
 * REVIEWER VERDICTS — 149 reviewer-typed subagent transcripts. 125 wrote a row
 * before this fix round and 144 do now; 17 of the 24 silent ones numbered their
 * findings as markdown HEADINGS (`## 1.`, `### 1.`, `## A.`), which the
 * numbered-item and severity-header shapes both reject. Of the 125 rows, 0 had a
 * findings count of 0 or NULL — "clean" was unrepresentable, which is the worst
 * error direction for a review ledger; of the 144, 7 are clean and 0 are NULL.
 *
 * REVIEW LAUNCHES — 152, of which 18 carried a campaign INDEX or a branch slug's
 * digits where a GitHub PR number belongs. `launchPrRefs`'s `#` requirement
 * takes that to 0, at 147 of 152 still carrying a number.
 *
 * WHO IS A REVIEWER (the v4 round) — 6,009 `Agent`/`Task` dispatches in the
 * corpus, 5,787 of them to an agent type that is not a named reviewer. The
 * prompt-shape half of the gate (`isReviewLaunchPrompt`) takes 1,736 of those
 * 5,787, and inside the audit window it is exhaustive: 25 of 25 code-review
 * fan-outs, 0 of 247 non-review dispatches. Across the whole corpus that turned
 * 204 `review_run` rows into 1,155, and inside the window it took the ledger
 * from 78 reviewed merges to 85 and from 4 silent-unreviewed alarms to 1 — the
 * three that went were false.
 *
 * ...RE-SWEPT for v5 over the MAIN transcripts of both trees: 5,891 dispatches,
 * 5,667 non-canonical, 1,698 matched before the v5 tightenings and 1,699 after —
 * one GAINED ("Review a set of changes (3 commits, …)", which `\bcommits?\b` now
 * reaches) and none lost, including the "Read-only code review (do NOT edit any
 * files)" openings that a word-boundary stoplist would have eaten. On a
 * 29-brief hand-built near-miss set the same changes took the false positives
 * from 11 to 1 with 0 of 15 real briefs lost, and a 20-dispatch systematic
 * re-sample of the matched set found none.
 *
 * CAMPAIGNS — 91 `/fable-orchestrate` invocations in 89 sessions, of which 33
 * are TYPED slash commands (6 of the 21 inside the audit window). The skill-tag
 * derivation sees none of those: 55 sessions carry a tag, one row each, always
 * the assistant message that made a `Skill` tool_use call. Hence `campaign-skill`.
 */
export const PIPELINE_CORPUS_MEASURED = "2026-08-07";

/**
 * One observed marker. `kind` says which marker; the columns beside it are the
 * facts the marker itself carries, never anything inferred from its neighbours.
 */
export interface PipelineEvent {
  /** Host label from the scan root; the store falls back to its own default. */
  host?: string;
  /**
   * Which agent CLI the session ran in — `messages.provider`'s vocabulary.
   * Absent means `claude`, which is every row the transcript scan writes; the
   * opencode reader (`src/opencode-pipeline.ts`, v23) sets `opencode`.
   */
  provider?: string;
  sessionId: string | null;
  /** The entry's own uuid — part of the idempotency key. */
  uuid: string;
  /** The tool_use block's id for tool-side kinds, `""` for prose kinds. */
  toolUseId: string;
  /**
   * Index of the matched LINE (prose kinds) or BLOCK (tool kinds) within the
   * entry. The rest of the key repeats when one entry carries several markers of
   * the same kind — a closing summary restating the gate lines for two PRs, or a
   * turn that runs two `gh pr merge`s — and those must not collapse to one row.
   *
   * Two markers of DIFFERENT kinds may share a seq, and routinely do: a
   * compressed campaign line is one line stating three gates, and a reviewer
   * launch block whose prompt also says "CI paused" is one block stating two.
   * `kind` is part of the key, so those are distinct rows without a synthetic
   * offset — and a replay lands them at the same seq, which is what makes
   * insert-if-absent idempotent.
   */
  seq: number;
  timestamp: string;
  project: string;
  kind: PipelineEventKind;
  /** Parsed AT INGEST into its own column; never re-parsed out of `quote`. */
  prNumber: number | null;
  /**
   * Where the merge (or squash composition) was aimed. Either a GitHub
   * `owner/repo` coordinate, when the command names one with `-R`/`--repo`, or a
   * normalized project PATH — from a leading `cd <abs path> &&` when there is
   * one, and otherwise the entry's own project. A bare `gh pr merge` names no
   * repo at all, and real ones routinely run as `cd <repo> && gh pr merge …`
   * from a session whose cwd is somewhere else entirely.
   */
  repo: string | null;
  /**
   * The matched line or command, capped at `PIPELINE_QUOTE_MAX_BYTES` and — for
   * command kinds — CENTRED on the match, because the interesting 11 bytes of a
   * 4 KB compound command are rarely in its first 512.
   */
  quote: string;
  /** `PIPELINE_MARKERS_VERSION` at the time the row was extracted. */
  markersVersion: number;
}

export type PipelineEventKind =
  /** A `gh pr merge` Bash tool_use block, at command position. */
  | "merge-cmd"
  /**
   * Its tool_result, non-error AND without a failure signature in the text. See
   * `PipelineScanState` for the pairing and `MERGE_FAILURE_RE` for the text
   * inspection; the ABSENCE of this row is what "unconfirmed merge" means.
   */
  | "merge-ok"
  /**
   * A merge's result said it was ENQUEUED, not merged (v27): gh's merge-queue
   * notice, `--auto`, or an enqueue/auto-merge mutation. See `MERGE_QUEUE_RE`.
   */
  | "merge-queued"
  /** A merge command ran in the BACKGROUND (v27); the quote names its task. */
  | "merge-bg"
  /**
   * A merge command's non-default verb flags (`api`, `enqueue`), space-joined
   * in the quote (fix round 1): what the increment seed reads them from.
   */
  | "verb-flags"
  /**
   * A read of a background merge's output showed a failure (v27). It outranks
   * every other row of that merge in `pipeline_merge_event`.
   */
  | "merge-failed"
  /** A squash SUBJECT line inside a heredoc body, in a command that pbcopies. */
  | "squash-composed"
  | "gate-review-floor"
  | "gate-split-check"
  /**
   * The campaign gate line. Its `pr_number` is the campaign INDEX from
   * `PR N/M` — the Nth PR of this campaign — and is NOT a GitHub PR number.
   * Never join it against `merge-cmd.pr_number` or a real PR.
   */
  | "gate-campaign"
  | "gate-closing"
  /** A "review skipped: …" statement — the review floor's stated exemption. */
  | "triviality"
  /**
   * The fix-round verify line — "verify pass (fix round N): X findings — …",
   * or its stated exemption "verify pass skipped: <why>". Mandated 2026-08-27
   * (see entry 9 in `docs/pipeline-markers-changelog.md`): every fix round written
   * against review findings closes with a scoped verify pass, STATED in prose,
   * because a skipped verify used to leave no trace at all.
   *
   * MEASURED 2026-08-27, on this kind's own two review rounds (the real
   * extractor over the whole local corpus, ~28,8k transcripts): the bare
   * `verify\s+pass` draft minted 20 PRE-mandate rows — five "running…"
   * announcements, narrative prose about verifies, one combined plural
   * verdict — and the password/passes/pass-fail prefix class besides. The
   * phrase is now anchored to the mandate's own tokens instead;
   * `VERIFY_PASS_PHRASE` carries that history and the classes it refuses.
   * RECALL on pre-mandate prose is deliberately near-zero (on the order of a
   * hundred `verify pass` lines in older wording do not mint; the count moves
   * with fence/code-span method): the kind measures compliance with the
   * 2026-08-27 mandate FORWARD, and a rule loose enough to chase old wordings
   * is the same trade `isReviewLaunchPrompt` refused.
   *
   * Deliberately NOT in `ASSOCIABLE_GATE_KINDS`, the `pipeline_gate_event`
   * view, or the precision-bearing set: the post-mandate population is empty by
   * definition today, and there is no per-merge association rule yet (a PR can
   * have several rounds) — so it is an atomic recorded fact queryable straight
   * off `pipeline_event`, and promotion is round-8 work via a hand-classified
   * sample of post-mandate rows, same as the campaign/closing kinds.
   */
  | "gate-verify"
  /** A "ceremony check: …" statement — about CHANGE SIZE, not about review. */
  | "ceremony-check"
  /**
   * "class check: round 3 on <surface> — enumerating the state space / deferring
   * to follow-up, merging" (v21) — the stop rule's exit at round 3. A fact about
   * a fix LOOP, not a merge: like `gate-verify`, queried straight off
   * `pipeline_event` and never associated.
   */
  | "class-check"
  /**
   * "rebuild check: PR N — D decisions, S slice-changing — rebuilding because …
   * / patching because S = 0" (v21) — the campaign's decision before a fix
   * round. Same standing as `class-check`.
   */
  | "rebuild-check"
  /**
   * "re-check (<scope> fix round N batch B): M remaining, A still apply, X
   * dropped, W rewritten" (v33) — stated before batch 2 or later of a fix
   * round. Minted only where `parseRecheckStatement` reads the line, so its
   * arithmetic holds. Same standing as `class-check`: never associated.
   */
  | "fix-recheck"
  | "ci-paused"
  /**
   * A `/fable-orchestrate` invocation — the session declaring itself a CAMPAIGN,
   * in both shapes the CLI produces (a `Skill` tool_use block, and the typed
   * slash command's `<command-name>` envelope).
   *
   * It exists because the skill-TAG derivation cannot see half of them. A tag is
   * written only for a message that carries a usage row, and only while the
   * skill's span is open — and the span closes one line after it opens, at the
   * CLI's injected "Base directory for this skill: …" user entry. So a `Skill`
   * tool_use invocation tags exactly the one assistant message that made it
   * (55 sessions, 55 tag rows in the corpus), and a TYPED `/fable-orchestrate`
   * tags nothing at all: its user entry has no usage row. 33 of the 91
   * invocations in the corpus are typed, 6 of the 21 in the audit window —
   * among them session 55a78b33, which ran a three-PR muninn campaign and
   * reported as ad-hoc.
   */
  | "campaign-skill"
  /** A reviewer-typed Agent tool_use block, from the launching (parent) side. */
  | "review-launch"
  /**
   * The user TYPED `/code-review` — the review floor's first named mechanism.
   * The built-in leaves no reviewer subagent transcript and so no `review_run`
   * row, so without this kind a typed review is invisible to the ledger. See
   * `REVIEW_TYPED_TAG_RE` for the two envelope shapes and why it is the one
   * marker read out of a USER entry.
   */
  | "review-typed"
  /**
   * The MODEL started `/code-review` — a `Skill` tool_use `{skill:
   * "code-review"}`, GA since Claude Code 2.1.246 (it also ran inline
   * 2026-05-23 → 07-18, v2.1.150–2.1.214, then was refused 07-22 → 07-28). Same
   * built-in as `review-typed`, and like it no reviewer transcript and no
   * `review_run` row, so without this kind its merge scores unreviewed. Minted
   * from the tool_RESULT, not the tool_use: see `REVIEW_SKILL_RESULT_RE` for the
   * two measured shapes, why a failure cannot match, and which skill names
   * count.
   */
  | "review-skill"
  /**
   * What a model-started `/code-review` was told to review (markers v22), read
   * off the `Skill` tool_USE's `args` (`codeReviewArgsTarget`) and keyed on its
   * `tool_use_id`, which the `review-skill` event from the result carries too —
   * the result has no arguments. One event per PR named (repo token `=owner/repo`,
   * `=~word` or `=`). Args naming no PR mint NOTHING, and the ledger then
   * places the run by the clock, as before v22.
   */
  | "review-skill-target"
  /**
   * A TYPED `/code-review` that ran forked (v22, fix round 1), read off the
   * `<forked-skill-launch>` system entry the CLI writes right after the typed
   * command. `tool_use_id` holds the FORK's agent id — a typed run has no
   * tool_use, and this is the only place its agent is named — and the ledger
   * ties it to the `review-typed` event it follows, so the fork's own verdict
   * and its finders' inherit that run's placement as a model-started fork's do.
   */
  | "review-fork"
  /**
   * A `Review target:` line in a review launch's leading block whose ref does
   * not parse (v26) — `Review target: claude-skills branch r12-hook,
   * uncommitted…` (de590bea). One event per such line, keyed on the launch's
   * `tool_use_id`, quoting the line. A compliance fact queried straight off
   * `pipeline_event`, like `gate-verify`: the launch itself is read as before,
   * by its parseable target lines or, with none, by the prose rules.
   */
  | "review-target-malformed"
  /**
   * A Bash block that renamed a branch (v41, round-20 P5): `git [-C <dir>]
   * branch -m|-M|--move <old> <new>` at command position, both names literal.
   * `repo` holds `<old>:<new> <repo key>` (a ref name cannot contain `:` or a
   * space; the key is where it ran, `renameRepo`, fix round 1 F2), or
   * `<old>:<new>` when that cannot be read; `pr_number` is null. The quote
   * starts with the command context (`renameContextTag`, fix round 2). Followed only
   * once its result mints `branch-rename-ok` (fix round 1 F1). The ledger follows it from a branch target of a launch in the SAME
   * session, made at or after the launch (`renamedBranches`): example-org/meadow-api
   * #3626 and example-org/meadow-web #3339 were reviewed under a name `git branch -m`
   * changed before the push. See `branchRenames`.
   */
  | "branch-rename"
  /**
   * A `branch-rename` command's RESULT said it ran (v41 fix round 1 F1), on
   * the same `tool_use_id`, by rule C (fix round 2, `renameResultRan`). The
   * ledger follows only a rename with one (and no `hook-refused`): a denied
   * or failed `git branch -m` renamed nothing. Minted at result time because
   * rows are insert-only and the command row exists before any result; an
   * append-resume read seeds the commands still waiting
   * (`PipelineEventStore.pendingBranchRenames`).
   */
  | "branch-rename-ok"
  /**
   * A tool call a gate hook REFUSED (markers v39, round-20 P3), keyed on the
   * call's `tool_use_id` (an opencode part id), quoting the refusal. Minted
   * from the RESULT, since the call's own rows (`review-launch`, `merge-cmd`,
   * a `# gate:` line) are minted from the tool_use before any result exists,
   * and rows are insert-only. A refused call never ran: the ledger reads a
   * refused launch as no review and no verify launch, and a refused command's
   * `# gate:` line as no gate. The merge-cmd row itself stays, as unconfirmed
   * evidence. What reads as a refusal: `hookRefusal`.
   */
  | "hook-refused";

/**
 * What a reviewer subagent said about its own review, keyed on the agent id.
 *
 * Written by exactly ONE half — the verdict side, i.e. the pass over the
 * SUBAGENT's own transcript. A subagent file identifies itself only by its agent
 * id and never carries the parent's launching `tool_use_id`, so a tool_use_id
 * key could never accept a verdict-side write; conversely the launch side never
 * knows the agent id. The launch side's facts are a `review-launch`
 * `PipelineEvent`, and the two join at query time through `agent_links`.
 */
export type ReviewRunSource = "handback" | "text";

/**
 * Whether `next` replaces `held` for one agent (v29, ruling E3): a report with
 * a closing `Verdict:` line (a non-null count) beats one without, whatever
 * their source or order, and between two of the same kind the later timestamp
 * wins (`>`, so a re-offered entry is a no-op). The SQLite upsert spells the
 * same rule; `reviewRunFromTranscript` applies it in file order.
 */
export function reviewRunSupersedes(
  held: { findingsCount: number | null; timestamp: string },
  next: { findingsCount: number | null; timestamp: string },
): boolean {
  const rank = (r: { findingsCount: number | null }) => (r.findingsCount !== null ? 1 : 0);
  if (rank(next) !== rank(held)) return rank(next) > rank(held);
  return next.timestamp > held.timestamp;
}

export interface ReviewRun {
  agentId: string;
  host?: string;
  sessionId: string | null;
  /**
   * The verdict entry's timestamp — the comparison column that makes
   * latest-wins expressible. NOT in the plan's column list, and it has to be:
   * "latest-timestamp-wins" needs a timestamp to compare, exactly as
   * `messages.timestamp` backs the row store's dedup.
   */
  timestamp: string;
  /**
   * The count on the report's closing `Verdict: N findings` line (v29), 0 for
   * a clean one; null when the report has no such line — `verdict-missing`,
   * which is still a review (ruling E3). A row's null count IS the marker.
   */
  findingsCount: number | null;
  /**
   * Whether the review ran code: its own transcript holds a Bash call that
   * executes code (`bashExecutes`), or — for a transcript with no tool calls
   * at all — the report says so in words or shows an execution section (v16).
   */
  empirical: boolean;
  /** The verdict line, capped at `PIPELINE_QUOTE_MAX_BYTES`. */
  verdictQuote: string;
  /**
   * Which text the verdict was read from (v16). A `handback` row is the
   * delivered report; a `text` row is an assistant entry that ends a turn.
   * Which of an agent's reports the row keeps: `reviewRunFromTranscript`.
   */
  source: ReviewRunSource;
  /**
   * `PIPELINE_MARKERS_VERSION` at the time the row was extracted — the same
   * stamp `PipelineEvent` carries, and on this table for the same reason. The
   * reviewer rules move on both sides at once (v4 changed who counts as a
   * reviewer for the launch AND for the verdict), so a version readable on only
   * one of the two tables can answer only half the question a reader asks.
   */
  markersVersion: number;
  /**
   * The agent that launched this one when that was itself a subagent (v22):
   * the `parentAgentId` of the transcript's `agent-<id>.meta.json`. A forked
   * `/code-review` launches its finders from its own transcript, where no
   * `review-launch` is minted, so this is what ties their verdicts to the run.
   * Null for an agent the main loop launched.
   */
  parentAgentId?: string | null;
  /**
   * The agent is a FORK (`isFork` in its `agent-<id>.meta.json`, fix round 1):
   * it inherits its launcher's conversation, a reviewer's brief or the
   * session's first message included, so its verdict is not an independent
   * review. The ledger folds a forked ORPHAN into nothing. Null or absent:
   * not known yet (no meta file), which a later read fills.
   */
  isFork?: boolean | null;
}

/**
 * Bytes of context kept BEFORE the match when a command is too long to quote
 * whole. Enough to show the pipe stage or `&&` the merge hangs off, small
 * enough that the verb and its arguments always fit in the remaining budget.
 */
const PIPELINE_QUOTE_LEAD_BYTES = 64;

/**
 * Above this, a string is not a marker-bearing turn and is not worth scanning:
 * an assistant `content` can be megabytes of pasted file that no regex should
 * walk. Oversized content is not DROPPED — the first 64 KB is scanned, because a
 * dropped 70 KB command containing a real `gh pr merge` is a missing merge, and
 * a marker that is not in the first 64 KB of a turn is not the turn's point.
 *
 * Imported rather than redeclared: `parse.ts` defends its own hot-path scans
 * with the same number for the same reason.
 */
const MAX_MARKER_TEXT_LEN = MAX_NOTIFICATION_LEN;

/**
 * Agent types that are reviewers BY NAME. opencode records a subagent by its
 * agent file's stem, and skills `opencode/agents/` gives its two reviewer
 * agents these same names, so one set serves both providers (v35).
 *
 * Since v35 (ruling D6, #262) a launch after `CLAUDE_REVIEWER_TYPE_CUTOFF` is
 * a review only by one of these types or the verify template's opener. Before
 * it, no launch had a reviewer type, and the frozen v34 shape rules
 * (`legacyReviewLaunchPrompt`) still decide: the closed allowlist alone was
 * the first ledger's largest hole (seven merges, claude-usage #51–#57, scored
 * zero verdicts).
 */
const REVIEWER_AGENT_TYPES: ReadonlySet<string> = new Set([
  "code-reviewer",
  "opus-finder",
]);

/**
 * The first launch with a reviewer type in the corpus (ruling N4 revised):
 * `code-reviewer`, session efb4704d (muninn, macpro). Measured 2026-10-20 over
 * both hosts' transcripts and the mini's `pipeline_event`; the mini's first is
 * 4 h later (ac2c23a6). A Claude launch strictly before it keeps the v34
 * classifier; from it on, D6 applies. Moving it needs a markers bump or a
 * stated `--force --rebuild`.
 */
export const CLAUDE_REVIEWER_TYPE_CUTOFF = "2026-07-30T13:20:17.623Z";

/**
 * Ruling D8: an opencode `general` launch whose brief opens with a real
 * `Review target:` line (`hasRealTargetLine`) counts as a review when it
 * started strictly before this instant, the planned merge of markers v35;
 * from it on, only a reviewer type or the template opener counts. Moving it
 * needs a markers bump or a stated `--force --rebuild`.
 */
export const OPENCODE_GENERAL_REVIEW_CUTOFF = "2026-10-20T06:00:00.000Z";

const CLAUDE_REVIEWER_TYPE_CUTOFF_MS = Date.parse(CLAUDE_REVIEWER_TYPE_CUTOFF);
const OPENCODE_GENERAL_REVIEW_CUTOFF_MS = Date.parse(OPENCODE_GENERAL_REVIEW_CUTOFF);

// --- The frozen v34 classifier (Claude launches before the cut-off) --------
//
// Everything from here to `legacyReviewLaunchPrompt` is the v34 shape rules
// verbatim, kept for history only (ruling N4 revised): 30 of 30 sampled July
// rows that D6 alone un-credits are real reviews. Do not widen or patch them;
// a launch after `CLAUDE_REVIEWER_TYPE_CUTOFF` never reads them.

/**
 * How much of a launch prompt the shape rules read. A brief states its role in
 * its opening sentence; reading further only adds the diff, the context and the
 * checklist, which is where the words that look like a role but are not
 * ("apply the review's findings", "the reviewer said…") live.
 */
const REVIEW_PROMPT_HEAD = 300;

/** `code review`, `code-review`, `code reviewer` — the token that names one. */
const CODE_REVIEW = String.raw`code[-\s]?review(?:er|ers)?`;

/**
 * Words that make the opening a TASK rather than a ROLE.
 *
 * The four-leading-word allowance below is what lets `Adversarial verifier for
 * one code-review candidate …` name its role, and it is also what let `Explain
 * how the code review skill works`, `Draft a code-review checklist` and `Rename
 * the code-reviewer agent file` name a job ABOUT reviews and be counted as one.
 * The distinction is grammatical and cheap: a role is named with adjectives and
 * nouns, a task opens with an imperative VERB or an interrogative.
 *
 * Measured both ways before it was added (2026-08-07): it rejects 7 of a
 * 29-brief hand-built near-miss set and costs 0 of the 1,698 corpus dispatches
 * the rule matched — including the 13 that need the full four-word run, which
 * are `Adversarial verifier for one …` and `Verifier for a …` and carry no verb.
 */
const NOT_A_ROLE_WORD =
  String.raw`how|what|why|whether|when|about|explain\w*|describ\w*|summar\w*|` +
  String.raw`document\w*|writ\w*|draft\w*|read|updat\w*|renam\w*|find\w*|` +
  String.raw`search\w*|count\w*|compar\w*|tell\w*|show\w*|list\w*|check\w*|` +
  String.raw`creat\w*|add\w*|fix\w*|appl\w*|implement\w*|land\w*|ship\w*`;

/**
 * The brief OPENS by naming the role: up to four leading words (an adjective
 * run — "Adversarial", "Empirical", "Recall-mode", "You are a bug-finding"),
 * then the token. `Adversarial code review, single angle: …` and `Code-review
 * verifier. Worktree: …` are both this shape. None of those words may be one
 * that turns the opening into a task — see `NOT_A_ROLE_WORD`.
 */
const REVIEW_ROLE_OPEN_RE = new RegExp(
  String.raw`^[\s>*_#-]{0,8}(?:(?:you(?:'re|\s+are)|acting\s+as)\s+(?:the\s+|an?\s+|one\s+)?)?` +
    // `(?![\w-])` and not `\b`: `\b` sits inside "Read-only code review", which
    // is a real reviewer's opening and was rejected by an earlier draft of this.
    String.raw`(?:(?!(?:${NOT_A_ROLE_WORD})(?![\w-]))[A-Za-z][\w-]*[ \t]+){0,4}` +
    `(?:${CODE_REVIEW})\\b`,
  "i",
);

/** ...or states it mid-sentence: "You are one finder angle in a code review of …". */
const REVIEW_ROLE_SENTENCE_RE = new RegExp(
  String.raw`\byou(?:'re|\s+are)\b[^\n.]{0,90}?\b(?:${CODE_REVIEW})\b`,
  "i",
);

/**
 * The code artifact a review is OF. Required by the two "review …" shapes below,
 * and it is what keeps the plan reviewers out: `/plan-review-loop` dispatches
 * ("You are an independent, skeptical reviewer … before anyone executes") review
 * a PLAN DOCUMENT, not a diff, and a plan review does not satisfy the review
 * floor. 99 of them are inside the audit window alone.
 *
 * `commit` and `branch` carry 56 of the corpus's matches between them ("Review
 * this commit for code quality issues", "Review this branch for efficiency
 * issues: `dashboard-helpers-bundle`") and are kept for that — but only where
 * they name the CODE. A commit's history, log or messages and a branch's naming
 * convention are documents about the work, not the work, and they were the two
 * shapes a hand-built near-miss set caught the imperative rule on.
 */
const REVIEW_CODE_OBJECT =
  String.raw`\bdiff\b|\bpull\s+request\b|\bPRs?\s*#?\d|` +
  String.raw`\bbranch(?:es)?\b(?![ \t]+(?:nam(?:e|es|ing)|convention))|` +
  String.raw`\bcommits?\b(?![ \t]+(?:history|log|messages?))|` +
  String.raw`\bworktree\b|\bgh\s+pr\b|github\.com/[\w.-]+/[\w.-]+/pull/\d`;

/** An imperative opening: `Review PR #56 …`, `Review the diff at /tmp/x.diff …`. */
const REVIEW_IMPERATIVE_RE = new RegExp(
  String.raw`^[\s>*_#-]{0,8}(?:please\s+)?(?:code[-\s]?)?review(?:ing)?\b[^\n]{0,80}?(?:${REVIEW_CODE_OBJECT})`,
  "i",
);

/** ...and its second person: `You are reviewing the diff for PR #73 …`. */
const REVIEW_SECOND_PERSON_RE = new RegExp(
  String.raw`\byou(?:'re|\s+are)\s+review(?:ing)?\b[^\n]{0,60}?(?:${REVIEW_CODE_OBJECT})`,
  "i",
);

/**
 * An IMPLEMENTER brief that names the review it is acting on — "You are applying
 * code-review fixes to an open PR …". Four of them are inside the audit window,
 * and every one would otherwise have counted as a review of the PR it was
 * about to change.
 *
 * Read on the brief's FIRST SENTENCE only (see `briefSubject`), because that is
 * where a brief says what it IS. As an unconditional veto over the whole 300-
 * character head it rejected real reviewers for the instruction every finder
 * brief carries: "Adversarial code review, single angle: correctness. Do NOT
 * apply code-review fixes yourself — report only." matched `apply … code-review`
 * in its second sentence and scored 0 reviews for a fan-out that ran.
 */
const NOT_A_REVIEW_RE =
  /\b(?:appl(?:y|ying|ies)|address(?:ing)?|implement(?:ing)?|fix(?:es|ing)?|land|ship(?:ping)?|incorporat\w*|respond(?:ing)?\s+to)\b[^.\n]{0,60}?code[-\s]?review/i;

/**
 * A brief whose TASK is to act on findings: "apply findings F1 and F2",
 * "Fix round 1: implement the findings and push", "You are the code reviewer's
 * fixer: fix the three findings" (v29 fix round 1, V3).
 *
 * Read on the brief's OPENING only (`briefOpening`, its first two sentences),
 * and only where a clause STARTS with the verb (imperative mood), or where
 * "you are" names the fixer or implementer. A verb after a subject describes what
 * a round did ("The round was meant to fix F2", "The author is implementing
 * findings"), and a verb after a negation is a prohibition ("don't fix
 * findings", "Do NOT apply the findings"): both are a reviewer's brief, and
 * neither starts its clause with the verb, so no negation guard is needed
 * (v29 fix round 2, C1/C2).
 */
const FINDINGS_ACT = String.raw`(?:appl(?:y|ying)|implement(?:ing)?|fix(?:ing)?|address(?:ing)?)[ \t]+(?:[\w-]+[ \t]+){0,3}?(?:findings?|F\d+)\b`;
const ACTS_ON_FINDINGS_CLAUSE_RE = new RegExp(
  String.raw`^[\s>*_#\-]*(?:(?:please|now|then|and|so)[ \t]+)*${FINDINGS_ACT}`,
  "i",
);
const FIXER_ROLE_RE = /\byou(?:'re|’re|\s+are)\s+(?:the|an?|one)\s+(?:[\w'’-]+\s+){0,3}?(?:fixer|implementer)\b/i;

function actsOnFindings(head: string): boolean {
  return briefOpening(head).some(
    (sentence) =>
      FIXER_ROLE_RE.test(sentence) ||
      sentence.split(/[:;]|\s[—–-]\s/).some((clause) => ACTS_ON_FINDINGS_CLAUSE_RE.test(clause)),
  );
}

/**
 * WITH A LEADING `Review target:` BLOCK ONLY (v29 fix round 1, V3): the target
 * line names the code, so the opener may name the role without the `code
 * review` token. Without the block these stay out: `/plan-review-loop` opens
 * "You are an independent, skeptical reviewer" and reviews a plan.
 *
 * A role noun after "you are" / "du er" and up to four adjectives: "You are a
 * fresh reviewer.", "You are an independent reviewer of this diff.", "Du er en
 * fersk verifiseringsreviewer". The noun is the complement of "you are": an
 * adjective run needs a determiner before it and holds no article, preposition
 * or participle, so "You are working alongside a reviewer" is not the role
 * (v29 fix round 2, C3). A possessive ("the code reviewer's fixer") is not
 * the role either.
 */
const NOT_A_ROLE_ADJECTIVE =
  String.raw`${NOT_A_ROLE_WORD}|the|an?|one|en|ei|et|alongside|with|beside|next|to|for|of|and|or|\w+ing`;
const TARGETED_ROLE_NOUN_RE = new RegExp(
  String.raw`^[\s>*_#-]{0,8}(?:you(?:'re|\s+are)|du\s+er)\s+(?:(?:the|an?|one|en|ei|et)\s+` +
    String.raw`(?:(?!(?:${NOT_A_ROLE_ADJECTIVE})(?![\p{L}\w-]))[\p{L}][\p{L}\w-]*,?[ \t]+){0,4})?` +
    String.raw`[\p{L}-]*(?:reviewer|verifier|verifiserer|kontrollør)(?![\p{L}\w'’-])`,
  "iu",
);

/**
 * ...or a brief whose FIRST LINE opens with a review named by one to four
 * adjectives, or a verify pass: "Read-only review with an EMPIRICAL angle",
 * "Read-only EMPIRICAL review:". A later line is context, not the opening:
 * "Make these edits.\nThe verify pass found …" is an implementer's brief (v29
 * fix round 2, C3). A plan, spec or design review is not one.
 */
const PASS_ADJECTIVE = String.raw`(?!(?:${NOT_A_ROLE_WORD}|plan\w*|spec\w*|design\w*|doc\w*)(?![\w-]))[A-Za-z][\w-]*[ \t]+`;
const TARGETED_PASS_OPEN_RE = new RegExp(
  String.raw`^[ \t>*_#-]{0,8}(?:(?:${PASS_ADJECTIVE}){1,4}review|(?:${PASS_ADJECTIVE}){0,4}verif(?:y|ication)[ \t]+pass)(?![\w-])`,
  "i",
);

/** ...or a review imperative whose object is the declared PR: "Review this PR for correctness bugs". */
const TARGETED_IMPERATIVE_RE =
  /^[\s>*_#-]{0,8}(?:please\s+)?(?:code[-\s]?)?review\b[^\n]{0,40}?\b(?:this|the)\s+(?:PR|pull\s+request|diff|change|commit)\b/i;

/**
 * The brief's opening sentence — up to the first sentence terminator followed by
 * whitespace, or the first line break, whichever comes first.
 *
 * Deliberately crude. `Code-review verifier. Worktree: /tmp/wt.` cuts at the
 * first period and that is the whole point: the SUBJECT of a brief is stated
 * before anything else, and everything after it is instructions — which is
 * exactly where an anti-review clause ("do NOT apply the fixes", "report only")
 * legitimately lives.
 */
function briefSubject(head: string): string {
  const stop = head.search(/[.!?](?:\s|$)|\n/);
  return stop < 0 ? head : head.slice(0, stop + 1);
}

/** The brief's first two sentences (`briefSubject` twice): where it states its task. */
function briefOpening(head: string): string[] {
  const first = briefSubject(head);
  return [first, briefSubject(head.slice(first.length).replace(/^\s+/, ""))];
}

// --- The declared review target (markers v22, round-12 R12-4) ---------------

/**
 * `Review target: <ref>`, the line skills `037117a` puts FIRST in every review
 * and verify brief: `<ref>` a PR URL, one line per PR, or `<owner>/<repo>@<branch>`
 * before a PR exists. `<owner>/<repo>#<n>` is accepted as a PR too.
 *
 * Read ONLY in the brief's leading block (fix round 1): the first non-empty
 * lines, consecutive target lines with blank lines between them allowed.
 * Emphasis around the label does not hide it; a `>` quote mark, a bullet, a
 * code fence or any other line before it does. A fix-round brief that pastes
 * the verify template it will dispatch ("After you push, I dispatch this
 * verify brief:\n\nReview target: …") is an implementer brief, not a review.
 */
const TARGET_URL_RE = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+?)\/pull\/(\d{1,6})(?![\w])/;
const TARGET_SLUG_RE = /^([A-Za-z0-9][\w-]*\/[\w.-]+?)#(\d{1,6})(?![\w])/;
const TARGET_BRANCH_RE = /^([A-Za-z0-9][\w-]*\/[\w.-]+?)@([\w./-]*[\w-])/;

// `REVIEW_TARGET_LINE_RE` and `leadingTargetBlock` live in the ledger since
// v24, which reads a verify brief's opening for the `verify-unstated` flag.

/** One PR a `Review target:` line or a `/code-review` argument names. */
export interface ReviewTargetPr {
  pr: number;
  /** `owner/repo`, or null for a bare number (`/code-review high 237`). */
  repo: string | null;
  /**
   * `repo` is only the word before a bare `#N` in `/code-review` arguments
   * (`review muninn #632`), which MAY name the repo: the ledger uses it when it
   * resolves and reads no repo otherwise (`the diff for #632`).
   */
  hint?: boolean;
}

/** What a brief's target lines declare: the PRs, in line order, and the branches. */
export interface ReviewTargets {
  prs: ReviewTargetPr[];
  branches: string[];
}

/** One target ref — a URL, a slug or a branch — with wrapping punctuation off. */
function parseTargetRef(raw: string): ReviewTargetPr | { branch: string } | null {
  const ref = raw.replace(/^[`<("'*_]+/, "");
  const url = TARGET_URL_RE.exec(ref);
  if (url) return { pr: Number(url[2]), repo: url[1]! };
  const slug = TARGET_SLUG_RE.exec(ref);
  if (slug && !FILE_NAME_TAIL_RE.test(slug[1]!)) return { pr: Number(slug[2]), repo: slug[1]! };
  const branch = TARGET_BRANCH_RE.exec(ref);
  return branch ? { branch: `${branch[1]}@${branch[2]}` } : null;
}

/**
 * The `Review target:` lines of a brief's leading block (`leadingTargetBlock`),
 * or null when it has none. A line counts
 * only when its ref parses — a PR URL, `owner/repo#N` or `owner/repo@branch` —
 * so the template's own `Review target: <PR URL>`, pasted into a brief that
 * asks for it, names no ref (the extractor then stores a declaration of nothing,
 * v37). One entry per (repo, PR), at most
 * `LAUNCH_REFS_MAX`.
 */
export function reviewTargetLines(text: string): ReviewTargets | null {
  let out: ReviewTargets | null = null;
  const seen = new Set<string>();
  for (const raw of leadingTargetBlock(text).refs) {
    const t = parseTargetRef(raw);
    if (!t) continue;
    out ??= { prs: [], branches: [] };
    if ("branch" in t) {
      if (!out.branches.includes(t.branch)) out.branches.push(t.branch);
      continue;
    }
    const key = `${t.repo!.toLowerCase()}#${t.pr}`;
    if (seen.has(key) || out.prs.length >= LAUNCH_REFS_MAX) continue;
    seen.add(key);
    out.prs.push(t);
  }
  return out;
}

/**
 * The leading block's `Review target:` lines whose ref does not parse (v26):
 * what `reviewTargetLines` skips. Each is a `review-target-malformed` event.
 */
export function malformedTargetLines(text: string): string[] {
  const { refs, lines } = leadingTargetBlock(text);
  return lines.filter((_, k) => !parseTargetRef(refs[k]!));
}

/**
 * The repo token a DECLARED target is stored under (v22): `=` before the
 * `owner/repo`, `=` alone for a bare number or for a declaration naming no PR,
 * `=owner/repo@branch` for a branch, and `=~word` for a `/code-review`
 * argument's hint word (`ReviewTargetPr.hint`). `TARGET_DECLARES_NOTHING` (`=!`,
 * v37) is written directly, for a `/code-review` block naming no PR. Nothing `launchPrRefs` stores
 * starts with `=`, so the ledger tells a declared ref from a guessed one by the
 * column alone (`parseLaunchRepoToken`).
 */
export function declaredRepoToken(repo: string | null, hint = false): string {
  return repo !== null && hint ? `=~${repo}` : `=${repo ?? ""}`;
}

/** The brief from its first line after the leading `Review target:` block. */
function afterTargetLines(prompt: string): string {
  return leadingTargetBlock(prompt).rest;
}

/**
 * The v34 answer to "is this launch prompt a CODE-REVIEW brief?", frozen
 * (v35): read only for a Claude launch before `CLAUDE_REVIEWER_TYPE_CUTOFF`
 * (`isReviewLaunch`). Applied on both sides of the ledger: to the parent's
 * `Agent` block (`review-launch`) and to the first line of the subagent's own
 * transcript (`review_run`), so the two halves cannot disagree.
 *
 * MEASURED 2026-08-07 over the whole local corpus (6,009 `Agent`/`Task`
 * dispatches; 5,787 of them to a non-reviewer agent type):
 *
 * - IN-WINDOW (2026-07-30 →), exhaustively hand-classified: 272 non-canonical
 *   dispatches — 25 code-review fan-outs (all 25 matched, recall 100%), 99
 *   plan-review-loop dispatches (0 matched), 148 others: scouts, auditors, a
 *   Gmail search, and the four "applying code-review fixes" implementer briefs
 *   (0 matched). Zero false positives on 247 non-review dispatches.
 * - WHOLE CORPUS: 1,736 of the 5,787 match (1,699 of 5,667 on the v5 re-sweep,
 *   which walked main transcripts only — see `PIPELINE_CORPUS_MEASURED`). An
 *   80-dispatch systematic sample of
 *   those was hand-classified: 80 real code reviews, 0 false positives (Wilson
 *   95% lower bound ≈ 95.5% precision). Recall against the historical wordings
 *   is deliberately partial — "Verifier. Worktree: …", "Quality review (REUSE +
 *   EFFICIENCY)" and "Skeptical line-by-line bug review" carry no code-review
 *   token and no reviewed object in their opening, and are LEFT OUT rather than
 *   bought with a rule that also takes the plan reviewers.
 * - As a cross-check the shape also matches 188 of the 222 briefs sent to the
 *   two named reviewer types, which the type gate takes anyway.
 */
export function legacyReviewLaunchPrompt(prompt: string): boolean {
  // The brief OPENS with its role, read after any leading `Review target:`
  // block. The target line alone no longer makes a review (v29, #254): it
  // drives association, and the round-14 audit found it on two implementer
  // briefs. The verify template runs before the veto: its own subject,
  // "verify of fix round N", is where the implementer veto's `fix …
  // code-review` would otherwise read.
  // The E4 openers (`Fresh verifier`) are not read here (ruling N7): they
  // widen `silenceFlags`' verify launches only, never review credit.
  const brief = afterTargetLines(prompt.slice(0, MAX_MARKER_TEXT_LEN));
  if (LEGACY_VERIFY_TEMPLATE_OPEN_RE.test(brief)) return true;
  const head = brief.slice(0, REVIEW_PROMPT_HEAD);
  if (NOT_A_REVIEW_RE.test(briefSubject(head)) || actsOnFindings(head)) return false;
  const targeted = leadingTargetBlock(prompt.slice(0, MAX_MARKER_TEXT_LEN)).refs.length > 0;
  return (
    REVIEW_ROLE_OPEN_RE.test(head) ||
    REVIEW_ROLE_SENTENCE_RE.test(head) ||
    REVIEW_IMPERATIVE_RE.test(head) ||
    REVIEW_SECOND_PERSON_RE.test(head) ||
    (targeted &&
      (TARGETED_ROLE_NOUN_RE.test(head) || TARGETED_PASS_OPEN_RE.test(head) || TARGETED_IMPERATIVE_RE.test(head)))
  );
}

// --- The v35 classifier (rulings D6, D8) ------------------------------------

/**
 * Does this launch prompt open with the verify-brief template
 * (`VERIFY_TEMPLATE_OPEN_RE`), read after any leading `Review target:` block?
 * The only shape that makes a review under D6. The E4 openers (`Fresh
 * verifier`) are not read here (ruling N7): they widen `silenceFlags`' verify
 * launches only, never review credit.
 */
export function isReviewLaunchPrompt(prompt: string): boolean {
  return VERIFY_TEMPLATE_OPEN_RE.test(afterTargetLines(prompt.slice(0, MAX_MARKER_TEXT_LEN)));
}

/** A `Review target:` line's text after the label. */
const TARGET_LINE_REST_RE = /^[ \t]*[*_]*Review[ \t]+target[*_]*:[*_]*[ \t]*(.*)$/i;
/** `<repo> #N`: a repo name and a PR number, the fourth D8 ref form. */
const TARGET_REPO_HASH_RE = /^[`*_]*([A-Za-z0-9][\w.-]*)[`*_]*[ \t]+#\d{1,6}(?![\w])/;
/**
 * Words that stand before a `#N` without naming a repo (fix round 1 batch 4):
 * `PR #285`, `Issue #12`, `the #3`, `uncommitted #1`. Measured 2026-10-20: no
 * real `Review target:` line uses the `<repo> #N` form at all (65 opencode
 * `task` parts, 3,491 laptop transcripts, the mini's review-launch quotes);
 * the one hit was the Norwegian `av #3497`. A word with no letter is no repo
 * either.
 */
const TARGET_NON_REPO_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "the", "this", "that", "these", "those", "its", "my", "our", "your", "their",
  "pr", "prs", "pull", "mr", "issue", "issues", "ticket", "task", "jira", "item", "no", "nr", "number",
  "branch", "commit", "uncommitted", "repo", "repository", "head", "base",
  "fix", "round", "batch", "slice", "phase", "step", "plan", "pass", "finding", "findings", "comment",
  "review", "verify", "target", "see", "and", "or", "of", "in", "on", "at", "to", "for", "from", "with",
  "none", "tbd", "todo", "av", "og", "i", "fra", "til", "med", "sak",
]);

/**
 * Ruling D8's test: the brief's leading block holds a `Review target:` line
 * naming a real target — a PR URL, `owner/repo#N`, `<repo> #N` or
 * `owner/repo@branch` (`parseTargetRef`, plus the `<repo> #N` form, whose
 * word must not be a `TARGET_NON_REPO_WORDS` word). `none`, an empty line and
 * a template placeholder (`<PR URL>`) name none.
 */
export function hasRealTargetLine(prompt: string): boolean {
  return leadingTargetBlock(prompt.slice(0, MAX_MARKER_TEXT_LEN)).lines.some((line) => {
    const rest = (TARGET_LINE_REST_RE.exec(line)?.[1] ?? "").trim();
    if (parseTargetRef(rest.split(/\s/)[0] ?? "") !== null) return true;
    // Emphasis and a sentence period are not the word (fix round 2): the
    // capture keeps `__PR__`'s closing `__`, `_the_`'s `_` and `PR.`'s `.`.
    const word = TARGET_REPO_HASH_RE.exec(rest)?.[1]?.replace(/[._*]+$/, "");
    return !!word && /[A-Za-z]/.test(word) && !TARGET_NON_REPO_WORDS.has(word.toLowerCase());
  });
}

/** Agent types that implement and never review (v29, ruling E4): `PLAN_IMPLEMENTER_AGENT_TYPES`. */
const IMPLEMENTER_AGENT_TYPES: ReadonlySet<string> = new Set(PLAN_IMPLEMENTER_AGENT_TYPES);

/** When and where a launch ran, which decides which classifier reads it (v35). */
export interface ReviewLaunchWhen {
  /** The launch's ISO start; unknown or unparseable reads as after both cut-offs. */
  at?: string | null;
  /** An opencode `task` part (`ParseContext.opencode`). */
  opencode?: boolean;
}

/**
 * Is a launch of `type` with this brief a REVIEW launch? An implementer type
 * never, whatever its brief says (v29, ruling E4); a reviewer type always.
 * Otherwise, by `when`:
 *
 * - a Claude launch before `CLAUDE_REVIEWER_TYPE_CUTOFF`: the frozen v34
 *   shape rules (`legacyReviewLaunchPrompt`, ruling N4 revised);
 * - any later launch: the verify template's opener only (D6);
 * - an opencode `general` launch before `OPENCODE_GENERAL_REVIEW_CUTOFF`:
 *   also a real `Review target:` line (D8).
 */
export function isReviewLaunch(type: string, prompt: string, when: ReviewLaunchWhen = {}): boolean {
  if (IMPLEMENTER_AGENT_TYPES.has(type)) return false;
  if (REVIEWER_AGENT_TYPES.has(type)) return true;
  // NaN compares false both ways: an unknown start takes the v35 rules.
  const ms = when.at ? Date.parse(when.at) : Number.NaN;
  if (!when.opencode && ms < CLAUDE_REVIEWER_TYPE_CUTOFF_MS) return legacyReviewLaunchPrompt(prompt);
  if (isReviewLaunchPrompt(prompt)) return true;
  return !!when.opencode && type === "general" && ms < OPENCODE_GENERAL_REVIEW_CUTOFF_MS && hasRealTargetLine(prompt);
}

/**
 * Was the subagent whose transcript this is launched as a REVIEWER? Answered
 * by `isReviewLaunch` over its agent type (`SubagentMeta.agentType`, from its
 * meta file) and the transcript's own FIRST LINE, which is the launch prompt
 * verbatim and carries its timestamp, so the run side and the launch side
 * agree (v35, #262): an implementer handed a verify brief is no reviewer here
 * either. They agree on the classifier except across a cut-off: the head is
 * stamped after the parent's `Agent` entry (laptop, ±3 days of
 * `CLAUDE_REVIEWER_TYPE_CUTOFF`: p50 60 ms, 3 of 145 gaps over 20 s), so a
 * launch inside that gap before a cut-off reads the older rules here and the
 * newer ones there. Measured 2026-10-20: no launch straddles the Claude
 * cut-off (the last one before it, mini 13:19:57.048Z, has its first
 * subagent message at 13:20:01.337Z). 6,240 of the 6,311 subagent transcripts in the corpus open with a
 * `user` entry whose `content` is a plain string; the 63 that do not are the
 * CLI's own internal agents (`prompt_suggestion`, `compact`,
 * `fork-context-ref`), which are never reviewers.
 *
 * WHY THE FILE HEAD and not per-read state: the scanner resumes a subagent
 * transcript at its stored offset, so a flag learned from the first line of an
 * INCREMENT would be lost on every read after the first. The head is free — the
 * scanner already has the whole file in memory before it decides where to start.
 */
export function isReviewerLaunchEntry(entry: unknown, agentType: string | null = null): boolean {
  const obj = entry as any;
  if (obj?.type !== "user" || obj?.message?.role !== "user") return false;
  const content = obj.message.content;
  return (
    typeof content === "string" &&
    isReviewLaunch(agentType ?? "", content, { at: typeof obj.timestamp === "string" ? obj.timestamp : null })
  );
}

/**
 * ...from the RAW first line, which is what BOTH sinks read — the scanner, which
 * has bytes rather than entries, and the backfill, which has parsed entries and
 * deliberately does not use them here: a parse loop skips unparseable lines, so
 * `entries[0]` on a file with a truncated head is the second entry and the two
 * sinks would disagree about who is a reviewer.
 *
 * The line is parsed WHOLE. It was cut at 256 KB before the same fix, and a cut
 * JSON object does not parse at all — a silently dropped reviewer, on 9% of
 * headroom (largest real first line: 239,790 bytes).
 */
export function isReviewerTranscriptHead(firstLine: string, agentType: string | null = null): boolean {
  try {
    return isReviewerLaunchEntry(JSON.parse(firstLine), agentType);
  } catch {
    return false;
  }
}

// --- The phrase shapes -----------------------------------------------------

/**
 * The words a gate LABEL may be made of. An ALLOWLIST, and that is the whole
 * rule: "a short label" is not a shape, it is every label anyone writes.
 *
 * The first draft of `GATE_LABEL` admitted any one or two words of at most 12
 * letters before a colon, which is `Note:`, `Example:`, `TODO:`, `Wrong:`,
 * `Rule:`, `Fixture:`, `Skill text:` — 18 proven shapes across all six gate
 * kinds, every one of them the way a session INTRODUCES A PASTE of the rule.
 * That is the self-certification direction: a ledger whose gate events can be
 * minted by quoting the gate is not a record of anything.
 *
 * The list is the vocabulary the mandated statements themselves use (`Gate:`,
 * `Merge gate:`, `Floor:`, `Campaign gate:`, `Closing gate:`, `Pipeline:`,
 * `Status:`) plus `review`, which is in it because one gate's NAME labels
 * another's statement: `- **Review floor:** review skipped: docs-only` is the
 * exemption's own worked example in `global/CLAUDE.md`, and with the label an
 * allowlist that line needs `review` to be in it. (`Review gate:` becomes
 * mintable with it. The local corpus has 0 lines of that shape, so this is a
 * boundary decision rather than a measured gain.) Its boundary is deliberate and
 * documented in `docs/ingest.md`: a compliant session that invents a label
 * outside this vocabulary mints nothing, which is the fail-to-NULL direction,
 * and the fix is a word in this list rather than a widening of the shape.
 */
const GATE_LABEL_WORD = String.raw`gate|floor|check|merge|pipeline|campaign|closing|status|review`;

/** One or two allowlisted words — the label's whole vocabulary, spelled once. */
const GATE_LABEL_WORDS =
  String.raw`(?:${GATE_LABEL_WORD})(?:[ \t]+(?:${GATE_LABEL_WORD}))?`;

/**
 * A short LABEL that INTRODUCES the phrase — `Gate:`, `Merge gate:`,
 * `**Floor:**`. One or two words, EVERY one of them a `GATE_LABEL_WORD`, and
 * then a colon: a label rather than a running sentence that happens to end in
 * one ("the paragraph reads as follows: review skipped: …" is prose about the
 * rule, and its "as follows" would qualify on word count alone — what keeps it
 * out is the allowlist, and behind that, that this may only appear where
 * `LINE_OPEN` already allows a gate to start).
 *
 * EVERY WORD, not "at least one". The first cut of the allowlist let any short
 * word stand BESIDE an allowlisted one, which hands the whole self-certification
 * hole straight back: a paste-intro label only has to park a gate word next to
 * its own, and `Example merge:`, `Wrong gate:`, `Quoted gate:` and `Fixture
 * check:` all minted through it. The two-word form is kept because the mandated
 * vocabulary uses it (`Merge gate:`, `Campaign gate:`, `Gate check:`, `Status
 * check:`, `Review floor:`) — and it costs the corpus nothing: 0 of the local
 * tree's gate events are lost by it.
 *
 * ...AND THE BARE WORD IN `LINE_OPEN` MAY NOT STAND IN FRONT OF IT, which is the
 * same hole through the other slot: `Example merge:` matched with `Example` in
 * the optional short-word position and `merge:` as the whole label. The two are
 * alternatives now — a line opens with a LABEL or with one bare adjective, never
 * with both.
 *
 * Added in markers v7 for the R6-3 miss: the mandated statement is routinely the
 * LAST clause of a landing summary, introduced by a label — `… own branch,
 * squash-merged. Gate: review skipped: docs-only; CI paused — review is the only
 * gate.` (claude-usage #119, session ca087aa2, checked in as `pr119.jsonl`).
 * With only the line- and sentence-opening anchors that compliant session minted
 * NO triviality event, and the round-6 audit raised a false silentUnreviewed
 * alarm on it.
 */
const GATE_LABEL =
  String.raw`(?:[*_]{0,3}${GATE_LABEL_WORDS}[*_]{0,3}[ \t]{0,2}:[*_]{0,3}[ \t]+)`;

/**
 * How a mandated gate line may OPEN, in markdown.
 *
 * Not `^phrase:` — that has 0% recall (see `PIPELINE_CORPUS_MEASURED`). Real
 * statements are written as markdown, and all of these are current:
 *
 *   - **Review floor:** reviewed by the code-reviewer agent …
 *   **Review floor**: PASSED — empirical pass executed …
 *   - **Split check: 3 PRs this session / ~2h** — continuing because …
 *   2. Campaign gate PR 2/6: reviewed by three opus-finders …
 *   **Merge gate:** review floor satisfied (4 rounds …)
 *   Post-land split check: 1 PR landed, ~1¼ hours in — no handoff needed.
 *   Left untouched: … . Split check closed at 3 PRs — campaign done.
 *   - **PR #119 landed** …, squash-merged. Gate: review skipped: docs-only; …
 *
 * So, in order: optional indent, optional bullet/NUMBERED-list/heading marker,
 * an optional short bolded LABEL (`**Merge gate:**`), then EITHER a `GATE_LABEL`
 * or a single short bare word (`Post-land`) but never both, and an optional
 * emphasis run — and then the phrase must OPEN what is left. The second
 * alternative lets the phrase open a SENTENCE rather than a line, because a
 * compliant statement is routinely the second clause of a landing summary;
 * `GATE_LABEL` rides on both, because the last clause of that summary is as
 * often labelled as bare.
 *
 * The numbered-list opener is not optional politeness: the CLOSING gate is BY
 * SPEC a numbered enumeration, so without `\d{1,3}[.)]` the one gate that always
 * appears as a list scored zero.
 *
 * NO BLOCKQUOTE MARKER (v7). `>` used to be allowed beside the bullet, and a
 * blockquote is markdown's own syntax for "these are someone else's words" — the
 * same class as the backtick and the quotation mark the other two v7 guards
 * refuse. It came out when the label made `> Gate: review skipped: docs-only`
 * newly mintable; the bare `> review skipped: docs-only` had been minting since
 * v1. It costs NOTHING: of the 117 gate events in the local corpus (all six
 * kinds, swept 2026-08-13) not one opens with a `>`.
 *
 * That anchor is the whole precision story for prose kinds; without it the
 * phrase matches every paragraph that merely discusses the rule. Note what the
 * label does NOT admit: a quotation. `GATE_LABEL` ends in whitespace and only an
 * emphasis run may follow it, so `Gate: "review skipped: docs-only" is what a
 * compliant session writes` — the shape of every paste of the rule text — is
 * still not a session stating it. See `PHRASE_TAIL` for the other half of that.
 *
 * THE BOLDED-LABEL BRANCH IS ALLOWLISTED TOO (`[*_]{1,3}…[*_]{1,3}:?`). It took
 * any 24 characters between two emphasis runs, so `**Note:** review skipped:
 * docs-only` minted where the bare `Note:` no longer did — the same paste-intro
 * hole one asterisk pair away, and a documented gap rather than a fixed one
 * until it was measured: applying `GATE_LABEL_WORDS` to it keeps the real corpus
 * statements it carries (`**Merge gate:** review floor satisfied …`) and costs
 * the local tree 0 events.
 *
 * The single short BARE word after it (`Post-land split check: …`) is NOT
 * allowlisted, and the reason first given for that — "it carries no colon, so it
 * cannot introduce a quotation of the phrase" — IS FALSE, stated here rather
 * than quietly fixed. A paste intro does not need a quotation mark: `Example
 * closing gate: three PRs landed…`, `Note closing gate: …` and `e.g. split
 * check: …` all mint at this branch today, because the adjective slot takes any
 * short word and the phrase's own colon is the `PHRASE_TAIL`. What the branch
 * really rests on is the corpus: swept 2026-09-05 over every `message_text`
 * row, the `(Example|Note|e\.g\.)`-shaped intro occurs in front of a gate
 * phrase **0 times**, so the hole is open and unused. Closing it means
 * allowlisting the adjective, which costs the real `Post-land`/`Pre-merge`
 * statements — a separate decision, deliberately not taken here.
 *
 * ...AND AN EMPHASIS RUN MAY LEAD THAT WORD ONLY IF THE WORD IS ITSELF A
 * `GATE_LABEL_WORD` (v11). What that admits is `**Campaign closing gate:**` —
 * not a mandated line, but the shape sessions reach for when they write a
 * campaign's closing gate as a heading (the mandate itself is `closing gate
 * (campaign session): PR N/M — …`, which needs none of this and is pinned
 * separately). It matched nothing at v10: the bolded-LABEL branch above wants at
 * most two words before its colon and this has three, while the bare-adjective
 * branch cannot start on a `*`.
 *
 * THE SURFACE IS THE WHOLE CROSS PRODUCT, not the two examples. The leg is
 * `[*_]{1,3}(?:GATE_LABEL_WORD)[ \t]+` and it rides EVERY phrase ALTERNATIVE, so
 * it opens nine words — `gate`, `floor`, `check`, `merge`, `pipeline`,
 * `campaign`, `closing`, `status`, `review` — in front of each of EIGHT phrase
 * alternatives, which is not the same as each of the seven markers:
 * `TRIVIALITY_PHRASE` is `review skipped` OR `triviality (line)?`, two shapes
 * behind one entry in `PROSE_GATE_MARKERS`. So the surface is **72** shapes,
 * `**pipeline verify pass (fix round 2):`, `**status split check:` and
 * `**campaign triviality line:` as much as `**Campaign closing gate:`. The
 * first count of it said 63 because `scripts/measure-markers.ts` re-typed the
 * phrase list by hand and typed one phrase per marker; it now DERIVES both
 * vocabularies from the exported marker regexes, so a phrase alternative cannot
 * go unpriced. `--cross-product` prices all 72 against the corpus: **1 shape
 * occurs at all**, `**campaign closing gate`, on 3 lines, and all three are the
 * intended `**Campaign closing gate…` targets. The corpus cost of the other 71
 * is 0 — which is the argument for the leg, and is not the same claim as "the
 * leg admits two shapes". v21's `class-check` and `rebuild-check` make it 90
 * shapes; re-priced 2026-10-02 over 80,917 rows, still 1 occurs.
 *
 * The allowlist is still what keeps it narrow, and it is ONE word deep on
 * purpose: `GATE_LABEL_WORD`, not `GATE_LABEL_WORDS`. An emphasis run in front
 * of an ARBITRARY short word is the paste-intro hole one asterisk pair away and
 * mints `**Example closing gate:`; a two-word allowlist would mint `**Campaign
 * merge closing gate:`, a heading with a word of free text inside it. Both are
 * pinned as negatives.
 */
const LINE_OPEN =
  String.raw`(?:^[ \t]{0,8}(?:[-*+][ \t]+|\d{1,3}[.)][ \t]+|#{1,6}[ \t]+)?[ \t]{0,4}` +
  String.raw`(?:[*_]{1,3}${GATE_LABEL_WORDS}[ \t]{0,2}:?[*_]{1,3}:?[ \t]+)?` +
  String.raw`(?:${GATE_LABEL}|[*_]{1,3}(?:${GATE_LABEL_WORD})[ \t]+|[A-Za-z][A-Za-z-]{0,11}[ \t]+)?` +
  String.raw`|[.;!?][ \t]+${GATE_LABEL}?)` +
  String.raw`(?:[*_]{1,3})?`;

/**
 * ...and how it may END. Three alternatives, each a real corpus shape:
 *
 * 1. up to 40 characters of status word or restatement, then a COLON.
 *    `- **Split check: 3 PRs / ~2h**` puts it straight after the phrase;
 *    `**Review floor**: PASSED` puts an emphasis run in between; `campaign gate
 *    PR 3/6:` puts the PR coordinates in between.
 * 2. the same budget, then an EM DASH — `- **Review floor** — nothing but me
 *    has looked at this diff.`
 * 3. a single balanced PARENTHETICAL and then a colon (v11) — `**Closing gate
 *    (jira-chat-first, all landed PRs + review mechanism):**`. Its own budget is
 *    80 characters, and it is a separate alternative rather than a wider budget
 *    on 1 because the two things being bounded are different: alternative 1's 40
 *    characters bound FREE TEXT, which is what tells a statement from a sentence
 *    that runs on, while a parenthetical is already delimited by its brackets —
 *    the mandated closing line scopes itself in one (`closing gate (campaign
 *    session): …`). Measured 2026-09-05 over every `message_text` row, the
 *    corpus's `closing gate (…):` parentheticals that overrun the free-text
 *    budget hold 50, 50, 47 and 73 characters between the brackets (52, 52, 49
 *    and 75 counting the brackets themselves) — the ruler is the content, and
 *    two of the three prose targets this PR adds are the 50s.
 *
 *    THE `()` EXCLUSION BOUNDS THIS ALTERNATIVE ONLY, and does not make the
 *    tail non-nesting: `closing gate (a) and (b): x` mints, at v10 and at v11
 *    alike, because ALTERNATIVE 1 has no bracket exclusion and its colon is 13
 *    characters away. What alternative 3's `(`/`)` buys is that a parenthetical
 *    which OVERRUNS the 40-character budget — the only traffic that reaches
 *    here — cannot get to a colon by crossing a second bracket pair. Nesting
 *    under 40 characters is admitted exactly as it was before v11.
 *
 *    The quote exclusions are alternative 1's, for alternative 1's reason.
 * 4. an IMMEDIATE verdict word: `Review floor satisfied — …`, `**Review floor
 *    not satisfied.**`, `Split check closed at 3 PRs — …`, and (v16) `review
 *    floor met on netgate-monitoring #8 by …`.
 *
 * Alternative 4 is deliberately immediate (emphasis and spaces only, no 40-char
 * budget): "the review floor gets satisfied by the code-reviewer agent" is a
 * sentence ABOUT the rule, and the intervening words are what tell them apart.
 * The 40-character budget on 1 and 2 is what separates a statement from a
 * sentence that merely begins with the phrase and runs on.
 *
 * NO QUOTATION MARK MAY BE SPENT OUT OF THAT BUDGET (v7). A phrase whose colon
 * or em dash is only reached by crossing a `"`, `'` or backtick is a phrase
 * being QUOTED, not stated: `… or one stated triviality line ("review skipped:
 * docs-only")` — the exact sentence in claude-skills' `global/CLAUDE.md`, and
 * the single most-pasted string in this corpus — reached its colon that way and
 * minted a triviality event for any session that pasted the rule it is a record
 * of. Real statements put their colon or dash straight after the phrase or after
 * a status word, never on the far side of a quotation.
 */
const PHRASE_TAIL =
  String.raw`[*_]{0,3}(?:[^\n:"'\`]{0,40}?:|[^\n:"'\`]{0,40}?[—–]` +
  // The whitespace allowances are load-bearing, not padding: the prefix above is
  // an EMPHASIS run only, and both target lines put a space between the phrase
  // and the `(`. Spelled without them this alternative matched neither.
  // No whitespace allowance between `)` and `:`: swept 2026-09-05, one corpus
  // line in 318,767 rows puts any there and it is a `kind='paths'` row — a
  // pasted bash command whose punctuation the text normalizer stripped, which
  // no prose marker is ever read from. 0 in assistant prose.
  String.raw`|[ \t]{0,3}\([^()\n:"'\`]{0,80}\):` +
  String.raw`|[ \t]{0,3}(?:not[ \t]+)?(?:satisfied|closed|skipped)\b` +
  // `review floor met on netgate-monitoring #8 by …` (v16) — the REVIEW
  // FLOOR's verdict word only (the lookbehind), and only in the shapes a
  // statement takes: `met` then `on`/`by`, a dash, a colon or a full stop. It
  // sat in the shared verdict-word list at first and minted "Split check met."
  // and "Campaign gate met on PR 2/3." (fix round 1); "The review floor met
  // resistance." and "Review floor met?" are not statements either. `not met`
  // mints, like v13's pinned `not satisfied`. Spelled INSIDE the shared tail
  // so every marker keeps one suffix (`scripts/measure-markers.ts` derives the
  // phrases by stripping it).
  String.raw`|(?<=floor[*_]{0,3})[ \t]{1,3}(?:not[ \t]+)?met(?:[ \t]+(?:on|by)\b|[*_]{0,3}[ \t]*[—–:]|[*_]{0,3}\.(?!\w)))`;

/** A gate phrase, anchored the tolerant way. Case-insensitive by construction. */
function gateRe(phrase: string): RegExp {
  return new RegExp(LINE_OPEN + "(?:" + phrase + ")" + PHRASE_TAIL, "i");
}

/**
 * The same phrase, unanchored — for finding it as a CLAUSE inside a line that
 * has ALREADY matched as the gate it rides on (see `CAMPAIGN_INLINE_CLAUSES` and
 * `REVIEW_FLOOR_INLINE_CLAUSES`; it is never run on an arbitrary line).
 *
 * The opener excludes quotation marks for the same reason `PHRASE_TAIL` does
 * (v7): a review-floor line that QUOTES the exemption — `- **Review floor:** …
 * or one stated triviality line ("review skipped: docs-only")`, which is the
 * rule text verbatim — otherwise minted a triviality row off the `"` in front of
 * the phrase. Between the two guards, the pasted rule mints nothing while
 * `**Review floor: one-line triviality statement** — #413 …`, a real corpus
 * statement, still does.
 *
 * THE CHARACTER CLASS IS ONE CHARACTER DEEP, which is not the question: `the
 * rule says " review skipped: docs-only"` puts a SPACE inside the quotation and
 * walks straight past it. `quoteOpenBefore` below is the actual guard and the
 * class stays as a cheap pre-filter.
 */
function clauseRe(phrase: string): RegExp {
  // Curly double quotes are in the exclusion class beside the straight ones:
  // the class is what refuses a quote DIRECTLY before the phrase (the char at
  // the match index is the prefix itself, so `quoteOpenBefore` — which counts
  // only what comes BEFORE the index — never sees it), and `“verify pass …”`
  // walked in through exactly that gap while `"verify pass …"` could not.
  return new RegExp(String.raw`(?:^|[^\w-"'\`“”])(?:` + phrase + ")" + PHRASE_TAIL, "i");
}

/**
 * A clause that OPENS a clause: the phrase straight after a `;`, a dash or a
 * sentence end, past emphasis and spaces (v17). The v17 clauses use it rather
 * than `clauseRe`, whose opener is any non-word character: the corpus replay
 * of the first cut minted a split check off "Review skipped: plan page only.
 * No merge this session, so no split check. Docs: …" — a line saying there was
 * none. The mandated joins are `;` and ` — `; a sentence end keeps the corpus
 * shape `…empirical.** split check: 1 PR / ~1h`.
 */
function joinedClauseRe(phrase: string): RegExp {
  return new RegExp(String.raw`[;.!?—–][*_]{0,3}[ \t]*[*_]{0,3}(?:` + phrase + ")" + PHRASE_TAIL, "i");
}

/**
 * Is a `"` or `'` still OPEN at offset `at` of `line`? The other half of the
 * clause guard — the same question `PHRASE_TAIL` asks on the far side of the
 * phrase, asked over the whole prefix rather than one character of it.
 *
 * A `'` between two word characters is an APOSTROPHE, not a quote: "the
 * ledger's own review skipped: docs-only" is a statement, and counting the
 * possessive would refuse it — the fail-to-NULL direction, and the exact failure
 * (a missing triviality row reading as a silently unreviewed merge) this whole
 * round exists to fix. Backticks are not counted here at all: they are handled
 * across LINES by `insideCode`, since a code span routinely opens on an earlier
 * one, and this guard only ever sees a single line.
 *
 * ...AND `\w'\w` IS NOT THE WHOLE OF ENGLISH. Two more shapes lost real
 * statements to it: the PLURAL POSSESSIVE, whose apostrophe is word-final
 * (`- **Review floor:** both sessions' review skipped: docs-only.`), and the
 * ELISION, whose apostrophe leads (`since the '90s, review skipped:
 * docs-only.`). Both now read as apostrophes — but only WHILE NO QUOTE IS OPEN,
 * which is what keeps the widening from eating a real closing quote: inside an
 * open `'…'` a `'` after a word is that quotation ending, and `the rule says
 * 'review skipped: docs-only'` must still guard. The in-word case needs no such
 * condition, since a quotation never opens or closes in the middle of a word.
 */
function quoteOpenBefore(line: string, at: number): boolean {
  let dq = 0;
  let sq = 0;
  // Curly DOUBLE quotes are directional, so they count as a depth rather than a
  // parity: `the rule says “verify pass (fix round N): X findings” —` walked
  // straight past the straight-quote counters and minted a verify clause off a
  // line QUOTING the rule. Curly singles are deliberately not counted — `’` is
  // the apostrophe in `don’t`, and the straight-apostrophe rules below do not
  // transfer.
  let cq = 0;
  for (let i = 0; i < at; i++) {
    const c = line[i]!;
    if (c === "“") {
      cq++;
      continue;
    }
    if (c === "”") {
      if (cq > 0) cq--;
      continue;
    }
    if (c === '"') {
      dq++;
      continue;
    }
    if (c !== "'") continue;
    const prev = line[i - 1] ?? "";
    const next = line[i + 1] ?? "";
    const inWord = WORD_CHAR_RE.test(prev) && WORD_CHAR_RE.test(next);
    // `sessions' ` and `'90s`, read as English only while no quotation is open.
    const englishHere =
      sq % 2 === 0 && ((WORD_CHAR_RE.test(prev) && !next.trim()) || /[0-9]/.test(next));
    if (!inWord && !englishHere) sq++;
  }
  return dq % 2 === 1 || sq % 2 === 1 || cq > 0;
}

/** A letter or digit — the two neighbours that make a `'` a possessive. */
const WORD_CHAR_RE = /[A-Za-z0-9]/;

const SPLIT_CHECK_PHRASE = String.raw`split\s+check`;

/**
 * A SPLIT CHECK THAT STATES NONE (v32, #265 fix round 1 batch 3). The tail
 * minted `split check skipped`, `split check not satisfied` and `split check:
 * n/a`, and a campaign line's clause minted `— no split check needed: …`. A
 * hit is refused when it sits in a double quotation, a negator sits in the three
 * words before the phrase, a refusal word in its tail, or the value opens
 * with one; or when the check's own segment (to the next `;` or sentence
 * end) holds a
 * template outside a code span or quotation. The deny hook ports this rule and both read
 * `test/fixtures/split-check-cases.json`.
 */
const SPLIT_PHRASE_RE = /split\s+check/i;
/**
 * `_` separates words and sits inside them, so a word opens on another
 * character and runs to its own end. `not` + 200 `_` took seconds when a word
 * could be any slice of the run (3.3 s on a quiet core). Still quadratic on
 * `not ` + `no_-` repeated + `/`, where every `-` both opens a negator and sits
 * inside a word: 0.7 s at 60 KB.
 */
export const SPLIT_NEG_BEFORE_RE =
  /(?:^|[^A-Za-z0-9_'])(?:no|not|never|without|nor|skip(?:s|ped|ping)?|ingen|ikke|uten|[A-Za-z]+n't)(?:[ \t*_]+[A-Za-z0-9'-][A-Za-z0-9_'-]*(?![A-Za-z0-9_'-])){0,2}[ \t*_]*$/i;
const SPLIT_NEG_WORD =
  String.raw`n\/?a|none|skip(?:s|ped|ping)?|not[ \t]+(?:satisfied|closed|met|needed|applicable|required|done` +
  String.raw`|run|performed|stated|due|necessary)|pending|tbd|deferred|to[ \t]+follow` +
  String.raw`|no(?=[ \t]*(?:$|[.;,:—–()]))`;
const SPLIT_NEG_TAIL_RE = new RegExp(String.raw`(?:^|[^A-Za-z0-9_/])(?:` + SPLIT_NEG_WORD + String.raw`)(?![A-Za-z0-9_/])`, "i");
const SPLIT_NEG_VALUE_RE = new RegExp(String.raw`^[*_ \t]*(?:` + SPLIT_NEG_WORD + String.raw`)(?![A-Za-z0-9_/])`, "i");
const SPLIT_TEMPLATE_RE = /\bN[ \t]+PRs?\b|~[ \t]*[Xx][ \t]*h\b|<[a-z][a-z ,.'-]{0,60}>|#[XN]\b|\bN\/M\b/g;
/** The check's segment ends at a `;` or a sentence end: a later sentence may quote `~<hours>h`. */
const SPLIT_SEGMENT_END_RE = /;|[.!?](?=\s|$)/g;

function splitRefused(line: string, hit: RegExpExecArray, insideCode: (at: number) => boolean): boolean {
  const p = SPLIT_PHRASE_RE.exec(hit[0])!;
  const at = hit.index + p.index;
  const end = hit.index + hit[0].length;
  if (doubleQuoteOpenBefore(line, at, insideCode)) return true;
  const before = line.slice(0, at);
  const cut = Math.max(...[";", ".", "!", "?", "—", "–", ":", ",", "("].map((c) => before.lastIndexOf(c)));
  if (SPLIT_NEG_BEFORE_RE.test(before.slice(cut + 1))) return true;
  if (SPLIT_NEG_TAIL_RE.test(line.slice(at + p[0].length, end)) || SPLIT_NEG_VALUE_RE.test(line.slice(end))) {
    return true;
  }
  SPLIT_SEGMENT_END_RE.lastIndex = at;
  const stop = SPLIT_SEGMENT_END_RE.exec(line)?.index ?? line.length;
  const segment = line.slice(0, stop);
  SPLIT_TEMPLATE_RE.lastIndex = at;
  for (let t = SPLIT_TEMPLATE_RE.exec(segment); t; t = SPLIT_TEMPLATE_RE.exec(segment)) {
    if (!insideCode(t.index) && !quoteOpenBefore(line, t.index)) return true;
  }
  return false;
}

/**
 * A straight or curly DOUBLE quotation open at `at`: the pasted rule quotes the
 * whole line that way. Single quotes are not asked, since a possessive after a
 * code span (`` `main`'s ``) reads as one to `quoteOpenBefore`. A quote inside
 * a code span is not counted (`` fixed the `"` escape ``): `insideCode(0)` says
 * whether the line opens inside one, and each backtick toggles it.
 */
function doubleQuoteOpenBefore(line: string, at: number, insideCode: (at: number) => boolean): boolean {
  let dq = 0;
  let cq = 0;
  let code = insideCode(0);
  for (let i = 0; i < at; i++) {
    const c = line[i];
    if (c === "`") code = !code;
    else if (code) continue;
    else if (c === '"') dq++;
    else if (c === "“") cq++;
    else if (c === "”" && cq > 0) cq--;
  }
  return dq % 2 === 1 || cq > 0;
}

/** The first `gate-split-check` match `splitRefused` accepts, like `verifyHit`. */
const SPLIT_GLOBAL = new Map<RegExp, RegExp>();
function splitHit(re: RegExp, line: string, insideCode: (at: number) => boolean): RegExpExecArray | null {
  let g = SPLIT_GLOBAL.get(re);
  if (!g) SPLIT_GLOBAL.set(re, (g = new RegExp(re.source, re.flags.replace("g", "") + "g")));
  g.lastIndex = 0;
  for (let hit = g.exec(line); hit; hit = g.exec(line)) {
    if (!splitRefused(line, hit, insideCode)) return hit;
    g.lastIndex = hit.index + 1;
  }
  return null;
}
const TRIVIALITY_PHRASE = String.raw`review\s+skipped|triviality(?:\s+line)?`;

/**
 * The fix-round verify line is anchored to the MANDATE'S OWN TOKENS — the
 * phrase is `verify pass` FOLLOWED BY `(fix round` or `skipped`, never the two
 * words alone. Two drafts taught why. The bare `verify\s+pass` minted `Verify
 * password: hunter2` (a secret in the quote column), `verify passes:`, `To
 * verify pass/fail:`, five "verify pass running…" ANNOUNCEMENTS (a verify
 * starting, not its result — one verify, two rows), and narrative prose about
 * a verify ("The verify pass earned its keep — …"). The second draft chased
 * those with a word boundary and a `running` lookahead, and its verify round
 * found the boundary's `\w` had silently revoked `__underscore__` emphasis for
 * this kind alone, while the lookahead was literal-fitted to the four observed
 * strings ("Verify pass rerunning…", "still running —", "kicked off —" all
 * minted as verdicts). The tokens are one rule that refuses ALL of those
 * classes at once, because none of them states a round number or the
 * exemption — the two things the mandated line cannot omit.
 *
 * The cost is deliberate fail-to-NULL: loose result forms ("Verify pass:
 * PASSED", "verify pass ran clean — 0 findings") and the pre-mandate combined
 * plural ("Both verify passes in. Each found new defects…") do not mint — and
 * neither does a comma- or period-punctuated skip AS A STANDALONE LINE
 * ("Verify pass skipped, pure revert.", bare "Verify pass skipped.") or a
 * parenthesized reason ("Verify pass skipped (pure revert)."): moving
 * `skipped` INTO the phrase took `PHRASE_TAIL`'s verdict-word alternative
 * with it, so the tail is the mandated colon (or an em dash — which is also
 * why the comma skip DOES mint inside an em-dash-joined campaign line, where
 * the next clause separator sits inside the tail's budget). The mandate's
 * wording is exact and machine-parsed by design; a session that wants the row
 * states the line.
 *
 * WHAT MAY SIT BETWEEN THE BRACKET AND `fix round` (v11): the round's TARGET,
 * and nothing else. Real statements scope the round — `verify pass (#481 fix
 * round 5): …`, `**verify pass (PR #16, fix round 2)**: …`, `verify pass
 * (muninn #470 fix round 1): …` — because a session landing two PRs states two
 * of these lines and the bare form cannot tell them apart. `\(fix\s+round\b`
 * refused every one of them: 18 of the 243 corpus lines this kind mints at v11
 * (7.4% of them) were lost to that bracket alone, all 18 read by eye and all 18
 * genuine (swept 2026-09-05, 0 false positives). Ruler: `message_text` rows
 * 1–318,700 through `pipelineEventsFromEntry`, 225 at v10 and 243 here.
 *
 * A FREE-TEXT BUDGET WAS THE WRONG SHAPE FOR IT and is not what shipped. The
 * first spelling of this widening allowed 40 quote-free, bracket-free
 * characters, which is a sentence: `verify pass (skipped fix round 2): x`,
 * `verify pass (which I did not run, fix round 3): x`, `verify pass (there was
 * no fix round here): n/a` and nine more NEGATIONS and NARRATIVES all minted an
 * atomic compliance fact saying the opposite of what they said. That is
 * fail-OPEN on the one kind the ledger reads as a fact rather than as evidence,
 * so the group is a GRAMMAR instead of a budget.
 *
 * A STOPLIST WAS THE WRONG SHAPE FOR IT EITHER, and is not what shipped after
 * fix round 2. The second spelling kept a bare-word alternative behind an
 * enumerated `VERIFY_ROUND_STOPWORD` lookahead, on the claim that the list WAS
 * the state space of the word slot. It was a sample: 46 single alphabetic
 * tokens off the list — `omitted`, `dropped`, `waived`, `declined`, `failed`,
 * `missing`, `unrun`, `untested`, `nope`, `TODO`, `nil`, `fake`, `mock`,
 * `Fixture`, `forgot` and thirty-one more — minted the compliance fact, and two
 * off-list tokens joined by a comma carried a whole clause through it (`verify
 * pass (rerun, later fix round 3)`). An enumeration of English cannot be the
 * state space of a slot English can fill.
 *
 * SO EVERY TARGET CARRIES A NUMBER, and THAT is the enumeration:
 *
 *   `VERIFY_ROUND_TARGET` — `(?:<repo>[ \t]{0,2})?#\d{1,6}`. An issue or PR
 *   number (`#481`, `PR #16`, `PR#16`), optionally qualified by a repo
 *   coordinate (`muninn #470`, `claude-usage #193`, `acme/meadow-api #12`).
 *   `VERIFY_ROUND_SCOPE` — one or two of those, optionally comma-joined and
 *   optionally comma-terminated (`PR #16, fix round 2` is the corpus shape),
 *   then whitespace, then `fix round`.
 *
 * THE STATE SPACE IS NOW A PROPERTY, NOT A LIST: a target must contain `#`
 * followed by a digit, so no alphabetic token can pass UNLESS it is immediately
 * followed by `#` and a digit — that is the closure, and it is a property no
 * rewording escapes rather than an enumeration that goes stale. The repo
 * qualifier `[A-Za-z][\w./-]{0,30}` is not a second free-text slot, because
 * whatever it admits still has to be followed by `#\d`; its 31-character bound
 * is a boundary decision, pinned in the tests, not a guard.
 *
 * THE RESIDUAL IS DECLARED, NOT CLOSED, and an earlier draft of this comment
 * overstated the closure as "NO alphabetic token can pass however it is
 * spelled". A negation word used AS A REPO NAME beside an issue number still
 * reaches `fix round`: `verify pass (not #1 fix round 2): x`, `(never #1 …)`,
 * `(deferred #193 …)`, `(pending #193 …)`, `(see #193 …)`, `(TODO #1 …)`,
 * `(mock #1 …)`, `(fake #1 …)` all mint, and so does every one of the 46
 * measured stoplist escapes with ` #1` appended. What the grammar bought is a
 * NARROWER surface than the stoplist's, not an empty one: the writer has to
 * fabricate an `#N` that reads as a repo coordinate, which no natural negation
 * ("skipped", "there was no fix round here") does on its own. Swept 2026-09-05
 * over `message_text` rows 1–318,700: of the 243 lines this kind mints, the
 * qualifier slot is occupied at all in **4**, all of them `PR` — so the residual
 * is open and unused, the same shape as the bare-adjective hole below. Pinned as
 * MINTING in `VERIFY_RESIDUAL_ADMITTED` so a later change that closes or widens
 * the residual is visible rather than silent. Closing it means constraining the
 * repo slot itself — an enumeration of English again, in the slot the digit
 * requirement was supposed to make property-shaped — and is deliberately not
 * taken here.
 *
 * THE PRICE IS A DELIBERATE −3 ON RECALL, measured rather than assumed. Three
 * corpus lines scope their round with a bare repo name and nothing else —
 * `verify pass (huginn fix round 1)`, `(huginn fix round 2)`, `(muninn fix
 * round 1)` — and they are the entire cost: the pinned sweep (`message_text`
 * rows 1–318,700) reads `gate-verify` 225 at v10, 246 under the stoplist
 * spelling, and 243 here, with those three lines the only removals on any kind.
 * Buying them back means restoring an alphabetic alternative, which is the
 * fail-OPEN direction on the one kind the ledger reads as a fact. All three are
 * pinned as refusals in `VERIFY_BARE_REPO_REFUSED` so re-admitting them is a
 * decision rather than a regression. (Fix round 2 said "all three are pinned"
 * while pinning two: `(huginn fix round 1)` was missing and is there now.)
 *
 * The 22 other corpus `verify pass (` bracket contents — `(rework round 2)`,
 * `(opus-finder with the verify-brief template …)`, `(7 findings, all
 * prose-level)`, `(27 Aug)`, `(1feba65)` and the rest — carry no `fix round` at
 * all and are refused by the tokens rule above, exactly as at v10. RULER, because
 * "23" was quoted here for a round with none: every match of
 * `/\bverify\s+pass\s*\(([^)]*)\)/gi` over `message_text` rows 1–318,700, counted
 * once per occurrence, whose content carries no `fix round` — **22 distinct
 * contents in 27 occurrences**, of which 15 distinct in 16 occurrences sit in
 * `kind='assistant'` rows (the only rows the extractor reads). A regex paste of
 * this very grammar does not appear in the count and needs no hand exclusion: it
 * spells the space as `\s+`, so it never matches the ruler. So are the ~308 drops
 * the docstring above
 * is about: an announcement and a narrative name no round number, and no grammar
 * inside a bracket gives them one.
 *
 * ONE SHAPE IS STILL ADMITTED AND IS NOT THIS GROUP'S TO REFUSE: `Example
 * verify pass (#1 fix round 2): a paste` mints, because `#1` is a well-formed
 * target and the `Example` is `LINE_OPEN`'s bare-adjective branch — the
 * pre-existing paste-intro hole documented there, which mints `Example verify
 * pass (fix round 2): …` at v10 too. Swept 2026-09-05: **28** corpus lines put a
 * bare adjective in front of a whole-word `verify pass` (`The` ×23, `Final` ×2,
 * `Scoped`, `Third`, `Its`) and **0 of them mint** — the hole is open and
 * unused. An earlier draft of this comment claimed 0 lines have the SHAPE, which
 * was false; the true claim is weaker and reaches the same conclusion.
 */

/**
 * The round-scope grammar is `VERIFY_ROUND_SCOPE`, imported from the ledger
 * beside the rest of the verify grammar: `parseVerifyStatements` reads the same
 * source string, and a bracket this phrase mints and that parser cannot read is
 * a statement counted in `pipeline_event` and absent from every verify number
 * (fix round 1).
 */

const VERIFY_PASS_PHRASE =
  String.raw`verify\s+pass\s+(?:` +
  String.raw`\(${VERIFY_ROUND_SCOPE}${VERIFY_ROUND_PHRASE}(?:(?<=round)[ \t]*(?:\d{1,4})?)?${VERIFY_TERMINATED_BY_COUNT}${VERIFY_RUN}` +
  String.raw`|skipped\b${VERIFY_SKIP_TERMINATED}${VERIFY_NOT_PROMISED}${VERIFY_RUN})`;

/**
 * A PROMISE IS NOT A FACT (v12), and the rule that says so is the mandate's own
 * grammar rather than a list of ways to say "later".
 *
 * `verify pass (fix round 4): pending — dispatching now` states a round number
 * and a colon, so every v9/v11 guard passes it: those refuse NEGATIONS inside
 * the bracket, and this line negates nothing. It postpones, and the ledger reads
 * `gate-verify` as an atomic compliance FACT, so the four such rows the round-9
 * audit counted are claims their own transcripts do not make (mimir
 * `blogs/2026-09-10-shipping-pipeline-review-9.mdx`).
 *
 * THE FIRST SPELLING OF THIS FIX WAS A STOPLIST AND IT WAS BOTH FAIL-OPEN AND
 * BYPASSABLE — measured in fix round 1, not reasoned about. `still pending`,
 * `not yet run`, `TBD`, `venter på verifikatoren` and `— status pending:` all
 * minted; and with an em-dash tail (`verify pass (fix round 4) — pending — will
 * report back`, en dash too) `PHRASE_TAIL`'s `[^\n:"'` + "`" + r`]{0,40}?[—–]`
 * alternative simply backtracked past the promise word, so a lookahead placed
 * AFTER the tail never saw it. `docs/ingest.md` claimed "mints NOTHING on either
 * anchoring"; it was false on both counts.
 *
 * WHAT SHIPPED INSTEAD is fail-CLOSED and needs no vocabulary: the mandate puts
 * the COUNT first, so a PASS statement mints only when its value slot opens with
 * one (`VERIFY_COUNT_FIRST`). A promise has no count, whatever words it uses.
 * The lookahead is asked over a run that EXCLUDES the terminators, so it reads
 * the statement's OWN slot and cannot backtrack to a later colon — which is what
 * closes the em-dash bypass on this branch and on the skip branch alike.
 *
 * THE SKIP BRANCH keeps a stoplist, because a skip states a reason rather than a
 * tally and there is no count to require. It is asked the same terminator-bounded
 * way (`VERIFY_NOT_PROMISED`), so `verify pass skipped — pending — …` no longer
 * walks past it either.
 *
 * Both rules are spelled ONCE, in `pipeline-ledger.ts` beside
 * `parseVerifyStatements`, and imported here: the extractor decides what MINTS
 * and the parser decides what a stored quote SAYS, and two spellings would let a
 * row mint and then parse as nothing.
 */
/**
 * THE TWO FIX-LOOP DECISIONS (v21, round-12 R12-5): the class check at round 3
 * (`review-floor/SKILL.md`, `global/CLAUDE.md`) and the campaign's rebuild check
 * before a fix round (`fable-orchestrate/SKILL.md`). The phrase is only the
 * door: `gatesInLine` mints the kind when `parseFixLoopStatement` reads the line
 * as a statement of the decision — the round and `enumerating`/`deferring`, or
 * D, S and `patching`/`rebuilding`, the verb in the slot the mandate gives it
 * (fix round 2) — and the mandate's own placeholders refuse.
 * See there for what the phrase alone minted (fix round 1).
 */
const CLASS_CHECK_PHRASE = String.raw`class\s+check`;
const REBUILD_CHECK_PHRASE = String.raw`rebuild\s+check`;
/** The re-check line's phrase (v33); `parseRecheckStatement` is the gate. */
const RECHECK_PHRASE = String.raw`re-?check`;

/**
 * THE PROSE GATE MARKERS. Phrase source of truth: `PIPELINE_MARKERS_SOURCE`
 * (review floor / split check / campaign gate / closing gate / triviality), plus
 * the ceremony check from the same file's change-size tier.
 *
 * `triviality` and `ceremony-check` are separate kinds because they are separate
 * statements: "review skipped: docs-only" is a REVIEW decision (the floor's
 * stated exemption), while "ceremony check: 11 lines of behavior" is a
 * CHANGE-SIZE decision that says nothing about whether anything was reviewed.
 * Bundling them made all 8 real `triviality` rows ceremony checks and left the
 * real review-skipped statements — which sit mid-line inside review-floor lines
 * — recorded as review-floor rows only. Kinds are cheap while the table is
 * empty; splitting historical rows later is not.
 */
export const PROSE_GATE_MARKERS: ReadonlyArray<{
  kind: PipelineEventKind;
  re: RegExp;
}> = [
  { kind: "gate-review-floor", re: gateRe(String.raw`review\s+floor`) },
  { kind: "gate-split-check", re: gateRe(SPLIT_CHECK_PHRASE) },
  { kind: "gate-campaign", re: gateRe(String.raw`campaign\s+gate`) },
  { kind: "gate-closing", re: gateRe(String.raw`closing\s+gate`) },
  { kind: "triviality", re: gateRe(TRIVIALITY_PHRASE) },
  { kind: "ceremony-check", re: gateRe(String.raw`ceremony\s+check`) },
  // Fix-loop decisions, not gates: never associated with a merge (v21).
  { kind: "class-check", re: gateRe(CLASS_CHECK_PHRASE) },
  { kind: "rebuild-check", re: gateRe(REBUILD_CHECK_PHRASE) },
  { kind: "fix-recheck", re: gateRe(RECHECK_PHRASE) },
  // "verify pass (fix round 2): 3 findings" and "verify pass skipped: <why>"
  // consume `VERIFY_RUN` up to their terminator (v28 fix round 2), so
  // `PHRASE_TAIL` meets the colon at once (the `skipped` is part of the PHRASE here,
  // so the tail is the colon and the reason). The paste of the rule text is
  // refused by the same quote guards as every other kind.
  { kind: "gate-verify", re: gateRe(VERIFY_PASS_PHRASE) },
];

/**
 * The PR-per-session CLOSING gate's clauses, because that campaign form —
 * "closing gate (campaign session): PR N/M — <repo> #X — reviewed by
 * <mechanism> — verify pass (fix round 1): 0 findings — split check: …", the
 * DOMINANT campaign shape since 2026-08 per the mandate — joins its clauses
 * with em dashes as often as with semicolons. Measured before this list
 * existed: the em-dash form of a fully compliant closing gate recorded NEITHER
 * its split check NOR its verify, while the `;` form recorded both.
 *
 * These are the clauses re-scanned MID-LINE once a gate line has matched —
 * never on an arbitrary line, which is the precision the line anchor buys.
 * `LINE_OPEN`'s `[.;!?]` branch already reaches a clause after a `;` or a
 * sentence end; every list here exists for the em-dash and comma joins.
 */
const CLOSING_INLINE_CLAUSES: ReadonlyArray<{
  kind: PipelineEventKind;
  re: RegExp;
}> = [
  { kind: "gate-split-check", re: clauseRe(SPLIT_CHECK_PHRASE) },
  // The verify line rides a gate line too — "campaign gate PR 2/6: reviewed by
  // … — verify pass (fix round 1): 0 findings — split check: …".
  { kind: "gate-verify", re: clauseRe(VERIFY_PASS_PHRASE) },
];

/**
 * The mandated COMPRESSED campaign line states its gates on one line:
 *
 *   campaign gate PR 3/6: reviewed by <mechanism, incl. empirical>; split
 *   check: 3 PRs / ~4h — continuing because …; CI paused — review is the only
 *   gate
 *
 * Only the first clause opens the line, so the line-opening anchor sees one
 * gate and a fully compliant campaign scored a 100% split-check violation.
 *
 * ...and on the campaign's LAST merge the same line carries the enumerating
 * closing gate (v17; skills `b5d0d24`, where the merge command's `# gate:`
 * line became the statement): "campaign gate PR M/M: …; split check: …;
 * closing gate: PR 1/M — <repo> #X — reviewed by …; PR 2/M — …". Joined with
 * `;` the closing gate reached `LINE_OPEN`; joined with ` — ` it minted
 * nothing in either channel, so the closing gate is a clause here too.
 */
const CAMPAIGN_INLINE_CLAUSES: ReadonlyArray<{
  kind: PipelineEventKind;
  re: RegExp;
}> = [...CLOSING_INLINE_CLAUSES, { kind: "gate-closing", re: joinedClauseRe(String.raw`closing\s+gate`) }];

/**
 * The same trick for the review floor, whose stated exemption is written inside
 * it: `- **Review floor:** review skipped: docs-only — …`. Both facts are true
 * of that line and both are wanted. The verify clause rides here too — the
 * ad-hoc form is allowed to state its floor and its fix-round verify in one
 * line ("Review floor: code-reviewer (empirical) — verify pass (fix round 1):
 * 0 findings."), and only the `;`-joined spelling reached `LINE_OPEN`. So does
 * the split check (v17): the deny hook's ad-hoc shape is "Review floor:
 * <mechanism>" + "split check: …", and joined with ` — ` its split check
 * minted in neither channel.
 */
const REVIEW_FLOOR_INLINE_CLAUSES: ReadonlyArray<{
  kind: PipelineEventKind;
  re: RegExp;
}> = [
  { kind: "triviality", re: clauseRe(TRIVIALITY_PHRASE) },
  { kind: "gate-split-check", re: joinedClauseRe(SPLIT_CHECK_PHRASE) },
  { kind: "gate-verify", re: clauseRe(VERIFY_PASS_PHRASE) },
];

/**
 * ...and the triviality line, which the hook's ad-hoc shape lets stand in for
 * the review floor: "review skipped: <reason>" + "split check: …" (v17).
 */
const TRIVIALITY_INLINE_CLAUSES: ReadonlyArray<{
  kind: PipelineEventKind;
  re: RegExp;
}> = [{ kind: "gate-split-check", re: joinedClauseRe(SPLIT_CHECK_PHRASE) }];

/**
 * `ci-paused` is the ONE marker not anchored to the line opening, and the corpus
 * is why: the mandated form is a CLAUSE inside another gate line — "review
 * floor: reviewed by …; CI paused — review is the only gate".
 *
 * What it demands instead is the mandated clause's CONSEQUENCE, within 60
 * characters of the phrase: that something *is the only gate*, or what the merge
 * gate *is* instead. The word "review" alone used to satisfy it, and that is the
 * whole of this marker's precision problem: it took "…`make test`/`make
 * restart`, CI paused, and the 3-finder + mandatory-empirical review floor…" —
 * a sentence listing the repo's rules — as a session stating the gate.
 * Re-measured over the audit window after the change, reading each row's full
 * line: 18 rows with 15 real statements (83%) become 16 rows with 15 (94%). The
 * two that drop are that rules list and a plan narrating "the CI-paused merge
 * gate"; the one that survives and should not is a line QUOTING the mandated
 * clause while describing the briefs it is about to go into, which no shape rule
 * can tell from the clause itself. See `PRECISION_BEARING_GATE_KINDS` in the
 * ledger for why this marker is kept out of the population any precision BAR is
 * measured over regardless: it is a session fact, not a per-merge gate.
 *
 * Also matched inside Bash commands, because the same sentence is routinely
 * composed into a PR body through a heredoc — but only OUTSIDE heredoc bodies,
 * so writing the sentence into a docs page is not the session stating it.
 */
export const CI_PAUSED_RE =
  /\bCI(?:[ \t]+is)?[ \t]*[:—–-]?[ \t]*paused\b[^\n]{0,60}?\b(?:(?:is|are)[ \t]+the[ \t]+only[ \t]+gates?|only[ \t]+gates?\b|merge[ \t]+gate[ \t]+is)/i;

/** `PR 3/6` inside a campaign-gate line — the PR's index, not its number. */
const CAMPAIGN_PR_RE = /\bPR\s*(\d+)\s*\/\s*(\d+)\b/i;

/**
 * THE TYPED `/code-review`, in the CLI's two envelope shapes — the one marker
 * read out of a USER entry, and a deliberate exception to noise defense 1.
 *
 * It has to be an exception: the review floor names three mechanisms, and its
 * FIRST one is the built-in typed slash command, which is `disable-model-
 * invocation` and therefore only ever appears as something the user typed. It
 * runs inside the CLI, leaves no reviewer subagent transcript, and so writes no
 * `review_run` row — a ledger that reads only `review-launch` scores every one
 * of those merges "unreviewed".
 *
 * TWO SHAPES, both measured over the whole local corpus (43 invocations):
 *
 *   1. `<command-message>code-review</command-message>\n<command-name>/code-
 *      review</command-name>\n<command-args>…</command-args>` — 28 of 43, all
 *      of them 2026-07-24 or earlier.
 *   2. the bare typed line, content exactly `/code-review` or `/code-review
 *      medium` — 15 of 43, and the ONLY shape since 2026-07-29. The CLI stopped
 *      wrapping the command in the envelope, which is what took the derivation
 *      that keyed on the skill span (via `<command-name>`) to zero: 6 real
 *      sessions typed it bare and 5 of their merges scored unreviewed.
 *
 * The envelope shape is matched by CONTAINMENT (the CLI writes the tags, and
 * `<command-message>` precedes `<command-name>`, so an opening anchor scores 0);
 * the bare shape must OPEN the trimmed content, because "you type `/code-review`"
 * is a sentence in the injected CLAUDE.md text and in half the plan documents in
 * this corpus. The caller additionally requires a plain STRING content on a real
 * user turn, which is what every one of the 43 is and what no injected
 * attachment, tool-result or queue-operation entry is.
 */
export const REVIEW_TYPED_TAG_RE = /<command-name>\/?code-review<\/command-name>/;

/** ...and the bare shape. See `REVIEW_TYPED_TAG_RE`. */
export const REVIEW_TYPED_BARE_RE = /^\/code-review\b/;

/** The arguments of a typed `/code-review`, in either shape (v22). */
export function typedReviewArgs(typed: string): string {
  const env = /<command-args>([\s\S]*?)<\/command-args>/.exec(typed);
  if (env) return env[1]!;
  return REVIEW_TYPED_TAG_RE.test(typed) ? "" : typed.replace(REVIEW_TYPED_BARE_RE, "");
}

/** `/code-review`'s effort words. */
const CODE_REVIEW_LEVEL_RE = /^(?:low|medium|high|xhigh|max|ultra)$/i;
/** Its flags that take a value as the next word (`--max-findings 5`, `--effort high`). */
const CODE_REVIEW_VALUE_FLAG_RE = /^--(?:max-findings|effort)$/i;
/**
 * `PR 237`, `pr 237`, `pull request 237` with no `#`, and the word before it as
 * the repo hint. The `#` forms go through `launchPrRefs`.
 */
const CODE_REVIEW_PR_WORD_RE =
  /(?:^|[\s(\[`'"*_])(?:([A-Za-z][\w-]{0,60})[ \t]+)?(?:PR|pull[ \t]+request)[ \t]+(\d{1,6})\b(?=([^\n]{0,24}))/gi;
/**
 * The longest bare leading number read as a PR: 5 digits. The largest PR
 * number in the corpus is meadow-docker-compose's 7,553, so 5 digits leaves
 * an order of magnitude; a 6-digit word is as likely a commit-hash prefix or
 * an id as a PR.
 */
const CODE_REVIEW_BARE_NUMBER_RE = /^#?(\d{1,5})$/;

/**
 * Where a `/code-review` run's ARGUMENTS place it (v22; ruled FINAL
 * 2026-10-03) — the typed command's text after `/code-review`, or a
 * model-started `Skill` call's `args`:
 *
 * - `prs`: the arguments name a PR. Read in this order, the first form that
 *   names any wins: the leading `Review target:` lines; PR URLs and
 *   `owner/repo#N` anywhere, unless a target line parsed; bare `#N` and `PR N` anywhere (`medium PR #237`,
 *   `medium pr 237`, `low the diff for #632`, `medium review muninn #632`),
 *   each with the word before it as a repo HINT; a leading bare number of at
 *   most 5 digits after the level and the `--flags` (`/code-review high 237`).
 *   The run reviews those PRs, in any session within the cross-session reach.
 * - `none` (v37): a leading target block naming no PR. Stored as
 *   `TARGET_DECLARES_NOTHING`; the run credits no merge, and only `pipeline_event`
 *   holds it, so no ledger row or count shows it.
 * - `clock`: anything else — empty, a level and flags, a branch, instructions.
 *   It keeps origin/main's clock window to the session's next merge. Measured
 *   on both machines: of the 19 typed/model-run credits and 9
 *   reviewed→unreviewed flips a "free text names nothing → no merge" leg cost,
 *   every one but claude-usage #237's credit was a run that reviewed the
 *   merged PR. #237's (the `review-bench` branch runs) is the accepted
 *   residual.
 */
export type CodeReviewArgsTarget = { kind: "prs"; prs: ReviewTargetPr[] } | { kind: "clock" } | { kind: "none" };

/** The level words and `--flags` (with their values) that lead `/code-review`'s arguments. */
const CODE_REVIEW_ARGS_LEAD_RE =
  /^(?:\s*(?:(?:low|medium|high|xhigh|max|ultra)|--(?:max-findings|effort)\s+\S+|--\S+)(?=\s|$))*/i;

export function codeReviewArgsTarget(args: string): CodeReviewArgsTarget {
  // Target lines lead the arguments once the level and flags are off.
  const body = args.replace(CODE_REVIEW_ARGS_LEAD_RE, "");
  const lines = reviewTargetLines(body);
  if (lines?.prs.length) return { kind: "prs", prs: lines.prs };
  const refs = launchPrRefs(args);
  const strong: ReviewTargetPr[] = refs.filter((r) => r.form !== "bare").map((r) => ({ pr: r.pr, repo: r.repo }));
  // A block that parsed says what was reviewed, so nothing later overrides it. Only
  // one that parsed to nothing lets a strong ref stand, since `/code-review` takes
  // its PR as an argument (`Review target:\n<URL>`). The table in
  // test/round-17-targets-tag.test.ts enumerates these states.
  if (strong.length && !lines) return { kind: "prs", prs: strong };
  if (leadingTargetBlock(body).refs.length) return { kind: "none" };
  // The weak forms, in text order, one entry per number.
  const weak: [number, ReviewTargetPr][] = [];
  const hintOf = (word: string | null | undefined): string | null => {
    const w = word?.replace(/(?:^| )PR$/, "") || null;
    return w && !CODE_REVIEW_LEVEL_RE.test(w) ? w : null;
  };
  for (const r of refs) {
    const at = args.search(new RegExp(String.raw`#${r.pr}\b`));
    const repo = hintOf(r.repo);
    weak.push([at, { pr: r.pr, repo, ...(repo ? { hint: true } : {}) }]);
  }
  for (const m of args.matchAll(CODE_REVIEW_PR_WORD_RE)) {
    if (isOrdinalTail(Number(m[2]), m[3]!)) continue;
    const repo = hintOf(m[1]);
    weak.push([m.index, { pr: Number(m[2]), repo, ...(repo ? { hint: true } : {}) }]);
  }
  if (weak.length) {
    const seen = new Set<number>();
    const prs = weak
      .sort((x, y) => x[0] - y[0])
      .map(([, t]) => t)
      .filter((t) => !seen.has(t.pr) && !!seen.add(t.pr))
      .slice(0, LAUNCH_REFS_MAX);
    return { kind: "prs", prs };
  }
  const words = args.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    if (CODE_REVIEW_LEVEL_RE.test(w)) i++;
    else if (CODE_REVIEW_VALUE_FLAG_RE.test(w)) i += 2;
    else if (w.startsWith("--")) i++;
    else break;
  }
  const lead = i < words.length ? CODE_REVIEW_BARE_NUMBER_RE.exec(words[i]!) : null;
  return lead ? { kind: "prs", prs: [{ pr: Number(lead[1]), repo: null }] } : { kind: "clock" };
}

/**
 * THE MODEL-STARTED `/code-review` (`review-skill`), read off the `Skill`
 * tool_RESULT the CLI writes into a user entry. It joins the user-entry markers
 * (`merge-ok`, `review-typed`, the typed `campaign-skill`) under the same
 * non-meta, non-sidechain guard as the typed ones.
 *
 * FROM THE RESULT, because the result alone says the run STARTED and needs no
 * pairing: the tool_use only says it was asked for, and pairing the two would
 * need pending state that an incremental read boundary between them breaks
 * (the `merge-ok` problem `PipelineScanState` exists for).
 *
 * THE TEXT IS NOT ENOUGH ON ITS OWN: a Bash call whose output is exactly the
 * inline line, or opens with the forked one, has the same text. So the entry
 * must also carry the CLI's `toolUseResult.commandName === "code-review"`,
 * which every non-sidechain Skill result carries and no Bash result does (19
 * sidechain Skill results carry no `toolUseResult`, and the sidechain guard
 * drops them anyway; 95 of 95 mints carry it; inline
 * `{ success, commandName }`, forked `{ success, commandName, status,
 * background, agentId, result }`). `toolUseResult` is per ENTRY, not per
 * block, so an entry with more than one tool_result block mints nothing: it
 * cannot say which block the field describes. Measured, that costs nothing —
 * 0 of 241,561 user tool_result entries in the corpus hold more than one.
 *
 * TWO SHAPES, measured over the whole local corpus (95 successful results):
 *
 *   1. `Launching skill: code-review` — the whole content, 90 of 95, the
 *      inline era (2026-05 → 07).
 *   2. `Skill "code-review" launched (forked execution, running in the
 *      background).` then a blank line and `Running in the background as @…`
 *      — 5 of 95, all 2026-10-01 (the forked GA).
 *
 * A FAILURE CANNOT MATCH: every failed call (8 in the corpus) is `is_error:
 * true` with content opening `<tool_use_error>` — "cannot be used with Skill
 * tool due to disable-model-invocation" (07-25) or "Cancelled: parallel tool
 * call …". The caller skips an `is_error` block, and the opening anchor
 * refuses a `<tool_use_error>` text whatever its flag says.
 *
 * WHICH NAMES COUNT: `code-review` only, anchored on both sides of the name.
 * `code-review:code-review` (1 result, 2026-09-17) is the plugin skill, not the
 * built-in the floor names — and the typed path does not count its typed form
 * either. `review` (10 results, 2026-06/07) is excluded: it became an alias of
 * `/code-review` only in 2.1.223, and every corpus result predates that, when
 * it was a different read-only PR review. That also drops any FUTURE
 * model-started `review` alias call — unobserved so far, and it fails closed
 * (the merge scores unreviewed rather than reviewed by a guess). `simplify` is
 * quality-only, not a review. The inline shape is anchored at both ends and
 * the forked shape at the start, past a trim of surrounding whitespace.
 */
/** The `toolUseResult.commandName` a `review-skill` entry must carry. */
export const REVIEW_SKILL_NAME = "code-review";

export const REVIEW_SKILL_RESULT_RE =
  /^(?:Launching skill: code-review$|Skill "code-review" launched \(forked execution\b)/;

/** A literal for a regex — the skill NAME comes from a constant, not a literal. */
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The TYPED `/fable-orchestrate` — the other half of `campaign-skill`, and the
 * one the skill tags never see (see that kind for the span arithmetic).
 *
 * Envelope shape only, deliberately: unlike `/code-review` there is no bare form
 * to catch, and the bare form would match the sentence "run /fable-orchestrate"
 * in a handoff prompt, which is a plan for a campaign rather than one starting.
 * Measured over the corpus: all 33 typed invocations carry the `<command-name>`
 * tags, and 30 of the 33 carry `<command-args>` — so the envelope is what to key
 * on and the ARGUMENTS are not, which an earlier version of this comment had the
 * wrong way round.
 *
 * Case-insensitive and prefix-tolerant because a skill's INVOCATION NAME is not
 * its identity: the same skill reaches the CLI as `/fable-orchestrate`,
 * `/plugin:fable-orchestrate` or a directory-scoped `/some/path:fable-orchestrate`
 * depending on how it is installed. 33 of 33 in this corpus are the bare
 * spelling; the tolerance costs nothing and is what keeps a re-install from
 * silently turning every campaign into an ad-hoc session.
 */
export const CAMPAIGN_SKILL_TYPED_RE = new RegExp(
  `<command-name>/?(?:[\\w./-]+:)?${escapeRe(CAMPAIGN_SKILL)}</command-name>`,
  "i",
);

/**
 * ...and the same name as a `Skill` tool_use's `skill` input, where the CLI
 * spells the plugin/scope prefix the same way. `input.skill === CAMPAIGN_SKILL`
 * was an exact match on one of the three spellings.
 */
export function isCampaignSkill(name: unknown): boolean {
  return (
    typeof name === "string" &&
    new RegExp(`^(?:[\\w./-]+:)?${escapeRe(CAMPAIGN_SKILL)}$`, "i").test(name)
  );
}

/**
 * A SQUASH SUBJECT line: something short that ENDS with `(#NNN)`.
 *
 * The end-anchor is load-bearing, not decoration. Mere `(#N)` CONTAINMENT also
 * matches the clipboard HANDOFF PROMPTS this same pipeline mandates copying
 * (`/checkpoint-handoff`), which quote PR numbers by the paragraph — see
 * `PIPELINE_CORPUS_MEASURED`. A subject is one line, and the number is the
 * last thing on it.
 *
 * THE LENGTH BOUND IS GITHUB'S TITLE LIMIT (v38, round-19 D3): a PR title of at
 * most 256 characters, a space, then `(#N)`. It was 90 until muninn #865's
 * subject, 92 characters before `(#865)`, composed with no compose event and
 * passed the merge-gate hook ungated. The hook's `SQUASH_SUBJECT_RE` is this
 * pattern, changed in the same sitting.
 */
export const SQUASH_SUBJECT_RE = /^\S.{0,256}\(#(\d+)\)$/;

/**
 * A heredoc OPENING (`<<EOF`, `<<-'MSG'`, `<<~"BODY"`), and the delimiter it
 * names. Kept beside `SQUASH_SUBJECT_RE` because the two are one rule: a squash
 * subject counts only INSIDE a heredoc body.
 *
 * The heredoc requirement REPLACES the open-`squash-pr-message`/`ship-pr`-skill-
 * span rule the plan specified, which is inoperable against the CLI's current
 * behaviour (0 of 126, see `PIPELINE_CORPUS_MEASURED`) because the injected
 * "Base directory for this skill: …" user entry closes every open span one line
 * after a `Skill` tool_use opens it. This rule is per-BLOCK, so it also survives
 * the scan increment landing between the invocation and the composition.
 *
 * `<<<` (herestring) and `1 << 3` (shift) are both rejected by the delimiter
 * having to be a bare word. `<<\EOF` is the third quoting of the delimiter
 * (v15 fix round 1). Sticky: `lexShell` asks it at one offset, outside quotes.
 */
const HEREDOC_OPEN_RE = /<<[-~]?[ \t]*(?:\\([A-Za-z_]\w*)|(['"]?)([A-Za-z_]\w*)\2)/y;

/**
 * THE MERGE VERBS, v27 (round-13 R13-1, rulings C4 and C6, 2026-10-06). A
 * merge is LITERAL evidence of one, and nothing else (C6: the gate guards
 * against accidents, not adversaries; the deny hook reads the same rule off
 * the same case table, `test/fixtures/merge-verb-cases.json`):
 *
 * - `gh pr merge` at a command start (`commandStarts`: a command position,
 *   then the prefixes walked as tokens), any flag between `gh`, `pr` and
 *   `merge`. Only the bare `gh pr merge --help|-h` is no merge (C4).
 * - `gh api` with a literal method `PUT` (`-X`/`--method`, any spelling, the
 *   last one winning) and a literal endpoint `repos/<o>/<r>/pulls/<n>/merge`
 *   (any `?`/`#` suffix, a full URL).
 * - `gh api graphql` whose literal `query` field names `enqueuePullRequest`,
 *   `mergePullRequest` or `enablePullRequestAutoMerge`.
 *
 * A word with an expansion (`$X`, `$(…)`, a backtick, `$'…'`, a brace
 * expansion) is NOT literal, so a variable endpoint, method or query, a query
 * read from a file (`@q.graphql`) or stdin (`--input`) is no merge, in the hook
 * and the ledger alike. #249 counted those as merge-shaped and minted phantom
 * rows off `gh api -X POST …/comments/$cid/replies` (1ed32ecd 13:55).
 */
const CMD_SEP_RE = /[\n;&|(`{]|^/g;
/** The reserved words that open a command only at a command position. */
const RESERVED_OPENERS = new Set(["then", "do", "else", "if", "elif", "while", "until", "!"]);
/** The prefixes that still run a later word — see `commandStarts`. */
const PREFIX_WORDS = new Set(["command", "exec", "nohup", "!", "time", "nice", "env", "timeout", "xargs"]);
const ASSIGN_WORD_RE = /^[A-Za-z_]\w*\+?=/;
const WORD_STOP = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);

function skipBlanks(s: string, p: number): number {
  while (p < s.length && (s[p] === " " || s[p] === "\t")) p++;
  return p;
}

/** A fixed word's first and last `WORD_EDGE` characters, the whole of a shorter one. */
interface WordEdges {
  head: string;
  tail: string;
}
/** One more than the longest word `commandStarts` and the verb readers ask for (`command`, `timeout`). */
const WORD_EDGE = 8;

/**
 * The shell words of ONE text, read from any offset. A command start sits after
 * every `{`, `(` and backtick, so where a word or a `$(…)` ends is remembered
 * per offset walked: read afresh, 60 KB of unquoted JSON was scanned to its
 * end from every `{` (7 s). In `wordEnd`, `0` is "not scanned yet".
 */
export class ShellWords {
  private readonly wordEnd: Int32Array;
  private readonly parenEnd = new Map<number, number>();
  private readonly edgesAt = new Map<number, WordEdges | null>();

  constructor(readonly code: string) {
    this.wordEnd = new Int32Array(code.length + 1);
  }

  /** Just past the next `c` at or after `i`, or the end of the text. */
  private past(c: string, i: number): number {
    const at = this.code.indexOf(c, i);
    return at < 0 ? this.code.length : at + 1;
  }

  /** From inside `"…"` at `j` to just past its closing quote. */
  private dquote(j: number): number {
    const s = this.code;
    while (j < s.length && s[j] !== '"') {
      if (s[j] === "\\") j += 2;
      else if (s.startsWith("$(", j)) j = this.paren(j + 2);
      else j++;
    }
    return Math.min(j + 1, s.length);
  }

  /** From just inside `$(` at `j` to just past its `)`. */
  private paren(j: number): number {
    const s = this.code;
    const n = s.length;
    // The offsets walked inside each paren still open: they share its end.
    const open: number[][] = [[]];
    const close = (end: number) => {
      for (const w of open.pop()!) this.parenEnd.set(w, end);
    };
    while (j < n) {
      const known = this.parenEnd.get(j);
      if (known !== undefined) {
        close((j = known));
        if (!open.length) return j;
        continue;
      }
      open.at(-1)!.push(j);
      const c = s[j]!;
      if (c === "\\") j += 2;
      else if (c === "'") j = this.past("'", j + 1);
      else if (c === '"') j = this.dquote(j + 1);
      else {
        j++;
        if (c === "(") open.push([]);
        else if (c === ")") {
          close(j);
          if (!open.length) return j;
        }
      }
    }
    while (open.length) close(n);
    return n;
  }

  /** The end of the shell word at `i`: quotes, `$(…)`, `${…}` and backticks balanced. */
  end(i: number): number {
    const s = this.code;
    const n = s.length;
    const walked: number[] = [];
    let end = 0;
    while (i < n && !WORD_STOP.has(s[i]!)) {
      if ((end = this.wordEnd[i]!)) break;
      walked.push(i);
      const c = s[i]!;
      if (c === "\\") i += 2;
      else if (c === "'") i = this.past("'", i + 1);
      else if (c === '"') i = this.dquote(i + 1);
      else if (s.startsWith("$(", i)) i = this.paren(i + 2);
      else if (s.startsWith("${", i)) i = this.past("}", i + 2);
      else if (c === "`") i = this.past("`", i + 1);
      else i++;
    }
    end ||= Math.min(i, n);
    for (const w of walked) this.wordEnd[w] = end;
    return end;
  }

  /** `literalWord` of the word at `p`, its two edges only; null when it is not fixed. */
  private edges(p: number): WordEdges | null {
    const w = this.code.slice(p, this.end(p));
    const pieces: { at: number; text: string }[] = [];
    let known: WordEdges | null = { head: "", tail: "" };
    for (let i = 0; i < w.length; ) {
      const memo = this.edgesAt.get(p + i);
      if (memo !== undefined) {
        known = memo;
        break;
      }
      const piece = literalPiece(w, i);
      pieces.push({ at: p + i, text: piece?.text ?? "" });
      if (!piece) {
        known = null;
        break;
      }
      i = piece.next;
    }
    for (const { at, text } of pieces.reverse()) {
      if (known) {
        known = {
          head: (text.slice(0, WORD_EDGE) + known.head).slice(0, WORD_EDGE),
          tail: (text.slice(-WORD_EDGE) + known.tail).slice(-WORD_EDGE),
        };
      }
      this.edgesAt.set(at, known);
    }
    return known;
  }

  /** The word at `p` as `literalWord` reads it, else as written: its first `WORD_EDGE` characters. */
  head(p: number): string {
    return this.edges(p)?.head ?? this.raw(p);
  }

  /** The word at `p` as written: its first `WORD_EDGE` characters. */
  raw(p: number): string {
    return this.code.slice(p, Math.min(this.end(p), p + WORD_EDGE));
  }

  /** The word at `p` past its last `/`, exact when under `WORD_EDGE` long; empty when it is not fixed. */
  base(p: number): string {
    return (this.edges(p)?.tail ?? "").split("/").pop()!;
  }
}

/**
 * Every offset where a COMMAND WORD starts: a separator on `view` (so it is
 * unquoted; a newline inside a quote is none), the reserved openers, then the
 * prefixes walked as WORDS on `code`, each read as `literalWord` does (`\gh`,
 * `'gh'` and `"echo"` are read as the shell reads them) — an assignment, and
 * `env`/`xargs`/`timeout`/`nice`/`time`/`command`/`exec`/`nohup`/`!` with
 * their options. Which option takes a value is not known, so an option
 * followed by a word not starting with `-` is walked both ways (fix round 2:
 * a per-prefix option table dropped `env -S gh pr merge 5`); a visited
 * (offset, mode) pair is never walked again, across separators too, and a
 * start inside a word (`'x'{`, a `\⏎`) takes the word's end from `ShellWords`.
 * The deny hook's `command_starts` is the same walk without that memory.
 */
function commandStarts(view: string, words: ShellWords, quotedNl: Set<number>): number[] {
  const { code } = words;
  const starts = new Set<number>();
  const seen = new Set<string>();
  for (const m of view.matchAll(CMD_SEP_RE)) {
    if (quotedNl.has(m.index!)) continue;
    let p = skipBlanks(code, m.index! + m[0].length);
    while (RESERVED_OPENERS.has(words.raw(p))) p = skipBlanks(code, words.end(p));
    const todo: [number, boolean][] = [[p, false]];
    while (todo.length) {
      let [p, opts] = todo.pop()!;
      p = skipBlanks(code, p);
      const key = `${p}:${opts ? 1 : 0}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const q = words.end(p);
      if (q === p) continue;
      const w = code.slice(p, q);
      const lw = words.head(p);
      if (opts) {
        // A prefix's options, or the command after them.
        todo.push([p, false]);
        if (lw.startsWith("-")) {
          todo.push([q, true]);
          const r = skipBlanks(code, q);
          const s = words.end(r);
          if (s > r && !words.head(r).startsWith("-")) todo.push([s, true]);
        } else if (/^\d/.test(lw)) todo.push([q, true]); // timeout's duration, nice's adjustment
        continue;
      }
      starts.add(p);
      if (ASSIGN_WORD_RE.test(w)) todo.push([q, false]);
      else if (PREFIX_WORDS.has(lw)) todo.push([q, true]);
    }
  }
  return [...starts].sort((x, y) => x - y);
}

const REDIRECT_OP_RE = /<<<|<<-?|<>|>>|>\||[<>]&?/y;

/**
 * The RAW shell words of the simple command from `p` on `code` (comments
 * blanked, quotes kept): quotes, `$(…)` and backticks balanced across lines,
 * a redirect and its target skipped; it stops at the command's end.
 */
function codeWords(words: ShellWords, p: number): string[] {
  const { code } = words;
  const out: string[] = [];
  const n = code.length;
  for (;;) {
    while (p < n && (code[p] === " " || code[p] === "\t" || code.startsWith("\\\n", p))) {
      p += code[p] === "\\" ? 2 : 1;
    }
    if (p >= n || "\n;&|()".includes(code[p]!)) return out;
    REDIRECT_OP_RE.lastIndex = p;
    const m = REDIRECT_OP_RE.exec(code);
    if (m) {
      p = skipBlanks(code, p + m[0].length);
      if (p < n && !"\n;&|()<>".includes(code[p]!)) p = words.end(p);
      continue;
    }
    const q = words.end(p);
    if (q === p) return out;
    if (q < n && (code[q] === "<" || code[q] === ">") && /^\d+$/.test(code.slice(p, q))) {
      p = q; // the `2` of `2>&1`
      continue;
    }
    out.push(code.slice(p, q));
    p = q;
  }
}

/**
 * The string a raw shell word expands to when that is FIXED, else null: any
 * `$` (an expansion, `$'…'` included) or backtick outside single quotes, or a
 * brace expansion, makes a word not literal. Quotes and backslashes are
 * removed as the shell removes them, so `-X PU\T` is literally `PUT`.
 */
export function literalWord(w: string): string | null {
  const out: string[] = [];
  for (let i = 0; i < w.length; ) {
    const piece = literalPiece(w, i);
    if (!piece) return null;
    out.push(piece.text);
    i = piece.next;
  }
  return out.join("");
}

/** A brace group with no space or brace in it; an EXPANSION when it holds a `,` or `..`. */
const BRACE_GROUP_RE = /\{([^{}\s]*)\}/y;

/** One quoted span, escape or character of `w` at `i`: its text and what follows it; null when not fixed. */
function literalPiece(w: string, i: number): { text: string; next: number } | null {
  const n = w.length;
  const c = w[i]!;
  if (c === "'") {
    const j = w.indexOf("'", i + 1);
    return j < 0 ? null : { text: w.slice(i + 1, j), next: j + 1 };
  }
  if (c === '"') {
    const out: string[] = [];
    i++;
    while (i < n && w[i] !== '"') {
      if (w[i] === "\\" && i + 1 < n && '$`"\\\n'.includes(w[i + 1]!)) {
        if (w[i + 1] !== "\n") out.push(w[i + 1]!);
        i += 2;
      } else if (w[i] === "$" || w[i] === "`") return null;
      else out.push(w[i++]!);
    }
    return i >= n ? null : { text: out.join(""), next: i + 1 };
  }
  // A line continuation (`\<newline>`) is removed whole, as bash removes it.
  if (c === "\\") return { text: w[i + 1] === "\n" ? "" : w.slice(i + 1, i + 2), next: i + 2 };
  if (c === "$" || c === "`") return null;
  if (c === "{") {
    BRACE_GROUP_RE.lastIndex = i;
    const group = BRACE_GROUP_RE.exec(w)?.[1];
    if (group !== undefined && (group.includes(",") || group.includes(".."))) return null;
  }
  return { text: c, next: i + 1 };
}

/** The index of the first non-flag word from `i`: `-R`/`--repo` take the next word. */
function ghPositional(words: string[], i: number): number | null {
  while (i < words.length) {
    const w = literalWord(words[i]!) ?? words[i]!;
    if (w === "-R" || w === "--repo") i += 2;
    else if (w.startsWith("-") && w.length > 1) i++;
    else return i;
  }
  return null;
}

/**
 * The `gh pr merge` or `gh api` the command word at `p` runs: the verb, the
 * index of the first word after `merge`/`api`, and the command's raw words.
 * Read on `code`, so a flag between the words counts (`gh pr --help=false
 * merge 5` merges), and the command word through `literalWord` (`\gh`), in
 * any case (#266: APFS runs `GH`; gh's `pr` and `merge` are case-sensitive).
 */
function ghCall(text: ShellWords, p: number): { verb: "merge" | "api"; i: number; words: string[] } | null {
  if (text.base(p).toLowerCase() !== "gh") return null;
  const words = codeWords(text, text.end(p));
  const i = ghPositional(words, 0);
  if (i === null) return null;
  const sub = literalWord(words[i]!);
  if (sub === "api") return { verb: "api", i: i + 1, words };
  if (sub !== "pr") return null;
  const j = ghPositional(words, i + 1);
  return j !== null && literalWord(words[j]!) === "merge" ? { verb: "merge", i: j + 1, words } : null;
}

/** A command position and nothing else before the offset — no prefix, no assignment. */
const BARE_POSITION_RE = /(?:^|[\n;&|(`{])[ \t]*(?:(?:then|do|else|if|elif|while|until|!)[ \t]+)*$/;

/**
 * The ONLY `gh pr merge` that is a help probe (ruling C4): exactly `gh pr
 * merge --help` or `-h` on the RAW text, a trailing `2>&1` and a pipe allowed
 * (the 10-03 probe was `gh pr merge --help 2>&1 | grep …`). Any other word can
 * make it a merge: a value flag (`--body --help`), last-wins (`--help=true
 * --help=false`), `-d=t`, an `&>` hiding later words, `xargs` appending stdin,
 * an expansion. No `-R`, no prefix word.
 */
const BARE_HELP_RE = /^[Gg][Hh][ \t]+pr[ \t]+merge[ \t]+(?:--help|-h)(?:[ \t]+2>&1)?[ \t]*(?:$|\n|;|&&|\|\|?|&(?!>))/;

/** A shell function or alias named `gh`: then no `gh pr merge` spelling is a probe. */
const GH_FUNCTION_RE = /(?:^|[\s;&|({])(?:function[ \t]+gh\b|gh[ \t]*\([ \t]*\)|alias[ \t]+gh=)/;

function isBareHelpProbe(view: string, raw: string, ghAt: number): boolean {
  return BARE_HELP_RE.test(raw.slice(ghAt)) && BARE_POSITION_RE.test(view.slice(0, ghAt)) && !GH_FUNCTION_RE.test(view);
}

/** The GraphQL mutations that merge, enqueue or set auto-merge on a pull request. */
const GQL_MERGE_RE = /\b(enqueuePullRequest|mergePullRequest|enablePullRequestAutoMerge)\b/;
/** `gh api`'s flags that take a separate value — the endpoint is the first word past them. */
const API_VALUE_FLAGS = new Set([
  "-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field",
  "-q", "--jq", "-t", "--template", "--input", "--hostname", "-p", "--preview", "--cache",
]);
const API_FIELD_FLAGS = new Set(["-f", "--raw-field", "-F", "--field"]);
/** A literal endpoint as a path (`apiPath`): graphql, any trailing `/`, `?…`, `#…`. */
const GQL_PATH_RE = /^graphql\/?(?:[?#][\s\S]*)?$/i;
/** The REST merge endpoint as a path (`apiPath`), any trailing `/`, `?…`, `#…`. */
const REST_MERGE_PATH_RE = /^repos\/([^/]+)\/([^/]+)\/pulls\/([^/?#]+)\/merge\/?(?:[?#][\s\S]*)?$/i;

/** A literal endpoint as a path: host and `api/`/`api/v3/` cut, slashes collapsed. */
function apiPath(endpoint: string): string {
  return endpoint
    .replace(/^https?:\/\/[^/]*/, "")
    .replace(/\/+/g, "/")
    .replace(/^\//, "")
    .replace(/^api\/(?:v3\/)?/i, "");
}

/**
 * One `gh api` call's arguments: the endpoint (the first positional word,
 * raw), the method (`-X`/`--method` in any spelling, the last one winning;
 * null when it is not literal, `GET` when unset) and each field value raw.
 */
function apiArgs(words: string[], i: number): { endpoint: string | null; method: string | null; fields: string[] } {
  let endpoint: string | null = null;
  let method: string | null = "GET";
  const fields: string[] = [];
  while (i < words.length) {
    const w = words[i++]!;
    const lw = literalWord(w);
    let name: string;
    let inline: string | null;
    if (w.startsWith("-") && w.length > 1) {
      if (w.startsWith("--")) {
        const eq = w.indexOf("=");
        name = eq < 0 ? w : w.slice(0, eq);
        inline = eq < 0 ? null : w.slice(eq + 1);
      } else {
        name = w.slice(0, 2);
        inline = w.length > 2 ? w.slice(2) : null;
        if (name === "-X" && inline?.startsWith("=")) inline = inline.slice(1);
      }
      // A word-final line continuation is no part of the flag (fix round 1).
      name = literalWord(name) ?? name;
      if (inline !== null && /^(?:\\\n)+$/.test(inline)) inline = null;
    } else if (lw !== null && lw.startsWith("-") && lw.length > 1) {
      name = lw;
      inline = null;
    } else {
      endpoint ??= w;
      continue;
    }
    if (inline === null && API_VALUE_FLAGS.has(name)) inline = words[i++] ?? "";
    if (name === "-X" || name === "--method") {
      const v = literalWord(inline ?? "");
      method = v === null ? null : v.toUpperCase();
    } else if (API_FIELD_FLAGS.has(name)) fields.push(inline ?? "");
  }
  return { endpoint, method, fields };
}

/**
 * A `gh api` call that merges, by the literal rule (C6): a REST `PUT` on
 * `repos/<o>/<r>/pulls/<n>/merge`, or a graphql call whose literal `query`
 * field names a merge mutation. Anything not literal is no merge.
 */
function apiMerge(
  words: string[],
  i: number,
):
  | { kind: "rest"; pr: number | null; slug: string | null }
  | { kind: "graphql"; mutation: string; query: string; fields: string[] }
  | null {
  const a = apiArgs(words, i);
  const ep = a.endpoint === null ? null : literalWord(a.endpoint);
  if (ep === null) return null;
  const path = apiPath(ep);
  const rest = REST_MERGE_PATH_RE.exec(path);
  if (rest) {
    if (a.method !== "PUT") return null;
    // gh fills `{owner}`/`{repo}` and `:owner`/`:repo` from the checkout: no slug here.
    const slug = /[{}]|^:/.test(rest[1]!) || /[{}]|^:/.test(rest[2]!) ? null : `${rest[1]}/${rest[2]}`;
    return { kind: "rest", pr: /^\d+$/.test(rest[3]!) ? Number(rest[3]) : null, slug };
  }
  if (!GQL_PATH_RE.test(path)) return null;
  for (const f of a.fields) {
    const lf = literalWord(f);
    if (lf === null || !lf.startsWith("query=")) continue;
    const m = GQL_MERGE_RE.exec(lf.slice("query=".length));
    if (m) return { kind: "graphql", mutation: m[1]!, query: lf.slice("query=".length), fields: a.fields };
  }
  return null;
}

/** One merge a Bash command performs (v27). */
export interface MergeVerb {
  kind: "pr-merge" | "graphql" | "rest";
  /** Offset of the `gh` command word, in the lexer's view. */
  verbAt: number;
  pr: number | null;
  /** The `owner/repo` the merge's own arguments name, or null. */
  slug: string | null;
  /** A merge-queue entry or an auto-merge (`--auto`, the enqueue/auto-merge mutations), not a merge. */
  enqueue: boolean;
}

/** One raw word as a PR reference: an UNQUOTED number, or a PR URL quoted or not. */
function positionalRef(w: string | undefined): { pr: number | null; slug: string | null } | null {
  if (!w) return null;
  const n = /^#?(\d+)$/.exec(w);
  if (n) return { pr: Number(n[1]), slug: null };
  const u = /^(['"]?)https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)\/pull\/(\d+)(?:[/?#][^'"\s]*)?\1$/.exec(w);
  return u ? { pr: Number(u[3]), slug: u[2]! } : null;
}

/** `gh pr merge`'s first positional argument (flags and their values skipped) and `--auto`. */
function mergeArgs(words: string[], i: number): { ref: { pr: number | null; slug: string | null } | null; auto: boolean } {
  let ref: { pr: number | null; slug: string | null } | null = null;
  let positional = false;
  let auto = false;
  for (; i < words.length; i++) {
    const w = words[i]!;
    const lw = literalWord(w) ?? w;
    if (lw === "--") {
      if (!positional) ref = positionalRef(words[i + 1]);
      break;
    }
    if (lw.startsWith("-") && lw.length > 1) {
      if (MERGE_VALUE_FLAGS.has(lw)) i++;
      else if (lw === "--auto" || lw === "--auto=true") auto = true;
      continue;
    }
    if (!positional) ref = positionalRef(w);
    positional = true;
  }
  return { ref, auto };
}

/**
 * The PR and repo a `$(…)` fill names: `gh api repos/o/r/pulls/N …`
 * (meadow-e2e-tests #334/#335) or `gh pr view <N|URL> [-R o/r] …` (#365).
 */
function prFromFill(value: string): { pr: number; slug: string | null } | null {
  const api = /\bgh\s+api\s+(?:\S+\s+)*?['"]?(?:https?:\/\/[^/\s]+\/)?\/?repos\/([\w.-]+)\/([\w.-]+)\/pulls\/(\d+)\b/.exec(value);
  if (api) return { pr: Number(api[3]), slug: `${api[1]}/${api[2]}` };
  const view =
    /\bgh\s+pr\s+view\s+(?:(?:-R|--repo)(?:\s+|=)\S+\s+)?(?:#?(\d+)\b|['"]?https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)\/pull\/(\d+))([^)]*)/.exec(
      value,
    );
  if (!view) return null;
  const flag = /(?:^|\s)(?:-R|--repo)(?:\s+|=)['"]?([\w.-]+\/[\w.-]+)/.exec(view[0]);
  return { pr: Number(view[1] ?? view[3]), slug: view[2] ?? flag?.[1] ?? null };
}

/** The text inside each `$(…)` of `s`, nested ones included. */
function substitutionsIn(s: string): string[] {
  const out: string[] = [];
  for (let k = s.indexOf("$("); k >= 0; k = s.indexOf("$(", k + 2)) {
    let depth = 1;
    let j = k + 2;
    for (; j < s.length && depth; j++) {
      if (s[j] === "(") depth++;
      else if (s[j] === ")") depth--;
    }
    out.push(s.slice(k + 2, depth ? j : j - 1));
  }
  return out;
}

/**
 * The PR and repo a GraphQL merge names. The mutation takes a node id, so the
 * call itself rarely says: inline in the QUERY (`number: 5`,
 * `repository(owner:"o", name:"r")`), as field VALUES (`-F number=5`, `-F
 * owner=o -F name=r`), or else the one PR every `$(gh pr view …)`/`$(gh api
 * …/pulls/N)` fill in the WHOLE command names (#365 filled `PRID` and `OID`
 * from `gh pr view 365 -R example-org/meadow-e2e-tests`). Two fills naming
 * different PRs name none. No other word of the call is read (fix round 1: a
 * `--jq '{number: 99}'` named #99).
 */
function graphqlTarget(code: string, query: string, rawFields: string[]): { pr: number | null; slug: string | null } {
  let pr: number | null = null;
  let slug: string | null = null;
  const fields = new Map<string, string>();
  for (const f of rawFields) {
    const lf = literalWord(f);
    const eq = lf?.indexOf("=") ?? -1;
    if (lf && eq > 0 && !fields.has(lf.slice(0, eq))) fields.set(lf.slice(0, eq), lf.slice(eq + 1));
  }
  const field = (names: string[], value: RegExp) => {
    for (const k of names) {
      const v = fields.get(k);
      const m = v === undefined ? null : value.exec(v);
      if (m) return m[1]!;
    }
    return null;
  };
  const inlineNum = /\bnumber:\s*(\d+)/.exec(query);
  if (inlineNum) pr = Number(inlineNum[1]);
  if (pr === null) {
    const bound = /\bnumber:\s*\$(\w+)/.exec(query);
    const v = field(bound ? [bound[1]!] : ["number", "pr", "prNumber", "pullNumber", "pull_number"], /^(\d+)\b/);
    if (v) pr = Number(v);
  }
  const owner = field(["owner"], /^([\w.-]+)/);
  const repo = field(["name", "repo"], /^([\w.-]+)/);
  if (owner && repo) slug = `${owner}/${repo}`;
  const inlineRepo = /repository\(\s*owner:\s*\\?"([\w.-]+)\\?"\s*,\s*name:\s*\\?"([\w.-]+)\\?"/.exec(query);
  if (!slug && inlineRepo) slug = `${inlineRepo[1]}/${inlineRepo[2]}`;
  if (pr === null || slug === null) {
    const fills = substitutionsIn(code)
      .map(prFromFill)
      .filter((f): f is { pr: number; slug: string | null } => f !== null);
    const prs = new Set(fills.map((f) => f.pr));
    const slugs = new Set(fills.map((f) => f.slug).filter((s): s is string => s !== null));
    if (pr === null && prs.size === 1) pr = [...prs][0]!;
    if (slug === null && slugs.size === 1 && (pr === null || prs.has(pr))) slug = [...slugs][0]!;
  }
  return { pr, slug };
}

/** `mergeVerbs` of a raw Bash command, read as the extractor reads it — what the case table pins. */
export function mergeVerbsOf(command: string): MergeVerb[] {
  return mergeVerbs(lexCommand(maskLeadingComments(command).text));
}

/**
 * The merge verbs of one lexed command, in offset order — what the extractor
 * mints from and the case table pins (v27).
 */
export function mergeVerbs(reading: Pick<ShellReading, "view" | "code" | "outside" | "quotedNl">): MergeVerb[] {
  const out: MergeVerb[] = [];
  const { view, outside, code, quotedNl } = reading;
  const text = new ShellWords(code);
  for (const p of commandStarts(view, text, quotedNl)) {
    const call = ghCall(text, p);
    if (!call) continue;
    if (call.verb === "merge") {
      if (isBareHelpProbe(view, outside, p)) continue;
      const { ref, auto } = mergeArgs(call.words, call.i);
      out.push({ kind: "pr-merge", verbAt: p, pr: ref?.pr ?? null, slug: ref?.slug ?? null, enqueue: auto });
      continue;
    }
    const api = apiMerge(call.words, call.i);
    if (!api) continue;
    if (api.kind === "rest") {
      out.push({ kind: "rest", verbAt: p, pr: api.pr, slug: api.slug, enqueue: false });
      continue;
    }
    const enqueue = api.mutation !== "mergePullRequest";
    out.push({ kind: "graphql", verbAt: p, ...graphqlTarget(code, api.query, api.fields), enqueue });
  }
  return out;
}

/** git's global options that take the next word as their value. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"]);
/**
 * What a `git branch` option does to the parse of a move (v41 fix round 2
 * batch 3 F2: `builtin/branch.c` of git 2.54, every spelling in
 * test/review-credit-r20p5-fix2b3.test.ts run through real git). `act`: the
 * state it sets, which its `--no-` form clears; a move needs `move` set and
 * every other act clear when parsing ends (git's `noncreate_actions > 1`).
 * `arg`: `none` (a value is an error), `opt` (a value only after `=`, or the
 * bundle's rest for a short one), `req` (the next word otherwise). `ok`: the
 * values git accepts for `opt`. `noneg`: no `--no-` form.
 */
type GitBranchOpt = { act?: string; arg: "none" | "opt" | "req"; ok?: (v: string) => boolean; noneg?: true };
const GIT_COLUMN_WORDS = new Set(["always", "never", "auto", "plain", "column", "row", "dense", "nodense"]);
const GIT_BRANCH_OPTS: Record<string, GitBranchOpt> = {
  verbose: { arg: "none" },
  quiet: { arg: "none" },
  track: { arg: "opt", ok: (v) => v === "direct" || v === "inherit" },
  "set-upstream": { arg: "none" },
  "set-upstream-to": { act: "upstream", arg: "req" },
  "unset-upstream": { act: "unset-upstream", arg: "none" },
  color: { arg: "opt", ok: (v) => ["always", "never", "auto"].includes(v.toLowerCase()) },
  // `-r`/`-a` choose what a LISTING shows: `git branch -r -m a b` renames the local `a`.
  remotes: { arg: "none", noneg: true },
  all: { arg: "none", noneg: true },
  // The filters force a listing (`list = 1`), which conflicts with a move.
  contains: { act: "filter", arg: "opt", noneg: true },
  "no-contains": { act: "filter", arg: "opt", noneg: true },
  with: { act: "filter", arg: "opt", noneg: true },
  without: { act: "filter", arg: "opt", noneg: true },
  merged: { act: "filter", arg: "opt", noneg: true },
  "no-merged": { act: "filter", arg: "opt", noneg: true },
  "points-at": { act: "filter", arg: "req" },
  abbrev: { arg: "opt", ok: (v) => /^\s*[+-]?\d+$/.test(v) },
  delete: { act: "delete", arg: "none" },
  move: { act: "move", arg: "none" },
  copy: { act: "copy", arg: "none" },
  list: { act: "list", arg: "none" },
  "show-current": { act: "show-current", arg: "none" },
  "create-reflog": { arg: "none" },
  "edit-description": { act: "edit-description", arg: "none" },
  force: { arg: "none" },
  column: { arg: "opt", ok: (v) => v.split(/[ ,]+/).every((w) => !w || GIT_COLUMN_WORDS.has(w)) },
  sort: { arg: "req" },
  "ignore-case": { arg: "none" },
  // git refuses `--recurse-submodules` beside any non-create action (exit 128).
  "recurse-submodules": { act: "recurse", arg: "none" },
  format: { arg: "req" },
  "omit-empty": { arg: "none" },
};
/** Short options, by their long twin. */
const GIT_BRANCH_SHORT: Record<string, string> = {
  v: "verbose", q: "quiet", t: "track", u: "set-upstream-to", r: "remotes", a: "all",
  d: "delete", D: "delete", m: "move", M: "move", c: "copy", C: "copy", l: "list", f: "force", i: "ignore-case",
};

/**
 * A long option's spelling (`--mov`, `--no-mo`) as git's parse-options reads
 * it: an exact name or `no-`name first, else the ONE option whose name or
 * negated name it is a prefix of; none, or several (`--no-m`: `no-move` and
 * `no-merged`), is null (git exits 129).
 */
function gitBranchLong(spelled: string): { name: string; unset: boolean } | null {
  const forms: { form: string; name: string; unset: boolean }[] = [];
  for (const [name, o] of Object.entries(GIT_BRANCH_OPTS)) {
    forms.push({ form: name, name, unset: false });
    if (!o.noneg) forms.push({ form: `no-${name}`, name, unset: true });
  }
  const exact = forms.find((f) => f.form === spelled);
  if (exact) return exact;
  const hits = forms.filter((f) => f.form.startsWith(spelled));
  return spelled && hits.length && hits.every((h) => h.name === hits[0]!.name && h.unset === hits[0]!.unset) ? hits[0]! : null;
}

/**
 * The `<old> <new>` of a `git branch` argument list that moves a branch, or
 * null. Options are read the way git 2.54 reads them (`GIT_BRANCH_OPTS`):
 * anywhere in the list until `--` or `--end-of-options`, a long one by its
 * unique prefix, short ones bundled (`-mf`), a value never a name, and a
 * `--no-` form clearing what its option set (`-d --no-delete -m a b` renames).
 * A move left beside another action, an unknown option, a value git refuses,
 * or any count of names but two is null: the one-name form renames the current
 * branch, which the command does not name, and three names is a git error.
 */
function branchMoveArgs(rest: readonly string[]): [string, string] | null {
  const acts = new Set<string>();
  const names: string[] = [];
  const apply = (name: string, unset: boolean) => {
    const act = GIT_BRANCH_OPTS[name]!.act;
    if (act) unset ? acts.delete(act) : acts.add(act);
  };
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i]!;
    if (!w.startsWith("-") || w === "-") {
      names.push(w);
      continue;
    }
    if (w === "--" || w === "--end-of-options") {
      names.push(...rest.slice(i + 1));
      break;
    }
    if (w.startsWith("--")) {
      const eq = w.indexOf("=");
      const hit = gitBranchLong(eq < 0 ? w.slice(2) : w.slice(2, eq));
      if (!hit) return null;
      const o = GIT_BRANCH_OPTS[hit.name]!;
      if (eq >= 0 && (hit.unset || o.arg === "none")) return null;
      if (!hit.unset && o.arg === "opt" && eq >= 0 && o.ok && !o.ok(w.slice(eq + 1))) return null;
      if (!hit.unset && o.arg === "req" && eq < 0 && ++i >= rest.length) return null;
      apply(hit.name, hit.unset);
      continue;
    }
    for (let k = 1; k < w.length; k++) {
      const name = GIT_BRANCH_SHORT[w[k]!];
      if (!name) return null;
      const o = GIT_BRANCH_OPTS[name]!;
      // `-D`/`-M`/`-C` set a second bit, which `--no-delete` & co. leave set
      // (`OPT_BIT`): `-M --no-move a b` renames.
      if (w[k] === "D" || w[k] === "M" || w[k] === "C") acts.add(`${o.act}!`);
      else apply(name, false);
      if (o.arg === "none") continue;
      const value = w.slice(k + 1);
      if (o.arg === "req" && !value && ++i >= rest.length) return null;
      if (o.arg === "opt" && value && o.ok && !o.ok(value)) return null;
      break;
    }
  }
  const moves = ["move", "move!"].filter((a) => acts.has(a)).length;
  if (!moves || acts.size !== moves || names.length !== 2) return null;
  return [names[0]!, names[1]!];
}

/**
 * The branch renames one lexed command runs (v41, the `branch-rename` kind):
 * `git branch -m|-M|--move <old> <new>` at command position, git's global
 * options (`-C <dir>`) allowed before `branch` and the arguments parsed as git
 * parses them (`branchMoveArgs`). Every word must be literal. Found the way the merge verb is (`commandStarts` on the lexer's
 * view), so a rename quoted in an `echo` or a commit message is none.
 */
export function branchRenames(
  reading: Pick<ShellReading, "view" | "code" | "quotedNl">,
): { from: string; to: string; at: number; dirs: string[] | null }[] {
  const out: { from: string; to: string; at: number; dirs: string[] | null }[] = [];
  const { view, code, quotedNl } = reading;
  const text = new ShellWords(code);
  for (const p of commandStarts(view, text, quotedNl)) {
    if (text.base(p) !== "git") continue;
    const words = codeWords(text, text.end(p)).map(literalWord);
    let i = 0;
    // The `-C` directories in order (fix round 1 F2), or null when an option
    // moves the repository some other way (`--git-dir`, `--work-tree`) or a
    // `-C` value is not literal: that rename's repo is unresolved.
    let dirs: string[] | null = [];
    while (i < words.length && words[i]?.startsWith("-")) {
      const w = words[i]!;
      if (w === "-C") {
        const d = words[i + 1];
        if (dirs && d) dirs.push(d);
        else dirs = null;
      } else if (w === "--git-dir" || w === "--work-tree" || w.startsWith("--git-dir=") || w.startsWith("--work-tree=")) {
        dirs = null;
      }
      i += GIT_VALUE_OPTIONS.has(w) ? 2 : 1;
    }
    if (words[i] !== "branch") continue;
    const rest = words.slice(i + 1);
    if (rest.some((w) => w === null)) continue;
    const pair = branchMoveArgs(rest as string[]);
    if (!pair) continue;
    const [from, to] = pair;
    if (!from || !to || from.startsWith("-") || to.startsWith("-") || from.includes(":") || to.includes(":") || from === to) continue;
    out.push({ from, to, at: p, dirs });
  }
  return out;
}

/**
 * Where a branch rename sits in its command (v41 fix round 2, rule C), read at
 * COMMAND time so a result in a later scan increment needs no re-lexing:
 * - `guarded`: a `&&`/`||` runs before it in its and-or list, it sits in an
 *   `if`/`while`/`until`/`elif` condition, or it is nested in a subshell, a
 *   `$(…)`, a backtick or a `{ …; }` group (nested is also never `exitMine`);
 * - `stderrHidden`: its own stderr is redirected (`2>…` other than `2>&1`,
 *   `&>…`, `>&<file>`) or sent to stdout that is redirected or piped (`2>&1`
 *   with `>`/`|`, or `|&`);
 * - `exitMine`: the block's exit is the rename's own or a later `&&`
 *   command's: it is not piped, not right after a `||`, and every top-level
 *   operator after it is `&&` (a trailing `;` or newline with nothing after
 *   is allowed).
 */
export interface RenameContext {
  guarded: boolean;
  stderrHidden: boolean;
  exitMine: boolean;
}

/** The control operators of a view, with their nesting depth, and the depth at `at`. */
function shellOps(view: string, code: string, quotedNl: Set<number>, at: number) {
  const ops: { i: number; end: number; op: string; depth: number }[] = [];
  let depth = 0;
  let depthAt = 0;
  let tick = false;
  const n = view.length;
  const push = (i: number, len: number, op: string) => ops.push({ i, end: i + len, op, depth });
  for (let i = 0; i < n; i++) {
    if (i === at) depthAt = depth;
    const c = view[i]!;
    if (c === "`") {
      depth += tick ? -1 : 1;
      tick = !tick;
    } else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === "{" && (i === 0 || /[\s;&|(]/.test(view[i - 1]!)) && /\s/.test(view[i + 1] ?? "")) depth++;
    else if (c === "}" && /[\s;]/.test(view[i - 1] ?? "") && /^[\s;&|)]?$/.test(view[i + 1] ?? "")) depth = Math.max(0, depth - 1);
    else if (c === "\n") {
      if (quotedNl.has(i) || code[i - 1] === "\\") continue;
      // A line ending in `&&`, `||` or `|` continues on the next.
      const last = ops.at(-1);
      if (last && /^(?:&&|\|\||\||\|&)$/.test(last.op) && !view.slice(last.end, i).trim()) continue;
      push(i, 1, "\n");
    } else if (c === "&") {
      if (view[i - 1] === ">" || view[i - 1] === "<") continue; // `2>&1`, `<&3`
      if (view[i + 1] === ">") i++; // `&>`, a redirect
      else if (view[i + 1] === "&") push(i++, 2, "&&");
      else push(i, 1, "&");
    } else if (c === "|") {
      if (view[i - 1] === ">") continue; // `>|`
      if (view[i + 1] === "|") push(i++, 2, "||");
      else if (view[i + 1] === "&") push(i++, 2, "|&");
      else push(i, 1, "|");
    } else if (c === ";") {
      push(i, view[i + 1] === ";" ? 2 : 1, ";");
      if (view[i + 1] === ";") i++;
    }
  }
  if (at >= n) depthAt = depth;
  return { ops, depthAt };
}

export function renameContext(reading: Pick<ShellReading, "view" | "code" | "quotedNl">, at: number): RenameContext {
  const { view, code, quotedNl } = reading;
  const { ops, depthAt } = shellOps(view, code, quotedNl, at);
  const nested = depthAt > 0;
  const top = ops.filter((o) => o.depth === 0);
  const before = top.filter((o) => o.i < at);
  const startOp = [...before].reverse().find((o) => o.op === ";" || o.op === "\n" || o.op === "&");
  const start = startOp ? startOp.end : 0;
  const andOr = before.some((o) => o.i >= start && (o.op === "&&" || o.op === "||"));
  const cond = /(?:^|[\s;&|(])(?:if|while|until|elif)\s/.test(view.slice(start, at));
  const next = top.find((o) => o.i >= at);
  const own = view.slice(at, next ? next.i : view.length);
  const piped = next?.op === "|" || next?.op === "|&";
  const stdoutRedirected = /(?:^|\s)1?>>?(?![&>])/.test(own) || /(?:^|\s)1?>&\s*[^\s\d-]/.test(own);
  const stderrHidden =
    next?.op === "|&" ||
    /(?:^|\s)2>>?(?!&1(?!\d))/.test(own) ||
    /&>/.test(own) ||
    /(?:^|\s)>&\s*[^\s\d]/.test(own) ||
    (/(?:^|\s)2>&1(?!\d)/.test(own) && (stdoutRedirected || piped));
  const after = next ? top.filter((o) => o.i >= next.i) : [];
  // `x || git branch -m …` exits clean when `x` succeeds and the rename never ran.
  const lastBefore = before.at(-1);
  const exitMine =
    !nested &&
    !(lastBefore && lastBefore.i >= start && lastBefore.op === "||") &&
    after.every((o) => o.op === "&&" || ((o.op === ";" || o.op === "\n") && !view.slice(o.end).trim()));
  return { guarded: nested || andOr || cond, stderrHidden, exitMine };
}

/** The context's stable prefix on a `branch-rename` row's quote (fix round 2). */
export function renameContextTag(c: RenameContext): string {
  return `[rename guarded=${+c.guarded} stderr-hidden=${+c.stderrHidden} exit-mine=${+c.exitMine}] `;
}

const RENAME_CONTEXT_TAG_RE = /^\[rename guarded=([01]) stderr-hidden=([01]) exit-mine=([01])\] /;

/** A stored quote's context, or null on a row from before fix round 2. */
export function renameContextFromQuote(q: string | null | undefined): RenameContext | null {
  const m = q ? RENAME_CONTEXT_TAG_RE.exec(q) : null;
  return m ? { guarded: m[1] === "1", stderrHidden: m[2] === "1", exitMine: m[3] === "1" } : null;
}

/** What a rename's result is judged with: its names and its command context. */
export interface PendingRename {
  from: string;
  to: string;
  ctx: RenameContext | null;
}

const escapeRename = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Rule C (v41 fix round 2): did the rename run? `veto` is a denial, kill,
 * interrupt or background start; `clean` is a result with no error and no
 * non-zero exit. Path 1 (it ran and git did not complain): no veto, stderr
 * visible, the result not truncated, no `fatal:` line but git's own
 * config-file one, and unguarded, or guarded with a clean exit that is the
 * rename's own (`exitMine`). Path 2 (positive evidence): `On branch <new>`,
 * `* <new>` or `## <new>` in the output, and no `fatal:` line naming either
 * branch. A row from before fix round 2 (`ctx` null) is read as unguarded
 * with stderr visible.
 */
export function renameResultRan(p: PendingRename, text: string, veto: boolean, clean: boolean): boolean {
  const ctx = p.ctx ?? { guarded: false, stderrHidden: false, exitMine: true };
  const fatals = text.split("\n").filter((l) => /^fatal:/.test(l));
  const truncated = /<persisted-output>|Preview \(first/.test(text);
  const path1 =
    !veto &&
    !ctx.stderrHidden &&
    !truncated &&
    fatals.every((l) => l.trim() === "fatal: branch is renamed, but update of config-file failed") &&
    (!ctx.guarded || (clean && ctx.exitMine));
  if (path1) return true;
  const to = escapeRename(p.to);
  const evidence = new RegExp(`^[ \\t]*(?:On branch ${to}[ \\t]*$|\\* ${to}(?:[ \\t]|$)|## ${to}(?:\\.\\.\\.|[ \\t]|$))`, "m");
  const names = (l: string) =>
    [p.from, p.to].some((b) => new RegExp(`(?:^|[\\s'"/])${escapeRename(b)}(?:$|[\\s'".,:])`).test(l));
  return evidence.test(text) && !fatals.some(names);
}

/**
 * `gh pr create`, at COMMAND POSITION — the same anchor the merge verb uses, for
 * the same reason (this repo composes PR bodies that name the command). It is
 * the SCOPE GATE of `subjectPrNumber` below, and nothing else reads it.
 *
 * Matched against a QUOTE-MASKED view of the text, and that is not optional:
 * command position is a character class, and a `\n` or `;` INSIDE a quoted
 * argument is in it. `echo "checklist:\ngh pr create --fill\n" && gh pr merge
 * --squash --subject "Revert the ledger change (#118)"` therefore passed the
 * gate on a create that never ran, and numbered the merge 118 — the reference-
 * shaped subject the scope exists to refuse. `lexCommand`'s view blanks quoted
 * spans without moving any offset, and can only remove a match, never invent
 * one, so the gate's failure direction stays NULL.
 */
const GH_PR_CREATE_RE = /(?:^|[\n;&|(`])[ \t]*gh\s+pr\s+create\b/;

/**
 * The PR number a numberless `gh pr merge` states in its own `--subject` — but
 * ONLY in the create&&merge shape, and null everywhere else.
 *
 * THE SEMANTICS, in one sentence: a `merge-cmd` takes its number from the verb's
 * own argument; failing that, from the merge's own `--subject` when the same
 * compound command also ran `gh pr create` before it; and otherwise it stays
 * NULL, which is the honest state rather than a guess.
 *
 * WHY IT IS NEEDED. `gh pr merge` with no number argument merges the current
 * branch, and that is how every `gh pr create … && gh pr merge …` compound lands
 * a PR the session just opened. The number was then NULL on the row, and the
 * ledger keys a merge's IDENTITY on it: `(repo, PR)` is what folds a merge with
 * the composition of its own squash message (unnumbered, the fixture's one merge
 * renders as TWO ledger rows, the second a phantom `composed-unconfirmed`),
 * `confirmMerge` refuses a null number outright, and a review that names `#N`
 * associates by number before it falls back to time. Gate association is by
 * session and time, so a null number does not by itself raise the
 * silently-unreviewed alarm the round-6 audit saw on claude-usage #119 — that
 * session is not on this machine and its alarm was not replayable here; what is
 * reproducible is everything above, and the row rendering as `—` where its PR
 * belongs.
 *
 * WHY THE SCOPE. A subject's trailing `(#N)` is only reliably THIS merge's PR
 * when the subject was freshly composed for a PR the same command just opened:
 * `gh pr create` beside it is exactly that evidence, and it is the shape the
 * incident has. An unnumbered merge standing alone routinely carries a subject
 * whose `(#N)` is a REFERENCE — a revert of, a follow-up to, an issue — and a
 * row wearing another PR's number is worse than one wearing none: it folds with
 * that PR's events and `confirmMerge` goes looking through git history for the
 * wrong commit. Measured 2026-08-13 over the whole local corpus (19,104 main
 * transcripts, 771 command-position merge blocks — the predicate behind both
 * counts is on `PIPELINE_CORPUS_MEASURED`): 7 merges are unnumbered, 3 of
 * them are create&&merge compounds, and 0 of the 7 state a `--subject` at all —
 * so the scope costs this tree nothing and the rule's whole live evidence is the
 * checked-in `pr119.jsonl` fixture, which is in scope.
 *
 * WHY THE SUBJECT AND NOT THE RESULT. `gh pr create` prints the canonical
 * `…/pull/N` URL, and it reaches the transcript — but in the tool_RESULT, one
 * entry later. `merge-cmd` is written when the COMMAND is seen and rows are
 * insert-if-absent, so a number learned from the result can only ever land on
 * the `merge-ok` row, whose `pr_number` the ledger compares for nothing (the
 * view reads it as EXISTS). Resolving there would be a column written and never
 * read. Measured 2026-08-12: 3 of the 7 unnumbered merges in the local tree
 * could be numbered only that way.
 *
 * WHY THE GATE IS REPO-BLIND, and what that costs. It asks only whether a
 * command-position `gh pr create` ran earlier in the SAME command, never in
 * which repository: `cd /a && gh pr create && cd /b && gh pr merge --squash
 * --subject "… (#N)"` numbers a /b merge from an /a create. The number would
 * still have to be subject-shaped and the row is keyed on the merge's own repo,
 * so the failure is a wrong number on the right row; 0 commands of that shape
 * exist in the corpus.
 *
 * WHY IT IS SAFE INSIDE THE SCOPE. The subject is read as a whole ARGUMENT TOKEN
 * of the merge's OWN STAGE (`mergeSubjectArg` — never text inside a `--body`,
 * never an earlier `gh pr create --title`, never anything after the next `&&`,
 * `;`, `|` or uncontinued newline, a later merge included), and
 * the value must be a squash SUBJECT: `SQUASH_SUBJECT_RE`, one line of at most a
 * PR title's length ending in `(#N)`, the same shape the composed-message rule requires. Where both
 * sources exist they agree: 171 of the corpus's numbered merges also carry a
 * subject-borne `(#N)`, and it matches the verb's number 171 times out of 171.
 * The residual the scope does not close is a create&&merge whose subject ends in
 * a reference rather than in the number of the PR it just created — untestable
 * against this corpus (0 instances) and, by the squash convention that composes
 * that subject, not the shape the message is written in.
 */
export function subjectPrNumber(
  command: string,
  verbAt: number,
  view: string = lexCommand(command, false).view,
): number | null {
  // THE SCOPE GATE, and it reads what runs BEFORE the merge: `gh pr merge …
  // && gh pr create …` creates a PR the merge cannot have been merging. It
  // reads the SAME view the verb was located on (`lexCommand`, v15 fix round
  // 1), sliced at the verb, so the two cannot disagree about what ran: a
  // create the view blanks is no create, and a command the shell would reject
  // is cut at the same line in both places (`lexCommand`) — N8's rule, with
  // one reading instead of two.
  const before = view.slice(0, verbAt);
  if (!GH_PR_CREATE_RE.test(before)) return null;
  const subject = mergeSubjectArg(command, verbAt);
  if (subject === null) return null;
  const s = SQUASH_SUBJECT_RE.exec(subject.trim());
  return s ? Number(s[1]) : null;
}

/**
 * A failure the pipe swallowed. Merges are run piped (`gh pr merge … 2>&1 |
 * tail -3`), so the exit status is the pipeline's and `is_error` stays false;
 * a refused merge then recorded as `merge-ok`, which is the one direction this
 * table must never be wrong in.
 *
 * DERIVED from the real results, not guessed, and deliberately short — see the
 * merge paragraph of `PIPELINE_CORPUS_MEASURED` for the counts. In particular a
 * `/failed|error/i` sweep is WRONG here: the most common non-error text in the
 * corpus is "failed to delete local branch …", which is a successful merge
 * whose branch cleanup lost a race with a worktree. `CONFLICTING` is likewise
 * absent on purpose — it appears in these results as the state of a DIFFERENT,
 * later PR being reported in the same compound command. And `GraphQL:
 * Projects (classic) is being deprecated …` is a warning gh prints beside a
 * merge that LANDED, so it is excluded — which covers 18 of the 46 laptop merge
 * results that print it. The other 28 carry `is_error: true` / `Exit code 1`
 * and are vetoed above, before this text is read: an is_error result is not
 * evidence either way, and what confirms those merges is the serve-side
 * `merge_confirm` refresh against the repo's git history (fix round 2).
 * `Auto-merge disabled for pull request …` is gh's line for `--disable-auto`,
 * which merges nothing (#255 fix round 2): read as a failure, it mints no row.
 */
const MERGE_FAILURE_RE =
  /\bGraphQL:(?![ \t]*Projects \(classic\) is being deprecated)|\bnot mergeable\b|\bwas already merged\b|\bAuto-merge disabled for pull request\b/i;

/**
 * The API verbs' failures a pipe swallows (v27): a GraphQL `errors` array that
 * is not empty, a REST `"merged": false`, an `(HTTP 4xx/5xx)`. Read only on a
 * row minted from an API verb: `gh pr merge 5 && gh pr view 6 --json merged`
 * printing `"merged": false` for #6 is #5 landing.
 */
const API_FAILURE_RE = /"errors"\s*:\s*\[(?!\s*\])|"merged"\s*:\s*false\b|\(HTTP [45]\d\d\)/i;

/**
 * A merge that was QUEUED, not merged (v27, round-13 R13-1). On a repo with a
 * merge queue `gh pr merge` prints `! The merge strategy for <branch> is set by
 * the merge queue` and exits 0 having only enqueued the PR: meadow-api #3543,
 * #3544 and #3545 were closed unmerged and read `merged` through v26. `--auto`
 * and the enqueue/auto-merge mutations are the same class. The TTY lines must
 * open their line: `gh pr merge --help` says "the pull request will be added
 * to the merge queue" mid-line. Not `/i`, for the same reason. A Read of the
 * task's output file prefixes each line with `<n>\t` (fix round 1).
 */
const MERGE_QUEUE_RE =
  /^[ \t]*(?:\d+\t[ \t]*)?(?:! The merge strategy for \S+ is set by the merge queue\b|(?:\S+[ \t]+)?Pull request \S+ will be (?:added to the merge queue|automatically merged)\b)|"(?:enqueuePullRequest|enablePullRequestAutoMerge)"\s*:\s*\{/m;

/** gh's usage text for `gh pr merge`: a help form that printed it merged nothing. */
const GH_MERGE_USAGE_RE = /^(?:USAGE[ \t]*\n[ \t]+|Usage:[ \t]+)gh pr merge\b/m;

/**
 * A merge result whose text says the merge did not land, whatever its exit
 * status: the signatures above (`API_FAILURE_RE` only for an API verb). The
 * merge-gate hook carries a copy of these regexes to decide which merges count
 * toward the split check; `test/fixtures/merge-result-cases.json` holds both
 * readings to the same answers, and the hook's harness compares the sources.
 */
export function mergeResultFails(text: string, api: boolean): boolean {
  return MERGE_FAILURE_RE.test(text) || GH_MERGE_USAGE_RE.test(text) || (api && API_FAILURE_RE.test(text));
}

/**
 * The whole tool_result of a Bash call run in the background (v27). It says
 * nothing about the merge (#3545 minted `merge-ok` off it through v26); the
 * outcome is in `tasks/<id>.output`.
 */
const BACKGROUND_RESULT_RE = /^Command running in background with ID: ([\w-]+)/;

/** A finished background task that exited 0: its output file's trailer, or TaskOutput's status. */
const BACKGROUND_EXIT_0_RE = /\[exited with code 0\]|<status>completed<\/status>[\s\S]*?<exit_code>0<\/exit_code>/;

/**
 * The harness's note that a background task ended: meadow-e2e-tests #281
 * (4a3b884d) merged in the background, and only this says how it ended.
 */
const TASK_NOTIFICATION_RE =
  /<task-notification>[\s\S]*?<task-id>([\w-]+)<\/task-id>[\s\S]*?<status>(\w+)<\/status>[\s\S]*?<\/task-notification>/g;

/**
 * What one merge result RECORDS (v27) — evidence, not a verdict; the view
 * resolves each merge from all of its rows (a failure outranks a queue, a
 * queue outranks an ok). `merge-failed`, `merge-queued`, `merge-ok`, or null
 * when a BACKGROUND task's output does not show it finished with exit 0.
 * A merge's own landed commit outvotes a failure line or a queue notice (v15).
 * A background read records only what its TEXT shows (fix round 1): an
 * enqueue verb's read that shows no exit 0 is null like any other, so every
 * non-null background outcome is one `bearsMergeEvidence` sees, and a read
 * whose tool_use sits in an earlier increment records the same row.
 */
function mergeOutcome(
  text: string,
  p: PendingMerge,
  background: boolean,
): "merge-failed" | "merge-queued" | "merge-ok" | null {
  const landed = landedIn(text, p.landed, p.prNumber);
  if (!landed && mergeResultFails(text, !!p.api)) {
    return "merge-failed";
  }
  if (!landed && MERGE_QUEUE_RE.test(text)) return "merge-queued";
  if (background && !BACKGROUND_EXIT_0_RE.test(text)) return null;
  return !landed && p.enqueue ? "merge-queued" : "merge-ok";
}

/**
 * The harness's own task-notification text in an entry, or "": an `attachment`
 * whose `commandMode` is `task-notification`, or a user entry whose
 * `promptSource` is `system`. A typed message quoting one is no evidence, and
 * `queue-operation` entries duplicate the delivered one.
 */
function harnessNotification(obj: any): string {
  if (obj?.type === "attachment" && obj.attachment?.commandMode === "task-notification") {
    return typeof obj.attachment.prompt === "string" ? obj.attachment.prompt : "";
  }
  if (obj?.type === "user" && obj.promptSource === "system" && typeof obj.message?.content === "string") {
    return obj.message.content;
  }
  return "";
}

/** A result that bears merge evidence — what makes an unpaired result worth a head read. */
const bearsMergeEvidence = (text: string) =>
  MERGE_QUEUE_RE.test(text) ||
  MERGE_FAILURE_RE.test(text) ||
  API_FAILURE_RE.test(text) ||
  BACKGROUND_EXIT_0_RE.test(text) ||
  GH_MERGE_USAGE_RE.test(text);

/**
 * What a merge's result must print to count as its OWN landed commit (v15,
 * round-11 R11-3, narrowed in fix round 1) — the one evidence that outvotes a
 * failure phrase in the same output. The practice chains `&& git pull && git
 * log --oneline -1` onto the merge; muninn #571's result is exactly `ab3d6c7f
 * Date a worked page … (#571)`.
 *
 * Decided at COMMAND time, because a result line alone cannot say which repo or
 * which log printed it (a `git log -20` shows old `(#N)` commits of its own):
 * - with `--subject "<s>"`: the line `<sha> <s>`, exactly;
 * - without: the command must END in a `git log … -1` with no `cd` after the
 *   verb, and the result's LAST line must be `<sha> <subject> (#N)` for the
 *   merge's own number.
 * Null when neither applies: a failure phrase then vetoes, as through v14.
 */
interface LandedExpectation {
  subject: string | null;
  logLast: boolean;
}

/** `git log … -1` as a command's LAST stage (a trailing `2>&1` allowed). */
const GIT_LOG_ONE_LAST_RE =
  /(?:^|[\n;&|(])[ \t]*git[ \t]+log\b(?:[^\n;&|]|\d?>&\d)*?[ \t](?:-1|-n[ \t]*1|--max-count=1)(?![\w-])(?:[^\n;&|]|\d?>&\d)*$/;
/** A `cd` at command position — the log after it reads another repo. */
const CD_AT_COMMAND_RE = /(?:^|[\n;&|(])[ \t]*cd\b/;

function landedExpectation(outside: string, verbAt: number, view: string): LandedExpectation | null {
  const subject = mergeSubjectArg(outside, verbAt)?.trim() || null;
  const tail = view.slice(verbAt + 2).trimEnd();
  const logLast = GIT_LOG_ONE_LAST_RE.test(tail) && !CD_AT_COMMAND_RE.test(tail);
  return subject || logLast ? { subject, logLast } : null;
}

/** A `git log --oneline` line: `<sha> <subject>`. */
const ONELINE_RE = /^[0-9a-f]{7,40}[ \t]+(.+)$/;

/** Whether a result prints the landed commit `landedExpectation` asked for. */
function landedIn(text: string, landed: LandedExpectation | null, prNumber: number | null): boolean {
  if (!landed) return false;
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  if (landed.subject !== null) {
    return lines.some((l) => ONELINE_RE.exec(l)?.[1]!.trim() === landed.subject);
  }
  const last = ONELINE_RE.exec(lines.at(-1) ?? "");
  const s = last ? SQUASH_SUBJECT_RE.exec(last[1]!.trim()) : null;
  return !!s && prNumber !== null && Number(s[1]) === prNumber;
}

/**
 * The PR references a reviewer launch prompt can carry. The `#` is REQUIRED
 * outside a URL.
 *
 * `PR\s*#?(\d+)` looked harmless and mis-numbered 18 of 150 launches: branch
 * slugs (`hardening-pr1-correctness`, `discover-hardening-pr4-client`) and
 * campaign coordinates ("PR 3/6") match before the real "(PR #9)" later in the
 * prompt, so a campaign INDEX was stored where a GitHub number belongs.
 */
const LAUNCH_URL_RE = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+?)\/pull\/(\d{1,6})\b/g;
/**
 * `owner/repo#N`: exactly two segments, not the tail of a longer path (no `/`,
 * `.` or word character before it), and a repo segment that is not a file name
 * (`src/foo.ts#12` is an anchor into a file, not a PR).
 */
const LAUNCH_SLUG_RE = /(?<![\w./-])([A-Za-z0-9][\w-]*\/[\w.-]+)#(\d{1,6})\b/g;
const FILE_NAME_TAIL_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|md|mdx|py|go|rs|kt|kts|java|json|ya?ml|sh|zsh|css|html?|sql|toml|txt|lock)$/i;
/** A bare `#N`, and the text after it for `isOrdinalTail`. */
const LAUNCH_BARE_RE = /(?:^|[^\w#&/.-])#(\d{1,6})\b(?=([^\n]{0,24}))/g;
/** What may follow `N` in an ordinal: `/ M`, `of M`, `av M`, or a dash and `M`. */
const ORDINAL_TAIL_RE = /^[ \t]*(?:\/|(?:of|av)[ \t]|([\u2013\u2014-]))[ \t]*(\d{1,6})(?!\d)/i;
/**
 * Whether `N` followed by `after` is a position in a slate, not a GitHub
 * number (v22): `#6/10`, `#6 / 10`, `#6 of 10`, `#6 av 10`, `#6–10`. The second
 * number has to continue the same count — at least N, and past N after a dash —
 * so `#632 - 3 findings fixed`, `#632 — 12 lines` and `#632-3` stay PRs (fix
 * round 2).
 *
 * A dash tail is an ordinal only when N < 100 (v26, ruling C1 on #245): no
 * slate in either corpus numbers past 99, while `#240 — 350 lines changed`,
 * `#632 — 2026-10-02 merge` and the 14 PR ranges (`#354-356`) all do.
 */
const DASH_ORDINAL_MAX = 99;
function isOrdinalTail(n: number, after: string): boolean {
  const t = ORDINAL_TAIL_RE.exec(after);
  if (!t) return false;
  const m = Number(t[2]);
  return t[1] ? n <= DASH_ORDINAL_MAX && m > n : m >= n;
}

/**
 * The word before a bare `#N` that makes it an ITEM of the brief, not a PR
 * (`finding #2`, `Check #1`, `step #3`): no repo is spelled that way.
 */
const LAUNCH_ITEM_WORD_RE =
  /^(?:findings?|checks?|steps?|items?|points?|issues?|questions?|rounds?|phases?|slices?|tasks?|rules?|rows?|cases?|tests?|comments?|lines?|options?|funn|punkt|steg|sjekk|runde|fase|oppgave|regel)$/i;
/**
 * ...except an item word that is also a verb, before a number past 99 (fix
 * round 2): `Review muninn #632, check #633` asks for PR #633, while a brief's
 * own checks stay small. `line #120` and `issue #1234` stay items.
 */
const LAUNCH_ITEM_VERB_RE = /^(?:check|test|sjekk)$/i;
const LAUNCH_ITEM_NUMBER_MAX = 99;
/**
 * The word before a bare `#N` that MAY be its repo (`muninn #591`). Letters,
 * digits, `-` and `_` only: a token with `/` or `.` is a repo only as a whole
 * slug or a URL, and a word glued to a path (`/x/foo #3`) is none.
 */
const LAUNCH_REPO_TOKEN_RE = /(?:^|[\s(\[`'"*_])([A-Za-z][\w-]{0,60})[ \t]+$/;
/** `PR #N`, `pull request #N`: the brief SAYS the number is a PR. */
const LAUNCH_PR_MARK_RE = /(?:^|[^\w])(?:PR|pull[ \t]+request)[ \t]*$/i;
function isLaunchItemWord(word: string, pr: number): boolean {
  return LAUNCH_ITEM_WORD_RE.test(word) && !(pr > LAUNCH_ITEM_NUMBER_MAX && LAUNCH_ITEM_VERB_RE.test(word));
}
/** A numbered list item's number, `1. …` or `2) …` — see `launchPrRefs`. */
const NUMBERED_ITEM_RE = /^[ \t]*(\d{1,2})[.)][ \t]+\S/gm;
/** At most this many refs per launch — one `review-launch` event each. */
export const LAUNCH_REFS_MAX = 8;
/**
 * The `seq` gap between one launch's per-PR events. A message has far fewer
 * content blocks than this, so `seq % LAUNCH_REF_SEQ_STRIDE` is still the
 * block index and `seq / LAUNCH_REF_SEQ_STRIDE` the ref's position.
 */
export const LAUNCH_REF_SEQ_STRIDE = 10_000;

export type LaunchPrForm = "url" | "slug" | "bare";
export interface LaunchPrRef {
  pr: number;
  /**
   * The repo as the launch spelled it: a URL's or slug's `owner/repo`, the
   * word before a bare `#N`, or null. A bare word is only a CANDIDATE — the
   * ledger keeps it when it resolves to a known repo and reads null otherwise
   * (`Code-review #5`), see `associateReviews`. A bare ref the brief MARKS as
   * a PR (`PR #N`, `pull request #N`) carries the suffix ` PR` — `muninn PR`,
   * `Review PR`, or `PR` alone — because the ledger keeps a marked ref even
   * when its word resolves to nothing (`parseLaunchRepoToken`).
   */
  repo: string | null;
  form: LaunchPrForm;
  /**
   * Joined to the ref before it (same form) as a direct list — `A and B`,
   * `A, B`, `A + B`, `A & B` (fix round 2). A joined ref shares its list's
   * fate: credited when the list's first ref is the target, never alone.
   */
  joined: boolean;
}

/**
 * What may sit between two refs of one list: a conjunction, then at most two
 * words (the next ref's repo word and a `PR` mark).
 */
const LAUNCH_LIST_GAP_RE = /^[ \t]*(?:,[ \t]*(?:and[ \t]+)?|and[ \t]+|\+[ \t]*|&[ \t]*)(?:[\w-]+[ \t]+){0,2}$/i;
/**
 * ...or a markdown list of the PRs ("Two related PRs:\n- huginn #104, branch
 * …\n- muninn #378, branch …"): a line that is a list item, and the lines a
 * list may hold between two items.
 */
const LIST_ITEM_LINE_RE = /^[ \t]*(?:[-*+]|\d{1,2}[.)])[ \t]+\S/;
const LIST_BODY_LINE_RE = /^(?:[ \t]*$|[ \t]+\S|[ \t]*(?:[-*+]|\d{1,2}[.)])[ \t]+\S)/;

/**
 * EVERY PR a reviewer launch names, as the ledger's candidates (v16, rebuilt
 * in fix round 2). Refs come out strongest form first — URLs, then
 * `owner/repo#N`, then bare `#N` with the word before it — and in text order
 * within a form, each flagged `joined` when a direct list ties it to the ref
 * before it. The ledger picks the TARGET: the first ref, in this order, whose
 * repo resolves (a bare ref: whose word resolves or is PR-marked), else the
 * first bare ref alone, with no repo; it credits the target and the refs joined to
 * it, nothing else (`associateReviews`). So "Review muninn #243 —
 * meadow-e2e-tests #326 (which writes it) is still open" credits #243 only,
 * and an unresolvable `anthropics/claude-code#1234` gives way to `muninn #5`.
 *
 * One (repo, PR) is one ref however often it is named — a bare ref keys on its
 * number alone — so repeats do not use up `LAUNCH_REFS_MAX`. A bare `#N` is
 * read only where no `#` word, `&`, `/`, `.` or `-` is glued to it
 * (`src/foo.ts#12`, `&#123;`). Empty when the launch names none — it still
 * counts as a review, it just does not claim a PR.
 *
 * A FINDING REFERENCE IS NOT A PR (v22, round-12 R12-4): a bare `#N` with no
 * word and no `PR` mark before it, whose N numbers an item of a numbered list
 * in the same brief, points at that item. Verify agent a3d1cda6 for muninn
 * #632 listed its findings `1.`…`5.` and asked about "#1", "#2" and "#3"; read
 * as PRs, they took the launch off #632. Nor is a `#N` whose word names an
 * item (`finding #2`, `Check #1`, `LAUNCH_ITEM_WORD_RE`), or an ordinal
 * (`PR #6 of 10`, fix round 1).
 */
export function launchPrRefs(text: string): LaunchPrRef[] {
  const out: LaunchPrRef[] = [];
  const seen = new Set<string>();
  const listItems = new Set([...text.matchAll(NUMBERED_ITEM_RE)].map((m) => Number(m[1])));
  // One form's matches, in text order: [start, end, pr, repo].
  const lineAt = (i: number) => {
    const from = text.lastIndexOf("\n", i - 1) + 1;
    const to = text.indexOf("\n", i);
    return { from, to: to < 0 ? text.length : to };
  };
  const collect = (form: LaunchPrForm, hits: [number, number, number, string | null][]) => {
    let prev: { end: number; line: { from: number; to: number }; onItem: boolean } | null = null;
    for (const [start, end, pr, repo] of hits) {
      const line = lineAt(start);
      const onItem = LIST_ITEM_LINE_RE.test(text.slice(line.from, line.to));
      // Joined by a conjunction, or as the next item of the markdown list the
      // ref before it sits on.
      const joined =
        !!prev &&
        (LAUNCH_LIST_GAP_RE.test(text.slice(prev.end, start)) ||
          (prev.onItem &&
            onItem &&
            line.from > prev.line.to &&
            text
              .slice(prev.line.to + 1, line.from)
              .split("\n")
              .slice(0, -1)
              .every((l) => LIST_BODY_LINE_RE.test(l))));
      prev = { end, line, onItem };
      const k = form === "bare" ? `#${pr}` : `${repo!.toLowerCase()}#${pr}`;
      if (seen.has(k) || out.length >= LAUNCH_REFS_MAX) continue;
      seen.add(k);
      out.push({ pr, repo, form, joined });
    }
  };
  collect(
    "url",
    [...text.matchAll(LAUNCH_URL_RE)].map((m) => [m.index, m.index + m[0].length, Number(m[2]), m[1]!]),
  );
  collect(
    "slug",
    [...text.matchAll(LAUNCH_SLUG_RE)]
      .filter((m) => !FILE_NAME_TAIL_RE.test(m[1]!))
      .map((m) => [m.index, m.index + m[0].length, Number(m[2]), m[1]!]),
  );
  collect(
    "bare",
    [...text.matchAll(LAUNCH_BARE_RE)]
      .filter((m) => !isOrdinalTail(Number(m[1]), m[2]!))
      .map((m) => {
      const hash = m.index + m[0].indexOf("#");
      const before = text.slice(Math.max(0, hash - 80), hash);
      const marked = LAUNCH_PR_MARK_RE.test(before);
      const head = marked ? before.replace(/(?:PR|pull[ \t]+request)[ \t]*$/i, "") : before;
      const token = LAUNCH_REPO_TOKEN_RE.exec(head)?.[1] ?? null;
      // The list gap is measured up to the `#`, so the words before it (a
      // repo, a `PR` mark) sit inside the gap the list rule allows for.
      return [hash, m.index + m[0].length, Number(m[1]), marked ? (token ? `${token} PR` : "PR") : token] as [
        number,
        number,
        number,
        string | null,
      ];
    })
      .filter(
        ([, , pr, repo]) =>
          (repo !== null || !listItems.has(pr)) && !(repo && isLaunchItemWord(repo, pr)),
      ),
  );
  return out;
}

/** The first ref `launchPrRefs` reads, or null — what a one-PR caller wants. */
export function launchPrRef(text: string): LaunchPrRef | null {
  return launchPrRefs(text)[0] ?? null;
}

// --- Review verdict shapes -------------------------------------------------

const VERDICT_LEAD = String.raw`^[ \t]*(?:(?:[-*+]|\d{1,3}[.)]|#{1,6}|\|)[ \t]+)?[*_\`]{0,3}[ \t]*`;
const VERDICT_LABEL = String.raw`(?:one[- ]line[ \t]+)?verdi[ck]t[*_\`]{0,3}[ \t]*`;
const VERDICT_COUNT = String.raw`[*_\`]{0,3}(\d{1,4})[*_\`]{0,3}[ \t]+(?:findings?|funn)(?![-\w])`;
/**
 * THE CLOSING VERDICT LINE (v29, round-14 R14-3, ruling E3). Skills `96f4dbf`
 * makes `code-reviewer` and `opus-finder` end every report with
 * `Verdict: N findings — <what ran>`, and a verify pass with
 * `Verdict: N findings, D defects (I injected) — …`. The count is read from
 * a verdict-LABELLED line and nowhere else: the free-text layers it replaces
 * mis-read 8 of the round-14 window's reports (a quoted "797 findings", a
 * checked-clean "0 findings").
 *
 * Fix round 1 (V4) widens the label's markup to what reviewers write, still a
 * label opening its line: a bullet, `1.`, a heading, a table pipe, emphasis or
 * a backtick before it (never `>`: a quoted line is not this report's
 * verdict); `Verdict`, `One-line verdict` or Norwegian `Verdikt`; `:` or a
 * dash after it; the mandated verify phrase `verify pass (<scope>):` before
 * the count; emphasis around the digits; `findings` or `funn`.
 */
const CLOSING_VERDICT_RE = new RegExp(
  VERDICT_LEAD +
    VERDICT_LABEL +
    String.raw`(?::|[—–-])[ \t]*[*_\`]{0,3}[ \t]*` +
    String.raw`(?:verify[ \t]+pass[ \t]*\((?:[^()\n]|\([^()\n]*\))*\)[ \t]*:[ \t]*)?` +
    VERDICT_COUNT,
  "i",
);
/** A `## Verdict` / `**Verdict**` heading alone on its line... */
const VERDICT_HEADING_RE = new RegExp(VERDICT_LEAD + VERDICT_LABEL + String.raw`:?[ \t]*[*_\`]{0,3}[ \t]*$`, "i");
/** ...whose next non-empty line opens with the count: `**3 findings** — ran bun test`. */
const HEADING_COUNT_RE = new RegExp(String.raw`^[ \t]*` + VERDICT_COUNT, "i");
/** A blockquote line: quoted text, never this report's verdict or quote. */
const BLOCKQUOTE_LINE_RE = /^[ \t]*>/;
/** A line that is one markup tag, as opencode wraps a task's output (`</task_result>`). */
const BARE_TAG_LINE_RE = /^[ \t]*<\/?[\w-]+(?:[ \t][^>\n]*)?>[ \t]*$/;

/**
 * Can this line be a verdict-missing report's QUOTE (fix round 1, V10)? A
 * line outside fences and blockquotes (the caller skips those) that holds a
 * letter or a digit, and is not a markup tag or a table row. That skips `]`,
 * fence lines, `---`, `| a | b |` and `|---|`, which 20 window rows stored.
 */
function isQuotableLine(line: string): boolean {
  return /[\p{L}\p{N}]/u.test(line) && !BARE_TAG_LINE_RE.test(line) && !/^[ \t]*\|/.test(line);
}

/** "empirical pass executed", "Empirical basis: …" — the mandated pass. */
const EMPIRICAL_RE = /\bempiric(?:al|ally)\b/i;
/**
 * A report that SHOWS it ran code without the word (v16). 179 verdict rows in
 * the round-11 window ran code and never wrote "empirical"; these are their
 * phrasings, each refused behind a negation ("not measured", "I ran nothing").
 *
 * A LABEL opening a line or section: `## What I executed`, `## Tests I ran`,
 * `### Executed`, `**Runs, all on the worktree:**`, `## Mutations run`.
 */
const EXECUTED_SECTION_RE =
  /^[ \t]{0,3}(?:#{1,6}[ \t]+|[-*+][ \t]+)?[*_]{0,2}(?:(?:what|tests?|commands?|probes?|mutations?)[ \t]+(?:i[ \t]+)?(?:ran|run|executed|measured)\b|(?:executed|execution|runs|evidence[ \t]+\(executed\))[ \t]*[:*,(]|executed[ \t]*$)/im;
/** A negation just before a claim word — "not measured", "nothing was run". */
const NEG = String.raw`(?<!\b(?:not|nothing|never|no|n't|un|was|were|be|been|being|is|are|to|if|or|and|without)[ \t]{0,2})`;
/**
 * A CLAIM anywhere in the report: `measured` as the review's own word —
 * "(measured, not argued)", "Measured in the scratch copy …", "confidence
 * high, measured" — `I ran|executed|probed|reproduced|drove …`, `all work ran
 * in …`, `Executed: …`, a red→green or pass tally, `exit 0`, a scratch or
 * `git archive` copy, `probe gave …`.
 */
const EXECUTION_CLAIM_RE = new RegExp(
  [
    String.raw`${NEG}\bmeasured(?=[ \t]*[,.;:)(]|[ \t]+(?:in|on|against|with|over|across|through|under|at|by)\b)`,
    String.raw`\bI[ \t]+(?:ran|executed|measured|probed|reproduced|re-?ran|drove|fuzzed|re-derived)\b(?![ \t]+(?:nothing|none|no\b|anything))`,
    String.raw`\b(?:work|runs?|mutations?|probes?|tests?)[ \t]+(?:all[ \t]+)?ran[ \t]+(?:in|on|against|under)\b`,
    String.raw`\bprobes?[ \t]+(?:ran|run|gave|shows?|returned|printed)\b`,
    String.raw`${NEG}\bexecuted[ \t]*[:(]`,
    String.raw`\bred[ \t]*(?:→|->|-to-|[ \t]to[ \t])[ \t]*green\b[^\n]{0,12}?\b\d+[ \t]*/[ \t]*\d+`,
    String.raw`\b\d+[ \t]*/[ \t]*\d+[ \t]+(?:pass|passed|green)\b|\b\d+[ \t]+pass(?:ed)?[ \t]*[,/][ \t]*\d+[ \t]+fail`,
    String.raw`\bexit(?:ed)?[ \t]+(?:code[ \t]+)?\d{1,3}\b`,
    String.raw`\b(?:scratch|git[ \t]+archive)[ \t]+cop(?:y|ies)\b`,
  ].join("|"),
  "i",
);

/**
 * A report that says it ran NOTHING — "I ran nothing", "no code was run" —
 * vetoes the evidence rules (never the word itself,
 * which is v13's rule unchanged): one read-only report in the window says
 * "I ran nothing" and then lists "Measured arithmetic that no longer holds".
 * Not "read-only review": reviewers say it of the tree, and then run tests.
 */
const RAN_NOTHING_RE =
  /\bI[ \t]+(?:ran|executed|measured|ran[ \t]+and[ \t]+measured)[ \t]+nothing\b|\bI[ \t]+(?:did[ \t]+not|didn't)[ \t]+(?:run|execute)[ \t]+(?:anything|any[ \t]+code|the[ \t]+code)\b|\bno[ \t]+code[ \t]+was[ \t]+(?:run|executed)\b/i;

/** Does this report state or show that the review ran code? */
export function reportShowsExecution(report: string): boolean {
  if (EMPIRICAL_RE.test(report)) return true;
  if (RAN_NOTHING_RE.test(report)) return false;
  return EXECUTED_SECTION_RE.test(report) || EXECUTION_CLAIM_RE.test(report);
}

/**
 * What a reviewer's own transcript shows it DID (fix round 1): how many
 * `tool_use` blocks it issued, and how many were a Bash call that EXECUTES code
 * (`bashExecutes`). The `empirical` bit is read from this whenever the
 * transcript has any tool call at all; the prose rules are only the fallback
 * for a transcript with none (a legacy or foreign one).
 */
export interface ReviewerActivity {
  toolUses: number;
  executing: number;
}

/**
 * The programs whose invocation RUNS code: runtimes, test runners, build
 * tools, the clients a review drives a live system with, and the media tools
 * a capture pipeline's review probes it through (`ffmpeg`). Matched on the
 * basename of a segment's first word, after wrappers. Not `sqlite3` (fix
 * round 2): a reviewer reads data with it, which runs none of the changed code.
 * `actionlint` and `shellcheck` are in (v26): they check a workflow or a script
 * the way `tsc` checks TypeScript, and meadow-e2e-tests #365's reviewer ran
 * `actionlint` as its check.
 */
const EXECUTING_PROGRAMS = new Set(
  (
    "bun bunx npm npx pnpm pnpx yarn node deno tsx ts-node tsc vitest jest playwright playwright-cli " +
    "python python3 pytest uv uvx pip pip3 poetry ruby rake java javac mvn mvnw gradle gradlew kotlin kotlinc " +
    "go cargo rustc make swift dotnet curl wget http docker docker-compose podman psql mysql redis-cli " +
    "pwsh powershell k6 hyperfine ffmpeg ffprobe yt-dlp actionlint shellcheck"
  ).split(" "),
);
/**
 * ...and the ones that only READ, SEARCH, MOVE or ASK — what a read-only
 * review is made of. Named so a PATH-invoked first word (`./scripts/x.sh`,
 * `node_modules/.bin/tsc`) counts as executing unless its basename is one.
 */
const NON_EXECUTING_PROGRAMS = new Set(
  (
    "grep egrep fgrep rg ag ack cat less more head tail sed awk ls find fd wc sort uniq cut tr diff cmp comm " +
    "echo printf pwd cd pushd popd mkdir rmdir rm cp mv ln touch chmod chown stat file du df which type command " +
    "git gh jq yq tee test [ true false sleep date basename dirname realpath readlink env export set unset " +
    "source . wait kill pkill ps pgrep lsof open pbcopy pbpaste tar zip unzip gzip gunzip md5 md5sum shasum " +
    "base64 xxd od hexdump column nl paste join tree rsync scp plutil launchctl defaults mktemp " +
    "trash say osascript code history alias exit return read let local declare sqlite3"
  ).split(" "),
);
/**
 * Words that WRAP the command after them: `timeout 60 bun test`, `FOO=1 bun
 * x`, `xargs -I{} sh -c …`, and the shell keywords a compound command opens
 * with (`then python3 -c …`).
 */
const WRAPPER_RE =
  /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)|sudo|time|nice|nohup|exec|command|builtin|if|then|else|elif|do|while|until|caffeinate(?:[ \t]+-\w+)*|timeout(?:[ \t]+-\w+(?:[ \t]+\S+)?)*[ \t]+\S+|env(?:[ \t]+(?:-[uCS][ \t]+\S+|-\S+))*|xargs(?:[ \t]+(?:-[InPLsEd][ \t]+\S+|-\S+))*)[ \t]+/;

/**
 * An invocation that runs none of the changed code even though its program
 * could (fix round 2): a version or help probe, and a `python -c` / `node -e`
 * / `bun -e` one-liner, which reviewers use as a `jq` for JSON and files.
 */
const PROBE_ARGS_RE = /^(?:--version|-V|--help)(?:[ \t]|$)/;
const ONE_LINER_RE: Record<string, RegExp> = {
  python: /^(?:-\w+[ \t]+)*?-c(?:[ \t]|$)/,
  python3: /^(?:-\w+[ \t]+)*?-c(?:[ \t]|$)/,
  node: /^(?:-\S+[ \t]+)*?(?:-e|--eval|-p|--print)(?:[ \t]|$)/,
  bun: /^(?:-\S+[ \t]+)*?(?:-e|--eval|-p|--print)(?:[ \t]|$)/,
};
/**
 * A path invoked as a command is a program only when it looks like one: no
 * extension, or a script's. `/x/README.md` is not, wherever it stands.
 */
const EXECUTABLE_PATH_RE = /^(?:[^.]*|.*\.(?:sh|ts|js|py|mjs))$/;

/**
 * A shell command split into its simple commands, quote-aware: `;`, `&&`,
 * `||`, `|`, `&` and newlines separate only OUTSIDE quotes (a `grep -n
 * "a\|b"` pattern is one command), a heredoc's BODY is dropped (it is data
 * handed to the command that opened it), and every `$( … )` substitution is
 * returned as a command of its own.
 */
function shellSegments(command: string, out: string[] = [], depth = 0): string[] {
  let cur = "";
  let quote: "'" | '"' | null = null;
  let heredoc: string | null = null;
  let continued = false;
  const lines = command.split(/\r?\n/);
  const flush = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = "";
  };
  for (const line of lines) {
    if (heredoc !== null) {
      if (line.trim() === heredoc) heredoc = null;
      continue;
    }
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!;
      if (c === "$" && line[i + 1] === "(" && quote !== "'") {
        // A substitution: its body is a command, read on its own — inside
        // double quotes too (`"$(curl …)"`, fix round 2).
        let level = 0;
        let j = i + 1;
        for (; j < line.length; j++) {
          if (line[j] === "(") level++;
          else if (line[j] === ")" && --level === 0) break;
        }
        if (depth < 3) shellSegments(line.slice(i + 2, j), out, depth + 1);
        cur += "$()";
        i = j;
        continue;
      }
      if (quote) {
        if (c === "\\" && quote === '"') {
          cur += c + (line[i + 1] ?? "");
          i++;
          continue;
        }
        if (c === quote) quote = null;
        cur += c;
        continue;
      }
      if (c === "\\") {
        // A trailing `\` continues the command on the next line (fix round 2):
        // splitting there made every continued argument a "command".
        if (i === line.length - 1) {
          cur += " ";
          continued = true;
          break;
        }
        cur += c + line[i + 1]!;
        i++;
        continue;
      }
      if (c === "'" || c === '"') {
        quote = c;
        cur += c;
        continue;
      }
      if (c === ";" || c === "|" || c === "&") {
        flush();
        continue;
      }
      if (c === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
        const m = /^<<-?[ \t]*(['"]?)([\w.-]+)\1/.exec(line.slice(i));
        if (m) {
          heredoc = m[2]!;
          cur += m[0];
          i += m[0].length - 1;
          continue;
        }
      }
      cur += c;
    }
    if (continued) continued = false;
    else if (!quote) flush();
    else cur += "\n";
  }
  flush();
  return out;
}

/**
 * Whether the OUTER shell builds a `-c` string (v26): a `$(…)` or backtick in
 * its first word, or a script whose first word starts with a `$var` / `${…}`
 * expansion (`"$SNIPPET"`, `"$CMD --verbose"`, fix round 2). Never inside
 * single quotes, never escaped; a variable after literal script text (`'D='"$D"'; for
 * …'`, a77939c1; `"cat ${FILE}"`) leaves the script readable, so it is read
 * for what it carries.
 */
function buildsCommandString(arg: string): boolean {
  let quote: string | null = null;
  let literal = "";
  for (let i = 0; i < arg.length; i++) {
    const c = arg[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else literal += c;
    } else if (c === "\\") literal += arg[++i] ?? "";
    else if (c === '"') quote = quote ? null : '"';
    else if (c === "'" && !quote) quote = "'";
    else if (c === "`" || (c === "$" && arg[i + 1] === "(")) return true;
    else if (c === "$" && /[{\w@*]/.test(arg[i + 1] ?? "") && !/\S/.test(literal)) return true;
    else if (!quote && /\s/.test(c)) break;
    else literal += c;
  }
  return false;
}

/**
 * Does this Bash command EXECUTE code? Split by `shellSegments`; a segment
 * executes when its first word (after variable assignments and wrappers like
 * `timeout`, `env`, `xargs`) is in `EXECUTING_PROGRAMS`, or is a path whose
 * basename is not a known read-only tool (`./scripts/probe.sh`). `bash|sh|zsh
 * <file>` executes the file (`-n` is a syntax check and does not); `bash -c
 * '…'` and `ssh host '…'` are read for the command they carry, and a `-c`
 * string the outer shell builds (`buildsCommandString`) or an `eval` executes
 * (v26).
 */
export function bashExecutes(command: string, depth = 0): boolean {
  if (depth > 2) return false;
  for (const raw of shellSegments(command)) {
    let seg = raw.replace(/^[({!]+[ \t]*/, "");
    // Not 6: a server start blanks a dozen tokens before `bun run` (fix round 2).
    for (let i = 0; i < 64; i++) {
      const w = WRAPPER_RE.exec(seg);
      if (!w) break;
      seg = seg.slice(w[0].length);
    }
    const first = /^\S+/.exec(seg)?.[0];
    // A bare assignment (`B=/path`) runs nothing; its `$( … )` was split out.
    if (!first || /^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) continue;
    const word = first.replace(/^["']|["']$/g, "");
    const base = word.slice(word.lastIndexOf("/") + 1);
    const rest = seg.slice(first.length).trim();
    const unquote = (t: string) => t.trim().replace(/^(["'])([\s\S]*)\1$/, "$2");
    // `eval` runs whatever it is handed (fix round 2).
    if (base === "eval") return true;
    if (base === "bash" || base === "sh" || base === "zsh") {
      // `-c` with a BUILT string runs a script this read cannot see (v26):
      // #365's reviewer ran the gate's validation snippet as `bash -c "$(cat
      // val.sh)"`, whose carried command reads as a `cat`. A literal string is
      // read for the command it carries, so `xargs -I{} sh -c 'git show {} |
      // grep …'` stays a read (2 of the 5 reviews this flipped, measured).
      const c = /^(?:-\w*[ \t]+)*?-c[ \t]+([\s\S]+)$/.exec(rest);
      if (c) {
        if (buildsCommandString(c[1]!) || bashExecutes(unquote(c[1]!), depth + 1)) return true;
        continue;
      }
      if (/(?:^|\s)-n\b/.test(rest)) continue;
      if (/^(?:-\w+[ \t]+)*[^-\s<]/.test(rest)) return true;
      continue;
    }
    if (base === "ssh") {
      const remote = /^(?:-\w+(?:[ \t]+[^-\s]\S*)?[ \t]+)*\S+[ \t]+([\s\S]+)$/.exec(rest);
      if (remote && bashExecutes(unquote(remote[1]!), depth + 1)) return true;
      continue;
    }
    if (EXECUTING_PROGRAMS.has(base)) {
      if (PROBE_ARGS_RE.test(rest) || ONE_LINER_RE[base]?.test(rest)) continue;
      return true;
    }
    if (
      word.includes("/") &&
      /^[\w.~/${}-]+$/.test(word) &&
      base &&
      !NON_EXECUTING_PROGRAMS.has(base) &&
      EXECUTABLE_PATH_RE.test(base)
    ) {
      return true;
    }
  }
  return false;
}

/** One transcript entry's contribution to `ReviewerActivity`. */
export function addReviewerActivity(acc: ReviewerActivity, entry: unknown): void {
  const obj = entry as any;
  if (obj?.type !== "assistant") return;
  const content = obj?.message?.content;
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (block?.type !== "tool_use") continue;
    // The handback is the delivery of the report, not something the review DID.
    if (block.name === "SubagentHandback") continue;
    acc.toolUses++;
    if (block.name === "Bash" && typeof block.input?.command === "string") {
      if (bashExecutes(block.input.command.slice(0, MAX_MARKER_TEXT_LEN))) acc.executing++;
    }
  }
}

/**
 * `ReviewerActivity` over a whole transcript's text. Only lines that can hold
 * a tool call are parsed, so a long transcript costs one scan for the marker.
 */
export function reviewerActivityOf(text: string): ReviewerActivity {
  const acc: ReviewerActivity = { toolUses: 0, executing: 0 };
  for (const line of text.split("\n")) {
    if (!line.includes('"tool_use"') || isApiRequestLine(line)) continue;
    try {
      addReviewerActivity(acc, JSON.parse(line));
    } catch {
      // A torn last line is not a tool call.
    }
  }
  return acc;
}

/**
 * The `empirical` bit of a verdict row: what the reviewer DID when its
 * transcript records any tool call, else what the report says (fix round 1).
 * The launch prompt's angle is no longer read: "Empirical review is NOT your
 * job" set it as surely as "EMPIRICAL review of …" did.
 */
function reviewRanCode(report: string, activity: ReviewerActivity | undefined): boolean {
  if (activity && activity.toolUses > 0) return activity.executing > 0;
  return reportShowsExecution(report);
}

// --- Extraction ------------------------------------------------------------

/**
 * Per-file scanner state the pipeline extractor reads and maintains, alongside
 * the open skill spans the scanner already carries.
 *
 * `pendingMerges` is how `merge-ok` is recognised at all, and the alternative is
 * measured: a tool_result carries NO reference to the command that produced it,
 * and gh's own success line never reaches the transcript (see the merge
 * paragraph of `PIPELINE_CORPUS_MEASURED`). So the id of the merge command is
 * remembered when it is seen, and the result half is emitted only for a
 * tool_result that claims one of those ids — no merge-shaped guessing over the
 * other 19,000 tool results in that sample.
 *
 * ACROSS SCAN INCREMENTS SINCE v15 (round-11 R11-3). Through v14 the map lived
 * for one read of one file, so a merge command and its result that fell on
 * either side of an increment lost the pairing. On the mini, which reads the
 * laptop's trees as rsync lands them, that is not rare: muninn #571 and
 * claude-usage #217 each printed their own squash commit and read
 * `merge-unconfirmed`, and so ungated. An append-resume read now seeds the map
 * from the STORE (`PipelineEventStore.pendingMergeCommands`: the session's
 * merge commands with no `merge-ok` row yet), so the result half pairs in
 * whichever increment it lands. The store rather than a cursor column, because
 * the rows already carry every field the pairing needs, and a restart between
 * the two halves is covered too.
 */
export interface PipelineScanState {
  /** tool_use_id -> the merge command's PR number, repo and landed evidence. */
  pendingMerges: Map<string, PendingMerge>;
  /**
   * A merge command that ran in the BACKGROUND (v27), by task id: its
   * tool_result is only `Command running in background with ID: <task>`. Its
   * outcome comes from later reads of `tasks/<task>.output` and from the
   * harness's `<task-notification>`. It stays here for the whole session, and
   * every read records evidence: the view resolves the outcome order-free
   * (`pipeline_merge_event`), so no read has to be the last one.
   */
  backgroundMerges: Map<string, PendingMerge & { toolUseId: string }>;
  /** tool_use_id of a call that reads a background merge's output -> its task id. */
  outputReads: Map<string, string>;
  /**
   * Seeds `outputReads` from the file's head, once, on an append-resume read
   * with background merges: called only when a result this read cannot pair
   * bears merge evidence, so an output read whose tool_use an earlier
   * increment held still pairs.
   */
  seedOutputReads?: () => void;
  /**
   * What the session said earlier about WHICH repo a PR number lives in (v19,
   * round-12 R12-1) — read by a `squash-composed` row whose own command names
   * no repo. See `RepoHint` and `composedRepo`.
   */
  repoHints: RepoHint[];
  /**
   * The part of the file BEFORE this read, for an append-resume read (v19):
   * called at most once, by the first composition or merge that needs a hint,
   * so the Skill call, `gh pr view`, `gh pr create` or `pr-link` line an
   * earlier increment carried is still seen. `readHeadHints` reads it. Absent on a whole-file read.
   */
  priorText?: () => string;
  /**
   * tool_use ids of the Bash calls that ran `gh pr create` and whose result
   * has not been read yet (v38): the result names the PR, and with it the
   * repo. See `RepoHint`'s `created`.
   */
  createCalls: Set<string>;
  /**
   * `git branch -m` calls whose result has not been read yet, by tool_use id
   * (v41 fix round 1 F1): their result mints `branch-rename-ok` when every
   * rename in the call ran (`renameResultRan`, fix round 2).
   */
  pendingRenames: Map<string, PendingRename[]>;
  /**
   * On an append-resume read whose head is still unread: `created` hints of
   * results whose call this read has not seen, by tool_use id (v38). A
   * `gh pr create` whose command and result fall on either side of the
   * increment pairs when the head is read (`readHeadHints`).
   */
  orphanCreated: Map<string, RepoHint>;
}

/**
 * One statement of where PR `prs` lives, from the session's own tool calls:
 *
 * - `skill`: a `/squash-pr-message` Skill invocation's args — the PR URL
 *   (`https://github.com/example-org/meadow-api/pull/3523`, session f8bed36a), an
 *   `owner/repo#N`, or an absolute checkout path beside the number.
 * - `view`: a `gh pr view <N>` whose own segment names the repo (`-R`, a URL)
 *   or ran after a `cd <repo>`; since v31 also any other `gh pr <verb> <N>`
 *   whose own segment names it (`gh pr edit 372 -R example-org/meadow-e2e-tests`).
 * - `compose`: an earlier composition of the same PR that one of the other
 *   sources keyed (fix round 1) — see `composedRepo`.
 * - `created`: the PR URL in the result of a Bash call that ran `gh pr create`
 *   (v38, round-19 D3). gh prints the repo it opened the PR in, so this is the
 *   checkout's remote as the transcript holds it, on a host with no such
 *   checkout (for a fork, the repo the PR is in, not `origin`).
 * - `linked`: a `pr-link` line (v38), which Claude Code writes into the main
 *   transcript for a PR the session's tools, a subagent's included, printed.
 *   The only trace there of a PR a subagent created: of 298 linked PRs in the
 *   laptop's transcripts of the 30 days to 2026-11-16, 129 were created by a
 *   subagent and 108 by the session itself. The other 61 it had only viewed,
 *   edited, merged or seen named.
 *
 * `created` and `linked` name a merge's repo too, which no other hint does, and
 * have no time window. They only CORRECT a key (`sessionPrRepo`), and `linked`
 * never a merge's key that is a checkout the command stood in (`mergeRepo`).
 */
export interface RepoHint {
  sessionId: string | null;
  source: "skill" | "view" | "compose" | "created" | "linked";
  prs: Set<number>;
  repo: string;
  ms: number;
  /** A `view` hint's `gh pr` verb: only `view` itself may override a checkout cwd (`composedRepo`). */
  verb?: string;
}

/**
 * How far before a composition a hint may be and still name its repo —
 * `PIPELINE_ASSOC_WINDOW_SEC`, the ledger's own window. The skill composes the
 * message within seconds of being called (13:51:23 → 13:52:05 in f8bed36a).
 * A `view` hint takes the same window since fix round 1: unbounded, a `gh pr
 * view` of another repo's PR with the same number hours earlier keyed the
 * composition.
 */
const HINT_WINDOW_MS = 1200 * 1000;

/**
 * A stored merge command with no `merge-ok` yet — what an APPEND-RESUME read
 * seeds `PipelineScanState.pendingMerges` with (v15), so the pairing survives
 * the scan increment it used to die at. See `PipelineEventStore.pendingMergeCommands`.
 */
export interface PendingMergeCommand {
  toolUseId: string;
  prNumber: number | null;
  repo: string | null;
  /** The stored command window — the seed re-derives `landedExpectation` from it. */
  quote?: string;
  /** The `merge-bg` row's quote when the merge ran in the background (v27): it names the task. */
  bgQuote?: string | null;
  /** The `verb-flags` row's quote (fix round 1): the verb's flags, persisted at command time. */
  flags?: string | null;
  /** The merge-cmd row's `markers_version`: below 27 (or absent), the quote re-read applies. */
  markersVersion?: number | null;
}

/** One merge command awaiting its result — see `PipelineScanState.pendingMerges`. */
export interface PendingMerge {
  prNumber: number | null;
  repo: string | null;
  landed: LandedExpectation | null;
  /** `--auto` or an enqueue/auto-merge mutation: success is `merge-queued` (v27). */
  enqueue?: boolean;
  /** A `gh api` verb: `API_FAILURE_RE` applies (v27). */
  api?: boolean;
}

/**
 * `landedExpectation` re-read off a STORED merge-cmd quote, for the seed. The
 * quote is `outside` (bodies already cut) or a 512-byte window of it: a window
 * that may have lost its end cannot say the command ENDS in `git log -1`, and a
 * window the lexer cannot follow yields nothing — a failure phrase then vetoes.
 * "May have lost its end" is the ledger's own rule (`quoteMayBeTruncated`, fix
 * round 2): the cut backs off to a character boundary, so a window cut through
 * `æ` is 511 bytes, and `>= 512` read it as whole.
 */
function landedFromQuote(q: string, legacy: boolean): LandedExpectation | null {
  const { r, v } = seedReading(q, legacy);
  if (!v || v.kind !== "pr-merge") return null;
  const landed = landedExpectation(r.outside, v.verbAt, r.view);
  if (landed && quoteMayBeTruncated(q)) {
    return landed.subject ? { subject: landed.subject, logLast: false } : null;
  }
  return landed;
}

/**
 * A stored `branch-rename` row still waiting for its result (fix round 2):
 * its `repo` (`<old>:<new>…`) and its quote, which carries the command
 * context (`renameContextTag`).
 */
export interface PendingRenameRow {
  toolUseId: string;
  repo: string | null;
  quote: string | null;
}

function seedRenames(rows: Iterable<PendingRenameRow>): Map<string, PendingRename[]> {
  const out = new Map<string, PendingRename[]>();
  for (const r of rows) {
    const colon = r.repo ? r.repo.indexOf(":") : -1;
    if (!r.repo || colon < 1) continue;
    const space = r.repo.indexOf(" ", colon);
    const to = space < 0 ? r.repo.slice(colon + 1) : r.repo.slice(colon + 1, space);
    const list = out.get(r.toolUseId) ?? [];
    list.push({ from: r.repo.slice(0, colon), to, ctx: renameContextFromQuote(r.quote) });
    out.set(r.toolUseId, list);
  }
  return out;
}

/**
 * A fresh per-file state, one per read — seeded with the merge commands an
 * earlier increment stored unpaired, when the read resumes mid-file.
 */
export function newPipelineScanState(
  seed: Iterable<PendingMergeCommand> = [],
  priorText?: () => string,
  renameSeed: Iterable<PendingRenameRow> = [],
): PipelineScanState {
  const pendingMerges: PipelineScanState["pendingMerges"] = new Map();
  const backgroundMerges: PipelineScanState["backgroundMerges"] = new Map();
  for (const m of seed) {
    // A row extracted before v27 has no flags row; only it takes the re-read.
    const legacy = !m.flags && (m.markersVersion ?? 0) < 27;
    // The persisted flags (v27 fix round 1) and, since v32, the landed
    // expectation (#256): a 512-byte window can lose `--auto` past a long
    // `--body`, or start inside a quote and lose the merge's own `--subject`.
    // A v32 row never reads its quote; a v27–v31 row reads it for `landed`
    // only, without the re-read.
    const f = m.flags ? readVerbFlags(m.flags) : null;
    const pending: PendingMerge = {
      prNumber: m.prNumber,
      repo: m.repo,
      landed: f && f.landed !== undefined ? f.landed : m.quote ? landedFromQuote(m.quote, legacy) : null,
      ...(f
        ? { enqueue: f.enqueue, api: f.api }
        : m.quote
          ? verbFlagsFromQuote(m.quote, legacy)
          : {}),
    };
    const task = m.bgQuote ? BACKGROUND_RESULT_RE.exec(m.bgQuote)?.[1] : undefined;
    if (task) backgroundMerges.set(task, { ...pending, toolUseId: m.toolUseId });
    else pendingMerges.set(m.toolUseId, pending);
  }
  // The head is read at most once, by whichever consumer asks first.
  let head: string | undefined;
  const prior = priorText ? () => (head ??= priorText()) : undefined;
  const outputReads = new Map<string, string>();
  const state: PipelineScanState = {
    pendingMerges,
    backgroundMerges,
    outputReads,
    repoHints: [],
    ...(prior ? { priorText: prior } : {}),
    createCalls: new Set(),
    orphanCreated: new Map(),
    pendingRenames: seedRenames(renameSeed),
  };
  if (prior && backgroundMerges.size) {
    state.seedOutputReads = () => seedOutputReads(prior(), [...backgroundMerges.keys()], outputReads);
  }
  return state;
}

/**
 * The verb facts a seed re-derives off a STORED merge-cmd quote, as `landed`
 * is. A window the lexer cannot follow falls back to the mutation name, which
 * sits inside the quoted query the window centres on.
 */
function verbFlagsFromQuote(q: string, legacy: boolean): Pick<PendingMerge, "enqueue" | "api"> {
  const { v } = seedReading(q, legacy);
  if (!v) return { enqueue: /\b(?:enqueuePullRequest|enablePullRequestAutoMerge)\b/.test(q) };
  return { enqueue: v.enqueue, api: v.kind !== "pr-merge" };
}

/**
 * The `verb-flags` quote for a verb: its non-default flags, space-joined, or
 * `plain` (fix round 2: every v27 merge-cmd has the row, so the seed never
 * re-reads a v27 quote, whose re-read found a `--body` text's verb). An API
 * verb's quote also carries every PR node id the WHOLE command names (v31 fix
 * round 1): the merge-cmd quote is a 512-byte window, and an id past it could
 * not resolve the row (`resolveNodeIdMerges`). Since v32 (#256) a second line,
 * `landed <JSON>`, carries the landed expectation (`null` when there is none):
 * the window can open inside a quoted span and lose the merge's own
 * `--subject`, so the seed reads this line instead.
 */
function verbFlagsQuote(v: MergeVerb, command: string, landed: LandedExpectation | null): string {
  const flags = [v.kind !== "pr-merge" ? "api" : "", v.enqueue ? "enqueue" : ""].filter(Boolean);
  if (v.kind !== "pr-merge") flags.push(...prNodeIdsIn(command));
  const head = truncateMessageText(flags.length ? flags.join(" ") : "plain", PIPELINE_QUOTE_MAX_BYTES);
  return `${head}\nlanded ${JSON.stringify(landed)}`;
}

/**
 * A `verb-flags` quote, read: its flags line token by token (a node id may hold
 * `-api-`), and its landed line when the row is v32 or later (`undefined`
 * before, so the seed falls back to the quote).
 */
function readVerbFlags(q: string): { enqueue: boolean; api: boolean; landed?: LandedExpectation | null } {
  const [head = "", ...rest] = q.split("\n");
  const tokens = new Set(head.split(/\s+/));
  const out = { enqueue: tokens.has("enqueue"), api: tokens.has("api") };
  const line = rest.find((l) => l.startsWith("landed "));
  if (line === undefined) return out;
  let landed: LandedExpectation | null = null;
  try {
    const j = JSON.parse(line.slice("landed ".length));
    if (j && typeof j === "object" && typeof j.logLast === "boolean") {
      landed = { subject: typeof j.subject === "string" ? j.subject : null, logLast: j.logLast };
    }
  } catch {
    landed = null;
  }
  return { ...out, landed };
}

/**
 * A stored merge-cmd quote, lexed for the seed, and its first verb. A cut
 * window ends wherever the cap fell, often inside a `--body "…`: that open
 * quote is the cut's, not a line the shell rejected, so it is read without
 * `lexCommand`'s cut. A window whose 64-byte lead STARTS inside a quoted span
 * (example-org/meadow-e2e-tests #245's opens with `EOF'`) blanks the verb; then
 * (fix round 1), for a `legacy` row only (extracted before v27, no flags
 * row), the window is re-read from just past each quote character in turn,
 * and the first read that finds a verb is the one. A v27 row is not re-read
 * (fix round 2): the re-read finds a verb in a `--body` text.
 */
function seedReading(q: string, legacy: boolean): { r: ShellReading; v: MergeVerb | undefined } {
  const read = (t: string) => (quoteMayBeTruncated(q) ? lexShell(t, false) : lexCommand(t, false));
  const r = read(q);
  const v = mergeVerbs(r)[0];
  if (v || !legacy) return { r, v };
  for (let k = 0; k < q.length; k++) {
    if (q[k] !== "'" && q[k] !== '"') continue;
    const r2 = read(q.slice(k + 1));
    const v2 = mergeVerbs(r2)[0];
    if (v2) return { r: r2, v: v2 };
  }
  return { r, v };
}

/** Whether a tool call's input names background task `task` — its output file or its id. */
const readsTask = (input: string, task: string) => input.includes(`${task}.output`) || input.includes(`"${task}"`);

/** `outputReads` for the tool calls in `text` (a transcript head) that read one of `tasks`. */
function seedOutputReads(text: string, tasks: string[], out: Map<string, string>): void {
  for (const line of text.split("\n")) {
    if (isApiRequestLine(line)) continue;
    if (!line.includes('"tool_use"') || !tasks.some((t) => line.includes(t))) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const content = obj?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type !== "tool_use" || typeof block.id !== "string") continue;
      const input = JSON.stringify(block.input ?? {});
      const task = tasks.find((t) => readsTask(input, t));
      if (task) out.set(block.id, task);
    }
  }
}

/** A trimmed quote, cut the same way the searchable-text sink cuts its corpus. */
const quote = (s: string) => truncateMessageText(s.trim(), PIPELINE_QUOTE_MAX_BYTES);

/**
 * A FENCE line — three or more backticks, optionally indented, with nothing but
 * an info string after them. It toggles fenced state and resets the parity run,
 * because a fence's own width is not a parity signal: a THREE-backtick fence
 * reads correctly by accident (3 is odd) and a FOUR-backtick one reads as
 * nothing at all, its opener and closer cancelling so that every line between
 * them counts as ordinary prose. That is a proven paste shape — the same R6-3
 * statement, fenced wide so its inner backticks survive.
 */
const FENCE_LINE_RE = /^[ \t]{0,3}`{3,}[^`]*$/;

/**
 * Backticks in `s`. Their PARITY before a match is the third quotation guard
 * (v7, with `PHRASE_TAIL` and `clauseRe`): an odd count means the match sits
 * inside a markdown code SPAN, and a gate phrase inside one is PASTED, not
 * stated. Fenced BLOCKS are `FENCE_LINE_RE`'s half of the same job.
 *
 * Counted across the whole prose rather than per line, because the spans that
 * matter wrap: the corpus's three new false positives are a session pasting the
 * R6-3 statement into its own report, twice inside an inline span whose opening
 * backtick is on an earlier line. Measured over the corpus, the guard costs 0
 * real events and takes exactly those three; the failure mode it accepts is a
 * message with an unbalanced backtick, which suppresses gates after it (until
 * the next fence line, which resets the run).
 */
function countTicks(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 96) n++;
  return n;
}

/**
 * The 512 bytes of `text` AROUND the match at character offset `at`.
 *
 * Cutting from byte 0 is what a quote of a LINE wants and what a quote of a
 * COMMAND does not: real merges hang off the end of a 4 KB compound command, and
 * 42 of 211 quotes taken from the front did not contain the merge verb at all —
 * a quote column whose job is "show me what matched" showing everything but.
 */
function quoteAround(text: string, at: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= PIPELINE_QUOTE_MAX_BYTES) return quote(text);
  const matchByte = Buffer.byteLength(text.slice(0, at), "utf8");
  let start = Math.max(
    0,
    Math.min(matchByte - PIPELINE_QUOTE_LEAD_BYTES, buf.length - PIPELINE_QUOTE_MAX_BYTES),
  );
  // Never start mid-codepoint; `truncateMessageText` handles the far end.
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return quote(buf.subarray(start).toString("utf8"));
}

/**
 * ONE READING OF A COMMAND (v15 fix round 1): what is OUTSIDE heredoc bodies,
 * the bodies, and the VERB VIEW — all from one walk of one lexer.
 *
 * `outside` is where a command RUNS, so it is the only place a merge or a
 * CI-paused statement may be found: `cat > plan.md <<'EOF' … gh pr merge 113 …
 * EOF` is a file write. The bodies are the only place a squash SUBJECT may be
 * found. `view` is `outside` with every quoted span, comment and escaped
 * character blanked, LENGTH PRESERVED, so an offset in it indexes `outside`;
 * the merge verb and `subjectPrNumber`'s scope gate are read on it. `code`
 * blanks comments only, for `mergeRepo`'s `cd` search, which reads quoted paths.
 *
 * WHY ONE WALK. Through v15's first cut the verb was read on a second mask
 * that knew no comments, escapes or `$'…'`; where the two disagreed, an
 * apostrophe the lexer skipped paired with the `'` of `--body "$(cat <<'EOF'`
 * and blanked a real merge (aksje-trader #23: `# … gh doesn't duplicate it`).
 */
interface ShellReading {
  outside: string;
  view: string;
  code: string;
  /** `tabs`: the opener was `<<-`, so bash strips each body line's leading tabs. */
  bodies: { opener: string; body: string[]; tabs: boolean }[];
  /** Offsets (in `outside`) of the newlines inside a quote: no command starts after one. */
  quotedNl: Set<number>;
  /**
   * The directory the command ran in when its call states one: an opencode
   * bash part's `workdir` (v35, `bashWorkdir`). `cdRepo` reads it as the
   * shell's starting directory.
   */
  workdir?: string;
}

/**
 * A Bash block's own working directory: `input.workdir`, absolute, which
 * opencode's bash tool carries (`readOpencodePipeline` passes it whenever it
 * is absolute, the cwd included: a relative `cd` resolves against it).
 * Claude Code's Bash input has no such field.
 */
function bashWorkdir(block: any): string | undefined {
  const w = block?.input?.workdir;
  if (typeof w !== "string" || !w.startsWith("/")) return undefined;
  return w.replace(/\/+$/, "") || "/";
}

/** `lexCommand` of a Bash block's command, with the block's `workdir`. */
function lexBashBlock(block: any, command: string): ShellReading {
  const reading = lexCommand(command);
  const workdir = bashWorkdir(block);
  return workdir ? { ...reading, workdir } : reading;
}

/**
 * The reading, as the SHELL reads a command it would reject (fix round 2).
 *
 * A quote left open at the end is a syntax error, and the shell runs nothing
 * from the line that opened it: `bash -c "echo don't && echo RAN"` exits 2
 * and prints only the error. So the view and the `cd` view keep the lines
 * BEFORE that line and blank the rest, which is where a verb may still be
 * found. Round 1's recovery (a contraction is a literal, then one open quote
 * at a time) minted merges the shell never ran; strict lexing leaves a quote
 * open in 0 of 1,311 laptop and 0 of 396 mini merge-bearing commands.
 * `heredocs: false` reads a text whose bodies are already gone.
 */
function lexCommand(command: string, heredocs = true): ShellReading {
  const r = lexShell(command, heredocs);
  if (r.openLine === null) return r;
  const cut = (text: string) =>
    text
      .split("\n")
      .map((l, i) => (i < r.openLine! ? l : " ".repeat(l.length)))
      .join("\n");
  return { ...r, view: cut(r.view), code: cut(r.code) };
}

/**
 * The walk. Quotes: `'…'` (no escapes), `"…"` and `$'…'` (backslash escapes),
 * with `$(…)` inside double quotes a fresh unquoted context (`--body "$(cat
 * <<'EOF'` is a real heredoc, and the dominant squash shape). Outside quotes: a
 * backslash escapes the next character, `#` at a word start comments out the
 * rest of the line, `<<<` is a herestring, and `<<WORD` opens a heredoc whose
 * body lines are cut out and never lexed. The state carries ACROSS lines,
 * because a quoted string may span them.
 */
function lexShell(command: string, heredocs: boolean): ShellReading & { openLine: number | null } {
  const lines = command.split("\n");
  // `line`: the index in `outside` of the line that opened the context.
  const stack: { kind: string; line: number }[] = [];
  const outside: string[] = [];
  const view: string[] = [];
  const code: string[] = [];
  const bodies: ShellReading["bodies"] = [];
  const quotedNl = new Set<number>();
  // Quote entries on the stack (not `(`), so a line's end asks in O(1).
  let quotes = 0;
  let pos = 0;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const at = outside.length;
    const delims: { word: string; tabs: boolean }[] = [];
    let v = "";
    let c2 = "";
    let k = 0;
    // `ch` chars copied to `code`, and to `view` blanked when `blank`.
    const take = (n: number, blank: boolean) => {
      const s = line.slice(k, k + n);
      c2 += s;
      v += blank ? " ".repeat(s.length) : s;
      k += s.length;
    };
    while (k < line.length) {
      const c = line[k]!;
      const top = stack.at(-1)?.kind;
      if (top === "'" || top === "$'") {
        if (top === "$'" && c === "\\") take(2, true);
        else {
          if (c === "'") {
            stack.pop();
            quotes--;
          }
          take(1, true);
        }
        continue;
      }
      if (top === '"') {
        if (c === "\\") take(2, true);
        else if (c === '"') {
          stack.pop();
          quotes--;
          take(1, true);
        } else if (c === "$" && line[k + 1] === "(") {
          stack.push({ kind: "(", line: at });
          take(2, true);
        } else take(1, true);
        continue;
      }
      // Unquoted: the top level, or inside `$(…)` / `(…)` — blanked in the
      // view when that context sits inside a double quote.
      const inQuote = stack.some((s) => s.kind === '"');
      if (c === "\\") {
        take(2, true);
      } else if (c === "'" || c === '"') {
        stack.push({ kind: c === "'" && line[k - 1] === "$" ? "$'" : c, line: at });
        quotes++;
        take(1, true);
      } else if (c === "(") {
        stack.push({ kind: "(", line: at });
        take(1, inQuote);
      } else if (c === ")") {
        if (top === "(") stack.pop();
        take(1, inQuote);
      } else if (c === "#" && (k === 0 || /[\s;&|(]/.test(line[k - 1]!))) {
        // A comment runs to the end of the line: blanked in BOTH views.
        v += " ".repeat(line.length - k);
        c2 += " ".repeat(line.length - k);
        k = line.length;
      } else if (c === "<" && line[k + 1] === "<") {
        if (line[k + 2] === "<") {
          take(3, inQuote); // `<<<` is a herestring
          continue;
        }
        HEREDOC_OPEN_RE.lastIndex = k;
        const m = HEREDOC_OPEN_RE.exec(line);
        if (m && heredocs) delims.push({ word: (m[1] ?? m[3])!, tabs: m[0][2] === "-" });
        take(m ? m[0].length : 2, inQuote);
      } else take(1, inQuote);
    }
    outside.push(line);
    view.push(v);
    code.push(c2);
    if (quotes > 0) quotedNl.add(pos + line.length);
    pos += line.length + 1;
    i++;
    // The body lines of every delimiter this line opened, in the order bash
    // consumes them; the terminator line is neither body nor command. The
    // terminator is the delimiter ALONE on its line, as bash reads it: `<<-`
    // strips leading tabs first, and nothing strips spaces or trailing blanks
    // (fix round 2; an indented `  EOF` under `<<EOF` is body).
    for (const { word, tabs } of delims) {
      const body: string[] = [];
      while (i < lines.length && (tabs ? lines[i]!.replace(/^\t+/, "") : lines[i]!) !== word) {
        body.push(lines[i++]!);
      }
      i++;
      bodies.push({ opener: line, body, tabs });
    }
  }
  // The OUTERMOST quote left open: the shell rejects the command from its line.
  const openLine = stack.find((s) => s.kind !== "(")?.line ?? null;
  return { outside: outside.join("\n"), view: view.join("\n"), code: code.join("\n"), bodies, quotedNl, openLine };
}

/**
 * Does this heredoc PUBLISH its body into the pipeline, rather than write it to
 * a file? `gh pr create --body "$(cat <<'EOF' …)"` and `pbcopy <<'EOF'` are the
 * session saying a thing; `cat > docs/ingest.md <<'EOF'` is the session editing
 * a document that happens to quote the rule, which is the same
 * editing-the-rules class the Read/Edit/Write block gate closes.
 *
 * The distinction is only consulted for `ci-paused`, the one marker whose
 * mandated form is a sentence that gets composed into PR bodies and handoff
 * briefs. Measured over the corpus: 3 Bash commands carry the phrase at all and
 * all 3 are publishing heredocs.
 */
const PUBLISHING_HEREDOC_RE = /\b(?:pbcopy|gh)\b/;

/** Whether a heredoc's opener publishes its body — see `PUBLISHING_HEREDOC_RE`. */
const isPublishing = (h: { opener: string }) => PUBLISHING_HEREDOC_RE.test(h.opener);

/**
 * `-R owner/repo` / `--repo=owner/repo` — the repo the command names outright.
 *
 * READ FROM ONE `gh pr` SEGMENT, never from the whole command (v19, round-12
 * R12-1). example-org/meadow-muninn #5 merged as `cd …/muninn-cloud && gh pr merge 5
 * … && gh workflow run deploy.yml -R example-org/meadow-muninn`, and the flag of the
 * LATER command keyed the merge — right repo by luck, wrong key, so the row
 * split from its siblings #3, #4 and #6. See `ghPrSegmentEnd`.
 */
const GH_REPO_FLAG_RE = /(?:^|\s)(?:-R|--repo)(?:[= ]\s*)['"]?([\w.-]+\/[\w.-]+)/;

/** A PR URL, `https://github.com/<owner>/<repo>/pull/<n>`. Global: read with `matchAll`. */
const GH_PR_URL_RE = /\bgithub\.com\/([\w.-]+\/[\w.-]+?)\/pull\/(\d+)\b/g;

/** `-R` / `--repo` as a word of its own — matched on the VIEW, read on the code. */
const GH_REPO_FLAG_WORD_RE = /(?:^|\s)(?:-R|--repo)(?=[=\s]|$)/;

/**
 * Where the `gh pr …` invocation starting at `at` ends: the first unquoted
 * command separator after it (`&&`, `||`, `;`, `|`, `&`, a newline), read on
 * the lexer's VIEW so a separator inside a quoted `--body` does not end it.
 *
 * A newline after an odd run of backslashes is a LINE CONTINUATION, not a
 * separator (fix round 1): `gh pr merge 5 \` with `-R acme/x --squash` on
 * the next line is one command, and ending the segment at the newline lost its
 * `-R`.
 */
function ghPrSegmentEnd(reading: Pick<ShellReading, "view" | "code">, at: number): number {
  const re = /[;&|\n]/g;
  re.lastIndex = at;
  for (let m = re.exec(reading.view); m; m = re.exec(reading.view)) {
    if (m[0] === "\n") {
      let slashes = 0;
      while (reading.code[m.index - 1 - slashes] === "\\") slashes++;
      if (slashes % 2 === 1) continue;
    }
    return m.index;
  }
  return reading.view.length;
}

/**
 * The `owner/repo` one `gh pr` segment names, by `-R` or by a PR URL for `pr`,
 * or null.
 *
 * BOTH ARE FOUND ON THE VIEW (fix round 1), where every quoted span is blank:
 * `gh pr merge 12 --subject "Revert https://github.com/acme/other/pull/2 (#12)"`
 * named `acme/other` through its own subject. The `-R` VALUE is then read off
 * the code at the flag's offset, so a quoted `-R "acme/x"` still counts. A URL
 * must ALSO name the merged PR: a URL for another PR is a reference, never the
 * repo this one lives in. The one quoted URL that counts is the segment's
 * first argument (`positionalPrUrl`, fix round 2), which names the PR itself.
 */
function segmentSlug(
  reading: Pick<ShellReading, "view" | "code">,
  at: number,
  pr: number | null,
): string | null {
  const end = ghPrSegmentEnd(reading, at);
  const view = reading.view.slice(at, end);
  // A PR URL argument outranks `-R` (#247 fix round 1): gh merges the PR the
  // URL names, in the URL's repo, whatever `-R` says.
  const arg = positionalPrUrl(reading.code.slice(at, end));
  if (arg && (pr === null || arg.pr === pr)) return arg.slug;
  const flag = GH_REPO_FLAG_WORD_RE.exec(view);
  if (flag) {
    const value = GH_REPO_FLAG_RE.exec(reading.code.slice(at + flag.index, end));
    if (value) return value[1]!;
  }
  if (pr !== null) for (const m of view.matchAll(GH_PR_URL_RE)) if (Number(m[2]) === pr) return m[1]!;
  return null;
}

/**
 * The PR URL that IS a `gh pr <verb>` segment's PR argument, quoted or not
 * (fix round 2): `gh pr merge "https://github.com/acme/widget/pull/5"`. Read
 * on the CODE, because the view blanks the quotes. For every verb it is the
 * argument right after the verb; for `merge` it is the first POSITIONAL
 * argument, after any flags (v25, #244): `gh pr merge --squash "<url>"` and
 * its unquoted form named neither repo nor PR. A flag's VALUE is never the
 * argument (`MERGE_VALUE_FLAGS`), so a URL inside a `--subject`/`--body`
 * still names nothing.
 */
function positionalPrUrl(segment: string): { slug: string; pr: number } | null {
  const head = /^gh\s+pr\s+([a-z-]+)/.exec(segment);
  if (!head) return null;
  const flagsFirst = head[1] === "merge";
  const words = shellWords(segment.slice(head[0].length));
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (flagsFirst && w.length > 1 && w.startsWith("-")) {
      if (MERGE_VALUE_FLAGS.has(w)) i++;
      continue;
    }
    const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)\/pull\/(\d+)(?:[/?#]\S*)?$/.exec(w);
    return m ? { slug: m[1]!, pr: Number(m[2]) } : null;
  }
  return null;
}

/** The `gh pr merge` flags that take the next word as their value. `--flag=value` is one word. */
const MERGE_VALUE_FLAGS = new Set([
  "-t", "--subject", "-b", "--body", "-F", "--body-file", "-R", "--repo",
  "--match-head-commit", "-A", "--author-email",
]);

/**
 * A command segment's words, quotes removed — enough of the shell's word
 * splitting for `positionalPrUrl`: single and double quotes, backslash
 * escapes, and line continuations. Expansions stay literal text.
 */
function shellWords(text: string): string[] {
  const out: string[] = [];
  const re = /(?:"(?:[^"\\]|\\[\s\S])*"?|'[^']*'?|\\[\s\S]|[^\s"'\\])+/g;
  for (const m of text.replace(/\\\r?\n/g, " ").matchAll(re)) {
    out.push(
      m[0].replace(/"((?:[^"\\]|\\[\s\S])*)"?|'([^']*)'?|\\([\s\S])/g, (_, dq, sq, esc) =>
        dq !== undefined ? dq.replace(/\\(["\\$`])/g, "$1") : sq !== undefined ? sq : esc,
      ),
    );
  }
  return out;
}

/**
 * `gh pr <verb> …` at command position, for every verb. Global: read with `matchAll` over a lexer VIEW.
 */
const GH_PR_VERB_RE = /(?:^|[\n;&|(`{]|\b(?:then|do|else)[ \t])[ \t]*gh\s+pr\s+([a-z-]+)/g;

/** The PR number a `gh pr <verb>` segment names right after the verb, or by URL. */
function segmentPrNumber(segment: string): number | null {
  const m = /^gh\s+pr\s+[a-z-]+\s+(?:#?(\d+)\b|\S*?\/pull\/(\d+)\b)/.exec(segment);
  return m ? Number(m[1] ?? m[2]) : null;
}

/**
 * Every `gh pr <verb>` invocation of one lexed command: its verb, the PR it
 * names, the repo its OWN segment names (`-R`, a URL for that PR), and its
 * offset in the code view — so a caller can ask for the `cd` that ran before
 * it. The number is read on the view, like the merge verb's.
 */
function ghPrInvocations(
  reading: Pick<ShellReading, "view" | "code">,
): { verb: string; pr: number | null; slug: string | null; at: number }[] {
  const out: { verb: string; pr: number | null; slug: string | null; at: number }[] = [];
  for (const m of reading.view.matchAll(GH_PR_VERB_RE)) {
    const at = m.index! + m[0].indexOf("gh");
    const end = ghPrSegmentEnd(reading, at);
    const pr =
      segmentPrNumber(reading.view.slice(at, end)) ??
      positionalPrUrl(reading.code.slice(at, end))?.pr ??
      null;
    out.push({ verb: m[1]!, pr, slug: segmentSlug(reading, at, pr), at });
  }
  return out;
}
/**
 * A `cd /abs/path &&` at the start of a command STAGE — the directory the merge
 * really runs in. Real merges are issued as
 * `cd /Users/rune/source/private/claude-usage && gh pr merge 73 …` from a session
 * whose own cwd is a worktree or another repo entirely, so the entry's project is
 * the wrong answer whenever this is present. Absolute paths only: `~` and
 * relative paths cannot be normalized without guessing.
 *
 * THE UNQUOTED PATH MAY NOT CONTAIN A SHELL METACHARACTER (v8), and the reason is
 * the SLICE it is searched over rather than the path rule itself. `mergeRepo`
 * hands this a `before` that ends AT THE VERB, so the terminator lookahead's
 * `$` is satisfied by the end of that slice — and with a `\S*` path the greedy
 * run had already swallowed the separator by the time it got there. `cd
 * /Users/rune/source/private/claude-usage; gh pr merge 174` therefore keyed the
 * row to `…/claude-usage;`, a repo distinct from its own clean twin in every
 * group-by the ledger does. The `&&` shape never showed it because the space in
 * front of `&&` stops `\S*` one character early; the `;` form has no space, and
 * only compound `cd <repo>; gh pr merge` merges were affected.
 *
 * TWO POPULATIONS, named, because the first draft of this comment averaged them
 * into a number that was neither (measured 2026-08-25):
 * - STORED ROWS — 25 in `pipeline_event`, over 4 distinct keys (`aksje-trader;`
 *   14, `claude-usage;` 6, `muninn;` 3, `torrent-manager;` 2). They are 13
 *   `merge-cmd` and 12 `merge-ok`, so they are rows, not commands.
 * - COMMANDS — 26, of the 1,158 merge-bearing Bash blocks across BOTH transcript
 *   trees, over 6 keys (the four above plus `meadow-e2e-tests;` 3 and
 *   `huginn;` 1, which the local database has no rows for). Old and new capture
 *   differ on exactly these 26 and on nothing else, and differ only by the
 *   trailing `;` — so no real path shape is lost.
 *
 * The class is `[\s;&|<>()]` and not `[\s;&|]` alone: `(`, `)`, `<` and `>` are
 * not SEPARATORS, they are metacharacters a path may not carry unquoted without
 * being a shell syntax error, and a quoted path still reaches the two
 * alternatives above this one. The cost is that `cd /a/proj(old) && …` now falls
 * back to the entry's own cwd rather than capturing a path bash would never have
 * cd'd to; 0 commands in either tree have that shape.
 */
const LEADING_CD_RE =
  /(?:^|[\n;&|(])[ \t]*cd[ \t]+(?:"(\/[^"]*)"|'(\/[^']*)'|(\/[^\s;&|<>()]*)|(~[^\s;&|<>()]*))[ \t]*(?=&&|;|\n|$)/g;

/**
 * The home prefix a bare-word `cd ~` / `cd ~/…` expands against — read off
 * the entry's own project path, never guessed (v10). `cd
 * ~/source/private/claude-usage && gh pr merge 179 …` from a muninn session
 * filed claude-usage #179 as a muninn merge in the round-8 window: the
 * absolute-only rule above treated `~` as unnormalizable and fell back to the
 * session's project. The claim the expansion actually rests on is measured,
 * not universal: of the 62 tilde-`cd` merge commands in the local corpus
 * (876 merge-bearing Bash blocks, 2026-08-30), all 62 came from a
 * home-prefixed cwd — while the project buckets at large also include
 * `/private/tmp/…` scratchpads, `/private/var/folders/…` and bare
 * `/Users/<u>` itself, which is why the lookahead accepts a fallback that IS
 * the home (`(?=\/|$)`; 396 transcripts sit in the `/Users/rune` bucket). A
 * fallback outside `/Users/<u>`-or-`/home/<u>` leaves `~` unexpandable, and
 * an unexpandable `~` cd INVALIDATES any earlier absolute `cd` rather than
 * surviving it: the shell really did leave that directory, so reporting the
 * earlier repo would be affirmatively wrong where the fallback is merely
 * uninformed. Only the UNQUOTED spellings participate at all — bash does not
 * expand a quoted tilde, so `cd "~/x"` FAILS and the merge runs wherever the
 * session already was: the quoted-tilde alternatives the first cut carried
 * modeled a cd that never succeeds, and dropping them restores the fallback
 * (0 of the 62 are quoted; 0 use `$HOME`, which stays out of scope).
 */
const HOME_PREFIX_RE = /^\/(?:Users|home)\/[^/]+(?=\/|$)/;

/**
 * Where a merge command was aimed: a GitHub coordinate, or a normalized path.
 *
 * `at` bounds the `cd` search to what runs BEFORE the merge, and the LAST such
 * `cd` wins — a compound command that walks through three repos aims its merge
 * at the one it was standing in, not at the first one it visited.
 */
function mergeRepo(
  reading: Pick<ShellReading, "view" | "code" | "workdir">,
  at: number,
  pr: number | null,
  ctx: ParseContext,
  fallback: string,
  state: PipelineScanState,
  sessionId: string | null,
  timestamp: string,
): string {
  // The flag or URL of the merge's OWN segment (v19) — see `segmentSlug`.
  const own = segmentSlug(reading, at, pr);
  if (own) return own;
  // ...else the directory, corrected by the repo gh named for this PR in this
  // session (v38). `cd …/at-wt-c && gh pr merge 99` keyed aksje-trader #99 to
  // `at-wt-c`, and `cd …/claude-skills-wt-o10 && gh pr merge 25` keyed
  // claude-skills #25 to the session's own muninn.
  const target = cdTarget(reading.code, at, fallback, reading.workdir);
  const dir = (target ? targetRepo(target, ctx, fallback) : null) ?? fallback;
  if (pr === null) return dir;
  // gh resolves a merge's repo from the directory it runs in, so a checkout
  // the command stood in is evidence a `linked` hint does not outweigh: the
  // line also names PRs the session only looked at. The rule is its state
  // space (class check after fix round 2), one test row per cell:
  //
  //   the shell's directory            the key is a checkout   it is not
  //   no directory change              stands                  corrected
  //   read: the key's directory, in    stands                  corrected
  //     it, or a worktree folded on it
  //   read: anywhere else              corrected               corrected
  //   not read (`shellDirUnread`)      corrected               corrected
  const within = (path: string): boolean => {
    const p = stripWorktree(path);
    return p === dir || p.startsWith(`${dir}/`) || worktreeBase(p) === dir;
  };
  const read = target !== null && !shellDirUnread(reading.code, at, reading.workdir !== undefined);
  const stoodIn = read && (target === undefined || within(target.path)) && isCheckout(dir, ctx);
  return sessionPrRepo(dir, pr, ctx, state, sessionId, Date.parse(timestamp), !stoodIn) ?? dir;
}

/** The checkout a sibling (`<X>-wt-<n>`) or `<X>-worktrees/<n>` worktree path folds onto, by shape alone. */
function worktreeBase(path: string): string | undefined {
  return SIBLING_WORKTREE_RE.exec(path)?.[1] ?? WORKTREES_DIR_RE.exec(path)?.[1];
}

/**
 * Whether the directory key `dir` is a checkout whose key the ledger can
 * resolve: a repository this host knows (`pathRepo`'s test), and, when it has
 * a worktree's shape, one `repoPaths` name or whose checkout is such a
 * repository too. `at-wt-c` was a project root while it existed, and the
 * ledger folds it to `at`, which is no checkout (round 19).
 */
function isCheckout(dir: string, ctx: ParseContext): boolean {
  const repo = (p: string) => ctx.isKnownRepo?.(p) || (ctx.isProjectRoot(p) && !isHomeContainer(p));
  const base = worktreeBase(dir);
  return !!repo(dir) && (base === undefined || !!ctx.isKnownRepo?.(dir) || !!repo(base));
}

/**
 * A `cd`, `pushd` or `popd` at a command position, any argument: the same
 * leading context as `LEADING_CD_RE`, so the two match at one index.
 */
const DIR_CHANGE_RE = /(?:^|[\n;&|(])[ \t]*(?:cd|pushd|popd)(?=[\s;&|)]|$)/g;

/**
 * Whether the LAST directory change before `at` is one `cdTarget` does not
 * read: a relative `cd` with no `workdir`, `cd $VAR`, `cd -`, a bare `cd`, a
 * `cd` followed by a redirect, `pushd`, `popd`. The shell then stood somewhere
 * the reader cannot name. A directory change behind `{`, `then`, `do`, `!`,
 * an assignment, `builtin`, `command` or `eval` is seen by neither regex and
 * reads as none.
 */
function shellDirUnread(command: string, at: number, relativeRead: boolean): boolean {
  const before = command.slice(0, at);
  let last = -1;
  DIR_CHANGE_RE.lastIndex = 0;
  for (let m = DIR_CHANGE_RE.exec(before); m; m = DIR_CHANGE_RE.exec(before)) last = m.index;
  if (last < 0) return false;
  // Every `cd` those two read is a directory change at the same index, so a
  // match from `last` on is a match at `last`.
  const readAt = (re: RegExp): boolean => {
    re.lastIndex = last;
    return re.exec(before) !== null;
  };
  return !(readAt(LEADING_CD_RE) || (relativeRead && readAt(RELATIVE_CD_RE)));
}

/**
 * The PR one `gh pr create` result names (v38), or null: every PR URL in the
 * text must name the same PR. gh prints the created PR's URL on a line of its
 * own; a result naming two PRs is a list or a compound command, and names none.
 */
function createdPrIn(text: string): { slug: string; pr: number } | null {
  let found: { slug: string; pr: number } | null = null;
  for (const m of text.matchAll(GH_PR_URL_RE)) {
    const pr = Number(m[2]);
    if (!found) found = { slug: m[1]!, pr };
    else if (found.pr !== pr || found.slug.toLowerCase() !== m[1]!.toLowerCase()) return null;
  }
  return found;
}

/** `gh pr create`, before any lexing — the prefilter for `noteCreateCall`. */
const GH_PR_CREATE_ANY_RE = /gh\s+pr\s+create\b/;

/** Remember a Bash call that runs `gh pr create` at a command position (v38). */
function noteCreateCall(block: any, state: PipelineScanState): void {
  if (block?.type !== "tool_use" || block.name !== "Bash" || typeof block.id !== "string" || !block.id) return;
  const raw = block.input?.command;
  if (typeof raw !== "string" || !GH_PR_CREATE_ANY_RE.test(raw)) return;
  const reading = lexBashBlock(block, maskLeadingComments(raw.slice(0, MAX_MARKER_TEXT_LEN)).text);
  if (ghPrInvocations(reading).some((g) => g.verb === "create")) state.createCalls.add(block.id);
}

/**
 * The `created` hints one entry's tool_result blocks give (v38): the result of
 * a remembered `gh pr create` call that names one PR. A result whose call this
 * read has not seen is kept while the head is unread (`orphanCreated`).
 */
function noteCreatedHints(obj: any, state: PipelineScanState): void {
  if (!state.createCalls.size && !state.priorText) return;
  const content = obj?.message?.content;
  if (!Array.isArray(content)) return;
  const ms = Date.parse(typeof obj?.timestamp === "string" ? obj.timestamp : "");
  if (!Number.isFinite(ms)) return;
  const sessionId = typeof obj?.sessionId === "string" ? obj.sessionId : null;
  for (const block of content) {
    if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
    const known = state.createCalls.has(block.tool_use_id);
    if (!known && !state.priorText) continue;
    const text = messageContentText(block.content, false) ?? "";
    const created = text.includes("/pull/") ? createdPrIn(text) : null;
    if (known) state.createCalls.delete(block.tool_use_id);
    if (!created) continue;
    const hint: RepoHint = { sessionId, source: "created", prs: new Set([created.pr]), repo: created.slug, ms };
    if (known) state.repoHints.push(hint);
    else state.orphanCreated.set(block.tool_use_id, hint);
  }
}

/**
 * Read the hints out of the file's head, once, on an append-resume read — and
 * pair each kept result with the `gh pr create` call the head held (v38).
 */
function readHeadHints(ctx: ParseContext, state: PipelineScanState): void {
  if (!state.priorText) return;
  const text = state.priorText();
  delete state.priorText;
  seedRepoHints(text, ctx, state);
  for (const [id, hint] of state.orphanCreated) if (state.createCalls.delete(id)) state.repoHints.push(hint);
  state.orphanCreated.clear();
}

/** A `pr-link` line's `prRepository`: `owner/repo` and nothing else. */
const PR_LINK_REPO_RE = /^[\w.-]+\/[\w.-]+$/;

/**
 * The `linked` hint of one `pr-link` line (v38) — see `RepoHint`. The line has
 * no uuid and no message: `{type, sessionId, prNumber, prUrl, prRepository,
 * timestamp}`.
 */
function notePrLink(obj: any, state: PipelineScanState): void {
  const pr = obj?.prNumber;
  const repo = obj?.prRepository;
  const ms = Date.parse(typeof obj?.timestamp === "string" ? obj.timestamp : "");
  if (typeof pr !== "number" || typeof repo !== "string" || !PR_LINK_REPO_RE.test(repo) || !Number.isFinite(ms)) return;
  const sessionId = typeof obj.sessionId === "string" ? obj.sessionId : null;
  state.repoHints.push({ sessionId, source: "linked", prs: new Set([pr]), repo, ms });
}

/**
 * Whether the directory key `dir` already names the repo `slug`: `repoKeyOf`
 * gives both one key, or the directory's own name is the repo's name. A
 * `<repo>-wt-x` sibling does not: its name is not the repo's.
 */
function pathNamesRepo(dir: string, slug: string, ctx: ParseContext): boolean {
  if (ctx.repoKeyOf !== undefined && ctx.repoKeyOf(dir) === ctx.repoKeyOf(slug)) return true;
  const leaf = (p: string) => p.slice(p.lastIndexOf("/") + 1).toLowerCase();
  return leaf(stripWorktree(dir)) === leaf(slug);
}

/**
 * The repo gh named for PR `pr` in this session (v38), where it CORRECTS the
 * key `key`, else undefined: the latest `created` hint, or `linked` hint where
 * `linked` allows one, at or before `ms`, no window (see `RepoHint`), when
 * `key` is a directory that does not name that repo (`pathNamesRepo`).
 *
 * A correction and not a rank (fix round 1). A key that is already a repo slug
 * came from a command or a hint that named the repo, and stands. A directory
 * that names the repo stands too, so a session that creates and merges a PR in
 * its own checkout stores the key it stored before v38: on a host whose
 * `repoPaths` do not know the slug, a slug key would not fold with the same
 * PR's directory-keyed rows from another session.
 */
function sessionPrRepo(
  key: string,
  pr: number,
  ctx: ParseContext,
  state: PipelineScanState,
  sessionId: string | null,
  ms: number,
  linked: boolean,
): string | undefined {
  if (PR_LINK_REPO_RE.test(key)) return undefined;
  readHeadHints(ctx, state);
  let best: RepoHint | undefined;
  for (const h of state.repoHints) {
    if (h.source !== "created" && !(linked && h.source === "linked")) continue;
    if (h.sessionId !== sessionId || !h.prs.has(pr) || h.ms > ms) continue;
    if (!best || h.ms >= best.ms) best = h;
  }
  return best && !pathNamesRepo(key, best.repo, ctx) ? best.repo : undefined;
}

/**
 * A `cd` to a RELATIVE path (`cd sub`, `cd ../other`, quoted or bare), read
 * only after a call's `workdir` (v35): without one the shell's directory is
 * the session's cwd, which the fallback already is. `cd -` and `cd $VAR` are
 * not read.
 */
const RELATIVE_CD_RE =
  /(?:^|[\n;&|(])[ \t]*cd[ \t]+(?:"([^"/~$-][^"]*)"|'([^'/~$-][^']*)'|([^\s;&|<>()"'/~$-][^\s;&|<>()]*))[ \t]*(?=&&|;|\n|$)/g;

/** `path` with `.` and `..` segments resolved, absolute in, absolute out. */
function resolveAbsolute(dir: string, rel: string): string {
  const parts: string[] = [];
  for (const seg of `${dir}/${rel}`.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return `/${parts.join("/")}`;
}

/**
 * The REPO a directory reached through a call's `workdir` lies in (v35), or
 * null when it is the session's own repo or no known repository: the first
 * ancestor (itself included) that `ctx.isKnownRepo` names, outside a home
 * container. Never the project-root test (fix round 1): that is a filesystem
 * check, and the mini, which reads a copy of the laptop's opencode database
 * without its acme checkouts, must key a workdir as the laptop does. (`cd` to
 * an absolute path still goes through `pathRepo`, as before v35.) Compared by repo, not
 * by string: a trailing slash, a subdirectory of the cwd and a path the
 * `repoPaths` map to the cwd's key are the cwd, not a `cd`; a checkout nested
 * in the cwd's is its own repo. The directory
 * itself is never the key (#283 review): on the mini, which has no acme
 * checkouts, a subdirectory would otherwise key itself.
 */
function workdirRepo(path: string, ctx: ParseContext, fallback: string): string | null {
  if (path === fallback) return null;
  for (let cur = stripWorktree(path); cur && cur !== "/"; cur = cur.slice(0, cur.lastIndexOf("/"))) {
    if (isHomeContainer(cur)) return null;
    // A sibling or `-worktrees/` worktree of a known checkout keys that
    // checkout (fix round 2): what the ledger folds `pathRepo`'s worktree key
    // to, reached without asking the filesystem whether the worktree exists.
    const fold = SIBLING_WORKTREE_RE.exec(cur)?.[1] ?? WORKTREES_DIR_RE.exec(cur)?.[1];
    const repo = ctx.isKnownRepo?.(cur) ? cur : fold !== undefined && ctx.isKnownRepo?.(fold) ? fold : undefined;
    if (repo === undefined) continue;
    const same = repo === fallback || (ctx.repoKeyOf !== undefined && ctx.repoKeyOf(repo) === ctx.repoKeyOf(fallback));
    return same ? null : repo;
  }
  return null;
}

/**
 * The repo the LAST `cd` before `at` stood in, normalized — or null when no
 * usable `cd` precedes it. The `cd` half of what `mergeRepo` reads, shared with
 * the squash composition and the repo hints (v19).
 *
 * `workdir`, a call's own directory (`ShellReading.workdir`, v35), is where
 * the shell starts: with no `cd` it is the answer, and a relative `cd` after
 * it resolves against it (or against the absolute `cd` before that). The
 * workdir, and a relative `cd` resolved against it, go through `workdirRepo`,
 * so a workdir in the cwd's own repo is no `cd` at all; a relative `cd` after
 * an absolute one goes through `pathRepo`, as that `cd` does. An unexpandable `~` clears the shell's
 * directory, and a relative `cd` after that is refused.
 */
function cdRepo(
  command: string,
  at: number,
  ctx: ParseContext,
  fallback: string,
  workdir?: string,
): string | null {
  const target = cdTarget(command, at, fallback, workdir);
  return target ? targetRepo(target, ctx, fallback) : null;
}

/**
 * The repo a `git branch -m` ran in (v41 fix round 1 F2), as `cdRepo` keys
 * one: its `-C` directories applied in order from where the shell stood
 * (`renameShellDir`), else where the shell stood, else the entry's project.
 * Null when that cannot be read: a directory change `renameShellDir` cannot
 * resolve, a `-C` that is not literal or resolves against nothing,
 * `--git-dir`/`--work-tree` (fix round 2 batch 2 F1). A workdir in no repo
 * this host knows, outside the entry's project, keys as its own path. The
 * ledger follows no unread rename.
 */
function renameRepo(
  r: { at: number; dirs: string[] | null },
  reading: Pick<ShellReading, "view" | "code" | "quotedNl" | "workdir">,
  ctx: ParseContext,
  cwd: unknown,
  fallback: string,
): string | null {
  if (r.dirs === null || !fallback) return null;
  const stood = renameShellDir(reading, r.at, typeof cwd === "string" && cwd.startsWith("/") ? cwd : undefined, fallback);
  if (stood === null) return null;
  if (!r.dirs.length) {
    if (!stood) return fallback;
    if (!stood.viaWorkdir) return pathRepo(stood.path, ctx, fallback);
    // A workdir (or a relative `cd` from one) keys as `workdirRepo` keys it;
    // its null means "the session's own repo" only when the directory lies in
    // the entry's project or walks to it. Else it is a directory this host
    // does not know, keyed as the path itself: the ledger's exact canonical
    // match decides (`targetRenameChain`), so `/tmp/meadow-api` follows
    // nothing while #3626's `meadow-api-a1-telling` folds onto meadow-api.
    const repo = workdirRepo(stood.path, ctx, fallback);
    if (repo !== null) return repo;
    const p = stripWorktree(stood.path);
    return p === fallback || p.startsWith(`${fallback}/`) || workdirInRepo(p, ctx, fallback) ? fallback : p;
  }
  const home = HOME_PREFIX_RE.exec(fallback)?.[0];
  let dir = stood?.path ?? (typeof cwd === "string" && cwd.startsWith("/") ? cwd : undefined);
  for (const d of r.dirs) {
    if (d.startsWith("/")) dir = d;
    else if (d === "~" || d.startsWith("~/")) {
      if (!home) return null;
      dir = home + d.slice(1);
    } else if (d.startsWith("~") || dir === undefined) return null;
    else dir = resolveAbsolute(dir, d);
  }
  return dir === undefined ? null : pathRepo(dir, ctx, fallback);
}

/** Whether `workdirRepo`'s walk from `path` reaches a known repo that is the entry's own. */
function workdirInRepo(path: string, ctx: ParseContext, fallback: string): boolean {
  for (let cur = path; cur && cur !== "/"; cur = cur.slice(0, cur.lastIndexOf("/"))) {
    if (isHomeContainer(cur)) return false;
    const fold = SIBLING_WORKTREE_RE.exec(cur)?.[1] ?? WORKTREES_DIR_RE.exec(cur)?.[1];
    const repo = ctx.isKnownRepo?.(cur) ? cur : fold !== undefined && ctx.isKnownRepo?.(fold) ? fold : undefined;
    if (repo === undefined) continue;
    return repo === fallback || (ctx.repoKeyOf !== undefined && ctx.repoKeyOf(repo) === ctx.repoKeyOf(fallback));
  }
  return false;
}

const DIR_COMMANDS = new Set(["cd", "pushd", "popd"]);

/**
 * Where the shell stood at `at`, for a rename (v41 fix round 2 batch 2 F1):
 * every directory change before it, walked in order as commands
 * (`commandStarts`), from the call's `workdir`. `undefined` when there is no
 * workdir and no change; null when one change cannot be resolved, so the
 * rename's repo is unread rather than the entry's project. Resolved: a `cd`
 * with ONE literal argument, absolute, `~`/`~/…` (unquoted, against the
 * entry's home), or relative against where the shell stood (the workdir, an
 * earlier `cd`, else the entry's cwd). Unresolved: `pushd`, `popd`, `cd -`,
 * `cd` with no argument, an option or an expansion, a `cd` nested in a
 * subshell, `$(…)` or `{ …; }` group, and `builtin cd` or `eval` running one.
 */
function renameShellDir(
  reading: Pick<ShellReading, "view" | "code" | "quotedNl" | "workdir">,
  at: number,
  cwd: string | undefined,
  fallback: string,
): { path: string; viaWorkdir: boolean } | null | undefined {
  const { view, code, quotedNl, workdir } = reading;
  const home = HOME_PREFIX_RE.exec(fallback)?.[0];
  let path: string | undefined = workdir;
  let viaWorkdir = workdir !== undefined;
  const text = new ShellWords(code);
  for (const p of commandStarts(view, text, quotedNl)) {
    if (p >= at) break;
    const raw = codeWords(text, p);
    const words = raw.map(literalWord);
    if (words[0] === "eval") {
      if (raw.slice(1).some((x) => /(?:^|[^\w-])(?:cd|pushd|popd)(?![\w-])/.test(x))) return null;
      continue;
    }
    if (words[0] === "builtin" && words[1] != null && DIR_COMMANDS.has(words[1])) return null;
    if (words[0] == null || !DIR_COMMANDS.has(words[0])) continue;
    if (words[0] !== "cd" || shellOps(view, code, quotedNl, p).depthAt > 0) return null;
    if (words.length !== 2) return null;
    const d = words[1];
    if (!d || d.startsWith("-")) return null;
    if (d.startsWith("~")) {
      // Bash expands only an unquoted `~` or `~/…`.
      if (!home || raw[1] !== d || !(d === "~" || d.startsWith("~/"))) return null;
      path = home + d.slice(1);
      viaWorkdir = false;
    } else if (d.startsWith("/")) {
      path = d;
      viaWorkdir = false;
    } else {
      const base = path ?? cwd;
      if (base === undefined) return null;
      if (path === undefined) viaWorkdir = false;
      path = resolveAbsolute(base, d);
    }
  }
  return path === undefined ? undefined : { path, viaWorkdir };
}

/** A `cdTarget` directory as a repo key, or null — `cdRepo`'s second half. */
function targetRepo(target: { path: string; viaWorkdir: boolean }, ctx: ParseContext, fallback: string): string | null {
  return target.viaWorkdir ? workdirRepo(target.path, ctx, fallback) : pathRepo(target.path, ctx, fallback);
}

/**
 * The directory the LAST `cd` before `at` left the shell in, as written (a
 * call's `workdir` counts as one): `undefined` when none precedes it, `null`
 * when one does and its directory cannot be read (an unexpandable `~`).
 */
function cdTarget(
  command: string,
  at: number,
  fallback: string,
  workdir?: string,
): { path: string; viaWorkdir: boolean } | null | undefined {
  const before = command.slice(0, at);
  const home = HOME_PREFIX_RE.exec(fallback)?.[0];
  let path: string | undefined = workdir;
  let viaWorkdir = workdir !== undefined;
  const cds: { index: number; m: RegExpExecArray; relative: boolean }[] = [];
  LEADING_CD_RE.lastIndex = 0;
  for (let m = LEADING_CD_RE.exec(before); m; m = LEADING_CD_RE.exec(before)) cds.push({ index: m.index, m, relative: false });
  if (workdir !== undefined) {
    RELATIVE_CD_RE.lastIndex = 0;
    for (let m = RELATIVE_CD_RE.exec(before); m; m = RELATIVE_CD_RE.exec(before)) cds.push({ index: m.index, m, relative: true });
    cds.sort((a, b) => a.index - b.index);
  }
  for (const { m, relative } of cds) {
    if (relative) {
      const rel = m[1] ?? m[2] ?? m[3]!;
      // Keeps `viaWorkdir`: the result has the provenance of the directory
      // it resolves against (fix round 2), so after an absolute `cd` it is
      // that `cd`'s and reads the project-root test.
      path = path === undefined ? undefined : resolveAbsolute(path, rel);
      continue;
    }
    viaWorkdir = false;
    const tilde = m[4];
    // Last cd wins, tilde or absolute — and a tilde this extractor cannot
    // expand CLEARS the previous winner (see HOME_PREFIX_RE). Expandable
    // means bare `~` (home + "") or `~/` with a QUOTE-FREE remainder —
    // splicing a raw remainder around bash quoting minted
    // `/Users/rune/'source'/private/mimir`, a polluted twin of the clean key
    // (the separator-rule failure class). The quote forms are cleared on
    // that severity plus their zero measured occurrences, not on a general
    // principle — `$VAR` and globs still splice, exactly as they do in the
    // absolute alternatives. `~user` forms match the alternative too and
    // always take the clear: whether that user exists is unknowable from a
    // transcript, so both candidate answers are guesses — the clear is
    // chosen because the fallback is merely uninformed, while keeping the
    // earlier `cd` is affirmatively wrong exactly when the user does exist.
    // (Zero organic `~user` or quoted-remainder merge commands — the dated
    // measurement lives ONCE, in the HOME_PREFIX_RE note; the only such
    // forms on disk now are this PR's own verify-agent transcripts.)
    const expandable = tilde != null && /^~(?:\/[^'"]*)?$/.test(tilde);
    path = tilde
      ? (expandable && home ? home + tilde.slice(1) : undefined)
      : (m[1] ?? m[2] ?? m[3]);
  }
  if (!path) return cds.length ? null : undefined;
  return { path, viaWorkdir };
}

/**
 * A directory a command stood in (or a skill argument named), as a repo key:
 * worktree shapes folded, then normalized to its project root, then the
 * parent-of-the-project rule.
 */
function pathRepo(path: string, ctx: ParseContext, fallback: string): string {
  // `<X>-worktrees/<name>` names `<X>` (v19) — see `WORKTREES_DIR_RE` — when
  // `<X>` is a project root here (fix round 1: the fold was unconditional, and
  // `muninn-bench-worktrees/x` folded onto a `muninn-bench` no host has). Before
  // `normalizeProject`, which on a host without the worktree walks up to its
  // parent and lands on the rule at the bottom.
  const worktrees = WORKTREES_DIR_RE.exec(stripWorktree(path));
  if (worktrees && ctx.isProjectRoot(worktrees[1]!)) return worktrees[1]!;
  // A HAND-MADE SIBLING WORKTREE THIS HOST CANNOT SEE folds onto its checkout
  // by path shape (v15, round-11 R11-3, claude-usage #210). The mini reads the
  // laptop's `cd …/claude-usage-wt-r10 && gh pr merge 209`: no such directory
  // exists there, so `normalizeProject` walked up to a parent of the session's
  // project and the rule below filed claude-usage #209 and #212 under muninn —
  // a key no ledger-side fold can recover. Where the worktree IS a project root
  // on this host (the laptop, while it exists) the key stays the worktree path
  // and the ledger folds it (`canonRepoKey`), as through v14. Same last-segment
  // shape as the ledger's fold, one regex.
  const stripped = stripWorktree(path);
  const sibling = SIBLING_WORKTREE_RE.exec(stripped);
  if (sibling && !ctx.isProjectRoot(stripped) && ctx.isProjectRoot(sibling[1]!)) return sibling[1]!;
  const key = normalizeProject(path, ctx.isProjectRoot);
  // A `cd` to a strict PARENT of the entry's own project is a MIS-KEY, not a
  // repo (v12, round-9 R9-5). `cd /Users/rune/source/private && gh pr merge 513`
  // from a muninn session keyed that merge to `/Users/rune/source/private` — a
  // directory holding a dozen checkouts, which names no repository, confirms
  // against no git history and folds with none of muninn's other rows.
  //
  // The session's project is the answer BECAUSE it is under that directory: the
  // shell really did stand there, and the only repo the transcript can name
  // beneath it is the one the session was working in. Where the project is NOT
  // under the parent this rule declines and the key stands — two checkouts under
  // one parent are two candidate answers and a transcript cannot pick between
  // them, so the ledger REPORTS the key instead (`PipelineMerge.repoKeyUnresolved`,
  // which is also where the `config.repoPaths` half of R9-5 lives: this
  // extractor is not given the config).
  //
  // STRICT, with the separator inside the prefix: `/a/b` is a parent of `/a/b/c`
  // and not of `/a/bc`, and a key EQUAL to the project cannot satisfy it — a
  // string never starts with itself plus a slash — which is the ordinary `cd`
  // into the session's own repo and stays exactly as it was.
  //
  // ...AND ONLY FOR A CONTAINER (fix round 1). A `cd` into the repo ITSELF from
  // a subdirectory session is the same shape: f22614a7 ran `cd
  // …/meadow-console && gh pr view 256` while its cwd was `…/frontend`, and
  // this rule keyed the hint — and so the composition — to `…/frontend`. A
  // path the context resolves as a project root names a repository, except
  // within two segments of a home directory (`isHomeContainer`), where a
  // remote tree's start-cwd predicate also answers yes for `~/source/private`.
  //
  // A KNOWN REPOSITORY IS ONE AT ANY DEPTH (fix round 2): `~/dotfiles` and
  // `~/private/youtube-transcripts` are checkouts within two segments of home.
  // `ctx.isKnownRepo` (a `repoPaths` checkout, configured or derived, a key a
  // confirmation is filed under, a `.git` on a local root) answers first; the
  // depth rule decides only what nothing knows.
  const repo = ctx.isKnownRepo?.(key) || (ctx.isProjectRoot(key) && !isHomeContainer(key));
  return fallback.startsWith(`${key}/`) && !repo ? fallback : key;
}

/** The skill whose invocation args name the PR a composition is for. */
const SQUASH_SKILL = "squash-pr-message";

/** Any `gh pr <verb>` — the prefilter for a `view` repo hint, which every verb gives since v31. */
const GH_PR_ANY_RE = /gh\s+pr\s+[a-z]/;

/** `owner/repo#N`, not inside a path. Global: read with `matchAll`. */
const SLUG_PR_RE = /(?<![\w./~-])([A-Za-z][\w.-]*\/[\w.-]+)#(\d+)\b/g;
/**
 * An absolute path of two or more segments, at a word start. One segment is
 * prose more often than a checkout: `under /ship-pr` keyed muninn #632's
 * composition to `/ship-pr` (fix round 1).
 */
const ABS_PATH_RE = /(?:^|[\s(=,'"])(\/[^\s,;()'"/]+\/[^\s,;()'"]+)/;
/**
 * A `#N` PR reference standing alone — never part of a word, a path or a
 * version. Global: read with `matchAll`.
 */
const HASH_PR_RE = /(?:^|[^\w/.#-])#(\d+)(?![\w/.-])/g;

/**
 * `PR N` / `PR #N`, the args' own prose spelling — never `PR N/M`, a campaign
 * ordinal. Global: read with `matchAll`.
 */
const PR_WORD_RE = /\bPR[ \t]+#?(\d+)(?![\w/.-])/g;

/**
 * A bare number as the skill's ARGUMENT: the first word after any leading
 * `--flags` (`--auto 3 (repo …)`, `615`), and nothing else.
 */
const LEADING_PR_ARG_RE = /^\s*(?:--?[A-Za-z][\w-]*\s+)*#?(\d+)(?=$|[\s,(])/;

/**
 * The hints one `/squash-pr-message` Skill invocation's args state. A URL or an
 * `owner/repo#N` names its own PR; an absolute path names the repo of the PR
 * the args name beside it (`--auto 3 (repo /Users/rune/source/acme/muninn-cloud,
 * example-org/meadow-muninn)`, session 5b765fb3). A bare `owner/repo` with no `#N`
 * is NOT read: prose like `and/or` has the same shape.
 *
 * ONLY PR-SHAPED NUMBERS name that PR (fix round 1): a `#N` or `PR N` anywhere,
 * or a bare number that is the argument itself (`LEADING_PR_ARG_RE`). Any standalone
 * number used to count, so `--auto (repo /src/huginn) wait 20 min` made `/src/huginn`
 * the repo of a later composition for PR 20.
 */
function skillRepoHints(
  args: string,
  ctx: ParseContext,
  fallback: string,
): { prs: Set<number>; repo: string }[] {
  const out: { prs: Set<number>; repo: string }[] = [];
  for (const m of args.matchAll(GH_PR_URL_RE)) out.push({ prs: new Set([Number(m[2])]), repo: m[1]! });
  for (const m of args.matchAll(SLUG_PR_RE)) out.push({ prs: new Set([Number(m[2])]), repo: m[1]! });
  if (out.length) return out;
  const path = ABS_PATH_RE.exec(args)?.[1]?.replace(/[.:]+$/, "");
  if (!path) return out;
  const prs = new Set<number>();
  for (const m of args.matchAll(HASH_PR_RE)) prs.add(Number(m[1]));
  for (const m of args.matchAll(PR_WORD_RE)) prs.add(Number(m[1]));
  const lead = LEADING_PR_ARG_RE.exec(args);
  if (lead) prs.add(Number(lead[1]));
  if (prs.size) out.push({ prs, repo: pathRepo(path, ctx, fallback) });
  return out;
}

/**
 * The repo hints ONE assistant tool_use block states — see `RepoHint`. A Bash
 * block's command is read exactly as the merge extractor reads it: leading
 * comments blanked, then lexed, so a `gh pr view` inside a quoted body is none.
 */
function repoHintsOfBlock(
  block: any,
  ctx: ParseContext,
  fallback: () => string,
): { source: RepoHint["source"]; prs: Set<number>; repo: string; verb?: string }[] {
  if (block?.type !== "tool_use") return [];
  if (block.name === "Skill" && block.input?.skill === SQUASH_SKILL) {
    const args = typeof block.input?.args === "string" ? block.input.args : "";
    return skillRepoHints(args, ctx, fallback()).map((h) => ({ source: "skill" as const, ...h }));
  }
  if (block.name !== "Bash") return [];
  const raw = block.input?.command;
  if (typeof raw !== "string" || !GH_PR_ANY_RE.test(raw)) return [];
  const reading = lexBashBlock(block, maskLeadingComments(raw.slice(0, MAX_MARKER_TEXT_LEN)).text);
  const out: { source: RepoHint["source"]; prs: Set<number>; repo: string; verb: string }[] = [];
  for (const g of ghPrInvocations(reading)) {
    if (g.pr === null) continue;
    // Any `gh pr <verb> <N>` whose own segment names the repo (`-R`, a URL)
    // since v31; a `view` also by the `cd` before it, as since v19, unless
    // that `cd` went into a temp directory (`SCRATCH_DIR_RE`).
    const cd = g.slug || g.verb !== "view" ? null : cdRepo(reading.code, g.at, ctx, fallback(), reading.workdir);
    const repo = g.slug ?? (cd && !SCRATCH_DIR_RE.test(cd) ? cd : null);
    if (repo) out.push({ source: "view", prs: new Set([g.pr]), repo, verb: g.verb });
  }
  return out;
}

/** Record the hints one entry's tool_use blocks state, in block order. */
function noteRepoHints(
  obj: any,
  ctx: ParseContext,
  state: PipelineScanState,
  fallback: () => string,
  block?: unknown,
): void {
  const sessionId = typeof obj?.sessionId === "string" ? obj.sessionId : null;
  const ms = Date.parse(typeof obj?.timestamp === "string" ? obj.timestamp : "");
  if (!Number.isFinite(ms)) return;
  const blocks = block === undefined ? (Array.isArray(obj?.message?.content) ? obj.message.content : []) : [block];
  for (const b of blocks) {
    for (const h of repoHintsOfBlock(b, ctx, fallback)) state.repoHints.push({ sessionId, ms, ...h });
    // Only off the model's own turns, as the live read reaches this: the head
    // read (`repoHintsFromEntry`) gets here for a sidechain entry too.
    if (isAssistantProseEntry(obj)) noteCreateCall(b, state);
  }
}

/**
 * Read the repo hints out of the text BEFORE an append-resume read (v19). Only
 * the lines that can carry one are parsed — a whole transcript is mostly lines
 * that cannot, and this runs on the serve tick.
 */
export function seedRepoHints(text: string, ctx: ParseContext, state: PipelineScanState): void {
  for (const line of text.split("\n")) {
    if (isApiRequestLine(line)) continue;
    const composes = line.includes("pbcopy") || line.includes("clip.sh");
    // ...or a tool_result naming a PR (a `gh pr create` result), or a
    // `pr-link` line (v38).
    const result = line.includes("/pull/") && (line.includes("tool_result") || line.includes('"pr-link"'));
    if (!composes && !result && !line.includes(SQUASH_SKILL) && !GH_PR_ANY_RE.test(line)) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    repoHintsFromEntry(obj, ctx, state);
  }
}

/**
 * The repo hints ONE assistant entry states, and nothing else: no event is
 * minted. `seedRepoHints` reads a file's head through it, and the opencode
 * reader a fork's copied bash parts, whose rows the original session owns but
 * whose hints the fork's later compositions read — a Claude fork's copied
 * lines are read in full, hints included.
 */
export function repoHintsFromEntry(obj: any, ctx: ParseContext, state: PipelineScanState): void {
  if (obj?.type === "pr-link") notePrLink(obj, state);
  if (obj?.type === "user") noteCreatedHints(obj, state);
  if (obj?.type !== "assistant") return;
  const project = () => projectOf(obj, ctx);
  const sessionId = typeof obj?.sessionId === "string" ? obj.sessionId : null;
  const timestamp = typeof obj?.timestamp === "string" ? obj.timestamp : "";
  for (const block of Array.isArray(obj?.message?.content) ? obj.message.content : []) {
    noteRepoHints(obj, ctx, state, project, block);
    // ...and the entry's compositions, which are `compose` hints in turn.
    const raw = block?.type === "tool_use" && block.name === "Bash" ? block.input?.command : null;
    if (typeof raw !== "string" || !(raw.includes("pbcopy") || raw.includes("clip.sh"))) continue;
    const reading = lexBashBlock(block, maskLeadingComments(raw.slice(0, MAX_MARKER_TEXT_LEN)).text);
    const subject = composedSubjectOf(reading);
    if (subject) composedRepo(reading, subject.pr, ctx, state, sessionId, timestamp, project);
  }
}

/** The squash subject a lexed command composes onto the clipboard, or null. */
function composedSubjectOf(reading: ShellReading): { line: string; pr: number } | null {
  // The word first: the regex is slow on the many commands that lack it.
  if (!/pbcopy|clip\.sh/i.test(reading.view) || !COPY_AT_COMMAND_RE.test(reading.view)) return null;
  const printed = printedComposeText(reading);
  return (
    squashSubjectIn(reading.bodies) ??
    (printed === null ? null : squashSubjectIn([{ opener: "", body: printed.split("\n") }]))
  );
}

/** `pbcopy` or `clip.sh` as the command word at an offset of the view. */
const COPY_WORD_AT_RE = /(?:[^\s;&|()<>]*\/)?(?:pbcopy|[Cc][Ll][Ii][Pp]\.[Ss][Hh])(?![\w.-])/y;

/**
 * What a `printf`/`echo` pipes into a copy command, as the clipboard receives
 * it (v36, round-16 R16-2), or null. The producer is the command right before
 * the copy's `|`, or the FIRST command of a `{ …; }` or `( … )` group there:
 * `{ printf 'S (#393)\n\n'; cat "$B"; } | pbcopy` and `printf '%s' 'S (#N)' |
 * clip.sh` (example-org meadow-e2e-tests #393, #397, #398, meadow-web #3165).
 * Only literal words are read; a word with an expansion makes it null. The
 * merge-gate hook's `printed_compose_text` is the same rule.
 */
function printedComposeText(reading: ShellReading): string | null {
  const { view, code, quotedNl } = reading;
  const words = new ShellWords(code);
  const starts = commandStarts(view, words, quotedNl);
  const back = (p: number) => {
    while (p >= 0 && (code[p] === " " || code[p] === "\t")) p--;
    return p;
  };
  for (const p of starts) {
    COPY_WORD_AT_RE.lastIndex = p;
    if (!COPY_WORD_AT_RE.test(view)) continue;
    const bar = back(p - 1);
    if (bar < 1 || view[bar] !== "|" || view[bar - 1] === "|") continue;
    const end = back(bar - 1);
    let producer: number | undefined;
    const close = view[end];
    if (close === "}" || close === ")") {
      const open = close === "}" ? "{" : "(";
      let depth = 0;
      let o = end;
      for (; o >= 0; o--) {
        if (view[o] === close) depth++;
        else if (view[o] === open && --depth === 0) break;
      }
      if (o < 0) continue;
      producer = starts.find((s) => s > o && s < end && !ASSIGN_WORD_RE.test(code.slice(s, words.end(s))));
    } else {
      producer = starts.filter((s) => s < bar).at(-1);
    }
    if (producer === undefined) continue;
    const text = printedText(words, producer);
    if (text !== null) return text;
  }
  return null;
}

/** The output of the `printf` or `echo` at `p` when its words are literal, else null. */
function printedText(text: ShellWords, p: number): string | null {
  const cmd = text.base(p);
  if (cmd !== "printf" && cmd !== "echo") return null;
  const words: string[] = [];
  for (const w of codeWords(text, text.end(p))) {
    const lit = literalWord(w);
    if (lit === null) return null;
    words.push(lit);
  }
  if (cmd === "echo") {
    while (words.length && /^-[neE]+$/.test(words[0]!)) words.shift();
    return printfEscapes(words.join(" "));
  }
  if (words[0] === "--") words.shift();
  const fmt = words.shift();
  if (fmt === undefined || fmt.startsWith("-")) return null;
  // The format's escapes are expanded, a `%s` argument's are not, and the
  // format is reused while arguments remain, as printf does.
  let out = "";
  let a = 0;
  for (;;) {
    const start = a;
    for (const part of fmt.split(/(%.?)/)) {
      if (!part.startsWith("%")) out += printfEscapes(part);
      else if (part === "%%") out += "%";
      else if (part === "%s" || part === "%d") out += words[a++] ?? "";
      else if (part === "%b") out += printfEscapes(words[a++] ?? "");
      else return null;
    }
    if (a === start || a >= words.length) return out;
  }
}

/** `\n`, `\t` and `\\` as printf (and zsh's echo) print them. */
const printfEscapes = (s: string): string =>
  s.replace(/\\([nt\\])/g, (_, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : "\\"));

/**
 * The repo a `squash-composed` row is filed under (v19, round-12 R12-1), in
 * order of evidence:
 *
 * 1. the composing command itself: a PR URL for this PR, or a `gh pr <verb>
 *    <this PR>` segment carrying `-R` or a URL;
 * 2. the `/squash-pr-message` invocation that asked for it — meadow-api #3523
 *    was composed from a session standing in meadow-e2e-tests with no `cd`,
 *    and the skill's args were the PR URL;
 * 3. the last `cd` of the composing command (fix round 1: it used to rank
 *    below step 4, so a `gh pr view` of another repo's same-numbered PR
 *    outranked the block's own explicit `cd`);
 * 4. a `gh pr view <this PR>` earlier in the session that named its repo,
 *    or since v31 any `gh pr <verb> <this PR>` that named it by `-R` or a URL
 *    — a verb other than `view` only where it does not move the composition
 *    off the checkout the session stands in (`overridesCheckout`);
 * 5. an earlier composition of this PR in the session that steps 1–4 keyed
 *    (fix round 1, no window — see below);
 * 6. the entry's own project — which until v19 was the answer whenever the
 *    command had no `-R` and no `cd`;
 * 7. a DIRECTORY key from steps 2–6 that does not name the repo gh named for
 *    this PR in this session is corrected to that repo (v38, `sessionPrRepo`,
 *    no window): opencode ses_e1c18fe3 composed meadow-web #3339 from a
 *    session standing in meadow-api, and its own `gh pr create` result had
 *    printed the PR's URL.
 *
 * Every hint must be for THIS PR number, from THIS session, and (but for step
 * 7's) at most `HINT_WINDOW_MS` before the composition (the `view` hint
 * had no window until fix round 1); the latest wins.
 *
 * THE FILE'S HEAD IS READ BEFORE ANY HINT IS WEIGHED (fix round 1). It used to
 * be read only when this read held no hint at all, so the answer depended on
 * where an increment happened to split the file: session f8bed36a read whole
 * gave `example-org/meadow-api` (a skill hint in the head), and split at line 760
 * gave the path of a `view` hint in the tail.
 */
function composedRepo(
  reading: Pick<ShellReading, "view" | "code" | "workdir">,
  pr: number,
  ctx: ParseContext,
  state: PipelineScanState,
  sessionId: string | null,
  timestamp: string,
  fallback: () => string,
): string {
  const ms = Date.parse(timestamp);
  const keyed = (repo: string) => {
    state.repoHints.push({ sessionId, source: "compose", prs: new Set([pr]), repo, ms });
    return repo;
  };
  for (const m of reading.code.matchAll(GH_PR_URL_RE)) if (Number(m[2]) === pr) return keyed(m[1]!);
  for (const g of ghPrInvocations(reading)) if (g.pr === pr && g.slug) return keyed(g.slug);
  // Every hint below needs the file's head.
  readHeadHints(ctx, state);
  // Steps 2–6, then step 7 (v38): a directory key they gave is corrected by
  // the repo gh named for this PR in this session.
  const hinted = composedRepoByHints(reading, pr, ctx, state, sessionId, ms, fallback, keyed);
  // A composition is no gh command: the directory it ran in is no evidence
  // of the PR's repo, so a `linked` hint corrects it too.
  return sessionPrRepo(hinted, pr, ctx, state, sessionId, ms, true) ?? hinted;
}

/** Steps 2–6 of `composedRepo`. */
function composedRepoByHints(
  reading: Pick<ShellReading, "view" | "code" | "workdir">,
  pr: number,
  ctx: ParseContext,
  state: PipelineScanState,
  sessionId: string | null,
  ms: number,
  fallback: () => string,
  keyed: (repo: string) => string,
): string {
  const pick = (source: "skill" | "view") => {
    let best: RepoHint | undefined;
    for (const h of state.repoHints) {
      if (h.source !== source || h.sessionId !== sessionId || !h.prs.has(pr) || h.ms > ms) continue;
      if (ms - h.ms > HINT_WINDOW_MS) continue;
      if (h.verb && h.verb !== "view" && overridesCheckout(h.repo, fallback(), ctx)) continue;
      if (!best || h.ms >= best.ms) best = h;
    }
    return best?.repo;
  };
  const repo =
    pick("skill") ?? cdRepo(reading.code, reading.code.length, ctx, fallback(), reading.workdir) ?? pick("view");
  // A RE-COMPOSITION OF THE SAME PR keeps the key evidence gave the earlier
  // one (fix round 1). With the view hint windowed, session bb58c2da's second
  // compose of meadow-api #3469, 35 min after its `gh pr view`, fell back to
  // the session's project. Unwindowed, because it chains only a key one of
  // the windowed sources produced; a composition keyed by the fallback adds no
  // hint — nor does a key EQUAL to the fallback (fix round 2): `cd /src &&
  // pbcopy …` from `/src/a` resolves to `/src/a` through `pathRepo`'s parent
  // rule, which is the fallback by another road. The ledger reads the same
  // equality as "not explicit" (`MergeRow.repoExplicit`).
  if (repo) return repo === fallback() ? repo : keyed(repo);
  let chained: RepoHint | undefined;
  for (const h of state.repoHints) {
    if (h.source !== "compose" || h.sessionId !== sessionId || !h.prs.has(pr) || h.ms > ms) continue;
    if (!chained || h.ms >= chained.ms) chained = h;
  }
  return chained?.repo ?? fallback();
}

/**
 * Whether a hint naming `slug` would move a composition off the checkout the
 * session stands in (fix round 1 of v31's hints): `fallback` is a repository
 * (`pathRepo`'s test) whose directory name is not the slug's repo name. Only a
 * `gh pr view` may do that — the v19 shape, a look at another repo's PR right
 * before composing its message. Any other verb (`merge`, `checks`, `comment`,
 * `diff`, `checkout`, `edit`) of a same-numbered PR in another repo is no
 * evidence against the cwd: `gh pr merge 12 -R acme/b` keyed a later compose of
 * muninn #12, made from the muninn checkout, to `acme/b`. A cwd that is no
 * repository (a home container, a scratch directory, an unattributed opencode
 * session) leaves every hint standing.
 */
function overridesCheckout(slug: string, fallback: string, ctx: ParseContext): boolean {
  const checkout = ctx.isKnownRepo?.(fallback) || (ctx.isProjectRoot(fallback) && !isHomeContainer(fallback));
  if (!checkout) return false;
  // THE REPO THE CWD IS IN, not its directory name (fix round 2): a
  // `<repo>-wt-x` sibling, a renamed clone `repoPaths` maps to the slug, or a
  // subdirectory a remote tree's session started in. Walked up from the cwd
  // to the first repository known here; a cwd under none is judged by its
  // own name, as before.
  const name = slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
  const want = ctx.repoKeyOf?.(slug);
  const leaf = (p: string) => p.slice(p.lastIndexOf("/") + 1).toLowerCase();
  const same = (p: string) => {
    const key = ctx.repoKeyOf?.(p) ?? p;
    if (want !== undefined && want !== slug && key === want) return true;
    const dir = stripWorktree(key);
    const folded = SIBLING_WORKTREE_RE.exec(dir)?.[1] ?? WORKTREES_DIR_RE.exec(dir)?.[1] ?? dir;
    return leaf(dir) === name || leaf(folded) === name;
  };
  const known = (p: string) => ctx.isKnownRepo?.(p) || (ctx.repoKeyOf !== undefined && ctx.repoKeyOf(p) !== p);
  for (let p = stripWorktree(fallback); !known(p); ) {
    p = p.slice(0, p.lastIndexOf("/"));
    if (!p || isHomeContainer(p)) break;
    if (same(p)) return false;
  }
  return !same(fallback);
}

/**
 * A COMMAND'S LEADING `#` COMMENT LINES, BLANKED — and the `# gate:` one of
 * them, returned (v13, round-10 R10-1).
 *
 * A shell comment is never a quoted span, and the quote mask read one as if it
 * were. Since R9-1 the gate line rides on the merge command as its first line,
 * and an apostrophe in that line (`the slate's last PR`) opened a single-quoted
 * span that the `--body`'s own apostrophe CLOSED — so the mask did not desync,
 * the raw-text fallback (retired in v15) never fired,
 * and the real verb sat inside the blanked span. Replayed 2026-09-18: muninn
 * #550's stored command mints nothing as-is and mints `merge-cmd:550` with the
 * comment blanked.
 *
 * BLANKED, NOT REMOVED, for the reason `lexCommand` gives: every offset taken
 * downstream — the quote window, `mergeRepo`'s `cd` search, `subjectPrNumber`'s
 * scan — indexes this string, so the replacement preserves length and newlines.
 *
 * LEADING ONLY, and the comments stop at the first line that is neither blank
 * nor a comment. A full-line `#` further down is not knowably a comment: it may
 * sit inside a quoted argument or a heredoc body, both of which are real shapes
 * here, and blanking one of those would remove text the shell would have run.
 */
function maskLeadingComments(command: string): { text: string; gateComment: string | null } {
  if (!ANY_COMMENT_LINE_RE.test(command)) return { text: command, gateComment: null };
  const lines = command.split("\n");
  let gateComment: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() && !LEADING_COMMENT_RE.test(line)) break;
    if (gateComment === null && GATE_COMMENT_RE.test(line)) gateComment = line.trim();
    lines[i] = " ".repeat(line.length);
  }
  return { text: lines.join("\n"), gateComment };
}

/** A line that is wholly a shell comment. */
const LEADING_COMMENT_RE = /^[ \t]*#/;

/**
 * ...and the same rule asked of ANY line, which is the cheap guard in front of
 * the split. `m` and not the anchored twin (fix round 1): the loop tolerates
 * blank lines before the first comment and the guard did not, so a command
 * written with a leading newline kept its comment — losing the gate, and in the
 * apostrophe shape the merge with it.
 */
const ANY_COMMENT_LINE_RE = /^[ \t]*#/m;

/**
 * The hook's own comment anchor, mirrored: `~/.claude/skills/hooks/
 * merge-gate-deny.sh` reads the command's first `^[[:space:]]*#[[:space:]]*gate:`
 * line. Case-sensitive and first-line-wins, both because the hook is.
 */
const GATE_COMMENT_RE = /^[ \t]*#[ \t]*gate:/;

/**
 * ...and the hook's TEMPLATE refusal, character for character: a comment
 * carrying `<mechanism`, `#X`, `#N`, `N/M` or a `<lowercase>` placeholder
 * (`<hours>`, `<reason>`, v32 fix round 1) is the mandate's own shape being
 * quoted — a handoff prompt, a skill's text, the deny text's own suggestion.
 */
const GATE_COMMENT_TEMPLATE_RE = /<mechanism|#X\b|#N\b|N\/M|<[a-z][a-z ,.'-]{0,60}>/;

/**
 * ...and the hook's PHRASE test, mirrored too (fix round 1).
 *
 * v13 deliberately left this out, on the argument that the line grammar below
 * is the narrower question. It is narrower in the wrong place: the hook DENIES
 * a merge whose comment states only a split check, so such a comment can only
 * appear beside a merge that ran under some other evidence — and minting a gate
 * off it credits the merge with the statement the mechanism rejected. Mirroring
 * the phrase makes the two ends agree about which comments are gates; the
 * grammar still decides which kinds each one states.
 */
const GATE_COMMENT_PHRASE_RE = /campaign gate PR|closing gate|review floor|review skipped:/i;

/**
 * The gate kinds a merge command's comment may state — the five the deny hook's
 * shapes cover. `gate-verify` and `ceremony-check` are deliberately absent:
 * both are statements about a fix ROUND or a change SIZE, neither is on the
 * hook's list, and neither is a gate for the merge the comment rides on.
 */
const COMMAND_GATE_KINDS: ReadonlySet<PipelineEventKind> = new Set<PipelineEventKind>([
  "gate-review-floor",
  "gate-split-check",
  "gate-campaign",
  "gate-closing",
  "triviality",
]);

/**
 * A fix-loop decision's DOOR in `gatesInLine` (v24): the phrase at a line or
 * sentence opening, with no `PHRASE_TAIL`, which refuses a backtick before the
 * colon and dropped `Class check, round 3 on \`shell_words\`/stdin:` before the
 * parser saw it. `parseFixLoopStatement` is the gate. Norwegian `klassesjekk`
 * joins here. `PROSE_GATE_MARKERS` keeps `gateRe`, which the marker sweep reads.
 */
const FIX_LOOP_DOORS: ReadonlyMap<PipelineEventKind, RegExp> = new Map<PipelineEventKind, RegExp>([
  ["class-check", new RegExp(LINE_OPEN + String.raw`(?:class\s+check|klassesjekk(?:en)?)\b`, "i")],
  ["rebuild-check", new RegExp(LINE_OPEN + String.raw`(?:rebuild\s+check)\b`, "i")],
  // The scope may hold a URL, whose `:` `PHRASE_TAIL` refuses (v33).
  ["fix-recheck", new RegExp(LINE_OPEN + String.raw`re-?check\b`, "i")],
]);

/**
 * A re-check statement's own label (fix round 2): `Re-check:`, `**Re-check:**`,
 * `Re-check stated:`, `Re-check now —`. The word after `re-check` is an
 * allowlist, like `GATE_LABEL_WORD`, so `Re-check example:` stays a paste intro.
 */
const RECHECK_SELF_LABEL =
  String.raw`(?:[*_]{0,3}re-?check(?:[ \t]+(?:stated|now|done))?[*_]{0,3}[ \t]{0,2}[:—–][*_]{0,3}[ \t]+)`;

/**
 * Where a re-check STATEMENT may begin (fix round 1): a line opening (bullet,
 * number, heading, emphasis) or a sentence break, never after a free word. The
 * door's one-word lead-in admitted `No re-check (…)`, `If re-check (…)`; and
 * `e.g.` is an example, not a sentence break.
 *
 * ...OR A LABEL AFTER EITHER (fix round 2): `LINE_OPEN`'s bolded label and its
 * `GATE_LABEL` (`**Gate:**`, `- Merge gate:`, `Done. Status:`), or
 * `RECHECK_SELF_LABEL`. `LINE_OPEN`'s bare-word legs stay out: they are the
 * free-word lead-in fix round 1 closed.
 */
const RECHECK_LABEL = String.raw`(?:${GATE_LABEL}|${RECHECK_SELF_LABEL})?`;
const RECHECK_OPEN_BEFORE_RE = new RegExp(
  String.raw`(?:^[ \t]{0,8}(?:[-*+][ \t]+|\d{1,3}[.)][ \t]+|#{1,6}[ \t]+)?[ \t]{0,4}` +
    String.raw`(?:[*_]{1,3}${GATE_LABEL_WORDS}[ \t]{0,2}:?[*_]{1,3}:?[ \t]+)?${RECHECK_LABEL}` +
    String.raw`|(?<!\b(?:e\.g|i\.e|eg|ie|cf|vs))[.;!?][ \t]+${RECHECK_LABEL})[*_]{0,3}$`,
  "i",
);
const RECHECK_GLOBAL_RE = new RegExp(RECHECK_STATEMENT_RE.source, "gi");

/**
 * Every re-check statement a line states, one row each (fix round 1): the
 * code, quote and opener checks ask about the statement's own position, not
 * the door word's, and each row quotes from its own statement. The second and
 * later statements of a line take a `re-check:<n>` tool_use_id, because the
 * store keys a row on (uuid, kind, tool_use_id, seq) and seq is the line.
 */
function recheckStatementsInLine(
  line: string,
  insideCode: (at: number) => boolean,
): { at: number; quote: string; toolUseId?: string }[] {
  const out: { at: number; quote: string; toolUseId?: string }[] = [];
  RECHECK_GLOBAL_RE.lastIndex = 0;
  for (let m = RECHECK_GLOBAL_RE.exec(line); m; m = RECHECK_GLOBAL_RE.exec(line)) {
    const at = m.index;
    if (insideCode(at) || quoteOpenBefore(line, at)) continue;
    if (!RECHECK_OPEN_BEFORE_RE.test(line.slice(0, at))) continue;
    const st = parseRecheckStatement(line.slice(at));
    const q = quote(line.slice(at));
    if (!st || JSON.stringify(parseRecheckStatement(q)) !== JSON.stringify(st)) continue;
    out.push(out.length ? { at, quote: q, toolUseId: `re-check:${out.length + 1}` } : { at, quote: q });
  }
  return out;
}

const sameFixLoop = (a: FixLoopStatement | null, b: FixLoopStatement): boolean =>
  !!a && JSON.stringify(a) === JSON.stringify(b);

/**
 * THE STORED QUOTE RE-READS AS THE LINE'S OWN STATEMENT, or no row is minted
 * (fix round 1). The raw quote first, then the normalized text, then that text
 * with clauses cut from its middle, longest first, each cut kept only while the
 * statement still reads the same, until it fits the 512 bytes. A row whose quote
 * the ledger would read differently is never stored.
 */
function fixLoopQuote(kind: FixLoopStatement["kind"], stmt: string, st: FixLoopStatement): string | null {
  const fits = (q: string) => sameFixLoop(parseFixLoopStatement(kind, q), st);
  const raw = quote(stmt);
  if (fits(raw)) return raw;
  const text = normalizeFixLoopText(stmt);
  if (fits(quote(text))) return quote(text);
  const pieces = text.trim().split(/(?<=[,;.:—–])[ \t]+/);
  const size = () => Buffer.byteLength(pieces.join(" "), "utf8");
  while (size() > PIPELINE_QUOTE_MAX_BYTES) {
    const order = pieces
      .map((p, i) => ({ i, len: p.length }))
      .filter(({ i }) => i > 0)
      .sort((a, b) => b.len - a.len);
    const cut = order.find(({ i }) => fits(pieces.filter((_, j) => j !== i).join(" ")));
    if (!cut) break;
    pieces.splice(cut.i, 1);
  }
  const q = quote(pieces.join(" "));
  return fits(q) ? q : null;
}

/**
 * A `gate-verify` match the batch scanner (`verifyBatchRefused`, shared with
 * `parseVerifyStatements`) accepts: a refused statement is skipped and the
 * search resumes one character later, where the regex guard it replaced
 * resumed.
 */
const VERIFY_GLOBAL = new Map<RegExp, RegExp>();
function verifyHit(re: RegExp, line: string, insideCode: (at: number) => boolean = () => false): RegExpExecArray | null {
  let g = VERIFY_GLOBAL.get(re);
  if (!g) VERIFY_GLOBAL.set(re, (g = new RegExp(re.source, re.flags.replace("g", "") + "g")));
  g.lastIndex = 0;
  for (let hit = g.exec(line); hit; hit = g.exec(line)) {
    const at = hit.index + hit[0].search(/verify/i);
    // ...and the template guard (v40, fix round 1 batch 2): an unfilled slot.
    if (!verifyBatchRefused(line, at) && !verifyTemplateRefused(line, at, insideCode)) return hit;
    g.lastIndex = hit.index + 1;
  }
  return null;
}

/**
 * The gates one LINE states, with the campaign index when it states one.
 *
 * Lifted out of the prose loop in v13 so the merge command's `# gate:` comment
 * is read by the SAME grammar prose is read by — the marker anchors, the
 * mid-line clause rescan and its quotation guard — rather than by a second
 * spelling that would drift from it. The prose loop passes its code-span
 * predicate; a shell comment is one line of a command and has none.
 */
function gatesInLine(
  line: string,
  insideCode: (at: number) => boolean = () => false,
): { kind: PipelineEventKind; prNumber: number | null; at: number; quote?: string; toolUseId?: string }[] {
  const out: { kind: PipelineEventKind; prNumber: number | null; at: number; quote?: string; toolUseId?: string }[] = [];
  for (const marker of PROSE_GATE_MARKERS) {
    if (marker.kind === "fix-recheck") {
      // The door only prefilters; each statement is read where it stands.
      if (!FIX_LOOP_DOORS.get(marker.kind)!.test(line)) continue;
      for (const r of recheckStatementsInLine(line, insideCode)) out.push({ kind: marker.kind, prNumber: null, ...r });
      continue;
    }
    const hit =
      marker.kind === "gate-verify"
        ? verifyHit(marker.re, line, insideCode)
        : marker.kind === "gate-split-check"
          ? splitHit(marker.re, line, insideCode)
          : (FIX_LOOP_DOORS.get(marker.kind) ?? marker.re).exec(line);
    if (!hit || insideCode(hit.index)) continue;
    if (marker.kind === "class-check" || marker.kind === "rebuild-check") {
      // The door has no `PHRASE_TAIL`, so it asks the tail's quotation
      // question itself (fix round 1): a phrase inside an open quote is pasted.
      if (quoteOpenBefore(line, hit.index + hit[0].length)) continue;
      // MINTED ON THE LINE, QUOTED FROM ITS MATCH (v24, issue #243). The
      // 512-byte quote could cut the verb of a long statement and drop the row;
      // when the raw quote does not re-read as the line's statement, the
      // normalized text is stored instead, which the ledger re-reads alike.
      const stmt = line.slice(hit.index);
      const st = parseFixLoopStatement(marker.kind, stmt);
      if (!st) continue;
      const q = fixLoopQuote(marker.kind, stmt, st);
      if (q === null) continue;
      out.push({ kind: marker.kind, prNumber: null, at: hit.index, quote: q });
      continue;
    }
    let prNumber: number | null = null;
    if (marker.kind === "gate-campaign") {
      const m = CAMPAIGN_PR_RE.exec(line);
      if (m) prNumber = Number(m[1]);
    }
    out.push({ kind: marker.kind, prNumber, at: hit.index });
    // The compressed campaign line, and the review floor's inline exemption:
    // further gates stated MID-line, only inside a line that has already
    // matched as the gate they ride on. `kind` keeps them apart at the same seq.
    const inline =
      marker.kind === "gate-campaign"
        ? CAMPAIGN_INLINE_CLAUSES
        : marker.kind === "gate-closing"
          ? CLOSING_INLINE_CLAUSES
          : marker.kind === "gate-review-floor"
            ? REVIEW_FLOOR_INLINE_CLAUSES
            : marker.kind === "triviality"
              ? TRIVIALITY_INLINE_CLAUSES
              : null;
    for (const clause of inline ?? []) {
      const c =
        clause.kind === "gate-verify"
          ? verifyHit(clause.re, line, insideCode)
          : clause.kind === "gate-split-check"
            ? splitHit(clause.re, line, insideCode)
            : clause.re.exec(line);
      if (c && !insideCode(c.index) && !quoteOpenBefore(line, c.index)) {
        out.push({ kind: clause.kind, prNumber: null, at: c.index });
      }
    }
  }
  return out;
}

/**
 * THE `# verify:` CHANNEL: a `# verify: <line>` comment at the top of a tool
 * call IS the statement of a verify line or a skipped pass, as `# gate:` is on
 * a merge command. Two calls carry it: an implementer launch's prompt (v40,
 * round-20 P1, E8) and any Bash command (v43), whatever its result, because
 * Claude Code can store prose between tool calls only as a paraphrase and
 * stores a call word for word. claude-skills `hooks/verify-gate-deny.sh`
 * reads the same lines with this anchor: case-sensitive, leading only (blank
 * lines and `FIX_LOOP_COMMENT_RE` lines allowed, the first other line ends the
 * block, a `# gate:` line included), the text after `verify:` read by the prose
 * grammar (`gatesInLine`). So a `# verify:` line under a `# gate:` line is a copy. A
 * reviewer launch's is no statement: the extractor reads launches only on
 * `IMPLEMENTER_AGENT_TYPES`.
 * Shared case table: `test/fixtures/verify-answer-cases.json`.
 */
export const VERIFY_COMMENT_RE = /^[ \t]*#[ \t]*verify:[ \t]*/;

/**
 * A rebuild or class check as a leading comment (v45): the statement itself
 * after the `#`, with no second label (`# rebuild check: PR 3 — …`), in any
 * casing, as the prose door reads it. It stands among the `# verify:` lines in
 * any order. Only a Bash command's states a decision; on a launch prompt it is
 * passed over, so a `# verify:` line below it is still read.
 */
const FIX_LOOP_COMMENT_RE = /^[ \t]*#[ \t]*(?=(?:rebuild[ \t]+check|class[ \t]+check|klassesjekk(?:en)?)\b)/i;

/** The leading statement comments of a launch prompt or a Bash command, each without its `#` (and `verify:`). */
function leadingStatementComments(text: string): { verify: string[]; fixLoop: string[] } {
  const out = { verify: [] as string[], fixLoop: [] as string[] };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const verify = VERIFY_COMMENT_RE.exec(line);
    const m = verify ?? FIX_LOOP_COMMENT_RE.exec(line);
    if (!m) break;
    (verify ? out.verify : out.fixLoop).push(line.slice(m[0].length).trim());
  }
  return out;
}

/** The text after `verify:` of each leading `# verify:` line of a launch prompt or a Bash command. */
export function leadingVerifyComments(text: string): string[] {
  return leadingStatementComments(text).verify;
}

/** The rebuild and class checks a Bash command's leading comments state, as prose would mint them. */
function fixLoopCommentStatements(command: string): { kind: PipelineEventKind; quote: string }[] {
  return leadingStatementComments(command).fixLoop.flatMap((line) =>
    gatesInLine(line).flatMap((g) =>
      (g.kind === "rebuild-check" || g.kind === "class-check") && g.quote ? [{ kind: g.kind, quote: g.quote }] : [],
    ),
  );
}

/** The leading `# verify:` lines that state a verify line `gatesInLine` mints, quoted. */
export function verifyCommentStatements(text: string): string[] {
  return leadingVerifyComments(text)
    .filter((rest) => gatesInLine(rest).some((g) => g.kind === "gate-verify"))
    .map((rest) => quote(rest));
}

/**
 * The CLI's `<forked-skill-launch>{json}</forked-skill-launch>` record. Cut by
 * index, with no length cap: the JSON carries the run's arguments, and a
 * `/code-review` with a pasted brief runs past any fixed bound (fix round 2).
 */
const FORKED_SKILL_LAUNCH_OPEN = "<forked-skill-launch>";
const FORKED_SKILL_LAUNCH_CLOSE = "</forked-skill-launch>";

/**
 * The fork a typed `/code-review` launched, off the system entry that records
 * it (`Running in the background as @code-review` + `<forked-skill-launch>`),
 * or null for any other skill or shape.
 */
export function forkedReviewLaunch(content: string): { agentId: string; description: string } | null {
  const open = content.indexOf(FORKED_SKILL_LAUNCH_OPEN);
  if (open < 0) return null;
  const from = open + FORKED_SKILL_LAUNCH_OPEN.length;
  // The record ends at the first close tag after which the JSON parses: JSON
  // does not escape `<`, so arguments quoting the tag hold an early one (v26).
  for (let close = content.indexOf(FORKED_SKILL_LAUNCH_CLOSE, from); close > from; ) {
    let rec: any;
    try {
      rec = JSON.parse(content.slice(from, close));
    } catch {
      close = content.indexOf(FORKED_SKILL_LAUNCH_CLOSE, close + 1);
      continue;
    }
    if (String(rec?.skillName ?? "").replace(/^\//, "") !== REVIEW_SKILL_NAME) return null;
    if (typeof rec.agentId !== "string" || !/^[\w-]{1,64}$/.test(rec.agentId)) return null;
    return { agentId: rec.agentId, description: typeof rec.description === "string" ? rec.description : "" };
  }
  return null;
}

/**
 * THE GATE HOOKS' REFUSALS (markers v39, round-20 P3), each anchored at the
 * start of the errored result, so a result that only QUOTES a refusal is not
 * one (499cc4fe). Case table: `test/fixtures/hook-refusal-cases.json`.
 *
 * Claude Code wraps a PreToolUse hook's exit-2 stderr as
 * `[Error: ]PreToolUse:<tool> hook error: [<command>]: <stderr>`, where the
 * bracket may instead read `[command hook N]` (2.1.319+; session ee41d10a), so
 * the opener alone names the hook there.
 * - The merge gate: `DENIAL_RE` in claude-skills `hooks/merge-gate-deny.sh`,
 *   verbatim, so the hook and the ledger read one denial alike. Its openers:
 *   `Merge DENIED`/`Compose DENIED`, and `broken()`'s fail-closed
 *   `merge-gate hook broken (python exit N): denying …` (fix round 1).
 * - The verify gate (P1's `hooks/verify-gate-deny.sh`, built in v40): its
 *   opener `Launch DENIED`, on an `Agent` or `Task` call, fixed here first;
 *   the hook's harness checks its real refusal against this regex.
 */
export const MERGE_GATE_REFUSAL_RE =
  /^(?:Error: )?PreToolUse:Bash hook error: (?:\[(?:[^\]\n]*merge-gate-deny[^\]\n]*|command hook \d+)\]: )?(?:(?:Merge|Compose) DENIED|merge-gate hook broken \()/;
export const VERIFY_GATE_REFUSAL_RE =
  /^(?:Error: )?PreToolUse:(?:Agent|Task) hook error: (?:\[(?:[^\]\n]*verify-gate-deny[^\]\n]*|command hook \d+)\]: )?Launch DENIED/;
/**
 * opencode stores a plugin's thrown message bare, as the part's `state.error`
 * (no harness wrapper; v1 parts on the laptop read 2026-11-30). The merge-gate
 * plugin throws the shell hook's stderr — `Merge DENIED`/`Compose DENIED`,
 * after the one-line `--help` note when the merge carried `--help`, or the
 * plugin-payload opener `DENIED — the merge-gate plugin sent` — or its own
 * `merge-gate: … denied` / `merge-gate hook …: denied` messages, or
 * `merge-gate plugin could not run …`, or the hook's fail-closed
 * `merge-gate hook broken (…` stderr (fix round 1). The verify plugin (P2) throws
 * `Launch DENIED`.
 */
export const OPENCODE_MERGE_GATE_REFUSAL_RE =
  /^(?:Error: )?(?:(?:For the usage, run `gh help pr merge`[^\n]*\n)?(?:Merge|Compose) DENIED|DENIED — the merge-gate plugin sent |merge-gate(?::| hook )[^\n]*: denied\b|merge-gate hook broken \(|merge-gate plugin could not run )/;
export const OPENCODE_VERIFY_GATE_REFUSAL_RE = /^(?:Error: )?Launch DENIED/;

/** Which gate hook refused the call whose errored result reads `text`, or null. */
export function hookRefusal(text: string, opencode: boolean): "merge" | "verify" | null {
  const t = text.trimStart();
  if ((opencode ? OPENCODE_MERGE_GATE_REFUSAL_RE : MERGE_GATE_REFUSAL_RE).test(t)) return "merge";
  if ((opencode ? OPENCODE_VERIFY_GATE_REFUSAL_RE : VERIFY_GATE_REFUSAL_RE).test(t)) return "verify";
  return null;
}

/**
 * Every pipeline marker one transcript entry carries.
 *
 * TWO GATES run before any phrase is looked for, and both are noise defenses
 * with a measured reason:
 *
 * 1. ENTRY TYPE. Prose kinds come from ASSISTANT entries only. User, attachment
 *    and queue-operation entries carry the injected CLAUDE.md text — which
 *    contains every one of these phrases verbatim — and are the single largest
 *    source of raw phrase hits in the corpus.
 * 2. TOOL BLOCK TYPE. Tool-side kinds come from `Bash` (and, for `review-launch`,
 *    `Agent`) blocks only. A `Read`/`Edit`/`Write` block produces NO event of any
 *    kind, which closes the whole editing-the-rules class: writing "review
 *    floor: …" into `mimir/log.md`, an audit blog or a skill file can never
 *    register. The granularity is per BLOCK, not per entry — one assistant entry
 *    routinely reads CLAUDE.md and runs `gh pr merge`, and it must keep its
 *    merge.
 *
 * The caller applies the third defense (main transcripts only) at file level,
 * and the fourth (only count gates in merge-shaped sessions) is a view.
 */
export function pipelineEventsFromEntry(
  entry: unknown,
  ctx: ParseContext,
  state: PipelineScanState,
): PipelineEvent[] {
  const obj = entry as any;
  // A `pr-link` line names a PR's repo (v38) and mints nothing: it has no uuid.
  if (obj?.type === "pr-link") {
    notePrLink(obj, state);
    return [];
  }
  const uuid = typeof obj?.uuid === "string" ? obj.uuid : "";
  // The row's identity is (uuid, kind, tool_use_id, seq); an entry that cannot
  // be identified cannot be de-duplicated on a re-read, so it yields nothing.
  if (!uuid) return [];
  // ...and, like `review_run`, an entry with no timestamp yields nothing: every
  // question these rows answer is "when", and a row stamped "" answers it wrong
  // rather than not at all.
  const timestamp = typeof obj.timestamp === "string" ? obj.timestamp : "";
  if (!timestamp) return [];

  const sessionId = typeof obj.sessionId === "string" ? obj.sessionId : null;
  // Derived LAZILY: `normalizeProject` walks the filesystem looking for a `.git`,
  // and the overwhelming majority of entries carry no marker at all.
  let cachedProject: string | null = null;
  const project = () => (cachedProject ??= projectOf(obj, ctx));

  const out: PipelineEvent[] = [];
  // Idempotent within the entry, for the same reason the sinks are idempotent
  // across reads: the same fact is reachable by more than one rule (a compressed
  // campaign line's split-check clause is found both by the line anchor's
  // sentence alternative and by the mid-line re-scan), and offering it twice
  // would leave the Map and SQLite sinks agreeing only by accident.
  const push = (
    kind: PipelineEventKind,
    seq: number,
    quoted: string,
    opts: { toolUseId?: string; prNumber?: number | null; repo?: string | null } = {},
  ) => {
    const toolUseId = opts.toolUseId ?? "";
    if (out.some((e) => e.kind === kind && e.seq === seq && e.toolUseId === toolUseId)) return;
    out.push({
      host: ctx.host,
      sessionId,
      uuid,
      timestamp,
      project: project(),
      kind,
      seq,
      toolUseId,
      prNumber: opts.prNumber ?? null,
      repo: opts.repo ?? null,
      quote: quoted,
      markersVersion: PIPELINE_MARKERS_VERSION,
    });
  };

  // --- The result half, from a tool_result user entry ------------------------
  // Emitted for the ids `pendingMerges` is holding, and only when the result is
  // neither an error nor a text stating a failure the pipe swallowed: a refused
  // or failed merge must leave its command unconfirmed, which is exactly what
  // the absence of this row means.
  const content = obj?.message?.content;
  // A `gh pr create` result names the PR's repo (v38) — see `RepoHint`.
  noteCreatedHints(obj, state);
  if (Array.isArray(content) && (state.pendingMerges.size || state.backgroundMerges.size)) {
    let seq = -1;
    for (const block of content) {
      seq++;
      if (block?.type !== "tool_result") continue;
      const id = block.tool_use_id;
      if (typeof id !== "string") continue;
      if (!state.outputReads.has(id) && !state.pendingMerges.has(id) && !state.seedOutputReads) continue;
      if (block.is_error === true) continue;
      const tur = obj.toolUseResult;
      if (typeof tur === "string" && /^Error\b/i.test(tur)) continue;
      if (tur && typeof tur === "object" && tur.interrupted === true) continue;
      const text = messageContentText(block.content, false) ?? "";
      // A result this read cannot pair, bearing merge evidence, on a resumed
      // read with background merges: its tool_use may be in the head.
      if (!state.outputReads.has(id) && !state.pendingMerges.has(id)) {
        if (!bearsMergeEvidence(text)) continue;
        state.seedOutputReads!();
        delete state.seedOutputReads;
      }
      const readOf = state.outputReads.get(id);
      const bgMerge = readOf ? state.backgroundMerges.get(readOf) : undefined;
      if (bgMerge) {
        // A read of a BACKGROUND merge's output (v27): evidence filed on the
        // MERGE's tool_use_id, a failure included, since the view lets it
        // outrank the notification's exit 0.
        const kind = mergeOutcome(text, bgMerge, true);
        const where = { toolUseId: bgMerge.toolUseId, prNumber: bgMerge.prNumber, repo: bgMerge.repo };
        if (kind) push(kind, seq, quote(text || "(no output)"), where);
        continue;
      }
      const pending = state.pendingMerges.get(id);
      if (!pending) continue;
      const where = { toolUseId: id, prNumber: pending.prNumber, repo: pending.repo };
      const bg = BACKGROUND_RESULT_RE.exec(text.trimStart());
      if (bg) {
        // Started, not finished: remembered by its task id, and recorded so a
        // later increment's seed knows the task too.
        state.backgroundMerges.set(bg[1]!, { ...pending, toolUseId: id });
        push("merge-bg", seq, quote(text), where);
        continue;
      }
      // A failure mints nothing (its absence is what "unconfirmed" means); a
      // queue notice or an enqueue verb mints `merge-queued`, else `merge-ok`.
      const kind = mergeOutcome(text, pending, false);
      if (kind === "merge-failed" || kind === null) continue;
      push(kind, seq, quote(text || "(no output)"), where);
    }
  }

  // A branch rename's result: `branch-rename-ok` only when every rename in
  // the call ran by rule C (`renameResultRan`, fix round 2), judged with the
  // context stored at command time. A veto: an interrupt, a background start,
  // or an error that is not the block's non-zero exit (a permission denial,
  // a hook refusal, an opencode part in `error`, a killed command).
  if (Array.isArray(content) && state.pendingRenames.size) {
    let seq = -1;
    for (const block of content) {
      seq++;
      if (block?.type !== "tool_result") continue;
      const id = block.tool_use_id;
      const renames = typeof id === "string" ? state.pendingRenames.get(id) : undefined;
      if (!renames) continue;
      state.pendingRenames.delete(id);
      const text = messageContentText(block.content, false) ?? "";
      const tur = obj.toolUseResult;
      const exited =
        /^Exit code [1-9]\d*\b/.test(text) ||
        (typeof obj.opencodeExit === "number" && obj.opencodeExit !== 0);
      const errored = block.is_error === true || (typeof tur === "string" && /^Error\b/i.test(tur));
      const veto =
        (tur && typeof tur === "object" && tur.interrupted === true) ||
        (errored && !exited) ||
        BACKGROUND_RESULT_RE.test(text.trimStart());
      const clean = !errored && !exited;
      if (!renames.every((r) => renameResultRan(r, text, veto, clean))) continue;
      push("branch-rename-ok", seq, quote(text || "(no output)"), { toolUseId: id });
    }
  }

  // A call a gate hook refused (v39) — see `hook-refused` and `hookRefusal`.
  // opencode: only the entry `refused()` builds from a part in `error` (fix
  // round 1 F1) — a completed shell part with a non-zero exit is an errored
  // result here too, and its output is the command's, not a plugin's.
  if (Array.isArray(content) && (ctx.opencode !== true || obj.opencodeRefusal === true)) {
    let seq = -1;
    for (const block of content) {
      seq++;
      if (block?.type !== "tool_result" || block.is_error !== true) continue;
      const id = block.tool_use_id;
      if (typeof id !== "string" || !id) continue;
      const text = messageContentText(block.content, false) ?? "";
      if (hookRefusal(text, ctx.opencode === true)) push("hook-refused", seq, quote(text), { toolUseId: id });
    }
  }

  // A background task's end, as the HARNESS notes it (v27): a completed task
  // with exit 0 records `merge-ok`, or `merge-queued` for an enqueue verb
  // (`--auto`, an enqueue mutation; fix round 1). A read of the output that
  // showed a queue notice or a failure outranks it in the view, whichever came
  // first (#3545's notification came before the read that showed the notice).
  if (state.backgroundMerges.size) {
    const note = harnessNotification(obj);
    for (const m of note.includes("<task-notification>") ? note.matchAll(TASK_NOTIFICATION_RE) : []) {
      const bg = state.backgroundMerges.get(m[1]!);
      if (!bg || m[2] !== "completed" || !/\(exit code 0\)/.test(m[0])) continue;
      const kind = bg.enqueue ? "merge-queued" : "merge-ok";
      push(kind, 0, quote(m[0]), { toolUseId: bg.toolUseId, prNumber: bg.prNumber, repo: bg.repo });
    }
  }

  // --- The USER-entry kinds --------------------------------------------------
  // See `REVIEW_TYPED_TAG_RE` for why the typed `/code-review` has to be read
  // here and nowhere else, and `campaign-skill` for why the typed
  // `/fable-orchestrate` joins it. The guards are the whole precision story: a
  // plain STRING content on a real, non-meta, non-sidechain user turn. Injected
  // CLAUDE.md text, skill preambles and tool results are all block arrays or
  // meta entries, and those carry the phrases constantly.
  // A typed `/code-review` that forked: see `review-fork`.
  if (obj.type === "system" && !obj.isSidechain && typeof obj.content === "string") {
    const fork = forkedReviewLaunch(obj.content);
    if (fork) push("review-fork", 0, quote(fork.description), { toolUseId: fork.agentId });
  }

  if (obj.type === "user" && obj.message?.role === "user" && !obj.isMeta && !obj.isSidechain) {
    const typed = typeof obj.message.content === "string" ? obj.message.content.trim() : "";
    if (typed && (REVIEW_TYPED_TAG_RE.test(typed) || REVIEW_TYPED_BARE_RE.test(typed))) {
      // Placed by its own arguments (v22, `codeReviewArgsTarget`): one event per
      // PR named, the k-th at `k * LAUNCH_REF_SEQ_STRIDE`, each with a declared
      // repo token; a target block naming no PR is one `=!` event, which credits
      // nothing (v37); anything else is one event with no token, which the ledger
      // places by the clock as before.
      const target = codeReviewArgsTarget(typedReviewArgs(typed));
      if (target.kind === "clock") push("review-typed", 0, quote(typed));
      else if (target.kind === "none") push("review-typed", 0, quote(typed), { prNumber: null, repo: TARGET_DECLARES_NOTHING });
      else
        target.prs.forEach((t, k) =>
          push("review-typed", k * LAUNCH_REF_SEQ_STRIDE, quote(typed), {
            prNumber: t.pr,
            repo: declaredRepoToken(t.repo, t.hint),
          }),
        );
    }
    if (typed && CAMPAIGN_SKILL_TYPED_RE.test(typed)) {
      push("campaign-skill", 0, quote(typed));
    }
    // The model-started `/code-review`, off its tool_result — see
    // `REVIEW_SKILL_RESULT_RE`. Keyed on the result block's `tool_use_id`.
    const results = Array.isArray(content)
      ? content.filter((b: any) => b?.type === "tool_result").length
      : 0;
    if (results === 1 && obj.toolUseResult?.commandName === REVIEW_SKILL_NAME) {
      let seq = -1;
      for (const block of content) {
        seq++;
        if (block?.type !== "tool_result" || block.is_error === true) continue;
        const text = (messageContentText(block.content, false) ?? "").trim();
        if (!REVIEW_SKILL_RESULT_RE.test(text)) continue;
        push("review-skill", seq, quote(text), {
          toolUseId: typeof block.tool_use_id === "string" ? block.tool_use_id : "",
        });
      }
    }
  }

  if (!isAssistantProseEntry(obj)) return out;

  // --- Prose kinds -----------------------------------------------------------
  const prose = assistantTextFromEntry(obj)?.slice(0, MAX_MARKER_TEXT_LEN);
  if (prose) {
    const lines = prose.split("\n");
    // Backticks seen in the lines BEFORE the current one — see `insideCode`.
    let ticksBefore = 0;
    // ...and whether a FENCE is open, which parity cannot answer — see
    // `FENCE_LINE_RE`. A fence line is neither prose nor part of the parity run.
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (FENCE_LINE_RE.test(line)) {
        inFence = !inFence;
        ticksBefore = 0;
        continue;
      }
      if (inFence) continue;
      const ticksHere = ticksBefore;
      ticksBefore += countTicks(line);
      if (!line.trim()) continue;
      /** Is the match at `at` inside a markdown code span? */
      const insideCode = (at: number) =>
        (ticksHere + countTicks(line.slice(0, at))) % 2 === 1;
      // The line's gates, and the clauses riding inside them — see
      // `gatesInLine`, which the merge command's `# gate:` comment reads with.
      for (const g of gatesInLine(line, insideCode)) {
        // A fix-loop decision carries the quote it was minted on (from its
        // match): it rides a campaign gate line as often as it opens one.
        push(g.kind, i, g.quote ?? quote(line), { prNumber: g.prNumber, toolUseId: g.toolUseId });
      }
      // The compressed campaign line's third clause needs no special case: the
      // ci-paused scan below is already per-line and not anchored to the opening.
      // Quoted AROUND the match for the same reason a merge command is: this is
      // the one prose kind whose phrase is routinely a clause deep inside a long
      // line, and a quote cut at 512 bytes from the front showed everything
      // except the sentence that produced the row.
      const ciLine = CI_PAUSED_RE.exec(line);
      if (ciLine && !insideCode(ciLine.index)) {
        push("ci-paused", i, quoteAround(line, ciLine.index));
      }
    }
  }

  // --- Tool-side kinds -------------------------------------------------------
  if (!Array.isArray(content)) return out;
  let seq = -1;
  for (const block of content) {
    seq++;
    if (block?.type !== "tool_use") continue;
    const id = typeof block.id === "string" ? block.id : "";
    // Where this block says a PR lives, for a later composition (v19) — see
    // `RepoHint`. Before the block is read, which costs nothing: a block that
    // names its own PR's repo is step 1 of `composedRepo` anyway.
    noteRepoHints(obj, ctx, state, project, block);
    // A call that reads a background merge's output (v27): a `cat`/`tail` or
    // Read of `tasks/<id>.output`, or a task-output tool naming the id.
    if (id && state.backgroundMerges.size) {
      const input = JSON.stringify(block.input ?? {});
      for (const task of state.backgroundMerges.keys()) {
        if (readsTask(input, task)) {
          state.outputReads.set(id, task);
          break;
        }
      }
    }

    // The campaign declaring itself, tool-side. `campaign-skill`'s comment has
    // the arithmetic; the short version is that the skill TAG survives for
    // exactly one message and only when that message carries a usage row.
    if (block.name === "Skill" && isCampaignSkill(block.input?.skill)) {
      push("campaign-skill", seq, quote(CAMPAIGN_SKILL), { toolUseId: id });
      continue;
    }

    // The model-started `/code-review`'s ARGUMENTS (v22): see
    // `review-skill-target`. Keyed on the call's id, which the `review-skill`
    // event minted from its result carries too, so no state crosses a read.
    if (block.name === "Skill" && String(block.input?.skill ?? "").replace(/^\//, "") === REVIEW_SKILL_NAME) {
      const args = typeof block.input?.args === "string" ? block.input.args.slice(0, MAX_MARKER_TEXT_LEN) : "";
      const target = codeReviewArgsTarget(args);
      if (target.kind === "none") {
        push("review-skill-target", seq, quote(args), { toolUseId: id, prNumber: null, repo: TARGET_DECLARES_NOTHING });
      } else if (target.kind === "prs") {
        target.prs.forEach((t, k) =>
          push("review-skill-target", seq + k * LAUNCH_REF_SEQ_STRIDE, quote(args), {
            toolUseId: id,
            prNumber: t.pr,
            repo: declaredRepoToken(t.repo, t.hint),
          }),
        );
      }
      continue;
    }

    if (block.name === "Agent" || block.name === "Task") {
      const type = block.input?.subagent_type;
      if (typeof type !== "string" || !id) continue;
      // The launch PROMPT, which no existing sink stores: `agent_links` keeps
      // only the 80-char `description`, and the PR under review is routinely
      // named in the prompt and nowhere else.
      const prompt = typeof block.input?.prompt === "string" ? block.input.prompt : "";
      const text = prompt.slice(0, MAX_MARKER_TEXT_LEN);
      // An implementer launch's `# verify:` lines (v40, E8): each one a
      // statement, keyed on the launch's id.
      if (IMPLEMENTER_AGENT_TYPES.has(type)) {
        verifyCommentStatements(text).forEach((q, k) =>
          push("gate-verify", seq + k * LAUNCH_REF_SEQ_STRIDE, q, { toolUseId: id }),
        );
      }
      // A reviewer BY NAME, or by the brief's shape under the classifier the
      // launch's date and provider pick (v35) — see `isReviewLaunch`.
      if (!isReviewLaunch(type, text, { at: timestamp, opencode: ctx.opencode === true })) continue;
      // One event PER candidate ref (fix round 1), the k-th at `seq + k *
      // LAUNCH_REF_SEQ_STRIDE` so the event key stays unique; the ledger folds
      // them back into one launch by `tool_use_id`. A launch naming none is
      // one event with no PR, as before.
      //
      // A brief with `Review target:` lines (v22) is stored by those lines
      // ALONE, each repo token declared (`declaredRepoToken`), and none of the
      // prose rules run on it; each branch line is one event with its declared
      // token and no PR, which the ledger credits to the PR whose head that
      // branch was (v26, `PrHeadRef`), or became by a rename (v41).
      const launchQuote = quote(text || type);
      // A target block whose lines ALL fail to parse declares nothing (v37): it
      // reaches neither the clock nor the prose rules, which read an owner-less
      // `meadow-kode-wiki@main` brief as #799, #788, #291 and #2267.
      const declared = reviewTargetLines(text) ?? (leadingTargetBlock(text).refs.length ? { prs: [], branches: [] } : null);
      // A block naming PRs AND branches stores both, PRs first (v41): before,
      // its branch lines were dropped, and example-org/meadow-e2e-tests #417's
      // reviewer, whose second line named #417's head, credited only #170.
      const events: [number | null, string | null][] = declared
        ? declared.prs.length || declared.branches.length
          ? [
              ...declared.prs.map((t): [number, string] => [t.pr, declaredRepoToken(t.repo)]),
              ...declared.branches.map((b): [null, string] => [null, declaredRepoToken(b)]),
            ]
          : [[null, declaredRepoToken(null)]]
        : // A joined ref is stored with a `+` in front (`+muninn`, `+` alone
          // for no word): the column is the only place the list survives.
          launchPrRefs(text).map((ref) => [ref.pr, ref.joined ? `+${ref.repo ?? ""}` : ref.repo]);
      if (!events.length) push("review-launch", seq, launchQuote, { toolUseId: id });
      events.forEach(([prNumber, repo], k) =>
        push("review-launch", seq + k * LAUNCH_REF_SEQ_STRIDE, launchQuote, { toolUseId: id, prNumber, repo }),
      );
      // A reviewer brief that says the repo's CI is paused is the session
      // stating it, and 7 of 152 real briefs carry the line. This branch used to
      // `continue` before the scan, so none of them were ever recorded. Quoted
      // AROUND the match: a brief states it after the repo and the diff, so a
      // quote from byte 0 showed the assignment and not the claim.
      const ciBrief = CI_PAUSED_RE.exec(text);
      if (ciBrief) push("ci-paused", seq, quoteAround(text, ciBrief.index), { toolUseId: id });
      // A target line it could not read is stated, not dropped (v26).
      malformedTargetLines(text).forEach((line, k) =>
        push("review-target-malformed", seq + k * LAUNCH_REF_SEQ_STRIDE, quote(line.trim()), { toolUseId: id }),
      );
      continue;
    }

    if (block.name !== "Bash") continue;
    const raw = block.input?.command;
    if (typeof raw !== "string" || !raw) continue;
    const command = raw.slice(0, MAX_MARKER_TEXT_LEN);
    // The command's leading `# verify:` lines (v43), as on a launch above.
    verifyCommentStatements(command).forEach((q, k) =>
      push("gate-verify", seq + k * LAUNCH_REF_SEQ_STRIDE, q, { toolUseId: id }),
    );
    // ...and its `# rebuild check:` and `# class check:` lines (v45).
    fixLoopCommentStatements(command).forEach((s, k) =>
      push(s.kind, seq + k * LAUNCH_REF_SEQ_STRIDE, s.quote, { toolUseId: id }),
    );
    // THE LEADING `#` COMMENTS COME OUT FIRST (v13) — before the heredoc split
    // and before the lexer, because a leading comment is neither. See
    // `maskLeadingComments` for the two merges this lost.
    const { text: uncommented, gateComment } = maskLeadingComments(command);
    const reading = lexBashBlock(block, uncommented);
    const { outside, bodies } = reading;

    // THE VERB IS LOCATED ON THE LEXER'S VIEW (`lexCommand`), which blanks
    // quoted spans, comments and escapes: command position is a character
    // class, and a quoted argument may contain every character in it. `gh pr
    // create --fill && echo "\ngh pr merge --subject 'Fake subject (#42)'" && gh
    // pr merge --squash` matched the verb INSIDE the echo string and never saw
    // the real merge at the end. The view preserves LENGTH, so every offset
    // taken from it — the quote window, `mergeRepo`'s `cd` search,
    // `subjectPrNumber`'s scan — indexes `outside`.
    //
    // A command the shell would reject (a quote left open) is read as the
    // shell reads it (fix round 2): nothing from the line that opened the
    // quote runs, so `echo don't && gh pr merge --squash` is no merge. A
    // re-read of raw text is the phantom class (`echo "\ngh pr merge 999"`, 499cc4fe).
    //
    // v27: the FIRST merge verb `mergeVerbs` finds, by the literal rule (C6).
    const merge = mergeVerbs(reading)[0] ?? null;
    if (merge) {
      // `verbAt` is the offset of `gh`. The number comes off the verb's own
      // arguments (an unquoted number or a PR URL; `gh pr merge "113"` names
      // none), else, for `gh pr merge`, off its own `--subject` — see
      // `subjectPrNumber` for why the result's `/pull/N` is not a third source.
      const verbAt = merge.verbAt;
      const prNumber =
        merge.pr ?? (merge.kind === "pr-merge" ? subjectPrNumber(outside, verbAt, reading.view) : null);
      const repo =
        merge.slug ??
        (merge.kind === "pr-merge"
          ? mergeRepo(reading, verbAt, prNumber, ctx, project(), state, sessionId, timestamp)
          : (cdRepo(reading.code, verbAt, ctx, project(), reading.workdir) ?? project()));
      // Remembered for the result half — see `PipelineScanState`.
      const landed = merge.kind === "pr-merge" ? landedExpectation(outside, verbAt, reading.view) : null;
      if (id) {
        state.pendingMerges.set(id, {
          prNumber,
          repo,
          landed,
          enqueue: merge.enqueue,
          api: merge.kind !== "pr-merge",
        });
      }
      push("merge-cmd", seq, quoteAround(outside, verbAt), {
        toolUseId: id,
        prNumber,
        repo,
      });
      // The verb's flags and its landed expectation, PERSISTED for the
      // increment seed, which otherwise re-derives them off the 512-byte quote
      // window above (v27 fix round 1; the landed line since v32, #256): on
      // every merge-cmd since v27 fix round 2, `plain` included.
      if (id) push("verb-flags", seq, verbFlagsQuote(merge, outside, landed), { toolUseId: id, prNumber, repo });
      // THE GATE ON THE COMMAND (round-10 R10-1). The comment is the channel
      // the R9-1 deny hook reads, and the practice uses it (the round-10 audit
      // measured 43 of 43 merge invocations carrying it across both hosts). It
      // rides on the MERGE'S OWN `tool_use_id`, which is the strongest
      // association the ledger can be handed — no window, no ordering, no
      // heuristic — and the ledger keeps it apart from the prose channel rather
      // than summing the two.
      //
      // Only beside a merge, because that is all the comment ever claims: a
      // `# gate:` line on a command that merges nothing is a gate for no merge.
      // And only where the comment states one of the hook's four PHRASES, so
      // the two ends agree about which comments are gates at all.
      if (
        gateComment &&
        GATE_COMMENT_PHRASE_RE.test(gateComment) &&
        !GATE_COMMENT_TEMPLATE_RE.test(gateComment)
      ) {
        for (const g of gatesInLine(gateComment)) {
          if (!COMMAND_GATE_KINDS.has(g.kind)) continue;
          push(g.kind, seq, quote(gateComment), { toolUseId: id, prNumber: g.prNumber });
        }
        // ...and the CI-paused clause the review-floor statement adds (v17). The
        // comment is blanked out of `outside` before the command-wide scan below
        // runs, so without this read a clause stated only here minted nothing,
        // while since skills `b5d0d24` this line is the statement.
        const ciGate = CI_PAUSED_RE.exec(gateComment);
        if (ciGate) push("ci-paused", seq, quoteAround(gateComment, ciGate.index), { toolUseId: id });
      }
    }

    // A branch rename (v41): what a branch target reviewed under the old name
    // is followed through (`renamedBranches` in the ledger). `repo` is
    // `<old>:<new> <repo key>`, or `<old>:<new>` when the repo cannot be read
    // (fix round 1 F2, `renameRepo`); the command is remembered so its result
    // can say it ran (`branch-rename-ok`, fix round 1 F1).
    if (id) {
      branchRenames(reading).forEach((r, k) => {
        const key = renameRepo(r, reading, ctx, obj.cwd, project());
        const rc = renameContext(reading, r.at);
        push("branch-rename", seq + k * LAUNCH_REF_SEQ_STRIDE, renameContextTag(rc) + quoteAround(outside, r.at), {
          toolUseId: id,
          repo: `${r.from}:${r.to}${key ? ` ${key}` : ""}`,
        });
        const list = state.pendingRenames.get(id) ?? [];
        list.push({ from: r.from, to: r.to, ctx: rc });
        state.pendingRenames.set(id, list);
      });
    }

    // A composed squash message: BOTH rules, and each rejects a different real
    // class. The SHAPE rejects the clipboard-handoff prompts this pipeline
    // mandates copying; the HEREDOC rejects `git log --oneline | pbcopy`, whose
    // every line is subject-shaped — and searching only INSIDE the bodies is
    // what keeps `git log … | pbcopy && cat > notes.md <<EOF` from taking its
    // subject off the git-log side of the `&&`.
    {
      const subject = composedSubjectOf(reading);
      if (subject) {
        push("squash-composed", seq, quote(subject.line), {
          toolUseId: id,
          prNumber: subject.pr,
          repo: composedRepo(reading, subject.pr, ctx, state, sessionId, timestamp, project),
        });
        // THE GATE ON THE COMPOSE COMMAND (v19, round-12 R12-1), for a merge
        // done in the GitHub UI: skills `16b2888` makes the `# gate:` first line
        // of the `pbcopy` command that composes the squash message the
        // statement, because a UI merge has no merge command to carry it. Read
        // exactly as the merge command's comment is, and keyed on THIS block's
        // `tool_use_id` — the ledger credits it to the composed row only (see
        // `MergeRow.composeToolUseIds`). A block that also merged has already
        // minted the same kinds at the same seq above, and `push` keeps one.
        if (
          !merge &&
          gateComment &&
          GATE_COMMENT_PHRASE_RE.test(gateComment) &&
          !GATE_COMMENT_TEMPLATE_RE.test(gateComment)
        ) {
          for (const g of gatesInLine(gateComment)) {
            if (!COMMAND_GATE_KINDS.has(g.kind)) continue;
            push(g.kind, seq, quote(gateComment), { toolUseId: id, prNumber: g.prNumber });
          }
          const ciGate = CI_PAUSED_RE.exec(gateComment);
          if (ciGate) push("ci-paused", seq, quoteAround(gateComment, ciGate.index), { toolUseId: id });
        }
      }
    }

    // One per block: the same sentence repeats inside a body. Searched OUTSIDE
    // the heredocs first, then inside the bodies that PUBLISH — a PR body or a
    // handoff brief is the session stating the fact, a `cat > docs/x.md <<EOF`
    // is the session editing a page that quotes the rule.
    const ciTexts = [outside, ...bodies.filter(isPublishing).map((b) => b.body.join("\n"))];
    for (const text of ciTexts) {
      const ci = CI_PAUSED_RE.exec(text);
      if (!ci) continue;
      push("ci-paused", seq, quoteAround(text, ci.index), { toolUseId: id });
      break;
    }
  }
  return out;
}

/**
 * `pbcopy`, or the clipboard skill's `clip.sh` by basename, at COMMAND
 * POSITION on the lexer's view — the merge-gate hook's `COPY_RE`
 * (claude-skills `037117a`), so the hook and the ledger agree about which
 * commands compose (fix round 1). Until then the test was `includes("pbcopy")`
 * on the raw text: `echo "then pbcopy it"` beside a `cat > /tmp/m.txt <<'EOF'`
 * composed, and `cat <<'EOF' | ~/.claude/skills/clipboard/clip.sh` did not.
 * The prefixes are the hook's: assignments, `command`, `nohup`, `!`, `time`,
 * and `env`/`timeout`/`xargs` with their options. `clip.sh` in any case (#266:
 * APFS runs `clip.SH`); `pbcopy` in lower case only, as `PbCopy` pastes.
 *
 * A word after an option that starts no option itself is read as its value; an
 * option goes without one only before another option or right before the copy
 * command. Reading the word both ways doubled the work per `env -a` pair and
 * stopped at the engine's step limit, which answers "no match" (#19).
 */
const COPY_AT_COMMAND_RE =
  /(?:^|[\n;&|(`{]|\b(?:then|do|else|if|elif|while|until)[ \t])[ \t]*(?:(?:[A-Za-z_]\w*=\S*|command|nohup|!|time(?:[ \t]+-p)?|(?:env|timeout|xargs)(?:(?:[ \t]+-\S+)+[ \t]+(?:[^\s-]\S*|-))*(?:[ \t]+\d\S*|(?:[ \t]+-\S+)+(?=[ \t]+(?:\S*\/)?(?:pbcopy|[Cc][Ll][Ii][Pp]\.[Ss][Hh])(?![\w.-])))?)[ \t]+)*(?:\S*\/)?(?:pbcopy|[Cc][Ll][Ii][Pp]\.[Ss][Hh])(?![\w.-])/;

/**
 * The squash subject a command composes, or null.
 *
 * Two narrowings on top of the subject SHAPE, both measured (126 real squash
 * compositions in the corpus; this rule finds 125 of them):
 *
 * - INSIDE a heredoc body, never on the command lines around it. A command like
 *   `git log --oneline | pbcopy && cat > notes.md <<EOF …` has subject-shaped
 *   text on both sides of the `&&`, and only one of them is a composed message.
 * - the body's FIRST non-empty line. A squash message opens with its subject, by
 *   construction — and the handoff prompts this pipeline also mandates copying
 *   quote PR numbers in the middle of paragraphs, which is exactly the class the
 *   end-anchored shape alone was measured not to reject in every case.
 *
 * The one composition this misses puts its subject in a shell variable outside
 * the heredoc (`MSG=$(cat <<'EOF' …`), and its cost is bounded: an unconfirmed
 * `squash-composed` never renders as a merge, because the ledger views join
 * these rows to a confirmed merge before showing one.
 */
function squashSubjectIn(
  bodies: { opener: string; body: string[]; tabs?: boolean }[],
): { line: string; pr: number } | null {
  for (const { body, tabs } of bodies) {
    // As bash hands the body over (`<<-` strips leading tabs), and past a
    // leading `# gate:` line, which is a copy of the statement and never the
    // subject (fix round 1, the merge-gate hook's `compose_body`).
    const rows = body.map((l) => (tabs ? l.replace(/^\t+/, "") : l)).filter((l) => l.trim());
    const first = rows[0] !== undefined && GATE_COMMENT_RE.test(rows[0]) ? rows[1] : rows[0];
    if (first === undefined) continue;
    const line = first.replace(/[ \t\r]+$/, "");
    const m = SQUASH_SUBJECT_RE.exec(line);
    if (m) return { line, pr: Number(m[1]) };
  }
  return null;
}

/**
 * The review verdict one entry of a REVIEWER's own transcript states, or null.
 *
 * The caller applies the file-level gate — this runs on subagent transcripts,
 * the exact inverse of the searchable-text corpus's exclusion — and this
 * function applies the reviewer gate, in the SAME two halves the launch side
 * uses: the subagent's own claim about its type (`attributionAgent`, on every
 * one of its assistant lines) OR `launchedAsReviewer`, which the caller derives
 * from the transcript's first line (see `isReviewerTranscriptHead`).
 *
 * The two halves have to be read on different sides of the file boundary, and
 * that is why the second one is a parameter rather than a fact re-derived here:
 * the parent's prompt-shape and the subagent's `attributionAgent` never appear
 * in the same entry, and a row written on the agent-type half alone was blind
 * to every review dispatched before the named reviewer types existed.
 *
 * An implementer type is never a reviewer (v29, ruling E4). The caller says
 * whether the entry ends a turn (`finalEntry`, default true for a caller that
 * hands over the report alone, as opencode does): only such an entry's text,
 * or a handback, is a report. Which report of a transcript the agent's row
 * keeps is `reviewRunFromTranscript`'s choice.
 */
/** The tool a subagent delivers its report through since Claude Code 2.1.272. */
export const SUBAGENT_HANDBACK_TOOL = "SubagentHandback";

/**
 * The report one entry hands back, or null when it hands back none.
 *
 * The entry carrying the handback has NO text block at all in the ordinary
 * shape (measured over 170 local subagent transcripts: 167 handbacks, every one
 * of them a string `input.message`), so this is read from the tool block rather
 * than from prose — the one place a pipeline sink reads a tool input for its
 * TEXT rather than for its command.
 *
 * THE TOOL NAME IS LOAD-BEARING and not a tidiness check: `SendMessage`'s input
 * is a string `message` too, and it is a note to a peer rather than a report. A
 * name-blind reader would stamp a verdict on a launch that has not closed.
 *
 * LAST-WINS (fix round 1). A first call cut short and a second carrying the
 * report is a real shape, and the first spelling returned the first non-empty
 * message it found — the same rule the verdict itself settles on, inverted.
 */
function handbackMessage(entry: any): string | null {
  const content = entry?.message?.content;
  if (!Array.isArray(content)) return null;
  let last: string | null = null;
  for (const block of content) {
    if (block?.type !== "tool_use" || block.name !== SUBAGENT_HANDBACK_TOOL) continue;
    const message = block.input?.message;
    if (typeof message === "string" && message) last = message;
  }
  return last;
}

export function reviewRunFromEntry(
  entry: unknown,
  ctx: ParseContext,
  sourceFile: string,
  launchedAsReviewer = false,
  activity?: ReviewerActivity | (() => ReviewerActivity),
  meta: SubagentMeta = NO_SUBAGENT_META,
  finalEntry: boolean | (() => boolean) = true,
): ReviewRun | null {
  const obj = entry as any;
  if (!isReviewerEntry(obj, launchedAsReviewer, meta)) return null;
  const agentId =
    typeof obj.agentId === "string" && obj.agentId
      ? obj.agentId
      : agentIdFromPath(sourceFile);
  if (!agentId) return null;
  const timestamp = typeof obj.timestamp === "string" ? obj.timestamp : "";
  if (!timestamp) return null;

  // WHICH TEXT IS THE REPORT (v29, ruling E3), read off the transcript and
  // never off the prose's shape. A `SubagentHandback` message (Claude Code
  // 2.1.272+, round-10 R10-2) is the report by definition. The assistant text
  // is a report only on an entry that ENDS A TURN (`finalEntry`, which the
  // caller derives from the whole file; see `turnEndingEntries`): what a
  // subagent hands back is its turn's last message, and a mid-turn "Let me
  // read the diff" is not. Text in the handback's own entry stands beside it,
  // and of the two the one with a closing verdict line wins. An API-error
  // entry (`isApiErrorMessage`, model `<synthetic>`) has text but no
  // `attributionAgent`, so it is never a report, and the text before it is
  // mid-turn: a crashed reviewer has no report. Both are capped: the marker
  // cap keeps a megabyte out of a regex. `allowSidechain` is not optional —
  // every line of every real subagent transcript sets the flag.
  const handback = handbackMessage(obj);
  const isFinal = typeof finalEntry === "function" ? finalEntry() : finalEntry;
  const sources: [ReviewRunSource, string | null][] = [
    ["handback", handback],
    ["text", handback || isFinal ? (assistantTextFromEntry(obj, { allowSidechain: true }) ?? null) : null],
  ];
  let prose = "";
  let source: ReviewRunSource = "text";
  let verdict: ReturnType<typeof parseVerdict> = null;
  for (const [kind, text] of sources) {
    if (!text) continue;
    const capped = text.slice(0, MAX_MARKER_TEXT_LEN);
    const parsed = parseVerdict(capped);
    if (!parsed || (verdict && parsed.verdictMissing)) continue;
    if (verdict && !verdict.verdictMissing) break;
    prose = capped;
    source = kind;
    verdict = parsed;
  }
  if (!verdict) return null;

  return {
    agentId,
    host: ctx.host,
    sessionId: typeof obj.sessionId === "string" ? obj.sessionId : null,
    timestamp,
    findingsCount: verdict.findingsCount,
    empirical: reviewRanCode(prose, typeof activity === "function" ? activity() : activity),
    verdictQuote: quote(verdict.quote),
    source,
    markersVersion: PIPELINE_MARKERS_VERSION,
    parentAgentId: meta.parentAgentId,
    isFork: meta.isFork,
  };
}

/**
 * Could this entry bear a review row: an assistant line whose self-declared
 * type is a reviewer type, or of a transcript launched as a reviewer. The
 * vetoes in `isReviewerEntry` then yield null, which deletes any row an older
 * rule wrote.
 */
export function mayBearReviewRow(entry: unknown, launchedAsReviewer: boolean): boolean {
  const type = (entry as { attributionAgent?: unknown })?.attributionAgent;
  return typeof type === "string" && (launchedAsReviewer || REVIEWER_AGENT_TYPES.has(type));
}

/**
 * Could appending this entry change `reviewRunFromTranscript`'s answer (fix
 * round 2): an entry that may bear a row, or an assistant entry with no
 * `attributionAgent` — every real API-error entry (`<synthetic>`) is one, and
 * it ends the turn of the text before it. Only an assistant entry can change
 * the answer: it is a new candidate or it makes the previous text mid-turn
 * (`turnEndingEntries`), and the activity count reads assistant entries only.
 * An attributed non-reviewer entry never shares a file with a reviewer's. The
 * scanner re-reads the whole file after an increment with such an entry.
 */
export function mayChangeReviewRow(entry: unknown, launchedAsReviewer: boolean): boolean {
  if (mayBearReviewRow(entry, launchedAsReviewer)) return true;
  const obj = entry as { type?: unknown; attributionAgent?: unknown } | null;
  return obj?.type === "assistant" && typeof obj.attributionAgent !== "string";
}

/**
 * The assistant entries that end a turn (fix round 2): each one the next
 * assistant entry does not follow directly, that is, with a user entry that
 * is not a tool result (a prompt, a resume, a notification) or the end of the
 * file after it. Other entry types (attachments, system lines) and tool
 * results are inside the turn. Only an appended assistant entry can take an
 * entry out of this set.
 */
function turnEndingEntries(entries: readonly unknown[]): Set<unknown> {
  const ending = new Set<unknown>();
  let open: unknown = null;
  for (const entry of entries) {
    const type = (entry as { type?: unknown })?.type;
    if (type === "assistant") open = entry;
    else if (type === "user" && open && !isToolResultEntry(entry)) {
      ending.add(open);
      open = null;
    }
  }
  if (open) ending.add(open);
  return ending;
}

function isToolResultEntry(entry: unknown): boolean {
  const content = (entry as { message?: { content?: unknown } })?.message?.content;
  return Array.isArray(content) && content.some((b) => (b as { type?: unknown })?.type === "tool_result");
}

/**
 * The reviewer gate: `mayBearReviewRow`, but never an implementer type (v29,
 * ruling E4) nor a forked `/code-review`'s own finder or verifier
 * (`SubagentMeta.inCodeReviewFork`, v29 fix round 1).
 */
function isReviewerEntry(entry: unknown, launchedAsReviewer: boolean, meta: SubagentMeta): boolean {
  if (!mayBearReviewRow(entry, launchedAsReviewer) || meta.inCodeReviewFork) return false;
  return !IMPLEMENTER_AGENT_TYPES.has((entry as { attributionAgent: string }).attributionAgent);
}

/**
 * The review row one subagent transcript yields, read over ALL its entries
 * (v29 fix round 1), or null. Both sinks call it on the same bytes — the
 * backfill once per file, the scanner after every increment — so the stored
 * row is a function of the file, never of where a scan tick fell.
 *
 * The candidates are `reviewRunFromEntry`'s per entry: each handback, and the
 * text of each entry that ends a turn (`turnEndingEntries`, fix round 2). A
 * candidate with a closing `Verdict:` line beats one without and the latest
 * such wins (ruling E3: the last closing line wins); with no line anywhere,
 * the latest candidate is the row, verdict missing. A transcript that ends on
 * interim prose ("Let me read the diff") reads as a verdict-missing review
 * until a later assistant entry (a tool call, an API error) makes that prose
 * mid-turn, and the scanner then rewrites or deletes the row
 * (`mayChangeReviewRow`, `ReviewRunStore.replaceReviewRun`). A reviewer killed
 * with no later entry keeps that row.
 */
export function reviewRunFromTranscript(
  entries: readonly unknown[],
  ctx: ParseContext,
  sourceFile: string,
  launchedAsReviewer = false,
  meta: SubagentMeta = NO_SUBAGENT_META,
): ReviewRun | null {
  const turnEnding = turnEndingEntries(entries);
  let activity: ReviewerActivity | undefined;
  const activityOf = () => {
    if (!activity) {
      activity = { toolUses: 0, executing: 0 };
      for (const entry of entries) addReviewerActivity(activity, entry);
    }
    return activity;
  };
  let kept: ReviewRun | null = null;
  for (const entry of entries) {
    const run = reviewRunFromEntry(entry, ctx, sourceFile, launchedAsReviewer, activityOf, meta, turnEnding.has(entry));
    if (!run) continue;
    // File order, not timestamps: a later entry is a later report.
    if (!kept || run.findingsCount !== null || kept.findingsCount === null) kept = run;
  }
  return kept;
}

/** What a subagent transcript's sibling `agent-<id>.meta.json` says about its launch. */
export interface SubagentMeta {
  /** The subagent that launched this one; null for the main loop's. */
  parentAgentId: string | null;
  /**
   * `isFork: true` — see `ReviewRun.isFork`. Null when there is no readable
   * meta file: a fork's meta can be born minutes after its transcript (three
   * measured at 192.3–568 s), and a stored `false` would never be refilled.
   */
  isFork: boolean | null;
  /**
   * The launching agent is a forked `/code-review` run: its sibling
   * `agent-<parent>.forked-skill.json`, written at the fork's start, names the
   * `code-review` skill (v29 fix round 1). Its finders and verifiers hand back
   * JSON fragments to the run, and the run's own result is the review.
   */
  inCodeReviewFork?: boolean;
  /**
   * The meta file's `agentType` (`opus-finder`, `general-purpose`), or absent
   * without one: what `isReviewerTranscriptHead` reads the head under (v35).
   */
  agentType?: string;
}

export const NO_SUBAGENT_META: SubagentMeta = { parentAgentId: null, isFork: null };

/**
 * A subagent transcript's `agent-<id>.meta.json` (v22): its `parentAgentId`,
 * `isFork` and (v35) `agentType`, or `NO_SUBAGENT_META` (both unknown) for no meta file or an
 * unreadable one. A readable file without `isFork` is a known `false`: the CLI
 * writes the key only when it is true. Read once per FILE by both sinks, the
 * scanner and the backfill.
 */
export function subagentMeta(transcript: string): SubagentMeta {
  if (!transcript.endsWith(".jsonl")) return NO_SUBAGENT_META;
  try {
    const meta = JSON.parse(readFileSync(transcript.replace(/\.jsonl$/, ".meta.json"), "utf8"));
    const parentAgentId = typeof meta?.parentAgentId === "string" && meta.parentAgentId ? meta.parentAgentId : null;
    return {
      parentAgentId,
      isFork: meta?.isFork === true,
      ...(typeof meta?.agentType === "string" && meta.agentType ? { agentType: meta.agentType } : {}),
      ...(parentAgentId && isCodeReviewFork(join(dirname(transcript), `agent-${parentAgentId}`))
        ? { inCodeReviewFork: true }
        : {}),
    };
  } catch {
    return NO_SUBAGENT_META;
  }
}

/** Does `<agentBase>.forked-skill.json` name the `code-review` skill? */
function isCodeReviewFork(agentBase: string): boolean {
  try {
    return JSON.parse(readFileSync(`${agentBase}.forked-skill.json`, "utf8"))?.skillName === "code-review";
  } catch {
    return false;
  }
}

/**
 * What a reviewer's report says about its findings: the count on its LAST
 * closing `Verdict: N findings` line (`CLOSING_VERDICT_RE`), or — with no such
 * line — `findingsCount: null` and `verdictMissing` (v29, ruling E3). A report
 * without the line is still a review; its count is not guessed. A `## Verdict`
 * heading counts when its next non-empty line opens with the count. Lines in
 * a fenced block (`fencedLines`) or a `>` blockquote never count (fix round
 * 1, V4). The quote
 * is the verdict line (the count line, for a heading), or the report's last
 * `isQuotableLine`, or empty. Null only for prose with no text but tags.
 */
export function parseVerdict(
  prose: string,
): { findingsCount: number | null; quote: string; verdictMissing: boolean } | null {
  let last: { n: number; line: string } | null = null;
  let tail = "";
  let anyText = false;
  let heading = false;
  const lines = prose.split("\n");
  const fenced = fencedLines(lines);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() && !BARE_TAG_LINE_RE.test(line)) anyText = true;
    if (fenced[i]) {
      heading = false;
      continue;
    }
    if (!line.trim()) continue;
    if (BLOCKQUOTE_LINE_RE.test(line)) {
      heading = false;
      continue;
    }
    if (isQuotableLine(line)) tail = line;
    const m: RegExpExecArray | null = CLOSING_VERDICT_RE.exec(line) ?? (heading ? HEADING_COUNT_RE.exec(line) : null);
    if (m) last = { n: Number(m[1]), line };
    heading = !m && VERDICT_HEADING_RE.test(line);
  }
  if (last) return { findingsCount: last.n, quote: last.line, verdictMissing: false };
  if (!anyText) return null;
  return { findingsCount: null, quote: tail, verdictMissing: true };
}

/**
 * Does this report carry a closing verdict line, read as `reviewRunFromEntry`
 * reads it (capped, through `parseVerdict`)? opencode v2 uses it to pick which
 * of a child's reports mints the run.
 */
export function hasClosingVerdict(report: string): boolean {
  return parseVerdict(report.slice(0, MAX_MARKER_TEXT_LEN))?.verdictMissing === false;
}

/**
 * Which lines are a fenced block's, fence lines included. An opener that
 * never closes fences only itself: reviewers nest fences ambiguously (a
 * ```` ``` ```` block holding a ```` ```ts ```` block closes early and leaves a
 * stray opener), and reading the rest of the report as code lost 3 real
 * closing lines in the 60-day corpus. Once an opener of a character and width
 * is known unclosed, no later opener of that character at that width or wider
 * can close either, so each scan to the end runs at most once per width.
 */
function fencedLines(lines: string[]): boolean[] {
  const out: boolean[] = new Array<boolean>(lines.length).fill(false);
  const unclosedFrom = new Map<string, number>();
  for (let i = 0; i < lines.length; i++) {
    const open = fenceOpener(lines[i]!);
    if (!open) continue;
    out[i] = true;
    if (open.width >= (unclosedFrom.get(open.char) ?? Infinity)) continue;
    let j = i + 1;
    while (j < lines.length && !fenceCloses(lines[j]!, open.char, open.width)) j++;
    if (j >= lines.length) {
      unclosedFrom.set(open.char, open.width);
      continue;
    }
    for (let k = i; k <= j; k++) out[k] = true;
    i = j;
  }
  return out;
}
