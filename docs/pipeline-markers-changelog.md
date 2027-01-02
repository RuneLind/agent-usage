# Pipeline markers changelog

What each `PIPELINE_MARKERS_VERSION` bump in
[`src/pipeline-markers.ts`](../src/pipeline-markers.ts) changed, and why. The
version is stored on every `pipeline_event` row (`markers_version`); see
[ingest: shipping-pipeline markers](./ingest.md#shipping-pipeline-markers-pipeline_event--review_run)
for the contract itself. Moved verbatim out of the constant's doc comment on
2026-11-24 (review 5, B3); new bumps append here.

---

2 — the first fix round: heading-numbered findings, failed-merge inspection,
`#`-only launch PR numbers, mid-line campaign/triviality clauses, numbered and
em-dash gate openings, heredoc-aware merge and squash matching.

3 — the ledger fix round: the `review-typed` kind (the typed `/code-review`,
in both of the CLI's two envelope shapes), and the `cd <path> && gh pr merge`
repo fix — `mergeRepo` was handed the offset of the SEPARATOR the merge regex
consumed rather than of the verb, which cut the `&&` in half and lost the
`cd`. 24 of the 25 stored merges whose command has that shape recorded the
session's own project instead of the repo they merged in.

4 — the acceptance fix round: reviewer launches recognised by the launch
PROMPT'S SHAPE as well as by agent type (`isReviewLaunchPrompt`), the same
rule applied to the verdict side through the subagent transcript's own first
line, the `campaign-skill` kind (a `/fable-orchestrate` the skill-tag
derivation could not see), and a tightened `CI_PAUSED_RE` that demands the
mandated clause's CONSEQUENCE rather than the word "review".

5 — the review round on top of it, all four changes to WHO IS A REVIEWER or
WHAT IS A CAMPAIGN: the anti-review veto reads the brief's first SENTENCE
(every finder brief carries "do NOT apply code-review fixes" in its
instructions and was being rejected for it), the role-opening rule refuses a
leading run that makes the opening a task, the reviewed OBJECT excludes a
commit's history and a branch's naming convention, and the campaign skill is
matched case-insensitively with a `plugin:`/scoped prefix allowed. The stamp
also reaches `review_run` from this version on.

6 — the merge-NUMBER round, and the second one to change `merge-cmd` (v3 was
the first): a merge whose verb carries no number takes it from the merge's own
`--subject`, which the squash convention ends in `(#N)` — but ONLY in the
`gh pr create … && gh pr merge …` shape, and NULL everywhere else
(`subjectPrNumber`, whose header states the scope and why).
It was NULL for every `gh pr create … && gh pr merge --squash …` compound —
the shape a pre-campaign housekeeping merge lands in, and the shape the
round-6 audit caught reported as silently unreviewed (claude-usage #119,
session ca087aa2, 2026-08-08, checked in verbatim as `pr119.jsonl`). The
number is the merge's IDENTITY downstream: without it the row cannot be
git-confirmed (`confirmMerge` returns null on a null number), cannot FOLD with
the composition of its own squash message — measured on the fixture, one merge
rendered as two ledger rows — and cannot take a review that names its PR.

7 — the round-6 audit round: four extraction holes found on the ledger's own
first audit run, one per failure direction.
- GATE PROSE, fail-to-NULL: a mandated gate line stated MID-SENTENCE after a
  label (`… squash-merged. Gate: review skipped: docs-only; …`) minted no
  event, because the anchor reached a phrase that opened a line or a sentence
  and no further. That is the R6-3 case — claude-usage #119, session ca087aa2,
  a compliant docs-only merge reported as SILENTLY UNREVIEWED (`GATE_LABEL`).
- GATE PROSE, fail-OPEN, and the reason the widening ships with a guard rather
  than alone: a session PASTING the rule (`… or one stated triviality line
  ("review skipped: docs-only")`, the `global/CLAUDE.md` sentence verbatim)
  minted a triviality event off the quotation marks. The tail budget and the
  inline-clause opener now refuse to cross one (`PHRASE_TAIL`, `clauseRe`).
- MERGE COMMANDS, fail-OPEN, twice: `maskQuoted` desynced on a
  backslash-escaped quote, so text inside ONE argument satisfied the
  create&&merge scope gate; and the verb itself was located on the RAW
  command, so a `gh pr merge` inside a quoted string could take the row (and
  its subject's number) from the real merge beside it.
- MERGE SUBJECTS, fail-to-NULL: the stage bound read a `|` inside `$(…)` and
  the `&` of a `2>&1` as the end of the merge's own arguments
  (`substitutionEnd`, `REDIRECT_TOKEN_RE`).
...and the review round on top of it, folded into v7 while v7 was still
undeployed (it has since shipped: every one of the 6,252 `pipeline_event`
rows and 1,615 `review_run` rows in production carried a 7 on 2026-08-25) —
so these were changes to an unreleased shape rather than a new one:
- the LABEL is an ALLOWLIST of gate words, not "two short words" (which is
  `Note:`/`Example:`/`TODO:`/`Skill text:`, i.e. how a paste of the rule is
  introduced — 18 proven shapes across all six kinds, `GATE_LABEL_WORD`), and
  EVERY word of it must be one, in the bolded branch too: "at least one of
  two" is the same hole with an extra word in it (`Example merge:`, `Wrong
  gate:`, `**Note:**`);
- a BLOCKQUOTE marker no longer opens a gate, markdown's own syntax for
  someone else's words costing 0 of the corpus's 117 gate events (`LINE_OPEN`);
- the inline-clause guard reads the whole prefix for an OPEN quote rather than
  one character of it (`quoteOpenBefore`), which `… says " review skipped:
  docs-only"` walked straight past — and reads a word-final `sessions'` and an
  elided `'90s` as English rather than as an opening quote, which is the
  fail-to-NULL half of the same guard;
- a FENCE line is a fence by its own shape (`FENCE_LINE_RE`), since a
  four-backtick fence's opener and closer cancel out of the parity guard;
- and the verb locator falls back to the RAW command when the mask DESYNCED —
  an apostrophe in a bare word (`echo don't && gh pr merge`) blanks the merge
  and LOSES the row, and a merge with no row is asked for no gate at all,
  which is the fail-open direction wearing a missing-data face (retired in
  v15 fix round 2: the shell runs nothing on that line, so no row is right). Gated on the
  desync and not on "the mask found nothing": the second fired on a correctly
  masked `echo "\ngh pr merge 999 --squash"` too, minting phantom merges of
  PRs nobody merged.

8 — the round-7 audit round, one change and it is to `merge-cmd`/`merge-ok`'s
REPO (the third time that column has moved; v3 and this one are its history):
an unquoted `cd` path may no longer contain a shell separator, so the `;` of a
`cd <repo>; gh pr merge …` compound stops being part of the repo key. See
`LEADING_CD_RE` for the mechanism and the 25 affected production rows.

The round's other two fixes are NOT here and deliberately so: the #438 false
`silentUnreviewed` (PR-scoped gate association) and the `gated` per-merge
verdict are QUERIES over rows this extractor already writes unchanged —
`pipeline-ledger.ts` derives both from the stored `quote`. Nothing about what
an event MEANS moved, so no stored row is stale for them, and a version bump
would have claimed otherwise.

9 — the fix-round-verify round: one NEW prose kind, `gate-verify` — the
"verify pass (fix round N): X findings — <disposition>" / "verify pass
skipped: <why>" line the 2026-08-27 fix-round mandate added to
`global/CLAUDE.md` (skills commit 1feba65; the corpus behind it is mimir
`blogs/2026-08-27-fix-rounds-inject-defects.mdx`: 12 of 12 documented
campaigns injected a defect in a fix round, and every catch came from a
verify pass run after the fix). Before this kind a scheduled verify and a
skipped one were indistinguishable — both left nothing in the ledger, so the
one number that page is about could not be queried. No existing phrase moved,
so this is the ADDITIVE bump shape: `make backfill-pipeline ARGS=--force`
populates every `gate-verify` row (insert-if-absent), and the
`markersVersionCaveat` banner will still name v8 rows until a full
`--force --rebuild` — that residue is expected, not stale extraction, because
no v8 row's meaning moved. The `gate-verify` phrase was REWRITTEN twice by
v9's own review rounds while v9 was still undeployed (the v7 precedent:
changes to an unreleased shape, not a new one) — no ledger anywhere holds a
draft-v9 row, so the version is one shape at release.

10 — the round-8 audit round (R8-5), one change and again to
`merge-cmd`/`merge-ok`'s REPO (the fourth move; v3 and v8 are the earlier
two): an unquoted `cd ~` / `cd ~/…` before the merge now expands against
the home prefix read off the entry's own project path, so `cd
~/source/private/claude-usage && gh pr merge 179 …` from a muninn session
keys the row to claude-usage instead of the session's project. One
production row was measured misfiled this way in the round-8 window
(claude-usage #179 as muninn #179). An UNEXPANDABLE unquoted tilde — a
`~user` form, a remainder carrying a quote, or any tilde under a fallback
with no home prefix — CLEARS the winner so far (a later absolute `cd`
still wins) and lands the row on the fallback; a fully QUOTED tilde stays
out entirely, because bash does not expand it and that `cd` fails (see
HOME_PREFIX_RE and `mergeRepo`). Stored v8/v9 rows keep the old repo until
`make backfill-pipeline ARGS="--force --rebuild"`. Phrases untouched —
this bump is entirely tool-side.

11 — RECALL, three shape widenings and no phrase move: the mandated lines in
`PIPELINE_MARKERS_SOURCE` are unchanged and every one of them still mints.
(a) `PHRASE_TAIL` gains a balanced-PARENTHETICAL alternative, so a closing
gate that scopes itself in brackets reaches its colon past the 40-character
free-text budget; (b) `LINE_OPEN` lets an emphasis run lead the bare
adjective when the adjective is itself a `GATE_LABEL_WORD` — 72 shapes, of
which the corpus uses `**Campaign closing gate:**` and nothing else; (c)
`VERIFY_PASS_PHRASE` allows the round to be SCOPED inside its bracket by a
closed, DIGIT-BEARING target grammar (`verify pass (#481 fix round 5): …`).
Swept with `scripts/measure-markers.ts` over `message_text` rows 1–318,700 (a
pinned ceiling, because the production corpus grows WHILE the sweep runs and
an unpinned before/after measures the corpus moving as well as the change):
`gate-closing` +6 (36 → 42 events through `pipelineEventsFromEntry`, 39 → 45
raw regex hits) and `gate-verify` +18 (225 → 243 both ways), all 24 added
lines genuine statements read one by one, nothing dropped, and 0 delta on the
other five kinds. Stored v10 rows keep the old shape until `make
backfill-pipeline ARGS="--force --rebuild"`, which is what this bump is for:
a recall fix is worth nothing to a ledger until the corpus is re-read.

`PIPELINE_MARKERS_SOURCE` moves e4be53b → f1379d8 in the same bump. Those two
revisions differ by three prose lines in `global/CLAUDE.md` — the Decisions
section, the verify-brief template and the PR-per-session wording — and no
gate phrase among them, verified by diffing the file. A stale pin under a NEW
version is precisely the drift the pin exists to catch, so it is re-read here
rather than left to be re-read under v12.

12 — the round-9 audit round (R9-2 and R9-5), two changes and one of them is
the first NARROWING this kind has taken.

(a) `gate-verify` REFUSES A PROMISE. `verify pass (fix round 4): pending —
dispatching now` minted an atomic "a verify pass ran" fact for a pass that
had not run; the round-9 audit counted four such rows (mimir
`blogs/2026-09-10-shipping-pipeline-review-9.mdx`, finding 3). The v9 tokens
rule is fail-closed against NEGATIONS and reads *pending* as a statement,
because a promise is not a negation: it denies nothing, it postpones.

The refusal is the MANDATE'S OWN GRAMMAR — a PASS statement mints only when
its value slot opens with a count — and not a stoplist. Fix round 1 of the
shipping PR measured the stoplist spelling failing in both directions at once:
fail-OPEN on five real spellings it did not list, and BYPASSABLE by an
em-dash tail that backtracked past the promise word before the lookahead ran.
See `VERIFY_COUNT_FIRST` and `VERIFY_NOT_PROMISED` in `pipeline-ledger.ts`,
which spell both rules once for this extractor and for the parser.

The DEFECT SLOT the same recommendation adds — `verify pass (fix round N): X
findings, D defects — red→green Y/Y — <disposition>` — needs no phrase change
at all, and saying so is the point: the marker's tail ends at the mandated
colon, so everything the slot adds sits in the free text this extractor never
reads. It is read by `parseVerifyStatements` on the QUERY side
(`pipeline-ledger.ts`, beside `PIPELINE_QUOTE_MAX_BYTES` for the same
import-direction reason), and the old slotless form goes on minting unchanged
— the corpus has ~300 rows in it and a bump that stopped reading them would be
a rewrite, not a widening.

(b) `merge-cmd`/`merge-ok`'s REPO again (the fifth move; v3, v8 and v10 are
the earlier ones): a `cd` to a strict PARENT of the entry's own project keys
the row to the parent. `cd /Users/rune/source/private && gh pr merge 513 …`
from a muninn session filed muninn #513 under `/Users/rune/source/private`,
a key that names no repository and folds with nothing (round-9 R9-5). The
session's own project is the better answer whenever the project sits UNDER
the directory the merge ran in, and it is the only answer available here —
`config.repoPaths` is a query-side fact this extractor is not given, so the
other half of R9-5 (a parent of a CONFIGURED checkout, in a session whose
project is elsewhere) is reported rather than resolved, as
`PipelineMerge.repoKeyUnresolved`. Stored v10/v11 rows keep the old key until
`make backfill-pipeline ARGS="--force --rebuild"`; until then the ledger flag
is what makes them visible.

`PIPELINE_MARKERS_SOURCE` moves `0ffe6c8` → `8f80caf` in the same bump —
the skills commit that writes the defect slot into the mandate ("Round 9:
PreToolUse merge deny hook, defect slot in the verify line, count-first
rebuild check"). `test/fixtures/gate-shapes.json`'s `verify pass (stated)`
anchor moves with it, to the mandate's new defining sentence verbatim; the
phrase's `expectCount` is unchanged at 1, and `make check-markers` exits 0
against that revision. A stale pin under a NEW version is precisely the drift
the pin exists to catch.

13 — the round-10 audit round, and the round where the practice's evidence
moved into channels this extractor did not read (mimir
`blogs/2026-09-18-shipping-pipeline-review-10.mdx`).

(a) A MERGE COMMAND'S LEADING `#` COMMENTS ARE BLANKED BEFORE ANYTHING READS
IT (R10-1). A shell comment is never a quoted span, and the quote mask read
one as if it were: the R9-1 deny hook puts the gate line on the command as
`# gate: …`, and an apostrophe in that line opened a span the `--body`'s own
apostrophe CLOSED — so the mask did not desync, the raw-text fallback never
fired, and the real `gh pr merge` sat inside the blanked span. Two landed
merges (muninn #550 and #555) minted no row at all, which takes their whole
session's gates with them. The blanking preserves length, so every offset
downstream still indexes the original.

(b) THE GATE KINDS IN THAT COMMENT MINT, carrying the merge's own
`tool_use_id` (R10-1). The round-10 audit measured the adoption over both
hosts as 43 of 43 merge invocations carrying the comment, with 14 landed
merges stating the gate in no other channel, while a prose-only reading
scored gated coverage at 24/36. The comment is read with the SAME line
grammar prose is read with (`PROSE_GATE_MARKERS` and the inline clauses) and
mirrors BOTH of `~/.claude/skills/hooks/merge-gate-deny.sh`'s tests: the
PHRASE the hook requires, so a comment the hook would deny mints no gate, and
the TEMPLATE text it refuses (`<mechanism`, `#X`, `#N`, `N/M` — a handoff
prompt quoting the shape). The ledger keeps the two channels apart
(`PipelineMerge.gateChannel`): the prose statement is still mandatory and is
still counted on its own, and a merge that states both reads `both`.

(c) A REVIEWER'S VERDICT IS READ FROM `SubagentHandback` (R10-2). Since
Claude Code 2.1.272 a subagent delivers its report as a tool call whose
`input.message` is the whole report, and its final assistant text reads
"Report delivered." — which is what `reviewRunFromEntry` was reading. Verdict
rows per launch fell to 0 of 19 on 2026-09-16. The LAST handback of an entry
wins over the final text where it states a verdict, and the text path stays
for older transcripts and for a handback that states none.

(d) A verify round may be SCOPED BY URL (R10-3) — `verify pass
(https://github.com/owner/repo/pull/470 fix round 1): …` — because the
2026-09-16 clickable-link rule makes every PR reference in prose a full URL.
The bare `owner/repo#470` spelling already passed the v11 target grammar.

(e) THE MERGE VERB IS READ AT MORE COMMAND POSITIONS: `then`, `do`, `else`
and `{` join the anchor class on both ends (`GH_PR_MERGE_RE` and the ledger's
`MERGE_VERB_AT_CMD_RE`), which is the deny hook's own class. A merge inside
`if …; then gh pr merge …; fi` minted no row at all, and a merge the ledger
cannot see is subtracted from every coverage denominator as well as from its
own numerator.

Every stored row keeps what the extractor that wrote it produced, so this
bump needs `make backup && make backfill-pipeline ARGS="--force --rebuild"`
to reach history — the `merge-cmd` rows it recovers have no rows to be absent
from, and the `review_run` rows it fixes are stamped v13 so
`markersVersionCaveat` says which tables are still behind.

15 — the round-11 audit's merge-state and injected-count round (mimir
`blogs/2026-09-28-shipping-pipeline-review-11.mdx`, R11-3 and R11-5).

(a) ONE LEXER READS A COMMAND (`lexCommand`): heredoc openers count only
outside quotes, and the verb view comes from the same walk, knowing comments,
escapes and `$'…'`. A `<<'EOF'` inside a test STRING minted a "skills #551"
merge (session 499cc4fe); a second mask that knew no comments lost
aksje-trader #23 (fix round 1). A command the shell would reject is read as
the shell reads it: nothing from the line that opens the unclosed quote
(fix round 2), never as raw text.

(b) `merge-ok` PAIRS ACROSS SCAN INCREMENTS — an append-resume read seeds
its pending merges from the store (`PipelineScanState`) — and a result that
prints the merge's own landed commit outvotes a failure phrase
(`landedExpectation`; the Projects-classic deprecation warning is no failure).

(c) A `cd` INTO A `<checkout>-wt-<name>` SIBLING THAT IS NOT A PROJECT ROOT
ON THIS HOST keys the row to `<checkout>` when that IS one (claude-usage
#210, `mergeRepo`).

(d) The verify line's optional `(I injected)` slot after D is read by the
ledger (`parseVerifyStatements`); the marker is unchanged, since the slot
sits in free text it never read.

Rows keep what the extractor that wrote them produced: `make backup && make
backfill-pipeline ARGS="--force --rebuild"` reaches history.

16 — the round-11 review join; it follows #220's v15 (mimir
`blogs/2026-09-28-shipping-pipeline-review-11.mdx`, R11-1 and R11-2). A
`review_run` row minted from a handback carries `source = 'handback'` and a
later final-text row of the same agent no longer replaces it (62 stored
quotes were the "Report delivered: …" closer). `empirical` is what the
reviewer's own transcript RAN (`bashExecutes`), and the report's prose only
for a transcript with no tool call. `parseVerdict` counts bold `**F1 …**`
findings and a `## Findings` section's items before a qualified clean line.
A launch records every PR it names (URLs, then `owner/repo#N`, then `#N`),
one event each with its list joins, so the ledger keys reviews by (repo, PR)
in any session and credits the brief's target list only. `review floor met …` states a gate. Needs the
same `--rebuild`.

17 — EVERY MERGE-CARRIED LINE MINTS IN BOTH CHANNELS, with either join; it
follows #221's v16 (round-11 R11-4 follow-up, claude-usage #223 fix round
1). Skills `b5d0d24` made the merge command's first line, `# gate: <line>`, THE statement for
every line a merge carries, with no prose duplicate required. Three mandated
shapes did not mint there, and two of them minted in no channel at all:

(a) `CI paused — review is the only gate` inside the `# gate:` line minted
no `ci-paused`: the comment is blanked out of the text the command-wide
`CI_PAUSED_RE` scan reads, and `gatesInLine` has no ci-paused marker. The
comment is now scanned for it on its own.

(b) `Review floor: … — split check: …` (and the hook's ad-hoc alternative
`review skipped: … — split check: …`) minted no `gate-split-check` in
either channel. Only the `;` join reached `LINE_OPEN`; the review floor's
inline clauses lacked the split check, and the triviality line had none.

(c) `campaign gate PR M/M: … — split check: … — closing gate: PR 1/M — …`,
the enumerating closing gate on the campaign's last merge, minted no
`gate-closing` in either channel, for the same reason: the campaign line's
inline clauses lacked the closing gate.

Extraction only. Which merge a gate row belongs to, and how an enumerating
closing gate is split into its PRs, is the ledger's and is unchanged here.
`test/fixtures/gate-shapes.json` now carries each entry's `channels`, and the
suite mints every fixture line in every channel it names.

18 — THE MODEL-STARTED `/code-review` MINTS `review-skill`. The review
floor's first mechanism is the built-in `/code-review`, and the ledger only
knew its TYPED form (`review-typed`). Claude Code also lets the model start it
through the `Skill` tool (GA since 2.1.246; inline 2026-05-23 → 07-18), and
such a run left no trace, so its merge scored unreviewed. The kind is minted
from the `Skill` tool_RESULT in a user entry whose `toolUseResult.commandName`
is `code-review` (`REVIEW_SKILL_RESULT_RE`: 95 corpus results, 0 from the 8
failed calls, 0 from Bash output), and the ledger associates it with
a merge exactly like a typed review (`ReviewState.modelRun`). Needs the same
`--rebuild` to reach history.

19 — THE REPO KEY COMES FROM WHAT THE COMMAND NAMES (round-12 R12-1, mimir
`blogs/2026-10-02-shipping-pipeline-review-12.mdx`, finding 2). Every
remaining row defect in that window was a repo key inferred from where the
session stood:

(a) `-R`/`--repo` and a PR URL are read from the `gh pr merge` SEGMENT only
(`ghPrSegmentEnd`), never from a later command of the same `&&` chain —
meadow-muninn #5 took its key from a following `gh workflow run -R …`.

(b) A `squash-composed` row reads its repo, in order, from the composing
command (a URL or `-R` for the same PR), the `/squash-pr-message` Skill args,
the composing command's `cd`, a `gh pr view <N>` that named its repo, and
only then the session's project — every hint within 1,200 s before
(`composedRepo`, `RepoHint`). meadow-api #3523 was keyed `meadow-e2e-tests
#3523` for standing in that repo. The hints survive a scan increment: an
append-resume read hands the file's head over before any hint is weighed
(`PipelineScanState.priorText`).

(c) `cd <parent>/<X>-worktrees/<name>` folds to `<X>` when `<X>` is a
project root here (`WORKTREES_DIR_RE`; the ledger's `canonRepoKey` folds it
onto a known repo) — huginn #139 was keyed `muninn #139` on the mini.

(d) A `# gate:` first line on a `pbcopy` compose command that merges nothing
mints its gate kinds on that block's `tool_use_id`, read with the merge
comment's own phrase rule. Skills `16b2888` makes that line the statement
for a merge done in the GitHub UI; the ledger credits it, channel `command`,
to the composed row only (`MergeRow.composeToolUseIds`).

Fix round 1 also reads `-R` and a PR URL on the quote-blanked view (a URL
must name the merged PR), keeps a backslash-continued line in the segment,
keys a `cd` into a repository from its subdirectory to the repository, and
detects a composition as the merge-gate hook does (`COPY_AT_COMMAND_RE`).

Fix round 2 reads a quoted PR URL that is the segment's first argument
(`positionalPrUrl`), lets only a key that differs from the entry's project
into the compose chain, and asks `ParseContext.isKnownRepo` before the
parent-dir depth rule.

The ledger half: a composition folds into its merge in the same session
(`dedupeMerges`, `reconcileRepos`), and across sessions into a LANDED merge
command of the same canonical (repo, PR), in either order, when the
subjects agree and the two are within 14 days (fix round 2); and
`merge_confirm` gains a `gh` source for repos with no checkout
(`src/merge-confirm.ts`). Stored rows keep their old keys until `make
backfill-pipeline ARGS="--force --rebuild"`.

21 — THE FIX LOOP'S STATEMENTS, read whole (round-12 R12-5, mimir
`blogs/2026-10-02-shipping-pipeline-review-12.mdx`, finding 4).

(a) A campaign SLICE scopes a verify round: `verify pass (P8 fix round 2): …`
mints and parses (`VERIFY_SLICE_TARGET`, shared by both ends), and the slice
is part of the dedup key.

(b) Two new kinds, `class-check` and `rebuild-check`, minted off the
mandate's one-liners and counted in the compliance block — only for a line
that states the decision (`parseFixLoopStatement`, fix round 1), and quoted
from the match, the text that parse read (fix round 2). The mandate's own placeholders (`<surface>`,
`<mechanism…>`, `round N`, `PR N`, `D decisions`, `S slice-changing`) outside
a code span mint nothing.

(c) Ledger-side, no marker change: a full-template skip (`… 0 findings, 0
defects (0 injected) — red→green 0/0 — verify pass skipped: …`) is one skip
carrying the round, not a clean pass plus a skip; `(0 injected, <note>)`
states I; and the dedup splits one key into several rounds where the session
landed a merge between two line-opening statements, while a round-less
statement is no longer keyed on its reason (`dedupVerifyStatements`).

Needs the same `--rebuild` to reach history.

22 — A REVIEW IS ASSOCIATED BY THE TARGET IT DECLARES (round-12 R12-4, mimir
`blogs/2026-10-02-shipping-pipeline-review-12.mdx` finding 1; rulings of
2026-10-03 in `plans/claude-usage-pipeline-review-12-fixes.mdx`). Skills
`037117a` opens every review and verify brief with `Review target: <PR URL>`,
or `<owner>/<repo>@<branch>` before a PR exists.

(a) A launch whose brief OPENS with `Review target:` lines
(`reviewTargetLines`, the leading block only) is stored by those lines only,
each repo token marked declared (`=owner/repo`); a branch target stores a
declared token with no PR and credits no merge.
(b) `isReviewLaunchPrompt` also takes a brief with a leading target line, or
one whose first line after it is the verify template's `Adversarial verify
of fix round`, for any agent type. A quoted or pasted template further down
is neither.
(c) `launchPrRefs` no longer reads a bare `#N` that numbers an item of the
brief's own list (`#1/#2/#3`, a3d1cda6 for muninn #632), an ordinal (`#N/M`,
`#N of M`, `#N–M`), or one whose word names an item (`finding #2`).
(d) A `/code-review` run is placed by its own arguments
(`codeReviewArgsTarget`): a PR named there → that PR; anything else → the
clock window, as before. The typed form carries it on `review-typed`, the
model-started form on a new kind, `review-skill-target`, minted from the
`Skill` call. A forked run — model-started through `agent_links`, typed
through a new kind, `review-fork` — passes its placement, PRs or clock row,
to its own verdict and its finders' (`review_run.parent_agent_id`), anchored
at the run's launch; a FORK agent's orphan verdict (`review_run.is_fork`)
credits nothing. Both columns are migration 16, read off
`agent-<id>.meta.json`.

Needs `--rebuild`.

23 — OPENCODE MERGES (round-12 R12-2). EMPLOYER merges run in opencode, and the
extractor read Claude Code transcripts only, so the round-12 window's seven
opencode `gh pr merge` calls had no row. `src/opencode-pipeline.ts` re-shapes
each root session's `bash` and `task` parts into the entries a Claude Code
transcript would hold and runs them through `pipelineEventsFromEntry` and
`reviewRunFromEntry` — this module's rules, unchanged. Rows carry
`provider = 'opencode'` (store migration 17) and opencode's own `ses_…`
session id. Reviewer dispatches are readable there (the `task` part holds the
child session and its report), so they associate like Claude launches.
Needs `--force --rebuild` with an `opencodeDb` in the config to reach history.

24 — THE FIX LOOP, SCOPED (round-13 R13-5, issue #243; rulings C1-C2,
2026-10-06). The verify line states its scope and items: `verify pass
(<scope> fix round N, K items): …`, scope `<repo> #N` or a slice name. A
named slice (`plan-card`) and `<name> class-check sweep` (round 3) mint and
parse; the v23 shape still does. A scoped round dedups on (session, scope,
round); the recap round-order rule is gone. Class and rebuild checks parse
one normalized text and mint on the line; D is the number before
`decisions`. Two silence flags: `verify-unstated`, `rebuild-check-missing`.
Needs `--rebuild`.

25 — THE PR URL ARGUMENT (round-13 R13-2, issue #244, ruling C1). For
`gh pr merge`, `positionalPrUrl` reads the first POSITIONAL argument after
any flags, quoted or not, and the merge row takes its PR number from it
(`gh pr merge --squash "<url>"` named no PR before). A PR URL argument
outranks `-R`: the row keys the URL's repo, as gh merges it.
Needs `--rebuild`.

26 — REVIEW PARSING (round-13 R13-4, mimir
`blogs/2026-10-06-shipping-pipeline-review-13.mdx` finding 1; the class fix
for claude-usage #245, rulings C1 and C3 of 2026-10-06).

(a) A `bash|sh|zsh -c` string the outer shell builds (a substitution, or a
script whose first word is an expansion), `eval`, `actionlint` and
`shellcheck` run code (`bashExecutes`); meadow-e2e-tests #365's reviewer
read non-empirical.
(b) `parseVerdict` counts bold severity paragraphs (`**HIGH: …**`) under no
findings heading; 2 of muninn #644's 7 finders had no verdict.
(c) A `Review target:` line that does not parse mints
`review-target-malformed` (de590bea). Review-launch detection reads the
ledger's one `VERIFY_TEMPLATE_OPEN_RE`, so a `Scoped verify pass` or
`Closing verify pass` opener after the target block is a review launch.
(d) Every declared branch target is stored; the ledger credits it to the
PR whose head it was (`PrHeadRef`) once a GitHub head source feeds one.
Transcripts mint no head (fix round 2).
(e) A dash tail is an ordinal only when N < 100 (`isOrdinalTail`), and a
fork's `is_fork` refills when its meta file arrives (`scan.ts`).

Needs `--force --rebuild`.

27 — MERGE STATE AND VERBS (round-13 R13-1, rulings C4 and C6, 2026-10-06).
(a) LITERAL verbs only (`mergeVerbs`): `gh pr merge` behind prefixes walked
as tokens and with flags between `gh`, `pr` and `merge`; `gh api -X PUT
repos/<o>/<r>/pulls/<n>/merge`; `gh api graphql` whose literal query names
`enqueuePullRequest`, `mergePullRequest` or `enablePullRequestAutoMerge`.
Variable, file and stdin forms are no merge. Only the bare `gh pr merge
--help|-h` is no merge. `then`/`do`/`else` count only at command position.
(b) `merge-queued`: the queue notice, `--auto`, the enqueue/auto-merge
mutations. meadow-api #3543–#3545 read `merged` through v26.
(c) Background merges: `merge-bg` off the background result, then evidence
from reads of the task's output and the harness's notification
(`merge-ok`/`merge-queued`/`merge-failed`), resolved order-free by the view.
Needs `--force --rebuild`.

28 — THE FIX-ROUND BATCH (round-14 R14-1, rulings D1, D4 and E1,
2026-10-13). A fix round takes at most 3 findings, so a larger finding set
runs as consecutive batches, and the verify line names one: `verify pass
(<scope> fix round N batch B, K items): …`, B 1–99. `fix round N` counts
finding sets. The dedup keys on (session, scope, round, batch), and the
`verify-unstated` flag reads the batch too; the class check, the stop rule
and the rebuild check read N only. A
line without `batch` mints, parses and keys exactly as at v27. Any
`batch` after the round other than one well-formed token refuses the line,
the skip forms included (`verifyBatchRefused`, a bracket scanner both ends
call since the round-3 class check).
No stored line states one (0 of the mini's 993 `gate-verify` rows at
3b08dbb), so `--rebuild` changes no row.
The verify-brief template names the line's scope and batch before the round
(`Adversarial verify of P3 fix round 2 batch 1 on …`), and
`VERIFY_TEMPLATE_OPEN_RE` reads it beside the scopeless opening; a verify
launch naming a batch is its own launch for `verify-unstated` (fix round 1
batch 2). On the mini at 3b08dbb this newly opens 1 stored review row (a
2026-08-30 `Adversarial verify of the fix round on …`, before the flag's
start), and no ledger output moves.

29 — REVIEW CREDIT (round-14 R14-3, claude-usage #253 and #254; rulings E3,
E4 and E6 of 2026-10-13). 28 is the sibling verify-line change.
(a) A `Review target:` line no longer makes a review launch: a reviewer
type, the verify template or a review-role opener after the target block
does (`isReviewLaunch`); an implementer type (`opus-implementer`) never
does, on the launch or the verdict side. The line still places the credit.
(b) `parseVerdict` reads the count from the report's closing `Verdict: N
findings` line only (skills `96f4dbf`). A report without it is still a
review, with `findingsCount` null (`verdict-missing`); every free-text
count layer is gone. The report is the handback, or the transcript's last
assistant entry's text — never an earlier entry's prose. Fix round 1: the
row is the whole file's (`reviewRunFromTranscript`, the closing line beats
its absence, the latest such wins) on both sinks after every scanner
increment, and a forked `/code-review`'s own subagents write none.
Fix round 1 batch 2: the line may be labelled as reviewers write it
(`## Verdict`, `| Verdict: …`, `One-line verdict:`, `Verdikt: N funn`, the
verify-pass phrase, a `## Verdict` heading over its count line) and is
never read inside a fence or a `>` quote; a verdict-missing quote is a
prose line. With a target block, a reviewer/verifier role noun, a review or
verify pass opener or "review this PR" makes a review launch; a brief
whose task is to apply, implement or fix findings never does.
(c) Ledger-side, no marker change: a branch target is credited through
GitHub heads the merge-confirm `gh` path now records for `ghConfirmOwners`
owners (`pr_head_ref`, store migration 18), and each placement is stated
(`ReviewPlacement`).
Needs `--force --rebuild`.

30 — THE LEDGER'S COUNT GAPS (round-14 R14-4, issues #251 and #260,
2026-10-13). Follows v29 (review credit).
(a) `<repo>@<sha>` is a strong verify scope (`VERIFY_REV_TARGET`, keyed
`rev:`), on both ends: e4966355's three kode-wiki rounds mint.
(b) The skip branch mints only behind the parser's terminator
(`VERIFY_SKIP_TERMINATED`): `verify pass skipped because … were skipped`
minted a row the parser read as `[]`.
(c) A class check reads a count of rounds in the phrase's own sentence
(`three rounds`), and replacing the patch is a rebuild; a rebuild check
reads `0 of them change what the slice asked for` as S = 0. Both mint.
(d) Ledger only: a campaign gate opening on `review skipped:` is the
exemption; the silence flags pair strong to strong and report the rest as
`verify-unmatched` / `rebuild-unmatched`; a gate's `plan PR N` names the
merge for its rebuild check; a mixed fan-out keeps its batches; the hedge
sentence boundary skips `e.g.`, `i.e.`, `vs.`, `etc.`.
On the mini's corpus at 3b08dbb, (a)–(c) newly mint 3 `gate-verify`, 1
`class-check` and 1 `rebuild-check` row and refuse none. Needs
`--force --rebuild`.

31 — OPENCODE READ LIKE CLAUDE CODE (round-14 R14-2, ruling D2). 30 is the
sibling verify/class/rebuild grammar change (#261).
(a) A main opencode session's finished assistant `text` parts are read as
the assistant entries a Claude transcript holds, so gate, verify,
class-check, rebuild-check and ceremony lines mint from opencode; until
now none did (round-14 audit: 6 opencode verify statements unparsed).
(b) The opencode reader keeps one scan state per session, with the calls
before its window as the head, so a composition reads the session's repo
hints (`composedRepo`).
(c) A `view` repo hint is any `gh pr <verb> <N>` whose own segment names
the repo by `-R` or a URL, on both providers; a `view` still also by its
`cd`. ses_ee8ed60a's compose of meadow-e2e-tests #372 was keyed to its
cwd, meadow-console, 20 s after `gh pr view 372 -R …`.
(d) Ledger-side, no marker change: verify launches are read from every
session in the window (`LedgerInput.verifyLaunches`), and a numberless
enqueue that names a PR by node id resolves through the confirm export
(`resolveNodeIdMerges`; the export gains `id`, older exports still read).
Needs `--force --rebuild`.

32 — SEED AND WALK (claude-usage #256; 30 and 31 are the round-14 siblings).
(a) The `verb-flags` row's quote gains a second line, `landed <JSON>`: the
merge's own landed expectation (its `--subject`, and whether the command
ends in `git log -1`). An append-resume seed reads it and never the quote
window, which could open inside a quoted span and lose `--subject` (huginn
#96, muninn #565: a resumed read missed `merge-ok`). A v27–v31 row reads
its quote for `landed` as before, without the re-read.
(b) was a word-start walk for #256 item 2; fix round 1 reverted it (it
read `f(){ gh pr merge 5; }; f` and `then\⏎ gh pr merge 5` as no merge),
so the walk is 0699bce's and #256 item 2 is open.
(c) The split check mints where the deny hook accepts one, and no more
(#265 fix round 1 batch 3): a negated, skipped or n/a split check, or one
whose segment holds a template, mints no `gate-split-check`
(`splitRefused`); a `# gate:` comment holding a `<lowercase>` placeholder
mints no gate. `test/fixtures/split-check-cases.json` is the case table
both ends read.
(d) The `gh` command word and `clip.sh` match in any case (#266: APFS runs
`GH` and `clip.SH`); gh's `pr`/`merge`/`api` and `pbcopy` stay lower case
(`gh PR` is an unknown command, and `PbCopy` pastes).
Needs `--force --rebuild` for (a), (c) and (d) on stored rows.

33 — THE RE-CHECK LINE (round-15 P1, rulings E1 and E2; skills 55c2889).
(a) A new kind, `fix-recheck`: "re-check (<scope> fix round N batch B): M
remaining, A still apply, X dropped, W rewritten", at a line or sentence
opening, minted only where `parseRecheckStatement` reads it: a batch is
stated, A + X = M and W <= A. The scope and batch compose the verify
line's grammar.
(b) Ledger-side: the `recheck-unstated` silence flag, a batch 2+ verify line
stated after the rule landed with no re-check of its session, scope, round
and batch before it; and injection per item (ΣI/ΣK), by batch and by K,
over the passes stating both K and I.
Needs `--force --rebuild` for (a) on rows since 2026-10-19T18:25:47Z.

34 — GRAMMAR GAPS AND D7 (round-15 P2, rulings D7, E3, E4; skills b8a7ba8).
(a) The verify scope takes a named slice and one slice token
(`meadow-kode-wiki M fix round 1`, `muninn P3`): a capital letter or a
`P`-token, weak without a digit; the first word is no English determiner
(`the P3` mints nothing). The re-check bracket composes it.
(b) A second value order, `D defects (I injected) of X findings`, with the
injected bracket required.
(c) `class check` spells `class-check sweep` in the round slot; a scope may
precede the class check's `[fix ]round N`.
(d) `none`, `n/a`, `no` or `nothing` as a skip's whole reason, and a promise
right after `skipped`, mint no skip (74f7e9d1's phantom; #264).
(e) `silenceFlags`' verify-launch opener adds `Fresh verifier` and `You
are a fresh verifier` (E4); they make no review launch (ruling N7).
(f) Ledger-side, D7 (issue #260): a verify round keys on (session, scope,
round, batch), v27's unscoped key with the batch for an unscoped line;
within a scoped key another tally (skip, X, D, and I and red→green where
both state them) is a second round, and an identical one a restatement;
nothing folds one key into another (the batch absorb, the unscoped-recap
absorb and the skip absorb window are gone), except that a round-naming
skip restates a round-less one of the same reason with no merge between.
A fan-out folds launches only of one target, stated round and batch; one
line answers one launch, first one whose brief states the line's batch.
Needs `--force --rebuild` for (a)-(e) on stored rows.

35 — REVIEW BY TYPE, OPENCODE REVIEWERS, COMPOSE KEYS (round-15 P3,
rulings D6, D8, N4 revised, E5; issues #262, #267, #254).
(a) D6, dated: a Claude launch from `CLAUDE_REVIEWER_TYPE_CUTOFF` on is a
review only by reviewer type (`REVIEWER_AGENT_TYPES`, which skills
`opencode/agents/` gives opencode's reviewers too) or the verify template's
opener; a launch before it keeps the frozen v34 shape rules
(`legacyReviewLaunchPrompt`). The run side reads the subagent's type from
its meta file (`SubagentMeta.agentType`) and the head's timestamp, so it
agrees with the launch side.
(b) D8: an opencode `general` launch whose brief opens with a real `Review
target:` line (`hasRealTargetLine`) counts before
`OPENCODE_GENERAL_REVIEW_CUTOFF`. No opencode launch reads the v34 rules.
(c) An opencode bash part's `workdir` is the shell's starting directory
(`ShellReading.workdir`), compared by repo (`workdirRepo`), for merges,
compositions and repo hints.
(d) opencode's `ParseContext` has `isKnownRepo` from the config's checkouts
and the confirmation keys (`opencodeKnownRepoTest`, #267).
(e) Ledger-side, E5: a composition keyed to its cwd moves to the landed PR
with its number and subject in another repo (`moveToLandedPr`).
Needs `--force --rebuild` for (a)-(d) on stored rows; so does moving
either cut-off constant.

36 — EXAMPLE-ORG UI-MERGE EVIDENCE (round-16 R16-2, ruling D2).
(a) A literal `printf`/`echo` piped into `pbcopy` or `clip.sh` composes a
squash message (`printedComposeText`): the command right before the `|`,
or the first command of a `{ …; }` or `( … )` group there. meadow-e2e-tests
#393, #397, #398 and meadow-web #3165 used it and minted no
`squash-composed` row; the merge-gate hook reads the same shape.
(b) Ledger-side: a review launch whose declared or strong target reached no
row goes to the `landed-unledgered` row of that PR (`placeOnUnledgered`),
and the store loads launches naming an exported merge from any session;
`reviewLaunchesUncredited` counts what still credits nothing.
(c) Ledger-side: a closing gate naming ONE PR and a mechanism for it states
that PR's floor (`soleClosingItem`), whatever the session's shape.
Needs `--force --rebuild` for (a) on stored rows.

v37 (round-17 R17-3, ruling D2). (a) A launch's leading target block none of
whose lines parses is stored as a declaration of nothing (`=`), and a
`/code-review` run's block naming no PR as `TARGET_DECLARES_NOTHING` (`=!`), so a
target line reaches neither the clock nor the prose fallback; needs `--force
--rebuild` on stored rows. Ledger-side, needing no rebuild: (b) a branch target
credits by head match or not at all, so a commit, `@uncommitted` and a base
branch no head names take no merge, and `local/` takes none on any ref
(`branchTargetPr`); (c) `page correction` as a verify line's disposition keeps
that round out of injection per item (`PipelineCompliance`). Before v37, mimir
#11 read 17 launches and 91 findings where the true figures are 10 and 68.
`PIPELINE_MARKERS_SOURCE` moves bce607a → d764b7f in the same bump, the skills
round-17 rule text: `class check` occurs 19 times, up 2 for the sweep's "so the
class check still sees it".

v38 (round-19 D3). (a) A merge or compose row keyed by a directory that does
not name the repo gh named for that PR in the session takes that repo
(`sessionPrRepo`): the PR URL in the result of a Bash call that ran `gh pr
create`, or a `pr-link` line (`RepoHint`'s `created` and `linked`). Round 19
found 6 of 45 rows under the wrong repo: aksje-trader #99–#102 under
`at-wt-a` to `at-wt-d`, claude-skills #25 under muninn and meadow-web #3339
under meadow-api. Five sessions' own create result named the repo; #25 was
created by a subagent and the main transcript holds its `pr-link` line. (b) `SQUASH_SUBJECT_RE` takes a subject up to GitHub's 256-character
title limit (was 90), as the merge-gate hook does from the same sitting:
muninn #865's 92-character subject minted no compose event. Both need
`--force --rebuild` on stored rows. Not built: a PR the session has neither
line for (opencode writes no `pr-link`; a Claude session that never printed
the PR has none) is still keyed by its `cd`, and so is a merge that stood in
a checkout when the session has only a `pr-link` line for its PR
(`mergeRepo`'s table).

v39 (round-20 D1, P3). (a) Ledger-side: the `recheck-unstated` silence flag
and its report row are retired, since the re-check line is optional in the
skills rule text from the same sitting; `fix-recheck` is still minted and
counted, and the store reads only the window's re-check rows. (b) A new kind,
`hook-refused`, minted from an `is_error` result that opens with a gate hook's
refusal (`hookRefusal`, cases in `test/fixtures/hook-refusal-cases.json`): the
merge gate's `DENIAL_RE` verbatim, the verify gate's `Launch DENIED` (P1's
hook, fixed here before it exists) on an `Agent` or `Task` call, and in
opencode the plugins' bare openers on a part in `error`, read when the part is
re-read. The store drops a refused `review-launch` from reviews and verify
launches, and a refused command's `# gate:` line from gates
(`notHookRefused`); the `merge-cmd` row stays, as unconfirmed evidence.
`SqliteStore.hookRefusals` reads the events by `tool_use_id` or session (P4).
(b) needs `--force --rebuild` on stored rows. `PIPELINE_MARKERS_SOURCE` moves
2aee800 → 1c01ecd (claude-skills #49's squash commit).

v40 (round-20 P1, E3 and E8). (a) A `# verify: <line>` comment at the top of
an `opus-implementer` launch's prompt is a statement: each leading one whose
text `gatesInLine` reads as a verify line mints `gate-verify`, keyed on the
launch's `tool_use_id` (`VERIFY_COMMENT_RE`, `leadingVerifyComments`,
`verifyCommentStatements`). The channel rule in claude-skills changes in the
same sitting; on any other agent type the line mints nothing. (b) A shared case
table, `test/fixtures/verify-answer-cases.json`, pins claude-skills
`hooks/verify-gate-deny.sh`'s answer-matcher to exactly what the ledger mints
as `gate-verify` (prose, a `# gate:` line, `# verify:` on an implementer and on
a reviewer launch); the hook's harness reads it through `CLAUDE_USAGE_DIR`.
No existing row changes: implementer launches minted nothing before, so a
rebuild only adds rows for launches that carry the comment.
Fix round 1 batch 1 adds table rows, no extractor change: an
`implementer-refused` channel (a refused launch's `# verify:` row reaches
`verifyEvents`, unlike a refused command's `# gate:` line; the hook counts it
too), and the two-PR scope the
hook's refusal now suggests (`<url>, <url> fix round N`; space-joined mints
nothing).
Fix round 1 batch 2 changes what v40 mints, with no further bump (v40 is
unmerged): a verify statement holding one of the verify templates' own
unfilled slots outside a code span (`<why>`, `<scope>`, `<scope of the pass>`,
`<disposition>`, `K items`, `round N`/`round R`, `batch B`, `X findings`,
`D defects`, `(I injected)`, `Y/Y`, `N/M`) mints no `gate-verify` and
`parseVerifyStatements` drops it (`verifyTemplateRefused`). Before it,
`verify pass skipped: <why>` and the bracketed skip template minted skips;
review-floor's Verify gate bullet shows the plain one. Only those tokens: the
merge gate's generic `<lowercase>` slot refused an HTML tag and `mcp__<x>` in
real lines (#298), and the table pins both as still minting. A second table,
`test/fixtures/verify-fanout-cases.json`, pins the hook's 120 s fan-out fold to
`silenceFlags`' millisecond `>` rule (120.8 s and 120.001 s split, 120.000 s
folds, a UTC pair across the Oslo DST change folds).
Fix round 1 batch 3 changes rule text and docs only, no extractor change.
Fix round 2 batch 1 changes no extractor or ledger code. Which stated lines are
one statement is `dedupVerifyStatements`' answer, and the hook now ports it
(`parseVerifyStatements`, `verifyRoundScopes`, `verifyStatementKey`,
`restatesVerifyTally`, the 5-minute round-less skip window and the merge
split), in prose and `# verify:` alike. Batch 1's fold was an approximation
that differed both ways: it kept a retry that only reworded its disposition as
two lines where the ledger keeps one round, and it folded two round-less skips
10 minutes apart that the ledger counts as two. A third table,
`test/fixtures/verify-statement-cases.json` (14 rows), gives the rounds a
sequence of lines makes; the ledger's test and the hook's harness both run it.
Fix round 2 batch 3 narrows batch 2's refusal, with no further bump: a slot
token refuses only in a slot POSITION of the statement's grammar — anywhere in
the head before its terminator (scope bracket included), `X findings`,
`D defects` or `(I injected)` in the tally, `Y/Y` right after `red→green`, and
a skip reason or disposition that is exactly one angle-bracket placeholder.
Before it, a filled line whose disposition said "see fix round N's rule" or
"ratio 3 N/M", and skips such as `verify pass skipped: rewording of round N.`,
minted nothing. A code span is now read as CommonMark (a run of N backticks
closed by the next run of N, `codeSpanAt`), OR'd with the caller's parity, so
``` ``<why>`` ``` is quoted; a stray odd tick still reads the rest of the line
as code. The corpus count of stored quotes whose reading changes is in #325's
batch 3 note. The answer table grows 53 → 86 rows.
Fix round 2 batch 4 changes rule text only. The slot positions batch 3 reads
are not every place a slot can sit: batch 3's verify pass found slots that
still mint behind a `;`-split tally, a comma inside the red→green value, an
ASCII hyphen before `<disposition>`, `red→green (Y/Y)` and `red-green Y/Y`.
These gaps are deferred to #329, and review-floor's Verify gate bullet now
says the guard does not read every position.
Fix round 3 (the class check's channel fact sweep) changes rule text only:
a verify-pass line or its skip may open an opus-implementer launch as a
leading `# verify:` line, a `# verify:` line on any other agent type states
nothing, and a verify clause inside a `# gate:` line is a copy. Ten anchors
are re-pinned and two clauses pin the copy rule's exception; no count moves.
What v40 adds, in the v39 convention:
- `PIPELINE_MARKERS_SOURCE` moves 1c01ecd → cf06045, claude-skills #50's
  squash commit.
- Counts: `verify pass skipped:` 5 → 6 (the Verify gate bullet) and
  `Review target:` 9 → 12 (the Verify gate bullet's held launch and verify
  launch, and the channel rule's brief exclusion). Batch 3 moves no count,
  nor does fix round 2 batch 3, which re-pins two review-floor anchors (the
  template sentence, now naming the slot positions, and "what answers it",
  now saying the bracketed skip's item count is filled).
- Clauses 52 → 58: three for the `# verify:` channel and what answers a
  hand-back, then in batch 3 the global rule that a review or verify brief
  never carries `# verify:`, review-floor's rule that a template with an
  unfilled slot is not a statement, and fable-orchestrate's channel
  paragraph naming the `# verify:` exception. Batch 3 also re-pins five
  anchors whose sentences now name that exception or stop claiming the user
  sees the line rendered: both `verify pass (stated)` anchors, both
  `# verify:` channel clauses and review-floor's "what answers it" clause.
- `test/fixtures/hook-refusal-cases.json` gains one row: the verify gate's
  real refusal, as Claude Code 2.1.333 wrapped it, read as `verify`.
- New tables: `test/fixtures/verify-answer-cases.json` (86 rows),
  `test/fixtures/verify-fanout-cases.json` (5 rows) and
  `test/fixtures/verify-statement-cases.json` (14 rows), each read by the
  ledger's tests and by the hook's harness through `CLAUDE_USAGE_DIR`.
- Stored rows: a `--force` re-walk adds the `# verify:` rows, since they are
  new keys on launches that minted nothing before. The template refusal
  needs neither flag to count right: `parseVerifyStatements` drops a stored
  template row when it reads it. `--force --rebuild` only clears those rows
  from `pipeline_event`.
- Landing order: P4's PR is being rebuilt. If it lands first, #325
  merges after it and moves this entry below P4's.

Round-20 P4, claude-usage #328 (ledger-side, no marker change, so no version
bump: stored rows extracted at v40 are current). It merges AFTER claude-usage
#325 (round-20 P1, v40), so this note follows #325's v40 entry.
`merge_confirm.merged_at` (migration 21) dates a confirmation by
GitHub's `mergedAt`, the committer date only as an approximate fallback
(`merged_at_approx`); a confirmed row is windowed by it
(`PipelineMerge.windowAt`), a window has an exclusive `until` (`?until=`,
`--until`), and a closed window reports the open-ended run's rows and silences
restricted to it. When every merge command of a PR number in a session was
refused by a gate hook, its rows refuse a confirmation older than the PR's
earliest merge event in that session, compositions included (E11; 60 s margin
on GitHub's time, 2 h on a committer date); any command that ran disarms it.
One function, `e11Refuses`, on one (session, PR) basis, `e11Bases`, serves
the ledger and `/api/merges` alike. A git confirmation matches any subject a
row carries. The markers floor reads only the sessions holding a reported row.
No cross-session fold (claude-usage #327). Needs migration 21 (applied by
serve on restart), then `make rebuild-pipeline`, then `make
backfill-merged-at`.

41 — round-20 P5, review credit. Two extraction changes and the ledger rule
that reads the second:
- **Mixed target blocks.** A review launch whose target block names PRs and
  branches stores one event per PR line, then one per branch line, under the
  launch's `tool_use_id`. Before, `declared.prs.length ? prs : branches`
  dropped every branch line of a block that named a PR: example-org/meadow-e2e-tests
  #417's opencode reviewer named meadow-docker-compose #170 first and
  `@8430-kosovo-fnr` (#417's head) second, and credited only #170.
- **The `branch-rename` kind.** `git [-C <dir>] branch -m|-M|--move <old>
  <new>` at command position, both names literal, stores `repo = <old>:<new>`
  (`branchRenames`). The ledger follows a branch target that matches no head
  through the renames of its launch's own session made at or after the launch
  (`renamedBranches`, at most 8 hops) and credits the PR whose head a renamed
  name is, head match or nothing as in v37. The store loads those renames per
  launch session, asks for the renamed names' heads, and the cross-session and
  landed-unledgered branch reaches also match a launch whose old name renames
  into a merged PR's head (`renamedInto`). example-org/meadow-api #3626 and
  example-org/meadow-web #3339 were reviewed under names `git branch -m` changed
  before the push.
- `PIPELINE_MARKERS_SOURCE` moves cf06045 → b38b1b5, claude-skills #52's
  squash commit (through branch commits 865e354 and eedd687). Clauses
  62 → 65: the rename sentence in `global/CLAUDE.md`, `review-floor/SKILL.md`
  and `opencode/review-floor.md`. No anchor or count moves.
- Fix round 1 batch 1: the rename row's `repo` becomes `<old>:<new> <repo
  key>` (the repo it ran in, `-C` or the shell's directory; no key when that
  cannot be read, and then it is never followed), and a new kind
  `branch-rename-ok`, minted from the result, says the rename ran, by rule C
  since fix round 2 (`renameResultRan`: no veto, and git did not complain
  with stderr visible and the exit its own or unguarded, or the output shows
  the new branch checked out; #3626's rename ran in a block a later command
  exited 1; open cases in claude-usage #333), never a denial, an opencode part in `error`, a kill or a background start (6 of 16
  real rows renamed nothing: 3 opencode permission denials, 3 `fatal: no
  branch named`). The ledger follows only renames that ran, in the target's
  repo, and credits a merged PR by the name the branch carried at its merge
  time (fix round 2 batch 3; the chain's end until then), so a name renamed
  away no longer credits a later PR that reuses it.
- Stored rows: `make rebuild-pipeline` (a rename row stored before fix round 1
  keeps its old `repo` under `--force`, and is not followed).
- Fix round 2 batch 2: the rename's repo key resolves a literal relative `cd`
  against where the shell stood, and is absent (never followed) after a
  directory change it cannot read (`pushd`, `popd`, `cd -`, `cd $VAR`, a bare
  or nested `cd`, `builtin cd`, `eval`), and an opencode workdir in no known
  repo keys as its own path; before, those fell back to the entry's project. The ledger
  follows a rename only when its key canonicalises to exactly the target's
  repo (`repoPaths` aliases and the worktree folds); the last-segment match is
  gone. The store's walk is the ledger's (`targetRenameChain`).
- Fix round 2 batch 3: a merged PR credits when its head is the name the
  branch carried at that PR's merge time (`mergedAt`), an open PR by the
  chain's end. Before, only the chain's end credited, so a housekeeping
  rename after the merge took the credit away; a name renamed away before
  the merge still credits nothing. `branchMoveArgs` reads `git branch`'s
  options as git 2.54 does: the batch-2 parser stored nothing for 11
  spellings git renames on (`-r -m a b`, `-a -m a b`, `--no-move -m`,
  `--no-force -m` and the other `--no-` forms, `--set-upstream -m`, `-m
  --end-of-options a b`). A table of 176 spellings is checked against real
  git and the extractor.

43 — the `# verify:` channel on Bash, and equal tallies. 42 is claimed by the
open PR #13, so this is the next free number; nothing assumes the versions are
contiguous.
- **The Bash channel** (extraction). A leading `# verify: <line>` comment on any
  Bash command mints `gate-verify`, one row per line, keyed on the block's
  `tool_use_id` and spaced by `LAUNCH_REF_SEQ_STRIDE`, by v40's rules
  (`verifyCommentStatements`, unchanged) and whatever the command's result.
  Claude Code can store prose between tool calls only as a paraphrase, which
  loses the line; a tool call is stored word for word. A `# verify:` line under a
  `# gate:` line stays a copy; one above it states the line and the gate still
  counts. opencode shell calls go through the same extractor.
- **Equal tallies** (ledger-side). Two verify passes on one target and round
  that tie are two rounds when each has a line of its own: a tied line opens a
  round when a matching pass came back after a line it only repeats or shortens
  was last stated (`separateVerifyLines`; `docs/ingest.md`, "Equal tallies on one target"). The
  launch reads carry `handedBackAt`, `review_run.timestamp` through
  `agent_links`, and the store also loads launches whose brief names a fix round
  without the word "verify". Lines and launches are parsed once
  (`readVerifyLines`) for the dedup and `silenceFlags`.
- Fixtures: `verify-answer-cases.json` gains the channel `command` (`text` is the
  full command) and `verify-statement-cases.json` the channels `command` and
  `pass` (a verify launch at `sec`, handed back at `back`, absent when no
  hand-back is recorded; `text` is the full brief).
- Stored rows: a `--force` re-walk adds the Bash rows. The equal-tally rule needs
  no rebuild. The rule text changed in claude-skills #68 (`d6f47c3`), and
  `PIPELINE_MARKERS_SOURCE` and the anchors in `gate-shapes.json` pin it there.

44 — scoped verify briefs (#4). After the optional review target block,
`Adversarial scoped verify of … fix round` now counts alongside
`Adversarial verify of … fix round` for review launches, reviewer runs and
the ledger's `verify-unstated` check. The frozen v34 classifier keeps its
original openings. Existing rows retain their marker version. No version 42
shipped.
- Stored rows: a launch sent to a reviewer agent type is stored already, so its
  `verify-unstated` flag and v43's equal-tally rule read the new opening at
  once. A current launch sent to another type, implementers apart, needs a
  pipeline rebuild.
- Other copies, both in claude-skills #70: the verify-gate hook
  (`hooks/verify-gate-deny.sh`), which already counted such a brief when the
  opening gave the round's number, and `review-floor/scripts/review-findings.ts`.
- Fixtures: a row in `verify-statement-cases.json` for two scoped briefs that
  state no round number holds the ledger and the hook to the word. The numbered
  row beside it is a control that passed before too.

45 — rebuild and class checks on a command. A `# rebuild check: …` or
`# class check: …` comment at the top of any Bash command mints `rebuild-check`
or `class-check`, as the same line in prose does (Norwegian `# klassesjekk: …`
too). One audit window lost 24 rebuild checks that Claude Code had stored only
as a paraphrase; a command is stored word for word.
- The comment is the statement itself: no second label, unlike `# verify:`. It
  stands among the `# verify:` lines in any order, and a blank line between is
  fine. The first other line ends the block, so a line under `# gate:`, another
  comment or a command is a copy.
- A line that states nothing (a template, no S count, no decision) mints
  nothing and does not end the block, so a `# verify:` line below it is read.
- On an agent prompt the lines state nothing. A `# verify:` line below one on an
  `opus-implementer` prompt is still read.
- The same line in prose, or on a second command, is one decision: the ledger's
  fold is unchanged.
- Fixtures: `verify-answer-cases.json` gains the channel `implementer-prompt`
  (`text` is the whole prompt) and the v45 rows, which the verify-gate hook's
  tests read too; `gate-shapes.json` pins the new rule text.
- Stored rows: none to rebuild. No transcript on the laptop held such a comment
  before this version (2027-01-02).
